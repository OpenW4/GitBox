// The scripts that write a workspace's diff in its pod, run in a shell on a scratch repo.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { CHECKPOINT_SH, diffScript, MAX_DIFF_BYTES } from "../src/build/workspace-launch.ts";
import { diffStat, unpackCheckpoint } from "../src/build/workspaces.ts";

const dir = mkdtempSync(join(tmpdir(), "checkpoint-script-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const src = join(dir, "src"), ws = join(dir, "ws");
mkdirSync(src);
mkdirSync(ws);
const git = (...args: string[]) => execFileSync("git", ["-C", src, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { encoding: "utf8", maxBuffer: 64 * 1024 ** 2 });
git("init", "-q");
git("commit", "-q", "--allow-empty", "-m", "base");
const base = git("rev-parse", "HEAD").trim();
/** Runs a script as the pod does, with the workspace's own directory in place of /work/.ws. */
const run = (script: string, commit = base) => spawnSync("sh", ["-c", script.replaceAll("/work/.ws", ws), "diff", commit], { cwd: src, encoding: "utf8" });

test("a diff well over the cap is written one byte past it, and a failing git is reported whatever an earlier run left", () => {
  writeFileSync(join(src, "big.txt"), "a line of source text\n".repeat(600_000));
  const over = run(diffScript("over", MAX_DIFF_BYTES));
  assert.equal(over.status, 0, over.stderr);
  assert.equal(statSync(join(ws, "over.diff")).size, MAX_DIFF_BYTES + 1);

  writeFileSync(join(ws, "bad.rc"), "0\n");
  assert.notEqual(run(diffScript("bad", MAX_DIFF_BYTES), "no-such-commit").status, 0);
});

test("a checkpoint holds the whole diff, plain up to the tools' cap and compressed above it", async () => {
  const stored = () => readFileSync(join(ws, "checkpoint.stored"));
  writeFileSync(join(src, "big.txt"), "small\n");
  assert.equal(run(CHECKPOINT_SH).status, 0);
  assert.match(stored().toString("utf8"), /^diff --git /);

  writeFileSync(join(src, "big.txt"), "a line of source text\n".repeat(600_000));
  const r = run(CHECKPOINT_SH);
  assert.equal(r.status, 0, r.stderr);
  const diff = Buffer.from(await unpackCheckpoint(stored()));
  git("add", "-A");
  assert.ok(diff.length > MAX_DIFF_BYTES && stored().length < diff.length);
  assert.ok(diff.equals(Buffer.from(git("diff", "--cached", "--binary", base))));
});

test("the diff summary counts changed lines that look like file headers", () => {
  const diff = "diff --git a/a.sql b/a.sql\n--- a/a.sql\n+++ b/a.sql\n@@ -1,2 +1,2 @@\n--- old note\n+++ new\n+\n same\ndiff --git a/i.png b/i.png\nGIT binary patch\nliteral 3\n";
  assert.equal(diffStat(Buffer.from(diff)), " a.sql | +2 -1\n i.png | binary\n 2 files changed, 2 insertions(+), 1 deletions(-)");
});
