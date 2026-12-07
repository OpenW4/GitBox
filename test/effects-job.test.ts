// The effects job (src/runner/core-steps.ts effectsStep, src/effects/outbox.ts runOutbox): a status comment or a merge check costs
// a fixed handful of statements whatever the number in one run, a job sends writes only (the merge and status jobs run the passes),
// a merge pass's events cost fewer statements each than the same events applied outside a pass, and a job whose time is up leaves
// the writes, merge passes and places it did not reach to the next jobs, which send each of them once. The merge job (mergeStep)
// takes the merge wakes; the status job (statusStep) still reads the rows a merge or effects job running beside it commits late.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { createEnv } from "../src/build/envs.ts";
import { withSettingsSnapshot } from "../src/data/control/index.ts";
import type { Exec } from "../src/github/exec.ts";
import { AUTO_RULE } from "../src/item/contract.ts";
import { emit } from "../src/item/events.ts";
import { installFactsDeps } from "../src/item/facts.ts";
import { withSharedReads } from "../src/item/pass-reads.ts";
import { runQueue, type ApplyMergeEvent, type MergeAdapter } from "../src/merge/adapter.ts";
import { queueMergeCheckEffects, writeMergeCheck } from "../src/merge/check.ts";
import { forgetTold } from "../src/merge/train/pass.ts";
import type { CarCi, TrainDeps } from "../src/merge/train/types.ts";
import type { Querier } from "../src/mirror.ts";
import { queueStatusEffects, writeStatusComment } from "../src/prstatus/write.ts";
import { EFFECTS_AT_ONCE, enqueue, installEffectWriters, runOutbox } from "../src/effects/outbox.ts";
import { effectsStep, effectsWork, emitPass, MERGE_PASSES_AT_ONCE, mergeStep, mergeWork, statusDue, statusStep } from "../src/runner/core-steps.ts";
import { loadLastJobPerStep } from "../src/data/jobs/index.ts";
import { scheduleCore } from "../src/runner/core-schedule.ts";
import { openBurst } from "../src/data/merge/train.ts";
import { expectFlat } from "./helpers/query-count.ts";
import { T0, T1, tmpdir, world, type World } from "./world-db.ts";

/** T1 as the service writes times: the outbox moves its `now` on as it runs and compares times as text, milliseconds included. */
const AT = new Date(T1).toISOString();

let current: World[] = [];
afterEach(() => { for (const w of current) w.close(); current = []; installFactsDeps({}); installEffectWriters({}); forgetTold(); });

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

/** Statements each write may add: the claim, the guard, the audit around the call, the writer's own reads and save, the settle. */
const PER_WRITE = 16;

test("a status comment costs a fixed number of statements, however many one run sends", async () => {
  await expectFlat(async (size) => {
    const w = await setup(size);
    install(fakeGitHub().exec);
    assert.equal(await queueStatusEffects(w.db, AT), size);
    return { db: w.db, run: async () => assert.equal((await runOutbox(w.db, AT)).sent, size) };
  }, 3, 8, { perEffect: PER_WRITE });
});

test("a merge check costs a fixed number of statements, however many one run sends", async () => {
  await expectFlat(async (size) => {
    const w = await setup(size);
    install(fakeGitHub().exec);
    assert.equal(await queueMergeCheckEffects(w.db, AT), size);
    return { db: w.db, run: async () => assert.equal((await runOutbox(w.db, AT)).sent, size) };
  }, 3, 8, { perEffect: PER_WRITE });
});

test("the status pass reads the views of queued PRs once per chunk of up to a hundred, not once per PR", async () => {
  await expectFlat(async (size) => {
    const w = await setup(size);
    return { db: w.db, run: async () => assert.equal(await queueStatusEffects(w.db, AT), size) };
  }, 2, 12);
});

test("the merge-check pass reads the views of queued PRs once per chunk of up to a hundred, not once per PR", async () => {
  await expectFlat(async (size) => {
    const w = await setup(size);
    return { db: w.db, run: async () => assert.equal(await queueMergeCheckEffects(w.db, AT), size) };
  }, 2, 12);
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
  await effectsStep(w.db, at, undefined, { timeUp: async () => (await done()) >= k });
  // Writes of other items already going when the time ran out still finish.
  const sent = await done();
  assert.ok(sent >= k && sent < k + EFFECTS_AT_ONCE && sent < before.length, `the job stops once its time is up: ${sent} of ${before.length} sent, time up after ${k}`);
  const left = await w.rows("SELECT id, next_at, leased_until FROM effects WHERE state = 'pending' ORDER BY id");
  assert.equal(left.length, before.length - sent);
  assert.deepEqual(left, left.map((r) => ({ id: r.id, next_at: before.find((b) => b.id === r.id)?.next_at, leased_until: null })), "the rows not reached keep their next_at and hold no claim");
  assert.equal(await effectsWork(w.db, at), true, "the rows left make the next job due");

  await effectsStep(w.db, at, undefined, { timeUp: async () => false });
  assert.equal(await w.rows("SELECT id FROM effects WHERE state = 'pending'").then((r) => r.length), 0);
  assert.equal(gh.seen.length, 8);
  assert.equal(new Set(gh.seen).size, gh.seen.length, `each write reached GitHub once: ${gh.seen.join(", ")}`);
});

test("the effects job sends the due writes and runs no merge pass, CI read or status pass", async () => {
  const w = await setup(2);
  await enqueue(w.db, [{ item: { repo: "app", number: 1 }, as: null, key: "comment:app#1", kind: "comment", body: "hello" }], AT);
  const passed: string[] = [];
  const merge = { run: async (_db: unknown, repo: string) => { passed.push(repo); return { events: [], batches: [] }; } } as never;
  let read = 0;
  const querier = { query: async () => { read++; throw new Error("no CI read in the effects job"); }, spent: 0, remaining: null };
  const sent: string[] = [];
  await effectsStep(w.db, AT, { querier, merge, send: async (_db, row) => { sent.push(row.effect.kind); return { ok: true, result: null }; } });
  assert.deepEqual(sent, ["comment"]);
  assert.deepEqual(passed, [], "no merge pass, though the repo has a queue");
  assert.equal(read, 0, "no CI read");
  assert.deepEqual(await w.rows("SELECT kind FROM effects WHERE kind IN ('status-comment', 'merge-check')"), [], "no status comment or merge check queued");
  assert.equal(await mergeWork(w.db, AT, { queues: true, ci: false }), true, "the queue keeps the merge job due");
});

test("a PR that left the merge queue wakes its repo's merge pass in the merge job, though the repo has no queue left, and reaches no writer", async () => {
  const w = await setup(0);
  await enqueue(w.db, [{ item: { repo: "app", number: 1 }, as: null, key: "leave-merge:app#1:h1:t", kind: "leave-merge", head: "h1" }], AT);
  assert.equal(await mergeWork(w.db, AT, { queues: false, ci: false }), true, "the leave makes the next merge job due");
  assert.equal(await effectsWork(w.db, AT), false, "it makes no effects job due");
  const sent: string[] = [];
  const send = async (_db: unknown, row: { effect: { kind: string } }) => { sent.push(row.effect.kind); return { ok: true as const, result: null }; };
  // An effects job before the merge job leaves the wake pending.
  await effectsStep(w.db, AT, { querier: null, merge: noMerge, send });
  assert.deepEqual(await w.rows("SELECT state FROM effects"), [{ state: "pending" }]);
  const passed: string[] = [];
  const merge = { run: async (_db: unknown, repo: string) => { passed.push(repo); return { events: [], batches: [] }; } } as never;
  await mergeStep(w.db, AT, { querier: null, merge, send });
  assert.deepEqual(passed, ["app"]);
  assert.deepEqual(sent, [], "no writer is called for it");
  assert.deepEqual(await w.rows("SELECT state FROM effects"), [{ state: "done" }]);
  assert.equal(await mergeWork(w.db, AT, { queues: false, ci: false }), false);
});

test("a merge job whose time is up starts no merge pass past each worker's first, and the repos left keep the next job due", async () => {
  const w = await setup(0);
  const repos = Array.from({ length: MERGE_PASSES_AT_ONCE + 4 }, (_, i) => `r${String(i).padStart(2, "0")}`);
  for (const [i, repo] of repos.entries()) {
    await w.db.prepare("INSERT INTO tracked_repos (name, added_by, added_at, pipeline) VALUES (?, 'op', ?, 1)").run(repo, T0);
    await w.db.prepare("INSERT INTO item_state (repo, number, kind, state, goal, wait_kind, wait_ref, wait_since, merge_head, merge_mode, merge_queued_at, updated_at) VALUES (?, ?, 'pr', 'waiting', 'merge', 'ci', ?, ?, 'h', 'direct', ?, ?)").run(repo, i + 1, `queue:${repo}`, T0, T0, T0);
  }
  const passOf = (late: boolean) => async (): Promise<string[]> => {
    const passed: string[] = [];
    const merge = { run: async (_db: unknown, repo: string) => { passed.push(repo); await new Promise((r) => setTimeout(r, 1)); return { events: [], batches: [] }; } } as never;
    await mergeStep(w.db, T1, { querier: null, merge }, { timeUp: async () => late });
    return passed;
  };
  const late = await passOf(true)();
  assert.ok(late.length <= MERGE_PASSES_AT_ONCE && late.length < repos.length, `${late.length} of ${repos.length} repos passed once time was up`);
  assert.equal(await mergeWork(w.db, T1, { queues: true, ci: false }), true);
  const all = await passOf(false)();
  assert.deepEqual([...all].sort(), repos, "with time left every due repo is passed");
});

test("a row a running merge job stamps before a status pass and commits after it still gets its status comment from the next pass", async () => {
  const w = await setup(2);
  const at = (min: number): string => new Date(Date.parse(T1) + min * 60_000).toISOString();
  await w.db.prepare("INSERT INTO jobs (step, params, requested_by, requested_at, state, started_at) VALUES ('merge', '{}', 'core', ?, 'running', ?)").run(at(0), at(0));
  // The first pass queues every candidate's comment.
  assert.ok((await statusStep(w.db, at(2))).did >= 2);
  await w.db.prepare("DELETE FROM effects").run();
  // The merge job's change of PR 1, stamped at minute 1, committed after the pass of minute 2; then the job ends.
  await w.db.prepare("UPDATE item_state SET updated_at = ? WHERE repo = 'app' AND number = 1").run(at(1));
  await w.db.prepare("UPDATE jobs SET state = 'done', ended_at = ? WHERE step = 'merge'").run(at(3));
  await statusStep(w.db, at(4));
  assert.deepEqual(await w.rows("SELECT number FROM effects WHERE kind = 'status-comment'"), [{ number: 1 }], "PR 1's comment is queued again, PR 2's row did not change");
});

test("the schedule queues a merge job for a merge wake, and a status job once a merge job that acted has ended", async () => {
  const w = await setup(0);
  const at = Date.parse(T1);
  await enqueue(w.db, [{ item: { repo: "app", number: 1 }, as: null, key: "leave-merge:app#1:h1:t", kind: "leave-merge", head: "h1" }], AT);
  const live = async (): Promise<string[]> => (await w.rows("SELECT step FROM jobs WHERE state IN ('queued', 'running')")).map((r) => String(r.step));
  await scheduleCore(w.db, at, "v1");
  assert.ok((await live()).includes("merge"), "the wake queues a merge job");
  assert.ok(!(await live()).includes("effects") && !(await live()).includes("status"), `no effects or status job: ${(await live()).join(", ")}`);
  await w.db.prepare("UPDATE jobs SET state = 'done', started_at = ?, ended_at = ?, acted = 1 WHERE step = 'merge'").run(AT, AT);
  await scheduleCore(w.db, at + 1000, "v1");
  assert.ok((await live()).includes("status"), "the merge job's end queues a status job");
  await w.db.prepare("UPDATE jobs SET state = 'done', started_at = ?, ended_at = ? WHERE step = 'status'").run(AT, AT);
  await scheduleCore(w.db, at + 2000, "v1");
  assert.ok(!(await live()).includes("status"), "no second status job for the same merge job");
});

test("a status job is due for an acting merge job behind a newer one, a cancelled one, a failed status job after a minute, and a row change", async () => {
  const w = await setup(1);
  const base = Date.parse(T1);
  const iso = (ms: number): string => new Date(base + ms).toISOString();
  const status = async () => (await loadLastJobPerStep(w.db, ["status"])).get("status");
  const add = async (step: string, state: string, at: number) => w.db.prepare("INSERT INTO jobs (step, params, requested_by, requested_at, state, started_at, ended_at, acted) VALUES (?, '{}', 'core', ?, ?, ?, ?, 0)").run(step, iso(at), state, iso(at), iso(at + 100));
  // A status job at 1 s; its newest merge job acted nothing, but an older one that ended after the request acted.
  await add("status", "done", 1000);
  await w.db.prepare("UPDATE item_state SET updated_at = ?").run(iso(0));
  assert.equal(await statusDue(w.db, base + 2000, await status()), false, "nothing changed since the status job");
  await add("merge", "done", 900);
  await w.db.prepare("UPDATE jobs SET acted = 2, ended_at = ? WHERE step = 'merge'").run(iso(1500));
  await add("merge", "done", 1600);
  assert.equal(await statusDue(w.db, base + 3000, await status()), true, "an acting merge job hidden behind a newer one still counts");
  await w.db.prepare("DELETE FROM jobs WHERE step = 'merge'").run();
  await add("merge", "cancelled", 1600);
  assert.equal(await statusDue(w.db, base + 3000, await status()), true, "a cancelled merge job may have changed rows");
  await w.db.prepare("DELETE FROM jobs WHERE step = 'merge'").run();
  // A row changed after the status job's request: due once a minute has passed since it.
  await w.db.prepare("UPDATE item_state SET updated_at = ?").run(iso(2000));
  assert.equal(await statusDue(w.db, base + 3000, await status()), false, "a row change alone waits for the minute");
  assert.equal(await statusDue(w.db, base + 62_000, await status()), true, "a row change queues a status job after the minute");
  // A failed status job is tried again after a minute.
  await w.db.prepare("UPDATE item_state SET updated_at = ?").run(iso(0));
  await w.db.prepare("UPDATE jobs SET state = 'failed' WHERE step = 'status'").run();
  assert.equal(await statusDue(w.db, base + 3000, await status()), false);
  assert.equal(await statusDue(w.db, base + 62_000, await status()), true);
});

/**
 * Repo "app" with PRs 1..n queued as setup() has them, approved by a maintainer, whose final review covers each head, in a repo
 * with a workspace environment: next() keeps each in the queue after the train tells it its place, so a later pass sees it again.
 */
async function queuedSetup(n: number): Promise<World> {
  const w = await setup(n);
  await w.db.prepare("UPDATE item_state SET approved_by = 'maint' WHERE repo = 'app'").run();
  for (let i = 1; i <= n; i++) {
    await w.db.prepare(`INSERT INTO tasks (repo, number, kind, scope, pushes, trigger, head_at_start, state, outcome, created_at, ended_at)
      VALUES ('app', ?, 'review', 'final', 0, '{}', ?, 'done', 'replied', ?, ?)`).run(i, `${i}`.padEnd(40, "a"), T0, T0);
  }
  await createEnv(w.db, { id: "pods", label: "Pods", kind: "kubernetes", slots: 2, settings: { image: "autocraft:test" } }, "op");
  return w;
}

/**
 * The train's outside world for the real merge pass (runQueue and the train, src/merge/adapter.ts): the default branch head reads,
 * nothing else does, so no car is built, the close rule waits (the clock is at the PRs' approval) and every queued PR is told its
 * place, as a `car-place` event.
 */
function trainDeps(): TrainDeps {
  const ci: CarCi = {
    start: async () => ({ ok: false, error: "not in this test" }),
    read: async () => { throw new Error("not in this test"); },
    failing: async () => [],
    rerunFailed: async () => "used" as const,
    cancel: async () => true,
    close: async () => {},
    tipGreen: async () => ({ green: false, why: "not in this test", pending: true }),
  };
  return {
    exec: async () => ({ code: 1, stdout: "", stderr: "not in this test" }), querier: {} as Querier, now: () => new Date(T0), root: tmpdir("effects-job-git"),
    mainHead: async () => "m".repeat(40), ci,
  };
}

/** The real merge pass as mergeStep's merge dep; `told` counts the `car-place` events it applies, by PR number. */
function trainMerge(): MergeAdapter & { told: Map<number, number> } {
  const train = trainDeps();
  const told = new Map<number, number>();
  const counted = (apply: ApplyMergeEvent): ApplyMergeEvent => async (e) => {
    if (e.kind === "car-place") told.set(e.item.number, (told.get(e.item.number) ?? 0) + 1);
    await apply(e);
  };
  return { told, run: (db, repo, job, apply, o) => runQueue(db, repo, job, { train, log: () => {}, ...(apply ? { apply: counted(apply) } : {}), ...(o?.timeUp ? { timeUp: o.timeUp } : {}) }) };
}

const total = (m: ReadonlyMap<number, number>): number => [...m.values()].reduce((a, b) => a + b, 0);

const noWrites = async () => ({ ok: true as const, result: null });

/**
 * The statements each event of a merge pass adds, from runs at two sizes: the real pass over `size` queued PRs, each told its
 * place, as a job runs it (in a settings snapshot that sees the job's own writes), its events applied as mergeStep applies them,
 * inside a pass's shared reads (`inPass`) or each on its own.
 */
async function perEvent(inPass: boolean): Promise<number> {
  const statements = async (size: number): Promise<number> => {
    forgetTold();
    const w = await queuedSetup(size);
    const merge = trainMerge();
    const apply: ApplyMergeEvent = async (e) => { await emit(w.db, { item: e.item, at: AT, kind: "merge-event", event: e }); };
    const pass = () => merge.run(w.db, "app", { id: 0, resumes: 0 }, apply);
    const { stats } = await w.db.meter(() => withSettingsSnapshot(w.db, () => (inPass ? withSharedReads(w.db, pass) : pass()), undefined, { watchWrites: true }));
    assert.equal(total(merge.told), size, "every queued PR is told its place");
    return stats.statements;
  };
  const small = await statements(3), large = await statements(8);
  return (large - small) / (8 - 3);
}

test("a merge pass's events share the repo-wide reads: each costs fewer statements than the same event outside a pass", async () => {
  const inside = await perEvent(true), outside = await perEvent(false);
  assert.ok(inside < outside, `statements per event: ${inside} inside a pass, ${outside} outside one`);
});

test("a merge pass started before its time is up stops between places, and later jobs tell each PR its place once", async () => {
  const n = 6, k = 2;
  const w = await queuedSetup(n);
  const merge = trainMerge();
  await mergeStep(w.db, AT, { querier: null, merge, send: noWrites }, { timeUp: async () => total(merge.told) >= k });
  const first = total(merge.told);
  assert.ok(first >= k && first < n, `the pass stops once its time is up: ${first} of ${n} places told, time up after ${k}`);
  assert.equal(await mergeWork(w.db, AT, { queues: true, ci: false }), true, "the repo's queue keeps the next job due");

  // Jobs whose time is up before their passes start still tell a place each, until every PR has heard its place.
  for (let job = 0; job < n && total(merge.told) < n; job++) {
    const before = total(merge.told);
    await mergeStep(w.db, AT, { querier: null, merge, send: noWrites }, { timeUp: async () => true });
    assert.ok(total(merge.told) > before, "a pass that starts after the job's time is up tells a place");
  }
  await mergeStep(w.db, AT, { querier: null, merge, send: noWrites }, { timeUp: async () => false });
  assert.deepEqual([...merge.told].sort(([a], [b]) => a - b), Array.from({ length: n }, (_, i) => [i + 1, 1]), "each PR's place is told once");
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
