// Opening a database from before repo owners were explicit (src/db/owners-explicit.ts) stores the home owner once, gives every
// tracked repo without a `repos` row one under the old home org, fills in empty owners with it, and lists the added rows in
// one `owners-explicit` audit row. The marker keeps a later open from adding anything again.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { SCRATCH } from "./scratch.ts";
import { connectDb, type Db } from "./helpers/raw-db.ts";
import { needsPg, sqliteOnly, testDatabase } from "./test-db.ts";
import { loadPg } from "../src/db/open.ts";
import { migratePg } from "../src/db/pg-triggers.ts";
import { OWNERS_EXPLICIT_DONE } from "../src/db/owners-explicit.ts";
import { MIGRATION_LOGIN } from "../src/db/switch-off-unapproved.ts";
import { HOME_OWNER_KEY } from "../src/owners.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "explicit-owners-"));
after(() => rmSync(dir, { recursive: true, force: true }));

/** The home org every repo without a stored owner belonged to before the migration. */
const OLD_HOME = "storytold";
const SKIP = sqliteOnly("SQLite data migration in src/db.ts backfill(); Postgres runs the same statements in migratePg");
const ENV_KEYS = ["AUTOCRAFT_HOME_OWNER", "CRAFT_AUTO_HOME_OWNER"] as const;

/** Runs `fn` with the home owner environment variable set to `value` (unset when undefined), then restores both spellings. */
async function withHomeEnv<T>(value: string | undefined, fn: () => Promise<T>): Promise<T> {
  const saved = ENV_KEYS.map((k) => process.env[k]);
  for (const k of ENV_KEYS) delete process.env[k];
  if (value !== undefined) process.env.AUTOCRAFT_HOME_OWNER = value;
  try {
    return await fn();
  } finally {
    ENV_KEYS.forEach((k, i) => (saved[i] === undefined ? delete process.env[k] : (process.env[k] = saved[i])));
  }
}

let n = 0;

/**
 * A database as an older release left it: `rowless` tracked without a `repos` row, `kept` tracked with its owner, `blank` a
 * `repos` row with an empty owner, and no marker, schema stamp or home owner (`stored` puts a home owner row back). Opened
 * again, the way the app opens it.
 */
async function upgraded(stored?: string): Promise<{ path: string; db: Db }> {
  const path = join(dir, `m${n++}.db`);
  const db = await connectDb(path);
  const at = "2026-01-01T00:00:00Z";
  await db.run(db.k.deleteFrom("tracked_repos"));
  await db.run(db.k.deleteFrom("repos"));
  for (const name of ["rowless", "kept"]) await db.run(db.k.insertInto("tracked_repos").values({ name, added_by: "op", added_at: at }));
  await db.run(db.k.insertInto("repos").values([{ name: "kept", owner: "octo-org" }, { name: "blank", owner: "" }]));
  await db.run(db.k.deleteFrom("settings").where("key", "in", [OWNERS_EXPLICIT_DONE, "schema_stamp", HOME_OWNER_KEY]));
  if (stored !== undefined) await db.run(db.k.insertInto("settings").values({ key: HOME_OWNER_KEY, value: stored }));
  await db.close();
  return { path, db: await connectDb(path) };
}

const owners = async (db: Db) => Object.fromEntries((await db.all(db.k.selectFrom("repos").select(["name", "owner"]))).map((r) => [r.name, r.owner]));
const setting = async (db: Db, key: string) => (await db.get(db.k.selectFrom("settings").select("value").where("key", "=", key)))?.value;
const audits = async (db: Db) => db.all(db.k.selectFrom("audit").select(["target", "details"]).where("action", "=", "owners-explicit").where("login", "=", MIGRATION_LOGIN));

/** The checks every upgrade makes: the old home org owns what had no owner, other owners stay, one audit row, the marker. */
async function assertUpgraded(db: Db, home: string): Promise<void> {
  assert.deepEqual(await owners(db), { rowless: OLD_HOME, blank: OLD_HOME, kept: "octo-org" });
  assert.equal(await setting(db, HOME_OWNER_KEY), home);
  const audit = await audits(db);
  assert.equal(audit.length, 1);
  assert.equal(audit[0]!.target, home);
  assert.deepEqual(JSON.parse(audit[0]!.details ?? "{}").rows, ["rowless"]);
  assert.ok(await setting(db, OWNERS_EXPLICIT_DONE));
}

test("an upgraded database gets the old home org as home owner and as owner of rowless and unowned repos, once", { skip: SKIP }, () => withHomeEnv(undefined, async () => {
  const { path, db } = await upgraded();
  await assertUpgraded(db, OLD_HOME);
  // An operator removes an added row: the migration does not run a second time.
  await db.run(db.k.deleteFrom("repos").where("name", "=", "rowless"));
  await db.run(db.k.deleteFrom("settings").where("key", "=", "schema_stamp"));
  await db.close();
  const third = await connectDb(path);
  assert.equal((await owners(third)).rowless, undefined);
  assert.equal((await audits(third)).length, 1);
  await third.close();
}));

test("the home owner comes from the environment variable, while rowless repos still go to the old home org", { skip: SKIP }, () => withHomeEnv("harborlight", async () => {
  const { db } = await upgraded();
  await assertUpgraded(db, "harborlight");
  await db.close();
}));

test("a valid stored home owner wins over the environment variable", { skip: SKIP }, () => withHomeEnv("harborlight", async () => {
  const { db } = await upgraded("lumenworks");
  await assertUpgraded(db, "lumenworks");
  await db.close();
}));

test("Postgres: migratePg makes the same upgrade, once", { skip: needsPg, timeout: 120_000 }, () => withHomeEnv(undefined, async () => {
  const t = await testDatabase("", "postgres", { empty: true });
  const pg = await loadPg();
  const client = new pg.Client({ connectionString: t.target, application_name: "test-owners-explicit" });
  await client.connect();
  try {
    const db = await t.open({ app: true });
    const at = "2026-01-01T00:00:00Z";
    await client.query("DELETE FROM tracked_repos");
    await client.query("DELETE FROM repos");
    await client.query("INSERT INTO tracked_repos (name, added_by, added_at) VALUES ('rowless', 'op', $1), ('kept', 'op', $1)", [at]);
    await client.query("INSERT INTO repos (name, owner) VALUES ('kept', 'octo-org'), ('blank', '')");
    await client.query("DELETE FROM settings WHERE key = ANY($1)", [[OWNERS_EXPLICIT_DONE, "schema_stamp", HOME_OWNER_KEY]]);
    await migratePg(client);
    await assertUpgraded(db, OLD_HOME);
    await client.query("DELETE FROM repos WHERE name = 'rowless'");
    await client.query("DELETE FROM settings WHERE key = 'schema_stamp'");
    await migratePg(client);
    assert.equal((await owners(db)).rowless, undefined);
    assert.equal((await audits(db)).length, 1);
  } finally {
    await client.end();
    await t.close();
  }
}));
