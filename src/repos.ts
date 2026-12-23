// Tracked repos: the admin-chosen subset of the org that sync, the pipeline and
// the dashboard work on. `repos` holds every org repo; `tracked_repos` selects.
import { execFile } from "node:child_process";
import { readSecrets } from "./dash/server/config.ts";
import { envVar } from "./env.ts";
import { detachReloads, HOME_OWNER_KEY, homeOwner, NoHomeOwnerError, OWNER, reloadOwners, shownRepo, splitSlug, watchOwners, type OwnerTable } from "./owners.ts";
import { appCoverage, githubIdentity, setGithubIdentityChecked } from "./github/identity.ts";
import { listRepoOwner, ownerAllowed } from "./github/allowed-owners.ts";
import { readAppSecrets } from "./github/install-token.ts";
import { AppReadError, readEnv } from "./github/read.ts";
import type { Db } from "./db/index.ts";
import { openDb } from "./db/open.ts";
import { outsideJob } from "./runner/job-scope.ts";
import { addAudit, addTrackedRepo, deleteSetting, loadRepoSwitches, loadTrackedRepos, RepoSwitchError, removeTrackedRepo, setRepoSwitch, setting, setTestRepo, writeSetting, type RepoSwitchRow } from "./data/control/index.ts";
import { SWITCH_NAMES, type SwitchName } from "./core/scope.ts";
import { loadFilingReposNamed } from "./data/discord/index.ts";
import { countItemsByRepo, ensureRepo, keysOfRepos, loadRepos, purgeRepoMirror, resetRepoSync } from "./data/mirror/index.ts";
export { SHADOWED_TABLES } from "./db/scoped.ts";

export class RepoError extends Error {}

export const trackedNames = async (db: Db): Promise<string[]> => [...(await loadTrackedRepos(db)).keys()];

export const isTracked = async (db: Db, name: string): Promise<boolean> => (await loadTrackedRepos(db, [name])).has(name);

const knownRepo = async (db: Db, name: string) => (await loadRepos(db, { names: [name], all: true })).get(name);

const NAME = /^[A-Za-z0-9._-]{1,100}$/;

/**
 * The owner and name `input` names (`owner/name`, or a bare name of the home owner's) and the key of its `repos` row (keysOfRepos),
 * null when no row is it.
 */
async function ownerAndName(db: Db, input: string): Promise<{ owner: string; name: string; key: string | null }> {
  const { owner, name } = splitSlug(input);
  if (!NAME.test(name)) throw new RepoError("Not a repo name.");
  if (owner === null) throw new RepoError(new NoHomeOwnerError(`give ${name} as owner/name`).message);
  if (!OWNER.test(owner)) throw new RepoError("Not an owner name.");
  const [key] = await keysOfRepos(db, [{ owner, name }]);
  return { owner, name, key: key ?? null };
}

/**
 * The key of the known repo `input` names: its row's, else the name of a tracked repo without a row. A name that is another
 * owner's repo's key is refused, naming the owner/name to write.
 */
async function keyOfInput(db: Db, input: string): Promise<string> {
  const { owner, name, key } = await ownerAndName(db, input);
  if (key !== null) return key;
  const other = await knownRepo(db, name);
  if (other) throw new RepoError(input.includes("/") ? `${owner}/${name} is not a known repo.` : `${name} is not a repo of ${owner}; give it as ${other.owner}/${name}.`);
  return name;
}

/** Tracks `owner/name`, or a bare name of the home owner's, under its row's key or a new one (ensureRepo). */
export async function trackRepo(db: Db, by: string, input: string): Promise<boolean> {
  const { owner, name, key: known } = await ownerAndName(db, input);
  // The Discord bot's select names tracked repos by key and filing-only repos by name: a filing-only repo of the key's name, or
  // the repo itself as a filing-only one, must go first. A new key is never another owner's filing name (newKeys).
  const filing = (await loadFilingReposNamed(db, [known ?? name])).get((known ?? name).toLowerCase());
  if (filing && (known !== null || filing.owner.toLowerCase() === owner.toLowerCase())) throw new RepoError(`${filing.owner}/${filing.name} is a filing-only repo of the Discord bot; remove it there first (Discord page, or discord filing remove).`);
  const key = known ?? await ensureRepo(db, { name, owner });
  await reloadRepoOwners(db);
  // Items updated while the repo was untracked were never read; the next sync reads the repo in full.
  const added = await db.write(async () => {
    const r = await addTrackedRepo(db, { name: key, by });
    if (r) await resetRepoSync(db, [key]);
    return r;
  });
  if (added) await listRepoOwner(db, by, owner, "track");
  return added;
}

/** Whether `owner/name` exists and the account can read it. */
export type RepoExists = (owner: string, name: string) => Promise<boolean>;

export const ghRepoExists: RepoExists = async (owner, name) => {
  let env: Awaited<ReturnType<typeof readEnv>>;
  try { env = await readEnv(owner); } catch (e) { if (e instanceof AppReadError && e.notInstalled) return false; throw e; }
  return new Promise((resolve) => execFile("gh", ["api", `repos/${owner}/${name}`, "--jq", ".full_name"], { timeout: 30_000, ...(env ? { env } : {}) }, (err) => resolve(!err)));
};

/** Total time the GitHub checks of one track request may take. */
const GITHUB_CHECKS_DEADLINE_MS = 20_000;

/** `p`, or a RepoError once `until` (epoch ms) has passed; the timer is cleared when `p` settles. */
function withinDeadline<T>(p: Promise<T>, until: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new RepoError("GitHub did not answer in time. Try again.")), Math.max(0, until - Date.now()));
  });
  // A late answer after the deadline is dropped, so its rejection must not surface as unhandled.
  void p.catch(() => {});
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

/** trackRepo for an operator's input: a new repo of another owner than the home owner is tracked only when GitHub confirms it. */
export async function trackRepoChecked(db: Db, by: string, input: string, exists: RepoExists = ghRepoExists, mint?: (owner: string, repo: string) => Promise<string>, githubDeadlineMs = GITHUB_CHECKS_DEADLINE_MS): Promise<boolean> {
  const { owner: repoOwner, name, key: known } = await ownerAndName(db, input);
  const home = homeOwner();
  // The GitHub calls before the write share one deadline, so the request answers before a proxy in front gives up.
  const until = Date.now() + githubDeadlineMs;
  const github = <T>(p: Promise<T>): Promise<T> => withinDeadline(p, until);
  if (known === null && repoOwner.toLowerCase() !== home?.toLowerCase() && !(await github(exists(repoOwner, name)))) {
    throw new RepoError(`${repoOwner}/${name} was not found or is not readable.`);
  }
  if (!await ownerAllowed(db, repoOwner)) throw new RepoError(`${repoOwner} is not an allowed owner of the GitHub App.`);
  // Under the GitHub App identity a repo the installation does not cover could not be written to.
  if (await githubIdentity(db) === "app") {
    const c = await github(appCoverage(repoOwner, name, mint));
    if (c.kind === "uncovered") throw new RepoError(`The GitHub App does not cover ${name}: ${c.why}`);
    if (c.kind === "unconfirmed") throw new RepoError(`GitHub could not confirm the GitHub App's installation for ${name}. Try again.`);
  }
  return await trackRepo(db, by, input);
}

export async function untrackRepo(db: Db, by: string, input: string): Promise<boolean> {
  return await removeTrackedRepo(db, await keyOfInput(db, input), by);
}

// Deletes the mirrored items and comments of one untracked repo.
export async function purgeRepo(db: Db, input: string): Promise<{ items: number; comments: number }> {
  const key = await keyOfInput(db, input);
  if (await isTracked(db, key)) throw new RepoError(`${input} is tracked; untrack it first.`);
  return await purgeRepoMirror(db, key);
}

export type RepoRow = {
  name: string; owner: string | null; tracked: number; on: number; open_prs: number | null; open_issues: number | null; rows: number; synced_at: string | null;
};

// Every known repo, tracked first; or only the named one.
export async function listAll(db: Db, only?: string): Promise<RepoRow[]> {
  const names = only === undefined ? undefined : [only];
  const [repos, tracked, counts] = await db.together(() => Promise.all([loadRepos(db, { all: true, names }), loadTrackedRepos(db, names), countItemsByRepo(db, names)]));
  const rows = new Map<string, RepoRow>();
  for (const r of repos.values()) {
    const t = tracked.get(r.name);
    rows.set(r.name, { name: r.name, owner: r.owner, tracked: t ? 1 : 0, on: t?.on ? 1 : 0, open_prs: r.open_prs, open_issues: r.open_issues, rows: counts.get(r.name) ?? 0, synced_at: r.synced_at });
  }
  // A tracked repo without a `repos` row has no owner: the sync records it as failing until it has one.
  for (const t of tracked.values()) if (!rows.has(t.name)) rows.set(t.name, { name: t.name, owner: null, tracked: 1, on: t.on ? 1 : 0, open_prs: null, open_issues: null, rows: counts.get(t.name) ?? 0, synced_at: null });
  return [...rows.values()].sort((a, b) => b.tracked - a.tracked || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** The dashboard's, runner's and CLI jobs' view of the database: tracked repos only (src/db/scoped.ts). */
export async function scopeToTracked(db: Db): Promise<void> {
  await db.scope();
}

/** The switches of a tracked repo that are on, as the list prints them ("off" for none). */
const onText = (s: RepoSwitchRow | undefined): string => SWITCH_NAMES.filter((n) => s?.switches[n].on).join(",") || "off";

async function list(): Promise<void> {
  const db = await openDb();
  const [rows, switches] = await Promise.all([listAll(db), loadRepoSwitches(db, "all")]);
  console.log(`${"repo".padEnd(28)} ${"tracked".padEnd(7)} ${"switches on".padEnd(24)} ${"open PRs".padStart(8)} ${"open iss".padStart(8)} ${"mirrored".padStart(8)}  synced_at`);
  for (const r of rows) {
    console.log(`${shownRepo(r.name).padEnd(28)} ${(r.tracked ? "yes" : "-").padEnd(7)} ${(r.tracked ? onText(switches.get(r.name)) : "-").padEnd(24)} ${String(r.open_prs ?? "-").padStart(8)} ${String(r.open_issues ?? "-").padStart(8)} ${String(r.rows).padStart(8)}  ${r.synced_at ?? "-"}`);
  }
}

/** keyOfInput for a CLI argument: a RepoError ends the command with its message. */
async function cliKey(db: Db, input: string): Promise<string> {
  try {
    return await keyOfInput(db, input);
  } catch (e) {
    if (!(e instanceof RepoError)) throw e;
    console.error(e.message);
    process.exit(1);
  }
}

function need(args: string[], usage: string): string {
  if (!args[0]) {
    console.error(`usage: autocraft-server repos ${usage}`);
    process.exit(1);
  }
  return args[0];
}

const sub: Record<string, (args: string[]) => Promise<void | Promise<void>>> = {
  list,
  track: async (a) => {
    const name = need(a, "track <name | owner/name>");
    return trackRepoChecked(await openDb(), "cli", name).then((added) => {
      console.log(added ? `tracking ${name}; it syncs at the next sync` : `${name} was already tracked`);
    }, (e) => {
      if (!(e instanceof RepoError)) throw e;
      console.error(e.message);
      process.exit(1);
    });
  },
  untrack: async (a) => {
    const name = need(a, "untrack <name | owner/name>");
    console.log(await untrackRepo(await openDb(), "cli", name) ? `untracked ${name}; its rows stay in the mirror (repos purge ${name} deletes them)` : `${name} was not tracked`);
  },
  // The repo's switches (src/core/scope.ts SwitchName): AutoCraft Enabled and Merge train stop all work and all landing, Review, Fix and Merge gate automatic work, Fix red main (mainfix) is its own.
  switch: async (a) => {
    const usage = "switch <name | owner/name> [enabled|train|review|fix|merge|mainfix] [on|off]";
    const name = need(a, usage);
    const which = SWITCH_NAMES.includes(a[1] as SwitchName) ? a[1] as SwitchName : null;
    const state = which ? a[2] : a[1];
    const db = await openDb();
    const key = await cliKey(db, name);
    if (state === undefined && (which || a[1] === undefined)) {
      const s = (await loadRepoSwitches(db, [key])).get(key);
      if (!s) { console.error(`${name} is not tracked`); process.exit(1); }
      for (const n of which ? [which] : SWITCH_NAMES) {
        const x = s.switches[n];
        console.log(`${name} ${n}: ${x.on ? "on" : "off"}${x.by ? ` (${x.by}, ${x.at})` : ""}`);
      }
      return;
    }
    if (state !== "on" && state !== "off") { need([], usage); return; }
    // Fix red main merges its PRs as approved by whoever switched it on, so a person switches it on (repo page or MCP), never the shell.
    if (which === "mainfix" && state === "on") {
      console.error(`${name}: Fix red main is switched on by a person, on the repo page or through MCP; the CLI only switches it off`);
      process.exit(1);
    }
    try {
      const n = which ?? "review";
      console.log(await setRepoSwitch(db, key, n, state === "on", "cli") ? `${name} ${n}: ${state}` : `${name} ${n}: already ${state}`);
    } catch (e) {
      if (!(e instanceof RepoSwitchError)) throw e;
      console.error(e.message);
      process.exit(1);
    }
  },
  "test-repo": async (a) => {
    const usage = "test-repo <name | owner/name> on|off";
    const name = need(a, usage);
    if (a[1] !== "on" && a[1] !== "off") { need([], usage); return; }
    try {
      const db = await openDb();
      await setTestRepo(db, await keyOfInput(db, name), a[1] === "on", "cli");
      console.log(`${name}: ${a[1] === "on" ? "a test repo" : "not a test repo"}`);
    } catch (e) {
      console.error((e as Error).message);
      process.exit(1);
    }
  },
  // The instance's own org: the sync lists its repos, and a bare repo name or ref names one of its repos.
  "home-owner": async (a) => {
    const db = await openDb();
    if (a[0] === undefined) { console.log(homeOwner() ?? "(none)"); return; }
    try {
      await setHomeOwner(db, "cli", a[0] === "none" ? null : a[0]);
      console.log(a[0] === "none" ? "home owner unset" : `home owner ${a[0]}`);
    } catch (e) {
      if (!(e instanceof RepoError)) throw e;
      console.error(e.message);
      process.exit(1);
    }
  },
  purge: async (a) => {
    const name = need(a, "purge <name | owner/name>");
    try {
      const r = await purgeRepo(await openDb(), name);
      console.log(`deleted ${r.items} items and ${r.comments} comments of ${name}`);
    } catch (e) {
      if (!(e instanceof RepoError)) throw e;
      console.error(e.message);
      process.exit(1);
    }
  },
};

export const commands = {
  identity: {
    summary: "identity [box|app]: show or set whose GitHub account writes and dashboard sign-in use",
    run: async (args: string[]) => {
      const db = await openDb();
      if (args[0] === undefined) { console.log(await githubIdentity(db)); return; }
      try {
        const file = envVar("SECRETS_FILE");
        // Dev auth signs in to the dashboard without an OAuth App; otherwise box sign-in needs the secrets file's OAuth pair.
        const devAuth = envVar("DEV_AUTH") === "1";
        const changed = await setGithubIdentityChecked(db, "cli", args[0], {
          registered: () => readAppSecrets() !== null,
          boxConfigured: () => devAuth || (!!file && readSecrets(file).oauth !== null),
        });
        console.log(changed ? `identity ${args[0]} (dashboard sessions end; everyone signs in again)` : `identity was already ${args[0]}`);
      } catch (e) {
        console.error((e as Error).message);
        process.exit(1);
      }
    },
  },
  repos: {
    summary: "tracked repos: list | track <name> | untrack <name> | switch <name> [enabled|train|review|fix|merge|mainfix] [on|off] | test-repo <name> on|off | home-owner [<owner>|none] | purge <name>, each <name> as owner/name or a bare name of the home owner's; as the shell user, with no per-user role check (box operators only)",
    run: async (args: string[]) => {
      const f = args[0] ? sub[args[0]] : undefined;
      if (!f) {
        console.error(`usage: autocraft-server repos ${Object.keys(sub).join("|")}`);
        process.exit(1);
      }
      return await f(args.slice(1));
    },
  },
};

const ownerRowsOf = (db: Db) => async (): Promise<OwnerTable> => {
  const [repos, home] = await db.together(() => Promise.all([loadRepos(db, { all: true }), setting(db, HOME_OWNER_KEY)]));
  return { rows: [...repos.values()].map((r) => ({ name: r.name, owner: r.owner, github_id: r.github_id, gh_name: r.gh_name })), home: home ?? null };
};

/** reloadOwners() from the `repos` table, after a write to it. */
export async function reloadRepoOwners(db: Db): Promise<void> {
  await reloadOwners(ownerRowsOf(db));
}

/** The process's owners from the `repos` table, read now and kept fresh (src/db/open.ts). */
export async function watchRepoOwners(db: Db): Promise<void> {
  detachReloads(outsideJob);
  await watchOwners(ownerRowsOf(db));
}

/** Every owner with a tracked repo, plus the home owner when one is set. */
export async function trackedOwners(db: Db): Promise<string[]> {
  const [repos, tracked] = await db.together(() => Promise.all([loadRepos(db, { all: true }), loadTrackedRepos(db)]));
  const home = homeOwner();
  return [...new Set([...(home ? [home] : []), ...[...tracked.keys()].flatMap((n) => { const o = repos.get(n)?.owner; return o ? [o] : []; })])].sort();
}

/** Sets the instance's home owner (null: unset), audited as `home-owner`. */
export async function setHomeOwner(db: Db, by: string, owner: string | null): Promise<void> {
  if (owner !== null && !OWNER.test(owner)) throw new RepoError("Not an owner name.");
  await db.write(async () => {
    if (owner === null) await deleteSetting(db, HOME_OWNER_KEY);
    else await writeSetting(db, HOME_OWNER_KEY, owner);
    await addAudit(db, [{ login: by, action: "home-owner", target: owner }]);
  });
  await reloadRepoOwners(db);
}
