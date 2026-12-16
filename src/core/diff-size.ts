// The automatic merge rule's size and churn limits on a PR's diff. Lines are compared with all whitespace removed, so a change of
// indentation or line endings counts as no change (as `git diff -w` reads it), and blank lines count for nothing. Lockfiles are
// left out of the count: the lockfile check (lockfiles.ts) reads them.
import { isLockfile, splitDiff, type FileDiff } from "../task/review/diff.ts";

/** Over this many changed lines, ignoring whitespace and line endings, the rule leaves the PR to a person. */
export const RULE_LINE_CAP = 400;
/** A file with at least this many lines that change only in whitespace or line endings, and no more real changes than those, is a rewrite. */
export const CHURN_MIN_LINES = 50;

export const sizeReason = (lines: number): string => `changes ${lines.toLocaleString("en")} lines, ignoring whitespace and line endings, over the automatic rule's cap of ${RULE_LINE_CAP}`;
export const churnReason = (paths: readonly string[]): string => {
  const named = paths.slice(0, 3).join(", "), more = paths.length - 3;
  return `rewrites the line endings or formatting of whole files (${named}${more > 0 ? ` and ${more} more` : ""})`;
};

/** One file's changed lines ignoring whitespace (`real`) and the removed lines that came back with only whitespace changed (`wsOnly`). */
export function fileSize(f: FileDiff): { real: number; wsOnly: number } {
  let real = 0, wsOnly = 0;
  let removed: string[] = [], added: string[] = [];
  const flush = () => {
    const left = new Map<string, number>();
    for (const r of removed) left.set(r, (left.get(r) ?? 0) + 1);
    for (const a of added) {
      const n = left.get(a) ?? 0;
      if (n > 0) { left.set(a, n - 1); wsOnly++; } else real++;
    }
    for (const n of left.values()) real += n;
    removed = []; added = [];
  };
  for (const l of f.body) {
    if (l.startsWith("@@ ")) { flush(); continue; }
    const side = l[0];
    if (side !== "+" && side !== "-") continue;
    const norm = l.slice(1).replace(/\s+/g, "");
    if (!norm) continue;
    (side === "-" ? removed : added).push(norm);
  }
  flush();
  return { real, wsOnly };
}

/** The diff's changed lines ignoring whitespace and line endings, and the files whose change is mostly a whitespace or line-ending rewrite. */
export function diffSize(diff: string): { lines: number; churn: string[] } {
  let lines = 0;
  const churn: string[] = [];
  for (const f of splitDiff(diff)) {
    if (isLockfile(f.path)) continue;
    const s = fileSize(f);
    lines += s.real;
    if (s.wsOnly >= CHURN_MIN_LINES && s.wsOnly >= s.real) churn.push(f.path);
  }
  return { lines, churn };
}

/** The rule's reasons from the diff's size: over the cap, and whole-file rewrites (checked whatever the size). */
export function sizeReasons(diff: string): string[] {
  const { lines, churn } = diffSize(diff);
  return [...(lines > RULE_LINE_CAP ? [sizeReason(lines)] : []), ...(churn.length ? [churnReason(churn)] : [])];
}
