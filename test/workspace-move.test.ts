// Which session build commands may run on another node (workspace-move.ts movableWhy): only those whose result is their
// output and exit status, read through the shell's quoting; which warm versions such a command may move to; and that a move
// that falls through after the on-node pod was deleted makes that pod again, so the command waits instead of failing.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { createEnv, envSettings } from "../src/build/envs.ts";
import { KubeError, type ExecOptions, type ExecResult, type KPod, type KubeApi } from "../src/build/kube-api.ts";
import { awaitBuildStart, onNodeBuildPod, startBuildPod, stopBuildCall } from "../src/build/workspace-build.ts";
import { haltMove, movableWhy, moveTiming, moveWait, moveWarmUse, watchBuild } from "../src/build/workspace-move.ts";
import { buildCallOf, buildPodName, MOVED_LABEL } from "../src/build/workspace-pods.ts";
import { createWorkspace, getWorkspace, moveWorkspace } from "../src/build/workspaces.ts";
import type { WarmNode } from "../src/build/warm-status.ts";
import { loadEnvs } from "../src/data/build/index.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";
import { SCRATCH } from "./scratch.ts";

test("commands that only read the tree move; anything that may write into it, or reads unclearly, waits", () => {
  const moves = [
    "timeout 590 cargo test -p x 2>&1 | tail -30",
    "cargo test 2>&1; echo exit=$?",
    "cargo check 2>&1|grep -E 'error|warning'",
    'grep -E "a|b" Cargo.toml && cargo check',
    "grep -nE '^(<<<<<<<|>>>>>>>)' src/lib.rs || cargo clippy --workspace -- -D warnings",
    "cargo fmt --check && cargo clippy",
    "cargo fmt --all -- --check",
    "env RUST_LOG=debug timeout -k 10 5m nice -n 5 cargo nextest run",
    "time cargo test >/dev/null 2>&1",
    "cd crates/a && RUST_BACKTRACE=1 cargo test -- --nocapture",
    "cat Cargo.toml; ls crates; cargo check 2>/dev/null; sed -n '1,40p' src/lib.rs | sort | uniq -c",
    "command cargo test",
    "cargo test 2>&1; echo exit=$? ${PIPESTATUS[0]}",
    "RUSTFLAGS='-D warnings' cargo check | sort -k2,2n -t: | uniq -c",
  ];
  for (const c of moves) assert.equal(movableWhy(c), null, c);
  const waits: [string, RegExp][] = [
    ["cargo test > /work/out.log", /redirects/],
    ["cargo test 2>err.txt", /redirects/],
    ["sed -i 's/a/b/' src/lib.rs && cargo test", /sed -i/],
    ["sed 's/a/b/w out' src/lib.rs; cargo test", /sed script/],
    ["cargo fmt && cargo test", /without --check/],
    ["cargo check $(echo --workspace)", /nested command/],
    ['cargo check "$(cat flags)"', /nested command/],
    ["grep 'unbalanced && cargo test", /quoting/],
    ["cargo test & sleep 1", /background/],
    ["INSTA_UPDATE=always cargo test", /INSTA_UPDATE/],
    ["env INSTA_UPDATE=always cargo test", /INSTA_UPDATE/],
    ["timeout --weird 5 cargo test", /timeout/],
    ["cargo test | sort -o out.txt", /sort -o/],
    ["git log -3 && cargo check", /may write into the tree/],
    ["cargo test | tee log.txt", /may write into the tree/],
    ["(cd a && cargo test)", /quoting/],
    ["cargo build", /not a check/],
    ["grep -r foo src", /no cargo/],
    ["cargo test | sort --out=x", /sort --out=x is not understood/],
    ["cargo test | sort --compress-program=sh", /not understood/],
    ["cargo check {--target-dir=src/t,-q}", /expands/],
    ["cargo check $X", /expands/],
    ["X=--target-dir=src/t; cargo check", /X may change/],
    ["cargo test -- {--bless,}", /expands/],
    ["sed -n $p src/lib.rs; cargo test", /expands/],
    ["timeout -s $S 5 cargo test", /expands/],
    ["cargo test | uniq -- in -out", /output file/],
    ["PATH=/tmp/x:$PATH cargo test", /PATH may change/],
    ["RUSTC_WRAPPER=sccache cargo check", /RUSTC_WRAPPER/],
    ["RUSTFLAGS='--emit=asm' cargo check", /RUSTFLAGS/],
    ["cargo check --config 'build.target-dir=\"t\"'", /--config/],
  ];
  for (const [c, why] of waits) assert.match(movableWhy(c) ?? "moves", why, c);
});

test("a warm version from another Cargo.lock still serves a moved command, after one from the tree's own lock", () => {
  const lock = "a".repeat(64);
  const node = (cargoLock: string | null): WarmNode => ({
    node: "node-b", fsUsedPct: 10, commit: "b".repeat(40), stored: 0, bytes: 1e9, image: "toolchain:test", envHash: "env", synced: 0, cargoLock,
  });
  const inputs = { target: "pvc" as const, key: "app", image: "toolchain:test", envHash: "env", checkout: "/home/runner/_work/app/app", memoryLimitBytes: 0, memoryRoomBytes: null, nodeMaxBytes: null };
  assert.equal(moveWarmUse(node(lock), lock, inputs).use?.sameLock, true);
  assert.equal(moveWarmUse(node("c".repeat(64)), lock, inputs).use?.sameLock, false);
  assert.equal(moveWarmUse(node(null), lock, inputs).use?.sameLock, false);
  assert.match(moveWarmUse(node(lock), lock, { ...inputs, envHash: "other" }).why ?? "", /another CI env/);
});

// ---- a move that falls through after the on-node pod was deleted -----------------------------------------------------

mkdirSync(SCRATCH, { recursive: true });
const db = await connectDb(join(mkdtempSync(join(SCRATCH, "workspace-move-")), "ws.db"));
after(async () => await db.close());
await createEnv(db, { id: "pods", label: "Pods", kind: "kubernetes", slots: 2, settings: { image: "autocraft:test", toolchainImages: { "rust-stable": "toolchain:test" } } }, "op");
await db.script("INSERT INTO tracked_repos (name, pipeline) VALUES ('open-app', 1)");
await putRepos(db, { name: "open-app" });
const ws = await createWorkspace(db, { repo: "open-app", baseSha: "a".repeat(40), envId: "pods", owner: "test" });
await moveWorkspace(db, ws, ["requested"], "ready", { pod: "ws-1", pvc: "ws-1", node: "node-a" });
const s = envSettings((await loadEnvs(db, { ids: ["pods"] }))[0]!);

const unschedulable = (): KPod["status"] => ({ phase: "Pending", conditions: [{ type: "PodScheduled", status: "False", reason: "Unschedulable", message: "0/3 nodes are available: 1 Insufficient cpu." }] });
const answer = (stdout: string, exitCode = 0, stderr = ""): ExecResult => ({ exitCode, stdout: Buffer.from(stdout), stderr: Buffer.from(stderr), truncated: false });

/**
 * The cluster as the mover sees it: the workspace pod ws-1, call pods that stay Pending where they are made, a deleted pod that
 * terminates for a moment (a create of its name meanwhile conflicts), and execs answered by script name: the call has not
 * started in the workspace, the moved pod's warm copy is done and it has no tree, and every unpack there fails.
 */
class MoveKube implements Partial<KubeApi> {
  pods = new Map<string, KPod>();
  /** Unpacks tried in a moved pod. */
  receives = 0;
  /** The moved pod ends after this many failed unpacks (0: it stays). */
  endAfter = 0;
  /** Creates refused because a pod of that name still terminated. */
  conflicts = 0;
  /** Called with the pod a refused create met. */
  onConflict: ((existing: KPod) => void) | null = null;
  /** The namespace's quota refuses every create. */
  quotaUsedUp = false;
  /** Calls marked killed in the workspace. */
  markedKilled: string[] = [];
  async getNode(): Promise<null> {
    return null;
  }
  async listPods(_ns: string, selector: string): Promise<KPod[]> {
    if (!selector.includes("workspace-build")) return [{ metadata: { name: "ws-1", labels: { "craft.build/workspace": String(ws) } }, status: { phase: "Running" } }];
    const call = /build-call=(\d+)/.exec(selector)?.[1];
    return [...this.pods.values()].filter((p) => !call || p.metadata.labels?.["craft.build/build-call"] === call);
  }
  async createPod(_ns: string, pod: object): Promise<void> {
    const p = pod as { metadata: { name: string; labels: Record<string, string> }; spec: KPod["spec"] };
    const old = this.pods.get(p.metadata.name);
    if (old) {
      this.conflicts++;
      this.onConflict?.(old);
      // A pod that was deleted is gone once a create of its name has found it still there.
      if (old.metadata.deletionTimestamp) this.pods.delete(p.metadata.name);
      throw new KubeError(409, `pods "${p.metadata.name}" already exists`);
    }
    if (this.quotaUsedUp) throw new KubeError(403, `pods "${p.metadata.name}" is forbidden: exceeded quota: builds`);
    this.pods.set(p.metadata.name, { metadata: { name: p.metadata.name, labels: p.metadata.labels }, spec: p.spec, status: unschedulable() });
  }
  async deletePod(_ns: string, name: string): Promise<void> {
    const p = this.pods.get(name);
    if (!p || p.metadata.deletionTimestamp) return;
    p.metadata.deletionTimestamp = new Date().toISOString();
    // A moved pod is gone at once; an on-node pod terminates until a create of its name has met it (createPod).
    if (p.metadata.labels?.[MOVED_LABEL]) this.pods.delete(name);
  }
  async exec(_ns: string, pod: string, _container: string, argv: string[], _o: ExecOptions): Promise<ExecResult> {
    const script = argv[0] === "sh" ? argv[3] : argv[1];
    if (script === "mark-killed") this.markedKilled.push(argv[2]!);
    if (pod === "ws-1") return script === "started" ? answer("no\n") : answer("");
    if (script === "has") return answer("no\n");
    if (script === "mark") return answer(JSON.stringify({ state: "done" }));
    if (script === "receive") {
      const p = this.pods.get(pod);
      this.receives++;
      if (p && this.endAfter > 0 && this.receives >= this.endAfter) p.status = { phase: "Failed", reason: "Error" };
      return answer("", 1, "tar: Unexpected EOF in archive");
    }
    return answer("");
  }
}

/** Call `n`'s on-node pod as startBuildPod makes it, waiting for room, and its moved pod running on node-b. */
async function seedMove(kube: MoveKube, n: number) {
  const w = (await getWorkspace(db, ws))!;
  const original = await onNodeBuildPod(db, w, s, { n, limitSec: 600, cwd: "/work/src", command: "sh ./ci.sh", stdinFile: `/work/.ws/tmp/build-${n}.in` });
  assert.ok(typeof original !== "string", String(original));
  assert.equal(original.name, buildPodName("ws-1", n));
  const spec = original.spec.spec as KPod["spec"];
  kube.pods.set(original.name, { metadata: { name: original.name, labels: original.spec.metadata.labels }, spec, status: unschedulable() });
  const moved = `${original.name}-mtest`;
  kube.pods.set(moved, {
    metadata: { name: moved, labels: { ...original.spec.metadata.labels, [MOVED_LABEL]: "node-b" } }, spec: { ...spec, nodeName: "node-b" },
    status: { phase: "Running", startTime: new Date().toISOString(), conditions: [{ type: "PodScheduled", status: "True" }] },
  });
  return { name: original.name, moved, call: buildCallOf(original.spec) };
}

/** Polls until `ok` holds, at most `ms`. */
async function until(ok: () => boolean, ms = 10_000): Promise<void> {
  for (const end = Date.now() + ms; !ok() && Date.now() < end;) await new Promise((r) => setTimeout(r, 25));
}

const remade = (kube: MoveKube, name: string): KPod | undefined => {
  const p = kube.pods.get(name);
  return p && !p.metadata.deletionTimestamp && !p.metadata.labels?.[MOVED_LABEL] ? p : undefined;
};

test("after three failed tree copies the on-node pod is made again for the same call and the moved pod is deleted, so the command waits", async () => {
  Object.assign(moveTiming, { unschedulableMs: 60_000, pollMs: 50, relayMs: 50, planEveryMs: 60_000 });
  const kube = new MoveKube();
  const io = { db, api: kube as unknown as KubeApi, workspaceId: ws };
  const { name, moved, call } = await seedMove(kube, 1);
  watchBuild(io, 1);
  try {
    await until(() => !kube.pods.has(moved) && !!remade(kube, name));
    const again = remade(kube, name);
    assert.ok(again, "the on-node pod exists again");
    assert.deepEqual(buildCallOf(again), call, "for the same call, its stdin file included");
    assert.equal(again.status?.phase, "Pending", "waiting for the workspace's node");
    assert.ok(!kube.pods.has(moved), "the moved pod is gone");
    assert.ok(kube.conflicts > 0, "the create waited for the deleted pod to go");
  } finally {
    await haltMove(io, 1);
  }
});

test("a moved pod that ends after the on-node pod was deleted makes the on-node pod again, so the command waits", async () => {
  const kube = new MoveKube();
  kube.endAfter = 1;
  const io = { db, api: kube as unknown as KubeApi, workspaceId: ws };
  const { name, moved, call } = await seedMove(kube, 2);
  // The first create of the on-node pod's name meets the deleted pod, while the moved pod has ended and the mover is not done:
  // a session that looks then must see a wait, not the ended pod as the command's start.
  let waitThen: string | null | undefined;
  kube.onConflict = () => {
    const p = kube.pods.get(moved);
    if (p && waitThen === undefined) waitThen = moveWait(io, 2, p);
  };
  watchBuild(io, 2);
  try {
    await until(() => !kube.pods.has(moved) && !!remade(kube, name));
    assert.equal(typeof waitThen, "string", "the ended moved pod is a wait while the on-node pod is made again");
    assert.equal(kube.receives, 1, "one copy was tried before the pod ended");
    const again = remade(kube, name);
    assert.ok(again, "the on-node pod exists again");
    assert.deepEqual(buildCallOf(again), call);
    assert.ok(!kube.pods.has(moved), "the ended moved pod is gone");
  } finally {
    await haltMove(io, 2);
  }
});

test("while the quota holds back the on-node pod and the moved pod is freed, the command with no pod still waits, and a kill marks it", async () => {
  const kube = new MoveKube();
  kube.quotaUsedUp = true;
  const io = { db, api: kube as unknown as KubeApi, workspaceId: ws };
  const { name, moved } = await seedMove(kube, 3);
  watchBuild(io, 3);
  try {
    await until(() => !kube.pods.has(moved));
    assert.ok(!kube.pods.has(moved) && !remade(kube, name), "the call has no pod");
    const waiting = await awaitBuildStart(io, 3, async () => {}, Date.now());
    assert.ok("bound" in waiting, `a wait, not ${JSON.stringify(waiting)}`);
    assert.notEqual(await stopBuildCall(io, 3), "none");
    assert.deepEqual(kube.markedKilled, ["3"]);
  } finally {
    await haltMove(io, 3);
  }
});

test("while a call's on-node pod is made again and it has no live pod, another command of the workspace waits behind it instead of making its pod", async () => {
  const kube = new MoveKube();
  kube.quotaUsedUp = true;
  const io = { db, api: kube as unknown as KubeApi, workspaceId: ws };
  const { name, moved } = await seedMove(kube, 5);
  watchBuild(io, 5);
  try {
    await until(() => !kube.pods.has(moved));
    assert.ok(!kube.pods.has(moved) && !remade(kube, name), "the call has no live pod");
    kube.quotaUsedUp = false;
    const other = await startBuildPod(io, { n: 6, limitSec: 600, cwd: "/work/src", command: "sh ./ci.sh" }, async () => {}, Date.now());
    assert.ok("bound" in other, `a wait, not ${JSON.stringify(other)}`);
    assert.deepEqual(other.behind, [5]);
    assert.ok(!kube.pods.has(buildPodName("ws-1", 6)), "no second build pod was made");
  } finally {
    await haltMove(io, 5);
  }
});
