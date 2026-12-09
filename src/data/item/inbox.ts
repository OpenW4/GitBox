// The event inbox (src/item/events.ts): events stored with an emitter's write transaction, deleted once the reducer applied
// them. The item step applies what a crash or a failed reduce left.
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import type { Event } from "../../item/contract.ts";
import * as kx from "../../db/kx.ts";
import { atomically, retryRows } from "../../db/rows.ts";

export type InboxRow = { id: number; event: Event; tries: number; nextAt: string };

/**
 * Stores events; returns their ids in order. Call inside the emitter's write transaction. Inside a pipelined write the insert is
 * deferred: the ids are filled once it was sent, which for an insert that travels with the COMMIT is after the commit (read them in afterCommit).
 */
export async function addInbox(db: Db, events: readonly Event[], at: string, nextAt: string): Promise<number[]> {
  if (!events.length) return [];
  const q = queryDb(db);
  const ids: number[] = [];
  if (q.defers()) {
    await q.defer(q.k.with("ins", () => q.k.insertInto("main.item_event_inbox").values(events.map((e) => ({ event: JSON.stringify(e), tries: 0, next_at: nextAt, created_at: at }))).returning("id"))
      .selectFrom("ins").select("ins.id").orderBy("ins.id"), { onRows: (rows) => { ids.push(...rows.map((r) => Number(r.id))); } });
    return ids;
  }
  await db.write(async () => {
    // A write may run again (src/db/write-mode.ts): nothing of a try that rolled back is kept.
    ids.length = 0;
    // The ids follow the order of the rows, as in the deferred insert.
    for (const part of kx.batches(events)) {
      const rows = await q.all(q.k.insertInto("main.item_event_inbox").values(part.map((e) => ({ event: JSON.stringify(e), tries: 0, next_at: nextAt, created_at: at }))).returning("id"));
      ids.push(...rows.map((r) => Number(r.id)).sort((a, b) => a - b));
    }
  });
  return ids;
}

export async function removeInbox(db: Db, id: number): Promise<void> {
  const q = queryDb(db);
  // One row by id: a row write, so the reducer's applied events never wait for the writer lock.
  await retryRows(db, () => atomically(db, 1, () => q.run(q.k.deleteFrom("main.item_event_inbox").where("id", "=", id))));
}

/** removeInbox for the rows of a page the reducer applied together, in one statement. */
export async function removeInboxMany(db: Db, ids: readonly number[]): Promise<void> {
  if (!ids.length) return;
  if (ids.length === 1) return await removeInbox(db, ids[0]!);
  const q = queryDb(db);
  // Rows by id: a row write, as removeInbox.
  await retryRows(db, () => atomically(db, 1, () => q.run(q.k.deleteFrom("main.item_event_inbox").where(kx.inList(db, "id", [...ids], "bigint")))));
}

/** A failed application: tried again at `nextAt`, or failed for good when `nextAt` is null. */
export async function retryInbox(db: Db, id: number, o: { tries: number; nextAt: string | null; at: string; error: string }): Promise<void> {
  const q = queryDb(db);
  await retryRows(db, () => atomically(db, 1, () => q.run(q.k.updateTable("main.item_event_inbox")
    .set({ tries: o.tries, error: o.error.slice(0, 500), ...(o.nextAt === null ? { failed_at: o.at } : { next_at: o.nextAt }) }).where("id", "=", id))));
}

/** Rows due by `now`, oldest first, each claimed until `leaseUntil` so two item steps apply a row once. */
export async function claimDueInbox(db: Db, now: string, leaseUntil: string, limit: number): Promise<InboxRow[]> {
  const q = queryDb(db);
  return await db.write(async () => {
    const rows = await q.all(q.k.selectFrom("main.item_event_inbox").select(["id", "event", "tries", "next_at"])
      .where("failed_at", "is", null).where("next_at", "<=", now).orderBy("id").limit(limit));
    const out: InboxRow[] = [];
    for (const r of rows) {
      const hit = await q.run(q.k.updateTable("main.item_event_inbox").set({ next_at: leaseUntil }).where("id", "=", r.id).where("next_at", "=", r.next_at));
      if (hit.changes > 0) out.push({ id: Number(r.id), event: JSON.parse(r.event) as Event, tries: Number(r.tries), nextAt: leaseUntil });
    }
    return out;
  });
}

/** Whether a row is due by `now`. */
export async function inboxDue(db: Db, now: string): Promise<boolean> {
  const q = queryDb(db);
  return !!(await q.get(q.k.selectFrom("main.item_event_inbox").select("id").where("failed_at", "is", null).where("next_at", "<=", now).limit(1)));
}

/** Rows whose retries ran out. */
export async function countFailedInbox(db: Db): Promise<number> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("main.item_event_inbox").select((eb) => eb.fn.countAll<number>().as("n")).where("failed_at", "is not", null));
  return Number(r?.n ?? 0);
}

/** Failed rows due again at `now` (new code may apply them). Returns how many. */
export async function releaseFailedInbox(db: Db, now: string): Promise<number> {
  const q = queryDb(db);
  const r = await db.write(() => q.run(q.k.updateTable("main.item_event_inbox").set({ failed_at: null, tries: 0, next_at: now }).where("failed_at", "is not", null)));
  return r.changes;
}
