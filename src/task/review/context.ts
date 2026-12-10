// What a review task needs beyond the item session's inputs (design 3.1, 3.3): for a delta review, what the PR's own diff
// gained and lost since the accepted head, so a merge of the default branch shows only where it touched the PR's own lines;
// for a post-merge review, what the merge landed in place of the PR's diff at a head (only what it landed beyond the head a
// pre-merge review covered, when one did); for the check of a fix-up, that fix's own diff. Every change is reviewed whatever its
// size: a diff GitHub does not serve is read from git, and one over a read's size gets a file index in the prompt
// (src/task/review/prompts.ts). Commits that cannot be told apart from the rest of the PR are judged in the whole diff.
import type { Db } from "../../db/index.ts";
import { HeadMovedError, isIssueReview, type KindContext, type RunEnd, type Task } from "../contract.ts";
import { issueOfPr } from "../../data/item/index.ts";
import { loadTask, tasksOf } from "../../data/task/index.ts";
import { investigationLines, latestInvestigation } from "../investigate.ts";
import { loadItems, refKey } from "../../data/mirror/index.ts";
import { InfraError } from "../../effects/infra.ts";
import { rateLimited } from "../../github/unsent.ts";
import { mergedVia, splitDiff, type DiffResult, type MergedFetcher } from "./diff.ts";
import { changedHunks } from "./own-diff.ts";
import { carFixDiff, prDiffOrGit, roundOwnDiffs, type OwnDiffReader } from "./own-diffs.ts";
import { CAR_FIX_PATH, DELTA_PATH, INDEX_FILES_MAX } from "./prompts.ts";
import { PR_DIFF_PATH } from "../workspace.ts";
import { loadRepoDeps } from "../../data/deps/index.ts";
import { loadTrackedRepos } from "../../data/control/index.ts";
import { repoGuidance } from "../../prompts/index.ts";
import { ensurePrompts } from "../../data/prompts/index.ts";
import { loadRepos } from "../../data/mirror/index.ts";

export type { KindContext } from "../contract.ts";

export type ReviewContextDeps = {
  ownDiffs: OwnDiffReader;
  merged: MergedFetcher;
  /** The PR's base branch, as the mirror has it. */
  baseRef(db: Db, task: Task): Promise<string | null>;
  /** The PR's diff at the task's head, from GitHub or git: the session's own read (InputDeps.prDiff), null when the task names no head. */
  prDiff(db: Db, task: Task): Promise<DiffResult | null>;
  /** The tracked repos `repo`'s default branch depends on, when the repo has guidance (which says what belongs upstream); else none. */
  upstreams(db: Db, repo: string): Promise<string[]>;
  /** The diff of a merge train car's CI fix, `commit` against the car tip it was made on (own-diffs.ts carFixDiff when absent). */
  carFixDiff?: (repo: string, tip: string, commit: string) => Promise<DiffResult>;
  /** The confirmed investigation of the bug the PR implements, as text (bugInvestigation when absent); null when there is none. */
  investigation?: (db: Db, task: Task) => Promise<string | null>;
  /** The PR's diff at `head` from GitHub or git (prDiffOrGit when absent): a post-merge review's reviewed head (TaskTrigger.reviewed). */
  prDiffAt?: (repo: string, number: number, head: string) => Promise<DiffResult>;
  /** A task by id (loadTask when absent): the fix a fix-check reads (TaskTrigger.fixTask). */
  loadTask?: (db: Db, id: number) => Promise<Task | null>;
};

/**
 * The newest confirmed investigation of the issue a pull request implements (issueOfPr), as the review reads it: the root cause
 * and the test that failed before the fix. Null for a PR that implements no issue, or an issue with no confirmed investigation.
 */
export async function bugInvestigation(db: Db, task: Task): Promise<string | null> {
  const issue = await issueOfPr(db, task.item);
  if (!issue) return null;
  const found = latestInvestigation(await tasksOf(db, issue, { limit: 500 }));
  return found ? [`From the investigation of ${issue.repo}#${issue.number} (task ${found.taskId}):`, ...investigationLines(found.investigation)].join("\n") : null;
}

/**
 * The tracked repos a repo with guidance depends on (repo_deps), by name. A public repo's list leaves out upstreams that are not
 * public, so its review never names one.
 */
export async function guidedUpstreams(db: Db, repo: string): Promise<string[]> {
  await ensurePrompts(db);
  if (!repoGuidance(repo).trim()) return [];
  const names = [...new Set((await loadRepoDeps(db, { repos: [repo] })).map((d) => d.upstream))].filter((u) => u !== repo);
  if (!names.length) return [];
  const [tracked, repos] = await Promise.all([loadTrackedRepos(db, names), loadRepos(db, { names: [repo, ...names], all: true })]);
  const pub = (r: string): boolean => repos.get(r)?.visibility?.toLowerCase() === "public";
  return names.filter((n) => tracked.has(n) && (!pub(repo) || pub(n)));
}

export const reviewContextDeps: ReviewContextDeps = {
  ownDiffs: roundOwnDiffs,
  merged: mergedVia(prDiffOrGit),
  async baseRef(db, task) {
    const row = (await loadItems(db, [task.item], "pr")).get(refKey(task.item.repo, task.item.number));
    return row?.base_ref ?? null;
  },
  prDiff: async (_db, task) => task.headAtStart ? await prDiffOrGit(task.item.repo, task.item.number, task.headAtStart) : null,
  upstreams: guidedUpstreams,
};

const short = (sha: string): string => sha.slice(0, 8);
/** The delta's changed files, at most INDEX_FILES_MAX of them, with how many more there are. */
const filesLine = (paths: string[]): string =>
  paths.length > INDEX_FILES_MAX ? `${paths.slice(0, INDEX_FILES_MAX).join(", ")} and ${paths.length - INDEX_FILES_MAX} more (\`grep '^diff --git' ${DELTA_PATH}\` lists them all)` : paths.join(", ");

export type Delta = { from: string; to: string; base: string; delta: string };
/** The commits after the accepted head could not be told apart from the PR's own diff (`error` says why). */
export type Unseparated = { from: string; to: string; unseparated: string };

/**
 * What the commits from `from` up to `to` changed in the PR's own diff of the task's item (empty when nothing): each head's diff
 * against its merge base with the PR's base branch. Own diffs neither git nor GitHub can give are `Unseparated`. A base branch
 * the mirror does not know yet is an infra failure of layer github.
 */
export async function ownDelta(db: Db, task: Task, from: string, to: string, deps: ReviewContextDeps = reviewContextDeps): Promise<Delta | Unseparated> {
  const base = await deps.baseRef(db, task);
  if (!base) throw new InfraError("github", `the base branch of ${task.item.repo}#${task.item.number} is not known yet`);
  const own = await deps.ownDiffs(task.item.repo, task.item.number, base, from, to);
  if (!own.ok) return { from, to, unseparated: own.error };
  return { from, to, base, delta: changedHunks(own.before, own.after) };
}

/**
 * What the commits after the accepted head changed in the PR's own diff (empty when nothing); null for a delta with no
 * accepted head. Own diffs neither git nor GitHub can give are `Unseparated`: the review judges the whole diff instead.
 */
async function deltaOf(db: Db, task: Task, deps: ReviewContextDeps): Promise<Delta | Unseparated | null> {
  const from = task.trigger.from, to = task.headAtStart;
  if (!from || !to) return null;
  return await ownDelta(db, task, from, to, deps);
}

/**
 * Before a review's seed, with no pod: the diff a pull request's review judges (the PR's at the head, or what a merge landed) is read, and one that
 * neither GitHub nor git gives at the head ends the run as UnreadEnd (the item's named wait, then a `cannot` question). A head that
 * moved since the task started is no unread diff: the read throws HeadMovedError. When the head-moved event cancelled the task,
 * runTask rethrows its stop and no try is counted; otherwise it ends the run as headMovedEnd's github-layer end, on which the
 * reducer cancels a review of a head the PR has left. A read GitHub's rate limit refused is no unread diff either: it is an infra
 * failure of layer github, which counts nothing toward the unread series and asks nobody. For a delta review,
 * commits that leave the PR's own diff as it was (a merge of the base branch, a rebase) are accepted with no model call (owner,
 * 11-26). Every other review runs, whatever the size of its change.
 */
export async function reviewBeforeRun(db: Db, task: Task, deps: ReviewContextDeps = reviewContextDeps): Promise<{ task: Task } | { end: RunEnd }> {
  const head = task.headAtStart;
  // An issue review judges the issue against the default branch at `head`: there is no pull request diff to read.
  if (head && !isIssueReview(task)) {
    const r = task.scope === "post-merge" ? await deps.merged(task.item.repo, task.item.number) : await deps.prDiff(db, task);
    if (r && !r.ok && "moved" in r && typeof r.moved === "string") throw new HeadMovedError(head, r.moved);
    if (r && !r.ok && rateLimited(r.error)) throw new InfraError("github", `the diff of ${task.item.repo}#${task.item.number} could not be read: ${r.error}`);
    if (r && !r.ok) return { end: { end: "unread", head, error: r.error } };
  }
  // A post-merge review of a head a pre-merge review covered, whose merge landed nothing beyond it and no car fix, has nothing to read.
  if (task.scope === "post-merge" && task.trigger.reviewed && !task.trigger.carFixes?.length) {
    const m = await deps.merged(task.item.repo, task.item.number);
    if (m.ok && (await landedBeyond(task, deps, m.text)) === "") {
      const summary = `The merge landed the pull request's diff as the review before the merge read it at ${short(task.trigger.reviewed)}; nothing beyond it to review.`;
      return { end: { end: "outcome", outcome: "nothing-to-do", result: { summary } } };
    }
  }
  if (task.scope !== "delta") return { task };
  const d = await deltaOf(db, task, deps);
  if (!d || "unseparated" in d || d.delta) return { task };
  const summary = `The commits after ${short(d.from)} leave the pull request's own diff as it was (a merge of ${d.base} or a rebase); accepted without a review.`;
  return { end: { end: "outcome", outcome: "replied", result: { summary, accepted: true } } };
}

/**
 * What a merge landed (`merged`) beyond the PR's diff at the head a pre-merge review covered (TaskTrigger.reviewed): the hunks the
 * reviewed diff does not have, and those it had that did not land. Empty when the merge landed that diff as it was; null when the
 * reviewed head's diff cannot be read, so the whole merged change is reviewed.
 */
export async function landedBeyond(task: Task, deps: ReviewContextDeps, merged: string): Promise<string | null> {
  const reviewed = task.trigger.reviewed;
  if (!reviewed) return null;
  const at = await (deps.prDiffAt ?? prDiffOrGit)(task.item.repo, task.item.number, reviewed);
  return at.ok ? changedHunks(at.text, merged) : null;
}

/**
 * A post-merge review's car fixes (TaskTrigger.carFixes): AutoCraft's CI fixes of the merge car that landed the PR, merged with its
 * merge commit beside the PR's own diff. Their diffs go to CAR_FIX_PATH; one that neither git nor GitHub gives is named as unread.
 */
async function carFixesLanded(task: Task, deps: ReviewContextDeps): Promise<Pick<KindContext, "text" | "files">> {
  const fixes = task.trigger.carFixes ?? [];
  if (!fixes.length) return { text: null, files: [] };
  const read = deps.carFixDiff ?? carFixDiff;
  const parts: string[] = [], unread: string[] = [];
  for (const f of fixes) {
    const d = await read(task.item.repo, f.tip, f.commit);
    if (d.ok) parts.push(d.text);
    else unread.push(`${short(f.commit)} (${d.error})`);
  }
  const what = `The merge car that landed this pull request carried AutoCraft's CI fix of the car (${fixes.map((f) => `${short(f.commit)} on car tip ${short(f.tip)}`).join(", ")}): a change a model made on the car's tip because the car's CI failed with no single pull request to blame. It landed with this pull request's merge commit; the pull request's diff leaves out the files only the fix changed, so review the fix as part of what landed.`;
  const where = parts.length ? ` Its diff against the car tip is at ${CAR_FIX_PATH}.` : "";
  const missing = unread.length ? ` The diff of ${unread.join(", ")} could not be read: say so in the review.` : "";
  return { text: `${what}${where}${missing}`, files: parts.length ? [{ path: CAR_FIX_PATH, text: parts.join("") }] : [] };
}

/**
 * The review task's own inputs by scope. What a merge landed, read before the seed (reviewBeforeRun), that cannot be read again
 * here is an infra failure of layer github. A full review
 * and the final check list the upstreams a placement finding may name.
 */
export async function reviewContext(db: Db, task: Task, deps: ReviewContextDeps = reviewContextDeps): Promise<KindContext> {
  const ref = `${task.item.repo}#${task.item.number}`;
  if (task.scope === "post-merge") {
    const m = await deps.merged(task.item.repo, task.item.number);
    if (!m.ok) throw new InfraError("github", `what ${ref} landed could not be read: ${m.error}`);
    const fixes = await carFixesLanded(task, deps);
    const reviewed = task.trigger.reviewed;
    const beyond = reviewed ? await landedBeyond(task, deps, m.text) : null;
    if (!reviewed || beyond === null) {
      const unread = reviewed ? `The pull request's diff at ${short(reviewed)}, which the review before the merge read, could not be read, so check all of what the merge landed.` : null;
      return { ...fixes, text: [unread, fixes.text].filter(Boolean).join(" ") || null, diff: m.text, ...(reviewed && { whole: true as const }) };
    }
    const what = beyond
      ? `${PR_DIFF_PATH} holds only what the merge landed beyond the pull request's diff at ${short(reviewed)}, which the review before the merge read: hunks it did not have, and its hunks marked "(gone)" that did not land.`
      : `The merge landed the pull request's diff as the review before the merge read it at ${short(reviewed)}: only the CI fix of the merge car is new.`;
    return { ...fixes, text: [what, fixes.text].filter(Boolean).join(" "), diff: beyond };
  }
  if (task.scope === "fix-check") return await fixCheckContext(db, task, deps);
  if (task.scope === "full" || task.scope === "final") {
    const [upstreams, investigation] = await Promise.all([deps.upstreams(db, task.item.repo), (deps.investigation ?? bugInvestigation)(db, task)]);
    return { text: null, files: [], ...(upstreams.length && { upstreams }), ...(investigation && { investigation }) };
  }
  if (task.scope !== "delta" || !task.headAtStart) return { text: null, files: [] };
  const d = await deltaOf(db, task, deps);
  if (!d) return { text: "No head of this pull request was accepted before, so the commits to judge are all of it: the pull request's diff.", files: [] };
  if ("unseparated" in d) {
    return { text: `What the commits after ${short(d.from)} up to ${short(d.to)} changed could not be told apart from the rest of the pull request (${d.unseparated}). Judge them in the whole diff at ${PR_DIFF_PATH} and in the commits between the two heads where /work/src has them: accept them only when everything in the diff stays within what the pull request set out to do.`, files: [] };
  }
  // An unchanged own diff ended the run before the seed (reviewBeforeRun); a delta read empty here says so rather than guess.
  if (!d.delta) return { text: `The commits after ${short(d.from)} leave the pull request's own diff as it was.`, files: [] };
  const paths = splitDiff(d.delta).map((f) => f.path);
  return {
    text: `${DELTA_PATH} holds what the commits after ${short(d.from)} up to ${short(d.to)} changed in the pull request's own diff: each head's diff against its merge base with ${d.base}, so a merge of ${d.base} shows only where it changed the pull request's lines. Lines marked "(gone)" were in the pull request before and are no longer. Files: ${filesLine(paths)}. The pull request's whole diff is at ${PR_DIFF_PATH} for context.`,
    files: [{ path: DELTA_PATH, text: d.delta }],
  };
}

/**
 * A fix-check's diff: the own diff of the fix it checks (TaskTrigger.fixTask) from the head it started at to the head it pushed, at
 * DELTA_PATH. A fix whose task or push is unknown is an infra failure of layer github (the check is tried again); own diffs neither
 * git nor GitHub can give are judged in the commits between the two heads.
 */
async function fixCheckContext(db: Db, task: Task, deps: ReviewContextDeps): Promise<KindContext> {
  const id = task.trigger.fixTask;
  const fix = id === undefined ? null : await (deps.loadTask ?? loadTask)(db, id);
  if (!fix?.headAtStart || !fix.pushedHead) throw new InfraError("github", `the fix-up ${id ?? "(none)"} that ${task.item.repo}#${task.item.number}'s check reads has no push`);
  const d = await ownDelta(db, task, fix.headAtStart, fix.pushedHead, deps);
  const between = `fix task ${fix.id}, from ${short(fix.headAtStart)} to ${short(fix.pushedHead)}`;
  if ("unseparated" in d) {
    return { text: `The own diff of ${between} could not be told apart from the rest of the pull request (${d.unseparated}). Judge the commits between the two heads (${short(fix.headAtStart)} to ${short(fix.pushedHead)}) where /work/src has them; where it does not, judge the parts from the files at the head.`, files: [] };
  }
  if (!d.delta) return { text: `The own diff of ${between} leaves the pull request's diff as it was: say whether the parts are made at this head.`, files: [] };
  return { text: `${DELTA_PATH} holds the own diff of ${between}: what it changed in the pull request's diff. Files: ${filesLine(splitDiff(d.delta).map((f) => f.path))}.`, files: [{ path: DELTA_PATH, text: d.delta }] };
}
