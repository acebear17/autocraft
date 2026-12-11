// The job host: runs claimed jobs and supervises them until they end. Each job runs in a worker process of its pool beside
// other jobs (src/runner/pool.ts), in a process of its own (`autocraft-server runner exec <id>`, its own process group), or in
// this process beside its other jobs (a job worker's, src/jobworker/main.ts: src/runner/job-run.ts), with output to a per-job
// log file. The host renews the jobs' leases, stops a job past its deadline, without progress or whose cancel was requested,
// copies the jobs' logs and records each end (endJob). Claiming a job is the caller's (src/runner/runner.ts, src/jobworker/main.ts).
import { JobLogs, type JobLogCopy } from "./job-log.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, statSync, closeSync, openSync, readFileSync } from "node:fs";
import { niceChild } from "./nice.ts";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { dbEnv } from "../db/open.ts";
import { now } from "./jobs.ts";
import { endJob } from "./lifecycle.ts";
import { holderId } from "../build/holder.ts";
import { rootSection, section } from "../loop-sections.ts";
import { JOB_LEASE_ENV, leaseEnvValue, type JobLease } from "./job-scope.ts";
import { JOB_DEADLINE_ENV, stepDeadlineMin, stepNoProgressMin, type DeadlineLimits } from "./deadlines.ts";
import { REMOTE_WAIT_CAP_MS } from "../remote/calls.ts";
import { CALLER_STALE_MS } from "../remote/room.ts";
import { JOB_HOLD_MS, loadRunningStates, markDeadlineStops, renewJobHolds, takenFrom, type QueuedJob, type RunningState } from "../data/jobs/index.ts";
import { exclusive } from "../async-seq.ts";
import type { Db } from "../db/index.ts";
import { forwardListens, forwardsListens, LISTEN_VIA_ENV } from "../db/ipc-listener.ts";
import { receivePaths } from "../db/path-meter.ts";
import { WorkerPool, type PoolEnd } from "./pool.ts";
import { runScopedJob } from "./job-run.ts";

const CLI = fileURLToPath(new URL("../cli.ts", import.meta.url));

export type JobHostOptions = {
  db: Db;
  /** Database the children and workers open (a SQLite path or a postgres:// URL). */
  dbTarget: string;
  /** The directory of the jobs' log files. */
  logs: string;
  /** Time a job gets to stop after SIGTERM before SIGKILL. */
  killAfterMs: number;
  log: (line: string) => void;
  /** Worker processes of the pool (default poolSize: AUTOCRAFT_RUNNER_WORKERS, or by CPUs). */
  workers?: number;
  /** Longest run of a job of a step in minutes, given the job's `limit` param (default: stepDeadlineMin). Tests pass a short one. */
  maxMin?: (step: string, items?: number, limits?: DeadlineLimits) => number;
  /** Minutes a job may show no progress, by step (default: stepNoProgressMin). */
  noProgressMin?: (step: string, limits?: DeadlineLimits) => number;
  /** How long past its deadline a job may finish its current item before the host stops its process (default 10 minutes). */
  graceMs?: number;
  /** This process as the holder of its jobs' leases (default holderId()). Tests run several hosts in one process. */
  holder?: string;
  /** In-process jobs: how long an ended job's leftover work may run on before `onStuck` (default SETTLE_MS). */
  settleMs?: number;
  /** In-process jobs: a job's ended work still runs `settleMs` after its end (its kill or cut, or its outcome stored while its step still ran). */
  onStuck?: (id: number) => void;
};

/** Where a job runs: a worker of the pool, a process of its own (`runner exec`), or this process. */
export type JobMode = "pool" | "spawn" | "inproc";

/**
 * A running job's process: its own (`runner exec`), a worker of the pool, or this one (`pid` undefined). `term` stops it as SIGTERM
 * did; `kill` ends it now; `abandon` ends it at once without recording anything (a pool's jobs end with the pool's abandon).
 */
type JobProc = { pid: number | undefined; mode: JobMode; term(): void; kill(): void; abandon(): Promise<void> | void };

type Running = { proc: JobProc; /** The claim number of the job's lease (src/data/jobs/leases.ts). */ epoch: number; /** Its lease went to another process: it is stopped, and its end is not recorded. */ lost: boolean; /** Its process has ended: its end and log are being recorded; its lease is still renewed, but an answer for it is ignored. */ ended: boolean; termAt: number | null; exited: Promise<void>; startedAt: number; deadlineMin: number; logPath: string; logCopy: JobLogCopy; /** When the job was told to finish its current item and stop. */ flaggedAt: number | null; noProgressMin: number; /** Why it was told to stop. */ stopMsg: string | null; /** Time in which a user-local call of the job waited for a helper, summed over the checks that saw one waiting. */ remoteWaitMs: number; remoteSeen: { at: number; queued: boolean } | null };

/** The error of a job the runner stopped for running past its step's limit. */
export const deadlineError = (min: number): string => `stopped: ran past ${min} min`;
export const noProgressError = (min: number): string => `stopped: no progress for ${min} min`;

/** True when `pid` is alive and is the process of job `id`, or a worker process of a runner's pool (it ran the job). */
function isJobProcess(pid: number, id: number): boolean {
  try {
    const cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ");
    return cmd.includes(`runner exec ${id}`) || / runner worker \d+ ?$/.test(cmd);
  } catch {
    return false;
  }
}

function killGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // already gone
  }
}

export class JobHost {
  readonly db: Db;
  readonly running = new Map<number, Running>();
  /** The log copies of the jobs this host runs. */
  readonly logs = new JobLogs();
  /** Ended jobs whose end could not be recorded, with the claim number of their lease: every tick records them again, so their rows reach a final state. */
  readonly unrecorded = new Map<number, { e: PoolEnd; epoch: number }>();
  /** This process as the holder of its jobs' leases (src/build/holder.ts). */
  readonly holder: string;
  /** Renews the leases of the running jobs every third of JOB_HOLD_MS, from the first start until the stop. */
  private holdTimer: NodeJS.Timeout | null = null;
  private renewing = false;
  /** The worker pool, once a job ran in it. */
  private pool: WorkerPool | null = null;
  /** The host stops: every running job is stopped, and its end is recorded as a stop's (it resumes). Set before the stop's first await. */
  stopping = false;
  private readonly o: Required<Omit<JobHostOptions, "db" | "workers" | "maxMin" | "noProgressMin" | "graceMs" | "holder" | "settleMs" | "onStuck">> & Pick<JobHostOptions, "workers" | "settleMs" | "onStuck">;
  private readonly maxMin: (step: string, items?: number, limits?: DeadlineLimits) => number;
  private readonly graceMs: number;
  private readonly noProgressMin: (step: string, limits?: DeadlineLimits) => number;

  constructor(opts: JobHostOptions) {
    this.db = opts.db;
    this.o = {
      dbTarget: opts.dbTarget, logs: opts.logs, killAfterMs: opts.killAfterMs, log: opts.log, ...(opts.workers !== undefined && { workers: opts.workers }),
      ...(opts.settleMs !== undefined && { settleMs: opts.settleMs }), ...(opts.onStuck && { onStuck: opts.onStuck }),
    };
    this.holder = opts.holder ?? holderId();
    this.maxMin = opts.maxMin ?? stepDeadlineMin;
    this.graceMs = opts.graceMs ?? 600_000;
    this.noProgressMin = opts.noProgressMin ?? stepNoProgressMin;
  }

  /** The log file of job `id`. */
  logPath(id: number): string {
    return join(this.o.logs, `job-${id}.log`);
  }

  /** A job this process runs, or ran and has yet to record the end of. */
  mine(id: number): boolean {
    return this.running.has(id) || this.unrecorded.has(id);
  }

  /** Ends what is left on this machine of the process of a job taken back from a runner that is gone. */
  stopLeft(r: { id: number; pid: number | null }): void {
    if (!r.pid || !isJobProcess(r.pid, r.id)) return;
    killGroup(r.pid, "SIGKILL");
    // A command-line run's process leads no group of its own.
    try { process.kill(r.pid, "SIGKILL"); } catch { /* gone with its group */ }
  }

  /**
   * Renews the leases of the running jobs (src/data/jobs/leases.ts); a job whose process has ended (its end and log are being
   * recorded) is renewed too, until its end is recorded, but an answer for it is ignored. A job another process has taken (takenFrom) is stopped as a
   * cancelled one is (checkRunning), and its end is left to that process; a job that parked itself is not.
   */
  async renew(): Promise<void> {
    const holds = [...this.running].filter(([, r]) => !r.lost).map(([id, r]) => ({ id, epoch: r.epoch }));
    if (this.renewing || !holds.length) return;
    const sent = new Map(holds.map((h) => [h.id, h.epoch]));
    this.renewing = true;
    try {
      for (const row of await renewJobHolds(this.db, this.holder, holds)) {
        const r = this.running.get(row.id);
        // The answer is for the claim number sent: a newer run of the job (parked, resumed, claimed again meanwhile) is not lost by it,
        // and a process that ended meanwhile is not stopped.
        if (!r || r.lost || r.ended || r.epoch !== sent.get(row.id) || !takenFrom(this.holder, { id: row.id, epoch: r.epoch }, row)) continue;
        r.lost = true;
        const ended = row.state === "done" || row.state === "failed" || row.state === "cancelled";
        this.o.log(`job ${row.id}: ${ended ? `its row is ${row.state} without this process (another process, or a cancel of the parked job)` : "its lease is held by another process now"}; stopping it`);
      }
    } catch (e) {
      this.o.log(`runner: job leases not renewed: ${(e as Error)?.message ?? String(e)}`);
    } finally {
      this.renewing = false;
    }
  }

  /** The cancels and deadlines alone, while the runner stops. */
  async cancels(): Promise<void> {
    if (this.running.size) await this.checkRunning(await loadRunningStates(this.db, [...this.running.keys()], Date.now(), CALLER_STALE_MS));
    this.pool?.check();
    await this.copyRunningLogs();
  }

  /** The new log lines of every running job, in one write (each job at most every JOB_LOG_FLUSH_MS). */
  async copyRunningLogs(): Promise<void> {
    await section("logs", () => this.logs.copy(this.db, [...this.running.values()].map((r) => r.logCopy))).catch((e: Error) => this.o.log(`job logs not stored: ${e.message}`));
  }

  async checkRunning(states: RunningState[]): Promise<void> {
    const byId = new Map(states.map((r) => [r.id, r]));
    for (const [id, r] of this.running) {
      const row = byId.get(id);
      // Time a user-local model call waits for a helper counts like waiting for an account slot: not toward the deadline, and not as a time without progress.
      const nowMs = Date.now();
      const remote = { queued: row?.queued ?? false, lastLeaseAt: row?.lastLeaseAt ?? null };
      if (r.remoteSeen?.queued) r.remoteWaitMs += nowMs - r.remoteSeen.at;
      r.remoteSeen = { at: nowMs, queued: remote.queued };
      // Up to REMOTE_WAIT_CAP_MS of it; past that a call nobody takes no longer holds the job and its item.
      const waiting = remote.queued && r.remoteWaitMs < REMOTE_WAIT_CAP_MS;
      const late = nowMs - r.startedAt - Math.min(r.remoteWaitMs, REMOTE_WAIT_CAP_MS) >= r.deadlineMin * 60_000;
      const cancel = !!row?.cancel_requested_at || this.stopping || r.lost;
      // Progress is a new line in the job's log (the job's own output: progress lines, check-tool notes, results); reading its mtime costs one stat.
      let lastLine = Math.max(r.startedAt, waiting ? nowMs : remote.lastLeaseAt ?? 0);
      try { lastLine = Math.max(lastLine, statSync(r.logPath).mtimeMs); } catch { /* no log yet */ }
      const idle = r.flaggedAt === null && Date.now() - lastLine >= r.noProgressMin * 60_000;
      // Past its deadline a job is first asked to stop: the failure is recorded, which the job reads at its item boundaries (ctx.cancelled)
      // and finishes the writes of its current item. Only after the grace does the process get the signals a cancel gets.
      if ((late || idle) && !cancel && r.flaggedAt === null && r.termAt === null) {
        r.flaggedAt = Date.now();
        const msg = r.stopMsg = idle && !late ? noProgressError(r.noProgressMin) : deadlineError(r.deadlineMin);
        await markDeadlineStops(this.db, [{ id, error: msg }]);
        try { appendFileSync(r.logPath, `${now()} ${msg}; the job may finish its current item, and is stopped ${Math.round(this.graceMs / 60_000)} min from now\n`); } catch { /* the log is gone */ }
        this.o.log(`job ${id}: ${msg}; finishing its current item`);
      }
      const graceOver = r.flaggedAt !== null && Date.now() - r.flaggedAt >= this.graceMs;
      if (!cancel && !graceOver) continue;
      if (r.proc.mode !== "inproc" && !r.proc.pid) continue;
      if (r.termAt === null) {
        r.termAt = Date.now();
        const deadline = !cancel;
        if (deadline) {
          try { appendFileSync(r.logPath, `${now()} ${r.stopMsg ?? deadlineError(r.deadlineMin)}; the job did not finish in time and is stopped\n`); } catch { /* the log is gone */ }
        }
        // The job alone: it lets its GitHub writes in flight finish, then stops what it started (src/runner/exec.ts).
        r.proc.term();
        this.o.log(`job ${id}: stopping (${this.stopping ? "runner stopping" : deadline ? `${r.stopMsg} grace over` : r.lost ? "lease lost or its row ended elsewhere" : "cancel requested"})`);
      } else if (Date.now() - r.termAt >= this.o.killAfterMs) {
        r.proc.kill();
      }
    }
  }

  /** The pool's check of its workers, once it runs. */
  checkPool(): void {
    this.pool?.check();
  }

  /** The job is in too many worker crashes to run in the pool. */
  quarantined(id: number): boolean {
    return this.pool?.quarantined(id) ?? false;
  }

  /** The pool's reading for the job capacity (src/runner/capacity.ts), once it runs. */
  poolReading(): ReturnType<WorkerPool["reading"]> | undefined {
    return this.pool?.reading();
  }

  /** The deadline of a job of the step, in minutes: `items` its items, `limits` the settings it follows. Read before the job is claimed. */
  deadline(stepName: string, items: number | undefined, limits: DeadlineLimits): number {
    return this.maxMin(stepName, items, limits);
  }

  /**
   * The process of a job this process claimed (claimJob, with `logPath` and the claim number `epoch`); null when the pool has no
   * worker for it. `logCopy` copies its log from `logPath`; `deadlineMin`: its deadline (see `deadline`); `limits`: the settings
   * the job's deadlines follow, as the tick read them; `mode`: where it runs (JobMode).
   */
  async start(q: Pick<QueuedJob, "id">, stepName: string, epoch: number, logPath: string, logCopy: JobLogCopy, deadlineMin: number, limits: DeadlineLimits, mode: JobMode): Promise<{ pid: number | null } | null> {
    const id = q.id;
    const pool = mode === "pool" ? this.workerPool() : null;
    this.holdTimer ??= setInterval(() => void this.renew(), JOB_HOLD_MS / 3).unref();
    let ended = (_e: PoolEnd): void => {};
    /** Drops the job without recording its end (an abandoned in-process job). */
    let drop = (): void => {};
    const exited = new Promise<void>((resolve) => {
      drop = () => {
        this.running.delete(id);
        resolve();
      };
      ended = (e) => {
        const r = this.running.get(id);
        if (r) r.ended = true;
        void rootSection("job-end", () => this.finish(id, e, epoch))
          .catch((err) => {
            this.unrecorded.set(id, { e, epoch });
            this.o.log(`job ${id}: end not recorded: ${(err as Error).message}`);
          })
          // After the end is recorded (or not): resumeJob and the deadline notes append to the file first.
          .then(() => this.logs.copy(this.db, [logCopy], true).catch((err: Error) => this.o.log(`job ${id}: log not stored: ${err.message}`)))
          .finally(() => {
            this.running.delete(id);
            resolve();
          });
      };
    });
    let proc: JobProc;
    if (pool) {
      const started = section("pool-start", () => pool.start(id, logPath, deadlineMin, (e) => ended(e), stepName, { holder: this.holder, epoch }));
      if (!started) {
        // Claimed, but no worker took it (room() said there was): the job ends as one whose process did not start, and resumes.
        ended({ code: null, signal: null, spawnError: "No worker of the runner's pool took the job.", graceful: true });
        await exited;
        return null;
      }
      proc = { pid: started.pid, mode, term: () => pool.stop(id), kill: () => pool.kill(id), abandon: () => {} };
    } else if (mode === "inproc") {
      // The job's end is recorded once: at its run's end, or at a kill, which cuts its scope (its database and GitHub access
      // throw from then on) and does not wait for its step, which may never yield. The cut also starts the settle watch (job-run.ts),
      // so a step that never yields still reaches `onStuck` after `settleMs`.
      let once = false;
      const end = (e: PoolEnd): void => { if (!once) { once = true; ended(e); } };
      const run = section("inproc-start", () => runScopedJob({ db: this.db, id, lease: { holder: this.holder, epoch }, logPath, deadlineMin, step: stepName, ...(this.o.settleMs !== undefined && { settleMs: this.o.settleMs }), onStuck: (j) => this.o.onStuck?.(j) }));
      void run.done.then((code) => end({ code, signal: null, spawnError: null, graceful: false }));
      proc = {
        pid: undefined, mode,
        term: () => void run.job.stop(),
        kill: () => { run.cut(); end({ code: null, signal: "SIGKILL", spawnError: null, graceful: false }); },
        // Its end is not recorded: the lease runs out, and the job is taken back as after a crash.
        abandon: () => { once = true; run.cut(); drop(); return run.done.then(() => undefined, () => undefined); },
      };
    } else {
      const child = section("spawn", () => this.spawnJob(id, logPath, deadlineMin, { holder: this.holder, epoch }));
      // Registered before any await, so abandon() reaches every child that runs.
      let spawnError: string | null = null;
      child.on("error", (e) => (spawnError = e.message));
      child.on("close", (code, signal) => ended({ code, signal, spawnError, graceful: false }));
      proc = {
        pid: child.pid, mode,
        // The job process alone: it lets its GitHub writes in flight finish, then stops its process group (src/runner/exec.ts).
        term: () => { if (child.pid) try { process.kill(child.pid, "SIGTERM"); } catch { /* already gone */ } },
        kill: () => { if (child.pid) killGroup(child.pid, "SIGKILL"); },
        abandon: () => { if (child.pid) killGroup(child.pid, "SIGKILL"); },
      };
    }
    this.running.set(id, { proc, epoch, lost: false, ended: false, termAt: null, exited, startedAt: Date.now(), deadlineMin, logPath, logCopy, flaggedAt: null, noProgressMin: this.noProgressMin(stepName, limits), stopMsg: null, remoteWaitMs: 0, remoteSeen: null });
    this.o.log(`job ${id}: started (${proc.mode === "pool" ? "worker pool, " : ""}${proc.mode === "inproc" ? "in this process" : `pid ${proc.pid}`})`);
    return { pid: proc.pid ?? null };
  }

  /**
   * A process of the job's own: `autocraft-server runner exec <id>`, its own process group, its output to the job's log, and the
   * claim's `lease` in JOB_LEASE_ENV, which its writes are fenced to.
   */
  private spawnJob(id: number, logPath: string, deadlineMin: number, lease: JobLease): ChildProcess {
    const fd = openSync(logPath, "a");
    const viaRunner = forwardsListens(this.db);
    let child: ChildProcess;
    try {
      child = spawn(process.execPath, [CLI, "runner", "exec", String(id)], {
        detached: true,
        stdio: viaRunner ? ["ignore", fd, fd, "ipc"] : ["ignore", fd, fd],
        env: { ...dbEnv(this.o.dbTarget), [JOB_DEADLINE_ENV]: String(deadlineMin), [JOB_LEASE_ENV]: leaseEnvValue(lease), ...(viaRunner ? { [LISTEN_VIA_ENV]: "parent" } : {}) },
      });
    } finally {
      closeSync(fd);
    }
    niceChild(child, this.o.log);
    if (viaRunner) {
      forwardListens(this.db, child);
      // The job's per-path rows come over the same channel as it ends (src/runner/exec.ts); this process writes them.
      receivePaths(child);
    }
    return child;
  }

  /** The worker pool (src/runner/pool.ts), started at its first pooled job. */
  workerPool(): WorkerPool {
    this.pool ??= new WorkerPool({ db: this.db, dbTarget: this.o.dbTarget, logs: this.o.logs, killAfterMs: this.o.killAfterMs, forward: forwardsListens(this.db), log: this.o.log, ...(this.o.workers !== undefined && { size: this.o.workers }) });
    return this.pool;
  }

  /**
   * Records the end; a pooled job whose worker went away under it (`graceful`) resumes as after a runner stop. Nothing is recorded
   * once another process holds the job's lease (`epoch`: the claim number this process ran it under).
   */
  private async finish(id: number, e: PoolEnd, epoch: number): Promise<void> {
    const r = await endJob(this.db, id, e.code, e.signal, e.spawnError, this.stopping || e.graceful, { holder: this.holder, epoch });
    if (r) this.o.log(`job ${id}: ${r.state === "queued" ? "queued to resume" : r.state === "waiting" ? "parked" : r.state}${r.state === "failed" && r.error ? `: ${r.error}` : ""}`);
  }

  /** True when it recorded one. */
  async recordEnds(): Promise<boolean> {
    let some = false;
    for (const [id, { e, epoch }] of [...this.unrecorded]) {
      try {
        await this.finish(id, e, epoch);
        this.unrecorded.delete(id);
        some = true;
      } catch (err) {
        this.o.log(`job ${id}: end still not recorded: ${(err as Error).message}`);
      }
    }
    return some;
  }

  /**
   * Fencing, after the leader lease was lost (src/db/leader.ts): starts nothing more and kills every job's process group at
   * once (an in-process job's scope is cut), writing nothing. The new leader's recover() resumes or fails the jobs, as after a crash.
   * Resolves once the step work of the in-process jobs has unwound.
   */
  async abandon(): Promise<void> {
    this.stopping = true;
    this.stopRenewing();
    const unwound = [...this.running.values()].map((r) => r.proc.abandon());
    this.pool?.abandon();
    await Promise.all(unwound);
  }

  /** No more lease renewals: the jobs have ended, or their leases are left to run out (abandon). */
  private stopRenewing(): void {
    if (this.holdTimer) clearInterval(this.holdTimer);
    this.holdTimer = null;
  }

  /** Resolves when every running job has ended. */
  async idle(): Promise<void> {
    while (this.running.size) await Promise.all([...this.running.values()].map((r) => r.exited));
  }

  /**
   * Stops every running job (SIGTERM, then SIGKILL after the grace time) and waits for them; each unfinished job is queued to resume
   * (endJob). Their ends are recorded before the pool closes, which can take a worker's after-commit settle (HOST_CLOSE_MS) and
   * must not hold them back past the runner's stop time; then the pool closes and the ends not recorded yet are tried once more.
   */
  async stop(): Promise<void> {
    this.stopping = true;
    const cancels = exclusive(() => this.cancels());
    const timer = setInterval(() => void cancels.skip().catch((e) => this.o.log(`cancels: ${(e as Error).message}`)), 500);
    await cancels.run();
    await this.idle();
    clearInterval(timer);
    await this.recordEnds();
    await this.pool?.close();
    await this.recordEnds();
    this.stopRenewing();
  }
}
