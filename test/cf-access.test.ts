// Agent credentials as Cloudflare Access service tokens (src/dash/server/cf-access.ts): a credential is a service token that
// lasts as long, a request counts only with an Access JWT our team signed for our application, and the hourly sweep deletes the
// service tokens of credentials that are gone and refreshes a Task Runner's that its credential outlives.
import assert from "node:assert/strict";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { addLogin } from "../src/access.ts";
import { bearerStillUsed, callerOfRequest, createToken, listTokens, replaceToken, revokeToken, syncServiceTokens, upgradeRunner, UPGRADE_RETRY_MS } from "../src/dash/mcp/tokens.ts";
import { listServiceTokens, serviceClientOf, setAccessKeysForTest, tokenPrefix, type CfAccessConfig } from "../src/dash/server/cf-access.ts";
import * as access from "../src/data/access/index.ts";
import { sha256hex } from "../src/dash/server/crypto.ts";
import { connectRestricted } from "../src/remote/restricted.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { SCRATCH } from "./scratch.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "cf-access-"));
const db = await connectDb(join(dir, "t.db"));
await addLogin(db, "cli", "mia", "maintainer", null);
const tokenFile = join(dir, "cf-token");
writeFileSync(tokenFile, "api-token\n");
chmodSync(tokenFile, 0o600);
const cf: CfAccessConfig = { account: "acct", tokenFile, team: "team.example.com", aud: ["aud-mcp", "aud-remote"] };

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
setAccessKeysForTest(new Map<string, KeyObject>([["k1", publicKey]]));
after(() => setAccessKeysForTest(null));

const b64 = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString("base64url");
function jwt(claims: Record<string, unknown>, key: KeyObject = privateKey, kid = "k1"): string {
  const now = Math.floor(Date.now() / 1000);
  const body = `${b64({ alg: "RS256", kid })}.${b64({ iss: `https://${cf.team}`, aud: ["aud-mcp"], exp: now + 300, iat: now, ...claims })}`;
  return `${body}.${sign("RSA-SHA256", Buffer.from(body), key).toString("base64url")}`;
}

// A fake Cloudflare service token API.
type Fake = { id: string; client_id: string; client_secret: string; name: string; created_at: string | null; expires_at: string };
const tokens = new Map<string, Fake>();
const calls: string[] = [];
const failDeletes = new Set<string>();
let n = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  if (url.hostname !== "api.cloudflare.com") return realFetch(input, init);
  assert.equal(new Headers(init?.headers).get("authorization"), "Bearer api-token");
  const method = init?.method ?? "GET";
  const id = /service_tokens\/([^/]+)/.exec(url.pathname)?.[1];
  calls.push(`${method} ${id ?? ""}${url.pathname.endsWith("/refresh") ? " refresh" : ""}`);
  const ok = (result: unknown) => new Response(JSON.stringify({ success: true, result }), { status: 200 });
  if (method === "POST" && !id) {
    const b = JSON.parse(String(init!.body)) as { name: string; duration: string };
    n++;
    const t = { id: `t${n}`, client_id: `c${n}.access`, client_secret: `s${n}`, name: b.name, created_at: new Date(0).toISOString(), expires_at: new Date(Date.now() + Number.parseInt(b.duration) * 3_600_000).toISOString() };
    tokens.set(t.id, t);
    return ok(t);
  }
  if (method === "GET") {
    // Pages like Cloudflare's, with no result_info.
    const per = Number(url.searchParams.get("per_page") ?? 20), page = Number(url.searchParams.get("page") ?? 1);
    return ok([...tokens.values()].slice((page - 1) * per, page * per).map(({ client_secret: _, ...t }) => t));
  }
  if (method === "DELETE" && failDeletes.has(id!)) return new Response(JSON.stringify({ success: false, errors: [{ message: "internal error" }] }), { status: 500 });
  if (method === "DELETE") return tokens.delete(id!) ? ok({ id }) : new Response(JSON.stringify({ success: false, errors: [{ message: "not found" }] }), { status: 404 });
  if (method === "POST" && url.pathname.endsWith("/refresh")) {
    tokens.get(id!)!.expires_at = new Date(Date.now() + 90 * 86_400_000).toISOString();
    return ok(tokens.get(id!));
  }
  return new Response("{}", { status: 400 });
}) as typeof fetch;
after(() => { globalThis.fetch = realFetch; });

test("a credential is a service token that lasts as long; the Access JWT of its client id is the caller", async () => {
  const made = await createToken(db, "mia", "laptop", {}, cf);
  assert.ok(made.service, "a service token was made");
  assert.equal(made.token, `${made.service.clientId} ${made.service.clientSecret}`);
  const minted = [...tokens.values()].find((t) => t.client_id === made.service!.clientId)!;
  assert.ok(Math.abs(Date.parse(minted.expires_at) - Date.parse(made.row.expiresAt)) < 2 * 3_600_000, "the service token ends with the credential");

  const caller = await callerOfRequest(db, { "cf-access-jwt-assertion": jwt({ common_name: made.service.clientId }) }, cf);
  assert.equal(caller && caller.login, "mia");
  // The client id alone, as a bearer, is no credential; nor is a person's JWT, another application's, an expired one or a forged one.
  assert.equal(await callerOfRequest(db, { authorization: `Bearer ${made.service.clientId}` }, cf), null);
  assert.equal(await callerOfRequest(db, { "cf-access-jwt-assertion": jwt({ email: "mia@example.com" }) }, cf), null);
  assert.equal(await serviceClientOf(cf, jwt({ common_name: made.service.clientId, aud: ["someone-else"] })), null);
  assert.equal(await serviceClientOf(cf, jwt({ common_name: made.service.clientId, exp: Math.floor(Date.now() / 1000) - 1 })), null);
  assert.equal(await serviceClientOf(cf, jwt({ common_name: made.service.clientId, iss: "https://other.example.com" })), null);
  const other = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
  assert.equal(await serviceClientOf(cf, jwt({ common_name: made.service.clientId }, other)), null);
  // A JWT that does not check out is refused even with a working bearer beside it.
  const legacy = await createToken(db, "mia", "old", {}, null);
  assert.equal(await callerOfRequest(db, { "cf-access-jwt-assertion": jwt({ common_name: "nobody" }), authorization: `Bearer ${legacy.token}` }, cf), null);
  assert.equal((await callerOfRequest(db, { authorization: `Bearer ${legacy.token}` }, cf))?.login, "mia", "an older bearer token still works");
});

test("the sweep deletes the service tokens of credentials that are gone and refreshes a Task Runner's its credential outlives", async () => {
  const gone = await createToken(db, "mia", "gone", {}, cf);
  const runner = await createToken(db, "mia", "box", { kind: "runner" }, cf);
  const runnerToken = [...tokens.values()].find((t) => t.client_id === runner.service!.clientId)!;
  // The runner's credential has moved on with use; its service token is near its end.
  runnerToken.expires_at = new Date(Date.now() + 86_400_000).toISOString();
  assert.ok(await revokeToken(db, "mia", gone.row.id, "connector"));
  const goneId = [...tokens.values()].find((t) => t.client_id === gone.service!.clientId)!.id;
  assert.match(tokens.get(goneId)!.name, new RegExp(`^${tokenPrefix(cf)}connector:[0-9a-f]+$`), "named by instance and kind, not by person or label");
  // A service token some other app made is never touched.
  tokens.set("x", { id: "x", client_id: "x.access", client_secret: "x", name: "grafana", created_at: new Date(0).toISOString(), expires_at: new Date(0).toISOString() });
  // Nor is one another AutoCraft instance (other AUD tags) made on the same account.
  const otherPrefix = tokenPrefix({ ...cf, aud: ["other-instance-aud"] });
  assert.notEqual(otherPrefix, tokenPrefix(cf));
  tokens.set("z", { id: "z", client_id: "z.access", client_secret: "z", name: `${otherPrefix}connector:abcd`, created_at: new Date(0).toISOString(), expires_at: new Date(0).toISOString() });

  calls.length = 0;
  const r = await syncServiceTokens(db, cf);
  assert.ok(!tokens.has(goneId), "the revoked credential's service token is deleted");
  assert.ok(tokens.has("x") && tokens.has("z"));
  assert.ok(Date.parse(runnerToken.expires_at) > Date.now() + 30 * 86_400_000, "the runner's service token is refreshed");
  assert.ok(r.deleted >= 1 && r.refreshed === 1);
  // Run again, nothing more to do.
  assert.deepEqual(await syncServiceTokens(db, cf), { deleted: 0, refreshed: 0, failed: 0, lastError: null });
});

test("a delete Cloudflare refuses does not stop the sweep from deleting the next token", async () => {
  const a = await createToken(db, "mia", "a", {}, cf);
  const b = await createToken(db, "mia", "b", {}, cf);
  const idOf = (c: typeof a) => [...tokens.values()].find((t) => t.client_id === c.service!.clientId)!.id;
  const [aId, bId] = [idOf(a), idOf(b)];
  assert.ok(await revokeToken(db, "mia", a.row.id, "connector") && await revokeToken(db, "mia", b.row.id, "connector"));
  failDeletes.add(aId);
  const errors = console.error;
  console.error = () => {};
  try {
    const r = await syncServiceTokens(db, cf);
    assert.equal(r.failed, 1);
    assert.match(r.lastError ?? "", /500/);
  } finally { console.error = errors; failDeletes.clear(); }
  assert.ok(tokens.has(aId) && !tokens.has(bId), "the token after the failing one was still deleted");
  assert.equal((await syncServiceTokens(db, cf)).failed, 0);
  assert.ok(!tokens.has(aId), "the next sweep deletes the one that failed");
});

test("a credential over the login's limit leaves no service token behind", async () => {
  const before = tokens.size;
  const made: unknown[] = [];
  await assert.rejects(async () => { for (let i = 0; i < 20; i++) made.push(await createToken(db, "mia", `t${i}`, {}, cf)); });
  assert.equal(tokens.size, before + made.length, "the refused credential's service token was deleted");
});

test("the sweep keeps a service token whose creation time Cloudflare does not give, even with no credential", async () => {
  tokens.set("y", { id: "y", client_id: "y.access", client_secret: "y", name: `${tokenPrefix(cf)}connector:abcd`, created_at: null as never, expires_at: new Date(Date.now() + 86_400_000).toISOString() });
  await syncServiceTokens(db, cf);
  assert.ok(tokens.has("y"), "a token that may still be getting its row is not deleted");
});

test("a restricted runner is not stored when its Discord server stopped allowing runners while it was minted", async () => {
  const held = { guild: "g1", roles: ["r1"], userSealed: "sealed" };
  const r = await access.addRestrictedRunner(db, "mia", "user-hash", held, sha256hex("z.access"), "z", Date.now());
  assert.equal(r, "unqualified");
  assert.equal(await access.loadRestrictedOf(db, "mia"), null);
});

test("the listing goes on past a full page when Cloudflare sends no page count", async () => {
  for (let i = 0; i < 130; i++) tokens.set(`p${i}`, { id: `p${i}`, client_id: `p${i}.access`, client_secret: "x", name: `autocraft:other:runner:${i}`, created_at: new Date(0).toISOString(), expires_at: new Date(Date.now() + 86_400_000).toISOString() });
  try {
    const listed = await listServiceTokens(cf);
    assert.equal(listed.filter((t) => t.id.startsWith("p")).length, 130, "every token past the first 100 is listed");
  } finally {
    for (let i = 0; i < 130; i++) tokens.delete(`p${i}`);
  }
});

test("a login with a live restricted runner is refused before a service token is minted", async () => {
  const held = { guild: "g1", roles: ["r1"], userSealed: "sealed" };
  const now = Date.now();
  await db.run(db.k.insertInto("main.mcp_tokens").values({
    login: "mia", token_hash: sha256hex("held.access"), label: null, kind: "runner", can_answer: 0, can_agent: 0, can_run: 1, created_at: new Date(now).toISOString(),
    expires_at: new Date(now + 86_400_000).toISOString(), parent_id: null, restricted: 1, task_runner: 1, discord_user: "user-hash-held", discord_guild: "g1", discord_roles: " r1 ", discord_user_sealed: "sealed",
  }));
  try {
    const before = { calls: calls.length, size: tokens.size };
    assert.equal(await connectRestricted(db, "mia", "user-hash", held, cf, now), "taken");
    assert.equal(calls.length, before.calls, "no Cloudflare call was made");
    assert.equal(tokens.size, before.size);
  } finally {
    await db.run(db.k.deleteFrom("main.mcp_tokens").where("token_hash", "=", sha256hex("held.access")));
  }
});

test("a Task Runner on a bearer token moves to a service token on the same credential; the bearer ends at its first call with it", async () => {
  const legacy = await createToken(db, "mia", "old-box", { kind: "runner" }, null);
  const asBearer = { authorization: `Bearer ${legacy.token}` };
  const caller = (await callerOfRequest(db, asBearer, cf))!;
  assert.ok(await upgradeRunner(db, caller, cf));
  // An overlapping report gets none: the runner never holds a token the server no longer keeps.
  assert.equal(await upgradeRunner(db, caller, cf), null);
  // The reply with the first service token was lost: a report after the retry time gets another.
  const pair = (await upgradeRunner(db, caller, cf, Date.now() + UPGRADE_RETRY_MS + 1))!;
  assert.ok(pair);
  assert.equal((await callerOfRequest(db, asBearer, cf))?.tokenId, legacy.row.id, "the bearer works until the service token is used");
  assert.ok(await bearerStillUsed(db) >= 1);
  const viaAccess = await callerOfRequest(db, { "cf-access-jwt-assertion": jwt({ common_name: pair.clientId }) }, cf);
  assert.equal(viaAccess?.tokenId, legacy.row.id, "the same credential, with its row and settings");
  assert.equal(await callerOfRequest(db, asBearer, cf), null, "the bearer ended at the first call with the service token");
  assert.equal((await listTokens(db, "mia", "runner")).find((t) => t.id === legacy.row.id)?.bearer, false);
});

test("two overlapping reports of a Task Runner on a bearer token get one service token between them", async () => {
  const legacy = await createToken(db, "mia", "overlap-box", { kind: "runner" }, null);
  const caller = (await callerOfRequest(db, { authorization: `Bearer ${legacy.token}` }, cf))!;
  const before = tokens.size;
  const both = await Promise.all([upgradeRunner(db, caller, cf), upgradeRunner(db, caller, cf)]);
  const given = both.filter((x) => x !== null);
  assert.equal(given.length, 1, "only one report is handed a credential");
  assert.equal(tokens.size, before + 1, "the other's service token was deleted again");
  assert.equal((await callerOfRequest(db, { "cf-access-jwt-assertion": jwt({ common_name: given[0]!.clientId }) }, cf))?.tokenId, legacy.row.id, "the one handed out authenticates");
});

test("replacing a connector's bearer token ends it at once and shows the service token's pair", async () => {
  // Another login: an earlier test filled mia's connector tokens.
  await addLogin(db, "cli", "noor", "maintainer", null);
  const legacy = await createToken(db, "noor", "agent", {}, null);
  assert.ok(await callerOfRequest(db, { authorization: `Bearer ${legacy.token}` }, cf));
  // Two replaces at once: one wins, the other is refused and leaves no working token of its own.
  const both = await Promise.allSettled([replaceToken(db, "noor", legacy.row.id, cf), replaceToken(db, "noor", legacy.row.id, cf)]);
  assert.equal(both.filter((x) => x.status === "fulfilled").length, 1);
  const r = (both.find((x) => x.status === "fulfilled") as PromiseFulfilledResult<Awaited<ReturnType<typeof replaceToken>>>).value!;
  assert.equal(await callerOfRequest(db, { authorization: `Bearer ${legacy.token}` }, cf), null);
  assert.equal((await callerOfRequest(db, { "cf-access-jwt-assertion": jwt({ common_name: r.service.clientId }) }, cf))?.tokenId, legacy.row.id);
  await assert.rejects(replaceToken(db, "noor", legacy.row.id, cf), /service token already/);
});

test("JWTs naming key ids never seen reload the signing keys at most once a minute", async () => {
  let fetched = 0;
  const outer = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    if (String(input).endsWith("/cdn-cgi/access/certs")) { fetched++; return new Response(JSON.stringify({ keys: [] }), { status: 200 }); }
    return outer(input, init);
  }) as typeof fetch;
  try {
    await Promise.all(Array.from({ length: 20 }, (_, i) => serviceClientOf(cf, jwt({ common_name: "x" }, privateKey, `forged-${i}`))));
    await serviceClientOf(cf, jwt({ common_name: "x" }, privateKey, "forged-again"));
    assert.ok(fetched <= 1, `fetched the keys ${fetched} times`);
  } finally {
    globalThis.fetch = outer;
    setAccessKeysForTest(new Map<string, KeyObject>([["k1", publicKey]]));
  }
});

test("aged signing keys reload once for overlapping requests, a key found there verifies, and another unknown key id costs no fetch", async () => {
  const second = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = second.publicKey.export({ format: "jwk" });
  let fetched = 0;
  const outer = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    if (String(input).endsWith("/cdn-cgi/access/certs")) { fetched++; return new Response(JSON.stringify({ keys: [{ kid: "k2", kty: "RSA", n: jwk.n, e: jwk.e }] }), { status: 200 }); }
    return outer(input, init);
  }) as typeof fetch;
  try {
    setAccessKeysForTest(new Map<string, KeyObject>([["k1", publicKey]]), Date.now() - 11 * 60_000);
    const ids = await Promise.all(Array.from({ length: 5 }, () => serviceClientOf(cf, jwt({ common_name: "c.access" }, second.privateKey, "k2"))));
    assert.deepEqual(ids, Array(5).fill("c.access"));
    assert.equal(fetched, 1, "overlapping requests shared one fetch");
    assert.equal(await serviceClientOf(cf, jwt({ common_name: "c.access" }, privateKey, "k3")), null);
    assert.equal(fetched, 1, "an unknown key id right after a reload costs no fetch");
  } finally {
    globalThis.fetch = outer;
    setAccessKeysForTest(new Map<string, KeyObject>([["k1", publicKey]]));
  }
});
