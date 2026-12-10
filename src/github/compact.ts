// Compaction of the cached clones (fixupDir). Every fetch keeps what it receives as a pack of its own (fetch.unpackLimit=1) and
// merge commits are written loose, so a clone that is fetched into all day gathers hundreds of packs and thousands of loose
// objects. Each git command then opens pack index after pack index on the shared volume, and the simplest read takes seconds.
// git's own automatic gc is off for the clones (HARDENING): it runs detached, dies with its pod, and its gc.pid holds the next
// one off for hours. The periodic process compacts them instead (the `git: compact` chore, src/mirror.ts syncChores).
//
// A clone is compacted once it holds more than PACK_LIMIT packs or about LOOSE_LIMIT loose objects: a geometric repack rolls the
// small packs and the loose objects into one pack and leaves the larger packs that already form a geometric progression, so the
// work done is about the size of what was fetched since the last compaction. No object is dropped: what a fetch by commit id
// brought without a ref stays. A compaction that fails or runs past COMPACT_TIMEOUT_MS is recorded in the clone and not tried
// again for COMPACT_BACKOFF_MS.
import { readdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { exec, type Exec } from "./exec.ts";
import { FETCH_LOCK, LEFTOVER_MS, withFileLock } from "./fetch-lock.ts";
import { failReason, fixupDir, Git, NETWORK_GIT_TIMEOUT_MS } from "./git.ts";

/** Packs past which a clone is compacted. */
export const PACK_LIMIT = 32;
/** Loose objects (estimated from one of git's 256 fan-out directories) past which a clone is compacted. */
export const LOOSE_LIMIT = 2_000;
/**
 * How long one repack may run. The first roll-up of a large clone that gathered a thousand packs rewrites them all once, on a
 * network volume; later ones roll up only what came since.
 */
export const COMPACT_TIMEOUT_MS = 45 * 60_000;
/** How long the commit-graph write may run. */
export const GRAPH_TIMEOUT_MS = 10 * 60_000;
/** How long a clone whose compaction failed is left alone before it is tried again. */
export const COMPACT_BACKOFF_MS = 3 * 60 * 60_000;
/** Age past which a gc.pid is a leftover: git's automatic gc is off for the clones, so none of ours runs this long. */
export const GC_PID_STALE_MS = 60 * 60_000;
/** The file in a clone that records its last failed compaction. */
export const COMPACT_RECORD = "autocraft-compact.json";

/** The numbers that decide whether a clone is compacted. */
export type CloneShape = { packs: number; loose: number };

/** One clone's compaction: before and after, how long it took, or why it did not run or failed. */
export type Compaction = { repo: string; before: CloneShape; after?: CloneShape; ms: number; error?: string };

/** The packs in the clone at `dir` (temporary ones aside), and its loose objects estimated from fan-out directory 17. */
export async function cloneShape(dir: string): Promise<CloneShape> {
  const packs = (await readdir(join(dir, "objects", "pack")).catch(() => [] as string[])).filter((n) => n.endsWith(".pack") && n.startsWith("pack-")).length;
  const fan = (await readdir(join(dir, "objects", "17")).catch(() => [] as string[])).length;
  return { packs, loose: fan * 256 };
}

/** Whether a clone of `shape` is compacted. */
export const needsCompaction = (shape: CloneShape): boolean => shape.packs > PACK_LIMIT || shape.loose > LOOSE_LIMIT;

/** When the clone's last compaction failed, or null. */
async function failedAt(dir: string): Promise<number | null> {
  try {
    const at = Number((JSON.parse(await readFile(join(dir, COMPACT_RECORD), "utf8")) as { failedAt?: unknown }).failedAt);
    return Number.isFinite(at) ? at : null;
  } catch {
    return null;
  }
}

/**
 * Removes the clone's gc.pid when it is a leftover: one this host wrote for a process that is gone, or one older than
 * GC_PID_STALE_MS (written on another host, which cannot be asked).
 */
async function clearStaleGcPid(dir: string, now: number): Promise<void> {
  const p = join(dir, "gc.pid");
  try {
    const [text, st] = await Promise.all([readFile(p, "utf8"), stat(p)]);
    const [pid, host] = text.trim().split(/\s+/);
    const mine = host === hostname();
    const alive = mine && Number(pid) > 0 && (() => { try { process.kill(Number(pid), 0); return true; } catch { return false; } })();
    if ((mine && !alive) || now - st.mtimeMs > GC_PID_STALE_MS) await unlink(p);
  } catch {
    // none, or gone already
  }
}

/**
 * Removes what a killed repack left in the pack directory: its `.tmp-<pid>-pack-*` files past LEFTOVER_MS (only a repack writes
 * them, and only this compaction repacks), and temporary packs past NETWORK_GIT_TIMEOUT_MS (a fetch writes them too, and may run
 * that long).
 */
async function sweepInterruptedRepack(dir: string, now: number): Promise<void> {
  const packs = join(dir, "objects", "pack");
  for (const n of await readdir(packs).catch(() => [] as string[])) {
    const age = /^\.tmp-\d+-pack/.test(n) ? LEFTOVER_MS : /^tmp_(pack|idx|rev)_/.test(n) ? NETWORK_GIT_TIMEOUT_MS : null;
    if (age === null) continue;
    try {
      if (now - (await stat(join(packs, n))).mtimeMs > age) await unlink(join(packs, n));
    } catch {
      // gone already
    }
  }
}

/**
 * Compacts the clone of `repo` under `root` when it needs it (needsCompaction) and its last failure is past COMPACT_BACKOFF_MS:
 * under the clone's fetch lock, a geometric repack of the small packs and the loose objects, then a commit graph of every
 * reachable commit. Null when it did not run. A failure is recorded in the clone (COMPACT_RECORD) and returned, never thrown.
 */
export async function compactClone(root: string, repo: string, o: { run?: Exec; now?: () => number } = {}): Promise<Compaction | null> {
  const now = o.now ?? Date.now;
  const dir = join(root, repo);
  await clearStaleGcPid(dir, now());
  const before = await cloneShape(dir);
  if (!needsCompaction(before)) return null;
  const failed = await failedAt(dir);
  if (failed !== null && now() - failed < COMPACT_BACKOFF_MS) return null;
  const git = new Git(o.run ?? exec, root, repo);
  const start = now();
  return withFileLock(join(dir, FETCH_LOCK), async () => {
    await sweepInterruptedRepack(dir, now());
    let error: string | undefined;
    const repack = await git.git(["-c", "pack.threads=2", "repack", "-d", "-l", "--geometric=2", "--no-write-bitmap-index", "--quiet"], { timeoutMs: COMPACT_TIMEOUT_MS });
    if (repack.code !== 0 || repack.signal) error = `git repack failed: ${failReason(repack)}`;
    else {
      // The commit graph speeds up the history walks (merge-base, rev-list); without it the repack still holds.
      const graph = await git.git(["commit-graph", "write", "--reachable", "--no-progress"], { timeoutMs: GRAPH_TIMEOUT_MS });
      if (graph.code !== 0 || graph.signal) error = `git commit-graph failed: ${failReason(graph)}`;
    }
    const ms = now() - start;
    if (error) await writeFile(join(dir, COMPACT_RECORD), JSON.stringify({ failedAt: now(), error })).catch(() => {});
    else await unlink(join(dir, COMPACT_RECORD)).catch(() => {});
    return { repo, before, after: await cloneShape(dir), ms, ...(error ? { error } : {}) };
  });
}

/** Compacts each clone under `root` (fixupDir) that needs it, one at a time, logging one line per compaction. Returns how many ran. */
export async function compactClones(log: (line: string) => void, root = fixupDir(), o: { run?: Exec; now?: () => number } = {}): Promise<number> {
  const repos = (await readdir(root, { withFileTypes: true }).catch(() => [])).filter((e) => e.isDirectory()).map((e) => e.name).sort();
  let n = 0;
  for (const repo of repos) {
    const c = await compactClone(root, repo, o);
    if (!c) continue;
    n++;
    const shape = (s: CloneShape | undefined) => (s ? `${s.packs} packs, ~${s.loose} loose` : "?");
    log(`git compact: ${repo}: ${shape(c.before)} → ${shape(c.after)} in ${Math.round(c.ms / 1000)} s${c.error ? `; failed, tried again in ${COMPACT_BACKOFF_MS / 3_600_000} h: ${c.error}` : ""}`);
  }
  return n;
}
