// Tracked repos (M05 control-a).
import { switchesChanged } from "./core-events.ts";
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import * as kx from "../../db/kx.ts";
import { isRepoKey, shownRepo } from "../../owners.ts";
import { addAudit } from "./audit.ts";
import { holdTracked, processTracked, readingMark } from "./held.ts";
import type { TrackedRepo } from "./types.ts";
import type { AutoSwitch } from "../../core/scope.ts";

/** A refused flip of a repo's switch; `status` is the HTTP status the dashboard answers with. */
export class RepoSwitchError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

const NAME = /^[A-Za-z0-9._-]{1,100}$/;

/**
 * All rows, or the named ones. Names, owners and switches are fields (the owner join is `mirror.loadRepos` in a `together`). Served
 * from the process's held reading while it is current (held.ts): every write of the table notifies the `settings` topic.
 */
export async function loadTrackedRepos(db: Db, names?: string[]): Promise<Map<string, TrackedRepo>> {
  const held = processTracked(db);
  if (held) {
    const want = names && new Set(names);
    return trackedReposOf(want ? held.filter((r) => want.has(r.name)) : held);
  }
  const q = queryDb(db);
  const mark = readingMark(db);
  const rows = await q.all(trackedReposQuery(db));
  holdTracked(db, mark, rows);
  const want = names && new Set(names);
  return trackedReposOf(want ? rows.filter((r) => want.has(r.name)) : rows);
}

/** The tracked repos' rows, by name: loadTrackedRepos's statement, for a reader that runs it inside a larger one. */
export const trackedReposQuery = (db: Db) =>
  queryDb(db).k.selectFrom("main.tracked_repos").select(["name", "enabled", "pipeline", "fix_on", "merge_on", "switched_by", "switched_at", "added_by", "added_at"]).orderBy("name");

/** The tracked repos of trackedReposQuery's rows. */
export function trackedReposOf(rows: readonly { name: string; enabled: number | string; pipeline: number | string; fix_on: number | string; merge_on: number | string; switched_by: string | null; switched_at: string | null; added_by: string | null; added_at: string | null }[]): Map<string, TrackedRepo> {
  return new Map(rows.map((r) => [r.name, {
    name: r.name, enabled: Number(r.enabled) === 1, on: Number(r.pipeline) === 1, fix: Number(r.fix_on) === 1, merge: Number(r.merge_on) === 1,
    switchedBy: r.switched_by, switchedAt: r.switched_at, addedBy: r.added_by, addedAt: r.added_at,
  }]));
}

/** Names the dashboard hides from non-operators. */
export async function loadEverTracked(db: Db): Promise<Set<string>> {
  const q = queryDb(db);
  return new Set((await q.all(q.k.selectFrom("main.ever_tracked_repos").select("name"))).map((r) => r.name));
}

/** Insert on conflict do nothing plus the `repo-track` audit row when inserted. */
export async function addTrackedRepo(db: Db, o: { name: string; by: string; at?: string }): Promise<boolean> {
  const q = queryDb(db);
  return await db.write(async () => {
    const at = o.at ?? new Date().toISOString();
    const r = await q.run(q.k.insertInto("main.tracked_repos").values({ name: o.name, added_by: o.by, added_at: at, workflow: "new" }).onConflict((oc) => oc.doNothing()));
    if (r.changes > 0) await addAudit(db, [{ login: o.by, action: "repo-track", target: o.name, at }]);
    return r.changes > 0;
  });
}

/** Delete plus the `repo-untrack` audit row. */
export async function removeTrackedRepo(db: Db, name: string, by: string): Promise<boolean> {
  const q = queryDb(db);
  return await db.write(async () => {
    const r = await q.run(q.k.deleteFrom("main.tracked_repos").where("name", "=", name));
    if (r.changes > 0) await addAudit(db, [{ login: by, action: "repo-untrack", target: name }]);
    return r.changes > 0;
  });
}

/** The columns of AutoCraft Enabled and of each switch of automatic work: its state, who flipped it last and when. */
const COLUMNS = {
  enabled: { on: "enabled", by: "enabled_by", at: "enabled_at" },
  review: { on: "pipeline", by: "switched_by", at: "switched_at" },
  fix: { on: "fix_on", by: "fix_by", at: "fix_at" },
  merge: { on: "merge_on", by: "merge_by", at: "merge_at" },
} as const satisfies Record<ColumnSwitch, { on: string; by: string; at: string }>;

/** The switches stored as tracked_repos columns. */
export type ColumnSwitch = AutoSwitch | "enabled";

/**
 * Flips AutoCraft Enabled and switches of automatic work (`switch`: Review when absent): compare-and-set (`WHERE <switch> <> :on`) that
 * records who flipped each and when, one `repo-pipeline` audit row (details `{ switch, on }`) per switch that changed. Review off turns
 * the repo's Fix and Merge off in the same write; AutoCraft Enabled changes no other switch. Throws `RepoSwitchError("<repo> is not tracked")` for an untracked name, and a RepoSwitchError with
 * status 409 for Fix or Merge on while the repo's Review is off. `changed`: the repos where any switch changed.
 */
export async function setRepoSwitches(db: Db, rows: { repo: string; on: boolean; switch?: ColumnSwitch }[], by: string): Promise<{ changed: string[] }> {
  if (!rows.length) return { changed: [] };
  const q = queryDb(db);
  const r = await db.write(async () => {
    const names = [...new Set(rows.map((x) => x.repo))];
    const review = new Map((await q.all(q.k.selectFrom("main.tracked_repos").select(["name", "pipeline"]).where(kx.inList(db, "name", names)))).map((x) => [x.name, Number(x.pipeline) === 1]));
    for (const n of names) if (!isRepoKey(n) || !review.has(n)) throw new RepoSwitchError(`${shownRepo(n)} is not tracked`);
    const at = new Date().toISOString();
    const audits: { repo: string; switch: ColumnSwitch; on: boolean }[] = [];
    const flip = async (repos: string[], s: ColumnSwitch, on: boolean): Promise<string[]> => {
      const c = COLUMNS[s], v = on ? 1 : 0;
      // Fix and Merge go on only in the same statement that sees Review on, so a Review off in between leaves them off.
      const hit = (await q.all(q.k.updateTable("main.tracked_repos").set({ [c.on]: v, [c.by]: by, [c.at]: at } as Record<string, unknown> as never)
        .where(kx.inList(db, "name", repos)).where(c.on, "<>", v).$if(on && (s === "fix" || s === "merge"), (b) => b.where("pipeline", "=", 1)).returning("name"))).map((x) => x.name);
      for (const repo of hit) audits.push({ repo, switch: s, on });
      return hit;
    };
    // Rows in order, each run of rows with the same switch and state in one statement, so a long list costs no more statements.
    for (let i = 0; i < rows.length;) {
      const s = rows[i]!.switch ?? "review", on = rows[i]!.on;
      const run: string[] = [];
      for (; i < rows.length && (rows[i]!.switch ?? "review") === s && rows[i]!.on === on; i++) if (!run.includes(rows[i]!.repo)) run.push(rows[i]!.repo);
      const blocked = (s === "fix" || s === "merge") && on ? run.find((r) => !review.get(r)) : undefined;
      if (blocked) throw new RepoSwitchError(`Review is off for ${shownRepo(blocked)}: switch it on before ${s === "fix" ? "Fix" : "Merge"}`, 409);
      const hit = await flip(run, s, on);
      if (s === "review") for (const r of hit) review.set(r, on);
      if (s === "review" && !on) for (const d of ["fix", "merge"] as const) await flip(run, d, false);
    }
    if (audits.length) await addAudit(db, audits.map((a) => ({ login: by, action: "repo-pipeline", target: a.repo, at, details: { switch: a.switch, on: a.on } })));
    return { changed: names.filter((n) => audits.some((a) => a.repo === n)) };
  });
  await switchesChanged(db, r.changed);
  return r;
}

/** Validates a repo name; the name itself, or null. */
export function parseRepoName(s: string): string | null {
  return NAME.test(s) ? s : null;
}

/** Splits `owner/repo`; null when either part is empty or the repo part is not a repo name. */
export function splitSlug(slug: string): { owner: string; repo: string } | null {
  const i = slug.indexOf("/");
  if (i <= 0) return null;
  const repo = parseRepoName(slug.slice(i + 1));
  return repo ? { owner: slug.slice(0, i), repo } : null;
}
