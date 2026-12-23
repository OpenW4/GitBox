// Links to decisions in old comments and bookmarks open the item their id names.
import assert from "node:assert/strict";
import { test } from "node:test";
import { decisionItem, oldLinkRepoOf, setRepoOwners } from "../web/src/lib/links.ts";

test("a decision id names its item, a duplicate group its lowest item, and anything else none", () => {
  for (const id of ["photocraft#4127:scope", "photocraft#4127:merge@9f3a1c2", "photocraft#4127:merge@9f3a1c2~replaced-flip-1", "photocraft:dupegroup:4127"])
    assert.deepEqual(decisionItem(id), { repo: "photocraft", number: 4127 }, id);
  for (const id of ["batch-pdfcraft-91", "photocraft:finding:7:security", "", "photocraft#x"]) assert.equal(decisionItem(id), null, id);
});

test("an old bare link names the repo whose key it is, whoever owns it, else the home owner's repo of that name", () => {
  setRepoOwners({
    home: "home-org",
    owners: { photocraft: "home-org", mailcraft: "other-org", "other-org+photocraft": "other-org", "home-org+notecraft": "home-org", notecraft: "other-org" },
    slugs: { photocraft: "home-org/photocraft", mailcraft: "other-org/mailcraft", "other-org+photocraft": "other-org/photocraft", "home-org+notecraft": "home-org/notecraft", notecraft: "other-org/notecraft" },
  });
  assert.equal(oldLinkRepoOf("mailcraft"), "mailcraft");
  assert.equal(oldLinkRepoOf("photocraft"), "photocraft");
  // Old links were written with keys: `notecraft` was other-org's before home-org tracked its own notecraft.
  assert.equal(oldLinkRepoOf("notecraft"), "notecraft");
  assert.equal(oldLinkRepoOf("PhotoCraft"), "photocraft");
  assert.equal(oldLinkRepoOf("nothing"), null);
});
