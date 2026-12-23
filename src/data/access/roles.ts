// The access list (M03 access-a).
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import * as kx from "../../db/kx.ts";
import { freshConfig } from "../control/settings.ts";
import type { Config } from "../control/types.ts";
import { addAudit } from "../control/audit.ts";
import type { AccessRow, Login, RemovedSummary, Role } from "./types.ts";
import { roleLive } from "./permissions.ts";

/** Why a change to the access list was refused; `message` is the text the dashboard and the CLI show. */
export class AccessRefused extends Error {
  readonly reason: "exists" | "missing" | "last-operator";
  constructor(reason: AccessRefused["reason"], login: string) {
    super(reason === "exists" ? `${login} is already on the access list` : reason === "missing" ? `${login} is not on the access list` : "That would leave no operator. Add another operator first.");
    this.reason = reason;
  }
}

const RANK: Record<Role, number> = { viewer: 0, maintainer: 1, operator: 2 };

/** Every access row ordered by login without case. */
export async function listAccess(db: Db): Promise<AccessRow[]> {
  const q = queryDb(db);
  return await q.all(q.k.selectFrom("main.access").select(kx.cols("access")).$narrowType<{ role: Role }>().orderBy(kx.nocase(db, "login")));
}

/** Access rows by lower-cased login. */
export async function loadAccess(db: Db, logins: readonly Login[]): Promise<Map<string, AccessRow>> {
  const out = new Map<string, AccessRow>();
  if (!logins.length) return out;
  const q = queryDb(db);
  for (const part of kx.chunks(logins)) {
    for (const r of await q.all(q.k.selectFrom("main.access").select(kx.cols("access")).$narrowType<{ role: Role }>().where(kx.inList(db, "login", part, "citext")))) out.set(r.login.toLowerCase(), r);
  }
  return out;
}

/**
 * Logins an operator gave one of the roles. A `github` row is left out: GitHub's own author association already marks its comments
 * on the repos it may write, and it counts for nothing on the others.
 */
export async function loginsWithRole(db: Db, roles: readonly Role[]): Promise<Login[]> {
  if (!roles.length) return [];
  const q = queryDb(db);
  return (await q.all(q.k.selectFrom("main.access").select("login").where("role", "in", [...roles]).where("source", "is", null))).map((r) => r.login);
}

/** Number of operators. */
export async function countOperators(db: Db): Promise<number> {
  const q = queryDb(db);
  return Number((await q.get(q.k.selectFrom("main.access").select((eb) => eb.fn.countAll<number>().as("n")).where("role", "=", "operator")))!.n);
}

/** Insert guarded by `on conflict do nothing` (no row changed means already on the list), the end of the login's block and an audit row, in one `db.write`. */
export async function addLogin(db: Db, by: string, row: { login: Login; role: Role; note: string | null; githubId?: number | null }): Promise<void> {
  const q = queryDb(db);
  await db.write(async () => {
    const at = new Date().toISOString();
    const r = await q.run(q.k.insertInto("main.access").values({ login: row.login, role: row.role, added_by: by, added_at: at, note: row.note || null, github_id: row.githubId ?? null })
      .onConflict((oc) => oc.doNothing()));
    if (!r.changes) throw new AccessRefused("exists", row.login);
    const unblocked = Number((await q.run(q.k.deleteFrom("main.access_blocks").where((eb) => kx.ciEq(db, "login", eb.val(row.login))))).changes);
    await addAudit(db, [{ login: by, action: "access-add", target: row.login, details: { role: row.role, ...(unblocked ? { unblocked: true } : {}) }, at }]);
  });
}

/** Who adds and removes the rows GitHub write access decides (the audit's `login`). */
export const GITHUB_WRITE = "github-write";

/** Why a `github` row was removed: GitHub answered that it grants no write access any more, or the account was renamed. */
export type LapseReason = "no-write" | "renamed";

/**
 * Adds the login as a maintainer by GitHub write access (`source` github, bound to `githubId`), audited with the repos that
 * granted it; one `db.write`. "blocked" when an operator removed the login or the GitHub account under any login; "exists" when
 * the login is on the list already; "renamed" when an operator's row is bound to the same GitHub account under another login, so a
 * renamed account does not get past what an operator set for it. Every `github` row of the account under an earlier login is removed
 * in the same transaction (`moved`, whose workspaces the caller closes), also when the insert then finds the login added meanwhile.
 */
export async function addLoginByWrite(db: Db, row: { login: Login; githubId: number; repos: readonly string[] }): Promise<{ result: "added" | "blocked" | "exists" | "renamed"; moved: Login[] }> {
  const q = queryDb(db);
  return await db.write(async () => {
    const refused = (result: "blocked" | "exists" | "renamed", moved: Login[] = []) => ({ result, moved });
    if (await q.get(q.k.selectFrom("main.access_blocks").select("login")
      .where((eb) => eb.or([kx.ciEq(db, "login", eb.val(row.login)), eb("github_id", "=", row.githubId)])))) return refused("blocked");
    const others = await q.all(q.k.selectFrom("main.access").select(["login", "source"]).where("github_id", "=", row.githubId)
      .where((eb) => eb.not(kx.ciEq(db, "login", eb.val(row.login)))));
    if (others.some((o) => o.source !== "github")) return refused("renamed");
    const moved: Login[] = [];
    for (const o of others) if (await removeLogin(db, GITHUB_WRITE, o.login, { lapsed: "renamed" })) moved.push(o.login);
    const at = new Date().toISOString();
    const r = await q.run(q.k.insertInto("main.access").values({
      login: row.login, role: "maintainer", added_by: GITHUB_WRITE, added_at: at, note: null, github_id: row.githubId, source: "github", source_checked_at: at,
    }).onConflict((oc) => oc.doNothing()));
    if (!r.changes) return refused("exists", moved);
    await addAudit(db, [{ login: GITHUB_WRITE, action: "access-add", target: row.login, details: { role: "maintainer", source: "github", repos: [...row.repos] }, at }]);
    return { result: "added", moved };
  });
}

/** Records that GitHub confirmed the write access behind the login's `github` row just now. */
export async function confirmLoginByWrite(db: Db, login: Login): Promise<void> {
  const q = queryDb(db);
  await q.run(q.k.updateTable("main.access").set({ source_checked_at: new Date().toISOString() }).where((eb) => kx.ciEq(db, "login", eb.val(login))).where("source", "=", "github"));
}

/** Logins an operator removed, which GitHub write access does not add again, by login without case. */
export async function listAccessBlocks(db: Db): Promise<{ login: string; by: string; at: string }[]> {
  const q = queryDb(db);
  return await q.all(q.k.selectFrom("main.access_blocks").select(["login", "by", "at"]).orderBy(kx.nocase(db, "login")));
}

/**
 * Access rows by lower-cased login, for the checks that read the role alone (Discord, alerts, notes): a `github` row GitHub has not
 * confirmed within HOLD_MAX is left out, as if the login were not on the list, until a confirmed sign-in.
 */
export async function loadLiveAccess(db: Db, logins: readonly Login[]): Promise<Map<string, AccessRow>> {
  const now = Date.now();
  return new Map([...(await loadAccess(db, logins))].filter(([, r]) => roleLive(r, now)));
}

/** `github` rows GitHub last confirmed before `beforeIso` (or never), each with whether it still has a session. */
export async function unconfirmedLogins(db: Db, beforeIso: string): Promise<{ login: Login; sessions: boolean }[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.access").where("source", "=", "github")
    .where((eb) => eb.or([eb("source_checked_at", "is", null), eb("source_checked_at", "<", beforeIso)]))
    .select((eb) => ["login", eb.case().when("login", "in", eb.selectFrom("main.sessions").select("login")).then(1).else(0).end().as("sessions")]));
  return rows.map((r) => ({ login: r.login, sessions: Number(r.sessions) === 1 }));
}

/**
 * Ends the sessions (and cached permissions) of a `github` row whose write access GitHub has not confirmed for too long (since
 * `staleBefore` when given, read inside the transaction); the row stays, so a sign-in that GitHub confirms goes on with it. Audited
 * when a session ended; one `db.write`.
 */
export async function endUnconfirmedSessions(db: Db, login: Login, staleBefore?: string): Promise<number> {
  return await db.write(async () => {
    const q = queryDb(db);
    const row = await q.get(q.k.selectFrom("main.access").select("source_checked_at").where((eb) => kx.ciEq(db, "login", eb.val(login))).where("source", "=", "github"));
    if (!row || (staleBefore && row.source_checked_at !== null && row.source_checked_at >= staleBefore)) return 0;
    const sessions = await endLoginSessions(db, login);
    if (sessions) await addAudit(db, [{ login: GITHUB_WRITE, action: "session-revoke", target: login, details: { reason: "unconfirmed", sessions } }]);
    return sessions;
  });
}

/** Deletes the login's cached permissions and sessions; the number of sessions ended. */
async function endLoginSessions(db: Db, login: string): Promise<number> {
  const q = queryDb(db);
  await q.run(q.k.deleteFrom("main.repo_permissions").where((eb) => kx.ciEq(db, "login", eb.val(login))));
  return Number((await q.run(q.k.deleteFrom("main.sessions").where((eb) => kx.ciEq(db, "login", eb.val(login))))).changes);
}

/** Drops the login's GitHub App user token and queues its revocation; whether a row existed. */
async function dropLoginUserTokens(db: Db, login: string): Promise<boolean> {
  const q = queryDb(db);
  const rows = await q.all(q.k.deleteFrom("main.user_tokens").where((eb) => kx.ciEq(db, "login", eb.val(login))).returning("token_enc"));
  if (!rows.length) return false;
  const queued_at = new Date().toISOString();
  await q.run(q.k.insertInto("main.user_token_revocations").values(rows.map((r) => ({ login, token_enc: r.token_enc, queued_at, kind: "grant" }))));
  return true;
}

/** Org setup links are an operator's: they end when their creator stops being one. */
async function endLoginSetupLinks(db: Db, login: string): Promise<number> {
  const q = queryDb(db);
  return Number((await q.run(q.k.updateTable("main.github_setup_links").set({ revoked_at: new Date().toISOString() })
    .where((eb) => kx.ciEq(db, "created_by", eb.val(login))).where("revoked_at", "is", null).where("used_at", "is", null))).changes);
}

async function keepAnOperator(db: Db, row: AccessRow): Promise<void> {
  if (row.role === "operator" && await countOperators(db) <= 1) throw new AccessRefused("last-operator", row.login);
}

async function rowOf(db: Db, login: string): Promise<AccessRow> {
  const q = queryDb(db);
  const row = await q.get(q.k.selectFrom("main.access").select(kx.cols("access")).$narrowType<{ role: Role }>().where((eb) => kx.ciEq(db, "login", eb.val(login))));
  if (!row) throw new AccessRefused("missing", login);
  return row;
}

/**
 * Deletes the login and its permissions, sessions, tokens, user tokens, Discord links and codes, ends its setup links, audits; one `db.write`.
 * `keepOperator` is read inside the transaction. An operator's removal (`block`) also blocks the login, so GitHub write access does not add
 * it again. `lapsed`: only a `github` row is removed (null otherwise), as GITHUB_WRITE, for the reason given: GitHub answered that it
 * grants no write access on any tracked repo, or the account signed in under a new login.
 */
export async function removeLogin(db: Db, by: string, login: Login, o?: { keepOperator?: boolean; block?: boolean }): Promise<RemovedSummary>;
export async function removeLogin(db: Db, by: typeof GITHUB_WRITE, login: Login, o: { lapsed: LapseReason }): Promise<RemovedSummary | null>;
export async function removeLogin(db: Db, by: string, login: Login, o?: { keepOperator?: boolean; block?: boolean; lapsed?: LapseReason }): Promise<RemovedSummary | null> {
  const q = queryDb(db);
  return await db.write(async () => {
    const row = await rowOf(db, login).catch((e: unknown) => { if (o?.lapsed && e instanceof AccessRefused) return null; throw e; });
    if (!row || (o?.lapsed && row.source !== "github")) return null;
    if (o?.keepOperator) await keepAnOperator(db, row);
    await q.run(q.k.deleteFrom("main.access").where((eb) => kx.ciEq(db, "login", eb.val(row.login))));
    const sessions = await endLoginSessions(db, row.login);
    // Re-adding the login later must not bring its old agent tokens back.
    const tokens = Number((await q.run(q.k.deleteFrom("main.mcp_tokens").where((eb) => kx.ciEq(db, "login", eb.val(row.login))))).changes);
    const userTokens = Number(await dropLoginUserTokens(db, row.login));
    // A linked Discord account acts as the login; the delete trigger takes the alert opt-ins with the links.
    const links = Number((await q.run(q.k.deleteFrom("main.discord_links").where((eb) => kx.ciEq(db, "login", eb.val(row.login))))).changes);
    await q.run(q.k.deleteFrom("main.discord_link_codes").where((eb) => kx.ciEq(db, "login", eb.val(row.login))));
    const setupLinks = await endLoginSetupLinks(db, row.login);
    if (o?.block) {
      const at = new Date().toISOString();
      await q.run(q.k.insertInto("main.access_blocks").values({ login: row.login, github_id: row.github_id, by, at })
        .onConflict((oc) => oc.column("login").doUpdateSet({ github_id: row.github_id, by, at })));
    }
    await addAudit(db, [{ login: by, action: "access-remove", target: row.login, details: { role: row.role, ...(row.source ? { source: row.source } : {}), ...(o?.lapsed ? { reason: o.lapsed } : {}), ...(o?.block ? { blocked: true } : {}), sessions, ...(tokens ? { mcpTokens: tokens } : {}), ...(userTokens ? { userTokens } : {}), ...(links ? { discordLinks: links } : {}), ...(setupLinks ? { setupLinks } : {}) } }]);
    return { login: row.login, role: row.role, sessions, tokens, userTokens, links };
  });
}

/** What an operator's write to a row sets besides its own change: the row becomes the operator's, kept whatever GitHub grants. */
const MADE_OPERATORS = { source: null, source_checked_at: null } as const;

/**
 * Sets the role (returns the stored login's spelling) and makes the row an operator's: a `github` row keeps it whatever GitHub grants.
 * A change also deletes cached permissions and sessions and drops user tokens, a demotion ends answer tokens, and a role below operator
 * ends setup links; one `db.write`.
 */
export async function setRole(db: Db, by: string, login: Login, role: Role, o?: { keepOperator?: boolean }): Promise<{ changed: boolean; login: string }> {
  const q = queryDb(db);
  return await db.write(async () => {
    const row = await rowOf(db, login);
    if (row.role === role && row.source === null) return { changed: false, login: row.login };
    if (row.role === role) {
      await q.run(q.k.updateTable("main.access").set(MADE_OPERATORS).where((eb) => kx.ciEq(db, "login", eb.val(row.login))));
      await addAudit(db, [{ login: by, action: "access-role", target: row.login, details: { from: row.role, to: role, source: row.source } }]);
      return { changed: true, login: row.login };
    }
    if (o?.keepOperator) await keepAnOperator(db, row);
    await q.run(q.k.updateTable("main.access").set({ role, ...MADE_OPERATORS }).where((eb) => kx.ciEq(db, "login", eb.val(row.login))));
    const sessions = await endLoginSessions(db, row.login);
    // A lowered role ends the login's answering tokens: they would work again if the login is promoted again.
    let answerTokens = 0;
    if (RANK[role] < RANK[row.role]) {
      answerTokens = Number((await q.run(q.k.deleteFrom("main.mcp_tokens").where((eb) => kx.ciEq(db, "login", eb.val(row.login))).where("can_answer", "=", 1).where("kind", "=", "connector"))).changes)
        + Number((await q.run(q.k.updateTable("main.mcp_tokens").set({ can_answer: 0 }).where((eb) => kx.ciEq(db, "login", eb.val(row.login))).where("can_answer", "=", 1).where("kind", "=", "runner"))).changes);
    }
    const userTokens = Number(await dropLoginUserTokens(db, row.login));
    const setupLinks = role === "operator" ? 0 : await endLoginSetupLinks(db, row.login);
    await addAudit(db, [{ login: by, action: "access-role", target: row.login, details: { from: row.role, to: role, ...(row.source ? { source: row.source } : {}), sessions, ...(answerTokens ? { answerTokens } : {}), ...(userTokens ? { userTokens } : {}), ...(setupLinks ? { setupLinks } : {}) } }]);
    return { changed: true, login: row.login };
  });
}

/**
 * Grants the login's workspaces permission (`workspaces` 1) or turns it off (`workspaces_off` 1, which also takes away the
 * operators' and maintainers' default), audited; false when the row already says so. A change makes the row an operator's
 * (MADE_OPERATORS). One `db.write`.
 */
export async function setWorkspaces(db: Db, by: string, login: Login, on: boolean): Promise<{ changed: boolean; login: string }> {
  const q = queryDb(db);
  return await db.write(async () => {
    const row = await rowOf(db, login);
    const want = on ? { workspaces: 1, workspaces_off: 0 } : { workspaces: 0, workspaces_off: 1 };
    if (Number(row.workspaces) === want.workspaces && Number(row.workspaces_off) === want.workspaces_off) return { changed: false, login: row.login };
    await q.run(q.k.updateTable("main.access").set({ ...want, ...MADE_OPERATORS }).where((eb) => kx.ciEq(db, "login", eb.val(row.login))));
    await addAudit(db, [{ login: by, action: "access-workspaces", target: row.login, details: { on, ...(row.source ? { source: row.source } : {}) } }]);
    return { changed: true, login: row.login };
  });
}

/** An operator's per-login limits of agents: live workspaces (`agent_workspaces_max`) and build pods at once (`agent_build_slots_max`); null: the instance setting. */
export type AgentLimits = { workspaces: number | null; builds: number | null };
const LIMIT_COLUMN = { workspaces: "agent_workspaces_max", builds: "agent_build_slots_max" } as const;
const limitOf = (v: number | string | null): number | null => (v === null ? null : Number(v));

/**
 * Sets the login's per-login limits of agents (only the fields given; null clears one), audited as `access-agent-limits` with
 * what each was and is; nothing is written or audited when nothing changes. A change makes the row an operator's (MADE_OPERATORS).
 * The caller checks the values. One `db.write`.
 */
export async function setAgentLimits(db: Db, by: string, login: Login, limits: Partial<AgentLimits>, o?: { via?: string }): Promise<{ changed: boolean; login: string; limits: AgentLimits }> {
  const q = queryDb(db);
  return await db.write(async () => {
    const row = await rowOf(db, login);
    const was: AgentLimits = { workspaces: limitOf(row.agent_workspaces_max), builds: limitOf(row.agent_build_slots_max) };
    const now: AgentLimits = { workspaces: limits.workspaces === undefined ? was.workspaces : limits.workspaces, builds: limits.builds === undefined ? was.builds : limits.builds };
    if (now.workspaces === was.workspaces && now.builds === was.builds) return { changed: false, login: row.login, limits: was };
    await q.run(q.k.updateTable("main.access").set({ agent_workspaces_max: now.workspaces, agent_build_slots_max: now.builds, ...MADE_OPERATORS }).where((eb) => kx.ciEq(db, "login", eb.val(row.login))));
    await addAudit(db, [{ login: by, action: "access-agent-limits", target: row.login, details: { from: was, to: now, ...(row.source ? { source: row.source } : {}), ...(o?.via ? { via: o.via } : {}) } }]);
    return { changed: true, login: row.login, limits: now };
  });
}

/** The operators' per-login limits of one kind by lower-cased login, for the logins that have one (only `login`'s when given). */
export async function loadAgentLimitOverrides(db: Db, which: keyof AgentLimits, login?: Login): Promise<Map<string, number>> {
  const q = queryDb(db);
  const col = LIMIT_COLUMN[which];
  let query = q.k.selectFrom("main.access").select(["login", "agent_workspaces_max", "agent_build_slots_max"]).where(col, "is not", null);
  if (login !== undefined) query = query.where((eb) => kx.ciEq(db, "login", eb.val(login)));
  const out = new Map<string, number>();
  for (const r of await q.all(query)) {
    const v = limitOf(r[col]);
    if (v !== null) out.set(r.login.toLowerCase(), v);
  }
  return out;
}

/** Compare-and-set of `github_id` where it is null; one read only when nothing changed. */
export async function bindGithubId(db: Db, login: Login, id: number): Promise<"ok" | "bound" | "mismatch"> {
  const q = queryDb(db);
  const r = await q.run(q.k.updateTable("main.access").set({ github_id: id }).where((eb) => kx.ciEq(db, "login", eb.val(login))).where("github_id", "is", null));
  if (r.changes) return "bound";
  const row = await q.get(q.k.selectFrom("main.access").select("github_id").where((eb) => kx.ciEq(db, "login", eb.val(login))));
  return row && row.github_id !== null && Number(row.github_id) === id ? "ok" : "mismatch";
}

/** The access row, only while it is bound to that GitHub id. */
export async function actorOf(db: Db, login: Login, githubId: number): Promise<AccessRow | null> {
  const q = queryDb(db);
  const row = await q.get(q.k.selectFrom("main.access").select(kx.cols("access")).$narrowType<{ role: Role }>().where((eb) => kx.ciEq(db, "login", eb.val(login))));
  return row && row.github_id !== null && Number(row.github_id) === githubId ? row : null;
}

/** The app bot logins (bare slug and `<slug>[bot]` of the registered app and every slug seen) plus the box login, lower case. */
export async function loadOwnLogins(db: Db): Promise<Set<string>> {
  const q = queryDb(db);
  const [app, cfg] = await db.together(() => Promise.all([
    q.get(q.k.selectFrom("main.github_app").select("slug").where("id", "=", 1)),
    freshConfig(db, ["pipeline_login", "app_slugs"]),
  ]));
  return ownLoginsOf(cfg, app?.slug ?? null);
}

/** loadOwnLogins from the settings and the installed app's slug. */
export function ownLoginsOf(cfg: Pick<Config, "pipelineLogin" | "appSlugs">, appSlug: string | null): Set<string> {
  const out = new Set<string>();
  if (cfg.pipelineLogin) out.add(cfg.pipelineLogin.toLowerCase());
  for (const s of [...cfg.appSlugs, ...(appSlug ? [appSlug] : [])]) out.add(s.toLowerCase()).add(`${s.toLowerCase()}[bot]`);
  return out;
}
