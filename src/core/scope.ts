// Which tracked repos the pipeline works, which build tasks it runs, and which switch gates each step of automatic work. Pure.

/**
 * What a repo is in scope for. The repo's switch gates AutoCraft's automatic work only: what a person started, approved or asked for
 * runs whatever it says.
 * - `work`: the steps on items, the merge steps among them; its switch is on, or a workflow is live in it;
 * - `cards`: what people asked for one by one, closes and the action cards of conversations; as `work`, or a close is due in it;
 * - `cleanup`: taking back what the pipeline left in it, and the last word on what it did; every tracked repo;
 * - `builds`: build tasks and merge batches of items nobody started or asked for work on; the switch.
 */
export type ScopeFor = "work" | "cards" | "cleanup" | "builds";

/** A tracked repo: its switch, whether a workflow is live in it and whether a close a person asked for is due. */
export type RepoScope = { on: boolean; live: boolean; close: boolean };

/** `r` undefined: the repo is not tracked. */
export function repoInScope(r: RepoScope | undefined, what: ScopeFor): boolean {
  if (!r) return false;
  switch (what) {
    case "builds": return r.on;
    case "work": return r.on || r.live;
    case "cards": return r.on || r.live || r.close;
    case "cleanup": return true;
  }
}

/**
 * Whether a build task for `refs` (its PR, or the members of its batch) runs: in a repo that is on, or when every item it is for is
 * a person's work (`started`: loadStartedRefs with `asked`, started items and items with a live task a person asked for).
 */
export const taskInScope = (r: Pick<RepoScope, "on"> | undefined, refs: readonly string[], started: ReadonlySet<string>): boolean =>
  !!r?.on || (refs.length > 0 && refs.every((ref) => started.has(ref)));

/** Why AutoCraft does nothing in a repo whose AutoCraft Enabled switch is off, as a person reads it. */
export const repoDisabledText = (repo: string): string => `AutoCraft is off for ${repo}`;

/** Why AutoCraft does no automatic work in a repo whose switch is off, as a person reads it. */
export const repoOffText = (repo: string): string => `Automatic work is off for ${repo}`;

/**
 * A tracked repo's switches. Two stop work whoever asked for it:
 * - `enabled` (AutoCraft Enabled): off, AutoCraft starts nothing and writes nothing to GitHub in the repo; the mirror keeps syncing;
 * - `train` (Merge train): off, nothing lands in the repo and every merge command is refused; it is the repo's merge breaker
 *   (`merge:<repo>`, src/data/control/trips.ts), so a break pulled elsewhere shows as the train off.
 * Three gate automatic work, the work nobody started, approved or asked for:
 * - `review`: triage of new issues and the review of pull requests nobody started (`tracked_repos.pipeline`);
 * - `fix`: AutoCraft's own pushes on that work: fix-ups, CI fixes, conflict updates, plans and implementations;
 * - `merge`: the automatic merge rule takes eligible pull requests to the merge queue.
 * `mainfix` (Fix red main) is an approval of its own, independent of them. What people start, approve or command runs with all off.
 */
export type SwitchName = "enabled" | "train" | "review" | "fix" | "merge" | "mainfix";
export const SWITCH_NAMES: readonly SwitchName[] = ["enabled", "review", "fix", "merge", "train", "mainfix"];
/** The name people see for the `train` switch, in every surface's text. */
export const TRAIN_NAME = "Merge train";
/** The switches of automatic work. */
export type AutoSwitch = "review" | "fix" | "merge";
export const AUTO_SWITCHES: readonly AutoSwitch[] = ["review", "fix", "merge"];

/** Whether each switch of automatic work lets it run. */
export type RepoGates = Record<AutoSwitch, boolean>;
export const GATES_OFF: RepoGates = { review: false, fix: false, merge: false };

/** The gates of stored switches: Fix and Merge count only while Review is on. */
export const gatesOf = (s: RepoGates): RepoGates => ({ review: s.review, fix: s.review && s.fix, merge: s.review && s.merge });

/** The switch that gates a step of automatic work on an item: a task kind, or the merge. */
export function stepSwitch(step: string): AutoSwitch {
  switch (step) {
    case "merge": return "merge";
    // A plan leads to an implementation, so it is spent only where AutoCraft may implement on its own.
    case "fix": case "ci-fix": case "conflict": case "update": case "implement": case "plan": case "do": return "fix";
    default: return "review";
  }
}

/** Why a switch of automatic work keeps a step from running in a repo, as a person reads it. */
export function switchOffText(repo: string, s: AutoSwitch): string {
  switch (s) {
    case "review": return repoOffText(repo);
    case "fix": return `Automatic fixes are off for ${repo}`;
    case "merge": return `Automatic merges are off for ${repo}`;
  }
}
