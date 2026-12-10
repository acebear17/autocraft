// Whether a PR's head branch lives on a fork: the one reading of the mirror's head repository that every fork rule uses.
import { knownOwner } from "../owners.ts";

/**
 * Whether a PR's head branch lives on a fork: its head repository (`head_repo`, `owner/name`) is not the repo itself. The one
 * reading every fork rule uses (the PR's landing, the push to its branch, crate mirror pulls, the author's write permission). An
 * unknown head repository (GitHub names none once the fork is deleted) and a repo whose owner is not known count as forks, the
 * stricter reading.
 */
export function isFork(row: { repo: string; head_repo: string | null | undefined }): boolean {
  const owner = knownOwner(row.repo);
  return !row.head_repo || owner === null || row.head_repo.toLowerCase() !== `${owner}/${row.repo}`.toLowerCase();
}
