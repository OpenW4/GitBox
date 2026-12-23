// The read-only evaluation mode (AUTOCRAFT_GITHUB_READ_ONLY=1, docs/operations.md, Run a read-only evaluation): AutoCraft reads
// GitHub (sync, reviews) and writes nothing to it. src/github/write.ts refuses each write before its audit row or request, and
// the outbox settles an effect that would write to GitHub as failed, once, without calling its writer (src/effects/outbox.ts).
// Read at each call, so a test or a process that changes the variable sees it at once.
import { envVar } from "../env.ts";
import { markUnsent } from "./unsent.ts";

/** Whether this process is in the read-only evaluation mode: `AUTOCRAFT_GITHUB_READ_ONLY` is `1`. */
export const githubReadOnly = (): boolean => envVar("GITHUB_READ_ONLY") === "1";

/** Why a GitHub write was not made in the read-only mode. */
export const READ_ONLY_REFUSAL = "GitHub writes are off: this instance runs a read-only evaluation (AUTOCRAFT_GITHUB_READ_ONLY=1)";

/** A GitHub write the read-only mode refused; no request went out (marked unsent). */
export class GithubReadOnlyError extends Error {
  constructor(what?: string) {
    super(what ? `${what}: ${READ_ONLY_REFUSAL}` : READ_ONLY_REFUSAL);
  }
}

/** A new refusal of `what` (an action on a target), marked as raised before any request went out. */
export const readOnlyRefusal = (what?: string): GithubReadOnlyError => markUnsent(new GithubReadOnlyError(what));

/** Whether `e`, or an error it wraps (`cause`, a few levels deep), is a refusal of the read-only mode. */
export function isReadOnlyRefusal(e: unknown): boolean {
  for (let x = e, depth = 0; x && depth < 5; x = (x as { cause?: unknown }).cause, depth++) {
    if (x instanceof GithubReadOnlyError) return true;
  }
  return false;
}
