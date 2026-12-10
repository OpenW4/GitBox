// A Task Runner change (`runner-changed`, src/remote/core-events.ts) without a reducer step per waiting item. Claims are made by
// the task schedule (src/runner/core-steps.ts taskWork), never by the item step, so a `runner` wait only names the runners' state.
// One routing pass decides who takes what: the items whose queued task the changed login takes now, in claim order and up to its
// free slots, take the full step; every other item waiting on a runner gets the wait next() would give it on that pass written
// with its detail, in one statement per 500 rows, and takes its full step when its own facts change (or at the sweep). A freed
// slot needs no re-check here: the schedule routes the next task in claim order to it, and its claim steps that item.
import type { Db } from "../db/index.ts";
import { runnerWaitRows, writeWaitDetails } from "../data/item/index.ts";
import { liveTasksMany } from "../data/task/index.ts";
import { loadQuiet } from "../data/security/index.ts";
import { aheadOf, keepAhead, loadRouteView, queuedCands, type AheadView } from "../runner/core-route.ts";
import { itemId, type ItemKey, type ItemRow, type RecheckEvent, type Reduced } from "./contract.ts";
import type { Task } from "../task/contract.ts";
import { itemRoutes, liveOf } from "./facts.ts";
import { runnerWait } from "./next.ts";
import { recheckItem } from "./reduce.ts";
import { sameWaitBody } from "./wait-check.ts";

export type RunnerChange = Extract<RecheckEvent, { kind: "runner-changed" }>;

/**
 * Applies a runner change: one routing pass (kept for the steps' facts, as primeAhead keeps one), the full step of each item the
 * changed login takes now (runnerPlan `step`), and one write of the new wait details of the others (`details`); a row another
 * write changed since it was read is left to that write. Returns the full steps' results.
 */
export async function applyRunnerChange(db: Db, e: RunnerChange): Promise<Reduced[]> {
  const nowMs = Date.parse(e.at);
  const refs = e.keys.filter((k) => k.kind === "runner").map((k) => k.ref);
  const [view, cands, rows] = await Promise.all([loadRouteView(db, nowMs), queuedCands(db, e.at), runnerWaitRows(db, refs)]);
  const ahead = aheadOf(view, cands);
  keepAhead(db, nowMs, ahead);
  if (!rows.length) return [];
  const prs = rows.filter((r) => r.kind === "pr").map((r) => itemId(r.item));
  const [live, quiet] = await Promise.all([liveTasksMany(db, rows.map((r) => r.item)), prs.length ? loadQuiet(db, prs) : Promise.resolve(new Set<string>())]);
  const plan = runnerPlan(e.login, ahead, rows, live, quiet, e.at);
  const written = plan.details.length ? await writeWaitDetails(db, plan.details, e.at) : new Set<string>();
  const lost = plan.details.length - written.size;
  if (lost) console.error(`core: runner change of ${e.login}: ${lost} wait details changed by another write first; left to it`);
  const out: Reduced[] = [];
  for (const item of plan.step) out.push(await recheckItem(db, item, e.at, "recheck", { event: "runner-changed" }));
  return out;
}

/**
 * What a runner change of `login` does to the rows waiting on a runner (`rows`), on routing pass `ahead`. `step`, in claim order:
 * the items whose queued task the pass binds to `login`, then those whose wait would name another runner or whose route reads
 * the default branch (a red-main PR), each once. `details`: the other rows whose wait, rebuilt as next() builds it on the pass
 * (itemRoutes, runnerWait), keeps its ref and changes its detail. A row whose waiting task is not queued is left to its own
 * facts. Pure.
 */
export function runnerPlan(login: string, ahead: AheadView, rows: readonly ItemRow[], live: ReadonlyMap<string, readonly Task[]>, quiet: ReadonlySet<string>, now: string): {
  step: ItemKey[]; details: { item: ItemKey; version: number; detail: unknown }[];
} {
  const byId = new Map<string, ItemRow>(rows.map((r) => [itemId(r.item), r]));
  const me = login.toLowerCase();
  const step: ItemKey[] = [];
  const stepping = new Set<string>();
  const add = (row: ItemRow) => {
    const id = itemId(row.item);
    if (stepping.has(id)) return;
    stepping.add(id);
    step.push(row.item);
  };
  for (const e of ahead.order) {
    const row = byId.get(e.item);
    if (row && e.route && e.route.login.toLowerCase() === me) add(row);
  }
  const details: { item: ItemKey; version: number; detail: unknown }[] = [];
  for (const row of rows) {
    const id = itemId(row.item), w = row.wait;
    if (stepping.has(id) || w?.kind !== "runner") continue;
    const tasks = live.get(id) ?? [];
    const task = w.detail.taskId === undefined ? undefined : tasks.find((t) => t.id === w.detail.taskId);
    if (!task || task.state !== "queued" || task.kind !== w.detail.task) continue;
    if (row.redMain !== null) { add(row); continue; }
    const routes = itemRoutes(ahead, row, liveOf(tasks), { quiet: row.kind === "pr" && quiet.has(id), redMain: false });
    const next = runnerWait(task, { item: row.item, row, now, ...routes }, task.id);
    if (next.ref !== w.ref) add(row);
    else if (!sameWaitBody(next, w)) details.push({ item: row.item, version: row.version, detail: next.detail });
  }
  return { step, details };
}
