// The pipeline's stages in one place: runner steps, lanes, limits, models and prompts. Plain data with type-only imports,
// so the dashboard bundle and the runner both load it. No Node imports, no prompt texts. What an item waits for is the
// item core's (src/item/contract.ts WAIT_TABLE); the support steps here retry on the runner's own failure backoff.
import { CI_READ_PER_REPO, CI_REPORT_MIN_MS, CI_SETTLE_MIN_MS, INBOX_LEASE_MS, INFRA_RECHECK_MS, infraRetryMs, OFF_DEFAULT_RECHECK_MS, OWN_CI_BACKOFF_MS, UPSTREAM_POLL_MS } from "../item/contract.ts";
import { RATE_LIMIT_RETRY_MS } from "../effects/contract.ts";
import { INFRA_BACKOFF_MS, INFRA_FAILURES_MAX, INFRA_GIVE_UP_MAX, INFRA_SAME_MAX } from "../task/contract.ts";
import { SOON_RETRY_MIN, TRANSIENT_BACKOFF_MIN, UNCLEAR_BACKOFF_MIN } from "../merge/retry.ts";

/** Why a frozen feature's steps and commands refuse: the item core replaced the machinery they ran on. */
export const OFF = {
  security: "security scans and fixes are off until they are rebuilt on the new core",
  nightly: "the nightly checks are off until they are rebuilt on the new core",
  areas: "areas are off until they are rebuilt on the new core",
} as const;

export type StageId = "synced" | "classify" | "priority" | "dupes" | "labels" | "core" | "status" | "checks";

export type StageDef = {
  id: StageId;
  title: string;
  /** Position in the pipeline, from 1. */
  order: number;
  /** Stage number stored in agent_runs.stage. */
  runStage: number;
  /** The "## " heading of the stage's section in docs/pipeline.md. */
  docSection: string;
  /** Plain words, for the README table. */
  description: string;
  /** auto: runs on its own; steps: runner steps. */
  mode: "auto" | "steps";
  /** Runner steps the stage owns. label: the name in the daily limits table, for steps with a limit. limit: default items per day when no row exists (null: limited by setting only, absent: not limited). seeded: the value src/schema.sql inserts into a new database. */
  steps: { name: string; maxMin: number; label?: string; limit?: number | null; seeded?: number; zeroOnly?: boolean }[];
  /** Autopilot lanes. order is the lane's place in the autopilot's pass. */
  lanes: { name: string; steps: string[]; order: number }[];
  models: { model: "jev" | "haiku" | "sonnet" | "opus" | "local"; use: string; remark?: string }[];
  promptIds: string[];
  /** The `stage` label of the stage's prompts: equal, or followed by " (...)". */
  promptStage: string;
  writes: { what: string; approval?: "label" | "comment" | "push" | "fix" | "merge" | "ci" | "main-fix" | "status" }[];
  /** What stops for a person, or null. */
  person: string | null;
  /** Present while the stage is switched off: why. Its steps refuse, and My tasks does not offer it. */
  off?: string;
};

export const STAGES: StageDef[] = [
  {
    id: "synced", title: "Synced", order: 1, runStage: 1, docSection: "Sync", mode: "auto",
    description: "Mirrors every issue, PR and comment of the tracked repos into the local database, from GitHub App webhooks within seconds and from a backstop poll, reads the CI state of each default branch every 2 minutes, and makes a vector of each item's title and body for similar-item search.",
    steps: [{ name: "embed", maxMin: 60, label: "Embed", limit: null }, { name: "main-ci", maxMin: 10 }],
    lanes: [{ name: "embed", steps: ["embed"], order: 3 }],
    models: [{ model: "local", use: "Embeds each item's title and body" }],
    promptIds: [], promptStage: "Synced",
    writes: [],
    person: null,
  },
  {
    id: "classify", title: "Classify", order: 2, runStage: 2, docSection: "Classify", mode: "steps",
    description: "Gives each open item one type label and two flags (security, needs decision). Jev goes first and Haiku gives a second opinion where Jev is unsure. The classification feeds the automatic merge rule.",
    steps: [{ name: "classify-new", maxMin: 20, label: "Classify", limit: null }, { name: "classify-all", maxMin: 120 }, { name: "areas-propose", maxMin: 30 }, { name: "areas-suggest", maxMin: 30 }, { name: "areas-rescan", maxMin: 30 }],
    lanes: [{ name: "classify", steps: ["classify-new"], order: 0 }],
    models: [
      { model: "jev", use: "Classifies every item first", remark: "Reports how sure it is; at 90 % or more it matched maintainers' labels 98 % of the time" },
      { model: "haiku", use: "Second opinion where Jev is unsure", remark: "Does every item while Jev is unavailable" },
      { model: "sonnet", use: "Area suggestions" },
      { model: "opus", use: "Proposes area lists" },
    ],
    promptIds: ["classify.jev", "classify.haiku", "areas.jev", "areas.haiku", "areas.propose", "areas.suggest"], promptStage: "Classify",
    writes: [],
    person: null,
  },
  {
    id: "priority", title: "Priority", order: 3, runStage: 2, docSection: "Priority", mode: "steps",
    description: "Gives each open item a level from P0 to P4, then orders the merge queue and the waiting tasks by a work rank.",
    steps: [{ name: "prioritize", maxMin: 30, label: "Priority", limit: null }, { name: "rank", maxMin: 10 }],
    lanes: [{ name: "priority", steps: ["prioritize"], order: 1 }, { name: "rank", steps: ["rank"], order: 2 }],
    models: [{ model: "jev", use: "Picks the level" }, { model: "haiku", use: "Decides where Jev is unsure" }],
    promptIds: ["priority.jev", "priority.haiku"], promptStage: "Priority",
    writes: [],
    person: null,
  },
  {
    id: "dupes", title: "Duplicates", order: 4, runStage: 3, docSection: "Duplicates", mode: "steps",
    description: "Finds items that describe the same bug or request as another open item, or one closed in the last year, and compares each group. A duplicate is a signal on the items; it closes nothing and never holds a started item.",
    steps: [{ name: "dupes", maxMin: 10, label: "Duplicates", limit: null }, { name: "dupes-compare", maxMin: 50, label: "Compare duplicate groups", limit: 200 }],
    lanes: [{ name: "dupes", steps: ["dupes"], order: 4 }, { name: "dupes-compare", steps: ["dupes-compare"], order: 5 }],
    models: [
      { model: "jev", use: "Judges each candidate pair first" },
      { model: "haiku", use: "Settles pairs Jev is unsure of" },
      { model: "opus", use: "Compares each group of pull requests" },
      { model: "sonnet", use: "Compares each group of issues" },
    ],
    promptIds: ["dupes.jev", "dupes.haiku", "dupes.compare-prs.opus", "dupes.compare-issues.sonnet"], promptStage: "Duplicates",
    writes: [],
    person: null,
  },
  {
    id: "labels", title: "Labels", order: 5, runStage: 4, docSection: "Label", mode: "steps",
    description: "Writes each settled type label and flag, and the priority label of pull requests, to GitHub in repos whose switch is on. A label a person set is never changed.",
    steps: [{ name: "labels-ensure", maxMin: 10 }, { name: "labels-apply", maxMin: 30, label: "Label", limit: null }],
    lanes: [{ name: "labels", steps: ["labels-apply"], order: 6 }],
    models: [],
    promptIds: [], promptStage: "Label",
    writes: [{ what: "Type, flag and priority labels", approval: "label" }],
    person: "Automatic work on, or a person's start",
  },
  {
    id: "core", title: "Item work", order: 6, runStage: 6, docSection: "Item work", mode: "steps",
    description: "Carries every item a maintainer started or approved, and every item the automatic merge rule takes, through to merge: one state per item, tasks (review, fix, CI fix, conflict, update, implement, free-form requests) in a workspace session on the item's own branch, one gate for every push, and the merge queue. It stops only for a hard blocker, with one question to the repo's maintainers.",
    steps: [{ name: "item", maxMin: 10 }, { name: "task", maxMin: 60 }, { name: "merge", maxMin: 15 }, { name: "effects", maxMin: 15 }, { name: "status", maxMin: 10 }, { name: "sweep", maxMin: 15 }, { name: "estimates", maxMin: 15 }, { name: "read", maxMin: 10 }, { name: "workspace-try", maxMin: 160 }, { name: "groom", maxMin: 30 }],
    lanes: [{ name: "groom", steps: ["groom"], order: 7 }],
    models: [
      { model: "opus", use: "Reviews, fixes and implements in the item's workspace session", remark: "Every claim of a review needs path:line" },
      { model: "sonnet", use: "Fixes, CI fixes and conflict merges in the item's workspace session" },
      { model: "sonnet", use: "Reads a standing changes-requested review before a review takeover: concrete changes or an objection" },
      { model: "opus", use: "Proves a review takeover's changes point by point before the review is dismissed", remark: "Every point needs path:line, checked at the head" },
      { model: "haiku", use: "Reads a free-form answer or command where Jev is unsure" },
      { model: "jev", use: "Reads free-form answers and commands first" },
      { model: "sonnet", use: "Checks whether the work an issue AutoCraft filed asks for landed on the default branch", remark: "Every place of its evidence needs path:line, checked at the default branch head" },
    ],
    promptIds: [
      "item.session", "task.review.full", "task.review.delta", "task.review.final", "task.review.post-merge", "task.review.fix-check", "task.review.issue", "task.investigate",
      "task.fix", "task.ci-fix", "task.conflict", "task.implement", "task.do", "interactive.ask", "task.push-check", "takeover.classify", "takeover.proof", "groom.confirm",
    ],
    promptStage: "Item work",
    writes: [
      { what: "Push to the PR branch, through the gate", approval: "push" },
      { what: "Branch and pull request of an implementation", approval: "fix" },
      { what: "Merge, directly when its CI is fresh or in a batch", approval: "merge" },
      { what: "Approval of held workflow runs, and reruns of failed CI jobs", approval: "ci" },
      { what: "Review comment, follow-up issue, question to the author or the maintainers", approval: "comment" },
      { what: "Close of an issue AutoCraft filed whose work landed on the default branch, with a comment; a comment on what is still missing", approval: "comment" },
    ],
    person: "Hard blockers only: scope, author work nobody approved, a step failing twice",
  },
  {
    id: "status", title: "Status comments", order: 7, runStage: 6, docSection: "Status comments", mode: "steps",
    description: "Keeps one status comment per pull request and issue up to date with its state line, in repos that are on and on every item a person started or approved. The item work's status step queues it and its effects step writes it.",
    steps: [],
    lanes: [],
    models: [],
    promptIds: [], promptStage: "Status comments",
    writes: [{ what: "One status comment per PR, edited in place", approval: "status" }],
    person: null,
  },
  {
    id: "checks", title: "Nightly checks and self-evaluation", order: 8, runStage: 8, docSection: "Nightly checks and self-evaluation", mode: "steps",
    description: "Runs the hourly self-evaluation of AutoCraft's own records while the setting eval_repo names a repo. The nightly checks are off with the new core and are rebuilt on it later.",
    steps: [{ name: "nightly", maxMin: 10, label: "Nightly checks" }, { name: "eval", maxMin: 90 }],
    lanes: [{ name: "eval", steps: ["eval"], order: 9 }],
    models: [{ model: "opus", use: "Investigates self-evaluation causes and grooms their issues", remark: "Reads the eval repo's code; every claim needs path:line" }],
    promptIds: ["eval.investigate", "eval.groom"], promptStage: "Self-evaluation",
    writes: [{ what: "Self-evaluation issue, comment, close or issue edit on the eval repo (setting eval_repo)" }],
    person: null,
    off: OFF.nightly,
  },
];

/**
 * Floor of the longest run of a job of a step, in minutes (StageDef.steps[].maxMin): about twice the longest realistic job.
 * The runner's deadline is the larger of this and the bound the code allows (src/runner/deadlines.ts: model calls and lint
 * rounds times the job's items); it stops a job past it and fails it. A step with no registry entry (the security steps) gets
 * DEFAULT_STEP_MAX_MIN.
 */
export const DEFAULT_STEP_MAX_MIN = 60;
export function stepMaxMin(step: string): number {
  for (const s of STAGES) for (const x of s.steps) if (x.name === step) return x.maxMin;
  return DEFAULT_STEP_MAX_MIN;
}

export function stageById(id: StageId): StageDef {
  const s = STAGES.find((x) => x.id === id);
  if (!s) throw new Error(`unknown stage ${id}`);
  return s;
}

/** The stage that owns a runner step. */
export function stageOfStep(step: string): StageDef | undefined {
  return STAGES.find((s) => s.steps.some((x) => x.name === step));
}

export function stagesInOrder(): StageDef[] {
  return [...STAGES].sort((a, b) => a.order - b.order);
}

/** Every autopilot lane with its stage, in the autopilot's order. */
export function lanesInOrder(): { name: string; steps: string[]; order: number; stage: StageId }[] {
  return STAGES.flatMap((s) => s.lanes.map((l) => ({ ...l, stage: s.id }))).sort((a, b) => a.order - b.order);
}

/** Steps that have a daily limit setting. */
export function limitSteps(): string[] {
  return STAGES.flatMap((s) => s.steps.filter((x) => x.limit !== undefined).map((x) => x.name));
}

/** Default items per day of the steps that have one. */
export function defaultPerDay(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const s of STAGES) for (const x of s.steps) if (typeof x.limit === "number") out[x.name] = x.limit;
  return out;
}

/** Steps whose limit may only be none or 0. */
export function zeroOnlySteps(): string[] {
  return STAGES.flatMap((s) => s.steps.filter((x) => x.zeroOnly).map((x) => x.name));
}

/**
 * The core's timers: every time-based wait outside the item waits of WAIT_TABLE (src/item/contract.ts). Each one is
 * registered here with its period; src/runner/core-schedule.ts and src/item/sweep.ts hold the same values as constants (a test
 * keeps them equal), and `pnpm docs` prints this table under the wait kinds.
 */
/**
 * A call whose person's own Task Runner is its fallback (started work, NewCall.fallbackLogin) waits this long for a shared runner
 * while the shared runners report room; then the person's own runner may take it too (src/remote/calls.ts claimOrder).
 */
export const POOL_ROOM_WAIT_MS = 60_000;
/**
 * A Discord call (discord.*) goes to a shared Task Runner's Interactive slot first: a runner whose settings take the call but not
 * everything passes it over this long while a shared runner reports a free Interactive slot for it (src/remote/calls.ts claimOrder).
 * Short: the bot withdraws a Discord call no runner took within seconds (src/discord/limits.ts DISCORD_TAKE_WAIT_MS).
 */
export const DISCORD_SHARED_FIRST_MS = 2_000;

// The bounded merge train's timers (src/merge/train). Quiet time and the hold limit are per-repo settings (merge_quiet_minutes,
// merge_hold_minutes), approved by the owner as timed waits; the values here are their defaults and bounds.
/** Quiet time when the repo sets none: a burst of approvals closes once none arrived for this long. */
export const TRAIN_QUIET_DEFAULT_MS = 2 * 60_000;
/** The automatic hold limit is the repo's CI time C / 6, clamped to these bounds. */
export const TRAIN_HOLD_AUTO_MS: readonly [min: number, max: number] = [5 * 60_000, 15 * 60_000];
/** The repo's CI time C while it has no green car run and no CI median of its default branch. */
export const TRAIN_CI_FALLBACK_MS = 30 * 60_000;
/** Most CI runs in flight for one repo when the repo sets none (merge_runs, K); the pace between car starts is C / K. */
export const TRAIN_RUNS_DEFAULT = 4;
/** A push to the default branch outside the landing queue is rebuilt on once the branch has not moved for this long, so a burst of such pushes costs one rebuild. */
export const OUTSIDE_SETTLE_MS = 3 * 60_000;
/** The longest the train waits for a series of outside pushes to settle, from its first push. */
export const OUTSIDE_SETTLE_MAX_MS = 15 * 60_000;
/** The waits before a car whose push or PR creation failed is tried again, one per failure in turn (the last repeats). */
export const CAR_PUBLISH_RETRY_MIN: readonly number[] = [1, 2, 4, 8, 16, 30];
/** The waits before the train reads a PR head again that its clone could not read twice in a row, one per failure in turn from the second; after the last only a new head or new code ends the wait. */
export const HEAD_UNREADABLE_RETRY_MIN: readonly number[] = [10, 30, 60];
/** Push or PR-creation failures after which a car ends and its PRs go back to the queue. */
export const CAR_PUBLISH_TRIES = 5;
/** The waits before a repo's next car starts after cars in a row failed to publish, one per failure in turn; after the last only a change ends the wait (pass.ts publishBackoff). */
export const CAR_PUBLISH_BACKOFF_MIN: readonly number[] = [30, 60, 120, 240];
/** How long a car in a repo with no CI waits for AutoCraft's build of its tip before the build counts as lost. */
export const CAR_BUILD_MAX_MS = 3 * 3600_000;
/** How long a merge train car waits for the lockfile rebuild of its repin before the repin counts as failed. */
export const REPIN_LOCK_MAX_MS = 60 * 60_000;
/** The waits before a car's tip build is queued again after a build-environment error, from the second retry on (the first is at once). */
export const CAR_BUILD_RETRY_MIN: readonly number[] = [5, 10, 20, 30];
/** The least a red car waits for its triage session (src/merge/train/failure.ts carFixWaitMs: twice the repo's CI time, at least this). */
export const CAR_FIX_WAIT_MIN_MS = 60 * 60_000;
/** The least a red car keeps new cars off it (src/merge/train/failure.ts redHoldMs: twice the repo's CI time, at least this). */
export const RED_HOLD_MIN_MS = 60 * 60_000;
/** The default hours a writer's changes-requested review stands with no activity of the author before a review takeover (setting review_takeover_hours). */
export const REVIEW_TAKEOVER_DEFAULT_MS = 24 * 3_600_000;
/** The period at which the planner checks again a PR whose reviews could not be read at the landing (src/merge/changes-requested.ts); it stays held until a read succeeds. */
export const REVIEW_READ_RETRY_MS = 10 * 60_000;

/**
 * The waits before a failed pipeline job runs again when its error names nothing that would change (src/runner/retry-on.ts),
 * one per failure in a row; the failure after the last waits for new code.
 */
export const RETRY_BACKOFF_MIN: readonly number[] = [1, 2, 4, 8, 16];
/** The least wait after a pipeline job stopped at its deadline that saved nothing: each try is paid work up to the deadline. */
export const RETRY_DEADLINE_MIN_MS = 3600_000;

/** The waits after Jev answered 429 without a Retry-After, one per rate-limited period in a row (the last repeats). */
export const JEV_RATE_LIMIT_BACKOFF_MIN: readonly number[] = [1, 2, 4, 8, 15];

/** Items AutoCraft writes labels to in one clock hour on items no person started (a backfill after a label set changes), counted as audit rows of label writes, one per item; the rest wait for the next hour. */
export const LABEL_AUTO_PER_HOUR = 300;

export type CoreTimer = { name: string; why: string; everyMs: number | readonly number[]; showsAs: string };
export const CORE_TIMERS: CoreTimer[] = [
  { name: "Merge queue poll", why: "A merge queue or batch waits on CI or mergeable state, which move outside AutoCraft; the merge job polls them", everyMs: 60_000, showsAs: "The item's `ci` or `github` wait" },
  { name: "CI read", why: `The checks of a PR with a goal change on GitHub; the merge job reads them when none are stored at its head, and at most once a period while the mirror's CI state differs from the stored one, the item waits \`ci\` on its head, or GitHub has not computed its mergeable state. Each repo reads at most ${CI_READ_PER_REPO} PRs a period: heads with no reading first, then the re-reads, each with the items AutoCraft works on first (in the merge queue or a car, then approved, then started); a repo read in parts keeps the parts that read when another fails`, everyMs: 60_000, showsAs: "The item's `ci` or `github` wait" },
  { name: "Landing queue quiet time", why: "Approved PRs wait in the repo's merge queue while approvals keep arriving: the next car closes once none arrived for the repo's quiet time (setting merge_quiet_minutes, 0 to 30), so a burst goes into one car. The hold limit bounds it", everyMs: TRAIN_QUIET_DEFAULT_MS, showsAs: "The item's `ci` wait on the queue (quiet, until …)" },
  { name: "Landing queue hold limit", why: "A car closes once the oldest waiting PR has waited this long, even while approvals keep arriving: the repo's setting merge_hold_minutes (1 to 120), or by default its CI time / 6, between 5 and 15 minutes", everyMs: [...TRAIN_HOLD_AUTO_MS], showsAs: "The item's `ci` wait on the queue (hold, until …)" },
  { name: "Landing queue pace", why: "With cars in flight, the next car starts at least the repo's CI time / K after the last one started (K: merge_runs, default 4), so stacked runs spread over the CI time. Shown at the fallback CI time of 30 minutes. A car landing or ending re-checks it", everyMs: TRAIN_CI_FALLBACK_MS / TRAIN_RUNS_DEFAULT, showsAs: "The item's `ci` wait on the queue (pace, until …)" },
  { name: "Landing queue value test", why: "With cars in flight, a closed car stacks on them only when its PRs save more waiting than its CI run costs (`n × L ≥ beta × C × P`, P the chance another approval arrives before the newest run ends). It has no end time: each merge queue poll checks it again, and a new approval or a run ending changes it", everyMs: 60_000, showsAs: "The item's `ci` wait on the queue (value)" },
  { name: "Car CI report bound", why: "No check reported on a car's tip at twice the repo's CI time (at least 30 minutes) after its PR opened: the car is rebuilt once, which starts its CI again; still silent at the rebuilt car's own bound, it fails as a failure with no culprit", everyMs: CI_REPORT_MIN_MS, showsAs: "The car's summary; the item's `ci` wait on the car" },
  { name: "Car culprit call", why: "A red car of two or more PRs whose log traces to no PR, and whose triage gave no verdict, queues one model call that names the culprits or says the failure is a flake, and waits until the call ends; no timer bounds it. Each merge pass looks at the call once until it ends. No sure answer, an unreadable reply or a call that ends failed counts as no culprit", everyMs: 60_000, showsAs: "The car's summary; the item's `ci` wait on the car" },
  { name: "Car triage", why: "A red car whose log traces to no PR, with a failure the red-main check finds is the cars' own, waits for its triage, a ci-fix session of the car on its last PR that judges the failure and fixes it where the fix is clear, and, after a fix, for that PR to be back in the merge queue; the wait ends at twice the repo's CI time after the ask, at least this long. Then a session still running is cancelled and the car is handled as a red car with no triage. Each merge pass looks at the task once", everyMs: CAR_FIX_WAIT_MIN_MS, showsAs: "The car's summary (until …); the item's `task` wait (ci-fix)" },
  { name: "Red car hold", why: "While the lowest red car with new failures, or with a failure not read yet while the car below still runs, waits for its triage or for the car below, no new car is stacked on it, since a car on top of it could not land either; its PRs wait in the queue and are packed once the red car is resolved. A red car's PRs moved to the top of the landing queue hold the same way while their triage runs, even while their new CI runs, but not once that CI is green. The hold ends at twice the repo's CI time after the car's first failed job (before the move, for moved PRs), at least this long, whatever it still waits for", everyMs: RED_HOLD_MIN_MS, showsAs: "The item's `ci` wait in the queue (the failed car ahead to be resolved)" },
  { name: "Car conflict resolution", why: "A PR that does not merge cleanly onto its car's base waits for AutoCraft's conflict task at that base, and joins the last layer of a car once the resolution exists; one whose changes conflict with those of a PR whose resolution comes first waits in the queue until that resolution is in a car or its task ended; the task's own limits bound it", everyMs: 60_000, showsAs: "The item's `task` wait (conflict)" },
  { name: "Red-main tip run", why: "A new failure no PR of a car explains, or the same new failure in two cars with different PRs, reruns CI once on the default branch's tip and waits for that run, under the CI report bound; a run that fails the same way adds the failure to the baseline and starts Fix red main. Merging goes on meanwhile", everyMs: 60_000, showsAs: "The car's summary" },
  { name: "Outside push settle", why: "A push to the default branch that the landing queue did not make (a PR merged on GitHub, a direct push) invalidates every car built on the old head. With cars in flight, the train waits until the branch has not moved for this long, at most the second period after the first push of the series, and then rebuilds every car once on the last head, so a burst of such pushes costs one rebuild instead of one per push. Nothing lands or starts meanwhile; the cars' CI runs on", everyMs: [OUTSIDE_SETTLE_MS, OUTSIDE_SETTLE_MAX_MS], showsAs: "Job log of the merge queue (rebuilt once it stays there, at … at the latest)" },
  { name: "Car publish retry", why: "A car whose branch push or PR creation failed is tried again after each period in turn; the fifth failure ends the car, and its PRs go back to the queue. A car whose tip is no longer in the git cache counts no try: it is rebuilt on its base at once, as the same commit", everyMs: CAR_PUBLISH_RETRY_MIN.map((m) => m * 60_000), showsAs: "The car's summary (the publish error); the item's `ci` wait on the car" },
  { name: "Unreadable PR head", why: "A PR whose head AutoCraft's clone cannot read (objects missing under its commit) has the clone repaired from a fresh fetch of that commit when a car is built, and waits for the next car while the cars are built from the other PRs. The next pass reads it again; from the second failure in a row at the same head it stays out of cars for each period in turn, then is read again; after the failure that follows the last period it stays out until a new head or a new AutoCraft release. A new head ends it at any time", everyMs: HEAD_UNREADABLE_RETRY_MIN.map((m) => m * 60_000), showsAs: "The item's `ci` wait in the landing queue (its head could not be read)" },
  { name: "Car publish backoff", why: "After cars in a row of a repo failed to publish (a GitHub outage, a refused push), its next car starts only after each period in turn, counted from the last failure of the last 24 hours. After the failure that follows the last period the next car starts only once something it depends on changed since that failure: a new AutoCraft release, a move of the default branch, or a PR queued. Its PRs wait in the queue meanwhile; a car whose PR opens ends the series", everyMs: CAR_PUBLISH_BACKOFF_MIN.map((m) => m * 60_000), showsAs: "Job log of the merge queue (the next car starts after …)" },
  { name: "Review read retry", why: "A landing reads each PR's reviews live first and skips the pass when a read fails; after three failed reads in a row the PR leaves its car, so the rest lands (under a car above the landing that waits for its triage, or is paused for one, it stays and nothing lands until the triage ends, unless that car is an unstarted moved car whose triage still runs), and stays out of new cars until a read of its reviews succeeds (the mirror's sync or the next landing read, which ends the wait at once); the planner checks again after each period", everyMs: REVIEW_READ_RETRY_MS, showsAs: "The item's `backoff` wait" },
  { name: "Review takeover", why: "A maintainer's changes-requested review on a PR in the workflow that nobody acts on is taken over: the repo's review_takeover_hours (0 to 2160, 0 off; shown at the default) after the latest of the review and the author's last push, comment or review reply, a branch far behind the default branch takes its merge, a session makes the changes the review asks for in concrete terms, a check proves each with file and line, and the review is dismissed with a message that lists them; a scope or design objection, or a point left unproven, asks the maintainers instead. Author activity starts the period again", everyMs: REVIEW_TAKEOVER_DEFAULT_MS, showsAs: "The item's `github` wait (changes-requested, takes over at …)" },
  { name: "Car tip build wait", why: "In a repo with no CI, AutoCraft's build and test of a car's tip is its check: a build not finished this long after it was queued counts as lost. A build lost to a build-environment error is queued again at once, then after each further period in turn, up to three tries", everyMs: [CAR_BUILD_MAX_MS, ...CAR_BUILD_RETRY_MIN.map((m) => m * 60_000)], showsAs: "The car's summary; the item's `ci` wait on the car" },
  { name: "Car repin lockfile wait", why: "A car whose members pin one upstream at different commits waits for the build task that rebuilds its lockfile for the repin before its CI starts: a task not finished this long after it was queued is cancelled and the repin counts as failed, so the car is rebuilt without the PRs that moved those pins", everyMs: REPIN_LOCK_MAX_MS, showsAs: "The car's summary; the item's `ci` wait on the car" },
  { name: "Sweep", why: "The sweep re-reads every non-terminal item against GitHub and the mirror, and sends the overdue notices", everyMs: 10 * 60_000, showsAs: "Health check `core`" },
  { name: "Resource estimates", why: "What each stage of a task needs (workspace, model calls, builds, GitHub writes) moves with the repos and the load: the estimates job measures the last 7 days again and replaces the estimates the scheduler reads", everyMs: 3600_000, showsAs: "Job log of the estimates job" },
  { name: "Runner stale check", why: "A Task Runner that stops reporting sends nothing: each minute the runner maintenance finds the runners whose last status went stale since its last pass and re-checks the items waiting on their login", everyMs: 60_000, showsAs: "The item's `runner` wait (offline since …)" },
  { name: "Infra re-check", why: `A task past its infra retries runs again once its layer's health check passed after its last failure (checked every 5 minutes while it waits) and at least this long after that failure: the fourth failure at a head, then the fifth, then each later one. A layer with no health check of its own (runner, call, lint, network) is tried again after the same backoff, without a check; for the workspace and pod layers a workspace of the repo that got ready since the failure ends the wait early. The hold stands only while the newest run ended on an infra failure: a stop or an outcome since clears it. A call given back does not end the wait. The retries end at a task's ${INFRA_SAME_MAX}th infra end in a row with the same error, or the ${INFRA_GIVE_UP_MAX}th since the newest outcome, stop the task went on from, or stop after one went on (a failed work try). A task that follows one which ended at these bounds counts from its own first end. A new head or command does not reset these counts while the task stays queued or running, and an end that found no Task Runner or slot with room counts toward neither. The task then ends and asks a person (\`cannot\`, infra-repeats); a yes or a new head tries again, and new code or the failing layer's check passing again after a failure runs the step again as a new task, with its own backoff series and count of ${INFRA_GIVE_UP_MAX}. That task goes on with the same-error streak and asks again once the streak reaches ${INFRA_SAME_MAX}: at its first end with that error only when the streak already held ${INFRA_SAME_MAX - 1}. A recovery ends the question only while the streak's counts are not past the bound: a question asked past it, after an earlier question was cleared, ends only on new code, a person's answer or command, or a new head. AutoCraft's own fault waits for a deploy`, everyMs: [infraRetryMs(INFRA_FAILURES_MAX), infraRetryMs(INFRA_FAILURES_MAX + 1), INFRA_RECHECK_MS], showsAs: "The item's `infra` wait; then its `cannot` question (infra-repeats)" },
  { name: "Upstream poll", why: "An autorepin's upstream PR merged and its commit must reach a `via` branch, or the mirror does not have it: no event marks either, so the item step reads GitHub at the wait's start and after each period", everyMs: UPSTREAM_POLL_MS, showsAs: "The item's `github` wait (upstream)" },
  { name: "Pinned commit re-check", why: "A PR head pins an upstream commit that is on none of the upstream's integration branches (its default branch, or a branch at least 3 of its pull requests merged into in 30 days). The sync checks it again when the default branch moves, and after each period in any case: the commit can reach another integration branch, or a pull request holding it can merge by a squash or rebase (then an autorepin moves the pin to that merge commit), with no event the mirror sees", everyMs: OFF_DEFAULT_RECHECK_MS, showsAs: "The item's `github` wait (dep-default)" },
  { name: "CI report bound", why: "A reading of a PR's checks at its head shows no check reported (none, or every check skipped): at twice the repo's median CI time (at least 30 minutes) after the head was seen the item step restarts the head's workflow runs once, and at the same bound after the restart (or with no run to restart) it asks the approver `cannot` (CI never started); a yes sends one more restart after a failed restart or a restart that reran runs (or in a repo whose CI AutoCraft runs); after one that reran runs it usually reruns nothing, as only first-attempt runs are cancelled or rerun, and the question comes back without the yes. After a restart that found no run or reran none (outside such a repo) the question asks for a run started on GitHub or a new head, and an answer only keeps the item waiting `ci`. A head whose checks are not read yet counts toward none of this, and an open ci-silent question clears while its reading is missing: it waits `github` on AutoCraft's CI read (`ci-read`) for the same bound after it was seen (or after the newest answer or command a person gave on the item, which any command that changes its work or intent counts as, a yes among them), then asks the approver `cannot` (the checks could not be read, naming the repo's last failed CI read); a reading at the head ends that", everyMs: CI_REPORT_MIN_MS, showsAs: "The item's `ci` wait, or its `github` CI-read wait while the head is unread; then its `cannot` question (ci-silent, or ci-unread)" },
  { name: "CI settle bound", why: "A PR's CI wait ends at the latest three times the repo's CI p95 (at least 2 hours) after CI last started at its head (the head seen, an approval of its runs, a rerun or a restart AutoCraft sent, or a read of the checks that showed a check turning pending or starting to run, the set of checks changing or waiting runs approved on GitHub). A check that started and is still pending then no longer counts as running: one the repo requires (the default branch's rules, else what its recent merge cars stored, else gate checks) counts as not reported, and one in a workflow run where another job failed holds that run, so the head's workflow runs are restarted once and, still pending at the next bound, the approver is asked `cannot` (ci-stuck); any other (a third-party app's status) is left out. A check that waits for an environment's approval, or an app's check run queued with no workflow run, can get stuck too; an Actions job queued for a runner never does (GitHub cancels it after a day). With no check running, approved runs that never reported are not waited for, nor fork runs still waiting once their approval was sent: the item goes on with the checks it has, as if CI had settled (green to the merge queue, red to a CI fix); a head with no reading of its checks yet keeps waiting for the read. Runs a person must approve are asked instead", everyMs: CI_SETTLE_MIN_MS, showsAs: "The item's `ci` wait (settles at …, or the stuck checks); then its `cannot` question (ci-stuck)" },
  { name: "Merge retry", why: "A merge refused for a reason no event on the item clears is tried again after a period: GitHub's state not computed yet, a failed read or no room in the day's limit (the first), a refusal that says nothing yet (the second series, growing at each one in a row; past it the item waits `github` on the refusal), a failure of GitHub or the network, AutoCraft's own merge check that could not be posted or that GitHub did not see yet (the third series, growing at each one in a row)", everyMs: [SOON_RETRY_MIN, ...UNCLEAR_BACKOFF_MIN, ...TRANSIENT_BACKOFF_MIN].map((m) => m * 60_000), showsAs: "The item's `backoff` wait" },
  { name: "GitHub limit retry", why: "A write GitHub's write budget held back is sent again when the budget frees (the time GitHub's pacing names); one its rate limit refused, after each period. Neither counts as a failed try; the item waits `github` on the limit until a held write goes through", everyMs: RATE_LIMIT_RETRY_MS, showsAs: "The item's `github` wait (rate limit or budget)" },
  { name: "Event inbox", why: "An event a write transaction stored and its commit did not apply (a crash, a failed reduce) is applied by the item step after this period, then on the effect retry series; past the series it waits for new code", everyMs: INBOX_LEASE_MS, showsAs: "Job log of the item step" },
  { name: "AutoCraft CI retry", why: "AutoCraft CI that ended without a verdict at a head (a lost pod, a failed networked fetch, a cancelled build) never starts a CI fix: after its two reruns there it runs once more after each period from its last end; past the last period a PR waits `infra` on the layer it failed on while that layer's health check fails and runs once more when it passes, and asks a person (`cannot`, ci-unrun) only when it keeps failing so with the layer healthy; the default branch's head stays red. A step that timed out or ran out of memory on its third run reports a failure, which a CI fix takes. A new head ends the wait", everyMs: OWN_CI_BACKOFF_MS, showsAs: "The item's `backoff` wait; then its `infra` wait or `cannot` question (ci-unrun)" },
  { name: "Shared runner room wait", why: "A call of a person's work goes to a shared Task Runner first and to the person's own when no shared runner has room. When the shared runners report room and none takes the call within this period (its settings, harness or login refresh keep it from claiming), the person's own Task Runner may take it as well", everyMs: POOL_ROOM_WAIT_MS, showsAs: "The model queue's wait text of the call" },
  { name: "Discord shared runner first", why: "A Discord call goes to a shared Task Runner's Interactive slot first. While a shared runner reports a free Interactive slot for it, other Task Runners whose settings take the call pass it over for this period; then any of them may take it", everyMs: DISCORD_SHARED_FIRST_MS, showsAs: "The call stays queued in the model queue" },
  { name: "Label pacing", why: `Labels on items no person started are written to at most ${LABEL_AUTO_PER_HOUR} items a clock hour (counting every item whose labels were written in the hour, one per item, whoever started it), so a pass over every open item after the label set changes does not flood GitHub's update times and the mirror's re-reads; the rest wait for the next hour. Items a person started or approved are labelled at once and are not held`, everyMs: 3600_000, showsAs: "The labels lane's note; the labels-apply job summary" },
  { name: "Pipeline job retry", why: "A pipeline job that failed runs again only once what its error depends on changed (src/runner/retry-on.ts): a rate limit's named time passed (one that names no time is tried after each period in turn, the last repeating, and never waits for new code); a layer (the network, GitHub, the database) seen working again, by its health check or a later job of the same step and repo that succeeded; new code (a deploy or a rollback). A job that ran past its deadline after handling items in that run goes on at once from what it saved, up to three stops in a row; a stop that saved nothing, or a stop for showing no progress, waits at least an hour, and its third in a row waits for new code. A failure that names nothing runs again after each period in turn (a changed input ends the first wait); the failure after the last waits for new code or a changed input. Past the periods, a layer seen working or a changed input retries at most once per last period", everyMs: RETRY_BACKOFF_MIN.map((m) => m * 60_000), showsAs: "The step's status line on the Pipeline page" },
  { name: "Jev rate-limit wait", why: "Jev answered 429: no Jev request goes out, from any step, until the time its Retry-After names or, without one, each period in turn (a 429 after a wait ended takes the next; the last repeats; a call that answers ends the series); a call asked meanwhile ends as a 429 without being sent. It is not an outage: the rate-limited items of classify and priority wait for Jev and do not go to Haiku. A classify job sleeps through a wait that ends within its time slice and then goes on with them; otherwise it ends, and the autopilot queues the next classify job when the wait ends", everyMs: JEV_RATE_LIMIT_BACKOFF_MIN.map((m) => m * 60_000), showsAs: "The classify job's progress and log (Jev is rate limiting; retry at hh:mm UTC)" },
  { name: "Effect retry series", why: "A write that failed is retried after each period in turn; the next failure after the last is final and health lists it", everyMs: INFRA_BACKOFF_MS, showsAs: "History line; health check `core`" },
];
