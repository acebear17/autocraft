// Core v2 contract: the item state machine (design 2, 5, 6, 8.3). One row per open item holds one of 7 states; `next(facts)`
// derives the next step from the facts; the reducer applies one event at a time. Types only, plus the constant tables
// the design fixes. Every track codes against these shapes; a change goes through core-v2/contract-requests.md.
import type { Command, ReadRecord } from "../commands/contract.ts";
import { INFRA_BACKOFF_MS, INFRA_FAILURES_MAX, type Break, type DescriptionEdit, type FindingClass, type HealthLayer, type InfraLayer, type Investigation, type Placement, type Plan, type PlanSize, type ReviewScope, type Severity, type Task, type TaskKind, type TaskSpec, type TaskTrigger } from "../task/contract.ts";
import type { Effect } from "../effects/contract.ts";
import type { CarChange as BatchChange, CarPlace, MergeCall, MergeEvent as TrainEvent } from "../merge/train/events.ts";
import type { QueueWait } from "../merge/train/types.ts";

/** What the merge train tells the item core (src/merge/train/events.ts). */
export type MergeEvent = TrainEvent;

// ---- identity ------------------------------------------------------------------------------------------------------------

export type ItemKind = "pr" | "issue";
export type ItemKey = { repo: string; number: number };
/** `<repo>#<n>`: an item's map key, and the ref of a wait on it. */
export type ItemId = `${string}#${number}`;
export const itemId = (k: ItemKey): ItemId => `${k.repo}#${k.number}`;
/**
 * The key of the close of the red-main PR `pr` once the default branch is green at `main`: the `main-ci` event's close and the
 * item's own close of a PR that carries no change share it, so a green head closes the PR once.
 */
export const redMainCloseKey = (pr: ItemKey, main: string): string => `red-main:close:${itemId(pr)}@${main}`;
/** AutoCraft's branch in the base repository that carries PR `number` (ItemRow.carry); it names no person. */
export const carryBranch = (number: number): string => `autocraft/carry-${number}`;
/** The key of the effect that carries `pr` at `head` from `at` (Carry.at): one per carry, so a later carry of the same head is sent again. */
export const carryKey = (pr: ItemKey, head: string, at: string): string => `carry:${itemId(pr)}@${head}@${at}`;
/** The key of the `carry-ended` event of `pr`'s carry at `head` from `at` (Carry.at): once per carry. */
export const carryEndedKey = (pr: ItemKey, head: string, at: string): string => `carry-ended:${itemId(pr)}@${head}@${at}`;
/** Whether `ref` is one of AutoCraft's carry branches (carryBranch). */
export const isCarryBranch = (ref: string | null | undefined): boolean => /^autocraft\/carry-\d+$/.test(ref ?? "");
/** Where a person acted. */
export type Surface = "github" | "discord" | "agent" | "dashboard" | "cli";
/** Where an intent came from: a person on a surface, the automatic merge rule, the Fix red main approval, or the cut-over. */
export type Via = Surface | "auto" | "red-main" | "migration";
/** Who did something, when and where. `login` is a GitHub login, or AUTO_RULE for the automatic merge rule. */
export type By = {
  login: string;
  at: string;
  via: Via;
  /**
   * On a PR's `started` and `approved`: the head a person's start or merge approval was given at (the head their surface showed,
   * else the head in the facts the start accepted). A person's later start or approval moves it, and so does a yes to a question
   * that offers to carry the PR (the question's head); a `do`, another answer that approves nothing and AutoCraft's own pushes never
   * do. A carry needs it at the carried head (src/item/reduce.ts carries).
   */
  head?: string;
};

/** The approver and starter of rows the automatic merge rule took up. No GitHub login has a space, so it is nobody's. */
export const AUTO_RULE = "automatic merge rule";

export const WEIGHT_MIN = 1;
export const WEIGHT_MAX = 10;
export const WEIGHT_DEFAULT = 5;
export const WEIGHT_WORDS = { urgent: 10, high: 8, low: 2 } as const;
/** The weight of work the automatic merge rule started: the `low` weight, below the person default (ItemRow.weightAuto). */
export const WEIGHT_AUTO: number = WEIGHT_WORDS.low;

// ---- states (2.2) ---------------------------------------------------------------------------------------------------------

export const STATES = ["idle", "working", "waiting", "asking", "parked", "merged", "closed"] as const;
export type State = (typeof STATES)[number];
export const TERMINAL_STATES: readonly State[] = ["merged", "closed"];
/**
 * The states the sweep re-runs (design 2.6): not idle, parked or terminal. Invariants I2–I5 hold for open items only: a
 * post-merge review (design 4.5) runs on a `merged` row, and a task on a terminal row never changes its state.
 */
export const SWEPT_STATES: readonly State[] = ["working", "waiting", "asking"];

/** What a person asked for. `null` on the row is none. */
export type Goal = "review" | "merge" | "implement";

/**
 * What a person asked to follow the item's next review without coming back to them (ItemRow.afterReview): `fix-up` plans the
 * review's findings for fixing (a fix-up sent before anything was listed); `implement` starts the implementation when an issue
 * review recommends it (`review and implement`); `plan` plans the issue when its review recommends implementing it and comes back
 * with the plan (`review and plan`). Unlike the others, `plan` stays after the review that recommends implementing, until the plan
 * is answered or the item starts again: next() reads it as "plan, then ask".
 */
export type AfterReview = "fix-up" | "implement" | "plan";

export type ParkedKind = "hold" | "backlog";
export type Parked = { kind: ParkedKind; by: string; at: string };
/**
 * Goal work (a review, fix, fix-up, merge or implementation) a person set after their `update` in the same message. `key`: the update
 * (TaskTrigger.update), `by`: who sent it. It waits while the update runs; once the head holds its merge the tie ends. When the head
 * will not hold it, the item goes on hold (`parked` by `by`) with `why` and `at`, until a person's next command (src/commands/apply.ts).
 */
export type UpdateFirst = { key: string; by: string; why?: string; at?: string };
/**
 * Work a person asked for in their own words (a `do` that pushes, an answer run again, work after an `update`) that ended without
 * running on an item approved for merge: dropped, cancelled, withdrawn by someone else or failed (src/item/reduce.ts step). The
 * item does not merge while one is recorded: next() asks the person (Cause rule `dropped-work`). `words`: what they asked, as they
 * wrote it; `afterUpdate`: it was asked after an `update`, so sending it again updates first. A person's merge, new work or answer
 * to that question ends it (src/commands/apply.ts).
 */
export type DroppedWork = { by: string; words: string; why: string; at: string; afterUpdate?: true };

// ---- parts (2.1) ----------------------------------------------------------------------------------------------------------

/**
 * A numbered finding or change. `planned`: to be made before the item goes on (a blocking finding of an approved item, a
 * finding the full review of an approved item recommends fixing, a person's `fix <n>`, or a yes to a recommendation that names
 * it). `listed`: found, not planned; on an approved item it is filed as a follow-up issue at the merge and never holds it.
 * `dropped`: a person dropped it. `fixed`: a push made it.
 */
export type PartState = "planned" | "listed" | "dropped" | "fixed";
export type Part = {
  /** From 1, in the order the review or the person listed it; never reused on the item. */
  n: number;
  title: string;
  detail?: string;
  source: "review" | "person" | "implement";
  /** Blocks the merge: regression, security, data loss, or the PR does not do what it says (owner, 11-26). */
  blocking: boolean;
  /** Why it blocks, as the review classed it. */
  class?: FindingClass;
  /** Where the finding points (the review's file and line claim). */
  file?: string;
  line?: number;
  /** How much a non-blocking finding matters, as the review said (none: medium); a low one is never filed as a follow-up. */
  severity?: Severity;
  /** The task whose result listed it. */
  taskId?: number;
  state: PartState;
  droppedBy?: string;
  droppedAt?: string;
  /** The head the push that fixed it made. */
  fixedAt?: string;
  /** Code that belongs upstream (a review's placement finding): it is filed as a follow-up, never fixed by a bare fix-up. */
  placement?: Placement;
  /** The follow-up issue filed for it, and its repo when that is not the item's. */
  filedAs?: number;
  /**
   * How many checks of AutoCraft's fix-ups (fix-check reviews) found this part not actually made: 1 plans it again; at 2 the fix
   * failed twice (src/item/reduce.ts fixCheckEnds), and a failed-twice question asked about it holds while the part is planned.
   * A part a check itself added from a finding that named no part counts the chain: one more than the parts the check targeted.
   */
  checkFailed?: number;
  /** What the last check of a fix-up found not made, in its words: the fix that makes the part again reads it. */
  notMade?: string;
  /**
   * Planned only because a review of an item approved for merge recommended fixing it (it does not block): the full review's
   * recommendation names it, or the pre-merge review found it in a file the PR changes. A fix of it that will not be tried again
   * at the head lists it again, as a follow-up, and the merge goes on.
   */
  recommended?: true;
  filedIn?: string;
  /**
   * A change to the PR's title or description a fix gave for this part (TaskResult.description) on a PR AutoCraft did not open:
   * the status comment shows it as a suggestion to the author. AutoCraft's own PR is edited instead (effect `pr-description`).
   * It stays on the row, but the view, and so the status comment, leaves it out once the PR's mirrored title and body already
   * say it, and on a merged or closed PR (src/item/view.ts shownParts).
   */
  suggested?: { title?: string; edits: DescriptionEdit[] };
  /**
   * An issue's planned person part the implementation run never saw (a person's instructions that came while it ran): it was
   * handed to this implementation PR, which plans it as its own part and makes it before the merge.
   */
  handedTo?: number;
};

// ---- waits (5.1) ----------------------------------------------------------------------------------------------------------

export const WAIT_KINDS = ["ci", "runner", "pod", "github", "author", "item", "access", "paused", "backoff", "infra"] as const;
export type WaitKind = (typeof WAIT_KINDS)[number];

/**
 * A wait's `ref` names the thing waited on; with the kind it is the re-check key (index item_state_wait): an event that
 * carries the same key re-runs exactly the items waiting on it. Build refs with `refs`. A limit AutoCraft sets for itself
 * is `paused` `limit:<action>` (with `until`); `github` `budget:<action>` is only a limit GitHub imposes.
 */
export type WaitRefs = {
  ci: `head:${string}` | `batch:${number}` | `queue:${string}` | `main:${string}`;
  runner: `login:${string}` | `repo:${string}`;
  pod: `workspace:${string}` | `build:${string}`;
  github: `item:${ItemId}` | "rate-limit" | `budget:${string}`;
  author: `login:${string}`;
  item: ItemId | `batch:${number}`;
  access: `login:${string}`;
  paused: `switch:${string}` | `breaker:${string}` | "surge" | `limit:${string}` | `dry-run:${string}` | `source-size:${string}` | `clone:${string}` | `packages:${string}`;
  backoff: `task:${number}` | `item:${ItemId}`;
  infra: HealthLayer;
};
/** The re-check key of one wait kind: emitters and waiters share this one checked form. */
export type RecheckKey = { [K in WaitKind]: { kind: K; ref: WaitRefs[K] } }[WaitKind];

/** The ref forms of WaitRefs, built in one place. */
export const refs = {
  head: (sha: string) => `head:${sha}` as const,
  batch: (id: number) => `batch:${id}` as const,
  queue: (repo: string) => `queue:${repo}` as const,
  /** `main:<repo>`: the repo's default branch, whose `main-ci` and `main-moved` events re-check it. */
  main: (repo: string) => `main:${repo}` as const,
  login: (login: string) => `login:${login}` as const,
  repo: (repo: string) => `repo:${repo}` as const,
  pool: (pool: "workspace" | "build", repo: string): WaitRefs["pod"] => `${pool}:${repo}`,
  item: (k: ItemKey) => `item:${itemId(k)}` as const,
  budget: (action: string) => `budget:${action}` as const,
  /** `switch:<repo>`; `switch("*")` is the global pipeline switch. */
  switch: (repo: string) => `switch:${repo}` as const,
  breaker: (step: string, repo?: string) => (repo ? `breaker:${step}:${repo}` : `breaker:${step}`) as `breaker:${string}`,
  /** `dry-run:<repo>`: the repo's merge queue runs dry (setting merge_dry_run); its queued items hold on it. */
  dryRun: (repo: string) => `dry-run:${repo}` as const,
  limit: (action: string) => `limit:${action}` as const,
  /** `source-size:<repo>`: the repo's source size limit (src/build/source-limit.ts); a write of the setting re-checks it. */
  sourceSize: (repo: string) => `source-size:${repo}` as const,
  /** `clone:<repo>`: AutoCraft's clone of the repo lacks objects of a commit a task seeds at (src/build/clone-repair.ts). */
  clone: (repo: string) => `clone:${repo}` as const,
  /**
   * `packages:<repo>`: the toolchain image the repo's gate build ran in lacks packages its CI gate installs; a change of the
   * toolchain's image (src/build/envs.ts updateEnv) re-checks it.
   */
  packages: (repo: string) => `packages:${repo}` as const,
  task: (id: number) => `task:${id}` as const,
};

type WaitBase<K extends WaitKind, D> = { kind: K; ref: WaitRefs[K]; since: string; detail: D };
/**
 * `reportBy`: while no check has reported at the head, when its report bound ends (`ciReportBoundMs`); the CI report timer
 * (waitsDue) re-plans the item then. `settleBy`: while no check runs and the reading is held pending (CiFacts.held), when the
 * settle bound ends and the item goes on with the stored checks; the same timer re-plans it then. `stuck`: required checks, and
 * jobs in a workflow run where another job failed, that stayed pending past that bound (CiFacts.stuck), for which the head's
 * workflow runs are restarted. `restart`: the head's workflow runs were cancelled and rerun once because none reported.
 * `spent`: the restart found no run or reran none, and a person answered its question: nothing more is restarted at the head.
 * `build`: the repo has no CI, and the check is AutoCraft's build and test of the head (design Q5). `main` (ref `main:<repo>`): the
 * head's failing `checks` are the default branch's, red at `sha` (CiFacts.onDefault); a `main-ci` or `main-moved` event re-checks it. `redMainPr`:
 * the repo's red-main PR is open or opening. `close` (ref `queue:<repo>`): what the merge train's close rule waits for before a car
 * takes the PR (MergeEvent `car-place`). `car` (ref `batch:<id>`): the car is car `index` of `of` in the train, counting from the
 * bottom, with about `minutesLeft` of CI left (rounded to 5; null before its CI started); `pr`: the car's integration PR once open.
 */
export type CiWait = WaitBase<"ci", {
  head: string; running: number; total: number; batch?: number; held?: string; until?: string; reruns?: number; reportBy?: string; settleBy?: string; stuck?: string[]; restart?: true; spent?: true; build?: true;
  main?: { sha: string; checks: string[]; redMainPr?: true }; close?: QueueWait; car?: { index: number; of: number; minutesLeft: number | null; pr?: { number: number; url: string } };
}>;
/**
 * Why a runner wait waits: `busy` means no slot of a ready runner is free; `at-limit` that its runners have free slots but their
 * own Max calls at once are used up (by calls, and by claimed runs that will make one); `reserved` that its runners report free
 * slots, but runs already bound to them that have no call yet will take them; `no-model` that the runner offers no accepted model
 * of a tier the task needs; `version` that its claude runners are too old for workspace sessions. No `why`: a runner that may take
 * the task has room, and the task waits for its claim.
 */
export type RunnerWhy = "offline" | "busy" | "at-limit" | "reserved" | "quota-held" | "login-refresh" | "not-ready" | "no-model" | "version" | "not-opted-in" | "manual-only";
/**
 * `shared`: shared runners are tried first and are full; `login`'s runner is the fallback. `sharedAtLimit`: one of them is held by
 * its own Max calls at once, not by its slots; `sharedHeld`: none is, but one has free slots that runs bound to it will take.
 */
export type RunnerWait = WaitBase<"runner", { task: TaskKind; taskId?: number; login?: string; offlineSince?: string; why?: RunnerWhy; shared?: true; sharedAtLimit?: true; sharedHeld?: true }>;
/** `volumes`: the session environment's volume provisioner creates no volumes (src/build/volumes.ts), which `unhealthy` names. */
export type PodWait = WaitBase<"pod", { pool: "workspace" | "build"; workspaceId?: string; unhealthy?: string; volumes?: string }>;
/**
 * `subject`: which call GitHub refused, for `what: "refused"`. `what: "upstream"`: an autorepin's upstream pull request that only
 * GitHub can answer for (merged, and its commit must reach `branch`; or the mirror does not have it), with `item` the upstream
 * and `reason` the last reading; the registered poll re-reads it. `what: "deps"`: the head's dependency manifests (src/deps)
 * are not read yet; the same poll reads them. `what: "carry"`: AutoCraft opens the pull request that carries this one
 * (ItemRow.carry) and closes this one; `reason` says why it cannot push here. `what: "changes-requested"`: `reviewer` names the
 * writers whose review holds the PR (MergeFacts.changesRequested); a mirror event on the item re-checks it, and `takeoverAt`, when
 * AutoCraft takes the review over unless the author acts (src/task/takeover.ts), re-plans it then (waitsDue); with `proof`, the
 * takeover's session pushed the changes or found them made, but a layer's failure stopped their proof, and `takeoverAt` is when the
 * proof runs again. `what: "dep-default"`:
 * the head pins `pin`, which is not on its repo's default branch nor on `branches` (its other integration branches); the sync
 * checks again when the default branch moves and each OFF_DEFAULT_RECHECK_MS (src/deps/links.ts recheckOffDefault) and tells the
 * item; `unchecked`: GitHub could not say through the infra retry series, so it is held as off.
 * `what: "dep-check"`: GitHub has not said yet whether pin `pin` is on its repo's default branch; the sync asks again on the infra
 * retry series and tells the item when it answers or the series runs out.
 * `what: "ci-read"`: the checks at `head` are not read yet (CiFacts `unread`) and wait for AutoCraft's CI read (src/item/ci-poll.ts),
 * which reads heads with no reading first, up to CI_READ_PER_REPO PRs per repo each pass. With `until`: when the report bound
 * counted from the head being seen, or from the newest answer or command of a person on the item (the row's `triesSince`), ends; the time-due re-check (waitsDue) re-plans the item then, and past it next() asks
 * `cannot` (ci-unread). `until` is in the detail, as an infra wait's is. A `what: "mirror"` wait with `until` stored before
 * "ci-read" existed is read the same way.
 */
export type GithubWait = WaitBase<"github", { what: "mergeable" | "refused" | "rate-limit" | "budget" | "log" | "changes-requested" | "mirror" | "ci-read" | "upstream" | "deps" | "dep-default" | "dep-check" | "carry"; subject?: "merge" | "fork-runs" | "close"; reason?: string; reviewer?: string; takeoverAt?: string; proof?: true; until?: string; item?: ItemKey; branch?: string; head?: string; pin?: PinRef; hidden?: true; unchecked?: true; branches?: string[] }>;
/** A commit of tracked repo `repo` (its name) that a PR head pins. */
export type PinRef = { repo: string; commit: string };
export type AuthorWait = WaitBase<"author", { what: "push" | "reply" | "ready"; asked?: string; askedBy?: string }>;
/** `hidden`: the item is in a repo the waiting item's viewers may not see; it is shown without its name. */
export type ItemWait = WaitBase<"item", { item?: ItemKey; batch?: number; why: "implementation-pr" | "blocker" | "upstream-pr" | "update-line"; hidden?: true }>;
export type AccessWait = WaitBase<"access", { login: string; write: "merge" | "close" | "comment" }>;
/** `until` only for a limit, and always there (design I7): a switch, breaker or surge pause carries no time. */
export type PausedWait =
  | (WaitBase<"paused", { by: "limit"; step?: string }> & { ref: `limit:${string}`; until: string })
  | (WaitBase<"paused", { by: "switch" | "breaker" | "surge"; step?: string }> & { ref: Exclude<WaitRefs["paused"], `limit:${string}` | `dry-run:${string}` | `source-size:${string}` | `clone:${string}` | `packages:${string}`>; until?: never })
  /** A queued merge in a repo whose merge queue runs dry: the item stays queued and the pass records what it would do (MergeEvent `dry-run`). */
  | (WaitBase<"paused", { by: "dry-run"; step: "merge" }> & { ref: `dry-run:${string}`; until?: never })
  /**
   * A queued task whose last run found the source at `head` (the commit it refused) at `bytes` (`atLeast`: more than that), over
   * the repo's source size limit `limitBytes` (now), which setting `setting` (now) gives (SourceSizeEnd). Ends when the limit is
   * raised above `bytes` (a write of the setting re-checks it, event `source-limit-changed`) or that head moves; no time ends it.
   */
  | (WaitBase<"paused", { by: "source-size"; head: string; bytes: number; limitBytes: number; setting: string; atLeast?: true }> & { ref: `source-size:${string}`; until?: never })
  /**
   * A queued task whose last run found that AutoCraft's clone of the repo lacks `lacks` objects of the commit at `head` (`missing`: the first few ids) (the commit
   * the task seeds at), and a repair of the clone did not bring them (CloneIncompleteEnd). Ends when that head moves; no time ends it.
   */
  | (WaitBase<"paused", { by: "clone-incomplete"; head: string; missing: string[]; lacks: number }> & { ref: `clone:${string}`; until?: never })
  /**
   * A queued task whose last run found that the image `image` of toolchain `toolchain` lacks `packages`, which the repo's CI gate
   * installs (PackagesMissingEnd), or AutoCraft CI's own build that ended so. Ends when the toolchain's image reference changes
   * (`envs set --toolchain-image` re-checks it, event `toolchain-image-changed`); then the work runs once more. No time ends it.
   */
  | (WaitBase<"paused", { by: "packages"; toolchain: string; image: string; packages: string[]; more?: number }> & { ref: `packages:${string}`; until?: never });
/** A task's infra backoff (`task:<id>`), or a merge tried again at a time after a refusal that clears by itself (`item:<id>`, MergeRefused `retryAt`). */
/**
 * `unread`: the task's last run could not read the PR's diff at `head` (UnreadEnd), for `error`. The `diff` form: the automatic
 * rule's sensitive-content check could not read it.
 */
export type BackoffWait =
  | (WaitBase<"backoff", { taskId: number; infraFailures: number; layer?: InfraLayer; unread?: { head: string; error: string } }> & { ref: `task:${number}`; until: string })
  | (WaitBase<"backoff", { diff: { head: string; error: string } }> & { ref: `item:${ItemId}`; until: string })
  | (WaitBase<"backoff", { merge: string }> & { ref: `item:${ItemId}`; until: string })
  /** AutoCraft CI could not run at the head (`ci`: why) after its reruns there: it runs again at `until` (next.ts check 17). */
  | (WaitBase<"backoff", { ci: string }> & { ref: `item:${ItemId}`; until: string });
/**
 * `ends`: what ends the wait. `check`: the layer's health check passing after the task's last failure, not before `until` (the
 * end of its backoff, infraRetryMs; left out once the wait is planned past it); `deploy`: new code (AutoCraft's own fault, layer
 * `harness`); `time`: a layer with no stored check is tried again at `until`, the end of its backoff (infraRetryMs). Without `ends`:
 * while the layer's check fails; with an `until` alone (the pod wait of a CI or build that could not run), only before it: the
 * rerun goes at `until`. `until` is in the detail, as a `ci` wait's `reportBy` is: the time-due re-check (waitsDue)
 * re-plans the item then. `volumes`: on the pod or workspace layer, the volume provisioner that creates no volumes (PodFacts.volumes).
 */
export type InfraWait = WaitBase<"infra", { layer: HealthLayer; taskId?: number; error?: string; ends?: "check" | "deploy" | "time"; until?: string; volumes?: string }>;
export type Wait = CiWait | RunnerWait | PodWait | GithubWait | AuthorWait | ItemWait | AccessWait | PausedWait | BackoffWait | InfraWait;

/**
 * A wait kind's bound before the row reads Delayed (design 2.6 overdue). A number is milliseconds; `ci-median-x2` is twice the
 * repo's median CI time; `follows-item` takes the other item's; `until` is the wait's own time; `null` is no bound.
 */
export type WaitBound = number | "ci-median-x2" | "follows-item" | "until" | null;

/**
 * The design's table of wait kinds: what each waits for, what ends it and what re-checks it. English; the view translates.
 * `delayedAfter` is the kind's bound; `delayedAfter(wait)` below gives the bound of one wait, by its detail.
 */
export const WAIT_TABLE: Record<WaitKind, { waitsFor: string; endsOn: string; recheck: string; delayedAfter: WaitBound }> = {
  ci: { waitsFor: "Checks at the head, a batch's CI, or the default branch's CI that fails the head's checks", endsOn: "Check results settle; the head changes; the default branch's head settles", recheck: "Checks webhook; mirror poll; the default branch's CI event", delayedAfter: "ci-median-x2" },
  runner: { waitsFor: "A Task Runner that may take the task", endsOn: "A runner claims it", recheck: "Runner heartbeat, a runner's status going stale, settings or opt-in change", delayedAfter: 30 * 60_000 },
  pod: { waitsFor: "A workspace or build pod", endsOn: "The pod is ready", recheck: "Pod events; capacity freed", delayedAfter: 30 * 60_000 },
  github: { waitsFor: "Data or permission GitHub has not given", endsOn: "The data arrives; the rule clears", recheck: "Any mirror event on the item; the registered poll", delayedAfter: 30 * 60_000 },
  author: { waitsFor: "The author's push, reply or ready-for-review", endsOn: "Their push or comment", recheck: "Mirror event on the item", delayedAfter: null },
  item: { waitsFor: "Another item or batch", endsOn: "That item merges, closes or moves", recheck: "That item's state change", delayedAfter: "follows-item" },
  access: { waitsFor: "A person's sign-in, so a write runs as them", endsOn: "They sign in", recheck: "Sign-in event", delayedAfter: 24 * 60 * 60_000 },
  paused: { waitsFor: "A switch, breaker or limit that covers this work, a source over the repo's size limit, a commit AutoCraft's clone lacks objects of, or a toolchain image that lacks packages the repo's CI gate installs", endsOn: "Resume; a raised limit; the limit's time; for a source over its size limit, a limit above the size or a move of the head; for an incomplete clone, a move of the head; for missing packages, a change of the toolchain's image", recheck: "Switch, breaker or limit change; the time coming due; a change of the source size limit or of a toolchain image (event or the 10-minute sweep)", delayedAfter: "until" },
  backoff: { waitsFor: "A failure backoff", endsOn: "The time", recheck: "The time coming due", delayedAfter: "until" },
  infra: { waitsFor: "A layer of AutoCraft that is unhealthy or misconfigured", endsOn: "Its health check passes after the task's last failure and its backoff has ended; for AutoCraft's own fault, a deploy", recheck: "A health check of the layer; the backoff's end; every 60 minutes", delayedAfter: 0 },
};

/**
 * One wait's bound before the row reads Delayed: the kind's, except where design 5.1 sets none by detail: a reviewer's
 * requested changes (github) and a switch or breaker (paused; only a limit's `until` bounds it). An autorepin's upstream
 * (github) has none either: another repository's merges and branches set its pace, and the task itself ends it after 7 days.
 * Nor has a wait for the default branch (ci `main`) while the repo's red-main PR is open or opening: that PR and its health
 * check carry the delay. Without one (the repo has no Fix red main approval) nothing of AutoCraft's ends the wait, so it keeps
 * the kind's bound. A CI-read or mirror wait (github) with `until` in its detail is Delayed at that time instead of the kind's bound.
 */
export function delayedAfter(wait: Wait): WaitBound {
  if (wait.kind === "ci" && wait.detail.main?.redMainPr) return null;
  if (wait.kind === "github" && (wait.detail.what === "changes-requested" || wait.detail.what === "upstream" || wait.detail.what === "dep-default")) return null;
  if (wait.kind === "github" && (wait.detail.what === "ci-read" || wait.detail.what === "mirror") && wait.detail.until) return "until";
  if (wait.kind === "paused" && wait.detail.by !== "limit") return null;
  return WAIT_TABLE[wait.kind].delayedAfter;
}

/** PRs per checks query: 100 check contexts each keeps a query well under GitHub's node limit (src/github/pr-checks.ts). */
export const CHECKS_PER_QUERY = 40;
/** PRs the CI read takes per repo in one pass: two checks queries (src/item/ci-poll.ts). */
export const CI_READ_PER_REPO = 2 * CHECKS_PER_QUERY;

/** The least time CI at a head may take to report a first check before AutoCraft restarts its runs (design 5.1). */
export const CI_REPORT_MIN_MS = 30 * 60_000;

/** The report bound of CI at a head: twice the repo's median CI time (src/data/item/ci-duration.ts), at least CI_REPORT_MIN_MS. */
export function ciReportBoundMs(medianMs: number | null | undefined): number {
  return Math.max(CI_REPORT_MIN_MS, 2 * (medianMs ?? 0));
}

/** A restart that found no run or reran none, in a repo whose CI AutoCraft does not run. */
export function fruitlessRestart(last: NonNullable<NonNullable<CiFacts["restart"]>["last"]>): boolean {
  return last.state === "done" && (last.runs === 0 || last.rerun === 0) && !last.ours;
}

/**
 * No check reported at the head (design 5.1): a reading at the head with no check, held pending with no check, or with checks
 * that were all skipped, which is what GitHub shows where no workflow ran (a conflicting PR runs none). A head with no reading
 * at all (`unread`) is not this: nothing is known of its CI yet. A repo with no CI reads green instead, and AutoCraft's build
 * and test (`build`) is never this.
 */
export function noCheckReported(ci: Pick<CiFacts, "state" | "total" | "build">): boolean {
  return !ci.build && (ci.state === "unreported" || (ci.total === 0 && ci.state === "pending"));
}

/** The effect key of the approval of the fork runs waiting at `head`; `sig` (runsSig) gives runs that wait after an approval their own. */
export const forkApprovalKey = (item: ItemKey, head: string, sig?: number): string => `approve-runs:${itemId(item)}:${head}${sig ? `:${sig}` : ""}`;

/** The effect key of the `n`th restart of `head`'s workflow runs for checks stuck past the settle bound (CiFacts.stuck). */
export const stuckRestartKey = (item: ItemKey, head: string, n: number): string => `restart-ci:${itemId(item)}:${head}:stuck:${n}`;
export const isStuckRestartKey = (key: string): boolean => key.includes(":stuck:");

/** The least time a PR's CI wait with no check running may last before the item goes on with the checks it has. */
export const CI_SETTLE_MIN_MS = 2 * 3_600_000;

/** The settle bound of a PR's CI wait with no check running (CiFacts.held): three times the repo's CI p95, at least CI_SETTLE_MIN_MS. */
export function ciSettleBoundMs(p95Ms: number | null | undefined): number {
  return Math.max(CI_SETTLE_MIN_MS, 3 * (p95Ms ?? 0));
}

/** Losses of AutoCraft's build and test at one head before the item waits `infra` on the pod layer, re-tried hourly. */
export const BUILD_CHECK_LOSSES = 3;

/** The check name AutoCraft's build and test reads as in a repo with no CI. */
export const BUILD_CHECK_NAME = "AutoCraft build and test";

/**
 * The check run AutoCraft posts on a PR it merges, in a repo whose merge check is on (src/merge/check.ts): a ruleset that requires
 * it from the app lets only AutoCraft merge. It is never one of the PR's CI checks.
 */
export const MERGE_CHECK_NAME = "AutoCraft merge";

/** The one recheck interval of an infra wait (design 3.5). */
export const INFRA_RECHECK_MS = 60 * 60_000;

/**
 * The least time after a task's last infra failure, from the INFRA_FAILURES_MAX-th at one head on, before it runs again once
 * its layer's health check passed after that failure: the infra retry series' last period, doubled for each failure past
 * the series, at most INFRA_RECHECK_MS.
 */
export function infraRetryMs(failures: number): number {
  const last = INFRA_BACKOFF_MS[INFRA_BACKOFF_MS.length - 1]!;
  return Math.min(INFRA_RECHECK_MS, last * 2 ** Math.max(0, failures - INFRA_FAILURES_MAX));
}

/** Reruns at once of AutoCraft CI that ended without a verdict at a head (next.ts check 17, src/autoci for the default branch). */
export const OWN_CI_RERUNS = 2;
/**
 * When AutoCraft CI that ended without a verdict at a head runs again past its OWN_CI_RERUNS reruns there (next.ts check 17,
 * src/autoci for the default branch): this long after its last end, one run per period. The effect retry series
 * (src/task/contract.ts INFRA_BACKOFF_MS), then an hour. Past the last period a PR waits `infra` on the layer it failed on while
 * that layer's health check fails, and runs once more when it passes; with the layer healthy it asks a person (`ci-unrun`). The
 * default branch's head stays red.
 */
export const OWN_CI_BACKOFF_MS: readonly number[] = [...INFRA_BACKOFF_MS, INFRA_RECHECK_MS];
/** How long an event a write transaction stored is left to that commit before the item step applies it (src/item/events.ts). */
export const INBOX_LEASE_MS = 5 * 60_000;

/** The poll of a `github` wait on an autorepin's upstream (`what: "upstream"`): first at the next item step, then each period. */
export const UPSTREAM_POLL_MS = 5 * 60_000;

// ---- questions (6) --------------------------------------------------------------------------------------------------------

export const QUESTION_KINDS = ["recommendation", "decision", "author-work", "failed-twice", "cannot"] as const;
export type QuestionKind = (typeof QUESTION_KINDS)[number];

/**
 * What a `cannot` question says only a person can do (design 5.2). `protected-file` comes from a task's end
 * (`FailedEnd.cannot`, src/task/contract.ts); the others from the merge facts.
 */
/**
 * `cannot-push`: GitHub refuses AutoCraft's push to the PR's branch for good (an author's fork without maintainer edits, a protected
 * branch, the app's missing workflows permission). `fork-workflows`: the push changes CI workflow files on the author's fork, which
 * GitHub lets no app push, whatever its permissions.
 */
/** `ci-silent`: no check reported at the head after the one restart of its workflow runs, or with no run to restart (design 5.1). */
/**
 * `ci-unread`: the checks at the head could not be read (CiFacts `unread`) within the report bound after the head was seen, or
 * after a yes; a reading at the head or a new head ends it.
 */
/**
 * `ci-stuck`: a check the repo requires, or a job in a workflow run where another job failed, stayed pending past the settle bound
 * after the one restart of the head's workflow runs (CiFacts.stuck), or the restart failed.
 */
/**
 * `ci-unrun`: AutoCraft CI ended at the head without a verdict on the code through all its reruns there (next.ts check 17,
 * OWN_CI_BACKOFF_MS) while the health check of the layer it failed on passes, so AutoCraft cannot tell why.
 */
/**
 * `diff-unread`: neither GitHub nor git gave the PR's diff at the head DIFF_UNREAD_MAX times in a row (src/task/contract.ts), for
 * the review (its UnreadEnd) or the automatic rule's sensitive-content check.
 */
/**
 * `repin-failed`: the merge train's repin of a car holding the PR failed a second time, with the same lock command error or to the
 * same target commit (MergeRefused `repin`; counted since the last done repin of its upstreams and the last yes to any repin-failed
 * question of the repo that names them, on any PR, src/merge/train/repin.ts); a yes tries the merge, and so the repin, again. A
 * reason holding REPIN_MANY_TARGETS before the failure failed so for more than one target commit.
 */
/**
 * `infra-repeats`: a task's runs kept ending on infrastructure (INFRA_SAME_MAX in a row with one error, or
 * INFRA_GIVE_UP_MAX in all, src/task/contract.ts); a yes or a new head tries again, and so does new code or the recovery of the
 * cause's `layer` once (next.ts causeHolds). A recovery gives that try only while the streak's counts are not past the bound: a
 * question asked past it (Cause `retried`), after an earlier question was cleared, ends only on new code, a person's answer or
 * command, or a new head.
 */
/**
 * `ci-undiagnosed`: a check that passes on the default branch fails at the head with no failed step's log anyone could read, and
 * a CI fix found nothing to change (Tries `undiagnosed`): AutoCraft cannot tell whose failure it is. `detail` is the sorted
 * failing checks, the question's key: it holds across default-branch moves and AutoCraft's own updates while they still fail.
 */
/**
 * `base-unbuildable`: the merge train asked again for a resolution onto a car base an earlier conflict task of the PR found takes
 * none (MergeFacts.unbuildable): no conflict task starts onto it at that head. Asked once per base, head and default branch head; it
 * holds while they stay, and after it the PR only waits in the merge queue until the queue's base or the head moves.
 */
/**
 * `lint-timeout`: a step of the gate's lint task hit its time cap at the pod's base, and an earlier lint task of the item at the
 * same base did too (src/task/build-check.ts): another try stops the same way. `detail` names the step, the cap and the tasks. A
 * yes, new code released after it was asked (the cap is AutoCraft's) or a new head tries again (next.ts causeHolds).
 */
/**
 * `stale-lock`: cargo refused the gate lint's dependency fetch under `--locked` because Cargo.lock at the pod's base is missing or
 * does not match its manifests, and the change touches no Cargo.toml or Cargo.lock (src/task/build-check.ts). A session could
 * update the lock file (it may change Cargo.lock), but the gate sends the case to a person instead of retrying it as a network
 * failure. `detail` names the base and cargo's refusal. A new head or a new default-branch head tries again (next.ts causeHolds).
 */
export type CannotRule = "repin-failed" | "human-review" | "protected-file" | "approver-access" | "base-not-default" | "cannot-push" | "fork-workflows" | "ci-silent" | "ci-stuck" | "ci-unrun" | "ci-undiagnosed" | "ci-unread" | "diff-unread" | "infra-repeats" | "package-sources" | "base-unbuildable" | "lint-timeout" | "stale-lock";
/** The phrase of a repin-failed reason whose upstream's lockfile rebuild failed the same way for more than one target commit. */
export const REPIN_MANY_TARGETS = "fails the same way for more than one target commit";

/**
 * A decision about the item's dependency links (design 5.2). `upstream-closed`: an item it waits on (LinkFacts.waitsOn) was
 * closed without landing; `detail` names it. `dependency-cycle`: it and the items it waits on wait on each other
 * (LinkFacts.cycle); `detail` names the chain. Both are asked on issues too, for the dependencies that hold their work.
 */
export type LinkRule = "upstream-closed" | "dependency-cycle" | "pin-off-default";

/** What asked, re-checked by `causeHolds` (src/item/next.ts); `head` is the item head it was asked at. */
export type Cause =
  /**
   * `taskId` null: carried over at the cut-over, `pr` names the closed implementation PR (2.8 check 6), or `neededBy` names the
   * items with goal merge that wait on this PR, which nobody started (2.7 check 6); its `head` is null, so a start, the PR
   * becoming a draft or another set of waiting items ends it, not a push. `plan`: the plan task whose plan an issue's
   * question shows (`review and plan`); a newer plan or a review after it ends it. `proposal`: the chat router's reading of an
   * unclear message from `from` (a ProposalEvent), sent on surface `via` (absent on proposals stored before it was kept: not GitHub);
   * a newer message from them, the head moving, a hold or the item ending ends it.
   */
  | { kind: "recommendation"; head: string | null; taskId: number | null; pr?: number; neededBy?: string[]; plan?: number; proposal?: { from: string; via?: Via } }
  /**
   * `taskId` null: carried over at the cut-over, a later head of a rule-approved PR has sensitive content (2.7), or `rule`
   * names a decision about the PR's dependency links. `rule` `uncovered`: the newest review (`taskId`) of a rule-approved head
   * did not read every changed file (ReviewFacts.uncovered); a later review ends it. `dropped-work`: work a person asked for did
   * not run on the approved item (ItemRow.droppedWork); a person's merge, new work or answer ends it. `review-objection`: a review
   * takeover (src/task/takeover.ts) read the standing review as an objection to the scope or design, which AutoCraft does not settle;
   * `takeover-unproven`: the takeover's proof left a requested change unproven, so nothing was dismissed. Both name the reviews'
   * node ids in `detail` (comma-separated) and end once none of them holds the PR any more.
   */
  | { kind: "decision"; head: string | null; taskId: number | null; rule?: LinkRule | "uncovered" | "dropped-work" | TakeoverRule; detail?: string }
  | { kind: "author-work"; head: string; from: string; taskId: number }
  /**
   * `onMain`: of an ejected PR's CI fix on the moved default branch (TaskTrigger.onMain), whose tries count under `ci-fix:main`.
   * `batch`: of a CI fix for the merge batch the PR failed alone in (TaskTrigger.failedBatch), as opposed to the PR's own red CI.
   * `checked`: of a fix whose fix-up checks found a part not made twice (Part.checkFailed), not of failed tries.
   */
  | { kind: "failed-twice"; head: string | null; task: TaskKind; taskId: number; trigger?: string; onMain?: true; batch?: number; checked?: true }
  /**
   * `taskId`: the task whose end found it (`FailedEnd.cannot`); absent for a rule the merge facts found, except `base-unbuildable`,
   * which names the conflict task that found the base. `too-large`: a rule no
   * longer asked (a change too large to review, before every change was reviewed), kept so stored questions still read.
   * `defaultHead`: on a PR's `package-sources`, `stale-lock` and `base-unbuildable`, the default branch's head when it was asked.
   * `base`: on `base-unbuildable`, the merge train car base that takes no resolution. `carry`: on a `fork-workflows` or
   * `cannot-push` refusal that a person's yes carries to a pull request of AutoCraft's own (src/item/reduce.ts carryOnYes): a yes
   * accepts the refused head, which carrying needs; the question recommends it. `onHead`: on a `fork-workflows` refusal of a
   * ci-fix whose change could not go onto the fork's own head (CannotBlock `onHead`): no AutoCraft change waits to be pushed.
   * `retried`: on `infra-repeats`, asked after the streak's extra try (CannotBlock.retried), so a recovery of `layer` does not end
   * it (next.ts infraRepeatsCleared).
   */
  | { kind: "cannot"; head: string | null; rule: CannotRule | "too-large"; detail?: string; taskId?: number; defaultHead?: string; base?: string; layer?: InfraLayer; carry?: true; onHead?: true; retried?: true };

export type QuestionOption = { label: string; commands: Command[] };

/** The rules of the decisions a review takeover asks (Cause `decision`). */
export type TakeoverRule = "review-objection" | "takeover-unproven";

/** A writer's changes-requested review that holds a PR: its node id, the reviewer, and when it was submitted. */
export type StandingReview = { id: string; login: string; at: string };

/**
 * The writers whose changes-requested review holds a PR (MergeFacts.changesRequested). The rest is the review takeover's
 * (src/task/takeover.ts), absent on facts that do not read it: `reviews`, the standing reviews with their node ids (empty while a
 * stored reading has none); `clock`, the latest of those reviews and the author's last activity; `takeoverAt`, when AutoCraft takes
 * them over, null when it does not (an item outside the workflow, the repo's review_takeover_hours at 0, a review with no id); and
 * `takeover`, what ran for these reviews at this clock: the takeover's update of the branch, and the takeover task itself, with
 * `proof` when that task's proof was stopped by a layer's failure: the task, the commit it was to read and the points, and when
 * the proof-only retry is due (src/task/takeover-text.ts takeoverRan).
 */
export type ChangesRequested = {
  by: string[];
  reviews?: StandingReview[];
  clock?: string | null;
  takeoverAt?: string | null;
  takeover?: { updated: boolean; ran: boolean; proof?: { taskId: number; commit: string; points: string[]; at: string } };
};
export type QuestionState = "open" | "answered" | "withdrawn";

export type Question = {
  id: number;
  item: ItemKey;
  kind: QuestionKind;
  text: string;
  /** What a yes runs; empty for a refused push whose yes carries the PR instead (Cause `cannot` `carry`; src/item/reduce.ts carryOnYes). */
  recommendation: Command[];
  options: QuestionOption[];
  cause: Cause;
  taskId: number | null;
  askedAt: string;
  /** The logins whose inbox shows it: starter, approver, the item's chat participants (owner, 11-28). */
  inbox: string[];
  state: QuestionState;
  answer?: { by: By; text: string; commands: Command[] };
  withdrawn?: { at: string; why: string };
};

/**
 * What `next()` asks for; `ask()` (src/item/questions.ts) stores it. `inbox`: people beside the item's own starter, approver
 * and conversation whose inbox shows it (a needed-by question: the dependants' starters and approvers).
 */
export type Ask = { kind: QuestionKind; text: string; recommendation: Command[]; options?: QuestionOption[]; cause: Cause; inbox?: string[] };

/** The sender of an open question that proposes the router's reading of their unclear message, or null for any other question. */
export const proposalOf = (q: Question | null | undefined): { from: string; via?: Via } | null =>
  q && q.state === "open" && q.cause.kind === "recommendation" ? q.cause.proposal ?? null : null;

/**
 * An open question that asks about a plan (next.ts planAsk): on a planned issue (request.ts planAsked) text that is no command
 * answers it as a change to the plan.
 */
export const planQuestion = (q: Question | null | undefined): boolean =>
  !!q && q.state === "open" && q.cause.kind === "recommendation" && q.cause.plan !== undefined;

// ---- the item row (2.1, 8.1) ----------------------------------------------------------------------------------------------

/** A failing test or failure location, the key red-main comparisons use (design 4.3): never a check name. */
export type FailingTest = { id: string; location?: string; check?: string };

/** A review's recommendation (`TaskResult.recommendation`): what a yes runs, and its words. */
export type Recommendation = { text: string; commands: Command[] };

/** A pending `ask author` (design 7.1): posted to the author; it holds wait `author` until their push or comment after `at`. */
export type AuthorAsk = { by: By; at: string; text?: string };

/**
 * A person's `ignore <pull request>`: the PR goes on without its link to `item`, the text link for good and a pin while the
 * head the pin was read at is `head` (the PR's head when the person said it). `ignore <repo>@<commit>` (`pin`): the PR goes on
 * with a pin that is not on that repo's default branch, while the head the pin was read at is `head`.
 */
export type Ignored = { item: ItemKey; head: string | null; pin?: never } | { pin: PinRef; head: string; item?: never };

/** The item is in its repo's merge queue: next() last returned `merge` at `head` (design 4.2). */
export type MergeQueued = { head: string; at: string };

/**
 * A merge call the mechanics reported started (MergeEvent `merge-started`) and that has no result yet. `call` is what the
 * merge mechanics can check is still live (`mergeCallLive`, src/merge/adapter.ts): the row alone never proves it.
 */
export type MergeStarted = { head: string; at: string; call: MergeCall };

/**
 * The last landing the mechanics refused (MergeEvent `refused`), or the train's finding that the head does not merge onto a car's
 * base (`needs-resolution`), as next() reads it (design 3.6). `retryAt`: the landing is tried again then, whatever else happens.
 * `main`: a refusal for CI, judged against the default branch as src/merge/ci-state.ts mainMark read it then. `conflict`: the head,
 * or its conflict resolution `commit` (`Landing.resolution`; null for none), does not merge onto `conflict.main`, so the core makes
 * a resolution onto it. `batch`: the car whose landing was refused. `carFix`: car `batch` failed with no culprit in its log
 * (`needs-car-fix`), and the core starts its triage on the car's `tip`, whose clear fix is kept for the head onto `base`. `repin`: the
 * merge train's repin of the PR's pins failed again (src/merge/train/repin.ts): only a person can say how to go on (CannotRule
 * repin-failed).
 */
export type MergeRefused = { head: string; at: string; reason: string; canClear: boolean; retryAt?: string; main?: string; conflict?: ResolutionConflict; batch?: number; carFix?: CarFixAsk; repin?: true };
/**
 * A merge train car's ask for its triage (MergeEvent `needs-car-fix`): the car, its tip, the commit a fix is kept onto, the car's PRs
 * (absent on older asks), and what failed.
 */
export type CarFixAsk = { car: number; tip: string; base: string; prs?: number[]; failing: FailingTest[] };
/**
 * A conflict resolution the train judged: its commit (null: the head as it was, or no resolution) and the commit it does not merge
 * onto (a car's base: the default branch head or the tip of the car below).
 */
export type ResolutionConflict = { main: string; commit: string | null };
/**
 * A fork's pull request AutoCraft carries (src/item/carry.ts): GitHub refuses AutoCraft's push to its branch for good at `head`
 * (`why`), a person accepted that head, and work a person started or approved needs the push. AutoCraft opens a pull request
 * from its own branch in the base repository at that head, which keeps the author's commits, moves the item's work there
 * (`Carried`) and closes this one. `task`: the refused task, and whether it was put back first among the requests to run on the
 * carrying PR. `refusal`: what the refused task's end would have asked or answered without a carry (its `cannot` end, or the
 * refused update's landing), which the reducer asks or answers when the carry ends without a carrying PR (ItemEvent
 * `carry-ended`). `off`: why it ended so; it stays at `head`, so that head is not carried again, and a new head clears it.
 * A `cannot` refusal's `onHead`: the refused ci-fix's change could not go onto the fork's own head (CannotBlock `onHead`).
 */
export type Carry = {
  head: string;
  at: string;
  why: string;
  task: { id: number; kind: TaskKind; trigger: TaskTrigger; requeued: boolean };
  refusal:
    | { kind: "cannot"; rule: "fork-workflows" | "cannot-push"; detail: string; triesLeft: boolean; onHead?: true }
    | { kind: "update"; landing: { why: "fork-workflows" | "push-denied"; detail: string }; model: string | null };
  off?: string;
};
/** What the carrying pull request takes over from the carried one, as it was when the carry was sent. */
export type Carried = Pick<ItemRow, "goal" | "fullReview" | "afterReview" | "started" | "approved" | "acceptedHead" | "seenHead" | "weight" | "weightAuto" | "weightGiven" | "parts" | "requests" | "updateFirst" | "droppedWork">;
/**
 * The PR a carrying PR carries, and its author, whom AutoCraft addresses on the carrying PR in place of itself (facts.ts prAuthor);
 * null when GitHub named none, so AutoCraft addresses no author there.
 */
export type CarriedFrom = { item: ItemKey; author: string | null };

/**
 * A run's diff read found the PR's live head at `to` while the mirror still showed `from` (InfraEnd.movedTo), at `at`. The task
 * was cancelled and the PR is read again; until the mirror's read after `at` or a head-moved event, next() starts no new work at
 * `from` (ReviewFacts.headLeft).
 */
export type HeadLeft = { from: string; to: string; at: string };

export type ItemRow = {
  item: ItemKey;
  kind: ItemKind;
  state: State;
  goal: Goal | null;
  /** Goal merge: a full review first (`review and merge`). */
  fullReview: boolean;
  /** Set by a command; the reducer clears it when the next review of the item ends. */
  afterReview: AfterReview | null;
  started: By | null;
  /** The merge approval. On an issue: `implement and merge`. */
  approved: By | null;
  acceptedHead: string | null;
  /**
   * The head of a person's last command or answer on the item (a start, a yes, a `do`); delta reviews and our own pushes
   * never move it. Check 14 approves fork runs only at this head (design 2.7).
   */
  seenHead: string | null;
  weight: number;
  /**
   * The weight is the automatic merge rule's default (WEIGHT_AUTO), not a number a person gave. A person's start, approval or
   * command without a weight replaces it with WEIGHT_DEFAULT; a weight a person gave clears the flag and is never replaced.
   */
  weightAuto?: boolean;
  /**
   * A person's `weight` command set the weight, so the automatic rule keeps it even when it equals WEIGHT_DEFAULT. False while
   * the weight is a default, the automatic one or the person default a command without a weight left.
   */
  weightGiven?: boolean;
  parts: Part[];
  /** Set by an `ask author`; cleared by the reducer when the author pushes or comments after it. */
  authorAsk: AuthorAsk | null;
  /** A person's pushing tasks waiting behind the live pushing task (I10), oldest first; next() check 5 starts the first. */
  requests: TaskSpec[];
  /** Set exactly while next() returns `merge`: the merge queue is these rows (`queueOf`, src/merge/adapter.ts). */
  mergeQueued: MergeQueued | null;
  /**
   * Set while next() holds the PR out of the merge queue only for a merge pause (a switch, the surge, the merge breaker, the daily
   * merge limit) or for its pins not read yet, at the head it was queued at (`head`, with `at` when it was queued there): the merge
   * pass keeps the PR in its car (src/merge/train/pass.ts leftQueue), whose landing the guard still refuses until it is queued again.
   * Any other result clears it. Absent or null: none.
   */
  mergePaused?: MergeQueued | null;
  /** From MergeEvent `merge-started` until its result, a head move, or the facts finding the call lost (I2). */
  mergeStarted: MergeStarted | null;
  /** From MergeEvent `refused` or `needs-resolution` until the head moves, a later merge starts, or a mirror event that can clear it (design 6.2). */
  mergeRefused: MergeRefused | null;
  /** The retry counts' reset point (design 3.5): a head move, an answer or a person's command. Null: count every task at the head. */
  triesSince: string | null;
  /** Set exactly in state waiting (I3). */
  wait: Wait | null;
  /** Set exactly in state parked (I5). */
  parked: Parked | null;
  /** Goal work a person set in the same message after an `update`: it waits for that update's merge (UpdateFirst). */
  updateFirst?: UpdateFirst | null;
  /** A person's asked work that did not run on the approved item (DroppedWork), oldest first; absent or null: none. */
  droppedWork?: DroppedWork[] | null;
  /** An issue's implementation PR. */
  prNumber: number | null;
  /** A red-main PR's targets, set by the reducer from `PrFacts.redMain`; null for any other item. `queueOf` reads it. */
  redMain: FailingTest[] | null;
  /** A person's `ignore`s (design 7.1): the links to these items that the item goes on without. */
  ignored: Ignored[];
  /**
   * The items a person's `after #N` holds the item's work behind (design 7.1): no task starts until each has landed (a PR merged,
   * an issue closed as completed). Each item step removes the items that have landed and drops the field once none are left;
   * goal work or pushing work sent without `after`, a release or a close clears it; absent: none.
   */
  after?: ItemKey[];
  /** Set while AutoCraft carries the PR to a pull request of its own (Carry); a push by someone else clears it. */
  carry: Carry | null;
  /** On a PR AutoCraft opened to carry another (ItemEvent `carried`): that PR and its author. */
  carriedFrom?: CarriedFrom | null;
  /** A run found the PR's live head moved while the mirror still shows the old one (HeadLeft); a head-moved event clears it. */
  headLeft?: HeadLeft | null;
  /**
   * When a person last asked for a plain issue review (`review`, `review and implement`, `review and plan`, or a `plan` that has
   * the issue reviewed first: a bare one, or any on an issue with no goal; the By.at of their command). While it is set, a
   * person's earlier investigation does not make the issue's review an investigation (src/item/facts.ts issueInvestigates, which
   * reads only whether it is set); a later `investigate` clears it. Not written once an issue review since the start has ended.
   * Absent or null: no such request.
   */
  reviewAskedAt?: string | null;
  version: number;
  updatedAt: string;
};

// ---- facts (2.7, 2.8) -----------------------------------------------------------------------------------------------------

/** A task that is live on the item (queued or running). A queued task's wait is `queuedHold()` (src/item/next.ts), from these facts. */
export type LiveTask = {
  task: Task;
  /** A run is claimed and running. */
  claimed: boolean;
};

/** The item's live tasks: at most one pushing task (I10), and the read-only ones. */
export type LiveTasks = { pushing: LiveTask | null; readOnly: LiveTask[] };

/**
 * The retry counts of one task kind at one head since `ItemRow.triesSince` (design 3.5); a `do` task counts on its own
 * (`triesKey`). `lastTaskId`: the newest counted task of the key. `own`: how many of the `work` tries failed for AutoCraft's own
 * fault (`FailedEnd.own`) under the code running now; such tries from before the last release by new code are not in `work`.
 * `lastLayer`: the layer of the newest run's infra end; `lastFault`: the newest run ended on AutoCraft's own fault (FaultEnd).
 */
export type Tries = {
  head: string | null; since: string | null; work: number; infra: number; own?: number; lastLayer?: InfraLayer; lastFault?: true; lastEndedAt?: string; nothingToDo?: boolean;
  /** Runs that ended because the diff could not be read (UnreadEnd), and the newest one's reason when it is the newest run. */
  unread?: number; lastUnread?: string;
  /**
   * The newest run ended on a source over its size limit (SourceSizeEnd): the commit it refused (`on`: the task's own head, or one
   * on the default branch's side), the source's size (`atLeast`: a lower bound of it), the setting that gave the limit then, and
   * `seen`, the default branch's head when the refused build was queued. queuedHold holds the task on it while that commit stands
   * and the limit now (FactsBase.sourceMaxBytes) is below `bytes`.
   */
  lastSource?: { head: string; on: "pr" | "default"; bytes: number; setting: string; atLeast?: true; seen?: string };
  /**
   * The newest run ended on a commit AutoCraft's clone lacks objects of after a repair (CloneIncompleteEnd): the commit (`on` as for
   * lastSource) and the objects still missing. queuedHold holds the task on it while the task still seeds at that commit.
   */
  lastClone?: { head: string; on: "pr" | "default"; missing: string[]; lacks: number };
  /**
   * The newest run ended because the image `image` of toolchain `toolchain` lacks `packages`, which the repo's CI gate installs
   * (PackagesMissingEnd). queuedHold holds the task on it while that toolchain's image reference now (FactsBase.toolchainImages) is
   * still `image`.
   */
  lastPackages?: { toolchain: string; image: string; packages: string[]; more?: number };
  /**
   * The infra bound's counts (src/task/retry.ts). `infraBound`: the counted infra ends since the newest outcome, stop that
   * went on, or stop counted as a failed work try; for a queued or running task its ends before `since` count too. The ends of a
   * task that ended at the bound (infra-repeats) clear it and `infra`, so the next task of its key counts from its own first end.
   * `sameInfra`: the newest of them in a row with one error (infraErrorKey), with that key, how many, and the task of the newest.
   * A new task starts its own streak unless `carries`: that task ended at the bound, so the next task goes on with the streak
   * and ends at the bound again once the streak reaches INFRA_SAME_MAX (at its first end with that error only when the streak
   * already held INFRA_SAME_MAX - 1), while other ends back off or wait as usual. Ends that found no room (NO_ROOM) count toward
   * neither; an outcome, a stop that went on, or a stop counted as a failed work try ends both.
   */
  infraBound?: number;
  sameInfra?: { key: string; n: number; taskId: number; carries?: true };
  lastTaskId?: number;
  /**
   * `ci-fix`: its ends at the head that found the failure not the PR's (`notOursEnd`), oldest first, each with the failing tests
   * its trigger named. They are no failed tries: next() check 17 updates the branch or reruns the failed jobs after one instead.
   * Ends at the heads AutoCraft's own updates came from (`update.ownFrom`) come first, each with the `head` it ended at.
   */
  notOurs?: { taskId: number; tests: string[]; head?: string }[];
  /**
   * `update`: the default-branch heads (as the mirror read them) of the updates next() started after such an end
   * (TaskTrigger.notOurs), at the head or at the heads of `ownFrom`.
   */
  updatedFor?: (string | null)[];
  /**
   * `update`: the heads AutoCraft's own updates (or conflict fixes) nobody requested came from, newest first: the head's own
   * update pushed over the first, and so on. A failed-twice question asked at one of them still holds at the head (causeHolds).
   */
  ownFrom?: string[];
  /**
   * `ci-fix`: the newest CI fix end at the head or at the heads of `update.ownFrom` pushed nothing while none of the failing
   * `checks` had a readable log and the default branch does not fail them (src/data/task undiagnosedEnd): next() asks a person
   * (cannot `ci-undiagnosed`). `answered`: it ended before the item's tries were last reset (an answer).
   */
  undiagnosed?: { taskId: number; checks: string[]; answered?: true };
  /**
   * `update`: the newest update at the head found the default branch at `base` not merging cleanly (TaskResult.unclean), and no
   * conflict task at the head has ended without failing since. While the default branch is still at `base`, next() check 13
   * starts `conflict` on it, whatever GitHub's mergeability says; a conflict that merged or found the merge clean ends it, so it
   * cannot start another. `from`: the default head the mirror had read when next() started the update (TaskTrigger.notOurs.main);
   * the update may have fetched a newer one, so check 13 also counts the end while the stored default head is still `from`.
   * `problems`: the merge was clean but the gate refused the merged tree at lint (TaskResult.unclean `problems`); check 13 passes
   * them to the conflict task (TaskTrigger.lintRefused) while GitHub does not call the PR conflicting. A conflict started for them
   * ends this only once it pushed, found the default branch merged or found the branch cannot take the merge (src/data/task triesOfRows), so a session that changed nothing counts toward the conflict's tries.
   */
  unclean?: { taskId: number; base: string; from?: string; problems?: string[] };
};
/**
 * The key of `FactsBase.tries`: the kind, `do:<taskId>` for a do task, `ci-fix:car` for a merge train car's CI fix
 * (TaskTrigger.carFix), which never counts toward the PR's own ci-fix tries, or `ci-fix:main` for an ejected PR's CI fix on the
 * moved default branch (TaskTrigger.onMain), whose tries count apart from those of the CI fix on the car's base.
 */
export type TriesKey = Exclude<TaskKind, "do"> | `do:${number}` | "ci-fix:car" | "ci-fix:main";
/** The tries key of a task; null for a do spec not yet inserted (it has no tries). */
export function triesKey(task: { kind: TaskKind; id?: number; taskId?: number; trigger?: { carFix?: unknown; onMain?: unknown } }): TriesKey | null {
  if (task.kind === "ci-fix" && task.trigger?.carFix) return "ci-fix:car";
  if (task.kind === "ci-fix" && task.trigger?.onMain) return "ci-fix:main";
  if (task.kind !== "do") return task.kind;
  const id = task.id ?? task.taskId;
  return id === undefined ? null : `do:${id}`;
}

/** Where a model task would run first, for the runner wait it reads until a runner claims it. */
/**
 * Whether a model can read and answer what one person writes on an item now (src/runner/core-route.ts talkOf): `own` their own
 * Task Runner, `opted-in` another user's Interactive slots, `busy` those all in use (`ahead`: interactive calls queued before it),
 * `none` nothing. `changes`: their own Task Runner can take a change, which runs nowhere else.
 */
export type Talk = { state: "own" | "opted-in" | "busy" | "none"; ahead?: number; changes: boolean };

export type RunnerFacts = {
  /** The person whose runner takes it when no shared (opted-in) runner has room (approver or starter), or null when only opted-in runners may. */
  first: string | null;
  /** Some shared runner would take it but is full (its slots or its own Max calls at once): it goes to whichever runner frees first. */
  shared?: true;
  /** With `shared`: some such runner is held by its own Max calls at once, not by its slots. */
  sharedAtLimit?: true;
  /** With `shared` and no `sharedAtLimit`: some such runner has free slots that runs already bound to it will take. */
  sharedHeld?: true;
  /** A runner that may take a model task of this item is ready now. */
  ready: boolean;
  offlineSince?: string;
  why?: RunnerWhy;
};

/**
 * Whether a pod of each pool can start now (`podsOf`, src/item/facts.ts); a pod wait until one can. `misconfigured`: why no
 * workspace can start whatever the capacity (not exactly one session environment), an infra wait on layer workspace.
 */
export type PodFacts = {
  workspace: boolean; build: boolean; misconfigured?: string; unhealthy?: string;
  /** The volume provisioner that has stopped creating volumes for the session environment (its health's stall, src/build/volumes.ts). */
  volumes?: string;
  /** Whether a read-only task (a review, a reply) may take a workspace: only while one slot stays free for pushing tasks. Absent: as `workspace`. */
  readOnly?: boolean;
  /** When a workspace of the item's repo last got ready (while it still is): it ends an infra wait on the workspace or pod layer. */
  readyAt?: string;
};

/** A switch, breaker or limit that covers a step of this item, as the paused wait it gives; `until` only for a limit (I7). */
export type Pause =
  | { ref: `limit:${string}`; by: "limit"; step?: string; until: string }
  | { ref: Exclude<WaitRefs["paused"], `limit:${string}` | `dry-run:${string}` | `source-size:${string}` | `clone:${string}` | `packages:${string}`>; by: "switch" | "breaker" | "surge"; step?: string; until?: never };

/**
 * CI at a head. `unread`: the checks reader has no reading at the head (no pr_checks row, or one for an older head), so whether
 * CI reported is not known yet. `unreported`: a reading at the head shows no check reported.
 */
export type CiState = "pending" | "unread" | "unreported" | "green" | "red";
export type CiFacts = {
  head: string;
  state: CiState;
  total: number;
  running: number;
  /**
   * The mirror names failing checks only, so facts fill `{ id: "check:<name>", check: <name> }`; tests and locations come
   * from a log read (`noNewFailures`, src/mainci/no-new.ts, reads the head's logs for these entries).
   */
  failing: FailingTest[];
  /**
   * The failing tests and locations from the head's parsed logs (`testsOf`, src/merge/flakes.ts), when a read exists; a check
   * whose log named nothing stays as `check:<name>`. Absent while no read exists, CI is not settled red, or the failure is
   * transient or infra-only.
   */
  tests?: FailingTest[];
  failingChecks: string[];
  /** The failed workflow runs at the head (ids from the checks' links), what a `rerun-failed` effect reruns (check 17). */
  failingRunIds: string[];
  /**
   * Every failure is a time-out, a cancel or a lost runner, or its log shows a network or runner error and no error in the code
   * (design 2.7 check 17).
   */
  transient: boolean;
  /**
   * The failed tests, when the failure is tests only and nothing in the log ties them to the PR's changed files (no build or lint
   * error, no failed test in a changed module, no panic or backtrace location in a changed file): a flaky test, rerun once before a
   * CI fix (src/task/ci-triage.ts). Absent or empty otherwise.
   */
  flakyTests?: string[];
  /**
   * Every failure is one of the repo's known flakes (src/merge/flakes.ts): `entries`, the failing tests and locations; `reruns`, the
   * reruns at one head they get before the failure counts as real. Absent otherwise.
   */
  knownFlakes?: { entries: string[]; reruns: number };
  rerunsAtHead: number;
  /** The CI fix tasks whose finding that the failure is not the PR's got its rerun of the failed jobs at the head (check 17). */
  rerunAfter?: number[];
  /**
   * AutoCraft CI ended at the head without a verdict on the code (conclusion timed_out: its build could not run, or a networked
   * fetch failed; or cancelled): why (`reason`, the run's summary), when its last run ended (`at`), its reruns at the head since
   * the tries were last reset (`tries`), whether its build failed before any step ran because no environment can take it
   * (`noEnv`), the layer it failed on (`layer`: the network for a failed fetch, else the pod layer) and whether that layer's
   * health check passes now (`layerHealthy`), and the packages its toolchain image lacks when its build failed before any step for
   * them (`packages`: the toolchain, the image reference and the names). Check 17 reruns it and never starts a CI fix for it. Absent
   * otherwise.
   */
  ownCiUnrun?: { reason: string; at: string; tries: number; noEnv?: true; layer: "pod" | "network"; layerHealthy: boolean; packages?: { toolchain: string; image: string; packages: string[]; more?: number } };
  /** Every failing test also fails on the default branch at the CI's base or its current head (4.3); unknown while a log is unread. */
  noNewFailures: boolean | "unknown";
  /**
   * The failures came in with the default branch and it has fixed them since (design 4.3): the newest default-branch run that
   * ended (at the current head, or the newest settled one while the current one runs) does not fail them all, whether it is
   * green or red for other reasons, and every one is in the set of an older red default-branch head, this sha (a check whose log
   * names no test or location failed there by its name). The tree CI tested at the head holds that red head and neither the
   * newest ended head nor the current one (unknown counts as holding the red head only), so the next merge car, built on the
   * current head, tests the PR without them (next.ts check 17). Absent otherwise: the failures are the PR's.
   */
  fromDefault?: string;
  /**
   * The failures are the default branch's, which is still red (design 4.3): its red head `sha` fails every one, a check whose log
   * names no test or location by its name. `checks` are the PR's failing checks. The item waits for the default branch (next.ts
   * mainWait) instead of a CI fix; once it is green, `fromDefault` takes over. `newer`: the default branch's current head, past
   * `sha`, whose CI has not ended, when the tree CI tested at the PR head is known not to hold it: nothing waits for that CI, and
   * the next merge car, built on it, tests the PR there. `redMainPr`: the repo's red-main PR is open or opening
   * (src/item/red-main.ts redMainState), which carries the default branch's delay. Absent otherwise.
   */
  onDefault?: { sha: string; checks: string[]; newer?: string; redMainPr?: true };
  /** Fork runs wait for approval at this head. */
  forkRunsAwaiting: boolean;
  /** runsSig of the fork runs waiting at this head: runs that wait after an approval get an approval of their own (forkApprovalKey). */
  forkRunsSig?: number;
  /** The approve-runs effect for the fork runs waiting now (forkApprovalKey at `forkRunsSig`) exists: until it does, CI is not settled by time. */
  forkRunsApprovalSent?: true;
  /**
   * CI at the head waits: on checks that run, fork runs waiting for approval, or approved runs that have not reported. `state`
   * is what the stored checks alone say (without `stuck` ones), `since` the latest thing that started CI there (the head first
   * seen, an approval of its runs, a rerun or a restart AutoCraft sent, or a read of the checks that showed CI starting, such as
   * a rerun or an approval on GitHub) and `boundMs` how long CI may take from it (ciSettleBoundMs). Past the bound with no check
   * running, next() goes on with `state`, as if CI had settled; while a check runs, only the wait's settle time is read from it.
   * Absent otherwise: where a person must approve the runs, and while every pending check is queued (a runner queue ends no wait).
   */
  held?: { state: CiState; since: string; boundMs: number };
  /**
   * Checks still pending at the head past the settle bound (`held`) that started, wait for an environment's approval, or are an
   * app's check runs queued with no workflow run: they no longer count as running, and `state` is read from the other checks. A
   * queued Actions job is never stuck (GitHub cancels it after a day). `required`: those the repo requires (the default
   * branch's rules as the merge train read them, else its recent cars' stored roles, else the gate checks); with one, the head
   * counts as having no check reported (unless another check failed). `inFailedRun`: those in a workflow run where a job failed,
   * which GitHub refuses to rerun while they run. The rest are left out. `restart`: the restarts of the head's workflow runs
   * sent for stuck checks (stuckRestartKey), apart from the report bound's.
   */
  stuck?: { names: string[]; required: string[]; inFailedRun?: string[]; restart: CiFacts["restart"] };
  /** The approve-runs effect at this head failed for good (GitHub refused it): check 14 waits `github` instead of approving again. */
  forkApprovalRefused: { at: string; reason: string } | null;
  /** Commits after the head a person saw touch `.github/` (fork runs are then never approved). */
  touchesWorkflows: boolean;
  /** When the head was first seen; the report bound of a head with no check counts from it. Absent: no bound applies. */
  seenAt?: string;
  /** The repo's median CI time (src/data/item/ci-duration.ts); null without history. */
  medianMs?: number | null;
  /** The repo's last failed CI read (its stored `ci` pass fault, src/runner/core-pass-faults.ts), only while the head is unread. */
  readError?: string;
  /**
   * The `restart-ci` effects sent at this head (design 5.1): how many (the next one's key), and the newest one the outbox did
   * not skip (an item asking or parked skips it): pending, done with the runs it found and those it reran, or failed for good.
   * `at`: when it settled, or was added while pending. `ours`: the repo's CI is run by AutoCraft (RestartResult.ours), so another
   * restart can rerun its run even after one that reran nothing. `answered`: a person answered the head's ci-silent question after
   * this restart, set only on a `fruitlessRestart`. Null for none.
   */
  restart?: { sent: number; last: { state: "pending" | "done" | "failed"; at: string; runs: number | null; rerun: number | null; error: string | null; ours?: true; answered?: true } | null } | null;
  /**
   * A repo with no CI, an item with goal merge, and no GitHub check at the head (design Q5): AutoCraft's build and test of the
   * head, which `state` and the failing check read in place of GitHub's checks. Absent otherwise.
   */
  build?: BuildCheck;
};

/**
 * AutoCraft's build and test of a head. `none`: nothing runs or ran at the head (next() requests one). `running`: requested,
 * queued or running. `passed`/`failed`: the build task's end (`taskId`), or the gate's build and test of the push that made the
 * head. `tries`: the requests at the head (the next request's key); `lost`: those whose task ended without running its steps,
 * the last at `lostAt` with `error`.
 */
export type BuildCheck = {
  /** `unread`: whether the head has the build AutoCraft runs is not read yet. */
  state: "unread" | "none" | "running" | "passed" | "failed";
  taskId: number | null;
  tries: number;
  lost: number;
  lostAt: string | null;
  error: string | null;
  /** The plan step that failed (`failed`). */
  step?: string;
};

/** The reviews that cover the item's code (checks 8–11). */
export type ReviewFacts = {
  /** The head is the accepted head or reached from it by AutoCraft's own pushes (I8). */
  headAccepted: boolean;
  /** A full review covers an accepted head. */
  fullCovered: boolean;
  /** The start heads of the full reviews done since the item was started (the heads a review a person started read). */
  fullHeads?: string[];
  /** A final check (or the full review) covers the head's code. */
  finalCovered: boolean;
  /** Goal review: the review is done and its recommendation is ready to ask. */
  reviewDone: boolean;
  /** The newest review task of any scope: the recommendation question's cause, so a newer review replaces the question. */
  lastReviewTaskId: number | null;
  /** The recommendation of the newest full review that replied or gave one (a delta review gives none); null when it has none. */
  recommendation: Recommendation | null;
  /** The full review `recommendation` comes from; null with it. */
  recommendationTaskId: number | null;
  /**
   * A fix after that review made parts, or a push `do` that answered its recommendation was checked (fixCheck), so its words
   * describe code that changed since.
   */
  fixedSince?: true;
  /** The newest review is a delta review after that one: others' commits followed the code it judged. */
  pushedSince?: true;
  /** The changed files that review says it did not read (TaskResult.uncovered); absent when it read them all. */
  uncovered?: { taskId: number; files: string[] };
  /** The accepted head is our push the mirror has not seen yet: reached from the mirror's head by our own pushes alone (next() waits github "mirror"). */
  aheadOfMirror?: boolean;
  /**
   * The live head a run found while the mirror still shows the head it left (ItemRow.headLeft) and has not read the PR since:
   * next() waits github "mirror" and starts no new work at the stale head.
   */
  headLeft?: string;
  /** Our push someone removed: the mirror read the PR after our push of the accepted head was done and its head is still under it (an author force-pushing an older branch). That push; next() check 8 reviews the head as the author's move. */
  ownPushUndone?: string | null;
  /**
   * The pre-merge review (scope `pre-merge`): `due`, the merge of this approved, not quiet PR waits for one (the automatic rule
   * approved it, or AutoCraft pushed a change other than an update or a conflict merge after the approval); `covered`, a done one
   * read a head the current head is reached from through AutoCraft's updates, conflict merges and checked fix-ups alone, so the
   * merge goes on and the post-merge review reads only what the merge lands beyond it (src/item/reduce.ts).
   */
  preMerge?: { due: boolean; covered: boolean };
  /**
   * AutoCraft's own fix-up on the way to the head that no fix-check has read yet: the fix task and the parts it targeted. next() checks
   * it. Also a push `do` that answered a recommendation (TaskTrigger.questionId): `doHead` is the head it pushed, and `parts` the
   * parts it answered.
   */
  fixCheck?: { fixTask: number; parts: number[]; doHead?: string };
  /**
   * The newest push of a task a person asked for (requestedBy other than the automatic rule) that the head is reached from
   * through AutoCraft's own pushes: the task, who asked, its kind, the head it started at, the commit it pushed and when it ended.
   * Such work runs beside an open question; a question asked before `at` is checked against the new head (causeHolds, next()).
   */
  personPush?: { taskId: number; login: string; kind: TaskKind; from: string; to: string; at: string };
};

/**
 * Merge facts, by source. The merge runs as `runsAs(row)`: the approver, or the app (null) for the automatic merge rule.
 */
export type MergeFacts = {
  /**
   * From the merge train's car tables: the car the item is in; null when it is in none. `rerun`: the car's CI failed and its failed
   * runs were rerun; the car waits for that rerun's result. `ci`: from the car's integration PR's stored checks at the car's tip,
   * with the repo's optional checks left out, how many still run of how many; absent while none are stored there.
   */
  batch: { id: number; ref: string; pr?: { number: number; url: string }; rerun?: boolean; ci?: { running: number; total: number } } | null;
  /**
   * Where the train last placed the PR at its head (MergeEvent `car-place`), as the item's `ci` wait keeps it: the close rule's wait
   * in the queue, or its car's place in the train while it is still in that car. Null: no place told yet.
   */
  place: CarPlace | null;
  /** From the mirror: GitHub says it can be merged now. */
  mergeable: "mergeable" | "conflicting" | "unknown";
  /**
   * `ItemRow.mergeStarted` at the current head whose call `mergeCallLive` (src/merge/adapter.ts) finds live: the merge call
   * is in flight, so the item is working (I2). Null when the row has none, or its call is lost.
   */
  inFlight: { head: string; since: string } | null;
  /**
   * `ItemRow.mergeRefused` at the current head. A CI refusal (`main`) counts only while the default branch reads as it did then: the
   * PR's checks changing clears it (reduce.ts), and so does the branch's next head or state, which its `main-ci` event re-checks. A
   * refused landing of a car (`batch`) counts only while the PR is in that car.
   */
  refused: { reason: string; canClear: boolean; at: string; retryAt?: string; main?: string; conflict?: ResolutionConflict; batch?: number; repin?: true } | null;
  /** From the access tables: the person the merge runs as still has write access; true when it runs as the app. */
  approverCanWrite: boolean;
  /** A rule only a person can satisfy refuses the merge (human-review, base-not-default), from the mirror's rules or `refused`. */
  humanRule: CannotRule | null;
  /**
   * The newest car the train ejected the PR from at its current head as a culprit of the car's failure (merge_ejections; a
   * batch-era failed-alone batch counts the same): the car's tip whose CI failed, the tests that failed there (from its `ejected`
   * event), and the reason. Null once set aside (`batch-again`, or a CI fix that found the failure is not the PR's) at or after the
   * ejection, or once the train found the failure was not the PR's (outcome `wrong`): the head joins no car while it holds. A later
   * ejection at the same head shows again, whatever was set aside before it. `onMain`: once a CI fix of
   * the car ended at this head and the default branch moved past the car's base, that branch's head, which the next CI fix merges
   * the PR with in place of the base (TaskTrigger.onMain); null before then.
   */
  ejected: { car: number; commit: string | null; reason: string | null; failing: FailingTest[]; onMain: string | null } | null;
  /**
   * The car the PR is in asked for its triage on this PR at its head (MergeRefused `carFix`): its log traced the failure to no PR.
   * Null once a ci-fix of that car was started (it runs, or ended), or the PR left the car.
   */
  carFix?: CarFixAsk | null;
  /** From the repo's settings: its merge queue runs dry (merge_dry_run), so a queued merge holds on it. Absent: false. */
  dryRun?: boolean;
  /**
   * The writers whose changes-requested review holds the PR's fix-ups, CI fixes and merge (src/merge/changes-requested.ts heldBy),
   * from the newest reading of each writer's latest review: the mirror's sync or the landing's live read. A reviewer's own later
   * instruction that starts or approves work ends theirs. Absent or null: none.
   */
  changesRequested?: ChangesRequested | null;
  /**
   * The landing's live read of the PR's reviews failed REVIEW_READ_FAILURES times in a row, the last at `at`, and the PR left its
   * car: its merge waits the review-read backoff. A successful read (the mirror's sync, or the landing's) ends it. Absent or null: none.
   */
  reviewsUnread?: { failures: number; at: string } | null;
  /**
   * The car base the train found the head not merging onto (`refused.conflict.main`), when an earlier conflict task of the item,
   * started at this head, ended finding that base cannot be built (TaskResult.carBase `unbuildable`, from the tasks table): its
   * detail and task. A `gone` end and a source size refusal do not count: both are read again. No conflict task
   * starts onto it again at that head (next.ts check 13). `asked`: a `cannot` question with rule `base-unbuildable` was already
   * asked for that base at this head and default branch head. Absent or null: none.
   */
  unbuildable?: UnbuildableBase | null;
};

/** A car base an earlier conflict task found takes no resolution (MergeFacts.unbuildable). */
export type UnbuildableBase = { base: string; why: "unbuildable"; detail: string; taskId: number; asked: boolean };

/**
 * The login a merge, and the other writes made as the approver, run as: null (the app identity) when the automatic merge
 * rule approved the item, or when nobody did.
 */
export function runsAs(row: Pick<ItemRow, "approved">): string | null {
  const login = row.approved?.login ?? null;
  return login === AUTO_RULE ? null : login;
}

/** The part of an item's row the Task Runner routing reads (src/runner/core-route.ts): an ItemRow is one. */
export type RouteRow = Pick<ItemRow, "item" | "kind" | "state" | "goal" | "weight" | "approved" | "started" | "redMain"> & { wait: Pick<Wait, "kind"> | null };

/** A pull request approved for merge: goal merge with a merge approval, a person's or the automatic merge rule's. */
export const mergeApproved = (row: Pick<ItemRow, "kind" | "goal"> & { approved: object | null }): boolean => row.kind === "pr" && row.goal === "merge" && row.approved !== null;

/**
 * Whether a task is on the merge path: it carries a pull request approved for merge into the default branch, so it is claimed
 * before every other task (core-route.ts claimOrder, the runner's task-job order). That is every pushing task on such a PR (a
 * fix-up of its planned parts, a CI fix, a merge-train ejection's fix, a conflict resolution on the branch or for a merge car, a
 * default-branch update, the automatic repin, a person's change before the merge) and every review of it before the merge (the
 * full review of `review and merge`, the delta review of a moved head, the final check, the pre-merge review that runs beside CI,
 * the check of AutoCraft's own fix-up): next() merges none of these PRs until they end, and they take the approved lane's priority.
 * A queued question on such a PR (a read-only `do`) does not hold its merge, and a post-merge review runs after it.
 */
export const onMergePath = (task: Pick<Task, "kind" | "scope" | "pushes">, row: Pick<ItemRow, "kind" | "goal"> & { approved: object | null }): boolean =>
  mergeApproved(row) && (task.pushes || (task.kind === "review" && task.scope !== "post-merge"));

/**
 * Whether an approved item's code changed under AutoCraft after the approval, so its merge gets the post-merge review's check
 * (before the merge: ReviewFacts.preMerge; after it, when no pre-merge review covered the merged head: src/effects/followups.ts
 * postMergeReviewDue): the automatic merge rule approved it, or a pushing task other than an `update` or a `conflict` ended with a
 * push at or after the approval. An update (a merge of the default branch) and a conflict merge change nothing of the PR's own diff:
 * the gate refuses a conflict push whose own change differs (task/contract.ts scope sentence).
 */
export function changedSinceApproval(row: Pick<ItemRow, "approved">, tasks: readonly Pick<Task, "pushes" | "kind" | "state" | "pushedHead" | "endedAt" | "createdAt">[]): boolean {
  if (!row.approved) return false;
  if (row.approved.login === AUTO_RULE) return true;
  const since = Date.parse(row.approved.at);
  return tasks.some((t) => t.pushes && t.kind !== "update" && t.kind !== "conflict" && t.state === "done" && t.pushedHead !== null && Date.parse(t.endedAt ?? t.createdAt) >= since);
}

/** The person who approved the item, else the person who started it; null when only the automatic merge rule did, or nobody. */

/**
 * Work the automatic rule took up and no person started or approved: the only work a switch or the surge breaker pauses
 * (owner, 11-28). A person's start, approval or `take` (which moves the rule's approval to the taker) makes it theirs.
 */
export const automatic = (row: Pick<ItemRow, "approved" | "started">): boolean => {
  const by = [row.started, row.approved].filter((b) => b !== null);
  return by.length > 0 && by.every((b) => b.login === AUTO_RULE);
};

export function personOf(row: Pick<ItemRow, "approved" | "started">): string | null {
  return [row.approved?.login, row.started?.login].find((l): l is string => !!l && l !== AUTO_RULE) ?? null;
}

/** Whether a person (not the automatic merge rule) started or approved the item. */
export const startedByPerson = (row: Pick<ItemRow, "approved" | "started">): boolean => personOf(row) !== null;

/**
 * Whether a person asked for a task or request (requestedBy other than the automatic merge rule). A person's pushing work runs
 * beside an open question (next() common, src/task/gate.ts itemLease); AutoCraft's own waits for the answer.
 */
export const askedByPerson = (spec: Pick<TaskSpec, "requestedBy">): boolean => spec.requestedBy !== null && spec.requestedBy.login !== AUTO_RULE;

/** A pending effect GitHub's limit held back (src/effects/outbox.ts): its key, the limit's wait ref, and when it is sent again. */
export type PacedEffect = { key: string; ref: "rate-limit" | `budget:${string}`; until: string };

type FactsBase = {
  item: ItemKey;
  row: ItemRow;
  now: string;
  /** The item's pending effects held back by GitHub's write budget or rate limit; absent or empty: none. */
  paced?: PacedEffect[];
  question: Question | null;
  /** The task whose end asked the open question (Question.taskId), from the item's tasks; absent or null when there is none. */
  asker?: Task | null;
  live: LiveTasks;
  /** Retry counts at the current head since `row.triesSince`, by `triesKey`. */
  tries: Partial<Record<TriesKey, Tries>>;
  /**
   * The item's runner route by task kind: runners opted in for the repo and that kind first (a red-main PR's ci-fix: the Fix red
   * main opt-in), then the approver's or starter's runner. Absent for a harness kind (HARNESS_KINDS).
   */
  runner: Partial<Record<TaskKind, RunnerFacts>>;
  /** Each person whose own task is live or requested on the item: their runner (their `do` and `ask` run there, design 7.2). */
  ownRunners: Record<string, RunnerFacts>;
  pods: PodFacts;
  /** Pauses that cover this item's steps, by task kind and `merge`. */
  paused: Partial<Record<TaskKind | "merge", Pause>>;
  /**
   * The item's repo's source size limit in bytes now (src/build/source-limit.ts): a task whose last run found its source over the
   * limit (Tries.lastSource) waits until it covers the source. Absent: not read, and nothing holds such a task.
   */
  sourceMaxBytes?: number;
  /** The setting that gives `sourceMaxBytes` now: the repo's `source_max_mib:<repo>` when set, else `source_max_mib`. */
  sourceSetting?: string;
  /**
   * Each toolchain's image references now in the enabled kubernetes environments that take builds, sorted: a task whose last run
   * found its toolchain image lacking packages (Tries.lastPackages) waits while one of them is that image. Absent: not read.
   */
  toolchainImages?: Record<string, string[]>;
  /** Unhealthy layers, with when they went unhealthy. */
  infra: Partial<Record<HealthLayer, string>>;
  /** When newly deployed code last released AutoCraft's own faults (src/runner/core-health.ts releaseFaults): it ends infra waits from before it. */
  released?: string;
  /**
   * What each checked layer's health check found when it last ran, and when (src/runner/core-health.ts): a pass after a task's
   * last infra failure ends its infra wait. A layer never checked is absent.
   */
  layerChecks?: Partial<Record<InfraLayer, { healthy: boolean; at: string; since?: string }>>;
  /**
   * The upstream pull requests of the item's live and requested autorepins, keyed by the upstream's id (`TaskTrigger.upstream`);
   * none for an autorepin whose target names no tracked repository.
   */
  repins: Record<string, RepinFacts>;
  /** The item's relations to other items (src/deps/links.ts); absent reads as none. */
  links?: LinkFacts;
};

/**
 * What an item waits on and what waits on it. `waitsOn`: the relations the mirror found (a PR head that pins a commit or branch
 * of another tracked repo's PR, or a text that says it depends on one), without those a person ignored, each with the other
 * item's state as the mirror has it (`unknown`: the mirror does not have it). A person's autorepin is held by its own task
 * (`repins`). `atHead`: a manifest link was read at the item's current head (a text link always is). `repinRan`: an automatic
 * autorepin of that PR ended on this item. `neededBy`: the open items with goal merge, not parked, that have a link to this
 * item they did not ignore (a manifest link of a head that only inherits its pins, pinsInherited, does not count);
 * `neededByPeople`: their starters and approvers. `depsUnread`: the PR head's manifests are not read
 * yet (src/deps/policy.ts readsDeps), so a pin on an open PR may still be unknown; `depsGaveUp`: their reads failed through
 * the infra retry series (depsReadState), and the PR goes on without them. `cycle`: a chain of PRs with goal merge that wait
 * on each other through this one (the chain from this item to the one that waits on it); `asks`: this item is the one the
 * cycle asks on (the first of the chain by repo and number). `hidden`: the other repos named here whose items this item's
 * viewers may not see (not public, and not its own repo).
 */
export type LinkFacts = {
  waitsOn: WaitLink[]; neededBy: ItemKey[]; neededByPeople: string[]; depsUnread: boolean; depsGaveUp?: { head: string; fails: number };
  cycle?: { chain: ItemKey[]; asks: boolean }; hidden?: string[];
  /**
   * The head's pins on tracked repos whose commit is not on that repo's default branch (src/deps/on-default.ts), as last read,
   * without those a person ignored (a pin `ignore`, or the `ignore` of the link that names the pin).
   */
  offDefault?: OffDefaultPin[];
};
/**
 * A pin on tracked repo `upstream` (its name) at `commit`, which is not on any of its integration branches (its default branch,
 * or one its pull requests merge into: `branches`, those other than the default branch), read at PR head `head`; `crates`: the
 * crates that use it. `merged`: the upstream pull request holding the commit that merged into an integration branch by a squash
 * or rebase, with its merge commit; `repinRan`: an automatic autorepin of that pull request ended on this item.
 */
export type OffDefaultPin = {
  upstream: string; commit: string; crates: string[]; head: string;
  /** The branch or tag names the pins at this commit use (a merged link that names one is the same pin). */
  refs: string[];
  /** `off`: GitHub says it is not on the branch; `checking`: no answer yet; `failed`: none through the infra retry series (held as off). */
  check: "off" | "checking" | "failed";
  /** Moves of the upstream's default branch after which it was still off, or GitHub still gave no answer (OFF_DEFAULT_MOVES). */
  moves: number;
  branches?: string[];
  merged?: { number: number; commit: string };
  repinRan?: boolean;
};
/**
 * Moves of an upstream's default branch without a pinned commit, or without GitHub's answer for it, after which the PR's
 * maintainers are asked how to go on: by then the commit is unlikely to get there (a tag on a release branch, a squash-merged
 * PR the mirror did not link), or GitHub to compare it (a commit a force push dropped).
 */
export const OFF_DEFAULT_MOVES = 3;
/**
 * A pin found off its upstream's integration branches is checked again after this long even when the default branch did not
 * move: the commit can reach another integration branch, or a pull request holding it can merge, with no event AutoCraft sees.
 */
export const OFF_DEFAULT_RECHECK_MS = 3600_000;
/**
 * `head`: the PR head a manifest link was read at (null for a text link); a person's `ignore` of the link names it. `source`
 * `after`: a person's `after` (ItemRow.after). `hold`: the item's work waits until the other item lands (a text's `Depends on`
 * line, or `after`), not only its merge. `state` `merged`: it landed (a PR merged, or an issue closed as completed); `closed`:
 * it closed without landing (a PR closed unmerged; an issue closed as not planned, as a duplicate, or with no reason given).
 */
export type WaitLink = { item: ItemKey; source: "manifest" | "body" | "after"; state: "open" | "merged" | "closed" | "unknown"; pin: string | null; head: string | null; atHead: boolean; repinRan: boolean; hold?: true };

/**
 * The upstream pull request an autorepin follows, and why the autorepin still waits on it (null: it can run). `on: "github"`:
 * only GitHub can say when it ends (merged, and `via` must hold its commit; or the mirror does not have it), so it waits
 * `github` with the registered poll; otherwise it waits `item` on the upstream while the mirror has it open.
 */
export type RepinFacts = { item: ItemKey; waits: string | null; on?: "github"; via?: string };

export type PrFacts = FactsBase & {
  kind: "pr";
  /** `authorActiveAt`: the author's last push or comment on the item (check 6a). */
  /** `defaultHead`: the default branch's latest head the mirror read; null before the first read. */
  /** `ownHead`: the head repository is the pipeline account's fork (a PR AutoCraft opened on the legacy identity). */
  /** `ownPr`: the PR's GitHub author is one of AutoCraft's logins (its implementations, carries and red-main PRs alike). */
  github: { state: "open" | "merged" | "closed"; draft: boolean; head: string; base: string; defaultBranch: string; defaultHead: string | null; author: string; authorActiveAt: string | null; fork: boolean; maintainerCanModify: boolean; ownHead?: boolean; ownPr?: boolean };
  /** AutoCraft writes as the GitHub App (src/github/identity.ts), which GitHub lets push no workflow change to a fork. */
  app?: boolean;
  /**
   * A red-main PR (design 4.4): the default branch's failing tests it exists to fix, derived from its branch (which names the
   * default-branch head it was cut from, src/item/red-main.ts) and the failures stored for that head. Null for any other PR.
   */
  redMain: FailingTest[] | null;
  /**
   * A red-main PR's branch, change and default branch; absent for any other PR (a red-main PR without it reads as `unread`).
   * `change`: whether the head differs from the default branch it merges into (GitHub's changed files, additions and
   * deletions of the head); `unread` while the mirror has none. `main`: the default branch's newest head and whether it counts
   * as red, and while it is red its settled red head `at` and the failing `checks` there that are not optional; null with no head
   * stored. `targetsAt`: the default-branch head whose stored failures are `redMain`. A red-main PR with no change merges
   * nothing: it is closed once the default branch is green; while the default branch is red its CI fix starts from those failures.
   */
  redMainChange?: { branch: string; change: "none" | "some" | "unread"; main: { sha: string; red: boolean; at?: string; checks?: string[] } | null; targetsAt?: string };
  /**
   * The sensitive-content reasons of the current head (src/core/sensitive.ts: README, brand files, CI and build configuration,
   * third-party links), loaded only for a goal-merge PR the automatic rule alone approved: the rule's intake checks the head it
   * takes up, and this checks every later head before the merge. Empty: none. `unread`: GitHub could not be read for this head
   * yet (read outside the reducer's transaction, `prefetchSensitive`). `diff`: neither GitHub nor git gave the head's diff, in
   * `failures` reads; the next is not before `retryAt` (INFRA_BACKOFF_MS), and the DIFF_UNREAD_MAX-th asks `cannot`. Absent for
   * any other PR.
   */
  sensitive?: string[] | "unread" | { diff: string; failures: number; retryAt: string };
  /** Where AutoCraft's merge of the default branch into the PR lands (design 2.7 checks 13 and 19). */
  landing: Landing;
  /** The person's work queued after their `update` (TaskTrigger.afterUpdate), by the update's key; absent: none waits. */
  afterUpdate?: Record<string, AfterUpdate>;
  ci: CiFacts;
  review: ReviewFacts;
  merge: MergeFacts;
};

/**
 * Whether the PR's head holds the merge of the default branch a person's `update` made, for the work they asked for after it.
 * `holds`: the head is the commit that holds it (the pushed merge, or the start head that held the default branch already) or is
 * reached from it by AutoCraft's own pushes. `unseen`: the update pushed `head`, which the mirror does not show yet. `running`: the
 * update is live or still asked for. `dropped`: the head will not hold it (the update failed, was cancelled, merged nothing into
 * the branch, or someone else's push moved the head after it); `why` says which, for the reply.
 */
export type AfterUpdate = { state: "holds" } | { state: "unseen"; head: string } | { state: "running" } | { state: "dropped"; why: string };

/**
 * Where AutoCraft's merge of the default branch into a PR lands. `branch`: on the PR's branch, through `update` or `conflict`.
 * `own-side`: the branch cannot take it from AutoCraft, so a merge batch merges the PR's head with the default branch, and a
 * conflict is resolved on AutoCraft's side for that batch. `why`: the merge brings CI workflow changes to a branch on the author's
 * fork, which GitHub lets no app push (`fork-workflows`, while AutoCraft writes as the GitHub App); GitHub refused AutoCraft's push
 * to a fork that allows no edits by maintainers (`edits-off`, until the mirror says it allows them or the tries are reset after the
 * refusal); null when only a resolution keeps it there. Read from the mirror (head repository, maintainer edits), the GitHub
 * identity and the refusal recorded at the head (src/data/landing, why `push-denied` there). `resolution`: the newest conflict
 * resolution made for a batch at the head, kept whatever the tries count since.
 */
export type Landing = {
  to: "branch" | "own-side";
  why: "fork-workflows" | "edits-off" | null;
  resolution: { commit: string | null; base: string; remote?: string; branch?: string; at: string } | null;
};

export type IssueFacts = FactsBase & {
  kind: "issue";
  github: { state: "open" | "closed"; author: string; authorActiveAt: string | null; defaultBranch: string; defaultHead: string | null };
  /** The issue review's result is ready to ask as a recommendation. */
  reviewDone: boolean;
  /** An issue review since the item was started gave its recommendation, whatever the goal is now. */
  reviewEnded: boolean;
  /** The newest issue review task (an investigation included) and its recommendation; null when there is none. */
  review: { taskId: number; recommendation: Recommendation | null } | null;
  /**
   * The issue's review is an investigation (review scope `investigate`): it is classified as a bug (`bug`), or a person asked for
   * an investigation since it was started and that is still their latest review request: no plain review was asked for after it
   * (ItemRow.reviewAskedAt; src/item/facts.ts issueInvestigates).
   */
  investigates: boolean;
  /**
   * The issue is classified as a bug (a type label on GitHub first, else the settled classification; src/item/facts.ts
   * issueIsBug), so its review is an investigation whoever asked. Absent: it is not.
   */
  bug?: boolean;
  implementationPr: { number: number; state: "open" | "merged" | "closed" } | null;
  /**
   * The issue's current plan (src/task/plan.ts currentPlan): the newest plan task's, when it is newer than the newest issue review.
   * The implementation follows it; null: the issue is planned first.
   */
  plan: { taskId: number; rev: number; head: string | null; size: PlanSize } | null;
  /** The close effect sent after the implementation PR merged failed past its last retry: next() waits `github` and sends nothing. */
  closeRefused: CloseRefused | null;
};

export type CloseRefused = { at: string; reason: string };

export type Facts = PrFacts | IssueFacts;

// ---- next() (2.7, 2.8) ----------------------------------------------------------------------------------------------------

/**
 * The one decision, five variants (I6). `start-task` `hold` is `queuedHold()` (`"harness"`: a harness kind the reducer claims
 * at once); `merge` `hold` is `mergeHold()` until the adapter reports `merge-started`; `wait` sends `effects` first; `done`
 * names the state the item is in.
 */
export type Next =
  | { type: "start-task"; task: TaskSpec; hold: Wait | "harness"; why: string }
  | { type: "merge"; head: string; hold: Wait; why: string }
  | { type: "wait"; wait: Wait; effects: Effect[]; why: string }
  | { type: "ask"; ask: Ask; why: string }
  | { type: "done"; state: "idle" | "working" | "asking" | "parked" | "merged" | "closed"; why: string };

// ---- events (2.4, 2.6) ----------------------------------------------------------------------------------------------------

/**
 * What a person sent, as applied: the reader's commands, already authorised (src/commands). `head`: the head the person saw.
 * `handed`: on an implementation PR, the instructions its issue's people gave that the implementation did not make: each becomes a
 * planned person part of the PR, made before the merge.
 */
export type CommandEvent = { kind: "command"; by: By; commands: Command[]; text: string; head?: string | null; read?: ReadRecord; handed?: string[] };
/** `yes`: an unclear answer (`commands` null) the router read as a yes, too unsure to run: a proposal it answers stays open. */
export type AnswerEvent = { kind: "answer"; by: By; questionId: number; text: string; commands: Command[] | null; head?: string | null; yes?: true; read?: ReadRecord };
/**
 * A message a model reads after the request returned (src/commands/request.ts): its `read` job, keyed by the message's event
 * key, reads it and answers with a `reply`. The first item's event holds what the reading needs: every item the message was
 * sent for (`items`, when more than one), where a surface takes the reply (`replyTo`, and `replyAuthor`, the surface's keyed hash
 * of the sender), the question and the head the sender saw.
 */
export type MessageEvent = { kind: "message"; by: By; text: string; items?: ItemKey[]; replyTo?: string; replyAuthor?: string; questionId?: number; head?: string };
/** One item's line in the reply to a message, and whether the message's commands ran there. */
export type ReplyLine = { item: ItemKey; line: string; ran: boolean };
/** What a surface's follow of the items that ran records (src/discord/threads.ts): the sender, the commands read, the sender's keyed hash there. */
export type ReplyFollow = { login: string; command: string; author?: string };
/**
 * AutoCraft's reply to a `message`: what the reading ran or why nothing ran. `to` is the message's event key. `replyTo`: the
 * surface's reply target (a Discord message), which gets one reply for the whole message: only the first item's reply carries
 * it, with every item's line (`items`) and what a follow of the items that ran records (`follow`).
 */
export type ReplyEvent = { kind: "reply"; to: string; text: string; replyTo?: { via: Via; ref: string; items?: ReplyLine[]; follow?: ReplyFollow } };
/** A message from one person to others (`@login …`): shown and sent to them, never run. */
export type NoteEvent = { kind: "note"; by: By; text: string; to: string[]; read?: ReadRecord };
/**
 * A message the chat router read as unclear, with a reading it proposes (src/commands/request.ts): nothing runs, and the reading
 * becomes the item's open question, whose yes runs `recommendation` (the validated plan's commands). `line`: the question's text,
 * the same reply on every surface.
 */
export type ProposalEvent = { kind: "proposal"; by: By; text: string; recommendation: Command[]; line: string; read?: ReadRecord };
/**
 * A person takes back their command, answer or message (`said`, its event key; `from`, who sent it) before a Task Runner took
 * the work it asked for: its queued tasks are cancelled and its requests waiting on the row dropped. A task already running
 * stays, and a withdraw that finds nothing queued is refused.
 */
export type WithdrawEvent = { kind: "withdraw"; by: By; said: string; from: string };

/**
 * Everything that can change an item (closed set). Item events carry the item; resource events carry re-check keys and
 * re-run every item waiting on one of them.
 */
export type ItemEvent = { item: ItemKey; at: string; key?: string } & (
  | { kind: "opened"; itemKind: ItemKind }
  | { kind: "head-moved"; head: string; own: boolean; pusher: string | null }
  | { kind: "checks-changed"; head: string }
  /** The activity read stored the files of the PR's head (src/data/mirror/activity.ts): facts read from them are current. */
  | { kind: "files-read"; head: string }
  | { kind: "draft-changed"; draft: boolean }
  /** The PR's base branch changed on GitHub: next() re-reads the base, so a base question whose cause is gone is withdrawn. */
  | { kind: "base-changed"; base: string }
  | { kind: "mergeable-changed"; mergeable: "mergeable" | "conflicting" | "unknown" }
  | { kind: "comment"; author: string; commentId: string }
  | { kind: "review-submitted"; reviewer: string; state: string }
  | { kind: "merged"; by: string | null; sha: string | null }
  | { kind: "closed"; by: string | null }
  | { kind: "reopened" }
  | CommandEvent
  | AnswerEvent
  | MessageEvent
  | ReplyEvent
  | NoteEvent
  | ProposalEvent
  | WithdrawEvent
  | { kind: "auto-eligible" }
  /**
   * The dependency links of `from` (this item, or one linked to it) changed, or `from` started, stopped or parked work that
   * waits on its links: what the item waits on, what waits on it and a cycle through it are read again.
   */
  | { kind: "links-changed"; from: ItemKey }
  /** The app's permissions on the owner's repositories changed, and the item's failed-twice question came from a push GitHub refused for them: the tries reset. */
  | { kind: "permissions-granted"; owner: string }
  /** AutoCraft opened this PR to carry `from` by `author` (ItemRow.carry; null: GitHub names none): it takes over `from`'s work (`moved`). */
  | { kind: "carried"; from: ItemKey; author: string | null; moved: Carried }
  /**
   * The carry of this PR at `head` from `since` (Carry.at) ended without a carrying PR (`why`): the refusal it stood for is asked
   * or answered here (Carry.off).
   */
  | { kind: "carry-ended"; head: string; since: string; why: string }
  /**
   * The carrying PR `to` of this PR's carry at `head` from `since` (Carry.at) was closed without this PR closing (the author pushed
   * again, or the close failed): the work goes on here. The work `to` took (`moved`) comes back only while this PR still holds
   * that carry and has no work any more; otherwise it keeps its own, and a carry a person stopped gets nothing back.
   */
  | { kind: "carry-back"; to: ItemKey; head: string; since: string; moved: Carried }
  | { kind: "run-claimed"; taskId: number; runId: number; runner: string | null }
  /** `cancelled`: the run ended because its task was cancelled while it ran (CancelledEnd), which its history line says. */
  | { kind: "run-ended"; taskId: number; runId: number; cancelled?: true }
  /** `movedTo`: the live head the run's diff read found when the PR had left the task's start head (InfraEnd.movedTo). */
  | { kind: "run-lost"; taskId: number; runId: number; layer: InfraLayer; error: string; movedTo?: string }
  /**
   * The sweep's correction of a task left running with no open run (src/item/sweep.ts): `runId` is its newest run, which ended
   * (null: it has none). Applied only while that still holds, it ends the task's try as the runner layer's failure: the retry
   * rule queues its next try or ends it.
   */
  | { kind: "task-stranded"; taskId: number; runId: number | null }
  | { kind: "merge-event"; event: MergeEvent }
  /**
   * An effect failed past its retries: a history line only; it never changes the state (design 3.6). A refused merge and a
   * missing token come as MergeEvents; a refused fork-run approval is read back as `CiFacts.forkApprovalRefused`.
   */
  | { kind: "effect-failed"; effectId: number; effect: Effect["kind"]; error: string }
  | { kind: "sweep" }
  | { kind: "migrated" }
);

/**
 * Resource events. `keys` are the re-check keys the emitter knows are affected:
 * - `item-moved`: `{ kind: "item", ref: "<repo>#<n>" }` of the item that moved (its dependants wait on it).
 * - `batch-changed`: `{ kind: "ci", ref: "batch:<id>" }` and `{ kind: "item", ref: "batch:<id>" }` (members and the cars
 *   behind it). A batch that forms wakes no PR waiting on `queue:<repo>`: its members come by their `joined-car` merge events,
 *   and a queued PR whose place changed by its `car-place` event.
 * - `main-ci`: `{ kind: "ci", ref: "main:<repo>" }`; also opens or closes the repo's red-main PR (src/item/red-main.ts).
 * - `main-moved`: `{ kind: "ci", ref: "main:<repo>" }`, once per new default-branch head whose CI has not ended (its `main-ci`
 *   follows when it does): a PR red with an older head's failures goes on at once (CiFacts.onDefault `newer`).
 * - `runner-changed`, `opt-in-changed`: `{ kind: "runner", ref: "login:<login>" }`, and `repo:<repo>` for each repo it serves.
 * - `pod-ready`, `capacity-freed`: `{ kind: "pod", ref: "<pool>:<repo>" }`; a ready workspace also `{ kind: "infra", ref: "workspace" }`.
 * - `signed-in`: `{ kind: "access", ref: "login:<login>" }`.
 * - `switch-changed`, `breaker-changed`, `limit-changed`: `{ kind: "paused", ref }` as in the wait ref table; a
 *   `switch-changed` with `repo: null` (the global switch) sends `{ kind: "paused", ref: "switch:*" }`.
 * - `source-limit-changed`: `{ kind: "paused", ref: "source-size:<repo>" }`, per repo whose source size limit a write changed
 *   (every tracked repo for the instance's `source_max_mib`).
 * - `toolchain-image-changed`: `{ kind: "paused", ref: "packages:<repo>" }`, per repo on a toolchain whose image reference a
 *   write of a build environment changed.
 * - `health-changed`: `{ kind: "infra", ref: <layer> }`, sent when a layer's check flips to failing and at each check that
 *   passes (src/runner/core-steps.ts healthFlips); new code's release of AutoCraft's own faults (layer `harness`, healthy)
 *   also re-checks every infra wait and the open failed-twice and cannot questions. A check that flips to passing
 *   (`recovered`) also re-checks the open cannot questions: an infra-repeats question on that layer ends, unless it is marked `retried` (next.ts causeHolds).
 * - `permissions-changed`: `{ kind: "github", ref: "item:<repo>#<n>" }` of the owner's items that wait on GitHub.
 * - `github-budget`: `{ kind: "github", ref }` (`rate-limit` or `budget:<action>`), sent by the GitHub write wrapper or the
 *   registered poll when the limit resets.
 * - `time-due`: the items `waitsDue` returns (backoff, paused with a limit, infra at its `until` and every INFRA_RECHECK_MS); no keys.
 */
export type RecheckEvent = { at: string; keys: RecheckKey[] } & (
  | { kind: "item-moved"; other: ItemKey; state: State }
  | { kind: "batch-changed"; repo: string; batch: number; change: BatchChange }
  | { kind: "main-ci"; repo: string; head: string; red: boolean; failing: FailingTest[] }
  | { kind: "main-moved"; repo: string; head: string }
  | { kind: "runner-changed"; login: string }
  | { kind: "opt-in-changed"; repo: string }
  | { kind: "pod-ready"; repo: string; pool: "workspace" | "build" }
  | { kind: "capacity-freed" }
  | { kind: "signed-in"; login: string }
  | { kind: "switch-changed"; repo: string | null }
  | { kind: "breaker-changed"; ref: `breaker:${string}` }
  | { kind: "limit-changed"; ref: `limit:${string}` }
  | { kind: "source-limit-changed"; repo: string }
  /** A toolchain's image reference changed in a build environment: the repo's items held by packages its image lacked go on. */
  | { kind: "toolchain-image-changed"; repo: string; toolchain: string }
  | { kind: "health-changed"; layer: HealthLayer; healthy: boolean; recovered?: true }
  /** The app's permissions on an owner's repositories changed (an installation webhook): what GitHub refused may pass now. */
  | { kind: "permissions-changed"; owner: string }
  | { kind: "github-budget"; ref: Exclude<WaitRefs["github"], `item:${string}`> }
  | { kind: "time-due" }
);

export type Event = ItemEvent | RecheckEvent;
export type EventKind = Event["kind"];

/** One `item_events` row. */
export type EventLine = { id: number; item: ItemKey; at: string; kind: EventKind; actor: string | null; via: Via | null; data: unknown; before: State | null; after: State; line: string };

/** What the reducer did with one event for one item. */
export type Reduced = { item: ItemKey; before: State | null; after: State; next: Next; changed: boolean; line: string | null };

// ---- view (8.3) -----------------------------------------------------------------------------------------------------------

export type ViewLabel = "Not started" | "Working" | "Waiting for author" | "Waiting" | "Needs answer" | "On hold" | "Backlog" | "Merged" | "Closed";

export type View = {
  item: ItemKey;
  kind: ItemKind;
  state: State;
  label: ViewLabel;
  /** The one state sentence, translated: the task and who runs it, the wait and what ends it, the question's recommendation. */
  line: string;
  /**
   * The state sentence's first clause as a sentence, without the runner, counts in parentheses or what ends the wait (line.ts Said).
   * No surface reads it now: public ones show `public`, private ones `line`.
   */
  headline: string;
  /**
   * The state as public surfaces (Discord, the GitHub status comment and merge check) show it, as a sentence: no internal login (a
   * Task Runner owner's or a sign-in wait's), Task Runner, slot, quota, login-refresh, offline, pod, volume, workspace environment
   * or infrastructure detail (line.ts Said `pub`). A wait on the item's author or a reviewer names that public GitHub login on
   * purpose.
   */
  public: string;
  /** The wait is past its bound (WAIT_TABLE). */
  delayed: boolean;
  goal: Goal | null;
  fullReview: boolean;
  weight: number;
  /** A pull request nobody started: a full review that read the code ended at its current head. */
  reviewed: boolean;
  people: { startedBy: string | null; approvedBy: string | null; heldBy: string | null; answeredBy: string | null };
  /**
   * `offGithub`: the router's proposal of a message sent on another surface, whose text quotes that message: it stays off the
   * public GitHub status comment. `carries`: a yes carries the PR (Cause `cannot` `carry`), so `yesRuns` is empty and `yesLine` says the carry.
   * `planFeedback`: the question of a planned issue's plan (`planned` and planQuestion): text that is no command changes the
   * plan at once, with no model reading it.
   */
  question: { id: number; kind: QuestionKind; text: string; yesRuns: Command[]; yesLine: string; askedAt: string; options: QuestionOption[]; offGithub?: true; carries?: true; planFeedback?: true } | null;
  parts: Part[];
  task: { id: number; kind: TaskKind; scope: ReviewScope | "push" | "read-only" | null; runner: string | null; since: string } | null;
  /**
   * `place` of `of` in the repo's merge queue. `batch`: the car the PR is in; `car`: that car's place in the train (CiWait `car`).
   */
  queue: { place: number; of: number; batch: number | null; car?: { index: number; of: number; minutesLeft: number | null; pr?: { number: number; url: string } } } | null;
  /**
   * What the item's work waits on now (src/sched/wait-line.ts), read only when views() is asked (ViewOptions.waits), else null: the
   * waiting task's place in the queue of the resource it waits for, a build task no environment takes and why (no place), or a
   * running task's activity (what runs for it, or that nothing live does; no queue, so `order` is empty). `text` for every reader,
   * `order` the dispatcher's order key for staff. Never part of `line`,
   * `headline` or `public`, which the status comment shows: it would be edited at every move of the queue.
   */
  wait: { resource: "runner" | "call" | "build" | "workspace" | "github"; text: string; order: string } | null;
  /** An issue's implementation PR; a PR's issue. */
  link: ItemKey | null;
  /** An issue's newest plan; older revisions stay with their tasks and in the history. Null for a PR and an issue never planned. */
  plan: ViewPlan | null;
  /**
   * A started issue with a current plan and no implementation PR (request.ts plannedIssue): its commands are `implement` and
   * `implement and merge`, and words that are no command change the plan.
   */
  planned: boolean;
  /** An issue's newest investigation of its bug (review scope `investigate`); null or absent for a PR and an issue never investigated. */
  investigation?: ViewInvestigation | null;
  /**
   * A pull request's downstream consumers that its newest full review at the current head found the change breaks, with their uses (TaskResult.breaks);
   * null or absent when it found none, the head has no full review or the item is an issue.
   */
  breaks?: Break[] | null;
  history: { at: string; kind: EventKind; actor: string | null; line: string }[];
};

/** A bug's investigation as surfaces show it: its task, the default branch head it ran at, and the report (src/task/investigate.ts). */
export type ViewInvestigation = { taskId: number; head: string | null; investigation: Investigation };

/** A plan as surfaces show it: its revision, the default branch head it read, and whether the implementation follows it (currentPlan). */
export type ViewPlan = { rev: number; head: string | null; plan: Plan; current: boolean };

/** The instruction of an autorepin AutoCraft starts for a found link (LinkFacts): the upstream as `name#n`. */
export const autoRepinText = (on: ItemKey): string => `${on.repo}#${on.number}`;
