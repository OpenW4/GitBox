// Task kind `fix` (design 3.3): make the planned parts. The session starts at the PR's head; the push check holds it to
// "Fixes parts n… and nothing else."; a push marks the trigger's parts fixed, and so does a nothing-to-do (the session found
// them made at this head, design 3.4): the next review or the final check covers them.
// A part that changes only the PR's title or description is no file change: the report gives that change (`description`) beside
// the push or the nothing-to-do, and the reducer edits AutoCraft's own PR with it or shows it on a contributor's.
// Before the session the run lists the PR's open outside findings beside the parts (src/task/outside.ts): the push check counts
// them among the parts, and the report's outcome for each becomes an outside part when the run ends.
import { SCOPE_SENTENCES, type KindModule } from "../contract.ts";
import { listOutside, outsideOutcomes, outsideSummary } from "../outside.ts";
import { countedParts, leftOut } from "../review/outside-access.ts";
import { fixText, listOf } from "./prompt-text.ts";
import { descriptionOf, pushingEnd } from "./report.ts";

export const fixKind: KindModule = {
  kind: "fix",
  seed: () => ({ at: "head", ref: null }),
  // A fix-up the planner started for outside findings alone (TaskTrigger.outsideOnly) that finds none to list has nothing to do:
  // its listing and the reading it stored end what started it. One whose listing failed ends as that infra failure, so the retry
  // rule tries it again and lists then; it ran no session, so it counts as no outside fix-up (outsideCounts).
  beforeRun: async (db, task, inputs, { begun }) => {
    const at = new Date().toISOString();
    // A part planned from a finding whose author does not count is not made, by a task queued with it either (countedParts).
    if (task.trigger.parts?.length) {
      const left = new Set(countedParts(await inputs.parts(db, task.item), at).flatMap((p) => (leftOut(p) ? [p.n] : [])));
      const parts = task.trigger.parts.filter((n) => !left.has(n));
      if (parts.length < task.trigger.parts.length) task = { ...task, trigger: { ...task.trigger, parts, ...(!parts.length && { outsideOnly: true as const }) } };
    }
    const { parts: outside, failed, revoked } = await listOutside(db, task, inputs, at, begun);
    if (failed && task.trigger.outsideOnly) return { end: { end: "infra", ...failed } };
    if (!outside.length && task.trigger.outsideOnly) {
      return { end: { end: "outcome", outcome: "nothing-to-do", result: { summary: "No finding is left to work on: each is settled, was listed by an earlier fix-up, or is by someone whose write access is not confirmed." } }, ...(revoked && { revoked }) };
    }
    return { task: outside.length ? { ...task, trigger: { ...task.trigger, outside } } : task, ...(revoked && { revoked }) };
  },
  prompt: (input) => fixText(input),
  scopeSentence: (task) => scopeOf(task.trigger.parts ?? [], (task.trigger.outside ?? []).map((p) => p.n), task.trigger.outsideLast === true),
  // The parts the push fixed are the ones the task was given: the gate's push check held the change to them.
  // A reply in words did not do the work, so only a nothing-to-do marks the parts.
  end: (task, report) => {
    const parts = [...(task.trigger.parts ?? [])];
    const description = descriptionOf(report, parts);
    const listed = task.trigger.outside ?? [];
    const outside = outsideOutcomes(report, listed);
    const found = { ...(outside.length && { outside }), ...(listed.length && { outsideN: Math.max(...listed.map((p) => p.n)) }) };
    const also = { ...(description && { description }), ...found };
    const lines = outsideSummary(listed, outside);
    const r = lines ? { ...report, summary: `${report.summary.trimEnd()}\n\n${lines}` } : report;
    const end = pushingEnd(r, task.item.repo, { fixedParts: parts, ...also }, report.outcome === "nothing-to-do" ? { fixedParts: parts, ...also } : {});
    // A failed end or a question keeps what the session found of the outside findings (src/item/reduce.ts outsideBlockers).
    return end.outcome === "failed" || end.outcome === "needs-decision" ? { ...end, result: { summary: r.summary, ...end.result, ...found } } : end;
  },
};

/** The push check's scope: the parts and the outside findings, or with `last` (TaskTrigger.outsideLast) the parts alone. */
function scopeOf(parts: readonly number[], outside: readonly number[], last: boolean): string {
  if (!last) return SCOPE_SENTENCES.fix!.replace("{parts}", listOf([...parts, ...outside]));
  const none = outside.length ? ` It changes no file for outside findings ${listOf(outside)}.` : "";
  return parts.length ? `${SCOPE_SENTENCES.fix!.replace("{parts}", listOf(parts))}${none}` : `Changes no file.${none}`;
}
