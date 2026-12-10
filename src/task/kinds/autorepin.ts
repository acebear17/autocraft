// The autorepin preset of `do` (design 7.1). A pull request that pins another tracked repository's crates to a commit of an
// unmerged pull request is repinned, once that pull request is merged, to its merge commit; with `via <branch>`, to the first
// commit of that branch's first-parent history that holds the merge, so nothing else of the branch comes along. The harness
// finds the commit (the pod has no GitHub access); the session sets the revs and rebuilds Cargo.lock in its pod, and the push
// goes through the gate like any other `do` push.
import { createHash } from "node:crypto";
import type { Db } from "../../db/index.ts";
import type { ItemKey } from "../../item/contract.ts";
import { loadTrackedRepos } from "../../data/control/index.ts";
import { InfraError } from "../../effects/infra.ts";
import { exec, fixupDir, Git } from "../../github/git.ts";
import { t } from "../../i18n/index.ts";
import { ownerOf, slugOf } from "../../owners.ts";
import { gh } from "../review/diff.ts";
import { firstHolding } from "../../deps/history.ts";
import { integrationBranches, MERGED_PRS_FIELD, mergedOf } from "../../deps/on-default.ts";
import { repinSteps, type PrRef, type RepinTarget } from "./repin-manifest.ts";
import { trackedDep } from "../../owners.ts";

export { repinTarget, type RepinTarget } from "./repin-manifest.ts";

/** The preset's fixed instruction (design 7.1); the harness adds the commit it found. */
export const AUTOREPIN_INSTRUCTION = "Update the pins and rebuild the lockfile in the pod.";
/** How long a merge may take to reach the `via` branch before the autorepin ends. */
export const VIA_MAX_MS = 7 * 86_400_000;

/** The pin: the commit to set, a wait on the upstream pull request, or why nothing is repinned. */
export type RepinPin =
  /** `branch`: the upstream pull request's own branch in its repo; a source pinned to it is the pull request, so it is repinned too. */
  | { state: "ready"; dep: ItemKey; commit: string; what: string; branch?: string }
  | { state: "wait"; on: ItemKey; why: string }
  | { state: "ended"; why: string };

export type MergeRead = {
  defaultBranch: string | null; state: string; base: string; mergedAt: string | null; mergeCommit: string | null;
  /** The head branch, when it lives in the repo itself. */ headRef?: string | null;
  /** The repo's integration branches other than its default branch (src/deps/on-default.ts integrationBranches). */ integration?: string[];
} | null;
/** GitHub and git, so tests can replace them. */
export type RepinDeps = {
  /** The tracked repositories by name. */
  tracked(db: Db): Promise<string[]>;
  /** The upstream pull request as GitHub has it now; null when GitHub returns none. */
  merge(dep: ItemKey): Promise<MergeRead>;
  /** Whether the branch as it is now holds `sha`, and the oldest commit of its first-parent history that does. */
  onBranch(dep: ItemKey, branch: string, sha: string): Promise<{ on: boolean; first: string }>;
  now(): number;
};

const SHA = /^[0-9a-f]{40}$/;
const refText = (dep: ItemKey): string => `${slugOf(dep.repo)}#${dep.number}`;

const MERGE_QUERY = `query($owner: String!, $name: String!, $n: Int!) {
  repository(owner: $owner, name: $name) {
    defaultBranchRef { name }
    pullRequest(number: $n) { state baseRefName headRefName isCrossRepository mergedAt mergeCommit { oid } }
    ${MERGED_PRS_FIELD}
  }
}`;
type MergeJson = { data?: { repository?: { defaultBranchRef?: { name: string } | null; pullRequests?: Parameters<typeof mergedOf>[0]; pullRequest?: { state: string; baseRefName: string; headRefName?: string; isCrossRepository?: boolean; mergedAt?: string | null; mergeCommit?: { oid: string } | null } | null } | null } };

export const repinDeps: RepinDeps = {
  tracked: async (db) => [...(await loadTrackedRepos(db)).keys()],
  async merge(dep) {
    const r = await gh(["api", "graphql", "-f", `query=${MERGE_QUERY}`, "-f", `owner=${ownerOf(dep.repo)}`, "-f", `name=${dep.repo}`, "-F", `n=${dep.number}`]);
    if (r.code !== 0) throw new InfraError("github", `${refText(dep)} could not be read: ${r.err.trim().split("\n")[0] ?? r.code}`);
    const pr = (JSON.parse(r.out) as MergeJson).data?.repository;
    const p = pr?.pullRequest;
    if (!p) return null;
    return {
      defaultBranch: pr?.defaultBranchRef?.name ?? null, state: p.state, base: p.baseRefName, mergedAt: p.mergedAt ?? null, mergeCommit: p.mergeCommit?.oid ?? null,
      headRef: p.isCrossRepository === false ? p.headRefName ?? null : null,
      integration: integrationBranches(mergedOf(pr?.pullRequests), pr?.defaultBranchRef?.name ?? null, Date.now()),
    };
  },
  async onBranch(dep, branch, sha) {
    const git = new Git(exec, fixupDir(), dep.repo);
    let tip: string;
    try {
      tip = await git.fetchBase(ownerOf(dep.repo), dep.repo, branch, `refs/repin/branch/${createHash("sha256").update(branch).digest("hex")}`);
    } catch (e) {
      throw new InfraError("github", `${slugOf(dep.repo)}'s branch ${branch} could not be fetched: ${(e as Error).message}`, { cause: e });
    }
    // The fetch brought every commit the branch holds: one that is not here is not on it.
    if ((await git.git(["cat-file", "-e", `${sha}^{commit}`])).code !== 0) return { on: false, first: sha };
    const r = await git.git(["merge-base", "--is-ancestor", sha, tip]);
    if (r.code !== 0 && r.code !== 1) throw new Error(`the merge commit could not be looked up on ${slugOf(dep.repo)}'s ${branch}: ${r.stderr.trim()}`);
    return r.code === 0 ? { on: true, first: await firstHolding(git, sha, tip) } : { on: false, first: sha };
  },
  now: () => Date.now(),
};

/** The tracked repository a command's pull request names. */
async function depOf(db: Db, ref: PrRef, deps: RepinDeps): Promise<ItemKey | null> {
  return trackedDep(await deps.tracked(db), ref);
}

/**
 * The commit an autorepin pins to, read from GitHub now: the upstream pull request's merge commit, which must be on the
 * integration branch it merged into (the default branch, or one the repo's pull requests merge into), or, with `via`, on the
 * named branch; with `via`, the first commit of that branch's
 * first-parent history that holds it. Not merged yet, or not on `via` yet within VIA_MAX_MS of the merge: a wait on the upstream
 * pull request. Closed unmerged, merged elsewhere, or no longer on its branch: ended, with the reason. A GitHub read that fails
 * is an InfraError (layer github).
 */
export async function repinPin(db: Db, target: RepinTarget, deps: RepinDeps = repinDeps): Promise<RepinPin> {
  const dep = await depOf(db, target.ref, deps);
  const written = `${target.ref.owner ? `${target.ref.owner}/` : ""}${target.ref.name}#${target.ref.number}`;
  if (!dep) return { state: "ended", why: t("{ref} is not in a repository AutoCraft tracks.", { ref: written }) };
  const ref = refText(dep);
  const m = await deps.merge(dep);
  if (!m) return { state: "ended", why: t("GitHub has no pull request {ref}.", { ref }) };
  if (m.state === "CLOSED") return { state: "ended", why: t("{ref} was closed without merging.", { ref }) };
  if (m.state !== "MERGED") return { state: "wait", on: dep, why: t("{ref} is not merged yet.", { ref }) };
  const main = m.defaultBranch;
  const via = target.via;
  if (!main) throw new InfraError("github", `GitHub returned no default branch for ${slugOf(dep.repo)}`);
  const integration = m.base !== main && (m.integration ?? []).includes(m.base);
  if (m.base !== main && !integration && m.base !== via) {
    return { state: "ended", why: t("{ref} was merged into {base}, not into the default branch {main} or a branch the repository merges its pull requests into.", { ref, base: m.base, main }) };
  }
  const sha = m.mergeCommit ?? "";
  if (!SHA.test(sha)) throw new InfraError("github", `GitHub returned no merge commit for ${ref}`);
  if (m.base === main && !(await deps.onBranch(dep, main, sha)).on) {
    return { state: "ended", why: t("The merge commit of {ref} is no longer on the default branch {main}.", { ref, main }) };
  }
  if (integration && m.base !== via && !(await deps.onBranch(dep, m.base, sha)).on) {
    return { state: "ended", why: t("The merge commit of {ref} is no longer on {base}.", { ref, base: m.base }) };
  }
  const branch = m.headRef && m.headRef !== main && m.headRef !== via && m.headRef !== m.base ? { branch: m.headRef } : {};
  if (!via) return { state: "ready", dep, commit: sha, what: integration ? t("the merge commit of {ref}, on {base}", { ref, base: m.base }) : t("the merge commit of {ref}", { ref }), ...branch };
  const b = await deps.onBranch(dep, via, sha);
  if (!b.on) {
    if (m.base === via) return { state: "ended", why: t("The merge commit of {ref} is no longer on {via}.", { ref, via }) };
    const mergedAt = Date.parse(m.mergedAt ?? "");
    if (Number.isFinite(mergedAt) && deps.now() - mergedAt > VIA_MAX_MS) {
      return { state: "ended", why: t("{ref} has not reached {via} within 7 days of its merge.", { ref, via }) };
    }
    return { state: "wait", on: dep, why: t("{ref} is merged but not on {via} yet.", { ref, via }) };
  }
  return {
    state: "ready", dep, commit: b.first, ...branch,
    what: b.first === sha ? t("the merge commit of {ref}, on {via}", { ref, via }) : t("the first {via} commit that holds {ref}", { ref, via }),
  };
}

/** The instruction an autorepin's session gets once its commit is known: the fixed instruction, made exact. */
export function autorepinInstruction(pin: Extract<RepinPin, { state: "ready" }>): string {
  const dep = slugOf(pin.dep.repo);
  return [
    `Autorepin: ${AUTOREPIN_INSTRUCTION}`,
    `The commit to pin to is ${pin.commit} (${pin.what}).`,
    ...repinSteps(dep, pin.commit, pin.branch),
    `Change nothing else. If the pull request pins nothing on that repository with a \`rev\`${pin.branch ? " or that branch" : ""}, change nothing and report failed, saying so.`,
  ].join("\n");
}
