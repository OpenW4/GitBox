// The automatic review (the repo's Review switch): AutoCraft reviews a PR nobody started once, when it becomes ready for review
// (GitHub created it, or a sync saw a draft marked ready: ItemRow.readyAt) at or after the repo's Review switch went on, if its author is a writer on the
// repo, a trusted user of it or a listed contributor (whitelisted, or allowed by an operator), and no operator denied them. PRs already
// open when Review went on are reviewed only when marked ready again. The decision is the PR's `auto-review` event: the reducer takes
// it up as goal review started by the automatic rule's actor, or marks it skipped for its author, and either way marks the PR decided
// (ItemRow.autoReview), once. Later pushes get no automatic review (src/item/reduce.ts releases the PR at the first push after its
// review, and the automatic merge rule leaves it alone); a person's `review` reviews it again. A PR the automatic merge rule takes is
// the rule's, whose own review covers it. The sync that saw a PR become ready asks at once (emitAutoReviewSoon); the sweep and new
// classifications ask again, which covers a runner opting in, a classification settling and a permission read that failed.
import type { Db } from "../db/index.ts";
import { freshConfig, loadTrackedRepos, repoGates, SETTINGS } from "../data/control/index.ts";
import { reviewedPrs } from "../data/item/index.ts";
import { loadQuiet } from "../data/security/index.ts";
import { loadTrustedUsers } from "../data/access/index.ts";
import { classifyRun, loadSettled } from "../data/triage/index.ts";
import { freshWriters, ghPermission, type PermissionReader } from "../github/author-permission.ts";
import { ownLoginTest } from "../github/identity.ts";
import { isBotLogin } from "../github/bots.ts";
import type { SensitiveRead } from "../core/sensitive-read.ts";
import { tierKey, tiersOf } from "../whitelist.ts";
import { itemId, type ItemEvent, type ItemKey } from "./contract.ts";
import { emit } from "./events.ts";
import { loadFactsMany } from "./facts.ts";
import { idleOf, idlePrs, meetRule, readSensitive, type IdleCache, type IdlePr } from "./auto-rule.ts";

/** What the automatic review decided for the PRs due now: those it takes up, and those it skips for their author. */
export type AutoReviewPlan = { take: { item: ItemKey; head: string }[]; skip: ItemKey[] };

/** `permission`: how an author's write permission is read from GitHub; null: not read now (the sync's ask), so such PRs wait for the sweep. */
type Options = { repos?: string[]; items?: readonly ItemKey[]; idle?: IdleCache; permission?: PermissionReader | null; sensitive?: SensitiveRead; now?: string };

/**
 * The automatic review's decision for each PR due one: an idle PR nobody started and not decided before, never reviewed by AutoCraft,
 * that became ready for review at or after its repo's Review switch went on, in a tracked repo with Review on while the global switch
 * is on. PRs of AutoCraft's own, of bots and quiet (security) PRs are neither taken nor skipped. A PR waits (neither) while its
 * author's write permission has no fresh read, and, in a repo whose Merge switch is on, while its classification is still to come or
 * its head's sensitive-content check cannot be read: the automatic merge rule may take it, and its own review covers it. `items`
 * narrows the PRs to those; `idle` shares the idle PRs read with the automatic rule's pass.
 */
export async function autoReviewPlan(db: Db, o: Options = {}): Promise<AutoReviewPlan> {
  const plan: AutoReviewPlan = { take: [], skip: [] };
  if (!(await freshConfig(db, [SETTINGS.pipelineEnabled.name])).pipelineEnabled) return plan;
  const repos = o.repos ?? (o.items ? [...new Set(o.items.map((i) => i.repo))] : undefined);
  const tracked = await loadTrackedRepos(db, repos);
  const nowMs = Date.parse(o.now ?? new Date().toISOString());
  for (const t of [...tracked.values()].sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const gates = repoGates(t);
    // Only PRs ready after a recorded switch-on time: a repo whose Review has none reviews nothing on its own.
    const since = t.switchedAt;
    if (!gates.review || !since) continue;
    const idle = (o.items ? await idlePrs(db, t.name, o.items) : await idleOf(db, t.name, o.idle))
      .filter((p) => !p.autoReview && ((p.createdAt !== null && p.createdAt >= since) || (p.readyAt !== null && p.readyAt >= since)));
    if (!idle.length) continue;
    const reviewed = await reviewedPrs(db, idle.map((p) => p.item));
    const due = idle.filter((p) => !reviewed.has(itemId(p.item)));
    if (!due.length) continue;
    const [own, quiet] = await Promise.all([ownLoginTest(db, t.name), loadQuiet(db, due.map((p) => itemId(p.item)))]);
    const people = due.filter((p) => !own(p.author) && !isBotLogin(p.author) && p.authorType !== "Bot" && !quiet.has(itemId(p.item)));
    const authors = await eligibleAuthors(db, t.name, people, nowMs, o.permission === undefined ? ghPermission : o.permission);
    const eligible = people.filter((p) => authors.get(itemId(p.item)) === true);
    plan.skip.push(...people.filter((p) => authors.get(itemId(p.item)) === false).map((p) => p.item));
    plan.take.push(...(gates.merge ? await notTheRules(db, t.name, eligible, o.sensitive ?? readSensitive) : eligible).map((p) => ({ item: p.item, head: p.head })));
  }
  return plan;
}

/**
 * Whether each PR's author may have it reviewed automatically (true), may not (false), or is not known yet (absent: their write
 * permission has no fresh read). An operator's deny says no; a trusted user of the repo (by GitHub id) or a listed contributor (tier
 * whitelisted or allow) may; otherwise a writer (write, maintain or admin, read within a day: freshWriters) may.
 */
async function eligibleAuthors(db: Db, repo: string, prs: readonly IdlePr[], nowMs: number, read: PermissionReader | null): Promise<Map<string, boolean>> {
  const out = new Map<string, boolean>();
  if (!prs.length) return out;
  const [trusted, tiers] = await Promise.all([
    loadTrustedUsers(db, repo).then((us) => new Set(us.map((u) => u.githubId))),
    tiersOf(db, prs.map((p) => ({ login: p.author, id: p.authorId }))),
  ]);
  const rest: IdlePr[] = [];
  for (const p of prs) {
    const tier = tiers.get(tierKey({ login: p.author, id: p.authorId }));
    if (tier === "deny") out.set(itemId(p.item), false);
    else if ((p.authorId !== null && trusted.has(p.authorId)) || tier === "whitelisted" || tier === "allow") out.set(itemId(p.item), true);
    else rest.push(p);
  }
  const writers = await freshWriters(db, repo, rest.map((p) => ({ login: p.author, id: p.authorId })), read, nowMs);
  for (const p of rest) {
    const w = writers.get(p.author.toLowerCase());
    if (w !== undefined) out.set(itemId(p.item), w);
  }
  return out;
}

/**
 * The PRs of a repo whose Merge switch is on that the automatic merge rule leaves to the automatic review: those it does not take, and
 * those whose head has content a person looks at first, which it never takes. One whose classification is still to come, or whose
 * head's check cannot be read, waits.
 */
async function notTheRules(db: Db, repo: string, prs: readonly IdlePr[], read: SensitiveRead): Promise<IdlePr[]> {
  if (!prs.length) return [];
  const run = await classifyRun(db);
  const settled = run ? await loadSettled(db, prs.map((p) => p.item), run) : new Map();
  const known = prs.filter((p) => {
    const s = settled.get(itemId(p.item));
    return !run || (!!s && s.status !== "waiting" && s.status !== "unclassified");
  });
  const rule = new Set((await meetRule(db, repo, known, run)).map((p) => itemId(p.item)));
  const out: IdlePr[] = [];
  for (const p of known) {
    if (!rule.has(itemId(p.item))) { out.push(p); continue; }
    const reasons = await read(p.item.repo, p.item.number, p.head);
    if (Array.isArray(reasons) && reasons.length > 0) out.push(p);
  }
  return out;
}

/**
 * Sends each PR's `auto-review` event as autoReviewPlan decides: a skip at once, and a take while a ready opted-in Task Runner can
 * review it now (the reducer takes up nothing else, and a take it could not start leaves the PR undecided for the next ask). Nothing
 * while the core is off. Returns how many were sent.
 */
export async function emitAutoReview(db: Db, now: string, o: Options = {}): Promise<number> {
  if (!(await freshConfig(db, [SETTINGS.coreV2.name])).coreV2) return 0;
  const plan = await autoReviewPlan(db, { ...o, now });
  const facts = plan.take.length ? await loadFactsMany(db, plan.take.map((c) => c.item), now) : new Map();
  const ready = plan.take.filter((c) => facts.get(itemId(c.item))?.runner.review?.ready === true);
  const events: ItemEvent[] = [
    ...ready.map((c) => ({ item: c.item, at: now, kind: "auto-review" as const })),
    ...plan.skip.map((item) => ({ item, at: now, kind: "auto-review" as const, skipped: "author" as const })),
  ];
  if (events.length) await emit(db, ...events);
  return events.length;
}

/**
 * Asks emitAutoReview about the PRs a sync just saw become ready for review (an `opened` PR event or a marked-ready `draft-changed`),
 * once the sync's events are applied: after the commit in a write, without holding it up; at once (awaited) outside one. It reads
 * nothing from GitHub: a PR whose author's permission has no fresh read, and a failure, are left to the sweep, which asks again.
 */
export async function emitAutoReviewSoon(db: Db, events: readonly ItemEvent[]): Promise<void> {
  const items = [...new Map(events.filter((e) => (e.kind === "opened" && e.itemKind === "pr") || (e.kind === "draft-changed" && !e.draft)).map((e) => [itemId(e.item), e.item])).values()];
  if (!items.length) return;
  const ask = () => emitAutoReview(db, new Date().toISOString(), { items, permission: null }).catch((e: unknown) => (console.error(`automatic review: ${e instanceof Error ? e.message : String(e)}`), 0));
  if (db.inTransaction("write")) db.afterCommit(() => void ask());
  else await ask();
}
