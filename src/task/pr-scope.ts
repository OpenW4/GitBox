// Whether a fix's parts point into the pull request's own diff (head against its merge base with the default branch). A part a
// review found in code that is no longer part of that diff (a stacked PR's base PR merged, and a merge of the default branch
// brought its code in another way) is not this PR's defect: the fix lists it as a follow-up (src/item/reduce.ts listNotInPr).
import type { Part } from "../item/contract.ts";
import { isDeletedFile, splitDiff } from "./review/diff.ts";

/**
 * The files of a diff with the line ranges (first and last line, inclusive) its hunks cover on the new side, context lines
 * included. null: the file is in the diff but no line of it can be judged (no hunk, as for a binary file, a mode change or a pure
 * rename; a deleted file; the old name of a renamed file).
 */
export function prHunks(diffText: string): Map<string, [number, number][] | null> {
  const files = new Map<string, [number, number][] | null>();
  for (const f of splitDiff(diffText)) {
    if (f.path === "?") continue;
    const ranges: [number, number][] = [];
    for (const l of f.body) {
      const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(l);
      if (!h) continue;
      const start = Number(h[1]), count = h[2] === undefined ? 1 : Number(h[2]);
      if (count > 0) ranges.push([start, start + count - 1]);
    }
    files.set(f.path, isDeletedFile(f) || !f.body.some((l) => l.startsWith("@@ ")) ? null : ranges);
    if (f.oldPath !== f.path && f.oldPath !== "?" && !files.has(f.oldPath)) files.set(f.oldPath, null);
  }
  return files;
}

/** A path as a review or a check names it, without a leading `./` or `/`. */
const plainPath = (p: string): string => p.trim().replace(/^(\.\/|\/)+/, "");

/** The targeted parts a fix may judge by place: planned review parts of its scope that name a file. */
function judged(parts: readonly Part[], scope: readonly number[]): Part[] {
  const want = new Set(scope);
  return parts.filter((p) => want.has(p.n) && p.state === "planned" && p.source === "review" && typeof p.file === "string" && plainPath(p.file) !== "");
}

/**
 * The numbers of the targeted parts (`scope`) whose code is not in the PR's own diff (`diffText`): their file is not in it, or their
 * line falls outside every new-side hunk of the file. Only planned review parts with a file are judged; a file whose lines cannot
 * be judged (prHunks null) keeps its parts. A diff with no file section is not judged at all: a pull request always changes something.
 */
export function notInPr(parts: readonly Part[], scope: readonly number[], diffText: string): number[] {
  const files = prHunks(diffText);
  if (!files.size) return [];
  return judged(parts, scope).filter((p) => {
    const path = plainPath(p.file!);
    if (!files.has(path)) return true;
    const ranges = files.get(path);
    if (ranges === null || ranges === undefined || p.line === undefined || !Number.isInteger(p.line)) return false;
    return !ranges.some(([a, b]) => p.line! >= a && p.line! <= b);
  }).map((p) => p.n);
}

/** Whether `path` is a file of the PR's own diff (either name of a renamed file). */
export function inPrDiff(diffText: string, path: string): boolean {
  return prHunks(diffText).has(plainPath(path));
}

/**
 * The numbers of the targeted parts (`scope`) that name one of `paths`: as their file, or in their title or detail. Only planned
 * review parts with a file are taken, as notInPr judges.
 */
export function partsNaming(parts: readonly Part[], scope: readonly number[], paths: readonly string[]): number[] {
  const named = paths.map(plainPath).filter((p) => p !== "");
  if (!named.length) return [];
  return judged(parts, scope).filter((p) => named.some((x) => plainPath(p.file!) === x || p.title.includes(x) || (p.detail ?? "").includes(x))).map((p) => p.n);
}
