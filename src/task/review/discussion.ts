// The discussion of an item as a session's prompt shows it: comments, formal reviews with their state and, on a pull request,
// the unresolved review threads with path, line and latest replies, read live from GitHub in one query (a read, never a write).
// It holds the latest 100 of each; nothing tells the model of older ones.
// Our own posts, apps and bots and one-line bot commands are left out. A maintainer is a person with checked write access to the
// repo, and only their own words are marked as a maintainer's. Maintainers' words are kept first within the budget, so neither a
// noisy bot nor a long thread can push out a maintainer's instruction within what was read. All text here is written by others and is untrusted.
import { isBotCommand, isBotLogin } from "../../github/bots.ts";
import { cleanBody } from "../../github/counted.ts";
import { oneLine, quoted } from "../../itemtools/server/quote.ts";
import type { DiscussionEntry, OutsideFinding } from "../contract.ts";
import type { OutsideAccess } from "./outside-access.ts";

/** Characters kept of an entry by anyone but a maintainer, and of a thread's reply. */
export const ENTRY_CHARS = 2000;
/** A maintainer's entry is kept whole up to this many characters; a longer one keeps its start and its end. */
export const MAINT_ENTRY_CHARS = 12_000;
/** The budget of maintainers' entries, taken first, and of everyone else's. */
export const MAINT_TOTAL = 30_000;
export const OTHERS_TOTAL = 30_000;
/** The fewest characters a shortened maintainer entry keeps: less tells the model nothing. */
const MIN_SHORTENED = 600;
/** The mark between the start and the end of an entry too long to show whole. */
export const MIDDLE_CUT = "[middle left out for length]";

export const DISCUSSION_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      author { login }
      headRefOid
      comments(last: 100) { nodes { author { login __typename } createdAt body } }
      reviews(last: 100) { nodes { id url author { login __typename } createdAt submittedAt body state } }
      reviewThreads(last: 100) { nodes { id isResolved resolvedBy { login } isOutdated path line originalLine
        head: comments(first: 1) { nodes { id url author { login __typename } createdAt publishedAt body } }
        tail: comments(last: 3) { nodes { id author { login __typename } createdAt publishedAt body } } } }
    }
  }
}`;

/** An issue's discussion; its answer reads as a pull request's without reviews and threads. */
export const ISSUE_DISCUSSION_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) { comments(last: 100) { nodes { author { login __typename } createdAt body } } }
  }
}`;

/**
 * The part of DISCUSSION_QUERY outside findings come from (outsideFindings), with the PR's head: the merge's live read of them
 * (src/task/outside.ts readOutside).
 */
export const OUTSIDE_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      headRefOid
      reviews(last: 100) { nodes { id url author { login __typename } createdAt submittedAt body state } }
      reviewThreads(last: 100) { nodes { id isResolved resolvedBy { login } isOutdated path line originalLine
        head: comments(first: 1) { nodes { id url author { login __typename } createdAt publishedAt body } }
        tail: comments(last: 3) { nodes { id author { login __typename } createdAt publishedAt body } } } }
    }
  }
}`;

export type Author = { login?: string; __typename?: string } | null;
type Node = { id?: string; url?: string; author?: Author; createdAt?: string; submittedAt?: string | null; publishedAt?: string | null; body?: string; state?: string };
type ThreadNode = { id?: string; isResolved?: boolean; resolvedBy?: { login?: string } | null; isOutdated?: boolean; path?: string; line?: number | null; originalLine?: number | null; head?: { nodes?: Node[] }; tail?: { nodes?: Node[] } };
/** The pull request as DISCUSSION_QUERY returns it, or the issue as ISSUE_DISCUSSION_QUERY does. */
export type LivePr = { author?: Author; headRefOid?: string; comments?: { nodes?: Node[] }; reviews?: { nodes?: Node[] }; reviewThreads?: { nodes?: ThreadNode[] } };

/** Who wrote what: our own logins, the item's author, and the people with checked write access to the repo, in lower case (writersOf, src/task/review/outside-access.ts). */
export type Writers = { own: (login: string | null) => boolean; itemAuthor: string | null; writers: ReadonlySet<string> };

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)} [cut]` : s);
/** Whole up to `n` characters; a longer text keeps its start and its end, where a request and its conclusion usually are. */
export const clipEnds = (s: string, n: number): string => {
  if (s.length <= n) return s;
  const half = Math.max(0, Math.floor((n - MIDDLE_CUT.length - 2) / 2));
  return `${s.slice(0, half)} ${MIDDLE_CUT} ${s.slice(s.length - half)}`;
};

/** Whether an entry by `login` is left out: ours, a bot's, or a one-line command to a bot. */
function leftOut(w: Writers, login: string | null, typename: string | undefined, body: string): boolean {
  return !login || w.own(login) || typename === "Bot" || isBotLogin(login) || isBotCommand(body);
}

const maintainerOf = (w: Writers, login: string): boolean => login !== w.itemAuthor && w.writers.has(login.toLowerCase());

/** Whether a thread's resolution counts: only AutoCraft's and a writer's does, since GitHub lets a pull request's author resolve threads too. */
function resolved(w: Writers, t: ThreadNode): boolean {
  const by = t.isResolved ? t.resolvedBy?.login : undefined;
  return !!by && (w.own(by) || w.writers.has(by.toLowerCase()));
}

/** The person who resolved a thread, whose write access decides whether that counts; none for a bot. */
function resolverOf(t: ThreadNode): string[] {
  const by = t.isResolved ? t.resolvedBy?.login : undefined;
  return by && !isBotLogin(by) ? [by] : [];
}

/** The people whose write access liveEntries needs (Writers.writers): everyone who wrote in the discussion or resolved a thread. */
export function discussionPeople(pr: LivePr, own: (login: string | null) => boolean): string[] {
  const threads = pr.reviewThreads?.nodes ?? [];
  const authors = [...(pr.comments?.nodes ?? []), ...(pr.reviews?.nodes ?? []), ...threads.flatMap((t) => [...(t.head?.nodes ?? []), ...(t.tail?.nodes ?? [])])]
    .flatMap((n) => (n.author?.login && n.author.__typename !== "Bot" && !isBotLogin(n.author.login) ? [n.author.login] : []));
  return [...authors, ...threads.flatMap(resolverOf)].filter((l) => !own(l));
}

function entryOf(w: Writers, kind: "comment" | "review", login: string, at: string | null | undefined, raw: string | null | undefined, state?: string | null): DiscussionEntry | null {
  const body = cleanBody(raw);
  if (!body) return null;
  const maintainer = maintainerOf(w, login);
  return {
    author: login, at: at ?? "", body: maintainer ? clipEnds(body, MAINT_ENTRY_CHARS) : clip(body, ENTRY_CHARS),
    ...(kind === "review" && { kind, ...(state && { state }) }), ...(maintainer && { maintainer }),
  };
}

/** The entries of an item read with DISCUSSION_QUERY or ISSUE_DISCUSSION_QUERY: comments, review bodies and the threads nobody whose resolution counts has resolved. */
export function liveEntries(pr: LivePr, w: Writers): DiscussionEntry[] {
  const out: DiscussionEntry[] = [];
  const push = (e: DiscussionEntry | null): void => { if (e) out.push(e); };
  for (const n of pr.comments?.nodes ?? []) {
    const login = n.author?.login ?? null;
    if (!leftOut(w, login, n.author?.__typename, n.body ?? "")) push(entryOf(w, "comment", login!, n.createdAt, n.body));
  }
  for (const n of pr.reviews?.nodes ?? []) {
    const login = n.author?.login ?? null;
    if (!leftOut(w, login, n.author?.__typename, n.body ?? "")) push(entryOf(w, "review", login!, n.createdAt, n.body, n.state));
  }
  for (const t of pr.reviewThreads?.nodes ?? []) {
    const first = t.head?.nodes?.[0];
    // A thread on one of AutoCraft's own inline review comments is the discussion of its replies: the first reply kept heads it.
    const c = first && first.author?.login && w.own(first.author.login)
      ? (t.tail?.nodes ?? []).find((r) => r.id !== first.id && !leftOut(w, r.author?.login ?? null, r.author?.__typename, r.body ?? ""))
      : first;
    const login = c?.author?.login ?? null;
    if (!c || resolved(w, t) || leftOut(w, login, c.author?.__typename, c.body ?? "")) continue;
    const head = entryOf(w, "comment", login!, c.createdAt, c.body);
    if (!head) continue;
    const tail = (t.tail?.nodes ?? []).filter((r) => r.id !== c.id && !leftOut(w, r.author?.login ?? null, r.author?.__typename, r.body ?? ""))
      .map((r) => ({ author: r.author!.login!, body: clip(cleanBody(r.body), ENTRY_CHARS / 2), ...(maintainerOf(w, r.author!.login!) && { maintainer: true }) }))
      .filter((r) => r.body);
    out.push({
      ...head, kind: "thread", path: t.path ?? "", line: t.line ?? t.originalLine ?? null, ...(t.isOutdated && { outdated: true }),
      ...(tail.length && { replies: tail }),
    });
  }
  return out;
}

/** The most outside findings a fix-up lists at once, and the characters of all their texts; the rest wait for the next fix-up. */
export const OUTSIDE_MAX = 30;
export const OUTSIDE_TOTAL = OTHERS_TOTAL;

/**
 * The outside findings of a pull request read with DISCUSSION_QUERY or OUTSIDE_QUERY (src/task/outside.ts) that are not settled,
 * oldest first, cut to OUTSIDE_MAX and OUTSIDE_TOTAL. `settled(id, at)`: the finding was given an outcome since its newest comment
 * (or is being made), so it is not listed again.
 */
export function outsideFindings(pr: LivePr, own: (login: string | null) => boolean, access: OutsideAccess, settled: (id: string, at: string) => boolean): OutsideFinding[] {
  const out: OutsideFinding[] = [];
  let used = 0;
  for (const f of openFindings(pr, own, access).filter((x) => !settled(x.id, x.at)).sort((a, b) => a.at.localeCompare(b.at))) {
    if (out.length >= OUTSIDE_MAX || used + f.text.length > OUTSIDE_TOTAL) break;
    used += f.text.length;
    out.push(f);
  }
  return out;
}

/**
 * Every open outside finding of a pull request: every unresolved review thread whose code is current and every submitted review
 * body with text that was neither dismissed nor an approval, by an author who may raise one (`access`, src/task/review/outside-access.ts).
 * A person's thread stays open until AutoCraft or someone with confirmed write access resolves it: GitHub lets the pull request's author resolve threads too.
 * A thread AutoCraft's own comment opened is its own finding's discussion, not an outside one. `at`: its newest comment that counts;
 * `posted`: when that comment became visible, which for one written in a draft review is the review's submission, after `at`;
 * a reply by anyone else is left out of the text and moves nothing. Each text cut to ENTRY_CHARS (a reply to half that) and set in from the replies' headers (quoted). All text
 * here is untrusted.
 */
export function openFindings(pr: LivePr, own: (login: string | null) => boolean, access: OutsideAccess): OutsideFinding[] {
  const found: OutsideFinding[] = [];
  for (const { node: r, text } of openReviews(pr, own)) {
    const by = access(r.author);
    if (by) found.push({ id: r.id!, kind: "review", ...by, url: r.url ?? null, at: r.createdAt!, posted: r.submittedAt ?? r.createdAt!, text: quoted(clip(text, ENTRY_CHARS)) });
  }
  for (const { node: t, first, text: said, replies: all } of openThreads(pr, own)) {
    const by = access(first.author);
    if (!by || resolverOf(t).some((login) => access({ login }))) continue;
    const replies = all.flatMap((r) => { const from = access(r.author); return from ? [{ ...r, from: from.login }] : []; });
    const at = [first.createdAt!, ...replies.map((r) => r.createdAt ?? "")].sort().at(-1)!;
    const posted = [first, ...replies].map((r) => r.publishedAt ?? r.createdAt ?? "").sort().at(-1)!;
    const text = [quoted(clip(said, ENTRY_CHARS)), ...replies.map((r) => `reply by ${r.from}:\n${quoted(clip(cleanBody(r.body), ENTRY_CHARS / 2))}`)].join("\n");
    const line = t.line ?? t.originalLine ?? null;
    found.push({ id: t.id!, kind: "thread", ...by, url: first.url ?? null, at, posted, ...(t.path && { file: t.path }), ...(t.path && line && { line }), text });
  }
  return found;
}

/** The people and apps whose access openFindings asks for: the authors of every open review and thread and of the threads' replies, and who resolved a thread. */
export const outsideAuthors = (pr: LivePr, own: (login: string | null) => boolean): Author[] => [
  ...openReviews(pr, own).map((r) => r.node.author ?? null),
  ...openThreads(pr, own).flatMap((t) => [t.first.author ?? null, ...t.replies.map((r) => r.author ?? null), ...resolverOf(t.node).map((login) => ({ login }))]),
];

/** The submitted reviews with text that still stand, by anyone but AutoCraft. */
function openReviews(pr: LivePr, own: (login: string | null) => boolean): { node: Node; text: string }[] {
  const out: { node: Node; text: string }[] = [];
  const by = (n: Node): string | null => n.author?.login ?? null;
  // A reviewer's earlier review no longer stands once their latest one is an approval.
  const latest = new Map<string, { at: string; state: string | undefined }>();
  for (const r of pr.reviews?.nodes ?? []) {
    const login = by(r);
    if (!login || !r.createdAt || r.state === "PENDING") continue;
    const seen = latest.get(login);
    if (!seen || r.createdAt >= seen.at) latest.set(login, { at: r.createdAt, state: r.state });
  }
  for (const r of pr.reviews?.nodes ?? []) {
    const login = by(r), body = cleanBody(r.body);
    if (!r.id || !login || own(login) || !body || isBotCommand(body) || !r.createdAt || r.state === "DISMISSED" || r.state === "PENDING" || r.state === "APPROVED") continue;
    const last = latest.get(login);
    if (last && last.state === "APPROVED" && last.at > r.createdAt) continue;
    out.push({ node: r, text: body });
  }
  return out;
}

/**
 * The review threads on current code that someone but AutoCraft opened, with the replies by anyone but AutoCraft. A resolved one is
 * among them only when a person opened it and AutoCraft did not resolve it: openFindings decides by the resolver's access.
 */
function openThreads(pr: LivePr, own: (login: string | null) => boolean): { node: ThreadNode; first: Node; text: string; replies: Node[] }[] {
  const out: { node: ThreadNode; first: Node; text: string; replies: Node[] }[] = [];
  for (const t of pr.reviewThreads?.nodes ?? []) {
    const first = t.head?.nodes?.[0];
    const login = first?.author?.login, body = cleanBody(first?.body);
    if (t.isResolved && (first?.author?.__typename === "Bot" || own(t.resolvedBy?.login ?? null))) continue;
    if (!t.id || t.isOutdated || !first || !login || own(login) || !body || !first.createdAt) continue;
    out.push({ node: t, first, text: body, replies: (t.tail?.nodes ?? []).filter((r) => r.id !== first.id && !own(r.author?.login ?? null) && cleanBody(r.body)) });
  }
  return out;
}

const size = (e: DiscussionEntry): number => e.body.length + (e.path?.length ?? 0) + (e.replies?.reduce((t, r) => t + r.body.length + r.author.length, 0) ?? 0) + 40;
const RANK = { thread: 0, review: 1, comment: 2, note: 3 } as const;

/**
 * The entries kept within the budget, oldest first: maintainers' entries (and threads they wrote in) first, newest first within
 * MAINT_TOTAL, one that no longer fits keeping its start and end in the room left; then everyone else's, threads before reviews
 * before comments, newest first within OTHERS_TOTAL. What was left out is named in a closing note, so the model knows the
 * discussion is not whole. `pinned`: of an issue the item tools do not show (src/task/pinned-issue.ts).
 */
export function fitDiscussion(entries: readonly DiscussionEntry[], o: { maintTotal?: number; othersTotal?: number; pinned?: true } = {}): DiscussionEntry[] {
  const order = entries.map((e, i) => ({ e, i })).sort((a, b) => RANK[a.e.kind ?? "comment"] - RANK[b.e.kind ?? "comment"] || b.e.at.localeCompare(a.e.at) || b.i - a.i);
  const kept = new Map<number, DiscussionEntry>();
  let cutMaint = 0;
  const fill = (part: typeof order, budget: number, shorten: boolean): void => {
    let used = 0;
    for (const { e, i } of part) {
      const n = size(e);
      if (used + n <= budget) { used += n; kept.set(i, e); continue; }
      const room = budget - used - (n - e.body.length);
      if (shorten && room >= MIN_SHORTENED) {
        const s = { ...e, body: clipEnds(e.body, room) };
        used += size(s);
        kept.set(i, s);
      } else if (shorten) cutMaint++;
    }
  };
  // A maintainer's reply in someone else's thread ranks the thread as their own entry would. An outdated thread's code has changed
  // since; it does not outrank anyone's current words.
  const first = (e: DiscussionEntry): boolean => (e.maintainer === true || e.replies?.some((r) => r.maintainer) === true) && !e.outdated;
  fill(order.filter((x) => first(x.e)), o.maintTotal ?? MAINT_TOTAL, true);
  fill(order.filter((x) => !first(x.e)), o.othersTotal ?? OTHERS_TOTAL, false);
  const out = entries.flatMap((_e, i) => (kept.has(i) ? [kept.get(i)!] : [])).sort((a, b) => a.at.localeCompare(b.at));
  const dropped = entries.length - out.length;
  if (dropped) {
    out.push({
      kind: "note", author: "", at: "",
      body: `${dropped} more ${dropped === 1 ? "entry was" : "entries were"} left out for length${cutMaint ? `, ${cutMaint} of them with a maintainer's words` : ""}${o.pinned ? "" : "; read the item with the item tools for the rest"}.`,
    });
  }
  return out;
}

/** One entry as a prompt shows it: a header naming its kind, author, time and place, then its text and a thread's replies, each text set in from every header (quoted). */
export function entryText(e: DiscussionEntry): string {
  if (e.kind === "note") return `--- note: ${e.body}`;
  const by = (x: { author: string; maintainer?: boolean }): string => `${x.author}${x.maintainer ? " (maintainer)" : ""}`;
  const who = by(e);
  const at = e.at ? ` at ${e.at.slice(0, 16)}` : "";
  const head = e.kind === "review" ? `--- review by ${who}${at}${e.state ? `: ${e.state}` : ""}`
    : e.kind === "thread" ? `--- review thread by ${who}${at} on ${oneLine(e.path ?? "")}${e.line ? `:${e.line}` : ""}${e.outdated ? " (outdated: the code changed since)" : ""}`
      : `--- comment by ${who}${at}`;
  const replies = (e.replies ?? []).map((r) => `  reply by ${by(r)}:\n${quoted(r.body)}`);
  return [head, quoted(e.body), ...replies].join("\n");
}
