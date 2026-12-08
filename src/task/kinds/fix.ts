// Task kind `fix` (design 3.3): make the planned parts. The session starts at the PR's head; the push check holds it to
// "Fixes parts n… and nothing else."; a push marks the trigger's parts fixed, and so does a nothing-to-do (the session found
// them made at this head, design 3.4): the next review or the final check covers them.
// A part that changes only the PR's title or description is no file change: the report gives that change (`description`) beside
// the push or the nothing-to-do, and the reducer edits AutoCraft's own PR with it or shows it on a contributor's.
// Before the seed, the PR's own diff at the start head is read: a targeted part whose code is not in it (its file is not in the
// diff, or its line is outside every hunk; a stacked PR's base PR merged meanwhile) ends the run with no session as a
// nothing-to-do naming those parts (TaskResult.notInPr). The reducer lists them as follow-ups, the end counts as no try, and the
// next fix makes the parts that stay planned.
import type { Db } from "../../db/index.ts";
import { SCOPE_SENTENCES, type KindModule, type RunEnd, type Task } from "../contract.ts";
import { notInPr } from "../pr-scope.ts";
import type { InputDeps } from "../session.ts";
import { fixText, listOf } from "./prompt-text.ts";
import { descriptionOf, pushingEnd } from "./report.ts";

/**
 * The targeted parts whose code is not in the PR's own diff at the task's head end the run before the seed (notInPr). A diff that
 * cannot be read here (none, too large, or a head that moved, which the session's own read then reports) judges nothing.
 */
export async function fixBeforeRun(db: Db, task: Task, inputs: Pick<InputDeps, "parts" | "prDiff" | "isPr">): Promise<{ task: Task } | { end: RunEnd }> {
  const scope = task.trigger.parts ?? [];
  if (!task.headAtStart || !scope.length || !(await inputs.isPr(db, task.item))) return { task };
  const diff = await inputs.prDiff(db, task);
  if (!diff || !diff.ok) return { task };
  const outside = notInPr(await inputs.parts(db, task.item), scope, diff.text);
  if (!outside.length) return { task };
  const parts = outside.length > 1 ? `Parts ${listOf(outside)} point` : `Part ${outside[0]} points`;
  const summary = `${parts} to code that is not in the pull request's own diff at ${task.headAtStart.slice(0, 7)}: it reached the default branch another way, so ${outside.length > 1 ? "they are" : "it is"} listed as a follow-up instead of fixed here.`;
  return { end: { end: "outcome", outcome: "nothing-to-do", result: { summary, notInPr: outside } } };
}

export const fixKind: KindModule = {
  kind: "fix",
  seed: () => ({ at: "head", ref: null }),
  prompt: (input) => fixText(input),
  scopeSentence: (task) => SCOPE_SENTENCES.fix!.replace("{parts}", listOf(task.trigger.parts ?? [])),
  beforeRun: (db, task, inputs) => fixBeforeRun(db, task, inputs),
  // The parts the push fixed are the ones the task was given: the gate's push check held the change to them.
  // A reply in words did not do the work, so only a nothing-to-do marks the parts.
  end: (task, report) => {
    const parts = [...(task.trigger.parts ?? [])];
    const description = descriptionOf(report, parts);
    const also = description ? { description } : {};
    return pushingEnd(report, task.item.repo, { fixedParts: parts, ...also }, report.outcome === "nothing-to-do" ? { fixedParts: parts, ...also } : {});
  },
};
