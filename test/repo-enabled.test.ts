// A repo with AutoCraft Enabled off starts nothing, also work a person asked for: its item's queued task is paused on every
// step and no routing pass takes it, and a GitHub write to the repo is refused and audited without reaching GitHub. Switched on
// again, the same task routes at once and the write goes out.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setRepoSwitches } from "../src/data/control/index.ts";
import { ensureItemRow, writeItemRow } from "../src/data/item/index.ts";
import { insertTask } from "../src/data/task/index.ts";
import { loadFacts } from "../src/item/facts.ts";
import { queuedHold } from "../src/item/next.ts";
import { queuedCands } from "../src/runner/core-route.ts";
import { ghComment, RepoDisabledError, type Writer } from "../src/github/write.ts";
import type { Db } from "../src/db/index.ts";
import { OPERATOR, T0, world } from "./world-db.ts";

const PR = { repo: "app", number: 1 };

test("AutoCraft off for a repo starts no task and refuses its writes; switched on, both go ahead", async () => {
  const w = await (await world()).repo();
  const db = w.db as unknown as Db;
  const now = new Date().toISOString();
  await w.pr(1);
  const row = await ensureItemRow(db, PR, "pr", T0);
  const person = { login: "mira", at: T0, via: "github" as const };
  await writeItemRow(db, { ...row, state: "working", goal: "merge", started: person, approved: person, acceptedHead: "sha1" }, row.version);
  const task = await insertTask(db, { item: PR, kind: "review", scope: "pre-merge", pushes: false, instruction: null, trigger: {}, requestedBy: person, headAtStart: "sha1" }, now);
  let sent = 0;
  const exec = async () => { sent++; return { code: 0, stdout: "https://github.com/o/app/pull/1#issuecomment-1", stderr: "" }; };
  const writer: Writer = { db, login: "core" };
  const comment = () => ghComment(writer, { scope: "item", repo: "app", number: 1, as: "app" } as never, exec, "core-comment", { repo: "app", number: 1, pr: true }, { by: "fixed" }, "hello");
  const routed = async () => (await queuedCands(db, now)).some((c) => c.task.id === task.id);

  assert.ok(await routed(), "with AutoCraft on, the person's task routes");
  await setRepoSwitches(db, [{ repo: "app", on: false, switch: "enabled" }], OPERATOR);

  assert.ok(!(await routed()), "no routing pass takes the task");
  const facts = await loadFacts(db, PR, now);
  assert.ok(facts);
  assert.equal(facts.paused.review?.by, "disabled", "the person's review is paused by the repo's switch");
  assert.equal(facts.paused.merge?.by, "disabled", "so is the merge");
  const hold = queuedHold({ ...task, state: "queued" }, facts);
  assert.ok(hold !== "harness" && hold.kind === "paused", "the queued task waits paused, though a person asked for it");

  await assert.rejects(comment(), RepoDisabledError);
  assert.equal(sent, 0, "nothing reached GitHub");
  const refused = await w.db.all(w.db.k.selectFrom("audit").select(["action", "target", "details"]).where("action", "=", "core-comment"));
  assert.equal(refused.length, 1);
  assert.equal(refused[0]!.target, "app#1");
  assert.match(String(refused[0]!.details), /AutoCraft is off for app/);

  await setRepoSwitches(db, [{ repo: "app", on: true, switch: "enabled" }], OPERATOR);
  assert.ok(await routed(), "switched on, the task routes at once");
  assert.equal((await loadFacts(db, PR, now))?.paused.review, undefined, "and its review is no longer paused");
  await comment();
  assert.equal(sent, 1, "the write goes out");
});
