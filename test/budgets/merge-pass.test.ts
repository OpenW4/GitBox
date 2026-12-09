// The round-trip budget of one repo's merge pass, as the merge job runs it (src/runner/core-steps.ts mergeStep): the real pass
// (runQueue and the train, src/merge/adapter.ts) over the PRs waiting in the repo's queue, inside the pass's shared reads, its
// `car-place` events applied together (applyPlaces). No car forms, so every queued PR is told its place.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { installFactsDeps } from "../../src/item/facts.ts";
import { forgetTold } from "../../src/merge/train/pass.ts";
import { mergeStep } from "../../src/runner/core-steps.ts";
import { queuedSetup, trainMerge } from "../helpers/queue-world.ts";
import { T1 } from "../world-db.ts";
import { asJob, expectBudget } from "./budget.ts";

/** T1 as the service writes times. */
const AT = new Date(T1).toISOString();
/** Statements each further queued PR adds on main today. */
const PER_PR = 0;

afterEach(() => { installFactsDeps({}); forgetTold(); });

const noWrites = async () => ({ ok: true as const, result: null });

test("one repo's merge pass costs a fixed amount per queued PR it tells its place", async () => {
  await expectBudget("merge pass", async (k) => {
    forgetTold();
    const w = await queuedSetup(k);
    const merge = trainMerge();
    return {
      db: w.db, file: w.file,
      run: async (on) => {
        await asJob(on, () => mergeStep(on, AT, { querier: null, merge, send: noWrites }));
        assert.deepEqual([...merge.told.values()], Array.from({ length: k }, () => 1), "every queued PR is told its place once");
      },
    };
  }, { perUnit: PER_PR });
});
