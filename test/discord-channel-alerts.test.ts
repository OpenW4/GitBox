import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { ChannelAlerts, POLL_MS, shownOf } from "../src/discord/channel-alerts.ts";
import type { Check, CheckState } from "../src/health-checks.ts";
import { RestError, type DiscordRest, type EditBody, type MessageBody } from "../src/discord/rest.ts";
import { listChannelBriefs, loadAlertBoards, loadCheckStates, markAlerts, saveChannels } from "../src/data/discord/index.ts";
import { putChannel } from "../src/dash/api/discord.ts";
import { HttpError } from "../src/dash/server/util.ts";
import type { Db } from "../src/db/index.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "channel-alerts-"));
const dbs: Db[] = [];
after(async () => {
  for (const d of dbs) await d.close();
  rmSync(dir, { recursive: true, force: true });
});

const GUILD = "100000000000000001", CHANNEL = "100000000000000002";

/** A database of its own (each test starts from no state), with the channel reported; `flagged` makes it an alert channel. */
async function scene(flagged: boolean): Promise<Db> {
  const d = await connectDb(join(dir, `d${dbs.length}.db`));
  dbs.push(d);
  await saveChannels(d, [{ channelId: CHANNEL, guildId: GUILD, guildName: "Server", name: "status", viewable: true }]);
  if (flagged) await markAlerts(d, CHANNEL, true);
  return d;
}

/** Records every send; `failNextEdit` and `failPosts` make the next one refuse with that error. */
class FakeRest implements DiscordRest {
  posts: { channelId: string; body: MessageBody; id: string }[] = [];
  edits: { messageId: string; body: EditBody }[] = [];
  deletes: string[] = [];
  failNextEdit: RestError | null = null;
  failPosts: RestError | null = null;
  #n = 0;
  async createMessage(channelId: string, body: MessageBody) {
    if (this.failPosts) throw this.failPosts;
    const id = `m${++this.#n}`;
    this.posts.push({ channelId, body, id });
    return { id };
  }
  async editMessage(_c: string, messageId: string, body: EditBody) {
    if (this.failNextEdit) { const e = this.failNextEdit; this.failNextEdit = null; throw e; }
    this.edits.push({ messageId, body });
  }
  failDeletes: RestError | null = null;
  async deleteMessage(_c: string, messageId: string) {
    if (this.failDeletes) throw this.failDeletes;
    this.deletes.push(messageId);
  }
  async interactionCallback() {}
  async editInteractionResponse() {}
  async overwriteGuildCommands() {}
  /** The text of every message posted or edited, in order. */
  texts(): string[] { return [...this.posts.map((p) => String(p.body.content)), ...this.edits.map((e) => String(e.body.content))]; }
  /** The posts other than the board. */
  alerts(): string[] { return this.posts.map((p) => String(p.body.content)).filter((x) => !x.startsWith("Health checks: ")); }
}

const check = (over: Partial<Check> & { id: string; state: CheckState }): Check => ({ text: "", brief: "", since: null, to: "/pipeline", ...over });

/** A channel's service over a checks list the test sets between passes. */
function service(db: Db, rest: FakeRest, w: { current: Check[] }, baseUrl: string | null = null, log: string[] = []): ChannelAlerts {
  return new ChannelAlerts({ db, rest, log: (l) => log.push(l), baseUrl, checks: async () => w.current });
}

test("a failing check is posted once, and not again on later passes or after a restart", async () => {
  const db = await scene(true);
  const rest = new FakeRest();
  const w = { current: [check({ id: "core", state: "fail", since: "2026-12-17T01:02:00Z", count: 3, of: 9, brief: "Core is failing" })] };
  await service(db, rest, w).sync();
  assert.equal(rest.alerts().filter((x) => /failing/.test(x)).length, 1);
  await service(db, rest, w).sync();
  await service(db, rest, w).sync();
  assert.equal(rest.alerts().filter((x) => /failing/.test(x)).length, 1);
});

test("a check leaving fail is posted once as a recovery, and not again", async () => {
  const db = await scene(true);
  const rest = new FakeRest();
  const w = { current: [check({ id: "sync", state: "fail", brief: "Sync is failing" })] };
  const svc = service(db, rest, w);
  await svc.sync();
  w.current = [];
  await svc.sync();
  await svc.sync();
  const recovered = rest.alerts().filter((x) => /no longer failing/.test(x));
  assert.equal(recovered.length, 1);
  assert.match(recovered[0]!, /sync/);
});

test("a warning shows on the board and is never posted", async () => {
  const db = await scene(true);
  const rest = new FakeRest();
  const w = { current: [check({ id: "scale", state: "warn", brief: "The database is close to its connection limit" })] };
  await service(db, rest, w).sync();
  assert.deepEqual(rest.alerts(), []);
  const board = rest.texts().find((x) => x.startsWith("Health checks: "));
  assert.ok(board, "the board is posted");
  assert.match(board!, /scale/);
  assert.match(board!, /warning/);
  assert.match(board!, /connection limit/);
});

test("the board is edited in place, and posted anew when Discord no longer has it", async () => {
  const db = await scene(true);
  const rest = new FakeRest();
  const w = { current: [] as Check[] };
  const svc = service(db, rest, w);
  await svc.sync();
  assert.equal(rest.posts.length, 1);
  const boardId = rest.posts[0]!.id;
  w.current = [check({ id: "github-rate", state: "warn", brief: "GitHub rate limit is nearly used up" })];
  await svc.sync();
  assert.equal(rest.edits.length, 1);
  assert.equal(rest.edits[0]!.messageId, boardId, "edited in place");
  w.current = [check({ id: "github-rate", state: "warn", brief: "GitHub rate limit is nearly used up" }), check({ id: "queue", state: "warn", brief: "Queued" })];
  rest.failNextEdit = new RestError(404, "Unknown Message", 10008);
  await svc.sync();
  assert.equal(rest.posts.length, 2, "posted anew");
  const kept = (await loadAlertBoards(db)).find((b) => b.channelId === CHANNEL);
  assert.equal(kept?.message, rest.posts[1]!.id, "the new board is the one kept");
});

test("a grouped check's post and board name no repo, host or error text", async () => {
  const db = await scene(true);
  const rest = new FakeRest();
  const w = { current: [check({ id: "sync-repo:acme/secret-repo", state: "fail", group: "sync-repos", repo: "acme/secret-repo", text: "acme/secret-repo: token expired at 10.0.0.7", brief: "acme/secret-repo is not syncing", since: "2026-12-17T01:00:00Z", of: 4, to: "/repos" })] };
  await service(db, rest, w, "https://dash.example").sync();
  const all = rest.texts().join("\n");
  assert.match(all, /sync-repos/);
  assert.ok(!all.includes("secret-repo"), "no repo name");
  assert.ok(!all.includes("token expired"), "no error text");
  assert.ok(!all.includes("10.0.0.7"), "no host");
  assert.ok(!all.includes("https://dash.example"), "a grouped check gets no link");
});

test("a channel Discord refuses gets no more posts until it is flagged again", async () => {
  const db = await scene(true);
  const rest = new FakeRest();
  // Refused from the first pass, so no board is ever posted for it.
  const w = { current: [check({ id: "runner", state: "fail", brief: "A Task Runner is failing" })] };
  const svc = service(db, rest, w);
  rest.failPosts = new RestError(403, "Missing Access", 50001);
  await svc.sync();
  rest.failPosts = null;
  await svc.sync();
  await svc.sync();
  assert.equal(rest.posts.length, 0, "nothing is posted to the refused channel");
  // Unflagging and flagging again is the way back, board or no board.
  await markAlerts(db, CHANNEL, false);
  await svc.sync();
  await markAlerts(db, CHANNEL, true);
  await svc.sync();
  assert.ok(rest.alerts().some((x) => /runner/.test(x) && /failing/.test(x)), "flagging again posts the failing check");
});

test("a refused channel resumes when later metadata observes it lose and regain visibility", async () => {
  const db = await scene(true);
  const rest = new FakeRest();
  const w = { current: [check({ id: "runner", state: "fail" })] };
  const svc = service(db, rest, w);
  rest.failPosts = new RestError(403, "Missing Access", 50001);
  await svc.sync();
  rest.failPosts = null;
  await svc.sync();
  assert.equal(rest.posts.length, 0, "unchanged metadata does not retry a refused channel");

  const setViewable = (viewable: boolean) => saveChannels(db, [{ channelId: CHANNEL, guildId: GUILD, guildName: "Server", name: "status", viewable }]);
  await setViewable(false);
  await svc.sync();
  assert.equal(rest.posts.length, 0, "it stays refused while non-viewable");
  await setViewable(true);
  await svc.sync();
  assert.equal(rest.alerts().length, 1, "the returning channel gets its failure post");
  assert.equal(rest.posts.length, 2, "and its board");
});

test("an unchanged board is periodically checked and can recover from deletion", async () => {
  const db = await scene(true);
  const rest = new FakeRest();
  let now = 0;
  const svc = new ChannelAlerts({ db, rest, baseUrl: null, log: () => {}, now: () => now, checks: async () => [] });
  await svc.sync();
  rest.failNextEdit = new RestError(404, "Unknown Message", 10008);
  now = 9 * POLL_MS;
  await svc.sync();
  assert.equal(rest.posts.length, 1, "the board is not edited on each pass");
  assert.ok(rest.failNextEdit, "no recheck before the interval");
  now = 10 * POLL_MS;
  await svc.sync();
  assert.equal(rest.posts.length, 2, "a manual deletion is detected even when the text stays the same");
  assert.equal((await loadAlertBoards(db)).find((b) => b.channelId === CHANNEL)?.message, rest.posts[1]?.id);
});

test("a failed health-check computation posts nothing and logs", async () => {
  const db = await scene(true);
  const rest = new FakeRest();
  const log: string[] = [];
  const svc = new ChannelAlerts({ db, rest, log: (l) => log.push(l), baseUrl: null, checks: async () => { throw new Error("database busy"); } });
  await svc.sync();
  assert.equal(rest.posts.length, 0);
  assert.ok(log.some((l) => /health checks failed/.test(l)));
});

test("unflagging clears the state and deletes the board; flagging again posts the failing checks once more", async () => {
  const db = await scene(true);
  const rest = new FakeRest();
  const w = { current: [check({ id: "build-queue", state: "fail", brief: "Build queue is stuck" })] };
  const svc = service(db, rest, w);
  await svc.sync();
  const boardId = (await loadAlertBoards(db)).find((b) => b.channelId === CHANNEL)?.message;
  assert.ok(boardId, "a board is kept");
  assert.equal((await loadCheckStates(db, CHANNEL)).get("build-queue"), "fail");

  await markAlerts(db, CHANNEL, false);
  await svc.sync();
  assert.deepEqual(rest.deletes, [boardId]);
  assert.equal((await loadCheckStates(db, CHANNEL)).size, 0);
  assert.ok(!(await loadAlertBoards(db)).some((b) => b.channelId === CHANNEL));

  const before = rest.alerts().length;
  await markAlerts(db, CHANNEL, true);
  await svc.sync();
  assert.equal(rest.alerts().length, before + 1);
});

test("a board Discord refuses to delete is kept and deleted on a later pass; a board already gone is just forgotten", async () => {
  const db = await scene(true);
  const rest = new FakeRest();
  const log: string[] = [];
  const w = { current: [check({ id: "build-queue", state: "fail", brief: "Build queue is stuck" })] };
  const svc = service(db, rest, w, null, log);
  await svc.sync();
  const boardId = (await loadAlertBoards(db)).find((b) => b.channelId === CHANNEL)?.message;
  assert.ok(boardId);

  await markAlerts(db, CHANNEL, false);
  rest.failDeletes = new RestError(500, "Server error", 0);
  await svc.sync();
  await svc.sync();
  assert.equal((await loadAlertBoards(db)).find((b) => b.channelId === CHANNEL)?.message, boardId, "the id is kept while the delete fails");
  assert.equal(log.filter((l) => /was not deleted/.test(l)).length, 1, "the failure is logged once");

  rest.failDeletes = null;
  await svc.sync();
  assert.deepEqual(rest.deletes, [boardId]);
  assert.ok(!(await loadAlertBoards(db)).some((b) => b.channelId === CHANNEL));

  // A board Discord no longer has needs no retry.
  await markAlerts(db, CHANNEL, true);
  await svc.sync();
  await markAlerts(db, CHANNEL, false);
  rest.failDeletes = new RestError(404, "Unknown Message", 10008);
  await svc.sync();
  assert.ok(!(await loadAlertBoards(db)).some((b) => b.channelId === CHANNEL));
});

test("the checks shown skip ok checks, and a grouped check gets no brief or link", () => {
  const shown = shownOf([
    check({ id: "a", state: "ok", brief: "fine" }),
    check({ id: "b", state: "fail", brief: "Broken" }),
    check({ id: "c", state: "fail", group: "steps", repo: "x/y", to: "/pipeline/7" }),
  ], "https://dash.example");
  assert.ok(!shown.has("a"));
  assert.equal(shown.get("b")!.link, "https://dash.example/pipeline");
  assert.equal(shown.get("steps")!.link, null);
  assert.equal(shown.get("steps")!.brief, null);
});

test("a check whose link is an item's page gets no link, since the path names its repo", () => {
  const shown = shownOf([check({ id: "core", state: "fail", brief: "The item core is not keeping its items right", to: "/items/acme-secret/42" })], "https://dash.example");
  assert.equal(shown.get("core")!.link, null);
  assert.ok(shown.get("core")!.brief?.includes("item core"));
});

test("the switch is refused for a channel the bot has not reported, and kept for one it has", async () => {
  const db = await scene(false);
  const operator = { user: { login: "op", role: "operator" } };
  await assert.rejects(
    putChannel(db, { ...operator, json: { channelId: "999999999999999999", alerts: true } } as never),
    (e: unknown) => e instanceof HttpError && e.status === 404,
  );
  await putChannel(db, { ...operator, json: { channelId: CHANNEL, alerts: true } } as never);
  assert.equal((await listChannelBriefs(db)).find((c) => c.channelId === CHANNEL)?.alerts, true);
});

test("a forum parent is refused as an alert channel, still watchable, and a stale flag on it can be switched off", async () => {
  const db = await scene(false);
  const operator = { user: { login: "op", role: "operator" } };
  const report = (forum: boolean) => saveChannels(db, [{ channelId: CHANNEL, guildId: GUILD, guildName: "Server", name: "status", viewable: true, forum }]);
  const brief = async () => (await listChannelBriefs(db)).find((c) => c.channelId === CHANNEL);
  await report(true);
  await assert.rejects(
    putChannel(db, { ...operator, json: { channelId: CHANNEL, alerts: true } } as never),
    (e: unknown) => e instanceof HttpError && e.status === 400,
  );
  assert.equal(await markAlerts(db, CHANNEL, true), "forum");
  assert.equal((await brief())?.alerts, false, "the flag stays off");
  await putChannel(db, { ...operator, json: { channelId: CHANNEL, watched: true } } as never);
  assert.equal((await brief())?.watched, true, "a forum parent can still be watched");

  // A channel flagged while it was a text channel and since reported as a forum keeps a stale flag: switching it off works.
  await report(false);
  assert.equal(await markAlerts(db, CHANNEL, true), "set");
  await report(true);
  assert.equal((await brief())?.alerts, true);
  await putChannel(db, { ...operator, json: { channelId: CHANNEL, alerts: false } } as never);
  assert.equal((await brief())?.alerts, false, "the stale flag is switched off");
});

test("switching off and on between two passes starts afresh: a refusal is forgotten and failing checks are posted again", async () => {
  const db = await scene(true);
  const rest = new FakeRest();
  const w = { current: [check({ id: "runner", state: "fail", brief: "A Task Runner is failing" })] };
  const svc = service(db, rest, w);
  rest.failPosts = new RestError(403, "Missing Access", 50001);
  await svc.sync();
  rest.failPosts = null;
  await svc.sync();
  assert.equal(rest.posts.length, 0, "the refused channel gets nothing");

  // Access is granted and the board toggled before the next pass: no pass sees the channel unflagged.
  await markAlerts(db, CHANNEL, false);
  await markAlerts(db, CHANNEL, true);
  await svc.sync();
  assert.equal(rest.alerts().length, 1, "the failing check is posted after the refusal is forgotten");

  // The same for a channel that was never refused: its saved states do not hide a failing check.
  await markAlerts(db, CHANNEL, false);
  await markAlerts(db, CHANNEL, true);
  await svc.sync();
  assert.equal(rest.alerts().length, 2, "the failing check is posted again after a quick off and on");
  assert.equal(rest.deletes.length, 1, "the old board is deleted");
});
