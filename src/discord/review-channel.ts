// Review channels: channels an operator marked `review` (`discord_channels.review`; a thread or forum post counts under its parent),
// where people without write access post their own pull requests and issues to have them reviewed. See docs/pipeline.md.
//
// Who: a sender who may send commands (a link made with a dashboard code and an access row, links.ts mayCommand) is left to the
// @-commands and pings as in any channel (pings.ts). Every other person's new message in a review channel is handled here, and
// review is the only thing it can start: no ping or command word is needed, the items it links or names (refs.ts parseRefs, tracked
// repos only) are each reviewed. A message that names no item, or whose words read as another command (merge, fix-up, hold, a
// weight word, a status lookup, yes, ...), runs nothing and gets one short reply, at most one per REFUSAL_GAP_MS per sender. A sender
// with no linked GitHub login gets the /verify link: the public verify pages link the Discord account to the GitHub login they
// prove (a verified link), which gives no dashboard access and no command beyond this.
//
// Each item: refused when its repo is not public, or when its author (the mirror's) is not the sender's linked login. Not started
// again when a review of it is queued or running, or one ended at its current head (data/task reviewAtHead): the reply links it.
// Each sender starts at most `discord_reviews_per_day` reviews in 24 hours (`discord_review_starts`, keyed by the sender's keyed
// hash); past it the reply says when the next one is possible. A review starts as request() with one structured `review` and
// `reviewOnly` (no write check, no merge approval; refused on an item whose work or question a maintainer looks after), by the
// linked login, from Discord, and runs on shared Task Runners like any review a person asked for.
//
// Answer: one reply, in a public thread started on the post (or in the thread it was sent in), which then follows the items that
// started, so their result and link come there when the review ends (threads.ts answerAndFollow, results.ts). Each start and
// each refusal sent is audited (`discord-review`, `discord-review-refused`).
import * as dc from "../data/discord/index.ts";
import { setting, SETTINGS } from "../data/control/index.ts";
import { loadItems } from "../data/mirror/index.ts";
import { reviewAtHead } from "../data/task/index.ts";
import { request } from "../commands/request.ts";
import { parse } from "../commands/parse.ts";
import type { Db } from "../db/index.ts";
import { t } from "../i18n/index.ts";
import { publicRepoNames } from "../public/status.ts";
import { REFUSAL_GAP_MS, startsWithCommandWord, statusRest, withoutMentions, type AtMessage } from "./at-commands.ts";
import { audit } from "./audit.ts";
import type { DiscordKeys } from "./keys.ts";
import { loginOf, mayCommand } from "./links.ts";
import { CREATE_PUBLIC_THREADS, READ_MESSAGE_HISTORY, SEND_MESSAGES_IN_THREADS, guildPerms } from "./perms.ts";
import { parseRefs, withoutRefs, type ItemKey } from "./refs.ts";
import { publicShown, replyRef, shownOf } from "./request-v2.ts";
import { itemViews } from "./results.ts";
import { trackedRepos } from "./store.ts";
import { answerAndFollow, type ThreadRest } from "./threads.ts";
import { WindowLimits } from "./window-limit.ts";

const THREAD_PERMS = CREATE_PUBLIC_THREADS | SEND_MESSAGES_IN_THREADS | READ_MESSAGE_HISTORY;
const SEEN_MAX = 2000;
const VERIFY_PATH = "/verify";

export type ReviewChannelDeps = {
  db: Db; keys: DiscordKeys; rest: ThreadRest; log: (line: string) => void;
  /** The dashboard's public address, for the /verify link; null when unknown. */
  baseUrl: string | null;
  now?: () => number;
  /** Called once the answer is posted and its thread follows what started, so the first status lines go out at once. */
  followed?: () => void;
};

const refOf = (i: ItemKey): string => `${i.repo}#${i.number}`;
/** Words a message may carry beside its items without reading as anything but a review: separators only. */
const BARE = /^[\s,.:;!?&+-]*$/;

/**
 * Whether the text apart from its item references reads as a command other than a plain `review` (a command word first, or the whole
 * of it read as one): such a message is refused rather than taken for a review.
 */
export function otherCommand(text: string): boolean {
  if (statusRest(withoutMentions(text)) !== null) return true;
  const rest = withoutRefs(withoutMentions(text)).replace(/\s+/g, " ").trim();
  if (BARE.test(rest)) return false;
  const p = parse(rest);
  const commandish = startsWithCommandWord(rest) || p.kind !== "ambiguous";
  if (!commandish) return false;
  return !(p.kind === "commands" && p.parts.length > 0 && p.parts.every((x) => x.word === "review"));
}

export class ReviewChannel {
  #d: ReviewChannelDeps;
  #refusals = new WindowLimits();
  /** Ids of messages already taken: a replayed MESSAGE_CREATE (gateway resume) must not start or count anything twice. */
  #seen = new Set<string>();

  constructor(deps: ReviewChannelDeps) {
    this.#d = deps;
  }

  #now(): number {
    return (this.#d.now ?? Date.now)();
  }

  /**
   * The job that answers `m` in a review channel, or null when the channel is none or the sender may send commands (the @-commands
   * and pings then read it as in any channel). `m` is a person's new message. The job never throws past the caller's job runner.
   */
  async take(m: AtMessage & { author: { id: string } }): Promise<(() => Promise<void>) | null> {
    const { db, keys } = this.#d;
    const where = (await dc.loadReviewChannels(db, [m.channel_id])).get(m.channel_id);
    if (!where) return null;
    const userId = m.author.id;
    const login = await loginOf(db, keys, userId);
    if (login && await mayCommand(db, keys, userId, login)) return null;
    if (!this.#once(m.id)) return async () => {};
    return () => this.#run(m, where, login);
  }

  /** False when message `id` was already taken. */
  #once(id: string): boolean {
    if (this.#seen.has(id)) return false;
    this.#seen.add(id);
    if (this.#seen.size > SEEN_MAX) this.#seen.delete(this.#seen.values().next().value!);
    return true;
  }

  async #run(m: AtMessage & { author: { id: string } }, where: { guildId: string; parentId: string | null }, login: string | null): Promise<void> {
    const { db, keys } = this.#d;
    const text = m.content ?? "";
    const items = parseRefs(text, await trackedRepos(db));
    if (!items.length) return await this.#refuse(m, login, "no-items", t("Post a link to your own pull request or issue to have it reviewed. Only reviews run here; nothing ran."));
    if (otherCommand(text)) return await this.#refuse(m, login, "not-review", t("Only reviews of your own pull requests and issues run here: post the link alone. Nothing ran."));
    if (!login) {
      const url = this.#d.baseUrl ? `${this.#d.baseUrl.replace(/\/+$/, "")}${VERIFY_PATH}` : null;
      return await this.#refuse(m, null, "not-verified", url
        ? t("Verify your GitHub account first, then post again: {url}. Nothing ran.", { url })
        : t("Verify your GitHub account on AutoCraft's /verify page first, then post again. Nothing ran."));
    }
    const author = keys.hash("author", m.author.id);
    const nowMs = this.#now();
    const now = new Date(nowMs).toISOString();
    const [publicNames, cards, prs] = await Promise.all([publicRepoNames(db), loadItems(db, items, "card"), loadItems(db, items, "pr")]);
    const isPublic = new Set(publicNames);
    const lines: { item: ItemKey; line: string }[] = [];
    const refused = async (item: ItemKey, why: string, line: string): Promise<void> => {
      lines.push({ item, line });
      await audit(db, login, "discord-review-refused", refOf(item), { why });
    };
    const eligible: { item: ItemKey; head: string | null }[] = [];
    for (const item of items) {
      const key = refOf(item);
      const card = cards.get(key);
      if (!isPublic.has(item.repo)) { await refused(item, "private", t("{ref} is in a private repository, which is not reviewed from here.", { ref: key })); continue; }
      if (!card) { await refused(item, "unknown", t("AutoCraft has not read {ref} yet; post it again shortly.", { ref: key })); continue; }
      if ((card.author ?? "").toLowerCase() !== login.toLowerCase()) { await refused(item, "not-author", t("{ref} is by someone else: only the author's own items are reviewed here.", { ref: key })); continue; }
      const head = card.kind === "pr" ? prs.get(key)?.head_oid ?? null : null;
      const done = await reviewAtHead(db, item, head);
      if (done) {
        const url = (await itemViews(db, [item])).get(key)?.url ?? card.url ?? key;
        const line = done.state === "done"
          ? t("{ref} was reviewed at its current head already: {url}", { ref: key, url })
          : t("{ref} is being reviewed already: {url}", { ref: key, url });
        await refused(item, "repeat", line);
        continue;
      }
      eligible.push({ item, head });
    }
    // The daily limit: the reviews this sender started in the last 24 hours, then the ones this message would start.
    const max = SETTINGS.discordReviewsPerDay.read(await setting(db, SETTINGS.discordReviewsPerDay.name));
    const used = eligible.length ? await dc.reviewStartsSince(db, author, now) : { count: 0, oldest: null };
    const room = Math.max(0, max - used.count);
    const next = used.oldest ? Math.ceil((Date.parse(used.oldest) + dc.REVIEW_WINDOW_MS) / 1000) : Math.ceil((nowMs + dc.REVIEW_WINDOW_MS) / 1000);
    for (const x of eligible.slice(room)) {
      await refused(x.item, "limit", t("{ref}: you started {max} reviews in the last 24 hours; the next is possible <t:{at}:R>.", { ref: refOf(x.item), max, at: next }));
    }
    const start = eligible.slice(0, room);
    const ran: ItemKey[] = [];
    if (start.length) {
      const result = await request(db, {
        actor: { login, githubId: null }, on: null, items: start.map((x) => x.item), text: "review", commands: [{ word: "review" }], via: "discord",
        replyTo: replyRef({ guildId: m.guild_id ?? where.guildId, channelId: m.channel_id, messageId: m.id }), replyAuthor: author,
        ...(start.length === 1 && start[0]!.head ? { head: start[0]!.head } : {}),
      }, { reviewOnly: true, readers: false });
      const shown = shownOf(result);
      const shownLines = await publicShown(db, shown);
      const many = items.length > 1;
      if (shown.items.length) {
        for (const [i, s] of shown.items.entries()) lines.push({ item: s, line: shown.items.length === 1 && many && !shownLines[i]!.includes(`#${s.number}`) ? t("{ref}: {line}", { ref: refOf(s), line: shownLines[i]! }) : shownLines[i]! });
      } else {
        lines.push(...shownLines.map((line) => ({ item: start[0]!.item, line })));
      }
      for (const s of shown.items) {
        const x = start.find((e) => e.item.repo === s.repo && e.item.number === s.number);
        if (s.outcome !== "run" || !x) continue;
        await db.write(async () => {
          await dc.addReviewStart(db, { author, repo: x.item.repo, number: x.item.number, head: x.head, at: now });
          await audit(db, login, "discord-review", refOf(x.item), { head: x.head });
        });
        ran.push(x.item);
      }
      for (const s of shown.items) if (s.outcome !== "run") await audit(db, login, "discord-review-refused", refOf(s), { why: "request" });
      if (!shown.items.length) for (const x of start) await audit(db, login, "discord-review-refused", refOf(x.item), { why: "request" });
    }
    // In the order the message named the items.
    const order = new Map(items.map((i, n) => [refOf(i), n]));
    lines.sort((a, b) => (order.get(refOf(a.item)) ?? 0) - (order.get(refOf(b.item)) ?? 0));
    await this.#answer(m, where, lines.map((x) => x.line).join("\n").slice(0, 1990) || t("Nothing ran."), ran, login, author);
    if (ran.length) this.#d.followed?.();
  }

  /** One short reply per sender within REFUSAL_GAP_MS, audited; later ones are dropped. */
  async #refuse(m: AtMessage & { author: { id: string } }, login: string | null, why: string, line: string): Promise<void> {
    const { db, keys, rest } = this.#d;
    if (!this.#refusals.allow(this.#now(), [{ key: keys.hash("author", m.author.id), n: 1, ms: REFUSAL_GAP_MS }])) return;
    await rest.createMessage(m.channel_id, { content: line, allowed_mentions: { parse: [] }, message_reference: { message_id: m.id, fail_if_not_exists: false } });
    await audit(db, login ?? "discord", "discord-review-refused", null, { why });
  }

  async #answer(m: AtMessage, where: { guildId: string; parentId: string | null }, content: string, ran: ItemKey[], login: string, author: string): Promise<void> {
    const { db, keys, rest } = this.#d;
    const guildId = m.guild_id ?? where.guildId;
    await answerAndFollow(db, keys, rest, {
      guildId, channelId: m.channel_id, messageId: m.id, content, ran, command: "review", login, author,
      at: new Date(this.#now()).toISOString(), threads: guildPerms.has(guildId, m.channel_id, THREAD_PERMS), parentId: where.parentId,
      threadFailed: (e) => this.#d.log(`discord: review channel ${m.channel_id}: starting a thread failed (${(e as Error).message}); answering with a reply`),
    });
  }
}
