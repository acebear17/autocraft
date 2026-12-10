// The rows the merge train's metrics are read from (src/merge/train/metrics.ts): a repo's newest car runs with their car's rerun
// count, its queue entries (the core's `request-merge` effects) and the PRs of its recently ended cars with their ejections.
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import type { CarRun } from "../../merge/train/types.ts";

/** A car run with what its car says about it: whether the car's failed jobs were rerun (its run times then span both tries). */
export type CarRunStat = CarRun & { car: number; carReruns: number };

/** The repo's newest `limit` car runs, newest first. 1 statement. */
export async function loadRecentCarRuns(db: Db, repo: string, limit: number): Promise<CarRunStat[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("merge_car_runs as r").innerJoin("merge_batches as b", "b.id", "r.batch_id")
    .select(["r.batch_id", "r.run_id", "r.workflow", "r.created_at", "r.started_at", "r.completed_at", "r.conclusion", "r.cancelled", "b.ci_reruns"])
    .where("r.repo", "=", repo).orderBy("r.created_at", "desc").orderBy("r.run_id", "desc").limit(limit), { label: "merge.recentCarRuns" });
  return rows.map((r) => ({
    car: Number(r.batch_id), runId: Number(r.run_id), workflow: r.workflow, createdAt: r.created_at, startedAt: r.started_at, completedAt: r.completed_at,
    conclusion: r.conclusion, cancelled: !!Number(r.cancelled), carReruns: Number(r.ci_reruns),
  }));
}

/**
 * When PRs of the repo entered its merge queue at or after `since`, newest first, at most `limit`: a caller that learns its window
 * only after the read counts in it (countQueueEntries for a window that reaches past what came back). 1 statement.
 */
export async function loadQueueEntryTimes(db: Db, repo: string, since: string, limit: number): Promise<string[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("effects").select("created_at")
    .where("repo", "=", repo).where("kind", "=", "request-merge").where("created_at", ">=", since).orderBy("created_at", "desc").limit(limit), { label: "merge.queueEntryTimes" });
  return rows.map((r) => String(r.created_at));
}

/** How many times PRs of the repo entered its merge queue at or after `since` (one `request-merge` effect per entry). 1 statement. */
export async function countQueueEntries(db: Db, repo: string, since: string): Promise<number> {
  const q = queryDb(db);
  const row = await q.get(q.k.selectFrom("effects").select((eb) => eb.fn.countAll<number>().as("n"))
    .where("repo", "=", repo).where("kind", "=", "request-merge").where("created_at", ">=", since), { label: "merge.queueEntries" });
  return Number(row?.n ?? 0);
}

/**
 * The PRs batched into the repo's newest `limit` ended train cars created at or after `since` (distinct by number and head), and how
 * many of those were ejected as a culprit, not counting ejections that proved wrong. 2 statements.
 */
export async function loadBatchedEjected(db: Db, repo: string, since: string, limit: number): Promise<{ cars: number; batched: number; ejected: number }> {
  const q = queryDb(db);
  const cars = await q.all(q.k.selectFrom("merge_batches as b").select(["b.id"]).where("b.repo", "=", repo).where("b.burst_id", "is not", null)
    .where("b.state", "in", ["merged", "failed", "split", "superseded"]).where("b.created_at", ">=", since).orderBy("b.id", "desc").limit(limit), { label: "merge.endedCars" });
  const ids = cars.map((c) => Number(c.id));
  if (!ids.length) return { cars: 0, batched: 0, ejected: 0 };
  const [members, ejections] = await db.together(() => Promise.all([
    q.all(q.k.selectFrom("merge_batch_prs").select(["number", "head_oid"]).where(kx.inList(db, "batch_id", ids, "bigint")), { label: "merge.endedCarPrs" }),
    q.all(q.k.selectFrom("merge_ejections").select(["number", "head"]).where("repo", "=", repo).where(kx.inList(db, "batch_id", ids, "bigint"))
      .where((eb) => eb.or([eb("outcome", "is", null), eb("outcome", "<>", "wrong")])), { label: "merge.endedCarEjections" }),
  ]));
  const batched = new Set(members.map((m) => `${m.number}@${m.head_oid}`));
  const ejected = new Set(ejections.map((e) => `${e.number}@${e.head}`).filter((k) => batched.has(k)));
  return { cars: ids.length, batched: batched.size, ejected: ejected.size };
}
