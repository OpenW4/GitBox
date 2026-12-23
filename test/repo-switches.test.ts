// A repo's Review, Fix and Merge switches each gate one kind of automatic work: with Fix off the automatic rule's pull request gets
// no push of AutoCraft's own and its review promises no fix; with Merge off the rule takes nothing; with all off a person's merge
// approval still goes through. Fix and Merge never count while Review is off. A switch turned off stops the automatic work already
// under way: a queued automatic merge does not land, and a running automatic fix does not push.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadRepoSwitches, loadTrackedRepos, repoGates, setRepoSwitches } from "../src/data/control/index.ts";
import { ensureItemRow, writeItemRow } from "../src/data/item/index.ts";
import { AUTO_RULE, type ItemKey, type ItemRow } from "../src/item/contract.ts";
import { pausesOf } from "../src/item/facts.ts";
import { autoRuleCandidates } from "../src/item/auto-rule.ts";
import { guardQueuedMerge, guardRepo, guardTaskPush, type Live } from "../src/github/guard.ts";
import { insertTask, moveTask } from "../src/data/task/index.ts";
import { coreOn } from "./helpers/core.ts";
import { inputDeps } from "../src/task/session.ts";
import { reviewEnd } from "../src/task/kinds/review.ts";
import type { SessionInput, Task } from "../src/task/contract.ts";
import { OPERATOR, T0, world } from "./world-db.ts";

const PR: ItemKey = { repo: "app", number: 1 };
const RULE = { login: AUTO_RULE, at: T0, via: "auto" as const };
const PERSON = { login: "mira", at: T0, via: "github" as const };
const FIXES = ["fix", "ci-fix", "conflict", "update", "implement", "plan", "do"] as const;
const live: Live = async () => ({ state: "OPEN", head: "sha1", draft: false, mergeable: "MERGEABLE" });

/** The PR with goal merge, started and approved by `by`: the automatic rule, or a person. */
async function ruleItem(db: Parameters<typeof ensureItemRow>[0], by: ItemRow["approved"] = RULE, patch: Partial<ItemRow> = {}): Promise<ItemRow> {
  const row = await ensureItemRow(db, PR, "pr", T0);
  const taken: ItemRow = { ...row, state: "working", goal: "merge", started: by, approved: by, acceptedHead: "sha1", ...patch };
  await writeItemRow(db, taken, row.version);
  return taken;
}

const premerge: Task = {
  id: 5, item: PR, kind: "review", scope: "pre-merge", pushes: false, instruction: null, trigger: {}, requestedBy: null,
  headAtStart: "sha1", state: "running", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null,
  sessionId: null, createdAt: T0, endedAt: null,
};
const DIFF = "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-a\n+b\n";
const posted = (standing: SessionInput["standing"]): string => {
  const end = reviewEnd(premerge, { outcome: "replied", summary: "One thing to tidy.", findings: [{ title: "Name the constant", detail: "", blocking: false, file: "src/a.ts", line: 1 }] },
    { standing, diff: DIFF, parts: [] } as unknown as SessionInput);
  const reply = end.end === "outcome" ? end.result?.reply : undefined;
  assert.ok(reply, JSON.stringify(end));
  return reply;
};

test("with Review on and Fix off, the rule's pull request gets no push of AutoCraft's own and its review promises no fix", async () => {
  const w = await (await world()).repo();
  await setRepoSwitches(w.db, [{ repo: "app", on: false, switch: "fix" }], OPERATOR);
  const row = await ruleItem(w.db);
  const gates = repoGates((await loadTrackedRepos(w.db, ["app"])).get("app"));
  assert.deepEqual(gates, { review: true, fix: false, merge: true });

  const paused = pausesOf({ row, repo: "app", gates, pipelineOn: true, trips: new Set(), mergeLimit: null });
  for (const k of FIXES) assert.ok(paused[k], `${k} is paused`);
  assert.ok(!paused.review && !paused.merge, "its review and its merge still run");
  assert.ok("refused" in await guardRepo(w.db, "app", "push", "pipeline"), "a push of AutoCraft's own is refused");

  const standing = await inputDeps.standing(w.db, PR);
  assert.equal(standing?.fixesOff, true);
  const off = posted(standing), on = posted({ ...standing!, fixesOff: false });
  assert.match(on, /AutoCraft fixes/, "with Fix on the review says AutoCraft fixes the finding");
  assert.doesNotMatch(off, /AutoCraft fixes/);
  assert.match(off, /suggestions/);

  // A person's item in the same repo is theirs: Fix off leaves it alone.
  await ruleItem(w.db, PERSON);
  assert.equal((await inputDeps.standing(w.db, PR))?.fixesOff, undefined);
});

test("with Merge off the automatic merge rule takes nothing", async () => {
  const w = await (await world()).repo();
  await w.pr(1);
  await ensureItemRow(w.db, PR, "pr", T0);
  assert.deepEqual((await autoRuleCandidates(w.db)).map((c) => c.item.number), [1], "with Merge on the rule takes the pull request");
  await setRepoSwitches(w.db, [{ repo: "app", on: false, switch: "merge" }], OPERATOR);
  assert.deepEqual(await autoRuleCandidates(w.db), []);
});

test("with every switch off a person's merge approval goes through, and Fix and Merge stay off until Review is on", async () => {
  const w = await (await world()).repo();
  await setRepoSwitches(w.db, [{ repo: "app", on: false }], OPERATOR);
  const s = (await loadRepoSwitches(w.db, ["app"])).get("app")!;
  assert.deepEqual([s.switches.review.on, s.switches.fix.on, s.switches.merge.on], [false, false, false], "Review off takes Fix and Merge with it");
  await assert.rejects(setRepoSwitches(w.db, [{ repo: "app", on: true, switch: "merge" }], OPERATOR), (e: Error & { status?: number }) => e.status === 409);

  const gates = repoGates((await loadTrackedRepos(w.db, ["app"])).get("app"));
  const approved = await ruleItem(w.db, PERSON);
  assert.equal(pausesOf({ row: approved, repo: "app", gates, pipelineOn: true, trips: new Set(), mergeLimit: null }).merge, undefined);
  assert.ok(!("refused" in await guardRepo(w.db, "app", "merge", "pipeline", undefined, { members: [{ ok: true }] })), "the person's merge is let through");
  const auto = await ruleItem(w.db);
  assert.ok(pausesOf({ row: auto, repo: "app", gates, pipelineOn: true, trips: new Set(), mergeLimit: null }).merge, "the rule's merge waits");
  assert.ok("refused" in await guardRepo(w.db, "app", "merge", "pipeline", undefined, { members: [{ ok: false }] }));
});

test("a switch turned off stops the automatic work under way: a queued merge does not land, a running fix does not push", async () => {
  const w = await (await world()).repo();
  await coreOn(w.db);
  await ruleItem(w.db, RULE, { mergeQueued: { head: "sha1", at: T0 } });
  assert.ok(!("refused" in await guardQueuedMerge(w.db, PR, "sha1", live)), "with Merge on the queued merge lands");
  await setRepoSwitches(w.db, [{ repo: "app", on: false, switch: "merge" }], OPERATOR);
  const merge = await guardQueuedMerge(w.db, PR, "sha1", live);
  assert.ok("refused" in merge && /merges are off/.test(merge.refused), JSON.stringify(merge));

  const fix = await insertTask(w.db, { item: PR, kind: "fix", scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: "sha1" }, T0);
  await moveTask(w.db, fix.id, ["queued"], { state: "running", at: T0 });
  assert.ok(!("refused" in await guardTaskPush(w.db, PR, fix.id, "sha1", live)), "with Fix on the fix pushes");
  await setRepoSwitches(w.db, [{ repo: "app", on: false, switch: "fix" }], OPERATOR);
  const push = await guardTaskPush(w.db, PR, fix.id, "sha1", live);
  assert.ok("refused" in push && /fixes are off/.test(push.refused), JSON.stringify(push));
});
