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
import { attentionOf, ensureCommandPanels, installCommandPanel, renderPanel, renderRepoView, type Board, type CommandRest, type RepoBoard } from "../src/discord/command-panel.ts";
import { Interactions, type Interaction } from "../src/discord/interactions.ts";
import type { MessageBody } from "../src/discord/rest.ts";
import { listChannelBriefs, listChannelRows, loadCommandPanels, markCommand, saveChannels } from "../src/data/discord/index.ts";
import { expireTrips, loadTrip, loadTrips, pullBreak, resumeStage, tripsQuery } from "../src/data/control/index.ts";
import { openDecisions } from "../src/data/item/index.ts";
import { liftPostMergeTrips } from "../src/item/merge-breaker.ts";
import { queryDb } from "../src/db/query-db.ts";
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

test("opening the break form does not wait on GitHub; its submission checks write access after deferring", async () => {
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
  const i: Interaction = {
    id: "open-form", token: "form", type: 3, application_id: "app1", guild_id: "g1", channel_id: "ops-1",
    member: { user: { id: "op-async" }, roles: [] }, data: { custom_id: "cpanel:pull:app" },
  };
  ix.dispatch("INTERACTION_CREATE", i);
  for (let k = 0; k < 500 && !events.length; k++) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(events, ["ack:9"]);
  ix.dispatch("INTERACTION_CREATE", { ...i, id: "submitted", type: 5, data: {
    custom_id: "cpanel:pullform:app",
    components: [{ component: { custom_id: "reason", value: "routine maintenance" } }, { component: { custom_id: "duration", value: "until" } }],
  } });
  for (let k = 0; k < 500 && !edits.length; k++) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(events, ["ack:9", "ack:5", "permission"]);
  assert.match(edits[0] ?? "", /no write access to app/);
  assert.ok(!await loadTrip(db, "merge:app"), "no break was created");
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
    repos: repos.map((r, i) => ({ repo: `repo-${String(i).padStart(2, "0")}`, on: true, switchedBy: null, switchedAt: null, pulled: null, queue: 0, decisions: null, ...r })),
    logins, decisionTotal,
  };
}

test("the attention list puts a pulled break first, then a switched-off repo, then decisions oldest first", () => {
  const board = boardOf([
    { repo: "quiet" },
    { repo: "queued", queue: 2 },
    { repo: "decided-new", decisions: { repo: "decided-new", count: 1, oldestAt: "2026-03-01T00:00:00.000Z", kinds: ["decision"] } },
    { repo: "decided-old", decisions: { repo: "decided-old", count: 1, oldestAt: "2026-01-01T00:00:00.000Z", kinds: ["decision"] } },
    { repo: "off", on: false },
    { repo: "pulled", pulled: { reason: "stop", by: "alice", at: "2026-01-01T00:00:00.000Z", until: null } },
  ]);
  assert.deepEqual(attentionOf(board).map((r) => r.repo), ["pulled", "off", "decided-old", "decided-new", "queued"]);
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
  const board = boardOf([{ repo: "app", on: false, pulled: null, queue: 1 }]);
  const off = renderRepoView(board, "app");
  const buttons = ((off.components as { components: { custom_id: string; label: string }[] }[])[0]!).components;
  assert.deepEqual(buttons.map((b) => b.custom_id), ["cpanel:pull:app", "cpanel:switch:app:on", "cpanel:view:app"]);
  assert.match(off.content ?? "", /AutoCraft: off/);
  const pulled = renderRepoView(boardOf([{ repo: "app", pulled: { reason: "r", by: "alice", at: "2026-01-01T00:00:00.000Z", until: null } }]), "app", "Break pulled.");
  const ids = ((pulled.components as { components: { custom_id: string }[] }[])[0]!).components.map((b) => b.custom_id);
  assert.deepEqual(ids, ["cpanel:release:app", "cpanel:pull:app", "cpanel:switch:app:off", "cpanel:view:app"], "a pulled break can be released or replaced");
  assert.match(pulled.content ?? "", /until released/);
  assert.match(pulled.content ?? "", /Break pulled\./);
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
