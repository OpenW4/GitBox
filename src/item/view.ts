// view(item): everything a surface shows (design 8.3). Status comment, Discord, MCP get_item and the dashboard render it. T1.9.
import type { Db } from "../db/index.ts";
import type { EventLine, ItemKey, ItemRow, Part, Question, View, ViewLabel } from "./contract.ts";
import { itemId, planQuestion, proposalOf } from "./contract.ts";
import type { Break, Task, TaskRun } from "../task/contract.ts";
import { ciMedianMsOf, eventLinesMany, fullReviewedAtHeads, issuesOfPrs, loadItemRow, loadItemRows, openQuestionsOf } from "../data/item/index.ts";
import { latestBreaksOf, liveTasksMany, planTasksMany, runsOfTasks } from "../data/task/index.ts";
import { currentPlan, planRevisions } from "../task/plan.ts";
import { newestInvestigation } from "../task/investigate.ts";
import { liveBoundCalls, loadWorkspaces, type BoundCall, type WorkspaceRow } from "../data/build/index.ts";
import { loadQueue } from "../data/runners/index.ts";
import { queueViewIn, type QueuedCall } from "../remote/queue-view.ts";
import { waitRecords, type CallReading } from "../sched/wait-read.ts";
import { waitLineText, type WaitRecord } from "../sched/wait-line.ts";
import { loadView } from "../remote/view.ts";
import { t } from "../i18n/index.ts";
import { queueOf, type MergeQueue } from "../merge/adapter.ts";
import { loadItems, type ItemOf } from "../data/mirror/index.ts";
import { editedBody } from "../github/edited-body.ts";
import { delayed, headline, publicLine, stateSaid, yesText } from "./line.ts";

/** The task a row shows: a running one first, the pushing one before read-only ones, else the oldest queued. */
function shownTask(tasks: Task[]): Task | null {
  const rank = (t: Task) => (t.state === "running" ? 0 : 2) + (t.pushes ? 0 : 1);
  return [...tasks].sort((a, b) => rank(a) - rank(b) || a.id - b.id)[0] ?? null;
}

/** The open run of a running task, from its loaded runs; null for a task that is not running or has none open. */
function openRunOf(task: Task | null, runs: ReadonlyMap<number, TaskRun[]>): TaskRun | null {
  if (!task || task.state !== "running") return null;
  return runs.get(task.id)?.find((r) => r.endedAt === null) ?? null;
}

/** The queued call a running task's run waits on: a call bound to its run's workspace (its turn, or a review's pass) that no Task Runner took yet. */
type HeldCall = { callId: number; runner: string | null };

/** What a running task's run waits on: its queued call (HeldCall), and its workspace while that waits for the launcher to start it. */
type RunHold = { held: HeldCall | null; workspace: { id: number; envId: string } | null };

/** The workspace a running task's open run holds (or, with `waits`, the one it requested): what runHoldOf reads. */
const holdWorkspaceId = (run: TaskRun | null, waits: boolean): number | null => {
  const id = run?.workspaceId ?? (waits ? run?.requestedWorkspaceId : null) ?? null;
  return id ? Number(id) : null;
};

/** What the open run waits on, from the loaded workspaces and their live bound calls. */
function runHoldOf(run: TaskRun | null, o: { waits: boolean; workspaces: ReadonlyMap<number, WorkspaceRow>; bound: ReadonlyMap<number, BoundCall[]> }): RunHold {
  const id = holdWorkspaceId(run, o.waits);
  if (!run || !id) return { held: null, workspace: null };
  const ws = o.workspaces.get(id);
  const workspace = o.waits && ws?.state === "requested" ? { id: Number(ws.id), envId: ws.env_id } : null;
  if (!run.workspaceId) return { held: null, workspace };
  const live = ws ? o.bound.get(Number(ws.id)) ?? [] : [];
  const queued = live.find((c) => c.state === "queued");
  return { held: queued ? { callId: queued.id, runner: run.runner?.login ?? null } : null, workspace };
}

/**
 * Why each held call waits (a claimed task whose turn waits in the model queue, as for a runner's login renewal), by item id: the
 * model queue's own reason (queue-view.ts whyWaiting), from one reading of the runners and the queue for all of them. A place in
 * the line ("Next in line", "N calls ahead") reads as waiting in the model queue: the line is the status comment's too, which
 * would be edited on GitHub at every move of the queue.
 */
async function heldWhy(db: Db, held: ReadonlyMap<string, { item: ItemKey; call: HeldCall }>, nowMs: number): Promise<{ why: Map<string, string>; calls: Map<string, QueuedCall>; reading: CallReading | null }> {
  const out = new Map<string, string>(), queued = new Map<string, QueuedCall>();
  if (!held.size) return { why: out, calls: queued, reading: null };
  const [v, queue] = await db.together(() => Promise.all([loadView(db, nowMs), loadQueue(db, nowMs)]));
  const about = new Set([...held.values()].map((h) => `${h.item.repo}#${h.item.number}`));
  const read = queueViewIn(v, queue, true, { about });
  const calls = new Map(read.calls.map((c) => [c.id, c]));
  for (const [id, { call }] of held) {
    const c = calls.get(call.callId);
    if (c) queued.set(id, c);
    const why = c?.why;
    out.set(id, why?.code === "behind" ? t("Waiting in the model queue")
      : why?.text ?? (call.runner ? t("Waiting for {login}'s Task Runner to take the call", { login: call.runner }) : t("Waiting for a Task Runner to take the call")));
  }
  return { why: out, calls: queued, reading: { v, runners: read.runners } };
}

/**
 * Options of a views() read. `history: false`: the views leave out the item's event history (and who answered last), which its readers
 * do not show. `waits`: the views read each waiting task's place in its resource's queue (View.wait); only the surfaces that show one
 * item (the item page, get_item) ask, so lists and the status comment pay nothing.
 */
export type ViewOptions = { ciMedianMs?: number | null; now?: string; history?: boolean; waits?: boolean };

function queueFor(row: ItemRow, queues: ReadonlyMap<string, MergeQueue>): View["queue"] {
  if (!row.mergeQueued) return null;
  const queue = queues.get(row.item.repo);
  const at = queue ? queue.entries.findIndex((e) => itemId(e.item) === itemId(row.item)) : -1;
  if (!queue || at < 0) return null;
  const d = row.wait?.kind === "ci" ? row.wait.detail : null;
  return { place: at + 1, of: queue.entries.length, batch: d?.batch ?? null, ...(d?.car ? { car: d.car } : {}) };
}

/** Whether an item's view reads its repo's CI median (a wait on CI shows as delayed past it). */
const waitsOnCi = (row: ItemRow): boolean => row.state === "waiting" && row.wait?.kind === "ci";

/** Whether an item's view reads its PR's mirrored title and body: an open PR with a part that is not dropped and has a suggestion. */
const readsDescription = (row: ItemRow): boolean =>
  row.kind === "pr" && row.state !== "merged" && row.state !== "closed" && row.parts.some((p) => p.suggested && p.state !== "dropped");

/** Whether an item's view reads whether a full review ended at its head: an idle PR nobody gave a goal. */
const readsReviewed = (row: ItemRow): boolean => row.kind === "pr" && row.state === "idle" && row.goal === null;

/** The view inputs of one chunk of items, each read once for all of them; an input no item of the chunk needs is not read. */
type ChunkInputs = {
  questions: Map<string, Question>; tasks: Map<string, Task[]>; history: Map<string, EventLine[]>; planned: Map<string, Task[]>; breaks: Map<string, Break[]>;
  issues: Map<string, ItemKey>; reviewed: Set<string>; descriptions: Map<string, Description>; runs: Map<number, TaskRun[]>;
  workspaces: Map<number, WorkspaceRow>; bound: Map<number, BoundCall[]>;
};

/**
 * Reads the view inputs of `rows` in four waves whose loaders take a fixed number of statements per chunk of keys (one each, but
 * two for the live calls), and none when no item needs them: the items' own rows in one `together` scope (questions, live tasks,
 * history, plans, breaks, linked issues, reviews at head, descriptions), then the runs of the running tasks shown, then the
 * workspaces their open runs hold, then those workspaces' live calls.
 */
async function loadChunk(db: Db, rows: readonly ItemRow[], o: ViewOptions): Promise<ChunkInputs> {
  const items = rows.map((r) => r.item);
  const issues = rows.filter((r) => r.kind === "issue").map((r) => r.item), prs = rows.filter((r) => r.kind === "pr").map((r) => r.item);
  const described = rows.filter(readsDescription).map((r) => r.item);
  const [questions, tasks, history, planned, breaks, issueOf, reviewed, text] = await db.together(() => Promise.all([
    openQuestionsOf(db, items), liveTasksMany(db, items), o.history === false ? new Map<string, EventLine[]>() : eventLinesMany(db, items),
    planTasksMany(db, issues), latestBreaksOf(db, prs), issuesOfPrs(db, prs), fullReviewedAtHeads(db, rows.filter(readsReviewed).map((r) => r.item)),
    described.length ? loadItems(db, described, "text") : Promise.resolve(new Map<string, ItemOf<"text">>()),
  ]));
  const descriptions = new Map<string, Description>();
  for (const item of described) {
    const got = text.get(itemId(item));
    if (got) descriptions.set(itemId(item), { title: got.title ?? null, body: got.body ?? null });
  }
  const running = rows.map((r) => shownTask(tasks.get(itemId(r.item)) ?? [])).filter((t): t is Task => t?.state === "running");
  const runs = await runsOfTasks(db, running.map((t) => t.id));
  const open = running.map((t) => openRunOf(t, runs));
  const ids = [...new Set(open.map((r) => holdWorkspaceId(r, o.waits === true)).filter((id): id is number => id !== null))];
  const workspaces = await loadWorkspaces(db, { ids });
  const held = new Set(open.flatMap((r) => (r?.workspaceId ? [Number(r.workspaceId)] : [])));
  const bound = await liveBoundCalls(db, [...workspaces.values()].filter((w) => held.has(Number(w.id))));
  return { questions, tasks, history, planned, breaks, issues: issueOf, reviewed, descriptions, runs, workspaces, bound };
}

/**
 * One item's view inputs, built from its chunk's loaded inputs; `hold`: its running task's queued call, whose reason heldWhy reads
 * for the whole batch. `medians`: the CI median of each repo with an item waiting on CI, read once for the batch.
 */
function gather(row: ItemRow, o: ViewOptions, c: ChunkInputs, queues: ReadonlyMap<string, MergeQueue>, medians: ReadonlyMap<string, number | null>): { input: Omit<Parameters<typeof viewOf>[0], "held">; hold: RunHold } {
  const id = itemId(row.item);
  const task = shownTask(c.tasks.get(id) ?? []);
  const run = openRunOf(task, c.runs);
  return {
    input: {
      row,
      question: c.questions.get(id) ?? null,
      task,
      runner: run?.runner?.login ?? null,
      queue: queueFor(row, queues),
      link: row.kind === "issue" ? (row.prNumber !== null ? { repo: row.item.repo, number: row.prNumber } : null) : c.issues.get(id) ?? null,
      history: c.history.get(id) ?? [],
      planTasks: row.kind === "issue" ? c.planned.get(id) ?? [] : [],
      breaks: row.kind === "pr" ? c.breaks.get(id) ?? null : null,
      now: o.now ?? new Date().toISOString(),
      ciMedianMs: o.ciMedianMs !== undefined ? o.ciMedianMs : waitsOnCi(row) ? medians.get(row.item.repo) ?? null : null,
      reviewed: readsReviewed(row) && c.reviewed.has(id),
      description: readsDescription(row) ? c.descriptions.get(id) ?? null : null,
    },
    hold: runHoldOf(run, { waits: o.waits === true, workspaces: c.workspaces, bound: c.bound }),
  };
}

export async function view(db: Db, item: ItemKey, o: ViewOptions = {}): Promise<View | null> {
  const row = await loadItemRow(db, item);
  return row ? ((await views(db, [item], o, new Map([[itemId(item), row]]))).get(itemId(item)) ?? null) : null;
}

/** Items whose view inputs one chunk loads together. */
const VIEW_CHUNK = 100;

export async function views(db: Db, items: ItemKey[], o: ViewOptions = {}, loaded?: Map<string, ItemRow>): Promise<Map<string, View>> {
  const rows = loaded ?? await loadItemRows(db, items);
  const got = new Map<string, ReturnType<typeof gather>>();
  // Each repo's merge queue is read once for all its queued items, not once per item.
  const queues = new Map<string, MergeQueue>();
  for (const repo of new Set([...rows.values()].filter((r) => r.mergeQueued).map((r) => r.item.repo))) queues.set(repo, await queueOf(db, repo));
  // So is the CI median of each repo with an item waiting on CI.
  const medians = new Map<string, number | null>();
  if (o.ciMedianMs === undefined) {
    const repos = [...new Set([...rows.values()].filter(waitsOnCi).map((r) => r.item.repo))];
    const read = await db.together(() => Promise.all(repos.map(async (repo) => [repo, await ciMedianMsOf(db, repo)] as const)));
    for (const [repo, ms] of read) medians.set(repo, ms);
  }
  // A chunk's inputs are each read once for all its items (loadChunk); the views are built from them.
  const list = [...rows];
  for (let i = 0; i < list.length; i += VIEW_CHUNK) {
    const part = list.slice(i, i + VIEW_CHUNK);
    const inputs = await loadChunk(db, part.map(([, row]) => row), o);
    for (const [id, row] of part) got.set(id, gather(row, o, inputs, queues, medians));
  }
  const held = new Map<string, { item: ItemKey; call: HeldCall }>();
  for (const [id, g] of got) if (g.hold.held) held.set(id, { item: g.input.row.item, call: g.hold.held });
  const nowMs = Date.now();
  const why = await heldWhy(db, held, nowMs);
  const waits = o.waits
    ? await waitRecords(db, [...got].map(([id, g]) => ({ id, row: g.input.row, call: why.calls.get(id) ?? null, workspace: g.hold.workspace })), { nowMs, calls: why.reading })
    : new Map<string, WaitRecord>();
  const out = new Map<string, View>();
  for (const [id, g] of got) {
    const rec = waits.get(id);
    out.set(id, viewOf({ ...g.input, held: why.why.get(id) ?? null, wait: rec ? { resource: rec.resource, ...waitLineText(rec, nowMs) } : null }));
  }
  return out;
}

/** A PR's title and body as the mirror has them. */
export type Description = { title: string | null; body: string | null };

/**
 * Whether the PR's description already says suggestion `s`: each edit is made in `d.body` (editedBody leaves the body as it is
 * and skips none) and the suggested title, if any, is the PR's title. An edit whose new text a later edit replaces also counts
 * as made once its own `old` is gone: a body with both edits made holds neither of its texts.
 */
export function appliedSuggestion(s: NonNullable<Part["suggested"]>, d: Description): boolean {
  if (s.title && s.title !== d.title) return false;
  const body = d.body ?? "";
  const made = (edits: readonly { old: string; new: string }[]): boolean => {
    const edited = editedBody(body, edits);
    return edited.body === body && !edited.skipped.length;
  };
  // Deleting `old` is already made only when `old` is not in the body.
  return made(s.edits.filter((e, i) => !(s.edits.slice(i + 1).some((later) => later.old === e.new) && made([{ old: e.old, new: "" }]))));
}

/**
 * The parts a view shows: on a merged or closed PR (`open` false) no part keeps its suggestion, and on an open one a part whose
 * suggestion the PR's mirrored title and body already say (`description`, appliedSuggestion) loses it. Without a description
 * (none read, or the mirror has no row) every suggestion stays. The row's parts are not changed.
 */
export function shownParts(parts: readonly Part[], open: boolean, description: Description | null): Part[] {
  return parts.map((p) => {
    if (!p.suggested || (open && (!description || !appliedSuggestion(p.suggested, description)))) return p;
    const { suggested: _, ...rest } = p;
    return rest;
  });
}

/**
 * The view from loaded rows. Pure. `planTasks`: an issue's plan tasks and issue reviews with a result (planTasksMany), for its plan and
 * its investigation. `breaks`: the consumers a PR's newest full review at its current head found the change breaks (latestBreaksOf).
 * `description`: the PR's mirrored title and body, read when a part has a suggestion (shownParts).
 */
export function viewOf(o: { row: ItemRow; question: Question | null; task: Task | null; runner: string | null; held?: string | null; queue: View["queue"]; link: View["link"]; history: EventLine[]; planTasks?: Task[]; breaks?: Break[] | null; now: string; ciMedianMs: number | null; reviewed?: boolean; wait?: View["wait"]; description?: Description | null }): View {
  const { row, question, task } = o;
  const history = [...o.history].sort((a, b) => a.id - b.id);
  const answered = [...history].reverse().find((h) => h.kind === "answer");
  const yes = question?.recommendation ?? [];
  const said = stateSaid(row, { question, task, runner: o.runner, held: o.held ?? null });
  const last = planRevisions(o.planTasks ?? []).at(-1) ?? null;
  const current = currentPlan(o.planTasks ?? []);
  const inv = newestInvestigation(o.planTasks ?? []);
  const open = row.state !== "merged" && row.state !== "closed";
  const planned = row.kind === "issue" && open && row.goal !== null && current !== null && row.prNumber === null;
  return {
    item: row.item,
    kind: row.kind,
    state: row.state,
    label: labelOf(row),
    line: said.line,
    headline: headline(said),
    public: publicLine(said),
    delayed: row.state === "waiting" && row.wait ? delayed(row.wait, o.now, o.ciMedianMs) : false,
    goal: row.goal,
    fullReview: row.fullReview,
    weight: row.weight,
    reviewed: o.reviewed ?? false,
    people: {
      startedBy: row.started?.login ?? null,
      approvedBy: row.approved?.login ?? null,
      heldBy: row.parked?.kind === "hold" ? row.parked.by : null,
      answeredBy: answered?.actor ?? null,
    },
    question: question ? {
      id: question.id, askedAt: question.askedAt, kind: question.kind, text: question.text, yesRuns: yes, yesLine: yesText(question), options: question.options,
      ...(proposalOf(question) && proposalOf(question)!.via !== "github" ? { offGithub: true as const } : {}),
      ...(question.cause.kind === "cannot" && question.cause.carry ? { carries: true as const } : {}),
      ...(planned && planQuestion(question) ? { planFeedback: true as const } : {}),
    } : null,
    parts: shownParts(row.parts, open, o.description ?? null),
    task: task ? { id: task.id, kind: task.kind, scope: task.scope, runner: o.runner, since: task.createdAt } : null,
    queue: o.queue,
    wait: o.wait ?? null,
    link: o.link,
    plan: last ? { rev: last.rev, head: last.head, plan: last.plan, current: current?.taskId === last.taskId } : null,
    planned,
    investigation: inv ? { taskId: inv.taskId, head: o.planTasks?.find((x) => x.id === inv.taskId)?.headAtStart ?? null, investigation: inv.investigation } : null,
    breaks: row.kind === "pr" && o.breaks?.length ? o.breaks : null,
    history: history.map((h) => ({ at: h.at, kind: h.kind, actor: h.actor, line: h.line })),
  };
}

export function labelOf(row: ItemRow): ViewLabel {
  switch (row.state) {
    case "idle": return row.goal === null ? "Not started" : "Waiting";
    case "working": return "Working";
    case "waiting": return row.wait?.kind === "author" ? "Waiting for author" : "Waiting";
    case "asking": return "Needs answer";
    case "parked": return row.parked?.kind === "backlog" ? "Backlog" : "On hold";
    case "merged": return "Merged";
    case "closed": return "Closed";
  }
}
