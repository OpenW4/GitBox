// Writes the status comment of a started item (design 3.6, 7.3): the sender of the `status-comment` effect, and the pass that
// queues the effect for every started item whose rendered line differs from the posted one, first posts under the daily
// limit of the `pr-status` step. No timer: the pass runs when an item changed (the reducer's effects) and in the sweep. A comment written under the repo's grant, as the app; one deleted on
// GitHub is not posted again, and one showing the merged or closed line is final until the item is open and started again.
import type { Db } from "../db/index.ts";
import { guardRepo } from "../github/guard.ts";
import { countPendingFirstPosts, loadStatusRow, saveStatusComments, type StatusRow } from "../data/github/index.ts";
import { countAudit, loadRepoGuards, loadStageLimits, saveSettingsIfAbsent, setting, SETTINGS } from "../data/control/index.ts";
import { PR_STATUS_PER_DAY, PR_STATUS_STEP } from "./limit.ts";
import { loadItemRow, recentUnstarted, statusCandidates, type UnstartedScope } from "../data/item/index.ts";
import { enqueue } from "../effects/outbox.ts";
import type { Effect, EffectRow } from "../effects/contract.ts";
import { exec as realExec, type Exec } from "../github/exec.ts";
import { appSlug } from "../github/identity.ts";
import { mentionName, shownMention } from "../github/slugs.ts";
import { ghComment, ghEditComment, type Writer } from "../github/write.ts";
import { envVar } from "../env.ts";
import { AUTO_RULE, itemId, type ItemKey, type View } from "../item/contract.ts";
import { view, views } from "../item/view.ts";
import { statusText } from "./status.ts";

export const ACTOR = "pr-status";
type StatusEffect = Extract<Effect, { kind: "status-comment" }>;

const commentIdOf = (stdout: string): string | null => /#issuecomment-(\d+)/.exec(stdout)?.[1] ?? null;
const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim().slice(0, 200);
const hash = (s: string): string => {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
};

/** What the comment shows now for an item, from its view; null when the item has no row. */
export async function statusFor(db: Db, item: ItemKey, now?: string): Promise<ReturnType<typeof statusText> | null> {
  const v = await view(db, item, now ? { now } : {});
  return v ? await statusOf(db, v, now) : null;
}

async function statusOf(db: Db, v: View, _now?: string): Promise<ReturnType<typeof statusText>> {
  return statusWith(v, await shownSlug(db));
}

/** The name the comment tells people to type: one read for a whole pass. */
async function shownSlug(db: Db): Promise<string | null> {
  return shownMention(appSlug(), await mentionName(db));
}

const statusWith = (v: View, slug: string | null): ReturnType<typeof statusText> =>
  statusText(v, { slug, base: envVar("BASE_URL")?.replace(/\/+$/, "") || null });

/** Candidates whose views one call of `views` builds. */
const STATUS_CHUNK = 200;

/**
 * Queues a `status-comment` effect for each candidate item (src/data/item/index.ts statusCandidates: a posted comment that
 * is not final, or an open started item with none yet) whose line differs from the posted one; `o` narrows the candidates to
 * rows changed since a time or named items, or (`sweep`) to open started items and rows changed since their comment's last
 * write. Only candidates are rendered, their views built in batches. The key holds the line's hash, so a pass that runs
 * twice queues it once. Returns how many were queued.
 */
export async function queueStatusEffects(db: Db, at: string, o: { changedSince?: string; items?: readonly ItemKey[]; sweep?: boolean } = {}): Promise<number> {
  const edits: Effect[] = [];
  const firsts: { effect: Effect; person: boolean }[] = [];
  // First posts all count against the day's room: with none left, candidates without a comment are not rendered.
  const all = await statusCandidates(db, { ...o, unstarted: await unstartedScope(db, at) });
  const room = all.some((c) => c.line === null) ? await firstPostRoom(db, at) : 0;
  const candidates = room > 0 ? all : all.filter((c) => c.line !== null);
  const slug = candidates.length ? await shownSlug(db) : null;
  for (let i = 0; i < candidates.length; i += STATUS_CHUNK) {
    const part = candidates.slice(i, i + STATUS_CHUNK);
    const shown = await views(db, part.map((c) => c.item), { now: at });
    const guards = await loadRepoGuards(db, [...new Set(part.map((c) => c.item.repo))]);
    for (const { item, line } of part) {
      const v = shown.get(itemId(item));
      // Started: a person (or the automatic rule) gave it a goal, or it has a comment already. An item nobody started is
      // posted only in a repo that is On, with the pipeline on (the candidates hold no other).
      if (!v) continue;
      if (v.goal === null && line === null && !byPerson(v.people.startedBy) && !byPerson(v.people.approvedBy)) {
        const g = guards.get(v.item.repo);
        if (!g?.on || !g.pipelineOn) continue;
      }
      const s = statusWith(v, slug);
      if (line === s.line) continue;
      const person = byPerson(v.people.startedBy) || byPerson(v.people.approvedBy);
      // What the writer needs of the item goes with the comment, so the send reads no item state.
      const effect: Effect = {
        item, as: null, key: `status:${itemId(item)}:${hash(s.line)}`, kind: "status-comment", line: s.line, body: s.body,
        person, final: v.state === "merged" || v.state === "closed", issue: v.kind === "issue",
      };
      if (line === null) firsts.push({ effect, person });
      else edits.push(effect);
    }
  }
  // First posts within the day's limit, those of items a person started or approved first; the rest are queued by a later
  // pass (every item change and the sweep) once the day turns, the count is reset or the limit is raised.
  const effects = [...edits, ...[...firsts.filter((f) => f.person), ...firsts.filter((f) => !f.person)].slice(0, room).map((f) => f.effect)];
  // One write for all of them: on Postgres the writer lock is taken once, not once per effect.
  return effects.length ? (await db.write(() => enqueue(db, effects, at))).length : 0;
}

/**
 * Which unstarted items get a first comment: those opened after the first pass (its time is stored once) and the most
 * recently updated ones of each repo at that time (the backfill, its count a setting), stored with it.
 */
async function unstartedScope(db: Db, at: string): Promise<UnstartedScope> {
  let since = SETTINGS.statusUnstartedSince.read(await setting(db, SETTINGS.statusUnstartedSince.name));
  if (since === null) {
    // Written only if absent: two passes at once keep the first one's cut-off and backfill, and both read them back.
    const keep = await recentUnstarted(db, SETTINGS.statusBackfill.read(await setting(db, SETTINGS.statusBackfill.name)));
    await saveSettingsIfAbsent(db, [{ key: SETTINGS.statusUnstartedSince.name, value: at }, { key: SETTINGS.statusBackfillItems.name, value: JSON.stringify(keep.map((i) => [i.repo, i.number])) }], ACTOR);
    since = SETTINGS.statusUnstartedSince.read(await setting(db, SETTINGS.statusUnstartedSince.name)) ?? at;
  }
  const raw = SETTINGS.statusBackfillItems.read(await setting(db, SETTINGS.statusBackfillItems.name));
  let pairs: unknown = [];
  try { pairs = raw ? JSON.parse(raw) : []; } catch { /* no backfill */ }
  const backfill = Array.isArray(pairs) ? pairs.flatMap((p): ItemKey[] => (Array.isArray(p) && typeof p[0] === "string" && typeof p[1] === "number" ? [{ repo: p[0], number: p[1] }] : [])) : [];
  return { since, backfill };
}

/** How many first status comments may still be queued today: the `pr-status` limit less those posted today and those pending. */
async function firstPostRoom(db: Db, at: string): Promise<number> {
  const limit = (await loadStageLimits(db, { [PR_STATUS_STEP]: PR_STATUS_PER_DAY })).get(PR_STATUS_STEP);
  if (!limit || limit.perDay === null) return Number.POSITIVE_INFINITY;
  const day = `${at.slice(0, 10)}T00:00:00.000Z`;
  const since = limit.resetAt && limit.resetAt > day ? limit.resetAt : day;
  const [posted, pending] = await Promise.all([countAudit(db, { action: "pr-status-comment", since, not: { state: "failed" } }), countPendingFirstPosts(db)]);
  return Math.max(0, limit.perDay - posted - pending);
}

const byPerson = (login: string | null | undefined): boolean => !!login && login !== AUTO_RULE;

/**
 * What the write needs of the item, as the queue pass stored it in the effect: whether a person started or approved it, whether
 * the line is final (merged or closed), and whether it is an issue. A row queued before they were stored reads the item's row, and so
 * does a final one: the item may have been reopened since, and its comment must then be rendered again, not kept as final.
 */
async function statusFlagsOf(db: Db, e: StatusEffect): Promise<{ person: boolean; final: boolean; issue: boolean }> {
  if (e.person !== undefined && e.final === false && e.issue !== undefined) return { person: e.person, final: false, issue: e.issue };
  const it = await loadItemRow(db, e.item);
  const closed = it?.state === "merged" || it?.state === "closed";
  return {
    person: e.person ?? (byPerson(it?.started?.login) || byPerson(it?.approved?.login)),
    final: e.final === true ? !it || closed : (e.final ?? closed),
    issue: e.issue ?? it?.kind === "issue",
  };
}

/** The sender of the `status-comment` effect (install it with installEffectWriters): it writes the comment as the queue pass stored it. */
export async function writeStatusComment(db: Db, e: StatusEffect, row: EffectRow, o: { exec?: Exec; mint?: Writer["mint"]; now?: () => Date; runId?: string } = {}): Promise<{ commentId: string | null }> {
  const { repo, number } = e.item;
  const prev = await loadStatusRow(db, repo, number);
  // Deleted on GitHub (final with no comment id): never posted again.
  if (prev?.final && prev.comment_id === null && prev.line !== null) return { commentId: null };
  const at = (o.now?.() ?? new Date()).toISOString();
  const { person, final, issue } = await statusFlagsOf(db, e);
  // An item a person started or approved needs neither switch for its comment: their start is its approval. The automatic rule is not a person.
  const g = await guardRepo(db, repo, "status", "pipeline", undefined, { members: [{ ok: person }] });
  if ("refused" in g) throw new Error(g.refused);
  const w: Writer = { db, login: ACTOR, ...(o.mint ? { mint: o.mint } : {}) };
  const run = o.exec ?? realExec;
  const details = { run: o.runId ?? `effect:${row.id}`, line: e.line.split("\n")[0]! };
  const r = prev?.comment_id
    ? await ghEditComment(w, g, run, "pr-status-comment-edit", { repo, number, commentId: prev.comment_id }, { by: "fixed" }, e.body, details)
    : await ghComment(w, g, run, "pr-status-comment", { repo, number, pr: !issue }, { by: "fixed" }, e.body, details);
  if (r.code !== 0) {
    if (prev?.comment_id && /404|not found/i.test(`${r.stderr} ${r.stdout}`)) {
      // Deleted on GitHub: final with no comment id, never posted again on this item.
      await saveStatusComments(db, [{ ...(prev as StatusRow), comment_id: null, final: 1, failures: 0, retry_at: null, updated_at: at }]);
      return { commentId: null };
    }
    throw new Error(oneLine(r.stderr || r.stdout) || `exit code ${r.code}`);
  }
  const commentId = prev?.comment_id ?? commentIdOf(r.stdout);
  const base: StatusRow = prev ?? { repo, number, comment_id: null, author: null, line: null, steps: "[]", final: 0, failures: 0, retry_at: null, updated_at: at, pinged: null, ping_failures: 0 };
  await saveStatusComments(db, [{ ...base, comment_id: commentId, line: e.line, final: final ? 1 : 0, failures: 0, retry_at: null, updated_at: at }]);
  return { commentId };
}
