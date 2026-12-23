// Cleaning of model-written text that AutoCraft posts on GitHub in its own voice. Removal runs until the text stops
// changing (removing one piece can join its neighbours into a new tag, mention or link), and whatever Markdown link
// syntax is left outside code is escaped, so no bracket, entity or `<` of the text can form a link GitHub renders.
// No Node imports: the Prompts page lists the templates that use it.

/** The columns of a line's leading spaces and tabs (a tab moves to the next multiple of 4), and the characters they take. */
function indentOf(line: string): { cols: number; chars: number } {
  let cols = 0, i = 0;
  for (; line[i] === " " || line[i] === "\t"; i++) cols += line[i] === " " ? 1 : 4 - (cols % 4);
  return { cols, chars: i };
}

const LIST_MARKER = /^(?:[-+*]|\d{1,9}[.)])(?=[ \t])/;

/**
 * Where the fence run of a line starts when GitHub may read the line as a code fence: after any indentation, block quote
 * markers and list markers, three or more backticks (with no backtick after them) or tildes. -1 for any other line.
 */
function fenceAt(line: string): number {
  let i = 0;
  for (;;) {
    while (line[i] === " " || line[i] === "\t") i++;
    if (line[i] === ">") { i++; continue; }
    const m = LIST_MARKER.exec(line.slice(i, i + 11));
    if (!m) break;
    i += m[0].length;
  }
  const run = /^(?:`{3,}|~{3,})/.exec(line.slice(i))?.[0];
  return run && !(run[0] === "`" && line.includes("`", i + run.length)) ? i : -1;
}

type Line = { at: number; text: string };

/**
 * The line that closes the fence `run` opened at line `i`, indented `k` spaces, when GitHub reads it the same way whatever the
 * fence sits in; -1 when it might not. A fence indented 0 or 1 space is at the top level (a list item's content starts at
 * column 2 or later; a block quote needs its marker), so it closes at the next fence line of its character, as long, indented
 * at most 3. One indented 2 or 3 may sit in a list item whose content starts at any column up to `k`: it is trusted only when
 * every line up to its close stays in such an item (indented at least `k`) and no line in between is a fence line that closes
 * it in some of them (indented 4 to `k` + 3).
 */
function closeOf(lines: Line[], i: number, k: number, run: string): number {
  const floor = k <= 1 ? 0 : k;
  const shape = new RegExp(`^\\${run[0]}{${run.length},}[ \\t]*$`);
  for (let j = i + 1; j < lines.length; j++) {
    const text = lines[j]!.text;
    if (/^[ \t]*$/.test(text)) continue;
    const { cols, chars } = indentOf(text);
    if (cols < floor) return -1;
    if (shape.test(text.slice(chars))) {
      if (cols <= 3) return j;
      if (cols <= floor + 3) return -1;
    }
  }
  return -1;
}

/** A table's delimiter row (GitHub splits a table row into cells at each unescaped `|`, inside code spans too). */
const TABLE_RULE = /^(?=[^\n]*\|)(?=[^\n]*-)[-|: \t>*+.)0-9]+$/m;

/**
 * The code GitHub renders in `s`, and the backtick and tilde runs whose reading is not certain. Code is a fenced block that
 * closeOf trusts, and a code span: a backtick run and the next run of the same length within its line (and within its table
 * cell when the text has a table). A fence line closeOf does not trust and a backtick run without a partner in its line are
 * `loose`: escaping them (unambiguous) leaves GitHub no fence or span but those, so code here is code there.
 */
function scan(s: string): { code: [number, number][]; loose: Map<number, number> } {
  const lines: Line[] = [];
  for (let at = 0; ;) {
    const nl = s.indexOf("\n", at);
    lines.push({ at, text: s.slice(at, nl < 0 ? s.length : nl) });
    if (nl < 0) break;
    at = nl + 1;
  }
  const code: [number, number][] = [], loose = new Map<number, number>();
  const spans = (from: number, to: number): void => {
    const cells = TABLE_RULE.test(s.slice(from, to));
    const stop = (j: number): boolean => s[j] === "\n" || (cells && s[j] === "|");
    for (let i = from; i < to;) {
      const ch = s[i];
      if (ch === "\\") { i += 2; continue; }
      if (ch !== "`") { i++; continue; }
      let n = 1;
      while (s[i + n] === "`") n++;
      let j = i + n, end = -1;
      while (j < to && end < 0 && !stop(j)) {
        if (cells && s[j] === "\\" && s[j + 1] === "|") j += 2;
        else if (s[j] === "`") {
          let m = 1;
          while (s[j + m] === "`") m++;
          if (m === n) end = j + m;
          j += m;
        } else j++;
      }
      if (end >= 0) { code.push([i, end]); i = end; } else { loose.set(i, n); i += n; }
    }
  };
  let text = 0;
  for (let i = 0; i < lines.length; i++) {
    const { at, text: line } = lines[i]!;
    const f = fenceAt(line);
    if (f < 0) continue;
    const run = /^(?:`+|~+)/.exec(line.slice(f))![0];
    const close = /^ {0,3}$/.test(line.slice(0, f)) ? closeOf(lines, i, f, run) : -1;
    if (close < 0) { loose.set(at + f, run.length); continue; }
    spans(text, at);
    const last = lines[close]!;
    code.push([at, last.at + last.text.length]);
    text = last.at + last.text.length;
    i = close;
  }
  spans(text, s.length);
  return { code, loose };
}

/**
 * Splits `s` into text and code as GitHub renders it: code parts (fenced blocks and code spans, see scan) are at odd indices.
 * Exact for a text `unambiguous` returns; for any other text it is a best reading.
 */
export function codeParts(s: string): string[] {
  const parts: string[] = [];
  let from = 0;
  for (const [a, b] of scan(s).code) { parts.push(s.slice(from, a), s.slice(a, b)); from = b; }
  parts.push(s.slice(from));
  return parts;
}

/**
 * `s` with each loose backtick or tilde run (scan) escaped, so GitHub reads no fence or code span the cleaning does not see:
 * a fence after a list or quote marker, a fence that does not close the same way in every list item it may sit in, and a
 * backtick run that could pair with one on another line. Escaping one does not change how the rest reads, so a second call
 * changes nothing.
 */
export function unambiguous(s: string): string {
  const { loose } = scan(s);
  if (!loose.size) return s;
  let out = "", from = 0;
  for (const [at, n] of [...loose].sort((a, b) => a[0] - b[0])) {
    out += s.slice(from, at) + `\\${s[at]}`.repeat(n);
    from = at + n;
  }
  return out + s.slice(from);
}

/** `fix` runs on the text outside code only: code keeps its URLs and references. */
export function outsideCode(s: string, fix: (t: string) => string): string {
  return codeParts(s).map((part, i) => (i % 2 ? part : fix(part))).join("");
}

/** How many removal passes a text gets; every real text settles in two or three. A text that does not settle is dropped. */
const MAX_PASSES = 32;

/** `f` applied until the text stops changing; "" when it has not settled after MAX_PASSES. */
export function settle(s: string, f: (t: string) => string): string {
  let t = s;
  for (let i = 0; i < MAX_PASSES; i++) {
    const n = f(t);
    if (n === t) return t;
    t = n;
  }
  return "";
}

const MENTION = /(^|[^A-Za-z0-9])@(?=[A-Za-z0-9_])/g;
const TAG = /<\/?[A-Za-z][^>]*>/g;

/** No `@login` or `@org/team` (nobody gets pinged), also in code: a mention pings once the text is quoted or edited. A word before the `@` keeps it (stripLinks removes addresses). */
export const dropMentions = (s: string): string => s.replace(MENTION, "$1");

/** No raw HTML tags outside code, and no mentions anywhere, to a fixed point. */
export const dropMarkup = (s: string): string => settle(s, (t) => dropMentions(outsideCode(t, (x) => x.replace(TAG, ""))));

/**
 * What is left of a text's Markdown link syntax, escaped: brackets get one backslash (so neither an inline link, a
 * reference definition nor a shortcut reference forms), `<` becomes `&lt;` (no tag or autolink) and an `&` that starts a
 * character reference becomes `&amp;` (no `&colon;`, `&#58;` or encoded bracket; `&amp;` and `&lt;` stay, so cleaning
 * twice changes nothing). Rendered, the text reads the same.
 */
const escapeLinks = (t: string): string => t
  .replace(/\\*([[\]])/g, "\\$1")
  .replace(/&(?!(?:amp|lt);)(?=#?[A-Za-z0-9]+;)/g, "&amp;")
  .replace(/</g, "&lt;");

/** Escapes only the brackets of what is left of the link syntax: for a surface that renders no HTML and shows entities as typed (Discord). */
const escapeBrackets = (t: string): string => t.replace(/\\*([[\]])/g, "\\$1");

/**
 * How text is cleaned beyond the defaults: `codeMentions` keeps an `@` inside code (code does not ping when it is rendered as
 * code); `entities` false escapes brackets only, for a surface that shows HTML entities as typed.
 */
export type ScrubOptions = { codeMentions?: boolean; entities?: boolean };

/**
 * Model text for a Markdown body that AutoCraft posts. `step` removes the shapes the caller does not want (links,
 * URLs, references) from text outside code; it is applied with tag and mention removal and `unambiguous` until nothing changes, and gets
 * `keep` for a link the caller wants to stay as it is (its text must hold no Markdown). Then the remaining link syntax
 * outside code is escaped.
 */
export function scrubMarkdown(s: string, step: (t: string, keep: (link: string) => string) => string, o: ScrubOptions = {}): string {
  const kept: string[] = [];
  const keep = (link: string): string => `\u0000${kept.push(link) - 1}\u0000`;
  const pass = o.codeMentions
    ? (t: string) => outsideCode(t, (x) => dropMentions(step(x, keep).replace(TAG, "")))
    : (t: string) => dropMentions(outsideCode(t, (x) => step(x, keep).replace(TAG, "")));
  // Each pass ends unambiguous, so where the cleaning sees code is where GitHub renders it.
  const clean = settle(s.replace(/\u0000/g, "").replace(/\r\n?/g, "\n"), (t) => unambiguous(pass(t)));
  return outsideCode(clean, o.entities === false ? escapeBrackets : escapeLinks).replace(/\u0000(\d+)\u0000/g, (_m, k: string) => kept[Number(k)] ?? "");
}
