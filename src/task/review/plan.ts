// The production full review's plan (review_variant `auto`, src/task/review/variant.ts), read from the diff alone with no
// model call. The review eval (AUTO-178) found one Opus review covers small changes and misses much on changes over 100
// lines, where specialist passes (arm M) found about 59 of the 63 real defects all-Sonnet passes found, at a third of the
// cost. So:
// - small: at most SMALL_LINES changed lines in at most SMALL_FILES files with changed lines (a pure rename, a binary or a mode
//   change counts for neither): one Opus review with task.review.full, as the baseline;
// - normal: arm M's passes over the whole change, with a second Sonnet correctness pass in place of its second lifecycle pass;
// - large: the change split into areas of at most AREA_LINES lines each, arm M's passes per area, one integrator over all;
//   past PASSES_MAX passes, areas lose their lowest-yield lenses first (LENS_KEEP).
// Past the small tier the passes run under the minor floor and the integrator checks their candidates without a review of its
// own (variant.ts AUTO).
// Lockfiles, generated and vendored files count for neither size nor areas. The build lens runs only where build or CI files
// changed, the specs lens only where documents or doc comments changed or the pull request's body has claims to check.
import type { ReviewLens } from "../../prompts/tasks.ts";
import { isSkimPath, splitDiff } from "./diff.ts";

export const SMALL_LINES = 100, SMALL_FILES = 4;
/** The changed lines one area's passes take at most; a single file larger than this is an area of its own. */
export const AREA_LINES = 1500;
/**
 * The most specialist passes one review runs. Past it each area first loses its lowest-yield lenses (LENS_KEEP), down to
 * LENSES_MIN; only when even that is over the cap do the smallest areas merge with a neighbour, past AREA_LINES.
 */
export const PASSES_MAX = 24;
/** The fewest lenses an area keeps under the pass cap. */
export const LENSES_MIN = 2;
/**
 * The order an area keeps its lenses in under the pass cap, from the review eval's per-lens yield (AUTO-178, Haiku passes over
 * 12 pull requests): correctness first (the Sonnet pass, which found most of what the Haiku passes missed); lifecycle (the most
 * real defects, 27, 2 of them found by no other pass); rules and specs (3 and 2 found by no other pass); errors (19, none only
 * its own); build (13, 1 only its own, and only where build files changed); contracts (16, none only its own); the second
 * correctness pass last. That pass, on Sonnet like the first and reading the files in another order, is there against run-to-run
 * variance on correctness (two near-identical pull requests whose runs each missed defects the other raised); it is the first to
 * go under the pass cap.
 */
export const LENS_KEEP: readonly ReviewLens[] = ["correctness", "lifecycle", "rules", "specs", "errors", "build", "contracts", "correctness"];
/** An area smaller than this merges with a neighbour, so a few lines past AREA_LINES do not get a full set of passes of their own. */
export const AREA_MIN_LINES = 300;
/** A pull request body at least this long has claims for the specs lens to check, even with no document changed. */
export const BODY_CLAIMS_CHARS = 500;

export type ReviewTier = "small" | "normal" | "large";
/** One area: its name (the directories and files it holds), changed files in path order, changed lines, and its passes' lenses. */
export type PlanArea = { name: string; files: string[]; lines: number; lenses: ReviewLens[] };
/**
 * `lines`, `files`: the change's size as counted (no lockfiles, generated or vendored files). A small plan has no areas.
 * `capped`: the pass cap cut lenses from areas (`lenses`), or also grew areas past AREA_LINES (`areas`).
 */
export type ReviewPlan = { tier: ReviewTier; lines: number; files: number; areas: PlanArea[]; capped?: "lenses" | "areas" };

type FileFacts = { path: string; lines: number; doc: boolean; build: boolean };

const DOC_FILE = [/\.(md|mdx|markdown|rst|adoc)$/i, /(^|\/)(docs?|specs?|rfcs?)\//i, /(^|\/)(README|CHANGELOG|CONTRIBUTING|AGENTS|CLAUDE)(\.[^/]*)?$/i];
/** Doc comments and docstrings among a file's changed lines. */
const DOC_LINE = /^[+-]\s*(\/\/\/|\/\/!|\/\*\*|\*\s|\*$|"""|'''|#\[doc\b)/;
const BUILD_FILE = [
  /(^|\/)\.(github|circleci|buildkite|cargo|ci)\//, /(^|\/)ci\//, /(^|\/)scripts\/ci[^/]*$/, /(^|\/)(\.gitlab-ci\.ya?ml|Jenkinsfile|azure-pipelines\.ya?ml)$/,
  /(^|\/)(Cargo\.toml|build\.rs|rust-toolchain(\.toml)?|deny\.toml|\.?clippy\.toml|\.?rustfmt\.toml)$/,
  /(^|\/)(package\.json|pnpm-workspace\.yaml|tsconfig[^/]*\.json|\.npmrc|\.nvmrc)$/,
  /(^|\/)(pyproject\.toml|setup\.py|setup\.cfg|requirements[^/]*\.txt|go\.mod|CMakeLists\.txt|meson\.build|pom\.xml|(build|settings)\.gradle(\.kts)?|gradle\.properties)$/,
  /(^|\/)(Dockerfile|Containerfile|Makefile|GNUmakefile|[Jj]ustfile|(flake|default|shell)\.nix|BUILD(\.bazel)?|WORKSPACE(\.bazel)?)$/, /\.(dockerfile|mk|cmake|bzl)$/,
];

/** The changed files a plan counts, in path order. */
function factsOf(diff: string): FileFacts[] {
  return splitDiff(diff).filter((f) => !isSkimPath(f.path)).map((f) => ({
    path: f.path, lines: f.lines,
    doc: DOC_FILE.some((r) => r.test(f.path)) || f.body.some((l) => DOC_LINE.test(l)),
    build: BUILD_FILE.some((r) => r.test(f.path)),
  })).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

type Group = { keys: string[]; files: FileFacts[]; lines: number };
const sum = (fs: readonly FileFacts[]): number => fs.reduce((n, f) => n + f.lines, 0);

/**
 * The files in groups of at most `limit` lines along the directory tree, in path order: a directory over the limit splits into
 * its subdirectories and files; a file is never split.
 */
function groups(files: readonly FileFacts[], depth: number, limit: number): Group[] {
  const out: Group[] = [];
  const dirs = new Map<string, FileFacts[]>();
  for (const f of files) {
    const segs = f.path.split("/");
    if (segs.length <= depth + 1) {
      out.push({ keys: [f.path], files: [f], lines: f.lines });
      continue;
    }
    const key = `${segs.slice(0, depth + 1).join("/")}/`;
    let d = dirs.get(key);
    if (!d) {
      dirs.set(key, d = []);
      out.push({ keys: [key], files: d, lines: 0 });
    }
    d.push(f);
  }
  return out.flatMap((g) => {
    g.lines = sum(g.files);
    return g.lines > limit && g.files.length > 1 && g.keys[0]!.endsWith("/") ? groups(g.files, depth + 1, limit) : [g];
  });
}

const join = (a: Group, b: Group): Group => ({ keys: [...a.keys, ...b.keys], files: [...a.files, ...b.files], lines: a.lines + b.lines });

/** The lenses of an area's passes: `lenses` without build where no build or CI file changed, and without specs where there is nothing for it. */
function lensesOf(g: Group, lenses: readonly ReviewLens[], claims: boolean): ReviewLens[] {
  const build = g.files.some((f) => f.build), specs = claims || g.files.some((f) => f.doc);
  return lenses.filter((l) => (l !== "build" || build) && (l !== "specs" || specs));
}

/** An area's name: its groups (directories and files), the first two and a count past three. */
const nameOf = (g: Group): string => (g.keys.length > 3 ? `${g.keys.slice(0, 2).join(", ")} and ${g.keys.length - 2} more` : g.keys.join(", "));

/** `lenses` cut to the first `n` by LENS_KEEP, in their own order. */
function keepLenses(lenses: readonly ReviewLens[], n: number): ReviewLens[] {
  if (lenses.length <= n) return [...lenses];
  const used = new Set<number>();
  const rank = lenses.map((l) => {
    const k = LENS_KEEP.findIndex((x, j) => x === l && !used.has(j));
    if (k >= 0) used.add(k);
    return k < 0 ? LENS_KEEP.length : k;
  });
  const kept = new Set(rank.map((r, i) => [r, i] as const).sort((a, b) => a[0] - b[0] || a[1] - b[1]).slice(0, n).map(([, i]) => i));
  return lenses.filter((_, i) => kept.has(i));
}

/**
 * The plan of a full review of `diff`. `lenses`: the specialist passes one area gets (PLAN_LENSES, one per entry), before the build
 * and specs lenses are trimmed. `body`: the pull request's body. Groups are packed in path order into areas of at most
 * AREA_LINES lines, and an area under AREA_MIN_LINES merges with its smaller neighbour. While the passes come to more than
 * PASSES_MAX, the area with the most lenses loses its lowest in LENS_KEEP, down to LENSES_MIN each; when even that is over the
 * cap, the smallest area merges with its smaller neighbour.
 */
export function reviewPlan(diff: string, body: string, lenses: readonly ReviewLens[]): ReviewPlan {
  const files = factsOf(diff);
  const lines = sum(files);
  if (lines <= SMALL_LINES && files.filter((f) => f.lines > 0).length <= SMALL_FILES) return { tier: "small", lines, files: files.length, areas: [] };
  const claims = body.trim().length >= BODY_CLAIMS_CHARS;
  const packed: Group[] = [];
  for (const g of groups(files, 0, AREA_LINES)) {
    const last = packed.at(-1);
    if (last && last.lines + g.lines <= AREA_LINES) packed[packed.length - 1] = join(last, g);
    else packed.push(g);
  }
  const fewest = (): number => packed.reduce((n, g) => n + Math.min(LENSES_MIN, lensesOf(g, lenses, claims).length), 0);
  let capped: ReviewPlan["capped"];
  for (;;) {
    let i = 0;
    for (let k = 1; k < packed.length; k++) if (packed[k]!.lines < packed[i]!.lines) i = k;
    if (packed.length < 2) break;
    if (packed[i]!.lines >= AREA_MIN_LINES) {
      if (fewest() <= PASSES_MAX) break;
      capped = "areas";
    }
    const j = i === 0 ? 1 : i === packed.length - 1 ? i - 1 : packed[i - 1]!.lines <= packed[i + 1]!.lines ? i - 1 : i + 1;
    const [a, b] = i < j ? [i, j] : [j, i];
    packed.splice(a, 2, join(packed[a]!, packed[b]!));
  }
  const kept = packed.map((g) => lensesOf(g, lenses, claims));
  const passes = (): number => kept.reduce((n, l) => n + l.length, 0);
  while (passes() > PASSES_MAX) {
    // The area with the most lenses, the smaller of two alike, gives up its lowest-ranked one.
    let i = -1;
    for (const [k, l] of kept.entries()) {
      if (l.length > LENSES_MIN && (i < 0 || l.length > kept[i]!.length || (l.length === kept[i]!.length && packed[k]!.lines < packed[i]!.lines))) i = k;
    }
    if (i < 0) break;
    kept[i] = keepLenses(kept[i]!, kept[i]!.length - 1);
    capped ??= "lenses";
  }
  const areas = packed.map((g, k) => ({ name: nameOf(g), files: g.files.map((f) => f.path), lines: g.lines, lenses: kept[k]! }));
  return { tier: areas.length > 1 ? "large" : "normal", lines, files: files.length, areas, ...(capped && { capped }) };
}
