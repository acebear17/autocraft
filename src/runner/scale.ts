// The `scale` mark: what limits how many writes and task runs the instance can carry, stored by the runner every
// SCALE_EVERY_MS and read by the `scale` health check, `pipeline status` and the MCP stats tool. One small JSON value that
// replaces the last: the writer lock from the server's side (src/db/lock-sample.ts), the runner process's own write-lock
// times (src/db/lock-stats.ts), the connections per role, the task runs and jobs, the job processes' memory, the runner's
// event-loop delay, and the resources idle while work waits for them (src/sched/idle.ts, read beside it by the runner).
import { readFile } from "node:fs/promises";
import { monitorEventLoopDelay } from "node:perf_hooks";
import type { Db } from "../db/index.ts";
import { loadScaleCounts } from "../data/jobs/index.ts";
import { sampleLocks, type LockSample } from "../db/lock-sample.ts";
import { takeWriteLockTimes, type LockTimes, type LockWindow } from "../db/lock-stats.ts";
import type { IdleReading } from "../sched/idle.ts";

/** The lane_state mark (kind `mark`) the runner stores the reading in. */
export const SCALE_MARK = "scale";
export const SCALE_EVERY_MS = 15_000;
/** More sessions than this waiting for the writer lock, for SCALE_WAITERS_MS, is a warning. */
export const SCALE_WAITERS_WARN = 5;
export const SCALE_WAITERS_MS = 60_000;
/** Client connections above this share of the server's max_connections is a warning. */
export const SCALE_CONNECTIONS_SHARE = 0.8;

export type ScaleMark = {
  at: string;
  /** The server's view; null on SQLite or when the sample failed (`lockError`). */
  lock: LockSample | null;
  lockError?: string;
  /** Since when more than SCALE_WAITERS_WARN sessions have waited for the writer lock at every reading; null while not. */
  waitersHighSince: string | null;
  /** The runner process's write transactions since the reading before. */
  times: LockWindow;
  /** Task runs not ended, `task` jobs queued, jobs running (all runners), jobs parked (src/runner/park.ts; absent in older marks). */
  taskRuns: number;
  queuedTasks: number;
  runningJobs: number;
  parkedJobs?: number;
  /** Task jobs in flight (running, parked, or queued to resume) and running (src/runner/admission.ts; absent in older marks). */
  tasksInFlight?: number;
  tasksActive?: number;
  /**
   * Task admission as the runner applies it: the setting task_admission, its in-flight limit (null under `jobs`), and the job
   * processes below which task jobs start (absent in older marks).
   */
  admission?: { mode: "jobs" | "inflight"; limit: number | null; activeCap: number; /** Runs in flight whose call waited too long to count toward the limit, at the last start pass. */ stalled?: number };
  /** Resident memory in MB of the runner and of each of its jobs it could read (/proc, Linux only): a pooled job's share of its worker's. */
  rss: { runnerMb: number; jobsMb: number; jobs: { id: number; mb: number }[] };
  /** The runner process's event-loop delay since the reading before, in ms (absent in older marks). */
  lag?: { p99: number; max: number };
  /** Idle-while-waiting and held-but-idle per resource (src/sched/idle.ts); absent in older marks and when it could not be read. */
  idle?: IdleReading;
};

let loopDelay: ReturnType<typeof monitorEventLoopDelay> | null = null;

/** The runner's event-loop delay since the call before (the first call starts the measurement and reads nothing). */
function takeLag(): { p99: number; max: number } | undefined {
  if (!loopDelay) {
    loopDelay = monitorEventLoopDelay({ resolution: 20 });
    loopDelay.enable();
    return undefined;
  }
  const out = { p99: Math.round(loopDelay.percentile(99) / 1e6), max: Math.round(loopDelay.max / 1e6) };
  loopDelay.reset();
  return out;
}

/** Resident memory of `pid` in MB, from /proc; null when it cannot be read. */
async function rssMb(pid: number): Promise<number | null> {
  try {
    const m = /^VmRSS:\s+(\d+)\s+kB/m.exec(await readFile(`/proc/${pid}/status`, "utf8"));
    return m ? Math.round(Number(m[1]) / 1024) : null;
  } catch { return null; }
}

/** Each job's share of the resident memory of its process: a worker process of the pool counts once, split over its jobs. */
async function jobMemory(jobs: ReadonlyMap<number, number | undefined>): Promise<{ id: number; mb: number | null }[]> {
  const byPid = new Map<number, number[]>();
  for (const [id, pid] of jobs) if (pid) byPid.set(pid, [...byPid.get(pid) ?? [], id]);
  const read = await Promise.all([...byPid].map(async ([pid, ids]) => ({ ids, mb: await rssMb(pid) })));
  return read.flatMap(({ ids, mb }) => ids.map((id) => ({ id, mb: mb === null ? null : Math.round(mb / ids.length) })));
}

/**
 * One reading. `jobs`: the runner's job processes by job id; `highSince`: the reading before's waitersHighSince. A failed
 * server sample leaves `lock` null and says why; the counts are read apart from it.
 */
export async function readScale(db: Db, jobs: ReadonlyMap<number, number | undefined>, highSince: string | null, nowMs = Date.now(), admission?: ScaleMark["admission"]): Promise<ScaleMark> {
  const at = new Date(nowMs).toISOString();
  const [lock, counts, perJob] = await Promise.all([
    sampleLocks(db).then((s) => ({ s, error: undefined }), (e: unknown) => ({ s: null, error: (e as Error)?.message ?? String(e) })),
    loadScaleCounts(db),
    jobMemory(jobs),
  ]);
  const read = perJob.filter((j): j is { id: number; mb: number } => j.mb !== null).sort((a, b) => b.mb - a.mb);
  const lag = takeLag();
  const high = (lock.s?.waiters ?? 0) > SCALE_WAITERS_WARN;
  return {
    at, lock: lock.s, ...(lock.error && { lockError: lock.error }),
    waitersHighSince: high ? highSince ?? at : null,
    times: takeWriteLockTimes(),
    ...counts,
    ...(admission && { admission }),
    rss: { runnerMb: Math.round(process.memoryUsage().rss / 2 ** 20), jobsMb: read.reduce((s, j) => s + j.mb, 0), jobs: read },
    ...(lag && { lag }),
  };
}

/** The stored mark, or null. */
export function scaleOf(value: string | null | undefined): ScaleMark | null {
  if (!value) return null;
  try {
    const m = JSON.parse(value) as ScaleMark;
    return typeof m.at === "string" && typeof m.taskRuns === "number" ? m : null;
  } catch { return null; }
}

const ms = (v: number): string => (v >= 1000 ? `${(v / 1000).toFixed(1)} s` : `${Math.round(v)} ms`);
const mb = (v: number): string => (v >= 1024 ? `${(v / 1024).toFixed(1)} GB` : `${v} MB`);
const timesText = (kind: string, t: LockTimes | null): string =>
  t ? `${kind} ${t.writes} writes, wait p50 ${ms(t.waitP50)} p99 ${ms(t.waitP99)}, hold p50 ${ms(t.holdP50)} p99 ${ms(t.holdP99)}` : `${kind} no writes`;

/** The connections of the sample, largest role first, as "job 33, dashboard 10". */
export function connectionsText(s: LockSample): string {
  const apps = Object.entries(s.byApp).sort((a, b) => b[1].n - a[1].n).map(([app, c]) => `${app.replace(/^autocraft-/, "")} ${c.n}${c.idleInTx ? ` (${c.idleInTx} in transaction)` : ""}`);
  return `${s.connections} of ${s.maxConnections} connections${apps.length ? `: ${apps.join(", ")}` : ""}`;
}

/** The reading in one line for operators. */
export function scaleText(m: ScaleMark): string {
  const parts: string[] = [];
  const s = m.lock;
  if (s) {
    const holder = s.oldestHolder ? `, held by ${s.oldestHolder.app.replace(/^autocraft-/, "")} for ${ms(s.oldestHolder.ageMs)}` : "";
    const shared = `${s.sharedHolders ? `, ${s.sharedHolders} holding it shared` : ""}${s.domainWaiters ? `, ${s.domainWaiters} waiting for a domain lock` : ""}`;
    parts.push(`writer lock ${s.waiters} waiting${s.oldestWaitMs !== null ? ` (longest ${ms(s.oldestWaitMs)})` : ""}${holder}${shared}`);
  } else if (m.lockError) parts.push(`writer lock not sampled: ${m.lockError}`);
  const t = m.times;
  const domains = t.domainRetries || t.domainRestarts ? `; domains ${t.domainRetries ?? 0} retried, ${t.domainRestarts ?? 0} run again under the writer lock` : "";
  const serial = t.serialRetries || t.serialFailures || t.rejoins
    ? `; serializable ${t.serialRetries ?? 0} tries run again, ${t.serialFailures ?? 0} gave up, ${t.rejoins ?? 0} run again to take joined domains first (${t.itemRejoins ?? 0} of one item, workspace, call or job)`
    : "";
  parts.push(`${t.role} since ${t.since.slice(11, 19)}: ${timesText("writer", t.writer)}${t.shared ? `; ${timesText("shared", t.shared)}` : ""}${t.serializable ? `; ${timesText("serializable", t.serializable)}` : ""}${t.named ? `; ${timesText("named", t.named)}` : ""}${t.rows ? `; ${timesText("rows", t.rows)}` : ""}${domains}${serial}`);
  if (s) parts.push(connectionsText(s));
  parts.push(`${m.taskRuns} task runs, ${m.queuedTasks} task jobs queued, ${m.runningJobs} jobs running${m.parkedJobs ? `, ${m.parkedJobs} parked` : ""}`);
  const a = m.admission;
  if (a && m.tasksInFlight !== undefined) {
    parts.push(`task admission ${a.mode}: ${m.tasksInFlight} in flight${a.limit !== null ? ` (limit ${a.limit}${a.stalled ? `; ${a.stalled} waited too long for a Task Runner to count` : ""})` : ""}, ${m.tasksActive ?? 0} running; task jobs start below ${a.activeCap} job processes`);
  }
  const top = m.rss.jobs[0];
  parts.push(`job memory ${mb(m.rss.jobsMb)} over ${m.rss.jobs.length} jobs${top ? `, largest ${mb(top.mb)} (job ${top.id})` : ""}; runner ${mb(m.rss.runnerMb)}${m.lag ? `, event-loop delay p99 ${ms(m.lag.p99)} (max ${ms(m.lag.max)})` : ""}`);
  return parts.join("; ");
}
