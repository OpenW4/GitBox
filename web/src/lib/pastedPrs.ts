// The PRs a pasted text names, for the box in the Landing queue page's Add overlay (src/modules/maintain/core/AddPr.tsx). No framework
// imports: the tests load this file directly.
import { t } from "../../../src/i18n/index.ts";

const short = (repo: string) => repo.slice(repo.lastIndexOf("/") + 1);
export type Pr = { repo: string; number: number };

/**
 * The PRs a pasted text names, each once: GitHub pull request links, `owner/repo#12` and `repo#12`, split on spaces, commas and
 * lines; `#12` or `12` only when the sender runs one repo. A link names its owner, so it matches only that repo; a short name
 * matches only when one repo the sender runs has it. `repos` are the full names of every repo the sender runs. `skipped` holds what
 * it could not read, or a repo the sender does not run.
 */
export function readPrs(text: string, repos: readonly string[]): { prs: Pr[]; skipped: string[] } {
  const prs: Pr[] = [];
  const skipped: string[] = [];
  for (const token of text.split(/[\s,;]+/).filter(Boolean)) {
    const url = /github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)/i.exec(token);
    const ref = url ? [`${url[1]}/${url[2]}`, url[3]!] : /^(?:([\w.-]+(?:\/[\w.-]+)?)#|#)?(\d+)$/.exec(token)?.slice(1);
    if (!ref) { skipped.push(token); continue; }
    const [name, n] = ref;
    const number = Number(n);
    if (!Number.isSafeInteger(number) || number <= 0) { skipped.push(t("{ref} (not a PR number)", { ref: token })); continue; }
    const named = name?.toLowerCase();
    const found = !named ? (repos.length === 1 ? [repos[0]!] : [])
      : repos.filter((r) => (named.includes("/") ? r.toLowerCase() === named : short(r).toLowerCase() === named));
    if (found.length > 1) { skipped.push(t("{ref} (more than one repo has that name: use owner/repo#12)", { ref: token })); continue; }
    const repo = found[0];
    if (!repo) { skipped.push(name ? t("{ref} (you cannot merge in {repo})", { ref: token, repo: name }) : t("{ref} (name the repo: repo#12)", { ref: token })); continue; }
    if (!prs.some((p) => p.repo === repo && p.number === number)) prs.push({ repo, number });
  }
  return { prs, skipped };
}
