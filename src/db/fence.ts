// The fence of a process that works as the leader of a role (src/db/leader.ts). Every write transaction it opens on
// Postgres takes the role's fence lock shared and then checks that the role's lease (`leader_leases`) still has the epoch
// this process won. A later winner takes the fence lock exclusive before it moves the epoch, so each write of a process
// that lost its lease committed before the move or fails. Child processes inherit the fence through AUTOCRAFT_FENCE, so a
// job's writes are fenced with its runner's.
//
// A job the runner claimed runs with its claim's lease (src/runner/job-scope.ts JobScope.lease): each write from inside it
// also takes the job's fence lock shared and checks that the job's row still has the claim's number (`hold_epoch`) with its
// holder, or no holder after the job's own end or park: the writes a job leaves running after those are not refused, since
// they clear `held_by` and keep the number (a park keeps `started_at`). A take-back (src/runner/lifecycle.ts resumeJobs)
// clears `held_by` and `started_at` and puts the job back in the queue, keeping the number: a write that finds that row is
// refused, as is that row once it was cancelled while queued (the rule takenFrom, src/data/jobs/leases.ts, reads a lost
// lease by). A claim moves the number; it and a take-back both take the job's fence lock exclusive first (jobClaimLock), so
// each write of a run whose lease was taken back or claimed by another holder committed before that or fails.
import type { Compilable } from "kysely";
import { envVar } from "../env.ts";
import { currentScope } from "../runner/job-scope.ts";
import type { Db } from "./index.ts";
import { queryDb } from "./query-db.ts";
import { sql } from "./sql.ts";

export type LeaderRole = "runner" | "periodic";
export const LEADER_ROLES: readonly LeaderRole[] = ["runner", "periodic"];

/** First key of the fence locks, taken as two 32-bit keys (this, the role's number): a space apart from the other advisory locks. */
const FENCE_LOCK = 0x61636665; // "acfe"
const roleKey = (role: LeaderRole): number => LEADER_ROLES.indexOf(role) + 1;

/** The call a takeover of `role` runs before it moves the epoch: it waits for every fenced write under way to end. */
export const takeoverLockSql = (role: LeaderRole): string => `pg_advisory_xact_lock(${FENCE_LOCK}, ${roleKey(role)})`;

/** First key of the job fence locks, taken as (this, the job's key): a space apart from the other advisory locks. */
const JOB_FENCE_LOCK = 0x61636a66; // "acjf"
/** The job's id folded into the second 32-bit key; ids that share a key only make a claim wait for the other job's writes. */
const jobKey = (id: number): number => id % 0x7fffffff;

/** SQLSTATE of a write refused by the fence. */
export const FENCED_CODE = "ACF01";

export type Fence = { role: LeaderRole; epoch: number };

/** undefined: not read from the environment yet. */
let fence: Fence | null | undefined;

function parseFence(v: string | undefined): Fence | null {
  const m = /^(runner|periodic):([1-9][0-9]{0,15})$/.exec(v ?? "");
  return m ? { role: m[1] as LeaderRole, epoch: Number(m[2]) } : null;
}

/** Fences this process's writes, and those of the processes and worker threads it starts from now on, to `f` (null: none). */
export function setFence(f: Fence | null): void {
  fence = f;
  if (f) process.env.AUTOCRAFT_FENCE = `${f.role}:${f.epoch}`;
  else delete process.env.AUTOCRAFT_FENCE;
}

export function currentFence(): Fence | null {
  if (fence === undefined) fence = parseFence(envVar("FENCE"));
  return fence;
}

type JobFence = { jobId: number; holder: string; epoch: number };

/** The lease of the running job (src/runner/job-scope.ts), or null outside a job or in one no claim leased. */
function jobFence(): JobFence | null {
  const s = currentScope();
  return s?.lease ? { jobId: s.jobId, holder: s.lease.holder, epoch: s.lease.epoch } : null;
}

const quoted = (text: string): string => `'${text.replace(/'/g, "''")}'`;

/**
 * The condition a job row without a holder must meet for a write of its run to pass: a start that was not cleared. Every claim
 * sets `started_at` and only a take-back (src/runner/lifecycle.ts resumeJobs) clears it, so a resumed row, and one cancelled
 * while it was still queued after that, refuse the run's writes; the job's own park or end keeps `started_at` and
 * passes.
 */
const STARTED = `started_at IS NOT NULL`;

/** The error of a write refused because the job's lease is no longer the run's. */
const lostJob = (id: number): string => `job ${id} is no longer held by this run: it was taken back or another holder claimed it`;

/**
 * The statements a write transaction runs after its other locks (empty when the process has no fence and runs no leased
 * job): the fence lock shared, then the epoch check, which as a statement of its own reads the lease as committed once the
 * lock is held; inside a leased job, then the job's fence lock shared and the check of the job's lease. The role, epochs,
 * job and holder go in as literals (the holder quoted); nothing has parameters, and it runs in the BEGIN round trip.
 * A serializable write reads the leases in its snapshot, which it takes after the write gate (src/db/write-mode.ts) and
 * before its first lock wait. The takeover holds the gate exclusive, so that snapshot holds the epoch it committed; a claim
 * does not, so a serializable write (`o.serializable`) takes the job's fence lock before its BEGIN instead
 * (jobFenceSessionSql) and leaves it out here.
 */
export function fenceSql(o: { serializable?: boolean } = {}): string {
  const f = currentFence();
  const j = jobFence();
  let out = "";
  if (f) {
    out += `; SELECT pg_advisory_xact_lock_shared(${FENCE_LOCK}, ${roleKey(f.role)}); DO $fence$BEGIN IF NOT EXISTS (SELECT 1 FROM leader_leases WHERE role = '${f.role}' AND epoch = ${f.epoch}) THEN `
      + `RAISE EXCEPTION 'this process no longer leads the ${f.role}: another copy took over' USING ERRCODE = '${FENCED_CODE}'; END IF; END$fence$`;
  }
  if (j) {
    if (!o.serializable) out += `; SELECT pg_advisory_xact_lock_shared(${JOB_FENCE_LOCK}, ${jobKey(j.jobId)})`;
    out += `; DO $jobfence$BEGIN IF NOT EXISTS (SELECT 1 FROM jobs WHERE id = ${j.jobId} AND hold_epoch = ${j.epoch} AND (held_by = ${quoted(j.holder)} OR (held_by IS NULL AND ${STARTED}))) THEN `
      + `RAISE EXCEPTION '${lostJob(j.jobId)}' USING ERRCODE = '${FENCED_CODE}'; END IF; END$jobfence$`;
  }
  return out;
}

/**
 * For a serializable write inside a leased job: the statement that takes the job's fence lock shared as a session lock, run
 * before the write's BEGIN, so its snapshot comes after a claim it waited for; the caller releases it after the COMMIT or
 * ROLLBACK. Empty outside a leased job.
 */
export function jobFenceSessionSql(): string {
  const j = jobFence();
  return j ? `SELECT pg_advisory_lock_shared(${JOB_FENCE_LOCK}, ${jobKey(j.jobId)})` : "";
}

/**
 * The statement a claim of job `id` runs before it moves the job's `hold_epoch`, and a take-back (resumeJobs) before it puts
 * the job back in the queue, in the same transaction: it takes the job's fence lock exclusive, so it waits for the fenced
 * writes of the job's earlier holder under way, and the writes that holder starts after it find the new number or the
 * resumed row and fail. Postgres only.
 */
export const jobClaimLock = (db: Db, id: number): Compilable<unknown> =>
  queryDb(db).k.selectNoFrom(sql.raw<number>(`pg_advisory_xact_lock(${JOB_FENCE_LOCK}, ${jobKey(id)})`).as("locked"));

/** Whether `e` is a write the fence refused. */
export const isFenced = (e: unknown): boolean => (e as { code?: unknown } | null)?.code === FENCED_CODE;

export class FencedError extends Error {
  readonly code = FENCED_CODE;
}

/**
 * Throws a FencedError when this process's fence no longer holds, or inside a leased job when the job was taken back or
 * another holder claimed it: for actions outside the database (Kubernetes calls). Does nothing without either or on SQLite,
 * where nothing is fenced.
 */
export async function assertFence(db: Db): Promise<void> {
  const f = currentFence();
  const j = jobFence();
  if ((!f && !j) || db.dialect !== "postgres") return;
  const q = queryDb(db);
  if (f) {
    const r = await q.get(q.k.selectFrom("leader_leases").select("epoch").where("role", "=", f.role));
    if (r === undefined || Number(r.epoch) !== f.epoch) throw new FencedError(`this process no longer leads the ${f.role}: another copy took over`);
  }
  if (j) {
    const r = await q.get(q.k.selectFrom("jobs").select(["held_by", "hold_epoch", "started_at"]).where("id", "=", j.jobId));
    if (r === undefined || Number(r.hold_epoch) !== j.epoch || (r.held_by !== null && r.held_by !== j.holder)) throw new FencedError(lostJob(j.jobId));
    // A row without a holder whose start was cleared by a take-back (STARTED).
    if (r.held_by === null && r.started_at === null) throw new FencedError(lostJob(j.jobId));
  }
}
