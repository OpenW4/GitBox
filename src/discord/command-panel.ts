// The operators' control panel: one pinned bot message in each channel an operator flagged `command` (set with the Discord page,
// `set_discord_channel` or `autocraft-server discord command-channel on|off`), edited in place. It lists the repos that need
// attention (a merge break pulled, AutoCraft switched off, cars queued, open decisions) and the open decisions per maintainer.
// A select picks an attention repo and a button finds any tracked repo by name; either opens an ephemeral control view for that
// repo, with its break and its AutoCraft switch. The panel is staff-channel safe: counts, times, logins, reasons and repo names only,
// never question text or item titles. It is kept current from the live topics that change with it (repos, steps, limits, queue),
// and re-rendered in full every minute for what has no topic (open questions).
import { loadRepoSwitches, loadTrackedRepos, loadTrips, pulledBy, pullBreak, resumeStage, setRepoSwitches, parseRepoName } from "../data/control/index.ts";
import { loadCommandPanels, setCommandMessage } from "../data/discord/index.ts";
import { mergeBreakerKey } from "../item/merge-breaker.ts";
import type { TripRow } from "../data/control/types.ts";
import { activeBatchCounts } from "../data/merge/index.ts";
import { openDecisions, type DecisionLogin, type DecisionRepo } from "../data/item/index.ts";
import type { Db } from "../db/index.ts";
import type { Interactions, Call } from "./interactions.ts";
import type { DiscordKeys } from "./keys.ts";
import type { MessageBody } from "./rest.ts";
import { commandAccess, type Access } from "./command-access.ts";
import type { PermissionFn } from "../remote/permission.ts";
import { exclusive } from "../async-seq.ts";

/** What the panel does to Discord: the same calls as the issue panel, plus a delete for a channel the flag left. */
export type CommandRest = {
  createMessage(channelId: string, body: MessageBody): Promise<{ id: string }>;
  editMessage(channelId: string, messageId: string, body: MessageBody): Promise<void>;
  deleteMessage(channelId: string, messageId: string): Promise<void>;
  pinMessage(channelId: string, messageId: string): Promise<void>;
};

/** A tracked repo's state, as the panel shows it. */
export type RepoBoard = {
  repo: string;
  on: boolean;
  switchedBy: string | null;
  switchedAt: string | null;
  /** The merge break, while it is pulled (an expired one is not: the trip reader leaves it out). */
  pulled: { reason: string; by: string | null; at: string; until: string | null } | null;
  queue: number;
  decisions: DecisionRepo | null;
};

export type Board = { repos: RepoBoard[]; logins: DecisionLogin[]; decisionTotal: number };

/** Discord's limits: a select holds 25 options, a message 2000 characters, a button's custom id 100. */
const SELECT_MAX = 25, LOGINS_MAX = 10, CONTENT_MAX = 2000, CUSTOM_ID_MAX = 100, REASON_SHOWN = 80;

const ms = (iso: string): number => Date.parse(iso);
/** Discord's relative timestamp: "in 3 hours", "2 days ago". */
const ago = (iso: string): string => `<t:${Math.floor(ms(iso) / 1000)}:R>`;

/** The repos, their switches, merge breaks, queues and open decisions. 4 statements in one wave. */
export async function loadBoard(db: Db): Promise<Board> {
  const [tracked, switches, trips, queue, open] = await db.together(() => Promise.all([
    loadTrackedRepos(db), loadRepoSwitches(db, "all"), loadTrips(db, { active: true }), activeBatchCounts(db), openDecisions(db),
  ]));
  const repos = [...tracked.keys()].sort().map((repo): RepoBoard => {
    const sw = switches.get(repo);
    const trip: TripRow | undefined = trips.get(mergeBreakerKey(repo));
    return {
      repo,
      on: sw?.on ?? false,
      switchedBy: sw?.by ?? null,
      switchedAt: sw?.at ?? null,
      pulled: trip ? { reason: trip.reason, by: pulledBy(trip), at: trip.trippedAt, until: trip.expiresAt } : null,
      queue: queue.get(repo) ?? 0,
      decisions: open.repos.get(repo) ?? null,
    };
  });
  return { repos, logins: open.logins, decisionTotal: open.total };
}

/** How urgent a repo is for the panel: a pulled break, then a switched-off repo, then open decisions, then queued cars. */
const severity = (r: RepoBoard): number => (r.pulled ? 0 : !r.on ? 1 : r.decisions ? 2 : 3);
export const needsAttention = (r: RepoBoard): boolean => !!r.pulled || !r.on || !!r.decisions || r.queue > 0;

/** The attention repos, most urgent first; within a severity, the oldest open decision first. */
export function attentionOf(board: Board): RepoBoard[] {
  return board.repos.filter(needsAttention).sort((a, b) =>
    severity(a) - severity(b)
    || (a.decisions?.oldestAt ?? "￿").localeCompare(b.decisions?.oldestAt ?? "￿")
    || a.repo.localeCompare(b.repo));
}

/** A reason as one short line of text, with markdown characters escaped. */
const reasonText = (s: string): string => s.replace(/\s+/g, " ").trim().slice(0, REASON_SHOWN).replace(/[\\`*_~|<>[\]()@#]/g, (c) => `\\${c}`);

/** One repo's line for the panel: what needs attention, in short. */
function repoLine(r: RepoBoard): string {
  const parts: string[] = [];
  if (r.pulled) parts.push(`break pulled by ${r.pulled.by ?? "the pipeline"}${r.pulled.until ? `, until ${ago(r.pulled.until)}` : ", until released"}: "${reasonText(r.pulled.reason)}"`);
  if (!r.on) parts.push(`AutoCraft off${r.switchedBy ? ` by ${r.switchedBy}` : ""}${r.switchedAt ? ` ${ago(r.switchedAt)}` : ""}`);
  if (r.queue) parts.push(`${r.queue} queued`);
  if (r.decisions) parts.push(`${r.decisions.count} open decision${r.decisions.count === 1 ? "" : "s"}, oldest ${ago(r.decisions.oldestAt)}`);
  return `- \`${r.repo}\`: ${parts.join(" · ")}`;
}

/** The select's description for a repo: a short summary Discord shows under its name (100 characters at most). */
function summaryOf(r: RepoBoard): string {
  const parts = [r.pulled ? "break pulled" : null, !r.on ? "AutoCraft off" : null, r.queue ? `${r.queue} queued` : null, r.decisions ? `${r.decisions.count} decisions` : null];
  return parts.filter((p): p is string => p !== null).join(", ").slice(0, 100);
}

/** The panel's text and components, for a board. */
export function renderPanel(board: Board): MessageBody {
  const attention = attentionOf(board);
  const quiet = board.repos.length - attention.length;
  const lines: string[] = ["**AutoCraft control panel**"];
  lines.push(attention.length
    ? `**${attention.length} repo${attention.length === 1 ? "" : "s"} need${attention.length === 1 ? "s" : ""} attention**${quiet ? `, ${quiet} other${quiet === 1 ? "" : "s"} have nothing to report` : ""}`
    : `Nothing needs attention: ${board.repos.length} tracked repo${board.repos.length === 1 ? "" : "s"} with nothing to report.`);
  const logins = [...board.logins].sort((a, b) => a.oldestAt.localeCompare(b.oldestAt) || a.login.localeCompare(b.login));
  const decisionsHeader = logins.length || board.decisionTotal
    ? `\n**Open decisions**: ${board.decisionTotal} across ${logins.length} maintainer${logins.length === 1 ? "" : "s"}` : "";
  const repoOverflow = (n: number) => n ? `\n+${n} more: pick a repo from the menu, or find it by name.` : "";
  const loginOverflow = (n: number) => n ? `\n+${n} more maintainer${n === 1 ? "" : "s"}.` : "";
  let text = lines.join("\n");
  let kept = 0;
  for (const r of attention) {
    const row = `\n${repoLine(r)}`;
    const footers = repoOverflow(attention.length - kept - 1) + decisionsHeader + loginOverflow(logins.length);
    if (text.length + row.length + footers.length > CONTENT_MAX) break;
    text += row;
    kept++;
  }
  text += repoOverflow(attention.length - kept) + decisionsHeader;
  let shownLogins = 0;
  for (const g of logins) {
    const row = `\n- ${g.login}: ${g.count}, oldest ${ago(g.oldestAt)}, ${g.kinds.join(", ")}; ${g.repos.map((r) => `\`${r}\``).join(", ")}`;
    if (shownLogins >= LOGINS_MAX || text.length + row.length + loginOverflow(logins.length - shownLogins - 1).length > CONTENT_MAX) break;
    text += row;
    shownLogins++;
  }
  text += loginOverflow(logins.length - shownLogins);
  const options = attention.filter((r) => r.repo.length <= 100).slice(0, SELECT_MAX).map((r) => ({ label: r.repo, value: r.repo, description: summaryOf(r) || undefined }));
  const components: unknown[] = [];
  if (options.length) components.push({ type: 1, components: [{ type: 3, custom_id: "cpanel:pick", placeholder: "Choose a repo", min_values: 1, max_values: 1, options }] });
  components.push({ type: 1, components: [button("Find a repo", "cpanel:find", 2)] });
  return { content: text, allowed_mentions: { parse: [] }, components };
}

const button = (label: string, custom_id: string, style: 1 | 2 | 3 | 4) => ({ type: 2, style, label, custom_id });

/** The ephemeral control view for one repo: its state and its buttons. `notice`: what the last action did, or why it did not. */
export function renderRepoView(board: Board, repo: string, notice?: string): MessageBody {
  const r = board.repos.find((x) => x.repo === repo);
  if (!r) return { content: `${repo} is not a tracked repo.`, allowed_mentions: { parse: [] }, components: [] };
  const lines = [`**\`${r.repo}\`**`];
  lines.push(r.on
    ? `AutoCraft: on${r.switchedBy ? `, switched on by ${r.switchedBy}` : ""}${r.switchedAt ? `, ${ago(r.switchedAt)}` : ""}`
    : `AutoCraft: off${r.switchedBy ? `, switched off by ${r.switchedBy}` : ""}${r.switchedAt ? `, ${ago(r.switchedAt)}` : ""}`);
  lines.push(r.pulled
    ? `Merge break: pulled by ${r.pulled.by ?? "the pipeline"}, ${ago(r.pulled.at)}, ${r.pulled.until ? `until ${ago(r.pulled.until)}` : "until released"}. Reason: "${reasonText(r.pulled.reason)}"`
    : "Merge break: not pulled");
  lines.push(`Queue: ${r.queue} car${r.queue === 1 ? "" : "s"} being worked on`);
  lines.push(r.decisions
    ? `Open decisions: ${r.decisions.count}, oldest ${ago(r.decisions.oldestAt)}, ${r.decisions.kinds.join(", ")}`
    : "Open decisions: none");
  if (notice) lines.push("", notice);
  const buttons: unknown[] = [];
  const pull = `cpanel:pull:${repo}`, release = `cpanel:release:${repo}`;
  const toggle = `cpanel:switch:${repo}:${r.on ? "off" : "on"}`, refresh = `cpanel:view:${repo}`;
  if ([pull, release, toggle, refresh].every((id) => id.length <= CUSTOM_ID_MAX)) {
    buttons.push(
      ...(r.pulled ? [button("Release break", release, 3), button("Replace break", pull, 4)] : [button("Pull break", pull, 4)]),
      button(r.on ? "Turn AutoCraft off" : "Turn AutoCraft on", toggle, r.on ? 4 : 3),
      button("Refresh", refresh, 2),
    );
  } else lines.push("This repo's name is too long for the buttons here; use the dashboard.");
  return { content: lines.join("\n"), allowed_mentions: { parse: [] }, components: buttons.length ? [{ type: 1, components: buttons }] : [] };
}

// The watcher and interaction handlers share one Discord client/database in this process. Serialize the read/create/write pass
// so a second refresh sees the ID recorded by the first. Remember successful pins only; an unsuccessful pin is retried.
type PanelSync = { tail: Promise<void>; pinned: Map<string, string> };
const panelSync = new WeakMap<Db, PanelSync>();

/** Posts or edits the panel in each flagged channel, and removes it from a channel the flag left. Returns the channels it reached. */
export function ensureCommandPanels(db: Db, rest: CommandRest, log: (l: string) => void): Promise<number> {
  let sync = panelSync.get(db);
  if (!sync) {
    sync = { tail: Promise.resolve(), pinned: new Map() };
    panelSync.set(db, sync);
  }
  const { pinned } = sync;
  const pass = sync.tail.then(() => refreshCommandPanels(db, rest, log, pinned));
  sync.tail = pass.then(() => {}, () => {});
  return pass;
}

async function refreshCommandPanels(db: Db, rest: CommandRest, log: (l: string) => void, pinned: Map<string, string>): Promise<number> {
  const panels = await loadCommandPanels(db);
  if (!panels.length) return 0;
  const body = renderPanel(await loadBoard(db));
  let reached = 0;
  for (const p of panels) {
    if (!p.command) {
      if (p.commandMessage) {
        try {
          await rest.deleteMessage(p.channelId, p.commandMessage);
          await setCommandMessage(db, p.channelId, null);
          pinned.delete(p.channelId);
        } catch (e) {
          log(`discord: removing the control panel from ${p.channelId} failed: ${(e as Error).message}`);
        }
      }
      continue;
    }
    try {
      let id = p.commandMessage;
      if (id) {
        try {
          await rest.editMessage(p.channelId, id, body);
        } catch (e) {
          if ((e as { status?: number }).status !== 404) throw e;
          id = null;
        }
      }
      if (!id) {
        id = (await rest.createMessage(p.channelId, body)).id;
        await setCommandMessage(db, p.channelId, id);
      }
      if (pinned.get(p.channelId) !== id) {
        try {
          await rest.pinMessage(p.channelId, id);
          pinned.set(p.channelId, id);
        } catch (e) {
          log(`discord: pinning the control panel in ${p.channelId} failed: ${(e as Error).message}`);
        }
      }
      reached++;
    } catch (e) {
      log(`discord: the control panel in ${p.channelId} failed: ${(e as Error).message}`);
    }
  }
  return reached;
}

/** The live topics the panel is drawn from: the repos and their switches, the breaks (steps, limits) and the queue. */
const WATCH_TOPICS = ["repos", "steps", "limits", "queue"];
const POLL_MS = 15_000, FULL_MS = 60_000;

/** Keeps every control panel current: a full re-render when a watched topic moved, and at least once a minute. */
export function watchCommandPanels(db: Db, rest: CommandRest, log: (l: string) => void, signal: AbortSignal): void {
  let seen = "", fullAt = 0;
  const tick = exclusive(async () => {
    try {
      const sig = JSON.stringify(await db.seqs(WATCH_TOPICS));
      const now = Date.now();
      if (sig === seen && now < fullAt) return;
      seen = sig;
      fullAt = now + FULL_MS;
      await ensureCommandPanels(db, rest, log);
    } catch (e) {
      log(`discord: control panel check failed: ${(e as Error).message}`);
    }
  });
  void tick.skip();
  const timer = setInterval(() => void tick.skip(), POLL_MS);
  timer.unref();
  signal.addEventListener("abort", () => clearInterval(timer), { once: true });
}

/** How long a pulled break lasts, by the choice in its modal; null: until released. */
export const DURATIONS: Record<string, { label: string; ms: number | null }> = {
  "1h": { label: "1 hour", ms: 3_600_000 },
  "4h": { label: "4 hours", ms: 4 * 3_600_000 },
  "24h": { label: "24 hours", ms: 24 * 3_600_000 },
  until: { label: "Until released", ms: null },
};

const REASON_MAX = 200;

export type PanelDeps = { db: Db; keys: DiscordKeys; rest: CommandRest; log: (l: string) => void; permission?: PermissionFn };

/** Shows the view of a tracked repo to a code-linked operator or maintainer after acknowledging the interaction. */
async function openView(call: Call, d: PanelDeps, repo: string): Promise<void> {
  const who = await commandAccess(d.db, d.keys, call.userId, null, d.permission);
  if (!who.ok) return void await call.edit({ content: who.why });
  const tracked = parseRepoName(repo) !== null && (await loadTrackedRepos(d.db, [repo])).has(repo);
  if (!tracked) return void await call.edit({ content: `${repo} is not a tracked repo.` });
  await call.edit(renderRepoView(await loadBoard(d.db), repo));
}

/** Runs an action on a repo for the sender, with the full permission check after acknowledging the interaction. */
async function acting(call: Call, d: PanelDeps, repo: string): Promise<Access> {
  const a = await commandAccess(d.db, d.keys, call.userId, repo, d.permission);
  if (!a.ok) await call.edit({ content: a.why });
  return a;
}

/** The control panel's components: the pinned panel's select and find button, the view's buttons, and the modals. */
export function installCommandPanel(ix: Interactions, d: PanelDeps): void {
  ix.component("cpanel", async (call) => {
    const parts = (call.interaction.data?.custom_id ?? "").split(":");
    const action = parts[1] ?? "";
    const rest = parts.slice(2).join(":");
    switch (action) {
      case "pick": {
        const repo = call.values()[0];
        await call.defer();
        if (repo) await openView(call, d, repo);
        else await call.edit({ content: "Choose a repo." });
        return;
      }
      case "find":
        return void await call.showModal({
          custom_id: "cpanel:findform", title: "Find a repo",
          components: [{ type: 18, label: "Repo name", component: { type: 4, custom_id: "repo", style: 1, min_length: 1, max_length: 100, required: true } }],
        });
      case "findform": {
        const repo = (call.fields().repo ?? "").trim();
        if (!parseRepoName(repo)) return void await call.reply({ content: "Type a repo name: the letters, digits, dots, dashes and underscores of a tracked repo." });
        await call.defer();
        return await openView(call, d, repo);
      }
      case "view":
        await call.ack();
        return await openView(call, d, rest);
      case "pull": {
        // Opening a modal must be the first response. Do not wait on GitHub until it is submitted.
        const who = await commandAccess(d.db, d.keys, call.userId, null);
        if (!who.ok) return void await call.reply({ content: who.why });
        return void await call.showModal({
          custom_id: `cpanel:pullform:${rest}`, title: "Pull or replace the merge break",
          components: [
            { type: 18, label: "Reason", description: "Shown in the panel and the audit log.", component: { type: 4, custom_id: "reason", style: 2, min_length: 1, max_length: REASON_MAX, required: true } },
            { type: 18, label: "How long", component: { type: 3, custom_id: "duration", required: true, options: Object.entries(DURATIONS).map(([value, o]) => ({ label: o.label, value, default: value === "until" })) } },
          ],
        });
      }
      case "pullform": {
        const f = call.fields();
        const reason = (f.reason ?? "").trim();
        const choice = DURATIONS[f.duration ?? ""];
        if (!reason || reason.length > REASON_MAX) return void await call.reply({ content: `Give a reason of 1 to ${REASON_MAX} characters.` });
        if (!choice) return void await call.reply({ content: "Choose how long the break lasts." });
        await call.defer();
        const a = await acting(call, d, rest);
        if (!a.ok) return;
        const expiresAt = choice.ms === null ? null : new Date(Date.now() + choice.ms).toISOString();
        const { replaced } = await pullBreak(d.db, mergeBreakerKey(rest), { reason, by: a.login, expiresAt, via: "discord" });
        await call.edit(renderRepoView(await loadBoard(d.db), rest, `Break pulled ${choice.ms === null ? "until released" : `for ${choice.label}`}${replaced ? " (it replaces the break already pulled)" : ""}.`));
        void ensureCommandPanels(d.db, d.rest, d.log).catch((e: Error) => d.log(`discord: control panel refresh failed: ${e.message}`));
        return;
      }
      case "release": {
        await call.ack();
        const a = await acting(call, d, rest);
        if (!a.ok) return;
        let notice: string;
        try {
          await resumeStage(d.db, mergeBreakerKey(rest), a.login);
          notice = "Break released.";
        } catch (e) {
          notice = (e as Error).message;
        }
        await call.edit(renderRepoView(await loadBoard(d.db), rest, notice));
        void ensureCommandPanels(d.db, d.rest, d.log).catch((e: Error) => d.log(`discord: control panel refresh failed: ${e.message}`));
        return;
      }
      case "switch": {
        const m = /^(.+):(on|off)$/.exec(rest);
        if (!m) return;
        const repo = m[1]!, on = m[2] === "on";
        await call.ack();
        const a = await acting(call, d, repo);
        if (!a.ok) return;
        let notice: string;
        try {
          const { changed } = await setRepoSwitches(d.db, [{ repo, on }], a.login);
          notice = changed.length ? `AutoCraft is ${on ? "on" : "off"} for ${repo}.` : `AutoCraft was already ${on ? "on" : "off"} for ${repo}.`;
        } catch (e) {
          notice = (e as Error).message;
        }
        await call.edit(renderRepoView(await loadBoard(d.db), repo, notice));
        void ensureCommandPanels(d.db, d.rest, d.log).catch((e: Error) => d.log(`discord: control panel refresh failed: ${e.message}`));
        return;
      }
      default:
        return;
    }
  }, { immediate: true });
}
