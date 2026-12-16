// What keeps a PR off the merge rule by its diff: README or brand files, third-party links in docs.
import { test } from "node:test";
import assert from "node:assert/strict";
import "./scratch.ts";
import { sensitiveReasons } from "../src/core/sensitive.ts";
import { sensitiveReader } from "../src/core/sensitive-read.ts";
import { loadOwners } from "../src/owners.ts";

const diff = (path: string, ...added: string[]) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1,${added.length} @@\n${added.map((l) => `+${l}`).join("\n")}\n`;

test("sensitive content", () => {
  assert.deepEqual(sensitiveReasons(diff("docs/Readme.md", "text"), "storytold"), ["changes the README"]);
  assert.deepEqual(sensitiveReasons(diff("docs/brand/mark.svg", "<svg/>"), "storytold"), ["changes brand files"]);
  assert.deepEqual(sensitiveReasons(diff("docs/guide.md", "![badge](https://img.shields.io/x.svg)"), "storytold"), ["adds a third-party image or link"]);
  assert.deepEqual(sensitiveReasons(diff("docs/guide.md", "see https://github.com/storytold/app and https://storytold.github.io/x"), "storytold"), []);
  for (const l of ["see //evil.example/x", "see www.evil.example", "see &#x68;ttps&colon;&sol;&sol;evil.example", "see https:\\\\evil.example", "see https://github.com/other/repo"]) {
    assert.deepEqual(sensitiveReasons(diff("docs/guide.md", l), "storytold"), ["adds a third-party image or link"], l);
  }
  // Code, even with a URL in it, and removed lines do not count.
  assert.deepEqual(sensitiveReasons(diff("src/a.ts", "fetch('https://example.com')"), "storytold"), []);
  assert.deepEqual(sensitiveReasons("diff --git a/a.md b/a.md\n--- a/a.md\n+++ b/a.md\n@@ -1 +0,0 @@\n-https://example.com\n", "storytold"), []);
});

test("a diff GitHub does not serve is checked from git, and a diff neither gives is a read failure that names why", async () => {
  loadOwners(() => ({ rows: [{ name: "demo", owner: "acme" }], home: "acme" }));
  const at = { head: "a".repeat(40), base: "b".repeat(40) };
  const unserved = async () => ({ ok: false as const, tooLarge: true, error: "HTTP 406", at });
  const fromGit = sensitiveReader({ diff: unserved, git: async () => ({ ok: true, text: diff("docs/Readme.md", "text") }) });
  assert.deepEqual(await fromGit("demo", 1, at.head), ["changes the README"]);
  const neither = sensitiveReader({ diff: unserved, git: async () => ({ ok: false, tooLarge: false, error: "commit gone" }) });
  const failed = await neither("demo", 2, at.head);
  assert.ok(failed !== null && !Array.isArray(failed) && failed.diffError.includes("commit gone"));
});

test("an oversize change and a whole-file line-ending rewrite are off the merge rule; whitespace does not count as size", () => {
  const lines = (n: number, f: (i: number) => string) => Array.from({ length: n }, (_, i) => f(i));
  const big = diff("src/lib.rs", ...lines(450, (i) => `let a${i} = ${i};`));
  assert.ok(sensitiveReasons(big, "storytold").some((r) => r.includes("over the automatic rule's cap")), "450 new lines are over the cap");
  const old = lines(4000, (i) => `    let a${i} = ${i};`);
  const crlf = `diff --git a/src/big.rs b/src/big.rs\n--- a/src/big.rs\n+++ b/src/big.rs\n@@ -1,4000 +1,4000 @@\n${old.map((l) => `-${l}`).join("\n")}\n${old.map((l) => `+${l}\r`).join("\n")}\n`;
  const reasons = sensitiveReasons(crlf, "storytold");
  assert.ok(reasons.some((r) => r.includes("rewrites the line endings or formatting") && r.includes("src/big.rs")), "a CRLF conversion is churn");
  assert.ok(!reasons.some((r) => r.includes("cap")), "a line-ending change is no size");
  assert.deepEqual(sensitiveReasons(diff("src/lib.rs", ...lines(40, (i) => `x${i}();`)), "storytold"), [], "a small fix passes");
});
