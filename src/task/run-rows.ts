// A task run's own rows, kept for the run: its task (the stop check before every turn and push), its steer record (a review's
// steering before and after each turn), and its session's workspace. Each look reads the change counters of their topics
// (src/data/task RUN_ROW_TOPICS) and, in the same statement, only the rows whose topic's counter moved since they were read
// (readRunRows), so a look costs one statement and reads a row again only after a write to its table committed.
//
// A wake of the run (every start of its job: its first, one resumed after a restart, or one woken from a park) looks once more widely (`wake`): in the same statement
// it also reads the item's sessions, the run's passes record, its call with the session it continues and the prompt it was queued
// with, the calls bound to the run's workspace, and the environments, the repo and the item. The resume path takes these instead
// of a read of its own each (src/task/session.ts cutOff, the turn that adopts the call, the item's inputs, the turn's prompt), each
// once, except the call's origin (fixed when the call is queued, so it is served on every read): a later read of the same thing
// reads again. A start that may wait for its workspace (a first start, or one going on from a stop) drops the environments, the repo and the item (`dropSlow`), so its
// inputs read them after the wait. The environments, the repo and the item change seldom: they are kept per
// database handle and run, so the run's next wake in the same process skips reading them again while their counters stand; they
// are dropped when the run ends (`end`), and the oldest are dropped past KEPT_RUNS_MAX runs (a run that parked here may end in
// another process).
import type { Db } from "../db/index.ts";
import type { BoundCall, EnvRecord, WorkspaceRow } from "../data/build/index.ts";
import type { ItemOf, RepoRow } from "../data/mirror/index.ts";
import type { CallOrigin, CallSummary } from "../data/runners/index.ts";
import { readRunRows, type RunRowPart } from "../data/task/index.ts";
import type { ItemKey } from "../item/contract.ts";
import type { ItemSession, PassRecord, ReviewSteer, Task, TaskState } from "./contract.ts";

/** The parts kept for a run across its wakes in one process, with the counter each was read at. */
type Kept = { envs?: { seq: number; value: EnvRecord[] }; repo?: { seq: number; name: string; value: RepoRow | null }; item?: { seq: number; key: string; value: ItemOf<"ref"> | null } };

/** The most runs a handle keeps rows for. */
export const KEPT_RUNS_MAX = 256;
/** Per database handle, per run id, oldest first: what the run's wakes keep. */
const keptRuns = new WeakMap<Db, Map<number, Kept>>();
const keptOf = (db: Db, runId: number): Kept => {
  let runs = keptRuns.get(db);
  if (!runs) keptRuns.set(db, (runs = new Map()));
  let k = runs.get(runId);
  if (!k) {
    runs.set(runId, (k = {}));
    for (const id of runs.keys()) {
      if (runs.size <= KEPT_RUNS_MAX) break;
      runs.delete(id);
    }
  }
  return k;
};

/** What a wake read that is served once (its first reader takes it), except the calls' origins (`origin`). */
type Once = {
  sessions?: ItemSession[]; calls: Map<number, CallSummary | null>; origins: Map<number, CallOrigin | null>; bound: Map<number, BoundCall[]>; pass?: PassRecord | null;
  envs?: EnvRecord[]; repos: Map<string, RepoRow | null>; items: Map<string, ItemOf<"ref"> | null>; workspaces: Map<number, WorkspaceRow | null>;
};
const keyOf = (k: ItemKey): string => `${k.repo}#${k.number}`;

export class RunRows {
  readonly #db: Db;
  readonly taskId: number;
  readonly runId: number | null;
  #task: Task | null | undefined;
  #workspaceId: number | null = null;
  #workspace: WorkspaceRow | null | undefined;
  #steer: ReviewSteer | null | undefined;
  #seqs: Partial<Record<RunRowPart, number>> = {};
  #once: Once = { calls: new Map(), origins: new Map(), bound: new Map(), repos: new Map(), items: new Map(), workspaces: new Map() };

  constructor(db: Db, taskId: number, runId: number | null = null) {
    this.#db = db;
    this.taskId = taskId;
    this.runId = runId;
  }

  /** One look: the counters, and the rows whose counter moved (all of them at the first look, and for a workspace not read yet). */
  async #look(workspaceId: number | null, wake?: { item: ItemKey; callIds: readonly number[] }): Promise<void> {
    if (workspaceId !== null && workspaceId !== this.#workspaceId) {
      this.#workspaceId = workspaceId;
      this.#workspace = undefined;
      delete this.#seqs.workspace;
    }
    const kept = wake && this.runId !== null ? keptOf(this.#db, this.runId) : null;
    const item = wake ? keyOf(wake.item) : "";
    const seqs: Partial<Record<RunRowPart, number>> = {
      ...this.#seqs, ...(kept && { envs: kept.envs?.seq, ...(kept.repo?.name === wake!.item.repo && { repo: kept.repo.seq }), ...(kept.item?.key === item && { item: kept.item.seq }) }),
    };
    const r = await readRunRows(this.#db, { taskId: this.taskId, workspaceId: this.#workspaceId, ...(this.runId !== null && { runId: this.runId }), ...(wake && { wake }), kept: seqs });
    if (r.task !== undefined) {
      this.#task = r.task;
      this.#seqs.task = r.seqs.task;
    }
    if (r.workspace !== undefined && this.#workspaceId !== null) {
      this.#workspace = r.workspace;
      this.#seqs.workspace = r.seqs.workspace;
    }
    if (r.steer !== undefined) {
      this.#steer = r.steer;
      this.#seqs.steer = r.seqs.steer;
    }
    if (!wake) return;
    const envs = r.envs ?? kept?.envs?.value, repo = r.repo !== undefined ? r.repo : kept?.repo?.value, itemRow = r.item !== undefined ? r.item : kept?.item?.value;
    if (kept) {
      if (r.envs !== undefined) kept.envs = { seq: r.seqs.envs, value: r.envs };
      if (r.repo !== undefined) kept.repo = { seq: r.seqs.repo, name: wake.item.repo, value: r.repo };
      if (r.item !== undefined) kept.item = { seq: r.seqs.item, key: item, value: r.item };
    }
    this.#once = {
      sessions: r.sessions ?? [], ...(r.pass !== undefined && { pass: r.pass }),
      calls: new Map(wake.callIds.map((id) => [id, r.calls?.get(id) ?? null])), origins: new Map(wake.callIds.map((id) => [id, r.origins?.get(id) ?? null])),
      bound: new Map(this.#workspaceId !== null && r.bound ? [[this.#workspaceId, r.bound]] : []),
      workspaces: new Map(this.#workspaceId !== null && this.#workspace !== undefined ? [[this.#workspaceId, this.#workspace]] : []),
      ...(envs && { envs }), repos: new Map(repo !== undefined ? [[wake.item.repo, repo]] : []), items: new Map(itemRow !== undefined ? [[item, itemRow]] : []),
    };
  }

  /**
   * The wake's look, before the run goes on from where its job left it: the run's call `callId` and workspace `workspaceId` as they
   * are now, with the parts RunRowsWake names.
   */
  async wake(o: { item: ItemKey; callId: string | null; workspaceId: string | null }): Promise<void> {
    const id = o.callId === null ? NaN : Number(o.callId);
    const ws = o.workspaceId === null ? NaN : Number(o.workspaceId);
    await this.#look(Number.isSafeInteger(ws) ? ws : null, { item: o.item, callIds: Number.isSafeInteger(id) ? [id] : [] });
  }

  /** The task as it is now; null when it is gone. */
  async task(): Promise<Task | null> {
    await this.#look(null);
    return this.#task ?? null;
  }

  /** The task's state as it is now; null when it is gone. */
  async taskState(): Promise<TaskState | null> {
    return (await this.task())?.state ?? null;
  }

  /** Workspace `id` as it is now (the run's workspace from now on); null when it is gone. */
  async workspace(id: number): Promise<WorkspaceRow | null> {
    await this.#look(id);
    return this.#workspace ?? null;
  }

  /**
   * The run's steer record as it is now (one look). Never the record of an earlier look: sibling passes share these rows, and the
   * stop check of a turn is followed by placing inputs and routing, so a look made for one reader may be older than a write the
   * next reader must see.
   */
  async steerRecord(): Promise<ReviewSteer | null> {
    if (this.runId === null) throw new Error(`task ${this.taskId}: the run's rows are kept without its run`);
    await this.#look(null);
    return this.#steer ?? null;
  }

  /** The item's sessions the wake read; undefined once taken, or with no wake. */
  sessions(): ItemSession[] | undefined {
    const s = this.#once.sessions;
    delete this.#once.sessions;
    return s;
  }

  /** The run's passes record the wake read (null: none); undefined once taken, or with no wake. */
  passRecord(): PassRecord | null | undefined {
    const p = this.#once.pass;
    delete this.#once.pass;
    return p;
  }

  /** Call `id` as the wake read it (null: gone); undefined once taken, or when the wake did not read it. */
  call(id: number): CallSummary | null | undefined {
    return take(this.#once.calls, id);
  }

  /**
   * The session call `id` continues and the prompt it was queued with, as the wake read them (null: gone); undefined when the wake
   * did not read it. Not taken: both are fixed when the call is queued.
   */
  origin(id: number): CallOrigin | null | undefined {
    return this.#once.origins.get(id);
  }

  /** The queued or leased calls bound to workspace `id`, as the wake read them; undefined as for `call`. */
  bound(id: number): BoundCall[] | undefined {
    return take(this.#once.bound, id);
  }

  /** Workspace `id`'s row as the wake read it (null: gone); undefined as for `call`. */
  wokenWorkspace(id: number): WorkspaceRow | null | undefined {
    return take(this.#once.workspaces, id);
  }

  /** The environments' rows (without their tasks) as the wake read or kept them; undefined once taken, or with no wake. */
  envs(): EnvRecord[] | undefined {
    const e = this.#once.envs;
    delete this.#once.envs;
    return e;
  }

  /** Repo `name`'s row as the wake read or kept it (null: none); undefined as for `envs`, or for another repo. */
  repo(name: string): RepoRow | null | undefined {
    return take(this.#once.repos, name);
  }

  /** Item `key`'s `ref` row as the wake read or kept it (null: not mirrored); undefined as for `envs`, or for another item. */
  item(key: ItemKey): ItemOf<"ref"> | null | undefined {
    return take(this.#once.items, keyOf(key));
  }

  /** Drops the environments, repo and item the wake read: a run that waits for its workspace reads them again after the wait. */
  dropSlow(): void {
    delete this.#once.envs;
    this.#once.repos.clear();
    this.#once.items.clear();
  }

  /** The run ended: what its wakes kept is dropped. */
  end(): void {
    if (this.runId !== null) keptRuns.get(this.#db)?.delete(this.runId);
  }
}

function take<K, V>(m: Map<K, V>, k: K): V | undefined {
  if (!m.has(k)) return undefined;
  const v = m.get(k);
  m.delete(k);
  return v;
}
