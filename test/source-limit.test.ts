// The source size limit (src/build/source-limit.ts) where a session's workspace is made or reseeded, and where a build pod
// unpacks its source: a source over the repo's limit gets no workspace and no reseed, and is refused by the pod.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import type { KubeApi } from "../src/build/kube-api.ts";
import { setSourceMaxMib, SourceTooLargeError, sourceTooLargeText } from "../src/build/source-limit.ts";
import { createWorkspace, getWorkspace } from "../src/build/workspaces.ts";
import { insertSession } from "../src/data/task/index.ts";
import { loadOwners, resetOwners } from "../src/owners.ts";
import { workspaceFor, type Seed } from "../src/task/workspace.ts";
import { parseWorkerConfig } from "../src/worker/config.ts";
import { executeTask } from "../src/worker/executor.ts";
import { podPhase } from "../src/worker/pod.ts";
import type { ClaimedTask } from "../src/worker/types.ts";
import { testDatabase } from "./test-db.ts";
import { SCRATCH } from "./scratch.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "source-limit-"));
process.env.AUTOCRAFT_FIXUP_DIR = join(dir, "fixups");
after(() => rmSync(dir, { recursive: true, force: true }));

const REPO = "big-app";
const NOW = "2026-12-05T10:00:00.000Z";
// AutoCraft's clone of the repo: one commit whose tree is over 1 MiB.
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } }).trim();
const src = join(dir, "src");
mkdirSync(src);
git(src, "init", "-q");
writeFileSync(join(src, "blob.bin"), Buffer.alloc(1.5 * 1024 ** 2, 7));
git(src, "add", "-A");
git(src, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "big");
const SHA = git(src, "rev-parse", "HEAD");
mkdirSync(join(dir, "fixups"));
git(dir, "clone", "-q", "--bare", src, join(dir, "fixups", REPO));

/** A database with the repo tracked and one enabled session environment; the cluster API records its calls and answers none. */
async function setup() {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  loadOwners(() => ({ rows: [{ name: REPO, owner: "acme" }], home: "acme" }));
  await db.run(db.k.insertInto("tracked_repos").values({ name: REPO, pipeline: 1, added_by: "op", added_at: NOW }));
  await db.run(db.k.insertInto("build_envs").values({ id: "k8s", label: "cluster", kind: "kubernetes", enabled: 1, slots: 4, key_hash: "none", created_at: NOW,
    settings: JSON.stringify({ image: "x", toolchainImages: { "rust-stable": "y" }, workspaceSlots: 4 }) }));
  const calls: string[] = [];
  const api = new Proxy({}, { get: (_t, name) => async () => { calls.push(String(name)); throw new Error(`no cluster call expected: ${String(name)}`); } }) as KubeApi;
  const log: string[] = [];
  const workspaces = async () => (await db.all(db.k.selectFrom("workspaces").select(["id", "state"]))).map((r) => ({ id: Number(r.id), state: r.state }));
  return { t, db, api, calls, log, workspaces };
}

const item = { repo: REPO, number: 7 };
const seed = { at: "head", ref: SHA } as Seed;
const STOPPED = new Error("stopped by the test");

test("a source over the repo's limit gets no workspace, no reseed and no replacement; raised, the same session gets one", async () => {
  const s = await setup();
  try {
    // `stop` ends the call once a workspace is requested: the ready wait checks it first.
    const env = (o: { sourceBytes?: () => Promise<number>; stop?: () => Promise<void> } = {}) => ({ db: s.db, api: s.api, log: (l: string) => void s.log.push(l), pollMs: 1, stop: async () => { throw STOPPED; }, ...o });
    await setSourceMaxMib(s.db, REPO, 1, "test");

    // A session with no workspace: refused before one is requested.
    const fresh = await insertSession(s.db, { item, form: "push", workspaceId: null, head: null, lastCallId: null, startedAt: NOW });
    const refused = await workspaceFor(s.db, fresh, seed, env()).then(() => null, (e: unknown) => e);
    assert.ok(refused instanceof SourceTooLargeError, String(refused));
    assert.ok(refused.bytes > refused.limitBytes && refused.setting === `source_max_mib:${REPO}`, refused.message);
    assert.deepEqual(await s.workspaces(), [], "no workspace was requested");

    // A session whose workspace is ready at another commit: the reseed refuses the source, and no other workspace is made for it
    // (the check before a new one would pass here: it measures nothing).
    const id = await createWorkspace(s.db, { repo: REPO, baseSha: "b".repeat(40), envId: "k8s", owner: "test" }, Date.parse(NOW));
    await s.db.run(s.db.k.updateTable("workspaces").set({ state: "ready", base_commit: "c".repeat(40) }).where("id", "=", id));
    const live = await insertSession(s.db, { item: { repo: REPO, number: 8 }, form: "push", workspaceId: String(id), head: "b".repeat(40), lastCallId: null, startedAt: NOW });
    const reseed = await workspaceFor(s.db, live, seed, env({ sourceBytes: async () => 0, stop: async () => {} })).then(() => null, (e: unknown) => e);
    assert.ok(reseed instanceof SourceTooLargeError, String(reseed));
    assert.deepEqual(s.calls, [], "nothing ran in the workspace");
    assert.deepEqual(await s.workspaces(), [{ id, state: "ready" }], "the session keeps its workspace, and gets no other");

    // Raised above the source, a workspace is requested for it.
    await setSourceMaxMib(s.db, REPO, 8, "test");
    assert.equal(await workspaceFor(s.db, fresh, seed, env()).then(() => null, (e: unknown) => e), STOPPED);
    const made = (await s.workspaces()).filter((w) => w.id !== id);
    assert.equal(made.length, 1, s.log.join(" | "));
    assert.equal((await getWorkspace(s.db, made[0]!.id))?.base_sha, SHA);
  } finally {
    resetOwners();
    await s.t.close();
  }
});

test("a build pod unpacks a source within the task's limit and refuses one over it", async () => {
  const tree = join(dir, "tree", "app-1");
  mkdirSync(tree, { recursive: true });
  writeFileSync(join(tree, "blob.bin"), Buffer.alloc(1.5 * 1024 ** 2, 7));
  const tgz = execFileSync("tar", ["-czf", "-", "-C", join(dir, "tree"), "app-1"]);
  const fetchImpl = (async () => new Response(tgz)) as unknown as typeof fetch;
  const run = async (name: string, sourceMaxBytes: number) => {
    const work = join(dir, "pod", name);
    mkdirSync(work, { recursive: true });
    const message = join(work, "message");
    writeFileSync(join(work, "task.json"), JSON.stringify({ id: 1, repo: REPO, headSha: "a".repeat(40), baseSha: null, sourceUrl: "https://codeload.github.com/acme/big-app/tar.gz/x", sourceMaxBytes, steps: [], owners: { [REPO]: "acme" } }));
    const rc = await podPhase("source", { AUTOCRAFT_POD_WORK: work, AUTOCRAFT_POD_MESSAGE: message }, fetchImpl);
    return { rc, report: JSON.parse(readFileSync(message, "utf8")) as { ok: boolean; summary?: string } };
  };
  const over = await run("over", 1024 ** 2);
  assert.equal(over.rc, 1);
  assert.match(over.report.summary ?? "", /^source refused: archive too large when unpacked/);
  const within = await run("within", 4 * 1024 ** 2);
  assert.equal(within.rc, 0, within.report.summary ?? "");
});

test("a standalone worker's refusal under its own maxSourceMb names the setting; one under the task's limit does not", async () => {
  const tree = join(dir, "worker-tree", "app-1");
  mkdirSync(tree, { recursive: true });
  writeFileSync(join(tree, "blob.bin"), Buffer.alloc(1.5 * 1024 ** 2, 7));
  const tgz = execFileSync("tar", ["-czf", "-", "-C", join(dir, "worker-tree"), "app-1"]);
  const fetchImpl = (async () => new Response(tgz)) as unknown as typeof fetch;
  const sink = { log: async () => {}, artifact: async () => {} };
  const run = async (name: string, maxSourceMb: number | undefined, sourceMaxBytes: number) => {
    const cfg = parseWorkerConfig({ coordinatorUrl: "https://c.example", keyFile: "/k", workDir: join(dir, "worker", name, "w"), ...(maxSourceMb !== undefined && { maxSourceMb }) });
    const task: ClaimedTask = { id: 1, repo: REPO, headSha: "a".repeat(40), baseSha: null, requires: {}, plan: [], sourceUrl: "https://codeload.github.com/acme/big-app/tar.gz/x", sourceMaxBytes };
    return (await executeTask(cfg, task, sink, new AbortController().signal, { fetchImpl })).summary;
  };
  const own = await run("own", 1, 4 * 1024 ** 2);
  assert.ok(own.startsWith("source refused:") && own.includes("maxSourceMb"), own);
  const repo = await run("repo", undefined, 1024 ** 2);
  assert.ok(repo.startsWith("source refused:") && !repo.includes("maxSourceMb"), repo);
});

test("a run whose seed is over the limit ends on the source's size at the task's head, not as an infra failure or a fault", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  try {
    const { insertRun, insertTask, loadTask } = await import("../src/data/task/index.ts");
    const { runTask } = await import("../src/task/session.ts");
    const { fixKind } = await import("../src/task/kinds/fix.ts");
    const head = "aaa1111aaa1111aaa1111aaa1111aaa1111aaa11";
    const limit = { bytes: 1024 ** 2, setting: `source_max_mib:${REPO}` };
    const on = { repo: REPO, number: 9 };
    const fix = await insertTask(db, { item: on, kind: "fix", scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: head }, NOW);
    const task = { ...(await loadTask(db, fix.id))!, state: "running" as const };
    const run = await insertRun(db, { taskId: task.id, try: 1, runner: null, callId: null, workspaceId: null, claimedAt: NOW });
    const end = await runTask(db, task, run, fixKind, {
      turn: async () => { throw new Error("the session is not asked"); },
      workspace: {
        async workspaceFor(_d, _s, seed) { throw new SourceTooLargeError(REPO, seed.ref!, 3 * 1024 ** 2, limit); },
        async placeInputs() {}, async readChange() { return null; }, async releaseWorkspace() {},
      },
      taskState: async () => "running",
      inputs: {
        item: async () => ({ title: "Crash", body: "", comments: [] }), parts: async () => [], question: async () => null, isPr: async () => true,
        prDiff: async () => null, ciLogs: async () => [], ownerStatements: async () => [], quiet: async () => false,
      },
    });
    assert.ok(end.end === "source-size", JSON.stringify(end));
    assert.equal(end.head, head);
    assert.equal(end.on, "pr");
    assert.ok(end.bytes > end.limitBytes && end.setting === limit.setting && end.error.includes(limit.setting), JSON.stringify(end));
  } finally {
    await t.close();
  }
});

test("a source a few KiB over its limit never reads as equal to it", () => {
  const MIB = 1024 ** 2, limit = 2048 * MIB;
  const text = sourceTooLargeText("r", "a".repeat(40), limit + 4096, limit, "source_max_mib");
  const [, size, max] = /is ([\d.]+) MiB, over the ([\d.]+) MiB/.exec(text) ?? [];
  assert.ok(Number(size) > Number(max), text);
});
