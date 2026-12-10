// The job workers (`job_workers`, src/jobworker/main.ts): each registers and beats into its own row, and removes it at its stop.
// The runner's start pass reads the fresh workers' room under job_host `workers` (loadDispatchRoom), the health check reads the
// rows with the dispatched jobs (loadJobWorkerFacts), and the status command (`jobworker status`, src/jobworker/index.ts) lists
// them. The worker's metrics count the dispatched jobs no worker has claimed yet (countQueuedRuns).
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import * as kx from "../../db/kx.ts";
import { atomically, retryRows } from "../../db/rows.ts";

/** The channel a job worker listens on for jobs to claim; its poll every few seconds covers what it misses. */
export const JOBS_READY_CHANNEL = "jobs_ready";

/** A worker whose last beat is older than this is gone (its pod was killed): the next beat of any worker removes its row. */
export const JOB_WORKER_GONE_MS = 10 * 60_000;

/** A worker that beat within this long counts as running: the runner dispatches only into the room of such workers. */
export const JOB_WORKER_FRESH_MS = 10_000;

/**
 * A reference folder whose shingle file rebuild keeps failing in a worker's process (src/reference-lint.ts referenceRebuildFailures):
 * its repo, the first failure for the folder's current stamp, the failures in a row and the last error.
 */
export type ReferenceRebuildFailure = { repo: string; since: string; failures: number; error: string };

/**
 * A job worker's row. `over_since`: since when its event-loop delay or memory has been at or over its limit; null while under both.
 * `reference_failing`: the reference folders whose shingle rebuild has been failing in its process (stored as JSON); null or absent
 * when none.
 */
export type JobWorkerRow = {
  id: string; version: string | null; saved_version: number | null; started_at: string | null; beat_at: string | null;
  active: number | null; room: number | null; rss_mb: number | null; lag_ms: number | null; draining: boolean; over_since: string | null;
  reference_failing?: ReferenceRebuildFailure[] | null;
};

const COLS = ["version", "saved_version", "started_at", "beat_at", "active", "room", "rss_mb", "lag_ms", "draining", "over_since", "reference_failing"] as const;

/**
 * Writes worker `row.id`'s row (one upsert, its own row's lock), then removes the rows of workers whose beat is older than
 * JOB_WORKER_GONE_MS (one statement, those rows' locks): neither waits for anything but the rows it writes.
 */
export async function beatJobWorker(db: Db, row: JobWorkerRow): Promise<void> {
  const q = queryDb(db);
  const values = { ...row, draining: row.draining ? 1 : 0, reference_failing: row.reference_failing?.length ? JSON.stringify(row.reference_failing) : null };
  await retryRows(db, () => atomically(db, 1, () => q.run(q.k.insertInto("job_workers").values(values).onConflict((oc) => oc.column("id").doUpdateSet(kx.excluded([...COLS]))))));
  const gone = new Date(Date.parse(row.beat_at ?? new Date().toISOString()) - JOB_WORKER_GONE_MS).toISOString();
  await retryRows(db, () => atomically(db, 1, () => q.run(q.k.deleteFrom("job_workers").where("beat_at", "<", gone).where("id", "<>", row.id))));
}

/** Removes worker `id`'s row (its stop). */
export async function removeJobWorker(db: Db, id: string): Promise<void> {
  const q = queryDb(db);
  await retryRows(db, () => atomically(db, 1, () => q.run(q.k.deleteFrom("job_workers").where("id", "=", id))));
}

const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

/** The stored `reference_failing` list; null when there is none or it is not a valid list. */
function failingOf(v: string | null): ReferenceRebuildFailure[] | null {
  if (!v) return null;
  let list: unknown;
  try { list = JSON.parse(v); } catch { return null; }
  if (!Array.isArray(list)) return null;
  const ok = list.filter((x): x is ReferenceRebuildFailure => !!x && typeof x === "object" && typeof x.repo === "string" && typeof x.since === "string" && typeof x.failures === "number" && typeof x.error === "string");
  return ok.length ? ok : null;
}

/** Every job worker's row, by id. */
export async function loadJobWorkers(db: Db): Promise<JobWorkerRow[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("job_workers").select(["id", ...COLS]).orderBy("id"));
  return rows.map((r) => ({
    id: r.id, version: r.version, saved_version: num(r.saved_version), started_at: r.started_at, beat_at: r.beat_at,
    active: num(r.active), room: num(r.room), rss_mb: num(r.rss_mb), lag_ms: num(r.lag_ms), draining: Number(r.draining) === 1, over_since: r.over_since,
    reference_failing: failingOf(r.reference_failing),
  }));
}

/** Whether worker `r` beat within JOB_WORKER_FRESH_MS of `nowMs`. */
export const freshWorker = (r: Pick<JobWorkerRow, "beat_at">, nowMs: number): boolean => r.beat_at !== null && nowMs - Date.parse(r.beat_at) <= JOB_WORKER_FRESH_MS;

/**
 * The newest saved-state version a fresh worker of `workers` reads (claimJob in its build); null when no such worker reports one.
 * A worker that drains or is over its limit (`over_since`) claims nothing, so it does not count.
 */
export const readableVersion = (workers: readonly Pick<JobWorkerRow, "beat_at" | "saved_version" | "draining" | "over_since">[], nowMs: number): number | null =>
  workers.filter((w) => freshWorker(w, nowMs) && !w.draining && w.over_since === null && w.saved_version !== null).reduce<number | null>((m, w) => (m === null || w.saved_version! > m ? w.saved_version! : m), null);

/**
 * The jobs the job workers may run at once: the room of the fresh workers (a beat within JOB_WORKER_FRESH_MS of `nowMs`). A worker
 * that drains, or is over its event-loop delay or memory limit (`over_since`), claims nothing, so it counts only the jobs it runs
 * (`active`), which the caller takes off again with the other running jobs, and none of its free room. One statement; joins the
 * caller's wave.
 */
export async function loadDispatchRoom(db: Db, nowMs: number): Promise<number> {
  const q = queryDb(db);
  const since = new Date(nowMs - JOB_WORKER_FRESH_MS).toISOString();
  const r = await q.get(q.k.selectFrom("job_workers")
    .select((eb) => eb.fn.coalesce(eb.fn.sum<number>(eb.case().when(eb.and([eb("draining", "=", 0), eb("over_since", "is", null)])).then(eb.ref("room")).else(eb.ref("active")).end()), eb.lit(0)).as("n"))
    .where("beat_at", ">=", since), { label: "jobs.loadDispatchRoom" });
  return Number(r?.n ?? 0);
}

/** The queued jobs a worker may claim: dispatched (src/data/jobs/queue.ts dispatchJobs) and not claimed yet. */
const dispatchedQueued = (db: Db) => queryDb(db).k.selectFrom("jobs").where("state", "=", "queued").where("dispatched_at", "is not", null);

/** The dispatched jobs no worker has claimed yet: the runs waiting for a worker (the workers' metric of how many more they need). */
export async function countQueuedRuns(db: Db): Promise<number> {
  return Number((await queryDb(db).get(dispatchedQueued(db).select((eb) => eb.fn.countAll<number>().as("n"))))?.n ?? 0);
}

/**
 * What the health check reads of the job workers (src/health-checks.ts `job-workers`): the workers' rows, the queued jobs and the
 * dispatched ones no worker has claimed yet, and the oldest of those whose saved-state version is above the newest one a fresh worker
 * reads, with when it became claimable (null when there is none, or no worker is fresh). A wave, then that one read.
 */
export type JobWorkerFacts = { workers: JobWorkerRow[]; queued: number; dispatched: number; unreadable: { id: number; saved_version: number; dispatched_at: string } | null };

export async function loadJobWorkerFacts(db: Db, nowMs: number): Promise<JobWorkerFacts> {
  const q = queryDb(db);
  const [workers, counts] = await db.together(() => Promise.all([
    loadJobWorkers(db),
    q.get(q.k.selectFrom("jobs").select((eb) => [eb.fn.countAll<number>().as("queued"), eb.fn.count<number>("dispatched_at").as("dispatched")]).where("state", "=", "queued"), { label: "jobs.jobWorkerCounts" }),
  ]));
  const readable = readableVersion(workers, nowMs);
  // With no fresh worker every dispatched job waits, which the check tells apart.
  const old = readable !== null && Number(counts?.dispatched ?? 0) > 0 ? await q.get(dispatchedQueued(db).select(["id", "saved_version", "dispatched_at"])
    .where("saved_version", ">", readable).orderBy("dispatched_at").orderBy("id").limit(1), { label: "jobs.unreadableJob" }) : undefined;
  return {
    workers, queued: Number(counts?.queued ?? 0), dispatched: Number(counts?.dispatched ?? 0),
    unreadable: old ? { id: Number(old.id), saved_version: Number(old.saved_version), dispatched_at: old.dispatched_at! } : null,
  };
}
