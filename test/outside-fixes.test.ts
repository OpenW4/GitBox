// Other reviewers' open findings on a PR approved for merge (src/task/outside.ts), through the real reducer, facts and database: a
// fix-up for them alone never holds the merge, however it ends, and review activity newer than the stored reading is read once.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { ItemEvent, ItemKey } from "../src/item/contract.ts";
import type { RunEnd, TaskTrigger } from "../src/task/contract.ts";
import { AUTO_RULE } from "../src/item/contract.ts";
import { setRepoSwitches } from "../src/data/control/index.ts";
import { installFactsDeps } from "../src/item/facts.ts";
import { recheckItem, reduceItem } from "../src/item/reduce.ts";
import { ask } from "../src/item/questions.ts";
import { effectsOf, loadItemRow, openQuestion } from "../src/data/item/index.ts";
import { bindTaskSession, endRun, insertRun, insertSession, insertTask, loadOutsideReads, moveTask, saveOutsideRead, tasksOf } from "../src/data/task/index.ts";
import { coreWriters } from "../src/effects/writers.ts";
import { PackagesMissingError } from "../src/task/build-check.ts";
import { gate, type GateDeps } from "../src/task/gate.ts";
import { fixKind } from "../src/task/kinds/fix.ts";
import { runTask } from "../src/task/session.ts";
import { outsideLeftLines } from "../src/prstatus/status.ts";
import { OPERATOR, T1, world, type World } from "./world-db.ts";

const item: ItemKey = { repo: "app", number: 1 };
const HEAD = "1".padEnd(40, "a"), PUSHED = "2".padEnd(40, "b");
const at = (min: number): string => new Date(Date.parse(T1) + min * 60_000).toISOString();
const finding = (id: string, min: number) => ({ id, kind: "thread" as const, login: "eve", access: "write" as const, url: null, at: at(min), file: "src/a.rs", line: 3 });
const deps = { emit: async () => {} };

let current: World[] = [];
afterEach(() => { for (const w of current) w.close(); current = []; installFactsDeps({}); });

/** PR 1, reviewed in full and approved by a person at its head with green CI, with one open finding of eve's read there. */
async function setup(o: { canModify?: boolean; parts?: object[] } = {}): Promise<World> {
  const w = await (await world()).repo();
  current.push(w);
  installFactsDeps({ sensitive: async () => [], readHead: async () => ({ kind: "skip", why: "not read in this test" }) });
  await w.pr(1, { head: HEAD, author: "lee", canModify: o.canModify ?? true });
  const run = (sql: string, ...args: (string | number | null)[]) => w.db.prepare(sql).run(...args);
  await run("UPDATE items SET base_ref = 'main', head_repo = 'lee/app', maintainer_can_modify = ? WHERE repo = 'app' AND number = 1", o.canModify === false ? 0 : 1);
  await run("INSERT INTO settings (key, value) VALUES ('pipeline_login', 'autocraft-box')");
  await run(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, approved_via, accepted_head, parts, updated_at)
    VALUES ('app', 1, 'pr', 'working', 'merge', ?, ?, 'github', ?, ?, ?)`, OPERATOR, at(0), HEAD, JSON.stringify(o.parts ?? []), at(0));
  await run(`INSERT INTO tasks (repo, number, kind, scope, pushes, trigger, head_at_start, state, outcome, created_at, ended_at)
    VALUES ('app', 1, 'review', 'full', 0, '{}', ?, 'done', 'replied', ?, ?)`, HEAD, at(0), at(0));
  await saveOutsideRead(w.db, item, HEAD, [finding("T1", -10)], at(1));
  return w;
}

const recheck = (w: World, min: number) => recheckItem(w.db, item, at(min), "sweep");
const fixes = async (w: World) => (await tasksOf(w.db, item)).filter((t) => t.kind === "fix");
const reads = async (w: World) => (await effectsOf(w.db, item)).filter((e) => e.effect.kind === "outside-read");

/** A fix-up of the PR whose session ended with `end`, applied by the reducer; `last`: its earlier try ended so too, or that many runs in all. */
async function fixEnds(w: World, trigger: TaskTrigger, end: RunEnd, min: number, last: boolean | number = false): Promise<void> {
  const live = (await fixes(w)).find((t) => t.state === "queued");
  const task = live ?? await insertTask(w.db, { item, kind: "fix", scope: null, pushes: true, instruction: null, trigger, requestedBy: null, headAtStart: HEAD }, at(min));
  await w.db.prepare("UPDATE item_sessions SET state = 'ended', ended_at = ? WHERE state = 'live'").run(at(min));
  const session = await insertSession(w.db, { item, form: "push", workspaceId: null, head: null, lastCallId: null, startedAt: at(min) });
  await bindTaskSession(w.db, task.id, session.id);
  for (let n = 1; n <= (last === true ? 2 : last || 1); n++) {
    await moveTask(w.db, task.id, ["queued"], { state: "running", at: at(min) });
    const run = await insertRun(w.db, { taskId: task.id, try: n, runner: { login: OPERATOR, helper: null }, callId: null, workspaceId: null, claimedAt: at(min) });
    await endRun(w.db, run.id, end, { at: at(min + n) });
    const event: ItemEvent = { item, at: at(min + n), kind: "run-ended", taskId: task.id, runId: run.id };
    await reduceItem(w.db, event, deps);
  }
}

const OUTSIDE: TaskTrigger = { parts: [], outsideOnly: true };
const FAILED: RunEnd = { end: "outcome", outcome: "failed", why: "the push check refused the change" };

/** The merge goes on: queued at the head, nobody asked, nothing carried, and eve's finding named as left. */
async function mergesWithout(w: World, why: string, what: string): Promise<void> {
  const row = await loadItemRow(w.db, item);
  assert.equal(await openQuestion(w.db, item), null, `${what}: nobody is asked`);
  assert.equal(row?.carry, null, `${what}: no carry`);
  assert.equal(row?.mergeQueued?.head, HEAD, `${what}: the merge goes on (${row?.state} ${JSON.stringify(row?.wait)})`);
  assert.deepEqual([row?.outsideLeft?.why, row?.outsideLeft?.findings.map((f) => f.id)], [why, ["T1"]], `${what}: the finding counts as left`);
}

test("a fix-up for outside findings alone asks nobody however it ends: its findings are left and the merge goes on", async () => {
  const ends: [string, RunEnd, boolean | number][] = [
    ["failed twice", FAILED, true],
    ["cannot", { end: "outcome", outcome: "failed", why: "a protected file", cannot: { rule: "protected-file", detail: "README.md is protected" } }, false],
    ["cannot push", { end: "outcome", outcome: "failed", why: "the push was refused", cannot: { rule: "cannot-push", detail: "the fork does not allow edits by maintainers" } }, false],
    ["needs a decision", { end: "outcome", outcome: "needs-decision", result: { summary: "Which one?", question: { text: "Which one?", kind: "decision", recommendation: [], options: [] } } } as unknown as RunEnd, false],
    ["infrastructure failures past the backoffs", { end: "infra", layer: "github", error: "GitHub did not answer" }, 4],
    ["AutoCraft's own fault", { end: "fault", error: "x is not a function" }, false],
    ["a source over its limit", { end: "source-size", head: HEAD, on: "pr", bytes: 9, limitBytes: 1, setting: "source_max_mib", error: "the source is too large" }, false],
  ];
  for (const [what, end, last] of ends) {
    const w = await setup();
    await fixEnds(w, OUTSIDE, end, 5, last);
    await mergesWithout(w, "failed", what);
    assert.equal((await fixes(w)).length, 1, `${what}: no other fix-up starts for the same finding`);
  }
});

test("a fix-up for outside findings alone retries an infrastructure failure, and starts no second one at a head where it was stuck", async () => {
  const w = await setup();
  await fixEnds(w, OUTSIDE, { end: "infra", layer: "github", error: "GitHub did not answer" }, 5, 3);
  assert.deepEqual((await fixes(w)).map((t) => t.state), ["queued"], "the third failure still backs off");
  const v = await setup();
  await fixEnds(v, OUTSIDE, { end: "fault", error: "x is not a function" }, 5);
  await saveOutsideRead(v.db, item, HEAD, [finding("T1", -10), finding("T2", 20)], at(21));
  await recheck(v, 22);
  assert.equal((await fixes(v)).length, 1);
  assert.equal((await loadItemRow(v.db, item))?.mergeQueued?.head, HEAD);
});

test("a queued fix-up for outside findings alone is cancelled when automatic fixes are switched off, and its findings are left", async () => {
  const w = await setup();
  await w.db.prepare("UPDATE item_state SET approved_by = ? WHERE repo = 'app' AND number = 1").run(AUTO_RULE);
  await insertTask(w.db, { item, kind: "fix", scope: null, pushes: true, instruction: null, trigger: OUTSIDE, requestedBy: null, headAtStart: HEAD }, at(2));
  await setRepoSwitches(w.db, [{ repo: "app", on: false, switch: "fix" }], OPERATOR);
  await recheck(w, 3);
  assert.deepEqual((await fixes(w)).map((t) => t.state), ["cancelled"]);
  const row = await loadItemRow(w.db, item);
  assert.notEqual(row?.wait?.kind, "paused");
  assert.equal(row?.outsideLeft?.why, "fixes-off");
});

test("a blocker a fix-up for outside findings confirmed asks a person when it ends without a push; its other findings are left", async () => {
  const said = (id: string, n: number, blocking: boolean) => ({ ...finding(id, -10), text: "The save drops a page.", n, outcome: "follow-up" as const, title: `Defect ${id}`, body: "In our words.", ...(blocking && { blocking: true as const, class: "data-loss" as const }) });
  const result = { summary: "Could not make it", outside: [said("T1", 1, true), said("T2", 2, false)], outsideN: 2 };
  const ends: [string, RunEnd, number?][] = [
    ["a first failed try", { end: "outcome", outcome: "failed", why: "could not make it", result }],
    ["cannot", { end: "outcome", outcome: "failed", why: "a protected file", cannot: { rule: "protected-file", detail: "README.md is protected" }, result }],
    ["needs a decision", { end: "outcome", outcome: "needs-decision", result: { ...result, question: { text: "Which one?", kind: "decision", recommendation: [], options: [] } } } as unknown as RunEnd],
    ["a gate that could not run, past the backoffs", { end: "infra", layer: "lint", error: "the build queue did not answer", outside: result.outside }, 4],
  ];
  for (const [what, end, runs] of ends) {
    const w = await setup();
    await saveOutsideRead(w.db, item, HEAD, [finding("T1", -10), finding("T2", -10)], at(2));
    await fixEnds(w, OUTSIDE, end, 5, runs);
    await recheck(w, 20);
    assert.deepEqual((await fixes(w)).map((t) => t.state), ["done"], `${what}: no other try, which could miss the blocker`);
    const row = await loadItemRow(w.db, item);
    assert.deepEqual(row?.parts.map((p) => [p.outside?.id, p.state, p.blocking, p.class]), [["T1", "planned", true, "data-loss"]], `${what}: only the blocker is a part`);
    assert.match((await openQuestion(w.db, item))?.text ?? "", /blocking the merge/, `${what}: it asks, and the question stays`);
    assert.equal(row?.mergeQueued, null, `${what}: the merge waits`);
    assert.deepEqual(row?.outsideLeft?.findings.map((f) => f.id), ["T2"], what);
  }
});

test("a blocker a fix-up for outside findings made a follow-up asks a person after a push or with nothing to do; its other follow-ups are listed", async () => {
  const said = (id: string, n: number, blocking: boolean) => ({ ...finding(id, -10), text: "The save drops a page.", n, outcome: "follow-up" as const, title: `Defect ${id}`, body: "In our words.", ...(blocking && { blocking: true as const, class: "data-loss" as const }) });
  const result = { summary: "Outside the purpose", outside: [said("T1", 1, true), said("T2", 2, false)], outsideN: 2 };
  const ends: [string, RunEnd][] = [
    ["pushed", { end: "outcome", outcome: "pushed", pushedHead: PUSHED, result }],
    ["nothing to do", { end: "outcome", outcome: "nothing-to-do", result }],
  ];
  for (const [what, end] of ends) {
    const w = await setup();
    await fixEnds(w, OUTSIDE, end, 5);
    await recheck(w, 20);
    const row = await loadItemRow(w.db, item);
    assert.deepEqual(row?.parts.map((p) => [p.outside?.id, p.state, p.blocking]), [["T1", "planned", true], ["T2", "listed", false]], what);
    assert.match((await openQuestion(w.db, item))?.text ?? "", /blocking the merge/, what);
    assert.equal(row?.mergeQueued, null, `${what}: the merge waits`);
  }
});

type PushAnswer = Awaited<ReturnType<GateDeps["push"]>>;
/** A fix-up for eve's finding run whole: its session reports it fixed in `path`, a blocker, and the real gate judges the change; `push` is GitHub's answer, `lint` the lint build. */
async function fixRuns(w: World, path: string, push: PushAnswer, lint: GateDeps["lint"] = async () => []): Promise<RunEnd> {
  const queued = await insertTask(w.db, { item, kind: "fix", scope: null, pushes: true, instruction: null, trigger: OUTSIDE, requestedBy: null, headAtStart: HEAD }, at(2));
  await moveTask(w.db, queued.id, ["queued"], { state: "running", at: at(3) });
  const run = await insertRun(w.db, { taskId: queued.id, try: 1, runner: { login: OPERATOR, helper: null }, callId: null, workspaceId: null, claimedAt: at(3) });
  const seams: GateDeps = {
    tree: async () => ({ git: async () => ({ code: 0, stdout: path }), file: async () => ({ ok: true, content: "" }) }),
    lint, pushCheck: async () => [], push: async () => push, licences: async () => new Map(), npmLicences: async () => new Map(),
  };
  let call = 0;
  const end = await runTask(w.db, { ...queued, state: "running" }, run, fixKind, {
    turn: async () => ({ callId: String(++call), cost: 0, report: { outcome: "pushed", summary: "Kept the page", outside: [{ n: 1, outcome: "fixed", blocking: "data-loss", body: "The save drops the last page." }] } }),
    taskState: async () => "running",
    workspace: {
      workspaceFor: async (_db, s, seed) => ({ id: String(s.id), repo: s.item.repo, head: seed.ref! }),
      placeInputs: async () => {},
      readChange: async () => ({ commit: PUSHED, diff: [{ path, status: "modified", patch: "@@ -1 +1 @@\n-a\n+b" }] }),
      releaseWorkspace: async () => {},
    },
    gate: (db, input) => gate(db, input, seams),
    recordGate: async () => {},
    inputs: {
      item: async () => ({ title: "Save", body: "", comments: [], outside: [{ ...finding("T1", -10), text: "The save drops a page." }] }),
      parts: async () => (await loadItemRow(w.db, item))!.parts,
      question: async () => null, prDiff: async () => ({ ok: true, text: "" }), ownerStatements: async () => [],
    },
  });
  await endRun(w.db, run.id, end, { at: at(5) });
  await reduceItem(w.db, { item, at: at(5), kind: "run-ended", taskId: queued.id, runId: run.id }, deps);
  return end;
}

test("a blocker a fix-up for outside findings fixed in a change the gate refused or could not check asks a person; one its push fixed asks nobody", async () => {
  const landed: PushAnswer = { ok: true, head: PUSHED };
  const lacking: GateDeps["lint"] = async () => { throw new PackagesMissingError("lint", "the image lacks ffmpeg", { toolchain: "rust-stable", image: "rust:1", packages: ["ffmpeg"] }); };
  const refused: [string, string, PushAnswer, string, GateDeps["lint"]?][] = [
    ["a protected file, past the refusal limit", "LICENSE", landed, "protected-file"],
    ["a push GitHub denies", "src/a.rs", { ok: false, detail: "no permission", denied: true }, "cannot-push"],
    ["a toolchain image that lacks packages", "src/a.rs", landed, "packages-missing", lacking],
  ];
  for (const [what, path, push, why, lint] of refused) {
    const w = await setup();
    const end = await fixRuns(w, path, push, lint);
    assert.equal(end.end === "outcome" ? end.outcome === "failed" && end.cannot?.rule : end.end, why, what);
    const row = await loadItemRow(w.db, item);
    assert.deepEqual(row?.parts.map((p) => [p.outside?.id, p.state, p.blocking, p.class, p.title]), [["T1", "planned", true, "data-loss", "finding by eve at src/a.rs:3"]], what);
    assert.match((await openQuestion(w.db, item))?.text ?? "", /blocking the merge/, what);
    assert.equal(row?.mergeQueued, null, `${what}: the merge waits`);
  }
  const w = await setup();
  await fixRuns(w, "src/a.rs", landed);
  assert.deepEqual((await loadItemRow(w.db, item))?.parts.map((p) => [p.state, p.fixedAt]), [["fixed", PUSHED]]);
  assert.equal(await openQuestion(w.db, item), null);
});

test("a finding of a draft review submitted after a fix-up was queued is newer than it, whenever the draft was started", async () => {
  const w = await setup();
  await fixEnds(w, OUTSIDE, FAILED, 5, true);
  await saveOutsideRead(w.db, item, HEAD, [finding("T1", -10), { ...finding("T2", -5), posted: at(20) }], at(21));
  await recheck(w, 22);
  assert.equal((await fixes(w)).filter((t) => t.state === "queued" && t.trigger.outsideOnly).length, 1);
});

test("an older reading that ends later does not replace a newer one", async () => {
  const w = await setup();
  await saveOutsideRead(w.db, item, HEAD, [finding("T2", 5)], at(6));
  await saveOutsideRead(w.db, item, HEAD, [], at(4));
  const read = (await loadOutsideReads(w.db, [item])).get("app#1");
  assert.deepEqual([read?.at, read?.open?.map((f) => f.id)], [at(6), ["T2"]]);
});

test("a finding newer than a failed fix-up for outside findings starts another, and asks nobody about the failed tries at the head", async () => {
  const w = await setup();
  await fixEnds(w, OUTSIDE, FAILED, 5, true);
  await saveOutsideRead(w.db, item, HEAD, [finding("T1", -10), finding("T2", 20)], at(21));
  await recheck(w, 22);
  assert.equal(await openQuestion(w.db, item), null);
  assert.equal((await fixes(w)).filter((t) => t.state === "queued" && t.trigger.outsideOnly).length, 1);
});

test("a part's fix-up still asks after two failed tries, and its tries and those for outside findings do not count for each other", async () => {
  const part = { n: 1, title: "Check the width", source: "review", blocking: true, state: "planned", taskId: 1 };
  const w = await setup({ parts: [part] });
  await fixEnds(w, OUTSIDE, FAILED, 5, true);
  assert.equal(await openQuestion(w.db, item), null);
  assert.ok((await fixes(w)).some((t) => t.state === "queued" && t.trigger.parts?.includes(1)), "the outside tries do not stop the part's fix-up");
  await fixEnds(w, { parts: [1] }, FAILED, 10, true);
  assert.equal((await openQuestion(w.db, item))?.kind, "failed-twice", "the part's fix-up asks");

  // The other way: a dropped part's two failed tries at the head do not stop the first fix-up for outside findings.
  const v = await setup({ parts: [{ ...part, state: "dropped" }] });
  const failed = await insertTask(v.db, { item, kind: "fix", scope: null, pushes: true, instruction: null, trigger: { parts: [1] }, requestedBy: null, headAtStart: HEAD }, at(2));
  await moveTask(v.db, failed.id, ["queued"], { state: "done", at: at(3), outcome: "failed", result: { summary: "failed" }, tries: 2 });
  await recheck(v, 4);
  assert.equal(await openQuestion(v.db, item), null);
  assert.ok((await fixes(v)).some((t) => t.state === "queued" && t.trigger.outsideOnly));
});

test("no fix-up starts for outside findings on a branch AutoCraft cannot push to: they are left at once, and the status comment says why", async () => {
  const w = await setup({ canModify: false });
  await recheck(w, 2);
  assert.deepEqual(await fixes(w), []);
  await mergesWithout(w, "cannot-push", "a fork that allows no edits");
  assert.match(outsideLeftLines((await loadItemRow(w.db, item))!.outsideLeft!), /cannot push/);
});

test("a question an earlier fix-up for outside findings left open ends at the item's next step; one about a planned part stays", async () => {
  for (const canModify of [false, true]) for (const kind of ["cannot", "failed-twice", "decision"] as const) {
    const w = await setup({ canModify });
    const task = await insertTask(w.db, { item, kind: "fix", scope: null, pushes: true, instruction: null, trigger: OUTSIDE, requestedBy: null, headAtStart: HEAD }, at(2));
    await moveTask(w.db, task.id, ["queued"], { state: "done", at: at(3), outcome: "failed", result: { summary: "failed" }, tries: 2 });
    const cause = kind === "cannot" ? { kind, head: HEAD, rule: "protected-file" as const, taskId: task.id }
      : kind === "failed-twice" ? { kind, head: HEAD, task: "fix" as const, taskId: task.id } : { kind, head: HEAD, taskId: task.id };
    await ask(w.db, item, { kind, text: "?", recommendation: [], cause }, at(3));
    await w.db.prepare("UPDATE item_state SET state = 'asking' WHERE repo = 'app' AND number = 1").run();
    await recheck(w, 4);
    await mergesWithout(w, canModify ? "failed" : "cannot-push", `an open ${kind} question`);
  }
  // A blocking finding the last fix-up for outside findings confirmed is a planned part: its question stays (Cause `checked`).
  const w = await setup({ parts: [{ n: 2, title: "Data loss", source: "outside", blocking: true, state: "planned", checkFailed: 2, taskId: 1, outside: { id: "T1", login: "eve", access: "write", url: null, at: at(-10), text: "" } }] });
  const task = await insertTask(w.db, { item, kind: "fix", scope: null, pushes: true, instruction: null, trigger: OUTSIDE, requestedBy: null, headAtStart: HEAD }, at(2));
  await moveTask(w.db, task.id, ["queued"], { state: "done", at: at(3), outcome: "nothing-to-do" });
  await ask(w.db, item, { kind: "failed-twice", text: "?", recommendation: [], cause: { kind: "failed-twice", head: HEAD, task: "fix", taskId: task.id, checked: true } }, at(3));
  await w.db.prepare("UPDATE item_state SET state = 'asking' WHERE repo = 'app' AND number = 1").run();
  await recheck(w, 4);
  assert.equal((await openQuestion(w.db, item))?.kind, "failed-twice");
});

/** A review row of the mirror, as a sync write stores it, and the step it wakes. */
async function reviewed(w: World, id: string, author: string, min: number, step = min): Promise<void> {
  await w.db.prepare("INSERT INTO comments (repo, number, id, kind, author, created_at, body, review_state) VALUES ('app', 1, ?, 'review', ?, ?, '', 'COMMENTED')").run(id, author, at(min).replace(/\.\d+Z$/, "Z"));
  await reduceItem(w.db, { item, at: at(step), kind: "comment", author, commentId: id }, deps);
}

test("review activity newer than the stored reading is read again at the same head, once for several events, and AutoCraft's own is not", async () => {
  const w = await setup();
  await saveOutsideRead(w.db, item, HEAD, [], at(1));
  await recheck(w, 2);
  assert.equal((await reads(w)).length, 0, "the reading at the head stands");
  await reviewed(w, "R0", "autocraft-box", 3);
  assert.equal((await reads(w)).length, 0, "AutoCraft's own review is no new activity");
  await reviewed(w, "R1", "eve", 4);
  await reviewed(w, "R2", "eve", 5);
  assert.equal((await reads(w)).length, 1, "one read, still to be sent, covers both");

  // The read finds eve's new thread: a fix-up starts, and the PR leaves the merge queue.
  assert.equal((await loadItemRow(w.db, item))?.mergeQueued?.head, HEAD, "nothing waited for the read");
  await saveOutsideRead(w.db, item, HEAD, [finding("T2", 5)], at(6));
  await w.db.prepare("UPDATE effects SET state = 'done', done_at = ? WHERE kind = 'outside-read'").run(at(6));
  await reduceItem(w.db, { item, at: at(6), kind: "outside-read", head: HEAD, readAt: at(6) }, deps);
  assert.ok((await fixes(w)).some((t) => t.state === "queued" && t.trigger.outsideOnly));
  assert.ok((await effectsOf(w.db, item)).some((e) => e.effect.kind === "leave-merge"), "its car lets it go at once");
  assert.equal((await reads(w)).length, 1, "the reading covers the activity");
});

test("activity while a read is being sent gets a read of its own, which asks GitHub nothing once a later reading covers it; a failed one is not repeated", async () => {
  const w = await setup();
  await saveOutsideRead(w.db, item, HEAD, [], at(1));
  await reviewed(w, "R1", "eve", 4);
  // Claimed: the outbox moved its due time to the end of its lease.
  await w.db.prepare("UPDATE effects SET next_at = ? WHERE kind = 'outside-read'").run(at(600));
  await reviewed(w, "R2", "eve", 5);
  const [, second] = await reads(w);
  assert.ok(second, "a read already on its way may have missed it");

  let asked = 0;
  const query = async () => { asked++; throw new Error("GitHub did not answer"); };
  const send = coreWriters({ querier: () => ({ query, spent: 0, remaining: 5000 }) as never })["outside-read"]!;
  await saveOutsideRead(w.db, item, HEAD, [], at(6));
  await send(w.db, second.effect as never, second);
  assert.equal(asked, 0, "the reading taken since covers it");

  // The next activity's read fails: it holds nothing and is not sent again for the same activity.
  await w.db.prepare("UPDATE effects SET state = 'done', done_at = ? WHERE kind = 'outside-read'").run(at(6));
  await reviewed(w, "R3", "eve", 8);
  const third = (await reads(w)).at(-1)!;
  await send(w.db, third.effect as never, third);
  assert.equal(asked, 1);
  assert.equal((await loadOutsideReads(w.db, [item])).get("app#1")?.failures, 1);
  await w.db.prepare("UPDATE effects SET state = 'done', done_at = ? WHERE kind = 'outside-read'").run(at(9));
  await recheck(w, 10);
  assert.equal((await reads(w)).length, 3);
  assert.equal((await loadItemRow(w.db, item))?.mergeQueued?.head, HEAD, "the merge goes on");
});
