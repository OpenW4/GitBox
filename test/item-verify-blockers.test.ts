// A classed blocker (regression, security, data loss) a person asks to merge as is or to drop is read afresh at the head first
// (Part.verify): a final review that finds the defect confirms it, and the merge then waits for a written reason; one that finds
// none drops it, with the reason recorded. Unclassed blockers keep today's behaviour. Pure: events applied to rows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyCommands } from "../src/commands/apply.ts";
import { AUTO_RULE, type ItemEvent, type ItemRow, type Part, type PrFacts, type Question } from "../src/item/contract.ts";
import { causeHolds, next } from "../src/item/next.ts";
import { applyEvent, applyIntent } from "../src/item/reduce.ts";
import type { Command } from "../src/commands/contract.ts";
import type { RunEnd, Task, TaskResult } from "../src/task/contract.ts";

const NOW = "2026-11-29T10:00:00.000Z";
const HEAD = "aaa1111aaa1111aaa1111aaa1111aaa1111aaa11";
const ITEM = { repo: "acme/widget", number: 7 };
const MIRA = { login: "mira", at: NOW, via: "github" as const };

function row(parts: Part[], over: Partial<ItemRow> = {}): ItemRow {
  return {
    item: ITEM, kind: "pr", state: "idle", goal: "merge", fullReview: false, started: MIRA, approved: MIRA, acceptedHead: HEAD, seenHead: null,
    weight: 5, parts, authorAsk: null, requests: [], mergeQueued: null, mergeStarted: null, mergeRefused: null, triesSince: null, wait: null,
    parked: null, prNumber: null, redMain: null, ignored: [], carry: null, afterReview: null, version: 1, updatedAt: NOW, ...over,
  };
}

const part = (n: number, over: Partial<Part> = {}): Part => ({ n, title: `Part ${n}`, source: "review", blocking: true, state: "listed", ...over });

/** The facts a next() reads for an approved PR whose full review covers the head and whose final review is not due. */
function facts(r: ItemRow, over: Partial<PrFacts["review"]> = {}): PrFacts {
  return {
    kind: "pr", item: ITEM, row: r, now: NOW, question: null, live: { pushing: null, readOnly: [] }, tries: {}, runner: {}, ownRunners: {}, repins: {},
    pods: { workspace: true, build: true }, paused: {}, infra: {},
    github: { state: "open", draft: false, head: HEAD, base: "main", defaultBranch: "main", defaultHead: null, author: "lee", authorActiveAt: null, fork: false, maintainerCanModify: true },
    landing: { to: "branch", why: null, resolution: null }, redMain: null,
    ci: { head: HEAD, state: "green", total: 4, running: 0, failing: [], failingChecks: [], failingRunIds: [], transient: false, rerunsAtHead: 0, noNewFailures: true, forkRunsAwaiting: false, forkApprovalRefused: null, touchesWorkflows: false },
    review: { headAccepted: true, fullCovered: true, finalCovered: true, reviewDone: true, lastReviewTaskId: 12, recommendation: null, recommendationTaskId: null, ...over },
    merge: { batch: null, place: null, mergeable: "mergeable", inFlight: null, refused: null, approverCanWrite: true, humanRule: null, ejected: null },
  } as unknown as PrFacts;
}

function task(over: Partial<Task> = {}): Task {
  return {
    id: 60, item: ITEM, kind: "review", scope: "final", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD,
    state: "running", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: null, createdAt: NOW, endedAt: null, ...over,
  };
}

/** The row after the fresh check's review replied with these findings (applyIntent's run-end, as the review reports them). */
function checked(r: ItemRow, t: Task, findings: TaskResult["findings"] = [], over: Partial<TaskResult> = {}): ItemRow {
  const end: RunEnd = { end: "outcome", outcome: "replied", result: { summary: "s", findings, ...over } };
  return applyIntent(r, { item: ITEM, at: NOW, kind: "run-ended", taskId: t.id, runId: 1 } as ItemEvent, { facts: facts(r), task: t, end }).row;
}

const command = (r: ItemRow, commands: Command[], text: string, by = MIRA): ItemRow =>
  applyIntent(r, { item: ITEM, at: NOW, kind: "command", by, commands, text } as ItemEvent, { facts: facts(r) }).row;

const partOf = (r: ItemRow, n: number): Part => r.parts.find((p) => p.n === n)!;

const REGRESSION = { title: "Drops the last row", file: "src/rows.ts", line: 7, blocking: true, class: "regression" as const, detail: "d" };

test("dropping a classed blocker starts a fresh check instead: the part stays until the check reads the head", () => {
  const r = command(row([part(1, { class: "regression", file: "src/rows.ts", line: 7 })]), [{ word: "drop", part: 1 }], "drop 1");
  assert.equal(partOf(r, 1).state, "listed", "not dropped by the command");
  assert.equal(partOf(r, 1).verify?.want, "drop");
  const n = next(facts(r, { finalCovered: false }));
  assert.ok(n.type === "start-task" && n.task.kind === "review" && n.task.scope === "final" && n.task.trigger.verify?.includes(1), `a fresh review reads part 1: ${n.type}`);
});

test("a fresh check that finds no such defect drops the part, with the reason recorded", () => {
  const r = command(row([part(1, { class: "regression", file: "src/rows.ts", line: 7 })]), [{ word: "drop", part: 1 }], "drop 1");
  const after = checked(r, task({ trigger: { verify: [1] } }), [], { verifiedClear: [1] });
  assert.equal(partOf(after, 1).state, "dropped");
  assert.equal(partOf(after, 1).droppedBy, MIRA.login);
  assert.match(partOf(after, 1).droppedWhy ?? "", /found no such defect/);
  assert.notEqual(next(facts(after)).type, "ask", "a cleared part holds nothing");
});

test("a fresh check that finds the defect confirms it, adds no second part, and holds the merge until a person's reason", () => {
  const r = command(row([part(1, { class: "regression", file: "src/rows.ts", line: 7, title: REGRESSION.title })]), [{ word: "drop", part: 1 }], "drop 1");
  const confirmed = checked(r, task({ trigger: { verify: [1] } }), [{ ...REGRESSION, title: "Last row is dropped", part: 1 }]);
  assert.equal(confirmed.parts.length, 1, "the finding is the part the check names, not a new one");
  assert.equal(partOf(confirmed, 1).verify?.verdict, "confirmed");
  const held = next(facts(confirmed));
  assert.ok(held.type === "ask" && held.ask.cause.kind === "decision" && held.ask.cause.rule === "verify", `the merge waits for a person: ${held.type}`);
  if (held.type !== "ask") return;
  const question = { id: 2, item: ITEM, kind: held.ask.kind, text: held.ask.text, recommendation: held.ask.recommendation, options: held.ask.options ?? [], cause: held.ask.cause, state: "open", askedAt: NOW } as Question;
  assert.ok(causeHolds(question, facts(confirmed)), "the question stands while the confirmed blocker does");

  // A bare merge gives no reason: the blocker still holds the merge.
  const bare = command(confirmed, [{ word: "merge", fullReview: false }], "merge");
  assert.equal(partOf(bare, 1).accepted, undefined, "a bare merge accepts nothing");
  assert.ok(causeHolds(question, facts(bare)));

  // A merge with a written reason overrides it, and keeps the reason on the part.
  const reason = "The last row is covered by the new test in rows_test.rs";
  const overridden = command(confirmed, [{ word: "merge", fullReview: false }], `merge: ${reason}`);
  assert.equal(partOf(overridden, 1).accepted?.reason, reason, "the reason is kept on the part");
  assert.equal(partOf(overridden, 1).accepted?.login, MIRA.login);
  assert.ok(!causeHolds(question, facts(overridden)), "the written reason ends the hold");
});

test("a confirmed blocker cannot be dropped: a person fixes it or merges with a reason", () => {
  const confirmed = row([part(1, { class: "regression", verify: { want: "drop", head: HEAD, by: MIRA.login, at: NOW, verdict: "confirmed" } })]);
  const dropped = command(confirmed, [{ word: "drop", part: 1 }], "drop 1");
  assert.equal(partOf(dropped, 1).state, "listed", "the drop does not go through");
});

test("repeating drop cannot retire a classed blocker while the first check is pending", () => {
  const first = command(row([part(1, { class: "regression" })]), [{ word: "drop", part: 1 }], "drop 1");
  const second = command(first, [{ word: "drop", part: 1 }], "drop 1");
  assert.deepEqual(partOf(second, 1), partOf(first, 1));
});

test("stale and lost reports cannot retire a pending blocker, and leave it as it was", () => {
  const pending = command(row([part(1, { class: "regression", file: "src/rows.ts" })]), [{ word: "drop", part: 1 }], "drop 1");
  const t = task({ trigger: { verify: [1] } });
  for (const r of [
    checked(pending, { ...t, headAtStart: "old-head" }, [], { verifiedClear: [1] }),
    checked(pending, t, [], { verifiedClear: [1], reportLost: true }),
  ]) assert.deepEqual(partOf(r, 1), partOf(pending, 1));
});

test("a fresh check that leaves the part out of both lists, or could not read its file, holds it and is not run again at the head", () => {
  const pending = command(row([part(1, { class: "regression", file: "src/rows.ts" })]), [{ word: "drop", part: 1 }], "drop 1");
  const t = task({ trigger: { verify: [1] } });
  for (const r of [checked(pending, t), checked(pending, t, [], { verifiedClear: [1], uncovered: ["src/rows.ts"] })]) {
    assert.equal(partOf(r, 1).state, "listed", "missing evidence never clears the part");
    assert.equal(partOf(r, 1).verify?.verdict, "confirmed");
    assert.equal(partOf(r, 1).verify?.unclear, true);
    const n = next(facts(r));
    assert.ok(n.type === "ask" && n.ask.cause.kind === "decision" && n.ask.cause.rule === "verify", `a person decides, no second check: ${n.type}`);
  }
});

test("on a goal-review item a confirmed blocker asks no merge question: the recommendation goes on", () => {
  const confirmed = row([part(1, { class: "regression", verify: { want: "drop", head: HEAD, by: MIRA.login, at: NOW, verdict: "confirmed" } })], { goal: "review", approved: null });
  const n = next(facts(confirmed));
  assert.ok(n.type === "ask" && !(n.ask.cause.kind === "decision" && n.ask.cause.rule === "verify"), `no merge question: ${n.type}`);
});

test("the fresh check keeps a separate defect beside the verified blocker", () => {
  const { title, file, line } = REGRESSION;
  const pending = command(row([part(1, { class: "regression", title, file, line, state: "planned" })]), [{ word: "drop", part: 1 }], "drop 1");
  const r = checked(pending, task({ trigger: { verify: [1] } }), [
    { ...REGRESSION, title: "Last row is dropped", part: 1 },
    { ...REGRESSION, title: "Header gets sorted as a row", line: line + 1 },
  ]);
  assert.equal(partOf(r, 1).state, "listed");
  assert.equal(partOf(r, 1).verify?.verdict, "confirmed");
  // The already-numbered verification finding can leave a gap in the new parts.
  const separate = r.parts.filter(({ n }) => n !== 1);
  assert.deepEqual(separate.map(({ title, state }) => ({ title, state })), [
    { title: "Header gets sorted as a row", state: "planned" },
  ]);
});

test("an unclassed blocker is dropped as before, at once", () => {
  const r = command(row([part(1)]), [{ word: "drop", part: 1 }], "drop 1");
  assert.equal(partOf(r, 1).state, "dropped");
  assert.equal(partOf(r, 1).verify, undefined);
});

test("merging as is over a classed regression stop asks a fresh check first; an unclassed one is accepted as before", () => {
  const stop = (n: number, cls: Part["class"]) => part(n, { stop: "regression", ...(cls && { class: cls }) });
  const rule = { ...MIRA, login: AUTO_RULE, via: "auto" as const };
  const ruled = row([stop(1, "regression"), stop(2, undefined)], { approved: rule, started: rule });
  const question = {
    id: 3, item: ITEM, kind: "decision", text: "", recommendation: [], options: [], state: "open", askedAt: NOW,
    cause: { kind: "decision", head: HEAD, taskId: null, rule: "auto-stop" },
  } as unknown as Question;
  const answered = applyCommands(ruled, [{ word: "merge", fullReview: false }], MIRA, { question, head: HEAD, live: { pushing: null, readOnly: [] } }).row;
  assert.equal(partOf(answered, 1).verify?.want, "accept", "the classed part is checked afresh before it is accepted");
  assert.equal(partOf(answered, 1).accepted, undefined);
  assert.ok(partOf(answered, 2).accepted, "an unclassed stop is accepted as before");
  const n = next(facts(answered));
  assert.ok(n.type === "start-task" && n.task.trigger.verify?.includes(1), `the fresh check reads part 1: ${n.type}`);
});

test("a blocker a fresh check decides is not planned by an approval", () => {
  const pending = part(1, { verify: { want: "accept", head: HEAD, by: MIRA.login, at: NOW } });
  const r = applyEvent(row([pending], { approved: null, goal: "review", started: MIRA }), { item: ITEM, at: NOW, kind: "command", by: MIRA, commands: [{ word: "merge", fullReview: false }], text: "merge" } as ItemEvent);
  assert.equal(partOf(r, 1).state, "listed", "the approval leaves the decided blocker to its check");
});

test("a classed blocker is checked, not fixed, when the approval comes from a rule's stop answer", () => {
  // The same review that listed the regression under the rule's approval keeps it listed, as the stop asks for a person.
  const rule = { ...MIRA, login: AUTO_RULE, via: "auto" as const };
  const f = facts(row([part(1, { stop: "regression" })], { approved: rule, started: rule }));
  assert.ok(next(f).type === "ask", "the rule asks a person before any fix");
});

test("a finding that names the part a fresh check decides is that part's, also when another part has its title, file and line", () => {
  const same = { title: REGRESSION.title, file: REGRESSION.file, line: REGRESSION.line };
  const r = row([part(1, { blocking: false, ...same }), part(2, { class: "regression", ...same, verify: { want: "drop", head: HEAD, by: MIRA.login, at: NOW } })]);
  const after = checked(r, task({ trigger: { verify: [2] } }), [{ ...REGRESSION, part: 2 }]);
  assert.deepEqual(after.parts.map((p) => p.n), [1, 2], "no part is added");
  assert.equal(partOf(after, 2).verify?.verdict, "confirmed");
  assert.deepEqual(partOf(after, 1), partOf(r, 1), "the other part takes nothing from the check's finding");
});
