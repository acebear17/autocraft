// The dashboard's two brandings, picked when web/ is built (VITE_BRANDING): `artcraft`, the default, shows the ArtCraft
// mark (web/public, under LICENSE-brand.txt); `neutral` shows the AutoCraft mark (web/public-neutral) and its package holds
// no ArtCraft file or mark. The build records its branding in web/dist/branding.json (scripts/web-branding.ts), and the
// server follows the build it serves: its sign-in and error pages, link previews and session-free files.
//
// Node built-ins only: scripts/web-branding.ts runs it in the image's web stage, which has no packages of the root.
import { copyFileSync, existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type BrandingName = "artcraft" | "neutral";

export type Branding = {
  name: BrandingName;
  /** The files the build serves from the root without a session (favicon, touch icon, preview image). */
  publicFiles: readonly string[];
  /** The SVG favicon. */
  icon: string;
  /** The touch icon (a PNG); null: none. */
  touchIcon: string | null;
  /** The link-preview image (a square PNG); null: previews go without an image. */
  preview: { path: string; size: number; alt: string } | null;
};

export const BRANDINGS: Record<BrandingName, Branding> = {
  artcraft: {
    name: "artcraft",
    publicFiles: ["/artcraft-mark.svg", "/artcraft-mark.png"],
    icon: "/artcraft-mark.svg",
    touchIcon: "/artcraft-mark.png",
    preview: { path: "/artcraft-mark.png", size: 1024, alt: "ArtCraft" },
  },
  // No PNG of the AutoCraft mark yet, so no touch icon and no preview image: crawlers do not show an SVG.
  neutral: { name: "neutral", publicFiles: ["/autocraft-mark.svg"], icon: "/autocraft-mark.svg", touchIcon: null, preview: null },
};

/** Where a build records its branding, in its dist. */
export const BRANDING_FILE = "branding.json";

/** The branding a VITE_BRANDING value names: unset or empty is `artcraft`; anything but the two names throws. */
export function parseBranding(raw: string | undefined): Branding {
  if (raw === undefined || raw === "") return BRANDINGS.artcraft;
  if (raw === "artcraft" || raw === "neutral") return BRANDINGS[raw];
  throw new Error(`VITE_BRANDING must be artcraft or neutral (unset: artcraft), not ${JSON.stringify(raw)}`);
}

/** The icon links of a page in `b`. */
export function iconLinks(b: Branding): string {
  return `<link rel="icon" type="image/svg+xml" href="${b.icon}">${b.touchIcon ? `<link rel="apple-touch-icon" href="${b.touchIcon}">` : ""}`;
}

/**
 * The branding the build in `webDist` records. No record is `artcraft`: builds from before the record, and a missing build,
 * are branded. Throws when the record cannot be read or names no branding.
 */
export function readBranding(webDist: string): Branding {
  const path = join(webDist, BRANDING_FILE);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return BRANDINGS.artcraft;
    throw new Error(`${path}: ${(e as Error).message}`);
  }
  let name: unknown;
  try {
    name = (JSON.parse(text) as { branding?: unknown } | null)?.branding;
  } catch {
    throw new Error(`${path} is not JSON`);
  }
  if (name !== "artcraft" && name !== "neutral") throw new Error(`${path} names no branding (artcraft or neutral): ${JSON.stringify(name ?? null)}`);
  return BRANDINGS[name];
}

/** A link tag whose rel names an icon (icon, shortcut icon, apple-touch-icon, ...), with any attribute order and either quote. */
const ICON_LINK = /<link(?=\s)(?=[^>]*\srel\s*=\s*(?:"[^"]*\bicon\b[^"]*"|'[^']*\bicon\b[^']*'|icon(?=[\s/>])))[^>]*>\s*/gi;

/**
 * Makes the fresh Vite build in `dist` a build of `b`. Vite copies web/public, the ArtCraft files, into every build, so a
 * neutral build loses them, gets the files of its `publicFiles` from `neutralPublic` (web/public-neutral) and its own icon
 * links in index.html. A run that throws changes nothing.
 * Both record their branding.
 */
export function applyBranding(dist: string, b: Branding, neutralPublic: string): void {
  if (b.name === "neutral") {
    // Everything that can refuse comes before the first change, so a refused run leaves the dist as it was.
    const index = join(dist, "index.html");
    const html = readFileSync(index, "utf8").replace(ICON_LINK, "");
    if (!html.includes("</head>")) throw new Error(`${index} has no </head>`);
    for (const f of b.publicFiles) if (!existsSync(join(neutralPublic, f))) throw new Error(`${join(neutralPublic, f)} is missing`);
    for (const f of BRANDINGS.artcraft.publicFiles) rmSync(join(dist, f), { force: true });
    for (const f of b.publicFiles) copyFileSync(join(neutralPublic, f), join(dist, f));
    writeFileSync(index, html.replace("</head>", `${iconLinks(b)}\n</head>`));
  }
  writeFileSync(join(dist, BRANDING_FILE), `${JSON.stringify({ branding: b.name })}\n`);
}

/** Text only the ArtCraft mark's files and drawing carry: its file names and the start of its path. */
const ARTCRAFT_MARKS = ["artcraft-mark", "M104.28,49.49"];

/** Every file under `dir`, as paths relative to it with a leading slash. */
function walk(dir: string, rel = ""): string[] {
  return readdirSync(join(dir, rel), { withFileTypes: true }).flatMap((e) => {
    const p = `${rel}/${e.name}`;
    return e.isDirectory() ? walk(dir, p) : e.isFile() ? [p] : [];
  });
}

/**
 * What is wrong with the build in `dist` for the branding it records, one line each; none when it is right. Every icon link
 * of index.html names a file of the build, and the build holds its branding's public files. A branded build carries the
 * ArtCraft mark in its scripts; a neutral one has no ArtCraft file and no file that names or draws the mark.
 */
export function checkBranding(dist: string): string[] {
  let b: Branding;
  try {
    b = readBranding(dist);
  } catch (e) {
    return [(e as Error).message];
  }
  if (!existsSync(join(dist, "index.html"))) return [`${dist}/index.html is missing`];
  const problems: string[] = [];
  const files = walk(dist);
  const has = (f: string) => files.includes(f) && statSync(join(dist, f)).size > 0;
  const html = readFileSync(join(dist, "index.html"), "utf8");
  for (const [link] of html.matchAll(ICON_LINK)) {
    const m = /\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(link);
    const href = m?.[1] ?? m?.[2] ?? m?.[3] ?? "";
    if (!href.startsWith("data:") && !has(href)) problems.push(`index.html links ${href || "an icon without href"}, which the build does not have`);
  }
  for (const f of b.publicFiles) if (!has(f)) problems.push(`${f} is missing`);
  if (b.name === "artcraft") {
    const scripts = files.filter((f) => f.startsWith("/assets/") && f.endsWith(".js"));
    if (!scripts.some((f) => readFileSync(join(dist, f), "latin1").includes(ARTCRAFT_MARKS[1]!))) problems.push("no script draws the ArtCraft mark: was the bundle built with VITE_BRANDING=neutral?");
  } else {
    for (const f of files) {
      if (/artcraft/i.test(f)) problems.push(`${f}: an ArtCraft file in a neutral build`);
      const text = readFileSync(join(dist, f), "latin1");
      for (const m of ARTCRAFT_MARKS) if (text.includes(m)) problems.push(`${f} holds "${m}", the ArtCraft mark, in a neutral build`);
    }
  }
  return problems;
}
