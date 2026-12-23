// Once, at the release where a new car takes a spare integration PR an ended car left (src/merge/train/outside.ts prSlots): every
// car that had ended by then gets `pr_retired` = 1. The code before closed the PR of every ended car that no rebuilt car took over,
// and a taken-over PR is on an active car's branch, so none of them is a spare. Runs on SQLite with backfill() (src/db.ts) and on
// Postgres inside migratePg's transaction (src/db/pg-triggers.ts); the CAR_PRS_RETIRED_DONE marker makes a second run change nothing,
// so cars that end later keep their PRs as spares.
import type { DatabaseSync } from "node:sqlite";
import type { PgClient } from "./pg-triggers.ts";

/** Part of the Postgres stamp, so a database migrated before this code reaches the migration; the marker decides whether it runs. */
export const CAR_PRS_RETIRED_VERSION = 1;
export const CAR_PRS_RETIRED_DONE = "car_prs_retired_done";

// The car states that are not active (src/data/merge/types.ts ACTIVE_BATCH).
const SET = (m: string): string => `UPDATE ${m}merge_batches SET pr_retired = 1 WHERE state NOT IN ('checking', 'open') AND pr_retired = 0`;

export function carPrsRetiredSqlite(db: DatabaseSync): void {
  if (db.prepare("SELECT 1 FROM main.settings WHERE key = ?").get(CAR_PRS_RETIRED_DONE)) return;
  db.exec(SET("main."));
  db.prepare("INSERT INTO main.settings (key, value) VALUES (?, '1') ON CONFLICT (key) DO NOTHING").run(CAR_PRS_RETIRED_DONE);
}

export async function carPrsRetiredPg(client: PgClient): Promise<void> {
  if ((await client.query("SELECT 1 FROM settings WHERE key = $1", [CAR_PRS_RETIRED_DONE])).rows.length) return;
  await client.query(SET(""));
  await client.query("INSERT INTO settings (key, value) VALUES ($1, '1') ON CONFLICT (key) DO NOTHING", [CAR_PRS_RETIRED_DONE]);
}
