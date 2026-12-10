// What a repo's recent cars and approvals measure: CI time C, approval rate, ejection share, runner queue time and CI minutes. The
// close rule and the layer target adapt to these (params.ts), and the merge report shows them.
//
// Interface for readers (the merge report, the queue view): `loadMetrics(db, repo, now)` returns a `TrainMetrics` (types.ts):
// - `ciMs`, `ciFrom`: C, the median wall time (first run created to last run completed) of the newest CI_CARS green cars. A car is
//   green when every run on its tip completed with success, skipped or neutral, none was cancelled and its failed jobs were never
//   rerun. With no such car: the default branch's CI median (ciFrom "main"), else TRAIN_CI_FALLBACK_MS ("fallback").
// - `approvalsPerMin`, `windowMs`: PRs entering the merge queue per minute over the last max(2C, 60 min).
// - `ejectionShare`: of the PRs batched into the newest EJECTION_CARS ended cars of the last EJECTION_DAYS days, the share ejected
//   as a culprit (ejections later shown wrong left out); null under EJECTION_MIN_PRS batched PRs.
// - `queueMs`: median runner queue time (started_at − created_at) of the newest RECENT_RUNS car runs that started; null with none.
// - `ciMinutes`: wall minutes, start to completion (or now while running), of the car runs created in the window.
// `carCiMs` is exported for a reader that already holds the runs. One call reads 5 statements.
import { ciMedianMsOf, medianMs } from "../../data/item/index.ts";
import { countQueueEntries, loadBatchedEjected, loadQueueEntryTimes, loadRecentCarRuns, type CarRunStat } from "../../data/merge/index.ts";
import type { Db } from "../../db/index.ts";
import { TRAIN_CI_FALLBACK_MS } from "../../stages/registry.ts";
import type { TrainMetrics } from "./types.ts";

/** Car runs read per call: enough for CI_CARS green cars of a repo with several workflows. */
export const RECENT_RUNS = 300;
/** Green cars the median C is taken over. */
export const CI_CARS = 20;
/** The approval-rate window is max(2C, this). */
export const RATE_WINDOW_MIN_MS = 60 * 60_000;
/** How far back the pass reads queue entry times beside its other metrics: the rate window of a repo whose CI takes up to 2 hours. */
const ENTRIES_AHEAD_MS = 4 * 3_600_000;
/** At most this many entry times are read; a window with more is counted by the database. */
const ENTRIES_AHEAD_MAX = 500;
export const EJECTION_CARS = 100;
export const EJECTION_DAYS = 14;
/** Fewer batched PRs than this say nothing about the ejection share. */
export const EJECTION_MIN_PRS = 20;

const GREEN = new Set(["success", "skipped", "neutral"]);

const msOf = (iso: string | null): number | null => {
  if (iso === null) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
};

/** C from car runs (newest first): the median wall time of the newest CI_CARS green cars, or null with none. */
export function carCiMs(runs: readonly CarRunStat[]): number | null {
  const byCar = new Map<number, CarRunStat[]>();
  for (const r of runs) byCar.set(r.car, [...(byCar.get(r.car) ?? []), r]);
  const times: number[] = [];
  for (const carRuns of byCar.values()) {
    if (times.length >= CI_CARS) break;
    if (carRuns.some((r) => r.carReruns > 0 || r.cancelled || r.conclusion === null || !GREEN.has(r.conclusion))) continue;
    const start = Math.min(...carRuns.map((r) => msOf(r.createdAt) ?? Infinity));
    const end = Math.max(...carRuns.map((r) => msOf(r.completedAt) ?? -Infinity));
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) times.push(end - start);
  }
  return medianMs(times);
}

export async function loadMetrics(db: Db, repo: string, now: Date): Promise<TrainMetrics> {
  const t = now.getTime();
  // The queue entries of the likely window come in the same wave; a window that reaches further is counted once it is known.
  const [runs, mainMs, ended, recent] = await db.together(() => Promise.all([
    loadRecentCarRuns(db, repo, RECENT_RUNS),
    ciMedianMsOf(db, repo),
    loadBatchedEjected(db, repo, new Date(t - EJECTION_DAYS * 86_400_000).toISOString(), EJECTION_CARS),
    loadQueueEntryTimes(db, repo, new Date(t - ENTRIES_AHEAD_MS).toISOString(), ENTRIES_AHEAD_MAX),
  ]));
  const carMs = carCiMs(runs);
  const [ciMs, ciFrom]: [number, TrainMetrics["ciFrom"]] = carMs !== null ? [carMs, "cars"] : mainMs !== null ? [mainMs, "main"] : [TRAIN_CI_FALLBACK_MS, "fallback"];
  const windowMs = Math.max(2 * ciMs, RATE_WINDOW_MIN_MS);
  const since = t - windowMs;
  const sinceAt = new Date(since).toISOString();
  const entries = since >= t - ENTRIES_AHEAD_MS && recent.length < ENTRIES_AHEAD_MAX ? recent.filter((at) => at >= sinceAt).length : await countQueueEntries(db, repo, sinceAt);
  const queued: number[] = [];
  let ciMinutes = 0;
  for (const r of runs) {
    const created = msOf(r.createdAt), started = msOf(r.startedAt);
    if (created === null || started === null) continue;
    if (started >= created) queued.push(started - created);
    if (created >= since) ciMinutes += Math.max(0, (msOf(r.completedAt) ?? t) - started) / 60_000;
  }
  return {
    ciMs, ciFrom,
    approvalsPerMin: entries / (windowMs / 60_000),
    windowMs,
    ejectionShare: ended.batched >= EJECTION_MIN_PRS ? ended.ejected / ended.batched : null,
    queueMs: medianMs(queued),
    ciMinutes: Math.round(ciMinutes),
  };
}
