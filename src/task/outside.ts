// Outside findings in a fix-up (owner design, 2026-12-20): AutoCraft's reviews stay blind to other reviewers, but when a fix-up
// runs it lists the pull request's open outside findings beside its own parts: every unresolved review thread whose code is current
// and every review body with text by a person with write access to the repository or an app on the operator's list, read live
// (src/task/review/discussion.ts outsideFindings, src/task/review/outside-access.ts). Anyone else's start nothing and are listed nowhere. The session checks each one as a claim: it fixes a real one within the pull request's purpose, gives the reason
// with the file:line that shows it when it changes nothing, or makes it a follow-up when it is real but outside that purpose. The
// run's end adds each one it settled as an outside part (src/item/reduce.ts outsideEnds), which its fix-check checks with the
// fix-up's own parts, and a finding settled since its newest comment is not listed again. AutoCraft writes nothing in the outside
// threads themselves. An outside part's title names only who raised it and where (outsideTitle): the finding's text reaches no
// prompt but the fix's and the fix-check's, and there only as a claim.
//
// Nothing waits on a reading. A pull request approved for merge gets one read per new head that AutoCraft's own update or
// conflict-merge did not push (the planner's outside-read effect, src/effects/writers.ts); a fix task's listing and the merge train's landing (src/merge/train/land.ts) store readings too
// (outside_reads). A finding of a reading at the head that no outside part settles is fresh (freshOutside): it starts a fix-up
// before the merge even when AutoCraft's own review planned nothing (src/item/next.ts), and a fresh one at the landing takes the PR
// out of its car. Neither happens for findings that are left (outsideLeft): while a switch pauses fix-ups, on a branch AutoCraft
// cannot push to, once a fix-up for outside findings alone failed on them, or once OUTSIDE_SESSIONS_MAX such fix-ups ran since the
// approval. The merge goes on and the status comment names the findings no fix-up worked through. A fix-up for outside findings
// alone never holds the merge and never carries the PR, however it ends (src/item/reduce.ts), but for a finding it confirmed as blocking
// the merge, which asks a person. Its tries count apart from those of the parts' fix-ups (triesKey). Review activity newer than the reading (newerActivity) is read again at the same head.
// After OUTSIDE_ROUNDS_MAX finished fix-ups that listed outside findings on code AutoCraft's own fix-ups wrote, the next fix-up
// changes no file for outside findings (TaskTrigger.outsideLast): each becomes a reason or a follow-up, and a blocking one asks a
// person.
import type { Db } from "../db/index.ts";
import type { ItemKey, OutsideWhy, Part } from "../item/contract.ts";
import type { EffectRow } from "../effects/contract.ts";
import type { Querier } from "../mirror.ts";
import { ghRepo } from "../owners.ts";
import { ownLoginTest } from "../github/identity.ts";
import { freshWrite } from "../remote/permission.ts";
import { emit } from "../item/events.ts";
import { infraLayerOf } from "../effects/infra.ts";
import { insertListedOutside, loadListedOutside, maxOutsideN, saveOutsideRead, unlistOutside, type OutsideRead } from "../data/task/index.ts";
import { REVIEW_LENSES } from "../prompts/tasks.ts";
import { findingClassOf } from "./review/blocking-ask.ts";
import { OUTSIDE_QUERY, openFindings, type LivePr } from "./review/discussion.ts";
import { countedParts, leftOut, outsideAccess, stillCounted, type CheckWrite } from "./review/outside-access.ts";
import { OUTSIDE_OUTCOMES, outsideTitle, severityOf, type OutsideOutcome, type OutsidePart, type InfraLayer, type OutsideRef, type SessionReport, type Task } from "./contract.ts";
import type { InputDeps } from "./session.ts";

/** Finished fix-ups for outside findings on code AutoCraft's own fix-ups wrote since the approval, after which the next changes no file for them. */
export const OUTSIDE_ROUNDS_MAX = 2;
/** Fix-ups started for outside findings alone since the approval (TaskTrigger.outsideOnly), whatever their outcome: no more start for them. */
export const OUTSIDE_SESSIONS_MAX = 2;

/** The open outside findings (a reading's `open`) that no outside part settles (settledBy): they start a fix-up. */
export const freshOutside = <T extends Pick<OutsideRef, "id" | "at">>(open: readonly T[], parts: readonly Part[]): T[] => {
  const settled = settledBy(parts);
  return open.filter((f) => !settled(f.id, f.at));
};

/**
 * The fix-ups for outside findings since the approval (`approvedAt`). `sessions`: fix tasks created since for outside findings alone
 * (TaskTrigger.outsideOnly), live or ended with any outcome, but not one that ended without a session (its listing's infra failures,
 * or a listing that found nothing to do) (OUTSIDE_SESSIONS_MAX). `rounds`: fix tasks created since that listed outside findings
 * (TaskResult.outsideN), ended pushed or with nothing to do, and started at a head a fix-up of AutoCraft's pushed since the approval
 * (OUTSIDE_ROUNDS_MAX).
 */
export function outsideCounts(tasks: readonly Pick<Task, "kind" | "trigger" | "result" | "outcome" | "state" | "sessionId" | "createdAt" | "endedAt" | "headAtStart" | "pushedHead">[], approvedAt: string): { sessions: number; rounds: number } {
  const since = tasks.filter((t) => t.kind === "fix" && t.createdAt >= approvedAt);
  const pushed = new Set(since.flatMap((t) => (t.pushedHead !== null ? [t.pushedHead] : [])));
  const rounds = since.filter((t) => t.result?.outsideN !== undefined && (t.outcome === "pushed" || t.outcome === "nothing-to-do") && t.headAtStart !== null && pushed.has(t.headAtStart)).length;
  const sessionless = (t: (typeof since)[number]): boolean => (t.state === "done" || t.state === "cancelled") && t.sessionId === null;
  return { sessions: since.filter((t) => t.trigger.outsideOnly === true && !sessionless(t)).length, rounds };
}

/** Whether a switch pauses AutoCraft's own fix-ups, outside ones too, of an automatic item: the global switch or the repo's Fix switch (Pause `switch` on fix, src/item/facts.ts pausesOf). */
export const outsideFixesPaused = (o: { automatic: boolean; enabled: boolean; pipelineOn: boolean; fixOn: boolean }): boolean =>
  o.enabled && o.automatic && (!o.pipelineOn || !o.fixOn);

/**
 * Whether AutoCraft cannot push to a pull request's branch, by the mirror's facts: the author's fork allows no edits by maintainers.
 * `ownHead`: the fork is the pipeline account's own.
 */
export const pushDenied = (p: { fork: boolean; maintainerCanModify: boolean; ownHead?: boolean }): boolean => p.fork && !p.maintainerCanModify && p.ownHead !== true;

type OutsideTask = Parameters<typeof outsideCounts>[0][number];

/**
 * Why the fresh outside findings at `head` start no fix-up (OutsideWhy); undefined when one starts for them, or there are none. The
 * planner (src/item/facts.ts outsideOf) and the landing (src/merge/train/land.ts reviewBlocks) both go by it. `fixes-off`: a switch
 * pauses fix-ups (outsideFixesPaused). `cannot-push`: pushDenied. `failed`: a fix-up for outside findings alone, queued since each
 * one's newest comment was posted, ended failed or with a question; a newer finding or comment starts another, unless one is stuck at
 * this head (TaskResult.stuck). `used-up`: OUTSIDE_SESSIONS_MAX
 * such fix-ups ran since the approval, or as many ended at this head without a push, sessions or not. While such a fix-up is live
 * its findings are not left for want of fix-ups.
 */
export function outsideLeft(o: { fresh: readonly Pick<OutsideRef, "at" | "posted">[]; tasks: readonly OutsideTask[]; approvedAt: string; head: string; fixesOff: boolean; pushDenied: boolean }): OutsideWhy | undefined {
  if (!o.fresh.length) return undefined;
  if (o.fixesOff) return "fixes-off";
  if (o.pushDenied) return "cannot-push";
  const alone = o.tasks.filter((t) => t.kind === "fix" && t.trigger.outsideOnly === true && t.createdAt >= o.approvedAt);
  if (alone.some((t) => t.state === "queued" || t.state === "running")) return undefined;
  const done = alone.filter((t) => t.state === "done");
  const failed = Math.max(...done.filter((t) => t.outcome === "failed" || t.outcome === "needs-decision").map((t) => Date.parse(t.createdAt)));
  if (done.some((t) => t.headAtStart === o.head && t.result?.stuck) || o.fresh.every((f) => Date.parse(f.posted ?? f.at) <= failed)) return "failed";
  const atHead = done.filter((t) => t.headAtStart === o.head && t.outcome !== "pushed").length;
  return outsideCounts(o.tasks, o.approvedAt).sessions >= OUTSIDE_SESSIONS_MAX || atHead >= OUTSIDE_SESSIONS_MAX ? "used-up" : undefined;
}

/** GitHub gives a review's submission in whole seconds: a read this soon after that time may have been made before it. */
const ACTIVITY_SKEW_MS = 2000;
/** Whether what was read (or queued to be read) at `at` holds the review activity of `activity`. */
export const readCovers = (at: string | null, activity: string): boolean => at !== null && Date.parse(at) >= Date.parse(activity) + ACTIVITY_SKEW_MS;

/**
 * The time of the PR's newest review by anyone but AutoCraft (a review, or a comment or reply in a thread, which GitHub gives a review
 * of its own) that no reading holds and no read sent at `head` will: neither one queued since, nor one still due, which reads later.
 * Undefined when a read is not owed.
 */
export function newerActivity(read: OutsideRead | null, own: (login: string) => boolean, head: string, effects: readonly EffectRow[], now: string): string | undefined {
  const newest = (read?.reviews ?? []).filter((r) => !own(r.author)).map((r) => r.at).sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1);
  if (newest === undefined || readCovers(read?.at ?? null, newest)) return undefined;
  const sent = effects.some(({ effect: e, state, nextAt, createdAt }) => e.kind === "outside-read" && e.head === head
    && (e.after === newest || readCovers(createdAt, newest) || (state === "pending" && nextAt <= now)));
  return sent ? undefined : newest;
}

/** Whether a fix-up changes no file for outside findings (TaskTrigger.outsideLast): their rounds are used up. */
export const outsideCapped = (counts: { rounds: number }): boolean => counts.rounds >= OUTSIDE_ROUNDS_MAX;

/**
 * Reads a pull request's open outside findings live (OUTSIDE_QUERY) and stores the reading at `head` (saveOutsideRead): `ok` with
 * the findings, or, when the read fails, the failures in a row at `head` with the error. When GitHub gives another head, nothing is
 * stored (`moved`, no failure counted): that head gets its own read. A read GitHub's rate limit held back is thrown, as `limits`
 * says (src/github/unsent.ts isRateLimited), and counts no failure; with `limits`, so is one in which it held back an author's access check.
 */
export async function readOutside(db: Db, q: Querier, item: ItemKey, head: string, at: string, limits?: (e: unknown) => boolean, check: CheckWrite = freshWrite): Promise<{ ok: true; open: OutsideRef[] } | { ok: false; failures: number; error: string; moved?: true }> {
  let pr: LivePr | null | undefined;
  try {
    const res = (await q.query(OUTSIDE_QUERY, { ...ghRepo(item.repo), number: item.number })) as { repository?: { pullRequest?: LivePr | null } | null } | null;
    pr = res?.repository?.pullRequest;
    if (!pr) throw new Error("the pull request was not returned");
  } catch (e) {
    if (limits?.(e)) throw e;
    const error = String((e as Error).message ?? e).replace(/\s+/g, " ").slice(0, 200);
    return { ok: false, failures: await saveOutsideRead(db, item, head, null, at), error };
  }
  if (pr.headRefOid && pr.headRefOid !== head) return { ok: false, failures: 0, error: `GitHub gave head ${pr.headRefOid.slice(0, 7)}, not ${head.slice(0, 7)}`, moved: true };
  const own = await ownLoginTest(db, item.repo);
  const held: string[] = [];
  const access = await outsideAccess(db, item.repo, pr, own, async (...of) => {
    const w = await check(...of);
    if ((w.kind === "unknown" || w.kind === "unread") && w.limited) held.push(w.why);
    return w;
  });
  if (limits && held.length) throw new Error(`GitHub's rate limit held back a write access check: ${held[0]}`);
  const open = openFindings(pr, own, access).map(refOnly);
  await saveOutsideRead(db, item, head, open, at);
  return { ok: true, open };
}

/** An outside finding without its text. */
const refOnly = (f: OutsideRef & { text?: string }): OutsideRef => {
  const { text: _, ...ref } = f;
  return ref;
};

/** The characters of a not-changed reason kept on the part and in the record. */
export const OUTSIDE_REASON_CHARS = 1000;
/** The characters of a follow-up's title and body, in the session's own words, that its part and issue take. */
export const OUTSIDE_TITLE_CHARS = 120;
export const OUTSIDE_BODY_CHARS = 4000;

/**
 * Whether an outside finding (GitHub id `id`, newest comment at `at`) is settled on the item: an outside part of it is being made
 * (planned), or was given its outcome since that comment. A planned part dropped as unconfirmed settles nothing.
 */
export const settledBy = (parts: readonly Part[]) => (id: string, at: string): boolean =>
  parts.some((p) => p.outside?.id === id && !(leftOut(p) && p.outside.unconfirmed === "again") && (p.state === "planned" || p.outside.at >= at));

/**
 * The outside findings fix task `task` lists. A task lists once: its first run reads them live, keeps those not settled on the item,
 * numbers them after every part and outside finding the item has had, and records them (none at all is recorded too); the numbers
 * go to the item first (ItemEvent `outside-listed`), so no part added while the task runs takes one, and a retry after a failed
 * record numbers past them. Every later run of the task, a try or a continuation of its session, lists what was recorded, so no run
 * adds a finding its session never saw; one whose author no longer counts is left out for good (stillCounted), and `revoked` says that the task's session may have been given it. The first run's read is also the PR's outside reading at the task's head (saveOutsideRead),
 * stored only while GitHub gives that head. Nothing here throws but the read of an earlier listing: a step that fails lists none and
 * gives `failed`, the infra failure it was. A failed read is recorded as an empty listing for a task with parts of its own, so its
 * later runs list none too; a task for outside findings alone (TaskTrigger.outsideOnly) records nothing, and its retry reads again.
 */
export async function listOutside(db: Db, task: Task, inputs: Pick<InputDeps, "item" | "parts">, at: string, begun = false): Promise<{ parts: OutsidePart[]; revoked?: true; failed?: { layer: InfraLayer; error: string } }> {
  const listed = await loadListedOutside(db, task.id);
  const head = task.headAtStart;
  const where = `${task.item.repo}#${task.item.number}`;
  if (listed) {
    const { parts, left, revoked } = await stillCounted(db, task.item.repo, listed, begun);
    if (left.length) await unlistOutside(db, task.id, task.item, left);
    return { parts, ...(revoked && { revoked: true as const }) };
  }
  const failed = (what: string, e: unknown, layer: InfraLayer): { parts: OutsidePart[]; failed: { layer: InfraLayer; error: string } } => {
    const error = `outside findings of ${where} ${what}: ${e instanceof Error ? e.message : String(e)}`;
    console.error(`core: ${error} (task ${task.id}; it lists none)`);
    return { parts: [], failed: { layer: infraLayerOf(e) ?? layer, error } };
  };
  const store = async (open: readonly OutsideRef[] | null): Promise<void> => {
    if (head) await saveOutsideRead(db, task.item, head, open, at).catch((e: unknown) => console.error(`core: outside reading of ${where} not stored for task ${task.id}: ${e instanceof Error ? e.message : String(e)}`));
  };
  let parts: Part[];
  try {
    parts = countedParts(await inputs.parts(db, task.item), at);
  } catch (e) {
    return failed("not listed", e, "database");
  }
  let found: Awaited<ReturnType<InputDeps["item"]>>;
  try {
    found = await inputs.item(db, task.item, { settled: settledBy(parts) });
  } catch (e) {
    await store(null);
    if (!task.trigger.outsideOnly) await insertListedOutside(db, task.id, task.item, [], at).catch((x: unknown) => console.error(`core: the empty outside listing of task ${task.id} was not recorded: ${x instanceof Error ? x.message : String(x)}`));
    return failed("not read", e, "github");
  }
  if (!found.head || found.head === head) await store((found.open ?? found.outside ?? []).map(refOnly));
  const outside = found.outside ?? [];
  try {
    const first = outside.length ? Math.max(0, ...parts.map((p) => p.n), await maxOutsideN(db, task.item)) + 1 : 0;
    const out = outside.map((f, i) => ({ ...f, n: first + i }));
    if (out.length) await emit(db, { item: task.item, at, key: `outside-listed:${task.id}`, kind: "outside-listed", taskId: task.id, n: out[out.length - 1]!.n });
    await insertListedOutside(db, task.id, task.item, out, at);
    return { parts: out };
  } catch (e) {
    return failed("not recorded", e, "database");
  }
}

const OUTCOME_WORDS: Record<string, OutsideOutcome["outcome"]> = { fixed: "fixed", "not-changed": "not-changed", "not changed": "not-changed", "not_changed": "not-changed", "follow-up": "follow-up", "follow up": "follow-up", followup: "follow-up" };

/**
 * The outcome the report gives each listed outside part ("outside": [{"n", "outcome", "reason", "severity", "lens", "title",
 * "body", "blocking"}]): fixed, not-changed (only with a reason, cut to OUTSIDE_REASON_CHARS) or follow-up (only with a title, its
 * issue's title in the session's words, and its body, or the reason when it gives none; the finding's own text is never filed); a
 * lens only when it is one of the review's lenses. "blocking" of a fixed one or a follow-up names its blocking class
 * (findingClassOf); a word that names none keeps it blocking with no class, and none or null makes it not blocking. A blocking one
 * has a title and body whatever its outcome: without a title of its own it takes outsideTitle's. A part with no readable outcome is
 * left out: it stays unsettled, and the next fix-up lists it again.
 */
export function outsideOutcomes(r: SessionReport, listed: readonly OutsidePart[]): OutsideOutcome[] {
  if (!listed.length || !Array.isArray(r.outside)) return [];
  const given = new Map<number, Record<string, unknown>>();
  for (const x of r.outside as unknown[]) {
    const o = x as Record<string, unknown> | null;
    if (o && typeof o === "object" && typeof o.n === "number" && !given.has(o.n)) given.set(o.n, o);
  }
  return listed.flatMap((p): OutsideOutcome[] => {
    const o = given.get(p.n);
    const word = typeof o?.outcome === "string" ? o.outcome.trim().toLowerCase() : "";
    const outcome = Object.hasOwn(OUTCOME_WORDS, word) ? OUTCOME_WORDS[word] : undefined;
    if (!o || !outcome) return [];
    const reason = typeof o.reason === "string" ? o.reason.replace(/\s+/g, " ").trim().slice(0, OUTSIDE_REASON_CHARS) : "";
    if (outcome === "not-changed" && !reason) return [];
    const lens = typeof o.lens === "string" && (REVIEW_LENSES as readonly string[]).includes(o.lens.trim().toLowerCase()) ? o.lens.trim().toLowerCase() : undefined;
    const severity = outcome === "follow-up" ? severityOf(o.severity) : undefined;
    const cls = outcome === "not-changed" ? null : o.blocking === true ? undefined : typeof o.blocking === "string" && o.blocking.trim() ? findingClassOf(o.blocking) : null;
    const blocking = cls === null ? {} : { blocking: true as const, ...(cls && { class: cls }) };
    const described = outcome === "follow-up" || cls !== null;
    const title = !described ? "" : (typeof o.title === "string" ? cutText(o.title.replace(/\s+/g, " ").trim(), OUTSIDE_TITLE_CHARS) : "") || (cls !== null ? outsideTitle(p) : "");
    if (described && !title) return [];
    const body = described ? cutText((typeof o.body === "string" ? o.body.trim() : "") || reason, OUTSIDE_BODY_CHARS) : "";
    return [{ ...p, outcome, ...(reason && { reason }), ...(severity && { severity }), ...(lens && outcome !== "not-changed" && { lens }), ...(title && { title }), ...(body && { body }), ...blocking }];
  });
}

/**
 * The findings a fix-up that pushed nothing confirmed as blocking the merge (TaskResult.outside), each as the follow-up it still is:
 * one the session fixed was fixed only in the change that was not pushed.
 */
export const unpushedBlockers = (outside: readonly OutsideOutcome[] | undefined): OutsideOutcome[] =>
  (outside ?? []).flatMap((o) => (o.blocking && o.outcome !== "not-changed" ? [{ ...o, outcome: "follow-up" as const }] : []));

const cutText = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/** The lines the run's summary ends with: each listed outside part and its outcome, so the item history shows every one. */
export function outsideSummary(listed: readonly OutsidePart[], outcomes: readonly OutsideOutcome[]): string {
  if (!listed.length) return "";
  const by = new Map(outcomes.map((o) => [o.n, o]));
  const lines = listed.map((p) => {
    const o = by.get(p.n);
    const what = !o ? "no outcome given; listed again at the next fix-up" : o.outcome === "not-changed" ? `not changed: ${o.reason}` : o.outcome === "follow-up" ? `follow-up: ${o.title}` : "fixed";
    return `- ${p.n} (${outsideTitle(p)}): ${what}`;
  });
  return `Outside findings:\n${lines.join("\n")}`;
}

/** Each outcome a report can give an outside part, for the prompt. */
export const OUTSIDE_OUTCOME_LIST = OUTSIDE_OUTCOMES.join(", ");
