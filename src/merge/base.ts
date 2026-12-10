// What may merge into which base: the default branch only.
import { dropCachedDiff } from "../task/review/diff.ts";
import { applyLocal, loadRepos } from "../data/mirror/index.ts";
import type { Db } from "../db/index.ts";

async function defaultBranchOf(db: Db, repo: string): Promise<string | null> {
  return (await loadRepos(db, { names: [repo] })).get(repo)?.default_branch ?? null;
}

/** Why a PR may not merge into its current base, or null: it merges into the default branch only. */
export async function baseRefusal(db: Db, repo: string, liveBase: string): Promise<string | null> {
  const main = await defaultBranchOf(db, repo);
  return main && liveBase !== main ? `the base branch is ${liveBase}, not the default branch ${main}` : null;
}

/**
 * A live read found the PR on another base than the mirror holds: the mirror takes the live base and the cached diff of the
 * old base is dropped. `keepDiff`: the cached diff was just read against the live base (a review's own read), so it stays.
 */
export async function recordLiveBase(db: Db, repo: string, number: number, head: string, liveBase: string, o: { by?: string; keepDiff?: boolean } = {}): Promise<void> {
  if (!o.keepDiff) dropCachedDiff(repo, number, head);
  await applyLocal(db, [{ kind: "base", repo, number, baseRef: liveBase, head, keepDiff: o.keepDiff, ...(o.by ? { by: o.by } : {}) }]);
}
