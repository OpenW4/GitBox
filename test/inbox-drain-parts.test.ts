// The inbox drain applies a stored re-check in parts (src/item/events.ts drainInbox): a drain that reaches its job's deadline keeps
// where it got to on the event's row, and the next drain goes on from there without stepping an item again.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { RecheckEvent } from "../src/item/contract.ts";
import { addInbox } from "../src/data/item/inbox.ts";
import { drainInbox } from "../src/item/events.ts";
import { installFactsDeps } from "../src/item/facts.ts";
import { T0, T1, world } from "./world-db.ts";

afterEach(() => installFactsDeps({}));

test("a drain past its deadline keeps its place in a re-check, and the next drain goes on from there", async () => {
  const w = await (await world()).repo();
  installFactsDeps({ sensitive: async () => [], readHead: async () => ({ kind: "skip", why: "not read in this test" }) });
  await w.db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1')").run();
  // Six PRs held by the repo's switch, which has been turned on again: the re-check moves each of them on.
  for (let i = 1; i <= 6; i++) {
    await w.pr(i, { head: `${i}`.padEnd(40, "a"), author: `dev${i}` });
    await w.db.prepare(`INSERT INTO item_state (repo, number, kind, state, wait_kind, wait_ref, wait_since, wait_detail, updated_at)
      VALUES ('app', ?, 'pr', 'waiting', 'paused', 'switch:app', ?, ?, ?)`).run(i, T0, JSON.stringify({ by: "switch" }), T0);
  }
  const event: RecheckEvent = { kind: "switch-changed", repo: "app", at: T0, keys: [{ kind: "paused", ref: "switch:app" }] };
  // Stored by a commit whose process died before applying it: its lease ran out at T0.
  await addInbox(w.db, [event], T0, T0);
  const held = async () => (await w.rows("SELECT number FROM item_state WHERE state = 'waiting' AND wait_kind = 'paused' ORDER BY number")).map((r) => Number(r.number));

  // The job's slice runs out after the drain started the row and stepped three of its items.
  let asked = 0;
  assert.equal(await drainInbox(w.db, T1, undefined, { timeUp: async () => ++asked > 4 }), 0, "the re-check is not done yet");
  assert.deepEqual(await held(), [4, 5, 6], "the first three items were stepped");
  const [kept] = await w.rows("SELECT resume_after, next_at FROM item_event_inbox");
  assert.equal(kept?.resume_after, "app#3", "the row keeps where the part got to");
  assert.ok(String(kept?.next_at) <= T1, "and is due again at once");

  // The next drain steps only the items left: its deadline is asked once for the row and once before each of those.
  let again = 0;
  assert.equal(await drainInbox(w.db, T1, undefined, { timeUp: async () => (again++, false) }), 1);
  assert.equal(again, 1 + 3, "no item of the first part is stepped again");
  assert.deepEqual(await held(), []);
  assert.deepEqual(await w.rows("SELECT id FROM item_event_inbox"), [], "the applied re-check's row is deleted");
  w.close();
});
