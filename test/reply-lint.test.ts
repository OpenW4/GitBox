// Reply lint and the fix turn: problems of a parsed reply go back to the model as one follow-up message on the same
// session; what is still wrong afterwards falls back to leaving the text out. Model and Jev calls are fakes.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { SCRATCH } from "./scratch.ts";
import { setWorkspace } from "../src/classify/run.ts";
import { quotesReference, referenceHashesReady, referenceProblems, type SemanticDeps } from "../src/reference-lint.ts";
import { buildShingleFile } from "../src/reference-shingles.ts";
import { shinglesPath } from "../src/data/external/index.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "reply-lint-"));
process.env.AUTOCRAFT_DB = join(dir, "data", "t.db");
process.env.AUTOCRAFT_CLAUDE_BIN = "/bin/true";
process.env.AUTOCRAFT_CHECKOUT_DIR = join(dir, "checkouts");
process.env.AUTOCRAFT_CLAUDE_CWD = join(dir, "cwd");
process.env.AUTOCRAFT_DIFF_CACHE = join(dir, "diffs");
mkdirSync(join(dir, "data", "reference", "app"), { recursive: true });
const REFERENCE_TEXT = "To resize a picture hold the shift key while you drag any corner handle of the picture and release the mouse button when the preview shows the size you want";
writeFileSync(join(dir, "data", "reference", "app", "p0001.txt"), `Chapter one\n${REFERENCE_TEXT}\nMore text here.\n`);
setWorkspace(async () => []);
const checkout = join(dir, "co");
mkdirSync(checkout);



/** Answers the k-th call with replies[k]; every result carries a session id. */


describe("review.opus lint", () => {









});

describe("semantic reference check", () => {
  const deps = (jev: number | null, haiku: boolean | null, usable = true) => {
    const calls = { jev: 0, haiku: 0 };
    const d: SemanticDeps = { async jev() { calls.jev++; return jev; }, async haiku() { calls.haiku++; return haiku; }, jevUsable: async () => usable };
    return { d, calls };
  };
});

describe("lint survives a failing model check", () => {
  const ref = join(dir, "data", "reference", "app");
  const quote = REFERENCE_TEXT.split(" ").slice(0, 13).join(" ");
});

describe("verbatim reference check", () => {
  const ref = join(dir, "data", "reference", "app");
  test("a passage of the reference pages counts, whatever the case and spacing", async () => {
    buildShingleFile(ref, shinglesPath("app"));
    const run = REFERENCE_TEXT.split(" ").slice(3, 15).join("  ").toUpperCase();
    assert.equal(await quotesReference(`The text says: ${run}, and more.`, ref), true);
    assert.equal(await quotesReference(REFERENCE_TEXT.split(" ").slice(3, 14).join(" "), ref), true, "11 words of a page are a quote");
    assert.equal(await quotesReference(REFERENCE_TEXT.split(" ").slice(3, 7).join(" "), ref), false, "4 words are not");
    assert.equal(await quotesReference("Hold shift and drag a corner to resize it, then let go of the mouse.", ref), false);
  });

  test("without stored hashes the quote check is skipped, the pages are not read on the calling thread, and a worker builds them", async () => {
    const root = join(dir, "data", "reference"), cold = join(root, "cold");
    const page = (at: string): void => { mkdirSync(at, { recursive: true }); writeFileSync(join(at, "p0001.txt"), `Chapter one\n${REFERENCE_TEXT}\n`); };
    page(cold);
    const quote = { field: "summary", text: REFERENCE_TEXT.split(" ").slice(0, 13).join(" ") };
    const leak = { field: "findings.0.detail", text: "See /reference/p0001.txt for this." };
    const fields = async () => (await referenceProblems([quote, leak], cold)).map((p) => p.field);
    assert.ok(!existsSync(shinglesPath("cold")));
    // A synchronous read of the pages would have found the quote here.
    assert.deepEqual(await fields(), [leak.field], "the folder-name check still runs; the quote check waits for the stored hashes");
    await referenceHashesReady(cold);
    assert.ok(existsSync(shinglesPath("cold")), "the worker thread wrote the hash file");
    assert.deepEqual(await fields(), [quote.field, leak.field]);

    // A folder renamed into place, as an import does, makes the stored hashes stale: they are not trusted, and are built again.
    const next = join(root, ".import-cold");
    page(next);
    rmSync(cold, { recursive: true });
    renameSync(next, cold);
    assert.deepEqual(await fields(), [leak.field]);
    await referenceHashesReady(cold);
    assert.deepEqual(await fields(), [quote.field, leak.field]);
  });
});

describe("conversation.turn lint", () => {
});
