// The work on the items a thread (or a command reply) follows, posted where the command was answered (src/discord/threads.ts).
//
// What is posted: for each followed item, its status line whenever it changes (the item's label and the state's public form from
// view(), never a runner, Task Runner owner or infrastructure detail: "Working: Reviewing the PR.", "Working: Queued to start."
// (a task other than an update that no Task Runner has claimed, or whose call is held), "Waiting to start." (the label is not
// repeated where the public form starts with it), "Merged."), and its result when it comes back to a person with a question: the numbered parts and the question's line word for
// word, with a link button to the status comment (to the item where none is known). The status lines of one target that changed
// together go in one message. A result that changes while its question stays open edits its message; a new link edits only the
// button.
//
// Long results: a result that does not fit one message gets a Haiku summary of its parts (discord.result.haiku, on an Interactive
// slot); the question's line stays word for word. Without a summary the parts are cut to fit, with how many more are on GitHub.
// The text is kept in memory by the result's hash, so a send that is tried again makes no new call.
//
// Private repos and quiet items (visibility.ts discordDetail): status lines and links only, never parts, questions or review text;
// an item waiting for an answer shows only its label. An item that becomes status-only after its result was posted has that
// message edited down to its status line and link.
//
// When: like Alerts.start (alerts.ts), a poll of the change markers of the item core's `core` topic; a change runs one pass, and so
// does a new follow (AtCommands' `followed`). A pass reads each followed item's view, visibility and status comment, and builds what
// it posts only for items where one of them changed, that a target newly follows, or whose post failed. Nothing here writes a
// planner topic (`discord_follow_posts` feeds none). What was posted is kept per (target, item) in `discord_follow_posts`, so a
// restart posts nothing twice. A target whose channel is gone or closed to the bot (Discord codes 10003, 50001) stops being followed;
// any other failed send backs that target off (FAIL_FIRST_MS, doubling up to FAIL_MAX_MS) and its items are tried again after it.
import { createHash } from "node:crypto";
import { runModelStep, type ClaudeStep } from "../agents/step.ts";
import { exclusive } from "../async-seq.ts";
import type { ItemRef } from "../commands/parsed.ts";
import * as dc from "../data/discord/index.ts";
import type { FollowPost } from "../data/discord/index.ts";
import { loadStatusCommentIds } from "../data/github/index.ts";
import { loadItems } from "../data/mirror/index.ts";
import type { Db } from "../db/index.ts";
import { t } from "../i18n/index.ts";
import { itemId, type View } from "../item/contract.ts";
import { views as loadViews } from "../item/view.ts";
import { partLine, partsShown, type PartsShown } from "../prstatus/status.ts";
import { commentStatuses } from "../public/status.ts";
import type { DiscordKeys } from "./keys.ts";
import { DISCORD_TAKE_WAIT_MS } from "./limits.ts";
import { MISSING_ACCESS, RestError, UNKNOWN_CHANNEL, UNKNOWN_MESSAGE, type DiscordRest, type EditBody } from "./rest.ts";
import { parseResult, type ResultAsk, type ResultLine, type ResultPart } from "./result-ask.ts";
import { followsOf, resultAad as sealAad, sendToFollow, type Follow } from "./threads.ts";
import { discordDetail, type DiscordDetail } from "./visibility.ts";

/** Discord allows 2000 characters per message; a result is kept under this. */
export const RESULT_MAX = 1900;
const POLL_MS = 2000;
const TOPICS = ["core"];
/** Link buttons in one action row. */
const ROW_BUTTONS = 5;
/** The back-off of a target after a failed send: the first wait, doubled per failure in a row up to the last. */
export const FAIL_FIRST_MS = 30_000;
export const FAIL_MAX_MS = 30 * 60_000;
/** Result texts kept in memory by hash. */
const TEXT_CACHE = 200;

/**
 * What the thread shows of one item. `result`: the parts and the question's line, null while no question waits or where only status
 * may show. `head`: a pull request's head in the mirror ('' for an issue), recorded with each post (FollowPost.head).
 */
export type ItemView = {
  ref: ItemRef; key: string; url: string; status: string; detail: DiscordDetail; head: string;
  /** `shown`: what the open question does with the parts, for their labels (partsShown). */
  result: { key: string; parts: ResultPart[]; rec: string | null; shown: PartsShown } | null;
};

export type ResultDeps = {
  db: Db; keys: DiscordKeys; rest: Pick<DiscordRest, "createMessage" | "editMessage">; log: (line: string) => void;
  /** The Haiku summary of a long result's parts; null when there is none. Tests replace it. */
  summarize?: (db: Db, a: ResultAsk) => Promise<ResultLine[] | null>;
  now?: () => number;
};

const SUMMARY_STEP: ClaudeStep<ResultAsk, ResultLine[]> = {
  provider: "claude", id: "discord.result.haiku",
  toPrompt: (a) => [a],
  parse: async (text, a) => {
    const v = parseResult(text, a);
    return v === null ? null : { value: v };
  },
};

export const modelSummary = async (db: Db, a: ResultAsk): Promise<ResultLine[] | null> => {
  const r = await runModelStep(db, SUMMARY_STEP, a, { maxWaitMs: DISCORD_TAKE_WAIT_MS });
  return r.ok ? r.value : null;
};

const shortKey = (i: ItemRef): string => `${i.repo.split("/").pop()!}#${i.number}`;
const hash = (s: string): string => createHash("sha256").update(s).digest("base64url").slice(0, 22);
/** Text from GitHub or a model in a message: no mention or link syntax, one line. */
const plain = (s: string): string => s.replace(/[<>]/g, " ").replace(/\s+/g, " ").trim();

/** What is read of every followed item each pass: its view, visibility and status comment id; `sig` changes when any does. */
type Glance = { v: View | undefined; detail: DiscordDetail; commentId: string | undefined; sig: string };

/**
 * The status line: the label and the state's public form (View.public: no runner, login, slot, quota or infrastructure detail),
 * or the label alone while a question waits (its line goes in the result) or where the public form repeats it.
 */
export function statusOf(v: Pick<View, "state" | "label" | "public">): string {
  if (v.state === "asking") return `${v.label}.`;
  return v.public.startsWith(v.label) ? v.public : t("{label}: {line}", { label: v.label, line: v.public });
}

export async function glances(db: Db, refs: readonly ItemRef[]): Promise<Map<string, Glance>> {
  const out = new Map<string, Glance>();
  if (!refs.length) return out;
  const keys = refs.map((r) => ({ repo: r.repo.split("/").pop()!, number: r.number }));
  const [shown, detail, commentIds] = await db.together(() => Promise.all([loadViews(db, keys), discordDetail(db, refs), loadStatusCommentIds(db, keys.map(itemId))]));
  for (const k of keys) {
    const key = itemId(k);
    const v = shown.get(key);
    const d = detail.get(key) ?? "status", commentId = commentIds.get(key);
    // What is posted: the public form, and the state line only as a question's recommendation.
    const seen = v ? `${v.state}|${hash(v.question ? v.line : v.public)}|${hash(JSON.stringify([v.parts, partsShown(v)]))}|${v.question?.id ?? ""}` : "-";
    out.set(key, { v, detail: d, commentId, sig: `${seen}|${d}|${commentId ?? ""}` });
  }
  return out;
}

/** What each of `refs` shows now, by `repo#number`; an item without a public status row or an item core row is absent. */
export async function itemViews(db: Db, refs: readonly ItemRef[], seen?: Map<string, Glance>): Promise<Map<string, ItemView>> {
  const out = new Map<string, ItemView>();
  if (!refs.length) return out;
  const keys = refs.map((r) => ({ repo: r.repo.split("/").pop()!, number: r.number }));
  const [g, statuses, mirror] = await Promise.all([seen ?? glances(db, refs), commentStatuses(db, refs), loadItems(db, keys, "pr")]);
  for (const ref of refs) {
    const key = shortKey(ref);
    const status = statuses.get(key), at = g.get(key);
    if (!status || !at?.v) continue;
    const { v, detail } = at;
    const asking = v.state === "asking" && !!v.question;
    out.set(key, {
      ref, key, url: at.commentId ? `${status.url}#issuecomment-${at.commentId}` : status.url, status: statusOf(v), detail,
      head: v.kind === "pr" ? mirror.get(key)?.head_oid ?? "" : "",
      result: asking && detail === "full" ? {
        // Keyed by the question: a new question posts anew, a change of the open one's parts edits its message.
        key: `q:${v.question!.id}`,
        parts: v.parts.map((p) => ({ n: p.n, title: plain(p.title), state: p.state, ...(p.blocking ? { major: true } : {}) })),
        rec: v.line,
        shown: partsShown(v),
      } : null,
    });
  }
  return out;
}

const button = (label: string, url: string): unknown => ({ type: 2, style: 5, label: label.slice(0, 80), url });
const rows = (buttons: unknown[]): unknown[] => {
  const out: unknown[] = [];
  for (let i = 0; i < buttons.length && out.length < 5; i += ROW_BUTTONS) out.push({ type: 1, components: buttons.slice(i, i + ROW_BUTTONS) });
  return out;
};

/** The result's text as GitHub's status comment shows it: the status line, the parts, the recommendation line. */
export const fullResult = (v: ItemView): string => {
  const r = v.result!;
  return [`**${v.key}** ${v.status}`, ...(r.parts.length ? [[t("Parts:"), ...r.parts.map((p) => partLine(p, r.shown))].join("\n")] : []), ...(r.rec ? [r.rec] : [])].join("\n\n");
};

/** The result cut to fit: as many parts as fit before the recommendation line, which is kept whole. */
export function cutResult(v: ItemView, max = RESULT_MAX): string {
  const r = v.result!;
  const head = `**${v.key}** ${v.status}`;
  const rec = r.rec ? r.rec.slice(0, Math.max(0, max - head.length - 200)) : null;
  let room = max - head.length - (rec ? rec.length + 2 : 0) - 60;
  const lines: string[] = [];
  for (const p of r.parts) {
    const l = partLine(p, r.shown);
    if (l.length + 1 > room) break;
    lines.push(l);
    room -= l.length + 1;
  }
  const more = r.parts.length - lines.length;
  if (more) lines.push(t("- …and {n} more on GitHub", { n: more }));
  return [head, ...(r.parts.length ? [[t("Parts:"), ...lines].join("\n")] : []), ...(rec ? [rec] : [])].join("\n\n").slice(0, max);
}

/** The result with Haiku's summary of its parts; the recommendation line word for word. */
export function summaryResult(v: ItemView, lines: readonly ResultLine[], max = RESULT_MAX): string {
  const r = v.result!;
  const text = [
    `**${v.key}** ${v.status}`,
    [t("Main findings, in short:"), ...lines.map((l) => `- **${l.parts.join(", ")}** ${plain(l.text)}`)].join("\n"),
    ...(r.rec ? [r.rec] : []),
    t("The full result is on GitHub."),
  ].join("\n\n");
  return text.length <= max ? text : cutResult(v, max);
}

const linkRow = (v: ItemView): unknown[] => rows([button(t("Full result on GitHub"), v.url)]);
/** The channel is gone or closed to the bot: following it is over. */
const goneTarget = (e: unknown): boolean => e instanceof RestError && (e.code === UNKNOWN_CHANNEL || e.code === MISSING_ACCESS);

export class ThreadResults {
  #d: ResultDeps;
  #running: Promise<void> | null = null;
  #again = false;
  #last = "";
  /** Each followed item's Glance signature as the last pass handled it. */
  #sig = new Map<string, string>();
  /** Items whose post failed or waits out a back-off, to build again on the next pass. */
  #pending = new Set<string>();
  #backoff = new Map<string, { until: number; fails: number }>();
  #texts = new Map<string, string>();

  constructor(d: ResultDeps) {
    this.#d = d;
  }

  /** Polls the change markers of the item core topic; a change, or the end of a target's back-off, runs one pass. Runs a first pass at once. */
  start(signal: AbortSignal): void {
    void this.sync();
    const poll = exclusive(async () => {
      try {
        const seqs = await this.#d.db.seqs();
        const sig = TOPICS.map((k) => seqs[k] ?? 0).join(",");
        const now = this.#now();
        const retry = this.#pending.size > 0 && [...this.#backoff.values()].some((b) => b.until <= now);
        if (sig !== this.#last || retry) { this.#last = sig; void this.sync(); }
      } catch (e) {
        this.#d.log(`discord: thread results poll failed: ${(e as Error).message}`);
      }
    });
    const timer = setInterval(() => void poll.skip(), POLL_MS);
    timer.unref();
    signal.addEventListener("abort", () => clearInterval(timer), { once: true });
  }

  /** One pass. Passes never overlap; a request during a pass runs another after it, and its promise resolves when that one has finished. */
  sync(): Promise<void> {
    if (this.#running) { this.#again = true; return this.#running; }
    const run = (async () => {
      try {
        do {
          this.#again = false;
          try { await this.#pass(); } catch (e) { this.#d.log(`discord: thread results pass failed: ${(e as Error).message}`); }
        } while (this.#again);
      } finally {
        this.#running = null;
      }
    })();
    this.#running = run;
    return run;
  }

  #now(): number {
    return (this.#d.now ?? Date.now)();
  }

  async #pass(): Promise<void> {
    const { db, keys } = this.#d;
    const [rows, posts] = await Promise.all([dc.loadAllFollows(db), dc.loadFollowPosts(db)]);
    // Counted from the stored rows, so a target whose seal does not open is not taken for one nobody follows.
    const followed = new Set(rows.map((r) => dc.followPostKey(r)));
    if ([...posts.keys()].some((k) => !followed.has(k))) await dc.pruneFollowPosts(db);
    const follows = followsOf(keys, rows);
    const refs = [...new Map(follows.flatMap((f) => f.items).map((i) => [shortKey(i), i])).values()];
    const seen = await glances(db, refs);
    const fresh = (f: Follow, i: ItemRef): boolean => !posts.has(dc.followPostKey({ targetHash: f.targetHash, repo: i.repo, number: i.number }));
    const due = new Set(refs.map(shortKey).filter((k) => this.#pending.has(k) || this.#sig.get(k) !== seen.get(k)?.sig));
    for (const f of follows) for (const i of f.items) if (fresh(f, i)) due.add(shortKey(i));
    for (const k of [...this.#sig.keys()]) if (!seen.has(k)) this.#sig.delete(k);
    if (!due.size) return;
    const views = await itemViews(db, refs.filter((r) => due.has(shortKey(r))), seen);
    const pending = new Set<string>();
    const now = this.#now();
    for (const f of follows) {
      const items = f.items.filter((i) => due.has(shortKey(i)));
      if (!items.length) continue;
      const b = this.#backoff.get(f.targetHash);
      if (b && b.until > now) { for (const i of items) pending.add(shortKey(i)); continue; }
      try {
        await this.#target(f, items, views, posts);
        this.#backoff.delete(f.targetHash);
      } catch (e) {
        if (goneTarget(e)) {
          this.#d.log(`discord: thread results: target ${f.targetHash.slice(0, 8)} is gone or closed to the bot (${(e as RestError).code}); it stops following`);
          await dc.removeFollows(db, [f.targetHash]);
          this.#backoff.delete(f.targetHash);
          continue;
        }
        const fails = (b?.fails ?? 0) + 1;
        const wait = Math.min(FAIL_MAX_MS, FAIL_FIRST_MS * 2 ** (fails - 1));
        this.#backoff.set(f.targetHash, { until: now + wait, fails });
        this.#d.log(`discord: thread results not posted (target ${f.targetHash.slice(0, 8)}, failure ${fails}, next try in ${Math.round(wait / 1000)} s): ${(e as Error).message}`);
        for (const i of items) pending.add(shortKey(i));
      }
    }
    for (const k of due) { const g = seen.get(k); if (g) this.#sig.set(k, g.sig); }
    this.#pending = pending;
  }

  /** Edits a message of the target; false when Discord no longer has it (10008). */
  async #edit(f: Follow, messageId: string, body: EditBody): Promise<boolean> {
    try {
      await this.#d.rest.editMessage(f.target.channelId, messageId, body);
      return true;
    } catch (e) {
      if (e instanceof RestError && e.code === UNKNOWN_MESSAGE) return false;
      throw e;
    }
  }

  /** Results first, one message per result, then one message of the changed status lines; each post is recorded as soon as it is sent. */
  async #target(f: Follow, items: readonly ItemRef[], views: Map<string, ItemView>, posts: Map<string, FollowPost>): Promise<void> {
    const { db, keys, rest } = this.#d;
    const at = new Date(this.#now()).toISOString();
    const changed: { v: ItemView; post: FollowPost }[] = [];
    for (const item of items) {
      const v = views.get(shortKey(item));
      if (!v) continue;
      const base = { targetHash: f.targetHash, repo: item.repo, number: item.number };
      const prev = posts.get(dc.followPostKey(base));
      const statusHash = hash(v.status);
      const msg = prev?.sealed ? keys.open(prev.sealed, sealAad(base))?.messageId : undefined;
      const save = async (p: FollowPost): Promise<void> => { await dc.saveFollowPosts(db, [p]); posts.set(dc.followPostKey(p), p); };
      if (v.result) {
        // Hashed before any summary and without the link, so an unchanged result makes no model call and a new link edits only the button.
        const resultHash = hash(fullResult(v)), linkHash = hash(v.url);
        const same = prev?.resultKey === v.result.key;
        if (same && prev!.resultHash === resultHash) {
          if (prev!.linkHash === linkHash) continue;
          if (msg && await this.#edit(f, msg, { components: linkRow(v) })) { await save({ ...prev!, linkHash, at }); continue; }
        }
        const body = { content: await this.#resultText(v, resultHash), components: linkRow(v) };
        if (same && msg && await this.#edit(f, msg, body)) { await save({ ...prev!, statusHash, resultHash, linkHash, head: v.head, at }); continue; }
        const sent = await sendToFollow(rest, f.target, body);
        const sealed = keys.seal({ guildId: f.target.guildId, channelId: f.target.channelId, messageId: sent.id, at }, sealAad(base));
        await save({ ...base, statusHash, resultKey: v.result.key, resultHash, linkHash, sealed, head: v.head, at });
        continue;
      }
      // The item may show only its status now: its earlier result message keeps no parts or recommendation.
      if (v.detail === "status" && prev?.resultKey) {
        if (msg) await this.#edit(f, msg, { content: `**${v.key}** ${v.status}`, components: rows([button(v.key, v.url)]) });
        await save({ ...prev, statusHash, resultKey: "", resultHash: "", linkHash: "", sealed: "", head: v.head, at });
        continue;
      }
      if (prev?.statusHash === statusHash) continue;
      changed.push({ v, post: { ...base, statusHash, resultKey: prev?.resultKey ?? "", resultHash: prev?.resultHash ?? "", linkHash: prev?.linkHash ?? "", sealed: prev?.sealed ?? "", head: v.head, at } });
    }
    if (changed.length) {
      const content = changed.map(({ v }) => `**${v.key}** ${v.status}`).join("\n").slice(0, RESULT_MAX);
      await sendToFollow(rest, f.target, { content, components: rows(changed.slice(0, 25).map(({ v }) => button(v.key, v.url))) });
      await dc.saveFollowPosts(db, changed.map((c) => c.post));
      for (const c of changed) posts.set(dc.followPostKey(c.post), c.post);
    }
  }

  /** The full result when it fits, else Haiku's summary, else the result cut to fit; kept by `resultHash`. */
  async #resultText(v: ItemView, resultHash: string): Promise<string> {
    const kept = this.#texts.get(resultHash);
    if (kept !== undefined) return kept;
    const full = fullResult(v);
    let text = full;
    if (full.length > RESULT_MAX) {
      const r = v.result!;
      let lines: ResultLine[] | null = null;
      try {
        lines = await (this.#d.summarize ?? modelSummary)(this.#d.db, { ref: v.key, recommendation: r.rec, parts: r.parts });
      } catch (e) {
        this.#d.log(`discord: result summary failed: ${(e as Error).message.slice(0, 200)}`);
      }
      text = lines ? summaryResult(v, lines) : cutResult(v);
    }
    this.#texts.set(resultHash, text);
    if (this.#texts.size > TEXT_CACHE) this.#texts.delete(this.#texts.keys().next().value!);
    return text;
  }
}

