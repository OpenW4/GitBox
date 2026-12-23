// The app lane of src/github/write.ts: a repo on the legacy identity runs every command exactly as before; a repo on the
// app identity runs them with the installation token as the whole child environment (the box account's token is not in
// it), never for a user grant, and never falls back to the box account when no token can be minted.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setGithubIdentity } from "../src/github/identity.ts";
import { AppNotInstalledError, TOKEN_ENV } from "../src/github/install-token.ts";
import { addLabels, ghCheckRun, ghComment, pushOwnBranch } from "../src/github/write.ts";
import { GithubReadOnlyError, isReadOnlyRefusal } from "../src/github/read-only.ts";
import type { GuardedItem, GuardedRepo } from "../src/github/guard.ts";
import type { ExecOpts } from "../src/github/git.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";
import * as kx from "../src/db/kx.ts";

const BOX = "ghp_box_account_token";
const APP = "ghs_installation_token";
const item = (as: string): GuardedItem => ({ scope: "item", action: { kind: "act" }, repo: "lane", number: 7, as }) as unknown as GuardedItem;
const repoGrant = { scope: "repo", need: "merge", repo: "lane", as: "app" } as unknown as GuardedRepo;
const note = { by: "fixed" } as never;

test("app identity: the installation token is the whole child environment; legacy and user grants are untouched", async () => {
  mkdirSync(SCRATCH, { recursive: true });
  const db = await connectDb(join(SCRATCH, `app-lane-${process.pid}.db`));
  await db.run(db.k.insertInto("tracked_repos").values({ name: "lane" }).onConflict((oc) => oc.doNothing()));
  await putRepos(db, { name: "lane" });
  process.env.GITHUB_TOKEN = BOX;
  process.env.GH_TOKEN = BOX;
  let mintFails = false;
  const w = { db, login: "t", mint: async () => { if (mintFails) throw new AppNotInstalledError("home-org"); return APP; } };
  const seen: (ExecOpts | undefined)[] = [];
  const exec = async (_c: string, _a: string[], o?: ExecOpts) => { seen.push(o); return { code: 0, stdout: "https://github.com/home-org/lane/issues/7#issuecomment-1", stderr: "" }; };
  const gitSeen: unknown[] = [];
  const git = { git: async (_a: string[], o?: unknown) => { gitSeen.push(o); return { code: 0, stdout: "", stderr: "" }; } };
  const comment = (as: string) => ghComment(w, item(as), exec, "act-comment", { repo: "lane", number: 7, pr: false }, note, "hi");

  await comment("app");
  assert.equal(seen.length, 1);
  assert.equal(seen.pop()!.env, undefined); // legacy: the call is as it always was (gh inherits the box environment)

  await setGithubIdentity(db, "op", "app");
  await comment("app");
  const o = seen.pop()!;
  assert.equal(o.replaceEnv, true);
  assert.equal(o.env!.GH_TOKEN, APP);
  assert.equal(o.env![TOKEN_ENV], APP);
  assert.equal(o.env!.GITHUB_TOKEN, undefined);
  assert.ok(!Object.values(o.env!).includes(BOX));

  // A comment is the app's whoever's answer it carries out; only a merge or close keeps the person's lane.
  await comment("user:example-user");
  assert.equal(seen.pop()!.env!.GH_TOKEN, APP);

  await pushOwnBranch(w, repoGrant, git as never, "batch-push", { repo: "lane", remote: "home-org/lane", branch: "autocraft/x", sha: "a".repeat(40) });
  assert.equal((gitSeen.pop() as { app: { env: Record<string, string> } }).app.env.GH_TOKEN, APP);

  mintFails = true;
  const r = await comment("app");
  assert.equal(r.code, 1);
  assert.match(r.stderr, /not installed on home-org/);
  assert.equal(seen.length, 0);
  const row = (await db.get(db.k.selectFrom("audit").select("details").where("action", "=", "act-comment").orderBy(kx.rowid("audit"), "desc").limit(1)))!;
  assert.equal(JSON.parse(row.details!).state, "failed");
});

test("read-only mode: comments, pushes, label writes and live check run updates are refused before any token, request or audit row", async () => {
  mkdirSync(SCRATCH, { recursive: true });
  const db = await connectDb(join(SCRATCH, `app-lane-ro-${process.pid}.db`));
  await db.run(db.k.insertInto("tracked_repos").values({ name: "lane" }).onConflict((oc) => oc.doNothing()));
  await putRepos(db, { name: "lane" });
  await setGithubIdentity(db, "op", "app");
  let minted = 0, ran = 0;
  const w = { db, login: "t", mint: async () => { minted++; return APP; }, appClient: () => ({ query: async () => { ran++; return {}; } }) };
  const exec = async () => { ran++; return { code: 0, stdout: "https://github.com/storytold/lane/issues/7#issuecomment-1", stderr: "" }; };
  const git = { git: async () => { ran++; return { code: 0, stdout: "", stderr: "" }; } };
  const q = { query: async () => { ran++; return {}; }, spent: 0, remaining: 5000 } as never;
  const rows = async () => (await db.all(db.k.selectFrom("audit").select("action"))).length;
  const before = await rows();
  process.env.AUTOCRAFT_GITHUB_READ_ONLY = "1";
  try {
    const writes: [string, () => Promise<unknown>][] = [
      ["comment", () => ghComment(w, item("app"), exec, "act-comment", { repo: "lane", number: 7, pr: false }, note, "hi")],
      ["push", () => pushOwnBranch(w, repoGrant, git as never, "batch-push", { repo: "lane", remote: "storytold/lane", branch: "autocraft/x", sha: "a".repeat(40) })],
      ["labels", () => addLabels(w, q, "lane", [{ number: 7, id: "I_7", labelIds: ["L_1"], names: ["bug"], g: item("app") }, { number: 8, id: "I_8", labelIds: ["L_1"], names: ["bug"], g: { ...item("app"), number: 8 } as GuardedItem }])],
      ["live check run", () => ghCheckRun(w, repoGrant, exec, "merge-check", { repo: "lane", number: 7, head: "b".repeat(40), name: "AutoCraft merge", status: "in_progress", title: "t", summary: "s", detailsUrl: null, checkRunId: "12", live: true })],
    ];
    for (const [what, write] of writes) await assert.rejects(write(), (e: unknown) => e instanceof GithubReadOnlyError && isReadOnlyRefusal(e), what);
  } finally {
    delete process.env.AUTOCRAFT_GITHUB_READ_ONLY;
  }
  assert.deepEqual({ minted, ran, audit: await rows() }, { minted: 0, ran: 0, audit: before });
});
