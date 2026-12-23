// Landing: a car lands when its own run is green (or has no new failures against its base); every car below lands with it, so none
// of them may have failed. In a repo whose rules require branches up to date with the default branch (outside.ts strictOf), the
// default branch moves only by fast-forward to the tip of a car built on its head, with a compare-and-swap on the expected head.
// Any other repo lands a car whose base the default branch has moved past without a new run: a merge commit of the default
// branch's head and the car's tip (in that order), built in the cache from their clean merge, is pushed with the same
// compare-and-swap. A car that does not merge cleanly lets the highest green car below it that does land first, then the cars left
// are rebuilt on the new head; a car whose base the default branch no longer holds (a rewind) is rebuilt on it, and a tip the
// branch holds already is recorded as landed. A car still at the head fast-forwards as above. A lone PR whose green head, with the
// train empty, descends from main's tip (or, in a repo of the second kind, merges cleanly onto it) lands with no new run. A PR does
// not land when a writer's changes-requested review holds it or its approver has no write access to the repo, both read live right
// before the push.
import { ACTIVE_BATCH } from "../../data/merge/types.ts";
import { keepMergeLane, landingTime, MERGE_LANE_LEASE_MS, MergeLaneLost, openBurst, openSuccessMergeChecks, recordCarLanded, saveMainMark, updateCars, type MergeCheckRow } from "../../data/merge/index.ts";
import { branchOf } from "../../github/fork.ts";
import { guardLand, guardRepo, liveOf } from "../../github/guard.ts";
import { ghFastForward, ghMergeLanding, type Writer } from "../../github/write.ts";
import { ghNameOf, ownerOf } from "../../owners.ts";
import { loadPermissions, permKey } from "../../data/access/index.ts";
import { loadItemRow, loadItemRows } from "../../data/item/index.ts";
import { clearApproverFailures, loadPrMirror, markApproverFailure } from "../../data/mirror/index.ts";
import { automatic, itemId, runsAs, type ItemRow } from "../../item/contract.ts";
import { freshWrite } from "../../remote/permission.ts";
import { pipelineActor } from "../../github/pipeline-account.ts";
import { leaseItem } from "../../runner/leases.ts";
import { APPROVER_READ_WINDOW_MS } from "../../stages/registry.ts";
import { APPROVER_READ_FAILURES, liveGateChecked, REVIEW_READ_FAILURES } from "../changes-requested.ts";
import { isRateLimited } from "../../github/unsent.ts";
import { tasksOf } from "../../data/task/index.ts";
import { loadTrackedRepos, readConfig, repoGates, SETTINGS } from "../../data/control/index.ts";
import { isFork, ownHeadRepo } from "../../github/pushable.ts";
import { emit } from "../../item/events.ts";
import { freshOutside, outsideFixesPaused, outsideLeft, pushDenied, readOutside } from "../../task/outside.ts";
import { MERGE_CHECK_NAME, mergeCheckOn, noteTakenBack, postMergeSuccess, reopenMergeCheck } from "../check.ts";
import { freeMergeRoom, holdMergeRoom } from "../day-limit.ts";
import { t } from "../../i18n/index.ts";
import { heldForTriage } from "./ci.ts";
import { pausedMembers, rebuildUnder, stackOf, strictOf, triageMoved } from "./outside.ts";
import type { Car, CarMember, LandPlan, MainMark, PassCtx, Train } from "./types.ts";

const ACTOR = "merge";
const short = (sha: string): string => sha.slice(0, 7);

/**
 * A refusal only a person can clear: a required human or code-owner review, a ruleset or branch rule, merges only through GitHub's own
 * merge queue, a required check that never reports, or a push the ruleset does not let the app or the pipeline account bypass. The
 * landing's PRs ask a person (`canClear: false`).
 */
export const PERSON_REFUSAL = /\breviews? (is |are )?required|approving reviews?|code ?owners?|review from|rule violations?|rulesets?\b|repository rules?|base branch policy|protected branch|must be made through|merge queue|required status checks? .*(is|are) expected|signed commits?|linear history|refusing to allow .* to (create or update|update) workflow/i;

/**
 * The reason of a push GitHub refused for repository rules (GH013), with the rules it names, or null for any other refusal. Pushing
 * the same commit again gets the same answer: only a person changing the rules or the app's bypass clears it.
 */
function ruleRefusal(text: string): string | null {
  if (!/\bGH013\b|repository rule violations/i.test(text)) return null;
  const rules = text.split("\n").map((l) => l.replace(/^\s*remote:\s*/, "").trim()).filter((l) => l.startsWith("- ")).map((l) => l.slice(2).trim().replace(/\.$/, ""));
  return `GitHub's repository rules refused the push to the default branch${rules.length ? `: ${rules.join("; ")}` : ""}`;
}

/** The summary of a car of one: no integration branch, the PR's head lands as it is. */
export const SINGLE_NOTE = "car of one: the PR's own CI is green on its head, which descends from the default branch";

/**
 * The cars that can land, bottom first: the stack from the car built on `mainHead` upward (with `strict` false, from its bottom
 * car, built on any earlier head: land checks that it still merges), each built on the tip of the one before. Stops at the first
 * car that does not follow on.
 */
function landable(train: Train, mainHead: string, strict: boolean): Car[] {
  const out: Car[] = [];
  for (const c of stackOf(train)) {
    const prev = out[out.length - 1];
    if (!ACTIVE_BATCH.includes(c.state)) break;
    if (prev ? c.below !== prev.id || c.base !== prev.tip : strict && c.base !== mainHead) break;
    out.push(c);
  }
  return out;
}

/**
 * The next landing: the highest car in `green` (ids whose run counts green) with no car in `failed` (ids whose own latest reading
 * failed and does not count green) below it and no car in `paused` (ids with a member held by a merge pause or unread pins) at or
 * below it, or none. A failed car is ejected or rebuilt, never carried in under a green car; a paused car stays in the train while
 * green cars below it still land. `strict`: the repo requires up-to-date branches (landable). Pure.
 */
export function planLanding(
  train: Train,
  green: ReadonlySet<number>,
  mainHead: string,
  failed: ReadonlySet<number> = new Set(),
  paused: ReadonlySet<number> = new Set(),
  strict = true,
): LandPlan {
  const stack = landable(train, mainHead, strict);
  let top = -1;
  for (const [i, c] of stack.entries()) {
    if (paused.has(c.id)) break;
    if (failed.has(c.id) && !green.has(c.id)) break;
    if (c.state === "open" && green.has(c.id) && c.tip !== c.base) top = i;
  }
  if (top < 0) return { kind: "none" };
  return { kind: "car", car: stack[top]!.id, tip: stack[top]!.tip, expected: mainHead, carried: stack.slice(0, top).map((c) => c.id) };
}

/**
 * The highest open green car strictly below index `from` in `cars`, or -1 when none can land.
 * Does not check `failed` because `cars` is the landing prefix already vetted by `planLanding`, which never includes a failed car.
 */
function lowerGreen(cars: readonly Car[], from: number, green: ReadonlySet<number>): number {
  for (let i = from - 1; i >= 0; i--) {
    const c = cars[i]!;
    if (c.state === "open" && green.has(c.id) && c.tip !== c.base) return i;
  }
  return -1;
}

/**
 * A car of one: the queue's first PR not in `gone` (`<n>@<head>`: ejected or landed in this pass), when the train is empty, its head
 * descends from `mainHead` (in a repo that does not require up-to-date branches: merges cleanly onto it) and its CI there is green.
 */
export async function singleLanding(ctx: PassCtx, train: Train, mainHead: string, gone: ReadonlySet<string> = new Set()): Promise<LandPlan> {
  const first = ctx.queue.find((w) => !gone.has(`${w.item.number}@${w.head}`));
  if (train.cars.length || !first || first.resolution) return { kind: "none" };
  let head: string;
  try {
    head = await ctx.git.fetchPr(ownerOf(ctx.repo), ghNameOf(ctx.repo), first.item.number);
  } catch (e) {
    ctx.log(`  ${ctx.repo}#${first.item.number}: its head could not be fetched: ${String((e as Error).message ?? e).slice(0, 160)}`);
    return { kind: "none" };
  }
  if (head !== first.head) return { kind: "none" };
  if ((await ctx.git.git(["merge-base", "--is-ancestor", mainHead, head])).code !== 0) {
    if (strictOf(ctx)) return { kind: "none" };
    try {
      if (!(await ctx.git.hasCommit(mainHead))) await ctx.git.fetchMain(ownerOf(ctx.repo), ghNameOf(ctx.repo), await branchOf(ctx.db, ctx.repo));
      if ((await ctx.git.mergeTree(mainHead, head)) === null) return { kind: "none" };
    } catch (e) {
      ctx.log(`  ${ctx.repo}#${first.item.number}: could not be checked against the default branch: ${String((e as Error).message ?? e).slice(0, 160)}`);
      return { kind: "none" };
    }
  }
  if (!(await ctx.ci.tipGreen(ctx.repo, head)).green) return { kind: "none" };
  return { kind: "single", item: first.item, head, expected: mainHead };
}

/**
 * A landing whose push went through but whose records were not written (the pass stopped in between): `mainHead` is the tip of a car
 * of the stack, or, after a merge in a repo that does not require up-to-date branches (the mark then is the merge's head accepted as
 * an outside push), holds it. That car and every car below are recorded landed with no push. A car of one left from a landing that
 * never pushed is superseded, so its PR goes back to the queue. Then a merge check left as success on a commit that is not on the
 * default branch, of a PR that is not merged (a stop between the post and the push, or a reopen that failed), goes back in progress
 * (reopenUnlanded). Returns the train after.
 */
export async function landedAlready(ctx: PassCtx, train: Train, mainHead: string): Promise<Train> {
  if (ctx.dryRun) return train;
  const stack = stackOf(train);
  let top = stack.findIndex((c) => c.tip === mainHead && c.tip !== c.base);
  if (top < 0 && !strictOf(ctx) && train.main?.by === "outside") top = await mergedInto(ctx, stack, mainHead);
  let after = train;
  if (top >= 0) {
    ctx.log(`merge ${ctx.repo}: ${stack[top]!.branch} is on the default branch; recorded as landed`);
    after = await record(ctx, train, stack.slice(0, top + 1), mainHead);
  } else {
    const stale = stack.filter((c) => c.summary === SINGLE_NOTE && !c.pr);
    if (stale.length) {
      const at = ctx.now.toISOString();
      await updateCars(ctx.db, ctx.repo, stale.map((c) => ({ id: c.id, at, set: { state: "superseded", summary: "the car of one did not land", rebuildReason: "unlanded" }, onlyIf: ACTIVE_BATCH })));
      for (const c of stale) for (const m of c.members) await ctx.emit({ kind: "left-car", item: { repo: ctx.repo, number: m.number }, car: c.id, reason: "the car of one did not land" });
      after = { ...train, cars: train.cars.filter((c) => !stale.includes(c)) };
    }
  }
  // Cleanup only: a failure here never ends the pass.
  try {
    await reopenUnlanded(ctx, mainHead, top < 0 ? ctx.early?.openChecks : undefined);
  } catch (e) {
    ctx.log(`merge ${ctx.repo}: the "${MERGE_CHECK_NAME}" checks left as success were not all put back in progress: ${String((e as Error).message ?? e).slice(0, 160)}; tried again next pass`);
  }
  return after;
}

/** The highest car of `stack` whose tip `mainHead` holds, or -1 (also when git cannot tell). */
async function mergedInto(ctx: PassCtx, stack: readonly Car[], mainHead: string): Promise<number> {
  for (let i = stack.length - 1; i >= 0; i--) {
    const c = stack[i]!;
    if (c.tip !== c.base && (await ctx.git.git(["merge-base", "--is-ancestor", c.tip, mainHead])).code === 0) return i;
  }
  return -1;
}

/**
 * How `tip` lands on `expected` in a repo that does not require up-to-date branches, read after the default branch is fetched when
 * `expected` is not in the cache: `landed` when `expected` holds `tip` already; `rewound` when the landing's bottom base (`base`) is
 * not on the default branch any more (it was rewound); `ff` when `tip` descends from `expected`; `merge` with the merged tree when
 * `tip` merges cleanly onto `expected`; `conflict` when not; `unknown` when git cannot tell (a fetch failed, a commit missing).
 */
type LandingKind = { kind: "landed" | "rewound" | "ff" | "conflict" | "unknown" } | { kind: "merge"; tree: string };
async function landingKind(ctx: PassCtx, base: string, tip: string, expected: string): Promise<LandingKind> {
  try {
    if (!(await ctx.git.hasCommit(expected))) await ctx.git.fetchMain(ownerOf(ctx.repo), ghNameOf(ctx.repo), await branchOf(ctx.db, ctx.repo));
    const holds = async (a: string, b: string): Promise<boolean> => {
      if (a === b) return true;
      const r = await ctx.git.git(["merge-base", "--is-ancestor", a, b]);
      if (r.code > 1) throw new Error(r.stderr);
      return r.code === 0;
    };
    if (await holds(tip, expected)) return { kind: "landed" };
    if (!(await holds(base, expected))) return { kind: "rewound" };
    if (await holds(expected, tip)) return { kind: "ff" };
    const tree = await ctx.git.mergeTree(expected, tip);
    return tree === null ? { kind: "conflict" } : { kind: "merge", tree };
  } catch {
    return { kind: "unknown" };
  }
}

/**
 * Puts back in progress each of the repo's merge checks left as success (src/data/merge/checks.ts openSuccessMergeChecks) whose
 * commit is not on the default branch: no landing in a pass runs now, so none of them is about to be pushed. A commit already on
 * the default branch landed (its PR may only wait for the mirror to show it merged) and is left alone. A write that fails is logged
 * and left for the next pass. `read`: the checks as the pass read them, when nothing it did since changed them.
 */
async function reopenUnlanded(ctx: PassCtx, mainHead: string, read?: MergeCheckRow[]): Promise<void> {
  const open = read ?? await openSuccessMergeChecks(ctx.db, ctx.repo);
  if (!open.length) return;
  const repo = ctx.repo;
  const left: typeof open = [];
  await ctx.git.init();
  for (const c of open) {
    if (c.head === mainHead) continue;
    // A check that cannot tell (a commit missing from the cache) reopens: an in-progress check on a landed commit is only cosmetic.
    if ((await ctx.git.git(["merge-base", "--is-ancestor", c.head, mainHead])).code === 0) continue;
    left.push(c);
  }
  if (!left.length) return;
  // Taking back AutoCraft's own success is cleanup: no switch holds it.
  const g = await guardRepo(ctx.db, repo, "close-own", "pipeline");
  if ("refused" in g) throw new Error(g.refused);
  const w: Writer = { db: ctx.db, login: ACTOR, ...ctx.deps.writer };
  for (const c of left) {
    if (!(await reopenMergeCheck(ctx.db, w, g, ctx.deps.exec, { repo, number: c.number, head: c.head, details: { unlanded: true } }, ctx.log))) continue;
    ctx.log(`  ${repo}#${c.number}: the "${MERGE_CHECK_NAME}" check was success on ${short(c.head)}, which did not land; put back in progress`);
    await noteTakenBack(ctx.db, ctx.now.toISOString(), { repo, number: c.number });
  }
}

/**
 * Carries out the plan: the fast-forward (or the merge, landingKind), the cars below cancelled and recorded merged, the member events.
 * Returns the train after.
 */
export async function land(ctx: PassCtx, train: Train, plan: LandPlan, green?: ReadonlySet<number>): Promise<Train> {
  if (plan.kind === "none") return train;
  const repo = ctx.repo;
  const stack = stackOf(train);
  const top = plan.kind === "car" ? stack.findIndex((c) => c.id === plan.car) : -1;
  if (plan.kind === "car" && top < 0) return train;
  const cars = plan.kind === "car" ? stack.slice(0, top + 1) : [];
  const members: CarMember[] = plan.kind === "car" ? cars.flatMap((c) => c.members) : [{ number: plan.item.number, head: plan.head, resolved: false }];
  const tip = plan.kind === "car" ? plan.tip : plan.head;
  // The lowest car above the landing that waits for its triage, or is paused for one. A car below it whose member the landing refuses
  // is left in its car until the triage ends, as pass.ts leftQueue leaves it: rebuilding it would close the triage car. Not under an
  // unstarted moved car whose triage still runs (outside.ts triageMoved), which rebuildUnder rebuilds on top with its triage kept.
  // A car the landing would carry does not count: it is green, or under a green car, so it waits for no verdict any more, and a green
  // car keeps its wait note (only a red car's triage ends it, failure.ts carFixed). `from` indexes `cars`, the bottom of the stack.
  const held = stack.findIndex((c, i) => i > top && heldForTriage(c));
  const keptForTriage = async (from: number, text: string): Promise<boolean> => {
    if (held < 0 || (await triageMoved(ctx, stack[held]!))) return false;
    ctx.log(`  ${cars[from]!.branch}: ${text}; left in its car until the triage of ${stack[held]!.branch} ends`);
    return true;
  };
  if (ctx.dryRun) {
    for (const m of members) await ctx.emit({ kind: "dry-run", item: { repo, number: m.number }, head: m.head, would: `land: the default branch moves from ${short(plan.expected)} to ${short(tip)}` });
    return train;
  }

  const g = await guardLand(ctx.db, repo, members, liveOf(ctx.db, ctx.deps.querier));
  if ("refused" in g) {
    ctx.log(`  ${repo}: not landed: ${g.refused}`);
    // A member that is no longer queued or open at its car head leaves, and the cars from its own are rebuilt without it; under a
    // moved car waiting for its triage they are repacked and the moved car is rebuilt on top, its triage going on (rebuildUnder),
    // as when the next pass finds the member gone (pass.ts leftQueue). Under any other car above the landing that waits for its
    // triage, or is paused for one, its car is left as it is until the triage ends (keptForTriage).
    // One held out of the queue only by a merge pause or unread pins at its car head (pausedMembers) stays: its car waits for it,
    // and any green car below it lands instead (when `green` is given).
    // `cars` is the bottom of the stack: `from` indexes both.
    const from = g.number === undefined ? -1 : cars.findIndex((c) => c.members.some((m) => m.number === g.number));
    if (from < 0) return train;
    if ((await pausedMembers(ctx, cars[from]!.members)).some((m) => m.number === g.number)) {
      const lower = green ? lowerGreen(cars, from, green) : -1;
      if (lower >= 0) {
        const c = cars[lower]!;
        ctx.log(`  ${cars[from]!.branch}: #${g.number} is held by a merge pause; landing ${c.branch} below it while it waits`);
        return await land(ctx, train, { kind: "car", car: c.id, tip: c.tip, expected: plan.expected, carried: cars.slice(0, lower).map((x) => x.id) }, green);
      }
      ctx.log(`  ${cars[from]!.branch}: #${g.number} is held by a merge pause; the landing waits until it is back in the merge queue`);
      return train;
    }
    if (await keptForTriage(from, `${repo}#${g.number} cannot land`)) return train;
    return await rebuildUnder(ctx, train, from, cars[from]!.base, { text: `${repo}#${g.number} left the merge train: ${g.refused}`, cause: "left" }, { drop: new Set([g.number!]) }, true);
  }

  // A repo that does not require up-to-date branches lands a tip the default branch has moved past with a merge (landingKind). Past
  // the guard, so a repo or Merge train switched off leaves every car as it is, whatever the tip shows.
  let merge: { tree: string } | null = null;
  if (!strictOf(ctx)) {
    if (plan.kind === "car" && !(await ctx.git.haveCar({ id: plan.car, commit_sha: tip, branch: cars[top]!.branch, fork: cars[top]!.fork }))) {
      ctx.log(`  ${cars[top]!.branch}: its tip ${short(tip)} is not in the cache and could not be fetched; waits`);
      return train;
    }
    const k = await landingKind(ctx, plan.kind === "car" ? cars[0]!.base : plan.expected, tip, plan.expected);
    const what = plan.kind === "car" ? cars[top]!.branch : `${repo}#${plan.item.number}`;
    if (k.kind === "unknown") {
      ctx.log(`  ${what}: ${short(tip)} could not be checked against the default branch at ${short(plan.expected)}; waits`);
      return train;
    }
    if (k.kind === "landed") {
      ctx.log(`  ${what}: the default branch at ${short(plan.expected)} holds ${short(tip)} already; recorded as landed`);
      const at = ctx.now.toISOString();
      const done = plan.kind === "car" ? cars : await openBurst(ctx.db, [{ repo, base: plan.expected, tip, below: null, root: plan.expected, members, state: "checking", summary: SINGLE_NOTE }], at, `train:${repo}:${at}`);
      return await record(ctx, train, done, plan.expected);
    }
    if (plan.kind === "single" && k.kind !== "ff" && k.kind !== "merge") {
      ctx.log(`  ${what}: does not merge onto the default branch at ${short(plan.expected)}; not landed`);
      return train;
    }
    if (k.kind === "rewound") {
      const text = `the default branch at ${short(plan.expected)} no longer holds the base of ${cars[0]!.branch}; rebuilt on it`;
      ctx.log(`  ${text}`);
      return await rebuildUnder(ctx, train, 0, plan.expected, { text, cause: "outside" });
    }
    if (k.kind === "conflict") return await landBelowConflict(ctx, train, cars, top, plan.expected, green);
    if (k.kind === "merge") merge = { tree: k.tree };
  }

  // A fix-up or CI fix pushing to a member would move its head under the landing: the members' leases are held until it ended.
  const leases: (() => Promise<void>)[] = [];
  const release = async () => { for (const f of leases.splice(0)) await f(); };
  for (const m of members) {
    const l = await leaseItem(ctx.db, `pr:${repo}#${m.number}`, ctx.log);
    if (!l) { await release(); ctx.log(`  ${repo}: a PR in the landing is being worked; not landed this pass`); return train; }
    leases.push(l);
  }
  try {
    if (!(await holdMergeRoom(ctx.db, members.length, ctx.now))) { ctx.log(`  ${repo}: the daily merge limit has no room for ${members.length} PRs; waits`); return train; }
    leases.push(async () => freeMergeRoom(members.length));
    const at = ctx.now.toISOString();
    let landing = cars;
    if (plan.kind === "single") {
      landing = await openBurst(ctx.db, [{ repo, base: plan.expected, tip, below: null, root: plan.expected, members, state: "checking", summary: SINGLE_NOTE }], at, `train:${repo}:${at}`);
    } else if (!(await ctx.git.haveCar({ id: plan.car, commit_sha: tip, branch: cars[top]!.branch, fork: cars[top]!.fork }))) {
      ctx.log(`  ${cars[top]!.branch}: its tip ${short(tip)} is not in the cache and could not be fetched; waits`);
      return train;
    }
    const topCar = landing[landing.length - 1]!;
    // A writer's changes-requested review keeps a PR out, read live as late as possible. A read that fails leaves the PR's car for
    // the next pass and lands the highest green car below it (when `green` is given), until it failed REVIEW_READ_FAILURES times in a
    // row; then that PR leaves, so the rest lands. So do other reviewers' new open findings that would start a fix-up, read live
    // beside it (src/task/outside.ts): the planner starts it. A failed read of them leaves the car the same way, and after
    // REVIEW_READ_FAILURES failed at the head the PR lands without them; it never leaves for them. The approver's write access is read
    // last, since the landing is pushed as the app and GitHub checks nobody's. A PR that leaves does so as an ejected one does: the
    // cars from its own are rebuilt without it, and a car of one ends. Not under a car held for its triage (keptForTriage): the PR
    // stays in its car and nothing lands until the triage ends.
    const blocks = await landBlocks(ctx, members);
    if (blocks.unread.size || blocks.out.size) {
      const out = [...blocks.out];
      ctx.log(`  ${repo}: not landed: ${[...out, ...blocks.unread].map(([n, why]) => `#${n} ${why}`).join("; ")}`);
      if (plan.kind === "single") {
        // A read that failed fewer than REVIEW_READ_FAILURES times skips the pass and leaves the car as it is.
        if (!out.length) return train;
        const why = out[0]![1];
        await updateCars(ctx.db, ctx.repo, [{ id: topCar.id, at, set: { state: "superseded", summary: `not landed: ${why}`.slice(0, 400), rebuildReason: "unlanded" }, onlyIf: ACTIVE_BATCH }]);
        await ctx.emit({ kind: "left-car", item: { repo, number: plan.item.number }, car: topCar.id, reason: why });
        return train;
      }
      const from = Math.min(...[...blocks.unread.keys(), ...blocks.out.keys()].map((n) => cars.findIndex((c) => c.members.some((m) => m.number === n))));
      if (blocks.unread.size) {
        const lower = green ? lowerGreen(cars, from, green) : -1;
        if (lower < 0) return train;
        const c = cars[lower]!;
        ctx.log(`  landing ${c.branch} below ${cars[from]!.branch} while it waits`);
        await release();
        return await land(ctx, train, { kind: "car", car: c.id, tip: c.tip, expected: plan.expected, carried: cars.slice(0, lower).map((x) => x.id) }, green);
      }
      // As for the guard above: under a moved car waiting for its triage, its triage goes on (rebuildUnder); under any other car
      // above the landing that waits for its triage, the car is left as it is until the triage ends.
      if (await keptForTriage(from, `${out.map(([n]) => `${repo}#${n}`).join(", ")} cannot land`)) return train;
      return await rebuildUnder(ctx, train, from, cars[from]!.base, { text: out.map(([n, why]) => `${repo}#${n} left the merge train: ${why}`).join("; "), cause: "left" }, { drop: new Set(blocks.out.keys()) }, true);
    }
    const w: Writer = { db: ctx.db, login: ACTOR, ...ctx.deps.writer };
    const branch = await branchOf(ctx.db, repo);
    // The merge commit: the default branch's head first, the tip second, dated when a landing of this (expected head, tip) pair was
    // first built (landingTime) or by its newest parent if that is later, so a retry builds the same commit and a new head or tip
    // gets a new time.
    let mergeSha: string | null = null;
    if (merge) {
      const who = await pipelineActor(ctx.db, repo, ctx.deps.exec, ctx.deps.bot);
      const text = `Merge ${members.map((m) => `#${m.number}`).join(", ")} into ${branch}`;
      // Read before the try: a database error is not a failed build of the commit and propagates like any other on this path.
      const landedAt = await landingTime(ctx.db, repo, plan.expected, tip, ctx.now.toISOString());
      try {
        // Never earlier than a parent: a parent's committer date may be ahead of this clock, and the default branch's status takes
        // the commit with the latest committer date as its head. The same pair gives the same date, so a retry builds the same commit.
        const newestParent = Number.parseInt((await ctx.git.fixedDate([plan.expected, tip])).split(" ")[0]!, 10);
        const date = Math.max(Math.floor(Date.parse(landedAt) / 1000), Number.isFinite(newestParent) ? newestParent : 0);
        mergeSha = await ctx.git.mergeCommit(merge.tree, [plan.expected, tip], text, who, `${date} +0000`);
      } catch (e) {
        ctx.log(`  ${topCar.branch}: the merge commit could not be built: ${String((e as Error).message ?? e).slice(0, 160)}; waits`);
        if (plan.kind === "single") await updateCars(ctx.db, ctx.repo, [{ id: topCar.id, at, set: { state: "superseded", summary: "the car of one did not land", rebuildReason: "unlanded" }, onlyIf: ACTIVE_BATCH }]);
        return train;
      }
    }
    // The check a ruleset may require, as success on exactly the tip that lands now (src/merge/check.ts). Without it the landing
    // waits: a refusal of the app's permissions asks a person, any other failure is tried again by the next pass.
    const checked = (await mergeCheckOn(ctx.db, repo)) ? { number: plan.kind === "single" ? plan.item.number : topCar.pr?.number ?? topCar.members[topCar.members.length - 1]!.number } : null;
    // A success left on a tip that did not land would let anyone's merge of that commit through the ruleset: every way out of this
    // call before a push that went through tries to put the check back in progress. A reopen that fails, or a stop between the post
    // and the push, leaves the success to the status pass (src/merge/check.ts wantedCheck) and to the next pass's landedAlready.
    const reopen = async () => { if (checked) await reopenMergeCheck(ctx.db, w, g, ctx.deps.exec, { repo, number: checked.number, head: tip, details: { car: topCar.branch } }, ctx.log); };
    if (checked) {
      const posted = await postMergeSuccess(ctx.db, w, g, ctx.deps.exec, { repo, number: checked.number, head: tip, text: t("AutoCraft's merge train lands this commit"), details: { car: topCar.branch } });
      if (!posted.ok) {
        const why = `the "${MERGE_CHECK_NAME}" check could not be posted: ${posted.reason}`;
        ctx.log(`  ${topCar.branch}: not landed: ${why}`);
        // GitHub may have taken the success before the failure (its row not saved): it is put back in progress too.
        await reopen();
        // A car of one ends as it does on any other way out of its landing; a car's summary only says why it waits.
        if (plan.kind === "single") await updateCars(ctx.db, ctx.repo, [{ id: topCar.id, at, set: { state: "superseded", summary: `not landed: ${why}`.slice(0, 400), rebuildReason: "unlanded" }, onlyIf: ACTIVE_BATCH }]);
        else await updateCars(ctx.db, ctx.repo, [{ id: topCar.id, at, set: { summary: `not landed: ${why}`.slice(0, 400) }, onlyIf: ACTIVE_BATCH }]);
        for (const m of members) await ctx.emit({ kind: "refused", item: { repo, number: m.number }, head: m.head, reason: why, canClear: !posted.denied, main: plan.expected, batch: topCar.id });
        return train;
      }
    }
    let r: Awaited<ReturnType<typeof ghFastForward>>;
    try {
      // The repo's lane is still this pass's job's, or another job's pass of the repo may run beside it: no push then.
      if (ctx.lane !== undefined && !(await keepMergeLane(ctx.db, repo, ctx.lane, new Date(ctx.deps.now().getTime() + MERGE_LANE_LEASE_MS).toISOString()))) {
        throw new MergeLaneLost(repo, ctx.lane, topCar.branch);
      }
      const details = { car: topCar.branch, carried: landing.slice(0, -1).map((c) => c.branch) };
      for (const m of members) await ctx.emit({ kind: "merge-started", item: { repo, number: m.number }, head: m.head, call: { by: "batch", batch: topCar.id } });
      r = mergeSha
        ? await ghMergeLanding(w, g, ctx.git, { repo, branch, expected: plan.expected, tip, merge: mergeSha }, details)
        : await ghFastForward(w, g, ctx.git, { repo, branch, expected: plan.expected, tip }, details);
    } catch (e) {
      await reopen();
      throw e;
    }
    if (r.code !== 0) {
      const rules = ruleRefusal(`${r.stderr}\n${r.stdout}`);
      const why = (rules ?? (r.stderr || r.stdout).replace(/\s+/g, " ").trim()).slice(0, 300) || `exit code ${r.code}`;
      ctx.log(`  ${topCar.branch}: not landed: ${why}`);
      await reopen();
      if (plan.kind === "single") await updateCars(ctx.db, ctx.repo, [{ id: topCar.id, at, set: { state: "superseded", summary: `not landed: ${why}`.slice(0, 400), rebuildReason: "unlanded" }, onlyIf: ACTIVE_BATCH }]);
      else await updateCars(ctx.db, ctx.repo, [{ id: topCar.id, at, set: { summary: `not landed: ${why}`.slice(0, 400) }, onlyIf: ACTIVE_BATCH }]);
      // A push the rules refuse waits for a person: each PR asks, leaves the queue and so its car, and is not landed again until a
      // yes, a new head or a move of the default branch (src/item/facts.ts). Any other refusal (the default branch moved, GitHub or
      // the network) is read again by the next pass, which sees the new head as an outside push if it moved.
      const person = rules !== null || PERSON_REFUSAL.test(why);
      for (const m of members) await ctx.emit({ kind: "refused", item: { repo, number: m.number }, head: m.head, reason: why, canClear: !person, main: plan.expected, batch: topCar.id });
      return train;
    }
    ctx.log(mergeSha
      ? `merge ${repo}: ${short(tip)} merged onto the default branch at ${short(plan.expected)} as ${short(mergeSha)} (${landing.map((c) => c.branch).join(", ")})`
      : `merge ${repo}: the default branch fast-forwarded to ${short(tip)} (${landing.map((c) => c.branch).join(", ")})`);
    return await record(ctx, train, landing, mergeSha ?? tip, await movedOff(ctx, members));
  } finally {
    await release();
  }
}

/**
 * The landing of car `cars[top]` (the bottom of the stack up to it) whose tip does not merge onto the default branch at `expected`, in
 * a repo that does not require up-to-date branches: the highest green car below it whose tip still lands (landingKind) lands first,
 * then the cars left are rebuilt on the head it landed; with no such car, or with none in `green`, the train is rebuilt on
 * `expected` from its bottom car. A car's tip holds every car below it, so only a base that holds the new head resolves the car. A
 * lower landing that does not go through rebuilds nothing: the next pass plans again.
 */
async function landBelowConflict(ctx: PassCtx, train: Train, cars: readonly Car[], top: number, expected: string, green?: ReadonlySet<number>): Promise<Train> {
  const why = `${cars[top]!.branch} no longer merges onto the default branch at ${short(expected)}`;
  for (let i = top - 1; green && i >= 0; i--) {
    const c = cars[i]!;
    if (c.state !== "open" || !green.has(c.id) || c.tip === c.base) continue;
    if (!(await ctx.git.haveCar({ id: c.id, commit_sha: c.tip, branch: c.branch, fork: c.fork }))) continue;
    const k = await landingKind(ctx, cars[0]!.base, c.tip, expected);
    if (k.kind !== "ff" && k.kind !== "merge") continue;
    ctx.log(`  ${why}; ${c.branch} below it lands first`);
    const after = await land(ctx, train, { kind: "car", car: c.id, tip: c.tip, expected, carried: cars.slice(0, i).map((x) => x.id) }, green);
    if (!after.main || after.main.sha === train.main?.sha) return after;
    return await rebuildUnder(ctx, after, 0, after.main.sha, { text: `${why}; rebuilt on ${short(after.main.sha)}`, cause: "outside" });
  }
  ctx.log(`  ${why}; rebuilt on it`);
  return await rebuildUnder(ctx, train, 0, expected, { text: `${why}; rebuilt on it`, cause: "outside" });
}

/** The members that leave the train and why (`out`), and those one of whose reads failed, so their cars wait for the next pass (`unread`). */
type LandBlocks = { out: Map<number, string>; unread: Map<number, string> };

/** What the live reads right before the push say against landing `members`: their reviews (reviewBlocks), then their approvers (approverBlocks). */
async function landBlocks(ctx: PassCtx, members: readonly CarMember[]): Promise<LandBlocks> {
  const b: LandBlocks = { out: new Map(), unread: new Map() };
  await reviewBlocks(ctx, members, b);
  await approverBlocks(ctx, members.filter((m) => !b.out.has(m.number) && !b.unread.has(m.number)), b);
  return b;
}

/**
 * Each member's live review read (src/merge/changes-requested.ts liveGateChecked), with the reviewer's own later instructions on
 * the item from the queue, then its live read of other reviewers' open findings (src/task/outside.ts readOutside), stored as its
 * outside reading and told to the item (ItemEvent `outside-read`), so the findings it lands with are named. `b.out`: the members that
 * leave and why: a writer's review holds them, their review reads failed REVIEW_READ_FAILURES times in a row, or a finding is fresh
 * (freshOutside) and would start a fix-up, by the planner's own rule (outsideLeft). `b.unread`: members whose read failed fewer times,
 * or found the PR at another head, and what was not read; their cars wait for the next pass. A member whose outside reads failed REVIEW_READ_FAILURES times at its head lands without them.
 */
async function reviewBlocks(ctx: PassCtx, members: readonly CarMember[], b: LandBlocks): Promise<void> {
  const instructed = new Map(ctx.queue.map((w) => [w.item.number, w.instructed]));
  const at = ctx.now.toISOString();
  let holds: ((row: ItemRow) => Promise<{ fixesOff: boolean; pushDenied: boolean }>) | undefined;
  for (const m of members) {
    const r = await liveGateChecked(ctx.db, ctx.deps.querier, ctx.repo, m.number, ctx.log, { instructed: instructed.get(m.number), at });
    if ("failures" in r) {
      if (r.failures >= REVIEW_READ_FAILURES) b.out.set(m.number, `its reviews could not be read from GitHub ${r.failures} times in a row`);
      else b.unread.set(m.number, "its reviews could not be read");
      continue;
    }
    if (r.blocked) { b.out.set(m.number, r.blocked); continue; }
    const item = { repo: ctx.repo, number: m.number };
    // Each reading's own time: a reading taken since the pass started would replace one stamped with the pass's (saveOutsideRead).
    const readAt = ctx.deps.now().toISOString();
    const o = await readOutside(ctx.db, ctx.deps.querier, item, m.head, readAt, isRateLimited);
    if (!o.ok) {
      if (o.moved || o.failures < REVIEW_READ_FAILURES) b.unread.set(m.number, "its outside review findings could not be read");
      else ctx.log(`  ${ctx.repo}#${m.number}: its outside review findings could not be read ${o.failures} times in a row (${o.error}); it lands without them`);
      continue;
    }
    await emit(ctx.db, { item, at: readAt, kind: "outside-read", head: m.head, readAt }).catch((e: unknown) => ctx.log(`  ${ctx.repo}#${m.number}: its outside reading was not told to the item: ${e instanceof Error ? e.message : String(e)}`));
    const row = await loadItemRow(ctx.db, item);
    const fresh = row?.approved ? freshOutside(o.open, row.parts) : [];
    if (!row?.approved || !fresh.length) continue;
    holds ??= await fixHoldsOf(ctx);
    if (!outsideLeft({ fresh, tasks: await tasksOf(ctx.db, item), approvedAt: row.approved.at, head: m.head, ...(await holds(row)) })) b.out.set(m.number, "new outside review findings wait for a fix-up");
  }
}

/**
 * Whether each member's approver, as the item has them now, still has write access to the repo (src/remote/permission.ts
 * freshWrite). A member leaves when GitHub answered that they do not (the item asks for a new approval, MergeFacts.approverCanWrite)
 * or when its approval is gone. One whose approver's access could not be read holds its car, and leaves once
 * APPROVER_READ_FAILURES reads in a row failed, counted once per APPROVER_READ_WINDOW_MS: its item then reads it again on a backoff
 * (MergeFacts.approverUnread) and asks nobody. A read GitHub's rate limit held back counts no failure. The automatic merge rule's
 * approval has no approver.
 */
async function approverBlocks(ctx: PassCtx, members: readonly CarMember[], b: LandBlocks): Promise<void> {
  const { db, repo } = ctx;
  const rows = await loadItemRows(db, members.map((m) => ({ repo, number: m.number })));
  for (const m of members) {
    const row = rows.get(`${repo}#${m.number}`);
    if (!row?.approved) { b.out.set(m.number, "it is no longer approved for merge"); continue; }
    const login = runsAs(row);
    if (login === null) continue;
    const w = await freshWrite(db, login, repo, ctx.deps.permission);
    if (w.kind === "yes" || w.kind === "no") {
      await clearApproverFailures(db, repo, m.number);
      if (w.kind === "no") b.out.set(m.number, `its approver ${login} has no write access to the repo any more`);
      continue;
    }
    ctx.log(`  ${repo}#${m.number}: the write access of its approver ${login} could not be read (${w.why.replace(/\s+/g, " ").slice(0, 200)})`);
    let failures = 0;
    if (!w.limited) {
      const checkedAt = (await loadPermissions(db, [{ login, repo }])).get(permKey(login, repo))?.checkedAt;
      const since = checkedAt && Date.parse(checkedAt) > Date.parse(row.approved.at) ? checkedAt : row.approved.at;
      failures = await markApproverFailure(db, repo, m.number, ctx.now.toISOString(), since, APPROVER_READ_WINDOW_MS);
    }
    if (failures >= APPROVER_READ_FAILURES) b.out.set(m.number, `the write access of its approver ${login} could not be read ${failures} times in a row`);
    else b.unread.set(m.number, `the write access of its approver ${login} could not be read`);
  }
}

/**
 * Whether a switch pauses the outside fix-ups of an item of the pass's repo (outsideFixesPaused), from the switches read once, and
 * whether AutoCraft cannot push to its branch (pushDenied), from the mirror as the item's facts read it.
 */
async function fixHoldsOf(ctx: PassCtx): Promise<(row: ItemRow) => Promise<{ fixesOff: boolean; pushDenied: boolean }>> {
  const [tracked, cfg] = await Promise.all([loadTrackedRepos(ctx.db, [ctx.repo]), readConfig(ctx.db, [SETTINGS.pipelineEnabled.name, SETTINGS.pipelineLogin.name])]);
  const repo = tracked.get(ctx.repo);
  const o = { enabled: repo?.enabled !== false, pipelineOn: cfg.pipelineEnabled, fixOn: repoGates(repo).fix };
  return async (row) => {
    const pr = (await loadPrMirror(ctx.db, [row.item])).get(itemId(row.item));
    const atHead = pr?.checks?.head_oid === pr?.item.head_oid ? pr?.checks : undefined;
    return {
      fixesOff: outsideFixesPaused({ ...o, automatic: automatic(row) }),
      pushDenied: !!pr && pushDenied({
        fork: isFork({ repo: ctx.repo, head_repo: pr.item.head_repo }), maintainerCanModify: !!(atHead ?? pr.item).maintainer_can_modify, ownHead: ownHeadRepo(ctx.repo, pr.item.head_repo, cfg.pipelineLogin),
      }),
    };
  };
}

/**
 * The members GitHub shows at another head after the push (a push to the PR between guardLand and the fast-forward): their commits
 * up to the landed head are on the default branch, the newer ones are not. A PR GitHub shows merged, or still at the landed head (it
 * marks it merged shortly), landed; so does one whose read failed, which the sweep and the mirror revive if GitHub keeps it open.
 * The reads go through the client for reads after a push (`afterLanding`), which the pass's reserve does not hold back: only
 * GitHub's own limit fails them.
 */
async function movedOff(ctx: PassCtx, members: readonly CarMember[]): Promise<Map<number, string>> {
  const live = liveOf(ctx.db, ctx.deps.afterLanding ?? ctx.deps.querier);
  const out = new Map<number, string>();
  for (const m of members) {
    let r: Awaited<ReturnType<typeof live>>;
    try { r = await live(ctx.repo, m.number); } catch { continue; }
    if (r && r.state !== "MERGED" && r.head !== m.head) out.set(m.number, r.head);
  }
  return out;
}

/**
 * Records `landing` (bottom first) as landed at `sha`: the train's mark (written first, so a stop after it leaves the cars for
 * `landedAlready`), the cars below the top cancelled, each car merged with its members, and a `merged` event per member. A member in
 * `moved` (its PR moved to a newer head while it landed) is not recorded merged: it leaves the car and the item core takes up its
 * new head.
 */
async function record(ctx: PassCtx, train: Train, landing: readonly Car[], sha: string, moved: ReadonlyMap<number, string> = new Map()): Promise<Train> {
  const repo = ctx.repo;
  const at = ctx.now.toISOString();
  const mark: MainMark = { sha, by: "train", at };
  await saveMainMark(ctx.db, repo, mark);
  for (const c of landing.slice(0, -1)) {
    try { await ctx.ci.cancel(c); } catch (e) { ctx.log(`  ${c.branch}: runs not cancelled: ${String((e as Error).message ?? e).slice(0, 160)}`); }
  }
  const runId = `train:${repo}:${at}`;
  for (const c of landing) {
    await recordCarLanded(ctx.db, {
      repo, car: c.id, at, mainSha: sha, runId, by: ACTOR,
      members: c.members.filter((m) => !moved.has(m.number)).map((m) => ({ number: m.number, head: m.head })),
    });
  }
  for (const c of landing) {
    for (const m of c.members) {
      const now = moved.get(m.number);
      if (now === undefined) await ctx.emit({ kind: "merged", item: { repo, number: m.number }, head: m.head, sha, by: null });
      else {
        ctx.log(`  ${repo}#${m.number}: pushed to while it landed; ${short(m.head)} is on the default branch, ${short(now)} is not`);
        await ctx.emit({ kind: "left-car", item: { repo, number: m.number }, car: c.id, reason: `its head moved to ${short(now)} while the car landed: the commits up to ${short(m.head)} are on the default branch, the newer ones are not` });
      }
    }
  }
  const gone = new Set(landing.map((c) => c.id));
  return { ...train, main: mark, cars: train.cars.filter((c) => !gone.has(c.id)) };
}
