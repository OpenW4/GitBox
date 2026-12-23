// The merge commit a landing pushes onto a moved default branch (non-strict repo, src/merge/train/land.ts) carries the time it
// lands, and a retry of the same landing (same expected head and car tip) builds the identical commit.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { exec as realExec, type Exec } from "../src/github/exec.ts";
import { EMPTY_TREE } from "../src/github/git.ts";
import { BatchGit } from "../src/merge/batch-git.ts";
import { loadTrain, openBurst, saveMainMark, updateCars } from "../src/data/merge/train.ts";
import { land, planLanding } from "../src/merge/train/land.ts";
import type { MergeEvent } from "../src/merge/train/events.ts";
import type { CarCi, PassCtx, Waiting } from "../src/merge/train/types.ts";
import { AUTO_RULE } from "../src/item/contract.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";

const REPO = "app";
const T0 = "2026-12-01T10:00:00.000Z";

test("a landing's merge commit is dated when it lands, and a retry after a refusal builds the same commit", async () => {
  const dir = join(SCRATCH, `land-date-${process.pid}`);
  mkdirSync(dir, { recursive: true });
  const db = await connectDb(join(dir, "db.sqlite"));
  await db.run(db.k.insertInto("tracked_repos").values({ name: REPO, pipeline: 1, fix_on: 1, merge_on: 1 }).onConflict((oc) => oc.doNothing()));
  await putRepos(db, { name: REPO, default_branch: "main" });
  await db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1'), ('pipeline_enabled', '1')").run();
  const remote = join(dir, "remote.git");
  assert.equal((await realExec("git", ["init", "--bare", "--quiet", "-b", "main", remote])).code, 0);
  // The first push to the default branch is refused as GitHub would on a hiccup; the next goes through.
  let refuseNext = false;
  const pushes: string[][] = [];
  const exec: Exec = async (cmd, args, opts) => {
    if (cmd === "gh") {
      if (args[0] === "api" && args[1] === "user") return { code: 0, stdout: JSON.stringify({ login: "box", id: 7, node_id: "U_box" }), stderr: "" };
      throw new Error(`unexpected gh call: gh ${args.join(" ")}`);
    }
    const out: string[] = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "-c" && /^(protocol\.file\.allow|safe\.bareRepository)=/.test(args[i + 1] ?? "")) { i++; continue; }
      out.push(args[i] === "https://github.com/home-org/app.git" ? remote : args[i]!);
    }
    if (cmd === "git" && out.includes("push") && out.some((a) => a.endsWith(":refs/heads/main")) && out.some((a) => a.startsWith("--force-with-lease"))) {
      pushes.push(out);
      if (refuseNext) { refuseNext = false; return { code: 1, stdout: "", stderr: "remote: Internal Server Error" }; }
    }
    return realExec(cmd, out, opts);
  };
  const git = new BatchGit(exec, join(dir, "cache"), REPO);
  await git.init();
  // Every commit before the landing is from 2023-11-14, long before the landing in December 2026.
  const who = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_COMMITTER_DATE: "1700000000 +0000", GIT_AUTHOR_DATE: "1700000000 +0000" };
  const commit = async (msg: string, ...parents: string[]) => (await git.must(["commit-tree", EMPTY_TREE, ...parents.flatMap((p) => ["-p", p]), "-m", msg], { env: who })).trim();
  const remoteMain = async () => (await realExec("git", ["--git-dir", remote, "rev-parse", "refs/heads/main"])).stdout.trim();
  const pushMain = async (sha: string) => { const r = await exec("git", ["-c", "safe.bareRepository=explicit", "push", "--quiet", "--force", "https://github.com/home-org/app.git", `${sha}:refs/heads/main`], { env: { GIT_DIR: git.dir } }); assert.equal(r.code, 0, r.stderr); };

  const m0 = await commit("base");
  await pushMain(m0);
  await saveMainMark(db, REPO, { sha: m0, by: "train", at: T0 });
  const pr1 = await commit("pr 1", m0);
  const c1 = await commit("Merge #1", m0, pr1);
  const [car] = await openBurst(db, [{ repo: REPO, base: m0, tip: c1, below: null, root: m0, members: [{ number: 1, head: pr1, resolved: false }], state: "open" }], T0, "test");
  await updateCars(db, REPO, [{ id: car!.id, at: T0, set: { pr: { number: 901, url: "https://github.com/home-org/app/pull/901" }, fork: "home-org/app", prAt: T0 } }]);
  await db.prepare(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, accepted_head, wait_kind, wait_ref, wait_since, merge_head, merge_mode, merge_queued_at, updated_at)
    VALUES ('app', 1, 'pr', 'waiting', 'merge', ?, ?, ?, 'ci', 'queue:app', ?, ?, 'batch', ?, ?)`).run(AUTO_RULE, T0, pr1, T0, pr1, T0, T0);
  const waiting: Waiting[] = [{ item: { repo: REPO, number: 1 }, head: pr1, approver: null, queuedAt: T0, rank: {} as Waiting["rank"], redMain: null, resolution: null }];
  // Someone else pushed to the default branch: the car lands with a merge commit.
  const outside = await commit("someone else's push", m0);
  await pushMain(outside);

  const querier = {
    query: async (q: string) => {
      const number = Number(/pullRequest\(number: (\d+)\)/.exec(q)?.[1] ?? 0);
      if (q.includes("latestOpinionatedReviews")) return { repository: { pullRequest: { reviewDecision: null, latestOpinionatedReviews: { totalCount: 0, nodes: [] } } } };
      if (q.includes("reviewThreads")) return { repository: { pullRequest: { reviews: { nodes: [] }, reviewThreads: { nodes: [] } } } };
      return { repository: { [`pr${number}`]: { number, state: "OPEN", isDraft: false, headRefOid: pr1, mergeable: "MERGEABLE", maintainerCanModify: false } } };
    },
    spent: 0, remaining: 5000,
  };
  const ci = { start: async () => { throw new Error("no car starts here"); }, read: async () => { throw new Error("not read"); }, failing: async () => [], rerunFailed: async () => "started" as const, cancel: async () => true, close: async () => {}, tipGreen: async () => ({ green: true }) } as unknown as CarCi;
  const ctxAt = (iso: string): PassCtx => {
    const now = new Date(iso);
    const events: MergeEvent[] = [];
    return {
      db, repo: REPO, ci, git, params: {} as PassCtx["params"], queue: waiting, now, dryRun: false, log: () => {}, upToDate: false,
      emit: async (e) => { events.push(e); },
      deps: { exec, querier: querier as never, now: () => now, root: "", mainHead: async () => null },
    };
  };
  const dateOf = async (sha: string) => Number((await realExec("git", ["--git-dir", git.dir, "log", "-1", "--format=%ct", sha])).stdout.trim());

  const LAND1 = "2026-12-20T03:07:00.000Z", LAND2 = "2026-12-20T03:12:00.000Z";
  refuseNext = true;
  let train = await loadTrain(db, REPO);
  await land(ctxAt(LAND1), train, planLanding(train, new Set([car!.id]), outside, undefined, undefined, false));
  assert.equal(await remoteMain(), outside, "the first push was refused");
  assert.equal(pushes.length, 1);
  const first = pushes[0]!.find((a) => a.endsWith(":refs/heads/main"))!.split(":")[0]!.replace(/^\+/, "");

  train = await loadTrain(db, REPO);
  await land(ctxAt(LAND2), train, planLanding(train, new Set([car!.id]), outside, undefined, undefined, false));
  const landed = await remoteMain();
  assert.notEqual(landed, outside, "the retry landed");
  const parents = (await realExec("git", ["--git-dir", git.dir, "rev-list", "--parents", "-n", "1", landed])).stdout.trim().split(" ").slice(1);
  assert.deepEqual(parents, [outside, c1], "a merge commit of the moved head and the car's tip");
  assert.equal(landed, first, "the retry pushed the same commit as the refused push");
  const at = await dateOf(landed);
  assert.ok(at >= Math.floor(Date.parse(LAND1) / 1000), `the merge commit is dated ${new Date(at * 1000).toISOString()}, before its landing at ${LAND1}`);
  await db.close();
});
