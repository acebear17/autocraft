// The gate (design 3.2): one for every push. Head lease, mechanical checks, dependency rule, lint on a fresh build pod,
// the push check call, then the push through src/github/write.ts. A refusal names every problem.
import type { Db } from "../db/index.ts";
import { AUTO_RULE, startedByPerson } from "../item/contract.ts";
import { GATE_STEPS, type GateInput, type GateProblem, type GateProblemCode, type GateResult, type GateStep, type LicenceFailure, type TaskKind } from "./contract.ts";
import { loadItems, refKey } from "../data/mirror/index.ts";
import { loadItemRow, openQuestion } from "../data/item/index.ts";
import { loadTask } from "../data/task/index.ts";
import { headAccepted } from "../item/facts.ts";
import { infraLayerOf } from "../effects/infra.ts";
import { exec, failReason, fixupDir, Git, GitKilledError, type Exec } from "../github/git.ts";
import { nameGiveaway, patchGiveaway, QUIET_PATCH_REFUSAL } from "../security/rules.ts";
import { buildScriptsAt, isLicenceOrOwnership, trustPath, type BuildScripts, type TreeReader } from "./protected.ts";
import { dependencyChanges, lintsAllowed, riskChanges } from "./manifest.ts";
import { NODE_SOURCE, nodeSilencing, rustAttrChange, TEST_PATH } from "./test-guard.ts";
import { buildTestOnPod, GateCannot, licencesOnPod, lintOnPod, npmLicencesOnPod, PackagesMissingError, SourceRefusedError } from "./build-check.ts";
import type { NpmLicenceTarget } from "../worker/node.ts";
import { npmDependencyChanges, pnpmWorkspaceChanges } from "./pnpm-lock.ts";
import { packageJsonChanges } from "../core/package-json.ts";
import { isNodeToolchain, repoToolchain } from "../build/toolchain-choice.ts";
import { repoHasNoCi } from "../merge/no-ci.ts";
import { pushCheck } from "./push-check.ts";
import { InfraError } from "../effects/infra.ts";
import { guardRepo, guardTaskPush, liveOf, TASK_PUSH_ACTION, type Live } from "../github/guard.ts";
import { pushBranch, pushOwnBranch, type Writer } from "../github/write.ts";
import { forkOf } from "../github/fork.ts";
import { isFork } from "../github/pushable.ts";
import { pipelineActor } from "../github/pipeline-account.ts";
import { FORK_WORKFLOWS_REASON, PUSH_DENIED, pushFailure, transientError, unreadablePush } from "../github/push-error.ts";
import { CloneIncompleteError, githubRepairFetch, repairClone, type RepairFetch } from "../build/clone-repair.ts";
import type { ExecResult } from "../github/exec.ts";
import { Client } from "../mirror.ts";
import { openImplementationPr } from "./kinds/implement.ts";

export type GateDeps = {
  /** AutoCraft's clone of the repository, which holds the base and the session's commit (src/task/workspace.ts commitOf). */
  tree(input: GateInput): Promise<TreeReader>;
  /**
   * rustfmt and clippy on the change, on a fresh build pod, and in a repo with no CI also the build and test of the changed tree
   * (design Q5); the gate waits for the build tasks' end events.
   */
  lint(input: GateInput, db: Db): Promise<GateProblem[]>;
  /** One read-only model call judging the diff against the scope sentence. */
  pushCheck(input: GateInput, db: Db): Promise<GateProblem[]>;
  /**
   * The push with the head lease, recorded in own_pushes. A refusal that says the branch moved or cannot take the push is
   * `ok: false`; GitHub or the network failing for a moment throws InfraError("github"); objects of the commit AutoCraft's clone
   * cannot read even after its repair throw CloneIncompleteError, which ends the run on the `clone-incomplete` hold.
   */
  /**
   * `denied`: GitHub refuses the push for good (no access to the branch, a workflow file); only a person can change that.
   * `workflows`: the refusal is of a workflow change on the author's fork, which GitHub lets no app push.
   */
  push(input: GateInput, db: Db): Promise<{ ok: true; head: string; pr?: number; handed?: number[] } | { ok: false; detail: string; denied?: true; workflows?: true }>;
  /**
   * The licence (an SPDX expression) of each named crate as Cargo resolves it on a fresh build pod; null when it has none.
   * `failed`: Cargo could not resolve the change's dependencies, or (`tooLarge`) the change is over the build task's patch limit.
   */
  licences(input: GateInput, crates: string[], db: Db): Promise<Map<string, string | null> | LicenceFailure>;
  /**
   * The licence (an SPDX expression, from its package.json) of each named npm package, a direct dependency of an importer of
   * the pnpm-lock.yaml in its directory, as the change's lockfiles install it on a fresh build pod, by name; null when it has
   * none, absent when it was skipped (an optional dependency for another platform). `failed`: the change's lockfile or
   * package.json could not be installed, or (`tooLarge`) the change is over the build task's patch limit.
   */
  npmLicences(input: GateInput, packages: NpmLicenceTarget[], db: Db): Promise<Map<string, string | null> | LicenceFailure>;
};

const cloneOf = async (input: GateInput): Promise<Git> => {
  const g = new Git(exec, fixupDir(), input.repo);
  await g.init();
  return g;
};

/**
 * The real seam. Lint, the build and test of a repo with no CI, and the licence lookup are build tasks on a fresh build pod (src/task/build-check.ts), the push check a
 * call on the task's Task Runner (src/task/push-check.ts). An implement task's push opens its own PR (`openImplementationPr`);
 * every other push goes to the PR's branch (`pushPrHead`).
 */
export const gateDeps: GateDeps = {
  tree: cloneOf,
  lint: async (input, db) => {
    const tree = await cloneOf(input);
    const noCi = await repoHasNoCi(db, input.repo);
    // In a Node repo with no CI the build and test leaves the lint scripts to the lint step, which compares them with the base.
    const [lint, built] = await Promise.all([lintOnPod(db, input, tree), noCi ? buildTestOnPod(db, input, tree) : []]);
    // A change too large for a build task is one problem, not one per step that could not queue it.
    return [...lint, ...(lint.some((p) => p.code === "too-large") ? built.filter((p) => p.code !== "too-large") : built)];
  },
  pushCheck: async (input, db) => await pushCheck(input, db),
  push: async (input, db) => input.task.kind === "implement" ? await openImplementationPr(db, input) : await pushPrHead(db, input),
  licences: async (input, crates, db) => await licencesOnPod(db, input, crates, await cloneOf(input), licenceAllowed),
  npmLicences: async (input, packages, db) => await npmLicencesOnPod(db, input, packages, await cloneOf(input), licenceAllowed),
};

/**
 * `live`: GitHub's PR as it is now (head, state), which the grant reads right before the push. `repairFetch`: the clone repair's
 * fetch after a push git could not read an object for (pushRepairing); GitHub's when absent.
 */
export type PushDeps = { exec: Exec; root: string; live: Live; repairFetch?: RepairFetch };
const realPushDeps = (db: Db): PushDeps => ({ exec, root: fixupDir(), live: liveOf(db, new Client(100)) });
const oneLine = (s: string, max = 300): string => s.replace(/\s+/g, " ").trim().slice(0, max);

/**
 * Runs `push` of `commit` from AutoCraft's clone `git` of `repo`. When git could not read an object in the clone (unreadablePush: a
 * fetch cut off partway left a commit without all its trees), it repairs the clone for each parent of the commit (repairClone
 * with its history) and pushes once more. The commit itself is not repaired: it was made in the clone, and GitHub does not have
 * it. Objects a parent still lacks after the repair, a second read error, or parents git cannot list throw CloneIncompleteError
 * (the run ends on the `clone-incomplete` hold); a parent listing that a signal ended (the time limit) throws GitKilledError, and
 * a repair whose fetch fails throws InfraError("github"). Any other failure of the repair (git or the disk of AutoCraft's side) is
 * thrown as it is, as on the seed path. Before the second push `still` reads the task's lease again (the repair can take long):
 * its refusal is returned as `{ refused }` and nothing more is pushed. Any other result is returned for the caller to read.
 */
async function pushRepairing(git: Git, repo: string, commit: string, push: () => Promise<ExecResult>, still: () => Promise<string | null>, fetch?: RepairFetch): Promise<ExecResult | { refused: string }> {
  const first = await push();
  if (first.code === 0) return first;
  const unreadable = unreadablePush(first.stderr);
  if (!unreadable) return first;
  const listed = await git.git(["rev-parse", `${commit}^@`]);
  if (listed.signal) throw new GitKilledError(`git rev-parse failed: ${failReason(listed)}`);
  if (listed.code !== 0) throw new CloneIncompleteError(repo, commit, [unreadable.object ?? commit], `and git could not list the commit's parents to repair them (${oneLine(failReason(listed), 120)})`);
  const parents = listed.stdout.split("\n").map((l) => l.trim()).filter((l) => /^[0-9a-f]{40,64}$/.test(l));
  // The repair's fetch is the network's; any other throw of the repair (git, the disk) is not.
  const fetchOf = fetch ?? githubRepairFetch;
  const fetchFailed = new WeakSet<object>();
  const marked: RepairFetch = async (dir, r, sha) => {
    try {
      await fetchOf(dir, r, sha);
    } catch (e) {
      if (typeof e === "object" && e !== null) fetchFailed.add(e);
      throw e;
    }
  };
  for (const parent of parents) {
    let missing: string[];
    try {
      missing = (await repairClone(git, repo, parent, { history: true, fetch: marked })).missing;
    } catch (e) {
      if (typeof e === "object" && e !== null && fetchFailed.has(e)) {
        throw new InfraError("github", oneLine(`the repair of AutoCraft's clone of ${repo} at ${parent.slice(0, 8)} failed: ${String((e as Error)?.message ?? e)}`), { cause: e });
      }
      throw e;
    }
    if (missing.length) throw new CloneIncompleteError(repo, parent, missing);
  }
  const refused = await still();
  if (refused !== null) return { refused };
  const again = await push();
  const unread = again.code === 0 ? null : unreadablePush(again.stderr);
  if (unread) throw new CloneIncompleteError(repo, commit, [unread.object ?? unreadable.object ?? commit], "and the push could not read it after the repair of its parents");
  return again;
}

/** The lease of the task's push read again after a repair: the task still runs, the item is neither held, parked nor closed, and the head is the one it started from (the reason it is not, else null). */
async function stillLeased(db: Db, input: GateInput, d: PushDeps): Promise<string | null> {
  const { repo, number } = input.task.item;
  const late = await lease(db, input);
  if (late.length) return late.map((p) => p.detail).join("; ");
  const g = await guardTaskPush(db, { repo, number }, input.task.id, input.base, d.live);
  return "refused" in g ? g.refused : null;
}

/** AutoCraft's own branch for a PR's conflict resolution, beside the batch branches; each new resolution of the PR replaces it. */
export const resolutionBranch = (number: number): string => `autocraft/resolved-${number}`;
/** AutoCraft's own branch for the CI fix of a merge train car kept with a PR; each new car fix of the PR replaces it. */
export const carFixBranch = (number: number): string => `autocraft/car-fix-${number}`;

/**
 * Where a resolution went: AutoCraft's own branch and its repository (owner/name), or why not. `denied`: GitHub refuses the push
 * to AutoCraft's own branch for good (a missing permission, a ruleset on autocraft/* branches), so another try fails the same way.
 */
export type ResolutionPush = { ok: true; head: string; remote: string; branch: string } | { ok: false; detail: string; denied?: true };

/**
 * The push of a conflict resolution a merge batch takes (a conflict task whose merge the PR's branch cannot take), or of a merge
 * train car's CI fix (`branch`: carFixBranch): under the task's grant (guardTaskPush: the running task at its head, the PR open there), the resolved merge commit goes to AutoCraft's own
 * branch where the batch branches go (the base repository on the app identity, else the pipeline account's fork), never to the
 * PR's branch. It is a repo write for the PR's merge, which needs neither switch when a person started or approved the PR. A
 * GitHub failure that passes is infra on the github layer; a refusal that stays is `denied`. An object AutoCraft's clone cannot
 * read is repaired once (pushRepairing), and throws CloneIncompleteError when the repair does not help.
 */
export async function pushResolution(db: Db, input: GateInput, d: PushDeps = realPushDeps(db), branch = resolutionBranch(input.task.item.number)): Promise<ResolutionPush> {
  const { repo, number } = input.task.item;
  const g = await guardTaskPush(db, { repo, number }, input.task.id, input.base, d.live);
  if ("refused" in g) return { ok: false, detail: g.refused };
  const row = await loadItemRow(db, { repo, number });
  const rg = await guardRepo(db, repo, "merge", "pipeline", undefined, { members: [{ ok: !!row && startedByPerson(row) }] });
  if ("refused" in rg) return { ok: false, detail: rg.refused };
  const w: Writer = { db, login: "core" };
  const refused = (stderr: string): ResolutionPush => {
    const f = pushFailure(stderr, `GitHub refused the push of ${branch}`);
    if (f.kind === "retry" || f.kind === "superseded") throw new InfraError("github", oneLine(`the push of ${branch} failed: ${f.reason}`));
    if (f.kind === "unreadable") return { ok: false, detail: oneLine(`the push of ${branch} failed: ${f.reason}`) };
    return { ok: false, denied: true, detail: oneLine(f.kind === "failed" ? `the push of ${branch} failed: ${stderr}` : f.reason) };
  };
  let remote: string;
  try {
    remote = await forkOf(w, rg, d.exec, (await pipelineActor(db, repo, d.exec)).login, repo, { task: input.task.id });
  } catch (e) {
    const msg = String((e as Error).message ?? e);
    // A fork GitHub has not shown yet, or a failure that passes, is tried again; a refusal that stays is the try's.
    if (/not visible yet/.test(msg) || transientError(e)) throw new InfraError("github", oneLine(msg), { cause: e });
    return refused(msg);
  }
  const git = new Git(d.exec, d.root, repo);
  await git.init();
  const r = await pushRepairing(git, repo, input.commit,
    () => pushOwnBranch(w, rg, git, "resolution-push", { repo, number, remote, branch, sha: input.commit }, { task: input.task.id, head: input.base }),
    () => stillLeased(db, input, d), d.repairFetch);
  if ("refused" in r) return { ok: false, detail: oneLine(`the push of ${branch} was not made after the repair of AutoCraft's clone: ${r.refused}`) };
  return r.code === 0 ? { ok: true, head: input.commit, remote, branch } : refused(r.stderr);
}

/**
 * The push of a task's commit to its PR's branch (design 3.2 step 6), under the item core's grant (guardTaskPush, which reads the
 * PR on GitHub at the task's starting head) and with git's lease on that head, through write.ts, which records it in own_pushes.
 * The commit is in AutoCraft's clone, where the harness made it. A branch that moved, or a push GitHub refuses
 * for good (no access to the fork, a workflow file, a protected branch), pushes nothing and says why; a failure that passes is
 * infra on the github layer. An object AutoCraft's clone cannot read is repaired once (pushRepairing), and throws
 * CloneIncompleteError when the repair does not help.
 */
export async function pushPrHead(db: Db, input: GateInput, d: PushDeps = realPushDeps(db)): Promise<{ ok: true; head: string } | { ok: false; detail: string; denied?: true; workflows?: true }> {
  const { repo, number } = input.task.item;
  const action = TASK_PUSH_ACTION[input.task.kind];
  if (!action) return { ok: false, detail: `a ${input.task.kind} task pushes no pull request branch` };
  const g = await guardTaskPush(db, { repo, number }, input.task.id, input.base, d.live);
  if ("refused" in g) return { ok: false, detail: g.refused };
  const row = (await loadItems(db, [{ repo, number }], "pr")).get(refKey(repo, number));
  if (!row || row.kind !== "pr" || !row.head_repo || !row.head_ref) return { ok: false, detail: `${repo}#${number} has no head branch AutoCraft knows` };
  const git = new Git(d.exec, d.root, repo);
  await git.init();
  const w: Writer = { db, login: "core" };
  const changed = input.diff.reduce((n, f) => n + f.patch.split("\n").filter((l) => /^[+-](?![+-]{2} )/.test(l)).length, 0);
  const target = { remote: row.head_repo, branch: row.head_ref, sha: input.commit };
  const r = await pushRepairing(git, repo, input.commit,
    () => pushBranch(w, git, action, g, target, { task: input.task.id, from: input.base, to: input.commit, files: input.diff.map((f) => f.path), changed }),
    () => stillLeased(db, input, d), d.repairFetch);
  if ("refused" in r) return { ok: false, detail: oneLine(`the push was not made after the repair of AutoCraft's clone: ${r.refused}`) };
  if (r.code === 0) return { ok: true, head: input.commit };
  const f = pushFailure(r.stderr, PUSH_DENIED);
  if (f.kind === "retry" && f.infra) throw new InfraError("github", oneLine(f.reason));
  if (f.kind === "denied" || f.kind === "workflows") {
    const fork = isFork(row);
    // No permission of the app's lets it push workflow changes to a fork.
    if (f.kind === "workflows") return fork ? { ok: false, denied: true, workflows: true, detail: FORK_WORKFLOWS_REASON } : { ok: false, denied: true, detail: oneLine(f.reason) };
    const noEdits = fork && !row.maintainer_can_modify;
    return { ok: false, denied: true, detail: oneLine(`${f.reason}${noEdits ? ": the branch is on the author's fork, which does not allow edits by maintainers" : ""}`) };
  }
  return { ok: false, detail: oneLine(f.reason) };
}

/**
 * Runs the steps in order. The harness steps (lease, mechanical, dependencies) all run, so a refusal there names every problem
 * they find, at the first step that refused. Lint, the push check and the push run only on a change the harness passed, each
 * after the one before it passed; the lease is read again right before the push. A failure a layer raises (InfraError) ends
 * the pass with that layer and no problems.
 */
export async function gate(db: Db, input: GateInput, deps: GateDeps): Promise<GateResult> {
  let step: GateStep = "lease";
  try {
    const found: GateProblem[] = [];
    let refused: GateStep | null = null;
    const note = (s: GateStep, problems: GateProblem[]) => {
      if (problems.length && refused === null) refused = s;
      found.push(...problems);
    };
    note("lease", await lease(db, input));
    step = "mechanical";
    const ctx = await changeContext(await deps.tree(input), input, { node: await isNodeRepo(db, input.repo) });
    note("mechanical", mechanical(input, ctx));
    step = "dependencies";
    note("dependencies", await dependencies(input, deps, ctx, db));
    if (refused !== null) return { pass: false, step: refused, problems: found };
    for (const [s, run] of [["lint", deps.lint], ["push-check", deps.pushCheck]] as const) {
      step = s;
      const problems = await run(input, db);
      if (problems.length) return { pass: false, step: s, problems };
    }
    // Lint and the push check take minutes: a person may have held, reopened or asked meanwhile.
    step = "lease";
    const late = await lease(db, input);
    if (late.length) return { pass: false, step, problems: late };
    step = "push";
    const pushed = await deps.push(input, db);
    if (!pushed.ok) return { pass: false, step, problems: [pushProblem(pushed)] };
    return { pass: true, head: pushed.head, ...(pushed.pr !== undefined && { pr: pushed.pr }), ...(pushed.handed?.length ? { handed: pushed.handed } : {}), steps: GATE_STEPS.map((s) => ({ step: s, ok: true as const })) };
  } catch (e) {
    if (e instanceof GateCannot) return { pass: false, step, problems: [], cannot: e.cannot };
    const layer = infraLayerOf(e);
    if (layer === null) throw e;
    const source = e instanceof SourceRefusedError ? { source: e.source } : e instanceof PackagesMissingError ? { packages: e.packages } : {};
    // A refused source's error has the task's whole summary after its own words (SOURCE_SUMMARY_MAX): the setting at its end
    // stays. So do the packages a toolchain image lacks.
    const max = e instanceof SourceRefusedError || e instanceof PackagesMissingError ? 600 : 300;
    return { pass: false, step, problems: [], infra: { layer, error: String((e as Error).message ?? e).replace(/\s+/g, " ").slice(0, max), ...source } };
  }
}

/**
 * The gate of a clean merge of the default branch that the harness made (kind `update`, design 3.3): the full lease (the head and
 * the item's I4 and I8 conditions), then the push with the lease. Steps 2–5 do not run: the merge adds no change of its own, and
 * its diff is the default branch's changes, which those checks would refuse for the wrong reason. A merge a session resolved (kind `conflict`) goes through `gate` with the diff
 * of its resolution against the merge commit.
 */
export async function mergeGate(db: Db, input: GateInput, deps: Pick<GateDeps, "push">): Promise<GateResult> {
  let step: GateStep = "lease";
  try {
    const refused = await lease(db, input);
    if (refused.length) return { pass: false, step, problems: refused };
    step = "push";
    const pushed = await deps.push(input, db);
    if (!pushed.ok) return { pass: false, step, problems: [pushProblem(pushed)] };
    return { pass: true, head: pushed.head, steps: [{ step: "lease", ok: true }, { step: "push", ok: true }] };
  } catch (e) {
    const layer = infraLayerOf(e);
    if (layer === null) throw e;
    return { pass: false, step, problems: [], infra: { layer, error: String((e as Error).message ?? e).replace(/\s+/g, " ").slice(0, 300) } };
  }
}

/** A push the seam refused, as the gate's problem: denied for good (a workflow change on a fork apart), or refused. */
const pushProblem = (p: { detail: string; denied?: true; workflows?: true }): GateProblem =>
  problem("push", p.workflows ? "push-workflows" : p.denied ? "push-denied" : "push-refused", p.detail);

const problem = (step: GateStep, code: GateProblemCode, detail: string, at: { path?: string; line?: number } = {}): GateProblem =>
  ({ step, code, ...(at.path !== undefined && { path: at.path }), ...(at.line !== undefined && { line: at.line }), detail });
const short = (sha: string | null | undefined): string => (sha ? sha.slice(0, 8) : "none");

/** Step 1: the head lease and the item's own conditions for a push (I4, I8). */
export async function lease(db: Db, input: GateInput): Promise<GateProblem[]> {
  return [...await headLease(db, input), ...await itemLease(db, input)];
}

/** The head: the item's head is still the one the task started from. An issue has no head: its task opens a PR of its own. */
export async function headLease(db: Db, input: GateInput): Promise<GateProblem[]> {
  const { repo, number } = input.task.item;
  const row = (await loadItems(db, [{ repo, number }], "pr")).get(refKey(repo, number));
  if (row?.kind === "issue") return [];
  const moved = (detail: string) => [problem("lease", "head-moved", detail)];
  if (!row) return moved(`${repo}#${number} is not a pull request AutoCraft knows`);
  if (row.state !== "OPEN") return moved(`${repo}#${number} is ${row.state.toLowerCase()}`);
  if (row.head_oid !== input.base) return moved(`the head moved from ${short(input.base)} to ${short(row.head_oid)} since the task started`);
  return [];
}

/** The item conditions a push needs. */
type ItemLeaseCode = Extract<GateProblemCode, "task-ended" | "item-parked" | "item-closed" | "question-open" | "no-goal" | "head-not-accepted">;

/**
 * The item: the task is still running (a hold, a reopen or a replacing command cancels it), the item is neither parked nor
 * closed, and the push is one I8 allows. A task a person asked for (`requestedBy`, whose write access request() checked)
 * carries its own authority at the head they asked at, which the head lease holds, and pushes beside an open question: a
 * person's command is no blocker to wait on, and next() checks the question against the new head after the push. Any other
 * task waits while a question is open (I4), and needs a goal that a person or the automatic rule set, and a starting head that
 * is the accepted head or reached from it by AutoCraft's own pushes.
 */
export async function itemLease(db: Db, input: GateInput): Promise<GateProblem[]> {
  const { task } = input;
  const ref = `${task.item.repo}#${task.item.number}`;
  const out: GateProblem[] = [];
  const add = (code: ItemLeaseCode, detail: string) => out.push(problem("lease", code, detail));
  const now = await loadTask(db, task.id);
  if (now?.state !== "running") add("task-ended", now ? `task ${task.id} is ${now.state}` : `task ${task.id} is gone`);
  const row = await loadItemRow(db, task.item);
  if (!row) {
    add("no-goal", `${ref} has no item row`);
    return out;
  }
  if (row.state === "merged" || row.state === "closed") add("item-closed", `${ref} is ${row.state}`);
  if (row.state === "parked" || row.parked)
    add("item-parked", `${ref} is ${row.parked?.kind === "backlog" ? "in the backlog" : "on hold"}${row.parked ? ` (${row.parked.by})` : ""}`);
  const person = task.requestedBy !== null && task.requestedBy.login !== AUTO_RULE;
  if (person) return out;
  const question = await openQuestion(db, task.item);
  if (question || row.state === "asking") add("question-open", question ? `question ${question.id} is open on ${ref}` : `${ref} is asking a question`);
  if (row.goal === null || (row.approved ?? row.started) === null) add("no-goal", `nobody set a goal on ${ref}`);
  if (row.kind === "pr" && !(await headAccepted(db, row, input.base)))
    add("head-not-accepted", `the head ${short(input.base)} is not the accepted head ${short(row.acceptedHead)} or reached from it by AutoCraft's own pushes`);
  return out;
}

/** Whether the repo builds in a node-* toolchain: only then do the gate's npm rules apply. */
export const isNodeRepo = async (db: Db, repo: string): Promise<boolean> => isNodeToolchain((await repoToolchain(db, repo)).toolchain);

/** What the mechanical and dependency steps read from AutoCraft's clone. */
export type ChangeContext = {
  /**
   * The repo builds in a node-* toolchain: the npm rules apply (silenced type checks and lints in JavaScript and TypeScript,
   * package.json settings, pnpm-lock.yaml parsing and its direct dependencies). A Rust repo's gate reads none of them.
   */
  node: boolean;
  /** The build scripts Cargo runs at the base, at each of the input's other parents, and at the commit; null when that side could not be read. */
  scripts: { base: BuildScripts; parents: BuildScripts[]; commit: BuildScripts };
  /**
   * Each changed Cargo.toml at the base and at the commit (null: no such file); "unreadable" when the clone could not give it.
   * `parents`: the file at each of the input's other parents, null when that parent has none, "unreadable" when the clone could not give it.
   */
  manifests: Map<string, Manifest | "unreadable">;
  /** Each changed pnpm-lock.yaml, read as `manifests` are. */
  lockfiles: Map<string, Manifest | "unreadable">;
  /** Each changed package.json, read as `manifests` are. */
  packageJsons: Map<string, Manifest | "unreadable">;
  /** Each changed pnpm-workspace.yaml, read as `manifests` are. */
  workspaceYamls: Map<string, Manifest | "unreadable">;
};

type Manifest = { before: string | null; after: string | null; parents: (string | null | "unreadable")[] };

/**
 * What a manifest check finds between the base and the commit, less what it does not also find between each other parent and
 * the commit: a merge is judged only on what it adds beyond every parent. A parent whose file could not be read or does not
 * parse excuses nothing.
 */
function onEverySide<T>(m: Manifest, find: (before: string | null) => T[] | null, key: (x: T) => string = String): T[] | null {
  const own = find(m.before);
  if (own === null) return null;
  const others = m.parents.map((p) => (p === "unreadable" ? null : find(p)?.map(key) ?? null));
  return own.filter((x) => others.every((o) => o === null || o.includes(key(x))));
}

const MANIFEST = /(^|\/)Cargo\.toml$/;
const PNPM_LOCK = /(^|\/)pnpm-lock\.yaml$/;
const PACKAGE_JSON = /(^|\/)package\.json$/;
const PNPM_WORKSPACE = /(^|\/)pnpm-workspace\.yaml$/;

/** The build scripts at `sha` that exist there: Cargo's default `build.rs` beside a manifest counts only when the file is there. */
async function scriptsAt(tree: TreeReader, sha: string): Promise<BuildScripts> {
  const scripts = await buildScriptsAt(tree, sha);
  const ls = await tree.git(["ls-tree", "-r", "--name-only", sha]);
  if (scripts === null || ls.code !== 0) return null;
  const files = new Set(ls.stdout.split("\n").filter(Boolean));
  return new Set([...scripts].filter((p) => files.has(p)));
}

export async function changeContext(tree: TreeReader, input: GateInput, o: { node?: boolean } = {}): Promise<ChangeContext> {
  const node = o.node ?? false;
  const parents = input.parents ?? [];
  const scripts = {
    base: await scriptsAt(tree, input.base), parents: await Promise.all(parents.map((p) => scriptsAt(tree, p))), commit: await scriptsAt(tree, input.commit),
  };
  const read = async (sha: string, path: string): Promise<string | undefined> => {
    const r = await tree.file(sha, path);
    return r.ok ? r.content : undefined;
  };
  const sidesOf = async (named: RegExp): Promise<Map<string, Manifest | "unreadable">> => {
    const out = new Map<string, Manifest | "unreadable">();
    for (const f of input.diff) {
      if (!named.test(f.path) && !(f.from && named.test(f.from))) continue;
      const before = f.status === "added" || (f.from !== undefined && !named.test(f.from)) ? null : await read(input.base, f.from ?? f.path);
      const after = f.status === "deleted" || !named.test(f.path) ? null : await read(input.commit, f.path);
      const at = named.test(f.path) ? f.path : f.from!;
      const others = await Promise.all(parents.map(async (p): Promise<Manifest["parents"][number]> => {
        const content = await read(p, at);
        if (content !== undefined) return content;
        return (await tree.git(["cat-file", "-e", `${p}:${at}`])).code === 0 ? "unreadable" : null;
      }));
      out.set(f.path, before === undefined || after === undefined ? "unreadable" : { before, after, parents: others });
    }
    return out;
  };
  const none = new Map<string, Manifest | "unreadable">();
  return {
    node, scripts, manifests: await sidesOf(MANIFEST), lockfiles: node ? await sidesOf(PNPM_LOCK) : none, packageJsons: node ? await sidesOf(PACKAGE_JSON) : none,
    workspaceYamls: node ? await sidesOf(PNPM_WORKSPACE) : none,
  };
}

/** An instruction's sentences: `.`, `;`, `!` or `?` ends one only before a space or the end, so paths and lint names stay whole. */
const sentences = (t: string): string[] => t.split(/[.;!?](?=\s|$)|\n/);
/** A negation just before a verb: "do not allow", "never ignore", "don't remove the". */
const NEGATED = /\b(not|never|don'?t|no|without)\s+(?:\w+\s+){0,2}$/i;
/** Before a noun (deletion, removal), verbs that keep the thing also negate it: "avoid the deletion of", "revert the removal of". */
const NOUN_NEGATED = /\b(not|never|don'?t|no|without|avoid(?:s|ing)?|prevent(?:s|ing)?|revert(?:s|ing)?|undo(?:es|ing)?|restor(?:e|es|ing)|keep(?:s|ing)?|stop(?:s|ping)?)\s+(?:\w+\s+){0,2}$/i;
const NOUN = /^(deletion|removal)$/i;
const ALLOW_VERB = /\b(allow|expect|silence|suppress)\b/gi;
const IGNORE_VERB = /\bignored?\b/gi;
const DELETE_VERB = /\b(delete|deletion|remove|removal|drop|rename)\b/gi;
const CHANGE_VERB = /\b(change|edit|update|add|set|remove|rename|replace|modify)\b/gi;
const CFG_WORD = /\bcfg\b/gi;
const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whether one sentence of the instruction has the verb, not negated, and names `name` exactly (not as part of a longer name or path). */
function said(instruction: string, verb: RegExp, name: string): boolean {
  if (!name) return false;
  return saidAs(instruction, verb, new RegExp(`(^|[^\\w:/.-])${escape(name)}($|[^\\w:/-])`));
}

/** Whether one sentence of the instruction has the verb, not negated, and matches `named`. */
function saidAs(instruction: string, verb: RegExp, named: RegExp): boolean {
  return sentences(instruction).some((s) => named.test(s) && [...s.matchAll(verb)].some((m) => !(NOUN.test(m[0]) ? NOUN_NEGATED : NEGATED).test(s.slice(0, m.index))));
}

const QUOTED = (name: string): string => `[\`'"]${escape(name)}[\`'"]`;
/**
 * How an instruction names a guarded package.json setting: `scripts.<name>`, or the script's name in backticks or quotes
 * beside the word script (`the \`test\` script`, `script "lint"`); `engines` or `packageManager` in backticks or quotes, or a
 * field of it (`engines.node`). Never a bare word: "add a test and fix the lint" names no script.
 */
function packageKeyNamed(key: string): RegExp {
  if (key.startsWith("scripts.")) {
    const n = key.slice("scripts.".length);
    return new RegExp(`(^|[^\\w:/.-])${escape(key)}($|[^\\w:/-])|\\b[Ss]cripts?\\s+${QUOTED(n)}|${QUOTED(n)}\\s+scripts?\\b`);
  }
  return new RegExp(`${QUOTED(key)}|(^|[^\\w:/.-])${escape(key)}\\.\\w`);
}

/** The names an instruction may use for a lint: its path, and for a tool's lint with a specific name (`clippy::too_many_lines`) that name alone. */
const lintNames = (lint: string): string[] => {
  const last = lint.split("::").pop()!;
  return last !== lint && last.includes("_") ? [lint, last] : [lint];
};

/**
 * What a task's instruction asks for in so many words: the one way past the attribute and test checks, per named target. A
 * silenced lint needs its name beside allow, expect, silence or suppress; an ignored test its name beside ignore; a deleted
 * test its name, a test file its path or file name, a test module `mod <name>`, beside delete, deletion, remove, removal, drop or rename; a
 * changed test configuration the test or `mod <name>` it guards beside `cfg`; a guarded package.json setting as packageKeyNamed
 * reads it beside change, edit, update, add, set, remove, rename, replace or modify; a protected file its exact path beside one
 * of those verbs or delete or drop (`path`, which only a person's instruction carries: see mechanical). Each in one sentence,
 * the verb not negated (NEGATED; NOUN_NEGATED before deletion or removal).
 */
function asked(instruction: string | null) {
  const t = instruction ?? "";
  return {
    allow: (lints: string[]): boolean => lints.length > 0 && lints.every((l) => lintNames(l).some((n) => said(t, ALLOW_VERB, n))),
    ignore: (test: string | null): boolean => test !== null && said(t, IGNORE_VERB, test),
    deletes: (...names: string[]): boolean => names.some((n) => said(t, DELETE_VERB, n)),
    cfg: (target: string | null): boolean => target !== null && said(t, CFG_WORD, target),
    changes: (key: string): boolean => saidAs(t, CHANGE_VERB, packageKeyNamed(key)),
    path: (p: string): boolean => said(t, CHANGE_VERB, p) || said(t, DELETE_VERB, p),
  };
}

/** A file the change leaves with a mode other than it had: any mode git reports, except a new plain file's. */
const modeChanged = (f: GateInput["diff"][number]): boolean => f.status !== "deleted" && f.mode !== undefined && !(f.status === "added" && f.mode === "100644");
const fileName = (p: string): string => p.split("/").pop() ?? p;

/**
 * Step 2: protected paths (the trust paths, licence and ownership files, the build scripts at the base, at a merge's other
 * parents and at the commit), build-time and source settings of a manifest, symlinks, binaries, modes, silenced lints, deleted,
 * ignored or configured-out tests, giveaway wording. A merge's build scripts and manifest settings count only where the commit
 * differs from every parent. Pure over what the clone gave.
 */
export function mechanical(input: GateInput, ctx: ChangeContext): GateProblem[] {
  const out: GateProblem[] = [];
  const add = (code: GateProblemCode, detail: string, at: { path?: string; line?: number } = {}) => out.push(problem("mechanical", code, detail, at));
  const asks = asked(input.task.instruction);
  // A trust path changes only at a person's word: an instruction AutoCraft wrote from a review may quote the PR's own text.
  const person = input.task.requestedBy !== null && input.task.requestedBy.login !== AUTO_RULE;
  const pathAsked = (p: string): boolean => person && asks.path(p);
  const { base: scriptsBase, parents: scriptsParents, commit: scriptsCommit } = ctx.scripts;
  const before = new Map<string, number>(), after = new Map<string, number>(), modsBefore = new Map<string, number>(), modsAfter = new Map<string, number>();
  const count = (m: Map<string, number>, names: string[]) => { for (const n of names) m.set(n, (m.get(n) ?? 0) + 1); };
  const parents = input.parents ?? [];
  const sides: [string, BuildScripts][] = [[input.base, scriptsBase], ...parents.map((p, i): [string, BuildScripts] => [p, scriptsParents[i] ?? null]), [input.commit, scriptsCommit]];
  for (const [sha, s] of sides)
    if (s === null) add("protected-path", `the build scripts at ${short(sha)} could not be read to check the change`);
  const touched = new Set(input.diff.flatMap((f) => [f.from, f.path].filter((x): x is string => !!x)));
  // A path counts only when its status at the commit differs from its status at the base and at every other parent.
  const from = sides.slice(0, -1).map(([, s]) => s);
  if (scriptsCommit && from.every((s) => s !== null))
    for (const p of new Set(sides.flatMap(([, s]) => [...(s ?? [])])))
      if (from.every((s) => s!.has(p) !== scriptsCommit.has(p)) && !touched.has(p)) add("protected-path", `${p} ${scriptsCommit.has(p) ? "becomes" : "stops being"} a build script`, { path: p });
  for (const f of input.diff) {
    for (const p of new Set([f.from, f.path].filter((x): x is string => !!x))) {
      // In a Node repo pnpm-workspace.yaml is judged by its settings below.
      if (ctx.node && PNPM_WORKSPACE.test(p)) continue;
      if ((sides.some(([, s]) => trustPath(p, s)) && !pathAsked(p)) || isLicenceOrOwnership(p)) add("protected-path", `${p} is a protected file`, { path: p });
    }
    const ws = ctx.workspaceYamls.get(f.path);
    if (ws === "unreadable") add("protected-path", `${f.path} could not be read to check it`, { path: f.path });
    else if (ws && !pathAsked(f.path)) {
      const changed = onEverySide(ws, (b) => pnpmWorkspaceChanges(b, ws.after));
      if (changed === null) add("protected-path", `${f.path} uses YAML the gate does not read (anchors, aliases, tags or merge keys), so its settings could not be checked`, { path: f.path });
      else for (const k of changed) add("protected-path", `${f.path} changes \`${k}\`, a pnpm setting that decides how packages are installed (only catalog, catalogs, allowBuilds, onlyBuiltDependencies and packages may change)`, { path: f.path });
    }
    if (f.symlink) add("symlink", `${f.path} is a symbolic link`, { path: f.path });
    if (f.binary) add("binary", `${f.path} is a binary file`, { path: f.path });
    if (modeChanged(f)) add("mode-change", `${f.path} gets file mode ${f.mode}`, { path: f.path });
    if (input.quiet && (patchGiveaway(f.patch) || (f.status !== "modified" && nameGiveaway(f.path)))) add("giveaway-wording", QUIET_PATCH_REFUSAL, { path: f.path });
    const gone = f.status === "deleted" ? f.path : f.status === "renamed" && f.from && !TEST_PATH.test(f.path) ? f.from : null;
    if (gone !== null && TEST_PATH.test(gone)) {
      if (!asks.deletes(gone, fileName(gone))) add("test-deleted", `the test file ${gone} is deleted`, { path: gone });
      continue;
    }
    const m = ctx.manifests.get(f.path);
    if (m === "unreadable") add("protected-path", `${f.path} could not be read to check it`, { path: f.path });
    else if (m) {
      const dir = f.path.slice(0, -"Cargo.toml".length).replace(/\/$/, "");
      const risks = onEverySide(m, (b) => riskChanges(b, m.after, dir));
      if (risks === null) add("protected-path", `${f.path} does not parse as a Cargo manifest`, { path: f.path });
      else for (const r of risks) add("protected-path", `${f.path} ${r.slice(0, 200)}: a build-time or source setting`, { path: f.path });
      for (const lint of onEverySide(m, (b) => lintsAllowed(b, m.after)) ?? [])
        if (!asks.allow([lint])) add("allow-attribute", `${f.path} sets lint ${lint} to allow`, { path: f.path, ...lineAt(f.patch, lint.split("::").pop()!) });
    }
    if (ctx.node && NODE_SOURCE.test(f.path))
      for (const s of nodeSilencing(f.patch)) if (!asks.allow(s.lints)) add("allow-attribute", `${f.path}:${s.line} adds \`${s.text}\`, which switches ${s.what} off`, { path: f.path, line: s.line });
    const pkg = ctx.packageJsons.get(f.path);
    if (pkg === "unreadable") add("protected-path", `${f.path} could not be read to check it`, { path: f.path });
    else if (pkg) {
      const changed = onEverySide(pkg, (b) => packageJsonChanges(b, pkg.after, { newScripts: false }), (c) => c.key);
      if (changed === null) add("protected-path", `${f.path} does not parse as a JSON object`, { path: f.path });
      else for (const c of changed) if (!asks.changes(c.key)) add("protected-path", `${f.path} changes \`${c.key}\`, which decides how the repository is checked or installed`, { path: f.path, ...pkgLineAt(f.patch, c.key) });
    }
    const lock = ctx.lockfiles.get(f.path);
    if (lock === "unreadable") add("protected-path", `${f.path} could not be read to check it`, { path: f.path });
    else if (lock && onEverySide(lock, (b) => npmDependencyChanges(b, lock.after)) === null) add("protected-path", `${f.path} does not parse as a pnpm lockfile`, { path: f.path });
    if (!f.path.endsWith(".rs") && !f.from?.endsWith(".rs")) continue;
    const r = rustAttrChange(f.patch, { testFile: TEST_PATH.test(f.path) });
    count(before, r.testsBefore);
    count(after, r.testsAfter);
    count(modsBefore, r.testModsBefore);
    count(modsAfter, r.testModsAfter);
    for (const s of r.silencing) if (!asks.allow(s.lints)) add("allow-attribute", `${f.path}:${s.line} adds \`${s.text}\`, which switches a lint off`, { path: f.path, line: s.line });
    for (const g of r.ignored) if (!asks.ignore(g.test)) add("test-ignored", `${f.path}:${g.line} marks ${g.test ? `test \`${g.test}\`` : "a test"} as ignored`, { path: f.path, line: g.line });
    for (const c of r.testCfg)
      if (!asks.cfg(c.target)) add("test-deleted", `${f.path}:${c.line} changes \`${c.text}\`${c.target ? ` on ${c.target}` : ""}, which decides whether tests are compiled`, { path: f.path, line: c.line });
  }
  for (const [name, n] of before)
    if (n > (after.get(name) ?? 0) && !asks.deletes(name)) add("test-deleted", `test \`${name}\` is removed, renamed or no longer marked as a test`);
  for (const [name, n] of modsBefore)
    if (n > (modsAfter.get(name) ?? 0) && !asks.deletes(`mod ${name}`)) add("test-deleted", `test module \`${name}\` is removed, renamed or no longer under cfg(test)`);
  return out;
}

/** The file line of the first changed line of a manifest patch that sets `key` (as a key, a dotted key's part or a table name), added lines first. */
function lineAt(patch: string, key: string): { line?: number } {
  const k = escape(key);
  const sets = new RegExp(`^\\s*(\\[\\[?[^\\]]*\\b${k}\\b[^\\]]*\\]|["']?${k}["']?\\s*[.=])`);
  const lines = changedLines(patch);
  const hit = lines.find((l) => l.added && sets.test(l.text)) ?? lines.find((l) => sets.test(l.text));
  return hit ? { line: hit.line } : {};
}

type ChangedLine = { text: string; line: number; added: boolean };

/** The added and removed lines of one file's patch, with their file line (new side for added, old side for removed). */
function changedLines(patch: string): ChangedLine[] {
  const out: ChangedLine[] = [];
  let old = 0, now = 0, inHunk = false;
  for (const l of patch.split("\n")) {
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
    if (h) { inHunk = true; old = Number(h[1]); now = Number(h[2]); continue; }
    if (!inHunk || l.startsWith("\\")) continue;
    if (l.startsWith("diff --git ")) { inHunk = false; continue; }
    if (l.startsWith("+")) out.push({ text: l.slice(1), line: now++, added: true });
    else if (l.startsWith("-")) out.push({ text: l.slice(1), line: old++, added: false });
    else { old++; now++; }
  }
  return out;
}

/** Task kinds that may change dependencies (design 3.2 step 3, open question 2); the others may change only Cargo.lock. */
const DEPENDENCY_KINDS: readonly TaskKind[] = ["do", "implement"];

/** The problem code of a licence lookup that could not run: a change over the build layer's patch limit is `too-large`, as in the lint step. */
const failedCode = (f: LicenceFailure): GateProblemCode => f.tooLarge ? "too-large" : "dependency-licence";

/**
 * Step 3: a changed dependency only for do and implement, and only with an allowed licence. A Rust dependency is an entry of a
 * Cargo.toml; a Node one a direct dependency of an importer of pnpm-lock.yaml. Read from both sides of each manifest or lockfile, and for a merge only the changes against every parent; one the mechanical step could not read or parse is refused
 * there. The licence lookup runs whenever the kind may change dependencies, so one refusal names a disallowed licence beside
 * the problems of the other steps.
 */
export async function dependencies(input: GateInput, deps: Pick<GateDeps, "licences" | "npmLicences">, ctx: ChangeContext, db: Db): Promise<GateProblem[]> {
  const changes = input.diff.flatMap((f) => {
    const m = ctx.manifests.get(f.path);
    if (!m || m === "unreadable") return [];
    const changed = onEverySide(m, (b) => dependencyChanges(b, m.after), (d) => `${d.name}\0${d.crate}\0${d.kept}`);
    return (changed ?? []).map((d) => ({ ...d, path: f.path, ...lineAt(f.patch, d.name) }));
  });
  const npm = input.diff.flatMap((f) => {
    const m = ctx.lockfiles.get(f.path);
    if (!m || m === "unreadable") return [];
    const changed = onEverySide(m, (b) => npmDependencyChanges(b, m.after), (d) => `${d.importer}\0${d.name}\0${d.kept}\0${d.version}`);
    return (changed ?? []).map((d) => ({ ...d, path: f.path, ...lockLineAt(f.patch, d.name) }));
  });
  if (!changes.length && !npm.length) return [];
  const kind = input.task.kind;
  if (!DEPENDENCY_KINDS.includes(kind)) {
    const at = (c: { path: string; line?: number }) => ({ path: c.path, ...(c.line !== undefined && { line: c.line }) });
    return [
      ...changes.map((c) => problem("dependencies", "dependency-kind", `${c.path}${c.line ? `:${c.line}` : ""} changes dependency ${c.crate}; a ${kind} task may change only Cargo.lock`, at(c))),
      ...npm.map((c) => problem("dependencies", "dependency-kind", `${c.path}${c.line ? `:${c.line}` : ""} changes dependency ${c.name}${c.importer === "." ? "" : ` of ${c.importer}`}; a ${kind} task may change only the locked versions of indirect packages`, at(c))),
    ];
  }
  const out: GateProblem[] = [];
  const judge = (name: string, l: string | null) => {
    if (l === null) out.push(problem("dependencies", "dependency-licence", `${name} names no licence`));
    else if (!licenceAllowed(l)) out.push(problem("dependencies", "dependency-licence", `${name} is licensed ${l}, which is not on the allowed list`));
  };
  const kept = [...new Set(changes.filter((c) => c.kept).map((c) => c.crate))];
  if (kept.length) {
    const licences = await deps.licences(input, kept, db);
    if (!(licences instanceof Map)) return [problem("dependencies", failedCode(licences), licences.failed)];
    for (const crate of kept) judge(crate, licences.get(crate) ?? null);
  }
  // A workspace package (`link:`) is the repository's own code, under its own licence.
  const added: NpmLicenceTarget[] = npm.filter((c) => c.kept && c.version !== null && !c.version.startsWith("link:"))
    .map((c) => ({ dir: c.path.slice(0, -"pnpm-lock.yaml".length).replace(/\/$/, "") || ".", importer: c.importer, name: c.name, version: c.version!, optional: c.optional }));
  if (added.length) {
    const licences = await deps.npmLicences(input, added, db);
    if (!(licences instanceof Map)) return [...out, problem("dependencies", failedCode(licences), licences.failed)];
    for (const name of new Set(added.map((p) => p.name))) if (licences.has(name)) judge(name, licences.get(name) ?? null);
  }
  return out;
}

/** The file line of the first changed line of a package.json patch that holds `key` (a script by its name) as a JSON key, added lines first. */
function pkgLineAt(patch: string, key: string): { line?: number } {
  const k = new RegExp(`^\\s*"${escape(key.startsWith("scripts.") ? key.slice("scripts.".length) : key)}"\\s*:`);
  const lines = changedLines(patch);
  const hit = lines.find((l) => l.added && k.test(l.text)) ?? lines.find((l) => k.test(l.text));
  return hit ? { line: hit.line } : {};
}

/** The file line of the first added line of a pnpm-lock.yaml patch that names package `name` as a key. */
function lockLineAt(patch: string, name: string): { line?: number } {
  const k = escape(name);
  const key = new RegExp(`^\\s*(?:'${k}'|"${k}"|${k}):`);
  const hit = changedLines(patch).find((l) => l.added && key.test(l.text));
  return hit ? { line: hit.line } : {};
}

/** The licences a new dependency may carry (SPDX identifiers): permissive licences only. */
export const ALLOWED_LICENCES: ReadonlySet<string> = new Set([
  "MIT", "MIT-0", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "ISC", "Zlib", "0BSD", "Unicode-3.0", "Unicode-DFS-2016", "CC0-1.0", "Unlicense", "BSL-1.0",
]);

/** Whether an SPDX expression lets us use the crate under allowed licences: one side of each OR, every side of each AND. `A/B` is the old spelling of `A OR B`. */
export function licenceAllowed(expr: string): boolean {
  const toks = expr.replace(/\//g, " OR ").match(/[()]|[^\s()]+/g) ?? [];
  let i = 0, bad = false;
  const op = (t: string | undefined) => t?.toUpperCase();
  const atom = (): boolean => {
    const t = toks[i++];
    if (t === "(") {
      const v = or();
      if (toks[i++] !== ")") bad = true;
      return v;
    }
    if (t === undefined || t === ")" || ["AND", "OR", "WITH"].includes(op(t)!)) { bad = true; return false; }
    // An exception only adds permissions: the licence it modifies decides.
    if (op(toks[i]) === "WITH") i += 2;
    return ALLOWED_LICENCES.has(t.replace(/\+$/, ""));
  };
  const and = (): boolean => { let v = atom(); while (op(toks[i]) === "AND") { i++; v = atom() && v; } return v; };
  const or = (): boolean => { let v = and(); while (op(toks[i]) === "OR") { i++; v = and() || v; } return v; };
  const v = or();
  return v && !bad && i === toks.length;
}
