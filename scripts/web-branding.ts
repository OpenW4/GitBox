// Web build step, after `vite build`: makes web/dist a build of the branding VITE_BRANDING names (unset: artcraft, the
// ArtCraft mark; neutral: the AutoCraft mark and no ArtCraft file), records it in dist/branding.json and checks the result
// (src/dash/branding.ts). Run it after `pnpm -C web build` with the same VITE_BRANDING as the bundle; the image's web stage
// does. A branded build without it stays as before and counts as artcraft.
//
//   VITE_BRANDING=neutral node scripts/web-branding.ts <dist>
//
// Exits 1 with one line per problem when the build is not right for its branding.
import { fileURLToPath } from "node:url";
import { applyBranding, checkBranding, parseBranding } from "../src/dash/branding.ts";

const [dist] = process.argv.slice(2);
if (!dist) {
  console.error("usage: VITE_BRANDING=artcraft|neutral node scripts/web-branding.ts <dist>");
  process.exit(2);
}
try {
  const b = parseBranding(process.env.VITE_BRANDING);
  applyBranding(dist, b, fileURLToPath(new URL("../web/public-neutral", import.meta.url)));
  const problems = checkBranding(dist);
  for (const p of problems) console.error(`web branding: ${p}`);
  if (problems.length) process.exit(1);
  console.log(`web branding: ${b.name}`);
} catch (e) {
  console.error(`web branding: ${(e as Error).message}`);
  process.exit(1);
}
