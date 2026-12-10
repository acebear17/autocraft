// Where a PR's merge of the default branch lands (design 2.7 checks 13 and 19, 4.2): `landing_refusals`, the heads at which the
// PR's branch refused that merge from AutoCraft, and `resolutions`, the conflict resolutions AutoCraft made on its own side for a
// merge batch. The item facts read both in sets (PrFacts.landing); the merge queue entry carries the resolution to src/merge.
// `car_fixes` holds the CI fixes of merge train cars: the car builder reads them, the PR's landing does not.
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";

type Key = { repo: string; number: number };
type HeadKey = Key & { head: string };
const refOf = (repo: string, number: number): string => `${repo}#${number}`;

/** Why a PR's branch cannot take the default branch's merge from AutoCraft (landing_refusals.why). */
export type RefusalWhy = "fork-workflows" | "push-denied";
export type LandingRefusal = { why: RefusalWhy; detail: string; at: string };

/**
 * A conflict resolution for a merge batch. `commit`: the resolved merge commit of the default branch at `base` into the head, on
 * AutoCraft's branch `branch` of `remote` (owner/name); null when the default branch merged cleanly, so the batch merges the head
 * as it is.
 */
export type Resolution = { commit: string | null; base: string; remote?: string; branch?: string; at: string };

/** Records that the PR's branch refused the default branch's merge at `head`; a later refusal at the same head replaces it. 1 statement. */
export async function recordRefusal(db: Db, item: HeadKey, r: { why: RefusalWhy; detail: string; taskId: number | null; at: string }): Promise<void> {
  const q = queryDb(db);
  const row = { repo: item.repo, number: item.number, head: item.head, why: r.why, detail: r.detail, task_id: r.taskId, at: r.at };
  await db.write(() => q.run(q.k.insertInto("main.landing_refusals").values(row)
    .onConflict((oc) => oc.columns(["repo", "number", "head"]).doUpdateSet(kx.excluded(["why", "detail", "task_id", "at"])))));
}

/** Records a conflict resolution AutoCraft made for a merge batch; a try of the same task again replaces it. 1 statement. */
export async function addResolution(db: Db, item: HeadKey, r: Omit<Resolution, "at"> & { taskId: number | null; at: string }): Promise<void> {
  const q = queryDb(db);
  await db.write(() => q.run(q.k.insertInto("main.resolutions").values({
    repo: item.repo, number: item.number, head: item.head, base: r.base, commit_sha: r.commit, remote: r.remote ?? null, branch: r.branch ?? null, task_id: r.taskId, at: r.at,
  }).onConflict((oc) => oc.column("task_id").doUpdateSet(kx.excluded(["base", "commit_sha", "remote", "branch", "at"])))));
}

/** The refusal and the newest resolution at each item's head, by `<repo>#<n>`; items with neither are absent. 2 statements. */
export async function loadLanding(db: Db, items: readonly HeadKey[]): Promise<Map<string, { refusal: LandingRefusal | null; resolution: Resolution | null }>> {
  const out = new Map<string, { refusal: LandingRefusal | null; resolution: Resolution | null }>();
  if (!items.length) return out;
  const q = queryDb(db);
  const t = landingQueries(db, items.map((k) => [k.repo, k.number] as const));
  const [refusals, resolutions] = await Promise.all([q.all(t.refusals, { label: "landing.refusals" }), q.all(t.resolutions, { label: "landing.resolutions" })]);
  return landingFrom(refusals, resolutions, items);
}

/** loadLanding's statements for the items `refs`, at any head. */
export function landingQueries(db: Db, refs: readonly (readonly [string, number])[]) {
  const q = queryDb(db);
  return {
    refusals: q.k.selectFrom("landing_refusals as l").select(kx.cols("landing_refusals", "l")).where(kx.refIn(db, "l", refs)),
    resolutions: q.k.selectFrom("resolutions as r").select(kx.cols("resolutions", "r")).where(kx.refIn(db, "r", refs)).orderBy("r.id"),
  };
}

/** loadLanding from the rows of landingQueries: what is at each item's head. */
export function landingFrom(
  refusals: readonly { repo: string; number: number; head: string; why: string; detail: string; at: string }[],
  resolutions: readonly { repo: string; number: number; head: string; commit_sha: string | null; base: string; remote: string | null; branch: string | null; at: string }[],
  items: readonly HeadKey[],
): Map<string, { refusal: LandingRefusal | null; resolution: Resolution | null }> {
  const out = new Map<string, { refusal: LandingRefusal | null; resolution: Resolution | null }>();
  const heads = new Map(items.map((k) => [refOf(k.repo, k.number), k.head]));
  const entry = (key: string) => out.get(key) ?? out.set(key, { refusal: null, resolution: null }).get(key)!;
  for (const r of refusals) {
    const key = refOf(r.repo, Number(r.number));
    if (heads.get(key) === r.head) entry(key).refusal = { why: r.why as RefusalWhy, detail: r.detail, at: r.at };
  }
  // Rows come oldest first: the newest at the head stays.
  for (const r of resolutions) {
    const key = refOf(r.repo, Number(r.number));
    if (heads.get(key) !== r.head) continue;
    entry(key).resolution = { commit: r.commit_sha, base: r.base, ...(r.remote ? { remote: r.remote } : {}), ...(r.branch ? { branch: r.branch } : {}), at: r.at };
  }
  return out;
}

/** The newest resolution at `head`, or null. */
export async function resolutionAt(db: Db, item: Key, head: string): Promise<Resolution | null> {
  return (await loadLanding(db, [{ ...item, head }])).get(refOf(item.repo, item.number))?.resolution ?? null;
}

/** The branches AutoCraft pushed an item's conflict resolutions and car fixes to, each with its repository (owner/name), once each. 2 statements. */
export async function resolutionBranches(db: Db, item: Key): Promise<{ remote: string; branch: string }[]> {
  const q = queryDb(db);
  const [resolved, fixed] = await Promise.all((["resolutions", "car_fixes"] as const).map((table) => q.all(q.k.selectFrom(table).select(["remote", "branch"]).distinct()
    .where("repo", "=", item.repo).where("number", "=", item.number).where("remote", "is not", null).where("branch", "is not", null), { label: "landing.branches" })));
  const out = new Map<string, { remote: string; branch: string }>();
  for (const r of [...resolved!, ...fixed!]) out.set(`${r.remote} ${r.branch}`, { remote: r.remote!, branch: r.branch! });
  return [...out.values()];
}

/**
 * A merge train car's CI fix: `commit`, made on the car's `tip`, makes the car pass the failing `jobs` (checkFamily) its PRs pass alone.
 * It is kept for the PR the car ended with, at its head, onto `base`, the commit before that PR's merge in the car; it is on
 * AutoCraft's branch `branch` of `remote` (owner/name). `retiredAt`: a car rebuilt with it failed one of those jobs again, so the car
 * builder no longer merges it.
 */
export type CarFix = {
  id: number; number: number; head: string; base: string; tip: string; commit: string; jobs: string[]; remote: string | null; branch: string | null;
  car: number; at: string; retiredAt: string | null;
};

/** Records a car's CI fix; a try of the same task again replaces it. 1 statement. */
export async function addCarFix(db: Db, repo: string, f: Omit<CarFix, "id" | "retiredAt"> & { taskId: number | null }): Promise<void> {
  const q = queryDb(db);
  await db.write(() => q.run(q.k.insertInto("main.car_fixes").values({
    repo, number: f.number, head: f.head, base: f.base, tip: f.tip, commit_sha: f.commit, jobs: JSON.stringify(f.jobs), remote: f.remote, branch: f.branch,
    car: f.car, task_id: f.taskId, at: f.at,
  }).onConflict((oc) => oc.column("task_id").doUpdateSet(kx.excluded(["head", "base", "tip", "commit_sha", "jobs", "remote", "branch", "car", "at"])))));
}

const carFixOf = (r: { id: number | string; number: number | string; head: string; base: string; tip: string; commit_sha: string; jobs: string; remote: string | null; branch: string | null; car: number | string; at: string; retired_at: string | null }): CarFix => ({
  id: Number(r.id), number: Number(r.number), head: r.head, base: r.base, tip: r.tip, commit: r.commit_sha, jobs: JSON.parse(r.jobs || "[]") as string[],
  remote: r.remote, branch: r.branch, car: Number(r.car), at: r.at, retiredAt: r.retired_at,
});

/** The repo's car fixes the car builder may merge (none retired), newest first. 1 statement. */
export async function carFixesOf(db: Db, repo: string): Promise<CarFix[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("car_fixes").selectAll().where("repo", "=", repo).where("retired_at", "is", null).orderBy("id", "desc"), { label: "landing.car-fixes" });
  return rows.map(carFixOf);
}

/** The car fixes of the PR at `head` that are not retired, newest first. 1 statement. */
export async function carFixesAt(db: Db, item: Key, head: string): Promise<CarFix[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("car_fixes").selectAll().where("repo", "=", item.repo).where("number", "=", item.number).where("head", "=", head)
    .where("retired_at", "is", null).orderBy("id", "desc"), { label: "landing.car-fixes-at" });
  return rows.map(carFixOf);
}

/** The car fixes with these ids, retired or not. 1 statement. */
export async function carFixesByIds(db: Db, ids: readonly number[]): Promise<CarFix[]> {
  if (!ids.length) return [];
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("car_fixes").selectAll().where(kx.inList(db, "id", [...ids], "bigint")).orderBy("id", "desc"), { label: "landing.car-fixes-ids" });
  return rows.map(carFixOf);
}

/** Retires car fixes (CarFix.retiredAt). 1 statement. */
export async function retireCarFixes(db: Db, ids: readonly number[], at: string): Promise<void> {
  if (!ids.length) return;
  const q = queryDb(db);
  await db.write(() => q.run(q.k.updateTable("main.car_fixes").set({ retired_at: at }).where(kx.inList(db, "id", [...ids], "bigint")).where("retired_at", "is", null)));
}

/** Drops the PR's car fixes once it merged or closed. 1 statement. */
export async function pruneCarFixes(db: Db, item: Key): Promise<void> {
  const q = queryDb(db);
  await db.write(() => q.run(q.k.deleteFrom("main.car_fixes").where("repo", "=", item.repo).where("number", "=", item.number)));
}

/**
 * The resolutions at `head`, newest first; with `base`, only those made onto that commit (a merge train car's base). Resolutions with
 * no commit (the base merged cleanly) are left out: they hold nothing to merge. 1 statement.
 */
export async function resolutionsAt(db: Db, item: Key, head: string, base?: string): Promise<(Resolution & { commit: string })[]> {
  const q = queryDb(db);
  let sel = q.k.selectFrom("resolutions").selectAll()
    .where("repo", "=", item.repo).where("number", "=", item.number).where("head", "=", head).where("commit_sha", "is not", null);
  if (base !== undefined) sel = sel.where("base", "=", base);
  const rows = await q.all(sel.orderBy("id", "desc"), { label: "landing.resolutions-at" });
  return rows.map((r) => ({ commit: r.commit_sha!, base: r.base, ...(r.remote ? { remote: r.remote } : {}), ...(r.branch ? { branch: r.branch } : {}), at: r.at }));
}
