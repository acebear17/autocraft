// Rows of the self-evaluation (eval): what the detectors read and the stored causes.

export type EvalCauseState = "new" | "investigated" | "filing" | "filed" | "declined";
export type EvalVerdict = "defect" | "not-defect" | "detector-wrong" | "failed";

/**
 * One piece of evidence: a stable id (`job:9`, `call:45`, `run:12` (a task run), `build:30`, `audit:777`, `check:runner`, `item:app#3`,
 * `car:1021`, `agent-run:88`, `question:7`, `task:41`), its time and one line; `ref` the item it is about, `repo` the repo of one about no
 * item; `issue`: an `item:` record's item is an issue, not a pull request. `detail`: the raw error text the line is about, which the
 * monitor shows to staff only (the hourly eval reads the two joined, see withDetail). A line that sets it keeps the error out of
 * `note`; some lines still put error text in `note` (rate-drop, which is staff-only, and a stalled car's CI-start error).
 */
export type EvalEvidence = { id: string; at: string; note: string; detail?: string; ref?: { repo: string; number: number }; repo?: string; issue?: boolean };

export type EvalCause = {
  key: string;
  detector: string;
  summary: string;
  state: EvalCauseState;
  firstSeen: string;
  lastSeen: string;
  evidence: EvalEvidence[];
  seen: number;
  investigatedAt: string | null;
  investigatedSeen: number;
  verdict: EvalVerdict | null;
  /** Investigations in a row without a valid reply. */
  failures: number;
  finding: unknown;
  model: string | null;
  runId: string | null;
  issueNumber: number | null;
  filedAt: string | null;
  reportedSeen: number;
  commentedAt: string | null;
  attempts: number;
  note: string | null;
};

/** What the detectors read, from one load. Times are ISO strings except where the column holds epoch ms. */
export type EvalFacts = {
  queuedCalls: { id: number; jobId: number | null; step: string; promptId: string; repo: string | null; queuedSince: number; noTakerSince: number | null; refs: { repo: string; number: number }[] }[];
  runners: { readiness: string; reportedAt: number; slots: number | null; busy: number | null }[];
  liveJobs: { id: number; step: string; repo: string | null; state: "queued" | "running"; requestedAt: string; startedAt: string | null }[];
  endedJobs: { id: number; step: string; repo: string | null; state: string; error: string | null; summary: string | null; items: number; acted: number; endedAt: string }[];
  audit: { rowid: number; at: string; action: string; target: string | null; error: string | null }[];
  merged: { repo: string; number: number; mergedAt: string; calls: number; costUsd: number; byPrompt: Record<string, number> }[];
  /**
   * Build tasks that ended done or failed since `buildsSinceMs`, and those claimed or running now; `plan` (the names of the steps
   * the task planned, sorted) for each of them, `steps` (each plan step's reported time) only for those that ended since `sinceMs`.
   */
  builds: { id: number; step: string; repo: string; number: number | null; state: string; queuedAt: string; claimedAt: string | null; endedAt: string | null; plan: string[]; steps: { step: string; durationMs: number }[] | null }[];
  /**
   * Item core task runs claimed since `sinceMs`, with their task's kind and item; `taskState` is the task's state now (queued,
   * running, done or cancelled), not when the run ended; `firstCallId` is the run's first model call.
   */
  taskRuns: {
    id: number; taskId: number; kind: string; repo: string; number: number; try: number; claimedAt: string; endedAt: string | null; endKind: string | null; outcome: string | null;
    layer: string | null; error: string | null; workspaceId: number | null; firstCallId: number | null; taskState: string;
    /** The run ended at a head the PR had left (InfraEnd.movedTo): the work of the new head supersedes it, so it is no failure. */
    moved: boolean;
  }[];
  /** The first model calls of those runs (remote_calls; times in epoch ms). */
  firstCalls: { id: number; state: string; since: number; leasedAt: number | null; startedAt: number | null }[];
  /** Pod phase times of those builds (kind build) and of the runs' workspaces (kind workspace). */
  podPhases: { kind: "build" | "workspace"; refId: number; pod: string; podCreatedAt: string; stage: number | null; phase: string; startedAt: string; endedAt: string | null }[];
};

/**
 * What the monitor's detectors read beside EvalFacts (src/eval/detect-monitor.ts): open items and their waits, the merge trains,
 * questions, model call runs, live tasks and jobs, with the history their bounds come from. Times are ISO strings except where
 * the column holds epoch ms (the leased calls).
 */
export type MonitorFacts = {
  /** Items in an open state (working, waiting, asking, parked). `mergeQueuedAt`: in the merge queue since then. */
  items: {
    repo: string; number: number; kind: string; state: string; waitKind: string | null; waitRef: string | null; waitSince: string | null; waitUntil: string | null;
    updatedAt: string; mergeQueuedAt: string | null; approvedAt: string | null;
  }[];
  /** The stored checks of the PRs that wait on CI at a head: their overall state, how many checks run, the mergeable state and when they were read. */
  prChecks: { repo: string; number: number; head: string; overall: string; running: number; mergeable: string | null; fetchedAt: string }[];
  /** Train cars that are checking or open (`side`: built beside the train), with their PRs in order. */
  cars: {
    id: number; repo: string; state: string; summary: string | null; createdAt: string; updatedAt: string; belowId: number | null; side: boolean; prAt: string | null;
    firstFailedAt: string | null; failedJob: string | null; ciRerunAt: string | null; buildState: string | null; fixAt: string | null; fixTask: number | null; prs: number[];
  }[];
  /** Workflow runs of cars created in the last 7 days, and every run of the active cars. */
  carRuns: { batchId: number; repo: string; createdAt: string; startedAt: string | null; completedAt: string | null; conclusion: string | null; cancelled: boolean }[];
  /** The checks of the active cars. */
  carChecks: { batchId: number; name: string; status: string; conclusion: string | null; startedAt: string | null; completedAt: string | null }[];
  /** Cars that landed (merged) in the last 7 days: when the first car in their `parent_id` chain was built and when they last changed (their landing). */
  landed: { id: number; repo: string; createdAt: string; at: string }[];
  /** PRs ejected from a car in the last 24 hours. */
  ejections: { id: number; repo: string; number: number; batchId: number | null; at: string; reason: string | null }[];
  /** Questions asked in the last 24 hours, with their task's kind and the error of its last run. */
  questions: { id: number; repo: string; number: number; kind: string; taskId: number | null; taskKind: string | null; taskError: string | null; text: string; askedAt: string; state: string; withdrawnAt: string | null }[];
  /** Model call runs (agent runs) started in the last 24 hours or still running. `harness`: the Task Runner's harness, else the provider. */
  calls: { id: number; step: string; harness: string; promptId: string; state: string; startedAt: string; endedAt: string | null; error: string | null }[];
  /** Model calls leased to a Task Runner now (epoch ms); `leaseTimeoutMs`: the lease's own limit, when it was given one. */
  leasedCalls: { id: number; step: string; promptId: string; repo: string | null; leasedAt: number; startedAt: number | null; timeoutMs: number; leaseTimeoutMs: number | null; refs: { repo: string; number: number }[] }[];
  /** Item tasks queued or running, with their live run (null: none claimed). */
  liveTasks: { id: number; repo: string; number: number; kind: string; state: string; createdAt: string; infraFailures: number; headAtStart: string | null; runId: number | null; runClaimedAt: string | null }[];
  /** Pipeline jobs that ended done in the last 24 hours, with their start: the history of each step's run time. */
  jobRuns: { step: string; startedAt: string; endedAt: string }[];
};

/** Who a known login is to AutoCraft, strongest first: the access list's role, a Task Runner's owner, a user with settings, a repository owner, an item author. */
export type EvalLoginRole = "operator" | "maintainer" | "runner" | "user" | "owner" | "author";

/** Names AutoCraft knows that public text must not carry: logins with their role, Task Runner machines' host names and the labels people gave them. */
export type EvalNames = { logins: { login: string; role: EvalLoginRole }[]; hosts: string[]; labels: string[] };

/** The eval repo's open labelled issues as the mirror holds them (loadEvalIssues). */
export type EvalIssueRows = {
  issues: { number: number; title: string; author: string | null; createdAt: string | null }[];
  /** The author of each mirrored comment and review on them. */
  comments: { number: number; author: string | null }[];
  /** PRs of the repo merged since the oldest issue was opened; title and body only where text_refs is null. */
  merged: { number: number; mergedAt: string; author: string | null; closing_issues: string | null; text_refs: string | null; title: string | null; body: string | null }[];
};
