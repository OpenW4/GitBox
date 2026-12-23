// Personal credentials of two kinds. An MCP Connector token: a signed-in user makes one on the Connect page and gives
// it to their own agent, which calls POST /mcp with it as a bearer token and acts as that user. A Task Runner
// credential: the runner makes it itself and a signed-in user approves its device login (src/remote/device-login.ts);
// it claims model calls on /api/remote/*, and with Agent access (can_agent) it also uses /mcp like a connector. Only hashes are stored, and a credential counts only while its login is on
// the access list: the role is read from the list on every call, so a role change applies at once.
// With Cloudflare Access configured (src/dash/server/cf-access.ts) a new credential is a Cloudflare service token (client id and
// secret) that Access checks before AutoCraft does; its row's token_hash is sha256 of the client id. The older bearer tokens are
// still read until every agent has moved to one.
import type { Role } from "../types.ts";
import { randomToken, sha256hex } from "../server/crypto.ts";
import { HttpError } from "../server/util.ts";
import { cfAccessConfig, deleteServiceToken, listServiceTokens, mintServiceToken, refreshServiceToken, serviceClientOf, tokenPrefix, type CfAccessConfig } from "../server/cf-access.ts";
import type { Db } from "../../db/index.ts";
import * as access from "../../data/access/index.ts";
import * as runners from "../../data/runners/index.ts";
import * as jobs from "../../data/jobs/index.ts";

const DAY = 86_400_000;
export const MCP_TOKEN_TTL = 90 * DAY;
/** A connector token that may send commands lasts as long as an operator's dashboard session at most (OPERATOR_SESSION_MAX). */
export const MCP_ANSWER_TOKEN_TTL = 7 * DAY;
/** A Task Runner credential lasts this long after its last use, whatever its scopes. */
export const RUNNER_TOKEN_TTL = 90 * DAY;
/** Live Connector tokens per login. */
export const MCP_TOKENS_PER_LOGIN = access.TOKENS_PER_LOGIN.connector;
/** Live Task Runner credentials per login. */
export const RUNNERS_PER_LOGIN = access.TOKENS_PER_LOGIN.runner;
export const MCP_TOKEN_PREFIX = "acmcp_";
export const RUNNER_TOKEN_PREFIX = "acrun_";
const LABEL_MAX = 60;

export type TokenKind = "connector" | "runner";
export type McpTokenRow = { id: number; label: string | null; kind: TokenKind; /** A restricted Task Runner (src/remote/restricted.ts): connected from Discord, with no scope. */ restricted: boolean; canAnswer: boolean; /** A runner credential may also use /mcp; true for every connector. */ canAgent: boolean; /** Equal to `kind === "runner"`: the credential may claim model calls in the user-local inference mode (src/remote/). */ canRun: boolean; createdAt: string; lastUsedAt: string | null; expiresAt: string; /** It still takes a bearer token: not (only) a Cloudflare Access service token yet. */ bearer: boolean };
/**
 * The login's workspaces permission (the MCP Connector's workspace tools): `granted` by an operator, `default` for operators and
 * maintainers an operator added whose permission no operator turned off, `off` when one did, null for a viewer or a maintainer
 * added by GitHub write access (`source` github) without a grant.
 */
export function workspacesPermission(r: { role: Role | null; source?: string | null; workspaces: number | null; workspaces_off: number | null }): "granted" | "default" | "off" | null {
  if (Number(r.workspaces) === 1) return "granted";
  if (Number(r.workspaces_off) === 1) return "off";
  return r.role === "operator" || (r.role === "maintainer" && !r.source) ? "default" : null;
}

/**
 * `canAnswer`: the credential may send commands, while `role` may act at the time of the call. `canAgent`: the credential may use /mcp (always for a connector).
 */
/** `taskRunner`: a runner credential that is a Task Runner (taskRunnerOf), not a CLI login; false for a connector. */
export type McpCaller = { tokenId: number; login: string; role: Role; /** A maintainer by GitHub write access (access.source `github`). */ auto: boolean; canAnswer: boolean; canAgent: boolean; mayUseWorkspaces: boolean; kind: TokenKind; taskRunner: boolean; expiresAt: string };

/**
 * A restricted Task Runner's credential (src/remote/restricted.ts): its own caller type, with no role and no scope. Only the Task
 * Runner's claim and status routes take it; the dashboard API, MCP and the command routes refuse it.
 */
export type RestrictedCaller = { kind: "restricted"; tokenId: number; login: string; discordUser: string; expiresAt: string };

/** Whether a caller is a restricted Task Runner's. */
export const isRestricted = (c: McpCaller | RestrictedCaller): c is RestrictedCaller => c.kind === "restricted";

type Raw = Pick<access.McpTokenRow, "id" | "label" | "kind" | "can_answer" | "can_agent" | "can_run" | "created_at" | "last_used_at" | "expires_at" | "restricted" | "token_hash" | "cf_client_hash">;
const toRow = (r: Raw): McpTokenRow =>
  ({ id: Number(r.id), label: r.label, kind: r.kind as TokenKind, restricted: Number(r.restricted) === 1, canAnswer: Number(r.can_answer) === 1, canAgent: r.kind === "connector" || Number(r.can_agent) === 1, canRun: Number(r.can_run) === 1, createdAt: r.created_at, lastUsedAt: r.last_used_at, expiresAt: r.expires_at, bearer: !r.cf_client_hash || r.cf_client_hash !== r.token_hash });

/** A label as shown: control characters become spaces, trimmed, at most LABEL_MAX characters; null when empty. */
export function cleanLabel(raw: unknown): string | null {
  if (raw !== undefined && raw !== null && typeof raw !== "string") throw new HttpError(400, "label must be a string");
  return (raw ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, LABEL_MAX) || null;
}

/** The login's live tokens of one kind, or of both, newest first. */
export async function listTokens(db: Db, login: string, kind?: TokenKind): Promise<McpTokenRow[]> {
  return (await access.listTokens(db, login, kind)).map(toRow);
}

export type Scopes = { agent: boolean; answer: boolean };

/** The token that makes another: its id and expiry cap the new token's. */
export type TokenParent = { id: number; expiresAt: string };

/** When a new credential of `kind` ends: its lifetime, never past the token that made it. */
const endsAt = (kind: TokenKind, scopes: Scopes, parent: TokenParent | null): number =>
  Math.min(Date.now() + (kind === "runner" ? RUNNER_TOKEN_TTL : scopes.answer ? MCP_ANSWER_TOKEN_TTL : MCP_TOKEN_TTL), parent ? Date.parse(parent.expiresAt) : Infinity);

async function insert(db: Db, login: string, hash: string, label: string | null, kind: TokenKind, scopes: Scopes, machine: string | null, helperVersion: string | null = null, parent: TokenParent | null = null, cfTokenId: string | null = null, ends = endsAt(kind, scopes, parent)): Promise<McpTokenRow> {
  const row = await db.write(async () => {
    const added = await access.addToken(db, { login, hash, label, kind, scopes: { canAnswer: scopes.answer, canAgent: scopes.agent }, expiresAt: new Date(ends).toISOString(), parentId: parent?.id ?? null, taskRunner: kind === "runner", cfTokenId });
    // The helper row carries the machine the device login reported, so it is known before the first status report.
    if (added && machine) await runners.addHelper(db, { tokenId: Number(added.id), login, machine: JSON.parse(machine) as runners.Machine, helperVersion });
    return added;
  });
  if (!row) throw new HttpError(409, kind === "runner" ? `you have ${RUNNERS_PER_LOGIN} Task Runners; remove one first` : `you have ${MCP_TOKENS_PER_LOGIN} tokens; revoke one first`);
  return toRow(row);
}

/** A Cloudflare service token's pair, as the agent sends it (CF-Access-Client-Id, CF-Access-Client-Secret). */
export type ServiceCredential = { clientId: string; clientSecret: string };

/**
 * A new credential. `token` is what its user is given: the older bearer token, or with Cloudflare Access configured the service
 * token's client id and secret separated by a space (what `autocraft login --stdin` reads); `service` is then that pair.
 */
export type NewCredential = { row: McpTokenRow; token: string; service?: ServiceCredential };

/**
 * A new credential for `login`; the secret is returned once and never stored. Connectors are made on the Connect page, Task
 * Runners on the Connect page, in Discord or by the server CLI. The caller checks who may make an answering credential.
 * `canAgent` applies to runners only. With Cloudflare Access configured the credential is a service token that lasts as long.
 */
export async function createToken(db: Db, login: string, rawLabel: unknown, opts: { kind?: TokenKind; canAnswer?: boolean; canAgent?: boolean; parent?: TokenParent } = {}, cf: CfAccessConfig | null = cfAccessConfig()): Promise<NewCredential> {
  const kind = opts.kind ?? "connector";
  const label = cleanLabel(rawLabel);
  const scopes = { agent: opts.canAgent === true, answer: opts.canAnswer === true };
  const parent = opts.parent ?? null;
  if (!cf) {
    const token = `${kind === "runner" ? RUNNER_TOKEN_PREFIX : MCP_TOKEN_PREFIX}${randomToken(32)}`;
    return { token, row: await insert(db, login, sha256hex(token), label, kind, scopes, null, null, parent) };
  }
  const ends = endsAt(kind, scopes, parent);
  const minted = await mintServiceToken(cf, kind, ends - Date.now());
  try {
    const row = await insert(db, login, sha256hex(minted.clientId), label, kind, scopes, null, null, parent, minted.id, ends);
    return { token: `${minted.clientId} ${minted.clientSecret}`, service: { clientId: minted.clientId, clientSecret: minted.clientSecret }, row };
  } catch (e) {
    await deleteServiceToken(cf, minted.id).catch(() => {});
    throw e;
  }
}

/** The runner credential a device login approved: the runner holds the value, only `hash` arrives here. `machine` is its JSON. */
export async function addRunnerToken(db: Db, login: string, hash: string, label: string | null, machine: string | null, scopes: Scopes, helperVersion: string | null = null): Promise<McpTokenRow> {
  return await insert(db, login, hash, label, "runner", scopes, machine, helperVersion);
}

/** Sets the scopes of one of the login's runners; false when it has no such runner. The caller checks who may grant `answer`. */
export async function setRunnerScopes(db: Db, login: string, id: number, scopes: Scopes): Promise<boolean> {
  return await access.setRunnerScopes(db, login, id, { canAgent: scopes.agent, canAnswer: scopes.answer });
}

/** Revokes one of the login's own credentials of `kind`; false when it has no such credential. */
export async function revokeToken(db: Db, login: string, id: number, kind: TokenKind): Promise<boolean> {
  return await db.write(async () => {
    const gone = await access.revokeToken(db, login, id, kind);
    if (gone) await runners.removeHelpers(db, [id]);
    return gone;
  });
}

/** Ends every token of a login (it left the access list). Their helper rows go with `runners.deleteOrphanHelpers`. */
export async function endTokens(db: Db, login: string): Promise<number> {
  return await access.endTokens(db, [login]);
}

/** Ends a login's answering connector tokens and takes answering from its runners (its role was lowered); the rest stay. */
export const endAnswerTokens = access.endAnswerTokens;

/** Every login's live tokens, for operators on the Access page. */
export async function listAllTokens(db: Db): Promise<(McpTokenRow & { login: string })[]> {
  return (await access.listAllTokens(db)).map((r) => ({ ...toRow(r), login: r.login }));
}

/**
 * Revokes any login's credential by id (an operator's action); its login and kind, or null when there is none. A restricted Task
 * Runner's goes with its user's stored posting authorization (src/remote/restricted.ts dropPostingAuthorization), which the caller
 * removes once this returns `restricted`.
 */
export async function revokeAnyToken(db: Db, id: number): Promise<{ login: string; kind: TokenKind; restricted: boolean } | null> {
  return await db.write(async () => {
    const gone = await access.revokeAnyToken(db, id);
    if (gone) await runners.removeHelpers(db, [id]);
    return gone as { login: string; kind: TokenKind; restricted: boolean } | null;
  });
}

/**
 * The caller a bearer credential stands for, or null when it is unknown, expired, its prefix does not fit its kind, or its
 * login is off the access list or its role does not count now (access.roleLive). A runner credential's expiry moves on with each use. A restricted Task Runner's credential is a
 * RestrictedCaller (with no role, whatever the access list says of its login) while the Discord account that connected it stays
 * linked; every route but the Task Runner's claim and status refuses it.
 */
export async function loadToken(db: Db, token: string | undefined): Promise<McpCaller | RestrictedCaller | null> {
  if (!token || token.length > 200) return null;
  const prefix = token.startsWith(RUNNER_TOKEN_PREFIX) ? "runner" : token.startsWith(MCP_TOKEN_PREFIX) ? "connector" : null;
  if (!prefix) return null;
  return await callerOfHash(db, sha256hex(token), prefix);
}

/**
 * The caller of a request: the service token Access checked (its Cf-Access-Jwt-Assertion), else the older bearer token. A
 * request with an Access JWT that does not check out is refused, whatever bearer it also sends.
 */
export async function callerOfRequest(db: Db, headers: { "cf-access-jwt-assertion"?: string | string[]; authorization?: string | string[] }, cf: CfAccessConfig | null = cfAccessConfig()): Promise<McpCaller | RestrictedCaller | null> {
  const one = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v);
  const jwt = one(headers["cf-access-jwt-assertion"]);
  if (cf && jwt) {
    const clientId = await serviceClientOf(cf, jwt).catch(() => null);
    return clientId ? await callerOfHash(db, sha256hex(clientId), null) : null;
  }
  return await loadToken(db, /^Bearer\s+(\S+)$/i.exec(one(headers.authorization) ?? "")?.[1]);
}

/** The caller of a credential's hash; `prefix` is the bearer token's kind (null for a service token, whose row says it). */
async function callerOfHash(db: Db, hash: string, prefix: TokenKind | null): Promise<McpCaller | RestrictedCaller | null> {
  const by = prefix === null ? "cf_client_hash" : "token_hash";
  if (prefix !== "connector") {
    const restricted = await access.loadRestrictedCaller(db, hash, by);
    if (restricted) return { kind: "restricted", tokenId: restricted.id, login: restricted.login, discordUser: restricted.discordUser, expiresAt: restricted.expiresAt };
  }
  const row = await access.loadCaller(db, hash, by);
  if (!row || !row.role) return null;
  // Runner credentials from before the split carry the connector prefix.
  if (prefix === "runner" && row.kind !== "runner") return null;
  // A service token's row is found by its client id alone; one that is not ours (no cf_token_id) is no credential.
  if (prefix === null && !row.cf_token_id) return null;
  return { tokenId: Number(row.id), login: row.login, role: row.role, auto: row.source === "github", canAnswer: Number(row.can_answer) === 1, canAgent: row.kind === "connector" || Number(row.can_agent) === 1, mayUseWorkspaces: ["granted", "default"].includes(workspacesPermission(row) ?? ""), kind: row.kind as TokenKind, taskRunner: row.kind === "runner" && runners.taskRunnerOf(row), expiresAt: row.expires_at };
}

/**
 * Ended credentials, and device logins an hour past their expiry, which their runner has had time to poll for the outcome. Returns the
 * logins of the restricted Task Runner credentials that went (their posting authorization goes with them: dropPostingAuthorization).
 */
export async function pruneTokens(db: Db): Promise<string[]> {
  return await access.pruneTokens(db, Date.now());
}

/**
 * A service token is deleted only this long after it was made, so the sweep never takes one whose row is being written: the row
 * is inserted right after the mint, in one write far shorter than this. One whose creation time Cloudflare does not give is kept.
 */
const SWEEP_GRACE_MS = 15 * 60_000;
/** A Task Runner's service token is refreshed once it has less than this left and its credential lives longer. */
const REFRESH_WITHIN_MS = 30 * DAY;

/**
 * Brings Cloudflare's service tokens in line with the credentials (hourly, with pruneTokens): deletes the ones this instance made
 * whose credential is gone (revoked, removed with its login, expired), and refreshes a Task Runner's whose credential has outlived
 * it (a runner's expiry moves on with use). A revoked credential is refused at once anyway: its row is gone. A Cloudflare error on
 * one token is counted and the sweep goes on with the next; `lastError` is the last error's text, which never holds a secret.
 */
export async function syncServiceTokens(db: Db, cf: CfAccessConfig | null = cfAccessConfig(), nowMs = Date.now()): Promise<{ deleted: number; refreshed: number; failed: number; lastError: string | null }> {
  if (!cf) return { deleted: 0, refreshed: 0, failed: 0, lastError: null };
  const live = new Map((await access.listServiceTokenRows(db)).map((r) => [r.cfTokenId, Date.parse(r.expiresAt)]));
  let deleted = 0, refreshed = 0, failed = 0;
  let lastError: string | null = null;
  const ours = tokenPrefix(cf);
  for (const t of await listServiceTokens(cf)) {
    const ends = live.get(t.id);
    const cfEnds = t.expiresAt ? Date.parse(t.expiresAt) : Infinity;
    try {
      if (ends === undefined) {
        if (!t.name.startsWith(ours) || !t.createdAt || !(nowMs - Date.parse(t.createdAt) >= SWEEP_GRACE_MS)) continue;
        await deleteServiceToken(cf, t.id);
        deleted++;
      } else if (cfEnds < ends && cfEnds - nowMs < REFRESH_WITHIN_MS) {
        await refreshServiceToken(cf, t.id);
        refreshed++;
      }
    } catch (e) {
      failed++;
      lastError = (e as Error).message;
      console.error(`service token sweep: ${ends === undefined ? "deleting" : "refreshing"} ${t.id} failed: ${lastError}`);
    }
  }
  return { deleted, refreshed, failed, lastError };
}

/** One sweep with its outcome stored for /healthz/checks (shared by the replicas): a sweep that cannot even list the tokens counts as one failure. */
export async function runServiceTokenSweep(db: Db, cf: CfAccessConfig | null = cfAccessConfig(), nowMs = Date.now()): Promise<void> {
  if (!cf) return;
  let r: { failed: number; lastError: string | null };
  try { r = await syncServiceTokens(db, cf, nowMs); }
  catch (e) {
    r = { failed: 1, lastError: (e as Error).message };
    console.error(`service token sweep: ${r.lastError}`);
  }
  const at = new Date(nowMs).toISOString();
  const prev = await jobs.loadServiceTokenSweepMark(db);
  await jobs.saveServiceTokenSweepMark(db, { at, okAt: r.failed ? prev?.okAt ?? null : at, failed: r.failed, lastError: r.lastError?.slice(0, 300) ?? null });
}

/** A Task Runner whose service token reply was lost is offered another this long after the last. */
export const UPGRADE_RETRY_MS = 10 * 60_000;

/**
 * Moves a Task Runner that still calls with a bearer token onto a service token (its status report asks, `credentialUpgrade`): mints
 * one for the same credential and returns it, once; the runner stores it and calls with it from then on. Its bearer token works
 * until that first call (access.retireBearer), so a reply that never arrives costs nothing: a report UPGRADE_RETRY_MS later mints
 * another, and the sweep deletes the one lost. Null without Cloudflare Access or for a credential that is not a runner's.
 */
export async function upgradeRunner(db: Db, caller: McpCaller | RestrictedCaller, cf: CfAccessConfig | null = cfAccessConfig(), nowMs = Date.now()): Promise<ServiceCredential | null> {
  if (!cf || (caller.kind !== "runner" && caller.kind !== "restricted")) return null;
  // One offer per UPGRADE_RETRY_MS: overlapping reports never hand out two tokens of which the server keeps only one.
  const offerBefore = nowMs - UPGRADE_RETRY_MS;
  if (!await access.mayOfferServiceToken(db, caller.tokenId, offerBefore)) return null;
  const minted = await mintServiceToken(cf, caller.kind === "restricted" ? "restricted" : "runner", RUNNER_TOKEN_TTL);
  if (!await access.setServiceToken(db, caller.tokenId, minted.id, sha256hex(minted.clientId), false, offerBefore)) {
    await deleteServiceToken(cf, minted.id).catch(() => {});
    return null;
  }
  return { clientId: minted.clientId, clientSecret: minted.clientSecret };
}

/**
 * Replaces one of the login's MCP Connector tokens that still takes a bearer token with a service token on the same credential,
 * ending the bearer token at once; the person puts the new headers in their agent. Null when it has no such token.
 */
export async function replaceToken(db: Db, login: string, id: number, cf: CfAccessConfig | null = cfAccessConfig()): Promise<{ service: ServiceCredential; row: McpTokenRow } | null> {
  if (!cf) throw new HttpError(409, "this server does not issue Cloudflare Access service tokens");
  const row = (await listTokens(db, login, "connector")).find((t) => t.id === id);
  if (!row) return null;
  if (!row.bearer) throw new HttpError(409, "this token is a service token already");
  const minted = await mintServiceToken(cf, "connector", Date.parse(row.expiresAt) - Date.now());
  if (!await access.setServiceToken(db, id, minted.id, sha256hex(minted.clientId), true)) {
    await deleteServiceToken(cf, minted.id).catch(() => {});
    throw new HttpError(409, "this token was replaced meanwhile");
  }
  return { service: { clientId: minted.clientId, clientSecret: minted.clientSecret }, row: { ...row, bearer: false } };
}

/** Live credentials that still take a bearer token and were used in the last 7 days: the operators' count of what is left to move. */
export const bearerStillUsed = async (db: Db): Promise<number> => await access.countBearerActive(db, Date.now() - 7 * DAY);
