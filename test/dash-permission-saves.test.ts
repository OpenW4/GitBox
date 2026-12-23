// A request's permission checks: parallel checks save their rows together, a failed save does not read as no access, and
// every failed check is logged once with its reason.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { mock, test } from "node:test";
import { sha256hex, TokenBox } from "../src/dash/server/crypto.ts";
import { FakeProvider, type Permission } from "../src/dash/server/provider.ts";
import { type CachedPermissions, createSession, makeUser, type Session } from "../src/dash/server/sessions.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb, type Db } from "./helpers/raw-db.ts";

mkdirSync(SCRATCH, { recursive: true });

const REPOS = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel"];

// Answers from a fixed table, each after its own delay, so the reads of one request finish at different times.
class SlowProvider extends FakeProvider {
  calls: string[] = [];
  answers: Record<string, Permission>;
  constructor(answers: Record<string, Permission>) {
    super(null);
    this.answers = answers;
  }
  override async permission(_access: string, repo: string): Promise<Permission | "unauthorized"> {
    this.calls.push(repo);
    await new Promise((r) => setTimeout(r, 5 + 7 * (this.calls.length % 4)));
    return this.answers[repo] ?? "none";
  }
}

async function setup(name: string, answers: Record<string, Permission>) {
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, `${name}-`)), "t.db"));
  const box = new TokenBox("test-session-key-test-session-key-0");
  const provider = new SlowProvider(answers);
  const id = await createSession(db, box, "example-user", { access: "tok", expiresAt: null, refresh: null, refreshExpiresAt: null }, undefined);
  const session: Session = { rowid: 0, idHash: sha256hex(id), login: "example-user", role: "maintainer", csrf: "", tokenEnc: null };
  return { db, box, provider, session, user: (cached?: CachedPermissions) => makeUser(db, box, provider, session, true, false, cached) };
}

const countInserts = (db: Db): { inserts: number; stop: () => void } => {
  const c = { inserts: 0, stop: () => {} };
  c.stop = db.observe((e) => { if (e.kind === "query" && /insert\s+into\s+\S*repo_permissions/i.test(e.sql)) c.inserts++; });
  return c;
};

test("parallel checks of a request, and of a concurrent request of the same session, make one GitHub read per repo and one save", async () => {
  const { db, provider, user } = await setup("perm-batch", Object.fromEntries(REPOS.map((r) => [r, "write"])));
  const c = countInserts(db);
  try {
    const [a, b] = [user(), user()];
    const [writes, again] = await Promise.all([Promise.all(REPOS.map((r) => a.canWrite(r))), Promise.all(REPOS.map((r) => b.canWrite(r)))]);
    assert.ok(writes.every(Boolean) && again.every(Boolean));
    assert.equal(c.inserts, 1);
    assert.equal(provider.calls.length, REPOS.length);
  } finally { c.stop(); }
  const rows = await db.all(db.k.selectFrom("repo_permissions").select("repo").where("login", "=", "example-user"));
  assert.deepEqual(rows.map((r) => r.repo).sort(), [...REPOS].sort());
});

test("a write GitHub just confirmed stays a write when saving it fails, and the failed save is logged once", async () => {
  const { db, user } = await setup("perm-save-fails", { alpha: "write", bravo: "read" });
  // A trigger that refuses every save, in the dialect the suite runs on.
  await db.script(db.dialect === "postgres"
    ? "CREATE FUNCTION no_perm_saves() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RAISE EXCEPTION 'disk full'; END$$; CREATE TRIGGER no_perm_saves BEFORE INSERT ON repo_permissions EXECUTE FUNCTION no_perm_saves()"
    : "CREATE TRIGGER no_perm_saves BEFORE INSERT ON repo_permissions BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  const logged = mock.method(console, "error", () => {});
  try {
    const u = user();
    const [alpha, bravo] = await Promise.all([u.canWrite("alpha"), u.canRead("bravo")]);
    assert.equal(alpha, true);
    assert.equal(bravo, true);
    assert.equal(await u.permissionError?.("alpha"), null);
    const lines = logged.mock.calls.map((call) => String(call.arguments[0]));
    assert.equal(lines.filter((l) => l.includes("permission save")).length, 1, lines.join("\n"));
  } finally { logged.mock.restore(); }
});

test("a check of an ended session fails with its reason, logged once across concurrent requests", async () => {
  const { db, session, user } = await setup("perm-ended", { alpha: "write" });
  await db.run(db.k.deleteFrom("sessions").where("id_hash", "=", session.idHash));
  const logged = mock.method(console, "error", () => {});
  try {
    // Given no cached rows, both requests start their checks in the same turn, whatever the database's speed: the second then
    // finds the first's read in flight, instead of starting its own after the first has already failed.
    const [a, b] = [user(new Map()), user(new Map())];
    assert.deepEqual(await Promise.all([a.canRead("alpha"), b.canRead("alpha")]), [false, false]);
    for (const u of [a, b]) assert.match((await u.permissionError?.("alpha")) ?? "", /session has ended/);
    const lines = logged.mock.calls.map((call) => String(call.arguments[0]));
    assert.equal(lines.filter((l) => /alpha: .*session has ended/.test(l)).length, 1, lines.join("\n"));
  } finally { logged.mock.restore(); }
});
