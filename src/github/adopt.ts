// Adopting an open PR found by its branch name: only one the pipeline's own account opened, from one of its own head owners, against the given base (any base when null).
import { ownLogins, plainLogin as plain } from "./identity.ts";
import type { Db } from "../db/index.ts";

/**
 * `gh pr list` arguments' `--json` fields and `--jq` filter for the URLs of the PRs the pipeline may adopt; `withHead`: each line is
 * the URL and the PR's head commit, tab-separated.
 */
export async function ownPrSelect(db: Db, repo: string, headOwners: string[], base: string | null, o: { withHead?: boolean } = {}): Promise<{ json: string; jq: string }> {
  const logins = [...await ownLogins(db, repo)].map(plain);
  const out = o.withHead ? "[.url, .headRefOid] | @tsv" : ".url";
  return {
    json: `url,headRepositoryOwner,author,baseRefName${o.withHead ? ",headRefOid" : ""}`,
    jq: `.[] | select(${base === null ? "true" : `.baseRefName == ${JSON.stringify(base)}`} and (.headRepositoryOwner.login | IN(${JSON.stringify(headOwners)}[])) and ((.author.login // "" | ascii_downcase | sub("^app/"; "") | sub("\\\\[bot\\\\]$"; "")) | IN(${JSON.stringify(logins)}[]))) | ${out}`,
  };
}
