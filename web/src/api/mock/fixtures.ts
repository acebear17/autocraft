// Deterministic fixture data shaped like the real craft-app backlog.
// Handles are invented GitHub-style logins; the reference apps are never named.

import type { Progress, RepoProgress, SearchHit, Tier, User } from "../types";

export const NOW = Date.parse("2026-11-02T10:40:00Z");
export const TRACKING_SINCE = "2026-10-27T08:00:00Z";

const H = 3600_000;
const D = 24 * H;

export function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4294967296;
  };
}

export const REPO_OPEN: [string, number][] = [
  ["photocraft", 3912],
  ["filmcraft", 2604],
  ["designcraft", 2388],
  ["pdfcraft", 2117],
  ["wordcraft", 1893],
  ["gridcraft", 1611],
  ["vectorcraft", 1502],
  ["artcraft", 1377],
  ["cadcraft", 1206],
  ["deckcraft", 1012],
  ["lightcraft", 903],
  ["effectcraft", 797],
  ["soundcraft", 688],
  ["craft-libs", 652],
  ["figcraft", 517],
  ["texturecraft", 421],
  ["materialcraft", 377],
  ["stencilcraft", 296],
  ["craft-launcher", 241],
  ["egui", 182],
  ["craft-i18n", 158],
  ["craft-anything", 139],
  ["artcraft-services", 117],
  ["craft-fonts", 88],
  ["winit", 71],
  ["font-preview-service", 39],
];
export const REPOS = REPO_OPEN.map(([r]) => r);
/** Repos owned by someone other than storytold. */
export const MOCK_REPO_OWNERS: Record<string, string> = { "font-preview-service": "example-org" };
/** Every mock repo's owner, as `/api/repos/owners` sends it. */
export const mockOwnerOf = (repo: string): string => MOCK_REPO_OWNERS[repo] ?? "storytold";

/** Signed-in user per mock role; pick one with `?as=` or the user menu. */
export const MOCK_USERS: Record<"operator" | "maintainer" | "viewer", User> = {
  operator: {
    login: "ochre-fox",
    role: "operator",
    writeRepos: ["photocraft", "filmcraft", "designcraft", "pdfcraft", "wordcraft", "gridcraft", "vectorcraft", "deckcraft", "craft-libs", "effectcraft"],
    runRepos: ["photocraft", "filmcraft", "designcraft", "pdfcraft", "wordcraft", "gridcraft", "vectorcraft", "deckcraft", "craft-libs", "effectcraft"],
  },
  maintainer: {
    login: "kiri-n",
    role: "maintainer",
    writeRepos: ["photocraft", "designcraft", "vectorcraft", "deckcraft", "pdfcraft", "filmcraft"],
    runRepos: ["photocraft", "designcraft", "vectorcraft", "deckcraft", "pdfcraft", "filmcraft"],
  },
  // A maintainer: runs the repos they have write access to.
  viewer: { login: "glasswing", role: "viewer", writeRepos: [], runRepos: [] },
};
export type MockRole = keyof typeof MOCK_USERS;

export const AUTHORS: [string, Tier, number, number][] = [
  ["pixel-wrangler", "whitelisted", 14, 2],
  ["larkspur-dev", "whitelisted", 31, 4],
  ["kiln-and-reed", "not", 1, 3],
  ["brushstroke42", "whitelisted", 9, 1],
  ["nadir-k", "not", 0, 0],
  ["lumen-ops", "override-allow", 3, 0],
  ["quietgrid", "whitelisted", 22, 6],
  ["ferrous-owl", "not", 2, 5],
  ["sable-ui", "whitelisted", 11, 0],
  ["okapi-codes", "not", 0, 2],
  ["rhea-m", "whitelisted", 47, 3],
  ["vt100kid", "override-deny", 0, 19],
  ["saltmarsh-ink", "not", 4, 1],
  ["moth-and-lamp", "whitelisted", 8, 2],
];

// ---------- items ----------

interface Seed {
  repo: string;
  number: number;
  title: string;
  author?: string;
  /** Set on a PR. */
  pr?: true;
}

const SEEDS: Seed[] = [
  { repo: "designcraft", number: 1484, title: "Add Hungarian spellchecking and nonstandard hyphenation", author: "rhea-m", pr: true },
  { repo: "photocraft", number: 4127, title: "Add Wave distortion filter with live preview", author: "pixel-wrangler", pr: true },
  { repo: "designcraft", number: 2210, title: "Export artboards as animated WebP", author: "lumen-ops", pr: true },
  { repo: "designcraft", number: 2007, title: "Text frames: overset text indicator stays after the frame grows", author: "onion3130", pr: true },
  { repo: "filmcraft", number: 3381, title: "Fix audio drift after 40 min of timeline playback", author: "brushstroke42", pr: true },
  { repo: "wordcraft", number: 1893, title: "Rewrite paragraph layout engine in WASM", author: "nadir-k", pr: true },
  { repo: "gridcraft", number: 1012, title: "Formula bar: recalculate on paste without the dirty flag", author: "quill-m", pr: true },
  { repo: "gridcraft", number: 977, title: "Formula bar: support array formulas entered with Ctrl+Shift+Enter", author: "quietgrid", pr: true },
  { repo: "cadcraft", number: 655, title: "Sketch constraints, dimension tool and snapping overhaul", author: "ferrous-owl", pr: true },
  { repo: "vectorcraft", number: 1402, title: "Pen tool: add curvature mode for smooth Bézier paths", author: "rhea-m", pr: true },
  { repo: "lightcraft", number: 540, title: "Default export colour space: Display P3 instead of sRGB", author: "moth-and-lamp", pr: true },
  { repo: "photocraft", number: 4133, title: "Healing brush leaves visible seams on 16-bit images", author: "okapi-codes" },
  { repo: "effectcraft", number: 811, title: "Particle emitter: add turbulence field", author: "sable-ui", pr: true },
  { repo: "soundcraft", number: 302, title: "Spectral repair tool for removing clicks and hums", author: "saltmarsh-ink", pr: true },
  { repo: "texturecraft", number: 212, title: "WIP: node graph experiments", author: "vt100kid", pr: true },
  { repo: "deckcraft", number: 760, title: "Presenter view: show next-slide thumbnail and timer", author: "larkspur-dev", pr: true },
  { repo: "texturecraft", number: 230, title: "Replace the brush engine with a shader pipeline", author: "gridlock-9" },
  { repo: "texturecraft", number: 233, title: "Add a tiling preview to the brush panel", author: "gridlock-9" },
  { repo: "filmcraft", number: 3362, title: "Show the frame counter while scrubbing", author: "larkspur-dev" },
  { repo: "designcraft", number: 2251, title: "Export artboards as animated SVG", author: "kiln-and-reed" },
  { repo: "texturecraft", number: 241, title: "Replace the swatch grid with a color wheel", author: "gridlock-9" },
  { repo: "photocraft", number: 4090, title: "Add Liquify freeze mask", author: "brushstroke42" },
  { repo: "designcraft", number: 2188, title: "Snap to pixel grid breaks with rotated frames", author: "kiln-and-reed" },
  { repo: "filmcraft", number: 3350, title: "Ripple delete across linked tracks", author: "larkspur-dev" },
  { repo: "photocraft", number: 4141, title: "Export presets as a shareable file", author: "brushstroke42" },
  { repo: "artcraft", number: 570, title: "Brush engine: pressure curve per stylus", author: "rhea-m", pr: true },
  { repo: "photocraft", number: 3517, title: "Add Content-aware scale for layers", author: "okapi-codes", pr: true },
  { repo: "figcraft", number: 1394, title: "Auto layout: support wrap for frames", author: "vt100kid", pr: true },
  { repo: "wordcraft", number: 1981, title: "Track changes: lost author colours after save", author: "larkspur-dev", pr: true },
  { repo: "gridcraft", number: 4211, title: "Pivot table: add calculated fields", author: "saltmarsh-ink", pr: true },
  { repo: "craft-launcher", number: 3474, title: "Add a theme marketplace to the launcher", author: "nadir-k", pr: true },
  { repo: "materialcraft", number: 1008, title: "Node editor: add triplanar projection node", author: "sable-ui", pr: true },
  { repo: "vectorcraft", number: 2232, title: "Boolean ops fail on self-intersecting paths", author: "brushstroke42", pr: true },
  { repo: "stencilcraft", number: 617, title: "Export cut paths as DXF", author: "saltmarsh-ink", pr: true },
  { repo: "craft-i18n", number: 3963, title: "Switch Brazilian Portuguese to pt-BR plural rules", author: "moth-and-lamp", pr: true },
  { repo: "filmcraft", number: 3397, title: "Add adjustment layers to the timeline", author: "moth-and-lamp", pr: true },
  { repo: "photocraft", number: 1416, title: "Crash when undoing a Smart Object rasterise", author: "brushstroke42", pr: true },
  { repo: "designcraft", number: 3837, title: "Prototype mode: smart animate between frames", author: "nadir-k", pr: true },
  { repo: "egui", number: 1381, title: "Replace the layout system with flexbox", author: "vt100kid", pr: true },
  { repo: "pdfcraft", number: 1311, title: "Redaction tool: search and redact all matches", author: "saltmarsh-ink", pr: true },
  { repo: "deckcraft", number: 3180, title: "Fix slide master inheritance for placeholders", author: "brushstroke42", pr: true },
  { repo: "lightcraft", number: 2768, title: "Masking: add luminance range mask", author: "kiln-and-reed", pr: true },
  { repo: "cadcraft", number: 838, title: "Fillet tool produces open shells on small radii", author: "lumen-ops", pr: true },
  { repo: "photocraft", number: 2834, title: "Add Select › Sky with on-device model", author: "rhea-m", pr: true },
  { repo: "artcraft", number: 3226, title: "Default canvas to 4K for new projects", author: "pixel-wrangler", pr: true },
  { repo: "wordcraft", number: 1846, title: "Mail merge from CSV", author: "larkspur-dev", pr: true },
  { repo: "effectcraft", number: 456, title: "Expressions: add wiggle() helper", author: "lumen-ops", pr: true },
  { repo: "gridcraft", number: 2788, title: "Conditional formatting lost on paste-special", author: "lumen-ops", pr: true },
];

const TITLE_PARTS: Record<string, string[]> = {
  photocraft: ["Layer masks", "Curves adjustment", "Brush engine", "Smart Objects", "Color picker", "Histogram panel", "Crop tool", "Text layers", "Export As", "Clone stamp"],
  filmcraft: ["Timeline", "Color grading", "Audio mixer", "Proxy media", "Keyframe editor", "Titles", "Multicam", "Render queue"],
  designcraft: ["Auto layout", "Components", "Prototype links", "Vector networks", "Constraints", "Export"],
  pdfcraft: ["Annotations", "Form fields", "Page thumbnails", "OCR", "Signatures", "Bookmarks"],
  wordcraft: ["Track changes", "Styles pane", "Footnotes", "Tables", "Spellcheck", "Page layout"],
  gridcraft: ["Pivot tables", "Charts", "Conditional formatting", "Formula bar", "Filters", "Freeze panes"],
  default: ["Settings", "Shortcuts", "Undo history", "File open", "Preferences", "Toolbar"],
};
const TITLE_VERBS = ["fix crash when", "add support for", "improve performance of", "keep state after", "handle HiDPI in", "fix undo for", "add keyboard access to"];
const TITLE_TAILS = ["large documents", "multiple selections", "copy and paste", "dark theme", "RTL text", "touch input", "autosave"];

export function titleFor(repo: string, n: number) {
  const parts = TITLE_PARTS[repo] ?? TITLE_PARTS.default;
  return `${parts[n % parts.length]}: ${TITLE_VERBS[(n >> 2) % TITLE_VERBS.length]} ${TITLE_TAILS[(n >> 4) % TITLE_TAILS.length]}`;
}

export const SEARCH_POOL: SearchHit[] = (() => {
  const hits: SearchHit[] = SEEDS.map((s) => ({
    repo: s.repo,
    number: s.number,
    kind: s.pr ? "pr" : "issue",
    title: s.title,
    author: s.author ?? "nadir-k",
    state: "open",
  }));
  const r = rng(42);
  for (const repo of REPOS.slice(0, 12))
    for (let i = 0; i < 30; i++) {
      const n = 100 + Math.floor(r() * 4000);
      hits.push({ repo, number: n, kind: r() > 0.4 ? "pr" : "issue", title: titleFor(repo, n), author: AUTHORS[Math.floor(r() * AUTHORS.length)][0], state: r() > 0.85 ? "merged" : "open" });
    }
  return hits;
})();

// ---------- progress ----------

import { mainCiSummary } from "./mainCiMock";

export function progress(): Progress {
  const r = rng(7);
  const days = Math.ceil((NOW - Date.parse(TRACKING_SINCE)) / D);
  const repos: RepoProgress[] = REPO_OPEN.map(([repo, open]) => {
    const share = (x: number) => Math.round(open * x);
    const notStarted = share(0.35 + r() * 0.2);
    const working = share(0.03 + r() * 0.05);
    const needsAnswer = share(0.02 + r() * 0.05);
    const waitingForAuthor = share(0.03 + r() * 0.05);
    const onHold = share(0.04 + r() * 0.06);
    const backlog = share(0.05 + r() * 0.08);
    const waiting = Math.max(0, open - notStarted - working - needsAnswer - waitingForAuthor - onHold - backlog);
    const scale = open / 25000;
    const done = {
      mergedByPipeline: Math.round(2100 * scale * (0.6 + r() * 0.8)),
      closedByPipeline: Math.round(3300 * scale * (0.6 + r() * 0.8)),
      closedByOthers: Math.round(1400 * scale * (0.6 + r() * 0.8)),
    };
    const startOpen = open + Math.round((done.mergedByPipeline + done.closedByPipeline + done.closedByOthers) * 0.82);
    const openTrend = Array.from({ length: days }, (_, i) => Math.round(startOpen - ((startOpen - open) * (i + 1)) / days + (r() - 0.5) * open * 0.01));
    openTrend[days - 1] = open;
    return { repo, funnel: { open, notStarted, working, waitingForAuthor, waiting, needsAnswer, onHold, backlog }, done, openTrend };
  });
  const sum = <K extends string>(get: (x: RepoProgress) => Record<K, number>, keys: K[]) =>
    Object.fromEntries(keys.map((k) => [k, repos.reduce((a, x) => a + get(x)[k], 0)])) as Record<K, number>;
  const perHour = Array.from({ length: 24 }, (_, i) => {
    const hourUtc = (new Date(NOW).getUTCHours() - 23 + i + 24) % 24;
    const day = 0.55 + 0.45 * Math.sin(((hourUtc - 6) / 24) * Math.PI * 2) ** 2;
    return Math.round(28 + 52 * day + r() * 14);
  });
  return {
    trackingSince: TRACKING_SINCE,
    now: new Date(NOW).toISOString(),
    funnel: sum((x) => x.funnel, ["open", "notStarted", "working", "waitingForAuthor", "waiting", "needsAnswer", "onHold", "backlog"]),
    done: sum((x) => x.done, ["mergedByPipeline", "closedByPipeline", "closedByOthers"]),
    perHour,
    perHourPipeline: perHour.map((n) => Math.round(n * 0.55)),
   
    repos,
    mainCi: mainCiSummary(),
  };
}
