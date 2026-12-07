// The effects job (src/runner/core-steps.ts effectsStep, src/effects/outbox.ts runOutbox): a comment, a status comment or a merge
// check costs a fixed handful of statements whatever the number sent in one run, the round's grant reads and write budget still
// refuse and pace what they did per write, a stop waits for the writes being recorded, and a job whose time is up leaves the
// writes and merge passes it did not reach to the next job, which sends each of them once.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { Exec } from "../src/github/exec.ts";
import { AUTO_RULE } from "../src/item/contract.ts";
import { installFactsDeps } from "../src/item/facts.ts";
import { queueMergeCheckEffects, writeMergeCheck } from "../src/merge/check.ts";
import { queueStatusEffects, writeStatusComment } from "../src/prstatus/write.ts";
import { EFFECTS_AT_ONCE, enqueue, installEffectWriters, runOutbox } from "../src/effects/outbox.ts";
import { coreWriters } from "../src/effects/writers.ts";
import type { Effect } from "../src/effects/contract.ts";
import { resumeWritesForTests, stopWrites } from "../src/github/write.ts";
import { setRepoSwitches } from "../src/data/control/index.ts";
import { effectsStep, effectsWork, emitPass, MERGE_PASSES_AT_ONCE } from "../src/runner/core-steps.ts";
import { openBurst } from "../src/data/merge/train.ts";
import { expectFlat } from "./helpers/query-count.ts";
import { T0, T1, world, type World } from "./world-db.ts";

/** T1 as the service writes times: the outbox moves its `now` on as it runs and compares times as text, milliseconds included. */
const AT = new Date(T1).toISOString();

let current: World[] = [];
afterEach(() => { for (const w of current) w.close(); current = []; installFactsDeps({}); installEffectWriters({}); });

/** Tracked repo "app" with its merge check on and PRs 1..n approved for merge and queued, the item core on. */
async function setup(n: number): Promise<World> {
  const w = await (await world()).repo();
  current.push(w);
  installFactsDeps({ sensitive: async () => [] });
  await w.db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1'), ('merge_check:app', 'on')").run();
  for (let i = 1; i <= n; i++) {
    const head = `${i}`.padEnd(40, "a");
    await w.pr(i, { head });
    await w.db.prepare("UPDATE items SET base_ref = 'main' WHERE repo = 'app' AND number = ?").run(i);
    await w.db.prepare(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, accepted_head, wait_kind, wait_ref, wait_since, wait_detail, merge_head, merge_mode, merge_queued_at, updated_at)
      VALUES ('app', ?, 'pr', 'waiting', 'merge', ?, ?, ?, 'ci', 'queue:app', ?, ?, ?, 'direct', ?, ?)`).run(i, AUTO_RULE, T0, head, T0, JSON.stringify({ head, running: 0, total: 1 }), head, T0, T0);
  }
  return w;
}

/** A fake GitHub for both writes, which records each write's target (`comment` or `check` and the PR number). */
function fakeGitHub(): { exec: Exec; seen: string[] } {
  const seen: string[] = [];
  let id = 0;
  const exec: Exec = async (_cmd, args, opts) => {
    const check = args.some((a) => a.includes("check-runs"));
    const body = (check ? JSON.parse(opts?.input ?? "{}") : {}) as { head_sha?: string };
    // `gh pr comment <number> ...` for a status comment, `gh api ... check-runs` with the head in its body for a check.
    seen.push(check ? `check ${body.head_sha?.replace(/a+$/, "")}` : `comment ${args[args.indexOf("comment") + 1]}`);
    return check ? { code: 0, stdout: JSON.stringify({ id: ++id }), stderr: "" } : { code: 0, stdout: `https://github.com/x/app/pull/1#issuecomment-${++id}\n`, stderr: "" };
  };
  return { exec, seen };
}

/** The real writers of both kinds, on the fake GitHub. */
function install(exec: Exec): void {
  const mint = async () => "installation-token";
  installEffectWriters({
    "status-comment": (db, e, row) => writeStatusComment(db, e, row, { exec, mint }),
    "merge-check": (db, e, row, batch) => writeMergeCheck(db, e, row, { exec, mint, ...(batch && { batch }) }),
  });
}

/**
 * Statements each write may add: the item's claim, the identity the write is made as (read for its lane and its audit row), the
 * audit row added before the call, and its finish with the settle after it. The round reads the grant's switches and rows, and
 * books the write budget, once.
 */
const PER_WRITE = 6;

/** A status comment's writer also reads the PR's status row and item row and its repo's grant (two), and saves the status row. */
const PER_STATUS = PER_WRITE + 5;
/** A merge check's writer also reads what the check is wanted for (five) and its repo's grant (two); its check run is not paced. */
const PER_CHECK = PER_WRITE + 7;

/** `n` comment effects, one on each of PRs 1..n. */
const comments = (n: number): Effect[] => Array.from({ length: n }, (_, i) => ({ kind: "comment", item: { repo: "app", number: i + 1 }, as: null, key: `comment:${i + 1}`, body: `hello ${i + 1}` }));

test("a comment costs a fixed number of statements, however many one run sends", async () => {
  await expectFlat(async (size) => {
    const w = await setup(size);
    installEffectWriters(coreWriters({ exec: fakeGitHub().exec }));
    await enqueue(w.db, comments(size), AT);
    return { db: w.db, run: async () => assert.equal((await runOutbox(w.db, AT)).sent, size) };
  }, 3, 8, { perEffect: PER_WRITE });
});

test("a status comment costs a fixed number of statements, however many one run sends", async () => {
  await expectFlat(async (size) => {
    const w = await setup(size);
    install(fakeGitHub().exec);
    assert.equal(await queueStatusEffects(w.db, AT), size);
    return { db: w.db, run: async () => assert.equal((await runOutbox(w.db, AT)).sent, size) };
  }, 3, 8, { perEffect: PER_STATUS });
});

test("a merge check costs a fixed number of statements, however many one run sends", async () => {
  await expectFlat(async (size) => {
    const w = await setup(size);
    install(fakeGitHub().exec);
    assert.equal(await queueMergeCheckEffects(w.db, AT), size);
    return { db: w.db, run: async () => assert.equal((await runOutbox(w.db, AT)).sent, size) };
  }, 3, 8, { perEffect: PER_CHECK });
});

const noMerge = { run: async () => ({ events: [], batches: [] }) } as never;

test("a job whose time is up leaves the writes it did not reach pending and unclaimed, and the next job sends each once", async () => {
  const w = await setup(4);
  const gh = fakeGitHub();
  install(gh.exec);
  const at = new Date().toISOString();
  await queueStatusEffects(w.db, at);
  await queueMergeCheckEffects(w.db, at);
  const before = await w.rows("SELECT id, next_at FROM effects WHERE state = 'pending' ORDER BY id");
  assert.equal(before.length, 8);
  const done = async (): Promise<number> => Number((await w.db.prepare("SELECT COUNT(*) AS n FROM effects WHERE state = 'done'").get())!.n);
  const k = 3;
  await effectsStep(w.db, at, { querier: null, merge: noMerge }, { timeUp: async () => (await done()) >= k });
  // Writes of other items already going when the time ran out still finish.
  const sent = await done();
  assert.ok(sent >= k && sent < k + EFFECTS_AT_ONCE && sent < before.length, `the job stops once its time is up: ${sent} of ${before.length} sent, time up after ${k}`);
  const left = await w.rows("SELECT id, next_at, leased_until FROM effects WHERE state = 'pending' ORDER BY id");
  assert.equal(left.length, before.length - sent);
  assert.deepEqual(left, left.map((r) => ({ id: r.id, next_at: before.find((b) => b.id === r.id)?.next_at, leased_until: null })), "the rows not reached keep their next_at and hold no claim");
  assert.equal(await effectsWork(w.db, at, { queues: false, ci: false }), true, "the rows left make the next job due");

  await effectsStep(w.db, at, { querier: null, merge: noMerge }, { timeUp: async () => false });
  assert.equal(await w.rows("SELECT id FROM effects WHERE state = 'pending'").then((r) => r.length), 0);
  assert.equal(gh.seen.length, 8);
  assert.equal(new Set(gh.seen).size, gh.seen.length, `each write reached GitHub once: ${gh.seen.join(", ")}`);
});

test("a PR that left the merge queue wakes its repo's merge pass, though the repo has no queue left, and reaches no writer", async () => {
  const w = await setup(0);
  await enqueue(w.db, [{ item: { repo: "app", number: 1 }, as: null, key: "leave-merge:app#1:h1:t", kind: "leave-merge", head: "h1" }], AT);
  assert.equal(await effectsWork(w.db, AT, { queues: false, ci: false }), true, "the leave makes the next effects job due");
  const passed: string[] = [];
  const merge = { run: async (_db: unknown, repo: string) => { passed.push(repo); return { events: [], batches: [] }; } } as never;
  const sent: string[] = [];
  await effectsStep(w.db, AT, { querier: null, merge, send: async (_db, row) => { sent.push(row.effect.kind); return { ok: true, result: null }; } });
  assert.deepEqual(passed, ["app"]);
  assert.deepEqual(sent, [], "no writer is called for it");
  assert.deepEqual(await w.rows("SELECT state FROM effects"), [{ state: "done" }]);
});

test("a job whose time is up starts no merge pass past each worker's first, and the repos left keep the next job due", async () => {
  const w = await setup(0);
  const repos = Array.from({ length: MERGE_PASSES_AT_ONCE + 4 }, (_, i) => `r${String(i).padStart(2, "0")}`);
  for (const [i, repo] of repos.entries()) {
    await w.db.prepare("INSERT INTO tracked_repos (name, added_by, added_at, pipeline) VALUES (?, 'op', ?, 1)").run(repo, T0);
    await w.db.prepare("INSERT INTO item_state (repo, number, kind, state, goal, wait_kind, wait_ref, wait_since, merge_head, merge_mode, merge_queued_at, updated_at) VALUES (?, ?, 'pr', 'waiting', 'merge', 'ci', ?, ?, 'h', 'direct', ?, ?)").run(repo, i + 1, `queue:${repo}`, T0, T0, T0);
  }
  const passOf = (late: boolean) => async (): Promise<string[]> => {
    const passed: string[] = [];
    const merge = { run: async (_db: unknown, repo: string) => { passed.push(repo); await new Promise((r) => setTimeout(r, 1)); return { events: [], batches: [] }; } } as never;
    await effectsStep(w.db, T1, { querier: null, merge, send: async () => ({ ok: true, result: null }) }, { timeUp: async () => late });
    return passed;
  };
  const late = await passOf(true)();
  assert.ok(late.length <= MERGE_PASSES_AT_ONCE && late.length < repos.length, `${late.length} of ${repos.length} repos passed once time was up`);
  assert.equal(await effectsWork(w.db, T1, { queues: true, ci: false }), true);
  const all = await passOf(false)();
  assert.deepEqual([...all].sort(), repos, "with time left every due repo is passed");
});

/** The comment effects' state and error, by PR number. */
const effectStates = async (w: World): Promise<Map<number, { state: string; error: string | null }>> =>
  new Map((await w.rows("SELECT number, state, error FROM effects WHERE kind = 'comment' ORDER BY id")).map((r) => [Number(r.number), { state: String(r.state), error: r.error === null ? null : String(r.error) }]));

test("a round's grant reads refuse a comment in a repo whose switch is off and one on an item the core does not hold", async () => {
  const w = await setup(2);
  await w.db.prepare("INSERT INTO tracked_repos (name, added_by, added_at, pipeline) VALUES ('other', 'op', ?, 0)").run(T0);
  await setRepoSwitches(w.db, [{ repo: "other", on: false }], "op");
  await w.db.prepare("INSERT INTO item_state (repo, number, kind, state, updated_at) VALUES ('other', 1, 'pr', 'idle', ?)").run(T0);
  await w.db.prepare("DELETE FROM item_state WHERE repo = 'app' AND number = 2").run();
  const gh = fakeGitHub();
  installEffectWriters(coreWriters({ exec: gh.exec }));
  await enqueue(w.db, [...comments(2), { kind: "comment", item: { repo: "other", number: 1 }, as: null, key: "comment:other", body: "hello other" }], AT);
  const out = await runOutbox(w.db, AT);
  assert.equal(out.sent, 1);
  assert.deepEqual(gh.seen, ["comment 1"], "only the comment its grant lets through reaches GitHub");
  const rows = await w.rows("SELECT repo, number, state, error FROM effects WHERE kind = 'comment' ORDER BY id");
  assert.equal(rows[1]!.state, "pending");
  assert.match(String(rows[1]!.error), /not an item the item core holds/);
  assert.equal(rows[2]!.state, "pending");
  assert.match(String(rows[2]!.error), /the repo's switch is off/);
});

test("a round books the write budget once: it sends what the minute has room for and leaves the rest pending as paced", async () => {
  const w = await setup(5);
  // The box account's writes have used all but two of the minute's budget, ten seconds ago: the minute frees too late to wait for.
  const room = 2;
  const used = new Date(Date.now() - 10_000).toISOString();
  for (let i = 0; i < 80 - room; i++) {
    await w.db.prepare("INSERT INTO audit (at, login, action, target, details) VALUES (?, 'core', 'core-comment', 'app#99', ?)").run(used, JSON.stringify({ identity: "legacy", paceOwner: "", state: "done" }));
  }
  const gh = fakeGitHub();
  installEffectWriters(coreWriters({ exec: gh.exec }));
  await enqueue(w.db, comments(5), AT);
  let bookings = 0;
  const stop = w.db.observe((e) => { if (e.kind === "query" && /^insert into "write_pace"/i.test(e.sql.trim())) bookings++; });
  const out = await runOutbox(w.db, AT);
  stop();
  assert.equal(out.sent, room);
  assert.equal(gh.seen.length, room, "no write past the room reaches GitHub");
  assert.equal(out.paced, 5 - room);
  assert.equal(bookings, 1, "the round books its budget in one insert");
  const states = [...(await effectStates(w)).values()];
  assert.equal(states.filter((s) => s.state === "pending" && /write budget/.test(s.error ?? "")).length, 5 - room);
  assert.deepEqual(await w.rows("SELECT at FROM write_pace"), [], "the booking is gone once the round is over");
  const sent = await w.rows("SELECT details FROM audit WHERE action = 'core-comment' AND target <> 'app#99'");
  assert.equal(sent.length, room);
  for (const r of sent) {
    const d = JSON.parse(String(r.details)) as { state?: string; paceOwner?: string };
    assert.equal(d.state, "done");
    assert.equal(d.paceOwner, "", "a write made on the booking still counts toward its key");
  }
});

test("a stop waits until a sent comment's audit row and its effect's settle are recorded", async () => {
  const w = await setup(1);
  const gh = fakeGitHub();
  const real = coreWriters({ exec: gh.exec });
  let posted = (): void => {};
  const reached = new Promise<void>((r) => { posted = r; });
  let go = (): void => {};
  const held = new Promise<void>((r) => { go = r; });
  installEffectWriters({ comment: async (db, e, row, batch) => { const r = await real.comment!(db, e, row, batch); posted(); await held; return r; } });
  await enqueue(w.db, comments(1), AT);
  try {
    const run = runOutbox(w.db, AT);
    await reached;
    let stopped = false;
    const stopping = stopWrites("the job is stopping", 10_000).then((n) => { stopped = true; return n; });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(stopped, false, "the stop waits for the write being recorded");
    go();
    assert.equal(await stopping, 0, "nothing is left in flight");
    assert.equal((await effectStates(w)).get(1)?.state, "done", "the effect settled before the stop returned");
    assert.deepEqual((await run).sent, 1);
    const audit = await w.rows("SELECT details FROM audit WHERE action = 'core-comment'");
    assert.deepEqual(audit.map((r) => (JSON.parse(String(r.details)) as { state: string }).state), ["done"], "no started row is left");
    assert.deepEqual(gh.seen, ["comment 1"]);
  } finally {
    resumeWritesForTests();
  }
});

test("a car that forms re-checks its members, not every PR waiting in the repo's queue", async () => {
  const k = 2;
  const cars: number[] = [];
  let db: World["db"] | null = null;
  await expectFlat(async (size) => {
    const w = await setup(size);
    // Each queued PR's final and pre-merge reviews are done at its head, so next() holds its merge on the queue, or on the car it joined.
    for (let n = 1; n <= size; n++) for (const scope of ["final", "pre-merge"]) {
      await w.db.prepare(`INSERT INTO tasks (repo, number, kind, scope, pushes, trigger, head_at_start, state, outcome, created_at, ended_at)
        VALUES ('app', ?, 'review', ?, 0, '{}', ?, 'done', 'replied', ?, ?)`).run(n, scope, `${n}`.padEnd(40, "a"), T0, T0);
    }
    const members = Array.from({ length: k }, (_, i) => ({ number: i + 1, head: `${i + 1}`.padEnd(40, "a"), resolved: false }));
    const [car] = await openBurst(w.db, [{ repo: "app", base: "b".repeat(40), tip: "c".repeat(40), below: null, root: "b".repeat(40), members, state: "open" }], AT, "t");
    cars.push(car!.id);
    db = w.db;
    const events = members.map((m) => ({ kind: "joined-car" as const, item: { repo: "app", number: m.number }, head: m.head, car: car!.id, place: { in: "car" as const, car: car!.id, index: 1, of: 1, minutesLeft: null } }));
    return { db: w.db, run: () => emitPass(w.db, { events, batches: [{ repo: "app", batch: car!.id, change: "formed" }] }, AT) };
  }, 4, 12);
  const waits = await db!.prepare("SELECT number, wait_ref FROM item_state WHERE repo = 'app' AND number <= ? ORDER BY number").all(k);
  assert.deepEqual(waits, Array.from({ length: k }, (_, i) => ({ number: i + 1, wait_ref: `batch:${cars[1]}` })), "the members wait on their car");
});
