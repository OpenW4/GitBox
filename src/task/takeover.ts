// The review takeover (a `do` with preset `takeover`, TaskTrigger.takeover): a writer's changes-requested review that stood for the
// repo's review_takeover_hours with no activity of the author (src/item/next.ts reviewHold) is made by AutoCraft. The harness reads
// the reviews live (their body and the reviewer's unresolved threads), a model reading (takeover.classify) splits them into concrete
// changes or calls them an objection to the scope or design; changes become the session's instruction, and so the push check's
// scope, and the session runs as any `do` does. After a push, or when the changes were there already, a second reading
// (takeover.proof) checks each change against the diff since the reviewed commit and names where it was made, and the harness checks
// that every place it names exists at the head. The reducer dismisses the reviews when every point is proven, and asks the
// maintainers otherwise (src/item/reduce.ts takeoverEnds); an objection asks them and changes nothing.
import type { Db } from "../db/index.ts";
import { loadItems, refKey } from "../data/mirror/index.ts";
import { InfraError } from "../effects/infra.ts";
import { exec, fixupDir, Git } from "../github/git.ts";
import { Client } from "../mirror.ts";
import { ownerOf } from "../owners.ts";
import { t } from "../i18n/index.ts";
import { readReviewTexts, type ReviewText } from "../merge/changes-requested.ts";
import type { StandingReview } from "../item/contract.ts";
import type { KindModule, RunEnd, Task, TakeoverPoint, TakeoverResult, TaskResult, TaskRun } from "./contract.ts";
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
 * none (the diff then starts at the task's head).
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

/**
 * One run of a review takeover. The reviews are read live first: one that no longer requests changes is not taken over (nothing to
 * do when none does). The classification's objection ends the run needs-decision; its changes run the session with them as its
 * instruction. A pushed or nothing-to-do end is proved: TaskResult.takeover carries each point with its verdict, the places
 * checked at the head, and the commit; a proof that could not run leaves every point unproven with the reason. A reading with no
 * answer fails the try (the retry rule asks after the second); a GitHub or runner failure is infra.
 */
export async function takeoverRun(db: Db, task: Task, run: TaskRun, kind: KindModule, deps: { session: SessionDeps; gate: GateDeps }, d: TakeoverDeps = takeoverDeps): Promise<RunEnd> {
  const tk = task.trigger.takeover;
  const start = task.headAtStart;
  if (!tk || !start) return { end: "outcome", outcome: "failed", why: "a review takeover needs its reviews and the pull request's head", own: true };
  const texts = await d.read(db, task, tk.reviews.map((r) => r.id));
  const standing = texts.filter((x) => x.state === "CHANGES_REQUESTED");
  const reviews = tk.reviews.filter((r) => standing.some((x) => x.id === r.id));
  if (!reviews.length) return { end: "outcome", outcome: "nothing-to-do", result: { summary: t("The review no longer requests changes: nothing to take over.") } };
  const ref = `${task.item.repo}#${task.item.number}`;
  const title = (await loadItems(db, [task.item], "text")).get(refKey(task.item.repo, task.item.number))?.title ?? "";
  const cls = await d.classify(db, task, { ref, title, reviews: standing.map(inputOf) });
  if (!cls) return { end: "outcome", outcome: "failed", why: t("the reading of the review gave no answer") };
  if (cls.kind === "objection") return objectionEnd(reviews, cls.why);
  const end = await d.session(db, { ...task, instruction: takeoverInstruction(reviews, cls.points) }, run, kind, deps.session);
  if (end.end !== "outcome" || (end.outcome !== "pushed" && end.outcome !== "nothing-to-do")) return end;
  const head = end.pushedHead ?? start;
  let points: TakeoverPoint[] = cls.points.map((text) => ({ text, proven: false, evidence: [] }));
  let error: string | undefined;
  try {
    const tree = await d.tree(db, task, reviewedCommit(standing), head);
    const verdicts = await d.prove(db, task, { ref, head, points: cls.points, diff: tree.diff });
    if (verdicts) points = await checked(cls.points, verdicts, tree, head);
    else error = t("the proof gave no answer");
  } catch (e) {
    error = errorText(e);
  }
  const takeover: TakeoverResult = { reviews, classification: "changes", points, commit: head, ...(error !== undefined && { error }) };
  const result: TaskResult = { ...end.result, takeover };
  return { ...end, result };
}
