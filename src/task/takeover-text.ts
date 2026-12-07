// The review takeover's pure parts (src/task/takeover.ts): when a standing changes-requested review comes due, what already ran for
// it, the session's instruction made from the requested changes, the two model readings' inputs and replies (prompts
// takeover.classify and takeover.proof), and the dismissal message. No imports with side effects, so the facts, next(), the
// reducer and the prompt registry use it.
import type { StandingReview } from "../item/contract.ts";
import { INFRA_BACKOFF_MS, type Task, type TakeoverPoint } from "./contract.ts";
import { wholeReplyJson } from "../core/reply-json.ts";

const HOUR_MS = 3_600_000;

/** A branch at least this many commits behind the default branch is updated before the takeover's session (src/task/kinds/update.ts). */
export const TAKEOVER_BEHIND_COMMITS = 50;
/** The most requested changes one takeover takes; a review that asks for more is left to a person (an objection). */
export const TAKEOVER_POINTS_MAX = 20;

/** When the takeover of reviews whose clock is `clock` comes due: `hours` later; null without a clock or with the setting at 0. */
export function takeoverAtOf(clock: string | null | undefined, hours: number): string | null {
  if (!clock || !(hours > 0)) return null;
  const at = Date.parse(clock);
  return Number.isFinite(at) ? new Date(at + hours * HOUR_MS).toISOString() : null;
}

const idsOf = (reviews: readonly Pick<StandingReview, "id">[]): string => reviews.map((r) => r.id).sort().join(",");

/** Whether a task's trigger is the takeover of these reviews at this clock. */
export function sameTakeover(trigger: Task["trigger"], reviews: readonly StandingReview[], clock: string | null | undefined): boolean {
  const t = trigger.takeover;
  return !!t && !!clock && t.clock === clock && idsOf(t.reviews) === idsOf(reviews);
}

/**
 * What ran for the takeover of `reviews` at `clock` (MergeFacts.changesRequested.takeover): its update of the branch, and the
 * takeover task, each counted once ended. Author activity moves the clock, so a later takeover starts afresh. A takeover whose
 * newest ended `do` had its proof stopped by a layer's failure (TakeoverResult.infra), or was a proof-only retry that ended at the
 * infra bound (`cannot` infra-repeats: its question holds the item until another try is due), has not run: `proof` names the task
 * whose session the proof is of, the commit and points it was to prove, and when its proof-only retry is due (INFRA_BACKOFF_MS
 * after the newest one ended).
 */
export function takeoverRan(tasks: readonly Pick<Task, "id" | "kind" | "trigger" | "state" | "result" | "endedAt">[], reviews: readonly StandingReview[], clock: string | null): TakeoverRan {
  const ended = tasks.filter((t) => t.state === "done" && sameTakeover(t.trigger, reviews, clock));
  const dos = ended.filter((t) => t.kind === "do" && t.trigger.preset === "takeover");
  const updated = ended.some((t) => t.kind === "update");
  const newest = dos.reduce<(typeof dos)[number] | null>((a, t) => (!a || (t.endedAt ?? "") > (a.endedAt ?? "") || ((t.endedAt ?? "") === (a.endedAt ?? "") && t.id > a.id) ? t : a), null);
  const tk = newest?.result?.takeover;
  const end = newest?.endedAt ? Date.parse(newest.endedAt) : NaN;
  const unproven = tk?.infra && tk.commit
    ? { taskId: newest!.id, commit: tk.commit, points: tk.points.map((p) => p.text) }
    : newest?.result?.cannot?.rule === "infra-repeats" ? newest.trigger.takeover?.proof : undefined;
  if (unproven && Number.isFinite(end)) return { updated, ran: false, proof: { ...unproven, at: new Date(end + INFRA_BACKOFF_MS[0]!).toISOString() } };
  return { updated, ran: dos.length > 0 };
}

/** What ran for a takeover (takeoverRan). */
export type TakeoverRan = { updated: boolean; ran: boolean; proof?: { taskId: number; commit: string; points: string[]; at: string } };

/** The reviewers of a takeover, as its texts name them. */
export const reviewersOf = (reviews: readonly Pick<StandingReview, "login">[]): string => [...new Set(reviews.map((r) => r.login))].join(", ");

/** The first line of a takeover task's instruction, before its points are read; the harness replaces it with the points. */
export const takeoverText = (reviews: readonly Pick<StandingReview, "login">[]): string =>
  `Make the changes ${reviewersOf(reviews)} requested in their standing review.`;

/** The session's instruction: the requested changes, numbered, which the push check also judges the change against. */
export function takeoverInstruction(reviews: readonly Pick<StandingReview, "login">[], points: readonly string[]): string {
  return [
    `Make the changes ${reviewersOf(reviews)} requested in their review of this pull request, and nothing else:`,
    ...points.map((p, i) => `${i + 1}. ${p}`),
  ].join("\n");
}

// ---- the classification (takeover.classify) ----------------------------------------------------------------------------------

/** One review as the classification and the session read it: its body and the reviewer's unresolved threads. */
export type TakeoverReviewInput = { reviewer: string; body: string; threads: { path: string; line: number | null; outdated: boolean; comments: { author: string; body: string }[] }[] };
/** The classification's input: the pull request, and the standing reviews. */
export type TakeoverClassifyInput = { ref: string; title: string; reviews: TakeoverReviewInput[] };
/** How the classification read the reviews: concrete changes, numbered, or an objection to the scope or design. */
export type TakeoverClass = { kind: "changes"; points: string[] } | { kind: "objection"; why: string };

/** A review body or comment cut for a prompt. */
const BODY_MAX = 6_000;
const cut = (s: string, n = BODY_MAX): string => (s.length > n ? `${s.slice(0, n)}\n[cut at ${n} characters]` : s);

/** The classification's input as its prompt shows it: JSON with `<` escaped, so no text closes the block. */
export const takeoverClassifyValue = (c: TakeoverClassifyInput): string =>
  JSON.stringify({
    ref: c.ref, title: c.title,
    reviews: c.reviews.map((r) => ({ ...r, body: cut(r.body), threads: r.threads.map((t) => ({ ...t, comments: t.comments.map((x) => ({ ...x, body: cut(x.body, 2_000) })) })) })),
  }, null, 1).replace(/</g, "\\u003c");

const oneLine = (s: string, n: number): string => s.replace(/\s+/g, " ").trim().slice(0, n);

/** The classification's reply read; null when it is no answer (not one object, an unknown kind, changes with no point). */
export function readClassification(text: string): TakeoverClass | null {
  const v = wholeReplyJson(text) as { kind?: unknown; points?: unknown; why?: unknown } | null;
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  if (v.kind === "objection") {
    const why = typeof v.why === "string" ? oneLine(v.why, 600) : "";
    return why ? { kind: "objection", why } : null;
  }
  if (v.kind !== "changes" || !Array.isArray(v.points)) return null;
  const points = v.points.flatMap((p) => (typeof p === "string" && p.trim() ? [oneLine(p, 1_000)] : []));
  if (!points.length) return null;
  // More than a takeover makes on its own is the reviewer's to agree with the author.
  if (points.length > TAKEOVER_POINTS_MAX) return { kind: "objection", why: `the review asks for ${points.length} changes, more than AutoCraft makes on its own` };
  return { kind: "changes", points };
}

// ---- the proof (takeover.proof) -------------------------------------------------------------------------------------------

/** The proof's input: the pull request, the requested changes, numbered, and the diff from the reviewed commit to the head. */
export type TakeoverProofInput = { ref: string; head: string; points: string[]; diff: string };
/** The most of the diff the proof's prompt shows. */
export const PROOF_DIFF_CAP = 150_000;

/** The proof's input as its prompt shows it. */
export const takeoverProofValue = (c: TakeoverProofInput): string => {
  const diff = c.diff.length > PROOF_DIFF_CAP ? `${c.diff.slice(0, PROOF_DIFF_CAP)}\n[cut at ${PROOF_DIFF_CAP} characters]` : c.diff;
  return JSON.stringify({ ref: c.ref, head: c.head, points: c.points.map((text, i) => ({ n: i + 1, text })), diff }, null, 1).replace(/</g, "\\u003c");
};

/**
 * The proof's reply read as one verdict per point, in order; null when it is no answer (not one object, or a point missing). A
 * point counts as proven only with at least one place of evidence; the harness then checks each place exists at the head.
 */
export function readProof(text: string, n: number): TakeoverPoint[] | null {
  const v = wholeReplyJson(text) as { points?: unknown } | null;
  if (!v || typeof v !== "object" || Array.isArray(v) || !Array.isArray(v.points)) return null;
  const byN = new Map<number, TakeoverPoint>();
  for (const x of v.points as unknown[]) {
    const o = x as Record<string, unknown> | null;
    if (!o || typeof o !== "object" || typeof o.n !== "number" || !Number.isInteger(o.n) || o.n < 1 || o.n > n || byN.has(o.n)) continue;
    const evidence = (Array.isArray(o.evidence) ? o.evidence : []).flatMap((e) => {
      const p = e as Record<string, unknown> | null;
      const path = p && typeof p.path === "string" ? p.path.trim().replace(/^\.?\//, "") : "";
      const line = p && typeof p.line === "number" && Number.isInteger(p.line) && p.line > 0 ? p.line : 0;
      return path && line ? [{ path, line }] : [];
    }).slice(0, 10);
    const why = typeof o.why === "string" ? oneLine(o.why, 600) : undefined;
    byN.set(o.n, { text: "", proven: o.proven === true && evidence.length > 0, evidence, ...(why && { why }) });
  }
  if (byN.size !== n) return null;
  return [...byN.entries()].sort((a, b) => a[0] - b[0]).map(([, p]) => p);
}

// ---- the dismissal ------------------------------------------------------------------------------------------------------

/**
 * The message a proven takeover dismisses a review with: the reviewer's bare mention next to each change they asked for and where
 * it was made, and the commit that holds them.
 */
export function dismissMessage(reviewer: string, points: readonly TakeoverPoint[], commit: string): string {
  const where = (p: TakeoverPoint): string => p.evidence.map((e) => `${e.path}:${e.line}`).join(", ");
  return [
    `@${reviewer} AutoCraft made the changes requested in this review at ${commit}:`,
    "",
    ...points.map((p, i) => `${i + 1}. ${oneLine(p.text, 300)} (${where(p)})`),
    "",
    "Each change was checked at that commit, so the review is dismissed. Request changes again if something is still missing.",
  ].join("\n");
}
