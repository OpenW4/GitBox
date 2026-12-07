// Which session build commands may run on another node (workspace-move.ts movableWhy): only cargo ones whose result is their
// output and exit status, read through the shell's quoting; which warm versions such a command may move to; and what becomes
// of the files such a command writes into its tree there.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { CHANGED_SH, LOCK_SH, movableWhy, moveWarmUse, parseTreeChanges, RECEIVE_SH, treeChangeNote } from "../src/build/workspace-move.ts";
import type { WarmNode } from "../src/build/warm-status.ts";
import { SCRATCH } from "./scratch.ts";

test("cargo checks and tests move; anything else that may write into the tree, or reads unclearly, waits", () => {
  const moves = [
    "timeout 590 cargo test -p x 2>&1 | tail -30",
    "cargo test 2>&1; echo exit=$?",
    "cargo check 2>&1|grep -E 'error|warning'",
    'grep -E "a|b" Cargo.toml && cargo check',
    "grep -nE '^(<<<<<<<|>>>>>>>)' src/lib.rs || cargo clippy --workspace -- -D warnings",
    "cargo fmt --check && cargo clippy",
    "cargo fmt --all -- --check",
    "env RUST_LOG=debug timeout -k 10 5m nice -n 5 cargo nextest run",
    "time cargo test >/dev/null 2>&1",
    "cd crates/a && RUST_BACKTRACE=1 cargo test -- --nocapture",
    "cat Cargo.toml; ls crates; cargo check 2>/dev/null; sed -n '1,40p' src/lib.rs | sort | uniq -c",
    "command cargo test",
    "cargo test 2>&1; echo exit=$? ${PIPESTATUS[0]}",
    "RUSTFLAGS='-D warnings' cargo check | sort -k2,2n -t: | uniq -c",
  ];
  for (const c of moves) assert.equal(movableWhy(c), null, c);
  const waits: [string, RegExp][] = [
    ["cargo test > /work/out.log", /redirects/],
    ["cargo test 2>err.txt", /redirects/],
    ["sed -i 's/a/b/' src/lib.rs && cargo test", /sed -i/],
    ["sed 's/a/b/w out' src/lib.rs; cargo test", /sed script/],
    ["cargo fmt && cargo test", /without --check/],
    ["cargo check $(echo --workspace)", /nested command/],
    ['cargo check "$(cat flags)"', /nested command/],
    ["grep 'unbalanced && cargo test", /quoting/],
    ["cargo test & sleep 1", /background/],
    ["INSTA_UPDATE=always cargo test", /INSTA_UPDATE/],
    ["env INSTA_UPDATE=always cargo test", /INSTA_UPDATE/],
    ["timeout --weird 5 cargo test", /timeout/],
    ["cargo test | sort -o out.txt", /sort -o/],
    ["git log -3 && cargo check", /may write into the tree/],
    ["cargo test | tee log.txt", /may write into the tree/],
    ["(cd a && cargo test)", /quoting/],
    ["cargo build", /not a check/],
    ["grep -r foo src", /no cargo/],
    ["cargo test | sort --out=x", /sort --out=x is not understood/],
    ["cargo test | sort --compress-program=sh", /not understood/],
    ["cargo check {--target-dir=src/t,-q}", /expands/],
    ["cargo check $X", /expands/],
    ["X=--target-dir=src/t; cargo check", /X may change/],
    ["cargo test -- {--bless,}", /expands/],
    ["sed -n $p src/lib.rs; cargo test", /expands/],
    ["timeout -s $S 5 cargo test", /expands/],
    ["cargo test | uniq -- in -out", /output file/],
    ["PATH=/tmp/x:$PATH cargo test", /PATH may change/],
    ["RUSTC_WRAPPER=sccache cargo check", /RUSTC_WRAPPER/],
    ["RUSTFLAGS='--emit=asm' cargo check", /RUSTFLAGS/],
    ["cargo check --config 'build.target-dir=\"t\"'", /--config/],
  ];
  for (const [c, why] of waits) assert.match(movableWhy(c) ?? "moves", why, c);
});

test("a warm version from another Cargo.lock still serves a moved command, after one from the tree's own lock", () => {
  const lock = "a".repeat(64);
  const node = (cargoLock: string | null): WarmNode => ({
    node: "node-b", fsUsedPct: 10, commit: "b".repeat(40), stored: 0, bytes: 1e9, image: "toolchain:test", envHash: "env", synced: 0, cargoLock,
  });
  const inputs = { target: "pvc" as const, key: "app", image: "toolchain:test", envHash: "env", checkout: "/home/runner/_work/app/app", memoryLimitBytes: 0, memoryRoomBytes: null, nodeMaxBytes: null };
  assert.equal(moveWarmUse(node(lock), lock, inputs).use?.sameLock, true);
  assert.equal(moveWarmUse(node("c".repeat(64)), lock, inputs).use?.sameLock, false);
  assert.equal(moveWarmUse(node(null), lock, inputs).use?.sameLock, false);
  assert.match(moveWarmUse(node(lock), lock, { ...inputs, envHash: "other" }).why ?? "", /another CI env/);
});

// What a moved command wrote into its tree (workspace-move.ts treeNote): Cargo.lock comes back when the workspace's is still
// the snapshot's, and the other files are named in the call's output, since they stay on the other node.
const sh = (script: string, args: string[], stdin = "", cwd?: string) => {
  const r = spawnSync("sh", ["-c", script, "sh", ...args], { input: stdin, cwd });
  return { code: r.status, out: r.stdout };
};
const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");

test("the changed files of a moved tree are read whole, the target left out, and named in a note with Cargo.lock's fate", () => {
  const lock = "a".repeat(64), was = "b".repeat(64);
  const out = Buffer.from(`lock ${lock}\nwas ${was}\nstatus ok\n M Cargo.lock\0 M src/lib.rs\0?? tests/snapshots/x.snap.new\0?? golden/a b.txt\0?? target/debug/out\0`);
  const c = parseTreeChanges(out)!;
  assert.deepEqual(c, { lock, was, files: ["Cargo.lock", "src/lib.rs", "tests/snapshots/x.snap.new", "golden/a b.txt"], more: false });
  // Output cut off mid-entry keeps the whole entries and says there are more.
  const cut = parseTreeChanges(out.subarray(0, out.indexOf("golden") + 3), true)!;
  assert.deepEqual([cut.files, cut.more], [["Cargo.lock", "src/lib.rs", "tests/snapshots/x.snap.new"], true]);
  assert.deepEqual(parseTreeChanges(Buffer.from("lock -\nwas -\nstatus none\n")), { lock: null, was: null, files: null, more: false });
  assert.equal(parseTreeChanges(Buffer.from("sh: git: not found\n")), null);

  const copied = treeChangeNote({ node: "node-b", files: c.files, more: false, lock: "copied" });
  assert.match(copied, /node-b/);
  assert.ok(copied.includes("tests/snapshots/x.snap.new") && copied.includes("golden/a b.txt"), copied);
  assert.match(copied, /Cargo\.lock: .*copied back/);
  assert.ok(!copied.includes("Cargo.lock,") && !copied.includes(", Cargo.lock"), "a copied Cargo.lock is not among the files that stay there");
  const refused = treeChangeNote({ node: "node-b", files: ["Cargo.lock"], more: false, lock: "changed" });
  assert.match(refused, /not copied back.*workspace's Cargo\.lock changed/);
  assert.doesNotMatch(refused, /stay there/);
  assert.equal(treeChangeNote({ node: "node-b", files: [], more: false, lock: null }), "", "no note when nothing changed");
  assert.match(treeChangeNote({ node: "node-b", files: null, more: false, lock: null, why: "exit 3:\nfatal: bad index" }), /could not be read \(exit 3: fatal: bad index\)/);
  const many = treeChangeNote({ node: "node-b", files: Array.from({ length: 50 }, (_, i) => `f${i}.snap.new`), more: false, lock: null });
  assert.ok(many.includes("f0.snap.new") && !many.includes("f49.snap.new") && /and \d+ more/.test(many), many);
});

test("a rewritten Cargo.lock is copied into the workspace only while it is still the snapshot's, whole, keeping its mode", () => {
  const dir = mkdtempSync(join(SCRATCH, "move-lock-"));
  const tree = join(dir, "tree"), locks = join(dir, "locks");
  mkdirSync(join(tree, ".git"), { recursive: true });
  const f = join(tree, "Cargo.lock");
  const put = (want: string, next: string, stdin = next) => sh(LOCK_SH, [f, want, sha(next), locks], stdin);
  writeFileSync(f, "old lock\n");
  chmodSync(f, 0o440);
  // A cut-off copy replaces nothing.
  assert.notEqual(put(sha("old lock\n"), "new lock\n", "new").code, 0);
  assert.equal(readFileSync(f, "utf8"), "old lock\n");
  const copy = put(sha("old lock\n"), "new lock\n");
  assert.equal(copy.code, 0);
  assert.match(copy.out.toString(), /^lock copied$/m);
  assert.equal(readFileSync(f, "utf8"), "new lock\n");
  assert.equal(statSync(f).mode & 0o777, 0o440, "its mode is kept, a read-only one too");
  // The session changed it since the snapshot: it stays.
  chmodSync(f, 0o640);
  writeFileSync(f, "the session's lock\n");
  assert.match(put(sha("old lock\n"), "cargo's lock\n").out.toString(), /^lock changed$/m);
  assert.equal(readFileSync(f, "utf8"), "the session's lock\n");
  // A tree that had none gets cargo's.
  rmSync(f);
  assert.match(put("-", "first lock\n").out.toString(), /^lock copied$/m);
  assert.equal(readFileSync(f, "utf8"), "first lock\n");
  assert.deepEqual([readdirSync(tree).sort(), readdirSync(join(tree, ".git"))], [[".git", "Cargo.lock"], []], "no temporary file is left");
});

test("CHANGED_SH reads a moved tree against the snapshot it came as: Cargo.lock's hash then and now, and the files written since", () => {
  const dir = mkdtempSync(join(SCRATCH, "move-changed-"));
  const from = join(dir, "from"), vol = join(dir, "vol");
  mkdirSync(join(from, "src"), { recursive: true });
  mkdirSync(vol);
  writeFileSync(join(from, "src/Cargo.lock"), "version = 3\n");
  writeFileSync(join(from, "src/lib.rs"), "fn a() {}\n");
  // Ignored, but sent because the session's index tracks it.
  writeFileSync(join(from, "src/.gitignore"), "*.golden\nout/\n");
  writeFileSync(join(from, "src/kept.golden"), "before\n");
  const tar = spawnSync("tar", ["-c", "-f", "-", "-C", from, "src"]).stdout;
  assert.equal(spawnSync("sh", ["-c", RECEIVE_SH, "receive", vol], { input: tar }).status, 0);
  writeFileSync(join(vol, "src/Cargo.lock"), "version = 3\n# rewritten\n");
  writeFileSync(join(vol, "src/x.snap.new"), "pending\n");
  writeFileSync(join(vol, "src/kept.golden"), "after\n");
  writeFileSync(join(vol, "src/new.golden"), "written\n");
  mkdirSync(join(vol, "src/out"));
  writeFileSync(join(vol, "src/out/report"), "written\n");
  mkdirSync(join(vol, "src/target/debug"), { recursive: true });
  writeFileSync(join(vol, "src/target/debug/out"), "build\n");
  const r = sh(CHANGED_SH, [vol]);
  assert.equal(r.code, 0, r.out.toString());
  const c = parseTreeChanges(r.out)!;
  assert.equal(c.was, sha("version = 3\n"));
  assert.notEqual(c.lock, c.was, "the lock's change shows in its hash");
  const files = c.files ?? [];
  assert.ok(files.includes("x.snap.new") && files.includes("Cargo.lock"), JSON.stringify(c.files));
  assert.ok(["kept.golden", "new.golden", "out/"].every((x) => files.includes(x)), `ignored files are named too: ${JSON.stringify(c.files)}`);
  assert.ok(!files.includes("lib.rs") && !files.some((x) => x.startsWith("target")), JSON.stringify(c.files));
});
