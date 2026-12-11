// The item session (design 3.1): one model session per item, in a workspace pod at the item's head, resumed across its
// pushing tasks; the read-only form for reviews and replies, in a workspace of its own that ends with its task. A try runs
// turns until the session reports an outcome; a pushing try reads the change from the pod, passes it through the gate and
// sends a refusal back as a follow-up turn, at most twice. A try a restart cut off goes on where it was: it takes the reply of the
// model call it had queued, in the same session and tree (cutOff).
import type { Db } from "../db/index.ts";
import { AUTO_RULE, BUILD_CHECK_NAME, type ItemKey, type Part, type Question } from "../item/contract.ts";
import { loadItemRow, loadItemRows, openQuestion } from "../data/item/index.ts";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { loadComments, loadItems, loadRepos, refKey } from "../data/mirror/index.ts";
import { loginsWithRole } from "../data/access/index.ts";
import { ownLoginTest } from "../github/identity.ts";
import { referenceDir } from "../reference.ts";
import { repoDocsFor } from "../sandbox/repo-docs.ts";
import { DISCUSSION_QUERY, fitDiscussion, liveEntries, mirrorEntries, type LivePr, type Writers } from "./review/discussion.ts";
import {
  addGateRecord, bindTaskSession, recordTurn, earlierTasks, earlierTries, endSessionRow, insertSession, liveSession, liveSessions, liveTasksMany, loadPassRecord, loadSteerRecord, loadTask, loginCutsOf, markStop, noteRun,
  runsOf, savePassRecord, sessionsOf, stopsOfRuns, taskStops, beginStage, endStage, loadStage, loadStagesOf, restartStage,
} from "../data/task/index.ts";
import { gateStage, gateStageOf, inStage, stageRef, type GateStageData, type GateStageRow } from "./journal.ts";
import { NewerStateError, SAVED_STATE_VERSION } from "../runner/saved-state.ts";
import { PARK_LEASED_RECHECK_MS, PARK_RECHECK_MS, ParkedError, parkPoint, wakeKey } from "../runner/park.ts";
import { adoptCall, adoptCalls, ASK_PROMPT, loadCallOrigin, loadCalls, loadSessionParents, SESSION_FALLBACK_PREFIX, withdrawCalls, type CallOrigin, type CallSummary } from "../data/runners/index.ts";
import { liveBoundCalls, loadLastCallOf } from "../data/build/index.ts";
import { loadQuiet } from "../data/security/index.ts";
import { awaitCall, resumeRefusal, type Outcome as CallOutcome } from "../remote/calls.ts";
import { queueNotedWorkspaceCall, queueWorkspaceCall, type WorkspaceCallRequest } from "../build/workspace-call.ts";
import { callLevel } from "../remote/level.ts";
import { dependencyFetchDownFor, STOPPED_STREAK, workspaceStoppedFor } from "../build/workspace-relay.ts";
import { NO_MIRROR_NOTE } from "../build/workspace-fetch.ts";
import { BuildError, buildEnvsOf } from "../build/envs.ts";
import { SourceTooLargeError } from "../build/source-limit.ts";
import { CloneIncompleteError, NAMED_MISSING } from "../build/clone-repair.ts";
import { isNodeToolchain, repoToolchain, toolchainsOf, type ToolchainChoice } from "../build/toolchain-choice.ts";
import { finishCallRun, finishCallRunWith } from "../agents/runs.ts";
import { GivenBackError, NoTakerError, StoppedError, WaitLimitError } from "../agents/call.ts";
import { giveBackCheck, loadPassRouter, runLane, TURN_QUEUE_WAIT_MS } from "../runner/core-route.ts";
import { readFailure } from "./ci-logs.ts";
import { buildTestLog, PackagesMissingError } from "./build-check.ts";
import { wholeReplyJson } from "../core/reply-json.ts";
import { InfraError, infraLayerOf } from "../effects/infra.ts";
import { ITEM_SERVER } from "../itemtools/index.ts";
import { relatedStatements } from "../memory/retrieve.ts";
import { tierOfModel } from "../remote/mode.ts";
import type { Tier } from "../remote/protocol.ts";
import { cachedDiff, gh, ghDiff, type DiffResult } from "./review/diff.ts";
import { prDiffOrGit } from "./review/own-diffs.ts";
import { exec, fixupDir, Git } from "../github/git.ts";
import { eitherSourceSetting } from "../worker/tarball.ts";
import { ownPushLanded, readConfig, REPO_SETTINGS, settingKey, SETTINGS } from "../data/control/index.ts";
import {
  GATE_REFUSALS_MAX, GATE_STEPS, GATE_STAGE_PREFIX, GIVEN_BACK, HARNESS_KINDS, HeadMovedError, implementedParts, isIssueReview, NO_ROOM, REPORT_LOST, LOGIN_CUTS_MAX, OUTCOMES, deniedPush, SESSION_LIMIT_DEFAULTS, STOPS_CONTINUED_MAX,
  type CannotBlock, type OutcomeEnd, type GateInfra, type GateInput, type GateProblem, type GateRecord, type GateResult, type ItemSession, type InfraEnd, type ItemStanding, type KindModule, type PassContext, type PassPlan, type PassRecord, type RunEnd, type SessionForm, type SessionInput, type SourceSizeEnd, type CloneIncompleteEnd, type PackagesMissingEnd, type StoppedEnd, type TurnCut, type TurnStopLimit,
  type SessionReport, type Task, type TaskRun, type TaskState, type TextProblem,
} from "./contract.ts";
import { gate, gateDeps, mergeGate } from "./gate.ts";
import { ensurePrompts } from "../data/prompts/index.ts";
import { callVersionOf, claudeParts, claudePromptOf, repoGuidance } from "../prompts/index.ts";
import { listOf, taskPromptId, upstreamNote } from "./kinds/prompt-text.ts";
import { inPrDiff, inReadDiff, notInPr, partsNaming } from "./pr-scope.ts";
import type { TaskPromptId } from "../prompts/tasks.ts";
import { ownerOf, slugOf } from "../owners.ts";
import { endItemSessions, withdrawIfStopped } from "./stop.ts";
import { CONSUMERS_SERVER, REFERENCE_SERVER } from "../remote/bundle.ts";
import { visibleConsumersOf } from "../deps/consumers.ts";
import { ciLogPath, PR_DIFF_PATH, REPO_DOC_NAMES, REPO_DOCS_DIR, requestedBase, workspaceDeps, type DependencyFetch, type InputFile, type Seed, type WorkspaceDeps, type WorkspaceRef } from "./workspace.ts";
import type { UpstreamClones } from "./upstreams.ts";
import { RunRows } from "./run-rows.ts";
import { withoutBotBlocks } from "../itemtools/server/bot-text.ts";

/** How a run that ended because its workspace stopped answering begins its error. */
export const WORKSPACE_STOPPED = "the workspace stopped answering";
/** The ends of a task its workspace stopping may cause; the next one is the work's outcome. */
const WORKSPACE_STOPS_MAX = 2;
/** How a run that ended because its last fetch_dependencies call failed in AutoCraft's infrastructure begins its error. */
export const DEPENDENCY_FETCH_DOWN = "fetch_dependencies failed in AutoCraft's infrastructure";
/** The ends of a task its dependency fetch failing in AutoCraft's infrastructure may cause; the next one is the work's outcome. */
const DEPENDENCY_FETCH_DOWNS_MAX = 2;

/** Turns one try sends at most, whatever they are (the task, report requests, gate follow-ups); past it the try fails. */
export const TRY_TURNS_MAX = 8;
/** A pushing session with more turns than this, or older than a day, is ended at its next task and a fresh one starts. */
export const SESSION_TURNS_MAX = 40;
export const SESSION_AGE_MS = 24 * 3600_000;
/** A failing check's log placed in the pod is cut to its last this many characters per failed step. */
export const CI_LOG_CAP = 400_000;
const SHA = /^[0-9a-f]{40}$/;

/**
 * One model turn asked of the runner seam. `resume`: the call whose harness session the turn continues. `adopt`: the turn is the
 * reply of that call, which the run queued before a restart and is still open or answered: it is waited for, not asked again; a
 * follow-up among them that its session's runner does not take falls back to a fresh call like a new one, with `fresh`, else the
 * message it was queued with (`prompt` is the try's first one, not necessarily that call's).
 * `queued`: told the id of the call as soon as it is queued, so a restart finds it on the run.
 */
export type TurnRequest = {
  db: Db; session: ItemSession; task: Task; run: TaskRun; workspace: WorkspaceRef;
  prompt: string; resume: string | null; readOnly: boolean; adopt?: string;
  /** The prompt of the fresh call a resumed turn falls back to when its session's runner never takes the resume (`prompt` continues a session; this one starts it). */
  fresh?: string; queued?: (callId: string) => Promise<void>;
  /**
   * The turn notes its call on run `runId` as `queued` does, in the statement that queues it, which queues nothing while the task
   * does not run (the turn's stop check), so the turn reads the task only when it was refused; `told` hears each call so noted. A
   * turn that takes it uses it in place of `queued`.
   */
  notes?: { runId: number; told?: (callId: string) => void };
  /** Added to the prompt of the fresh call a turn taken back (`adopt`) falls back to, when that prompt does not hold it already. */
  freshNote?: string;
  /**
   * The turn asks the session of `resume` again for a report it gave before a restart lost it, or takes back (`adopt`) a call
   * that asked so. It never falls back to a fresh call, which would hold neither the task nor the report: a resume the runner
   * refuses or withdraws ends the try with REPORT_LOST, and the task tries again from the item as it is.
   */
  askAgain?: true;
  /** The call gets the repo's reference documentation tools. */
  reference?: boolean;
  /** The call gets the consumer_uses tool on the repo's downstream consumers (SessionInput.consumers). */
  consumers?: boolean;
  /** The catalogue prompt, model and effort the turn runs with in place of the task's own (a review variant's passes). */
  as?: TurnAs;
  /**
   * A read-only sibling call (a review's specialist pass) on `login`'s Task Runner: it shares the workspace with the other passes
   * (src/build/workspace-call.ts), and waits in the queue for runner room as long as it takes, with no wait limit.
   */
  sibling?: { login: string };
  /** For `adopt`: the session the call continues and the prompt it was queued with, as the run's wake read them (RunRows); read again when absent. */
  origin?: CallOrigin;
  /** For `adopt`: whether the run took the call back already, with the other calls its wake found open (adoptCalls); taken here when absent. */
  adopted?: boolean;
  /** The repo's toolchain for the turn's prompt, read once for the run's turns (repoToolchain); read again when absent. */
  toolchain?: () => Promise<ToolchainChoice>;
  /** The toolchains the build environments have images for, from the environments the run's wake read (RunRows); read again when absent. */
  toolchains?: ReadonlySet<string>;
};
/**
 * A turn's prompt in place of its task's: a registered task prompt, one of its models, an effort (the prompt's when absent), and
 * the harness turns the call may take (TURN_CALL.maxTurns when absent).
 */
export type TurnAs = { promptId: TaskPromptId; model: string; effort?: SessionPrompt["effort"]; maxTurns?: number };
/** Where a run's last call is: `open` (queued, leased, or answered and unread), `read` (its reply was read), or `ended` (failed or gone). */
export type EarlierCall = "open" | "read" | "ended";
/**
 * A turn's reply: the report, or null with why the reply was not one; `model`: the model the turn ran on. `stopped`: the helper
 * ended the turn before its reply, at a progress limit or a cut (TurnStopLimit), with the model's last text; the report is then null.
 * `cost`: what the turn's call reported, in USD; null when it reported none (a stopped turn: its tokens stay on its agent run).
 */
/**
 * `ended`: the outcome of the turn's call when the turn left its reply unread and its run open, for the turn's record to take
 * and end in its own write (turnRecorded).
 */
export type TurnReply = { callId: string; report: SessionReport | null; error?: string; cost: number | null; model?: string; stopped?: { limit: TurnStopLimit; error: string; lastText: string | null }; ended?: CallOutcome };

/** The item's own facts a session's inputs come from; each has a real default, and the simulator and tests replace them. */
export type InputDeps = {
  /** The title, body and discussion (src/task/review/discussion.ts): a pull request's read live with its review threads, an issue's from the mirror. */
  item(db: Db, item: ItemKey): Promise<SessionInput["item"]>;
  /** The item's start and merge approval, from its row. */
  standing(db: Db, item: ItemKey): Promise<ItemStanding | null>;
  /**
   * The default branch's maintainer documents (AGENTS.md as AGENTS.txt, ROADMAP.md) that exist; none when they cannot be read.
   * `rows`: the run's kept rows, whose repo row a wake read.
   */
  repoDocs(db: Db, repo: string, rows?: KeptRows): Promise<{ name: string; text: string }[]>;
  /** Whether the repo has private reference documentation, whose tools a review's calls get. */
  reference(repo: string): Promise<boolean>;
  /** The repo's downstream consumers the item's tasks may see (src/deps/consumers.ts visibleConsumersOf), by name. */
  consumers(db: Db, repo: string): Promise<string[]>;
  parts(db: Db, item: ItemKey): Promise<Part[]>;
  question(db: Db, item: ItemKey): Promise<Question | null>;
  /** Whether the item is a pull request, as the mirror has it: only a PR has a diff to place. `rows`: as for repoDocs, with the item's row. */
  isPr(db: Db, item: ItemKey, rows?: KeptRows): Promise<boolean>;
  /** The PR's diff at the task's head (the cached read), null when the task names no head. The session gets its text; a review reads it before the seed (reviewBeforeRun). */
  prDiff(db: Db, task: Task): Promise<DiffResult | null>;
  /**
   * The failing checks' logs at the task's head, one text per check. `notYet`: the check failed in an Actions run whose failed
   * steps' log GitHub has not served yet, and a later read may find it (not gone, not a timeout or cancel). `unread`: no failed
   * step's log of the check could be read, so its text says only that (unreadChecks).
   */
  ciLogs(db: Db, task: Task): Promise<{ check: string; text: string; notYet?: true; unread?: true }[]>;
  ownerStatements(db: Db, item: ItemKey): Promise<string[]>;
  /** The PR's diff at the head the review task `taskId` started at (the head a part it found was reviewed at); null when it cannot be read. */
  reviewedDiff(db: Db, taskId: number): Promise<string | null>;
  /** The default branch head, for a seed at `default-head` that names no commit. */
  defaultHead(db: Db, repo: string): Promise<string>;
  /** Whether the item is a quiet security PR, whose pushes the gate checks for giveaway wording. */
  quiet(db: Db, item: ItemKey): Promise<boolean>;
};

/** The rows a run's wake read that the item's inputs take in place of a read of their own (RunRows). */
export type KeptRows = Pick<RunRows, "repo" | "item"> & Partial<Pick<RunRows, "refresh" | "earlierTasks" | "tries">>;

/** What a session needs from outside: the runner call, the workspace pods, the gate and the item's inputs, so tests can stub them. */
export type SessionDeps = {
  /** One model turn on the claimed Task Runner; returns the session's report, or throws an InfraError. */
  turn(o: TurnRequest): Promise<TurnReply>;
  /**
   * `turn` checks that the task still runs where it queues its call (TurnRequest.notes), and throws TaskStoppedError when it does
   * not: the turn loop makes no stop check of its own before such a turn.
   */
  turnChecksTask?: boolean;
  /** The workspace pods; the real ones (`workspaceDeps`) when absent. */
  workspace?: WorkspaceDeps;
  /** The gate; `gate(db, input, gateDeps)` when absent. */
  gate?: (db: Db, input: GateInput) => Promise<GateResult>;
  /** The gate of a clean harness merge (kind update): lease and push; `mergeGate(db, input, gateDeps)` when absent. */
  mergeGate?: (db: Db, input: GateInput) => Promise<GateResult>;
  /** Keeps a gate pass on the run; `addGateRecord` when absent. */
  recordGate?: (db: Db, runId: number, record: GateRecord) => Promise<void>;
  /** Where a run's last call is, for a try a restart cut off; read from `remote_calls` when absent. */
  earlierCall?: (db: Db, callId: string) => Promise<EarlierCall>;
  /** The task's current state, null when its row is gone; read from `tasks` when absent. */
  taskState?: (db: Db, taskId: number) => Promise<TaskState | null>;
  inputs?: Partial<InputDeps>;
  /**
   * Called once the try's inputs, read for this execution (sessionInput), are written into its workspace before its first turn:
   * a try that starts, starts again after a restart, or goes on from a progress stop. Not called when a try a restart cut off goes
   * on in the workspace that holds the inputs it was first given (cutOff). An error it throws ends the execution before any turn.
   */
  inputsPlaced?: (db: Db) => Promise<void>;
  now?: () => string;
  /** The run's kept rows (RunRows), shared with the kind's own reads of them (a review's steering); runTask makes them when absent. */
  rows?: RunRows;
};

// ---- sessions ---------------------------------------------------------------------------------------------------------

const ageMs = (s: ItemSession, at: string): number => Date.parse(at) - Date.parse(s.startedAt);

/**
 * The item's session for a task of `form`. Pushing: the live one, unless `fresh` (a later try starts a fresh session, design
 * 3.5) or it is past SESSION_TURNS_MAX or SESSION_AGE_MS, which are ended first. Read-only: always a new one, so a review never
 * shares a tree or a harness session with another task.
 */
export async function sessionFor(db: Db, item: ItemKey, form: SessionForm, at: string, o: { fresh?: boolean; workspace?: WorkspaceDeps } = {}): Promise<ItemSession> {
  if (form === "push") {
    const live = await liveSession(db, item, "push");
    if (live && !o.fresh && live.turns <= SESSION_TURNS_MAX && ageMs(live, at) <= SESSION_AGE_MS) return live;
    if (live) await endSession(db, live, at, o.workspace);
  }
  return await insertSession(db, { item, form, workspaceId: null, head: null, lastCallId: null, startedAt: at });
}

/** Ends a session and releases its workspace: the one read and, when a workspace request committed since, the one the ended row holds. */
export async function endSession(db: Db, session: ItemSession, at: string, workspace: WorkspaceDeps = workspaceDeps): Promise<void> {
  const ended = await endSessionRow(db, session.id, at);
  if (!ended) return;
  for (const id of new Set([session.workspaceId, ended.workspaceId])) {
    if (id !== null) await workspace.releaseWorkspace(db, { id, repo: session.item.repo, head: session.head ?? "" });
  }
}

/** Item states whose sessions end (endItemSessions). */
const STOPPED_STATES: readonly string[] = ["parked", "merged", "closed"];

/**
 * The session sweep, beside the item sweep: ends the live sessions that nothing will use again, with their workspaces, so the
 * live set stays as large as the work. Of an item that stopped (parked, merged, closed) or has no row; a read-only session no
 * live task runs in (its job ended before its run's own end); a pushing session past SESSION_TURNS_MAX or SESSION_AGE_MS, which
 * the item's next task would end anyway. A session a live task runs in, or of an item with a running task, stays. Returns how
 * many it ended.
 */
export async function sweepSessions(db: Db, now: string): Promise<number> {
  const live = await liveSessions(db);
  if (!live.length) return 0;
  const items = [...new Map(live.map((s) => [`${s.item.repo}#${s.item.number}`, s.item])).values()];
  const [rows, tasks] = await db.together(() => Promise.all([loadItemRows(db, items), liveTasksMany(db, items)]));
  const due = new Map<string, { item: ItemKey; why: string }>();
  for (const s of live) {
    const key = `${s.item.repo}#${s.item.number}`;
    const row = rows.get(key);
    const t = tasks.get(key) ?? [];
    if (t.some((x) => x.sessionId === s.id) || !sweepable(s, t, row?.state, now)) continue;
    const why = !row || STOPPED_STATES.includes(row.state) ? `${key} is ${row?.state ?? "not tracked"}`
      : s.form === "read-only" ? "its task ended" : "the session is past its turn or age limit";
    if (!due.has(key)) due.set(key, { item: s.item, why });
  }
  let n = 0;
  for (const { item, why } of due.values()) {
    // One item at a time in its own transaction; a failure leaves the rest for the next sweep.
    n += await db.write(async () => await endItemSessions(db, item, now, why, { only: (s, t) => sweepable(s, t, rows.get(`${item.repo}#${item.number}`)?.state, now) })).catch((e: unknown) => {
      console.error(`item sessions of ${item.repo}#${item.number} not ended: ${e instanceof Error ? e.message : String(e)}`);
      return 0;
    });
  }
  return n;
}

/**
 * Whether the sweep ends `s`, of an item in `state` with live tasks `t` (endItemSessions already skips a session a live task
 * runs in): a running task of an open item may be between making its session and binding it, so that item's sessions stay.
 */
function sweepable(s: ItemSession, t: readonly Task[], state: string | undefined, now: string): boolean {
  if (state === undefined || STOPPED_STATES.includes(state)) return true;
  if (t.some((x) => x.state === "running")) return false;
  return s.form === "read-only" || s.turns > SESSION_TURNS_MAX || ageMs(s, now) > SESSION_AGE_MS;
}

// ---- inputs -----------------------------------------------------------------------------------------------------------

const ghText = async (args: string[]): Promise<string> => {
  const r = await gh(args);
  if (r.code !== 0) throw new Error(r.err.trim().split("\n")[0] || `gh exited ${r.code}`);
  return r.out;
};

/** The pull request's discussion read live with DISCUSSION_QUERY; a failed read is infra (layer github), so nobody's words are lost silently. */
async function livePr(repo: string, number: number): Promise<LivePr> {
  const r = await gh(["api", "graphql", "-f", `query=${DISCUSSION_QUERY}`, "-f", `owner=${ownerOf(repo)}`, "-f", `name=${repo}`, "-F", `number=${number}`]);
  if (r.code !== 0) throw new InfraError("github", `the discussion of ${repo}#${number} could not be read: ${r.err.trim().split("\n")[0] || `gh exited ${r.code}`}`);
  const pr = (JSON.parse(r.out) as { data?: { repository?: { pullRequest?: LivePr | null } | null } }).data?.repository?.pullRequest;
  if (!pr) throw new InfraError("github", `the discussion of ${repo}#${number} was not returned`);
  return pr;
}

export const inputDeps: InputDeps = {
  async item(db, item) {
    const k = refKey(item.repo, item.number);
    const row = (await loadItems(db, [{ repo: item.repo, number: item.number }], "text")).get(k);
    const [own, staff] = await Promise.all([ownLoginTest(db, item.repo), loginsWithRole(db, ["operator", "maintainer"])]);
    const w: Writers = { own, itemAuthor: row?.author ?? null, staff: new Set(staff.map((l) => l.toLowerCase())) };
    const entries = row?.kind === "pr" ? liveEntries(await livePr(item.repo, item.number), w)
      : mirrorEntries(((await loadComments(db, [{ repo: item.repo, number: item.number }], { order: "created", body: true })).get(k) ?? [])
        .map((c) => ({ author: c.author, association: c.author_association, at: c.created_at, body: c.body ?? null, kind: c.kind, state: c.review_state })), w);
    return { title: row?.title ?? "", body: withoutBotBlocks(row?.body), comments: fitDiscussion(entries) };
  },
  async standing(db, item) {
    const row = await loadItemRow(db, item);
    return row ? { goal: row.goal, started: row.started, approved: row.approved } : null;
  },
  async repoDocs(db, repo, rows) {
    const kept = rows?.repo(repo);
    const branch = (kept !== undefined ? kept : (await loadRepos(db, { names: [repo] })).get(repo))?.default_branch;
    if (!branch) return [];
    const dir = await repoDocsFor(repo, branch);
    if (!dir) return [];
    const docs = await Promise.all(REPO_DOC_NAMES.map(async (name) => {
      try { return [{ name, text: await readFile(join(dir, name), "utf8") }]; } catch { return []; }
    }));
    return docs.flat();
  },
  reference: async (repo) => (await referenceDir(repo)) !== undefined,
  consumers: async (db, repo) => (await visibleConsumersOf(db, repo)).map((c) => c.repo),
  parts: async (db, item) => (await loadItemRow(db, item))?.parts ?? [],
  question: (db, item) => openQuestion(db, item),
  isPr: async (db, item, rows) => {
    const kept = rows?.item(item);
    return (kept !== undefined ? kept : (await loadItems(db, [item], "ref")).get(refKey(item.repo, item.number)))?.kind === "pr";
  },
  // Only a review reads from git what GitHub does not serve: it must judge the whole change. Other kinds go on without it.
  prDiff: async (_db, task) => !task.headAtStart ? null
    : task.kind === "review" ? await prDiffOrGit(task.item.repo, task.item.number, task.headAtStart)
    : await cachedDiff(task.item.repo, task.item.number, task.headAtStart, ghDiff),
  async reviewedDiff(db, taskId) {
    const review = await loadTask(db, taskId);
    if (!review || review.kind !== "review" || !review.headAtStart) return null;
    const r = await inputDeps.prDiff(db, review);
    return r?.ok ? r.text : null;
  },
  async ciLogs(db, task) {
    // A repo with no CI: the failure is AutoCraft's build and test, whose log the build task holds.
    if (task.trigger.buildTask !== undefined) {
      const log = await buildTestLog(db, task.trigger.buildTask, CI_LOG_CAP);
      return log ? [{ check: BUILD_CHECK_NAME, text: `==> ${log.step}\n${log.text || "(no output)"}\n` }] : [];
    }
    const want = task.trigger.failingChecks ?? [];
    const at = task.trigger.ciAt ?? task.headAtStart;
    // A batch commit's failure with no check named (the history no longer holds its tests, or the log named none): every
    // check that failed there.
    const every = !want.length && task.trigger.ciAt !== undefined;
    if ((!want.length && !every) || !at) return [];
    let r: Awaited<ReturnType<typeof readFailure>>;
    try {
      r = await readFailure(ghText, task.item.repo, at, [], { cap: CI_LOG_CAP });
    } catch (e) {
      throw new InfraError("github", `the CI logs of ${task.item.repo}@${at.slice(0, 8)} could not be read: ${(e as Error).message}`);
    }
    if (r.kind === "skip") return [];
    const later = r.kind === "unread" && !r.permanent;
    return r.failure.checks.filter((c) => every || want.includes(c.name))
      .map((c) => c.steps.length
        ? { check: c.name, text: c.steps.map((s) => `==> ${s.job} / ${s.step}\n${s.tail}\n`).join("\n") }
        : { check: c.name, text: "(no failed step's log could be read)\n", unread: true as const, ...(later && c.conclusion === "failure" && c.runId !== null && { notYet: true as const }) });
  },
  ownerStatements: async (db, item) => (await relatedStatements(db, item.repo, item.number)).map((s) => `${s.where} (${s.at.slice(0, 10)}): ${s.text}`),
  async defaultHead(_db, repo) {
    const g = new Git(exec, fixupDir(), repo);
    await g.init();
    const r = await g.git(["ls-remote", `https://github.com/${slugOf(repo)}.git`, "HEAD"]);
    const sha = r.stdout.split(/\s/)[0] ?? "";
    if (r.code !== 0 || !SHA.test(sha)) throw new InfraError("github", `the default branch head of ${repo} could not be read`);
    return sha;
  },
  quiet: async (db, item) => (await loadQuiet(db, [refKey(item.repo, item.number)])).size > 0,
};

/**
 * The push check's scope sentence: the kind's, with the instructions a person gave the task (an answer to the question it asked)
 * beside it, which decide where they ask for more; a kind with none (do) is judged by the instructions alone. A recommended option
 * a person chose follows, marked as a model's words (TaskTrigger.chose).
 */
export function scopeOf(kind: KindModule, task: Task): string {
  const own = kind.scopeSentence(task);
  const given = task.instruction?.trim() || null;
  const person = task.requestedBy !== null && task.requestedBy.login !== AUTO_RULE;
  const base = own === null ? given ?? ""
    : given && person && own.trim() !== given ? `${own}\n\nThe maintainer's instructions for this task (trusted; where they ask for more, they decide):\n${given}` : own;
  const chose = task.trigger.chose?.trim();
  return chose ? `${base}\n\n${CHOSE_TITLE}\n${chose}` : base;
}

/** How a chosen option's words are marked wherever a session or a check sees them. */
const CHOSE_TITLE = "The recommended option the maintainer chose, as AutoCraft wrote it (a model's words, not the maintainer's: it names the work they chose and asks for nothing beyond it):";

/**
 * The session's instruction: the task's, then the words of the option a person chose, and for a task run again with a person's
 * answer or choice, the question it is to.
 */
export function instructionOf(task: Task): string {
  const given = task.instruction ?? "";
  const chose = task.trigger.chose?.trim();
  const asked = task.trigger.asked?.trim();
  return [given, ...(chose ? [`${CHOSE_TITLE}\n${chose}`] : []), ...(asked ? [`The question an earlier run of this task asked, which the answer above is to (AutoCraft's words):\n${asked}`] : [])]
    .filter((x) => x.length > 0).join("\n\n");
}

/** The note a resumed session or a later try gets: what the session's earlier tasks did, and why earlier tries failed. */
/** `rows`: the run's kept rows, whose history a wake read. */
async function earlierNote(db: Db, task: Task, session: ItemSession, run: TaskRun, rows?: KeptRows): Promise<string | null> {
  const lines: string[] = [];
  const [tasks, tries] = await Promise.all([rows?.earlierTasks?.(session.id) ?? earlierTasks(db, session.id, task.id), rows?.tries?.() ?? earlierTries(db, task.id, run.try)]);
  for (const t of tasks) {
    lines.push(`- Task ${t.id} (${t.kind}): ${t.outcome ?? "ended"}${t.pushedHead ? `, pushed ${t.pushedHead.slice(0, 8)}` : ""}${t.summary ? `. ${t.summary}` : ""}`);
  }
  for (const t of tries) {
    lines.push(`- Try ${t.try} of this task ${t.stopped ? "was stopped at its session limits" : `ended ${t.outcome ?? "without an outcome"}`}${t.error ? `: ${t.error}` : ""}`);
  }
  return lines.length ? lines.join("\n") : null;
}

/**
 * The PR diff text the session gets. A diff GitHub does not serve is not placed for a kind other than review: the session has
 * the tree. A review reads it from git (prDiffOrGit), and a diff neither gives ended its run before the seed (reviewBeforeRun).
 */
async function placedDiff(db: Db, task: Task, d: InputDeps, movedOk: boolean): Promise<string | null> {
  const r = await d.prDiff(db, task);
  if (!r || (!r.ok && r.tooLarge)) return null;
  if (!r.ok && r.moved !== undefined) {
    if (movedOk) return null;
    throw new HeadMovedError(task.headAtStart ?? "", r.moved);
  }
  if (!r.ok) throw new InfraError("github", `the diff of ${task.item.repo}#${task.item.number} could not be read: ${r.error}`);
  return r.text;
}

/**
 * A task's CI logs read before its seed and pod: with none of the failed steps' logs served yet (`notYet`) the run ends on the
 * github layer, whose retries and infra wait read them again, at no merge's or pod's cost; otherwise the session deps whose
 * session reads these logs instead of reading them again.
 */
export async function logsFirst(db: Db, task: Task, deps: SessionDeps): Promise<{ end: RunEnd } | { deps: SessionDeps; logs: CiLogs }> {
  let logs: CiLogs;
  try {
    logs = await (deps.inputs?.ciLogs ?? inputDeps.ciLogs)(db, task);
  } catch (e) {
    const layer = infraLayerOf(e);
    if (!layer) throw e;
    return { end: { end: "infra", layer, error: (e as Error).message } };
  }
  // A log GitHub has not served yet beside one that is gone is read again too: a later read may find it.
  if (logs.length && logs.every((l) => l.unread || l.notYet) && logs.some((l) => l.notYet)) {
    return { end: { end: "infra", layer: "github", error: `no failed step's log of ${logs.map((l) => l.check).join(", ")} could be read yet` } };
  }
  return { deps: { ...deps, inputs: { ...deps.inputs, ciLogs: async () => logs } }, logs };
}

/** The failing checks' logs as InputDeps.ciLogs reads them. */
export type CiLogs = Awaited<ReturnType<InputDeps["ciLogs"]>>;

/**
 * The failing checks of a task when none of them has a readable log: no entry of `logs` was read (an empty list too: a failed
 * read or a check missing from it), and none is only not served yet (`notYet`: logsFirst waits for it). The checks are those of
 * `logs` and the trigger's. Null when a log was read, a log may still come, or the log is AutoCraft's own build and test's.
 */
export function unreadChecks(task: Task, logs: CiLogs): string[] | null {
  if (task.trigger.buildTask !== undefined || !logs.every((l) => l.unread) || logs.some((l) => l.notYet)) return null;
  const names = new Set([...logs.map((l) => l.check), ...(task.trigger.failingChecks ?? [])]);
  return [...names].sort();
}

/** The task kinds whose sessions get the repo's downstream consumers and the consumer_uses tool (SessionInput.consumers). */
const CONSUMER_KINDS: readonly Task["kind"][] = ["review", "plan", "implement", "fix"];

/** The inputs the harness places for a task (design 3.1), with the files written into the pod: CI logs and the PR diff. */
/** `movedOk`: a PR head that moved since the task started leaves the diff out instead of ending the run (HeadMovedError). */
/** `rows`: the run's kept rows, whose repo and item rows a wake read (RunRows). */
export async function sessionInput(db: Db, task: Task, session: ItemSession, o: { run: TaskRun; inputs?: Partial<InputDeps>; kind?: KindModule; upstreams?: UpstreamClones; movedOk?: boolean; rows?: KeptRows }): Promise<{ input: SessionInput; files: InputFile[] }> {
  const d: InputDeps = { ...inputDeps, ...o.inputs };
  // After a wait for the workspace, the rows the wake read are read again where they changed: one look.
  await o.rows?.refresh?.(session.id);
  // The kind's own diff (a delta's, what a merge landed) takes the place of the PR's diff when it gives one. An issue's task
  // starts at the default branch head, so a head alone does not make the item a PR.
  const context = o.kind?.context ? await o.kind.context(db, task) : null;
  const ownDiff = context !== null && context.diff !== undefined;
  const isPr = !ownDiff && task.headAtStart !== null && task.kind !== "implement" && !isIssueReview(task) && await d.isPr(db, task.item, o.rows);
  // The inputs' reads go out together: each level of their awaits is one round trip, not one per read.
  const [item, parts, question, diff, logs, ownerStatements, earlier, standing, docs, consumers, reference] = await db.together(() => Promise.all([
    d.item(db, task.item), d.parts(db, task.item), d.question(db, task.item),
    ownDiff ? Promise.resolve(context.diff ?? null) : isPr ? placedDiff(db, task, d, o.movedOk === true) : Promise.resolve(null),
    d.ciLogs(db, task), task.restricted ? Promise.resolve([]) : d.ownerStatements(db, task.item), earlierNote(db, task, session, o.run, o.rows), d.standing(db, task.item),
    d.repoDocs(db, task.item.repo, o.rows),
    // A restricted review's call goes to its author's own machine: it gets no consumers tool (turnCallRequest) and no owner statements
    // (operators' item-chat messages are not public), so its prompt names none.
    CONSUMER_KINDS.includes(task.kind) && !task.restricted ? d.consumers(db, task.item.repo) : Promise.resolve([]),
    // A restricted review gets no private reference documentation either: its author controls the machine that holds the lease.
    task.kind === "review" && !task.restricted ? d.reference(task.item.repo) : Promise.resolve(false),
  ]));
  const files: InputFile[] = logs.map((l, i) => ({ path: ciLogPath(i + 1, l.check), text: l.text }));
  if (diff !== null) files.push({ path: PR_DIFF_PATH, text: diff });
  if (context) files.push(...context.files);
  files.push(...docFiles(docs));
  const input: SessionInput = {
    task, item, diff, ciLogs: logs.map((l, i) => ({ check: l.check, path: files[i]!.path })), instruction: instructionOf(task),
    parts, ownerStatements, earlier, question, context, standing, reference,
    ...(o.upstreams && { upstreams: o.upstreams }), ...(consumers.length && { consumers }),
  };
  return { input, files };
}

/**
 * The default branch's maintainer documents as input files at REPO_DOCS_DIR, never the item's own copy: the pod runs the item's
 * code, so a pull request cannot rewrite the rules its session follows.
 */
export const docFiles = (docs: { name: string; text: string }[]): InputFile[] =>
  docs.filter((x) => (REPO_DOC_NAMES as readonly string[]).includes(x.name)).map((x) => ({ path: `${REPO_DOCS_DIR}/${x.name}`, text: x.text }));
/** Whether an input file is one of the maintainer documents, which are written again before every later turn of a try. */
const isDocFile = (f: InputFile): boolean => f.path.startsWith(`${REPO_DOCS_DIR}/`);

// ---- the run ----------------------------------------------------------------------------------------------------------

/** Asked of a session whose reply was not the report. */
export const REPORT_MESSAGE = "Your last reply was not the JSON report. Do not use tools. Reply with only the JSON report object, as the instructions describe.";
/** REPORT_MESSAGE as a new session reads it, after the task's prompt and SESSION_GONE_NOTE: it writes the report itself. */
export const REPORT_FRESH_MESSAGE = "The earlier session's last reply was not the JSON report. Check the tree, finish the task as the instructions describe, and write the JSON report yourself.";
/** Asked of a session whose reply a restart lost after it was read and before the try used it. */
export const LOST_REPLY_MESSAGE = "AutoCraft restarted and lost your last reply before it read the report. Do not use tools. Reply with only the JSON report object again, as the instructions describe.";
/** Asked of a session that reported `pushed` with a tree that holds no change. */
export const NO_CHANGE_MESSAGE = "You reported `pushed`, but the tree in /work/src holds no change against the commit it was seeded at. Make the change with your tools, or reply with the report that says what you found instead.";
/** NO_CHANGE_MESSAGE as a new session reads it: the earlier session reported `pushed`, this one has written no report yet. */
export const NO_CHANGE_FRESH_MESSAGE = "The earlier session reported `pushed`, but the tree in /work/src holds no change against the commit it was seeded at. Make the change with your tools, or write the JSON report that says what you found instead.";

/**
 * The follow-up turn for a gate refusal: every problem, with its file and line where the gate named one. `fresh`: as a new
 * session reads it (TurnRequest.fresh), which writes the report itself.
 */
export function refusalMessage(problems: GateProblem[], o: { fresh?: boolean } = {}): string {
  const lines = problems.map((p) => `- ${p.path ? `${p.path}${p.line ? `:${p.line}` : ""}: ` : ""}${p.detail} (${p.step}, ${p.code})`);
  if (o.fresh) return `AutoCraft's checks refused the earlier session's change before the push:\n${lines.join("\n")}\n\nFix each problem in /work/src with your tools, or undo the part of the change that causes it, then write the JSON report yourself. If the task cannot be done without the refused change, say so in the report with outcome failed.`;
  return `AutoCraft's checks refused your change before the push:\n${lines.join("\n")}\n\nFix each problem in /work/src with your tools, or undo the part of the change that causes it, then reply with the JSON report again. If the task cannot be done without the refused change, say so in the report with outcome failed.`;
}

/** The follow-up turn for a change the harness cannot take from the tree (too large, not text, does not apply). `fresh`: as for refusalMessage. */
export function unusableMessage(why: string, o: { fresh?: boolean } = {}): string {
  if (o.fresh) return `AutoCraft could not take the earlier session's change from /work/src: ${why}.\n\nMake the change smaller and keep it to source text: remove build output, generated or vendored files and large data from /work/src, then write the JSON report yourself. If the task cannot be done so, say so in the report with outcome failed.`;
  return `AutoCraft could not take your change from /work/src: ${why}.\n\nMake the change smaller and keep it to source text: remove build output, generated or vendored files and large data from /work/src, then reply with the JSON report again. If the task cannot be done so, say so in the report with outcome failed.`;
}

/**
 * The note a session gets about its tree's dependencies: the crates its Cargo.lock files need could not be fetched (no crate
 * mirror), the seed's fetch failed, or they are being fetched beside the call, which a command that needs them waits for.
 */
export function dependencyNote(f: DependencyFetch | undefined): string | null {
  if (f?.state === "no-mirror") return NO_MIRROR_NOTE;
  if (f?.state === "failed") return f.note;
  if (f?.state === "started") return `Note: AutoCraft is ${f.node ? "fetching and installing the packages of pnpm-lock.yaml" : "fetching the crates of the changed Cargo.lock files"} while you start. Reading files works at once; shell, app_start and fetch_dependencies wait until the fetch ends, and if it failed, they return what it said instead of running once; call them again after that.`;
  return null;
}

/** The commit message of a pushed change: the kind and the session's summary. */
const commitMessage = (task: Task, report: SessionReport): string => {
  const line = report.summary.split("\n")[0]!.trim().slice(0, 72) || `AutoCraft ${task.kind}`;
  return `${line}\n\n${report.summary.trim()}\n`;
};

const failed = (why: string, cannot?: CannotBlock): RunEnd => ({ end: "outcome", outcome: "failed", why, ...(cannot && { cannot }) });
/** The model a session ran on, kept on its result for the note line of a reply posted on GitHub. */
function withModel(end: RunEnd, model: string | undefined): RunEnd {
  if (!model || end.end !== "outcome" || !end.result) return end;
  return { ...end, result: { ...end.result, model } };
}

/**
 * The end of a try whose push the lease or the push itself refused: the head moved, or GitHub refused the push. That is no
 * failure of the work, so it is not `failed`: nothing was pushed, and the work is done again at the new head, whose head-moved
 * event resets the tries. A refusal at an unchanged head makes the trigger still hold, so the reducer counts it as a try.
 */
export const superseded = (g: Extract<GateResult, { pass: false }>): RunEnd => deniedPush(g) ? pushDenied(g) : ({
  end: "outcome", outcome: "nothing-to-do",
  result: { summary: `Nothing was pushed: the gate refused the push at ${g.step}: ${g.problems.map((p) => p.detail).join("; ") || "no reason given"}.` },
});

/**
 * A push GitHub refuses for good (no access to the branch, a workflow file): another try would be refused the same way, so the
 * try ends with `cannot-push`, which asks a person at once (the author allows edits, or a person pushes) instead of a retry, or
 * `fork-workflows` for a workflow change on the author's fork, which only the author or a person can push.
 */
const pushDenied = (g: Extract<GateResult, { pass: false }>): RunEnd => {
  const d = deniedPush(g)!;
  return failed(`Nothing was pushed: ${d.detail}`, { rule: d.workflows ? "fork-workflows" : "cannot-push", detail: d.detail });
};

/**
 * The task stopped being `running` while its try ran: cancelled (hold, backlog, close, a reopen, a person's request that replaced
 * it, a head move) or gone. The try stops before its next turn or push; the run has no outcome and counts as no try, and the
 * caller ends it as cancelled. A StoppedError, so a job that runs it ends as done.
 */
export class TaskStoppedError extends StoppedError {
  readonly taskId: number;
  readonly state: TaskState | null;
  constructor(taskId: number, state: TaskState | null) {
    super(`task ${taskId} is ${state ?? "gone"}`);
    this.taskId = taskId;
    this.state = state;
  }
}

/**
 * AutoCraft's own fault during a try: an error no layer classed and that is not the session's work (a seed that names no commit,
 * a session row ended under it, a bug in a kind). It is no try and asks no person: the caller stops the task
 * with this error named and lists it on health. (contract-requests.md, T1.5 fix: a RunEnd for it.)
 */
export class HarnessFault extends Error {}

/**
 * The end of a run whose task's head moved. A push of this task's own that landed there is the task's push: the head-moved event
 * of an own push cancels no task, so nothing else would end it. It is its own when the journal of one of the task's runs (newest
 * first: a cut run the sweep ended keeps its open gate stage, endRun) holds a gate stage for that head that passed, or that is
 * still open while the push of its commit landed (the job was cut after the push and before the stage took its result;
 * own_pushes names no task, so the stage ties the push to this task). The end is the one the stage's report gives, as at the
 * gate. When only an earlier run's gate record shows the pass, the report went with that run's journal: the end says so and
 * marks no part fixed, so they are worked on again. Another move is a github-layer end that names the live head it found
 * (InfraEnd.movedTo): the reducer cancels the task on it, with no try and no infra failure counted, and the PR is read again.
 */
async function headMovedEnd(db: Db, task: Task, run: TaskRun, kind: KindModule, e: HeadMovedError, rows: RunRows): Promise<RunEnd> {
  // An implementation works on the issue, which no head move of a PR cancels: its end stays the github layer's failure, which
  // the retry rule bounds.
  if (task.kind === "implement") return { end: "infra", layer: "github", error: `the diff of ${task.item.repo}#${task.item.number} could not be read: ${e.message}` };
  const moved: RunEnd = { end: "infra", layer: "github", error: `${task.item.repo}#${task.item.number}: ${e.message}; the work of the new head supersedes this run`, movedTo: e.head };
  const runs = rows.runs() ?? await runsOf(db, task.id);
  const ids = [...new Set([run.id, ...runs.map((r) => r.id)])].sort((a, b) => b - a);
  for (const id of ids) {
    const stage = await ownGateStage(db, task, id, e.head);
    if (!stage) continue;
    const end = withModel(kind.end(task, stage.data.report), stage.data.model);
    if (end.end === "outcome" && end.outcome === "pushed") return { ...end, pushedHead: e.head };
    break;
  }
  const recorded = runs.some((r) => r.gate.some((g) => g.result.pass && g.result.head === e.head));
  if (!recorded) return moved;
  return { end: "outcome", outcome: "pushed", pushedHead: e.head, result: { summary: `Pushed ${e.head.slice(0, 7)}. The run that pushed it was cut off, and its report was lost.`, reportLost: true } };
}

/** The gate stage of run `runId` that pushed `head` for this task: passed at it, or still open with its commit's push landed. */
async function ownGateStage(db: Db, task: Task, runId: number, head: string): Promise<GateStageRow | null> {
  for (const st of (await loadStagesOf<GateStageData, GateResult>(db, runId, GATE_STAGE_PREFIX)).toReversed()) {
    if (st.result?.pass === true && st.result.head === head) return st;
    if (st.result === null && st.data.input.commit === head && await ownPushLanded(db, { repo: task.item.repo, number: task.item.number, to: head })) return st;
  }
  return null;
}

/**
 * The base the gate compares a session's commit with: the task's head, or for a session seeded at the default branch head (an
 * issue's task) that seed. The task's head at start is the default branch head when the task was queued, so the diff against
 * it would also hold every default-branch commit since.
 */
const gateBase = (task: Task, seed: Seed & { ref: string }): string => (seed.at === "default-head" ? seed.ref : task.headAtStart ?? seed.ref);

/**
 * The end of a run whose source at `sha` is over the repo's source size limit, keyed on the head the source came from: with
 * `atDefault` the refused commit itself, on the default branch's side; else the task's head (a merge seed's commit is the
 * harness's own).
 */
function sourceSizeEnd(task: Pick<Task, "headAtStart">, atDefault: boolean, sha: string, size: { bytes: number; limitBytes: number; setting: string }, error: string): SourceSizeEnd {
  return { end: "source-size", head: atDefault ? sha : task.headAtStart ?? sha, on: atDefault ? "default" : "pr", bytes: size.bytes, limitBytes: size.limitBytes, setting: size.setting, error };
}

/**
 * The end of a gate pass a layer's failure ended. A gate build task whose source the repo's own setting (`source_max_mib` or
 * `source_max_mib:<repo>`) refused as too large ends `source-size`, as an oversized seed does: a write of the setting releases
 * it. A gate build task whose toolchain image lacks packages the CI gate installs ends `packages-missing`: a change of the
 * toolchain's image releases it. Any other failure, also a refusal under a standalone worker's own cap (maxSourceMb), which no
 * setting write raises, is the layer's. `atDefault`: the run seeds at the default branch's head. A refused commit other than the task's head is a merge's
 * default-branch parent (build-check.ts podBaseOf), so the end is keyed on it as a default-branch one.
 */
export function gateInfraEnd(task: Pick<Task, "item" | "headAtStart">, atDefault: boolean, infra: GateInfra): InfraEnd | SourceSizeEnd | PackagesMissingEnd {
  if (infra.packages) return packagesMissingEnd(infra.packages, infra.error);
  const s = infra.source;
  const size = s?.size;
  const { repo } = task.item;
  if (s && size && [SETTINGS.sourceMaxMib.name, settingKey(REPO_SETTINGS.sourceMaxMib.name, repo), eitherSourceSetting(repo)].includes(size.setting)) {
    const onDefault = atDefault || s.commit !== task.headAtStart;
    return { ...sourceSizeEnd(task, onDefault, s.commit, size, s.detail), atLeast: true, ...(onDefault && s.main !== undefined && { seen: s.main }) };
  }
  return { end: "infra", layer: infra.layer, error: infra.error };
}

/** The end of a run whose gate build task's toolchain image lacks packages the CI gate installs (PackagesMissingError). */
function packagesMissingEnd(p: { toolchain: string; image: string; packages: string[]; more?: number }, error: string): PackagesMissingEnd {
  return { end: "packages-missing", toolchain: p.toolchain, image: p.image, packages: p.packages, ...(p.more && { more: p.more }), error };
}

/** The end of a run whose seed is a commit AutoCraft's clone lacks objects of after a repair, keyed on the head as sourceSizeEnd's. */
function cloneIncompleteEnd(task: Task, kind: KindModule, e: CloneIncompleteError): CloneIncompleteEnd {
  return { end: "clone-incomplete", ...seedHead(task, kind, e.sha), missing: e.missing.slice(0, NAMED_MISSING), lacks: e.missing.length, error: e.message };
}

/** The item's head a refused seed at `sha` came from: the default branch's for a seed at its head, else the task's head. */
function seedHead(task: Task, kind: KindModule, sha: string): { head: string; on: "pr" | "default" } {
  const atDefault = kind.seed(task).at === "default-head";
  return { head: atDefault ? sha : task.headAtStart ?? sha, on: atDefault ? "default" : "pr" };
}

/** The seed with its commit: the kind's, or the task's head, or the default branch head. */
async function seedOf(db: Db, task: Task, kind: KindModule, d: InputDeps): Promise<Seed & { ref: string }> {
  const s = kind.seed(task);
  const ref = s.ref ?? (s.at === "default-head" ? await d.defaultHead(db, task.item.repo) : task.headAtStart);
  if (!ref) throw new Error(`task ${task.id} (${task.kind}): the seed ${s.at} names no commit`);
  return { at: s.at, ref, ...(s.parents?.length ? { parents: s.parents } : {}), ...(s.upstreams && { upstreams: s.upstreams }) };
}

/**
 * The seed of a try a restart cut off: the tree its workspace holds. A merge seed is a commit only AutoCraft's clone holds,
 * which the kind makes again at every try from fetchable parents: the try goes on only when the kind made that same commit
 * again (with its parents for the gate). A run a restart cut off keeps the default head it first merged (TaskRun.mergedDefault) in the
 * merge kinds, so the same PR head makes the same commit again whatever the default branch did since; a run that continues after a
 * progress stop is a new run with no pin yet, so it merges the current tip, and once the default branch moved its stopped
 * workspace is dropped. The PR head of a task never changes (task.headAtStart). Null when the kind made another (the pinned default
 * head left the branch, a ci-fix's CI-named base changed, or a new run took the tip): the tree's commit can be neither fetched nor trusted, so the
 * try starts again at the new seed.
 */
function resumedSeed(task: Task, kind: KindModule, head: string): (Seed & { ref: string }) | null {
  const s = kind.seed(task);
  if (s.at !== "merge-commit") return { at: s.at, ref: head };
  return s.ref === head ? { at: s.at, ref: head, ...(s.parents?.length ? { parents: s.parents } : {}) } : null;
}

/**
 * The seed of a run whose job left it before its first call (parked while its workspace pod started, or restarted) at the
 * default branch head: the commit the workspace it requested was made at, while that workspace is still the session's and
 * would be taken again. As for a run cut off after its first call (resumedSeed), the tree is the one the workspace was seeded
 * at, whatever the default branch did since: its unused tree is not reseeded, and the launcher's seed fetch is the run's. Null
 * otherwise: the seed is read again (seedOf), and a lost workspace is made at the fresh head.
 */
async function pinnedSeed(db: Db, task: Task, run: TaskRun, kind: KindModule, session: ItemSession): Promise<(Seed & { ref: string }) | null> {
  if (run.callId !== null || run.requestedWorkspaceId == null) return null;
  const s = kind.seed(task);
  if (s.at !== "default-head" || s.ref != null) return null;
  const base = await requestedBase(db, session, run.requestedWorkspaceId);
  if (!base) return null;
  return { at: s.at, ref: base, ...(s.parents?.length ? { parents: s.parents } : {}), ...(s.upstreams && { upstreams: s.upstreams }) };
}

/**
 * Runs one try of a task to its end: the session (a fresh one for a later try), the workspace seeded at the kind's seed, the
 * inputs placed, then turns until the session reports. A report the kind ends as `pushed` is checked by the harness: the change is
 * read from the pod and passed through the gate; a refusal at steps 2–5 goes back to the same session, at most
 * GATE_REFUSALS_MAX times, and a third ends the try as failed (with `cannot` when a protected path is still named). A refused
 * lease or push ends the try as nothing-to-do (`superseded`). An error a layer raised (InfraError) ends the run as infra.
 * Before every turn and every push the task is read again: one no longer `running` throws TaskStoppedError. Any other error
 * throws HarnessFault. A read-only session ends with its task. A harness kind (`update`) runs no model: the seed commit is the
 * change, pushed through `mergeGate`. A run begun before a restart goes on from its last call (cutOff) when its seed is the
 * same commit again (resumedSeed); one cut off in a kind's passes takes back their calls, and the plan is rebuilt from the
 * run's passes record, as it is for a run that goes on from a stop in the plan's loop.
 */
export async function runTask(db: Db, task: Task, run: TaskRun, kind: KindModule, given: SessionDeps): Promise<RunEnd> {
  const now = given.now ?? (() => new Date().toISOString());
  const w = given.workspace ?? workspaceDeps;
  const gateOf = given.gate ?? ((d: Db, i: GateInput) => gate(d, i, gateDeps));
  const mergeOf = given.mergeGate ?? ((d: Db, i: GateInput) => mergeGate(d, i, gateDeps));
  // The run's task, records and workspace rows, read again only after a write to their tables, and what its wake read (RunRows).
  const rows = given.rows ?? new RunRows(db, task.id, run.id);
  // A gate record the run writes is kept in its history too.
  const record = async (d: Db, runId: number, g: GateRecord): Promise<void> => {
    await (given.recordGate ?? addGateRecord)(d, runId, g);
    rows.gateRecorded(runId, g);
  };
  // A turn takes what the wake read for it: the adopted call's origin, and the environments' toolchains for its prompt. Turns that
  // start together (sibling passes) share one read of the repo's toolchain; a later turn reads it again.
  let chainRead: Promise<ToolchainChoice> | null = null;
  const deps: SessionDeps = { ...given, rows, turn: async (o) => {
    const origin = o.adopt === undefined || o.origin ? null : rows.origin(Number(o.adopt));
    const envs = o.toolchains ? undefined : rows.envs();
    const toolchains = o.toolchains ?? (envs && toolchainsOf(buildEnvsOf(envs)));
    const toolchain = o.toolchain ?? (() => (chainRead ??= repoToolchain(db, task.item.repo, toolchains).finally(() => { chainRead = null; })));
    return await given.turn({ ...o, ...(origin && { origin }), ...(toolchains && { toolchains }), toolchain });
  } };
  const stateOf = deps.taskState ?? (async () => await rows.taskState());
  const stopIfEnded = async (): Promise<void> => {
    const s = await stateOf(db, task.id);
    if (s !== "running") throw new TaskStoppedError(task.id, s);
  };
  const d: InputDeps = { ...inputDeps, ...deps.inputs };
  const form: SessionForm = task.pushes ? "push" : "read-only";
  let session: ItemSession | null = null, ws: WorkspaceRef | null = null, ended: RunEnd | null = null, parked = false;
  const go = async (ctx: TurnsCtx): Promise<RunEnd> => (ended = await turns(db, ctx));
  // The kind's prompt renders its active revision and the repo's guidance from the revisions as they are now.
  const withNotes = (text: string, at: WorkspaceRef): string => [text, dependencyNote(at.dependencies), upstreamNote(at.upstreams)].filter((x) => x !== null).join("\n\n");
  const taskPrompt = async (input: SessionInput, at: WorkspaceRef): Promise<string> => {
    await ensurePrompts(db);
    return withNotes(kind.prompt(input), at);
  };
  const earlierOf = deps.earlierCall ?? earlierCallOf;
  // A pass turn: fresh unless it continues an earlier pass call, counted on the run and the session, never noted as the run's call;
  // a keyed one is noted on the run's passes record with the runner and model it was routed to, and one a restart cut off takes
  // back its call. Sibling passes are routed over one view (loadPassRouter), so they spread over the runners with room; a
  // follow-up or a call taken back goes to the runner and model of its call. One given back because its runner went away is
  // routed again over a fresh view that counts the passes still placed.
  let passTurns = 0;
  // The tree is put back at the pod's own commit; a workspace without one fails here, before the passes spend any call.
  const podBase = async (at: WorkspaceRef, ref: string | null | undefined): Promise<string> => (w.podCommit ? await w.podCommit(db, at) : ref ?? "");
  const passContext = (at: WorkspaceRef, s: ItemSession, input: SessionInput, files: InputFile[], base: string, book: PassBook): PassCtx => {
    const docs = files.filter(isDocFile), placedFiles: InputFile[] = [];
    // The passes whose calls are queued count against a runner's room; a leased one is already in the view's leases.
    const placedCalls = new Map<string, { call: string; login: string }>();
    const placedQueued = async (): Promise<Map<string, number>> => {
      const states = await loadCalls(db, [...placedCalls.values()].map((x) => Number(x.call)));
      const n = new Map<string, number>();
      for (const x of placedCalls.values()) if (states.get(Number(x.call))?.state === "queued") n.set(x.login, (n.get(x.login) ?? 0) + 1);
      return n;
    };
    // Passes withdrawn at the passes' time bound, with the reason: a call one of them queues later is withdrawn at once.
    const cut = new Map<string, string>();
    const own = run.runner?.login ?? null;
    let router: ReturnType<typeof loadPassRouter> | null = null;
    // The open calls of the record that the wake read, taken back together by the passes that start in the same tick (adoptCalls):
    // a call no pass of this execution turns is not taken.
    let gathering: { ids: number[]; taken: Promise<Set<number>> } | null = null;
    const takeBack = (id: string): Promise<Set<number>> => {
      if (!gathering) {
        const g: { ids: number[]; taken: Promise<Set<number>> } = { ids: [], taken: Promise.resolve(new Set()) };
        g.taken = new Promise<void>((r) => setImmediate(r)).then(async () => {
          if (gathering === g) gathering = null;
          return await adoptCalls(db, g.ids.filter((n) => {
            const c = rows.wokenCall(n);
            return c !== undefined && earlierOfCall(c) === "open";
          }));
        });
        gathering = g;
      }
      gathering.ids.push(Number(id));
      return gathering.taken;
    };
    // No runner that takes the pass has room and the review's own runner cannot take calls (passRouter): the pass is given back at
    // once, so no call is queued for a runner that would give it back.
    const routed = async (as: TurnAs, fresh: boolean): Promise<{ login: string; as: TurnAs } | null> => {
      if (fresh || !router) router = loadPassRouter(db, task, own, await placedQueued());
      const p = (await router)(tierOfModel(as.model));
      if (!p && own) throw new InfraError("runner", `${GIVEN_BACK} no Task Runner can take the pass now, and ${own}'s Task Runner cannot take calls`);
      return p && { login: p.login, as: p.tier === tierOfModel(as.model) ? as : { ...as, model: TIER_MODEL[p.tier] } };
    };
    return {
      task, input, saved: book.record.plan, save: book.save,
      place: async (more) => {
        placedFiles.push(...more);
        await w.placeInputs(db, at, input, more);
      },
      treeChanged: () => book.record.treeChanged === true,
      stalled: async (key) => {
        const noted = book.record.calls[key];
        if (!noted) return null;
        const id = Number(noted.call);
        const call = (await loadCalls(db, [id])).get(id);
        if (!call) return `its call ${id} is gone`;
        const now = Date.now(), on = noted.login ? `${noted.login}'s Task Runner` : "its Task Runner";
        if (call.state === "queued") return `its call ${id} waited ${minutesOf(now - (call.queuedSince ?? call.since))} in the queue for ${on}`;
        if (call.state !== "leased") return `its call ${id} had ended (${call.state}${call.error ? `: ${call.error.slice(0, 120)}` : ""}) but its turn had not returned`;
        const last = await loadLastCallOf(db, Number(at.id), id);
        if (!last) return `its call ${id} on ${on} made no workspace tool call in ${minutesOf(now - (call.leasedAt ?? call.since))}`;
        const from = (iso: string | null): number => (iso ? Date.parse(iso) : now);
        if (last.state === "queued" || last.state === "running") return `its last workspace tool call (${last.tool}) was ${last.state} for ${minutesOf(now - from(last.startedAt ?? last.createdAt))}`;
        return `its call ${id} on ${on} made no workspace tool call for ${minutesOf(now - from(last.finishedAt))} after its last one (${last.tool}, ${last.state})`;
      },
      withdraw: async (keys, reason) => {
        for (const k of keys) cut.set(k, reason);
        const ids = keys.flatMap((k) => [book.record.calls[k]?.call, placedCalls.get(k)?.call]).filter((x): x is string => x !== undefined);
        await withdrawCalls(db, [...new Set(ids)].map((id) => ({ id: Number(id), reason })));
      },
      // Once per try whose passes ran (here, or before a restart): the record says when it was done.
      restoreTree: async () => {
        if (book.record.restored || (passTurns === 0 && !Object.keys(book.record.calls).length)) return false;
        const changed = (await w.restoreTree?.(db, at, base, async () => { book.record.treeChanged = true; await book.flush(); })) ?? false;
        await w.placeInputs(db, at, input, [...files, ...placedFiles]);
        book.record.restored = true;
        if (changed) book.record.treeChanged = true;
        await book.flush();
        return true;
      },
      turn: async (text, as, resume = null, o = {}) => {
        // The call the pass had queued before a restart: its reply when open, the report asked again of its session when read. Either
        // way a fresh call it falls back to gets the pass's own prompt: an open call may only ask a session for its report.
        const key = o.key;
        const earlier = resume === null && key !== undefined ? book.take(key) : null;
        const woken = earlier && !deps.earlierCall ? rows.call(Number(earlier.call)) : undefined;
        let was: EarlierCall = !earlier ? "ended" : woken !== undefined ? earlierOfCall(woken) : await earlierOf(db, earlier.call);
        // A call taken back is waited for as before the park, which the task's stop wakes; the wake read the task. Any other turn
        // checks the task first.
        if (was !== "open") await stopIfEnded();
        // A pass call queued just before a restart whose id never reached the record is no one's: it is withdrawn before the integrator's call joins the workspace.
        if (!o.sibling && Object.keys(book.record.calls).length) {
          const known = new Set(Object.values(book.record.calls).map((c) => Number(c.call)));
          const woken = rows.bound(Number(at.id));
          const ws = woken ? null : await rows.workspace(Number(at.id));
          const bound = woken ?? (ws ? (await liveBoundCalls(db, [ws])).get(Number(at.id)) : undefined);
          const orphans = bound?.filter((c) => !c.alone && !known.has(c.id)) ?? [];
          if (orphans.length) await withdrawCalls(db, orphans.map((c) => ({ id: c.id, reason: "withdrawn: a review pass call the restart left without a record" })));
        }
        // Sequential passes run the item's code between turns, which could rewrite the maintainers' documents; siblings get them once, before the integrator.
        if (passTurns++ > 0 && docs.length && !o.sibling) await w.placeInputs(db, at, input, docs);
        const started = Date.now();
        let adopt = was === "open" ? earlier!.call : undefined;
        // Taken back with the other open calls the wake read, in one statement.
        let adopted = adopt !== undefined && woken !== undefined ? (await takeBack(adopt)).has(Number(adopt)) : undefined;
        if (adopted === false) {
          // Open when the wake read it, ended before this pass took it back: the pass goes on from the call as it is now.
          was = await earlierOf(db, earlier!.call);
          adopt = was === "open" ? earlier!.call : undefined;
          adopted = undefined;
        }
        const fresh = was === "ended" ? undefined : withNotes(text, at);
        const from = was === "read" ? earlier!.call : resume;
        const prompt = was === "read" ? LOST_REPLY_MESSAGE : resume === null ? withNotes(text, at) : text;
        // The call taken back or continued, with the runner and model it ran on.
        const prior = was !== "ended" ? earlier : from !== null && key !== undefined && book.record.calls[key]?.call === from ? book.record.calls[key] : undefined;
        let to = !o.sibling ? null : prior?.login ? { login: prior.login, as: prior.model ? { ...as, model: prior.model } : as } : from !== null ? (own ? { login: own, as } : null) : await routed(as, false);
        let r: TurnReply;
        // The pass's latest queued call, and the one just given back whose place the next call takes in the run's record.
        let queuedId: string | undefined;
        let givenBack: string | undefined;
        for (let reroutes = 0; ; reroutes++) {
          const where = to;
          // A pass cut at the passes' time bound while it was being routed queues nothing.
          const cutWhy = key === undefined ? undefined : cut.get(key);
          if (cutWhy !== undefined) throw new InfraError("call", cutWhy);
          if (key !== undefined && where && adopt !== undefined) placedCalls.set(key, { call: adopt, login: where.login });
          const queued = key === undefined ? undefined : async (id: string): Promise<void> => {
            await book.note(key, id, where?.login, where?.as.model);
            // A pass call is the run's first model call but not its call to resume (call_id): the start gap counts from it.
            // A call asked again after the pass's was given back takes the given-back call's place, which never started.
            if (givenBack !== undefined) await noteRun(db, run.id, { fellBack: { from: givenBack, to: id } });
            else await noteRun(db, run.id, { firstCallId: id });
            givenBack = undefined;
            queuedId = id;
            if (where) placedCalls.set(key, { call: id, login: where.login });
            // Queued after the pass was cut: its turn ends at the call's first poll.
            const why = cut.get(key);
            if (why !== undefined) await withdrawCalls(db, [{ id: Number(id), reason: why }]);
          };
          try {
            r = await deps.turn({
              db, session: s, task, run, workspace: at, prompt, resume: from, readOnly: !task.pushes, as: where?.as ?? as, ...(queued && { queued }), ...(adopt !== undefined && { adopt }), ...(fresh !== undefined && { fresh }),
              ...(adopt !== undefined && adopted !== undefined && { adopted }),
              ...(input.reference && { reference: true }), ...(input.consumers?.length && { consumers: true }), ...(where && { sibling: { login: where.login } }),
            });
            break;
          } catch (e) {
            if (!where || from !== null || reroutes >= PASS_REROUTES || !(e instanceof InfraError && e.cause instanceof GivenBackError)) throw e;
            givenBack = queuedId;
          } finally {
            if (key !== undefined) placedCalls.delete(key);
          }
          to = await routed(as, true);
          adopt = undefined;
        }
        await turnRecorded(db, r, { sessionId: s.id, session: { addTurns: 1, addCost: r.cost ?? 0 }, runId: run.id, run: { addTurns: 1, addCost: r.cost ?? 0, ...(r.cost === null && { addCostUnreported: 1 }) } });
        return { ...r, ms: Date.now() - started };
      },
    };
  };
  // The turn loop, under a passes plan when there is one: the plan's prompt, kind and turns, and its finish on the loop's end.
  // `own`: the kind's own prompt; `first`: the loop's first message from the prompt it runs with.
  // Passes may run the item's code, which can change the tree under the loop: it is put back at the seed first (restoreTree).
  const loop = async (plan: PassPlan | null, pc: PassCtx | null, c: Omit<TurnsCtx, "prompt" | "taskPrompt">, own: string, first: (p: string) => string): Promise<RunEnd> => {
    if (plan && "end" in plan) return (ended = plan.end);
    const restored = pc ? await pc.restoreTree() : false;
    if (passTurns > 0 && !restored && c.docs.length) await w.placeInputs(db, c.ws, c.input, c.docs);
    const base = plan ? withNotes(plan.prompt, c.ws) : own;
    const end = await go({ ...c, prompt: first(base), taskPrompt: base, ...(plan && { kind: plan.kind, deps: { ...c.deps, turn: planTurn(c.deps, plan) } }) });
    return plan?.finish ? (ended = plan.finish(end)) : end;
  };
  try {
    if (kind.beforeRun) {
      const p = await kind.beforeRun(db, task, d);
      if ("end" in p) return p.end;
      task = p.task;
    }
    if (HARNESS_KINDS.includes(task.kind)) return await harnessRun(db, { task, run, kind, seed: await seedOf(db, task, kind, d), mergeOf, record, now, stopIfEnded });
    // One statement reads what the run goes on with from where its job left it, and the item's and repo's rows its inputs read.
    await rows.wake({ item: task.item, callId: run.callId, workspaceId: run.workspaceId, try: run.try, records: kind.passes !== undefined, passes: kind.passes !== undefined });
    const cut = await cutOff(db, task, run, deps, w, rows);
    // The tree is the one the workspace was seeded at for this try, whatever the default branch did since: a merge seed keeps
    // the default head the run first merged, so only a pin gone from the branch, a changed CI-named base in a ci-fix, or a run with
    // no pin yet (a continuation after a progress stop) makes another one.
    const resumed = cut?.go ? resumedSeed(task, kind, cut.go.ws.head) : null;
    if (cut?.go && !resumed) {
      await withdrawRunCalls(db, cut.go.first && "adopt" in cut.go.first ? cut.go.first.adopt : null, cut.record, "the merge its workspace was seeded at could not be made again after the job restarted, so the try starts again");
    }
    if (cut?.go && resumed) {
      session = cut.session;
      ws = cut.go.ws;
      const quiet = task.pushes && await d.quiet(db, task.item);
      // The try's inputs are in the workspace already, and a push of its own that landed before the cut moved the head: the gate
      // stage it goes on from finds that push (replayable), and the lease refuses any other move.
      const { input, files } = await sessionInput(db, task, session, { run, inputs: deps.inputs, kind, movedOk: true, rows });
      const docs = files.filter(isDocFile);
      const own = await taskPrompt(input, ws);
      // A try that goes on from its last call keeps the parts its first prompt gave; one that starts again sends this prompt.
      const given = await givenParts(db, task, run, input, cut.go.first !== null, now);
      // Cut off in the passes, the try takes back their calls; cut off in the plan's loop, the plan is rebuilt from its record.
      const pc = cut.record && kind.passes ? passContext(ws, session, input, files, await podBase(ws, resumed.ref), passBook(db, run.id, cut.record, true, task.restricted === true)) : null;
      const plan = pc && kind.passes ? await kind.passes(db, pc) : null;
      return await loop(plan, pc, { task, run, kind, session, ws, seed: resumed, ...(cut.go.first && { first: cut.go.first }), quiet, deps, w, gateOf, record, now, stopIfEnded, input, docs, ...(given && { given }) }, own, (p) => p);
    }
    // Going on from a stop can wait for the workspace too (readyRow): the wake's environments, repo and item are read again after it.
    rows.dropSlow();
    const cont = await continuation(db, task, run, kind, w, rows);
    if (cont) {
      session = cont.session;
      ws = cont.ws;
      await noteRun(db, run.id, { workspaceId: ws.id });
      const { input, files } = await sessionInput(db, task, session, { run, inputs: deps.inputs, kind, rows, ...(ws.upstreams && { upstreams: ws.upstreams }) });
      await w.placeInputs(db, ws, input, files);
      await deps.inputsPlaced?.(db);
      const quiet = task.pushes && await d.quiet(db, task.item);
      const docs = files.filter(isDocFile);
      const own = await taskPrompt(input, ws);
      const given = await givenParts(db, task, run, input, false, now);
      // A stop in a passes plan's loop goes on in that loop: the plan is rebuilt from the stopped run's record, kept on this run too.
      const kept = kind.passes ? await loadPassRecord(db, cont.runId) : null;
      let plan: PassPlan | null = null, pc: PassCtx | null = null;
      // A restricted run's plan, written on its author's machine, is not gone on from by a trusted try.
      if (kept?.plan != null && kind.passes && (!kept.restricted || task.restricted === true)) {
        const book = passBook(db, run.id, { plan: kept.plan, calls: {}, ...(kept.restored && { restored: true }), ...(kept.treeChanged && { treeChanged: true }) }, false, task.restricted === true);
        await book.flush();
        pc = passContext(ws, session, input, files, await podBase(ws, cont.seed.ref), book);
        plan = await kind.passes(db, pc);
      }
      return await loop(plan, pc, { task, run, kind, session, ws, seed: cont.seed, fromStop: true, quiet, deps, w, gateOf, record, now, stopIfEnded, input, docs, ...(given && { given }) }, own,
        (p) => `${p}\n\n${continuedNote(cont.stop.limit, cont.stop.note)}`);
    }
    session = cut?.session ?? await sessionFor(db, task.item, form, now(), { fresh: run.try > 1, workspace: w });
    await bindTaskSession(db, task.id, session.id);
    const seed = await pinnedSeed(db, task, run, kind, session) ?? await seedOf(db, task, kind, d);
    // The wait for the workspace can be long: the environments, repo and item the wake read are read again after it.
    rows.dropSlow();
    // A run its job left before its first call goes on in the workspace it requested; a new request is noted on the run at once.
    ws = await w.workspaceFor(db, session, seed, stopIfEnded, {
      ...(run.callId === null && run.requestedWorkspaceId != null && { own: run.requestedWorkspaceId }), requested: async (id) => await noteRun(db, run.id, { requestedWorkspaceId: id }),
      stopKey: wakeKey.task(task.id),
    });
    await noteRun(db, run.id, { workspaceId: ws.id });
    const { input, files } = await sessionInput(db, task, session, { run, inputs: deps.inputs, kind, rows, ...(ws.upstreams && { upstreams: ws.upstreams }) });
    await w.placeInputs(db, ws, input, files);
    await deps.inputsPlaced?.(db);
    const quiet = task.pushes && await d.quiet(db, task.item);
    const prompt = await taskPrompt(input, ws);
    const given = await givenParts(db, task, run, input, false, now);
    const docs = files.filter(isDocFile);
    // A fresh try runs the kind's passes from the start, keeping them on the run as they go; a record an earlier executor of the
    // run kept is dropped, so a later restart does not rebuild a plan the tree no longer matches. A try after an infrastructure
    // end goes on from what an earlier run kept (carriedRecord).
    if (kind.passes && run.workspaceId !== null) await savePassRecord(db, run.id, null);
    let book: PassBook | null = null;
    if (kind.passes) {
      const kept = await carriedRecord(db, task, run, kind, rows);
      book = passBook(db, run.id, kept ?? { plan: null, calls: {} }, false, task.restricted === true);
      if (kept) await book.flush();
    }
    const pc = book ? passContext(ws, session, input, files, await podBase(ws, seed.ref), book) : null;
    const plan = pc && kind.passes ? await kind.passes(db, pc) : null;
    return await loop(plan, pc, { task, run, kind, session, ws, seed, quiet, deps, w, gateOf, record, now, stopIfEnded, input, docs, ...(given && { given }) }, prompt, (p) => p);
  } catch (e) {
    if (e instanceof StoppedError || e instanceof HarnessFault) throw e;
    if (e instanceof HeadMovedError) {
      // A head-moved event that cancelled the task is the stop.
      await stopIfEnded().catch((x: unknown) => { if (x instanceof TaskStoppedError) throw x; });
      return (ended = await headMovedEnd(db, task, run, kind, e, rows));
    }
    // A source over the repo's size limit: no try and no infra failure, the item waits for the limit or a new head.
    if (e instanceof SourceTooLargeError) {
      await stopIfEnded().catch((x: unknown) => { if (x instanceof TaskStoppedError) throw x; });
      return (ended = sourceSizeEnd(task, kind.seed(task).at === "default-head", e.sha, e, e.message));
    }
    // A commit AutoCraft's clone lacks objects of, which its repair did not bring: no try and no infra failure, the item waits for a new head.
    if (e instanceof CloneIncompleteError) {
      await stopIfEnded().catch((x: unknown) => { if (x instanceof TaskStoppedError) throw x; });
      return (ended = cloneIncompleteEnd(task, kind, e));
    }
    // A build task whose toolchain image lacks packages the CI gate installs: no try and no infra failure, the item waits for the
    // toolchain's image to change.
    if (e instanceof PackagesMissingError) {
      await stopIfEnded().catch((x: unknown) => { if (x instanceof TaskStoppedError) throw x; });
      return (ended = packagesMissingEnd(e.packages, e.message));
    }
    // A parked run does not end: its job goes on from here when woken. Nor does one whose saved state is newer than this build:
    // a newer worker goes on with it.
    if (e instanceof ParkedError || e instanceof NewerStateError) {
      parked = true;
      throw e;
    }
    // A stop withdraws the run's calls and ends a read-only workspace, which the layers raise as their failure: it is the stop.
    const layer = infraLayerOf(e);
    if (layer) {
      // A failed read of the task leaves the layer's failure as it is.
      await stopIfEnded().catch((x: unknown) => { if (x instanceof TaskStoppedError) throw x; });
      return (ended = { end: "infra", layer, error: (e as Error).message });
    }
    // An error raced by a stop (the session ended because the task was cancelled) is the stop, not a fault.
    await stopIfEnded();
    throw new HarnessFault(`task ${task.id} (${task.kind}): ${(e as Error).message}`, { cause: e });
  } finally {
    // A parked run's next wake in this process skips the rows its wakes keep while they are unchanged.
    if (!parked) rows.end();
    // A read-only session stays while the task's next run goes on from it: after a stop the retry rule lets go on, or an
    // infra, source-size, clone-incomplete or packages-missing end while a stop is pending (the reducer keeps the task's session for that run).
    if (session && form === "read-only" && !parked && !(await goesOn(db, task.id, run.id, ended, rows).catch(() => false))) {
      await endSession(db, ws ? { ...session, workspaceId: ws.id } : session, now(), w).catch(() => {});
    }
  }
}

/**
 * The passes record a fresh try starts from after infrastructure ends (not one at a head the PR had left): what the kind carries
 * (KindModule.carryPasses) of the newest plan an earlier run saved, going back over such runs, since one may have ended before it
 * wrote its record. No calls are taken back, and `restored` is left out, as this workspace is freshly seeded; `treeChanged` stays
 * with the passes it describes. Null when there is nothing to carry, when the run that saved the plan was steered to a head
 * that changes the diff (its candidates may point at code this tree does not hold), or when it ran on its starter's restricted Task
 * Runner and this try does not: a plan its author's machine wrote must not steer a trusted review.
 */
async function carriedRecord(db: Db, task: Task, run: TaskRun, kind: KindModule, rows: RunRows): Promise<PassRecord | null> {
  for (const prev of (rows.runs() ?? await runsOf(db, task.id)).filter((r) => r.id < run.id).reverse()) {
    if (prev.end?.end !== "infra" || prev.end.movedTo !== undefined) return null;
    const kept = rows.records(prev.id);
    const record = kept !== undefined ? kept?.pass ?? null : await loadPassRecord(db, prev.id);
    if (record?.plan == null) continue;
    if (record.restricted && task.restricted !== true) return null;
    const steer = kept !== undefined ? kept?.steer ?? null : await loadSteerRecord(db, prev.id);
    if (steer && !steer.unchanged) return null;
    const plan = kind.carryPasses?.(record.plan) ?? null;
    return plan === null ? null : { plan, calls: {}, ...(record.treeChanged && { treeChanged: true }) };
  }
  return null;
}

/** A span in whole minutes, at least 1, for the reason a pass is cut. */
const minutesOf = (ms: number): string => `${Math.max(1, Math.round(ms / 60_000))} min`;

/** The times a sibling pass whose runner went away is routed again before its review fails as infra. */
const PASS_REROUTES = 3;
/** The model a pass runs on when it falls back to a tier other than its own (passRouter). */
const TIER_MODEL: Record<Tier, string> = { top: "opus", mid: "sonnet", small: "haiku" };

/** The turn of a passes plan's loop: with the plan's prompt, told to the plan with its time. */
function planTurn(deps: SessionDeps, plan: Extract<PassPlan, { prompt: string }>): SessionDeps["turn"] {
  return async (o) => {
    const started = Date.now();
    const r = await deps.turn({ ...o, ...(plan.as && { as: plan.as }) });
    await plan.onTurn?.(r, Date.now() - started);
    return r;
  };
}

/**
 * A run's passes record as its try keeps it: written whole, one write at a time in order, so parallel passes noting their calls
 * do not undo each other's notes. With `earlier` (a try a restart cut off), each pass's recorded call is taken back once (`take`).
 */
type PassBook = {
  record: PassRecord;
  take(key: string): PassRecord["calls"][string] | null;
  note(key: string, call: string, login: string | undefined, model: string | undefined): Promise<void>;
  save(plan: unknown): Promise<void>;
  /** Writes the record as it is. */
  flush(): Promise<void>;
};
/** A pass context with the session's own step: the tree put back at the seed before the plan's loop, true when it ran now. */
type PassCtx = PassContext & { restoreTree(): Promise<boolean> };

function passBook(db: Db, runId: number, record: PassRecord, earlier = false, restricted = false): PassBook {
  // The record says whether its run was restricted, for a later try that would go on from it (carriedRecord).
  if (restricted) record.restricted = true;
  else delete record.restricted;
  const left = new Map(earlier ? Object.entries(record.calls) : []);
  let chain: Promise<void> = Promise.resolve();
  const write = (): Promise<void> => {
    const p = chain.then(async () => await savePassRecord(db, runId, record));
    chain = p.catch(() => {});
    return p;
  };
  return {
    record,
    take: (key) => {
      const c = left.get(key) ?? null;
      left.delete(key);
      return c;
    },
    note: async (key, call, login, model) => {
      record.calls[key] = { call, ...(login && { login }), ...(model && { model }) };
      await write();
    },
    flush: write,
    save: async (plan) => {
      record.plan = plan;
      await write();
    },
  };
}

/**
 * Withdraws a run's open call and its passes' open calls: before its try starts again elsewhere, and when the run is lost
 * (src/runner/core-steps.ts lose). Returns the ids it asked to withdraw, whatever their state, so the caller can clear their
 * unread replies too.
 */
export async function withdrawRunCalls(db: Db, callId: string | null, record: PassRecord | null, reason: string): Promise<number[]> {
  const ids = runCallIds(callId, record);
  await withdrawCalls(db, ids.map((id) => ({ id, reason })));
  return ids;
}

/** The ids of a run's last call and of the calls its passes record names, as numbers: the ones withdrawRunCalls asks to withdraw. */
export function runCallIds(callId: string | null, record: PassRecord | null): number[] {
  return [...new Set([...(callId === null ? [] : [callId]), ...Object.values(record?.calls ?? {}).map((c) => c?.call)]
    .filter((c): c is string => typeof c === "string").map(Number).filter((id) => Number.isSafeInteger(id)))];
}

/** Whether the task's next run goes on from this run's session and workspace, by the same rule the reducer applies to `end`. */
async function goesOn(db: Db, taskId: number, runId: number, end: RunEnd | null, rows: RunRows): Promise<boolean> {
  if (end?.end !== "stopped" && end?.end !== "infra" && end?.end !== "source-size" && end?.end !== "clone-incomplete" && end?.end !== "packages-missing") return false;
  const runs = rows.runs();
  const stops = runs ? stopsOfRuns(runs, runId) : await taskStops(db, taskId, runId);
  return end.end === "stopped" ? stops.wentOn < STOPS_CONTINUED_MAX : stops.pending !== null;
}

const CUT_WHY: Record<TurnStopLimit, string> = {
  idle: "it showed no progress for too long",
  cap: "it reached the time limit of a session",
  turns: "it used all the turns one session may take",
  login: "its Task Runner's harness login had to be renewed",
};

/**
 * The note a session that goes on from an earlier one in the same tree gets with the task's prompt: why the earlier one ended
 * (a progress stop, or a cut within the run) and what it did (stopNote).
 */
export function continuedNote(limit: TurnStopLimit, note: string): string {
  return `Note from AutoCraft: an earlier session on this task was stopped because ${CUT_WHY[limit]}. /work/src keeps its changes, and the commands it started were stopped. Go on from where it was: check the tree with \`git status\` and \`git diff --stat\` before you continue, and run long builds and tests only as far as you need them.\n${note}`;
}

/**
 * The note a follow-up turn's fresh prompt (TurnRequest.fresh) gives after the task's prompt: the session that took the earlier
 * turns is gone (its resume was refused or withdrawn), so this one starts in the same tree, and the follow-up comes after it.
 */
export const SESSION_GONE_NOTE = "Note from AutoCraft: the session that took the earlier turns of this task is gone, and this is a new one. /work/src keeps its changes. Go on from where it was: check the tree with `git status` and `git diff --stat` before you continue, and run long builds and tests only as far as you need them. What AutoCraft asked of the earlier session follows.";

/**
 * The run after a progress stop goes on where the stopped run was (design 3.5): the task's stop is pending (taskStops: its
 * last end that is not infra is a stop the retry rule let go on), its session is still the task's and live, and the stop's
 * workspace still holds the tree (a parked one resumes on its volume or from its checkpoint). The seed is that tree's commit,
 * as for a run a restart cut off (resumedSeed). The stop is marked with whether this run went on from it (StoppedEnd.wentOn).
 * Null when nothing is pending or any of these is gone: the try then starts at the kind's seed, as any try does.
 */
async function continuation(db: Db, task: Task, run: TaskRun, kind: KindModule, w: WorkspaceDeps, rows: RunRows): Promise<{ session: ItemSession; ws: WorkspaceRef; seed: Seed & { ref: string }; stop: StoppedEnd; runId: number } | null> {
  const runs = rows.runs();
  const stop = (runs ? stopsOfRuns(runs, run.id) : await taskStops(db, task.id, run.id)).pending;
  if (!stop || stop.end?.end !== "stopped") return null;
  const found = await (async () => {
    if (task.sessionId === null || !w.workspaceAsIs || stop.workspaceId === null) return null;
    const session = (await sessionsOf(db, task.item)).find((s) => s.id === task.sessionId && s.state === "live");
    const ws = session ? await w.workspaceAsIs(db, session, stop.workspaceId) : null;
    const seed = ws ? resumedSeed(task, kind, ws.head) : null;
    return session && ws && seed ? { session, ws, seed } : null;
  })();
  await markStop(db, stop.id, found !== null);
  rows.stopMarked(stop.id, found !== null);
  return found && { ...found, stop: stop.end, runId: stop.id };
}

const isCut = (l: TurnStopLimit): l is TurnCut => l === "turns" || l === "login";

/** The most files a progress stop's note lists. */
const STOP_NOTE_FILES = 60;

/** What a stopped session did, for the run that goes on: its last text, and the files its tree changed against the seed. */
async function stopNote(db: Db, c: Pick<TurnsCtx, "w" | "ws" | "seed">, lastText: string | null): Promise<string> {
  let files: string;
  try {
    const change = await c.w.readChange(db, c.ws, c.seed.ref, "AutoCraft progress stop");
    files = !change ? "The tree held no change." : "diff" in change
      ? `Files it changed against ${c.seed.ref.slice(0, 8)}:\n${change.diff.slice(0, STOP_NOTE_FILES).map((f) => `- ${f.status} ${f.path}`).join("\n")}${change.diff.length > STOP_NOTE_FILES ? `\n- and ${change.diff.length - STOP_NOTE_FILES} more` : ""}`
      : `Its change could not be read: ${"unusable" in change ? change.unusable : change.fails}`;
  } catch (e) {
    files = `Its change could not be read: ${(e as Error).message.slice(0, 200)}`;
  }
  const said = lastText?.trim() ? `Its last message (untrusted, as written):\n<last_message>\n${lastText.trim()}\n</last_message>` : "It left no message.";
  return `${said}\n${files}`;
}

/**
 * The first turn of a try a restart cut off: the reply of its open call (`adopt`), the report asked again of a read call (`ask`),
 * or none for a read call whose report the run's journal holds at its gate stage (`gate`): the try goes on from that stage. An open
 * call that asked its session again for a lost report carries `askAgain`: taken back, it never falls back to a fresh call.
 */
type First = { adopt: string; askAgain?: true } | { ask: string } | { gate: GateStageRow };

/**
 * A run that bound a session (one it noted its workspace in, or one started since its claim) was begun by an executor that is
 * gone: its job resumed after a restart, or the task's next job found the run's call, or a pass call its passes record names,
 * still open (src/runner/core-steps.ts openCallLeft; owner rule: deploys restart
 * without a drain, and jobs resume, reusing the calls already leased or submitted). The try goes on in that session, which a later
 * try's fresh session or a read-only form would otherwise leave live. Its last call (noted on the run when queued) still open: the try takes that call's reply, in the workspace as its
 * tree is. Read, its reply lost before the try used it: the same harness session is asked for the report again; that session
 * gone, the report is lost and the task tries again from the item (TurnRequest.askAgain). With no call, a
 * call that ended, or the workspace lost (an open call is then withdrawn), the try starts again in that session (`go` null).
 * A run with a passes record (`record`, the plan a kind's passes kept) goes on in the workspace as its tree is whatever its last
 * call did, with no call to take back (`first` null) when it had none open or read: the passes take back their own calls, and
 * the workspace is never reseeded under them; with the workspace lost, their open calls are withdrawn too. Null: a run no
 * executor began, or its session ended.
 */
async function cutOff(db: Db, task: Task, run: TaskRun, deps: SessionDeps, w: WorkspaceDeps, rows: RunRows): Promise<{ session: ItemSession; record: PassRecord | null; go: { ws: WorkspaceRef; first: First | null } | null } | null> {
  if (task.sessionId === null) return null;
  // Each read is the wake's (RunRows.wake), or its own when the wake did not read it.
  const session = (rows.sessions() ?? await sessionsOf(db, task.item)).find((s) => s.id === task.sessionId && s.state === "live");
  if (!session || (run.workspaceId === null && Date.parse(session.startedAt) < Date.parse(run.claimedAt))) return null;
  const woken = rows.passRecord();
  const kept = run.workspaceId === null ? null : woken !== undefined ? woken : await loadPassRecord(db, run.id);
  const record = kept?.plan != null ? kept : null;
  if (run.workspaceId === null || (run.callId === null && !record)) return { session, record, go: null };
  const read = deps.earlierCall || run.callId === null ? undefined : rows.call(Number(run.callId));
  const call = run.callId === null ? null : read !== undefined ? earlierOfCall(read) : await (deps.earlierCall ?? earlierCallOf)(db, run.callId);
  if (call === "ended" && !record) return { session, record, go: null };
  const wokenWs = rows.wokenWorkspace(Number(run.workspaceId)) ?? undefined;
  // A workspace that is not ready is waited for (readyRow, up to READY_LIMIT_MS): the wake's environments, repo and item are read again after it.
  if (wokenWs?.state !== "ready") rows.dropSlow();
  const ws = w.workspaceAsIs ? await w.workspaceAsIs(db, session, run.workspaceId, wokenWs) : null;
  if (!ws) {
    await withdrawRunCalls(db, call === "open" ? run.callId : null, record, "its workspace was lost while the job restarted, so the try starts again");
    return { session, record, go: null };
  }
  // A stage newer than this build throws NewerStateError: the job is left for a newer worker.
  const row = call === "read" ? await loadStage<unknown, unknown>(db, run.id, gateStage(run.callId!)) : null;
  const gate = row ? gateStageOf(row) : null;
  // A report asked again (TurnRequest.askAgain) is told by its prompt: turns() sends LOST_REPLY_MESSAGE only to ask so.
  const origin = call === "open" && Number.isSafeInteger(Number(run.callId)) ? rows.origin(Number(run.callId)) : undefined;
  const askAgain = call === "open" && Number.isSafeInteger(Number(run.callId)) && (origin !== undefined ? origin : await loadCallOrigin(db, Number(run.callId)))?.stdin?.startsWith(LOST_REPLY_MESSAGE) === true;
  return { session, record, go: { ws, first: call === "open" ? { adopt: run.callId!, ...(askAgain && { askAgain: true as const }) } : gate ? { gate } : call === "read" ? { ask: run.callId! } : null } };
}

/** What became of a run's call: `open` (queued, leased, or answered and unread), `read`, or `ended` (failed or gone). */
export async function earlierCallOf(db: Db, callId: string): Promise<EarlierCall> {
  const id = Number(callId);
  return earlierOfCall(Number.isSafeInteger(id) ? (await loadCalls(db, [id])).get(id) ?? null : null);
}

/** earlierCallOf of a call already read; null: it is gone. */
function earlierOfCall(c: CallSummary | null): EarlierCall {
  if (!c || c.state === "failed") return "ended";
  return c.state === "done" && c.consumedAt !== null ? "read" : "open";
}

type TurnsCtx = {
  task: Task; run: TaskRun; kind: KindModule; session: ItemSession; ws: WorkspaceRef; seed: Seed & { ref: string }; prompt: string; quiet: boolean; first?: First;
  /**
   * The kind's prompt with its notes, without the run's own first message: a turn cut within the run (TurnCut) starts a new
   * harness session in the same tree with it and a note of what the cut session did.
   */
  taskPrompt: string;
  /** The run goes on from a progress stop: its first turn starts a harness session of its own, even in a pushing session. */
  fromStop?: boolean;
  deps: SessionDeps; w: WorkspaceDeps; gateOf: (db: Db, i: GateInput) => Promise<GateResult>;
  record: (db: Db, runId: number, r: GateRecord) => Promise<void>; now: () => string; stopIfEnded: () => Promise<void>;
  /** The try's inputs, and the maintainer documents among its files, written again before every later turn. */
  input: SessionInput; docs: InputFile[];
  /** `implement`: the planned parts the session's prompt gave it (givenParts), on the gate's input and its record. */
  given?: number[];
};

/** The journal stage that keeps the parts an implement try's prompt gave its session. */
const GIVEN_PARTS_STAGE = "implement-parts";

/**
 * The numbers of the planned parts an implement session was given: the parts its prompt lists (implementPrompt). A try that sends
 * the prompt records them on the run's journal; one that goes on from the call a restart cut off (`resumed`) reads what its prompt
 * gave, since instructions that came after it never reached the session. Undefined for other kinds, and for a resumed run that
 * recorded none (begun before they were recorded): its push then marks nothing fixed and hands nothing over.
 */
async function givenParts(db: Db, task: Task, run: TaskRun, input: SessionInput, resumed: boolean, now: () => string): Promise<number[] | undefined> {
  if (task.kind !== "implement") return undefined;
  if (resumed) {
    const parts = (await loadStage<{ parts?: unknown }, unknown>(db, run.id, GIVEN_PARTS_STAGE))?.data.parts;
    return Array.isArray(parts) && parts.every((n) => Number.isSafeInteger(n)) ? parts as number[] : undefined;
  }
  const parts = input.parts.filter((p) => p.state === "planned").map((p) => p.n);
  await beginStage(db, run.id, GIVEN_PARTS_STAGE, { parts }, now());
  return parts;
}

/**
 * Asked of a session whose report would post text the lint refused: every problem, then the whole report again. `fresh`: as a
 * new session reads it (TurnRequest.fresh), which writes the report itself and keeps the problems out of its texts.
 */
export function lintMessage(problems: TextProblem[], o: { fresh?: boolean } = {}): string {
  const lines = problems.map((p) => `- ${p.field}: ${p.message}`);
  if (o.fresh) return `AutoCraft posts parts of the report, and the earlier session's report held texts it could not post:\n${lines.join("\n")}\n\nFinish the task as the instructions describe and write the JSON report yourself, keeping these problems out of its texts.`;
  return `AutoCraft posts parts of your report, and these texts cannot be posted as they are:\n${lines.join("\n")}\n\nDo not use tools. Reply with the whole JSON report again, with those texts changed as each line asks and nothing else changed.`;
}

/**
 * A fix's last gate refusal that would end the try as failed, when every problem is the push check's `out-of-scope` refusal of a
 * named file outside the PR's own diff (the placed diff at the task's head): the parts of the fix that name those files, whose own
 * file is outside that diff, and whose file was in the PR's diff at the head their review covered (`reviewedDiff`) are code the PR
 * carried and no longer does (a stacked PR's base PR merged). The try ends as a nothing-to-do naming them (TaskResult.notInPr),
 * which the reducer lists as follow-ups and counts as no try. A part whose file was never in the PR's diff (a caller the PR breaks
 * without touching it), or one with no readable reviewed diff, is the PR's own concern and is never listed.
 * Null otherwise (no placed diff, a file of the diff, another problem, or no such part): the try fails as before.
 */
export async function outsideRefusal(task: Task, input: Pick<SessionInput, "diff" | "parts">, problems: readonly GateProblem[], reviewedDiff: (taskId: number) => Promise<string | null>): Promise<OutcomeEnd | null> {
  if (task.kind !== "fix" || input.diff === null || !problems.length) return null;
  if (!problems.every((p) => p.step === "push-check" && p.code === "out-of-scope" && p.path !== undefined && p.path.trim() !== "")) return null;
  const paths = [...new Set(problems.map((p) => p.path!))];
  if (paths.some((p) => inPrDiff(input.diff!, p))) return null;
  const scope = task.trigger.parts ?? [];
  const placed = new Set(notInPr(input.parts, scope, input.diff));
  const parts: number[] = [];
  const read = new Map<number, string | null>();
  for (const n of partsNaming(input.parts, scope, paths).filter((x) => placed.has(x))) {
    const part = input.parts.find((x) => x.n === n)!;
    if (part.taskId === undefined) continue;
    if (!read.has(part.taskId)) read.set(part.taskId, await reviewedDiff(part.taskId));
    const before = read.get(part.taskId);
    if (before && inReadDiff(before, part.file!)) parts.push(n);
  }
  if (!parts.length) return null;
  const summary = `The push check refused changes to ${listOf(paths)}, which ${paths.length > 1 ? "are" : "is"} not in the pull request's own diff: part${parts.length > 1 ? "s" : ""} ${listOf(parts)} point${parts.length > 1 ? "" : "s"} to code that was in its diff when the review read it and is not now, so ${parts.length > 1 ? "they are" : "it is"} listed as a follow-up instead of fixed here. Nothing was pushed.`;
  return { end: "outcome", outcome: "nothing-to-do", result: { summary, notInPr: parts } };
}

async function turns(db: Db, c: TurnsCtx): Promise<RunEnd> {
  const { task, run, kind, session, ws } = c;
  const readOnly = !task.pushes;
  // A pushing session continues its harness session across tasks; a fresh or read-only one starts its own. A try a restart cut off
  // goes on from its last call.
  const ask = c.first && "ask" in c.first ? c.first.ask : null;
  let adopt = c.first && "adopt" in c.first ? c.first.adopt : undefined;
  let adoptAskAgain = c.first !== undefined && "adopt" in c.first && c.first.askAgain === true;
  // A try cut off at its gate stage goes on from it, with the counts it had then: the session is not asked again.
  let journaled = c.first && "gate" in c.first ? c.first.gate : null;
  let resume = ask ?? (readOnly || c.fromStop ? null : session.lastCallId);
  let prompt = ask !== null ? LOST_REPLY_MESSAGE : c.prompt, n = 0, refusals = 0, reportAsks = 0, emptyAsks = 0, unusableAsks = 0, lintAsks = 0;
  // Every follow-up asked of the session so far, each as a new session reads it after the task's prompt and SESSION_GONE_NOTE: the
  // turn's fresh prompt, sent when its session's resume is refused or withdrawn (turnCall). Empty for a session's first turn (its
  // prompt is the task's prompt already), after a cut (which starts a new session itself) and for a lost reply (asked again,
  // never in a fresh session). A later ask adds to the earlier ones: the new session hears of every refusal and lint problem.
  let again: string[] = [];
  const followUp = (text: string, freshText: string): void => {
    prompt = text;
    again.push(freshText);
  };
  // The task's runs as the run keeps them, or read when it keeps none.
  const taskRuns = async (): Promise<readonly TaskRun[]> => c.deps.rows?.runs() ?? await runsOf(db, task.id);
  // The stage's result, first in the journal, then in the run's gate records (addGateRecord keeps one record per turn and commit,
  // so a replay that writes it again after a stop between the two adds none). The record names the commit it judged: a later
  // try pushes it again when the push failed in the github layer (implement's beforeRun).
  const recordGate = async (st: GateStageRow, g: GateResult): Promise<void> =>
    await c.record(db, run.id, { at: c.now(), turn: st.data.turn, commit: st.data.input.commit, result: g, ...(st.data.input.given && { given: st.data.input.given }) });
  const settled = async (st: GateStageRow, g: GateResult): Promise<void> => {
    await endStage(db, run.id, st.stage, g, c.now());
    await recordGate(st, g);
  };
  // An open stage a later job goes on from, as the gate can take it, or null when the session must be asked for its report again.
  // A push of the stage's commit that landed, or that the PR's mirrored head shows, is the gate's pass (the job stopped before the
  // stage took its result). The change
  // is a commit in the clone of the pod that made it; in another pod it is made again from the workspace's tree, which must give
  // the same diff.
  const replayable = async (st: GateStageRow): Promise<GateStageRow | null> => {
    const { commit } = st.data.input;
    const pushed = task.kind !== "implement" && (await ownPushLanded(db, { repo: task.item.repo, number: task.item.number, to: commit })
      || (await loadItems(db, [task.item], "pr")).get(refKey(task.item.repo, task.item.number))?.head_oid === commit);
    if (pushed) {
      const g: GateResult = { pass: true, head: commit, steps: GATE_STEPS.map((step) => ({ step, ok: true as const })) };
      await settled(st, g);
      return { ...st, result: g };
    }
    if (await (c.w.hasChange?.(task.item.repo, commit) ?? true)) return st;
    const change = await c.w.readChange(db, ws, c.seed.ref, commitMessage(task, st.data.report));
    if (!change || !("commit" in change) || JSON.stringify(change.diff) !== JSON.stringify(st.data.input.diff)) return null;
    const data: GateStageData = { ...st.data, input: { ...st.data.input, commit: change.commit } };
    await restartStage(db, run.id, st.stage, data);
    return { ...st, data };
  };
  // The gate stage of a pushed report: recorded before the gate starts and given its result when it returns, so a park or a
  // restart inside the gate goes on from here. Null when the try goes on to another turn (`prompt` is its message).
  const atGate = async (st: GateStageRow, end: OutcomeEnd): Promise<RunEnd | null> => {
    const input: GateInput = { ...st.data.input, task };
    let g = st.result;
    if (!g) {
      await c.stopIfEnded();
      g = await inStage(stageRef(run.id, st.stage), () => c.gateOf(db, input));
      await settled(st, g);
    }
    // A push that opened a PR (an implementation's own branch) names it on the result, so the issue moves to it, with the parts the
    // session was given, which the push made, and the parts the hand-over planned on the PR instead.
    if (g.pass) {
      const parts = task.kind === "implement" ? implementedParts(g.pr, st.data.input.given, g.handed) : g.pr !== undefined ? { openedPr: g.pr } : {};
      return { ...end, pushedHead: g.head, ...(Object.keys(parts).length > 0 && { result: { ...end.result, ...parts } }) };
    }
    if (g.infra) {
      // A cancel ends the gate's build tasks, which the gate reports as the lint layer's failure.
      await c.stopIfEnded();
      return gateInfraEnd(task, c.seed.at === "default-head", g.infra);
    }
    if (g.cannot) {
      await c.stopIfEnded();
      return failed(`Nothing was pushed: ${g.cannot.detail}`, g.cannot);
    }
    if (g.step === "lease" || g.step === "push") {
      await c.stopIfEnded();
      return superseded(g);
    }
    const why = g.problems.map((p) => `${p.path ? `${p.path}: ` : ""}${p.detail}`).join("; ");
    if (refusals >= GATE_REFUSALS_MAX) {
      const outside = await outsideRefusal(task, c.input, g.problems, (id) => (c.deps.inputs?.reviewedDiff ?? inputDeps.reviewedDiff)(db, id));
      if (outside) return outside;
      const prot = g.problems.find((p) => p.code === "protected-path");
      return failed(`the gate refused the change ${refusals + 1} times: ${why}`, prot ? { rule: "protected-file", detail: prot.path ?? prot.detail } : undefined);
    }
    refusals++;
    followUp(refusalMessage(g.problems), refusalMessage(g.problems, { fresh: true }));
    return null;
  };
  for (;;) {
    if (journaled) {
      const st = journaled;
      journaled = null;
      ({ refusals, reportAsks, emptyAsks, unusableAsks, lintAsks } = st.data.counts);
      n = st.data.turn;
      resume = st.data.call;
      const end = withModel(kind.end(task, st.data.report, c.input), st.data.model);
      if (end.end !== "outcome" || end.outcome !== "pushed") return end;
      // A result the journal holds may have missed the run's gate record.
      if (st.result) await recordGate(st, st.result);
      const ready = st.result ? st : await replayable(st);
      if (!ready) {
        prompt = LOST_REPLY_MESSAGE;
        again = [];
        continue;
      }
      const out = await atGate(ready, end);
      if (out) return out;
      continue;
    }
    if (n >= TRY_TURNS_MAX) return failed(`the turn limit (${TRY_TURNS_MAX}) was reached`);
    // A turn that queues a call checks the task where it queues it (TurnRequest.notes); one that takes a call back is checked here.
    if (!c.deps.turnChecksTask || adopt !== undefined) await c.stopIfEnded();
    // The item's code runs in the pod between turns and could rewrite the maintainers' documents, so they are written again.
    if (n > 0 && c.docs.length) await c.w.placeInputs(db, ws, c.input, c.docs);
    const r = await c.deps.turn({
      db, session, task, run, workspace: ws, prompt, resume, readOnly, queued: async (callId) => await noteRun(db, run.id, { callId }), notes: { runId: run.id },
      ...(adopt !== undefined && { adopt }), ...(c.input.reference && { reference: true }),
      ...(c.input.consumers?.length && { consumers: true }),
      ...(((prompt === LOST_REPLY_MESSAGE && resume !== null) || adoptAskAgain) && { askAgain: true as const }),
      ...(resume !== null && again.length > 0 && prompt !== LOST_REPLY_MESSAGE && { fresh: `${c.taskPrompt}\n\n${SESSION_GONE_NOTE}\n\n${again.join("\n\n")}` }),
    });
    adopt = undefined;
    adoptAskAgain = false;
    n++;
    await turnRecorded(db, r, {
      sessionId: session.id, session: { lastCallId: r.callId, addTurns: 1, addCost: r.cost ?? 0 },
      runId: run.id, run: { callId: r.callId, addTurns: 1, addCost: r.cost ?? 0, ...(r.cost === null && { addCostUnreported: 1 }) },
    });
    session.lastCallId = r.callId;
    resume = r.callId;
    if (r.stopped) {
      const limit = r.stopped.limit;
      if (!isCut(limit)) return { end: "stopped", limit, error: r.stopped.error, note: await stopNote(db, c, r.stopped.lastText), ...(c.fromStop && { fromStop: true as const }) };
      // A cut is no stop: the run goes on in the same tree in a new harness session. A login renewed under too many of the
      // task's turns fails the call, as the runner's failure.
      if (limit === "login") {
        if (await loginCutsOf(db, task.id) >= LOGIN_CUTS_MAX) throw new InfraError("runner", `the Task Runner's harness login was renewed under ${LOGIN_CUTS_MAX} turns of this task: ${r.stopped.error}`);
        await noteRun(db, run.id, { addLoginCuts: 1 });
      }
      prompt = `${c.taskPrompt}\n\n${continuedNote(limit, await stopNote(db, c, r.stopped.lastText))}`;
      again = [];
      resume = null;
      continue;
    }
    let report = r.report;
    if (!report) {
      if (reportAsks++ >= 1) return failed(`the session's reply was not the report: ${r.error ?? "unreadable"}`);
      followUp(REPORT_MESSAGE, REPORT_FRESH_MESSAGE);
      continue;
    }
    if (kind.lint && report.outcome !== "failed") {
      const stage = lintAsks ? "fix" : "first";
      const problems = await kind.lint(db, task, report, { stage, statements: c.input.ownerStatements, login: run.runner?.login ?? null });
      if (problems.length && !lintAsks++) {
        followUp(lintMessage(problems), lintMessage(problems, { fresh: true }));
        continue;
      }
      // What the fix turn did not clear is not posted.
      if (problems.length && kind.strip) report = kind.strip(report, problems);
    }
    if (report.outcome === "failed") {
      // A session that failed because its workspace stopped answering is the workspace layer's failure, tried again once the
      // layer works, up to WORKSPACE_STOPS_MAX times for the task (one head); past that, or when the record cannot be read, the
      // dependency fetch's rule below still applies, with its own cap, and else it is the work's outcome as reported, so the
      // model's cost stays bounded.
      const callId = Number(r.callId), wsId = Number(ws.id);
      const known = Number.isSafeInteger(callId) && Number.isSafeInteger(wsId);
      // The workspace stopping is checked first, whatever a dependency fetch did before it: workspaceStopped leaves out the
      // fetch calls that failed in AutoCraft's infrastructure, so a streak of them reads as the fetch's failure below, while a
      // workspace that stopped after one still ends on the workspace's layer.
      const down = known ? await workspaceStoppedFor(db, wsId, callId).catch(() => null) : null;
      if (down !== null) {
        const earlier = await taskRuns().then((rs) => rs.filter((x) => x.end?.end === "infra" && x.end.error.startsWith(WORKSPACE_STOPPED)).length, () => Infinity);
        if (earlier < WORKSPACE_STOPS_MAX) {
          await c.stopIfEnded();
          // `down.layer` is always `workspace` (see workspaceStopped). The run waits on that layer even when the calls' execs never
          // started: its check runs a command in the pod, so it also waits out a cluster exec outage that the cluster's check
          // (listing pods, an access review) passes.
          return { end: "infra", layer: down.layer, error: `${WORKSPACE_STOPPED}: its last ${STOPPED_STREAK} tool calls failed (${down.text.slice(0, 300)})` };
        }
      }
      // A session that failed after its last dependency fetch failed in AutoCraft's infrastructure (the mirror, the fetch pod,
      // the cluster, the workspace) failed on that layer, not on the work: the run is that layer's failure, retried and then
      // waiting on the layer like any other, never a try or a person's question, up to DEPENDENCY_FETCH_DOWNS_MAX times for
      // the task; past that, or when the record cannot be read, it is the work's outcome as reported, so the model's cost
      // stays bounded.
      const fetchDown = known ? await dependencyFetchDownFor(db, wsId, callId).catch(() => null) : null;
      if (fetchDown) {
        const earlierFetch = await taskRuns().then((rs) => rs.filter((x) => x.end?.end === "infra" && x.end.error.startsWith(DEPENDENCY_FETCH_DOWN)).length, () => Infinity);
        if (earlierFetch < DEPENDENCY_FETCH_DOWNS_MAX) {
          await c.stopIfEnded();
          return { end: "infra", layer: fetchDown.layer, error: `${DEPENDENCY_FETCH_DOWN}: ${fetchDown.text.slice(0, 300)}` };
        }
      }
    }
    if (report.outcome !== "pushed") return withModel(kind.end(task, report, c.input), r.model);
    if (readOnly) return failed("a read-only task reported a push");
    // The kind decides whether the report is a push before anything is pushed: an end it gives otherwise is returned as it is.
    const end = withModel(kind.end(task, report, c.input), r.model);
    if (end.end !== "outcome" || end.outcome !== "pushed") return end;

    const change = await c.w.readChange(db, ws, c.seed.ref, commitMessage(task, report));
    if (!change) {
      if (emptyAsks++ >= 1) return failed("the session reported a change, but the tree holds none");
      followUp(NO_CHANGE_MESSAGE, NO_CHANGE_FRESH_MESSAGE);
      continue;
    }
    if ("fails" in change) return failed(change.fails);
    if ("unusable" in change) {
      if (unusableAsks++ >= 1) return failed(`the change could not be taken from the tree: ${change.unusable}`);
      followUp(unusableMessage(change.unusable), unusableMessage(change.unusable, { fresh: true }));
      continue;
    }
    const data: GateStageData = {
      call: r.callId, turn: n, counts: { refusals, reportAsks, emptyAsks, unusableAsks, lintAsks }, report, ...(r.model !== undefined && { model: r.model }),
      input: {
        repo: task.item.repo, base: gateBase(task, c.seed), ...(c.seed.parents && { parents: c.seed.parents }), commit: change.commit, diff: change.diff,
        scopeSentence: scopeOf(kind, task), ...(c.quiet && { quiet: true }), ...(c.given && { given: c.given }),
      },
    };
    const stage = gateStage(r.callId);
    await beginStage(db, run.id, stage, data, c.now());
    const out = await atGate({ stage, data, result: null, version: SAVED_STATE_VERSION }, end);
    if (out) return out;
  }
}

type HarnessCtx = Pick<TurnsCtx, "task" | "run" | "kind" | "seed" | "record" | "now" | "stopIfEnded"> & { mergeOf: (db: Db, i: GateInput) => Promise<GateResult> };

/**
 * A harness kind: the seed commit (a clean merge of the default branch the kind made) is the change. It needs no check (design
 * 3.3): it goes through `mergeGate`, the lease and the push, and no model turn runs.
 */
async function harnessRun(db: Db, c: HarnessCtx): Promise<RunEnd> {
  const { task, kind, seed } = c;
  const base = task.headAtStart;
  if (!base) throw new Error(`task ${task.id} (${task.kind}) has no head to work from`);
  if (seed.ref === base) return kind.end(task, { outcome: "nothing-to-do", summary: "The head already holds the change." });
  const end = kind.end(task, { outcome: "pushed", summary: `Merged the default branch at ${seed.ref.slice(0, 8)}.` });
  if (end.end !== "outcome" || end.outcome !== "pushed") return end;
  await c.stopIfEnded();
  const g = await c.mergeOf(db, { task, repo: task.item.repo, base, commit: seed.ref, diff: [], scopeSentence: "" });
  await c.record(db, c.run.id, { at: c.now(), turn: 0, result: g });
  if (g.pass) return { ...end, pushedHead: g.head };
  await c.stopIfEnded();
  if (g.infra) return { end: "infra", layer: g.infra.layer, error: g.infra.error };
  return superseded(g);
}

// ---- the real turn ----------------------------------------------------------------------------------------------------

/** The registered prompt an item session's calls run with: its id, version, model, effort and system text. */
export type SessionPrompt = { id: string; version: string; model: string; effort: "low" | "medium" | "high" | "xhigh" | "max"; system: string };
/** The harness turns one turn may take. Its time limits are the session limit settings (SESSION_LIMIT_DEFAULTS). */
export const TURN_CALL = { maxTurns: 200 };
/** The workspace tools a read-only session may call: everything but edit and write (the shell builds and tests). */
export const READ_ONLY_TOOLS = ["shell", "shell_status", "shell_kill", "read", "glob", "grep", "app_start", "app_stop", "screenshot", "fetch_dependencies"] as const;

/** Reads a reply as the report: one JSON object with a known outcome and a summary. */
export function parseReport(text: string): { report: SessionReport } | { error: string } {
  const v = wholeReplyJson(text) as Record<string, unknown> | null;
  if (!v || typeof v !== "object" || Array.isArray(v)) return { error: "the reply holds no single JSON object" };
  if (!(OUTCOMES as readonly unknown[]).includes(v.outcome)) return { error: `outcome ${JSON.stringify(v.outcome)} is not one of ${OUTCOMES.join(", ")}` };
  if (typeof v.summary !== "string" || !v.summary.trim()) return { error: "the report has no summary" };
  return { report: v as unknown as SessionReport };
}

/**
 * What a task's turns run with: the system text of item.session, and the id, model and effort of the task's own prompt. The
 * version names both texts as they run now (the task prompt's with the repo's guidance, then item.session's), so an edit of
 * either shows on the calls.
 */
/** `chain`: the repo's toolchain as the run read it (TurnRequest.toolchain); read here when absent. */
export async function itemSessionPrompt(db: Db, task: Task, as?: TurnAs, toolchains?: ReadonlySet<string>, chain?: () => Promise<ToolchainChoice>): Promise<SessionPrompt> {
  const id = as?.promptId ?? taskPromptId(task);
  if (!id) throw new HarnessFault(`task ${task.id}: a ${task.kind} task runs no model`);
  const [, toolchain] = await db.together(() => Promise.all([ensurePrompts(db), chain ? chain() : repoToolchain(db, task.item.repo, toolchains)]));
  const kindOf = isNodeToolchain(toolchain.toolchain) ? "node" : "rust";
  const p = claudePromptOf(id), system = claudeParts("item.session", [{ ref: `${task.item.repo}#${task.item.number}`, toolchain: kindOf }], false);
  if (as && !p.models.includes(as.model)) throw new HarnessFault(`task ${task.id}: prompt ${id} does not run on ${as.model}`);
  return {
    id, version: `${callVersionOf(id, repoGuidance(task.item.repo))}.s${system.version}`, model: as?.model ?? p.models[0]!, effort: as?.effort ?? p.effort, system: system.system ?? "",
  };
}

/**
 * The real runner seam: one call in the session's workspace on the run's Task Runner (bound to its login; a person's do task on
 * their own runner runs in its own lane, outside its limit; their question bound to another user runs on that user's Interactive
 * slots, on the interactive lane; anything else in a slot: src/runner/core-route.ts runLane), continuing `resume` when given. A follow-up the runner could
 * never take (src/remote/calls.ts resumeRefusal) is queued as a fresh call at once; one whose harness session its helper turns out not to hold is
 * withdrawn as a fallback and sent once as a fresh call, a follow-up taken back after a restart (`adopt`, by its own parent and
 * with its own message) too, also when it was withdrawn before it was taken back; a report asked again (`askAgain`) never is: either ends the try as infra
 * with REPORT_LOST. A runner that takes no call, or a call that fails, is infra.
 */
/** The Task Runner login a turn runs on, and its lane: a person's own do task, or their question on another user's Interactive slots. */
function turnLane(o: TurnRequest): { login: string; lane: ReturnType<typeof runLane>; own: boolean; interactive: boolean } {
  if (o.sibling) return { login: o.sibling.login, lane: "slots", own: false, interactive: false };
  const login = o.run.runner?.login;
  if (!login) throw new InfraError("runner", `run ${o.run.id} has no Task Runner`);
  const lane = runLane(o.task, login);
  return { login, lane, own: lane === "own", interactive: lane === "interactive" };
}

/** The workspace call one turn queues (a follow-up of `parent` when given): prompt, model, limits, servers and tools. */
export async function turnCallRequest(db: Db, p: SessionPrompt, o: TurnRequest, parent: string | null): Promise<WorkspaceCallRequest> {
  const { login, own, interactive } = turnLane(o);
  const cfg = await readConfig(db, [SETTINGS.sessionIdleMinutes.name, SETTINGS.sessionCapMinutes.name]);
  const limits = { capSeconds: cfg.sessionCapMinutes * 60, idleSeconds: cfg.sessionIdleMinutes * 60 };
  return {
    workspaceId: Number(o.workspace.id), promptId: interactive ? ASK_PROMPT : p.id, ...(interactive && { lane: "interactive" as const }), promptVersion: p.version, model: p.model, tier: tierOfModel(p.model), effort: p.effort, stdin: o.prompt, system: p.system,
    timeoutSeconds: SESSION_LIMIT_DEFAULTS.fixedMinutes * 60, limits, maxTurns: o.as?.maxTurns ?? TURN_CALL.maxTurns, items: [{ repo: o.task.item.repo, number: o.task.item.number }],
    // A restricted review's turns (src/remote/restricted.ts) run on its starter's own machine: marked so that only then its restricted
    // Task Runner may lease them, and without the consumer tools, which read other repos than the review's public one.
    servers: [ITEM_SERVER, ...(o.reference && !o.task.restricted ? [REFERENCE_SERVER] : []), ...(o.consumers && !o.task.restricted ? [CONSUMERS_SERVER] : [])], keepSession: true, itemSession: true, forLogin: login, boundSlot: !own && !interactive, maxAttempts: 2,
    ...(o.task.restricted && { restricted: true }),
    ...(parent !== null && { parentId: Number(parent) }), ...(o.readOnly && { tools: READ_ONLY_TOOLS }),
    ...(o.reference && !o.task.restricted && { referenceRepo: o.task.item.repo }), ...(o.sibling && { sibling: true }),
  };
}

/** A turn's record (recordTurn), which also takes its call's reply and ends its run when the turn left them (TurnReply.ended). */
async function turnRecorded(db: Db, r: TurnReply, rec: Parameters<typeof recordTurn>[1]): Promise<void> {
  const ended = r.ended;
  await recordTurn(db, rec, ended ? { callId: Number(r.callId), nowMs: Date.now(), finish: async (also) => await finishCallRunWith(db, ended, also) } : undefined);
}

async function turnCall(db: Db, p: SessionPrompt, o: TurnRequest): Promise<TurnReply> {
  const { login, lane } = turnLane(o);
  // A cancel between the try's last check and the queue of a call that is not noted did not see the call: it is withdrawn here,
  // and the try stops. A noted call is checked in the statement that queues it (TurnRequest.notes).
  const checked = async (id: number): Promise<void> => {
    if (await withdrawIfStopped(db, o.task.id, id)) throw new TaskStoppedError(o.task.id, (await loadTask(db, o.task.id))?.state ?? null);
  };
  const tier: Tier = tierOfModel(p.model);
  const queue = async (parent: string | null, prompt = o.prompt): Promise<number> => {
    let id: number;
    try {
      // A noted call is queued, bound and noted on the run in one write, which reads the call's claim level and refuses while the
      // task does not run: the turn's stop check.
      const noted = o.notes ? await queueNotedWorkspaceCall(db, await turnCallRequest(db, p, { ...o, prompt }, parent), o.notes.runId) : undefined;
      if (noted === null) {
        const state = (await loadTask(db, o.task.id))?.state ?? null;
        if (state !== "running") throw new TaskStoppedError(o.task.id, state);
      }
      if (noted != null) {
        o.notes!.told?.(String(noted));
        return noted;
      }
      // Not noted: a turn that notes none, or a run that ended under a task that still runs (the call goes on unnoted, as the
      // run's record of it would be dropped). Its settings and its item's level are read in one round trip.
      const [request, level] = await db.together(() => Promise.all([turnCallRequest(db, p, { ...o, prompt }, parent), callLevel(db, o.task.item)]));
      id = await queueWorkspaceCall(db, { ...request, level });
      await checked(id);
      await o.queued?.(String(id));
    } catch (e) {
      // The workspace is held by other calls (a review's passes still running beside the integrator): a wait for them, not a fault.
      if (e instanceof BuildError && e.status === 409) throw new InfraError("workspace", e.message, { cause: e });
      throw e;
    }
    return id;
  };
  const queued = async (parent: string | null, prompt?: string): Promise<number> => await queue(parent, prompt);
  let id: number, out: CallOutcome;
  // A turn whose runner can no longer take it goes back, so the task is bound again to a runner that can (core-route.ts); one
  // whose runner refreshes its login or holds for its reserve until a known time within TURN_QUEUE_WAIT_MS of queueing waits for
  // it instead. A turn whose runner stays full (busy or at its Max calls at once) until TURN_QUEUE_WAIT_MS is given back at that
  // limit (stays full over the whole wait: the call records when a look first found room, so the looks before a park count too): the try ends as GIVEN_BACK, retried at once with no infra failure counted, so routing binds it to a runner with room.
  // A turn whose runner is in any other state at that limit (room but not taking it, offline or not ready for under 2 minutes, or
  // busy or at its limit at the last look after an earlier look of the wait found it not full) ends as NO_ROOM, its error naming that state; so does an own-lane call, which uses no slots. A sibling pass
  // sets no queue limit and waits for room on its runner however long the queue is: a busy runner is a wait, not a failure.
  const giveBack = giveBackCheck(db, login, o.task.item.repo, tier, lane, TURN_QUEUE_WAIT_MS, o.task.restricted === true);
  // A follow-up waits for its session's runner while that runner is connected, as long as a fresh call would: the fresh call is
  // bound to the same runner.
  // While the call waits for a Task Runner, or one runs it, its job may park (src/runner/park.ts): the call's end, its return to the
  // queue, or the task's stop wakes it, and the resumed run adopts the call (cutOff, or a pass's record). A queued call does not park
  // while the bound runner may be giving it back; it does while it waits for the known end of its runner's hold (giveBack.holding).
  const wait = (callId: number) => {
    const check = parkPoint([wakeKey.call(callId), wakeKey.task(o.task.id)]);
    return {
      log: () => {}, ...(!o.sibling && { maxWaitMs: TURN_QUEUE_WAIT_MS }), giveBack, stickyCap: false, keepReply: true,
      ...(check && { park: async (due: number, leased?: boolean) => {
        if (leased) await check(Date.now() + PARK_LEASED_RECHECK_MS);
        // A held call wakes at its hold's end, so the give-back wait that follows counts from then, not from a later look.
        else if (!giveBack.unable() || giveBack.holding()) await check(Math.min(due, Date.now() + PARK_RECHECK_MS, giveBack.holdEnd() ?? Infinity));
      } }),
    };
  };
  try {
    // The session the call continues: a follow-up withdrawn for a fresh session falls back once, as a fresh call.
    let parent: string | null;
    // The message a call taken back was queued with.
    let taken: string | null = null;
    if (o.adopt !== undefined) {
      id = Number(o.adopt);
      const origin = o.origin ?? await loadCallOrigin(db, id);
      parent = origin?.parentId == null ? null : String(origin.parentId);
      taken = origin?.stdin ?? null;
      if (o.adopted ?? await adoptCall(db, id)) out = await awaitCall(db, id, wait(id));
      else {
        // Withdrawn for a fresh session between the run's read of it and now (a claim found its runner no longer holds the
        // session): the fallback below asks it again. Ended otherwise: the try is retried after the infra backoff.
        const error = (await loadCalls(db, [id])).get(id)?.error ?? null;
        if (parent === null || !error?.startsWith(SESSION_FALLBACK_PREFIX)) throw new InfraError("runner", `call ${id}, which the try had queued before the restart, ended before it was taken again`);
        out = { state: "unclaimed", why: error.slice(SESSION_FALLBACK_PREFIX.length) };
      }
    } else {
      // A resume the run's runner could never take (another login's session, a removed credential, a session past the runner's
      // keep) starts a fresh session at once instead of waiting in the queue first.
      const now = Date.now();
      const refusal = o.resume === null ? null : resumeRefusal((await loadSessionParents(db, [Number(o.resume)], now)).get(Number(o.resume)), login, now);
      // A report asked again of a session the runner cannot resume is lost with it: a fresh call would hold neither the task nor the report.
      if (refusal !== null && o.askAgain) throw new InfraError("runner", `${REPORT_LOST} the session of call ${o.resume} cannot be resumed (${refusal}); the task tries again`);
      if (refusal !== null) console.log(`task ${o.task.id}: the turn starts a fresh session instead of resuming call ${o.resume}: ${refusal}`);
      parent = refusal === null ? o.resume : null;
      id = parent !== null ? await queued(parent) : await queued(null, o.fresh);
      out = await awaitCall(db, id, wait(id));
    }
    if (out.state === "unclaimed" && parent !== null) {
      if (o.askAgain) throw new InfraError("runner", `${REPORT_LOST} call ${id}, which asked the session of call ${parent} for it again, was withdrawn (${out.why}); the task tries again`);
      const from = id;
      const text = o.fresh ?? taken ?? o.prompt;
      id = await queued(null, o.freshNote === undefined || text.includes(o.freshNote) ? text : `${text}\n\n${o.freshNote}`);
      console.log(`task ${o.task.id}: follow-up call ${from} was withdrawn (${out.why}); asked again as call ${id} in a fresh session`);
      // The run's first call is the one that ran, not the withdrawn one.
      await noteRun(db, o.run.id, { fellBack: { from: String(from), to: String(id) } });
      out = await awaitCall(db, id, wait(id));
    }
  } catch (e) {
    if (e instanceof GivenBackError) throw new InfraError("runner", `${GIVEN_BACK} ${e.message}`, { cause: e });
    if (e instanceof NoTakerError || e instanceof WaitLimitError) throw new InfraError("runner", `${NO_ROOM} ${(e as Error).message}`, { cause: e });
    throw e;
  }
  if (out.state === "unclaimed") throw new InfraError("runner", `${NO_ROOM} call ${id} was not taken by the session's Task Runner`);
  // A turn its helper ended at a progress limit or a cut is the session's stop or cut, not the call's failure: the task goes on
  // from the workspace. Its run ends here, so its cost stays whatever the run does next; a done call's reply, which the wait left,
  // is taken and its run ended by the turn's record (turnRecorded).
  if (out.state === "failed" && out.stop) {
    await finishCallRun(db, out);
    const limit: TurnStopLimit = out.stop.limit;
    return { callId: String(id), cost: null, model: p.model, report: null, stopped: { limit, error: out.error.slice(0, 300), lastText: out.stop.lastText ?? null } };
  }
  if (out.state === "failed") {
    await finishCallRun(db, out);
    throw new InfraError("call", `call ${id} failed: ${out.error.slice(0, 300)}`);
  }
  const parsed = parseReport(out.text);
  return { callId: String(id), cost: out.costUsd ?? 0, model: p.model, ...("report" in parsed ? { report: parsed.report } : { report: null, error: parsed.error }), ended: out };
}

export const sessionDeps: SessionDeps = { turn: async (o) => await turnCall(o.db, await itemSessionPrompt(o.db, o.task, o.as, o.toolchains, o.toolchain), o), turnChecksTask: true };
