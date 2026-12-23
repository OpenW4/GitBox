// Which review threads on GitHub a part's findings were posted as (effect `resolve-threads`). A review AutoCraft posted keeps its
// GitHub id in its effect's result, and its payload keeps where each inline comment went and the part it is about (src/item/reduce.ts
// postReply). GitHub's threads are matched by that review id and place, never by their text.
import type { Querier } from "../mirror.ts";
import { ghRepo } from "../owners.ts";
import type { ItemKey } from "../item/contract.ts";
import type { EffectRow } from "./contract.ts";

/** A review thread by its first comment: the review it was posted with, and the line it was posted on. */
export type PostedThread = { id: string; review: number; comment: number; path: string; line: number | null };

/** What a send did: `settled`, the threads found resolved or resolved now, each with the fix it was for (threadFix); `left`, the others, with why. */
export type ResolveResult = { settled: string[]; left?: { part: number; why: string }[]; moved?: string };

/** One fix of a part's thread: the thread is not resolved again for it. */
export const threadFix = (thread: string, fixedAt: string): string => `${thread}@${fixedAt}`;

/** The GitHub id of the review an effect posted (its result's URL); null when it went out as comments. */
function reviewIdOf(row: EffectRow): number | null {
  const r = row.result as { url?: unknown; review?: unknown } | null;
  const id = r?.review === true && typeof r.url === "string" ? /#pullrequestreview-(\d+)$/.exec(r.url)?.[1] : undefined;
  return id === undefined ? null : Number(id);
}

/** Whether an effect is a review post with an inline comment about one of `parts`. */
export function aboutParts(row: EffectRow, parts: ReadonlySet<number>): boolean {
  return row.effect.kind === "comment" && !!row.effect.review?.comments.some((c) => c.part !== undefined && parts.has(c.part));
}

/** The reviews among an item's sent effects that have an inline comment about one of `parts`: their GitHub ids and their comments in the order sent. */
export function postedReviews(sent: readonly EffectRow[], parts: ReadonlySet<number>): { id: number; comments: { path: string; line: number; part?: number }[] }[] {
  return sent.flatMap((row) => {
    const comments = row.effect.kind === "comment" ? row.effect.review?.comments : undefined;
    const id = reviewIdOf(row);
    return id !== null && comments && aboutParts(row, parts) ? [{ id, comments }] : [];
  });
}

/**
 * The threads of `part`: those of its inline comments in `reviews`. Comments of one review on the same line are told apart by their
 * order, which GitHub keeps in the comment ids, and only while every one of them still has its thread; else they are left out.
 */
export function threadsOf(part: number, reviews: ReturnType<typeof postedReviews>, threads: readonly PostedThread[]): PostedThread[] {
  return reviews.flatMap((r) => r.comments.flatMap((c) => {
    if (c.part !== part) return [];
    const there = (x: { path: string; line: number | null }): boolean => x.path === c.path && x.line === c.line;
    const sent = r.comments.filter(there);
    const found = threads.filter((t) => t.review === r.id && there(t)).sort((a, b) => a.comment - b.comment);
    return found.length === sent.length ? [found[sent.indexOf(c)]!] : [];
  }));
}

export const THREADS_QUERY = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    reviewThreads(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { id path originalLine
      comments(first: 1) { nodes { databaseId pullRequestReview { databaseId } } } } }
  } }
}`;

type ThreadsJson = { repository?: { pullRequest?: { reviewThreads?: {
  pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
  nodes?: ({ id?: string; path?: string; originalLine?: number | null; comments?: { nodes?: ({ databaseId?: number; pullRequestReview?: { databaseId?: number } | null } | null)[] } } | null)[];
} } | null } | null } | null;

/** Every review thread of a pull request, read live. Throws what the querier throws, and when GitHub returns no such pull request. */
export async function readThreads(q: Querier, item: ItemKey): Promise<PostedThread[]> {
  const out: PostedThread[] = [];
  for (let after: string | null = null; ;) {
    const res = (await q.query(THREADS_QUERY, { ...ghRepo(item.repo), number: item.number, after })) as ThreadsJson;
    const page = res?.repository?.pullRequest?.reviewThreads;
    if (!page) throw new Error(`${item.repo}#${item.number}: GitHub returned no review threads`);
    for (const t of page.nodes ?? []) {
      const c = t?.comments?.nodes?.[0];
      if (t?.id && t.path && c?.databaseId && c.pullRequestReview?.databaseId) out.push({ id: t.id, review: c.pullRequestReview.databaseId, comment: c.databaseId, path: t.path, line: t.originalLine ?? null });
    }
    after = page.pageInfo?.hasNextPage ? page.pageInfo.endCursor ?? null : null;
    if (after === null) return out;
  }
}
