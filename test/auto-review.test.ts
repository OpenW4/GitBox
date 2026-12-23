// The automatic review (src/item/auto-review.ts): with Review on, a PR nobody started gets one review of AutoCraft's own when it
// becomes ready for review after Review went on, if its author is a writer, a trusted user or a listed contributor and no operator
// denied them. A stranger's PR is skipped, an author whose permission cannot be read waits, a draft waits until marked ready, the
// decision is kept once per PR, a later push gets no review (nor the automatic merge rule's), and a maintainer's `review` still runs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setRepoSwitches } from "../src/data/control/index.ts";
import { ensureItemRow, loadItemRow, writeItemRow } from "../src/data/item/index.ts";
import { addTrustedUser } from "../src/data/access/trusted.ts";
import { autoReviewPlan, emitAutoReview } from "../src/item/auto-review.ts";
import { autoRuleCandidates } from "../src/item/auto-rule.ts";
import { emitMirrorChanges, mirrorBefore } from "../src/mirror-events.ts";
import { AUTHOR_READ_FAILURES, forgetAutoReviewReadsForTests } from "../src/github/author-permission.ts";
import { applyEvent } from "../src/item/reduce.ts";
import { reviewPost } from "../src/task/kinds/review.ts";
import { AUTO_RULE, type Facts, type ItemEvent, type ItemKey, type ItemRow } from "../src/item/contract.ts";
import type { Task, TaskResult } from "../src/task/contract.ts";
import { coreOn } from "./helpers/core.ts";
import { OPERATOR, world } from "./world-db.ts";

type W = Awaited<ReturnType<Awaited<ReturnType<typeof world>>["repo"]>>;
const key = (number: number): ItemKey => ({ repo: "app", number });
const numbers = (p: { take: { item: ItemKey }[]; skip: ItemKey[] }) => ({ take: p.take.map((c) => c.item.number).sort(), skip: p.skip.map((k) => k.number).sort() });

/** A PR GitHub created now (after Review went on), unless `before`, with its core row. */
async function pr(w: W, n: number, author: string, id: number | null, o: { before?: boolean; draft?: boolean } = {}): Promise<void> {
  await w.pr(n, { author, authorId: id });
  await w.db.prepare("UPDATE items SET created_at = ?, is_draft = ? WHERE repo = 'app' AND number = ?").run(o.before ? "2020-01-01T00:00:00Z" : new Date().toISOString(), o.draft ? 1 : 0, n);
  await ensureItemRow(w.db, key(n), "pr", new Date().toISOString());
}

async function repo(merge = false): Promise<W> {
  const w = await (await world()).repo();
  if (!merge) await setRepoSwitches(w.db, [{ repo: "app", on: false, switch: "merge" }], OPERATOR);
  await coreOn(w.db);
  return w;
}

test("a writer's, a trusted user's and a listed contributor's ready PR are taken; a stranger's and a denied writer's are skipped once; an unreadable permission waits", async () => {
  const w = await repo();
  await pr(w, 1, "regular", 7); // allowed on the Contributors list
  await pr(w, 2, "wren", 20);
  await pr(w, 3, "tara", 30);
  await pr(w, 4, "stranger", 40);
  await pr(w, 6, "wren", 20, { before: true });
  await pr(w, 7, "dena", 70);
  await pr(w, 8, "flaky", 80);
  await addTrustedUser(w.db, OPERATOR, { repo: "app", githubId: 30, login: "tara" });
  await w.db.prepare("INSERT INTO whitelist_overrides (login, status, by, at, github_id) VALUES ('dena', 'deny', ?, ?, 70)").run(OPERATOR, new Date().toISOString());

  const reads: string[] = [];
  let wren = "write";
  const permission = async (_repo: string, login: string) => {
    reads.push(login);
    if (login === "flaky") throw new Error("GitHub is down");
    return login === "wren" ? wren : login === "dena" ? "admin" : "read";
  };
  assert.deepEqual(numbers(await autoReviewPlan(w.db, { permission })), { take: [1, 2, 3], skip: [4, 7] }, "PR 6 was open before Review went on");
  assert.deepEqual([...new Set(reads)].sort(), ["flaky", "stranger", "wren"], "trusted, listed and denied authors need no read");

  // A permission that cannot be read is never a no, however often the read fails; a failed read is tried again only after its backoff,
  // and counts nothing toward the failed reads that hold the author's pushes.
  for (let i = 0; i <= AUTHOR_READ_FAILURES; i++) assert.ok(!numbers(await autoReviewPlan(w.db, { permission })).skip.includes(8));
  assert.equal(reads.filter((l) => l === "flaky").length, 1, "read once within the backoff");
  assert.deepEqual(await w.rows("SELECT failures FROM author_permissions WHERE login = 'flaky'"), []);
  forgetAutoReviewReadsForTests();
  // A write permission read over a day ago is read again before it counts.
  await w.db.prepare("UPDATE author_permissions SET checked_at = '2020-01-01T00:00:00Z' WHERE login = 'wren'").run();
  wren = "read";
  assert.deepEqual(numbers(await autoReviewPlan(w.db, { permission })), { take: [1, 3], skip: [2, 4, 7] });

  // Sent through the core with no runner opted in: the skips are decided, and a take no runner can start decides nothing.
  await emitAutoReview(w.db, new Date().toISOString(), { permission });
  assert.equal((await loadItemRow(w.db, key(4)))?.autoReview?.taken, false);
  assert.equal((await loadItemRow(w.db, key(1)))?.autoReview ?? null, null, "the take waits for a runner");
  assert.deepEqual(numbers(await autoReviewPlan(w.db, { permission })), { take: [1, 3], skip: [] }, "a decided PR is not decided again");
});

/** A sync that sees PR `n` marked as draft (`draft`) or ready. */
async function mark(w: W, n: number, draft: boolean): Promise<void> {
  const before = await mirrorBefore(w.db, [key(n)]);
  await w.db.prepare("UPDATE items SET is_draft = ? WHERE repo = 'app' AND number = ?").run(draft ? 1 : 0, n);
  await emitMirrorChanges(w.db, [key(n)], before);
}

test("a draft open before Review went on is reviewed once a sync sees it marked ready, also marked ready again at the same head", async () => {
  const w = await repo();
  await pr(w, 5, "regular", 7, { before: true, draft: true });
  assert.deepEqual(numbers(await autoReviewPlan(w.db)), { take: [], skip: [] });
  await mark(w, 5, false);
  assert.deepEqual(numbers(await autoReviewPlan(w.db)), { take: [5], skip: [] });

  // Review went on after that ready mark: the PR waits for the next one, which a draft and ready again at the same head gives.
  await w.db.prepare("UPDATE tracked_repos SET switched_at = ? WHERE name = 'app'").run(new Date(Date.now() + 5).toISOString());
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(numbers(await autoReviewPlan(w.db)), { take: [], skip: [] });
  await mark(w, 5, true);
  await mark(w, 5, false);
  assert.deepEqual(numbers(await autoReviewPlan(w.db)), { take: [5], skip: [] });

  // A repo with no recorded switch-on time reviews nothing on its own.
  await w.db.prepare("UPDATE tracked_repos SET switched_at = NULL WHERE name = 'app'").run();
  assert.deepEqual(numbers(await autoReviewPlan(w.db)), { take: [], skip: [] });
  await setRepoSwitches(w.db, [{ repo: "app", on: false }], OPERATOR);
  assert.deepEqual(numbers(await autoReviewPlan(w.db)), { take: [], skip: [] }, "with Review off nothing is reviewed on its own");
});

test("with Merge on, a PR the automatic review took up and released is not the automatic merge rule's", async () => {
  const w = await repo(true);
  await pr(w, 1, "regular", 7);
  assert.deepEqual((await autoRuleCandidates(w.db)).map((c) => c.item.number), [1], "the rule takes the contributor's bug fix");
  const row = (await loadItemRow(w.db, key(1)))!;
  await writeItemRow(w.db, { ...row, autoReview: { at: new Date().toISOString(), taken: true } }, row.version);
  assert.deepEqual(await autoRuleCandidates(w.db), []);
  assert.deepEqual(numbers(await autoReviewPlan(w.db)), { take: [], skip: [] });
});

const ITEM = key(2);
const T = "2026-12-18T10:00:00.000Z";
const idle: ItemRow = {
  item: ITEM, kind: "pr", state: "idle", goal: null, fullReview: false, started: null, approved: null, acceptedHead: null, seenHead: null,
  weight: 5, parts: [], authorAsk: null, requests: [], mergeQueued: null, mergeStarted: null, mergeRefused: null, triesSince: null, wait: null,
  parked: null, prNumber: null, redMain: null, ignored: [], carry: null, afterReview: null, version: 1, updatedAt: T,
};
const facts = (o: { ready?: boolean; review?: Record<string, unknown> } = {}) => ({
  kind: "pr", item: ITEM, now: T, github: { head: "h1", author: "wren" }, runner: { review: { ready: o.ready ?? true, first: "busy" } }, live: { pushing: null, readOnly: [] },
  review: { headAccepted: true, fullCovered: false, finalCovered: false, reviewDone: false, lastReviewTaskId: null, recommendation: null, recommendationTaskId: null, ...o.review },
}) as unknown as Facts;
const auto = (skipped?: "author"): ItemEvent => ({ item: ITEM, at: T, kind: "auto-review", ...(skipped && { skipped }) });
const push = (head: string): ItemEvent => ({ item: ITEM, at: T, kind: "head-moved", head, own: false, pusher: "wren" });

test("the automatic review is AutoCraft's own goal review, decided once; a push after it releases the PR, and a maintainer's review still runs", () => {
  assert.deepEqual(applyEvent(idle, auto(), { facts: facts({ ready: false }) }), idle, "a take no runner can start changes nothing, so it is sent again");
  const taken = applyEvent(idle, auto(), { facts: facts() });
  assert.equal(taken.goal, "review");
  assert.equal(taken.started?.login, AUTO_RULE, "started by AutoCraft's own actor, so the switches gate it as automatic work");
  assert.equal(taken.approved, null, "nothing is approved for merge");
  assert.equal(taken.autoReview?.taken, true);
  const skipped = applyEvent(idle, auto("author"), { facts: facts() });
  assert.deepEqual([skipped.goal, skipped.autoReview?.taken], [null, false], "a skip starts nothing and decides the PR");
  assert.equal(applyEvent(skipped, auto(), { facts: facts() }).goal, null, "a decided PR is not taken up");

  assert.equal(applyEvent(taken, push("h2"), { facts: facts() }).goal, "review", "a push before the review ended: the one review reads the new head");
  const released = applyEvent(taken, push("h2"), { facts: facts({ review: { recommendationTaskId: 9, fullHeads: ["h1"] } }) });
  assert.deepEqual([released.goal, released.started, released.autoReview?.taken], [null, null, true], "a push after the review gets no automatic review");
  assert.equal(applyEvent(released, auto(), { facts: facts() }).goal, null, "nor a second take");

  const mira = { login: "mira", at: T, via: "github" as const };
  const review = { item: ITEM, at: T, key: "comment:9", kind: "command", by: mira, commands: [{ word: "review" }], text: "review" } as ItemEvent;
  const asked = applyEvent(released, review);
  assert.equal(asked.goal, "review");
  assert.equal(asked.started?.login, "mira", "a maintainer's review is theirs");

  // A person's command before any automatic review spends it; a reopen starts afresh.
  const spent = applyEvent(idle, review);
  assert.deepEqual(spent.autoReview, { at: T, taken: false, by: "mira" });
  assert.equal(applyEvent(spent, { item: ITEM, at: T, key: "reopened:1", kind: "reopened" } as ItemEvent).autoReview, null);
});

test("the automatic review's post says later pushes are reviewed on request, before its recommendation", () => {
  const task = { id: 3, item: ITEM, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: "abcdef1234" } as unknown as Task;
  const r = { summary: "Looks right.", findings: [], recommendation: { text: "merge after CI passes.", commands: [{ word: "merge", fullReview: false }] } } as unknown as TaskResult;
  const standing = { goal: "review" as const, started: { login: AUTO_RULE, at: T, via: "auto" as const }, approved: null };
  const lines = reviewPost(task, r, { ...standing, autoReview: { mention: "craftbot" } }).trim().split("\n").filter(Boolean);
  assert.match(lines.at(-1)!, /^Recommendation:/, "the recommendation stays last");
  assert.equal(lines.at(-2), "Later pushes are reviewed when someone with permission comments `@craftbot review`.");
  assert.match(lines.at(-3)!, /^Reviewed at/);
  assert.doesNotMatch(reviewPost(task, r, standing).trim(), /Later pushes/, "a review a person asked for has no such line");
});
