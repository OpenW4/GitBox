// The effects job (src/runner/core-steps.ts effectsStep, src/effects/outbox.ts runOutbox): a status comment or a merge check costs
// a fixed handful of statements whatever the number sent in one run, and a job whose time is up leaves the writes and merge passes
// it did not reach to the next job, which sends each of them once.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { Exec } from "../src/github/exec.ts";
import { AUTO_RULE } from "../src/item/contract.ts";
import { installFactsDeps } from "../src/item/facts.ts";
import { queueMergeCheckEffects, writeMergeCheck } from "../src/merge/check.ts";
import { queueStatusEffects, writeStatusComment } from "../src/prstatus/write.ts";
import { EFFECTS_AT_ONCE, enqueue, installEffectWriters, runOutbox } from "../src/effects/outbox.ts";
import { effectsStep, effectsWork, MERGE_PASSES_AT_ONCE } from "../src/runner/core-steps.ts";
import { applyPlaces, type PlaceEvent } from "../src/item/place.ts";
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

test("a pass's queue places cost a fixed number of statements, and each queued PR's wait holds its new place", async () => {
  const head = (i: number) => `${i}`.padEnd(40, "a");
  const placesOf = (n: number, until: string): PlaceEvent[] => Array.from({ length: n }, (_, i) => ({ kind: "car-place", item: { repo: "app", number: i + 1 }, head: head(i + 1), place: { in: "queue", wait: { kind: "pace", until } } }));
  const { large } = await expectFlat(async (size) => {
    const w = await setup(size);
    return { db: w.db, run: async () => assert.deepEqual(await applyPlaces(w.db, placesOf(size, T1), AT), []) };
  }, 3, 8, { perEffect: 0 });
  assert.ok(large.statements <= 8, `${large.statements} statements for 8 places`);

  // Through the effects job: the pass's places reach each row's wait; a car place for a PR that waits in the queue is the reducer's.
  const w = await setup(3);
  const later = new Date(Date.parse(T1) + 60_000).toISOString();
  const lines = async () => Number((await w.db.prepare("SELECT COUNT(*) AS n FROM item_events").get())!.n);
  const before = await lines();
  const merge = { run: async (_db: unknown, _repo: string, _job: unknown, apply: (e: unknown) => Promise<void>) => {
    for (const e of placesOf(3, later)) await apply(e);
    return { events: [], batches: [] };
  } } as never;
  await effectsStep(w.db, AT, { querier: null, merge, send: async () => ({ ok: true, result: null }) });
  const waits = await w.rows("SELECT number, wait_ref, wait_detail FROM item_state ORDER BY number");
  assert.deepEqual(waits.map((r) => [r.wait_ref, JSON.parse(String(r.wait_detail)).close]), [1, 2, 3].map(() => ["queue:app", { kind: "pace", until: later }]));
  assert.equal(await lines(), before, "a place the queue wait already holds writes no history line");
  const car: PlaceEvent = { kind: "car-place", item: { repo: "app", number: 1 }, head: head(1), place: { in: "car", car: 7, index: 1, of: 1, minutesLeft: null } };
  assert.deepEqual(await applyPlaces(w.db, [car], AT), [car]);
});
