// The operators' control panel (src/discord/command-panel.ts): the command channel flag, a manual merge break with its expiry
// (src/data/control/trips.ts), who may act from the panel (src/discord/command-access.ts), the decisions board's counts (no text),
// and the panel's text and placement. Breaks are pulled with real times: expiry is a time in the past or the future.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { addLogin } from "../src/data/access/roles.ts";
import { DiscordKeys } from "../src/discord/keys.ts";
import { createLinkCode, redeemLinkCode } from "../src/discord/links.ts";
import { NO_ROLE, NOT_LINKED, commandAccess } from "../src/discord/command-access.ts";
import { attentionOf, ensureCommandPanels, installCommandPanel, loadBoard, renderDecisions, renderPanel, renderReassign, renderRepoView, type Board, type CommandRest, type RepoBoard } from "../src/discord/command-panel.ts";
import { Interactions, type Interaction } from "../src/discord/interactions.ts";
import type { MessageBody } from "../src/discord/rest.ts";
import { listChannelBriefs, listChannelRows, loadCommandPanels, markCommand, saveChannels } from "../src/data/discord/index.ts";
import { expireTrips, listAudit, loadRepoSwitches, loadTrip, loadTrips, pullBreak, resumeStage, tripsQuery } from "../src/data/control/index.ts";
import { loadQuestion, openDecisions, unreadNotes } from "../src/data/item/index.ts";
import type { PermissionFn } from "../src/remote/permission.ts";
import { liftPostMergeTrips } from "../src/item/merge-breaker.ts";
import { queryDb } from "../src/db/query-db.ts";
import { loadOwners } from "../src/owners.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "discord-command-panel-"));
const db = await connectDb(join(dir, "d.db"));
const keys = new DiscordKeys("k".repeat(40));
after(async () => {
  await db.close();
  rmSync(dir, { recursive: true, force: true });
});

const PAST = "2000-01-01T00:00:00.000Z";
const FUTURE = "2999-01-01T00:00:00.000Z";
const WRITE = async () => ({ kind: "ok" as const, permission: "write" });
const READ_ONLY = async () => ({ kind: "ok" as const, permission: "read" });
const GITHUB_DOWN = async () => ({ kind: "error" as const, why: "GitHub did not answer" });

/** Makes a tracked repo, switched on unless `on` is false. */
async function track(name: string, on = true): Promise<void> {
  await db.run(db.k.insertInto("main.tracked_repos").values({ name, added_by: "t", added_at: "2026-01-01T00:00:00.000Z", pipeline: on ? 1 : 0 })
    .onConflict((oc) => oc.column("name").doUpdateSet({ pipeline: on ? 1 : 0 })));
}

/** Links a Discord user to a dashboard login with a code (the only link that may act) and gives the login a role. */
async function linked(discordId: string, login: string, role: "operator" | "maintainer" | "viewer"): Promise<void> {
  await addLogin(db, "root", { login, role, note: null });
  const { code } = await createLinkCode(db, keys, login);
  assert.equal(await redeemLinkCode(db, keys, code, discordId), login);
}

async function clean(): Promise<void> {
  await db.run(db.k.deleteFrom("main.stage_trips"));
  await db.run(db.k.deleteFrom("main.questions"));
}

beforeEach(clean);

test("the command flag is set and read through the channel readers", async () => {
  await saveChannels(db, [{ channelId: "ops-1", guildId: "g1", guildName: "Guild", name: "ops" }]);
  assert.equal((await listChannelRows(db)).find((c) => c.channelId === "ops-1")?.command, false);
  assert.equal(await markCommand(db, "ops-1", true), 1);
  assert.equal(await markCommand(db, "missing", true), 0, "an unknown channel changes nothing");
  assert.deepEqual((await loadCommandPanels(db)).map((c) => [c.channelId, c.command]), [["ops-1", true]]);
  assert.equal((await listChannelRows(db)).find((c) => c.channelId === "ops-1")?.command, true);
  assert.equal((await listChannelBriefs(db)).find((c) => c.channelId === "ops-1")?.command, true);
  assert.equal(await markCommand(db, "ops-1", false), 1);
  assert.deepEqual(await loadCommandPanels(db), [], "a channel the flag left, with no panel posted, is not kept");
});

test("a manual break ends by itself: an expired break neither pauses nor stays active", async () => {
  await track("app");
  await pullBreak(db, "merge:app", { reason: "flaky main", by: "alice", expiresAt: PAST });
  assert.equal((await loadTrips(db, { active: true })).has("merge:app"), false, "a break past its end is not active");
  const pausing = await queryDb(db).all(tripsQuery(db, { active: true }));
  assert.equal(pausing.some((t) => t.stage === "merge:app"), false, "the pause reader leaves an expired break out");

  const cleared = await expireTrips(db);
  assert.deepEqual(cleared.map((c) => c.key), ["merge:app"]);
  const row = await loadTrip(db, "merge:app");
  assert.equal(row?.active, false, "the sweep clears it");
  const audit = await db.all(db.k.selectFrom("main.audit").select(["action", "login"]).where("target", "=", "merge:app").where("action", "=", "stage-expire"));
  assert.equal(audit.length, 1);
  assert.equal(audit[0]!.login, "pipeline");
});

test("a break with a later end still pauses, and one with no end until it is released", async () => {
  await track("app");
  await pullBreak(db, "merge:app", { reason: "until tomorrow", by: "alice", expiresAt: FUTURE });
  assert.equal((await loadTrips(db, { active: true })).get("merge:app")?.expiresAt, FUTURE);
  assert.deepEqual(await expireTrips(db), [], "nothing is past its end");
  assert.equal((await loadTrip(db, "merge:app"))?.active, true);

  await pullBreak(db, "merge:app", { reason: "until released", by: "alice", expiresAt: null });
  assert.equal((await loadTrip(db, "merge:app"))?.expiresAt, null);
  assert.equal(await expireTrips(db).then((r) => r.length), 0, "a break with no end is not expired");
  await resumeStage(db, "merge:app", "bob");
  assert.equal((await loadTrip(db, "merge:app"))?.active, false, "a break is released by hand");
});

test("pulling a break already pulled takes the new reason and end, and says it replaced it", async () => {
  await track("app");
  assert.deepEqual(await pullBreak(db, "merge:app", { reason: "first", by: "alice", expiresAt: FUTURE }), { replaced: false });
  assert.deepEqual(await pullBreak(db, "merge:app", { reason: "second", by: "bob", expiresAt: null }), { replaced: true });
  const row = await loadTrip(db, "merge:app");
  assert.equal(row?.reason, "second");
  assert.equal(row?.expiresAt, null);
  assert.equal(row?.active, true);
});

test("a break pulled again after it was released is active again", async () => {
  await track("app");
  await pullBreak(db, "merge:app", { reason: "first", by: "alice", expiresAt: null });
  await resumeStage(db, "merge:app", "bob");
  assert.equal((await loadTrip(db, "merge:app"))?.active, false);
  assert.deepEqual(await pullBreak(db, "merge:app", { reason: "second", by: "carol", expiresAt: FUTURE }), { replaced: false });
  assert.equal((await loadTrip(db, "merge:app"))?.active, true, "the new pull pauses merges");
  assert.equal((await loadTrips(db, { active: true })).has("merge:app"), true);
});

test("a manual break is not lifted by the post-merge lift", async () => {
  await track("app");
  await pullBreak(db, "merge:app", { reason: "stop merges", by: "alice", expiresAt: null });
  assert.deepEqual(await liftPostMergeTrips(db), []);
  assert.equal((await loadTrip(db, "merge:app"))?.active, true);
});

test("only a code-linked operator or maintainer may act, and only on a repo they can write", async () => {
  await track("app");
  await track("lib");
  assert.deepEqual(await commandAccess(db, keys, "unlinked-user", null), { ok: false, why: NOT_LINKED });

  await linked("op-1", "olivia", "operator");
  assert.deepEqual(await commandAccess(db, keys, "op-1", null), { ok: true, login: "olivia" }, "viewing needs no write check");
  assert.equal((await commandAccess(db, keys, "op-1", "app", WRITE)).ok, true);
  const noWrite = await commandAccess(db, keys, "op-1", "app", READ_ONLY);
  assert.equal(noWrite.ok, false);
  assert.match(noWrite.ok ? "" : noWrite.why, /no write access to app/);

  await linked("ma-1", "mona", "maintainer");
  assert.equal((await commandAccess(db, keys, "ma-1", "lib", WRITE)).ok, true);
  const mNo = await commandAccess(db, keys, "ma-1", "lib", READ_ONLY);
  assert.equal(mNo.ok, false);
  assert.match(mNo.ok ? "" : mNo.why, /no write access to lib/);
  const unknown = await commandAccess(db, keys, "ma-1", "lib", GITHUB_DOWN);
  assert.equal(unknown.ok, false);
  assert.match(unknown.ok ? "" : unknown.why, /could not confirm your write access/);

  await linked("vi-1", "vera", "viewer");
  assert.deepEqual(await commandAccess(db, keys, "vi-1", null), { ok: false, why: NO_ROLE });
  assert.deepEqual(await commandAccess(db, keys, "vi-1", "lib", WRITE), { ok: false, why: NO_ROLE });
});

test("a repo name from a component is refused unless it is tracked", async () => {
  await track("app");
  await linked("op-2", "oscar", "operator");
  const a = await commandAccess(db, keys, "op-2", "not-a-tracked-repo", WRITE);
  assert.equal(a.ok, false);
  assert.match(a.ok ? "" : a.why, /is not a tracked repo/);
});

test("a refused pick is acknowledged and then answered ephemerally with its reason", async () => {
  await track("app");
  const replies: { type: number; ephemeral?: boolean }[] = [];
  const rest: CommandRest = {
    createMessage: async () => ({ id: "m1" }), editMessage: async () => {}, deleteMessage: async () => {}, pinMessage: async () => {},
  };
  const edits: (string | undefined)[] = [];
  const fake = {
    ...rest,
    interactionCallback: async (_i: string, _t: string, type: number, data?: { ephemeral?: boolean }) => { replies.push({ type, ephemeral: data?.ephemeral }); },
    editInteractionResponse: async (_a: string, _t: string, b: { content?: string }) => { edits.push(b.content); },
  };
  const ix = new Interactions(fake as never, (l) => assert.fail(l));
  installCommandPanel(ix, { db, keys, rest, log: () => {}, permission: WRITE });
  const i: Interaction = {
    id: "i1", token: "t", type: 3, application_id: "app1", guild_id: "g1", channel_id: "ops-1",
    member: { user: { id: "nobody" }, roles: [] }, data: { custom_id: "cpanel:pick", values: ["app"] } as Interaction["data"],
  };
  ix.dispatch("INTERACTION_CREATE", i);
  for (let k = 0; k < 500 && !edits.length; k++) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(replies, [{ type: 5, ephemeral: true }]);
  assert.deepEqual(edits, [NOT_LINKED]);
});

test("a Merge train press checks write access after acknowledging and changes nothing without it", async () => {
  await track("app");
  await linked("op-async", "doris", "operator");
  const events: string[] = [];
  const edits: (string | undefined)[] = [];
  const rest: CommandRest = {
    createMessage: async () => ({ id: "m1" }), editMessage: async () => {}, deleteMessage: async () => {}, pinMessage: async () => {},
  };
  const fake = {
    ...rest,
    interactionCallback: async (_i: string, _t: string, type: number) => { events.push(`ack:${type}`); },
    editInteractionResponse: async (_a: string, _t: string, b: { content?: string }) => { edits.push(b.content); },
  };
  const ix = new Interactions(fake as never, (l) => assert.fail(l));
  installCommandPanel(ix, { db, keys, rest, log: () => {}, permission: async () => { events.push("permission"); return await READ_ONLY(); } });
  ix.dispatch("INTERACTION_CREATE", {
    id: "press", token: "press", type: 3, application_id: "app1", guild_id: "g1", channel_id: "ops-1",
    member: { user: { id: "op-async" }, roles: [] }, data: { custom_id: "cpanel:switch:app:train:off" },
  } satisfies Interaction);
  for (let k = 0; k < 500 && !edits.length; k++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(events[0]?.startsWith("ack:"), true, "acknowledged before GitHub is read");
  assert.ok(events.includes("permission"));
  assert.match(edits[0] ?? "", /no write access to app/);
  assert.ok(!await loadTrip(db, "merge:app"), "the merge train stays on");
});

test("decisions are counted per maintainer and per repo, oldest first, with no question text", async () => {
  const row = (repo: string, number: number, kind: string, asked: string, inbox: string[], state = "open", text = "SECRET QUESTION TEXT") => ({
    repo, number, kind, text, recommendation: "[]", options: "[]", cause: "{}", asked_at: asked, inbox: JSON.stringify(inbox), state,
  });
  await db.run(db.k.insertInto("main.questions").values([
    row("app", 1, "decision", "2026-01-01T00:00:00.000Z", ["alice", "bob"]),
    row("app", 2, "cannot", "2026-01-03T00:00:00.000Z", ["alice"]),
    row("lib", 3, "decision", "2026-01-02T00:00:00.000Z", ["alice"], "answered"),
    row("lib", 4, "decision", "2026-01-05T00:00:00.000Z", ["carol"]),
  ] as never[]));
  const open = await openDecisions(db);
  assert.equal(open.total, 3, "an answered question is not open");
  const byLogin = new Map(open.logins.map((l) => [l.login, l]));
  assert.equal(byLogin.get("alice")?.count, 2);
  assert.equal(byLogin.get("alice")?.oldestAt, "2026-01-01T00:00:00.000Z");
  assert.deepEqual(byLogin.get("alice")?.kinds, ["cannot", "decision"]);
  assert.deepEqual(byLogin.get("alice")?.repos, ["app"]);
  assert.equal(byLogin.get("bob")?.count, 1);
  assert.equal(byLogin.get("carol")?.count, 1, "a login appears when it is in an open question's inbox");
  assert.equal(byLogin.has("dave"), false);
  assert.equal(open.repos.get("app")?.count, 2);
  assert.equal(open.repos.get("app")?.oldestAt, "2026-01-01T00:00:00.000Z");
  assert.equal(open.repos.get("lib")?.count, 1);
  assert.equal(JSON.stringify(open).includes("SECRET QUESTION TEXT"), false, "no question text leaves the read");
});

/** A board of repos with the given states, for the panel's text. */
function boardOf(repos: Partial<RepoBoard>[], logins: Board["logins"] = [], decisionTotal = 0): Board {
  return {
    repos: repos.map((r, i) => ({ repo: `repo-${String(i).padStart(2, "0")}`, enabled: true, enabledBy: null, enabledAt: null, on: true, fix: false, merge: false, switchedBy: null, switchedAt: null, pulled: null, queue: 0, merged: 0, redMain: false, decisions: null, ...r })),
    logins, decisionTotal,
  };
}

test("the attention list puts AutoCraft off first, then a switch that stops work, then decisions oldest first", () => {
  const board = boardOf([
    { repo: "quiet" },
    { repo: "queued", queue: 2 },
    { repo: "decided-new", decisions: { repo: "decided-new", count: 1, oldestAt: "2026-03-01T00:00:00.000Z", kinds: ["decision"] } },
    { repo: "decided-old", decisions: { repo: "decided-old", count: 1, oldestAt: "2026-01-01T00:00:00.000Z", kinds: ["decision"] } },
    { repo: "off", on: false },
    { repo: "pulled", pulled: { reason: null, by: "alice", at: "2026-01-01T00:00:00.000Z", until: null } },
    { repo: "disabled", enabled: false },
  ]);
  assert.deepEqual(attentionOf(board).map((r) => r.repo), ["disabled", "off", "pulled", "decided-old", "decided-new", "queued"]);
});

test("the board counts merged PRs of the last 24 hours, cars in the merge queue and red main, per repo", async () => {
  const now = Date.parse("2026-12-20T12:00:00.000Z");
  const at = (hoursAgo: number) => new Date(now - hoursAgo * 3_600_000).toISOString();
  await track("app");
  await track("lib");
  const item = (repo: string, number: number, state: string, mergedAt: string | null) => ({
    repo, number, kind: "pr", state, title: `PR ${number}`, author: "someone", additions: 1, deletions: 0, head_oid: "a".repeat(40), head_ref: `b${number}`,
    head_repo: `someone/${repo}`, base_ref: "main", created_at: at(40), updated_at: at(1), merged_at: mergedAt,
  });
  await db.run(db.k.insertInto("main.items").values([
    item("app", 101, "MERGED", at(1)), item("app", 102, "MERGED", at(30)), item("app", 103, "OPEN", null), item("lib", 201, "MERGED", at(2)),
  ] as never[]));
  await db.run(db.k.insertInto("merge_batches").values({
    id: 9001, repo: "app", branch: "integration-app-9001", state: "open", base_sha: "b", commit_sha: "c", pr_number: 9001, created_at: at(1), updated_at: at(1), pr_at: at(1),
  } as never));
  await db.run(db.k.insertInto("main.main_ci").values({
    repo: "app", head_sha: "d".repeat(40), branch: "main", state: "red", failing: '[{"name":"gate / test"}]', checks: "[]", first_seen_at: at(2), state_changed_at: at(1), updated_at: at(1),
  } as never));
  try {
    const board = await loadBoard(db, now);
    const byRepo = new Map(board.repos.map((r) => [r.repo, r]));
    assert.equal(byRepo.get("app")?.merged, 1, "a PR merged 30 hours ago is not in the last 24");
    assert.equal(byRepo.get("lib")?.merged, 1);
    assert.equal(byRepo.get("app")?.queue, 1, "the queue counts cars still being worked on");
    assert.equal(byRepo.get("lib")?.queue, 0);
    assert.equal(byRepo.get("app")?.redMain, true);
    assert.equal(byRepo.get("lib")?.redMain, false);

    const panel = renderPanel(board).content ?? "";
    assert.match(panel, /Last 24 hours: 2 merged · 1 car in merge queue · main branch red in 1 repo/, "the totals are over every tracked repo");
    assert.match(panel, /`app`: .*main branch red.*1 car in merge queue/, "a red repo is listed with its state");

    const view = renderRepoView(board, "app").content ?? "";
    assert.match(view, /Merged in the last 24 hours: 1/);
    assert.match(view, /Merge queue: 1 car being worked on/);
    assert.match(view, /Main branch: red/);
    assert.match(renderRepoView(board, "lib").content ?? "", /Main branch: not red/);
  } finally {
    await db.run(db.k.deleteFrom("main.main_ci").where("repo", "=", "app"));
    await db.run(db.k.deleteFrom("merge_batches").where("id", "=", 9001));
    await db.run(db.k.deleteFrom("main.items").where("repo", "in", ["app", "lib"]));
  }
});

test("switch labels say which work AutoCraft starts itself and which a person starts, with no bare 'reviews off'", () => {
  const off = renderRepoView(boardOf([{ repo: "app", on: false }]), "app").content ?? "";
  assert.match(off, /Automatic reviews: off/);
  assert.match(off, /AutoCraft chooses the items it reviews .* Reviews people ask for still run/, "the switch says human reviews still run");
  assert.equal(off.replace(/automatic reviews off/gi, "").includes("reviews off"), false, "no bare 'reviews off'");
  const on = renderRepoView(boardOf([{ repo: "app", on: true, fix: true, merge: false }]), "app");
  const labels = (on.components as { components: { label: string }[] }[]).flatMap((r) => r.components.map((b) => b.label));
  assert.ok(labels.includes("Turn automatic reviews off"));
  assert.ok(labels.includes("Turn automatic fixes off"));
  assert.ok(labels.includes("Turn automatic merges on"));
  assert.ok(labels.includes("Turn merge train off"));
  const train = renderRepoView(boardOf([{ repo: "app" }]), "app").content ?? "";
  assert.match(train, /whole merge queue.*whoever asks, app manager included/, "the merge train's help says it is the whole queue");
  const queued = renderPanel(boardOf([{ repo: "app", on: false, queue: 2 }])).content ?? "";
  assert.match(queued, /automatic reviews off/);
  assert.match(queued, /2 cars in merge queue/);
});

test("the panel lists attention repos, collapses the rest to a count, and caps the decisions board", () => {
  const logins = Array.from({ length: 12 }, (_, i) => ({ login: `m${String(i).padStart(2, "0")}`, count: 1, oldestAt: `2026-01-${String(i + 1).padStart(2, "0")}T00:00:00.000Z`, kinds: ["decision"], repos: ["app"] }));
  const board = boardOf([
    { repo: "app", pulled: { reason: "freeze for the release", by: "alice", at: "2026-02-01T00:00:00.000Z", until: "2999-01-01T00:00:00.000Z" } },
    { repo: "lib" },
    { repo: "tool" },
  ], logins, 12);
  const body = renderPanel(board);
  const text = body.content ?? "";
  assert.ok(text.includes("`app`"), "the pulled repo is listed");
  assert.ok(text.includes("freeze for the release"), "the reason is shown");
  assert.ok(text.includes("2 other"), "the repos with nothing to report collapse to a count");
  assert.equal(text.includes("`lib`"), false, "a quiet repo is not listed");
  assert.ok(text.includes("+2 more maintainers"), "the board shows ten maintainers and says how many more");
  assert.equal(text.includes("m11"), false);
  assert.ok(text.indexOf("m00") < text.indexOf("m09"), "the board is oldest first");
  assert.ok(text.length <= 2000, "a message fits Discord's limit");
  assert.deepEqual(body.allowed_mentions, { parse: [] }, "no mention pings from a panel");
  const select = (body.components as { components: { type: number; options?: { value: string }[] }[] }[])[0]!.components[0]!;
  assert.equal(select.type, 3);
  assert.deepEqual(select.options?.map((o) => o.value), ["app"], "the select offers the attention repos only");
});

test("the panel keeps the complete overflow and decision footers within Discord's content limit", () => {
  const logins = Array.from({ length: 12 }, (_, i) => ({ login: `maintainer-${i}`, count: 1, oldestAt: PAST, kinds: ["decision"], repos: ["app"] }));
  // Vary row width so this covers panels whose repo lines almost reach the cap before the footers.
  for (let width = 4; width <= 60; width++) {
    const repos = Array.from({ length: 80 }, (_, i) => ({ repo: `repo-${String(i).padStart(2, "0")}-${"x".repeat(width)}`, queue: 1 }));
    const body = renderPanel(boardOf(repos, logins, logins.length));
    const content = body.content ?? "";
    assert.ok(content.length <= 2000, `message with width ${width} fits`);
    assert.match(content, /\+\d+ more: pick a repo/);
    assert.match(content, /\*\*Open decisions\*\*: 12 across 12 maintainers/);
    assert.match(content, /\+\d+ more maintainers\.$/);
  }
});

test("the control view shows the repo's state and the buttons it can press", () => {
  const board = boardOf([{ repo: "app", enabled: false, on: false, pulled: null, queue: 1 }]);
  const off = renderRepoView(board, "app");
  const rows = (off.components as { components: { custom_id: string; label: string }[] }[]).map((r) => r.components.map((b) => b.custom_id));
  assert.deepEqual(rows, [["cpanel:switch:app:on", "cpanel:view:app"], ["cpanel:switch:app:review:on", "cpanel:switch:app:train:off"]]);
  assert.match(off.content ?? "", /AutoCraft: off/);
  const pulled = renderRepoView(boardOf([{ repo: "app", pulled: { reason: "a post-merge regression", by: null, at: "2026-01-01T00:00:00.000Z", until: null } }]), "app");
  const ids = (pulled.components as { components: { custom_id: string }[] }[]).flatMap((r) => r.components.map((b) => b.custom_id));
  assert.ok(ids.includes("cpanel:switch:app:train:on"), "a merge train switched off is one toggle like the others");
  assert.match(pulled.content ?? "", /Merge train off by AutoCraft .*: "a post-merge regression"/);
});

test("a repo whose name another owner's repo has is shown as owner/name, never by its key", () => {
  loadOwners(() => ({ rows: [{ name: "app", owner: "home" }, { name: "other+app", owner: "other", gh_name: "app" }], home: "home" }));
  const board = boardOf([{ repo: "other+app", pulled: { reason: "r", by: "alice", at: PAST, until: null } }, { repo: "app", queue: 1 }]);
  const panel = renderPanel(board);
  const view = renderRepoView(board, "other+app");
  const select = ((panel.components as { components: { options?: { label: string; value: string }[] }[] }[])[0]!).components[0]!;
  for (const text of [panel.content ?? "", view.content ?? "", ...select.options!.map((o) => o.label)]) assert.equal(text.includes("other+app"), false, text);
  assert.ok(panel.content?.includes("`other/app`") && panel.content.includes("`app`"), "each repo is listed by its shown name");
  assert.match(view.content ?? "", /`other\/app`/);
});

test("a repo whose owner/name is longer than Discord's limits gets ids and labels within them that act on that repo", async () => {
  const owner = "o".repeat(39), name = "n".repeat(100), key = `${owner}+${name}`;
  loadOwners(() => ({ rows: [{ name: "app", owner: "home" }, { name: key, owner, gh_name: name }], home: "home" }));
  await track(key);
  await track("app");
  await linked("op-long", "lena", "operator");
  const board = boardOf([{ repo: key, queue: 1 }, { repo: "app", queue: 1 }]);
  const select = ((renderPanel(board).components as { components: { options?: { label: string; value: string }[] }[] }[])[0]!).components[0]!;
  const view = (renderRepoView(board, key).components as { components: { custom_id: string; label: string }[] }[]).flatMap((r) => r.components);
  for (const o of select.options!) assert.ok(o.label.length <= 100 && o.value.length <= 100, o.label);
  for (const b of view) assert.ok(b.custom_id.length <= 100 && b.label.length <= 80, b.custom_id);
  assert.equal(new Set(select.options!.map((o) => o.value)).size, 2, "each repo keeps its own value");
  const edits: (string | undefined)[] = [];
  const rest: CommandRest = { createMessage: async () => ({ id: "m1" }), editMessage: async () => {}, deleteMessage: async () => {}, pinMessage: async () => {} };
  const fake = { ...rest, interactionCallback: async () => {}, editInteractionResponse: async (_a: string, _t: string, b: { content?: string }) => { edits.push(b.content); } };
  const ix = new Interactions(fake as never, (l) => assert.fail(l));
  installCommandPanel(ix, { db, keys, rest, log: () => {}, permission: WRITE });
  const off = view.find((b) => b.label === "Turn AutoCraft off")!.custom_id;
  ix.dispatch("INTERACTION_CREATE", { id: "long", token: "t", type: 3, application_id: "app1", guild_id: "g1", channel_id: "ops-1",
    member: { user: { id: "op-long" }, roles: [] }, data: { custom_id: off } });
  for (let k = 0; k < 500 && !edits.length; k++) await new Promise((r) => setTimeout(r, 5));
  assert.match(edits[0] ?? "", /AutoCraft is off for o+\/n+\./);
  assert.equal((await loadRepoSwitches(db, [key])).get(key)?.switches.enabled.on, false);
  assert.equal((await loadRepoSwitches(db, ["app"])).get("app")?.switches.enabled.on, true, "the other repo is left alone");
});

test("the panel is posted once and edited in place, and removed from a channel the flag left", async () => {
  await track("app");
  await saveChannels(db, [{ channelId: "ops-2", guildId: "g1", guildName: "Guild", name: "ops" }]);
  await markCommand(db, "ops-2", true);
  const calls: string[] = [];
  const rest: CommandRest = {
    createMessage: async (c) => { calls.push(`create ${c}`); return { id: "p1" }; },
    editMessage: async (c, m) => { calls.push(`edit ${c} ${m}`); },
    deleteMessage: async (c, m) => { calls.push(`delete ${c} ${m}`); },
    pinMessage: async (c, m) => { calls.push(`pin ${c} ${m}`); },
  };
  const logs: string[] = [];
  assert.equal(await ensureCommandPanels(db, rest, (l) => logs.push(l)), 1);
  assert.deepEqual(calls, ["create ops-2", "pin ops-2 p1"], "the first pass posts and pins it");
  assert.equal((await loadCommandPanels(db)).find((c) => c.channelId === "ops-2")?.commandMessage, "p1");
  calls.length = 0;
  await ensureCommandPanels(db, rest, (l) => logs.push(l));
  assert.deepEqual(calls, ["edit ops-2 p1"], "later passes edit it in place");
  calls.length = 0;
  await markCommand(db, "ops-2", false);
  await ensureCommandPanels(db, rest, (l) => logs.push(l));
  assert.deepEqual(calls, ["delete ops-2 p1"], "a channel the flag left loses its panel");
  assert.equal((await loadCommandPanels(db)).length, 0);
});

test("overlapping panel refreshes create once and retry failed pin and deletion on a later pass", async () => {
  await saveChannels(db, [{ channelId: "ops-retry", guildId: "g1", guildName: "Guild", name: "retry" }]);
  await markCommand(db, "ops-retry", true);
  const calls: string[] = [], logs: string[] = [];
  let releaseCreate!: () => void;
  let createStarted!: () => void;
  const mayCreate = new Promise<void>((resolve) => { releaseCreate = resolve; });
  const creating = new Promise<void>((resolve) => { createStarted = resolve; });
  let pins = 0, deletes = 0;
  const rest: CommandRest = {
    createMessage: async () => { calls.push("create"); createStarted(); await mayCreate; return { id: "retry-panel" }; },
    editMessage: async () => { calls.push("edit"); },
    pinMessage: async () => { calls.push("pin"); if (++pins === 1) throw new Error("temporary pin failure"); },
    deleteMessage: async () => { calls.push("delete"); if (++deletes === 1) throw new Error("temporary delete failure"); },
  };
  const run = () => ensureCommandPanels(db, rest, (l) => logs.push(l));
  const first = run();
  await creating;
  const second = run();
  releaseCreate();
  assert.deepEqual(await Promise.all([first, second]), [1, 1]);
  assert.deepEqual(calls, ["create", "pin", "edit", "pin"]);
  await markCommand(db, "ops-retry", false);
  await run();
  assert.equal((await loadCommandPanels(db)).find((c) => c.channelId === "ops-retry")?.commandMessage, "retry-panel");
  await run();
  assert.equal((await loadCommandPanels(db)).find((c) => c.channelId === "ops-retry"), undefined);
  assert.deepEqual(calls.slice(-2), ["delete", "delete"]);
  assert.deepEqual(logs.map((l) => l.split(" failed: ")[1]), ["temporary pin failure", "temporary delete failure"]);
});

// Reassigning a decision from the control panel: the decisions list and the candidates, the same reassignDecision as the dashboard.

/** A permission check whose write rows are old: the actor's write is then checked by `permission`, not read from the table. */
const OLD = "2020-01-01T00:00:00.000Z";

/** A panel whose write checks use `permission`, and a press: the interaction as `user` sends it, and the message it edits to. */
async function panelWith(permission: PermissionFn) {
  const edits: MessageBody[] = [];
  const rest: CommandRest = { createMessage: async () => ({ id: "m1" }), editMessage: async () => {}, deleteMessage: async () => {}, pinMessage: async () => {} };
  const fake = { ...rest, interactionCallback: async () => {}, editInteractionResponse: async (_a: string, _t: string, b: MessageBody) => { edits.push(b); } };
  const ix = new Interactions(fake as never, (l) => assert.fail(l));
  installCommandPanel(ix, { db, keys, rest, log: () => {}, permission });
  return async (user: string, custom_id: string, values?: string[]): Promise<MessageBody> => {
    const before = edits.length;
    ix.dispatch("INTERACTION_CREATE", { id: `i-${before}-${custom_id}`, token: "t", type: 3, application_id: "app1", guild_id: "g1", channel_id: "ops-1",
      member: { user: { id: user }, roles: [] }, data: { custom_id, values } as Interaction["data"] } satisfies Interaction);
    for (let k = 0; k < 500 && edits.length === before; k++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(edits.length > before, `${custom_id} is answered`);
    return edits[edits.length - 1]!;
  };
}

type Part = { type: number; custom_id?: string; options?: { label: string; value: string; description?: string }[] };
/** The buttons and selects of a message, in order. */
const parts = (body: MessageBody): Part[] => (body.components as { components: Part[] }[]).flatMap((r) => r.components);
/** The options of a message's select. */
const optionsOf = (body: MessageBody): { label: string; value: string; description?: string }[] => parts(body).find((p) => p.type === 3)?.options ?? [];

let rostered = false;
/**
 * The people of the decision tests: dina, an operator who acts from Discord; lucy, a maintainer with write access; milo, a maintainer
 * with write access who is not linked; vivi, a viewer with write access; kaz, a maintainer without write access.
 */
async function roster(): Promise<void> {
  if (rostered) return;
  rostered = true;
  await linked("dina-op", "dina", "operator");
  await linked("lucy-ma", "lucy", "maintainer");
  await addLogin(db, "root", { login: "milo", role: "maintainer", note: null });
  await addLogin(db, "root", { login: "vivi", role: "viewer", note: null });
  await addLogin(db, "root", { login: "kaz", role: "maintainer", note: null });
  for (const [login, permission] of [["dina", "write"], ["lucy", "write"], ["milo", "write"], ["vivi", "write"], ["kaz", "read"]] as const) {
    await db.run(db.k.insertInto("main.repo_permissions").values({ login, repo: "app", permission, checked_at: OLD })
      .onConflict((oc) => oc.columns(["login", "repo"]).doUpdateSet({ permission, checked_at: OLD })));
  }
}

/** Opens a decision on app#`n`, asked at `asked` and shown to `inbox`, with question text that must never reach the panel. Returns its id. */
async function ask(n: number, asked: string, inbox: string[]): Promise<number> {
  await db.run(db.k.insertInto("main.questions").values({
    repo: "app", number: n, kind: "decision", text: "SECRET QUESTION TEXT", recommendation: "[]", options: "[]", cause: "{}", asked_at: asked, inbox: JSON.stringify(inbox), state: "open",
  } as never));
  const [row] = await db.all(db.k.selectFrom("main.questions").select(["id"]).where("repo", "=", "app").where("number", "=", n));
  return row!.id;
}

test("a repo's open decisions are listed oldest first, and the people one may move to exclude the one it is with and anyone who may not answer", async () => {
  await track("app");
  await roster();
  const first = await ask(7, "2026-01-01T00:00:00.000Z", ["lucy"]);
  await ask(8, "2026-01-03T00:00:00.000Z", ["milo"]);
  const press = await panelWith(WRITE);

  const view = await press("dina-op", "cpanel:view:app");
  assert.ok(parts(view).some((p) => p.custom_id === "cpanel:decisions:app"), "a repo with open decisions offers their list");

  const list = await press("dina-op", "cpanel:decisions:app");
  assert.match(list.content ?? "", /Open decisions: 2/);
  assert.deepEqual(optionsOf(list).map((o) => o.label), ["#7 decision", "#8 decision"], "oldest first");
  assert.equal(JSON.stringify(list).includes("SECRET QUESTION TEXT"), false, "no question text on the list");

  const reassigning = await press("dina-op", "cpanel:decide:app", [String(first)]);
  assert.match(reassigning.content ?? "", /app#7/);
  assert.deepEqual(optionsOf(reassigning).map((o) => o.value).sort(), ["dina", "milo"], "lucy, the one it is with, a viewer and one without write access are not offered");
});

test("a person who may not write to the repository, or is not linked, cannot list or move a decision", async () => {
  await track("app");
  await roster();
  const id = await ask(9, "2026-01-02T00:00:00.000Z", ["lucy"]);
  const readOnly = await panelWith(READ_ONLY);
  const refusedOpen = await readOnly("dina-op", "cpanel:decisions:app");
  assert.match(refusedOpen.content ?? "", /no write access to app/, "opening the list needs write access");
  assert.equal(JSON.stringify(refusedOpen).includes("#9"), false, "the refused list shows no decision");
  const refusedPage = await readOnly("dina-op", "cpanel:decisions:app:1");
  assert.match(refusedPage.content ?? "", /no write access to app/, "paging the list needs write access");
  const refusedList = await readOnly("dina-op", "cpanel:decide:app", [String(id)]);
  assert.match(refusedList.content ?? "", /no write access to app/, "choosing a decision needs write access");
  const refusedMove = await readOnly("dina-op", `cpanel:move:app:${id}`, ["milo"]);
  assert.match(refusedMove.content ?? "", /no write access to app/);
  assert.deepEqual((await loadQuestion(db, id))?.inbox, ["lucy"], "a refused move changes nothing");

  const press = await panelWith(WRITE);
  const unlinked = await press("nobody-here", "cpanel:decisions:app");
  assert.equal(unlinked.content, NOT_LINKED);
  assert.deepEqual((await listAudit(db, { actions: ["decision-reassign"] })).length, 0, "nothing was audited");
});

test("a maintainer's reassignment from the control panel moves the decision as the dashboard does: audited, noted, counted, and refused for someone who may not answer", async () => {
  await track("app");
  await roster();
  const id = await ask(11, "2026-01-05T00:00:00.000Z", ["lucy"]);
  const press = await panelWith(WRITE);

  const moved = await press("dina-op", `cpanel:move:app:${id}`, ["milo"]);
  assert.match(moved.content ?? "", /app#11 is now with milo/);
  assert.deepEqual((await loadQuestion(db, id))?.inbox, ["milo"]);

  const audit = await listAudit(db, { actions: ["decision-reassign"] });
  assert.equal(audit.length, 1);
  assert.equal(audit[0]?.login, "dina");
  assert.deepEqual(audit[0]?.details, { item: "app#11", question: id, from: ["lucy"], to: "milo" });

  assert.deepEqual((await unreadNotes(db, "milo")).map((n) => [n.from, n.item.number]), [["dina", 11]], "the new assignee gets a note");
  const open = await openDecisions(db);
  assert.equal(open.logins.find((l) => l.login === "lucy"), undefined, "the old assignee's count drops");
  assert.equal(open.logins.find((l) => l.login === "milo")?.count, 1, "the new assignee's count takes it");

  const refused = await press("dina-op", `cpanel:move:app:${id}`, ["kaz"]);
  assert.match(refused.content ?? "", /kaz may not answer for app/, "a person without write access is refused");
  assert.deepEqual((await loadQuestion(db, id))?.inbox, ["milo"], "the refused move changes nothing");
});

test("a list longer than a select's 25 options is paged: every candidate or decision is on exactly one page, with previous and next", () => {
  const q = { id: 9, item: { number: 3 }, kind: "decision", inbox: ["someone"] };
  const people = Array.from({ length: 30 }, (_, i) => `person-${String(i).padStart(2, "0")}`);
  const first = renderReassign("app", q, people, 0), second = renderReassign("app", q, people, 1);
  const shown = [...optionsOf(first), ...optionsOf(second)].map((o) => o.value);
  assert.ok(optionsOf(first).length <= 25 && optionsOf(second).length <= 25, "a select holds at most 25 options");
  assert.deepEqual(shown, people, "the pages together hold every person once, in order");
  assert.ok(parts(first).some((p) => p.custom_id === "cpanel:to:app:9:1"), "the first page offers the next");
  assert.ok(parts(second).some((p) => p.custom_id === "cpanel:to:app:9:0"), "the last page offers the previous");

  const decided = Array.from({ length: 26 }, (_, i) => ({ id: 100 + i, number: i + 1, kind: "decision", askedAt: "2026-01-01T00:00:00.000Z", inbox: ["x"] }));
  const listed = renderDecisions("app", decided, 0), rest = renderDecisions("app", decided, 1);
  assert.equal(optionsOf(listed).length + optionsOf(rest).length, decided.length);
  assert.ok(parts(listed).some((p) => p.custom_id === "cpanel:decisions:app:1"));
});
