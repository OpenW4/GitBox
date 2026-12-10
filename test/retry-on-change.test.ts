// A failed pipeline job runs again only once what its failure depends on changed (src/runner/retry-on.ts).
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { failureBackoff } from "../src/runner/autopilot.ts";
import { releaseFaults } from "../src/runner/core-health.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { SCRATCH } from "./scratch.ts";

const NOW = Date.parse("2026-12-10T12:00:00Z");
const minAgo = (m: number) => new Date(NOW - m * 60_000).toISOString();

async function seed(runs: { step: string; repo: string; state: "done" | "failed"; m: number; error?: string; items?: number }[]) {
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "retry-on-")), "m.db"));
  for (const r of runs) {
    await db.run(db.k.insertInto("jobs").values({ step: r.step, params: JSON.stringify({ repo: r.repo }), requested_by: "pipeline", requested_at: minAgo(r.m), state: r.state, started_at: minAgo(r.m), ended_at: minAgo(r.m), error: r.error ?? null, repo: r.repo, items: r.items ?? 0 }));
  }
  return db;
}

test("a failure waits while what it depends on is unchanged and runs again once it changes", async () => {
  // A failure that names nothing, past the bounded series: hours later it still waits, for new code, which ends it.
  const unknown = await seed([...[300, 290, 280, 270, 260, 250].map((m) => ({ step: "verify", repo: "app", state: "failed" as const, m, error: "the reply could not be read" }))]);
  const w = await failureBackoff(unknown, "verify", NOW, { repo: "app" });
  assert.equal(w?.until, null);
  assert.match(w?.waitsFor ?? "", /new code/);
  await releaseFaults(unknown, "v2", minAgo(5));
  assert.equal(await failureBackoff(unknown, "verify", NOW, { repo: "app" }), null);

  // A rate limit waits for the time it named, however many tries were made.
  const limited = await seed([{ step: "classify-new", repo: "app", state: "failed", m: 1, error: `rate limited; retry at ${minAgo(-30)}` }]);
  assert.equal((await failureBackoff(limited, "classify-new", NOW, { repo: "app" }))?.until, NOW + 30 * 60_000);
  assert.equal(await failureBackoff(limited, "classify-new", NOW + 31 * 60_000, { repo: "app" }), null);

  // A layer that failed past the series waits until it is seen working: a later pipeline job that succeeded.
  const layer = await seed([...[300, 290, 280, 270, 260, 250].map((m) => ({ step: "verify", repo: "app", state: "failed" as const, m, error: "GitHub: fetch failed" }))]);
  assert.match((await failureBackoff(layer, "verify", NOW, { repo: "app" }))?.waitsFor ?? "", /network layer/);
  await layer.run(layer.k.insertInto("jobs").values({ step: "embed", params: "{}", requested_by: "pipeline", requested_at: minAgo(2), state: "done", started_at: minAgo(2), ended_at: minAgo(2), repo: "other" }));
  assert.equal(await failureBackoff(layer, "verify", NOW, { repo: "app" }), null);

  // A job stopped at its deadline after it handled items goes on at once; one that handled nothing waits.
  const progressed = await seed([{ step: "verify", repo: "app", state: "failed", m: 1, error: "stopped: ran past 20 min", items: 3 }]);
  assert.equal(await failureBackoff(progressed, "verify", NOW, { repo: "app" }), null);
  const idle = await seed([{ step: "verify", repo: "app", state: "failed", m: 1, error: "stopped: ran past 20 min" }]);
  assert.ok((await failureBackoff(idle, "verify", NOW, { repo: "app", fp: "changed" }))?.until);
});
