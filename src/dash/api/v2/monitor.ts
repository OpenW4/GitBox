// The monitor: the current problems across the repos the reader sees, ranked by impact, with each repo's train line, the reader's
// own work with what each item waits on now and the Task Runners that can take it, and, for staff, the capacity line (src/eval/monitor.ts; no model call). No HTTP route serves it: the MCP `monitor` tool (and through it
// `autocraft monitor`) calls `get` directly. A reader without internals gets nothing of a quiet pull request's records.
import { loadOverviewFacts } from "../../../data/views/overview.ts";
import { findProblems } from "../../../eval/monitor.ts";
import type { Req } from "../../types.ts";
import { HttpError } from "../../server/util.ts";
import { allVisibleRepos, visibleRepos } from "../visible.ts";
import type { Db } from "../../../db/index.ts";
import { reader } from "./common.ts";
import { capacity, service } from "./overview.ts";
import type { MonitorCapacity, MonitorResponse, MonitorWork, MonitorYou } from "./shapes.ts";
import { itemsOfLogin, loadItemRows } from "../../../data/item/index.ts";
import { countQueuedCalls } from "../../../data/runners/index.ts";
import { itemId, type View } from "../../../item/contract.ts";
import { views } from "../../../item/view.ts";
import { loadView } from "../../../remote/view.ts";
import { readerRoom, type RoomCount } from "../../../runner/core-route.ts";

const UNIT_MS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000 };

/** `since`: an ISO time, or a duration before now (`90m`, `6h`, `2d`); null when absent. */
export function sinceOf(raw: string | null | undefined, nowMs: number): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const d = /^(\d{1,5})([mhd])$/.exec(raw.trim());
  if (d) return nowMs - Number(d[1]) * UNIT_MS[d[2]!]!;
  const t = Date.parse(raw);
  if (!/^\d{4}-\d{2}-\d{2}/.test(raw) || Number.isNaN(t)) throw new HttpError(400, "since must be an ISO time or a duration such as 90m, 6h or 2d");
  return t;
}

/**
 * The monitor for the reader, as the MCP `monitor` tool reads it (`repo`, `since` in the query): findings and train lines over the
 * repos they see; the capacity line and findings tied to no repo for staff only.
 */
export async function get(db: Db, req: Req): Promise<MonitorResponse> {
  const [repos, readable, r] = await Promise.all([visibleRepos(db, req), allVisibleRepos(db, req), reader(db, req)]);
  const nowMs = Date.now();
  const repo = req.query.get("repo") || null;
  if (repo !== null && !repos.includes(repo)) throw new HttpError(404, `${repo} is not a repository you can see`);
  const sinceMs = sinceOf(req.query.get("since"), nowMs);
  const [found, capacity, you] = await Promise.all([
    findProblems(db, { nowMs, repos, readable, repo, sinceMs, staff: r.staff, quiet: r.quiet }, console.log),
    r.staff ? capacityLine(db, repos, nowMs) : Promise.resolve(null),
    yourWork(db, req.user.login, { repos: readable, quiet: r.quiet, staff: r.staff, nowMs }),
  ]);
  return { now: new Date(nowMs).toISOString(), repo, since: sinceMs === null ? null : new Date(sinceMs).toISOString(), ...found, capacity, you };
}

/** How many of the reader's open items the monitor lists with their current wait. */
export const YOUR_ITEMS = 15;

/**
 * The reader's own open work and the Task Runners that can take it (MonitorYou). The items are the working, waiting and asking ones
 * they started or approved and those with a live task they asked for, in the repos they see (quiet PRs left out for a reader without internals), newest
 * change first; each with what its work waits on now as the item page reads it (views with waits: the queue place, a build task no
 * environment takes and why, what runs for a running task) or else its state sentence (the public one for a reader without internals).
 * A failed read of the Task Runners leaves `room` null.
 */
export async function yourWork(db: Db, login: string, o: { repos: readonly string[]; quiet: ReadonlySet<string>; staff: boolean; nowMs: number }): Promise<MonitorYou> {
  const [keys, room] = await Promise.all([
    itemsOfLogin(db, login, ["working", "waiting", "asking"], 200, { requested: true }),
    roomFor(db, login, o).catch((e: unknown) => { console.error(`monitor: Task Runners not read: ${(e as Error)?.message ?? e}`); return null; }),
  ]);
  const seen = new Set(o.repos);
  const mine = keys.filter((k) => seen.has(k.repo) && !o.quiet.has(itemId(k)));
  const shown = mine.slice(0, YOUR_ITEMS);
  const rows = await loadItemRows(db, shown);
  const got = rows.size ? await views(db, shown, { waits: true, history: false }, rows) : new Map<string, View>();
  const items = shown.flatMap((k): MonitorWork[] => {
    const v = got.get(itemId(k)), row = rows.get(itemId(k));
    if (!v || !row) return [];
    const since = row.state === "waiting" ? row.wait?.since ?? null : row.state === "asking" ? v.question?.askedAt ?? null
      : row.state === "working" ? v.task?.since ?? null : null;
    return [{ item: itemId(k), state: v.label, since, now: v.wait?.text ?? (o.staff ? v.line : v.public) }];
  });
  return { items, total: mine.length, room };
}

/** The Task Runners that can take `login`'s work in `repos` now (readerRoom), and the model calls waiting in those repos. 2 waves. */
async function roomFor(db: Db, login: string, o: { repos: readonly string[]; staff: boolean; nowMs: number }): Promise<MonitorYou["room"]> {
  const [v, waiting] = await db.together(() => Promise.all([loadView(db, o.nowMs), countQueuedCalls(db, o.repos)]));
  const room = readerRoom({ ...v, pending: new Map(), interactivePending: new Map() }, login, o.repos);
  const sum = (xs: readonly RoomCount[], k: keyof RoomCount): number => xs.reduce((n, x) => n + x[k], 0);
  return {
    shared: {
      runners: sum(room.shared, "runners"), slots: sum(room.shared, "slots"), free: sum(room.shared, "free"), nearQuota: sum(room.shared, "nearQuota"),
      ...(o.staff && { users: room.shared }),
    },
    own: room.own, waiting: waiting.n, oldestWait: waiting.oldestMs === null ? null : new Date(waiting.oldestMs).toISOString(),
  };
}

/** The Overview's capacity numbers: Task Runners and call slots, model calls waiting and the oldest, build and workspace pod room. */
async function capacityLine(db: Db, repos: readonly string[], nowMs: number): Promise<MonitorCapacity> {
  const f = await loadOverviewFacts(db, repos, nowMs, { staff: true });
  const s = service(f), c = capacity(f, true);
  return {
    runners: c.runners?.n ?? 0, slots: { total: c.slots?.total ?? 0, busy: c.slots?.busy ?? 0 }, waiting: c.waiting.n, oldestWait: c.waiting.oldest,
    buildPods: { inUse: s.buildPods.inUse, slots: s.buildPods.slots }, workspacePods: { inUse: s.workspacePods.inUse, slots: s.workspacePods.slots },
  };
}
