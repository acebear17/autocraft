// Resource estimates (resource_estimates): what each stage of a task needs, per (resource, repo, kind, stage) of
// src/task/contract.ts KIND_STAGES. The hourly `estimates` job (src/sched/estimates.ts) reads its samples here and replaces the
// table; the scheduler's later steps read it through `loadEstimates` and `estimateOf`. Beside it, merge_odds: how often work at each
// merge stage of the score ended in a merge (`loadMergeOdds`).
// reads: jobs, tasks, task_runs (task), item_state (item), remote_calls (runners), pod_phases, workspaces, build_tasks (build), audit (control)
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import type { StageResource } from "../../task/contract.ts";
import { AUTO_MIN_BUILDS } from "../build/index.ts";

export { AUTO_MIN_BUILDS };

/** The repo of a row that holds every repo's samples of its kind. */
export const ANY_REPO = "*";
/** A process reads the table again after this long; the job's own process forgets it at once after a refresh. */
export const ESTIMATES_TTL_MS = 10 * 60_000;

/** One row of resource_estimates. Times in ms; github: writes per task. cpuMillicores and memoryBytes: build rows only. */
export type EstimateRow = {
  resource: StageResource; repo: string; kind: string; stage: string;
  n: number; p50: number; p90: number; cpuMillicores: number | null; memoryBytes: number | null;
};
/** The table by key (estimateKey). */
export type EstimateTable = ReadonlyMap<string, EstimateRow>;
/** Where an estimate came from: the repo's own row of the kind, the kind's row over every repo, or DEFAULT_ESTIMATES. */
export type EstimateSource = "repo-kind" | "kind" | "default";
export type Estimate = { n: number; p50: number; p90: number; cpuMillicores: number | null; memoryBytes: number | null; source: EstimateSource };
export type EstimateQuery = { resource: StageResource; repo: string; kind: string; stage: string };

const MIN = 60_000;
/**
 * The estimates of a stage no row of which has AUTO_MIN_BUILDS samples, typed in: ms, writes per task for github. External CI
 * has no measured source yet, so its rows are always these.
 */
export const DEFAULT_ESTIMATES: Record<StageResource, Record<string, { p50: number; p90: number }>> = {
  workspace: { seed: { p50: 2 * MIN, p90: 5 * MIN }, session: { p50: 20 * MIN, p90: 60 * MIN } },
  inference: { calls: { p50: 10 * MIN, p90: 30 * MIN }, "push-check": { p50: 1 * MIN, p90: 3 * MIN } },
  build: { "gate-licences": { p50: 2 * MIN, p90: 5 * MIN }, "gate-lint": { p50: 10 * MIN, p90: 20 * MIN }, "ci-build-test": { p50: 20 * MIN, p90: 45 * MIN } },
  github: { push: { p50: 2, p90: 4 } },
  ci: { ci: { p50: 30 * MIN, p90: 60 * MIN } },
};

export const estimateKey = (k: EstimateQuery): string => `${k.resource}\t${k.repo}\t${k.kind}\t${k.stage}`;

/**
 * The estimate of a stage: the (repo, kind) row when it has at least AUTO_MIN_BUILDS samples, else the kind's row over every repo
 * with that many, else DEFAULT_ESTIMATES (zero for a stage it does not list).
 */
export function estimateOf(table: EstimateTable, k: EstimateQuery): Estimate {
  for (const [repo, source] of [[k.repo, "repo-kind"], [ANY_REPO, "kind"]] as const) {
    const r = table.get(estimateKey({ ...k, repo }));
    if (r && r.n >= AUTO_MIN_BUILDS) return { n: r.n, p50: r.p50, p90: r.p90, cpuMillicores: r.cpuMillicores, memoryBytes: r.memoryBytes, source };
  }
  const d = DEFAULT_ESTIMATES[k.resource]?.[k.stage] ?? { p50: 0, p90: 0 };
  return { n: 0, p50: d.p50, p90: d.p90, cpuMillicores: null, memoryBytes: null, source: "default" };
}

const cache = new WeakMap<Db, { at: number; table: Promise<EstimateTable> }>();

/** The whole table, read at most once per ESTIMATES_TTL_MS per Db (a failed read is not kept). 1 statement. */
export function loadEstimates(db: Db, nowMs: number = Date.now(), given?: readonly Record<string, unknown>[]): Promise<EstimateTable> {
  const hit = cache.get(db);
  if (hit && nowMs - hit.at < ESTIMATES_TTL_MS) return hit.table;
  const table = given ? Promise.resolve(estimatesOf(given)) : readEstimates(db);
  const entry = { at: nowMs, table };
  cache.set(db, entry);
  void table.catch(() => { if (cache.get(db) === entry) cache.delete(db); });
  return table;
}

/** Drops the cached table, so the next loadEstimates reads it again. */
export function forgetEstimates(db: Db): void {
  cache.delete(db);
}

/** Whether loadEstimates at `nowMs` serves the table it holds (`given` rows unused). */
export const estimatesHeld = (db: Db, nowMs: number): boolean => { const hit = cache.get(db); return !!hit && nowMs - hit.at < ESTIMATES_TTL_MS; };

/** The query of the estimates table, for a statement that reads it beside its own (loadEstimates' `given`). */
export const estimatesQuery = (db: Db) => queryDb(db).k.selectFrom("main.resource_estimates").select(kx.cols("resource_estimates"));

async function readEstimates(db: Db): Promise<EstimateTable> {
  return estimatesOf(await queryDb(db).all(estimatesQuery(db)));
}

function estimatesOf(rows: readonly Record<string, any>[]): EstimateTable {
  const out = new Map<string, EstimateRow>();
  for (const r of rows) {
    const row: EstimateRow = {
      resource: r.resource as StageResource, repo: r.repo, kind: r.kind, stage: r.stage, n: Number(r.n), p50: Number(r.p50), p90: Number(r.p90),
      cpuMillicores: r.cpu_millicores === null ? null : Number(r.cpu_millicores), memoryBytes: r.memory_bytes === null ? null : Number(r.memory_bytes),
    };
    out.set(estimateKey(row), row);
  }
  return out;
}

/** Replaces the whole table with `rows`, computed at `at` (ISO): one delete and batched inserts in one write. */
export async function replaceEstimates(db: Db, rows: readonly EstimateRow[], at: string): Promise<void> {
  const q = queryDb(db);
  await db.write(async () => {
    await q.run(q.k.deleteFrom("main.resource_estimates"));
    for (const part of kx.batches(rows)) {
      await q.run(q.k.insertInto("main.resource_estimates").values(part.map((r) => ({
        resource: r.resource, repo: r.repo, kind: r.kind, stage: r.stage, n: r.n, p50: r.p50, p90: r.p90,
        cpu_millicores: r.cpuMillicores, memory_bytes: r.memoryBytes, computed_at: at,
      }))));
    }
  });
}

// ---- merge odds (merge_odds) --------------------------------------------------------------------------------------------------

/** One row of merge_odds: of `n` pull request tasks at `stage` that ended in the window on items resolved since, `merged` merged. */
export type MergeOddsRow = { stage: string; n: number; merged: number };

const oddsCache = new WeakMap<Db, { at: number; rows: Promise<readonly MergeOddsRow[]> }>();

/** The whole merge_odds table, read at most once per ESTIMATES_TTL_MS per Db (a failed read is not kept). 1 statement. */
export function loadMergeOdds(db: Db, nowMs: number = Date.now(), given?: readonly Record<string, unknown>[]): Promise<readonly MergeOddsRow[]> {
  const hit = oddsCache.get(db);
  if (hit && nowMs - hit.at < ESTIMATES_TTL_MS) return hit.rows;
  const oddsOf = (rs: readonly Record<string, unknown>[]): MergeOddsRow[] => rs.map((r) => ({ stage: r.stage as string, n: Number(r.n), merged: Number(r.merged) }));
  const rows = given ? Promise.resolve(oddsOf(given)) : queryDb(db).all(mergeOddsQuery(db)).then(oddsOf);
  const entry = { at: nowMs, rows };
  oddsCache.set(db, entry);
  void rows.catch(() => { if (oddsCache.get(db) === entry) oddsCache.delete(db); });
  return rows;
}

/** Whether loadMergeOdds at `nowMs` serves the rows it holds (`given` rows unused). */
export const mergeOddsHeld = (db: Db, nowMs: number): boolean => { const hit = oddsCache.get(db); return !!hit && nowMs - hit.at < ESTIMATES_TTL_MS; };

/** The query of the merge_odds table, for a statement that reads it beside its own (loadMergeOdds' `given`). */
export const mergeOddsQuery = (db: Db) => queryDb(db).k.selectFrom("main.merge_odds").select(["stage", "n", "merged"]);

/** Drops the cached merge odds, so the next loadMergeOdds reads them again. */
export function forgetMergeOdds(db: Db): void {
  oddsCache.delete(db);
}

/** Replaces the whole merge_odds table with `rows`, computed at `at` (ISO), in one write. */
export async function replaceMergeOdds(db: Db, rows: readonly MergeOddsRow[], at: string): Promise<void> {
  const q = queryDb(db);
  await db.write(async () => {
    await q.run(q.k.deleteFrom("main.merge_odds"));
    if (rows.length) await q.run(q.k.insertInto("main.merge_odds").values(rows.map((r) => ({ stage: r.stage, n: r.n, merged: r.merged, computed_at: at }))));
  });
}

/**
 * A pull request task that ended since the window's start on an item merged or closed by now: its kind, whether it pushes, when it
 * was made, and when the item was approved and started (null: not, or no longer).
 */
export type MergeOddsSample = { kind: string; pushes: boolean; createdAt: string; approvedAt: string | null; startedAt: string | null; merged: boolean };

/** The merge odds' samples (MergeOddsSample) of the tasks ended since `since`: a scan of tasks, for the hourly job. 1 statement. */
export async function loadMergeOddsSamples(db: Db, o: { since: string }): Promise<MergeOddsSample[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.tasks as t").innerJoin("main.item_state as s", (j) => j.onRef("s.repo", "=", "t.repo").onRef("s.number", "=", "t.number"))
    .select(["t.kind", "t.pushes", "t.created_at", "s.approved_at", "s.started_at", "s.state"])
    .where("t.ended_at", ">=", o.since).where("s.kind", "=", "pr").where("s.state", "in", ["merged", "closed"]));
  return rows.map((r) => ({
    kind: r.kind, pushes: Number(r.pushes) === 1, createdAt: r.created_at, approvedAt: r.approved_at ?? null, startedAt: r.started_at ?? null, merged: r.state === "merged",
  }));
}

/** What the estimates are computed from, as read (ids as numbers, times as stored: ISO text or ms). */
export type EstimateSamples = {
  /** `task` jobs started since: the task each ran (params.task). */
  jobs: { id: number; task: number }[];
  tasks: { id: number; repo: string; kind: string; ended: boolean }[];
  /** Ended runs of those tasks claimed since. */
  runs: { task: number; claimedAt: string; endedAt: string }[];
  /** Done model calls of the jobs, leased to done. */
  calls: { job: number; promptId: string; leasedAt: number; endedAt: number }[];
  /** Workspace pods seeded since: the pod's create and the `seeded` phase. */
  seeds: { repo: string; createdAt: string; seededAt: string }[];
  /** The jobs' done builds of `buildSteps` ended since, with the worker's results JSON (TaskResult[]). */
  builds: { job: number; step: string; startedAt: string; endedAt: string; results: string }[];
  /** The jobs' GitHub writes that ended done since: one entry per audit row. */
  writes: { job: number }[];
};

/**
 * The samples of the last days: the `task` jobs started since `since` (jobs_step_started) beside the workspace seedings
 * (pod_phases_started), then in one wave the jobs' tasks, runs, done calls (remote_calls_job), gate builds (build_tasks_ended) and
 * done GitHub writes (audit_at). Lists are bound in chunks of kx.JSON_CHUNK. 2 statements in one wave, then 5 per chunk in another.
 */
export async function loadEstimateSamples(db: Db, o: { since: string; buildSteps: readonly string[] }): Promise<EstimateSamples> {
  const q = queryDb(db);
  const { k } = q;
  const sinceMs = Date.parse(o.since);
  const [jobRows, seedRows] = await db.together(() => Promise.all([
    q.all(k.selectFrom("main.jobs").select(["id", kx.jsonNum(db, "params", "$.task").as("task")]).where("step", "=", "task").where("started_at", ">=", o.since)),
    q.all(k.selectFrom("main.pod_phases as p").innerJoin("main.workspaces as w", "w.id", "p.ref_id").select(["w.repo", "p.pod_created_at", "p.started_at"])
      .where("p.started_at", ">=", o.since).where("p.kind", "=", "workspace").where("p.phase", "=", "seeded")),
  ]));
  const jobs = jobRows.filter((r) => r.task !== null && Number.isFinite(Number(r.task))).map((r) => ({ id: Number(r.id), task: Number(r.task) }));
  const seeds = seedRows.map((r) => ({ repo: r.repo, createdAt: r.pod_created_at, seededAt: r.started_at }));
  const empty = { tasks: [], runs: [], calls: [], builds: [], writes: [] };
  if (!jobs.length) return { jobs, seeds, ...empty };
  const jobIds = kx.chunks([...new Set(jobs.map((j) => j.id))]);
  const taskIds = kx.chunks([...new Set(jobs.map((j) => j.task))]);
  const each = <T>(lists: number[][], read: (ids: number[]) => Promise<T[]>): Promise<T[]> => Promise.all(lists.map(read)).then((xs) => xs.flat());
  const [tasks, runs, calls, builds, writes] = await db.together(() => Promise.all([
    each(taskIds, (ids) => q.all(k.selectFrom("main.tasks").select(["id", "repo", "kind", "ended_at"]).where(kx.inList(db, "id", ids, "bigint")))),
    each(taskIds, (ids) => q.all(k.selectFrom("main.task_runs").select(["task_id", "claimed_at", "ended_at"])
      .where(kx.inList(db, "task_id", ids, "bigint")).where("claimed_at", ">=", o.since).where("ended_at", "is not", null))),
    each(jobIds, (ids) => q.all(k.selectFrom("main.remote_calls").select(["job_id", "prompt_id", "leased_at", "ended_at"])
      .where(kx.inList(db, "job_id", ids, "bigint")).where("state", "=", "done").where("leased_at", "is not", null).where("ended_at", ">=", sinceMs))),
    o.buildSteps.length ? each(jobIds, (ids) => q.all(k.selectFrom("main.build_tasks").select(["job_id", "step", "started_at", "ended_at", "results"])
      .where("ended_at", ">=", o.since).where("state", "=", "done").where("started_at", "is not", null)
      .where(kx.inList(db, "step", [...o.buildSteps])).where(kx.inList(db, "job_id", ids, "bigint")))) : Promise.resolve([]),
    each(jobIds, (ids) => q.all(k.selectFrom("main.audit").select(kx.jsonNum(db, "details", "$.jobId").as("job"))
      .where("at", ">=", o.since).where(kx.like(db, "details", kx.literal("%\"jobId\":%")))
      .where(kx.jsonText(db, "details", "$.state"), "=", "done").where(kx.inList(db, kx.jsonNum(db, "details", "$.jobId"), ids, "bigint")))),
  ]));
  return {
    jobs, seeds,
    tasks: tasks.map((r) => ({ id: Number(r.id), repo: r.repo, kind: r.kind, ended: r.ended_at !== null })),
    runs: runs.map((r) => ({ task: Number(r.task_id), claimedAt: r.claimed_at, endedAt: r.ended_at! })),
    calls: calls.map((r) => ({ job: Number(r.job_id), promptId: r.prompt_id, leasedAt: Number(r.leased_at), endedAt: Number(r.ended_at) })),
    builds: builds.map((r) => ({ job: Number(r.job_id), step: r.step, startedAt: r.started_at!, endedAt: r.ended_at!, results: r.results })),
    writes: writes.map((r) => ({ job: Number(r.job) })),
  };
}
