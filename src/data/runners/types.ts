import type { ItemRef } from "../../../web/src/api/types.ts";
import type { HelperStatus, Machine, Readiness, Reserve, TaskBundle, Tier } from "../../remote/protocol.ts";

export type { HelperStatus, Machine, Readiness, Reserve, TaskBundle, Tier };
import type { RefKey } from "../mirror/types.ts";
import type { ToolRow } from "../inference/types.ts";
import type { CallLane } from "./calls-shared.ts";

export type Ref = RefKey;
export type LowerLogin = string;
export type Role = "operator" | "maintainer" | "viewer";

export type CallState = "queued" | "leased" | "done" | "failed";
export type NewCall = {
  promptId: string; promptVersion: string; tier: Tier; effort: string; askedModel: string; bundle: Omit<TaskBundle, "callId">;
  items: ItemRef[]; level: number; maxAttempts: number;
  /** Where the call belongs: the job and step it runs in (`stepOf`) and its queue class and repo (`callQueue`), decided by the caller. */
  job: { jobId: number | null; step: string; stage: number; cls: number; repo: string | null };
  /** A follow-up turn on the session of this call. */
  parentId?: number;
  referenceRepo?: string;
  /** Only this user's own Task Runners take the call. */
  forLogin?: string;
  boundSlot?: boolean;
  /** An unbound call: this user's own Task Runners take it when no shared runner has room (src/remote/calls.ts NewCall.fallbackLogin). */
  fallbackLogin?: string;
  /** The interactive lane for a call whose prompt does not put it there (CallLane); a follow-up keeps its parent's lane. */
  lane?: CallLane;
  /** The workspace whose tools the call uses (remote_calls.workspace_id). */
  workspaceId?: number;
  /** The repos a Task Runner's user needs write permission on, stored for the call (remote_calls.repos); absent: its items' repos and its job's repo. */
  repos?: string[];
  /** With forLogin: a restricted review's call, which that user's restricted Task Runner may lease (src/remote/restricted.ts); a follow-up keeps its parent's. */
  restricted?: boolean;
};
/**
 * What a follow-up turn's resume reads of its parent call: its end, its harness session id, the Task Runner login and credential
 * that ran it, and `tokenLive`: that credential still exists and has not expired.
 */
export type SessionParent = { id: number; state: CallState; sessionId: string | null; userLogin: string | null; tokenId: number | null; endedAt: number | null; tokenLive: boolean };
export type CallSummary = {
  id: number; state: CallState; error: string | null; promptId: string; items: ItemRef[]; userLogin: string | null; ownLane: boolean;
  runId: number | null; since: number; consumedAt: number | null; jobId: number | null;
  /** When the call last went into the queue (ms), while it is queued. */
  queuedSince: number | null;
  /** When the call was last leased (ms). */
  leasedAt: number | null;
};
/** A queued call as claims read it: items parsed, the repos it names, plus the fields the queue view shows. */
export type QueuedCall = {
  id: number; promptId: string; promptVersion: string; tier: Tier; step: string; parentId: number | null; stickyLogin: string | null; seenAt: number;
  timeoutMs: number; refs: ItemRef[]; repos: string[]; releasedBy: string | null; releasedToken: number | null; releasedAt: number | null; releaseWaitMs: number | null;
  forLogin: string | null; boundSlot: boolean; fallbackLogin: string | null; lane: CallLane | null; refusedToken: number | null; pickedBy: string | null; pickedAt: number | null; pickUntil: number | null;
  askedModel: string; queuedMs: number; queuedSince: number | null; error: string | null; level: number; jobId: number | null; since: number;
  /** Queue class and the call's repo: the inputs of the pure queue order. */
  cls: number; repo: string | null;
  /** A workspace session's call, which only the claude harness takes (src/remote/calls.ts leaseOne); absent where it was not read. */
  workspace?: boolean;
  /** A turn of an item session (`remote_calls.item_session`), which the no-taker sweep keeps for its runner's known hold; absent where it was not read. */
  itemSession?: boolean;
  /** A call of a restricted review's run (`remote_calls.restricted`), the only kind a restricted Task Runner leases (src/remote/restricted.ts). */
  restricted?: true;
};
/** `calls` holds the follow-ups first (oldest first), then the other calls oldest first; the pure `sortQueue` of feature code puts them in claim order. */
export type QueueSnapshot = { signature: string; calls: QueuedCall[]; running: { repoN: Map<string, number>; stepN: Map<string, number> } };
export type PollRow = {
  id: number; state: CallState; reply: string | null; error: string | null; progress: string | null; runId: number | null; leasedAt: number | null; attempt: number;
  consumedAt: number | null; usage: string | null; turns: number | null; sessionId: string | null;
  /** A failed call its helper stopped at a progress limit: JSON {limit, lastText} (remote_calls.stop). */
  stop: string | null;
};
/**
 * The waits' fields of a queued call; `repos` are the repos of its items and its own repo, as in QueuedCall; `roomSeenAt`: when a
 * give-back check first found its bound login able to take it or not full (`room_seen_at`), else null; `refusedToken`: the runner
 * token whose model declined the call (`refused_token`), else null.
 */
export type QueuedWait = { parentId: number | null; queuedMs: number; queuedSince: number | null; since: number; promptId: string; tier: Tier; repos: string[]; roomSeenAt: number | null; refusedToken: number | null };
/**
 * `parentLive`: for a queued follow-up, the helper that ran its parent holds a lease that heartbeats or reported its status lately
 * (STATUS_FRESH_MS). `parentSlotBusy`: for a queued follow-up, another lease of that helper runs in the path root its parent ran in
 * (a macOS slot, whose claims alone offer the session), so the follow-up waits for that lease to end.
 */
export type CallPoll = { call: PollRow | null; liveness: { alive: boolean; since: number }; lost: boolean; gone: boolean; parentLive: boolean; parentSlotBusy: boolean; queued: QueuedWait | null };

export type UserSettings = {
  reserve: Reserve; repos: string[]; interactiveSlots: number | null; manualOnly: boolean;
  skipTasks: string[]; taskItems: "all" | "started" | "mine"; runnerPrivate: boolean;
  /** Fix red main on the user's Task Runners (src/remote/fix-red-main.ts): main-fix calls of `fixRedMainRepos` (empty: every repo), Manual only or not. */
  fixRedMain: boolean; fixRedMainRepos: string[];
};
export type RunnerRow = {
  tokenId: number; login: string; role: Role | null; label: string | null; machine: Machine | null; helperVersion: string | null; createdAt: string; expiresAt: string;
  canAgent: boolean; canAnswer: boolean; readiness: Readiness | null; until: string | null; reason: string | null; harness: string | null;
  models: Partial<Record<Tier, string>>; reserve: Reserve | null; usage: unknown; reportedAt: number | null; slots: number | null; busy: number | null;
  lastError: string | null; idleClaimAt: number | null; idleTiers: Tier[] | null;
  /** When the runner's harness login renews, while its claims name less login room than LOGIN_CUT_MIN_MS (src/remote/view.ts; remote_helpers.login_renews_at, src/remote/calls.ts noteLoginRoom). */
  loginRenewsAt?: number | null;
  /** Whether the runner runs an interactive lane, as its last status reported (HelperStatus.interactiveLane); null: not reported. */
  interactiveLane?: boolean | null;
  /** The runner's Max calls at once (remote_helpers.max_calls, DEFAULT_MAX_CALLS when unset): the most leases it holds outside the own lane. */
  maxCalls: number;
  /** Leases outside the own lane. */
  leased: number; ownLaneLeased: number; beatAt: number | null;
  /**
   * A restricted Task Runner's credential (src/remote/restricted.ts): its `role` is null whatever its login's access row says, so it
   * takes no call by any rule but its own, and the snapshot keeps it apart (RunnerSnapshot.restricted).
   */
  restricted?: true;
  /**
   * Of `leased`, those of background calls: bound to nobody (no for_login, no fallback_login) and off the Interactive slots, such
   * as classify, duplicates and the self-eval. A person's queued core task is bound past them: its call then ranks ahead of every
   * such call at the runner's next claim (src/remote/calls.ts claimOrder), so a stream of short background calls cannot hold the slot.
   */
  yielding: number;
};
/** Rows of the workflow module's started-work load: live workflows and the PR each implement workflow works on. */
export type StartedWork = {
  /** Items with started work (src/data/control/started.ts loadStartedWork): the goal and state of their item core row. */
  live: { repo: string; number: number; goal: string; state: string; started_by: string; approved_by: string | null }[];
  prs: { repo: string; prNumber: number; started_by: string; approved_by: string | null }[];
};
/**
 * A login's leased calls: in its slots (`leased`, of them `bound` to it), and on its Interactive slots (`interactive`, of them
 * `asks`: other people's questions to an item's session).
 */
export type LoginLeases = { leased: number; interactive: number; bound: number; asks: number };

export type RunnerSnapshot = {
  at: number; runners: RunnerRow[]; settings: Map<LowerLogin, UserSettings>; cooled: Map<number, { until: string; reason: string }>;
  denied: ReadonlySet<string>;
  /** Leases by user outside the own lane (`leased`), of them those of calls bound to the user (`bound`: NewCall.forLogin), and own-lane interactive ones. */
  leasedByLogin: Map<LowerLogin, LoginLeases>; started: StartedWork;
  /**
   * The restricted Task Runners (src/remote/restricted.ts), apart from `runners`, so no routing, room or listing of shared runners sees
   * them; absent: none read. `reviewMarks`: the review-channel mark of each item whose review a review channel started, by `repo#number`.
   */
  restricted?: RunnerRow[]; reviewMarks?: ReadonlyMap<string, ReviewChannelMark>;
};
/**
 * An item's review-channel mark (data/discord reviewChannelMarks): who started its review there, and when. `counted`: whether that start
 * counts toward its poster's daily limit of reviews on shared Task Runners (`discord_review_starts.shared`; true when its row is older
 * than the limit's window, where it would count for nothing); `used`: how many of the poster's starts in the window count.
 */
export type ReviewChannelMark = { login: string; at: string; counted?: boolean; used?: number };
export type LiveLease = {
  id: number; jobId: number | null; runId: number | null; login: string; promptId: string; items: ItemRef[]; repo: string | null; root: string | null;
  /** The repos the call names for eligibility (callRepos): its stored list, else its items' repos and its job's repo. */
  repos: string[];
  secretHash: string; tokenId: number | null; tier: Tier; model: string | null; askedModel: string; step: string; attempt: number; maxAttempts: number;
  leasedAt: number | null; parentId: number | null; forLogin: string | null; refusals: number; setupRetries: number;
  /** The lease's own time limit when it was cut below the call's (LeaseRequest.timeoutMs), and when its run started. */
  leaseTimeoutMs: number | null; startedAt: number | null;
  /** The call's own time limit (`timeout_ms`, the bundle's cap). */
  timeoutMs: number;
  /** Whether the call is a workspace session call (workspace_id set or referenced by workspaces.remote_call_id). */
  workspace: boolean;
};
export type HelperInfo = {
  tokenId: number; label: string | null; readiness: Readiness | null; until: string | null; reason: string | null; fresh: boolean; lastSeen: string | null;
  harness: string | null; models: Partial<Record<Tier, string>>; reserve: Reserve | null; usage: unknown; slots: number | null; machine: Machine | null;
  helperVersion: string | null; createdAt: string; expiresAt: string; canAgent: boolean; canAnswer: boolean; cooledUntil: string | null; cooledReason: string | null;
  /** Calls running now and the last error, as the helper last reported them. */
  busy: number | null; lastError: { text: string; at: string } | null;
  /** The runner's Max calls at once. */
  maxCalls: number;
};

export type ClaimCaller = { tokenId: number; login: string; role: Role; claimId?: string };
export type ClaimFacts = {
  role: Role | null; idle: boolean; cooled: { until: number; reason: string } | null; settings: UserSettings;
  /** The calling runner's Max calls at once, and its leases outside the own lane; the user's interactive-lane leases. */
  maxCalls: number; leased: number; interactive: number;
  signature: string; orphan: { id: number; runId: number | null; leaseSecretHash: string | null } | null; liveness: { alive: boolean; since: number };
  lost: number[]; gone: number[];
};
export type LeaseSource = {
  bundle: string; baseStdin: string | null; jobId: number | null; step: string; stage: number; promptId: string; promptVersion: string; askedModel: string; items: ItemRef[];
};
/** What a lease records of the claim. */
export type LeaseClaim = { harness: string; harnessVersion: string; root?: string | null; requestId?: string | null; ownLane?: boolean; /** The lease can be steered (remote_calls.steer). */ steer?: boolean };
export type LeaseRequest = {
  id: number; caller: ClaimCaller; claim: LeaseClaim; model: string; now: number;
  /** Leases the calling runner may hold outside the own lane (null: no limit), and its user's interactive-lane leases. A lane lease counts toward no limit but its own. */
  caps: { perRunner: number | null; interactive: number | null };
  /** The call is for work the caller started or approved: checked in the lease statement; else the Manual only rules apply. */
  started: boolean;
  /** A restricted Task Runner's lease (src/remote/restricted.ts): only a call marked restricted, and bound to the caller, is taken. */
  restricted?: boolean;
  /** With `started`, or for a call bound to another person: the runner credentials whose reported model serves the call's tier. */
  tierTokens?: readonly number[];
  clearIdle: boolean; source: LeaseSource;
  /** The lease's time limit when it is shorter than the call's own (the room left on the claim's harness login); null or absent: the call's own. */
  timeoutMs?: number | null;
  /** The run's stored prompt: `inference.packPrompt` of the harness-worded bundle, scrubbed by the caller. */
  prompt: Uint8Array;
  /** A bundle whose text was rewritten for this lease (a workspace session's resume note) and the text it was rewritten from. */
  rewrite: { bundle: string; baseStdin: string } | null;
  /** Asked inside the lease transaction before anything is written: false when no one waits for the reply any more. */
  live: () => boolean;
};
export type Lease = { id: number; secret: string; runId: number | null; bundle: string; attempt: number };
export type ExpiryResult = { requeued: number[]; failed: number[]; withdrawn: number[]; beaten: number[] };
/** A validated reply, its path root already taken off the text and the tool rows; `usage` is the stored usage object. */
export type ParsedSubmit = {
  reply: string; model: string; usage: unknown; turns: number | null; sessionId: string | null; tools: Omit<ToolRow, "runId">[]; durationMs: number;
};
export type SubmitResult = { accepted: boolean };
/** Where a call the model's safety filter declined runs once more: on another runner (`token` is the one that declined) or on a lower tier; null: nowhere. */
export type RefusalRetry = { token: number } | { tier: Tier; model: string } | null;

/**
 * What the pick rules read. `callState` is the call's state (null: no such call); `call` is read whatever its state. `runners` are the
 * user's live Task Runner credentials and `cooled` the live cool-offs among them. `pickerLogins` are the lowercase logins whose picks count now. `cap`: how long a new pick counts, in ms
 * (null: until it ends otherwise). `max`: the most live picks one user holds whatever their slots (`PICKS_MAX`).
 */
export type PickContext = {
  call: QueuedCall | null; callState: CallState | null; runners: RunnerRow[]; livePicks: number; cooled: Map<number, { until: string; reason: string }>;
  pickerLogins: string[]; cap: number | null; max: number;
};
/** `limit`: the user already holds `max` live picks; `taken`: another user's pick counts, or the call is no longer queued. */
export type PickResult = "picked" | "limit" | "taken";
export type ReadyRunner = { tokenId: number; login: string; role: string; manual: boolean; tiers: ReadonlySet<Tier>; free: number; repos: ReadonlySet<string> | null; skip: ReadonlySet<string> };
export type TakerSweepPlan = { insertRepos: string[]; deleteRepos: string[]; mark: number[]; clear: number[]; withdraw: { id: number; reason: string }[] };
export type SweepState = { snapshot: RunnerSnapshot; queue: QueueSnapshot; pipelineRepos: string[]; noTakerRepos: Map<string, number>; marked: Map<number, number> };
/**
 * Queued calls with a live caller, counted past each bucket's limit (`queuedMs`, the tier's `tierWaitMs`, `interactiveWaitMs`): `n` of them and
 * `oldestMs`, the epoch ms the oldest was queued (null when none). `ready` counts live credentials with a fresh, ready status, `manualOnly` those of
 * them whose user is Manual only. `noTakerRepos` are the pipeline-on repos marked without a taker for `noTakerMs`, with the mark's epoch ms.
 */
export type RunnerHealth = {
  queued: { total: number; oldestMs: number | null; byTier: Record<string, { n: number; oldestMs: number | null }>; interactive: { n: number; oldestMs: number | null } };
  lastLeaseAt: number | null; ready: number; manualOnly: number; noTakerRepos: { repo: string; since: number }[]; operatorRunners: { login: string; interactiveSlots: number | null }[];
};
export type RelayedCheck = { id: number; runId: number | null; input: string };
export type NewPassage = { callId: number; runId: number | null; login: string; repo: string; passageId: number; page: string; at: number };
