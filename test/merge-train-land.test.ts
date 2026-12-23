// Landing and outside pushes of the merge train (src/merge/train/land.ts, outside.ts, redmain.ts): the default branch moves only by
// a compare-and-swap fast-forward to a green car tip, carrying the cars below it; a head the train did not put there rebuilds the
// train on it; a failure two unrelated cars share, or that no PR explains, points at the default branch. Git is real (a bare cache
// pushing to a local bare repository standing in for GitHub); GitHub's reads and the car CI are faked.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { Transient } from "../src/mirror.ts";
import { exec as realExec, type Exec } from "../src/github/exec.ts";
import { EMPTY_TREE } from "../src/github/git.ts";
import { BatchGit } from "../src/merge/batch-git.ts";
import { loadOutsideHistory, loadOutsideSeen, loadTrain, openBurst, recordEjections, saveMainMark, saveOutsideSeen, updateCars, type OutsidePush } from "../src/data/merge/train.ts";
import { savePermissions } from "../src/data/access/index.ts";
import { insertSession, insertTask, moveTask } from "../src/data/task/index.ts";
import { land, landedAlready, planLanding } from "../src/merge/train/land.ts";
import { loadMergeCheck, saveMergeCheck } from "../src/data/merge/checks.ts";
import { handleOutside, isOutsidePush, outsideCap, outsideSettle, stranded, withOutsidePush } from "../src/merge/train/outside.ts";
import { newFailures, outsideFailures } from "../src/merge/train/redmain.ts";
import { leftQueue, repinFailed, startPending, trainPass } from "../src/merge/train/pass.ts";
import { CAR_FIX_NOTE, NOT_GRANTED, TIP_MISSING } from "../src/merge/train/ci.ts";
import { startLayers } from "../src/merge/train/failure.ts";
import { CAR_PUBLISH_TRIES, OUTSIDE_HISTORY_MAX, OUTSIDE_HOLD_MAX_MS, OUTSIDE_QUIET_MIN_MS, OUTSIDE_REBUILD_WINDOW_MS, OUTSIDE_REBUILDS_MAX, OUTSIDE_SETTLE_MAX_MS, OUTSIDE_SETTLE_MS } from "../src/stages/registry.ts";
import type { MergeEvent } from "../src/merge/train/events.ts";
import type { BuildInput } from "../src/merge/train/build.ts";
import type { Car, CarCi, PassCtx, Train, Waiting } from "../src/merge/train/types.ts";
import { AUTO_RULE } from "../src/item/contract.ts";
import { mergePausedRows } from "../src/data/item/index.ts";
import { type AppPermission, type PermissionFn } from "../src/remote/permission.ts";
import { loadFacts } from "../src/item/facts.ts";
import { request } from "../src/commands/request.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb, type Db } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";

const REPO = "app";
const T0 = "2026-12-01T10:00:00.000Z";
let n = 0;

/** The box account `gh api user` answers with, for the rebuilt cars' merge commits. */
const BOX_USER = JSON.stringify({ login: "box", id: 7, node_id: "U_box" });

/**
 * A local bare repository standing in for GitHub's `home-org/app`, and an exec that sends the cache's pushes there. The gh CLI
 * never runs: `gh api user` answers as the box account and any other gh call fails the test.
 */
function remoteExec(remote: string): Exec {
  return async (cmd, args, opts) => {
    if (cmd === "gh") {
      if (args[0] === "api" && args[1] === "user") return { code: 0, stdout: BOX_USER, stderr: "" };
      throw new Error(`unexpected gh call in the test: gh ${args.join(" ")}`);
    }
    const out: string[] = [];
    for (let i = 0; i < args.length; i++) {
      // The cache's hardening forbids local transports; the stand-in remote is one.
      if (args[i] === "-c" && /^(protocol\.file\.allow|safe\.bareRepository)=/.test(args[i + 1] ?? "")) { i++; continue; }
      out.push(args[i] === "https://github.com/home-org/app.git" ? remote : args[i]!);
    }
    return realExec(cmd, out, opts);
  };
}

async function world() {
  const dir = join(SCRATCH, `land-${process.pid}-${++n}`);
  mkdirSync(dir, { recursive: true });
  const db = await connectDb(join(dir, "db.sqlite"));
  // The queued PRs are the automatic merge rule's: their landing needs the pipeline and the repo's Merge switch on.
  await db.run(db.k.insertInto("tracked_repos").values({ name: REPO, pipeline: 1, fix_on: 1, merge_on: 1 }).onConflict((oc) => oc.doNothing()));
  await putRepos(db, { name: REPO, default_branch: "main" });
  await db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1'), ('pipeline_enabled', '1')").run();
  const remote = join(dir, "remote.git");
  const exec = remoteExec(remote);
  if ((await realExec("git", ["init", "--bare", "--quiet", "-b", "main", remote])).code !== 0) throw new Error("no remote");
  const git = new BatchGit(exec, join(dir, "cache"), REPO);
  await git.init();
  const who = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_COMMITTER_DATE: "1700000000 +0000", GIT_AUTHOR_DATE: "1700000000 +0000" };
  const commit = async (msg: string, ...parents: string[]) => (await git.must(["commit-tree", EMPTY_TREE, ...parents.flatMap((p) => ["-p", p]), "-m", msg], { env: who })).trim();
  const remoteMain = async () => (await realExec("git", ["--git-dir", remote, "rev-parse", "refs/heads/main"])).stdout.trim();
  const pushMain = async (sha: string) => { const r = await exec("git", ["-c", `safe.bareRepository=explicit`, "push", "--quiet", "--force", "https://github.com/home-org/app.git", `${sha}:refs/heads/main`], { env: { GIT_DIR: git.dir } }); assert.equal(r.code, 0, r.stderr); };
  return { db, dbPath: join(dir, "db.sqlite"), git, exec, commit, remoteMain, pushMain };
}

/** PRs queued at their heads, as the item core keeps them while they ride in a car. */
async function queue(db: Db, prs: { number: number; head: string }[]): Promise<Waiting[]> {
  for (const p of prs) {
    await db.prepare(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, accepted_head, wait_kind, wait_ref, wait_since, merge_head, merge_mode, merge_queued_at, updated_at)
      VALUES ('app', ?, 'pr', 'waiting', 'merge', ?, ?, ?, 'ci', 'queue:app', ?, ?, 'batch', ?, ?)`).run(p.number, AUTO_RULE, T0, p.head, T0, p.head, T0, T0);
  }
  return prs.map((p) => ({ item: { repo: REPO, number: p.number }, head: p.head, approver: null, queuedAt: T0, rank: {} as Waiting["rank"], redMain: null, resolution: null }));
}

/** A writer's latest review: submitted at `at`, started at `started` (a pending review's start; default `at`). */
type LiveReview = { login: string; state: string; at: string; started?: string };

/**
 * GitHub's live read of each PR: open at the head the test says (a function: the head at each read in turn), and the latest
 * formal review of each writer (none unless given).
 */
const querier = (heads: Map<number, string | ((read: number) => string)>, reviews: Map<number, LiveReview[] | "fail"> = new Map(), limited = false, outside: Map<number, unknown[] | "fail"> = new Map()) => {
  const reads = new Map<number, number>();
  return {
    query: async (q: string, vars?: { number?: number }) => {
      // A client that does not wait fails below its reserve (src/mirror.ts).
      if (limited) throw new Transient("rate limit reserve: 10 points left, reserve 1000");
      if (q.includes("latestOpinionatedReviews")) {
        const given = reviews.get(vars?.number ?? 0) ?? [];
        if (given === "fail") throw new Error("GitHub did not answer");
        const nodes = given.map((r) => ({ id: `R-${r.login}`, author: { login: r.login }, authorAssociation: "MEMBER", createdAt: r.started ?? r.at, submittedAt: r.at, state: r.state }));
        return { repository: { pullRequest: { reviewDecision: "CHANGES_REQUESTED", latestOpinionatedReviews: { totalCount: nodes.length, nodes } } } };
      }
      // Other reviewers' open findings, read beside the reviews: the review threads the test gives (none unless given).
      if (q.includes("reviewThreads")) {
        const threads = outside.get(vars?.number ?? 0) ?? [];
        if (threads === "fail") throw new Error("GitHub did not answer");
        return { repository: { pullRequest: { reviews: { nodes: [] }, reviewThreads: { nodes: threads } } } };
      }
      const number = Number(/pullRequest\(number: (\d+)\)/.exec(q)![1]);
      const n = (reads.get(number) ?? 0) + 1;
      reads.set(number, n);
      const h = heads.get(number);
      return { repository: { [`pr${number}`]: { number, state: "OPEN", isDraft: false, headRefOid: typeof h === "function" ? h(n) : h, mergeable: "MERGEABLE", maintainerCanModify: false } } };
    },
    spent: 0, remaining: 5000,
  };
};

function fakeCi() {
  const calls: { op: string; car: number }[] = [];
  let next = 900;
  const ci: CarCi = {
    start: async (car) => { calls.push({ op: "start", car: car.id }); next++; return { ok: true, pr: { number: next, url: `https://github.com/home-org/app/pull/${next}` }, fork: "home-org/app", at: T0 }; },
    read: async () => { throw new Error("not read here"); },
    failing: async () => [],
    rerunFailed: async () => "started" as const,
    cancel: async (car) => { calls.push({ op: "cancel", car: car.id }); return true; },
    close: async (car) => { calls.push({ op: "close", car: car.id }); },
    tipGreen: async () => ({ green: true }),
  };
  return { ci, calls };
}

type W = Awaited<ReturnType<typeof world>>;

/** Two stacked open cars: car 1 holds PR 1 on `main`, car 2 holds PR 2 on car 1's tip. */
async function twoCars(w: W) {
  const m0 = await w.commit("base");
  await w.pushMain(m0);
  await saveMainMark(w.db, REPO, { sha: m0, by: "train", at: T0 });
  const pr1 = await w.commit("pr 1", m0);
  const pr2 = await w.commit("pr 2", m0);
  const c1 = await w.commit("Merge #1", m0, pr1);
  const c2 = await w.commit("Merge #2", c1, pr2);
  const [a, b] = await openBurst(w.db, [
    { repo: REPO, base: m0, tip: c1, below: null, root: m0, members: [{ number: 1, head: pr1, resolved: false }], state: "open" },
    { repo: REPO, base: c1, tip: c2, below: null, root: m0, members: [{ number: 2, head: pr2, resolved: false }], state: "open" },
  ], T0, "test");
  await updateCars(w.db, REPO, [a!, b!].map((c, i) => ({ id: c.id, at: T0, set: { pr: { number: 901 + i, url: `https://github.com/home-org/app/pull/${901 + i}` }, fork: "home-org/app", prAt: T0 } })));
  const waiting = await queue(w.db, [{ number: 1, head: pr1 }, { number: 2, head: pr2 }]);
  return { m0, c1, c2, cars: [a!, b!], waiting, heads: new Map([[1, pr1], [2, pr2]]) };
}

function ctxOf(w: W, waiting: Waiting[], heads: Map<number, string | ((read: number) => string)>, ci: CarCi, events: MergeEvent[], git: PassCtx["git"] = w.git, reviews?: Map<number, LiveReview[] | "fail">, outside?: Map<number, unknown[] | "fail">): PassCtx {
  const now = new Date(T0);
  return {
    db: w.db, repo: REPO, ci, git, params: {} as PassCtx["params"], queue: waiting, now, dryRun: false, log: () => {},
    emit: async (e) => { events.push(e); },
    deps: { exec: w.exec, querier: querier(heads, reviews, false, outside) as never, now: () => now, root: "", mainHead: async () => null },
  };
}

const merged = async (db: Db) => (await db.k.selectFrom("merges").select(["number", "outcome"]).orderBy("number").execute()).map((r) => r.number);

test("a green upper car fast-forwards the default branch to its tip and lands every car below with it", async () => {
  const w = await world();
  const { m0, c2, cars, waiting, heads } = await twoCars(w);
  const { ci, calls } = fakeCi();
  const events: MergeEvent[] = [];
  const train = await loadTrain(w.db, REPO);
  const plan = planLanding(train, new Set([cars[1]!.id]), m0);
  assert.deepEqual(plan, { kind: "car", car: cars[1]!.id, tip: c2, expected: m0, carried: [cars[0]!.id] });
  assert.deepEqual(planLanding(train, new Set([cars[1]!.id]), m0, new Set([cars[0]!.id])), { kind: "none" }, "a failed car below is not carried in");

  const after = await land(ctxOf(w, waiting, heads, ci, events), train, plan);
  assert.equal(await w.remoteMain(), c2, "the default branch is at the upper car's tip");
  assert.deepEqual(after.cars, [], "both cars left the train");
  assert.deepEqual(after.main, { sha: c2, by: "train", at: T0 });
  assert.deepEqual(await merged(w.db), [1, 2], "the PR of the car below merged too");
  assert.deepEqual(events.filter((e) => e.kind === "merged").map((e) => e.item.number).sort(), [1, 2]);
  assert.ok(events.every((e) => e.kind !== "merged" || e.sha === c2));
  assert.deepEqual(calls, [{ op: "cancel", car: cars[0]!.id }], "the car below's runs are cancelled; the landed car's are left");
  const states = await w.db.k.selectFrom("merge_batches").select(["state", "merge_sha"]).orderBy("id").execute();
  assert.deepEqual(states, [{ state: "merged", merge_sha: c2 }, { state: "merged", merge_sha: c2 }]);
  await w.db.close();
});

test("with the merge check on, the landing posts success on the tip before the push, and a check that cannot be posted pushes nothing", async () => {
  for (const fails of [false, true]) {
    const w = await world();
    const { m0, c2, cars, waiting, heads } = await twoCars(w);
    await w.db.prepare("INSERT INTO settings (key, value) VALUES ('merge_check:app', 'on')").run();
    const posted: { head?: string; status?: string; conclusion?: string; mainThen: string }[] = [];
    const exec: Exec = async (cmd, args, opts) => {
      if (cmd === "gh" && args.some((a) => a.includes("/check-runs"))) {
        const body = JSON.parse(opts?.input ?? "{}") as { head_sha?: string; status?: string; conclusion?: string };
        posted.push({ head: body.head_sha, status: body.status, conclusion: body.conclusion, mainThen: await w.remoteMain() });
        return fails ? { code: 1, stdout: "", stderr: "HTTP 502: Bad Gateway" } : { code: 0, stdout: JSON.stringify({ id: 70 + posted.length }), stderr: "" };
      }
      return w.exec(cmd, args, opts);
    };
    const { ci } = fakeCi();
    const events: MergeEvent[] = [];
    const ctx = ctxOf(w, waiting, heads, ci, events);
    const train = await loadTrain(w.db, REPO);
    await land({ ...ctx, deps: { ...ctx.deps, exec, writer: { mint: async () => "installation-token" } } }, train, planLanding(train, new Set([cars[1]!.id]), m0));
    assert.equal(posted[0]?.head, c2, "the check goes up on exactly the tip that lands");
    assert.equal(posted[0]?.mainThen, m0, "before the default branch moved");
    if (!fails) {
      assert.equal(posted[0]?.conclusion, "success");
      assert.equal(await w.remoteMain(), c2);
    } else {
      assert.equal(await w.remoteMain(), m0, "no push without the check");
      assert.deepEqual(await merged(w.db), []);
      const refused = events.filter((e) => e.kind === "refused");
      assert.deepEqual(refused.map((e) => e.item.number).sort(), [1, 2]);
      assert.ok(refused.every((e) => e.canClear), "a GitHub error is tried again by the next pass, not asked of a person");
    }
    await w.db.close();
  }
});

test("with the merge check on, a car of one whose check cannot be posted, or whose push fails, ends and puts the check back in progress", async () => {
  for (const mode of ["post-fails", "push-fails", "reopen-fails"] as const) {
    const w = await world();
    const m0 = await w.commit("base");
    await w.pushMain(m0);
    await saveMainMark(w.db, REPO, { sha: m0, by: "train", at: T0 });
    const pr1 = await w.commit("pr 1", m0);
    const waiting = await queue(w.db, [{ number: 1, head: pr1 }]);
    await w.db.prepare("INSERT INTO settings (key, value) VALUES ('merge_check:app', 'on')").run();
    // The default branch moved under the plan: the compare-and-swap push refuses.
    if (mode !== "post-fails") await w.pushMain(await w.commit("someone else's push", m0));
    const posted: { head?: string; status?: string; conclusion?: string }[] = [];
    // reopen-fails: the push fails and so does the write that would put the check back in progress, until `fixed`.
    let fixed = false;
    const exec: Exec = async (cmd, args, opts) => {
      if (cmd === "gh" && args.some((a) => a.includes("/check-runs"))) {
        const body = JSON.parse(opts?.input ?? "{}") as { head_sha?: string; status?: string; conclusion?: string };
        posted.push({ head: body.head_sha, status: body.status, conclusion: body.conclusion });
        const fails = (mode === "post-fails" && body.conclusion === "success") || (mode === "reopen-fails" && body.status === "in_progress" && !fixed);
        return fails ? { code: 1, stdout: "", stderr: "HTTP 502: Bad Gateway" } : { code: 0, stdout: JSON.stringify({ id: 70 + posted.length }), stderr: "" };
      }
      return w.exec(cmd, args, opts);
    };
    const { ci, calls } = fakeCi();
    const events: MergeEvent[] = [];
    const ctx = ctxOf(w, waiting, new Map([[1, pr1]]), ci, events);
    const train = await loadTrain(w.db, REPO);
    await land({ ...ctx, deps: { ...ctx.deps, exec, writer: { mint: async () => "installation-token" } } }, train, { kind: "single", item: { repo: REPO, number: 1 }, head: pr1, expected: m0 });
    assert.notEqual(await w.remoteMain(), pr1, `${mode}: the PR's head did not land`);
    assert.deepEqual(await merged(w.db), []);
    assert.equal(posted[0]?.conclusion, "success", `${mode}: success is tried on the head first`);
    assert.equal(posted.at(-1)?.status, "in_progress", `${mode}: the check ends in progress, not success`);
    const row = await w.db.k.selectFrom("merge_batches").select(["state", "rebuild_reason"]).executeTakeFirstOrThrow();
    assert.deepEqual(row, { state: "superseded", rebuild_reason: "unlanded" }, `${mode}: the car of one ends, so no ordinary car starts for the PR`);
    assert.deepEqual((await loadTrain(w.db, REPO)).cars, []);
    assert.ok(!calls.some((c) => c.op === "start"));
    assert.deepEqual(events.filter((e) => e.kind === "refused").map((e) => e.item.number), [1]);
    if (mode === "reopen-fails") {
      assert.equal((await loadMergeCheck(w.db, REPO, 1))?.status, "success", "the failed reopen leaves the success");
      fixed = true;
      const from = posted.length;
      // A git command that cannot run leaves the success for a later pass and does not end this one.
      const noGit: Exec = async (cmd, args, opts) => { if (args.includes("merge-base")) throw new Error("spawn git ENOENT"); return exec(cmd, args, opts); };
      await landedAlready({ ...ctx, git: new BatchGit(noGit, dirname(ctx.git.dir), REPO) }, await loadTrain(w.db, REPO), await w.remoteMain());
      assert.equal(posted.length, from);
      await landedAlready({ ...ctx, deps: { ...ctx.deps, exec, writer: { mint: async () => "installation-token" } } }, await loadTrain(w.db, REPO), await w.remoteMain());
      assert.deepEqual(posted.slice(from), [{ head: pr1, status: "in_progress", conclusion: undefined }], "the next pass puts it back in progress on the head that did not land");
      assert.equal((await loadMergeCheck(w.db, REPO, 1))?.status, "in_progress");
    }
    await w.db.close();
  }
});

/** An exec that records the check runs written (failing them while `fail.on`) and sends every other call to the test's remote. */
function checkExec(w: W, fail = { on: false }) {
  const posted: { number?: string; head?: string; status?: string; conclusion?: string }[] = [];
  const exec: Exec = async (cmd, args, opts) => {
    if (cmd === "gh" && args.some((a) => a.includes("/check-runs"))) {
      const body = JSON.parse(opts?.input ?? "{}") as { head_sha?: string; status?: string; conclusion?: string; external_id?: string };
      posted.push({ number: body.external_id?.split("#")[1], head: body.head_sha, status: body.status, conclusion: body.conclusion });
      return fail.on && body.status === "in_progress" ? { code: 1, stdout: "", stderr: "HTTP 502: Bad Gateway" } : { code: 0, stdout: JSON.stringify({ id: 70 + posted.length }), stderr: "" };
    }
    return w.exec(cmd, args, opts);
  };
  return { exec, posted };
}

const success = (db: Db, number: number, head: string) =>
  saveMergeCheck(db, { repo: REPO, number, head, checkId: "70", status: "success", text: "AutoCraft's merge train lands this commit", final: false, updatedAt: T0 });

test("a success a landing posted and never pushed (the pass stopped in between) is put back in progress by the next pass", async () => {
  const w = await world();
  const { m0, c1, c2, waiting, heads } = await twoCars(w);
  await w.db.prepare("INSERT INTO settings (key, value) VALUES ('merge_check:app', 'on')").run();
  // The default branch moved on from m0 since; the success on c2 for the car's integration PR #902 never landed.
  const m1 = await w.commit("someone else's push", m0);
  await success(w.db, 902, c2);
  await success(w.db, 901, m0);
  await success(w.db, 2, m1);
  // A PR the mirror shows merged at a commit the train did not push.
  await w.db.prepare("INSERT INTO items (repo, number, kind, state, title, author, created_at, updated_at) VALUES ('app', 3, 'pr', 'MERGED', 'PR 3', 'someone', ?, ?)").run(T0, T0);
  await success(w.db, 3, c1);
  const { exec, posted } = checkExec(w);
  const ctx = ctxOf(w, waiting, heads, fakeCi().ci, []);
  await landedAlready({ ...ctx, deps: { ...ctx.deps, exec, writer: { mint: async () => "installation-token" } } }, await loadTrain(w.db, REPO), m1);
  assert.deepEqual(posted, [{ number: "902", head: c2, status: "in_progress", conclusion: undefined }], "only the success on a commit that did not land, of a PR not merged");
  assert.equal((await loadMergeCheck(w.db, REPO, 902))?.status, "in_progress");
  for (const n of [901, 2, 3]) assert.equal((await loadMergeCheck(w.db, REPO, n))?.status, "success", `#${n}: on the default branch, or merged`);
  await w.db.close();

  // A car of one: the success on the PR's own head, with no car left.
  const w2 = await world();
  const b = await w2.commit("base");
  const pr1 = await w2.commit("pr 1", b);
  const queued = await queue(w2.db, [{ number: 1, head: pr1 }]);
  await success(w2.db, 1, pr1);
  const two = checkExec(w2);
  const ctx2 = ctxOf(w2, queued, new Map([[1, pr1]]), fakeCi().ci, []);
  await landedAlready({ ...ctx2, deps: { ...ctx2.deps, exec: two.exec, writer: { mint: async () => "installation-token" } } }, await loadTrain(w2.db, REPO), b);
  assert.deepEqual(two.posted, [{ number: "1", head: pr1, status: "in_progress", conclusion: undefined }]);
  assert.equal((await loadMergeCheck(w2.db, REPO, 1))?.status, "in_progress");
  await w2.db.close();
});

test("a car's landing whose push and reopen both fail leaves the success on its integration PR to the next pass, which puts it back in progress", async () => {
  const w = await world();
  const { m0, c2, cars, waiting, heads } = await twoCars(w);
  await w.db.prepare("INSERT INTO settings (key, value) VALUES ('merge_check:app', 'on')").run();
  const outside = await w.commit("someone else's push", m0);
  await w.pushMain(outside);
  const fail = { on: true };
  const { exec, posted } = checkExec(w, fail);
  const ctx = ctxOf(w, waiting, heads, fakeCi().ci, []);
  const run = { ...ctx, deps: { ...ctx.deps, exec, writer: { mint: async () => "installation-token" } } };
  const train = await loadTrain(w.db, REPO);
  await land(run, train, planLanding(train, new Set([cars[1]!.id]), m0));
  assert.equal(await w.remoteMain(), outside, "the push was refused");
  assert.deepEqual(posted.map((p) => [p.number, p.status]), [["902", "completed"], ["902", "in_progress"]], "success, then a reopen that failed");
  assert.equal((await loadMergeCheck(w.db, REPO, 902))?.status, "success");
  fail.on = false;
  const from = posted.length;
  await landedAlready(run, await loadTrain(w.db, REPO), outside);
  assert.deepEqual(posted.slice(from), [{ number: "902", head: c2, status: "in_progress", conclusion: undefined }]);
  assert.equal((await loadMergeCheck(w.db, REPO, 902))?.status, "in_progress");
  await w.db.close();
});

test("the fast-forward refuses when the default branch moved since the plan, and nothing is recorded as merged", async () => {
  const w = await world();
  const { m0, cars, waiting, heads } = await twoCars(w);
  const outside = await w.commit("someone else's push", m0);
  await w.pushMain(outside);
  const { ci } = fakeCi();
  const events: MergeEvent[] = [];
  const train = await loadTrain(w.db, REPO);
  const after = await land(ctxOf(w, waiting, heads, ci, events), train, planLanding(train, new Set([cars[1]!.id]), m0));
  assert.equal(await w.remoteMain(), outside, "the outside push stands");
  assert.equal(after.cars.length, 2, "both cars stay in the train");
  assert.deepEqual(await merged(w.db), []);
  assert.ok(!events.some((e) => e.kind === "merged"));
  const refused = events.filter((e) => e.kind === "refused");
  assert.deepEqual(refused.map((e) => e.item.number).sort(), [1, 2]);
  assert.ok(refused.every((e) => e.canClear), "a moved branch is no refusal a person must clear");
  await w.db.close();
});

test("a PR ejected at its head is refused at the landing in any later pass, so a car holding it does not land", async () => {
  const w = await world();
  const { m0, cars, waiting, heads } = await twoCars(w);
  // PR 2 was ejected at this head earlier (another pass, or before a restart) and is still in the queue snapshot there.
  await recordEjections(w.db, [{ repo: REPO, number: 2, head: heads.get(2)!, car: cars[1]!.id, at: T0, source: "trace", reason: "its change breaks a test" }]);
  const { ci } = fakeCi();
  const events: MergeEvent[] = [];
  const train = await loadTrain(w.db, REPO);
  await land(ctxOf(w, waiting, heads, ci, events), train, planLanding(train, new Set([cars[1]!.id]), m0));
  assert.equal(await w.remoteMain(), m0, "the default branch did not move");
  assert.deepEqual(await merged(w.db), []);
  assert.ok(!events.some((e) => e.kind === "merged"));
  assert.deepEqual(events.filter((e) => e.kind === "left-car").map((e) => e.item.number), [2], "the ejected PR leaves the car");
  await w.db.close();
});

test("a maintainer's changes-requested review read live at the landing keeps its PR out, unless the reviewer's own later instruction overrules it", async () => {
  const review = new Map([[1, [{ login: "dana", state: "CHANGES_REQUESTED", at: "2026-12-01T09:00:00.000Z" }]]]);
  const w = await world();
  const { m0, cars, waiting, heads } = await twoCars(w);
  const { ci } = fakeCi();
  const events: MergeEvent[] = [];
  const train = await loadTrain(w.db, REPO);
  await land(ctxOf(w, waiting, heads, ci, events, w.git, review), train, planLanding(train, new Set([cars[1]!.id]), m0));
  assert.equal(await w.remoteMain(), m0, "the default branch did not move");
  assert.deepEqual(await merged(w.db), []);
  const left = events.filter((e) => e.kind === "left-car");
  assert.deepEqual(left.map((e) => e.item.number), [1], "the reviewed PR leaves its car");
  assert.ok(left[0]!.kind === "left-car" && left[0]!.reason.includes("dana"), "the reason names the reviewer");
  assert.ok(events.some((e) => e.kind === "joined-car" && e.item.number === 2), "the PR behind it rides a rebuilt car");
  const rebuilt = await w.db.k.selectFrom("merge_batches").select("rebuild_reason").where("id", "in", cars.map((c) => c.id)).where("state", "=", "superseded").execute();
  assert.ok(rebuilt.length > 0 && rebuilt.every((r) => r.rebuild_reason === "left"), "the cars it left are superseded as rebuilt because a PR left");
  const gate = await w.db.k.selectFrom("review_gates").select(["blocked", "by_login"]).where("number", "=", 1).executeTakeFirst();
  assert.deepEqual(gate, { blocked: 1, by_login: "dana" }, "the read is stored for the planner");
  await w.db.close();

  // dana sent `merge` on the PR after her review: her own review no longer keeps it out.
  const w2 = await world();
  const two = await twoCars(w2);
  const instructed = two.waiting.map((x) => (x.item.number === 1 ? { ...x, instructed: new Map([["dana", "2026-12-01T09:30:00.000Z"]]) } : x));
  const events2: MergeEvent[] = [];
  const train2 = await loadTrain(w2.db, REPO);
  await land(ctxOf(w2, instructed, two.heads, fakeCi().ci, events2, w2.git, review), train2, planLanding(train2, new Set([two.cars[1]!.id]), two.m0));
  assert.equal(await w2.remoteMain(), two.c2, "both cars landed, though GitHub's review decision still says changes requested");
  assert.deepEqual(await merged(w2.db), [1, 2]);
  await w2.db.close();

  // dana started a review before her `merge` and submitted it after: it is newer than her instruction and keeps the PR out.
  const w3 = await world();
  const three = await twoCars(w3);
  const pending = new Map([[1, [{ login: "dana", state: "CHANGES_REQUESTED", started: "2026-12-01T09:00:00.000Z", at: "2026-12-01T09:45:00.000Z" }]]]);
  const train3 = await loadTrain(w3.db, REPO);
  const events3: MergeEvent[] = [];
  const queued3 = three.waiting.map((x) => (x.item.number === 1 ? { ...x, instructed: new Map([["dana", "2026-12-01T09:30:00.000Z"]]) } : x));
  await land(ctxOf(w3, queued3, three.heads, fakeCi().ci, events3, w3.git, pending), train3, planLanding(train3, new Set([three.cars[1]!.id]), three.m0));
  assert.equal(await w3.remoteMain(), three.m0, "a review submitted after the instruction holds");
  assert.deepEqual(events3.filter((e) => e.kind === "left-car").map((e) => e.item.number), [1]);
  await w3.db.close();
});

test("a landing whose review read fails waits for the next pass, and after three failed reads in a row the PR leaves so the rest lands", async () => {
  const w = await world();
  const { m0, cars, waiting, heads } = await twoCars(w);
  const failing = new Map<number, LiveReview[] | "fail">([[1, "fail"]]);
  const events: MergeEvent[] = [];
  let train = await loadTrain(w.db, REPO);
  await land(ctxOf(w, waiting, heads, fakeCi().ci, events, w.git, failing), train, planLanding(train, new Set([cars[1]!.id]), m0));
  assert.equal(await w.remoteMain(), m0, "nothing landed on a failed read");
  assert.ok(!events.some((e) => e.kind === "left-car"), "and nobody left: the next pass reads again");
  for (let pass = 2; pass <= 3; pass++) {
    train = await loadTrain(w.db, REPO);
    await land(ctxOf(w, waiting, heads, fakeCi().ci, events, w.git, failing), train, planLanding(train, new Set([cars[1]!.id]), m0));
  }
  const left = events.filter((e) => e.kind === "left-car");
  assert.deepEqual(left.map((e) => e.item.number), [1], "the third failed read takes the PR out of the train");
  assert.ok(left[0]!.kind === "left-car" && /could not be read/.test(left[0]!.reason));
  assert.ok(events.some((e) => e.kind === "joined-car" && e.item.number === 2), "the PR behind it rides a rebuilt car");
  await w.db.close();
});

/** Two green cars whose PRs mira and dana approved; `answer` is what GitHub says of a login's permission, stored as the real read stores it. */
async function approvedCars(answer: (login: string) => AppPermission) {
  const w = await world();
  const two = await twoCars(w);
  await w.db.prepare("UPDATE item_state SET approved_by = CASE number WHEN 1 THEN 'mira' ELSE 'dana' END WHERE repo = 'app'").run();
  const events: MergeEvent[] = [];
  const permission: PermissionFn = async (db, login, repo) => {
    const a = answer(login);
    if (a.kind === "ok") await savePermissions(db, [{ login, repo, permission: a.permission, checkedAt: new Date().toISOString() }]);
    return a;
  };
  /** A pass `minutes` after the approvals. */
  const pass = async (minutes = 0, green?: ReadonlySet<number>) => {
    const ctx = ctxOf(w, two.waiting, two.heads, fakeCi().ci, events);
    const train = await loadTrain(w.db, REPO);
    await land({ ...ctx, now: new Date(Date.parse(T0) + minutes * 60_000), deps: { ...ctx.deps, permission } }, train, planLanding(train, new Set([two.cars[1]!.id]), two.m0), green);
  };
  const left = () => events.flatMap((e) => (e.kind === "left-car" ? [{ number: e.item.number, reason: e.reason }] : []));
  return { w, ...two, events, pass, left };
}
const FAILED: AppPermission = { kind: "error", why: "GitHub did not answer" };

test("the approver's write access is read right before the landing: one who lost it does not get their merge, one who has it does", async () => {
  const lost = await approvedCars((login) => ({ kind: "ok", permission: login === "mira" ? "read" : "write" }));
  // A check from before the approver lost access does not count.
  await savePermissions(lost.w.db, [{ login: "mira", repo: REPO, permission: "write", checkedAt: "2026-11-01T00:00:00.000Z" }]);
  await lost.pass();
  assert.equal(await lost.w.remoteMain(), lost.m0, "the default branch did not move");
  assert.deepEqual(await merged(lost.w.db), []);
  assert.deepEqual(lost.left().map((e) => e.number), [1], "the PR leaves its car");
  assert.match(lost.left()[0]!.reason, /mira/, "the reason names the approver");
  assert.ok(lost.events.some((e) => e.kind === "joined-car" && e.item.number === 2), "the PR behind it rides a rebuilt car");
  await lost.w.db.close();

  const kept = await approvedCars(() => ({ kind: "ok", permission: "write" }));
  await kept.pass();
  assert.equal(await kept.w.remoteMain(), kept.c2, "both cars landed");
  await kept.w.db.close();
});

test("an outage that hides several approvers' access merges nothing and asks nobody, counts once however often the lane passes, and the PRs go on once a read works", async () => {
  for (const answer of [FAILED, { kind: "unavailable" }] as AppPermission[]) {
    const c = await approvedCars(() => answer);
    for (const minute of [0, 0, 1, 2, 6, 7]) await c.pass(minute);
    assert.deepEqual(c.left(), [], "passes in one outage window count one failure");
    await c.pass(12);
    assert.deepEqual(c.left().map((e) => e.number).sort(), [1, 2], "the third counted failure takes the PRs out of the train");
    assert.equal(await c.w.remoteMain(), c.m0, "nothing landed on an unread permission");

    // An item reads the access again at most once in a while per process, so one kind of failure shows the recovery.
    for (const [number, login] of answer === FAILED ? [[1, "mira"], [2, "dana"]] as const : []) {
      const item = { repo: REPO, number };
      await c.w.db.prepare("INSERT INTO items (repo, number, kind, state, head_oid, base_ref, author, title) VALUES ('app', ?, 'pr', 'OPEN', ?, 'main', 'lee', 'One')").run(number, c.heads.get(number)!);
      const later: (() => Promise<unknown>)[] = [];
      const deps = {
        readLater: (_k: string, read: () => Promise<unknown>) => void later.push(read),
        approverAccess: (_db: unknown, l: string, repo: string) => savePermissions(c.w.db, [{ login: l, repo, permission: "write", checkedAt: new Date().toISOString() }]),
      };
      const merge = async () => { const f = await loadFacts(c.w.db, item, T0, deps); assert.ok(f?.kind === "pr"); return f.merge; };
      const held = await merge();
      assert.equal(held.approverUnread?.login, login, "the PR waits for the read");
      assert.equal(held.approverCanWrite, true, "which is no question to a person");
      assert.equal(later.length, 1, "the item reads the access again itself");
      await later[0]!();
      assert.ok(!(await merge()).approverUnread, "and goes on once that read works");
    }
    await c.w.db.close();
  }
});

test("a maintainer's merge command ends the wait for an approver whose access can never be read, and approves in their own name", async () => {
  // mira's account was renamed: GitHub answers 404 for good.
  const c = await approvedCars((login) => (login === "mira" ? { kind: "unavailable", notFound: true } : { kind: "ok", permission: "write" }));
  const item = { repo: REPO, number: 1 };
  for (const minute of [0, 6, 12]) await c.pass(minute);
  // Stored after the passes: without CI results, an earlier step of the item would take it out of the merge queue.
  await c.w.db.prepare("INSERT INTO items (repo, number, kind, state, head_oid, base_ref, author, title) VALUES ('app', 1, 'pr', 'OPEN', ?, 'main', 'lee', 'One')").run(c.heads.get(1)!);
  const merge = async (at: string) => { const f = await loadFacts(c.w.db, item, at, { readLater: () => {} }); assert.ok(f?.kind === "pr"); return { by: f.row.approved?.login, unread: f.merge.approverUnread }; };
  const at = new Date(Date.parse(T0) + 15 * 60_000).toISOString();
  assert.equal((await merge(at)).unread?.login, "mira");
  const r = await request(c.w.db, { actor: { login: "dana", githubId: 2 }, on: item, items: [], text: "merge", via: "github" }, {
    store: { tracked: async () => new Set([REPO]), disabled: async () => new Set(), refusal: async () => null, trainOff: async () => null }, readers: false, now: () => at,
  });
  assert.equal(r.kind, "applied", JSON.stringify(r));
  assert.deepEqual(await merge(at), { by: "dana", unread: null });
  await c.w.db.settled();
  await c.w.db.close();
});

test("an approver whose access cannot be read holds back only their car: the green car below it lands", async () => {
  const c = await approvedCars((login) => (login === "dana" ? FAILED : { kind: "ok", permission: "write" }));
  await c.pass(0, new Set(c.cars.map((x) => x.id)));
  assert.equal(await c.w.remoteMain(), c.c1);
  assert.deepEqual(await merged(c.w.db), [1]);
  assert.deepEqual(c.left(), [], "the car above waits for the next read");
  assert.deepEqual((await loadTrain(c.w.db, REPO)).cars.map((x) => x.id), [c.cars[1]!.id]);
  await c.w.db.close();
});

test("a read GitHub's rate limit holds back counts no failure, and a check that worked since the last failure starts the count afresh", async () => {
  const limited = await approvedCars(() => ({ kind: "error", why: "HTTP 403", limited: true }));
  for (const minute of [0, 10, 20, 30]) await limited.pass(minute);
  assert.deepEqual(limited.left(), []);
  assert.equal(await limited.w.remoteMain(), limited.m0, "nothing landed either");
  await limited.w.db.close();

  const c = await approvedCars((login) => (login === "mira" ? FAILED : { kind: "ok", permission: "write" }));
  await c.pass(0);
  await c.pass(10);
  // Another surface read it in between, too long ago by now for the landing to use.
  await savePermissions(c.w.db, [{ login: "mira", repo: REPO, permission: "write", checkedAt: new Date(Date.parse(T0) + 15 * 60_000).toISOString() }]);
  await c.pass(20);
  await c.pass(30);
  assert.deepEqual(c.left(), [], "the failures before that check do not count");
  await c.pass(40);
  assert.deepEqual(c.left().map((e) => e.number), [1]);
  await c.w.db.close();
});

test("a PR whose approval is gone at the landing leaves its car", async () => {
  const c = await approvedCars(() => ({ kind: "ok", permission: "write" }));
  await c.w.db.prepare("UPDATE item_state SET approved_by = NULL, approved_at = NULL WHERE repo = 'app' AND number = 1").run();
  await c.pass();
  assert.equal(await c.w.remoteMain(), c.m0, "it did not land");
  assert.deepEqual(c.left().map((e) => e.number), [1]);
  await c.w.db.close();
});

test("a fresh outside finding at the landing takes its PR out only while a fix-up would start for it, and a failed read takes nobody out", async () => {
  const eve = { id: "T1", isResolved: false, isOutdated: false, path: "src/a.rs", line: 3, head: { nodes: [{ id: "C1", url: null, author: { login: "eve" }, createdAt: "2026-12-01T09:00:00.000Z", body: "The width overflows here." }] }, tail: { nodes: [] } };
  const pass = async (before: (w: W) => Promise<void>, outside: Map<number, unknown[] | "fail">) => {
    const w = await world();
    const { m0, cars, waiting, heads } = await twoCars(w);
    await savePermissions(w.db, [{ login: "eve", repo: REPO, permission: "write", checkedAt: new Date().toISOString() }, { login: "sam", repo: REPO, permission: "read", checkedAt: new Date().toISOString() }]);
    await before(w);
    const events: MergeEvent[] = [];
    const train = await loadTrain(w.db, REPO);
    await land(ctxOf(w, waiting, heads, fakeCi().ci, events, w.git, undefined, outside), train, planLanding(train, new Set([cars[1]!.id]), m0));
    const out = { left: events.filter((e) => e.kind === "left-car").map((e) => e.item.number), moved: (await w.remoteMain()) !== m0 };
    await w.db.close();
    return out;
  };
  const found = new Map([[1, [eve]]]);
  assert.deepEqual((await pass(async () => {}, found)).left, [1], "a fix-up would start: the PR leaves its car");
  // Someone who cannot write to the repo, and someone whose permission nothing can read.
  for (const login of ["sam", "stranger"]) {
    const by = { ...eve, head: { nodes: [{ ...eve.head.nodes[0], author: { login } }] } };
    assert.deepEqual(await pass(async () => {}, new Map([[1, [by]]])), { left: [], moved: true }, `${login} has no confirmed write access: the PR lands`);
  }
  const resolved = (login: string, thread: object = eve) => new Map([[1, [{ ...thread, isResolved: true, resolvedBy: { login } }]]]);
  assert.deepEqual((await pass(async () => {}, resolved("sam"))).left, [1], "someone without write access resolved the writer's thread: it still takes the PR out");
  assert.deepEqual(await pass(async () => {}, resolved("eve")), { left: [], moved: true }, "a writer resolved it: the PR lands");
  const rabbit = { ...eve, head: { nodes: [{ ...eve.head.nodes[0], author: { login: "coderabbitai", __typename: "Bot" } }] } };
  assert.deepEqual(await pass(async () => {}, resolved("sam", rabbit)), { left: [], moved: true }, "anyone's resolution closes an app's thread");
  const paused = await pass(async (w) => { await w.db.prepare("UPDATE tracked_repos SET fix_on = 0 WHERE name = ?").run(REPO); }, found);
  assert.deepEqual(paused, { left: [], moved: true }, "the repo's Fix switch is off: it lands with the finding");
  const usedUp = await pass(async (w) => {
    const session = await insertSession(w.db, { item: { repo: REPO, number: 1 }, form: "push", workspaceId: null, head: null, lastCallId: null, startedAt: T0 });
    for (let i = 0; i < 2; i++) {
      const task = await insertTask(w.db, { item: { repo: REPO, number: 1 }, kind: "fix", scope: null, pushes: true, instruction: null, trigger: { parts: [], outsideOnly: true }, requestedBy: null, headAtStart: "a".repeat(40) }, T0);
      await moveTask(w.db, task.id, ["queued"], { state: "done", at: T0, outcome: "nothing-to-do", sessionId: session.id });
    }
  }, found);
  assert.deepEqual(usedUp, { left: [], moved: true }, "the approval's outside fix-ups are used up: it lands with the finding");
  const once = await pass(async (w) => {
    const task = await insertTask(w.db, { item: { repo: REPO, number: 1 }, kind: "fix", scope: null, pushes: true, instruction: null, trigger: { parts: [], outsideOnly: true }, requestedBy: null, headAtStart: "a".repeat(40) }, T0);
    await moveTask(w.db, task.id, ["queued"], { state: "done", at: T0, outcome: "failed" });
  }, found);
  assert.deepEqual(once, { left: [], moved: true }, "a fix-up for the finding failed: it lands with it");
  const denied = await pass(async (w) => {
    await w.db.prepare("INSERT INTO items (repo, number, kind, state, title, author, head_oid, head_repo, maintainer_can_modify, created_at, updated_at) VALUES ('app', 1, 'pr', 'OPEN', 'PR 1', 'lee', 'h1', 'lee/app', 0, ?, ?)").run(T0, T0);
  }, found);
  assert.deepEqual(denied, { left: [], moved: true }, "the author's fork takes no push from AutoCraft: it lands with the finding");
  const failed = await pass(async () => {}, new Map([[1, "fail"]]));
  assert.deepEqual(failed, { left: [], moved: false }, "a failed read takes nobody out: the landing waits for the next pass");
});

test("a PR pushed to between the landing's guard and its fast-forward is not recorded merged", async () => {
  const w = await world();
  const { m0, c2, cars, waiting, heads } = await twoCars(w);
  const pr2 = heads.get(2)!;
  const moved = "f".repeat(40);
  // The guard reads PR 2 at its car head; the read after the push shows the contributor's new head.
  const live = new Map<number, string | ((read: number) => string)>([[1, heads.get(1)!], [2, (n) => (n === 1 ? pr2 : moved)]]);
  const { ci } = fakeCi();
  const events: MergeEvent[] = [];
  const train = await loadTrain(w.db, REPO);
  await land(ctxOf(w, waiting, live, ci, events), train, planLanding(train, new Set([cars[1]!.id]), m0));
  assert.equal(await w.remoteMain(), c2, "the car landed");
  assert.deepEqual(events.filter((e) => e.kind === "merged").map((e) => e.item.number), [1]);
  assert.deepEqual(await merged(w.db), [1], "only the PR GitHub shows at its landed head is recorded merged");
  const left = events.filter((e) => e.kind === "left-car");
  assert.deepEqual(left.map((e) => e.item.number), [2], "the moved PR goes back to the item core");
  await w.db.close();
});

/** A hold, as the item core stores it: the PR is parked and out of the merge queue. */
const hold = async (db: Db, number: number) => {
  await db.prepare("UPDATE item_state SET state = 'parked', parked_kind = 'hold', parked_by = 'mira', parked_at = ?, wait_kind = NULL, wait_ref = NULL, wait_since = NULL, wait_detail = NULL, merge_head = NULL, merge_mode = NULL, merge_queued_at = NULL, merge_paused = NULL WHERE repo = 'app' AND number = ?").run(T0, number);
};

/** A merge pause (the repo's switch), as the item core stores it: out of the merge queue, marked paused at the head it was queued at. */
const pause = async (db: Db, number: number, head: string) => {
  await db.prepare("UPDATE item_state SET wait_kind = 'paused', wait_ref = 'switch:app', wait_since = ?, wait_detail = ?, merge_head = NULL, merge_mode = NULL, merge_queued_at = NULL, merge_paused = ? WHERE repo = 'app' AND number = ?")
    .run(T0, JSON.stringify({ by: "switch", step: "merge" }), JSON.stringify({ head, at: T0 }), number);
};

/** The pause lifted: next() queues the PR again at the same head and clears the mark. */
const unpause = async (db: Db, number: number, head: string) => {
  await db.prepare("UPDATE item_state SET wait_kind = 'ci', wait_ref = 'queue:app', wait_since = ?, wait_detail = NULL, merge_head = ?, merge_mode = 'batch', merge_queued_at = ?, merge_paused = NULL WHERE repo = 'app' AND number = ?")
    .run(T0, head, T0, number);
};

/** A car builder over the test's commits: every PR merges cleanly. */
const buildOf = (w: W, built: BuildInput[] = []) => async (_git: unknown, input: BuildInput) => {
  built.push(input);
  const tip = await w.commit(`car on ${input.base.slice(0, 7)}`, input.base, ...input.prs.map((p) => p.head));
  return { tip, merged: input.prs.map((p) => ({ number: p.number, head: p.head, commit: tip, resolved: false })), unresolved: [], later: [] };
};

test("a held PR leaves its built car on the next pass: the car and those above are rebuilt without it", async () => {
  const w = await world();
  const { m0, cars, waiting, heads } = await twoCars(w);
  await hold(w.db, 1);
  const { ci, calls } = fakeCi();
  // GitHub's open PR of a reused branch is the old car's: the start adopts it.
  const start = ci.start;
  ci.start = async (car) => {
    const i = cars.findIndex((c) => c.branch === car.branch);
    return i < 0 ? await start(car) : { ok: true, pr: { number: 901 + i, url: `https://github.com/home-org/app/pull/${901 + i}` }, fork: "home-org/app", at: T0 };
  };
  const events: MergeEvent[] = [];
  const built: BuildInput[] = [];
  // The pass's queue: the held PR is no longer in it.
  const ctx = { ...ctxOf(w, waiting.filter((x) => x.item.number !== 1), heads, ci, events), params: { layer: 4, runs: 4 } as PassCtx["params"] };
  const after = await leftQueue(ctx, await loadTrain(w.db, REPO), { build: buildOf(w, built) as never, who: { name: "t", email: "t@example.com" } });

  // The rebuilt car of PR 2 reuses the oldest open integration PR, the bottom car's; the other is spare: its runs are cancelled and
  // the rebuild closes no PR (the sweep closes a spare once nothing waits for a car).
  assert.deepEqual(calls.filter((c) => c.op === "close").map((c) => c.car), [], "no PR is closed");
  assert.deepEqual(calls.filter((c) => c.op === "cancel").map((c) => c.car).sort(), cars.map((c) => c.id).sort(), "the runs of both old cars are cancelled");
  assert.equal(after.cars[0]!.branch, cars[0]!.branch, "the rebuilt car pushes to the bottom car's branch");
  const old = await w.db.k.selectFrom("merge_batches").select(["state", "rebuild_reason", "branch_gone"]).where("id", "in", cars.map((c) => c.id)).orderBy("id").execute();
  assert.ok(old.every((r) => r.state === "superseded" && r.rebuild_reason === "left"), "they are superseded as rebuilt because a PR left");
  assert.deepEqual(old.map((r) => r.branch_gone), [1, 0], "the reused car handed its branch over, so the sweep leaves its PR; the other is swept");
  assert.deepEqual(after.cars.map((c) => c.members.map((m) => m.number)), [[2]], "the PR above rides on without the held one");
  assert.equal(after.cars[0]!.base, m0, "rebuilt from the held PR's car");
  assert.equal(after.cars[0]!.state, "open", "its CI started");
  assert.deepEqual(events.filter((e) => e.kind === "left-car").map((e) => [e.item.number, e.kind === "left-car" ? e.car : 0]), [[1, cars[0]!.id]], "the held PR left its car, and only it");
  assert.deepEqual((await loadTrain(w.db, REPO)).cars.flatMap((c) => c.members.map((m) => m.number)), [2]);
  await w.db.close();
});

/**
 * Three open cars: car 1 [1] on `main`, car 2 [2] on it and car 3 [3, 4] on that. Car 2 is red since `failedAt` and carries the note
 * of its wait for the car below; car 1 still runs, or (`below: "ended"`) has a failed job of its own, so car 2 waits for nothing. PR 3
 * is held and PR 5 waits in no car. With `moved`, car 2 is a moved car (failure.ts moveRed) carrying that note: its own CI failed
 * since `failedAt` ("failed"), or still runs with no failed job of its own ("running"). Runs leftQueue and returns the red car's id,
 * the whole train after (kept cars included) and the events.
 */
async function leftAboveRed(failedAt: string, below: "running" | "ended" = "running", moved: "no" | "failed" | "running" = "no") {
  const w = await world();
  const m0 = await w.commit("base");
  await w.pushMain(m0);
  await saveMainMark(w.db, REPO, { sha: m0, by: "train", at: T0 });
  const [pr1, pr2, pr3, pr4, pr5] = [await w.commit("pr 1", m0), await w.commit("pr 2", m0), await w.commit("pr 3", m0), await w.commit("pr 4", m0), await w.commit("pr 5", m0)];
  const c1 = await w.commit("Merge #1", m0, pr1);
  const c2 = await w.commit("Merge #2", c1, pr2);
  const c3 = await w.commit("Merge #3, #4", c2, pr3, pr4);
  const [a, b, c] = await openBurst(w.db, [
    { repo: REPO, base: m0, tip: c1, below: null, root: m0, members: [{ number: 1, head: pr1, resolved: false }], state: "open" },
    { repo: REPO, base: c1, tip: c2, below: null, root: m0, members: [{ number: 2, head: pr2, resolved: false }], state: "open", ...(moved !== "no" && { moved: true }) },
    { repo: REPO, base: c2, tip: c3, below: null, root: m0, members: [{ number: 3, head: pr3, resolved: false }, { number: 4, head: pr4, resolved: false }], state: "open" },
  ], T0, "test");
  await updateCars(w.db, REPO, [a!, b!, c!].map((x, i) => ({ id: x.id, at: T0, set: { pr: { number: 901 + i, url: `https://github.com/home-org/app/pull/${901 + i}` }, fork: "home-org/app", prAt: T0 } })));
  await updateCars(w.db, REPO, [{ id: b!.id, at: T0, set: { firstFailedAt: moved === "running" ? null : failedAt, summary: "its CI failed; it waits for the car below, whose CI still runs" } }]);
  if (below === "ended") await updateCars(w.db, REPO, [{ id: a!.id, at: T0, set: { firstFailedAt: T0 } }]);
  const waiting = await queue(w.db, [{ number: 1, head: pr1 }, { number: 2, head: pr2 }, { number: 3, head: pr3 }, { number: 4, head: pr4 }, { number: 5, head: pr5 }]);
  await hold(w.db, 3);
  const { ci } = fakeCi();
  const events: MergeEvent[] = [];
  const heads = new Map([[1, pr1], [2, pr2], [3, pr3], [4, pr4], [5, pr5]]);
  const ctx = { ...ctxOf(w, waiting.filter((x) => x.item.number !== 3), heads, ci, events), params: { layer: 4, runs: 4, ciMs: 30 * 60_000 } as PassCtx["params"] };
  const after = await leftQueue(ctx, await loadTrain(w.db, REPO), { build: buildOf(w) as never, who: { name: "t", email: "t@example.com" } });
  await w.db.close();
  return { red: b!.id, after, events };
}

test("a car a PR left above a red car waiting for a running car below is rebuilt with its own PRs only, not the waiting ones", async () => {
  const { red, after, events } = await leftAboveRed(T0);
  assert.equal(after.cars[1]!.id, red, "the red car is kept");
  assert.deepEqual(after.cars.slice(2).map((c) => c.members.map((m) => m.number)), [[4]], "the rebuilt car holds the old car's PR that stayed");
  assert.ok(!events.some((e) => e.kind === "joined-car" && e.item.number === 5), "the waiting PR joins no car");
  assert.ok(!after.cars.some((c) => c.members.some((m) => m.number === 5)));
});

test("once the red car's hold ended, the waiting PRs are packed into the rebuild above it", async () => {
  const { red, after, events } = await leftAboveRed(new Date(Date.parse(T0) - 2 * 3_600_000).toISOString());
  assert.equal(after.cars[1]!.id, red, "the red car is kept");
  assert.deepEqual(after.cars.slice(2).flatMap((c) => c.members.map((m) => m.number)).sort(), [4, 5], "the waiting PR is packed with the old car's PR");
  assert.ok(events.some((e) => e.kind === "joined-car" && e.item.number === 5));
});

test("a red car's note of a wait that ended, with no car below running, holds no waiting PR off it", async () => {
  const { red, after, events } = await leftAboveRed(T0, "ended");
  assert.equal(after.cars[1]!.id, red, "the red car is kept");
  assert.deepEqual(after.cars.slice(2).flatMap((c) => c.members.map((m) => m.number)).sort(), [4, 5], "step 5 stacks cars on it, so the waiting PR is packed");
  assert.ok(events.some((e) => e.kind === "joined-car" && e.item.number === 5));
});

test("a moved car whose own CI failed and waits for a running car below holds the waiting PRs off it, outside its triage", async () => {
  const { red, after, events } = await leftAboveRed(T0, "running", "failed");
  assert.equal(after.cars[1]!.id, red, "the moved car is kept");
  assert.deepEqual(after.cars.slice(2).map((c) => c.members.map((m) => m.number)), [[4]], "the rebuilt car holds the old car's PR that stayed");
  assert.ok(!events.some((e) => e.kind === "joined-car" && e.item.number === 5), "the waiting PR joins no car");
});

test("a moved car whose CI still runs holds no waiting PR off it, whatever note it carried over", async () => {
  const { red, after, events } = await leftAboveRed(T0, "running", "running");
  assert.equal(after.cars[1]!.id, red, "the moved car is kept");
  assert.deepEqual(after.cars.slice(2).flatMap((c) => c.members.map((m) => m.number)).sort(), [4, 5], "the waiting PR is packed");
  assert.ok(events.some((e) => e.kind === "joined-car" && e.item.number === 5));
});

test("a car whose member's repo is paused keeps its integration PR open and does not land, and lands once the pause lifts", async () => {
  const w = await world();
  const { m0, c2, cars, waiting, heads } = await twoCars(w);
  await pause(w.db, 1, heads.get(1)!);
  const { ci, calls } = fakeCi();
  const events: MergeEvent[] = [];
  const paused = await mergePausedRows(w.db, REPO);
  const ctx = { ...ctxOf(w, waiting.filter((x) => x.item.number !== 1), heads, ci, events), params: { layer: 4, runs: 4 } as PassCtx["params"], paused };
  const train = await loadTrain(w.db, REPO);
  const after = await leftQueue(ctx, train, { build: buildOf(w) as never, who: { name: "t", email: "t@example.com" } });
  assert.deepEqual(after, train, "no car is rebuilt for the pause");
  assert.deepEqual(calls, [], "no integration PR is closed");
  assert.equal(events.length, 0, "no PR leaves its car");

  await land(ctx, after, planLanding(after, new Set([cars[1]!.id]), m0));
  assert.equal(await w.remoteMain(), m0, "the pause holds the landing back");
  assert.deepEqual(await merged(w.db), []);
  assert.ok(!events.some((e) => e.kind === "merged" || e.kind === "left-car"), "the paused PR stays in its car");
  const open = await loadTrain(w.db, REPO);
  assert.deepEqual(open.cars.map((c) => [c.id, c.state, c.pr?.number]), after.cars.map((c) => [c.id, "open", c.pr?.number]), "both cars are still open with their PRs");

  await unpause(w.db, 1, heads.get(1)!);
  const lifted = ctxOf(w, waiting, heads, ci, events);
  await land(lifted, open, planLanding(open, new Set([cars[1]!.id]), m0));
  assert.equal(await w.remoteMain(), c2, "the car lands once its PR is queued again");
  assert.deepEqual(await merged(w.db), [1, 2]);
  await w.db.close();
});

test("planLanding stops below a paused car and selects the highest green car beneath it", async () => {
  const w = await world();
  const { m0, c1, cars } = await twoCars(w);
  const train = await loadTrain(w.db, REPO);
  const bothGreen = new Set(cars.map((c) => c.id));
  assert.deepEqual(planLanding(train, bothGreen, m0, new Set(), new Set([cars[1]!.id])), { kind: "car", car: cars[0]!.id, tip: c1, expected: m0, carried: [] }, "a paused upper car stops the plan below it");
  assert.deepEqual(planLanding(train, bothGreen, m0, new Set(), new Set([cars[0]!.id])), { kind: "none" }, "a paused bottom car holds back the whole stack");
  assert.deepEqual(planLanding(train, new Set([cars[1]!.id]), m0, new Set(), new Set([cars[1]!.id])), { kind: "none" }, "no lower car lands when none below the paused car is green");
  await w.db.close();
});

test("trainPass lands a green car below a paused member's car while keeping the paused car open", async () => {
  const w = await world();
  const { c1, c2, cars, waiting, heads } = await twoCars(w);
  await pause(w.db, 2, heads.get(2)!);
  const { ci, calls } = fakeCi();
  const greenCi: CarCi = { ...ci, read: async () => ({ state: "green", ended: true, runs: [], first: null, at: T0 }) };
  const paused = await mergePausedRows(w.db, REPO);
  const deps = { exec: w.exec, querier: querier(heads) as never, ci: greenCi, now: () => new Date(T0), root: dirname(w.git.dir), mainHead: async () => await w.remoteMain() };
  const pass1 = await trainPass(w.db, REPO, waiting.filter((x) => x.item.number !== 2), { paused, log: () => {} }, deps);
  assert.equal(await w.remoteMain(), c1, "the green lower car lands while the upper car's member is paused");
  assert.deepEqual(await merged(w.db), [1]);
  assert.deepEqual(pass1.events.filter((e) => e.kind === "merged").map((e) => e.item.number), [1]);
  assert.ok(!pass1.events.some((e) => e.kind === "left-car"), "the paused PR stays in its car");
  assert.deepEqual(calls, [], "no integration PR is closed or cancelled");
  const mid = await loadTrain(w.db, REPO);
  assert.deepEqual(mid.cars.map((c) => [c.id, c.state, c.base, c.tip, c.pr?.number]), [[cars[1]!.id, "open", c1, c2, 902]], "the paused upper car stays open on the new default branch head");
  await w.db.close();
});

test("a paused upper car left open after a lower car landed lands once its pause lifts", async () => {
  const w = await world();
  const { c2, waiting, heads } = await twoCars(w);
  await pause(w.db, 2, heads.get(2)!);
  const { ci } = fakeCi();
  const greenCi: CarCi = { ...ci, read: async () => ({ state: "green", ended: true, runs: [], first: null, at: T0 }) };
  const paused = await mergePausedRows(w.db, REPO);
  const deps = { exec: w.exec, querier: querier(heads) as never, ci: greenCi, now: () => new Date(T0), root: dirname(w.git.dir), mainHead: async () => await w.remoteMain() };
  await trainPass(w.db, REPO, waiting.filter((x) => x.item.number !== 2), { paused, log: () => {} }, deps);

  await unpause(w.db, 2, heads.get(2)!);
  const pass2 = await trainPass(w.db, REPO, waiting.filter((x) => x.item.number === 2), { log: () => {} }, deps);
  assert.equal(await w.remoteMain(), c2, "the upper car lands once its pause lifts");
  assert.deepEqual(await merged(w.db), [1, 2]);
  assert.deepEqual(pass2.events.filter((e) => e.kind === "merged").map((e) => e.item.number), [2]);
  assert.deepEqual((await loadTrain(w.db, REPO)).cars, []);
  await w.db.close();
});

test("a member paused after planning holds back only its car while a lower green car lands without carrying an ungreen car between them", async () => {
  const w = await world();
  const m0 = await w.commit("base");
  await w.pushMain(m0);
  await saveMainMark(w.db, REPO, { sha: m0, by: "train", at: T0 });
  const pr1 = await w.commit("pr 1", m0);
  const pr2 = await w.commit("pr 2", m0);
  const pr3 = await w.commit("pr 3", m0);
  const c1 = await w.commit("Merge #1", m0, pr1);
  const c2 = await w.commit("Merge #2", c1, pr2);
  const c3 = await w.commit("Merge #3", c2, pr3);
  const cars = await openBurst(w.db, [
    { repo: REPO, base: m0, tip: c1, below: null, root: m0, members: [{ number: 1, head: pr1, resolved: false }], state: "open" },
    { repo: REPO, base: c1, tip: c2, below: null, root: m0, members: [{ number: 2, head: pr2, resolved: false }], state: "open" },
    { repo: REPO, base: c2, tip: c3, below: null, root: m0, members: [{ number: 3, head: pr3, resolved: false }], state: "open" },
  ], T0, "test");
  await updateCars(w.db, REPO, cars.map((c, i) => ({ id: c.id, at: T0, set: { pr: { number: 901 + i, url: `https://github.com/home-org/app/pull/${901 + i}` }, fork: "home-org/app", prAt: T0 } })));
  const waiting = await queue(w.db, [{ number: 1, head: pr1 }, { number: 2, head: pr2 }, { number: 3, head: pr3 }]);
  const heads = new Map([[1, pr1], [2, pr2], [3, pr3]]);

  const train = await loadTrain(w.db, REPO);
  const green = new Set([cars[0]!.id, cars[2]!.id]);
  const plan = planLanding(train, green, m0);
  assert.deepEqual(plan, { kind: "car", car: cars[2]!.id, tip: c3, expected: m0, carried: [cars[0]!.id, cars[1]!.id] });

  // PR #3 is paused after the landing was planned.
  await pause(w.db, 3, pr3);
  const { ci, calls } = fakeCi();
  const events: MergeEvent[] = [];
  const after = await land(ctxOf(w, waiting, heads, ci, events), train, plan, green);
  assert.equal(await w.remoteMain(), c1, "only the green car below lands; the ungreen middle car is not carried");
  assert.deepEqual(await merged(w.db), [1]);
  assert.deepEqual(events.filter((e) => e.kind === "merged").map((e) => e.item.number), [1]);
  assert.ok(!events.some((e) => e.kind === "left-car"), "no car is rebuilt");
  assert.deepEqual(calls, [], "the remaining cars keep their integration PRs and runs");
  assert.deepEqual(after.cars.map((c) => [c.id, c.state, c.base, c.tip]), [[cars[1]!.id, "open", c1, c2], [cars[2]!.id, "open", c2, c3]]);
  await w.db.close();
});

test("a paused PR that is then held still leaves its car, and the cars above are rebuilt without it", async () => {
  const w = await world();
  const { m0, cars, waiting, heads } = await twoCars(w);
  await pause(w.db, 1, heads.get(1)!);
  await hold(w.db, 1);
  const { ci, calls } = fakeCi();
  const events: MergeEvent[] = [];
  const paused = await mergePausedRows(w.db, REPO);
  assert.equal(paused.size, 0, "the hold cleared the pause mark");
  const ctx = { ...ctxOf(w, waiting.filter((x) => x.item.number !== 1), heads, ci, events), params: { layer: 4, runs: 4 } as PassCtx["params"], paused };
  const after = await leftQueue(ctx, await loadTrain(w.db, REPO), { build: buildOf(w) as never, who: { name: "t", email: "t@example.com" } });
  assert.deepEqual(calls.filter((c) => c.op === "close").map((c) => c.car), [], "the rebuilt car reuses the oldest PR, the held PR's car's; the other is left spare, not closed");
  const old = await w.db.k.selectFrom("merge_batches").select(["state", "rebuild_reason"]).where("id", "in", cars.map((c) => c.id)).execute();
  assert.ok(old.every((r) => r.state === "superseded" && r.rebuild_reason === "left"));
  assert.deepEqual(after.cars.map((c) => c.members.map((m) => m.number)), [[2]], "the PR above rides on without the held one");
  assert.equal(after.cars[0]!.base, m0);
  assert.deepEqual(events.filter((e) => e.kind === "left-car").map((e) => e.item.number), [1], "only the held PR left its car");
  await w.db.close();
});

test("a car that waits for its model triage keeps the triaged PR the CI fix task took out of the queue", async () => {
  const w = await world();
  const { waiting, heads } = await twoCars(w);
  const before = await loadTrain(w.db, REPO);
  await updateCars(w.db, REPO, [{ id: before.cars[1]!.id, at: T0, set: { fixAt: T0, summary: `${CAR_FIX_NOTE}; it waits for its triage in task #9` } }]);
  const { ci, calls } = fakeCi();
  const events: MergeEvent[] = [];
  const ctx = { ...ctxOf(w, waiting.filter((x) => x.item.number !== 2), heads, ci, events), params: { layer: 4, runs: 4 } as PassCtx["params"] };
  const train = await loadTrain(w.db, REPO);
  const after = await leftQueue(ctx, train, { build: buildOf(w) as never, who: { name: "t", email: "t@example.com" } });
  assert.deepEqual(after, train, "the car is left to its triage");
  assert.deepEqual(calls, []);
  assert.deepEqual(events, []);
  await w.db.close();
});

test("a PR that left a car below a car waiting for its triage does not close the triage car", async () => {
  const w = await world();
  const { waiting, heads } = await twoCars(w);
  const before = await loadTrain(w.db, REPO);
  await updateCars(w.db, REPO, [{ id: before.cars[1]!.id, at: T0, set: { fixAt: T0, summary: `${CAR_FIX_NOTE}; it waits for its triage in task #9` } }]);
  await hold(w.db, 1);
  const { ci, calls } = fakeCi();
  const events: MergeEvent[] = [];
  const ctx = { ...ctxOf(w, waiting.filter((x) => x.item.number !== 1), heads, ci, events), params: { layer: 4, runs: 4 } as PassCtx["params"] };
  const train = await loadTrain(w.db, REPO);
  const after = await leftQueue(ctx, train, { build: buildOf(w) as never, who: { name: "t", email: "t@example.com" } });
  assert.deepEqual(after, train, "no car is closed while the triage waits");
  assert.deepEqual(calls, []);
  assert.deepEqual(events, []);
  await w.db.close();
});

test("a landing refused below a car waiting for its triage leaves both cars until the triage ends", async () => {
  for (const why of ["held", "review"] as const) {
    const w = await world();
    const { m0, cars, waiting, heads } = await twoCars(w);
    await updateCars(w.db, REPO, [{ id: cars[1]!.id, at: T0, set: { fixAt: T0, summary: `${CAR_FIX_NOTE}; it waits for its triage in task #9` } }]);
    // PR 2 is out of the queue while its car's triage runs; PR 1 is held, or a maintainer's changes-requested review keeps it out.
    if (why === "held") await hold(w.db, 1);
    const reviews = why === "review" ? new Map([[1, [{ login: "dana", state: "CHANGES_REQUESTED", at: "2026-12-01T09:00:00.000Z" }]]]) : undefined;
    const { ci, calls } = fakeCi();
    const events: MergeEvent[] = [];
    const queued = waiting.filter((x) => x.item.number !== 2 && (why !== "held" || x.item.number !== 1));
    const ctx = { ...ctxOf(w, queued, heads, ci, events, w.git, reviews), params: { layer: 4, runs: 4 } as PassCtx["params"] };
    const train = await loadTrain(w.db, REPO);
    const after = await land(ctx, train, planLanding(train, new Set([cars[0]!.id]), m0));
    assert.ok(!calls.some((c) => c.op === "close" || c.op === "cancel"), `${why}: no car is closed or cancelled`);
    assert.ok(!events.some((e) => e.kind === "left-car"), `${why}: no PR leaves its car`);
    assert.equal(await w.remoteMain(), m0, `${why}: the default branch did not move`);
    assert.deepEqual(await merged(w.db), []);
    assert.deepEqual(after, train, `${why}: the train is left to the triage`);
    await w.db.close();
  }
});

test("a green car still marked as waiting for its triage does not hold a refused landing below it", async () => {
  const w = await world();
  const { m0, cars, waiting, heads } = await twoCars(w);
  // The fresh CI of a car passed after its triage wait was written on it.
  await updateCars(w.db, REPO, [{ id: cars[1]!.id, at: T0, set: { fixAt: T0, summary: `${CAR_FIX_NOTE}; it waits for its triage in task #9` } }]);
  await hold(w.db, 1);
  const events: MergeEvent[] = [];
  const ctx = ctxOf(w, waiting.filter((x) => x.item.number !== 1), heads, fakeCi().ci, events);
  const train = await loadTrain(w.db, REPO);
  await land(ctx, train, planLanding(train, new Set(cars.map((c) => c.id)), m0));
  assert.equal(await w.remoteMain(), m0, "the default branch did not move");
  assert.deepEqual(events.filter((e) => e.kind === "left-car").map((e) => e.item.number), [1], "the held PR leaves its car");
  assert.ok(events.some((e) => e.kind === "joined-car" && e.item.number === 2), "the PR above it rides a rebuilt car");
  await w.db.close();
});

/**
 * A packed car A [1, 2] on `main`, car B [3] on it, both open, and on top the moved car M [4, 5] (failure.ts moveRed) of red car R,
 * unstarted while its triage, a queued ci-fix task on PR 5 asked for R, runs with PR 5 out of the merge queue. `waiting` holds 1–4.
 */
async function movedTrain(w: W) {
  const m0 = await w.commit("base");
  await w.pushMain(m0);
  await saveMainMark(w.db, REPO, { sha: m0, by: "train", at: T0 });
  const heads = new Map<number, string>();
  for (let i = 1; i <= 5; i++) heads.set(i, await w.commit(`pr ${i}`, m0));
  const h = (i: number) => heads.get(i)!;
  const member = (i: number) => ({ number: i, head: h(i), resolved: false });
  const ca = await w.commit("Merge #1 #2", m0, h(1), h(2));
  const cb = await w.commit("Merge #3", ca, h(3));
  const cm = await w.commit("Merge #4 #5", cb, h(4), h(5));
  const [red] = await openBurst(w.db, [{ repo: REPO, base: m0, tip: await w.commit("Merge #4 #5 (red)", m0, h(4), h(5)), below: null, root: m0, members: [member(4), member(5)], state: "open" }], T0, "red");
  await updateCars(w.db, REPO, [{ id: red!.id, at: T0, set: { state: "superseded", rebuildReason: "below" } }]);
  const task = await insertTask(w.db, { item: { repo: REPO, number: 5 }, kind: "ci-fix", scope: null, pushes: true, instruction: null, trigger: { carFix: { car: red!.id, tip: red!.tip, base: m0, prs: [4, 5] } }, requestedBy: null, headAtStart: h(5) }, T0);
  const summary = `${CAR_FIX_NOTE}; it waits for its triage in task #${task.id}, until 12:00 UTC at the latest`;
  const [a, b, m] = await openBurst(w.db, [
    { repo: REPO, base: m0, tip: ca, below: null, root: m0, members: [member(1), member(2)], state: "open" },
    { repo: REPO, base: ca, tip: cb, below: null, root: m0, members: [member(3)], state: "open" },
    { repo: REPO, base: cb, tip: cm, below: null, root: m0, members: [member(4), member(5)], state: "checking", parentId: red!.id, moved: true, fixAt: T0, fixTask: task.id, summary },
  ], T0, "test");
  await updateCars(w.db, REPO, [a!, b!].map((c, i) => ({ id: c.id, at: T0, set: { pr: { number: 901 + i, url: `https://github.com/home-org/app/pull/${901 + i}` }, fork: "home-org/app", prAt: T0 } })));
  const waiting = await queue(w.db, [1, 2, 3, 4].map((i) => ({ number: i, head: h(i) })));
  return { m0, cars: [a!, b!, m!], waiting, heads, task, summary };
}

test("a PR that left a car below a moved car waiting for its triage is rebuilt out: the cars are repacked and the moved car keeps its triage on top", async () => {
  const w = await world();
  const { m0, cars, waiting, heads, task, summary } = await movedTrain(w);
  const m = cars[2]!;
  await hold(w.db, 1);
  const { ci } = fakeCi();
  const events: MergeEvent[] = [];
  const ctx = { ...ctxOf(w, waiting.filter((x) => x.item.number !== 1), heads, ci, events), params: { layer: 4, runs: 4 } as PassCtx["params"] };
  const after = await leftQueue(ctx, await loadTrain(w.db, REPO), { build: buildOf(w) as never, who: { name: "t", email: "t@example.com" } });

  assert.deepEqual(events.filter((e) => e.kind === "left-car").map((e) => e.item.number), [1], "only the held PR leaves");
  assert.ok(!events.some((e) => e.kind === "car-fix-ended"), "the triage goes on");
  const old = await w.db.k.selectFrom("merge_batches").select(["state", "rebuild_reason"]).where("id", "in", cars.map((c) => c.id)).execute();
  assert.ok(old.length === 3 && old.every((r) => r.state === "superseded" && r.rebuild_reason === "left"), "A, B and the moved car are rebuilt because a PR left");
  const top = after.cars.at(-1)!;
  const under = after.cars.slice(0, -1);
  assert.deepEqual(under.flatMap((c) => c.members.map((x) => x.number)).sort(), [2, 3], "the PRs below ride on without the held one");
  assert.ok(under.length < 2, "packed into fewer cars than A and B");
  assert.equal(under[0]!.base, m0);
  assert.deepEqual(top.members.map((x) => x.number), [4, 5], "the moved car keeps the PR its triage took out of the queue");
  assert.equal(top.moved, true);
  assert.equal(top.fixAt, m.fixAt);
  assert.equal(top.fixTask, task.id);
  assert.equal(top.summary, summary);
  assert.equal(top.parentId, m.id, "its lineage goes back through the old moved car");
  assert.equal(top.state, "checking", "it waits for its triage's PR to start");
  await w.db.close();
});

test("a green packed car with a member that left does not cancel the moved car's triage through the landing guard", async () => {
  const w = await world();
  const { m0, cars, waiting, heads, task } = await movedTrain(w);
  await hold(w.db, 1);
  const { ci } = fakeCi();
  const events: MergeEvent[] = [];
  const ctx = { ...ctxOf(w, waiting, heads, ci, events), params: { layer: 4, runs: 4 } as PassCtx["params"] };
  const train = await loadTrain(w.db, REPO);
  const after = await land(ctx, train, planLanding(train, new Set([cars[1]!.id]), m0));
  assert.equal(await w.remoteMain(), m0, "the default branch did not move");
  assert.deepEqual(events.filter((e) => e.kind === "left-car").map((e) => e.item.number), [1], "only the held PR leaves; 4 and 5 stay in the moved car");
  assert.ok(!events.some((e) => e.kind === "car-fix-ended"), "the triage goes on");
  const top = after.cars.at(-1)!;
  assert.notEqual(top.id, cars[2]!.id, "the moved car is rebuilt on top of the repacked cars");
  assert.deepEqual(top.members.map((x) => x.number), [4, 5]);
  assert.equal(top.moved, true);
  assert.equal(top.fixTask, task.id);
  assert.equal(top.fixAt, cars[2]!.fixAt);
  assert.deepEqual(after.cars.slice(0, -1).flatMap((c) => c.members.map((x) => x.number)).sort(), [2, 3]);
  await w.db.close();
});

test("a PR that left a car below a moved car whose triage ended, or that ran and waits for a triage of its own, is left in its car", async () => {
  for (const kind of ["ended", "own"] as const) {
    const w = await world();
    const { cars, waiting, heads, task } = await movedTrain(w);
    const m = cars[2]!;
    if (kind === "ended") {
      // The fix is made and PR 5 is not back in the queue yet: the start step rebuilds the moved car with it once it is.
      await moveTask(w.db, task.id, ["queued"], { state: "done", at: T0, outcome: "pushed" });
    } else {
      // The moved car ran and failed: its triage was asked for itself, and the cars above it are paused for it.
      await moveTask(w.db, task.id, ["queued"], { state: "done", at: T0, outcome: "replied" });
      const own = await insertTask(w.db, { item: { repo: REPO, number: 5 }, kind: "ci-fix", scope: null, pushes: true, instruction: null, trigger: { carFix: { car: m.id, tip: m.tip, base: m.base, prs: [4, 5] } }, requestedBy: null, headAtStart: heads.get(5)! }, T0);
      await updateCars(w.db, REPO, [{ id: m.id, at: T0, set: { state: "open", fixTask: own.id, pr: { number: 903, url: "https://github.com/home-org/app/pull/903" }, fork: "home-org/app", prAt: T0 } }]);
    }
    await hold(w.db, 1);
    const { ci, calls } = fakeCi();
    const events: MergeEvent[] = [];
    const ctx = { ...ctxOf(w, waiting.filter((x) => x.item.number !== 1), heads, ci, events), params: { layer: 4, runs: 4 } as PassCtx["params"] };
    const train = await loadTrain(w.db, REPO);
    const after = await leftQueue(ctx, train, { build: buildOf(w) as never, who: { name: "t", email: "t@example.com" } });
    assert.deepEqual(after, train, `${kind}: no car is rebuilt`);
    assert.deepEqual(calls, [], kind);
    assert.deepEqual(events, [], kind);
    await w.db.close();
  }
});

test("a repin that holds the rebuilt moved car keeps its wait note", async () => {
  const w = await world();
  const { cars, waiting, heads, summary } = await movedTrain(w);
  await hold(w.db, 1);
  const { ci } = fakeCi();
  const events: MergeEvent[] = [];
  const ctx = { ...ctxOf(w, waiting.filter((x) => x.item.number !== 1), heads, ci, events), params: { layer: 4, runs: 4 } as PassCtx["params"] };
  const build = buildOf(w);
  const held = async (git: unknown, input: BuildInput) => ({ ...await build(git, input), ...(input.prs.some((p) => p.number === 5) ? { held: "its repin waits" } : {}) });
  const after = await leftQueue(ctx, await loadTrain(w.db, REPO), { build: held as never, who: { name: "t", email: "t@example.com" } });
  const top = after.cars.at(-1)!;
  assert.notEqual(top.id, cars[2]!.id);
  assert.deepEqual(top.members.map((x) => x.number), [4, 5]);
  assert.equal(top.summary, summary, "it still reads as waiting for its triage");
  assert.ok(!events.some((e) => e.kind === "car-fix-ended"));
  await w.db.close();
});

/** The moved train with car B not started yet: a start `refused` refuses fails, any other car starts. */
async function unstartedB(w: W, refused: (car: Car) => { ok: false; error: string } | null) {
  const t = await movedTrain(w);
  await updateCars(w.db, REPO, [{ id: t.cars[1]!.id, at: T0, set: { state: "checking", pr: null, prAt: null, fork: null } }]);
  const { ci, calls } = fakeCi();
  const start: CarCi["start"] = async (car) => refused(car) ?? await ci.start(car);
  return { ...t, ci: { ...ci, start }, calls };
}

/** The moved car rebuilt with its triage: its PRs, carry and wait, with the old moved car as its parent. */
function keptTriage(top: Car, m: Car, summary: string) {
  assert.deepEqual(top.members.map((x) => x.number), [4, 5]);
  assert.notEqual(top.id, m.id);
  assert.equal(top.moved, true);
  assert.equal(top.fixAt, m.fixAt);
  assert.equal(top.fixTask, m.fixTask);
  assert.equal(top.summary, summary);
  assert.equal(top.parentId, m.id);
  assert.equal(top.state, "checking", "it waits for its triage's PR to start");
}

test("a car below a moved car waiting for its triage whose tip is not in the cache is rebuilt as it was, with the moved car's triage kept", async () => {
  const w = await world();
  const { cars, waiting, heads, ci, summary } = await unstartedB(w, (car) => (car.id === cars[1]!.id ? { ok: false, error: TIP_MISSING } : null));
  const events: MergeEvent[] = [];
  const ctx = { ...ctxOf(w, waiting, heads, ci, events), params: { layer: 4, runs: 4, ciMs: 3_600_000 } as PassCtx["params"] };
  const after = await startPending(ctx, await loadTrain(w.db, REPO), { build: buildOf(w) as never, who: { name: "t", email: "t@example.com" } });
  assert.ok(!events.some((e) => e.kind === "left-car" || e.kind === "car-fix-ended"), "no PR leaves, and the triage goes on");
  assert.deepEqual(after.cars.map((c) => c.members.map((x) => x.number)), [[1, 2], [3], [4, 5]], "rebuilt one car per old car, the waiting PRs left out");
  assert.equal(after.cars[0]!.id, cars[0]!.id, "the car below is not rebuilt");
  assert.equal(after.cars[1]!.base, cars[1]!.base);
  assert.equal(after.cars[1]!.parentId, cars[1]!.id);
  assert.equal(after.cars[2]!.base, after.cars[1]!.tip);
  keptTriage(after.cars[2]!, cars[2]!, summary);
  await w.db.close();
});

test("a car whose tip is not in the cache is started again only when it can be built as it was; another refusal of that start counts one try", async () => {
  for (const kind of ["other tip", "build fails", "member left", "start refused"] as const) {
    const w = await world();
    const { cars, waiting, heads } = await twoCars(w);
    const low = cars[0]!;
    await updateCars(w.db, REPO, [{ id: low.id, at: T0, set: { state: "checking", pr: null, prAt: null, fork: null } }]);
    const { ci, calls } = fakeCi();
    let starts = 0;
    const start: CarCi["start"] = async (car) => {
      if (car.id !== low.id) return ci.start(car);
      return { ok: false, error: ++starts === 1 ? TIP_MISSING : "GitHub refused the push" };
    };
    // PR 1 left the queue and its car is still there, as `leftQueue` leaves a car below one held for its triage.
    const queued = kind === "member left" ? waiting.filter((x) => x.item.number !== 1) : waiting;
    const events: MergeEvent[] = [];
    const ctx = ctxOf(w, queued, heads, { ...ci, start }, events);
    const other = buildOf(w);
    let builds = 0;
    const build = async (git: unknown, input: BuildInput) => {
      builds++;
      if (kind === "build fails" && builds === 1) throw new Error("git failed");
      const built = await other(git, input);
      return kind === "start refused" || kind === "member left" ? { ...built, tip: low.tip } : built;
    };
    const after = await startPending(ctx, await loadTrain(w.db, REPO), { build: build as never, who: { name: "t", email: "t@example.com" } });
    const row = await w.db.k.selectFrom("merge_batches").select(["state", "summary"]).where("id", "=", low.id).executeTakeFirstOrThrow();
    if (kind === "start refused") {
      assert.equal(starts, 2, `${kind}: the car built again is started once more`);
      assert.deepEqual(row, { state: "checking", summary: "CI not started (start try 1): GitHub refused the push" }, kind);
      assert.deepEqual(after.cars.map((c) => c.id), cars.map((c) => c.id), `${kind}: no car is rebuilt`);
      assert.deepEqual(calls, [], `${kind}: the car above is left running`);
    } else {
      assert.equal(starts, 1, `${kind}: no second start`);
      assert.deepEqual(row, { state: "superseded", summary: TIP_MISSING }, kind);
      assert.ok(!after.cars.some((c) => cars.some((o) => o.id === c.id)), `${kind}: the car and the one above are rebuilt`);
      assert.deepEqual(events.filter((e) => e.kind === "left-car").map((e) => e.item.number), kind === "member left" ? [1] : [], kind);
    }
    await w.db.close();
  }
});

test("a car below a moved car waiting for its triage whose start tries ran out ends, and the moved car is rebuilt on its base with its triage kept", async () => {
  const w = await world();
  const { cars, waiting, heads, ci, summary } = await unstartedB(w, (car) => (car.id === cars[1]!.id ? { ok: false, error: "GitHub refused the push" } : null));
  await updateCars(w.db, REPO, [{ id: cars[1]!.id, at: T0, set: { summary: `CI not started (start try ${CAR_PUBLISH_TRIES - 1}): GitHub refused the push` } }]);
  const events: MergeEvent[] = [];
  const later = new Date(Date.parse(T0) + 60 * 60_000);
  const ctx = { ...ctxOf(w, waiting, heads, ci, events), now: later, params: { layer: 4, runs: 4, ciMs: 3_600_000 } as PassCtx["params"] };
  const after = await startPending(ctx, await loadTrain(w.db, REPO), { build: buildOf(w) as never, who: { name: "t", email: "t@example.com" } });
  assert.deepEqual(events.filter((e) => e.kind === "left-car").map((e) => e.item.number), [3], "the ended car's PR goes back to the queue");
  assert.ok(!events.some((e) => e.kind === "car-fix-ended"), "the triage goes on");
  assert.deepEqual(after.cars.map((c) => c.members.map((x) => x.number)), [[1, 2], [4, 5]], "no waiting PR is packed under the moved car");
  assert.equal(after.cars[1]!.base, cars[1]!.base, "on the ended car's base");
  keptTriage(after.cars[1]!, cars[2]!, summary);
  await w.db.close();
});

test("a failed repin below a moved car waiting for its triage keeps the triage; one that drops the triaged PR ends it and the wait", async () => {
  const plan = { targets: [{ ecosystem: "cargo", upstream: "libs", slug: "acme/libs", commit: "c".repeat(40), crates: ["libs"] }], movers: [3, 5] };
  for (const at of [1, 2]) {
    const w = await world();
    const { cars, waiting, heads, task, summary } = await movedTrain(w);
    const { ci } = fakeCi();
    const events: MergeEvent[] = [];
    const ctx = { ...ctxOf(w, waiting, heads, ci, events), params: { layer: 4, runs: 4, ciMs: 3_600_000 } as PassCtx["params"] };
    const after = await repinFailed(ctx, await loadTrain(w.db, REPO), at, cars[at]!, { kind: "failed", why: "its lockfile rebuild failed", plan, failures: 1 }, { build: buildOf(w) as never, who: { name: "t", email: "t@example.com" } });
    if (at === 1) {
      assert.deepEqual(events.filter((e) => e.kind === "left-car").map((e) => e.item.number), [3]);
      assert.ok(!events.some((e) => e.kind === "car-fix-ended"), "the triage goes on");
      assert.deepEqual(after.cars.map((c) => c.members.map((x) => x.number)), [[1, 2], [4, 5]], "rebuilt one car per old car, the waiting PRs left out");
      keptTriage(after.cars[1]!, cars[2]!, summary);
    } else {
      assert.deepEqual(events.filter((e) => e.kind === "left-car").map((e) => e.item.number), [5]);
      assert.deepEqual(events.filter((e) => e.kind === "car-fix-ended").map((e) => e.item.number), [5], "the triaged PR left: its triage ends");
      const top = after.cars.at(-1)!;
      assert.deepEqual(top.members.map((x) => x.number), [4]);
      assert.equal(top.fixTask, task.id);
      assert.ok(!top.summary?.startsWith(CAR_FIX_NOTE), "it no longer reads as waiting for its triage");
    }
    await w.db.close();
  }
});

test("a landing refuses a car with a held member, held after the pass read its queue", async () => {
  const w = await world();
  const { m0, cars, waiting, heads } = await twoCars(w);
  await hold(w.db, 1);
  const { ci } = fakeCi();
  const events: MergeEvent[] = [];
  const train = await loadTrain(w.db, REPO);
  await land(ctxOf(w, waiting, heads, ci, events), train, planLanding(train, new Set([cars[1]!.id]), m0));
  assert.equal(await w.remoteMain(), m0, "the default branch did not move");
  assert.deepEqual(await merged(w.db), []);
  assert.ok(!events.some((e) => e.kind === "merged"));
  assert.deepEqual(events.filter((e) => e.kind === "left-car").map((e) => e.item.number), [1], "the held PR leaves its car");
  await w.db.close();
});

test("a landing waits for a member paused after the pass read its queue, and rebuilds nothing", async () => {
  const w = await world();
  const { m0, cars, waiting, heads } = await twoCars(w);
  await pause(w.db, 1, heads.get(1)!);
  const { ci, calls } = fakeCi();
  const events: MergeEvent[] = [];
  const train = await loadTrain(w.db, REPO);
  const after = await land(ctxOf(w, waiting, heads, ci, events), train, planLanding(train, new Set([cars[1]!.id]), m0));
  assert.deepEqual(after, train, "no car is rebuilt");
  assert.equal(await w.remoteMain(), m0, "the default branch did not move");
  assert.deepEqual(calls, [], "no integration PR is closed");
  assert.deepEqual(events, [], "the paused PR stays in its car");
  await w.db.close();
});

test("an outside push whose head cannot be fetched keeps the old mark, and a train left on an old head is found stranded", async () => {
  const w = await world();
  const { m0, cars, waiting, heads } = await twoCars(w);
  const outside = await w.commit("someone else's push", m0);
  const { ci, calls } = fakeCi();
  const events: MergeEvent[] = [];
  const train = await loadTrain(w.db, REPO);
  const failing = Object.create(w.git) as PassCtx["git"];
  failing.fetchMain = async () => { throw new Error("network down"); };
  const after = await handleOutside(ctxOf(w, waiting, heads, ci, events, failing), train, outside, { who: { name: "t", email: "t@example.com" } });
  assert.deepEqual(after, train, "nothing was rebuilt");
  assert.deepEqual(calls, [], "no car was closed");
  assert.equal((await loadTrain(w.db, REPO)).main?.sha, m0, "the mark stays on the old head, so the next pass sees the outside push again");
  // A mark already on the new head (written before the rebuild by an older pass) with cars on the old one: the pass rebuilds it.
  assert.equal(stranded({ ...train, main: { sha: outside, by: "outside", at: T0 } }, outside), true);
  assert.equal(stranded(train, m0), false);
  assert.equal(stranded(train, cars[0]!.tip), false, "a car's tip on the default branch is a landing to record, not a stranded train");
  await w.db.close();
});

test("an outside push cancels the cars and rebuilds every queued PR on the new head as one layered batch on the old cars' PRs, started at once", async () => {
  const w = await world();
  const { m0, cars, waiting, heads } = await twoCars(w);
  const outside = await w.commit("someone else's push", m0);
  const { ci, calls } = fakeCi();
  const events: MergeEvent[] = [];
  const train = await loadTrain(w.db, REPO);
  const built: BuildInput[] = [];
  const build = async (_git: unknown, input: BuildInput) => {
    built.push(input);
    const tip = (await w.commit(`car on ${input.base.slice(0, 7)}`, input.base, ...input.prs.map((p) => p.head)));
    return { tip, merged: input.prs.map((p) => ({ number: p.number, head: p.head, commit: tip, resolved: false })), unresolved: [], later: [] };
  };
  // PR 2 left the queue (its head moved): it is not rebuilt.
  const ctx = ctxOf(w, waiting.slice(0, 1), heads, ci, events);

  assert.equal(await isOutsidePush(ctx, train, outside), true);
  assert.equal(await isOutsidePush(ctx, train, cars[0]!.tip), false, "a car's own tip is the train's landing, not an outside push");
  const after = await handleOutside(ctx, train, outside, { build: build as never, who: { name: "t", email: "t@example.com" } });

  assert.deepEqual(calls.filter((c) => c.op === "close").map((c) => c.car), [], "the rebuilt car reuses the oldest PR; the PR of the car that disappears is left spare, not closed");
  const old = await w.db.k.selectFrom("merge_batches").select(["id", "state", "rebuild_reason"]).where("id", "in", cars.map((c) => c.id)).execute();
  assert.ok(old.every((r) => r.state === "superseded"));
  assert.ok(old.every((r) => r.rebuild_reason === "outside"), "the Overview counts them as rebuilt for a push outside the queue");
  assert.equal(built[0]!.base, outside, "the rebuild starts on the new head");
  assert.deepEqual(after.cars.map((c) => c.members.map((m) => m.number)), [[1]]);
  assert.equal(after.cars[0]!.base, outside);
  assert.equal(after.cars[0]!.branch, cars[0]!.branch, "on the old car's branch and PR");
  assert.equal(after.cars[0]!.state, "open", "its CI started at once");
  assert.ok(calls.some((c) => c.op === "start" && c.car === after.cars[0]!.id));
  assert.deepEqual(events.filter((e) => e.kind === "left-car").map((e) => e.item.number), [2]);
  assert.deepEqual(events.filter((e) => e.kind === "joined-car").map((e) => e.item.number), [1]);
  assert.deepEqual((await loadTrain(w.db, REPO)).main, { sha: outside, by: "outside", at: T0 });
  await w.db.close();
});

test("a burst of outside pushes is rebuilt on once, after the default branch stops moving, and a steady stream at the latest after the bound", async () => {
  const at = (ms: number) => new Date(Date.parse(T0) + ms);
  const min = 60_000;
  // Each pass runs in a job of its own: the series goes through merge_repo_state between them.
  const w = await world();
  const pass = async (head: string, t: number): Promise<string | null> => {
    const r = outsideSettle(await loadOutsideSeen(w.db, REPO), head, at(t));
    await saveOutsideSeen(w.db, REPO, r.seen, at(t).toISOString());
    return r.until;
  };
  // Three PRs merged on GitHub a minute apart: the train waits while the head keeps moving.
  assert.ok(await pass("a", 0), "the first push waits");
  assert.ok(await pass("b", 1 * min), "a second push starts the wait again");
  assert.ok(await pass("c", 2 * min));
  assert.ok(await pass("c", 2 * min + OUTSIDE_SETTLE_MS - 1), "still within the settle time of the last push");
  assert.equal(await pass("c", 2 * min + OUTSIDE_SETTLE_MS), null, "rebuilt once, on the last head");
  // A rebuild that could not run keeps the series: the next pass tries again without a new wait.
  assert.equal(await pass("c", 2 * min + OUTSIDE_SETTLE_MS + 2 * min), null, "tried again at once");
  // Still not rebuilt past the bound, a new head is not waited on either: the series keeps its first push until the pass ends it.
  assert.equal(await pass("d", 2 * min + OUTSIDE_SETTLE_MAX_MS + 1 * min), null, "a new head after failed rebuilds past the bound is rebuilt on at once");
  // The rebuild ends the series in the write that accepts its head; a stream of pushes every two minutes never settles, and is
  // rebuilt on at the first pass past the bound after its first push.
  await saveMainMark(w.db, REPO, { sha: "d", by: "outside", at: at(30 * min).toISOString() });
  assert.equal(await loadOutsideSeen(w.db, REPO), null);
  const start = 60 * min;
  let rebuiltAt: number | null = null;
  for (let t = start; t <= start + 2 * OUTSIDE_SETTLE_MAX_MS && rebuiltAt === null; t += 2 * min) {
    if (await pass(`s${t}`, t) === null) rebuiltAt = t;
  }
  assert.ok(rebuiltAt !== null && rebuiltAt > start, "a push after an accepted head waits its own quiet time");
  assert.ok(rebuiltAt - start <= OUTSIDE_SETTLE_MAX_MS + 2 * min, "a stream of pushes is not waited on much past the bound");
  await w.db.close();
});

test("after the cap's rebuilds within its window, an outside push waits until its head has been quiet, and the wait lifts then", () => {
  const t0 = Date.parse(T0);
  const at = (ms: number) => new Date(t0 + ms);
  const ciMs = 40 * 60_000;
  const rebuilds = (n: number, ago: number) => Array.from({ length: n }, (_, i) => at(-ago - i * 60_000).toISOString());
  assert.equal(outsideCap({ rebuilds: rebuilds(OUTSIDE_REBUILDS_MAX - 1, 0) }, T0, ciMs, at(0)), null, "under the cap: no wait");
  assert.equal(outsideCap({ rebuilds: rebuilds(OUTSIDE_REBUILDS_MAX, OUTSIDE_REBUILD_WINDOW_MS) }, T0, ciMs, at(0)), null, "rebuilds past the window do not count");
  const capped = { rebuilds: rebuilds(OUTSIDE_REBUILDS_MAX, 0) };
  const until = outsideCap(capped, T0, ciMs, at(60_000));
  assert.ok(until !== null && Date.parse(until) >= t0 + OUTSIDE_QUIET_MIN_MS, "capped: waits at least the quiet minimum from when the head was first seen");
  assert.equal(outsideCap(capped, T0, ciMs, new Date(until!)), null, "lifts once the head has been quiet that long");
});

/**
 * The outside push settle as a pass runs it, in a job of its own: the pass records the head first, then settles the series, and both
 * are stored in merge_repo_state.
 */
async function settleAt(db: Db, head: string, at: Date, ciMs: number) {
  const history = withOutsidePush(await loadOutsideHistory(db, REPO), head, at);
  const r = outsideSettle(await loadOutsideSeen(db, REPO), head, at, ciMs, history);
  await saveOutsideSeen(db, REPO, r.seen, at.toISOString(), history);
  return r;
}

test("while the default branch moves faster than its CI, a push is not rebuilt on at the usual quiet time, and the hold is longer than usual", async () => {
  const at = (ms: number) => new Date(Date.parse(T0) + ms);
  const min = 60_000;
  const ciMs = 30 * min;
  const w = await world();
  // Pushes ten minutes apart: the gap is known from the third push on, so the third is held longer than the usual quiet time.
  await settleAt(w.db, "h1", at(10 * min), ciMs);
  await settleAt(w.db, "h2", at(20 * min), ciMs);
  const third = await settleAt(w.db, "h3", at(30 * min), ciMs);
  assert.ok(third.until, "the third push waits");
  assert.ok(third.fast !== null, "the hold adapts to the gap");
  assert.equal((await settleAt(w.db, "h3", at(33 * min), ciMs)).until, third.until, "still held at the usual quiet time after the push");
  const usual = outsideSettle(null, "h3", at(30 * min));
  assert.ok(Date.parse(third.until!) > Date.parse(usual.until!), "held longer than the usual quiet time");
  assert.equal((await settleAt(w.db, "h3", new Date(Date.parse(third.until!)), ciMs)).until, null, "rebuilt once the quiet time passes with no new push");
  await w.db.close();
});

test("an eligible outside rebuild stays eligible on its own head, and a new head waits its own quiet time within the bound", async () => {
  const at = (ms: number) => new Date(Date.parse(T0) + ms);
  const min = 60_000;
  const ciMs = 30 * min;
  const w = await world();
  await settleAt(w.db, "h1", at(0), ciMs);
  await settleAt(w.db, "h2", at(10 * min), ciMs);
  const eligible = await settleAt(w.db, "h2", at(10 * min + OUTSIDE_SETTLE_MS), ciMs);
  assert.equal(eligible.until, null, "the old head became eligible");
  // No saveMainMark: the eligible pass could not finish its rebuild.
  assert.equal((await loadOutsideSeen(w.db, REPO))?.ready, true, "eligibility survives the next pass");
  const again = await settleAt(w.db, "h2", at(12 * min + OUTSIDE_SETTLE_MS), ciMs);
  assert.equal(again.until, null, "a failed rebuild retries at once on the same head");
  const retry = await settleAt(w.db, "h3", at(16 * min), ciMs);
  assert.ok(retry.fast !== null, "the newer head starts an adaptive wait");
  assert.ok(retry.until, "the new head waits its own quiet time");
  assert.ok(Date.parse(retry.until!) <= Date.parse(at(0).toISOString()) + 60 * min, "within the series' bound");
  assert.equal(retry.seen.head, "h3");
  assert.equal(retry.seen.ready, undefined, "the readiness of the old head is not carried over");
  await saveMainMark(w.db, REPO, { sha: "h3", by: "train", at: at(16 * min).toISOString() });
  const next = await settleAt(w.db, "h4", at(18 * min), ciMs);
  assert.ok(next.until, "the accepted rebuild ends the eligible series");
  await w.db.close();
});

test("a stream of pushes ten minutes apart, with cars in flight, is rebuilt on far less often than once per push, and no series is held past the bound", async () => {
  const at = (ms: number) => new Date(Date.parse(T0) + ms);
  const min = 60_000;
  const ciMs = 30 * min;
  const w = await world();
  await saveMainMark(w.db, REPO, { sha: "h0", by: "train", at: T0 });
  let accepted = "h0";
  let started: number | null = null;
  const rebuilds: { wait: number }[] = [];
  const pushes = 12;
  // A pass every minute for two hours; the branch moves to a new head every ten minutes, and a rebuild accepts the head it runs on.
  for (let t = 1; t <= 2 * 60; t++) {
    const head = `h${Math.floor(t / 10)}`;
    if (head === accepted) continue;
    started ??= t;
    const r = await settleAt(w.db, head, at(t * min), ciMs);
    if (r.until === null) {
      rebuilds.push({ wait: t - started });
      await saveMainMark(w.db, REPO, { sha: head, by: "train", at: at(t * min).toISOString() });
      accepted = head;
      started = null;
    }
  }
  assert.ok(rebuilds.length * 3 <= pushes, `rebuilt ${rebuilds.length} times for ${pushes} pushes`);
  assert.ok(rebuilds.some((r) => r.wait * min === OUTSIDE_HOLD_MAX_MS), "the steady adaptive series actually reaches the maximum hold and rebuilds");
  assert.ok(rebuilds.every((r) => r.wait * min <= OUTSIDE_HOLD_MAX_MS), "no series is held past the bound from its first push");
  await w.db.close();
});

test("a slow stream, whose gaps are at least the CI time, settles exactly as it did before the hold adapted", async () => {
  const at = (ms: number) => new Date(Date.parse(T0) + ms);
  const min = 60_000;
  const ciMs = 30 * min;
  const w = await world();
  await saveMainMark(w.db, REPO, { sha: "h0", by: "train", at: T0 });
  // Pushes forty minutes apart, each rebuilt on at once after its settle: four gaps in the history, none shorter than the CI time.
  for (let k = 1; k <= 4; k++) {
    const t = at(k * 40 * min);
    const r = await settleAt(w.db, `h${k}`, t, ciMs);
    assert.equal(r.fast, null, "the hold does not adapt");
    assert.equal(r.until, outsideSettle(null, `h${k}`, t).until, "the settle is the one with no history");
    await saveMainMark(w.db, REPO, { sha: `h${k}`, by: "train", at: t.toISOString() });
  }
  await w.db.close();
});

test("the pushes seen survive an accepted rebuild and a restart, so a series after them is still held longer", async () => {
  const at = (ms: number) => new Date(Date.parse(T0) + ms);
  const min = 60_000;
  const ciMs = 30 * min;
  const w = await world();
  for (let k = 1; k <= 3; k++) await settleAt(w.db, `h${k}`, at(k * 10 * min), ciMs);
  await saveMainMark(w.db, REPO, { sha: "h3", by: "train", at: at(30 * min).toISOString() });
  assert.equal(await loadOutsideSeen(w.db, REPO), null, "the series ended with the accepted head");
  await w.db.close();
  // A restart: the next job reads the same file.
  const db = await connectDb(w.dbPath);
  assert.equal((await loadOutsideHistory(db, REPO)).length, 3, "the pushes seen are still stored");
  const r = await settleAt(db, "h4", at(40 * min), ciMs);
  assert.ok(r.fast !== null, "a new series after the restart knows the branch moves fast");
  assert.ok(Date.parse(r.until!) > Date.parse(outsideSettle(null, "h4", at(40 * min)).until!), "and holds longer than the usual quiet time");
  await db.close();
});

test("the outside pushes kept are each head once, those of the last two hours, and the newest of up to the most kept", () => {
  const at = (ms: number) => new Date(Date.parse(T0) + ms);
  const min = 60_000;
  const once = withOutsidePush([], "a", at(0));
  assert.equal(withOutsidePush(once, "a", at(5 * min)), once, "a head already seen is not recorded again");
  assert.deepEqual(withOutsidePush(once, "b", at(3 * 60 * min)).map((p) => p.head), ["b"], "pushes older than two hours are dropped");
  let many: readonly OutsidePush[] = [];
  for (let i = 0; i < 2 * OUTSIDE_HISTORY_MAX; i++) many = withOutsidePush(many, `x${i}`, at(i * min));
  assert.equal(many.length, OUTSIDE_HISTORY_MAX);
  assert.equal(many.at(-1)!.head, `x${2 * OUTSIDE_HISTORY_MAX - 1}`, "the newest are kept");
});

test("a pass records each outside push it sees, and says so in the log when the hold is longer, without rebuilding the cars in flight", async () => {
  const at = (ms: number) => new Date(Date.parse(T0) + ms);
  const min = 60_000;
  const w = await world();
  const { m0, cars, waiting, heads } = await twoCars(w);
  const logs: string[] = [];
  const { ci, calls } = fakeCi();
  let main = m0;
  const pass = (t: number) => trainPass(w.db, REPO, waiting, { log: (s) => logs.push(s) }, {
    exec: w.exec, querier: querier(heads) as never, afterLanding: querier(heads) as never, now: () => at(t), root: dirname(w.git.dir), mainHead: async () => main, ci,
  });
  // Three pushes outside the queue, ten minutes apart; the cars (CI time: the fallback, 30 minutes) stand on m0 through them.
  for (let k = 1; k <= 3; k++) {
    main = await w.commit(`someone else's push ${k}`, m0);
    await pass(k * 10 * min);
  }
  assert.equal((await loadOutsideHistory(w.db, REPO)).length, 3, "each push is recorded once");
  assert.ok(!logs[0]!.includes("faster than its CI"), "the first push is held on the usual quiet time");
  assert.ok(logs.at(-1)!.includes("faster than its CI"), "the third says the hold is longer");
  const train = await loadTrain(w.db, REPO);
  assert.deepEqual(train.cars.map((c) => c.id).sort(), cars.map((c) => c.id).sort(), "the same two cars stand meanwhile");
  assert.equal(train.cars.find((c) => c.id === cars[0]!.id)!.base, m0, "the bottom car is still on the accepted head");
  assert.ok(!calls.some((c) => c.op === "close"), "no car is closed");
  await w.db.close();
});

test("a failure two cars with different PRs share, or that no PR of its car explains, points at the default branch", () => {
  const car = (id: number, prs: number[]): Car => ({ id, members: prs.map((n) => ({ number: n, head: `h${n}`, resolved: false })) }) as Car;
  const x = { id: "test x" }, y = { id: "test y" }, z = { id: "src/lib.rs:10" };
  // What the car below already fails is not new in the car above.
  assert.deepEqual(newFailures([x, y], [{ id: "test y", check: "build" }]), [x]);
  // x in two cars that share no PR; y in two cars that share PR 1 and a PR explains it; z explained by nothing.
  const out = outsideFailures([
    { car: car(1, [1, 2]), failing: [x, y], explained: [x, y] },
    { car: car(2, [3]), failing: [x], explained: [x] },
    { car: car(3, [1, 4]), failing: [y, z], explained: [y] },
  ]);
  assert.deepEqual(out.map((f) => f.id).sort(), ["src/lib.rs:10", "test x"]);
});

test("a landing's guard read that GitHub's rate limit holds back stops the pass: the member does not leave the train", async () => {
  const w = await world();
  const { m0, cars, waiting, heads } = await twoCars(w);
  const events: MergeEvent[] = [];
  const ctx = ctxOf(w, waiting, heads, fakeCi().ci, events);
  ctx.deps.querier = querier(heads, new Map(), true) as never;
  const train = await loadTrain(w.db, REPO);
  await assert.rejects(land(ctx, train, planLanding(train, new Set([cars[1]!.id]), m0)), /rate limit reserve/);
  assert.equal(await w.remoteMain(), m0, "nothing landed");
  assert.ok(!events.some((e) => e.kind === "left-car"), "a read the limit refused says nothing about the PR");
  await w.db.close();
});

test("a landing's review read that GitHub's rate limit holds back counts no failed read", async () => {
  const w = await world();
  const { m0, cars, waiting, heads } = await twoCars(w);
  const events: MergeEvent[] = [];
  const ctx = ctxOf(w, waiting, heads, fakeCi().ci, events);
  const open = querier(heads) as { query: (q: string, v?: { number?: number }) => Promise<unknown> };
  // The guard's reads go through; the reviews are read once the reserve is reached.
  ctx.deps.querier = { ...open, query: async (q: string, v?: { number?: number }) => { if (q.includes("latestOpinionatedReviews")) throw new Transient("rate limit reserve: 10 points left, reserve 1000"); return await open.query(q, v); } } as never;
  for (let pass = 1; pass <= 4; pass++) {
    const train = await loadTrain(w.db, REPO);
    await assert.rejects(land(ctx, train, planLanding(train, new Set([cars[1]!.id]), m0)), /rate limit reserve/);
  }
  assert.ok(!events.some((e) => e.kind === "left-car"), "no PR left after several refused passes");
  const gate = await w.db.k.selectFrom("review_gates").select("failures").where("number", "=", 1).executeTakeFirst();
  assert.ok(!gate || Number(gate.failures) === 0, "no failed read was counted");
  await w.db.close();
});

test("the reads after a landing's push do not use the pass's reserve, so a PR pushed to meanwhile is not recorded merged", async () => {
  const w = await world();
  const { m0, c2, cars, waiting, heads } = await twoCars(w);
  const pr2 = heads.get(2)!;
  const moved = "f".repeat(40);
  const live = new Map<number, string | ((read: number) => string)>([[1, heads.get(1)!], [2, (n) => (n === 1 ? pr2 : moved)]]);
  const events: MergeEvent[] = [];
  const ctx = ctxOf(w, waiting, live, fakeCi().ci, events);
  const open = querier(live) as { query: (q: string, v?: { number?: number }) => Promise<unknown> };
  let reads = 0;
  // The pass's client is below its reserve once the landing's own reads (two guards, two review reads, two reads of outside
  // findings) are done.
  ctx.deps.afterLanding = open as never;
  ctx.deps.querier = { ...open, query: async (q: string, v?: { number?: number }) => { if (++reads > 6) throw new Transient("rate limit reserve: 10 points left, reserve 1000"); return await open.query(q, v); } } as never;
  const train = await loadTrain(w.db, REPO);
  await land(ctx, train, planLanding(train, new Set([cars[1]!.id]), m0));
  assert.equal(await w.remoteMain(), c2, "the car landed");
  assert.deepEqual(await merged(w.db), [1], "only the PR GitHub shows at its landed head is recorded merged");
  await w.db.close();
});

test("PRs at the top of the queue that each take a slot and that no car can take do not hold back the PRs below them", async () => {
  const w = await world();
  const m0 = await w.commit("base");
  await w.pushMain(m0);
  await saveMainMark(w.db, REPO, { sha: m0, by: "train", at: T0 });
  // #1 to #4 rank first and ride alone, one slot each, as many as the repo runs at once; their heads are gone, so a car leaves
  // them out. #5 and #6 merge cleanly.
  const gone = [1, 2, 3, 4].map((n) => ({ number: n, head: String(n).repeat(40) }));
  const fine = [{ number: 5, head: await w.commit("pr 5", m0) }, { number: 6, head: await w.commit("pr 6", m0) }];
  const waiting = (await queue(w.db, [...gone, ...fine])).map((x) => (x.item.number <= 4 ? { ...x, alone: [{ kind: "fork" as const, text: "its fork allows no edits" }] } : x));
  const { ci } = fakeCi();
  const heads = new Map([...gone, ...fine].map((p) => [p.number, p.head]));
  const later = new Date(Date.parse(T0) + 60 * 60_000);
  const res = await trainPass(w.db, REPO, waiting, { log: () => {}, failure: { rebuild: { who: { name: "t", email: "t@example.com" } } } }, {
    exec: w.exec, querier: querier(heads) as never, afterLanding: querier(heads) as never, now: () => later, root: dirname(w.git.dir), mainHead: async () => m0,
    ci: { ...ci, tipGreen: async () => ({ green: false, why: "not green", pending: false }) },
  });
  const train = await loadTrain(w.db, REPO);
  assert.deepEqual(train.cars.flatMap((c) => c.members.map((m) => m.number)).sort(), [5, 6], "the PRs a car can take ride in this pass");
  assert.deepEqual(res.events.filter((e) => e.kind === "joined-car").map((e) => e.item.number).sort(), [5, 6]);
  await w.db.close();
});

test("a merge pause started during a pass counts no start try on a newly closed car, while a hold still does", async () => {
  for (const kind of ["paused", "held"] as const) {
    const w = await world();
    const m0 = await w.commit("base");
    await w.pushMain(m0);
    await saveMainMark(w.db, REPO, { sha: m0, by: "train", at: T0 });
    const pr1 = await w.commit("pr 1", m0);
    const waiting = await queue(w.db, [{ number: 1, head: pr1 }]);
    // Pause or hold after the queue snapshot was read, before carGrant runs in ci.start.
    if (kind === "paused") await pause(w.db, 1, pr1);
    else await hold(w.db, 1);
    const { ci } = fakeCi();
    const start: CarCi["start"] = async () => ({ ok: false, error: NOT_GRANTED });
    const later = new Date(Date.parse(T0) + 60 * 60_000);
    const res = await trainPass(w.db, REPO, waiting, { log: () => {}, failure: { rebuild: { who: { name: "t", email: "t@example.com" } } } }, {
      exec: w.exec,
      querier: querier(new Map([[1, pr1]])) as never,
      afterLanding: querier(new Map([[1, pr1]])) as never,
      now: () => later,
      root: dirname(w.git.dir),
      mainHead: async () => m0,
      ci: { ...ci, start, tipGreen: async () => ({ green: false, why: "not green", pending: false }) },
    });
    const train = await loadTrain(w.db, REPO);
    assert.equal(train.cars.length, 1, `${kind}: the newly closed car is stored`);
    assert.equal(train.cars[0]!.state, "checking", `${kind}: the car stays checking`);
    assert.equal(train.cars[0]!.pr, null, `${kind}: no integration PR opened`);
    assert.deepEqual(res.events.filter((e) => e.kind === "joined-car").map((e) => e.item.number), [1], `${kind}: joined-car still emits`);
    if (kind === "paused") {
      assert.equal(train.cars[0]!.summary, null, "paused: no start try or error summary is recorded");
    } else {
      assert.equal(train.cars[0]!.summary, `CI not started (start try 1): ${NOT_GRANTED}`, "held: records start try 1");
    }
    await w.db.close();
  }
});

test("a merge pause started during a rebuild keeps a rebuilt car's summary intact without recording a start failure", async () => {
  for (const kind of ["paused", "held"] as const) {
    const w = await world();
    const { m0, waiting, heads } = await twoCars(w);
    const outside = await w.commit("someone else's push", m0);
    if (kind === "paused") await pause(w.db, 1, heads.get(1)!);
    else await hold(w.db, 1);
    const { ci } = fakeCi();
    const start: CarCi["start"] = async () => ({ ok: false, error: NOT_GRANTED });
    const events: MergeEvent[] = [];
    const train = await loadTrain(w.db, REPO);
    const ctx = ctxOf(w, waiting.slice(0, 1), heads, { ...ci, start }, events);
    const build = async (_git: unknown, input: BuildInput) => {
      const tip = await w.commit(`car on ${input.base.slice(0, 7)}`, input.base, ...input.prs.map((p) => p.head));
      return { tip, merged: input.prs.map((p) => ({ number: p.number, head: p.head, commit: tip, resolved: false })), unresolved: [], later: [] };
    };
    const after = await handleOutside(ctx, train, outside, { build: build as never, who: { name: "t", email: "t@example.com" } });
    assert.equal(after.cars.length, 1, `${kind}: one rebuilt car`);
    assert.equal(after.cars[0]!.state, "checking", `${kind}: stays checking`);
    assert.equal(after.cars[0]!.pr, null, `${kind}: no integration PR opened`);
    const row = await w.db.k.selectFrom("merge_batches").select(["state", "summary"]).where("id", "=", after.cars[0]!.id).executeTakeFirstOrThrow();
    if (kind === "paused") {
      assert.deepEqual(row, { state: "checking", summary: null }, "paused: summary stays intact with no start failure");
      assert.equal(after.cars[0]!.summary, null);
    } else {
      assert.deepEqual(row, { state: "checking", summary: `CI not started: ${NOT_GRANTED}` }, "held: records start failure");
    }
    await w.db.close();
  }
});

test("a merge pause started during a split keeps the new car's summary intact while emitting joined-car", async () => {
  const w = await world();
  const m0 = await w.commit("base");
  await w.pushMain(m0);
  const pr1 = await w.commit("pr 1", m0);
  const waiting = await queue(w.db, [{ number: 1, head: pr1 }]);
  await pause(w.db, 1, pr1);
  const { ci } = fakeCi();
  const start: CarCi["start"] = async () => ({ ok: false, error: NOT_GRANTED });
  const events: MergeEvent[] = [];
  const ctx = ctxOf(w, waiting, new Map([[1, pr1]]), { ...ci, start }, events);
  const cars = await startLayers(ctx, { base: m0, root: m0, below: null, belowCount: 0, splitOf: 1, why: "rebuilt after #2 was ejected", layers: [[{ number: 1, head: pr1 }]], ends: [] });
  assert.equal(cars.length, 1);
  const row = await w.db.k.selectFrom("merge_batches").select(["state", "summary"]).where("id", "=", cars[0]!.id).executeTakeFirstOrThrow();
  assert.deepEqual(row, { state: "checking", summary: "rebuilt after #2 was ejected" }, "keeps the split reason without appending a start failure");
  assert.deepEqual(events.filter((e) => e.kind === "joined-car").map((e) => e.item.number), [1]);
  await w.db.close();
});

test("an outside push keeps the cars that still merge and lands them with a merge commit, unless the repo requires up-to-date branches", async () => {
  for (const strict of [false, true]) {
    const w = await world();
    const { m0, c2, cars, waiting, heads } = await twoCars(w);
    const outside = await w.commit("someone else's push", m0);
    await w.pushMain(outside);
    // The pushes to the default branch, as git sends them.
    const pushes: string[][] = [];
    const exec: Exec = async (cmd, args, opts) => {
      if (cmd === "git" && args.includes("push") && args.some((a) => a.endsWith(":refs/heads/main"))) pushes.push(args);
      return w.exec(cmd, args, opts);
    };
    const { ci, calls } = fakeCi();
    const old = new Set(cars.map((c) => c.id));
    const green = { state: "green" as const, runs: [], first: null, at: T0, ended: true };
    const build = async (_git: unknown, input: BuildInput) => {
      const tip = await w.commit(`car on ${input.base.slice(0, 7)}`, input.base, ...input.prs.map((p) => p.head));
      return { tip, merged: input.prs.map((p) => ({ number: p.number, head: p.head, commit: tip, resolved: false })), unresolved: [], later: [] };
    };
    const pass = (minutes: number) => trainPass(w.db, REPO, waiting, { log: () => {}, failure: { rebuild: { build: build as never, who: { name: "t", email: "t@example.com" } } } }, {
      exec, querier: querier(heads) as never, afterLanding: querier(heads) as never, now: () => new Date(Date.parse(T0) + minutes * 60_000), root: dirname(w.git.dir), mainHead: () => w.remoteMain(),
      ci: { ...ci, upToDate: async () => strict, read: async (car) => (old.has(car.id) ? green : { ...green, state: "pending" as const, ended: false }) },
    });
    const first = await pass(60);
    if (!strict) {
      const landed = await w.remoteMain();
      assert.notEqual(landed, outside, "the green top car lands in the same pass, with no new run");
      const parents = (await realExec("git", ["--git-dir", w.git.dir, "rev-list", "--parents", "-n", "1", landed])).stdout.trim().split(" ").slice(1);
      assert.deepEqual(parents, [outside, c2], "a merge commit of the outside head and the car's tip");
      assert.equal(pushes.length, 1);
      assert.ok(pushes[0]!.includes(`--force-with-lease=refs/heads/main:${outside}`), "pushed with a lease on the head it merged onto");
      assert.deepEqual(first.events.filter((e) => e.kind === "merged").map((e) => e.item.number).sort(), [1, 2]);
      assert.ok(!calls.some((c) => c.op === "start"), "no car was rebuilt");
      assert.deepEqual((await loadTrain(w.db, REPO)).main?.sha, landed);
    } else {
      assert.equal(await w.remoteMain(), outside, "nothing lands on the old head");
      assert.ok(!first.events.some((e) => e.kind === "merged"));
      await pass(60 + OUTSIDE_SETTLE_MAX_MS / 60_000);
      const rows = await w.db.k.selectFrom("merge_batches").select(["id", "state", "rebuild_reason", "base_sha"]).orderBy("id").execute();
      assert.ok(rows.filter((r) => old.has(r.id)).every((r) => r.state === "superseded" && r.rebuild_reason === "outside"), "once settled, the cars are rebuilt");
      assert.ok(rows.filter((r) => !old.has(r.id)).some((r) => r.base_sha === outside), "on the new head");
      assert.deepEqual(pushes, []);
    }
    await w.db.close();
  }
});
