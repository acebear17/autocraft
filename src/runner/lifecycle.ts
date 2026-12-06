// How a job leaves the running state: resume after a stop, end, cancel. Each touches tables of several data modules
// (jobs, inference's agent runs, runners' remote calls), so the sequence lives here and runs in one transaction; the log
// file is written after it commits. Each transaction is under the job queue's domain (JOBS_DOMAIN); one that changes remote
// calls or agent runs, which lie outside it, runs again under the writer lock (outsideJobs).
import { appendFileSync } from "node:fs";
import type { Db } from "../db/index.ts";
import { clearLeases, expiredHolds, jobLeftovers, jobsBatch, jobsWrite, loadJobs, loadLaneState, loadRunning, markCancelQueued, markCancelRequested, markEnded, markEndedIds, markEndedStatements, markResumed, releaseJobLeases, releaseLeases, JOBS_READY_CHANNEL, removeLaneState, NEWER_STATE_FAILED, RUNNER_STOPPED, saveLaneState, serverNowIso, type HeldRow, type HoldGuard, type ResumeKind } from "../data/jobs/index.ts";
import { failRunning } from "../data/inference/index.ts";
import { clearJobReplies, withdrawJobCalls } from "../data/runners/index.ts";
import { MAX_RESUMES } from "./resuming.ts";
import { PARKED_EXIT } from "./park.ts";
import { NEWER_STATE_EXIT } from "./saved-state.ts";
import { hasConnectionLost } from "../db/errors.ts";
import { mayTakeOver } from "../build/holder.ts";

/** Error text of jobs a runner stop or restart ended without resuming them (resumeJob); the autopilot does not count them as failures. */
export { RUNNER_STOPPED } from "../data/jobs/index.ts";
/** Error of a job the runner stopped for running past its step's deadline; set when the stop is asked, so the job can finish its current item. */
export const DEADLINE_ERROR = /^stopped: (ran past|no progress for) /;
export const now = (): string => new Date().toISOString();
/**
 * Exit code of a job process whose step failed because its database connection broke (EX_TEMPFAIL): endJob resumes the job.
 * The same number as LOST_LEADER_EXIT (src/db/leader.ts) without a clash: that one ends a service process (runner, periodic)
 * for its supervisor, this one a job's child process, read only by endJob; a job process never takes a lease.
 */
export const DB_LOST_EXIT = 75;
/** A job process's exit code for an error it ends on: DB_LOST_EXIT for a broken database connection (a ConnectionLost), else 1. */
export const exitCodeOf = (e: unknown): number => (hasConnectionLost(e) ? DB_LOST_EXIT : 1);

export class JobError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * The lane_state mark a runner sets when its stop begins (a deploy's SIGTERM) and removes once it has recorded every job's end. A
 * runner that recovers jobs while it is set took over from a stop that did not finish (the old pod was killed at the end of its
 * grace, or its lease ran out first): those jobs resume as after a stop, not a crash, so a deploy never counts against MAX_RESUMES.
 */
export const RUNNER_STOPPING_MARK = "runner_stopping";
/** How long a stop's mark counts: a handover (the pod's grace, then the lease's expiry) ends well within it. */
export const STOPPING_FRESH_MS = 10 * 60_000;

/** Sets RUNNER_STOPPING_MARK at the start of a runner's stop. */
export async function noteStopping(db: Db): Promise<void> {
  await saveLaneState(db, [{ kind: "mark", step: RUNNER_STOPPING_MARK, value: now() }]);
}

/** Removes RUNNER_STOPPING_MARK once the stop has recorded every job's end, or the jobs it left are recovered. */
export async function noteStopped(db: Db): Promise<void> {
  await removeLaneState(db, [{ kind: "mark", step: RUNNER_STOPPING_MARK }]);
}

/** Whether an earlier runner's stop began within STOPPING_FRESH_MS and did not finish (RUNNER_STOPPING_MARK). */
async function stopBegun(db: Db, nowMs: number): Promise<boolean> {
  const at = Date.parse((await loadLaneState(db, ["mark"])).get(`mark|${RUNNER_STOPPING_MARK}|`)?.value ?? "");
  return Number.isFinite(at) && nowMs - at < STOPPING_FRESH_MS;
}

/**
 * After a write to remote calls or agent runs that changed `n` rows: a transaction under the job queue's domain that changed
 * any runs again under the writer lock (Db.requireWriter), since those rows lie outside it. One that changed none wrote only
 * job rows; what it read of calls and task runs to decide that is the same as if it had run before the writes beside it.
 */
function outsideJobs(db: Db, n: number): void {
  if (n > 0) db.requireWriter("a job's remote calls or agent runs");
}

/**
 * The calls, runs and replies a job leaves behind when it will not run again. With `keepOpenRuns` (the job ended for the runner's
 * sake: a stop it may not resume from) the calls open task runs wait on stay for the task's next job (withdrawJobCalls); a cancel
 * or a job's own end withdraws them, and the next job loses the run.
 */
export async function dropJobCalls(db: Db, reason: string, ids: number[], keepOpenRuns = false): Promise<void> {
  for (const id of ids) {
    outsideJobs(db, await withdrawJobCalls(db, reason, id, { keepOpenRuns }));
    outsideJobs(db, await failRunning(db, reason, { jobId: id }));
  }
  outsideJobs(db, await clearJobReplies(db, ids, { keepOpenRuns }));
}

/** A queued or parked job is cancelled at once; a running one is marked and the runner stops it. Throws JobError 404 and 409. */
export async function cancelJob(db: Db, id: number, by: string): Promise<void> {
  const r = (await loadJobs(db, [id])).get(id);
  if (!r) throw new JobError(404, `no job ${id}`);
  if (r.state === "queued" || r.state === "waiting") {
    const done = await jobsWrite(db, async () => {
      const cancelled = await markCancelQueued(db, { ids: [id] }, by);
      // A job waiting to resume (a parked one too) leaves its earlier run's remote calls behind.
      if (cancelled[0] && Number(cancelled[0].resumes) > 0) await dropJobCalls(db, "The job was cancelled.", [id]);
      return cancelled.length > 0;
    });
    if (done) return;
  }
  if (!await jobsWrite(db, () => markCancelRequested(db, [id], by))) throw new JobError(409, `job ${id} has already ended`);
}

/**
 * Puts running jobs that a runner stop or restart interrupted back in the queue under the same id: each runs again from the
 * start, with a fresh deadline. Their remote calls stay for the resumed run to adopt (enqueueCall), with their agent runs;
 * the stopped process's local model calls, its lease and its work leases end. A job the runner dispatched to the job workers stays
 * dispatched, and a NOTIFY on JOBS_READY_CHANNEL in the same transaction tells them. A job does not resume (it is left out of the result, and
 * nothing changes) when a cancel was asked, it was told to stop at its deadline, it resumed MAX_TOTAL_RESUMES times already
 * (or, after an unclean stop, MAX_RESUMES crash resumes), or it is a command-line run (`requested_by` cli: its process belongs to
 * the command, which records its end). A job a command only queues (CLI_QUEUE_BY) runs under the runner like any other, so it resumes.
 */
export async function resumeJobs(db: Db, rows: { id: number; kind: ResumeKind; hold?: HoldGuard }[], why: string): Promise<Set<number>> {
  if (!rows.length) return new Set();
  const kinds = new Map(rows.map((r) => [r.id, r.kind]));
  const resumed = await jobsWrite(db, async () => {
    const got = await markResumed(db, rows);
    if (got.length) {
      // A handover is no stop: the run ended by itself, so its open agent runs say that.
      for (const r of got) outsideJobs(db, await failRunning(db, kinds.get(r.id) === "handover" ? "The job was handed over to a newer worker during this call." : "The runner stopped during this call.", { jobId: r.id }));
      await releaseLeases(db, { jobIds: got.map((r) => r.id) });
      // A dispatched job a worker may claim again at once: the workers hear of it at the commit.
      if (got.some((r) => r.dispatched_at !== null)) await db.notify(JOBS_READY_CHANNEL, "");
    }
    return got;
  });
  for (const r of resumed) {
    if (!r.log_path) continue;
    const kind = kinds.get(r.id), crash = kind === "crash";
    const next = kind === "handover" ? "the job is queued for a newer worker to go on with" : "the job is queued to resume after the restart";
    try { appendFileSync(r.log_path, `${now()} ${why}; ${next} (resume ${r.resumes}${crash ? `; crash resume ${r.crash_resumes} of ${MAX_RESUMES}` : ""})\n`); } catch { /* the log is gone */ }
  }
  return new Set(resumed.map((r) => r.id));
}

export async function resumeJob(db: Db, id: number, why: string, kind: ResumeKind): Promise<boolean> {
  return (await resumeJobs(db, [{ id, kind }], why)).has(id);
}

/**
 * Records the end of a job whose process closed: done on exit 0, cancelled when a cancel was asked, else failed with the
 * reason; either way its lease ends. A job its process parked (src/runner/park.ts) is `waiting`, or `queued` when its wait ended as it parked: nothing to record. With `stopping` (the runner stops) a job that the stop ended resumes (resumeJob): state `queued`. So does a job
 * whose database connection broke (DB_LOST_EXIT), counted as a crash resume (MAX_RESUMES), so a database that stays away
 * ends it failed; its error then counts as AutoCraft's own (INFRA_ERROR), not its items'. A job whose run found saved state
 * newer than its build (NEWER_STATE_EXIT, src/runner/saved-state.ts) is handed over: back in the queue for a newer worker, counted
 * as neither a crash nor a failure. A handover the queue refuses (markResumed's limits) ends it failed with NEWER_STATE_FAILED, which
 * the planner leaves out of its failure counts. With `hold` (the lease the process ran the
 * job under) nothing is recorded once another process holds the job: its lease ran out and it was taken back (a job with no lease,
 * a row from before leases, is recorded).
 */
export async function endJob(db: Db, id: number, code: number | null, signal: NodeJS.Signals | null, spawnError: string | null, stopping = false, hold?: { holder: string; epoch: number }): Promise<{ state: "done" | "failed" | "cancelled" | "queued" | "waiting"; error: string | null } | null> {
  // Its process has ended, so it starts no call or run: what it left is read once, beside its row.
  const [jobs, leftovers] = await db.together(() => Promise.all([loadJobs(db, [id]), jobLeftovers(db, id)]));
  const row = jobs.get(id);
  // Its process exits PARKED_EXIT only once the park is written; a job running again by then is a later run's.
  if (code === PARKED_EXIT) return row && (row.state === "waiting" || row.state === "queued") ? { state: row.state, error: null } : null;
  if (!row || row.state !== "running") return null;
  if (hold && row.held_by !== null && (row.held_by !== hold.holder || Number(row.hold_epoch) !== hold.epoch)) return null;
  const finished = code === 0 && !DEADLINE_ERROR.test(row.error ?? "");
  // Stopped by the stop: the process exited on the stop signal (exec.ts exits 143) or was killed. Another exit is the job's own result.
  const stopped = stopping && (code === 143 || signal !== null);
  if (stopped && !finished && !row.cancel_requested_at && await resumeJob(db, id, "the runner stopped", "graceful")) return { state: "queued", error: null };
  const lost = !stopped && code === DB_LOST_EXIT;
  if (lost && !row.cancel_requested_at && await resumeJob(db, id, "the job's database connection was lost", "crash")) return { state: "queued", error: null };
  if (!stopped && code === NEWER_STATE_EXIT && !row.cancel_requested_at && await resumeJob(db, id, "its saved state is newer than this build", "handover")) return { state: "queued", error: null };
  let state: "done" | "failed" | "cancelled";
  let error: string | null = row.error;
  if (row.cancel_requested_at) state = "cancelled";
  else if (finished) state = "done";
  else {
    state = "failed";
    if (stopped) error = RUNNER_STOPPED;
    // A handover the queue refused (its resume limit, a command-line run, a deadline stop): the saved version is raised already, so the end is final; the error names why, in a text the planner leaves out of its failure counts.
    else if (code === NEWER_STATE_EXIT) error = NEWER_STATE_FAILED;
    // Past its resume limit: the error says so in a text INFRA_ERROR matches, so it does not count against the job's items.
    else if (lost && !/database connection was lost/i.test(error ?? "")) error = `The database connection was lost${error ? `: ${error}` : "."}`;
    error ??= spawnError ?? (signal ? `The job's process ended on ${signal}.` : `The job's process exited with code ${code}.`);
  }
  const ended = { id, state, error: state === "failed" ? error : null, clearProgress: state === "done" };
  // With nothing left behind, the end is one batch: the leases and the row. An error text travels as a parameter, so a failed end
  // writes its row first and sends the leases' release with the COMMIT.
  if (!leftovers && ended.error === null) await jobsBatch(db, [releaseJobLeases(db, [id]), ...markEndedStatements(db, [ended])]);
  else if (!leftovers) {
    const own = !db.inTransaction("write");
    await jobsWrite(db, async () => {
      await markEnded(db, [ended]);
      await jobsBatch(db, [releaseJobLeases(db, [id])], { commit: own });
    });
  } else {
    await jobsWrite(db, async () => {
      // Replies an earlier run of the job left unread are not kept, but for a stop's: an open task run's call stays for the task's next job.
      await dropJobCalls(db, "The job ended during this call.", [id], state === "failed" && error === RUNNER_STOPPED);
      await releaseLeases(db, { jobIds: [id] });
      await markEnded(db, [ended]);
    });
  }
  return { state, error: state === "failed" ? error : null };
}

/** A process that stops or kills what is left of a job's process (by its pid), and a line for the log. */
type TakeBack = { stop: (job: { id: number; pid: number | null }) => void; log: (line: string) => void };

/**
 * Whether recovery may take running job `r` at `now` (the server's time, serverNowIso, as `held_until` holds it): it has no lease
 * (a command-line run, or a row from before leases), its lease ran out, or its holder is this process or one of this machine that has exited (src/build/holder.ts mayTakeOver). A job
 * another live process holds is left to it.
 */
export const mayRecover = (r: Pick<HeldRow, "held_by" | "held_until">, now: string): boolean =>
  r.held_by === null || r.held_until === null || r.held_until < now || mayTakeOver(r.held_by);

/**
 * Takes back running jobs whose process is gone: each resumes as `kind` (resumeJob), or ends cancelled (a cancel was asked) or
 * failed (it may not resume). Their own calls, replies, model calls and work leases end as recoverJobs describes; with `scoped` that
 * happens here, job by job, else the caller sweeps them with those of every other job it takes.
 */
async function takeBack(db: Db, rows: HeldRow[], kind: ResumeKind, o: TakeBack & { why: string; who: string; scoped: boolean; expired?: boolean }): Promise<Set<number>> {
  if (!rows.length) return new Set();
  const holdOf = (r: HeldRow): HoldGuard => ({
    heldBy: r.held_by,
    epoch: Number(r.hold_epoch),
    ...(o.expired || (r.held_by !== null && r.held_until !== null && !mayTakeOver(r.held_by)) ? { expired: true } : {}),
  });
  const guards = new Map(rows.map((r) => [r.id, holdOf(r)]));
  for (const r of rows) {
    if (!guards.get(r.id)!.expired) o.stop(r);
  }
  const cancelled = new Set(rows.filter((r) => r.cancel_requested_at !== null).map((r) => r.id));
  const resumed = await resumeJobs(db, rows.filter((r) => !cancelled.has(r.id)).map((r) => ({ id: r.id, kind, hold: guards.get(r.id)! })), o.why);
  const ended = rows.filter((r) => !resumed.has(r.id));
  const endedIds = ended.length ? await jobsWrite(db, async () => {
    const ids = new Set(await markEndedIds(db, ended.map((r) => ({ id: r.id, state: cancelled.has(r.id) ? "cancelled" : "failed", error: cancelled.has(r.id) ? r.error : r.error ?? RUNNER_STOPPED, clearProgress: false, hold: guards.get(r.id)! }))));
    if (!ids.size) return ids;
    const gone = ended.filter((r) => ids.has(r.id));
    // Only a job the restart ended keeps the calls open task runs wait on (as in endJob); a cancelled one or one stopped at its deadline does not.
    const stopped = new Set(gone.filter((r) => !cancelled.has(r.id) && !DEADLINE_ERROR.test(r.error ?? "")).map((r) => r.id));
    await dropJobCalls(db, "The runner stopped during this call.", gone.filter((r) => !stopped.has(r.id)).map((r) => r.id));
    if (o.scoped) {
      // What recoverJobs sweeps for every job it takes, for these alone: the calls open task runs wait on stay (as in endJob).
      await dropJobCalls(db, "The runner stopped during this call.", [...stopped], true);
      await releaseLeases(db, { jobIds: [...ids] });
    } else {
      // Replies an earlier run of the job left unread are not kept (as in endJob).
      outsideJobs(db, await clearJobReplies(db, [...stopped], { keepOpenRuns: true }));
    }
    return ids;
  }) : new Set<number>();
  const taken = new Set([...resumed, ...endedIds]);
  for (const r of rows) {
    if (!taken.has(r.id)) continue;
    if (guards.get(r.id)!.expired) o.stop(r);
    o.log(resumed.has(r.id) ? `job ${r.id}: left running by ${o.who}, queued to resume` : `job ${r.id}: left running by ${o.who}, marked ${cancelled.has(r.id) ? "cancelled" : "failed"}`);
  }
  return taken;
}

/**
 * Jobs left `running` belong to a runner that is gone, unless another live process holds their lease (mayRecover): each other
 * one resumes (resumeJob), or ends cancelled (a cancel was asked) or failed (it may not resume). They resume as after a stop
 * when that runner's stop had begun (RUNNER_STOPPING_MARK), else as after a crash. Agent runs and remote calls end except those
 * of resuming jobs, of jobs a live holder runs and those open task runs wait on, and every work lease ends but those of jobs a
 * live holder runs. `skip` are jobs this process runs; `stop` ends what is left of the process of each other job before the
 * job is resumed or ended. The stop's mark is removed once no job is left to another holder.
 * With `scoped` (job workers claim jobs meanwhile, job_host `workers`) the calls, runs and work leases end job by job, only for the
 * jobs it takes, and of the rest only the agent runs of no job: a sweep of every other job's would also hit a job a worker claimed
 * after the read of the running jobs.
 */
export async function recoverJobs(db: Db, o: TakeBack & { skip: (id: number) => boolean; scoped?: boolean }): Promise<number> {
  const rows = await loadRunning(db);
  const now = await serverNowIso(db);
  const mine = rows.filter((r) => !o.skip(r.id) && mayRecover(r, now));
  const kept = rows.filter((r) => !mine.includes(r)).map((r) => r.id);
  const kind = await stopBegun(db, Date.now()) ? "graceful" as const : "crash" as const;
  const taken = await takeBack(db, mine, kind, { ...o, why: kind === "graceful" ? "the runner stopped for a restart" : "the runner restarted", who: "an earlier runner", scoped: !!o.scoped });
  const keep = [...kept, ...mine.filter((r) => !taken.has(r.id)).map((r) => r.id)];
  // Model calls of a runner that is gone no longer hold an account slot.
  const orphans = await failRunning(db, "The runner stopped during this call.", o.scoped ? { noJob: true } : { exceptJobs: keep });
  if (orphans) o.log(`${orphans} agent runs left running by an earlier runner, marked failed`);
  if (!o.scoped) {
    await withdrawJobCalls(db, "The runner stopped during this call.", undefined, { keepOpenRuns: true, exceptJobs: keep });
    await clearLeases(db, keep);
  }
  if (rows.every((r) => taken.has(r.id) || o.skip(r.id))) await noteStopped(db);
  return taken.size;
}

/**
 * Takes back the running jobs whose lease ran out (expiredHolds; `skip` are jobs this process runs), as recoverJobs takes the jobs of
 * a runner that is gone, with their own calls, model calls and work leases. A lease that ran out was not given up at a stop, so
 * the job resumes as after a crash (MAX_RESUMES), but for a runner's stop that began and did not finish (RUNNER_STOPPING_MARK):
 * a deploy counts as a stop. Returns the ids taken back.
 */
export async function reclaimExpired(db: Db, o: TakeBack & { skip: (id: number) => boolean }): Promise<number[]> {
  const rows = (await expiredHolds(db)).filter((r) => !o.skip(r.id));
  if (!rows.length) return [];
  const kind = await stopBegun(db, Date.now()) ? "graceful" as const : "crash" as const;
  const taken = await takeBack(db, rows, kind, { ...o, why: "the job's lease ran out", who: "a process whose lease ran out", scoped: true, expired: true });
  if (!taken.size) return [];
  const now = await serverNowIso(db);
  if ((await loadRunning(db)).every((r) => o.skip(r.id) || mayRecover(r, now))) await noteStopped(db);
  return rows.filter((r) => taken.has(r.id)).map((r) => r.id);
}
