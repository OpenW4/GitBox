// Why queued build tasks wait, for the build-queue health check: a task whose job already ended (an orphan nothing will read), a
// task no environment taking builds would claim (claimRefusal, the claim's own rules), or a task the claim would take, which waits
// for build pod or worker room, or, while an environment that takes it has room, for a claim that has not come. One read, made only while tasks wait.
import type { Db } from "../db/index.ts";
import { loadClaimInputs, loadEnvs, PRIVATE_STEPS, type EnvRecord, type TaskRecord } from "../data/build/index.ts";
import { loadJobs } from "../data/jobs/index.ts";
import { readConfig, type Config } from "../data/control/index.ts";
import { claimable as takes, claimConfigKeys, kubeOf } from "../build/choose.ts";
import { claimableBuilds, noBuildEnv, refusedBuilds, takesBuilds } from "./wait-read.ts";

/**
 * The queued build tasks older than the cut-off, as the claim reads its candidates, sorted by why they wait. `refused`: per reason,
 * how many; `unread`: tasks past the candidates the claim reads, not sorted. `claimable`: tasks some environment would take;
 * `claimFree` of them have an environment that takes them with a build slot free, and `freeSlots` are the free build slots of the
 * environments that take builds.
 */
export type QueueWhy = { orphans: number; refused: Map<string, number>; claimable: number; claimFree: number; freeSlots: number; unread: number };

const ENDED = new Set(["done", "failed", "cancelled"]);

/** Sorts `tasks` (queued, the claim's candidates) by why they wait; `roomy`: the claimable ones an environment with a free slot takes. Pure. */
export function sortQueued(tasks: readonly TaskRecord[], jobState: ReadonlyMap<number, string>, claimable: ReadonlySet<number>, refused: ReadonlyMap<number, string>, roomy: ReadonlySet<number> = new Set()): Pick<QueueWhy, "orphans" | "refused" | "claimable" | "claimFree"> {
  const out = { orphans: 0, refused: new Map<string, number>(), claimable: 0, claimFree: 0 };
  for (const t of tasks) {
    const job = t.jobId === null ? undefined : jobState.get(t.jobId);
    if (job !== undefined && ENDED.has(job)) out.orphans++;
    else if (claimable.has(t.id)) {
      out.claimable++;
      if (roomy.has(t.id)) out.claimFree++;
    } else {
      const why = refused.get(t.id) ?? noBuildEnv();
      out.refused.set(why, (out.refused.get(why) ?? 0) + 1);
    }
  }
  return out;
}

/** The ids of `tasks` that an environment taking builds with a free slot would take by the claim's per-task rules. Pure. */
function roomyTasks(envs: readonly EnvRecord[], inputs: Parameters<typeof takes>[2], config: Config, tasks: readonly TaskRecord[]): Set<number> {
  const open = envs.filter((e) => takesBuilds(e) && e.running < e.slots).map((e) => ({ e, kube: kubeOf(e) }));
  return new Set(tasks.filter((t) => open.some(({ e, kube }) => takes(e, t, inputs, config, kube))).map((t) => t.id));
}

/** Why the `n` queued build tasks queued before `olderThan` wait (without the private ones when `excludePrivate`). */
export async function queueWhy(db: Db, o: { nowMs: number; olderThan: string; excludePrivate: boolean; n: number }): Promise<QueueWhy> {
  const envs = await loadEnvs(db, { nowMs: o.nowMs });
  const first = envs.find(takesBuilds);
  // The candidates do not depend on the environment: with none taking builds, any id reads them, and every live task still waits for one.
  const inputs = await loadClaimInputs(db, (first ?? envs[0])?.id ?? "", o.nowMs);
  const old = inputs.candidates.filter((t) => t.queuedAt < o.olderThan && !(o.excludePrivate && PRIVATE_STEPS.includes(t.step)));
  const jobIds = [...new Set(old.flatMap((t) => (t.jobId === null ? [] : [t.jobId])))];
  const [config, jobs] = await db.together(() => Promise.all([readConfig(db, claimConfigKeys(inputs)), loadJobs(db, jobIds)]));
  const states = new Map([...jobs].map(([id, j]) => [id, j.state as string]));
  const unread = Math.max(0, o.n - old.length);
  const freeSlots = envs.filter(takesBuilds).reduce((n, e) => n + Math.max(0, e.slots - e.running), 0);
  if (!first) return { ...sortQueued(old, states, new Set(), new Map()), freeSlots, unread };
  const claimable = new Set(claimableBuilds(envs, { ...inputs, candidates: old }, config).map((t) => t.id));
  const refused = refusedBuilds(envs, inputs, config, old.filter((t) => !claimable.has(t.id)));
  const roomy = roomyTasks(envs, inputs, config, old.filter((t) => claimable.has(t.id)));
  return { ...sortQueued(old, states, claimable, refused, roomy), freeSlots, unread };
}
