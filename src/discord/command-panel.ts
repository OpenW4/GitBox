// The operators' control panel: one pinned bot message in each channel an operator flagged `command` (set with the Discord page,
// `set_discord_channel` or `autocraft-server discord command-channel on|off`), edited in place. It lists the repos that need
// attention (the merge train off, AutoCraft or its automatic reviews switched off, main branch red, cars in the merge queue, open
// decisions), the 24 hour counts (merged PRs, cars in the merge queue, red main) and the open decisions per maintainer. A select picks
// an attention repo and a button finds any tracked repo by name; either opens an ephemeral control view for that repo, with its
// switches: AutoCraft Enabled, Automatic reviews, Automatic fixes, Automatic merges and Merge train. A repo with open decisions has an Open decisions
// button: its list, where a decision is picked and moved to a person through reassignDecision (src/item/reassign.ts), the dashboard's rule.
// The panel is staff-channel safe: counts, times, logins, reasons and repo names only,
// never question text or item titles. It is kept current from the live topics that change with it (repos, steps, limits, queue),
// and re-rendered in full every minute for what has no topic (open questions).
import { loadRepoSwitches, loadTrackedRepos, mergeBreakerKey, loadTrips, pulledBy, setRepoSwitch, TRAIN_OFF_REASON } from "../data/control/index.ts";
import { isRepoKey, keyOfWritten, shownRepo } from "../owners.ts";
import { TRAIN_NAME } from "../core/scope.ts";
import { loadCommandPanels, setCommandMessage } from "../data/discord/index.ts";
import type { TripRow } from "../data/control/types.ts";
import { activeBatchCounts, countMergedSince } from "../data/merge/index.ts";
import { loadMainCi } from "../data/mirror/index.ts";
import { mainNowOf } from "../item/red-main.ts";
import { loadLiveAccess } from "../data/access/index.ts";
import { loadQuestion, openDecisions, openDecisionsOf, type DecisionLogin, type DecisionRepo, type OpenDecision } from "../data/item/index.ts";
import type { Db } from "../db/index.ts";
import { reassignCandidates, reassignDecision } from "../item/reassign.ts";
import type { Interactions, Call } from "./interactions.ts";
import type { DiscordKeys } from "./keys.ts";
import type { MessageBody } from "./rest.ts";
import { commandAccess, NO_ROLE, type Access } from "./command-access.ts";
import { fitText, repoId, repoOfId } from "./repo-ids.ts";
import { writeAccess, type PermissionFn } from "../remote/permission.ts";
import { exclusive } from "../async-seq.ts";
import { t } from "../i18n/index.ts";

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
  /** The AutoCraft Enabled switch: off, AutoCraft starts and writes nothing in the repo. */
  enabled: boolean;
  enabledBy: string | null;
  enabledAt: string | null;
  /** The Review switch: off, AutoCraft does nothing on its own in the repo. */
  on: boolean;
  /** The Fix and Merge switches (src/core/scope.ts SwitchName), off while Review is off. */
  fix: boolean;
  merge: boolean;
  switchedBy: string | null;
  switchedAt: string | null;
  /** The Merge train while it is off (its merge break; an expired one is not: the trip reader leaves it out). `reason`: AutoCraft's own, or none for a flip of the switch. */
  pulled: { reason: string | null; by: string | null; at: string; until: string | null } | null;
  /** The cars of the merge queue still being worked on (merge batches): the queue's depth. */
  queue: number;
  /** The pull requests the mirror shows merged in the last 24 hours. */
  merged: number;
  /** The default branch's stored head is red now (src/item/red-main.ts mainNowOf). */
  redMain: boolean;
  decisions: DecisionRepo | null;
};

export type Board = { repos: RepoBoard[]; logins: DecisionLogin[]; decisionTotal: number };

/** Discord's limits: a select holds 25 options, an option's label 100 characters, a message 2000. */
const SELECT_MAX = 25, LABEL_MAX = 100, LOGINS_MAX = 10, CONTENT_MAX = 2000, REASON_SHOWN = 80;

const DAY_MS = 24 * 60 * 60 * 1000;
const ms = (iso: string): number => Date.parse(iso);
/** Discord's relative timestamp: "in 3 hours", "2 days ago". */
const ago = (iso: string): string => `<t:${Math.floor(ms(iso) / 1000)}:R>`;

/** The repos, their switches, merge breaks, queues and open decisions. 4 statements in one wave. */
export async function loadBoard(db: Db, now = Date.now()): Promise<Board> {
  const since = new Date(now - DAY_MS).toISOString();
  const [tracked, switches, trips, queue, open, merged, heads] = await db.together(() => Promise.all([
    loadTrackedRepos(db), loadRepoSwitches(db, "all"), loadTrips(db, { active: true }), activeBatchCounts(db), openDecisions(db),
    countMergedSince(db, since), loadMainCi(db),
  ]));
  const repos = [...tracked.keys()].sort().map((repo): RepoBoard => {
    const sw = switches.get(repo);
    const trip: TripRow | undefined = trips.get(mergeBreakerKey(repo));
    return {
      repo,
      enabled: sw?.switches.enabled.on ?? false,
      enabledBy: sw?.switches.enabled.by ?? null,
      enabledAt: sw?.switches.enabled.at ?? null,
      on: sw?.on ?? false,
      fix: sw?.switches.fix.on ?? false,
      merge: sw?.switches.merge.on ?? false,
      switchedBy: sw?.by ?? null,
      switchedAt: sw?.at ?? null,
      pulled: trip ? { reason: trip.reason === TRAIN_OFF_REASON ? null : trip.reason, by: pulledBy(trip), at: trip.trippedAt, until: trip.expiresAt } : null,
      queue: queue.get(repo) ?? 0,
      merged: merged.get(repo) ?? 0,
      redMain: mainNowOf(heads.get(repo) ?? [], now)?.red === true,
      decisions: open.repos.get(repo) ?? null,
    };
  });
  return { repos, logins: open.logins, decisionTotal: open.total };
}

/** The queue's depth in words: "1 car in merge queue", "3 cars in merge queue". */
const queuedOf = (n: number): string => (n === 1 ? t("{n} car in merge queue", { n }) : t("{n} cars in merge queue", { n }));
/** The count of repos whose main branch is red, in words. */
const redOf = (n: number): string => (n === 1 ? t("main branch red in {n} repo", { n }) : t("main branch red in {n} repos", { n }));

/** How urgent a repo is for the panel: AutoCraft off, then any other switch off that stops work, then open decisions, then queued cars. */
const severity = (r: RepoBoard): number => (!r.enabled ? 0 : r.pulled || !r.on ? 1 : r.redMain || r.decisions ? 2 : 3);
export const needsAttention = (r: RepoBoard): boolean => !!r.pulled || !r.enabled || !r.on || r.redMain || !!r.decisions || r.queue > 0;

/** The attention repos, most urgent first; within a severity, the oldest open decision first. */
export function attentionOf(board: Board): RepoBoard[] {
  return board.repos.filter(needsAttention).sort((a, b) =>
    severity(a) - severity(b)
    || (a.decisions?.oldestAt ?? "￿").localeCompare(b.decisions?.oldestAt ?? "￿")
    || a.repo.localeCompare(b.repo));
}

/** A reason as one short line of text, with markdown characters escaped. */
const reasonText = (s: string): string => s.replace(/\s+/g, " ").trim().slice(0, REASON_SHOWN).replace(/[\\`*_~|<>[\]()@#]/g, (c) => `\\${c}`);

/** The Merge train off, as the panel says it: "Merge train off by mira 2 hours ago", with AutoCraft's own reason and an end when it has them. */
const trainLine = (p: NonNullable<RepoBoard["pulled"]>): string =>
  `${TRAIN_NAME} off by ${p.by ?? "AutoCraft"} ${ago(p.at)}${p.until ? `, until ${ago(p.until)}` : ""}${p.reason ? `: "${reasonText(p.reason)}"` : ""}`;

/** One repo's line for the panel: what needs attention, in short. */
function repoLine(r: RepoBoard): string {
  const parts: string[] = [];
  if (!r.enabled) parts.push(`AutoCraft off${r.enabledBy ? ` by ${r.enabledBy}` : ""}${r.enabledAt ? ` ${ago(r.enabledAt)}` : ""}`);
  if (r.pulled) parts.push(trainLine(r.pulled));
  else if (!r.on) parts.push(`${t("automatic reviews off")}${r.switchedBy ? ` by ${r.switchedBy}` : ""}${r.switchedAt ? ` ${ago(r.switchedAt)}` : ""}`);
  if (r.redMain) parts.push(t("main branch red"));
  if (r.queue) parts.push(queuedOf(r.queue));
  if (r.decisions) parts.push(`${r.decisions.count} open decision${r.decisions.count === 1 ? "" : "s"}, oldest ${ago(r.decisions.oldestAt)}`);
  return `- \`${shownRepo(r.repo)}\`: ${parts.join(" · ")}`;
}

/** The select's description for a repo: a short summary Discord shows under its name (100 characters at most). */
function summaryOf(r: RepoBoard): string {
  const parts = [!r.enabled ? "AutoCraft off" : null, r.pulled ? `${TRAIN_NAME.toLowerCase()} off` : null, r.enabled && !r.on ? t("automatic reviews off") : null, r.redMain ? t("main branch red") : null, r.queue ? queuedOf(r.queue) : null, r.decisions ? `${r.decisions.count} decisions` : null];
  return parts.filter((p): p is string => p !== null).join(", ").slice(0, 100);
}

/** The panel's text and components, for a board. */
export function renderPanel(board: Board): MessageBody {
  const attention = attentionOf(board);
  const quiet = board.repos.length - attention.length;
  const lines: string[] = ["**AutoCraft control panel**"];
  // The totals over every tracked repo; each repo's own numbers are in its control view.
  const merged = board.repos.reduce((n, r) => n + r.merged, 0), cars = board.repos.reduce((n, r) => n + r.queue, 0), red = board.repos.filter((r) => r.redMain).length;
  lines.push(t("Last 24 hours: {merged} merged · {queued} · {red}", { merged, queued: queuedOf(cars), red: redOf(red) }));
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
    const row = `\n- ${g.login}: ${g.count}, oldest ${ago(g.oldestAt)}, ${g.kinds.join(", ")}; ${g.repos.map((r) => `\`${shownRepo(r)}\``).join(", ")}`;
    if (shownLogins >= LOGINS_MAX || text.length + row.length + loginOverflow(logins.length - shownLogins - 1).length > CONTENT_MAX) break;
    text += row;
    shownLogins++;
  }
  text += loginOverflow(logins.length - shownLogins);
  const options = attention.slice(0, SELECT_MAX).map((r) => ({ label: fitText(shownRepo(r.repo), LABEL_MAX), value: repoId(r.repo), description: summaryOf(r) || undefined }));
  const components: unknown[] = [];
  if (options.length) components.push({ type: 1, components: [{ type: 3, custom_id: "cpanel:pick", placeholder: "Choose a repo", min_values: 1, max_values: 1, options }] });
  components.push({ type: 1, components: [button("Find a repo", "cpanel:find", 2)] });
  return { content: text, allowed_mentions: { parse: [] }, components };
}

const button = (label: string, custom_id: string, style: 1 | 2 | 3 | 4) => ({ type: 2, style, label, custom_id });

/** The ephemeral control view for one repo: its state and its buttons. `notice`: what the last action did, or why it did not. */
export function renderRepoView(board: Board, repo: string, notice?: string): MessageBody {
  const r = board.repos.find((x) => x.repo === repo);
  if (!r) return { content: `${shownRepo(repo)} is not a tracked repo.`, allowed_mentions: { parse: [] }, components: [] };
  const lines = [`**\`${shownRepo(r.repo)}\`**`];
  const flipped = (on: boolean, by: string | null, at: string | null) => `${on ? "on" : "off"}${by ? `, switched ${on ? "on" : "off"} by ${by}` : ""}${at ? `, ${ago(at)}` : ""}`;
  lines.push(`AutoCraft: ${flipped(r.enabled, r.enabledBy, r.enabledAt)}`);
  lines.push(t("*Off: AutoCraft starts and writes nothing in this repo, and requests from people do not run either.*"));
  lines.push(`${t("Automatic reviews")}: ${flipped(r.on, r.switchedBy, r.switchedAt)}`);
  lines.push(t("*AutoCraft chooses the items it reviews and triages new issues itself only while this is on. Reviews people ask for still run.*"));
  if (r.on) {
    lines.push(`${t("Automatic fixes")}: ${r.fix ? "on" : "off"} · ${t("Automatic merges")}: ${r.merge ? "on" : "off"}`);
    lines.push(t("*Automatic fixes and merges are AutoCraft's own pushes and merges on the work it chooses itself. Ones people ask for still run.*"));
  }
  lines.push(r.pulled ? trainLine(r.pulled) : `${TRAIN_NAME}: on`);
  lines.push(t("*{train} is the repo's whole merge queue. Off: no merge lands in this repo, whoever asks, app manager included.*", { train: TRAIN_NAME }));
  lines.push(r.queue === 1 ? t("Merge queue: {n} car being worked on", { n: r.queue }) : t("Merge queue: {n} cars being worked on", { n: r.queue }));
  lines.push(t("Merged in the last 24 hours: {n}", { n: r.merged }));
  lines.push(r.redMain ? t("Main branch: red") : t("Main branch: not red"));
  lines.push(r.decisions
    ? `Open decisions: ${r.decisions.count}, oldest ${ago(r.decisions.oldestAt)}, ${r.decisions.kinds.join(", ")}`
    : "Open decisions: none");
  if (notice) lines.push("", notice);
  // The custom ids carry repoId, which fits Discord's 100 characters whatever the repo's name.
  const id = repoId(repo);
  const toggle = `cpanel:switch:${id}:${r.enabled ? "off" : "on"}`, refresh = `cpanel:view:${id}`;
  // The decisions button only where the repo has one: its list, and reassigning a decision from it.
  const decisions = r.decisions ? [button(t("Open decisions"), `cpanel:decisions:${id}`, 1)] : [];
  const buttons = [button(r.enabled ? "Turn AutoCraft off" : "Turn AutoCraft on", toggle, r.enabled ? 4 : 3), ...decisions, button("Refresh", refresh, 2)];
  // The other switches on a row of their own, Fix and Merge while Review is on.
  const flip = (name: string, on: boolean) => `cpanel:switch:${id}:${name}:${on ? "off" : "on"}`;
  const turn = (label: string, name: string, on: boolean) => button(on ? t("Turn {what} off", { what: label }) : t("Turn {what} on", { what: label }), flip(name, on), on ? 4 : 3);
  const train = !r.pulled;
  const gates = [turn(t("automatic reviews"), "review", r.on), ...(r.on ? [turn(t("automatic fixes"), "fix", r.fix), turn(t("automatic merges"), "merge", r.merge)] : []), turn(t("merge train"), "train", train)];
  const rows = [buttons, gates].filter((b) => b.length).map((components) => ({ type: 1, components }));
  return { content: lines.join("\n"), allowed_mentions: { parse: [] }, components: rows };
}

/** A select holds 25 options, so a longer list of decisions or people is shown a page at a time. */
const PAGE = SELECT_MAX;
const pageCount = (n: number): number => Math.max(1, Math.ceil(n / PAGE));
const pageOf = (page: number, n: number): number => Math.min(Math.max(0, Math.floor(page) || 0), pageCount(n) - 1);

/** Previous and next buttons for a paged list (none on a single page); `to(p)` is the custom id that shows page p. */
const pager = (page: number, pages: number, to: (p: number) => string): unknown[] => [
  ...(page > 0 ? [button(t("Previous"), to(page - 1), 2)] : []),
  ...(page < pages - 1 ? [button(t("Next"), to(page + 1), 2)] : []),
];

/** The open decisions of a repo, for the ephemeral decisions view: a select to pick one, paged. Only counts, times, numbers and logins. */
export function renderDecisions(repo: string, list: OpenDecision[], page: number, notice?: string): MessageBody {
  const id = repoId(repo);
  const p = pageOf(page, list.length), pages = pageCount(list.length);
  const lines = [`**\`${shownRepo(repo)}\`**`];
  if (!list.length) lines.push(t("No open decisions."));
  else {
    lines.push(t("Open decisions: {count}, oldest {age}. Pick one to reassign it.", { count: list.length, age: ago(list[0]!.askedAt) }));
    if (pages > 1) lines.push(t("Page {page} of {pages}.", { page: p + 1, pages }));
  }
  if (notice) lines.push("", notice);
  const shown = list.slice(p * PAGE, p * PAGE + PAGE);
  const rows: unknown[] = [];
  if (shown.length) {
    const options = shown.map((d) => ({
      label: fitText(t("#{n} {kind}", { n: d.number, kind: d.kind }), LABEL_MAX),
      value: String(d.id),
      description: fitText(t("with {logins}, asked {date}", { logins: d.inbox.join(", ") || t("no one"), date: d.askedAt.slice(0, 10) }), LABEL_MAX),
    }));
    rows.push({ type: 1, components: [{ type: 3, custom_id: `cpanel:decide:${id}`, placeholder: t("Choose a decision"), min_values: 1, max_values: 1, options }] });
  }
  rows.push({ type: 1, components: [...pager(p, pages, (x) => `cpanel:decisions:${id}:${x}`), button(t("Back"), `cpanel:view:${id}`, 2)] });
  return { content: lines.join("\n"), allowed_mentions: { parse: [] }, components: rows };
}

/** The ephemeral reassign view of one open decision: the people it may move to, a page at a time, and a select to pick one. */
export function renderReassign(repo: string, q: { id: number; item: { number: number }; kind: string; inbox: string[] }, candidates: string[], page: number, notice?: string): MessageBody {
  const id = repoId(repo);
  const p = pageOf(page, candidates.length), pages = pageCount(candidates.length);
  const ref = `${shownRepo(repo)}#${q.item.number}`;
  const lines = [t("Move the decision on {ref} ({kind}), now with {logins}, to:", { ref, kind: q.kind, logins: q.inbox.join(", ") || t("no one") })];
  if (!candidates.length) lines.push(t("No one else may take it: a person needs write access to the repository and a role above viewer."));
  else if (pages > 1) lines.push(t("Page {page} of {pages}.", { page: p + 1, pages }));
  if (notice) lines.push("", notice);
  const shown = candidates.slice(p * PAGE, p * PAGE + PAGE);
  const rows: unknown[] = [];
  if (shown.length) {
    const options = shown.map((login) => ({ label: fitText(login, LABEL_MAX), value: login }));
    rows.push({ type: 1, components: [{ type: 3, custom_id: `cpanel:move:${id}:${q.id}`, placeholder: t("Choose a person"), min_values: 1, max_values: 1, options }] });
  }
  rows.push({ type: 1, components: [...pager(p, pages, (x) => `cpanel:to:${id}:${q.id}:${x}`), button(t("Back"), `cpanel:decisions:${id}`, 2)] });
  return { content: lines.join("\n"), allowed_mentions: { parse: [] }, components: rows };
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

/** A repo as a person types it: `owner/name`, or a bare name of the home owner's (keyOfWritten). */
const WRITTEN_REPO = /^(?:[A-Za-z0-9-]{1,39}\/)?[A-Za-z0-9._-]{1,100}$/;

export type PanelDeps = { db: Db; keys: DiscordKeys; rest: CommandRest; log: (l: string) => void; permission?: PermissionFn };

/**
 * Shows the view of a tracked repo to a code-linked operator or maintainer after acknowledging the interaction. `written`: the
 * repo as the person typed it, for the answer when it names no tracked repo.
 */
async function openView(call: Call, d: PanelDeps, repo: string, written = shownRepo(repo)): Promise<void> {
  const who = await commandAccess(d.db, d.keys, call.userId, null, d.permission);
  if (!who.ok) return void await call.edit({ content: who.why });
  const tracked = isRepoKey(repo) && (await loadTrackedRepos(d.db, [repo])).has(repo);
  if (!tracked) return void await call.edit({ content: `${written} is not a tracked repo.` });
  await call.edit(renderRepoView(await loadBoard(d.db), repo));
}

/** The tracked repo a component's repoId names; null when it names none now. */
async function repoOf(d: PanelDeps, id: string): Promise<string | null> {
  return id.startsWith("~") ? repoOfId(id, (await loadTrackedRepos(d.db)).keys()) : id;
}

/** The answer to a component whose repo is no longer tracked. */
const GONE = "That repo is no longer tracked.";

/** Runs an action on a repo for the sender, with the full permission check after acknowledging the interaction. */
async function acting(call: Call, d: PanelDeps, repo: string): Promise<Access> {
  const a = await commandAccess(d.db, d.keys, call.userId, repo, d.permission);
  if (!a.ok) await call.edit({ content: a.why });
  return a;
}

/** The open decisions of a tracked repo, for the code-linked operator or maintainer with live write access on it (the rule of every later step). */
async function openDecisionsView(call: Call, d: PanelDeps, repo: string, page: number): Promise<void> {
  const tracked = isRepoKey(repo) && (await loadTrackedRepos(d.db, [repo])).has(repo);
  if (!tracked) {
    // Link and role first, so an unlinked or role-less sender gets that refusal rather than learning the repo's state.
    const who = await commandAccess(d.db, d.keys, call.userId, null, d.permission);
    return void await call.edit({ content: who.ok ? GONE : who.why });
  }
  if (!(await acting(call, d, repo)).ok) return;
  await call.edit(renderDecisions(repo, await openDecisionsOf(d.db, repo), page));
}

/** The people an open decision of `repo` may move to, and the view that picks one. A decision no longer open goes back to its list. */
async function showReassign(call: Call, d: PanelDeps, repo: string, qid: number, page: number, notice?: string): Promise<void> {
  const q = Number.isInteger(qid) ? await loadQuestion(d.db, qid) : null;
  if (!q || q.item.repo !== repo || q.state !== "open") {
    return void await call.edit(renderDecisions(repo, await openDecisionsOf(d.db, repo), 0, t("That decision is no longer open.")));
  }
  // The one it is with already is not offered: a move to them alone is refused as the same.
  const sole = q.inbox.length === 1 ? q.inbox[0]!.toLowerCase() : null;
  const people = (await reassignCandidates(d.db, repo)).filter((l) => l.toLowerCase() !== sole);
  await call.edit(renderReassign(repo, q, people, page, notice));
}

/**
 * Moves an open decision of `repo` to `to`, for `login`, a code-linked operator or maintainer whose write access the caller checked.
 * The same reassignDecision as the dashboard and the MCP tool: its rule, refusals and audit. The decisions view shows the outcome.
 */
async function moveDecision(call: Call, d: PanelDeps, repo: string, qid: number, login: string, to: string): Promise<void> {
  const q = Number.isInteger(qid) ? await loadQuestion(d.db, qid) : null;
  if (!q || q.item.repo !== repo) return void await call.edit(renderDecisions(repo, await openDecisionsOf(d.db, repo), 0, t("That decision is no longer open.")));
  if (!to.trim()) return void await showReassign(call, d, repo, q.id, 0, t("Choose a person to move it to."));
  const role = (await loadLiveAccess(d.db, [login])).get(login.toLowerCase())?.role;
  if (!role) return void await call.edit({ content: NO_ROLE });
  const r = await reassignDecision(d.db, {
    item: q.item, questionId: q.id, to: to.trim(), at: new Date().toISOString(),
    by: { login, role, canWrite: writeAccess(d.db, login, d.permission).canWrite },
  });
  // The board counts take the move: the shared panel is refreshed, as after a switch.
  if (r.ok) void ensureCommandPanels(d.db, d.rest, d.log).catch((e: Error) => d.log(`discord: control panel refresh failed: ${e.message}`));
  await call.edit(renderDecisions(repo, await openDecisionsOf(d.db, repo), 0, r.line));
}

/** The control panel's components: the pinned panel's select and find button, the view's buttons, and the modals. */
export function installCommandPanel(ix: Interactions, d: PanelDeps): void {
  ix.component("cpanel", async (call) => {
    const parts = (call.interaction.data?.custom_id ?? "").split(":");
    const action = parts[1] ?? "";
    const rest = parts.slice(2).join(":");
    switch (action) {
      case "pick": {
        const id = call.values()[0];
        await call.defer();
        const repo = id ? await repoOf(d, id) : null;
        if (repo) await openView(call, d, repo);
        else await call.edit({ content: id ? GONE : "Choose a repo." });
        return;
      }
      case "find":
        return void await call.showModal({
          custom_id: "cpanel:findform", title: "Find a repo",
          components: [{ type: 18, label: "Repo name", component: { type: 4, custom_id: "repo", style: 1, min_length: 1, max_length: 100, required: true } }],
        });
      case "findform": {
        const repo = (call.fields().repo ?? "").trim();
        if (!WRITTEN_REPO.test(repo)) return void await call.reply({ content: "Type a repo name: the letters, digits, dots, dashes and underscores of a tracked repo, as owner/name for another owner than the home owner." });
        await call.defer();
        return await openView(call, d, keyOfWritten(repo), repo);
      }
      case "view": {
        await call.ack();
        const repo = await repoOf(d, rest);
        return void await (repo ? openView(call, d, repo) : call.edit({ content: GONE }));
      }
      case "switch": {
        // `<repo>:<on|off>` flips AutoCraft Enabled, `<repo>:<review|fix|merge|train>:<on|off>` that switch; a repoId has no colon.
        const m = /^([^:]+)(?::(review|fix|merge|train))?:(on|off)$/.exec(rest);
        if (!m) return;
        const which = (m[2] ?? "enabled") as "enabled" | "review" | "fix" | "merge" | "train", on = m[3] === "on";
        const what = which === "enabled" ? "AutoCraft" : which === "train" ? t("The merge train") : which === "review" ? t("Automatic reviews") : which === "fix" ? t("Automatic fixes") : t("Automatic merges");
        const one = which === "enabled" || which === "train";
        const are = one ? "is" : "are", were = one ? "was" : "were";
        await call.ack();
        const repo = await repoOf(d, m[1]!);
        if (!repo) return void await call.edit({ content: GONE });
        const a = await acting(call, d, repo);
        if (!a.ok) return;
        let notice: string;
        try {
          const changed = await setRepoSwitch(d.db, repo, which, on, a.login);
          notice = changed ? `${what} ${are} ${on ? "on" : "off"} for ${shownRepo(repo)}.` : `${what} ${were} already ${on ? "on" : "off"} for ${shownRepo(repo)}.`;
        } catch (e) {
          notice = (e as Error).message;
        }
        await call.edit(renderRepoView(await loadBoard(d.db), repo, notice));
        void ensureCommandPanels(d.db, d.rest, d.log).catch((e: Error) => d.log(`discord: control panel refresh failed: ${e.message}`));
        return;
      }
      // Decisions: `<repo>[:<page>]` lists a repo's open decisions; `decide` picks one (its repo id in the custom id, its id as the value);
      // `to` pages the people it may move to, `<repo>:<decision>:<page>`; `move` moves it to the person picked, `<repo>:<decision>`.
      case "decisions": {
        await call.ack();
        const [id, page] = rest.split(":");
        const repo = await repoOf(d, id ?? "");
        return void await (repo ? openDecisionsView(call, d, repo, Number(page ?? 0)) : call.edit({ content: GONE }));
      }
      case "decide": {
        await call.ack();
        const repo = await repoOf(d, rest);
        if (!repo) return void await call.edit({ content: GONE });
        if (!(await acting(call, d, repo)).ok) return;
        return void await showReassign(call, d, repo, Number(call.values()[0]), 0);
      }
      case "to": {
        await call.ack();
        const [id, qid, page] = rest.split(":");
        const repo = await repoOf(d, id ?? "");
        if (!repo) return void await call.edit({ content: GONE });
        if (!(await acting(call, d, repo)).ok) return;
        return void await showReassign(call, d, repo, Number(qid), Number(page ?? 0));
      }
      case "move": {
        await call.ack();
        const [id, qid] = rest.split(":");
        const repo = await repoOf(d, id ?? "");
        if (!repo) return void await call.edit({ content: GONE });
        const a = await acting(call, d, repo);
        if (!a.ok) return;
        return void await moveDecision(call, d, repo, Number(qid), a.login, call.values()[0] ?? "");
      }
      default:
        return;
    }
  }, { immediate: true });
}
