// The review of a change AutoCraft keeps for a merge batch on its own side: a conflict resolution (src/task/kinds/conflict.ts) or a
// car's CI fix (src/task/kinds/ci-fix.ts runCarFix). Git alone finds what a resolution adds beyond taking one side
// (resolutionExtras); only a resolution with such lines, and every car fix, gets one read-only model call, prompt
// task.review.resolution, on the task's Task Runner, in front of the gate's push check. A finding refuses the change at that step,
// so it is never recorded for a batch.
import type { Db } from "../../db/index.ts";
import type { Git } from "../../github/git.ts";
import type { GateInput, GateProblem, Task } from "../contract.ts";
import type { GateDeps } from "../gate.ts";
import type { ResolutionLine, ResolutionReviewInput } from "../../prompts/tasks.ts";
import { askTaskRunner } from "../push-check.ts";
import { wholeReplyJson } from "../../core/reply-json.ts";
import { InfraError } from "../../effects/infra.ts";
import { loadItems, refKey } from "../../data/mirror/index.ts";

export const RESOLUTION_REVIEW_ID = "task.review.resolution";
/** The most files whose lines are compared, per kind of extra. */
const MAX_FILES = 200;
/** The most lines each list of extras holds. */
const MAX_LINES = 200;
const TEXT_CHARS = 300;
const DETAIL_CHARS = 1000;
/** The most of the combined diff the review is shown. */
export const RESOLUTION_DIFF_CAP = 60_000;
/** The most of the onto side's diff, and of the PR's own diff, the review is shown. */
export const SIDE_DIFF_CAP = 30_000;

export type ResolutionExtras = ResolutionReviewInput["extras"];
type GitRun = Pick<Git, "git">;

export const hasExtras = (e: ResolutionExtras): boolean => e.novel.length + e.dropped.length + e.restored.length > 0;

/** Lines too short or with no letter or digit (a brace, a blank) say nothing about what a resolution does. */
const counts = (text: string): boolean => text.length >= 4 && /[\p{L}\p{N}]/u.test(text);

const cut = (text: string, cap: number): string => text.length > cap ? `${text.slice(0, cap)}\n[cut at ${cap.toLocaleString("en-US")} characters]` : text;

const DIFF_FLAGS = ["--no-ext-diff", "--no-textconv", "--no-renames"];

/** A file's path in a diff header line (`--- a/x`, `+++ b/x`, possibly quoted); null for /dev/null. */
function headerPath(rest: string): string | null {
  let p = rest.trim();
  if (p === "/dev/null") return null;
  if (p.startsWith('"')) {
    try { p = JSON.parse(p) as string; } catch { return null; }
  }
  return p.replace(/^[ab]\//, "");
}

type DiffLine = { prefix: string; text: string; line?: number };

/**
 * The changed lines of a diff per file, `parents` prefix columns wide (2 for a combined diff of a merge, 1 for a plain diff),
 * each with its line in the result when the result has it.
 */
function changedLines(diff: string, parents: number): Map<string, DiffLine[]> {
  const out = new Map<string, DiffLine[]>();
  let lines: DiffLine[] | null = null, from: string | null = null, to: string | null = null, inHunk = false, at = 0;
  const begin = () => {
    const path = to ?? from;
    if (path === null) return;
    lines = out.get(path) ?? [];
    out.set(path, lines);
  };
  for (const raw of diff.split("\n")) {
    if (raw.startsWith("diff ")) {
      lines = null; from = null; to = null; inHunk = false;
      const cc = /^diff --(?:cc|combined) (.+)$/.exec(raw);
      if (cc) from = headerPath(cc[1]!);
      continue;
    }
    if (!inHunk) {
      if (raw.startsWith("--- ")) { from = headerPath(raw.slice(4)) ?? from; continue; }
      if (raw.startsWith("+++ ")) { to = headerPath(raw.slice(4)); continue; }
    }
    const h = /^@+ (?:-\d+(?:,\d+)? )+\+(\d+)(?:,\d+)? @+/.exec(raw);
    if (h) {
      if (!inHunk) begin();
      inHunk = true;
      at = Number(h[1]);
      continue;
    }
    if (!inHunk || !lines || raw.startsWith("\\")) continue;
    const prefix = raw.slice(0, parents);
    if (prefix.length < parents || !/^[ +-]+$/.test(prefix)) continue;
    const kept = !prefix.includes("-");
    if (prefix.trim()) (lines as DiffLine[]).push({ prefix, text: raw.slice(parents).trim(), ...(kept && { line: at }) });
    if (kept) at++;
  }
  return out;
}

/** The trimmed lines of a file at a commit, cached by commit and path; a file the commit lacks has none. */
function fileLines(git: GitRun): (rev: string, path: string) => Promise<string[]> {
  const cache = new Map<string, Promise<string[]>>();
  return (rev, path) => {
    const key = `${rev}:${path}`;
    let got = cache.get(key);
    if (!got) {
      got = git.git(["cat-file", "blob", key]).then((r) => r.code === 0 ? r.stdout.split("\n").map((l) => l.trim()) : []);
      cache.set(key, got);
    }
    return got;
  };
}

const line = (path: string, text: string, at?: number): ResolutionLine => ({ path, ...(at !== undefined && { line: at }), text: text.slice(0, TEXT_CHARS) });
const push = (list: ResolutionLine[], l: ResolutionLine): void => { if (list.length < MAX_LINES) list.push(l); };

/** The paths of the files that differ between two commits. */
async function changedPaths(git: GitRun, from: string, to: string): Promise<string[]> {
  const r = await git.git(["diff-tree", "-r", "-z", "--name-only", "--no-renames", from, to]);
  return r.code === 0 ? r.stdout.split("\0").filter(Boolean) : [];
}

/**
 * What merge commit `merge` of `head` and `onto` (merge base `base`) has beyond taking one side, each line once with its file:
 * - novel: lines the combined diff adds against both parents whose text neither parent's file has;
 * - dropped: lines both parents had that the combined diff removes and whose text the result's file lacks;
 * - restored: in files both sides changed since the base, result lines the base had and one side deleted (its file lacks the
 *   text). A resolution that takes one side's whole hunk shows no combined diff, yet can keep a test the other side removed.
 * Lines under 4 characters or with no letter or digit are left out; at most MAX_FILES files are read for each list, and each
 * list holds at most MAX_LINES lines.
 */
export async function resolutionExtras(git: GitRun, merge: string, head: string, onto: string, base: string): Promise<ResolutionExtras> {
  const read = fileLines(git);
  const novel: ResolutionLine[] = [], dropped: ResolutionLine[] = [], restored: ResolutionLine[] = [];
  const cc = await git.git(["diff-tree", "--cc", "-U0", "-r", "--no-commit-id", ...DIFF_FLAGS, merge]);
  if (cc.code !== 0) throw new Error(`git diff-tree --cc ${merge} failed: ${cc.stderr.trim().slice(0, 300)}`);
  for (const [path, lines] of [...changedLines(cc.stdout, 2)].slice(0, MAX_FILES)) {
    for (const l of lines) {
      if (!counts(l.text)) continue;
      if (l.prefix === "++") {
        const [a, b] = await Promise.all([read(head, path), read(onto, path)]);
        if (!a.includes(l.text) && !b.includes(l.text)) push(novel, line(path, l.text, l.line));
      } else if (l.prefix === "--" && !(await read(merge, path)).includes(l.text)) push(dropped, line(path, l.text));
    }
  }
  const ours = new Set(await changedPaths(git, base, head));
  const both = (await changedPaths(git, base, onto)).filter((p) => ours.has(p)).slice(0, MAX_FILES);
  for (const path of both) {
    const [result, was, a, b] = await Promise.all([read(merge, path), read(base, path), read(head, path), read(onto, path)]);
    const inBase = new Set(was), inHead = new Set(a), inOnto = new Set(b);
    result.forEach((text, i) => {
      if (counts(text) && inBase.has(text) && (!inHead.has(text) || !inOnto.has(text))) push(restored, line(path, text, i + 1));
    });
  }
  return { novel, dropped, restored };
}

/** A car fix's lines: every line commit `fix` adds to the car tip `tip` is novel, every line it removes is dropped. */
export async function carFixExtras(git: GitRun, tip: string, fix: string): Promise<ResolutionExtras> {
  const novel: ResolutionLine[] = [], dropped: ResolutionLine[] = [];
  const d = await git.git(["diff-tree", "-p", "-U0", "-r", ...DIFF_FLAGS, tip, fix]);
  if (d.code !== 0) throw new Error(`git diff-tree ${tip} ${fix} failed: ${d.stderr.trim().slice(0, 300)}`);
  for (const [path, lines] of [...changedLines(d.stdout, 1)].slice(0, MAX_FILES)) {
    for (const l of lines) {
      if (!counts(l.text)) continue;
      if (l.prefix === "+") push(novel, line(path, l.text, l.line));
      else push(dropped, line(path, l.text));
    }
  }
  return { novel, dropped, restored: [] };
}

/** What the review needs beyond the extras: what is merged, and the PR's own diff before the merge (`own`). */
export type ReviewSubject =
  /** A conflict resolution: merge commit `merge` of the PR's head and `ontoHead`, whose merge base is `base`. */
  | { kind: "resolution"; merge: string; base: string; ontoHead: string }
  /** A car's CI fix: commit `fix` on the car tip `tip`. */
  | { kind: "car-fix"; fix: string; tip: string };

/**
 * The review's input: the combined diff of the merge with 12 lines of context (a car fix's plain diff against its car), the extras,
 * the onto side's diff since the merge base in the files with extras, and the PR's own diff, each cut at its cap.
 */
export async function resolutionReviewInput(git: GitRun, task: Task, o: { title: string; onto: string; own: string; extras: ResolutionExtras; subject: ReviewSubject }): Promise<ResolutionReviewInput> {
  const s = o.subject;
  const diff = s.kind === "resolution"
    ? await git.git(["diff-tree", "--cc", "-U12", "-r", "--no-commit-id", ...DIFF_FLAGS, s.merge])
    : await git.git(["diff-tree", "-p", "-U12", "-r", ...DIFF_FLAGS, s.tip, s.fix]);
  let ontoDiff = "";
  const paths = [...new Set([...o.extras.novel, ...o.extras.dropped, ...o.extras.restored].map((l) => l.path))];
  if (s.kind === "resolution" && paths.length) {
    const r = await git.git(["diff-tree", "-p", "-r", ...DIFF_FLAGS, s.base, s.ontoHead, "--", ...paths]);
    if (r.code === 0) ontoDiff = r.stdout;
  }
  return {
    ref: `${task.item.repo}#${task.item.number}`, kind: s.kind, title: o.title, onto: o.onto,
    diff: cut(diff.code === 0 ? diff.stdout : "", RESOLUTION_DIFF_CAP), extras: o.extras,
    ontoDiff: cut(ontoDiff, SIDE_DIFF_CAP), own: cut(o.own, SIDE_DIFF_CAP),
  };
}

/** The item's title, as the review shows it. */
export async function itemTitle(db: Db, task: Task): Promise<string> {
  return (await loadItems(db, [task.item], "text")).get(refKey(task.item.repo, task.item.number))?.title ?? "";
}

/**
 * The findings a review's reply names: [] for a pass, null when the reply is no answer (not one object, a pass that is not a
 * boolean, or a refusal with no finding that has a path, a positive whole line and a detail).
 */
export function readResolutionReview(text: string): GateProblem[] | null {
  const v = wholeReplyJson(text) as { pass?: unknown; findings?: unknown } | null;
  if (!v || typeof v !== "object" || Array.isArray(v) || typeof v.pass !== "boolean") return null;
  if (v.pass) return [];
  const found = (Array.isArray(v.findings) ? v.findings : []).flatMap((x): GateProblem[] => {
    const o = x as Record<string, unknown> | null;
    if (!o || typeof o !== "object") return [];
    const path = typeof o.path === "string" ? o.path.trim() : "";
    const detail = typeof o.detail === "string" ? o.detail.replace(/\s+/g, " ").trim().slice(0, DETAIL_CHARS) : "";
    if (!path || !detail || typeof o.line !== "number" || !Number.isInteger(o.line) || o.line <= 0) return [];
    return [{ step: "push-check", code: "blocking", path, line: o.line, detail: `Resolution review: ${detail}` }];
  });
  return found.length ? found : null;
}

/** Reviews a resolution on the Task Runner of the task's open run, as the push check runs (askTaskRunner); no verdict is the call's failure. */
export async function resolutionReview(db: Db, task: Task, input: ResolutionReviewInput): Promise<GateProblem[]> {
  const { id, text } = await askTaskRunner(db, task, RESOLUTION_REVIEW_ID, [input], "resolution review");
  const found = readResolutionReview(text);
  if (found === null) throw new InfraError("call", `resolution review call ${id} replied with no verdict`);
  return found;
}

export type ResolutionReviewer = (db: Db, task: Task, input: ResolutionReviewInput) => Promise<GateProblem[]>;

/**
 * The gate's push-check seam with a review in front of `check`: `review` gives the review's findings, or null when the change needs
 * none; a finding refuses the change at the step, and the push check runs only after a pass.
 */
export function reviewedFirst(review: (db: Db, input: GateInput) => Promise<GateProblem[] | null>, check: GateDeps["pushCheck"]): GateDeps["pushCheck"] {
  return async (input, db) => {
    const found = await review(db, input);
    return found?.length ? found : await check(input, db);
  };
}
