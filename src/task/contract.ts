// Core v2 contract: tasks (design 3). Every model step is a task on one primitive, the item session; eight kinds; five
// outcomes; one gate for every push; one retry rule. Types only, plus the constant tables the design fixes.
import type { By, CannotRule, ItemKey, ItemRow, Part, Question, StandingReview } from "../item/contract.ts";
import type { Command } from "../commands/contract.ts";
import type { Db } from "../db/index.ts";
import type { GateDeps } from "./gate.ts";
import type { InputDeps, SessionDeps, TurnAs, TurnReply } from "./session.ts";
import type { UpstreamClones } from "./upstreams.ts";

// ---- kinds (3.3) ----------------------------------------------------------------------------------------------------------

export const TASK_KINDS = ["review", "fix", "ci-fix", "conflict", "update", "implement", "plan", "do"] as const;
export type TaskKind = (typeof TASK_KINDS)[number];

/**
 * `investigate`: the issue review of a bug (task.investigate): it reproduces the bug at the default branch's head, finds its root
 * cause and writes a test that fails there. It is an issue review in every other respect (isIssueReview).
 * `pre-merge`: the post-merge review's prompt and model on an approved PR's diff at its head, run before the merge beside CI
 * (src/item/next.ts); the merge waits for it. `fix-check`: the narrow check of one of AutoCraft's own fix-ups, or of a push `do` that answered a
 * review's recommendation (TaskTrigger.doHead), which reads only that push's diff and the parts it targeted (TaskTrigger.fixTask).
 */
export const REVIEW_SCOPES = ["full", "delta", "final", "post-merge", "issue", "investigate", "pre-merge", "fix-check"] as const;
export type ReviewScope = (typeof REVIEW_SCOPES)[number];
/** A review of an issue against its default branch: the issue review, or the investigation of a bug. */
export const isIssueReview = (task: { kind: TaskKind; scope: TaskScope | null }): boolean => task.kind === "review" && (task.scope === "issue" || task.scope === "investigate");
/** A do task pushes when its instructions ask for a change; `ask` and questions run read-only. */
export type DoForm = "push" | "read-only";
export type TaskScope = ReviewScope | DoForm;

/**
 * Whether a kind pushes (design 3.3, column Push): `implement` counts as pushing (it opens a PR); `do` pushes by its form.
 * `TaskSpec.pushes` and tasks.pushes are always `pushesOf(kind, scope)`, never the caller's choice (schema CHECK on tasks).
 */
export const PUSHES: Record<TaskKind, boolean | "by-form"> = {
  review: false, fix: true, "ci-fix": true, conflict: true, update: true, implement: true, plan: false, do: "by-form",
};
export function pushesOf(kind: TaskKind, scope: TaskScope | null): boolean {
  const p = PUSHES[kind];
  return p === "by-form" ? scope === "push" : p;
}

/** The kinds that run without a model: the harness does the work (a clean merge of the default branch). */
export const HARNESS_KINDS: readonly TaskKind[] = ["update"];

/**
 * What a task's stage holds while it runs (the resource-aware scheduler): a workspace pod, Task Runner inference, a build pod,
 * GitHub's write budget, or the repo's external CI.
 */
export const STAGE_RESOURCES = ["workspace", "inference", "build", "github", "ci"] as const;
export type StageResource = (typeof STAGE_RESOURCES)[number];
export type KindStage = { stage: string; resource: StageResource };

const SEEDED: readonly KindStage[] = [{ stage: "seed", resource: "workspace" }, { stage: "session", resource: "workspace" }, { stage: "calls", resource: "inference" }];
// The build stage names are build_tasks.step of the gate's builds (src/task/build-check.ts LINT_STEP and LICENCES_STEP,
// src/data/build/types.ts BUILD_CHECK_STEP), repeated here so the contract imports nothing.
const GATED: readonly KindStage[] = [
  { stage: "gate-licences", resource: "build" }, { stage: "gate-lint", resource: "build" }, { stage: "ci-build-test", resource: "build" },
];
const PUSHED: readonly KindStage[] = [{ stage: "push", resource: "github" }, { stage: "ci", resource: "ci" }];
const PUSHING: readonly KindStage[] = [...SEEDED, ...GATED, { stage: "push-check", resource: "inference" }, ...PUSHED];

/**
 * Each kind's stages in order, with the resource each holds. Shapes only, no amounts: the hourly `estimates` job measures those
 * per (resource, repo, kind, stage) into resource_estimates (src/sched/estimates.ts). `update` runs without a workspace or a model.
 */
export const KIND_STAGES: Record<TaskKind, readonly KindStage[]> = {
  review: SEEDED, plan: SEEDED,
  fix: PUSHING, "ci-fix": PUSHING, conflict: PUSHING, implement: PUSHING, do: PUSHING,
  update: [...GATED, ...PUSHED],
};

/** The push check's scope sentence by kind (design 3.3); a do task's is the maintainer's instructions. */
export const SCOPE_SENTENCES: Partial<Record<TaskKind, string>> = {
  fix: "Fixes parts {parts} and nothing else.",
  "ci-fix": "Makes the failing checks pass without weakening what they test.",
  conflict: "The PR's own change is the same as before the merge.",
  implement: "Implements the issue as planned.",
};

/** What started a task, kept with it (tasks.trigger). */
export type TaskTrigger = {
  /**
   * `fix`: the parts to make. A push `do` that answers a review's recommendation (src/commands/apply.ts): the open parts that
   * recommendation's `fix` names, which its fix-check judges (src/item/facts.ts owesCheck); `questionId` is that question.
   */
  parts?: number[];
  /** `ci-fix`: the failing checks and tests at the head. */
  failingChecks?: string[];
  failingTests?: string[];
  /** `ci-fix`: the commit whose CI the failing checks come from when it is not the task's head (a batch the PR failed alone in). */
  ciAt?: string;
  /** `ci-fix`: the merge batch the PR failed alone in, with its summary (the failure's tail when no check names it). */
  failedBatch?: { id: number; summary: string | null };
  /**
   * `ci-fix` of a car the PR was ejected from (`failedBatch`), after a CI fix of it ended at the head and the default branch moved
   * past the car's base: the default-branch head the PR is merged with in place of that base. Its tries count as `ci-fix:main`.
   */
  onMain?: string;
  /**
   * `ci-fix` of a red merge train car whose log traced no culprit (`needs-car-fix`), on the car's last PR: the triage session works on
   * the car's `tip` (also `ciAt`), with the car's PRs `prs` (absent on older tasks), judges the failure, and only a clear fix is kept,
   * on AutoCraft's side, for the PR at its head onto `base`, the commit before its merge in the car (car_fixes), which the car builder
   * merges in its place. Nothing is pushed to the PR's branch.
   */
  carFix?: { car: number; tip: string; base: string; prs?: number[] };
  /**
   * `review` post-merge of a PR a merge train car landed with AutoCraft's CI fix of the car: each fix commit with the car tip it
   * was made on, so the review reads the fix's own diff beside the PR's.
   */
  carFixes?: { car: number; tip: string; commit: string }[];
  /**
   * `review` post-merge of a PR whose head a pre-merge review covered: that head. The review reads only what the merge landed beyond
   * the PR's diff there (a conflict resolution), beside any `carFixes`.
   */
  reviewed?: string;
  /** `review` fix-check: the fix task whose own diff it reads; `parts` are the parts that fix targeted. */
  fixTask?: number;
  /**
   * `review` fix-check of a push `do` that answered a recommendation (not a fix-up): the head that `do` pushed, at which the check's
   * end marks the parts it finds made fixed (src/item/reduce.ts fixCheckEnds).
   */
  doHead?: string;
  /** `review` delta: the commits since the accepted head. */
  from?: string;
  /** The review task whose findings a fix makes, or the question an answer came from. */
  taskId?: number;
  questionId?: number;
  /**
   * A task run again with a person's answer (apply.ts taskAgain): the question its earlier run asked, as the model wrote it. The
   * session sees it beside the instruction, which holds only the person's words, so the gate and the push check read only theirs.
   */
  asked?: string;
  /**
   * The words of the recommended option a person's yes chose (Command `chosen`), as the model wrote them. Only the session's prompt
   * and the push check's scope carry them, marked as AutoCraft's; the instruction names only the choice, so the gate never reads
   * them as the person's.
   */
  chose?: string;
  /** `ci-fix` in a repo with no CI: the build task of AutoCraft's build and test whose log is the failure (CiFacts.build). */
  buildTask?: number;
  /** `ci-fix` on the repo's red-main PR: the failure is its task, so it never ends "not the PR's". */
  redMain?: true;
  /** `implement`: the plan task whose plan the implementation follows (IssueFacts.plan). */
  plan?: number;
  /** A preset of `do`: autorepin, or the takeover of a standing changes-requested review (src/task/takeover.ts). */
  preset?: "autorepin" | "takeover";
  /**
   * An autorepin's upstream pull request in a tracked repo and the branch its merge must reach (`via`), set where the task is
   * made: from the command's target, or by next() for a found link. Absent: the target names no tracked repo, or is `off`.
   */
  upstream?: ItemKey;
  via?: string;
  /**
   * A task next() started that runs on the runners opted in to this kind's tasks (My tasks), as if it were one: the automatic
   * autorepin, a `do`, runs as a fix-up (src/runner/core-route.ts). Without it a `do` runs only on its requester's runner.
   */
  routeAs?: Exclude<TaskKind, "do">;
  /**
   * `conflict` of a PR whose landing is on AutoCraft's side (PrFacts.landing): its push target is AutoCraft's own branch
   * (`pushTarget`), and a merge batch merges the PR's head with the resolved tree. Nothing is pushed to the PR's branch.
   */
  batchResolve?: true;
  /**
   * `conflict` with `batchResolve` for a merge train car (`needs-resolution`): the commit the resolution is made onto, the tip of the
   * car's clean PRs, in place of the default branch head. The resolution is kept for that base (resolutions.base).
   */
  base?: string;
  /**
   * `conflict` next() started for an update whose clean merge of the default branch at `base` the gate refused at lint
   * (TaskResult.unclean `problems`): the lint problems of that merged tree, which the session fixes. They are untrusted output of
   * the merged tree, so they travel here and never in the instruction, which the gate reads as a person's words.
   */
  lintRefused?: { base: string; problems: string[] };
  /**
   * `update` next() started after a CI fix found the failure not the PR's (check 17): the default branch's head the mirror read
   * then. One such update runs per PR head and default-branch head.
   */
  notOurs?: { main: string | null };
  /** A person's `update` (a `conflict` task): its key, which the work asked for after it in the same message names (`afterUpdate`). */
  update?: string;
  /**
   * A person's pushing work that came after `update` in the same message: the key of that update (`update`). It starts only on a
   * head that holds the update's merge of the default branch, and is dropped with a reply when the head will not hold it
   * (PrFacts.afterUpdate, src/item/reduce.ts afterUpdateDropped).
   */
  afterUpdate?: string;
  /**
   * A review takeover (src/task/takeover.ts): the standing changes-requested reviews it takes over and the clock they were due by
   * (MergeFacts.changesRequested). On the `update` next() starts first, and on the `do` with preset `takeover` after it. `proof`:
   * a proof-only retry of task `taskId`'s proof, which a layer's failure stopped (TakeoverResult.infra): the run reads the reviews
   * live and proves `points` at `commit`, with no reading of the reviews and no session.
   */
  takeover?: { reviews: StandingReview[]; clock: string; proof?: { taskId: number; commit: string; points: string[] } };
  /** The surface and message a `do` reply goes back to. */
  replyTo?: { via: By["via"]; ref?: string };
  /** The event key of the person's command or answer that asked for the task (`read:<message key>` for a message read later): a withdraw of it names it. */
  said?: string;
};

/** The task (or waiting request) was asked for by the person's command, answer or message under the event key `said`; a message read later asks under `read:<said>`. */
export const askedBy = (trigger: Pick<TaskTrigger, "said">, said: string): boolean => trigger.said === said || trigger.said === `read:${said}`;

/** What `next()` or a command asks to start. */
export type TaskSpec = {
  item: ItemKey;
  kind: TaskKind;
  scope: TaskScope | null;
  /**
   * The task may push (or open a PR). One such task is live per item (I10). A person's pushing task meets a live one so:
   * a queued pushing task next() started (requestedBy null) is cancelled and the person's takes its place; behind a running
   * one, or one another person queued, it waits on the row (`ItemRow.requests`) and next() check 5 starts it after.
   * Always `pushesOf(kind, scope)`.
   */
  pushes: boolean;
  instruction: string | null;
  trigger: TaskTrigger;
  /** The person who asked; null when next() started it. A person's do task runs on their own runner outside its limit. */
  requestedBy: By | null;
  headAtStart: string | null;
  /** An existing queued task this spec dispatches, instead of a new row. */
  taskId?: number;
};

export type TaskState = "queued" | "running" | "done" | "cancelled";

// ---- outcomes (3.4) -------------------------------------------------------------------------------------------------------

export const OUTCOMES = ["pushed", "replied", "nothing-to-do", "needs-decision", "failed"] as const;
export type Outcome = (typeof OUTCOMES)[number];

/**
 * What makes a finding block the merge of a PR a maintainer approved (owner, 11-26): it breaks what worked or the build or
 * tests, a security problem, data loss, or the PR does not do what its title and body say.
 */
export const FINDING_CLASSES = ["regression", "security", "data-loss", "off-purpose"] as const;
export type FindingClass = (typeof FINDING_CLASSES)[number];

/**
 * Where a finding says code belongs: in `upstream`, a tracked repo the item's repo depends on, as the repo's guidance says. Its
 * follow-up issue is filed in that repo (`issueIn` "upstream") or in the item's own (`here`), as the guidance says.
 */
export type Placement = { upstream: string; issueIn: "upstream" | "here" };

/**
 * A finding of a review, as the session reports it with its file and line claim. `class`: why it blocks, with `why` in one
 * sentence; absent on a blocking finding the review gave no valid class (a post-merge one is classed after the review,
 * src/task/review/classify.ts) and on every non-blocking one.
 * `placement`: code the PR adds or changes that belongs upstream; such a finding never blocks.
 */
/**
 * `n`: the number the review's commands name it by, from the first new number its prompt gave and its place in the review's list.
 * `inPr`: a pre-merge review's finding in a file the PR's diff changes (src/task/kinds/review.ts reviewEnd). `part`: a fix-check's
 * finding that names a part the fix targeted and did not actually make.
 */
export type Finding = { title: string; detail: string; blocking: boolean; class?: FindingClass; why?: string; file?: string; line?: number; n?: number; placement?: Placement; inPr?: true; part?: number; severity?: Severity };
/**
 * Work a task found beside its own, filed as a follow-up issue after the merge: `file` and `line` say where (the issue's
 * Location), `severity` how much it matters (a low one is noted on the item, not filed).
 */
export type FollowUp = { title: string; body: string; file?: string; line?: number; severity?: Severity };

/**
 * How much a non-blocking finding or a follow-up matters, as the session says. Low misses the filing bar: it is noted on the item
 * page and never filed as an issue. A finding or follow-up without one counts as medium.
 */
export const SEVERITIES = ["high", "medium", "low"] as const;
export type Severity = (typeof SEVERITIES)[number];

/** A severity word read loosely (case and spaces aside); undefined for anything else. */
export function severityOf(v: unknown): Severity | undefined {
  if (typeof v !== "string") return undefined;
  const w = v.trim().toLowerCase();
  return (SEVERITIES as readonly string[]).includes(w) ? (w as Severity) : undefined;
}

/** One find-and-replace in a pull request's description: `old` is text of the current body, `new` its replacement. */
export type DescriptionEdit = { old: string; new: string };
/**
 * A `fix` report's change to the pull request's title or description, for the parts (`parts`, among the task's) that change
 * nothing else: no file change makes them, so the session reports them here and never asks about them. AutoCraft edits its own
 * pull request with it after the run; on a contributor's the status comment shows it as a suggestion.
 */
export type DescriptionChange = { parts: number[]; title?: string; edits: DescriptionEdit[] };

/**
 * One model call of a review variant: its step, lens and area (a number of the plan's areas), model and effort, time, cost (null:
 * none reported), candidates it gave, and why it gave none. `late`: a parallel pass that had not ended when the passes' time
 * bound ran out; its call was withdrawn and `error` says what it was waiting on.
 */
export type PassCall = { step: "specialist" | "integrator"; lens?: string; area?: number; model: string; effort: string; ms: number; cost: number | null; candidates?: number; stopped?: string; error?: string; late?: true };
/** A review variant's run: the variant and its configuration, every call, the totals per step and model, and what the integrator did with the candidates. */
export type ReviewPasses = {
  variant: string; config: unknown; calls: PassCall[];
  /** Under the `auto` plan (src/task/review/plan.ts): its tier, the change's counted size, each area's size and lenses, and what the pass cap changed. */
  plan?: { tier: "small" | "normal" | "large"; lines: number; files: number; areas: { name: string; files: number; lines: number; lenses: string[] }[]; capped?: "lenses" | "areas" };
  /** A pass changed the review's tree, which was put back at the seed commit before the integrator's turn. */
  treeChanged?: true;
  /** Listed candidates the integrator gave no verdict and no finding: shown to staff, never posted. */
  unjudged?: { title: string; file?: string; line?: number }[];
  totals: { step: PassCall["step"]; model: string; calls: number; ms: number; cost: number }[];
  /** Candidates after the merge, those left out of the integrator's list past its limit, and the verdicts it gave. */
  candidates: number; cut: number; rejected: number; unsure: number;
  /** The candidates the integrator was given to check: those after the merge, less the ones past its limit. */
  checked?: number;
  /** Under a variant with the minor floor (VariantConfig.floor): the passes' candidates marked style only and dropped before the merge. */
  floored?: number;
  /** The candidates the floor dropped, with their place, so a real defect marked minor can be found: shown to staff, never posted. */
  flooredCandidates?: { title: string; file?: string; line?: number }[];
};

export const PLAN_SIZES = ["S", "M", "L", "XL"] as const;
export type PlanSize = (typeof PLAN_SIZES)[number];
/**
 * An issue's implementation plan, as a `plan` task reports it: how to build it, the files to change (path and what), the tests to
 * add or change, the risks and open choices, and the size of the change. The task's head is the default branch head it read.
 */
export type Plan = {
  approach: string;
  files: { path: string; change: string }[];
  tests: { path?: string; change: string }[];
  risks: string[];
  size: PlanSize;
};

export const INVESTIGATION_VERDICTS = ["confirmed", "cannot-reproduce", "already-fixed", "not-a-bug"] as const;
export type InvestigationVerdict = (typeof INVESTIGATION_VERDICTS)[number];
/** A place in the code the investigation names, with what it read or ran that shows it. */
export type InvestigationLocation = { file: string; line: number; evidence: string };
/**
 * The report of a bug's investigation (review scope `investigate`), as src/task/investigate.ts keeps it. `confirmed` has the test
 * that fails at the default branch's head (its path, content, the command that runs it and what it printed), the root cause with
 * at least one location and a one-sentence `fix` direction. `cannot-reproduce` has the steps `tried` and the one `question` for the
 * reporter; `already-fixed` the commit or code that fixes it (`fixedBy`); `not-a-bug` the `reason` with what shows it is intended.
 * `reproduction`: the commands run to reproduce it and the lines they printed.
 */
export type Investigation = {
  verdict: InvestigationVerdict;
  reproduction: { command: string; output: string }[];
  rootCause?: { text: string; locations: InvestigationLocation[] };
  test?: { path: string; content: string; command: string; output: string };
  fix?: string;
  tried?: string[];
  question?: string;
  fixedBy?: string;
  reason?: string;
};

/** A consumer that a change breaks and how many uses of the broken items it has (TaskResult.breaks). */
export type Break = { consumer: string; uses: number };

/** What a task's session reported, as kept (tasks.result). The harness reads the diff from the pod; claims about it count for nothing. */
export type TaskResult = {
  summary: string;
  /** `replied`: the reply text, posted on the item's conversation and on the surface that asked. */
  reply?: string;
  /** Reviews: findings become parts. */
  findings?: Finding[];
  /** Non-blocking work filed as follow-up issues. */
  followUps?: FollowUp[];
  /**
   * Reviews: changed files the review says it did not read (paths, as the report lists them). The automatic merge rule does not
   * take the head until a later review reads every file; on a PR a person approved they are filed as a follow-up at the merge.
   */
  uncovered?: string[];
  /** `needs-decision`: the one question with its options. */
  question?: {
    kind: "decision" | "author-work"; text: string; recommendation: Command[]; options: { label: string; commands: Command[] }[];
    /** A full or issue review's recommendation text whose commands did not read: the posted review's closing line shows it. */
    unread?: string;
  };
  /** Review (goal review, issue review): the recommendation a yes runs. */
  recommendation?: { text: string; commands: Command[] };
  /** Review delta: whether the new commits are accepted. */
  accepted?: boolean;
  /** `pushed`: the parts the push fixed. */
  fixedParts?: number[];
  /** `pushed`: the session's report was lost after its push landed, so the push fixed no part for certain and its parts run again. */
  reportLost?: true;
  /** `implement`: the PR it opened. */
  openedPr?: number;
  /**
   * `implement` (pushed): the issue's planned person parts the run never saw, which the hand-over planned on the PR it opened
   * (`openedPr`). The issue marks them handed to it (Part.handedTo); the parts the run was given are its `fixedParts`.
   */
  handedParts?: number[];
  /** `plan`: the implementation plan. */
  plan?: Plan;
  /** Review scope `investigate`: the bug's investigation, from which the harness builds the recommendation. */
  investigation?: Investigation;
  /** The model the session ran on (`SessionPrompt.model`), for the note line of a reply posted on GitHub. */
  model?: string;
  /** `ci-fix`: the session says the failure is not the PR's. */
  notThePrs?: boolean;
  /**
   * `ci-fix` (an end that pushed nothing): none of the failing `checks` had a failed step's log the run could read, so the
   * session had no evidence either way. `onDefault`: the default branch's newest head whose CI ended fails each of those
   * checks too (checksRedOnDefault), which is evidence that the failure is not the PR's. Without it a notThePrs end counts as
   * the PR's own failure that AutoCraft cannot diagnose (src/data/task notOursEnd, undiagnosedEnd).
   */
  noLog?: { checks: string[]; onDefault?: true };
  /**
   * `update` (nothing-to-do): the default branch at `base` does not merge cleanly into the head (conflicts in `files`), whatever
   * GitHub's mergeability says. That moves the item on to `conflict` (Tries.unclean), so the end is no try without progress.
   * `problems`: the merge is clean (`files` is empty), but the gate refused the merged tree at lint (a semantic conflict: the
   * PR's change and the default branch's do not fit together); each is `path[:line]: detail`, or the detail alone when the
   * problem names no path, each detail cut to LINT_DETAIL_MAX; the first LINT_PROBLEMS_MAX, then one entry that counts the rest.
   */
  unclean?: { base: string; files: string[]; problems?: string[] };
  /**
   * `update`, `conflict` (nothing-to-do), `ci-fix`: this try found that the PR's branch cannot take the default branch's merge from
   * AutoCraft, and recorded it as the head's landing refusal (src/data/landing): the PR goes on through a merge batch. That moves
   * the item on, so the end is no try without progress.
   */
  landing?: { why: "fork-workflows" | "push-denied"; detail: string };
  /**
   * `conflict` whose push target is AutoCraft's own side: the merge of the default branch at `base` that a merge batch takes for the
   * PR's head, also recorded in `resolutions`. Outcome `pushed` (no pushed head of the PR): `commit` is the resolved merge commit
   * (parents head and `base`) on AutoCraft's branch `branch` of `remote` (owner/name) and in AutoCraft's clone. Outcome
   * `nothing-to-do` (kept): `commit` is null, the default branch merged cleanly and the batch merges the head as it is.
   */
  resolution?: { commit: string | null; base: string; remote?: string; branch?: string };
  /**
   * `conflict` onto a merge train car's base, outcome `nothing-to-do`: that base cannot take a resolution, because GitHub no longer
   * has it (`gone`: the car was dissolved and its branch deleted) or the build layer refuses its source (`unbuildable`). The item's
   * merge refusal onto that base ends, and the merge queue asks again onto its current base when it still needs a resolution.
   */
  carBase?: { base: string; why: "gone" | "unbuildable"; detail: string };
  /**
   * `ci-fix` of a merge train car (TaskTrigger.carFix), outcome `pushed` with no pushed head of the PR: the fix commit on the car's
   * `tip`, on AutoCraft's branch `branch` of `remote` (owner/name) and recorded in car_fixes.
   */
  carFix?: { commit: string; tip: string; remote?: string; branch?: string };
  /**
   * `ci-fix` of a merge train car (TaskTrigger.carFix): the session's verdict on the failure, which the train acts on (failure.ts):
   * `fix` (outcome pushed), `flake`, `culprits` (the car's PRs whose own change causes it) or `unclear`. `ran`: the commands it ran in
   * the workspace to check the failure or the fix, and their outcome; null when it ran none.
   */
  carTriage?: CarTriage;
  /**
   * Full review of a repo with consumers (SessionInput.consumers): the consumers that use a public item the change breaks, with
   * their number of uses, as the review counted them with the consumer_uses tool.
   */
  breaks?: Break[];
  /** Review: the owner statements the change goes against, each with the review's one-line reason. Staff only; never posted. */
  conflicts?: StatementConflict[];
  /** Review run as a variant other than the production review (src/task/review/variant.ts): its calls with time and cost. */
  passes?: ReviewPasses;
  /** Outcome `failed` on a decision that could not be read: the question as the model reported it, so the history shows what it asked. */
  unreadQuestion?: unknown;
  /** Outcome `failed` on a person-only blocker (`FailedEnd.cannot`), kept for the reducer's `cannot` question. */
  cannot?: CannotBlock;
  /** A review takeover's `do` (TaskTrigger.takeover): how it read the reviews, and what its proof found (TakeoverResult). */
  takeover?: TakeoverResult;
  /**
   * `update`, `conflict` on the PR's branch: the default branch's head the branch holds after this try, which it held already
   * (`nothing-to-do`, at the start head) or the pushed merge commit holds (`pushed`).
   */
  mergedDefault?: string;
  /**
   * Review kept through someone else's push (src/task/review/steer.ts): the newer head its calls were steered to and took, so the
   * review covers that head in place of its start head and no delta review of the commits between them follows.
   */
  steeredTo?: string;
  /** `fix` (pushed, nothing-to-do): the change to the pull request's title or description its description-only parts ask for. */
  description?: DescriptionChange;
  /**
   * `fix` (nothing-to-do): the targeted parts whose file is not in the pull request's own diff at the task's head
   * (src/task/pr-scope.ts), found from the push check's out-of-scope refusals of files outside that diff. The reducer lists those
   * parts as non-blocking follow-ups (listNotInPr), and the end counts as no try.
   */
  notInPr?: number[];
};

/**
 * What a review takeover found (src/task/takeover.ts). `classification`: the reviews asked for concrete code changes, or object to
 * the scope or design (`why`). For changes: the points they asked for, each proven or not with path:line evidence at `commit`, the
 * head the proof read (the pushed head, or the start head when nothing needed a push), and `error` when the proof could not run.
 * `infra`: the proof was stopped by a layer's failure (a Task Runner with no room, a failed call, a commit GitHub did not give):
 * the reducer asks nothing about it, and next() runs the proof again at the PR's head after the infra backoff (TaskTrigger.takeover.proof).
 */
export type TakeoverResult = {
  reviews: StandingReview[];
  classification: "changes" | "objection";
  why?: string;
  points: TakeoverPoint[];
  commit: string | null;
  error?: string;
  infra?: { layer: InfraLayer; error: string };
};
/** One requested change and its proof: `evidence` are the places at the head that show it made, each checked to exist there. */
export type TakeoverPoint = { text: string; proven: boolean; evidence: { path: string; line: number }[]; why?: string };

export type Task = {
  id: number;
  item: ItemKey;
  kind: TaskKind;
  scope: TaskScope | null;
  pushes: boolean;
  instruction: string | null;
  trigger: TaskTrigger;
  requestedBy: By | null;
  headAtStart: string | null;
  state: TaskState;
  outcome: Outcome | null;
  result: TaskResult | null;
  pushedHead: string | null;
  tries: number;
  infraFailures: number;
  /** Set by the retry rule's backoff: the task is not claimed before this time (the item waits `backoff`). */
  notBefore: string | null;
  sessionId: number | null;
  createdAt: string;
  endedAt: string | null;
  /**
   * A review that runs, or ran, on its starter's restricted Task Runner (src/remote/restricted.ts; tasks.restricted): set at each claim
   * by the route it took. Its result is used for no decision (src/item/facts.ts readCode, src/item/reduce.ts restrictedEnds).
   */
  restricted?: true;
};

// ---- runs and their end (3.4, 3.5) ----------------------------------------------------------------------------------------

/** The layer an infra failure came from, as the layer that raised it classes it: never by message text (design 3.5). */
export const INFRA_LAYERS = ["workspace", "pod", "cluster", "runner", "call", "github", "network", "database", "lint"] as const;
export type InfraLayer = (typeof INFRA_LAYERS)[number];
/**
 * What an infra wait and a health check name: a layer, or `harness`, AutoCraft's own code. That is unhealthy while a run
 * that ended on AutoCraft's own fault (FaultEnd, task_runs.fault) ended after the last release, and the first item step under a
 * new code version releases it (src/runner/core-health.ts).
 */
export type HealthLayer = InfraLayer | "harness";
export const HEALTH_LAYERS: readonly HealthLayer[] = [...INFRA_LAYERS, "harness"];

/**
 * How a run ended: with one of the five outcomes (design 3.4), an infra failure, or AutoCraft's own fault (neither has an
 * outcome or counts as a try). Outcome `failed` is the one encoding of a work failure: it counts as a try and goes to the
 * retry rule. Whose fault a failure was is the run's `fault` (task_runs.fault): `own` for a FaultEnd and a FailedEnd with
 * `own`, none otherwise.
 */
export type OutcomeEnd = { end: "outcome"; outcome: Exclude<Outcome, "failed">; result: TaskResult; pushedHead?: string };
/**
 * A work failure. With `cannot`, the work needs something only a person can do (design 5.2): the reducer asks `cannot` with
 * that rule instead of applying the retry rule, and the run counts as no try. A try ends so when the gate refused a push
 * for a protected path the change needs (rule `protected-file`: the session reports it cannot be done without that file,
 * or the third refusal still names the path), never for a problem the session can fix. With `own`, the failed step was
 * AutoCraft's own and no model's work was judged (the mechanical or dependency check refusing the harness's merge of the
 * default branch, which adds nothing of its own): it counts as a try under the code it failed on, and new code releases it
 * (triesAt).
 */
export type FailedEnd = { end: "outcome"; outcome: "failed"; why: string; result?: TaskResult; cannot?: CannotBlock; own?: true };
/** A person-only blocker found during a task. */
/**
 * `layer`: for `infra-repeats`, the layer the newest end failed on, whose recovery ends the question (next.ts causeHolds).
 * `onHead`: on a `fork-workflows` cannot, set only by a ci-fix whose change could not go onto the fork's own head (it does not
 * apply there, or makes no difference there; src/task/kinds/ci-fix.ts changeOnHead), so no AutoCraft change waits to be pushed.
 * `retried`: for `infra-repeats`, the streak's counts are already past the bound, so an earlier question of it was cleared and its
 * extra try ended the same way (retry.ts); a recovery of `layer` no longer ends this question.
 * `defaultHead`: for `stale-lock` on a merge, the default-branch head the lint ran on (the pod's base), which the question records
 * instead of the default branch's head at the run's end.
 */
export type CannotBlock = { rule: CannotRule; detail: string; layer?: InfraLayer; onHead?: true; retried?: true; defaultHead?: string };
/**
 * `movedTo`: on the github end of a run whose diff read found the PR's live head moved from the task's start head
 * (HeadMovedError, headMovedEnd), that live head. The reducer cancels the task on such an end instead of retrying it at the
 * stale head, and it counts toward no infra bound (triesAt).
 */
export type InfraEnd = { end: "infra"; layer: InfraLayer; error: string; movedTo?: string };
/** How the error of a run whose call its bound Task Runner gave back starts: such a run never counts as an infra failure (retry.ts, data/task). */
export const GIVEN_BACK = "call given back:";
/**
 * How the error of a run starts whose resumed try asked a session for a report it gave before, and that session is gone (its
 * runner refused the resume, or withdrew it): the report was lost, not the work. Such a run counts as neither a work try nor an
 * infra failure, and the task tries again at once from the item as it is (retry.ts, data/task).
 */
export const REPORT_LOST = "the report was lost:";
/**
 * How the error of a run starts that ended because no Task Runner or slot had room for its call or build (no taker, the queue's
 * wait limit, a call nobody took, a full build queue): capacity, not a fault. It backs off and waits as any infra end does, but
 * never counts toward the infra bound (INFRA_SAME_MAX, INFRA_GIVE_UP_MAX).
 */
export const NO_ROOM = "no room:";
/** What every gate stage's name in a run's journal starts with (src/task/journal.ts gateStage). */
export const GATE_STAGE_PREFIX = "gate:";
/** The progress limit a model session was stopped at: no progress for SESSION_LIMIT_DEFAULTS.idleMinutes, or the hard cap. */
export type SessionLimit = "idle" | "cap";
/**
 * Why a turn's call ended before its reply without ending the run: the harness used every turn it may take (`turns`), or the
 * Task Runner's harness login had to be renewed (`login`). The run goes on in the same tree in a new harness session with a
 * note of what the cut one did (src/task/session.ts), and counts as no stop.
 */
export type TurnCut = "turns" | "login";
/** Why a helper ended a turn's call before its reply: a progress limit or a cut (remote_calls.stop). */
export type TurnStopLimit = SessionLimit | TurnCut;
/** Cuts of the harness login one task goes on from; the next one is the call's failure. */
export const LOGIN_CUTS_MAX = 3;
/**
 * The try's model session was stopped at its progress limits (design 3.5): neither a work failure nor an infra one. `note`
 * says what the stopped session did (its last text and the files it changed against the seed), for the try that goes on
 * from its workspace. `wentOn`, once the task's next run started: whether that run went on from this stop's workspace
 * (false: the tree or session was gone, and it started at the kind's seed); only stops that went on count toward
 * STOPS_CONTINUED_MAX. `fromStop`: the run that stopped had itself gone on from an earlier stop's workspace.
 */
export type StoppedEnd = { end: "stopped"; limit: SessionLimit; error: string; note: string; wentOn?: boolean; fromStop?: true };
/**
 * AutoCraft's own fault outside any layer (a HarnessFault): no try and no infra failure; the task waits for new code, which
 * releases it (queuedHold, src/runner/core-health.ts).
 */
export type FaultEnd = { end: "fault"; error: string };
/**
 * The PR's diff at `head` could be read from neither GitHub nor git while the PR was still at `head` (a review, before its seed):
 * no work try and no layer's failure. The task is tried again after INFRA_BACKOFF_MS and the item's wait names the reason; the
 * DIFF_UNREAD_MAX-th such end at one head asks a person `cannot` (rule `diff-unread`). A new head or an answer starts the count
 * again. A head that moved since the task started is no UnreadEnd and does not count toward DIFF_UNREAD_MAX: the read throws
 * HeadMovedError (headMovedEnd).
 */
export type UnreadEnd = { end: "unread"; head: string; error: string };
/**
 * A source the run needs is over the repo's source size limit: `bytes` against `limitBytes`, which setting `setting` gives. Either
 * the source the run was to be seeded with (src/build/source-limit.ts SourceTooLargeError), where `bytes` is its measured size, or
 * the source of a gate's build task (src/task/session.ts gateInfraEnd), where the unpack stopped at the limit and `bytes` is only a
 * lower bound (`atLeast`). `on: "pr"`: `head` is the task's own head, which the source came from. `on: "default"`: `head` is the
 * refused commit on the default branch's side: its head for a seed there (an issue's task), or the default-branch parent a merge's
 * build starts from (build-check.ts podBaseOf); `seen`: the default branch's head when that build was queued, which the mirror may
 * still show. No work try and no layer's failure, and no backoff: the task stays queued and the item waits on `paused`
 * `source-size:<repo>` while that head stands and the limit is below `bytes` (src/item/next.ts queuedHold); a write of the setting
 * re-checks it. `error` says all of it.
 */
export type SourceSizeEnd = { end: "source-size"; head: string; on: "pr" | "default"; bytes: number; limitBytes: number; setting: string; error: string; atLeast?: true; seen?: string };
/**
 * AutoCraft's clone of the repo lacks objects of the commit the run was to be seeded with (`missing`), and a repair of the clone
 * (src/build/clone-repair.ts, a fresh fetch of the commit) did not bring them (CloneIncompleteError). `head` and `on` as for
 * SourceSizeEnd. No work try and no layer's failure, and no backoff: the task stays queued and the item waits on `paused`
 * `clone:<repo>` while that head is still the one the task seeds at (src/item/next.ts queuedHold), so no new workspace fails on
 * the same commit. `lacks` is how many objects are missing; `missing` holds only the first few ids. `error` says all of it.
 */
export type CloneIncompleteEnd = { end: "clone-incomplete"; head: string; on: "pr" | "default"; missing: string[]; lacks: number; error: string };
/**
 * A gate build task ran no step because the toolchain image it ran in lacks packages the repo's CI gate installs (the pod check,
 * src/build/pods.ts PACKAGES_CHECK): `toolchain` is the toolchain's name, `image` the image reference the run saw, `packages` the
 * names it lacks. Build pods cannot install packages, so another try on that image fails the same way. No work try and no layer's
 * failure, and no backoff: the task stays queued and the item waits on `paused` `packages:<repo>` while the toolchain's image
 * reference is still `image` (src/item/next.ts queuedHold); a change of it (`envs set --toolchain-image`, event
 * `toolchain-image-changed`) ends the wait and the task runs once more. `error` says all of it.
 */
export type PackagesMissingEnd = { end: "packages-missing"; toolchain: string; image: string; packages: string[]; more?: number; error: string };
/**
 * The task stopped being `running` while its try ran (src/task/session.ts TaskStoppedError: most often cancelled), or the job that
 * ran a cancelled task's run is gone: no try, no layer's failure and no retry. The task is no longer live, so the reducer ignores
 * the end; it counts toward no infra backoff or bound (triesAt) and is no step failure in the self-evaluation.
 */
export type CancelledEnd = { end: "cancelled"; error: string };
export type RunEnd = OutcomeEnd | FailedEnd | InfraEnd | StoppedEnd | FaultEnd | UnreadEnd | SourceSizeEnd | CloneIncompleteEnd | PackagesMissingEnd | CancelledEnd;

/**
 * The PR's head is no longer the one the task started at (`from`): no retry at `from` reads its diff. When the head-moved event
 * cancelled the task, runTask rethrows its stop (TaskStoppedError), which the job records as a cancelled end (CancelledEnd) that
 * the reducer ignores as the task no longer runs: no try. Otherwise runTask ends the run with headMovedEnd (src/task/session.ts),
 * a github-layer infra end that names the live head (InfraEnd.movedTo): the reducer cancels any PR task on that end instead
 * of retrying it at the stale head, has the PR read again, and the work of the live head follows once the mirror has it.
 */
export class HeadMovedError extends Error {
  readonly from: string;
  readonly head: string;
  constructor(from: string, head: string) {
    super(`the head moved to ${head.slice(0, 7)} since ${from.slice(0, 7)}`);
    this.from = from;
    this.head = head;
  }
}

export type TaskRun = {
  id: number;
  taskId: number;
  try: number;
  runner: { login: string; helper: string | null } | null;
  callId: string | null;
  workspaceId: string | null;
  /** The workspace the run requested, noted before it was ready (absent when none). */
  requestedWorkspaceId?: string | null;
  claimedAt: string;
  endedAt: string | null;
  end: RunEnd | null;
  gate: GateRecord[];
  turns: number;
  /** The costs its turns reported, in USD. */
  cost: number;
  /** Turns that reported no cost (a turn its helper stopped); absent when every turn reported one. */
  costUnreported?: number;
  transcript: string | null;
  /** The default-branch head an update, conflict or ci-fix run pinned for its executions, which they take as the head to merge again: set before the merge, replaced by the branch's tip when the branch no longer holds it; absent until the run's first execution. A merge-train car's conflict merges the car's base, and a ci-fix merges the commit CI names when the branch holds it, in place of the pin. */
  mergedDefault?: string;
  /**
   * What the failing checks' logs a ci-fix run's session was given showed: the checks with no readable log, or null when a log
   * was read; absent when the run recorded none. A resumed run that goes on in the workspace holding those logs takes it; one
   * whose session starts again with logs read afresh records what those show instead.
   */
  noLogChecks?: string[] | null;
};

/** The retry rule's answer for a failed run, an infra failure, or a nothing-to-do whose trigger still holds (design 3.5). */
export type RetryDecision =
  | { type: "retry-now"; try: number; note: string }
  /** A progress stop of a task with no stop that went on: the task goes on in the stopped run's session and workspace, as the same try. */
  | { type: "continue" }
  | { type: "backoff"; until: string; infraFailures: number }
  | { type: "infra"; layer: InfraLayer; infraFailures: number }
  | { type: "fault" }
  | { type: "failed-twice"; tries: number; why: string }
  /** A diff read that failed DIFF_UNREAD_MAX times at one head: the task ends and the item asks `cannot`. */
  | { type: "cannot"; block: CannotBlock }
  /**
   * A source over its size limit (SourceSizeEnd), a commit AutoCraft's clone lacks objects of (CloneIncompleteEnd), or a toolchain
   * image that lacks packages the CI gate installs (PackagesMissingEnd): the task is queued again with no backoff, and the item's
   * wait holds it.
   */
  | { type: "hold" };

/**
 * Infra retries: infra failures 1, 2 and 3 at one head retry after 1, 5 and 15 minutes (wait backoff); the fourth is wait
 * infra, naming the layer. Effects retry on the same series (design 3.6).
 */
export const INFRA_BACKOFF_MS: readonly number[] = [60_000, 5 * 60_000, 15 * 60_000];
/** The infra failure at one head that finds no retry left and gives wait infra. */
export const INFRA_FAILURES_MAX = INFRA_BACKOFF_MS.length + 1;
/**
 * Where a task's infra retries end: the INFRA_SAME_MAX-th infra end of one task in a row with the same error (infraErrorKey),
 * or the INFRA_GIVE_UP_MAX-th infra end of any kind since the newest outcome, stop that went on, or stop counted as a
 * failed work try, ends the task and asks a person `cannot` (rule `infra-repeats`). A dropped or pending first stop does not
 * reset the count, nor does a new head or command (a new `triesSince`) while the task stays queued or running. The ends of a
 * task that ended so do not count for the next task of its key, which goes on only with its same-error streak. Past the backoff series a task on a layer with a health check runs again
 * only once that check passes after its last failure; a layer with none (runner, call, lint, network) runs it again after the backoff alone (next.ts
 * queuedHold). So the same error again and again is most often the commit's or AutoCraft's, which another retry does not
 * change. An end that found no room (NO_ROOM) says nothing about the task and counts toward neither.
 */
export const INFRA_SAME_MAX = 6;
export const INFRA_GIVE_UP_MAX = 12;
/** An infra error with its ids, counts and commits taken out, so two ends of one cause compare equal. */
export const infraErrorKey = (error: string): string => error.replace(/\b[0-9a-f]{7,40}\b/g, "<sha>").replace(/\d+/g, "#").slice(0, 300);
/** The diff read at one head that fails for this many runs of a kind in a row asks a person (UnreadEnd). */
export const DIFF_UNREAD_MAX = 3;
/** Two failed work tries of one kind at one head ask failed-twice. */
export const WORK_TRIES_MAX = 2;
/** Progress stops of one task that go on from the workspace; the task's next stop counts as a failed work try. */
export const STOPS_CONTINUED_MAX = 1;
/**
 * The progress limits of a model session's turn, in minutes (settings `session_idle_minutes`, `session_cap_minutes`): the
 * helper stops a turn that shows no progress (no tool call started or finished, no model output; a tool call still open
 * counts as progress) for `idleMinutes`, and any turn at `capMinutes`. Helpers before 1.6.0 keep `fixedMinutes`.
 */
export const SESSION_LIMIT_DEFAULTS = { idleMinutes: 15, capMinutes: 180, fixedMinutes: 60 } as const;

// ---- the gate (3.2) -------------------------------------------------------------------------------------------------------

export const GATE_STEPS = ["lease", "mechanical", "dependencies", "lint", "push-check", "push"] as const;
export type GateStep = (typeof GATE_STEPS)[number];

export type GateProblemCode =
  | "head-moved" | "protected-path" | "symlink" | "binary" | "mode-change" | "allow-attribute" | "test-deleted" | "test-ignored"
  | "giveaway-wording" | "dependency-kind" | "dependency-licence" | "fmt" | "clippy" | "lint-script" | "package-source" | "build-test" | "too-large" | "out-of-scope" | "blocking" | "push-refused" | "push-denied" | "push-workflows"
  | "task-ended" | "item-parked" | "item-closed" | "question-open" | "no-goal" | "head-not-accepted" | "base-unbuildable";
export type GateProblem = { step: GateStep; code: GateProblemCode; path?: string; line?: number; detail: string };

/**
 * A dependency licence lookup that could not run. `tooLarge`: the change is over the build layer's patch limit, a problem of the
 * change the session can make smaller (`too-large`), not a failure of the lookup itself.
 */
export type LicenceFailure = { failed: string; tooLarge?: true };

/** One gate pass. A refusal names every problem found up to the step that refused. */
export type GateResult =
  /** `pr`: the pull request the push opened (an `implement` task's own branch); `handed`: the issue's parts handed to it (handOver). */
  | { pass: true; head: string; pr?: number; handed?: number[]; steps: { step: GateStep; ok: true }[] }
  /** `cannot`: a step found what only a person can change (the repository's own package sources); the try ends asking. */
  | { pass: false; step: GateStep; problems: GateProblem[]; infra?: GateInfra; cannot?: CannotBlock };

/**
 * A layer's failure that ended a gate pass. `source`: a build task's source commit was refused for good (SourceRefusedError);
 * `source.size`: its tree was over the unpack limit, more than `bytes`, against `limitBytes`, which `setting` gives.
 * `source.main`: the default branch's head when that task was queued. `packages`: a build task ran no step because its toolchain
 * image lacks packages the CI gate installs (PackagesMissingError): the toolchain, the image reference and the names.
 */
export type GateInfra = {
  layer: InfraLayer; error: string; source?: { commit: string; detail: string; missing: boolean; size?: { bytes: number; limitBytes: number; setting: string }; main?: string };
  packages?: { toolchain: string; image: string; packages: string[] };
};

/**
 * GitHub refusing a gate's push for good (`push-denied`; `push-workflows`: a workflow change on a fork, which GitHub lets no app
 * push): what it said, and whether it was the workflow refusal. Null for a pass or any other refusal.
 */
export function deniedPush(g: GateResult): { detail: string; workflows: boolean } | null {
  if (g.pass || g.step !== "push") return null;
  const denied = g.problems.filter((p) => p.code === "push-denied" || p.code === "push-workflows");
  return denied.length ? { detail: denied.map((p) => p.detail).join("; "), workflows: denied.some((p) => p.code === "push-workflows") } : null;
}

/**
 * What an implement push names on its result: the PR it opened, the parts its session was given (made by the push, so the issue
 * marks them fixed; empty when it was given none, absent when they are not known), and the issue's parts the hand-over planned on
 * the PR instead.
 */
export function implementedParts(pr: number | undefined, given: readonly number[] | undefined, handed: readonly number[] | undefined): Pick<TaskResult, "openedPr" | "fixedParts" | "handedParts"> {
  return { ...(pr !== undefined && { openedPr: pr }), ...(given ? { fixedParts: [...given] } : {}), ...(handed?.length ? { handedParts: [...handed] } : {}) };
}

/** A gate pass as kept on its run (task_runs.gate). */
/** `commit`: the commit the pass judged (`GateInput.commit`), so a later try can find the change whose push or PR failed. */
/** `given`: the parts the session was given (`GateInput.given`), which a later try that pushes the same commit made. */
export type GateRecord = { at: string; turn: number; result: GateResult; commit?: string; given?: number[] };

/** A refusal at steps 2–5 goes back to the session at most twice per try; the third ends the try as failed. */
export const GATE_REFUSALS_MAX = 2;

/** What the gate needs from a task to judge its diff. */
export type GateInput = {
  task: Task;
  repo: string;
  /** The head the task started from (the lease), or the default-branch commit an issue's session was seeded at, and the commit the session made on it. */
  base: string;
  commit: string;
  /**
   * A merge's parents besides `base`: the default-branch commit of an update or conflict merge, or of the merge a ci-fix
   * session is seeded at (KindModule.seed). The gate's comparisons
   * of the base with the commit flag only what differs from every parent, so what a parent already has passes.
   */
  parents?: string[];
  /** The changed files with their diff, read from the pod by the harness. */
  /**
   * `mode`: set only when the change gives the file a mode other than it had (git's `new mode`, or `new file mode` of an
   * added file); absent otherwise. The gate refuses every reported mode except a new plain file's 100644.
   */
  diff: { path: string; status: "added" | "modified" | "deleted" | "renamed"; from?: string; mode?: string; binary?: boolean; symlink?: boolean; patch: string }[];
  scopeSentence: string;
  /** The quiet security PR form: no giveaway wording. */
  quiet?: boolean;
  /**
   * `implement`: the numbers of the planned parts the session's prompt gave it. Its push makes them; the issue's planned person
   * parts not among them are handed to the PR it opens (handOver). Absent: not known (a run begun before they were recorded).
   */
  given?: number[];
};

// ---- the item session (3.1) -----------------------------------------------------------------------------------------------

export type SessionForm = DoForm;
export type SessionState = "live" | "ended";
export type ItemSession = {
  id: number;
  item: ItemKey;
  form: SessionForm;
  workspaceId: string | null;
  head: string | null;
  lastCallId: string | null;
  state: SessionState;
  turns: number;
  cost: number;
  startedAt: string;
  endedAt: string | null;
};

/** What the harness places in the session for one task (design 3.1 inputs). */
/** An owner statement a review says the change goes against: the statement as the prompt showed it, and the review's reason. */
export type StatementConflict = { statement: string; reason: string };

/**
 * One entry of an item's discussion as a session sees it: a comment (no `kind`), a formal review with its state, a review thread
 * with where it sits and its latest replies, or a note of what was left out. `maintainer`: written by a maintainer of the repo
 * other than the item's author.
 */
export type DiscussionEntry = {
  author: string; at: string; body: string;
  kind?: "comment" | "review" | "thread" | "note";
  state?: string;
  path?: string;
  line?: number | null;
  outdated?: boolean;
  replies?: { author: string; body: string }[];
  maintainer?: boolean;
};

/** Who started the item and who approved its merge, as a task's prompt states them. */
export type ItemStanding = Pick<ItemRow, "goal" | "started" | "approved">;

export type SessionInput = {
  task: Task;
  /** Title, body and the discussion of the item. */
  item: { title: string; body: string; comments: DiscussionEntry[] };
  /** The item's start and merge approval; absent when the item has no row. */
  standing?: ItemStanding | null;
  diff: string | null;
  /** The failing jobs' logs, as file paths inside the pod. */
  ciLogs: { check: string; path: string }[];
  instruction: string;
  parts: Part[];
  ownerStatements: string[];
  /** For a resumed session: what the earlier tasks did. */
  earlier: string | null;
  /** An open question the task should know of. */
  question?: Question | null;
  /** The kind's own context (`KindModule.context`); null when the kind has none. */
  context: KindContext | null;
  /** Whether the session's calls get the repo's reference documentation tools. */
  reference?: boolean;
  /**
   * A review's, plan's, implementation's or fix's: the tracked repos whose default branch depends on the item's repo (its
   * consumers) that the task may see (src/deps/consumers.ts); its calls get the consumer_uses tool. Absent when there are none.
   */
  consumers?: string[];
  /** The workspace's clones of the tracked repos the item's repo depends on; absent when it depends on none or the try resumed. */
  upstreams?: UpstreamClones;
};

/** A public text of a report that the posted-text lint refused: where it is in the report, the text, and why. */
export type TextProblem = { field: string; message: string; text: string };

/**
 * What a kind reads for its prompt beyond the item: text for the prompt, files placed under `/work/inputs`, and a diff that
 * takes the place of the PR's own diff when present (a post-merge review's: what the merge landed, or only what it landed beyond
 * the head a pre-merge review covered).
 */
export type KindContext = {
  text: string | null; files: { path: string; text: string }[]; diff?: string | null;
  /**
   * A post-merge review's: the diff is the whole merged change, though a pre-merge review covered a head (TaskTrigger.reviewed),
   * because that head's diff could not be read.
   */
  whole?: true;
  /** A review's: the tracked repos the item's repo depends on, listed when the repo has guidance (placement findings name one). */
  upstreams?: string[];
  /** An implementation's: the maintainer who approved the plan it follows (src/task/kinds/plan.ts planApprover); null: AutoCraft's own plan. */
  planApprovedBy?: string | null;
  /**
   * A plan's, an implementation's and a full or final review's of the implementation PR: the newest confirmed investigation of the
   * bug (src/task/investigate.ts investigationLines), its root cause and the test that failed before the fix.
   */
  investigation?: string;
};

/** A task kind: a prompt, a seed and a scope sentence (design 3.3), plus how its report becomes an outcome. */
export type KindModule = {
  kind: TaskKind;
  /**
   * The tree the workspace starts from. `parents`: a merge commit seed's parents besides the task's head, which the gate's
   * input carries (GateInput.parents). `upstreams`: the workspace also gets read-only clones of the tracked repos the item's
   * repo depends on (src/task/upstreams.ts).
   */
  seed(task: Task): { at: "head" | "merge-commit" | "default-head"; ref: string | null; parents?: string[]; upstreams?: true };
  /** The instruction the session gets. */
  prompt(input: SessionInput): string;
  scopeSentence(task: Task): string | null;
  /** The run's end from the session's report and the harness's own reading of the pod; `input`: the try's inputs, when a session ran. */
  end(task: Task, report: SessionReport, input?: SessionInput): RunEnd;
  /** Reads what the prompt needs before the seed (runTask calls it first, with the session's inputs): a `task` replaces the one run, an `end` is the run's end. */
  beforeRun?(db: Db, task: Task, inputs: InputDeps): Promise<{ task: Task } | { end: RunEnd }>;
  /** The kind's context for its prompt (sessionInput calls it). */
  context?(db: Db, task: Task): Promise<KindContext>;
  /**
   * The lint of the texts a report would post: problems go back to the session as one fix turn (`stage` first), and what the fix
   * turn left (`stage` fix) is removed with `strip`.
   */
  lint?(db: Db, task: Task, report: SessionReport, o: { stage: "first" | "fix"; statements: string[]; login: string | null }): Promise<TextProblem[]>;
  /** The report without the texts of `problems`. */
  strip?(report: SessionReport, problems: TextProblem[]): SessionReport;
  /** The kind's own run when it is more than a seed and a prompt (`update`, `conflict`); the task step dispatches `run ?? runTask`. */
  run?(db: Db, task: Task, run: TaskRun, deps: { session: SessionDeps; gate: GateDeps }): Promise<RunEnd>;
  /**
   * Turns a try makes in its workspace before its turn loop (a review variant's specialist passes). A plan gives the loop's
   * first prompt, the kind whose end reads its report, the prompt its turns run with (`as`) and what to tell of each of them
   * (`onTurn`), and what it adds to the loop's end (`finish`); an end is the run's end; null runs the kind's own prompt. A try a
   * restart cut off, or a run going on from a stop, calls it again only when the run kept a record (PassContext.saved).
   */
  passes?(db: Db, c: PassContext): Promise<PassPlan | null>;
  /**
   * What a fresh try after an infrastructure end goes on from, of the plan state an earlier run saved (PassContext.save). Null:
   * nothing in it is worth keeping, so the passes are planned anew. A kind without it keeps nothing.
   */
  carryPasses?(saved: unknown): unknown;
};

/**
 * What a kind's passes get: the try's task and inputs, more input files placed under /work/inputs (`place`), and one turn in its
 * workspace, a fresh harness session unless `resume` names an earlier pass call. The turn is counted on the run and the session
 * but is not the run's call; a turn with a `key` has its call noted on the run's passes record under that key as soon as it is
 * queued. A try a restart cut off takes a keyed turn's earlier call instead of asking again: its reply when the call is open,
 * the report asked again of its harness session when the reply was read; only a key with no call, or one whose call ended, asks
 * afresh. `ms`: the turn's time. A `sibling` turn is a read-only call beside other siblings in the workspace, routed to any
 * runner that takes the task (src/task/session.ts). `saved`: the plan state `save` kept on the run, which a try a restart cut
 * off or a run going on from a progress stop gets back, and of which a fresh try after an infrastructure end gets what
 * KindModule.carryPasses keeps (null for any other fresh try): the kind rebuilds its plan from it.
 */
export type PassContext = {
  task: Task; input: SessionInput;
  place(files: { path: string; text: string }[]): Promise<void>;
  turn(prompt: string, as: TurnAs, resume?: string | null, o?: { sibling?: boolean; key?: string }): Promise<TurnReply & { ms: number }>;
  saved: unknown;
  save(state: unknown): Promise<void>;
  /**
   * Whether a pass changed the tree. Before the plan's loop the session puts the tree back at the seed commit and places the
   * inputs again (the try's and those `place` added), once per try whose passes ran; the record keeps what it found.
   */
  treeChanged(): boolean;
  /**
   * What the keyed pass `key` is stuck on, in words, for a pass cut at the passes' time bound: how long its call has waited in
   * the queue for its Task Runner, or its last workspace tool call and how long that has been open, or how long it has made
   * no tool call. Null when the key has no call.
   */
  stalled(key: string): Promise<string | null>;
  /**
   * Withdraws the open calls of the keyed passes `keys` with `reason`, so their turns end (the call fails) and their
   * workspace calls are refused or killed.
   */
  withdraw(keys: readonly string[], reason: string): Promise<void>;
};
/** `as` absent: the plan's turns run with the task's own prompt, model and effort. */
export type PassPlan = { prompt: string; kind: KindModule; as?: TurnAs; onTurn?(reply: TurnReply, ms: number): void | Promise<void>; finish?(end: RunEnd): RunEnd } | { end: RunEnd };
/**
 * A run's passes as task_runs.pass_record keeps them: the kind's plan state (PassContext.save); each keyed pass's latest call
 * with the Task Runner login and model a sibling was routed to; and whether the tree was put back at the seed after the passes
 * (`restored`), and found changed.
 */
/** `restricted`: the run ran on its starter's restricted Task Runner (src/remote/restricted.ts), so a trusted try does not go on from its plan. */
export type PassRecord = { plan: unknown; calls: Record<string, { call: string; login?: string; model?: string }>; restored?: true; treeChanged?: true; restricted?: true };

/**
 * How a review run kept through someone else's push was steered to the new head (task_runs.steer_record, src/task/review/steer.ts):
 * the reviewed head `from`, the new head `to`, when (`at`, epoch ms), each live call that took the message with its seq, and the
 * live calls that could not take it (`missed`). `done`: every live call was tried. `unchanged`: the new commits leave the pull
 * request's own diff as it was, so the review covers `to` with no message. The run's executor marks what its own calls did (the
 * record is the one place that survives a park or restart): `informed`, a call took the record's note in its prompt; `untaken`, a
 * call ran past the record with no note and was not steered.
 */
export type ReviewSteer = { from: string; to: string; at: number; calls: { id: number; seq: number }[]; missed: number[]; done?: true; unchanged?: true; untaken?: true; informed?: true };

/** The report a session returns (design 3.1). */
/** A car triage session's verdict (TaskResult.carTriage). */
export type CarTriage = { verdict: "fix" | "flake" | "culprits" | "unclear"; culprits: number[]; why: string; ran: string | null };

export type SessionReport = { outcome: Outcome; summary: string; reply?: string; findings?: Finding[]; followUps?: FollowUp[]; question?: TaskResult["question"]; recommendation?: TaskResult["recommendation"]; accepted?: boolean; notThePrs?: boolean; cannot?: CannotBlock; car?: unknown; description?: unknown };
