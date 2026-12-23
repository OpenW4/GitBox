// The issue as a session that plans or implements it reads it: the title and body as they were at the maintainer's command, and
// the comments that stood then. Anyone may edit their own issue or comment on it, so what comes after the command must not decide
// what is built. GitHub keeps every revision of a body and every rename, so the text at the command is read back from there: an
// edit made between the command and AutoCraft reading it is left out too.
import type { Db } from "../db/index.ts";
import type { ItemKey, ItemRow } from "../item/contract.ts";
import type { Command } from "../commands/contract.ts";
import { issueOfPr, lastWorkCommandAt, loadItemRow } from "../data/item/index.ts";
import { loadTask } from "../data/task/index.ts";
import { InfraError } from "../effects/infra.ts";
import { ownLoginTest } from "../github/identity.ts";
import { withoutBotBlocks } from "../itemtools/server/bot-text.ts";
import { ghNameOf, ownerOf } from "../owners.ts";
import { isIssueReview, type RunEnd, type SessionInput } from "./contract.ts";
import { discussionPeople, liveEntries, type Author } from "./review/discussion.ts";
import { gh } from "./review/diff.ts";
import { writersOf } from "./review/outside-access.ts";

export const ISSUE_HISTORY_QUERY = `query($owner: String!, $name: String!, $number: Int!, $after: String, $first: Boolean!) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      title body lastEditedAt
      userContentEdits(first: 100) @include(if: $first) { totalCount nodes { editedAt deletedAt diff } }
      timelineItems(first: 100, itemTypes: [RENAMED_TITLE_EVENT]) @include(if: $first) { filteredCount nodes { ... on RenamedTitleEvent { createdAt previousTitle } } }
      comments(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { author { login __typename } createdAt lastEditedAt body } }
    }
  }
}`;

type LiveComment = { author: Author; createdAt: string; lastEditedAt: string | null; body: string };
/** An issue as ISSUE_HISTORY_QUERY returns it, its history from the first page and the comments of every page. An edit's `diff` is the whole body at that revision, null also for an empty one. */
export type LiveIssue = {
  title: string; body: string; lastEditedAt: string | null;
  userContentEdits: { totalCount: number; nodes: { editedAt: string; deletedAt: string | null; diff: string | null }[] };
  timelineItems: { filteredCount: number; nodes: { createdAt: string; previousTitle: string }[] };
  comments: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: LiveComment[] };
};

/** What goes on with the issue once a maintainer says its text of now is the one to work from. */
type GoesOn = { then: "implement" | "plan"; thenMerge: boolean; instruction: string | null };

/**
 * No text of the issue is known to be the one a maintainer asked for: GitHub no longer gives it as it was at the command (a revision
 * was deleted, or lies past the ones it lists), or it was edited between a review and the answer to it that started the work.
 */
export class IssueTextUnreadError extends Error {
  readonly goesOn: GoesOn;
  constructor(goesOn: GoesOn, why = "The issue was edited after the command, and GitHub no longer gives its text at the command") {
    super(`${why}, so nothing was started.`);
    this.goesOn = goesOn;
  }
}

/** The end of a run whose issue has no readable text at the command: a maintainer reads it as it is now, and their answer is the new command. */
export function issueTextUnreadEnd(e: IssueTextUnreadError): RunEnd {
  const { then, thenMerge, instruction } = e.goesOn;
  const again: Command[] = then === "plan" ? [{ word: "plan", issueText: "now", ...(instruction?.trim() && { instructions: instruction.trim() }) }] : [{ word: "implement", thenMerge, issueText: "now" }];
  return {
    end: "outcome", outcome: "needs-decision",
    result: {
      summary: e.message,
      question: {
        kind: "decision", text: `${e.message} Read the issue as it is now: should AutoCraft ${then} it from that text?`, recommendation: again,
        options: [{ label: `${then === "plan" ? "Plan" : "Implement"} it from its text as it is now`, commands: again }, { label: "Backlog", commands: [{ word: "backlog" }] }],
      },
    },
  };
}

const second = (iso: string): number => Math.floor(Date.parse(iso) / 1000);

/**
 * The title and body at `at`, or as filed with none; null when GitHub's history does not give them. `changed`: the issue reads
 * otherwise now. Bot blocks are left out. GitHub gives times in whole seconds, so an edit in the command's own second counts as after it. Pure.
 */
export function issueTextAt(live: Omit<LiveIssue, "comments">, at: string | null): { title: string; body: string; changed: boolean } | null {
  const before = (iso: string): boolean => at !== null && second(iso) < second(at);
  let body = live.body;
  if (live.lastEditedAt !== null && !before(live.lastEditedAt)) {
    const { nodes, totalCount } = live.userContentEdits;
    const newest = nodes.toSorted((a, b) => Date.parse(b.editedAt) - Date.parse(a.editedAt));
    // With every revision listed, the oldest is the body as filed.
    const then = newest.find((e) => before(e.editedAt)) ?? (nodes.length >= totalCount ? newest.at(-1) : undefined);
    if (!then || then.deletedAt !== null) return null;
    body = then.diff ?? "";
  }
  const { nodes: renames, filteredCount } = live.timelineItems;
  const renamed = renames.toSorted((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)).find((r) => !before(r.createdAt));
  if (!renamed && renames.length < filteredCount) return null;
  const title = renamed?.previousTitle ?? live.title;
  body = withoutBotBlocks(body);
  return { title, body, changed: title !== live.title || body !== withoutBotBlocks(live.body) };
}

/**
 * Whether the title or body was edited from `from` until `at`, or may have been: the revisions of the body GitHub lists, the newest,
 * may not reach back to `from`. The renames before `at` are all listed once issueTextAt gave the title at `at`. Pure.
 */
function editedBetween(live: LiveIssue, from: string, at: string): boolean {
  const { nodes, totalCount } = live.userContentEdits;
  return [...nodes.map((e) => e.editedAt), ...live.timelineItems.nodes.map((r) => r.createdAt)].some((t) => second(t) >= second(from) && second(t) < second(at))
    || (nodes.length < totalCount && nodes.every((e) => second(e.editedAt) >= second(from)));
}

/** The issue with its history and every comment, read live; a failed read is infra (layer github). */
async function liveIssue(item: ItemKey): Promise<LiveIssue> {
  const { repo, number } = item;
  let issue: LiveIssue | null = null;
  for (let after: string | null = null; ;) {
    const r = await gh(["api", "graphql", "-f", `query=${ISSUE_HISTORY_QUERY}`, "-f", `owner=${ownerOf(repo)}`, "-f", `name=${ghNameOf(repo)}`, "-F", `number=${number}`, "-F", `first=${!after}`, ...(after ? ["-f", `after=${after}`] : [])]);
    if (r.code !== 0) throw new InfraError("github", `the history of ${repo}#${number} could not be read: ${r.err.trim().split("\n")[0] || `gh exited ${r.code}`}`);
    const page: LiveIssue | null | undefined = (JSON.parse(r.out) as { data?: { repository?: { issue?: LiveIssue | null } | null } }).data?.repository?.issue;
    if (!page) throw new InfraError("github", `the history of ${repo}#${number} was not returned`);
    if (issue) issue.comments.nodes.push(...page.comments.nodes);
    else issue = page;
    after = page.comments.pageInfo.hasNextPage ? page.comments.pageInfo.endCursor : null;
    if (!after) return issue;
  }
}

/**
 * The issue as it was when a person last asked for its work (lastWorkCommandAt); as filed when AutoCraft started it
 * itself. When that was an answer to a review's question and the issue was edited since the review was asked for, the review may have
 * read another text than the answer takes, so a maintainer is asked (IssueTextUnreadError). A comment by someone without confirmed write access is given only when it was written and last edited before then, and
 * only the comments of people with that access, the issue's author among them, are marked as a maintainer's. They are given whole:
 * sessionInput fits them to its budget.
 */
export async function pinnedIssue(db: Db, item: ItemKey, row: Pick<ItemRow, "approved"> | null, then: GoesOn["then"], instruction: string | null): Promise<SessionInput["item"] & { pinned: true }> {
  const [live, { at, answered }, own] = await Promise.all([liveIssue(item), lastWorkCommandAt(db, item), ownLoginTest(db, item.repo)]);
  const text = issueTextAt(live, at);
  const goesOn: GoesOn = { then, thenMerge: !!row?.approved, instruction };
  if (!text) throw new IssueTextUnreadError(goesOn);
  const review = answered === null ? null : await loadTask(db, answered);
  if (at !== null && review && isIssueReview(review) && editedBetween(live, review.createdAt, at)) {
    throw new IssueTextUnreadError(goesOn, "The issue was edited after the review that was answered had been asked for");
  }
  const writers = await writersOf(db, item.repo, discussionPeople({ comments: live.comments }, own));
  const stood = live.comments.nodes.filter((c) => writers.has(c.author?.login?.toLowerCase() ?? "") || (at !== null && second(c.lastEditedAt ?? c.createdAt) < second(at)));
  const entries = liveEntries({ comments: { nodes: stood } }, { own, itemAuthor: null, writers });
  return { title: text.title, body: text.body, comments: entries, pinned: true, ...(text.changed && { changed: true as const }) };
}

/**
 * The issue whose text of now a session on `item` must not read with its item tools, or null: its own when it works from the pinned
 * text, or the one its pull request implements, since a review that judged the change by the edited issue would have it built.
 */
export async function hiddenIssue(db: Db, item: ItemKey, promptId: string | undefined): Promise<ItemKey | null> {
  if (promptId === "task.implement" || promptId === "task.plan") return item;
  const row = await loadItemRow(db, item);
  if (row?.kind === "issue") return row.afterReview === "implement" || row.afterReview === "plan" ? item : null;
  return await issueOfPr(db, item);
}
