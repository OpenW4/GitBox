import type { HiddenRepos } from "../../hidden-sql.ts";
import { homeOwner, knownOwner, knownSlug, shownRepo } from "../../owners.ts";
import { HttpError } from "../server/util.ts";
import type { RepoNames } from "../../../web/src/api/types.ts";
import type { Req, User } from "../types.ts";
import { securityRepo } from "../../security/rules.ts";
import { canSeeInternals, isAddedStaff } from "./staff.ts";
import { listQuietPrs, loadQuiet } from "../../data/security/index.ts";
import type { Db } from "../../db/index.ts";
import { knownNames, loadVisibilityInputs } from "../../data/views/visibility.ts";
import type { VisibilityInputs } from "../../data/views/types.ts";
import { HOLD_MAX, isWrite, loadPermissionsForRepos } from "../../data/access/index.ts";

export { excludeHiddenExpr } from "../../data/views/visibility.ts";

const memo = new WeakMap<Req, Promise<string[]>>();
const inputsMemo = new WeakMap<Req, Promise<VisibilityInputs>>();

const inputsOf = (db: Db, req: Req): Promise<VisibilityInputs> => {
  let p = inputsMemo.get(req);
  if (!p) inputsMemo.set(req, (p = loadVisibilityInputs(db)));
  return p;
};

async function visibleFrom(inputs: VisibilityInputs, user: Pick<User, "role" | "canRead">): Promise<string[]> {
  const tracked = [...inputs.tracked.keys()].sort();
  if (user.role === "operator") return tracked;
  const pub = new Set(tracked.filter((r) => inputs.repos.get(r)?.visibility?.toLowerCase() === "public"));
  const rest = tracked.filter((r) => !pub.has(r));
  const ok = await Promise.all(rest.map((r) => user.canRead(r).catch(() => false)));
  const allowed = new Set(rest.filter((_, i) => ok[i]));
  return tracked.filter((r) => pub.has(r) || allowed.has(r));
}

/** The tracked repos `user` may see; also used by the server for image requests. */
export async function visibleTo(db: Db, user: Pick<User, "role" | "canRead">): Promise<string[]> {
  return visibleFrom(await loadVisibilityInputs(db), user);
}

/**
 * Tracked repos the requester may see, sorted by name; with a project scope (`req.scope`, set only on `scoped` list routes)
 * that is one of them, only that repo. A scope the requester cannot see is ignored, so a stale picker never empties the app.
 */
export async function visibleRepos(db: Db, req: Req): Promise<string[]> {
  const all = await allVisibleRepos(db, req);
  return req.scope && all.includes(req.scope) ? [req.scope] : all;
}

/** Tracked repos the requester may see, ignoring the project scope: for the picker itself, write rights and repo checks. */
export async function allVisibleRepos(db: Db, req: Req): Promise<string[]> {
  let p = memo.get(req);
  if (!p) memo.set(req, (p = inputsOf(db, req).then((i) => visibleFrom(i, req.user))));
  return p;
}

/**
 * GET /api/repos/owners: by repo key, each visible repo's owner and its `owner/name` on GitHub (knownSlug), for repos with a
 * known owner, and the home owner. The web app builds GitHub links and routes from the slugs, writes a repo to the API as its
 * slug, and shows a home owner's repo by its name alone.
 */
export async function repoOwners(db: Db, req: Req): Promise<RepoNames> {
  const owners: Record<string, string> = {}, slugs: Record<string, string> = {};
  for (const r of await allVisibleRepos(db, req)) {
    const o = knownOwner(r), slug = knownSlug(r);
    if (o) owners[r] = o;
    if (slug) slugs[r] = slug;
  }
  return { owners, slugs, home: homeOwner() };
}

/**
 * Every known repo the requester may not see: all repos in the mirror and in the pipeline tables, tracked or not (rows
 * of an untracked repo stay in jobs, tasks and runs, and are for operators only). Empty for operators. The pseudo repo
 * of a repo's security scans (`(security):<repo>`, where its jobs and agent runs are recorded) is hidden from viewers
 * and from maintainers who cannot see the repo, so every listing that leaves out hidden repos leaves the scans out too.
 */
export async function hiddenRepos(db: Db, req: Req): Promise<HiddenRepos> {
  if (req.scope && (await allVisibleRepos(db, req)).includes(req.scope)) return scopedHiddenRepos(db, req, req.scope);
  if (req.user.role === "operator") return [];
  const visibleList = await visibleRepos(db, req);
  const visible = new Set(visibleList);
  const known = knownNames(await inputsOf(db, req));
  const scans = new Set(await scanRepos(db, req, visibleList));
  const hidden = known.filter((r) => !visible.has(r));
  // The list stays the denylist for text matching; SQL filters use the allow-list attached to it (see excludeHiddenExpr).
  // Staff who see a repo's security scans have its security pseudo repo in the allow-list.
  return Object.assign([...hidden, ...known.filter((r) => !scans.has(r)).map(securityRepo)], { visible: [...visibleList, ...visibleList.filter((r) => scans.has(r)).map(securityRepo)] });
}

const repoOfRef = (ref: string): string => ref.slice(0, ref.lastIndexOf("#"));

/**
 * Quiet pull requests (`repo#number`) the requester may not see: none for operators and the maintainers an operator added, every one
 * for a viewer, and for a maintainer by GitHub write access those of the repos outside scanRepos. `refs`: only these are looked up.
 */
export async function quietHidden(db: Db, req: Pick<Req, "user">, refs?: readonly string[]): Promise<Set<string>> {
  if (isAddedStaff(req.user)) return new Set();
  const all = refs ? await loadQuiet(db, [...refs]) : await listQuietPrs(db);
  if (!canSeeInternals(req) || !all.size) return all;
  const seen = new Set(await scanRepos(db, req, [...new Set([...all].map(repoOfRef))]));
  return new Set([...all].filter((ref) => !seen.has(repoOfRef(ref))));
}

/**
 * Of the repos the requester sees, those whose security scans and quiet fixes it sees too: every one for operators and the
 * maintainers an operator added, none for a viewer, and for a maintainer by GitHub write access the ones its cached permission
 * says it may write. That cache is the session's own grant check (src/dash/server/write-access.ts), read again every
 * PERM_READ_TTL while the session is used; one GitHub failed to confirm within HOLD_MAX counts for nothing.
 */
export async function scanRepos(db: Db, req: Pick<Req, "user">, visible: readonly string[]): Promise<string[]> {
  if (!canSeeInternals(req)) return [];
  if (!req.user.auto) return [...visible];
  const perms = await loadPermissionsForRepos(db, req.user.login, [...visible]);
  const now = Date.now();
  return visible.filter((r) => { const p = perms.get(r); return !!p && isWrite(p.permission) && now - Date.parse(p.checkedAt) < HOLD_MAX; });
}

/**
 * Hidden repos for a view scoped to one repo: every other known repo is hidden, as if the requester could see only `repo`
 * (and, for staff, its security pseudo repo). 404 unless `repo` is visible.
 */
async function scopedHiddenRepos(db: Db, req: Req, repo: string): Promise<HiddenRepos> {
  await needVisible(db, req, repo);
  const staff = (await scanRepos(db, req, [repo])).length > 0;
  const others = knownNames(await inputsOf(db, req)).filter((r) => r !== repo);
  return Object.assign([...others, ...others.map(securityRepo), ...(staff ? [] : [securityRepo(repo)])], { visible: staff ? [repo, securityRepo(repo)] : [repo] });
}

/** 404 unless the repo is tracked and visible to the requester; the message is the same for both. */
export async function needVisible(db: Db, req: Req, repo: string): Promise<void> {
  if (!(await allVisibleRepos(db, req)).includes(repo)) throw new HttpError(404, `${shownRepo(repo)} is not a tracked repo`);
}

const namePatterns = new WeakMap<string[], RegExp | null>();

/** Matches a hidden repo name only as a whole name: "craft" is not found in "designcraft" or "craft-launcher". */
function hiddenPattern(hidden: string[]): RegExp | null {
  let re = namePatterns.get(hidden);
  if (re === undefined) {
    re = hidden.length ? new RegExp(`(?<![\\w.-])(?:${hidden.map((h) => h.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})(?![\\w-]|\\.[\\w-])`) : null;
    namePatterns.set(hidden, re);
  }
  return re;
}

/** Free text from the pipeline (breaker, pause and status reasons) can quote an item of a repo the caller may not see: it is left out whole then. */
export function blankIfHidden<T extends string | null | undefined>(text: T, hidden: string[]): T | "" {
  const re = text ? hiddenPattern(hidden) : null;
  return text && re?.test(text) ? "" : text;
}
