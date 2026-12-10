// Runs one claimed job: in a worker process of the runner's pool beside other jobs (src/runner/pool.ts), or in a process of
// its own (`autocraft-server runner exec <id>`). Writes progress, the summary or the error, and the job's model usage; the
// runner sets the final state from the exit code.
import type { JobUsage } from "../../web/src/api/types.ts";
import { NoTakerError, setCallContext, StoppedError } from "../agents/call.ts";
import { trackedNames } from "../repos.ts";
import { AUTOPILOT_USER, KEY_ENABLED } from "./autopilot.ts";
import { loadLiveConfig, settingsReading, withSettingsSnapshot, type SettingsSnapshot } from "../data/control/index.ts";
import { loadJobUsage } from "../data/inference/index.ts";
import { openJobPulse, type JobPulse, type JobResult } from "../data/jobs/index.ts";
import { leaseSkipKeys, leaseSkips, pacedKey, skipItem } from "./leases.ts";
import { jobRow, scrub, type JobRow } from "./jobs.ts";
import { exitCodeOf } from "./lifecycle.ts";
import { markSavedVersion, recordResult } from "../data/jobs/index.ts";
import { loadSteps, validateParams, type StepContext } from "./steps.ts";
import { JOB_DEADLINE_ENV, SLICE_SHARE } from "./deadlines.ts";
import type { Db } from "../db/index.ts";
import { openDb } from "../db/open.ts";
import { startPathFlush } from "../db/path-meter.ts";
import { budgetLine, pacedAt, stopWrites, WritePacedError } from "../github/write.ts";
import { jobItem } from "./job-items.ts";
import { JOB_LEASE_ENV, JobScope, parseLeaseEnv } from "./job-scope.ts";
import { ParkedError, parkJob, parksIn, PARKED_EXIT, stopParking, withParking, type ParkRequest } from "./park.ts";
import { NEWER_STATE_EXIT, NewerStateError } from "./saved-state.ts";

const liveWrites = async (db: Db): Promise<boolean> => { const c = await loadLiveConfig(db); return c.pipelineEnabled || c.drain; };

/** At most one write of a running job's progress, counts and cancel flag per this long. */
const PULSE_MS = 2000;

/** How long a stopping job waits for its GitHub writes in flight: inside the runner's 10 s before it kills the job, with time left to record usage. */
const WRITE_SETTLE_MS = 7000;

/** Settings a running step re-reads to stop or to size its parallelism: the pipeline switch and the parallelism. */
const LIVE_SETTINGS = [KEY_ENABLED, "jev_parallel"];

const oneLine = (s: string, max = 500): string => scrub(s.replace(/\s+/g, " ").trim()).slice(0, max);

async function usageOf(db: Db, runs: Set<string>, since: string): Promise<JobUsage | null> {
  return await loadJobUsage(db, [...runs], since);
}

/** A job running in a scope (runJobScoped). */
export type ScopedJob = {
  /** The exit code, once the job's outcome is stored: the step's, or 143 when the stop ended it (a stopped job resumes). */
  done: Promise<number>;
  /**
   * Stops the job, as SIGTERM stopped its process: GitHub writes in flight finish and are recorded, and a write asked for now is
   * not made (its caller waits, and a resumed run makes it); then what the job handled, counted and used so far is stored.
   * Resolves with the exit code once its outcome is stored: 143, or the step's own code when the step returned meanwhile.
   */
  stop(): Promise<number>;
  /** Resolves once the step's own work has returned or thrown. */
  settled: Promise<void>;
  /** Whether it has. */
  isSettled(): boolean;
};

/**
 * Runs job `id` as `scope` (src/runner/job-scope.ts) on `db`: writes progress, the summary or the error, and the job's model usage;
 * the runner sets the final state from the exit code. `deadlineMin`: the deadline the runner enforces, for the step's time slices.
 * The caller ends the scope once `done` resolves.
 */
export function runJobScoped(id: number, o: { db: Db; scope: JobScope; deadlineMin: number | null }): ScopedJob {
  const { db, scope } = o;
  const ran: { code: number | null; ending: Promise<void> | null; stop: Promise<number> | null } = { code: null, ending: null, stop: null };
  let opened: { pulse: JobPulse; usageJson: () => Promise<string | undefined> } | null = null;
  let ready = (): void => {};
  const isReady = new Promise<void>((r) => { ready = r; });
  let stepEnded = (): void => {};
  const ended = new Promise<void>((r) => { stepEnded = r; });
  let settle = (): void => {};
  let isSettled = false;
  const settled = new Promise<void>((r) => { settle = () => { isSettled = true; r(); }; });

  const body = scope.run(async (): Promise<number> => {
    try {
      // The job's row and what its step starts with, in one wave.
      const { value: [row, tracked, settings], stats: loaded } = await db.meter(() => db.together(() => Promise.all([jobRow(db, id), trackedNames(db), settingsReading(db)])));
      if (!row || row.state !== "running" || !row.started_at) {
        console.error(`job ${id} is not running`);
        return 2;
      }
      const startedAt = row.started_at;
      const runs = new Set<string>();
      // A resumed job (src/runner/resuming.ts) adds this run's calls to those of its earlier runs.
      let before: JobUsage | null = null;
      try { before = row.resumes && row.usage ? JSON.parse(row.usage) as JobUsage : null; } catch { /* unreadable: this run's alone */ }
      const pulse = await openJobPulse(db, row, { minMs: PULSE_MS });
      const usageJson = async (): Promise<string | undefined> => {
        const u = await usageOf(db, runs, startedAt);
        const all = u && before ? { calls: before.calls + u.calls, input: before.input + u.input, output: before.output + u.output, costUsd: before.costUsd === null && u.costUsd === null ? null : (before.costUsd ?? 0) + (u.costUsd ?? 0) } : u;
        return all ? JSON.stringify(all) : undefined;
      };
      opened = { pulse, usageJson };
      ready();
      const fail = async (msg: string, code = 1): Promise<Ended> => {
        console.error(`failed: ${msg}`);
        return { code, result: { usage: await usageJson(), error: oneLine(msg) } };
      };
      const step = db.meter(() => runJob(db, id, row, { runs, usageJson, fail, pulse, tracked, settings, deadlineMin: o.deadlineMin }));
      void step.then(settle, settle);
      const { value: { code, result, park, newer }, stats } = await step;
      // The outcome, the last progress and counts, and what the job cost the database, in one write; then a parked run's park, or
      // the version a handed-over job's saved state has, so a build older than it does not claim the job again.
      ran.ending = (async () => {
        const patch = await pulse.end();
        await recordResult(db, id, { ...result, patch, stats: {
          statements: loaded.statements + stats.statements, roundTrips: loaded.roundTrips + stats.roundTrips, ms: loaded.ms + stats.ms, effects: stats.effects,
          // By call site, added to the record of the job's earlier runs that its row had at the start.
          sites: [loaded.sites, stats.sites], sitesBefore: row.db_sites, countsBefore: row,
        } });
        if (newer !== undefined) {
          await markSavedVersion(db, id, newer);
          console.log(`${new Date().toISOString()} its saved state is version ${newer}, newer than this build: handed over`);
        }
        ran.code = park ? await parked(db, id, park) : code;
      })();
      await ran.ending;
      stepEnded();
      return ran.code ?? code;
    } finally {
      ready();
      settle();
    }
  });

  const stop = (): Promise<number> => {
    ran.stop ??= scope.run(async () => {
      // A wait that can park parks at its next look: the job leaves the stop parked, not queued to run again at once.
      stopParking();
      await isReady;
      const p = opened;
      // Ended before its pulse opened (not running, or the load failed): the body's outcome is the job's.
      if (!p) return await body.catch(exitCodeOf);
      const left = await stopWrites("the job is stopping", WRITE_SETTLE_MS, ended);
      if (left) console.log(`${left} GitHub writes still running at the stop; their outcome is unknown`);
      try {
        if (!ran.ending) {
          const patch = await p.pulse.end();
          await recordResult(db, id, { patch, usage: await p.usageJson() });
          if (!ran.ending) console.log("stopped");
        }
      } catch (e) { console.error(`the stopped job's counts are not stored: ${(e as Error).message}`); }
      // Also a step that returned while the counts were stored.
      try { await ran.ending; } catch (e) { console.error(`the job's outcome is not stored: ${(e as Error).message}`); }
      return ran.code ?? 143;
    });
    return ran.stop;
  };

  // An error past the step (opening the database, storing the outcome) ends the job too; a broken connection resumes it.
  const own = body.then(
    async (code) => (ran.stop ? await ran.stop : code),
    async (e: unknown) => {
      if (ran.stop) return await ran.stop;
      scope.run(() => console.error((e as Error)?.stack ?? e));
      return exitCodeOf(e);
    },
  );
  let stopAsked = (): void => {};
  const asked = new Promise<void>((r) => { stopAsked = r; });
  const done = Promise.race([own, asked.then(() => ran.stop!)]);
  return {
    done,
    stop: () => { const p = stop(); stopAsked(); return p; },
    settled,
    isSettled: () => isSettled,
  };
}

/**
 * `autocraft-server runner exec <id>`: the job in a process of its own. On SIGTERM it stops (ScopedJob.stop), then stops the rest of
 * its process group (model calls, builds) and exits with the stop's code.
 */
export async function execJob(id: number): Promise<number> {
  // The runner's claim lease (src/runner/runner.ts spawnJob); a command-line run (src/runner/cli-job.ts) sets none. A value that
  // is set but not a lease is a broken hand-off: the job does not run unfenced. The processes the job starts do not inherit it.
  const leaseText = process.env[JOB_LEASE_ENV];
  const lease = parseLeaseEnv(leaseText);
  delete process.env[JOB_LEASE_ENV];
  if (leaseText !== undefined && !lease) {
    console.error(`job ${id}: ${JOB_LEASE_ENV} is set but is not a lease (<epoch>:<holder>); not running the job without its fence`);
    return 1;
  }
  const db = await openDb();
  const scope = new JobScope(id, (t) => void process.stdout.write(t), lease);
  const deadlineMin = Number(process.env[JOB_DEADLINE_ENV]);
  const job = runJobScoped(id, { db, scope, deadlineMin: deadlineMin > 0 ? deadlineMin : null });
  // Its per-path rows go to the runner over the IPC channel it listens through each minute, so a job that is killed or runs for
  // hours loses at most a minute of them; without a channel they are written here (src/db/path-meter.ts).
  const paths = startPathFlush(db, "job", { toParent: true });
  let stopping = false;
  process.once("SIGTERM", () => {
    stopping = true;
    void job.stop().then(async (code) => {
      await paths.stop();
      scope.end({ cut: true });
      process.on("SIGTERM", () => {});
      try { process.kill(-process.pid, "SIGTERM"); } catch { /* not a group leader (a command-line run) */ }
      process.exit(code);
    });
  });
  const code = await job.done;
  // Stopping: the handler exits once the outcome is stored. Otherwise the process exits with the code, which ends the job.
  if (stopping) await new Promise<never>(() => {});
  // The runner exits this process now: the after-commit work of the writes the step left running in the background
  // (re-checks, a gate build cancel, the re-step of an item) would be lost, so it ends first.
  await db.settled();
  // Its last per-path rows go to the runner, or are written here without a channel.
  await paths.stop();
  return code;
}

/**
 * How a job's step ended: the exit code and what its row records; `park` when its run parked (src/runner/park.ts), `newer` (the
 * version found) when its run found saved state newer than this build (src/runner/saved-state.ts).
 */
type Ended = { code: number; result: JobResult; park?: ParkRequest; newer?: number };

/**
 * Writes a parked run's park: PARKED_EXIT once the job is `waiting`, or `queued` again because its wait ended meanwhile; 1 when it
 * may not park (a cancel or a deadline stop was asked, or it no longer runs), which endJob records as that end.
 */
async function parked(db: Db, id: number, req: ParkRequest): Promise<number> {
  const to = await parkJob(db, id, req);
  console.log(`${new Date().toISOString()} ${to === "waiting" ? `parked: ${req.on.join(", ")}, until ${new Date(req.until).toISOString()}` : to === "queued" ? "its wait ended while it parked: queued to run again" : "not parked: the job no longer runs, or a stop was asked"}`);
  return to === null ? 1 : PARKED_EXIT;
}

/** Runs the job's step. */
async function runJob(db: Db, id: number, row: JobRow, o: { runs: Set<string>; usageJson: () => Promise<string | undefined>; fail: (msg: string, code?: number) => Promise<Ended>; pulse: JobPulse; tracked: string[]; settings: SettingsSnapshot; deadlineMin: number | null }): Promise<Ended> {
  const { runs, usageJson, fail, pulse } = o;
  const startedAt = row.started_at!;
  const step = (await loadSteps()).get(row.step);
  if (!step) return await fail(`no step ${row.step} in this build`);
  console.log(`${new Date().toISOString()} job ${id}: ${step.name} ${row.params}, requested by ${row.requested_by}`);
  let params;
  try {
    params = validateParams(step, JSON.parse(row.params), o.tracked);
    const why = step.available?.() ?? (step.check ? await step.check(db, params) : null);
    if (why) return await fail(why);
  } catch (e) {
    return await fail((e as Error).message, exitCodeOf(e));
  }

  let lastProgress = 0;
  // The runner passes the deadline it enforces.
  const sliceMs = o.deadlineMin !== null ? o.deadlineMin * 60_000 * SLICE_SHARE : null;
  const ctx: StepContext = {
    db,
    job: { id, requestedBy: row.requested_by, startedAt, resumes: Number(row.resumes ?? 0), requestedAt: row.requested_at },
    params,
    async progress(text) {
      const t = Date.now();
      if (t - lastProgress < 1000) return;
      lastProgress = t;
      pulse.progress(oneLine(text, 200));
      console.log(text);
    },
    log: (line) => console.log(line),
    usageRun: (r) => void runs.add(r),
    // Counts of a resumed job add to its earlier runs', so the daily limits see all of them.
    handled: (n) => pulse.handled(n),
    acted: (n) => pulse.acted(n),
    cancelled: async () => await pulse.cancelled(),
    stopping: async () => await ctx.cancelled() || (row.requested_by === AUTOPILOT_USER && !(await loadLiveConfig(db)).pipelineEnabled),
    // The pulse reads the row's started_at, the runner's claim time, which the deadline counts from.
    timeUp: async () => sliceMs !== null && await pulse.timeUp(sliceMs),
    sliceEndsAt: () => (sliceMs === null ? null : Date.parse(startedAt) + sliceMs),
  };
  setCallContext({ jobId: id, step: step.name, stage: step.stage, class: step.priority ?? 0, ...(typeof params.repo === "string" && { repo: params.repo }), cancelled: ctx.cancelled,
    // Model calls (local and remote) are withdrawn when the pipeline is switched off, not during a drain: running jobs finish with their calls.
    stopping: async () => await ctx.cancelled() || (row.requested_by === AUTOPILOT_USER && !await liveWrites(db)) });
  try {
    // One reading of the settings table serves the step's reads; the keys it polls to stop or throttle stay live.
    const run = () => withSettingsSnapshot(db, () => step.run(ctx), Promise.resolve(o.settings), { live: LIVE_SETTINGS, watchWrites: true });
    const summary = parksIn(step.name, o.settings) ? await withParking({ db, jobId: id, waits: Number(row.waits ?? 0) }, run) : await run();
    // Items skipped for a lease are work left for a later job: the planner retries once no job holds a lease (unchangedSinceIdle).
    const result = { usage: await usageJson(), ...(leaseSkips() ? { leaseSkips: leaseSkips(), leaseSkipKeys: leaseSkipKeys() } : {}), summary: oneLine(summary) };
    console.log(`${new Date().toISOString()} done: ${summary}`);
    return { code: 0, result };
  } catch (e) {
    if (e instanceof ParkedError) return { code: PARKED_EXIT, park: e.req, result: { usage: await usageJson(), ...(leaseSkips() ? { leaseSkips: leaseSkips(), leaseSkipKeys: leaseSkipKeys() } : {}) } };
    // Saved state newer than this build: no failure; endJob puts the job back in the queue for a newer worker.
    if (e instanceof NewerStateError) return { code: NEWER_STATE_EXIT, newer: e.version, result: { usage: await usageJson(), ...(leaseSkips() ? { leaseSkips: leaseSkips(), leaseSkipKeys: leaseSkipKeys() } : {}) } };
    if (e instanceof StoppedError || e instanceof NoTakerError) {
      const summary = e instanceof NoTakerError ? `skipped: ${e.message}` : "stopped: the pipeline was switched off";
      const result = { usage: await usageJson(), ...(leaseSkips() ? { leaseSkips: leaseSkips(), leaseSkipKeys: leaseSkipKeys() } : {}), summary };
      console.log(`${new Date().toISOString()} done: ${summary}`);
      return { code: 0, result };
    }
    // A write the budget held back is no failure of the step or its items: the job ends waiting, with the time the budget frees,
    // and its work is left for a later job (no failure count, no backoff), which the planner queues once the budget has room.
    if (e instanceof WritePacedError) {
      const at = pacedAt(e), line = budgetLine(at);
      const repo = typeof params.repo === "string" ? params.repo : null, number = typeof params.number === "number" ? params.number : null;
      skipItem(pacedKey(`${repo ?? ""}#${number ?? ""}`, at), ctx.log, e.message);
      if (repo !== null && number !== null) await jobItem(db, repo, number, line, ctx.log);
      const result = { usage: await usageJson(), leaseSkips: leaseSkips(), leaseSkipKeys: leaseSkipKeys(), summary: `waiting: ${line}` };
      console.log(`${new Date().toISOString()} done: ${result.summary}`);
      return { code: 0, result };
    }
    console.error((e as Error).stack ?? e);
    return await fail((e as Error).message ?? String(e), exitCodeOf(e));
  }
}
