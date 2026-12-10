// Parking: a task run whose job only waits gives up its job process, for a model call queued or running on a Task Runner alike,
// a workspace that starts, or a gate build task on a build pod. The wait throws ParkedError from a park point after
// PARK_AFTER_MS in memory, at once for a wait known to be long (a build task still queued), or at its next look when the
// process is stopping; the job's host writes the park (parkJob): the job is
// `waiting` with the wait's keys and the time its next check is due, holds no process and counts against no job ceiling. The
// event the wait was for wakes it inside its own transaction (src/data/jobs/park.ts wakeJobs: a call ended, given back or put back
// in the queue, a workspace that left its start, a task that stopped) or right after it (a build task that ended,
// src/data/build/ended.ts), and the runner tick wakes it at `wake_at`, stamping its queued calls as offered for another
// PARK_RECHECK_MS while it waits to start. A woken job is queued like a resumed one and its next run
// goes on through the restart-resume path: a task run adopts its open call (src/task/session.ts cutOff), finds its workspace
// (src/task/workspace.ts) or the build task it waited for (src/build/tasks.ts createTaskOnce), with a fresh deadline. There is
// no limit on a job's parks: each one waits for an event, and a wake that finds its wait unchanged parks again with a later
// `wake_at` (parkBackoffMs), so a job never spins. The park state is per job (AsyncLocalStorage
// inside the job's scope, src/runner/job-scope.ts): in a pool worker (src/runner/pool.ts) one job's stop parks that job's waits
// alone, and a parked job ends in its worker like a job whose step returned. Setting `runner_park` (read at the job's start) turns it on.
import { AsyncLocalStorage } from "node:async_hooks";
import { scoped } from "./job-scope.ts";
import type { Db } from "../db/index.ts";
import { SETTINGS, type SettingsSnapshot } from "../data/control/index.ts";
import { parkJob as writePark, wakeDue, wakeKey, wakeKeysOf } from "../data/jobs/index.ts";
import { startingWorkspacesOf, unendedTasksOf } from "../data/build/index.ts";
import { callsEndedSince, markCallersSeen, openCallsOf, openCallsOfJob } from "../data/runners/index.ts";
import { runningTasksOf } from "../data/task/index.ts";
import { scaled } from "../remote/time-scale.ts";

export { wakeKey } from "../data/jobs/index.ts";

/** How long a wait runs in the job's process before it parks. */
export const PARK_AFTER_MS = scaled(60_000);
/** The longest a parked call wait sleeps before the tick wakes it to look again (a Task Runner that went away is noticed in memory). */
export const PARK_RECHECK_MS = scaled(10 * 60_000);
/**
 * The same for a call a Task Runner runs: nothing about it is noticed in memory (a lost lease is ended by any Task Runner's claim
 * and wakes the job), so the tick looks only as a backstop, seldom.
 */
export const PARK_LEASED_RECHECK_MS = scaled(30 * 60_000);
/** The longest a backstop look of a wait that only an event ends (parkBackoffMs) is put off. */
export const PARK_BACKOFF_MAX_MS = scaled(2 * 3600_000);
/** A parked job's process exits with this code once its park is written; the runner's endJob finds the job no longer running. */
export const PARKED_EXIT = 76;
/** Least time between two looks of one park point, once it may park. */
const LOOK_MS = scaled(15_000);
/** How often the gate's wait for a build task reads its task again and looks whether it should park (src/task/build-check.ts awaitBuildTask). */
export const PARK_LOOK_MS = LOOK_MS;
/** The steps whose runs park: task runs only; every other wait stays in its process. */
const PARKING_STEPS = new Set(["task"]);

/**
 * What a parked job waits for: its wake keys, and when the tick wakes it anyway (ms). `since`: when the job's run began (ms): a
 * call of the job that ended after it, unread, may be one a parallel wait parked on, so the park does not sleep through it.
 */
export type ParkRequest = { on: string[]; until: number; since?: number };

/** Thrown by a park point: the run unwinds without ending, and its job's host writes the park. */
export class ParkedError extends Error {
  readonly req: ParkRequest;
  constructor(req: ParkRequest) {
    super(`parked on ${req.on.join(", ")} until ${new Date(req.until).toISOString()}`);
    this.req = req;
  }
}

/**
 * `since`: when the job's run began (ms): a call of the job that ended after it may be one a parallel wait gave up on before its
 * end. `waits`: the times the job parked before this run. `parked`: a park point of the run threw, so its other waits unwind too.
 */
type Scope = { db: Db; jobId: number; waits: number; stopping: boolean; also: string[]; since: number; parked: ParkedError | null };
const scopes = new AsyncLocalStorage<Scope>();
/** The job's parking scopes now open, and whether its host is stopping it: a scope opened after the stop starts stopping. */
const jobParking = scoped(() => ({ open: new Set<Scope>(), stopping: false }));

/**
 * Whether parking is on under `settings`: `runner_park` on and workspace tool calls served by the pool-wide host
 * (`workspace_tool_host` pool, src/build/workspace-host.ts). A job that serves its own calls' tools must hold its process while a
 * Task Runner runs one; with the pool's host nothing of a running call needs the job, so it parks then too.
 */
export const parkingOn = (settings: SettingsSnapshot): boolean => SETTINGS.runnerPark.read(settings.get(SETTINGS.runnerPark.name) ?? undefined)
  && SETTINGS.workspaceToolHost.read(settings.get(SETTINGS.workspaceToolHost.name) ?? undefined) === "pool";

/** Whether job `step` parks under `settings` (the job's settings snapshot). */
export const parksIn = (step: string, settings: SettingsSnapshot): boolean => PARKING_STEPS.has(step) && parkingOn(settings);

/** Runs a job's step with its waits parkable. `waits`: the times the job parked before. */
export async function withParking<T>(o: { db: Db; jobId: number; waits: number }, fn: () => Promise<T>): Promise<T> {
  const job = jobParking();
  const s: Scope = { ...o, stopping: job.stopping, also: [], since: Date.now(), parked: null };
  job.open.add(s);
  try {
    return await scopes.run(s, fn);
  } finally {
    job.open.delete(s);
  }
}

/** Keys every park point of the job's run waits for besides its own: a task job adds its task's, so the task's stop wakes it. */
export function parkAlso(keys: readonly string[]): void {
  const s = scopes.getStore();
  if (s) s.also.push(...keys.filter((k) => !s.also.includes(k)));
}

/**
 * Keys every park point of the job's run waits for while a wait beside them is open, until the returned function is called: a
 * parallel wait that does not look first (the gate's lint and build-test tasks) is in the park that the first one writes, so the
 * end of either wakes the job.
 */
export function parkWith(keys: readonly string[]): () => void {
  const s = scopes.getStore();
  if (!s) return () => {};
  const added = keys.filter((k) => !s.also.includes(k));
  s.also.push(...added);
  return () => { s.also = s.also.filter((k) => !added.includes(k)); };
}

/**
 * The job's host is stopping the running job (a deploy's SIGTERM, the pool's stop of one job): every parkable wait of that job parks
 * at its next look. Called in the job's scope; other jobs of the process wait on.
 */
export function stopParking(): boolean {
  const job = jobParking();
  job.stopping = true;
  for (const s of job.open) s.stopping = true;
  return job.open.size > 0;
}

/**
 * A wait's park check: it throws ParkedError when the wait should park now, with `until` as the time its next check is due. `long`:
 * the wait is known to be long (a build task still queued), so it parks at once, without first waiting PARK_AFTER_MS in memory.
 * `parked()`: the run parked from another of its waits, which this wait then ends with instead of going on.
 */
export type ParkCheck = ((until: number, o?: { long?: boolean }) => Promise<void>) & { parked(): ParkedError | null };

/**
 * A park point for a wait on the events `on`, or null when the run cannot park (no parking scope). The check parks once the wait
 * ran PARK_AFTER_MS in memory (at once when `long`) and its `until` is at least that far off, or at once when the job is stopping
 * or the run parked from another wait. A call wait asks it while the call is queued and, when the pool's host serves its
 * workspace tools, while a Task Runner runs it (src/remote/calls.ts pollCall); a build task wait while the task is queued or runs
 * (src/task/build-check.ts awaitBuildTask).
 */
export function parkPoint(on: readonly string[]): ParkCheck | null {
  const s = scopes.getStore();
  if (!s) return null;
  const opened = Date.now();
  let lookedAt = -Infinity;
  const check = async (until: number, o: { long?: boolean } = {}): Promise<void> => {
    const now = Date.now();
    if (!s.stopping && !s.parked && ((!o.long && now - opened < PARK_AFTER_MS) || until - now < PARK_AFTER_MS || now - lookedAt < LOOK_MS)) return;
    lookedAt = now;
    const e = new ParkedError({ on: [...new Set([...on, ...s.also])], until: Math.max(until, now), since: s.since });
    s.parked ??= e;
    throw e;
  };
  return Object.assign(check, { parked: () => s.parked });
}

/**
 * How long a wait that only an event ends sleeps before it looks again anyway (the `wake_at` backstop for a lost wake), read in
 * the job's run: `base` after the job's first park, twice as long after each park before it, at most PARK_BACKOFF_MAX_MS. A wake
 * that finds the wait unchanged thus parks again for longer.
 */
export function parkBackoffMs(base: number): number {
  const waits = scopes.getStore()?.waits ?? 0;
  return Math.min(base * 2 ** Math.min(waits, 8), PARK_BACKOFF_MAX_MS);
}

const idsOf = (keys: readonly string[], cls: string): number[] => keys.filter((k) => k.startsWith(`${cls}:`)).map((k) => Number(k.slice(cls.length + 1)));

/**
 * Writes the park of running job `jobId` (src/data/jobs/park.ts parkJob): `waiting` on `req` and on every call of the job still
 * queued or running on a Task Runner (parallel waits, such as a review's passes, each throw with their own call, and only the
 * first reaches the host), or `queued` at once when its wait ended meanwhile (a call no longer open, a workspace no longer
 * starting, a task no longer running, a build task that ended, or a call of the job that ended since its run began and whose end
 * no wait took: one a parallel wait parked on); null when the job may not park now (it no longer runs, a cancel or deadline stop
 * was asked). On Postgres one statement in one round trip; `look` is SQLite's reads of the same rows.
 */
export async function parkJob(db: Db, jobId: number, req: ParkRequest): Promise<"waiting" | "queued" | null> {
  const since = req.since;
  const named = idsOf(req.on, "call"), workspaces = idsOf(req.on, "workspace"), tasks = idsOf(req.on, "task"), builds = idsOf(req.on, "build");
  return await writePark(db, jobId, {
    wakeAt: req.until, keys: req.on, wait: { calls: named, workspaces, tasks, builds, ...(since !== undefined && { since }) },
    stampCalls: (ids, at) => markCallersSeen(db, ids, at),
    look: async () => {
      const open = (await openCallsOfJob(db, jobId)).map((c) => c.id);
      const calls = [...new Set([...named, ...open])];
      const ready = (await openCallsOf(db, named)).length < named.length
        || (since !== undefined && (await callsEndedSince(db, jobId, since)) > 0)
        || (await startingWorkspacesOf(db, workspaces)).length < workspaces.length || (await runningTasksOf(db, tasks)).length < tasks.length
        || (await unendedTasksOf(db, builds)).length < builds.length;
      return { ready, calls, keys: [...new Set([...req.on, ...open.map((id) => wakeKey.call(id))])] };
    },
  });
}

/**
 * The runner tick's wake of the parked jobs whose `wake_at` has come; their ids. Their calls still queued get a caller stamp
 * PARK_RECHECK_MS ahead, as the park gives them, in the wake's own transaction (wakeDue `stampAt`): a woken job may wait for a job
 * process a while before it starts and polls its call, and meanwhile the call stays claimable, and an adoption counts that wait
 * in its queued_ms.
 */
export const wakeDueJobs = (db: Db, nowMs: number = Date.now()): Promise<number[]> =>
  wakeDue(db, { now: new Date(nowMs).toISOString(), stampAt: nowMs + PARK_RECHECK_MS });

/** `autocraft-server runner unpark`: wakes every parked job now (the rollback of `runner_park`); their ids. */
export const unparkAll = (db: Db): Promise<number[]> => wakeDue(db, { all: true });

/** What a parked job waits for, for listings: `waiting for call 5, task 9; checked again at 12:30`. */
export function parkedLine(r: { wake_key: string | null; wake_at: string | null }): string {
  const keys = wakeKeysOf(r.wake_key).map((k) => k.replace(":", " "));
  const at = r.wake_at ? ` (looked at again by ${r.wake_at.slice(11, 16)} UTC)` : "";
  return `Parked, holding no process: waiting for ${keys.length ? keys.join(", ") : "its wake"}${at}`;
}
