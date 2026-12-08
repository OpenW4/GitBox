// Why queued build tasks wait, for the build-queue health check: a task whose job already ended (an orphan nothing will read), a
// task no environment taking builds would claim (claimRefusal, the claim's own rules), or a task the claim would take, which waits
// for build pod or worker room, or, while that room is free, for a claim that has not come. One read, made only while tasks wait.
import type { Db } from "../db/index.ts";
import { loadClaimInputs, loadEnvs, PRIVATE_STEPS, type TaskRecord } from "../data/build/index.ts";
import { loadJobs } from "../data/jobs/index.ts";
import { readConfig } from "../data/control/index.ts";
import { claimConfigKeys } from "../build/choose.ts";
import { buildRoom, claimableBuilds, noBuildEnv, refusedBuilds, takesBuilds } from "./wait-read.ts";
import type { BuildRoom } from "./wait-line.ts";

/**
 * The queued build tasks older than the cut-off, as the claim reads its candidates, sorted by why they wait. `refused`: per reason,
 * how many; `unread`: tasks past the candidates the claim reads, not sorted. `room`: the build slots of the environments that take
 * PR builds and the tasks they run.
 */
export type QueueWhy = { orphans: number; refused: Map<string, number>; claimable: number; unread: number; room: BuildRoom | null };

const ENDED = new Set(["done", "failed", "cancelled"]);

/** Sorts `tasks` (queued, the claim's candidates) by why they wait. Pure. */
export function sortQueued(tasks: readonly TaskRecord[], jobState: ReadonlyMap<number, string>, claimable: ReadonlySet<number>, refused: ReadonlyMap<number, string>): Omit<QueueWhy, "unread" | "room"> {
  const out = { orphans: 0, refused: new Map<string, number>(), claimable: 0 };
  for (const t of tasks) {
    const job = t.jobId === null ? undefined : jobState.get(t.jobId);
    if (job !== undefined && ENDED.has(job)) out.orphans++;
    else if (claimable.has(t.id)) out.claimable++;
    else {
      const why = refused.get(t.id) ?? noBuildEnv();
      out.refused.set(why, (out.refused.get(why) ?? 0) + 1);
    }
  }
  return out;
}

/** Why the `n` queued build tasks queued before `olderThan` wait (without the private ones when `excludePrivate`). */
export async function queueWhy(db: Db, o: { nowMs: number; olderThan: string; excludePrivate: boolean; n: number }): Promise<QueueWhy> {
  const envs = await loadEnvs(db, { nowMs: o.nowMs });
  const first = envs.find(takesBuilds);
  const room = buildRoom(envs);
  if (!first) return { orphans: 0, refused: new Map([[noBuildEnv(), o.n]]), claimable: 0, unread: 0, room };
  const inputs = await loadClaimInputs(db, first.id, o.nowMs);
  const old = inputs.candidates.filter((t) => t.queuedAt < o.olderThan && !(o.excludePrivate && PRIVATE_STEPS.includes(t.step)));
  const jobIds = [...new Set(old.flatMap((t) => (t.jobId === null ? [] : [t.jobId])))];
  const [config, jobs] = await db.together(() => Promise.all([readConfig(db, claimConfigKeys(inputs)), loadJobs(db, jobIds)]));
  const claimable = new Set(claimableBuilds(envs, { ...inputs, candidates: old }, config).map((t) => t.id));
  const refused = refusedBuilds(envs, inputs, config, old.filter((t) => !claimable.has(t.id)));
  const states = new Map([...jobs].map(([id, j]) => [id, j.state as string]));
  return { ...sortQueued(old, states, claimable, refused), unread: Math.max(0, o.n - old.length), room };
}
