// A round's write (src/item/batch.ts reduceRound) when another writer moves one of its items between the round's facts load and
// its write: the moved item is left out of the write, the others commit, the moved item is taken again by the next round, and it
// ends as its own step ends on the moved row. On Postgres the write is pipelined and its guard (guardItemRows) fails the first
// try; the write then runs again on the locking read. On SQLite the locking read (lockItemRowsApplied) finds the move at once.
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { afterEach, test } from "node:test";
import type { ItemEvent, ItemKey } from "../src/item/contract.ts";
import { guardItemRows, lockItemRowsApplied } from "../src/data/item/index.ts";
import { ROUNDS, reduceRound, useRounds } from "../src/item/batch.ts";
import { eventKeyOf } from "../src/item/events.ts";
import { installFactsDeps, preloadFactsMany, shadowFacts } from "../src/item/facts.ts";
import type { ReduceDeps } from "../src/item/reduce.ts";
import { item, setup } from "./helpers/core-cost.ts";
import { T0, T1, type World } from "./world-db.ts";

shadowFacts(null);
afterEach(() => { installFactsDeps({}); useRounds(true); });

const ITEMS = [1, 2, 3];
const MOVED = 2;

/** AutoCraft's own push on each PR: each item's step writes a history line. */
const push = (n: number): ItemEvent => ({ item: item(n), at: T1, kind: "head-moved", head: `p${n}`.padEnd(40, "b"), own: true, pusher: null });
const units = () => ITEMS.map((n) => { const e = push(n); return { item: e.item as ItemKey, events: [e], at: e.at, kind: e.kind }; });

/**
 * `redone` false: the write's locking read finds the item's event applied, so the item stays in the write and its step applies
 * nothing, as its own step would.
 */
type Move = { name: string; redone?: false; before?: (w: World) => Promise<void>; move: (w: World) => Promise<void> };

const MOVES: Move[] = [
  { name: "its row version moves", move: async (w) => { await w.db.prepare("UPDATE item_state SET version = version + 1 WHERE repo = 'app' AND number = ?").run(MOVED); } },
  { name: "a task is queued for it", move: async (w) => {
    await w.db.prepare("INSERT INTO tasks (repo, number, kind, scope, pushes, trigger, state, created_at) VALUES ('app', ?, 'review', 'full', 0, '{}', 'queued', ?)").run(MOVED, T1);
  } },
  { name: "its open question is answered",
    before: async (w) => {
      await w.db.prepare("INSERT INTO questions (repo, number, kind, text, recommendation, cause, asked_at, inbox, state) VALUES ('app', ?, 'decision', 'Merge?', '[]', '{}', ?, '[]', 'open')").run(MOVED, T0);
    },
    move: async (w) => { await w.db.prepare("UPDATE questions SET state = 'answered', answered_by = 'op', answered_at = ? WHERE repo = 'app' AND number = ?").run(T1, MOVED); } },
  { name: "its event is applied by another writer", redone: false, move: async (w) => {
    await w.db.prepare("INSERT INTO item_events (repo, number, at, kind, event_key, data, state_before, state_after, line) VALUES ('app', ?, ?, 'head-moved', ?, '{}', 'idle', 'idle', 'applied elsewhere')")
      .run(MOVED, T1, eventKeyOf(push(MOVED)));
  } },
];

const TABLES: Record<string, string> = {
  item_state: "SELECT * FROM item_state ORDER BY repo, number",
  item_events: "SELECT * FROM item_events ORDER BY repo, number, id",
  tasks: "SELECT * FROM tasks ORDER BY repo, number, id",
  questions: "SELECT * FROM questions ORDER BY repo, number, id",
};

async function dump(w: World): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {};
  for (const [name, text] of Object.entries(TABLES)) {
    const rows = (await w.db.prepare(text).all()) as Record<string, unknown>[];
    out[name] = rows.map(({ id: _id, ...rest }) => Object.fromEntries(Object.entries(rest).map(([k, v]) => [k, typeof v === "bigint" ? Number(v) : v])));
  }
  return out;
}

/** The world after each item's own step, with the move made before it `times` times. */
async function ownSteps(m: Move, times: number): Promise<Record<string, unknown[]>> {
  const w = await setup(ITEMS.length, "one");
  await m.before?.(w);
  for (let i = 0; i < times; i++) await m.move(w);
  useRounds(false);
  try {
    const out = await reduceRound(w.db, units());
    assert.ok([...out.values()].every((x) => x.ok), "every own step applied");
  } finally {
    useRounds(true);
  }
  return await dump(w);
}

/**
 * Runs a round of ITEMS where the move is made after each of the first `times` facts loads. Gives the items each load read, the
 * guard and lock calls, what the moved item had of the push when the next round loaded, and the end.
 */
async function rounds(m: Move, times: number) {
  const w = await setup(ITEMS.length, "one");
  await m.before?.(w);
  const loads: number[][] = [];
  const pushedWhenReloaded: number[] = [];
  let guards = 0, locks = 0;
  const pushLines = async (n: number) => Number((await w.db.prepare("SELECT count(*) AS n FROM item_events WHERE repo = 'app' AND number = ? AND kind = 'head-moved' AND line <> 'applied elsewhere'").get(n) as { n: number | bigint }).n);
  const deps: Partial<ReduceDeps> = {
    preloadFactsMany: async (db, items, ...rest) => {
      loads.push(items.map((i) => i.number));
      if (loads.length > 1) pushedWhenReloaded.push(await pushLines(MOVED));
      const load = await preloadFactsMany(db, items, ...rest);
      if (loads.length <= times) await m.move(w);
      return load;
    },
    guardItemRows: async (...args) => { guards++; return await guardItemRows(...args); },
    lockItemRowsApplied: async (...args) => { locks++; return await lockItemRowsApplied(...args); },
  };
  const origError = console.error, origWarn = console.warn;
  console.error = () => undefined;
  console.warn = () => undefined;
  try {
    const out = await reduceRound(w.db, units(), deps);
    assert.ok([...out.values()].every((x) => x.ok), "every item applied");
  } finally {
    console.error = origError;
    console.warn = origWarn;
  }
  const others = await Promise.all(ITEMS.filter((n) => n !== MOVED).map(pushLines));
  return { loads, guards, locks, pushedWhenReloaded, others, end: await dump(w), pg: w.db.dialect === "postgres" };
}

function assertSame(a: Record<string, unknown[]>, b: Record<string, unknown[]>): void {
  for (const name of Object.keys(TABLES)) assert.ok(isDeepStrictEqual(a[name], b[name]), `${name}: rounds ${JSON.stringify(b[name])} vs own steps ${JSON.stringify(a[name])}`);
}

for (const m of MOVES) test(`a round whose item moves between its load and its write (${m.name}): the item ends as its own step ends it, the others commit`, async () => {
  const r = await rounds(m, 1);
  assert.deepEqual(r.others, [1, 1], "the other items' writes committed");
  if (r.pg) assert.ok(r.guards >= 1, "the pipelined write's guard ran");
  assert.ok(r.locks >= 1, "the write ran on the locking read");
  if (m.redone === false) assert.deepEqual(r.loads, [ITEMS], "no other round");
  else {
    assert.deepEqual(r.loads, [ITEMS, [MOVED]], "the next round loads only the moved item");
    assert.deepEqual(r.pushedWhenReloaded, [0], "nothing of the moved item's plan was written by the first round");
  }
  assertSame(await ownSteps(m, 1), r.end);
});

test(`an item moved under each of ${ROUNDS} rounds takes its own step, and ends as its own step does`, async () => {
  const m = MOVES[0]!;
  const r = await rounds(m, ROUNDS);
  assert.deepEqual(r.loads, [ITEMS, ...Array.from({ length: ROUNDS - 1 }, () => [MOVED])], `${ROUNDS} rounds, then no round load`);
  assert.deepEqual(r.pushedWhenReloaded, Array.from({ length: ROUNDS - 1 }, () => 0), "no round wrote the moved item");
  assert.deepEqual(r.others, [1, 1]);
  assertSame(await ownSteps(m, ROUNDS), r.end);
});
