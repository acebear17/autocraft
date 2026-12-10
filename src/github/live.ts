// The live read before a person's write: what GitHub says about the item now.
import type { Querier } from "../mirror.ts";
import { ownerOf } from "../owners.ts";

export type Live = { id: string; type: "Issue" | "PullRequest"; state: string; head: string | null };

export const READ = `query($owner: String!, $name: String!, $n: Int!) {
  repository(owner: $owner, name: $name) {
    issueOrPullRequest(number: $n) {
      __typename
      ... on Issue { id state }
      ... on PullRequest { id state headRefOid }
    }
  }
}`;

/** An issue now, with the authors of its latest comments (at most 100; null: a deleted account) and how many it has in all. */
export type LiveIssue = { id: string; state: string; total: number; authors: (string | null)[] };

export const ISSUE_READ = `query($owner: String!, $name: String!, $n: Int!) {
  repository(owner: $owner, name: $name) {
    issueOrPullRequest(number: $n) {
      __typename
      ... on Issue { id state comments(last: 100) { totalCount nodes { author { login } } } }
    }
  }
}`;

/**
 * The live read of an issue with its latest comments' authors, or null when the number is missing or is a pull request. An answer
 * without the comments gives a total of Infinity, so it is never taken for an issue no one commented on.
 */
export async function readLiveIssue(q: Querier, repo: string, n: number): Promise<LiveIssue | null> {
  type Node = { __typename: string; id: string; state: string; comments?: { totalCount: number; nodes?: ({ author?: { login: string } | null } | null)[] | null } | null };
  const d = await q.query(ISSUE_READ, { owner: ownerOf(repo), name: repo, n }) as { repository?: { issueOrPullRequest?: Node | null } };
  const x = d.repository?.issueOrPullRequest;
  if (!x || x.__typename !== "Issue") return null;
  const c = x.comments;
  return { id: x.id, state: x.state, total: c && c.nodes ? c.totalCount : Infinity, authors: (c?.nodes ?? []).map((m) => m?.author?.login ?? null) };
}

export async function readLive(q: Querier, repo: string, n: number): Promise<Live | null> {
  const d = await q.query(READ, { owner: ownerOf(repo), name: repo, n }) as { repository?: { issueOrPullRequest?: { __typename: string; id: string; state: string; headRefOid?: string } | null } };
  const x = d.repository?.issueOrPullRequest;
  if (!x) return null;
  return { id: x.id, type: x.__typename === "PullRequest" ? "PullRequest" : "Issue", state: x.state, head: x.headRefOid ?? null };
}
