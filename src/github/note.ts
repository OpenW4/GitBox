// The first line of every text AutoCraft posts to GitHub. src/github/write.ts adds it, so no post can skip it.
// No Node imports: the Prompts page lists templates that show the line.
import { modelLabel } from "../task/review/post-format.ts";
import { codeParts } from "../task/review/public-text.ts";

/**
 * Who stands behind the post.
 * - `model`: a model wrote the text on its own; `kind` names the post ("review", "comment", "issue", "pull request").
 * - `operator`: a model wrote or proposed the text and an operator chose to post it.
 * - `fixed`: template text, no model, posted on the pipeline's own initiative.
 * - `fixed-operator`: template text posted on an operator's choice.
 */
export type Note =
  | { by: "model"; kind: string; model: string | null | undefined }
  | { by: "operator"; model: string | null | undefined }
  | { by: "fixed" }
  | { by: "fixed-operator" };

// A post never says "unknown model": without a recorded model the name is left out.
const named = (model: string | null | undefined): string => (model?.trim() ? ` (${modelLabel(model)})` : "");

export function noteLine(n: Note): string {
  switch (n.by) {
    case "model": return `_AI-generated ${n.kind}${named(n.model)}. Not a maintainer decision._`;
    case "operator": return `_AI-generated reply${named(n.model)}_`;
    case "fixed": return "_Automated message. Not a maintainer decision._";
    case "fixed-operator": return "_Automated reply_";
  }
}

/** The text as posted: the note line, a blank line, then `text`. */
export const withNote = (n: Note, text: string): string => `${noteLine(n)}\n\n${text}`;

/** GitHub's limit on the characters of one comment body. */
export const GITHUB_COMMENT_MAX = 65_536;
/**
 * Room each piece keeps for what posting adds: the note line, the effect's marker, an `@author ` mention and the fence a split
 * inside a code block closes and reopens. Credential scrubbing is not in it: callers scrub the body before they split it
 * (src/runner/scrub.ts), so no credential is cut in two and a piece is not made longer after it is cut.
 */
const POSTED_ROOM = 1_000;

/** A fenced code block an open line started: the line that reopens it in the next piece, and the fence that closes it. */
type Fence = { open: string; mark: string };
const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/** The code block open after `line`, given the one open before it. */
function fenceAfter(line: string, fence: Fence | null): Fence | null {
  const m = FENCE_LINE.exec(line);
  if (!m) return fence;
  const mark = m[1]!, info = m[2]!;
  if (!fence) return mark[0] === "`" && info.includes("`") ? null : { open: line.length <= 100 ? line : mark, mark };
  return mark[0] === fence.mark[0] && mark.length >= fence.mark.length && !info.trim() ? null : fence;
}

/** What is open after a line: a fenced code block, and a folded `<details>` block (the line that opened it) outside code. */
type Open = { fence: Fence | null; details: string | null };

function openAfter(line: string, o: Open): Open {
  const fence = fenceAfter(line, o.fence);
  if (o.fence) return { fence, details: o.details };
  if (!o.details && /^<details[\s>]/.test(line)) return { fence, details: line.length <= 200 ? line : "<details>" };
  if (o.details && /^<\/details>[ \t]*$/.test(line)) return { fence, details: null };
  return { fence, details: o.details };
}

/**
 * `body` as the comments it is posted in, each at most `max` characters, so the note and the marker still fit within GitHub's
 * limit. A body that fits is one piece. Otherwise it is split at line boundaries; a single line longer than a piece is split at
 * its last space before the limit (that space dropped), else at the limit, never inside a surrogate pair. A split inside a fenced
 * code block closes the fence at the end of the piece and reopens it at the start of the next, and a split inside a folded
 * `<details>` block does the same with the block, and a long line is cut outside its code spans where it can (cutLine), so every
 * piece renders on its own. No text is dropped; a piece of blank lines alone is left out.
 */
export function commentPieces(body: string, max = GITHUB_COMMENT_MAX - POSTED_ROOM): string[] {
  if (body.length <= max) return [body];
  const pieces: string[] = [];
  let cur: string[] = [], size = 0, content = false, open: Open = { fence: null, details: null };
  const closing = (o: Open): string => `${o.fence ? `\n${o.fence.mark}` : ""}${o.details ? "\n\n</details>" : ""}`;
  const room = (o: Open): number => max - closing(o).length;
  const used = (extra: number): number => (cur.length ? size + 1 + extra : extra);
  const push = (s: string): void => { size = used(s.length); cur.push(s); };
  // Ends the piece, closing a fence and a folded block left open, and starts the next one, reopening them. A piece of blank lines
  // and opening lines alone is not ended. `last`: no piece follows.
  const end = (last = false): void => {
    if (!content && !last) return;
    if (content) pieces.push(last ? cur.join("\n") : `${cur.join("\n")}${closing(open)}`);
    cur = [];
    size = 0;
    content = false;
    if (!last) for (const l of [...(open.details ? [open.details, ""] : []), ...(open.fence ? [open.fence.open] : [])]) push(l);
  };
  for (const line of body.split("\n")) {
    const next = openAfter(line, open);
    const opens = (!open.fence && !!next.fence) || (!open.details && !!next.details);
    if (cur.length && used(line.length) <= room(next)) {
      push(line);
      content ||= !!line.trim() && !opens;
      open = next;
      continue;
    }
    end();
    let rest = line;
    while (rest.length > room(open) - (cur.length ? size + 1 : 0)) {
      const [head, tail] = cutLine(rest, Math.max(1, room(open) - (cur.length ? size + 1 : 0)), !!open.fence);
      push(head);
      content = true;
      rest = tail;
      end();
    }
    push(rest);
    content ||= !!rest.trim() && !opens;
    open = next;
  }
  end(true);
  return pieces;
}

/**
 * `line` cut so its head takes at most `at` characters: at its last space that fits outside a code span (that space dropped),
 * else at `at`, never inside a surrogate pair or right after a backslash. A cut inside a code span closes the span at the end of
 * the head and reopens it at the start of the tail, so its text stays code in both pieces. `code`: the line is inside a fenced
 * block, which has no spans.
 */
function cutLine(line: string, at: number, code: boolean): [string, string] {
  const spans: [number, number][] = [];
  if (!code) {
    let i = 0;
    for (const [n, part] of codeParts(line).entries()) {
      if (n % 2) spans.push([i, i + part.length]);
      i += part.length;
    }
  }
  const inside = (x: number): [number, number] | undefined => spans.find(([a, b]) => x > a && x < b);
  for (let space = line.lastIndexOf(" ", at); space > 0; space = line.lastIndexOf(" ", space - 1)) {
    if (!inside(space)) return [line.slice(0, space), line.slice(space + 1)];
  }
  const safe = (x: number): number => {
    let c = x;
    while (c > 1 && (line[c - 1] === "\\" || (line.charCodeAt(c - 1) >= 0xd800 && line.charCodeAt(c - 1) <= 0xdbff))) c--;
    return c;
  };
  const cut = safe(at);
  const span = inside(cut);
  if (!span) return [line.slice(0, cut), line.slice(cut)];
  const run = /^`+/.exec(line.slice(span[0]))![0];
  const inner = safe(at - run.length);
  if (inner > span[0] + run.length) return [line.slice(0, inner) + run, run + line.slice(inner)];
  // The span's opening run does not leave room for any of its text: the head ends before the span.
  return span[0] > 0 ? [line.slice(0, span[0]), line.slice(span[0])] : [line.slice(0, cut), line.slice(cut)];
}
