// The GitHub side of a car's CI: the integration branch and PR that start it, reading runs and jobs while they run (the first failed
// job counts before the run ends), reruns, cancels, and the tip-green check on the exact commit that a landing requires.
//
// Green is strict: every check, status and workflow run read on the exact commit has ended, none failed, was cancelled or went
// stale, every check the default branch's rules require reported and passed (skipped or neutral passes, as on GitHub: a path-filtered
// job), and at least one check succeeded. In a repo whose CI AutoCraft runs, its AutoCraft CI check is expected on the commit as
// well: green waits for it, and only its success passes. A workflow run is judged by its newest run per workflow and event, so a run that a newer one of the same workflow
// replaced does not count. The repo's optional checks and AutoCraft's own merge check play no part. In a repo with no CI,
// AutoCraft's build and test of the tip is the check (src/merge/no-ci.ts).
import { recalledRequired, rememberRequired, REQUIRED_KEEP_MS } from "../required-checks.ts";
import { cancelTasks, ciRunKey, loadCiRunsAt, type CiConclusion, type CiRunRow } from "../../data/build/index.ts";
import { CI_CHECK_NAME, ciRepos, rerunCi } from "../../autoci/index.ts";
import { loadItemRows } from "../../data/item/index.ts";
import { loadCarChecks, loadCarRuns, loadCars, loadPrHeadFailures, loadRunApprovals, recordCarChecks, recordCarRuns, RUNS_DENIED, savePrHeadFailures, tipBuildPassed, updateCars, type CarPatch, type CheckFailures } from "../../data/merge/index.ts";
import type { Db } from "../../db/index.ts";
import { cloneTask, createTask, getTask, TERMINAL, warmKeyOf } from "../../build/tasks.ts";
import { outcomeOf } from "../../build/outcome.ts";
import { buildTestPlanOf, repoToolchain } from "../../build/toolchain-choice.ts";
import { ownPrSelect } from "../../github/adopt.ts";
import { branchOf, forkOf } from "../../github/fork.ts";
import { guardRepo, liveOf, type GuardedRepo } from "../../github/guard.ts";
import { pipelineActor } from "../../github/pipeline-account.ts";
import { refreshChecks } from "../../github/pr-checks.ts";
import { rateLimited, refusedWrite } from "../../github/unsent.ts";
import { ghCancelOwnRuns, ghClosePr, ghOpenPr, ghRerunMainFailed, pushOwnBranch, type Writer } from "../../github/write.ts";
import { ciReportBoundMs, MERGE_CHECK_NAME, type FailingTest } from "../../item/contract.ts";
import { headFailures, readHead, UNREAD_BOUND_MS, type HeadRead } from "../../mainci/no-new.ts";
import { optionalChecks } from "../../optional-checks.ts";
import { optionalMatcher } from "../../core/optional-checks.ts";
import { slugOf } from "../../owners.ts";
import { CAR_BUILD_MAX_MS, CAR_BUILD_RETRY_MIN } from "../../stages/registry.ts";
import { hasKnownBuild } from "../../task/build-check.ts";
import { BatchGit } from "../batch-git.ts";
import { getBatch, MAX_BUILD_TRIES, updateBatch } from "../batch-store.ts";
import { approveBatchRuns, markReread, STALE_RUNS_NOTE } from "../ci-approval.ts";
import { repoHasNoCi } from "../no-ci.ts";
import type { Car, CarCheck, CarCi, CarCiReading, CarCiState, CarRun, FirstFailure, OwnCi, RerunStart, TipGreen, TrainDeps } from "./types.ts";

/** The audit login of the train's CI writes (the login of the cars' `batch-start` rows). */
const ACTOR = "batch";
/**
 * GitHub's refusal of a rerun that asking again does not change: the run is too old, or its workflow is gone or disabled. gh's own
 * "cannot be rerun" stands before any HTTP 403 of the rerun call, a rate limit's too, so it alone says nothing.
 */
export const FINAL_RERUN_REFUSAL = /cannot be re-?tried|over a month|too old|workflow file .*(deleted|not found)|workflow is disabled/i;
/**
 * How long, from a red car's first refused try, a rerun GitHub refused without a final refusal is asked again, pass after pass. Past it
 * the refusal counts as the rerun used, so the car is split or ejected instead of waiting on a refusal that does not clear.
 */
export const RERUN_REFUSED_MAX_MS = 30 * 60_000;

/** The ends of an AutoCraft CI run that a car's rerun runs again. */
const OWN_CI_RERUN: ReadonlySet<CiConclusion> = new Set(["failure", "timed_out", "cancelled"]);
/** start() refuses with this when a member is no longer open at its car head: the car is rebuilt without it, not retried. */
export const MEMBER_LEFT = "a PR in the car was closed, merged, pushed to or turned into a draft";
/** start() refuses with this when a control ended the car while its PR was being opened; the PR is closed again. */
export const CAR_ENDED = "the car ended while its PR was opened";
/** start() refuses with this when a member is no longer in the merge queue at its car head, or the repo's writes are refused. */
export const NOT_GRANTED = "not every PR in the car is in the merge queue at its car head";
/**
 * start() refuses with this when the car's tip is not in the git cache: the car is built again on its base (the same tip) and started
 * once more, and rebuilt only when that cannot be done or still misses the tip (pass.ts startPending).
 */
export const TIP_MISSING = "the car's tip is not in the git cache";
/** The summary start of a red car whose failure went to the triage session (src/merge/train/failure.ts case 5); the queue view reads it. */
export const CAR_FIX_NOTE = "its CI failed and the log traces to no PR; a model session triages it in a workspace";
/** The summary start of a car whose CI was cancelled while a car below it is red (failure.ts pauseAbove); it is rebuilt after. */
export const PAUSED_NOTE = "its CI was cancelled while a car below it is red";
/** Whether the car waits for its model triage or is paused for one: the triaged PR is out of the queue while its CI fix task runs. */
export const heldForTriage = (car: Car): boolean => !!car.summary?.startsWith(PAUSED_NOTE) || (car.fixAt !== null && !!car.summary?.startsWith(CAR_FIX_NOTE));
/** The summary of a car a required check never reports on: the repository's checks, not a PR, hold it. */
export const UNREPORTED_NOTE = "a required check never reports on merge cars; the car waits for the repository's checks";
/** The job a no-CI repo's tip build fails as (FirstFailure.job, prefix). */
export const TIP_BUILD_JOB = "AutoCraft tip build";

const PR_URL = /^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+\/pull\/(\d+)$/;
const oneLine = (s: string, n = 300): string => s.replace(/\s+/g, " ").trim().slice(0, n);

// ---- what the tip reports, and the pure judgement --------------------------------

/** A check run on the tip (one job of an Actions run, or another app's check). `runId`: its Actions run, when it is one. */
export type TipCheck = { name: string; status: string; conclusion: string | null; at: string | null; runId: number | null; startedAt?: string | null; url?: string | null };
/** A commit status on the tip (the newest per context). */
export type TipStatus = { context: string; state: string; at: string | null; createdAt?: string | null; url?: string | null };
/** A workflow run on the tip. `key`: the workflow and event it runs for; the newest run per key decides. */
export type TipRun = { id: number; name: string; key: string; status: string; conclusion: string | null; createdAt: string; startedAt: string | null; completedAt: string | null };
/** A job of a workflow run (its newest attempt). */
export type TipJob = { name: string; status: string; conclusion: string | null; at: string | null };
export type TipFacts = { sha: string; checks: TipCheck[]; statuses: TipStatus[]; runs: TipRun[]; jobs: ReadonlyMap<number, TipJob[]> };
/**
 * `optional`: whether a check is on the repo's optional list (optionalMatcher: exact names and `*` prefixes); `required`: checks the
 * default branch's rules require (null: the rules could not be read); `expected`: checks that must end in success on the tip whatever
 * the other lists say (AutoCraft CI in a repo whose CI AutoCraft runs): one not created yet keeps the tip pending.
 */
export type TipRules = { optional: (name: string) => boolean; required: ReadonlySet<string> | null; expected?: readonly string[] };
/**
 * The tip as judged: its state, its first failed job, and why it is not green (null when it is). `ended`: everything that counts has
 * ended (no check, status or run still going, none waiting for approval, every required check reported); a failed tip may not have.
 */
export type TipJudgement = { state: CarCiState; first: FirstFailure | null; why: string | null; ended: boolean; unreported?: string[] };

/** Results of an ended check, job or run that pass: skipped and neutral pass too, also for a required check (a path-filtered job). */
export const PASSED: ReadonlySet<string> = new Set(["success", "skipped", "neutral"]);
/** Results of an ended check that failed (a cancelled one did not fail: it was stopped). */
const FAILED_RESULTS = new Set(["failure", "timed_out", "startup_failure"]);
const APPROVAL = "action_required";
const awaitsApproval = (r: { status: string; conclusion: string | null }): boolean => r.status === APPROVAL || r.conclusion === APPROVAL;

/** The newest run per workflow and event: a run that a newer one of the same workflow replaced (a new run on the same commit) does not count. */
export function latestRuns(runs: readonly TipRun[]): TipRun[] {
  const by = new Map<string, TipRun>();
  for (const r of runs) {
    const prev = by.get(r.key);
    if (!prev || r.createdAt > prev.createdAt || (r.createdAt === prev.createdAt && r.id > prev.id)) by.set(r.key, r);
  }
  return [...by.values()];
}

/**
 * Judges the tip from what GitHub reports on that exact commit. `failed` as soon as one job or check failed (also while its run goes
 * on), with the earliest failure as `first`; `approval` while runs wait for a maintainer's approval; `none` while nothing reported;
 * `pending` while anything that counts has not ended; `green` only when everything that counts passed. A check the rules require
 * that ended skipped or neutral passes, as on GitHub. One that never reported once everything else ended stays `pending` and is named
 * in `unreported`: the repo's checks do not run on merge cars, which no PR causes. An expected check keeps the tip `pending` until it
 * reports and fails it with any end but success.
 */
export function judgeTip(f: TipFacts, rules: TipRules, now: string): TipJudgement {
  const expected = new Set(rules.expected ?? []);
  const optional = (name: string): boolean => !expected.has(name) && rules.optional(name);
  const required = new Set([...(rules.required ?? [])].filter((n) => !optional(n) && !expected.has(n) && n !== MERGE_CHECK_NAME));
  const runs = latestRuns(f.runs);
  const current = new Set(runs.map((r) => r.id));
  const replaced = new Set(f.runs.filter((r) => !current.has(r.id)).map((r) => r.id));
  const checks = f.checks.filter((c) => c.name !== MERGE_CHECK_NAME && !(c.runId !== null && replaced.has(c.runId)));
  const failures: FirstFailure[] = [];
  const pending: string[] = [];
  const approval: string[] = [];
  const fail = (runId: number, job: string, at: string | null) => {
    if (!failures.some((x) => x.runId === runId && x.job === job)) failures.push({ runId, job, at: at ?? now });
  };
  let succeeded = false;
  for (const c of checks) {
    if (optional(c.name)) continue;
    if (c.status !== "completed") { pending.push(`${c.name}: ${c.status || "not started"}`); continue; }
    const result = c.conclusion ?? "";
    if (result === "success") succeeded = true;
    if (result === APPROVAL) approval.push(c.name);
    else if (!PASSED.has(result) || (expected.has(c.name) && result !== "success")) fail(c.runId ?? 0, c.name, c.at);
  }
  for (const s of f.statuses) {
    if (optional(s.context) || s.context === MERGE_CHECK_NAME) continue;
    if (s.state === "success") succeeded = true;
    else if (s.state === "pending") pending.push(`${s.context}: pending`);
    else fail(0, s.context, s.at);
  }
  for (const r of runs) {
    if (awaitsApproval(r)) { approval.push(r.name); continue; }
    const jobs = f.jobs.get(r.id);
    const badJobs = (jobs ?? []).filter((j) => j.status === "completed" && !PASSED.has(j.conclusion ?? ""));
    for (const j of badJobs) if (!optional(j.name)) fail(r.id, j.name, j.at);
    if (r.status !== "completed") {
      // A run that goes on only for optional jobs does not hold the tip.
      const open = (jobs ?? []).filter((j) => j.status !== "completed");
      const onlyOptional = !!jobs && jobs.length > 0 && open.every((j) => optional(j.name));
      if (!onlyOptional) pending.push(`${r.name}: ${r.status || "not started"}`);
      continue;
    }
    const result = r.conclusion ?? "";
    if (PASSED.has(result)) continue;
    // A failed run whose failed jobs are all optional does not fail the tip; one with no failed job read (a startup failure, a
    // cancel before any job ended) fails as the run.
    if (badJobs.length && badJobs.every((j) => optional(j.name))) continue;
    if (!badJobs.length) fail(r.id, `${r.name}: ${result || "no result"}`, r.completedAt);
  }
  const any = checks.length > 0 || f.statuses.length > 0 || f.runs.length > 0;
  const reported = new Set([...checks.map((c) => c.name), ...f.statuses.map((s) => s.context)]);
  const missing = [...required].filter((n) => !reported.has(n));
  // An expected check not created yet (AutoCraft CI starts after the PR opens) is still to come, not a check that never reports.
  for (const n of expected) if (!reported.has(n)) pending.push(`${n}: not started`);
  // A required check that never reported once everything else ended: named, so the car waits on the repo's checks.
  const settled = any && !pending.length && !approval.length;
  const unreported = settled && missing.length ? { unreported: missing } : {};
  const ended = settled && !missing.length;
  const first = failures.length ? failures.reduce((a, b) => (b.at < a.at ? b : a)) : null;
  if (first) return { state: "failed", first, why: `failed: ${failures.map((x) => x.job).join(", ")}`, ended, ...unreported };
  if (approval.length) return { state: "approval", first: null, why: `waiting for a maintainer's approval: ${approval.join(", ")}`, ended };
  if (!any) return { state: "none", first: null, why: "no check has reported", ended };
  if (pending.length) return { state: "pending", first: null, why: `not finished: ${pending.join(", ")}`, ended };
  if (missing.length) return { state: "pending", first: null, why: `a required check never reported: ${missing.join(", ")}`, ended, ...unreported };
  if (!succeeded) {
    const why = "no check succeeded (only skipped or neutral)";
    return { state: "failed", first: { runId: 0, job: why, at: now }, why, ended };
  }
  return { state: "green", first: null, why: null, ended };
}

/** The checks and statuses of a tip as the car's stored rows: required ones by the rules, optional ones by the repo's setting. Pure. */
export function carChecksOf(f: TipFacts, rules: TipRules): CarCheck[] {
  const runIds = new Set(latestRuns(f.runs).map((r) => r.id));
  const expected = new Set(rules.expected ?? []);
  const roleOf = (name: string): CarCheck["role"] => (expected.has(name) ? "required" : rules.optional(name) ? "optional" : rules.required?.has(name) ? "required" : "other");
  const out = new Map<string, CarCheck>();
  for (const c of f.checks) {
    // A check of a run a newer run replaced is not the tip's current check.
    if (c.name === MERGE_CHECK_NAME || (c.runId !== null && f.runs.some((r) => r.id === c.runId) && !runIds.has(c.runId))) continue;
    out.set(c.name, { name: c.name, role: roleOf(c.name), status: c.status || "queued", conclusion: c.conclusion, startedAt: c.startedAt ?? null, completedAt: c.status === "completed" ? c.at : null, url: c.url ?? null });
  }
  for (const s of f.statuses) {
    if (s.context === MERGE_CHECK_NAME || out.has(s.context)) continue;
    const done = s.state !== "pending";
    out.set(s.context, { name: s.context, role: roleOf(s.context), status: done ? "completed" : "in_progress", conclusion: done ? s.state : null, startedAt: s.createdAt ?? null, completedAt: done ? s.at : null, url: s.url ?? null });
  }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}

// ---- failing sets -----------------------------------------------------------------

/** A failing check whose log names nothing to compare: it is identified by its name and always counts as new. */
const uncomparable = (check: string): FailingTest => ({ id: `check:${check}`, check });
const bare = (k: string): string => (k.startsWith("test ") ? k.slice(5) : k);

/** The failing tests and locations of a head's parsed failed logs, per check; a check that cannot be compared stands as itself. */
export function failingOf(keys: Record<string, CheckFailures>): FailingTest[] {
  const out: FailingTest[] = [];
  for (const [check, c] of Object.entries(keys)) {
    if (c.passed) continue;
    const ids = new Set<string>(c.tests);
    for (const s of c.steps) for (const k of s.keys) ids.add(bare(k));
    if (c.bad || !ids.size) out.push(uncomparable(check));
    else for (const id of ids) out.push({ id, check });
  }
  return out;
}

// ---- the CI report bound ----------------------------------------------------------

/** Summary prefix of a car on whose PR no check reported (CORE_TIMERS "Car CI report bound"). */
export const SILENT_NOTE = "no check reported on the car's PR";

export type SilentVerdict = { kind: "wait"; until: string; note: string } | { kind: "rebuild"; note: string } | { kind: "fail"; note: string };

/**
 * A car whose reading is `none` (no check reported, no run waits for approval): it waits until twice the repo's CI time, at least
 * 30 minutes, after its PR opened; then it is rebuilt once, which opens a new PR and starts its CI again; a rebuilt car still silent
 * at its own bound fails as a failure with no culprit. Pure.
 */
export function silentCar(car: Pick<Car, "prAt" | "createdAt" | "silentRebuilt">, ciMs: number, now: Date): SilentVerdict {
  const bound = ciReportBoundMs(ciMs);
  const minutes = Math.round(bound / 60_000);
  const due = Date.parse(car.prAt ?? car.createdAt) + bound;
  if (now.getTime() < due) {
    const until = new Date(due).toISOString();
    return { kind: "wait", until, note: `${SILENT_NOTE} yet; the ${minutes}-minute bound ends at ${until.slice(11, 16)} UTC` };
  }
  return car.silentRebuilt
    ? { kind: "fail", note: `${SILENT_NOTE} within ${minutes} minutes, also after a rebuild` }
    : { kind: "rebuild", note: `${SILENT_NOTE} within ${minutes} minutes; rebuilt once to start its CI again` };
}

// ---- GitHub ------------------------------------------------------------------------

type RunJson = { id: number; name?: string | null; workflow_id?: number | null; event?: string; status?: string | null; conclusion?: string | null; head_sha?: string; created_at?: string; run_started_at?: string | null; updated_at?: string | null };
type CheckJson = { name?: string; head_sha?: string; status?: string; conclusion?: string | null; started_at?: string | null; completed_at?: string | null; details_url?: string | null; html_url?: string | null };
type JobJson = { name?: string; status?: string; conclusion?: string | null; completed_at?: string | null };

/** The jobs of a run are read while it goes on (to find a failed job before it ends) and when it did not pass. */
const readsJobs = (r: TipRun): boolean => !awaitsApproval(r) && (r.status !== "completed" || !PASSED.has(r.conclusion ?? ""));

/** `readHead`: reads a head's failed logs for its failing set (tests replace it). */
export type CarCiOptions = { log?: (line: string) => void; readHead?: HeadRead };

/** The GitHub CarCi. Every read and write goes through `deps.exec`; writes go through src/github/write.ts. Reads throw when GitHub cannot be read. */
export function githubCarCi(db: Db, deps: TrainDeps, o: CarCiOptions = {}): CarCi {
  const log = o.log ?? (() => {});
  const read = o.readHead ?? readHead;
  const w: Writer = { db, login: ACTOR, ...deps.writer };
  const now = () => deps.now();
  const at = () => now().toISOString();
  const runId = (repo: string) => `train-${repo}-${at().replace(/[-:]/g, "").slice(0, 15)}`;

  const json = async <T>(args: string[]): Promise<T> => {
    const r = await deps.exec("gh", args);
    if (r.code !== 0) throw new Error(`gh ${args[1] ?? ""}: ${oneLine(r.stderr || r.stdout || `exit code ${r.code}`)}`);
    return JSON.parse(r.stdout) as T;
  };

  /** Checks the default branch's rules and protection require, or null when neither could be read. */
  async function requiredOf(repo: string): Promise<Set<string> | null> {
    const memo = recalledRequired(repo);
    if (memo && now().getTime() - memo.at < REQUIRED_KEEP_MS) return memo.names;
    const branch = await branchOf(db, repo);
    let names: Set<string> | null = null;
    const r = await deps.exec("gh", ["api", `repos/${slugOf(repo)}/rules/branches/${branch}`]);
    if (r.code === 0) {
      try {
        type Rule = { type?: string; parameters?: { required_status_checks?: { context?: string }[] } };
        const list = JSON.parse(r.stdout) as Rule[];
        if (Array.isArray(list)) {
          names = new Set();
          for (const x of list) if (x.type === "required_status_checks") for (const c of x.parameters?.required_status_checks ?? []) if (c.context) names.add(c.context);
        }
      } catch { /* not read */ }
    }
    const p = await deps.exec("gh", ["api", `repos/${slugOf(repo)}/branches/${branch}/protection/required_status_checks`]);
    if (p.code === 0) {
      try {
        const v = JSON.parse(p.stdout) as { contexts?: string[]; checks?: { context?: string }[] };
        names ??= new Set();
        for (const c of v.contexts ?? []) names.add(c);
        for (const c of v.checks ?? []) if (c.context) names.add(c.context);
      } catch { /* not read */ }
    }
    rememberRequired(repo, now().getTime(), names);
    return names;
  }

  /** Everything GitHub reports on `sha`: its runs, check runs and statuses, and the jobs of the runs still going or not passed. */
  async function factsAt(repo: string, sha: string): Promise<TipFacts> {
    const slug = slugOf(repo);
    const runsReply = await json<{ workflow_runs?: RunJson[] }>(["api", `repos/${slug}/actions/runs?head_sha=${sha}&per_page=100`]);
    const checksReply = await json<{ check_runs?: CheckJson[] }>(["api", `repos/${slug}/commits/${sha}/check-runs?per_page=100&filter=latest`]);
    const statusReply = await json<{ statuses?: { context?: string; state?: string; created_at?: string | null; updated_at?: string | null; target_url?: string | null }[] }>(["api", `repos/${slug}/commits/${sha}/status`]);
    const runs: TipRun[] = (runsReply.workflow_runs ?? []).filter((r) => r.head_sha === sha).map((r) => ({
      id: r.id, name: r.name ?? "", key: `${r.workflow_id ?? r.name ?? r.id}/${r.event ?? ""}`, status: r.status ?? "", conclusion: r.conclusion ?? null,
      createdAt: r.created_at ?? "", startedAt: r.run_started_at ?? null, completedAt: r.status === "completed" ? r.updated_at ?? null : null,
    }));
    const checks: TipCheck[] = (checksReply.check_runs ?? []).filter((c) => !c.head_sha || c.head_sha === sha).map((c) => {
      const id = Number(/\/actions\/runs\/(\d+)/.exec(c.details_url ?? "")?.[1]);
      return { name: c.name ?? "?", status: c.status ?? "", conclusion: c.conclusion ?? null, at: c.completed_at ?? null, runId: id || null, startedAt: c.started_at ?? null, url: c.details_url ?? c.html_url ?? null };
    });
    const statuses: TipStatus[] = (statusReply.statuses ?? []).map((s) => ({ context: s.context ?? "?", state: s.state ?? "", at: s.updated_at ?? null, createdAt: s.created_at ?? null, url: s.target_url ?? null }));
    const jobs = new Map<number, TipJob[]>();
    for (const r of latestRuns(runs).filter(readsJobs)) {
      const reply = await json<{ jobs?: JobJson[] }>(["api", `repos/${slug}/actions/runs/${r.id}/jobs?per_page=100&filter=latest`]);
      jobs.set(r.id, (reply.jobs ?? []).map((j) => ({ name: j.name ?? "?", status: j.status ?? "", conclusion: j.conclusion ?? null, at: j.completed_at ?? null })));
    }
    return { sha, checks, statuses, runs, jobs };
  }

  async function judgeAt(repo: string, sha: string): Promise<{ facts: TipFacts; judged: TipJudgement; rules: TipRules }> {
    const facts = await factsAt(repo, sha);
    const [optional, required, ours] = await Promise.all([optionalChecks(db, repo), requiredOf(repo), ciRepos(db)]);
    const rules: TipRules = { optional: optionalMatcher(optional), required, expected: ours.has(repo) ? [CI_CHECK_NAME] : [] };
    return { facts, judged: judgeTip(facts, rules, at()), rules };
  }

  /** The repo-level grant for the car's writes: every member is in the merge queue at its car head (a person approved its merge). */
  async function carGrant(car: Car): Promise<GuardedRepo | null> {
    const rows = await loadItemRows(db, car.members.map((m) => ({ repo: car.repo, number: m.number })));
    const members = car.members.map((m) => ({ ok: rows.get(`${car.repo}#${m.number}`)?.mergeQueued?.head === m.head }));
    if (!members.length || !members.every((m) => m.ok)) return null;
    const g = await guardRepo(db, car.repo, "merge", "pipeline", undefined, { members });
    if ("refused" in g) { log(`  ${g.refused}`); return null; }
    return g;
  }
  /** Closing the car's own PR and cancelling its runs is cleanup: it passes whatever the switches say. */
  async function closeOwnGrant(repo: string): Promise<GuardedRepo | null> {
    const g = await guardRepo(db, repo, "close-own", "pipeline");
    if ("refused" in g) { log(`  ${g.refused}`); return null; }
    return g;
  }

  /** The car's AutoCraft CI run at its tip, in a repo whose CI AutoCraft runs: its integration PR is a head that CI runs on. */
  async function ownCiRun(car: Car): Promise<CiRunRow | null> {
    if (!car.pr || !(await ciRepos(db)).has(car.repo)) return null;
    const t = { repo: car.repo, number: car.pr.number, head: car.tip };
    return (await loadCiRunsAt(db, [t])).get(ciRunKey(t)) ?? null;
  }

  /** The car's AutoCraft CI run while its final check is not on GitHub (CarCiReading `ownCi`); decideFailure bounds the wait. */
  async function ownCiOf(car: Car): Promise<OwnCi | null> {
    const run = await ownCiRun(car);
    if (!run) return null;
    if (run.state === "active") return { state: "running", since: run.createdAt };
    if (run.posted === "completed" || run.posted === "skipped") return null;
    return { state: "ended", since: run.endedAt ?? run.createdAt, passed: run.conclusion === "success" };
  }

  const reading = (state: CarCiState, first: FirstFailure | null = null): CarCiReading => ({ state, runs: [], first, at: at(), ended: state === "green" || state === "failed" });

  /**
   * The check of a car in a repo with no CI: AutoCraft's build and test of its tip. Green once a build passed, or when the tip has no
   * build AutoCraft runs (no member had a check either). Pending while the build is queued or running; a build not finished within
   * CAR_BUILD_MAX_MS is queued again. A failed step fails the car with that step as its first failed job; a build-environment error
   * queues it again (at once, then after each CAR_BUILD_RETRY_MIN in turn) and fails the car after MAX_BUILD_TRIES.
   */
  async function tipBuild(car: Car): Promise<CarCiReading> {
    if (car.buildState === "passed" || car.buildState === "skipped") return reading("green");
    const task = car.taskId !== null ? await getTask(db, car.taskId) : null;
    if (car.buildState === "failed" && car.failedJob) return reading("failed", { runId: car.taskId ?? 0, job: car.failedJob, at: car.firstFailedAt ?? car.updatedAt });
    const row = await getBatch(db, car.id);
    const tries = row.build_tries ?? 0;
    const git = new BatchGit(deps.exec, deps.root, car.repo);
    if (!task) {
      if (!await git.haveCar({ id: car.id, commit_sha: car.tip, branch: car.branch, fork: car.fork })) return reading("pending");
    }
    const tc = await repoToolchain(db, car.repo);
    if (!task && !await hasKnownBuild(git, car.tip, tc.toolchain)) {
      await updateBatch(db, car.repo, car.id, at(), { build_state: "skipped" });
      return reading("green");
    }
    const queue = async (again: number | null): Promise<CarCiReading> => {
      try {
        const id = again !== null ? await cloneTask(db, again) : await createTask(db, {
          step: "merge-batch", repo: car.repo, headSha: car.tip, baseSha: car.root, requires: { os: "linux", toolchains: [tc.toolchain] },
          plan: buildTestPlanOf(tc), warm: { key: warmKeyOf(car.repo), role: "use" },
        });
        await updateBatch(db, car.repo, car.id, at(), { task_id: id, build_state: "pending", build_tries: again !== null ? tries + 1 : 1 });
        log(`  ${car.branch}: the repo has no CI; building and testing the car's tip in task #${id}`);
      } catch (e) {
        log(`  ${car.branch}: the build of the car's tip could not be queued: ${oneLine(String((e as Error).message ?? e), 120)}; waits`);
      }
      return reading("pending");
    };
    if (!task) return queue(null);
    if (!TERMINAL.includes(task.state)) {
      if (now().getTime() - Date.parse(task.queuedAt) <= CAR_BUILD_MAX_MS) return reading("pending");
      await cancelTasks(db, { ids: [task.id] }, ACTOR);
      return queue(task.id);
    }
    const out = outcomeOf(task);
    if (out.kind === "pass") {
      await updateBatch(db, car.repo, car.id, at(), { build_state: "passed" });
      return reading("green");
    }
    const failed = async (step: string): Promise<CarCiReading> => {
      const first = { runId: task.id, job: `${TIP_BUILD_JOB}: ${step}`, at: task.endedAt ?? at() };
      await updateBatch(db, car.repo, car.id, at(), { build_state: "failed" });
      await updateCars(db, car.repo, [{ id: car.id, at: at(), set: { firstFailedAt: car.firstFailedAt ?? first.at, failedJob: first.job } }]);
      return reading("failed", first);
    };
    if (out.kind === "fail") return failed(out.step);
    // A build-environment error says nothing about the PRs: the build runs again, then the car fails as a failure with no culprit.
    if (tries >= MAX_BUILD_TRIES) return failed(`${out.reason} (${tries} tries)`);
    const wait = tries <= 1 ? 0 : CAR_BUILD_RETRY_MIN[Math.min(tries - 2, CAR_BUILD_RETRY_MIN.length - 1)]! * 60_000;
    if (now().getTime() - Date.parse(row.updated_at) < wait) return reading("pending");
    return queue(task.id);
  }

  /**
   * Approves the fork runs GitHub holds on the car's PR (its members were reviewed at their car heads), unless GitHub refused the
   * identity. Returns what approveBatchRuns did, or null when it was not called.
   */
  async function approveRuns(car: Car): Promise<string | null> {
    if (!car.pr) return null;
    const stored = (await loadRunApprovals(db, [{ repo: car.repo, number: car.pr.number }])).get(`${car.repo}#${car.pr.number}@${car.tip}`);
    if (stored && RUNS_DENIED in stored.failed) return null;
    await markReread(db, car.repo, car.pr.number, car.tip, at());
    const did = await approveBatchRuns(db, { w, exec: deps.exec, live: liveOf(db, deps.querier) }, { repo: car.repo, number: car.pr.number, head: car.tip },
      car.members.map((m) => ({ number: m.number, head: m.head })));
    log(`  ${car.branch}: fork runs: ${did}`);
    return did;
  }

  /** Whether the car's runs were cancelled (or none was open); false when nothing could be asked of GitHub (no fork, no grant, refused). */
  async function cancel(car: Car): Promise<boolean> {
    if (car.buildState === "pending" && car.taskId !== null) await cancelTasks(db, { ids: [car.taskId] }, ACTOR);
    if (!car.fork) return false;
    const g = await closeOwnGrant(car.repo);
    if (!g) return false;
    const c = await ghCancelOwnRuns(w, g, deps.exec, { id: car.id, repo: car.repo, commit_sha: car.tip }, { run: runId(car.repo), batch: car.branch });
    if ("off" in c) { log(`  ${car.branch}: could not cancel its CI runs: ${oneLine(c.off.stderr || c.off.stdout)}`); return false; }
    if (!c.cancelled.length) return true;
    log(`  ${car.branch}: cancelled ${c.cancelled.length} CI run${c.cancelled.length === 1 ? "" : "s"} still going`);
    const known = (await loadCarRuns(db, car.repo, car.createdAt)).filter((r) => r.car === car.id && c.cancelled.includes(r.runId));
    await recordCarRuns(db, car.repo, car.id, known.map(({ car: _car, ...r }) => ({ ...r, cancelled: true })));
    return true;
  }

  return {
    async start(car) {
      const repo = car.repo;
      const run = runId(repo);
      // The push runs git in the cache: a cache that lost the tip (or was removed) can never push it, so nothing reaches GitHub.
      const git = new BatchGit(deps.exec, deps.root, repo);
      try {
        await git.init();
        if (!await git.hasCommit(car.tip)) return { ok: false, error: TIP_MISSING };
      } catch (e) {
        return { ok: false, error: oneLine(String((e as Error).message ?? e)) };
      }
      // Time passes between building and pushing: the members must still be open at their car heads.
      const checks = await refreshChecks(db, deps.querier, repo, car.members.map((m) => m.number));
      const live = car.members.filter((m) => checks.some((c) => c.number === m.number && c.state === "OPEN" && !c.is_draft && c.head_oid === m.head));
      if (live.length < car.members.length) return { ok: false, error: MEMBER_LEFT };
      const g = await carGrant(car);
      if (!g) return { ok: false, error: NOT_GRANTED };
      try {
        const who = await pipelineActor(db, repo, deps.exec, deps.bot);
        const fork = await forkOf(w, g, deps.exec, who.login, repo, { run });
        const push = await pushOwnBranch(w, g, git, "batch-push", { repo, remote: fork, branch: car.branch, sha: car.tip }, { run, fork });
        if (push.code !== 0) return { ok: false, error: `push failed: ${oneLine(push.stderr)}` };
        await updateCars(db, car.repo, [{ id: car.id, at: at(), set: { fork } }]);
        const base = await branchOf(db, repo);
        const below = car.below !== null ? (await loadCars(db, [car.below])).get(car.below) ?? null : null;
        const on = below ? `Builds on ${below.pr ? `[${repo}#${below.pr.number}](${below.pr.url})` : `\`${below.branch}\``}; lands after it.\n\n` : "";
        const links = car.members.map((m) => `- [${repo}#${m.number}](https://github.com/${slugOf(repo)}/pull/${m.number})`).join("\n");
        const body = `${on}Lands ${car.members.length} approved pull request${car.members.length === 1 ? "" : "s"} together. Each one is merged with its own commits.\n\n${links}\n`;
        // A crash after `gh pr create` leaves a PR for this branch: adopt it instead of failing on "already exists".
        const owner = fork.split("/")[0]!;
        const sel = await ownPrSelect(db, repo, [owner], base);
        const found = await deps.exec("gh", ["pr", "list", "--repo", slugOf(repo), "--state", "open", "--head", car.branch, "--json", sel.json, "--jq", sel.jq]);
        const existing = found.code === 0 ? found.stdout.trim().split("\n")[0] ?? "" : "";
        const pr = PR_URL.test(existing) ? { code: 0, stdout: existing, stderr: "" }
          : await ghOpenPr(w, g, deps.exec, "batch-pr", { repo, target: `${repo}:${car.branch}`, base, head: `${owner}:${car.branch}`, title: `Integration batch ${car.branch}`, body }, { by: "fixed" }, { run });
        const url = pr.stdout.trim().split("\n").pop() ?? "";
        const m = url.match(PR_URL);
        if (pr.code !== 0 || !m) return { ok: false, error: `the car's PR was not opened: ${oneLine(pr.stderr || pr.stdout)}` };
        const opened = { number: Number(m[1]), url };
        const prAt = at();
        const changed = await updateCars(db, car.repo, [{ id: car.id, at: prAt, set: { state: "open", pr: opened, prAt }, onlyIf: ["checking"] }]);
        if (!changed.length) {
          // Ended while the PR was being opened: close it again; one that stays open is kept on the row so the sweep closes it.
          const c = await closeOwnGrant(repo);
          const closed = c ? await ghClosePr(w, c, deps.exec, { repo, number: opened.number }, { by: "fixed" }, `Closing: ${CAR_ENDED}.`, { run, batch: car.branch }) : null;
          if (closed?.code !== 0) await updateCars(db, car.repo, [{ id: car.id, at: at(), set: { pr: opened } }]);
          return { ok: false, error: CAR_ENDED };
        }
        log(`  ${car.branch}: opened ${url}`);
        return { ok: true, pr: opened, fork, at: prAt };
      } catch (e) {
        return { ok: false, error: oneLine(String((e as Error).message ?? e)) };
      }
    },

    async read(car) {
      const { facts, judged, rules } = await judgeAt(car.repo, car.tip);
      if (judged.state === "none" && await repoHasNoCi(db, car.repo)) return tipBuild(car);
      const approved = judged.state === "approval" ? await approveRuns(car) : null;
      const runs: CarRun[] = facts.runs.map((r) => ({
        runId: r.id, workflow: r.name, createdAt: r.createdAt, startedAt: r.startedAt, completedAt: r.completedAt,
        conclusion: r.status === "completed" ? r.conclusion : null, cancelled: r.conclusion === "cancelled",
      }));
      await recordCarRuns(db, car.repo, car.id, runs);
      await recordCarChecks(db, car.repo, car.id, carChecksOf(facts, rules));
      const ids = latestRuns(facts.runs).map((r) => r.id).sort((a, b) => a - b);
      const set: CarPatch = {};
      if (ids.join() !== [...car.runIds].sort((a, b) => a - b).join()) set.runIds = ids;
      if (judged.first && car.firstFailedAt === null) { set.firstFailedAt = judged.first.at; set.failedJob = judged.first.job; }
      // A note about a check that did not report is true until one does: the first check that reports takes it off.
      if (judged.state !== "none" && !judged.unreported && (car.summary?.startsWith(SILENT_NOTE) || car.summary?.startsWith(UNREPORTED_NOTE))) set.summary = null;
      // Runs GitHub keeps at action_required after it stopped accepting their approval: a person acts, and the note says so until
      // the tip leaves `approval`.
      if (approved === STALE_RUNS_NOTE) { if (car.summary !== STALE_RUNS_NOTE) set.summary = STALE_RUNS_NOTE; }
      else if (judged.state !== "approval" && car.summary?.startsWith(STALE_RUNS_NOTE)) set.summary = null;
      if (Object.keys(set).length) await updateCars(db, car.repo, [{ id: car.id, at: at(), set }]);
      const own = judged.state === "failed" ? await ownCiOf(car) : null;
      return { state: judged.state, runs, first: judged.first, at: at(), ended: judged.ended, ...(judged.unreported ? { unreported: judged.unreported } : {}), ...(own ? { ownCi: own } : {}) };
    },

    async failing(car) {
      if (car.buildState === "failed") return [uncomparable(car.failedJob ?? TIP_BUILD_JOB)];
      const stored = await loadPrHeadFailures(db, car.repo, car.tip);
      // A read made before the last rerun describes the jobs the rerun replaced.
      const current = !car.ciRerunAt || (stored !== null && stored.readAt >= car.ciRerunAt);
      // The read is made at the first failed job: a check that failed after it ends the read's turn, once.
      const later = stored?.state === "read" && (await loadCarChecks(db, [car.id])).get(car.id)?.some((c) =>
        c.role !== "optional" && FAILED_RESULTS.has(c.conclusion ?? "") && !(c.name in stored.keys) && c.completedAt !== null && Date.parse(c.completedAt) > Date.parse(stored.readAt));
      if (stored?.state === "read" && current && !later) return failingOf(stored.keys);
      const r = await read(db, car.repo, car.tip);
      const stamp = at();
      if (r.kind === "failure") {
        const keys = headFailures(r.failure);
        await savePrHeadFailures(db, { repo: car.repo, headSha: car.tip, state: "read", keys, reason: null, readAt: stamp });
        return failingOf(keys);
      }
      if (stored?.state === "read" && current) return failingOf(stored.keys);
      // Only optional checks failed: nothing that counts. Any other skip (a status or a held run failed it) names no test to compare.
      if (r.kind === "skip") return /gate checks passed/.test(r.why) ? [] : [uncomparable(car.failedJob ?? "unknown")];
      const names = r.failure.checks.map((c) => c.name);
      const unreadable = (): FailingTest[] => (names.length ? names : [car.failedJob ?? "unknown"]).map(uncomparable);
      if (r.permanent) return unreadable();
      if (stored?.state !== "unread" || !current) {
        await savePrHeadFailures(db, { repo: car.repo, headSha: car.tip, state: "unread", keys: {}, reason: oneLine(r.why), readAt: stamp });
        return "unread";
      }
      // Logs still unread past the bound count as new failures, so a car never waits on them for good.
      return now().getTime() - Date.parse(stored.readAt) >= UNREAD_BOUND_MS ? unreadable() : "unread";
    },

    async rerunFailed(car, runIds): Promise<RerunStart> {
      const ownRun = await ownCiRun(car);
      const own = ownRun?.state === "ended" && ownRun.conclusion !== null && OWN_CI_RERUN.has(ownRun.conclusion) ? ownRun : null;
      // Nothing the train can rerun failed (a status, another app's check): no pass could start a rerun, so it is used.
      if (!runIds.length && !own && car.buildState !== "failed") {
        log(`  ${car.branch}: no failed run of its tip can be rerun`);
        return "used";
      }
      const stamp = at();
      // Recorded before the calls: one rerun per tip, also when this process dies in the middle of them. A rerun that starts or
      // counts as used ends the car's refusals, so the stamp clears their start.
      await updateCars(db, car.repo, [{ id: car.id, at: stamp, set: { ciReruns: car.ciReruns + 1, ciRerunAt: stamp, rerunRefusedAt: null, firstFailedAt: null, failedJob: null } }]);
      // A rerun surely not started for some run is no rerun of it: the stamp is taken back, so the next pass asks again (for every
      // failed run, also when others started). A request that may have gone out (no `sent: false`, no refusal, not the run read
      // before it) keeps the stamp, and the car waits for the rerun. A refusal GitHub keeps (FINAL_RERUN_REFUSAL) is the rerun used,
      // and so is a refusal that went on for RERUN_REFUSED_MAX_MS since the car's first refused try: a refusal that never clears (a
      // deleted run, a missing permission) must not hold the car for good. The bound counts from the first refusal, not the first
      // failure, so a car that waited on other things before its first try still gets its tries. The take-back records that first
      // refusal (the car's `rerunRefusedAt`, set to this try's stamp when the car had none) and restores the first failure.
      const refusedAt = car.rerunRefusedAt ?? stamp;
      const back = () => updateCars(db, car.repo, [{ id: car.id, at: at(), set: { ciReruns: car.ciReruns, ciRerunAt: car.ciRerunAt, rerunRefusedAt: refusedAt, firstFailedAt: car.firstFailedAt ?? stamp, failedJob: car.failedJob } }]);
      const expired = Date.parse(stamp) - Date.parse(refusedAt) >= RERUN_REFUSED_MAX_MS;
      if (car.buildState === "failed" && car.taskId !== null) {
        try {
          const id = await cloneTask(db, car.taskId);
          await updateBatch(db, car.repo, car.id, at(), { task_id: id, build_state: "pending", build_tries: 1 });
          log(`  ${car.branch}: the tip build failed; queued it again in task #${id}`);
          return "started";
        } catch (e) {
          log(`  ${car.branch}: the tip build could not be queued again: ${oneLine(String((e as Error).message ?? e), 120)}`);
          if (expired) return "used";
          await back();
          return "again";
        }
      }
      let started = 0, maybe = false, final = false, again = false, ownAgain = false;
      // AutoCraft's own CI runs again in its build pods (a database write, no GitHub grant); its fresh check replaces the failed one.
      if (own) {
        const r = await rerunCi(db, { repo: own.repo, number: own.number, head: own.head }, ACTOR, stamp);
        if ("refused" in r) { ownAgain = true; log(`  ${car.branch}: its ${CI_CHECK_NAME} run not rerun: ${r.refused}`); }
        else started++;
      }
      if (runIds.length) {
        const g = await carGrant(car);
        if (!g) again = true;
        else for (const id of runIds) {
          const r = await ghRerunMainFailed(w, g, deps.exec, { repo: car.repo, head: car.tip, runId: id }, { batch: car.branch });
          if (r.code === 0) { started++; continue; }
          const why = oneLine(r.stderr || r.stdout, 160);
          const unsent = r.sent === false || refusedWrite(why) || why.startsWith(`run ${id} not rerun:`);
          if (FINAL_RERUN_REFUSAL.test(why) && !rateLimited(why)) final = true;
          else if (!unsent) maybe = true;
          else again = true;
          log(`  ${car.branch}: run ${id} not rerun: ${why}`);
        }
      }
      // A refused AutoCraft CI rerun is asked again whatever the workflow runs did: a workflow rerun alone would let the car be
      // decided on an AutoCraft CI failure that never ran again.
      if (ownAgain && !expired) { await back(); return "again"; }
      if (again && !final && !maybe && !expired) { await back(); return "again"; }
      return started > 0 || maybe ? "started" : "used";
    },

    cancel,

    async close(car, reason) {
      if (car.pr) {
        const g = await closeOwnGrant(car.repo);
        if (g) {
          const r = await ghClosePr(w, g, deps.exec, { repo: car.repo, number: car.pr.number }, { by: "fixed" }, `Closing: ${reason}`, { run: runId(car.repo), batch: car.branch });
          if (r.code !== 0) log(`  ${car.branch}: could not close the car's PR: ${oneLine(r.stderr)}`);
        }
      }
      await cancel(car);
    },

    async tipGreen(repo, sha): Promise<TipGreen> {
      const { judged } = await judgeAt(repo, sha);
      if (judged.state === "green") return { green: true };
      if (judged.state === "none" && await repoHasNoCi(db, repo)) {
        // A repo with no CI: only a car tip whose build passed (or that has no build AutoCraft runs) is green.
        if (await tipBuildPassed(db, repo, sha)) return { green: true };
        return { green: false, why: "the repo has no CI and AutoCraft's build of this commit has not passed", pending: true };
      }
      return { green: false, why: judged.why ?? judged.state, pending: judged.state === "pending" || judged.state === "none" || judged.state === "approval" };
    },
  };
}
