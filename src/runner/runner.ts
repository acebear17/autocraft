// `autocraft-server runner serve`: the process that runs pipeline steps under the setting job_host `runner` (the default). It
// polls the jobs table, claims queued jobs and hands each to its job host (src/runner/job-host.ts), which runs it in a worker
// process of its pool beside other jobs (src/runner/pool.ts, for the steps the setting `runner_pool_steps` names) or
// in a process of its own (`autocraft runner exec <id>`, its own process group),
// each with output to a per-job log file, and stops jobs whose cancel was requested. The runner runs the autopilot (queues jobs while the
// pipeline switch is on) and puts jobs that a stop or an earlier runner left
// unfinished back in the queue to resume (src/runner/resuming.ts).
// Under the setting job_host `workers` it runs no job: its start pass dispatches the jobs it would start to the job workers
// (src/jobworker/main.ts, src/data/jobs/queue.ts dispatchJobs), within their room, and it keeps only its singletons (planner,
// scheduler, core, comment commands, CI, expired leases). It then starts no worker pool and no tool host, and leaves the wakes of parked jobs
// to the workers, and the ends and cancels of jobs once it holds no job of its own. Pool workers it started before are still checked.
import { JobLogCopy, logsDir, pruneJobLogs } from "./job-log.ts";
import { mkdirSync, utimesSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { dbLockName, dbTarget } from "../db/open.ts";
import { scheduleCore } from "./core-schedule.ts";
import { applyProposals, AUTOPILOT_USER, failureDelayMs, isEnabled, KEY_ENABLED, loadPlanDue, planDue, type Detected } from "./autopilot.ts";
import { pruneRuns } from "../agents/runs.ts";
import { pruneJevUnsure } from "../agents/step.ts";
import { pruneTasks, reapLost } from "../build/tasks.ts";
import { wakeWaiters } from "../data/build/index.ts";
import { loadStaleTasks, pruneCiRuns } from "../data/build/index.ts";
import { freshConfig, pruneWebErrors, SETTINGS } from "../data/control/index.ts";
import { pruneBench } from "../nightly/index.ts";
import { drainCommands, pruneCommands, type CommandDeps } from "../github/commands.ts";
import { hasCommandWork } from "../data/github/index.ts";
import type { Querier } from "../mirror.ts";
import { checkPendingUpdate } from "../build/worker-update.ts";
import { now, pruneJobs, scrub } from "./jobs.ts";
import { noteStopped, noteStopping, reclaimExpired, recoverJobs } from "./lifecycle.ts";
import { OffThread } from "./offthread.ts";
import { rootSection, section } from "../loop-sections.ts";
import { claimRulesOf, laneOf, loadSteps, modelsOf, numberOfParams, usesClaude, type Params, type StepDef } from "./steps.ts";
import { jobBlock, STEP_PARALLEL_KEY, wantOf } from "./concurrency.ts";
import { queueRoomPass } from "../agents/call.ts";
import { TRY_STEP } from "../build/workspace-session.ts";
import { pruneWorkspaceImages } from "../build/workspace-relay.ts";
import { noTakerFor } from "../remote/takers.ts";
import { RUNNER_FAILING_MS, type DeadlineLimits } from "./deadlines.ts";
import { envVar } from "../env.ts";
import { CALLER_STALE_MS, roomState, type JobCalls, type RoomState } from "../remote/room.ts";
import { readScale, SCALE_EVERY_MS, SCALE_MARK } from "./scale.ts";
import { CAPACITY_EVERY_MS, capacityText, readJobCapacity, type JobCapacity } from "./capacity.ts";
import { admission, admissionIdle, admit, admitted, roomGated, stalledTaskJobs, startRooms, taskCounts, type AdmissionMode } from "./admission.ts";
import { readIdle, type AdmissionIdle } from "../sched/idle-read.ts";
import type { IdleReading } from "../sched/idle.ts";
import { pendingPodAges } from "../build/launcher.ts";
import { schedPass } from "../sched/pass.ts";
import { mergePaths, metered, minuteOf } from "../db/path-meter.ts";
import { pruneStats } from "../data/jobs/index.ts";
import { baseOf, claimRankOf, DEFAULT_SCORE_CTX } from "../sched/score.ts";

/** A scale mark carries the last idle-while-waiting reading only while it is at most this old. */
const IDLE_KEEP_MS = 2 * SCALE_EVERY_MS;
import { wakeDueJobs } from "./park.ts";
import { jobsWithLeasedCalls } from "../data/runners/index.ts";
import { toolHostMode } from "../build/workspace-host.ts";
import { claimJob, dispatchJobs, failQueued, loadDispatchRoom, loadLiveJobs, loadRunnerTick, saveLaneState, setPids, taskJobItems, type LogCursor, type QueuedJob } from "../data/jobs/index.ts";
import { AUTO_RULE } from "../item/contract.ts";
import { loadSyncState } from "../data/mirror/index.ts";
import { refreshReadIdentity } from "../github/read.ts";
import type { Db } from "../db/index.ts";
import { parsePoolSteps, pooledStep } from "./pool-steps.ts";
import { JobHost } from "./job-host.ts";

export { deadlineError, noProgressError } from "./job-host.ts";

export { logsDir };

export function runnerLockPath(): string {
  const dir = envVar("LOCK_DIR") ?? join(homedir(), ".cache/autocraft-logs");
  return join(dir, `runner-${dbLockName()}.lock`);
}

/** The lane_state mark the runner writes on every tick. */
export const HEARTBEAT_MARK = "heartbeat";
/** The worst failure of the runner's parts as JSON TickFailure, written with the heartbeat; "" while none fails. */
export const TICK_FAILURE_MARK = "tick_failure";
/** How often the command loop looks for commands in comments to carry out (commandTick). */
const COMMANDS_EVERY_MS = 2_000;
/**
 * How often the runner checks GitHub's list of webhook deliveries (deliveryTick): every DELIVERY_HOT_EVERY_MS while a check found a
 * failed delivery within DELIVERY_HOT_FOR_MS, else every DELIVERY_EVERY_MS.
 */
const DELIVERY_EVERY_MS = 30_000;
const DELIVERY_HOT_EVERY_MS = 5_000;
const DELIVERY_HOT_FOR_MS = 10 * 60_000;
/** How long the per-path minutes (db_stats, src/db/path-meter.ts) are kept. */
const STATS_KEEP_MS = 14 * 86_400_000;
/** How often AutoCraft CI's pass runs (src/autoci); the module's CI_EVERY_MS, kept here so the tick does not load it. */
const CI_EVERY_MS = 15_000;

/**
 * The most job processes at once (the ceiling of the capacity-based cap, src/runner/capacity.ts): the database connection budget
 * of src/db/postgres.ts. A job that calls Claude also waits for room in the model queue (see startJobs).
 */
export const DEFAULT_MAX_JOBS = 32;
/** How often the runner looks for the item core's due jobs. */
export const CORE_EVERY_MS = 5_000;
/** The scheduler's pass runs again this soon after an event (SCHED_EVENT_TOPICS) at the earliest. */
const SCHED_EVENT_GAP_MS = 1_000;
/** What frees a unit or moves a queue: a job ending (its slot), a build task ending, a model call queued or leased. */
const SCHED_EVENT_TOPICS = ["job-ends", "task-ends", "remote-queue"];
const SCHED_PART = "sched pass";
/** How often the tick wakes parked jobs whose time has come (src/runner/park.ts). */
const WAKE_EVERY_MS = 5_000;
/** How often the tick takes back running jobs whose lease ran out (src/runner/lifecycle.ts reclaimExpired). */
const RECLAIM_EVERY_MS = 5_000;
/** The job capacity mark: the cap startJobs keeps and where it comes from (JSON JobCapacity). */
export const JOB_CAPACITY_MARK = "job_capacity";
/** A Claude job started this recently that has no call queued or leased yet is still preparing its call: it takes room the queue does not show yet. */
const PREPARING_MS = 90_000;

export type RunnerOptions = {
  db: Db;
  /** Database the children and worker threads open (a SQLite path or a postgres:// URL); default `dbTarget()`. */
  dbTarget?: string;
  logs?: string;
  /** Most job processes running at once: the ceiling of the capacity-based cap. */
  maxJobs?: number;
  /** Time a job gets to stop after SIGTERM before SIGKILL. */
  killAfterMs?: number;
  lockFile?: string;
  log?: (line: string) => void;
  /** The planner's detection pass (default: a worker thread on its own connection to `dbTarget`). Tests pass a fake. */
  detect?: (nowMs: number) => Promise<Detected>;
  /** Longest run of a job of a step in minutes, given the job's `limit` param (default: stepDeadlineMin). Tests pass a short one. */
  maxMin?: (step: string, items?: number, limits?: DeadlineLimits) => number;
  /** Minutes a job may show no progress, by step (default: stepNoProgressMin). */
  noProgressMin?: (step: string, limits?: DeadlineLimits) => number;
  /** How long past its deadline a job may finish its current item before the runner stops its process (default 10 minutes). */
  graceMs?: number;
  /** Worker processes of the pool (default poolSize: AUTOCRAFT_RUNNER_WORKERS, or by CPUs). */
  workers?: number;
  /**
   * Jobs another host of this process runs (the in-process job worker of `runner serve`, src/runner/index.ts): recover and the
   * take-back of expired leases leave them alone, as the runner's own.
   */
  alsoMine?: (id: number) => boolean;
  /**
   * GitHub for the command loop (tests): `client` makes its querier (default a mirror Client keeping SYNC_RESERVE), `commands`
   * stands in for its other GitHub reads (CommandDeps).
   */
  github?: { client?: () => Querier; commands?: Omit<Partial<CommandDeps>, "querier" | "log"> };
};

/** An error as the health check shows it: one scrubbed line. */
const errorText = (e: unknown): string => scrub(((e as Error)?.message ?? String(e)).replace(/\s+/g, " ").trim()).slice(0, 200);

/** The calls a job makes as the start test reads them: its repo and step, and the item a lane job works on (its `number`). */
export function jobCalls(step: string, repo: string | null, params: string): JobCalls {
  const number = repo && laneOf(params) ? numberOfParams(params) : null;
  return { step, ...(repo && { repos: [repo] }), ...(repo && number !== null && { refs: [{ repo, number }] }) };
}

type TickReads = Awaited<ReturnType<Runner["load"]>>;

/**
 * Since when a part of the runner's work has failed each time it ran, and its latest error: `fail` for a pass's reads, its
 * cancels or the pass itself, `warn` for any other part.
 */
export type TickFailure = { since: string; state: "warn" | "fail"; error: string };

/** The part that reads a pass's one wave; when it fails, the parts read one by one. */
const READS = "the pass's reads, now made one by one";

export class Runner {
  readonly db: Db;
  /** Runs the jobs this runner claims and supervises them until they end. */
  private readonly host: JobHost;
  private commandAt = 0;
  private commanding: Promise<void> | null = null;
  private commandClient: Querier | null = null;
  /** When deliveryTick last looked whether a check is due, and when it last checked. */
  private deliveryAt = 0;
  private deliveryCheckedAt = 0;
  private delivering: Promise<void> | null = null;
  private readonly github: NonNullable<RunnerOptions["github"]>;
  private ciAt = 0;
  private ciRunning: Promise<void> | null = null;
  private planning: Promise<void> | null = null;
  private detected: Detected | null = null;
  /** The parts that failed when they last ran (not every part runs on every pass), and what is stored of them (undefined: what an earlier runner left). */
  private readonly failing = new Map<string, TickFailure>();
  private storedFailure: string | undefined;
  /** Jobs were queued at the last look: the next tick reads the model queue's room with the rest. */
  private jobsWaited = false;
  /** The job cap startJobs keeps (src/runner/capacity.ts), when it was read, and the text last stored in the mark. */
  private capacity: { at: number; c: JobCapacity } | null = null;
  private storedCapacity = "";
  /** When the scale mark was last read, and since when too many sessions wait for the writer lock (src/runner/scale.ts). */
  private scaleAt = 0;
  private scaleHighSince: string | null = null;
  /** Task admission as the last start read read it, and the task runs in flight the last start pass found stalled (src/runner/admission.ts). */
  private admitCfg: { mode: AdmissionMode; limit: number } | null = null;
  private stalled = 0;
  /**
   * The idle-while-waiting check (src/sched/idle.ts): task admission's part from the last start pass, the last reading (null after
   * a failed one, so no `since` carries across it), and the reading in flight. It runs beside the passes and never holds one up;
   * each scale mark stores the last reading.
   */
  private admissionIdle: AdmissionIdle | null = null;
  private idleLast: IdleReading | null = null;
  private idleRun: Promise<void> | null = null;
  /** Planner passes that failed in a row (their detection, or queueing what it found), and when the planner runs again for it. */
  private planRetry: { times: number; at: number } | null = null;
  private readonly planThread: OffThread;
  private readonly o: Required<Omit<RunnerOptions, "db" | "lockFile" | "detect" | "maxMin" | "graceMs" | "noProgressMin" | "workers" | "alsoMine" | "github">> & { lockFile: string | null; workers?: number };
  private readonly alsoMine: ((id: number) => boolean) | null;
  /** The setting job_host as the last start read read it: under `workers` the start pass dispatches, and the runner runs no job. */
  private jobHost: "runner" | "workers" = "runner";
  private readonly detect: (nowMs: number) => Promise<Detected>;

  constructor(opts: RunnerOptions) {
    this.db = opts.db;
    this.o = {
      dbTarget: opts.dbTarget ?? dbTarget(), logs: opts.logs ?? logsDir(), maxJobs: opts.maxJobs ?? DEFAULT_MAX_JOBS, killAfterMs: opts.killAfterMs ?? 10_000,
      lockFile: opts.lockFile ?? null, log: opts.log ?? ((l) => console.log(l)), ...(opts.workers !== undefined && { workers: opts.workers }),
    };
    mkdirSync(this.o.logs, { recursive: true });
    this.planThread = new OffThread(this.o.dbTarget);
    this.detect = opts.detect ?? ((t) => this.planThread.plan(t));
    this.alsoMine = opts.alsoMine ?? null;
    this.github = opts.github ?? {};
    this.host = new JobHost({
      db: this.db, dbTarget: this.o.dbTarget, logs: this.o.logs, killAfterMs: this.o.killAfterMs, log: this.o.log,
      ...(this.o.workers !== undefined && { workers: this.o.workers }), ...(opts.maxMin && { maxMin: opts.maxMin }),
      ...(opts.noProgressMin && { noProgressMin: opts.noProgressMin }), ...(opts.graceMs !== undefined && { graceMs: opts.graceMs }),
    });
  }

  /** The jobs this runner runs (its job host's). */
  get running(): JobHost["running"] {
    return this.host.running;
  }

  /** A job the runner's own job host runs, or has yet to record the end of. */
  runs(id: number): boolean {
    return this.host.mine(id);
  }

  /** This process as the holder of its jobs' leases (src/build/holder.ts). */
  get holder(): string {
    return this.host.holder;
  }

  /** The runner stops: it starts nothing more (its job host's flag, which the jobs' ends and stops read). */
  private get stopping(): boolean {
    return this.host.stopping;
  }

  /** A job this process runs: its job host's, or one of `alsoMine`. */
  private mine(id: number): boolean {
    return this.host.mine(id) || (this.alsoMine?.(id) ?? false);
  }

  /**
   * Jobs left `running` belong to a runner that is gone: what is left of their processes is stopped and each job resumes
   * (resumeJob), or ends cancelled (a cancel was asked) or failed (it may not resume). The remote calls and agent runs of
   * resuming jobs and of open task runs stay; other calls of jobs, model-queue waits and work leases of the gone runner end.
   * A job a live job worker holds is left to it (src/runner/lifecycle.ts mayRecover). Under job_host `workers` those ends are
   * scoped to the jobs it takes (recoverJobs `scoped`): a worker may claim meanwhile. The job worker in this process starts only
   * after (`serve`), so it alone scopes nothing.
   */
  async recover(): Promise<number> {
    const scoped = (await freshConfig(this.db, [SETTINGS.jobHost.name])).jobHost === "workers";
    return await recoverJobs(this.db, { skip: (id) => this.mine(id), stop: (r) => this.host.stopLeft(r), log: this.o.log, scoped });
  }

  private reclaimedAt = 0;

  /** Takes back the running jobs whose lease ran out (reclaimExpired), every RECLAIM_EVERY_MS; true when it took one. */
  private async reclaimTick(): Promise<boolean> {
    if (Date.now() - this.reclaimedAt < RECLAIM_EVERY_MS) return false;
    this.reclaimedAt = Date.now();
    try {
      const ids = await reclaimExpired(this.db, { skip: (id) => this.mine(id), stop: (r) => this.host.stopLeft(r), log: this.o.log });
      this.passed("expired job leases");
      return ids.length > 0;
    } catch (e) {
      this.fault("expired job leases", e);
      return false;
    }
  }

  /**
   * One pass: heartbeat, cancels, autopilot, new jobs. Everything it decides on is read in one wave; a part that changed
   * something (a job's end recorded, proposals applied) makes the parts after it read again, and so does a wave that failed:
   * one broken read then stops its own part only. The heartbeat and the jobs' new log lines are written beside it: it ends
   * once they have landed. The heartbeat carries how the parts fail since the passes before it, for the health check.
   */
  async tick(): Promise<void> {
    const worst = this.worstFailure(), failure = worst ? JSON.stringify(worst) : "";
    // Writes are awaited at the end of the pass, so each handles its own failure: a promise that rejects before that would end the process.
    const beside = [saveLaneState(this.db, [{ kind: "mark", step: HEARTBEAT_MARK, value: now() }, ...(failure !== this.storedFailure ? [{ kind: "mark" as const, step: TICK_FAILURE_MARK, value: failure }] : [])])
      .then(() => { this.storedFailure = failure; }, (e) => this.o.log(`runner: heartbeat not stored: ${(e as Error)?.message ?? String(e)}`))];
    if (Date.now() - this.scaleAt >= SCALE_EVERY_MS) {
      this.scaleAt = Date.now();
      beside.push(section("scale", () => this.storeScale()));
    }
    try {
      await section("pipeline", () => this.pass(beside));
      this.passed("pass");
    } catch (e) {
      this.noteFailure("pass", e, "fail");
      throw e;
    } finally {
      await Promise.all(beside);
    }
  }

  /** Reads and stores the scale mark; a failure counts as the part's, and never fails the pass. */
  private async storeScale(): Promise<void> {
    try {
      // The settings as the last start read read them, the capacity as the last start pass read it (the ceiling before any).
      const c = this.admitCfg;
      const a = c && admission(c.mode, c.limit, this.capacity?.c.max ?? this.o.maxJobs, this.o.maxJobs, { inFlight: 0, all: 0 });
      const nowMs = Date.now();
      this.idleRun ??= readIdle(this.db, { nowMs, prev: this.idleLast, admission: this.admissionIdle, pendingPods: pendingPodAges(nowMs) }).then((r) => {
        this.idleLast = r;
        this.passed("idle-while-waiting reading");
      }, (e: unknown) => {
        this.idleLast = null;
        this.fault("idle-while-waiting reading", e);
      }).finally(() => { this.idleRun = null; });
      const m = await readScale(this.db, new Map([...this.running].map(([id, r]) => [id, r.proc.pid])), this.scaleHighSince, nowMs,
        a ? { mode: a.mode, limit: a.limit, activeCap: a.activeCap, stalled: this.stalled } : undefined);
      this.scaleHighSince = m.waitersHighSince;
      // The last reading, while it is recent: one still in flight leaves the one before it.
      const idle = this.idleLast && nowMs - Date.parse(this.idleLast.at) <= IDLE_KEEP_MS ? this.idleLast : null;
      await saveLaneState(this.db, [{ kind: "mark", step: SCALE_MARK, value: JSON.stringify(idle ? { ...m, idle } : m) }]);
      this.passed("scale reading");
    } catch (e) {
      this.fault("scale reading", e);
    }
  }

  /** The failure the health check shows: of those that have lasted, else of all, a `fail` before a `warn`, then the oldest. */
  private worstFailure(): TickFailure | null {
    const t = Date.now();
    const rank = (f: TickFailure): number => (t - Date.parse(f.since) >= RUNNER_FAILING_MS ? 2 : 0) + (f.state === "fail" ? 1 : 0);
    return [...this.failing.values()].sort((a, b) => rank(b) - rank(a) || Date.parse(a.since) - Date.parse(b.since))[0] ?? null;
  }

  private async pass(beside: Promise<void>[]): Promise<void> {
    if (this.o.lockFile) {
      try {
        utimesSync(this.o.lockFile, new Date(), new Date());
      } catch {
        // removed under us; the next start notices
      }
    }
    const read = await section("reads", () => this.load());
    const { wave } = read;
    // Under job_host `workers` the runner runs no job: what it watches of its own jobs is left once the last one's end is recorded.
    const workers = this.jobHost === "workers";
    const hosting = !workers || this.host.running.size > 0 || this.host.unrecorded.size > 0;
    try {
      if (!hosting) {
        // Nothing of its own to cancel or stop. Pool workers started under `runner` still run and host workspaces: they are checked.
        this.host.checkPool();
      } else if (wave) {
        await section("running", async () => {
          await this.host.checkRunning(wave.jobs.running);
          this.host.checkPool();
          // Workspace tool calls are served by the pool's workers, never by the runner: one runs while they host. Under job_host
          // `workers` the job workers host them, and the runner starts no pool.
          if (!workers && (await toolHostMode(this.db)) === "pool") this.host.workerPool().host();
        });
        beside.push(this.host.copyRunningLogs());
      } else await section("cancels", () => this.host.cancels());
      this.passed("cancels");
    } catch (e) { this.fault("cancels", e, "fail"); }
    if (hosting && await section("ends", () => this.host.recordEnds())) read.stale = true;
    if (this.stopping) return;
    try {
      const lost = await section("build-tasks", () => reapLost(this.db, read.at, wave?.staleTasks));
      // A build task another process ended has no NOTIFY on SQLite: the gate's waiters read their tasks again each tick.
      wakeWaiters();
      if (lost) {
        read.stale = true;
        this.o.log(`${lost} build tasks lost their worker`);
      }
      this.passed("build tasks");
    } catch (e) { this.fault("build tasks", e); }
    this.commandTick();
    this.deliveryTick();
    this.ciTick();
    await section("prune", () => this.pruneTick());
    this.workerUpdateTick();
    await section("plan-apply", () => this.autopilot(read));
    await section("core", () => this.coreTick(read));
    await section("sched", () => this.schedTick(read));
    if (await section("expired", () => this.reclaimTick())) read.stale = true;
    // The job workers wake the parked jobs whose time came under `workers` (src/jobworker/main.ts).
    if (!workers && await section("parked", () => this.wakeParked(read))) read.stale = true;
    await section("start", () => this.startJobs(read));
  }

  private wokeAt = 0;

  /**
   * Wakes the parked jobs whose `wake_at` has come (src/runner/park.ts), every WAKE_EVERY_MS; true when it woke one. Nothing to do
   * when the tick's reading of the live jobs has no parked job due.
   */
  private async wakeParked(read: TickReads): Promise<boolean> {
    if (Date.now() - this.wokeAt < WAKE_EVERY_MS) return false;
    const now = new Date().toISOString();
    if (!read.stale && read.wave && !read.wave.live.some((j) => j.state === "waiting" && j.wake_at != null && j.wake_at <= now)) return false;
    this.wokeAt = Date.now();
    try {
      const ids = await wakeDueJobs(this.db);
      this.passed("parked jobs");
      if (ids.length) this.o.log(`runner: woke parked jobs at their time: ${ids.join(", ")}`);
      return ids.length > 0;
    } catch (e) {
      this.fault("parked jobs", e);
      return false;
    }
  }

  private coreAt = 0;

  /** The item core's jobs (src/runner/core-schedule.ts), looked for every CORE_EVERY_MS; nothing while core_v2 is off. */
  private async coreTick(read: TickReads): Promise<void> {
    const t = Date.now();
    if (t - this.coreAt < CORE_EVERY_MS) return;
    this.coreAt = t;
    try {
      const n = await scheduleCore(this.db, t);
      if (n) read.stale = true;
      this.passed("core");
    } catch (e) { this.fault("core", e); }
  }

  private schedAt = 0;
  private schedSeen = "";
  /** The last scheduler pass's score of each live task (src/sched/pass.ts): startJobs orders task jobs by it. */
  private schedScores: ReadonlyMap<number, number> = new Map();
  /** The last pass's people-first split (sched_strict_people_first), which the order of tasks it has not scored follows. */
  private schedStrict = DEFAULT_SCORE_CTX.strict;

  /**
   * The scheduler's leader pass (src/sched/pass.ts): every CORE_EVERY_MS, and sooner, at most once per SCHED_EVENT_GAP_MS, when the
   * tick's wave saw a job or build task end or the model queue move. A pass over its budget is logged by the pass.
   */
  private async schedTick(read: TickReads): Promise<void> {
    const t = Date.now();
    const s = read.wave?.seqs;
    const seen = s ? SCHED_EVENT_TOPICS.map((k) => s[k] ?? 0).join(",") : this.schedSeen;
    const due = t - this.schedAt >= CORE_EVERY_MS || (seen !== this.schedSeen && t - this.schedAt >= SCHED_EVENT_GAP_MS);
    this.schedSeen = seen;
    if (!due) return;
    this.schedAt = t;
    try {
      const pass = await schedPass(this.db, t, { log: this.o.log });
      this.schedScores = pass.scores;
      this.schedStrict = pass.strict;
      this.passed(SCHED_PART);
    } catch (e) { this.fault(SCHED_PART, e); }
  }

  /** The part ran and did not fail. */
  private passed(part: string): void {
    this.failing.delete(part);
  }

  private noteFailure(part: string, e: unknown, state: TickFailure["state"]): void {
    this.failing.set(part, { since: this.failing.get(part)?.since ?? now(), state, error: `${part}: ${errorText(e)}` });
  }

  /** Logs the failure of a part of the pass; the pass goes on, and the part counts as failing until it runs through (TickFailure). */
  private fault(part: string, e: unknown, state: TickFailure["state"] = "warn"): void {
    this.noteFailure(part, e, state);
    this.o.log(`${part}: ${(e as Error)?.message ?? String(e)}`);
  }

  /**
   * What a tick reads, in one wave. `stale`: a part of the tick wrote since, so what follows it reads again. `wave` is null
   * when the wave failed (on Postgres one broken read fails all of them): every part then reads its own, as after a write.
   */
  private async load() {
    const db = this.db, at = Date.now();
    try {
      const [start, staleTasks, seqs, plan] = await db.together(() => Promise.all([
        this.loadStart(at), loadStaleTasks(db, at), db.seqs(), this.planning ? null : loadPlanDue(db, at),
        refreshReadIdentity(db).catch((e: unknown) => this.o.log(`GitHub identity not refreshed: ${(e as Error).message}`)),
      ]));
      this.passed(READS);
      return { at, wave: { ...start, staleTasks, seqs, plan }, stale: false };
    } catch (e) {
      this.fault(READS, e, "fail");
      return { at, wave: null, stale: true };
    }
  }

  /**
   * What startJobs reads: the jobs, the switches and the cap, the job workers' room (used under job_host `workers`), and (when jobs
   * waited at the last tick, so some likely wait now) the model queue's room.
   */
  private async loadStart(at: number) {
    const db = this.db;
    const [jobs, live, cfg, room, workerRoom] = await db.together(() => Promise.all([
      loadRunnerTick(db, at, CALLER_STALE_MS), loadLiveJobs(db), freshConfig(db, [KEY_ENABLED, STEP_PARALLEL_KEY, SETTINGS.sessionCapMinutes.name, SETTINGS.runnerPoolSteps.name, SETTINGS.taskAdmission.name, SETTINGS.taskAdmissionLimit.name, SETTINGS.jobHost.name]), this.jobsWaited ? roomState(db, at) : undefined,
      loadDispatchRoom(db, at),
    ]));
    this.admitCfg = { mode: cfg.taskAdmission, limit: cfg.taskAdmissionLimit };
    this.jobHost = cfg.jobHost;
    return { jobs, live, on: cfg.pipelineEnabled, draining: cfg.pipelineDraining, cap: cfg.stepParallel, room, limits: { sessionCapMinutes: cfg.sessionCapMinutes } satisfies DeadlineLimits, poolSteps: parsePoolSteps(cfg.runnerPoolSteps), admit: this.admitCfg, jobHost: cfg.jobHost, workerRoom };
  }

  /** A querier the runner keeps for its life: the test's, else a mirror Client keeping SYNC_RESERVE. */
  private async newClient(): Promise<Querier> {
    if (this.github.client) return this.github.client();
    const { Client, SYNC_RESERVE } = await import("../mirror.ts");
    return new Client(SYNC_RESERVE);
  }

  /**
   * Carries out the commands in comments (drainCommands), off the tick, one drain at a time, every COMMANDS_EVERY_MS. The webhook
   * re-reads run in the periodic process (src/sync/lanes.ts): a command never waits behind them. A command that needs its PR read since the comment reads that one
   * item itself, with a client of its own, so the two loops never share one client's rate figures. With no command to carry out
   * or answer to post, a drain is one database read.
   */
  private commandTick(): void {
    if (this.commanding || this.stopping || Date.now() - this.commandAt < COMMANDS_EVERY_MS) return;
    this.commandAt = Date.now();
    this.commanding = rootSection("commands", async () => {
      // One `commands` round (src/db/path-meter.ts) whether or not there is work: its look for work is the path's cost too.
      await metered(this.db, "commands", async () => {
        if (await hasCommandWork(this.db)) {
          const c = this.commandClient = await (await import("../mirror.ts")).seedRate(this.db, this.commandClient ?? await this.newClient());
          const k = await drainCommands(this.db, { ...this.github.commands, querier: c, log: this.o.log });
          if (k) this.o.log(`commands: carried out ${k} commands from comments`);
        }
      });
      this.passed("commands");
    }).catch((e) => this.fault("commands", e)).finally(() => (this.commanding = null));
  }

  /**
   * Checks GitHub's list of the app's webhook deliveries and asks for the failed ones again (src/github/deliveries.ts), off the
   * tick, one check at a time: every DELIVERY_HOT_EVERY_MS while a check found a failed delivery in the last DELIVERY_HOT_FOR_MS,
   * so a command in a comment whose delivery failed arrives within seconds, else every DELIVERY_EVERY_MS. Only with the app's
   * secrets and a webhook secret; each sync run checks too, as the backstop.
   */
  private deliveryTick(): void {
    const t = Date.now();
    if (this.delivering || this.stopping || t - this.deliveryAt < DELIVERY_HOT_EVERY_MS) return;
    this.deliveryAt = t;
    this.delivering = rootSection("deliveries", async () => {
      const { readAppSecrets } = await import("../github/install-token.ts");
      const app = readAppSecrets();
      if (!app?.webhookSecret) return;
      const failedAt = Date.parse((await loadSyncState(this.db)).deliveries_failed_at ?? "");
      const hot = Number.isFinite(failedAt) && t - failedAt < DELIVERY_HOT_FOR_MS;
      if (!hot && t - this.deliveryCheckedAt < DELIVERY_EVERY_MS) return;
      this.deliveryCheckedAt = t;
      const { checkDeliveries } = await import("../github/deliveries.ts");
      await checkDeliveries(this.db, app, Date.now(), { log: this.o.log });
      this.passed("webhook deliveries");
    }).catch((e) => this.fault("webhook deliveries", e)).finally(() => (this.delivering = null));
  }

  /**
   * AutoCraft CI's pass (src/autoci): runs, supersedes and reports the CI that AutoCraft runs for repos whose setting `ci` asks for
   * it, off the tick, one pass at a time, every CI_EVERY_MS. It is the repos' CI, not pipeline work, so it runs with the pipeline off too.
   */
  private ciTick(): void {
    if (this.ciRunning || this.stopping || Date.now() - this.ciAt < CI_EVERY_MS) return;
    this.ciAt = Date.now();
    this.ciRunning = rootSection("ci", async () => {
      const { ciPass } = await import("../autoci/index.ts");
      await ciPass(this.db, { log: this.o.log });
      this.passed("autocraft ci");
    }).catch((e) => this.fault("autocraft ci", e)).finally(() => (this.ciRunning = null));
  }

  /**
   * The planner. Detection reads a lot and runs off the loop, at most one pass at a time; the
   * tick queues what it found, so a slow detection never delays the heartbeat or cancels.
   */
  private async autopilot(read: TickReads): Promise<void> {
    const found = this.detected;
    this.detected = null;
    if (found) {
      read.stale = true;
      // The planner thread's lane rounds (src/runner/worker.ts): this process writes them with its own.
      if (found.paths) mergePaths(found.paths);
      for (const l of found.logs) this.o.log(l);
      try {
        // Detection read the database a moment ago; the switch may have been turned off since.
        if (await isEnabled(this.db)) {
          await applyProposals(this.db, found.proposals, { log: this.o.log, wakeAt: found.wakeAt ?? null, ...(found.status ? { status: found.status } : {}) });
        }
        this.planRetry = null;
        this.passed("autopilot");
      } catch (e) { this.planFault("autopilot", e); }
    }
    // What a part reads while nothing wrote since the wave.
    const wave = (): TickReads["wave"] => (read.stale ? null : read.wave);
    if (this.planning) return;
    try {
      const due = await planDue(this.db, read.at, wave()?.plan ?? undefined);
      this.passed("planner reads");
      if (!due && (!this.planRetry || read.at < this.planRetry.at)) return;
    } catch (e) {
      this.fault("planner reads", e);
      return;
    }
    this.planning = this.detect(Date.now())
      .then((d) => { this.detected = d; this.passed("planner"); }, (e) => this.planFault("planner", e))
      .finally(() => (this.planning = null));
  }

  /** A failed planner pass runs again by itself: planDue moved its marks before it ran. */
  private planFault(part: "planner" | "autopilot", e: unknown): void {
    this.fault(part, e);
    const times = (this.planRetry?.times ?? 0) + 1;
    // None after the first failure, then 1 minute, then 2.
    this.planRetry = { times, at: Date.now() + (times < 2 ? 0 : Math.min(2 * 60_000, failureDelayMs(times - 1))) };
  }

  private updateAt = 0;
  private updating = false;

  /** About once a minute, runs the sandbox worker update that a deploy left pending once its tasks have finished. */
  private workerUpdateTick(): void {
    if (this.updating || Date.now() - this.updateAt < 60_000) return;
    this.updateAt = Date.now();
    this.updating = true;
    void rootSection("worker-update", () => checkPendingUpdate(this.db, undefined, this.o.log))
      .catch((e) => this.o.log(`worker update: ${(e as Error).message}`))
      .finally(() => (this.updating = false));
  }

  private pruneAt = 0;

  /** Prunes old jobs, logs, agent data and browser error reports hourly. */
  private async pruneTick(): Promise<void> {
    const t = Date.now();
    if (t - this.pruneAt >= 3600_000) {
      this.pruneAt = t;
      try {
        await pruneJobs(this.db, t);
      } catch (e) {
        this.o.log(`prune jobs: ${(e as Error).message}`);
      }
      try {
        await pruneJobLogs(this.db, t);
      } catch (e) {
        this.o.log(`prune job logs: ${(e as Error).message}`);
      }
      try {
        await pruneTasks(this.db, t);
      } catch (e) {
        this.o.log(`prune build tasks: ${(e as Error).message}`);
      }
      try {
        await pruneCiRuns(this.db, t);
      } catch (e) {
        this.o.log(`prune AutoCraft CI runs: ${(e as Error).message}`);
      }
      try {
        await pruneWorkspaceImages(this.db, t);
      } catch (e) {
        this.o.log(`prune workspace images: ${(e as Error).message}`);
      }
      try {
        await pruneBench(this.db, t);
      } catch (e) {
        this.o.log(`prune nightly bench: ${(e as Error).message}`);
      }
      try {
        await pruneRuns(this.db, t);
      } catch (e) {
        this.o.log(`prune agent runs: ${(e as Error).message}`);
      }
      try {
        await pruneJevUnsure(this.db, t);
      } catch (e) {
        this.o.log(`prune kept Jev answers: ${(e as Error).message}`);
      }
      try {
        await pruneStats(this.db, minuteOf(t - STATS_KEEP_MS));
      } catch (e) {
        this.o.log(`prune path stats: ${(e as Error).message}`);
      }
      try {
        await pruneCommands(this.db, t);
      } catch (e) {
        this.o.log(`prune github commands: ${(e as Error).message}`);
      }
      try {
        await pruneWebErrors(this.db, t);
      } catch (e) {
        this.o.log(`prune web errors: ${(e as Error).message}`);
      }
    }
  }

  /**
   * Starts queued jobs: security first (priority 2), then the path to merge (priority 1: the item core's jobs, the merge train's
   * among them, then `task` jobs in claim order, the merge path's first), then the rest by id; `task` jobs only while JOBS_OTHER
   * processes stay free and, under task_admission `inflight`, while fewer task runs than its limit are in flight (src/runner/admission.ts).
   * A job whose step calls Claude (but a task job under `inflight`, and a resumed task job under `jobs`, whose run is bound
   * already: roomGated) starts only while a Task Runner user who would take its calls (its repo, its step's task and, for a lane
   * job, its item; the people whose started work it is first) has a slot left after the queued calls that user would take
   * (src/remote/room.ts jobRoom), so processes do not sit waiting for slots, unless no job of its step runs. Calls no free runner
   * takes hold nobody's room. A job without a repo param spans repos and is asked about none. Such a job with a repo starts only
   * while a Task Runner may take its calls (the taker rule, src/remote/takers.ts); a job no Task Runner may take waits queued. The
   * room is read once per pass; each start that needed room, and each such Claude job still preparing its call, holds a slot of
   * one user who would take it.
   *
   * Under job_host `workers` the pass starts nothing: each job it would start is dispatched to the job workers (dispatchJobs), which
   * claim them in this pass's order. Its job processes are the fresh workers' room (loadDispatchRoom), not the job cap, and with no
   * ceiling of its own: task runs keep the in-flight limit under `inflight`. That room counts a draining or over-limit worker's
   * running jobs and none of its free room. The running jobs, and the dispatched jobs no worker has claimed yet, take that room. A
   * job already dispatched (a woken or resumed one keeps its dispatch) passes the room check and only takes its place in the order;
   * each unclaimed Claude one that needs room holds a slot of the model queue's room, as a start does, and each new unclaimed task
   * job is in flight. One whose step this build lacks is failed.
   */
  private async startJobs(read: TickReads): Promise<void> {
    this.admissionIdle = null;
    const steps = await loadSteps();
    const { jobs: tick, live, on, draining, cap, room: state, limits, poolSteps, admit: admitCfg, jobHost, workerRoom } = read.stale || !read.wave ? await this.loadStart(Date.now()) : read.wave;
    const workers = jobHost === "workers";
    // With workspace tool calls served by the jobs (`workspace_tool_host` job), a resumed task job whose call a Task Runner holds
    // (a job woken by `runner unpark`) serves that call's tools once it runs: it starts first, past the job ceiling and the task
    // share. With the pool's host such a job needs no head start: it only adopts its call and parks again.
    const leased = (await toolHostMode(this.db)) === "job"
      ? await jobsWithLeasedCalls(this.db, tick.queued.filter((q) => q.step === "task" && q.resumes > 0).map((q) => q.id)) : new Set<number>();
    // Task jobs start by the scheduler's score (src/sched/score.ts, as the routing's claim order): its claim rank first (a red
    // main's work, then people's work before automatic work, the merge path first in each), then in each a run already under way,
    // then the score of the last scheduler pass. A task the pass
    // has not scored yet counts by its band (a red-main PR's, the merge path, the rest), the people-first split, its item's weight
    // tier and its weight. Their ids only tell when the schedule queued them.
    const taskJobs = tick.queued.flatMap((q) => {
      if (q.step !== "task" || !q.repo) return [];
      try {
        const p = JSON.parse(q.params) as { number?: unknown; task?: unknown };
        return typeof p.number === "number" ? [{ id: q.id, repo: q.repo, number: p.number, task: typeof p.task === "number" ? p.task : null }] : [];
      } catch { return []; }
    });
    const items = await taskJobItems(this.db, taskJobs, AUTO_RULE);
    const scores = new Map(taskJobs.map((j) => {
      const s = j.task === null ? undefined : this.schedScores.get(j.task), it = items.get(j.id);
      return [j.id, s ?? (it ? baseOf(it.redMain ? 2 : it.mergePath ? 1 : 0, it.weight, it.person, this.schedStrict) + it.weight : 0)] as const;
    }));
    // Within a priority class the other jobs come before the task jobs, so the order is a total one (sort needs that) and the
    // core's short jobs never queue behind task jobs, which leave the other share free anyway.
    const claim = (a: QueuedJob, b: QueuedJob): number => {
      const ta = a.step === "task", tb = b.step === "task";
      if (ta !== tb) return Number(ta) - Number(tb);
      if (!ta) return 0;
      const sa = scores.get(a.id) ?? 0, sb = scores.get(b.id) ?? 0;
      return claimRankOf(sb) - claimRankOf(sa) || Number(b.resumes > 0) - Number(a.resumes > 0) || sb - sa;
    };
    const queued = tick.queued.sort((a, b) => Number(leased.has(b.id)) - Number(leased.has(a.id)) || (steps.get(b.step)?.priority ?? 0) - (steps.get(a.step)?.priority ?? 0) || claim(a, b) || a.id - b.id);
    this.jobsWaited = queued.length > 0;
    if (!queued.length) return;
    const running = live.filter((j) => j.state === "running");
    // Automatic jobs wait while the pipeline is off; they are cancelled when it is switched off. While it drains, nothing new starts.
    const st = state ?? await roomState(this.db);
    const pass = await queueRoomPass(this.db, undefined, st);
    const nowMs = Date.now();
    const stalled = stalledTaskJobs(st.queue.all, nowMs);
    this.stalled = stalled.size;
    const isClaude = (step: StepDef, params: string): boolean => {
      try { return usesClaude(modelsOf(step, JSON.parse(params) as Params)); } catch { return false; }
    };
    // A dispatched job whose step this build lacks is failed here: no worker claims it, and the loop below skips dispatched jobs.
    const gone = new Set(workers ? queued.filter((q) => q.dispatched && !steps.has(q.step)).map((q) => q.id) : []);
    // Under `workers`: the dispatched jobs no worker has claimed yet run soon, so they count as running for the block rules and the
    // room, beside the running jobs this runner does not run (the workers', a draining worker's among them, which the room includes).
    const unclaimed = workers ? queued.filter((q) => q.dispatched && !gone.has(q.id)) : [];
    for (const q of unclaimed) running.push({ id: q.id, step: q.step, state: "running", repo: q.repo, number: numberOfParams(q.params), params: q.params, items: null, requested_by: q.requested_by, resumes: q.resumes, cancel_requested_at: null, started_at: null, pid: null });
    let busy = workers ? running.filter((j) => !this.running.has(j.id)).length : 0;
    // The job processes now: the runner's own, or under `workers` the room the workers' jobs take.
    const procs = (): number => (workers ? busy : this.running.size);
    // The capacity reading stays current under `inflight` too: the health check and `pipeline status` show it. Under `workers` the
    // workers' room is both the capacity and the ceiling.
    const adm = workers ? admission(admitCfg.mode, admitCfg.limit, workerRoom, workerRoom, taskCounts(live, stalled))
      : admission(admitCfg.mode, admitCfg.limit, await this.jobCap(st), this.o.maxJobs, taskCounts(live, stalled));
    const rooms = startRooms(st, adm);
    if (workers) {
      // A dispatched Claude job holds a slot of a Task Runner that would take its calls until a worker claims it, as a start does.
      for (const q of unclaimed) {
        // A new task job is in flight from its dispatch; taskCounts counts a queued one only once it has resumed.
        admitted(adm, { task: q.step === "task", resumed: q.resumes > 0 });
        const step = steps.get(q.step);
        if (step && isClaude(step, q.params) && roomGated(adm, q.step === "task", q.resumes > 0)) rooms.take(step.priority ?? 0, jobCalls(q.step, q.repo, q.params));
      }
    } else {
      // Claude jobs still preparing their call hold a slot the queue does not show yet, of a Task Runner that would take it, as this pass's starts do.
      const calling = new Map(tick.running.map((r) => [r.id, r.queued || r.lastLeaseAt !== null]));
      for (const j of running) {
        const r = this.running.get(j.id), step = steps.get(j.step);
        if (!r || calling.get(j.id) !== false || nowMs - r.startedAt > PREPARING_MS || !step) continue;
        if (isClaude(step, j.params) && roomGated(adm, j.step === "task", j.resumes > 0)) rooms.take(step.priority ?? 0, jobCalls(j.step, j.repo, j.params));
      }
    }
    const pids: Promise<unknown>[] = [];
    const noStep = "This step does not exist in this build.";
    const failed: { id: number; error: string }[] = [...gone].map((id) => ({ id, error: noStep }));
    // The task jobs the job processes' cap left queued, for the idle-while-waiting check (admissionIdle).
    const held: QueuedJob[] = [];
    // Under `workers`: the jobs this pass dispatches.
    const picked = new Set<number>();
    try {
      for (const q of queued) {
        // Already dispatched: it keeps its dispatch and gets its place in this pass's order (see the finally).
        if (workers && q.dispatched) continue;
        if (draining || (q.requested_by === AUTOPILOT_USER && !on)) continue;
        // Woken right after it parked: its earlier process has not been reaped, or its end not recorded, yet.
        if (this.host.mine(q.id)) continue;
        const job = { task: q.step === "task", resumed: q.resumes > 0, serving: leased.has(q.id) };
        // A running task job holds a process (pod waits and builds included unless it parks): the other-work share stays free for
        // readings, commands and the core's other short jobs.
        const verdict = admit(adm, procs(), job);
        if (verdict === "full") {
          held.push(...queued.slice(queued.indexOf(q)).filter((j) => !(workers && j.dispatched)));
          return;
        }
        if (verdict === "wait") {
          if (procs() >= adm.activeCap) held.push(q);
          continue;
        }
        const step = steps.get(q.step);
        if (!step) {
          failed.push({ id: q.id, error: noStep });
          continue;
        }
        // The claim checks the same rules in one statement; this test spares the model-queue questions for a job that cannot start.
        if (await jobBlock(this.db, steps, { ...wantOf(q.step, q.params), repo: q.repo }, { states: ["running"], mutex: true, active: running, cap })) continue;
        // Params are checked when the job runs.
        const claude = isClaude(step, q.params);
        const cls = step.priority ?? 0, calls = jobCalls(q.step, q.repo, q.params);
        if (claude && q.repo && !await pass.taker(calls.repos, q.step, calls.refs)) {
          // A pipeline job waits for a Task Runner; a command-line session job (`workspace try`) is not replanned, so it fails.
          const why = q.step === TRY_STEP ? await noTakerFor(this.db, q.repo, q.step) : null;
          if (why) failed.push({ id: q.id, error: why });
          continue;
        }
        // Nothing of the step runs: it starts anyway, and takes a slot of the room. A resumed task job takes none (roomGated).
        const gated = claude && roomGated(adm, job.task, job.resumed);
        if (gated && running.some((j) => j.step === step.name) && rooms.room(cls, calls) <= 0) continue;
        if (workers) {
          picked.add(q.id);
          busy++;
          running.push({ id: q.id, step: step.name, state: "running", repo: q.repo, number: numberOfParams(q.params), params: q.params, items: null, requested_by: q.requested_by, resumes: q.resumes, cancel_requested_at: null, started_at: null, pid: null });
          if (gated) rooms.take(cls, calls);
          admitted(adm, job);
          continue;
        }
        // A step flagged `isolate`, and a job in two worker crashes, keep a process of their own.
        const pooled = pooledStep(poolSteps, step.name) && !step.isolate && !this.host.quarantined(q.id);
        const spawned = await this.start(q, step, steps, cap, tick.logCursors.get(q.id), limits, pooled);
        if (spawned) {
          // Written at once, beside the next starts: a runner that takes over stops what the process left running by its pid (recover).
          if (spawned.pid !== null) pids.push(setPids(this.db, [{ id: q.id, pid: spawned.pid }]).catch((e: unknown) => this.fault(`job ${q.id}: pid not stored`, e)));
          running.push({ id: q.id, step: step.name, state: "running", repo: q.repo, number: numberOfParams(q.params), params: q.params, items: null, requested_by: q.requested_by, resumes: q.resumes, cancel_requested_at: null, started_at: null, pid: spawned.pid });
          if (gated) rooms.take(cls, calls);
          admitted(adm, job);
        }
      }
    } finally {
      await Promise.all(pids);
      await failQueued(this.db, failed);
      // The dispatched jobs, those of earlier passes and this one's, are ranked in this pass's order. A job keeps its rank while it
      // still sorts after the one before it (by rank, then id, as claimReady reads them), so jobs claimed ahead of it change nothing;
      // only the others are written.
      if (workers) {
        const ranks: { id: number; rank: number }[] = [];
        let last = { id: 0, rank: 0 };
        for (const q of queued) {
          if (!picked.has(q.id) && (!q.dispatched || gone.has(q.id))) continue;
          const kept = q.dispatched && q.rank !== null && (q.rank > last.rank || (q.rank === last.rank && q.id > last.id)) ? q.rank : null;
          last = { id: q.id, rank: kept ?? last.rank + 1 };
          if (kept === null) ranks.push(last);
        }
        const n = await dispatchJobs(this.db, ranks);
        if (n && picked.size) this.o.log(`runner: dispatched ${picked.size} job${picked.size === 1 ? "" : "s"} to the job workers`);
      }
      // In the finally: a pass that ends with the job processes full returns from inside the loop.
      this.admissionIdle = admissionIdle(adm, procs(), held, new Map(live.map((j) => [j.id, j.requested_at])), Date.now());
    }
  }

  /**
   * The most job processes now: the capacity of the Task Runners and build environments (src/runner/capacity.ts), read at most every
   * CAPACITY_EVERY_MS, within the ceiling `maxJobs`. A change is stored as the job capacity mark (the runner health check shows it) and logged.
   */
  private async jobCap(st: RoomState): Promise<number> {
    const nowMs = Date.now();
    if (this.capacity && nowMs - this.capacity.at < CAPACITY_EVERY_MS) return this.capacity.c.max;
    try {
      const c = await readJobCapacity(this.db, st, this.o.maxJobs, nowMs, this.host.poolReading());
      this.capacity = { at: nowMs, c };
      this.passed("job capacity");
      const value = JSON.stringify(c);
      if (value !== this.storedCapacity) {
        await saveLaneState(this.db, [{ kind: "mark", step: JOB_CAPACITY_MARK, value }]);
        if (this.storedCapacity === "" || this.capacity.c.max !== (JSON.parse(this.storedCapacity) as JobCapacity).max) this.o.log(`runner: ${capacityText(c)}`);
        this.storedCapacity = value;
      }
    } catch (e) {
      this.fault("job capacity", e);
      // Without a reading, the last one, or the ceiling before any.
      this.capacity = { at: nowMs, c: this.capacity?.c ?? { max: this.o.maxJobs, inference: 0, pods: 0, other: 0, floor: 0, ceiling: this.o.maxJobs } };
    }
    return this.capacity.c.max;
  }

  /** The job's claim, then its process; null when another job holds the step, the claim failed or the pool has no room for it. */
  /** `limits`: the settings the job's deadlines follow, as the tick read them; `pooled`: it runs in the worker pool. */
  private async start(q: QueuedJob, step: StepDef, steps: Map<string, StepDef>, cap: number, cursor: LogCursor | undefined, limits: DeadlineLimits, pooled: boolean): Promise<{ pid: number | null } | null> {
    const id = q.id, stepName = step.name;
    const pool = pooled ? this.host.workerPool() : null;
    if (pool && pool.room() <= 0) return null;
    const deadlineMin = this.host.deadline(stepName, q.limit ?? undefined, limits);
    const logPath = this.host.logPath(id);
    const logCopy = JobLogCopy.open(id, logPath, cursor);
    // One guarded statement: a command-line run cannot take the step in between.
    const epoch = await claimJob(this.db, { ...claimRulesOf(q, step, steps, cap, logPath), id, holder: this.holder });
    if (epoch === null) return null;
    return await this.host.start(q, stepName, epoch, logPath, logCopy, deadlineMin, limits, pooled ? "pool" : "spawn");
  }

  /**
   * Fencing, after the leader lease was lost (src/db/leader.ts): starts nothing more and kills every job's process group at
   * once, writing nothing. The new leader's recover() resumes or fails the jobs, as after a crash.
   */
  abandon(): void {
    void this.host.abandon();
  }

  /** Resolves when every running job has ended. */
  async idle(): Promise<void> {
    await this.host.idle();
  }

  /**
   * Stops every running job (SIGTERM, then SIGKILL after the grace time) and waits for them; each unfinished job is queued to resume
   * (endJob). The stop is marked meanwhile (noteStopping), so a runner that takes over before it ends resumes the jobs it left as
   * after a stop. Under job_host `workers` a runner that runs no job sets no mark: the jobs are the workers', and a lease of theirs
   * that runs out meanwhile is a crash, not this stop.
   */
  async stop(): Promise<void> {
    this.host.stopping = true;
    const mark = this.jobHost !== "workers" || this.host.running.size > 0 || this.host.unrecorded.size > 0;
    const noted = mark ? noteStopping(this.db).then(() => true, (e: unknown) => (this.o.log(`runner: the stop is not marked: ${(e as Error).message}`), false)) : Promise.resolve(false);
    await this.host.stop();
    if (await noted && !this.host.unrecorded.size) await noteStopped(this.db).catch((e: unknown) => this.o.log(`runner: the stop's mark is not removed: ${(e as Error).message}`));
    await this.planThread.close();
  }

  /** Polls until `signal` aborts, then stops running jobs. `recovered` is called once recover() has run, before the first tick. */
  async serve(signal: AbortSignal, pollMs = 2000, recovered?: () => void): Promise<void> {
    await this.recover();
    recovered?.();
    while (!signal.aborted) {
      try {
        await this.tick();
      } catch (e) {
        this.o.log(`runner: ${(e as Error).stack ?? e}`);
      }
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, pollMs);
        signal.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
      });
    }
    await this.stop();
  }
}
