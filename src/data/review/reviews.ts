// Loaders of the stored Opus reviews (M13 review), kept for history and read by the merge and duplicate checks.
import type { Db } from "../../db/index.ts";
import type { KeySource } from "../keys.ts";
import { latestRows } from "./rows.ts";
import type { RefKey, ReviewRow } from "./types.ts";

/** Window `row_number() OVER (PARTITION BY repo, number ORDER BY at DESC, rowid DESC) = 1` over the rows with a verdict. 1 statement. */
export async function loadLatestReviews(db: Db, keys: KeySource): Promise<Map<RefKey, ReviewRow>> {
  return await latestRows(db, keys);
}
