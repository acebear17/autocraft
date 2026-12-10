// What the core's CI read (src/item/ci-poll.ts) picks from: open pull requests with a goal that are not parked, with the
// mirror's head and CI state, the stored checks row, whether AutoCraft's own merge check is in progress at the head, and how far
// AutoCraft works on the item (started, approved, queued or in a car), which the read puts first.
// reads: main.item_state, main.items, main.pr_checks, main.merge_checks
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";

export type CiReadRow = {
  repo: string; number: number;
  waitKind: string | null; waitRef: string | null;
  /** The mirror's head and its CI rollup (GitHub's statusCheckRollup state, null when GitHub reports none). */
  head: string | null; ciState: string | null;
  /** The stored checks row; all null when the PR has none. `anyChecks`: the row lists at least one check. */
  checksHead: string | null; overall: string | null; mergeable: string | null; fetchedAt: string | null; anyChecks: boolean;
  /** AutoCraft's own "AutoCraft merge" check (src/merge/check.ts) is in progress at the mirror's head: GitHub's rollup counts it. */
  ownPending?: boolean;
  /** The item is in the merge queue (merge_queued_at) or waits in a merge car (a wait on `batch:<id>`). */
  queued?: true;
  /** The item's merge is approved (approved_by). */
  approved?: true;
  /** The item was started (started_by). */
  started?: true;
};

/** The open states with a goal (idle has none), written as literals so both engines read through the partial index item_state_ci. */
const CI_STATES = ["working", "waiting", "asking"] as const;

export async function ciReadRows(db: Db): Promise<CiReadRow[]> {
  const q = queryDb(db);
  const rows = await q.all(
    q.k.selectFrom("main.item_state as s")
      .innerJoin("main.items as i", (j) => j.onRef("i.repo", "=", "s.repo").onRef("i.number", "=", "s.number"))
      .leftJoin("main.pr_checks as c", (j) => j.onRef("c.repo", "=", "s.repo").onRef("c.number", "=", "s.number"))
      .leftJoin("main.merge_checks as m", (j) => j.onRef("m.repo", "=", "s.repo").onRef("m.number", "=", "s.number"))
      .select(["s.repo", "s.number", "s.wait_kind", "s.wait_ref", "i.head_oid", "i.ci_state", "c.head_oid as checks_head", "c.overall", "c.mergeable", "c.fetched_at", "m.head as own_head", "m.status as own_status", "s.started_by", "s.approved_by", "s.merge_queued_at"])
      // Whether the stored row lists a check, without reading the list: NULL for a PR with no row. 1/0 on SQLite, a boolean on Postgres.
      .select((eb) => eb("c.checks", "<>", kx.literal("[]")).as("any_checks"))
      .where("s.kind", "=", kx.literal("pr")).where(kx.literalIn("s.state", CI_STATES)).where("s.goal", "is not", null)
      .where("i.kind", "=", "pr").where("i.state", "=", "OPEN")
      .orderBy("s.repo").orderBy("s.number"),
    { label: "item.ciReadRows" },
  );
  return rows.map((r) => ({
    repo: r.repo, number: Number(r.number), waitKind: r.wait_kind ?? null, waitRef: r.wait_ref ?? null,
    head: r.head_oid ?? null, ciState: r.ci_state ?? null,
    checksHead: r.checks_head ?? null, overall: r.overall ?? null, mergeable: r.mergeable ?? null, fetchedAt: r.fetched_at ?? null,
    anyChecks: !!r.any_checks,
    ...(r.own_status === "in_progress" && r.own_head !== null && r.own_head === r.head_oid ? { ownPending: true } : {}),
    ...(r.merge_queued_at != null || (r.wait_ref ?? "").startsWith("batch:") ? { queued: true } : {}),
    ...(r.approved_by != null ? { approved: true } : {}),
    ...(r.started_by != null ? { started: true } : {}),
  }));
}
