// The build pods part of the idle-while-waiting reading (src/sched/idle-read.ts): tasks queued behind a head of the build queue
// that did not fit are kept by the launcher's fit rule, not counted idle; without such a head the claim's choice still counts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createEnv } from "../src/build/envs.ts";
import { WORKSPACE_SERVER } from "../src/build/workspace-tools.ts";
import { reportKubeEnv } from "../src/data/build/index.ts";
import { createToken } from "../src/dash/mcp/tokens.ts";
import { enqueueCall } from "../src/remote/calls.ts";
import { parseStatus, storeStatus } from "../src/remote/helpers.ts";
import { readIdle } from "../src/sched/idle-read.ts";
import { connectDb, type Db } from "./helpers/raw-db.ts";

const CAPS = { os: "linux", arch: "x86_64", cpus: 8, memGb: 32, diskGb: 200, display: false, gpu: false, toolchains: ["rust-stable", "node-24"] };
const SHA = "a".repeat(40);

/** An enabled kubernetes environment of 4 operator slots, online, with two smoke tests queued 3 minutes ago. */
async function seed(nowMs: number, r: { slots?: number; health: { state: string; text: string } | null }): Promise<Db> {
  const db = await connectDb(":memory:");
  await createEnv(db, { id: "pods", label: "pods", kind: "kubernetes", slots: 4 }, "op");
  await reportKubeEnv(db, { id: "pods", caps: CAPS, ...(r.slots !== undefined && { slots: r.slots }), health: r.health, reachable: true, at: new Date(nowMs).toISOString() });
  const queuedAt = new Date(nowMs - 3 * 60_000).toISOString();
  await db.run(db.k.insertInto("build_tasks").values([1, 2].map(() => ({ step: "smoke-test", repo: "app", head_sha: SHA, requires: "{}", priority: 0, plan: "[]", state: "queued", queued_at: queuedAt }))));
  return db;
}

test("behind a head of the build queue that did not fit, the free default-size pods count but the tasks after the head are kept, not idle", async () => {
  const nowMs = Date.now();
  const health = { state: "warn", text: "the head does not fit", headWait: { cpuM: 16_000, memBytes: 64 * 2 ** 30, fits: 2 } };
  const db = await seed(nowMs, { slots: 0, health });
  try {
    const r = await readIdle(db, { nowMs, prev: null });
    assert.equal(r.errors?.build, undefined);
    const idle = r.idle.build!;
    assert.ok(idle.free > 0, "the default-size pods that would fit are free units");
    assert.equal(idle.waiting, 0, "no task behind the head is idle-while-waiting");
    const kept = r.kept?.build;
    assert.ok(kept, "the task behind the head is kept by a rule");
    assert.equal(kept.waiting, 1, "the head itself is not counted");
    assert.ok(kept.oldestMs! > 60_000);
  } finally { await db.close(); }
});

test("without a head that did not fit, tasks the claim would take on free slots are still idle-while-waiting", async () => {
  const nowMs = Date.now();
  const db = await seed(nowMs, { health: null });
  try {
    const r = await readIdle(db, { nowMs, prev: null });
    assert.equal(r.errors?.build, undefined);
    const idle = r.idle.build!;
    assert.ok(idle.free > 0);
    assert.equal(idle.waiting, 2);
    assert.equal(r.kept?.build, undefined);
  } finally { await db.close(); }
});

test("a call bound to a person's own lane that uses workspace tools is not idle-while-waiting on a free runner of theirs that does not run the claude harness", async () => {
  const nowMs = Date.now(), queuedAt = nowMs - 5 * 60_000;
  const db = await connectDb(":memory:");
  try {
    await db.run(db.k.insertInto("access").values({ login: "dave", role: "maintainer" }));
    await db.run(db.k.insertInto("repo_permissions").values({ login: "dave", repo: "photocraft", permission: "write", checked_at: new Date(nowMs).toISOString() }));
    const codex = (await createToken(db, "dave", "codex", { kind: "runner" })).row.id;
    await storeStatus(db, codex, "dave", parseStatus({ slots: 2, busy: 0, readiness: "ready", harness: "codex", models: { top: "gpt-6-astra" }, reserve: { fiveHour: 0, weekly: 0 } }), nowMs);
    await db.run(db.k.updateTable("remote_helpers").set({ idle_claim_at: nowMs }).where("token_id", "=", codex));
    // An own-lane session turn (src/task/session.ts turnCallRequest): bound to dave, not to one of their slots.
    const call = async (workspace: boolean): Promise<number> => await enqueueCall(db, { promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", askedModel: "opus", items: [{ repo: "photocraft", number: workspace ? 7 : 8 }], level: 0, maxAttempts: 1, forLogin: "dave", boundSlot: false, ...(workspace && { workspaceId: 1 }),
      bundle: { promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", timeoutSeconds: 60, maxTurns: null, stdin: "x", system: null, mounts: [], mcpServers: workspace ? [WORKSPACE_SERVER] : [], keepSession: workspace, hints: {} } }, queuedAt);
    const ids = [await call(true), await call(false)];
    await db.run(db.k.updateTable("remote_calls").set({ seen_at: nowMs }).where("id", "in", ids));
    const r = await readIdle(db, { nowMs, prev: null });
    assert.equal(r.errors?.inference, undefined);
    assert.equal(r.idle.inference?.waiting, 1, "only the call without workspace tools waits on the codex runner's free slot");
    assert.equal(r.kept?.inference?.waiting, 1, "the workspace call is kept by the runners' rules");
  } finally { await db.close(); }
});
