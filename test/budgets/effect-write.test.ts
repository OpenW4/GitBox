// The round-trip budget of the outbox's writes (src/effects/outbox.ts runOutbox): due merge checks of queued PRs, read a page of
// due rows at a time, each claimed, guarded, audited and settled around its GitHub call. A round reads the grant's switches and
// rows and books the write budget once; what each write adds on main today (its claim, the identity it is made as, the audit
// row before the call, its finish with the settle after it, and what the check is wanted for) is the budget per unit. Merge
// checks, not comments: GitHub's pace of content writes (src/github/write.ts PACE_PER_MINUTE) holds back a hundred comments.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { Exec } from "../../src/github/exec.ts";
import { installEffectWriters, runOutbox } from "../../src/effects/outbox.ts";
import { installFactsDeps } from "../../src/item/facts.ts";
import { queueMergeCheckEffects, writeMergeCheck } from "../../src/merge/check.ts";
import { setup } from "../helpers/queue-world.ts";
import { T1 } from "../world-db.ts";
import { asJob, expectBudget } from "./budget.ts";

/** T1 as the service writes times: the outbox moves its `now` on as it runs and compares times as text, milliseconds included. */
const AT = new Date(T1).toISOString();
/** The due rows one round of the outbox reads (runOutbox's default limit). */
const PAGE = 50;
/** Statements each further check adds on main today. */
const PER_WRITE = 10;
/**
 * Round trips each further check may add on Postgres: what it sends on SQLite, BEGIN and COMMIT included, and the writer lock of
 * each of its two write transactions. A Postgres run that measures it lowers this to its count.
 */
const TRIPS_PER_WRITE = 18;

afterEach(() => { installFactsDeps({}); installEffectWriters({}); });

/** A fake GitHub that creates every check run. */
let runs = 0;
const exec: Exec = async () => ({ code: 0, stdout: JSON.stringify({ id: ++runs }), stderr: "" });

test("the outbox's writes cost a fixed amount per write, and a fixed amount per page of due rows", async () => {
  await expectBudget("effect write", async (k) => {
    const w = await setup(k);
    installEffectWriters({ "merge-check": (db, e, row) => writeMergeCheck(db, e, row, { exec, mint: async () => "installation-token" }) });
    assert.equal(await queueMergeCheckEffects(w.db, AT), k);
    return { db: w.db, file: w.file, run: async (on) => assert.equal((await asJob(on, () => runOutbox(on, AT))).sent, k, "every check is created") };
  }, { perUnit: PER_WRITE, tripsPerUnit: TRIPS_PER_WRITE, chunk: PAGE });
});
