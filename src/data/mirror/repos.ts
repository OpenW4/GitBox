// Repo rows and their sync marks (M02 mirror-b).
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import * as kx from "../../db/kx.ts";
import { loadSyncState } from "./sync.ts";
import { addAudit } from "../control/audit.ts";
import type { NewAudit } from "../control/types.ts";
import type { RepoMeta, RepoRow, RepoSeen, SyncPlan } from "./types.ts";

/** Statement text of a row-per-repo update: the repo rows come in as one JSON parameter. */
const mark = (db: Db, rows: readonly Record<string, string | null>[], cols: Record<string, "text">) => kx.valuesTable(db, rows, cols, "v");

/** Repo rows by name. A scoped handle shows tracked repos only; `all` reads every repo. */
export async function loadRepos(db: Db, o: { names?: string[]; all?: boolean } = {}): Promise<Map<string, RepoRow>> {
  if (o.names && !o.names.length) return new Map();
  return reposOf(await queryDb(db).all(reposQuery(db, o)));
}

/** The query of loadRepos, for a statement that reads it beside its own; reposOf maps its rows. */
export function reposQuery(db: Db, o: { names?: readonly string[]; all?: boolean } = {}) {
  const base = queryDb(db).k.selectFrom((o.all ? "main.repos" : "repos") as "repos").select(kx.cols("repos"));
  return (o.names ? base.where(kx.inList(db, "name", [...o.names])) : base).orderBy("name");
}

/** Repo rows by name, as loadRepos gives them. Pure. */
export const reposOf = (rows: readonly Record<string, unknown>[]): Map<string, RepoRow> => new Map((rows as RepoRow[]).map((r) => [r.name, r]));

/** Repo names (visible-repo lists, the public set). */
export async function loadRepoNames(db: Db, o: { names?: string[]; all?: boolean } = {}): Promise<string[]> {
  if (o.names && !o.names.length) return [];
  const q = queryDb(db);
  const base = q.k.selectFrom((o.all ? "main.repos" : "repos") as "repos").select("name");
  return (await q.all((o.names ? base.where(kx.inList(db, "name", o.names)) : base).orderBy("name"))).map((r) => r.name);
}

/**
 * Upserts the repo list and returns, for each input row, the key it was written to, or null when refused. Rows GitHub gave an id are
 * matched to their row by that id first (settleRepos), so a renamed or transferred repo updates its row instead of adding one; rows
 * without an id are matched by `key`, else by owner and GitHub name (keysOfRepos), else get a new key (newKeys). A row is written
 * only under its own owner. Also deletes the `not-found` error rows of the written keys. One row per key in a statement (the later
 * input wins). A missing id keeps the stored one.
 */
export async function saveRepoList(db: Db, rows: RepoMeta[], by = "sync"): Promise<(string | null)[]> {
  if (!rows.length) return [];
  const q = queryDb(db);
  return await db.write(async () => {
    const settled = await settleRepos(db, rows, by);
    const slug = (r: RepoSeen): string => `${r.owner}/${r.name}`.toLowerCase();
    const bare = [...new Map(rows.filter((r) => r.github_id == null && r.key === undefined).map((r) => [slug(r), r])).values()];
    const found = await keysOfRepos(db, bare);
    const missing = bare.filter((_, i) => found[i] === null);
    const fresh = await newKeys(db, missing);
    const bareKey = new Map([...bare.map((r, i): [string, string | null] => [slug(r), found[i]!]), ...missing.map((r, i): [string, string] => [slug(r), fresh[i]!])]);
    const targets = rows.map((r) => (r.github_id == null ? { key: r.key ?? bareKey.get(slug(r))!, owner: r.owner } : settled.get(r.github_id) ?? null));
    const values = rows.flatMap((r, i) => {
      const t = targets[i];
      // gh_name of a new row (an existing one keeps its own): GitHub's name when the key is not it.
      return t ? [{ name: t.key, owner: t.owner, gh_name: t.key === r.name ? null : r.name, github_id: r.github_id ?? null, visibility: r.visibility ?? null, default_branch: r.default_branch ?? null, open_prs: r.open_prs ?? null, open_issues: r.open_issues ?? null }] : [];
    });
    const last = new Map(values.map((v) => [v.name, v]));
    const written = new Set<string>();
    for (const part of kx.batches([...last.values()])) {
      const res = await q.all(q.k.insertInto("main.repos")
        .values(part)
        .onConflict((oc) => oc.column("name").doUpdateSet((eb) => ({
          ...kx.excluded(["visibility", "default_branch", "open_prs", "open_issues"])(eb),
          github_id: eb.fn.coalesce(eb.ref("excluded.github_id"), eb.ref("main.repos.github_id")),
        })).whereRef("main.repos.owner", "=", "excluded.owner"))
        .returning("name"));
      for (const r of res) written.add(r.name);
    }
    for (const part of kx.chunks([...written])) await q.run(q.k.deleteFrom("main.sync_repo_errors").where(kx.inList(db, "repo", part)).where("kind", "=", "not-found"));
    return targets.map((t) => (t && written.has(t.key) ? t.key : null));
  });
}

/**
 * Applies GitHub's answer for repos it moved (a `repository` webhook's rename or transfer): settleRepos without the metadata
 * upsert. Returns the key that holds each repo afterwards (null: no row is the repo).
 */
export async function moveRepos(db: Db, seen: RepoSeen[], by: string): Promise<(string | null)[]> {
  if (!seen.length) return [];
  return await db.write(async () => {
    const settled = await settleRepos(db, seen, by);
    return seen.map((r) => (r.github_id == null ? null : settled.get(r.github_id)?.key ?? null));
  });
}

type IdRow = { name: string; owner: string; github_id: number | null; gh_name: string | null; rowid: number };
const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/**
 * The key of the row of each GitHub `owner/name` (any case), or null: the row of that owner whose current GitHub name it is, else
 * the one whose key it is (the name it was tracked under). Reads inside the caller's write.
 */
export async function keysOfRepos(db: Db, wants: readonly { owner: string; name: string }[]): Promise<(string | null)[]> {
  if (!wants.length) return [];
  const q = queryDb(db);
  const rows: { name: string; owner: string; gh_name: string | null }[] = [];
  const lower = [...new Set(wants.map((w) => w.name.toLowerCase()))];
  for (const part of kx.chunks(lower)) {
    rows.push(...await q.all(q.k.selectFrom("main.repos").select(["name", "owner", "gh_name"])
      .where((eb) => eb.or([kx.inList(db, eb.fn("lower", [eb.fn.coalesce("gh_name", "name")]), part), kx.inList(db, eb.fn("lower", ["name"]), part)]))));
  }
  return wants.map((w) => {
    const mine = rows.filter((r) => same(r.owner, w.owner));
    return (mine.find((r) => same(r.gh_name ?? r.name, w.name)) ?? mine.find((r) => same(r.name, w.name)))?.name ?? null;
  });
}

/**
 * Keys for new `repos` rows of GitHub's `owner/name`, in order: the name while no key equals it (any case), else `owner+name`, then
 * `owner+name+2`, ... A key is taken when a repo row, a tracked or once tracked repo, or an item has it, and when it is the name of
 * another owner's filing-only repo of the Discord bot, whose select names tracked repos by key and filing-only ones by name.
 * Reads inside the caller's write.
 * `+` is in no GitHub repo name or owner login, so an allocated key never equals a GitHub name, and it passes raw through every place
 * keys go (paths, `key#n` item ids, `key:branch` targets, comma-joined lists, Discord custom ids); URLs encode it.
 */
export async function newKeys(db: Db, wants: readonly { owner: string; name: string }[]): Promise<string[]> {
  if (!wants.length) return [];
  const given = new Set<string>();
  const isTaken = (t: Taken, key: string, owner: string): boolean => {
    const k = key.toLowerCase(), filing = t.filing.get(k);
    return given.has(k) || t.keys.has(k) || (filing !== undefined && !same(filing, owner));
  };
  const names = await takenKeys(db, wants.map((w) => w.name));
  const out: string[] = [];
  for (const w of wants) {
    let key = isTaken(names, w.name, w.owner) ? undefined : w.name;
    // A taken name is rare: its allocated keys are read per repo, a block of suffixes at a time.
    for (let from = 1; key === undefined; from += SUFFIX_BLOCK) {
      const block = Array.from({ length: SUFFIX_BLOCK }, (_, i) => (from + i === 1 ? `${w.owner}+${w.name}` : `${w.owner}+${w.name}+${from + i}`));
      const t = await takenKeys(db, block);
      key = block.find((k) => !isTaken(t, k, w.owner));
    }
    given.add(key.toLowerCase());
    out.push(key);
  }
  return out;
}

const SUFFIX_BLOCK = 20;
type Taken = { keys: Set<string>; filing: Map<string, string> };

/** Which of `candidates` are taken as keys (lower case), and the owner of each filing-only repo of a candidate's name. */
async function takenKeys(db: Db, candidates: readonly string[]): Promise<Taken> {
  const q = queryDb(db);
  const keys = new Set<string>(), filing = new Map<string, string>();
  for (const part of kx.chunks([...new Set(candidates.map((c) => c.toLowerCase()))])) {
    for (const t of ["main.repos", "main.tracked_repos", "main.ever_tracked_repos"] as const) {
      for (const r of await q.all(q.k.selectFrom(t).select("name").where((eb) => kx.inList(db, eb.fn("lower", ["name"]), part)))) keys.add(r.name.toLowerCase());
    }
    for (const r of await q.all(q.k.selectFrom("main.discord_filing_repos").select(["name", "owner"]).where((eb) => kx.inList(db, eb.fn("lower", ["name"]), part)))) filing.set(r.name.toLowerCase(), r.owner);
  }
  for (const part of kx.chunks([...new Set(candidates)])) {
    for (const r of await q.all(q.k.selectFrom("main.items").select("repo").where(kx.inList(db, "repo", part)).groupBy("repo"))) keys.add(r.repo.toLowerCase());
  }
  return { keys, filing };
}

/**
 * Decides, inside the caller's write, which row is each repo of `seen` that has a GitHub id, and returns that row's key and owner by
 * id (null: none is, and no new row may be added for it). The rows that are the repo are the one holding the id, the row a read
 * asked about (`key`), and a row named as GitHub names it now under the same owner; a row holding another id is another repo.
 *
 * One row: it takes the id, and when GitHub gives another owner or name than the row's, its owner and `gh_name` (null when the name
 * is the key) follow, audited as `repo-renamed`. The key never changes.
 * Two or more rows (the listing once added the new name as a repo of its own): a key with pipeline data (tracked, ever tracked, or
 * with mirrored items) survives, else the key that equals GitHub's current name. Each other row without data is deleted. When more
 * than one has data nothing is deleted or moved: the id goes to the tracked row (else the oldest), and each pair is recorded once
 * as `repo-duplicate` for an operator to settle.
 * No row: the repo is new, under a key newKeys gives (its name, unless that is another row's key), unless the asked key is another
 * repo's row, or another row of the same owner still holds the GitHub name (a repo GitHub replaced; the old row moves by its id).
 */
async function settleRepos(db: Db, seen: readonly RepoSeen[], by: string): Promise<Map<number, { key: string; owner: string } | null>> {
  const out = new Map<number, { key: string; owner: string } | null>();
  const withId = seen.filter((r): r is RepoSeen & { github_id: number } => r.github_id != null);
  if (!withId.length) return out;
  const q = queryDb(db);
  const rows = new Map<string, IdRow>();
  const keep = (r: { name: string; owner: string; github_id: number | string | null; gh_name: string | null; rowid: number | string }): void => {
    rows.set(r.name, { name: r.name, owner: r.owner, github_id: r.github_id == null ? null : Number(r.github_id), gh_name: r.gh_name, rowid: Number(r.rowid) });
  };
  const sel = () => q.k.selectFrom("main.repos").select(["name", "owner", "github_id", "gh_name", kx.rowid("main.repos").as("rowid")]);
  for (const part of kx.chunks([...new Set(withId.map((r) => r.github_id))])) for (const r of await q.all(sel().where(kx.inList(db, "github_id", part, "bigint")))) keep(r);
  for (const part of kx.chunks([...new Set(withId.flatMap((r) => (r.key ? [r.key, r.name] : [r.name])))])) for (const r of await q.all(sel().where(kx.inList(db, "name", part)))) keep(r);
  for (const part of kx.chunks([...new Set(withId.map((r) => r.name.toLowerCase()))])) for (const r of await q.all(sel().where((eb) => kx.inList(db, eb.fn("lower", [eb.fn.coalesce("gh_name", "name")]), part)))) keep(r);
  const byId = new Map<number, string>();
  for (const r of rows.values()) if (r.github_id !== null) byId.set(r.github_id, r.name);

  type Group = { keys: Set<string>; owner: string; name: string; fresh: boolean };
  const groups = new Map<number, Group>();
  for (const r of withId) {
    const g = groups.get(r.github_id) ?? { keys: new Set<string>(), owner: r.owner, name: r.name, fresh: false };
    groups.set(r.github_id, g);
    g.owner = r.owner;
    g.name = r.name;
    const isIt = (row: IdRow | undefined): row is IdRow => !!row && (row.github_id === null || row.github_id === r.github_id);
    const holder = byId.get(r.github_id);
    if (holder !== undefined) g.keys.add(holder);
    const asked = r.key === undefined ? undefined : rows.get(r.key);
    if (isIt(asked)) g.keys.add(asked.name);
    const named = rows.get(r.name);
    if (isIt(named) && same(named.owner, r.owner)) g.keys.add(named.name);
    // Rows of the owner that GitHub's name is the current name of: the repo, or one GitHub replaced under that name.
    const current = [...rows.values()].filter((row) => same(row.owner, r.owner) && same(row.gh_name ?? row.name, r.name));
    for (const row of current) if (isIt(row)) g.keys.add(row.name);
    if (!asked && !current.some((row) => !isIt(row))) g.fresh = true;
  }
  const freshIds = [...groups].flatMap(([id, g]) => (!g.keys.size && g.fresh ? [id] : []));
  const allocated = new Map((await newKeys(db, freshIds.map((id) => groups.get(id)!))).map((key, i) => [freshIds[i]!, key]));

  const several = [...groups.values()].flatMap((g) => (g.keys.size > 1 ? [...g.keys] : []));
  const hasData = new Set<string>();
  const tracked = new Set<string>();
  if (several.length) {
    for (const part of kx.chunks(several)) {
      for (const r of await q.all(q.k.selectFrom("main.tracked_repos").select("name").where(kx.inList(db, "name", part)))) { tracked.add(r.name); hasData.add(r.name); }
      for (const r of await q.all(q.k.selectFrom("main.ever_tracked_repos").select("name").where(kx.inList(db, "name", part)))) hasData.add(r.name);
    }
    for (const k of several) if (!hasData.has(k) && await q.get(q.k.selectFrom("main.items").select("repo").where("repo", "=", k).limit(1))) hasData.add(k);
  }

  const audits: NewAudit[] = [];
  for (const [id, g] of groups) {
    const keys = [...g.keys];
    if (!keys.length) {
      const key = allocated.get(id);
      out.set(id, key === undefined ? null : { key, owner: g.owner });
      continue;
    }
    const withData = keys.filter((k) => hasData.has(k));
    let holder: string;
    let doomed: string[];
    if (withData.length <= 1) {
      holder = withData[0] ?? keys.find((k) => same(k, g.name)) ?? byId.get(id) ?? keys[0]!;
      doomed = keys.filter((k) => k !== holder);
    } else {
      const pool = withData.some((k) => tracked.has(k)) ? withData.filter((k) => tracked.has(k)) : withData;
      holder = pool.reduce((a, b) => (rows.get(b)!.rowid < rows.get(a)!.rowid ? b : a));
      doomed = keys.filter((k) => !hasData.has(k));
      for (const other of withData.filter((k) => k !== holder)) {
        const target = [holder, other].sort().join(":");
        if (await q.get(q.k.selectFrom("main.audit").select("action").where("action", "=", "repo-duplicate").where("target", "=", target).limit(1))) continue;
        audits.push({ login: by, action: "repo-duplicate", target, details: { keys: [holder, other], kept_id: holder, github_id: id, owner: g.owner, name: g.name } });
      }
    }
    if (doomed.length) {
      await q.run(q.k.deleteFrom("main.repos").where(kx.inList(db, "name", doomed)));
      await q.run(q.k.deleteFrom("main.sync_repo_errors").where(kx.inList(db, "repo", doomed)));
    }
    const prev = byId.get(id);
    if (prev !== undefined && prev !== holder && !doomed.includes(prev)) await q.run(q.k.updateTable("main.repos").set({ github_id: null }).where("name", "=", prev));
    const row = rows.get(holder)!;
    const moved = !same(row.owner, g.owner) || !same(row.gh_name ?? holder, g.name);
    const set: { github_id?: number; owner?: string; gh_name?: string | null } = {};
    if (row.github_id !== id) set.github_id = id;
    if (moved) {
      set.owner = g.owner;
      set.gh_name = same(g.name, holder) ? null : g.name;
      audits.push({ login: by, action: "repo-renamed", target: holder, details: { key: holder, from: `${row.owner}/${row.gh_name ?? holder}`, to: `${g.owner}/${g.name}`, github_id: id, ...(doomed.length ? { removed: doomed } : {}) } });
    }
    if (Object.keys(set).length) await q.run(q.k.updateTable("main.repos").set(set).where("name", "=", holder));
    out.set(id, { key: holder, owner: moved ? g.owner : row.owner });
  }
  await addAudit(db, audits);
  return out;
}

/** The key of GitHub's `owner/name`: its row's (keysOfRepos), else a new row's under a key newKeys gives. */
export async function ensureRepo(db: Db, r: { name: string; owner: string }): Promise<string> {
  const q = queryDb(db);
  return await db.write(async () => {
    const [known] = await keysOfRepos(db, [r]);
    if (known) return known;
    const [key] = await newKeys(db, [r]);
    await q.run(q.k.insertInto("main.repos").values({ name: key!, owner: r.owner, gh_name: key === r.name ? null : r.name }));
    return key!;
  });
}

/** Sets `high_water`, `synced_at` and `reconciled_at` to null. */
export async function resetRepoSync(db: Db, names: string[]): Promise<void> {
  if (!names.length) return;
  const q = queryDb(db);
  await db.write(async () => {
    for (const part of kx.chunks(names)) await q.run(q.k.updateTable("main.repos").set({ high_water: null, synced_at: null, reconciled_at: null }).where(kx.inList(db, "name", part)));
  });
}

/** Sets `synced_at`; a given high water replaces the stored one only when that is empty or older. One update per 10,000 repos. */
export async function markReposRead(db: Db, rows: { name: string; syncedAt: string; highWater?: string | null }[]): Promise<void> {
  if (!rows.length) return;
  const last = new Map(rows.map((r) => [r.name, r]));
  const q = queryDb(db);
  await db.write(async () => {
    for (const part of kx.chunks([...last.values()])) {
      const v = mark(db, part.map((r) => ({ name: r.name, synced_at: r.syncedAt, hw: r.highWater ?? null })), { name: "text", synced_at: "text", hw: "text" });
      await q.run(q.k.updateTable("main.repos").from(v).set((eb) => ({
        synced_at: eb.ref("v.synced_at"),
        high_water: eb.case().when(eb("v.hw", "is", null)).then(eb.ref("main.repos.high_water"))
          .when(eb.or([eb("main.repos.high_water", "is", null), eb("main.repos.high_water", "<", eb.ref("v.hw"))])).then(eb.ref("v.hw"))
          .else(eb.ref("main.repos.high_water")).end(),
      })).whereRef("main.repos.name", "=", "v.name"));
    }
  });
}

/** Moves the high water forward only (the later time per repo of the call wins). */
export async function advanceRepoHighWater(db: Db, rows: { name: string; t: string }[]): Promise<void> {
  if (!rows.length) return;
  const newest = new Map<string, string>();
  for (const r of rows) if (r.t > (newest.get(r.name) ?? "")) newest.set(r.name, r.t);
  const q = queryDb(db);
  await db.write(async () => {
    for (const part of kx.chunks([...newest])) {
      const v = mark(db, part.map(([name, t]) => ({ name, t })), { name: "text", t: "text" });
      await q.run(q.k.updateTable("main.repos").from(v).set((eb) => ({ high_water: eb.ref("v.t") })).whereRef("main.repos.name", "=", "v.name")
        .where((eb) => eb.or([eb("main.repos.high_water", "is", null), eb("main.repos.high_water", "<", eb.ref("v.t"))])));
    }
  });
}

/** Sets `synced_at` for repos with a high water and no `sync_repo_errors` row. */
export async function markReposSyncedByError(db: Db, names: string[], at: string): Promise<void> {
  if (!names.length) return;
  const q = queryDb(db);
  await db.write(async () => {
    for (const part of kx.chunks(names)) {
      await q.run(q.k.updateTable("main.repos").set({ synced_at: at }).where(kx.inList(db, "name", part)).where("high_water", "is not", null)
        .where((eb) => eb.not(eb.exists(eb.selectFrom("main.sync_repo_errors as e").select(eb.lit(1).as("one")).whereRef("e.repo", "=", "main.repos.name")))));
    }
  });
}

/** Batched update of the reconcile time. */
export async function markReposReconciled(db: Db, rows: { name: string; at: string }[]): Promise<void> {
  if (!rows.length) return;
  const last = new Map(rows.map((r) => [r.name, r.at]));
  const q = queryDb(db);
  await db.write(async () => {
    for (const part of kx.chunks([...last])) {
      const v = mark(db, part.map(([name, at]) => ({ name, at })), { name: "text", at: "text" });
      await q.run(q.k.updateTable("main.repos").from(v).set((eb) => ({ reconciled_at: eb.ref("v.at") })).whereRef("main.repos.name", "=", "v.name"));
    }
  });
}

/** Repos, synced and broken sets and the sync state in one `together` wave. */
export async function loadSyncPlan(db: Db): Promise<SyncPlan> {
  const q = queryDb(db);
  const [rows, errors, state] = await db.together(() => Promise.all([
    q.all(q.k.selectFrom("main.repos").select(kx.cols("repos")).orderBy("name")),
    q.all(q.k.selectFrom("main.sync_repo_errors").select(["repo", "kind"])),
    loadSyncState(db),
  ]));
  return { repos: new Map(rows.map((r) => [r.name, r])), synced: new Set(rows.filter((r) => r.synced_at !== null).map((r) => r.name)), broken: new Set(errors.filter((r) => r.kind === "not-found" || r.kind === "forbidden").map((r) => r.repo)), failing: new Set(errors.map((r) => r.repo)), state };
}

/** Deletes the repo's comments and items and resets its sync marks; checks, files, commits and activity rows stay. */
export async function purgeRepoMirror(db: Db, name: string): Promise<{ comments: number; items: number }> {
  const q = queryDb(db);
  return await db.write(async () => {
    const comments = Number((await q.run(q.k.deleteFrom("main.comments").where("repo", "=", name))).changes);
    const items = Number((await q.run(q.k.deleteFrom("main.items").where("repo", "=", name))).changes);
    await q.run(q.k.updateTable("main.repos").set({ high_water: null, synced_at: null, reconciled_at: null }).where("name", "=", name));
    return { comments, items };
  });
}

/** Item count per repo over every repo (a repo without items has no entry). */
export async function countItemsByRepo(db: Db, repos?: string[]): Promise<Map<string, number>> {
  if (repos && !repos.length) return new Map();
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.items").select(["repo", (eb) => eb.fn.countAll<number>().as("n")]).$if(!!repos, (b) => b.where(kx.inList(db, "repo", repos!))).groupBy("repo"));
  return new Map(rows.map((r) => [r.repo, Number(r.n)]));
}
