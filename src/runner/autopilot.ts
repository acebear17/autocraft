// The pipeline switch and the autopilot behind it. The autopilot queues the support work that runs on its own: classification,
// priority and rank, embeddings, duplicates, labels, PR status comments, the nightly checks and the self-evaluation. Item work
// (reviews, fixes, merges) is the item core's (src/item, src/task, src/effects), whose jobs src/runner/core-schedule.ts queues.
//
// With the switch on, the runner looks for work whenever a content topic changed, a job finished or a wait it found ended (a
// 5-minute timer is only a fallback), and queues one job per lane that has work, no job of its own queued or running, and an
// item limit left for the day. A job that handled nothing is not queued again until the input it saw changes (its
// fingerprint); a failed job is retried after a short, growing backoff. A failure in one lane does not stop the others.
// Turned off, no new jobs are queued and running jobs finish.
import { MERGE_PER_DAY } from "../merge/day-limit.ts";
import { PR_STATUS_PER_DAY, PR_STATUS_STEP } from "../prstatus/limit.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import type { PipelineState, StageLimit } from "../../web/src/api/types.ts";
import { TOPICS } from "../db/live.ts";
import { budgetLine, PACE_MAX_WAIT_MS, pipelineWriteWaits } from "../github/write.ts";
import { defaultPerDay, lanesInOrder, limitSteps, RETRY_DEADLINE_MIN_MS, zeroOnlySteps } from "../stages/registry.ts";
import { EVAL_EVERY_MS, evalRepo } from "../eval/schedule.ts";
import { GROOM_MAX_FAILURES, GROOM_SWEEP_MS } from "../groom/schedule.ts";
import { loadGroomDue } from "../data/groom/index.ts";
import { checkRequest, JobError, now } from "./jobs.ts";
import { jobFailureDependency, progressThisRun, RETRY_TRIES_MAX, retryVerdict } from "./retry-on.ts";
import { codeChangedAt, coreHealthOf, loadCoreHealth } from "./core-health.ts";
import type { InfraLayer } from "../task/contract.ts";
import { NO_TAKER_SKIP, PACED_SKIP, pacedUntil, UNITS_RAN } from "./leases.ts";
import { jobBlock, stepParallel, untakenTest, wantOf, type Active, type UntakenTest } from "./concurrency.ts";
import { jevRateLimit, jevRateLimitedUntil, jevRateLimitLine, jevUsable } from "../agents/jev.ts";
import { loadSteps, type Params, type StepDef } from "./steps.ts";
import { scopeRepos, type ScopeFor } from "./scope.ts";
import { dropJobCalls } from "./lifecycle.ts";
import { ackDeadlines, addAudit, freshConfig, loadLiveConfig, loadStageLimits, readSettingsSnapshot, resetLimitCounts, saveSettings, setStageLimit, switchesChanged, withSettingsSnapshot, limitsSignature } from "../data/control/index.ts";
import { enqueueJobs, jobsWrite, loadCrashHold, loadDeadlineStops, loadLastJobPerStep, loadLaneInputs, loadLaneState, markCancelQueued, removeLaneState, saveLaneState, type DeadlineStop, type EndedJob, type LaneInputs, type LaneStatePut } from "../data/jobs/index.ts";
import { loadTakerSignature } from "../data/runners/index.ts";
import { trackedNames } from "../repos.ts";
import { refreshOutsideHolds } from "../outside.ts";
import { loadTriage, triageRefusal } from "../triage/select.ts";
import type { Db } from "../db/index.ts";
import { atomically, retryRows } from "../db/rows.ts";
import { metered, noteUnits } from "../db/path-meter.ts";
import type { StatRow } from "../data/jobs/index.ts";

/** Fallback only: the planner normally runs on a content change, a finished job or a wait coming due. */
export const PLAN_EVERY_MS = 5 * 60_000;
export const AUTOPILOT_USER = "pipeline";

export const KEY_ENABLED = "pipeline_enabled";
/** Who changed the pipeline switch last, and when. */
export const KEY_BY = "pipeline_changed_by", KEY_AT = "pipeline_changed_at";
/** The value of KEY_ENABLED while the pipeline drains: no new jobs, the writes of running ones go through. */
const PIPELINE_DRAIN = "drain";
/** Names of the planner marks in lane_state. */
const MARK_PLANNED_AT = "planned_at", MARK_SEQS_SEEN = "seqs_seen", MARK_WAKE_AT = "wake_at", MARK_STATUS = "status";

/** A doubling series from 1 minute, at most 30: the planner's retry of its own failed pass (src/runner/runner.ts). Failed jobs wait on src/runner/retry-on.ts. */
const FAIL_BACKOFF_MS = 60_000, FAIL_BACKOFF_MAX_MS = 30 * 60_000;
export const failureDelayMs = (failures: number): number => Math.min(FAIL_BACKOFF_MAX_MS, FAIL_BACKOFF_MS * 2 ** Math.max(0, failures - 1));

// ---- lanes ---------------------------------------------------------------------

/** One job the autopilot may queue; `params` leaves out `limit`, which the planner sets. */
export type Candidate = {
  step: string; params: Params;
  /** Polls an external system: it may run again on unchanged inputs. */
  poll?: boolean;
  /**
   * The candidate's own input, for a lane whose topics cannot tell its repos apart: it goes in the fingerprint (fingerprintOf), so a job
   * that handled nothing is not queued again for this candidate until it changes.
   */
  input?: string;
  /**
   * The lane's last say, asked only once the candidate passed every gate, in candidate order: false leaves it out. A lane that shares
   * an allowance among its candidates spends it here, so a candidate the gates hold back takes none of it.
   */
  admit?: () => boolean;
};
/** A lane of support work. `detect` lists the jobs that have work, best first. */
export type Lane = {
  name: string;
  /** Every step the lane may queue. When none of them can start (busy, paused, limit reached), the lane is not detected at all. */
  steps?: string[];
  /** What a repo must be in scope for to get the lane's jobs (`work`: its switch is on, when omitted). */
  scope?: ScopeFor;
  /** The change topics the lane's input lives in (default: INPUT_TOPICS). A job that handled nothing is not queued again while these and `extra` are unchanged. */
  topics?: string[];
  /** Input that no topic reports, e.g. the hour of a schedule. */
  extra?: (db: Db) => Promise<string>;
  /** Least time between two of the lane's jobs: for cheap recomputes whose input moves in bursts (a sync writes in several transactions). */
  minGapMs?: number;
  detect: (db: Db, ctx: PlanCtx) => Promise<Candidate[]>;
};

/** What every lane's detect shares, resolved once per planner pass. */
export type PlanCtx = {
  /** The tracked repos in scope for work (switch on), in name order. */
  tracked: string[];
  /** The tracked repos in scope for each kind of work, read on first use. */
  scopes: Map<ScopeFor, Promise<string[]>>;
  /** Times (ms) at which something the lanes wait for becomes due; the planner wakes at the earliest. */
  wake: number[];
  /** Why a step waits on an outside system, keyed by step; shown on the Pipeline page. */
  notes: Record<string, string>;
};

const reposFor = (db: Db, ctx: PlanCtx, what: ScopeFor): Promise<string[]> => {
  let r = ctx.scopes.get(what);
  if (!r) ctx.scopes.set(what, (r = scopeRepos(db, { for: what }).then((s) => [...s].sort())));
  return r;
};

export async function planCtx(db: Db): Promise<PlanCtx> {
  const ctx: PlanCtx = { tracked: [], scopes: new Map(), wake: [], notes: {} };
  // The outside-author holds first: the lanes' scope condition reads them (src/data/control/started.ts), and their refresh trips
  // the outside-surge breaker the item core reads as a pause.
  try {
    const outside = await refreshOutsideHolds(db, Date.now());
    if (outside.wakeAt !== null) ctx.wake.push(outside.wakeAt);
  } catch (e) {
    console.error(`autopilot: outside-author holds: ${(e as Error).message}`);
  }
  ctx.tracked = await reposFor(db, ctx, "work");
  return ctx;
}

/** The old core's topics (src/data/frozen/triggers.ts) and its planner's inputs: no lane reads them, so they call for no pass. */
const FROZEN_TOPICS = ["workflows", "workflow-events", "preapprovals", "actions", "conversations", "fixes", "verify", "postmerge", "plan-inputs", "plans", "auto-stops"];

/**
 * Topics whose changes call for a pass: content the lanes read. Job logs, usage, agent runs, sandbox environments and tasks, audit entries,
 * the limits topic (its tables are already read through the jobs topic), the item core's own tables and the frozen topics do not.
 */
export const INPUT_TOPICS = TOPICS.filter((t) => !FROZEN_TOPICS.includes(t) && !["jobs", "usage", "agents", "envs", "tasks", "workspaces", "access", "github", "trace", "limits", "security", "discord", "discord-links", "discord-verify", "downloads", "build-features", "pr-builds", "nightly", "remote-helpers", "remote-queue", "remote-room", "remote-calls", "rank-inputs", "job-ends", "task-ends", "statement-sources", "chat", "prompts", "core", "live-transcripts"].includes(t));

/**
 * Topics that make the planner due. Ended jobs and returned leases let held-back work start, but are no new input to a lane whose job
 * handled nothing; nor is a build feature's switch, which is planned at once. A sync run's own rows make nothing due: what a sync
 * changed moves the topics of the tables it wrote.
 */
export const DUE_TOPICS = [...INPUT_TOPICS.filter((t) => t !== "sync"), "job-ends", "task-ends", "build-features"];

const hhmm = (ms: number): string => `${new Date(ms).toISOString().slice(11, 16)} UTC`;
const repoOf = (c: { params: Params }): string | null => (typeof c.params.repo === "string" ? c.params.repo : null);

/** The repos whose GitHub write budget has room now; the others push a wake time and a note for `step`. */
async function withWriteRoom(db: Db, ctx: PlanCtx, step: string, action: string, repos: string[], read?: Map<string, number>): Promise<string[]> {
  const t = Date.now();
  // `read`: the waits of a superset of `repos`, read beside the lane's other reads.
  const waits = read ?? await pipelineWriteWaits(db, action, repos, t);
  return repos.filter((repo) => {
    const wait = waits.get(repo);
    if (wait === undefined) return false;
    if (wait <= PACE_MAX_WAIT_MS) return true;
    ctx.wake.push(t + wait);
    ctx.notes[step] ??= `The GitHub write budget for ${repo} is used up until ${hhmm(t + wait)}`;
    return false;
  });
}

/** One job of `step` while some repo is in the lane's scope: the step itself finds the items it is due for. */
const oneJob = (step: string) => async (_db: Db, ctx: PlanCtx): Promise<Candidate[]> => (ctx.tracked.length ? [{ step, params: {} }] : []);

/**
 * The lane's Jev rate-limit wait (src/agents/jev.ts), for the lanes whose jobs hold their Jev calls while it runs. The recorded wait
 * is part of the lane's input (`jevWaitExtra`), so a job that ended idle for the wait is queued again once it is over, and no job
 * is queued while it runs: the planner wakes when it ends.
 */
const jevWaitExtra = async (db: Db): Promise<string> => (await jevRateLimit(db))?.until ?? "";
const oneJobAfterJevWait = (step: string) => async (db: Db, ctx: PlanCtx): Promise<Candidate[]> => {
  const until = await jevRateLimitedUntil(db);
  if (until !== null && await jevUsable(db)) {
    ctx.wake.push(until);
    ctx.notes[step] ??= jevRateLimitLine(until);
    return [];
  }
  return await oneJob(step)(db, ctx);
};

/** The code of each lane, keyed by name. Names, steps and order come from the stage registry. */
const LANE_CODE: Omit<Lane, "steps">[] = [
  { name: "classify", extra: jevWaitExtra, detect: oneJobAfterJevWait("classify-new") },
  { name: "priority", extra: jevWaitExtra, detect: oneJobAfterJevWait("prioritize") },
  {
    // Work score from the stored priority, size, type and security flag; no model. The rank-inputs topic is its work test:
    // it moves only when something runRank reads changed (the lane's own output is not in it).
    name: "rank",
    topics: ["rank-inputs"],
    minGapMs: 60_000,
    detect: async () => [{ step: "rank", params: {} }],
  },
  { name: "embed", detect: oneJob("embed") },
  { name: "dupes", detect: oneJob("dupes") },
  { name: "dupes-compare", detect: oneJob("dupes-compare") },
  {
    name: "labels",
    // Global topic counters move with any change on any repo, so they cannot be this lane's idle test: a repo whose due item a job
    // could not label (no node id, a failed mutation) would get a new idle job after every unrelated change. Each repo's candidate
    // carries its own input instead, its due items and the classification run; the clock reading retries such items now and then.
    topics: [],
    extra: async () => String(Math.floor(Date.now() / (4 * 3_600_000))),
    detect: async (db, ctx) => {
      // Only repos with an item due for labels.
      if (!ctx.tracked.length) return [];
      // loadTriage with the pipeline's refusal check, without the ordering triageDue reads items for.
      const due = new Map<string, { run: string | null; items: [number, string[], string | null][]; person: number; auto: number }>();
      const { labelRoom } = await import("../labels/github.ts");
      const [triage, waits, { room, next }, { inputs }] = await db.together(() => Promise.all([loadTriage(db), pipelineWriteWaits(db, "labels-apply", ctx.tracked), labelRoom(db), readsOf(db)]));
      for (const { facts, actions } of triage) {
        for (const a of actions) {
          if (a.kind !== "label" || triageRefusal(facts, a, "pipeline") !== null) continue;
          const add = Array.isArray(a.params?.add) ? (a.params.add as unknown[]).map(String) : [];
          const d = due.get(facts.repo) ?? due.set(facts.repo, { run: facts.run, items: [], person: 0, auto: 0 }).get(facts.repo)!;
          d.items.push([facts.number, add, facts.updatedAt]);
          if (facts.person) d.person++;
          else d.auto++;
        }
      }
      // Label pacing (registry LABEL_AUTO_PER_HOUR): the hour's room goes to the repos in the order their jobs run (one at a time,
      // mutex "labels"), after what the queued and running labels jobs will spend of it: each labels its repo's due items, a person's
      // at once and the rest while room is left, and every label written counts. A repo with only items no person started gets a job
      // only while room is left for it, so no job starts that finds the room spent; the rest wait for the next hour, whose start is
      // part of the input while items wait, and the planner wakes then. Only tracked repos whose write budget has room take part.
      const jobRepos = await withWriteRoom(db, ctx, "labels-apply", "labels-apply", ctx.tracked.filter((repo) => due.has(repo)), waits);
      let left = room;
      for (const j of inputs.live) if (j.step === "labels-apply" && j.repo !== null && due.has(j.repo)) left -= due.get(j.repo)!.person + due.get(j.repo)!.auto;
      const auto = jobRepos.reduce((n, repo) => n + due.get(repo)!.auto, 0);
      const capped = room < auto;
      if (capped) {
        ctx.wake.push(next);
        ctx.notes["labels-apply"] ??= `Label pacing: ${auto - room} labels on items no person started wait for the hourly cap until ${hhmm(next)}`;
      }
      return jobRepos.map((repo) => {
        const d = due.get(repo)!;
        const input = JSON.stringify({ run: d.run, items: [...d.items].sort((x, y) => x[0] - y[0]), ...(capped ? { hour: next } : {}) });
        const admit = (): boolean => {
          if (!d.person && left <= 0) {
            ctx.wake.push(next);
            ctx.notes["labels-apply"] ??= `Label pacing: the hour's room goes to the labels jobs queued or running; the rest wait until they end or ${hhmm(next)}`;
            return false;
          }
          left -= d.person + d.auto;
          return true;
        };
        return { step: "labels-apply", params: { repo }, input, admit };
      });
    },
  },
  {
    // The grooming of AutoCraft's own issues: a repo whose default branch got a merge no grooming run saw, that has a reference
    // not checked yet, or whose daily sweep of the timelines is due. A sweep's due time moves with the clock.
    name: "groom",
    extra: async () => String(Math.floor(Date.now() / 3_600_000)),
    detect: async (db, ctx) => {
      if (!ctx.tracked.length) return [];
      const [{ marks, merged, due }, waits] = await db.together(() => Promise.all([loadGroomDue(db, ctx.tracked, GROOM_MAX_FAILURES), pipelineWriteWaits(db, "groom-comment", ctx.tracked)]));
      const t = Date.now();
      const sweeps = new Set<string>(), repos: string[] = [];
      for (const repo of ctx.tracked) {
        const swept = marks.get(repo)?.sweptAt;
        const next = swept ? Date.parse(swept) + GROOM_SWEEP_MS : 0;
        if (next <= t) sweeps.add(repo); else ctx.wake.push(next);
        if (sweeps.has(repo) || merged.has(repo) || due.has(repo)) repos.push(repo);
      }
      return (await withWriteRoom(db, ctx, "groom", "groom-comment", repos, waits)).map((repo) => ({ step: "groom", params: { repo, sweep: sweeps.has(repo) ? "yes" : "no" } }));
    },
  },
  {
    // The hourly self-evaluation of AutoCraft's own records, while the setting eval_repo names a tracked repo (also one whose switch is off).
    // An eval that ended at the crash limit (RUNNER_CRASH_LIMIT) would fail the same way each hour: none is queued until an operator
    // acknowledges its warning (ackDeadline) or a later eval succeeds (loadCrashHold).
    name: "eval",
    topics: [],
    scope: "cleanup",
    // The hour moves with the clock, not with a change in the data.
    extra: async (db) => ((await evalRepo(db)) ? String(Math.floor(Date.now() / 300_000)) : ""),
    detect: async (db, ctx) => {
      const repo = await evalRepo(db);
      if (!repo) return [];
      const [held, lastPerStep] = await db.together(() => Promise.all([loadCrashHold(db, "eval"), loadLastJobPerStep(db, ["eval"])]));
      if (held !== null) {
        ctx.notes.eval = `eval job ${held} hit the runner's crash limit; no eval is queued until an operator acknowledges its warning`;
        return [];
      }
      const last = lastPerStep.get("eval");
      const due = last ? Date.parse(last.requested_at) + EVAL_EVERY_MS : 0;
      if (due > Date.now()) { ctx.wake.push(due); return []; }
      return [{ step: "eval", params: { repo } }];
    },
  },
];

export const LANES: Lane[] = buildLanes(LANE_CODE);

/** Every registry lane needs its code and every code entry a registry lane; a mismatch is a programming error. */
export function buildLanes(code: Omit<Lane, "steps">[]): Lane[] {
  const reg = lanesInOrder();
  const names = new Set(reg.map((l) => l.name));
  const missing = reg.filter((l) => !code.some((c) => c.name === l.name)).map((l) => l.name);
  const extra = code.filter((c) => !names.has(c.name)).map((c) => c.name);
  if (missing.length || extra.length) throw new Error(`autopilot lanes and the stage registry differ: no detect for [${missing}], no registry lane for [${extra}]`);
  return reg.map((l) => ({ ...code.find((c) => c.name === l.name)!, steps: l.steps }));
}

// ---- reads of one pass -----------------------------------------------------------

type JobEnd = { id: number; endedAt: string; state: string; items: number | null; acted: number | null; lease_skips: number | null; lease_skip_keys: string | null };

/** Job and limit reads of one planner pass, loaded once. applyProposals re-checks blocks and limits with fresh reads. */
type Reads = { inputs: LaneInputs; limits: Map<string, LimitRow> };
type PassReads = {
  db: Db; reads: Reads;
  /** The Task Runner signature (takersOf). */
  takers?: string;
  /** The lanes' `extra` readings, by function. */
  extras: Map<NonNullable<Lane["extra"]>, Promise<string>>;
};
const passScope = new AsyncLocalStorage<PassReads>();
const passOf = (db: Db): PassReads | null => { const p = passScope.getStore(); return p?.db === db ? p : null; };

async function loadReads(db: Db, ms: number): Promise<Reads> {
  const [inputs, limits] = await db.together(() => Promise.all([loadLaneInputs(db, ms), loadStageLimits(db, DEFAULT_PER_DAY)]));
  return { inputs, limits };
}

/** The pass's reads, or a fresh load for a caller outside a pass. */
const readsOf = async (db: Db, ms: number = Date.now()): Promise<Reads> => passOf(db)?.reads ?? await loadReads(db, ms);

async function withPassReads<T>(db: Db, r: Pick<PassReads, "reads"> & Partial<PassReads>, fn: () => Promise<T>): Promise<T> {
  if (passOf(db)) return await fn();
  return await passScope.run({ extras: new Map(), ...r, db }, fn);
}

/** The Task Runners that could take calls (loadTakerSignature). Work a job left for want of a taker waits on it. */
const takersOf = async (db: Db): Promise<string> => passOf(db)?.takers ?? await loadTakerSignature(db, Date.now());

/** The lane's input that no topic reports, read once per pass (several lanes share a reading). */
const extraOf = async (db: Db, extra: Lane["extra"]): Promise<string> => {
  const pass = passOf(db);
  if (!extra || !pass) return await extra?.(db) ?? "";
  let r = pass.extras.get(extra);
  if (!r) {
    pass.extras.set(extra, (r = extra(db)));
    void r.catch(() => pass.extras.delete(extra));
  }
  return await r;
};

/** The newest ended autopilot job of the step (and repo; any repo when null). */
async function lastJobEnd(db: Db, step: string, repo: string | null): Promise<JobEnd | undefined> {
  let best: EndedJob | undefined;
  for (const e of (await readsOf(db)).inputs.ends) {
    if (e.step !== step || e.requested_by !== AUTOPILOT_USER || e.lane_number !== null || (repo !== null && e.repo !== repo)) continue;
    if (!best || e.id > best.id) best = e;
  }
  return best && { id: best.id, endedAt: best.ended_at!, state: best.state, items: best.items, acted: best.acted, lease_skips: best.lease_skips, lease_skip_keys: best.lease_skip_keys };
}

/** A job that changed nothing: it handled no items and made no other progress. */
const wasIdle = (j: { items: number | null; acted: number | null }): boolean => !j.items && !j.acted;

// ---- fingerprints ----------------------------------------------------------------

/**
 * What the lane's input looked like: the step, its repo, the counters of the topics it reads, its extra reading, a digest of the
 * candidate's own input (Candidate.input; only when it has one, so other lanes' fingerprints stay as they were) and the Task Runners.
 */
export async function fingerprintOf(db: Db, lane: Pick<Lane, "topics" | "extra">, step: string, params: Params, seqs?: Record<string, number>, input?: string): Promise<string> {
  const repo = typeof params.repo === "string" ? params.repo : "";
  if (seqs === undefined) seqs = await db.seqs();
  const topics = lane.topics ?? INPUT_TOPICS;
  const own = input === undefined ? [] : [createHash("sha256").update(input).digest("hex").slice(0, 16)];
  return [step, repo, ...topics.map((t) => seqs[t] ?? 0), await extraOf(db, lane.extra), ...own, await takersOf(db)].join("|");
}

async function fpRecord(db: Db, step: string, repo: string | null): Promise<{ job: number | null; fp: string } | null> {
  return (await readsOf(db)).inputs.fps.get(`${step}|${repo ?? ""}`) ?? null;
}

/**
 * A job that acted on nothing and whose every handled item was skipped for want of a taker: it did nothing either, so like an idle
 * job it runs again only once its input or the Task Runners change.
 */
function onlyUntaken(j: { items: number | null; acted: number | null; lease_skips: number | null; lease_skip_keys: string | null }): boolean {
  if (j.acted || !j.lease_skips || (j.items ?? 0) > j.lease_skips || !j.lease_skip_keys) return false;
  try {
    const keys = (JSON.parse(j.lease_skip_keys) as string[]).filter((k) => !k.startsWith(UNITS_RAN));
    return keys.length > 0 && keys.every((k) => k.startsWith(NO_TAKER_SKIP));
  } catch { return false; }
}

/** The lease keys among a job's skip keys: null for a job from before the keys were recorded. */
function leaseSkipKeys(keys: string | null): string[] | null {
  if (!keys) return null;
  try { return (JSON.parse(keys) as string[]).filter((k) => !k.startsWith(NO_TAKER_SKIP) && !k.startsWith(UNITS_RAN) && !k.startsWith(PACED_SKIP)); } catch { return null; }
}

/** True when a running job holds a lease on one of the keys a job skipped (a job from before the keys were recorded: on any lease). */
async function skippedLeaseHeld(db: Db, keys: string[] | null): Promise<boolean> {
  const held = (await readsOf(db)).inputs.heldLeaseKeys;
  return keys === null ? held.size > 0 : keys.some((k) => held.has(k));
}

/** True when a job's pool units ran to an end other than a skip for want of a taker (UNITS_RAN). */
function unitsRan(keys: string | null): boolean {
  try { return (JSON.parse(keys ?? "[]") as string[]).some((k) => k.startsWith(UNITS_RAN)); } catch { return true; }
}

/** The part of a fingerprint (fingerprintOf) that decides whether work left for want of a taker can run now: step, repo, extra reading, the candidate's own input and takers. */
function takerPartOf(fp: string, topics: readonly string[]): string | null {
  const parts = fp.split("|");
  if (parts.length < topics.length + 4) return null;
  return [parts[0], parts[1], ...parts.slice(2 + topics.length)].join("|");
}

/**
 * Why the step is not queued again, or null: the last autopilot job of the step (and repo) handled nothing and saw the input `fp` still
 * describes. A job without items that only left work no Task Runner takes waits for the takers, not for the rest of its input.
 */
async function unchangedSinceIdle(db: Db, step: string, repo: string | null, fp: string, topics: readonly string[]): Promise<string | null> {
  const last = await lastJobEnd(db, step, repo);
  const onlyLeft = !!last && onlyUntaken(last);
  if (!last || last.state !== "done" || !(wasIdle(last) || onlyLeft)) return null;
  // A job that skipped items another job was working retries once no running job holds a lease on any of them.
  const leaseKeys = leaseSkipKeys(last.lease_skip_keys);
  if (last.lease_skips && leaseKeys?.length !== 0 && !await skippedLeaseHeld(db, leaseKeys)) return null;
  const rec = await fpRecord(db, step, repo);
  if (!rec || rec.job !== last.id) return null;
  const parked = onlyLeft && wasIdle(last) && !unitsRan(last.lease_skip_keys);
  if (parked ? (takerPartOf(fp, topics) ?? fp) !== (takerPartOf(rec.fp, topics) ?? rec.fp) : rec.fp !== fp) return null;
  return parked ? "no Task Runner takes the work it left; it runs again when a Task Runner can take it" : "nothing to do: its input has not changed since the last run";
}

// ---- limits and usage ----------------------------------------------------------

export const dayStart = (ms: number = Date.now()): string => `${new Date(ms).toISOString().slice(0, 10)}T00:00:00.000Z`;
const nextUtcMidnight = (ms: number): number => Date.parse(dayStart(ms)) + 86_400_000;

type LimitRow = { step: string; perDay: number | null };

/**
 * Limits the item core owns, not a step's own (no job of a step counts toward them): the merge limit its facts read
 * (src/item/facts.ts), which shares its name with the core's `merge` step, and the first status comments of a day
 * (src/prstatus/write.ts). Their label comes before any step's title.
 */
export const CORE_LIMITS: readonly { step: string; label: string; perDay: number }[] = [
  { step: "merge", label: "Merge", perDay: MERGE_PER_DAY },
  { step: PR_STATUS_STEP, label: "PR status comments", perDay: PR_STATUS_PER_DAY },
];

/** Daily limits that apply until an operator sets one. */
export const DEFAULT_PER_DAY: Record<string, number> = { ...defaultPerDay(), ...Object.fromEntries(CORE_LIMITS.map((l) => [l.step, l.perDay])) };

export const limitRow = async (db: Db, step: string): Promise<LimitRow> =>
  (await readsOf(db)).limits.get(step) ?? { step, perDay: DEFAULT_PER_DAY[step] ?? null };

/** Items handled by the step's jobs that started today (UTC) and after the operator's last reset of its count. */
export async function usageToday(db: Db, step: string, ms: number = Date.now()): Promise<number> {
  return (await readsOf(db, ms)).inputs.usedToday.get(step) ?? 0;
}

/**
 * The part of its `limit` that each queued or running job of the step has not used yet: the day's limit keeps it for them.
 * A queued job that waits for a Task Runner (untakenTest) keeps none.
 */
export async function reservedByJobs(db: Db, step: string, untaken?: UntakenTest): Promise<number> {
  let n = 0;
  for (const r of (await readsOf(db)).inputs.live) {
    if (r.step !== step) continue;
    if (r.state === "queued" && await (untaken ??= await untakenTest(db))({ step, repo: r.repo, params: r.params })) continue;
    let limit: unknown;
    try { limit = (JSON.parse(r.params) as { limit?: unknown }).limit; } catch { continue; }
    if (typeof limit === "number") n += Math.max(0, limit - (r.items ?? 0));
  }
  return n;
}

/** The `limit` a job of the step may get (undefined when the step has none), or null when the day's limit leaves less than the step's minimum. `wanted` is a limit asked for (default: the step's). */
export async function jobLimit(db: Db, step: StepDef, ms: number = Date.now(), wanted?: number, untaken?: UntakenTest): Promise<{ limit?: number } | null> {
  const lp = step.params.find((p) => p.name === "limit" && p.kind === "int");
  if (!lp || lp.kind !== "int") return {};
  const perDay = (await limitRow(db, step.name)).perDay;
  const limit = Math.min(wanted ?? lp.default ?? lp.max, lp.max, perDay === null ? Infinity : perDay - await usageToday(db, step.name, ms) - await reservedByJobs(db, step.name, untaken));
  return limit < lp.min ? null : { limit };
}

/**
 * Why a command-line run of the step cannot start now, or null: a job of the step for the same repo is queued or running, the
 * step already works its most repos, a running job holds the step's mutex, the daily limit, a pause.
 */
export async function cliGate(db: Db, step: { name: string }, steps: Map<string, StepDef>, params: Params = {}, ms: number = Date.now()): Promise<string | null> {
  const busy = await jobBlock(db, steps, wantOf(step.name, params), { mutex: true });
  if (busy) return busy;
  return await pauseReason(db, step.name, ms, { backoff: false });
}

/** The least wait after a job stopped at its deadline that saved nothing (src/runner/retry-on.ts). */
export const DEADLINE_BACKOFF_MS = RETRY_DEADLINE_MIN_MS;
/** How recently a repo's job of a step must have run for a success there to keep the whole step out of its failure backoff. */
const STEP_LIVE_MS = 3600_000;

/** A step's failure wait: `until` null waits only for the change `waitsFor` names. */
export type FailureWait = { until: number | null; failures: number; waitsFor: string };

/**
 * Failed autopilot jobs of the step (of the repo, when given) since its last success: the wait before it may run again, else null.
 * Each failure waits on what its error depends on (src/runner/retry-on.ts); `fp` given and different from the one the failed job
 * saw is a changed input. Without `repo` it is the whole step's: the step waits only while every repo that is live (its newest job
 * failed, or it ran within STEP_LIVE_MS) does, until the first of them may run again.
 */
export async function failureBackoff(db: Db, step: string, ms: number = Date.now(), o: { repo?: string | null; fp?: string } = {}): Promise<FailureWait | null> {
  const all = (await readsOf(db, ms)).inputs.streaks.filter((r) => r.step === step && r.lane_number === null);
  if (o.repo !== undefined) return await streakBackoff(db, step, ms, all.filter((r) => o.repo === null || r.repo === o.repo), o);
  const groups = new Map<string, typeof all>();
  for (const r of all) (groups.get(r.repo ?? "") ?? groups.set(r.repo ?? "", []).get(r.repo ?? "")!).push(r);
  let first: FailureWait | null = null;
  for (const rows of groups.values()) {
    const newest = rows.reduce((a, b) => (b.id > a.id ? b : a));
    if (newest.state !== "failed" && ms - Date.parse(newest.ended_at ?? "") > STEP_LIVE_MS) continue;
    const b = await streakBackoff(db, step, ms, rows, { repo: newest.repo });
    if (!b) return null;
    if (!first || (b.until ?? Infinity) < (first.until ?? Infinity)) first = b;
  }
  return first;
}

/** Core health (releases and layer checks), read once per pass and only by a pass that has a failure to weigh. */
const coreHealthExtra = async (db: Db): Promise<string> => JSON.stringify(await loadCoreHealth(db));

/** The backoff of one streak: `streak` are its jobs, any order (newest first, back to the first success, at most 12, are read). */
async function streakBackoff(db: Db, step: string, ms: number, streak: LaneInputs["streaks"], o: { repo?: string | null; fp?: string }): Promise<FailureWait | null> {
  const rows = [...streak].sort((a, b) => b.id - a.id).slice(0, 12);
  let failures = 0;
  while (failures < rows.length && rows[failures]!.state === "failed") failures++;
  if (!failures || !rows[0]!.ended_at) return null;
  const last = rows[0]!, endedMs = Date.parse(last.ended_at!);
  const on = jobFailureDependency(last.error, endedMs, progressThisRun(last));
  let inputChanged = false;
  // A changed input ends the wait after a single failure, and past the series (src/runner/retry-on.ts series).
  if (o.fp !== undefined && (failures === 1 || failures >= RETRY_TRIES_MAX)) {
    const rec = await fpRecord(db, step, o.repo ?? null);
    inputChanged = !!rec && rec.job === last.id && rec.fp !== o.fp;
  }
  const health = coreHealthOf(await extraOf(db, coreHealthExtra));
  const ends = (await readsOf(db, ms)).inputs.ends;
  const codeAt = codeChangedAt(health);
  const v = retryVerdict(on, endedMs, failures, {
    ms, inputChanged,
    newCodeSince: (t) => codeAt !== null && codeAt > t,
    // The layer's health check passed after the failure, or a later job of the same step and repo succeeded through it. Another
    // step's success says nothing of whether this step's error was the layer's.
    layerWorksSince: (layer, t) => {
      const seen = health.layers[layer as InfraLayer];
      if (seen?.healthy && Date.parse(seen.at) > t) return true;
      return ends.some((e) => e.state === "done" && e.step === step && e.repo === last.repo && e.lane_number === null && Date.parse(e.ended_at ?? "") > t);
    },
  });
  return v.retry ? null : { until: v.until, failures, waitsFor: v.waitsFor };
}

/** A failure wait as a status line: when it retries, or what ends it. */
export const failureLine = (b: FailureWait, where = ""): string =>
  `failed ${b.failures} time${b.failures === 1 ? "" : "s"} in a row${where}; ${b.until === null ? `waits for ${b.waitsFor}` : `retry at ${hhmm(b.until)}`}`;

/** Why the step cannot start jobs now and when that can lift by itself (null: only a write lifts it, such as a limit change), or null when it is not paused. */
export async function pauseOf(db: Db, step: string, ms: number = Date.now(), o: { backoff?: boolean } = {}): Promise<{ why: string; wakeAt: number | null } | null> {
  const l = await limitRow(db, step), used = await usageToday(db, step, ms);
  if (l.perDay === 0) return { why: "paused: the daily limit is 0", wakeAt: null };
  if (l.perDay !== null && used >= l.perDay) return { why: `daily limit of ${l.perDay} items reached; resumes at 00:00 UTC`, wakeAt: nextUtcMidnight(ms) };
  const b = o.backoff === false ? null : await failureBackoff(db, step, ms);
  if (b !== null) return { why: failureLine(b), wakeAt: b.until };
  return null;
}

/** Why the step cannot start jobs now, or null. The one place a step's pause is decided. */
export const pauseReason = async (db: Db, step: string, ms: number = Date.now(), o: { backoff?: boolean } = {}): Promise<string | null> => (await pauseOf(db, step, ms, o))?.why ?? null;

// ---- state ---------------------------------------------------------------------

/** On: the planner queues jobs and the runner starts them. Draining and off are both not enabled. */
export const isEnabled = async (db: Db): Promise<boolean> => (await freshConfig(db, [KEY_ENABLED])).pipelineEnabled;
/** Draining: like off for new work, but the writes of jobs already running go through. */
export const isDraining = async (db: Db): Promise<boolean> => (await freshConfig(db, [KEY_ENABLED])).pipelineDraining;

export async function setEnabled(db: Db, enabled: boolean, by: string, mode: "off" | "drain" = "off"): Promise<void> {
  await db.write(async () => {
    await saveSettings(db, [{ key: KEY_ENABLED, value: enabled ? "1" : mode === "drain" ? PIPELINE_DRAIN : "0" }, { key: KEY_BY, value: by }, { key: KEY_AT, value: now() }], by);
    // Automatic jobs still waiting are dropped; running ones finish.
    if (!enabled) {
      const waiting = await markCancelQueued(db, { pipelineOnly: true }, by);
      const resuming = waiting.filter((j) => Number(j.resumes) > 0).map((j) => j.id);
      if (resuming.length) await dropJobCalls(db, "The job was cancelled.", resuming);
      await addAudit(db, waiting.map((j) => ({ login: by, action: "job-cancel", target: `job:${j.id}`, details: { step: j.step, state: "queued", reason: "pipeline switched off" } })));
    }
    // Turning on plans at once; the sync that already happened is not new.
    if (enabled) await removeLaneState(db, [{ kind: "mark", step: MARK_PLANNED_AT }]);
  });
  // The item core's automatic work is paused on the global switch (`switch:*`).
  await switchesChanged(db, [null]);
}

/** Jobs the runner stopped for running past their step's limit, or that ended at the crash limit, that nobody has acknowledged and no later job of the step has beaten. */
export async function deadlineStops(db: Db): Promise<DeadlineStop[]> {
  return await loadDeadlineStops(db);
}

/** An operator acknowledges the deadline stops and crash-limit ends of a step: they leave the warnings until the next one, and an eval held by one is queued again. */
export async function ackDeadline(db: Db, step: string, by: string): Promise<void> {
  await ackDeadlines(db, [step], by);
}

/** Steps that have a row in stage_limits, in pipeline order. */
export const LIMIT_STEPS = [...new Set([...limitSteps(), ...CORE_LIMITS.map((l) => l.step)])];

/** Steps whose jobs cannot be sized to what remains of the day: only no limit or a pause makes sense. */
export const ZERO_ONLY = zeroOnlySteps();

export class LimitError extends Error {
  status = 400;
}

export async function setLimit(db: Db, step: unknown, input: unknown, by: string): Promise<{ perDay: number | null }> {
  if (typeof step !== "string" || !LIMIT_STEPS.includes(step)) throw Object.assign(new LimitError("no such stage"), { status: 404 });
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new LimitError("the body must be a JSON object");
  const keys = Object.keys(input);
  if (keys.some((k) => k !== "perDay")) throw new LimitError("only perDay can be set");
  const perDay = (input as { perDay?: unknown }).perDay;
  if (perDay === undefined) throw new LimitError("perDay is required (null means no limit)");
  if (ZERO_ONLY.includes(step) && perDay !== null && perDay !== 0) throw new LimitError(`${step} cannot be sized by a daily limit: use none, or 0 to pause it`);
  if (perDay !== null && (typeof perDay !== "number" || !Number.isInteger(perDay) || perDay < 0 || perDay > 100_000)) throw new LimitError("perDay must be null or a whole number from 0 to 100000");
  await setStageLimit(db, step, perDay, by);
  return { perDay };
}

/** Starts today's count of one step (or of all) again from zero. */
export async function resetLimitCount(db: Db, step: unknown, by: string): Promise<{ steps: string[] }> {
  const steps = step === "all" ? LIMIT_STEPS : typeof step === "string" && LIMIT_STEPS.includes(step) ? [step] : null;
  if (!steps) throw Object.assign(new LimitError("no such stage"), { status: 404 });
  await resetLimitCounts(db, steps, now(), DEFAULT_PER_DAY, by);
  return { steps };
}

/** What a step is doing now: running, queued, or why it is not (the planner's last reading); null when unknown. */
async function stepStatus(db: Db, step: string, why: string | undefined): Promise<string | null> {
  // A core limit counts no job of the step that shares its name (CORE_LIMITS): the merge job's state is not the Merge limit's.
  const jobs = CORE_LIMITS.some((c) => c.step === step) ? [] : (await readsOf(db)).inputs.live.filter((j) => j.step === step);
  const j = jobs.find((x) => x.state === "running") ?? jobs[0];
  return j ? j.state : why ?? null;
}

export async function stageLimits(db: Db): Promise<StageLimit[]> {
  const steps = await loadSteps(), ms = Date.now();
  const [reads, why] = await db.together(() => Promise.all([loadReads(db, ms), stageStatus(db)]));
  return await withPassReads(db, { reads }, async () => await Promise.all(LIMIT_STEPS.map(async (step) => {
    const [l, usedToday, pausedReason, status] = await Promise.all([limitRow(db, step), usageToday(db, step), pauseReason(db, step), stepStatus(db, step, why[step])]);
    return { step, title: CORE_LIMITS.find((c) => c.step === step)?.label ?? steps.get(step)?.title ?? step, perDay: l.perDay, usedToday, pausedReason, status };
  })));
}

export async function pipelineState(db: Db): Promise<Omit<PipelineState, "outside" | "blockers">> {
  const [live, marks, limits] = await db.together(() => Promise.all([loadLiveConfig(db), loadLaneState(db, ["mark"]), stageLimits(db)]));
  return {
    enabled: live.pipelineEnabled, draining: live.drain, changedBy: live.changedBy, changedAt: live.changedAt,
    heartbeat: marks.get("mark|heartbeat|")?.value ?? null, limits,
  };
}

// ---- planner -------------------------------------------------------------------

export type PlanOptions = { lanes?: Lane[]; nowMs?: number; log?: (line: string) => void };

/** A job the detection pass wants queued; `params` include the `limit` the gate set. */
export type Proposal = { lane: string; step: string; params: Params; fp?: string };
/**
 * `wakeAt`: when a wait the pass found ends (ms), null when none. `status`: why each step without a proposal is not starting.
 * `paths`: the per-path rows of the thread that detected (src/db/path-meter.ts takePaths), which the runner writes with its own.
 */
export type Detected = { proposals: Proposal[]; logs: string[]; wakeAt?: number | null; status?: Record<string, string>; paths?: StatRow[] };

/** The path of a lane's detection: `planner:<lane>`. */
const PLANNER_PATH = "planner:";

/** The fewest proposals of one lane: one per repo, in order, so that when the first is refused at enqueue the next repo's goes in. */
const PROPOSALS_PER_LANE = 3;

/**
 * Detection: per lane, the candidates whose step can start (no job of its own queued or running, room under step_parallel), is not
 * paused or backing off, has a Task Runner for its calls, has input that changed since a job that handled nothing, and has limit
 * left. Writes nothing, so the runner can run it on another connection while it keeps polling; applyProposals() queues the result.
 */
export async function detectAutopilot(db: Db, opts: PlanOptions = {}): Promise<Detected> {
  const steps = await loadSteps(), ms = opts.nowMs ?? Date.now();
  const untaken = await untakenTest(db, steps, ms);
  const [settings, reads, cap, takers] = await db.together(() => Promise.all([
    readSettingsSnapshot(db), loadReads(db, ms), stepParallel(db), loadTakerSignature(db, Date.now()), untaken.load?.(),
  ]));
  return await withSettingsSnapshot(db, async () => await withPassReads(db, { reads, takers }, async () => await detectPass(db, opts, steps, { untaken, cap })), Promise.resolve(settings));
}

async function detectPass(db: Db, opts: PlanOptions, steps: Map<string, StepDef>, read: { untaken: UntakenTest; cap: number }): Promise<Detected> {
  const lanes = opts.lanes ?? LANES, ms = opts.nowMs ?? Date.now();
  const logs: string[] = [];
  const log = (l: string) => { logs.push(l); opts.log?.(l); };
  const proposals: Proposal[] = [];
  const { untaken, cap } = read;
  const ctx = await planCtx(db);
  const seqs = await db.seqs();
  const status: Record<string, string> = {};
  const live = (await readsOf(db, ms)).inputs.live;
  const active: Active[] = live.map((j) => ({ id: j.id, step: j.step, state: j.state, repo: j.repo, number: j.number, params: j.params }));
  const paused = new Map<string, { why: string; wakeAt: number | null } | null>();
  const limitLeft = new Map<string, { limit?: number } | null>();
  const pausedWhy = async (stepName: string): Promise<{ why: string; wakeAt: number | null } | null> => {
    if (!paused.has(stepName)) {
      const p = await pauseOf(db, stepName, ms, { backoff: false });
      paused.set(stepName, p);
      if (p?.wakeAt != null) ctx.wake.push(p.wakeAt);
    }
    return paused.get(stepName)!;
  };
  const note = (stepName: string, why: string) => { status[stepName] ??= why; };

  /** The job's `limit` (undefined when the step has none), or null when it cannot start now. With `lane`, the input checks apply too. */
  const gate = async (stepName: string, params: Params, lane?: Lane, poll = false, precheck = false, input?: string): Promise<{ limit?: number } | null> => {
    const step = steps.get(stepName);
    if (!step) return null;
    const pending: Active[] = proposals.filter((p) => p.step === stepName).map((p) => ({ ...wantOf(p.step, p.params), id: 0, state: "proposed", number: null }));
    const repo = typeof params.repo === "string" ? params.repo : null;
    if (await jobBlock(db, steps, wantOf(stepName, params), { extra: pending, precheck, untaken, active, cap })) return null;
    const pause = await pausedWhy(stepName);
    if (pause) { note(stepName, pause.why); return null; }
    const waits = repo === null ? null : await untaken({ step: stepName, repo, params });
    if (waits !== null) { note(stepName, waits); return null; }
    if (lane) {
      const fp = await fingerprintOf(db, lane, stepName, params, seqs, input);
      const b = await failureBackoff(db, stepName, ms, { repo, fp });
      if (b) {
        if (b.until !== null) ctx.wake.push(b.until);
        const line = failureLine(b, repo === null ? "" : ` on ${repo}`);
        note(stepName, line);
        const key = `${stepName}:${repo ?? ""}:${b.until ?? b.waitsFor}:${b.failures}`;
        if (!warned.has(key)) { warned.add(key); log(`autopilot: ${stepName}: ${line}`); }
        return null;
      }
      // The last job ended waiting for the GitHub write budget: it is not queued again before the time the budget frees.
      const until = pacedUntil((await lastJobEnd(db, stepName, repo))?.lease_skip_keys ?? null);
      if (until > ms) {
        ctx.wake.push(until);
        note(stepName, `${budgetLine(until)}${repo === null ? "" : ` (${repo})`}`);
        return null;
      }
      const idle = poll ? null : await unchangedSinceIdle(db, stepName, repo, fp, lane.topics ?? INPUT_TOPICS);
      if (idle) { note(stepName, idle); return null; }
      if (lane.minGapMs) {
        const last = await lastJobEnd(db, stepName, repo);
        const next = last ? Date.parse(last.endedAt) + lane.minGapMs : 0;
        if (next > ms) { ctx.wake.push(next); return null; }
      }
    }
    if (!limitLeft.has(stepName)) limitLeft.set(stepName, await jobLimit(db, step, ms, undefined, untaken));
    return limitLeft.get(stepName)!;
  };

  for (const lane of lanes) {
    try {
      // A lane whose steps cannot start is not worth detecting.
      if (lane.steps && !(await Promise.all(lane.steps.map(async (s) => !!await gate(s, {}, undefined, false, true)))).some(Boolean)) continue;
      // One `planner:<lane>` round (src/db/path-meter.ts): the lane's detection, its candidates as units.
      const candidates = await metered(db, `${PLANNER_PATH}${lane.name}`, async () => {
        const found = await lane.detect(db, ctx);
        noteUnits(found.length);
        return found;
      });
      if (!candidates.length) { for (const s of lane.steps ?? []) note(s, "nothing to do"); continue; }
      const scope = new Set(await reposFor(db, ctx, lane.scope ?? "work"));
      let taken = 0;
      for (const c of candidates) {
        const repo = repoOf(c);
        if (repo !== null && !scope.has(repo)) { note(c.step, "outside the pipeline scope"); continue; }
        const g = await gate(c.step, c.params, lane, c.poll, false, c.input);
        if (!g || (c.admit && !c.admit())) continue;
        const params: Params = { ...c.params, ...(g.limit === undefined ? {} : { limit: g.limit }) };
        proposals.push({ lane: lane.name, step: c.step, params, fp: await fingerprintOf(db, lane, c.step, c.params, seqs, c.input) });
        if (++taken >= Math.max(PROPOSALS_PER_LANE, Math.min(cap, 16))) break;
      }
    } catch (e) {
      log(`autopilot: ${lane.name}: ${(e as Error).message}`);
    }
  }
  Object.assign(status, ctx.notes);
  for (const p of proposals) delete status[p.step];
  const wakes = ctx.wake.filter((t) => t > ms);
  return { proposals, logs, wakeAt: wakes.length ? Math.min(...wakes) : null, status };
}

const warned = new Set<string>();

/**
 * Queues the proposals: per lane and repo the first one that is accepted. Returns the queued job ids. One reading decides them all,
 * and one transaction queues the jobs and writes the planner's marks.
 */
export async function applyProposals(db: Db, proposals: Proposal[], opts: PlanOptions & { wakeAt?: number | null; status?: Record<string, string> } = {}): Promise<number[]> {
  const log = opts.log ?? (() => {});
  const accepted = proposals.length ? await acceptProposals(db, proposals, log) : [];
  // Marks the next planner pass wants: when a wait ends, and why steps are not starting.
  const marks: LaneStatePut[] = [
    ...(opts.wakeAt ? [{ kind: "mark" as const, step: MARK_WAKE_AT, value: new Date(opts.wakeAt).toISOString() }] : []),
    ...(opts.status ? [{ kind: "mark" as const, step: MARK_STATUS, value: JSON.stringify(opts.status) }] : []),
  ];
  const ids = await jobsWrite(db, async () => {
    const { queued } = await enqueueJobs(db, accepted.map(({ p, params }) => ({ step: p.step, params, repo: repoOf(p), by: AUTOPILOT_USER })));
    const fps = accepted.flatMap(({ p }, i): LaneStatePut[] => (p.fp !== undefined && queued.has(i) ? [{ kind: "fp", step: p.step, repo: repoOf(p) ?? "", value: p.fp, job_id: queued.get(i)! }] : []));
    await saveLaneState(db, [...marks, ...fps]);
    if (!opts.wakeAt) await removeLaneState(db, [{ kind: "mark", step: MARK_WAKE_AT }]);
    return queued;
  });
  for (const [i, { p, params }] of accepted.entries()) {
    log(ids.has(i) ? `autopilot: job ${ids.get(i)}: ${p.step} ${JSON.stringify(params)}` : `autopilot: ${p.step}: not queued: ${p.step} with these settings is already queued`);
  }
  return accepted.flatMap((_, i) => (ids.has(i) ? [ids.get(i)!] : []));
}

/** The proposals to queue, with their params. The detection ran a moment ago: a job of the same step and repo may have been queued since. */
async function acceptProposals(db: Db, proposals: Proposal[], log: (line: string) => void): Promise<{ p: Proposal; params: Params }[]> {
  const steps = await loadSteps(), ms = Date.now();
  const untaken = await untakenTest(db, steps);
  const [loaded, cap, names] = await db.together(() => Promise.all([loadReads(db, ms), stepParallel(db), trackedNames(db), untaken.load?.()]));
  const active: Active[] = loaded.inputs.live.map((j) => ({ id: j.id, step: j.step, state: j.state, repo: j.repo, number: j.number, params: j.params }));
  // The jobs accepted here count against the limits of the next ones.
  const reads: Reads = { ...loaded, inputs: { ...loaded.inputs, live: [...loaded.inputs.live] } };
  const out: { p: Proposal; params: Params }[] = [];
  const done = new Set<string>();
  const reserved: Active[] = [];
  const asActive = (step: string, params: Params, state: string): Active => ({ ...wantOf(step, params), id: 0, state, number: null });
  await withPassReads(db, { reads }, async () => {
    for (const p of proposals) {
      const slot = `${p.lane}\0${repoOf(p) ?? ""}`;
      if (done.has(slot)) continue;
      try {
        if (await jobBlock(db, steps, wantOf(p.step, p.params), { reserved, untaken, active, cap })) continue;
        const { step, params: checked } = await checkRequest(db, p.step, p.params, names);
        let params: Params = checked;
        // The limit is what is left now, so two proposals of one step cannot both carry the whole remainder.
        if (typeof params.limit === "number") {
          const lim = await jobLimit(db, step, ms, params.limit, untaken);
          if (!lim) throw new JobError(409, `the daily limit of ${step.name} leaves too little for a job`);
          params = { ...params, ...lim };
        }
        out.push({ p, params });
        reserved.push(asActive(p.step, p.params, "queued"));
        reads.inputs.live.push({ ...asActive(p.step, p.params, "queued"), params: JSON.stringify(params), items: null } as Reads["inputs"]["live"][number]);
        done.add(slot);
      } catch (e) {
        if (!(e instanceof JobError)) {
          log(`autopilot: ${p.lane}: ${(e as Error).message}`);
          done.add(slot);
        } else log(`autopilot: ${p.step}: not queued: ${e.message}`);
      }
    }
  });
  return out;
}

/** Detection and queueing in one go, on one connection. */
export async function planAutopilot(db: Db, opts: PlanOptions = {}): Promise<number[]> {
  const found = await detectAutopilot(db, opts);
  return applyProposals(db, found.proposals, { ...opts, wakeAt: found.wakeAt ?? null, ...(found.status ? { status: found.status } : {}) });
}

/** What the planner's marks say about the content lanes read, the limits that apply to them and the Task Runners. */
const inputSignature = (seqs: Record<string, number>, limits: string, takers: string): string => [...DUE_TOPICS.map((t) => seqs[t] ?? 0), limits, takers].join(",");

type PlanDueReads = Awaited<ReturnType<typeof loadPlanDue>>;

/** What planDue reads, in one wave. */
export async function loadPlanDue(db: Db, nowMs: number) {
  return await db.together(() => Promise.all([loadLaneState(db, ["mark"]), limitsSignature(db), db.seqs(), loadTakerSignature(db, nowMs)]));
}

/**
 * Whether the planner is due now: a content topic changed, a job or sandbox task ended, a limit changed, the Task Runners that may
 * take calls changed, a wait the last pass found has ended, or the fallback timer ran out. Moves the planner's marks when it is, so
 * the caller must then plan.
 */
export async function planDue(db: Db, nowMs: number = Date.now(), read?: PlanDueReads): Promise<boolean> {
  const [marks, limits, seqs, takers] = read ?? await loadPlanDue(db, nowMs);
  const mark = (name: string): string | null => marks.get(`mark|${name}|`)?.value ?? null;
  const [seen, plannedAt, wake] = [mark(MARK_SEQS_SEEN), mark(MARK_PLANNED_AT), mark(MARK_WAKE_AT)];
  const sig = inputSignature(seqs, limits, takers);
  const changed = sig !== (seen ?? "");
  const planned = plannedAt === null ? 0 : Date.parse(plannedAt);
  const woken = wake !== null && Date.parse(wake) <= nowMs;
  if (!changed && plannedAt !== null && nowMs - planned < PLAN_EVERY_MS && !woken) return false;
  // The pass about to run sets the next wake time when it is applied. With the switch off nothing is applied, so a
  // wake time that has passed would stay and make every tick plan again.
  // The planner's marks only, each replaced whole: a row write (as saveLaneState's marks alone are).
  await retryRows(db, () => atomically(db, 2, async () => {
    await saveLaneState(db, [{ kind: "mark", step: MARK_SEQS_SEEN, value: sig }, { kind: "mark", step: MARK_PLANNED_AT, value: new Date(nowMs).toISOString() }]);
    if (woken) await removeLaneState(db, [{ kind: "mark", step: MARK_WAKE_AT }]);
  }));
  return true;
}

/** Why each step is not starting, as the last planner pass saw it; keyed by step. */
export async function stageStatus(db: Db): Promise<Record<string, string>> {
  try { return JSON.parse((await loadLaneState(db, ["mark"])).get(`mark|${MARK_STATUS}|`)?.value ?? "{}") as Record<string, string>; } catch { return {}; }
}

// ---- the Pipeline page's lane gates ----------------------------------------------

export type LaneGate = { canRun: boolean; kind: "ok" | "running" | "off" | "limit" | "backoff"; why: string | null };

const plain = (why: string): string => { const t = why.replace(/^paused: /, ""); return t.charAt(0).toUpperCase() + t.slice(1); };

/** Whether a job of each lane can start now, from the same checks the planner's gate() makes; one reading serves them all. */
export async function laneGates(db: Db, lanes: readonly Pick<Lane, "name" | "steps">[], allSteps: Map<string, StepDef>, ms: number = Date.now()): Promise<Map<string, LaneGate>> {
  const untaken = await untakenTest(db, allSteps, ms);
  const [cfg, reads, cap] = await db.together(() => Promise.all([freshConfig(db, [KEY_ENABLED]), loadReads(db, ms), stepParallel(db), untaken.load?.()]));
  const off: LaneGate | null = cfg.pipelineEnabled ? null : { canRun: false, kind: "off", why: cfg.pipelineDraining ? "The pipeline is draining" : "The pipeline is off" };
  const active: Active[] = reads.inputs.live.map((j) => ({ id: j.id, step: j.step, state: j.state, repo: j.repo, number: j.number, params: j.params }));
  const gateOf = async (lane: Pick<Lane, "steps">): Promise<LaneGate> => {
    let blocked: LaneGate | null = null;
    for (const s of lane.steps ?? []) {
      // Blocked only when no repo can start: the step already works its most repos.
      const full = await jobBlock(db, allSteps, { step: s, repo: null }, { precheck: true, untaken, active, cap });
      if (full) { blocked ??= { canRun: false, kind: "running", why: full.replace(/ \(step_parallel\)$/, "") }; continue; }
      const why = await pauseReason(db, s, ms);
      if (!why) return { canRun: true, kind: "ok", why: null };
      blocked ??= { canRun: false, kind: /^failed/.test(why) ? "backoff" : "limit", why: plain(why) };
    }
    return blocked ?? { canRun: true, kind: "ok", why: null };
  };
  return await withPassReads(db, { reads }, async () => {
    const out = new Map<string, LaneGate>();
    for (const l of lanes) out.set(l.name, off ?? await gateOf(l));
    return out;
  });
}
