// Git and gh access for the fix-up step, through one injectable runner. The
// checkout is untrusted: a bare repository only (no working tree, so no
// filters, textconv drivers or hooks run), reached over HTTPS with the gh
// credential helper, with every command given the same locked-down config.
// The clones are on a shared volume: every file system call here is asynchronous.
import { mkdir, readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { envVar } from "../env.ts";
import { APP_CREDENTIAL_ARGS } from "./install-token.ts";
import { clearLeftoverLock, FETCH_LOCK, fetchedSince, noteFetched, sweepInterruptedFetch, withFileLock } from "./fetch-lock.ts";

export { exec, failReason, type Exec, type ExecOpts, type ExecResult } from "./exec.ts";
import { failReason, type Exec, type ExecResult } from "./exec.ts";

/**
 * Whether a git command failed on a pack that was removed while it ran: the clones' compaction (compact.ts) rolls packs up and
 * deletes them, and on a network volume another client may then see them vanish (a pack that cannot be accessed, a stale file
 * handle, or SIGBUS on a mapped pack).
 */
export function packVanished(r: ExecResult): boolean {
  if (r.code === 0) return false;
  return r.signal === "SIGBUS" || /packfile \S+ cannot be accessed|stale file handle|(?:unable|could not) (?:to )?open \S+\.(?:pack|idx)\b/i.test(r.stderr);
}

/** Whether the clone at `dir` holds at least one pack, so a fetch into it brings only what it lacks. */
async function warmClone(dir: string): Promise<boolean> {
  try {
    return (await readdir(join(dir, "objects", "pack"))).some((n) => n.endsWith(".pack") && !n.startsWith("tmp_"));
  } catch {
    return false;
  }
}

/** Largest file read whole into memory for a conflict. */
const MAX_FILE_BYTES = 1024 * 1024;

export function fixupDir(): string {
  return envVar("FIXUP_DIR") ?? join(homedir(), ".cache/autocraft/fixups");
}

/** The empty tree: attributes are read from it, never from a tree in the repository (in a bare repository git may otherwise read HEAD's). */
export const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/**
 * Options of every git command on a cached clone. The repository is named by GIT_DIR (`gitDirEnv`), so with
 * `safe.bareRepository=explicit` git never takes a directory it finds by itself for one; the rest pins the programs,
 * attribute sources and transports a repository's config or tree could otherwise choose.
 */
export const HARDENING = [
  "-c", "safe.bareRepository=explicit",
  "-c", "attr.tree=" + EMPTY_TREE,
  "-c", "core.hooksPath=/dev/null",
  "-c", "protocol.file.allow=never",
  "-c", "protocol.ext.allow=never",
  "-c", "core.fsmonitor=false",
  "-c", "core.attributesFile=/dev/null",
  "-c", "core.symlinks=false",
  "-c", "submodule.recurse=false",
  "-c", "fetch.recurseSubmodules=false",
  // A fetch keeps what it receives as one pack, installed whole: a fetch killed mid-write leaves nothing, where loose objects
  // (git's default for small fetches) can leave a commit without the trees and blobs under it.
  "-c", "fetch.unpackLimit=1",
  // AutoCraft compacts the clones itself (compact.ts). git's automatic gc runs detached: ended with its process's pod, it leaves a
  // gc.pid that holds the next one off for hours, and the packs pile up.
  "-c", "gc.auto=0",
  "-c", "maintenance.auto=false",
  "-c", "diff.external=",
  "-c", "credential.helper=",
  "-c", "credential.helper=!gh auth git-credential",
];
export const GIT_ENV = { GIT_LFS_SKIP_SMUDGE: "1", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ATTR_NOSYSTEM: "1" };
/** GIT_DIR for the bare repository `dir`: the repository is given, not discovered. */
export const gitDirEnv = (dir: string): { GIT_DIR: string } => ({ GIT_DIR: resolve(dir) });

/**
 * How long a network git command (fetch, push, ls-remote) may run. Fetches into a shared clone on a network volume can take
 * minutes under load while still progressing; ending them at the default limit lost whole sessions' work at their last step.
 */
export const NETWORK_GIT_TIMEOUT_MS = 30 * 60_000;
const NETWORK = new Set(["fetch", "push", "ls-remote"]);

/**
 * A git command ended by a signal (its time limit sends SIGTERM): the clone or the host stalled, not the work. Named, so
 * infraLayerOf (src/effects/infra.ts) reads it as the github layer's without loading this module.
 */
export class GitKilledError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitKilledError";
  }
}

export class Git {
  readonly dir: string;
  private run: Exec;
  constructor(run: Exec, root: string, repo: string) {
    this.run = run;
    this.dir = join(root, repo);
  }

  /**
   * git in the bare repository; `env` adds to the locked-down environment. With `app` the credentials are
   * the installation token's (`app.env` is the child's whole environment) instead of the box account's. `timeoutMs` replaces the
   * command's time limit.
   */
  async git(args: string[], opts: { input?: string; env?: Record<string, string>; app?: { env: Record<string, string> }; timeoutMs?: number } = {}): Promise<ExecResult> {
    const app = opts.app;
    const timeoutMs = opts.timeoutMs ?? (NETWORK.has(args[0] ?? "") ? NETWORK_GIT_TIMEOUT_MS : undefined);
    const go = () => app
      ? this.run("git", [...HARDENING, ...APP_CREDENTIAL_ARGS, ...args], { cwd: this.dir, input: opts.input, env: { ...app.env, ...GIT_ENV, ...gitDirEnv(this.dir), ...opts.env }, replaceEnv: true, timeoutMs })
      : this.run("git", [...HARDENING, ...args], { cwd: this.dir, input: opts.input, env: { ...GIT_ENV, ...gitDirEnv(this.dir), ...opts.env }, timeoutMs });
    // A command that met a pack the clone's compaction just rolled up and removed is run once more: git looks for packs afresh.
    const run = async () => {
      const r = await this.lockRetried(go);
      return args[0] !== "push" && packVanished(r) ? this.lockRetried(go) : r;
    };
    return args[0] === "fetch" ? this.fetchOnce(args, run) : run();
  }

  /**
   * Runs a git command again when it found a lock file in its way. A lock held by a running git clears within moments; one
   * left by a killed git (LEFTOVER_MS old) is removed first, since the clone outlives the process that left it.
   */
  private async lockRetried(go: () => Promise<ExecResult>): Promise<ExecResult> {
    let r = await go();
    for (let i = 1; i <= 4 && r.code !== 0 && /cannot lock ref|Unable to create '.*\.lock'/.test(r.stderr); i++) {
      const path = /Unable to create '([^']+\.lock)'/.exec(r.stderr)?.[1];
      if (!path || !await clearLeftoverLock(this.dir, path)) await new Promise((ok) => setTimeout(ok, 250 * i));
      r = await go();
    }
    return r;
  }

  /**
   * A fetch that names a commit the clone already has is skipped. Into a warm clone (one that holds a pack) fetches run at
   * once, side by side: each brings only the little it lacks, and git takes them in parallel. Into a cold clone a fetch runs
   * under the clone's fetch lock (fetch-lock.ts), so the first one downloads the history and the others negotiate from it;
   * once the lock is held, a fetch that is no longer needed is skipped (the same fetch started after this one was asked
   * for, or the commit is here now), and what an interrupted fetch left is cleared first.
   */
  private async fetchOnce(args: string[], go: () => Promise<ExecResult>): Promise<ExecResult> {
    const asked = Date.now(), key = args.join(" "), record = join(this.dir, "autocraft-fetches.json");
    if (await this.haveWanted(args.at(-1) ?? "")) return { code: 0, stdout: "", stderr: "" };
    if (await warmClone(this.dir)) return await go();
    return withFileLock(join(this.dir, FETCH_LOCK), async (held) => {
      if (await fetchedSince(record, key, asked) || await this.haveWanted(args.at(-1) ?? "")) return { code: 0, stdout: "", stderr: "" };
      // Unlocked, another fetch may be writing the temporary files the sweep would take for leftovers.
      if (held) await sweepInterruptedFetch(this.dir);
      const started = Date.now();
      const r = await go();
      if (r.code === 0) await noteFetched(record, key, started);
      return r;
    });
  }

  /**
   * Whether the refspec names a commit by id that the clone already has with its tree; its destination ref, if any, is then set
   * here instead (only for a forced refspec, which a fetch would set whatever it pointed at). A commit without its tree or a parent (a fetch
   * cut off partway) is fetched: with no ref on it the fetch brings what it lacks, else src/build/clone-repair.ts repairs it.
   */
  private async haveWanted(refspec: string): Promise<boolean> {
    const m = /^(\+?)([0-9a-f]{40}|[0-9a-f]{64})(?::(refs\/\S+))?$/.exec(refspec);
    if (!m || (m[3] && !m[1])) return false;
    if ((await this.git(["cat-file", "-e", `${m[2]}^{commit}^{tree}`])).code !== 0) return false;
    // A parent a fetch cut off partway never wrote leaves the commit unusable as well.
    const parents = await this.git(["rev-list", "--parents", "-n", "1", m[2]!]);
    if (parents.code !== 0) return false;
    for (const p of parents.stdout.trim().split(/\s+/).slice(1)) if ((await this.git(["cat-file", "-e", `${p}^{commit}`])).code !== 0) return false;
    return !m[3] || (await this.git(["update-ref", m[3], m[2]!])).code === 0;
  }

  /** Like git(), failing on a non-zero exit; a command ended by a signal throws GitKilledError. */
  async must(args: string[], opts: { input?: string; env?: Record<string, string>; timeoutMs?: number } = {}): Promise<string> {
    const r = await this.git(args, opts);
    if (r.signal) throw new GitKilledError(`git ${args[0]} failed: ${failReason(r)}`);
    if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${failReason(r)}`);
    return r.stdout;
  }

  /**
   * Makes the directory a bare repository. A first `git init` cut short (the clone directory outlives the process) leaves a
   * directory git may already take for a repository but without its config; running init again completes it. A missing
   * repository is made under the fetch lock, so two processes never initialise one clone at once.
   */
  async init(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    if (await this.made()) return;
    await withFileLock(join(this.dir, FETCH_LOCK), async () => {
      if (!(await this.made())) await this.must(["init", "--bare", "--quiet", "."]);
    });
  }

  /** Whether the directory holds a whole repository: GIT_DIR names it, so rev-parse succeeds only for one, and a whole init wrote `bare = true` beside HEAD. */
  private async made(): Promise<boolean> {
    if ((await this.git(["rev-parse", "--git-dir"])).code !== 0) return false;
    if (!await stat(join(this.dir, "HEAD")).then(() => true, () => false)) return true;
    try {
      return /^\s*bare\s*=\s*true\s*$/m.test(await readFile(join(this.dir, "config"), "utf8"));
    } catch {
      return false;
    }
  }

  /** Fetches the PR's head (`refs/pull/N/head` of the base repo) and returns the commit it points at. */
  async fetchPr(org: string, repo: string, number: number): Promise<string> {
    await this.init();
    await this.must(["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", `https://github.com/${org}/${repo}.git`, `+refs/pull/${number}/head:refs/fixup/pr-${number}`]);
    return (await this.must(["rev-parse", `refs/fixup/pr-${number}`])).trim();
  }

  /** Fetches `branch` of `org/repo` and reports whether the commit `sha` is now available (it may be older than the branch head). */
  async fetchBranch(org: string, repo: string, branch: string, sha: string): Promise<boolean> {
    await this.init();
    await this.must(["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", `https://github.com/${org}/${repo}.git`, `+refs/heads/${branch}:refs/fixup/main-head`]);
    const have = (await this.git(["cat-file", "-e", `${sha}^{commit}`])).code === 0;
    return have;
  }

  /**
   * Whether commit `sha` is in the cache, fetched by its id from `org/repo` when it is not. GitHub serves a commit by id after a force-push
   * took it off every branch, until it is garbage collected; false when it does not have the commit.
   * The commit gets a ref (one of 16, by its first digit): a fetch offers only commits that refs reach as ones it has,
   * so without it the next fetch would download this commit's history again. `timeoutMs` bounds the fetch.
   */
  async fetchCommit(org: string, repo: string, sha: string, o: { timeoutMs?: number } = {}): Promise<boolean> {
    await this.init();
    const have = async () => (await this.git(["cat-file", "-e", `${sha}^{commit}`])).code === 0;
    if (await have()) return true;
    const spec = /^([0-9a-f]{40}|[0-9a-f]{64})$/.test(sha) ? `+${sha}:refs/fixup/commit/${sha[0]}` : sha;
    await this.git(["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", `https://github.com/${org}/${repo}.git`, spec], o.timeoutMs === undefined ? {} : { timeoutMs: o.timeoutMs });
    return have();
  }

  /** The blob at `sha:path` as text with its mode, or why it can't be used. */
  async file(sha: string, path: string): Promise<{ ok: true; mode: string; content: string } | { ok: false; reason: string; tooLarge?: true }> {
    const t = await this.git(["ls-tree", sha, "--", path]);
    const m = t.stdout.match(/^(\d+) (\w+) [0-9a-f]+\t/);
    if (t.code !== 0 || !m) return { ok: false, reason: `${path} does not exist at the head commit` };
    if (m[2] !== "blob" || (m[1] !== "100644" && m[1] !== "100755")) return { ok: false, reason: `${path} is not a regular file` };
    const size = await this.git(["cat-file", "-s", `${sha}:${path}`]);
    if (size.code !== 0) return { ok: false, reason: `could not read ${path}` };
    if (Number(size.stdout.trim()) > MAX_FILE_BYTES) return { ok: false, reason: `${path} is over the size limit`, tooLarge: true };
    const r = await this.git(["cat-file", "blob", `${sha}:${path}`]);
    if (r.code !== 0) return { ok: false, reason: `could not read ${path}` };
    if (r.stdout.includes("\0")) return { ok: false, reason: `${path} is binary` };
    return { ok: true, mode: m[1]!, content: r.stdout };
  }

  /** Changes between two commits as `git diff-tree --raw` rows: [old mode, new mode, status, path]. */
  async rawChanges(from: string, to: string): Promise<string[][]> {
    const out = await this.must(["diff-tree", "-r", "--raw", "--no-renames", "-z", from, to]);
    const parts = out.split("\0").filter(Boolean);
    const rows: string[][] = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const [a, b, , , status] = parts[i]!.slice(1).split(" ");
      rows.push([a!, b!, status!, parts[i + 1]!]);
    }
    return rows;
  }

  async commit(tree: string, parent: string, message: string, who: { name: string; email: string }): Promise<string> {
    const env = { GIT_AUTHOR_NAME: who.name, GIT_AUTHOR_EMAIL: who.email, GIT_COMMITTER_NAME: who.name, GIT_COMMITTER_EMAIL: who.email };
    return (await this.must(["commit-tree", tree, "-p", parent, "-F", "-"], { input: message, env })).trim();
  }

  /** Fetches the base branch of the base repository and returns its commit. */
  async fetchBase(org: string, repo: string, branch: string, ref = `refs/fixup/base/${branch}`): Promise<string> {
    await this.init();
    await this.must(["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", `https://github.com/${org}/${repo}.git`, `+refs/heads/${branch}:${ref}`]);
    return (await this.must(["rev-parse", ref])).trim();
  }

  /**
   * The merge of `base` into `head` in memory (`git merge-tree --write-tree`, no working tree): the result tree, and the
   * conflicted paths when it has conflicts. The tree then holds conflict markers in those files.
   */
  async mergeTreeOf(head: string, base: string): Promise<{ clean: boolean; tree: string; conflicted: string[] }> {
    const r = await this.git(["-c", "merge.conflictStyle=merge", "merge-tree", "--write-tree", "--name-only", "-z", head, base]);
    // A kill also exits 1 (exec.ts), so the signal is read before code 1 counts as a conflict.
    if (r.signal) throw new GitKilledError(`git merge-tree failed: ${failReason(r)}`);
    if (r.code !== 0 && r.code !== 1) throw new Error(`git merge-tree failed: ${failReason(r)}`);
    const parts = r.stdout.split("\0");
    const tree = parts[0]!.trim();
    const conflicted: string[] = [];
    for (const f of parts.slice(1)) {
      if (f === "") break;
      conflicted.push(f);
    }
    if (!/^[0-9a-f]{40,64}$/.test(tree)) throw new Error("git merge-tree gave no tree");
    return { clean: r.code === 0, tree, conflicted };
  }

  /** The tree `tree` with the given files replaced by new content (same mode), built in a private index file. */
  async withFiles(tree: string, files: { path: string; mode: string; content: string }[], indexFile: string): Promise<string> {
    const env = { GIT_INDEX_FILE: indexFile };
    await this.must(["read-tree", tree], { env });
    for (const f of files) {
      const oid = (await this.must(["hash-object", "-w", "--no-filters", "--stdin"], { input: f.content })).trim();
      await this.must(["update-index", "--add", "--cacheinfo", `${f.mode},${oid},${f.path}`], { env });
    }
    return (await this.must(["write-tree"], { env })).trim();
  }

  /**
   * The first-parent commits of `head` committed since `sinceIso`, newest first and at most `max`: each one's id, commit time,
   * subject and the paths it changed against its first parent, as git has them (`-z`: never quoted or escaped).
   */
  async logSince(head: string, sinceIso: string, max: number): Promise<{ sha: string; at: string; subject: string; files: string[] }[]> {
    const out = await this.must(["log", "-z", "--first-parent", "--diff-merges=first-parent", "--no-renames", "--name-only", "--format=%x1e%H%x1f%cI%x1f%s", `--since=${sinceIso}`, "-n", String(max), head, "--"]);
    const commits: { sha: string; at: string; subject: string; files: string[] }[] = [];
    // NUL-ended fields: a commit's header (marked with \x1e), then its paths, the first one after a newline.
    let first = false;
    for (const field of out.split("\0")) {
      const [sha = "", at = "", subject = ""] = field.startsWith("\x1e") ? field.slice(1).split("\x1f") : [];
      const ms = Date.parse(at);
      if (/^[0-9a-f]{40,64}$/.test(sha) && !Number.isNaN(ms)) {
        commits.push({ sha, at: new Date(ms).toISOString(), subject, files: [] });
        first = true;
      } else if (field) {
        commits.at(-1)?.files.push(first ? field.replace(/^\n/, "") : field);
        first = false;
      }
    }
    return commits;
  }

  /** The unified diff from commit `from` to commit `to`, without external diff drivers or text conversion. */
  async diffText(from: string, to: string): Promise<string> {
    return this.must(["diff-tree", "-p", "-r", "--no-renames", "--no-ext-diff", "--no-textconv", from, to]);
  }

  /**
   * A commit of `tree` with the given parents, first parent first. `date` (git's date forms, e.g. `<unix seconds> +0000`) dates it
   * as author and committer; without it the commit takes the current time.
   */
  async commitMerge(tree: string, parents: string[], message: string, who: { name: string; email: string }, date?: string): Promise<string> {
    const env = {
      GIT_AUTHOR_NAME: who.name, GIT_AUTHOR_EMAIL: who.email, GIT_COMMITTER_NAME: who.name, GIT_COMMITTER_EMAIL: who.email,
      ...(date !== undefined && { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }),
    };
    return (await this.must(["commit-tree", tree, ...parents.flatMap((p) => ["-p", p]), "-F", "-"], { input: message, env })).trim();
  }
}
