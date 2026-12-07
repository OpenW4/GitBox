// The dashboard's brandings (src/dash/branding.ts): what a build step makes of a Vite build, what its check refuses, and
// what the server's own pages show for a neutral build.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { applyBranding, BRANDINGS, checkBranding, readBranding } from "../src/dash/branding.ts";
import { ConfigError, loadConfig } from "../src/dash/server/config.ts";
import { plainPage, previewTags, useBranding } from "../src/dash/server/util.ts";
import { SCRATCH } from "./scratch.ts";

const NEUTRAL_PUBLIC = join(import.meta.dirname, "..", "web", "public-neutral");
const ARTCRAFT_DRAWING = `"M104.28,49.49L81.55,0h-31.23Z"`;
const AUTOCRAFT_DRAWING = `"M9.5 24 16 8l6.5 16M12.2 18h7.6"`;
mkdirSync(SCRATCH, { recursive: true });
let n = 0;

/** A Vite build as web/ makes it: web/public's ArtCraft files, index.html with their links, and a bundle drawing `mark`. */
function viteBuild(mark: string): string {
  const dist = mkdtempSync(join(SCRATCH, `dist-${n++}-`));
  mkdirSync(join(dist, "assets"));
  writeFileSync(join(dist, "index.html"), `<!doctype html><html><head><title>AutoCraft</title>
<link rel="icon" type="image/svg+xml" href="/artcraft-mark.svg" />
<link rel="apple-touch-icon" href="/artcraft-mark.png" />
<script type="module" src="/assets/index-a1.js"></script></head><body><div id="root"></div></body></html>`);
  writeFileSync(join(dist, "artcraft-mark.svg"), "<svg/>");
  writeFileSync(join(dist, "artcraft-mark.png"), "png");
  writeFileSync(join(dist, "assets", "index-a1.js"), `const d=${mark};`);
  return dist;
}

const filesOf = (dir: string): string[] => readdirSync(dir, { recursive: true, encoding: "utf8" });

describe("build step", () => {
  test("a branded build keeps the ArtCraft files and passes", () => {
    const dist = viteBuild(ARTCRAFT_DRAWING);
    applyBranding(dist, BRANDINGS.artcraft, NEUTRAL_PUBLIC);
    assert.deepEqual(checkBranding(dist), []);
    assert.equal(readBranding(dist).name, "artcraft");
    assert.ok(filesOf(dist).includes("artcraft-mark.png"));
  });

  test("a neutral build loses every ArtCraft file and link, gets working icon links and passes", () => {
    const dist = viteBuild(AUTOCRAFT_DRAWING);
    applyBranding(dist, BRANDINGS.neutral, NEUTRAL_PUBLIC);
    assert.deepEqual(checkBranding(dist), []);
    assert.equal(readBranding(dist).name, "neutral");
    assert.ok(filesOf(dist).every((f) => !/artcraft/i.test(f)), filesOf(dist).join(", "));
    const html = readFileSync(join(dist, "index.html"), "utf8");
    assert.ok(!/artcraft/i.test(html), html);
    const icons = [...html.matchAll(/<link rel="icon"[^>]*href="([^"]+)"/g)].map((m) => m[1]!);
    assert.ok(icons.length > 0, html);
    for (const href of icons) assert.ok(existsSync(join(dist, href)), href);
  });

  test("the check refuses a neutral build that still holds the ArtCraft mark", () => {
    // The bundle was built without VITE_BRANDING=neutral.
    const branded = viteBuild(ARTCRAFT_DRAWING);
    applyBranding(branded, BRANDINGS.neutral, NEUTRAL_PUBLIC);
    assert.ok(checkBranding(branded).some((p) => p.includes("index-a1.js")));
    // A file left behind under another name.
    const planted = viteBuild(AUTOCRAFT_DRAWING);
    applyBranding(planted, BRANDINGS.neutral, NEUTRAL_PUBLIC);
    writeFileSync(join(planted, "assets", "artcraft-mark-x1.png"), "png");
    assert.ok(checkBranding(planted).some((p) => p.includes("artcraft-mark-x1.png")));
  });

  test("the check refuses an icon link to a file the build lacks, and a branded build without the ArtCraft mark", () => {
    const dist = viteBuild(AUTOCRAFT_DRAWING);
    applyBranding(dist, BRANDINGS.neutral, NEUTRAL_PUBLIC);
    const index = join(dist, "index.html");
    writeFileSync(index, readFileSync(index, "utf8").replace("</head>", `<link rel="apple-touch-icon" href="/touch.png"></head>`));
    assert.ok(checkBranding(dist).some((p) => p.includes("/touch.png")));
    const mismatched = viteBuild(AUTOCRAFT_DRAWING);
    applyBranding(mismatched, BRANDINGS.artcraft, NEUTRAL_PUBLIC);
    assert.notDeepEqual(checkBranding(mismatched), []);
  });
});

describe("the server's branding", () => {
  after(() => useBranding(BRANDINGS.artcraft));

  test("a build without a record is branded; a record of no branding stops the server's config", () => {
    const dist = mkdtempSync(join(SCRATCH, "dist-"));
    assert.equal(readBranding(dist).name, "artcraft");
    writeFileSync(join(dist, "branding.json"), JSON.stringify({ branding: "acme" }));
    assert.throws(() => readBranding(dist));
    const env = { AUTOCRAFT_DEV_AUTH: "1", AUTOCRAFT_LISTEN: "127.0.0.1:0", AUTOCRAFT_DB: join(dist, "x.db"), AUTOCRAFT_WEB_DIST: dist };
    assert.throws(() => loadConfig(env), ConfigError);
    writeFileSync(join(dist, "branding.json"), JSON.stringify({ branding: "neutral" }));
    assert.equal(loadConfig(env).branding.name, "neutral");
  });

  test("a neutral server's pages and link previews name no ArtCraft file", () => {
    useBranding(BRANDINGS.neutral);
    const page = plainPage("n", "Sign in", "<p>x</p>", previewTags("https://dash.example", "/items"));
    assert.ok(!/artcraft/i.test(page), page);
    assert.ok(page.includes(`href="${BRANDINGS.neutral.icon}"`), page);
    assert.ok(page.includes(`og:title`), page);
  });
});
