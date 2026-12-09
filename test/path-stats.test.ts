// Per-path cost and queue age (src/db/path-meter.ts): the minute flush is one statement however many units ran, rows handed over
// by a job add to the host's, and a path whose queue age stays over its target warns and then fails health.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { Db } from "../src/db/index.ts";
import { queryDb } from "../src/db/query-db.ts";
import { flushPaths, mergePaths, metered, minuteOf, notePath, noteUnits, resetPathsForTests, takePaths } from "../src/db/path-meter.ts";
import { addStats, loadPathStats, timeRoundTrip } from "../src/data/jobs/index.ts";
import { both, withDb } from "./data/jobs-fixture.ts";
import type { Req } from "../src/dash/types.ts";

afterEach(() => resetPathsForTests());

const PATHS = ["commands", "rereads", "core-inbox"];

/** Runs `units` rounds of each path, each with one statement and one unit, then flushes them all inside a meter: the flush's statements. */
async function roundsThenFlush(db: Db, units: number): Promise<number> {
  for (const path of PATHS) {
    for (let i = 0; i < units; i++) {
      await metered(db, path, async () => {
        await timeRoundTrip(db);
        noteUnits(1, { ages: [i * 10], oldest: i * 20 });
      });
    }
  }
  return (await db.meter(() => flushPaths(db, { all: true }))).stats.statements;
}

both("the minute flush writes every path in one statement, the same for one unit as for many, and the rows count every unit", async (db) => {
  resetPathsForTests();
  const one = await roundsThenFlush(db, 1);
  const many = await roundsThenFlush(db, 300);
  assert.equal(many, one, "the flush costs the same however many units ran");
  assert.equal(one, 1);
  const rows = await loadPathStats(db, minuteOf(Date.now() - 5 * 60_000));
  const units = new Map<string, number>();
  for (const r of rows) units.set(r.scope, (units.get(r.scope) ?? 0) + r.units);
  assert.deepEqual([...units].sort(), PATHS.map((p) => [p, 301]).sort());
  assert.ok(rows.every((r) => r.statements >= r.units && r.queue_oldest_ms > r.queue_p95_ms), "each round's statement and the oldest age kept");
  return [one === many, [...units.values()]];
});

both("rows a job hands over add to the host's counts, and the larger p95 and oldest age win; a second flush of the minute does the same in the database", async (db) => {
  resetPathsForTests();
  const at = Date.parse("2026-01-01T10:00:30Z"), minute = minuteOf(at);
  // The job's process: what it measured, taken out as the IPC message carries it.
  notePath("core-inbox", { statements: 4, roundTrips: 2, ms: 3 }, { units: 2, ages: [90_000, 120_000], oldest: 200_000 }, at);
  const fromJob = JSON.parse(JSON.stringify(takePaths())) as unknown[];
  // The host's own round in the same minute, with smaller ages.
  notePath("core-inbox", { statements: 1, roundTrips: 1, ms: 1 }, { units: 1, ages: [5_000], oldest: 6_000 }, at);
  mergePaths([...fromJob, { scope: "x", minute: "not a minute", statements: 1, round_trips: 1, ms: 1, calls: 1 }]);
  await flushPaths(db, { all: true });
  // Another process's row for the same minute: the upsert adds the counters and keeps the larger ages.
  await addStats(db, [{ scope: "core-inbox", minute, statements: 1, round_trips: 0, ms: 0, calls: 1, units: 1, queue_p95_ms: 1_000, queue_oldest_ms: 500_000 }]);
  const [row] = await loadPathStats(db, minute);
  assert.ok(row);
  assert.equal(row.calls, 3, "every process's rounds");
  assert.equal(row.units, 4, "every process's units");
  assert.equal(row.statements, 6);
  assert.ok(row.queue_p95_ms >= 90_000, "the job's larger p95 wins over the host's and the other process's");
  assert.equal(row.queue_oldest_ms, 500_000, "the oldest age written for the minute");
  return row;
});

/** Path minutes of `scope` for the `n` minutes up to the last finished one, each with queue age `ageMs`. */
async function minutes(db: Db, scope: string, n: number, ageMs: number, nowMs: number): Promise<void> {
  await addStats(db, Array.from({ length: n }, (_, i) => ({
    scope, minute: minuteOf(nowMs - (i + 1) * 60_000), statements: 3, round_trips: 2, ms: 1, calls: 30, units: 2, queue_p95_ms: ageMs, queue_oldest_ms: 0,
  })));
}

test("a path whose queue age stays over its target warns after 5 minutes and fails after 15; under its target, or without one, it does not; failed webhook deliveries of the last hour warn by status", async () => {
  const { computeChecks } = await import("../src/health-checks.ts");
  await withDb("sqlite", async (db) => {
    const nowMs = Date.now();
    const check = async (id: string) => (await computeChecks(db, nowMs)).find((c) => c.id === id);
    await minutes(db, "commands", 2, 30_000, nowMs);
    assert.equal((await check("path-queue:commands"))?.state, "ok", "two minutes over the target are not yet a warning");
    await minutes(db, "commands", 6, 30_000, nowMs);
    const warn = await check("path-queue:commands");
    assert.equal(warn?.state, "warn");
    assert.match(warn.text, /commands: the queue age has been over its target/);
    await minutes(db, "commands", 16, 30_000, nowMs);
    assert.equal((await check("path-queue:commands"))?.state, "fail");
    // The latest minute back under the target ends the run.
    const q = queryDb(db);
    await q.run(q.k.updateTable("db_stats").set({ queue_p95_ms: 2_000 }).where("scope", "=", "commands").where("minute", "=", minuteOf(nowMs - 60_000)));
    assert.equal((await check("path-queue:commands"))?.state, "ok");
    // A path reported without a target has no queue-age check, however old its units.
    await minutes(db, "delivery-check", 16, 3_600_000, nowMs);
    assert.equal(await check("path-queue:delivery-check"), undefined);
    // Failed webhook deliveries of the last hour warn, counted by status; older ones do not.
    assert.equal((await check("webhook-failures"))?.state, "ok");
    const failed = (status: string, n: number, agoMs: number) => ({ scope: `webhook-failed:${status}`, minute: minuteOf(nowMs - agoMs), statements: 0, round_trips: 0, ms: 0, calls: 0, units: n });
    await addStats(db, [failed("502", 2, 5 * 60_000), failed("502", 1, 20 * 60_000), failed("403", 1, 5 * 60_000), failed("500", 4, 2 * 3_600_000)]);
    const hooks = await check("webhook-failures");
    assert.equal(hooks?.state, "warn");
    assert.equal(hooks.count, 4);
    assert.match(hooks.text, /3× 502, 1× 403/);
  });
});

const req = (role: "operator" | "viewer"): Req => ({
  method: "GET", path: "", params: {}, query: new URLSearchParams(), form: new URLSearchParams(),
  user: { login: role, role, canWrite: async () => false, canRead: async () => false }, csrf: "", nonce: "",
} as unknown as Req);

test("the monitor shows staff each path's cost and queue age, a path over its target marked, and the process lines; another reader gets neither", async () => {
  const [{ get }, { pathLines }] = await Promise.all([import("../src/dash/api/v2/monitor.ts"), import("../src/eval/monitor.ts")]);
  await withDb("sqlite", async (db) => {
    const nowMs = Date.now();
    await minutes(db, "commands", 3, 30_000, nowMs);
    await minutes(db, "dashboard", 3, 0, nowMs);
    await addStats(db, [{ scope: "process:runner", minute: minuteOf(nowMs - 60_000), statements: 0, round_trips: 0, ms: 0, calls: 1, loop_use: 250, idle_rtt_ms: 2 }]);
    const staff = await get(db, req("operator"));
    assert.ok(!staff.unread.includes("paths"));
    const commands = staff.paths?.find((p) => p.path === "commands");
    assert.ok(commands?.overTarget, "the latest minute is over the 10 s target");
    assert.ok(!staff.paths?.find((p) => p.path === "dashboard")?.overTarget);
    assert.deepEqual(staff.processes?.map((p) => [p.role, p.loopUse, p.idleRttMs]), [["runner", 0.25, 2]]);
    const text = pathLines(staff.paths!, staff.processes!, "since").join("\n");
    assert.match(text, /commands: 6 units in 90 rounds.*OVER TARGET/);
    assert.match(text, /process runner .*25% busy, idle round trip 2 ms/);
    const viewer = await get(db, req("viewer"));
    assert.equal(viewer.paths, null);
    assert.equal(viewer.processes, null);
  });
});
