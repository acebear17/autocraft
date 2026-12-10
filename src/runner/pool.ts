// The runner's worker pool: W long-lived worker processes (src/runner/worker-main.ts) that run jobs side by side, so a job costs
// its own memory and no process, database pool or listening connection of its own. The job host keeps every job's deadline,
// no-progress stop and cancel (src/runner/job-host.ts) and records every end with endJob; the pool maps them onto workers:
// - stop: the job stops as SIGTERM stopped its own process (src/runner/exec.ts ScopedJob.stop); `ended` carries its exit code.
// - kill (a job that did not end within the runner's kill time): its worker is restarted. The worker's other jobs stop
//   gracefully and resume (endJob with `stopping`); once they ended the worker is stopped with SIGTERM, so the database's
//   after-commit work it still runs settles (src/runner/worker-main.ts), and it is killed at the kill time; a worker that
//   stopped beating cannot handle SIGTERM and is killed at once. When a restarted worker has exited, what its jobs started
//   and left running (children that ignore SIGTERM) is killed with its process group.
// - a worker that exits by itself takes its jobs with it: each resumes as after a stop, and a job in QUARANTINE_CRASHES worker
//   crashes runs in a process of its own from then on.
// - a worker whose beat stops (a job blocks its event loop) is restarted the same way; one that reports an ended job's work
//   still running (`stuck`) takes no new jobs and is replaced once its jobs have ended.
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, openSync, readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { niceChild } from "./nice.ts";
import { fileURLToPath } from "node:url";
import type { Db } from "../db/index.ts";
import { dbEnv } from "../db/open.ts";
import { EXCLUSIVE_AT_ONCE, POOL_MAX } from "../db/postgres.ts";
import { forwardListens, LISTEN_VIA_ENV } from "../db/ipc-listener.ts";
import { receivePaths } from "../db/path-meter.ts";
import { envVar } from "../env.ts";
import type { JobLease } from "./job-scope.ts";
import { BEAT_MS, HOST_CLOSE_MS, isPoolMessage, POOL_KIND, WORKER_LAG_MAX_MS, type FromWorker, type ToWorker } from "./worker-main.ts";

const CLI = fileURLToPath(new URL("../cli.ts", import.meta.url));

/**
 * The database connections the runner's workers may hold in all (AUTOCRAFT_DB_CONNECTIONS_RUNNER): by default what a server of
 * 200 connections leaves beside six replicas of the other processes at about 24 each.
 */
export const WORKER_CONNECTIONS_DEFAULT = 200 - 6 * 24;

/** The CPUs this process may use: the container's CPU limit (cgroup v2 cpu.max) when lower than the CPUs it may run on. */
export function cpuLimit(): number {
  const n = availableParallelism();
  try {
    const [quota, period] = readFileSync("/sys/fs/cgroup/cpu.max", "utf8").trim().split(/\s+/);
    if (quota !== "max" && Number(quota) > 0 && Number(period) > 0) return Math.max(1, Math.min(n, Math.ceil(Number(quota) / Number(period))));
  } catch { /* no cgroup v2 limit to read */ }
  return n;
}

/**
 * Worker processes: AUTOCRAFT_RUNNER_WORKERS, else one per CPU of the container's limit but one, from 2 to 8; 2 on SQLite, where
 * writes go one at a time anyway. On Postgres at most as many as the connection budget holds, each with its pool and its lock
 * connections (src/db/postgres.ts), and at least 1.
 */
export function poolSize(dialect: "sqlite" | "postgres", n: number = cpuLimit()): number {
  const set = Number(envVar("RUNNER_WORKERS"));
  const want = Number.isInteger(set) && set > 0 ? Math.min(set, 32) : dialect === "sqlite" ? 2 : Math.min(8, Math.max(2, n - 1));
  if (dialect === "sqlite") return want;
  const budget = Number(envVar("DB_CONNECTIONS_RUNNER"));
  const total = Number.isInteger(budget) && budget > 0 ? budget : WORKER_CONNECTIONS_DEFAULT;
  return Math.max(1, Math.min(want, Math.floor(total / (POOL_MAX.worker + EXCLUSIVE_AT_ONCE))));
}

/** Jobs one worker runs at once (AUTOCRAFT_RUNNER_WORKER_JOBS, default 24). */
export const workerJobs = (): number => Number(envVar("RUNNER_WORKER_JOBS")) || 24;
/** A worker whose resident memory is above this (AUTOCRAFT_RUNNER_WORKER_MB, default 3072) takes no new job. */
export const workerMaxMb = (): number => Number(envVar("RUNNER_WORKER_MB")) || 3072;
/** Jobs a worker gets before the next worker starts: below it jobs share a worker's memory, above it they spread over the workers. */
export const WORKER_PACK = 8;
export { WORKER_LAG_MAX_MS };
/** A worker with no beat for this long is restarted: a job blocks its event loop (or it never got ready). */
export const WORKER_HUNG_MS = 60_000;
/**
 * How long a worker given SIGTERM may take to exit once its jobs have ended: it waits up to HOST_CLOSE_MS for the workspace host
 * to give its leases up and as long again for the database's after-commit work (src/runner/worker-main.ts), plus a margin.
 */
export const WORKER_STOP_MS = 2 * HOST_CLOSE_MS + 2_000;
/** Worker crashes a job may be in before it runs in a process of its own. */
export const QUARANTINE_CRASHES = 2;

/** How a pooled job ended, in endJob's terms. `graceful`: its worker went away under it, so it resumes as after a stop. */
export type PoolEnd = { code: number | null; signal: NodeJS.Signals | null; spawnError: string | null; graceful: boolean };

/** What the runner's capacity reading takes from the pool (src/runner/capacity.ts). */
export type PoolReading = { workers: number; jobs: number; rssMb: number; lagMs: number; room: number };

type Entry = { id: number; step: string | null; onEnd: (e: PoolEnd) => void; killed: boolean };
type Worker = {
  n: number;
  child: ChildProcess;
  ready: boolean;
  queue: ToWorker[];
  jobs: Map<number, Entry>;
  /** Takes no new job; replaced once its jobs ended. */
  retiring: boolean;
  /**
   * Restarting: its jobs are stopping. Once they ended it is stopped with SIGTERM, so the database's after-commit work settles
   * before it exits; it is killed at `killAt`, which then is at least WORKER_STOP_MS after that stop.
   */
  killAt: number | null;
  /** A restarting worker's stop (SIGTERM) after its jobs ended has begun: `killAt` was moved to leave it time to settle. */
  stopping: boolean;
  beatAt: number;
  rssMb: number;
  lagMs: number;
  /** Workspaces whose tool calls it hosts (src/build/workspace-host.ts), as of its last beat. */
  hosts: number;
  /** The `fewest` last sent to it (ToWorker hosts); undefined before the first. */
  fewest: number | null | undefined;
  exited: Promise<void>;
};

export class WorkerPool {
  readonly size: number;
  readonly #o: { db: Db; dbTarget: string; logs: string; killAfterMs: number; forward: boolean; log: (line: string) => void };
  readonly #workers = new Map<number, Worker>();
  readonly #crashes = new Map<number, number>();
  #closing = false;

  constructor(o: { db: Db; dbTarget: string; logs: string; killAfterMs: number; forward: boolean; log: (line: string) => void; size?: number }) {
    this.size = o.size ?? poolSize(o.db.dialect);
    this.#o = o;
  }

  /** The job ran in QUARANTINE_CRASHES worker crashes: it runs in a process of its own. */
  quarantined(id: number): boolean {
    return (this.#crashes.get(id) ?? 0) >= QUARANTINE_CRASHES;
  }

  /** How many more jobs the pool takes now: the room of workers that take jobs, and of the workers not started yet. */
  room(): number {
    let n = (this.size - [...this.#workers.values()].filter((w) => !w.retiring && w.killAt === null).length) * workerJobs();
    for (const w of this.#workers.values()) if (this.#takes(w)) n += workerJobs() - w.jobs.size;
    return Math.max(0, n);
  }

  reading(): PoolReading {
    const ws = [...this.#workers.values()];
    return { workers: ws.length, jobs: ws.reduce((s, w) => s + w.jobs.size, 0), rssMb: ws.reduce((s, w) => s + w.rssMb, 0), lagMs: Math.max(0, ...ws.map((w) => w.lagMs)), room: this.room() };
  }

  /** Each pooled job's worker pid, for the scale reading. */
  pids(): Map<number, number | undefined> {
    const out = new Map<number, number | undefined>();
    for (const w of this.#workers.values()) for (const id of w.jobs.keys()) out.set(id, w.child.pid);
    return out;
  }

  #takes(w: Worker): boolean {
    return !w.retiring && w.killAt === null && w.jobs.size < workerJobs() && w.rssMb < workerMaxMb() && w.lagMs < WORKER_LAG_MAX_MS;
  }

  /**
   * Keeps a worker that takes workspaces running while the workers host workspace tool calls (setting workspace_tool_host
   * `pool`), so the runner itself never serves them, whether or not jobs run in the pool: starts one when none runs, and
   * another, up to the pool's size, when every running one lags (it takes no new workspace).
   */
  host(): void {
    if (this.#closing) return;
    const live = [...this.#workers.values()].filter((w) => !w.retiring && w.killAt === null);
    if (live.some((w) => !w.ready || w.lagMs < WORKER_LAG_MAX_MS)) return;
    if (live.length && live.length >= this.size) return;
    const w = this.#spawn();
    if (live.length) this.#o.log(`runner: every worker lags (event-loop delay p99 ${Math.min(...live.map((x) => x.lagMs))} ms or more); worker ${w.n} starts to host workspaces`);
  }

  /** Tells each worker the fewest workspaces another worker that takes them hosts, so a free workspace goes to the one hosting fewest. */
  #spread(): void {
    const ws = [...this.#workers.values()].filter((w) => w.ready && !w.retiring && w.killAt === null);
    const taking = ws.filter((w) => w.lagMs < WORKER_LAG_MAX_MS);
    for (const w of ws) {
      const others = taking.filter((x) => x !== w).map((x) => x.hosts);
      const fewest = others.length ? Math.min(...others) : null;
      if (fewest === w.fewest) continue;
      w.fewest = fewest;
      this.#send(w, { k: POOL_KIND, op: "hosts", fewest });
    }
  }

  /**
   * Starts claimed job `id`: on the fullest worker with fewer than WORKER_PACK jobs, so a few jobs share one worker's memory;
   * once every worker has that many, on a new worker while fewer than `size` run, then on the one with the fewest. Null when no
   * worker takes one (room() is 0). `onEnd` is called once. `lease`: the claim's, which the job's writes are fenced to.
   */
  start(id: number, logPath: string, deadlineMin: number, onEnd: (e: PoolEnd) => void, step?: string, lease?: JobLease): { pid: number | undefined } | null {
    if (this.#closing) return null;
    const taking = [...this.#workers.values()].filter((x) => this.#takes(x));
    const live = [...this.#workers.values()].filter((x) => !x.retiring && x.killAt === null).length;
    let w = taking.filter((x) => x.jobs.size < WORKER_PACK).sort((a, b) => b.jobs.size - a.jobs.size)[0];
    if (!w && live < this.size) w = this.#spawn();
    w ??= taking.sort((a, b) => a.jobs.size - b.jobs.size)[0];
    if (!w) return null;
    w.jobs.set(id, { id, step: step ?? null, onEnd, killed: false });
    this.#send(w, { k: POOL_KIND, op: "start", id, logPath, deadlineMin, ...(step !== undefined && { step }), ...(lease && { holder: lease.holder, epoch: lease.epoch }) });
    return { pid: w.child.pid };
  }

  /** Stops the job (as SIGTERM stopped its process). */
  stop(id: number): void {
    const w = this.#workerOf(id);
    if (w) this.#stopJob(w, id);
  }

  /**
   * Sends the job its stop. A job whose start still waits for its worker to get ready never ran: it ends at once, as a stopped
   * job, instead of waiting out a worker start that may take longer than the runner's kill time.
   */
  #stopJob(w: Worker, id: number): void {
    const e = w.jobs.get(id);
    if (!e) return;
    if (!w.queue.some((m) => m.op === "start" && m.id === id)) {
      this.#send(w, { k: POOL_KIND, op: "stop", id });
      return;
    }
    w.queue = w.queue.filter((m) => !("id" in m && m.id === id));
    w.jobs.delete(id);
    e.onEnd({ code: 143, signal: null, spawnError: null, graceful: w.killAt !== null && !e.killed });
  }

  /** The job did not end within the kill time: its worker is restarted, and the job ends as a killed process did. */
  kill(id: number): void {
    const w = this.#workerOf(id);
    if (!w) return;
    const e = w.jobs.get(id);
    if (e) e.killed = true;
    this.#restart(w, `job ${id} did not stop`);
  }

  /**
   * Restarts: every job of the worker stops (as SIGTERM stopped its process), and the worker is stopped with SIGTERM once they
   * ended, or killed after the kill time. Its jobs then resume as after a stop, but for one the runner killed.
   */
  #restart(w: Worker, why: string): void {
    if (w.killAt !== null) return;
    w.killAt = Date.now() + this.#o.killAfterMs;
    this.#o.log(`runner: worker ${w.n} (pid ${w.child.pid}) restarts: ${why}; its ${w.jobs.size} jobs stop and resume${w.jobs.size ? `: ${[...w.jobs.values()].map((j) => `${j.id}${j.step ? ` ${j.step}` : ""}`).join(", ")}` : ""}`);
    for (const id of [...w.jobs.keys()]) this.#stopJob(w, id);
    if (!w.jobs.size) this.#stopIdle(w, Date.now());
  }

  /**
   * Stops a restarting worker whose jobs have ended: SIGTERM, so its after-commit work settles, with its kill time moved to
   * leave it WORKER_STOP_MS from the first signal (the jobs' stop may have used up the time the restart began with). A worker
   * whose beat stopped has its event loop blocked and cannot handle SIGTERM: it is killed at once.
   */
  #stopIdle(w: Worker, nowMs: number): void {
    if (!w.stopping) {
      w.stopping = true;
      if (w.killAt !== null) w.killAt = Math.max(w.killAt, nowMs + WORKER_STOP_MS);
    }
    this.#killWorker(w, this.#blocked(w, nowMs) ? "SIGKILL" : "SIGTERM");
  }

  /** The worker's event loop is blocked: its beat is missing for 3 beats (it beats every BEAT_MS also while it stops). */
  #blocked(w: Worker, nowMs: number): boolean {
    return nowMs - w.beatAt > 3 * BEAT_MS;
  }

  /** Restarts workers whose beat stopped, kills restarting workers past their kill time, and replaces drained retiring ones. */
  check(nowMs: number = Date.now()): void {
    for (const w of this.#workers.values()) {
      if (w.killAt !== null) {
        if (nowMs >= w.killAt) this.#killWorker(w);
        else if (!w.jobs.size) this.#stopIdle(w, nowMs);
      } else if (nowMs - w.beatAt > Math.max(WORKER_HUNG_MS, 3 * BEAT_MS)) this.#restart(w, w.ready ? `no beat for ${Math.round((nowMs - w.beatAt) / 1000)} s` : "not ready in time");
      else if (w.retiring && !w.jobs.size) this.#killWorker(w, "SIGTERM");
    }
  }

  /** Fencing: kills every worker's process group at once, writing nothing (JobHost.abandon, src/runner/job-host.ts). */
  abandon(): void {
    this.#closing = true;
    for (const w of this.#workers.values()) killGroup(w.child.pid, "SIGKILL");
  }

  /** Once no job runs: stops the workers and waits for them. */
  async close(): Promise<void> {
    this.#closing = true;
    // A worker with no job is stopped with SIGTERM so its after-commit work settles; nothing else drives the kill time while the
    // runner stops, so one that does not exit within WORKER_STOP_MS (or cannot handle the signal) is killed here.
    const timers: NodeJS.Timeout[] = [];
    const now = Date.now();
    for (const w of this.#workers.values()) {
      if (w.jobs.size || this.#blocked(w, now)) this.#killWorker(w);
      else {
        this.#killWorker(w, "SIGTERM");
        timers.push(setTimeout(() => this.#killWorker(w), WORKER_STOP_MS));
      }
    }
    await Promise.all([...this.#workers.values()].map((w) => w.exited));
    for (const t of timers) clearTimeout(t);
  }

  #workerOf(id: number): Worker | undefined {
    for (const w of this.#workers.values()) if (w.jobs.has(id)) return w;
    return undefined;
  }

  #send(w: Worker, m: ToWorker): void {
    if (!w.ready) {
      w.queue.push(m);
      return;
    }
    if (w.child.connected) w.child.send(m, undefined, undefined, () => undefined);
  }

  #killWorker(w: Worker, signal: NodeJS.Signals = "SIGKILL"): void {
    killGroup(w.child.pid, signal);
  }

  #spawn(): Worker {
    let n = 0;
    while (this.#workers.has(n)) n++;
    const fd = openSync(join(this.#o.logs, `worker-${n}.log`), "a");
    let child: ChildProcess;
    try {
      // Its own process group, as a job's process had: a restart stops everything its jobs started.
      child = spawn(process.execPath, [CLI, "runner", "worker", String(n)], {
        detached: true,
        stdio: ["ignore", fd, fd, "ipc"],
        env: { ...dbEnv(this.#o.dbTarget), ...(this.#o.forward ? { [LISTEN_VIA_ENV]: "parent" } : {}) },
      });
    } finally {
      closeSync(fd);
    }
    niceChild(child, this.#o.log);
    if (this.#o.forward) forwardListens(this.#o.db, child);
    let spawnError: string | null = null;
    const w: Worker = { n, child, ready: false, queue: [], jobs: new Map(), retiring: false, killAt: null, stopping: false, beatAt: Date.now(), rssMb: 0, lagMs: 0, hosts: 0, fewest: undefined, exited: Promise.resolve() };
    child.on("error", (e) => (spawnError = e.message));
    child.on("message", (m: unknown) => {
      if (isPoolMessage(m)) this.#onMessage(w, m as FromWorker);
    });
    // The per-path rows of its jobs, sent after each job and each minute (src/runner/worker-main.ts); this process writes them.
    receivePaths(child);
    w.exited = new Promise<void>((resolve) => {
      child.on("close", (code, signal) => {
        if (this.#workers.get(n) === w) this.#workers.delete(n);
        this.#spread();
        const ordered = w.killAt !== null || w.retiring || this.#closing;
        const how = spawnError ?? (signal ? `ended on ${signal}` : `exited with code ${code}`);
        if (w.jobs.size) this.#o.log(`runner: worker ${n} (pid ${child.pid}) ${how} with ${w.jobs.size} jobs${ordered ? "" : "; they resume"}`);
        for (const e of w.jobs.values()) {
          if (!ordered) this.#crashes.set(e.id, (this.#crashes.get(e.id) ?? 0) + 1);
          // A killed job ends as a killed process did; the others resume as after a stop.
          e.onEnd(e.killed ? { code: null, signal: "SIGKILL", spawnError: null, graceful: false } : { code: null, signal: signal ?? "SIGKILL", spawnError: `The job's worker process ${how}.`, graceful: true });
        }
        w.jobs.clear();
        // A restart stops everything its jobs started: what ignored SIGTERM, or ended with a job that was not cut, is killed with the group.
        if (w.killAt !== null) killGroup(child.pid, "SIGKILL");
        resolve();
      });
    });
    this.#workers.set(n, w);
    return w;
  }

  #onMessage(w: Worker, m: FromWorker): void {
    if (m.op === "ready") {
      w.ready = true;
      w.beatAt = Date.now();
      for (const q of w.queue.splice(0)) this.#send(w, q);
    } else if (m.op === "beat") {
      w.beatAt = Date.now();
      w.rssMb = m.rssMb;
      w.lagMs = m.lagMs;
      w.hosts = m.hosts;
      this.#spread();
    } else if (m.op === "ended") {
      const e = w.jobs.get(m.id);
      if (!e) return;
      w.jobs.delete(m.id);
      this.#crashes.delete(m.id);
      // A sibling stopped by its worker's restart resumes as after a stop.
      e.onEnd({ code: m.code, signal: null, spawnError: null, graceful: w.killAt !== null && !e.killed });
      if (w.killAt !== null && !w.jobs.size) this.#stopIdle(w, Date.now());
    } else if (m.op === "stuck") {
      if (!w.retiring) this.#o.log(`runner: worker ${w.n} (pid ${w.child.pid}) takes no new jobs: the work of ended job ${m.id} still runs; it is replaced once its jobs ended`);
      w.retiring = true;
      if (!w.jobs.size) this.#killWorker(w, "SIGTERM");
    }
  }
}

function killGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid) return;
  try { process.kill(-pid, signal); } catch { /* gone */ }
}
