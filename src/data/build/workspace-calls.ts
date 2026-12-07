// Workspace tool calls (`workspace_calls`) (package build-b).
// reads: runners.remote_calls (through runners/fragments.ts: callSince, leasedRunOf, leasedRunsOf, runOfCall), inference.agent_runs (through inference/fragments.ts: runsOfCall)
import { createHash } from "node:crypto";
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { callSince, leasedRunOf, leasedRunsOf, runOfCall } from "../runners/fragments.ts";
import { runsOfCall } from "../inference/fragments.ts";
import { streamDomain } from "../../db/domains.ts";
import { patchRows } from "./row-patch.ts";
import type { CallAccounting, NewWorkspaceCall, ToolCallQuery, WorkspaceCallRow } from "./types.ts";
import { atomically, retryRows } from "../../db/rows.ts";

/** Tools whose results carry images. */
export const IMAGE_TOOLS = ["screenshot", "read"];
/** How long after its workspace ended a call keeps its image bytes. */
export const IMAGE_KEEP_MS = 30 * 24 * 3600_000;
const PRUNE_BATCH = 200;
const NUMERIC = ["workspace_id", "n", "run_id"] as const;
const STUCK = { text: "failed: the process running this call ended before it finished, so its outcome is unknown; check the workspace and call it again", isError: true, infra: true };

/** `created_at` (ISO text) in epoch ms, within float error; compared with a 0.5 ms margin so an equal ms counts as not before. */
const createdMs = (eb: any) => eb(eb.parens(eb.fn("julianday", [eb.ref("created_at")]), "-", eb.lit(2440587.5)), "*", eb.lit(86400000));

/**
 * When the bound call's work started (the first call not in `ownTools` since the call was queued) and the tool and result of each such
 * call. `since` is `runners.fragments.callSince` embedded; a call never queued gives no rows. `own`: only the calls the call's own
 * leases made, not those of sibling calls in the same workspace. 2 statements in one wave.
 */
export async function loadWorkspaceCallSince(db: Db, workspaceId: number, callId: number, ownTools: string[], o: { own?: boolean } = {}): Promise<{ firstWorkAt: string | null; stats: { tool: string; result: string | null }[] }> {
  const q = queryDb(db);
  const since = (b: any) => b.where("workspace_id", "=", workspaceId).where(kx.inList(db, "tool", ownTools, "text", true))
    .where((eb: any) => eb(createdMs(eb), ">=", eb(callSince(eb, eb.lit(callId)), "-", eb.lit(0.5))))
    .$if(o.own === true, (x: any) => x.where("run_id", "in", runsOfCall(db, callId)));
  const [first, stats] = await db.together(() => Promise.all([
    q.get(since(q.k.selectFrom("main.workspace_calls").select("created_at")).orderBy("id").limit(1)) as Promise<{ created_at: string } | undefined>,
    q.all(since(q.k.selectFrom("main.workspace_calls").select(["tool", "result"])).orderBy("id")) as Promise<{ tool: string; result: string | null }[]>,
  ]));
  return { firstWorkAt: first?.created_at ?? null, stats };
}

/** The newest tool call in the workspace that any run (lease) of remote call `callId` made: its tool, state and times; null for none. 1 statement. */
export async function loadLastCallOf(db: Db, workspaceId: number, callId: number): Promise<{ tool: string; state: string; createdAt: string; startedAt: string | null; finishedAt: string | null } | null> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("main.workspace_calls").select(["tool", "state", "created_at", "started_at", "finished_at"]).where("workspace_id", "=", workspaceId)
    .where("run_id", "in", runsOfCall(db, callId)).orderBy("id", "desc").limit(1));
  return r ? { tool: r.tool, state: r.state, createdAt: r.created_at, startedAt: r.started_at, finishedAt: r.finished_at } : null;
}

/**
 * Batched insert returning ids, in row order: one statement per batch, after the insert locks of the workspaces' call streams,
 * so a workspace's calls commit in id order and the dashboard's live refresh (loadWorkspaceCalls `after`) skips none.
 */
export async function addWorkspaceCalls(db: Db, rows: NewWorkspaceCall[]): Promise<number[]> {
  if (!rows.length) return [];
  const q = queryDb(db);
  const parts = kx.batches(rows);
  return await atomically(db, parts.length + 1, async () => {
    await db.lockStreams([...new Set(rows.map((r) => streamDomain("workspace_calls", r.workspace_id)))]);
    const ids: number[] = [];
    for (const part of parts) ids.push(...(await q.all(q.k.insertInto("main.workspace_calls").values(part).returning("id"))).map((r) => Number(r.id)));
    return ids;
  });
}

/**
 * Batched settle, start or refuse by id, with compare-and-set on `where` (the states the row must be in) and on `heldBy` (the
 * holder the row must still name); returns the ids changed. Values are set as given.
 */
export async function markCalls(db: Db, rows: { id: number; where?: string[]; heldBy?: string | null; set: Partial<Omit<WorkspaceCallRow, "id">> }[]): Promise<Set<number>> {
  return await patchRows(db, "workspace_calls", rows.map((r) => ({ id: r.id, from: r.where, set: r.set, ...(r.heldBy !== undefined && { where: { held_by: r.heldBy } }) })), NUMERIC);
}

/** True while no workspace tool host holds the workspace's serve lease (src/build/workspace-host.ts): its holder serves every call. */
const unhosted = (db: Db, workspaceId: number) => (eb: any) => eb.not(eb.exists(queryDb(db).k.selectFrom("main.workspaces").select(eb.lit(1).as("one"))
  .where("id", "=", workspaceId).where("served_by", "is not", null).where("served_until", ">=", new Date().toISOString())));

/**
 * Starts the queued calls of the workspace that belong to the live lease of `callId`: one `UPDATE ... RETURNING`. The arguments
 * returned are the stored ones in full; the caller cuts the row's copy to its record size with `markCalls`. None while a
 * workspace tool host holds the workspace. `deadlineAt`: the claimed rows' deadline until their exec starts (null: none).
 */
export async function claimQueuedCalls(db: Db, workspaceId: number, callId: number, holder: string, deadlineAt: string | null = null): Promise<{ id: number; tool: string; args: string; runId: number | null }[]> {
  const q = queryDb(db);
  const rows = await atomically(db, 1, async () => await q.all(q.k.updateTable("main.workspace_calls").set({ state: "running", started_at: new Date().toISOString(), held_by: holder, deadline_at: deadlineAt })
    .where("workspace_id", "=", workspaceId).where("state", "=", "queued").where("run_id", "=", leasedRunOf(db, callId)).where(unhosted(db, workspaceId)).returning(["id", "tool", "args", "run_id"])));
  return rows.map((r) => ({ id: Number(r.id), tool: r.tool, args: r.args, runId: r.run_id === null ? null : Number(r.run_id) })).sort((a, b) => a.id - b.id);
}

/** The shell calls of one model run in the workspace that the pod ran (they have a call number). 1 statement. */
export async function loadRunShells(db: Db, workspaceId: number, runId: number): Promise<number[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.workspace_calls").select("id").where("workspace_id", "=", workspaceId).where("run_id", "=", runId)
    .where("tool", "=", "shell").where("n", "is not", null));
  return rows.map((r) => Number(r.id)).sort((a, b) => a - b);
}

/** The run of the call's last lease when the call failed (ended without a reply), else null. 1 statement. */
export async function loadFailedRunOf(db: Db, callId: number): Promise<number | null> {
  const r = await queryDb(db).get(runOfCall(db, callId).select("state"));
  return r?.run_id == null || (r as { state?: string }).state !== "failed" ? null : Number(r.run_id);
}

/** The workspaces of `pairs` with a call claimQueuedCalls would claim. 1 statement. */
export async function loadQueuedWorkspaces(db: Db, pairs: { workspaceId: number; callId: number }[]): Promise<Set<number>> {
  if (!pairs.length) return new Set();
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.workspace_calls").select("workspace_id").distinct().where(kx.inList(db, "workspace_id", pairs.map((p) => p.workspaceId), "bigint"))
    .where("state", "=", "queued").where((eb) => eb("run_id", "in", leasedRunsOf(db, pairs.map((p) => p.callId)))));
  return new Set(rows.map((r) => Number(r.workspace_id)));
}

/** Refuses the queued calls of the workspace under the last run of `callId` (no live lease needed) with `result`; returns their ids. */
export async function refuseQueuedCalls(db: Db, workspaceId: number, callId: number, result: string): Promise<number[]> {
  const q = queryDb(db);
  const rows = await retryRows(db, () => atomically(db, 1, async () => await q.all(q.k.updateTable("main.workspace_calls").set({ state: "failed", result, finished_at: new Date().toISOString() })
    .where("workspace_id", "=", workspaceId).where("state", "=", "queued").where("run_id", "=", runOfCall(db, callId)).returning("id"))));
  return rows.map((r) => Number(r.id)).sort((a, b) => a - b);
}

/** Calls of the live lease of `callId` still marked running (a dead process left them), for takeover; oldest first. None while a workspace tool host holds the workspace. */
export async function loadRunningCalls(db: Db, workspaceId: number, callId: number): Promise<WorkspaceCallRow[]> {
  const q = queryDb(db);
  return await q.all(q.k.selectFrom("main.workspace_calls").selectAll().where("workspace_id", "=", workspaceId).where("state", "=", "running")
    .where("run_id", "=", leasedRunOf(db, callId)).where(unhosted(db, workspaceId)).orderBy("id"));
}

/**
 * Fails calls running more than `marginMs` past their deadline: the process that ran them died. A claimed tool call has one from
 * its claim, then from its exec; rows without a deadline are the relay's own. The margin must be longer than the relay's longest
 * wait between polls of a row (src/build/workspace-relay.ts: its safety poll and keep-alive tick), so a live relay always reaches
 * a row past its deadline first and settles it with its own `start: "relay"` result; only rows whose relay or process is gone
 * reach this sweep, which marks them `infra`. The rows of a running agent build (`agent-build`, src/build/agent-workspaces.ts) are
 * left: the runner that restarts decides each one (a line's start row may still run in the pod, and the resumed build hands it
 * back to the session). Returns the ids failed, in order. A row write: a compare-and-set on each call's running state, as a settle
 * of the call is (markCalls).
 */
export async function failStuckCalls(db: Db, nowIso: string, marginMs: number): Promise<number[]> {
  const q = queryDb(db);
  const before = new Date(Date.parse(nowIso) - marginMs).toISOString();
  const rows = await retryRows(db, () => atomically(db, 1, async () => await q.all(q.k.updateTable("main.workspace_calls").set({ state: "failed", result: JSON.stringify(STUCK), finished_at: nowIso })
    .where("state", "=", "running").where("deadline_at", "is not", null).where("deadline_at", "<", before)
    .where((eb) => eb.or([eb("parent_id", "is", null), eb("parent_id", "not in", eb.selectFrom("main.workspace_calls as b").select("b.id").where("b.tool", "=", "agent-build").where("b.state", "=", "running"))]))
    .returning("id"))));
  return rows.map((r) => Number(r.id)).sort((a, b) => a - b);
}

/** The state, result and deadline of one call (of the workspace when given), or null; callers wrap it in `db.fresh`. */
export async function loadCallResult(db: Db, id: number, workspaceId?: number): Promise<{ state: string; result: string | null; deadline_at: string | null } | null> {
  const q = queryDb(db);
  return (await q.get(q.k.selectFrom("main.workspace_calls").select(["state", "result", "deadline_at"]).where("id", "=", id)
    .$if(workspaceId !== undefined, (b) => b.where("workspace_id", "=", workspaceId!)))) ?? null;
}

/** How far back, at least, countStartDeadlines reads in one step when it looks for the start of the current run of start-deadline failures. */
export const START_DEADLINE_LOOKBACK_MS = 24 * 3600_000;
/** Rows countStartDeadlines reads per statement while walking back. */
const START_DEADLINE_PAGE = 500;

/**
 * Tool calls that failed at a start deadline in the `windowMs` before `nowMs`, by where: their exec into the pod did not start
 * in either try (`exec`, marked by the session), or the relay had no result by the call's deadline (`relay`). `since`: when the
 * current run of such failures began, the oldest failure reached walking back from the newest while each is less than `windowMs`
 * before the next; null with none in the window. The counts come from one grouped statement; the walk reads newest first in pages,
 * in steps of max(START_DEADLINE_LOOKBACK_MS, windowMs), and goes on past a step's start only while the run does, so it ends at
 * the first real gap however long the run is. 1 statement, plus 1 per page and step walked.
 */
export async function countStartDeadlines(db: Db, nowMs: number, windowMs: number): Promise<{ exec: number; relay: number; since: string | null }> {
  const q = queryDb(db);
  const start = (eb: any) => kx.jsonText(db, eb.case().when(kx.jsonValid(db, "result")).then(eb.ref("result")).end(), "$.start");
  const counts = await q.all(q.k.selectFrom("main.workspace_calls")
    .select((eb) => [start(eb).as("start"), eb.fn.countAll<number>().as("n")] as const)
    .where("state", "=", "failed").where("finished_at", ">=", new Date(nowMs - windowMs).toISOString())
    .where((eb) => eb(start(eb), "in", ["exec", "relay"])).groupBy("start"));
  const out = { exec: 0, relay: 0, since: null as string | null };
  for (const c of counts) if (c.start === "exec" || c.start === "relay") out[c.start] = Number(c.n);
  if (!out.exec && !out.relay) return out;
  const step = Math.max(START_DEADLINE_LOOKBACK_MS, windowMs);
  let below: number | null = null, oldestMs = NaN;
  for (;;) {
    const lo: number = (below ?? nowMs) - step;
    const page = await q.all(q.k.selectFrom("main.workspace_calls").select("finished_at")
      .where("state", "=", "failed").where("finished_at", ">=", new Date(lo).toISOString())
      .$if(below !== null, (b) => b.where("finished_at", "<", new Date(below!).toISOString()))
      .where((eb) => eb(start(eb), "in", ["exec", "relay"])).orderBy("finished_at", "desc").limit(START_DEADLINE_PAGE));
    for (const r of page) {
      if (r.finished_at === null) continue;
      const ms = Date.parse(r.finished_at);
      if (out.since !== null && oldestMs - ms >= windowMs) return out;
      out.since = r.finished_at;
      oldestMs = ms;
    }
    if (out.since === null) return out;
    if (page.length === START_DEADLINE_PAGE) below = oldestMs;
    else if (oldestMs - lo >= windowMs) return out;
    else below = lo;
  }
}

/** Calls of the workspace for the tool session, oldest first: by id, ids, tool, call number `n` and the build that made them (all given filters apply). */
export async function loadToolCalls(db: Db, workspaceId: number, f: ToolCallQuery): Promise<WorkspaceCallRow[]> {
  if (f.ids && !f.ids.length) return [];
  const q = queryDb(db);
  return await q.all(q.k.selectFrom("main.workspace_calls").selectAll().where("workspace_id", "=", workspaceId)
    .$if(f.id !== undefined, (b) => b.where("id", "=", f.id!))
    .$if(!!f.ids, (b) => b.where(kx.inList(db, "id", f.ids!, "bigint")))
    .$if(f.tool !== undefined, (b) => b.where("tool", "=", f.tool!))
    .$if(f.n !== undefined, (b) => b.where("n", "=", f.n!))
    .$if(f.parentId !== undefined, (b) => b.where("parent_id", "=", f.parentId!))
    .orderBy("id"));
}

/** The bookkeeping of the workspace's calls of tools other than `skipTools`, oldest first; whole results are not read. 1 statement. */
export async function loadCallAccounting(db: Db, workspaceId: number, skipTools: readonly string[]): Promise<CallAccounting[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.workspace_calls")
    .select((eb) => {
      const res = eb.case().when(kx.jsonValid(db, "result")).then(eb.ref("result")).end();
      const arg = eb.case().when(kx.jsonValid(db, "args")).then(eb.ref("args")).end();
      const num = (path: string) => kx.jsonNum(db, res, `$.acct.${path}`);
      return ["id", "n", "run_id", "tool", "state", "started_at", num("ms").as("ms"), num("bytes").as("bytes"), num("bg").as("bg"), num("limit").as("lim"), num("ref").as("ref"),
        num("ended").as("ended"), num("images").as("images"), num("later").as("later"), kx.jsonBool(db, arg, "$.background").as("background"), kx.jsonNum(db, arg, "$.timeout_sec").as("timeout")] as const;
    })
    .where("workspace_id", "=", workspaceId).$if(skipTools.length > 0, (b) => b.where("tool", "not in", [...skipTools])).orderBy("id"));
  const n = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
  return rows.map((r) => ({
    id: Number(r.id), n: n(r.n), run_id: n(r.run_id), tool: r.tool, state: r.state, started_at: r.started_at, ms: n(r.ms), bytes: n(r.bytes), bg: n(r.bg), lim: n(r.lim), ref: n(r.ref),
    ended: n(r.ended), images: n(r.images), later: n(r.later), background: Number(r.background) === 1 ? 1 : 0, timeout: n(r.timeout),
  }));
}

/** Image calls of the run (`runId` null: calls with no run) before call `beforeId` that still keep their image bytes. */
export async function countKeptImages(db: Db, workspaceId: number, runId: number | null, beforeId: number): Promise<number> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("main.workspace_calls").select((eb) => eb.fn.countAll<number>().as("n"))
    .where("workspace_id", "=", workspaceId).where("id", "<", beforeId).where(kx.inList(db, "tool", IMAGE_TOOLS))
    .where((eb) => runId === null ? eb("run_id", "is", null) : eb("run_id", "=", runId))
    .where(kx.jsonType(db, "result", "$.images[0].data"), "=", "text"));
  return Number(r?.n ?? 0);
}

/** A stored result with its images as type, size and hash plus `note`; null when it has no images or is not JSON. */
export function stubbedImages(stored: string, note: string): string | null {
  let o: { images?: { data?: unknown; mimeType?: unknown }[] };
  try { o = JSON.parse(stored) as typeof o; } catch { return null; }
  if (!Array.isArray(o.images)) return null;
  const images = o.images.map((i) => {
    if (typeof i?.data !== "string") return i;
    const bytes = Buffer.from(i.data, "base64");
    return { mimeType: i.mimeType, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), note };
  });
  return JSON.stringify({ ...o, images });
}

/** Replaces stored results with their stubs where the row still holds `stored` (compare-and-set): one statement per 10,000 rows. Returns the rows changed. */
export async function stubImages(db: Db, rows: { id: number; stored: string; stubbed: string }[]): Promise<number> {
  if (!rows.length) return 0;
  const q = queryDb(db);
  const parts = kx.chunks(rows);
  return await atomically(db, parts.length, async () => {
    let n = 0;
    for (const part of parts) {
      const v = kx.valuesTable(db, part, { id: "bigint", stored: "text", stubbed: "text" }, "v");
      n += Number((await q.run(q.k.updateTable("main.workspace_calls").from(v).set((eb) => ({ result: eb.ref("v.stubbed") }))
        .whereRef("main.workspace_calls.id", "=", "v.id").whereRef("main.workspace_calls.result", "=", "v.stored"))).changes);
    }
    return n;
  });
}

/**
 * One batch of the image prune: up to 200 image calls after id `after` in workspaces that ended more than IMAGE_KEEP_MS before `nowMs`
 * and still keep image bytes, stubbed. `rows` is the batch size (0: done), `last` the id to continue after. 2 statements.
 */
export async function pruneWorkspaceImageBatch(db: Db, nowMs: number, after: number): Promise<{ rows: number; last: number }> {
  const before = new Date(nowMs - IMAGE_KEEP_MS).toISOString();
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.workspace_calls as c").innerJoin("main.workspaces as w", "w.id", "c.workspace_id").select(["c.id", "c.result"])
    .where("w.ended_at", "is not", null).where("w.ended_at", "<", before).where(kx.inList(db, "c.tool", IMAGE_TOOLS))
    .where("c.id", ">", after).where(kx.jsonType(db, "c.result", "$.images[0].data"), "=", "text").orderBy("c.id").limit(PRUNE_BATCH));
  if (!rows.length) return { rows: 0, last: after };
  const note = `${IMAGE_KEEP_MS / 86_400_000} days after the workspace ended`;
  const stubs = rows.flatMap((r) => {
    const stubbed = r.result === null ? null : stubbedImages(r.result, note);
    return stubbed === null ? [] : [{ id: Number(r.id), stored: r.result!, stubbed }];
  });
  await stubImages(db, stubs);
  return { rows: rows.length, last: Number(rows.at(-1)!.id) };
}

/** The `seed` calls of the workspaces still marked running, oldest first. 1 statement. */
export async function loadRunningSeeds(db: Db, workspaceIds: number[]): Promise<{ id: number; workspace_id: number; args: string; deadline_at: string | null; held_by: string | null }[]> {
  if (!workspaceIds.length) return [];
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.workspace_calls").select(["id", "workspace_id", "args", "deadline_at", "held_by"])
    .where(kx.inList(db, "workspace_id", workspaceIds, "bigint")).where("tool", "=", "seed").where("state", "=", "running").orderBy("id"));
  return rows.map((r) => ({ id: Number(r.id), workspace_id: Number(r.workspace_id), args: r.args, deadline_at: r.deadline_at, held_by: r.held_by }));
}
