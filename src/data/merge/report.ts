// The rows a repo's merge queue report reads (src/merge/report.ts), one statement per table, each bounded by the repo and a
// start time so it stays light on a production database.
// reads: main.items, merges, merge_batches, merge_batch_prs, merge_car_runs, merge_ejections, item_state, tasks, main.main_ci
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import type { CarRun, Ejection, TrainMetrics } from "../../merge/train/types.ts";
import type { KnownFlake } from "./flakes.ts";
import { loadCarRuns, loadEjections } from "./train.ts";

/**
 * The report's input. `merged` is the mirror's merged PRs since `mergedSince`; every other list starts at `since`, earlier,
 * so a PR merged early in the window still finds its approval, its cars and the red episode it may have ended.
 */
export type MergeReportData = {
  /** PRs the mirror shows merged, batch PRs left out. */
  merged: { number: number; mergedAt: string }[];
  /** AutoCraft's merge attempts (`merges`), both outcomes. */
  attempts: { number: number; at: string; outcome: string }[];
  /** The merge approval each PR carries (item_state); it stays on the row once the PR merged. */
  approvals: { number: number; at: string }[];
  /** Ended final pre-merge checks (tasks kind review, scope final). */
  finalChecks: { number: number; endedAt: string }[];
  /** Cars (merge batches) started since `since`, with their members. */
  cars: { id: number; state: string; summary: string | null; createdAt: string; updatedAt: string; prNumber: number | null; mergeSha: string | null; members: number[] }[];
  /** Default-branch heads first seen since `since`. */
  main: { sha: string; state: string; committedAt: string | null; firstSeenAt: string; stateChangedAt: string; headline: string | null }[];
  /** The workflow runs of the train's cars created since `since`. */
  runs: (CarRun & { car: number })[];
  /** PRs the train ejected from a red car since `since`, with how each ejection turned out. */
  ejections: Ejection[];
  /** The repo's known flakes (src/merge/flakes.ts) that still count; the caller adds them (loadFlakes). */
  flakes?: KnownFlake[];
  /** What the repo's recent cars and approvals measure now (src/merge/train/metrics.ts); the caller adds it (loadMetrics). */
  metrics?: TrainMetrics | null;
};

/** Loads the report's rows for `repo`: merged PRs since `mergedSince`, the rest since `since`. 9 statements. */
export async function loadMergeReportData(db: Db, repo: string, since: string, mergedSince: string): Promise<MergeReportData> {
  const q = queryDb(db);
  const [items, attempts, carRows, memberRows, main, runs, ejections] = await db.together(() => Promise.all([
    q.all(q.k.selectFrom("main.items").select(["number", "merged_at"]).where("repo", "=", repo).where("kind", "=", "pr").where("state", "=", "MERGED").where("merged_at", ">=", mergedSince), { label: "merge.report.merged" }),
    q.all(q.k.selectFrom("merges").select(["number", "at", "outcome"]).where("repo", "=", repo).where("at", ">=", since), { label: "merge.report.attempts" }),
    q.all(q.k.selectFrom("merge_batches").select(["id", "state", "summary", "created_at", "updated_at", "pr_number", "merge_sha"]).where("repo", "=", repo).where("created_at", ">=", since), { label: "merge.report.cars" }),
    q.all(q.k.selectFrom("merge_batch_prs as p").innerJoin("merge_batches as b", "b.id", "p.batch_id").select(["p.batch_id", "p.number"])
      .where("b.repo", "=", repo).where("b.created_at", ">=", since), { label: "merge.report.members" }),
    q.all(q.k.selectFrom("main.main_ci").select(["head_sha", "state", "committed_at", "first_seen_at", "state_changed_at", "headline"]).where("repo", "=", repo).where("first_seen_at", ">=", since), { label: "merge.report.main" }),
    loadCarRuns(db, repo, since),
    loadEjections(db, repo, { since }),
  ]));
  const members = new Map<number, number[]>();
  for (const m of memberRows) members.set(Number(m.batch_id), [...(members.get(Number(m.batch_id)) ?? []), Number(m.number)]);
  const cars = carRows.map((b) => ({
    id: Number(b.id), state: b.state, summary: b.summary, createdAt: b.created_at, updatedAt: b.updated_at,
    prNumber: b.pr_number === null ? null : Number(b.pr_number), mergeSha: b.merge_sha, members: members.get(Number(b.id)) ?? [],
  }));
  const batchPrs = new Set(cars.flatMap((c) => (c.prNumber === null ? [] : [c.prNumber])));
  const merged = items.filter((i) => i.merged_at !== null && !batchPrs.has(Number(i.number))).map((i) => ({ number: Number(i.number), mergedAt: i.merged_at! }));
  // The approvals and final checks of the PRs AutoCraft merged or the mirror shows merged: the only ones the latency reads.
  const numbers = [...new Set([...merged.map((m) => m.number), ...attempts.filter((a) => a.outcome === "merged").map((a) => Number(a.number))])];
  const [approvals, finals] = numbers.length ? await db.together(() => Promise.all([
    q.all(q.k.selectFrom("item_state").select(["number", "approved_at"]).where("repo", "=", repo).where(kx.inList(db, "number", numbers, "bigint")).where("approved_at", "is not", null), { label: "merge.report.approvals" }),
    q.all(q.k.selectFrom("tasks").select(["number", "ended_at"]).where("repo", "=", repo).where(kx.inList(db, "number", numbers, "bigint"))
      .where("kind", "=", "review").where("scope", "=", "final").where("ended_at", ">=", since), { label: "merge.report.finals" }),
  ])) : [[], []];
  return {
    merged,
    attempts: attempts.map((a) => ({ number: Number(a.number), at: a.at, outcome: a.outcome })),
    approvals: approvals.map((a) => ({ number: Number(a.number), at: a.approved_at! })),
    finalChecks: finals.map((t) => ({ number: Number(t.number), endedAt: t.ended_at! })),
    cars,
    main: main.map((m) => ({ sha: m.head_sha, state: m.state, committedAt: m.committed_at, firstSeenAt: m.first_seen_at, stateChangedAt: m.state_changed_at, headline: m.headline })),
    runs,
    ejections,
  };
}
