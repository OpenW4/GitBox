// A PR's landing (src/data/landing, PrFacts.landing): the fact drops a refusal that no longer holds.
import assert from "node:assert/strict";
import { test } from "node:test";
import { landingOf } from "../src/item/facts.ts";

const at = (min: number) => `2026-11-30T10:${String(min).padStart(2, "0")}:00.000Z`;

test("a refused push keeps the landing on AutoCraft's side only while the fork allows no edits and no reset came after it", () => {
  const refused = { refusal: { why: "push-denied" as const, detail: "edits off", at: at(5) }, resolution: null };
  const on = { fork: true, editsOff: true, app: true, triesSince: null };
  assert.deepEqual(landingOf(refused, on), { to: "own-side", why: "edits-off", resolution: null });
  assert.equal(landingOf(refused, { ...on, editsOff: false }).to, "branch", "the fork allows edits again");
  assert.equal(landingOf(refused, { ...on, triesSince: at(6) }).to, "branch", "the tries were reset after the refusal");
  assert.equal(landingOf(refused, { ...on, triesSince: at(4) }).to, "own-side");
  const workflows = { refusal: { why: "fork-workflows" as const, detail: "ci.yml", at: at(5) }, resolution: null };
  assert.equal(landingOf(workflows, { ...on, editsOff: false }).why, "fork-workflows");
  assert.equal(landingOf(workflows, { ...on, app: false }).to, "branch", "the box account may push workflow changes");
  const resolved = { refusal: null, resolution: { commit: "c1", base: "b1", at: at(5) } };
  assert.equal(landingOf(resolved, { ...on, editsOff: false }).to, "own-side", "a resolution keeps the landing");
});
