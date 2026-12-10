// Where commits sit on a repository's default branch, read with git in a cache that holds the branch: the first commit of its
// first-parent history that holds a commit, and the commit a set of pins on that repository needs (the highest needed).
import type { Git } from "../github/git.ts";

/**
 * The oldest commit of `tip`'s first-parent history that holds `sha` (an ancestor of `tip`): `sha` itself when that history
 * passes through it, else the merge that brought it in. Once a commit of that history holds it every later one does, so the
 * history is searched by halves.
 */
export async function firstHolding(git: Git, sha: string, tip: string): Promise<string> {
  const chain = (await git.must(["rev-list", "--first-parent", tip, `^${sha}`])).split("\n").map((x) => x.trim()).filter(Boolean);
  if (!chain.length) return sha;
  let lo = 0, hi = chain.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (await holds(git, sha, chain[mid]!)) lo = mid;
    else hi = mid - 1;
  }
  const first = chain[lo]!;
  const parent = (await git.git(["rev-parse", "--verify", "--quiet", `${first}^1`])).stdout.trim();
  return parent === sha ? sha : first;
}

/** Whether commit `of` holds `sha`: `sha` is `of` or one of its ancestors (git merge-base --is-ancestor). Throws when git cannot tell. */
export async function isAncestor(git: Git, sha: string, of: string): Promise<boolean> {
  return holds(git, sha, of);
}

/** Whether commit `c` holds `sha` (git merge-base --is-ancestor). */
async function holds(git: Git, sha: string, c: string): Promise<boolean> {
  const r = await git.git(["merge-base", "--is-ancestor", sha, c]);
  if (r.code !== 0 && r.code !== 1) throw new Error(`git merge-base failed: ${r.stderr.trim()}`);
  return r.code === 0;
}

/**
 * The commit that pins at `commits` on one repository all move to: the oldest commit of the default branch's first-parent
 * history (from `tip`, its head) that holds every one of them. For commits on one line of that history it is the newest of
 * them; for commits on two sides of a merge, the merge that joins them. Null when one of them is not on the branch: such a
 * pin is not the train's to move (src/item/next.ts waits for it, or a person let it go as it is). That includes a commit
 * the cache does not hold (a fork's commit, an unmerged branch, one force-pushed away, a mistyped id): the cache holds
 * every commit of the branch, so one it lacks is not on it.
 */
export async function highestNeeded(git: Git, tip: string, commits: readonly string[]): Promise<string | null> {
  let best: string | null = null;
  for (const c of new Set(commits)) {
    if ((await git.git(["cat-file", "-e", `${c}^{commit}`])).code !== 0) return null;
    if (!(await holds(git, c, tip))) return null;
    const first = await firstHolding(git, c, tip);
    if (best === null || (first !== best && await holds(git, best, first))) best = first;
  }
  return best;
}
