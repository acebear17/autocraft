// Task kind `update` (design 3.3): no model. The harness merges the default branch into the PR in AutoCraft's clone and pushes
// the merge commit through the gate; a clean merge adds nothing of ours, so it needs no push check. A conflict ends the try with
// nothing to do, naming the files, and so does a clean merge the gate refuses at lint, naming the lint problems; next() starts
// `conflict` on either (2.7 check 13). The merge machinery here is shared with
// the conflict kind, which pushes a clean merge the same way when the default branch moved on and now merges cleanly. Where
// the merge's push goes is chosen before the gate (`pushTarget`): a branch that cannot take it from AutoCraft records why
// (src/data/landing), and the PR goes on through a merge batch.
import type { Db } from "../../db/index.ts";
import { addGateRecord, pinMergedDefault } from "../../data/task/index.ts";
import { recordRefusal, type RefusalWhy } from "../../data/landing/index.ts";
import { loadItems, loadRepos, refKey } from "../../data/mirror/index.ts";
import { CloneIncompleteError, NAMED_MISSING } from "../../build/clone-repair.ts";
import { InfraError, infraLayerOf } from "../../effects/infra.ts";
import { exec, failReason, fixupDir, Git, GitKilledError } from "../../github/git.ts";
import { commitIdentity, githubIdentity } from "../../github/identity.ts";
import { pipelineAccount } from "../../github/pipeline-account.ts";
import { isFork } from "../../github/pushable.ts";
import { FORK_WORKFLOWS_REASON } from "../../github/push-error.ts";
import { ownerOf } from "../../owners.ts";
import { deniedPush, type GateInput, type GateProblem, type GateRecord, type KindModule, type RunEnd, type SessionReport, type Task, type TaskResult, type TaskRun } from "../contract.ts";
import { gate, gateDeps, type GateDeps } from "../gate.ts";
import { failedOf, followUpsOf, questionOf, unreadQuestionEnd } from "./report.ts";
import { gateInfraEnd, HarnessFault, superseded } from "../session.ts";
import { StoppedError } from "../../agents/call.ts";
import { ParkedError } from "../../runner/park.ts";
import { TAKEOVER_BEHIND_COMMITS } from "../takeover-text.ts";

/** AutoCraft's clone with the PR head and the default branch head in it. */
export type MergeSide = { git: Git; head: string; defaultBranch: string; defaultHead: string };
/**
 * Fetches the two sides of the merge for a task: the PR at the task's head and the default branch as GitHub has it now, or the
 * commit `pin` when given and the branch still holds it (`defaultHeadOf`).
 */
export type MergeSource = (db: Db, task: Task, pin?: string) => Promise<MergeSide>;
/** The harness merge of the default branch into the head: nothing to merge, a clean tree, or a tree with conflict markers. */
export type Merge =
  | { state: "up-to-date" }
  | { state: "clean"; tree: string; base: string }
  | { state: "conflict"; tree: string; base: string; files: string[] };

/** What the harness merge needs from outside; each absent seam is the real one. */
export type MergeDeps = {
  /** The gate's seams (lint, push check, push, licences); `gateDeps` when absent. */
  gate?: GateDeps;
  recordGate?: (db: Db, runId: number, record: GateRecord) => Promise<void>;
  source?: MergeSource;
  /** Records the default-branch head an open run merged (TaskRun.mergedDefault); `pinMergedDefault` when absent. */
  pinDefault?: (db: Db, runId: number, sha: string) => Promise<void>;
  /** The author and committer of a merge commit AutoCraft pushes. */
  identity?: (db: Db, repo: string) => Promise<{ name: string; email: string }>;
  /** What the mirror and the identity say of the PR's branch (`branchOf`). */
  branch?: BranchRead;
  now?: () => string;
};

/**
 * What the mirror and the identity say of a PR's branch: on a fork (`isFork`), whether that fork allows no edits by maintainers
 * (`editsOff`), and whether AutoCraft writes as the GitHub App, which may push no workflow change to a fork (`app`; the box
 * account's token, which has the workflow scope, may push them to a fork that allows maintainer edits).
 */
export type BranchOf = { fork: boolean; editsOff: boolean; app: boolean };
export type BranchRead = (db: Db, task: Task) => Promise<BranchOf>;

export const branchOf: BranchRead = async (db, task) => {
  const { repo, number } = task.item;
  const row = (await loadItems(db, [{ repo, number }], "pr")).get(refKey(repo, number));
  const fork = row?.kind === "pr" && isFork({ repo, head_repo: row.head_repo });
  return { fork, editsOff: fork && row?.kind === "pr" && !row.maintainer_can_modify, app: (await githubIdentity(db)) === "app" };
};

/** Where a merge of the default branch is pushed: the PR's branch, or AutoCraft's own side (`found`: why the branch cannot take it, found by this task). */
export type PushTarget = { to: "branch" } | { to: "own-side"; found: { why: RefusalWhy; detail: string } | null };

/** Why the edits of a fork that allows none are refused. */
const EDITS_OFF = "the branch is on the author's fork, which does not allow edits by maintainers";

/** Where GitHub keeps a repository's CI workflows; only an identity with the workflows permission may push changes there. */
const WORKFLOWS_DIR = ".github/workflows";

/** The CI workflow files that differ between two commits or trees. */
export async function workflowsBetween(git: Git, from: string, to: string): Promise<string[]> {
  return (await git.must(["diff-tree", "-r", "--name-only", "--no-renames", "-z", from, to, "--", WORKFLOWS_DIR])).split("\0").filter(Boolean);
}

/**
 * The push target of an update or conflict task, chosen before the gate (design 3.2 step 6): AutoCraft's own side when next()
 * started the task for an own-side landing (`batchResolve`), or when the PR's branch cannot take this merge from AutoCraft: the
 * fork allows no edits by maintainers, or the merge (`tree`, clean or with markers) brings CI workflow changes to a fork while
 * AutoCraft writes as the GitHub App, which GitHub lets no app push there. Otherwise the PR's branch.
 */
export async function pushTarget(db: Db, task: Task, side: MergeSide, tree: string, read: BranchRead = branchOf): Promise<PushTarget> {
  if (task.trigger.batchResolve) return { to: "own-side", found: null };
  const b = await read(db, task);
  if (!b.fork) return { to: "branch" };
  if (b.editsOff) return { to: "own-side", found: { why: "push-denied", detail: EDITS_OFF } };
  if (!b.app) return { to: "branch" };
  const files = await workflowsBetween(side.git, side.head, tree);
  if (!files.length) return { to: "branch" };
  const shown = files.length > 3 ? `${files.slice(0, 3).join(", ")} and ${files.length - 3} more` : files.join(", ");
  return { to: "own-side", found: { why: "fork-workflows", detail: `merging ${side.defaultBranch} (${short(side.defaultHead)}) into it brings in CI workflow changes (${shown}), which GitHub lets no app push to a fork` } };
}

/**
 * Records that the PR's branch cannot take the default branch's merge at the task's head (src/data/landing), and ends the try with
 * nothing pushed: next() reads the PR's landing as AutoCraft's side and sends it to a merge batch, which resolves a conflict on
 * AutoCraft's side first (2.7 check 13).
 */
export async function landsOwnSide(db: Db, task: Task, found: { why: RefusalWhy; detail: string }, now: () => string): Promise<RunEnd> {
  const head = task.headAtStart;
  if (head) await recordRefusal(db, { ...task.item, head }, { ...found, taskId: task.id, at: now() });
  const summary = `Nothing was pushed: ${found.why === "fork-workflows" ? `the branch is on the author's fork, and ${found.detail}` : found.detail}. The merge batch merges the default branch instead.`;
  return { end: "outcome", outcome: "nothing-to-do", result: { summary, landing: found } };
}

/** A gate refusal at the push that GitHub gives for good on a fork's branch, as the branch's landing refusal; null for any other. */
function forkRefusal(g: Parameters<typeof deniedPush>[0], b: BranchOf): { why: RefusalWhy; detail: string } | null {
  const d = deniedPush(g);
  if (!d || !b.fork) return null;
  return d.workflows ? { why: "fork-workflows", detail: FORK_WORKFLOWS_REASON } : { why: "push-denied", detail: d.detail };
}

const short = (sha: string): string => sha.slice(0, 8);

/**
 * The default-branch head to merge: the pinned commit while the branch's tip, as GitHub has it now, still holds it, else the tip.
 * A pin a force-push took off the branch gives way to the tip, so a commit removed from the branch is never merged. The branch's
 * fetch brings every commit the tip holds, so a pin it holds needs no fetch of its own; a failed fetch of the branch throws
 * (it is no sign that the pin is gone).
 */
export async function defaultHeadOf(g: Pick<Git, "fetchBase" | "git">, org: string, repo: string, branch: string, pin?: string): Promise<string> {
  const tip = await g.fetchBase(org, repo, branch);
  if (pin && (await g.git(["merge-base", "--is-ancestor", pin, tip])).code === 0) return pin;
  return tip;
}

export const mergeSource: MergeSource = async (db, task, pin) => {
  const { repo } = task.item;
  const head = task.headAtStart;
  if (!head) throw new Error(`task ${task.id} (${task.kind}) has no head to merge into`);
  const branch = (await loadRepos(db, { names: [repo] })).get(repo)?.default_branch;
  if (!branch) throw new InfraError("github", `the default branch of ${repo} is not in the mirror yet`);
  const org = ownerOf(repo);
  const g = new Git(exec, fixupDir(), repo);
  try {
    await g.init();
    if (!await g.fetchCommit(org, repo, head)) throw new InfraError("github", `${repo}@${short(head)} could not be fetched`);
    return { git: g, head, defaultBranch: branch, defaultHead: await defaultHeadOf(g, org, repo, branch, pin) };
  } catch (e) {
    if (e instanceof InfraError) throw e;
    throw new InfraError("github", (e as Error).message, { cause: e });
  }
};

/** AutoCraft's commit identity for the repo. */
export const defaultIdentity = (db: Db, repo: string) => commitIdentity(db, repo, () => pipelineAccount());

/** Merges the default branch head into the PR head in memory (`git merge-tree`, no working tree). */
export async function mergeDefault(side: MergeSide): Promise<Merge> {
  const { git, head, defaultHead } = side;
  const anc = await git.git(["merge-base", "--is-ancestor", defaultHead, head]);
  // A kill also exits 1, which would read as "not an ancestor" and start a second long merge-base.
  if (anc.signal) throw new GitKilledError(`git merge-base failed: ${failReason(anc)}`);
  if (anc.code === 0) return { state: "up-to-date" };
  if (anc.code !== 1) throw new Error(`git merge-base --is-ancestor failed: ${failReason(anc)}`);
  const base = (await git.must(["merge-base", head, defaultHead])).trim();
  const m = await git.mergeTreeOf(head, defaultHead);
  return m.clean ? { state: "clean", tree: m.tree, base } : { state: "conflict", tree: m.tree, base, files: m.conflicted };
}

/** The first line of every merge commit AutoCraft pushes. */
export const mergeTitle = (side: MergeSide): string => `Merge ${side.defaultBranch} (${short(side.defaultHead)}) into the pull request`;

/**
 * Pushes the clean merge `tree` as a commit with parents head and default head. Through the gate: lease, mechanical and
 * dependencies on an empty diff (the merge adds nothing of ours), judged against both parents, lint, and the push; the push
 * check needs no model. A push a fork's branch refuses for good is recorded as its landing refusal (`landsOwnSide`). A lint
 * refusal ends with nothing to do and the lint problems (TaskResult.unclean with no files), which a conflict fix takes on.
 */
export async function pushCleanMerge(db: Db, task: Task, run: TaskRun, side: MergeSide, tree: string, deps: MergeDeps): Promise<RunEnd> {
  const now = deps.now ?? (() => new Date().toISOString());
  const who = await (deps.identity ?? defaultIdentity)(db, task.item.repo);
  const title = mergeTitle(side);
  const commit = await side.git.commitMerge(tree, [side.head, side.defaultHead], `${title}\n`, who);
  const input: GateInput = { task, repo: task.item.repo, base: side.head, parents: [side.defaultHead], commit, diff: [], scopeSentence: "" };
  const g = await gate(db, input, { ...(deps.gate ?? gateDeps), pushCheck: async () => [] });
  await (deps.recordGate ?? addGateRecord)(db, run.id, { at: now(), turn: 0, result: g });
  if (g.pass) return { end: "outcome", outcome: "pushed", result: { summary: `${title}.`, mergedDefault: side.defaultHead }, pushedHead: g.head };
  // The gate's lint build task starts from the default-branch parent: a source the repo's setting refused as too large ends on its
  // size, keyed on that commit.
  if (g.infra) return gateInfraEnd(task, false, g.infra);
  // A fork's branch refuses the push for good: the PR merges through a batch instead, which merges the default branch on
  // AutoCraft's side.
  const refused = forkRefusal(g, await (deps.branch ?? branchOf)(db, task));
  if (refused) return await landsOwnSide(db, task, { ...refused, detail: `GitHub refused the merge on the pull request's branch (${refused.detail})` }, now);
  // A moved head or GitHub's refusal of the push ends the try as a session's push does.
  if (g.step === "lease" || g.step === "push") return superseded(g);
  // What only a person can change (the default branch's own package sources): the try ends asking, as a session's does.
  if (g.cannot) {
    const why = `Nothing was pushed: ${g.cannot.detail}`;
    return { end: "outcome", outcome: "failed", why, result: { summary: why }, cannot: g.cannot };
  }
  // A lint refusal is the merged tree failing its checks: the two sides' changes do not fit together, a conflict with the default
  // branch that git does not see. next() starts `conflict` on it (TaskResult.unclean `problems`), as on an unclean merge. A
  // problem of the PR's own change (too large for a build task, a package source it names) is no such conflict.
  if (g.step === "lint" && g.problems.length && g.problems.every((p) => !OWN_LINT_CODES.includes(p.code))) {
    const problems = lintProblems(g.problems);
    const summary = `${side.defaultBranch} at ${short(side.defaultHead)} merges cleanly, but the merged tree fails the lint checks (${g.problems.length === 1 ? "1 problem" : `${g.problems.length} problems`}). A conflict fix adapts the merge to it.`;
    return { end: "outcome", outcome: "nothing-to-do", result: { summary, unclean: { base: side.defaultHead, files: [], problems } } };
  }
  const why = `the gate refused the merge at ${g.step}: ${g.problems.map((p) => `${p.path ? `${p.path}: ` : ""}${p.detail}`).join("; ")}`;
  // The merge adds nothing beyond its two parents, so a mechanical or dependency refusal judged what they already hold: the
  // gate's own fault.
  return g.step === "mechanical" || g.step === "dependencies" ? ownFailed(why) : failed(why);
}

/**
 * Lint problems that are the PR's own change, not a conflict with the default branch: a change too large for a build task
 * (measured as the PR's own change on its default-branch parent), and a package source or setting the change names.
 */
const OWN_LINT_CODES: readonly GateProblem["code"][] = ["too-large", "package-source"];

/** The most lint problems of a refused clean merge an end keeps, and the most characters of each one's detail. */
export const LINT_PROBLEMS_MAX = 50;
export const LINT_DETAIL_MAX = 2_000;

/**
 * A detail cut to LINT_DETAIL_MAX characters: its first line (what failed) and the end of the rest, where a log tail has its
 * error, never splitting a surrogate pair.
 */
export function cutDetail(detail: string): string {
  if (detail.length <= LINT_DETAIL_MAX) return detail;
  const nl = detail.indexOf("\n");
  const head = nl >= 0 && nl <= LINT_DETAIL_MAX / 4 ? detail.slice(0, nl) : "";
  const mark = "\n(cut)\n";
  let tail = detail.slice(-(LINT_DETAIL_MAX - head.length - mark.length));
  if (/^[\uDC00-\uDFFF]/.test(tail)) tail = tail.slice(1);
  return `${head}${mark}${tail}`;
}

/**
 * The lint problems of a refused merge: each `path[:line]: detail`, or the detail alone when the problem names no path (a
 * lint script's or a build's log tail), with the detail cut (cutDetail). The first LINT_PROBLEMS_MAX are kept, and one more
 * entry counts the rest.
 */
function lintProblems(problems: readonly GateProblem[]): string[] {
  const out = problems.slice(0, LINT_PROBLEMS_MAX).map((p) => {
    const detail = cutDetail(p.detail);
    return p.path ? `${p.path}${p.line !== undefined ? `:${p.line}` : ""}: ${detail}` : detail;
  });
  if (problems.length > LINT_PROBLEMS_MAX) out.push(`and ${problems.length - LINT_PROBLEMS_MAX} more problems`);
  return out;
}

/** The lint problems of a clean merge the gate refused at lint (`pushCleanMerge`'s end with TaskResult.unclean `problems`); null for any other end. */
export function lintUnclean(end: RunEnd): string[] | null {
  if (end.end !== "outcome" || end.outcome !== "nothing-to-do") return null;
  const u = end.result.unclean;
  return u && !u.files.length && u.problems?.length ? u.problems : null;
}

/** The end of a merge whose branch holds the default branch's head already. */
export const upToDate = (side: Pick<MergeSide, "defaultBranch" | "defaultHead">): RunEnd =>
  ({ end: "outcome", outcome: "nothing-to-do", result: { summary: `The branch already holds ${side.defaultBranch} at ${short(side.defaultHead)}.`, mergedDefault: side.defaultHead } });

const failed = (why: string): RunEnd => ({ end: "outcome", outcome: "failed", why, result: { summary: why } });
/** A failed try of AutoCraft's own step, which no model made: new code may pass it (FailedEnd.own). */
const ownFailed = (why: string): RunEnd => ({ end: "outcome", outcome: "failed", why, result: { summary: why }, own: true });

/**
 * The end of a session's report for a kind whose result is only its summary, reply, follow-ups or question. The report is the
 * model's JSON: a decision is read through `questionOf`, and one with no question text fails the try with what it sent.
 */
export function reportEnd(r: SessionReport, repo: string): RunEnd {
  if (r.outcome === "failed") return failedOf(r);
  const followUps = followUpsOf(r);
  const result: TaskResult = { summary: r.summary, ...(r.reply && { reply: r.reply }), ...(followUps && { followUps }) };
  if (r.outcome !== "needs-decision") return { end: "outcome", outcome: r.outcome, result };
  const question = questionOf(r, repo, { again: true });
  if (!question) return unreadQuestionEnd(r, result);
  return { end: "outcome", outcome: "needs-decision", result: { ...result, question } };
}

/**
 * A run of a harness merge kind that ended before its end: an error a layer raised is infra; anything else fails the try as
 * AutoCraft's own. A park (the gate waits for a build task), a stop of the job or the task, and AutoCraft's own fault are no end of
 * the try: they go on to the task step, as a session run's do (src/task/session.ts runTask), so a parked run goes on when woken.
 * A commit AutoCraft's clone lacks objects of after a repair (CloneIncompleteError, from a push of the merge) is neither: it ends
 * `clone-incomplete`, keyed on the task's head (`task`), as runTask ends it, so the item waits for a new head instead of a retry.
 */
export function harnessError(e: unknown, task?: Pick<Task, "headAtStart">): RunEnd {
  if (e instanceof ParkedError || e instanceof StoppedError || e instanceof HarnessFault) throw e;
  if (e instanceof CloneIncompleteError) {
    return { end: "clone-incomplete", head: task?.headAtStart ?? e.sha, on: "pr", missing: e.missing.slice(0, NAMED_MISSING), lacks: e.missing.length, error: e.message };
  }
  const layer = infraLayerOf(e);
  if (layer) return { end: "infra", layer, error: (e as Error).message };
  return ownFailed(`the harness failed: ${(e as Error).message}`);
}

export const updateKind: KindModule = {
  kind: "update",
  // The seed is the merge commit only runUpdate makes; through the session path the run fails with this message.
  seed: () => { throw new Error("an update task runs through runUpdate, which makes the merge itself"); },
  prompt: () => { throw new Error("an update task runs no model"); },
  scopeSentence: () => null,
  end: (task, report) => reportEnd(report, task.item.repo),
  run: (db, task, run, deps) => runUpdate(db, task, run, { gate: deps.gate }),
};

/** How many commits of the default branch the head lacks. */
async function behindBy(side: MergeSide): Promise<number> {
  return Number((await side.git.must(["rev-list", "--count", `${side.head}..${side.defaultHead}`])).trim());
}

/**
 * The harness merge of the default branch: a clean merge is pushed through the gate; a branch that already holds the default
 * branch head has nothing to do; a conflict ends it with nothing to do, naming the files (TaskResult.unclean), and next() starts
 * `conflict` on that whatever GitHub's mergeability says; so does a clean merge the gate refuses at lint, naming the problems
 * instead of files; a branch that cannot
 * take the merge from AutoCraft (`pushTarget`) takes nothing, and the PR goes on through a merge batch. No model runs.
 *
 * The update a review takeover starts first (TaskTrigger.takeover) merges only a branch at least TAKEOVER_BEHIND_COMMITS behind
 * the default branch, so the takeover's session works on a current tree; a conflict ends it with nothing to do, and the conflict
 * takes its own course in next().
 *
 * An open run merges the same default-branch head on every execution: the first one records it on the run (TaskRun.mergedDefault)
 * and later ones fetch that commit again, so a run woken from a park makes the same merge and the gate finds the build task it
 * parked on. A recorded head the branch no longer holds (a force-push took it off) gives way to the branch's tip, which is recorded instead.
 */
export async function runUpdate(db: Db, task: Task, run: TaskRun, deps: MergeDeps = {}): Promise<RunEnd> {
  try {
    const side = await (deps.source ?? mergeSource)(db, task, run.mergedDefault);
    if (side.defaultHead !== run.mergedDefault) await (deps.pinDefault ?? pinMergedDefault)(db, run.id, side.defaultHead);
    const m = await mergeDefault(side);
    if (m.state === "up-to-date") return upToDate(side);
    if (task.trigger.takeover) {
      const behind = await behindBy(side);
      if (behind < TAKEOVER_BEHIND_COMMITS) return { end: "outcome", outcome: "nothing-to-do", result: { summary: `The branch is ${behind} commits behind ${side.defaultBranch}, fewer than ${TAKEOVER_BEHIND_COMMITS}: the review takeover works on it as it is.` } };
      if (m.state === "conflict") return { end: "outcome", outcome: "nothing-to-do", result: { summary: `${side.defaultBranch} at ${short(side.defaultHead)} does not merge cleanly (conflicts in ${m.files.join(", ")}): the review takeover works on the branch as it is.` } };
    }
    const target = await pushTarget(db, task, side, m.tree, deps.branch);
    if (target.to === "own-side" && target.found) return await landsOwnSide(db, task, target.found, deps.now ?? (() => new Date().toISOString()));
    if (m.state === "conflict") {
      const summary = `${side.defaultBranch} at ${short(side.defaultHead)} does not merge cleanly: conflicts in ${m.files.join(", ")}. A conflict fix merges it.`;
      return { end: "outcome", outcome: "nothing-to-do", result: { summary, unclean: { base: side.defaultHead, files: m.files } } };
    }
    return await pushCleanMerge(db, task, run, side, m.tree, deps);
  } catch (e) {
    return harnessError(e, task);
  }
}
