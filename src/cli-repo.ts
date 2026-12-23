// How a command-line argument names a repo: `owner/name`, or a bare name of the home owner's repo (owners.ts writtenRepoOf).
import { writtenRepoOf } from "./owners.ts";

/** The key of the repo a command-line argument names; one it names none of ends the command with what to write instead. */
export function repoArg(written: string): string {
  try {
    return writtenRepoOf(written);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}
