// The pipeline steps the runner can run. Each step is a declaration: who may
// request it, a params schema, an optional mutex and the function that runs
// it. Adding a step means adding one entry to STEPS (and the module its `run`
// imports); the dashboard, the API, the autopilot and the runner pick it up from here.
//
// Params are only enums, tracked repo names, bounded integers, run ids, commit
// ids and GitHub logins (a commit id or login that fails its pattern is left
// out; a login only routes a job): nothing a person types can reach a model's
// prompt or a shell.
import { currentScope } from "./job-scope.ts";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { envVar } from "../env.ts";
import { OFF, stageOfStep } from "../stages/registry.ts";
import { byOfJob } from "../github/guard.ts";
import { stepDeadlineMin } from "./deadlines.ts";
import type { Db } from "../db/index.ts";
import type { ClaimRules } from "../data/jobs/index.ts";

/** `cliOnly`: set from the command line only; the dashboard's run-step form does not offer it and refuses it. */
type Base = { name: string; label: string; help?: string; required?: boolean; cliOnly?: boolean };
export type ParamDef =
  | (Base & { kind: "enum"; options: string[]; default?: string })
  | (Base & { kind: "repo" })                                        // a tracked repo
  | (Base & { kind: "int"; min: number; max: number; default?: number })
  | (Base & { kind: "run-id"; default?: string })                    // RUN_ID below
  | (Base & { kind: "sha" })                                          // a commit id, HEAD_SHA below
  | (Base & { kind: "login" });                                       // a GitHub login, LOGIN below

export type Params = Record<string, string | number>;

export const RUN_ID = /^[a-z0-9][a-z0-9-]{0,47}$/;
const HEAD_SHA = /^[0-9a-f]{7,64}$/;
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
/** Whether `v` is a commit id a `sha` param takes. */
export const isHeadSha = (v: unknown): v is string => typeof v === "string" && HEAD_SHA.test(v);

/**
 * The `lane` of a job that works one item (`number`): `approved` for a task of the item core, which a person started or approved
 * or the automatic merge rule took, `item` for one nobody started. One live job per (step, item), so no item waits behind another
 * (src/runner/concurrency.ts).
 */
export const APPROVED_LANE = "approved";
export const ITEM_LANE = "item";
const LANE_PARAM_NAME = "lane";

/** True for a job (its params, as an object or the stored JSON) of the approved lane. */
export function approvedLane(params: Params | string | null | undefined): boolean {
  if (typeof params === "string") {
    try { return (JSON.parse(params) as Params).lane === APPROVED_LANE; } catch { return false; }
  }
  return params?.lane === APPROVED_LANE;
}

/** The `lane` param of a job (its params, as an object or the stored JSON), null without one. */
export function laneOf(params: Params | string | null | undefined): string | null {
  let lane: unknown;
  if (typeof params === "string") {
    try { lane = (JSON.parse(params) as Params).lane; } catch { return null; }
  } else lane = params?.lane;
  return typeof lane === "string" && lane !== "" ? lane : null;
}

/** True for a job of either per-item lane (approved or item): it works the one PR its `number` names. */
export const perItemLane = (params: Params | string | null | undefined): boolean => {
  const lane = laneOf(params);
  return lane === APPROVED_LANE || lane === ITEM_LANE;
};

/** The `number` param of a job (a security finding), or null. */
export function numberOfParams(params: string): number | null {
  try { const n = (JSON.parse(params) as { number?: unknown }).number; return typeof n === "number" ? n : null; } catch { return null; }
}

/** The `task` param of a core task job (src/runner/core-schedule.ts), or null. */
export function taskOfParams(params: string): number | null {
  try { const n = (JSON.parse(params) as { task?: unknown }).task; return typeof n === "number" ? n : null; } catch { return null; }
}

/**
 * What the claim of queued job `job` checks beside its row (claimJob): its step, repo, item, task and lane, the step's repo cap
 * (`cap`, the setting step_parallel: Infinity for none), the steps of its exclusive group, and its log file `logPath`.
 */
export function claimRulesOf(job: { step: string; repo: string | null; params: string }, step: StepDef, steps: ReadonlyMap<string, StepDef>, cap: number, logPath: string): ClaimRules {
  const mutexSteps = step.exclusive ? [...steps.values()].filter((x) => x.exclusive === step.exclusive).map((x) => x.name) : [];
  return { step: step.name, repo: job.repo, number: numberOfParams(job.params), task: taskOfParams(job.params), lane: laneOf(job.params), cap: cap === Infinity ? null : cap, mutexSteps, logPath };
}

export type StepContext = {
  db: Db;
  /**
   * `resumes`: times the job resumed after a runner stop or restart (src/runner/resuming.ts); 0 on its first run.
   * `requestedAt`: when the job was queued, where the runner knows it.
   */
  job: { id: number; requestedBy: string; startedAt: string; resumes: number; requestedAt?: string };
  params: Params;
  /** One line shown on the dashboard while the job runs. */
  progress(text: string): Promise<void>;
  /** A line in the job's log. Logs are shown to everyone signed in: no secrets. */
  log(line: string): void;
  /** Model calls recorded in token_usage under this run id (from the job's start) count as the job's usage. */
  usageRun(runId: string): void;
  /** Items this job has handled so far (units attempted, such as items sent to a model), counted against the stage's daily limit. Pass the running total as work goes: it is saved at once, so a failed or stopped job keeps its count. */
  handled(n: number): void;
  /** Progress that is not an item: a batch started, opened or advanced. A job with no items and no acted is recorded as having done nothing, and the autopilot does not queue it again until its input changes. */
  acted(n: number): void;
  /** Set when a cancel was requested; long loops should stop between units of work. */
  cancelled(): Promise<boolean>;
  /** True when no new item should start: a cancel was requested, the deadline passed, or a pipeline job runs while the pipeline is not on. The current item finishes. */
  stopping(): Promise<boolean>;
  /**
   * True once the job has used its slice of the time before its deadline (SLICE_SHARE, src/runner/deadlines.ts). A step that works
   * through a backlog stops at its next unit boundary and returns what is left as a success; the leftover items make the next job due.
   * Always false for a run without a runner deadline (a command-line run).
   */
  timeUp(): Promise<boolean>;
  /** When the job's time slice ends (ms since the epoch: the moment `timeUp` turns true), or null without a runner deadline. */
  sliceEndsAt(): number | null;
};

export type StepDef = {
  name: string;
  /** Model-call queue class: 2 security, 1 path to merge, 0 (default) triage and after merge. A higher class takes a freed account slot first. */
  priority?: 0 | 1 | 2;
  title: string;
  /** One or two plain sentences for the Pipeline page. */
  description: string;
  /** Stage number in docs/pipeline.md. */
  stage: number;
  /** Who may start or cancel it. Anything that writes to GitHub or spends model quota is operator-only. */
  requires: "operator";
  /**
   * A named mutex: running jobs of steps that share the name run one at a time. Only for work on shared run tables or
   * global state. Other steps have at most one queued or running job per repo (security-fix: per finding), and the
   * `step_parallel` setting limits how many repos one step works at once.
   */
  exclusive?: string;
  params: ParamDef[];
  /** Models the step calls, known before any call is made: a list, or derived from the params. Empty or absent for steps that call none. */
  models?: string[] | ((params: Params) => string[]);
  /** null when the step can run; otherwise why not, shown on the page. */
  available?: () => string | null;
  /** Checks a request beyond the schema (null = fine), at request time and again before the run. */
  check?: (db: Db, params: Params) => Promise<Promise<string | null> | string | null>;
  /**
   * Runs in a process of its own also while `runner_pool_steps` pools it (src/runner/pool.ts): for a step that holds process-wide
   * state no job scope covers, or whose memory or synchronous work would hold up the other jobs of a worker.
   */
  isolate?: boolean;
  /** Runs the step (in a worker process of the runner's pool, or a process of its own) and returns a one-line summary. */
  run: (ctx: StepContext) => Promise<string>;
};

export function modelsOf(step: StepDef | undefined, params: Params): string[] {
  const m = step?.models;
  return typeof m === "function" ? m(params) : (m ?? []);
}

/** Models that run on a Task Runner (everything but Jev). */
export const usesClaude = (models: string[]): boolean => models.some((m) => m !== "jev");

const SECURITY_FINDING_PARAMS: ParamDef[] = [
  { name: "repo", label: "Repo", kind: "repo", required: true },
  { name: "number", label: "Finding", kind: "int", min: 1, max: 1_000_000_000, required: true, help: "the finding's number in the repo" },
];

/** The run number a step records in agent_runs.stage: its stage's, from the registry. */
function runStage(step: string): number {
  const s = stageOfStep(step);
  if (!s) throw new Error(`step ${step} is in no stage of the registry`);
  return s.runStage;
}

/** The stage the item core's steps record their runs under. */
const CORE_STAGE = runStage("item");

export const STEPS: StepDef[] = [
  {
    name: "classify-new",
    title: "Classify new and changed items",
    description: "Jev labels open items that have no verdict in the current classification run, or whose text changed since; Haiku gives a second opinion where Jev is under 90 % sure.",
    stage: runStage("classify-new"),
    requires: "operator",
    exclusive: "classify",
    models: ["jev", "haiku"],
    params: [{ name: "limit", label: "At most", kind: "int", min: 1, max: 5000, default: 500, help: "items per model in this job" }],
    run: async (ctx) => (await import("./classify.ts")).classifyNew(ctx),
  },
  {
    name: "classify-all",
    // Reads and labels every open item, up to 30000 in one job.
    isolate: true,
    title: "Classification pass",
    description: "Jev labels every open item of the tracked repos into the given run, then Haiku the ones Jev is unsure of. A stopped pass continues where it left off when started again with the same run id; once complete, the run becomes the current one.",
    stage: runStage("classify-all"),
    requires: "operator",
    exclusive: "classify",
    models: ["jev", "haiku"],
    params: [
      { name: "run", label: "Run id", kind: "run-id", required: true, help: "lowercase letters, digits and dashes" },
      { name: "limit", label: "At most", kind: "int", min: 1, max: 30000, default: 30000, help: "items per model in this job" },
    ],
    run: async (ctx) => (await import("./classify.ts")).classifyAll(ctx),
  },
  {
    name: "embed",
    title: "Embed items",
    description: "Computes local sentence embeddings of new and changed items for similar items and semantic search. Runs on this machine; no model quota.",
    stage: runStage("embed"),
    requires: "operator",
    exclusive: "embed",
    // The model and its threads hold gigabytes for the whole run.
    isolate: true,
    params: [
      { name: "all", label: "Every item", kind: "enum", options: ["no", "yes"], default: "no", help: "yes embeds all items again, not only new and changed ones" },
      { name: "threads", label: "Threads", kind: "int", min: 1, max: 8, default: 4 },
    ],
    run: async (ctx) => {
      const { embedCommand } = await import("../embed/index.ts");
      ctx.handled(await embedCommand([...(ctx.params.all === "yes" ? ["--all"] : []), "--threads", String(ctx.params.threads)], ctx.handled));
      return ctx.params.all === "yes" ? "embedded every item" : "embedded new and changed items";
    },
  },
  {
    name: "labels-ensure",
    // Reads or rewrites the whole corpus, so its synchronous work would hold up the other jobs of a worker.
    isolate: true,
    title: "Create the pipeline labels on GitHub",
    description: "Creates the labels of the set that the repo is missing, on an operator's request.",
    stage: runStage("labels-ensure"),
    requires: "operator",
    params: [{ name: "repo", label: "Repo", kind: "repo", required: true }],
    run: async (ctx) => {
      const repo = String(ctx.params.repo);
      const { ensureLabels } = await import("../labels/github.ts");
      const { Client } = await import("../mirror.ts");
      const missing = await ensureLabels(new Client(500), repo, true, { db: ctx.db, login: ctx.job.requestedBy }, undefined, byOfJob(ctx.job.requestedBy));
      for (const l of missing) ctx.log(`${repo}: created "${l.name}"`);
      return missing.length ? `created ${missing.length} labels on ${repo}` : `${repo}: all labels exist`;
    },
  },
  {
    name: "labels-apply",
    // Reads or rewrites the whole corpus, so its synchronous work would hold up the other jobs of a worker.
    isolate: true,
    title: "Apply labels on GitHub",
    description: "Puts the settled type label and flags of the current classification run, and the priority label of rated pull requests, onto the open items of one repo on GitHub, in a repo approved for labelling.",
    stage: runStage("labels-apply"),
    requires: "operator",
    // The hourly label cap (labelRoom) is one count over every repo, read when a job starts: jobs of different repos run one at a
    // time, so each reads the room the one before left.
    exclusive: "labels",
    params: [
      { name: "repo", label: "Repo", kind: "repo", required: true },
      { name: "limit", label: "At most", kind: "int", min: 1, max: 5000, default: 500, help: "items to label in this job" },
    ],
    // No repo check: whether an item's labels may be written is its action's own permission.
    run: async (ctx) => {
      const repo = String(ctx.params.repo);
      const { classifyRun } = await import("../data/triage/index.ts");
      const runId = await classifyRun(ctx.db);
      if (!runId) throw new Error("there is no classification run yet");
      const { applyLabels } = await import("../labels/github.ts");
      const { Client } = await import("../mirror.ts");
      // applyLabels creates the labels of the set its items need that the repo lacks.
      // Stop starting batches 5 minutes before the job's deadline so it ends as done; the items left go in the next job.
      const limit = Number(ctx.params.limit);
      const stopAt = Date.parse(ctx.job.startedAt) + (stepDeadlineMin("labels-apply", limit) - 5) * 60_000;
      const r = await applyLabels(ctx.db, new Client(500), repo, { runId, limit, stopAt: Number.isNaN(stopAt) ? undefined : stopAt, apply: true, login: ctx.job.requestedBy, by: byOfJob(ctx.job.requestedBy), log: ctx.log, onLabeled: ctx.handled });
      return `${repo}: labelled ${r.labeled} of ${r.planned} items in ${r.batches} batches, ${r.failed.length} failed${r.stopped ? "; stopped before the time limit, the rest go in the next job" : ""}${r.paced ? "; paused for the GitHub write budget, the rest go in the next job" : ""}${r.capped ? `; ${r.capped.waiting} wait for the hourly label cap until ${r.capped.until.slice(11, 16)} UTC` : ""}${r.held ? `; ${r.held}` : ""}`;
    },
  },
  {
    name: "main-ci",
    title: "Read CI on the default branches",
    description: "Reads the head commit and the checks of the default branch of every synced repo from GitHub in one query, and stores the state of each: green, red, optional failing, running, superseded or no CI. Writes nothing to GitHub.",
    stage: runStage("main-ci"),
    requires: "operator",
    params: [{ name: "repo", label: "Repo", kind: "repo", help: "every synced repo when empty" }],
    run: async (ctx) => {
      const { pollMainCi } = await import("../mainci/index.ts");
      const { Client } = await import("../mirror.ts");
      const r = await pollMainCi(ctx.db, new Client(1000), typeof ctx.params.repo === "string" ? ctx.params.repo : undefined, ctx.log);
      ctx.handled(r.heads);
      return `read the default branch of ${r.repos} repos`;
    },
  },
  {
    name: "prioritize",
    // Reads or rewrites the whole corpus, so its synchronous work would hold up the other jobs of a worker.
    isolate: true,
    title: "Prioritize open items",
    description: "Jev rates the priority level (P0 to P4, P4 = backlog) of open items whose text has no priority yet; Haiku decides where Jev is under 90 % sure. Then every item's reach (the tie-breaker inside a level) is recomputed from comments, linked PRs, duplicates, age and the security flag.",
    stage: runStage("prioritize"),
    requires: "operator",
    models: ["jev", "haiku"],
    params: [{ name: "limit", label: "At most", kind: "int", min: 1, max: 30000, default: 1000, help: "items sent to Jev in this job" }],
    run: async (ctx) => {
      const { runPrioritize } = await import("../priority/index.ts");
      const r = await runPrioritize(ctx.db, { limit: Number(ctx.params.limit), onSent: ctx.handled, cancelled: ctx.cancelled, log: ctx.log, by: byOfJob(ctx.job.requestedBy) });
      return r.due ? `rated ${r.saved} of ${r.sent} items (${r.jev} by Jev, ${r.haiku} by Haiku), ${r.due - r.sent > 0 ? r.due - r.sent : 0} left; ${r.rescored} reach values changed` : `nothing new to rate; ${r.rescored} reach values changed`;
    },
  },
  {
    name: "dupes",
    // Reads or rewrites the whole corpus, so its synchronous work would hold up the other jobs of a worker.
    isolate: true,
    title: "Find duplicates",
    description: "Looks up the nearest neighbours of new and changed open items in the same repo, among open items and items closed in the last year. Jev checks each pair; Haiku gives a second opinion where Jev is under 90 % sure either way. A confirmed duplicate is a signal on both items; it closes nothing and holds back only a pull request nobody started. Writes nothing to GitHub.",
    stage: runStage("dupes"),
    requires: "operator",
    exclusive: "dupes",
    models: ["jev", "haiku"],
    params: [{ name: "limit", label: "At most", kind: "int", min: 1, max: 5000, default: 2000, help: "pairs to check in this job" }],
    run: async (ctx) => {
      const { runDupes } = await import("../dupes/index.ts");
      const r = await runDupes(ctx.db, { limit: Number(ctx.params.limit), onHandled: ctx.handled, progress: ctx.progress, cancelled: ctx.cancelled, timeUp: ctx.timeUp, by: byOfJob(ctx.job.requestedBy) }, ctx.log);
      const v = Object.entries(r.verdicts).map(([k, n]) => `${n} ${k}`).join(", ");
      ctx.acted(r.scanned + r.pairsAdded);
      return `scanned ${r.scanned} items, ${r.pairsAdded} new pairs; checked ${r.checked}${v ? ` (${v})` : ""}${r.left ? `, ${r.left} left for a later job` : ""}`;
    },
  },
  {
    name: "workspace-try",
    priority: 1,
    title: "Workspace session",
    description: "An operator's test of a model session in a workspace pod: creates the workspace (or takes a live one), waits for it to be ready, runs one session with the implementation model through the workspace tools, and logs the outcome, cost, tool calls, shell time and the diff stat. Started only with `workspace try` on the command line; nothing goes to GitHub.",
    stage: runStage("workspace-try"),
    requires: "operator",
    models: ["opus"],
    params: [
      { name: "repo", label: "Repo", kind: "repo", required: true },
      { name: "session", label: "Session", kind: "int", min: 1, max: 1_000_000_000, required: true, help: "the session row `workspace try` created" },
    ],
    check: async (db, p) => {
      const { checkTrySession } = await import("../build/workspace-session.ts");
      return await checkTrySession(db, p);
    },
    run: async (ctx) => {
      const { runTrySession } = await import("../build/workspace-session.ts");
      return await runTrySession(ctx);
    },
  },
  {
    name: "security-scan",
    priority: 2,
    title: "Security deep scan",
    description: "Audits the default branch of a repo for vulnerabilities: Opus builds a threat model and splits the code into areas, scans each area read-only, then tries to disprove every finding. Started only by an operator on the repo page, with an optional spend cap; findings are visible to operators and maintainers only and nothing goes to GitHub.",
    stage: 9,
    requires: "operator",
    models: ["opus"],
    params: [
      { name: "repo", label: "Repo", kind: "repo", required: true },
      { name: "scan", label: "Scan", kind: "int", min: 1, max: 1_000_000_000, required: true, help: "the scan row the API created" },
    ],
    check: async () => OFF.security,
    run: async () => { throw new Error(OFF.security); },
  },
  {
    name: "security-fix",
    priority: 2,
    title: "Security fix",
    description: "Writes the private fix of one finding on the scan's pinned commit: Opus writes the patch and a regression test, the worker container builds and tests it, and Opus reviews the diff. A failed round is repeated in the same model session while the prompt cache is warm. The commit stays in the local cache and is never pushed. Starts on its own when the scan confirms the finding, once per finding; after a failed fix an operator starts it again from the finding page. Nothing goes to GitHub.",
    stage: 9,
    requires: "operator",
    models: ["opus"],
    params: SECURITY_FINDING_PARAMS,
    check: async () => OFF.security,
    run: async () => { throw new Error(OFF.security); },
  },
  {
    name: "security-land",
    priority: 2,
    title: "Land a security fix",
    description: "Opens the finding's fix as a plain pull request from the pipeline's fork, with a neutral branch, title and description. From there it is an ordinary pull request of the repo. Started only by an operator.",
    stage: 9,
    requires: "operator",
    exclusive: "security-write",
    params: SECURITY_FINDING_PARAMS,
    check: async () => OFF.security,
    run: async () => { throw new Error(OFF.security); },
  },
  {
    name: "security-advisory",
    priority: 2,
    title: "Security advisory route",
    description: "For an urgent finding: creates the draft advisory and its private fork, pushes the fix there with the box account's token and opens the pull request inside the fork. A repository admin merges it on the advisory page. Started only by an operator.",
    stage: 9,
    requires: "operator",
    exclusive: "security-write",
    params: SECURITY_FINDING_PARAMS,
    check: async () => OFF.security,
    run: async () => { throw new Error(OFF.security); },
  },
  {
    name: "security-publish",
    priority: 2,
    title: "Publish a security advisory",
    description: "Publishes the finding's advisory after a release, and requests a CVE when asked (public repositories only). Started only by an operator.",
    stage: 9,
    requires: "operator",
    exclusive: "security-write",
    params: [...SECURITY_FINDING_PARAMS, { name: "cve", label: "CVE", kind: "int", min: 0, max: 1, default: 0, help: "1 to request a CVE" }],
    check: async () => OFF.security,
    run: async () => { throw new Error(OFF.security); },
  },
  {
    name: "rank",
    // Reads or rewrites the whole corpus, so its synchronous work would hold up the other jobs of a worker.
    isolate: true,
    title: "Rank open items",
    description: "Computes the work rank of every open item: priority level (raised by one for the security flag), type label, size (changed lines of a PR; an issue has none), then reach. Task Runners take the calls of items nobody started in this order, after started work. Calls no model and writes nothing to GitHub.",
    stage: runStage("rank"),
    requires: "operator",
    exclusive: "rank",
    models: [],
    params: [],
    run: async (ctx) => {
      const { runRank } = await import("../rank/index.ts");
      const r = await runRank(ctx.db);
      ctx.handled(r.changed + r.removed);
      return `${r.items} open items ranked, ${r.changed} changed, ${r.removed} removed`;
    },
  },
  {
    name: "dupes-compare",
    // Reads or rewrites the whole corpus, so its synchronous work would hold up the other jobs of a worker.
    isolate: true,
    // No `exclusive: "dupes"` on purpose: its writes (comparisons, drops, dupe_groups) are apart from those of dupes (scans, pairs, verdicts),
    // and it reads the duplicate state again before saving groups, so a dupes job may run beside it instead of waiting hours in the queue.
    title: "Compare duplicate groups",
    description: "Compares each group of duplicates in one pass: Opus, with read-only tools on the base checkout, for the pull requests of a group (diffs, titles, bodies and linked issues; CI and review state as background), Sonnet for its issues. It picks the best item to keep, and lists what the others do better or add. A closed or merged member wins without a call; a failed call falls back to the older-wins rule. A group is compared again only when a member's state, head or text changes. Writes nothing to GitHub.",
    stage: runStage("dupes-compare"),
    requires: "operator",
    models: ["opus", "sonnet"],
    params: [{ name: "limit", label: "At most", kind: "int", min: 1, max: 200, default: 20, help: "groups (per kind) to compare in this job" }],
    run: async (ctx) => {
      const { runDupeCompare } = await import("../dupes/compare.ts");
      const r = await runDupeCompare(ctx.db, { limit: Number(ctx.params.limit), onHandled: ctx.handled }, ctx.log);
      return `${r.due} due: ${r.compared} compared by a model, ${r.byRule} by rule, ${r.closedWins} won by a closed member, ${r.single} single, ${r.dropped} dropped`;
    },
  },
  {
    name: "areas-propose",
    title: "Propose areas",
    description: "One Opus call proposes the area list of a repo (10 to 25 areas with one-line descriptions), reading the repo's default branch, its docs and a sample of its open item titles. The proposal waits on the repo's page; nothing changes until an operator accepts it.",
    stage: runStage("areas-propose"),
    requires: "operator",
    models: ["opus"],
    params: [{ name: "repo", label: "Repo", kind: "repo", required: true }],
    check: async () => OFF.areas,
    run: async () => { throw new Error(OFF.areas); },
  },
  {
    name: "areas-suggest",
    title: "Suggest areas",
    description: "Sonnet reads a sample of the repo's open items that have no area and suggests new areas for them. An operator accepts or ignores each suggestion; accepting saves a new list version and re-scans the unassigned items.",
    stage: runStage("areas-suggest"),
    requires: "operator",
    models: ["sonnet"],
    params: [{ name: "repo", label: "Repo", kind: "repo", required: true }],
    check: async () => OFF.areas,
    run: async () => { throw new Error(OFF.areas); },
  },
  {
    name: "areas-rescan",
    // Reads every open item of a repo without an area, up to 30000 in one job.
    isolate: true,
    title: "Re-scan areas",
    description: "Asks again for the open items of a repo that have no area (never asked, none of these, or unassigned by a removed area) against the repo's current area list: Jev first, Haiku where Jev is under 90 % sure or unavailable.",
    stage: runStage("areas-rescan"),
    requires: "operator",
    exclusive: "classify",
    models: ["jev", "haiku"],
    params: [
      { name: "repo", label: "Repo", kind: "repo", required: true },
      { name: "limit", label: "At most", kind: "int", min: 1, max: 30000, default: 5000, help: "items in this job" },
    ],
    check: async () => OFF.areas,
    run: async () => { throw new Error(OFF.areas); },
  },
  {
    name: "nightly",
    title: "Nightly checks",
    description: "For a repo with the Nightly checks build feature on, queues its selected checks (dependency audit, cross builds, Miri, benchmarks) once a day as low-priority sandbox tasks at the default branch head, and collects the results of finished ones. A check that fails two nights in a row is shown on the Nightly page, where a person opens an issue for it. Calls no model.",
    stage: runStage("nightly"),
    requires: "operator",
    params: [{ name: "repo", label: "Repo", kind: "repo", required: true }],
    check: async () => OFF.nightly,
    run: async () => { throw new Error(OFF.nightly); },
  },
  {
    name: "eval",
    title: "Self-evaluation",
    description: "Looks for stalls, loops, repeated failures and cost outliers in AutoCraft's own records, groups them by cause, and has Opus investigate each new or grown cause in the eval repo's code. Each real defect becomes one issue on the eval repo (setting eval_repo), new evidence a comment on it at most once a day. Runs once an hour while the setting is set; implements nothing.",
    stage: runStage("eval"),
    requires: "operator",
    models: ["opus"],
    params: [{ name: "repo", label: "Repo", kind: "repo", required: true, help: "the eval repo (setting eval_repo)" }],
    check: async (db, p) => {
      const { evalRepo } = await import("../eval/schedule.ts");
      return await evalRepo(db) === String(p.repo) ? null : `${p.repo} is not the eval repo (autocraft-server eval repo <name>)`;
    },
    run: async (ctx) => {
      const { runEval } = await import("../eval/run.ts");
      const r = await runEval(ctx.db, { repo: String(ctx.params.repo), by: byOfJob(ctx.job.requestedBy), onHandled: ctx.handled, stopping: ctx.stopping }, ctx.log);
      if (r.note) throw new Error(r.note);
      ctx.usageRun(r.runId);
      const f = r.filing;
      ctx.acted(r.added + (f ? f.filed.length + f.commented.length + f.declined : 0));
      const line = `${r.groups} candidate groups, ${r.added} new pieces of evidence, ${r.investigated} investigated (${r.defects} real defects), ${r.waiting} waiting; ${f ? `${f.filed.length} issues filed, ${f.commented.length} comments${f.note ? ` (${f.note})` : ""}` : "nothing filed"}`;
      if (f?.later) throw new Error(`${f.later}; ${line}`);
      return line;
    },
  },
  {
    name: "groom",
    title: "Groom AutoCraft's own issues",
    description: "Finds the open issues AutoCraft filed itself that a pull request merged into the default branch names, or (on the daily sweep) a commit on the default branch refers to, and has Sonnet check with a checkout of the default branch whether everything the issue asks for is done. Done closes the issue as completed with a comment naming the change; partly comments what is still missing, once per new reference; not done writes nothing. Never touches issues people opened.",
    stage: runStage("groom"),
    requires: "operator",
    models: ["sonnet"],
    params: [
      { name: "repo", label: "Repo", kind: "repo", required: true },
      { name: "sweep", label: "Sweep", kind: "enum", options: ["no", "yes"], default: "no", help: "also read the issues' timelines for commits on the default branch (the daily sweep)" },
    ],
    run: async (ctx) => {
      const { runGroom } = await import("../groom/index.ts");
      const r = await runGroom(ctx.db, { repo: String(ctx.params.repo), sweep: ctx.params.sweep === "yes", by: byOfJob(ctx.job.requestedBy), onHandled: ctx.handled, stopping: ctx.stopping }, ctx.log);
      if (r.note) throw new Error(r.note);
      ctx.usageRun(r.runId);
      ctx.acted(r.newRefs + r.closed + r.commented + (r.swept ? 1 : 0));
      return `${r.issues} own open issues, ${r.candidates} with references (${r.newRefs} new); ${r.checked} checked: ${r.done} done, ${r.partly} partly, ${r.notDone} not done, ${r.noAnswer} without an answer, ${r.waiting} waiting; ${r.closed} closed, ${r.commented} commented${r.failed ? `, ${r.failed} writes failed` : ""}`;
    },
  },
  // The item core (core v2). Each step does nothing while the core_v2 setting is off; src/runner/core-schedule.ts queues them.
  {
    name: "item",
    title: "Re-check items whose wait came due",
    description: "Runs the item core's reducer for every item whose wait ends by time: a failure backoff, a limit until its time, and an unhealthy layer once an hour. Events re-check items as they happen; this is the one re-check made by the clock. Calls no model and writes nothing to GitHub.",
    stage: CORE_STAGE,
    requires: "operator",
    priority: 1,
    models: [],
    params: [],
    run: async (ctx) => {
      const { itemStep } = await import("./core-steps.ts");
      const r = await itemStep(ctx.db, new Date().toISOString(), undefined, { log: ctx.log, timeUp: ctx.timeUp });
      ctx.acted(r.did);
      return r.note ?? `${r.did} items moved`;
    },
  },
  {
    name: "task",
    title: "Run an item task",
    description: "Runs one task of the item core: binds it to the Task Runner that may take it (the approver's or starter's first, then one whose user opted in for the repo and the task) and runs one try in the item's session, in a workspace pod, through the gate for any push. Its end goes back to the item. A try that a runner restart cut off goes on in its session and takes the reply of the model call it had queued; a try left by a job that ended is an infrastructure failure, retried after a backoff.",
    stage: CORE_STAGE,
    requires: "operator",
    priority: 1,
    // The task's runner is picked when the job claims it; its calls are bound to that runner (src/task/session.ts).
    models: [],
    params: [
      { name: "repo", label: "Repo", kind: "repo", required: true },
      { name: "number", label: "Item", kind: "int", min: 1, max: 1_000_000_000, required: true, help: "the item the task works" },
      { name: "task", label: "Task", kind: "int", min: 1, max: 1_000_000_000_000, required: true, help: "the task's id" },
      { name: LANE_PARAM_NAME, label: "Lane", kind: "enum", options: [APPROVED_LANE], default: APPROVED_LANE, help: "approved: one job per item, beside the repo's other items" },
      { name: "login", label: "Task Runner", kind: "login", help: "the login the schedule bound the task to" },
    ],
    run: async (ctx) => {
      const { taskStep } = await import("./core-steps.ts");
      const login = typeof ctx.params.login === "string" ? ctx.params.login : undefined;
      const r = await taskStep(ctx.db, new Date().toISOString(), undefined, { taskId: Number(ctx.params.task), ...(login !== undefined && { login }), ...(typeof ctx.params.repo === "string" && Number.isInteger(Number(ctx.params.number)) && { item: { repo: ctx.params.repo, number: Number(ctx.params.number) } }), job: { id: ctx.job.id, resumes: ctx.job.resumes }, ...(ctx.job.requestedAt !== undefined && { queuedAt: ctx.job.requestedAt }), log: ctx.log });
      ctx.acted(r.did);
      return r.note ?? (r.did ? `task ${ctx.params.task} ran` : `task ${ctx.params.task} had nothing to run`);
    },
  },
  {
    name: "read",
    title: "Read a message",
    description: "Reads one message a person sent where the reply comes later (the dashboard, Discord) and that the parser could not read: Jev first, then Haiku on a Task Runner for what Jev is unsure of. A clear reading runs as if the person had sent the command; the reply goes to the item and back to where the message was sent. A job that resumes after a restart applies the message once.",
    stage: CORE_STAGE,
    requires: "operator",
    priority: 1,
    // Haiku's calls go to the sender's or another user's Interactive slots (src/commands/read.ts).
    models: [],
    params: [
      { name: "repo", label: "Repo", kind: "repo", required: true },
      { name: "number", label: "Item", kind: "int", min: 1, max: 1_000_000_000, required: true, help: "the first item the message was sent for" },
      { name: "message", label: "Message", kind: "run-id", required: true, help: "the id in the message's event key" },
      { name: LANE_PARAM_NAME, label: "Lane", kind: "enum", options: [APPROVED_LANE], default: APPROVED_LANE, help: "approved: one job per item, beside the repo's other items" },
    ],
    run: async (ctx) => {
      const { readMessage, MESSAGE_PREFIX } = await import("../commands/request.ts");
      const note = await readMessage(ctx.db, { item: { repo: String(ctx.params.repo), number: Number(ctx.params.number) }, key: `${MESSAGE_PREFIX}${ctx.params.message}` });
      ctx.acted(1);
      return note;
    },
  },
  {
    name: "merge",
    title: "Run merge passes and CI reads",
    description: "Reads the CI of pull requests with a goal whose read is due, then runs a merge pass for each repo with a merge queue or a batch in flight, or whose queue a PR entered or left: fresh pull requests merge directly, stale ones go to the repo's batch. What the merge did goes back to the items. Sends no other write. A job stops starting merge passes at half its deadline and leaves the rest to the next one.",
    stage: CORE_STAGE,
    requires: "operator",
    priority: 1,
    models: [],
    params: [],
    run: async (ctx) => {
      const { mergeStep } = await import("./core-steps.ts");
      const r = await mergeStep(ctx.db, new Date().toISOString(), undefined, { job: { id: ctx.job.id, resumes: ctx.job.resumes, epoch: currentScope()?.lease?.epoch ?? null }, log: ctx.log, timeUp: ctx.timeUp });
      // Never ctx.handled: the daily merge limit shares this step's name and counts the items its jobs handled.
      ctx.acted(r.did);
      return r.note ?? `${r.did} CI reads and merge events`;
    },
  },
  {
    name: "effects",
    title: "Send item writes",
    description: "Sends the item core's writes that are due (comments, status comments, merge checks, run approvals and reruns, closes, follow-up issues), each once, retried after 1, 5 and 15 minutes. A job stops starting writes at half its deadline and leaves the rest to the next one.",
    stage: CORE_STAGE,
    requires: "operator",
    priority: 1,
    models: [],
    params: [],
    run: async (ctx) => {
      const { effectsStep } = await import("./core-steps.ts");
      const r = await effectsStep(ctx.db, new Date().toISOString(), undefined, { job: { id: ctx.job.id, resumes: ctx.job.resumes }, log: ctx.log, timeUp: ctx.timeUp });
      ctx.acted(r.did);
      return r.note ?? `${r.did} writes`;
    },
  },
  {
    name: "status",
    title: "Queue status comments and merge checks",
    description: "After merge passes or writes, queues the status comment of each item whose row changed since the last pass and whose line differs from the posted one, and the merge check of each item in a repo where a row changed. The effects step writes them. Calls no model and writes nothing to GitHub itself.",
    stage: CORE_STAGE,
    requires: "operator",
    priority: 1,
    models: [],
    params: [],
    run: async (ctx) => {
      const { statusStep } = await import("./core-steps.ts");
      const r = await statusStep(ctx.db, new Date().toISOString(), undefined, { log: ctx.log });
      ctx.acted(r.did);
      return r.note ?? `${r.did} status comments and merge checks queued`;
    },
  },
  {
    name: "sweep",
    title: "Sweep the item core",
    description: "Every 10 minutes runs the item core's reducer for every item that is working, waiting or asking, and checks its invariants. A state the sweep changes is a missed event and is logged with its wait kind. A sweep that uses its time slice stops after the item it is on, and the next sweep goes on where it stopped; so does one that a runner restart interrupted. Calls no model and writes nothing to GitHub.",
    stage: CORE_STAGE,
    requires: "operator",
    priority: 1,
    models: [],
    params: [],
    run: async (ctx) => {
      const { sweepStep } = await import("./core-steps.ts");
      const r = await sweepStep(ctx.db, new Date().toISOString(), undefined, { job: { id: ctx.job.id, resumes: ctx.job.resumes }, log: ctx.log, timeUp: ctx.timeUp });
      ctx.acted(r.did);
      return r.note ?? `${r.did} items corrected`;
    },
  },
  {
    name: "estimates",
    title: "Measure resource estimates",
    description: "Every hour measures what each stage of a task needed over the last 7 days (workspace seeding and session time, model call time, gate build time with its CPU and memory, GitHub writes per task) per repo and task kind, and replaces the resource estimates the scheduler reads. Calls no model and writes nothing to GitHub.",
    stage: CORE_STAGE,
    requires: "operator",
    priority: 1,
    models: [],
    params: [],
    run: async (ctx) => {
      const { refreshEstimates } = await import("../sched/estimates.ts");
      const n = await refreshEstimates(ctx.db);
      ctx.acted(n);
      return `${n} estimate rows`;
    },
  },
];

let loaded: Promise<Map<string, StepDef>> | null = null;
let loadedMap: Map<string, StepDef> | null = null;

/** A step by name without waiting: the loaded list once `loadSteps` has finished, else the built-in steps. */
export const knownStep = (name: string): StepDef | undefined => loadedMap?.get(name) ?? STEPS.find((s) => s.name === name);

/**
 * Every step by name. AUTOCRAFT_EXTRA_STEPS names a module exporting `steps:
 * StepDef[]` that is added too; tests and development smoke runs use it for
 * fake steps. The dashboard, the runner and each job's child read the same
 * variable, so they see the same list.
 */
export function loadSteps(): Promise<Map<string, StepDef>> {
  loaded ??= (async () => {
    const map = new Map(STEPS.map((s) => [s.name, s]));
    const extra = envVar("EXTRA_STEPS");
    if (extra) for (const s of ((await import(pathToFileURL(resolve(extra)).href)) as { steps: StepDef[] }).steps) map.set(s.name, s);
    loadedMap = map;
    return map;
  })();
  return loaded;
}

export class ParamError extends Error {}

/** The request's params checked against the step's schema, with defaults filled in. Unknown keys are refused. */
export function validateParams(step: StepDef, raw: unknown, trackedRepos: string[]): Params {
  if (raw === undefined || raw === null) raw = {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw new ParamError("params must be an object");
  const given = raw as Record<string, unknown>;
  const known = new Set(step.params.map((p) => p.name));
  for (const k of Object.keys(given)) if (!known.has(k)) throw new ParamError(`${step.name} has no parameter ${k}`);
  const out: Params = {};
  for (const p of step.params) {
    const v = given[p.name];
    if (v === undefined || v === null || v === "") {
      const d = "default" in p ? p.default : undefined;
      if (d !== undefined) out[p.name] = d;
      else if (p.required) throw new ParamError(`${p.label} is required`);
      continue;
    }
    switch (p.kind) {
      case "enum":
        if (typeof v !== "string" || !p.options.includes(v)) throw new ParamError(`${p.label} must be one of ${p.options.join(", ")}`);
        out[p.name] = v;
        break;
      case "repo":
        if (typeof v !== "string" || !trackedRepos.includes(v)) throw new ParamError(`${p.label} must be a tracked repo`);
        out[p.name] = v;
        break;
      case "int":
        if (typeof v !== "number" || !Number.isInteger(v) || v < p.min || v > p.max) throw new ParamError(`${p.label} must be a whole number from ${p.min} to ${p.max}`);
        out[p.name] = v;
        break;
      case "run-id":
        if (typeof v !== "string" || !RUN_ID.test(v)) throw new ParamError(`${p.label} must be lowercase letters, digits and dashes (at most 48)`);
        out[p.name] = v;
        break;
      case "sha":
        // Only a note for counting the job's failures: one that is no commit id is left out, and the job runs without it.
        if (isHeadSha(v)) out[p.name] = v;
        break;
      case "login":
        // Set by the planner: one that is no login is left out, and the step does without it.
        if (typeof v === "string" && LOGIN.test(v)) out[p.name] = v;
        break;
    }
  }
  return out;
}
