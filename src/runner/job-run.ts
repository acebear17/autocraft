// One job run in this process: its log file, its scope (src/runner/job-scope.ts) with its claim's lease, the step's run
// (runJobScoped), the scope's end once the outcome is stored, and the check that what the job left running settles. A worker of
// the runner's pool (src/runner/worker-main.ts) and a job worker's in-process jobs (src/runner/job-host.ts) run jobs through it.
// Also the stall log: a timer that fires late names the jobs the process ran.
import { createWriteStream } from "node:fs";
import type { Db } from "../db/index.ts";
import { runJobScoped, type ScopedJob } from "./exec.ts";
import { JobScope, type JobLease } from "./job-scope.ts";

/** How long an ended job's leftover work may run on before its process reports it stuck, and is replaced once its other jobs end. */
export const SETTLE_MS = 30_000;
/** An event-loop stall this long is logged with the jobs the process runs. */
export const STALL_LOG_MS = 1000;

/** A job running in this process (runScopedJob). */
export type JobRun = {
  scope: JobScope;
  job: ScopedJob;
  step: string | null;
  /** The exit code, once the job's outcome is stored, its scope has ended and its log is closed. */
  done: Promise<number>;
  /**
   * Ends the job's scope at once as a killed process's exit ended it: its database and GitHub access throw from now on. A step that
   * still runs then gets `settleMs` to unwind before `onStuck`, also when `done` never resolves.
   */
  cut(): void;
};

/**
 * Runs job `id` in this process under `lease` (null: a run no claim leased), with its output appended to `logPath`. `deadlineMin`:
 * the deadline its host enforces (0 or less: none). Once the step's outcome is stored the scope ends, cut when the step still ran
 * (the job was stopped); work it left running after that is given `settleMs` (default SETTLE_MS) to unwind before `onStuck` is called.
 * The watch starts once per run: at `cut()` (a kill) when the step still runs, or once the outcome is stored, whichever comes first;
 * so a step that never yields, whose outcome is never stored, still reaches `onStuck`.
 */
export function runScopedJob(o: { db: Db; id: number; lease: JobLease | null; logPath: string; deadlineMin: number; step?: string | null; settleMs?: number; onStuck?: (id: number) => void }): JobRun {
  const settleMs = o.settleMs ?? SETTLE_MS;
  const log = createWriteStream(o.logPath, { flags: "a" });
  log.on("error", (e) => console.error(`job ${o.id}: log not written: ${e.message}`));
  const scope = new JobScope(o.id, (t) => void log.write(t), o.lease);
  const job = runJobScoped(o.id, { db: o.db, scope, deadlineMin: o.deadlineMin > 0 ? o.deadlineMin : null });
  // The job's leftover work unwinds at its next database or GitHub access (JobEndedError); work that does not keeps memory and
  // timers in this process, which its host then replaces once its other jobs have ended. Watched once: from a cut or from `done`.
  let watched = false;
  const watch = (): void => {
    if (watched) return;
    watched = true;
    void watchSettle(o.id, job, settleMs, o.onStuck);
  };
  const done = job.done.then(async (code) => {
    // A job stopped mid-step ends as its process's exit ended it; one whose step returned leaves shared work running.
    const cut = !job.isSettled();
    scope.end({ cut });
    await new Promise<void>((r) => log.end(r));
    if (cut) watch();
    return code;
  });
  // A kill does not wait for `done`: a step blocked on an await that never settles would never be watched otherwise.
  const cut = (): void => {
    scope.end({ cut: true });
    if (!job.isSettled()) watch();
  };
  return { scope, job, step: o.step ?? null, done, cut };
}

async function watchSettle(id: number, job: ScopedJob, settleMs: number, onStuck?: (id: number) => void): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const over = await Promise.race([job.settled.then(() => true), new Promise<boolean>((r) => { timer = setTimeout(() => r(false), settleMs).unref(); })]);
  clearTimeout(timer);
  if (over) return;
  console.error(`job ${id}: its work still runs ${Math.round(settleMs / 1000)} s after its end`);
  onStuck?.(id);
}

/**
 * Logs each event-loop stall of STALL_LOG_MS or more with `running()`, the jobs that ran then (the suspects), until the returned
 * function is called. A timer that fires late means something held the event loop. Only logs.
 */
export function watchJobStalls(running: () => string[]): () => void {
  let expected = Date.now() + 100;
  const timer = setInterval(() => {
    const late = Date.now() - expected;
    expected = Date.now() + 100;
    if (late >= STALL_LOG_MS) console.error(`event loop stalled ${Math.round(late)} ms; running: ${running().join(", ") || "none"}`);
  }, 100).unref();
  return () => clearInterval(timer);
}

/** A job as the stall log names it: its id and step. */
export const stallName = (id: number, run: Pick<JobRun, "step">): string => `${id}${run.step ? ` ${run.step}` : ""}`;
