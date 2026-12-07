// Polls GitHub release assets and star counts of the tracked repos and records the increases between polls.
// GitHub keeps only a running count per asset, so a range other than "All" fills in from the first poll onward.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { readEnv } from "../github/read.ts";
import { trackedNames } from "../repos.ts";
import { ownerOf } from "../owners.ts";
import { appNameOf, classifyAsset } from "./classify.ts";
import * as mirror from "../data/mirror/index.ts";
import type { ReleaseAssetIn, ReleaseState } from "../data/mirror/index.ts";
import type { Db } from "../db/index.ts";

const run = promisify(execFile);

export const POLL_EVERY_MS = 15 * 60_000;
/** Hour buckets older than this fold into day buckets. */
export const HOUR_KEEP_MS = 48 * 3600_000;
/** The whole poll stops starting repos after this long, so the sync run is not held; repos left over are read next time. */
export const BUDGET_MS = 90_000;
const CALL_TIMEOUT_MS = 30_000;
/** Short, so a slow or unreachable registry does not hold a repo's read and use up the poll's BUDGET_MS. */
const IMAGE_TIMEOUT_MS = 5_000;
const CONCURRENCY = 4;
/**
 * A repo last read longer ago than this (it was untracked, or reads failed) starts a new baseline instead of recording the gap as one spike;
 * so does an image whose registry read failed for longer than this, even while the repo's GitHub assets were read.
 */
export const STALE_MS = 6 * 3600_000;

export interface GhAsset { id: number; name: string; download_count: number }
export interface GhRelease { id: number; tag_name: string; name: string | null; draft: boolean; prerelease: boolean; published_at: string | null; created_at?: string; assets: GhAsset[] }
/** A container image's running pull count on one registry; null when it could not be read (no image, private, or the registry failed). */
export interface ImagePulls { registry: "ghcr" | "dockerhub"; image: string; pulls: number | null }
export interface RepoReleases { stars: number; releases: GhRelease[]; images?: ImagePulls[] }
export type Fetcher = (owner: string, repo: string) => Promise<RepoReleases>;

/** The real fetcher: `gh api` as the identity that reads the owner's repos. */
export const ghFetcher = (db?: Db): Fetcher => async (owner, repo) => {
  const env = await readEnv(owner, { db });
  const opts = { encoding: "utf8" as const, timeout: CALL_TIMEOUT_MS, maxBuffer: 256 * 1024 * 1024, ...(env ? { env } : {}) };
  const [rel, info, images] = await Promise.all([
    run("gh", ["api", "--paginate", "--slurp", `repos/${owner}/${repo}/releases?per_page=100`], opts),
    run("gh", ["api", `repos/${owner}/${repo}`, "--jq", ".stargazers_count"], opts),
    imagePulls(owner, repo),
  ]);
  const releases = (JSON.parse(rel.stdout) as GhRelease[][]).flat();
  return { stars: Number(info.stdout.trim()) || 0, releases, images };
};

/** Pulls of the app's image `ghcr.io/<owner>/<repo>` and `docker.io/<owner>/<repo>`, read anonymously; a failed read gives null and never fails the poll. */
export async function imagePulls(owner: string, repo: string, get: typeof fetch = fetch): Promise<ImagePulls[]> {
  const read = async (url: string, count: (r: Response) => Promise<number | null>): Promise<number | null> => {
    try {
      const r = await get(url, { signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS) });
      return r.ok ? await count(r) : null;
    } catch {
      return null;
    }
  };
  const ns = owner.toLowerCase(), name = repo.toLowerCase();
  const [ghcr, hub] = await Promise.all([
    // shortcut: GHCR has no API for pull counts, so this reads "Total downloads" off the package page; use an API if GitHub adds one.
    read(`https://github.com/${owner}/${repo}/pkgs/container/${name}`, async (r) => {
      const m = /Total downloads<\/span>\s*<h3 title="(\d+)"/.exec(await r.text());
      return m ? Number(m[1]) : null;
    }),
    read(`https://hub.docker.com/v2/repositories/${ns}/${name}/`, async (r) => {
      const n = ((await r.json()) as { pull_count?: unknown }).pull_count;
      return typeof n === "number" && n >= 0 ? n : null;
    }),
  ]);
  return [{ registry: "ghcr", image: `ghcr.io/${ns}/${name}`, pulls: ghcr }, { registry: "dockerhub", image: `docker.io/${ns}/${name}`, pulls: hub }];
}

/**
 * A stable asset id for a repo's image on a registry, and with `hostKey` for its row of one host (a release id, or "nightly"): negative, so it
 * never meets a GitHub asset id. Without a key it is the id of the image's single row from before the rows were split per host.
 */
export const imageAssetId = (repo: string, registry: string, hostKey?: string): number =>
  -(parseInt(createHash("sha256").update(`${repo}\0${registry}${hostKey === undefined ? "" : `\0${hostKey}`}`).digest("hex").slice(0, 12), 16) + 1);

/**
 * Stores one repo's reading. A repo never read before, or last read more than STALE_MS ago, gets a baseline: counts are kept,
 * no increase is recorded. A container image gets a baseline on its own too, when it has no stored rows or its last good read is more than
 * STALE_MS old (a registry outage), even if the repo itself was read meanwhile.
 * An asset GitHub stops listing is marked gone (history stays) and picks up where it was if it returns.
 * `state` is the stored state of at least this repo (`pollReleases` loads it once for all repos).
 */
export async function recordRepo(db: Db, repo: string, data: RepoReleases, now: number, state?: ReleaseState): Promise<void> {
  const at = new Date(now).toISOString();
  const known = state ?? await mirror.loadReleaseState(db, [repo]);
  const mine = [...known.assets].filter(([, r]) => r.repo === repo).map(([id]) => id);
  const lastRead = known.lastRead.get(repo) ?? null;
  const baseline = mine.length === 0 || (lastRead !== null && now - Date.parse(lastRead) > STALE_MS);
  const live = data.releases.filter((r) => !r.draft);
  // One row per asset id (a listing that shifted between pages can repeat one; the last reading wins).
  const latest = new Map<number, { rel: GhRelease; a: GhAsset }>();
  for (const rel of live) for (const a of rel.assets) latest.set(a.id, { rel, a });
  const assets = [...latest.values()].map(({ rel, a }): ReleaseAssetIn => {
    const c = classifyAsset(a.name), count = a.download_count ?? 0, prev = known.assets.get(a.id)?.downloads;
    return {
      asset_id: a.id, repo, release_id: rel.id, tag: rel.tag_name, release_name: rel.name, published_at: rel.published_at ?? rel.created_at ?? null, prerelease: rel.prerelease ? 1 : 0,
      name: a.name, platform: c?.platform ?? null, processor: c?.processor ?? null, format: c?.format ?? null, downloads: count,
      delta: c ? (baseline ? 0 : prev === undefined ? count : count - prev) : 0,
    };
  });
  // The app is named after its newest full release: a nightly's name ("<app> Nightly v0.23.1-nightly...") does not name the app.
  const counted = live.filter((r) => r.assets.some((a) => classifyAsset(a.name)));
  const byDate = (a: GhRelease, b: GhRelease): number => Date.parse(b.published_at ?? b.created_at ?? "") - Date.parse(a.published_at ?? a.created_at ?? "");
  const newest = counted.filter((r) => !r.prerelease).sort(byDate)[0];
  // Image pulls are counted as Linux Flatpak downloads of the newest full release (the newest nightly when there is none). A new image
  // starts at its count without an increase, so the all-time pulls before tracking do not land in one hour; so does an image whose last good
  // read is older than STALE_MS (its rows are only written when a read succeeds), so the pulls of a long registry outage do not either.
  // An image has one row per host: a full release, or one row all nightlies share (moved to the newest nightly). A host's row holds only the
  // pulls read while it was the host, so an image's rows add up to the registry's running count and a newer release does not take the older
  // ones' pulls; nightly pulls stay nightly once a full release appears.
  // shortcut: pulls carry no version, so each read's increase is counted under the release that was newest at that read, not the tag pulled.
  const host = newest ?? [...counted].sort(byDate)[0];
  const images = new Set<number>();
  for (const img of host ? data.images ?? [] : []) {
    const rows = [...known.assets].filter(([id, r]) => id < 0 && r.repo === repo && r.name === img.image);
    // Every row of an image that was read is kept, so the "All" range keeps the earlier hosts' shares.
    for (const [id] of rows) images.add(id);
    if (img.pulls === null) continue;
    // The host's row: the stored one on this release (or the nightly row), which also takes over the single row an image had before.
    const hostRow = rows.filter(([, r]) => (host!.prerelease ? r.prerelease !== 0 : r.prerelease === 0 && r.releaseId === host!.id))
      .sort(([, a], [, b]) => b.updatedAt.localeCompare(a.updatedAt))[0];
    const id = hostRow?.[0] ?? imageAssetId(repo, img.registry, host!.prerelease ? "nightly" : String(host!.id));
    const stored = rows.reduce((s, [, r]) => s + r.downloads, 0);
    const others = rows.reduce((s, [rid, r]) => s + (rid === id ? 0 : r.downloads), 0);
    // Rows of earlier hosts are no longer written, so the last good read is the newest of the image's rows.
    const stale = rows.length === 0 || now - Math.max(...rows.map(([, r]) => Date.parse(r.updatedAt))) > STALE_MS;
    assets.push({
      asset_id: id, repo, release_id: host!.id, tag: host!.tag_name, release_name: host!.name, published_at: host!.published_at ?? host!.created_at ?? null, prerelease: host!.prerelease ? 1 : 0,
      name: img.image, platform: "linux", processor: "unknown", format: "flatpak", downloads: Math.max(0, img.pulls - others), delta: baseline || stale ? 0 : img.pulls - stored,
    });
  }
  await mirror.saveReleaseReadings(db, [{
    // An image that could not be read this time keeps its stored count instead of being marked gone.
    repo, assets, gone: mine.filter((id) => !latest.has(id) && !images.has(id)),
    app: counted.length ? { name: newest ? appNameOf(newest.name, repo) : repo, stars: data.stars } : null,
  }], at);
}

/** Folds hour buckets older than 48 hours into day buckets. */
export async function foldDeltas(db: Db, now: number): Promise<void> {
  await mirror.foldDeltas(db, new Date(now).toISOString());
}

/**
 * Reads the tracked repos, up to CONCURRENCY at a time, for at most BUDGET_MS, starting at a position that moves on each poll so every repo
 * is read across polls. A repo that fails is logged and skipped. Returns the number of repos read.
 */
export async function pollReleases(db: Db, fetcher: Fetcher = ghFetcher(db), now = Date.now(), log: (line: string) => void = () => {}, budgetMs = BUDGET_MS): Promise<number> {
  const repos = await trackedNames(db);
  const offset = repos.length ? Number((await mirror.loadSyncState(db)).releases_offset ?? 0) % repos.length : 0;
  const order = [...repos.slice(offset), ...repos.slice(0, offset)];
  const state = await mirror.loadReleaseState(db, order);
  const deadline = Date.now() + budgetMs;
  let next = 0;
  let read = 0;
  const worker = async (): Promise<void> => {
    while (next < order.length && Date.now() < deadline) {
      const repo = order[next++]!;
      try {
        await recordRepo(db, repo, await fetcher(ownerOf(repo), repo), now, state);
        read++;
      } catch (e) {
        log(`releases: ${repo}: ${String((e as Error)?.message ?? e).replace(/\s+/g, " ").slice(0, 200)}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, order.length) }, worker));
  await mirror.saveSyncState(db, { releases_offset: repos.length ? (offset + next) % repos.length : 0, releases_polled_at: new Date(now).toISOString() });
  try {
    await foldDeltas(db, now);
  } catch (e) {
    log(`releases: fold: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
  }
  log(`releases: ${read} of ${repos.length} repos read`);
  return read;
}

/** Polls when the last poll is older than POLL_EVERY_MS; the sync run calls it. */
export async function pollReleasesIfDue(db: Db, fetcher: Fetcher = ghFetcher(db), now = Date.now(), log: (line: string) => void = () => {}): Promise<boolean> {
  const at = (await mirror.loadSyncState(db)).releases_polled_at;
  if (at && now - Date.parse(at) < POLL_EVERY_MS - 5_000) return false;
  await pollReleases(db, fetcher, now, log);
  return true;
}
