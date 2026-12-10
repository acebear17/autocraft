// The maintainers' documents of a repository for a sandboxed call: AGENTS.md
// (stored as AGENTS.txt, so claude never loads it as project memory) and
// ROADMAP.md from the DEFAULT BRANCH, never from the pull request's head.
// One directory per repository and default-branch commit, outside the call's
// working directory, mounted read-only at /repo-docs. The directories are on a
// shared volume: every file system call here is asynchronous.
import { mkdir, mkdtemp, readdir, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { exec, fixupDir, Git } from "../github/git.ts";
import { checkoutRoot, pruneCheckoutsSoon } from "./checkout.ts";
import { SHARED_NAME } from "./command.ts";
import { ownerOf } from "../owners.ts";

/** Repository file name -> name in the docs directory. */
export const DOC_FILES: Record<string, string> = { "AGENTS.md": "AGENTS.txt", "ROADMAP.md": "ROADMAP.md" };
export const DOC_MAX_CHARS = 100_000;
const HEAD_TTL_MS = 5 * 60_000;
const MAX_AGE_MS = 24 * 3600_000;

export const docsRoot = (): string => join(dirname(checkoutRoot()), "repo-docs");

export type DocsDeps = {
  /** Head commit of the repository's default branch, or null. */
  headOf(repo: string, branch: string): Promise<string | null>;
  /** The docs at that commit, by repository file name; missing files are absent. */
  read(repo: string, branch: string, sha: string): Promise<Record<string, string>>;
};

/** Reads the docs of commit `sha` from the bare clone behind `g`. */
export async function docsAt(g: Git, sha: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const name of Object.keys(DOC_FILES)) {
    const f = await g.file(sha, name);
    if (f.ok) out[name] = f.content.slice(0, DOC_MAX_CHARS);
  }
  return out;
}

export function defaultDocsDeps(): DocsDeps {
  return {
    async headOf(repo, branch) {
      const { mainHeadOf } = await import("../github/fork.ts");
      return mainHeadOf(repo, branch);
    },
    async read(repo, branch, sha) {
      const g = new Git(exec, fixupDir(), repo);
      return (await g.fetchBranch(ownerOf(repo), repo, branch, sha)) ? docsAt(g, sha) : {};
    },
  };
}

const heads = new Map<string, { sha: string; at: number }>();

const exists = async (p: string): Promise<boolean> => {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
};

/**
 * The directory to mount at /repo-docs for `repo`, or null when its default branch has neither file
 * (or anything fails: the call then runs without the docs).
 */
export async function repoDocsFor(repo: string, branch: string, d: DocsDeps = defaultDocsDeps(), root = docsRoot(), now = Date.now()): Promise<string | null> {
  if (!SHARED_NAME.test(repo)) return null;
  try {
    const key = `${repo}@${branch}`;
    let h = heads.get(key);
    if (!h || now - h.at > HEAD_TTL_MS) {
      const sha = await d.headOf(repo, branch);
      if (!sha || !/^[0-9a-f]{40,64}$/.test(sha)) return null;
      h = { sha, at: now };
      heads.set(key, h);
    }
    const dest = join(root, repo, h.sha);
    if (!await exists(dest)) {
      const docs = await d.read(repo, branch, h.sha);
      // A directory of this call's own: calls for the same commit can run at once, and each publishes only a whole one.
      await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
      const tmp = await mkdtemp(`${dest}.tmp-`);
      for (const [name, text] of Object.entries(docs)) if (DOC_FILES[name]) await writeFile(join(tmp, DOC_FILES[name]!), text, { mode: 0o644 });
      try { await rename(tmp, dest); } catch (e) { await rm(tmp, { recursive: true, force: true }); if (!await exists(dest)) throw e; }
    } else {
      // A fresher time keeps the directory from the pruning below; pruning then sees an older time if this fails.
      const t = new Date();
      await utimes(dest, t, t).catch(() => {});
    }
    pruneCheckoutsSoon(root, MAX_AGE_MS);
    return (await readdir(dest)).length ? dest : null;
  } catch (e) {
    console.log(`  repo docs ${repo}: ${String((e as Error).message).slice(0, 150)}; asking without them`);
    return null;
  }
}

/** The repository a checkout under the checkout root belongs to (`<root>/<repo>/<sha>`), or undefined for any other directory. */
export function repoOfCheckout(dir: string): string | undefined {
  const repo = basename(dirname(dir));
  return dirname(dirname(dir)) === checkoutRoot() && SHARED_NAME.test(repo) ? repo : undefined;
}
