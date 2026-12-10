// Whether a repo has upstream CI at all; shared by the merge queue, Verify and the database migration.
import { loadRepoCiSignals } from "../data/mirror/index.ts";
import { readConfig } from "../data/control/index.ts";
import type { Db } from "../db/index.ts";

/** Checks of the repo's most recent PRs that were read; a repo has no CI when none of them ever reported a check. */
export const NO_CI_SAMPLE = 20;
/** Whether any checks of the repo were read yet; before that, whether it has CI is unknown. */
export const repoChecksKnown = async (db: Db, repo: string): Promise<boolean> => (await loadRepoCiSignals(db, [repo])).get(repo)?.known ?? false;
/**
 * True when the repo has checks fetched for some PRs and none of the latest NO_CI_SAMPLE reported any. A repo whose CI AutoCraft
 * runs (repo setting `ci`, src/autoci) has CI, also before its first "AutoCraft CI" check is read.
 */
export async function repoHasNoCi(db: Db, repo: string): Promise<boolean> {
  return (await reposWithNoCi(db, [repo])).has(repo);
}

/** repoHasNoCi() for the named repos, or every repo, from one reading of each repo's latest NO_CI_SAMPLE checks. */
export async function reposWithNoCi(db: Db, repos?: string[]): Promise<Set<string>> {
  const none = [...await loadRepoCiSignals(db, repos)].filter(([, s]) => s.noCi).map(([repo]) => repo);
  if (!none.length) return new Set();
  const cfg = await readConfig(db, none.map((r) => `ci:${r}`));
  return new Set(none.filter((r) => cfg.repo(r).ci !== "autocraft"));
}
