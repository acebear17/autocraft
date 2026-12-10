// The merge train's car repins (`merge_car_repins`, src/merge/train/repin.ts): one row per try of a car tip's repin, keyed by the
// tip before it, with the build task that rebuilds the lockfile and the repin commit once written.
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";

export type RepinState = "pending" | "done" | "failed";

/**
 * One pin target of a repin: tracked repo `upstream` (`slug`, `owner/name` lower case) moves to `commit` in the manifests of the
 * reader of `ecosystem`; `crates` are the dependencies that use it.
 */
export type RepinTarget = { ecosystem: string; upstream: string; slug: string; commit: string; crates: string[] };

/** What a repin moves (`targets`), and the car members that change a moved pin (`movers`). */
export type RepinPlan = { targets: RepinTarget[]; movers: number[] };

export type CarRepin = {
  id: number; repo: string; from: string; plan: RepinPlan; taskId: number | null; state: RepinState; commit: string | null; reason: string | null;
  createdAt: string; updatedAt: string;
};

const COLUMNS = ["id", "repo", "from_sha", "plan", "task_id", "state", "commit_sha", "reason", "created_at", "updated_at"] as const;

type Row = { id: number | string; repo: string; from_sha: string; plan: string; task_id: number | string | null; state: string; commit_sha: string | null; reason: string | null; created_at: string; updated_at: string };

function repinOf(r: Row): CarRepin {
  const plan = JSON.parse(r.plan) as RepinPlan;
  const state: RepinState = r.state === "done" || r.state === "failed" ? r.state : "pending";
  return {
    id: Number(r.id), repo: r.repo, from: r.from_sha, plan, taskId: r.task_id === null ? null : Number(r.task_id), state, commit: r.commit_sha, reason: r.reason,
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

/** The newest repin try of the car tip `from` in `repo`, or null. 1 statement. */
export async function loadCarRepin(db: Db, repo: string, from: string): Promise<CarRepin | null> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("merge_car_repins").select([...COLUMNS]).where("repo", "=", repo).where("from_sha", "=", from)
    .orderBy("id", "desc").limit(1), { label: "merge.carRepin" });
  return rows[0] ? repinOf(rows[0] as Row) : null;
}

/** The ended (failed or done) repin tries of `repo` updated since `since`, newest update first. 1 statement. */
export async function loadEndedRepins(db: Db, repo: string, since: string): Promise<CarRepin[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("merge_car_repins").select([...COLUMNS]).where("repo", "=", repo).where("state", "in", ["failed", "done"])
    .where("updated_at", ">=", since).orderBy("updated_at", "desc").orderBy("id", "desc"), { label: "merge.endedRepins" });
  return rows.map((r) => repinOf(r as Row));
}

/** Records a new repin try of car tip `from`; returns its id. 1 statement. */
export async function addCarRepin(db: Db, r: { repo: string; from: string; plan: RepinPlan; taskId: number | null; state: RepinState; reason?: string | null; at: string }): Promise<number> {
  const q = queryDb(db);
  const row = (await db.write(() => q.get(q.k.insertInto("merge_car_repins").values({
    repo: r.repo, from_sha: r.from, plan: JSON.stringify(r.plan), task_id: r.taskId, state: r.state, commit_sha: null, reason: r.reason ?? null, created_at: r.at, updated_at: r.at,
  }).returning("id"))))!;
  return Number(row.id);
}

/** Sets a repin try's state, repin commit and reason. 1 statement. */
export async function updateCarRepin(db: Db, id: number, at: string, set: { state: RepinState; commit?: string | null; reason?: string | null; taskId?: number | null }): Promise<void> {
  const q = queryDb(db);
  await db.write(() => q.run(q.k.updateTable("merge_car_repins").set({
    state: set.state, updated_at: at,
    ...(set.commit !== undefined ? { commit_sha: set.commit } : {}), ...(set.reason !== undefined ? { reason: set.reason } : {}), ...(set.taskId !== undefined ? { task_id: set.taskId } : {}),
  }).where("id", "=", id)));
}

/** The car members that moved the pins of each repin task (by task id): the PRs whose code its lockfile rebuild runs. 1 statement. */
export async function loadRepinMoversByTask(db: Db, taskIds: number[]): Promise<Map<number, number[]>> {
  const out = new Map<number, number[]>();
  if (taskIds.length === 0) return out;
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("merge_car_repins").select(["task_id", "plan"]).where(kx.inList(db, "task_id", taskIds, "bigint")).orderBy("id", "desc"), { label: "merge.repinMovers" });
  for (const r of rows) {
    const id = Number(r.task_id);
    if (!out.has(id)) out.set(id, (JSON.parse(r.plan as string) as RepinPlan).movers);
  }
  return out;
}
