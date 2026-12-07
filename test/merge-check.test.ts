// AutoCraft's own "AutoCraft merge" check (src/merge/check.ts): in a repo whose merge check is on, it goes up as success on the exact
// head right before AutoCraft's merge call, a check that cannot be posted holds the merge for a later try, and GitHub's refusal for
// our own required check is never taken for a rule only a person can satisfy.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { Exec } from "../src/github/exec.ts";
import type { ExecResult } from "../src/github/exec.ts";
import { AUTO_RULE, type View } from "../src/item/contract.ts";
import { installFactsDeps } from "../src/item/facts.ts";
import { next } from "../src/item/next.ts";
import { queueMergeCheckEffects, SUCCESS_GRACE_MS, wantedCheck, writeMergeCheck } from "../src/merge/check.ts";
import { loadMergeCheck, saveMergeCheck, type MergeCheckRow } from "../src/data/merge/index.ts";
import type { EffectRow } from "../src/effects/contract.ts";
import { dueEffects } from "../src/data/effects/index.ts";
import { outboxBatch } from "../src/effects/outbox.ts";
import { T0, T1, world, type World } from "./world-db.ts";

let current: World | null = null;
afterEach(() => { current?.close(); current = null; installFactsDeps({}); });

const HEAD = "c0ffee".padEnd(40, "1");
type Call = { what: "check" | "merge"; args: string[]; body?: { name?: string; head_sha?: string; status?: string; conclusion?: string } };

/** Tracked repo "app" with its merge check on and PR #1 queued for a direct merge at HEAD, the item core on. */
async function setup(): Promise<World> {
  const w = (current = await (await world()).repo());
  installFactsDeps({ sensitive: async () => [] });
  await w.pr(1, { head: HEAD });
  await w.db.prepare("UPDATE items SET base_ref = 'main' WHERE repo = 'app' AND number = 1").run();
  await w.db.prepare(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, accepted_head, wait_kind, wait_ref, wait_since, merge_head, merge_mode, merge_queued_at, updated_at)
    VALUES ('app', 1, 'pr', 'waiting', 'merge', ?, ?, ?, 'ci', 'queue:app', ?, ?, 'direct', ?, ?)`).run(AUTO_RULE, T0, HEAD, T0, HEAD, T0, T0);
  await w.db.prepare(`INSERT INTO tasks (repo, number, kind, scope, pushes, trigger, head_at_start, state, outcome, created_at, ended_at)
    VALUES ('app', 1, 'review', 'final', 0, '{}', ?, 'done', 'replied', ?, ?)`).run(HEAD, T0, T0);
  await w.db.prepare("UPDATE item_state SET wait_detail = ? WHERE repo = 'app' AND number = 1").run(JSON.stringify({ head: HEAD, running: 0, total: 1 }));
  await w.db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1'), ('merge_check:app', 'on')").run();
  return w;
}

const created = (id: number): ExecResult => ({ code: 0, stdout: JSON.stringify({ id }), stderr: "" });

test("a queued item's check is in progress at its head, and an item put on hold completes it neutral", async () => {
  const w = await setup();
  const calls: Call[] = [];
  const exec: Exec = async (_cmd, args, opts) => { calls.push({ what: "check", args, body: JSON.parse(opts?.input ?? "{}") as Call["body"] }); return created(80); };
  const sendDue = async () => {
    const rows = await w.db.prepare("SELECT id, payload FROM effects WHERE kind = 'merge-check' AND state = 'pending' ORDER BY id").all() as { id: number; payload: string }[];
    for (const r of rows) {
      await writeMergeCheck(w.db, JSON.parse(r.payload), { id: r.id } as EffectRow, { exec, mint: async () => "installation-token" });
      await w.db.prepare("UPDATE effects SET state = 'done' WHERE id = ?").run(r.id);
    }
    return rows.length;
  };
  assert.equal(await queueMergeCheckEffects(w.db, T1), 1);
  await sendDue();
  assert.equal(calls[0]?.body?.status, "in_progress");
  assert.equal(calls[0]?.body?.head_sha, HEAD);
  assert.equal(await queueMergeCheckEffects(w.db, T1), 0, "nothing new to write while nothing changed");

  // In a car of the merge train: the check names the car and its CI left instead of the item's place in the line.
  await w.db.prepare("UPDATE item_state SET wait_ref = 'batch:5', wait_detail = ? WHERE repo = 'app' AND number = 1").run(JSON.stringify({ head: HEAD, running: 1, total: 2, batch: 5, car: { index: 1, of: 2, minutesLeft: 15 } }));
  assert.equal(await queueMergeCheckEffects(w.db, T1), 1);
  await sendDue();
  assert.equal(calls[1]?.body?.status, "in_progress");
  assert.match(String((calls[1]?.body as { output?: { title?: string } } | undefined)?.output?.title), /Car 1 in the merge train: about 15 minutes of CI left/);

  await w.db.prepare(`UPDATE item_state SET state = 'parked', parked_kind = 'hold', parked_by = 'mira', parked_at = ?, wait_kind = NULL, wait_ref = NULL, wait_since = NULL, wait_detail = NULL,
    merge_head = NULL, merge_mode = NULL, merge_queued_at = NULL WHERE repo = 'app' AND number = 1`).run(T1);
  assert.equal(await queueMergeCheckEffects(w.db, T1), 1);
  await sendDue();
  const held = calls[2]!;
  assert.ok(held.args.some((a) => a.endsWith("/check-runs/80")), "the run in progress is completed, not left beside a new one");
  assert.equal(held.body?.conclusion, "neutral", "a held item no longer shows as in the queue, and a neutral check is not a pass AutoCraft gave");
});

/** PRs 2..n queued beside PR #1 in "app", as setup() queues #1. */
async function queueMore(w: World, n: number): Promise<void> {
  for (let i = 2; i <= n; i++) {
    const head = `${i}`.padEnd(40, "a");
    await w.pr(i, { head });
    await w.db.prepare(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, accepted_head, wait_kind, wait_ref, wait_since, wait_detail, merge_head, merge_mode, merge_queued_at, updated_at)
      VALUES ('app', ?, 'pr', 'waiting', 'merge', ?, ?, ?, 'ci', 'queue:app', ?, ?, ?, 'direct', ?, ?)`).run(i, AUTO_RULE, T0, head, T0, JSON.stringify({ head, running: 0, total: 1 }), head, T0, T0);
  }
}

const statementsOf = async (w: World, fn: () => Promise<unknown>): Promise<number> => (await w.db.meter(fn)).stats.statements;

test("a merge check pass does no work per queued PR where no repo has the check on, nor where no row changed since its mark", async () => {
  const counts: { off: number; still: number }[] = [];
  for (const n of [1, 6]) {
    const w = await setup();
    await queueMore(w, n);
    await w.db.prepare("DELETE FROM settings WHERE key = 'merge_check:app'").run();
    let queued = -1;
    const off = await statementsOf(w, async () => { queued = await queueMergeCheckEffects(w.db, T1, { changedSince: T0, items: [] }); });
    assert.equal(queued, 0);
    await w.db.prepare("INSERT INTO settings (key, value) VALUES ('merge_check:app', 'on')").run();
    assert.equal(await queueMergeCheckEffects(w.db, T1), n, "the first pass queues every queued PR's check");
    const still = await statementsOf(w, async () => { queued = await queueMergeCheckEffects(w.db, T1, { changedSince: T1, items: [] }); });
    assert.equal(queued, 0);
    counts.push({ off, still });
    current?.close(); current = null;
  }
  assert.equal(counts[1]!.off, counts[0]!.off, "with the check off everywhere, more queued PRs cost no more reads");
  assert.equal(counts[1]!.still, counts[0]!.still, "with no row changed since the mark, more queued PRs cost no more reads");
});


test("a check sent in an outbox run's batch is the check sent alone, also for an item that left the queue after it was queued", async () => {
  const posted = async (inBatch: boolean): Promise<Call["body"][]> => {
    const w = await setup();
    await queueMore(w, 3);
    const calls: Call[] = [];
    const exec: Exec = async (_cmd, args, opts) => { calls.push({ what: "check", args, body: JSON.parse(opts?.input ?? "{}") as Call["body"] }); return created(80 + calls.length); };
    const sendDue = async (): Promise<void> => {
      const rows = await dueEffects(w.db, T1, 50);
      const batch = outboxBatch(rows);
      for (const r of rows) {
        if (r.effect.kind !== "merge-check") continue;
        await writeMergeCheck(w.db, r.effect, r, { exec, mint: async () => "installation-token", ...(inBatch && { batch }) });
        await w.db.prepare("UPDATE effects SET state = 'done' WHERE id = ?").run(r.id);
      }
    };
    assert.equal(await queueMergeCheckEffects(w.db, T1), 3);
    await sendDue();
    // #2 moves into a car, then goes on hold before its write is sent: the write completes its check neutral.
    await w.db.prepare("UPDATE item_state SET wait_ref = 'batch:5', wait_detail = ? WHERE repo = 'app' AND number = 2").run(JSON.stringify({ head: "2".padEnd(40, "a"), running: 1, total: 2, batch: 5, car: { index: 1, of: 2, minutesLeft: 15 } }));
    assert.equal(await queueMergeCheckEffects(w.db, T1), 1);
    await w.db.prepare(`UPDATE item_state SET state = 'parked', parked_kind = 'hold', parked_by = 'mira', parked_at = ?, wait_kind = NULL, wait_ref = NULL, wait_since = NULL, wait_detail = NULL,
      merge_head = NULL, merge_mode = NULL, merge_queued_at = NULL WHERE repo = 'app' AND number = 2`).run(T1);
    await sendDue();
    current?.close(); current = null;
    return calls.map((c) => c.body);
  };
  const alone = await posted(false);
  assert.equal(alone.length, 4);
  assert.equal(alone[3]?.conclusion, "neutral");
  assert.deepEqual(await posted(true), alone);
});

const people = { startedBy: null, approvedBy: null, heldBy: null, answeredBy: null };
type CheckView = NonNullable<Parameters<typeof wantedCheck>[0]["view"]>;
const viewOf = (state: View["state"], label: View["label"], more: Partial<CheckView> = {}): CheckView => ({ state, label, public: "", goal: null, people, queue: null, ...more });

test("a success left open on an item that is not merged goes back in progress at the commit it was posted on, never straight to neutral", () => {
  const OLD = "0ld".padEnd(40, "0");
  const row: MergeCheckRow = { repo: "app", number: 1, head: OLD, checkId: "70", status: "success", text: "AutoCraft's merge train lands this commit", final: false, updatedAt: T0 };
  const cases: [string, CheckView, boolean][] = [
    ["not approved", viewOf("idle", "Not started"), true],
    ["on hold", viewOf("parked", "On hold", { people: { ...people, heldBy: "mira" } }), true],
    ["closed", viewOf("closed", "Closed"), true],
    ["the check off", viewOf("waiting", "Waiting", { goal: "merge", people: { ...people, approvedBy: "mira" } }), false],
    ["still queued at a newer head", viewOf("waiting", "Waiting", { goal: "merge", people: { ...people, approvedBy: "mira" }, queue: { place: 1, of: 1, batch: null } }), true],
  ];
  for (const [what, view, on] of cases) {
    const want = wantedCheck({ on, view, head: HEAD, row });
    assert.equal(want?.status, "in_progress", what);
    assert.equal(want?.head, OLD, `${what}: on the commit whose success would let a merge through`);
    assert.equal(want?.final, false, what);
    assert.match(want?.text ?? "", /Not merged yet/, what);
  }
  const merged = wantedCheck({ on: true, view: viewOf("merged", "Merged"), head: OLD, row });
  assert.equal(merged?.status, "success", "a merged item keeps its success");
  assert.equal(merged?.final, true);
});

/** Sends the pending merge-check writes through `exec`: a write that throws is marked failed, as an outbox that gave up on it. */
async function sendAll(w: World, exec: Exec, at: string): Promise<number> {
  const rows = await w.db.prepare("SELECT id, payload FROM effects WHERE kind = 'merge-check' AND state = 'pending' ORDER BY id").all() as { id: number; payload: string }[];
  for (const r of rows) {
    let state = "done";
    try { await writeMergeCheck(w.db, JSON.parse(r.payload), { id: r.id } as EffectRow, { exec, mint: async () => "installation-token", now: () => new Date(at) }); } catch { state = "failed"; }
    await w.db.prepare("UPDATE effects SET state = ? WHERE id = ?").run(state, r.id);
  }
  return rows.length;
}

/** A success row on PR `number` at `head` as a landing posts it right before its push, written at `at`. */
const leftSuccess = (w: World, number: number, head: string, at: string) =>
  saveMergeCheck(w.db, { repo: "app", number, head, checkId: "70", status: "success", text: "AutoCraft's merge train lands this commit", final: false, updatedAt: at });

const before = (ms: number): string => new Date(Date.parse(T1) - ms).toISOString();

test("a success whose reopen failed is put back in progress by a later sweep, until a write goes through", async () => {
  const w = await setup();
  // Written after the item's row last changed: only the left success makes the repo due.
  await leftSuccess(w, 1, HEAD, before(SUCCESS_GRACE_MS * 2));
  const calls: Call[] = [];
  let fail = true;
  const exec: Exec = async (_cmd, args, opts) => {
    calls.push({ what: "check", args, body: JSON.parse(opts?.input ?? "{}") as Call["body"] });
    return fail ? { code: 1, stdout: "", stderr: "HTTP 502: Bad Gateway" } : created(81);
  };
  assert.equal(await queueMergeCheckEffects(w.db, T1, { sweep: true, items: [] }), 1, "the sweep finds the success left open");
  await sendAll(w, exec, T1);
  assert.equal((await loadMergeCheck(w.db, "app", 1))?.status, "success", "the failed write leaves the success");
  fail = false;
  assert.equal(await queueMergeCheckEffects(w.db, T1, { sweep: true, items: [] }), 1, "the next sweep tries again");
  await sendAll(w, exec, T1);
  const last = calls.at(-1)!;
  assert.equal(last.body?.status, "in_progress");
  assert.equal(last.body?.conclusion, undefined);
  assert.equal(last.body?.head_sha, HEAD);
  assert.equal((await loadMergeCheck(w.db, "app", 1))?.status, "in_progress");
  assert.equal(await queueMergeCheckEffects(w.db, T1, { sweep: true, items: [] }), 0, "nothing is left for the sweep");
});

test("a car's integration PR with a success left on its tip is put back in progress by the sweep, not completed neutral, and a fresh success is left to its landing", async () => {
  const TIP = "7e1".padEnd(40, "7");
  for (const fresh of [false, true]) {
    const w = await setup();
    await w.pr(901, { head: TIP });
    await w.db.prepare("INSERT INTO item_state (repo, number, kind, state, updated_at) VALUES ('app', 901, 'pr', 'idle', ?)").run(T0);
    await leftSuccess(w, 901, TIP, before(fresh ? SUCCESS_GRACE_MS / 5 : SUCCESS_GRACE_MS * 2));
    // #1's check is already written: only the car PR's success can make the repo due.
    await saveMergeCheck(w.db, { repo: "app", number: 1, head: HEAD, checkId: "60", status: "in_progress", text: "#1 in line", final: false, updatedAt: T1 });
    const calls: Call[] = [];
    const exec: Exec = async (_cmd, args, opts) => { calls.push({ what: "check", args, body: JSON.parse(opts?.input ?? "{}") as Call["body"] }); return created(82); };
    await queueMergeCheckEffects(w.db, T1, { sweep: true, items: [] });
    await sendAll(w, exec, T1);
    const car = calls.filter((c) => c.body?.head_sha === TIP);
    if (fresh) {
      assert.deepEqual(car, [], "a success just posted is not swept: its landing is about to push");
      assert.equal((await loadMergeCheck(w.db, "app", 901))?.status, "success");
    } else {
      assert.equal(car.length, 1);
      assert.equal(car[0]!.body?.status, "in_progress");
      assert.equal(car[0]!.body?.conclusion, undefined, "not completed neutral");
      assert.equal((await loadMergeCheck(w.db, "app", 901))?.status, "in_progress");
    }
    current?.close(); current = null;
  }
});

test("the sweep takes a left success back with both switches off, and a held item's reason follows at the next sweep", async () => {
  const w = await setup();
  await w.db.prepare(`UPDATE item_state SET state = 'parked', parked_kind = 'hold', parked_by = 'mira', parked_at = ?, wait_kind = NULL, wait_ref = NULL, wait_since = NULL, wait_detail = NULL,
    merge_head = NULL, merge_mode = NULL, merge_queued_at = NULL WHERE repo = 'app' AND number = 1`).run(T0);
  await leftSuccess(w, 1, HEAD, before(SUCCESS_GRACE_MS * 2));
  await w.pipeline(false);
  await w.db.prepare("UPDATE tracked_repos SET pipeline = 0 WHERE name = 'app'").run();
  const calls: Call[] = [];
  const exec: Exec = async (_cmd, args, opts) => { calls.push({ what: "check", args, body: JSON.parse(opts?.input ?? "{}") as Call["body"] }); return created(83); };
  await queueMergeCheckEffects(w.db, T1, { sweep: true, items: [] });
  await sendAll(w, exec, T1);
  assert.deepEqual(calls.map((c) => c.body?.status), ["in_progress"], "taking back its own success needs no switch");

  await w.pipeline(true);
  await w.db.prepare("UPDATE tracked_repos SET pipeline = 1 WHERE name = 'app'").run();
  await queueMergeCheckEffects(w.db, T1, { sweep: true, items: [] });
  await sendAll(w, exec, T1);
  assert.equal(calls.at(-1)!.body?.conclusion, "neutral", "no later change of a row is needed for the reason");
});

test("a success on a commit that landed is not taken back, and a PR queued at a newer head gets its check there", async () => {
  const LANDED = "1a4d".padEnd(40, "4");
  for (const how of ["the train's car", "the mirror shows it merged", "the PR moved while it landed"] as const) {
    const w = await setup();
    const number = how === "the PR moved while it landed" ? 1 : 901;
    if (number === 901) {
      await w.pr(901, { head: LANDED });
      await w.db.prepare("INSERT INTO item_state (repo, number, kind, state, updated_at) VALUES ('app', 901, 'pr', 'idle', ?)").run(T0);
      await saveMergeCheck(w.db, { repo: "app", number: 1, head: HEAD, checkId: "60", status: "in_progress", text: "#1 in line", final: false, updatedAt: T1 });
    }
    if (how === "the mirror shows it merged") await w.db.prepare("UPDATE items SET state = 'MERGED' WHERE repo = 'app' AND number = 901").run();
    else await w.db.prepare("INSERT INTO merge_batches (repo, branch, state, base_sha, commit_sha, created_at, updated_at) VALUES ('app', 'integration-app-1', 'merged', ?, ?, ?, ?)").run(HEAD, LANDED, T0, T0);
    await leftSuccess(w, number, LANDED, before(SUCCESS_GRACE_MS * 2));
    const calls: Call[] = [];
    const exec: Exec = async (_cmd, args, opts) => { calls.push({ what: "check", args, body: JSON.parse(opts?.input ?? "{}") as Call["body"] }); return created(84); };
    for (const scope of [{ changedSince: T0, items: [] }, { sweep: true, items: [] }]) {
      await queueMergeCheckEffects(w.db, T1, scope);
      await sendAll(w, exec, T1);
    }
    assert.deepEqual(calls.filter((c) => c.body?.head_sha === LANDED), [], how);
    if (number === 1) assert.deepEqual(calls.map((c) => [c.body?.head_sha, c.body?.status]), [[HEAD, "in_progress"]], how);
    else assert.equal((await loadMergeCheck(w.db, "app", 901))?.status, "success", how);
    current?.close(); current = null;
  }
});
