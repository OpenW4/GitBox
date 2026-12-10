// Main-branch CI heads (M02 mirror-b).
// reads: control.tracked_repos
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import * as kx from "../../db/kx.ts";
import { atomically, retryRows } from "../../db/rows.ts";
import { hiddenRepos, trackedRepo } from "../control/fragments.ts";
import type { HiddenRepos, LatestMainHead, MainHead, MainHeadRow, MainHeadSummary } from "./types.ts";

/** Heads kept per repo. */
const KEEP_HEADS = 50;

const SUMMARY = ["m.repo", "m.head_sha", "m.branch", "m.state", "m.settled_state", "m.failing", "m.committed_at", "m.headline", "m.first_seen_at", "m.state_changed_at", "m.updated_at"] as const;

/** States in which a head's checks have ended. */
/** The states of a head whose checks ended with a result. */
export const SETTLED = ["red", "green", "optional"];

/**
 * Batched upsert keeping the state change time while the state is unchanged, and the last settled state (red, green or
 * optional) while a rerun of the head's checks runs, then a prune to the newest 50 heads of every repo
 * of the call; returns the state per "repo@sha". The caller classifies the state. One row per head in a statement (the later wins).
 * `reread`: heads that are no longer the tip, read again; each updates its stored row's readings (state, failing, checks, the
 * state change time and settled state as above) and nothing else: no new row, no prune, and updated_at stays as it was. One
 * UPDATE per slice of heads, however many repos.
 */
export async function saveMainHeads(db: Db, heads: MainHead[], at: string, o: { reread?: boolean } = {}): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!heads.length) return out;
  const last = new Map(heads.map((h) => [`${h.repo}@${h.sha}`, h]));
  const q = queryDb(db);
  if (o.reread) {
    // A head read again after the branch moved on: its own row only, never a new one (a pruned head stays gone), and
    // updated_at unchanged, since it names the head the latest poll saw as the tip (loadLatestMainHeads).
    const rows = [...last.values()];
    const parts = kx.chunks(rows);
    await retryRows(db, () => atomically(db, parts.length, async () => {
      for (const part of parts) {
        const v = kx.valuesTable(db, part.map((h) => ({ v_repo: h.repo, v_sha: h.sha, state: h.state, failing: h.failing, checks: h.checks })),
          // v_repo, not repo: the returned columns are named bare, which a column of v by the same name would make ambiguous (Postgres).
          { v_repo: "text", v_sha: "text", state: "text", failing: "text", checks: "text" }, "v");
        const done = await q.all(q.k.updateTable("main.main_ci as m").from(v)
          .set((eb) => ({
            state: eb.ref("v.state").$castTo<string>(), failing: eb.ref("v.failing").$castTo<string>(), checks: eb.ref("v.checks").$castTo<string>(),
            state_changed_at: eb.case().when("m.state", "=", eb.ref("v.state")).then(eb.ref("m.state_changed_at")).else(at).end(),
            settled_state: eb.case().when("v.state", "in", SETTLED).then(eb.ref("v.state")).else(eb.ref("m.settled_state")).end(),
          }))
          .where((eb) => eb.and([eb("m.repo", "=", eb.ref("v.v_repo")), eb("m.head_sha", "=", eb.ref("v.v_sha"))]))
          .returning(["repo", "head_sha"]));
        const stored = new Set(done.map((r) => `${r.repo}@${r.head_sha}`));
        for (const h of part) if (stored.has(`${h.repo}@${h.sha}`)) out.set(`${h.repo}@${h.sha}`, h.state);
      }
    }));
    return out;
  }
  // Readings upserted on the heads' own rows, then the repos' oldest pruned: a row write.
  const parts = kx.batches([...last.values()]);
  await retryRows(db, () => atomically(db, parts.length + 1, async () => {
    for (const part of parts) {
      await q.run(q.k.insertInto("main.main_ci")
        .values(part.map((h) => ({ repo: h.repo, head_sha: h.sha, branch: h.branch, state: h.state, failing: h.failing, checks: h.checks, committed_at: h.committed_at, headline: h.headline, settled_state: SETTLED.includes(h.state) ? h.state : null, first_seen_at: at, state_changed_at: at, updated_at: at })))
        .onConflict((oc) => oc.columns(["repo", "head_sha"]).doUpdateSet((eb) => ({
          branch: eb.ref("excluded.branch"), state: eb.ref("excluded.state"), failing: eb.ref("excluded.failing"), checks: eb.ref("excluded.checks"),
          committed_at: eb.ref("excluded.committed_at"), headline: eb.ref("excluded.headline"), updated_at: eb.ref("excluded.updated_at"),
          state_changed_at: eb.case().when("main.main_ci.state", "=", eb.ref("excluded.state")).then(eb.ref("main.main_ci.state_changed_at")).else(eb.ref("excluded.updated_at")).end(),
          settled_state: eb.fn.coalesce("excluded.settled_state", "main.main_ci.settled_state"),
        }))));
    }
    const ranked = q.k.selectFrom("main.main_ci as r")
      .select((eb) => ["r.repo", "r.head_sha", eb.fn.agg<number>("row_number").over((o) => o.partitionBy("r.repo")
        .orderBy(eb.fn.coalesce("r.committed_at", "r.first_seen_at"), "desc").orderBy("r.first_seen_at", "desc")).as("rn")])
      .where(kx.inList(db, "r.repo", [...new Set(heads.map((h) => h.repo))]));
    await q.run(q.k.deleteFrom("main.main_ci").where((eb) => eb(eb.refTuple("main.main_ci.repo", "main.main_ci.head_sha"), "in",
      eb.selectFrom(ranked.as("t")).select(["t.repo", "t.head_sha"]).where("t.rn", ">", KEEP_HEADS) as any)));
  }));
  for (const [k, h] of last) out.set(k, h.state);
  return out;
}

/**
 * Stored heads to read again because their checks were still running when the branch moved on: per repo of `tips`, its heads
 * other than the tip just read whose state is `running` and that were first seen at or after `since`, the newest `perRepo` of them.
 * `skip` (keyed `repo@sha`): heads left out, which do not take one of the `perRepo` places.
 */
export async function loadRecheckMainHeads(db: Db, tips: { repo: string; sha: string }[], since: string, perRepo: number, skip: ReadonlySet<string> = new Set()): Promise<{ repo: string; head_sha: string; branch: string }[]> {
  if (!tips.length) return [];
  const q = queryDb(db);
  const ranked = q.k.selectFrom("main.main_ci as m")
    .innerJoin(kx.valuesTable(db, tips.map((t) => ({ repo: t.repo, sha: t.sha })), { repo: "text", sha: "text" }, "t"), (j) => j.onRef("t.repo", "=", "m.repo"))
    .whereRef("m.head_sha", "!=", "t.sha").where("m.state", "=", "running").where("m.first_seen_at", ">=", since)
    .select((eb) => ["m.repo", "m.head_sha", "m.branch", eb.fn.agg<number>("row_number").over((o) => o.partitionBy("m.repo").orderBy("m.first_seen_at", "desc").orderBy("m.head_sha", "desc")).as("rn")]);
  // Skipped heads rank too, so the limit leaves room for as many of them as there are.
  const rows = await q.all(q.k.selectFrom(ranked.as("r")).select(["r.repo", "r.head_sha", "r.branch"]).where("r.rn", "<=", perRepo + skip.size).orderBy("r.repo").orderBy("r.rn"), { label: "mirror.loadRecheckMainHeads" });
  const taken = new Map<string, number>();
  return rows.filter((r) => {
    if (skip.has(`${r.repo}@${r.head_sha}`)) return false;
    const n = taken.get(r.repo) ?? 0;
    taken.set(r.repo, n + 1);
    return n < perRepo;
  });
}

/** Every stored head (without its check list) of tracked repos, per repo; `repos` narrows it, `hiddenOk` is the viewer's repo filter. */
export async function loadMainCi(db: Db, o: { repos?: string[]; hiddenOk?: HiddenRepos } = {}): Promise<Map<string, MainHeadSummary[]>> {
  const out = new Map<string, MainHeadSummary[]>();
  if (o.repos && !o.repos.length) return out;
  const q = queryDb(db);
  return mainCiFrom(await q.all(mainCiQuery(db, o)), out);
}

/** loadMainCi's statement. */
export const mainCiQuery = (db: Db, o: { repos?: string[]; hiddenOk?: HiddenRepos } = {}) => queryDb(db).k.selectFrom("main.main_ci as m").select(SUMMARY).where((eb) => trackedRepo(eb, "m.repo"))
  .$if(!!o.repos, (b) => b.where(kx.inList(db, "m.repo", o.repos!)))
  .$if(!!o.hiddenOk, (b) => b.where(hiddenRepos(db, "m.repo", o.hiddenOk!)))
  .orderBy("m.repo").orderBy("m.first_seen_at").orderBy("m.head_sha");

/** mainCiQuery's rows per repo, as loadMainCi gives them. */
export function mainCiFrom(rows: readonly unknown[], out = new Map<string, MainHeadSummary[]>()): Map<string, MainHeadSummary[]> {
  for (const r of rows as MainHeadSummary[]) (out.get(r.repo) ?? out.set(r.repo, []).get(r.repo)!).push(r);
  return out;
}

/**
 * The heads that decide what a repo's history says (mainci/classify.ts `derive`), oldest first per tracked repo, each by its
 * result (its state once its checks ended, else its settled_state): the newest, the newest settled one, the last green one,
 * the last green or optional one and the first red one after it.
 * Only the newest and the newest settled carry their failing checks.
 */
export async function loadDecidingHeads(db: Db, hidden: HiddenRepos): Promise<Map<string, MainHeadSummary[]>> {
  const out = new Map<string, MainHeadSummary[]>();
  const q = queryDb(db);
  const newestFirst = q.k.selectFrom("main.main_ci as m").select([...SUMMARY, (eb) => eb.fn.agg<number>("row_number").over((o) => o.partitionBy("m.repo")
    .orderBy(eb.fn.coalesce("m.committed_at", "m.first_seen_at"), "desc").orderBy("m.first_seen_at", "desc").orderBy("m.head_sha", "desc")).as("rn")])
    .where((eb) => trackedRepo(eb, "m.repo")).where(hiddenRepos(db, "m.repo", hidden));
  // A head's result: its state once its checks ended, else the last result it had (a rerun of its checks runs).
  const results = q.k.selectFrom(newestFirst.as("n")).selectAll("n")
    .select((eb) => eb.case().when("n.state", "in", SETTLED).then(eb.ref("n.state")).else(eb.ref("n.settled_state")).end().as("result"));
  const marks = q.k.selectFrom(results.as("h")).selectAll("h")
    .select((eb) => eb.fn.min<number | null>(eb.case().when("h.result", "=", "green").then(eb.ref("h.rn")).end()).over((o) => o.partitionBy("h.repo")).as("green_rn"))
    .select((eb) => eb.fn.min<number | null>(eb.case().when("h.result", "in", ["green", "optional"]).then(eb.ref("h.rn")).end()).over((o) => o.partitionBy("h.repo")).as("ok_rn"))
    .select((eb) => eb.fn.min<number | null>(eb.case().when("h.result", "in", SETTLED).then(eb.ref("h.rn")).end()).over((o) => o.partitionBy("h.repo")).as("settled_rn"));
  const red = q.k.selectFrom(marks.as("g")).selectAll("g")
    .select((eb) => eb.fn.max<number | null>(eb.case().when(eb.and([eb("g.result", "=", "red"), eb.or([eb("g.ok_rn", "is", null), eb("g.rn", "<", eb.ref("g.ok_rn"))])])).then(eb.ref("g.rn")).end()).over((o) => o.partitionBy("g.repo")).as("red_rn"));
  const rows = await q.all(q.k.selectFrom(red.as("m")).select([...SUMMARY.filter((c) => c !== "m.failing"), (eb) => eb.case().when(eb.or([eb("m.rn", "=", 1), eb("m.rn", "=", eb.ref("m.settled_rn"))])).then(eb.ref("m.failing")).else("[]").end().as("failing")])
    .where((eb) => eb.or([eb("m.rn", "=", 1), eb("m.rn", "=", eb.ref("m.settled_rn")), eb("m.rn", "=", eb.ref("m.green_rn")), eb("m.rn", "=", eb.ref("m.ok_rn")), eb("m.rn", "=", eb.ref("m.red_rn"))]))
    .orderBy("m.repo").orderBy("m.rn", "desc"));
  for (const r of rows) (out.get(r.repo) ?? out.set(r.repo, []).get(r.repo)!).push(r as MainHeadSummary);
  return out;
}

/** When each kept default-branch head of `repo` was first seen and committed, oldest first, tracked or not (the no-new-failures rule's run bases). */
export async function loadMainHeadTimes(db: Db, repo: string): Promise<{ head_sha: string; first_seen_at: string; committed_at: string | null }[]> {
  const q = queryDb(db);
  return await q.all(q.k.selectFrom("main.main_ci as m").select(["m.head_sha", "m.first_seen_at", "m.committed_at"]).where("m.repo", "=", repo).orderBy("m.first_seen_at"));
}

/**
 * The newest head of `head`'s repo before it (in derive's order: commit time, else first seen, then first seen) whose checks
 * ended or once had a result: the last commit before `head` that CI actually tested. Null when none is kept.
 */
export async function loadTestedMainHeadBefore(db: Db, head: Pick<MainHeadRow, "repo" | "head_sha" | "committed_at" | "first_seen_at">): Promise<MainHeadRow | null> {
  const q = queryDb(db);
  const key = head.committed_at ?? head.first_seen_at;
  const rows = await q.all(q.k.selectFrom("main.main_ci as m").select(kx.cols("main_ci", "m")).where("m.repo", "=", head.repo).where("m.head_sha", "!=", head.head_sha)
    .where((eb) => eb.or([eb("m.state", "in", SETTLED), eb("m.settled_state", "is not", null)]))
    .where((eb) => eb.or([
      eb(eb.fn.coalesce("m.committed_at", "m.first_seen_at"), "<", key),
      eb.and([eb(eb.fn.coalesce("m.committed_at", "m.first_seen_at"), "=", key), eb("m.first_seen_at", "<", head.first_seen_at)]),
    ]))
    .orderBy((eb) => eb.fn.coalesce("m.committed_at", "m.first_seen_at"), "desc").orderBy("m.first_seen_at", "desc").limit(1), { label: "mirror.loadTestedMainHeadBefore" });
  return rows[0] ?? null;
}

/** Heads keyed "repo@sha" (missing ones have no entry). */
export async function loadMainCiAt(db: Db, pairs: { repo: string; sha: string }[]): Promise<Map<string, MainHeadRow>> {
  const out = new Map<string, MainHeadRow>();
  if (!pairs.length) return out;
  const q = queryDb(db);
  for (const part of kx.chunks(pairs)) {
    const rows = await q.all(q.k.selectFrom("main.main_ci as m").select(kx.cols("main_ci", "m")).where(kx.tupleIn(db, ["m.repo", "m.head_sha"], part.map((p) => [p.repo, p.sha]), ["text", "text"])));
    for (const r of rows) out.set(`${r.repo}@${r.head_sha}`, r);
  }
  return out;
}

/** The head the latest poll saw in each repo (every poll refreshes `updated_at` of the tip it reads, so a force push back to an older commit counts; a head read again later (saveMainHeads `reread`) keeps its `updated_at`). */
export async function loadLatestMainHeads(db: Db, repos?: string[]): Promise<Map<string, LatestMainHead>> {
  const out = new Map<string, LatestMainHead>();
  if (repos && !repos.length) return out;
  const q = queryDb(db);
  const rows = repos
    ? await q.all(latestMainHeadsQuery(db, repos))
    : await q.all(q.k.selectFrom(q.k.selectFrom("main.main_ci as m")
      .select((eb) => ["m.repo", "m.head_sha", "m.state", "m.committed_at", "m.updated_at", eb.fn.agg<number>("row_number").over((o) => o.partitionBy("m.repo").orderBy("m.updated_at", "desc").orderBy("m.first_seen_at", "desc")).as("rn")]).as("t"))
      .select(["t.repo", "t.head_sha", "t.state", "t.committed_at", "t.updated_at"]).where("t.rn", "=", 1));
  return latestMainHeadsFrom(rows, out);
}

/** loadLatestMainHeads' statement for named repos: each one's newest row through the index main_ci_repo_latest, so the repo's history is never read whole. */
export function latestMainHeadsQuery(db: Db, repos: readonly string[]) {
  const q = queryDb(db);
  const newest = q.k.selectFrom("main.main_ci as x").select("x.head_sha").whereRef("x.repo", "=", "r.repo" as never).orderBy("x.updated_at", "desc").orderBy("x.first_seen_at", "desc").limit(1);
  return q.k.selectFrom(kx.valuesTable(db, repos.map((repo) => ({ repo })), { repo: "text" }, "r"))
    .innerJoin("main.main_ci as m", (j) => j.onRef("m.repo", "=", "r.repo").on("m.head_sha", "=", newest))
    .select(["m.repo", "m.head_sha", "m.state", "m.committed_at", "m.updated_at"]);
}

/** Adds loadLatestMainHeads' rows to `out`, by repo. */
export function latestMainHeadsFrom(rows: readonly { repo: string; head_sha: string; state: string; committed_at: string | null; updated_at: string }[], out = new Map<string, LatestMainHead>()): Map<string, LatestMainHead> {
  for (const r of rows) out.set(r.repo, { head_sha: r.head_sha, state: r.state, committed_at: r.committed_at, updated_at: r.updated_at });
  return out;
}

/** Default-branch heads per repo whose CI times tell how long the repo's CI takes (src/core/rules.ts ciReportBound). */
const CI_TIME_HEADS = 20;

/**
 * Per repo, the time (ms) its newest settled default-branch heads took from first seen to their settled state; heads first seen
 * already settled tell nothing and are left out.
 */
export async function loadMainCiTimes(db: Db): Promise<Map<string, number[]>> {
  const q = queryDb(db);
  const ranked = q.k.selectFrom("main.main_ci as m").where("m.state", "in", SETTLED).whereRef("m.state_changed_at", ">", "m.first_seen_at")
    // Not the heads a re-read settled: their state_changed_at (after updated_at) is when the poll asked again, not when CI ended.
    .whereRef("m.state_changed_at", "<=", "m.updated_at")
    .select((eb) => ["m.repo", "m.first_seen_at", "m.state_changed_at", eb.fn.agg<number>("row_number").over((o) => o.partitionBy("m.repo").orderBy("m.first_seen_at", "desc")).as("rn")]);
  const rows = await q.all(q.k.selectFrom(ranked.as("t")).select(["t.repo", "t.first_seen_at", "t.state_changed_at"]).where("t.rn", "<=", CI_TIME_HEADS), { label: "mirror.loadMainCiTimes" });
  const out = new Map<string, number[]>();
  for (const r of rows) {
    const ms = Date.parse(r.state_changed_at) - Date.parse(r.first_seen_at);
    if (Number.isFinite(ms) && ms > 0) out.set(r.repo, [...(out.get(r.repo) ?? []), ms]);
  }
  return out;
}
