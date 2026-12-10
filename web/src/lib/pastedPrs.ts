// The PRs a pasted text names, for the box in the Landing queue page's Add overlay (src/modules/maintain/core/AddPr.tsx). No framework
// imports: the tests load this file directly.
import { t } from "../../../src/i18n/index.ts";
import { ownerOfRepo, shortRepo } from "./links.ts";

export type Pr = { repo: string; number: number };

/**
 * The PRs a pasted text names, each once: GitHub pull request links, `owner/repo#12` and `repo#12`, split on spaces, commas and
 * lines; `#12` or `12` only when the sender runs one repo. `repos` are the bare names of the repos the sender runs, as /api/me gives
 * them, and `ownerOf` gives a repo's owner (by default the dashboard's map from /api/repos/owners). A link or `owner/repo#12` names
 * its owner, so it matches only a repo of that name whose known owner is that one, both ignoring case; a repo with no known owner
 * matches none. A short name matches only when one repo the sender runs has it. Each PR's `repo` is the bare name. `skipped` holds
 * what it could not read, or a repo the sender does not run.
 */
export function readPrs(text: string, repos: readonly string[], ownerOf: (repo: string) => string | null = ownerOfRepo): { prs: Pr[]; skipped: string[] } {
  const prs: Pr[] = [];
  const skipped: string[] = [];
  for (const token of text.split(/[\s,;]+/).filter(Boolean)) {
    const url = /github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)/i.exec(token);
    const ref = url ? [`${url[1]}/${url[2]}`, url[3]!] : /^(?:([\w.-]+(?:\/[\w.-]+)?)#|#)?(\d+)$/.exec(token)?.slice(1);
    if (!ref) { skipped.push(token); continue; }
    const [name, n] = ref;
    const number = Number(n);
    if (!Number.isSafeInteger(number) || number <= 0) { skipped.push(t("{ref} (not a PR number)", { ref: token })); continue; }
    const named = name?.toLowerCase();
    const slash = named?.indexOf("/") ?? -1;
    const found = !named ? (repos.length === 1 ? [repos[0]!] : [])
      : slash >= 0
        ? repos.filter((r) => shortRepo(r).toLowerCase() === named.slice(slash + 1) && ownerOf(r)?.toLowerCase() === named.slice(0, slash))
        : repos.filter((r) => shortRepo(r).toLowerCase() === named);
    if (found.length > 1) { skipped.push(t("{ref} (more than one repo has that name: use owner/repo#12)", { ref: token })); continue; }
    const repo = found[0];
    if (!repo) { skipped.push(name ? t("{ref} (you cannot merge in {repo})", { ref: token, repo: name }) : t("{ref} (name the repo: repo#12)", { ref: token })); continue; }
    if (!prs.some((p) => p.repo === repo && p.number === number)) prs.push({ repo, number });
  }
  return { prs, skipped };
}
