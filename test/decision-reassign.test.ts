// Reassigning an open decision on a real database (src/item/reassign.ts): the decision moves to the new assignee's Home and decisions
// count and leaves the old assignee's, the move is audited, and only the assignee, an operator or a maintainer who may write may move
// it, to someone who may answer. The MCP tool reaches the same handler.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { addLogin } from "../src/access.ts";
import { listAudit } from "../src/data/control/index.ts";
import { answerQuestion, insertQuestion, loadQuestion, moveOpenQuestion, openDecisions, openQuestionsFor, unreadNotes } from "../src/data/item/index.ts";
import { queryDb } from "../src/db/query-db.ts";
import { handleMcp, type McpEnv } from "../src/dash/mcp/index.ts";
import { reassignCandidates, reassignDecision, type Reassigner } from "../src/item/reassign.ts";
import { T0, world, type World } from "./world-db.ts";

let current: World | null = null;
afterEach(() => current?.close());

const ITEM = { repo: "app", number: 1 };
const AT = new Date(Date.parse(T0) + 60 * 60_000).toISOString();
const LATER = new Date(Date.parse(T0) + 2 * 60 * 60_000).toISOString();

/** Who acts: a login of a role, and whether it may write to the repository. */
const who = (login: string, role: string, write = true): Reassigner => ({ login, role, canWrite: async () => write });

/** Dashboard users with their roles, and the repository permissions that settle who may write to `app`. */
async function people(w: World): Promise<void> {
  // The world's own operator (`op`) is already on the access list.
  const roles: [string, "operator" | "maintainer" | "viewer"][] = [["ann", "maintainer"], ["lee", "maintainer"], ["mia", "maintainer"], ["kim", "maintainer"], ["ren", "viewer"], ["pat", "viewer"]];
  for (const [login, role] of roles) await addLogin(w.db, "root", login, role, null);
  const perms: Record<string, string> = { op: "admin", ann: "write", lee: "write", mia: "maintain", kim: "read", ren: "write", pat: "write" };
  const q = queryDb(w.db);
  for (const [login, permission] of Object.entries(perms)) {
    await q.run(q.k.insertInto("main.repo_permissions").values({ login, repo: "app", permission, checked_at: AT })
      .onConflict((oc) => oc.columns(["login", "repo"]).doUpdateSet({ permission })));
  }
}

/** One open decision on app#1 that is shown to `inbox`. */
async function openDecision(w: World, inbox: string[]): Promise<number> {
  const q = await w.db.write(() => insertQuestion(w.db, {
    item: ITEM, kind: "cannot", text: "CI never started", recommendation: [], options: [], cause: { kind: "cannot", head: "h1", rule: "ci-silent" },
    taskId: null, askedAt: AT, inbox,
  }));
  return q.id;
}

test("a decision moves to its new assignee: their count and Home take it, the old assignee's drop, and the move is audited", async () => {
  const w = (current = await (await world()).repo());
  await people(w);
  const id = await openDecision(w, ["ann"]);

  const before = await openDecisions(w.db);
  assert.equal(before.logins.find((l) => l.login === "ann")?.count, 1);
  assert.equal(before.logins.find((l) => l.login === "lee"), undefined);

  // Refused, each for its own reason, and nothing moves.
  const refused = async (by: Reassigner, to: string) => (await reassignDecision(w.db, { item: ITEM, questionId: id, to, by, at: LATER })).ok;
  assert.equal(await refused(who("ren", "viewer"), "lee"), false, "a viewer who is not the assignee may not move it");
  assert.equal(await refused(who("kim", "maintainer", false), "lee"), false, "without write access the decision stays");
  assert.equal(await refused(who("ann", "maintainer"), "pat"), false, "a viewer cannot be the new assignee");
  assert.equal(await refused(who("ann", "maintainer"), "kim"), false, "someone who cannot write cannot answer, so cannot be the new assignee");
  assert.equal(await refused(who("ann", "maintainer"), "ann"), false, "already with the assignee");
  assert.equal((await loadQuestion(w.db, id))?.inbox.join(","), "ann", "refusals change nothing");

  // The assignee moves it; the login is spelled as the access list has it.
  const moved = await reassignDecision(w.db, { item: ITEM, questionId: id, to: "LEE", by: who("ann", "maintainer"), at: LATER });
  assert.ok(moved.ok, moved.line);
  assert.equal(moved.ok && moved.to, "lee");
  assert.deepEqual((await loadQuestion(w.db, id))?.inbox, ["lee"]);

  const after = await openDecisions(w.db);
  assert.equal(after.logins.find((l) => l.login === "ann"), undefined, "the old assignee's decisions count drops");
  assert.equal(after.logins.find((l) => l.login === "lee")?.count, 1, "the new assignee's count takes it");
  assert.deepEqual((await openQuestionsFor(w.db, "ann")).map((x) => x.id), [], "it leaves the old assignee's Home");
  assert.deepEqual((await openQuestionsFor(w.db, "lee")).map((x) => x.id), [id], "it is on the new assignee's Home");
  const notes = await unreadNotes(w.db, "lee");
  assert.deepEqual(notes.map((n) => [n.from, n.item.number]), [["ann", 1]], "the new assignee gets a note from the one who moved it");

  const [row] = await listAudit(w.db, { actions: ["decision-reassign"] });
  assert.equal(row?.login, "ann");
  assert.equal(row?.target, "app#1");
  assert.deepEqual(row?.details, { item: "app#1", question: id, from: ["ann"], to: "lee" }, "who, from, to and the item");

  // Once answered, it cannot move.
  await answerQuestion(w.db, id, { login: "lee", at: LATER, via: "dashboard" }, "yes", []);
  const stale = await reassignDecision(w.db, { item: ITEM, questionId: id, to: "mia", by: who("lee", "maintainer"), at: LATER });
  assert.deepEqual([stale.ok, stale.ok ? "" : stale.code], [false, "not-open"]);
});

test("an operator who is not the assignee may move it, and a move built on a stale inbox is refused", async () => {
  const w = (current = await (await world()).repo());
  await people(w);
  const id = await openDecision(w, ["ann"]);

  const moved = await reassignDecision(w.db, { item: ITEM, questionId: id, to: "mia", by: who("op", "operator"), at: LATER });
  assert.ok(moved.ok, moved.line);
  assert.deepEqual((await loadQuestion(w.db, id))?.inbox, ["mia"]);

  // The compare-and-set: the inbox is no longer the ann the mover read.
  assert.equal(await w.db.write(() => moveOpenQuestion(w.db, id, ["ann"], ["lee"])), false, "a move from a stale inbox writes nothing");
  assert.deepEqual((await loadQuestion(w.db, id))?.inbox, ["mia"]);
});

test("the candidates are the people who may answer the repository, and a decision of another item is not found", async () => {
  const w = (current = await (await world()).repo());
  await people(w);
  const id = await openDecision(w, ["ann"]);

  const candidates = await reassignCandidates(w.db, "app");
  for (const login of ["op", "ann", "lee", "mia"]) assert.ok(candidates.includes(login), `${login} may answer, so is a candidate`);
  for (const login of ["ren", "pat", "kim"]) assert.ok(!candidates.includes(login), `${login} may not answer, so is not`);

  const elsewhere = await reassignDecision(w.db, { item: { repo: "app", number: 2 }, questionId: id, to: "lee", by: who("ann", "maintainer"), at: LATER });
  assert.deepEqual([elsewhere.ok, elsewhere.ok ? "" : elsewhere.code], [false, "not-found"]);
});

test("the MCP tool moves the item's open decision through the same handler and says what it did", async () => {
  const w = (current = await (await world()).repo());
  await people(w);
  await openDecision(w, ["ann"]);
  const env: McpEnv = {
    db: w.db, baseUrl: null, credential: "runner", canAnswer: true, expensive: () => 0, commandItems: () => 0,
    user: async () => ({ login: "ann", role: "maintainer", canWrite: async () => true, canRead: async () => true }) as never,
  };
  const call = async (args: object) => {
    const r = await handleMcp(env, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "reassign_decision", arguments: args } }) as { result: { isError?: boolean; content: { text: string }[] } };
    return { isError: r.result.isError === true, text: r.result.content[0]!.text };
  };

  const moved = await call({ item: "app#1", to: "mia" });
  assert.equal(moved.isError, false, moved.text);
  assert.match(moved.text, /now with mia/);
  assert.deepEqual((await openQuestionsFor(w.db, "mia")).length, 1);

  const again = await call({ item: "app#1", to: "mia" });
  assert.equal(again.isError, true, "the second move finds the decision already with mia");
  assert.match(again.text, /already with mia/);
});
