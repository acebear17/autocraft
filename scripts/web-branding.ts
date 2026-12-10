// Web build step, after `vite build`: makes web/dist a build of the branding VITE_BRANDING names (unset: artcraft, the
// ArtCraft mark; neutral: the AutoCraft mark and no ArtCraft file), records it in dist/branding.json and checks the result
// (src/dash/branding.ts). Run it after `pnpm -C web build` with the same VITE_BRANDING as the bundle; the image's web stage
// does. A branded build without it stays as before and counts as artcraft.
//
//   VITE_BRANDING=neutral node scripts/web-branding.ts <dist>
//
// Exits 1 with one line per problem when the build is not right for its branding.
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { applyBranding, BRANDING_FILE, checkBranding, parseBranding } from "../src/dash/branding.ts";

const [dist] = process.argv.slice(2);
if (!dist) {
  console.error("usage: VITE_BRANDING=artcraft|neutral node scripts/web-branding.ts <dist>");
  process.exit(2);
}
try {
  const b = parseBranding(process.env.VITE_BRANDING);
  // A refused run does not leave its branding recorded: the record goes back to what it was.
  const record = join(dist, BRANDING_FILE);
  let before: string | null = null;
  try { before = readFileSync(record, "utf8"); } catch { /* no record yet */ }
  applyBranding(dist, b, fileURLToPath(new URL("../web/public-neutral", import.meta.url)));
  const problems = checkBranding(dist);
  if (problems.length) {
    if (before === null) rmSync(record, { force: true });
    else writeFileSync(record, before);
    for (const p of problems) console.error(`web branding: ${p}`);
    process.exit(1);
  }
  console.log(`web branding: ${b.name}`);
} catch (e) {
  console.error(`web branding: ${(e as Error).message}`);
  process.exit(1);
}
