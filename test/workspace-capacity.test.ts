// The workspace pool and the build pass share one view of the cluster's room (src/build/launcher.ts sharedCapacity): a workspace
// that holds a pod takes its request off its node for builds, what the build pass claims is already gone when the workspace pass
// reads the view, and a pod that has a node but is not ready yet (image pull, warm copy) takes room too, so the pool does not
// grow over room that is already spoken for.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { envSettings, createEnv, workspaceSlotsOf } from "../src/build/envs.ts";
import type { CapacityApi, ExecResult, KNode, KPod, KResourceQuota, KubeApi } from "../src/build/kube-api.ts";
import { launcherPass, LauncherState, sharedCapacity } from "../src/build/launcher.ts";
import { createTask } from "../src/build/tasks.ts";
import { WORKSPACE_APP, WS_CONTAINER, workspaceRequest } from "../src/build/workspace-pods.ts";
import { workspacePass, WorkspaceState } from "../src/build/workspace-launch.ts";
import { createWorkspace, getWorkspace } from "../src/build/workspaces.ts";
import { loadEnvs } from "../src/data/build/index.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";
import { SCRATCH } from "./scratch.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "workspace-capacity-"));
process.env.AUTOCRAFT_FIXUP_DIR = join(dir, "fixups");
const db = await connectDb(join(dir, "cap.db"));
await db.script("INSERT INTO tracked_repos (name, pipeline) VALUES ('open-app', 1)");
await putRepos(db, { name: "open-app", visibility: "public" });
after(async () => {
  await db.close();
  rmSync(dir, { recursive: true, force: true });
});

const GI = 1024 ** 3;
const SHA = "b".repeat(40);
const matches = (labels: Record<string, string> | undefined, selector: string) => selector.split(",").every((kv) => labels?.[kv.split("=")[0]!] === kv.split("=")[1]);

class FakeKube implements KubeApi, CapacityApi {
  pods = new Map<string, KPod>();
  pvcs = new Map<string, { metadata: { name: string; labels?: Record<string, string> } }>();
  nodes: KNode[] = [];
  quotas: KResourceQuota[] = [];
  async getNode(name: string) { return this.nodes.find((n) => n.metadata.name === name) ?? null; }
  async listPods(_ns: string, sel: string) { return [...this.pods.values()].filter((p) => matches(p.metadata.labels, sel)); }
  async createPod(_ns: string, pod: object) { const p = structuredClone(pod) as KPod; this.pods.set(p.metadata.name, { ...p, status: { phase: "Pending" } }); }
  async deletePod(_ns: string, name: string) { this.pods.delete(name); }
  async resizePodCpu(_ns: string, name: string): Promise<KPod> { return { metadata: { name } }; }
  async podLog() { return ""; }
  async listPvcs(_ns: string, sel: string) { return [...this.pvcs.values()].filter((v) => matches(v.metadata.labels, sel)); }
  async createPvc(_ns: string, pvc: object) { const v = structuredClone(pvc) as { metadata: { name: string } }; this.pvcs.set(v.metadata.name, v); }
  async deletePvc(_ns: string, name: string) { this.pvcs.delete(name); }
  async canI() { return true; }
  async exec(): Promise<ExecResult> { return { exitCode: 2, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), truncated: false }; }
  async listNodes() { return structuredClone(this.nodes); }
  async listNamespacePods(_ns: string): Promise<KPod[]> { return []; }
  async getQuota() { return structuredClone(this.quotas); }
}

const node = (name: string, cpu: string): KNode => ({ metadata: { name, labels: { "kubernetes.io/arch": "amd64" } }, status: { conditions: [{ type: "Ready", status: "True" }], allocatable: { cpu, memory: "64Gi" } } });

let clock = Date.now();
const kube = new FakeKube();
const deps = { db, api: kube, capacity: kube, defaultImage: null, log: () => {}, now: () => clock };
const SETTINGS = { image: "autocraft:test", toolchainImages: { "rust-stable": "rust-stable:test" }, capacity: "cluster", workspaceSlots: 6, workspaceCpuRequest: "1", workspaceMemoryRequest: "1Gi" } as const;
const stored = async (id: string) => (await loadEnvs(db, { ids: [id] }))[0]!;
const disable = async (id: string) => { await db.run(db.k.updateTable("build_envs").set({ enabled: 0 }).where("id", "=", id)); };

test("a placed workspace and a build claim each take room the workspace pass then sees gone", async () => {
  await createEnv(db, { id: "shared", label: "Shared", kind: "kubernetes", slots: 4, settings: SETTINGS }, "op");
  const s = envSettings(await stored("shared"));
  const probe = workspaceRequest(s);
  kube.nodes = [node("node-a", "8")];
  const lstate = new LauncherState();
  const room = async () => (await sharedCapacity(deps, lstate, s) as { cap: { countFit(r: typeof probe): number } }).cap.countFit(probe);

  await launcherPass(deps, lstate);
  const empty = await room();
  assert.ok(empty > 0);

  // A workspace that holds a pod on node-a: builds see less room there.
  const ws = await createWorkspace(db, { repo: "open-app", baseSha: SHA, envId: "shared", owner: "cli" }, clock);
  await db.run(db.k.updateTable("workspaces").set({ state: "ready", node: "node-a", pod: `ws-${ws}` }).where("id", "=", ws));
  await launcherPass(deps, lstate);
  const placed = await room();
  assert.ok(placed < empty, "a placed workspace's request is off its node");

  // A build the pass claims: the view the workspace pass reads afterwards has it taken off already.
  const task = await createTask(db, { step: "verify", repo: "open-app", headSha: SHA, requires: { os: "linux", toolchains: ["rust-stable"] }, plan: [{ name: "t", cmd: ["true"], network: "none", timeoutSec: 60 }] });
  await launcherPass(deps, lstate);
  assert.equal((await db.get(db.k.selectFrom("build_tasks").select("state").where("id", "=", task)))!.state, "running");
  assert.ok(await room() < placed, "the build's claim is off the view the workspace pass reads");

  await db.run(db.k.updateTable("build_tasks").set({ state: "cancelled" }).where("id", "=", task));
  await db.run(db.k.updateTable("workspaces").set({ state: "ended" }).where("id", "=", ws));
  await disable("shared");
});

/** Starts three workspaces on a node with room for one and passes five times; the ones that waited, and the stored sizes. */
async function startsOverRoom(envId: string, nodeName: string, hold: (id: number) => Promise<void>) {
  await createEnv(db, { id: envId, label: envId, kind: "kubernetes", slots: 4, settings: SETTINGS }, "op");
  kube.nodes = [node(nodeName, "1500m")];
  const lstate = new LauncherState();
  const wstate = new WorkspaceState();
  const cycle = async () => {
    await launcherPass(deps, lstate);
    wstate.capacity = (s) => sharedCapacity(deps, lstate, s);
    await workspacePass(deps, wstate);
    await wstate.idle();
  };
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push(await createWorkspace(db, { repo: "open-app", baseSha: SHA, envId, owner: "cli" }, clock));
  await cycle();
  const first = (await getWorkspace(db, ids[0]!))!;
  assert.equal(first.state, "starting");
  await hold(ids[0]!);
  const size = workspaceSlotsOf(await stored(envId));
  for (let i = 0; i < 5; i++) await cycle();
  const states = await Promise.all(ids.map(async (id) => (await getWorkspace(db, id))!.state));
  const after = workspaceSlotsOf(await stored(envId));
  await db.run(db.k.updateTable("workspaces").set({ state: "ended" }).where("id", "in", ids));
  await disable(envId);
  return { states, size, after };
}

test("a pod pinned to its warm node that is not ready yet keeps its room, so the pool does not grow over passes", async () => {
  const r = await startsOverRoom("pinned", "node-b", async (id) => {
    const warm = { target: "pvc", storageBytes: GI, use: { target: "pvc", node: "node-b", key: "k", commit: "c".repeat(40), bytes: GI, sameLock: true }, why: null };
    await db.run(db.k.updateTable("workspaces").set({ warm: JSON.stringify(warm), volume_fresh: 1 }).where("id", "=", id));
  });
  assert.deepEqual(r.states.slice(1), ["requested", "requested"], "nothing starts on the room the first pod holds");
  assert.equal(r.after, r.size, "the stored size does not grow");
});

test("a pod the scheduler placed but that is not ready yet keeps its room, so the pool does not grow over passes", async () => {
  const r = await startsOverRoom("plain", "node-c", async (id) => {
    kube.pods.get((await getWorkspace(db, id))!.pod!)!.spec!.nodeName = "node-c";
  });
  assert.deepEqual(r.states.slice(1), ["requested", "requested"], "nothing starts on the room the first pod holds");
  assert.equal(r.after, r.size, "the stored size does not grow");
});

test("a workspace pod of another namespace counts at its raised CPU request, not its idle one", async () => {
  await createEnv(db, { id: "builds-ns", label: "Builds", kind: "kubernetes", slots: 4, settings: { ...SETTINGS, namespace: "craft-builds-a" } }, "op");
  await createEnv(db, { id: "ws-ns", label: "Workspaces", kind: "kubernetes", slots: 4, settings: { ...SETTINGS, namespace: "craft-workspaces-a" } }, "op");
  const s = envSettings(await stored("builds-ns"));
  const probe = workspaceRequest(s);
  kube.nodes = [node("node-d", "8")];
  const lstate = new LauncherState();
  const room = async () => (await sharedCapacity(deps, lstate, s) as { cap: { countFit(r: typeof probe): number } }).cap.countFit(probe);

  const ws = await createWorkspace(db, { repo: "open-app", baseSha: SHA, envId: "ws-ns", owner: "cli" }, clock);
  const name = `ws-${ws}`;
  await db.run(db.k.updateTable("workspaces").set({ state: "ready", node: "node-d", pod: name }).where("id", "=", ws));
  const cpuRequest = (cpu: string): KPod => ({
    metadata: { name, labels: { "app.kubernetes.io/name": WORKSPACE_APP } },
    spec: { nodeName: "node-d", containers: [{ name: WS_CONTAINER, resources: { requests: { cpu, memory: "1Gi" } } }] },
    status: { phase: "Running" },
  });

  kube.pods.set(name, cpuRequest("1"));
  await launcherPass(deps, lstate);
  const idle = await room();
  assert.ok(idle > 0);

  // A heavy command raised the pod's CPU request in place: builds and the workspace pool see that room gone.
  kube.pods.set(name, cpuRequest("6"));
  await launcherPass(deps, lstate);
  assert.ok(await room() < idle, "the raised request is off the node");

  kube.pods.delete(name);
  await db.run(db.k.updateTable("workspaces").set({ state: "ended" }).where("id", "=", ws));
  await disable("builds-ns");
  await disable("ws-ns");
});
