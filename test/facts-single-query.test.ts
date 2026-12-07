// The single facts statement (src/data/item/facts-query.ts) must give the same facts as the loaders it stands for: each load here
// reads both ways in one snapshot (src/item/facts.ts shadowFacts) and compares what gather read and the facts assembled from it, over
// random histories through the core and over a fixture with the rarely filled rows.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { assertSameLoads, installFactsDeps, loadFactsMany, shadowFacts } from "../src/item/facts.ts";
import { runHistory } from "./sim/property.ts";
import { T0, T1, world, type World } from "./world-db.ts";

let current: World[] = [];
afterEach(() => { for (const w of current) w.close(); current = []; shadowFacts(null); installFactsDeps({}); });

/** Installs a shadow check that records each difference (a throw inside the core would only fail the step). */
function recordDiffs(): string[] {
  const diffs: string[] = [];
  shadowFacts((a, b) => { try { assertSameLoads(a, b); } catch (e) { diffs.push((e as Error).message); } });
  return diffs;
}

for (const [seed, train] of [[3, false], [4, false], [7, false], [12, false], [21, true], [26, true]] as const) {
  test(`history ${seed}${train ? " on the train" : ""}: both ways load the same facts`, async () => {
    const diffs = recordDiffs();
    const r = await runHistory(seed, { train });
    assert.ok(r.moves > 0, "the history ran");
    assert.deepEqual([...new Set(diffs)], []);
  });
}

test("both ways load the same facts for the rows few items have", async () => {
  const w = await (await world()).repo();
  current.push(w);
  installFactsDeps({ sensitive: async () => [], readHead: async () => ({ kind: "skip", why: "not read in this test" }) });
  const run = (sql: string, ...args: (string | number | null)[]) => w.db.prepare(sql).run(...args);
  const head = (n: number) => `${n}`.padEnd(40, "a");
  // PR 1: approved, carried from another author's PR, in an active batch, ejected from a car at its head, with more than 500 tasks.
  await w.pr(1, { head: head(1), author: "carrier", ci: "failure" });
  await run(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, approved_via, carried_from, tries_since, updated_at)
    VALUES ('app', 1, 'pr', 'working', 'merge', 'Op', ?, 'github', ?, ?, ?)`, T0, JSON.stringify({ item: { repo: "app", number: 9 }, author: "origin" }), T0, T0);
  await run("INSERT INTO repo_permissions (login, repo, permission, checked_at) VALUES ('op', 'app', 'write', ?)", T0);
  await run("INSERT INTO comments (repo, number, id, kind, author, created_at, body) VALUES ('app', 1, 'C1', 'comment', 'origin', ?, 'Still needed.')", T0);
  await run("INSERT INTO comments (repo, number, id, kind, author, created_at, body) VALUES ('app', 1, 'C2', 'comment', 'carrier', ?, 'Carried.')", T0);
  const batch = Number(((await w.db.prepare(`INSERT INTO merge_batches (repo, branch, state, base_sha, commit_sha, created_at, updated_at)
    VALUES ('app', 'car-1', 'building', 'b0', 'c1', ?, ?) RETURNING id`).get(T0, T0)) as { id: number | string }).id);
  await run("INSERT INTO merge_batch_prs (batch_id, number, head_oid, position) VALUES (?, 1, ?, 0)", batch, head(1));
  await run("INSERT INTO merge_ejections (repo, number, head, batch_id, at, source, reason) VALUES ('app', 1, ?, ?, ?, 'trace', 'broke the build')", head(1), batch, T1);
  await run("INSERT INTO landing_refusals (repo, number, head, why, detail, at) VALUES ('app', 1, ?, 'push-denied', 'protected', ?)", head(1), T0);
  await run("INSERT INTO ci_run_approvals (repo, number, head_oid, runs, approved, failed, checked_at) VALUES ('app', 1, ?, '[]', '[]', '{}', ?)", head(1), T0);
  await run("INSERT INTO own_pushes (repo, number, from_oid, to_oid, action, at) VALUES ('app', 1, 'f0', ?, 'fixup-push', ?)", head(1), T0);
  for (let i = 0; i < 520; i++) {
    await run(`INSERT INTO tasks (repo, number, kind, pushes, trigger, head_at_start, state, outcome, tries, created_at, ended_at)
      VALUES ('app', 1, ?, 1, '{}', ?, 'done', 'failed', 1, ?, ?)`, i % 2 ? "ci-fix" : "update", i % 3 ? head(1) : "f0", T0, T0);
  }
  await run("UPDATE tasks SET pushed_head = ? WHERE repo = 'app' AND number = 1 AND kind = 'update' AND head_at_start = 'f0'", head(1));
  // PR 2 pins PR 1 in its manifest (a dependant of PR 1); issue 3 is implemented by PR 2.
  await w.pr(2, { head: head(2) });
  await run("INSERT INTO item_state (repo, number, kind, state, updated_at) VALUES ('app', 2, 'pr', 'idle', ?)", T0);
  await run("INSERT INTO item_links (repo, number, on_repo, on_number, source, head, pin, at) VALUES ('app', 2, 'app', 1, 'manifest', ?, 'p1', ?)", head(2), T0);
  await w.issue(3);
  await run("INSERT INTO item_state (repo, number, kind, state, goal, pr_number, updated_at) VALUES ('app', 3, 'issue', 'working', 'merge', 2, ?)", T0);
  const keys = [1, 2, 3].map((number) => ({ repo: "app", number }));
  const diffs = recordDiffs();
  const facts = await loadFactsMany(w.db, keys, T1);
  assert.equal(facts.size, 3, "every item has facts");
  assert.deepEqual(diffs, []);
});
