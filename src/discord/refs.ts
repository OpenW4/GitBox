// Explicit references to tracked GitHub items in a Discord message: item URLs and `repo#123`.
import { writtenRepo } from "../owners.ts";

export type TrackedRepo = { owner: string; name: string };
export type ItemKey = { repo: string; number: number };

const URL_RE = /https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/(?:issues|pull)\/(\d{1,9})(?![0-9])/gi;
// `repo#123` or `owner/repo#123`, not glued to a longer word or path.
const SHORT_RE = /(?<![\w./#-])(?:([A-Za-z0-9._-]+)\/)?([A-Za-z0-9._-]+)#(\d{1,9})(?![\w])/g;

/** A message's own text plus the text of each forwarded message (snapshot), one per line. */
export type TextMessage = { content?: string | null; message_snapshots?: { message?: { content?: string | null } }[] };
export const messageText = (m: TextMessage): string =>
  [m.content ?? "", ...(m.message_snapshots ?? []).map((s) => s.message?.content ?? "")].join("\n").replace(/^\n+|\n+$/g, "");

/**
 * Each referenced item once, in order of first appearance. A ref names its repo by writtenRepo's rules (`owner/name`, or a bare
 * name of the home owner's); a repo that is not in `repos` never matches.
 */
export function parseRefs(text: string, repos: TrackedRepo[]): ItemKey[] {
  const tracked = new Set(repos.map((r) => r.name));
  const out = new Map<string, ItemKey>();
  const add = (owner: string | undefined, name: string, n: string): void => {
    const repo = writtenRepo(owner ?? null, name);
    if (repo === null || !tracked.has(repo)) return;
    const number = Number(n);
    if (number > 0) out.set(`${repo}#${number}`, { repo, number });
  };
  const rest = text.replace(URL_RE, (_m, owner: string, name: string, n: string) => (add(owner, name, n), " "));
  for (const m of rest.matchAll(SHORT_RE)) add(m[1], m[2]!, m[3]!);
  return [...out.values()];
}

/** The text with every item URL and `repo#123` replaced by a space, tracked or not. */
export const withoutRefs = (text: string): string => text.replace(URL_RE, " ").replace(SHORT_RE, " ");
