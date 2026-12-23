// The helper-claim permission read through the GitHub App: no dashboard session needed, one request per login and repo per minute.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { AppError } from "../src/github/app.ts";
import { appPermission, clearPermissionCache, freshWrite, unreadWhy, writeAccess, type AppPermission, type PermissionFn } from "../src/remote/permission.ts";
import { PERM_READ_TTL, PERM_WRITE_TTL, savePermissions } from "../src/data/access/index.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";

mkdirSync(SCRATCH, { recursive: true });

test("the app token path answers without a session and one request serves parallel lookups", async () => {
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "remote-permission-")), "t.db"));
  await putRepos(db, { name: "photocraft", owner: "acme" });
  const seen: string[] = [];
  const srv = createServer((req, res) => {
    seen.push(`${req.url} ${req.headers.authorization}`);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ permission: "write", role_name: "maintain" }));
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  try {
    clearPermissionCache();
    const deps = { mint: async () => "tok", apiBase: `http://127.0.0.1:${(srv.address() as { port: number }).port}` };
    const all = await Promise.all([1, 2, 3].map(() => appPermission(db, "Alice", "photocraft", deps)));
    assert.deepEqual(all.map((a) => a.kind === "ok" && a.permission), ["maintain", "maintain", "maintain"]);
    await appPermission(db, "alice", "photocraft", deps);
    assert.deepEqual(seen, ["/repos/acme/photocraft/collaborators/Alice/permission Bearer tok"]);
    const row = await db.get(db.k.selectFrom("repo_permissions").select("permission").where("login", "=", "Alice").where("repo", "=", "photocraft"));
    assert.equal(row!.permission, "maintain");
    clearPermissionCache();
    assert.equal((await appPermission(db, "bob", "photocraft", { ...deps, mint: async () => { throw new Error("no app"); } })).kind, "unavailable");
  } finally { srv.close(); }
});

test("a write check the app cannot read and no recent check decides is refused with a reason, not as a no", async () => {
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "remote-permission-")), "t.db"));
  const unavailable: PermissionFn = async () => ({ kind: "unavailable" });
  const ago = (ms: number): string => new Date(Date.now() - ms).toISOString();
  // A few minutes old: past the write window, inside the read window.
  const minutes = (PERM_WRITE_TTL + PERM_READ_TTL) / 2;
  await savePermissions(db, [
    { login: "old", repo: "photocraft", permission: "write", checkedAt: ago(PERM_READ_TTL + 60_000) },
    { login: "reader", repo: "photocraft", permission: "read", checkedAt: ago(minutes) },
    { login: "writer", repo: "photocraft", permission: "write", checkedAt: ago(minutes) },
  ]);
  for (const login of ["nobody", "old"]) {
    const w = writeAccess(db, login, unavailable);
    assert.equal(await w.canWrite("photocraft"), false, login);
    assert.equal(await w.writeError("photocraft"), unreadWhy(login, "photocraft"), login);
  }
  const reader = writeAccess(db, "reader", unavailable);
  assert.equal(await reader.canWrite("photocraft"), false);
  assert.equal(await reader.writeError("photocraft"), null);
  assert.equal(await writeAccess(db, "writer", unavailable).canWrite("photocraft"), true);
});

test("only a login GitHub knows no permission of, and that no check ever found able to write, reads as a stranger", async () => {
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "remote-permission-")), "t.db"));
  const checkedAt = new Date(Date.now() - 90 * 86_400_000).toISOString();
  await savePermissions(db, [{ login: "mira", repo: "photocraft", permission: "write", checkedAt }, { login: "oscar", repo: "photocraft", permission: "read", checkedAt }]);
  const stranger = async (login: string, answer: AppPermission) => {
    const w = await freshWrite(db, login, "photocraft", async () => answer);
    assert.equal(w.kind, "unread");
    return w.kind === "unread" && w.stranger === true;
  };
  const notFound: AppPermission = { kind: "unavailable", notFound: true };
  assert.deepEqual([await stranger("oscar", notFound), await stranger("newcomer", notFound)], [true, true]);
  assert.equal(await stranger("mira", notFound), false, "a maintainer renamed since");
  assert.equal(await stranger("newcomer", { kind: "unavailable" }), false, "nobody asked GitHub");
});

test("an app token GitHub did not give is asked for again at the next check, and says whether a rate limit held it back", async () => {
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "remote-permission-")), "t.db"));
  await putRepos(db, { name: "photocraft", owner: "acme" });
  clearPermissionCache();
  let mints = 0;
  const refused = Object.assign(new AppError("POST /app/installations/1/access_tokens: HTTP 403"), { status: 403, rateLimited: true });
  const read: PermissionFn = (d, l, r) => appPermission(d, l, r, { mint: async () => { mints++; throw refused; } });
  for (const n of [1, 2]) {
    const w = await freshWrite(db, "alice", "photocraft", read);
    assert.ok(w.kind === "unread" && !w.stranger && w.limited, JSON.stringify(w));
    assert.equal(mints, n, "a failed token is not kept as an answer");
  }
});
