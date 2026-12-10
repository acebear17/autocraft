// The one-statement park on Postgres (src/data/jobs/park.ts): raw SQL stays in the database layer.
import type { Compilable, RawBuilder } from "kysely";
import type { ParkWait } from "../data/jobs/park.ts";
import type { Db } from "./index.ts";
import { queryDb } from "./query-db.ts";
import * as kx from "./kx.ts";
import { sql } from "./sql.ts";
import { SAVED_STATE_VERSION } from "../runner/saved-state.ts";

const lits = (states: readonly string[]): RawBuilder<unknown> => sql.join(states.map((s) => sql.lit(s)));

/**
 * The park as one Postgres statement: CTEs that read the wait's rows for share, the look over them (`ready`, and the keys of the
 * job's open calls besides the named ones), the job's update, the release of its work leases once it parked, and the caller
 * stamp of its calls once it waits. Like the SQLite park, the update clears the job's lease and stamps its saved-state version,
 * and a dispatched job whose wait had ended gets its dispatched_at moved to now. It returns the job's new state and dispatched_at,
 * or no row when it did not park. The values are ids, numbers, a time and the wake keys
 * (wakeKeyText checks them), so a batch may write them in.
 */
export function parkStatement(db: Db, id: number, o: { wakeAt: number; wakeText: string; wait: ParkWait; starting: readonly string[]; terminal: readonly string[] }): Compilable<{ state: string; dispatched_at: string | null }> {
  const q = queryDb(db);
  const OPEN_CALL = sql.join(["queued", "leased"].map((s) => sql.lit(s)));
  const T = (name: string) => sql.table(name);
  const w = o.wait;
  const inList = (list: readonly number[], not = false) => kx.inList(db, "id", [...list], "bigint", not);
  // The job's calls, read once and locked: its open ones, and (with `since`) those that ended unread since its run began, as
  // callsEndedSince counts them. A call that ends while the park waits for its lock is read as it is after that end, so its end
  // either makes the park ready or the call stays among the wake keys.
  const endedUnread = w.since === undefined ? sql`` : sql` OR (ended_at >= ${sql.lit(w.since)} AND state IN ('done', 'failed') AND consumed_at IS NULL)`;
  const ctes: RawBuilder<unknown>[] = [
    sql`mine AS (SELECT id, state FROM ${T("main.remote_calls")} WHERE job_id = ${sql.lit(id)} AND (state IN (${OPEN_CALL})${endedUnread}) FOR SHARE)`,
    sql`own AS (SELECT id FROM mine WHERE state IN (${OPEN_CALL}))`,
  ];
  const ended: RawBuilder<unknown>[] = [];
  // Each wait's rows, locked for share, and its end: fewer of them still waiting than it named.
  const rows = (name: string, table: string, list: readonly number[], waiting: RawBuilder<unknown>): void => {
    if (!list.length) return;
    ctes.push(sql`${sql.raw(name)} AS (SELECT id, state FROM ${T(table)} WHERE ${inList(list)} FOR SHARE)`);
    ended.push(sql`(SELECT count(*) FROM ${sql.raw(name)} WHERE ${waiting}) < ${sql.lit(list.length)}`);
  };
  rows("named", "main.remote_calls", w.calls, sql`state IN (${OPEN_CALL})`);
  rows("ws", "main.workspaces", w.workspaces, sql`state IN (${lits(o.starting)})`);
  rows("tk", "main.tasks", w.tasks, sql`state = 'running'`);
  rows("bt", "build_tasks", w.builds, sql`state NOT IN (${lits(o.terminal)})`);
  if (w.since !== undefined) ended.push(sql`EXISTS (SELECT 1 FROM mine WHERE state IN ('done', 'failed'))`);
  const others = w.calls.length ? sql`WHERE ${inList(w.calls, true)}` : sql``;
  ctes.push(sql`look AS (SELECT ${ended.length ? sql.join(ended, sql` OR `) : sql`false`} AS ready,
    (SELECT string_agg('call:' || id, '|' ORDER BY id) FROM own ${others}) AS more)`);
  ctes.push(sql`parked AS (UPDATE ${T("jobs")} AS j SET
    state = CASE WHEN look.ready THEN 'queued' ELSE 'waiting' END,
    wake_key = CASE WHEN look.ready THEN NULL ELSE ${o.wakeText} || coalesce(look.more || '|', '') END,
    wake_at = CASE WHEN look.ready THEN NULL ELSE ${new Date(o.wakeAt).toISOString()} END,
    dispatched_at = CASE WHEN look.ready AND j.dispatched_at IS NOT NULL THEN ${sql.lit(new Date().toISOString())} ELSE j.dispatched_at END,
    waits = j.waits + 1, resumes = j.resumes + 1, pid = NULL, progress = NULL, held_by = NULL, held_until = NULL,
    saved_version = ${sql.lit(SAVED_STATE_VERSION)}
    FROM look WHERE j.id = ${sql.lit(id)} AND j.state = 'running' AND j.cancel_requested_at IS NULL AND j.error IS NULL RETURNING j.state, j.dispatched_at)`);
  ctes.push(sql`released AS (DELETE FROM ${T("work_leases")} WHERE job_id = ${sql.lit(id)} AND EXISTS (SELECT 1 FROM parked) RETURNING key)`);
  const named = w.calls.length ? sql` OR ${inList(w.calls)}` : sql``;
  ctes.push(sql`stamped AS (UPDATE ${T("main.remote_calls")} SET seen_at = ${sql.lit(o.wakeAt)}
    WHERE (id IN (SELECT id FROM own)${named}) AND EXISTS (SELECT 1 FROM parked WHERE state = 'waiting') RETURNING id)`);
  const stmt = sql<{ state: string; dispatched_at: string | null }>`WITH ${sql.join(ctes)} SELECT state, dispatched_at FROM parked`;
  return { compile: () => stmt.compile(q.k) };
}

