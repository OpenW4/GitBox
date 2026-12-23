// A repo's key (`repos.name`) is not its GitHub name: after a rename the row keeps its key and `gh_name` holds the new name.
// So src/ never joins an owner it looked up for a key with the key itself; GitHub names come from slugOf, ghRepo or ghNameOf.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const HAND_BUILT: RegExp[] = [
  // `${ownerOf(repo)}/${repo}`, `${knownOwner(r) ?? "?"}/${r}`: an owner lookup joined with anything but ghNameOf.
  /\$\{\s*(?:ownerOf|knownOwner)\([^)]*\)[^}]*\}\/\$\{(?!\s*ghNameOf\()/,
  // fetchCommit(ownerOf(repo), repo, ...), { owner: ownerOf(repo), name: repo } and { owner: ownerOf(name), name }.
  /\b(?:ownerOf|knownOwner)\(([\w.]+)\),\s*(?:name:\s*)?\1\b/,
  // gh api graphql -f owner=${ownerOf(repo)} -f name=${repo}
  /owner=\$\{(?:ownerOf|knownOwner)\(([\w.]+)\)\}`,\s*"-f",\s*`name=\$\{\1\}/,
];

// owners.ts builds the slugs. Sync and webhook reads (mirror.ts, github/webhooks.ts) are counted per file: no new site joins them.
const ALLOWED: Record<string, number> = { "owners.ts": Infinity };

test("src never builds a GitHub owner/name from a repo key by hand", () => {
  for (const bad of ["`https://github.com/${ownerOf(repo)}/${repo}.git`", "git.fetchCommit(ownerOf(repo), repo, sha)", "{ owner: ownerOf(pr.repo), name: pr.repo, number }", "{ owner: ownerOf(name), name, first }", "`${knownOwner(r) ?? \"?\"}/${r}`"]) {
    assert.ok(HAND_BUILT.some((re) => re.test(bad)), `the check sees ${bad}`);
  }
  for (const good of ["`https://github.com/${slugOf(repo)}.git`", "git.fetchCommit(ownerOf(repo), ghNameOf(repo), sha)", "`${ownerOf(repo)}/${ghNameOf(repo)}`"]) {
    assert.ok(!HAND_BUILT.some((re) => re.test(good)), `the check passes ${good}`);
  }
  const root = new URL("../src", import.meta.url).pathname;
  const found: string[] = [];
  const count = new Map<string, number>();
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (p.endsWith(".ts")) {
        const rel = p.slice(root.length + 1);
        readFileSync(p, "utf8").split("\n").forEach((line, i) => {
          if (!HAND_BUILT.some((re) => re.test(line))) return;
          count.set(rel, (count.get(rel) ?? 0) + 1);
          if (count.get(rel)! > (ALLOWED[rel] ?? 0)) found.push(`${rel}:${i + 1}: ${line.trim().slice(0, 160)}`);
        });
      }
    }
  };
  walk(root);
  assert.deepEqual(found, [], "use slugOf, ghRepo or ghNameOf (src/owners.ts)");
});
