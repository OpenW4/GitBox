// Owner (GitHub org or user) and GitHub name of each repo. Items keep the repo's key (the `repos` row's `name`); its owner and
// its current name on GitHub (`gh_name`, null while it is the key) are properties of the row, and every row names an owner.
// The key is never used as a GitHub name: every name AutoCraft sends to GitHub or shows comes from slugOf, ghRepo or ghNameOf
// (test/repo-slug-source.test.ts). A repo without a row has no owner: nothing reads it from GitHub or writes to it until it has
// one (UnknownOwnerError). A repo GitHub data names (a webhook, an installation) is matched to its row by the repo's GitHub id,
// else by its exact `owner/name` (resolveRepo), never by the name alone. Two owners may each have a repo of one name: the first
// row's key is the name, a later one's an allocated key (`owner+name`, ALLOCATED_KEY) that no GitHub name equals.
//
// The home owner is the instance's own org (settings `home_owner`, else the AUTOCRAFT_HOME_OWNER environment variable).
// It is used only where a home org is meant: the sync lists its repos, and a bare ref (`craft-libs#12`) a person or model
// wrote names a repo of it. It is never a repo's owner by default.
import { envVar } from "./env.ts";
import type { ItemKey } from "./item/contract.ts";
import type { PrRef } from "./task/kinds/repin-manifest.ts";
import { markUnsent } from "./github/unsent.ts";
import { setRepoNamer } from "../web/src/lib/links.ts";

/** A `repos` row: its key `name`, owner, GitHub id (null until a sync reads it) and current GitHub name (null when it is `name`). */
export type OwnerRow = { name: string; owner: string | null; github_id?: number | null; gh_name?: string | null };
/** What the owner cache loads: the `repos` rows and the stored home owner (settings `home_owner`; null without a row). */
export type OwnerTable = { rows: OwnerRow[]; home: string | null };

export const HOME_OWNER_KEY = "home_owner";
export const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const GH_NAME = /^[A-Za-z0-9._-]{1,100}$/;
/** A key allocated to a repo whose name is already another row's key: `owner+name`, `owner+name+2`, ... (src/data/mirror/repos.ts newKeys). */
export const ALLOCATED_KEY = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\+[A-Za-z0-9._-]{1,100}(?:\+[0-9]{1,6})?$/;
/** Whether `s` has the form of a repo key: a GitHub repo name, or an allocated key. */
export const isRepoKey = (s: string): boolean => GH_NAME.test(s) || ALLOCATED_KEY.test(s);

/** A read or write of a repo whose owner is not known: nothing was asked of GitHub. */
export class UnknownOwnerError extends Error {
  readonly repo: string;
  constructor(repo: string) {
    super(`owner unknown: ${repo} has no owner in the repos table; track it as owner/name`);
    this.name = "UnknownOwnerError";
    this.repo = repo;
    markUnsent(this);
  }
}

/** A home owner is needed and none is set. `then` says what else would do. */
export class NoHomeOwnerError extends Error {
  constructor(then: string) {
    super(`no home owner is set (repos home-owner <owner>, or AUTOCRAFT_HOME_OWNER); ${then}`);
    this.name = "NoHomeOwnerError";
    markUnsent(this);
  }
}

const REFRESH_MS = 30_000;
/** A repo missing from the cache asks an async reader again in the background, at most this often. */
const MISS_RELOAD_MS = 1000;
let cache = new Map<string, string>();
// The GitHub name of each owned repo whose name on GitHub is not its key (a renamed repo).
let ghNames = new Map<string, string>();
// Repo keys by GitHub id, and by lower-case `owner/name` on GitHub with the row's id (null when unknown).
let byId = new Map<number, string>();
let bySlug = new Map<string, { key: string; id: number | null }>();
let storedHome: string | null = null;
let source: (() => OwnerTable) | null = null;
// The async reader of a process on a database it reads asynchronously (Postgres): another process may track a repo.
let asyncSource: (() => Promise<OwnerTable>) | null = null;
let reloading = false;
// The awaited read of ensureOwner() on a miss, shared while it runs.
let missRead: Promise<void> | null = null;
let loadedAt = 0;
let missedAt = 0;
// Counts loads. An async reload stores its rows only when no load started after it, so a reload whose read finished
// late never puts back an older owner list.
let loads = 0;

/**
 * The dashboard links a process with an owner cache writes (itemPath) name each repo as `owner/name` from the cache. Set when a
 * reader loads, not when the module loads, so a process that only imports this module (the web app) keeps its own names.
 */
const nameLinks = (): void => setRepoNamer({ slug: knownSlug, home: homeOwner });

/** Reads the owners with `read`; the most recently loaded reader also refreshes the cache later. */
export function loadOwners(read: () => OwnerTable): void {
  nameLinks();
  source = read;
  asyncSource = null;
  loads++;
  setOwners(read());
}

/** loadOwners() with an async `read`, after a write to `repos` (reloadRepoOwners in repos.ts). The cache refreshes later from the reader loaded last. */
export async function reloadOwners(read: () => Promise<OwnerTable>): Promise<void> {
  const mine = ++loads;
  const t = await read();
  if (mine === loads) setOwners(t);
}

function setOwners(t: OwnerTable): void {
  const next = new Map<string, string>();
  const names = new Map<string, string>();
  const ids = new Map<number, string>();
  const slugs = new Map<string, { key: string; id: number | null }>();
  for (const r of t.rows) {
    if (!r.owner) continue;
    next.set(r.name, r.owner);
    if (r.gh_name && r.gh_name !== r.name) names.set(r.name, r.gh_name);
    const id = r.github_id ?? null;
    if (id !== null) ids.set(id, r.name);
    slugs.set(slugKey(r.owner, r.gh_name ?? r.name), { key: r.name, id });
  }
  cache = next;
  ghNames = names;
  byId = ids;
  bySlug = slugs;
  storedHome = t.home && OWNER.test(t.home) ? t.home : null;
  loadedAt = Date.now();
}

/** Reads the owners with the async `read` now, and again in the background once the cache is older than REFRESH_MS. */
export async function watchOwners(read: () => Promise<OwnerTable>): Promise<void> {
  nameLinks();
  asyncSource = read;
  source = null;
  await reloadOwners(read);
}

// Runs a reload every caller of the process shares (a background refresh, a miss): detachReloads.
let detached: <T>(fn: () => T) => T = (fn) => fn();

/**
 * Runs each reload every caller of the process shares through `detach`, as no caller's: the server passes outsideJob
 * (src/runner/job-scope.ts), so a job's end does not refuse it. Passed in, not imported: this module imports nothing Node-only,
 * as the web app's mock data imports it.
 */
export function detachReloads(detach: <T>(fn: () => T) => T): void {
  detached = detach;
}

/** Reloads when the cache is old, or on a `miss`: at once from a sync reader, in the background (at most once per MISS_RELOAD_MS) from an async one. */
function refresh(miss = false): void {
  const now = Date.now();
  if (!(now - loadedAt > REFRESH_MS || (miss && (source || now - missedAt > MISS_RELOAD_MS)))) return;
  if (miss) missedAt = now;
  if (source) {
    try { loadOwners(source); } catch { source = null; }
  } else if (asyncSource && !reloading) {
    // A failed read waits REFRESH_MS before the next try; the cache keeps its rows meanwhile.
    reloading = true;
    loadedAt = now;
    // Every caller of the process shares the reload (detachReloads).
    const read = asyncSource;
    void detached(() => reloadOwners(read)).catch(() => undefined).finally(() => { reloading = false; });
  }
}

/** The owner the `repos` row of `repo` names, or null when there is none. */
export function knownOwner(repo: string): string | null {
  refresh();
  const o = cache.get(repo);
  if (o !== undefined) return o;
  refresh(true);
  return cache.get(repo) ?? null;
}

/**
 * knownOwner() for an async caller: on a miss, a process on an async reader (Postgres) reads the owners again and waits for it,
 * so a repo another process tracked a moment ago is found. Concurrent misses share one read.
 */
export async function ensureOwner(repo: string): Promise<string | null> {
  const o = knownOwner(repo);
  if (o !== null) return o;
  await rereadOwners();
  return cache.get(repo) ?? null;
}

/**
 * For a process on an async reader (Postgres): reads the owners again and waits for it, after a miss the cache could not answer
 * (a repo another process tracked or renamed a moment ago). Concurrent misses share one read; a failed read leaves the cache as it
 * is, and the background refresh tries again.
 */
export async function rereadOwners(): Promise<void> {
  if (!asyncSource) return;
  const read = asyncSource;
  missRead ??= detached(() => reloadOwners(read)).finally(() => { missRead = null; });
  await missRead.catch(() => undefined);
}

const slugKey = (owner: string, name: string): string => `${owner.toLowerCase()}/${name.toLowerCase()}`;

/** The key of the repo whose GitHub id is `id`, or null when no row has it. */
export function keyById(id: number): string | null {
  refresh();
  if (!byId.has(id)) refresh(true);
  return byId.get(id) ?? null;
}

/**
 * The key of the repo GitHub names `owner/name` (any case; the name is the row's GitHub name, else its key), or null. With `id`,
 * a row that holds another GitHub id is not it: the name now belongs to a different repo.
 */
export function keyOf(owner: string, name: string, id?: number | null): string | null {
  refresh();
  const k = slugKey(owner, name);
  if (!bySlug.has(k)) refresh(true);
  const hit = bySlug.get(k);
  if (!hit || (id != null && hit.id !== null && hit.id !== id)) return null;
  return hit.key;
}

/**
 * The key of a repo GitHub data names (a webhook's `repository`, an installation's repos): by its id first, then by its exact
 * `owner/name`, never by the name alone. On a miss a process on an async reader (Postgres) reads the rows again and asks once more,
 * so a repo another process tracked a moment ago is found.
 */
export async function resolveRepo(r: { id?: number | null; owner: string; name: string }): Promise<string | null> {
  const find = (): string | null => (r.id != null ? keyById(r.id) : null) ?? keyOf(r.owner, r.name, r.id);
  const hit = find();
  if (hit !== null || !asyncSource) return hit;
  await rereadOwners();
  return find();
}

/** The owner of `repo`. Throws UnknownOwnerError when it has none: a caller never reads or writes under a guessed owner. */
export function ownerOf(repo: string): string {
  const o = knownOwner(repo);
  if (o === null) throw new UnknownOwnerError(repo);
  return o;
}

/** Whether `repo` is known and `owner` (any case) owns it. */
export const ownedBy = (repo: string, owner: string): boolean => knownOwner(repo)?.toLowerCase() === owner.toLowerCase();

/**
 * The known repo a written ref names, or null: `owner/name` matches the repo's owner and its current or tracked name (any case),
 * and a bare name (owner null) is the home owner's repo only, never another owner's repo of that name. With no home owner set, a
 * bare name names none.
 */
export function writtenRepo(owner: string | null, name: string): string | null {
  // knownOwner first: a miss reloads the cache, home owner included.
  const known = knownOwner(name);
  const o = (owner ?? homeOwner())?.toLowerCase();
  if (!o) return null;
  // The repo's current GitHub name first; then its key, the name it had when it was tracked.
  const current = keyOf(o, name);
  if (current !== null) return current;
  if (known?.toLowerCase() === o) return name;
  const lower = name.toLowerCase();
  for (const [repo, by] of cache) if (repo.toLowerCase() === lower && by.toLowerCase() === o) return repo;
  return null;
}

/**
 * A repo key as a person writes it, the form writtenRepo reads back as that key: the GitHub name of a home owner's repo, `owner/name`
 * of another owner's. A repo with no known owner keeps its key.
 */
export function writtenFormOf(repo: string): string {
  const o = knownOwner(repo);
  if (o === null) return repo;
  return o.toLowerCase() === homeOwner()?.toLowerCase() ? ghNameOf(repo) : `${o}/${ghNameOf(repo)}`;
}

/** writtenRepo of a written `owner/name` or bare `name`; throws an Error that says what to write instead. */
export function writtenRepoOf(written: string): string {
  const i = written.indexOf("/");
  const owner = i < 0 ? null : written.slice(0, i), name = written.slice(i + 1);
  const repo = writtenRepo(owner, name);
  if (repo !== null) return repo;
  if (owner !== null) throw new Error(`${owner}/${name} is not a known repo of ${owner}`);
  const home = homeOwner(), other = knownOwner(name);
  if (home === null) throw new NoHomeOwnerError(`write ${other ?? "owner"}/${name}`);
  throw new Error(other ? `${name} is not a repo of ${home}; write ${other}/${name}` : `${home}/${name} is not a known repo`);
}

/** The owner a repo ref names: the written owner of `owner/name`; for a bare name, the home owner (writtenRepo). */
export function refOwner(ref: string): string | null {
  const i = ref.indexOf("/");
  return i >= 0 ? ref.slice(0, i) : homeOwner();
}

/** Whether two repo refs (`owner/name`, or a bare name) name the same repo: the same name, and the same owner when both have one (refOwner). Any case. */
export function sameRepo(a: string, b: string): boolean {
  const name = (s: string): string => s.slice(s.indexOf("/") + 1).toLowerCase();
  if (name(a) !== name(b)) return false;
  const oa = refOwner(a);
  const ob = refOwner(b);
  return oa === null || ob === null || oa.toLowerCase() === ob.toLowerCase();
}

/**
 * The repo key a written `owner/name` or bare name stands for (writtenRepo); otherwise the ref with its owner (the home
 * owner's for a bare name), which no repo key equals, so another owner's same-name repo is never taken for it.
 */
export function keyOfWritten(ref: string): string {
  const i = ref.indexOf("/");
  const owner = i < 0 ? null : ref.slice(0, i), name = ref.slice(i + 1);
  return writtenRepo(owner, name) ?? (owner === null ? `${homeOwner() ?? "(no home owner)"}/${name}` : ref);
}

/**
 * How a prompt or message names a repo: a home owner's repo by its current GitHub name, any other owner's as `owner/name`. A repo
 * without an owner keeps its key, which keyRefOf reads back.
 */
export function shownRepo(repo: string): string {
  const o = knownOwner(repo);
  if (o === null) return repo;
  return o.toLowerCase() === homeOwner()?.toLowerCase() ? ghNameOf(repo) : `${o}/${ghNameOf(repo)}`;
}

/** An item ref as a prompt or message shows it: shownRepo, "#", and the number (or a group's numbers, `12+13`, `12~13`). */
export const shownRef = (repo: string, rest: number | string): string => `${shownRepo(repo)}#${rest}`;

/** shownRef of a stored ref, `key#rest` (an item id, a pair's or group's ref); text without a "#" as it is. */
export function shownOf(ref: string): string {
  const i = ref.lastIndexOf("#");
  return i > 0 ? shownRef(ref.slice(0, i), ref.slice(i + 1)) : ref;
}

/**
 * The stored `key#rest` a written ref names (`owner/name#rest` or bare `name#rest`, writtenRepo's rules), or null: how a model's
 * answer or a person's ref is read back. A bare name that is the key of a repo without an owner is that key (shownRepo's form).
 */
export function keyRefOf(written: string): string | null {
  const m = /^(?:([A-Za-z0-9-]+)\/)?([A-Za-z0-9._-]+)#([0-9][0-9+~]*)$/.exec(written.trim());
  if (!m) return null;
  const repo = writtenRepo(m[1] ?? null, m[2]!) ?? (m[1] === undefined && knownOwner(m[2]!) === null ? m[2]! : null);
  return repo === null ? null : `${repo}#${m[3]}`;
}

/**
 * The key of a repo named either by its key or, as a command names a repo it refused or another owner's, by `owner/name`
 * (keyOfWritten). A key holds no "/", so the owner is never dropped to match a key by its name alone.
 */
export const keyOrWritten = (repo: string): string => (repo.includes("/") ? keyOfWritten(repo) : repo);

/** The tracked repository a command's pull request names (writtenRepo's rules). */
export function trackedDep(tracked: readonly string[], ref: PrRef): ItemKey | null {
  const repo = writtenRepo(ref.owner, ref.name);
  return repo !== null && tracked.includes(repo) ? { repo, number: ref.number } : null;
}

/** The instance's home owner, or null when none is set. */
export function homeOwner(): string | null {
  refresh();
  if (storedHome) return storedHome;
  const env = envVar("HOME_OWNER")?.trim();
  return env && OWNER.test(env) ? env : null;
}

/** The owners ownerOf answers with and the home owner, as one string: changes when the cache does. */
export function ownersStamp(): string {
  refresh();
  const byKey = (a: [string, unknown], b: [string, unknown]): number => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  return JSON.stringify([homeOwner(), ...[...cache].sort(byKey), ...[...ghNames].sort(byKey)]);
}

/** The repo's current name on GitHub: its `gh_name`, else its key. The key itself is never sent to GitHub or shown as a name. */
export function ghNameOf(repo: string): string {
  refresh();
  return ghNames.get(repo) ?? repo;
}

/** The repo's GitHub owner and name, as a GraphQL query's `owner` and `name`; throws UnknownOwnerError for a repo without an owner. */
export const ghRepo = (repo: string): { owner: string; name: string } => ({ owner: ownerOf(repo), name: ghNameOf(repo) });

/** `owner/name` of a known repo on GitHub, the one form every GitHub path, URL and shown name takes; throws UnknownOwnerError for a repo without an owner. */
export const slugOf = (repo: string): string => `${ownerOf(repo)}/${ghNameOf(repo)}`;

/** slugOf(), or null for a repo without an owner. */
export function knownSlug(repo: string): string | null {
  const o = knownOwner(repo);
  return o === null ? null : `${o}/${ghNameOf(repo)}`;
}

/** Every known repo's owner, by repo key: what an older worker reads from its task (slugIn's fallback). */
export function knownOwners(): Record<string, string> {
  refresh();
  return Object.fromEntries(cache);
}

/** Every known repo's `owner/name` on GitHub, by repo key: what a process with no database gets with its task (slugIn). */
export function knownSlugs(): Record<string, string> {
  refresh();
  return Object.fromEntries([...cache].map(([k, o]) => [k, `${o}/${ghNames.get(k) ?? k}`]));
}

/** The repo maps a task carries: `slugs` (knownSlugs), and `owners` (knownOwners), all a task from an older server has. */
export type TaskRepos = { slugs?: Record<string, string>; owners?: Record<string, string> };

/**
 * slugOf() for a process with no database (a build pod, a worker): from the slugs the server sent with its task, else from its
 * owners (an older server's task, whose repo names were their keys). Throws UnknownOwnerError for a repo it names no valid
 * `owner/name` of, so nothing is read under a guessed owner.
 */
export function slugIn(t: TaskRepos): (repo: string) => string {
  return (repo) => {
    const slug = t.slugs && Object.hasOwn(t.slugs, repo) ? t.slugs[repo]! : null;
    if (slug !== null) {
      const i = slug.indexOf("/");
      if (i > 0 && OWNER.test(slug.slice(0, i)) && GH_NAME.test(slug.slice(i + 1))) return slug;
      throw new UnknownOwnerError(repo);
    }
    const o = t.owners && Object.hasOwn(t.owners, repo) ? t.owners[repo]! : null;
    if (o === null || !OWNER.test(o)) throw new UnknownOwnerError(repo);
    return `${o}/${repo}`;
  };
}

/** Splits `owner/name`, or a bare name of the home owner's (owner null when no home owner is set). Use writtenRepo to resolve it. */
export function splitSlug(s: string): { owner: string | null; name: string } {
  const i = s.indexOf("/");
  return i < 0 ? { owner: homeOwner(), name: s } : { owner: s.slice(0, i), name: s.slice(i + 1) };
}

/** Test hook: forgets the cached owners, the home owner and the database. */
export function resetOwners(): void {
  cache = new Map();
  ghNames = new Map();
  byId = new Map();
  bySlug = new Map();
  storedHome = null;
  source = null;
  asyncSource = null;
  reloading = false;
  missRead = null;
  loadedAt = 0;
  missedAt = 0;
}
