// CI on the default branch of every synced repo: one GraphQL query reads each head commit and its checks,
// main_ci keeps one row per head seen, and the dashboard shows the state of each repo and when it turned red.
// Read-only: nothing is written to GitHub.
import type { Querier } from "../mirror.ts";
import { contextState, ownMergeCheck, type CheckState } from "../github/pr-checks.ts";
import { trackedNames } from "../repos.ts";
import { optionalChecks, optionalChecksOf } from "../optional-checks.ts";
import { autocraftTexts } from "./fix-status.ts";
import { classify, derive, type Culprit, type HeadRow, type MainCheck, type MainCiState } from "./classify.ts";
import { knownOwner, ownerOf } from "../owners.ts";
import type { HiddenRepos } from "../hidden-sql.ts";
import { loadDecidingHeads, loadRecheckMainHeads, loadRepos, loadSyncState, saveMainHeads, saveSyncState, type MainHeadSummary } from "../data/mirror/index.ts";
import type { Db } from "../db/index.ts";
import { openDb } from "../db/open.ts";
import { warmPass } from "../build/warm-queue.ts";
import { refreshMirrorSources } from "../build/mirror-sources.ts";
import type { RedMain } from "./no-new.ts";
import { CI_CHECK_NAME } from "../autoci/report.ts";
import { perAlias, type Field } from "../github/aliased.ts";
import { freshConfig, SETTINGS } from "../data/control/index.ts";
import { ghExec, type Gh } from "../github/gh.ts";

/**
 * Repos whose default branch counts as red (derive()), also while its newest head's checks run after a red result: the settled red
 * head and the checks that failed there, which a PR's failures are compared with (src/mainci/no-new.ts), when it was seen red, and
 * the time it stops counting as red when nothing new is read (derive()'s `until`; null: only a new result ends it).
 */
export async function redMainHeads(db: Db, nowMs: number = Date.now()): Promise<Map<string, RedMain>> {
  const out = new Map<string, RedMain>();
  for (const [repo, heads] of await loadDecidingHeads(db, [])) {
    const at = currentHead(heads, nowMs);
    if (at?.d.state !== "red") continue;
    let failing: string[] = [];
    try { failing = (JSON.parse(at.settled.failing) as { name?: string }[]).map((f) => f.name ?? "").filter(Boolean); } catch { /* malformed: nothing fails by name */ }
    // When the head was seen red: the change to red when it is red now, else (its checks rerun) when it was first seen.
    const redAt = at.settled.state === "red" ? at.settled.state_changed_at : at.settled.first_seen_at;
    out.set(repo, { sha: at.settled.head_sha, failing, until: at.d.until, redAt });
  }
  return out;
}

/**
 * The repos whose default branch has settled: the newest head's own checks ended red or green (optional failures count as
 * green). A head whose checks still run, or that has none yet, is left out until it settles.
 */
export async function settledMainHeads(db: Db, nowMs: number = Date.now()): Promise<Map<string, { sha: string; red: boolean }>> {
  const out = new Map<string, { sha: string; red: boolean }>();
  for (const [repo, heads] of await loadDecidingHeads(db, [])) {
    const at = currentHead(heads, nowMs);
    if (!at || at.d.current.sha !== at.d.settled.sha) continue;
    const state = at.d.settled.state;
    if (state === "red" || state === "green" || state === "optional") out.set(repo, { sha: at.d.settled.sha, red: state === "red" });
  }
  return out;
}

/** The repo's current head and the head its state comes from among its stored ones, and what derive() says of them; null when they name none. */
function currentHead<H extends MainHeadSummary>(heads: readonly H[], nowMs: number): { cur: H; settled: H; d: NonNullable<ReturnType<typeof derive>> } | null {
  const d = derive(heads.map((h): HeadRow => ({ sha: h.head_sha, state: h.state as MainCiState, settledState: h.settled_state as MainCiState | null, committedAt: h.committed_at, headline: h.headline, firstSeenAt: h.first_seen_at, stateChangedAt: h.state_changed_at })), nowMs);
  return d ? { cur: heads.find((h) => h.head_sha === d.current.sha)!, settled: heads.find((h) => h.head_sha === d.settled.sha)!, d } : null;
}

/** Least time between two polls. */
export const POLL_EVERY_MS = 2 * 60_000;
/** Repos per query: 100 check contexts each keeps a query well under GitHub's node limit. */
const REPOS_PER_QUERY = 30;

export { optionalChecks };

/** The owner variables of mainCiQuery. */
export const mainCiVars = (repos: string[]): Record<string, string> => Object.fromEntries(repos.map((r, i) => [`o${i}`, ownerOf(r)]));

/** What is read of a head commit: its time, headline and checks. */
const COMMIT = `oid committedDate messageHeadline
        statusCheckRollup { state contexts(first: 100) { nodes {
          __typename
          ... on CheckRun { name conclusion status detailsUrl checkSuite { workflowRun { databaseId } } }
          ... on StatusContext { context state targetUrl }
        } } }`;

export function mainCiQuery(repos: string[]): string {
  const parts = repos.map((r, i) => `
    r${i}: repository(owner: $o${i}, name: ${JSON.stringify(r)}) {
      defaultBranchRef { name target { ... on Commit {
        ${COMMIT}
      } } }
    }`).join("");
  return `query(${repos.map((_, i) => `$o${i}: String!`).join(", ")}) {
  rateLimit { cost remaining resetAt }${parts}
}`;
}

/** One commit of a repo by its sha (`object`), read as mainCiQuery reads a head: an older head read again (recheckHeads). */
export const headField = (owner: string, name: string, sha: string): Field => ({
  vars: { o: owner, n: name, s: sha }, decl: "$o: String!, $n: String!, $s: GitObjectID!",
  body: `repository(owner: $o, name: $n) { object(oid: $s) { ... on Commit { ${COMMIT} } } }`,
});

type Ctx = { __typename?: string; name?: string; status?: string; conclusion?: string | null; detailsUrl?: string | null; context?: string; state?: string; targetUrl?: string | null; checkSuite?: { workflowRun?: { databaseId?: number | null } | null } | null };
type CommitNode = { oid?: string; committedDate?: string; messageHeadline?: string; statusCheckRollup?: { contexts?: { nodes?: (Ctx | null)[] } } | null };
type RepoNode = {
  defaultBranchRef?: { name: string; target?: CommitNode | null } | null;
} | null;

export type Head = { repo: string; branch: string; sha: string; committedAt: string | null; headline: string | null; checks: MainCheck[]; /** Checks that ended cancelled (a run cancelled is no result of its own); read for heads read again only. */ cancelled?: string[] };

/** The heads of a reply to mainCiQuery; a repo that is gone or has no default branch is left out. */
export function parseHeads(repos: string[], data: Record<string, RepoNode | undefined>): Head[] {
  const out: Head[] = [];
  repos.forEach((repo, i) => {
    const ref = data[`r${i}`]?.defaultBranchRef;
    const t = ref?.target;
    if (!ref || !t?.oid) return;
    out.push({ repo, branch: ref.name, sha: t.oid, committedAt: t.committedDate ?? null, headline: t.messageHeadline ?? null, checks: checksOf(t) });
  });
  return out;
}

/** A commit's checks. */
function checksOf(t: CommitNode): MainCheck[] {
  // AutoCraft's own merge check says where a PR is in the merge queue, never what CI found; "AutoCraft CI" (src/autoci) is CI like any other.
  return (t.statusCheckRollup?.contexts?.nodes ?? []).filter((c): c is Ctx => !!c && !ownMergeCheck(c)).map((c) => ({
    name: c.name ?? c.context ?? "?", state: contextState(c) as CheckState, url: c.detailsUrl ?? c.targetUrl ?? null,
  }));
}

/** A commit's checks that ended cancelled: GitHub reports them as failed, but a run cancelled by a newer one tested nothing. */
function cancelledOf(t: CommitNode): string[] {
  return (t.statusCheckRollup?.contexts?.nodes ?? []).filter((c): c is Ctx => !!c && !ownMergeCheck(c) && c.__typename === "CheckRun" && c.status === "COMPLETED" && c.conclusion === "CANCELLED").map((c) => c.name ?? "?");
}

/** Older heads read again for at most this long after they were first seen. */
const RECHECK_WITHIN_MS = 24 * 3600_000;
/** Older heads read again per repo and poll, the newest first. */
const RECHECK_PER_REPO = 3;
/** A head whose read again changed nothing is left alone this long (doubled with each such read, up to the cap), so it keeps no place of the newest few. */
const RECHECK_BACKOFF_MS = 4 * 60_000;
const RECHECK_BACKOFF_MAX_MS = 60 * 60_000;
/** Heads read again without result, by `repo@sha`, in this process: when they are asked again, and how many reads found nothing. A restart forgets them. */
const fruitless = new Map<string, { until: number; reads: number; at: number }>();

/**
 * Reads again the stored heads of the repos of `tips` (the heads just read) that are not the tip and whose checks still ran when
 * last read, and stores what they ended as: the run of a head the branch moved past ends superseded only after the poll reads the
 * newer tip. A commit GitHub no longer has, or that cannot be read, keeps its row, and is asked again later and later (it counts
 * as no result, like a head still running). The failing tests of a head stored red are read as for a tip that settles red
 * (recordMainFailures) while the item core is on. Returns the heads stored.
 */
async function recheckHeads(db: Db, client: Querier, tips: Head[], log: (line: string) => void, gh: Gh = ghExec, nowMs: number = Date.now()): Promise<number> {
  for (const [k, f] of fruitless) if (nowMs - f.at > RECHECK_WITHIN_MS) fruitless.delete(k);
  const skip = new Set([...fruitless].filter(([, f]) => f.until > nowMs).map(([k]) => k));
  const due = await loadRecheckMainHeads(db, tips.map((h) => ({ repo: h.repo, sha: h.sha })), new Date(nowMs - RECHECK_WITHIN_MS).toISOString(), RECHECK_PER_REPO, skip);
  let saved = 0;
  const red: { repo: string; sha: string }[] = [];
  for (let i = 0; i < due.length; i += REPOS_PER_QUERY) {
    const part = due.slice(i, i + REPOS_PER_QUERY);
    const at = new Date().toISOString();
    const answers = await perAlias(client, part.map((h) => headField(ownerOf(h.repo), h.repo, h.head_sha)));
    const read: Head[] = [];
    part.forEach((h, j) => {
      const a = answers[j]!;
      if (!("node" in a)) {
        log(`main-ci: re-read: ${h.repo}@${h.head_sha.slice(0, 8)}: ${a.error}`);
        return;
      }
      const t = a.node?.object as CommitNode | null | undefined;
      if (t?.oid !== h.head_sha) return;
      read.push({ repo: h.repo, branch: h.branch, sha: h.head_sha, committedAt: t.committedDate ?? null, headline: t.messageHeadline ?? null, checks: checksOf(t), cancelled: cancelledOf(t) });
    });
    const states = await saveHeads(db, read, at, { reread: true });
    saved += states.size;
    for (const h of part) {
      const key = `${h.repo}@${h.head_sha}`;
      const state = states.get(key);
      if (state === undefined || state === "running") {
        const reads = (fruitless.get(key)?.reads ?? 0) + 1;
        fruitless.set(key, { reads, at: nowMs, until: nowMs + Math.min(RECHECK_BACKOFF_MS * 2 ** (reads - 1), RECHECK_BACKOFF_MAX_MS) });
      } else {
        fruitless.delete(key);
        if (state === "red") red.push({ repo: h.repo, sha: h.head_sha });
      }
    }
  }
  // A head that turned red is never the settled tip, so the event emitter never reads its failures: without them a comparison against it stays unknown.
  if (red.length && (await freshConfig(db, [SETTINGS.coreV2.name])).coreV2) {
    const { recordMainFailures } = await import("./no-new.ts");
    for (const h of red) {
      try {
        await recordMainFailures(db, gh, h.repo, h.sha, new Date(nowMs));
      } catch (e) {
        log(`main-ci: re-read: failures of ${h.repo}@${h.sha.slice(0, 8)}: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
      }
    }
  }
  return saved;
}

/**
 * Stores heads: a new row, or the row of a head seen before with its current checks; state_changed_at moves only when the state does.
 * `reread`: heads that are no longer the tip, read again: only their stored rows' readings change (saveMainHeads). Returns the state of
 * each head stored, keyed `repo@sha`.
 */
export async function saveHeads(db: Db, heads: Head[], at: string, o: { reread?: boolean } = {}): Promise<Map<string, MainCiState>> {
  if (!heads.length) return new Map();
  // Loaded here: the runner's tick loads AutoCraft CI only when its pass runs.
  const [optional, ours] = await Promise.all([optionalChecksOf(db), import("../autoci/index.ts").then((m) => m.ciRepos(db))]);
  const stateOf = (h: Head): MainCiState => {
    // A head of a repo whose CI AutoCraft runs gets its check from AutoCraft: until it is posted the head's CI runs.
    const expected = ours.has(h.repo) ? [CI_CHECK_NAME] : [];
    const state = classify(h.checks, optional(h.repo), expected);
    if (!o.reread || !h.cancelled?.length || (state !== "red" && state !== "optional")) return state;
    // A run cancelled when the branch moved on tested nothing: a head that failed or passed only through it is not red or optional
    // (that would end a green streak's successor or a red streak wrongly); it ends superseded, or stays running.
    const gone = new Set(h.cancelled);
    const real = classify(h.checks.map((c) => (gone.has(c.name) ? { ...c, state: "skipped" as CheckState } : c)), optional(h.repo), expected);
    // A head whose gate checks passed and whose only failure was a cancelled non-gate check keeps its first result (optional).
    if (state === "optional" && (real === "optional" || real === "green")) return "optional";
    return real === "red" ? real : real === "running" ? "running" : "superseded";
  };
  const saved = await saveMainHeads(db, heads.map((h) => ({
    repo: h.repo, sha: h.sha, branch: h.branch, state: stateOf(h),
    failing: JSON.stringify(h.checks.filter((c) => c.state === "failure").map((c) => ({ name: c.name, url: c.url }))),
    checks: JSON.stringify(h.checks), committed_at: h.committedAt, headline: h.headline,
  })), at, o);
  return saved as Map<string, MainCiState>;
}

/** Reads the default-branch heads of the synced repos (or of `only`) and stores them, and reads again older heads whose checks still ran (recheckHeads). */
export async function pollMainCi(db: Db, client: Querier, only?: string, log: (line: string) => void = () => {}, gh: Gh = ghExec): Promise<{ repos: number; heads: number }> {
  const [known, tracked] = await db.together(() => Promise.all([loadRepos(db), trackedNames(db)]));
  // A repo without a known owner is left out (the sync records it as failing); one such repo never stops the others' reads.
  const repos = tracked.filter((r) => known.get(r)?.synced_at != null && (!only || r === only) && knownOwner(r) !== null);
  let heads = 0;
  for (let i = 0; i < repos.length; i += REPOS_PER_QUERY) {
    const chunk = repos.slice(i, i + REPOS_PER_QUERY);
    // The time the read started: a head counts as newer than what was read from GitHub before that.
    const at = new Date().toISOString();
    const data = await client.query(mainCiQuery(chunk), mainCiVars(chunk));
    const parsed = parseHeads(chunk, data as Record<string, RepoNode>);
    await saveHeads(db, parsed, at);
    heads += parsed.length;
    // A moved head may name new git dependencies the crate mirror has to serve; a failed read is retried on the next poll.
    try {
      await refreshMirrorSources(db, client, parsed, log);
    } catch (e) {
      log(`crate mirror: git sources: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
    }
    // Older heads whose checks still ran: read again on their own, never as the tip (no mirror sources, no warm build).
    try {
      await recheckHeads(db, client, parsed, log, gh);
    } catch (e) {
      log(`main-ci: re-read: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
    }
  }
  if (!only) await saveSyncState(db, { main_ci_polled_at: new Date().toISOString() });
  // The item core's re-check of each default branch that settled (opens or closes its red-main PR); nothing while it is off.
  try {
    await (await import("./emit.ts")).emitMainCi(db);
  } catch (e) {
    log(`main-ci: core event: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
  }
  // A new head, or a new toolchain image of the warm producer, queues the repo's warm build.
  const warm = await warmPass(db, { log });
  log(`main-ci: ${heads} heads of ${repos.length} repos${warm ? `; ${warm} warm build${warm === 1 ? "" : "s"} queued` : ""}`);
  return { repos: repos.length, heads };
}

/** Polls when the last full poll is older than POLL_EVERY_MS; the sync run calls it, so it runs with the pipeline on or off. */
export async function pollMainCiIfDue(db: Db, client: Querier, now = Date.now()): Promise<boolean> {
  const at = (await loadSyncState(db)).main_ci_polled_at;
  if (at && now - Date.parse(at) < POLL_EVERY_MS - 5_000) return false;
  await pollMainCi(db, client);
  return true;
}

/**
 * `state`: what the branch counts as (derive()); `headState`: the newest head's own state, which differs while that head's checks
 * run, or its run was superseded, after a red head. `failing` are the checks that failed at the head `state` comes from;
 * empty while `state` is superseded, since that run tested nothing and its failed non-gate checks are not shown.
 */
export type MainCiRepoRow = {
  repo: string; state: MainCiState; headState: MainCiState; branch: string; headSha: string; headline: string | null; committedAt: string | null;
  failing: { name: string; url: string | null }[]; redSince: string | null; lastGreenSha: string | null; culprit: Culprit | null; updatedAt: string;
  /** What AutoCraft is doing about the red head (src/mainci/fix-status.ts); null when nothing. */
  autocraft: string | null;
};

/** One entry per repo with stored heads, red first, then by name. `hidden` repos are left out. */
export async function mainCiRepos(db: Db, hidden: HiddenRepos = [], nowMs: number = Date.now()): Promise<MainCiRepoRow[]> {
  const by = await loadDecidingHeads(db, hidden);
  const out: MainCiRepoRow[] = [];
  /** The head each row's state comes from: what AutoCraft does about a red branch is recorded at its red head. */
  const from = new Map<string, MainHeadSummary>();
  for (const [repo, heads] of by) {
    const at = currentHead(heads, nowMs);
    if (!at) continue;
    const { cur, settled, d } = at;
    let failing: { name: string; url: string | null }[] = [];
    // A superseded run tested nothing: its failed non-gate checks are not shown (classify() hides them from the state too).
    if (d.state !== "superseded") {
      try { failing = JSON.parse(settled.failing) as typeof failing; } catch { /* malformed: none shown */ }
    }
    from.set(repo, settled);
    out.push({ repo, state: d.state, headState: cur.state as MainCiState, branch: cur.branch, headSha: cur.head_sha, headline: cur.headline, committedAt: cur.committed_at, failing, redSince: d.redSince, lastGreenSha: d.lastGreenSha, culprit: d.culprit, updatedAt: cur.updated_at, autocraft: null });
  }
  const texts = await autocraftTexts(db, out.map((r) => ({ repo: r.repo, headSha: from.get(r.repo)!.head_sha, state: from.get(r.repo)!.state })));
  for (const r of out) r.autocraft = texts.get(`${r.repo}\0${from.get(r.repo)!.head_sha}`) ?? null;
  const weight: Record<MainCiState, number> = { red: 0, optional: 1, running: 2, superseded: 3, none: 4, green: 5 };
  return out.sort((a, b) => weight[a.state] - weight[b.state] || a.repo.localeCompare(b.repo));
}

export function summarize(rows: { state: MainCiState }[]): Record<MainCiState, number> {
  const s: Record<MainCiState, number> = { green: 0, red: 0, optional: 0, running: 0, superseded: 0, none: 0 };
  for (const r of rows) s[r.state]++;
  return s;
}

async function show(args: string[]): Promise<void> {
  let only: string | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--repo") only = args[++i];
    else throw new Error(`unknown argument ${args[i]}\nusage: main-ci [--repo R]`);
  }
  const rows = (await mainCiRepos(await openDb())).filter((r) => !only || r.repo === only);
  console.log(`${"repo".padEnd(28)} ${"state".padEnd(14)} ${"head".padEnd(9)} ${"red since".padEnd(21)} failing`);
  for (const r of rows) {
    console.log(`${r.repo.padEnd(28)} ${(r.state === r.headState ? r.state : `${r.state}/${r.headState}`).padEnd(14)} ${r.headSha.slice(0, 8).padEnd(9)} ${(r.redSince ?? "-").padEnd(21)} ${r.failing.map((f) => f.name).join(", ") || "-"}${r.culprit ? `  culprit ${r.culprit.sha.slice(0, 8)}${r.culprit.pr ? ` #${r.culprit.pr}` : ""}` : ""}`);
  }
}

export const commands = {
  "main-ci": { summary: "CI state of each synced repo's default branch: [--repo R]", run: show },
};
