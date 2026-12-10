// Per-path cost and queue age (db_stats): every path AutoCraft runs (the runner's loops, the sync's pages, the item core's steps,
// the planner's lanes, dashboard and MCP requests) counts each round it runs in this process's accumulator: the round's database
// statements, round trips and time (db.meter), the units it handled, how long those had waited, and the oldest it left waiting.
// Once a minute each process writes every path's finished minutes in one statement (addStats, an upsert that adds the counters
// and keeps the largest ages), however many rounds and units ran. Job processes hand their rows to the process that started them
// over its IPC channel instead (takePaths, receivePaths), and the planner's thread returns its own with its detection; a job
// without a channel writes them itself, through the connection it already has. The same minute timer records the
// process's event-loop use and one idle round trip (`process:<role>`). The health checks (src/health-checks.ts) and the monitor
// (src/dash/api/v2/monitor.ts) read the rows.
import { AsyncLocalStorage } from "node:async_hooks";
import type { ChildProcess } from "node:child_process";
import { performance, type EventLoopUtilization } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import type { Db, DbStats } from "./index.ts";
import { dbBusy } from "./handle.ts";
import { addStats, timeRoundTrip } from "../data/jobs/stats.ts";
import type { StatRow } from "../data/jobs/types.ts";

/**
 * A path: `targetMs`, the queue age its units should stay under (null: reported without a target; the `path-queue` health check
 * warns after 5 minutes over it and fails after 15); `budget`, the round trips per unit it should stay under (null: none; the
 * `path-trips` check warns when it runs over twice that for 10 minutes); `units`, what it counts as a unit.
 */
export type PathDef = { targetMs: number | null; budget: number | null; units: string };

/**
 * The paths. The budgets are first settings read from the code (what one unit costs when nothing goes wrong, with room); they
 * are to be set again from the first production readings.
 */
export const PATHS: Readonly<Record<string, PathDef>> = {
  commands: { targetMs: 10_000, budget: 40, units: "commands settled (age from the comment)" },
  "delivery-check": { targetMs: null, budget: null, units: "delivery checks" },
  rereads: { targetMs: 60_000, budget: 10, units: "items read again (age from the request)" },
  "new-items": { targetMs: 60_000, budget: 10, units: "new items queued (age from GitHub's created_at)" },
  "poll-page": { targetMs: null, budget: 3, units: "items of a poll page" },
  // The sync lanes of the periodic process (src/sync/lanes.ts): their rounds, with the lane's queue age as the oldest.
  "lane:reread": { targetMs: 60_000, budget: null, units: "items read again (queue age: the oldest request the drain takes first)" },
  "lane:bulk": { targetMs: null, budget: null, units: "rounds: a poll pass, and a reconcile when one is due (queue age: since the previous round started)" },
  "lane:chores": { targetMs: null, budget: null, units: "rounds of the chores (queue age: since the previous round started)" },
  "reconcile-page": { targetMs: null, budget: 3, units: "items of a reconcile page" },
  "core-inbox": { targetMs: 60_000, budget: 20, units: "inbox events applied (age from storing)" },
  "core-item": { targetMs: 60_000, budget: 20, units: "items re-checked by time (age from when their wait came due)" },
  "core-sweep": { targetMs: null, budget: 5, units: "items swept" },
  "task-claim": { targetMs: 60_000, budget: 40, units: "tasks claimed (age from their job's request)" },
  "task-finish": { targetMs: null, budget: 40, units: "task runs ended" },
  effects: { targetMs: null, budget: 20, units: "effects sent (age from due)" },
  dashboard: { targetMs: null, budget: 30, units: "requests" },
  mcp: { targetMs: null, budget: 60, units: "requests" },
};
/** Round trips one repo's merge pass costs when no car moves: its reads, its place writes and its lane's release (test/budgets/merge-pass.test.ts). */
export const MERGE_PASS_TRIPS = 10;
/** Paths named with a suffix: a repo's merge pass, a planner lane. */
export const PATH_PREFIXES: Readonly<Record<string, PathDef>> = {
  "merge:": { targetMs: null, budget: MERGE_PASS_TRIPS, units: "passes of the repo's merge lane (age from when the lane came due)" },
  "planner:": { targetMs: null, budget: null, units: "candidates the lane found" },
  "chore:": { targetMs: null, budget: null, units: "what the chore handled (heads, items, repos; a due chore that ran counts 1)" },
};
/** The paths of the sync chores, one per chore (`chore:main-ci`, `chore:activity`; src/mirror.ts syncChores). */
export const CHORE_PREFIX = "chore:";
/** The paths of the periodic process's sync lanes (`lane:reread`, `lane:bulk`, `lane:chores`; src/sync/lanes.ts). */
export const LANE_PREFIX = "lane:";
/** A process's minute: event-loop use and an idle round trip. */
export const PROCESS_PREFIX = "process:";
/** Failed webhook deliveries a delivery check found, by status (`webhook-failed:502`, `webhook-failed:no answer`): `units` counts them. */
export const WEBHOOK_FAILED_PREFIX = "webhook-failed:";

/** The definition of `path`, or null for a scope that is not a path (a process row, a failure count, an older scope). */
export function pathDef(path: string): PathDef | null {
  if (Object.hasOwn(PATHS, path)) return PATHS[path]!;
  for (const [p, d] of Object.entries(PATH_PREFIXES)) if (path.startsWith(p)) return d;
  return null;
}

/** The UTC minute of `ms`, as db_stats keys it. */
export const minuteOf = (ms: number): string => new Date(ms).toISOString().slice(0, 16);

/** Queue ages one path and minute keeps to estimate its p95 (a uniform sample of all it saw). */
const AGE_SAMPLE = 256;
/** Path minutes the accumulator holds at most; past it, after failed flushes, the oldest minutes are dropped. */
const MAX_ENTRIES = 5000;

type Entry = {
  scope: string; minute: string; statements: number; roundTrips: number; ms: number; rounds: number; units: number;
  ages: number[]; seen: number; p95: number; oldest: number; loopUse: number; idleRttMs: number;
};
const entries = new Map<string, Entry>();

function entry(scope: string, minute: string): Entry {
  const k = `${minute}\0${scope}`;
  let e = entries.get(k);
  if (!e) {
    if (entries.size >= MAX_ENTRIES) dropOldest();
    entries.set(k, e = { scope, minute, statements: 0, roundTrips: 0, ms: 0, rounds: 0, units: 0, ages: [], seen: 0, p95: 0, oldest: 0, loopUse: 0, idleRttMs: 0 });
  }
  return e;
}

function dropOldest(): void {
  const first = [...entries.keys()].sort()[0];
  if (first === undefined) return;
  const minute = first.split("\0")[0]!;
  for (const k of [...entries.keys()]) if (k.startsWith(`${minute}\0`)) entries.delete(k);
  console.warn(`path stats: the minute ${minute} dropped unwritten (too many minutes held)`);
}

function addAge(e: Entry, ms: number): void {
  if (!Number.isFinite(ms)) return;
  const age = Math.max(0, ms);
  e.seen++;
  if (e.ages.length < AGE_SAMPLE) e.ages.push(age);
  else {
    const j = Math.floor(Math.random() * e.seen);
    if (j < AGE_SAMPLE) e.ages[j] = age;
  }
}

const p95Of = (ages: readonly number[]): number => {
  if (!ages.length) return 0;
  const s = [...ages].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)]!;
};

/** What a round handled: its units, how long each had waited (ms), and the oldest it left waiting. */
export type RoundUnits = { units?: number; ages?: readonly number[]; oldest?: number | null };

/** Adds one round of `path` to this process's minute: its database counts and what it handled. */
export function notePath(path: string, stats: Pick<DbStats, "statements" | "roundTrips" | "ms">, u: RoundUnits = {}, nowMs: number = Date.now()): void {
  const e = entry(path, minuteOf(nowMs));
  e.rounds++;
  e.statements += stats.statements;
  e.roundTrips += stats.roundTrips;
  e.ms += stats.ms;
  e.units += u.units ?? u.ages?.length ?? 0;
  for (const a of u.ages ?? []) addAge(e, a);
  if (u.oldest !== null && u.oldest !== undefined && Number.isFinite(u.oldest)) e.oldest = Math.max(e.oldest, u.oldest);
}

/** Adds `n` to the units of `scope` for this minute without a round: the failed webhook deliveries a check found. */
export function noteCount(scope: string, n: number, nowMs: number = Date.now()): void {
  if (n > 0) entry(scope, minuteOf(nowMs)).units += n;
}

type Round = { units: number; ages: number[]; seen: number; oldest: number | null };
const rounds = new AsyncLocalStorage<Round>();

/** Most ages one round keeps (a uniform sample of all it was given); the sample per minute is drawn from these. */
const ROUND_AGES = 1000;

/**
 * Inside a `metered` round: adds `n` units handled, with how long they had waited (`ages`, ms) and the oldest unit left waiting
 * (`oldest`, ms), to the round. Does nothing outside one, so the code a path runs reports its units wherever it is called from.
 */
export function noteUnits(n: number, o: { ages?: readonly number[]; oldest?: number | null } = {}): void {
  const r = rounds.getStore();
  if (!r) return;
  r.units += n;
  for (const a of o.ages ?? []) {
    r.seen++;
    if (r.ages.length < ROUND_AGES) r.ages.push(a);
    else {
      const j = Math.floor(Math.random() * r.seen);
      if (j < ROUND_AGES) r.ages[j] = a;
    }
  }
  if (o.oldest !== null && o.oldest !== undefined) r.oldest = Math.max(r.oldest ?? 0, o.oldest);
}

/**
 * Runs `fn` as one round of `path`: what it does in the database is metered (db.meter), what it handled is what it reports through
 * noteUnits, and both go to this process's minute of the path, also when `fn` throws. A round inside another counts in both.
 */
export async function metered<T>(db: Db, path: string, fn: () => Promise<T>): Promise<T> {
  const round: Round = { units: 0, ages: [], seen: 0, oldest: null };
  const { value, stats } = await db.meter(() => rounds.run(round, async (): Promise<{ ok: true; v: T } | { ok: false; e: unknown }> => {
    try {
      return { ok: true, v: await fn() };
    } catch (e) {
      return { ok: false, e };
    }
  }));
  notePath(path, stats, round);
  if (!value.ok) throw value.e;
  return value.v;
}

function rowOf(e: Entry): StatRow {
  return {
    scope: e.scope, minute: e.minute, statements: e.statements, round_trips: e.roundTrips, ms: Math.round(e.ms), calls: e.rounds, units: e.units,
    queue_p95_ms: Math.round(Math.max(e.p95, p95Of(e.ages))), queue_oldest_ms: Math.round(e.oldest), loop_use: Math.round(e.loopUse), idle_rtt_ms: Math.round(e.idleRttMs),
  };
}

/** Takes this process's rows out of the accumulator: those of minutes before `before` (`YYYY-MM-DDTHH:MM`), or all. */
export function takePaths(before?: string): StatRow[] {
  const out: StatRow[] = [];
  for (const [k, e] of entries) {
    if (before !== undefined && e.minute >= before) continue;
    out.push(rowOf(e));
    entries.delete(k);
  }
  return out;
}

/**
 * Adds rows another process or thread took (takePaths) to this process's accumulator: the counters add up, and the p95, the oldest
 * age and the process readings keep the larger value. Rows that do not have the shape are skipped.
 */
export function mergePaths(rows: readonly unknown[]): void {
  for (const raw of rows) {
    if (!isRow(raw)) continue;
    const e = entry(raw.scope, raw.minute);
    e.statements += raw.statements;
    e.roundTrips += raw.round_trips;
    e.ms += raw.ms;
    e.rounds += raw.calls;
    e.units += raw.units ?? 0;
    e.p95 = Math.max(e.p95, raw.queue_p95_ms ?? 0);
    e.oldest = Math.max(e.oldest, raw.queue_oldest_ms ?? 0);
    e.loopUse = Math.max(e.loopUse, raw.loop_use ?? 0);
    e.idleRttMs = Math.max(e.idleRttMs, raw.idle_rtt_ms ?? 0);
  }
}

const num = (v: unknown): boolean => typeof v === "number" && Number.isFinite(v) && v >= 0;
function isRow(r: unknown): r is StatRow {
  if (typeof r !== "object" || r === null) return false;
  const x = r as Record<string, unknown>;
  return typeof x.scope === "string" && x.scope.length > 0 && x.scope.length <= 200 && typeof x.minute === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(x.minute)
    && ["statements", "round_trips", "ms", "calls"].every((k) => num(x[k]))
    && ["units", "queue_p95_ms", "queue_oldest_ms", "loop_use", "idle_rtt_ms"].every((k) => x[k] === undefined || num(x[k]));
}

/**
 * Writes the finished minutes (all with `all`, at a stop) in one upsert, outside any meter. A failed write keeps its rows for the
 * next flush (up to MAX_ENTRIES path minutes); its error is logged, never thrown.
 */
export async function flushPaths(db: Db, o: { all?: boolean; nowMs?: number } = {}): Promise<number> {
  const rows = takePaths(o.all ? undefined : minuteOf(o.nowMs ?? Date.now()));
  if (!rows.length) return 0;
  try {
    await addStats(db, rows);
    return rows.length;
  } catch (e) {
    mergePaths(rows);
    console.warn(`path stats: ${rows.length} rows not written, kept for the next flush: ${(e as Error)?.message ?? String(e)}`);
    return 0;
  }
}

/** The IPC message a job process or a pool worker hands its rows over in. */
export const PATHS_KIND = "path-stats";
type PathsMessage = { k: typeof PATHS_KIND; rows: StatRow[] };
const isPathsMessage = (m: unknown): m is PathsMessage =>
  typeof m === "object" && m !== null && (m as { k?: unknown }).k === PATHS_KIND && Array.isArray((m as { rows?: unknown }).rows);

/** Merges the rows `child` sends over its IPC channel (PATHS_KIND) into this process's accumulator, for as long as the channel lasts. */
export function receivePaths(child: ChildProcess): void {
  const on = (m: unknown): void => {
    if (isPathsMessage(m)) mergePaths(m.rows);
  };
  child.on("message", on);
  // 'close', not 'exit': a message can still arrive after the process exited, until its channel is closed.
  child.once("close", () => child.off("message", on));
}

/** Whether this process has an IPC channel to the process that started it. */
const hasParent = (): boolean => typeof process.send === "function" && process.connected;

/**
 * Hands every row of this process to the process that started it over its IPC channel and resolves once it was sent; without a
 * channel, writes them through `db` (a job of a SQLite runner, or one started from the command line). Never throws.
 */
export async function handOffPaths(db: Db | null): Promise<void> {
  if (hasParent()) {
    const rows = takePaths();
    if (!rows.length) return;
    await new Promise<void>((resolve) => {
      try {
        process.send!({ k: PATHS_KIND, rows } satisfies PathsMessage, undefined, undefined, (e) => {
          if (e) mergePaths(rows);
          resolve();
        });
      } catch {
        mergePaths(rows);
        resolve();
      }
    });
    return;
  }
  if (db) await flushPaths(db, { all: true });
}

/** How often a process writes its finished minutes and takes its process reading. */
export const FLUSH_EVERY_MS = 60_000;
/** How long the minute timer waits at most for a moment with no statement in flight and no transaction or wave open before it skips the idle round trip. */
const IDLE_WAIT_MS = 10_000;
const IDLE_POLL_MS = 250;

/**
 * Starts this process's minute timer: each minute it records `process:<role>` (the event-loop use since the last minute, and one
 * `SELECT 1` timed while no statement of this process was in flight and no transaction or wave open, skipped when none came within
 * IDLE_WAIT_MS), then writes the finished minutes (flushPaths), or, with `toParent`, hands all rows to the parent (handOffPaths).
 * Only the minute interval is unref'd: while a tick waits for an idle moment, its poll timer keeps the process alive, so the tick
 * always ends. `stop()` ends the timer, ends a running tick's wait for an idle moment at once, waits for that tick, and writes or
 * hands off what is left; its own wait therefore always settles, and a job that stops it at its end does not exit with it pending.
 */
export function startPathFlush(db: Db, role: string, o: { toParent?: boolean; everyMs?: number } = {}): { stop: () => Promise<void> } {
  let last: EventLoopUtilization = performance.eventLoopUtilization();
  let running: Promise<void> | null = null;
  const stopping = new AbortController();
  const tick = async (): Promise<void> => {
    const now = performance.eventLoopUtilization();
    const use = performance.eventLoopUtilization(now, last).utilization;
    last = now;
    const scope = `${PROCESS_PREFIX}${role}`, minute = minuteOf(Date.now());
    const e = entry(scope, minute);
    e.rounds++;
    e.loopUse = Math.max(e.loopUse, Math.round(use * 1000));
    const rtt = await idleRoundTrip(db, stopping.signal);
    // Whole ms, at least 1: 0 means no reading was taken.
    // The entry is taken again: a hand-off during the wait took the first out of the accumulator.
    if (rtt !== null) { const x = entry(scope, minute); x.idleRttMs = Math.max(x.idleRttMs, Math.max(1, Math.round(rtt))); }
    if (o.toParent) await handOffPaths(db);
    else await flushPaths(db);
  };
  const timer = setInterval(() => {
    running ??= tick().catch((err: unknown) => console.warn(`path stats: ${(err as Error)?.message ?? String(err)}`)).finally(() => { running = null; });
  }, o.everyMs ?? FLUSH_EVERY_MS);
  timer.unref();
  return {
    stop: async () => {
      clearInterval(timer);
      stopping.abort();
      await running;
      if (o.toParent) await handOffPaths(db);
      else await flushPaths(db, { all: true });
    },
  };
}

/**
 * One `SELECT 1` timed at a moment this process has nothing else open on the database; null when none came, or it failed, or
 * `stop` was aborted first. Its poll timer is not unref'd, so the wait keeps the process alive until it ends; aborting `stop`
 * ends it at once.
 */
async function idleRoundTrip(db: Db, stop: AbortSignal): Promise<number | null> {
  const until = Date.now() + IDLE_WAIT_MS;
  while (dbBusy()) {
    if (stop.aborted || Date.now() >= until) return null;
    try {
      await sleep(IDLE_POLL_MS, undefined, { signal: stop });
    } catch {
      return null;
    }
  }
  try {
    return await timeRoundTrip(db);
  } catch {
    return null;
  }
}

/** Empties the accumulator (tests). */
export function resetPathsForTests(): void {
  entries.clear();
}
