// Reassigning an open decision (a question) to another person. A question's inbox names who it is shown to (src/item/questions.ts):
// reassigning sets the inbox to the new assignee alone, so their decisions count and board take it, and the old assignee's drop.
// Every surface calls reassignDecision (the dashboard, the MCP tool and the Discord panel); the rule is stated once, here.
//
// Who may reassign: someone who may write to the repository (as for answering), and either the question's current assignee (a
// login in its inbox) or an operator or maintainer. The new assignee must have write access to the repository and a role above
// viewer, so they can answer. Answering is unchanged by a reassignment: anyone who may write to the repository still may answer,
// the old assignee included; a reassignment moves the question, it does not take the answer away. The move is audited
// (`decision-reassign`: the item, the question, and who it was and is now shown to).
import type { Db } from "../db/index.ts";
import { addAudit } from "../data/control/index.ts";
import { listAccess } from "../data/access/index.ts";
import { addNotes, loadQuestion, moveOpenQuestion, withWriteAccess } from "../data/item/index.ts";
import { t } from "../i18n/index.ts";
import type { ItemKey, Question } from "./contract.ts";

export const REASSIGN_AUDIT = "decision-reassign";

/** Who acts: the login, its role, and whether it may write to a repository (the same check as answering). */
export type Reassigner = { login: string; role: string; canWrite(repo: string): Promise<boolean> };

export type ReassignResult =
  | { ok: true; question: Question; from: string[]; to: string; line: string }
  | { ok: false; code: "not-found" | "not-open" | "no-write-access" | "not-yours" | "not-candidate" | "same" | "raced"; line: string };

const ref = (k: ItemKey): string => `${k.repo}#${k.number}`;
const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/**
 * The logins a decision on `repo` may be reassigned to: the access list's people above viewer who may write to it, by their own
 * spelling. Empty when none may (or the repository has no such people).
 */
export async function reassignCandidates(db: Db, repo: string): Promise<string[]> {
  const logins = (await listAccess(db)).filter((a) => a.role !== "viewer").map((a) => a.login);
  return logins.length ? await withWriteAccess(db, repo, logins) : [];
}

/**
 * Moves the open question `questionId` of `item` to `to`. The question must be open on that item, and its inbox is written only
 * when it still holds what it held when it was read (moveOpenQuestion). Audited in the same write.
 */
export async function reassignDecision(db: Db, o: { item: ItemKey; questionId: number; to: string; by: Reassigner; at: string }): Promise<ReassignResult> {
  const q = await loadQuestion(db, o.questionId);
  if (!q || q.item.repo !== o.item.repo || q.item.number !== o.item.number) {
    return { ok: false, code: "not-found", line: t("{ref} has no decision of that id.", { ref: ref(o.item) }) };
  }
  if (q.state !== "open") return { ok: false, code: "not-open", line: t("The decision on {ref} is not open.", { ref: ref(o.item) }) };
  if (!(await o.by.canWrite(o.item.repo))) {
    return { ok: false, code: "no-write-access", line: t("You may not write to {repo}, so you cannot reassign its decisions.", { repo: o.item.repo }) };
  }
  const assignee = q.inbox.some((l) => same(l, o.by.login));
  if (!assignee && o.by.role !== "operator" && o.by.role !== "maintainer") {
    return { ok: false, code: "not-yours", line: t("Only the decision's assignee, an operator or a maintainer can reassign it.") };
  }
  const [who] = await withWriteAccess(db, o.item.repo, [o.to]);
  if (!who) {
    return { ok: false, code: "not-candidate", line: t("{login} may not answer for {repo}: they need write access and a role above viewer.", { login: o.to, repo: o.item.repo }) };
  }
  if (q.inbox.length === 1 && same(q.inbox[0]!, who)) {
    return { ok: false, code: "same", line: t("{ref} is already with {login}.", { ref: ref(o.item), login: who }) };
  }
  const moved = await db.write(async () => {
    if (!(await moveOpenQuestion(db, q.id, q.inbox, [who]))) return false;
    await addAudit(db, [{ login: o.by.login, action: REASSIGN_AUDIT, target: ref(o.item), at: o.at, details: { item: ref(o.item), question: q.id, from: q.inbox, to: who } }]);
    return true;
  });
  if (!moved) return { ok: false, code: "raced", line: t("The decision on {ref} changed while it was reassigned; nothing was moved.", { ref: ref(o.item) }) };
  // The new assignee also gets a note (src/data/item/notes.ts): it shows under Notes to you on their Home, where the move is otherwise
  // only the decision in their list.
  await addNotes(db, { item: o.item, from: o.by.login, to: [who], text: t("{login} moved the decision on {ref} to you.", { login: o.by.login, ref: ref(o.item) }), at: o.at });
  return { ok: true, question: { ...q, inbox: [who] }, from: q.inbox, to: who, line: t("{ref} is now with {login}.", { ref: ref(o.item), login: who }) };
}
