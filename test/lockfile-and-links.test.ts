import { test } from "node:test";
import assert from "node:assert/strict";
import { stripLinks } from "../src/task/review/post-format.ts";
import { reviewPost } from "../src/task/kinds/review.ts";
import { loadOwners } from "../src/owners.ts";
import type { Task } from "../src/task/contract.ts";

test("posted review text keeps links to the repo's own owner and drops the rest", () => {
  const s = "See [the docs](https://example.com/x) and https://evil.test/a. Also [the PR](https://github.com/acme/app/pull/3) and https://github.com/acme/lib/issues/1, not https://github.com.evil.test/acme or [t](https://github.com/other/r).";
  assert.equal(
    stripLinks(s, "acme"),
    "See the docs and (link removed). Also [the PR](https://github.com/acme/app/pull/3) and https://github.com/acme/lib/issues/1, not (link removed) or t.",
  );
  loadOwners(() => ({ rows: [{ name: "app", owner: "acme" }], home: "acme" }));
  const task = { id: 1, item: { repo: "app", number: 3 }, kind: "review", scope: "full", trigger: {}, headAtStart: "abcdef0" } as Task;
  const body = reviewPost(task, { summary: "[x](https://example.com)", findings: [{ title: "Finding", detail: "go to https://example.com", blocking: false }] });
  assert.ok(!body.includes("example.com") && body.includes("(link removed)"));
});

test("a tracked repo's name keeps links to its owner's github.com paths, not to a path under its own name", () => {
  const url = "https://github.com/acme/somerepo/pull/3";
  assert.equal(stripLinks(url, "acme"), url);
  assert.equal(stripLinks(url, "somerepo"), "(link removed)");
});
