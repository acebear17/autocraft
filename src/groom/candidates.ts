// Which of AutoCraft's own open issues have work that landed on the default branch: deterministic, no model. Two sources:
// pull requests the mirror shows merged into the default branch after the issue was opened that name the issue (a closing link,
// a closing keyword or a #mention), and, on the daily sweep, commits the issue's timeline shows referring to it that the
// default branch contains. Open pull requests, pull requests closed unmerged or merged into another branch, and commits off
// the default branch are never references.
import { textRefs } from "../core/open-prs.ts";
import type { MergedPr } from "../data/groom/index.ts";
import type { Querier } from "../mirror.ts";
import { ownerOf, slugOf } from "../owners.ts";
import { FOLLOWUP_LABEL } from "../effects/followup-template.ts";

/**
 * A reference of an issue: `pr:<n>` (a merged pull request), `commit:<sha>`, or `file:<sha>` (a commit that changed the file a
 * follow-up's Location names, `location`). `at`: when it landed, when known.
 */
export type Reference = { key: string; at: string | null; pr?: number; sha?: string; location?: string };

export const prKey = (n: number): string => `pr:${n}`;
export const commitKey = (sha: string): string => `commit:${sha}`;
export const fileKey = (sha: string): string => `file:${sha}`;

/** Whether an own issue is a follow-up: it has the follow-up label, or its text starts a line with "Follow-up to" as the filing writes it. */
export const isFollowUp = (issue: { body: string; labels: readonly string[] }): boolean => issue.labels.includes(FOLLOWUP_LABEL.name) || /^Follow-up to /m.test(issue.body);

/**
 * The newest commit on the default branch `branch` that changed `file` after `since`, or null when none did. A failed read
 * throws, so the file is looked at again on the next sweep.
 */
export async function locationChange(gh: GhRead, repo: string, branch: string, file: string, since: string): Promise<{ sha: string; at: string | null; title: string } | null> {
  const path = `repos/${slugOf(repo)}/commits?sha=${encodeURIComponent(branch)}&path=${encodeURIComponent(file)}&since=${encodeURIComponent(since)}&per_page=1`;
  const r = await gh(["api", path, "--jq", ".[0] | select(. != null) | [.sha, (.commit.committer.date // \"\"), (.commit.message | split(\"\\n\")[0])] | @tsv"]);
  if (r.code !== 0) throw new Error(`commits of ${file}: ${r.err.trim().slice(0, 200) || `exit code ${r.code}`}`);
  const [sha, at, title] = r.out.trim().split("\t");
  if (!sha || !/^[0-9a-f]{40}$/.test(sha)) return null;
  return { sha, at: at || null, title: title ?? "" };
}

/** The pull requests GitHub associates with commit `sha`. A failed read throws, so the commit is looked at again on the next sweep. */
export async function pullsOfCommit(gh: GhRead, repo: string, sha: string): Promise<number[]> {
  const r = await gh(["api", `repos/${slugOf(repo)}/commits/${sha}/pulls`, "--jq", ".[].number"]);
  if (r.code !== 0) throw new Error(`pull requests of ${sha.slice(0, 7)}: ${r.err.trim().slice(0, 200) || `exit code ${r.code}`}`);
  return r.out.split("\n").map(Number).filter((n) => Number.isInteger(n) && n > 0);
}

const numbers = (v: unknown): number[] => (Array.isArray(v) ? v.filter((n): n is number => Number.isInteger(n)) : []);
const parsed = (s: string | null): unknown => { try { return s === null ? null : JSON.parse(s); } catch { return null; } };

/** The issue numbers a merged pull request names: its closing links, and every #n of its title and body (closing keywords included). */
export function namedIssues(pr: MergedPr): Set<number> {
  const out = new Set(numbers(parsed(pr.closingIssues)));
  let refs = parsed(pr.textRefs);
  if (!Array.isArray(refs)) refs = parsed(textRefs(pr.title, pr.body));
  if (Array.isArray(refs)) for (const n of [...numbers(refs[0]), ...numbers(refs[1])]) out.add(n);
  return out;
}

/**
 * The merged pull requests that name each issue of `issues`, by issue number: only those merged after the issue was opened
 * (`prs` holds only merges into the default branch). An issue without any is left out.
 */
export function mergedReferences(issues: readonly { number: number; createdAt: string | null }[], prs: readonly MergedPr[]): Map<number, Reference[]> {
  const opened = new Map(issues.map((i) => [i.number, i.createdAt ?? ""]));
  const out = new Map<number, Reference[]>();
  for (const pr of prs) {
    for (const n of namedIssues(pr)) {
      const at = opened.get(n);
      if (at === undefined || n === pr.number || pr.mergedAt <= at) continue;
      (out.get(n) ?? out.set(n, []).get(n)!).push({ key: prKey(pr.number), at: pr.mergedAt, pr: pr.number });
    }
  }
  return out;
}

/** Issues one timeline query reads. */
export const TIMELINE_BATCH = 25;

/** Events one timeline page reads, and pages read per issue (so a timeline of more than TIMELINE_PAGES * 100 events is read in part). */
export const TIMELINE_PAGE = 100;
export const TIMELINE_PAGES = 50;

/**
 * The commit references in the timelines of `issues`: one aliased field per issue, the page after the cursor `after` has for it.
 * Only the first 5 pull requests of a commit are read: they serve to recognise a commit of a pull request that is a reference
 * already, so a commit with more of them at worst shows once more beside those references.
 */
export const timelineQuery = (issues: readonly number[], after: ReadonlyMap<number, string> = new Map()) => `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {${issues.map((n) => `
    i${n}: issue(number: ${n}) { timelineItems(first: ${TIMELINE_PAGE}${after.has(n) ? `, after: ${JSON.stringify(after.get(n))}` : ""}, itemTypes: [REFERENCED_EVENT]) { pageInfo { hasNextPage endCursor } nodes { ... on ReferencedEvent { createdAt isCrossRepository commit { oid messageHeadline associatedPullRequests(first: 5) { nodes { number } } } } } } }`).join("")}
  }
}`;

/** A commit an issue's timeline shows referring to it, with the pull requests GitHub associates with the commit. */
export type TimelineCommit = { sha: string; at: string; title: string; prs: number[] };

type TimelineNode = { createdAt?: string; isCrossRepository?: boolean; commit?: { oid?: string; messageHeadline?: string; associatedPullRequests?: { nodes?: ({ number?: number } | null)[] } } | null } | null;
type TimelineData = { repository?: Record<string, { timelineItems?: { pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } | null; nodes?: TimelineNode[] } } | null> };

/** The cursor of the next page of each issue's timeline that has one. */
export function nextPages(data: unknown, issues: readonly number[]): Map<number, string> {
  const repo = (data as TimelineData | null)?.repository ?? {};
  const out = new Map<number, string>();
  for (const n of issues) {
    const page = repo[`i${n}`]?.timelineItems?.pageInfo;
    if (page?.hasNextPage && page.endCursor) out.set(n, page.endCursor);
  }
  return out;
}

/** The same-repository commits of each issue's timeline page, first reference of each commit only (`seen`: commits of earlier pages). */
export function parseTimeline(data: unknown, issues: readonly number[], seen: ReadonlyMap<number, ReadonlySet<string>> = new Map()): Map<number, TimelineCommit[]> {
  const repo = (data as TimelineData | null)?.repository ?? {};
  const out = new Map<number, TimelineCommit[]>();
  for (const n of issues) {
    const known = new Set(seen.get(n) ?? []);
    const list: TimelineCommit[] = [];
    for (const e of repo[`i${n}`]?.timelineItems?.nodes ?? []) {
      const sha = e?.commit?.oid;
      if (!e || e.isCrossRepository || !sha || !/^[0-9a-f]{40}$/.test(sha) || known.has(sha)) continue;
      known.add(sha);
      list.push({ sha, at: e.createdAt ?? "", title: e.commit?.messageHeadline ?? "", prs: (e.commit?.associatedPullRequests?.nodes ?? []).flatMap((p) => (Number.isInteger(p?.number) ? [p!.number!] : [])) });
    }
    if (list.length) out.set(n, list);
  }
  return out;
}

/** Reads the commit references of `issues` in batches of TIMELINE_BATCH, following each timeline's pages. */
export async function readTimelines(q: Querier, repo: string, issues: readonly number[]): Promise<Map<number, TimelineCommit[]>> {
  const out = new Map<number, TimelineCommit[]>();
  for (let i = 0; i < issues.length; i += TIMELINE_BATCH) {
    let part: readonly number[] = issues.slice(i, i + TIMELINE_BATCH);
    let after = new Map<number, string>();
    for (let page = 0; part.length && page < TIMELINE_PAGES; page++) {
      const data = await q.query(timelineQuery(part, after), { owner: ownerOf(repo), name: repo });
      for (const [n, list] of parseTimeline(data, part, new Map([...out].map(([k, v]) => [k, new Set(v.map((c) => c.sha))])))) out.set(n, [...(out.get(n) ?? []), ...list]);
      const next = nextPages(data, part);
      // A cursor that did not move ends that timeline, so a repeating answer cannot loop.
      for (const [n, c] of next) if (after.get(n) === c) next.delete(n);
      part = [...next.keys()];
      after = next;
    }
  }
  return out;
}

/** A read of GitHub through gh (src/task/review/diff.ts gh): exit code and output. */
export type GhRead = (args: string[]) => Promise<{ code: number | null; out: string; err: string }>;

/**
 * Whether the default branch `branch` contains `sha`: GitHub's compare of the branch with the commit is `behind` (the commit is
 * an ancestor of the branch) or `identical`. A failed read throws, so the commit is looked at again on the next sweep.
 */
export async function onDefaultBranch(gh: GhRead, repo: string, branch: string, sha: string): Promise<boolean> {
  const r = await gh(["api", `repos/${slugOf(repo)}/compare/${encodeURIComponent(branch)}...${sha}`, "--jq", ".status"]);
  if (r.code !== 0) throw new Error(`compare ${branch}...${sha.slice(0, 7)}: ${r.err.trim().slice(0, 200) || `exit code ${r.code}`}`);
  const status = r.out.trim();
  return status === "behind" || status === "identical";
}
