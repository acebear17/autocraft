// The SQLite engine: node:sqlite's DatabaseSync behind Kysely's SqliteDialect. The handle's connection is its writer: writes
// and write transactions take it in turn, and a transaction holds it until it ends. On a WAL file, reads outside a write
// run on reader connections instead, as on a Postgres pool: they see the last commit and never wait for a write, so a
// write may await a read that another async context started (a shared cache load) without waiting for itself.
import type * as K from "kysely";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { Args, Engine, EngineContext, Op, Tx } from "./handle.ts";
import { callSite, siteError } from "./handle.ts";
import type { DB, Row, RunResult } from "./index.ts";
import { sqliteScopeSql } from "./scoped.ts";

/** Prepared statements kept per connection: preparing the same text again costs more than running it. */
const CACHE_SIZE = 1000;

type Entry = { stmt: StatementSync; reader?: boolean };

// Statements return rows as arrays, made into plain objects here: node:sqlite's own row objects have a null prototype, and
// copying them costs more than reading the rows. The names are read on every call because SQLite prepares a statement
// again after a schema change. A repeated column name keeps its last value, as in node:sqlite's objects.
const names = (stmt: StatementSync): string[] => stmt.columns().map((c) => c.name);

function rowOf(cols: string[], v: unknown[]): Row {
  const r: Row = {};
  for (let i = 0; i < cols.length; i++) r[cols[i]!] = v[i] as Row[string];
  return r;
}

/**
 * The statement layer over one DatabaseSync: an LRU of prepared statements, plain-object rows, numeric run results and
 * the query events. Both Kysely (through `prepare`, the shape SqliteDialect expects) and `db.prepare` run through it.
 */
export class SqliteAdapter {
  readonly #cache = new Map<string, Entry>();
  readonly sync: DatabaseSync;
  readonly #ctx: EngineContext;

  constructor(sync: DatabaseSync, ctx: EngineContext) {
    this.sync = sync;
    this.#ctx = ctx;
  }

  #entry(text: string): Entry {
    let e = this.#cache.get(text);
    if (e) {
      this.#cache.delete(text);
    } else {
      const stmt = this.sync.prepare(text);
      stmt.setReturnArrays(true);
      e = { stmt };
      if (this.#cache.size >= CACHE_SIZE) this.#cache.delete(this.#cache.keys().next().value!);
    }
    this.#cache.set(text, e);
    return e;
  }

  #timed<T>(text: string, f: () => T, count: (r: T) => [rows: number, bytes: number]): T {
    const m = this.#ctx.meter();
    const observed = this.#ctx.observed();
    if (!m && !observed) return f();
    const t0 = performance.now();
    const r = f();
    const ms = performance.now() - t0;
    if (m) {
      m.ms += ms;
      this.#ctx.meterSite(text)!.ms += ms;
    }
    if (!observed) return r;
    const [rows, bytes] = count(r);
    this.#ctx.emit({ kind: "query", sql: text, rows, bytes, ms, site: this.#ctx.sites() ? (this.#ctx.site() ?? callSite(siteError())) : "" });
    return r;
  }

  get(text: string, args: Args): Row | undefined {
    const stmt = this.#entry(text).stmt;
    return this.#timed(
      text,
      () => {
        const v = stmt.get(...(args as [])) as unknown as unknown[] | undefined;
        return v && rowOf(names(stmt), v);
      },
      (r) => (r ? [1, Buffer.byteLength(JSON.stringify(r))] : [0, 0]),
    );
  }

  all(text: string, args: Args): Row[] {
    const stmt = this.#entry(text).stmt;
    return this.#timed(
      text,
      () => {
        const rows = stmt.all(...(args as [])) as unknown as unknown[][];
        if (!rows.length) return [];
        const cols = names(stmt);
        return rows.map((v) => rowOf(cols, v));
      }, (r) => [r.length, Buffer.byteLength(JSON.stringify(r))]);
  }

  run(text: string, args: Args): RunResult {
    const stmt = this.#entry(text).stmt;
    return this.#timed(
      text,
      () => {
        const r = stmt.run(...(args as []));
        return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
      },
      () => [0, 0],
    );
  }

  exec(text: string): void {
    this.#timed(text, () => this.sync.exec(text), () => [0, 0]);
  }

  /** Kysely's SqliteDatabase. */
  prepare(text: string): { reader: boolean; all(p: readonly unknown[]): unknown[]; run(p: readonly unknown[]): RunResult; iterate(p: readonly unknown[]): IterableIterator<unknown> } {
    const e = this.#entry(text);
    e.reader ??= e.stmt.columns().length > 0;
    return {
      reader: e.reader,
      all: (p) => this.all(text, p as Args),
      run: (p) => this.run(text, p as Args),
      iterate: (p) => this.all(text, p as Args)[Symbol.iterator](),
    };
  }

  close(): void {
    this.#cache.clear();
    if (this.sync.isOpen) this.sync.close();
  }
}

/** A connection as the driver hands it out, over a SqliteAdapter: what Kysely's SqliteConnection (not exported) does. */
class Connection implements K.DatabaseConnection {
  readonly adapter: SqliteAdapter;

  constructor(adapter: SqliteAdapter) {
    this.adapter = adapter;
  }

  async executeQuery<R>(c: K.CompiledQuery): Promise<K.QueryResult<R>> {
    const stmt = this.adapter.prepare(c.sql);
    if (stmt.reader) return { rows: stmt.all(c.parameters) as R[] };
    const r = stmt.run(c.parameters);
    return { rows: [], numAffectedRows: BigInt(r.changes), insertId: BigInt(r.lastInsertRowid) };
  }

  async *streamQuery<R>(c: K.CompiledQuery): AsyncIterableIterator<K.QueryResult<R>> {
    if (c.query.kind !== "SelectQueryNode") throw new Error("Sqlite driver only supports streaming of select queries");
    for (const row of this.adapter.prepare(c.sql).iterate(c.parameters)) yield { rows: [row as R] };
  }
}

/** Idle snapshot readers kept open. */
const IDLE_READERS = 4;

/** The most read snapshots open at once on reader connections; more wait for one to end. */
const MAX_SNAPSHOTS = 16;

/** A raw statement that only reads, which may run on a reader connection (read-only, so a misjudged write fails there). */
const READ_ONLY = /^\s*select\b/i;

interface ReaderPool {
  /** Runs a read outside any transaction on the plain reader, which never opens one, so it never waits. */
  read<T>(f: (a: SqliteAdapter) => T): T;
  /** A reader for a read snapshot, of its own until `give`. */
  take(): Promise<Connection>;
  give(c: Connection): void;
  /** Applies the scope's TEMP views to every reader, those in an open snapshot too, and to every reader opened later. */
  scope(sql: string): void;
  close(): void;
}

/**
 * Read-only connections to `sync`'s file. None for a database in memory, which another connection cannot open, or one
 * not in WAL mode, where a reader holding a snapshot would make the writer's COMMIT wait synchronously. The pool closes
 * with the engine, or at its first use after `sync` was closed.
 */
function readerPool(sync: DatabaseSync, ctx: EngineContext): ReaderPool | undefined {
  const path = sync.location();
  if (!path) return undefined;
  const mode = (sync.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode;
  if (mode.toLowerCase() !== "wal") return undefined;
  const timeout = (sync.prepare("PRAGMA busy_timeout").get() as { timeout: number }).timeout;
  let plain: Connection | undefined;
  /** Every snapshot reader open, idle or handed out. */
  const live = new Set<Connection>();
  const idle: Connection[] = [];
  const waiting: { resolve(c: Connection): void; reject(e: unknown): void }[] = [];
  let scopeSql: string | undefined;
  let closed = false;

  const notOpen = () => new Error("database is not open");
  const close = (): void => {
    closed = true;
    for (const c of idle.splice(0)) {
      live.delete(c);
      c.adapter.close();
    }
    plain?.adapter.close();
    plain = undefined;
    for (const w of waiting.splice(0)) w.reject(notOpen());
  };
  const check = (): void => {
    if (closed) throw notOpen();
    if (!sync.isOpen) {
      close();
      throw notOpen();
    }
  };
  const open = (): Connection => {
    check();
    const c = new Connection(new SqliteAdapter(new DatabaseSync(path, { readOnly: true, timeout }), ctx));
    try {
      if (scopeSql !== undefined) c.adapter.exec(scopeSql);
    } catch (e) {
      c.adapter.close();
      throw e;
    }
    return c;
  };
  const fresh = (): Connection => {
    const c = open();
    live.add(c);
    return c;
  };

  return {
    read(f) {
      check();
      plain ??= open();
      return f(plain.adapter);
    },
    async take() {
      check();
      const c = idle.pop();
      if (c) return c;
      if (live.size < MAX_SNAPSHOTS) return fresh();
      return await new Promise<Connection>((resolve, reject) => waiting.push({ resolve, reject }));
    },
    give(c) {
      if (closed || !sync.isOpen || c.adapter.sync.isTransaction) {
        live.delete(c);
        c.adapter.close();
        if (!closed && !sync.isOpen) close();
        const w = closed ? undefined : waiting.shift();
        if (w) {
          try {
            w.resolve(fresh());
          } catch (e) {
            w.reject(e);
          }
        }
        return;
      }
      const w = waiting.shift();
      if (w) w.resolve(c);
      else if (idle.length < IDLE_READERS) idle.push(c);
      else {
        live.delete(c);
        c.adapter.close();
      }
    },
    scope(sql) {
      scopeSql = sql;
      for (const c of [...(plain ? [plain] : []), ...live]) c.adapter.exec(sql);
    },
    close,
  };
}

/** An engine over `sync`. `k` is the kysely module, loaded by src/db/open.ts. */
export function sqliteEngine(k: typeof K, sync: DatabaseSync, ctx: EngineContext): Engine {
  const adapter = new SqliteAdapter(sync, ctx);
  const writer = new Connection(adapter);
  const readers = readerPool(sync, ctx);
  const raw = (text: string) => k.CompiledQuery.raw(text);

  // The writer is handed out in turn: each holder releases it before the next one gets it.
  let writerTail: Promise<void> = Promise.resolve();
  let releaseWriter: (() => void) | undefined;
  const takeWriter = async (): Promise<Connection> => {
    const prev = writerTail;
    let release!: () => void;
    writerTail = new Promise((r) => (release = r));
    await prev;
    releaseWriter = release;
    return writer;
  };

  class Driver extends k.SqliteDriver {
    // A read snapshot that is opening takes a reader of its own; everything else takes the writer.
    override async acquireConnection(): Promise<K.DatabaseConnection> {
      const tx = ctx.tx();
      if (readers && tx?.mode === "read" && tx.state === "opening") return await readers.take();
      return await takeWriter();
    }

    // Kysely's runtime driver passes the connection; the base class's signature leaves it out.
    override async releaseConnection(conn?: K.DatabaseConnection): Promise<void> {
      if (conn !== writer) return readers?.give(conn as Connection);
      const release = releaseWriter;
      releaseWriter = undefined;
      release?.();
    }

    // Write transactions take the write lock at BEGIN (IMMEDIATE), so a transaction never fails half-way on a lock it
    // could not upgrade to. A read snapshot is a deferred BEGIN.
    override async beginTransaction(conn: K.DatabaseConnection, settings?: K.TransactionSettings): Promise<void> {
      const tx = ctx.tx();
      if (tx) tx.conn = conn;
      if (settings?.accessMode === "read only") return void (await conn.executeQuery(raw("BEGIN")));
      const wait = tx?.lockTimeoutMs;
      if (wait === undefined) return void (await conn.executeQuery(raw("BEGIN IMMEDIATE")));
      const prev = (sync.prepare("PRAGMA busy_timeout").get() as { timeout: number }).timeout;
      sync.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(wait))}`);
      try {
        await conn.executeQuery(raw("BEGIN IMMEDIATE"));
      } finally {
        sync.exec(`PRAGMA busy_timeout = ${prev}`);
      }
    }

    // SQLite rolls a transaction back by itself after some errors; a second ROLLBACK would hide the first error.
    override async rollbackTransaction(conn: K.DatabaseConnection): Promise<void> {
      if ((conn as Connection).adapter.sync.isTransaction) await conn.executeQuery(raw("ROLLBACK"));
    }

    override async destroy(): Promise<void> {
      readers?.close();
      await super.destroy();
    }
  }

  // Kysely puts a mutex of its own around a single-connection driver; this one hands out the writer in turn itself.
  class Adapter extends k.SqliteAdapter {
    override get supportsMultipleConnections(): boolean {
      return true;
    }
  }

  class Dialect extends k.SqliteDialect {
    override createDriver(): K.Driver {
      return new Driver({ database: adapter });
    }

    override createAdapter(): K.DialectAdapter {
      return new Adapter();
    }
  }

  const kysely = new k.Kysely<DB>({ dialect: new Dialect({ database: adapter }) });
  // Inside a transaction a statement runs at once on the connection the transaction holds; outside one a read runs at
  // once on a reader, and anything else takes the writer first, and so waits for an open write transaction to end.
  const held = <T>(tx: Tx | undefined, f: (a: SqliteAdapter) => T): Promise<T> => (tx ? (async () => f((tx.conn as Connection | undefined)?.adapter ?? adapter))() : kysely.getExecutor().provideConnection(async () => f(adapter)));
  const engine: Engine = {
    dialect: "sqlite",
    kysely,
    sync,
    exec: async (op: Op, text: string, args: Args, tx: Tx | undefined) => {
      if (!tx && readers && op !== "run" && READ_ONLY.test(text)) return readers.read((a) => a[op](text, args));
      return await held(tx, (a) => a[op](text, args));
    },
    script: (text, tx) => held(tx, (a) => a.exec(text)),
    ...(readers && { read: async (text: string, args: readonly unknown[]) => readers.read((a) => a.all(text, args as Args)) }),
    scope: async () => {
      const text = sqliteScopeSql();
      await held(undefined, (a) => a.exec(text));
      readers?.scope(text);
      return engine;
    },
    configure: (b, mode) => (mode === "read" ? b.setAccessMode("read only") : b),
    // A write statement takes the one writer itself.
    loneRowWrite: () => true,
    close: async () => {
      await kysely.destroy();
      adapter.close();
    },
  };
  return engine;
}
