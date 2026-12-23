// The outside findings fix tasks listed (outside_findings, outside_listings; src/task/outside.ts): written when a task's first try
// lists them, read by its later tries and continuations so they list the same ones under the same numbers, and settled with the
// outcome its run's end gave each, which the fix-up's check confirms or replaces. One row per finding of the item: the latest
// outcome wins. Each write is run as a row write (src/db/rows.ts).
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import * as kx from "../../db/kx.ts";
import { atomically, retryRows } from "../../db/rows.ts";
import type { ItemKey } from "../../item/contract.ts";
import type { OutsideOutcome, OutsidePart, OutsideRef } from "../../task/contract.ts";

/** Why a row's author counted, stored with the read_at of the listing it was confirmed for: a row whose listing was replaced without it has none. */
const accessOf = (stored: string | null, readAt: string): OutsidePart["access"] | null => (stored === `write@${readAt}` ? "write" : stored === `app@${readAt}` ? "app" : null);

/** An outside finding as a task's listing keeps it. */
export type ListedOutside = Omit<OutsidePart, "access"> & { access: OutsidePart["access"] | null };

/**
 * The outside findings task `taskId` listed, by part number ([] when it listed none); null when it has not listed yet.  Each says
 * why its author counted when it was listed (`access`, null when this listing did not keep it); a run checks it again
 * (src/task/review/outside-access.ts stillCounted). 2 statements.
 */
export async function loadListedOutside(db: Db, taskId: number): Promise<ListedOutside[] | null> {
  const q = queryDb(db);
  const listing = await q.get(q.k.selectFrom("main.outside_listings").select("listed").where("task_id", "=", taskId));
  if (!listing) return null;
  if (!Number(listing.listed)) return [];
  const rows = await q.all(q.k.selectFrom("main.outside_findings").select(["finding_id", "kind", "n", "login", "access", "url", "path", "line", "text", "last_at", "read_at"]).where("task_id", "=", taskId).orderBy("n"));
  return rows.map((r) => ({
    id: r.finding_id, kind: r.kind === "review" ? "review" : "thread", n: Number(r.n), login: r.login, access: accessOf(r.access, r.read_at), url: r.url, at: r.last_at, text: r.text,
    ...(r.path !== null && { file: r.path }), ...(r.path !== null && r.line !== null && { line: Number(r.line) }),
  }));
}

/** The highest part number any task gave an outside finding of `item`; 0 for none. 1 statement. */
export async function maxOutsideN(db: Db, item: ItemKey): Promise<number> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("main.outside_findings").select((eb) => eb.fn.max("n").as("n")).where("repo", "=", item.repo).where("number", "=", item.number));
  return Number(r?.n ?? 0);
}

/**
 * Records that task `taskId` listed `parts` (none at all is recorded too), in one transaction. A finding an earlier task listed
 * moves to this task under its new number; its latest outcome stays until this task settles it. 1 or 2 statements.
 */
export async function insertListedOutside(db: Db, taskId: number, item: ItemKey, parts: readonly OutsidePart[], at: string): Promise<void> {
  const q = queryDb(db);
  await retryRows(db, () => atomically(db, parts.length ? 2 : 1, async () => {
    await q.run(q.k.insertInto("main.outside_listings").values({ task_id: taskId, listed: parts.length, read_at: at }).onConflict((oc) => oc.column("task_id").doNothing()));
    if (!parts.length) return;
    await q.run(q.k.insertInto("main.outside_findings").values(parts.map((p) => ({
      repo: item.repo, number: item.number, finding_id: p.id, task_id: taskId, kind: p.kind, n: p.n, login: p.login, access: `${p.access}@${at}`, url: p.url,
      path: p.file ?? null, line: p.line ?? null, text: p.text, last_at: p.at, read_at: at,
    }))).onConflict((oc) => oc.columns(["repo", "number", "finding_id"]).doUpdateSet(kx.excluded(["task_id", "kind", "n", "login", "access", "url", "path", "line", "text", "last_at", "read_at"]))));
  }));
}

/** Takes findings `ids` out of task `taskId`'s listing for good, and out of the item's stored reading, so they start no fix-up until a live read confirms them. 3 statements. */
export async function unlistOutside(db: Db, taskId: number, item: ItemKey, ids: readonly string[]): Promise<void> {
  const q = queryDb(db);
  await retryRows(db, () => atomically(db, 3, async () => {
    await q.run(q.k.updateTable("main.outside_findings").set({ access: null }).where("task_id", "=", taskId).where("finding_id", "in", [...ids]));
    const read = await q.get(q.k.selectFrom("main.outside_reads").select("open").where("repo", "=", item.repo).where("number", "=", item.number));
    const open = openOf(read?.open ?? null);
    if (open) await q.run(q.k.updateTable("main.outside_reads").set({ open: JSON.stringify(open.filter((f) => !ids.includes(f.id))) }).where("repo", "=", item.repo).where("number", "=", item.number));
  }));
}

/** Records the outcome task `taskId`'s run gave each of its outside findings, at `head`. One statement per outcome. */
export async function settleOutside(db: Db, taskId: number, item: ItemKey, outcomes: readonly OutsideOutcome[], head: string | null, at: string): Promise<void> {
  const q = queryDb(db);
  for (const o of outcomes) {
    await retryRows(db, () => atomically(db, 1, async () => await q.run(q.k.updateTable("main.outside_findings")
      .set({ outcome: o.outcome, reason: o.reason ?? null, lens: o.lens ?? null, head, settled_at: at, checked_at: null })
      .where("repo", "=", item.repo).where("number", "=", item.number).where("finding_id", "=", o.id).where("task_id", "=", taskId))));
  }
}

/**
 * Records a fix-up check's reading of outside findings of `item`: each was read at `at`, and one it planned again (`planned`) has the
 * outcome `planned` in place of the fix-up's. One statement per finding.
 */
export async function checkOutside(db: Db, item: ItemKey, checks: readonly { id: string; planned: boolean }[], at: string): Promise<void> {
  const q = queryDb(db);
  for (const c of checks) {
    await retryRows(db, () => atomically(db, 1, async () => await q.run(q.k.updateTable("main.outside_findings")
      .set({ checked_at: at, ...(c.planned && { outcome: "planned" }) })
      .where("repo", "=", item.repo).where("number", "=", item.number).where("finding_id", "=", c.id))));
  }
}

/**
 * A pull request's latest outside reading (outside_reads) that worked: `open` is every open outside finding at `head`, without its
 * text, and null while no read worked (`head` is then the first failed read's, and null when none was made). A stored reading with a finding
 * that does not say why its author counts (OutsideRef.access) is no reading (`open` null): the pull request is read again. `failures`:
 * the reads in a row that failed since, at `failedHead`. `reviews`: when each login's newest review was submitted, as the mirror holds them.
 */
export type OutsideRead = { head: string | null; at: string | null; open: OutsideRef[] | null; failures: number; failedHead: string | null; reviews: { author: string; at: string }[] };

const refOf = (x: Record<string, unknown>): OutsideRef[] => {
  if (typeof x.id !== "string" || typeof x.at !== "string" || typeof x.login !== "string" || (x.access !== "write" && x.access !== "app")) return [];
  return [{
    id: x.id, at: x.at, login: x.login, access: x.access, kind: x.kind === "review" ? "review" : "thread", url: typeof x.url === "string" ? x.url : null,
    ...(typeof x.posted === "string" && { posted: x.posted }), ...(typeof x.file === "string" && { file: x.file }), ...(typeof x.file === "string" && typeof x.line === "number" && { line: x.line }),
  }];
};

const openOf = (s: string | null): OutsideRead["open"] => {
  if (s === null) return null;
  try {
    const v = JSON.parse(s) as unknown;
    if (!Array.isArray(v)) return null;
    const refs = v.flatMap((x) => (x && typeof x === "object" ? refOf(x as Record<string, unknown>) : []));
    return refs.length === v.length ? refs : null;
  } catch {
    return null;
  }
};

type Pairs = readonly (readonly [string, number])[];

/** outsideReadsFrom's statement: the outside reading and review times of each of the PRs `pairs` names that has a reading or is approved for merge. */
export const outsideReadsQuery = (db: Db, pairs: Pairs) => queryDb(db).k.selectFrom(kx.refPairs(db, pairs, "k"))
  .leftJoin("main.outside_reads as o", (j) => j.onRef("o.repo", "=", "k.repo").onRef("o.number", "=", "k.number"))
  .leftJoin("main.item_state as s", (j) => j.onRef("s.repo", "=", "k.repo").onRef("s.number", "=", "k.number"))
  .select((eb) => ["k.repo", "k.number", "o.head", "o.read_at", "o.open", "o.failures", "o.failed_head",
    kx.jsonRows(db, eb.selectFrom("main.comments as c").select((e) => ["c.author", e.fn.max("c.created_at").as("at")]).whereRef("c.repo", "=", "k.repo").whereRef("c.number", "=", "k.number")
      .where("c.kind", "=", "review").where("c.author", "is not", null).where("c.created_at", "is not", null).groupBy("c.author")).as("reviews")])
  .where((eb) => eb.or([eb("o.repo", "is not", null), eb.and([eb("s.goal", "=", "merge"), eb("s.approved_by", "is not", null)])]));

/** outsideReadsQuery's rows into `out`, by item id. */
export function outsideReadsFrom(rows: readonly Record<string, any>[], out = new Map<string, OutsideRead>()): Map<string, OutsideRead> {
  for (const r of rows) out.set(`${r.repo}#${Number(r.number)}`, {
    head: r.head ?? null, at: r.read_at ?? null, open: openOf(r.open ?? null), failures: Number(r.failures ?? 0), failedHead: r.failed_head ?? null, reviews: kx.parseJsonRows<{ author: string; at: string }>(r.reviews ?? null),
  });
  return out;
}

/** The latest outside reading and review times of each of `keys` that has a reading or is approved for merge, by item id. 1 statement per chunk. */
export async function loadOutsideReads(db: Db, keys: readonly ItemKey[]): Promise<Map<string, OutsideRead>> {
  const out = new Map<string, OutsideRead>();
  const q = queryDb(db);
  for (const part of kx.chunks(keys)) outsideReadsFrom(await q.all(outsideReadsQuery(db, part.map((k) => [k.repo, k.number] as const))), out);
  return out;
}

/**
 * Stores a live reading of `item`'s open outside findings at `head`, which GitHub confirmed is the PR's head, or a failed read there.
 * `open` from a read that worked replaces the reading, whatever head it was at, and ends the failures, unless the stored reading was
 * taken later (`at`): two reads can end in the other order than they were taken. A failed read (null) leaves
 * the reading as it is, at any head, and counts the failures in a row at `head`. Returns the failures in a row at `head` now.
 * 2 statements.
 */
export async function saveOutsideRead(db: Db, item: ItemKey, head: string, open: readonly OutsideRef[] | null, at: string): Promise<number> {
  const q = queryDb(db);
  const key = { repo: item.repo, number: item.number };
  if (open) {
    const kept = open.map((f) => ({ id: f.id, at: f.at, kind: f.kind, login: f.login, access: f.access, url: f.url, ...(f.posted && { posted: f.posted }), ...(f.file && { file: f.file }), ...(f.line && { line: f.line }) }));
    const row = { head, read_at: at, open: JSON.stringify(kept), failed_head: null, failures: 0, failed_at: null };
    await retryRows(db, () => atomically(db, 1, async () => await q.run(q.k.insertInto("main.outside_reads").values({ ...key, ...row })
      .onConflict((oc) => oc.columns(["repo", "number"]).doUpdateSet(kx.excluded(["head", "read_at", "open", "failed_head", "failures", "failed_at"]))
        .where((eb) => { const was = eb.ref("outside_reads.read_at" as never); return eb.or([eb(was, "is", null as never), eb(was, "<=", at as never)]); })))));
    return 0;
  }
  return await retryRows(db, () => atomically(db, 2, async () => {
    const was = await q.get(q.k.selectFrom("main.outside_reads").select(["failed_head", "failures"]).where("repo", "=", item.repo).where("number", "=", item.number));
    const failures = (was?.failed_head === head ? Number(was.failures) : 0) + 1;
    await q.run(q.k.insertInto("main.outside_reads").values({ ...key, head, read_at: null, open: null, failed_head: head, failures, failed_at: at })
      .onConflict((oc) => oc.columns(["repo", "number"]).doUpdateSet(kx.excluded(["failed_head", "failures", "failed_at"]))));
    return failures;
  }));
}
