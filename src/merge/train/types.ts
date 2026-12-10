// The shapes every module of the bounded merge train shares, so the close rule, car builder, CI, failure handling, landing and the
// pass can be written apart and meet here. Rows live in src/data/merge/train.ts; this file holds no logic beyond `notBuilt`.
//
// Conventions the modules rely on:
// - Durations are milliseconds; times in rows, cars and events are ISO strings; "now" is `TrainDeps.now()` (a Date). The one
//   exception is `TrainMetrics.approvalsPerMin` (and `Params.rate`): approvals per minute, so the value test's P uses L in minutes.
// - `Train.cars` holds the active cars (state checking or open), bottom first: `cars[0]` is built on the default branch
//   (`base === root`), and `cars[i].below === cars[i - 1].id` with `cars[i].base === cars[i - 1].tip`. The train is one stack.
// - A car is a `merge_batches` row. Every car the train builds has a `burstId` (the id of the bottom car of the layered batch it was
//   built in); a car with none was built by the code before the train, sits after the stack in `Train.cars`, and the first pass
//   supersedes it.
// - Layered batches open through `openBurst` (src/data/merge): it chains `below` itself, so a NewCar's `below` counts only for the
//   first car of the burst.
// - Known flakes come from src/merge/flakes.ts; a car's failing set at its tip is read from pr_head_failures like a PR head's, so
//   cars carry no rerun-entries column.
// - MergeEvent (events.ts) replaces the adapter's union when the pass is switched on. `refused` drops `stale`, `missingToken`,
//   `required` and `conflict` (no direct merge, no token wait; a conflict is `needs-resolution`). `MergeJob` and `MergeCall` move
//   to events.ts unchanged.
// - `state` keeps the batch names: `checking` while the car is being built or waits for conflict resolutions, `open` once its PR is
//   open and its CI runs; `merged`, `failed`, `split` and `superseded` end it.
// - A car's `tip` is the head of its integration branch; while it is being built it equals `base`.
// - Item waits: a PR in the queue waits `ci` on `queue:<repo>` with a `CloseWait` as its detail; a car member waits `ci` on
//   `batch:<car id>`. Both reach the core as `car-place` events (events.ts).
// - Steps of a pass take a `PassCtx` and the train as it stands and return the train after the step; they emit item events through
//   `ctx.emit` and write their own rows. Pure deciders (closeRule, orderLayers, decideFailure, planLanding) take plain values.
import type { EndedCarBranch, LaneHolder, MergeCheckRow, TrainMarks } from "../../data/merge/index.ts";
import type { BatchState } from "../../data/merge/types.ts";
import type { Resolution } from "../../data/landing/index.ts";
import type { Db } from "../../db/index.ts";
import type { Exec } from "../../github/exec.ts";
import type { BotDeps } from "../../github/pipeline-account.ts";
import type { Writer } from "../../github/write.ts";
import type { FailingTest, ItemKey } from "../../item/contract.ts";
import type { Querier } from "../../mirror.ts";
import type { BatchGit } from "../batch-git.ts";
import type { Instructions } from "../changes-requested.ts";
import type { QueueRank } from "../rank.ts";
import type { MergeEvent } from "./events.ts";

/** Thrown by the stubs of the modules whose track has not landed yet. */
export const notBuilt = (what: string): never => {
  throw new Error(`merge train: ${what} is not built yet`);
};

// ---- the queue ------------------------------------------------------------------

/** A PR the core put in the repo's merge queue (`ItemRow.mergeQueued`), ready to go into a car. */
export type Waiting = {
  item: ItemKey;
  head: string;
  /** The login the merge runs as; null: the app identity, for an item the automatic merge rule approved. */
  approver: string | null;
  /** When it entered the queue at this head: the hold limit counts from the oldest, the quiet time from the newest. */
  queuedAt: string;
  rank: QueueRank;
  /** A red-main PR's targets: it goes first and alone, and its car is green when these are fixed and nothing new fails. */
  redMain: FailingTest[] | null;
  /** AutoCraft's conflict resolution for the head (resolutions), or null; a resolved PR goes into the last layer. */
  resolution: Resolution | null;
  /**
   * Each person's latest instruction on the item, by lower-case login (src/merge/changes-requested.ts instructionsOf): the landing's
   * live review read lets a reviewer's own later instruction overrule their changes-requested review. Absent: none.
   */
  instructed?: Instructions;
  /**
   * Why the PR is risky (src/merge/train/risk.ts): it rides in a car of its own on top of the train (order.ts), so a failure of it
   * holds back no other PR. Absent or empty: not risky. A red-main PR gets none: it rides alone at the bottom anyway.
   */
  alone?: AloneWhy[];
};

/**
 * One reason a queued PR is risky. `failed-in-car`: its head failed in a car, and no green car run of a new head cleared it since;
 * `ci-red`: its own CI is red at the head with a failure that is new against the default branch's current head, or that cannot be
 * compared (a failing set unread, a stored read that names no failure or lacks a check that is red now, or a failure known only by
 * its check's name); `ci-stale`: the default branch changed files it touches after its CI's base; `fork`: a fork
 * branch AutoCraft cannot update; `review`: the newest code review at the head left changed files unread, or the newest stored review at the head has doubts it did not settle. `text`: one public-safe line.
 */
export type AloneWhy = { kind: "failed-in-car" | "ci-red" | "ci-stale" | "fork" | "review"; text: string };

// ---- cars -----------------------------------------------------------------------

/** A PR in a car, in build order. */
export type CarMember = {
  number: number;
  head: string;
  /** It entered through AutoCraft's conflict resolution (merge_batch_prs.resolved), not its head alone. */
  resolved: boolean;
};

export type Car = {
  id: number;
  repo: string;
  /** `integration-<repo>-<yyyymmdd>-<n>`. */
  branch: string;
  state: BatchState;
  /** The commit the car is built on: the tip of the car below, or the default branch. */
  base: string;
  /** The head of the integration branch; `base` while the car is still being built. */
  tip: string;
  /** The car it is built on; null for the bottom car. */
  below: number | null;
  /** The default branch head under the bottom car of the stack the car was built in. */
  root: string;
  members: CarMember[];
  /** The bottom car of the layered batch it was built in; null: a car from before the train. */
  burstId: number | null;
  /** The red car this one is a split part of. */
  splitOf: number | null;
  /** The car this one rebuilt (a rebuild after an outside push, an ejection or a silent CI), or null. */
  parentId: number | null;
  /** Its integration PR once opened. */
  pr: { number: number; url: string } | null;
  /** `<owner>/<repo>` the branch was pushed to; null before the push. */
  fork: string | null;
  /** When its PR opened: its CI started, and the CI report bound counts from it. */
  prAt: string | null;
  /** The workflow runs on its tip. */
  runIds: number[];
  /** When its first failed job was seen, and that job's name. */
  firstFailedAt: string | null;
  failedJob: string | null;
  /** Reruns of its failed jobs (at most one per tip), and when the last one was asked for. */
  ciReruns: number;
  ciRerunAt: string | null;
  /** When its first refused rerun was taken back: the refusal bound counts from it. Null: none refused, or a rerun started or counts as used since. */
  rerunRefusedAt: string | null;
  /** The merge.culprit call it waits for; null: none asked. */
  culpritCall: number | null;
  /** The one rebuild of a car on which no check reported within the CI report bound. */
  silentRebuilt: boolean;
  /** Its integration branch was deleted after it ended. */
  branchGone: boolean;
  /** The task it waits on (AutoCraft's tip build in a repo with no CI), or null. */
  taskId: number | null;
  buildState: "pending" | "passed" | "failed" | "skipped" | null;
  /** The default branch head after the car landed. */
  mergeSha: string | null;
  /**
   * When its failure was given to the triage session (`needs-car-fix`: a ci-fix of the car on its last PR, which judges the failure
   * and fixes it where the fix is clear), and that task, once the train found it. At most one per car; null: none asked.
   */
  fixAt: string | null;
  fixTask: number | null;
  /** The car CI fixes (car_fixes ids) it was built with, merged with their PRs' merges (build.ts). */
  carFixes: number[];
  /**
   * The PRs of a red car moved to the top of the train while its failure is diagnosed (failure.ts moveRed): it carries that car's
   * triage, culprit call, reruns and wait note. `parentId` names that red car, or, for a moved car rebuilt while it waits for its
   * triage (outside.ts rebuildUnder), the moved car it rebuilt, whose parents lead back to the red car (outside.ts movedFrom). A
   * moved car is never moved again.
   */
  moved: boolean;
  /** One public-safe line: why it waits, ended or failed. */
  summary: string | null;
  /** Why it rides alone: its only member was risky when it was packed (risk.ts aloneText); null: not so. */
  alone: string | null;
  createdAt: string;
  updatedAt: string;
};

/** Where the train's default branch head stands (merge_repo_state.main_sha): the last head it accepted, and who moved it there. */
export type MainMark = { sha: string; by: "train" | "outside"; at: string };

export type Train = {
  repo: string;
  /** null before the train first saw the repo's default branch. */
  main: MainMark | null;
  /** Active cars, bottom first (see the header). */
  cars: Car[];
};

/** A car to open: built on `base` (the tip of car `below`, or the default branch `root`), with its members in build order. */
export type NewCar = {
  repo: string;
  base: string;
  tip: string;
  below: number | null;
  root: string;
  members: CarMember[];
  splitOf?: number | null;
  parentId?: number | null;
  /** `checking` while resolutions are missing or its PR is not open yet. */
  state?: "checking" | "open";
  silentRebuilt?: boolean;
  taskId?: number | null;
  /** Car.carFixes. */
  carFixes?: number[];
  buildState?: Car["buildState"];
  summary?: string | null;
  /** Car.alone. */
  alone?: string | null;
  /** Car.moved, with the diagnosis it carries over from the red car it moved. */
  moved?: boolean;
  fixAt?: string | null;
  fixTask?: number | null;
  culpritCall?: number | null;
  ciReruns?: number;
  ciRerunAt?: string | null;
  firstFailedAt?: string | null;
  failedJob?: string | null;
};

// ---- parameters and metrics -----------------------------------------------------

/** The repo's merge settings (src/data/control/settings.ts REPO_SETTINGS, owner `merge`). */
export type TrainSettings = { quietMinutes: number; /** null: automatic, C / 6 clamped to 5–15 minutes. */ holdMinutes: number | null; runs: number; beta: number };

/** What the repo's recent cars and approvals measure (src/merge/train/metrics.ts). */
export type TrainMetrics = {
  /** C: the median duration of recent green car runs, else the default branch's CI median, else TRAIN_CI_FALLBACK_MS. */
  ciMs: number;
  ciFrom: "cars" | "main" | "fallback";
  /** Approvals (PRs entering the queue) per minute over `windowMs` = max(2C, 60 min). */
  approvalsPerMin: number;
  windowMs: number;
  /** Share of PRs in ended cars that were ejected, over the recent cars; null with too few cars to say. */
  ejectionShare: number | null;
  /** Median runner queue time of car runs (started_at − created_at); null with no runs. */
  queueMs: number | null;
  /** CI minutes the repo's car runs used in the window. */
  ciMinutes: number;
};

/** Everything the close rule and the builder need for one repo at one pass. */
export type Params = {
  repo: string;
  ciMs: number;
  quietMs: number;
  holdMs: number;
  /** K: most car runs in flight. */
  runs: number;
  /** C / K: least time between two car starts while cars are in flight. */
  paceMs: number;
  beta: number;
  /** n: the layer target, 0.7 / ejection share clamped to 8–60. */
  layer: number;
  /** Approvals per minute (TrainMetrics.approvalsPerMin). */
  rate: number;
};

// ---- the close rule -------------------------------------------------------------

/**
 * Why the queue does not close a car yet. `quiet`: approvals still arrive (until the quiet time after the newest); `hold`: the hold
 * limit of the oldest ends first; `pace`: the last car started less than C / K ago; `value`: the value test fails (checked again
 * every pass, no `until`); `slots`: K runs are in flight (a run ending frees one, no `until`); `repin`: the top car waits for its
 * repin (src/merge/train/repin.ts), so no car is built on its tip yet (its lockfile rebuild ending, or failing, ends it; no `until`).
 */
/** `publish`: cars of the repo did not publish past the backoff's last period; a release, a move of the default branch or a newly queued PR ends it. */
export type CloseWaitKind = "quiet" | "hold" | "pace" | "value" | "slots" | "repin" | "red" | "publish";
export type CloseWait = { kind: CloseWaitKind; until?: string };
/**
 * What a PR in the queue waits for: the close rule's wait, or (`unreadable`) its own head, which AutoCraft's clone could not read
 * even after a repair; the cars are built without it until `until` (registry "Unreadable PR head"; absent once its periods are
 * over), and a new head ends it; or (`resolution`) the conflict resolution of PR `behind`, whose own changes conflict with its own
 * (src/merge/train/resolve.ts): its own resolution is asked once that one is in a car or its task ended.
 */
export type QueueWait = CloseWait | { kind: "unreadable"; until?: string; why: string } | { kind: "resolution"; behind: number };

/** A car in flight as the close rule sees it. */
export type InFlight = { car: number; startedAt: string; /** Expected CI time left (C minus time run, at least 0). */ leftMs: number };

/** What closed the car: no approval for the quiet time, or the oldest PR reached the hold limit. Only a quiet close splits evenly. */
export type CloseOn = "quiet" | "hold";

/** The close rule's answer. `wait: null` only when nothing waits. `layers`: stacked cars bottom first, each non-empty. */
export type CloseDecision =
  | { close: false; wait: CloseWait | null }
  | { close: true; on: CloseOn; layers: Waiting[][] };

// ---- building -------------------------------------------------------------------

/** AutoCraft's resolution commit for PR `number` at `head` onto `base`, or null when there is none. */
export type ResolutionLookup = (number: number, head: string, base: string) => Promise<string | null>;
/** The car CI fix (car_fixes id and commit) the car builder merges with PR `number` at `head` onto `base`, or null. */
export type CarFixLookup = (number: number, head: string, base: string) => Promise<{ id: number; commit: string } | null>;

/** A car built in the cache: one merge commit per PR (the PR head its second parent), and the PRs that need a resolution first. */
export type BuiltCar = {
  tip: string;
  /** `fix`: the car CI fix (car_fixes id) merged with the PR's merge. */
  merged: { number: number; head: string; commit: string; resolved: boolean; fix?: number }[];
  /** PRs that conflict onto `base` with no resolution there; they are left out of this car. */
  unresolved: { number: number; head: string; base: string }[];
};

// ---- CI -------------------------------------------------------------------------

/**
 * A check or commit status on a car's tip as its last CI read saw it (a merge_car_checks row). `role`: whether the repo's rules
 * require it, the repo marks it optional, or neither. `status`: queued, in_progress or completed; `conclusion`: GitHub's, null while it runs.
 */
export type CarCheck = {
  name: string; role: "required" | "optional" | "other"; status: string; conclusion: string | null;
  startedAt: string | null; completedAt: string | null; url: string | null;
};

/** One workflow run on a car's tip (a merge_car_runs row). */
export type CarRun = {
  runId: number;
  workflow: string;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  /** GitHub's conclusion; null while it runs. */
  conclusion: string | null;
  cancelled: boolean;
};

/** The first failed job of a car's runs, seen while the runs may still be going. */
export type FirstFailure = { runId: number; job: string; at: string };

/**
 * A car's CI as read now. `none`: no check reported yet; `approval`: its runs wait for a maintainer's approval; `pending`: running
 * with no failed job; `failed`: some required job failed (`first` names the first); `green`: every required check passed on the tip.
 * Whether a failure is new against the car's baseline is redmain.ts's question, not the reading's.
 */
export type CarCiState = "none" | "approval" | "pending" | "failed" | "green";
/**
 * `ended`: everything on the tip that counts has ended: no run, check or status still going, none waiting for approval, and every
 * required check reported. A `failed` reading comes at the first failure and may not have ended; landing on no new failures needs it.
 * `unreported`: required checks that never reported on the tip once everything else ended: a setup problem of the repo's checks, not
 * of a PR, so a car that did not fail waits and is never ejected or split for it.
 */
/**
 * In a repo whose CI AutoCraft runs, its AutoCraft CI run at a car's tip while the run's final check is not on GitHub: `running`
 * since it started (or restarted), or `ended` at `since` with its end not written yet. A failed check of it on GitHub may be the one
 * this run replaces.
 */
export type OwnCi = { state: "running"; since: string } | { state: "ended"; since: string; passed: boolean };

export type CarCiReading = { state: CarCiState; runs: CarRun[]; first: FirstFailure | null; at: string; ended: boolean; unreported?: string[]; ownCi?: OwnCi };

/**
 * How a rerun of a car's failed jobs went: `started` (a rerun runs, or may: the car waits for it), `again` (nothing started and the
 * refusal may clear: the next pass asks again, within RERUN_REFUSED_MAX_MS of the car's first refused try), `used` (no rerun can start:
 * nothing can be rerun, the refusal is final, or it went on past that bound; the car is handled as one whose rerun was used).
 */
export type RerunStart = "started" | "again" | "used";

/** The tip-green check on an exact commit (a car's tip, or a lone PR's head before a car of one). */
export type TipGreen = { green: true } | { green: false; why: string; pending: boolean };

/** The CI side of a car. ci.ts is the GitHub one; the simulator gives its own. */
export interface CarCi {
  /** Pushes the car's branch and opens its integration PR: its CI starts (or, in a repo with no CI, AutoCraft's tip build). */
  start(car: Car): Promise<{ ok: true; pr: { number: number; url: string }; fork: string; at: string } | { ok: false; error: string }>;
  /** Reads the car's runs and jobs at its tip, and records them (merge_car_runs). */
  read(car: Car): Promise<CarCiReading>;
  /** The failing tests and locations of the car's tip (stored in pr_head_failures); `unread` while a log is not read yet. */
  failing(car: Car): Promise<FailingTest[] | "unread">;
  /** Reruns the failed jobs of the runs, and in a repo whose CI AutoCraft runs, its failed AutoCraft CI run at the tip. */
  rerunFailed(car: Car, runIds: readonly number[]): Promise<RerunStart>;
  /** Cancels the car's runs still going; whether they are cancelled (or none was going), false when no cancel could be asked of GitHub. */
  cancel(car: Car): Promise<boolean>;
  /** Closes the car's integration PR with a "Closing:" comment naming `reason`, and cancels its runs. */
  close(car: Car, reason: string): Promise<void>;
  /** Whether `sha` (a car's tip, or a PR head) has every required check green, read on that exact commit. */
  tipGreen(repo: string, sha: string): Promise<TipGreen>;
}

// ---- failures -------------------------------------------------------------------

export type EjectSource = "trace" | "model" | "triage" | "split";

/** A PR named as the cause of a car's failure. */
export type Culprit = { number: number; head: string; car: number; source: EjectSource; /** One public-safe line. */ reason: string };

/** A merge_ejections row. `outcome`: null until the car rebuilt without it reports; `held`: the failure left with it; `wrong`: it stayed. */
export type Ejection = {
  id: number; repo: string; number: number; head: string; car: number | null; at: string; source: EjectSource; reason: string | null;
  outcome: "held" | "wrong" | null;
};

/** What a failure handler knows about a red car beyond its reading. */
export type FailureFacts = {
  /** The tip's new failures against the car's baseline (redmain.ts); `unread` while a log is not read. */
  failing: FailingTest[] | "unread";
  /** The failures are all the repo's known flakes (src/merge/flakes.ts). */
  knownFlake: boolean;
  /**
   * Culprits the trace or the triage session named; else the triage session's or the culprit call's answer: `asking` while the call
   * runs, `flake` when either judged a flake, `none` when neither named a PR (the session's `unclear` included).
   */
  culprits: Culprit[] | "asking" | "flake" | "none";
  /** A car below this one is still running. */
  belowRunning: boolean;
  /** Ejections from this car's lineage the failure shows were wrong (the failure stayed without them). */
  wrong: Ejection[];
  /**
   * The log traced no culprit, and the car's last PR had no triage at its head yet: the failure goes to the triage session
   * (failure.ts case 5). Absent: not so.
   */
  triage?: true;
};

/**
 * What to do with a red car. `wait`: until `why` ends; `rerun`: rerun its failed jobs once on the same commit; `eject`: drop the
 * culprits, cancel the car, rebuild everything behind as one layered batch; `split`: K stacked parts, members in order; `outside`:
 * the failure points outside the car (redmain.ts takes it); `car-fix`: the car's last PR gets the triage session (`needs-car-fix`), which
 * fixes the car where the fix is clear, and the car is rebuilt with the fix. `requeue`: PRs whose earlier ejection was wrong, back to the queue.
 */
export type FailureVerdict =
  | { kind: "wait"; why: "below-running" | "culprit-call" | "log-unread" | "rerun-running" | "tip-run" | "main-rerun" }
  | { kind: "car-fix" }
  | { kind: "rerun"; why: "known-flake" | "model-flake" | "single"; runIds: number[]; requeue?: number[] }
  | { kind: "eject"; culprits: Culprit[] }
  | { kind: "split"; parts: CarMember[][]; requeue?: number[] }
  | { kind: "outside"; failing: FailingTest[] };

// ---- landing --------------------------------------------------------------------

/**
 * What the next landing is. `car`: fast-forward the default branch from `expected` to car `car`'s tip; every car in `carried`
 * (those below it) lands with it. `single`: a car of one, the PR's own green head descends from main's tip and the train is empty,
 * so main moves to `head` with no new run.
 */
export type LandPlan =
  | { kind: "none" }
  | { kind: "car"; car: number; tip: string; expected: string; carried: number[] }
  | { kind: "single"; item: ItemKey; head: string; expected: string };

// ---- the pass -------------------------------------------------------------------

/** The outside world of a pass: GitHub, git, the clock. Tests and the simulator replace any of it. */
export type TrainDeps = {
  /** Every git and gh command. */
  exec: Exec;
  querier: Querier;
  /** The client of the reads after a landing's push, which cannot be undone: none keeps back a read for its reserve. Defaults to `querier`. */
  afterLanding?: Querier;
  now: () => Date;
  /** Directory holding one bare cache repository per repo. */
  root: string;
  /** The app lane's token and client (tests replace them). */
  writer?: Pick<Writer, "mint" | "appClient">;
  /** The head commit of the repo's default branch, or null. */
  mainHead: (repo: string, branch: string) => Promise<string | null>;
  /** Replaces how the app's bot is read (tests). */
  bot?: BotDeps;
  /** Replaces the GitHub CI side (the simulator). */
  ci?: CarCi;
};

/** One pass over one repo, as every step sees it. */
export type PassCtx = {
  db: Db;
  repo: string;
  deps: TrainDeps;
  ci: CarCi;
  git: BatchGit;
  params: Params;
  /** The repo's queue, rank order. */
  queue: readonly Waiting[];
  /** PRs of the queue snapshot that landed or were ejected earlier in the pass, as `<number>@<head>`: no car takes them. */
  gone?: ReadonlySet<string>;
  /**
   * PRs held out of the queue only by a merge pause or unread pins (ItemRow.mergePaused), each with the head it was queued at: a
   * car keeps such a member at that head and does not land until it is queued again. A car whose CI had not started stays
   * unstarted; one whose CI had started keeps running. Absent: none.
   */
  paused?: ReadonlyMap<number, string>;
  now: Date;
  /** Applies an item event and resolves once it is written. */
  emit: (e: MergeEvent) => Promise<void>;
  log: (line: string) => void;
  /** The repo runs dry (merge_dry_run): work out the next car, write nothing to GitHub. */
  dryRun: boolean;
  /** The merge job that holds the repo's merge lane (src/data/merge/lanes.ts): a landing checks it still does right before its push. */
  lane?: LaneHolder;
  /** The repo's train marks (src/data/merge/train.ts TrainMarks), changed and stored by the pass's steps. Absent: none are kept. */
  marks?: TrainMarks;
  /**
   * Reads of the pass's first wave that later steps use while the pass has not changed what they show: the merge checks left as
   * success (land.ts landedAlready, unless it recorded a landing) and the ended cars' branches (sweep.ts, unless a car of `cars`,
   * the train's cars at the read, ended in the pass). Absent: each step reads its own.
   */
  early?: { openChecks: MergeCheckRow[]; ended: EndedCarBranch[]; cars: ReadonlySet<number> };
};
