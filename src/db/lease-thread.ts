// The leader's lease renewals (src/db/leader.ts), in a worker thread of the leading process: the thread has an event loop
// of its own, so a busy or stalled main thread (a long synchronous piece of work, a full garbage collection) neither delays
// a renewal nor loses the lease. The lease still means what it meant: while it is renewed this process alone leads, and the
// fence (src/db/fence.ts) refuses any write of a process whose epoch moved.
//
// The thread declares the lease lost, posts {lost} and stops renewing when a renewal finds the epoch moved, when no renewal
// has succeeded for lossMs (with a standby, `watchdog`), or when the main thread has not run for stallMs (with a standby): a
// hung leader gives way. The main thread then stops its work and exits. Should it not answer within half the lease's margin
// (leaseMs - lossMs) the thread kills the process, so a leader whose main thread cannot act has stopped before the lease
// runs out and a standby takes over.
import { parentPort, workerData } from "node:worker_threads";
import type * as Pg from "pg";
import { loadPg } from "./open.ts";
import { pgConnectionString, SERVER_KEEPALIVE, setSession, within } from "./postgres.ts";
import type { LeaderRole } from "./fence.ts";

export type LeaseThreadData = {
  url: string;
  role: LeaderRole;
  holder: string;
  epoch: number;
  checkMs: number;
  leaseMs: number;
  lossMs: number;
  /** Longest time the main thread may not run before the lease is given up; applies with `watchdog`. */
  stallMs: number;
  queryMs: number;
  connectMs: number;
  /** Two or more replicas: a standby waits to take over, so a lease that is not renewed in time is lost. */
  watchdog: boolean;
  /** When the takeover or last renewal was sent (ms, nowMs()). */
  lastOk: number;
  /** [0]: the main thread's last tick (the same clock), as Float64; byte 8: the main thread's acknowledgment of a loss, as Int32. */
  shared: SharedArrayBuffer;
  /** Kill the process when the main thread does not acknowledge a loss in time (off only in tests). */
  kill: boolean;
};

/** Thread → main. */
export type LeaseThreadMessage = { lost: string } | { conn: { keepalivesIdle: string | null; userTimeout: string | null; clientAddr: string | null } } | { log: string };

/**
 * The clock both threads compare: the process's monotonic clock in ms. Each thread has a performance.timeOrigin of its own,
 * taken from the wall clock when the thread started, so performance-based times of two threads differ by any step of the
 * wall clock between their starts.
 */
export const nowMs = (): number => Number(process.hrtime.bigint() / 1_000_000n);

export const mainTick = (shared: SharedArrayBuffer): Float64Array => new Float64Array(shared, 0, 1);
export const lossAck = (shared: SharedArrayBuffer): Int32Array => new Int32Array(shared, 8, 1);

if (parentPort && (workerData as { leaseThread?: boolean } | null)?.leaseThread) await run(workerData as LeaseThreadData, parentPort);

async function run(d: LeaseThreadData, port: NonNullable<typeof parentPort>): Promise<void> {
  const pg = await loadPg();
  const post = (m: LeaseThreadMessage): void => port.postMessage(m);
  const log = (l: string): void => post({ log: l });
  const tick = mainTick(d.shared), ack = lossAck(d.shared);
  let client: Pg.Client | null = null;
  let lastOk = d.lastOk;
  let lost = false;
  const drop = (c: Pg.Client | null): void => {
    if (c && client === c) client = null;
    void c?.end().catch(() => undefined);
  };
  const open = async (): Promise<Pg.Client> => {
    const c = new pg.Client({
      connectionString: pgConnectionString(d.url), application_name: `autocraft-leader-${d.role}`, keepAlive: true, keepAliveInitialDelayMillis: 5_000,
      connectionTimeoutMillis: d.connectMs,
    });
    c.on("error", (e) => { if (client === c) { log(`leader: the ${d.role} lease connection failed (${e.message}); renewing on a new one`); drop(c); } });
    c.on("end", () => { if (client === c) drop(c); });
    try {
      await c.connect();
      await setSession((text) => c.query(text), SERVER_KEEPALIVE, `the ${d.role} lease connection`, log, d.queryMs);
      const r = await within(c.query("SELECT current_setting('tcp_keepalives_idle', true) AS \"keepalivesIdle\", current_setting('tcp_user_timeout', true) AS \"userTimeout\", host(inet_client_addr()) AS \"clientAddr\""), d.queryMs, "the lease query");
      post({ conn: r.rows[0] });
      return c;
    } catch (e) {
      await c.end().catch(() => undefined);
      throw e;
    }
  };
  const renewal = "UPDATE leader_leases SET expires_ms = CAST(EXTRACT(EPOCH FROM clock_timestamp()) * 1000 AS BIGINT) + $1 WHERE role = $2 AND holder = $3 AND epoch = $4 RETURNING epoch";

  const lose = (why: string): void => {
    if (lost) return;
    lost = true;
    clearInterval(check);
    clearInterval(watch);
    drop(client);
    post({ lost: why });
    if (!d.kill) return;
    setTimeout(() => {
      // The main thread has not taken the loss in: it cannot stop its work, so the process ends before the lease runs out.
      if (Atomics.load(ack, 0) === 0) process.kill(process.pid, "SIGKILL");
    }, Math.max(100, (d.leaseMs - d.lossMs) / 2));
  };

  /** The renewal that has not answered yet: a hung one must not stack up further renewals, and a stop waits for it. */
  let renewing: Promise<void> | null = null;
  const check = setInterval(() => {
    if (renewing || lost) return;
    const sent = nowMs();
    renewing = (async () => {
      let c = client;
      try {
        c = client ??= await within(open(), d.queryMs + d.connectMs, "the lease connection");
        if (lost) return drop(c);
        const r = await within(c.query(renewal, [d.leaseMs, d.role, d.holder, d.epoch]), d.queryMs, "the lease query");
        if (!r.rowCount) return lose("another copy took the lease");
        lastOk = Math.max(lastOk, sent);
      } catch (e) {
        if (c === client) drop(c);
        if (!d.watchdog) log(`leader: the ${d.role} lease was not renewed: ${(e as Error).message}`);
      } finally {
        renewing = null;
      }
    })();
  }, d.checkMs);
  // After a stall of the whole process this fires late and sees the whole gap.
  const watch = setInterval(() => {
    if (!d.watchdog || lost) return;
    const now = nowMs();
    const gap = now - lastOk;
    if (gap > d.lossMs) return lose(`no successful renewal of the lease for ${Math.round(gap / 1000)} s`);
    const stalled = now - tick[0]!;
    if (stalled > d.stallMs) lose(`the event loop has not run for ${Math.round(stalled / 1000)} s`);
  }, Math.min(250, d.checkMs));

  // The leader's release ends the lease (expires_ms = 0) once this thread has exited: a renewal already sent has committed by
  // then, so none lands after the release.
  port.on("message", (m: unknown) => {
    if (!(m as { stop?: boolean } | null)?.stop) return;
    lost = true;
    clearInterval(check);
    clearInterval(watch);
    void (async () => {
      await renewing;
      const c = client;
      client = null;
      await c?.end().catch(() => undefined);
      process.exit(0);
    })();
  });
}
