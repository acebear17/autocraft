// Readable URLs for items, batches. No framework imports: the server and the tests load this file directly.
import type { ItemKind } from "../api/types.ts";

// Owner of each visible repo, from `/api/repos/owners`, set before the app renders and after a repo is tracked. Repo names are
// unique across owners. A repo the API names no owner for gets no GitHub link.
let owners: Record<string, string> = {};
export const setRepoOwners = (next: Record<string, string>): void => { owners = next; };
/** The owner of a repo given as `owner/name`, or bare with an owner the API named; null otherwise. */
export const ownerOfRepo = (repo: string): string | null => (repo.includes("/") ? repo.slice(0, repo.indexOf("/")) : owners[repo] ?? null);
/** `owner/name` of a repo given bare or as `owner/name`; null when its owner is not known. */
export const repoSlug = (repo: string): string | null => { const o = ownerOfRepo(repo); return o === null ? null : `${o}/${shortRepo(repo)}`; };

/** The issue or PR on GitHub, or null when the repo's owner is not known. Without a known `kind` the issue URL is used; GitHub redirects /issues/N to the PR when N is one. */
export const githubItemUrl = (repo: string, number: number, kind?: ItemKind | null): string | null => {
  const o = ownerOfRepo(repo);
  return o === null ? null : `https://github.com/${o}/${encodeURIComponent(shortRepo(repo))}/${kind === "pr" ? "pull" : "issues"}/${number}`;
};

/** `/items/<repo>/<n>`; the repo is the short name the dashboard shows. */
export const itemPath = (repo: string, number: number): string => `/items/${encodeURIComponent(shortRepo(repo))}/${number}`;

export const readableQuery = (q: string): string => encodeURIComponent(q).replace(/%3A/gi, ":").replace(/%2C/gi, ",").replace(/%2F/gi, "/").replace(/%20/g, "+");

/** The Items list of a query, `/items?q=is:outside-held+author:eve`; `open` shows that item beside the list. */
export const itemsPath = (q: string, open?: { repo: string; number: number }): string =>
  `/items?q=${readableQuery(q)}${open ? `&open=${encodeURIComponent(shortRepo(open.repo))}/${open.number}` : ""}`;

/** A GitHub account's profile; an app's `name[bot]` login is the app's page. */
export const githubProfileUrl = (login: string): string =>
  login.endsWith("[bot]") ? `https://github.com/apps/${encodeURIComponent(login.slice(0, -"[bot]".length))}` : `https://github.com/${encodeURIComponent(login)}`;

/**
 * `photocraft#15343` for a GitHub issue or PR link such as `https://github.com/storytold/photocraft/pull/15343/files#r1`,
 * so a pasted link searches like a typed ref. Anything else comes back unchanged.
 */
export function githubUrlToRef(text: string): string {
  const m = /^\s*(?:https?:\/\/)?(?:www\.)?github\.com\/[^/\s]+\/([^/\s]+)\/(?:pull|issues)\/(\d+)(?:[/?#]\S*)?\s*$/i.exec(text);
  return m ? `${m[1]}#${m[2]}` : text;
}

/** `owner/designcraft` and `designcraft` name the same repo. */
export const shortRepo = (repo: string): string => repo.slice(repo.lastIndexOf("/") + 1);

/** The item a decision id names: `<repo>#<n>:<kind>...`, or a duplicate group's `<repo>:dupegroup:<n>` (its lowest item). */
export function decisionItem(id: string): { repo: string; number: number } | null {
  const m = /^([^#:/\s]+)(?:#|:dupegroup:)([1-9]\d*)(?::|$)/.exec(id);
  return m ? { repo: m[1]!, number: Number(m[2]) } : null;
}

/** A file at a commit on GitHub, at the given line, or null when the repo's owner is not known. */
export const githubBlobUrl = (repo: string, sha: string, path: string, line?: number): string | null => ownerOfRepo(repo) === null ? null :
  `https://github.com/${encodeURIComponent(ownerOfRepo(repo)!)}/${encodeURIComponent(shortRepo(repo))}/blob/${encodeURIComponent(sha)}/${path.split("/").map(encodeURIComponent).join("/")}${line ? `#L${line}` : ""}`;

