// The CLI's requests go through HTTPS_PROXY/HTTP_PROXY without NODE_USE_ENV_PROXY, NO_PROXY still bypasses the proxy, and a
// request that cannot connect names the server and the cause instead of a bare "fetch failed".
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { proxyFor } from "../worker/autocraft.mjs";

const WORKER = new URL("../worker/autocraft.mjs", import.meta.url).pathname;

async function cli(url: string, args: string[], env: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "ac-proxy-"));
  try {
    mkdirSync(join(dir, "autocraft-runner"), { recursive: true });
    writeFileSync(join(dir, "autocraft-runner", "credentials.json"), JSON.stringify({ server: url, credential: "acrun_test", state: "approved", label: "t" }));
    writeFileSync(join(dir, "autocraft-runner", "config.json"), JSON.stringify({ server: url }));
    const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(https?_proxy|no_proxy|node_use_env_proxy)$/i.test(k)));
    const p = spawn(process.execPath, [WORKER, ...args], { env: { ...base, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, ...env } });
    let err = "";
    p.stderr.on("data", (c) => (err += c));
    const code = await new Promise<number>((r) => p.on("close", (c) => r(c ?? -1)));
    return { code, err };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** A proxy that logs what it is asked and refuses it. */
async function loggingProxy() {
  const seen: string[] = [];
  const proxy = createServer((req, res) => { seen.push(`${req.method} ${req.url}`); res.writeHead(502).end("proxy test"); });
  proxy.on("connect", (req, socket) => { seen.push(`CONNECT ${req.url}`); socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"); });
  await listen(proxy);
  return { seen, at: origin(proxy), close: () => proxy.close() };
}

const listen = (s: Server) => new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
const origin = (s: Server) => `http://127.0.0.1:${(s.address() as AddressInfo).port}`;

/** A port nothing listens on. */
async function closedPort() {
  const closed = createServer();
  await listen(closed);
  const port = (closed.address() as AddressInfo).port;
  await new Promise<void>((r) => closed.close(() => r()));
  return port;
}

test("server commands go through the proxy of HTTPS_PROXY/HTTP_PROXY without NODE_USE_ENV_PROXY", async () => {
  const proxy = await loggingProxy();
  try {
    // The server's host does not resolve: only the proxy can reach it.
    const r = await cli("http://autocraft-2135.invalid", ["workspace"], { HTTPS_PROXY: proxy.at, HTTP_PROXY: proxy.at });
    assert.notEqual(r.code, 0);
    assert.ok(proxy.seen.some((s) => s.includes("autocraft-2135.invalid")), `the proxy saw no request; the CLI said: ${r.err.trim()}`);
    assert.ok(r.err.includes("http://autocraft-2135.invalid") && r.err.includes(proxy.at), `the error names neither the server nor the proxy: ${r.err.trim()}`);
  } finally { proxy.close(); }
});

test("a request that cannot connect names the server and the cause, not only \"fetch failed\"", async () => {
  const url = `http://127.0.0.1:${await closedPort()}`;
  const r = await cli(url, ["workspace"], {});
  assert.notEqual(r.code, 0);
  assert.ok(r.err.includes(url), r.err.trim());
  assert.match(r.err, /ECONNREFUSED/, r.err.trim());
});

test("a refused connection to localhost, tried at each of its addresses, still names the cause", async () => {
  const url = `http://localhost:${await closedPort()}`;
  const r = await cli(url, ["workspace"], {});
  assert.notEqual(r.code, 0);
  assert.ok(r.err.includes(url), r.err.trim());
  assert.match(r.err, /ECONNREFUSED/, r.err.trim());
});

test("NO_PROXY sends a request to its host past the proxy", async () => {
  const proxy = await loggingProxy();
  let reached = 0;
  const server = createServer((req, res) => { reached++; req.resume(); res.writeHead(401, { "Content-Type": "application/json" }).end("{}"); });
  await listen(server);
  try {
    const r = await cli(origin(server), ["workspace"], { HTTPS_PROXY: proxy.at, HTTP_PROXY: proxy.at, NO_PROXY: "127.0.0.1" });
    assert.notEqual(r.code, 0);
    assert.ok(reached > 0, `the server saw no request; the CLI said: ${r.err.trim()}`);
    assert.deepEqual(proxy.seen, []);
    assert.match(r.err, /refused the credential/, r.err.trim());
  } finally { proxy.close(); server.close(); }
});

test("the proxy an error names follows NO_PROXY and leaves out the proxy's password", () => {
  const env = { HTTP_PROXY: "http://user:secret@proxy.example:3128", HTTPS_PROXY: "http://proxy.example:3129" };
  const named = proxyFor("http://server.example/mcp", env);
  assert.ok(named?.includes("proxy.example") && !named.includes("secret"), String(named));
  assert.ok(proxyFor("https://server.example/mcp", env)?.includes("3129"));
  for (const NO_PROXY of ["*", "server.example", ".example", "*.example", "server.example:80", "other.test, SERVER.example"]) {
    assert.equal(proxyFor("http://server.example/mcp", { ...env, NO_PROXY }), null, NO_PROXY);
  }
  for (const NO_PROXY of ["server.example:8080", "ver.example", "other.test"]) {
    assert.notEqual(proxyFor("http://server.example/mcp", { ...env, NO_PROXY }), null, NO_PROXY);
  }
  assert.equal(proxyFor("http://server.example/mcp", {}), null);
});
