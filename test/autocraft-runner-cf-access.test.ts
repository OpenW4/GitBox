// The Task Runner with a Cloudflare Access service token: `login --stdin` takes the pair, every request to the server carries
// the Access headers, and the sandbox reaches its MCP servers through the helper's loopback proxy without the token's secret.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as helper from "../worker/autocraft.mjs";

const WORKER = new URL("../worker/autocraft.mjs", import.meta.url).pathname;
const ID = "0123abcd.access";
const SECRET = "cfsecret-0123456789abcdef0123456789abcdef";

/** A fake server that records each request's headers; `reply` answers it. */
async function fake(reply: (url: string, res: import("node:http").ServerResponse, body: string) => void) {
  const seen: { url: string; headers: IncomingHttpHeaders }[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => { seen.push({ url: req.url ?? "", headers: req.headers }); reply(req.url ?? "", res, body); });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, close: () => { server.close(); server.closeAllConnections(); } };
}

/** A config directory holding an approved credential for `server`. */
function home(server: string, creds: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "ac-cf-"));
  mkdirSync(join(dir, "autocraft-runner"), { recursive: true });
  writeFileSync(join(dir, "autocraft-runner", "credentials.json"), JSON.stringify({ server, state: "approved", label: "t", ...creds }));
  writeFileSync(join(dir, "autocraft-runner", "config.json"), JSON.stringify({ server }));
  return dir;
}

async function cli(dir: string, args: string[], stdin = "") {
  const p = spawn(process.execPath, [WORKER, ...args], { env: { ...process.env, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, AUTOCRAFT_REMOTE_TIME_SCALE: "0.01" } });
  let out = "", err = "";
  p.stdout.on("data", (c) => (out += c));
  p.stderr.on("data", (c) => (err += c));
  p.stdin.end(stdin);
  const code = await new Promise<number>((r) => p.on("close", (c) => r(c ?? -1)));
  return { code, out, err };
}

const cf = (h: IncomingHttpHeaders) => [h["cf-access-client-id"], h["cf-access-client-secret"]];

test("login --stdin keeps a client id and secret as a service token and one word as a bearer token, privately and without printing the secret", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ac-cf-"));
  const file = join(dir, "autocraft-runner", "credentials.json");
  const pair = await cli(dir, ["login", "https://ac.example", "--stdin"], `  ${ID}\t${SECRET}\n`);
  assert.equal(pair.code, 0, pair.err);
  const kept = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual([kept.clientId, kept.clientSecret, kept.credential, kept.state], [ID, SECRET, undefined, "approved"]);
  assert.equal(statSync(file).mode & 0o077, 0, "no access for group or others");
  assert.ok(!(pair.out + pair.err).includes(SECRET));
  const bearer = await cli(dir, ["login", "https://ac.example", "--stdin"], "acrun_older\n");
  assert.equal(bearer.code, 0, bearer.err);
  const older = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual([older.credential, older.clientId, older.clientSecret], ["acrun_older", undefined, undefined], "the bearer replaced the pair");
  assert.notEqual((await cli(dir, ["login", "https://ac.example", "--stdin"], "a b c\n")).code, 0, "three words are no credential");
});

test("with a service token, runner routes send the Access headers instead of a bearer, and lease routes send them beside the lease secret", async () => {
  const f = await fake((_u, res) => { res.writeHead(200, { "content-type": "application/json" }).end("{}"); });
  const saved = process.env.XDG_CONFIG_HOME;
  try {
    process.env.XDG_CONFIG_HOME = home(f.url, { clientId: ID, clientSecret: SECRET });
    await helper.api(f.url, helper.ROUTES.status, `${ID} ${SECRET}`, {});
    await helper.api(f.url, helper.ROUTES.heartbeat, "lease-secret", {});
    assert.deepEqual(cf(f.seen[0]!.headers), [ID, SECRET]);
    assert.equal(f.seen[0]!.headers.authorization, undefined);
    assert.deepEqual([cf(f.seen[1]!.headers), f.seen[1]!.headers.authorization], [[ID, SECRET], "Bearer lease-secret"]);
    // An older bearer credential: no Access headers anywhere.
    process.env.XDG_CONFIG_HOME = home(f.url, { credential: "acrun_older" });
    await helper.api(f.url, helper.ROUTES.status, "acrun_older", {});
    await helper.api(f.url, helper.ROUTES.heartbeat, "lease-secret", {});
    for (const s of f.seen.slice(2)) assert.deepEqual(cf(s.headers), [undefined, undefined]);
    assert.deepEqual(f.seen.slice(2).map((s) => s.headers.authorization), ["Bearer acrun_older", "Bearer lease-secret"]);
  } finally { process.env.XDG_CONFIG_HOME = saved; f.close(); }
});

test("server commands send the Access headers with a service token and the bearer with an older credential", async () => {
  const f = await fake((_u, res) => { res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18", tools: [] } })); });
  try {
    await cli(home(f.url, { clientId: ID, clientSecret: SECRET }), ["call"]);
    assert.ok(f.seen.length > 0);
    for (const s of f.seen) assert.deepEqual([...cf(s.headers), s.headers.authorization], [ID, SECRET, undefined]);
    const n = f.seen.length;
    await cli(home(f.url, { credential: "acrun_older" }), ["call"]);
    for (const s of f.seen.slice(n)) assert.deepEqual([...cf(s.headers), s.headers.authorization], [undefined, undefined, "Bearer acrun_older"]);
  } finally { f.close(); }
});

test("a device login that Cloudflare Access answers with a web page says to pipe a Connect page credential into login --stdin", async () => {
  const f = await fake((_u, res) => { res.writeHead(403, { "content-type": "text/html" }).end("<html>Sign in</html>"); });
  try {
    const r = await cli(mkdtempSync(join(tmpdir(), "ac-cf-")), ["login", f.url, "--no-wait"]);
    assert.equal(r.code, 1);
    assert.match(r.err, /Connect page/);
    assert.ok(r.err.includes(`autocraft login ${f.url} --stdin`));
  } finally { f.close(); }
});

test("with a service token the sandbox's MCP servers are a loopback proxy: its config holds no secret, and the proxy adds the Access headers and streams", async () => {
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  const f = await fake((_u, res) => {
    res.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": "s1" });
    res.write("event: message\ndata: {\"first\":1}\n\n");
    void held.then(() => res.end("event: message\ndata: {\"last\":1}\n\n"));
  });
  const saved = process.env.XDG_CONFIG_HOME;
  try {
    process.env.XDG_CONFIG_HOME = home(f.url, { clientId: ID, clientSecret: SECRET });
    const mcp = await helper.runMcp(f.url, "lease-secret", ["github"]);
    try {
      assert.notEqual(mcp.base, f.url);
      assert.match(mcp.base, /^http:\/\/127\.0\.0\.1:\d+$/);
      const config = JSON.stringify(helper.mcpConfig(mcp.base, ["github"], "lease-secret"));
      const codex = helper.codexArgs({ model: "m", effort: "low", system: null, server: mcp.base, servers: ["github"], files: "http://127.0.0.1:1/mcp", keepSession: false, toolTimeoutSec: 60 }).join(" ");
      for (const c of [config, codex]) { assert.ok(!c.includes(SECRET)); assert.ok(c.includes(mcp.base)); }

      const url = `${mcp.base}${helper.ROUTES.mcp}/github`;
      const post = (auth: string, to = url) => fetch(to, { method: "POST", headers: { Authorization: auth, "Content-Type": "application/json", Accept: "application/json, text/event-stream", "Mcp-Session-Id": "s0" }, body: "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}" });
      assert.equal((await post("Bearer other")).status, 401, "only the run's own lease secret");
      assert.equal((await post("Bearer lease-secret", `${mcp.base}${helper.ROUTES.mcp}/github/../../../api/remote/claim`)).status, 404, "only the run's own servers");
      assert.equal(f.seen.length, 0, "refused requests never reach the server");

      const res = await post("Bearer lease-secret");
      assert.deepEqual([res.status, res.headers.get("content-type"), res.headers.get("mcp-session-id")], [200, "text/event-stream", "s1"]);
      const reader = res.body!.getReader();
      const first = new TextDecoder().decode((await reader.read()).value);
      assert.match(first, /first/, "the first event arrived while the server still held the reply open");
      release();
      let rest = "";
      for (let c = await reader.read(); !c.done; c = await reader.read()) rest += new TextDecoder().decode(c.value);
      assert.match(rest, /last/);
      const h = f.seen[0]!.headers;
      assert.deepEqual([...cf(h), h.authorization, h["mcp-session-id"], f.seen[0]!.url], [ID, SECRET, "Bearer lease-secret", "s0", `${helper.ROUTES.mcp}/github`]);
    } finally { mcp.close(); }
    // An older bearer credential: the sandbox calls the server directly, as before.
    process.env.XDG_CONFIG_HOME = home(f.url, { credential: "acrun_older" });
    const direct = await helper.runMcp(f.url, "lease-secret", ["github"]);
    assert.equal(direct.base, f.url);
  } finally { process.env.XDG_CONFIG_HOME = saved; release(); f.close(); }
});

test("a runner on a bearer credential asks to move over, and stores the service token a status reply gives in its place", () => {
  const server = "https://autocraft.example";
  const dir = home(server, { credential: "acrun_old", runner: "true", login: "mia" });
  const before = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = dir;
  try {
    assert.deepEqual(helper.upgradeAsk(server), { credentialUpgrade: true });
    assert.deepEqual(helper.upgradeAsk("https://other.example"), {}, "only for the server it is logged in to");
    helper.takeUpgrade(server, { ok: true, reserve: { fiveHour: 0, weekly: 0 } } as never, "acrun_old");
    const file = join(dir, "autocraft-runner", "credentials.json");
    assert.equal(JSON.parse(readFileSync(file, "utf8")).credential, "acrun_old", "a reply without a credential changes nothing");
    const reply = { ok: true, reserve: { fiveHour: 0, weekly: 0 }, credential: { clientId: ID, clientSecret: SECRET } } as never;
    helper.takeUpgrade(server, reply, "acrun_earlier_login");
    assert.equal(JSON.parse(readFileSync(file, "utf8")).credential, "acrun_old", "a reply to a report another credential sent changes nothing");
    helper.takeUpgrade(server, reply, "acrun_old");
    const stored = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(stored.credential, undefined);
    assert.equal(stored.clientId, ID);
    assert.equal(stored.login, "mia", "the rest of the login is kept");
    assert.deepEqual(helper.accessHeaders(server), { "CF-Access-Client-Id": ID, "CF-Access-Client-Secret": SECRET });
    assert.deepEqual(helper.upgradeAsk(server), {}, "a runner on a service token asks no more");
  } finally {
    if (before === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = before;
  }
});
