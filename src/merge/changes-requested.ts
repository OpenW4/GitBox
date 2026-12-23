// A formal "changes requested" review by someone with write access holds the PR: no fix-up, CI fix or merge while it stands
// (src/item/next.ts), and every landing reads it live first (src/merge/train/land.ts). Conflict merges go on. GitHub's rule: a
// reviewer's CHANGES_REQUESTED stands, across pushes, until that reviewer approves or the review is dismissed. Comments and
// COMMENTED reviews neither block nor clear it, and neither does GitHub's `reviewDecision` alone: with no writer's review that
// names who asked, nobody could clear it from AutoCraft. A reviewer's own later instruction on the item that starts or approves
// work (instructionsOf) overrules their review; another writer's still holds.
//
// One source, one decision. GitHub's `latestOpinionatedReviews(writersOnly: true)` is each writer's current opinion, decided on
// write access (an association is relative to the viewer). The mirror's sync stores it per PR and the landing's live read stores
// it again (review_gates; the fresher read wins); `heldBy` decides on it for the planner and for the landing alike.
import type { Querier } from "../mirror.ts";
import { ghRepo } from "../owners.ts";
import { isRateLimited } from "../github/unsent.ts";
import { markGateFailures, saveGates } from "../data/mirror/index.ts";
import type { Db } from "../db/index.ts";
import { AUTO_RULE, type ItemRow, type StandingReview } from "../item/contract.ts";
import type { Command } from "../commands/contract.ts";
import type { WriteCheck } from "../remote/permission.ts";
import { t } from "../i18n/index.ts";
import { FORMAL_REVIEWS, gateRow, writerReviews, type FormalNode, type WriterReview } from "./writer-reviews.ts";

export { APPROVER_READ_FAILURES, FORMAL_REVIEWS, formalReviews, REVIEW_READ_FAILURES, writerReviews, type WriterReview } from "./writer-reviews.ts";

/** Each person's latest instruction on the item that starts or approves work, by lower-case login. */
export type Instructions = ReadonlyMap<string, string>;

const lower = (s: string): string => s.toLowerCase();
const ms = (iso: string | null | undefined): number => (iso ? Date.parse(iso) : NaN);

/** The command words that start or approve work; `do` only as a change (`ask` is a question). */
function startsWork(c: Command): boolean {
  switch (c.word) {
    case "yes": case "review": case "merge": case "implement": case "plan": case "fix": case "answer": return true;
    case "do": return c.form === "push";
    default: return false;
  }
}

/** A command or answer event (item_events data) as an instruction that starts or approves work, or not. */
export function instructs(kind: string, data: Record<string, unknown> | null): boolean {
  if (!data) return false;
  if (kind === "answer" && data.yes === true) return true;
  const commands = Array.isArray(data.commands) ? (data.commands as Command[]) : [];
  return (kind === "command" || kind === "answer") && commands.some((c) => !!c && typeof c === "object" && startsWork(c));
}

/** A person's latest instructions on the item: those events (`events`, by lower-case login), and the approval and start the row keeps. */
export function instructionsOf(events: Instructions | undefined, row: Pick<ItemRow, "approved" | "started">): Map<string, string> {
  const out = new Map(events ?? []);
  for (const by of [row.approved, row.started]) {
    if (!by || by.login === AUTO_RULE) continue;
    const was = out.get(lower(by.login));
    if (was === undefined || ms(by.at) > ms(was)) out.set(lower(by.login), by.at);
  }
  return out;
}

/**
 * The writers whose changes-requested review holds the PR, sorted; empty when none does. A reviewer whose own instruction came
 * after their review is left out. The planner and the landing both decide with this.
 */
export function heldBy(reviews: readonly WriterReview[], instructed: Instructions): string[] {
  const out = new Set<string>();
  for (const r of reviews) {
    if (r.state !== "CHANGES_REQUESTED") continue;
    const i = instructed.get(lower(r.login));
    if (i !== undefined && ms(i) > ms(r.at)) continue;
    out.add(r.login);
  }
  return [...out].sort();
}

/**
 * The changes-requested reviews that hold the PR (heldBy's rule) with their node ids, by reviewer; a review of a stored reading
 * with no id or no submission time is left out, so the takeover (src/task/takeover.ts) waits for a reading that has them.
 */
export function standingReviews(reviews: readonly WriterReview[], instructed: Instructions): StandingReview[] {
  const by = new Set(heldBy(reviews, instructed));
  return reviews.flatMap((r) => (r.state === "CHANGES_REQUESTED" && by.has(r.login) && r.id && r.at ? [{ id: r.id, login: r.login, at: r.at }] : []))
    .sort((a, b) => (a.login < b.login ? -1 : a.login > b.login ? 1 : 0));
}

/**
 * The review takeover's clock: the latest of the standing reviews and the author's last activity (a push, a comment, a review or
 * a reply on a review thread), from which review_takeover_hours count. Null with no standing review.
 */
export function takeoverClock(reviews: readonly StandingReview[], authorActiveAt: string | null): string | null {
  if (!reviews.length) return null;
  const at = Math.max(...reviews.map((r) => Date.parse(r.at)), authorActiveAt ? Date.parse(authorActiveAt) : -Infinity);
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
}

/** Why the review of `by` holds the PR. */
export const heldReason = (by: readonly string[]): string => `changes requested by a maintainer (${by.join(", ")})`;


const SMALL_QUERY = `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { ${FORMAL_REVIEWS} } } }`;

/** A small live read of one PR's writer reviews; undefined when it fails. With `limits`, an error that reads as a rate limit is thrown instead. */
async function readReviews(q: Querier, repo: string, number: number, log: (line: string) => void, limits = false): Promise<WriterReview[] | undefined> {
  try {
    const res = await q.query(SMALL_QUERY, { ...ghRepo(repo), number });
    const pr = res?.repository?.pullRequest;
    if (!pr) throw new Error("no such PR");
    return writerReviews((pr.latestOpinionatedReviews?.nodes ?? []) as FormalNode[]);
  } catch (e) {
    if (limits && isRateLimited(e)) throw e;
    log(`  ${repo}#${number}: could not read its reviews (${String((e as Error).message ?? e).replace(/\s+/g, " ").slice(0, 200)})`);
    return undefined;
  }
}

/**
 * A live read of the PR's writer reviews, stored for the planner: a success resets the failure count and returns the reviews, a
 * failure adds one and returns the failed reads in a row so far. A read GitHub's rate limit held back is no failed read: its error
 * is thrown and nothing is counted.
 */
export async function readGate(db: Db, q: Querier, repo: string, number: number, log: (line: string) => void, at: string): Promise<{ reviews: WriterReview[] } | { failures: number }> {
  const reviews = await readReviews(q, repo, number, log, true);
  if (!reviews) return { failures: await markGateFailures(db, repo, number, at) };
  await saveGates(db, [gateRow(repo, number, reviews, at)]);
  return { reviews };
}

let reviewIdsClient: Querier | undefined;

/**
 * A live read of a PR's writer reviews for a stored reading that lacks a holding review's id or submission time (item facts, after
 * the step that found it): a success is stored like any reading, so the takeover's time follows from it; a failure counts no failed
 * read, since nothing waits on this one. The client does not wait out a rate limit inside the reducer's late reads.
 */
export async function readReviewIds(db: Db, repo: string, number: number): Promise<void> {
  // Loaded here: the mirror module sits above the item core, which calls this.
  const { Client } = await import("../mirror.ts");
  const reviews = await readReviews(reviewIdsClient ??= new Client(1000, undefined, { waits: false }), repo, number, (line) => console.warn(line));
  if (reviews) await saveGates(db, [gateRow(repo, number, reviews, new Date().toISOString())]);
}

/**
 * Just before a merge lands: a live read of the PR's writer reviews (readGate). `blocked`: why a writer's review holds the PR
 * (heldBy with `instructed`); the caller must not land it. `failures`: on a failed read, the failed reads in a row so far; the
 * caller skips the PR instead of merging blind.
 */
export async function liveGateChecked(db: Db, q: Querier, repo: string, number: number, log: (line: string) => void, o: { instructed?: Instructions; at?: string } = {}): Promise<{ blocked: string | null } | { failures: number }> {
  const r = await readGate(db, q, repo, number, log, o.at ?? new Date().toISOString());
  if ("failures" in r) return r;
  const by = heldBy(r.reviews, o.instructed ?? new Map());
  return { blocked: by.length ? heldReason(by) : null };
}

/**
 * A standing review as a review takeover reads it live (src/task/takeover.ts): its state now, its body, the commit it was made at,
 * and the reviewer's own review threads that still stand, each with where it sits and its latest comments. Every word in it is by
 * someone with write access to the repo.
 */
export type ReviewText = {
  id: string; login: string; state: string; body: string; commit: string | null; at: string | null;
  /**
   * `leftOut`: what by people with write access the reading does not show of the thread, in words. `hidden`: how many of its comments
   * are by apps or by people without that access, whose words are never shown.
   */
  threads: { path: string; line: number | null; outdated: boolean; comments: { author: string; body: string }[]; leftOut?: string[]; hidden?: number }[];
};

/** Who counts in a reading of the reviews: a login's checked write access to the repo (src/remote/permission.ts freshWrite), and AutoCraft's own logins. */
export type ReviewAccess = { access: (login: string) => Promise<WriteCheck>; own: (login: string) => boolean };

/** The fields of a page of a thread's comments. */
export const THREAD_COMMENTS = "pageInfo { hasNextPage endCursor } nodes { author { login __typename } body pullRequestReview { id } }";
/** The reviews by node id, and a page of the PR's review threads (a comment's review tells whose thread it is). */
export const REVIEW_TEXTS_QUERY = `query($owner: String!, $name: String!, $number: Int!, $ids: [ID!]!, $after: String) {
  nodes(ids: $ids) { ... on PullRequestReview { id state body submittedAt author { login } commit { oid } } }
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    reviewThreads(first: 50, after: $after) { pageInfo { hasNextPage endCursor } nodes { id isResolved resolvedBy { login } isOutdated path line comments(first: 100) { ${THREAD_COMMENTS} } } }
  } }
}`;
/** The next page of one thread's comments. */
const THREAD_COMMENTS_QUERY = `query($id: ID!, $after: String) { node(id: $id) { ... on PullRequestReviewThread { comments(first: 100, after: $after) { ${THREAD_COMMENTS} } } } }`;
/** The most pages of threads, and of one thread's comments, a reading takes: past it the reading fails, since what it left out could be a requested change. */
const REVIEW_PAGES_MAX = 20;
/** The comments of a thread the reading keeps: the reviewer's first, then the latest. */
const THREAD_COMMENTS_KEPT = 20;

type Page<T> = { pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } | null; nodes?: (T | null)[] } | null;
type ThreadComment = { author?: { login?: string; __typename?: string } | null; body?: string | null; pullRequestReview?: { id?: string } | null };
type ThreadJson = { id?: string; isResolved?: boolean; resolvedBy?: { login?: string } | null; isOutdated?: boolean; path?: string; line?: number | null; comments?: Page<ThreadComment> };
type ReviewTextsJson = {
  nodes?: ({ id?: string; state?: string; body?: string | null; submittedAt?: string | null; author?: { login?: string } | null; commit?: { oid?: string } | null } | null)[];
  repository?: { pullRequest?: { reviewThreads?: Page<ThreadJson> } | null } | null;
};

/** The nodes of `first` and of the pages after it. Throws past REVIEW_PAGES_MAX pages. */
async function allNodes<T>(first: Page<T> | undefined, next: (after: string) => Promise<Page<T> | undefined>): Promise<T[]> {
  const out: T[] = [];
  let page = first;
  for (let n = 1; page; n++) {
    for (const x of page.nodes ?? []) if (x) out.push(x);
    if (!page.pageInfo?.hasNextPage || !page.pageInfo.endCursor) break;
    if (n >= REVIEW_PAGES_MAX) throw new Error("the pull request has more review threads or replies than one reading takes");
    page = await next(page.pageInfo.endCursor);
  }
  return out;
}

/**
 * Reads the reviews `ids` of a PR live, with the reviewer's review threads that still stand: those the reviewer wrote in, in this
 * review or another. Only people with write access to the repo have a say in it (`who.access`):
 * - A thread is resolved only when one of them, or AutoCraft, resolved it: GitHub lets a PR's author resolve threads too.
 * - Every other comment of a thread is left out, an app's included, and counted (`hidden`).
 * - A review whose reviewer has no write access is left out, as one GitHub no longer returns is.
 * A commenter or resolver GitHub knows no permission of, with no earlier check that found write access, counts as having no access.
 * Throws when any other check gave no answer, since it could hide a maintainer's words, when the reviewer's own could not be read (the
 * review may still stand), and what the querier throws.
 */
export async function readReviewTexts(q: Querier, repo: string, number: number, ids: readonly string[], who: ReviewAccess): Promise<ReviewText[]> {
  if (!ids.length) return [];
  const read = async (after: string | null) => (await q.query(REVIEW_TEXTS_QUERY, { ...ghRepo(repo), number, ids: [...ids], after })) as ReviewTextsJson | null;
  const res = await read(null);
  const threads: { t: ThreadJson; comments: ThreadComment[] }[] = [];
  for (const t of await allNodes(res?.repository?.pullRequest?.reviewThreads, async (after) => (await read(after))?.repository?.pullRequest?.reviewThreads)) {
    const comments = await allNodes(t.comments, async (after) => ((await q.query(THREAD_COMMENTS_QUERY, { id: t.id, after })) as { node?: { comments?: Page<ThreadComment> } | null } | null)?.node?.comments);
    threads.push({ t, comments });
  }
  const checks = new Map<string, Promise<WriteCheck>>();
  const canWrite = async (login: string, reviewer = false): Promise<boolean> => {
    const key = lower(login);
    const w = await (checks.get(key) ?? checks.set(key, who.access(login)).get(key)!);
    if (w.kind === "unknown" || (w.kind === "unread" && (reviewer || !w.stranger))) throw new Error(`the write access of ${login} could not be checked: ${w.why}`);
    return w.kind === "yes";
  };
  const resolved = async (t: ThreadJson): Promise<boolean> => {
    const by = t.isResolved ? t.resolvedBy?.login : undefined;
    return !!by && (who.own(by) || (await canWrite(by)));
  };
  const out: ReviewText[] = [];
  for (const n of res?.nodes ?? []) {
    if (!n?.id || !n.author?.login || !n.state || !(await canWrite(n.author.login, true))) continue;
    const login = lower(n.author.login);
    const standing: ReviewText["threads"] = [];
    for (const { t: th, comments } of threads) {
      if (!comments.some((c) => c.pullRequestReview?.id === n.id || (c.author?.login && lower(c.author.login) === login)) || (await resolved(th))) continue;
      const said: { author: string; body: string }[] = [];
      for (const c of comments) {
        // GitHub gives an app's login without its `[bot]`, which a person may have as their name.
        if (c.author?.login && c.author.__typename !== "Bot" && (await canWrite(c.author.login))) said.push({ author: c.author.login, body: c.body ?? "" });
      }
      // The reviewer's first comment says what they ask for, so it stays whatever came after it.
      const first = said.findIndex((c) => lower(c.author) === login);
      const from = said.length - (THREAD_COMMENTS_KEPT - 1);
      const kept = said.length <= THREAD_COMMENTS_KEPT ? said : first < from ? [said[first]!, ...said.slice(from)] : said.slice(-THREAD_COMMENTS_KEPT);
      const hidden = comments.length - said.length, more = said.length - kept.length;
      const leftOut = more ? [t("{n} comments past the {max} read", { n: String(more), max: String(THREAD_COMMENTS_KEPT) })] : [];
      standing.push({ path: th.path ?? "", line: th.line ?? null, outdated: th.isOutdated === true, comments: kept, ...(leftOut.length && { leftOut }), ...(hidden && { hidden }) });
    }
    out.push({ id: n.id, login: n.author.login, state: n.state, body: n.body ?? "", commit: n.commit?.oid ?? null, at: n.submittedAt ?? null, threads: standing });
  }
  return out;
}
