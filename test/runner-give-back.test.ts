// A Task Runner that keeps giving its bound calls back cools off; a busy one keeps its calls and is not counted. One refreshing its
// login or holding for its reserve until a known time keeps them until then, and the model queue names that wait. A turn whose
// runner stays full until its queue limit goes back without counting as an infra failure.
import assert from "node:assert/strict";
import { queryDb } from "../src/db/query-db.ts";
import { dropSnapshotCache } from "../src/data/runners/snapshot-cache.ts";
import { DROP_DEDUPE_MS, DROP_LIMIT } from "../src/remote/cooloff.ts";
import { GIVE_BACK_AFTER_MS, giveBackCheck } from "../src/runner/core-route.ts";
import { both, NOW, seedCall, seedRunners } from "./data/runners-helpers.ts";
import { createToken } from "../src/dash/mcp/tokens.ts";
import { awaitCall, enqueueCall } from "../src/remote/calls.ts";
import { allocation, GivenBackError, WaitLimitError } from "../src/agents/call.ts";
import { CALL_WAIT_LIMIT } from "../src/data/jobs/index.ts";
import { resetTries, retryRule } from "../src/task/retry.ts";
import { GIVEN_BACK } from "../src/task/contract.ts";
import { parseStatus, storeStatus } from "../src/remote/helpers.ts";
import { queueView } from "../src/remote/queue-view.ts";
import { noteRoomSeen } from "../src/data/runners/calls-queue.ts";
import { unlease } from "../src/data/runners/calls-unlease.ts";

both("giveBackCheck: repeated not-ready give-backs cool the runner's credential off; a busy runner's waiting call is not given back", async ({ db }) => {
  const q = queryDb(db);
  const [notReady, busy] = await seedRunners(db, 2);
  await q.run(q.k.updateTable("main.remote_helpers").set({ readiness: "failing" }).where("token_id", "=", notReady!));
  // u1's one slot runs a call, so it is full.
  await q.run(q.k.updateTable("main.remote_helpers").set({ slots: 1 }).where("token_id", "=", busy!));
  await seedCall(db, { state: "leased", tokenId: busy!, userLogin: "u1", tier: "top" });
  const cooloff = async (token: number) => q.get(q.k.selectFrom("main.remote_runner_cooloffs").select(["until", "reason"]).where("token_id", "=", token));

  for (let i = 0; i < DROP_LIMIT; i++) {
    const at = NOW + i * (DROP_DEDUPE_MS + 60_000), back = at + GIVE_BACK_AFTER_MS;
    await q.run(q.k.updateTable("main.remote_helpers").set({ reported_at: back }).where("token_id", "in", [notReady!, busy!]));
    await q.run(q.k.updateTable("main.remote_calls").set({ heartbeat_at: back }).where("state", "=", "leased"));
    dropSnapshotCache(db);
    const gone = giveBackCheck(db, "u0", "org/b", "top"), full = giveBackCheck(db, "u1", "org/b", "top");
    assert.equal(await gone(at), null);
    assert.match((await gone(back)) ?? "", /not-ready/);
    await gone.gaveBack(1000 + i, back);
    assert.equal(await full(at), null);
    assert.equal(await full(back), null, "a busy runner keeps its call");
    assert.equal(full.unable(), false);
  }
  const c = await cooloff(notReady!);
  assert.ok(c && Number(c.until) > NOW, "the runner that kept giving calls back is cooling off");
  assert.match(c.reason ?? "", /gave its calls back .*not ready/);
  assert.equal(await cooloff(busy!), undefined, "the busy runner is not");
});

both("giveBackCheck: a turn on a runner refreshing its login or holding for its reserve until a known time waits for it, up to the hold limit", async ({ db }) => {
  const q = queryDb(db);
  const HOLD = 30 * 60_000, MIN = 60_000, at = NOW, iso = (ms: number) => new Date(ms).toISOString();
  const [refresh, quota, quotaOpen, quotaLong, failing] = await seedRunners(db, 5);
  const set = async (token: number, o: { readiness: string; until?: number | null; idle?: number }) =>
    await q.run(q.k.updateTable("main.remote_helpers").set({ readiness: o.readiness, until: o.until == null ? null : iso(o.until), ...(o.idle !== undefined && { idle_claim_at: o.idle }) }).where("token_id", "=", token));
  const reported = async (ms: number) => {
    await q.run(q.k.updateTable("main.remote_helpers").set({ reported_at: ms }).where("token_id", "in", [refresh!, quota!, quotaOpen!, quotaLong!, failing!]));
    dropSnapshotCache(db);
  };
  await set(refresh!, { readiness: "login-refresh", until: at + 10 * MIN });
  await set(quota!, { readiness: "quota-held", until: at + 10 * MIN });
  await set(quotaOpen!, { readiness: "quota-held", until: null });
  await set(quotaLong!, { readiness: "quota-held", until: at + 3 * HOLD });
  await set(failing!, { readiness: "failing", until: at + 5 * MIN });
  await reported(at);
  const check = (login: string) => giveBackCheck(db, login, "org/b", "top", "slots", HOLD);
  const [r, h, open, long, notReady] = ["u0", "u1", "u2", "u3", "u4"].map(check);
  const late = at + GIVE_BACK_AFTER_MS;
  for (const c of [r!, h!, open!, long!, notReady!]) assert.equal(await c(at, 0), null);

  // An end within the hold limit keeps the call past the give-back wait; no end, an end past the limit or another readiness does not.
  assert.equal(await r!(late, GIVE_BACK_AFTER_MS), null, "a login refresh with a known end keeps the call");
  assert.equal(r!.holding(), true);
  assert.equal(await h!(late, GIVE_BACK_AFTER_MS), null, "a usage hold with a known end keeps the call");
  assert.equal(h!.holding(), true);
  assert.match((await open!(late, GIVE_BACK_AFTER_MS)) ?? "", /quota-held/, "a usage hold with no known end gives the call back");
  assert.equal(open!.holding(), false);
  assert.match((await long!(late, GIVE_BACK_AFTER_MS)) ?? "", /quota-held/, "a usage hold that ends past the limit gives the call back");
  assert.match((await notReady!(late, GIVE_BACK_AFTER_MS)) ?? "", /not-ready/, "a runner that is not ready gives the call back as before");

  // At the hold limit the call goes back at once.
  assert.match((await r!(late + 1000, HOLD)) ?? "", /login-refresh/, "the hold ends at the limit");
  assert.equal(r!.holding(), false);

  // An end that passes without the runner taking calls again starts the give-back wait there.
  const end = at + 10 * MIN;
  await reported(end);
  assert.equal(await h!(end + 15_000, 10 * MIN), null, "just past the end the give-back wait has only started");
  assert.equal(h!.holding(), false);
  assert.match((await h!(end + GIVE_BACK_AFTER_MS + 15_000, 12 * MIN)) ?? "", /quota-held/, "the give-back wait from the end");

  // A runner that is ready again ends the hold: the call stays for it.
  const ready = check("u0");
  await reported(late);
  assert.equal(await ready(late, GIVE_BACK_AFTER_MS), null);
  assert.equal(ready.holding(), true);
  await set(refresh!, { readiness: "ready", until: null, idle: late + 3 * MIN });
  await reported(late + 3 * MIN);
  assert.equal(await ready(late + 3 * MIN, GIVE_BACK_AFTER_MS + 3 * MIN), null);
  assert.equal(ready.holding(), false);
  assert.equal(ready.unable(), false, "the runner takes calls again");
});

both("giveBackCheck: a runner that stops taking calls during a hold, or a hold that starts at the limit, gives the call back by the 2-minute rule", async ({ db }) => {
  const q = queryDb(db);
  const HOLD = 30 * 60_000, MIN = 60_000, at = NOW, iso = (ms: number) => new Date(ms).toISOString();
  const [first, second] = await seedRunners(db, 2);
  const set = async (token: number, o: { readiness: string; until?: number | null }) => {
    await q.run(q.k.updateTable("main.remote_helpers").set({ readiness: o.readiness, until: o.until == null ? null : iso(o.until) }).where("token_id", "=", token));
    dropSnapshotCache(db);
  };
  const reported = async (ms: number) => {
    await q.run(q.k.updateTable("main.remote_helpers").set({ reported_at: ms, idle_claim_at: ms }).where("token_id", "in", [first!, second!]));
    dropSnapshotCache(db);
  };
  const check = (login: string) => giveBackCheck(db, login, "org/b", "top", "slots", HOLD);

  // A hold with a known end, then the runner is paused: the 2 minutes count from the pause, not from the old end.
  await set(first!, { readiness: "login-refresh", until: at + 10 * MIN });
  await reported(at);
  const paused = check("u0");
  assert.equal(await paused(at, 0), null);
  assert.equal(paused.holding(), true);
  await set(first!, { readiness: "paused" });
  await reported(at + MIN);
  assert.equal(await paused(at + MIN, MIN), null, "just paused");
  assert.equal(paused.holding(), false);
  assert.match((await paused(at + MIN + GIVE_BACK_AFTER_MS, MIN + GIVE_BACK_AFTER_MS)) ?? "", /not-ready/, "given back 2 minutes after the pause, long before the old end");

  // A call 29 minutes in the queue whose runner then holds with no known end: the 2-minute rule, not an instant give-back.
  const late = at + 29 * MIN;
  await set(second!, { readiness: "ready" });
  await reported(late);
  const open = check("u1");
  assert.equal(await open(late, 29 * MIN), null);
  await set(second!, { readiness: "quota-held", until: null });
  await reported(late + 2 * MIN);
  assert.equal(await open(late + 2 * MIN, 31 * MIN), null, "the hold has just begun");
  assert.match((await open(late + 2 * MIN + GIVE_BACK_AFTER_MS, 31 * MIN + GIVE_BACK_AFTER_MS)) ?? "", /quota-held/);
});

both("a bound call whose runner holds for its usage limit until a known time names that wait", async ({ db }) => {
  const q = queryDb(db);
  await q.run(q.k.insertInto("main.access").values({ login: "olga", role: "operator" }));
  const tokenId = (await createToken(db, "olga", "helper", { kind: "runner" })).row.id;
  const status = async (extra: Record<string, unknown>) => await storeStatus(db, tokenId, "olga", parseStatus({ slots: 2, busy: 0, harness: "claude", models: { top: "opus" }, reserve: { fiveHour: 0, weekly: 0 }, ...extra }));
  await status({ readiness: "quota-held" });
  const id = await enqueueCall(db, { promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", askedModel: "opus", items: [{ repo: "photocraft", number: 1 }], level: 0, maxAttempts: 1, forLogin: "olga", boundSlot: true,
    bundle: { promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", timeoutSeconds: 3600, maxTurns: null, stdin: "x", system: null, mounts: [], mcpServers: [], keepSession: false, hints: {} } });
  const why = async () => (await queueView(db, Date.now(), true)).calls.find((c) => c.id === id)?.why.text ?? "";

  assert.match(await why(), /not ready/, "a usage hold with no known end: the runner is not ready");
  await status({ readiness: "quota-held", until: new Date(Date.now() + 20 * 60_000).toISOString() });
  const held = await why();
  assert.match(held, /olga's Task Runner \(usage limit until \d\d:\d\d UTC\)/, "the hold and when it ends");
  assert.doesNotMatch(held, /not ready/);
});

both("a turn whose bound runner stays full until its queue limit is given back and retried at once; one whose runner had room ends at the wait limit naming its state", async ({ db }) => {
  const q = queryDb(db);
  const HOLD = 30 * 60_000, LIMIT = 5 * 60_000, poll = allocation.pollMs;
  allocation.pollMs = 10;
  try {
    const [fullToken, roomy] = await seedRunners(db, 2);
    // Fresh in real time, since awaitCall reads Date.now(): u0's one slot runs another call, u1 has room and claims nothing.
    const fresh = async () => {
      const now = Date.now();
      await q.run(q.k.updateTable("main.remote_helpers").set({ reported_at: now, idle_claim_at: now }).where("token_id", "=", roomy!));
      await q.run(q.k.updateTable("main.remote_helpers").set({ reported_at: now }).where("token_id", "=", fullToken!));
      await q.run(q.k.updateTable("main.remote_calls").set({ heartbeat_at: now, leased_at: now - 5000 }).where("state", "=", "leased"));
      dropSnapshotCache(db);
    };
    await q.run(q.k.updateTable("main.remote_helpers").set({ slots: 1 }).where("token_id", "=", fullToken!));
    await seedCall(db, { state: "leased", tokenId: fullToken!, userLogin: "u0", tier: "top" });
    const turn = async (login: string) => {
      const id = await enqueueCall(db, { promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", askedModel: "opus", items: [{ repo: "org/b", number: 1 }], level: 0, maxAttempts: 1, forLogin: login, boundSlot: true,
        bundle: { promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", timeoutSeconds: 3600, maxTurns: null, stdin: "x", system: null, mounts: [], mcpServers: [], keepSession: false, hints: {} } });
      // It has waited past the limit already.
      await q.run(q.k.updateTable("main.remote_calls").set({ queued_ms: LIMIT + 60_000 }).where("id", "=", id));
      return id;
    };
    const ended = async (id: number) => q.get(q.k.selectFrom("main.remote_calls").select(["state", "error"]).where("id", "=", id));

    // The full runner: the call goes back, uncounted, and the try is retried at once with the infra count unchanged.
    await fresh();
    const busyCall = await turn("u0");
    const busy = giveBackCheck(db, "u0", "org/b", "top", "slots", HOLD);
    const e = await awaitCall(db, busyCall, { log: () => {}, maxWaitMs: LIMIT, giveBack: busy }).then(() => null, (x: unknown) => x);
    assert.ok(e instanceof GivenBackError, `given back, not ${String(e)}`);
    assert.match(e.message, /u0's Task Runner stayed full/);
    assert.equal(busy.full(), true);
    const row = await ended(busyCall);
    assert.equal(row?.state, "failed");
    assert.match(row?.error ?? "", /^given back: /);
    assert.equal(await q.get(q.k.selectFrom("main.remote_runner_cooloffs").select("token_id").where("token_id", "=", fullToken!)), undefined, "a full runner does not cool off");
    const tries = { ...resetTries("h1", null), infra: 3 }, at = new Date().toISOString();
    const d = retryRule(tries, { end: "infra", layer: "runner", error: `${GIVEN_BACK} ${e.message}` }, at);
    assert.ok(d.type === "backoff" && d.until === at && d.infraFailures === tries.infra, JSON.stringify(d));

    // The runner with room that did not take it: the wait limit, naming its state.
    await fresh();
    const roomCall = await turn("u1");
    const ok = giveBackCheck(db, "u1", "org/b", "top", "slots", HOLD);
    const w = await awaitCall(db, roomCall, { log: () => {}, maxWaitMs: LIMIT, giveBack: ok }).then(() => null, (x: unknown) => x);
    assert.ok(w instanceof WaitLimitError, `the wait limit, not ${String(w)}`);
    assert.ok(w.message.startsWith(CALL_WAIT_LIMIT));
    assert.match(w.message, /u1's runner: ok/);
    assert.equal(ok.full(), false);

    // A person's own-lane call uses no slots: at full slots it is never judged full, so it ends at the wait limit, not given back.
    await fresh();
    const ownCall = await turn("u0");
    const own = giveBackCheck(db, "u0", "org/b", "top", "own", HOLD);
    const o = await awaitCall(db, ownCall, { log: () => {}, maxWaitMs: LIMIT, giveBack: own }).then(() => null, (x: unknown) => x);
    assert.ok(o instanceof WaitLimitError, `the wait limit, not ${String(o)}`);
    assert.match(o.message, /u0's runner: ok/);
    assert.equal(own.full(), false);
  } finally {
    allocation.pollMs = poll;
  }
});

both("a turn whose runner had room before its job parked ends at the wait limit naming its state, not as stayed full; one full in both runs is still given back", async ({ db }) => {
  const q = queryDb(db);
  const HOLD = 30 * 60_000, LIMIT = 5 * 60_000, poll = allocation.pollMs;
  allocation.pollMs = 10;
  try {
    const [fullToken, roomy] = await seedRunners(db, 2);
    // Fresh in real time, since awaitCall reads Date.now(): u0's one slot runs another call; u1 claims nothing while it has room.
    const fresh = async (u1Idle: boolean) => {
      const now = Date.now();
      await q.run(q.k.updateTable("main.remote_helpers").set({ reported_at: now, ...(u1Idle && { idle_claim_at: now }) }).where("token_id", "=", roomy!));
      await q.run(q.k.updateTable("main.remote_helpers").set({ reported_at: now }).where("token_id", "=", fullToken!));
      await q.run(q.k.updateTable("main.remote_calls").set({ heartbeat_at: now, leased_at: now - 5000 }).where("state", "=", "leased"));
      dropSnapshotCache(db);
    };
    await q.run(q.k.updateTable("main.remote_helpers").set({ slots: 1 }).where("token_id", "=", fullToken!));
    await seedCall(db, { state: "leased", tokenId: fullToken!, userLogin: "u0", tier: "top" });
    const turn = async (login: string) => await enqueueCall(db, { promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", askedModel: "opus", items: [{ repo: "org/b", number: 1 }], level: 0, maxAttempts: 1, forLogin: login, boundSlot: true,
      bundle: { promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", timeoutSeconds: 3600, maxTurns: null, stdin: "x", system: null, mounts: [], mcpServers: [], keepSession: false, hints: {} } });
    const parked = new Error("parked");
    // Each run of the turn makes a fresh check, as turnCall does; the first parks its job while the call waits.
    const run = async (id: number, login: string, park: boolean) => {
      const check = giveBackCheck(db, login, "org/b", "top", "slots", HOLD);
      const out = await awaitCall(db, id, { log: () => {}, maxWaitMs: LIMIT, giveBack: check, ...(park && { park: async () => { throw parked; } }) }).then(() => null, (x: unknown) => x);
      return { check, out };
    };
    const pastLimit = async (id: number) => await q.run(q.k.updateTable("main.remote_calls").set({ queued_ms: LIMIT + 60_000 }).where("id", "=", id));

    await fresh(true);
    const roomCall = await turn("u1"), fullCall = await turn("u0");
    assert.equal((await run(roomCall, "u1", true)).out, parked, "u1 had room: the wait parks");
    assert.equal((await run(fullCall, "u0", true)).out, parked, "u0 is full: the wait parks");

    // u1 is full by the time the resumed runs reach the limit.
    await q.run(q.k.updateTable("main.remote_helpers").set({ slots: 1 }).where("token_id", "=", roomy!));
    await seedCall(db, { state: "leased", tokenId: roomy!, userLogin: "u1", tier: "top" });
    await pastLimit(roomCall);
    await pastLimit(fullCall);
    await fresh(false);

    const room = await run(roomCall, "u1", false);
    assert.ok(room.out instanceof WaitLimitError, `the wait limit, not ${String(room.out)}`);
    assert.ok(room.out.message.startsWith(CALL_WAIT_LIMIT));
    assert.match(room.out.message, /u1's runner: (busy|at-limit)/, "it names the state at the last look");
    assert.equal(room.check.full(), false, "the room seen before the park counts");
    assert.equal(await q.get(q.k.selectFrom("main.remote_runner_cooloffs").select("token_id").where("token_id", "=", roomy!)), undefined, "no cool-off");

    const stayed = await run(fullCall, "u0", false);
    assert.ok(stayed.out instanceof GivenBackError, `given back, not ${String(stayed.out)}`);
    assert.match(stayed.out.message, /u0's Task Runner stayed full/);
    assert.equal(await q.get(q.k.selectFrom("main.remote_runner_cooloffs").select("token_id").where("token_id", "=", fullToken!)), undefined, "a full runner does not cool off");
  } finally {
    allocation.pollMs = poll;
  }
});

both("the room a look saw is kept only while the call waits in the queue: a claim in between leaves it empty and a requeue clears it", async ({ db }) => {
  const q = queryDb(db);
  const stamp = async (id: number) => (await q.get(q.k.selectFrom("main.remote_calls").select("room_seen_at").where("id", "=", id)))!.room_seen_at;
  const [token] = await seedRunners(db, 1);
  const id = await seedCall(db, { tier: "top" });
  await noteRoomSeen(db, id, NOW);
  assert.notEqual(await stamp(id), null, "a queued call keeps the look");
  await q.run(q.k.updateTable("main.remote_calls").set({ state: "leased", token_id: token!, user_login: "u0", leased_at: NOW, heartbeat_at: NOW, lease_secret_hash: "h", room_seen_at: null }).where("id", "=", id));
  await noteRoomSeen(db, id, NOW + 1000);
  assert.equal(await stamp(id), null, "a look that raced the claim stamps nothing");
  await q.run(q.k.updateTable("main.remote_calls").set({ room_seen_at: NOW }).where("id", "=", id));
  assert.equal(await unlease(db, { id, runId: null, hash: "h" }, "released", NOW + 2000), true);
  assert.equal(await stamp(id), null, "a requeued call is judged afresh");
});
