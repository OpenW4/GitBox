// The first line of every text AutoCraft posts to GitHub. src/github/write.ts adds it, so no post can skip it.
// No Node imports: the Prompts page lists templates that show the line.
import { modelLabel } from "../task/review/post-format.ts";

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
/** Room each piece keeps for what posting adds: the note line, the effect's marker and what scrub writes in place of a credential. */
const POSTED_ROOM = 1_000;

/**
 * `body` as the comments it is posted in, each at most `max` characters, so the note and the marker still fit within GitHub's
 * limit. A body that fits is one piece. Otherwise it is split at line boundaries, the pieces joined with "\n" giving back the
 * body; a single line longer than a piece is split at its last space before the limit (that space dropped), else at the limit,
 * never inside a surrogate pair. No text is dropped or cut; only a piece of blank lines alone is left out.
 */
export function commentPieces(body: string, max = GITHUB_COMMENT_MAX - POSTED_ROOM): string[] {
  if (body.length <= max) return [body];
  const pieces: string[] = [];
  const keep = (s: string): void => { if (s.trim()) pieces.push(s); };
  let cur: string[] = [], size = -1;
  for (const line of body.split("\n")) {
    if (cur.length && size + 1 + line.length <= max) {
      cur.push(line);
      size += 1 + line.length;
      continue;
    }
    if (cur.length) keep(cur.join("\n"));
    let rest = line;
    while (rest.length > max) {
      const space = rest.lastIndexOf(" ", max);
      if (space > 0) {
        keep(rest.slice(0, space));
        rest = rest.slice(space + 1);
        continue;
      }
      const high = rest.charCodeAt(max - 1);
      const at = high >= 0xd800 && high <= 0xdbff ? max - 1 : max;
      keep(rest.slice(0, at));
      rest = rest.slice(at);
    }
    cur = [rest];
    size = rest.length;
  }
  if (cur.length) keep(cur.join("\n"));
  return pieces;
}
