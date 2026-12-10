// The checks each repo's default branch requires (its rules and branch protection), as the merge train last read them from
// GitHub (src/merge/train/ci.ts requiredOf). Process memory: a process that has not read them has none.

/** How long a reading serves the train before it reads the rules again: rules change rarely. */
export const REQUIRED_KEEP_MS = 10 * 60_000;

const memo = new Map<string, { at: number; names: Set<string> | null }>();

/** The newest reading of `repo`'s required checks: when (ms) and the names, null when GitHub could not be read then. */
export function recalledRequired(repo: string): { at: number; names: Set<string> | null } | undefined {
  return memo.get(repo);
}

export function rememberRequired(repo: string, at: number, names: Set<string> | null): void {
  memo.set(repo, { at, names });
}
