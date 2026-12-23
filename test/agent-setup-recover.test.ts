// autocraft#2132: a runner restart while the setup waits (claimed, running, before its exec began) must not fail the setup.
// The restarted runner applies the whole patch, also one longer than a stored call's cut args; a setup whose apply had started,
// or whose stored patch an older runner's claim cut short, is still failed without running anything.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { AgentWorkspaceServer, SETUP_TOOL } from "../src/build/agent-workspaces.ts";
import { createEnv } from "../src/build/envs.ts";
import { handleMcp, type McpEnv } from "../src/dash/mcp/index.ts";
import { OPERATOR, world, type World } from "./world-db.ts";

const MAIN = "a".repeat(40);
let current: World | null = null;
afterEach(() => current?.close());

let id = 0;
const env = (w: World): McpEnv => ({
  db: w.db, baseUrl: null, credential: "connector", canAnswer: true, mayUseWorkspaces: true, expensive: () => 0, commandItems: () => 0,
  user: async () => ({ login: "maint", role: "maintainer", canWrite: async () => true, canRead: async () => true }),
});
async function call(e: McpEnv, name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const r = await handleMcp(e, { jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } }) as { result: { isError?: boolean; content: { text: string }[] } };
  return { text: r.result.content[0]!.text, isError: r.result.isError === true };
}

/** A workspace opened with `patch`; returns the world, the caller's MCP env and the workspace id. */
async function opened(patch: string): Promise<{ w: World; maint: McpEnv; ws: number }> {
  const w = current = await (await world()).repo();
  const at = "2026-01-02T00:00:00Z";
  await w.db.run(w.db.k.insertInto("main_ci").values({ repo: "app", head_sha: MAIN, branch: "main", state: "green", failing: "[]", checks: "[]", committed_at: at, first_seen_at: at, state_changed_at: at, updated_at: at }));
  await createEnv(w.db, { id: "pods", label: "Pods", kind: "kubernetes", slots: 2 }, OPERATOR);
  const maint = env(w);
  const ws = JSON.parse((await call(maint, "workspace_open", { repo: "app", patch, format: "json" })).text).id as number;
  return { w, maint, ws };
}

/** A runner's server whose session records each command and its stdin and settles the row as applied. */
function server(w: World, ran: { command: string; stdin: string; rowArgs?: string }[]): AgentWorkspaceServer {
  return new AgentWorkspaceServer(w.db, null, () => {}, () => ({
    whenReady: async () => {},
    call: async (_tool: string, args: unknown, row: number, o?: { rowArgs?: string }) => {
      const { command, stdin } = args as { command: string; stdin: string };
      ran.push({ command, stdin, ...(o?.rowArgs !== undefined && { rowArgs: o.rowArgs }) });
      const res = { text: "exited 0 after 0.1 s\nok" };
      // The real session writes the row's final state itself, with the args the runner gives it.
      await w.db.run(w.db.k.updateTable("workspace_calls").set({ state: "done", result: JSON.stringify(res), finished_at: new Date().toISOString(), ...(o?.rowArgs !== undefined && { args: o.rowArgs }) }).where("id", "=", row));
      return res;
    },
  }));
}

async function idle(s: AgentWorkspaceServer): Promise<void> {
  for (let end = Date.now() + 10_000; s.running && Date.now() < end;) await new Promise((r) => setTimeout(r, 5));
}

const status = async (maint: McpEnv, ws: number): Promise<{ patch: string }> => JSON.parse((await call(maint, "workspace_status", { workspace: ws, format: "json" })).text);
const setupRow = async (w: World, ws: number) => (await w.db.get(w.db.k.selectFrom("workspace_calls").select(["id", "state", "args", "result"]).where("workspace_id", "=", ws).where("tool", "=", SETUP_TOOL)))!;

test("a setup the runner claimed but whose git apply never started runs after a restart", async () => {
  const { w, maint, ws } = await opened("diff --git a/x b/x\n");
  // The first runner's serve claimed the setup (markCalls: running, started_at) and its session waits for the workspace and the
  // seed's fetch: no call number, no deadline, nothing ran in the pod. Then the runner restarts.
  await w.db.run(w.db.k.updateTable("workspace_calls").set({ state: "running", started_at: new Date().toISOString() }).where("workspace_id", "=", ws).where("tool", "=", SETUP_TOOL));
  const ran: { command: string; stdin: string }[] = [];
  const s = server(w, ran);
  await s.recover();
  await idle(s);
  assert.deepEqual(ran.map((r) => r.command), ["git apply --whitespace=nowarn -"], "the new runner applies the patch");
  assert.equal((await status(maint, ws)).patch, "applied");
});

test("a long patch a restarted runner applies is the whole patch, and the ended row keeps a cut copy", async () => {
  const lines = Array.from({ length: 400 }, (_, i) => `+line ${i} of a file longer than a stored call's arguments`);
  const patch = `diff --git a/big.txt b/big.txt\nnew file mode 100644\n--- /dev/null\n+++ b/big.txt\n@@ -0,0 +1,${lines.length} @@\n${lines.join("\n")}\n`;
  const { w, maint, ws } = await opened(patch);
  // The first runner claims the setup through its serve; its session waits and never gets to the exec.
  const first = new AgentWorkspaceServer(w.db, null, () => {}, () => ({ whenReady: async () => {}, call: () => new Promise<never>(() => {}) }));
  assert.equal(await first.serve(), 1);
  assert.equal((await setupRow(w, ws)).state, "running");
  const ran: { command: string; stdin: string; rowArgs?: string }[] = [];
  const s = server(w, ran);
  await s.recover();
  await idle(s);
  assert.equal(ran.length, 1);
  assert.equal(ran[0]!.stdin, patch, "the restarted runner applies the whole patch");
  assert.equal((await status(maint, ws)).patch, "applied");
  const stored = JSON.parse((await setupRow(w, ws)).args).patch as string;
  assert.ok(stored.length < patch.length, "the ended setup keeps only a cut copy of its patch");
  assert.ok(ran[0]!.rowArgs !== undefined && (JSON.parse(ran[0]!.rowArgs).patch as string).length < patch.length, "the session writes the cut args with its settle");
});

test("a setup whose git apply had started is still failed after a restart, and nothing runs", async () => {
  const patch = `diff --git a/x b/x\n${"+".padEnd(5000, "y")}\n`;
  const { w, ws } = await opened(patch);
  await w.db.run(w.db.k.updateTable("workspace_calls").set({ state: "running", n: 1, started_at: new Date().toISOString() }).where("workspace_id", "=", ws).where("tool", "=", SETUP_TOOL));
  assert.equal((JSON.parse((await setupRow(w, ws)).args).patch as string).length, patch.length, "the running row holds the whole patch");
  const ran: { command: string; stdin: string }[] = [];
  const s = server(w, ran);
  await s.recover();
  await idle(s);
  assert.deepEqual(ran, []);
  const row = await setupRow(w, ws);
  assert.equal(row.state, "failed");
  assert.match(row.result ?? "", /outcome is unknown/);
  assert.ok((JSON.parse(row.args).patch as string).length < patch.length, "the failed row's stored patch is cut");
});

test("a waiting setup whose stored patch an older runner's claim cut short is failed after a restart, and nothing runs", async () => {
  const { w, maint, ws } = await opened("diff --git a/x b/x\n");
  // An older runner's claim cut every string of the args to 2,000 characters and an ellipsis, so the patch lost its final newline.
  const cut = JSON.stringify({ patch: `${"diff --git a/x b/x\n+".padEnd(2000, "y")}…` });
  await w.db.run(w.db.k.updateTable("workspace_calls").set({ state: "running", args: cut, started_at: new Date().toISOString() }).where("workspace_id", "=", ws).where("tool", "=", SETUP_TOOL));
  const ran: { command: string; stdin: string }[] = [];
  const s = server(w, ran);
  await s.recover();
  await idle(s);
  assert.deepEqual(ran, [], "a cut patch is never applied");
  const { patch } = await status(maint, ws);
  assert.ok(patch.startsWith("failed:"), patch);
  assert.match(patch, /close the workspace and open a new one/);
});
