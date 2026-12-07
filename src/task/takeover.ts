// The review takeover (a `do` with preset `takeover`, TaskTrigger.takeover): a writer's changes-requested review that stood for the
// repo's review_takeover_hours with no activity of the author (src/item/next.ts reviewHold) is made by AutoCraft. The harness reads
// the reviews live (their body and the reviewer's unresolved threads), a model reading (takeover.classify) splits them into concrete
// changes or calls them an objection to the scope or design; changes become the session's instruction, and so the push check's
// scope, and the session runs as any `do` does. After a push, or when the changes were there already, a second reading
// (takeover.proof) checks each change against the diff since the reviewed commit and names where it was made, and the harness checks
// that every place it names exists at the head. The reducer dismisses the reviews when every point is proven, and asks the
// maintainers otherwise (src/item/reduce.ts takeoverEnds); an objection asks them and changes nothing.
import { CancelledError, StoppedError } from "../agents/call.ts";
import type { Db } from "../db/index.ts";
import { loadItems, refKey } from "../data/mirror/index.ts";
import { loadTask } from "../data/task/index.ts";
import { InfraError, infraLayerOf } from "../effects/infra.ts";
import { exec, fixupDir, Git } from "../github/git.ts";
import { Client } from "../mirror.ts";
import { ownerOf } from "../owners.ts";
import { t } from "../i18n/index.ts";
import { readReviewTexts, type ReviewText } from "../merge/changes-requested.ts";
import type { StandingReview } from "../item/contract.ts";
import type { InfraLayer, KindModule, RunEnd, Task, TakeoverPoint, TakeoverResult, TaskResult, TaskRun } from "./contract.ts";
import type { GateDeps } from "./gate.ts";
import { runTask, type SessionDeps } from "./session.ts";
import { askTaskRunner } from "./push-check.ts";
import {
  readClassification, readProof, reviewersOf, takeoverInstruction,
  type TakeoverClass, type TakeoverClassifyInput, type TakeoverProofInput,
} from "./takeover-text.ts";

/** The head's tree as the proof reads it: the diff since the reviewed commit, and the line count of a file (null: no such file). */
export type TakeoverTree = { diff: string; lines(path: string): Promise<number | null> };

/** GitHub, git, the two readings and the session, so tests can replace them. */
export type TakeoverDeps = {
  /** The reviews `ids` of the task's PR as GitHub has them now. */
  read(db: Db, task: Task, ids: readonly string[]): Promise<ReviewText[]>;
  /** takeover.classify; null when the reply is no answer. */
  classify(db: Db, task: Task, input: TakeoverClassifyInput): Promise<TakeoverClass | null>;
  /** takeover.proof: one verdict per point, in order; null when the reply is no answer. */
  prove(db: Db, task: Task, input: TakeoverProofInput): Promise<TakeoverPoint[] | null>;
  /** The tree at `head`, with the diff from `from` (the reviewed commit; null: the task's start head). */
  tree(db: Db, task: Task, from: string | null, head: string): Promise<TakeoverTree>;
  /** The session's run of the task with its instruction made from the points (runTask). */
  session(db: Db, task: Task, run: TaskRun, kind: KindModule, deps: SessionDeps): Promise<RunEnd>;
};

const errorText = (e: unknown): string => String((e as Error)?.message ?? e).replace(/\s+/g, " ").slice(0, 300);

export const takeoverDeps: TakeoverDeps = {
  async read(_db, task, ids) {
    try {
      return await readReviewTexts(new Client(1000, undefined, { waits: false }), task.item.repo, task.item.number, ids);
    } catch (e) {
      throw new InfraError("github", `the reviews of ${task.item.repo}#${task.item.number} could not be read: ${errorText(e)}`, { cause: e });
    }
  },
  async classify(db, task, input) {
    return readClassification((await askTaskRunner(db, task, "takeover.classify", [input], "review takeover's reading")).text);
  },
  // The proof runs after the session's push, and takeoverRun keeps its failure as the result's error instead of ending the try: a
  // call given back would not be retried and would leave every point unproven, so it waits for the runner instead (askTaskRunner).
  async prove(db, task, input) {
    return readProof((await askTaskRunner(db, task, "takeover.proof", [input], "review takeover's proof", { giveBack: false })).text, input.points.length);
  },
  async tree(_db, task, from, head) {
    const { repo } = task.item;
    const g = new Git(exec, fixupDir(), repo);
    await g.init();
    for (const sha of [head, ...(from ? [from] : [])]) {
      if (!(await g.fetchCommit(ownerOf(repo), repo, sha))) throw new InfraError("github", `${repo}@${sha.slice(0, 8)} could not be fetched`);
    }
    const base = from ?? task.headAtStart ?? head;
    return {
      diff: base === head ? "" : await g.diffText(base, head),
      async lines(path) {
        const f = await g.file(head, path);
        if (!f.ok) return null;
        return f.content.endsWith("\n") ? f.content.split("\n").length - 1 : f.content.split("\n").length;
      },
    };
  },
  session: (db, task, run, kind, deps) => runTask(db, task, run, kind, deps),
};

/** A review as the readings get it. */
const inputOf = (r: ReviewText): TakeoverClassifyInput["reviews"][number] => ({ reviewer: r.login, body: r.body, threads: r.threads });

/**
 * The commit the reviews were made at, which the proof's diff starts from: the oldest standing review's. Null when GitHub names
 * none (the diff then starts at the head the takeover's session started at).
 */
function reviewedCommit(texts: readonly ReviewText[]): string | null {
  const dated = [...texts].filter((r) => r.commit).sort((a, b) => (a.at ?? "").localeCompare(b.at ?? ""));
  return dated[0]?.commit ?? null;
}

/** The decision an objection asks: the maintainers settle it, and the hold stays. */
function objectionEnd(reviews: StandingReview[], why: string): RunEnd {
  const who = reviewersOf(reviews);
  const text = t("{who} requested changes that AutoCraft does not make on its own: {why}. The review stands and the pull request waits for it; ask the author, or answer with instructions.", { who, why });
  const takeover: TakeoverResult = { reviews, classification: "objection", why, points: [], commit: null };
  return {
    end: "outcome", outcome: "needs-decision",
    result: {
      summary: t("The review of {who} objects to the scope or design: nothing was changed.", { who }), takeover,
      question: { kind: "decision", text, recommendation: [], options: [{ label: t("Ask the author"), commands: [{ word: "ask-author" }] }, { label: t("Hold"), commands: [{ word: "hold" }] }] },
    },
  };
}

/**
 * Checks each verdict's places at the head: a point stays proven only when every place it names is a line of a file there. The
 * points get their text.
 */
async function checked(points: readonly string[], verdicts: readonly TakeoverPoint[], tree: TakeoverTree, head: string): Promise<TakeoverPoint[]> {
  const counts = new Map<string, Promise<number | null>>();
  const count = (path: string): Promise<number | null> => counts.get(path) ?? counts.set(path, tree.lines(path)).get(path)!;
  return await Promise.all(verdicts.map(async (v, i): Promise<TakeoverPoint> => {
    const point = { ...v, text: points[i]! };
    if (!v.proven) return point;
    for (const e of v.evidence) {
      const n = await count(e.path);
      if (n === null || e.line > n) return { ...point, proven: false, why: t("{path}:{line} does not exist at {head}", { path: e.path, line: String(e.line), head: head.slice(0, 7) }) };
    }
    return point;
  }));
}

/** What the proof of `points` at `head` found: each point with its verdict, or every point unproven with why the proof could not run. */
type Proved = { points: TakeoverPoint[]; error?: string; infra?: { layer: InfraLayer; error: string } };

/**
 * The proof (takeover.proof) of `points` at `head`, with the diff from `from` (TakeoverDeps.tree). A reply with no answer, or an
 * error no layer classes, leaves every point unproven with the reason (`error`); a layer's failure, or a stop or cancel of the job
 * (the runner layer's), leaves them unproven with that layer (`infra`), or, with `rethrow`, goes up as the run's infra end.
 */
async function prove(db: Db, task: Task, d: TakeoverDeps, from: string | null, head: string, points: string[], rethrow: boolean): Promise<Proved> {
  const unproven = points.map((text): TakeoverPoint => ({ text, proven: false, evidence: [] }));
  try {
    const tree = await d.tree(db, task, from, head);
    const verdicts = await d.prove(db, task, { ref: `${task.item.repo}#${task.item.number}`, head, points, diff: tree.diff });
    return verdicts ? { points: await checked(points, verdicts, tree, head) } : { points: unproven, error: t("the proof gave no answer") };
  } catch (e) {
    // A stop or cancel says nothing about the points; the executor ends a run it interrupts on the runner layer too.
    const layer = e instanceof StoppedError || e instanceof CancelledError ? "runner" : infraLayerOf(e);
    if (layer && rethrow) throw e;
    return layer ? { points: unproven, infra: { layer, error: errorText(e) } } : { points: unproven, error: errorText(e) };
  }
}

/**
 * One run of a review takeover. The reviews are read live first: one that no longer requests changes is not taken over (nothing to
 * do when none does). The classification's objection ends the run needs-decision; its changes run the session with them as its
 * instruction. A pushed or nothing-to-do end is proved: TaskResult.takeover carries each point with its verdict, the places
 * checked at the head, and the commit. A proof with no answer, or one that failed outside any layer, leaves every point unproven
 * with the reason (`error`), and the reducer asks the maintainers. A layer's failure during the proof (GitHub, a Task Runner, the
 * call), or a stop of the job, still ends the run with the session's outcome, so its push is kept, and marks the proof `infra`: the
 * reducer asks nothing, and next() starts a proof-only run at the PR's head after the infra backoff (TaskTrigger.takeover.proof).
 * That run makes no reading of the reviews and no session; it ends nothing-to-do with its proof, and a layer's failure in it is
 * the run's infra end, which the retry rule backs off and bounds. A reading of the reviews with no answer fails the try (the retry
 * rule asks after the second); a GitHub or runner failure before the session is infra.
 */
export async function takeoverRun(db: Db, task: Task, run: TaskRun, kind: KindModule, deps: { session: SessionDeps; gate: GateDeps }, d: TakeoverDeps = takeoverDeps): Promise<RunEnd> {
  const tk = task.trigger.takeover;
  const start = task.headAtStart;
  if (!tk || !start) return { end: "outcome", outcome: "failed", why: "a review takeover needs its reviews and the pull request's head", own: true };
  const texts = await d.read(db, task, tk.reviews.map((r) => r.id));
  const standing = texts.filter((x) => x.state === "CHANGES_REQUESTED");
  const reviews = tk.reviews.filter((r) => standing.some((x) => x.id === r.id));
  if (!reviews.length) return { end: "outcome", outcome: "nothing-to-do", result: { summary: t("The review no longer requests changes: nothing to take over.") } };
  if (tk.proof) {
    const { taskId, commit, points } = tk.proof;
    // This run starts at the commit it proves, so for reviews that name none the diff starts where the takeover's session did.
    const from = reviewedCommit(standing) ?? (await loadTask(db, taskId))?.headAtStart ?? null;
    const p = await prove(db, task, d, from, commit, points, true);
    const takeover: TakeoverResult = { reviews, classification: "changes", points: p.points, commit, ...(p.error !== undefined && { error: p.error }) };
    const at = commit.slice(0, 7);
    const summary = p.error === undefined
      ? t("The requested changes at {commit} were checked again.", { commit: at })
      : t("The requested changes at {commit} could not be checked again: {error}", { commit: at, error: p.error });
    return { end: "outcome", outcome: "nothing-to-do", result: { summary, takeover } };
  }
  const ref = `${task.item.repo}#${task.item.number}`;
  const title = (await loadItems(db, [task.item], "text")).get(refKey(task.item.repo, task.item.number))?.title ?? "";
  const cls = await d.classify(db, task, { ref, title, reviews: standing.map(inputOf) });
  if (!cls) return { end: "outcome", outcome: "failed", why: t("the reading of the review gave no answer") };
  if (cls.kind === "objection") return objectionEnd(reviews, cls.why);
  const end = await d.session(db, { ...task, instruction: takeoverInstruction(reviews, cls.points) }, run, kind, deps.session);
  if (end.end !== "outcome" || (end.outcome !== "pushed" && end.outcome !== "nothing-to-do")) return end;
  const head = end.pushedHead ?? start;
  const p = await prove(db, task, d, reviewedCommit(standing), head, cls.points, false);
  const takeover: TakeoverResult = {
    reviews, classification: "changes", points: p.points, commit: head,
    ...(p.error !== undefined && { error: p.error }), ...(p.infra && { infra: p.infra }),
  };
  const result: TaskResult = { ...end.result, takeover };
  return { ...end, result };
}
