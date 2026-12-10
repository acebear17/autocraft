// The job worker (`autocraft-server jobworker serve`): a process of its own Deployment that claims queued jobs and runs them, so
// the runner keeps only its singletons. It registers and beats into `job_workers` every BEAT_MS, and passes on each `jobs_ready`
// notification and every POLL_MS behind it. A pass records the ends of its jobs, stops those cancelled, past their deadline or whose
// lease another holder took, wakes the parked jobs whose time came (wakeDue) and takes back the running jobs whose lease ran out
// (reclaimExpired), both of which any worker may do at any time. Then, while the setting job_host is `workers`, the pipeline does not
// drain and its event-loop delay and memory are under WORKER_LAG_MAX_MS and workerMaxMb, it claims up to its room
// (AUTOCRAFT_JOB_WORKER_JOBS) with claimReady, whose block rules in the database keep exclusive steps one at a time across workers.
// It claims only the jobs the runner dispatched (src/data/jobs/queue.ts dispatchJobs), in the runner's order; a woken or resumed
// job keeps its dispatch. On single-process installs `runner serve` runs one inside the runner's process (src/runner/index.ts).
// Its jobs run in this process (src/runner/job-host.ts, mode `inproc`); a step flagged `isolate` runs in a process of its own.
// It hosts workspace tool calls as a pool worker does (src/build/workspace-host.ts) while job_host is `workers`.
//
// On SIGTERM it marks itself draining and claims nothing more; each job is stopped as SIGTERM stopped its process: a wait that can
// park parks (stopParking), the others resume as after a stop (endJob), which gives their leases up. It gives up the tool host's
// serve leases, removes its row and exits, within AUTOCRAFT_STOP_TIMEOUT. A job whose ended work does not unwind (stuck) makes it
// claim nothing more and exit once its jobs have ended, for its Deployment to start a fresh one.
import { mkdirSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { startWorkspaceHost, toolHostMode, type WorkspaceHost } from "../build/workspace-host.ts";
import { freshConfig, SETTINGS } from "../data/control/index.ts";
import {
  beatJobWorker, claimReady, countQueuedRuns, JOBS_READY_CHANNEL, loadLogCursors, loadRunningStates, removeJobWorker, setPids,
} from "../data/jobs/index.ts";
import type { Db } from "../db/index.ts";
import { closeDb, dbTarget, openDb, setDbRole } from "../db/open.ts";
import { startPathFlush } from "../db/path-meter.ts";
import { envVar } from "../env.ts";
import { dbReady, PROBE_HEADERS, startHealthServer } from "../health.ts";
import { referenceRebuildFailures } from "../reference-lint.ts";
import { CALLER_STALE_MS } from "../remote/room.ts";
import { AUTOPILOT_USER } from "../runner/autopilot.ts";
import { codeVersion } from "../runner/core-health.ts";
import type { DeadlineLimits } from "../runner/deadlines.ts";
import { JobHost } from "../runner/job-host.ts";
import { JobLogCopy, logsDir } from "../runner/job-log.ts";
import { watchJobStalls } from "../runner/job-run.ts";
import { routeConsoleToJobs } from "../runner/job-scope.ts";
import { endJob, reclaimExpired } from "../runner/lifecycle.ts";
import { wakeDueJobs } from "../runner/park.ts";
import { workerMaxMb } from "../runner/pool.ts";
import { SAVED_STATE_VERSION } from "../runner/saved-state.ts";
import { claimRulesOf, loadSteps } from "../runner/steps.ts";
import { BEAT_MS, HOST_CLOSE_MS, WORKER_LAG_MAX_MS } from "../runner/worker-main.ts";

/** How often a worker passes when no `jobs_ready` notification wakes it (on SQLite, always). */
export const POLL_MS = 2000;
/** The whole number of at least 1 in AUTOCRAFT_<name>; `fallback` when it is unset or empty. Anything else is an error (never a fraction, zero or a negative). */
function wholeEnv(name: string, fallback: number): number {
  const raw = envVar(name)?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`AUTOCRAFT_${name} must be a whole number of at least 1, not "${raw}"`);
  return n;
}

/** Jobs a worker runs at once (AUTOCRAFT_JOB_WORKER_JOBS, a whole number of at least 1, default 24). */
export const jobWorkerRoom = (): number => wholeEnv("JOB_WORKER_JOBS", 24);
/** Time between passes (AUTOCRAFT_JOB_WORKER_POLL_MS, a whole number of at least 1, default POLL_MS). */
export const jobWorkerPollMs = (): number => wholeEnv("JOB_WORKER_POLL_MS", POLL_MS);

export type JobWorkerOptions = {
  db: Db;
  /** Database the processes of its isolated jobs open (a SQLite path or a postgres:// URL). */
  dbTarget: string;
  /** The directory of the jobs' log files. */
  logs: string;
  /** This process as the holder of its jobs' leases (default holderId()). Tests run several workers in one process. */
  holder?: string;
  /** Jobs it runs at once (default jobWorkerRoom()). */
  room?: number;
  /** Time between passes without a notification (default POLL_MS). */
  pollMs?: number;
  /** Time a job gets to stop before it is killed (default 10 s). */
  killAfterMs?: number;
  /** How long an ended job's leftover work may run on before the worker drains (default SETTLE_MS). */
  settleMs?: number;
  /**
   * Jobs another host of this process runs, or has not yet recorded the end of, under the same holder (the runner's, in-process
   * mode): the take-back of expired leases leaves them alone, and the worker does not claim them.
   */
  alsoMine?: (id: number) => boolean;
  log?: (line: string) => void;
};

export class JobWorker {
  readonly db: Db;
  /** Runs the jobs this worker claims and supervises them until they end. */
  readonly host: JobHost;
  readonly room: number;
  /** It stops: it claims nothing more, and its row says so. */
  draining = false;
  /** A job's ended work still runs (onStuck): it claims nothing more and exits once its jobs have ended. */
  stuck = false;
  /** The setting job_host as its last pass read it. */
  jobHost: "runner" | "workers" = "runner";
  private readonly log: (line: string) => void;
  private readonly pollMs: number;
  private readonly alsoMine: (id: number) => boolean;
  private readonly lag = monitorEventLoopDelay({ resolution: 20 });
  private lagMs = 0;
  private rssMb = 0;
  /** Since when its event-loop delay or memory has been at or over its limit, as its beats saw them; null while under both. */
  private overSince: string | null = null;
  private readonly startedAt = new Date().toISOString();
  private toolHost: WorkspaceHost | null = null;
  private readonly hostStop = new AbortController();
  private wake: (() => void) | null = null;
  /** A `jobs_ready` notification or a stuck job came while a pass ran: the next wait ends at once. */
  private woken = false;
  /** Beats started and not yet finished: stop() waits for them, so none writes the row back after it removed it. */
  private readonly beating = new Set<Promise<void>>();
  /** stop() removed (or is about to remove) the row: no beat writes it. */
  private rowGone = false;
  private stopped: Promise<void> | null = null;

  constructor(o: JobWorkerOptions) {
    this.db = o.db;
    this.log = o.log ?? ((l) => console.log(`jobworker: ${l}`));
    this.room = o.room ?? jobWorkerRoom();
    this.pollMs = o.pollMs ?? POLL_MS;
    this.alsoMine = o.alsoMine ?? (() => false);
    mkdirSync(o.logs, { recursive: true });
    this.host = new JobHost({
      db: o.db, dbTarget: o.dbTarget, logs: o.logs, killAfterMs: o.killAfterMs ?? 10_000, log: this.log,
      ...(o.holder !== undefined && { holder: o.holder }), ...(o.settleMs !== undefined && { settleMs: o.settleMs }),
      onStuck: (id) => this.onStuck(id),
    });
    this.lag.enable();
  }

  /** This worker as the holder of its jobs' leases and its row's id. */
  get holder(): string {
    return this.host.holder;
  }

  private onStuck(id: number): void {
    if (!this.stuck) this.log(`job ${id}: its work still runs after its end; claiming nothing more, exiting once the other jobs have ended`);
    this.stuck = true;
    this.notify();
  }

  /** Ends the wait between passes; during a pass, the next wait ends at once. */
  private notify(): void {
    if (this.wake) this.wake();
    else this.woken = true;
  }

  /** A beat whose failure is logged, tracked until it ends (see `beating`). */
  private beatLogged(): Promise<void> {
    const p: Promise<void> = this.beat().catch((e: unknown) => this.log(`beat: ${(e as Error).message}`)).finally(() => this.beating.delete(p));
    this.beating.add(p);
    return p;
  }

  /** Whether it claims new jobs now: not stopping, no stuck job, its event-loop delay and memory under their limits. */
  mayClaim(): boolean {
    return !this.draining && !this.stuck && !this.host.stopping && this.lagMs < WORKER_LAG_MAX_MS && this.rssMb < workerMaxMb();
  }

  /**
   * Reads its event-loop delay (p99 since the last beat) and memory, and writes its row (with since when either is over its limit, and
   * the reference folders whose shingle rebuild keeps failing in this process).
   */
  async beat(): Promise<void> {
    if (this.rowGone) return;
    this.lagMs = Math.round(this.lag.percentile(99) / 1e6);
    this.lag.reset();
    this.rssMb = Math.round(process.memoryUsage().rss / 2 ** 20);
    const at = new Date().toISOString();
    this.overSince = this.lagMs >= WORKER_LAG_MAX_MS || this.rssMb >= workerMaxMb() ? this.overSince ?? at : null;
    await beatJobWorker(this.db, {
      id: this.holder, version: codeVersion(), saved_version: SAVED_STATE_VERSION, started_at: this.startedAt, beat_at: at,
      active: this.host.running.size, room: this.room, rss_mb: this.rssMb, lag_ms: this.lagMs, draining: this.draining || this.stuck, over_since: this.overSince,
      reference_failing: referenceRebuildFailures(),
    });
  }

  /** Runs one part of a pass; a failure is logged and the pass goes on. */
  private async part(name: string, fn: () => Promise<unknown>): Promise<void> {
    try { await fn(); } catch (e) { this.log(`${name}: ${(e as Error)?.message ?? String(e)}`); }
  }

  /**
   * One pass (see the module comment). Returns the ids of the jobs it claimed. Once `signal` aborts it claims and starts nothing
   * more; a job claimed but not started (the abort, or a failure to start) is given back, as after a stop.
   */
  async pass(signal?: AbortSignal): Promise<number[]> {
    const { db, host } = this;
    await this.part("ends", () => host.recordEnds());
    await this.part("running", async () => {
      const mine = [...host.running.keys()];
      if (mine.length) await host.checkRunning(await loadRunningStates(db, mine, Date.now(), CALLER_STALE_MS));
      await host.copyRunningLogs();
    });
    await this.part("wake parked jobs", () => wakeDueJobs(db));
    await this.part("expired job leases", () => reclaimExpired(db, { skip: (id) => host.mine(id) || this.alsoMine(id), stop: (r) => host.stopLeft(r), log: this.log }));
    const cfg = await freshConfig(db, [SETTINGS.jobHost.name, SETTINGS.pipelineEnabled.name, SETTINGS.stepParallel.name, SETTINGS.sessionCapMinutes.name]);
    this.jobHost = cfg.jobHost;
    // While the pipeline drains nothing new starts; automatic jobs wait while it is off (as the runner's start pass).
    if (cfg.jobHost !== "workers" || cfg.pipelineDraining || !this.mayClaim() || signal?.aborted) return [];
    const free = this.room - host.running.size;
    if (free <= 0) return [];
    const steps = await loadSteps();
    const claimed = await claimReady(db, {
      holder: this.holder, limit: free,
      rules: (job) => {
        const step = steps.get(job.step);
        // An unknown step is the runner's to fail. A job woken right after it parked here, or in the other host of this process
        // (the runner's, alsoMine) before that host recorded its end, waits until its end is recorded.
        if (!step || host.mine(job.id) || this.alsoMine(job.id) || (job.requested_by === AUTOPILOT_USER && !cfg.pipelineEnabled)) return null;
        return claimRulesOf(job, step, steps, cfg.stepParallel, host.logPath(job.id));
      },
    });
    if (!claimed.length) return [];
    // Every claimed job runs, or is given back at once: one left running in the row but not in `host.running` is never renewed.
    let next = 0;
    try {
      const cursors = await loadLogCursors(db, claimed.filter((c) => c.resumes > 0).map((c) => c.id));
      const limits: DeadlineLimits = { sessionCapMinutes: cfg.sessionCapMinutes };
      for (; next < claimed.length && !signal?.aborted; next++) {
        const c = claimed[next]!;
        const step = steps.get(c.step)!;
        const logPath = host.logPath(c.id);
        const started = await host.start(c, step.name, c.epoch, logPath, JobLogCopy.open(c.id, logPath, cursors.get(c.id)), host.deadline(step.name, c.limit ?? undefined, limits), limits, step.isolate ? "spawn" : "inproc");
        // A process of its own: one that takes over on this machine stops what it left by its pid.
        if (started?.pid) await setPids(db, [{ id: c.id, pid: started.pid }]).catch((e: unknown) => this.log(`job ${c.id}: pid not stored: ${(e as Error).message}`));
      }
    } catch (e) {
      this.log(`pass: jobs not started: ${(e as Error)?.message ?? String(e)}`);
    }
    // The job that failed to start has no entry in host.running either; the ones after it were never tried.
    await this.giveBack(claimed.slice(next).filter((c) => !host.mine(c.id)));
    return claimed.slice(0, next).map((c) => c.id);
  }

  /** Queues claimed jobs that did not start to resume (as a stop does, not as a crash) and gives up their leases. */
  private async giveBack(jobs: readonly { id: number; epoch: number }[]): Promise<void> {
    await Promise.all(jobs.map((c) => endJob(this.db, c.id, 143, null, null, true, { holder: this.holder, epoch: c.epoch })
      .catch((e: unknown) => this.log(`job ${c.id}: not given back, its lease runs out: ${(e as Error).message}`))));
  }

  /** Passes on each `jobs_ready` notification and every `pollMs` until `signal` aborts or a stuck job's worker has no job left, then stops. */
  async serve(signal: AbortSignal): Promise<void> {
    const db = this.db;
    // Serves leased model calls' workspace tool calls under workspace_tool_host `pool` while jobs run on workers; a worker whose
    // event loop lags, or that drains, takes no new workspace.
    this.toolHost = startWorkspaceHost(db, this.hostStop.signal, {
      holder: this.holder,
      accepting: async () => !this.hostStop.signal.aborted && !this.draining && !this.stuck && this.lagMs < WORKER_LAG_MAX_MS && this.jobHost === "workers" && (await toolHostMode(db)) === "pool",
      log: this.log,
    });
    const ready = db.listen(JOBS_READY_CHANNEL, () => this.notify());
    await this.beatLogged();
    const beats = setInterval(() => void this.beatLogged(), BEAT_MS);
    try {
      while (!signal.aborted && !(this.stuck && !this.host.running.size)) {
        // A notification that comes during the pass is kept for the wait that follows.
        this.woken = false;
        try {
          await this.pass(signal);
        } catch (e) {
          this.log(`pass: ${(e as Error)?.stack ?? String(e)}`);
        }
        await new Promise<void>((resolve) => {
          // An abort or a notification that came during the pass has no listener to fire: the wait does not start.
          if (signal.aborted || this.woken) return resolve();
          const done = (): void => { clearTimeout(t); signal.removeEventListener("abort", done); this.wake = null; resolve(); };
          const t = setTimeout(done, this.pollMs);
          this.wake = done;
          signal.addEventListener("abort", done, { once: true });
        });
      }
    } finally {
      clearInterval(beats);
      ready?.off();
      await this.stop();
    }
  }

  /**
   * Claims nothing more (its row says draining), gives the tool host's serve leases up (at most HOST_CLOSE_MS) while each running
   * job stops and its end is recorded (a parkable wait parks, the rest resume as after a stop), then removes its row.
   */
  stop(): Promise<void> {
    this.stopped ??= (async () => {
      this.draining = true;
      await this.beatLogged();
      this.hostStop.abort();
      let timer: NodeJS.Timeout | undefined;
      // The database may be gone: the leases then run out, and another worker takes them over.
      const closed = Promise.race([this.toolHost?.close().catch(() => undefined), new Promise<void>((r) => { timer = setTimeout(r, HOST_CLOSE_MS); })]);
      // A failure here (the database read of its cancels) must not skip the rest: the jobs' leases then run out.
      await this.host.stop().catch((e: unknown) => this.log(`jobs not stopped: ${(e as Error)?.message ?? String(e)}; their leases run out and another worker takes them back`));
      await closed;
      clearTimeout(timer);
      this.lag.disable();
      // A beat the interval started before it was cleared lands first, and none writes after the row is removed.
      this.rowGone = true;
      await Promise.all([...this.beating]);
      await removeJobWorker(this.db, this.holder).catch((e: unknown) => this.log(`row not removed: ${(e as Error).message}`));
      if (this.host.unrecorded.size) this.log(`${this.host.unrecorded.size} job ends not recorded; their leases run out and another worker takes them back`);
    })();
    return this.stopped;
  }

  /** The metrics in Prometheus text: the dispatched runs waiting for a worker, and this worker's running jobs. */
  async metrics(): Promise<string> {
    const waiting = await countQueuedRuns(this.db);
    return [
      "# HELP autocraft_job_runs_waiting Job runs the runner dispatched to the job workers that no worker has claimed yet.",
      "# TYPE autocraft_job_runs_waiting gauge",
      `autocraft_job_runs_waiting ${waiting}`,
      "# HELP autocraft_job_runs_active Job runs this worker runs now.",
      "# TYPE autocraft_job_runs_active gauge",
      `autocraft_job_runs_active ${this.host.running.size}`,
      "",
    ].join("\n");
  }

  /** Answers GET /metrics (metrics); false for any other request. */
  async serveMetrics(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    if (req.method !== "GET" || (req.url ?? "").split("?")[0] !== "/metrics") return false;
    const body = await this.metrics();
    res.writeHead(200, { ...PROBE_HEADERS, "content-type": "text/plain; version=0.0.4; charset=utf-8", "cache-control": "no-store", "content-length": Buffer.byteLength(body) });
    res.end(body);
    return true;
  }
}

/**
 * `autocraft-server jobworker serve`: the worker on the database role `jobworker`, with the probes and /metrics on
 * AUTOCRAFT_HEALTH_LISTEN when it is set (ready while the database answers and it does not drain). Exits 1 after a stuck job.
 */
export async function jobWorkerMain(): Promise<number> {
  let room: number;
  let pollMs: number;
  try {
    room = jobWorkerRoom();
    pollMs = jobWorkerPollMs();
  } catch (e) {
    console.error(`jobworker: ${(e as Error).message}`);
    return 1;
  }
  setDbRole("jobworker");
  // Each in-process job's output goes to its own log.
  routeConsoleToJobs();
  const db = await openDb();
  const worker = new JobWorker({ db, dbTarget: dbTarget(), logs: logsDir(), room, pollMs });
  const stopStalls = watchJobStalls(() => [...worker.host.running.keys()].map(String));
  const ac = new AbortController();
  process.once("SIGTERM", () => ac.abort());
  process.once("SIGINT", () => ac.abort());
  // Each job gets its kill time to stop; a stop that takes longer than the bound exits anyway, and the leases it held run out.
  const stopMs = (Number(envVar("STOP_TIMEOUT")) || 25) * 1000;
  ac.signal.addEventListener("abort", () => void setTimeout(() => (console.error("jobworker: stop timed out; exiting"), process.kill(process.pid, "SIGKILL")), stopMs).unref(), { once: true });
  const listen = envVar("HEALTH_LISTEN");
  const health = listen
    ? await startHealthServer(listen, async () => !worker.draining && !worker.stuck && await dbReady(db), () => (worker.draining ? "draining" : `${worker.host.running.size} jobs`), (req, res) => worker.serveMetrics(req, res)).then(
        (h) => (console.log(`jobworker: health endpoints and /metrics on ${h.url}`), h),
        (e: Error) => (console.error(`jobworker: health listener not started: ${e.message}`), null),
      )
    : null;
  console.log(`jobworker: started as ${worker.holder}, ${worker.room} jobs at once`);
  // The per-path minutes of its in-process jobs and of those its isolated job processes hand over (src/db/path-meter.ts).
  const paths = startPathFlush(db, "jobworker");
  try {
    await worker.serve(ac.signal);
  } finally {
    stopStalls();
    await paths.stop();
    await health?.close();
    await closeDb();
  }
  console.log("jobworker: stopped");
  return worker.stuck ? 1 : 0;
}
