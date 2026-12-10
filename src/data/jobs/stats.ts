// Query-count records (M07 jobs) and the per-path minute records (db_stats, src/db/path-meter.ts).
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import * as kx from "../../db/kx.ts";
import type { PathStatRow, StatRow, StepQueryStat } from "./types.ts";

/** The columns addStats keeps at their largest value instead of adding up. */
const LARGEST = ["queue_p95_ms", "queue_oldest_ms", "loop_use", "idle_rtt_ms"] as const;

/**
 * `INSERT ... ON CONFLICT (scope, minute) DO UPDATE` adding to the counters (statements, round trips, ms, calls, units) and keeping the
 * largest queue ages and process readings; each process flushes once a minute, unmetered (src/db/path-meter.ts). Rows of one scope
 * and minute are merged first, so one flush is one statement up to BATCH_ROWS rows.
 */
export async function addStats(db: Db, rows: StatRow[]): Promise<void> {
  if (!rows.length) return;
  const q = queryDb(db);
  const merged = new Map<string, Required<StatRow>>();
  for (const r of rows) {
    const k = `${r.scope}\0${r.minute}`, m = merged.get(k);
    const full: Required<StatRow> = { units: 0, queue_p95_ms: 0, queue_oldest_ms: 0, loop_use: 0, idle_rtt_ms: 0, ...r };
    for (const c of LARGEST) full[c] = Math.max(0, Math.round(full[c]));
    full.ms = Math.round(full.ms);
    if (!m) {
      merged.set(k, full);
      continue;
    }
    m.statements += full.statements; m.round_trips += full.round_trips; m.ms += full.ms; m.calls += full.calls; m.units += full.units;
    for (const c of LARGEST) m[c] = Math.max(m[c], full[c]);
  }
  const parts = kx.batches([...merged.values()]);
  const write = async () => {
    for (const part of parts) {
      await q.run(q.k.insertInto("db_stats").values(part).onConflict((oc) => oc.columns(["scope", "minute"]).doUpdateSet((eb) => ({
        statements: eb("db_stats.statements", "+", eb.ref("excluded.statements")), round_trips: eb("db_stats.round_trips", "+", eb.ref("excluded.round_trips")),
        ms: eb("db_stats.ms", "+", eb.ref("excluded.ms")), calls: eb("db_stats.calls", "+", eb.ref("excluded.calls")),
        units: eb("db_stats.units", "+", eb.ref("excluded.units")),
        queue_p95_ms: kx.greatest(db, [eb.ref("db_stats.queue_p95_ms"), eb.ref("excluded.queue_p95_ms")]).$castTo<number>(),
        queue_oldest_ms: kx.greatest(db, [eb.ref("db_stats.queue_oldest_ms"), eb.ref("excluded.queue_oldest_ms")]).$castTo<number>(),
        loop_use: kx.greatest(db, [eb.ref("db_stats.loop_use"), eb.ref("excluded.loop_use")]).$castTo<number>(),
        idle_rtt_ms: kx.greatest(db, [eb.ref("db_stats.idle_rtt_ms"), eb.ref("excluded.idle_rtt_ms")]).$castTo<number>(),
      }))));
    }
  };
  if (parts.length === 1) await write(); else await db.write(write);
}

/**
 * The db_stats rows of the minutes at or after `since` (`YYYY-MM-DDTHH:MM`), oldest first; with `prefix`, only scopes that start
 * with it, and with `notPrefix`, none that do.
 */
export async function loadPathStats(db: Db, since: string, o: { prefix?: string; notPrefix?: string } = {}): Promise<PathStatRow[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("db_stats").select(["scope", "minute", "statements", "round_trips", "ms", "calls", "units", "queue_p95_ms", "queue_oldest_ms", "loop_use", "idle_rtt_ms"])
    .where("minute", ">=", since)
    .$if(o.prefix !== undefined, (b) => b.where("scope", ">=", o.prefix!).where("scope", "<", afterPrefix(o.prefix!)))
    .$if(o.notPrefix !== undefined, (b) => b.where((eb) => eb.or([eb("scope", "<", o.notPrefix!), eb("scope", ">=", afterPrefix(o.notPrefix!))])))
    .orderBy("minute").orderBy("scope"));
  return rows.map((r) => ({
    scope: r.scope, minute: r.minute, statements: Number(r.statements), round_trips: Number(r.round_trips), ms: Number(r.ms), calls: Number(r.calls), units: Number(r.units),
    queue_p95_ms: Number(r.queue_p95_ms), queue_oldest_ms: Number(r.queue_oldest_ms), loop_use: Number(r.loop_use), idle_rtt_ms: Number(r.idle_rtt_ms),
  }));
}

/** The first text after every text that starts with `prefix` (its last character moved up by one), for a range scan. */
const afterPrefix = (prefix: string): string => `${prefix.slice(0, -1)}${String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1)}`;

/** Milliseconds one `SELECT 1` took, as the caller's process sends it now; for the idle round-trip reading (src/db/path-meter.ts). */
export async function timeRoundTrip(db: Db): Promise<number> {
  const q = queryDb(db);
  const t = performance.now();
  await q.get(q.k.selectNoFrom((eb) => eb.lit(1).as("one")));
  return performance.now() - t;
}

/** Jobs with a query count started in the last `sinceDays` days, oldest first; for the `query-growth` health check. */
export async function loadStepQueryStats(db: Db, sinceDays: number): Promise<StepQueryStat[]> {
  const q = queryDb(db);
  const since = new Date(Date.now() - sinceDays * 86_400_000).toISOString();
  const rows = await q.all(q.k.selectFrom("jobs").select(["id", "step", "items", "effects", "db_statements", "db_round_trips", "db_ms", "started_at"])
    .where("started_at", ">=", since).where("db_statements", "is not", null).where("state", "in", ["done", "failed"]).orderBy("id"));
  return rows.map((r) => ({ step: r.step, items: Number(r.items ?? 0), effects: Number(r.effects ?? 0), statements: Number(r.db_statements), round_trips: Number(r.db_round_trips ?? 0), ms: Number(r.db_ms ?? 0), started_at: r.started_at! }));
}

/** Deletes records older than the keep window. */
export async function pruneStats(db: Db, before: string): Promise<number> {
  const q = queryDb(db);
  return (await q.run(q.k.deleteFrom("db_stats").where("minute", "<", before))).changes;
}
