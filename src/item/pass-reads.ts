// Reads shared by the events of one merge pass (src/runner/core-steps.ts effectsStep): each merge event the pass emits is applied
// through the reducer, whose facts (src/item/facts.ts) read the repo's and the instance's settings, tracked repo, repo row, check
// signals, trips, limits and health again for every item. None of these change through the pass's own events, so inside a pass
// they are read once, at the first event that asks, and the later events share the answer. Outside a pass every read goes to the
// database as before.
import { AsyncLocalStorage } from "node:async_hooks";
import type { Db } from "../db/index.ts";

type Scope = { db: Db; reads: Map<string, Promise<unknown>> };

const scope = new AsyncLocalStorage<Scope>();

/** Runs `fn` with a memo of shared reads on `db` in its async context, for the length of `fn` (one merge pass). */
export async function withSharedReads<T>(db: Db, fn: () => Promise<T>): Promise<T> {
  return await scope.run({ db, reads: new Map() }, fn);
}

/**
 * The answer of `read` under `key`: inside a `withSharedReads` scope on the same handle, the one the scope read first (a read that
 * failed is forgotten, so the next caller reads again); outside one, `read()` itself. `key` names the read and its arguments.
 */
export function sharedRead<T>(db: Db, key: string, read: () => Promise<T>): Promise<T> {
  const s = scope.getStore();
  if (s?.db !== db) return read();
  const hit = s.reads.get(key);
  if (hit) return hit as Promise<T>;
  const p = read();
  s.reads.set(key, p);
  void p.catch(() => { if (s.reads.get(key) === p) s.reads.delete(key); });
  return p;
}

/** The key part of a list of repo names: sorted, so the same repos in another order share the read. */
export const reposKey = (repos: readonly string[]): string => [...new Set(repos)].sort().join(",");
