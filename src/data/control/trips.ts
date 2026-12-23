// Circuit breakers: a repo's merge breaker (`merge:<repo>`) and its resume.
import { breakersChanged } from "./core-events.ts";
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { addAudit } from "./audit.ts";
import { TRAIN_NAME } from "../../core/scope.ts";
import type { TripRow } from "./types.ts";
import { shownRepo } from "../../owners.ts";

/** A refused resume; `status` is the HTTP status the dashboard answers with. */
export class TripError extends Error {
  status = 400;
}

const evidenceOf = (text: string): string[] => {
  try {
    const v = JSON.parse(text) as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
};

async function rows(db: Db, f: { active?: boolean; keys?: string[] }): Promise<Map<string, TripRow>> {
  if (f.keys && !f.keys.length) return new Map();
  return tripsOf(await queryDb(db).all(tripsQuery(db, f)));
}

/**
 * The trips' rows, oldest first: loadTrips's statement, for a reader that runs it inside a larger one. A break whose expiry has
 * passed is not active any more, so it is left out here whatever the filter asks (expireTrips clears it at the next sweep).
 */
export const tripsQuery = (db: Db, f: { active?: boolean; keys?: string[] }) =>
  queryDb(db).k.selectFrom("main.stage_trips").select(["stage", "active", "reason", "evidence", "tripped_at", "cleared_at", "cleared_by", "expires_at"])
    .where((eb) => eb.or([eb("active", "=", 0), eb("expires_at", "is", null), eb("expires_at", ">", new Date().toISOString())]))
    .$if(f.active !== undefined, (b) => b.where("active", "=", f.active ? 1 : 0))
    .$if(!!f.keys, (b) => b.where(kx.inList(db, "stage", f.keys!))).orderBy("tripped_at").orderBy("stage");

/** The trips of tripsQuery's rows, by breaker. */
export function tripsOf(found: readonly { stage: string; active: number; reason: string; evidence: string; tripped_at: string; cleared_at: string | null; cleared_by: string | null; expires_at?: string | null }[]): Map<string, TripRow> {
  return new Map(found.map((r) => [r.stage, { stage: r.stage, active: Number(r.active) === 1, reason: r.reason, evidence: evidenceOf(r.evidence), trippedAt: r.tripped_at, clearedAt: r.cleared_at, clearedBy: r.cleared_by, expiresAt: r.expires_at ?? null }]));
}

/** Active trips by default (`active: false` gives the cleared ones), oldest first; `keys` limits them to those breakers. */
export async function loadTrips(db: Db, f?: { active?: boolean; keys?: string[] }): Promise<Map<string, TripRow>> {
  return await rows(db, { active: f?.active ?? true, keys: f?.keys });
}

/** The breaker's row whether active or cleared. */
export async function loadTrip(db: Db, key: string): Promise<TripRow | undefined> {
  return (await rows(db, { keys: [key] })).get(key);
}

/** Joins the reasons of one trip: a trip that gained a cause while active lists every cause. */
const TRIP_REASON_SEPARATOR = "; ";

/** Tries of a compare-and-set on a trip row that another writer changes in between. */
const CAS_TRIES = 3;

type RawTrip = { stage: string; active: number; reason: string; evidence: string };

/** The stored rows of `keys` as written (reason and evidence text), for a compare-and-set on them. */
async function rawRows(db: Db, keys: string[]): Promise<Map<string, RawTrip>> {
  if (!keys.length) return new Map();
  const q = queryDb(db);
  const found = await q.all(q.k.selectFrom("main.stage_trips").select(["stage", "active", "reason", "evidence"]).where(kx.inList(db, "stage", keys)));
  return new Map(found.map((r) => [r.stage, r]));
}

const tripRowOf = (r: RawTrip): Pick<TripRow, "stage" | "reason" | "evidence"> => ({ stage: r.stage, reason: r.reason, evidence: evidenceOf(r.evidence) });

/**
 * Compare-and-set (`ON CONFLICT ... WHERE active = 0 RETURNING`): trips each key that is not active already and returns those
 * keys, with one `stage-trip` audit row each. A repeated key takes its first row. Joins the caller's transaction.
 * `append`: a key that is active already gains a reason it does not list yet, with that reason's evidence (one `stage-trip`
 * audit row each), so a later cause is kept and a resume sees it; such a key is not returned. The append is a compare-and-set
 * on the row's reason and evidence, read again when another writer changed them, so concurrent causes are all kept; a trip
 * resumed in between is tripped anew.
 */
export async function tripStage(db: Db, rowsIn: { key: string; reason: string; evidence: string[]; at: string }[], o: { append?: boolean } = {}): Promise<string[]> {
  const first = new Map<string, (typeof rowsIn)[number]>();
  for (const r of rowsIn) if (!first.has(r.key)) first.set(r.key, r);
  const unique = [...first.values()];
  if (!unique.length) return [];
  db.requireWriter("breaker trips");
  const q = queryDb(db);
  const insert = async (list: typeof unique): Promise<Set<string>> => new Set((await q.all(q.k.insertInto("main.stage_trips")
    .values(list.map((r) => ({ stage: r.key, active: 1, reason: r.reason, evidence: JSON.stringify(r.evidence), tripped_at: r.at, expires_at: null })))
    .onConflict((oc) => oc.column("stage").doUpdateSet(kx.excluded(["active", "reason", "evidence", "tripped_at", "expires_at"])).where((eb) => eb(eb.ref("stage_trips.active" as never), "=", 0 as never)))
    .returning("stage"))).map((r) => r.stage));
  const out = await db.write(async () => {
    const tripped = await insert(unique);
    const added: typeof unique = [];
    if (o.append) {
      let todo = unique.filter((r) => !tripped.has(r.key));
      for (let i = 0; i < CAS_TRIES && todo.length; i++) {
        const stored = await rawRows(db, todo.map((r) => r.key));
        const again: typeof unique = [];
        for (const r of todo) {
          const t = stored.get(r.key);
          if (!t || t.active !== 1) {
            if ((await insert([r])).has(r.key)) tripped.add(r.key);
            else again.push(r);
            continue;
          }
          const row = tripRowOf(t);
          if (row.reason.split(TRIP_REASON_SEPARATOR).includes(r.reason)) continue;
          const evidence = [...row.evidence, ...r.evidence.filter((e) => !row.evidence.includes(e))];
          const won = await q.all(q.k.updateTable("main.stage_trips").set({ reason: `${t.reason}${TRIP_REASON_SEPARATOR}${r.reason}`, evidence: JSON.stringify(evidence) })
            .where("stage", "=", r.key).where("active", "=", 1).where("reason", "=", t.reason).where("evidence", "=", t.evidence).returning("stage"));
          if (won.length) added.push(r);
          else again.push(r);
        }
        todo = again;
      }
      if (todo.length) throw new Error(`could not add a cause to ${todo.map((r) => r.key).join(", ")}: the trip kept changing`);
    }
    await addAudit(db, [...unique.filter((r) => tripped.has(r.key)), ...added].map((r) => ({ login: "pipeline", action: "stage-trip", target: r.key, details: { reason: r.reason, evidence: r.evidence } })));
    return unique.filter((r) => tripped.has(r.key)).map((r) => r.key);
  });
  await breakersChanged(db, out);
  return out;
}

/** Clears active trips (`cleared_at`, `cleared_by`) and audits each; returns the ones that were active. */
export async function resumeTrips(db: Db, keys: string[], by: string): Promise<{ key: string; reason: string }[]> {
  if (!keys.length) return [];
  db.requireWriter("breaker trips");
  const q = queryDb(db);
  const out = await db.write(async () => {
    const at = new Date().toISOString();
    const done = await q.all(q.k.updateTable("main.stage_trips").set({ active: 0, cleared_at: at, cleared_by: by })
      .where(kx.inList(db, "stage", keys)).where("active", "=", 1).returning(["stage", "reason"]));
    await addAudit(db, done.map((r) => ({ login: by, action: "stage-resume", target: r.stage, details: { reason: r.reason }, at })));
    return done.map((r) => ({ key: r.stage, reason: r.reason }));
  });
  await breakersChanged(db, out.map((t) => t.key));
  return out;
}

/**
 * Clears each active break whose expiry has passed (`cleared_by` the pipeline, one `stage-expire` audit row each) and wakes the
 * queue; returns them. The read side (tripsQuery) already stops such a break from pausing, so this only tidies the rows.
 */
export async function expireTrips(db: Db, now = new Date().toISOString()): Promise<{ key: string; reason: string }[]> {
  db.requireWriter("breaker trips");
  const q = queryDb(db);
  const out = await db.write(async () => {
    const done = await q.all(q.k.updateTable("main.stage_trips").set({ active: 0, cleared_at: now, cleared_by: "pipeline" })
      .where("active", "=", 1).where("expires_at", "<=", now).returning(["stage", "reason", "expires_at"]));
    await addAudit(db, done.map((r) => ({ login: "pipeline", action: "stage-expire", target: r.stage, details: { reason: r.reason, expiresAt: r.expires_at }, at: now })));
    return done.map((r) => ({ key: r.stage, reason: r.reason }));
  });
  await breakersChanged(db, out.map((t) => t.key));
  return out;
}

/** The evidence prefix of a break pulled by hand. Post-merge lifting only lifts `postmerge:` evidence, so such a break stays until released or expired. */
const MANUAL_EVIDENCE = "manual:";

/** The login a manual break was pulled by (its evidence `manual:<login>`), or null for a trip that was not pulled by hand. */
export const pulledBy = (t: Pick<TripRow, "evidence">): string | null => {
  const e = t.evidence.find((x) => x.startsWith(MANUAL_EVIDENCE));
  return e ? e.slice(MANUAL_EVIDENCE.length) : null;
};

/**
 * Pulls a break by hand on a merge breaker key (`merge:<repo>`): the reason, the pulling login and, when given, when it ends by
 * itself (`expiresAt`, an ISO time; null: until released). A break already pulled takes the new reason and expiry (replaced: true),
 * and is audited as a `stage-trip` of the login with `manual` in its details.
 */
export async function pullBreak(db: Db, key: string, o: { reason: string; by: string; expiresAt: string | null; via?: string }): Promise<{ replaced: boolean }> {
  db.requireWriter("breaker trips");
  const q = queryDb(db);
  const out = await db.write(async () => {
    const at = new Date().toISOString();
    const before = await q.get(q.k.selectFrom("main.stage_trips").select(["active"]).where("stage", "=", key));
    const replaced = before !== undefined && Number(before.active) === 1;
    const evidence = [`${MANUAL_EVIDENCE}${o.by}`];
    await q.run(q.k.insertInto("main.stage_trips").values({ stage: key, active: 1, reason: o.reason, evidence: JSON.stringify(evidence), tripped_at: at, expires_at: o.expiresAt, cleared_at: null, cleared_by: null })
      .onConflict((oc) => oc.column("stage").doUpdateSet(kx.excluded(["active", "reason", "evidence", "tripped_at", "expires_at", "cleared_at", "cleared_by"]))));
    await addAudit(db, [{ login: o.by, action: "stage-trip", target: key, details: { reason: o.reason, evidence, expiresAt: o.expiresAt, manual: true, replaced, ...(o.via ? { via: o.via } : {}) }, at }]);
    return { replaced };
  });
  await breakersChanged(db, [key]);
  return out;
}

/** The breaker key of a repo's merges (stage_trips.stage): the repo's Merge train switch (switch.ts); its paused wait's ref is `breaker:merge:<repo>`. */
export const mergeBreakerKey = (repo: string): string => `merge:${repo}`;

/** The repo's merge break while it is pulled, its Merge train switched off: nothing lands in the repo then. Undefined while the train is on. */
export async function trainBreak(db: Db, repo: string): Promise<TripRow | undefined> {
  return (await loadTrips(db, { keys: [mergeBreakerKey(repo)] })).get(mergeBreakerKey(repo));
}

/**
 * The repo's Merge train off, as a person reads it: who switched it off (AutoCraft for a trip it made), until when, and the
 * reason when it is not the switch's own: "Merge train off for app by mira, until 2026-12-20 10:00 UTC: release cut".
 */
export function trainOffText(repo: string, t: Pick<TripRow, "evidence" | "reason"> & { expiresAt?: string | null }): string {
  const until = t.expiresAt ? `, until ${t.expiresAt.slice(0, 16).replace("T", " ")} UTC` : "";
  const reason = t.reason && t.reason !== TRAIN_OFF_REASON ? `: ${t.reason}` : "";
  return `${TRAIN_NAME} off for ${shownRepo(repo)} by ${pulledBy(t) ?? "AutoCraft"}${until}${reason}`;
}

/** The reason a break pulled with the Merge train switch carries. */
export const TRAIN_OFF_REASON = "Merge train switched off";

/** A repo's merge breaker (`merge:<repo>`), which pauses its merges while it is open; nothing trips it now (src/item/merge-breaker.ts); null for any other key. */
export const mergeBreakerRepo = (key: string): string | null => (key.startsWith("merge:") && key.length > "merge:".length ? key.slice("merge:".length) : null);

/** Clears one breaker; throws `TripError` for a key that names no breaker, or for one that is not paused. */
export async function resumeStage(db: Db, key: string, by: string): Promise<void> {
  const repo = mergeBreakerRepo(key);
  if (repo === null) throw new TripError(`no such breaker: ${key}; the breakers are merge:<repo>`);
  if (!(await resumeTrips(db, [key], by)).length) throw new TripError(`${TRAIN_NAME} is already on for ${shownRepo(repo)}`);
}
