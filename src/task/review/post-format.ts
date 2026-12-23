// The post format of model text on GitHub: model names, and cleaned lines and links (model output is untrusted). The review's
// layout is src/task/kinds/review.ts. No Node imports: the Prompts page lists the templates that use it.

import { dropMarkup, outsideCode, scrubMarkdown, type ScrubOptions } from "./public-text.ts";

export { outsideCode };

/**
 * The display name of a model id. A prompt's alias names the family ("opus" -> "Opus"); a full id names the product and
 * version ("claude-opus-5-5" -> "Claude Opus 5.5", "claude-opus-4-1-20250805" -> "Claude Opus 4.1", "gpt-6.2-astra" ->
 * "Codex Astra 6.2"). Other ids are returned as they are.
 */
export function modelLabel(id: string | null | undefined): string {
  const t = (id ?? "").trim();
  const m = /^(claude-)?(opus|sonnet|haiku)(?:-(\d+)(?:-(\d{1,2}))?)?(?:-\d{8})?(?:\[[^\]]*\])?$/i.exec(t);
  if (m) {
    const name = m[2]!.charAt(0).toUpperCase() + m[2]!.slice(1).toLowerCase();
    const version = m[3] ? ` ${m[3]}${m[4] ? `.${m[4]}` : ""}` : "";
    return `${m[1] ? "Claude " : ""}${name}${version}`;
  }
  const a = /^(?:gpt-(\d+(?:\.\d+)?)-)?astra$/i.exec(t);
  if (a) return `Codex Astra${a[1] ? ` ${a[1]}` : ""}`;
  return t || "unknown model";
}

/**
 * One line of plain text: no mentions (nobody gets pinged), no raw HTML tags outside code. Cut to `max` characters only when a
 * caller gives one (titles and other one-line labels); model paragraphs are posted whole.
 */
export function cleanLine(s: string | null | undefined, max?: number): string {
  const t = dropMarkup((s ?? "").replace(/\s+/g, " ")).trim();
  return max !== undefined && t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

const SAME_OWNER_HOSTS = new Set(["github.com", "www.github.com"]);

/**
 * The link as it is posted when it is one the text may keep: https or http to github.com under `owner`, with no user name or
 * password before the host, written by the URL parser.
 */
function keptLink(url: string, owner: string | undefined): string | null {
  if (!owner) return null;
  try {
    const u = new URL(url);
    const ok = (u.protocol === "https:" || u.protocol === "http:") && !u.username && !u.password && SAME_OWNER_HOSTS.has(u.hostname.toLowerCase())
      && u.pathname.split("/")[1]?.toLowerCase() === owner.toLowerCase();
    return ok && !/[`\\[\]<>]/.test(u.href) ? u.href : null;
  } catch {
    return null;
  }
}

/**
 * `t` without the `@` references GitHub links: a commit in another account's repository or fork ("owner/repo@<sha>",
 * "user@<sha>") reads "commit <sha>", unless that account is `owner`; an address ("a@b.example", with or without "mailto:" or
 * "xmpp:") reads "(address removed)".
 */
export function dropAddresses(t: string, owner?: string): string {
  return t
    .replace(/(?<![\w.\/-])([\w.-]+)(\/[\w.-]+)?@([0-9a-f]{7,40})(?![\w-])/gi, (ref: string, who: string, _repo: string | undefined, sha: string) =>
      (owner && who.toLowerCase() === owner.toLowerCase() ? ref : `commit ${sha}`))
    // GitHub's address autolinks: a name of letters, digits and . + - _, then @ and a dotted domain, with or without mailto: or xmpp:.
    .replace(/(?:mailto:|xmpp:)?[A-Za-z0-9.+_-]+@[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+(?:\/[A-Za-z0-9@.]*)?/gi, "(address removed)");
}

/**
 * Review text without links, except links to github.com under `owner`. A markdown link elsewhere becomes its text; a bare
 * URL elsewhere becomes "(link removed)"; an issue or PR reference ("#12", "GH-12", "owner/repo#12"), which would link or
 * notify another thread, reads "issue 12"; commits of other accounts and addresses go (dropAddresses). Code keeps its text
 * (colours, anchors). What is left of the link syntax is escaped (see scrubMarkdown).
 */
export function stripLinks(s: string, owner?: string, o?: ScrubOptions): string {
  return scrubMarkdown(s, (t, keep) => dropAddresses(t
    .replace(/(^|\n)[ \t>]*\[[^\]]*\]:[^\n]*/g, "$1")
    .replace(/!?\[([^[\]]*)\]\[[^\]]*\]/g, "$1")
    .replace(/!?\[([^[\]]*)\]\(\s*<?([^\s)>]*)>?[^)]*\)/g, (_all, text: string, url: string) => {
      const href = keptLink(url, owner);
      return href ? keep(`[${text.replace(/[`\\[\]<>@&]/g, "")}](${href})`) : text;
    })
    .replace(/(?<![A-Za-z0-9])(?:https?:\/\/|www\.)[^\s<>"')\]]+/gi, (url) => {
      const tail = /[.,;:!?]+$/.exec(url)?.[0] ?? "";
      const href = keptLink(tail ? url.slice(0, -tail.length) : url, owner);
      return href ? `${keep(href)}${tail}` : `(link removed)${tail}`;
    })
    .replace(/(?<![A-Za-z0-9])GH-(\d{1,7})(?![A-Za-z0-9])/gi, "issue $1")
    .replace(/(?<![A-Za-z0-9/&])(?:[\w.-]+\/[\w.-]+)?#(\d{1,7})(?![A-Za-z0-9])/g, "issue $1"), owner), o);
}
