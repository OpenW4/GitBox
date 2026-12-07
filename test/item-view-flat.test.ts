// views() reads each of its inputs once for all the items it is asked for: a dozen items cost no more statements than two, with
// or without their history, and each view still shows what was seeded for its own item.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { views } from "../src/item/view.ts";
import type { ItemKey } from "../src/item/contract.ts";
import { expectFlat } from "./helpers/query-count.ts";
import { T0, world, type World } from "./world-db.ts";

let current: World[] = [];
afterEach(() => { for (const w of current) w.close(); current = []; });

const BREAK = { consumer: "texturecraft", uses: 2 };
const PLAN = { approach: "Read each input once.", files: [], tests: [], risks: [], size: "S" };

/**
 * Items 1..n of repo "app", issues (odd) and PRs (even) in turn. Each issue names the PR after it as its implementation, has a
 * done plan and an open question; each PR is idle with no goal and done full reviews at its head, the newer listing breaks on PR 2,
 * 6, 10 and none on the others. Issue 1 is working, its plan
 * task running, with an open run that holds a workspace. Every item has a history line.
 */
async function seed(n: number): Promise<World> {
  const w = await (await world()).repo();
  current.push(w);
  const run = (sql: string, ...args: (string | number | null)[]) => w.db.prepare(sql).run(...args);
  for (let i = 1; i <= n; i++) {
    if (i % 2) {
      await w.issue(i);
      await run("INSERT INTO item_state (repo, number, kind, state, goal, pr_number, started_by, started_at, started_via, updated_at) VALUES ('app', ?, 'issue', ?, 'implement', ?, 'op', ?, 'github', ?)",
        i, i === 1 ? "working" : "asking", i + 1, T0, T0);
      await run("INSERT INTO tasks (repo, number, kind, requested_by, requested_via, state, outcome, result, created_at, ended_at) VALUES ('app', ?, 'plan', 'op', 'github', 'done', 'replied', ?, ?, ?)",
        i, JSON.stringify({ summary: "planned", plan: PLAN }), T0, T0);
      await run("INSERT INTO questions (repo, number, kind, text, recommendation, cause, asked_at, inbox, state) VALUES ('app', ?, 'decision', 'Which way?', '[]', '{}', ?, '[\"op\"]', 'open')", i, T0);
    } else {
      await w.pr(i);
      await run("INSERT INTO item_state (repo, number, kind, state, updated_at) VALUES ('app', ?, 'pr', 'idle', ?)", i, T0);
      // Two full reviews at its head: the newer one's breaks are shown, on every other PR none.
      const review = "INSERT INTO tasks (repo, number, kind, scope, requested_by, requested_via, head_at_start, state, outcome, result, created_at, ended_at) VALUES ('app', ?, 'review', 'full', 'op', 'github', ?, 'done', 'replied', ?, ?, ?)";
      const said = [JSON.stringify({ summary: "reviewed" }), JSON.stringify({ summary: "reviewed", breaks: [BREAK] })];
      for (const result of i % 4 ? said : said.reverse()) await run(review, i, `sha${i}`, result, T0, T0);
    }
    await run("INSERT INTO item_events (repo, number, at, kind, actor, via, state_after, line) VALUES ('app', ?, ?, 'command', 'op', 'github', 'idle', ?)", i, T0, `line of ${i}`);
  }
  await run("INSERT INTO build_envs (id, label, kind, enabled, slots, key_hash, created_at) VALUES ('pods', 'Pods', 'remote', 1, 2, 'k', ?)", T0);
  const ws = await w.db.prepare("INSERT INTO workspaces (repo, base_sha, env_id, state, state_at, created_at, updated_at) VALUES ('app', 'b', 'pods', 'live', ?, ?, ?) RETURNING id").get(T0, T0, T0);
  const task = await w.db.prepare("INSERT INTO tasks (repo, number, kind, requested_by, requested_via, state, created_at) VALUES ('app', 1, 'plan', 'op', 'github', 'running', ?) RETURNING id").get(T0);
  await run("INSERT INTO task_runs (task_id, try, runner_login, claimed_at, workspace_id, turns, cost) VALUES (?, 1, 'lee', ?, ?, 0, 0)", Number(task!.id), T0, String(ws!.id));
  return w;
}

const keys = (n: number): ItemKey[] => Array.from({ length: n }, (_, i) => ({ repo: "app", number: i + 1 }));

for (const history of [true, false]) {
  test(`views() of a dozen items costs no more statements than of two (history ${history ? "on" : "off"})`, async () => {
    let shown: Awaited<ReturnType<typeof views>> = new Map();
    await expectFlat(async (size) => {
      const w = await seed(size);
      return { db: w.db, run: async () => { shown = await views(w.db, keys(size), history ? {} : { history: false }); } };
    }, 2, 12);
    // The views of the large run: each keeps its own item's inputs.
    assert.equal(shown.size, 12);
    for (const [id, v] of shown) {
      const n = v.item.number;
      if (v.kind === "issue") {
        assert.deepEqual(v.link, { repo: "app", number: n + 1 }, `${id} links its PR`);
        assert.equal(v.plan?.plan.approach, PLAN.approach, `${id} shows its plan`);
        assert.equal(v.question?.text, "Which way?", `${id} shows its question`);
      } else {
        assert.deepEqual(v.link, { repo: "app", number: n - 1 }, `${id} links the issue it implements`);
        assert.equal(v.reviewed, true, `${id} was fully reviewed at its head`);
        assert.equal(v.question, null);
        assert.deepEqual(v.breaks, n % 4 ? [BREAK] : null, `${id} shows the breaks of its newest review only`);
      }
      assert.equal(v.task?.runner ?? null, n === 1 ? "lee" : null, `${id}: only the running task shows a runner`);
      assert.deepEqual(v.history.map((h) => h.line), history ? [`line of ${n}`] : [], `${id} shows its own history only when asked`);
    }
  });
}
