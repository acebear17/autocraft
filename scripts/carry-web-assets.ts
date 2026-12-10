// Image build step (deploy/container/Dockerfile): adds the hashed /assets/ files of the previously published image to
// the new build's web/dist/assets, so that during and after a rollout every dashboard pod serves the chunks of every
// recent build: a page loaded from one build asks any pod for its own chunks.
//
//   node scripts/carry-web-assets.ts <new web dir> <previous web dir>
//
// Each web dir holds dist/ (dist/assets/ the hashed files) and assets-manifest.json, which records for every file in
// dist/assets when a build first and last contained it. A carried file is kept while its last build is at most
// KEEP_DAYS old. Only files under dist/assets/ are copied; the new build's index.html and every file of the same name
// in the new build stay as built. A missing previous dir (first build, or no previous image) carries nothing.
//
// Files carry only between builds of one branding (dist/branding.json, src/dash/branding.ts; none: artcraft, as every
// image before the record was branded), so a branded predecessor never puts the ArtCraft mark into a neutral image. A
// previous image of another branding, or one whose record cannot be read, carries nothing and its dates are not kept.
import { copyFileSync, existsSync, lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const KEEP_DAYS = 7;
const NAME = /^[\w.-]+$/;

type Seen = { firstSeen: string; lastSeen: string };
type Branding = "artcraft" | "neutral";
type Manifest = { keepDays: number; files: Record<string, Seen> };

const [next, previous] = process.argv.slice(2);
if (!next || !previous) {
  console.error("usage: node scripts/carry-web-assets.ts <new web dir> <previous web dir>");
  process.exit(2);
}

/** The regular files in `dir` with plain names; none when it does not exist. */
function files(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((n) => NAME.test(n) && lstatSync(join(dir, n)).isFile());
}

function readManifest(path: string): Record<string, Seen> {
  try {
    const m = JSON.parse(readFileSync(path, "utf8")) as Partial<Manifest>;
    const out: Record<string, Seen> = {};
    for (const [n, s] of Object.entries(m.files ?? {})) {
      if (typeof s?.firstSeen === "string" && typeof s.lastSeen === "string" && !Number.isNaN(Date.parse(s.lastSeen))) out[n] = s;
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * The branding the build in `webDir` records; artcraft without a record, null when the record cannot be read or names no
 * branding. Read here rather than through src/dash/branding.ts: the image's carry-over stage runs this file on its own.
 */
function brandingOf(webDir: string): Branding | null {
  const path = join(webDir, "dist", "branding.json");
  if (!existsSync(path)) return "artcraft";
  try {
    const name = (JSON.parse(readFileSync(path, "utf8")) as { branding?: unknown } | null)?.branding;
    return name === "artcraft" || name === "neutral" ? name : null;
  } catch {
    return null;
  }
}

const nextBranding = brandingOf(next);
if (!nextBranding) {
  console.error(`${join(next, "dist", "branding.json")} names no branding (artcraft or neutral)`);
  process.exit(1);
}
const prevBranding = existsSync(previous) ? brandingOf(previous) : nextBranding;
const sameBranding = prevBranding === nextBranding;
if (!sameBranding) console.log(`web assets: previous image is ${prevBranding ?? "of an unreadable branding"}, this build is ${nextBranding}: nothing carried`);

const now = new Date().toISOString();
const cutoff = Date.parse(now) - KEEP_DAYS * 86_400_000;
const nextAssets = join(next, "dist", "assets");
const prevAssets = join(previous, "dist", "assets");
const before = sameBranding ? readManifest(join(previous, "assets-manifest.json")) : {};

const out: Record<string, Seen> = {};
for (const n of files(nextAssets)) out[n] = { firstSeen: before[n]?.firstSeen ?? now, lastSeen: now };
const built = Object.keys(out).length;

let carried = 0;
let dropped = 0;
for (const n of sameBranding ? files(prevAssets) : []) {
  if (out[n]) continue;
  // An image from before the manifest: its files were current when it was built, which was before now.
  const seen = before[n] ?? { firstSeen: now, lastSeen: now };
  if (Date.parse(seen.lastSeen) < cutoff) {
    dropped++;
    continue;
  }
  copyFileSync(join(prevAssets, n), join(nextAssets, n));
  out[n] = seen;
  carried++;
}

const manifest: Manifest = { keepDays: KEEP_DAYS, files: Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b))) };
writeFileSync(join(next, "assets-manifest.json"), `${JSON.stringify(manifest, null, 1)}\n`);
console.log(`web assets: ${built} built, ${carried} carried from the previous image, ${dropped} older than ${KEEP_DAYS} days dropped`);
