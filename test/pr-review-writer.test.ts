// A review of a pull request (effect `comment` with `review`, src/effects/writers.ts prReview): GitHub's refusal of the review
// posts it as a comment instead, a resend finds what an earlier send posted by its marker and posts nothing again, and a
// secondary rate limit (HTTP 403) waits for the limit instead of falling back.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ensureItemRow, loadItemRow, writeItemRow } from "../src/data/item/index.ts";
import { saveSettings, SETTINGS, writeSetting } from "../src/data/control/index.ts";
import type { Effect, EffectRow } from "../src/effects/contract.ts";
import { coreWriters } from "../src/effects/writers.ts";
import { effectMarker } from "../src/effects/outbox.ts";
import type { Exec } from "../src/github/git.ts";
import { putRepos } from "./helpers/repos.ts";
import { testDatabase } from "./test-db.ts";

const item = { repo: "demo", number: 7 };
const AT = "2026-12-18T09:00:00.000Z";
const HEAD = "c".repeat(40);

/** GitHub as a fake `gh`: reviews and comments posted, a marker search over them, and a review refusal while `refuse` is set. */
function github() {
  const gh = { reviews: [] as string[], comments: [] as string[], refuse: null as string | null, exec: null as unknown as Exec };
  gh.exec = async (_cmd, args, opts) => {
    const path = args.find((a) => a.startsWith("repos/")) ?? "";
    const marker = /contains\(("(?:[^"\\]|\\.)*")\)/.exec(args.join(" "))?.[1];
    if (marker !== undefined) {
      const m = JSON.parse(marker) as string;
      const list = path.includes("/reviews") ? gh.reviews : gh.comments;
      return { code: 0, stdout: list.filter((b) => b.includes(m)).map((_, i) => ` https://github.com/acme/demo/pull/7#posted-${i}`).join("\n"), stderr: "" };
    }
    if (path.endsWith("/reviews") && args.includes("POST")) {
      if (gh.refuse) return { code: 1, stdout: "", stderr: gh.refuse };
      gh.reviews.push((JSON.parse(String(opts?.input)) as { body: string }).body);
      return { code: 0, stdout: JSON.stringify({ html_url: "https://github.com/acme/demo/pull/7#pullrequestreview-1" }), stderr: "" };
    }
    if (args[1] === "comment") {
      gh.comments.push(String(opts?.input));
      return { code: 0, stdout: "https://github.com/acme/demo/pull/7#issuecomment-1\n", stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  return gh;
}

const effect = (key: string): Extract<Effect, { kind: "comment" }> => ({
  item, as: null, key, kind: "comment", body: "The review as one comment.", note: { kind: "review", model: "claude-opus-5-5" },
  review: { head: HEAD, body: "The review.", comments: [{ path: "src/lib.rs", line: 2, body: "Inline finding." }] },
});
const rowOf = (e: Effect, tries: number): EffectRow => ({ id: 1, effect: e, state: "pending", tries, nextAt: AT, createdAt: AT, doneAt: null, error: null, result: null });

test("a refused review goes out as a comment, a resend posts nothing twice, and a secondary rate limit waits", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  try {
    await putRepos(db, { name: "demo", owner: "acme" });
    await db.prepare("INSERT INTO tracked_repos (name, added_by, added_at, pipeline) VALUES ('demo', 'op', ?, 1)").run(AT);
    await saveSettings(db, [{ key: SETTINGS.coreV2.name, value: "1" }], "test");
    await writeSetting(db, "app_slugs", JSON.stringify(["autocraft-app"]));
    await ensureItemRow(db, item, "pr", AT);
    const row0 = (await loadItemRow(db, item))!;
    const mira = { login: "mira", at: AT, via: "github" as const };
    await writeItemRow(db, { ...row0, state: "working", goal: "review", started: mira }, row0.version);

    const gh = github();
    const writer = coreWriters({ exec: gh.exec, live: () => async () => ({ state: "OPEN", head: HEAD, draft: false, mergeable: "MERGEABLE" }) }).comment!;
    // As the outbox sends it (sendEffect): the comment body carries the row's marker.
    const send = async (e: Extract<Effect, { kind: "comment" }>, tries: number): Promise<unknown> => {
      const row = rowOf(e, tries);
      return await writer(db, { ...e, body: `${e.body}\n\n${effectMarker(row)}` }, row);
    };

    // An inline anchor GitHub refuses (422): the review goes out as the comment.
    gh.refuse = "gh: Validation Failed (HTTP 422)";
    const refused = effect("review:demo#7:1");
    assert.equal(typeof (await send(refused, 0) as { asComment?: unknown }).asComment, "string");
    assert.deepEqual([gh.reviews.length, gh.comments.length], [0, 1]);
    // Sent again after GitHub accepts reviews: the comment the first send posted is found, and nothing more is posted.
    gh.refuse = null;
    await send(refused, 1);
    assert.deepEqual([gh.reviews.length, gh.comments.length], [0, 1]);

    // A review posted, then sent again: found by its marker, not posted twice.
    const posted = effect("review:demo#7:2");
    assert.equal((await send(posted, 0) as { review?: boolean }).review, true);
    await send(posted, 1);
    assert.deepEqual([gh.reviews.length, gh.comments.length], [1, 1]);

    // GitHub's secondary rate limit answers 403: the send fails for a later try, and no comment goes out in its place.
    gh.refuse = "gh: You have exceeded a secondary rate limit. Please wait a few minutes before you try again. (HTTP 403)";
    const limited = effect("review:demo#7:3");
    await assert.rejects(send(limited, 0), /secondary rate limit/);
    assert.deepEqual([gh.reviews.length, gh.comments.length], [1, 1]);
  } finally {
    await t.close();
  }
});
