// What a failed try depends on, and whether another try may run. A retry that repeats on an unchanged cause only repeats the
// failure, so every failure that leads to a retry is classified by what would have to change for the next try to go differently:
// a layer working again, a new toolchain image, a new lock file (a new head), the time a rate limit named, the base branch or the
// author's branch moving, or nothing named (unknown). A try runs again only once that changed. A failure nothing names backs off
// on a bounded series and then waits for new code; a job stopped at its deadline that saved progress goes on at once.
// Pure: callers read the current state (src/runner/autopilot.ts streakBackoff for pipeline jobs). The task path keeps its own
// typed ends with the same rule (src/task/retry.ts): holds on image, size and clone, a question on a stale lock file, infra waits
// that end on a layer's health check, and counts reset by a new head or base.
import { RETRY_BACKOFF_MIN, RETRY_DEADLINE_MIN_MS } from "../stages/registry.ts";

export type RetryDependency =
  /** An infra layer (the network, GitHub, the database): it ends once the layer is seen working after the failure. */
  | { kind: "layer"; layer: "network" | "github" | "database" }
  /** The toolchain image lacks what the work needs: a different image. */
  | { kind: "image"; image: string | null }
  /** A lock file that does not match its manifests: a different commit. */
  | { kind: "lockfile"; head: string | null }
  /** A service refused for a while: the time it named (ms). */
  | { kind: "rate-limit"; until: number }
  /** The base branch: it moves. */
  | { kind: "base"; base: string | null }
  /** The author's branch: a new push. */
  | { kind: "head"; head: string | null }
  /** Stopped at its deadline; `progressed`: it handled items or made other progress, which is saved. */
  | { kind: "deadline"; progressed: boolean }
  | { kind: "unknown" };

export type RetryKind = RetryDependency["kind"];

/** The current state a failure's dependency is compared with. A value the caller does not read is left out. */
export type RetryState = {
  ms: number;
  image?: string | null;
  head?: string | null;
  base?: string | null;
  /** The input the failed try saw has changed. */
  inputChanged?: boolean;
  /** New code was released after `ms`. */
  newCodeSince: (ms: number) => boolean;
  /** The layer was seen working after `ms`: its health check passed, or a later job that uses it succeeded. */
  layerWorksSince: (layer: string, ms: number) => boolean;
};

/** Another try may run now; else the time it may (null: only the change named in `waitsFor` ends the wait). */
export type RetryVerdict = { retry: true } | { retry: false; until: number | null; waitsFor: string };

/** Failures in a row after which a failure nothing names stops retrying on time and waits for new code. */
export const RETRY_TRIES_MAX = RETRY_BACKOFF_MIN.length + 1;
/** The same for a deadline stop that saved nothing: each try is paid work up to the deadline. */
export const RETRY_DEADLINE_TRIES_MAX = 3;

/**
 * Whether another try may run after `failures` failures in a row, the newest ended at `endedMs` with `on`. New code ends every
 * wait but a rate limit's, since it may change how the failure is read.
 */
export function retryVerdict(on: RetryDependency, endedMs: number, failures: number, now: RetryState): RetryVerdict {
  const code = now.newCodeSince(endedMs);
  const changed = (was: string | null, is: string | null | undefined, what: string): RetryVerdict | null => {
    if (is === undefined || was === null) return null;
    return is !== was || code ? { retry: true } : { retry: false, until: null, waitsFor: what };
  };
  switch (on.kind) {
    case "rate-limit":
      return now.ms >= on.until ? { retry: true } : { retry: false, until: on.until, waitsFor: "the end of the rate limit" };
    case "deadline":
      if (on.progressed) return { retry: true };
      return series(endedMs, failures, now, code, RETRY_DEADLINE_TRIES_MAX, RETRY_DEADLINE_MIN_MS, false);
    case "image": return changed(on.image, now.image, "a new toolchain image") ?? series(endedMs, failures, now, code);
    case "lockfile": return changed(on.head, now.head, "a commit that updates the lock file") ?? series(endedMs, failures, now, code);
    case "base": return changed(on.base, now.base, "the base branch to move") ?? series(endedMs, failures, now, code);
    case "head": return changed(on.head, now.head, "a new push to the branch") ?? series(endedMs, failures, now, code);
    case "layer":
      // Past the series, the layer seen working ends the wait; within it the series' wait still holds.
      if (failures >= RETRY_TRIES_MAX && now.layerWorksSince(on.layer, endedMs)) return { retry: true };
      return series(endedMs, failures, now, code, RETRY_TRIES_MAX, 0, false, `the ${on.layer} layer to work again`);
    case "unknown":
      return series(endedMs, failures, now, code, RETRY_TRIES_MAX, 0, true);
  }
}

/** The wait before the try after `failures` failures in a row, from the bounded series. */
export const delayMs = (failures: number): number => RETRY_BACKOFF_MIN[Math.min(Math.max(failures, 1), RETRY_BACKOFF_MIN.length) - 1]! * 60_000;

/**
 * The bounded series: within `max` failures the next try runs after the series' wait (at least `minMs`); past it only new code
 * (or `alsoEnds`) ends the wait. `inputEnds`: a single failure whose input changed tries again at once.
 */
function series(endedMs: number, failures: number, now: RetryState, code: boolean, max = RETRY_TRIES_MAX, minMs = 0, inputEnds = true, alsoEnds?: string): RetryVerdict {
  if (code) return { retry: true };
  if (failures >= max) return { retry: false, until: null, waitsFor: alsoEnds ? `${alsoEnds} or new code` : "new code" };
  if (inputEnds && failures === 1 && now.inputChanged) return { retry: true };
  const until = endedMs + Math.max(minMs, delayMs(failures));
  return now.ms >= until ? { retry: true } : { retry: false, until, waitsFor: "the backoff" };
}

/** A job's error that names a deadline stop or a lack of progress (src/runner/job-host.ts). */
const DEADLINE = /^stopped: (ran past|no progress for) /;
/** A rate limit with the time it ends: "retry at <ISO time>" or "retry-after: <seconds>". */
const RATE_LIMIT = /\b(?:429|rate[- ]limit(?:ed|ing)?)\b/i;
const RETRY_AT = /retry at (\d{4}-\d\d-\d\dT[\d:.]+Z)/i;
const RETRY_AFTER = /retry-after:\s*(\d+(?:\.\d+)?)/i;
/** Errors of the services AutoCraft's jobs use that say nothing about the work (as INFRA_ERROR in src/data/jobs/fragments.ts). */
const DATABASE = /database connection was lost/i;
const GITHUB = /\bHTTP\/?[\d.]* ?5\d\d\b|\b5\d\d (?:Bad Gateway|Service Unavailable|Gateway Timeout|Internal Server Error)\b/i;
const NETWORK = /fetch failed|ECONNRESET|ETIMEDOUT|socket hang up|ENOTFOUND|EAI_AGAIN/i;
const IMAGE = /toolchain image/i;
const LOCKFILE = /Cargo\.lock|lock ?file|--locked|--frozen-lockfile/i;

/**
 * What a failed job's error depends on. `progress`: the job handled items or made other progress before it ended. A rate limit
 * without a named end backs off on the series from `endedMs`.
 */
export function jobFailureDependency(error: string | null, endedMs: number, progress: boolean): RetryDependency {
  const e = error ?? "";
  if (DEADLINE.test(e)) return { kind: "deadline", progressed: progress };
  if (RATE_LIMIT.test(e)) {
    const at = RETRY_AT.exec(e)?.[1], after = RETRY_AFTER.exec(e)?.[1];
    if (at && Number.isFinite(Date.parse(at))) return { kind: "rate-limit", until: Date.parse(at) };
    if (after) return { kind: "rate-limit", until: endedMs + Math.max(1000, Math.round(Number(after) * 1000)) };
  }
  if (DATABASE.test(e)) return { kind: "layer", layer: "database" };
  if (GITHUB.test(e)) return { kind: "layer", layer: "github" };
  if (NETWORK.test(e)) return { kind: "layer", layer: "network" };
  if (IMAGE.test(e)) return { kind: "image", image: null };
  if (LOCKFILE.test(e)) return { kind: "lockfile", head: null };
  return { kind: "unknown" };
}
