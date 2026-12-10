// PR diffs: GitHub's compare at a head, cached by head commit, and cut down to
// the code a reviewer reads (tests and lockfiles are listed, not shown).
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { envVar } from "../../env.ts";
import { slugOf } from "../../owners.ts";
import { readEnv, readEnvFor } from "../../github/read.ts";

// gh picks its account from the working directory, so it runs in this repo.
const REPO_DIR = fileURLToPath(new URL("../../..", import.meta.url));

export function diffCacheDir(): string {
  return envVar("DIFF_CACHE") ?? join(homedir(), ".cache/autocraft/diffs");
}

/**
 * `at`: on a diff GitHub does not serve after it read the pull request at the wanted head (over its size limit, `tooLarge`, or a
 * failed compare), the PR's head and base commits it would have compared, for git to diff instead. `moved`: the PR's head when it
 * is no longer the wanted one, which no later read changes.
 */
export type DiffResult = { ok: true; text: string } | { ok: false; tooLarge: boolean; error: string; at?: { head: string; base: string }; moved?: string };
/** `head`: the commit the diff must be of; the fetch fails when the PR is no longer at it. */
export type DiffFetcher = (repo: string, number: number, head?: string) => Promise<DiffResult>;

/** The diff of a PR at one commit: GitHub's comparison of the PR's base commit with that commit, so a push after the read cannot change it. */
export const ghDiff: DiffFetcher = async (repo, number, head) => {
  const slug = slugOf(repo);
  const view = await gh(["api", `repos/${slug}/pulls/${number}`, "--jq", '[.head.sha, .base.sha, .base.ref, .changed_files, .additions, .deletions] | join(" ")']);
  if (view.code !== 0) return { ok: false, tooLarge: false, error: `the pull request: ${view.err.trim()}`.slice(0, 300) };
  const [liveHead, baseSha, baseRef, changedFiles, additions, deletions] = view.out.trim().split(" ");
  if (!liveHead || !baseSha || !baseRef) return { ok: false, tooLarge: false, error: "the pull request could not be read" };
  if (head && liveHead !== head) return { ok: false, tooLarge: false, error: `head moved to ${liveHead.slice(0, 7)} since ${head.slice(0, 7)}`, moved: liveHead };
  // `gh pr diff` failed over 300 files or 20,000 lines; the compare endpoint may cut the diff short instead, so the size is judged from the pull request.
  const files = Number(changedFiles), lines = Number(additions) + Number(deletions);
  const at = { head: liveHead, base: baseSha };
  if (files > 300 || lines > 20000) return { ok: false, tooLarge: true, error: "the diff is over GitHub's size limit", at };
  const r = await gh(["api", "-H", "Accept: application/vnd.github.diff", `repos/${slug}/compare/${baseSha}...${liveHead}`]);
  // GitHub refuses diffs over 20,000 lines or 300 files with HTTP 406.
  if (r.code !== 0) return { ok: false, tooLarge: /too_large|too large|406|maximum number of (lines|files)/i.test(r.err), error: r.err.trim().slice(0, 300), at };
  if (Number.isFinite(files) && (r.out.match(/^diff --git /gm) ?? []).length < files) return { ok: false, tooLarge: true, error: `the compared diff has ${(r.out.match(/^diff --git /gm) ?? []).length} files, the pull request ${files}`, at };
  return { ok: true, text: r.out };
};

export const isNewFile = (f: FileDiff): boolean => f.head.some((l) => l.startsWith("new file mode ")) || f.head.includes("--- /dev/null");
export const isDeletedFile = (f: FileDiff): boolean => f.head.some((l) => l.startsWith("deleted file mode ")) || f.head.includes("+++ /dev/null");

/**
 * A file's text before the diff: `after` (its text at the head) with the section's hunks applied in reverse. null when the
 * hunks do not match `after`.
 */
export function textBefore(after: string, f: FileDiff): string | null {
  const lines = after.split("\n");
  const out: string[] = [];
  let at = 0;
  for (let k = 0; k < f.body.length; k++) {
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(f.body[k]!);
    if (!h) continue;
    const start = h[2] === "0" ? Number(h[1]) : Number(h[1]) - 1;
    if (start < at || start > lines.length) return null;
    out.push(...lines.slice(at, start));
    at = start;
    for (k++; k < f.body.length && !f.body[k]!.startsWith("@@ "); k++) {
      const l = f.body[k]!, c = l[0];
      if (c === "-") out.push(l.slice(1));
      else if (c === " " || c === "+") { if (lines[at] !== l.slice(1)) return null; if (c === " ") out.push(l.slice(1)); at++; }
      else if (l === "" && k === f.body.length - 1) continue;
      else if (c !== "\\") return null;
    }
    k--;
  }
  out.push(...lines.slice(at));
  return out.join("\n");
}

/** The file's text at one side of the diff when the section holds it whole (an added or deleted file); null otherwise. */
export function wholeInDiff(f: FileDiff, side: "before" | "after"): string | null {
  if (side === "after" ? !isNewFile(f) : !isDeletedFile(f)) return null;
  const mark = side === "after" ? "+" : "-";
  return f.body.filter((l) => l.startsWith(mark)).map((l) => l.slice(1)).join("\n");
}

/** The diff of `repo#number` at `head`, from the cache when present. The fetch is of that commit, and a diff is stored only under it. */
/**
 * `from`: `git` caches a diff read from git (src/task/review/own-diffs.ts cachedOrGit) apart from GitHub's, so a kind that reads
 * only GitHub's never gets it.
 */
export async function cachedDiff(repo: string, number: number, head: string, fetch: DiffFetcher, from: "github" | "git" = "github"): Promise<DiffResult> {
  const dir = join(diffCacheDir(), repo);
  const file = join(dir, `${number}-${head}${from === "git" ? ".git" : ""}.diff`);
  if (existsSync(file)) return { ok: true, text: readFileSync(file, "utf8") };
  const r = await fetch(repo, number, head);
  if (r.ok) {
    mkdirSync(dir, { recursive: true });
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    writeFileSync(tmp, r.text);
    renameSync(tmp, file);
  }
  return r;
}

/** Forgets the cached diff of a head, so the next read fetches it against the PR's current base. */
export function dropCachedDiff(repo: string, number: number, head: string): void {
  for (const name of [`${number}-${head}.diff`, `${number}-${head}.git.diff`]) rmSync(join(diffCacheDir(), repo, name), { force: true });
}

/** Diff characters above which a diff is more than one read holds: a review then works through it by its file index (diffIndex). */
export const MAX_DIFF_CHARS = 120_000;

/**
 * One file's section of a unified diff. `path` is the new name and `oldPath` the old one (equal unless renamed or copied);
 * "?" when the header cannot be read. `head`: the header lines before the first hunk; `body`: the hunk lines.
 */
export type FileDiff = { path: string; oldPath: string; text: string; lines: number; head: string[]; body: string[] };

const C_ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };

/** A name as git writes it: plain, or C-quoted ("...") with octal bytes of UTF-8. null when the quoting is malformed. */
function gitName(s: string): string | null {
  if (!s.startsWith('"')) return s;
  if (s.length < 2 || !s.endsWith('"')) return null;
  const bytes: number[] = [];
  const body = s.slice(1, -1);
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (c === '"') return null;
    if (c !== "\\") { bytes.push(...Buffer.from(c, "utf8")); continue; }
    const e = body[++i] ?? "";
    const oct = /^[0-7]{3}/.exec(body.slice(i, i + 3));
    if (oct) { bytes.push(parseInt(oct[0], 8)); i += 2; continue; }
    const v = C_ESCAPES[e];
    if (v === undefined) return null;
    bytes.push(v);
  }
  try { return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bytes)); } catch { return null; }
}

/** The path of a `--- a/x`, `+++ b/x` or `rename from x` value; null for /dev/null or a malformed name. */
function sidePath(v: string, prefix: string): string | null {
  const t = v.replace(/\t$/, "");
  if (t === "/dev/null") return null;
  const n = gitName(t);
  if (n === null) return null;
  if (!prefix) return n;
  return n.startsWith(prefix) ? n.slice(prefix.length) : null;
}

/** Both names of a `diff --git` header: quoted names, or the halves of `a/X b/X` (for a rename without other lines, the only " b/" split). */
function headerPaths(line: string): [string, string] | null {
  const rest = line.slice("diff --git ".length);
  const q = /^("(?:[^"\\]|\\.)*"|\S+) ("(?:[^"\\]|\\.)*")$/.exec(rest) ?? /^("(?:[^"\\]|\\.)*") (.+)$/.exec(rest);
  if (q && (q[1]!.startsWith('"') || q[2]!.startsWith('"'))) {
    const a = sidePath(q[1]!, "a/"), b = sidePath(q[2]!, "b/");
    return a !== null && b !== null ? [a, b] : null;
  }
  if (rest.length % 2 === 1) {
    const half = (rest.length - 1) / 2, a = rest.slice(0, half), b = rest.slice(half + 1);
    if (a.startsWith("a/") && b.startsWith("b/") && a.slice(2) === b.slice(2)) return [a.slice(2), b.slice(2)];
  }
  const parts = rest.split(" b/");
  if (parts.length === 2 && parts[0]!.startsWith("a/")) return [parts[0]!.slice(2), parts[1]!];
  return null;
}

export function splitDiff(text: string): FileDiff[] {
  const parts = text.split(/^(?=diff --git )/m).filter((p) => p.startsWith("diff --git "));
  return parts.map((p) => {
    const all = p.split("\n");
    const first = all.findIndex((l) => l.startsWith("@@ "));
    const head = first < 0 ? all : all.slice(0, first), body = first < 0 ? [] : all.slice(first);
    let oldPath: string | null | undefined, path: string | null | undefined;
    for (const l of head.slice(1)) {
      if (l.startsWith("rename from ") || l.startsWith("copy from ")) oldPath = sidePath(l.replace(/^(rename|copy) from /, ""), "") ?? "?";
      else if (l.startsWith("rename to ") || l.startsWith("copy to ")) path = sidePath(l.replace(/^(rename|copy) to /, ""), "") ?? "?";
      else if (l.startsWith("--- ") && oldPath === undefined) oldPath = sidePath(l.slice(4), "a/") ?? (l.slice(4).replace(/\t$/, "") === "/dev/null" ? undefined : "?");
      else if (l.startsWith("+++ ") && path === undefined) path = sidePath(l.slice(4), "b/") ?? (l.slice(4).replace(/\t$/, "") === "/dev/null" ? undefined : "?");
    }
    const h = headerPaths(all[0]!);
    const np = path ?? h?.[1] ?? oldPath ?? "?", op = oldPath ?? h?.[0] ?? np;
    // Only hunk lines count: an added line whose text starts with "++" is content, not a file header.
    const lines = body.filter((l) => l.startsWith("+") || l.startsWith("-")).length;
    return { path: np, oldPath: op, text: p, lines, head, body };
  });
}

const TEST_PATH = [
  /(^|\/)(tests?|testdata|test-data|test_data|fixtures|benches|__tests__|snapshots)\//,
  /(^|\/)test_[^/]*$/, /_tests?\.\w+$/, /\.(test|spec)\.\w+$/, /\.snap$/,
];
const LOCKFILE = /(^|\/)(Cargo\.lock|pnpm-lock\.yaml|package-lock\.json|yarn\.lock|uv\.lock|poetry\.lock|go\.sum)$/;

const isTestPath = (p: string): boolean => TEST_PATH.some((r) => r.test(p));
export const isLockfile = (p: string): boolean => LOCKFILE.test(p);

/** Generated and vendored files: a review may skim them. */
const GENERATED_PATH = [
  /(^|\/)(vendor|vendored|third[_-]party|node_modules|dist|generated)\//, /\.min\.(js|css)$/, /[._-]generated\.\w+$/, /\.pb\.\w+$/,
];
/** A lockfile, generated or vendored file: a review may skim it. */
export const isSkimPath = (p: string): boolean => isLockfile(p) || GENERATED_PATH.some((r) => r.test(p));

/** Whether a diff without its lockfiles (tests included) is more than one read holds (MAX_DIFF_CHARS). */
export function overReadLimit(text: string): boolean {
  return codeDiff(text, true).text.length > MAX_DIFF_CHARS;
}

/** One changed file of a diff. `skim`: a lockfile, generated or vendored file. */
export type IndexEntry = { path: string; oldPath: string; added: number; removed: number; test: boolean; skim: boolean };

/** Every changed file of a diff with its lines added and removed, the most changed lines first. */
export function diffIndex(text: string): IndexEntry[] {
  return splitDiff(text).map((f) => ({
    path: f.path, oldPath: f.oldPath,
    added: f.body.filter((l) => l.startsWith("+")).length, removed: f.body.filter((l) => l.startsWith("-")).length,
    test: isTestPath(f.path), skim: isSkimPath(f.path),
  })).sort((a, b) => b.added + b.removed - (a.added + a.removed) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

type CodeDiff = {
  /** Code files only, in diff order. */
  files: string[];
  /** The code part of the diff. */
  text: string;
  /** Changed lines in code files. */
  codeLines: number;
  testsOmitted: string[];
  lockfilesOmitted: string[];
};

/**
 * The diff a model reads: code first, lockfiles listed and left out. `keepTests`: true keeps every test file; a number is a
 * character budget, and test files are kept in diff order while the kept text stays within it (the rest are listed).
 */
export function codeDiff(text: string, keepTests: boolean | number = false): CodeDiff {
  const out: CodeDiff = { files: [], text: "", codeLines: 0, testsOmitted: [], lockfilesOmitted: [] };
  const sections = splitDiff(text);
  const kept = new Set<FileDiff>();
  let size = 0;
  for (const f of sections) if (!isLockfile(f.path) && !isTestPath(f.path)) { kept.add(f); size += f.text.length; }
  for (const f of sections) {
    if (isLockfile(f.path) || !isTestPath(f.path)) continue;
    if (keepTests === true || (typeof keepTests === "number" && size + f.text.length <= keepTests)) { kept.add(f); size += f.text.length; }
  }
  const parts: string[] = [];
  for (const f of sections) {
    if (isLockfile(f.path)) out.lockfilesOmitted.push(f.path);
    else if (!kept.has(f)) out.testsOmitted.push(f.path);
    else {
      out.files.push(f.path);
      parts.push(f.text);
      out.codeLines += f.lines;
    }
  }
  out.text = parts.join("");
  return out;
}

/** Runs gh with the read identity of the owner the arguments name, or of `owner` when given. */
export async function gh(args: string[], owner?: string, timeoutMs = 120_000): Promise<{ code: number | null; out: string; err: string }> {
  let env: Awaited<ReturnType<typeof readEnvFor>>;
  try { env = owner !== undefined ? await readEnv(owner) : await readEnvFor("gh", args); } catch (e) { return { code: -1, out: "", err: String((e as Error).message ?? e) }; }
  return new Promise((resolve) => {
    const p = spawn("gh", args, { cwd: REPO_DIR, timeout: timeoutMs, ...(env ? { env } : {}) });
    const out: Buffer[] = [];
    let err = "";
    p.stdout.on("data", (d: Buffer) => out.push(d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", (e) => resolve({ code: -1, out: "", err: String(e) }));
    p.on("close", (code) => resolve({ code, out: Buffer.concat(out).toString("utf8"), err }));
  });
}

/** What a merged PR landed: the commit read (null when the diff is the PR's own) and its diff restricted to the files of the PR's own diff. */
/** The core REST rate left for the read identity of `owner`, and when it resets (ms); null when it cannot be read. The rate_limit call itself is free. */
export async function coreRate(owner: string): Promise<{ remaining: number; resetAt: number } | null> {
  const r = await gh(["api", "rate_limit", "--jq", '"\\(.resources.core.remaining) \\(.resources.core.reset)"'], owner);
  const [left, reset] = r.code === 0 ? r.out.trim().split(" ").map(Number) : [];
  return Number.isFinite(left) && Number.isFinite(reset) ? { remaining: left!, resetAt: reset! * 1000 } : null;
}

export type MergedDiff = { ok: true; sha: string | null; text: string } | { ok: false; tooLarge: boolean; error: string };
/** `batch`: the PR landed through an integration batch, whose merge commit carries every member. */
export type MergedFetcher = (repo: string, number: number, opts?: { batch?: boolean }) => Promise<MergedDiff>;

/**
 * The merge commit's diff against its first parent, kept to the files the PR changed. A PR merged through an integration
 * batch, or one without a merge commit, is read as its own diff at the merged head (it includes the pipeline's pushes to
 * the PR branch), read by `ownDiff`. When the PR's own diff cannot be read there is no diff: the merge commit alone would
 * carry other PRs.
 */
export const mergedVia = (ownDiff: DiffFetcher): MergedFetcher => async (repo, number, opts = {}) => {
  const own = await ownDiff(repo, number);
  if (!own.ok) return own;
  if (opts.batch) return { ok: true, sha: null, text: own.text };
  const view = await gh(["pr", "view", String(number), "--repo", `${slugOf(repo)}`, "--json", "mergeCommit", "--jq", ".mergeCommit.oid // empty"]);
  const sha = view.code === 0 && /^[0-9a-f]{40}$/.test(view.out.trim()) ? view.out.trim() : null;
  const fallback: MergedDiff = { ok: true, sha, text: own.text };
  if (!sha) return fallback;
  const c = await gh(["api", "-H", "Accept: application/vnd.github.diff", `repos/${slugOf(repo)}/commits/${sha}`]);
  if (c.code !== 0) return fallback;
  const keep = new Set(splitDiff(own.text).map((f) => f.path));
  const landed = splitDiff(c.out).filter((f) => keep.has(f.path));
  // A merge commit that shows fewer of the PR's files than its own diff (a diff GitHub cut short) is not what landed.
  return landed.length && new Set(landed.map((f) => f.path)).size >= keep.size ? { ok: true, sha, text: landed.map((f) => f.text).join("") } : fallback;
};
