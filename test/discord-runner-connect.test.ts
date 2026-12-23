// `/autocraft runner setup`, `connect` and `remove`: only a member in an allowed channel, with an allowed role and a verified GitHub
// link, connects their own restricted Task Runner from Discord, and is handed its credential once, privately; anyone else gets one
// line naming what is missing, and no steps. A runner ends when its server stops allowing it.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { Interactions, type Interaction } from "../src/discord/interactions.ts";
import { DiscordKeys } from "../src/discord/keys.ts";
import { installRunnerCommands, sweepRunnerMembers } from "../src/discord/runner-connect.ts";
import { unlinkLogin } from "../src/discord/links.ts";
import type { CommandDef, DiscordRest, EditBody, MessageBody } from "../src/discord/rest.ts";
import { linkProven } from "../src/data/access/index.ts";
import { changeRunnerRole, markRunner } from "../src/data/discord/index.ts";
import { putChannel } from "../src/dash/api/discord.ts";
import { loadToken } from "../src/dash/mcp/tokens.ts";
import { ROUTES } from "../src/remote/protocol.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "discord-runner-connect-"));
const db = await connectDb(join(dir, "d.db"));
const keys = new DiscordKeys("k".repeat(40));
after(async () => {
  await db.close();
  rmSync(dir, { recursive: true, force: true });
});

class FakeRest implements DiscordRest {
  edits: EditBody[] = [];
  callbacks: { type: number; content?: string; ephemeral?: boolean }[] = [];
  async createMessage(_c: string, _b: MessageBody) { return { id: "r" }; }
  async startThread() { return { id: "t" }; }
  async editMessage() {}
  async deleteMessage() {}
  async interactionCallback(_i: string, _t: string, type: number, data?: { content?: string; ephemeral?: boolean }) { this.callbacks.push({ type, content: data?.content, ephemeral: data?.ephemeral }); }
  /** The next edit fails, as a Discord error would; the edit after it (the failure line) goes through. */
  failNext = false;
  async editInteractionResponse(_a: string, _t: string, body: EditBody) {
    if (this.failNext) { this.failNext = false; throw new Error("discord is down"); }
    this.edits.push(body);
  }
  async overwriteGuildCommands(_a: string, _g: string, _c: CommandDef[]) {}
}

const rest = new FakeRest();
let failures: string[] | null = null;
const ix = new Interactions(rest, (l) => failures ? void failures.push(l) : assert.fail(l));
// Code entries are limited per user per minute: each test starts a minute after the last.
let clock = Date.now();
installRunnerCommands(ix, { db, keys, baseUrl: "https://autocraft.example", now: () => clock });
beforeEach(() => { clock += 61_000; });

const SENIOR = "300000000000000001", OTHER = "300000000000000002";
let ids = 0;
/** Runs `/autocraft runner <sub>` as `user` in `channel` holding `roles`; the reply's text. */
const runner = async (sub: "setup" | "connect" | "remove", user: string, o: { channel?: string; roles?: readonly string[] } = {}): Promise<string> => {
  const seen = rest.edits.length;
  const options = sub === "setup" ? [{ name: "platform", type: 3, value: "linux" }] : [];
  const i: Interaction = {
    id: `i${++ids}`, token: "t", type: 2, application_id: "app1", guild_id: "g1", channel_id: o.channel ?? "dev",
    member: { user: { id: user }, roles: [...(o.roles ?? [])] },
    data: { name: "autocraft", type: 1, options: [{ name: "runner", type: 2, options: [{ name: sub, type: 1, options }] }] },
  };
  ix.dispatch("INTERACTION_CREATE", i);
  for (let k = 0; k < 1000 && rest.edits.length === seen; k++) await new Promise((r) => setTimeout(r, 5));
  return rest.edits.at(-1)?.content ?? "";
};
/** The credential of a connect reply's one-time login command, or null. */
const credentialOf = (reply: string): string | null => {
  const blocks = [...reply.matchAll(/```\n([^`]*?)\n```/g)].map((m) => m[1]!);
  return blocks[0] === "autocraft login https://autocraft.example --stdin --runner" ? (blocks[1] ?? null) : null;
};
/** Connects as u1 holding the allowed role; the credential handed out. */
const connect = async (): Promise<string> => {
  const reply = await runner("connect", "u1", { roles: [SENIOR] });
  const credential = credentialOf(reply);
  assert.ok(credential, `the reply carries the login command: ${reply}`);
  return credential;
};
const restricted = async (): Promise<{ login: string; can_agent: number; can_answer: number }[]> =>
  await db.all(db.k.selectFrom("main.mcp_tokens").select(["login", "can_agent", "can_answer"]).where("restricted", "=", 1));

before(async () => {
  await db.run(db.k.insertInto("discord_channels").values([
    { channel_id: "dev", guild_id: "g1", guild_name: "G", name: "dev-testing", watched: 0, review: 1, parent_id: null },
    { channel_id: "devth", guild_id: "g1", guild_name: "G", name: "a thread", watched: 0, review: 0, parent_id: "dev" },
    { channel_id: "general", guild_id: "g1", guild_name: "G", name: "general", watched: 0, review: 0, parent_id: null },
  ]));
  await linkProven(db, keys.hash("author", "u1"), "olli", new Date().toISOString());
  await linkProven(db, keys.hash("author", "u2"), "pia", new Date().toISOString());
});

test("with no channel or no role set, nobody connects and setup gives no steps", async () => {
  const none = await runner("connect", "u1", { roles: [SENIOR] });
  assert.match(none, /^Not allowed: /);
  assert.match(none, /channel/);
  assert.match(none, /role/);
  assert.doesNotMatch(await runner("setup", "u1", { roles: [SENIOR] }), /autocraft\.mjs/);

  // A channel alone is not enough: no role allows it yet.
  await markRunner(db, "dev", true);
  const noRole = await runner("connect", "u1", { roles: [SENIOR] });
  assert.match(noRole, /^Not allowed: .*role/);
  assert.doesNotMatch(noRole, /channel/);
  assert.deepEqual(await restricted(), []);
});

test("a member without an allowed role, outside an allowed channel or unverified gets no credential and no steps", async () => {
  await changeRunnerRole(db, "g1", SENIOR, true);

  const noRole = await runner("connect", "u1", { roles: [OTHER] });
  assert.match(noRole, /^Not allowed: you have none of the roles/);
  assert.doesNotMatch(noRole, /channel|verified/, "only what is missing is named");

  const elsewhere = await runner("connect", "u1", { channel: "general", roles: [SENIOR] });
  assert.match(elsewhere, /^Not allowed: this channel does not allow Task Runners\.$/);

  const unverified = await runner("connect", "u9", { roles: [SENIOR] });
  assert.match(unverified, /^Not allowed: your GitHub account is not verified/);
  assert.match(unverified, /\/verify/);

  for (const [user, o] of [["u1", { roles: [OTHER] }], ["u1", { channel: "general", roles: [SENIOR] }], ["u9", { roles: [SENIOR] }]] as const) {
    const said = await runner("setup", user, o);
    assert.match(said, /^Not allowed: /);
    assert.doesNotMatch(said, new RegExp(ROUTES.helperMcp.replace(/\./g, "\\.")), "no download step");
    assert.doesNotMatch(said, /autocraft runner connect/);
  }
  for (const said of [noRole, elsewhere, unverified]) assert.equal(credentialOf(said), null);
  assert.deepEqual(await restricted(), []);
});

test("a qualifying member gets the steps and, privately, a credential of one restricted runner with no scope; a second is refused until it is removed", async () => {
  const steps = await runner("setup", "u1", { channel: "devth", roles: [OTHER, SENIOR] });
  assert.match(steps, /https:\/\/autocraft\.example\/mcp\/autocraft\.mjs/);
  assert.match(steps, /\/autocraft runner connect/);

  const credential = await connect();
  assert.ok(rest.callbacks.at(-1)?.ephemeral, "only the member sees the credential");
  assert.deepEqual(await restricted(), [{ login: "olli", can_agent: 0, can_answer: 0 }]);
  const caller = await loadToken(db, credential);
  assert.equal(caller?.kind, "restricted", "the credential is the restricted runner's");
  assert.equal(caller?.login, "olli");

  // One per verified login: a second connect hands out nothing and keeps the first.
  const again = await runner("connect", "u1", { roles: [SENIOR] });
  assert.match(again, /already have a Task Runner/);
  assert.equal(credentialOf(again), null);
  assert.equal((await loadToken(db, credential))?.kind, "restricted");

  assert.match(await runner("remove", "u1"), /^Removed/);
  assert.deepEqual(await restricted(), []);
  assert.equal(await loadToken(db, credential), null);
  assert.match(await runner("remove", "u1"), /no Task Runner/);
});

test("a connect whose reply fails revokes the credential it made, so connecting again works", async () => {
  failures = [];
  rest.failNext = true;
  try {
    const reply = await runner("connect", "u1", { roles: [SENIOR] });
    assert.equal(credentialOf(reply), null, "the credential was never shown");
  } finally {
    rest.failNext = false;
  }
  assert.ok(failures.length > 0, "the failure is logged");
  failures = null;
  assert.deepEqual(await restricted(), []);
  const credential = await connect();
  assert.equal((await loadToken(db, credential))?.kind, "restricted");
  assert.match(await runner("remove", "u1"), /^Removed/);
});

test("an expired restricted runner makes room for a new one", async () => {
  const first = await connect();
  await db.run(db.k.updateTable("main.mcp_tokens").set({ expires_at: new Date(clock - 1000).toISOString() }).where("restricted", "=", 1));
  const next = await connect();
  assert.notEqual(next, first);
  assert.equal((await loadToken(db, next))?.kind, "restricted");
  assert.equal((await restricted()).length, 1);
});

test("a server whose operator turns off its last runner channel ends the restricted runners connected there", async () => {
  assert.equal((await restricted()).length, 1, "the runner of the test before");
  await putChannel(db, { user: { login: "op", role: "operator" }, json: { channelId: "dev", runner: false } } as never);
  assert.deepEqual(await restricted(), []);
});

test("the member check ends a runner whose member lost every allowed role, and keeps it while Discord cannot be asked", async () => {
  await markRunner(db, "dev", true);
  await connect();
  const asked: string[] = [];
  const failing = { memberRoles: async (_g: string, user: string) => { asked.push(user); throw new Error("HTTP 503"); } };
  assert.deepEqual(await sweepRunnerMembers(db, keys, failing, () => {}), []);
  assert.deepEqual(asked, ["u1"], "the member is read by their own Discord user id");
  assert.equal((await restricted()).length, 1, "kept while Discord cannot be asked");

  const lost = { memberRoles: async () => [OTHER] };
  assert.deepEqual(await sweepRunnerMembers(db, keys, lost, () => {}), ["olli"]);
  assert.deepEqual(await restricted(), []);
});

test("the member check ends a runner whose sealed Discord id does not open, without asking Discord", async () => {
  await connect();
  await db.run(db.k.updateTable("mcp_tokens").set({ discord_user_sealed: "not-sealed" }).where("restricted", "=", 1));
  const asked: string[] = [];
  const member = { memberRoles: async (_g: string, user: string) => { asked.push(user); return [SENIOR]; } };
  assert.deepEqual(await sweepRunnerMembers(db, keys, member, () => {}), ["olli"]);
  assert.deepEqual(asked, []);
  assert.deepEqual(await restricted(), []);
});

test("removing the login's Discord link ends its restricted runner", async () => {
  await connect();
  assert.deepEqual((await unlinkLogin(db, "olli")).runners, ["olli"]);
  assert.deepEqual(await restricted(), []);
});
