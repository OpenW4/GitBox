// Once: every repo whose Review switch is on (tracked_repos.pipeline) gets its Fix and Merge switches on too (fix_on, merge_on),
// with the Review switch's who and when, so it keeps doing every kind of automatic work it did under a single switch. A repo whose
// Review switch is off keeps all three off. Runs on SQLite with backfill() (src/db.ts) and on Postgres inside migratePg's
// transaction (src/db/pg-triggers.ts), after the switch-off of unapproved repos; the REPO_GATES_DONE marker makes a second run
// change nothing.
import type { DatabaseSync } from "node:sqlite";
import type { PgClient } from "./pg-triggers.ts";

/** Part of the Postgres stamp, so a database migrated before this code reaches the migration; the marker decides whether it runs. */
export const REPO_GATES_VERSION = 1;
export const REPO_GATES_DONE = "repo_gates_done";

const UPDATE = (main: string) => `UPDATE ${main}tracked_repos SET fix_on = 1, fix_by = switched_by, fix_at = switched_at,
    merge_on = 1, merge_by = switched_by, merge_at = switched_at
  WHERE pipeline = 1`;
const DONE = (main: string) => `SELECT 1 FROM ${main}settings WHERE key = '${REPO_GATES_DONE}'`;

export function repoGatesSqlite(db: DatabaseSync): void {
  if (db.prepare(DONE("main.")).get()) return;
  db.exec(UPDATE("main."));
  db.prepare("INSERT INTO main.settings (key, value) VALUES (?, '1') ON CONFLICT (key) DO NOTHING").run(REPO_GATES_DONE);
}

export async function repoGatesPg(client: PgClient): Promise<void> {
  if ((await client.query(DONE(""))).rows.length) return;
  await client.query(UPDATE(""));
  await client.query("INSERT INTO settings (key, value) VALUES ($1, '1') ON CONFLICT (key) DO NOTHING", [REPO_GATES_DONE]);
}
