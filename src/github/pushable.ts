// Whether a PR's head branch lives on a fork: the one reading of the mirror's head repository that every fork rule uses.
import { knownSlug } from "../owners.ts";

/**
 * Whether a PR's head branch lives on a fork: its head repository (`head_repo`, `owner/name`) is not the repo itself. The one
 * reading every fork rule uses (the PR's landing, the push to its branch, crate mirror pulls, the author's write permission). An
 * unknown head repository (GitHub names none once the fork is deleted) and a repo whose owner is not known count as forks, the
 * stricter reading.
 */
export function isFork(row: { repo: string; head_repo: string | null | undefined }): boolean {
  const slug = knownSlug(row.repo);
  return !row.head_repo || slug === null || row.head_repo.toLowerCase() !== slug.toLowerCase();
}

/** The PR's head repository is the pipeline account's fork of the repo: a PR AutoCraft opened on the legacy identity. */
export const ownHeadRepo = (repo: string, headRepo: string | null, pipelineLogin: string | null): boolean =>
  !!pipelineLogin && !!headRepo && isFork({ repo, head_repo: headRepo }) && headRepo.split("/")[0]!.toLowerCase() === pipelineLogin.toLowerCase();
