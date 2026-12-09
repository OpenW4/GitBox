// The round-trip budget of a page of item events (src/item/events.ts applyPage, src/item/reduce.ts reduceBatch): the events a
// write committed reach the reducer together, and a page of comments that change nothing costs one facts load for the page,
// however many items it holds within one chunk of the facts load (FACTS_CHUNK; the budget measures 100 items, below it).
// Beside test/reduce-batch-cost.test.ts, whose worlds it shares.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { FACTS_CHUNK } from "../../src/data/item/facts-query.ts";
import { emitOn } from "../../src/item/events.ts";
import { installFactsDeps, shadowFacts } from "../../src/item/facts.ts";
import { comments, range, setup } from "../helpers/core-cost.ts";
import { expectBudget } from "./budget.ts";

// The budget counts one way's statements: the shadow check loads the facts both ways and is left off here.
shadowFacts(null);

afterEach(() => { installFactsDeps({}); });

for (const way of ["loaders", "one"] as const) test(`a page of quiet comments costs one facts load at a hundred items as at one (${way})`, async () => {
  await expectBudget(`event page (${way})`, async (k) => {
    const w = await setup(k, way);
    // A first page warms the caches, as a running service has them.
    await w.db.write(() => emitOn(w.db, comments(range(1, k), 1, "warm")));
    const events = comments(range(1, k), 1, "a");
    return {
      db: w.db, file: w.file,
      warm: async (on) => await on.write(() => emitOn(on, comments(range(1, k), 1, "warm-measured"))),
      run: async (on) => {
        await on.write(() => emitOn(on, events));
        assert.deepEqual(await w.rows("SELECT id FROM item_event_inbox"), [], "every event of the page was applied");
      },
    };
  }, { perUnit: 0, chunk: FACTS_CHUNK });
});
