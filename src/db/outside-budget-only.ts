// The outside-author protection is the per-author daily budget alone: the rows of the instance-wide breaker that held every
// outside author's new items (its `stage_trips` row, its threshold setting and the holds it made) go. Idempotent.
// Runs on SQLite with backfill() (src/db.ts) and on Postgres inside migratePg's transaction (src/db/pg-triggers.ts).
import type { DatabaseSync } from "node:sqlite";
import type { PgClient } from "./pg-triggers.ts";

/** Part of the Postgres stamp, so a database migrated before this code reaches the migration. */
export const OUTSIDE_BUDGET_ONLY_VERSION = 1;

const STATEMENTS = (main: string): string[] => [
  `DELETE FROM ${main}stage_trips WHERE stage = 'outside-surge'`,
  `DELETE FROM ${main}settings WHERE key = 'outside_surge_per_hour'`,
  `DELETE FROM ${main}outside_holds WHERE reason = 'surge'`,
];

export function outsideBudgetOnlySqlite(db: DatabaseSync): void {
  for (const q of STATEMENTS("main.")) db.exec(q);
}

export async function outsideBudgetOnlyPg(client: PgClient): Promise<void> {
  for (const q of STATEMENTS("")) await client.query(q);
}
