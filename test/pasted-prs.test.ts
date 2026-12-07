// The Landing queue page's paste box (web/src/lib/pastedPrs.ts): every PR a pasted text names, each once, in any layout, and what it
// could not read or may not merge set apart.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readPrs } from "../web/src/lib/pastedPrs.ts";

test("links and repo#N refs in any layout are read once each; other repos and words are set apart", () => {
  const text = `https://github.com/storytold/photocraft/pull/20076
    craft-libs#5302, https://github.com/storytold/craft-libs/pull/5302/files
    wordcraft#9 and some words`;
  const { prs, skipped } = readPrs(text, ["storytold/photocraft", "storytold/craft-libs"]);
  assert.deepEqual(prs, [{ repo: "storytold/photocraft", number: 20076 }, { repo: "storytold/craft-libs", number: 5302 }]);
  assert.equal(skipped.length, 4, "wordcraft#9 (not run by the sender), and, some, words");
  assert.ok(skipped[0]!.startsWith("wordcraft#9"));
});

test("a bare number needs the repo unless the sender runs one", () => {
  assert.deepEqual(readPrs("#12 13", ["storytold/photocraft"]).prs, [{ repo: "storytold/photocraft", number: 12 }, { repo: "storytold/photocraft", number: 13 }]);
  const two = readPrs("#12", ["storytold/photocraft", "storytold/craft-libs"]);
  assert.equal(two.prs.length, 0);
  assert.equal(two.skipped.length, 1);
});

test("a link names its owner: another owner's repo with the same short name is not the sender's", () => {
  const mine = ["storytold/craft-libs"];
  const other = readPrs("https://github.com/other/craft-libs/pull/5", mine);
  assert.equal(other.prs.length, 0);
  assert.equal(other.skipped.length, 1);
  assert.deepEqual(readPrs("https://github.com/Storytold/craft-libs/pull/5 storytold/craft-libs#6", mine).prs, [{ repo: "storytold/craft-libs", number: 5 }, { repo: "storytold/craft-libs", number: 6 }]);
});

test("a short name that two of the sender's repos share is not guessed", () => {
  const both = ["storytold/craft-libs", "other/craft-libs"];
  const r = readPrs("craft-libs#5 other/craft-libs#5", both);
  assert.deepEqual(r.prs, [{ repo: "other/craft-libs", number: 5 }]);
  assert.equal(r.skipped.length, 1);
});

test("PR number 0 is set apart, so the server does not refuse the whole request", () => {
  const r = readPrs("#0 https://github.com/storytold/photocraft/pull/0 #7", ["storytold/photocraft"]);
  assert.deepEqual(r.prs, [{ repo: "storytold/photocraft", number: 7 }]);
  assert.equal(r.skipped.length, 2);
});
