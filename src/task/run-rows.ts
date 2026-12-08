// A task run's own rows, kept for the run: its task (the stop check before every turn and push) and its session's workspace. Each
// look reads the change counters of their topics (src/data/task RUN_ROW_TOPICS) and, in the same statement, only the rows whose
// topic's counter moved since they were read (readRunRows), so a look costs one statement and reads a row again only after a write
// to its table committed.
import type { Db } from "../db/index.ts";
import type { WorkspaceRow } from "../data/build/index.ts";
import { readRunRows } from "../data/task/index.ts";
import type { Task, TaskState } from "./contract.ts";

export class RunRows {
  readonly #db: Db;
  readonly taskId: number;
  #task: Task | null | undefined;
  #workspaceId: number | null = null;
  #workspace: WorkspaceRow | null | undefined;
  #kept: { task?: number; workspace?: number } = {};

  constructor(db: Db, taskId: number) {
    this.#db = db;
    this.taskId = taskId;
  }

  /** One look: the counters, and the rows whose counter moved (all of them at the first look, and for a workspace not read yet). */
  async #look(workspaceId: number | null): Promise<void> {
    if (workspaceId !== null && workspaceId !== this.#workspaceId) {
      this.#workspaceId = workspaceId;
      this.#workspace = undefined;
      delete this.#kept.workspace;
    }
    const kept = { ...this.#kept };
    const r = await readRunRows(this.#db, { taskId: this.taskId, workspaceId: this.#workspaceId, kept });
    if (r.task !== undefined) {
      this.#task = r.task;
      this.#kept.task = r.seqs.task;
    }
    if (r.workspace !== undefined && this.#workspaceId !== null) {
      this.#workspace = r.workspace;
      this.#kept.workspace = r.seqs.workspace;
    }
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
}
