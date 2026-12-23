// `autocraft-server trusted`: a repo's trusted users (src/data/access/trusted.ts), the people without an AutoCraft login who may
// send `review`, `investigate` and `fix-up` on its items from GitHub comments. The dashboard's repo page and this command write
// through the same functions, so every change is audited.
import { addTrustedUser, loadTrustedUsers, removeTrustedUser } from "./data/access/index.ts";
import { loadTrackedRepos } from "./data/control/index.ts";
import { openDb } from "./db/open.ts";
import { githubUser } from "./github/users.ts";
import { LOGIN } from "./access.ts";
import { writtenRepoOf } from "./owners.ts";

const USAGE = "usage: autocraft-server trusted list <[owner/]repo> | add <[owner/]repo> <login> | remove <[owner/]repo> <login|github-id>";

async function run(args: string[]): Promise<void> {
  const [sub, repo, login] = args;
  if (!repo || (sub === "list" ? args.length !== 2 : (sub !== "add" && sub !== "remove") || !login || args.length !== 3)) {
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  const db = await openDb();
  const fail = (line: string): void => { console.error(line); process.exitCode = 1; };
  try {
    let key: string;
    try { key = writtenRepoOf(repo); } catch (e) { return fail((e as Error).message); }
    if (!(await loadTrackedRepos(db, [key])).has(key)) return fail(`${repo} is not tracked`);
    if (sub === "list") {
      const rows = await loadTrustedUsers(db, key);
      if (!rows.length) console.log(`${repo} has no trusted users`);
      for (const u of rows) console.log(`${u.login.padEnd(40)} id ${String(u.githubId).padEnd(12)} added ${u.addedAt.slice(0, 10)} by ${u.addedBy}`);
      return;
    }
    if (sub === "remove") {
      // Removed by GitHub user id: given as digits (as `list` shows it), or the one the login has now.
      const id = /^\d+$/.test(login!) ? Number(login) : (await githubUser(login!.replace(/^@/, "")))?.id;
      if (!id) return fail(`${login} is not a GitHub user; give the trusted user's GitHub id from list`);
      const u = await removeTrustedUser(db, "cli", key, id);
      return u ? console.log(`removed ${u.login} (id ${u.githubId}) from ${repo}'s trusted users`) : fail(`${login} is not trusted on ${repo}`);
    }
    const name = login!.replace(/^@/, "");
    if (!LOGIN.test(name)) return fail(`not a GitHub login: ${JSON.stringify(name)}`);
    const u = await githubUser(name);
    if (!u) return fail(`${name} is not a GitHub user`);
    if (u.type !== "User") return fail(`${u.login} is not a person's account`);
    if (!await addTrustedUser(db, "cli", { repo: key, githubId: u.id, login: u.login })) return fail(`${u.login} is already trusted on ${repo}`);
    console.log(`added ${u.login} (id ${u.id}) to ${repo}'s trusted users: they may send review, investigate and fix-up there`);
  } finally {
    await db.close();
  }
}

export const commands = {
  trusted: { summary: "a repo's trusted users, who may send review, investigate and fix-up from GitHub: list <repo> | add <repo> <login> | remove <repo> <login|github-id>", run },
};
