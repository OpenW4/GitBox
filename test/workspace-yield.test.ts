// A ready workspace that runs nothing gives its slot up when another workspace waits for one: the launcher parks it (volume
// kept for a quick resume) and starts the waiting one, and the item core's slot count does not count it, so a waiting task is
// claimed. While nothing waits it stays up; one that runs or is about to run something keeps its slot.
import assert from "node:assert/strict";
import { test } from "node:test";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";
import { writeSetting } from "../src/data/control/index.ts";
import { insertRun, insertSession, insertTask, moveTask, updateSession } from "../src/data/task/index.ts";
import { createEnv } from "../src/build/envs.ts";
import type { ExecResult, KPod, KubeApi } from "../src/build/kube-api.ts";
import { workspacePass, WorkspaceState } from "../src/build/workspace-launch.ts";
import { YIELD_IDLE_MS } from "../src/build/workspace-idle.ts";
import { workspaceEnvSelector } from "../src/build/workspace-pods.ts";
import { createWorkspace, getWorkspace, ITEM_SESSION_WORKSPACE_OWNER, moveWorkspace } from "../src/build/workspaces.ts";
import { workspaceSlotFree } from "../src/item/facts.ts";

const matches = (labels: Record<string, string> | undefined, selector: string) => selector.split(",").every((kv) => labels?.[kv.split("=")[0]!] === kv.split("=")[1]);

class FakeKube implements KubeApi {
  pods = new Map<string, KPod>();
  async getNode() { return null; }
  async listPods(_ns: string, sel: string) { return [...this.pods.values()].filter((p) => matches(p.metadata.labels, sel)); }
  async createPod() {}
  async deletePod(_ns: string, name: string) { this.pods.delete(name); }
  async podLog() { return ""; }
  async listPvcs() { return []; }
  async createPvc() {}
  async deletePvc() {}
  async canI() { return true; }
  async resizePodCpu(_ns: string, name: string): Promise<KPod> { return { metadata: { name } }; }
  async exec(): Promise<ExecResult> {
    return { exitCode: 2, stdout: Buffer.from("WS error usage unknown\n"), stderr: Buffer.alloc(0), truncated: false };
  }
}

const T0 = Date.parse("2026-12-01T22:00:00Z");
const iso = (t: number) => new Date(t).toISOString();
const item = { repo: "open-app", number: 7 };

/**
 * One environment with a single workspace slot, held by a ready workspace that got ready at T0 (of an item session's pushing
 * session when `session`). The clock is well past YIELD_IDLE_MS and short of the idle park.
 */
async function setup(o: { session?: boolean } = {}) {
  const db = await connectDb(":memory:");
  await writeSetting(db, "core_v2", "1");
  await db.script("INSERT INTO tracked_repos (name, pipeline) VALUES ('open-app', 1)");
  await putRepos(db, { name: "open-app", visibility: "public" });
  await createEnv(db, { id: "pods", label: "Pods", kind: "kubernetes", slots: 2, settings: { image: "autocraft:test", toolchainImages: { "rust-stable": "rust-stable:test" }, workspaceSlots: 1 } }, "op");
  const session = o.session ? await insertSession(db, { item, form: "push", workspaceId: null, head: null, lastCallId: null, startedAt: iso(T0) }) : null;
  const id = await createWorkspace(db, { repo: "open-app", baseSha: "a".repeat(40), envId: "pods", owner: session ? `${ITEM_SESSION_WORKSPACE_OWNER} ${session.id}` : null }, T0);
  if (session) await updateSession(db, session.id, { workspaceId: String(id), head: "a".repeat(40) });
  const pod = `ws-${id}`;
  assert.ok(await moveWorkspace(db, id, ["requested"], "ready", { pod, pvc: pod, node: "node-a", base_commit: "b".repeat(40), volume_fresh: 0 }, T0));
  const kube = new FakeKube();
  const [k1, k2] = workspaceEnvSelector("pods").split(",").map((kv) => kv.split("="));
  kube.pods.set(pod, {
    metadata: { name: pod, labels: { [k1![0]!]: k1![1]!, [k2![0]!]: k2![1]!, "craft.build/workspace": String(id) } },
    spec: { nodeName: "node-a" },
    status: { phase: "Running", containerStatuses: [{ name: "ws", ready: true, state: { running: { startedAt: iso(T0) } } }] },
  } as KPod);
  const clock = { now: T0 + 4 * YIELD_IDLE_MS };
  let rechecks = 0;
  db.observe((e) => {
    if (e.kind === "query" && /item_state/.test(e.sql) && /wait_kind/.test(e.sql)) rechecks++;
  });
  const state = new WorkspaceState();
  const pass = async () => {
    await workspacePass({ db, api: kube, defaultImage: null, log: () => {}, now: () => clock.now }, state);
    await state.idle();
  };
  const waiter = async () => await createWorkspace(db, { repo: "open-app", baseSha: "c".repeat(40), envId: "pods", owner: null }, clock.now);
  return { db, id, pod, kube, clock, pass, waiter, session, rechecks: () => rechecks };
}

test("an idle ready workspace stays up while nothing waits, and gives its slot to a requested one", async () => {
  const s = await setup();
  await s.pass();
  assert.equal((await getWorkspace(s.db, s.id))!.state, "ready", "nothing waits: the idle workspace stays up");

  const other = await s.waiter();
  const before = s.rechecks();
  await s.pass();
  const w = (await getWorkspace(s.db, s.id))!;
  assert.equal(w.state, "parked", "parked for the waiting workspace");
  assert.equal(w.pvc, s.pod, "its volume stays for a resume");
  assert.ok(!s.kube.pods.has(s.pod), "its pod is deleted");
  assert.ok(s.rechecks() > before, "the item core re-checks the items waiting for a workspace pod");

  await s.pass();
  assert.equal((await getWorkspace(s.db, other))!.state, "starting", "the waiting workspace starts in the freed slot");
  await s.db.close();
});

test("a ready workspace that runs or is about to run something keeps its slot while another waits", async () => {
  const cases: [string, (s: Awaited<ReturnType<typeof setup>>) => Promise<void>, { session?: boolean }?][] = [
    ["its last call is recent", async (s) => {
      await s.db.run(s.db.k.updateTable("workspaces").set({ last_call_at: iso(s.clock.now - YIELD_IDLE_MS / 3) }).where("id", "=", s.id));
    }],
    ["a call runs in it", async (s) => {
      await s.db.run(s.db.k.insertInto("workspace_calls").values({ workspace_id: s.id, n: 1, tool: "shell", state: "running", created_at: iso(s.clock.now), started_at: iso(s.clock.now), deadline_at: iso(s.clock.now + 3_600_000) }));
    }],
    ["its session's item has a running task", async (s) => {
      const task = await insertTask(s.db, { item, kind: "fix", scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: "a".repeat(40) }, iso(s.clock.now));
      assert.ok(await moveTask(s.db, task.id, ["queued"], { state: "running", at: iso(s.clock.now) }));
    }, { session: true }],
  ];
  for (const [why, arrange, o] of cases) {
    const s = await setup(o);
    await arrange(s);
    const other = await s.waiter();
    await s.pass();
    assert.equal((await getWorkspace(s.db, s.id))!.state, "ready", `${why}: it keeps its pod`);
    assert.ok(s.kube.pods.has(s.pod), `${why}: its pod stays`);
    assert.equal((await getWorkspace(s.db, other))!.state, "requested", `${why}: the other one waits`);
    await s.db.close();
  }
});

test("the slot count leaves out an idle ready workspace and counts it once its session's task runs", async () => {
  const s = await setup({ session: true });
  // The session's item has a task waiting for a runner: nothing runs in the workspace yet.
  const task = await insertTask(s.db, { item, kind: "fix", scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: "a".repeat(40) }, iso(s.clock.now));
  const other = { repo: "open-app", number: 8 };
  assert.equal(await workspaceSlotFree(s.db, other, s.clock.now), true, "the idle workspace's slot is free for another item");
  assert.ok(await moveTask(s.db, task.id, ["queued"], { state: "running", at: iso(s.clock.now) }));
  assert.equal(await workspaceSlotFree(s.db, other, s.clock.now), false, "the workspace is about to run its session's task");
  await s.db.close();
});

test("an idle ready workspace's item does not claim through it once its slot went to another claim", async () => {
  const s = await setup({ session: true });
  await insertTask(s.db, { item, kind: "fix", scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: "a".repeat(40) }, iso(s.clock.now));
  assert.equal(await workspaceSlotFree(s.db, item, s.clock.now), true, "no other claim: the item reuses its idle workspace");
  // Another item's task claims the idle workspace's slot: its run has no workspace yet.
  const other = await insertTask(s.db, { item: { repo: "open-app", number: 8 }, kind: "fix", scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: "a".repeat(40) }, iso(s.clock.now));
  assert.ok(await moveTask(s.db, other.id, ["queued"], { state: "running", at: iso(s.clock.now) }));
  await insertRun(s.db, { taskId: other.id, try: 1, runner: { login: "r", helper: null }, callId: null, workspaceId: null, claimedAt: iso(s.clock.now) });
  assert.equal(await workspaceSlotFree(s.db, item, s.clock.now), false, "the idle workspace's slot went to another claim");
  await s.db.close();
});
