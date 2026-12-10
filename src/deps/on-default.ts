// Whether the commit a PR head pins a tracked repo to is on one of that repo's integration branches (an ancestor of the
// branch's head, or the head itself): its default branch, or a branch its pull requests merge into (integrationBranches). A
// merge goes into a car only with every such pin there (src/item/next.ts linkNext); a pin that is not is checked again when
// the upstream's default branch moves, and each OFF_DEFAULT_RECHECK_MS. Read from GitHub by the sync, never in an item's step.
import type { Field } from "../github/aliased.ts";
import { perAlias } from "../github/aliased.ts";
import type { Querier } from "../mirror.ts";
import { DEPS_GIVE_UP_FAILS, depsBackoffMs } from "./policy.ts";
import type { DepPin, OnDefault } from "./reader.ts";

/**
 * A checked pin as the merge sees it: on the default branch, off it, no answer yet (`checking`, tried again on the infra retry
 * series), or no answer after that series (`failed`, held like `off`).
 */
export type PinCheck = "on" | "off" | "checking" | "failed";
export const pinCheck = (d: OnDefault): PinCheck =>
  d.on === true ? "on" : d.on === false ? "off" : (d.fails ?? 0) >= DEPS_GIVE_UP_FAILS ? "failed" : "checking";

export { OFF_DEFAULT_MOVES } from "../item/contract.ts";

/** Whether a try that got no answer (`fails` on record) may go again: its infra backoff ran out. */
export const tryDue = (d: OnDefault, nowMs: number): boolean => !d.fails || !d.at || nowMs - Date.parse(d.at) >= depsBackoffMs(d.fails);

/**
 * Whether the head changes pin `p` compared with its repo's default branch (`base`: that branch's stored pins, repo_deps): no
 * pin there of the same repo builds the same commit. Only such pins must be on their upstream's default branch: a pin the PR
 * leaves as the default branch has it changes nothing the merge brings. The function compares any pin; its callers skip a head
 * whose complete file list touches no manifest, since that head only inherits its pins (pinsInherited).
 */
export function changedFrom(base: readonly DepPin[], p: DepPin): boolean {
  const commit = pinCommit(p);
  const repo = p.repo.toLowerCase();
  return !base.some((b) => b.repo.toLowerCase() === repo && pinCommit(b) === commit);
}

/**
 * GitHub's answer for one commit: the default branch head it compared with, and whether an integration branch holds the
 * commit; `branch`: the one other than the default branch that does; `branches`: the upstream's integration branches other
 * than its default branch, as read with it.
 */
export type Reading = { main: string; on: boolean; branch?: string; branches?: string[]; merged?: MergedPr };
/**
 * A pull request of the upstream that holds a commit no integration branch holds, merged into an integration branch by a
 * squash or rebase (its merge commit is another commit): `number` and that merge commit, which an autorepin pins to.
 */
export type MergedPr = { number: number; commit: string };

/**
 * An upstream's integration branches besides its default branch: those at least INTEGRATION_MERGES of its pull requests merged
 * into within INTEGRATION_DAYS, among the last INTEGRATION_SAMPLE merged ones GitHub returns. A commit on one is as settled as one
 * on the default branch (a repo that merges its work into `next`, say). Read with every check, so a branch that stops taking
 * merges stops counting.
 */
export const INTEGRATION_MERGES = 3;
export const INTEGRATION_DAYS = 30;
const INTEGRATION_SAMPLE = 50;

/** The branches other than `defaultBranch` that INTEGRATION_MERGES of `merged` went into within INTEGRATION_DAYS of `nowMs`, most merges first. */
export function integrationBranches(merged: readonly { base: string; mergedAt: string | null }[], defaultBranch: string | null, nowMs: number): string[] {
  const counts = new Map<string, number>();
  for (const m of merged) {
    const at = Date.parse(m.mergedAt ?? "");
    if (!m.base || m.base === defaultBranch || !Number.isFinite(at) || nowMs - at > INTEGRATION_DAYS * 86_400_000) continue;
    counts.set(m.base, (counts.get(m.base) ?? 0) + 1);
  }
  return [...counts].filter(([, n]) => n >= INTEGRATION_MERGES).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([b]) => b);
}

/** The GraphQL selection of a repository's last merged pull requests that integrationBranches counts. */
export const MERGED_PRS_FIELD = `pullRequests(states: MERGED, first: ${INTEGRATION_SAMPLE}, orderBy: { field: UPDATED_AT, direction: DESC }) { nodes { baseRefName mergedAt } }`;
type MergedNodes = { nodes?: ({ baseRefName?: string; mergedAt?: string | null } | null)[] } | null | undefined;
/** The merged pull requests of a MERGED_PRS_FIELD answer. */
export const mergedOf = (prs: MergedNodes): { base: string; mergedAt: string | null }[] =>
  (prs?.nodes ?? []).flatMap((n) => (n?.baseRefName ? [{ base: n.baseRefName, mergedAt: n.mergedAt ?? null }] : []));

const SHA = /^[0-9a-f]{40}$/;

/** The commit a pin builds: the one the lockfile resolved, else a full `rev`; null when neither says (a branch with no lockfile). */
export function pinCommit(p: Pick<DepPin, "how" | "ref" | "commit">): string | null {
  const c = (p.commit ?? (p.how === "rev" ? p.ref : null))?.toLowerCase() ?? null;
  return c && SHA.test(c) ? c : null;
}

/** One commit of an upstream to check: `slug` its `owner/name`, `main` its default branch head in the mirror, when known. */
export type DefaultAsk = { slug: string; commit: string; main: string | null };

/** The comparison of the default branch with `commit`; `branches`: with the merged pull requests that name the integration branches. */
const compareField = (slug: string, commit: string, branches: boolean): Field => {
  const [o, n] = slug.split("/") as [string, string];
  return {
    vars: { o, n, h: commit },
    decl: "$o: String!, $n: String!, $h: String!",
    body: `repository(owner: $o, name: $n) { defaultBranchRef { name target { oid } compare(headRef: $h) { status } }${branches ? ` ${MERGED_PRS_FIELD}` : ""} ${HOLDING_FIELD} }`,
  };
};

/** The comparison of branch `branch` with `commit`. */
const branchField = (slug: string, branch: string, commit: string): Field => {
  const [o, n] = slug.split("/") as [string, string];
  return {
    vars: { o, n, r: `refs/heads/${branch}`, h: commit },
    decl: "$o: String!, $n: String!, $r: String!, $h: String!",
    body: "repository(owner: $o, name: $n) { ref(qualifiedName: $r) { compare(headRef: $h) { status } } }",
  };
};

/** The pull requests GitHub associates with the commit `$h` (those whose commits hold it, merged or open). */
const HOLDING_FIELD = "object(expression: $h) { ... on Commit { associatedPullRequests(first: 5) { nodes { number merged baseRefName baseRepository { nameWithOwner } mergeCommit { oid } } } } }";
type HoldingNode = { associatedPullRequests?: { nodes?: ({ number?: number; merged?: boolean; baseRefName?: string; baseRepository?: { nameWithOwner?: string } | null; mergeCommit?: { oid?: string } | null } | null)[] } | null } | null;
type CompareNode = { defaultBranchRef?: { name?: string; target?: { oid?: string } | null; compare?: { status?: string } | null } | null; pullRequests?: MergedNodes; object?: HoldingNode } | null;
type BranchNode = { ref?: { compare?: { status?: string } | null } | null } | null;
const holds = (status: string | undefined): boolean => status === "BEHIND" || status === "IDENTICAL";

/**
 * Whether each commit is on one of its upstream's integration branches, by `<slug>@<commit>`: GitHub's comparison of the
 * default branch with the commit (BEHIND or IDENTICAL: the branch holds it), then, for a commit the default branch does not
 * hold, of each other integration branch (integrationBranches, read in the same query as the first commit of each upstream).
 * A commit that is the mirror's default branch head needs no read. A commit GitHub could not compare with the default branch
 * is left out: the caller counts the read as failed; one it could not compare with another branch counts as not on it. Rate
 * limits and transient failures throw. `heard` gets each commit whose comparison GitHub answered without an error, also one
 * left out, with the default branch head the answer named ("" when none).
 */
export async function readOnDefault(client: Querier, asks: readonly DefaultAsk[], nowMs: number = Date.now(), heard: Map<string, string> = new Map()): Promise<Map<string, Reading>> {
  const out = new Map<string, Reading>();
  const todo: DefaultAsk[] = [];
  for (const a of new Map(asks.map((a) => [defaultKey(a.slug, a.commit), a])).values()) {
    if (a.main && a.main.toLowerCase() === a.commit) out.set(defaultKey(a.slug, a.commit), { main: a.main.toLowerCase(), on: true });
    else todo.push(a);
  }
  const listed = new Set<string>();
  const integration = new Map<string, string[]>();
  const defaults = new Map<string, string>();
  const holding = new Map<string, HoldingNode>();
  for (let i = 0; i < todo.length; i += PER_QUERY) {
    const chunk = todo.slice(i, i + PER_QUERY);
    const fields = chunk.map((a) => {
      const slug = a.slug.toLowerCase();
      const first = !listed.has(slug);
      listed.add(slug);
      return compareField(a.slug, a.commit, first);
    });
    const answers = await perAlias(client, fields);
    chunk.forEach((a, j) => {
      const got = answers[j]!;
      if ("error" in got) return;
      const node = got.node as CompareNode;
      const ref = node?.defaultBranchRef;
      if (node?.pullRequests) integration.set(a.slug.toLowerCase(), integrationBranches(mergedOf(node.pullRequests), ref?.name ?? null, nowMs));
      if (ref?.name) defaults.set(a.slug.toLowerCase(), ref.name);
      if (node?.object) holding.set(defaultKey(a.slug, a.commit), node.object);
      const main = ref?.target?.oid?.toLowerCase();
      heard.set(defaultKey(a.slug, a.commit), main ?? "");
      const status = ref?.compare?.status;
      if (!main || !status) return;
      out.set(defaultKey(a.slug, a.commit), { main, on: holds(status) });
    });
  }
  // The commits the default branch does not hold, against each other integration branch of their upstream.
  const others = todo.flatMap((a) => {
    const r = out.get(defaultKey(a.slug, a.commit));
    const branches = integration.get(a.slug.toLowerCase()) ?? [];
    if (!r || r.on || !branches.length) return [];
    r.branches = branches;
    return branches.map((b) => ({ a, b }));
  });
  for (let i = 0; i < others.length; i += PER_QUERY) {
    const chunk = others.slice(i, i + PER_QUERY);
    const answers = await perAlias(client, chunk.map((x) => branchField(x.a.slug, x.b, x.a.commit)));
    chunk.forEach((x, j) => {
      const got = answers[j]!;
      const r = out.get(defaultKey(x.a.slug, x.a.commit))!;
      if ("error" in got || r.on || !holds((got.node as BranchNode)?.ref?.compare?.status)) return;
      out.set(defaultKey(x.a.slug, x.a.commit), { main: r.main, on: true, branch: x.b });
    });
  }
  // A commit still on none of them: the pull request holding it that merged into one by a squash or rebase.
  for (const a of todo) {
    const k = defaultKey(a.slug, a.commit);
    const r = out.get(k);
    if (!r || r.on) continue;
    const into = new Set([defaults.get(a.slug.toLowerCase()), ...(integration.get(a.slug.toLowerCase()) ?? [])].filter((b): b is string => !!b));
    const pr = (holding.get(k)?.associatedPullRequests?.nodes ?? []).find((n) => n?.merged && typeof n.number === "number" && n.baseRefName && into.has(n.baseRefName)
      && n.baseRepository?.nameWithOwner?.toLowerCase() === a.slug.toLowerCase() && !!n.mergeCommit?.oid && SHA.test(n.mergeCommit.oid.toLowerCase()) && n.mergeCommit.oid.toLowerCase() !== a.commit.toLowerCase());
    if (pr) r.merged = { number: pr.number!, commit: pr.mergeCommit!.oid!.toLowerCase() };
  }
  return out;
}

const PER_QUERY = 20;

export const defaultKey = (slug: string, commit: string): string => `${slug.toLowerCase()}@${commit.toLowerCase()}`;
