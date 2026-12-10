// A look at the writer lock and the connections from the server's side, for the runner's `scale` mark (src/runner/scale.ts):
// who waits for the writer lock, who holds it and for how long, and the connections per process role and state. Postgres
// only; two catalog reads outside any transaction, so it never waits for the lock it looks at.
import type { Db } from "./index.ts";
import { queryDb } from "./query-db.ts";
import { WRITER_LOCK } from "./postgres.ts";
import { DOMAIN_CLASSES, DOMAIN_LOCKS } from "./domains.ts";
import { WRITE_GATE } from "./write-mode.ts";

/** Connections of one application name (`autocraft-<role>`), by state; `lockWaits`: those waiting for any lock now. */
export type AppConnections = { n: number; active: number; idle: number; idleInTx: number; lockWaits: number };

export type LockSample = {
  /** Sessions of this database waiting for the writer lock, or for the write gate that a write takes before it. */
  waiters: number;
  /** Sessions holding it (one while it is exclusive). */
  holders: number;
  /** Of those, the ones holding it shared (transactions with writer-lock domains, src/db/domains.ts). */
  sharedHolders?: number;
  /** Sessions of this database waiting for a writer-lock domain's lock (a transaction of the same domain holds it). */
  domainWaiters?: number;
  /** The holder whose transaction began first, and how long ago (ms). */
  oldestHolder: { app: string; ageMs: number } | null;
  /**
   * The longest wait for the writer lock or the gate among the waiters (ms since their wait for it began; a declared
   * write's wait for its domains, earlier in the same statement, does not count).
   */
  oldestWaitMs: number | null;
  /** Client connections to this database per application name. */
  byApp: Record<string, AppConnections>;
  /** Client connections to the whole server, and the server's max_connections. */
  connections: number;
  maxConnections: number;
};

const n = (v: unknown): number => Number(v ?? 0);

/** The sample, or null on SQLite. */
export async function sampleLocks(db: Db): Promise<LockSample | null> {
  if (db.dialect !== "postgres") return null;
  const q = queryDb(db);
  // A single-key advisory lock shows as classid = high 32 bits, objid = low 32 bits, objsubid = 1.
  // A two-key advisory lock shows as classid = first key, objid = second key, objsubid = 2.
  // A write waits for the write gate (src/db/write-mode.ts) before the writer lock, and many hold the gate at once, so only
  // its waiters count; a database without the gate has none.
  const [lockRows, appRows, totals, domainRow] = await db.together(() => Promise.all([
    q.prepare(`SELECT l.granted, l.mode, COALESCE(NULLIF(a.application_name, ''), '?') AS app,
        floor(extract(epoch FROM now() - a.xact_start) * 1000) AS xact_ms, floor(extract(epoch FROM now() - COALESCE(l.waitstart, now())) * 1000) AS query_ms
      FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
      WHERE l.database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND (
        (l.locktype = 'advisory' AND l.classid = ${Math.floor(WRITER_LOCK / 2 ** 32)} AND l.objid = ${WRITER_LOCK % 2 ** 32} AND l.objsubid = 1)
        OR (l.locktype = 'relation' AND NOT l.granted AND l.relation = to_regclass('${WRITE_GATE}')))`).all(),
    q.prepare(`SELECT COALESCE(NULLIF(application_name, ''), '?') AS app, COALESCE(state, '') AS state, count(*) AS n,
        count(*) FILTER (WHERE wait_event_type = 'Lock') AS lock_waits
      FROM pg_stat_activity WHERE datname = current_database() AND backend_type = 'client backend' AND pid <> pg_backend_pid()
      GROUP BY 1, 2`).all(),
    q.prepare(`SELECT count(*) AS n, current_setting('max_connections') AS max FROM pg_stat_activity WHERE backend_type = 'client backend'`).get(),
    q.prepare(`SELECT count(*) AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND objsubid = 2
      AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
      AND classid BETWEEN ${DOMAIN_LOCKS} AND ${DOMAIN_LOCKS + DOMAIN_CLASSES.length - 1}`).get(),
  ])) as [{ granted: boolean | number; mode: string; app: string; xact_ms: unknown; query_ms: unknown }[], { app: string; state: string; n: unknown; lock_waits: unknown }[], { n: unknown; max: unknown } | undefined, { n: unknown } | undefined];
  let waiters = 0, holders = 0, sharedHolders = 0, oldestWaitMs: number | null = null;
  let oldestHolder: LockSample["oldestHolder"] = null;
  for (const r of lockRows) {
    if (r.granted) {
      holders++;
      if (r.mode === "ShareLock") sharedHolders++;
      const ageMs = n(r.xact_ms);
      if (!oldestHolder || ageMs > oldestHolder.ageMs) oldestHolder = { app: r.app, ageMs };
    } else {
      waiters++;
      oldestWaitMs = Math.max(oldestWaitMs ?? 0, n(r.query_ms));
    }
  }
  const byApp: Record<string, AppConnections> = {};
  for (const r of appRows) {
    const a = byApp[r.app] ??= { n: 0, active: 0, idle: 0, idleInTx: 0, lockWaits: 0 };
    const c = n(r.n);
    a.n += c;
    a.lockWaits += n(r.lock_waits);
    if (r.state === "active") a.active += c;
    else if (r.state === "idle") a.idle += c;
    else if (r.state.startsWith("idle in transaction")) a.idleInTx += c;
  }
  // The sampling connection itself is left out of the per-app counts, not of the server's total.
  return { waiters, holders, sharedHolders, domainWaiters: n(domainRow?.n), oldestHolder, oldestWaitMs, byApp, connections: n(totals?.n), maxConnections: n(totals?.max) };
}
