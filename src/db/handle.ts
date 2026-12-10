// The Db handle over one backend engine: transaction routing through AsyncLocalStorage, the statement API and the
// observers. Backend specifics (dialect, drivers, BEGIN forms, statement execution) live in the engine.
import { AsyncLocalStorage } from "node:async_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Compilable, CompiledQuery, DatabaseConnection, Kysely, OperationNode, OperationNodeSource, QueryResult, SelectQueryNode, TransactionBuilder } from "kysely";
import type { DatabaseSync } from "node:sqlite";
import { bytesRead } from "./bytes-read.ts";
import { classOf, domainLockSql, domainLocks, domainsCover, JOBS_DOMAIN, lockId, RestartUnderWriter, WORKSPACE_SLOTS } from "./domains.ts";
import { isConflict, isDeferredMismatch } from "./errors.ts";
import { noteDomainRestart, noteDomainRetry, noteRejoin, noteSerialFailure, noteSerialRetry, noteWriteLock, type LockKind } from "./lock-stats.ts";
import { SERIAL_TRIES, serialBackoffMs, SerializationGaveUp } from "./write-mode.ts";
import type { BatchResult, DB, DbEvent, DbSiteStats, DbStats, Dialect, ListenOptions, NamedParams, ObserveOpts, Param, QueryOpts, Row, RunResult, Statement, Subscription, WriteOptions } from "./index.ts";
import type { QueryDb } from "./query-db.ts";
import { refuseEnded } from "../runner/job-scope.ts";

export type Op = "get" | "all" | "run";
export type Args = readonly (Param | NamedParams)[];

/** The transaction open in an async context. `state` is "opening" until BEGIN succeeded and "closed" once `fn` settled. */
export interface Tx {
  mode: "read" | "write";
  state: "opening" | "open" | "closed";
  lockTimeoutMs?: number;
  /** The named lock the transaction takes in place of the writer lock (WriteOptions.lock). */
  lock?: string;
  /** The transaction takes no writer lock (WriteOptions.rows). */
  rows?: boolean;
  /** Writes without options inside it join it (WriteOptions.joinWrites). */
  joinWrites?: boolean;
  /** The writer-lock domains the transaction declared (WriteOptions.locks), deduplicated. */
  locks?: readonly string[];
  /** Set by the engine at BEGIN: the transaction holds the writer lock shared with its domains' locks (Postgres, domains enabled). */
  shared?: boolean;
  /** A truly global write (WriteOptions.global). */
  global?: boolean;
  /** Set by the engine at BEGIN: the transaction runs SERIALIZABLE (Postgres, `pg_write_mode` serializable). */
  serializable?: boolean;
  /**
   * Set by the engine at BEGIN with `shared`: a declared write in `pg_write_mode` serializable whose classes are all enabled,
   * which holds its domains' locks and no writer lock. One that reaches state outside its domains runs again as a
   * serializable write that takes them first.
   */
  noWriter?: boolean;
  /** The write's call site (#transaction): the key of the domains its site joined, and of the undeclared-write log. */
  site?: Error;
  /** `site` as a meter's site key (DbStats.sites), made once per transaction at its first use. */
  siteKey?: string;
  /**
   * Set by #declaredWrite on an outermost write: the domains beyond its declared ones to take as session locks before BEGIN,
   * should the engine run it SERIALIZABLE (src/db/write-mode.ts, joins). Called once per try, at BEGIN.
   */
  preLocks?: () => readonly string[];
  /** Set by the engine: the domains it took as session locks before BEGIN; it releases them after COMMIT or ROLLBACK. */
  sessionLocks?: readonly string[];
  /**
   * Set by the engine at BEGIN on a serializable write: the domain classes whose declared writes run under their locks
   * (`writer_lock_domains`). A join needs only the domains of these classes.
   */
  lockedClasses?: ReadonlySet<string>;
  /** Set by a join the session locks do not cover: the domains it needs; the transaction runs again with them taken first. */
  rejoin?: Set<string>;
  /** Set by Db.requireWriter: the state outside the domains that the transaction reached; it runs again under the writer lock exclusive. */
  restart?: string;
  /** Set by the engine: the first deadlock or serialization failure of a statement in the transaction, caught or not. */
  conflict?: unknown;
  /** The connection the transaction runs on, recorded by the engine's driver at BEGIN. */
  conn?: DatabaseConnection;
  /** The transaction's Kysely (a Transaction<DB> typed as its base class, assigned through `unknown`: checking the subclass against the base over the full DB type is too large for the checker). */
  trx?: Kysely<DB>;
  /** Savepoints taken by `attempt`, for unique names. */
  savepoints?: number;
  /** Set by the engine: the first failure of a pipelined message (WriteOptions.pipeline), which aborted the transaction on the server; it fails the transaction. */
  pipeFailure?: unknown;
  /** `attempt` calls under way: no write is deferred inside one. */
  attempts?: number;
  /** What `afterCommit` queued, run once the transaction committed. */
  afterCommit?: (() => void | Promise<void>)[];
  /** What `afterRollback` queued, run if the transaction (or the savepoint of an `attempt` it was queued in) rolls back. */
  afterRollback?: (() => void)[];
  /** Set by an engine that times its write BEGIN: ms from sending it until its locks were granted. */
  lockWaitMs?: number;
  /** Set by an engine that sends a whole transaction in one round trip (Engine.batch): ms its locks were held, as the server measured. */
  holdMs?: number;
  /** Set by Engine.batch once it sent the transaction's COMMIT with its last statements: nothing more runs in it. */
  committed?: boolean;
  /** The write pipelines its statements (WriteOptions.pipeline). */
  pipeline?: boolean;
  /** A `rows` write that sends one statement (WriteOptions.lone): a write statement goes out with its BEGIN and COMMIT. */
  lone?: boolean;
}

/** What a handle gives its engine. */
export interface EngineContext {
  /** The transaction of the current async context, in any state. */
  tx(): Tx | undefined;
  /** Whether any observer listens: events cost a JSON size, so engines skip them otherwise. */
  observed(): boolean;
  /** Whether an observer asked for call sites (`ObserveOpts.sites`): only then is a stack captured per statement. */
  sites(): boolean;
  emit(e: DbEvent): void;
  /** The counts of the meter running in the current async context (`db.meter`), which engines add round trips and time to. */
  meter(): DbStats | undefined;
  /**
   * That meter's entry (DbStats.sites) for the round trip or statement `text` now sent: under the site of the handle's statement
   * that sends it, else of the open write transaction (its BEGIN, locks, savepoints and COMMIT), else under the text's first
   * characters. Undefined outside a meter.
   */
  meterSite(text: string): DbSiteStats | undefined;
  /** The site observers see for a statement `together` sends for several callers (their labels or call sites). */
  site(): string | undefined;
  /** Runs `fn` with `site` as the site observers see for the statements it sends (a message sent from a timer, where no caller's frames are left). */
  withSite<T>(site: string | undefined, fn: () => T): T;
}

export interface Engine {
  readonly dialect: Dialect;
  readonly kysely: Kysely<DB>;
  readonly sync?: DatabaseSync;
  /** Runs one raw statement: on `tx`'s connection when given, otherwise on a connection of its own. */
  exec(op: Op, text: string, args: Args, tx: Tx | undefined): Promise<Row | Row[] | RunResult | undefined>;
  script(text: string, tx: Tx | undefined): Promise<void>;
  /**
   * One statement that reads every one of `nodes` (SELECTs) as a JSON array column `q0`, `q1`, ..., compiled for `k`:
   * how `together` fuses a wave. Absent where reads cost no round trip (SQLite), which runs a wave's reads in turn.
   */
  fuse?(k: Kysely<DB>, nodes: readonly OperationNode[]): CompiledQuery<Row>;
  /**
   * Runs a SELECT outside any transaction at once, on a connection that no transaction of this process holds (SQLite's
   * reader connections). Absent where such a read never waits for a transaction anyway (the Postgres pool), or where no
   * second connection can open (SQLite in memory), which runs it on `kysely`.
   */
  read?(text: string, args: readonly unknown[]): Promise<Row[]>;
  /** An engine whose statements see tracked repos only (src/db/scoped.ts): this one with its views, or a new one. */
  scope(): Promise<Engine>;
  /** The transaction settings for `mode` (the driver turns them into its BEGIN). */
  configure(b: TransactionBuilder<DB>, mode: Tx["mode"]): TransactionBuilder<DB>;
  /**
   * Sends `statements` in one round trip: inside `tx` when it is open (and its COMMIT after them with `commit`), or, while `tx`
   * is opening, as a write transaction of their own under `tx`'s locks, which the engine opens and commits in the same round
   * trip and times (Tx.lockWaitMs, Tx.holdMs). Absent where a statement costs no round trip (SQLite), which runs them in turn.
   */
  batch?(statements: readonly CompiledQuery[], tx: Tx, o: { commit: boolean }): Promise<BatchResult[]>;
  /** Queues a deferred write in pipelined write transaction `tx` (WriteOptions.pipeline); `onRows` gets its rows once it was sent. */
  defer?(statement: CompiledQuery, tx: Tx, o: { onRows?: (rows: Row[]) => void }): void;
  /** A new listener on a connection of its own; absent where the backend has no notifications (SQLite). */
  listener?(): Listener;
  /**
   * Takes the lock `name` across processes, waiting at most `waitMs`. It holds no writer lock and no pooled connection.
   * `held()` turns false when the lock's connection fails. Absent on SQLite, where Db.exclusive excludes only the holders
   * in this process.
   */
  exclusiveLock?(name: string, waitMs: number): Promise<{ release: () => Promise<void>; held: () => boolean }>;
  /** Whether a write statement outside a transaction takes no writer lock now, so a `rows` write of one statement may run alone (WriteOptions.lone). */
  loneRowWrite?(): boolean;
  close(): Promise<void>;
}

/** Notifications from other connections: what `Db.listen` sits on. */
export interface Listener {
  listen(channel: string, fn: (payload: string | null) => void, o?: ListenOptions): Subscription;
  close(): Promise<void>;
}

const lockName = (o: { lock?: string; rows?: boolean; locks?: readonly string[]; serializable?: boolean; global?: boolean }): string =>
  (o.lock ? `the lock "${o.lock}"` : o.rows ? "row locks only" : o.global ? "the writer lock as a global write" : o.serializable ? "serializable isolation"
    : o.locks?.length ? `the domains ${o.locks.join(", ")}` : "the writer lock");

/** Tries more of a declared transaction (WriteOptions.locks) after a deadlock or serialization failure. */
const DOMAIN_RETRIES = 3;
/** Pause before the next try of a declared transaction: a growing wait with jitter, so the two that collided spread out. */
const domainBackoffMs = (attempt: number): number => 20 * attempt + Math.floor(Math.random() * 30);

/** Write transactions holding the lock, or waiting for it, longer than this log their site. */
const SLOW_HOLD_MS = 1000;
const SLOW_WAIT_MS = 1000;

/** Most sites `slowWriteHolds` keeps. */
const SLOW_HOLD_SITES = 200;
type SlowSite = { count: number; maxMs: number; waits: number; maxWaitMs: number };
const slowHolds = new Map<string, SlowSite>();

/**
 * Write transactions of this process that held their lock (`count`, `maxMs`) or waited for it (`waits`, `maxWaitMs`) over a
 * second, per site.
 */
export function slowWriteHolds(): ReadonlyMap<string, Readonly<SlowSite>> {
  return slowHolds;
}

function noteSlowWrite(site: string, holdMs: number, waitMs: number): void {
  let s = slowHolds.get(site);
  if (!s) {
    if (slowHolds.size >= SLOW_HOLD_SITES) return;
    slowHolds.set(site, s = { count: 0, maxMs: 0, waits: 0, maxWaitMs: 0 });
  }
  if (holdMs > SLOW_HOLD_MS) {
    s.count++;
    s.maxMs = Math.max(s.maxMs, holdMs);
  }
  if (waitMs > SLOW_WAIT_MS) {
    s.waits++;
    s.maxWaitMs = Math.max(s.maxWaitMs, waitMs);
  }
}

/** An Error whose stack reaches past the layers of Kysely and this module. The stack text is formatted only when read. */
export function siteError(): Error {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 40;
  const e = new Error();
  Error.stackTraceLimit = limit;
  return e;
}

/** A serializable transaction joined a declared write under domains it does not hold: it runs again with them taken first. */
class RejoinDomains extends Error {
  constructor(keys: readonly string[]) {
    super(`db: a serializable write joined a write under ${keys.join(", ")}: it runs again with those domains taken first`);
  }
}

/** Most call sites the join cache and the undeclared-write counts keep. */
const SITES = 500;
/** Most domains the join cache keeps for one call site. */
const SITE_KEYS = 8;
/** The domains each call site's serializable writes joined (src/db/write-mode.ts, joins): its later writes take them first. */
const joinedAt = new Map<string, readonly string[]>();
/** Undeclared serializable writes per call site in this process. */
const undeclaredAt = new Map<string, number>();

/**
 * A domain that is the same on every call of a site, so the site's later writes may take it up front: the job queue, the
 * workspace slots, a GitHub write budget (few, one per identity and owner). A key of one item, workspace, call or job is
 * taken only by the write that joined it.
 */
const siteWide = (key: string): boolean => key === JOBS_DOMAIN || key === WORKSPACE_SLOTS || classOf(key) === "gh-pace";

function rememberJoins(site: string, keys: readonly string[]): void {
  const before = joinedAt.get(site);
  const all = [...new Set([...(before ?? []), ...keys.filter(siteWide)])].slice(0, SITE_KEYS);
  if (all.length === (before?.length ?? 0)) return;
  if (!before && joinedAt.size >= SITES) return;
  joinedAt.set(site, all);
  console.warn(`db: serializable write at ${site || "an unknown site"} runs again with the domains ${all.join(", ")} taken first`);
}

/** Counts an undeclared serializable write of `site`, and logs the count at the 1st, 10th, 100th, ... of the site. */
function noteUndeclared(site: string): void {
  const n = (undeclaredAt.get(site) ?? 0) + 1;
  if (n === 1 && undeclaredAt.size >= SITES) return;
  undeclaredAt.set(site, n);
  if (10 ** Math.round(Math.log10(n)) === n) console.warn(`db: undeclared serializable write at ${site || "an unknown site"} (${n} in this process)`);
}

/** Helpers that only wrap a write of their caller's, whose frames callSite skips. */
const WRITE_HELPERS = /^at (async )?(jobsWrite|jobsBatch|callsWrite|paceWrite) /;

/** The first stack frame outside src/db/, the write helpers, Kysely and node internals: the code that made the call. */
export function callSite(e: Error): string {
  for (const line of (e.stack ?? "").split("\n").slice(1)) {
    const f = line.trim();
    if (/\/src\/db\/|node_modules|\(node:|at node:/.test(f) || WRITE_HELPERS.test(f)) continue;
    return f.replace(/^at (async )?/, "");
  }
  return "";
}

/** The checkout's directory, which a site's paths are cut to start after. */
const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const ROOT_URL = pathToFileURL(ROOT).href;

/** A call site with its path from the checkout: `loadThing (src/data/x.ts:12:5)`. */
const shortSite = (site: string): string => site.replaceAll(ROOT_URL, "").replaceAll(ROOT, "");

/** Most statement texts textSite keeps a call site for. */
const TEXT_SITES = 2000;
/** The characters of a text that key it in textSites, so the cache stays within a few megabytes. */
const TEXT_KEY_CHARS = 1000;
const textSites = new Map<string, string>();

/** A statement's first characters, as a site where no call site is known. */
const textHead = (text: string): string => text.slice(0, 200).replace(/\s+/g, " ").trim().slice(0, 80);

/**
 * The call site a meter counts a statement text under (DbStats.sites): the code that first sent it in this process. One stack
 * is captured per new text, never per statement; past TEXT_SITES texts a new one counts under its first characters.
 */
function textSite(text: string): string {
  const key = text.length > TEXT_KEY_CHARS ? text.slice(0, TEXT_KEY_CHARS) : text;
  let site = textSites.get(key);
  if (site === undefined) {
    if (textSites.size >= TEXT_SITES) return textHead(text);
    site = shortSite(callSite(siteError())) || textHead(text);
    // A copy of a cut key: a slice would keep the whole text alive. Copied as UTF-16, which keeps a surrogate pair the cut split.
    textSites.set(key === text ? key : Buffer.from(key, "utf16le").toString("utf16le"), site);
  }
  return site;
}

/** The entry of `key` in meter `m`'s sites, made on first use. */
function siteStats(m: DbStats, key: string): DbSiteStats {
  let s = m.sites.get(key);
  if (!s) m.sites.set(key, (s = { statements: 0, roundTrips: 0, rows: 0, ms: 0 }));
  return s;
}

/** Counts `statements` and `rows` in meter `m`, in its totals and under `key`. */
function count(m: DbStats | undefined, key: string | undefined, statements: number, rows: number): void {
  if (!m || key === undefined) return;
  m.statements += statements;
  m.rows += rows;
  const s = siteStats(m, key);
  s.statements += statements;
  s.rows += rows;
}

/** Most member sites the key of a fused wave's round trip names. */
const JOINED_SITES = 4;

/** The site a fused wave's one round trip counts under: its members' sites, sorted, joined with " + "; undefined outside a meter. */
function joinedSite(keys: readonly (string | undefined)[]): string | undefined {
  const all = [...new Set(keys.filter((k): k is string => k !== undefined))].sort();
  if (!all.length) return undefined;
  return all.length > JOINED_SITES ? `${all.slice(0, JOINED_SITES).join(" + ")} + ${all.length - JOINED_SITES} more` : all.join(" + ");
}

/**
 * A write result without an insert id: Postgres has no lastInsertRowid. Reading it throws, so code that relies on it fails
 * where it reads it instead of using 0 as a key; such statements add RETURNING.
 */
export function withoutInsertId(changes: number): RunResult {
  return Object.defineProperty({ changes }, "lastInsertRowid", {
    get(): never {
      throw new Error("lastInsertRowid is not available on Postgres: add RETURNING to the statement and read the row");
    },
  }) as RunResult;
}

/** Whether this process runs under the test runner, where a misuse throws; in production it is logged instead. */
export const testing = (): boolean => process.env.NODE_TEST_CONTEXT !== undefined;

/** The handles with a meter, a transaction or a `together` scope open, with how many: the ones an effect may concern. */
const busy = new Map<Handle, number>();
/** The same without the meters: the handles with a transaction or a `together` scope open. */
const holding = new Map<Handle, number>();
/** The statements sent to a connection and not answered yet, in this process (thread). */
let inFlight = 0;

const bump = (m: Map<Handle, number>, h: Handle, by: 1 | -1): void => {
  const n = (m.get(h) ?? 0) + by;
  if (n) m.set(h, n);
  else m.delete(h);
};

async function whileBusy<T>(h: Handle, fn: () => Promise<T>, meter = false): Promise<T> {
  bump(busy, h, 1);
  if (!meter) bump(holding, h, 1);
  try {
    return await fn();
  } finally {
    bump(busy, h, -1);
    if (!meter) bump(holding, h, -1);
  }
}

/**
 * Whether a statement of this process (thread) may be waiting for a connection or its answer: one is in flight, or a transaction
 * or a `together` scope is open. A meter alone does not count: a job's whole step runs in one, and only the statements it sends
 * keep the connection busy.
 */
export const dbBusy = (): boolean => inFlight > 0 || holding.size > 0;

/** The transaction or `together` wave open in this async context, on any handle, as text; `count` counts an effect in its meters. */
export function busyScopes(count: boolean): string | undefined {
  let scope: string | undefined;
  for (const h of busy.keys()) scope = h.effectScope(count) ?? scope;
  return scope;
}

/** The most statements one shareReads scope keeps. */
const SHARED_READS_MAX = 2000;

/**
 * Statements that write a control table: the settings, which a settings snapshot must notice whoever issues them, and both, which
 * the process's held readings of them (src/data/control/held.ts) must drop before a later read on the handle, whoever issues them.
 */
// Qualified with any schema: Kysely writes "main" as "public" on Postgres.
const CONTROL_WRITE = /^\s*(?:insert\s+into|update|delete\s+from)\s+(?:"?\w+"?\.)?"?(settings|tracked_repos)"?(?![\w.])/i;
export type ControlTable = "settings" | "tracked_repos";
const controlTableOf = (text: string): ControlTable | null => (CONTROL_WRITE.exec(text)?.[1]?.toLowerCase() as ControlTable | undefined) ?? null;
let controlWriteHook: ((db: object, table: ControlTable) => void) | null = null;
export const onControlWrite = (fn: (db: object, table: ControlTable) => void): void => { controlWriteHook = fn; };

/** Runs an `afterCommit` callback; its error is logged, since the transaction it waited for has committed. */
async function runAfterCommit(fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (e) {
    console.warn(`db: afterCommit callback failed: ${(e as Error)?.message ?? String(e)}`);
  }
}

/** Runs `afterRollback` callbacks, the last queued first, as undos are; an error is logged, since the caller has the rollback's own error. */
function runAfterRollback(fns: readonly (() => void)[]): void {
  for (const fn of [...fns].reverse()) {
    try {
      fn();
    } catch (e) {
      console.warn(`db: afterRollback callback failed: ${(e as Error)?.message ?? String(e)}`);
    }
  }
}

/** The most reads one fused statement carries: its text, and the planner's work on it, grow with each. */
const FUSED_MAX = 40;

/** The event loop's setImmediate as the module found it, so tests that mock timers do not hold waves back. */
const immediate = globalThis.setImmediate.bind(globalThis);

/** A read waiting in a `together` wave. */
interface Member {
  node: SelectQueryNode;
  c: CompiledQuery<unknown>;
  alone: boolean;
  label?: string;
  /** What observers see as its site; only taken while an observer asks for sites. */
  site?: string;
  /** Its meter's site key (DbStats.sites); undefined outside a meter. */
  key?: string;
  resolve(rows: readonly unknown[]): void;
  reject(e: unknown): void;
}

/** The reads issued in one turn on one Kysely (the handle's, or a transaction's). `done` is set once it was sent. */
interface Wave {
  k: Kysely<DB>;
  members: Member[];
  done?: Promise<void>;
}

/** A `together` scope: its waves not yet sent, per Kysely. `open` is false once its `fn` has ended. */
interface Together {
  open: boolean;
  waves: Map<Kysely<DB>, Wave>;
}

/** The cache key of a compiled query: its text and parameters. */
const readKey = (c: CompiledQuery<unknown>): string => `${c.sql}\0${JSON.stringify(c.parameters, (_, v: unknown) => (typeof v === "bigint" ? `${v}n` : v))}`;

/** `e` with its message starting with the loader's `label`; the original is its cause, and its fields (code, errcode) are kept. */
function labelled(e: unknown, label: string | undefined): unknown {
  if (!label || !(e instanceof Error)) return e;
  return Object.assign(new Error(`${label}: ${e.message}`, { cause: e }), e);
}

/** A fused member's rows: Postgres JSON gives booleans as true/false, where a plain read gives 1/0 (src/db/postgres.ts typesFor). */
function jsonRows(v: unknown): Record<string, unknown>[] {
  const rows = (typeof v === "string" ? JSON.parse(v) : (v ?? [])) as Record<string, unknown>[];
  for (const r of rows) for (const key in r) if (typeof r[key] === "boolean") r[key] = r[key] ? 1 : 0;
  return rows;
}

/** Kysely statements that write, also when they return rows. */
const WRITE_NODE = /^(?:Insert|Update|Delete|Merge)QueryNode$/;

/** Raw statement text that only reads. */
const SELECT_TEXT = /^\s*select\b/i;

/** Copies, so a caller that changes its rows does not change another's. */
const copies = (rows: readonly unknown[]): unknown[] => rows.map((r) => ({ ...(r as object) }));

export class Handle implements QueryDb {
  readonly dialect: Dialect;
  readonly sync?: DatabaseSync;
  #engine: Engine;
  readonly #als = new AsyncLocalStorage<Tx>();
  /** The reads shared in this async context (shareReads), by statement and parameters; `open` is false once its `fn` has ended, and inside fresh. */
  readonly #shared = new AsyncLocalStorage<{ open: boolean; rows: Map<string, Promise<readonly unknown[]>> }>();
  /** The `together` scope of this async context. */
  readonly #together = new AsyncLocalStorage<Together>();
  /** The meter of this async context (`meter`). */
  readonly #meters = new AsyncLocalStorage<DbStats>();
  /** The site of the statement a wave sends for several callers, for observers. */
  readonly #site = new AsyncLocalStorage<string>();
  /** Inside a meter: the site key (DbStats.sites) of the statement being sent, which its round trips count under. */
  readonly #tripSite = new AsyncLocalStorage<string>();
  readonly #observers = new Set<(e: DbEvent) => void>();
  /** Observers that asked for call sites. */
  #siteObservers = 0;
  readonly #warned = new Set<string>();
  /** The handle's one listening connection, opened at the first listen; it outlives a scope() change of engine. */
  #listener: Listener | undefined;

  constructor(make: (ctx: EngineContext) => Engine) {
    this.#engine = make({
      tx: () => this.#als.getStore(),
      observed: () => this.#observers.size > 0,
      sites: () => this.#siteObservers > 0,
      emit: (e) => this.#emit(e),
      meter: () => this.#meters.getStore(),
      meterSite: (text) => {
        const m = this.#meters.getStore();
        if (!m) return undefined;
        const tx = this.#als.getStore();
        return siteStats(m, this.#tripSite.getStore() ?? (tx?.site ? this.#txKey(tx) : textHead(text)));
      },
      site: () => this.#site.getStore(),
      withSite: (site, fn) => (site === undefined ? fn() : this.#site.run(site, fn)),
    });
    this.dialect = this.#engine.dialect;
    this.sync = this.#engine.sync;
  }

  #emit(e: DbEvent): void {
    for (const o of this.#observers) o(e);
  }

  /** A write transaction's site key (DbStats.sites): its call site, worked out once per transaction. */
  #txKey(tx: Tx): string {
    return (tx.siteKey ??= (tx.site && shortSite(callSite(tx.site))) || "a write transaction");
  }

  /** Runs `fn`, the sending of one statement, with its round trips counted under `key` (a meter's site), when given. */
  #underSite<T>(key: string | undefined, fn: () => Promise<T>): Promise<T> {
    inFlight++;
    try {
      return (key === undefined ? fn() : this.#tripSite.run(key, fn)).finally(() => { inFlight--; });
    } catch (e) {
      inFlight--;
      throw e;
    }
  }

  /** The open transaction of this async context; a closed one is a call that outlived it. */
  #current(): Tx | undefined {
    const tx = this.#als.getStore();
    if (!tx || tx.state !== "closed") return tx?.state === "open" ? tx : undefined;
    const msg = "database call after its transaction ended: a promise started inside db.write/db.read was left running";
    if (testing()) throw new Error(msg);
    const site = callSite(siteError());
    if (!this.#warned.has(site)) {
      this.#warned.add(site);
      console.warn(`db: ${msg} (${site}); it ran outside the transaction`);
    }
    return undefined;
  }

  /**
   * On SQLite, refuses a statement that may write inside `db.read` before it reaches the connection, as Postgres refuses it
   * in a read-only transaction: the snapshot may run on the writer connection (in memory, or not in WAL mode), where it
   * would write.
   */
  #refuseInRead(reads: boolean): void {
    if (this.dialect === "postgres" || reads) return;
    if (this.#current()?.mode === "read") throw new Error("a write inside db.read: a read snapshot cannot write");
  }

  get k(): Kysely<DB> {
    return this.#current()?.trx ?? this.#engine.kysely;
  }

  async get<O>(q: Compilable<O>, o?: QueryOpts): Promise<O | undefined> {
    return (await this.all(q, o))[0];
  }

  async all<O>(q: Compilable<O>, o?: QueryOpts): Promise<O[]> {
    refuseEnded();
    const c = q.compile();
    this.#refuseInRead(!WRITE_NODE.test(c.query.kind));
    const shared = this.#sharedReads();
    if (!shared || this.#current()) return [...(await this.#query(q, c, this.k, o))] as O[];
    if (c.query.kind !== "SelectQueryNode") return [...(await this.#forgetting(() => this.#query(q, c, this.k, o)))] as O[];
    const key = readKey(c);
    let read = shared.get(key);
    // A request that reads this many different statements reads the rest uncached.
    if (!read && shared.size >= SHARED_READS_MAX) return [...(await this.#query(q, c, this.k, o))] as O[];
    if (!read) {
      read = this.#query(q, c, this.#engine.kysely, o);
      shared.set(key, read);
      void read.catch(() => shared.get(key) === read && shared.delete(key));
    }
    return copies(await read) as O[];
  }

  /**
   * Runs a compiled Kysely query on `k`, counted by the meter. Inside `together` a SELECT joins the wave of `k`, and any
   * other statement sends that wave first, so the reads issued before it see the state before it.
   */
  async #query(q: Compilable<unknown>, c: CompiledQuery<unknown>, k: Kysely<DB>, o: QueryOpts | undefined): Promise<readonly unknown[]> {
    const m = this.#meters.getStore();
    const key = m && (o?.label ?? textSite(c.sql));
    count(m, key, 1, 0);
    const t = this.#together.getStore();
    let rows: readonly unknown[];
    if (t?.open && c.query.kind === "SelectQueryNode") {
      const node = (q as Partial<OperationNodeSource>).toOperationNode?.();
      rows = node?.kind === "SelectQueryNode" ? await this.#join(t, k, node as SelectQueryNode, c, o, key) : await this.#direct(c, k, o, key);
    } else {
      if (t && c.query.kind !== "SelectQueryNode") await this.#flush(k);
      rows = await this.#direct(c, k, o, key);
    }
    count(m, key, 0, rows.length);
    return rows;
  }

  async #direct(c: CompiledQuery<unknown>, k: Kysely<DB>, o: QueryOpts | undefined, key: string | undefined): Promise<readonly unknown[]> {
    try {
      return await this.#underSite(key, () => this.#execute(c, k));
    } catch (e) {
      throw labelled(e, o?.label);
    }
  }

  /** Runs `c` on `k`; a SELECT outside any transaction runs on the engine's reader where it has one. */
  async #execute(c: CompiledQuery<unknown>, k: Kysely<DB>): Promise<readonly unknown[]> {
    const read = this.#engine.read;
    if (read && k === this.#engine.kysely && c.query.kind === "SelectQueryNode") return await read(c.sql, c.parameters);
    return (await this.#onTx(k, c)).rows;
  }

  /**
   * Runs `c` on `k`. A pipelined transaction's statements go to its connection at once, past Kysely's one-at-a-time queue, so
   * the engine can send those issued together in one message (WriteOptions.pipeline).
   */
  #onTx<R>(k: Kysely<DB>, c: CompiledQuery<R>): Promise<QueryResult<R>> {
    const tx = this.#current();
    if (tx?.pipeline && tx.conn && tx.state === "open" && tx.trx === k) return tx.conn.executeQuery(c);
    return k.executeQuery(c);
  }

  /** Queues a read in the wave of `k`, which goes out at the end of this turn (or earlier, when a write flushes it). */
  #join(t: Together, k: Kysely<DB>, node: SelectQueryNode, c: CompiledQuery<unknown>, o: QueryOpts | undefined, key: string | undefined): Promise<readonly unknown[]> {
    let wave = t.waves.get(k);
    if (!wave) {
      const w: Wave = { k, members: [] };
      t.waves.set(k, w);
      immediate(() => void this.#send(t, w));
      wave = w;
    }
    // A locking read (FOR UPDATE) or an EXPLAIN cannot be a subquery.
    const alone = !!o?.alone || !!node.endModifiers?.length || !!node.explain;
    if (!alone && (this.#engine.fuse || testing())) {
      const bytes = bytesRead(node, c.sql);
      if (bytes) throw new Error(`${o?.label ? `${o.label}: ` : ""}a read of bytes (${bytes}) inside db.together must be marked \`alone\`: a fused wave would return them as hex text`);
    }
    const site = this.#siteObservers ? (o?.label ?? callSite(siteError())) : undefined;
    const members = wave.members;
    return new Promise((resolve, reject) => members.push({ node, c, alone, label: o?.label, site, key, resolve, reject }));
  }

  /** Sends `w` once; later reads in `t` on its Kysely form a new wave. Never rejects: each member gets its own outcome. */
  #send(t: Together, w: Wave): Promise<void> {
    if (t.waves.get(w.k) === w) t.waves.delete(w.k);
    return (w.done ??= this.#runWave(w));
  }

  /** Sends the wave of `k` waiting in this context's `together` scope now, and waits for it. */
  #flush(k: Kysely<DB>): Promise<void> | undefined {
    const t = this.#together.getStore();
    const w = t?.waves.get(k);
    return w && this.#send(t!, w);
  }

  async #runWave(w: Wave): Promise<void> {
    const ms = w.members;
    const sites = ms.some((m) => m.site !== undefined) ? [...new Set(ms.map((m) => m.site ?? ""))].join(" + ") : undefined;
    const go = (): Promise<void> => (this.#engine.fuse ? this.#fused(w.k, ms) : this.#inSnapshot(w.k, ms));
    try {
      await (sites === undefined ? go() : this.#site.run(sites, go));
    } catch (e) {
      // BEGIN or COMMIT failed; members already answered keep their answer.
      for (const m of ms) m.reject(e);
    }
  }

  /** Runs one read, or several identical ones as one, on `k`. */
  async #lone(k: Kysely<DB>, same: readonly Member[]): Promise<void> {
    try {
      const rows = await this.#underSite(same[0]!.key, () => this.#execute(same[0]!.c, k));
      same.forEach((m, i) => m.resolve(i ? copies(rows) : rows));
    } catch (e) {
      for (const m of same) m.reject(labelled(e, m.label));
    }
  }

  /** SQLite: the reads one after another, in one read transaction unless one is open already (or there is one read). */
  async #inSnapshot(k: Kysely<DB>, ms: readonly Member[]): Promise<void> {
    const each = async (on: Kysely<DB>): Promise<void> => {
      for (const m of ms) await this.#lone(on, [m]);
    };
    if (ms.length < 2 || k !== this.#engine.kysely) return await each(k);
    await this.#transaction("read", () => each(this.k), {});
  }

  /** Postgres: identical reads share one subquery, up to FUSED_MAX subqueries per statement; `alone` reads go by themselves. */
  async #fused(k: Kysely<DB>, ms: readonly Member[]): Promise<void> {
    const alone: Member[][] = [];
    const byKey = new Map<string, Member[]>();
    for (const m of ms) {
      if (m.alone) alone.push([m]);
      else {
        const key = readKey(m.c);
        const same = byKey.get(key);
        if (same) same.push(m);
        else byKey.set(key, [m]);
      }
    }
    const parts = [...byKey.values()];
    const sends: Promise<void>[] = alone.map((same) => this.#lone(k, same));
    for (let i = 0; i < parts.length; i += FUSED_MAX) {
      const chunk = parts.slice(i, i + FUSED_MAX);
      sends.push(chunk.length === 1 ? this.#lone(k, chunk[0]!) : this.#fuseChunk(k, chunk));
    }
    await Promise.all(sends);
  }

  async #fuseChunk(k: Kysely<DB>, chunk: readonly Member[][]): Promise<void> {
    let row: Row | undefined;
    try {
      const fused = this.#engine.fuse!(k, chunk.map((same) => same[0]!.node));
      row = (await this.#underSite(joinedSite(chunk.flatMap((same) => same.map((m) => m.key))), () => this.#onTx(k, fused))).rows[0];
    } catch (e) {
      // One statement: its error is every member's.
      for (const same of chunk) for (const m of same) m.reject(labelled(e, m.label));
      return;
    }
    chunk.forEach((same, i) => {
      const rows = jsonRows(row?.[`q${i}`]);
      same.forEach((m, j) => m.resolve(j ? copies(rows) : rows));
    });
  }

  /** The shared reads of this async context, or undefined outside shareReads or after it ended. */
  #sharedReads(): Map<string, Promise<readonly unknown[]>> | undefined {
    const s = this.#shared.getStore();
    return s?.open ? s.rows : undefined;
  }

  /**
   * Runs a write, forgetting the shared reads before and after it: a read that ran alongside may hold the rows from before.
   * Inside `together` it first sends the reads issued before it on the same connection or transaction.
   */
  async #forgetting<T>(write: () => Promise<T>): Promise<T> {
    refuseEnded();
    if (this.#together.getStore()) await this.#flush(this.#current()?.trx ?? this.#engine.kysely);
    this.#sharedReads()?.clear();
    try {
      return await write();
    } finally {
      this.#sharedReads()?.clear();
    }
  }

  /**
   * Runs statements, telling the control hook of each control table they write before and after they run (a parallel read between the
   * two must not keep the old rows), and again once the enclosing transaction ends, since a read inside it may have cached a value
   * that rolled back.
   */
  async #controlWrite<T>(texts: readonly string[], go: () => Promise<T>): Promise<T> {
    const hook = controlWriteHook;
    const tables = hook ? [...new Set(texts.map(controlTableOf).filter((t): t is ControlTable => t !== null))] : [];
    if (!hook || !tables.length) return await go();
    const tx = this.#current();
    if (tx) {
      const had = this.#controlTx.get(tx) ?? new Set<ControlTable>();
      for (const t of tables) had.add(t);
      this.#controlTx.set(tx, had);
    }
    for (const t of tables) hook(this, t);
    try {
      return await go();
    } finally {
      for (const t of tables) hook(this, t);
    }
  }

  /** Tells the control hook again of each control table `tx` wrote, as the transaction (or a savepoint of it) ends. */
  #controlTxEnded(tx: Tx): void {
    const hook = controlWriteHook;
    if (hook) for (const t of this.#controlTx.get(tx) ?? []) hook(this, t);
  }

  #controlTx = new WeakMap<Tx, Set<ControlTable>>();

  #exclusive = new Map<string, Promise<void>>();

  /** The `afterCommit` queues of committed writes that run in the background (WriteOptions.afterCommit), until they end. */
  readonly #pending = new Set<Promise<void>>();

  /**
   * Runs a committed write's queue in order without its caller waiting, outside the caller's meter, `together` and shareReads
   * scopes (the work is not the caller's). Never rejects: runAfterCommit logs each callback's error.
   */
  #background(hooks: readonly (() => void | Promise<void>)[]): void {
    const run = this.#meters.exit(() => this.#together.exit(() => this.#shared.exit(async () => {
      for (const fn of hooks) await runAfterCommit(fn);
    })));
    this.#pending.add(run);
    void run.finally(() => this.#pending.delete(run));
  }

  async settled(): Promise<void> {
    // A callback may commit a background write of its own, which adds to the set.
    while (this.#pending.size) await Promise.all([...this.#pending]);
  }

  async exclusive<T>(name: string, fn: (held: () => boolean) => Promise<T>, waitMs = 30_000): Promise<T> {
    if (this.#current()) throw new Error(`db.exclusive("${name}") inside a transaction`);
    // One holder per name in this process, then (Postgres) one across processes: a session-level lock alone would let this
    // process in twice. SQLite has no cross-process step, so a runner sharing the file is not excluded.
    const prev = this.#exclusive.get(name) ?? Promise.resolve();
    let done!: () => void;
    const tail = prev.then(() => new Promise<void>((r) => (done = r)));
    this.#exclusive.set(name, tail);
    try {
      await prev;
      const lock = await this.#engine.exclusiveLock?.(name, waitMs);
      try {
        return await fn(lock?.held ?? (() => true));
      } finally {
        await lock?.release();
      }
    } finally {
      // `done` is set once `prev` settled, which it has by now unless the wait above threw (it never rejects).
      done?.();
      if (this.#exclusive.get(name) === tail) this.#exclusive.delete(name);
    }
  }

  async fresh<T>(fn: () => Promise<T>): Promise<T> {
    if (!this.#sharedReads()) return await fn();
    return await this.#shared.run({ open: false, rows: new Map() }, fn);
  }

  async shareReads<T>(fn: () => Promise<T>): Promise<T> {
    if (this.#sharedReads()) return await fn();
    const store = { open: true, rows: new Map<string, Promise<readonly unknown[]>>() };
    try {
      return await this.#shared.run(store, fn);
    } finally {
      store.open = false;
      store.rows.clear();
    }
  }

  async together<T>(fn: () => Promise<T>): Promise<T> {
    if (this.#together.getStore()?.open) return await fn();
    const store: Together = { open: true, waves: new Map() };
    try {
      return await whileBusy(this, () => this.#together.run(store, fn));
    } finally {
      store.open = false;
    }
  }

  async meter<T>(fn: () => Promise<T>): Promise<{ value: T; stats: DbStats }> {
    const parent = this.#meters.getStore();
    const stats: DbStats = { statements: 0, roundTrips: 0, rows: 0, ms: 0, effects: 0, sites: new Map() };
    try {
      const value = await whileBusy(this, () => this.#meters.run(stats, fn), true);
      return { value, stats: { ...stats, sites: new Map([...stats.sites].map(([key, s]) => [key, { ...s }])) } };
    } finally {
      if (parent) {
        parent.statements += stats.statements;
        parent.roundTrips += stats.roundTrips;
        parent.rows += stats.rows;
        parent.ms += stats.ms;
        parent.effects += stats.effects;
        for (const [key, s] of stats.sites) {
          const p = siteStats(parent, key);
          p.statements += s.statements;
          p.roundTrips += s.roundTrips;
          p.rows += s.rows;
          p.ms += s.ms;
        }
      }
    }
  }

  afterCommit(fn: () => void | Promise<void>): void {
    const tx = this.#current();
    if (tx?.mode === "write") (tx.afterCommit ??= []).push(fn);
    else void runAfterCommit(fn);
  }

  afterRollback(fn: () => void): void {
    const tx = this.#current();
    if (tx?.mode === "write") (tx.afterRollback ??= []).push(fn);
  }

  /** For `effect()` (src/db/effects.ts): the transaction or wave open in this async context; `count` counts an effect in its meter. */
  effectScope(count: boolean): string | undefined {
    const m = this.#meters.getStore();
    if (m && count) m.effects++;
    if (this.#als.getStore()?.state === "open") return "a database transaction";
    return this.#together.getStore()?.open ? "a db.together wave" : undefined;
  }

  async run(q: Compilable<unknown>): Promise<RunResult> {
    const compiled = q.compile();
    this.#refuseInRead(compiled.query.kind === "SelectQueryNode");
    const m = this.#meters.getStore();
    const key = m && textSite(compiled.sql);
    count(m, key, 1, 0);
    const r = await this.#controlWrite([compiled.sql], () => this.#forgetting(() => this.#underSite(key, () => this.#onTx(this.k, compiled))));
    const changes = Number(r.numAffectedRows ?? 0n);
    return this.dialect === "postgres" ? withoutInsertId(changes) : { changes, lastInsertRowid: Number(r.insertId ?? 0n) };
  }

  prepare(text: string): Statement {
    const exec = async (op: Op, args: Args) => {
      refuseEnded();
      if (op === "run") this.#refuseInRead(SELECT_TEXT.test(text));
      const m = this.#meters.getStore();
      const key = m && textSite(text);
      count(m, key, 1, 0);
      const go = () => this.#underSite(key, () => this.#engine.exec(op, text, args, this.#current()));
      const r = op === "run" ? await this.#controlWrite([text], () => this.#forgetting(go)) : await go();
      if (op !== "run") count(m, key, 0, Array.isArray(r) ? r.length : r ? 1 : 0);
      return r;
    };
    async function* iterate(args: Args): AsyncGenerator<Row> {
      yield* (await exec("all", args)) as Row[];
    }
    return {
      get: (...args: Args) => exec("get", args),
      all: (...args: Args) => exec("all", args),
      run: (...args: Args) => exec("run", args),
      iterate: (...args: Args) => iterate(args),
    } as Statement;
  }

  async attempt<T>(fn: () => Promise<T>): Promise<T> {
    const tx = this.#current();
    if (this.dialect !== "postgres" || !tx) return await fn();
    tx.savepoints = (tx.savepoints ?? 0) + 1;
    const name = `attempt_${tx.savepoints}`;
    await this.#engine.script(`SAVEPOINT ${name}`, tx);
    const undos = tx.afterRollback?.length ?? 0;
    // A failure inside the savepoint aborts only what follows it: once rolled back to it, the transaction goes on as before.
    const failedBefore = tx.pipeFailure;
    let r: T;
    // A deferred write would fail at the RELEASE, past the savepoint that is to catch it: inside an attempt every write goes at once.
    tx.attempts = (tx.attempts ?? 0) + 1;
    try {
      r = await fn();
    } catch (e) {
      tx.attempts--;
      await this.#engine.script(`ROLLBACK TO SAVEPOINT ${name}; RELEASE SAVEPOINT ${name}`, tx);
      tx.pipeFailure = failedBefore;
      // What the rolled-back part queued is undone now; the transaction goes on without it.
      if (tx.afterRollback && tx.afterRollback.length > undos) runAfterRollback(tx.afterRollback.splice(undos));
      this.#controlTxEnded(tx);
      throw e;
    }
    tx.attempts--;
    await this.#engine.script(`RELEASE SAVEPOINT ${name}`, tx);
    return r;
  }

  inTransaction(mode?: Tx["mode"]): boolean {
    const tx = this.#current();
    return tx !== undefined && (mode === undefined || tx.mode === mode);
  }

  transaction(): object | undefined {
    const tx = this.#als.getStore();
    return tx?.state === "open" ? tx : undefined;
  }

  async scope(): Promise<void> {
    if (this.#als.getStore()) throw new Error("db.scope inside a transaction");
    const next = await this.#engine.scope();
    if (next === this.#engine) return;
    const old = this.#engine;
    this.#engine = next;
    await old.close();
  }

  async script(text: string): Promise<void> {
    this.#refuseInRead(SELECT_TEXT.test(text));
    const m = this.#meters.getStore();
    const key = m && textSite(text);
    count(m, key, 1, 0);
    return await this.#forgetting(() => this.#underSite(key, () => this.#engine.script(text, this.#current())));
  }

  async read<T>(fn: () => Promise<T>): Promise<T> {
    refuseEnded();
    // On SQLite in memory a wave waiting outside would wait for the snapshot's connection, which `fn` may be waiting on.
    if (this.#together.getStore()) await this.#flush(this.#current()?.trx ?? this.#engine.kysely);
    return await this.#transaction("read", fn, {});
  }

  write<T>(fn: () => Promise<T>, opts: WriteOptions = {}): Promise<T> {
    if (!opts.pipeline || this.#current() || !this.#engine.defer) return this.#forgetting(() => this.#declaredWrite(fn, { ...opts, pipeline: false }));
    // A deferred write that did not do what it predicted aborted the transaction: it runs again with every statement sent in
    // turn, which gives the answer the code would have had without the pipeline.
    return this.#forgetting(async () => {
      try {
        return await this.#declaredWrite(fn, opts);
      } catch (e) {
        if (!isDeferredMismatch(e)) throw e;
        console.warn(`db: a pipelined write ran again without its pipeline: ${e instanceof Error ? e.message : String(e)}`);
        return await this.#declaredWrite(fn, { ...opts, pipeline: false });
      }
    });
  }

  defers(): boolean {
    const tx = this.#current();
    return tx?.mode === "write" && tx.state === "open" && !!tx.pipeline && !tx.committed && !tx.attempts;
  }

  async defer(q: Compilable<unknown>, o: { onRows?: (rows: Row[]) => void } = {}): Promise<void> {
    const tx = this.#current();
    if (!tx || !this.defers() || !this.#engine.defer) throw new Error("db.defer outside a pipelined write transaction");
    // Reads waiting in a `together` wave were issued before the write: they go first, as for any write (#all).
    if (this.#together.getStore() && tx.trx) await this.#flush(tx.trx);
    const compiled = q.compile();
    // Counted under its own site, as a statement sent at once is; its rows once the message that carries it is answered.
    const m = this.#meters.getStore();
    const key = m && textSite(compiled.sql);
    count(m, key, 1, 0);
    const onRows = o.onRows;
    this.#engine.defer(compiled, tx, key === undefined ? o : { onRows: (rows) => { count(m, key, 0, rows.length); onRows?.(rows); } });
  }

  requireWriter(why: string, keys?: readonly string[]): void {
    const tx = this.#als.getStore();
    // A round's write (WriteOptions.joinWrites) holds its items' row locks only: what needs more fails it, and its items take
    // their own steps (src/item/batch.ts).
    if (tx?.mode === "write" && tx.state === "open" && tx.joinWrites) throw new Error(`db: a write that holds only row locks reached ${why}`);
    if (tx?.mode !== "write" || tx.state !== "open" || !tx.shared || (keys && domainsCover(tx.locks!, keys))) return;
    tx.restart ??= why;
    throw new RestartUnderWriter(`db: a transaction under the domains ${tx.locks!.join(", ")} reached ${why}: it runs again ${tx.noWriter ? "as a serializable write" : "under the writer lock"}`);
  }

  /**
   * A serializable transaction joining a declared write under `keys`: the domains it does not hold as session locks are
   * marked on it (Tx.rejoin), and it throws, to run again with them taken before its snapshot (src/db/write-mode.ts, joins).
   * The mark also fails the transaction at its end if the code catches the throw.
   */
  #joinDomains(tx: Tx, keys: readonly string[]): void {
    const held = new Set(domainLocks(tx.sessionLocks ?? []).map(lockId));
    const missing = domainLocks(keys).filter((l) => l.cls !== "stream" && (tx.lockedClasses?.has(l.cls) ?? true) && !held.has(lockId(l)));
    if (!missing.length) return;
    for (const l of missing) (tx.rejoin ??= new Set()).add(l.key);
    throw new RejoinDomains(missing.map((l) => l.key));
  }

  async lockStreams(keys: readonly string[]): Promise<void> {
    const locks = domainLocks(keys);
    const other = locks.find((l) => l.cls !== "stream");
    if (other) throw new Error(`db.lockStreams: "${other.key}" is not a stream (stream:<table>:<key>)`);
    if (this.dialect !== "postgres" || !locks.length) return;
    const tx = this.#current();
    if (tx?.mode !== "write") throw new Error(`db.lockStreams(${keys.join(", ")}) outside a write transaction`);
    const missing = tx.shared ? locks.filter((l) => !tx.locks!.includes(l.key)) : locks;
    if (!missing.length) return;
    // Counted under the transaction's site, as its other locks are.
    const m = this.#meters.getStore();
    const key = m && this.#txKey(tx);
    count(m, key, 1, 0);
    await this.#underSite(key, () => this.#engine.script(domainLockSql(missing).join("; "), tx));
  }

  /**
   * An outermost write that may run again: one with domains (WriteOptions.locks) after a deadlock or serialization failure
   * while it held the writer lock shared (also one a callee caught: Tx.conflict), and once more without its domains when it
   * reached state outside them (requireWriter): under the writer lock exclusive, or in `pg_write_mode` serializable as a
   * serializable write; a serializable one (any but a row, named or global write, in that mode) after a conflict, up to
   * SERIAL_TRIES tries in all. Anything else, or a nested write, goes straight to #transaction.
   */
  async #declaredWrite<T>(fn: () => Promise<T>, opts: WriteOptions): Promise<T> {
    if (opts.lock && opts.global) throw new Error("db.write: `global` goes with no `lock`");
    if (this.#current()) return await this.#transaction("write", fn, opts);
    if (opts.locks?.length && (opts.lock || opts.rows || opts.global)) throw new Error("db.write: `locks` goes with neither `lock`, `rows` nor `global`");
    if (opts.rows || opts.lock || this.dialect !== "postgres") return await this.#transaction("write", fn, opts);
    let locks = opts.locks?.length ? [...new Set(opts.locks)] : undefined;
    // Refuses a key of no known class before anything opens.
    if (locks) domainLocks(locks);
    // Its domains to take first beyond those it declares: those it joined on an earlier try, and those its call site joined
    // before. A write counts as undeclared when it declared no domains, not when it runs again without them (restart).
    let first: readonly string[] = [];
    let counted = !!locks;
    const preLocks = (t: Tx) => (): readonly string[] => {
      const site = t.site ? callSite(t.site) : "";
      if (!counted) {
        counted = true;
        noteUndeclared(site);
      }
      const known = joinedAt.get(site);
      return known ? [...new Set([...first, ...known])] : first;
    };
    for (let attempt = 1; ; attempt++) {
      let tx: Tx | undefined;
      try {
        return await this.#transaction("write", fn, { ...opts, locks }, (t) => { tx = t; t.preLocks = preLocks(t); });
      } catch (e) {
        // A join it did not hold the domains of: again, with them and those it held taken first. A join of a lock it already
        // takes first would run again the same way for ever: that is a fault, not a conflict.
        if (tx?.rejoin) {
          const site = tx.site ? callSite(tx.site) : "";
          const had = new Set(domainLocks([...first, ...(tx.sessionLocks ?? [])]).map(lockId));
          const added = domainLocks([...tx.rejoin]).filter((l) => !had.has(lockId(l)));
          if (!added.length) throw new Error(`db: a serializable write at ${site || "an unknown site"} joined the domains ${[...tx.rejoin].join(", ")}, which it already takes first`, { cause: e });
          first = [...new Set([...first, ...(tx.sessionLocks ?? []), ...added.map((l) => l.key)])];
          noteRejoin(added.every((l) => siteWide(l.key)));
          rememberJoins(site, first);
          attempt = 0;
          continue;
        }
        // The run without domains starts its tries afresh: a serializable one runs again on a conflict like any other, and
        // takes the domains it declared first, so the declared writes of those domains still wait for it.
        if (tx?.restart !== undefined) {
          noteDomainRestart();
          first = [...new Set([...first, ...(locks ?? []).filter((k) => classOf(k) !== "stream")])];
          locks = undefined;
          attempt = 0;
          continue;
        }
        // A conflict a callee caught leaves the transaction aborted, so a later statement fails with 25P02 instead.
        const conflict = isConflict(e) || tx?.conflict !== undefined;
        if (tx?.serializable && conflict) {
          if (attempt >= SERIAL_TRIES) {
            noteSerialFailure();
            throw new SerializationGaveUp(attempt, tx.conflict ?? e, callSite(siteError()));
          }
          noteSerialRetry(callSite(siteError()));
          await new Promise((r) => setTimeout(r, serialBackoffMs(attempt)));
          continue;
        }
        // Only a transaction that held the writer lock shared runs alongside others; under it exclusive nothing changes.
        if (!tx?.shared || attempt > DOMAIN_RETRIES || !conflict) throw e;
        noteDomainRetry();
        await new Promise((r) => setTimeout(r, domainBackoffMs(attempt)));
      }
    }
  }

  async #transaction<T>(mode: Tx["mode"], fn: () => Promise<T>, opts: WriteOptions, opened?: (tx: Tx) => void): Promise<T> {
    const cur = this.#current();
    if (cur) {
      if (mode === "write" && cur.mode === "read") throw new Error("db.write inside db.read: a read snapshot cannot write");
      if (opts.joinAny && !cur.serializable) opts = { ...opts, locks: undefined };
      // Taking a second lock inside a transaction could deadlock, and running under the outer lock alone would not exclude
      // the inner one's other holders. A `rows` write needs no lock but its row locks, so it joins any write transaction;
      // one with domains joins a transaction under the writer lock exclusive (declared or not), or a shared one whose domains
      // cover its own; one without domains joins any but a named or rows one (code that reaches state outside the domains
      // calls requireWriter).
      const joins = !!cur.rows && !!cur.joinWrites && !opts.lock && !opts.locks?.length && !opts.global;
      if (mode === "write" && !opts.rows && !joins && (cur.lock !== opts.lock || cur.rows)) throw new Error(`db.write under ${lockName(opts)} inside a transaction under ${lockName(cur)}`);
      // A global write needs every other write to stand still, which only the writer lock held exclusive gives.
      if (mode === "write" && opts.global && (cur.serializable || cur.shared)) throw new Error(`db.write under ${lockName(opts)} inside a transaction under ${lockName(cur)}`);
      if (mode === "write" && opts.locks?.length && cur.shared && !domainsCover(cur.locks!, opts.locks)) throw new Error(`db.write under ${lockName(opts)} inside a transaction under ${lockName(cur)}`);
      // A serializable transaction needs the domains of a declared write it joins: the declared writes run READ COMMITTED
      // under their locks, and Postgres checks only serializable transactions against each other.
      if (mode === "write" && opts.locks?.length && cur.serializable) this.#joinDomains(cur, opts.locks);
      return fn();
    }
    if (mode === "write" && opts.rows && opts.lone && this.#engine.loneRowWrite?.()) return fn();
    const site = mode === "write" ? siteError() : undefined;
    const tx: Tx = {
      mode, state: "opening", lockTimeoutMs: opts.lockTimeoutMs, lock: opts.lock, rows: opts.rows && !opts.lock,
      ...(mode === "write" && opts.rows && opts.joinWrites ? { joinWrites: true } : {}),
      ...(mode === "write" && opts.locks?.length ? { locks: opts.locks } : {}), ...(mode === "write" && opts.global ? { global: true } : {}),
      ...(site ? { site } : {}),
      ...(mode === "write" && opts.pipeline && this.#engine.defer ? { pipeline: true } : {}),
      ...(mode === "write" && opts.rows && opts.lone ? { lone: true } : {}),
    };
    opened?.(tx);
    const openedAt = performance.now();
    let lockedAt: number | undefined;
    let value: T;
    let failure: unknown;
    try {
      value = await whileBusy(this, () => this.#als.run(tx, () =>
        this.#engine.configure(this.#engine.kysely.transaction(), mode).execute(async (trx) => {
          tx.trx = trx as unknown as Kysely<DB>;
          tx.state = "open";
          // A try run again on a fresh connection (a lost first message, src/db/postgres.ts retryLost) starts from nothing: what
          // the lost try queued to undo runs now, and none of its marks carry over.
          if (tx.afterRollback?.length) runAfterRollback(tx.afterRollback.splice(0));
          tx.afterCommit = [];
          tx.conflict = tx.restart = tx.pipeFailure = undefined;
          tx.rejoin = undefined;
          tx.savepoints = tx.attempts = 0;
          tx.committed = false;
          failure = undefined;
          lockedAt = performance.now();
          try {
            const v = await fn();
            // A requireWriter throw that the code caught on the way still rolls the transaction back, and a conflict a callee
            // caught (the transaction is aborted: its COMMIT would only roll back) fails it, to run again.
            if (tx.restart !== undefined) throw new RestartUnderWriter(`db: the transaction reached ${tx.restart}: it runs again under the writer lock`);
            if (tx.rejoin) throw new RejoinDomains([...tx.rejoin]);
            if ((tx.shared || tx.serializable) && tx.conflict !== undefined) throw tx.conflict;
            // A pipelined message failed on the statement of code that caught its error: the server rolled the transaction back.
            if (tx.pipeFailure !== undefined) throw tx.pipeFailure;
            return v;
          } catch (e) {
            // A deferred write's mismatch the body caught and then failed on its own error: the write still runs again (Db.write).
            const err = tx.pipeFailure !== undefined && isDeferredMismatch(tx.pipeFailure) && !isDeferredMismatch(e) ? tx.pipeFailure : e;
            failure = err;
            throw err;
          } finally {
            tx.state = "closed";
          }
        }),
      ));
    } catch (e) {
      // A rollback that fails too (the connection is gone) replaces the error that ended the transaction; keep that one as its cause.
      if (failure !== undefined && e !== failure && e instanceof Error && e.cause === undefined) e.cause = failure;
      // Rolled back (unless a batch committed it already): undo what it queued before anything runs it again.
      if (tx.afterRollback?.length && !tx.committed) runAfterRollback(tx.afterRollback.splice(0));
      throw e;
    } finally {
      tx.state = "closed";
      this.#controlTxEnded(tx);
      // Without the engine's timing of BEGIN, the wait also counts the wait for a pooled connection.
      if (site && lockedAt !== undefined) {
        // A pipelined or lone write's BEGIN and its lock waits go out after the callback started (src/db/postgres.ts beginTransaction):
        // the wait the server measured lies inside the time since lockedAt, and is not hold time.
        const late = tx.pipeline || tx.lone ? tx.lockWaitMs ?? 0 : 0;
        this.#noteLock(tx, site, tx.lockWaitMs ?? lockedAt - openedAt, Math.max(0, performance.now() - lockedAt - late));
      }
    }
    // Committed: outside the transaction and its lock now. Only the outermost write gets here, so its mode is the transaction's.
    const hooks = tx.afterCommit ?? [];
    if (opts.afterCommit === "background") {
      if (hooks.length) this.#background(hooks);
      return value;
    }
    for (const fn of hooks) await runAfterCommit(fn);
    return value;
  }

  /** Counts a write transaction's lock wait and hold, logs a slow one with its site, and tells the observers. */
  #noteLock(tx: Tx, site: Error, waitMs: number, holdMs: number): void {
    const kind: LockKind = tx.lock ? "named" : tx.rows ? "rows" : tx.serializable ? "serializable" : tx.shared ? "shared" : "writer";
    noteWriteLock(kind, waitMs, holdMs);
    if (holdMs > SLOW_HOLD_MS || waitMs > SLOW_WAIT_MS) {
      const where = callSite(site);
      noteSlowWrite(where, holdMs, waitMs);
      const what = tx.lock ? `lock "${tx.lock}"` : tx.rows ? "row write" : tx.serializable ? "serializable write" : tx.shared ? `shared write lock (${tx.locks!.join(", ")})` : "write lock";
      console.warn(`db: ${what} waited ${Math.round(waitMs)} ms, held ${Math.round(holdMs)} ms by ${where}`);
    }
    if (this.#observers.size) this.#emit({ kind: "write-lock", holdMs, waitMs, site: this.#siteObservers ? callSite(site) : "", lock: kind });
  }

  async batch(qs: readonly Compilable<unknown>[], opts: WriteOptions & { commit?: boolean } = {}): Promise<BatchResult[]> {
    refuseEnded();
    const compiled = qs.map((q) => q.compile());
    if (!compiled.length) return [];
    // Each statement counts under its own site; the one round trip that sends them all under the first one's.
    const m = this.#meters.getStore();
    const keys = m && compiled.map((c) => textSite(c.sql));
    if (keys) for (const key of keys) count(m, key, 1, 0);
    const key = keys?.[0];
    const send = this.#engine.batch?.bind(this.#engine);
    return await this.#forgetting(() => this.#controlWrite(compiled.map((c) => c.sql), async () => {
      const cur = this.#current();
      // Inside an open transaction: #transaction checks that the locks fit, as for a nested write, and the statements join it.
      // A transaction that will roll back to run again (requireWriter, a caught conflict, a join of domains it does not hold)
      // is not committed here: #transaction ends it.
      if (cur) {
        const commit = !!opts.commit && cur.restart === undefined && cur.conflict === undefined && cur.rejoin === undefined;
        return await this.#transaction("write", async () => (send ? await this.#underSite(key, () => send(compiled, cur, { commit })) : await this.#inTurn(compiled, keys)), opts);
      }
      if (!send) return await this.write(() => this.#inTurn(compiled, keys), opts);
      return await this.#sendBatch(send, compiled, opts, key);
    }));
  }

  /** A batch's statements one after another, in the open transaction (SQLite); `keys`: their meter's sites. */
  async #inTurn(compiled: readonly CompiledQuery[], keys: readonly string[] | undefined): Promise<BatchResult[]> {
    const out: BatchResult[] = [];
    for (const [i, c] of compiled.entries()) {
      const r = await this.#underSite(keys?.[i], () => this.k.executeQuery(c));
      out.push({ rows: [...r.rows] as Row[], changes: Number(r.numAffectedRows ?? 0n) });
    }
    return out;
  }

  /**
   * A batch as a write transaction of its own, sent in one round trip; under domains or serializable, run again after a conflict
   * (as #declaredWrite). `key`: the meter's site its round trips count under.
   */
  async #sendBatch(send: NonNullable<Engine["batch"]>, compiled: readonly CompiledQuery[], opts: WriteOptions, key: string | undefined): Promise<BatchResult[]> {
    const locks = opts.locks?.length ? [...new Set(opts.locks)] : undefined;
    if (locks && (opts.lock || opts.rows || opts.global)) throw new Error("db.batch: `locks` goes with neither `lock`, `rows` nor `global`");
    // Refuses a key of no known class before anything is sent.
    if (locks) domainLocks(locks);
    const site = siteError();
    for (let attempt = 1; ; attempt++) {
      const tx: Tx = { mode: "write", state: "opening", lockTimeoutMs: opts.lockTimeoutMs, lock: opts.lock, rows: opts.rows && !opts.lock, ...(locks ? { locks } : {}), ...(opts.global ? { global: true } : {}) };
      try {
        const out = await whileBusy(this, () => this.#als.run(tx, () => this.#underSite(key, () => send(compiled, tx, { commit: true }))));
        this.#noteLock(tx, site, tx.lockWaitMs ?? 0, tx.holdMs ?? 0);
        return out;
      } catch (e) {
        const conflict = isConflict(e) || tx.conflict !== undefined;
        if (tx.serializable && conflict) {
          if (attempt >= SERIAL_TRIES) {
            noteSerialFailure();
            throw new SerializationGaveUp(attempt, e, callSite(siteError()));
          }
          noteSerialRetry(callSite(siteError()));
          await new Promise((r) => setTimeout(r, serialBackoffMs(attempt)));
          continue;
        }
        if (!tx.shared || attempt > DOMAIN_RETRIES || !conflict) throw e;
        noteDomainRetry();
        await new Promise((r) => setTimeout(r, domainBackoffMs(attempt)));
      } finally {
        tx.state = "closed";
      }
    }
  }

  observe(fn: (e: DbEvent) => void, o?: ObserveOpts): () => void {
    // A wrapper per call, so the same function observed twice counts twice and each stop removes its own.
    const f = (e: DbEvent) => fn(e);
    this.#observers.add(f);
    if (o?.sites) this.#siteObservers++;
    let on = true;
    return () => {
      if (!on) return;
      on = false;
      this.#observers.delete(f);
      if (o?.sites) this.#siteObservers--;
    };
  }

  async seqs(topics?: readonly string[]): Promise<Record<string, number>> {
    let q = this.k.selectFrom("change_seq").select(["topic", "seq"]);
    if (topics) q = q.where("topic", "in", [...topics]);
    const out: Record<string, number> = {};
    for (const r of await this.all(q)) out[r.topic] = Number(r.seq);
    return out;
  }

  async notify(channel: string, payload: string): Promise<void> {
    if (this.dialect !== "postgres") return;
    await this.prepare("SELECT pg_notify(?, ?) AS n").get(channel, payload);
  }

  listen(channel: string, fn: (payload: string | null) => void, o?: ListenOptions): Subscription | null {
    if (!this.#engine.listener) return null;
    this.#listener ??= this.#engine.listener();
    return this.#listener.listen(channel, fn, o);
  }

  async close(): Promise<void> {
    await this.settled();
    const l = this.#listener;
    this.#listener = undefined;
    await l?.close();
    await this.#engine.close();
  }
}
