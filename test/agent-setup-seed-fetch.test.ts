// An agent workspace's setup (its patch's git apply) waits for the seed's dependency fetch until that fetch's own deadline,
// not only the per-call WAIT_LIMIT: a fetch that runs longer than the call wait limit but ends in time leaves the patch applied,
// and one that runs past its deadline still fails the setup without applying the patch.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { AgentWorkspaceServer, patchState, SETUP_TOOL } from "../src/build/agent-workspaces.ts";
import { createEnv } from "../src/build/envs.ts";
import type { ExecOptions, ExecResult, KPod, KubeApi } from "../src/build/kube-api.ts";
import { WS_POD_PATH } from "../src/build/workspace.ts";
import { WAIT_LIMIT } from "../src/build/workspace-tools.ts";
import { createWorkspace, moveWorkspace } from "../src/build/workspaces.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";
import { SCRATCH } from "./scratch.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "agent-setup-seed-"));
const root = join(dir, "work");
for (const d of ["src", "home", ".ws/calls"]) mkdirSync(join(root, d), { recursive: true });
const db = await connectDb(join(dir, "ws.db"));
after(async () => await db.close());
const helper = new URL("../deploy/container/ws", import.meta.url).pathname;
const local = (p: string) => (p === "/work" || p.startsWith("/work/") ? root + p.slice(5) : p);

/** The workspaces the cluster has a running pod for, each the in-pod helper run locally on the scratch /work. */
const pods: number[] = [];
const api = {
  async listPods(): Promise<KPod[]> {
    return pods.map((id) => ({ metadata: { name: `ws-${id}`, labels: { "craft.build/workspace": String(id) } }, status: { phase: "Running" } } as KPod));
  },
  async exec(_ns: string, _pod: string, _c: string, argv: string[], o: ExecOptions): Promise<ExecResult> {
    assert.equal(argv[0], WS_POD_PATH);
    const p = spawn("sh", [helper, ...argv.slice(1).map(local)], { env: { ...process.env, WS_ROOT: root } });
    const out: Buffer[] = [];
    p.stdout.on("data", (b: Buffer) => out.push(b));
    p.stdin.end(Buffer.isBuffer(o.stdin) ? o.stdin : undefined);
    const code = await new Promise<number | null>((r) => p.on("close", r));
    return { exitCode: code, stdout: Buffer.concat(out), stderr: Buffer.alloc(0), truncated: false };
  },
} as unknown as KubeApi;

before(async () => {
  await createEnv(db, { id: "pods", label: "Pods", kind: "kubernetes", slots: 2, settings: { image: "autocraft:test" } }, "op");
  await db.script("INSERT INTO tracked_repos (name, pipeline) VALUES ('open-app', 1)");
  await putRepos(db, { name: "open-app" });
});

/**
 * A ready workspace whose seed fetch another host runs, with its deadline `deadlineMs` ahead, and a queued setup that adds `file`.
 * Returns the seed row's and the setup row's ids.
 */
async function workspaceWithSetup(deadlineMs: number, file: string): Promise<{ seed: number; setup: number }> {
  const ws = await createWorkspace(db, { repo: "open-app", baseSha: "a".repeat(40), envId: "pods", owner: "agent:maint" });
  pods.push(ws);
  await moveWorkspace(db, ws, ["requested"], "ready", { pod: `ws-${ws}` });
  const now = new Date();
  const seed = Number((await db.get(db.k.insertInto("workspace_calls").values({
    workspace_id: ws, n: null, run_id: null, tool: "seed", args: JSON.stringify({ fetch: "/work/src" }), state: "running",
    created_at: now.toISOString(), started_at: now.toISOString(), deadline_at: new Date(now.getTime() + deadlineMs).toISOString(), held_by: "other-host:1",
  }).returning("id")))!.id);
  const patch = `diff --git a/${file} b/${file}\nnew file mode 100644\n--- /dev/null\n+++ b/${file}\n@@ -0,0 +1 @@\n+hello\n`;
  const setup = Number((await db.get(db.k.insertInto("workspace_calls").values({
    workspace_id: ws, tool: SETUP_TOOL, args: JSON.stringify({ patch }), state: "queued", created_at: now.toISOString(), agent_login: "maint",
  }).returning("id")))!.id);
  return { seed, setup };
}

/** The setup row once it has ended. */
async function settled(setup: number): Promise<{ state: string; result: string | null }> {
  const end = Date.now() + 30_000;
  for (;;) {
    const row = (await db.get(db.k.selectFrom("workspace_calls").select(["state", "result"]).where("id", "=", setup)))!;
    if (row.state === "done" || row.state === "failed" || Date.now() > end) return row;
    await new Promise((r) => setTimeout(r, 20));
  }
}

test("a workspace's patch is applied once a seed fetch that outlasts the call wait limit ends before its own deadline", { timeout: 60_000 }, async () => {
  // The seed's dependency fetch runs, its deadline (SEED_FETCH_LIMIT_MS) far off, as a cold cargo fetch does.
  const { seed, setup } = await workspaceWithSetup(10 * 60_000, "added.txt");
  const was = WAIT_LIMIT.ms;
  WAIT_LIMIT.ms = 500;
  try {
    const server = new AgentWorkspaceServer(db, api, () => {});
    assert.equal(await server.serve(), 1);
    // The fetch runs past the call wait limit, then ends well before its own deadline.
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(existsSync(join(root, "src/added.txt")), false, "git apply waits for the fetch");
    await db.run(db.k.updateTable("workspace_calls").set({ state: "done", result: JSON.stringify({ text: "cargo fetch finished" }), finished_at: new Date().toISOString() }).where("id", "=", seed));
    const row = await settled(setup);
    assert.equal(patchState(row), "applied", `setup row: ${row.state} ${row.result}`);
    assert.ok(existsSync(join(root, "src/added.txt")), "git apply ran after the fetch");
  } finally {
    WAIT_LIMIT.ms = was;
  }
});

test("a workspace's setup fails without applying its patch when the seed fetch runs past its own deadline", { timeout: 60_000 }, async () => {
  const { setup } = await workspaceWithSetup(4000, "late.txt");
  const was = WAIT_LIMIT.ms;
  WAIT_LIMIT.ms = 500;
  try {
    const server = new AgentWorkspaceServer(db, api, () => {});
    assert.equal(await server.serve(), 1);
    const row = await settled(setup);
    const state = patchState(row);
    assert.ok(state.startsWith("failed"), state);
    assert.match(state, /did not finish within/);
    // A setup cannot be called again: the status says to close the workspace, and has no second prefix.
    assert.doesNotMatch(state, /call it again/);
    assert.doesNotMatch(state, /^failed: (?:failed|not run):/);
    assert.match(state, /close the workspace and open a new one/);
    assert.equal(existsSync(join(root, "src/late.txt")), false, "git apply did not race the fetch");
  } finally {
    WAIT_LIMIT.ms = was;
  }
});
