// The item core's schedule (core v2): the runner queues the core's jobs from its tick, while the core_v2 setting is on and
// whatever the pipeline switch says (the switches gate only automatic work, which the facts read). One `item` job when a
// wait comes due by time, new code is to release faults or a layer's health check is due; one `merge` job when a merge wake
// (request-merge, leave-merge) is due, or a merge queue or batch is waiting or a PR's CI read is due (at most once a minute
// for those alone: CI and mergeable state move outside AutoCraft); one `effects` job when other writes are due; one `status`
// job once a merge or effects job that acted, failed, was cancelled or was resumed has ended since the last one, or a row changed
// since (at most once a minute for those alone), or the last one failed (after a minute); a `sweep` job every SWEEP_EVERY_MS, and at once
// when new code runs; an `estimates` job every ESTIMATES_EVERY_MS (src/sched/estimates.ts); and one `task` job per task a
// Task Runner may take now, with the login the routing bound it to, or whose run is open.
import type { Db } from "../db/index.ts";
import { enqueueJobs, loadLastJobPerStep, loadLiveJobs, loadSweepVersion, saveSweepVersion, type NewJob } from "../data/jobs/index.ts";
import { SWEEP_EVERY_MS } from "../item/sweep.ts";
import { CI_READ_MS } from "../item/ci-poll.ts";
import { ESTIMATES_EVERY_MS } from "../sched/estimates.ts";
import { coreOn, effectsWork, itemWork, MERGE_JOBS_AT_ONCE, mergeWork, statusDue, taskWork } from "./core-steps.ts";
export { QUEUE_POLL_MS } from "./core-steps.ts";
import { codeVersion } from "./core-health.ts";
import { APPROVED_LANE } from "./steps.ts";

/** Who the core's jobs are requested by: not the autopilot, so they run while the pipeline switch is off. */
export const CORE_USER = "core";
/** Least time between two merge jobs that only read CI (src/item/ci-poll.ts). */
export { CI_READ_MS };

/** Queues the core's due jobs; returns how many were queued. `version` is the running code's (codeVersion when absent). */
export async function scheduleCore(db: Db, nowMs: number = Date.now(), version?: string): Promise<number> {
  if (!(await coreOn(db))) return 0;
  const now = new Date(nowMs).toISOString();
  const live = await loadLiveJobs(db);
  const has = (step: string) => live.some((j) => j.step === step);
  const last = await loadLastJobPerStep(db, ["merge", "effects", "status", "sweep", "estimates"]);
  const ago = (step: string) => {
    const at = last.get(step)?.requested_at;
    return at ? nowMs - Date.parse(at) : Infinity;
  };
  const jobs: NewJob[] = [];
  const job = (step: string, params: Record<string, unknown> = {}, repo: string | null = null) => jobs.push({ step, params, repo, by: CORE_USER });

  if (!has("item") && (await itemWork(db, now))) job("item");
  // Merge jobs run side by side, each claiming due lanes: a further one is queued while none waits to start and fewer than
  // MERGE_JOBS_AT_ONCE run, so lanes that come due while a slow pass runs do not wait for it. A lane is due on its own clock;
  // only a job for the CI read alone waits CI_READ_MS after the last merge job.
  const merges = live.filter((j) => j.step === "merge");
  if (merges.length < MERGE_JOBS_AT_ONCE && !merges.some((j) => j.state !== "running")) {
    if (await mergeWork(db, now, { queues: true, ci: !merges.length && ago("merge") >= CI_READ_MS })) job("merge");
  }
  if (!has("effects") && (await effectsWork(db, now))) job("effects");
  if (!has("status") && await statusDue(db, nowMs, last.get("status"))) job("status");
  // New code re-runs every swept item at once: a reducer change can change the wait of an item no event will touch. Once per
  // version, whatever that sweep's outcome, so a failing sweep is not queued again on every tick.
  let newVersion: string | null = null;
  if (!has("sweep")) {
    const v = version ?? codeVersion();
    if ((await loadSweepVersion(db)) !== v) newVersion = v;
    if (newVersion !== null || ago("sweep") >= SWEEP_EVERY_MS) job("sweep");
  }
  if (!has("estimates") && ago("estimates") >= ESTIMATES_EVERY_MS) job("estimates");
  const taken = new Set(live.filter((j) => j.step === "task").map((j) => taskOfParams(j.params)));
  for (const { task: t, login } of await taskWork(db, now)) {
    if (taken.has(t.id)) continue;
    job("task", { repo: t.item.repo, number: t.item.number, task: t.id, lane: APPROVED_LANE, ...(login !== null && { login }) }, t.item.repo);
  }
  if (!jobs.length) return 0;
  const queued = (await enqueueJobs(db, jobs)).queued.size;
  if (newVersion !== null) await saveSweepVersion(db, newVersion);
  return queued;
}

function taskOfParams(params: string): number | null {
  try {
    const t = (JSON.parse(params) as { task?: unknown }).task;
    return typeof t === "number" ? t : null;
  } catch {
    return null;
  }
}
