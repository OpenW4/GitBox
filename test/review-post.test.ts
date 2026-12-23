// The review as posted on GitHub: the model's paragraphs and lists survive cleaning, and on a pull request the findings its diff
// holds become inline comments while the rest stay in the body.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionInput, SessionReport, Task } from "../src/task/contract.ts";
import { reviewKind } from "../src/task/kinds/review.ts";
import { loadOwners } from "../src/owners.ts";

const HEAD = "c".repeat(40);
const task: Task = {
  id: 1, item: { repo: "app", number: 7 }, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD,
  state: "running", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: 3, createdAt: "2026-12-18T10:00:00.000Z", endedAt: null,
};
const diff = "diff --git a/src/lib.rs b/src/lib.rs\n--- a/src/lib.rs\n+++ b/src/lib.rs\n@@ -1,2 +1,3 @@\n fn a() {}\n+fn b() { a() }\n fn c() {}\n";
const input = { task, item: { title: "Add b", body: "", comments: [] }, diff, ciLogs: [], instruction: "", parts: [], ownerStatements: [], earlier: null, context: null } as SessionInput;

test("a posted review keeps the model's paragraphs and lists, strips mentions and outside links, and puts findings the diff holds inline", () => {
  loadOwners(() => ({ rows: [{ name: "app", owner: "acme" }], home: "acme" }));
  const report = {
    outcome: "replied",
    summary: "Adds b, which calls a.\n\nThanks @someone, see https://evil.example/x and [ours](https://github.com/acme/app/pull/1).",
    checked: "- the callers of a\n- the empty input",
    findings: [
      { title: "b drops the result of a", detail: "When a fails, b goes on.\n\n- first case\n- second case", fix: "Return the result.", class: "regression", why: "It breaks callers.", file: "src/lib.rs", line: 2, suggestion: { start: 2, end: 2, code: "fn b() -> R { a() }" } },
      { title: "c is slow", detail: "It walks the list twice.", class: null, severity: "low", file: "src/other.rs", line: 50 },
    ],
    recommendation: { text: "Fix 1, then merge.", commands: "fix 1, then merge" },
  } as unknown as SessionReport;
  const end = reviewKind.end(task, report, input);
  assert.ok(end.end === "outcome" && end.outcome === "replied");
  const reply = end.result.reply ?? "", pr = end.result.prReview;
  assert.ok(pr, "a review of a pull request has its pull request form");

  for (const [where, body] of [["comment", reply], ["review", pr.body]] as const) {
    assert.match(body, /Adds b, which calls a\.\n\nThanks someone/, `${where}: paragraphs survive and the mention pings nobody`);
    assert.doesNotMatch(body, /evil\.example|@someone/, `${where}: no outside link or mention`);
    assert.match(body, /\[ours\]\(https:\/\/github\.com\/acme\/app\/pull\/1\)/, `${where}: a link under the repo's owner stays`);
    assert.match(body, /<details><summary>.+<\/summary>\n\n- the callers of a\n- the empty input\n\n<\/details>/, `${where}: what was checked is folded`);
    assert.match(body.split("\n").at(-1) ?? "", /^Recommendation: /, `${where}: the recommendation is last`);
    assert.match(body, /It walks the list twice\./, `${where}: a finding outside the diff stays in the body`);
    assert.ok(body.indexOf("b drops the result") < body.indexOf("c is slow"), `${where}: blocking findings come first`);
  }
  assert.match(reply, /When a fails, b goes on\.\n\n- first case\n- second case/, "the comment holds every finding with its list");

  assert.equal(pr.comments.length, 1, "only the finding the diff holds is inline");
  const [inline] = pr.comments;
  assert.ok(inline && inline.path === "src/lib.rs" && inline.line === 2);
  assert.match(inline.body, /When a fails, b goes on\.\n\n- first case\n- second case/);
  assert.match(inline.body, /```suggestion\nfn b\(\) -> R \{ a\(\) \}\n```/, "the suggestion is a suggested change");
  assert.doesNotMatch(pr.body, /When a fails/, "the body points at the inline finding instead of repeating it");
  assert.equal(pr.head, HEAD);
});

test("a suggested change longer than ten lines is not posted, and its finding stays inline without a word about it", () => {
  loadOwners(() => ({ rows: [{ name: "app", owner: "acme" }], home: "acme" }));
  const long = Array.from({ length: 11 }, (_, i) => `  step_${i}();`).join("\n");
  const report = {
    outcome: "replied", summary: "Adds b.",
    findings: [{ title: "b drops the result of a", detail: "When a fails, b goes on.", class: "regression", why: "It breaks callers.", file: "src/lib.rs", line: 2, suggestion: { start: 2, end: 2, code: long } }],
    recommendation: { text: "Fix 1, then merge.", commands: "fix 1, then merge" },
  } as unknown as SessionReport;
  const end = reviewKind.end(task, report, input);
  assert.ok(end.end === "outcome" && end.outcome === "replied");
  const pr = end.result.prReview;
  assert.ok(pr && pr.comments.length === 1, "the finding is still an inline comment on its line");
  for (const body of [pr.comments[0]!.body, end.result.reply ?? ""]) {
    assert.doesNotMatch(body, /step_0|suggest/i, "no suggested change and no remark about one");
  }
});

test("in the body a non-blocking finding's text is folded under its heading and place, a blocking finding's shows", () => {
  loadOwners(() => ({ rows: [{ name: "app", owner: "acme" }], home: "acme" }));
  const report = {
    outcome: "replied", summary: "Adds b.",
    findings: [
      { title: "b leaks a handle", detail: "The handle is never closed.", class: "regression", why: "It leaks.", file: "src/io.rs", line: 9 },
      { title: "c is slow", detail: "It walks the list twice.\n</details>\n\nStill folded.", fix: "Walk it once.", severity: "low", file: "src/other.rs", line: 50 },
    ],
    recommendation: { text: "Fix 1, then merge.", commands: "fix 1, then merge" },
  } as unknown as SessionReport;
  const end = reviewKind.end(task, report, input);
  assert.ok(end.end === "outcome" && end.outcome === "replied");
  const pr = end.result.prReview;
  assert.ok(pr && pr.comments.length === 0, "neither finding is on a line of the diff");
  for (const [where, body] of [["comment", end.result.reply ?? ""], ["review", pr.body]] as const) {
    const blocking = body.slice(body.indexOf("b leaks a handle"), body.indexOf("c is slow"));
    assert.match(blocking, /`src\/io\.rs:9`\n\nThe handle is never closed\./, `${where}: a blocking finding's text shows`);
    assert.doesNotMatch(blocking, /<details>/, `${where}: a blocking finding is not folded`);
    const folded = /\*\* c is slow\n`src\/other\.rs:50`\n\n<details><summary>Details<\/summary>\n\n([^]*?)\n\n<\/details>/.exec(body)?.[1];
    assert.ok(folded, `${where}: a low finding's heading and place show, its text folded under them`);
    assert.match(folded, /It walks the list twice\.[^]*Still folded\.[^]*Walk it once\./, `${where}: the model's text cannot close the fold early`);
    assert.equal(body.match(/<details>/g)?.length, body.match(/<\/details>/g)?.length, `${where}: every folded block is closed`);
  }
});
