// How long a repo's CI takes, for the Delayed bound of a `ci` wait (WAIT_TABLE: twice the median) and the settle bound of a
// PR's CI wait (ciSettleBoundMs: three times the p95). Read from the mirror's default-branch CI history, the same heads the merge
// line's CI report bound reads (loadMainCiTimes).
// reads: main.main_ci
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";

/** Newest settled default-branch heads a median is taken over. */
const HEADS = 20;
const SETTLED = ["red", "green", "optional"];

/** Median of the times, or null for none. */
export function medianMs(times: number[]): number | null {
  if (!times.length) return null;
  const s = [...times].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/** The times (ms) a repo's newest settled default-branch heads took from first seen to settled. Heads first seen already settled tell nothing, nor do heads a re-read settled. */
export async function ciTimesMsOf(db: Db, repo: string, label = "item.ciTimesMs"): Promise<number[]> {
  const q = queryDb(db);
  return ciTimesFrom(await q.all(ciTimesQuery(db, repo), { label }));
}

/** ciTimesMsOf's statement. */
export const ciTimesQuery = (db: Db, repo: string) => queryDb(db).k.selectFrom("main.main_ci as m").where("m.repo", "=", repo).where("m.state", "in", SETTLED)
  .whereRef("m.state_changed_at", ">", "m.first_seen_at")
  // A head settled by a later re-read (saveMainHeads `reread`) has a state_changed_at after its updated_at: that time is when the poll
  // asked again, up to twice the real CI time, so the head is left out.
  .whereRef("m.state_changed_at", "<=", "m.updated_at")
  .select(["m.first_seen_at", "m.state_changed_at"]).orderBy("m.first_seen_at", "desc").limit(HEADS);

/** The times of ciTimesQuery's rows. */
export const ciTimesFrom = (rows: readonly unknown[]): number[] => (rows as { first_seen_at: string; state_changed_at: string }[])
  .map((r) => Date.parse(r.state_changed_at) - Date.parse(r.first_seen_at)).filter((ms) => Number.isFinite(ms) && ms > 0);

/** The median time (ms) a repo's newest settled default-branch heads took from first seen to settled; null without history. */
export async function ciMedianMsOf(db: Db, repo: string): Promise<number | null> {
  return medianMs(await ciTimesMsOf(db, repo, "item.ciMedianMs"));
}

/** The nearest-rank 95th percentile of `times`; null without any. */
export function p95Ms(times: number[]): number | null {
  const s = [...times].sort((a, b) => a - b);
  return s.length ? s[Math.ceil(0.95 * s.length) - 1]! : null;
}
