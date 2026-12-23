// AutoCraft resolves its own review threads once a fix-check found their parts made (effect `resolve-threads`): the reducer ties each
// inline comment to its part and queues the parts the check confirmed, and the writer finds their threads by the stored review id,
// leaves other accounts' threads and the ones a person replied in, and resolves none twice for one fix.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadOwners } from "../src/owners.ts";
import { ensureItemRow, loadItemRow, writeItemRow } from "../src/data/item/index.ts";
import { insertEffects, settleEffect } from "../src/data/effects/index.ts";
import { writeSetting } from "../src/data/control/index.ts";
import type { ItemRow, Part } from "../src/item/contract.ts";
import { applyIntent } from "../src/item/reduce.ts";
import type { Effect, EffectRow } from "../src/effects/contract.ts";
import { runOutbox } from "../src/effects/outbox.ts";
import { coreWriters } from "../src/effects/writers.ts";
import type { ResolveResult } from "../src/effects/resolve-threads.ts";
import type { Querier } from "../src/mirror.ts";
import type { Finding, RunEnd, Task } from "../src/task/contract.ts";
import { validating } from "./gql.ts";
import { testDatabase } from "./test-db.ts";

const item = { repo: "demo", number: 7 };
const AT = "2026-12-22T09:00:00.000Z";
const REVIEWED = "1".repeat(40), FIXED = "2".repeat(40);
const MIRA = { login: "mira", at: "2026-12-21T09:00:00.000Z", via: "github" as const };
const REVIEW_ID = 501;

const rowWith = (parts: Part[]): ItemRow => ({
  item, kind: "pr", state: "working", goal: "merge", fullReview: false, started: MIRA, approved: MIRA,
  acceptedHead: FIXED, seenHead: null, weight: 5, parts, authorAsk: null, requests: [], mergeQueued: null, mergeStarted: null,
  mergeRefused: null, triesSince: null, wait: null, parked: null, prNumber: null, redMain: null, ignored: [], carry: null, afterReview: null, version: 1, updatedAt: AT,
});
const review = (scope: Task["scope"], o: Partial<Task> = {}): Task => ({
  id: 40, item, kind: "review", scope, pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: FIXED, state: "running", outcome: null,
  result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: null, createdAt: AT, endedAt: null, ...o,
});
const part = (n: number, o: Partial<Part> = {}): Part => ({ n, title: `Part ${n}`, source: "review", blocking: true, file: "src/table.rs", line: n * 10, state: "fixed", fixedAt: FIXED, ...o });
const ended = (row: ItemRow, task: Task, end: RunEnd) => applyIntent(row, { item, at: AT, kind: "run-ended", taskId: task.id, runId: 1 }, { facts: null, task, end });
const resolves = (effects: readonly Effect[]) => effects.filter((e): e is Extract<Effect, { kind: "resolve-threads" }> => e.kind === "resolve-threads");

test("a posted finding names its part, and a fix-check resolves the threads of the parts it found made only", () => {
  // The review restates part 1 and adds one: the comments, in another order than the findings, name the item's parts.
  const findings: Finding[] = [
    { n: 4, title: "Part 1", detail: "", blocking: true, file: "src/table.rs", line: 10 },
    { n: 5, title: "Off by one", detail: "", blocking: true, file: "src/row.rs", line: 3 },
  ];
  const prReview = { head: FIXED, body: "The review.", comments: [{ path: "src/row.rs", line: 3, body: "b", finding: 1 }, { path: "src/table.rs", line: 10, body: "a", finding: 0 }] };
  const posted = ended(rowWith([part(1, { state: "listed", fixedAt: undefined })]), review("pre-merge"), { end: "outcome", outcome: "replied", result: { summary: "s", findings, reply: "The review.", prReview } });
  const comment = posted.effects.find((e) => e.kind === "comment");
  assert.deepEqual(comment?.kind === "comment" && comment.review?.comments.map((c) => c.part), [5, 1]);
  assert.equal(resolves(posted.effects).length, 0, "a review other than the fix-check confirms no fix");

  // Part 2 is not made, part 3 a follow-up, part 4 dropped; the check read every changed file.
  const row = rowWith([part(1), part(2), part(3, { state: "listed" }), part(4, { state: "dropped" }), part(5)]);
  const check = review("fix-check", { trigger: { fixTask: 39, parts: [1, 2, 3, 4, 5] } });
  const out = ended(row, check, { end: "outcome", outcome: "replied", result: { summary: "s", findings: [{ title: "Still wrong", detail: "", blocking: true, part: 2 }] } });
  assert.deepEqual(resolves(out.effects).map((e) => [e.head, e.parts]), [[FIXED, [{ n: 1, fixedAt: FIXED }, { n: 5, fixedAt: FIXED }]]]);

  // The finding is on src/a.ts, the fix also changed src/b.ts and the check did not read it: no thread is resolved, though a.ts was read.
  const split = rowWith([part(1, { file: "src/a.ts" })]);
  const unread = ended(split, review("fix-check", { trigger: { fixTask: 39, parts: [1] } }), { end: "outcome", outcome: "replied", result: { summary: "s", uncovered: ["src/b.ts"] } });
  assert.equal(resolves(unread.effects).length, 0, "a changed file the check did not read keeps every thread open");
});

type Reply = { login: string; bot?: true };
/** GitHub's side: threads by id, with the review and line they were posted on, and what resolves them. */
function github() {
  const threads = new Map<string, { review: number; comment: number; line: number; author: string; replies: Reply[]; resolved: boolean }>();
  const gh = { threads, resolved: [] as string[], head: FIXED, fail: false, lose: false, q: null as unknown as Querier };
  const author = (r: Reply) => ({ login: r.login, __typename: r.bot ? "Bot" : "User" });
  gh.q = validating({
    async query(text: string, vars: Record<string, unknown>) {
      const id = String(vars.id);
      if (text.includes("resolveReviewThread")) {
        if (gh.fail) throw new Error("Resource not accessible by integration");
        threads.get(id)!.resolved = true;
        gh.resolved.push(id);
        // The request is made and its answer is lost.
        if (gh.lose) throw new Error("socket hang up");
        return { resolveReviewThread: { thread: { id, isResolved: true } } };
      }
      if (text.includes("node(id")) {
        const t = threads.get(id);
        return { node: t ? { isResolved: t.resolved, pullRequest: { number: 7, state: "OPEN", headRefOid: gh.head, repository: { nameWithOwner: "acme/demo" } }, comments: { totalCount: 1 + t.replies.length, nodes: [{ login: t.author, bot: true as const }, ...t.replies].map((r) => ({ author: author(r) })) } } : null };
      }
      return { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [...threads].map(([tid, t]) => ({ id: tid, path: "src/table.rs", originalLine: t.line, comments: { nodes: [{ databaseId: t.comment, pullRequestReview: { databaseId: t.review } }] } })) } } } };
    },
  } as unknown as Querier);
  return gh;
}

/** An item whose review posted a comment per part, with the parts fixed at FIXED. */
async function world(parts: number[]) {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  await db.prepare("INSERT INTO repos (name, owner, default_branch) VALUES ('demo', 'acme', 'main')").run();
  // After the row: opening a Postgres database reads the owners from its table.
  loadOwners(() => ({ rows: [{ name: "demo", owner: "acme" }], home: "acme" }));
  await db.prepare("INSERT INTO tracked_repos (name, added_by, added_at, pipeline) VALUES ('demo', 'op', ?, 1)").run(AT);
  await writeSetting(db, "core_v2", "1");
  await writeSetting(db, "app_slugs", JSON.stringify(["autocraft-app"]));
  await ensureItemRow(db, item, "pr", AT);
  const row0 = (await loadItemRow(db, item))!;
  await writeItemRow(db, { ...row0, state: "working", goal: "merge", started: MIRA, approved: MIRA, parts: parts.map((n) => part(n)) }, row0.version);
  const [posted] = await insertEffects(db, [{ item, as: null, key: "task-reply:demo#7:30", kind: "comment", body: "r", review: { head: REVIEWED, body: "r", comments: parts.map((n) => ({ path: "src/table.rs", line: n * 10, body: "f", part: n })) } }], AT);
  await settleEffect(db, posted!, { state: "done", tries: 0, doneAt: AT, result: { url: `https://github.com/acme/demo/pull/7#pullrequestreview-${REVIEW_ID}`, review: true, inline: parts.length } });
  const gh = github();
  for (const n of parts) gh.threads.set(`T${n}`, { review: REVIEW_ID, comment: 900 + n, line: n * 10, author: "autocraft-app", replies: [], resolved: false });
  const effect = (key: string): Extract<Effect, { kind: "resolve-threads" }> => ({ item, as: null, key, kind: "resolve-threads", head: FIXED, parts: parts.map((n) => ({ n, fixedAt: FIXED })) });
  const writer = coreWriters({ querier: () => gh.q })["resolve-threads"]!;
  const rowOf = (e: Effect): EffectRow => ({ id: 77, effect: e, state: "pending", tries: 0, nextAt: AT, createdAt: AT, doneAt: null, error: null, result: null });
  return { t, db, gh, effect, writer, send: async (key: string) => { const e = effect(key); return await writer(db, e, rowOf(e)) as ResolveResult; } };
}

test("only AutoCraft's own threads with no reply by a person are resolved, and a reopened one stays open for the same fix", async () => {
  const w = await world([1, 2, 3, 4]);
  try {
    const { gh, db } = w;
    // Another reviewer's thread on part 1's line, a person's reply on part 2, a bot's on part 3; part 4's thread was deleted.
    gh.threads.set("OTHER", { review: 777, comment: 950, line: 10, author: "coderabbitai", replies: [], resolved: false });
    gh.threads.get("T2")!.replies.push({ login: "dana" });
    gh.threads.get("T3")!.replies.push({ login: "coderabbitai", bot: true });
    gh.threads.delete("T4");
    const out = await w.send("first");
    assert.deepEqual(gh.resolved, ["T1", "T3"]);
    assert.deepEqual(out.left?.map((l) => l.part), [2]);
    const audit = await db.prepare("SELECT target, details FROM audit WHERE action = 'core-resolve-thread'").all() as { target: string; details: string }[];
    assert.deepEqual(audit.map((a) => [a.target, JSON.parse(a.details).thread]).sort(), [["demo#7", "T1"], ["demo#7", "T3"]]);

    // The send is on record; a person reopens T1, and a later confirmation of the same fix leaves it.
    const [id] = await insertEffects(db, [w.effect("first")], AT);
    await settleEffect(db, id!, { state: "done", tries: 0, doneAt: AT, result: out });
    gh.threads.get("T1")!.resolved = false;
    await w.send("second");
    assert.deepEqual(gh.resolved, ["T1", "T3"]);
  } finally {
    await w.t.close();
  }
});

test("a reply by a person whose login is the app's bare slug keeps the thread open, and the app's own bot reply does not", async () => {
  const w = await world([1, 2]);
  try {
    // GitHub gives a bot's login without `[bot]`, which a User may have as their name: only the type tells them apart.
    w.gh.threads.get("T1")!.replies.push({ login: "autocraft-app" });
    w.gh.threads.get("T2")!.replies.push({ login: "autocraft-app", bot: true });
    const out = await w.send("first");
    assert.deepEqual(w.gh.resolved, ["T2"]);
    assert.deepEqual(out.left?.map((l) => l.part), [1]);
  } finally {
    await w.t.close();
  }
});

test("a head that moved resolves nothing", async () => {
  const w = await world([1]);
  try {
    w.gh.head = "9".repeat(40);
    assert.equal((await w.send("moved")).moved, w.gh.head);
    assert.deepEqual(w.gh.resolved, []);
  } finally {
    await w.t.close();
  }
});

test("a resolve GitHub refuses waits for its retry and leaves the item and its other effects alone", async () => {
  const w = await world([1]);
  try {
    const { db, gh } = w;
    gh.fail = true;
    const before = await loadItemRow(db, item);
    const [id, next] = await insertEffects(db, [w.effect("refused"), { item, as: null, key: "wake", kind: "delete-branch", branch: "autocraft/x" }], AT);
    const sent: string[] = [];
    await runOutbox(db, AT, { send: async (d, row) => {
      sent.push(row.effect.kind);
      if (row.effect.kind !== "resolve-threads") return { ok: true, result: null };
      try { return { ok: true, result: await w.writer(d, row.effect, row) }; } catch (e) { return { ok: false, error: String(e), retry: true }; }
    } });
    assert.deepEqual(sent, ["resolve-threads", "delete-branch"]);
    const states = new Map((await db.prepare("SELECT id, state FROM effects WHERE id IN (?, ?)").all(id!, next!) as { id: number; state: string }[]).map((r) => [Number(r.id), r.state]));
    assert.deepEqual([states.get(id!), states.get(next!)], ["pending", "done"]);
    assert.deepEqual(await loadItemRow(db, item), before);
  } finally {
    await w.t.close();
  }
});

test("a finding a review states twice names one part for both of its comments", () => {
  const dup = { title: "Off by one", detail: "", blocking: true, file: "src/row.rs", line: 3 };
  const prReview = { head: FIXED, body: "The review.", comments: [{ path: "src/row.rs", line: 3, body: "a", finding: 0 }, { path: "src/row.rs", line: 3, body: "b", finding: 1 }] };
  const posted = ended(rowWith([]), review("pre-merge"), { end: "outcome", outcome: "replied", result: { summary: "s", findings: [{ ...dup, n: 1 }, { ...dup, n: 2 }], reply: "The review.", prReview } });
  const comment = posted.effects.find((e) => e.kind === "comment");
  assert.deepEqual(comment?.kind === "comment" && comment.review?.comments.map((c) => c.part), [1, 1]);
});

test("a thread found resolved by another account stays open for the fix when a later thread's failure sends the effect again", async () => {
  const w = await world([1, 2]);
  try {
    const { gh } = w;
    gh.threads.get("T1")!.resolved = true;
    gh.fail = true;
    await assert.rejects(w.send("first"), /Resource not accessible/);
    // A person reopens T1 before the retry: it is not resolved for this fix, and T2 is.
    gh.threads.get("T1")!.resolved = false;
    gh.fail = false;
    await w.send("first");
    assert.deepEqual(gh.resolved, ["T2"]);
  } finally {
    await w.t.close();
  }
});

test("a review post still waiting for its retry holds the resolution until it settles", async () => {
  const w = await world([1]);
  try {
    await insertEffects(w.db, [{ item, as: null, key: "task-reply:demo#7:31", kind: "comment", body: "r", review: { head: REVIEWED, body: "r", comments: [{ path: "src/table.rs", line: 10, body: "f", part: 1 }] } }], AT);
    await assert.rejects(w.send("early"), /has not settled/);
    assert.deepEqual(w.gh.resolved, []);
  } finally {
    await w.t.close();
  }
});

test("a resolve whose answer was lost is not sent again for the fix, so a thread a person reopened stays open", async () => {
  const w = await world([1]);
  try {
    const { gh } = w;
    gh.lose = true;
    await assert.rejects(w.send("lost"), /socket hang up/);
    gh.lose = false;
    gh.threads.get("T1")!.resolved = false;
    await w.send("lost");
    assert.deepEqual(gh.resolved, ["T1"]);
    assert.equal(gh.threads.get("T1")!.resolved, false);
  } finally {
    await w.t.close();
  }
});

test("a resolve GitHub refused for the app's rights is sent again once it may", async () => {
  const w = await world([1]);
  try {
    const { gh } = w;
    gh.fail = true;
    await assert.rejects(w.send("denied"), /not accessible/);
    gh.fail = false;
    await w.send("denied");
    assert.deepEqual(gh.resolved, ["T1"]);
  } finally {
    await w.t.close();
  }
});

test("a later effect for the same fix leaves a thread a person reopened, though the earlier effect's result is not on record", async () => {
  const w = await world([1]);
  try {
    await w.send("first");
    w.gh.threads.get("T1")!.resolved = false;
    await w.send("second");
    assert.deepEqual(w.gh.resolved, ["T1"]);
  } finally {
    await w.t.close();
  }
});

test("a review post still waiting holds back only the parts it is about", async () => {
  const w = await world([1, 2]);
  try {
    await insertEffects(w.db, [{ item, as: null, key: "task-reply:demo#7:31", kind: "comment", body: "r", review: { head: REVIEWED, body: "r", comments: [{ path: "src/table.rs", line: 20, body: "f", part: 2 }] } }], AT);
    await assert.rejects(w.send("partly"), /part 2 has not settled yet/);
    assert.deepEqual(w.gh.resolved, ["T1"], "part 1's thread is resolved at once");
  } finally {
    await w.t.close();
  }
});

test("a part a same-head review plans again while its threads are read keeps its thread open", async () => {
  const w = await world([1, 2]);
  try {
    // The live read of part 1's thread is when the review lands: the commit is the same, but the part is planned again.
    const read = w.gh.q;
    w.gh.q = { query: async (text: string, vars: Record<string, unknown>) => {
      const out = await read.query(text, vars);
      if (text.includes("node(id") && vars.id === "T1") {
        const row = (await loadItemRow(w.db, item))!;
        await writeItemRow(w.db, { ...row, parts: row.parts.map((p) => (p.n === 1 ? { ...p, state: "planned" as const, fixedAt: undefined } : p)) }, row.version);
      }
      return out;
    } } as unknown as Querier;
    const out = await w.send("first");
    assert.deepEqual(w.gh.resolved, ["T2"]);
    assert.deepEqual(out.left?.map((l) => l.part), [1]);
  } finally {
    await w.t.close();
  }
});
