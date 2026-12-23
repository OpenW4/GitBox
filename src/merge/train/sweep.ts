// Ended cars leave nothing behind: integration PRs still open are closed, and branches of merged, superseded and failed cars are
// deleted through the write wrapper (branch_gone records it), except a branch and PR a rebuilt car took over, and a spare PR while
// queued PRs wait for a car. Cars from before the train are swept the same way.
import { loadCars, loadEndedCarBranches, markCarBranchesGone, retireCarPrs, type EndedCarBranch } from "../../data/merge/index.ts";
import { guardRepo } from "../../github/guard.ts";
import { refreshChecks } from "../../github/pr-checks.ts";
import { ghDeleteOwnBranch, refusedForGood, WritePacedError, type Writer } from "../../github/write.ts";
import { movedFrom } from "./outside.ts";
import type { PassCtx, Train } from "./types.ts";

/** How long a spare integration PR stays open for queued PRs that wait for a car, from when its car ended. */
export const SPARE_PR_KEEP_MS = 60 * 60_000;

/** Most integration branches one pass deletes; the rest go in the next passes. */
export const BRANCH_SWEEP = 10;

/**
 * Closes the PR of each ended car that is still open, but a spare one while queued PRs wait for a car (SPARE_PR_KEEP_MS; a merged car's PR
 * GitHub marks merged once its tip is on the default branch, so it is left to that), then deletes the integration branches of ended
 * cars whose PR is merged or closed, or that never opened one, but the red car a moved car came from (failure.ts moveRed). A delete GitHub refuses for good (a branch on a fork the app cannot write to, 403/404/422) ends the attempt: the branch is left in place and
 * recorded as gone. A transient failure (5xx, network, rate limit, paced) is tried again in the next pass. Cleanup of
 * AutoCraft's own branches passes whatever the switches say (close-own).
 */
export async function sweep(ctx: PassCtx, train: Train): Promise<void> {
  if (ctx.dryRun) return;
  const repo = ctx.repo;
  const active = new Set(train.cars.map((c) => c.id));
  // The branch of the red car a moved car came from, when no rebuilt car reuses it, stays while the moved car does: a triage that
  // does not find the red car's tip in AutoCraft's clone (outside.ts liveCars) fetches it from GitHub. A moved car
  // rebuilt while it waits for its triage (outside.ts rebuildUnder) names the old moved car as its parent: the walk goes back to it.
  const kept = new Set<number>();
  for (const c of train.cars) {
    if (!c.moved) continue;
    const red = await movedFrom(ctx.db, c);
    if (red.id !== c.id) kept.add(red.id);
  }
  const early = ctx.early && [...ctx.early.cars].every((id) => active.has(id)) ? ctx.early.ended : null;
  // An active car on the branch of an ended car took over its PR (outside.ts rebuildFrom) and has not handed it over yet: its start
  // is still to come, or it pushed to that branch of the same fork. One that pushed to another fork leaves the old car to the sweep.
  const inUse = (b: { branch: string; fork: string }): boolean => train.cars.some((c) => c.branch === b.branch && (c.fork === null || c.fork === b.fork));
  const ended = (early ?? await loadEndedCarBranches(ctx.db, repo, BRANCH_SWEEP * 5)).filter((b) => !active.has(b.id) && !inUse(b));
  if (!ended.length) return;
  const prs = [...new Set(ended.flatMap((b) => (b.prNumber === null ? [] : [b.prNumber])))];
  const live = new Map((prs.length ? await refreshChecks(ctx.db, ctx.deps.querier, repo, prs) : []).map((c) => [c.number, c.state]));
  // A spare PR (one no active car uses, outside.ts prSlots) stays open while queued PRs wait for a car, which takes it when it starts,
  // for at most SPARE_PR_KEEP_MS from when its car ended: PRs held off the train that long do not keep it open.
  const inCar = new Set(train.cars.flatMap((c) => c.members.map((m) => m.number)));
  const waits = ctx.queue.some((w) => !inCar.has(w.item.number) && !ctx.gone?.has(`${w.item.number}@${w.head}`));
  const endedAt = new Map<string, number>();
  for (const b of ended) endedAt.set(b.branch, Math.max(endedAt.get(b.branch) ?? 0, Date.parse(b.endedAt)));
  const spare = (b: EndedCarBranch): boolean => !b.retired && waits && ctx.now.getTime() - (endedAt.get(b.branch) ?? 0) < SPARE_PR_KEEP_MS;
  // A PR GitHub shows closed or merged is no spare any more; one the sweep closes is retired before the close, so a close that
  // fails is tried again and the PR is never handed out meanwhile.
  await retireCarPrs(ctx.db, repo, prs.filter((n) => { const st = live.get(n); return st !== undefined && st !== "OPEN"; }));
  const stillOpen = ended.filter((b) => b.prNumber !== null && b.state !== "merged" && (live.get(b.prNumber) ?? "OPEN") === "OPEN" && !spare(b));
  await retireCarPrs(ctx.db, repo, [...new Set(stillOpen.map((b) => b.prNumber!))]);
  if (stillOpen.length) {
    const cars = await loadCars(ctx.db, stillOpen.map((b) => b.id));
    for (const b of stillOpen) {
      const car = cars.get(b.id);
      if (!car) continue;
      try {
        await ctx.ci.close(car, `this car ended (${b.state}); its pull requests went back to the queue`);
      } catch (e) {
        ctx.log(`  ${b.branch}: could not close its PR: ${String((e as Error).message ?? e).slice(0, 160)}; tried again next pass`);
      }
    }
  }
  const due = ended.filter((b) => !kept.has(b.id)).filter((b) => b.prNumber === null || (live.get(b.prNumber) ?? "OPEN") !== "OPEN").slice(0, BRANCH_SWEEP);
  if (!due.length) return;
  const g = await guardRepo(ctx.db, repo, "close-own", "pipeline");
  if ("refused" in g) { ctx.log(`  ${g.refused}`); return; }
  const w: Writer = { db: ctx.db, login: "merge", ...ctx.deps.writer };
  const gone: number[] = [];
  const left: string[] = [];
  for (const b of due) {
    let r;
    try {
      // Its own action name: cleanup is bulk for pacing, so it never uses the budget the writes that move PRs need.
      r = await ghDeleteOwnBranch(w, g, ctx.deps.exec, { repo, remote: b.fork, branch: b.branch }, { car: b.id }, "car-branch-delete");
    } catch (e) {
      if (e instanceof WritePacedError) { ctx.log(`  branch cleanup paced; tried again next pass`); break; }
      throw e;
    }
    if (r.code === 0) gone.push(b.id);
    else if (refusedForGood(r)) { gone.push(b.id); left.push(b.branch); }
    else ctx.log(`  ${b.branch}: could not delete the branch: ${(r.stderr || r.stdout).replace(/\s+/g, " ").slice(0, 120)}; tried again next pass`);
  }
  await markCarBranchesGone(ctx.db, ctx.repo, gone);
  if (left.length) ctx.log(`  left ${left.length} integration branch${left.length === 1 ? "" : "es"} in place, AutoCraft cannot delete ${left.length === 1 ? "it" : "them"}: ${left.join(", ")}`);
  if (gone.length > left.length) ctx.log(`  deleted ${gone.length - left.length} integration branch${gone.length - left.length === 1 ? "" : "es"} of ended cars`);
}
