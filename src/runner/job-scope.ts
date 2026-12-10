// The scope of one running job: what a job process held for itself when every job had a process of its own, now held per job
// so several jobs share one worker process (src/runner/pool.ts). Code a job runs reads its job's state through AsyncLocalStorage:
// its abort signal, its log, the child processes it started, and the per-job state of other modules (`scoped`). Outside a job
// (the dashboard, the runner's own work, a command) the same accessors read one process-wide instance. A job the runner claimed
// carries the lease of its claim (`lease`: holder and claim number), so the database fence (src/db/fence.ts) refuses its writes
// once another holder has claimed the job; a command-line run has none.
//
// A leaf module: it imports nothing from src/, so the database layer and the GitHub write gate may read it.
import { AsyncLocalStorage } from "node:async_hooks";
import type { ChildProcess } from "node:child_process";
import { subscribe } from "node:diagnostics_channel";
import { readdirSync, readFileSync } from "node:fs";
import { format } from "node:util";

/** Thrown by database and GitHub access of a job whose end is recorded: its leftover work unwinds without writing anything. */
export class JobEndedError extends Error {
  constructor(id: number) {
    super(`job ${id} has ended`);
    this.name = "JobEndedError";
  }
}

const als = new AsyncLocalStorage<JobScope>();

/** The lease a job runs under (src/data/jobs/leases.ts): the process that claimed it and the claim's number (`hold_epoch`). */
export type JobLease = { readonly holder: string; readonly epoch: number };

/** How the runner hands a job in a process of its own (`runner exec`) its lease: `<epoch>:<holder>`. */
export const JOB_LEASE_ENV = "AUTOCRAFT_JOB_LEASE";

export const leaseEnvValue = (lease: JobLease): string => `${lease.epoch}:${lease.holder}`;

/** The lease JOB_LEASE_ENV carries, or null when it is unset or malformed. */
export function parseLeaseEnv(text: string | undefined): JobLease | null {
  const m = /^([0-9]{1,15}):(.+)$/s.exec(text ?? "");
  return m ? { holder: m[2]!, epoch: Number(m[1]) } : null;
}

/** One running job's state. */
export class JobScope {
  readonly jobId: number;
  /** The lease of the claim the job runs under; null for a run no claim leased (a command-line run). */
  readonly lease: JobLease | null;
  /** The processes the job started that have not exited. */
  readonly children = new Set<ChildProcess>();
  /** GitHub writes of the job parked by the stop (src/github/write.ts); a job whose leftover work waits only there has settled. */
  parked = 0;
  readonly #abort = new AbortController();
  readonly #slots = new Map<symbol, unknown>();
  readonly #ends = new Set<() => void>();
  readonly #write: (text: string) => void;
  #ended = false;
  #cut = false;

  /** `write`: where the job's log output goes. `lease`: the claim's lease, which the database fence checks its writes against. */
  constructor(jobId: number, write: (text: string) => void, lease: JobLease | null = null) {
    this.jobId = jobId;
    this.lease = lease;
    this.#write = write;
  }

  /** Aborts when the job ends. */
  get signal(): AbortSignal {
    return this.#abort.signal;
  }

  get ended(): boolean {
    return this.#ended;
  }

  /** Ended while its step still ran (end with `cut`): its database and GitHub access throw JobEndedError. */
  get cut(): boolean {
    return this.#cut;
  }

  /** Appends to the job's log. */
  write(text: string): void {
    this.#write(text);
  }

  /** Runs `fn` as this job: everything it starts, awaits or schedules reads this scope. */
  run<T>(fn: () => T): T {
    return als.run(this, fn);
  }

  /** The job's value of slot `key`, made by `init` on first use. */
  slot<T>(key: symbol, init: () => T): T {
    if (!this.#slots.has(key)) this.#slots.set(key, init());
    return this.#slots.get(key) as T;
  }

  /** Calls `fn` once when the job ends (at once if it has); returns what cancels the call. */
  onEnd(fn: () => void): () => void {
    if (this.#ended) {
      fn();
      return () => {};
    }
    this.#ends.add(fn);
    return () => void this.#ends.delete(fn);
  }

  /**
   * Ends the job once its outcome is stored; the end callbacks run. With `cut` (its step still runs: the job was stopped) it ends
   * as the exit of its process ended it: from now on its database and GitHub access throw JobEndedError, its signal aborts and
   * its child processes are stopped. Without, what it left running goes on: work it started that other jobs share (a cache's
   * read, a poller, a build others await) is not its own to stop.
   */
  end(o: { cut: boolean }): void {
    if (this.#ended) return;
    this.#ended = true;
    this.#cut = o.cut;
    if (o.cut) this.#abort.abort(new JobEndedError(this.jobId));
    for (const fn of [...this.#ends]) {
      try { fn(); } catch { /* a callback's failure ends nothing else */ }
    }
    this.#ends.clear();
    if (o.cut) this.killChildren();
  }

  /**
   * Stops the job's child processes and what they started: SIGTERM now, SIGKILL for those left after `graceMs`. Returns how many
   * were running.
   */
  killChildren(graceMs = 3000): number {
    const pids = [...this.children].filter((c) => c.pid !== undefined && c.exitCode === null && c.signalCode === null).map((c) => c.pid!);
    if (!pids.length) return 0;
    const tree = processTree(pids);
    signalAll(tree, pids, "SIGTERM");
    // Processes the first pass reached may have lost their parent since: the second pass signals both lists.
    setTimeout(() => signalAll([...new Set([...tree, ...processTree(pids)])], pids, "SIGKILL"), graceMs).unref();
    return pids.length;
  }
}

/** The running job's scope, or null outside a job. */
export const currentScope = (): JobScope | null => als.getStore() ?? null;

/**
 * Runs `fn` as no job's: for work one job starts that others share (a process-wide cache's read, an in-flight build others
 * await), so the end of the job that happened to start it neither refuses its database access nor stops its child processes.
 */
export const outsideJob = <T>(fn: () => T): T => als.exit(fn);

/** Throws JobEndedError when the code calling it belongs to a job that was stopped and has ended (JobScope.cut). */
export function refuseEnded(): void {
  const s = als.getStore();
  if (s?.cut) throw new JobEndedError(s.jobId);
}

const root = new Map<symbol, unknown>();

/**
 * A module's per-job state: the accessor returns the running job's instance (made by `init` on first use in that job), or the
 * process's own outside a job.
 */
export function scoped<T>(init: () => T): () => T {
  const key = Symbol();
  return () => {
    const s = als.getStore();
    if (s) return s.slot(key, init);
    if (!root.has(key)) root.set(key, init());
    return root.get(key) as T;
  };
}

// Every child process a job starts joins its scope; one started after the job ended is stopped at once.
subscribe("child_process", (m) => {
  const s = als.getStore();
  const child = (m as { process?: ChildProcess }).process;
  if (!s || !child) return;
  s.children.add(child);
  child.once("exit", () => s.children.delete(child));
  if (s.cut) queueMicrotask(() => s.killChildren(0));
});

/** `pids` and every process under them (Linux /proc); just `pids` where /proc cannot be read. */
function processTree(pids: number[]): number[] {
  const kids = new Map<number, number[]>();
  try {
    for (const name of readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const stat = readFileSync(`/proc/${name}/stat`, "utf8");
        const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
        const list = kids.get(ppid) ?? [];
        list.push(Number(name));
        kids.set(ppid, list);
      } catch { /* exited meanwhile */ }
    }
  } catch {
    return pids;
  }
  const out = new Set<number>();
  const walk = (p: number): void => {
    if (out.has(p)) return;
    out.add(p);
    for (const k of kids.get(p) ?? []) walk(k);
  };
  for (const p of pids) walk(p);
  return [...out];
}

function signalAll(tree: number[], leaders: number[], signal: NodeJS.Signals): void {
  // A child started detached leads a process group of its own: the group reaches what /proc no longer links to it.
  for (const p of leaders) {
    try { process.kill(-p, signal); } catch { /* not a group leader, or gone */ }
  }
  for (const p of tree) {
    try { process.kill(p, signal); } catch { /* gone */ }
  }
}

/**
 * Routes console output to the running job's log: a worker process (src/runner/worker-main.ts) runs several jobs, and each
 * job's lines go to its own log as when its process's output was the log. Output outside a job, or after the job ended
 * (marked so), goes where it went before.
 */
export function routeConsoleToJobs(): void {
  const route = (name: "log" | "info" | "debug" | "warn" | "error"): void => {
    const original = console[name].bind(console);
    console[name] = (...args: unknown[]) => {
      const s = als.getStore();
      if (!s) return original(...args);
      if (s.ended) return original(`job ${s.jobId} (ended):`, ...args);
      s.write(`${format(...args)}\n`);
    };
  };
  for (const n of ["log", "info", "debug", "warn", "error"] as const) route(n);
}
