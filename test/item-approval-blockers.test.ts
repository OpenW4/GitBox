// Approval plans the listed blocking parts of an item (the reducer's applyIntent): a blocker the review found before the approval
// is planned when the approval comes, so the fix runs before the merge. Deliberate demotions and drops stay, and a re-approval adds
// nothing. Pure: no store, the event applied to a row.
import assert from "node:assert/strict";
import { test } from "node:test";
import { AUTO_RULE, type Facts, type ItemEvent, type ItemRow, type Part } from "../src/item/contract.ts";
import { applyEvent, applyIntent } from "../src/item/reduce.ts";
import type { RunEnd, Task, TaskResult } from "../src/task/contract.ts";

const T0 = "2026-11-29T10:00:00.000Z";
const MIRA = { login: "mira", at: T0, via: "github" as const };
const ITEM = { repo: "acme/widget", number: 7 };

function row(parts: Part[], over: Partial<ItemRow> = {}): ItemRow {
  return {
    item: ITEM, kind: "pr", state: "idle", goal: "review", fullReview: false, started: null, approved: null, acceptedHead: "aaa1111", seenHead: null,
    weight: 5, parts, authorAsk: null, requests: [], mergeQueued: null, mergeStarted: null, mergeRefused: null, triesSince: null, wait: null,
    parked: null, prNumber: null, redMain: null, ignored: [], carry: null, afterReview: null, version: 1, updatedAt: T0, ...over,
  };
}

const part = (n: number, over: Partial<Part> = {}): Part => ({ n, title: `Part ${n}`, source: "review", blocking: false, state: "listed", ...over });

/** The row after a person's `merge` command (the approval a merge command gives). */
const mergeBy = (r: ItemRow, by = MIRA): ItemRow => applyEvent(r, { item: ITEM, at: T0, kind: "command", by, commands: [{ word: "merge", fullReview: false }], text: "merge" } as ItemEvent);

const stateOf = (r: ItemRow, n: number): string | undefined => r.parts.find((p) => p.n === n)?.state;

test("a blocking part listed before the approval is planned when a person's merge approves the item; the others stay listed", () => {
  const r = mergeBy(row([part(1, { blocking: true, title: "Regression: drops the last row" }), part(2, { title: "Rename the helper" })]));
  assert.equal(r.approved?.login, MIRA.login);
  assert.equal(stateOf(r, 1), "planned", "the known regression is fixed before the merge");
  assert.equal(stateOf(r, 2), "listed", "a non-blocking part is still a follow-up");
});

test("a blocking part at a placement stays listed (it goes upstream), and so does one whose fix failed twice", () => {
  const placed = part(1, { blocking: true, placement: { upstream: "acme/core", issueIn: "upstream" } as Part["placement"] });
  const twice = part(2, { blocking: true, checkFailed: 2 });
  const r = mergeBy(row([placed, twice]));
  assert.equal(stateOf(r, 1), "listed");
  assert.equal(stateOf(r, 2), "listed");
});

test("a dropped blocking part stays dropped through the approval", () => {
  const r = mergeBy(row([part(1, { blocking: true, state: "dropped" })]));
  assert.equal(stateOf(r, 1), "dropped");
});

test("a rule approval keeps a stop part listed for the person's answer; a person's merge that answers the question accepts it and keeps it listed", () => {
  const stop = part(1, { blocking: true, stop: "regression" as Part["stop"] });
  const plain = part(2, { blocking: true });
  // The automatic rule approved the item: the stop part waits for a person, the plain blocker is fixed before the merge.
  const ruled = row([stop, plain], { goal: "merge", approved: { login: AUTO_RULE, at: T0, via: "auto" }, started: { login: AUTO_RULE, at: T0, via: "auto" } });
  // "Merge as is" answers the rule's question: the answer accepts the stop part (apply.ts), and the approval moves to the person.
  const accepted = { ...stop, accepted: { login: MIRA.login, at: T0 } };
  const answered = mergeBy({ ...ruled, parts: [accepted, plain] });
  assert.equal(answered.approved?.login, MIRA.login);
  assert.equal(stateOf(answered, 1), "listed", "the accepted stop part is not planned");
  assert.equal(stateOf(answered, 2), "planned", "the person's approval takes the rule's over and plans the blocker still listed");
});

test("a person's merge that takes over the rule's approval without answering its stop question plans the stop part too", () => {
  const stop = part(1, { blocking: true, stop: "unsure" as Part["stop"] });
  const rule = { login: AUTO_RULE, at: T0, via: "auto" as const };
  const taken = mergeBy(row([stop], { goal: "merge", approved: rule, started: rule }));
  assert.equal(taken.approved?.login, MIRA.login);
  assert.equal(stateOf(taken, 1), "planned", "nobody answered the stop, so the person's approval fixes it before the merge");
});

test("planning at the approval happens once: a second merge plans nothing more and changes no state", () => {
  const once = mergeBy(row([part(1, { blocking: true })]));
  const again = mergeBy(once);
  assert.deepEqual(again.parts, once.parts);
});

test("an approval of a review-goal issue (not a pull request) plans nothing", () => {
  const issue = row([part(1, { blocking: true })], { kind: "issue" });
  const r = applyEvent(issue, { item: ITEM, at: T0, kind: "command", by: MIRA, commands: [{ word: "merge", fullReview: false }], text: "merge" } as ItemEvent);
  assert.equal(stateOf(r, 1), "listed");
});

test("the automatic rule's approval plans a plain blocker found before it, and leaves a stop part listed for a person", () => {
  // A rule start: the runner can review the item now (ruleTakesUp), so the rule starts it and gives its approval at once.
  const facts = { kind: "pr", github: { head: "h1" }, runner: { review: { ready: true } }, merge: {} } as unknown as Facts;
  const auto = { item: ITEM, at: T0, key: "auto-eligible:h1", kind: "auto-eligible" } as ItemEvent;
  const idle = row([part(1, { blocking: true }), part(2, { blocking: true, stop: "regression" as Part["stop"] })], { goal: null });
  const r = applyEvent(idle, auto, { facts });
  assert.equal(r.approved?.login, AUTO_RULE, "the rule approved the item");
  assert.equal(stateOf(r, 1), "planned", "the plain blocker is fixed before the merge");
  assert.equal(stateOf(r, 2), "listed", "a stop part waits for a person's answer, as addFindings leaves it");
});

/** An item a person approved for merge, with these parts (the approval a review's findings are planned on). */
const approvedRow = (parts: Part[]): ItemRow => row(parts, { goal: "merge", approved: MIRA, started: MIRA });

/** The row after a review run ended with these findings (applyIntent's run-end), on the item's head. */
function reviewed(r: ItemRow, findings: Omit<NonNullable<TaskResult["findings"]>[number], "detail">[], headAtStart = HEAD): ItemRow {
  const task = { id: 70, item: ITEM, kind: "review", scope: "pre-merge", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart, state: "running", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: null, createdAt: T0, endedAt: null } as unknown as Task;
  const end: RunEnd = { end: "outcome", outcome: "replied", result: { summary: "s", findings: findings.map((f) => ({ detail: "d", ...f })) } as TaskResult };
  const review = { headAccepted: true, fullCovered: true, finalCovered: true, reviewDone: false, lastReviewTaskId: null, recommendation: null, recommendationTaskId: null };
  const facts = { kind: "pr", item: ITEM, row: r, github: { head: HEAD, state: "open", draft: false, author: "lee", base: "main", defaultBranch: "main", fork: false }, review, tries: {}, now: T0 } as unknown as Facts;
  return applyIntent(r, { item: ITEM, at: T0, kind: "run-ended", taskId: task.id, runId: 1 } as ItemEvent, { facts, task, end }).row;
}

const HEAD = "aaa1111aaa1111aaa1111aaa1111aaa1111aaa11";
const LATER = "bbb2222bbb2222bbb2222bbb2222bbb2222bbb22";

test("a re-review that finds a listed part's defect as blocking promotes that part to planned, and adds no second part", () => {
  const followUp = part(1, { blocking: false, title: "Drops the last row", file: "src/rows.ts", line: 7, severity: "medium" });
  const r = reviewed(approvedRow([followUp]), [{ title: "Drops the last row", file: "src/rows.ts", line: 7, blocking: true }]);
  assert.equal(r.parts.length, 1, "the same defect is the same part");
  assert.equal(stateOf(r, 1), "planned", "a blocking finding of an approved item promotes the listed part");
  assert.equal(r.parts[0]!.blocking, true);
});

test("a re-review before the approval that finds a listed part blocking keeps that, and the approval plans it", () => {
  const followUp = part(1, { blocking: false, title: "Drops the last row", file: "src/rows.ts", line: 7 });
  const finding = { title: followUp.title, file: followUp.file, line: followUp.line, blocking: true, class: "regression", stop: "regression" } as const;
  const early = reviewed(row([followUp]), [finding]);
  assert.equal(early.parts.length, 1, "the same defect is the same part");
  assert.equal(stateOf(early, 1), "listed", "nothing is planned before the approval");
  assert.equal(early.parts[0]!.blocking, true);
  assert.equal(early.parts[0]!.class, "regression");
  assert.equal(early.parts[0]!.stop, "regression");
  assert.equal(stateOf(mergeBy(early), 1), "planned", "the escalated blocker is fixed before the merge, not filed as a follow-up");
});

test("promotion preserves a finding's class and stop, and removes its old recommendation", () => {
  const rule = { ...MIRA, login: AUTO_RULE, via: "auto" as const };
  const followUp = part(1, { title: "Drops the last row", file: "src/rows.ts", line: 7, recommended: true, state: "planned" });
  const finding = { title: followUp.title, file: followUp.file, line: followUp.line, blocking: true, class: "regression", stop: "regression" } as const;
  const r = reviewed(row([followUp], { goal: "merge", approved: rule, started: rule }), [finding]);
  assert.equal(stateOf(r, 1), "listed", "a newly detected stop still needs a person");
  assert.equal(r.parts[0]!.blocking, true);
  assert.equal(r.parts[0]!.class, "regression");
  assert.equal(r.parts[0]!.stop, "regression");
  assert.equal(r.parts[0]!.recommended, undefined);
});

test("a listed part an approved item's re-review still reads as non-blocking stays a follow-up", () => {
  const followUp = part(1, { blocking: false, title: "Rename the helper", file: "src/rows.ts", line: 7 });
  const r = reviewed(approvedRow([followUp]), [{ title: "Rename the helper", file: "src/rows.ts", line: 7, blocking: false }]);
  assert.equal(stateOf(r, 1), "listed");
});

test("a promotion a second review makes is the same one the first review's listing gets: a placement part is not promoted", () => {
  const placed = part(1, { blocking: false, title: "Moves to core", file: "src/x.ts", line: 1, placement: { upstream: "acme/core", issueIn: "upstream" } as Part["placement"] });
  const r = reviewed(approvedRow([placed]), [{ title: "Moves to core", file: "src/x.ts", line: 1, blocking: true }]);
  assert.equal(stateOf(r, 1), "listed", "a placement part goes upstream, never planned here");
});

test("a fixed blocker that a review of its own fixed head still finds is planned again, one check failure counted", () => {
  const fixed = part(1, { title: "Bounds check", file: "src/t.rs", line: 88, state: "fixed", fixedAt: HEAD });
  const again = reviewed(approvedRow([fixed]), [{ title: "Bounds check", file: "src/t.rs", line: 88, blocking: true }], HEAD);
  assert.equal(stateOf(again, 1), "planned");
  assert.equal(again.parts[0]!.checkFailed, 1);
  assert.equal(again.parts[0]!.fixedAt, undefined);
  // A review of a later head is not a reading of the fix's head: a finding there is not counted against the fix.
  const later = reviewed(approvedRow([fixed]), [{ title: "Bounds check", file: "src/t.rs", line: 88, blocking: true }], LATER);
  assert.equal(stateOf(later, 1), "fixed", "the fix stands until a check of its own head says otherwise");
});

test("a listed blocker a fresh check named is not promoted by a review that reads it (the check decides it)", () => {
  const deciding = part(1, { title: "Drops the last row", file: "src/rows.ts", line: 7, verify: { want: "drop", head: HEAD, by: MIRA.login, at: T0 } });
  const r = reviewed(approvedRow([deciding]), [{ title: "Drops the last row", file: "src/rows.ts", line: 7, blocking: true }]);
  assert.equal(stateOf(r, 1), "listed");
});

