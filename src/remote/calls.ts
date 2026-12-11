// Task Runner calls (the user-local mode): the caller queues a call and waits for its reply, a Task Runner claims it,
// heartbeats while it runs and submits the reply. The rows and their writers live in the runners module
// (src/data/runners); this file holds the rules: the claim order, eligibility, the lease routes' checks and the caller's poll.
import type { ItemRef } from "../../web/src/api/types.ts";
import { allocation, callQueue, GivenBackError, ItemWithdrawnError, NoTakerError, stepOf, throwIfHalted, unitCalled, WaitLimitError } from "../agents/call.ts";
import { packPrompt } from "../agents/runs.ts";
import { scrubError } from "../agents/text.ts";
import type { Usage } from "../classify/run.ts";
import { HttpError } from "../dash/server/util.ts";
import type { Role } from "../dash/types.ts";
import { fillHarness, rootArgs, validRoot } from "../prompts/harness.ts";
import { rootAgents } from "../sandbox/agents.ts";
import { joinParts, TASK_BUDGET_CLAUDE, taskBudgetOf, withoutTaskBudget, withTaskBudget } from "../prompts/index.ts";
import { TURN_LIMIT_SUBTYPE } from "./turn-limit.ts";
import { scrub } from "../runner/scrub.ts";
import { remoteToolRows } from "../agents/tools.ts";
import { setting, SETTINGS } from "../data/control/index.ts";
import { loadPublicNamesOf, pruneReviewStarts } from "../data/discord/index.ts";
import { CALL_WAIT_LIMIT, onWake, wakeKey, wakeListening } from "../data/jobs/index.ts";
import * as runners from "../data/runners/index.ts";
import { LEASE_IDLE_MS } from "../data/runners/index.ts";
import { ERROR_MAX, LOGIN_CUT_SUMMARY } from "../data/inference/types.ts";
import type { ClaimFacts, LiveLease, PollRow, QueueSnapshot, RefusalRetry, RunnerSnapshot } from "../data/runners/index.ts";
import { familyOf, isEffort, isTier, meetsEffort, modelsOf, REMOTE_MODELS_KEY, TIERS } from "./mode.ts";
import { expectTranscript, storeCallTranscript, takeTranscript, transcriptAwaited, transcriptsOn } from "../transcripts/index.ts";
import { addLiveEvents, pruneLiveEvents } from "../transcripts/live.ts";
import { ACCEPTED_PROTOCOLS, CLAIM_ID_TTL_S, LAST_TEXT_CAP, ROUTES, TRANSCRIPT_MAX, TRANSCRIPT_WAIT_S, type Claim, type ClaimReply, type Effort, type HarnessId, type Heartbeat, type HeartbeatReply, type Release, type Reserve, type Submit, type SubmitReply, type TaskBundle, type Tier } from "./protocol.ts";
import type { TurnStopLimit } from "../task/contract.ts";
import { claimReposOf } from "./my-repos.ts";
import { skipsIn, taskOfStep } from "./my-tasks.ts";
import { itemsFit, type ItemFilter } from "./task-items.ts";
import { INTERACTIVE_HELPER, interactive, slotsOf, takesEverything } from "./interactive-slots.ts";
import { holdMs, Ticket, type ClaimTry, type ClaimWaits, type EmptyReply } from "./claim-wait.ts";
import { scaled, scaledS } from "./time-scale.ts";
import { CALLER_STALE_MS, LEASED_SEEN_MS, SEEN_EVERY_MS } from "./room.ts";
import { loadQueuedWorkspaces } from "../data/build/index.ts";
import { WorkspaceServer, type ToolSession } from "../build/workspace-relay.ts";
import { toolHostMode } from "../build/workspace-host.ts";
import { resumePrompt } from "../build/workspace-call.ts";
import { WORKSPACE_SERVER } from "../build/workspace-tools.ts";
import { NO_TAKER_SKIP, skipItem } from "../runner/leases.ts";
import { tierTaker } from "./takers.ts";
import { interactivePoolHasRoom, poolHasRoom, startedOf, tierTokens, type StartedCalls } from "./started.ts";
import { DISCORD_SHARED_FIRST_MS, POOL_ROOM_WAIT_MS } from "../stages/registry.ts";
import { orderedOf, releaseSkip, skipsRunner, type Cand } from "./cands.ts";
import { pickCounts } from "./picks-rules.ts";
import { fastLaneFits, judges, roleFits, runnerTakes, sameLogin } from "./rules.ts";
import { itemFilterIn, LOGIN_CUT_MIN_MS, LOGIN_ROOM_SLACK_MS, olderVersion, settingsOf, WORKSPACE_HELPER, type RemoteView } from "./view.ts";
import { runnerChanged } from "./core-events.ts";
import type { Db } from "../db/index.ts";
import { currentScope, outsideJob } from "../runner/job-scope.ts";

export { judges, olderVersion, roleFits, runnerTakes, WORKSPACE_HELPER };
export type { Cand };

// The lease and caller limits live in the runners module, which applies them in SQL.
export { CALLER_GONE_MS, LEASE_IDLE_MS, LEASE_MARGIN_MS, QUEUE_CACHE_MS, REFUSED_PREFIX } from "../data/runners/index.ts";
/**
 * How long a follow-up turn waits for the helper that holds its session before the caller falls back to a fresh call, while
 * that helper runs no live lease and reported no status lately (runners.loadCallPolls parentLive). While it does (the helper is
 * busy or between calls, and takes the turn as soon as it can), the turn waits up to STICKY_CAP_MS, or with `stickyCap: false`
 * as long as any call (awaitCall). A claim of that helper whose session list leaves the parent out withdraws the turn at once
 * (withdrawLostSessions).
 */
export const STICKY_MS = LEASE_IDLE_MS;
export const STICKY_CAP_MS = scaled(15 * 60_000);
/** How long a Task Runner keeps a harness session after its call ended: worker/autocraft.mjs SESSION_TTL_MS, copied here. */
export const HELPER_SESSION_TTL_MS = 3 * 3600_000;
/** A resume is not queued when its parent ended this close to HELPER_SESSION_TTL_MS: it may wait in the queue that long. */
const RESUME_TTL_MARGIN_MS = 15 * 60_000;
/**
 * A claim's session list (Claim.sessions) is read before the claim is sent: a parent that ended less than this before the claim
 * arrived may be missing from it although the runner holds its session, so its follow-up is never withdrawn for that.
 */
const CLAIM_SESSIONS_MARGIN_MS = 60_000;

/**
 * Why a follow-up turn on the session of `parent` (runners.loadSessionParents) should not be queued for `login`'s Task Runner, which
 * could never take it, so the turn starts a fresh session at once; null when it may be. Its parent must have ended done with a harness
 * session, on a runner of `login` whose credential still lives, and recently enough that the runner still keeps the session
 * (HELPER_SESSION_TTL_MS). Pure.
 */
export function resumeRefusal(parent: runners.SessionParent | undefined, login: string, nowMs: number): string | null {
  if (!parent) return "its call is gone";
  if (parent.state !== "done") return `call ${parent.id} did not end with a reply`;
  if (parent.sessionId === null) return `call ${parent.id} kept no harness session`;
  if (parent.userLogin === null || !sameLogin(parent.userLogin, login)) return `call ${parent.id} ran on another login's Task Runner than ${login}`;
  if (parent.tokenId === null || !parent.tokenLive) return `the Task Runner credential that ran call ${parent.id} was removed or expired`;
  if (parent.endedAt === null || nowMs - parent.endedAt > HELPER_SESSION_TTL_MS - RESUME_TTL_MARGIN_MS) return `call ${parent.id} ended too long ago for its Task Runner to keep the session`;
  return null;
}
/** Seconds a helper waits before claiming again when nothing could be taken. */
export const CLAIM_RETRY_S = scaledS(15);
/** The oldest helper version that may run a lease. */
export const REQUIRED_HELPER = "1.2.0";
/**
 * The oldest helper version a lease is steered on: from it on the helper closes stdin after a quiet turn (#928), so a claude that gives
 * no stop reason and holds its result until stdin ends does not wait out the idle limit.
 */
export const STEER_HELPER = "1.16.2";
/** Where interactive calls go (claimOrder): only to the interactive lane, to no claim (the claim's pipeline slots), or, for a helper older than INTERACTIVE_HELPER that has no such lane, to any claim. */
type InteractiveMode = "lane" | "off" | "legacy";
/** Where a claim's bound calls go (claimOrder). */
type BoundCalls = "only" | "with" | "without";
export { RELEASE_SKIP_MS } from "./cands.ts";
/**
 * The skip after a give-back for a local setup failure (Release.setup: a fetch, git or disk error on the helper): such a failure is
 * usually transient, and the releasing runner may be the only one allowed on the repo. At most the call's attempts give-backs get it.
 */
export const SETUP_RETRY_MS = scaled(60_000);
/** A failure this close to a cut lease's time limit, or later, is the cut running out: the run is not the call's fault. */
const CUT_END_MARGIN_MS = 30_000;
/**
 * The most queue time the runner leaves out of a job's deadline and no-progress stop. Helpers run on people's own machines
 * across time zones, so a call may wait out a night with nobody online; past 12 hours the call is unlikely to be taken at all
 * (no eligible helper), and the job is stopped so it no longer holds its item.
 */
export const REMOTE_WAIT_CAP_MS = 12 * 3600_000;
/** The start of the error of a call withdrawn because no Task Runner could take it (takers.ts sweepTakers). */
export const NO_TAKER_PREFIX = "no Task Runner can take calls";
const PROGRESS_MAX = 200;
const REPLY_MAX = 4_000_000;

export type NewCall = {
  promptId: string; promptVersion: string; tier: Tier; effort: string; askedModel: string;
  bundle: Omit<TaskBundle, "callId">; items: ItemRef[]; level: number; maxAttempts: number;
  /** A follow-up turn on the session of this call. */
  parentId?: number;
  /** The repo whose reference documentation the call's reference tools search (when its bundle lists REFERENCE_SERVER). */
  referenceRepo?: string;
  /** Only this user's own Task Runners take the call (a maintainer's conversation turn); a follow-up keeps its parent's. */
  forLogin?: string;
  /**
   * With forLogin: the call runs in one of that user's Task Runner slots and counts toward that runner's own Max calls at once, never in
   * the own lane (Claim.ownLane), which is for short turns; a follow-up keeps its parent's.
   */
  boundSlot?: boolean;
  /**
   * An unbound call that is this user's work: a shared runner takes it first, and this user's own Task Runners take it when no
   * shared runner has room for it now (started.ts poolHasRoom), as for work they started or approved. Ignored with forLogin.
   */
  fallbackLogin?: string;
  /** The workspace whose tools the call uses (src/build/workspace-call.ts). */
  workspaceId?: number;
  /** A discord.* call: repos its data comes from beyond its items (the repo a person files in), for the repos it requires (enqueueCall). */
  dataRepos?: string[];
  /** With forLogin: a turn of a restricted review's run, which that user's restricted Task Runner may lease (src/remote/restricted.ts). */
  restricted?: boolean;
};

/** The domain a call queued now for `promptId` is inserted under (its job's calls), for a caller that declares it with other domains. */
export const enqueueDomain = (promptId: string): string => runners.jobCallsDomain(stepOf(promptId).jobId);

/**
 * Queues a call for the current job and step; a follow-up is offered only to the helper of the parent's lease holder. In a
 * resumed job (src/runner/resuming.ts) it adopts an equal call of the job's earlier run instead: the reply a Task Runner
 * sends, or sent during the restart, lands there.
 */
export async function enqueueCall(db: Db, c: NewCall, nowMs: number = Date.now()): Promise<number> {
  const s = stepOf(c.promptId), q = callQueue(c.promptId);
  const { dataRepos, ...call } = c;
  const repos = c.promptId.startsWith("discord.") ? await privateRepos(db, [...c.items.map((i) => i.repo), ...(q.repo ? [q.repo] : []), ...(dataRepos ?? [])]) : undefined;
  const id = await runners.enqueueCall(db, { ...call, job: { jobId: s.jobId, step: s.step, stage: s.stage, cls: q.cls, repo: q.repo }, ...(repos && { repos }) }, nowMs);
  unitCalled();
  return id;
}

/**
 * enqueueCall for a call bound to a Task Runner login in a session's workspace (runners.enqueueBoundCall): queued, bound to the
 * workspace and noted on task run `runId` in one write, under the job's calls domain and `locks`; refused, queuing nothing, while
 * the run's task does not run, the workspace is not live or another call holds it.
 */
export async function enqueueBoundCall(db: Db, c: Omit<NewCall, "level">, o: { runId: number; locks: readonly string[]; liveStates: readonly string[] }, nowMs: number = Date.now()): ReturnType<typeof runners.enqueueBoundCall> {
  const s = stepOf(c.promptId), q = callQueue(c.promptId);
  const { dataRepos: _, ...call } = c;
  const r = await runners.enqueueBoundCall(db, { ...call, job: { jobId: s.jobId, step: s.step, stage: s.stage, cls: q.cls, repo: q.repo } }, { ...o, locks: [runners.jobCallsDomain(s.jobId), ...o.locks] }, nowMs);
  if ("id" in r) unitCalled();
  return r;
}

/**
 * The repos of `names` a discord.* call requires write permission on: those not known to be public (loadPublicNamesOf: a public
 * tracked repo or a filing-only one). A Discord call reads public GitHub data and the Discord user's own message, so one over public
 * repos alone requires none and any Task Runner with a free Interactive slot may take it; a private repo in its data keeps it with
 * people who may read that repo, as every other call.
 */
async function privateRepos(db: Db, names: readonly string[]): Promise<string[]> {
  const pub = await loadPublicNamesOf(db, names);
  return [...new Set(names.filter((n) => !pub.has(n)))].sort();
}

/** Ends a call that is in one of `states` as failed; true when it did. A leased call's agent run fails with it. */
export async function withdrawCall(db: Db, id: number, reason: string, states: ("queued" | "leased")[] = ["queued", "leased"], nowMs: number = Date.now()): Promise<boolean> {
  const ended = (await runners.withdrawCalls(db, [{ id, reason }], { states, now: nowMs })).length > 0;
  // The caller ended the call itself, so it has read the end: a later park of its job must not find it unread.
  if (ended) await runners.takeReplies(db, [id], nowMs);
  return ended;
}

/**
 * Withdraws the open calls of a job that ended, or of every job (the runner restarted); calls made outside a job are left to
 * their caller, and calls of jobs waiting to resume stay for the resumed run to adopt.
 */
export async function withdrawJobCalls(db: Db, reason: string, jobId?: number): Promise<number> {
  return await runners.withdrawJobCalls(db, reason, jobId);
}

/**
 * The failure backoff of remote calls (registered in src/stages/registry.ts): a lease with no heartbeat for LEASE_IDLE_MS, a
 * lease still preparing too long after the claim, or one running past its time limit plus LEASE_MARGIN_MS goes back to the
 * queue (attempt + 1, up to the prompt's attempts); a call whose caller stopped polling fails. Leases end only while the
 * dashboard serves (liveness.ts). The lost lease counts toward its Task Runner's cool-off. Run by a claim's first try and by the
 * caller's poll for its calls (`id`); old rows go with pruneRemote.
 */
export async function expireLeases(db: Db, nowMs: number = Date.now(), id?: number): Promise<void> {
  await runners.expireLeases(db, { now: nowMs, ...(id !== undefined && { ids: [id] }) });
}

/**
 * Deletes ended calls, finished check relays, lease tombstones, drops and cool-offs that no longer count, the last status of deleted
 * tokens, and review-channel starts and marks past the daily limit's window. The dashboard runs it once a minute.
 */
export async function pruneRemote(db: Db, nowMs: number = Date.now()): Promise<void> {
  await runners.pruneRemote(db, nowMs);
  await pruneReviewStarts(db, nowMs);
  await pruneLiveEvents(db, nowMs);
}

/**
 * The call a lease secret belongs to while its lease is live (a lost lease is ended first), or null. For the per-lease
 * routes: bundle, heartbeat, submit, the task MCP servers and the tarball. The lease lives only while the Task Runner
 * credential that claimed it lives and its login is still a maintainer or operator.
 */
export async function liveLease(db: Db, secret: string | undefined, nowMs: number = Date.now()): Promise<LiveLease | null> {
  return secret ? await runners.loadLiveLease(db, secret, nowMs) : null;
}

/**
 * The call a lease secret was issued for, whether its lease is live or has ended (the tombstones), or null for a secret never
 * issued. The lease routes answer 410 for an ended lease and 401 only for null.
 */
export async function leaseState(db: Db, secret: string | undefined): Promise<{ id: number; live: boolean } | null> {
  return secret ? await runners.loadLeaseState(db, secret) : null;
}

// ---- claims ------------------------------------------------------------------------

export type Caller = { tokenId: number; login: string; role: Role };

/**
 * Who may take a call: a maintainer or operator with write permission on every repo of the call (which covers reading a
 * private one); a call that names no repo goes to operators only, except a discord.* call, whose repos are the private repos its
 * data comes from (enqueueCall): one over public repos alone names none, and any maintainer or operator may take it. A call
 * bound to a user (NewCall.forLogin) goes to that user alone; an item workflow's bound work (takeableBound) also to
 * a person who took it, as claimOrder offers it and the lease checks it (boundTakeAllows).
 */
async function mayTake(caller: Caller, c: Cand, canWrite: (repo: string) => Promise<boolean>): Promise<boolean> {
  if (c.forLogin !== null && !sameLogin(c.forLogin, caller.login) && !runners.takeableBound(c.prompt_id)) return false;
  if (c.restricted === true) return false;
  if (!roleFits(caller.role, c)) return false;
  for (const repo of c.repos) if (!(await canWrite(repo))) return false;
  return true;
}

const HARNESSES: HarnessId[] = ["claude", "codex"];
const short = (v: unknown, max: number): v is string => typeof v === "string" && v.length > 0 && v.length <= max;

/** The claim body, checked; throws HttpError 400 for a malformed one and 409 for a protocol version outside ACCEPTED_PROTOCOLS. */
export function parseClaim(raw: unknown): Claim {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new HttpError(400, "the body must be a Claim object");
  const c = raw as Record<string, unknown>;
  if (typeof c.protocol !== "number" || !ACCEPTED_PROTOCOLS.includes(c.protocol)) throw new HttpError(409, `this server speaks protocol ${ACCEPTED_PROTOCOLS.join(" or ")}; update the helper`);
  const protocol = c.protocol;
  if (!HARNESSES.includes(c.harness as HarnessId)) throw new HttpError(400, `harness must be one of ${HARNESSES.join(", ")}`);
  if (!short(c.helperVersion, 40) || !short(c.harnessVersion, 80)) throw new HttpError(400, "helperVersion and harnessVersion must be short strings");
  if (!c.tiers || typeof c.tiers !== "object" || Array.isArray(c.tiers)) throw new HttpError(400, "tiers must map a tier to a model");
  const tiers: Claim["tiers"] = {};
  for (const [t, m] of Object.entries(c.tiers as Record<string, unknown>)) {
    if (!isTier(t) || !short(m, 100)) throw new HttpError(400, `tier ${t}: a known tier with a model name`);
    tiers[t] = m;
  }
  let efforts: Claim["efforts"];
  if (c.efforts !== undefined) {
    if (!c.efforts || typeof c.efforts !== "object" || Array.isArray(c.efforts) || !Object.entries(c.efforts).every(([t, e]) => isTier(t) && isEffort(e))) throw new HttpError(400, "efforts must map a tier to an effort of the ladder low, medium, high, xhigh, max");
    efforts = c.efforts as Claim["efforts"];
  }
  if (c.sessions !== undefined && (!Array.isArray(c.sessions) || c.sessions.length > 500 || !c.sessions.every((x) => Number.isInteger(x)))) throw new HttpError(400, "sessions must be a list of call ids");
  if (c.root !== undefined && (typeof c.root !== "string" || !validRoot(c.root))) throw new HttpError(400, "root must be an absolute path of plain characters (letters, digits, . _ + @ -) without . or .. components");
  if (typeof c.requestId !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(c.requestId)) throw new HttpError(400, "requestId must be 8 to 64 letters, digits, - or _");
  if (c.fastLane !== undefined && typeof c.fastLane !== "boolean") throw new HttpError(400, "fastLane must be a boolean");
  if (c.ownLane !== undefined && typeof c.ownLane !== "boolean") throw new HttpError(400, "ownLane must be a boolean");
  if (c.interactiveLane !== undefined && typeof c.interactiveLane !== "boolean") throw new HttpError(400, "interactiveLane must be a boolean");
  if (c.interactiveLane === true && (c.fastLane === true || c.ownLane === true || c.withOwnLane === true)) throw new HttpError(400, "interactiveLane excludes the other lanes");
  if (c.withOwnLane !== undefined && typeof c.withOwnLane !== "boolean") throw new HttpError(400, "withOwnLane must be a boolean");
  // Helpers before protocol 6 cannot steer a running call; a field they might send is not read.
  const steer = protocol >= 6 ? c.steer : undefined;
  if (steer !== undefined && typeof steer !== "boolean") throw new HttpError(400, "steer must be a boolean");
  if (c.maxTimeoutSeconds !== undefined && (!Number.isInteger(c.maxTimeoutSeconds) || (c.maxTimeoutSeconds as number) < 1)) throw new HttpError(400, "maxTimeoutSeconds must be whole seconds, at least 1");
  // Protocol 3 helpers know no wait; a field they might send is not read.
  const wait = protocol >= 4 ? c.wait : undefined;
  if (wait !== undefined && (!Number.isInteger(wait) || (wait as number) < 0 || (wait as number) > 30)) throw new HttpError(400, "wait must be whole seconds from 0 to 30");
  return { requestId: c.requestId, ...(c.fastLane === true && { fastLane: true }), ...(c.ownLane === true && { ownLane: true }), ...(c.withOwnLane === true && { withOwnLane: true }), ...(c.interactiveLane === true && { interactiveLane: true }), ...(wait !== undefined && { wait: wait as number }), ...(steer === true && { steer: true }), protocol, helperVersion: c.helperVersion, harness: c.harness as HarnessId, harnessVersion: c.harnessVersion, tiers, ...(efforts && { efforts }), ...(c.sessions !== undefined && { sessions: c.sessions as number[] }), ...(c.root !== undefined && { root: c.root as string }), ...(c.maxTimeoutSeconds !== undefined && { maxTimeoutSeconds: c.maxTimeoutSeconds as number }) };
}

/** One line for the lease: the prompt and its first item. */
function titleOf(promptId: string, refs: ItemRef[]): string {
  if (!refs.length) return promptId;
  return `${promptId} on ${refs[0]!.repo}#${refs[0]!.number}${refs.length > 1 ? ` (+${refs.length - 1})` : ""}`;
}


/**
 * The login's leases as one value that changes whenever one of its helpers takes or ends a call: their count and the newest
 * lease time (a turnover that keeps the count brings a newer lease).
 */
export const leaseTurnover = async (db: Db, login: string): Promise<string> => (await runners.loadLeaseTurnover(db, [login])).get(login.toLowerCase()) ?? "0:";

/**
 * Whether a call is for work `login` started or approved, or names `login` as its fallback (started.ts), bound to a user or not: the
 * ownership test of startedBy, which a restricted Task Runner's claim also checks its owner's bound calls with (restricted.ts).
 */
export const ownsStarted = (s: StartedCalls, r: Pick<Cand, "refs" | "fallbackLogin">, login: string): boolean => s.owners(r.refs, r.fallbackLogin).has(login.toLowerCase());

/** Whether the queued call is for work the caller started or approved, or names the caller as its fallback (started.ts): never a call bound to a user. */
const startedBy = (s: StartedCalls, r: Cand, login: string): boolean => r.forLogin === null && ownsStarted(s, r, login);

/** What the claim order reads of the caller: Manual only, skipped tasks, item filter; whose calls are whose; whose picks count; the runners (`view`). */
/** `pickRunners`: the login's runner tokens whose status is fresh and that are not cooling off (the runners a pick of the login counts for). */
type OrderReads = { manual: boolean; skip: ReadonlySet<string>; items: ItemFilter; started: StartedCalls; pickers: ReadonlySet<string>; pickRunners: ReadonlySet<number>; view: RemoteView };
const orderReadsOf = (v: RemoteView, login: string): OrderReads => {
  const set = settingsOf(v.snapshot, login), key = login.toLowerCase();
  const pickRunners = new Set(v.snapshot.runners.filter((r) => r.login.toLowerCase() === key && r.reportedAt !== null && r.reportedAt >= v.now - runners.STATUS_FRESH_MS && !v.snapshot.cooled.has(r.tokenId)).map((r) => r.tokenId));
  return { manual: set.manualOnly, skip: skipsIn(set.skipTasks), items: itemFilterIn(v.snapshot, login), started: startedOf(v), pickers: runners.pickerLoginsOf(v.snapshot, v.now), pickRunners, view: v };
};

/**
 * The queued calls a claim could take in the order it takes them, before eligibility: follow-up turns of the sessions its
 * helper holds first, then calls bound to the caller, then calls for work a person started or approved or that names a person as
 * its fallback (started.ts) in queue order, then the user's own live picks (picks.ts) oldest first, then the model queue's order
 * without other users' live picks. A started call is the caller's here when its settings take it as automatic work (a shared
 * runner: not Manual only, its tiers, repos, tasks and items), or when it is the caller's own started work and the caller picked it
 * or no shared runner would take it now (started.ts poolHasRoom; for an interactive call another user's Interactive slot,
 * interactivePoolHasRoom; room unused for POOL_ROOM_WAIT_MS counts as none); the caller's own started work goes by no repo, task,
 * item choice or Manual only. A call whose fallback is the caller goes on the same terms with the caller's bound calls, never on
 * their Interactive slots. Every repo a queue-order call names must be in the repo set; picks do not go by it, nor by the user's tasks
 * (my-tasks.ts) and items (task-items.ts). Calls bound to another user are not offered. `bound` says where the caller's bound
 * calls and their follow-ups go: an own-lane claim (Claim.ownLane) gets only them ("only"), the slots of a Task Runner that has
 * an own lane (Claim.withOwnLane) none of them ("without"), and other Task Runners' slots take them with the rest ("with").
 * Bound calls that run in a slot (NewCall.boundSlot) and their follow-ups go with the slots' calls. A fast-lane claim gets only
 * what fastLaneFits. A Manual only user gets no calls from the queue's order. A Discord call goes to a shared runner first: a caller
 * whose settings do not take everything passes it over for DISCORD_SHARED_FIRST_MS while another user's shared runner has a free
 * Interactive slot that would claim it. The ids of the caller's picks of calls it released
 * or whose role rules it no longer fits go to `unpick`. Pure.
 */
function claimOrder(q: ReturnType<typeof orderedOf>, reads: OrderReads, caller: Caller, tiers: ReadonlySet<Tier>, repos: ReadonlySet<string> | null, sessionIds: readonly number[], nowMs: number, o: { fastLane?: boolean; bound?: BoundCalls; lane?: InteractiveMode; unpick?: number[] } = {}): Cand[] {
  const fallbacks = new Set<number>();
  const all = claimOrderAll(q, reads, caller, tiers, repos, sessionIds, nowMs, o.fastLane ?? false, o.bound ?? "with", o.unpick ?? [], fallbacks);
  const lane = o.lane ?? "off";
  // A call taken as the caller's own fallback runs beside the slots or in them, never on the caller's Interactive slots.
  return lane === "legacy" ? all : all.filter((r) => (lane === "lane" ? interactive(r) && !fallbacks.has(r.id) : !interactive(r) || fallbacks.has(r.id)));
}

function claimOrderAll(q: ReturnType<typeof orderedOf>, reads: OrderReads, caller: Caller, tiers: ReadonlySet<Tier>, repos: ReadonlySet<string> | null, sessionIds: readonly number[], nowMs: number, fastLane: boolean, bound: BoundCalls, unpick: number[], fallbacks: Set<number>): Cand[] {
  const { manual, skip, items, started, pickers, view } = reads;
  const login = caller.login.toLowerCase();
  const live = (r: Cand): boolean => r.seen_at >= nowMs - CALLER_STALE_MS;
  const released = (r: Cand): boolean => r.refusedToken === caller.tokenId || skipsRunner(releaseSkip(r, nowMs), caller);
  // A pick ends when the caller's runner may not take the call and no other runner of the caller's may: a login-wide skip (rows of
  // before the runner token), or this runner's skip or refusal while it is the login's only runner the pick counts for.
  const otherRunner = [...reads.pickRunners].some((t) => t !== caller.tokenId);
  const pickEnds = (r: Cand): boolean => released(r) && (!otherRunner || releaseSkip(r, nowMs)?.tokenId === null);
  const fits = (r: Cand): boolean => live(r) && !released(r) && tiers.has(r.tier) && (!repos || r.repos.every((x) => repos.has(x)));
  const fast = (r: Cand): boolean => !fastLane || fastLaneFits(r);
  const sessions = new Set(sessionIds);
  // A follow-up goes with the session that holds its parent, by no repo choice: the parent already passed the caller's rules
  // (a started item's call bypasses My repos, and its fix turn must too).
  const allFollowUps = q.followUps.filter((r) => sessions.has(r.parent_id!) && sameLogin(r.sticky_login, caller.login) && live(r) && !released(r) && tiers.has(r.tier) && !r.restricted);
  // The caller's own picks count for it; other pickers' while they can take them.
  const counts = (r: Cand): boolean => pickCounts(r, nowMs, (who) => who === login || pickers.has(who));
  const picker = (r: Cand): string | null => (r.pickedBy !== null && counts(r) ? r.pickedBy : null);
  // Whether a shared runner would take the call now (started.ts poolHasRoom; for an interactive call another user's Interactive
  // slot, interactivePoolHasRoom). Past POOL_ROOM_WAIT_MS in the queue the room it reports counts as none: something kept every
  // such runner from claiming it, and the person's own runner takes it (registry CORE_TIMERS "Shared runner room wait").
  const room = (r: Cand): boolean => nowMs - (r.queuedSince ?? r.since) < scaled(POOL_ROOM_WAIT_MS)
    && (interactive(r) ? interactivePoolHasRoom(view, r, login, picker(r)) : poolHasRoom(view, r, { exceptToken: caller.tokenId, picker: picker(r) }));
  // Calls bound to the caller (a maintainer's own conversation turn) next, oldest first: like picks, they go by no repo, task or item choice.
  // With them a call whose fallback is the caller (NewCall.fallbackLogin: the reading of their message, the check of their turn)
  // when they picked it, or nobody did and no shared runner has room for it: in the own lane where the runner has one, outside every limit.
  const fallback = (r: Cand): boolean => r.forLogin === null && r.fallbackLogin === login && (picker(r) === login || (picker(r) === null && !room(r)));
  // A restricted review's call is its restricted Task Runner's alone (claimRestricted, src/remote/restricted.ts), never an ordinary runner's of the same login.
  const own = q.ordered.filter((r) => (r.forLogin === login || fallback(r)) && live(r) && !released(r) && tiers.has(r.tier) && fast(r) && !r.restricted);
  for (const r of own) if (r.forLogin === null) fallbacks.add(r.id);
  if (bound === "only") return [...allFollowUps.filter((r) => r.forLogin === login && !r.boundSlot), ...own.filter((r) => !r.boundSlot)];
  const followUps = bound === "without" ? allFollowUps.filter((r) => r.forLogin === null || r.boundSlot) : allFollowUps;
  const ownHere = bound === "with" ? own : own.filter((r) => r.boundSlot);
  // A call the caller takes from the queue's order as automatic work: its settings take it (a shared runner for it). Never the
  // caller's own question to the model: that goes to another user's Interactive slot, or to the caller as its fallback (above).
  // A Discord call goes to a shared runner's Interactive slot first: a caller whose settings do not take everything passes it over
  // for DISCORD_SHARED_FIRST_MS while another user's shared runner has a free Interactive slot that would claim it.
  const everything = takesEverything(settingsOf(view.snapshot, caller.login));
  const yields = (r: Cand): boolean => !everything && r.prompt_id.startsWith("discord.") && interactive(r)
    && nowMs - (r.queuedSince ?? r.since) < scaled(DISCORD_SHARED_FIRST_MS) && interactivePoolHasRoom(view, r, login, picker(r), { shared: true });
  const shares = (r: Cand): boolean => !manual && r.forLogin === null && fits(r) && !skip.has(taskOfStep(r.step)) && itemsFit(items, r)
    && !(interactive(r) && r.fallbackLogin === login) && !yields(r);
  const startedWork = (r: Cand): boolean => r.forLogin === null && started.owners(r.refs, r.fallbackLogin).size > 0;
  // Started work comes next, in queue order (started.ts): on a shared runner every person's, ahead of automatic work; the caller's
  // own also when they picked it or no shared runner has room for it, by no repo, task, item choice or Manual only, in a slot that
  // counts toward that runner's own Max calls at once. Another user's pick that counts keeps the call with its picker.
  const startedHere = q.ordered.filter((r) => startedWork(r) && !fallbacks.has(r.id) && live(r) && !released(r) && tiers.has(r.tier) && fast(r)
    && !(picker(r) !== null && !(picker(r) === login && startedBy(started, r, login)))
    && (shares(r) || (startedBy(started, r, login) && (picker(r) === login || !room(r)))));
  const mine: Cand[] = [];
  for (const r of q.ordered) {
    if (r.forLogin !== null || r.pickedBy !== login || startedBy(started, r, login) || !counts(r)) continue;
    if (pickEnds(r) || !roleFits(caller.role, r)) unpick.push(r.id);
    else if (released(r)) continue;
    else if (live(r) && tiers.has(r.tier) && fast(r)) mine.push(r);
  }
  mine.sort((a, b) => a.pickedAt! - b.pickedAt! || a.id - b.id);
  if (manual) return [...followUps, ...ownHere, ...startedHere, ...mine];
  return [...followUps, ...ownHere, ...startedHere, ...mine, ...q.ordered.filter((r) => !startedWork(r) && shares(r) && !(r.pickedBy !== null && counts(r)) && fast(r))];
}

/** The logins (lowercase) whose picks count now. */
export async function pickerLogins(db: Db, nowMs: number): Promise<Set<string>> {
  return runners.pickerLoginsOf(await runners.loadRunnerSnapshot(db, nowMs), nowMs);
}

/** Ends a queued call's pick (only `login`'s, when given); true when one ended. */
export async function clearPick(db: Db, id: number, login?: string): Promise<boolean> {
  return await runners.clearPicks(db, [id], login) === 1;
}

/** Memoises the caller's write permission per repo; a failed lookup counts as no permission. */
const memoWrite = (canWrite: (repo: string) => Promise<boolean>): ((repo: string) => Promise<boolean>) => {
  const memo = new Map<string, Promise<boolean>>();
  return (repo) => {
    let p = memo.get(repo);
    if (!p) memo.set(repo, (p = canWrite(repo).catch(() => false)));
    return p;
  };
};

/** What a claim decides on (runners.loadClaim) with the accepted models, in one wave. */
async function claimReads(db: Db, caller: Caller, nowMs: number, requestId?: string): Promise<{ facts: ClaimFacts; queue: QueueSnapshot; snapshot: RunnerSnapshot; accepted: Record<Tier, string[]>; floors: Partial<Record<Tier, Effort>> }> {
  const [claim, models] = await db.together(() => Promise.all([runners.loadClaim(db, caller, { now: nowMs, ...(requestId !== undefined && { requestId }) }), setting(db, REMOTE_MODELS_KEY)]));
  return { ...claim, ...modelsOf(models) };
}

/** The queue in order and the view of the runners, of one claim's reads. */
const claimView = (x: Awaited<ReturnType<typeof claimReads>>, nowMs: number): { q: ReturnType<typeof orderedOf>; view: RemoteView } =>
  ({ q: orderedOf(x.queue, nowMs), view: { now: nowMs, snapshot: x.snapshot, accepted: x.accepted, floors: x.floors } });

/** The tiers a claim's models serve: of an accepted family and at the minimum effort. */
const claimTiers = (claim: Pick<Claim, "tiers" | "efforts" | "harness">, accepted: Record<Tier, string[]>, floors: Partial<Record<Tier, Effort>>): Set<Tier> =>
  new Set((Object.keys(claim.tiers) as Tier[]).filter((t) => familyOf(claim.tiers[t]!, accepted[t]) !== null && meetsEffort(claim.efforts?.[t], floors[t], claim.harness)));

/** How many queued calls the caller could claim now (same filters and eligibility as claimCall, nothing is leased), for a session's next_task. Follow-ups of a helper's own sessions are not counted. */
export async function claimableCalls(db: Db, caller: Caller, opts: { tiers?: readonly Tier[]; models?: Partial<Record<Tier, string>> }, canWrite: (repo: string) => Promise<boolean>, nowMs: number = Date.now()): Promise<number> {
  await expireLeases(db, nowMs);
  const x = await claimReads(db, caller, nowMs);
  const set = x.facts.settings;
  if (x.facts.cooled !== null) return 0;
  if (x.facts.leased >= x.facts.maxCalls) return 0;
  // A tier counts when the model the helper would use for it is of an accepted family; without a model, when the tier accepts any.
  const tiers = new Set((opts.tiers ?? TIERS).filter((t) => x.accepted[t].length > 0 && (opts.models?.[t] === undefined || familyOf(opts.models[t]!, x.accepted[t]) !== null)));
  const w = claimView(x, nowMs);
  const can = memoWrite(canWrite);
  let n = 0;
  for (const r of claimOrder(w.q, orderReadsOf(w.view, caller.login), caller, tiers, claimReposOf(set.repos), [], nowMs)) if (await mayTake(caller, r, can)) n++;
  return n;
}

/** The state of a call this login holds or held (by its lease id); null for an unknown call and for another login's. */
export async function callStatus(db: Db, id: number, login: string): Promise<{ id: number; state: runners.CallState; error: string | null; title: string } | null> {
  const r = (await runners.loadCalls(db, [id])).get(id);
  if (!r || !sameLogin(r.userLogin, login)) return null;
  return { id: r.id, state: r.state, error: r.error, title: titleOf(r.promptId, r.items) };
}

/**
 * Claim replies by agent token and request id, for CLAIM_ID_TTL_S: a repeated claim (its reply was lost) gets the same reply,
 * the same lease with the same secret included. Kept in the memory of the dashboard process, the only one that serves
 * claims, so the secret is never stored; the promise is kept from the start, so a repeat that arrives while the first is
 * still being answered waits for it.
 */
const claimReplies = new Map<string, { at: number; reply: Promise<ClaimReply>; ticket?: Ticket }>();

/**
 * Gives the caller the first queued call it may take (claimOrder), filtered by eligibility. `canWrite` reads the caller's live
 * write permission on a repo. The reply carries the user's reserve either way. A claim repeated with the same request id
 * gets the first one's reply. While the runner's leases are at its "Max calls at once" (max-calls.ts), only a follow-up
 * of its own sessions is leased, one past the limit at most, so a session can finish; otherwise the reply says why. A follow-up
 * of a session the helper's whole session list leaves out is withdrawn for a fresh session (withdrawLostSessions). With `hold`,
 * a protocol 4 claim that finds nothing and has no reason to give waits for a call up to its `wait` (claim-wait.ts).
 */
export function claimCall(db: Db, caller: Caller, claim: Claim, canWrite: (repo: string) => Promise<boolean>, nowMs: number = Date.now(), hold?: Hold, o: ClaimOptions = {}): Promise<ClaimReply> {
  void o;
  // Entries are in claim order, so the expired ones come first.
  for (const [k, v] of claimReplies) { if (v.at >= nowMs - scaled(CLAIM_ID_TTL_S * 1000)) break; claimReplies.delete(k); }
  const key = `${caller.tokenId}:${claim.requestId}`;
  const seen = claimReplies.get(key);
  if (seen) {
    if (hold) seen.ticket?.attach(hold.signal);
    return seen.reply;
  }
  // Protocol 3 helpers send no wait (parseClaim); their claims are answered at once.
  const ms = hold && claim.protocol >= 4 ? holdMs(claim.wait) : 0;
  const ticket = hold && ms > 0 ? new Ticket(hold.signal) : undefined;
  // An own-lane claim's reply says the lane was honoured: a server without it ignores the field and would offer any call.
  const reply = claimNew(db, caller, claim, canWrite, nowMs, hold && ticket ? { ...hold, ms, ticket } : undefined).then((r): ClaimReply => (claim.ownLane && !claim.interactiveLane ? { ...r, ownLane: true } : r));
  claimReplies.set(key, { at: nowMs, reply, ticket });
  reply.catch(() => { if (claimReplies.get(key)?.reply === reply) claimReplies.delete(key); });
  // Every request for a held claim left before its reply: a retry with the same id claims afresh. A lease already given stays
  // remembered, so the retry gets it.
  if (ticket) ticket.onGone = () => void reply.then((r) => { if (!r.lease && claimReplies.get(key)?.reply === reply) claimReplies.delete(key); }, () => {});
  return reply;
}

/**
 * How a claim may wait (claim-wait.ts): `signal` aborts when the request's connection closes before its reply; `blocked` says
 * the claim has a reason to give outside its tries (a write permission GitHub could not confirm), so it is answered at once.
 * `waits.closed` (shutting down) answers at once too.
 */
export type Hold = { waits: ClaimWaits; signal: AbortSignal; blocked: () => boolean };

/** `userLocalOnly`: the claim route's flag from when Claude calls could also run on this host; every call is a Task Runner call, so it changes nothing. */
export type ClaimOptions = { userLocalOnly?: boolean };

async function claimNew(db: Db, caller: Caller, claim: Claim, canWrite: (repo: string) => Promise<boolean>, nowMs: number, hold: (Hold & { ms: number; ticket: Ticket }) | undefined): Promise<ClaimReply> {
  const c = await prepareClaim(db, caller, claim, canWrite, nowMs);
  if ("reply" in c) return c.reply;
  const live = hold ? () => !hold.ticket.gone && !hold.waits.closed : () => true;
  // Every reply carries the runner's Max calls at once as the latest try read it: the helper runs up to that many calls. Set on the
  // reply itself, which keeps how long it was held (claim-wait.ts heldMsOf).
  const answer = async (r: ClaimReply): Promise<ClaimReply> => Object.assign(r, { maxCalls: await c.maxCalls(nowMs) }, claim.interactiveLane ? { interactiveSlots: c.slots() } : {});
  const first = await c.attempt(nowMs, { quick: false, live });
  if (first) return await answer(first);
  await c.idle(nowMs);
  if (!hold || hold.waits.closed || hold.ticket.gone || hold.blocked()) return await answer(await c.empty(nowMs, false));
  return await answer(await hold.waits.hold(hold.ticket, nowMs + hold.ms, { ...c, blocked: hold.blocked }));
}


/**
 * The once-per-claim part of a claim: the helper's version, and a lease of a repeated claim the dashboard no longer remembers.
 * Returns a reply when the claim is answered here, else its tries. A full try reads one wave (claimReads: role, cool-off,
 * settings, lease counts, and the queue and the runner snapshot where they are not cached), orders the queue in memory, and leases the first eligible call in one short transaction (runners.leaseCall); it gives null when there is
 * nothing to take and no reason to give.
 */
async function prepareClaim(db: Db, caller: Caller, claim: Claim, canWrite: (repo: string) => Promise<boolean>, nowMs: number):
  Promise<{ reply: ClaimReply } | { attempt: ClaimTry; idle: (nowMs: number) => Promise<void>; empty: (nowMs: number, held: boolean) => Promise<EmptyReply>; slots: () => number; maxCalls: (nowMs: number) => Promise<number> }> {
  if (olderVersion(claim.helperVersion, REQUIRED_HELPER)) throw new HttpError(409, `helper ${claim.helperVersion} is older than ${REQUIRED_HELPER}, the oldest this server accepts; download the current helper from ${ROUTES.helper}`);
  // The first try's wave carries the repeat's orphan lease and the expiry's lost and gone calls. A repeat the dashboard no
  // longer remembers (it restarted in between): the lease the first claim took cannot be given out again, as only its secret's
  // hash is stored, so it goes back to the queue unused and this claim is answered afresh.
  let pending: Awaited<ReturnType<typeof claimReads>> | null = await claimReads(db, caller, nowMs, claim.requestId);
  const { orphan } = pending.facts;
  if (orphan) {
    await runners.returnOrphanLease(db, orphan, nowMs);
    await runners.expireLeases(db, { now: nowMs });
    pending = null;
  } else if (pending.facts.lost.length || pending.facts.gone.length) {
    await runners.expireLeases(db, { now: nowMs, facts: pending.facts });
    pending = null;
  }
  const fast = claim.fastLane === true, own = claim.ownLane === true, lane = claim.interactiveLane === true;
  const mode: InteractiveMode = lane ? "lane" : olderVersion(claim.helperVersion, INTERACTIVE_HELPER) ? "legacy" : "off";
  const bound: BoundCalls = own ? "only" : claim.withOwnLane === true ? "without" : "with";
  const login = caller.login.toLowerCase();
  // What the latest full try took, for a quick try's look at the queue.
  let tiers = new Set<Tier>(), repos: ReadonlySet<string> | null = null, accepted: Record<Tier, string[]> | null = null, floors: Partial<Record<Tier, Effort>> = {};
  // The user's settings as the latest full try read them, and when.
  let last: { at: number; reserve: Reserve; slots: number; maxCalls: number } | null = null;
  // Calls the latest try could have taken but for their time limit (Claim.maxTimeoutSeconds): the claim then counts as no
  // idle helper's, so other runners do not pass over those calls for it, and its empty reply says why.
  let tooLong = 0;
  // Workspace calls the latest try left because the helper is older than WORKSPACE_HELPER; they stay queued for other runners.
  let oldHelper = 0;
  const attempt: ClaimTry = async (now, { quick, live }) => {
    // A quick try with nothing to take changes nothing; the full tries, at least every RETRY_MS, check the credential as well.
    if (quick && accepted) {
      const [queue, snapshot] = await db.together(() => Promise.all([runners.loadQueue(db, now), runners.loadRunnerSnapshot(db, now)]));
      const v: RemoteView = { now, snapshot, accepted, floors };
      if (!claimOrder(orderedOf(queue, now), orderReadsOf(v, login), caller, tiers, repos, claim.sessions ?? [], now, { fastLane: fast, bound, lane: mode }).length) return null;
    }
    tooLong = 0;
    oldHelper = 0;
    const x = (now === nowMs && pending) || await claimReads(db, caller, now);
    pending = null;
    const f = x.facts, set = f.settings;
    const slots = lane ? slotsOf(set, caller.role) : 0;
    last = { at: now, reserve: set.reserve, slots, maxCalls: f.maxCalls };
    // A held claim outlives the route's credential check: a credential removed, expired or demoted meanwhile ends the hold untaken.
    if (f.role !== caller.role) return { lease: null, retryAfter: CLAIM_RETRY_S, reason: "this Task Runner credential was removed or its user's role changed", reserve: set.reserve };
    accepted = x.accepted;
    floors = x.floors;
    const w = claimView(x, now);
    await noteLoginRoom(db, caller, claim, w.view, nowMs, now);
    // The first try's session list is the helper's whole one only without a path root (a macOS claim lists one slot's) and outside
    // the interactive lane.
    if (now === nowMs && claim.sessions !== undefined && claim.root === undefined && !lane) await withdrawLostSessions(db, caller, claim.sessions, w.q.followUps, nowMs);
    const reads = orderReadsOf(w.view, login);
    const cooled = f.cooled;
    // A cool-off holds back every call but those for work the user started or approved (started.ts), which a slot or the fast
    // lane still takes while one is queued; the claim is then asked again soon instead of at the cool-off's end.
    const coolStarted = cooled !== null && !own && !lane && w.q.all.some((r) => r.seen_at >= now - CALLER_STALE_MS && startedBy(reads.started, r, login));
    const coolReply = (c: NonNullable<typeof cooled>): ClaimReply => {
      const left = Math.ceil((c.until - now) / 1000);
      return { lease: null, retryAfter: coolStarted ? Math.min(CLAIM_RETRY_S, left) : left, reason: c.reason, until: c.until, reserve: set.reserve };
    };
    if (cooled && !coolStarted) return coolReply(cooled);
    tiers = claimTiers(claim, x.accepted, x.floors);
    if (!tiers.size && cooled) return coolReply(cooled);
    if (!tiers.size) throw new HttpError(400, `no tier of the claim has an accepted model at the minimum effort; accepted: ${(Object.keys(x.accepted) as Tier[]).map((t) => `${t} ${x.accepted[t].join("/")}${x.floors[t] ? ` at effort ${x.floors[t]} or higher` : ""}`).join(", ")}`);
    const can = memoWrite(canWrite);
    repos = claimReposOf(set.repos);
    const max = f.maxCalls;
    // An interactive-lane claim is bounded by the user's Interactive slots alone; Max calls at once and the pipeline slots do not apply to it.
    if (lane && !slots) return { lease: null, retryAfter: CLAIM_RETRY_S, reason: "your Interactive slots are 0 (Connect page, My settings)", reserve: set.reserve };
    const full = !lane && f.leased >= max;
    let limited = full && !own;
    // The caller's picks of calls it may no longer take end: they would hold the calls from every other user.
    const unpick: number[] = [];
    const order = claimOrder(w.q, reads, caller, tiers, repos, claim.sessions ?? [], now, { fastLane: fast, bound, lane: mode, unpick });
    const lease = async (): Promise<ClaimReply | null | undefined> => {
      for (const r of order) {
        const started = startedBy(reads.started, r, login);
        // A call bound to another person reaches here only as their workflow's work the caller took (claimOrder).
        const took = r.forLogin !== null && !sameLogin(r.forLogin, login);
        if (cooled && !started) continue;
        // Only follow-ups of the helper's own sessions carry a parent here (claimOrder). The own lane's calls count toward no
        // calls at once: it takes them at the limit too, with no limit of its own. An older helper runs them in a slot, as any call.
        if (full && r.parent_id === null && !own) continue;
        if (!(await mayTake(caller, r, can))) {
          if (r.pickedBy === login) unpick.push(r.id);
          continue;
        }
        // The room counts from the claim's arrival: the time it was held is gone from the helper's login too.
        const room = claim.maxTimeoutSeconds === undefined ? null : claim.maxTimeoutSeconds * 1000 - (now - nowMs);
        const cut = room !== null && r.timeoutMs > room;
        if (cut && room < LOGIN_CUT_MIN_MS) { tooLong++; continue; }
        const got = await leaseOne(db, caller, claim, r, cut ? Math.floor(room / 1000) * 1000 : null, {
          perRunner: lane || own ? null : r.parent_id !== null ? max + 1 : max, interactive: lane ? slots : null,
        }, started, started || took ? tierTokens(w.view, r.tier) : null, !fast && !own && !lane && f.idle, live);
        // The client left, or shutdown answered the claim: nothing is leased to nobody.
        if (got === "gone") return null;
        if (got === "old") { oldHelper++; continue; }
        if (got === "limit") {
          limited = true;
          continue;
        }
        if (!got) continue;
        return { lease: got, reserve: set.reserve };
      }
      return undefined;
    };
    const got = await lease();
    if (unpick.length) await runners.clearPicks(db, [...new Set(unpick)]);
    if (got !== undefined) return got;
    if (cooled) return coolReply(cooled);
    if (limited && lane) return { lease: null, retryAfter: CLAIM_RETRY_S, reason: `your helpers hold ${slots} interactive calls, your Interactive slots (Connect page, My settings)`, reserve: set.reserve };
    if (limited) return { lease: null, retryAfter: CLAIM_RETRY_S, reason: `this Task Runner runs ${max} calls, its Max calls at once (Connect page)`, reserve: set.reserve };
    return null;
  };
  return {
    attempt,
    // An idle helper, with the tiers it takes. The fast lane and the own lane say
    // nothing about the helper's other slots.
    // A claim that left calls for want of login room is no idle helper's (its renewal is recorded by noteLoginRoom).
    idle: async (now) => {
      if (!tooLong && !fast && !own && !oldHelper) await runners.markHelperIdle(db, caller, { now, tiers: [...tiers] });
    },
    empty: async (now, held) => ({ lease: null, retryAfter: held ? scaledS(1) : CLAIM_RETRY_S, reserve: last?.at === now ? last.reserve : settingsOf(await runners.loadRunnerSnapshot(db, now), login).reserve,
      ...(!tooLong && oldHelper && { reason: `${oldHelper} queued workspace call${oldHelper === 1 ? "" : "s"} need a helper of ${WORKSPACE_HELPER} or newer, this one is ${claim.helperVersion}: update the Task Runner` }),
      ...(tooLong && { reason: `${tooLong} queued call${tooLong === 1 ? " needs" : "s need"} more time than the ${Math.max(0, Math.floor((claim.maxTimeoutSeconds! * 1000 - (now - nowMs)) / 60_000))} min this Task Runner's harness login has before its refresh` }) }),
    slots: () => last?.slots ?? 0,
    maxCalls: async (now) => last?.maxCalls ?? (await runners.loadClaimFacts(db, caller, { now })).maxCalls,
  };
}

/**
 * Records when the caller's harness login renews, from the room its claim names (Claim.maxTimeoutSeconds, counted from the claim's
 * arrival at `nowMs`): while that room is under LOGIN_CUT_MIN_MS the runner takes no longer call before the refresh, so the
 * renewal is known from its first claim inside that window, not only once a longer call was left; a claim with the room again
 * ends it. A change between waiting and not re-checks the items that wait on the runner (core-events.ts), which route core tasks
 * past it meanwhile. Claude Code refreshes a login only in its last minutes (worker/autocraft.mjs CLAUDE_REFRESH_WINDOW_MS), so
 * the runner cannot renew earlier.
 */
async function noteLoginRoom(db: Db, caller: Caller, claim: Claim, v: RemoteView, nowMs: number, now: number): Promise<void> {
  const row = v.snapshot.runners.find((h) => h.tokenId === caller.tokenId);
  if (!row) return;
  const room = claim.maxTimeoutSeconds === undefined ? null : claim.maxTimeoutSeconds * 1000 - (now - nowMs);
  const at = room !== null && room < LOGIN_CUT_MIN_MS ? nowMs + claim.maxTimeoutSeconds! * 1000 + LOGIN_ROOM_SLACK_MS : null;
  const was = row.loginRenewsAt ?? null;
  if (at === null ? was === null : was !== null && Math.abs(was - at) < RENEWAL_SAME_MS) return;
  await runners.markLoginRenewal(db, caller.tokenId, at);
  if ((was !== null && was > now) !== (at !== null)) await runnerChanged(db, caller.login);
}

/**
 * Withdraws, as a fallback to a fresh session (SESSION_FALLBACK_PREFIX), the queued follow-ups the claiming helper would hold the
 * session of but whose parent its whole session list (`sessionIds`, Claim.sessions) leaves out: the helper dropped the session
 * (HELPER_SESSION_TTL_MS, a cleared cache) and can never take them. Only follow-ups queued before the claim arrived at `nowMs`,
 * whose parent ran on the caller's own credential and ended at least CLAIM_SESSIONS_MARGIN_MS before; the parents are read only
 * when such a follow-up is queued.
 */
async function withdrawLostSessions(db: Db, caller: Caller, sessionIds: readonly number[], followUps: readonly Cand[], nowMs: number): Promise<void> {
  const held = new Set(sessionIds);
  const missing = followUps.filter((r) => r.parent_id !== null && !held.has(r.parent_id) && sameLogin(r.sticky_login, caller.login) && r.seen_at >= nowMs - CALLER_STALE_MS && r.since < nowMs);
  if (!missing.length) return;
  const parents = await runners.loadSessionParents(db, [...new Set(missing.map((r) => r.parent_id!))], nowMs);
  const lost = missing.filter((r) => {
    const p = parents.get(r.parent_id!);
    return p !== undefined && p.tokenId === caller.tokenId && p.endedAt !== null && p.endedAt <= nowMs - CLAIM_SESSIONS_MARGIN_MS;
  });
  if (lost.length) await runners.withdrawCalls(db, lost.map((r) => ({ id: r.id, reason: `${runners.SESSION_FALLBACK_PREFIX}the Task Runner no longer holds the session of call ${r.parent_id}` })), { states: ["queued"], now: nowMs });
}

/** Two renewal times this close are one renewal: a later claim of the same login names its room a little differently. */
const RENEWAL_SAME_MS = 60_000;

/**
 * Leases call `r` to the caller (runners.leaseCall: one transaction under the login's lease lock, every condition in its
 * compare-and-set). The run's stored prompt is built before: scrubbing and compressing a large prompt takes milliseconds. A
 * call whose bundle lists the workspace server goes only to the claude harness, with the resume note of its workspace. `started`: work
 * the caller started, approved or took (started.ts); `tiered`: for that work or a call bound to another person, the credentials that
 * serve its tier (started.ts tierTokens); null for other work.
 */
async function leaseOne(db: Db, caller: Caller, claim: Claim, r: Cand, timeoutMs: number | null, caps: { perRunner: number | null; interactive: number | null }, started: boolean, tiered: readonly number[] | null, clearIdle: boolean, live: () => boolean, restricted = false): Promise<Extract<ClaimReply, { lease: object }>["lease"] | "limit" | "gone" | "old" | null> {
  const source = await runners.loadLeaseSource(db, r.id);
  if (!source) return null;
  const bundle = JSON.parse(source.bundle) as Omit<TaskBundle, "callId">;
  // A workspace session runs only in Claude Code with its own tools off; another harness would keep a shell of its own.
  const workspace = bundle.mcpServers.includes(WORKSPACE_SERVER);
  if (workspace && claim.harness !== "claude") return null;
  if (workspace && olderVersion(claim.helperVersion, WORKSPACE_HELPER)) return "old";
  // Its prompt tells a session after a lost lease that the workspace keeps the earlier session's work; stored with the lease.
  const base = source.baseStdin ?? bundle.stdin;
  const stdin = workspace ? await resumePrompt(db, r.id, base) : bundle.stdin;
  const rewritten = stdin !== bundle.stdin;
  bundle.stdin = stdin;
  const prompt = packPrompt(joinParts(forHarness(bundle, claim.harness, claim.root ?? "", claim.harnessVersion)));
  const l = await runners.leaseCall(db, {
    id: r.id, caller: { tokenId: caller.tokenId, login: caller.login, role: caller.role, claimId: claim.requestId },
    claim: { harness: claim.harness, harnessVersion: claim.harnessVersion, root: claim.root ?? null, requestId: claim.requestId, ownLane: claim.ownLane === true, steer: steerable(claim, bundle) && SETTINGS.callSteering.read(await setting(db, SETTINGS.callSteering.name)) },
    model: claim.tiers[r.tier]!, now: Date.now(), caps, started, ...(tiered && { tierTokens: tiered }), clearIdle, timeoutMs, source, prompt, rewrite: rewritten ? { bundle: JSON.stringify(bundle), baseStdin: base } : null, live,
    ...(restricted && { restricted: true }),
  });
  if (l === null || l === "limit" || l === "gone") return l;
  return { id: l.id, secret: l.secret, title: titleOf(source.promptId, source.items), requiredHelper: REQUIRED_HELPER };
}

/**
 * Leases call `r` to a restricted Task Runner (src/remote/restricted.ts claimRestricted, which checked the call): only while the call
 * is a restricted review's and bound to the caller (the lease statement checks both), within `perRunner` leases, never steered.
 * `timeoutMs`: the time limit the lease is cut to (the room the runner's harness login has, as leaseOne), null for the call's own.
 */
export async function leaseRestricted(db: Db, caller: { tokenId: number; login: string }, claim: Claim, r: Cand, perRunner: number, timeoutMs: number | null = null): Promise<Extract<ClaimReply, { lease: object }>["lease"] | "limit" | "gone" | "old" | null> {
  const { steer: _steer, ...unsteered } = claim;
  return await leaseOne(db, { tokenId: caller.tokenId, login: caller.login, role: "viewer" }, unsteered, r, timeoutMs, { perRunner, interactive: null }, false, null, false, () => true, true);
}

/**
 * Whether a lease of this bundle to this claim can be steered: a protocol 6 claim that says it steers (parseClaim reads `steer` only
 * then) from a helper of STEER_HELPER or newer (an older one keeps stdin open after a quiet turn and waits out the idle limit), the
 * claude harness, and `claude` hints that stream JSON output, which stream-json input needs (the sandboxed calls; a call with
 * `--output-format json` cannot take further user messages). Codex claims never steer.
 */
export function steerable(claim: Pick<Claim, "steer" | "harness" | "helperVersion">, bundle: Pick<TaskBundle, "hints">): boolean {
  const args = bundle.hints.claude?.args ?? [];
  const i = args.indexOf("--output-format");
  const streams = (i >= 0 && args[i + 1] === "stream-json") || args.includes("--output-format=stream-json");
  return claim.steer === true && claim.harness === "claude" && !olderVersion(claim.helperVersion, STEER_HELPER) && streams;
}

// ---- lease routes ------------------------------------------------------------------

/**
 * A queued bundle as one harness reads it: the marked harness phrases of its text, and of the `claude` hints that carry the
 * system prompt, filled in. With the claim's path root (a macOS helper) the marked sandbox paths, the path arguments of the
 * hints and the explorer's prompt name the same paths below it; the mounts keep the fixed paths, which the helper places
 * below its root itself. The `claude` hints get the task budget here (the prompt's, or the bundle's own after a turn-limit stop), not in the queued hints, and only when the
 * claim's `harnessVersion` is at least the first Claude Code that takes it (unknown counts as older): an older Claude Code
 * still runs the call, and a server of an earlier version leasing a queued bundle never hands the flag on.
 */
export function forHarness<B extends Omit<TaskBundle, "callId">>(b: B, harness: HarnessId, root = "", harnessVersion?: string | null): B {
  const claude = b.hints.claude;
  const takes = harness === "claude" && harnessVersion && !olderVersion(harnessVersion, TASK_BUDGET_CLAUDE);
  const budget = takes ? b.taskBudget ?? taskBudgetOf(b.promptId, b.maxTurns !== null) : undefined;
  const args = claude && (budget !== undefined ? withTaskBudget(withoutTaskBudget(claude.args), budget) : withoutTaskBudget(claude.args));
  return {
    ...b, stdin: fillHarness(b.stdin, harness, root), system: b.system === null ? null : fillHarness(b.system, harness, root),
    hints: { ...b.hints, ...(claude && args && { claude: { ...claude, args: rootArgs(args.map((a) => fillHarness(a, "claude", root)), root), ...(claude.agents !== undefined && { agents: rootAgents(claude.agents, root) }) } }) },
  };
}

/** Reply or progress text with the claim's path root taken off, so paths read as the fixed sandbox paths the rest of the server expects (`/repo/src/a.rs`). */
const unrooted = (text: string, root: string | null): string => (root ? text.split(root).join("") : text);
/** A JSON value (the reply's tool uses) with the claim's path root taken off every string in it; the root is plain characters, so its JSON form is itself. */
const rootless = (v: unknown, root: string | null): unknown => (root && v !== undefined ? JSON.parse(unrooted(JSON.stringify(v), root)) as unknown : v);

/** The task bundle of a live lease, worded for the harness that claimed it, with the lease's time limit, or null. */
export async function bundleOf(db: Db, secret: string | undefined): Promise<TaskBundle | null> {
  const l = secret ? await runners.loadLeaseBundle(db, secret, Date.now()) : null;
  // A claim always records its harness.
  if (!l || l.harness === null) return null;
  const { itemSession: _stored, ...b } = JSON.parse(l.bundle) as Omit<TaskBundle, "callId">;
  const room = l.lease.leaseTimeoutMs === null ? null : Math.floor(l.lease.leaseTimeoutMs / 1000);
  // The cut applies to the limit each helper runs to: the fixed one, and the cap of the progress limits.
  const cut = room === null ? {} : { timeoutSeconds: Math.min(b.timeoutSeconds, room), ...(b.capSeconds !== undefined && { capSeconds: Math.min(b.capSeconds, room) }) };
  return { ...forHarness(b, l.harness as HarnessId, l.lease.root ?? "", l.harnessVersion), ...cut, callId: l.lease.id, liveEvents: true, ...(await transcriptsOn(db) && { transcriptAfter: true }), ...(l.steer && { steer: true as const }) };
}

/** A plain one-line progress text from the helper: control characters removed, scrubbed, cut. */
const progressLine = (v: unknown): string | null => (typeof v === "string" && v.trim() ? scrub(v.replace(/[\u0000-\u001f\u007f]+/g, " ").trim()).slice(0, PROGRESS_MAX) : null);

/**
 * Records a heartbeat; the first `running` one starts the call's time limit. Null when the lease is gone (the route answers 410). A
 * steerable lease's heartbeat marks its messages up to `steerAck` delivered and gets the ones still unacknowledged; any other lease's
 * heartbeat stays one statement.
 */
export async function leaseHeartbeat(db: Db, secret: string | undefined, raw: unknown, nowMs: number = Date.now()): Promise<HeartbeatReply | null> {
  if (!secret) return null;
  const h = raw as Partial<Heartbeat> | undefined;
  const text = typeof h?.progress === "string" && h.progress.trim() ? h.progress : null;
  // A progress line names paths below the claim's path root: the lease is read first for its root (a heartbeat without one is a single statement).
  let root: string | null = null;
  if (text !== null) {
    const l = await runners.loadLiveLease(db, secret, nowMs);
    if (!l) return null;
    root = l.root;
  }
  const beat = await runners.heartbeatLease(db, secret, { progress: progressLine(text === null ? null : unrooted(text, root)), phase: h?.phase ?? null }, nowMs);
  if (!beat) return null;
  if (!beat.steer) return { ok: true };
  const ack = h?.steerAck;
  if (typeof ack === "number" && Number.isSafeInteger(ack) && ack >= 1) await runners.ackSteers(db, beat.id, beat.hash, ack, nowMs);
  const steer = await runners.loadPendingSteers(db, beat.id, beat.hash);
  return { ok: true, ...(steer.length > 0 && { steer }) };
}

/** Records a heartbeat (leaseHeartbeat); false when the lease is gone (the route answers 410). */
export async function heartbeat(db: Db, secret: string | undefined, raw: unknown, nowMs: number = Date.now()): Promise<boolean> {
  return (await leaseHeartbeat(db, secret, raw, nowMs)) !== null;
}

/** The first helper that sends live events (TaskBundle.liveEvents). */
export const LIVE_HELPER = "1.5.6";

/** Whether the Task Runner holding an agent run's lease sends live events; null when it is not known. */
export async function sendsLiveEvents(db: Db, runId: number): Promise<boolean | null> {
  const v = await runners.loadRunHelperVersion(db, runId);
  return v === null ? null : !olderVersion(v, LIVE_HELPER);
}

/** Takes a batch of a running call's events for its live transcript (src/transcripts/live.ts); false when the lease is gone (the route answers 410). */
export async function liveEvents(db: Db, secret: string | undefined, raw: unknown, nowMs: number = Date.now()): Promise<boolean> {
  const l = await liveLease(db, secret, nowMs);
  if (!l) return false;
  await addLiveEvents(db, l, raw, nowMs);
  return true;
}

const count = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
function usageOf(raw: unknown): { input: number; output: number; cacheRead: number; cacheWrite: number } | null {
  if (!raw || typeof raw !== "object") return null;
  const u = raw as Record<string, unknown>;
  return { input: count(u.inputTokens), output: count(u.outputTokens), cacheRead: count(u.cacheReadTokens), cacheWrite: count(u.cacheWriteTokens) };
}

/** Tokens as stored in the `usage` column (usageOf's shape). */
const storedTokens = (v: unknown): { input: number; output: number; cacheRead: number; cacheWrite: number } => {
  const u = (v ?? {}) as Record<string, unknown>;
  return { input: count(u.input), output: count(u.output), cacheRead: count(u.cacheRead), cacheWrite: count(u.cacheWrite) };
};

/**
 * Takes a helper's result; null when the lease is gone (the route answers 410). A repeat of an accepted reply (the first
 * answer was lost) is accepted again. A reply from another model than the claim declared for the tier, and a failed reply
 * (`ok: false`), send the call back to the queue with its next attempt, not offered to that Task Runner for a while, and count
 * toward the Task Runner's cool-off; the call fails once its attempts are used up. A lease cut to its login's room (LOGIN_CUT_MIN_MS)
 * that fails at its cut (the helper reports its cap, or, from a helper that reports no limit, the run lasted to the cut) goes back to
 * the queue without any of these, or ends an item session's turn as a `login` cut. A result for a call whose items all merged or closed while it
 * ran is accepted and discarded (runners.discardGoneLease): its job skips the item, and the call is neither applied nor asked again.
 */
export async function submitCall(db: Db, secret: string | undefined, raw: unknown, nowMs: number = Date.now()): Promise<SubmitReply | null> {
  const l = await liveLease(db, secret, nowMs);
  const gone = async (): Promise<SubmitReply | null> => (secret && await runners.loadSubmitted(db, secret) ? { accepted: true } : null);
  if (!l) return await gone();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new HttpError(400, "the body must be a Submit object");
  const s = raw as Submit;
  const usage = usageOf((s as { usage?: unknown }).usage);
  const duration = count((s as { durationMs?: unknown }).durationMs);
  // Once the reply is recorded the helper sends the full session to ROUTES.transcript (helpers 1.5.0 and 1.5.1 sent it in
  // the submit); it is stored in the background, and a transcript that cannot be stored never fails the submit.
  const transcript = (s as { transcript?: unknown }).transcript;
  const keep = async (outcome: "done" | "failed" | "refused"): Promise<void> => {
    if (l.runId === null) return;
    const attempt = { runId: l.runId, callId: l.id, attempt: l.attempt, outcome, root: l.root };
    if (typeof transcript === "string") {
      if (transcript.length > TRANSCRIPT_MAX) console.log(`transcript of remote call ${l.id} not stored: larger than ${TRANSCRIPT_MAX} characters`);
      else storeCallTranscript(db, { ...attempt, gzipBase64: transcript });
      return;
    }
    try { await expectTranscript(db, secret!, attempt, nowMs + scaledS(TRANSCRIPT_WAIT_S) * 1000, nowMs); } catch (e) { console.log(`transcript of remote call ${l.id} not awaited: ${(e as Error).message}`); }
  };
  // Every item the call names merged or closed while it ran: the result is accepted and discarded, and nothing runs it again.
  if (await runners.discardGoneLease(db, l, { usage, duration }, nowMs)) {
    await keep("failed");
    return { accepted: true };
  }
  if (s.ok === true) {
    if (typeof s.text !== "string" || s.text.length > REPLY_MAX) throw new HttpError(400, "text must be the reply as a string");
    if (typeof s.model !== "string") throw new HttpError(400, "model must name the model that ran");
    const families = modelsOf(await setting(db, REMOTE_MODELS_KEY)).accepted[l.tier];
    const family = familyOf(l.model ?? "", families);
    if (family === null || familyOf(s.model, families) !== family) {
      await runners.failLease(db, l, { error: `the harness reported model ${s.model.slice(0, 100)}, not the ${family ?? l.model} family claimed for the tier`, skipRunner: true, usage, duration, summary: "refused" }, nowMs);
      await keep("failed");
      return { accepted: false, reason: `the claim declared ${l.model} for this tier` };
    }
    const byModel: Record<string, ReturnType<typeof usageOf>> = {};
    const mu = (s as { modelUsage?: unknown }).modelUsage;
    if (mu && typeof mu === "object" && !Array.isArray(mu)) for (const [m, u] of Object.entries(mu).slice(0, 20)) if (m.length <= 100 && usageOf(u)) byModel[m] = usageOf(u);
    const turns = Number.isInteger(s.turns) && s.turns! >= 0 ? s.turns! : null;
    const sessionId = typeof s.sessionId === "string" && s.sessionId.length <= 200 ? s.sessionId : null;
    const costUsd = typeof s.costUsd === "number" && Number.isFinite(s.costUsd) && s.costUsd >= 0 ? s.costUsd : null;
    const tools = l.runId !== null ? remoteToolRows(rootless((s as { tools?: unknown }).tools, l.root)) : [];
    // The lease can end between the check above and this write (another process expired it): then the reply is not taken.
    const r = await runners.submitLease(db, l, {
      reply: unrooted(s.text, l.root), model: s.model, usage: { ...(usage ?? usageOf({})), ...(Object.keys(byModel).length > 0 && { byModel }), ...(costUsd !== null && { costUsd }) },
      turns, sessionId, tools, durationMs: duration,
    }, nowMs);
    if (r.accepted) await keep("done");
    return r.accepted ? { accepted: true } : await gone();
  }
  if (s.ok !== false || typeof s.error !== "string") throw new HttpError(400, "ok must be true with text and model, or false with error");
  const said = unrooted(s.error, l.root);
  const error = scrubError(`helper${stopNote(s, usage)}: ${said}`, ERROR_MAX);
  // The whole failure text (the harness's refusal or error as it printed it) is the failed run's output.
  const output = packPrompt(said.slice(0, FAILURE_TEXT_MAX));
  if (s.refused === true || SAFETY_REFUSAL.test(s.error)) {
    const to = refusalRetry(await loadViewFor(db, nowMs), l);
    if (await runners.refuseLease(db, l, to, { error, usage, duration, output }, nowMs)) {
      const by = `${l.model ?? l.askedModel} on ${l.login}'s Task Runner`;
      console.log(`remote call ${l.id} (${l.promptId}) refused by ${by}; ${to ? `retried on ${"token" in to ? "another Task Runner" : `the ${to.tier} tier (${to.model})`}` : "not retried"}`);
      await keep("refused");
    }
    return { accepted: true };
  }
  const lastText = typeof s.lastText === "string" ? scrub(unrooted(s.lastText, l.root)).slice(-LAST_TEXT_CAP) : "";
  /** Ends the call with `stop` for its caller to go on from (src/task/session.ts): no retry of its own, no cool-off strike. */
  const stopped = async (limit: TurnStopLimit, o: { error?: string; summary?: string } = {}): Promise<SubmitReply> => {
    const stop = JSON.stringify({ limit, ...(lastText && { lastText }) } satisfies CallStop);
    if (await runners.stopLease(db, l, { error: o.error ?? error, stop, usage, duration, output, ...(o.summary && { summary: o.summary }) }, nowMs)) await keep("failed");
    return { accepted: true };
  };
  // A lease cut to its login's room (below the call's own cap) that ran out: an item session's turn ends with a `login` stop, and the
  // session goes on in the same tree; any other call goes back to the queue without using an attempt or a cool-off strike, and runs
  // with its own time limit after the login's refresh. A helper that reports its cap (`limit`, helpers from 1.6.0) ran out at the cut,
  // whatever the time since `started_at` (a liveness gap after a restart moves it forward); only a run that reports no limit is judged
  // by that time.
  const cutMs = l.leaseTimeoutMs !== null && l.leaseTimeoutMs < l.timeoutMs ? l.leaseTimeoutMs : null;
  if (cutMs !== null && (s.limit === "cap" || (s.limit === undefined && l.startedAt !== null && nowMs - l.startedAt >= cutMs - CUT_END_MARGIN_MS))) {
    if (await runners.loadItemSession(db, l.id)) {
      const cutError = scrubError(`helper${stopNote(s, usage)}: cut at ${l.login}'s Task Runner login refresh after ${Math.round(cutMs / 1000)} s`, ERROR_MAX);
      return await stopped("login", { error: cutError, summary: LOGIN_CUT_SUMMARY });
    }
    if (await runners.returnLease(db, l, `returned to the queue: the run reached the ${Math.round(cutMs / 60_000)} min its Task Runner's harness login had before its refresh`, { usage, output }, nowMs)) await keep("failed");
    return { accepted: true };
  }
  // A run stopped at its progress limits ends the call: the item session goes on from its workspace (src/task/session.ts).
  if (s.limit === "idle" || s.limit === "cap") return await stopped(s.limit);
  // An item session's turn that used every turn ends with a `turns` stop: the session goes on in the same tree.
  if (s.subtype === TURN_LIMIT_SUBTYPE && await runners.loadItemSession(db, l.id)) return await stopped("turns");
  // The last attempt's tokens stay with the failed call.
  // A run that used every turn goes back with more of them (src/remote/turn-limit.ts).
  const turnLimit = s.subtype === TURN_LIMIT_SUBTYPE ? { promptBudget: taskBudgetOf(l.promptId, true) } : undefined;
  if (await runners.failLease(db, l, { error, skipRunner: true, usage, duration, summary: "helper failed", output, ...(turnLimit && { turnLimit }) }, nowMs)) await keep("failed");
  return { accepted: true };
}

/** Whether the attempt behind this lease secret may still send its transcript; checked before its body is read. */
export async function transcriptWanted(db: Db, secret: string | undefined, nowMs: number = Date.now()): Promise<boolean> {
  return !!secret && await transcriptAwaited(db, secret, nowMs);
}

/** Takes a helper's transcript for the attempt it just submitted and stores it in the background; false when none is awaited (the route answers 410). */
export async function uploadTranscript(db: Db, secret: string | undefined, raw: unknown): Promise<boolean> {
  const t = (raw as { transcript?: unknown } | null)?.transcript;
  if (typeof t !== "string" || !t || t.length > TRANSCRIPT_MAX) throw new HttpError(400, `transcript must be the gzip JSONL as base64, at most ${TRANSCRIPT_MAX} characters`);
  const w = secret ? await takeTranscript(db, secret) : null;
  if (!w) return false;
  storeCallTranscript(db, { ...w, gzipBase64: t });
  return true;
}

const FAILURE_TEXT_MAX = 2000;
const STOP_WORD = /^[a-z][a-z0-9_]{0,39}$/;
/** Why a failed run stopped, in parentheses, as the helper reports it: the harness's stop reason and result subtype, and the output tokens it used. Empty when nothing is known. */
function stopNote(s: Extract<Submit, { ok: false }>, usage: { output: number } | null): string {
  const parts = [
    ...(typeof s.stopReason === "string" && STOP_WORD.test(s.stopReason) ? [`stop_reason ${s.stopReason}`] : []),
    ...(typeof s.subtype === "string" && STOP_WORD.test(s.subtype) ? [`subtype ${s.subtype}`] : []),
    ...(usage && usage.output > 0 ? [`${usage.output} output tokens`] : []),
  ];
  return parts.length ? ` (${parts.join(", ")})` : "";
}

/** The harness's text for a request the model's safety filter declined, for helpers that do not say so (Submit.refused). */
export const SAFETY_REFUSAL = /safeguards flagged this message|appears to violate our usage policy/i;

const loadViewFor = async (db: Db, nowMs: number): Promise<RemoteView> => {
  const [snapshot, models] = await db.together(() => Promise.all([runners.loadRunnerSnapshot(db, nowMs), setting(db, REMOTE_MODELS_KEY)]));
  return { now: nowMs, snapshot, accepted: modelsOf(models).accepted };
};

/**
 * Where a call the model's safety filter declined runs once more: on another runner token for the same tier, else, for a call
 * that does not judge, a tier lower (top to mid, the instance's model for it), else nowhere. A follow-up turn stays with its
 * session and is not retried; neither is a call that was retried already. Pure over the runner snapshot.
 */
function refusalRetry(v: RemoteView, l: LiveLease): RefusalRetry {
  if (l.refusals > 0 || l.parentId !== null) return null;
  const c = { prompt_id: l.promptId, repos: l.repos, step: l.step, refs: l.items, forLogin: l.forLogin, workspace: l.workspace };
  if (l.tokenId !== null && tierTaker(v, { ...c, tier: l.tier }, l.tokenId)) return { token: l.tokenId };
  // A call that judges (gates a merge or a security finding) is never answered by a lower tier: without another runner it fails as refused.
  const lower: Tier | null = l.tier === "top" && !judges(l.promptId) && !l.promptId.startsWith("security.") ? "mid" : null;
  if (lower === null || !tierTaker(v, { ...c, tier: lower }, null)) return null;
  return { tier: lower, model: v.accepted[lower][0] ?? lower };
}

/**
 * The helper gives the lease back (it could not prepare or start the run, or it is stopping): the call returns to the queue without using an
 * attempt and is not offered to that Task Runner for RELEASE_SKIP_MS, or for SETUP_RETRY_MS after a setup failure while the call has had fewer such
 * short waits than attempts. A give-back because the helper is stopping (Release.stopped) skips nobody. False when the lease is gone.
 */
export async function releaseCall(db: Db, secret: string | undefined, raw: unknown, nowMs: number = Date.now()): Promise<boolean> {
  const l = await liveLease(db, secret, nowMs);
  if (!l) return false;
  const body = raw as Release | undefined;
  const reason = progressLine(body?.reason) ?? "released by the helper";
  if (body?.stopped === true) return await runners.returnLease(db, l, `released by the helper: ${reason}`, { usage: null }, nowMs);
  const setupRetry = body?.setup === true && l.setupRetries < l.maxAttempts;
  return await runners.releaseLease(db, l, `released by the helper: ${reason}`, nowMs, { ms: setupRetry ? SETUP_RETRY_MS : null, setupRetry });
}

// ---- the caller's side -------------------------------------------------------------

/** What remote_calls.stop holds: why the call ended before its reply (a progress limit, or a turn or login cut of an item session's turn), and the model's last text. */
export type CallStop = { limit: TurnStopLimit; lastText?: string };

export type Outcome =
  /** `byModel`: tokens per model id as the helper reported them (subagents included), when it did. `costUsd`: the harness's cost of the whole call, when it reported one. */
  | { state: "done"; text: string; usage: Usage; byModel: Record<string, { input: number; output: number; cacheRead: number; cacheWrite: number }> | null; costUsd: number | null; turns: number | null; sessionId: string | null; runId: number | null }
  /** `stop`: the run ended at a progress limit (Submit.limit) or, for an item session's turn, at a turn or login cut, with the model's last text. */
  | { state: "failed"; error: string; tokens: { input: number; output: number; cacheRead: number; cacheWrite: number } | null; runId: number | null; stop?: CallStop }
  /**
   * A follow-up turn that the session's helper did not take in time (STICKY_MS, STICKY_CAP_MS) or can no longer take
   * (withdrawLostSessions): it was withdrawn as a fallback (SESSION_FALLBACK_PREFIX), and `why` says why.
   */
  | { state: "unclaimed"; why: string };

/**
 * What an await serves while its call is leased: the tool calls of its workspace. `tools`: whether those tool calls reach the
 * await's workspace server by their own wake now (WorkspaceServer.listening); while one does not, the call is polled. `parks`:
 * the await parks its job at a read of the call while a Task Runner runs it (the pool's host serves its tools), so such a
 * call is read as often as a queued one and parks about PARK_AFTER_MS into its wait (src/runner/park.ts). `missed`: the next read
 * serves every queued tool call of the workspace, also one its listening server may take on its wake: the call's first read, the
 * read after its server starts to listen (a wake sent before that reached nobody), and after a failed serve.
 */
/** `keepsReply`: a done call's reply is left for its awaiter, which takes it in a write of its own (AwaitOptions.keepReply). */
type Held = { workspaceId: number | null; tools?: () => boolean; parks?: boolean; missed?: boolean; keepsReply?: boolean };

/**
 * A tool call queued this long ago that the workspace's listening server has not taken: its wake was lost, so the call's next read
 * serves it. A call queued since less long is its server's, which takes it on its wake.
 */
export const UNTAKEN_TOOL_CALL_MS = scaled(15_000);
/** A call's poll, with whether a tool call of it waits to be run. */
type Polled = runners.CallPoll & { tools: boolean };

/**
 * The change topics whose writes change a waiting call's poll (src/data/runners/triggers.ts, src/data/build/triggers.ts): its
 * state and progress, its lease starting or ending, the queue and Task Runners a queued call waits on,
 * and its workspace's tool calls. Read only while wakes do not reach the process (CallPoller).
 */
const POLL_TOPICS = ["remote-calls", "remote-queue", "remote-helpers", "workspaces"];

/**
 * The poll of every call this process waits on, one read wave whatever their number (runners.loadCallPolls), and the caller's
 * `seen_at` stamp for all of them every SEEN_EVERY_MS, made at a read. While the call's wakes reach the process (wakeListening:
 * every end of a call, its return to the queue and, with the setting workspace_tool_host `job`, its lease go out on WAKE_CHANNEL,
 * src/data/jobs/park.ts wakeJobs) and its workspace's tool calls reach its workspace server by their own wake, a call is read
 * at its first wait, on its wake, and otherwise only at its fallback, for what moves with time alone and sends no wake (a lease
 * running out, a session's helper going idle, the queue a queued call waits in): SEEN_EVERY_MS while it is queued,
 * LEASED_SEEN_MS while a Task Runner runs it (SEEN_EVERY_MS when its await parks then: Held.parks), or sooner at a limit its
 * waiter names (`next`'s `by`: maxWaitMs, a follow-up's stick), so a short wait limit falls due on time. Its waiters wait until then;
 * a running session costs no read per poll interval. A call due sooner than the pending timer (a new call, a woken one) brings
 * the timer forward. Every read of a call also reads the tool calls that wait for it, so a tool call whose wake its server
 * missed (queued before it listened, a failed serve: WorkspaceServer.onMissed, which wakes the call) is served at the call's
 * next read. When a call starts to be read on its wakes (wakes start to reach the process, or its workspace server starts to
 * listen) it is read once more, as a wake may have been missed before; when the listening connection drops, every waiter is
 * woken (src/data/jobs/wake-listen.ts) and its call polled from then on.
 * While wakes do not reach it (SQLite, a Postgres listening connection that is down or not yet listening) the poller polls
 * every allocation.pollMs as before: the wave runs for a call not polled yet, when
 * a counter of POLL_TOPICS moved, and at least every SEEN_EVERY_MS; at the other intervals only the counters are read, and the
 * waiters get the last poll again without its tool calls. A lost lease or a gone call among them is ended
 * (runners.expireLeases) and read again in the same poll; a queued call's poll carries the waits' fields. A failed read of the
 * wave fails every call waiting on it (no reply is taken by then); a write that fails after it fails only the calls it was for,
 * and a stamp that fails none: the next poll stamps again.
 */
class CallPoller {
  readonly #db: Db;
  /** The last full poll of each held call, with the POLL_TOPICS counters read with it ("" when none were) and when it was read. */
  #polls = new Map<number, { poll: runners.CallPoll; stamp: string; at: number }>();
  /** The awaits waiting for each call's next poll, each with the time a wait alone makes something about the call due (`by`; Infinity for none). */
  #waiting = new Map<number, { resolve: (p: Polled) => void; reject: (e: unknown) => void; by: number }[]>();
  /**
   * Calls awaited now, with how many awaits hold each, what else they wait for, the end of their wake subscription, and whether
   * the call was read on its wakes at the last tick (`on`).
   */
  #held = new Map<number, Held & { n: number; off: () => void; on: boolean }>();
  /** Held calls woken since their last read. */
  #woken = new Set<number>();
  #timer: NodeJS.Timeout | null = null;
  /** When the pending timer fires. */
  #timerAt = Infinity;
  #running = false;
  #last = 0;
  #seenAt = 0;
  constructor(db: Db) { this.#db = db; }

  hold(id: number, o: Held): void {
    const h = this.#held.get(id);
    if (h) {
      h.n++;
      h.workspaceId = o.workspaceId ?? h.workspaceId;
      h.tools = o.tools ?? h.tools;
      h.parks = o.parks ?? h.parks;
      h.keepsReply = o.keepsReply ?? h.keepsReply;
      return;
    }
    const off = onWake(this.#db, [wakeKey.call(id)], () => this.wake(id));
    // Subscribed before its first read: a call on its wakes now misses none, and is read at its first wait.
    const on = wakeListening(this.#db) && (o.tools?.() ?? true);
    this.#held.set(id, { n: 1, workspaceId: o.workspaceId ?? null, ...(o.tools && { tools: o.tools }), ...(o.parks && { parks: true }), ...(o.keepsReply && { keepsReply: true }), missed: true, off, on });
  }
  /** A tool call of call `id`'s workspace its server missed (a failed serve): the call's next read, at once, serves it. */
  missed(id: number): void {
    const h = this.#held.get(id);
    if (h) h.missed = true;
    this.wake(id);
  }
  release(id: number): void {
    const h = this.#held.get(id);
    if (h && --h.n <= 0) {
      h.off();
      this.#held.delete(id);
      this.#polls.delete(id);
      this.#woken.delete(id);
    }
  }

  /**
   * A wake of call `id` (or of every call), or a tool call of its workspace its server missed: it is read at the next tick, which
   * comes at once when one of its awaits waits, or as soon as one waits again.
   */
  wake(id: number): void {
    if (!this.#held.has(id)) return;
    this.#woken.add(id);
    this.#schedule();
  }

  async #stampOf(): Promise<string> {
    const s = await this.#db.seqs(POLL_TOPICS);
    return POLL_TOPICS.map((t) => s[t] ?? 0).join(",");
  }

  /** Whether call `id` is read on its wakes: wakes reach the process and, while it holds a workspace, its tool calls reach their server. */
  #onWakes(id: number, listening: boolean): boolean {
    return listening && (this.#held.get(id)?.tools?.() ?? true);
  }

  /** The fallback of call `id`, read on its wakes: a read after this long, for what moves with time alone. */
  #fallbackOf(id: number, poll: runners.CallPoll): number {
    return poll.call?.state === "leased" && !this.#held.get(id)?.parks ? LEASED_SEEN_MS : SEEN_EVERY_MS;
  }

  /**
   * When call `id`, read on its wakes, is read next: at once when it was not read yet or was woken, else at its fallback, or sooner
   * at the time its waiters name (`by`: a limit on its wait that falls due with time alone and sends no wake).
   */
  #dueAt(id: number, now: number): number {
    if (this.#woken.has(id)) return now;
    const c = this.#polls.get(id);
    if (!c) return now;
    return Math.min(c.at + this.#fallbackOf(id, c.poll), ...(this.#waiting.get(id) ?? []).map((w) => w.by));
  }

  /**
   * The next poll of call `id`: the first at once, later ones at its next read (see CallPoller), which comes by `by` at the latest
   * when the caller's wait limit (maxWaitMs, a follow-up's stick) falls due then. A job's wait throws its JobEndedError as soon as
   * the job is cut (killed, abandoned): the poller's reads are no job's, and a call read on its wakes may not be read again for
   * minutes, so the cut job would otherwise run on until then.
   */
  next(id: number, by: number = Infinity): Promise<Polled> {
    const signal = currentScope()?.signal;
    if (signal?.aborted) return Promise.reject(signal.reason as Error);
    return new Promise((resolve, reject) => {
      const onAbort = (): void => {
        const list = this.#waiting.get(id);
        const rest = list?.filter((w) => w !== waiter) ?? [];
        if (rest.length) this.#waiting.set(id, rest);
        else this.#waiting.delete(id);
        reject(signal!.reason as Error);
      };
      const waiter = {
        resolve: (p: Polled) => { signal?.removeEventListener("abort", onAbort); resolve(p); },
        reject: (e: unknown) => { signal?.removeEventListener("abort", onAbort); reject(e); },
        by,
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const list = this.#waiting.get(id);
      if (list) list.push(waiter);
      else this.#waiting.set(id, [waiter]);
      this.#schedule();
    });
  }

  /** Sets the timer for the waiting call due first; a pending timer set for later (another call's fallback) is brought forward. */
  #schedule(): void {
    if (this.#running || !this.#waiting.size) return;
    const now = Date.now(), listening = wakeListening(this.#db);
    let at = Infinity;
    for (const id of this.#waiting.keys()) {
      // Polled: a poll interval after the last tick. A call that starts to be read on its wakes is read once more at the next tick.
      at = Math.min(at, this.#onWakes(id, listening) && this.#held.get(id)?.on ? this.#dueAt(id, now) : this.#last + allocation.pollMs);
    }
    if (this.#timer) {
      if (this.#timerAt <= at) return;
      clearTimeout(this.#timer);
    }
    this.#timerAt = at;
    // The process's poller serves every job's calls: its ticks run as no job's (src/runner/job-scope.ts).
    this.#timer = outsideJob(() => setTimeout(() => void this.#tick(), Math.max(0, at - Date.now())));
  }

  async #tick(): Promise<void> {
    this.#timer = null;
    this.#timerAt = Infinity;
    this.#running = true;
    this.#last = Date.now();
    const db = this.#db, now = Date.now();
    const listening = wakeListening(db);
    // A call read on its wakes from now on (wakes start to reach the process, or its workspace server starts to listen): a wake,
    // or a tool call's, may have been missed before, so it is read once more.
    for (const [id, h] of this.#held) {
      const on = this.#onWakes(id, listening);
      if (on && !h.on) {
        this.#woken.add(id);
        h.missed = true;
      }
      h.on = on;
    }
    // The calls read on their wakes whose read is not due stay waiting.
    const quiet = (id: number): boolean => this.#onWakes(id, listening) && this.#dueAt(id, now) > now;
    const ids = [...this.#waiting.keys()].filter((id) => !quiet(id));
    const batch = new Map(ids.map((id) => [id, this.#waiting.get(id)!]));
    for (const id of ids) {
      this.#waiting.delete(id);
      // Cleared before the read: a wake during it reads the call again.
      this.#woken.delete(id);
    }
    try {
      if (!ids.length) return;
      // The caller's liveness stamp; claims and the room count a call while it is fresher than CALLER_STALE_MS.
      if (now - this.#seenAt >= SEEN_EVERY_MS && this.#held.size) {
        try {
          await runners.markCallersSeen(db, [...this.#held.keys()], now);
          this.#seenAt = now;
        } catch (e) {
          console.error(`the liveness of this process's model calls is not stored: ${(e as Error).message}`);
        }
      }
      // Polled calls whose counters did not move get their last poll again.
      const polled = ids.filter((id) => !this.#onWakes(id, listening));
      const cached = ids.map((id) => this.#polls.get(id));
      if (polled.length === ids.length && cached.every((c) => c && c.stamp !== "" && now - c.at < SEEN_EVERY_MS)) {
        const stamp = await this.#stampOf();
        if (cached.every((c) => c!.stamp === stamp)) {
          ids.forEach((id, i) => { for (const w of batch.get(id)!) w.resolve({ ...cached[i]!.poll, tools: false }); });
          return;
        }
      }
      // The tool calls of every call read, also of one whose tool calls send a wake to their server: a missed wake or a failed
      // serve is made good at the call's next read.
      // A server that listens takes its tool calls on their wake, so only those its wake missed are served from here: a failed serve
      // (onMissed), or a call still queued past UNTAKEN_TOOL_CALL_MS.
      const untakenBefore = new Date(now - UNTAKEN_TOOL_CALL_MS).toISOString();
      const full = new Set<number>();
      const workspaces = ids.flatMap((id) => {
        const h = this.#held.get(id);
        if (h?.workspaceId == null) return [];
        if (h.missed === true) full.add(id);
        return [{ callId: id, workspaceId: h.workspaceId, ...(!full.has(id) && listening && h.tools?.() && { queuedBefore: untakenBefore }) }];
      });
      // The counters are read in the same statement as the polls, so a write after them moves the counters; none for calls read on their wakes.
      const [stamp, polls, tools] = await db.together(() => Promise.all([
        polled.length ? this.#stampOf() : Promise.resolve(""), runners.loadCallPolls(db, ids, now), loadQueuedWorkspaces(db, workspaces),
      ]));
      // Cleared once the read went through: a failed read keeps the next one whole.
      for (const id of full) { const h = this.#held.get(id); if (h) h.missed = false; }
      // A done call's poll carries the reply this wave takes, so it is never served again from here.
      for (const id of ids) {
        const poll = polls.get(id)!;
        if (this.#held.has(id) && poll.call?.state !== "done") this.#polls.set(id, { poll, stamp, at: now });
        else this.#polls.delete(id);
      }
      const asked = new Set(workspaces.filter((w) => tools.has(w.workspaceId)).map((w) => w.callId));
      const resolve = (id: number, p: runners.CallPoll): void => { for (const w of batch.get(id)!) w.resolve({ ...p, tools: asked.has(id) }); };
      const ended = ids.filter((id) => polls.get(id)!.lost || polls.get(id)!.gone);
      await this.#hand(batch, ids.filter((id) => !ended.includes(id)), polls, now, resolve);
      if (ended.length) {
        await runners.expireLeases(db, { now, ids: ended });
        await this.#hand(batch, ended, await runners.loadCallPolls(db, ended, now), now, resolve);
      }
    } catch (e) {
      // Waiters that have their answer keep it.
      for (const list of batch.values()) for (const w of list) w.reject(e);
    } finally {
      this.#running = false;
      this.#schedule();
    }
  }

  /**
   * Answers the waiters of `ids`; the reply of a done call is taken (runners.takeReplies) before it is handed out, unless its
   * awaiter takes it itself (keepsReply), and a failed call's end is marked read.
   */
  async #hand(batch: ReadonlyMap<number, { reject: (e: unknown) => void }[]>, ids: number[], polls: ReadonlyMap<number, runners.CallPoll>, now: number, resolve: (id: number, p: runners.CallPoll) => void): Promise<void> {
    const taken = ids.filter((id) => {
      const c = polls.get(id)!.call;
      return ((c?.state === "done" && !this.#held.get(id)?.keepsReply) || c?.state === "failed") && c.consumedAt === null;
    });
    for (const id of ids) if (!taken.includes(id)) resolve(id, polls.get(id)!);
    try {
      await runners.takeReplies(this.#db, taken, now);
    } catch (e) {
      for (const id of taken) for (const w of batch.get(id)!) w.reject(e);
      return;
    }
    for (const id of taken) resolve(id, polls.get(id)!);
  }
}
const pollers = new WeakMap<Db, CallPoller>();
const pollerOf = (db: Db): CallPoller => {
  let p = pollers.get(db);
  if (!p) pollers.set(db, (p = new CallPoller(db)));
  return p;
};

/**
 * Waits for the call's result. The process's poller reads every waiting call together, on the call's wakes with a bounded
 * fallback while wakes reach the process and every allocation.pollMs while they do not (CallPoller), and ends a lost lease. A queued call is withdrawn when the job is cancelled or the pipeline is switched off (the halt is
 * thrown), after `maxWaitMs` in the queue (WaitLimitError; a GivenBackError when its bound runner stayed full at every look of the wait, parks included), and, for a follow-up, after STICKY_MS while its session's helper
 * runs no live lease and reported no status lately, else after STICKY_CAP_MS unless `stickyCap` is false, and at once while another
 * call of that helper runs in the slot that holds the session (CallPoll.parentSlotBusy: only that slot's claims offer the session,
 * and its call may run past any wait limit); such a follow-up, and one a claim withdrew because its helper no longer holds the
 * session (SESSION_FALLBACK_PREFIX), comes back `unclaimed` with why. A call the dashboard withdrew because no Task Runner could take it
 * (takers.ts) throws a NoTakerError and counts as a skipped item (skipItem), so the planner runs the step again. A call withdrawn
 * because of its item (runners.ITEM_WITHDRAWN_PREFIX: merged or closed, its work ended, or taken over by a person's workflow) throws an
 * ItemWithdrawnError: the item is skipped without a failure, and nothing plans it again on that account. While the
 * call is leased, each poll runs the tool calls of the workspace bound to the call (src/build/workspace-relay.ts), which also run as soon as their wake
 * arrives; with the setting workspace_tool_host `pool` the workspace's tool host serves them instead (src/build/workspace-host.ts), and the wait
 * only reads the call. The helper's progress lines go to `onProgress`, each once, as the call's reads find them. `workspace` gives the session they run on (default: the process's session on the workspace, jobSession).
 */
export async function awaitCall(db: Db, id: number, opts: AwaitOptions = {}): Promise<Outcome> {
  const ws = (await toolHostMode(db)) === "pool" ? null : await WorkspaceServer.open(db, id, opts.workspace);
  const poller = pollerOf(db);
  poller.hold(id, { workspaceId: ws?.workspaceId ?? null, ...(ws && { tools: () => ws.listening() }), ...(!ws && opts.park && { parks: true }), ...(opts.keepReply && { keepsReply: true }) });
  // A tool call whose serve on its wake failed is served at the call's next read, which comes at once.
  if (ws) ws.onMissed = () => poller.missed(id);
  try {
    return await pollCall(db, id, opts, ws, poller);
  } finally {
    poller.release(id);
    await ws?.end();
  }
}

type AwaitOptions = {
  onProgress?: (line: string) => void; maxWaitMs?: number; log?: (line: string) => void; workspace?: (db: Db, workspaceId: number) => ToolSession;
  /**
   * Asked on each poll while the call is queued, with the call's time in the queue so far: a reason withdraws it, tells
   * `gaveBack` the withdrawn call's id, and throws a GivenBackError (its bound runner can no longer take it). Each such poll first
   * tells `watch` the call's id, its stored `room_seen_at` and its `refused_token`, before any look or park, so the check's looks
   * record on the call when its runner had room and skip a credential whose model declined the call. At `maxWaitMs`, a call whose
   * bound runner was full at every look of its whole wait, the looks of
   * earlier runs that parked on it included through that record and the last one taken then (`look`, `full`), is given back the
   * same way, without `gaveBack` (a full runner is not at fault); otherwise the WaitLimitError names `login`'s last `state`.
   */
  giveBack?: ((nowMs: number, queuedMs?: number) => Promise<string | null>) & {
    gaveBack?: (callId: number, nowMs: number) => Promise<void>; look?: (nowMs: number) => Promise<void>; watch?: (callId: number, roomSeenAt: number | null, refusedToken: number | null) => void;
    full?: () => boolean; state?: () => string | null; login?: string;
  };
  /**
   * False: a follow-up waits for its session's connected helper as long as `maxWaitMs` and `giveBack` let any call, with no
   * STICKY_CAP_MS (an item session's turn, whose fallback is bound to the same runner and would wait as long), unless the
   * session's slot runs another call. Default true.
   */
  stickyCap?: boolean;
  /**
   * A done call's reply is not taken by the wait: the caller takes it (runners.takeRepliesQuery) in the write that records what
   * the reply ended, so a stop between the two leaves the reply for the resumed run to adopt.
   */
  keepReply?: boolean;
  /**
   * Asked on each poll while the call is queued, after the checks above, with the time the next of them that a wait alone can make
   * due falls due (the follow-up's stick, `maxWaitMs`; Infinity for none), and with `leased` on each poll while a Task Runner runs
   * the call and the pool's host serves its workspace tools (Infinity): it may throw to park the caller's job (src/runner/park.ts).
   */
  park?: (due: number, leased?: boolean) => Promise<void>;
};

const parseJson = (v: string | null): unknown => {
  if (!v) return {};
  try { return JSON.parse(v) as unknown; } catch { return {}; }
};

/**
 * One look at a call its caller does not wait on in place (the caller records the call's id and comes back on its own passes):
 * `waiting` while it is queued or leased, else its end as awaitCall gives it. Each look stamps the caller's `seen_at` first, so a call
 * looked at at least every CALLER_STALE_MS stays queued; a lost lease is ended in the same look. A done call's reply is taken (handed
 * out once). Every failed end comes back as `failed` with its error, no taker and a withdrawn item included; a follow-up withdrawn
 * for a fresh session comes back `unclaimed`, as from awaitCall.
 */
export async function peekCall(db: Db, id: number, nowMs: number = Date.now()): Promise<Outcome | { state: "waiting" }> {
  await runners.markCallersSeen(db, [id], nowMs);
  await runners.expireLeases(db, { now: nowMs, ids: [id] });
  const r = (await runners.loadCallPolls(db, [id], nowMs)).get(id)?.call ?? null;
  if (!r) return { state: "failed", error: "the call is gone", tokens: null, runId: null };
  if (r.state === "queued" || r.state === "leased") return { state: "waiting" };
  await runners.takeReplies(db, [id], nowMs);
  if (r.state === "done") {
    const stored = parseJson(r.usage) as { byModel?: Record<string, { input: number; output: number; cacheRead: number; cacheWrite: number }>; costUsd?: number };
    const costUsd = typeof stored.costUsd === "number" ? stored.costUsd : null;
    return { state: "done", text: r.reply ?? "", usage: { ...storedTokens(stored), cost: costUsd }, byModel: stored.byModel ?? null, costUsd, turns: r.turns, sessionId: r.sessionId, runId: r.runId };
  }
  if (r.error?.startsWith(runners.SESSION_FALLBACK_PREFIX)) return { state: "unclaimed", why: r.error.slice(runners.SESSION_FALLBACK_PREFIX.length) };
  return { state: "failed", error: r.error ?? "failed", tokens: r.usage ? storedTokens(parseJson(r.usage)) : null, runId: r.runId };
}

async function pollCall(db: Db, id: number, opts: AwaitOptions, ws: WorkspaceServer | null, poller: CallPoller): Promise<Outcome> {
  const log = opts.log ?? console.log;
  let lastLog = 0, lastProgress: string | null = null;
  // The repos the call names, from its queue entry: a call withdrawn for want of a taker skips them.
  let repos: string[] | null = null;
  // When a wait limit of the call falls due with time alone: the poller reads the call then, not only at its fallback.
  let by = Infinity;
  for (;;) {
    const poll = await poller.next(id, by);
    by = Infinity;
    const queued = poll.queued;
    const nowMs = Date.now();
    const r: PollRow | null = poll.call;
    if (queued) repos = queued.repos;
    if (!r) return { state: "failed", error: "the call is gone", tokens: null, runId: null };
    if (r.state === "done") {
      const stored = parseJson(r.usage) as { byModel?: Record<string, { input: number; output: number; cacheRead: number; cacheWrite: number }>; costUsd?: number };
      const costUsd = typeof stored.costUsd === "number" ? stored.costUsd : null;
      // The poll cleared the raw reply (the agent run stores the scrubbed copy); a read reply can no longer be adopted.
      return { state: "done", text: r.reply ?? "", usage: { ...storedTokens(stored), cost: costUsd }, byModel: stored.byModel ?? null, costUsd, turns: r.turns, sessionId: r.sessionId, runId: r.runId };
    }
    if (r.state === "failed" && r.error?.startsWith(NO_TAKER_PREFIX)) {
      const named = repos ?? [...new Set((await runners.loadCalls(db, [id])).get(id)?.items.map((i) => i.repo) ?? [])];
      skipItem(`${NO_TAKER_SKIP}${named.join(",")}`, log, r.error, named.join(", ") || `call ${id}`);
      throw new NoTakerError(r.error);
    }
    if (r.state === "failed" && r.error?.startsWith(runners.ITEM_WITHDRAWN_PREFIX)) {
      log(`  call ${id} ${r.error}`);
      throw new ItemWithdrawnError(r.error);
    }
    if (r.state === "failed" && r.error?.startsWith(runners.SESSION_FALLBACK_PREFIX)) return { state: "unclaimed", why: r.error.slice(runners.SESSION_FALLBACK_PREFIX.length) };
    if (r.state === "failed") {
      const stop = r.stop ? parseJson(r.stop) as CallStop : null;
      return { state: "failed", error: r.error ?? "failed", tokens: r.usage ? storedTokens(parseJson(r.usage)) : null, runId: r.runId, ...(stop?.limit && { stop }) };
    }
    if (r.state === "queued") {
      try {
        await throwIfHalted("waiting for a user-local helper");
      } catch (e) {
        if (await withdrawCall(db, id, (e as Error).message, ["queued"])) throw e;
        continue; // claimed meanwhile: the call runs on
      }
      if (queued) {
        const waited = nowMs - (queued.queuedSince ?? queued.since);
        if (queued.parentId !== null && (poll.parentSlotBusy || (opts.stickyCap !== false && waited >= STICKY_CAP_MS) || (waited >= STICKY_MS && !poll.parentLive))) {
          const why = poll.parentSlotBusy ? "the Task Runner slot holding the session is running another call"
            : poll.parentLive ? `the Task Runner holding the session did not take the follow-up in ${Math.round(STICKY_CAP_MS / 60_000)} min` : "the Task Runner holding the session is not connected";
          if (await withdrawCall(db, id, `${runners.SESSION_FALLBACK_PREFIX}${why}`, ["queued"])) return { state: "unclaimed", why };
          continue;
        }
        // Only time in the queue counts; a helper running the call is not waiting.
        const inQueue = queued.queuedMs + (queued.queuedSince === null ? 0 : nowMs - queued.queuedSince);
        // The check's looks below record room on this call before the park further down, and start from what earlier runs saw.
        opts.giveBack?.watch?.(id, queued.roomSeenAt, queued.refusedToken);
        // At the limit the check looks once more, so the call is read by its runner's state now, not up to 15 s ago.
        if (opts.maxWaitMs !== undefined && inQueue >= opts.maxWaitMs) await opts.giveBack?.look?.(nowMs);
        const back = opts.giveBack ? await opts.giveBack(nowMs, inQueue) : null;
        if (back !== null) {
          if (await withdrawCall(db, id, `given back: ${back}`, ["queued"])) {
            // The give-back stands whether or not its count toward a cool-off is stored.
            await opts.giveBack!.gaveBack?.(id, nowMs).catch((e: Error) => console.error(`the give-back of remote call ${id} is not counted toward a cool-off: ${e.message}`));
            throw new GivenBackError(back);
          }
          continue;
        }
        if (opts.maxWaitMs !== undefined && inQueue >= opts.maxWaitMs) {
          const check = opts.giveBack;
          // A bound runner that stayed full is not at fault: the call goes back, counted toward no cool-off, so the task is bound
          // again to a runner with room.
          if (check?.full?.()) {
            const back = `${check.login ?? "the bound user"}'s Task Runner stayed full for ${Math.round(inQueue / 60_000)} min`;
            if (await withdrawCall(db, id, `given back: ${back}`, ["queued"])) throw new GivenBackError(back);
            continue;
          }
          const state = check?.state?.() ?? null;
          const limit = check?.login && state !== null ? `${CALL_WAIT_LIMIT} (${check.login}'s runner: ${state})` : CALL_WAIT_LIMIT;
          if (await withdrawCall(db, id, "no helper took the call in time", ["queued"])) throw new WaitLimitError(limit);
          continue;
        }
        const since = queued.queuedSince ?? queued.since;
        const stick = queued.parentId === null ? Infinity : poll.parentLive ? (opts.stickyCap !== false ? since + STICKY_CAP_MS : Infinity) : since + STICKY_MS;
        const due = Math.min(opts.maxWaitMs === undefined ? Infinity : nowMs + opts.maxWaitMs - inQueue, stick);
        // Time in the queue only counts while the call is queued since a time: else the limit does not move toward the clock.
        by = queued.queuedSince === null ? stick : due;
        if (opts.park) await opts.park(due);
        if (nowMs - lastLog >= allocation.logEveryMs) {
          lastLog = nowMs;
          log(`waiting for a user-local helper (${queued.promptId}, ${queued.tier} tier)`);
        }
      }
    }
    // A serve that fails (also one this joined, started by a wake) is made good at the call's next read.
    if (r.state === "leased" && ws && poll.tools) await ws.serve().catch(() => poller.missed(id));
    // A running call needs nothing of this process when the pool's host serves its tools: its end, or its lease's loss, wakes the job.
    if (r.state === "leased" && !ws && opts.park) await opts.park(Infinity, true);
    if (r.progress !== null && r.progress !== lastProgress) {
      lastProgress = r.progress;
      try { opts.onProgress?.(r.progress); } catch { /* progress is best effort */ }
    }
  }
}

/**
 * For the runner: whether a remote call of the job waits in the queue now for a caller that polls it, and when its latest
 * lease began. The runner sums the time in which any call waited (the union, as calls of one job wait side by side).
 */
export async function jobRemoteQueue(db: Db, jobId: number, nowMs: number = Date.now()): Promise<{ queued: boolean; lastLeaseAt: number | null }> {
  return (await runners.loadRemoteQueueStates(db, [jobId], nowMs)).get(jobId) ?? { queued: false, lastLeaseAt: null };
}
