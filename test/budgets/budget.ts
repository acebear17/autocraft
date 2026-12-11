// Round-trip budgets of the hot paths (test/budgets/*.test.ts). Each path runs once at one unit of work and once at K = 100
// units, each on a fresh database, inside `db.meter`: the large run may cost what the small one costs, plus what each further
// unit and each further chunk the path reads its units in cost on main today (0 per unit for a path whose cost does not grow
// with its units), plus one per chunk. One more awaited statement per unit adds K − 1 to the large run, more than any budget's
// slack, so it fails.
//
// On Postgres the bound holds for statements and round trips; on SQLite, which runs in-process, for statements. When the
// suite's Postgres is reached over TCP (AUTOCRAFT_TEST_PG_URL, as `pnpm test:pg:ci` sets it from DATABASE_URL), the measured
// run goes through scripts/latency-proxy.ts at 10 ms each way: a second handle on the unit's database opens through the
// proxy, and only these files open one. The unit's data is written on its direct handle. Wall time and the statements that
// grew are printed, not asserted.
//
// A path whose cost a change cuts lowers its budget in the same change, so the next one cannot spend it again.
import assert from "node:assert/strict";
import { after, mock } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { Db } from "../../src/db/index.ts";
import { testRedirect } from "../../src/db/role.ts";
import { loadTrackedRepos, settingsReading, withSettingsSnapshot } from "../../src/data/control/index.ts";
import { readingMark } from "../../src/data/control/held.ts";
import { startLatencyProxy, type LatencyProxy } from "../../scripts/latency-proxy.ts";
import { connectDb } from "../helpers/raw-db.ts";
import { grownSites, measure, type Measured } from "../helpers/query-count.ts";

/** The large size of every path. */
export const K = 100;
/** The delay the proxy adds in each direction: the 20 ms round trip from the cluster to the hosted database. */
export const DELAY_MS = 10;

export interface Budget {
  /** Statements each unit adds on main today: 0 for a path whose cost does not grow with its units. */
  perUnit: number;
  /** Round trips each unit adds on Postgres on main today (default `perUnit`: a path that sends its statements one by one). */
  tripsPerUnit?: number;
  /** Units the path reads in at a time (default: all of them in one chunk). */
  chunk?: number;
  /** Statements each further chunk costs on main today (default 0). */
  perChunk?: number;
  /** Round trips each further chunk costs on Postgres on main today (default `perChunk`). */
  tripsPerChunk?: number;
  /**
   * Statements the large run may cost beyond the rest whatever its size: a part of the path whose cost varies from run to run (a
   * wait's reads that depend on when a stand-in Task Runner takes the call), never with the units. Default 0; give the reason.
   */
  slack?: number;
  /** Round trips of the same (default `slack`). */
  tripsSlack?: number;
}

/** One size of a path: its database with the units written, and the path to run on a handle on that database. */
export interface BudgetUnit {
  /** The handle the units were written through. */
  db: Db;
  /** The SQLite path `db` was opened on, which the Postgres suite maps to its database: the proxied handle reopens it. */
  file: string;
  /** Work run on the measured handle before the meter starts, to warm that handle's caches as a running service has them. */
  warm?(db: Db): Promise<unknown>;
  /** The path, on the handle it is measured on. */
  run(db: Db): Promise<unknown>;
  close?(): Promise<void>;
}

/**
 * Runs `fn` as a job runs its step (src/runner/exec.ts): one reading of the settings table serves the step's reads, and it sees
 * the step's own writes. The snapshot never ages here, unlike a job's, which is read again after 5 s: how long the run takes
 * (a loaded runner, the latency proxy) must not change its statements.
 */
export const asJob = <T>(db: Db, fn: () => Promise<T>): Promise<T> => withSettingsSnapshot(db, fn, undefined, { watchWrites: true, maxAgeMs: Infinity });

/** The suite's Postgres server URL when it is reached over TCP; undefined on SQLite and over a Unix socket. */
function tcpServer(): URL | undefined {
  const raw = process.env.AUTOCRAFT_TEST_PG_URL;
  if (!raw || !testRedirect()) return undefined;
  const u = new URL(raw);
  const socketParam = u.searchParams.get("host");
  if (!u.hostname || /^%2f/i.test(u.hostname) || (socketParam && socketParam.startsWith("/"))) return undefined;
  return u;
}

let proxy: Promise<LatencyProxy> | undefined;
after(async () => {
  if (proxy) await (await proxy).close();
});

/** The proxy to the TCP server, started with the first unit that needs it; undefined where there is none to go through. */
function latency(): Promise<LatencyProxy> | undefined {
  const server = tcpServer();
  if (!server) return undefined;
  // URL keeps the brackets of an IPv6 literal; net.connect wants the bare address.
  const host = server.hostname.replace(/^\[(.*)\]$/, "$1");
  return (proxy ??= startLatencyProxy({ host, port: Number(server.port || 5432) }, { delayMs: DELAY_MS }));
}

/** Connections a warmed handle has open, as a running service's pool has them: a path's reads that run at once each find one. */
const WARM_CONNECTIONS = 4;

/**
 * Brings a fresh handle to the state a running service's handle is in, so the measured run counts the path's statements and not
 * the handle's first use: its pool has connections open, it listens on the settings channel and holds its readings of the settings
 * and the tracked repos (src/data/control/held.ts), and it has read how its writes begin (src/db/postgres.ts reads that once
 * before a write's BEGIN, and again only after DOMAINS_TTL_MS).
 */
async function warmHandle(db: Awaited<ReturnType<typeof connectDb>>): Promise<void> {
  await Promise.all(Array.from({ length: WARM_CONNECTIONS }, () => db.prepare("SELECT 1 AS one").get()));
  for (const end = Date.now() + 10_000; readingMark(db) === null;) {
    if (Date.now() > end) throw new Error("the measured handle does not listen on the settings channel after 10 s");
    await sleep(20);
  }
  await Promise.all([settingsReading(db), loadTrackedRepos(db)]);
  await refreshWriteSettings(db);
}

/**
 * Reads the write settings into the handle's cache (src/db/postgres.ts, valid for DOMAINS_TTL_MS) by a write that changes no row:
 * its BEGIN reads them. Called right before a metered run that is compared with another, so a slow machine cannot let the cache
 * expire inside one of them and give it a statement the other lacks.
 */
export async function refreshWriteSettings(db: Awaited<ReturnType<typeof connectDb>>): Promise<void> {
  await db.run(db.k.updateTable("jobs").set({ progress: null }).where("id", "<", 0));
}

/**
 * The handle a unit is measured on: on a TCP Postgres a second handle on its database through the latency proxy, warmed as a
 * running service's handle is (warmHandle); anywhere else the unit's own handle.
 */
async function measuredHandle(u: BudgetUnit): Promise<{ db: Db; delayed: boolean; close(): Promise<void> }> {
  const p = latency();
  if (!p) return { db: u.db, delayed: false, close: async () => {} };
  const url = new URL(await testRedirect()!(u.file));
  url.hostname = "127.0.0.1";
  url.port = String((await p).port);
  const db = await connectDb(url.toString());
  try {
    await warmHandle(db);
  } catch (e) {
    await db.close().catch(() => {});
    throw e;
  }
  return { db, delayed: true, close: () => db.close() };
}

/** Runs one size of the path and measures it. */
async function sized(unit: (k: number) => Promise<BudgetUnit>, k: number): Promise<Measured & { delayed: boolean }> {
  const u = await unit(k);
  try {
    const h = await measuredHandle(u);
    try {
      // The clock stands still for the run: the caches that age by wall time (a few seconds, src/runner/core-route.ts AHEAD_KEEP_MS,
      // src/data/control/settings.ts) would otherwise read again as often as the run is slow, and a Postgres run through the proxy
      // takes minutes. The statements counted are then those of the path, not of the machine's speed. `wallMs` is not Date's.
      mock.timers.enable({ apis: ["Date"], now: Date.now() });
      try {
        await u.warm?.(h.db);
        return { ...(await measure(h.db, () => u.run(h.db))), delayed: h.delayed };
      } finally {
        mock.timers.reset();
      }
    } finally {
      await h.close();
    }
  } finally {
    await u.close?.();
  }
}

const chunks = (k: number, chunk: number | undefined): number => (chunk ? Math.ceil(k / chunk) : 1);
/** Everything the run sent, BEGIN and COMMIT included: on SQLite, where round trips are not counted, what they would be at most without fused reads. */
const sent = (m: Measured): number => [...m.texts.values()].reduce((a, b) => a + b, 0);
const shown = (m: Measured, trips: boolean): string =>
  `${m.statements} statements${trips ? `, ${m.roundTrips} round trips` : ` (${sent(m)} sent)`}, ${m.wallMs.toFixed(0)} ms`;

/**
 * Asserts the path's budget: `unit(k)` writes `k` units of work into a fresh database and returns the path to run over them.
 * A first run at one unit warms the process's caches (settings, routes, compiled statements) and is not measured; then one
 * unit and K units are measured. Returns both measures for further relations.
 */
export async function expectBudget(name: string, unit: (k: number) => Promise<BudgetUnit>, budget: Budget): Promise<{ one: Measured; many: Measured }> {
  await sized(unit, 1);
  const one = await sized(unit, 1);
  const many = await sized(unit, K);
  const trips = one.roundTrips > 0;
  // What each further unit and chunk costs today, and one more per chunk the large run reads.
  const further = chunks(K, budget.chunk) - chunks(1, budget.chunk);
  const allowed = (base: number, perUnit: number, perChunk: number, slack: number): number => base + perUnit * (K - 1) + perChunk * further + chunks(K, budget.chunk) + slack;
  const statements = allowed(one.statements, budget.perUnit, budget.perChunk ?? 0, budget.slack ?? 0);
  const roundTrips = allowed(one.roundTrips, budget.tripsPerUnit ?? budget.perUnit, budget.tripsPerChunk ?? budget.perChunk ?? 0, budget.tripsSlack ?? budget.slack ?? 0);
  const grown = grownSites(one.texts, many.texts);
  console.log(`budget ${name}${many.delayed ? ` (through the latency proxy, ${DELAY_MS} ms each way)` : ""}: 1 unit ${shown(one, trips)}; ${K} units ${shown(many, trips)}; `
    + `allowed ${statements} statements${trips ? `, ${roundTrips} round trips` : ""}; sent more often:${grown || " nothing"}`);
  assert.ok(many.statements <= statements,
    `${name}: ${many.statements} statements at ${K} units against ${one.statements} at 1, budget ${statements} (${budget.perUnit} per unit, chunks of ${budget.chunk ?? K}); sent more often:${grown}`);
  if (trips) {
    assert.ok(many.roundTrips <= roundTrips,
      `${name}: ${many.roundTrips} round trips at ${K} units against ${one.roundTrips} at 1, budget ${roundTrips} (${budget.tripsPerUnit ?? budget.perUnit} per unit, chunks of ${budget.chunk ?? K}); sent more often:${grown}`);
  }
  return { one, many };
}
