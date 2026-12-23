// Agent credentials as Cloudflare Access service tokens. AutoCraft mints one per MCP Connector token and Task Runner through
// the Cloudflare API, with the credential's lifetime as its duration; the agent sends CF-Access-Client-Id and
// CF-Access-Client-Secret, Access lets it through to /mcp and /api/remote (no bypass), and adds a signed
// Cf-Access-Jwt-Assertion whose `common_name` is the client id. AutoCraft checks that JWT and finds the credential by
// sha256(client id) in mcp_tokens.cf_client_hash, so the role, scopes and rate limits stay AutoCraft's. (token_hash holds the same
// value once the credential takes no bearer token any more; until then it is the bearer token's hash.)
// Configured by AUTOCRAFT_CF_ACCESS_ACCOUNT, AUTOCRAFT_CF_ACCESS_TOKEN_FILE (an API token with Access: Service Tokens Edit),
// AUTOCRAFT_CF_ACCESS_TEAM (the team domain, e.g. example.cloudflareaccess.com) and AUTOCRAFT_CF_ACCESS_AUD (the Access
// applications' AUD tags, comma-separated). Unset: credentials are the older acmcp_/acrun_ bearer tokens.
import { createHash, createPublicKey, randomBytes, verify, type KeyObject } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { envVar } from "../../env.ts";

export type CfAccessConfig = { account: string; tokenFile: string; team: string; aud: string[] };

export function cfAccessConfig(env: NodeJS.ProcessEnv = process.env): CfAccessConfig | null {
  const account = envVar("CF_ACCESS_ACCOUNT", env)?.trim();
  const tokenFile = envVar("CF_ACCESS_TOKEN_FILE", env)?.trim();
  const team = envVar("CF_ACCESS_TEAM", env)?.trim().replace(/^https:\/\//, "").replace(/\/+$/, "");
  const aud = (envVar("CF_ACCESS_AUD", env) ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!account || !tokenFile || !team || !aud.length) return null;
  return { account, tokenFile, team, aud };
}

/**
 * Service tokens this instance made carry this name prefix; the sweep only ever deletes those. It includes a hash of the AUD tags,
 * which belong to one instance's Access applications, so two instances on one Cloudflare account never delete each other's tokens.
 */
export function tokenPrefix(cfg: CfAccessConfig): string {
  return `autocraft:${createHash("sha256").update([...cfg.aud].sort().join(",")).digest("hex").slice(0, 8)}:`;
}

export type ServiceToken = { id: string; clientId: string; expiresAt: string | null; createdAt: string | null; name: string };
export type MintedToken = ServiceToken & { clientSecret: string };

/** The API token from its file; refuses a file that group or others can access. Throws a message without the token. */
function readToken(path: string): string {
  let mode: number;
  try { mode = statSync(path).mode; } catch { throw new Error("Cloudflare API token file not found"); }
  if (mode & 0o077) throw new Error("Cloudflare API token file is readable or writable by group or others; chmod 600 it");
  const token = readFileSync(path, "utf8").trim();
  if (!token) throw new Error("Cloudflare API token file is empty");
  return token;
}

type Raw = { id?: string; client_id?: string; client_secret?: string; expires_at?: string | null; created_at?: string | null; name?: string };
const toToken = (r: Raw): ServiceToken => ({ id: String(r.id), clientId: String(r.client_id), expiresAt: r.expires_at ?? null, createdAt: r.created_at ?? null, name: r.name ?? "" });

/** One Cloudflare API call; throws with Cloudflare's error text (never the token) when it fails. */
async function call(cfg: CfAccessConfig, method: string, path: string, body?: unknown, base = "https://api.cloudflare.com"): Promise<{ result: unknown; result_info?: { total_pages?: number } }> {
  const res = await fetch(`${base}/client/v4/accounts/${encodeURIComponent(cfg.account)}/access/service_tokens${path}`, {
    method,
    headers: { Authorization: `Bearer ${readToken(cfg.tokenFile)}`, ...(body !== undefined && { "Content-Type": "application/json" }) },
    ...(body !== undefined && { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text().catch(() => "");
  let json: { success?: boolean; result?: unknown; result_info?: { total_pages?: number }; errors?: { message?: string }[] } = {};
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  if (!res.ok || json.success === false) {
    const detail = (json.errors ?? []).map((e) => e.message).filter(Boolean).join("; ").slice(0, 200);
    throw new Error(`Cloudflare service token ${method} failed: ${res.status} ${detail || res.statusText}`);
  }
  return { result: json.result, ...(json.result_info && { result_info: json.result_info }) };
}

/** Cloudflare's duration format: whole hours, at least one. */
export const hours = (ms: number): string => `${Math.max(1, Math.ceil(ms / 3_600_000))}h`;

/**
 * A new service token that lasts `ttlMs`; its secret is returned only here. It is named by credential `kind` and a random id,
 * never by the person or their label, since Cloudflare shows the name to everyone with access to the account.
 */
export async function mintServiceToken(cfg: CfAccessConfig, kind: string, ttlMs: number, base?: string): Promise<MintedToken> {
  const { result } = await call(cfg, "POST", "", { name: `${tokenPrefix(cfg)}${kind}:${randomBytes(4).toString("hex")}`, duration: hours(ttlMs) }, base);
  const r = result as Raw;
  if (!r?.id || !r.client_id || !r.client_secret) throw new Error("Cloudflare returned no service token");
  return { ...toToken(r), clientSecret: r.client_secret };
}

/** Moves a service token's expiry to now plus its duration. */
export async function refreshServiceToken(cfg: CfAccessConfig, id: string, base?: string): Promise<void> {
  await call(cfg, "POST", `/${encodeURIComponent(id)}/refresh`, undefined, base);
}

/** Deletes a service token; one already gone counts as deleted. */
export async function deleteServiceToken(cfg: CfAccessConfig, id: string, base?: string): Promise<void> {
  try {
    await call(cfg, "DELETE", `/${encodeURIComponent(id)}`, undefined, base);
  } catch (e) {
    if (!/: 404 /.test((e as Error).message)) throw e;
  }
}

/**
 * Every service token an AutoCraft instance made (by name prefix). The sweep refreshes those with a credential row whatever their
 * instance prefix, so a change to the AUD list never strands live tokens, and deletes only this instance's.
 */
export async function listServiceTokens(cfg: CfAccessConfig, base?: string): Promise<ServiceToken[]> {
  const prefix = "autocraft:";
  const out: ServiceToken[] = [];
  for (let page = 1; page <= 100; page++) {
    const r = await call(cfg, "GET", `?per_page=100&page=${page}`, undefined, base);
    const rows = Array.isArray(r.result) ? (r.result as Raw[]) : [];
    out.push(...rows.map(toToken).filter((t) => t.name.startsWith(prefix)));
    // Without result_info.total_pages only a short page ends the listing.
    if (rows.length < 100 || page >= (r.result_info?.total_pages ?? Infinity)) break;
  }
  return out;
}

// ---- the Access JWT ----------------------------------------------------------------------------------------------------------

type Keys = { at: number; byKid: Map<string, KeyObject> };
const KEYS_FOR_MS = 10 * 60_000;
/** A key id not seen before reloads the keys at most this often: a forged JWT naming new ids costs no fetch per request. A failed fetch counts too. */
const RELOAD_AT_MOST_MS = 60_000;
/** Keys older than this are not served when the certs endpoint is down. */
const STALE_KEYS_MAX_MS = 24 * 3_600_000;
let keys: Keys | null = null;
let loading: Promise<Map<string, KeyObject>> | null = null;
let lastAttempt = 0;

async function loadKeys(team: string, force: boolean): Promise<Map<string, KeyObject>> {
  if (keys && Date.now() - keys.at < KEYS_FOR_MS && !force) return keys.byKid;
  // Concurrent requests share one fetch, also those that arrive while it runs (its start counts as the last attempt below).
  if (loading) return await loading;
  // A forced reload (an unknown key id) and a retry after a failure wait RELOAD_AT_MOST_MS since the last attempt of either kind.
  if (keys && Date.now() - keys.at < STALE_KEYS_MAX_MS && Date.now() - Math.max(keys.at, lastAttempt) < RELOAD_AT_MOST_MS) return keys.byKid;
  loading = fetchKeys(team).finally(() => { loading = null; });
  return await loading;
}

async function fetchKeys(team: string): Promise<Map<string, KeyObject>> {
  lastAttempt = Date.now();
  try {
    const res = await fetch(`https://${team}/cdn-cgi/access/certs`, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`Access signing keys: ${res.status}`);
    const body = (await res.json()) as { keys?: { kid?: string; kty?: string; n?: string; e?: string }[] };
    const byKid = new Map<string, KeyObject>();
    for (const k of body.keys ?? []) if (k.kid && k.kty === "RSA" && k.n && k.e) byKid.set(k.kid, createPublicKey({ key: { kty: "RSA", n: k.n!, e: k.e! }, format: "jwk" }));
    keys = { at: Date.now(), byKid };
    return byKid;
  } catch (e) {
    // Access's own keys rotate rarely, so a blip on the certs endpoint must not refuse every agent while the last keys are recent.
    if (keys && Date.now() - keys.at < STALE_KEYS_MAX_MS) {
      console.error(`Access signing keys could not be loaded, using those from ${Math.round((Date.now() - keys.at) / 60_000)} minutes ago: ${(e as Error).message}`);
      return keys.byKid;
    }
    throw e;
  }
}

/** Test hook: sets the signing keys as if fetched at `at` (default now). */
export function setAccessKeysForTest(byKid: Map<string, KeyObject> | null, at = Date.now()): void {
  keys = byKid ? { at, byKid } : null;
  lastAttempt = 0;
}

const b64json = (s: string): Record<string, unknown> | null => {
  try { return JSON.parse(Buffer.from(s, "base64url").toString("utf8")) as Record<string, unknown>; } catch { return null; }
};

/**
 * The service token client id an Access JWT stands for, or null when the JWT is missing, malformed, not signed by the team's
 * keys (RS256), for none of our applications, expired, not yet valid, or a person's (no `common_name`). A key id not seen
 * before reloads the keys once, since Access rotates them.
 */
export async function serviceClientOf(cfg: CfAccessConfig, jwt: string | undefined, nowMs = Date.now()): Promise<string | null> {
  if (!jwt || jwt.length > 8192) return null;
  const parts = jwt.split(".");
  if (parts.length !== 3) return null;
  const [h, p, s] = parts as [string, string, string];
  const head = b64json(h), claims = b64json(p);
  if (!head || !claims || head.alg !== "RS256" || typeof head.kid !== "string") return null;
  let key = (await loadKeys(cfg.team, false)).get(head.kid);
  if (!key) key = (await loadKeys(cfg.team, true)).get(head.kid);
  if (!key || !verify("RSA-SHA256", Buffer.from(`${h}.${p}`), key, Buffer.from(s, "base64url"))) return null;
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.some((a) => typeof a === "string" && cfg.aud.includes(a))) return null;
  if (claims.iss !== `https://${cfg.team}`) return null;
  const now = nowMs / 1000;
  if (typeof claims.exp !== "number" || claims.exp <= now) return null;
  if (typeof claims.nbf === "number" && claims.nbf > now + 60) return null;
  return typeof claims.common_name === "string" && claims.common_name ? claims.common_name : null;
}
