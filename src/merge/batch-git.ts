// Git side of an integration batch, in the same locked-down bare cache repository as the fix-up step: merges
// are computed in memory with `git merge-tree`, so no working tree exists and no hook, filter or repo code runs.
import { failReason, Git } from "../github/git.ts";

export class BatchGit extends Git {
  /** Fetches the default branch and returns its head commit. */
  async fetchMain(org: string, repo: string, branch: string): Promise<string> {
    await this.init();
    await this.must(["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", `https://github.com/${org}/${repo}.git`, `+refs/heads/${branch}:refs/batch/main`]);
    return (await this.must(["rev-parse", "refs/batch/main"])).trim();
  }

  /** The tree of merging commit `b` into `a`, or null when they conflict. */
  async mergeTree(a: string, b: string): Promise<string | null> {
    const r = await this.git(["merge-tree", "--write-tree", "--no-messages", a, b]);
    if (r.code === 1) return null;
    if (r.code !== 0) throw new Error(`git merge-tree failed: ${failReason(r)}`);
    return r.stdout.split("\n")[0]!.trim();
  }

  /**
   * Keeps a merge train car's tip under `refs/batch/car/<id>`, so a car built on it finds the commit after the cache is collected, and
   * drops the refs of the cars not in `live`.
   */
  async keepCar(id: number, sha: string, live: readonly number[]): Promise<void> {
    await this.git(["update-ref", `refs/batch/car/${id}`, sha]);
    const refs = await this.git(["for-each-ref", "--format=%(refname)", "refs/batch/car/"]);
    for (const ref of refs.code === 0 ? refs.stdout.split("\n").map((l) => l.trim()).filter(Boolean) : []) {
      const n = Number(ref.slice("refs/batch/car/".length));
      if (Number.isInteger(n) && n !== id && !live.includes(n)) await this.git(["update-ref", "-d", ref]);
    }
  }

  /** Whether a car's tip is in the cache, fetched from the branch it was pushed to (`fork`, `<owner>/<repo>`) when it is not. */
  async haveCar(car: { id: number; commit_sha: string; branch: string; fork: string | null }): Promise<boolean> {
    await this.init();
    const have = async () => (await this.git(["cat-file", "-e", `${car.commit_sha}^{commit}`])).code === 0;
    if (await have()) return true;
    if (!car.fork) return false;
    const r = await this.git(["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", `https://github.com/${car.fork}.git`, `+refs/heads/${car.branch}:refs/batch/car/${car.id}`]);
    return r.code === 0 && await have();
  }

  /** The tree of commit `sha`. */
  async treeOf(sha: string): Promise<string> {
    return (await this.must(["rev-parse", `${sha}^{tree}`])).trim();
  }

  /** Whether commit `sha` is in the cache. */
  async hasCommit(sha: string): Promise<boolean> {
    return (await this.git(["cat-file", "-e", `${sha}^{commit}`])).code === 0;
  }

  /**
   * Whether commit `sha` is in the cache, fetched from `branch` of `remote` (owner/name) when it is not: `kept`; `gone` when GitHub
   * shows it is no longer there (the fetch finds no such object or repository, or the branch is gone or holds another commit);
   * `unknown` when the fetch failed for any other reason (the network, GitHub), which says nothing about the commit.
   */
  async keptCommit(sha: string, remote?: string, branch?: string): Promise<"kept" | "gone" | "unknown"> {
    if (await this.hasCommit(sha)) return "kept";
    if (!remote || !/^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9._-]+$/.test(remote)) return "gone";
    const url = `https://github.com/${remote}.git`;
    const f = await this.git(["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", url, sha]);
    if (await this.hasCommit(sha)) return "kept";
    if (GONE.test(f.stderr)) return "gone";
    if (!branch || branch.startsWith("-")) return "unknown";
    const ls = await this.git(["ls-remote", url, `refs/heads/${branch}`]);
    if (ls.code !== 0) return GONE.test(ls.stderr) ? "gone" : "unknown";
    return ls.stdout.trim().split(/\s/)[0] === sha ? "unknown" : "gone";
  }

  /** Whether tree `sha` is in the cache. */
  async hasTree(sha: string): Promise<boolean> {
    return (await this.git(["cat-file", "-e", `${sha}^{tree}`])).code === 0;
  }

  /**
   * A merge commit with the given parents. `date` (git's date forms, e.g. `<unix seconds> +0000`) dates it as author and committer;
   * without it the commit takes the current time. `who` commits it; `author`, by default `who`, is its author.
   */
  async mergeCommit(tree: string, parents: string[], message: string, who: { name: string; email: string }, date?: string, author: { name: string; email: string } = who): Promise<string> {
    const env = {
      GIT_AUTHOR_NAME: author.name, GIT_AUTHOR_EMAIL: author.email, GIT_COMMITTER_NAME: who.name, GIT_COMMITTER_EMAIL: who.email,
      ...(date !== undefined && { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }),
    };
    return (await this.must(["commit-tree", tree, ...parents.flatMap((p) => ["-p", p]), "-F", "-"], { input: message, env })).trim();
  }

  /**
   * The date of a merge commit of `parents`: the latest committer date among them. The same parents give the same date, so a car
   * rebuilt on the same base with the same heads is the same commit and keeps its CI run.
   */
  async fixedDate(parents: readonly string[]): Promise<string> {
    // `git log --no-walk` reads only the commits; `git show` of a merge reads its parents' trees, which a partial fetch may lack.
    const out = await this.must(["log", "--no-walk=unsorted", "--format=%ct", ...parents]);
    const latest = Math.max(0, ...out.split("\n").map((l) => Number(l.trim())).filter(Number.isFinite));
    return `${latest} +0000`;
  }
}

/** git's words for an object or repository the server does not have. */
const GONE = /not our ref|not found|couldn't find remote ref|unadvertised object/i;
