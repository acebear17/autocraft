// What the automatic merge rule reads beside a PR's labels: the sensitive-content reasons of its diff at one head
// (src/core/sensitive.ts), with the whole files and the default branch's workflow steps the check reads beside the diff.
// Reads GitHub through gh; a head's reasons are kept in memory, so a PR the rule leaves out is not read again each sweep.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { knownOwner, slugOf } from "../owners.ts";
import { diffCacheDir, gh, ghDiff, isDeletedFile, isNewFile, splitDiff, type DiffFetcher } from "../task/review/diff.ts";
import { lockfileNeedsWhole } from "./lockfiles.ts";
import { sensitiveReasons } from "./sensitive.ts";
import { cachedOrGit, gitPrDiff } from "../task/review/own-diffs.ts";
import { mayBeRun, mergeSteps, workflowSteps, type WorkflowSteps } from "./workflow-runs.ts";

/**
 * The reasons a PR's head stays outside the automatic rule (empty: none); null when GitHub could not be read now; `diffError`
 * when neither GitHub nor git gave the diff at the head, a failure of this item's that the rule backs off on (facts.ts).
 */
export type SensitiveRead = (repo: string, number: number, head: string) => Promise<string[] | null | { diffError: string }>;

const MANIFEST = /(^|\/)Cargo\.toml$/;
const PACKAGE_JSON = /(^|\/)package\.json$/;
/** Over this many files to read whole, or workflows to read, the check counts the rest unread (stricter, never looser). */
const MAX_WHOLE_FILES = 100;
const MAX_WORKFLOWS = 50;
/** How long a workflows listing serves the reads of other PRs of the repo. */
const LISTING_TTL_MS = 10 * 60_000;
const KEPT = 2_000;

const listings = new Map<string, { at: number; entries: [string, string][] }>();
const known = new Map<string, string[]>();

/**
 * The changed files the check reads whole at the head: edited Cargo and npm manifests (an added or deleted one is whole in the
 * diff), and lockfiles whose hunks change a checksum of a package they do not name.
 */
export function wholeFilesOf(text: string): string[] {
  return splitDiff(text).filter((f) => f.body.length > 0 && !isNewFile(f) && !isDeletedFile(f) && (MANIFEST.test(f.path) || PACKAGE_JSON.test(f.path) || lockfileNeedsWhole(f))).map((f) => f.path);
}

/** The workflow files (blob sha, path) at the head of `ref`, one listing per repo and branch within LISTING_TTL_MS; null when unread. */
async function workflowListing(slug: string, ref: string): Promise<[string, string][] | null> {
  const key = `${slug}@${ref}`, hit = listings.get(key);
  if (hit && Date.now() - hit.at < LISTING_TTL_MS) return hit.entries;
  const ls = await gh(["api", `repos/${slug}/contents/.github/workflows?ref=${encodeURIComponent(ref)}`, "--jq", '.[] | select(.type == "file") | "\\(.sha) \\(.path)"']);
  let entries: [string, string][];
  if (ls.code === 0) entries = ls.out.split("\n").map((l) => l.split(" ") as [string, string]).filter(([sha, p]) => /^[0-9a-f]{40}$/.test(sha) && /\.ya?ml$/i.test(p ?? ""));
  else if (/\b404\b|Not Found/i.test(ls.err)) entries = [];
  else return null;
  listings.set(key, { at: Date.now(), entries });
  return entries;
}

/**
 * The run steps of the workflows at the head of `ref` (what runs after a merge), each file's steps cached by blob. Null over
 * MAX_WORKFLOWS (left unread); "failed" when GitHub could not be read.
 */
async function workflowStepsAt(repo: string, slug: string, ref: string): Promise<WorkflowSteps | null | "failed"> {
  const entries = await workflowListing(slug, ref);
  if (!entries) return "failed";
  if (entries.length > MAX_WORKFLOWS) return null;
  const dir = join(diffCacheDir(), repo);
  const all: WorkflowSteps[] = [];
  for (const [sha] of entries) {
    const f = join(dir, `workflow-${sha}.json`);
    try { if (existsSync(f)) { all.push(JSON.parse(readFileSync(f, "utf8")) as WorkflowSteps); continue; } } catch { /* read again */ }
    const c = await gh(["api", "-H", "Accept: application/vnd.github.raw", `repos/${slug}/git/blobs/${sha}`]);
    if (c.code !== 0) return "failed";
    const steps = workflowSteps(c.out);
    mkdirSync(dir, { recursive: true });
    const tmp = `${f}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(steps));
    renameSync(tmp, f);
    all.push(steps);
  }
  return mergeSteps(all);
}

/**
 * The real reader: the diff at `head` (cached by head), the head's text of the files read whole and the workflow steps of the
 * repo's default branch. A diff GitHub does not serve is read from git (cachedOrGit); one neither gives is `diffError`. Any other
 * failed read gives null, so the next sweep reads again and the rule waits on it.
 */
export function sensitiveReader(o: { diff?: DiffFetcher; git?: typeof gitPrDiff } = {}): SensitiveRead {
  const fetch = o.diff ?? ghDiff, fromGit = o.git ?? gitPrDiff;
  return async (repo, number, head) => {
    const key = `${repo}#${number}@${head}`;
    const hit = known.get(key);
    if (hit) return hit;
    const org = knownOwner(repo);
    if (org === null) return null;
    const d = await cachedOrGit(repo, number, head, fetch, fromGit);
    if (!d.ok) return { diffError: d.error };
    const slug = slugOf(repo);
    const files: Record<string, string> = {};
    for (const path of wholeFilesOf(d.text).slice(0, MAX_WHOLE_FILES)) {
      const c = await gh(["api", "-H", "Accept: application/vnd.github.raw", `repos/${slug}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${head}`]);
      if (c.code !== 0) return null;
      files[path] = c.out;
    }
    let runs: WorkflowSteps | null = { runs: [], actions: [] };
    if (splitDiff(d.text).some((f) => mayBeRun(f.path) || mayBeRun(f.oldPath))) {
      const branch = await gh(["api", `repos/${slug}`, "--jq", ".default_branch"]);
      if (branch.code !== 0 || !branch.out.trim()) return null;
      // A workflow set left unread counts every script-like path as run by CI.
      const steps = await workflowStepsAt(repo, slug, branch.out.trim());
      if (steps === "failed") return null;
      runs = steps;
    }
    const reasons = sensitiveReasons(d.text, org, { files, runs });
    if (known.size >= KEPT) known.delete(known.keys().next().value!);
    known.set(key, reasons);
    return reasons;
  };
}
