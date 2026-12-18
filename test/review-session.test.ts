// The default full review is one call: an Opus session with the full review's prompt that starts its own reviewers. Its plan makes
// no call of its own, places the item and each area's diff for the reviewers, and its turn carries the reviewer subagents; the
// workspace bundle of that turn gives the harness the Agent tool, the definitions and background tasks off, and the reviewers
// only the session's read-only tools and a turn limit. A restart rebuilds the same session and keeps the earlier turns' cost.
import assert from "node:assert/strict";
import { test } from "node:test";
import { insertTask } from "../src/data/task/index.ts";
import type { KindModule, PassContext, ReviewPasses, SessionInput } from "../src/task/contract.ts";
import type { TurnAs } from "../src/task/session.ts";
import { reviewPasses } from "../src/task/review/variant.ts";
import { ITEM_PATH } from "../src/task/review/reviewers.ts";
import { workspaceCallBundle } from "../src/build/workspace-call.ts";
import { REVIEW_TOOLS } from "../src/build/workspace-tool-specs.ts";
import { testDatabase } from "./test-db.ts";

const hunk = (path: string, n: number): string => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,0 +1,${n} @@\n${"+let x = 1;\n".repeat(n)}`;
const base: KindModule = {
  kind: "review", seed: () => ({ at: "head", ref: null }), prompt: () => "review", scopeSentence: () => null,
  end: (_t, r) => ({ end: "outcome", outcome: r.outcome, result: { summary: r.summary } }) as never,
};

test("a large full review plans one session call with its reviewers, and the call gives them only the read-only tools", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  try {
    const task = await insertTask(db, { item: { repo: "demo", number: 9 }, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: "1".repeat(40) }, "2026-01-01T00:00:00Z");
    const diff = hunk("crates/a/src/lib.rs", 1400) + hunk("crates/b/src/lib.rs", 1400) + hunk("crates/c/src/lib.rs", 900);
    const input: SessionInput = { task, item: { title: "Split the renderer", body: "Moves the renderer into crates.", comments: [] }, diff, ciLogs: [], instruction: "", parts: [], ownerStatements: [], earlier: null, context: null };
    const placed: string[] = [];
    let turns = 0, saved: unknown = null;
    const c: PassContext = {
      task, input, saved: null, save: async (x) => { saved = structuredClone(x); }, place: async (fs) => { placed.push(...fs.map((f) => f.path)); },
      treeChanged: () => false, stalled: async () => null, withdraw: async () => {},
      turn: async () => { turns++; throw new Error("the session's plan makes no call of its own"); },
    };
    const plan = await reviewPasses(db, c, base);
    assert.ok(plan && "prompt" in plan && plan.as, "the review runs as one turn loop with its own prompt and model");
    assert.equal(turns, 0, "no pass runs before the session");
    const as: TurnAs = plan.as;
    assert.equal(as.promptId, "task.review.full");
    assert.equal(as.model, "opus");
    const agents = as.agents ?? {};
    assert.deepEqual(new Set(Object.values(agents).map((a) => a.model)), new Set(["sonnet", "haiku"]), "reviewers on Sonnet and Haiku");
    assert.ok(placed.includes(ITEM_PATH) && placed.filter((p) => p.endsWith(".diff")).length > 1, "the item and each area's diff are placed for the reviewers");
    for (const p of placed.filter((x) => x.endsWith(".diff"))) assert.ok(plan.prompt.includes(p), `the session is told where area diff ${p} is`);

    // A restart rebuilds the session from what it saved, and the review's record keeps the cost of the turns before it.
    await plan.onTurn!({ callId: "1", report: null, cost: 0.5 }, 1000);
    const again = await reviewPasses(db, { ...c, saved }, base);
    assert.ok(again && "prompt" in again && again.as?.agents, "the restarted review is the same session");
    await again.onTurn!({ callId: "2", report: null, cost: 0.25 }, 1000);
    const end = again.finish!({ end: "outcome", outcome: "replied", result: { summary: "s" } } as never);
    const record = (end as { result: { passes: ReviewPasses } }).result.passes;
    assert.equal(record.calls.length, 2, "both turns are on the record");
    assert.equal(record.totals.reduce((n, x) => n + x.cost, 0), 0.75, "with the cost of each");

    const { bundle } = workspaceCallBundle({
      workspaceId: 1, promptId: as.promptId, promptVersion: "1", model: as.model, tier: "top", effort: "high", stdin: plan.prompt, system: "SYSTEM", timeoutSeconds: 600,
      maxTurns: as.maxTurns ?? 200, items: [{ repo: "demo", number: 9 }], servers: ["items"], tools: REVIEW_TOOLS, agents,
    });
    const args = bundle.hints.claude!.args;
    const after = (flag: string): string | undefined => args[args.indexOf(flag) + 1];
    assert.equal(after("--tools"), "Agent", "the Agent tool is the only built-in tool");
    assert.ok(after("--allowedTools")!.split(",").includes("Agent"));
    assert.ok(args.includes("--agents") && after("--settings")!.includes("CLAUDE_CODE_DISABLE_BACKGROUND_TASKS"), "subagents run in the foreground");
    const defs = JSON.parse(bundle.hints.claude!.agents!) as Record<string, { prompt: string; tools: string[]; maxTurns?: number }>;
    assert.deepEqual(Object.keys(defs).sort(), Object.keys(agents).sort());
    for (const d of Object.values(defs)) {
      const work = d.tools.filter((x) => x.startsWith("mcp__work__")).map((x) => x.slice("mcp__work__".length));
      assert.deepEqual(new Set(work), new Set(REVIEW_TOOLS), "a reviewer gets the review's workspace tools and no others");
      assert.ok(d.prompt.startsWith("SYSTEM"), "a reviewer runs under the session's system prompt");
      assert.ok(d.maxTurns !== undefined && d.maxTurns > 0, "a reviewer has a turn limit of its own");
    }
  } finally {
    await t.close();
  }
});
