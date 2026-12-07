// Once: every repo's stored optional checks that name a job of the SonarCloud workflow (an entry starting with SONAR_WORKFLOW)
// gain the workflow's prefix entry (SONAR_PREFIX) where they lack it, so every job of that workflow, also its test shards, fails no
// merge; a list without such an entry (an operator removed SonarCloud, or never had it) stays as it is, and unreadable values are
// left alone. Runs on SQLite with backfill() (src/db.ts) and on Postgres inside migratePg's transaction (src/db/pg-triggers.ts);
// the SONAR_PREFIX_DONE marker makes a second run change nothing.
import type { DatabaseSync } from "node:sqlite";
import type { PgClient } from "./pg-triggers.ts";

/** Part of the Postgres stamp, so a database migrated before this code reaches the migration; the marker decides whether it runs. */
export const SONAR_PREFIX_VERSION = 1;
export const SONAR_PREFIX_DONE = "optional_checks_sonar_prefix";
/** The entry the stored lists gain; one of DEFAULT_OPTIONAL_CHECKS (src/core/rules.ts). */
const SONAR_PREFIX = "sonarcloud / *";
/** The text SONAR_PREFIX matches: a list with an entry starting with it names a job of the workflow. */
const SONAR_WORKFLOW = "sonarcloud / ";

type Row = { key: string; value: string | null };

/** The stored lists that name a SonarCloud workflow job but lack SONAR_PREFIX, with it appended. */
function updated(rows: Row[]): Row[] {
  const out: Row[] = [];
  for (const r of rows) {
    let list: unknown;
    try { list = JSON.parse(r.value ?? "[]"); } catch { continue; }
    if (!Array.isArray(list)) continue;
    if (list.includes(SONAR_PREFIX)) continue;
    if (!list.some((e) => typeof e === "string" && e.startsWith(SONAR_WORKFLOW))) continue;
    out.push({ key: r.key, value: JSON.stringify([...list, SONAR_PREFIX]) });
  }
  return out;
}

const ROWS = (main: string) => `SELECT key, value FROM ${main}settings WHERE key LIKE 'optional\\_checks:%' ESCAPE '\\'`;
const DONE = (main: string) => `SELECT 1 FROM ${main}settings WHERE key = '${SONAR_PREFIX_DONE}'`;

export function sonarPrefixSqlite(db: DatabaseSync): void {
  if (db.prepare(DONE("main.")).get()) return;
  const put = db.prepare("UPDATE main.settings SET value = ? WHERE key = ?");
  for (const r of updated(db.prepare(ROWS("main.")).all() as Row[])) put.run(r.value, r.key);
  db.prepare("INSERT INTO main.settings (key, value) VALUES (?, '1') ON CONFLICT (key) DO NOTHING").run(SONAR_PREFIX_DONE);
}

export async function sonarPrefixPg(client: PgClient): Promise<void> {
  if ((await client.query(DONE(""))).rows.length) return;
  for (const r of updated((await client.query(ROWS(""))).rows as Row[])) await client.query("UPDATE settings SET value = $1 WHERE key = $2", [r.value, r.key]);
  await client.query("INSERT INTO settings (key, value) VALUES ($1, '1') ON CONFLICT (key) DO NOTHING", [SONAR_PREFIX_DONE]);
}
