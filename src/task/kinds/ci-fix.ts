// Task kind `ci-fix` (design 3.3): read the failing logs, find the cause, fix it; say so when the failure is not the PR's.
// A failure that is not the PR's ends as nothing-to-do, which is no failed try: next() merges the default branch into the PR or
// reruns the failed jobs, and asks a person only when a further CI fix finds the same (next.ts afterNotOurs). On a red-main PR
// (design 4.4) the failure is the task, never someone else's. When no failing check had a readable log, the end that pushed
// nothing says so (TaskResult.noLog), with whether the default branch fails those checks too: without that, the session had no
// evidence that the failure is not the PR's, and next() asks a person instead (ci-undiagnosed).
// The workspace holds the tree CI tested: a failing pull_request run tests the head merged with the default branch, and a merge
// batch the PR failed alone in tested its changes on the default-branch commit the batch was built on, so the harness makes
// that merge (clean only) and seeds the session there, and the push is the merge with the session's change on top. Once the
// default branch moved past that commit after a CI fix of the car, the merge is with the default-branch head the trigger names
// (`onMain`), so the session sees whether the failure is still there. With no named commit the branch holds, the default head
// merged is the one the run first merged (TaskRun.mergedDefault), so a job restart makes the same seed; a failure
// only in push runs, or in AutoCraft's build and test, keeps the bare head. When the PR's branch is on a fork and the merge
// brings in CI workflow changes, which GitHub lets no app push to a fork, the push is the session's change alone, applied on
// the PR's head (a merge batch is where the default branch meets the PR), and the prompt says so; a change that does not apply
// there ends the task with a `fork-workflows` cannot marked `onHead`, since a second try from the same seed meets the same head;
// the marker tells the reducer that no change of AutoCraft's waits to be pushed.
// A red merge train car whose log traces to no PR gets its triage on its last PR (`trigger.carFix`, runCarFix): the session works on
// the car's tip, judges the failure (carTriageEnd), and only a clear fix goes to AutoCraft's own branch and car_fixes, never to the
// PR's branch.
import type { Db } from "../../db/index.ts";
import { SCOPE_SENTENCES, type CarTriage, type FailedEnd, type GateInput, type KindModule, type OutcomeEnd, type RunEnd, type SessionReport, type Task, type TaskRun } from "../contract.ts";
import { InfraError } from "../../effects/infra.ts";
import { loadBatches } from "../../data/merge/index.ts";
import { addCarFix, recordRefusal, resolutionAt } from "../../data/landing/index.ts";
import { pinMergedDefault, pinNoLogChecks } from "../../data/task/index.ts";
import { checkFamily, checksRedOnDefault } from "../../mainci/no-new.ts";
import { ownerOf, slugOf, splitSlug } from "../../owners.ts";
import { inputDeps, logsFirst, runTask, unreadChecks, type CiLogs, type SessionDeps } from "../session.ts";
import { carFixBranch, gate, gateDeps, pushResolution, type GateDeps, type ResolutionPush } from "../gate.ts";
import { commitDiff, workspaceDeps, type ReadChange, type WorkspaceDeps } from "../workspace.ts";
import type { Git } from "../../github/git.ts";
import { gh } from "../review/diff.ts";
import { ciFixText } from "./prompt-text.ts";
import { failedOf, pushingEnd } from "./report.ts";
import { branchOf, defaultIdentity, harnessError, mergeDefault, mergeSource, mergeTitle, workflowsBetween, type BranchRead, type MergeSource } from "./update.ts";

/** Whether the task fixes the default branch's failures on its red-main PR (the trigger's `redMain`, set by next() 18). */
const onRedMain = (task: Task): boolean => task.trigger.redMain === true;

export const ciFixKind: KindModule = {
  kind: "ci-fix",
  seed: () => ({ at: "head", ref: null }),
  prompt: (input) => ciFixText(input, { redMain: onRedMain(input.task) }),
  scopeSentence: () => SCOPE_SENTENCES["ci-fix"]!,
  end: (task, report) => pushingEnd(report, task.item.repo, {}, report.notThePrs === true && !onRedMain(task) ? { notThePrs: true } : {}),
  run: (db, task, run, deps) => runCiFix(db, task, run, { session: deps.session, gate: deps.gate }),
};

/**
 * What the failing CI runs at a PR head tested: `merge` when one of them is a pull_request run (it tests the head merged with
 * the base branch), with the base commit GitHub names for this PR on such a run, or null when it names none.
 */
export type TestedRead = (repo: string, number: number, head: string) => Promise<{ merge: boolean; base: string | null }>;

const SHA = /^[0-9a-f]{40}$/;
const FAILED = ["failure", "timed_out", "startup_failure"];

export const readTested: TestedRead = async (repo, number, head) => {
  const jq = `[.workflow_runs[] | select(.conclusion as $c | ${JSON.stringify(FAILED)} | index($c)) | {event, base: ([.pull_requests[]? | select(.number == ${number}) | .base.sha][0])}]`;
  const r = await gh(["api", `repos/${slugOf(repo)}/actions/runs?head_sha=${head}&per_page=100`, "--jq", jq]);
  if (r.code !== 0) throw new InfraError("github", `the CI runs of ${repo}@${head.slice(0, 8)} could not be read: ${r.err.trim().split("\n")[0] || `gh exited ${r.code}`}`);
  const runs = JSON.parse(r.out || "[]") as { event?: string; base?: string | null }[];
  const pr = runs.filter((x) => x.event === "pull_request");
  return { merge: pr.length > 0, base: pr.map((x) => x.base ?? "").find((b) => SHA.test(b)) ?? null };
};

export type CiFixDeps = {
  session: SessionDeps;
  /** The gate's seams (the task step passes them): a car's CI fix runs the gate with its push replaced by carFixPush. */
  gate?: GateDeps;
  /** The push of a car's CI fix to AutoCraft's own branch (`pushResolution` to carFixBranch). */
  carFixPush?: (db: Db, input: GateInput) => Promise<ResolutionPush>;
  tested?: TestedRead;
  source?: MergeSource;
  /** Records the default-branch head an open run merged (TaskRun.mergedDefault); `pinMergedDefault` when absent. */
  pinDefault?: (db: Db, runId: number, sha: string) => Promise<void>;
  identity?: (db: Db, repo: string) => Promise<{ name: string; email: string }>;
  branch?: BranchRead;
  now?: () => string;
  /** Whether the default branch fails these checks too (`checksRedOnDefault`), for an end with no log to judge by (TaskResult.noLog). */
  redOnDefault?: (db: Db, repo: string, checks: readonly string[]) => Promise<boolean>;
  /** Records what the logs the run's session was given showed (TaskRun.noLogChecks); `pinNoLogChecks` when absent. */
  pinNoLog?: (db: Db, runId: number, checks: string[] | null) => Promise<void>;
};

/** The ref that keeps an item's ci-fix seed in AutoCraft's clone while the workspace is seeded from it. */
export const ciFixSeedRef = (number: number): string => `refs/item-session/ci-fix/${number}`;

/**
 * The merge the failing CI tested, as a commit in AutoCraft's clone: the head merged with the default-branch commit the CI
 * names (GitHub's base of a failing pull_request run, or the commit a merge batch the PR failed alone in was built on) when
 * the fetched default branch holds it, else with the default branch head. Null when the head is the tree CI tested (no
 * failing pull_request run, AutoCraft's build and test in a repo with no CI, the head already holds that commit) or the merge
 * does not apply cleanly (next() check 13 sends a conflict to `update` and `conflict`). A head whose conflict was resolved on
 * AutoCraft's side for a batch (`resolutionAt`) is merged with that resolution instead.
 *
 * Given the `run`, the default branch head merged when the CI names no commit the branch holds is the one its first execution found,
 * recorded on the run (TaskRun.mergedDefault) while the branch still holds it: a job restart makes the same merge commit from the
 * same PR head, and the session goes on in its workspace (session.ts resumedSeed). A commit the CI names and the branch holds is
 * merged instead, whatever the run recorded, so a restart that finds another named commit makes another seed.
 */
export async function mergedSeed(db: Db, task: Task, deps: Omit<CiFixDeps, "session">, run?: Pick<TaskRun, "id" | "mergedDefault">): Promise<{ commit: string; branch: string; sha: string; batch?: number; git: Git; head: string } | null> {
  const head = task.headAtStart;
  // AutoCraft's build and test (a repo with no CI) tested the bare head.
  if (!head || task.trigger.buildTask !== undefined) return null;
  let named: string | null;
  const batch = task.trigger.ciAt !== undefined ? task.trigger.failedBatch?.id : undefined;
  if (task.trigger.ciAt !== undefined) {
    // A batch is built on the default branch, or on the cars ahead of it in the train, whose bottom stands on `root_sha`; once the
    // default branch moved past that after a CI fix of the car, the trigger's `onMain` is the commit to merge with instead. With no
    // batch, `ciAt` is the default-branch head whose failures the task fixes (a red-main PR whose own CI does not show them).
    const b = batch !== undefined && !task.trigger.onMain ? (await loadBatches(db, [batch])).get(batch) : undefined;
    named = batch === undefined ? task.trigger.ciAt : task.trigger.onMain ?? (b ? b.root_sha ?? b.base_sha : null);
  } else {
    const tested = await (deps.tested ?? readTested)(task.item.repo, task.item.number, head);
    if (!tested.merge) return null;
    named = tested.base;
  }
  // The commit CI named is merged when the fetched default branch holds it, whatever the run pinned; the fallback is the run's first
  // default head (TaskRun.mergedDefault), so it makes the same merge at every execution of the run.
  const pin = run?.mergedDefault;
  let side = await (deps.source ?? mergeSource)(db, task, named ?? pin);
  const holds = !!named && (side.defaultHead === named || (await side.git.git(["merge-base", "--is-ancestor", named, side.defaultHead])).code === 0);
  // The source gave the tip for a named commit it does not hold: the fallback is the pin, not the tip.
  if (named && !holds && pin && side.defaultHead !== pin) side = await (deps.source ?? mergeSource)(db, task, pin);
  if (!holds && run && side.defaultHead !== pin) await (deps.pinDefault ?? pinMergedDefault)(db, run.id, side.defaultHead);
  const at = holds && named ? named : side.defaultHead;
  const s = { ...side, defaultHead: at };
  const m = await mergeDefault(s);
  let tree = m.state === "clean" ? m.tree : null;
  // A head whose conflict AutoCraft resolved on its own side was tested in the batch merged with that resolution.
  if (m.state === "conflict") {
    const r0 = await resolutionAt(db, task.item, head);
    const resolved = r0?.commit;
    const remote = r0?.remote ? splitSlug(r0.remote) : null;
    if (resolved && ((await s.git.git(["cat-file", "-e", `${resolved}^{commit}`])).code === 0 || (remote?.owner && await s.git.fetchCommit(remote.owner, remote.name, resolved)))) {
      const r = await s.git.mergeTreeOf(resolved, at);
      if (r.clean) tree = r.tree;
    }
  }
  if (tree === null) return null;
  const who = await (deps.identity ?? defaultIdentity)(db, task.item.repo);
  // Dated at its later parent, so the same merge is the same commit at every try: a try a restart cut off makes again, in a
  // clone that may never have held it, the seed its workspace holds (the commit was never pushed, so it cannot be fetched).
  const times = (await s.git.must(["log", "--no-walk=unsorted", "--format=%ct", s.head, at])).trim().split("\n").map(Number);
  const commit = await s.git.commitMerge(tree, [s.head, at], `${mergeTitle(s)}\n`, who, `${Math.max(...times)} +0000`);
  await s.git.must(["update-ref", ciFixSeedRef(task.item.number), commit]);
  return { commit, branch: s.defaultBranch, sha: at, ...(batch !== undefined ? { batch } : {}), git: s.git, head: s.head };
}

/**
 * The session's change (`commit`, made on the merge `seed`) applied on the PR's `head` alone: a three-way merge with the seed as
 * base, committed with the head as its only parent. A change that does not apply there, or makes no difference there, fails
 * the try, and runCiFix ends the try that failed on it with a `fork-workflows` cannot marked `onHead` (CannotBlock): no edit of
 * the session's tree changes what the head holds, and no change of AutoCraft's is left to push.
 */
export async function changeOnHead(git: Git, seed: string, commit: string, head: string, message: string, who: { name: string; email: string }): Promise<ReadChange> {
  const r = await git.git(["merge-tree", "--write-tree", "--name-only", "-z", `--merge-base=${seed}`, head, commit]);
  if (r.code !== 0 && r.code !== 1) throw new Error(`git merge-tree failed: ${r.stderr.trim().split("\n").pop() ?? r.code}`);
  const [tree = "", ...rest] = r.stdout.split("\0");
  const where = `on the pull request's head ${head.slice(0, 8)}, which is on the author's fork: the merge with the default branch the session worked on brings in CI workflow changes, which GitHub lets no app push to a fork`;
  if (r.code === 1) {
    const files = rest.slice(0, rest.indexOf("")).filter(Boolean);
    return { fails: `the change does not apply cleanly ${where}; it conflicts in ${files.join(", ") || "the merged files"}` };
  }
  if (tree.trim() === (await git.must(["rev-parse", `${head}^{tree}`])).trim()) return { fails: `the change makes no difference ${where}` };
  const onHead = await git.commit(tree.trim(), head, message, who);
  return { commit: onHead, diff: await commitDiff(git, head, onHead) };
}

/**
 * The seams of a session whose change goes onto the PR's head (`changeOnHead`): the change read from the pod is applied there,
 * and the gate judges that commit against the head alone, with no merge parent. A change that fails there is noted in `failed`.
 */
function onHeadSession(task: Task, m: { git: Git; head: string }, deps: CiFixDeps, failed: { fails: string | null }): SessionDeps {
  const w: WorkspaceDeps = deps.session.workspace ?? workspaceDeps;
  const identity = deps.identity ?? defaultIdentity;
  const gateOf = deps.session.gate ?? ((d: Db, i: GateInput) => gate(d, i, gateDeps));
  return {
    ...deps.session,
    workspace: {
      ...w,
      async readChange(d, ws, base, message) {
        const change = await w.readChange(d, ws, base, message);
        if (!change || !("commit" in change)) return change;
        const onHead = await changeOnHead(m.git, base, change.commit, m.head, message, await identity(d, task.item.repo));
        // Every read sets it, a cut turn's note too, and a later end may read nothing: runCiFix makes the cannot only when the
        // end's `why` is this text, so only the read that ended the try counts.
        failed.fails = "fails" in onHead ? onHead.fails : null;
        return onHead;
      },
    },
    gate: async (d, input) => {
      const own: GateInput = { ...input };
      delete own.parents;
      return await gateOf(d, own);
    },
  };
}

/**
 * One try of a ci-fix: the item session in a workspace seeded at the tree CI tested (`mergedSeed`), or at the head. A fork's
 * branch that the merge would give workflow changes gets the session's change alone, on its head (`onHeadSession`).
 */
export async function runCiFix(db: Db, task: Task, run: TaskRun, depsIn: CiFixDeps): Promise<RunEnd> {
  // A run resumed after a restart (its call set) does not read the logs first: it may go on with its call in the workspace that
  // holds the inputs it was first given (session.ts cutOff), or start again with inputs its session reads then.
  const first = run.callId === null ? await logsFirst(db, task, depsIn.session) : { deps: depsIn.session };
  if ("end" in first) return first.end;
  let deps: CiFixDeps = { ...depsIn, session: first.deps };
  if (task.trigger.carFix) return await runCarFix(db, task, run, deps, task.trigger.carFix);
  // Whether the session had any failed step's log to judge by. The first execution records what its read found on the run,
  // before the session starts. A resumed run that goes on in its workspace takes that record; one whose session starts again
  // with logs read afresh judges and records those instead (`fresh`).
  let unread: string[] | null = null;
  const fresh: { unread?: string[] | null } = {};
  if (noLogNeeded(task)) {
    const pin = deps.pinNoLog ?? pinNoLogChecks;
    if ("logs" in first) {
      unread = unreadChecks(task, first.logs);
      try {
        await pin(db, run.id, unread);
      } catch (e) {
        return harnessError(e);
      }
    } else {
      unread = run.noLogChecks !== undefined ? run.noLogChecks : await logsAgain(db, task, deps);
      const reader = deps.session.inputs?.ciLogs ?? inputDeps.ciLogs;
      const placed = deps.session.inputsPlaced;
      let read: CiLogs | null = null;
      deps = {
        ...deps,
        session: {
          ...deps.session,
          inputs: { ...deps.session.inputs, ciLogs: async (d, t) => (read = await reader(d, t)) },
          inputsPlaced: async (d) => {
            await placed?.(d);
            if (!read) return;
            const checks = unreadChecks(task, read);
            await pin(d, run.id, checks);
            fresh.unread = checks;
          },
        },
      };
    }
  }
  const end = await runCiFixOn(db, task, run, deps);
  const judged = fresh.unread !== undefined ? fresh.unread : unread;
  return judged ? await withNoLog(db, task, end, judged, deps) : end;
}

/** Whether a CI fix's end can count as not the PR's (notOursEnd), and so needs to say when it had no log to judge by. */
const noLogNeeded = (task: Task): boolean => !onRedMain(task) && !task.trigger.failedBatch && task.trigger.buildTask === undefined;

/**
 * The checks with no readable log, from the failing checks' logs read once more, for a resumed run that recorded no first read
 * (it started before TaskRun.noLogChecks). An empty read counts as no readable log, as a first read's does (unreadChecks). A
 * read that fails says nothing of what the session read when it began, so it gives null: no noLog mark.
 */
async function logsAgain(db: Db, task: Task, deps: CiFixDeps): Promise<string[] | null> {
  let logs: CiLogs;
  try {
    logs = await (deps.session.inputs?.ciLogs ?? inputDeps.ciLogs)(db, task);
  } catch (e) {
    console.error(`task ${task.id}: the failing checks' logs could not be read again for a resumed run: ${(e as Error).message}`);
    return null;
  }
  return unreadChecks(task, logs);
}

/**
 * An end that pushed nothing, of a session that had no failed step's log of any failing check: its result says so
 * (TaskResult.noLog), with whether the default branch fails those checks too. A failed read of the default branch, or no known
 * default-branch head to compare with, leaves that out: the end counts as one that found no failure there.
 */
async function withNoLog(db: Db, task: Task, end: RunEnd, checks: string[], deps: CiFixDeps): Promise<RunEnd> {
  if (end.end !== "outcome" || end.outcome === "failed" || end.outcome === "pushed") return end;
  let onDefault = false;
  try {
    onDefault = await (deps.redOnDefault ?? checksRedOnDefault)(db, task.item.repo, checks);
  } catch (e) {
    console.error(`task ${task.id}: the default branch's CI could not be read for the unreadable checks ${checks.join(", ")}: ${(e as Error).message}`);
    onDefault = false;
  }
  return { ...end, result: { ...end.result, noLog: { checks, ...(onDefault && { onDefault: true as const }) } } };
}

async function runCiFixOn(db: Db, task: Task, run: TaskRun, deps: CiFixDeps): Promise<RunEnd> {
  let merged: Awaited<ReturnType<typeof mergedSeed>>;
  try {
    merged = await mergedSeed(db, task, deps, run);
  } catch (e) {
    return harnessError(e);
  }
  if (!merged) return await runTask(db, task, run, ciFixKind, deps.session);
  const m = merged;
  let workflows: string[];
  try {
    workflows = await workflowsBetween(m.git, m.head, m.commit);
    if (workflows.length) {
      const b = await (deps.branch ?? branchOf)(db, task);
      if (!b.fork || !b.app) workflows = [];
    }
  } catch (e) {
    return harnessError(e);
  }
  const kind: KindModule = {
    ...ciFixKind,
    seed: () => ({ at: "merge-commit", ref: m.commit, parents: [m.sha] }),
    prompt: (input) => ciFixText(input, { redMain: onRedMain(input.task), merged: { branch: m.branch, sha: m.sha, ...(m.batch !== undefined ? { batch: m.batch } : {}) }, onHead: workflows.length > 0 }),
  };
  if (!workflows.length) return await runTask(db, task, run, kind, deps.session);
  const onHead: { fails: string | null } = { fails: null };
  const end = await runTask(db, task, run, kind, onHeadSession(task, m, deps, onHead));
  // The same seed and head would meet the same failure at a second try: the reducer carries the PR on AutoCraft's side or asks.
  // Only the end that failure caused (session.ts `failed(change.fails)`) becomes the cannot: a cut turn's note can leave the text
  // set while the try ends later for a reason of its own, which is a plain failed end.
  // Its `onHead` marker says that no change of AutoCraft's waits to be pushed: a person brings the branch up to date and fixes it.
  if (end.end === "outcome" && end.outcome === "failed" && onHead.fails !== null && end.why === onHead.fails) return { ...end, cannot: { rule: "fork-workflows", detail: onHead.fails, onHead: true } };
  // A fix of the PR's own CI on such a branch records it as the head's landing refusal: that CI tested a default branch the branch
  // cannot take, so the PR goes on through a merge batch. A batch's failure is the PR's own on the current default branch.
  if (end.end !== "outcome" || end.outcome === "failed" || task.trigger.failedBatch || !task.headAtStart) return end;
  const landing = { why: "fork-workflows" as const, detail: `merging ${m.branch} (${m.sha.slice(0, 8)}) into the branch on the author's fork brings in CI workflow changes (${workflows.join(", ")}), which GitHub lets no app push to a fork` };
  try {
    await recordRefusal(db, { ...task.item, head: task.headAtStart }, { ...landing, taskId: task.id, at: (deps.now ?? (() => new Date().toISOString()))() });
  } catch (e) {
    return harnessError(e);
  }
  return { ...end, result: { ...end.result, landing } };
}

const VERDICTS: readonly CarTriage["verdict"][] = ["fix", "flake", "culprits", "unclear"];
const line = (v: unknown, n: number): string => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, n) : "");

/**
 * The report's `car` object `{verdict, culprits, why, ran}` read: null when it is no object or names no verdict. Culprits are kept
 * only for `culprits` and only among `prs` (when known); a `culprits` verdict that names none of them is `unclear`.
 */
export function triageOf(raw: unknown, prs: readonly number[] | undefined): CarTriage | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const c = raw as Record<string, unknown>;
  const verdict = VERDICTS.find((v) => v === c.verdict);
  if (!verdict) return null;
  const named = verdict === "culprits" && Array.isArray(c.culprits) ? c.culprits.filter((n): n is number => Number.isInteger(n) && (n as number) > 0 && (!prs || prs.includes(n as number))) : [];
  const culprits = [...new Set(named)];
  return { verdict: verdict === "culprits" && !culprits.length ? "unclear" : verdict, culprits, why: line(c.why, 300), ran: line(c.ran, 600) || null };
}

/**
 * The end of a car triage session's report (`trigger.carFix`). `pushed` is the fix, unless the verdict says otherwise; `nothing-to-do` (or a reply) carries the verdict
 * for the train (TaskResult.carTriage), or none when the report has none, and pushes nothing. A decision asks nobody: it ends
 * nothing-to-do as unclear, its question in the summary. A failed try keeps a verdict it gave.
 */
export function carTriageEnd(task: Task, r: SessionReport): OutcomeEnd | FailedEnd {
  const said = triageOf(r.car, task.trigger.carFix?.prs);
  // A push whose verdict is not a fix is that verdict: the tree's change is never pushed.
  if (r.outcome === "pushed" && said && said.verdict !== "fix") return { end: "outcome", outcome: "nothing-to-do", result: { summary: r.summary, carTriage: said } };
  if (r.outcome === "pushed") {
    return pushingEnd(r, task.item.repo, { carTriage: { verdict: "fix", culprits: [], why: said?.why ?? "", ran: said?.ran ?? null } });
  }
  if (r.outcome === "failed") {
    const f = failedOf(r);
    return said && said.verdict !== "fix" ? { ...f, result: { summary: r.summary, ...f.result, carTriage: said } } : f;
  }
  const asked = r.outcome === "needs-decision" ? line((r.question as { text?: unknown } | undefined)?.text ?? r.question, 600) : "";
  // A question is an answer that the failure is not clear; a report with no verdict, or a fix it did not make, gives none.
  const verdict: CarTriage | null = asked ? { verdict: "unclear", culprits: [], why: said?.why ?? "", ran: said?.ran ?? null } : said && said.verdict !== "fix" ? said : null;
  const summary = asked ? `${r.summary}\n\nIt asked: ${asked}` : r.summary;
  return { end: "outcome", outcome: "nothing-to-do", result: { summary, ...(verdict && { carTriage: verdict }) } };
}

/**
 * One try of a merge train car's triage (`trigger.carFix`): the item session works in a workspace seeded at the car's tip, the commit
 * whose CI failed, and judges the failure (carTriageEnd); only a clear fix is a change, a commit on that tip. The gate judges it against the PR's head with the commit before the PR's
 * merge in the car as the other parent, and its push goes to AutoCraft's own branch (carFixBranch), never to the PR's branch: the
 * gate always runs here with that push, whatever gate the session carries. The commit is recorded as the PR's car fix at its head
 * onto that commit (car_fixes) and in the result (`carFix`), with no pushed head of the PR: the train rebuilds the car with it. A tip
 * gone from AutoCraft's clone and from GitHub (the car was superseded and its branch deleted) ends with nothing to do. GitHub refusing
 * the push to AutoCraft's branch for good fails the try.
 */
async function runCarFix(db: Db, task: Task, run: TaskRun, deps: CiFixDeps, fix: { car: number; tip: string; base: string; prs?: number[] }): Promise<RunEnd> {
  const head = task.headAtStart;
  if (!head) return { end: "outcome", outcome: "nothing-to-do", result: { summary: "The task has no head to keep the car's CI fix for." } };
  try {
    const side = await (deps.source ?? mergeSource)(db, task);
    for (const sha of [fix.tip, fix.base]) {
      if ((await side.git.git(["cat-file", "-e", `${sha}^{commit}`])).code === 0 || await side.git.fetchCommit(ownerOf(task.item.repo), task.item.repo, sha)) continue;
      return { end: "outcome", outcome: "nothing-to-do", result: { summary: `The merge car's commit ${sha.slice(0, 8)} is no longer in AutoCraft's clone or on GitHub: the merge queue goes on without a fix of the car.` } };
    }
  } catch (e) {
    return harnessError(e);
  }
  const kind: KindModule = {
    ...ciFixKind,
    seed: () => ({ at: "merge-commit", ref: fix.tip, parents: [fix.base] }),
    prompt: (input) => ciFixText(input, { redMain: false, car: fix.car }),
    end: carTriageEnd,
  };
  const keep = deps.carFixPush ?? ((d: Db, input: GateInput) => pushResolution(d, input, undefined, carFixBranch(task.item.number)));
  let kept: { remote: string; branch: string } | null = null;
  let denied: string | null = null;
  const push: Partial<GateDeps> = {
    push: async (input, d) => {
      const r = await keep(d, input);
      if (!r.ok) {
        if (r.denied) denied = r.detail;
        return { ok: false, detail: r.detail };
      }
      kept = { remote: r.remote, branch: r.branch };
      return { ok: true, head: r.head };
    },
  };
  // Never the session's own gate: in production it pushes to the PR's branch (pushPrHead).
  const gateOf = (d: Db, i: GateInput) => gate(d, i, { ...(deps.gate ?? gateDeps), ...push });
  const end = await runTask(db, task, run, kind, { ...deps.session, gate: gateOf });
  const refused = denied as string | null;
  if (refused !== null && !(end.end === "outcome" && end.outcome === "pushed")) {
    const why = `GitHub refused the car's CI fix on AutoCraft's own branch: ${refused}`;
    return { end: "outcome", outcome: "failed", why, result: { summary: why } };
  }
  const at = kept as { remote: string; branch: string } | null;
  if (end.end !== "outcome" || end.outcome !== "pushed" || !end.pushedHead) return end;
  const commit = end.pushedHead;
  const jobs = [...new Set((task.trigger.failingChecks ?? []).map(checkFamily))];
  try {
    await addCarFix(db, task.item.repo, {
      number: task.item.number, head, base: fix.base, tip: fix.tip, commit, jobs, remote: at?.remote ?? null, branch: at?.branch ?? null, car: fix.car,
      taskId: task.id, at: (deps.now ?? (() => new Date().toISOString()))(),
    });
  } catch (e) {
    return harnessError(e);
  }
  const ran = end.result.carTriage?.ran;
  const summary = `${end.result.summary}${ran ? `\n\nChecked in the workspace before CI: ${ran}` : "\n\nThe session ran no check of the fix in the workspace: GitHub CI on the rebuilt car is its first check."}\n\nThe fix of merge car ${fix.car} is ${at ? `on AutoCraft's branch ${at.branch}` : "kept by AutoCraft"}: the merge queue rebuilds the car with it, and nothing was pushed to the pull request's branch.`;
  const carFix = { commit, tip: fix.tip, ...(at ? { remote: at.remote, branch: at.branch } : {}) };
  return { end: "outcome", outcome: "pushed", result: { ...end.result, summary, carFix } };
}
