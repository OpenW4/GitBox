// A repo's trusted user (src/data/access/trusted.ts) sends only a bare review, investigate or fix-up from a GitHub comment: it runs
// as their own actor with none of their words as instructions, and anything more is refused, answered at most once an hour. A
// stranger stays ignored, and a maintainer with write access who is also on the list goes the usual way.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { addTrustedUser } from "../src/data/access/index.ts";
import { saveSettings, SETTINGS } from "../src/data/control/index.ts";
import { drainCommands } from "../src/github/commands.ts";
import { queueDelivery } from "../src/github/webhooks.ts";
import type { Querier } from "../src/mirror.ts";
import { acting } from "./acting.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos, TEST_OWNER } from "./helpers/repos.ts";
import { tmpdir } from "./world-db.ts";

const SLUG = "autocraft-bot";
const FRIEND = { login: "friend", id: 9 };
const STRANGER = { login: "stranger", id: 11 };
const MAINT = { login: "maint", id: 5 };

test("trusted users run only a bare review, investigate or fix-up, as their own actor; the rest is refused, answered once an hour", async () => {
  const db = await connectDb(join(tmpdir("trusted-users"), "t.db"));
  await db.run(db.k.deleteFrom("tracked_repos"));
  await db.run(db.k.insertInto("tracked_repos").values({ name: "a", added_by: "t", added_at: "x", pipeline: 1 }));
  await putRepos(db, [{ name: "a", owner: TEST_OWNER }]);
  await saveSettings(db, [{ key: SETTINGS.coreV2.name, value: "1" }], "test");
  await db.run(db.k.insertInto("access").values({ login: MAINT.login, role: "maintainer", github_id: MAINT.id }));
  await acting(db, [MAINT.login], "a");
  await addTrustedUser(db, "maint", { repo: "a", githubId: FRIEND.id, login: FRIEND.login });
  await addTrustedUser(db, "maint", { repo: "a", githubId: MAINT.id, login: MAINT.login });
  const t0 = Date.now();
  // One item per comment, each read from GitHub after its comment arrived.
  const comments: { n: number; issue?: true; user: typeof FRIEND; body: string }[] = [
    { n: 3, user: FRIEND, body: `@${SLUG} fix-up` },
    { n: 8, user: FRIEND, body: `@${SLUG} Review please` },
    { n: 9, issue: true, user: FRIEND, body: `@${SLUG} investigate` },
    { n: 4, user: FRIEND, body: `@${SLUG} merge` },
    { n: 5, user: FRIEND, body: `@${SLUG} fix-up: rename the export button` },
    { n: 6, user: FRIEND, body: `@${SLUG} fix-up\nand rename the export button` },
    { n: 10, user: FRIEND, body: `@${SLUG} review, merge` },
    { n: 11, user: FRIEND, body: `@${SLUG} yes` },
    { n: 12, user: FRIEND, body: `@${SLUG} answer: take the first option` },
    { n: 7, user: STRANGER, body: `@${SLUG} fix-up` },
    { n: 13, user: MAINT, body: `@${SLUG} review and merge` },
  ];
  for (const c of comments) {
    const kind = c.issue ? "issue" : "pr";
    await db.run(db.k.insertInto("items").values({ repo: "a", number: c.n, kind, state: "OPEN", ...(c.issue ? {} : { head_oid: `h${c.n}` }) }));
    await db.run(db.k.insertInto("item_state").values({ repo: "a", number: c.n, kind, state: "idle", updated_at: new Date(t0 - 60_000).toISOString() }));
    await queueDelivery(db, "issue_comment", {
      action: "created", repository: { full_name: `${TEST_OWNER}/a`, name: "a" }, issue: { number: c.n, ...(c.issue ? {} : { pull_request: {} }) },
      comment: { id: 100 + c.n, body: c.body, created_at: new Date(t0 - 5_000).toISOString(), user: { login: c.user.login, id: c.user.id, type: "User" } },
    }, new Date(t0 - 3_000), SLUG);
  }
  await db.run(db.k.insertInto("item_reads").values(comments.map((c) => ({ repo: "a", number: c.n, synced_at: new Date(t0).toISOString() }))));
  const byId = new Map(comments.map((c) => [100 + c.n, c]));
  await drainCommands(db, {
    querier: {} as Querier, slug: SLUG, limit: 20,
    comment: async (_repo, id) => ({ kind: "ok", authorId: byId.get(id)!.user.id, body: byId.get(id)!.body }),
    permission: async (_db, login) => ({ kind: "ok", permission: login === MAINT.login ? "write" : "read" }),
    pr: async (_q, _repo, number) => ({ head: `h${number}`, opened: "2026-01-01T00:00:00Z", changed: false }),
    exec: async () => ({ code: 0, stdout: "https://github.com/x/a/pull/1#issuecomment-1\n", stderr: "" }),
    mint: async () => "token",
  });
  const rows = new Map((await db.all(db.k.selectFrom("github_commands").select(["comment_id", "state", "result", "reply"]))).map((r) => [Number(r.comment_id) - 100, r]));
  const eventsOf = async (n: number) => (await db.all(db.k.selectFrom("item_events").select(["kind", "actor", "data"]).where("repo", "=", "a").where("number", "=", n)))
    .filter((e) => e.kind === "command").map((e) => ({ actor: e.actor, data: JSON.parse(e.data ?? "{}") }));

  // Accepted: the bare words, recorded as the trusted actor with their GitHub id, with no instructions.
  for (const n of [3, 8, 9]) assert.equal(rows.get(n)?.state, "done", `#${n} runs: ${rows.get(n)?.result}`);
  const [fix] = await eventsOf(3);
  assert.deepEqual(fix?.data.commands, [{ word: "fix", parts: null }], "the fix-up runs as the plain fix-up");
  assert.equal(fix?.actor, "friend (trusted)", "as the trusted actor, which is no AutoCraft login");
  assert.equal(fix?.data.by.githubId, FRIEND.id, "carrying the GitHub id it was matched by");
  const tasks = await db.all(db.k.selectFrom("tasks").select("instruction").where("repo", "=", "a").where("number", "=", 3));
  assert.ok(tasks.length > 0 && tasks.every((x) => x.instruction === null), "its task carries no instructions");
  assert.deepEqual((await eventsOf(9))[0]?.data.commands, [{ word: "review", investigate: true, issueText: "kept" }], "investigate runs as the investigation, and does not decide which text of the issue is worked from");

  // Refused: everything else, with nothing run; only the first refusal of the hour is answered.
  const refused = [4, 5, 6, 10, 11, 12];
  for (const n of refused) {
    assert.equal(rows.get(n)?.state, "refused", `#${n} is refused`);
    assert.match(rows.get(n)?.result ?? "", /review.*investigate.*fix-up/, `#${n}'s answer names the allowed forms`);
    assert.deepEqual(await eventsOf(n), [], `nothing ran on #${n}`);
  }
  assert.deepEqual(refused.map((n) => rows.get(n)?.reply).filter((r) => r !== "none"), ["posted"], "one refusal is answered in the hour, the others are not");

  assert.equal(rows.get(7)?.state, "ignored", "a stranger's command is ignored");
  assert.equal(rows.get(7)?.reply, "none", "and not answered");
  assert.equal(rows.get(13)?.state, "done", "a maintainer with write access on the list goes the usual way");
  assert.equal((await eventsOf(13))[0]?.actor, MAINT.login, "as themselves");

  const audited = await db.all(db.k.selectFrom("audit").select(["login", "target", "details"]).where("action", "=", "trusted-command"));
  assert.deepEqual(audited.map((a) => a.target).sort(), ["a#10", "a#11", "a#12", "a#3", "a#4", "a#5", "a#6", "a#8", "a#9"], "every trusted user's comment is audited, answered or not; the stranger's and the maintainer's are not");
  assert.ok(audited.every((a) => a.login === FRIEND.login && JSON.parse(a.details ?? "{}").addedBy === "maint"), "with who asked and who trusted them");
  await db.close();
});
