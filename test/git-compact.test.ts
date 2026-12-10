// Compaction of the cached clones (src/github/compact.ts): a clone past the pack limit is rolled up into a few packs with a commit
// graph, keeps every object (also a commit no ref reaches), and a failed compaction waits out its backoff.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { cloneShape, COMPACT_BACKOFF_MS, compactClone, PACK_LIMIT } from "../src/github/compact.ts";
import { exec, Git, type Exec } from "../src/github/git.ts";
import { SCRATCH } from "./scratch.ts";

const ENV = { GIT_AUTHOR_NAME: "dev", GIT_AUTHOR_EMAIL: "dev@invalid", GIT_COMMITTER_NAME: "dev", GIT_COMMITTER_EMAIL: "dev@invalid" };

/** A clone under a new root with `packs` packs, one commit each; the last commit has no ref. */
async function manyPacks(packs: number): Promise<{ root: string; git: Git; commits: string[] }> {
  const root = mkdtempSync(join(SCRATCH, "git-compact-"));
  const git = new Git(exec, root, "app");
  await git.init();
  const commits: string[] = [];
  let tree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
  for (let i = 0; i < packs; i++) {
    tree = await git.withFiles(tree, [{ path: `f${i}.txt`, mode: "100644", content: `${i}\n` }], join(git.dir, `index-${i}`));
    const parent = commits.at(-1);
    const date = `${1_700_000_000 + i} +0000`;
    const c = (await git.must(["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", `c${i}`], { env: { ...ENV, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } })).trim();
    const objects = await git.must(["rev-list", "--objects", c, ...(parent ? ["--not", parent] : [])]);
    await git.must(["pack-objects", "-q", join(git.dir, "objects", "pack", "pack")], { input: objects });
    commits.push(c);
  }
  await git.must(["prune-packed"]);
  await git.must(["update-ref", "refs/heads/main", commits.at(-2)!]);
  return { root, git, commits };
}

test("a clone past the pack limit is rolled up with a commit graph and keeps every object; a failed compaction waits out its backoff", async () => {
  const { root, git, commits } = await manyPacks(PACK_LIMIT + 4);
  const before = await cloneShape(git.dir);
  assert.ok(before.packs > PACK_LIMIT, "the clone starts past the limit");

  const c = await compactClone(root, "app");
  assert.equal(c?.error, undefined, "the compaction succeeds");
  assert.ok(c!.after!.packs < PACK_LIMIT / 4, `the packs are rolled up (${c!.after!.packs} left)`);
  assert.equal((await git.git(["cat-file", "-e", `${commits.at(-1)}^{commit}`])).code, 0, "a commit no ref reaches stays");
  assert.equal((await git.git(["rev-list", "--count", "refs/heads/main"])).stdout.trim(), String(commits.length - 1), "the history stays whole");
  assert.equal((await git.git(["commit-graph", "verify"])).code, 0, "a commit graph is written");
  assert.equal(await compactClone(root, "app"), null, "a compacted clone is left alone");

  // A failure is recorded in the clone and not retried until its backoff has passed, also by another process.
  const second = await manyPacks(PACK_LIMIT + 2);
  await writeFile(join(second.git.dir, "gc.pid"), "999999 some-other-host\n");
  const failing: Exec = async (cmd, args, o) => (args.includes("repack") ? { code: 1, stdout: "", stderr: "fatal: out of space" } : exec(cmd, args, o));
  let now = Date.now();
  const failed = await compactClone(second.root, "app", { run: failing, now: () => now });
  assert.match(failed?.error ?? "", /out of space/, "the failure is reported");
  assert.equal(await compactClone(second.root, "app", { now: () => now }), null, "not tried again within the backoff");
  now += COMPACT_BACKOFF_MS + 1;
  const retried = await compactClone(second.root, "app", { now: () => now });
  assert.ok(retried && !retried.error && retried.after!.packs < before.packs, "tried again once the backoff has passed");
  assert.equal(await stat(join(second.git.dir, "gc.pid")).then(() => true, () => false), false, "a gc.pid left by a gc long gone is removed");
});
