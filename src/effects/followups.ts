// After the merge (design 4.5): follow-up issues for listed parts, the post-merge review trigger, and the automatic fix of
// a classed blocking post-merge finding on the original approver's runner. Follow-ups never hold a merge, nor pause the
// repo's merges: they are effects of a merged item, and nothing in next() reads them. T2.12.
import { loadMainFixApprovals, loadRepoGuards, loadTrackedRepos, readConfig, SETTINGS } from "../data/control/index.ts";
import { effectsOf, ensureItemRow, eventApplied, loadItemRow } from "../data/item/index.ts";
import { followUpRows } from "../data/effects/index.ts";
import { tasksOf } from "../data/task/index.ts";
import type { Db } from "../db/index.ts";
import { emit } from "../item/events.ts";
import { AUTO_RULE, itemId, type ItemKey, type ItemRow, type Part } from "../item/contract.ts";
import { pipelineLogin } from "../github/pipeline-account.ts";
import { listQuietPrs, loadQuiet } from "../data/security/index.ts";
import { gateRepo } from "../github/guard.ts";
import { loadRepos, openIssueTitles } from "../data/mirror/index.ts";
import { knownOwner } from "../owners.ts";
import { classless, classTitle, classVariants, issueBody, issueTitle, isNamedClass, locationOf, refusal } from "./followup-template.ts";
import { FINDING_CLASSES, severityOf, type FindingClass, type FollowUp, type Severity, type TaskResult } from "../task/contract.ts";
import type { Effect, EffectRow } from "./contract.ts";

/** A quiet pull request (a security fix whose advisory is not published): nothing public is said about it, so no follow-up is filed and no post-merge review runs. */
const quiet = async (db: Db, item: ItemKey): Promise<boolean> => (await loadQuiet(db, [`${item.repo}#${item.number}`])).size > 0;

/**
 * The classes whose follow-up AutoCraft implements by itself (onPostMergeFinding): every class. No post-merge finding pauses the
 * repo's merges; a blocking finding with no class is filed only.
 */
export const FIXED_BY_AUTOCRAFT: ReadonlySet<FindingClass> = new Set(FINDING_CLASSES);

/** The files of a follow-up for changed files a review did not read that it lists by name; the rest are counted. */
const UNCOVERED_LISTED = 100;

/** The follow-up for changed files a review of `item` (at `head`, when known) did not read. */
export function uncoveredFollowUp(item: ItemKey, head: string | null, files: readonly string[]): FollowUp {
  const more = files.length - UNCOVERED_LISTED;
  const at = head ? ` at ${head.slice(0, 7)}` : "";
  return {
    title: `Review the files of #${item.number} its automatic review did not read`,
    body: [`The review${at} did not read these changed files:`, "", ...files.slice(0, UNCOVERED_LISTED).map((f) => `- \`${f.replace(/`/g, "")}\``), ...(more > 0 ? [`- and ${more} more`] : [])].join("\n"),
  };
}

/** Words that change no finding's meaning; negations stay. */
const FILLER = new Set(["a", "an", "the", "is", "are", "was", "be", "it", "its", "of", "by", "in", "on", "to", "for", "and", "from", "with", "at", "this", "that"]);

/**
 * One finding's identity within an item: its title in lower case, punctuation and filler words dropped. Several tries of one
 * step each report the same finding, worded alike; they are filed once.
 */
export function findingKey(title: string): string {
  const words = title.normalize("NFKC").toLowerCase().split(/[^\p{L}\p{N}_]+/u).filter(Boolean);
  const kept = words.filter((w) => !FILLER.has(w));
  return (kept.length ? kept : words).join(" ");
}

type IssueEffect = Extract<Effect, { kind: "open-issue" }>;

/** Lines apart within which two findings in one file of one item are the same finding. */
export const SAME_PLACE_LINES = 20;

/** Where a follow-up points: its file and line, or for an effect stored before they were kept, its body's Location line. */
export function placeOf(e: IssueEffect): { file: string; line: number | null } | null {
  return e.file ? { file: e.file, line: e.line ?? null } : locationOf(e.body);
}

/** Whether two places are one: the same file, and lines at most SAME_PLACE_LINES apart (or neither has a line). */
function samePlace(a: { file: string; line: number | null }, b: { file: string; line: number | null }): boolean {
  if (a.file !== b.file) return false;
  if (a.line === null || b.line === null) return a.line === b.line;
  return Math.abs(a.line - b.line) <= SAME_PLACE_LINES;
}

const SEVERITY_RANK: Record<Severity, number> = { high: 0, medium: 1, low: 2 };

/** A follow-up's rank, lowest first: a blocking finding as high, one without a severity as medium. */
export const severityRank = (e: IssueEffect): number => (e.blocking || e.regression ? 0 : SEVERITY_RANK[e.severity ?? "medium"]);

/** A low finding or follow-up as the item's history line notes it instead of filing it. */
const lowNote = (title: string, file: string | null, line: number | null): string => `${title}${file ? ` (${file}${line ? `:${line}` : ""})` : ""}`;

/**
 * Drops the follow-ups already filed: one whose finding an earlier issue effect of the item has (other than its own key, which
 * the outbox drops anyway; a failed write filed nothing), or whose title an open issue of the repo has. Also one that points
 * to the same place (samePlace) as an earlier issue effect of the item, as one of `filed` (effects filed beside these, which
 * are kept), or as another of `effects` that goes first: a listed part first, then the higher severity, then the earlier one.
 */
async function notFiled(db: Db, item: ItemKey, effects: IssueEffect[], filedBeside: readonly IssueEffect[] = []): Promise<IssueEffect[]> {
  if (!effects.length) return effects;
  const filed = new Map<string, (string | null)[]>();
  const places: { key: string | null; at: { file: string; line: number | null } }[] = [];
  for (const r of await effectsOf(db, item)) {
    if (r.effect.kind !== "open-issue" || r.state === "failed") continue;
    const k = findingKey(classless(r.effect.title));
    (filed.get(k) ?? filed.set(k, []).get(k)!).push(r.effect.key);
    const at = placeOf(r.effect);
    if (at) places.push({ key: r.effect.key, at });
  }
  for (const e of filedBeside) {
    const at = placeOf(e);
    if (at) places.push({ key: e.key, at });
  }
  const open = new Set<string>();
  const byRepo = Map.groupBy(effects, (e) => e.repo ?? item.repo);
  for (const [repo, es] of byRepo) for (const t of await openIssueTitles(db, repo, es.flatMap((e) => classVariants(e.title)))) open.add(`${repo}\u0000${t}`);
  const fresh = effects.filter((e) => !classVariants(e.title).some((t) => open.has(`${e.repo ?? item.repo}\u0000${t}`)) && !(filed.get(findingKey(classless(e.title))) ?? []).some((key) => key !== e.key));
  const order = fresh.map((e, i) => ({ e, i })).sort((a, b) => Number(a.e.part === undefined) - Number(b.e.part === undefined) || severityRank(a.e) - severityRank(b.e) || a.i - b.i);
  const kept = new Set<IssueEffect>();
  for (const { e } of order) {
    const at = placeOf(e);
    if (at && places.some((p) => p.key !== e.key && samePlace(p.at, at))) continue;
    kept.add(e);
    if (at) places.push({ key: e.key, at });
  }
  return fresh.filter((e) => kept.has(e));
}

/**
 * The placement parts' upstreams, the one decider of where a follow-up is filed: by part number, its upstream when the review
 * said the guidance files such work there, the upstream takes AutoCraft's own issues (it is tracked, its switch and the global
 * switch are on, and it has no quiet pull request) and nothing private leaves its repo (the item's repo is public, or the
 * upstream is not); else the item's repo, absent from the map. Also the upstreams a body may name: all but a non-public upstream
 * of a public repo, as the issue may be filed in the item's repo. The filing grant (src/github/guard.ts guardCoreFiling) only
 * lets the chosen repo through or refuses.
 */
async function placementRepos(db: Db, item: ItemKey, parts: readonly Part[]): Promise<{ filed: Map<number, string>; named: Set<string> }> {
  const filed = new Map<number, string>();
  const placed = parts.filter((p) => p.placement && p.placement.upstream !== item.repo);
  if (!placed.length) return { filed, named: new Set() };
  const names = [...new Set(placed.map((p) => p.placement!.upstream))];
  const [tracked, repos, guards] = await Promise.all([loadTrackedRepos(db, names), loadRepos(db, { names: [item.repo, ...names], all: true }), loadRepoGuards(db, names)]);
  const pub = (r: string): boolean => repos.get(r)?.visibility?.toLowerCase() === "public";
  const takes = new Map<string, boolean>();
  for (const up of names) {
    const g = guards.get(up);
    takes.set(up, tracked.has(up) && !!g && gateRepo(g, "comment", "pipeline", up) === null && !(await listQuietPrs(db, { repo: up })).size);
  }
  for (const p of placed) {
    const up = p.placement!.upstream;
    if (p.placement!.issueIn === "upstream" && takes.get(up) && (pub(item.repo) || !pub(up))) filed.set(p.n, up);
  }
  return { filed, named: new Set(names.filter((n) => !pub(item.repo) || pub(n))) };
}

/**
 * The follow-up issues to file for an item that merged: its listed parts (not yet filed) and its tasks' follow-ups. Each
 * effect has a key from the part or the task, so asking again adds nothing. A finding several tasks reported is filed once,
 * with the latest task's text; one a listed part has is filed as the part, and so is one at the same place (notFiled). Text
 * that names the product or the pipeline's account is not filed (the same refusal as the post-merge filing). A low-severity
 * part or follow-up is not filed: it goes to `lows`, which the item's history line notes.
 */
export async function followUpEffects(db: Db, item: ItemKey, at: string, lows: string[] = []): Promise<Effect[]> {
  const row = await loadItemRow(db, item);
  if (!row || await quiet(db, item)) return [];
  const login = await pipelineLogin(db);
  const byFinding = new Map<string, IssueEffect>();
  const add = (key: string, title: string, bodyText: string, file: string | null, line: number | null, severity: Severity | undefined, part?: number, repo?: string): void => {
    const t = issueTitle(title);
    if (t && severity === "low") {
      lows.push(lowNote(t, file, line));
      return;
    }
    const owner = repo ? knownOwner(item.repo) : null;
    const from = repo ? (owner ? `${owner}/${item.repo}#${item.number}` : `pull request ${item.number} of ${item.repo}`) : undefined;
    const body = issueBody({ number: item.number, body: bodyText, file, line, ...(from && { from }) });
    if (!t || refusal([title, bodyText, t, body], login)) return;
    const k = findingKey(t);
    if (byFinding.get(k)?.part !== undefined) return;
    byFinding.set(k, {
      item, as: null, key, kind: "open-issue", title: t, body, ...(part === undefined ? {} : { part }), ...(repo && { repo }),
      ...(file && { file }), ...(file && line && { line }), ...(severity && { severity }),
    });
  };
  // Listed parts are filed only for items a person approved (design 2.1); a goal review's PR merged by hand files none.
  if (row.approved) {
    const listed = row.parts.filter((p) => p.state === "listed" && p.filedAs === undefined);
    const { filed, named } = await placementRepos(db, item, listed);
    for (const p of listed) {
      const text = p.detail || p.title;
      const up = p.placement?.upstream;
      const body = up ? `${text}\n\nThis code belongs ${named.has(up) ? `in ${up}` : "in an upstream repository"}, following the guidance of ${item.repo}.` : text;
      // A blocking part left listed (a merge a person made without its fix) is filed whatever its severity.
      add(`followup:${itemId(item)}:part:${p.n}`, p.title, body, p.file ?? null, p.line ?? null, p.blocking ? "high" : p.severity, p.n, filed.get(p.n));
    }
  }
  const tasks = await tasksOf(db, item);
  for (const t of tasks) {
    if (t.state !== "done") continue;
    // A stored result may hold follow-ups no reader checked (an older kind's raw report): only titled ones are filed.
    (t.result?.followUps ?? []).forEach((f: unknown, i) => {
      const x = f as Partial<FollowUp> | null;
      if (typeof x?.title !== "string") return;
      const file = typeof x.file === "string" && x.file.trim() ? x.file.trim() : null;
      const line = file && typeof x.line === "number" && Number.isInteger(x.line) && x.line > 0 ? x.line : null;
      add(`followup:${itemId(item)}:task:${t.id}:${i}`, x.title, typeof x.body === "string" ? x.body : "", file, line, severityOf(x.severity));
    });
  }
  // The files the newest review before the merge did not read, which a person's approval merged as they were.
  const review = tasks.filter((t) => t.kind === "review" && t.state === "done" && t.outcome !== "failed" && t.scope !== "post-merge" && t.scope !== "issue" && t.scope !== "investigate").sort((a, b) => b.id - a.id)[0];
  if (review?.result?.uncovered?.length) {
    const u = uncoveredFollowUp(item, review.headAtStart, review.result.uncovered);
    add(`followup:${itemId(item)}:uncovered:${review.id}`, u.title, u.body, null, null, "medium");
  }
  void at;
  return await notFiled(db, item, [...byFinding.values()]);
}

/**
 * The issues a post-merge review's result files (design 4.5): every finding and its follow-ups. They are not parts of the
 * merged row, and none pauses the repo's merges. A blocking finding with a class is marked `regression` (whatever its class)
 * with its `class`, so its issue is implemented at once (onPostMergeFinding); a security or data-loss one names its class in
 * the title and the body's first line. A blocking finding with no class is filed only. Keys come from the task, so a second
 * run-ended event adds nothing. Every blocking finding is filed under its own key, which the automatic fix follows; a
 * non-blocking finding or follow-up the result repeats, one already filed for the item, or one at the place of a blocking
 * finding or of an earlier follow-up, is not filed again. A low-severity non-blocking finding or follow-up is not filed: it goes
 * to `lows`, which the item's history line notes. A quiet PR files none.
 */
export async function postMergeEffects(db: Db, item: ItemKey, taskId: number, result: TaskResult, lows: string[] = []): Promise<Effect[]> {
  if (await quiet(db, item)) return [];
  const login = await pipelineLogin(db);
  const blocking: IssueEffect[] = [];
  const byFinding = new Map<string, IssueEffect | null>();
  const add = (key: string, title: string, bodyText: string, file: string | null, line: number | null, block: boolean, severity: Severity | undefined, cls?: FindingClass): void => {
    const t = issueTitle(title);
    if (!block && t && severity === "low") {
      lows.push(lowNote(t, file, line));
      return;
    }
    const named = isNamedClass(cls) ? cls : undefined;
    const shown = named && t ? classTitle(named, t) : t;
    const body = issueBody({ number: item.number, body: bodyText, file, line, ...(named && { found: named }) });
    const refused = !t ? "its title is empty once cleaned" : refusal([title, bodyText, shown, body], login);
    if (refused) {
      // A blocking finding that cannot be filed is still said somewhere: the task result alone would hold it.
      if (block) console.log(`core: a blocking post-merge finding of ${itemId(item)} (task ${taskId}) is not filed: ${refused}`);
      return;
    }
    const e: IssueEffect = {
      item, as: null, key, kind: "open-issue", title: shown, body, ...(cls ? { regression: true, class: cls } : {}),
      ...(file && { file }), ...(file && line && { line }), ...(block ? { blocking: true } : severity ? { severity } : {}),
    };
    const k = findingKey(t);
    if (block) {
      blocking.push(e);
      byFinding.set(k, null);
    } else if (!byFinding.has(k)) byFinding.set(k, e);
  };
  (result.findings ?? []).forEach((f, i) => add(`followup:${itemId(item)}:postmerge:${taskId}:finding:${i}`, f.title, f.detail, f.file ?? null, f.line ?? null, f.blocking, f.severity,
    f.blocking && f.class !== undefined && FIXED_BY_AUTOCRAFT.has(f.class) ? f.class : undefined));
  (result.followUps ?? []).forEach((f, i) => add(`followup:${itemId(item)}:postmerge:${taskId}:followup:${i}`, f.title, f.body, f.file ?? null, f.file ? f.line ?? null : null, false, f.severity));
  if (result.uncovered?.length) {
    const u = uncoveredFollowUp(item, null, result.uncovered);
    add(`followup:${itemId(item)}:postmerge:${taskId}:uncovered`, u.title, u.body, null, null, false, "medium");
  }
  const rest = [...byFinding.values()].filter((e): e is IssueEffect => e !== null);
  return [...blocking, ...await notFiled(db, item, rest, blocking)];
}

/** The repo a follow-up row files in: its own (a placement's upstream), else its item's. */
const targetOf = (e: IssueEffect): string => e.repo ?? e.item.repo;

/** Whether a done filing made a new issue (not a comment on an open one it duplicates). */
const madeIssue = (r: EffectRow): boolean => {
  const res = r.result as { number?: unknown; commented?: unknown } | null;
  return typeof res?.number === "number" && res.commented !== true;
};

/**
 * When the daily cap (`followup_daily_max`, per target repo and UTC day) holds back follow-up row `row` at `now`: the next
 * 00:00 UTC when the repo's issues filed today, with its pending follow-ups that go before this one (higher severity first, a
 * blocking finding as high and none as medium, then the older), reach the cap. Null when it may be sent now, and always for a
 * classed blocking post-merge finding (`regression`), whose automatic fix never waits. A comment on an open issue it duplicates
 * is no filing.
 */
export async function followUpCapHold(db: Db, row: EffectRow, now: string): Promise<string | null> {
  const e = row.effect;
  if (e.kind !== "open-issue" || e.regression) return null;
  const max = (await readConfig(db, [SETTINGS.followupDailyMax.name])).followupDailyMax;
  const day = `${now.slice(0, 10)}T00:00:00.000Z`;
  const repo = targetOf(e);
  const rows = (await followUpRows(db, day)).filter((r): r is EffectRow & { effect: IssueEffect } => r.effect.kind === "open-issue" && !r.effect.regression && targetOf(r.effect) === repo && r.id !== row.id);
  const filed = rows.filter((r) => r.state === "done" && madeIssue(r)).length;
  const rank = severityRank(e);
  const ahead = rows.filter((r) => r.state === "pending" && (severityRank(r.effect) < rank || (severityRank(r.effect) === rank && r.id < row.id))).length;
  if (filed + ahead < max) return null;
  return new Date(Date.parse(day) + 24 * 60 * 60_000).toISOString();
}

/**
 * A post-merge review is due only when AutoCraft changed code after the approval (a pushing task ended with a push at or
 * after it, or a merge train car landed the PR with AutoCraft's CI fix of the car: `carFixed`), or the automatic merge rule merged. Not due when one was already started, or the item was never approved.
 */
export async function postMergeReviewDue(db: Db, row: ItemRow, mergedSha: string, o: { carFixed?: boolean } = {}): Promise<boolean> {
  void mergedSha;
  if (!row.approved || await quiet(db, row.item)) return false;
  const tasks = await tasksOf(db, row.item);
  if (tasks.some((t) => t.kind === "review" && t.scope === "post-merge" && t.state !== "cancelled")) return false;
  if (row.approved.login === AUTO_RULE || o.carFixed) return true;
  const since = Date.parse(row.approved.at);
  // An `update` (a merge of the default branch) and a `conflict` merge change nothing of the PR's own diff: the gate refuses a conflict push whose own change differs (task/contract.ts scope sentence).
  return tasks.some((t) => t.pushes && t.kind !== "update" && t.kind !== "conflict" && t.state === "done" && t.pushedHead !== null && Date.parse(t.endedAt ?? t.createdAt) >= since);
}

/** What happened to a post-merge finding's automatic fix: started, or why not. Stored in the filing effect's result, which the cap counts. */
export type RegressionFix = { started: true } | { started: false; why: string };

/** A finding's class as the automatic fix's command names it; a filing that recorded none is a regression's. */
const CLASS_WORDS: Record<FindingClass, string> = { regression: "regression", security: "security problem", "data-loss": "data loss", "off-purpose": "off-purpose change" };

/**
 * A blocking finding of class `cls` the post-merge review found: its follow-up issue gets `implement and merge` as the original
 * approver's work, so their Task Runner runs it, and its pull request goes through the normal review and merge. Where the
 * merge was automatic, the person who approved Fix red main on the repo stands in. Nothing starts with neither, with the
 * setting `postmerge_followup_implement` off, once the merged item has had `postmerge_followup_implement_max` automatic
 * fixes (of any class), or when the issue already has a goal (the people working on it have it). Over the cap the issue
 * stays filed for a person to start. The event key keeps its `regression-fix:` name for the rows already stored.
 */
export async function onPostMergeFinding(db: Db, merged: ItemKey, issue: number, cls: FindingClass | undefined, at: string): Promise<RegressionFix> {
  const cfg = await readConfig(db, [SETTINGS.postmergeFollowupImplement.name, SETTINGS.postmergeFollowupImplementMax.name]);
  if (!cfg.postmergeFollowupImplement) return { started: false, why: "automatic follow-up fixes are switched off" };
  const row = await loadItemRow(db, merged);
  let login = row?.approved && row.approved.login !== AUTO_RULE ? row.approved.login : null;
  if (!login) login = (await loadMainFixApprovals(db, [merged.repo])).get(merged.repo)?.by ?? null;
  if (!login) return { started: false, why: "nobody approved the merge or Fix red main to run it as" };
  const target = { repo: merged.repo, number: issue };
  const key = `regression-fix:${itemId(merged)}:${issue}`;
  if (await eventApplied(db, target, key)) return { started: true };
  const started = (await effectsOf(db, merged)).filter((r) => r.effect.kind === "open-issue" && r.effect.regression && r.state === "done"
    && (r.result as { number?: number; fix?: RegressionFix } | null)?.fix?.started === true && (r.result as { number?: number }).number !== issue).length;
  if (started >= cfg.postmergeFollowupImplementMax) return { started: false, why: `${itemId(merged)} has had ${started} automatic follow-up fixes, the most allowed` };
  const issueRow = await ensureItemRow(db, target, "issue", at);
  if (issueRow.goal !== null || issueRow.started !== null) return { started: false, why: "the issue already has work started" };
  await emit(db, {
    item: target, at, key, kind: "command",
    by: { login, at, via: "auto" }, commands: [{ word: "implement", thenMerge: true }],
    text: `Fix of the ${CLASS_WORDS[cls ?? "regression"]} found after the merge of ${itemId(merged)}.`,
  });
  return { started: true };
}
