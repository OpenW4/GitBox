// Before a follow-up issue is filed (src/effects/writers.ts openIssue): the open follow-up and self-evaluation issues of its repo
// that name the same file, and whether one of them is the same defect. Jev reads the pair first; where Jev is unsure or
// unavailable, Haiku does, on any Task Runner. A pair neither could read counts as different, so the follow-up is filed.
import { NoTakerError, WaitLimitError } from "../agents/call.ts";
import { NO_VALID_ANSWER, runModelStep, type ClaudeStep, type JevStep } from "../agents/step.ts";
import { openIssuesNaming } from "../data/mirror/index.ts";
import type { Db } from "../db/index.ts";
import { EVAL_LABEL } from "../eval/template.ts";
import { ownLoginTest } from "../github/identity.ts";
import { jevRequestOf } from "../prompts/index.ts";
import { followUpDupeState, jevSameDefect, parseFollowUpDupeReply, type FollowUpDupeAsk } from "./followup-dupe-ask.ts";
import { FOLLOWUP_LABEL } from "./followup-template.ts";

/** Open issues of the same file one follow-up is compared with, newest first. */
export const SAME_FILE_ISSUES_MAX = 5;
/** How long the Haiku call waits for a Task Runner to take it. */
const TAKE_WAIT_MS = 15_000;

/** What one reader gave: same (true) or not (false), `unsure` when it read the pair and gave no sure answer, `unread` when it could not read it. */
export type DupeReading = boolean | "unsure" | "unread";

/** The two readings; tests replace them. */
export type FollowUpDupeJudge = {
  jev: (db: Db, a: FollowUpDupeAsk) => Promise<DupeReading>;
  haiku: (db: Db, a: FollowUpDupeAsk) => Promise<DupeReading>;
};

const JEV_STEP: JevStep<FollowUpDupeAsk, boolean> = {
  provider: "jev", id: "followup.dupe.jev",
  request: (a) => ({ item: { ref: `${a.repo}#${a.issue.number}` }, body: JSON.stringify({ ...jevRequestOf("followup.dupe.jev"), state: followUpDupeState(a) }) }),
  parse: (answers, _a, ctx) => {
    const v = ctx.code === 0 ? jevSameDefect(answers) : undefined;
    return v === undefined ? null : { value: v };
  },
};
const HAIKU_STEP: ClaudeStep<FollowUpDupeAsk, boolean> = {
  provider: "claude", id: "followup.dupe.haiku",
  toPrompt: (a) => [a],
  parse: async (text) => {
    const r = parseFollowUpDupeReply(text);
    return r ? { value: r.same } : null;
  },
};

const missed = (error: string): "unsure" | "unread" => (error === NO_VALID_ANSWER ? "unsure" : "unread");

export const modelFollowUpDupeJudge: Readonly<FollowUpDupeJudge> = {
  jev: async (db, a) => {
    const r = await runModelStep(db, JEV_STEP, a);
    return r.ok ? r.value : missed(r.error);
  },
  haiku: async (db, a) => {
    const r = await runModelStep(db, HAIKU_STEP, a, { maxWaitMs: TAKE_WAIT_MS }).catch((e: unknown) => {
      if (e instanceof NoTakerError || e instanceof WaitLimitError) return null;
      throw e;
    });
    if (r?.ok) return r.value;
    return r && missed(r.error) === "unsure" ? "unsure" : "unread";
  },
};

/** Whether the pair is one defect: Jev's sure answer, else Haiku's; anything neither could answer is no. A failed call is no. */
export async function sameDefect(db: Db, a: FollowUpDupeAsk, judge: FollowUpDupeJudge = modelFollowUpDupeJudge): Promise<boolean> {
  try {
    const j = await judge.jev(db, a);
    if (typeof j === "boolean") return j;
    const h = await judge.haiku(db, a);
    return h === true;
  } catch (e) {
    console.error(`follow-ups: comparing a follow-up with ${a.repo}#${a.issue.number} failed: ${String((e as Error)?.message ?? e).slice(0, 200)}; it is filed`);
    return false;
  }
}

/** Whether `body` names `file` as a follow-up's Location does: `` `file` `` or `` `file:line` ``. */
export const namesFile = (body: string, file: string): boolean => body.includes(`\`${file}\``) || body.includes(`\`${file}:`);

/**
 * The open issues of `repo` a follow-up of `file` may duplicate, newest first, at most SAME_FILE_ISSUES_MAX: those that name the
 * file and are follow-ups (labelled as such, or filed by one of AutoCraft's own logins as a follow-up) or self-evaluation issues.
 */
export async function sameFileIssues(db: Db, repo: string, file: string): Promise<{ number: number; title: string; body: string }[]> {
  const isOwn = await ownLoginTest(db, repo);
  const rows = await openIssuesNaming(db, repo, file, 50);
  return rows.filter((r) => namesFile(r.body, file)
    && (r.labels.includes(FOLLOWUP_LABEL.name) || r.labels.includes(EVAL_LABEL.name) || (isOwn(r.author) && /^Follow-up to /m.test(r.body))))
    .slice(0, SAME_FILE_ISSUES_MAX).map((r) => ({ number: r.number, title: r.title, body: r.body }));
}
