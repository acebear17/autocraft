// Batch membership and the integration PRs we opened (package merge-a).
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { resolveKeys, type KeySource } from "../keys.ts";
import { refOf } from "./read.ts";
import { ACTIVE_BATCH } from "./types.ts";
import type { BatchMembership, RefKey } from "./types.ts";

/** The active batch of each PR in `keys`. 1 statement. */
export async function loadBatchMembership(db: Db, keys: KeySource): Promise<Map<RefKey, BatchMembership>> {
  return batchMembershipFrom(await queryDb(db).all(batchMembershipQuery(db, keys)));
}

/** loadBatchMembership's statement. */
export const batchMembershipQuery = (db: Db, keys: KeySource) => queryDb(db).k.selectFrom("merge_batch_prs as bp").innerJoin("merge_batches as b", "b.id", "bp.batch_id")
  .innerJoin(resolveKeys(db, keys, "kk"), (j) => j.onRef("kk.repo", "=", "b.repo").onRef("kk.number", "=", "bp.number"))
  .select(["b.repo", "bp.number", "b.id", "b.state", "b.branch", "b.pr_number"]).where("b.state", "in", ACTIVE_BATCH).orderBy("b.id");

/** The rows of batchMembershipQuery by ref: each PR's first. */
export function batchMembershipFrom(raw: readonly unknown[]): Map<RefKey, BatchMembership> {
  const out = new Map<RefKey, BatchMembership>();
  for (const r of raw as { repo: string; number: number; id: number; state: string; branch: string; pr_number: number | null }[]) {
    const ref = refOf(r.repo, Number(r.number));
    if (!out.has(ref)) out.set(ref, { batchId: r.id, state: r.state, branch: r.branch, prNumber: r.pr_number });
  }
  return out;
}

/** Integration PRs we opened, optionally of some repos. 1 statement. */
export async function loadOwnIntegration(db: Db, repos?: string[]): Promise<Set<RefKey>> {
  if (repos && repos.length === 0) return new Set();
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("merge_batches as b").select(["b.repo", "b.pr_number"]).where("b.pr_number", "is not", null).distinct()
    .$if(!!repos, (s) => s.where(kx.inList(db, "b.repo", repos!)))) as { repo: string; pr_number: number }[];
  return new Set(rows.map((r) => refOf(r.repo, r.pr_number)));
}
