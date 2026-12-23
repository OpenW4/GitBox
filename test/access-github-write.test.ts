// Dashboard access by GitHub write access: a writer on a tracked repo signs in as a maintainer, an operator's removal keeps the
// login (and its GitHub account under a new login) out, the grant ends with the write access or after GitHub stops confirming it,
// and such a maintainer sees security data and quiet pull requests only on the repos it may write.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { addLogin, getAccess, removeLogin, setWorkspaces, sweepUnconfirmed } from "../src/access.ts";
import { loadLiveAccess } from "../src/data/access/index.ts";
import { createToken, loadToken } from "../src/dash/mcp/tokens.ts";
import { ownerOf } from "../src/build/agent-workspaces.ts";
import { apiRoutes } from "../src/dash/api/index.ts";
import { loadConfig } from "../src/dash/server/config.ts";
import { startServer } from "../src/dash/server/index.ts";
import { FakeProvider } from "../src/dash/server/provider.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "access-github-write-"));
const dbFile = join(dir, "dash.db");
const permsFile = join(dir, "perms.json");
const perms = (p: Record<string, Record<string, string>>) => writeFileSync(permsFile, JSON.stringify(p));
const PERMS: Record<string, Record<string, string>> = {
  writer: { app: "write" }, reader: { app: "read" }, leaver: { app: "maintain" }, scoped: { app: "write", lib: "read" },
  renamer: { app: "write" }, "renamer-2": { app: "write" }, vw: { app: "write" }, "vw-2": { app: "write" }, mover: { app: "write" }, "mover-2": { app: "write" },
  flaky: { app: "write" }, idle: { app: "write" }, keeper: { app: "write" },
};
perms(PERMS);
const provider = new FakeProvider(permsFile);
const db = await connectDb(dbFile);
let base = "";
let close: () => Promise<void>;

before(async () => {
  await db.run(db.k.deleteFrom("tracked_repos"));
  // Tracked with automatic work off: tracking alone counts.
  await db.run(db.k.insertInto("tracked_repos").values([{ name: "app", pipeline: 0 }, { name: "lib", pipeline: 0 }]));
  await putRepos(db, [{ name: "app", visibility: "public" }, { name: "lib", visibility: "public" }]);
  await addLogin(db, "cli", "boss", "operator", null);
  const now = new Date().toISOString();
  // app#3 and lib#2 are quiet pull requests of security findings; a job handled lib#2, another worked across repos.
  await db.prepare("INSERT INTO security_scans (id, repo, state, started_by, started_at) VALUES (1, 'app', 'done', 'boss', ?), (2, 'lib', 'done', 'boss', ?)").run(now, now);
  await db.prepare(`INSERT INTO security_findings (repo, number, scan_id, area, title, severity, urgent, state, refs, reach, impact, fingerprint, created_at, updated_at, fix_pr)
    VALUES ('app', 50, 1, 'a', 't', 'high', 0, 'landing', '[]', 'r', 'i', 'fp1', ?, ?, 3), ('lib', 51, 2, 'a', 't', 'high', 0, 'landing', '[]', 'r', 'i', 'fp2', ?, ?, 2)`).run(now, now, now, now);
  await db.prepare("INSERT INTO jobs (id, step, params, requested_by, requested_at, state, started_at, ended_at, repo) VALUES (1, 'fixup', '{}', 'pipeline', ?, 'done', ?, ?, 'lib'), (2, 'dupes-compare', '{}', 'pipeline', ?, 'done', ?, ?, NULL)").run(now, now, now, now, now, now);
  await db.prepare("INSERT INTO job_items (job_id, repo, number, outcome, at) VALUES (1, 'lib', 2, 'failed: the fix touches the secret', ?)").run(now);
  await db.prepare("INSERT INTO audit (at, login, action, target, details) VALUES (?, 'boss', 'security-finding-fix', 'app:finding:50', '{}'), (?, 'boss', 'security-finding-fix', 'lib:finding:51', '{}')").run(now, now);
  const config = loadConfig({ AUTOCRAFT_DEV_AUTH: "1", AUTOCRAFT_LISTEN: "127.0.0.1:0", AUTOCRAFT_DB: dbFile, AUTOCRAFT_DEV_PERMS: permsFile });
  const s = await startServer({ config, db, provider, routes: apiRoutes() });
  base = s.url;
  close = s.close;
});
after(async () => {
  await close();
  await db.close();
  rmSync(dir, { recursive: true, force: true });
});

async function signIn(login: string): Promise<string | null> {
  const start = await fetch(new URL("/auth/signin", base), { redirect: "manual" });
  const state = start.headers.getSetCookie().find((c) => c.startsWith("__Host-craft_oauth="))!.split(";")[0]!;
  const auth = await fetch(new URL(`${start.headers.get("location")}&login=${login}`, base), { redirect: "manual" });
  const done = await fetch(new URL(auth.headers.get("location")!, base), { headers: { cookie: state }, redirect: "manual" });
  const session = done.headers.getSetCookie().find((c) => c.startsWith("__Host-craft_session=") && !/Max-Age=0/.test(c));
  return session ? session.split(";")[0]! : null;
}

test("a writer on a tracked repo signs in as a maintainer; a reader does not", async () => {
  const cookie = await signIn("writer");
  assert.ok(cookie);
  const me = await (await fetch(new URL("/api/me", base), { headers: { cookie } })).json() as { role: string; auto?: boolean };
  assert.equal(me.role, "maintainer");
  assert.equal(me.auto, true);
  assert.equal((await getAccess(db, "writer"))?.source, "github");
  assert.equal(await signIn("reader"), null);
  assert.equal(await getAccess(db, "reader"), undefined);
});

test("a login an operator removed is not added again by its write access", async () => {
  await removeLogin(db, "boss", "writer");
  assert.equal(await signIn("writer"), null);
  assert.equal(await getAccess(db, "writer"), undefined);
  await addLogin(db, "boss", "writer", "viewer", null);
  assert.ok(await signIn("writer"));
  assert.equal((await getAccess(db, "writer"))?.role, "viewer");
});

test("the grant ends with the write access, and so does its session", async () => {
  const cookie = await signIn("leaver");
  assert.ok(cookie);
  perms({ ...PERMS, leaver: { app: "read" } });
  // Past the re-check interval, the next request reads GitHub again.
  await db.run(db.k.updateTable("access").set({ source_checked_at: new Date(Date.now() - 3_600_000).toISOString() }).where("login", "=", "leaver"));
  assert.equal((await fetch(new URL("/api/me", base), { headers: { cookie } })).status, 401);
  assert.equal(await getAccess(db, "leaver"), undefined);
});

const get = async (cookie: string, path: string) => await (await fetch(new URL(path, base), { headers: { cookie, accept: "application/json" } })).json();
const age = (login: string, ms: number) => db.run(db.k.updateTable("access").set({ source_checked_at: new Date(Date.now() - ms).toISOString() }).where("login", "=", login));

test("a maintainer by write access sees quiet pull requests and security audit rows only where it may write", async () => {
  const cookie = (await signIn("scoped"))!;
  const job = await get(cookie, "/api/pipeline/jobs/1") as { items: { number: number; outcome: string | null }[]; log: string | null };
  assert.equal(job.items[0]!.outcome, null);
  assert.equal(job.log, null);
  // A job tied to no repo keeps its log from it; a maintainer an operator added reads it.
  assert.equal((await get(cookie, "/api/pipeline/jobs/2") as { log: string | null }).log, null);
  await addLogin(db, "boss", "maint", "maintainer", null);
  assert.notEqual((await get((await signIn("maint"))!, "/api/pipeline/jobs/2") as { log: string | null }).log, null);
  const audit = await get(cookie, "/api/audit?action=security-finding-fix") as { entries: { target: string }[] };
  assert.deepEqual(audit.entries.map((e) => e.target), ["app:finding:50"]);
});

test("an operator's decision holds after the GitHub account is renamed", async () => {
  // Removed, then signing in under a new login: still blocked.
  assert.ok(await signIn("renamer"));
  await removeLogin(db, "boss", "renamer");
  provider.ids.set("renamer-2", provider.ids.get("renamer")!);
  assert.equal(await signIn("renamer-2"), null);
  assert.equal(await getAccess(db, "renamer-2"), undefined);
  // Set as a viewer by an operator: the new login is not made a maintainer.
  await addLogin(db, "boss", "vw", "viewer", null);
  assert.ok(await signIn("vw"));
  provider.ids.set("vw-2", provider.ids.get("vw")!);
  assert.equal(await signIn("vw-2"), null);
  assert.equal(await getAccess(db, "vw-2"), undefined);
  // A row GitHub write access added moves to the new login.
  assert.ok(await signIn("mover"));
  provider.ids.set("mover-2", provider.ids.get("mover")!);
  assert.ok(await signIn("mover-2"));
  assert.equal(await getAccess(db, "mover"), undefined);
  assert.equal((await getAccess(db, "mover-2"))?.source, "github");
});

test("a GitHub failure at a re-check keeps the grant for a while, backs off, then ends the sessions and keeps the row", async () => {
  const cookie = (await signIn("flaky"))!;
  provider.failing.add("*");
  try {
    await age("flaky", 20 * 60_000);
    const before = provider.listings;
    assert.equal((await fetch(new URL("/api/me", base), { headers: { cookie } })).status, 200);
    assert.equal((await fetch(new URL("/api/me", base), { headers: { cookie } })).status, 200);
    assert.equal(provider.listings, before + 1);
    // Unconfirmed past the hold: the sessions end, the row stays.
    await age("flaky", 2 * 3_600_000);
    assert.equal((await fetch(new URL("/api/me", base), { headers: { cookie } })).status, 401);
    assert.ok(await getAccess(db, "flaky"));
  } finally {
    provider.failing.clear();
  }
  assert.ok(await signIn("flaky"));
});

test("the sweep ends an unconfirmed grant's sessions, role, tokens and workspaces and keeps the row; an operator's change makes a row theirs", async () => {
  const cookie = (await signIn("idle"))!;
  // A token and a live agent workspace the row holds.
  const { token } = await createToken(db, "idle", "laptop");
  assert.ok(await loadToken(db, token));
  const now = new Date().toISOString();
  const ws = Number((await db.prepare("INSERT INTO workspaces (repo, base_sha, env_id, state, state_at, created_at, updated_at, owner) VALUES ('app', 'b', 'pods', 'ready', ?, ?, ?, ?) RETURNING id").get(now, now, now, ownerOf("idle")))!.id);
  assert.ok(await signIn("keeper"));
  // Any operator change to the row makes it the operator's.
  await setWorkspaces(db, "boss", "keeper", true);
  assert.equal((await getAccess(db, "keeper"))?.source, null);
  await age("idle", 2 * 3_600_000);
  assert.equal((await loadLiveAccess(db, ["idle"])).size, 0);
  assert.ok(await sweepUnconfirmed(db) >= 1);
  assert.equal((await fetch(new URL("/api/me", base), { headers: { cookie } })).status, 401);
  assert.equal((await getAccess(db, "idle"))?.source, "github");
  assert.equal(await loadToken(db, token), null);
  assert.notEqual((await db.prepare("SELECT state FROM workspaces WHERE id = ?").get(ws))!.state, "ready");
  // A sign-in GitHub confirms goes on with the same row, whose role counts again.
  assert.ok(await signIn("idle"));
  assert.equal((await loadLiveAccess(db, ["idle"])).size, 1);
});
