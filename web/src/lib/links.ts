// Readable URLs for items, batches. No framework imports: the server and the tests load this file directly.
import type { ItemKind, RepoNames } from "../api/types.ts";

// Each visible repo's owner and `owner/name` on GitHub, by repo key, and the home owner, from `/api/repos/owners`, set before the
// app renders and after a repo is tracked. A repo the API names no owner for gets no GitHub link.
let owners: Record<string, string> = {};
let slugs: Record<string, string> = {};
let home: string | null = null;
export const setRepoOwners = (next: RepoNames): void => { owners = next.owners; slugs = next.slugs; home = next.home ?? null; };

/** A process's own lookup of a repo's `owner/name` and of the home owner, used instead of the API's maps (the server's src/owners.ts). */
export type RepoNamer = { slug: (repo: string) => string | null; home: () => string | null };
let namer: RepoNamer | null = null;
export const setRepoNamer = (n: RepoNamer): void => { namer = n; };
const homeOwner = (): string | null => (namer ? namer.home() : home);

/** The owner of a repo given as `owner/name`, or as a key the API named an owner for; null otherwise. */
export const ownerOfRepo = (repo: string): string | null => (repo.includes("/") ? repo.slice(0, repo.indexOf("/")) : owners[repo] ?? null);
/** `owner/name` on GitHub (a renamed repo's current name) of a repo given as its key or as `owner/name`; null when its owner is not known. */
export const repoSlug = (repo: string): string | null => {
  if (repo.includes("/")) return repo;
  if (namer) return namer.slug(repo);
  if (Object.hasOwn(slugs, repo)) return slugs[repo]!;
  const o = ownerOfRepo(repo);
  return o === null ? null : `${o}/${repo}`;
};

/** A repo as the dashboard shows it: a home owner's repo by its current GitHub name, another owner's as `owner/name`; the key when its owner is not known. */
export const repoLabel = (repo: string): string => {
  const slug = repoSlug(repo);
  if (slug === null) return repo;
  const i = slug.indexOf("/"), h = homeOwner();
  return h !== null && slug.slice(0, i).toLowerCase() === h.toLowerCase() ? slug.slice(i + 1) : slug;
};

/**
 * The repo key of a route's `owner` and `name`: the repo whose current GitHub name it is, else the one tracked under that name, of
 * that owner (any case). A repo the dashboard does not know comes back as `owner/name`, which the API resolves or refuses.
 */
export function repoOfSlug(owner: string, name: string): string {
  const slug = `${owner}/${name}`.toLowerCase(), o = owner.toLowerCase(), n = name.toLowerCase();
  return Object.keys(slugs).find((k) => slugs[k]!.toLowerCase() === slug)
    ?? Object.keys(owners).find((k) => k.toLowerCase() === n && owners[k]!.toLowerCase() === o)
    ?? `${owner}/${name}`;
}

/** The repo key a bare name in an older link stands for: the home owner's repo of that name (repoOfSlug); null when there is none. */
export function homeRepoOf(name: string): string | null {
  const h = homeOwner();
  if (h === null) return null;
  const key = repoOfSlug(h, name);
  return key.includes("/") ? null : key;
}

/**
 * The repo key an older link's bare name stands for. Older links were written with repo keys, which are unique, so a name that is a
 * key the API named an owner for is that repo, whoever owns it; otherwise the home owner's repo of that name (homeRepoOf). Null when
 * there is neither.
 */
export function oldLinkRepoOf(name: string): string | null {
  return Object.hasOwn(owners, name) ? name : homeRepoOf(name);
}

/** A repo written in a URL, `owner/name` or an older link's bare name: its key (repoOfSlug, oldLinkRepoOf); a bare name that names none stays as given. */
export function repoOfRef(ref: string): string {
  const i = ref.indexOf("/");
  return i < 0 ? oldLinkRepoOf(ref) ?? ref : repoOfSlug(ref.slice(0, i), ref.slice(i + 1));
}

/** A repo as route segments, `owner/name`; the key alone when its owner is not known. */
export const repoSegments = (repo: string): string => (repoSlug(repo) ?? repo).split("/").map(encodeURIComponent).join("/");

/** A repo as the API takes it: `owner/name` when known (a bare name would be the home owner's), else as given. */
export const apiRepo = (repo: string): string => repoSlug(repo) ?? repo;
/** `https://github.com/<owner>/<name>` of a repo, or null when its owner is not known. */
export const githubRepoUrl = (repo: string): string | null => {
  const slug = repoSlug(repo);
  return slug === null ? null : `https://github.com/${slug.split("/").map(encodeURIComponent).join("/")}`;
};

/** The issue or PR on GitHub, or null when the repo's owner is not known. Without a known `kind` the issue URL is used; GitHub redirects /issues/N to the PR when N is one. */
export const githubItemUrl = (repo: string, number: number, kind?: ItemKind | null): string | null => {
  const base = githubRepoUrl(repo);
  return base === null ? null : `${base}/${kind === "pr" ? "pull" : "issues"}/${number}`;
};

/** `/items/<owner>/<name>/<n>`, the item's page. */
export const itemPath = (repo: string, number: number): string => `/items/${repoSegments(repo)}/${number}`;

/** `/repos/<owner>/<name>`, the repo's page. */
export const repoPath = (repo: string): string => `/repos/${repoSegments(repo)}`;

export const readableQuery = (q: string): string => encodeURIComponent(q).replace(/%3A/gi, ":").replace(/%2C/gi, ",").replace(/%2F/gi, "/").replace(/%20/g, "+");

/** The Items list of a query, `/items?q=is:outside-held+author:eve`; `open` shows that item beside the list. */
export const itemsPath = (q: string, open?: { repo: string; number: number }): string =>
  `/items?q=${readableQuery(q)}${open ? `&open=${repoSegments(open.repo)}/${open.number}` : ""}`;

/** A GitHub account's profile; an app's `name[bot]` login is the app's page, and a trusted user's `name (trusted)` is name's. */
export const githubProfileUrl = (raw: string): string => {
  const login = raw.replace(/ \(trusted\)$/, "");
  return login.endsWith("[bot]") ? `https://github.com/apps/${encodeURIComponent(login.slice(0, -"[bot]".length))}` : `https://github.com/${encodeURIComponent(login)}`;
};

/**
 * `photocraft#15343` for a GitHub issue or PR link such as `https://github.com/acme/photocraft/pull/15343/files#r1`,
 * so a pasted link searches like a typed ref. Anything else comes back unchanged.
 */
export function githubUrlToRef(text: string): string {
  const m = /^\s*(?:https?:\/\/)?(?:www\.)?github\.com\/[^/\s]+\/([^/\s]+)\/(?:pull|issues)\/(\d+)(?:[/?#]\S*)?\s*$/i.exec(text);
  return m ? `${m[1]}#${m[2]}` : text;
}

/** `owner/designcraft` and `designcraft` name the same repo. */
export const shortRepo = (repo: string): string => repo.slice(repo.lastIndexOf("/") + 1);

/** The item a decision id names: `<repo>#<n>:<kind>...`, or a duplicate group's `<repo>:dupegroup:<n>` (its lowest item). */
export function decisionItem(id: string): { repo: string; number: number } | null {
  const m = /^([^#:/\s]+)(?:#|:dupegroup:)([1-9]\d*)(?::|$)/.exec(id);
  return m ? { repo: m[1]!, number: Number(m[2]) } : null;
}

/** A file at a commit on GitHub, at the given line, or null when the repo's owner is not known. */
export const githubBlobUrl = (repo: string, sha: string, path: string, line?: number): string | null => githubRepoUrl(repo) === null ? null :
  `${githubRepoUrl(repo)!}/blob/${encodeURIComponent(sha)}/${path.split("/").map(encodeURIComponent).join("/")}${line ? `#L${line}` : ""}`;

