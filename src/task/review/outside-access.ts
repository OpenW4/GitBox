// Whose reviews and review threads count as outside findings (src/task/outside.ts). A finding starts a session that changes code, so
// only two kinds of author may raise one: a person whose write access to the repository is confirmed (freshWrite, never GitHub's
// author association), and a reviewer app on the operator's list (SETTINGS.outsideReviewApps). Everyone else's words count for
// nothing here, and so does an author whose access cannot be read.
import { readConfig, SETTINGS } from "../../data/control/index.ts";
import type { Db } from "../../db/index.ts";
import type { OutsideSource, Part } from "../../item/contract.ts";
import { freshWrite, type WriteCheck } from "../../remote/permission.ts";
import { t } from "../../i18n/index.ts";
import type { ListedOutside } from "../../data/task/index.ts";
import type { DiscussionEntry, OutsidePart } from "../contract.ts";
import { outsideAuthors, type Author, type LivePr } from "./discussion.ts";

/** Why an author's outside finding counts, with their login; null for an author who may not. */
export type OutsideAccess = (author: Author | undefined) => { login: string; access: "write" | "app" } | null;
export type CheckWrite = (db: Db, login: string, repo: string) => Promise<WriteCheck>;

/** Permission checks sent to GitHub at once. */
const CHECKS_AT_ONCE = 8;
/** An app's account name, with or without the suffix GitHub's REST API gives it. */
const appName = (login: string): string => login.toLowerCase().replace(/\[bot\]$/, "");

async function listedApps(db: Db): Promise<ReadonlySet<string>> {
  return new Set((await readConfig(db, [SETTINGS.outsideReviewApps.name])).outsideReviewApps.map(appName));
}

/** The write access of each of `logins` (by lower-cased login) to `repo`, each checked once. A check that fails is unknown; none throws. */
async function checksOf(db: Db, repo: string, logins: Iterable<string>, check: CheckWrite): Promise<Map<string, WriteCheck>> {
  const all = [...new Set([...logins].map((l) => l.toLowerCase()))];
  const out = new Map<string, WriteCheck>();
  for (let i = 0; i < all.length; i += CHECKS_AT_ONCE) {
    await Promise.all(all.slice(i, i + CHECKS_AT_ONCE).map(async (login) => {
      const w = await check(db, login, repo).catch((e: unknown): WriteCheck => ({ kind: "unknown", why: e instanceof Error ? e.message : String(e) }));
      out.set(login, w);
      if (w.kind !== "yes" && w.kind !== "no") console.log(`core: the write access of ${login} to ${repo} is not known, so their words do not count as a maintainer's: ${w.why}`);
    }));
  }
  return out;
}

/** Those of `logins`, in lower case, whose write access to `repo` is confirmed. */
export const writersOf = async (db: Db, repo: string, logins: Iterable<string>, check: CheckWrite = freshWrite): Promise<Set<string>> =>
  new Set([...await checksOf(db, repo, logins, check)].flatMap(([login, w]) => (w.kind === "yes" ? [login] : [])));

/** The access of the authors of `pr`'s open reviews and threads (OutsideAccess), from one check per login. */
export async function outsideAccess(db: Db, repo: string, pr: LivePr, own: (login: string | null) => boolean, check: CheckWrite = freshWrite): Promise<OutsideAccess> {
  const apps = await listedApps(db);
  // Only GitHub's account type tells an app from a person; a name never does.
  const people = outsideAuthors(pr, own).flatMap((a) => (a?.login && a.__typename !== "Bot" ? [a.login] : []));
  const writers = await writersOf(db, repo, people, check);
  return (a) => {
    if (!a?.login) return null;
    if (a.__typename === "Bot") return apps.has(appName(a.login)) ? { login: a.login, access: "app" } : null;
    return writers.has(a.login.toLowerCase()) ? { login: a.login, access: "write" } : null;
  };
}

/**
 * A task's stored listing, checked again when a later run reads it: `parts`, the findings whose author still counts; `left`, the ids of
 * those now left out; `revoked`: one of them because its author may no longer direct changes. Each was confirmed when it was listed,
 * so once a run of the task has `begun` its session only that takes one out: an access that cannot be read keeps it. Before that, such a finding is
 * left out and the task goes on without it. One stored with no `access` for its listing is never listed, whoever raised it: its text
 * may hold anyone's replies.
 */
export async function stillCounted(db: Db, repo: string, listed: readonly ListedOutside[], begun: boolean, check: CheckWrite = freshWrite): Promise<{ parts: OutsidePart[]; left: string[]; revoked: boolean }> {
  const known = listed.flatMap(({ access, ...p }) => (access === null ? [] : [{ ...p, access }]));
  if (!known.length) return { parts: [], left: [], revoked: false };
  const apps = await listedApps(db);
  const checks = await checksOf(db, repo, known.flatMap((p) => (p.access === "write" ? [p.login] : [])), check);
  const may = (p: OutsidePart): WriteCheck["kind"] => (p.access === "app" ? (apps.has(appName(p.login)) ? "yes" : "no") : checks.get(p.login.toLowerCase())!.kind);
  const parts = known.filter((p) => may(p) === "yes" || (begun && may(p) !== "no"));
  return { parts, left: known.filter((p) => !parts.includes(p)).map((p) => p.id), revoked: known.some((p) => may(p) === "no") };
}

/**
 * The discussion a session that changes code, and a fix-up's check, read: of the reviews and review threads, only the words of people with confirmed write
 * access (an app's are never in a discussion). A writer's reply in someone else's thread heads what is left of it. The pull
 * request's plain comments stay.
 */
export async function writersDiscussion(db: Db, repo: string, entries: readonly DiscussionEntry[], check: CheckWrite = freshWrite): Promise<DiscussionEntry[]> {
  const reviews = (e: DiscussionEntry): boolean => e.kind === "review" || e.kind === "thread";
  const writers = await writersOf(db, repo, entries.filter(reviews).flatMap((e) => [e.author, ...(e.replies ?? []).map((r) => r.author)]), check);
  return entries.flatMap((e): DiscussionEntry[] => {
    if (!reviews(e)) return [e];
    const { replies: all, author, body, maintainer, ...head } = e;
    const said = [{ author, body, ...(maintainer && { maintainer }) }, ...(all ?? [])].filter((r) => writers.has(r.author.toLowerCase()));
    if (!said.length) return [];
    const [first, ...replies] = said;
    return [{ ...head, ...first!, ...(replies.length && { replies }) }];
  });
}

/**
 * The app whose findings were stored before a part kept why it counts (OutsideSource.access): a part stored then under exactly this
 * login was raised by the app, not by a person of that name. Every other login stored without `access` is unconfirmed.
 */
const STORED_APP = "coderabbitai";

/**
 * Whether a fix-up's check put the part in its state, in its own words, whoever raised it first: it found the part not made
 * (Part.notMade), or listed it as a follow-up (OutsideSource.check). A follow-up a check listed before that was marked has no
 * severity, which one a fix-up listed has.
 */
const byCheck = (p: Pick<Part, "outside" | "state" | "notMade" | "severity" | "detail">): boolean =>
  p.notMade !== undefined || p.outside?.check === true || (p.state === "listed" && p.severity === undefined && p.detail !== undefined);

type Counting = Pick<Part, "outside" | "state" | "filedAs" | "notMade" | "severity" | "detail" | "blocking" | "checkFailed">;
/**
 * Whether an open outside part counts for nothing: planned, or a follow-up not filed yet, with no record of why its author counts,
 * and not a check's own finding. The stored app's follow-ups count, and so does a blocker its last fix-up left to a person
 * (outsideLast): both are in the fix-up's words.
 */
export const uncounted = (p: Counting): p is Counting & { outside: OutsideSource } =>
  p.outside !== undefined && p.outside.access === undefined && !byCheck(p)
  && (p.state === "planned" ? !(p.outside.login === STORED_APP && p.blocking && (p.checkFailed ?? 0) >= 2)
    : p.state === "listed" && p.filedAs === undefined && p.outside.login !== STORED_APP);

/** Whether countedParts dropped the part. */
export const leftOut = (p: Pick<Part, "outside" | "state">): p is typeof p & { outside: OutsideSource } => p.state === "dropped" && p.outside?.unconfirmed !== undefined;

/**
 * The parts with each uncounted one dropped, with the reason: it is neither fixed nor filed and holds no merge. A planned one settles
 * nothing (`again`), so a live read that finds it open by an author who counts lists it again; a follow-up stays settled, as its
 * fix-up had given it its outcome. The same array when none is uncounted. Pure.
 */
export function countedParts(parts: Part[], at: string): Part[] {
  if (!parts.some(uncounted)) return parts;
  return parts.map((p) => {
    if (!uncounted(p)) return p;
    const { recommended: _r, verify: _v, ...rest } = p;
    const again = p.state === "planned";
    const droppedWhy = again ? t("it does not record that {login} may direct changes here; a later reading lists it again only if they may and it is still open", { login: p.outside.login })
      : t("{login}'s write access to the repository is not confirmed, so no follow-up is filed", { login: p.outside.login });
    return { ...rest, blocking: false, state: "dropped", droppedAt: at, droppedWhy, outside: { ...p.outside, unconfirmed: again ? "again" : "settled" } };
  });
}
