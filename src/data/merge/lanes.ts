// Merge lanes: one row per repo (merge_lanes) saying when its next merge pass is due and which merge job holds it. A merge job's
// workers claim due lanes under a lease, `FOR UPDATE SKIP LOCKED` on Postgres (SQLite writes one at a time), so repos pass side
// by side in as many jobs as run, and a slow repo holds only its own lane. A lane wakes when its repo's merge queue changes (the
// core's `request-merge` and `leave-merge` effects), when its own pass left work (the queue or a car in flight: polled, since CI
// and the default branch move outside AutoCraft), and when a holder's lease runs out. Every statement here is one round trip.
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { retryRows } from "../../db/rows.ts";
import { ACTIVE_BATCH } from "./types.ts";

/** A lane a worker claimed: its repo, and when it came due (its queue age runs from then). */
export type ClaimedLane = { repo: string; dueAt: string | null };

/** Tracked repos with a merge queue or a car in flight whose lane is missing or asleep: a wake that never came is made up for. */
const busyAsleep = (db: Db) => {
  const k = queryDb(db).k;
  return k.selectFrom((eb) => eb.selectFrom("item_state").select("repo").where("merge_head", "is not", null)
    .union(eb.selectFrom("merge_batches").select("repo").where("state", "in", ACTIVE_BATCH)).as("b"))
    .select("b.repo")
    .where("b.repo", "in", (eb) => eb.selectFrom("tracked_repos").select("name"))
    .where((eb) => eb.not(eb.exists(eb.selectFrom("merge_lanes as l").select(eb.lit(1).as("one")).whereRef("l.repo", "=", "b.repo").where("l.due_at", "is not", null))));
};

/** The due wakes: pending `kinds` effects (the merge wakes) whose time has come. */
const dueWakes = (db: Db, kinds: readonly string[], now: string) =>
  queryDb(db).k.selectFrom("effects").where("kind", "in", kinds).where("state", "=", "pending").where("next_at", "<=", now);

/**
 * Wakes lanes: each repo with a due wake (`kinds`) is due at `at`, and so is each busy repo whose lane is missing or asleep; the
 * wakes are done. A lane already due earlier keeps its time. One round trip: the lanes' upsert, then the wakes of repos whose lane
 * is due by then (a wake stored between the two stays pending for the next call). Returns the wakes it took.
 */
export async function wakeMergeLanes(db: Db, kinds: readonly string[], now: string, at: string): Promise<number> {
  const q = queryDb(db);
  const woken = (k: typeof q.k) => k.selectFrom(() => dueWakes(db, kinds, now).select("repo").union(busyAsleep(db)).as("w"))
    .select((eb) => ["w.repo", eb.val(at).as("due_at")])
    .where("w.repo", "in", (eb) => eb.selectFrom("tracked_repos").select("name"));
  const [, done] = await retryRows(db, () => q.batch([
    q.k.insertInto("merge_lanes").columns(["repo", "due_at"]).expression(woken(q.k))
      .onConflict((oc) => oc.column("repo").doUpdateSet({ due_at: (eb) => eb.ref("excluded.due_at") })
        .where((eb) => eb.or([eb("merge_lanes.due_at", "is", null), eb("merge_lanes.due_at", ">", eb.ref("excluded.due_at"))]))),
    q.k.updateTable("effects").set((eb) => ({ state: "done", tries: eb("tries", "+", 1), done_at: now }))
      .where("kind", "in", kinds).where("state", "=", "pending").where("next_at", "<=", now)
      .where("repo", "in", (eb) => eb.selectFrom("merge_lanes").select("repo").where("due_at", "<=", at)),
  ], { rows: true }));
  return done?.changes ?? 0;
}

/** Makes `repo`'s lane due at `at` unless it is due earlier (a push to its default branch, a car's CI that ended). One statement. */
export async function wakeMergeLane(db: Db, repo: string, at: string): Promise<void> {
  const q = queryDb(db);
  await retryRows(db, () => q.batch([q.k.insertInto("merge_lanes").values({ repo, due_at: at })
    .onConflict((oc) => oc.column("repo").doUpdateSet({ due_at: (eb) => eb.ref("excluded.due_at") })
      .where((eb) => eb.or([eb("merge_lanes.due_at", "is", null), eb("merge_lanes.due_at", ">", eb.ref("excluded.due_at"))])))], { rows: true }));
}

/**
 * Claims up to `limit` due lanes for `holder` until `leaseUntil`, the earliest due first: lanes free, or held by `holder` itself (a
 * job that resumed). The lane's due time becomes the lease's end, so a holder that never finishes leaves it due again then. One
 * statement; on Postgres a lane another worker is claiming is passed over, not waited for.
 */
export async function claimMergeLanes(db: Db, o: { holder: string; at: string; leaseUntil: string; limit: number }): Promise<ClaimedLane[]> {
  if (o.limit <= 0) return [];
  const q = queryDb(db);
  const [r] = await q.batch([q.k.updateTable("merge_lanes")
    .set((eb) => ({ waited_from: eb.ref("due_at"), due_at: o.leaseUntil, lease_until: o.leaseUntil, holder: o.holder, claimed_at: o.at }))
    .where("repo", "in", (eb) => eb.selectFrom("merge_lanes as c").select("c.repo")
      .where("c.due_at", "<=", o.at)
      .where((e) => e.or([e("c.lease_until", "is", null), e("c.lease_until", "<=", o.at), e("c.holder", "=", o.holder)]))
      .where("c.repo", "in", (e) => e.selectFrom("tracked_repos").select("name"))
      .orderBy("c.due_at").orderBy("c.repo").limit(o.limit)
      .$if(db.dialect === "postgres", (b) => b.forUpdate().skipLocked()))
    .returning(["repo", "waited_from"])], { rows: true });
  return (r?.rows ?? []).map((x) => ({ repo: String(x.repo), dueAt: (x.waited_from as string | null) ?? null }));
}

/**
 * Ends `holder`'s pass of `repo`'s lane: free again; due when a wake came during the pass (at the wake's time), at `again` when
 * the pass left work (its time was up), at `pollAt` when it failed; else at `at` when a row joined the queue after the pass read
 * it (`queued`: the rows it read, as src/merge/adapter.ts queueMark writes them), at `pollAt` when the repo still has a merge
 * queue or a car in flight, asleep otherwise. Returns when the lane is due (null: asleep, or not `holder`'s). One statement.
 */
export async function finishMergeLane(db: Db, o: { repo: string; holder: string; at: string; passMs: number; again: string | null; failed: boolean; pollAt: string; queued?: readonly string[] }): Promise<string | null> {
  const q = queryDb(db);
  const [r] = await q.batch([q.k.updateTable("merge_lanes").set((eb) => {
    // A wake during the pass moved due_at before the lease's end (claimMergeLanes set it to the end).
    const woken = eb.case().when(eb.and([eb("due_at", "is not", null), eb("lease_until", "is not", null), eb("due_at", "<", eb.ref("lease_until"))])).then(eb.ref("due_at"));
    const busy = eb.or([
      eb.exists(eb.selectFrom("item_state").select(eb.lit(1).as("one")).where("item_state.repo", "=", o.repo).where("item_state.merge_head", "is not", null)),
      eb.exists(eb.selectFrom("merge_batches").select(eb.lit(1).as("one")).where("merge_batches.repo", "=", o.repo).where("merge_batches.state", "in", ACTIVE_BATCH)),
    ]);
    // A queue row the pass did not read: queued (or queued again at another head) meanwhile.
    const queuedAfter = o.queued === undefined ? null : eb.exists(eb.selectFrom("item_state").select(eb.lit(1).as("one"))
      .where("item_state.repo", "=", o.repo).where("item_state.merge_head", "is not", null)
      .$if(o.queued.length > 0, (b) => b.where((e) => e(kx.concat(kx.concat(kx.concat(kx.concat("item_state.number", e.val("@")), "item_state.merge_head"), e.val("@")),
        e.fn.coalesce("item_state.merge_queued_at", e.val("null"))), "not in", [...o.queued!]))));
    const due = o.again !== null ? woken.else(eb.val<string | null>(o.again)).end()
      : o.failed ? woken.else(eb.val<string | null>(o.pollAt)).end()
      : (queuedAfter ? woken.when(queuedAfter).then(eb.val<string | null>(o.at)) : woken).when(busy).then(eb.val<string | null>(o.pollAt)).else(eb.val<string | null>(null)).end();
    return { holder: null, lease_until: null, passed_at: o.at, pass_ms: Math.round(o.passMs), due_at: due };
  }).where("repo", "=", o.repo).where("holder", "=", o.holder).returning(["due_at"])], { rows: true });
  return (r?.rows?.[0]?.due_at as string | null | undefined) ?? null;
}

/**
 * What the schedule needs to queue a merge job, in one wave: whether a merge wake (`kinds`) is due, the lanes due and free at `at`,
 * and whether a busy repo's lane is missing or asleep.
 */
export async function mergeLanesDue(db: Db, kinds: readonly string[], now: string, at: string): Promise<{ wake: boolean; lanes: number; asleep: boolean }> {
  const q = queryDb(db);
  const [wake, lanes, asleep] = await db.together(() => Promise.all([
    q.get(dueWakes(db, kinds, now).select("id").limit(1)),
    q.get(q.k.selectFrom("merge_lanes").select((eb) => eb.fn.countAll<number>().as("n")).where("due_at", "<=", at)
      .where((eb) => eb.or([eb("lease_until", "is", null), eb("lease_until", "<=", at)]))
      .where("repo", "in", (eb) => eb.selectFrom("tracked_repos").select("name"))),
    q.get(busyAsleep(db).limit(1)),
  ]));
  return { wake: !!wake, lanes: Number(lanes?.n ?? 0), asleep: !!asleep };
}

/** Whether a merge pass holds `repo`'s lane at `at`. */
export async function mergeLaneHeld(db: Db, repo: string, at: string): Promise<boolean> {
  const q = queryDb(db);
  return !!(await q.get(q.k.selectFrom("merge_lanes").select("repo").where("repo", "=", repo).where("lease_until", ">", at)));
}

/** Every lane, for views and tests. */
export async function loadMergeLanes(db: Db): Promise<{ repo: string; dueAt: string | null; leaseUntil: string | null; holder: string | null; passedAt: string | null; passMs: number | null }[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("merge_lanes").select(["repo", "due_at", "lease_until", "holder", "passed_at", "pass_ms"]).orderBy("repo"));
  return rows.map((r) => ({ repo: r.repo, dueAt: r.due_at, leaseUntil: r.lease_until, holder: r.holder, passedAt: r.passed_at, passMs: r.pass_ms === null ? null : Number(r.pass_ms) }));
}
