// A task run's kept rows (src/task/run-rows.ts): a wake reads the run's rows in one statement and serves each once; a later wake of
// the same run in the same process skips the environments, repo and item while their counters stand, and reads them again after a
// write to their tables; calls are read on every wake; inside a write transaction every part is read; the steer record a stop
// check read is the one the turn's steering gets, and a write to it is seen at the next look.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { bindTaskSession, insertRun, insertSession, insertTask, moveTask, noteRun, readRunRows, saveSteerRecord } from "../src/data/task/index.ts";
import { RunRows } from "../src/task/run-rows.ts";
import type { ReviewSteer } from "../src/task/contract.ts";
import { T0, T1, world, type World } from "./world-db.ts";

let current: World[] = [];
afterEach(() => { for (const w of current) w.close(); current = []; });

const item = { repo: "app", number: 2 };
const HEAD = "2".padEnd(40, "a");

/** PR 2's review in its run, with its session in a ready workspace, a queued call and the workspace environment. */
async function setup() {
  const w = await (await world()).repo();
  current.push(w);
  const db = w.db;
  await w.pr(2, { head: HEAD });
  await db.prepare("INSERT INTO build_envs (id, label, kind, enabled, slots, key_hash, created_at) VALUES ('pods', 'pods', 'kubernetes', 1, 8, 'k', ?)").run(T0);
  const task = await insertTask(db, { item, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD }, T1);
  await moveTask(db, task.id, ["queued"], { state: "running", at: T1 });
  const run = await insertRun(db, { taskId: task.id, try: 1, runner: { login: "op", helper: null }, callId: null, workspaceId: null, claimedAt: T1 });
  const now = Date.now(), at = new Date(now).toISOString();
  const ws = Number((await db.prepare("INSERT INTO workspaces (repo, base_sha, env_id, state, state_at, created_at, updated_at) VALUES ('app', ?, 'pods', 'ready', ?, ?, ?) RETURNING id").get(HEAD, at, at, at))!.id);
  const session = await insertSession(db, { item, form: "read-only", workspaceId: String(ws), head: HEAD, lastCallId: null, startedAt: at });
  await bindTaskSession(db, task.id, session.id);
  const bundle = JSON.stringify({ promptId: "task.review", stdin: "from the bundle", system: null, mcpServers: [], hints: {}, maxTurns: null });
  const call = Number((await db.prepare(`INSERT INTO remote_calls (step, stage, prompt_id, prompt_version, tier, effort, asked_model, bundle, state, items, repo, since, seen_at, queued_since, max_attempts, timeout_ms, workspace_id, base_stdin)
    VALUES ('task', 7, 'task.review', 'v', 'top', 'medium', 'opus', ?, 'queued', '[]', 'app', ?, ?, ?, 2, 1200000, ?, 'review') RETURNING id`).get(bundle, now, now, now, ws))!.id);
  await noteRun(db, run.id, { workspaceId: String(ws), callId: String(call), firstCallId: String(call) });
  const wake = (rows: RunRows) => rows.wake({ item, callId: String(call), workspaceId: String(ws) });
  return { w, db, task, run, ws, session, call, wake };
}

test("a wake serves the run's task, records, sessions, call, workspace, environments, repo and item, each once", async () => {
  const s = await setup();
  const rows = new RunRows(s.db, s.task.id, s.run.id);
  const { stats } = await s.db.meter(() => s.wake(rows));
  assert.equal(stats.statements, 1, "one statement");
  assert.deepEqual(rows.sessions()?.map((x) => x.id), [s.session.id]);
  assert.equal(rows.sessions(), undefined, "served once");
  assert.equal(rows.passRecord(), null, "the run has no passes record");
  assert.equal(rows.call(s.call)?.state, "queued");
  assert.equal(rows.call(s.call), undefined, "served once");
  assert.deepEqual(rows.origin(s.call), { parentId: null, stdin: "review" });
  assert.deepEqual(rows.bound(s.ws)?.map((c) => [c.id, c.state, c.alone]), [[s.call, "queued", false]]);
  assert.equal(rows.wokenWorkspace(s.ws)?.state, "ready");
  assert.deepEqual(rows.envs()?.map((e) => e.id), ["pods"]);
  assert.equal(rows.repo("app")?.default_branch, "main");
  assert.equal(rows.repo("other"), undefined, "only the task's repo");
  assert.equal(rows.item(item)?.kind, "pr");
  assert.equal(rows.item(item), undefined, "served once");
  // A stop check is one look.
  const stop = await s.db.meter(() => rows.taskState());
  assert.equal(stop.stats.statements, 1);
  assert.equal(stop.value, "running");
  assert.equal(await rows.steerRecord(), null);
});

test("a later wake of the run in the same process skips the kept environments, repo and item until a write to their tables", async () => {
  const s = await setup();
  const first = new RunRows(s.db, s.task.id, s.run.id);
  await s.wake(first);
  // The data read it skips the kept parts, and still reads the calls and sessions.
  const seqs = await readRunRows(s.db, { taskId: s.task.id, workspaceId: s.ws, runId: s.run.id, wake: { item, callIds: [s.call] }, kept: {} });
  const again = await readRunRows(s.db, { taskId: s.task.id, workspaceId: s.ws, runId: s.run.id, wake: { item, callIds: [s.call] }, kept: { envs: seqs.seqs.envs, repo: seqs.seqs.repo, item: seqs.seqs.item } });
  assert.equal(again.envs, undefined);
  assert.equal(again.repo, undefined);
  assert.equal(again.item, undefined);
  assert.equal(again.calls?.get(s.call)?.state, "queued", "calls have no counter: read on every wake");
  assert.equal(again.sessions?.length, 1);
  // Inside a write transaction every part is read: the counters move only at commit on Postgres.
  const inWrite = await s.db.write(() => readRunRows(s.db, { taskId: s.task.id, workspaceId: s.ws, runId: s.run.id, wake: { item, callIds: [s.call] }, kept: { ...seqs.seqs } }));
  assert.ok(inWrite.task && inWrite.workspace && inWrite.steer !== undefined && inWrite.pass !== undefined && inWrite.envs && inWrite.repo && inWrite.item, "every part read in a write");

  // The run's next wake, unchanged: the kept rows are served.
  const second = new RunRows(s.db, s.task.id, s.run.id);
  await s.wake(second);
  assert.equal(second.repo("app")?.default_branch, "main");
  assert.equal(second.item(item)?.kind, "pr");
  assert.deepEqual(second.envs()?.map((e) => e.label), ["pods"]);

  // Writes to the tables: the next wake reads the rows again, and the call as it is now.
  await s.db.prepare("UPDATE repos SET default_branch = 'trunk' WHERE name = 'app'").run();
  await s.db.prepare("UPDATE items SET kind = 'issue' WHERE repo = 'app' AND number = 2").run();
  await s.db.prepare("UPDATE build_envs SET label = 'pods 2' WHERE id = 'pods'").run();
  await s.db.prepare("UPDATE workspaces SET state = 'parked' WHERE id = ?").run(s.ws);
  await s.db.prepare("UPDATE remote_calls SET state = 'failed' WHERE id = ?").run(s.call);
  const third = new RunRows(s.db, s.task.id, s.run.id);
  await s.wake(third);
  assert.equal(third.repo("app")?.default_branch, "trunk");
  assert.equal(third.item(item)?.kind, "issue");
  assert.deepEqual(third.envs()?.map((e) => e.label), ["pods 2"]);
  assert.equal(third.wokenWorkspace(s.ws)?.state, "parked");
  assert.equal(third.call(s.call)?.state, "failed");

  // The run ended: nothing is kept for it.
  third.end();
  const fourth = new RunRows(s.db, s.task.id, s.run.id);
  await fourth.task();
  assert.equal(fourth.repo("app"), undefined, "no wake, nothing kept");
});

test("the steer record a stop check read is served to the turn's steering once, and a write to it is seen at the next look", async () => {
  const s = await setup();
  const rows = new RunRows(s.db, s.task.id, s.run.id);
  await s.wake(rows);
  assert.equal(await rows.steerRecord(), null);
  const record: ReviewSteer = { from: HEAD, to: "3".padEnd(40, "a"), at: 1, calls: [], missed: [] };
  assert.ok(await saveSteerRecord(s.db, s.run.id, record));
  // The steering's next read looks again: the record written since the last look.
  assert.deepEqual(await rows.steerRecord(), record);
  // A stop check before a turn reads it; the turn's steering gets that read without a statement of its own.
  assert.ok(await saveSteerRecord(s.db, s.run.id, { ...record, at: 2 }));
  await rows.taskState();
  const served = await s.db.meter(() => rows.steerRecord());
  assert.equal(served.stats.statements, 0);
  assert.equal(served.value?.at, 2);
});
