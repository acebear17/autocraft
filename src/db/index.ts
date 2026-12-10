/**
 * The database handle that SQLite and Postgres both sit behind. Types only: values come from `./open.ts`, which is the one
 * module that loads the `kysely` and `pg` packages (with a dynamic import, so the build worker runs without them).
 *
 * How callers get a handle:
 * - `await openDb()`: the process's handle on the configured database, memoized; `closeDb()` at exit. The database is
 *   `AUTOCRAFT_DB_URL` (a postgres:// URL) or else `AUTOCRAFT_DB` (a SQLite file); see `dbTarget()`.
 * - `await connectDb(target, { busyTimeoutMs, role })`: a handle of its own (tests, the dashboard's second handle, worker
 *   threads). `target` is a SQLite path or a postgres:// URL.
 * - `await dbFor(sync)`: the handle over a `DatabaseSync` that `connect()` (src/db.ts) returned, memoized per connection.
 *
 * A `Db` carries transactions, waves, locks and notifications and has no query methods: the statements live in the data
 * modules (src/data/**) and in infrastructure (src/db/**), which take the query surface of a handle with `queryDb`
 * (src/db/query-db.ts; test/data-layer.test.ts keeps it there).
 *
 * Transactions are routed through AsyncLocalStorage: every call made inside `db.write(fn)` / `db.read(fn)`, at any depth
 * of awaits, runs in that transaction.
 */
import type { SQLInputValue, SQLOutputValue } from "node:sqlite";
import type { LockKind } from "./lock-stats.ts";

export type Dialect = "sqlite" | "postgres";

/** What a process (or worker thread) uses its handle for; on Postgres it sets the connection pool size. */
export type DbRole = "dashboard" | "dashboard-remote" | "runner" | "worker" | "jobworker" | "job" | "planner" | "periodic" | "cli";

/** The table types Kysely queries are checked against, generated from the migrated schema (scripts/gen-db-types.ts). */
export type { DB } from "./types.ts";

export type Value = SQLOutputValue;
export type Row = Record<string, Value>;
export type Param = SQLInputValue;
export type NamedParams = Record<string, Param>;

/** What a write statement did. Numbers on both backends. */
export interface RunResult {
  changes: number;
  lastInsertRowid: number;
}

/** What one statement of `batch` (src/db/query-db.ts) returned: its rows, and the rows an INSERT, UPDATE or DELETE changed. */
export interface BatchResult {
  rows: Row[];
  changes: number;
}

/** A statement from `db.prepare(text)`: node:sqlite's API, async. Rows are plain objects. */
export interface Statement {
  get<T = Row>(...params: Param[]): Promise<T | undefined>;
  get<T = Row>(named: NamedParams, ...params: Param[]): Promise<T | undefined>;
  all<T = Row>(...params: Param[]): Promise<T[]>;
  all<T = Row>(named: NamedParams, ...params: Param[]): Promise<T[]>;
  run(...params: Param[]): Promise<RunResult>;
  run(named: NamedParams, ...params: Param[]): Promise<RunResult>;
  /** Rows one at a time. The result is read whole first, so the loop body may use the database freely. */
  iterate<T = Row>(...params: Param[]): AsyncIterableIterator<T>;
  iterate<T = Row>(named: NamedParams, ...params: Param[]): AsyncIterableIterator<T>;
}

export interface WriteOptions {
  /** How long to wait for the write lock before failing with a lock timeout. Defaults to the handle's busy timeout. */
  lockTimeoutMs?: number;
  /**
   * Postgres: a named lock the transaction takes in place of the one writer lock, so it runs alongside other writes and
   * waits only for transactions under the same name. For a transaction whose read-then-write concerns only rows that
   * writes under this name change, its other writes being compare-and-set. A write inside an open transaction must name
   * the same lock. SQLite runs every write alone and ignores it.
   */
  lock?: string;
  /**
   * Postgres: the writer-lock domains (src/db/domains.ts) the transaction's reads and writes stay inside, such as
   * `item:<repo>#<n>`. While the setting `writer_lock_domains` enables every class named, it takes the writer lock shared
   * and each domain's lock exclusive, so it waits only for transactions of the same domains and for undeclared ones;
   * otherwise it takes the writer lock exclusive. It is run again, up to 3 more times, after a deadlock or serialization
   * failure, so `fn` must be safe to run again (effects outside it, as everywhere). Code that reaches state outside the
   * domains calls Db.requireWriter. A nested write with `locks` must name domains of the open transaction (or join one
   * under the writer lock exclusive); a nested write without them joins. In `pg_write_mode` serializable it runs READ
   * COMMITTED under its domains' locks alone while every class named is enabled, else SERIALIZABLE; a serializable
   * transaction it joins takes its domains (src/db/write-mode.ts). SQLite ignores it.
   */
  locks?: readonly string[];
  /**
   * With `locks`, inside an open write transaction: the domains bind only a serializable transaction, which takes them as
   * it joins; any other joins as a write without `locks` does. For writes whose rows change by compare-and-set either way,
   * so the open transaction's own lock decides what they wait for. Outermost it changes nothing.
   */
  joinAny?: boolean;
  /**
   * Postgres: the transaction takes no writer lock, only its row locks (and a fenced process's fence check), so it waits
   * only for transactions that hold the same rows. For writes whose correctness needs no other row: a single-row
   * compare-and-set, an upsert of values computed beforehand, or an append whose order one writer keeps. A write that
   * locks several rows can deadlock with another transaction that locks them in another order, which Postgres ends by
   * failing one of the two; callers run such writes through retryRows (src/db/rows.ts). With the setting `row_writes`
   * stored as "off" it takes the writer lock as before (a lone statement on a rowWrites handle, `lone`, still takes none).
   * Joins any open write transaction; a write without `rows` inside a `rows` transaction throws. SQLite ignores it.
   */
  rows?: boolean;
  /**
   * With `rows`: a write without options inside it joins it, as a row write, instead of throwing. For a transaction whose every
   * write is a compare-and-set, a move guarded by its from-state or an append, with the rows it depends on locked first (the
   * reducer's round, src/item/batch.ts).
   */
  joinWrites?: boolean;
  /**
   * With `rows`: `fn` sends one statement. Where a write statement outside a transaction takes no writer lock anyway
   * (SQLite, and a rowWrites handle without a fence) it runs as that statement alone, with no transaction around it. Elsewhere on
   * Postgres a write statement sent first goes out in one round trip with the transaction's BEGIN and COMMIT, unless its
   * parameters cannot be inlined into the text (a Date): then the BEGIN goes alone and the statement after it.
   */
  lone?: boolean;
  /**
   * Postgres: the transaction pipelines its statements. Its BEGIN goes out with its first statement; statements issued without
   * awaiting each other go out in one message, a locking read before the plain reads issued with it; and the writes data
   * functions defer (QueryDb.defer) return their predicted result at once and go out with the next message, after the
   * statements already gathered for it, or with the COMMIT. A deferred write that does not do what it predicted fails the transaction, and Db.write runs it again once
   * without the pipeline. Inside an open transaction it changes nothing. SQLite ignores it.
   */
  pipeline?: boolean;
  /**
   * When the outermost write's `afterCommit` callbacks run. "await" (the default): in order, before `db.write` returns.
   * "background": `db.write` returns once committed, and the callbacks run in order after it, tracked by the handle
   * (`settled`, and `close` waits for them). For a person's command, whose answer must not wait on the re-checks and other
   * work its commit started. A nested write keeps the outer transaction's mode.
   */
  afterCommit?: "await" | "background";
  /**
   * Postgres: a truly global write, which no other write may run beside (the leader takeover): READ COMMITTED under the
   * writer lock exclusive in either `pg_write_mode` (src/db/write-mode.ts), with the gate taken EXCLUSIVE, so it waits for
   * every serializable and lock-mode write under way and they wait for it. Row writes and named-lock writes still run
   * beside it, as beside any exclusive write. Inside an open transaction it joins only one under the writer lock
   * exclusive. SQLite ignores it.
   */
  global?: boolean;
}

/** One event for `db.observe`. */
export type DbEvent =
  /** One round trip: a statement, a script, BEGIN or COMMIT. `bytes` is the size of the result rows as JSON. */
  | { kind: "query"; sql: string; rows: number; bytes: number; ms: number; site: string }
  /** A write transaction ended; `holdMs` is how long it held the write lock, `waitMs` how long it waited for it. */
  | { kind: "write-lock"; holdMs: number; waitMs: number; site: string; lock: LockKind };

/** Options of `db.observe`. */
export interface ObserveOpts {
  /**
   * Fill each event's `site` with the code that made the call (its label, or a stack frame). A stack capture per statement is
   * costly, so it is taken only while an observer asks for it; otherwise `site` is empty.
   */
  sites?: boolean;
}

/** Options of a QueryDb read. */
export interface QueryOpts {
  /**
   * Runs the statement on its own inside `together`, never fused into a wave: for loaders of blobs (`bytea` comes back
   * from JSON as hex text), of more than about 10,000 rows, of ids above 2^53, or that can be slow (embedding scans).
   */
  alone?: boolean;
  /** The loader's name: an error of the statement starts with it, and observers see it as the site of a fused statement. */
  label?: string;
}

/** What `db.meter` counted at one call site (DbStats.sites). */
export interface DbSiteStats {
  statements: number;
  roundTrips: number;
  rows: number;
  ms: number;
}

/** What `db.meter` counted. */
export interface DbStats {
  /** Logical statements: each Kysely query, raw statement and script, and each member of a fused wave. BEGIN and COMMIT are not statements. */
  statements: number;
  /** Postgres round trips (every query sent, BEGIN, locks and COMMIT included); 0 on SQLite, which runs in-process. */
  roundTrips: number;
  /** Rows the statements returned (a fused wave counts its members' rows). */
  rows: number;
  /** Time spent in the database: Postgres round trips, SQLite statements. */
  ms: number;
  /** External effects (`effect()` in src/db/effects.ts): GitHub calls, model calls, build launches. */
  effects: number;
  /**
   * The statements, round trips, rows and time above per call site; over all sites they add up to the totals. A statement's
   * site is its loader's label, or the code that first sent its text in this process (one stack is captured per new text, at
   * most a few thousand texts; past that a text's first characters). A text is known by its first 1,000 characters, so longer
   * texts that share them count under one site. A write transaction's BEGIN, locks and COMMIT count under the write's call
   * site; a read snapshot's under their text; the one round trip of a batch sent as one, BEGIN and COMMIT included, under its
   * first statement's site; a fused wave's one round trip under its members' sites, sorted and joined with " + ". A pipelined
   * write's message (WriteOptions.pipeline) counts each statement it carries, deferred ones included, under that statement's
   * site, and its one round trip under the site of the statement whose issue sent it (BEGIN included), or under the write's
   * call site for the message its COMMIT ends; a lone write's one message (WriteOptions.lone) under its statement's site.
   */
  sites: Map<string, DbSiteStats>;
}

export interface ListenOptions {
  /** The subscription does not keep the process alive: a cache that drops entries on a notification, not a wait for one. */
  background?: boolean;
  /** Called with the new value each time the subscription's `listening()` changes. */
  onListening?: (on: boolean) => void;
}

/** One `Db.listen` registration. */
export interface Subscription {
  /** Whether the channel's notifications arrive now. */
  listening(): boolean;
  off(): void;
}

export interface Db {
  readonly dialect: Dialect;
  /**
   * Runs `fn` with its Kysely SELECTs outside a transaction shared: one with the same text and parameters as an earlier
   * one in this async context gets that read's rows (fresh copies) instead of another round trip. A write through the
   * handle in the context, and the end of `fn`, forget them. For read-only requests, whose parts read the same rows.
   */
  shareReads<T>(fn: () => Promise<T>): Promise<T>;
  /** Runs `fn` with every read going to the database, inside shareReads too: for code that reads until a row changes. */
  fresh<T>(fn: () => Promise<T>): Promise<T>;
  /**
   * Runs `fn` while holding the lock `name`, which excludes only other holders of the same name. Postgres: every process,
   * through a session advisory lock on a connection of its own. SQLite: this process only, so a dashboard and a runner
   * sharing one file are not excluded from each other. It holds no writer lock, so `fn` may wait on the network; its own
   * reads and writes run as usual. `held()` turns false once the lock's connection failed: another process may then hold
   * it too, so `fn` should read again before a final decision. Not inside a transaction.
   */
  exclusive<T>(name: string, fn: (held: () => boolean) => Promise<T>, waitMs?: number): Promise<T>;
  /**
   * Runs `fn` in one read snapshot (SQLite BEGIN; Postgres REPEATABLE READ READ ONLY). Inside an open transaction it
   * joins that one.
   */
  read<T>(fn: () => Promise<T>): Promise<T>;
  /**
   * Runs `fn` in one write transaction (SQLite BEGIN IMMEDIATE; Postgres READ COMMITTED with the global writer lock, or the lock `opts` names),
   * committed when `fn` resolves and rolled back when it throws. Inside an open write transaction it joins that one;
   * inside a read snapshot it throws. Retries itself only with `opts.locks` (a deadlock or serialization failure).
   */
  write<T>(fn: () => Promise<T>, opts?: WriteOptions): Promise<T>;
  /**
   * For code that reads or writes state outside the domains of the open transaction (WriteOptions.locks): when that
   * transaction holds the writer lock shared, it throws, and the outermost db.write rolls back and runs `fn` again under the
   * writer lock exclusive (also when the throw was caught on the way). Does nothing anywhere else. `why` names the state.
   * With `keys`, only when the transaction's domains do not cover them.
   */
  requireWriter(why: string, keys?: readonly string[]): void;
  /**
   * Postgres: takes the insert locks of streams (`stream:<table>:<key>`, src/db/domains.ts streamDomain) until the open
   * write transaction ends, in the domains' one order. A transaction that inserts into a stream takes its lock before the
   * insert, so the stream's inserts commit in the order of their ids and a reader that pages it by `id > cursor` skips none.
   * Taken whatever `writer_lock_domains` says: the inserts they order are row writes (WriteOptions.rows), which run alongside
   * each other and alongside every transaction under the writer lock. A transaction that declared a key (WriteOptions.locks)
   * took it at BEGIN; any other takes it here, after its other locks, as the stream class is the last in the order. Throws
   * outside a write transaction (a lock would end with its one statement). SQLite writes one at a time and ignores it.
   */
  lockStreams(keys: readonly string[]): Promise<void>;
  /**
   * Runs `fn` with its Kysely SELECTs gathered into waves: the ones issued in the same event-loop turn go out together.
   * Postgres sends a wave as one statement, which reads one snapshot (each read a JSON array column of it; top-level
   * booleans come back as 1/0 as on the plain path); past 40 reads, and for `alone` reads, it sends more statements at
   * once, each its own snapshot outside a transaction. SQLite runs a wave's reads one after another in one read
   * transaction. Load with `Promise.all` inside it: each `await` on an earlier result starts another wave. Works
   * inside `read` and `write` (the wave runs in the transaction). A write inside `fn` first sends the reads issued before
   * it, then runs at once, so they see the state before it. A failed fused statement fails every read in it. Reads that
   * shareReads already holds are served from it and join no wave.
   */
  together<T>(fn: () => Promise<T>): Promise<T>;
  /**
   * Runs `fn` and counts what it did in the database (statements, round trips, rows, time) and its external effects, in
   * this async context at any depth of awaits. A meter inside another adds its counts to the outer one when it ends.
   */
  meter<T>(fn: () => Promise<T>): Promise<{ value: T; stats: DbStats }>;
  /**
   * Inside a write transaction (a joined nested write included): queues `fn` to run once that transaction has committed,
   * in the order queued, before `db.write` returns (after it, with WriteOptions.afterCommit "background"); a rollback drops
   * the queue, also that of a serializable try that runs again (src/db/write-mode.ts), whose next try queues its own.
   * Anywhere else it runs `fn` at once,
   * synchronously. An error from `fn`, thrown or rejected, is logged and never reaches the caller.
   */
  afterCommit(fn: () => void | Promise<void>): void;
  /** Resolves once every `afterCommit` callback left running after its write returned (WriteOptions.afterCommit "background") has ended. */
  settled(): Promise<void>;
  /**
   * Inside a write transaction (a joined nested write included): queues `fn`, an undo of something done in this process's
   * memory alongside the transaction, to run if it rolls back, synchronously before `db.write` throws, so also before a try
   * that runs it again; on Postgres also when an `attempt` it was queued in rolls back to its savepoint. Undos run the last
   * queued first; a commit drops them. Anywhere else it does nothing: there is no transaction to roll back. An error from
   * `fn` is logged and never reaches the caller.
   */
  afterRollback(fn: () => void): void;
  /** Whether a transaction is open in the current async context; with `mode`, one of that kind (a read snapshot or a write). */
  inTransaction(mode?: "read" | "write"): boolean;
  /** Whether the open transaction is a pipelined write (WriteOptions.pipeline) on Postgres: writes may be deferred, and reads issued together go in one message. */
  defers(): boolean;
  /** The open transaction of the current async context, as a key for what belongs to it alone; undefined outside one. */
  transaction(): object | undefined;
  /**
   * Makes this handle see tracked repos only: views filtered to tracked_repos shadow the mirror and work tables
   * (src/db/scoped.ts), and writes to those tables name them with `main.`. On SQLite they are TEMP views on the
   * connection; on Postgres the handle moves to connections whose search path puts the views first. Call it right after
   * opening, outside any transaction.
   */
  scope(): Promise<void>;
  /**
   * Postgres: NOTIFY `channel` with `payload` for every process listening; inside a write transaction it is sent when the
   * transaction commits. SQLite: nothing, since its processes poll.
   */
  notify(channel: string, payload: string): Promise<void>;
  /**
   * The change counters (src/db/live.ts) of `topics`, or of every topic. One statement; inside `together` it joins the wave.
   * A topic with no row has no entry.
   */
  seqs(topics?: readonly string[]): Promise<Record<string, number>>;
  /**
   * Postgres: calls `fn` with the payload of each notification on `channel` until `off()`, on the handle's one listening
   * connection, which opens in the background; with null after that connection was lost and opened again, when some may
   * have been missed. `listening()` is false until the LISTEN is in effect and while the connection is down: poll at the
   * short interval then. A notification is a hint to look again, never the data. SQLite: null, and the caller polls.
   * The connection keeps the process alive while a subscription that is not `background` (a cache's invalidation) is on.
   */
  listen(channel: string, fn: (payload: string | null) => void, o?: ListenOptions): Subscription | null;
  /** Calls `fn` for every round trip and write-lock release; returns the function that stops it. */
  observe(fn: (e: DbEvent) => void, o?: ObserveOpts): () => void;
  /** Waits for the `afterCommit` callbacks still running in the background (`settled`), then closes the connections. */
  close(): Promise<void>;
}
