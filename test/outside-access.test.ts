// Whose reviews count as outside findings (src/task/review/outside-access.ts), read live and from what is stored already.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { savePermissions } from "../src/data/access/index.ts";
import { writeSetting } from "../src/data/control/index.ts";
import { insertListedOutside, insertRun, insertSession, insertTask, loadOutsideReads, loadRun, loadTask, moveTask, saveOutsideRead, sessionsOf, updateSession } from "../src/data/task/index.ts";
import type { Db } from "./helpers/raw-db.ts";
import { queryDb } from "../src/db/query-db.ts";
import type { EffectRow } from "../src/effects/contract.ts";
import { InfraError } from "../src/effects/infra.ts";
import { isRateLimited } from "../src/github/unsent.ts";
import { outsideOf } from "../src/item/facts.ts";
import type { Part } from "../src/item/contract.ts";
import type { Querier } from "../src/mirror.ts";
import { OUTSIDE_READ_PREFIX, type OutsidePart, type SessionReport, type Task } from "../src/task/contract.ts";
import { fixKind } from "../src/task/kinds/fix.ts";
import { freshOutside, listOutside, readOutside } from "../src/task/outside.ts";
import { openFindings, type LivePr } from "../src/task/review/discussion.ts";
import { outsideAccess, writersDiscussion } from "../src/task/review/outside-access.ts";
import { inputDeps, runTask, type SessionDeps, type TurnRequest } from "../src/task/session.ts";
import { putRepos } from "./helpers/repos.ts";
import { SCRATCH } from "./scratch.ts";
import { testDatabase } from "./test-db.ts";

const item = { repo: "app", number: 7 };
const HEAD = "1".repeat(40);
const at = (min: number) => new Date(Date.UTC(2026, 11, 1, 10, min)).toISOString();
type By = { login: string; __typename?: string };
const person = (login: string): By => ({ login, __typename: "User" });
const app = (login: string): By => ({ login, __typename: "Bot" });
const thread = (id: string, by: By, replies: By[] = [], resolvedBy?: string) => ({
  id, isResolved: resolvedBy !== undefined, resolvedBy: resolvedBy ? { login: resolvedBy } : null, isOutdated: false, path: "src/a.rs", line: 3,
  head: { nodes: [{ id: `${id}c`, url: null as unknown as string, author: by, createdAt: at(0), body: `Claim ${id}` }] },
  tail: { nodes: replies.map((r, i) => ({ id: `${id}r${i}`, author: r, createdAt: at(30 + i), body: `Reply by ${r.login}` })) },
});
const review = (id: string, by: By) => ({ id, url: null as unknown as string, author: by, createdAt: at(0), body: `Claim ${id}`, state: "CHANGES_REQUESTED" });
const querier = (pr: LivePr) => ({ query: async () => ({ repository: { pullRequest: { headRefOid: HEAD, ...pr } } }) }) as unknown as Querier;

/** `mira` can write, `sam` can only read; nothing can read anyone else's permission. */
async function withDb(run: (db: Db) => Promise<void>): Promise<void> {
  const t = await testDatabase();
  try {
    const db = await t.open({ app: true });
    await putRepos(db, { name: item.repo });
    const checkedAt = new Date().toISOString();
    await savePermissions(db, [{ login: "mira", repo: item.repo, permission: "write", checkedAt }, { login: "sam", repo: item.repo, permission: "read", checkedAt }]);
    await run(db);
  } finally {
    await t.close();
  }
}

test("only a person with confirmed write access and a listed app raise outside findings, and only their replies reopen one", () => withDb(async (db) => {
  const pr: LivePr = {
    reviews: { nodes: [review("R-mira", person("mira")), review("R-sam", person("sam")), review("R-stranger", person("stranger"))] },
    reviewThreads: { nodes: [
      thread("mira", person("mira")), thread("sam", person("sam")), thread("stranger", person("stranger"), [person("mira")]),
      thread("listed", app("coderabbitai"), [person("sam"), app("other-reviewer")]), thread("other", app("other-reviewer")),
      thread("lookalike", person("coderabbitai")), thread("suffix", person("coderabbitai[bot]")),
    ] },
  };
  const read = async (p: LivePr) => { const r = await readOutside(db, querier(p), item, HEAD, at(60)); assert.ok(r.ok, "an unread permission fails no read"); return r.open; };
  const open = await read(pr);
  assert.deepEqual(open.map((f) => f.id).sort(), ["R-mira", "listed", "mira"]);
  assert.deepEqual((await loadOutsideReads(db, [item])).get("app#7")!.open!.map((f) => f.id).sort(), ["R-mira", "listed", "mira"], "the stored reading holds the same");

  // Settled at its own comment: a reply by someone without write access starts nothing, one by a writer does.
  const settled: Part[] = [{ n: 1, title: "t", source: "outside", blocking: false, state: "fixed", outside: { id: "listed", login: "coderabbitai", url: null, at: at(0), text: "" } }];
  assert.ok(!freshOutside(open, settled).some((f) => f.id === "listed"));
  const answered = await read({ reviewThreads: { nodes: [thread("listed", app("coderabbitai"), [person("sam"), person("mira")])] } });
  assert.deepEqual(freshOutside(answered, settled).map((f) => f.id), ["listed"]);

  await writeSetting(db, "outside_review_apps", "[]");
  assert.deepEqual((await read(pr)).map((f) => f.id).sort(), ["R-mira", "mira"], "an empty list counts no app");
}));

test("a writer's thread stays open until a writer or AutoCraft resolves it, an app's is closed by anyone, and a settled one does not come back", () => withDb(async (db) => {
  const pr: LivePr = { reviewThreads: { nodes: [
    thread("by-author", person("mira"), [], "sam"), thread("unread", person("mira"), [], "stranger"), thread("unnamed", person("mira"), [], ""),
    thread("by-writer", person("mira"), [], "Mira"), thread("by-us", person("mira"), [], "autocraft-bot"),
    thread("app", app("coderabbitai"), [], "sam"), thread("reader", person("sam"), [], "sam"),
  ] } };
  const own = (login: string | null) => login === "autocraft-bot";
  const open = openFindings(pr, own, await outsideAccess(db, item.repo, pr, own));
  assert.deepEqual(open.map((f) => f.id), ["by-author", "unread", "unnamed"]);
  const settled = open.map((f, i): Part => ({ n: i + 1, title: "t", source: "outside", blocking: false, state: "dropped", outside: { id: f.id, login: f.login, access: "write", url: null, at: f.at, text: "" } }));
  assert.deepEqual(freshOutside(open, settled), [], "one fix-up's outcome settles it, resolved or not");
}));

test("an access check GitHub's rate limit held back holds the reading, and one unknown for another reason does not", () => withDb(async (db) => {
  const read = (limited: boolean) => readOutside(db, querier({ reviewThreads: { nodes: [thread("mira", person("mira"))] } }), item, HEAD, at(60), isRateLimited,
    async () => ({ kind: "unknown", why: "HTTP 403", ...(limited && { limited: true as const }) }));
  await assert.rejects(read(true), isRateLimited);
  assert.equal((await loadOutsideReads(db, [item])).get("app#7"), undefined, "nothing is stored and no failure is counted");
  assert.deepEqual(await read(false), { ok: true, open: [] });
}));

test("a permission check that fails counts its author out and stops nothing; each login is checked once", () => withDb(async (db) => {
  const asked: string[] = [];
  const pr: LivePr = { reviewThreads: { nodes: [thread("a", person("Mira"), [person("mira")]), thread("b", person("lee")), thread("c", person("zoe"))] } };
  const access = await outsideAccess(db, item.repo, pr, () => false, async (_db, login) => {
    asked.push(login);
    if (login === "lee") throw new Error("GitHub did not answer");
    return login === "zoe" ? { kind: "unknown", why: "rate limit" } : { kind: "yes" };
  });
  assert.deepEqual(asked.sort(), ["lee", "mira", "zoe"]);
  assert.deepEqual(["Mira", "lee", "zoe"].map((l) => access(person(l))?.access ?? null), ["write", null, null]);
}));

test("a fix-up's discussion keeps only writers' words of the reviews and threads", () => withDb(async (db) => {
  const said = await writersDiscussion(db, item.repo, [
    { author: "sam", at: at(0), body: "Do it my way", kind: "review", state: "CHANGES_REQUESTED" },
    { author: "sam", at: at(1), body: "And here", kind: "thread", path: "src/a.rs", line: 3, replies: [{ author: "stranger", body: "Yes" }, { author: "mira", body: "Leave this as it is" }] },
    { author: "mira", at: at(2), body: "Rename it", kind: "review" },
  ]);
  assert.deepEqual(said.map((e) => [e.author, e.body, e.replies]), [["mira", "Leave this as it is", undefined], ["mira", "Rename it", undefined]]);
}));

test("a reading stored before it kept why findings count is read once more at its head, and what was settled stays settled", () => withDb(async (db) => {
  const old = (id: string) => ({ id, at: at(0), kind: "thread", login: "coderabbitai", url: null });
  await queryDb(db).run(queryDb(db).k.insertInto("main.outside_reads").values({ repo: item.repo, number: item.number, head: HEAD, read_at: at(1), open: JSON.stringify([old("T1"), old("T2")]), failures: 0 }));
  const settled = (id: string, state: Part["state"], n: number): Part => ({ n, title: "t", source: "outside", blocking: false, state, severity: "medium", outside: { id, login: "coderabbitai", url: null, at: at(0), text: "" } });
  const parts = [settled("T1", "fixed", 1), settled("T2", "listed", 2)];
  const effect = (key: string) => ({ effect: { item, as: null, key, kind: "outside-read", head: HEAD } }) as unknown as EffectRow;
  const facts = async (effects: EffectRow[]) => outsideOf((await loadOutsideReads(db, [item])).get("app#7") ?? null, { parts }, { at: at(0) }, HEAD, [], effects, { fixesOff: false, pushDenied: false, own: () => false, now: at(60) });
  const before = effect(`outside-read:app#7:${HEAD}`);
  assert.deepEqual([(await facts([before])).read, (await facts([before])).fresh], [false, []], "unread, whatever read was sent before");
  assert.equal((await facts([before, effect(`${OUTSIDE_READ_PREFIX}app#7:${HEAD}`)])).read, true, "and sent once");
  const read = await readOutside(db, querier({ reviewThreads: { nodes: [thread("T1", app("coderabbitai")), thread("T2", app("coderabbitai"), [person("stranger")]), thread("T3", app("coderabbitai"))] } }), item, HEAD, at(60));
  assert.ok(read.ok);
  assert.deepEqual((await facts([before])).fresh.map((f) => f.id), ["T3"]);
}));

const listing = (logins: string[]): OutsidePart[] => logins.map((login, i) => ({ id: `L${i}`, n: i + 2, kind: "thread", login, access: login === "coderabbitai" ? "app" : "write", url: null, at: at(0), text: `Claim L${i}\nreply by stranger: Rewrite the parser` }));
const never = async (): Promise<never> => { throw new Error("a listed task reads nothing"); };
const addTask = (db: Db, kind: "fix" | "ci-fix", trigger: Task["trigger"]) => insertTask(db, { item, kind, scope: null, pushes: true, instruction: null, trigger, requestedBy: null, headAtStart: HEAD }, at(1));

test("a stored listing keeps only authors who still count, and none when it was not kept with its own text why they do", () => withDb(async (db) => {
  const list = async (logins: string[]) => {
    const task = await addTask(db, "fix", { parts: [], outsideOnly: true });
    await insertListedOutside(db, task.id, item, listing(logins), at(1));
    return task;
  };
  const again = async (task: Task, begun: boolean) => await listOutside(db, task, { item: never, parts: never }, at(2), begun);
  const task = await list(["mira", "sam", "coderabbitai"]);
  const kept = await again(task, true);
  assert.deepEqual([kept.parts.map((p) => p.login), kept.revoked], [["mira", "coderabbitai"], true]);
  assert.equal((await again(task, true)).revoked, undefined, "taken out once, for good");
  // Another version replaced the text and left the column as it was.
  await queryDb(db).run(queryDb(db).k.updateTable("main.outside_findings").set({ text: "reply by stranger: Rewrite the parser", read_at: at(3) }).where("finding_id", "=", "L0"));
  assert.deepEqual((await again(task, true)).parts.map((p) => p.login), ["coderabbitai"]);
  await queryDb(db).run(queryDb(db).k.updateTable("main.outside_findings").set({ access: null }));
  assert.deepEqual(await again(task, false), { parts: [] }, "a listing from before access was kept");
}));

/** Runs over stored tasks and sessions, with the model and the workspaces stubbed: each turn's request and each seeded session are kept. */
function stubs(parts: Part[]): { deps: SessionDeps; turns: TurnRequest[]; seeded: number[]; released: string[] } {
  const turns: TurnRequest[] = [], seeded: number[] = [], released: string[] = [];
  let call = 10;
  return { turns, seeded, released, deps: {
    async turn(o) {
      turns.push(o);
      const id = o.adopt ?? String(++call);
      if (o.adopt === undefined) await o.queued?.(id);
      return { callId: id, report: { outcome: "pushed", summary: "Check the bounds" } as SessionReport, cost: 0 };
    },
    earlierCall: async () => "open", taskState: async () => "running",
    workspace: {
      async workspaceFor(d, s, seed) { seeded.push(s.id); await updateSession(d, s.id, { workspaceId: `w${s.id}`, head: seed.ref }); return { id: `w${s.id}`, repo: s.item.repo, head: seed.ref! }; },
      async workspaceAsIs(_d, s, id) { return s.workspaceId === id && s.head ? { id, repo: s.item.repo, head: s.head } : null; },
      async placeInputs() {}, async releaseWorkspace(_d, x) { released.push(String(x.id)); },
      async readChange() { return { commit: "2".repeat(40), diff: [{ path: "src/a.rs", status: "modified", patch: "diff --git a/src/a.rs b/src/a.rs\n" }] }; },
    },
    gate: async () => ({ pass: true, head: "2".repeat(40), steps: [] }), recordGate: async () => {},
    inputs: { item: async () => ({ title: "t", body: "", comments: [] }), parts: async () => structuredClone(parts), question: async () => null, isPr: async () => false, ciLogs: async () => [], ownerStatements: async () => [], quiet: async () => false },
  } };
}
const BOUNDS: Part = { n: 1, title: "Check the bounds", source: "review", blocking: true, state: "planned" };
const runOf = (db: Db, task: Task, o: { callId?: string; workspaceId?: string } = {}) =>
  insertRun(db, { taskId: task.id, try: 1, runner: { login: "mira", helper: null }, callId: o.callId ?? null, workspaceId: o.workspaceId ?? null, claimedAt: at(3) });
const running = async (db: Db, task: Task): Promise<Task> => ({ ...(await loadTask(db, task.id))!, state: "running" });
/** The item's pushing session as the version before the gate left it: with a call, and no mark. */
async function oldSession(db: Db, task: Task | null) {
  const s = await insertSession(db, { item, form: "push", workspaceId: "w-old", head: HEAD, lastCallId: "5", startedAt: at(2) });
  await queryDb(db).run(queryDb(db).k.updateTable("main.item_sessions").set({ gated_call_id: null }).where("id", "=", s.id));
  if (task) await queryDb(db).run(queryDb(db).k.updateTable("main.tasks").set({ session_id: s.id }).where("id", "=", task.id));
  return s;
}

test("a session from before the gate is not resumed by a later task of another kind, and one the gate started is", () => withDb(async (db) => {
  const old = await oldSession(db, null);
  const { deps, turns, seeded, released } = stubs([]);
  const kind = { ...fixKind, kind: "ci-fix" as const, beforeRun: undefined, prompt: () => "Make the check pass." };
  const runOne = async () => { const task = await addTask(db, "ci-fix", {}); const end = await runTask(db, await running(db, task), await runOf(db, task), kind, deps); await queryDb(db).run(queryDb(db).k.deleteFrom("main.tasks").where("id", "=", task.id)); return end; };
  assert.equal((await runOne()).end, "outcome");
  assert.ok(!turns[0]!.resume && !seeded.includes(old.id) && released.includes("w-old"), "a new conversation in a new tree");
  await runOne();
  assert.equal(turns[1]!.resume, "11", "the new session is the item's from here");
  // A version without the gate adds a turn to it.
  await queryDb(db).run(queryDb(db).k.updateTable("main.item_sessions").set({ last_call_id: "77" }).where("state", "=", "live"));
  await runOne();
  assert.ok(!turns[2]!.resume);
}));

test("a run under way from before the gate starts over; one the gate began keeps its finished call while an author's access cannot be read", () => withDb(async (db) => {
  const task = await addTask(db, "fix", { parts: [1] });
  await insertListedOutside(db, task.id, item, listing(["mira"]), at(1));
  const old = await oldSession(db, task);
  const { deps, turns, released } = stubs([BOUNDS]);
  const end = await runTask(db, await running(db, task), await runOf(db, task, { callId: "5", workspaceId: "w-old" }), fixKind, deps);
  assert.deepEqual([end.end, turns.length, released], ["infra", 0, ["w-old"]]);
  assert.equal((await sessionsOf(db, item)).find((s) => s.id === old.id)!.state, "ended");

  const next = await runOf(db, task);
  assert.equal((await runTask(db, await running(db, task), next, fixKind, deps)).end, "outcome");
  assert.ok(turns[0]!.adopt === undefined && !turns[0]!.resume);
  // Woken again with its call answered, while nothing can read mira's permission.
  await queryDb(db).run(queryDb(db).k.deleteFrom("main.repo_permissions"));
  assert.equal((await runTask(db, await running(db, task), (await loadRun(db, next.id))!, fixKind, deps)).end, "outcome");
  assert.equal(turns[1]!.adopt, "11", "the call's reply is taken");
  // Only a definite no takes the finding out, and then nothing of the session is gone on with.
  await savePermissions(db, [{ login: "mira", repo: item.repo, permission: "read", checkedAt: new Date().toISOString() }]);
  assert.equal((await runTask(db, await running(db, task), (await loadRun(db, next.id))!, fixKind, deps)).end, "infra");
  assert.equal(turns.length, 2);
}));

test("a retry after an infra end keeps the finding while its author's access cannot be read, and a definite no starts over once", () => withDb(async (db) => {
  const task = await addTask(db, "fix", { parts: [], outsideOnly: true });
  await insertListedOutside(db, task.id, item, listing(["mira"]), at(1));
  const { deps, turns } = stubs([]);
  // Each run has a row of its own, and the reducer clears the task's session after an infra end.
  const retry = async (d: SessionDeps = deps) => {
    await queryDb(db).run(queryDb(db).k.updateTable("main.tasks").set({ session_id: null }).where("id", "=", task.id));
    return await runTask(db, await running(db, task), await runOf(db, task), fixKind, d);
  };
  assert.equal((await retry({ ...deps, gate: async () => { throw new InfraError("github", "the push failed"); } })).end, "infra");
  await queryDb(db).run(queryDb(db).k.deleteFrom("main.repo_permissions"));
  const kept = await retry();
  assert.equal(kept.end === "outcome" && kept.outcome, "pushed");
  assert.ok(turns.at(-1)!.prompt.includes("Claim L0"));

  await savePermissions(db, [{ login: "mira", repo: item.repo, permission: "read", checkedAt: new Date().toISOString() }]);
  const asked = turns.length;
  const ended = await retry();
  assert.equal(ended.end === "outcome" && ended.outcome, "nothing-to-do", "nothing is left to list");
  await moveTask(db, task.id, ["queued", "running"], { state: "done", at: at(2), outcome: "nothing-to-do", result: null });
  const own = await addTask(db, "fix", { parts: [1] });
  await insertListedOutside(db, own.id, item, listing(["mira"]), at(1));
  await runOf(db, own, { callId: "5", workspaceId: "w-old" });
  const { deps: with1, turns: turns1 } = stubs([BOUNDS]);
  const next = async () => (await runTask(db, await running(db, own), await runOf(db, own), fixKind, with1)).end;
  assert.deepEqual([await next(), turns1.length, await next(), turns1.length, turns.length], ["infra", 0, "outcome", 1, asked]);
  assert.ok(!turns1[0]!.prompt.includes("Claim L0"));
}));

test("an author whose access stays unreadable neither fails the task nor holds the merge", () => withDb(async (db) => {
  const [finding] = listing(["ghost"]);
  await saveOutsideRead(db, item, HEAD, [finding!], at(1));
  const { deps, turns } = stubs([BOUNDS]);
  const own = await addTask(db, "fix", { parts: [1] });
  await insertListedOutside(db, own.id, item, [finding!], at(1));
  assert.equal((await runTask(db, await running(db, own), await runOf(db, own), fixKind, deps)).end, "outcome", "AutoCraft's own part is made");
  assert.ok(!turns[0]!.prompt.includes("Claim L0"));
  assert.deepEqual((await loadOutsideReads(db, [item])).get("app#7")!.open, [], "and the finding starts no fix-up");
}));

/** The item's inputs as inputDeps reads them live, with GitHub answering `repository`. */
async function readItem(db: Db, kind: "pr" | "issue", repository: Record<string, unknown>) {
  await queryDb(db).run(queryDb(db).k.insertInto("main.items").values({ repo: item.repo, number: item.number, kind, state: "OPEN", author: "lee", title: "t", body: "" }));
  const dir = mkdtempSync(join(SCRATCH, "gh-"));
  writeFileSync(join(dir, "reply.json"), JSON.stringify({ data: { repository } }));
  writeFileSync(join(dir, "gh"), `#!/bin/sh\ncat '${join(dir, "reply.json")}'\n`, { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${dir}:${path}`;
  try {
    return await inputDeps.item(db, item, { settled: () => false });
  } finally {
    process.env.PATH = path;
  }
}

test("a pull request's live read gates its outside findings and marks as a maintainer's only a writer's own words", () => withDb(async (db) => {
  const nodes = [thread("sam", person("sam"), [person("mira")]), thread("mira", person("mira"), [person("sam")])];
  const read = await readItem(db, "pr", { pullRequest: { headRefOid: HEAD, comments: { nodes: [] }, reviews: { nodes: [] }, reviewThreads: { nodes } } });
  assert.deepEqual([read.outside?.map((f) => f.text), read.open?.map((f) => f.id)], [["    Claim mira"], ["mira"]]);
  assert.deepEqual(read.comments.map((e) => [e.author, e.maintainer, e.replies!.map((r) => [r.author, r.maintainer])]), [["sam", undefined, [["mira", true]]], ["mira", true, [["sam", undefined]]]]);
}));

test("an app's comment on an issue reaches no prompt", () => withDb(async (db) => {
  const said = (author: By) => ({ author, createdAt: at(0), body: `Comment by ${author.login}` });
  const read = await readItem(db, "issue", { issue: { comments: { nodes: [said(app("echo-app")), said(person("sam"))] } } });
  assert.deepEqual(read.comments.map((e) => e.author), ["sam"]);
}));

test("words a session that changes code may not hear take no room from a writer's", () => withDb(async (db) => {
  const { deps, turns } = stubs([BOUNDS]);
  const flood = Array.from({ length: 20 }, (_, i) => ({ author: "sam", at: at(i + 1), body: "y".repeat(2000), kind: "review" as const }));
  deps.inputs!.item = async () => ({ title: "t", body: "", comments: [{ author: "mira", at: at(0), body: `Keep the old flag${".".repeat(1900)}`, kind: "review" }, ...flood] });
  const task = await addTask(db, "fix", { parts: [1] });
  await runTask(db, await running(db, task), await runOf(db, task), fixKind, deps);
  assert.ok(turns[0]!.prompt.includes("Keep the old flag") && !turns[0]!.prompt.includes("yyy"));
}));
