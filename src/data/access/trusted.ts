// Trusted users of a repo: people without an AutoCraft login whom a repo's runners (src/dash/repo-access.ts mayRunRepo) let send
// `review`, `investigate` and `fix-up` on the repo's items from GitHub comments (src/github/commands.ts). An entry is keyed by the
// GitHub user id, so a renamed or recycled login matches nothing it did not match when added. Every change is audited.
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import { addAudit } from "../control/audit.ts";

export type TrustedUser = { repo: string; githubId: number; login: string; addedBy: string; addedAt: string };

type Row = { repo: string; github_id: number | bigint; login: string; added_by: string; added_at: string };
const toUser = (r: Row): TrustedUser => ({ repo: r.repo, githubId: Number(r.github_id), login: r.login, addedBy: r.added_by, addedAt: r.added_at });
const COLS = ["repo", "github_id", "login", "added_by", "added_at"] as const;

/** The repo's trusted users, by login. */
export async function loadTrustedUsers(db: Db, repo: string): Promise<TrustedUser[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.repo_trusted_users").select([...COLS]).where("repo", "=", repo));
  return rows.map(toUser).sort((a, b) => a.login.localeCompare(b.login));
}

/** The repo's entry for the GitHub user id, or null. */
export async function trustedUser(db: Db, repo: string, githubId: number): Promise<TrustedUser | null> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("main.repo_trusted_users").select([...COLS]).where("repo", "=", repo).where("github_id", "=", githubId));
  return r ? toUser(r) : null;
}

/** Adds the entry and audits it as `by`; false when the id is on the repo's list already. */
export async function addTrustedUser(db: Db, by: string, u: { repo: string; githubId: number; login: string }, at: string = new Date().toISOString()): Promise<boolean> {
  const q = queryDb(db);
  return await db.write(async () => {
    if (await trustedUser(db, u.repo, u.githubId)) return false;
    await q.run(q.k.insertInto("main.repo_trusted_users").values({ repo: u.repo, github_id: u.githubId, login: u.login, added_by: by, added_at: at }));
    await addAudit(db, [{ login: by, action: "trusted-add", target: u.repo, details: { login: u.login, githubId: u.githubId } }]);
    return true;
  });
}

/** Removes the repo's entry of the GitHub id and audits it as `by`; null when there is none. */
export async function removeTrustedUser(db: Db, by: string, repo: string, githubId: number): Promise<TrustedUser | null> {
  const q = queryDb(db);
  return await db.write(async () => {
    const u = await trustedUser(db, repo, githubId);
    if (!u) return null;
    await q.run(q.k.deleteFrom("main.repo_trusted_users").where("repo", "=", repo).where("github_id", "=", u.githubId));
    await addAudit(db, [{ login: by, action: "trusted-remove", target: repo, details: { login: u.login, githubId: u.githubId, addedBy: u.addedBy, addedAt: u.addedAt } }]);
    return u;
  });
}
