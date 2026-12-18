// The health-check status board of an alert channel: a channel an operator flags (`alerts` on `discord_channels`; the Discord
// page, `set_discord_channel` with alerts, or `autocraft-server discord alerts-channel`) gets one message that lists the checks
// that are not ok, edited in place, and one new post when a check turns to fail and one when it leaves fail. Warnings show on the
// board only. Nothing pings: every send allows no mention.
//
// What shows is staff-visible, so counts and times may show, but never a repo name, a host or error text: a grouped check
// (publicChecks: a repo-scoped family, a set of steps or deadlines) shows its group's id, state, since and count, and an ungrouped
// check shows its id, state, since and its brief (the viewer's sentence). A dashboard link is given only for an ungrouped check,
// since a grouped check's page can name a repo.
//
// When: one pass a minute (POLL_MS), and one pass at once on start. A pass with no flagged channel and no board to remove is
// one query. The checks are computed once for every flagged channel, with the probe flag (stored state only, no GitHub call),
// which reads the database's facts; a failed computation posts nothing and is logged.
//
// State: the last state of each check per channel is kept in `discord_channel_check_state` (a row only while a check is not ok),
// so a restart posts nothing twice, and the first pass after a channel is flagged posts the checks failing then, once. A send that
// fails backs the channel off (FAIL_FIRST_MS, doubling up to FAIL_MAX_MS); a channel that is gone or closed to the bot (10003,
// 50001) gets no posts until it is flagged again or becomes viewable.
//
// Unflagging: the state is cleared and the board is deleted, best-effort; a board Discord no longer has is not an error.
import { computeChecks, publicChecks, type Check } from "../health-checks.ts";
import * as dc from "../data/discord/index.ts";
import type { Db } from "../db/index.ts";
import { t } from "../i18n/index.ts";
import { soft } from "./alerts.ts";
import { FAIL_FIRST_MS, FAIL_MAX_MS } from "./results.ts";
import { MISSING_ACCESS, RestError, UNKNOWN_CHANNEL, UNKNOWN_MESSAGE, type DiscordRest, type MessageBody } from "./rest.ts";

export const POLL_MS = 60_000;
/** Discord allows 2000 characters per message; a board is kept under this. */
const BOARD_MAX = 1900;
/** Even an unchanged board is periodically verified, so manual deletion is noticed. */
const BOARD_RECHECK_MS = 10 * POLL_MS;

/** What the board and the posts need from Discord; the REST client, or a fake in tests. */
export type AlertRest = Pick<DiscordRest, "createMessage" | "editMessage" | "deleteMessage">;

export type ChannelAlertDeps = {
  db: Db; rest: AlertRest; log: (line: string) => void;
  /** The dashboard's base URL; no link is given without one. */
  baseUrl: string | null;
  now?: () => number;
  /** Replaced in tests: the checks, as computeChecks gives them. */
  checks?: (db: Db, nowMs: number) => Promise<Check[]>;
};

/** One check that is not ok, as the board and the posts show it. `brief` and `link` are null for a grouped check. */
export type Shown = { id: string; state: "fail" | "warn"; since: string | null; count?: number; of?: number; brief: string | null; link: string | null };

/** The checks that are not ok, by the id they show under (publicChecks' ids: a group's name for a grouped check). */
export function shownOf(checks: Check[], baseUrl: string | null): Map<string, Shown> {
  const out = new Map<string, Shown>();
  for (const p of publicChecks(checks).checks) {
    if (p.state === "ok") continue;
    const raw = checks.filter((c) => (c.group ?? c.id) === p.id);
    const grouped = raw.some((c) => c.group !== undefined);
    const first = raw[0];
    // An item's or repo's page path names the repo, so it is never linked from the board.
    const linkable = !grouped && first && baseUrl && !/^\/(items|repos)(\/|$)/.test(first.to);
    out.set(p.id, {
      id: p.id, state: p.state, since: p.since,
      ...(p.count !== undefined ? { count: p.count } : {}), ...(p.of !== undefined ? { of: p.of } : {}),
      brief: grouped || !first ? null : first.brief,
      link: linkable ? `${baseUrl.replace(/\/+$/, "")}${first.to}` : null,
    });
  }
  return out;
}

const when = (iso: string): string => `${iso.slice(0, 16).replace("T", " ")} UTC`;

/** One line for a check: its id, state, count and since. */
function lineOf(s: Shown): string {
  const state = s.state === "fail" ? t("failing") : t("warning");
  const parts = [`${soft(s.id, 80)}: ${state}`];
  if (s.count !== undefined) parts.push(s.of !== undefined ? t("{count} of {of}", { count: s.count, of: s.of }) : t("{count}", { count: s.count }));
  if (s.since) parts.push(t("since {when}", { when: when(s.since) }));
  return parts.join(", ");
}

/** The board: one line per check that is not ok, with its brief and link; one line when all are ok. */
export function boardText(shown: Iterable<Shown>): string {
  const list = [...shown];
  if (!list.length) return t("Health checks: all ok.");
  const lines = [t("Health checks: {count} not ok.", { count: list.length })];
  for (const s of list) lines.push(`• ${lineOf(s)}${s.brief ? ` — ${soft(s.brief, 160)}` : ""}${s.link ? `\n  ${s.link}` : ""}`);
  return lines.join("\n").slice(0, BOARD_MAX);
}

/** The post for a check that turned to fail. */
export function failText(s: Shown): string {
  return soft(t("Health check failing: {line}", { line: lineOf(s) }), 600) + (s.link ? `\n${s.link}` : "");
}

/** The post for a check that left fail: now ok, or a warning. */
export function recoveredText(id: string, now: "warn" | "ok"): string {
  return soft(t("Health check {id} is no longer failing (now {state}).", { id: soft(id, 80), state: now === "ok" ? t("ok") : t("warning") }), 300);
}

/** A send that means the channel is gone or closed to the bot. */
const goneChannel = (e: unknown): boolean => e instanceof RestError && (e.code === UNKNOWN_CHANNEL || e.code === MISSING_ACCESS);

const message = (content: string): MessageBody => ({ content, allowed_mentions: { parse: [] } });

// probe: stored state only, no GitHub call; textless: the board and posts never show a check's text, so its wording is not read.
const defaultChecks = (db: Db, nowMs: number): Promise<Check[]> => computeChecks(db, nowMs, true, true);

export class ChannelAlerts {
  #d: ChannelAlertDeps;
  #running: Promise<void> | null = null;
  /** Channels whose send was refused as gone or closed: the flag they were refused under (viewable or not). */
  #gone = new Map<string, boolean>();
  #backoff = new Map<string, { until: number; fails: number }>();
  /** The `alerts_epoch` each flagged channel had at the last pass. */
  #epochs = new Map<string, number>();
  /** Channels whose board delete failed, so the failure is logged once while later passes try again. */
  #undeleted = new Set<string>();
  /** The last confirmed board message and text. Identical boards need only a periodic verification. */
  #shown = new Map<string, { id: string; text: string; checkedAt: number }>();

  constructor(d: ChannelAlertDeps) {
    this.#d = d;
  }

  /** Runs a pass now and then one every POLL_MS. */
  start(signal: AbortSignal): void {
    void this.sync();
    const timer = setInterval(() => void this.sync(), POLL_MS);
    timer.unref();
    signal.addEventListener("abort", () => clearInterval(timer), { once: true });
  }

  /** One pass; a call during a pass gets that pass's promise, so passes never overlap. */
  sync(): Promise<void> {
    if (this.#running) return this.#running;
    const run = this.#pass()
      .catch((e: Error) => this.#d.log(`discord: channel alerts pass failed: ${e.message}`))
      .finally(() => { this.#running = null; });
    this.#running = run;
    return run;
  }

  #now(): number {
    return (this.#d.now ?? Date.now)();
  }

  async #pass(): Promise<void> {
    const { db } = this.#d;
    const boards = await dc.loadAlertBoards(db);
    for (const b of boards.filter((x) => !x.alerts)) await this.#unflag(b);
    // A channel switched off and on again between two passes was never seen unflagged, but its epoch moved: it starts afresh
    // as an unflagged one would, with its old board deleted, its refusal forgotten and its saved check states cleared.
    const flagged: typeof boards = [];
    for (const b of boards.filter((x) => x.alerts)) {
      const seen = this.#epochs.get(b.channelId);
      this.#epochs.set(b.channelId, b.epoch);
      if (seen !== undefined && seen !== b.epoch) {
        const deleted = await this.#unflag(b);
        await dc.clearCheckStates(db, b.channelId);
        // A board Discord refused to delete is kept and edited in place, so no stale board is left behind a new one.
        flagged.push({ ...b, message: deleted ? null : b.message });
      } else flagged.push(b);
    }
    // A refused channel with no board posted is absent from `boards` once unflagged, so its refusal (and backoff) is
    // forgotten here; flagging it again then posts afresh, as the refusal rule promises.
    const live = new Set(flagged.map((b) => b.channelId));
    for (const id of this.#gone.keys()) if (!live.has(id)) { this.#gone.delete(id); this.#backoff.delete(id); this.#shown.delete(id); }
    for (const id of this.#epochs.keys()) if (!live.has(id)) this.#epochs.delete(id);
    await dc.clearCheckStatesExcept(db, flagged.map((b) => b.channelId));
    if (!flagged.length) return;
    let checks: Check[];
    try {
      checks = await (this.#d.checks ?? defaultChecks)(db, this.#now());
    } catch (e) {
      this.#d.log(`discord: channel alerts not posted, the health checks failed: ${(e as Error).message}`);
      return;
    }
    const shown = shownOf(checks, this.#d.baseUrl);
    for (const b of flagged) {
      const gone = this.#gone.get(b.channelId);
      if (gone !== undefined) {
        // Metadata may lag the actual refusal. Remember any later observed loss of visibility too.
        if (!b.viewable) { this.#gone.set(b.channelId, false); continue; }
        if (gone) continue;
        this.#gone.delete(b.channelId);
      }
      const back = this.#backoff.get(b.channelId);
      if (back && back.until > this.#now()) continue;
      try {
        await this.#transitions(b.channelId, shown);
        await this.#board(b.channelId, b.message, shown);
        this.#backoff.delete(b.channelId);
      } catch (e) {
        if (goneChannel(e)) {
          this.#d.log(`discord: channel alerts: channel ${b.channelId} is gone or closed to the bot (${(e as RestError).code}); it gets no posts until flagged again or viewable`);
          this.#gone.set(b.channelId, b.viewable);
          this.#backoff.delete(b.channelId);
          continue;
        }
        const fails = (back?.fails ?? 0) + 1;
        const wait = Math.min(FAIL_MAX_MS, FAIL_FIRST_MS * 2 ** (fails - 1));
        this.#backoff.set(b.channelId, { until: this.#now() + wait, fails });
        this.#d.log(`discord: channel alerts not posted (channel ${b.channelId}, failure ${fails}, next try in ${Math.round(wait / 1000)} s): ${(e as Error).message}`);
      }
    }
  }

  /** Posts a check's fail or recovery, and stores its state after each post, so a failed post is tried again and a sent one is not. */
  async #transitions(channelId: string, shown: Map<string, Shown>): Promise<void> {
    const { db, rest } = this.#d;
    const prev = await dc.loadCheckStates(db, channelId);
    const ids = new Set([...prev.keys(), ...shown.keys()]);
    for (const id of ids) {
      const now = shown.get(id)?.state ?? null;
      const was = prev.get(id) ?? null;
      if (now === "fail" && was !== "fail") {
        await rest.createMessage(channelId, message(failText(shown.get(id)!)));
      } else if (was === "fail" && now !== "fail") {
        await rest.createMessage(channelId, message(recoveredText(id, now ?? "ok")));
      }
      // A warning is stored too, so a warning that turns to fail posts, and one that clears does not.
      await dc.saveCheckState(db, channelId, id, now);
    }
  }

  /** Edits the board in place, or posts it anew when there is none or Discord no longer has it (10008). */
  async #board(channelId: string, current: string | null, shown: Map<string, Shown>): Promise<void> {
    const { db, rest } = this.#d;
    const text = boardText(shown.values());
    const previous = this.#shown.get(channelId);
    if (current && previous?.id === current && previous.text === text && this.#now() - previous.checkedAt < BOARD_RECHECK_MS) return;
    if (current) {
      try {
        await rest.editMessage(channelId, current, message(text));
        this.#shown.set(channelId, { id: current, text, checkedAt: this.#now() });
        return;
      } catch (e) {
        if (!(e instanceof RestError && e.code === UNKNOWN_MESSAGE)) throw e;
      }
    }
    const { id } = await rest.createMessage(channelId, message(text));
    await dc.setAlertsMessage(db, channelId, id);
    this.#shown.set(channelId, { id, text, checkedAt: this.#now() });
  }

  /**
   * Unflagged: the board is deleted and its id cleared. The state rows went with the flag check in the pass. When Discord refuses
   * the delete for any reason but the message (or its channel) being gone, the id is kept so the next pass tries again; false then.
   */
  async #unflag(b: { channelId: string; message: string | null }): Promise<boolean> {
    const { db, rest, log } = this.#d;
    if (b.message) {
      try {
        await rest.deleteMessage(b.channelId, b.message);
        this.#undeleted.delete(b.channelId);
      } catch (e) {
        if (!(e instanceof RestError && (e.code === UNKNOWN_MESSAGE || e.code === UNKNOWN_CHANNEL))) {
          if (!this.#undeleted.has(b.channelId)) {
            this.#undeleted.add(b.channelId);
            log(`discord: channel alerts: the status board of ${b.channelId} was not deleted, trying again on the next pass: ${(e as Error).message}`);
          }
          this.#shown.delete(b.channelId);
          this.#gone.delete(b.channelId);
          this.#backoff.delete(b.channelId);
          return false;
        }
        this.#undeleted.delete(b.channelId);
      }
    }
    await dc.setAlertsMessage(db, b.channelId, null);
    this.#shown.delete(b.channelId);
    this.#gone.delete(b.channelId);
    this.#backoff.delete(b.channelId);
    return true;
  }
}
