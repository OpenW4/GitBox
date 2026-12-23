// Dashboard access by GitHub write access: a login that is not on the access list and that GitHub grants write, maintain or
// admin on a tracked repo signs in as a maintainer (access.source `github`). The grant lapses once GitHub grants write on no
// tracked repo: read again at each sign-in and, while a session is used, once its last confirmation is PERM_READ_TTL old. A grant
// GitHub has not confirmed for HOLD_MAX ends its sessions (here, or by the periodic sweep, src/access.ts sweepUnconfirmed) and its
// role counts for nothing (access.loadLiveAccess); the row stays until GitHub answers that it grants no write.
// Rows an operator set always win: a role change makes the row theirs, and a login or GitHub account an operator removed is blocked.
import type { Db } from "../../db/index.ts";
import * as access from "../../data/access/index.ts";
import { HOLD_MAX, type AccessRow } from "../../data/access/index.ts";
import { loadTrackedRepos } from "../../data/control/index.ts";
import { loadRepos } from "../../data/mirror/index.ts";
import { knownOwner } from "../../owners.ts";
import { addLoginByWrite, getAccess, removeLapsed } from "../../access.ts";
import type { TokenBox } from "./crypto.ts";
import { WRITE_PERMISSIONS, type GithubUser, type Permission, type Provider } from "./provider.ts";
import { accessToken, PERM_READ_TTL, type Session } from "./sessions.ts";

/**
 * What GitHub says of the token's write access to the tracked repos: `write` on at least one (with the permissions read), `none` on
 * every one, `unknown` when it grants none of those it answered for but some went unread, `failed` when it did not answer at all.
 */
type Grant = { kind: "write" | "none" | "unknown"; perms: Map<string, Permission> } | { kind: "failed" | "unauthorized" };

/**
 * `app`: the token is a GitHub App user token, which sees private repos, so a private repo its listing leaves out is read on its
 * own. A sign-in token of the box identity asks for no scopes and sees public repos only: a private repo can grant it nothing.
 */
async function readGrant(db: Db, provider: Provider, token: string, who: string, app: boolean): Promise<Grant> {
  const tracked = [...(await loadTrackedRepos(db)).keys()];
  if (!tracked.length) return { kind: "none", perms: new Map() };
  let perms: Map<string, Permission> | "unauthorized";
  try {
    const repos = await loadRepos(db, { names: tracked });
    const readAlone = app ? new Set(tracked.filter((r) => repos.get(r)?.visibility?.toLowerCase() !== "public")) : new Set<string>();
    perms = await provider.permissions(token, tracked, readAlone);
  } catch (e) {
    console.error(`write check ${who}: ${(e as Error).message}`);
    return { kind: "failed" };
  }
  if (perms === "unauthorized") return { kind: "unauthorized" };
  if ([...perms.values()].some((p) => WRITE_PERMISSIONS.has(p))) return { kind: "write", perms };
  return { kind: tracked.some((r) => knownOwner(r) && !perms.has(r)) ? "unknown" : "none", perms };
}

/** Caches the permissions read for the login (as repo_permissions, like every permission check) and answers the repos it may write. */
async function saveWrites(db: Db, login: string, perms: Map<string, Permission>): Promise<string[]> {
  const checkedAt = new Date().toISOString();
  await access.savePermissions(db, [...perms].map(([repo, permission]) => ({ login, repo, permission, checkedAt })));
  return [...perms].filter(([, p]) => WRITE_PERMISSIONS.has(p)).map(([r]) => r).sort();
}

/** Whether GitHub confirmed the grant within HOLD_MAX of `nowMs`. */
const confirmedWithin = (checkedAt: string | null | undefined, nowMs: number): boolean => !!checkedAt && nowMs - Date.parse(checkedAt) < HOLD_MAX;

export type SignInAccess = { ok: true; row: AccessRow } | { ok: false; why: "not-listed" | "lapsed" | "blocked" | "renamed" | "github" };

/**
 * The access row a sign-in of `who` (with its new token) goes on with: an operator's row as it is; a `github` row once GitHub
 * still grants write on a tracked repo (removed when it grants none; kept while GitHub cannot say and its last confirmation is
 * younger than HOLD_MAX); for a login not on the list, a new `github` maintainer row when GitHub grants write on a tracked repo
 * and no operator removed the login or its GitHub account, or set a row for that account under another login. The `github` row of
 * the account's earlier login goes. A row bound to another GitHub id is left to the caller's id check. `app`: whether sign-in
 * tokens are GitHub App user tokens (readGrant).
 */
export async function signInAccess(db: Db, provider: Provider, token: string, who: GithubUser, app: () => Promise<boolean>): Promise<SignInAccess> {
  const row = await getAccess(db, who.login);
  if (row && (row.source !== "github" || (row.github_id !== null && Number(row.github_id) !== who.id))) return { ok: true, row };
  const grant = await readGrant(db, provider, token, who.login, await app());
  if (row) {
    if (grant.kind === "write") {
      await saveWrites(db, row.login, grant.perms);
      await access.confirmLoginByWrite(db, row.login);
      return { ok: true, row };
    }
    if (grant.kind === "none") {
      await removeLapsed(db, row.login);
      return { ok: false, why: "lapsed" };
    }
    return confirmedWithin(row.source_checked_at, Date.now()) ? { ok: true, row } : { ok: false, why: "github" };
  }
  if (grant.kind !== "write") return { ok: false, why: grant.kind === "failed" || grant.kind === "unauthorized" ? "github" : "not-listed" };
  const repos = [...grant.perms].filter(([, p]) => WRITE_PERMISSIONS.has(p)).map(([r]) => r).sort();
  const added = await addLoginByWrite(db, { login: who.login, githubId: who.id, repos });
  if (added === "blocked" || added === "renamed") return { ok: false, why: added };
  const now = await getAccess(db, who.login);
  if (!now) return { ok: false, why: "not-listed" };
  await saveWrites(db, now.login, grant.perms);
  return { ok: true, row: now };
}

/** After a re-check GitHub did not answer, the login's next one waits this long; meanwhile the grant stands until HOLD_MAX. */
export const RECHECK_BACKOFF_MS = 60_000;

type Recheck = "holds" | "ended" | "unknown";

// One re-check per login at a time in this process, and when the last one failed, by lower-cased login.
const rechecks = new Map<string, Promise<Recheck>>();
const failedAt = new Map<string, number>();

/**
 * Whether the session's GitHub write grant still holds. A session of an operator's row always does; a `github` row's is read
 * from GitHub again (one listing) once its last confirmation is PERM_READ_TTL old. When GitHub grants write on no tracked repo
 * any more, the row is removed, which ends its sessions, and the answer is false. When GitHub does not answer, the next try waits
 * RECHECK_BACKOFF_MS, and once the last confirmation is HOLD_MAX old the login's sessions end (the row stays for a later sign-in).
 * `mirror` (whether sessions hold GitHub App tokens) is read only for a re-check.
 */
export async function grantHolds(db: Db, box: TokenBox, provider: Provider, s: Session, mirror: () => Promise<boolean>, nowMs: number = Date.now()): Promise<boolean> {
  if (!s.auto) return true;
  if (s.checkedAt && nowMs - Date.parse(s.checkedAt) < PERM_READ_TTL) return true;
  const key = s.login.toLowerCase();
  const failed = failedAt.get(key);
  let outcome: Recheck = "unknown";
  if (failed === undefined || nowMs - failed >= RECHECK_BACKOFF_MS) {
    let p = rechecks.get(key);
    if (!p) {
      p = recheck(db, box, provider, s, mirror).finally(() => rechecks.delete(key));
      rechecks.set(key, p);
    }
    outcome = await p;
    if (outcome === "unknown") failedAt.set(key, nowMs);
    else failedAt.delete(key);
  }
  if (outcome !== "unknown") return outcome === "holds";
  if (confirmedWithin(s.checkedAt, nowMs)) return true;
  await access.endUnconfirmedSessions(db, s.login);
  return false;
}

async function recheck(db: Db, box: TokenBox, provider: Provider, s: Session, mirror: () => Promise<boolean>): Promise<Recheck> {
  const app = await mirror();
  let token = await accessToken(db, box, provider, s.idHash, app);
  if (token === null) return "ended";
  if (token === undefined) return "unknown";
  let grant = await readGrant(db, provider, token, s.login, app);
  if (grant.kind === "unauthorized") {
    // A refused token gets one refresh and one more read.
    token = await accessToken(db, box, provider, s.idHash, app, token);
    if (token === null) return "ended";
    if (token === undefined) return "unknown";
    grant = await readGrant(db, provider, token, s.login, app);
  }
  if (grant.kind === "write") {
    await saveWrites(db, s.login, grant.perms);
    await access.confirmLoginByWrite(db, s.login);
    return "holds";
  }
  if (grant.kind !== "none") return "unknown";
  await removeLapsed(db, s.login);
  return "ended";
}
