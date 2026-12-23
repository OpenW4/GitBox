// Input/output handling for the classifiers: no I/O but the in-process owners cache, so tests can use fake data.
import { LABELS, type Label } from "./rules.ts";
import { wholeReplyJson } from "../core/reply-json.ts";
import { keyRefOf, shownRef, writtenRepo } from "../owners.ts";

export type Item = {
  repo: string; number: number; kind: "pr" | "issue";
  title: string; body: string;
  lines_changed: number | null; files_changed: number | null;
  author_association: string | null;
};

export type Verdict = {
  ref: string; type_label: Label; security: boolean; needs_decision: boolean;
  reason: string; probs: string | null;
};

export const BODY_LIMIT = 4000;

/** The item's stored `key#n`. A prompt shows shownRef instead, and an answer's ref is read back with answerRef. */
export function refOf(i: { repo: string; number: number }): string {
  return `${i.repo}#${i.number}`;
}

/** The stored ref of the item a model's answer names with its shown ref (keyRefOf), or "" when it names none. */
export const answerRef = (ref: unknown): string => keyRefOf(String(ref ?? "")) ?? "";

/** The item a written `owner/name#n` or bare `name#n` names (writtenRepo's rules), or null. */
export function parseRef(line: string): { repo: string; number: number } | null {
  const m = /^(?:([A-Za-z0-9._-]+)\/)?([A-Za-z0-9._-]+)#(\d+)$/.exec(line.trim());
  const repo = m && writtenRepo(m[1] ?? null, m[2]!);
  return m && repo ? { repo, number: Number(m[3]) } : null;
}

export function itemInput(i: Item): Record<string, unknown> {
  const o: Record<string, unknown> = {
    ref: shownRef(i.repo, i.number), kind: i.kind === "pr" ? "pull request" : "issue",
    title: i.title, body: (i.body ?? "").slice(0, BODY_LIMIT),
    author_association: i.author_association,
  };
  if (i.kind === "pr") { o.lines_changed = i.lines_changed; o.files_changed = i.files_changed; }
  return o;
}

const isLabel = (v: unknown): v is Label => typeof v === "string" && (LABELS as readonly string[]).includes(v);

/** Pulls the JSON array out of a model reply (code fences and prose around it are tolerated). */
export function parseHaikuReply(text: string, refs: string[]): { verdicts: Verdict[]; missing: string[] } {
  const arr = wholeReplyJson(text);
  const verdicts: Verdict[] = [];
  const seen = new Set<string>();
  if (Array.isArray(arr)) {
    for (const o of arr as Record<string, unknown>[]) {
      if (!o || typeof o !== "object") continue;
      const ref = answerRef(o.ref);
      if (!refs.includes(ref) || seen.has(ref)) continue;
      if (!isLabel(o.type_label) || typeof o.security !== "boolean" || typeof o.needs_decision !== "boolean") continue;
      seen.add(ref);
      verdicts.push({
        ref, type_label: o.type_label, security: o.security, needs_decision: o.needs_decision,
        reason: String(o.reason ?? "").slice(0, 200), probs: null,
      });
    }
  }
  return { verdicts, missing: refs.filter((r) => !seen.has(r)) };
}

export type JevAnswers = {
  type?: { choice?: string; confidence?: number; probabilities?: Record<string, number> };
  security?: { noul?: number };
  needs_decision?: { noul?: number };
};

/** Jev's yes/no flags: yes from the flag's own threshold, no below JEV_FLAG_NO, unsure in between (Haiku decides). */
export const JEV_SECURITY_YES = 0.9;
export const JEV_NEEDS_DECISION_YES = 0.8;
export const JEV_FLAG_NO = 0.3;

export type FlagBand = "yes" | "no" | "unsure";

export const flagBand = (p: number, yesMin: number): FlagBand => (p >= yesMin ? "yes" : p < JEV_FLAG_NO ? "no" : "unsure");

export function jevVerdict(ref: string, a: JevAnswers): Verdict | null {
  const t = a.type;
  if (!t || !isLabel(t.choice) || typeof a.security?.noul !== "number" || typeof a.needs_decision?.noul !== "number") return null;
  const top = t.probabilities?.[t.choice] ?? t.confidence ?? 0;
  const probs = { type: t.probabilities ?? {}, top, security: a.security.noul, needs_decision: a.needs_decision.noul };
  return {
    ref, type_label: t.choice, security: flagBand(a.security.noul, JEV_SECURITY_YES) === "yes", needs_decision: flagBand(a.needs_decision.noul, JEV_NEEDS_DECISION_YES) === "yes",
    reason: `${t.choice} ${top.toFixed(2)}; security ${a.security.noul.toFixed(2)}; needs decision ${a.needs_decision.noul.toFixed(2)}`,
    probs: JSON.stringify(probs),
  };
}

export function flagsOf(v: { security: boolean; needs_decision: boolean }): string {
  const f: string[] = [];
  if (v.security) f.push("security");
  if (v.needs_decision) f.push("needs decision");
  return JSON.stringify(f);
}

/** `sure` is null when the reply carried no sure field (evaluation runs ignore it). */
export type Referee = { ref: string; type_label: Label; why: string; sure: boolean | null };

export function parseRefereeReply(text: string, refs: string[]): Referee[] {
  const arr = wholeReplyJson(text);
  if (!Array.isArray(arr)) return [];
  const out: Referee[] = [];
  for (const o of arr as Record<string, unknown>[]) {
    const ref = o && typeof o === "object" ? answerRef(o.ref) : "";
    if (ref && refs.includes(ref) && isLabel(o.type_label) && !out.some((x) => x.ref === ref))
      out.push({ ref, type_label: o.type_label, why: String(o.why ?? "").slice(0, 300), sure: typeof o.sure === "boolean" ? o.sure : null });
  }
  return out;
}
