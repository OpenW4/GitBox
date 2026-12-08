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
 * `claimFree` of them have an environment that takes them with a build slot free, and `freeSlots` are the free build slots of those
 * environments (the ones that take at least one of the `claimFree` tasks).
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

/**
 * The ids of `tasks` that an environment taking builds with a free slot would take by the claim's per-task rules, and the free
 * slots of those environments that take at least one of them (not of an environment none of the tasks fits). Pure.
 */
function roomyTasks(envs: readonly EnvRecord[], inputs: Parameters<typeof takes>[2], config: Config, tasks: readonly TaskRecord[]): { ids: Set<number>; freeSlots: number } {
  const open = envs.filter((e) => takesBuilds(e) && e.running < e.slots).map((e) => ({ e, kube: kubeOf(e) }));
  const ids = new Set<number>();
  let freeSlots = 0;
  for (const { e, kube } of open) {
    const fits = tasks.filter((t) => takes(e, t, inputs, config, kube));
    if (!fits.length) continue;
    freeSlots += e.slots - e.running;
    for (const t of fits) ids.add(t.id);
  }
  return { ids, freeSlots };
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
  if (!first) return { ...sortQueued(old, states, new Set(), new Map()), freeSlots: 0, unread };
  const claimable = new Set(claimableBuilds(envs, { ...inputs, candidates: old }, config).map((t) => t.id));
  const refused = refusedBuilds(envs, inputs, config, old.filter((t) => !claimable.has(t.id)));
  // Only the tasks that wait for a claim: those of an ended job are counted apart.
  const waiting = old.filter((t) => claimable.has(t.id) && !ENDED.has(t.jobId === null ? "" : states.get(t.jobId) ?? ""));
  const roomy = roomyTasks(envs, inputs, config, waiting);
  return { ...sortQueued(old, states, claimable, refused, roomy.ids), freeSlots: roomy.freeSlots, unread };
}
