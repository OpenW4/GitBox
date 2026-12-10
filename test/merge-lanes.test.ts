// The repos' merge lanes (src/data/merge/lanes.ts): who may claim a lane, and when it is due again after a pass.
import assert from "node:assert/strict";
import { test } from "node:test";
import { claimMergeLanes, finishMergeLane, keepMergeLane, loadMergeLanes, wakeMergeLane, wakeMergeLanes } from "../src/data/merge/index.ts";
import { enqueue } from "../src/effects/outbox.ts";
import { setup } from "./helpers/queue-world.ts";

const at = (min: number): string => new Date(Date.parse("2026-01-02T00:00:00Z") + min * 60_000).toISOString();
const KINDS = ["request-merge", "leave-merge"];

/** Repo "app" with PR 1 in its merge queue, its lane due at minute 0, and merge jobs 1 and 2 running. */
async function lanes() {
  const w = await setup(1);
  for (const id of [1, 2]) {
    await w.db.prepare("INSERT INTO jobs (id, step, params, requested_by, requested_at, state) VALUES (?, 'merge', '{}', 'core', ?, 'running')").run(id, at(0));
  }
  await wakeMergeLane(w.db, "app", at(0));
  const claim = (holder: number, min: number, o: { own?: boolean } = {}) =>
    claimMergeLanes(w.db, { holder, at: at(min), leaseUntil: at(min + 60), limit: 8, ...o }).then((l) => l.map((x) => x.repo));
  const finish = (holder: number, min: number, queued?: string[]) =>
    finishMergeLane(w.db, { repo: "app", holder, at: at(min), passMs: 1000, again: null, failed: false, pollAt: at(min + 1), ...(queued ? { queued } : {}) });
  const due = async () => (await loadMergeLanes(w.db)).find((l) => l.repo === "app")?.dueAt ?? null;
  const jobState = (id: number, state: string) => w.db.prepare("UPDATE jobs SET state = ? WHERE id = ?").run(state, id);
  return { w, claim, finish, due, jobState };
}

test("a lane is held while its holder job runs, whatever the time, and is free once that job stops or its lease runs out", async () => {
  const { w, claim, jobState } = await lanes();
  assert.deepEqual(await claim(1, 1), ["app"]);
  await wakeMergeLane(w.db, "app", at(2));
  assert.deepEqual(await claim(2, 30), [], "a running holder keeps its lane past the time a pass takes");
  assert.equal(await keepMergeLane(w.db, "app", 1, at(90)), true, "the holder still holds it before its push");
  await jobState(1, "queued");
  assert.deepEqual(await claim(2, 31), ["app"], "a holder sent back to the queue holds nothing");
  assert.equal(await keepMergeLane(w.db, "app", 1, at(95)), false, "the old holder learns it lost the lane before it pushes");
  await wakeMergeLane(w.db, "app", at(32));
  await jobState(1, "running");
  assert.deepEqual(await claim(1, 90), [], "job 2 holds the lane while it runs, within its lease");
  assert.deepEqual(await claim(1, 92), ["app"], "past the lease even a holder whose job still reads running is taken to be gone");
});

test("a job that resumed takes back its own lanes on its first claim, due or not, and no other job does", async () => {
  const { claim } = await lanes();
  assert.deepEqual(await claim(1, 1), ["app"]);
  assert.deepEqual(await claim(2, 2, { own: true }), [], "another job's first claim does not take a held lane");
  assert.deepEqual(await claim(1, 2), [], "a held lane is not due");
  assert.deepEqual(await claim(1, 2, { own: true }), ["app"], "the holder's first claim after a resume takes it back");
});

test("after a pass the lane is due at a wake that came during it, at once for a PR queued after its read, else at the poll", async () => {
  const { w, claim, finish, due } = await lanes();
  await claim(1, 1);
  await wakeMergeLane(w.db, "app", at(2));
  assert.equal(await finish(1, 3), at(2), "a wake during the pass keeps the lane due");
  await claim(1, 3);
  assert.equal(await finish(1, 4, []), at(4), "a PR queued after the pass read its queue makes the lane due at once");
  await claim(1, 4);
  const marks = (await w.rows("SELECT number, merge_head, merge_queued_at FROM item_state WHERE repo = 'app'")).map((r) => `${r.number}@${r.merge_head}@${r.merge_queued_at}`);
  assert.equal(await finish(1, 5, marks), at(6), "a queue the pass read whole waits for the poll");
  assert.equal(await due(), at(6));
});

test("a merge wake of a repo no longer tracked is settled, so it does not keep asking for merge jobs", async () => {
  const { w } = await lanes();
  await enqueue(w.db, [{ item: { repo: "gone", number: 1 }, as: null, key: "leave-merge:gone#1:h:t", kind: "leave-merge", head: "h" }], at(0));
  await wakeMergeLanes(w.db, KINDS, at(1), at(1));
  const left = await w.rows("SELECT state FROM effects WHERE repo = 'gone'");
  assert.deepEqual(left.map((r) => r.state), ["done"]);
});
