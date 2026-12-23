import { homeOwner, knownOwner, rereadOwners, writtenRepo, writtenRepoOf } from "../../owners.ts";

/** `https://github.com/<owner>/<repo>/pull/<n>` (or `/issues/<n>`), `<owner>/<repo>#<n>`, or `<repo>#<n>` of the home owner's repo. */
export function parseItemRef(input: unknown): { repo: string; number: number } {
  const t = typeof input === "string" ? input.trim() : "";
  const m = /^https?:\/\/github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/(?:pull|issues)\/([1-9][0-9]*)(?:[/?#].*)?$/.exec(t)
    ?? /^(?:([A-Za-z0-9._-]+)\/)?([A-Za-z0-9._-]+)#([1-9][0-9]*)$/.exec(t);
  if (!m) throw new Error("not an item: use a GitHub URL, repo#number or owner/repo#number");
  return { repo: writtenRepoOf(m[1] ? `${m[1]}/${m[2]}` : m[2]!), number: Number(m[3]) };
}

/**
 * The key of the repo written as `owner/name`, or as a bare name of the home owner's (writtenRepo). A repo it names no key of
 * stays as written, a name no key equals: `owner/name` holds a "/", which no key does, and a bare name that is another owner's
 * key goes under the home owner. Every check then answers an unknown repo, or another owner's of the same name, as it answers a
 * repo the reader may not see or write (the visibility check's 404, the write check's 403, the tracked check's refusal), so the
 * answer tells no one which repos exist or who owns them.
 */
export function writtenKey(written: string): string {
  const { owner, name } = splitWritten(written);
  const key = writtenRepo(owner, name);
  if (key !== null) return key;
  return owner === null && knownOwner(name) !== null ? [homeOwner() ?? "", name].join("/") : written;
}

/**
 * writtenKey, after reading the repos again on a miss (a repo another process tracked or renamed a moment ago), also when the bare
 * name is already another owner's key in the cache.
 */
export async function repoKeyOf(written: string): Promise<string> {
  const { owner, name } = splitWritten(written);
  if (writtenRepo(owner, name) === null) await rereadOwners();
  return writtenKey(written);
}

function splitWritten(written: string): { owner: string | null; name: string } {
  const i = written.indexOf("/");
  return { owner: i < 0 ? null : written.slice(0, i), name: written.slice(i + 1) };
}

/**
 * Resolves a request's repo, the `:repo` route parameter and the `repo` query parameter, to its key in place, so a handler
 * reads keys only. An empty `repo` query stays empty (no filter).
 */
export async function resolveRepoArgs(params: Record<string, string>, query: URLSearchParams): Promise<void> {
  if (params.repo !== undefined) params.repo = await repoKeyOf(params.repo);
  const q = query.get("repo");
  if (q) query.set("repo", await repoKeyOf(q));
}
