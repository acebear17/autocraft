// Which queued jobs the runner starts in a pass (src/runner/runner.ts startJobs), by the setting task_admission.
//
// `jobs`: job processes up to the job capacity (src/runner/capacity.ts); task jobs leave JOBS_OTHER of them to other work, and a
// new task job whose calls a Task Runner would take starts only while one has room for them. A resumed task job (woken after a
// park or a restart) starts without room: its run is bound already and it adopts its call or queues the one it was claimed for.
// `inflight`: a task job holds a process only while it runs code, since a parked one (src/runner/park.ts) has none, so the number
// that bounds task work is the task runs in flight: running, parked, or woken and queued to resume. A new task job starts while
// fewer than task_admission_limit are in flight, with no room check: it queues its call on remote_calls, whose claim order
// (src/runner/core-route.ts claimOrder) decides which call a Task Runner takes next, and parks there. Task calls hold no room of
// the other steps' jobs, which still start by room. A woken job is in flight already and starts at once. Job processes stay
// capped by the runner's ceiling (AUTOCRAFT_RUNNER_JOBS), with JOBS_OTHER of them kept for other work, so memory stays bounded
// whether jobs park or not.
//
// A run whose call has waited in the queue for STALL_MS does not count toward the limit: the Task Runners that may take it are
// offline or full, and runs held by them must not stop task starts that other Task Runners would serve. All runs in flight,
// stalled ones included, stay within CEILING_FACTOR × the limit.
import type { LiveJob, QueuedJob } from "../data/jobs/index.ts";
import type { QueuedCall } from "../data/runners/index.ts";
import { jobRoom, type JobRoom, type RoomState } from "../remote/room.ts";
import { scaled } from "../remote/time-scale.ts";
import { JOBS_OTHER } from "./capacity.ts";

export type AdmissionMode = "jobs" | "inflight";

/** A task run whose call has waited this long for a Task Runner no longer counts toward the in-flight limit. */
export const STALL_MS = scaled(10 * 60_000);
/** All task runs in flight, stalled ones included, stay below this many times the limit. */
export const CEILING_FACTOR = 2;
const TASK = "task";

export type Admission = {
  mode: AdmissionMode;
  /** The most job processes at once. */
  processes: number;
  /** Task jobs start only while fewer job processes than this run: the rest is kept for other work. */
  activeCap: number;
  /** With `inflight`, the most task runs in flight that count; null with `jobs`. */
  limit: number | null;
  /** Task runs in flight that count toward the limit, and all of them (stalled ones too). */
  inFlight: number;
  all: number;
};

/** The task jobs (by id) whose model call has waited queued since before STALL_MS ago. */
export function stalledTaskJobs(calls: readonly Pick<QueuedCall, "jobId" | "step" | "queuedSince">[], nowMs: number): Set<number> {
  const out = new Set<number>();
  for (const c of calls) if (c.step === TASK && c.jobId !== null && c.queuedSince !== null && nowMs - c.queuedSince >= STALL_MS) out.add(c.jobId);
  return out;
}

/** Task jobs in flight (running, parked, or queued to resume after a park or a restart): those that count, all, and those running. */
export function taskCounts(live: readonly Pick<LiveJob, "id" | "step" | "state" | "resumes">[], stalled: ReadonlySet<number> = new Set()): { inFlight: number; all: number; active: number } {
  let inFlight = 0, all = 0, active = 0;
  for (const j of live) {
    if (j.step !== TASK) continue;
    if (j.state === "running") active++;
    if (j.state === "running" || j.state === "waiting" || (j.state === "queued" && j.resumes > 0)) {
      all++;
      if (!stalled.has(j.id)) inFlight++;
    }
  }
  return { inFlight, all, active };
}

/** `capacity`: the job capacity reading's most processes; `ceiling`: AUTOCRAFT_RUNNER_JOBS; `counts`: taskCounts. */
export function admission(mode: AdmissionMode, limit: number, capacity: number, ceiling: number, counts: { inFlight: number; all: number }): Admission {
  const processes = mode === "inflight" ? ceiling : capacity;
  return { mode, processes, activeCap: Math.max(1, processes - JOBS_OTHER), limit: mode === "inflight" ? limit : null, inFlight: counts.inFlight, all: counts.all };
}

/**
 * One queued job's verdict, `running` being the runner's job processes now: `full` ends the pass (no process left), `wait` leaves
 * this job queued, `start` lets it start. `serving`: a resumed task job that serves its leased call's workspace tools, which starts
 * past every cap. `resumed`: a task job queued again after a park or a restart, already in flight.
 */
export function admit(a: Admission, running: number, job: { task: boolean; resumed: boolean; serving: boolean }): "start" | "full" | "wait" {
  if (job.serving) return "start";
  if (running >= a.processes) return "full";
  if (!job.task) return "start";
  if (running >= a.activeCap) return "wait";
  if (a.limit !== null && !job.resumed && (a.inFlight >= a.limit || a.all >= a.limit * CEILING_FACTOR)) return "wait";
  return "start";
}

/**
 * Whether a job must find a Task Runner with room for its calls before it starts: every Claude job, but task jobs under `inflight`
 * and resumed task jobs (`resumed`: woken after a park or a restart) under `jobs`, whose run is in flight and bound already.
 */
export const roomGated = (a: Pick<Admission, "mode">, task: boolean, resumed: boolean): boolean => !task || (a.mode === "jobs" && !resumed);

/** The pass's room: under `inflight` the queued task calls hold none of it, so the other steps' jobs see only each other's calls. */
export const startRooms = (st: RoomState, a: Pick<Admission, "mode">): JobRoom => jobRoom(st, a.mode === "inflight" ? { skipStep: TASK } : {});

/** Counts a start: a task job that was not in flight is now. */
export function admitted(a: Admission, job: { task: boolean; resumed: boolean }): void {
  if (job.task && !job.resumed) {
    a.inFlight++;
    a.all++;
  }
}

/**
 * Task admission's part of the idle-while-waiting check (src/sched/idle.ts), from one start pass: its free units are the in-flight
 * places left under `inflight` (the task job processes left under `jobs`), and its requests the new task jobs (`held`) the pass
 * left queued because the job processes were at their cap, the first rule they met. `running`: the runner's job processes after
 * the pass; `requestedAt`: when each job was queued.
 */
export function admissionIdle(a: Admission, running: number, held: readonly Pick<QueuedJob, "id" | "step" | "resumes">[], requestedAt: ReadonlyMap<number, string | undefined>, nowMs: number): { free: number; requests: { waitedMs: number; rule: string }[] } {
  const free = a.limit === null ? Math.max(0, a.activeCap - running) : Math.max(0, Math.min(a.limit - a.inFlight, a.limit * CEILING_FACTOR - a.all));
  const rule = `job processes at their cap (${a.activeCap} for task jobs)`;
  return {
    free,
    requests: held.filter((j) => j.step === TASK && j.resumes === 0).map((j) => {
      const at = requestedAt.get(j.id);
      return { waitedMs: at ? nowMs - Date.parse(at) : 0, rule };
    }),
  };
}
