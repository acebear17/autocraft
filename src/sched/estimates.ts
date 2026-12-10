// Resource estimates (the resource-aware scheduler, step 2): the hourly `estimates` core job measures what each stage of a task
// needed over the last ESTIMATE_DAYS days, per (resource, repo, kind, stage) of src/task/contract.ts KIND_STAGES, and replaces
// resource_estimates with n, p50 and p90 (nearest rank) per key, for the repo and for every repo of the kind ('*'). Sources:
//   workspace seed     a workspace pod's create to its `seeded` phase, per repo, counted under every kind with a seed stage
//   workspace session  a task run's claim to its end
//   inference          a done model call's lease to its end: `task.push-check` as stage push-check, every other call as calls
//   build              a done gate build's start to its end, with its average cores and peak memory (TaskResult cpuMs, peakMemBytes)
//   github             the done GitHub writes of an ended task's jobs (audit rows by jobId), zeros included
// External CI has no source yet. The reader (src/data/sched/estimates.ts estimateOf) falls back from the repo's row to the kind's
// to DEFAULT_ESTIMATES, taking a row only with AUTO_MIN_BUILDS samples. The same job replaces merge_odds: of the pull request tasks
// that ended in the window on items merged or closed by now, per merge stage of the score (src/sched/score.ts), how many merged.
import type { Db } from "../db/index.ts";
import {
  ANY_REPO, forgetEstimates, forgetMergeOdds, loadEstimateSamples, loadMergeOddsSamples, replaceEstimates, replaceMergeOdds,
  type EstimateRow, type EstimateSamples, type MergeOddsRow, type MergeOddsSample,
} from "../data/sched/index.ts";
import type { MergeStage } from "./score.ts";
import { KIND_STAGES, type StageResource, type TaskKind } from "../task/contract.ts";
import type { TaskResult } from "../../web/src/api/types.ts";

/** How far back the samples go. */
export const ESTIMATE_DAYS = 7;
/** How often the core's schedule queues the `estimates` job (src/runner/core-schedule.ts). */
export const ESTIMATES_EVERY_MS = 3600_000;
/** The model call of a task's push check (src/task/push-check.ts); every other call of a task job is a call of its session. */
const PUSH_CHECK_PROMPT = "task.push-check";

/** The build stages of KIND_STAGES: the build_tasks.step values the job reads. */
export const BUILD_STAGES: readonly string[] = [...new Set(Object.values(KIND_STAGES).flatMap((s) => s.filter((x) => x.resource === "build").map((x) => x.stage)))];

const stagesOf = (kind: string): readonly { stage: string; resource: StageResource }[] => KIND_STAGES[kind as TaskKind] ?? [];
const has = (kind: string, resource: StageResource, stage: string): boolean => stagesOf(kind).some((s) => s.resource === resource && s.stage === stage);

/** The value at fraction `p` of sorted `xs` (nearest rank). */
const rank = (xs: readonly number[], p: number): number => xs[Math.max(0, Math.ceil(p * xs.length) - 1)]!;

type Sample = { value: number; cores?: number; peak?: number };

/** A build's average cores over its measured steps and its largest peak memory, from the worker's results. */
function buildUse(results: string): { cores?: number; peak?: number } {
  let rs: TaskResult[];
  try {
    rs = JSON.parse(results) as TaskResult[];
  } catch {
    return {};
  }
  if (!Array.isArray(rs)) return {};
  let cpu = 0, ms = 0, peak = 0;
  for (const r of rs) {
    if (!r || r.timedOut || r.oomKilled) continue;
    if (typeof r.cpuMs === "number" && r.cpuMs > 0 && r.durationMs > 0) { cpu += r.cpuMs; ms += r.durationMs; }
    if (typeof r.peakMemBytes === "number" && Number.isFinite(r.peakMemBytes)) peak = Math.max(peak, r.peakMemBytes);
  }
  return { ...(ms > 0 && { cores: cpu / ms }), ...(peak > 0 && { peak }) };
}

/** The rows of resource_estimates from the samples: one per key with samples, for its repo and for every repo of its kind. */
export function estimateRows(s: EstimateSamples): EstimateRow[] {
  const groups = new Map<string, { key: Omit<EstimateRow, "n" | "p50" | "p90" | "cpuMillicores" | "memoryBytes">; xs: Sample[] }>();
  const add = (resource: StageResource, repo: string, kind: string, stage: string, x: Sample): void => {
    if (!(x.value >= 0) || !Number.isFinite(x.value)) return;
    for (const r of [repo, ANY_REPO]) {
      const id = `${resource}\t${r}\t${kind}\t${stage}`;
      const g = groups.get(id) ?? groups.set(id, { key: { resource, repo: r, kind, stage }, xs: [] }).get(id)!;
      g.xs.push(x);
    }
  };
  const tasks = new Map(s.tasks.map((t) => [t.id, t]));
  const taskOfJob = new Map<number, { id: number; repo: string; kind: string; ended: boolean }>();
  for (const j of s.jobs) {
    const t = tasks.get(j.task);
    if (t) taskOfJob.set(j.id, t);
  }
  const ms = (from: string, to: string): number => Date.parse(to) - Date.parse(from);

  const seedKinds = Object.keys(KIND_STAGES).filter((k) => has(k, "workspace", "seed"));
  for (const x of s.seeds) for (const kind of seedKinds) add("workspace", x.repo, kind, "seed", { value: ms(x.createdAt, x.seededAt) });
  for (const r of s.runs) {
    const t = tasks.get(r.task);
    if (t && has(t.kind, "workspace", "session")) add("workspace", t.repo, t.kind, "session", { value: ms(r.claimedAt, r.endedAt) });
  }
  for (const c of s.calls) {
    const t = taskOfJob.get(c.job);
    const stage = c.promptId === PUSH_CHECK_PROMPT ? "push-check" : "calls";
    if (t && has(t.kind, "inference", stage)) add("inference", t.repo, t.kind, stage, { value: c.endedAt - c.leasedAt });
  }
  for (const b of s.builds) {
    const t = taskOfJob.get(b.job);
    if (t && has(t.kind, "build", b.step)) add("build", t.repo, t.kind, b.step, { value: ms(b.startedAt, b.endedAt), ...buildUse(b.results) });
  }
  const writes = new Map<number, number>();
  for (const w of s.writes) {
    const t = taskOfJob.get(w.job);
    if (t) writes.set(t.id, (writes.get(t.id) ?? 0) + 1);
  }
  for (const t of tasks.values()) if (t.ended && has(t.kind, "github", "push")) add("github", t.repo, t.kind, "push", { value: writes.get(t.id) ?? 0 });

  return [...groups.values()].map(({ key, xs }) => {
    const values = xs.map((x) => x.value).sort((a, b) => a - b);
    const cores = xs.flatMap((x) => (x.cores === undefined ? [] : [x.cores])).sort((a, b) => a - b);
    const peaks = xs.flatMap((x) => (x.peak === undefined ? [] : [x.peak])).sort((a, b) => a - b);
    return {
      ...key, n: values.length, p50: rank(values, 0.5), p90: rank(values, 0.9),
      cpuMillicores: cores.length ? Math.round(rank(cores, 0.5) * 1000) : null, memoryBytes: peaks.length ? rank(peaks, 0.9) : null,
    };
  });
}

/**
 * The merge stage (src/sched/score.ts MergeStage) a pull request task was at when it was made: an approval for merge before it (a
 * pushing task or a review), else a start before it, else none. The item's approval and start as they stand now: one withdrawn
 * since counts as never made.
 */
export function oddsStageOf(s: Pick<MergeOddsSample, "pushes" | "createdAt" | "approvedAt" | "startedAt">): MergeStage {
  if (s.approvedAt !== null && s.approvedAt <= s.createdAt) return s.pushes ? "approved-push" : "approved-review";
  return s.startedAt !== null && s.startedAt <= s.createdAt ? "started-pr" : "unstarted-pr";
}

/** The rows of merge_odds from the samples: per merge stage with samples, how many and how many of them merged. */
export function mergeOddsRows(samples: readonly MergeOddsSample[]): MergeOddsRow[] {
  const by = new Map<MergeStage, MergeOddsRow>();
  for (const s of samples) {
    const stage = oddsStageOf(s);
    const r = by.get(stage) ?? by.set(stage, { stage, n: 0, merged: 0 }).get(stage)!;
    r.n++;
    if (s.merged) r.merged++;
  }
  return [...by.values()];
}

/**
 * Measures the last ESTIMATE_DAYS days and replaces resource_estimates and merge_odds, then drops this process's cached tables;
 * returns the estimate row count.
 */
export async function refreshEstimates(db: Db, nowMs: number = Date.now()): Promise<number> {
  const since = new Date(nowMs - ESTIMATE_DAYS * 86400_000).toISOString(), at = new Date(nowMs).toISOString();
  const [samples, odds] = await Promise.all([loadEstimateSamples(db, { since, buildSteps: BUILD_STAGES }), loadMergeOddsSamples(db, { since })]);
  const rows = estimateRows(samples);
  await replaceEstimates(db, rows, at);
  await replaceMergeOdds(db, mergeOddsRows(odds), at);
  forgetEstimates(db);
  forgetMergeOdds(db);
  return rows.length;
}
