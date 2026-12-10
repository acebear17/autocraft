// `autocraft-server runner worker <n>`: one process of the runner's worker pool (src/runner/pool.ts). It runs the jobs the
// runner sends it side by side, each in its own scope (src/runner/job-scope.ts) with its own log file, on one database pool
// (role `worker`) and the runner's listening connection (src/db/ipc-listener.ts). Messages on the IPC channel:
//   runner → worker  start {id, step, logPath, deadlineMin, holder, epoch}  stop {id}  hosts {fewest}
//   worker → runner  ready  ended {id, code}  stuck {id}  beat {rssMb, lagMs, jobs, hosts}; and path-stats {rows} (src/db/path-meter.ts)
// `ended` carries the exit code the job's own process would have exited with (src/runner/exec.ts), so the runner records
// every end the same way (endJob). `holder` and `epoch` are the lease of the runner's claim, which the job's writes are fenced
// to (src/db/fence.ts).
import { appendFileSync } from "node:fs";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { startWorkspaceHost, toolHostMode, type WorkspaceHost } from "../build/workspace-host.ts";
import { openDb } from "../db/open.ts";
import { handOffPaths, startPathFlush } from "../db/path-meter.ts";
import { routeConsoleToJobs } from "./job-scope.ts";
import { runScopedJob, SETTLE_MS, stallName, watchJobStalls, type JobRun } from "./job-run.ts";

export { SETTLE_MS, STALL_LOG_MS } from "./job-run.ts";

export const POOL_KIND = "pool";
export type ToWorker =
  | { k: typeof POOL_KIND; op: "start"; id: number; step?: string; logPath: string; deadlineMin: number; holder?: string; epoch?: number }
  | { k: typeof POOL_KIND; op: "stop"; id: number }
  /** The fewest workspaces another worker that takes workspaces hosts; null when no other takes them. */
  | { k: typeof POOL_KIND; op: "hosts"; fewest: number | null };
export type FromWorker =
  | { k: typeof POOL_KIND; op: "ready" }
  | { k: typeof POOL_KIND; op: "ended"; id: number; code: number }
  | { k: typeof POOL_KIND; op: "stuck"; id: number }
  | { k: typeof POOL_KIND; op: "beat"; rssMb: number; lagMs: number; jobs: number[]; hosts: number };

export const isPoolMessage = (m: unknown): m is { k: typeof POOL_KIND; op: string } =>
  typeof m === "object" && m !== null && (m as { k?: unknown }).k === POOL_KIND && typeof (m as { op?: unknown }).op === "string";

/** How often a worker reports its memory, event-loop delay and jobs. */
export const BEAT_MS = 2000;
/** A worker whose event-loop delay (p99 over a beat) is above this takes no new job or workspace: its jobs already wait for each other. */
export const WORKER_LAG_MAX_MS = 500;
/**
 * How long a worker waits, per workspace it hosts beyond the fewest another worker hosts, before it takes a free workspace
 * (at most HOST_YIELD_MAX_MS): the worker hosting fewer takes it first, so the workspaces spread over the workers.
 */
export const HOST_YIELD_MS = 100;
export const HOST_YIELD_MAX_MS = 1_000;
/**
 * Longest wait at a stop for the workspace host to give its serve leases up; then, once the jobs have ended, as long again for
 * the database's after-commit work left running in the background (Db.settled).
 */
export const HOST_CLOSE_MS = 5_000;

export async function workerMain(o: { settleMs?: number } = {}): Promise<void> {
  const settleMs = o.settleMs ?? SETTLE_MS;
  const send = (m: FromWorker): void => {
    if (process.connected) process.send!(m, undefined, undefined, () => undefined);
  };
  routeConsoleToJobs();
  const jobs = new Map<number, JobRun>();
  const waiting: ToWorker[] = [];
  let db: Awaited<ReturnType<typeof openDb>> | null = null;
  /** The runner's last `hosts` message: the fewest workspaces another hosting worker holds. */
  let fewest: number | null = null;

  const start = (m: Extract<ToWorker, { op: "start" }>): void => {
    if (jobs.has(m.id) || !db) return;
    // The runner always sends both; one without the other is a broken hand-off, and the job does not run without its fence.
    if ((m.holder === undefined) !== (m.epoch === undefined)) {
      const line = `job ${m.id}: start message has only one of holder and epoch; not running the job without its fence`;
      console.error(line);
      try { appendFileSync(m.logPath, `${line}\n`); } catch { /* the line is on the worker's own output */ }
      send({ k: POOL_KIND, op: "ended", id: m.id, code: 1 });
      return;
    }
    const lease = m.holder !== undefined && m.epoch !== undefined ? { holder: m.holder, epoch: m.epoch } : null;
    // A job whose ended work still runs SETTLE_MS later is reported, and the runner retires the worker once its other jobs ended.
    const run = runScopedJob({ db, id: m.id, lease, logPath: m.logPath, deadlineMin: m.deadlineMin, step: m.step ?? null, settleMs, onStuck: (id) => send({ k: POOL_KIND, op: "stuck", id }) });
    jobs.set(m.id, run);
    void run.done.then(async (code) => {
      // The job's per-path rows first, so the runner has them when it records the end. It stays in `jobs` until `ended` is sent,
      // so a stop of the worker does not exit in between and leave a finished job to be resumed.
      await handOffPaths(null);
      jobs.delete(m.id);
      send({ k: POOL_KIND, op: "ended", id: m.id, code });
    });
  };
  const handle = (m: ToWorker): void => {
    if (m.op === "start") start(m);
    else if (m.op === "stop") void jobs.get(m.id)?.job.stop();
    else if (m.op === "hosts") fewest = m.fewest;
  };
  // Attached before the database opens, so no start is lost; starts wait for it.
  process.on("message", (m: unknown) => {
    if (!isPoolMessage(m)) return;
    if (db) handle(m as ToWorker);
    else waiting.push(m as ToWorker);
  });
  // The runner is gone: its successor resumes the jobs (recoverJobs); what they started stops with this process.
  process.on("disconnect", () => {
    for (const r of jobs.values()) r.scope.killChildren(0);
    process.exit(1);
  });
  const hostStop = new AbortController();
  let host: WorkspaceHost | null = null;
  // A stop of the worker stops each job as SIGTERM stopped a job's process, and gives up the serve leases of the workspaces it
  // hosts where nothing runs, so other workers take them at once. Once all its jobs have ended and the leases are given up, it
  // waits up to HOST_CLOSE_MS for the after-commit work its jobs' writes left running in the background (re-checks of freed
  // workspaces, a gate's build cancel, an item's re-step), which the exit would lose, then exits. The pool signals a retiring or
  // restarting worker again at each check, and once more at its close: a stop already under way ignores those.
  let stopping = false;
  process.on("SIGTERM", () => {
    if (stopping) return;
    stopping = true;
    hostStop.abort();
    let closed = false;
    let timer: NodeJS.Timeout | undefined;
    void Promise.race([
      host?.close().catch(() => undefined),
      // The database may be gone: the leases then run out, or are taken over once this process has exited.
      new Promise<void>((r) => { timer = setTimeout(r, HOST_CLOSE_MS); }),
    ]).then(() => { clearTimeout(timer); closed = true; });
    for (const r of jobs.values()) void r.job.stop();
    const leave = setInterval(() => {
      if (jobs.size || !closed) return;
      clearInterval(leave);
      void settleThenExit();
    }, 100);
    leave.unref();
  });
  const settleThenExit = async (): Promise<void> => {
    let limit: NodeJS.Timeout | undefined;
    const settled = await Promise.race([
      // Nothing to wait for when the database never opened. settled() never rejects: each callback's error is logged.
      (db?.settled() ?? Promise.resolve()).then(() => true),
      new Promise<boolean>((r) => { limit = setTimeout(() => r(false), HOST_CLOSE_MS); }),
    ]);
    clearTimeout(limit);
    if (!settled) console.error(`worker: the database's after-commit work still runs ${HOST_CLOSE_MS / 1000} s after the jobs ended; exiting without it`);
    process.exit(0);
  };

  db = await openDb();
  const opened = db;
  const lag = monitorEventLoopDelay({ resolution: 20 });
  lag.enable();
  let lagMs = 0;
  // Serves leased model calls' workspace tool calls under the setting workspace_tool_host `pool` (src/build/workspace-host.ts); a
  // workspace this process held is taken over by another holder once the process has exited. A worker whose event loop lags
  // takes no new workspace, as it takes no new job: another worker takes it.
  host = startWorkspaceHost(opened, hostStop.signal, {
    accepting: async () => !hostStop.signal.aborted && lagMs < WORKER_LAG_MAX_MS && (await toolHostMode(opened)) === "pool",
    log: (l) => console.error(l),
    yieldMs: () => (fewest === null ? 0 : Math.min(HOST_YIELD_MAX_MS, Math.max(0, (host?.held.length ?? 0) - fewest) * HOST_YIELD_MS)),
  });
  for (const m of waiting.splice(0)) handle(m);
  // Its process reading and its jobs' per-path rows go to the runner each minute (src/db/path-meter.ts), which writes them.
  startPathFlush(opened, "worker", { toParent: true });
  // Not unref'd: the beat keeps an idle worker alive, waiting for the runner's next start.
  setInterval(() => {
    lagMs = Math.round(lag.percentile(99) / 1e6);
    send({ k: POOL_KIND, op: "beat", rssMb: Math.round(process.memoryUsage().rss / 2 ** 20), lagMs, jobs: [...jobs.keys()], hosts: host?.held.length ?? 0 });
    lag.reset();
  }, BEAT_MS);
  // A timer that fires late means something held the event loop; the jobs running then are the suspects. Only logs.
  watchJobStalls(() => [...jobs].map(([id, r]) => stallName(id, r)));
  send({ k: POOL_KIND, op: "ready" });
}
