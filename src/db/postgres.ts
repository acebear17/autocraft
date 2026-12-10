// The Postgres engine: Kysely's PostgresDialect on a pg.Pool. No session state beyond the fixed settings every connection
// SETs once when it opens (setSession): settings a transaction needs are SET LOCAL,
// locks are transaction-scoped advisory locks, statements are unnamed (no server-side prepared statements). LISTEN runs
// only on a handle's one dedicated listening connection (pgListener), never on the pool.
// Values come back in node:sqlite's shapes (see `types`), so a query returns the same rows on both backends.
import type * as K from "kysely";
import type * as Pg from "pg";
import type { Args, Engine, EngineContext, Listener, Op, Tx } from "./handle.ts";
import { callSite, siteError, withoutInsertId } from "./handle.ts";
import type { BatchResult, DB, DbRole, Row } from "./index.ts";
import { bindParams, parseParams, rewriteForPostgres, rewriteScriptForPostgres, type ParsedParams } from "./params.ts";
import { plainSchema, SCOPED_SCHEMA } from "./scoped.ts";
import { fenceSql, jobFenceSessionSql } from "./fence.ts";
import { CHANNEL, listensViaParent, parentListener } from "./ipc-listener.ts";
import { DOMAINS_SETTING, DOMAINS_TTL_MS, classOf, domainLockSql, domainLocks, domainSessionLockSql, domainSettingGeneration, parseDomainClasses, type DomainClass } from "./domains.ts";
import { AnswerTimeout, ConnectionLost, DEFERRED_MARK, DeferredMismatch, isConflict, isConnectionLost, lostAfterWaiting, neverSent } from "./errors.ts";
import { noteSerialFailure, noteSerialRetry } from "./lock-stats.ts";
import { defaultWriteMode, gateSql, parseWriteMode, SERIAL_TRIES, serialBackoffMs, SerializationGaveUp, WRITE_GATE, WRITE_MODE_SETTING, type WriteMode } from "./write-mode.ts";
import { COLUMNS } from "./types.ts";
import { rootSection } from "../loop-sections.ts";

/**
 * Connections per process role. Each process that listens holds one more outside its pool, except the runner's worker and job
 * processes, which listen through the runner (src/db/ipc-listener.ts). Jobs run in the runner's worker pool (src/runner/pool.ts)
 * hold no connection of their own: W workers x 8 pool, plus up to EXCLUSIVE_AT_ONCE lock connections each, within the runner's
 * worker budget (src/runner/pool.ts poolSize, AUTOCRAFT_DB_CONNECTIONS_RUNNER), flat in the number of jobs. A job in a process of its own (`runner_pool_steps` leaves its step out) holds 1.
 * A job worker (`jobworker`, src/jobworker/main.ts) runs its jobs in its own process: 8 pool, its one listening connection and up
 * to EXCLUSIVE_AT_ONCE lock connections, so the connections grow with the workers, not with the jobs they run.
 * The dashboard 8 + 4 + 2 listeners, runner 4 + 1, planner 2 and periodic 2 + 1 come to about 24 per replica.
 */
export const POOL_MAX: Record<DbRole, number> = { dashboard: 8, "dashboard-remote": 4, runner: 4, worker: 8, jobworker: 8, job: 1, planner: 2, periodic: 2, cli: 1 };
/** Db.exclusive lock connections a worker or job worker process holds at once (each lock takes a connection of its own): later ones wait their turn. */
export const EXCLUSIVE_AT_ONCE = 2;

/** Up to `n` holders at once: `take` waits up to `ms` for a turn and returns what gives it back (once). */
class Turns {
  #free: number;
  readonly #waiting: (() => void)[] = [];
  constructor(n: number) {
    this.#free = n;
  }

  async take(ms: number): Promise<() => void> {
    if (this.#free > 0) this.#free--;
    else {
      await new Promise<void>((resolve, reject) => {
        const go = (): void => { clearTimeout(timer); resolve(); };
        const timer = setTimeout(() => {
          const i = this.#waiting.indexOf(go);
          if (i >= 0) this.#waiting.splice(i, 1);
          reject(new Error(`no lock connection free within ${Math.round(ms)} ms`));
        }, Math.max(1, ms));
        this.#waiting.push(go);
      });
    }
    let given = false;
    return () => {
      if (given) return;
      given = true;
      const next = this.#waiting.shift();
      if (next) next();
      else this.#free++;
    };
  }
}

/** This process's turns for Db.exclusive lock connections (a worker process's alone are capped). */
const lockTurns = new Turns(EXCLUSIVE_AT_ONCE);

/** Key of the one writer lock every write takes (a write transaction, or a write statement outside one), so writes run one at a time as on SQLite. */
export const WRITER_LOCK = 0x61637772; // "acwr"
/** First key of the named locks (WriteOptions.lock), taken as two 32-bit keys: a space apart from the single-key writer and migration locks. */
const NAMED_LOCKS = 0x61636e6c; // "acnl"
/** Takes the writer lock while the setting `row_writes` is "off": the switch back of the writes that skip it. */
const ROWS_GATE = `DO $rows$BEGIN IF EXISTS (SELECT 1 FROM settings WHERE key = 'row_writes' AND value = 'off') THEN PERFORM pg_advisory_xact_lock(${WRITER_LOCK}); END IF; END$rows$`;
/** First key of the session locks of Db.exclusive, taken on a connection of their own. */
const EXCLUSIVE_LOCKS = 0x61636578; // "acex"

const DEFAULT_LOCK_TIMEOUT_MS = 30_000;
/** A transaction whose client sends nothing for this long is ended by the server, so a dead process cannot keep the writer lock. */
const DEFAULT_IDLE_IN_TRANSACTION_MS = 10_000;

/**
 * Server-side TCP settings of every connection: the server drops a client that went silent (a lost node) after about
 * 5 + 3 × 2 = 11 seconds, with the locks its session held, instead of after the system default of hours.
 */
export const SERVER_KEEPALIVE = { tcp_keepalives_idle: 5, tcp_keepalives_interval: 2, tcp_keepalives_count: 3, tcp_user_timeout: 10_000 } as const;
const DEFAULT_STATEMENT_TIMEOUT_MS = 120_000;
/**
 * How much longer than the statement timeout (at most twice it) a pool connection waits for the server's answer before it
 * gives the connection up. The server ends every statement and lock wait within the statement timeout, so an answer still
 * missing after it is lost: the server or a proxy between went away without closing the connection.
 */
const ANSWER_MARGIN_MS = 30_000;
/**
 * Idle time before the client's first TCP keepalive probe on a pool, lock or listening connection; the system default is two hours. With the
 * system's probe interval and count, a connection whose server vanished fails within minutes instead of hours.
 */
const CLIENT_KEEPALIVE_MS = 10_000;
/**
 * JIT compilation off (0 is a boolean's false). The planner's cost estimates for the facts loads' correlated subqueries pass
 * jit_above_cost while the queries run in milliseconds, and each compile costs 100 ms or more, up to seconds for the full load.
 */
const NO_JIT = { jit: 0 } as const;

/** Parsed statement texts kept per handle. */
const PARSE_CACHE = 1000;

export interface PgOptions {
  role: DbRole;
  /** How long a write transaction waits for the writer lock (and a statement for any lock). Default 30 s. */
  busyTimeoutMs?: number;
  /** Longest a statement may run; 0 for no limit. Default 120 s. */
  statementTimeoutMs?: number;
  /** The app schema of a scoped handle (src/db/scoped.ts): its connections put the scoped views first on the search path. */
  scope?: string;
  /** How long a transaction may sit idle before the server ends its session; 0 for no limit. Default 60 s. */
  idleInTransactionMs?: number;
  /** Write statements outside a transaction run without the writer lock (ConnectOptions.rowWrites). */
  rowWrites?: boolean;
}

/** A query that got no answer within its limit (`within`). */
export class QueryTimeout extends Error {}

/** `p`, or a QueryTimeout after `ms`. */
export function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let t: NodeJS.Timeout | undefined;
  return Promise.race([p, new Promise<never>((_, reject) => { t = setTimeout(() => reject(new QueryTimeout(`${what} took over ${ms} ms`)), ms); })])
    .finally(() => clearTimeout(t));
}

/** Settings already logged as refused or unanswered, by `where` and name: each is logged once per process. */
const settingsLogged = new Set<string>();

/**
 * SETs `settings` on a connection and resolves once the server has answered. Session SETs rather than startup
 * parameters: a server or proxy that does not accept one refuses that statement alone, where a startup parameter it
 * does not accept would refuse the connection. A refused or unanswered setting keeps the server's default and is logged
 * once per process and `where`.
 */
export async function setSession(query: (text: string) => Promise<unknown>, settings: Record<string, number>, where: string, log: (line: string) => void, timeoutMs?: number): Promise<void> {
  const entries = Object.entries(settings).map(([k, v]) => [k, Math.floor(v)] as const);
  const run = (text: string, what: string): Promise<unknown> => (timeoutMs ? within(query(text), timeoutMs, what) : query(text));
  const note = (id: string, line: string): void => {
    if (settingsLogged.has(`${where}\0${id}`)) return;
    settingsLogged.add(`${where}\0${id}`);
    log(line);
  };
  // One round trip. The statements of one query run as one implicit transaction, so a refusal undoes them all; then
  // each is sent alone, to keep the ones the server accepts.
  try {
    await run(entries.map(([k, v]) => `SET ${k} = ${v}`).join("; "), "the session settings");
    return;
  } catch (e) {
    if (e instanceof QueryTimeout) return note("", `db: the session settings on ${where} timed out after ${timeoutMs} ms`);
  }
  for (const [k, v] of entries) {
    await run(`SET ${k} = ${v}`, `SET ${k}`).catch((e: Error) => note(k, e instanceof QueryTimeout
      ? `db: SET ${k} = ${v} on ${where} timed out after ${timeoutMs} ms`
      : `db: the server refused ${k} = ${v} on ${where}: ${e.message}`));
  }
}

/** `url` with `-c name=value` startup options added after any options it has. */
function withStartupOptions(url: string, settings: Record<string, string | number>): string {
  const u = new URL(url);
  const own = u.searchParams.get("options");
  u.searchParams.set("options", [own, ...Object.entries(settings).map(([k, v]) => `-c ${k}=${v}`)].filter(Boolean).join(" "));
  return u.toString();
}

/** `url` with the startup option that puts the scoped views before the tables of `schema`. */
const scopedUrl = (url: string, schema: string): string => withStartupOptions(url, { search_path: `${SCOPED_SCHEMA},${plainSchema(schema)}` });

const LOCAL_HOSTS = new Set(["", "localhost", "[::1]"]);

/**
 * The connection string the pool uses. A remote host always gets TLS with certificate and host name checks
 * (sslmode=verify-full against the system CAs), whatever weaker mode the URL names, unless it says sslmode=disable.
 * Loopback hosts and Unix sockets keep the URL's own setting.
 */
export function pgConnectionString(url: string): string {
  const u = new URL(url);
  // A host that is a path (%2F...) names a Unix socket's directory.
  if (LOCAL_HOSTS.has(u.hostname) || u.hostname.startsWith("127.") || /^%2f/i.test(u.hostname) || u.searchParams.get("sslmode") === "disable") return url;
  u.searchParams.set("sslmode", "verify-full");
  // libpq's "use the system CAs"; pg would read it as a file name. Node verifies against the system CAs by default.
  if (u.searchParams.get("sslrootcert") === "system") u.searchParams.delete("sslrootcert");
  return u.toString();
}

/** Parsers that give node:sqlite's value shapes: int8 and numeric as numbers, bool as 1/0, bytea as a plain Uint8Array. */
function typesFor(pg: typeof Pg.default): Pg.CustomTypesConfig {
  const { builtins, getTypeParser } = pg.types;
  const bytea = getTypeParser(builtins.BYTEA, "text") as (v: string) => Buffer;
  const parsers = new Map<number, (v: string) => unknown>([
    [builtins.INT8, Number],
    [builtins.NUMERIC, Number],
    [builtins.BOOL, (v) => (v === "t" ? 1 : 0)],
    [builtins.BYTEA, (v) => new Uint8Array(bytea(v))],
  ]);
  return {
    getTypeParser: ((oid: number, format?: "text" | "binary") => parsers.get(oid) ?? getTypeParser(oid, format as "text")) as Pg.CustomTypesConfig["getTypeParser"],
  };
}

const STATEMENT_HEAD = /^\s*(?:(?:--[^\n]*\n|\/\*[\s\S]*?\*\/)\s*)*(\w+)/;

/** Whether a statement writes rows: INSERT, UPDATE, DELETE or MERGE, also inside WITH (a WITH that only mentions one of the words is taken as a write too). */
export function writesRows(text: string): boolean {
  const head = STATEMENT_HEAD.exec(text)?.[1]?.toLowerCase();
  if (head === "with") return /\b(?:insert|update|delete|merge)\b/i.test(text);
  return head === "insert" || head === "update" || head === "delete" || head === "merge";
}

const READ_HEADS = new Set(["select", "with", "values", "show", "table"]);

/**
 * Whether a statement only reads, so running it again on a fresh connection is safe: one SELECT, WITH, VALUES, SHOW or TABLE
 * statement that writes no rows (writesRows). A SELECT of a function with an effect is taken as a read: the ones the code sends
 * outside transactions (pg_notify, setval) may run twice.
 */
export function readsOnly(text: string): boolean {
  const head = STATEMENT_HEAD.exec(text)?.[1]?.toLowerCase();
  return !!head && READ_HEADS.has(head) && !writesRows(text) && !/;\s*\S/.test(text);
}

/** Statements that begin or end a transaction or a savepoint. */
const TX_CONTROL = /^\s*(?:begin|start|commit|end|rollback|abort|savepoint|release|prepare|set\s+transaction)\b/i;

/** Waits before each new try of a statement or transaction whose connection broke (retryLost); one try more than waits. */
export const LOST_RETRY_MS = [200, 500, 1_000];

/** `s` as an SQL string literal (standard_conforming_strings, the default: only quotes are doubled). */
const quoteLiteral = (s: string): string => `'${s.replaceAll("'", "''")}'`;

/**
 * The most statement timeouts a message's answer limit counts beyond its BEGIN's lock wait. The limit is there to find a dead
 * connection, not to time statements (statement_timeout does that on the server): a BEGIN's waits end by lock_timeout, and the
 * reads and writes sent after it are short, so a few statement timeouts leave them room while a dead connection is still found.
 */
const ANSWER_STATEMENTS_MAX = 3;

/** The answer limit of a message in flight that replaces several round trips (boundAnswer), by the text sent. */
const answerBounds = new Map<string, { ms: number; n: number }>();

/** Gives the message `sent` the answer limit `ms` (none when 0: the client's own) until the returned function is called. */
function boundAnswer(sent: string, ms: number): () => void {
  if (ms <= 0) return () => {};
  const e = answerBounds.get(sent) ?? { ms, n: 0 };
  e.n++;
  answerBounds.set(sent, e);
  return () => { if (--e.n === 0) answerBounds.delete(sent); };
}

/**
 * Bounds every round trip on `client`: an answer missing after `ms` fails the statement with an AnswerTimeout and closes
 * the connection, since a late answer would be read as the answer to the next statement. The pool drops the closed client
 * once it is released. Nothing is bounded when `ms` is 0.
 */
function answerWithin(client: Pg.PoolClient, base: number): void {
  if (base <= 0) return;
  const query = client.query.bind(client) as (...a: unknown[]) => unknown;
  (client as { query: unknown }).query = (...a: unknown[]): unknown => {
    const r = query(...a);
    if (!(r instanceof Promise)) return r;
    const ms = typeof a[0] === "string" ? answerBounds.get(a[0])?.ms ?? base : base;
    let t: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      t = setTimeout(() => {
        // With a statement in flight, end() closes the socket at once, and the pool drops a client that is ending.
        void client.end().catch(() => undefined);
        reject(new AnswerTimeout(`db: no answer from the server within ${ms} ms; the connection is closed`));
      }, ms);
    });
    // The statement's own failure once the connection is closed is not the one the caller sees.
    void r.catch(() => undefined);
    return Promise.race([r, late]).finally(() => clearTimeout(t));
  };
}

/**
 * Errors of the driver that say its connection broke (isConnectionLost), marked where the driver raised them: retryLost handles
 * only these, so a failure of other code (a fetch with the same socket code) passes through a transaction unchanged.
 */
const brokenConnection = new WeakSet<object>();
const markBroken = (e: unknown): boolean => {
  const broken = e instanceof Error && isConnectionLost(e);
  if (broken) brokenConnection.add(e);
  return broken;
};
/** The marked driver error `e` is or was caused by (a labelled read wraps it), if any. */
const brokenError = (e: unknown): object | undefined => {
  for (let x = e, depth = 0; x && depth < 5; x = (x as { cause?: unknown }).cause, depth++) if (typeof x === "object" && brokenConnection.has(x)) return x;
  return undefined;
};
/** Whether `e`, or an error it was caused by, is a marked driver error. */
const fromBrokenConnection = (e: unknown): boolean => brokenError(e) !== undefined;

/** What a lone transaction's statement answers when it is to go out as any other statement (its BEGIN sent). */
const SENT_IN_TURN = Symbol("sent in turn");

/** Heads the text of a batch (Engine.batch): its client answers with the results of all its statements (batchResults). */
const BATCH_MARK = "/* batch */ ";

/** The text observers see for a batch in flight, by the text sent: its statements with `$n` in place of the values, as for any statement. */
const shownBatches = new Map<string, { shown: string; n: number }>();

/** Registers `shown` as what observers see of `sent` until the returned function is called. */
function showBatchAs(sent: string, shown: string): () => void {
  const e = shownBatches.get(sent) ?? { shown, n: 0 };
  e.n++;
  shownBatches.set(sent, e);
  return () => { if (--e.n === 0) shownBatches.delete(sent); };
}

/** What observers see of a statement text: a batch's without its values. */
const observedText = (text: string): string => (text.startsWith(BATCH_MARK) ? shownBatches.get(text)?.shown ?? `${BATCH_MARK}(values hidden)` : text);

/**
 * A batch's one round trip answers with one result per statement; Kysely keeps only a single result's rows, so a batch's
 * results come back as the rows of one result.
 */
function batchResults(client: Pg.PoolClient): void {
  const query = client.query.bind(client) as (...a: unknown[]) => unknown;
  (client as { query: unknown }).query = (...a: unknown[]): unknown => {
    const r = query(...a);
    if (typeof a[0] !== "string" || !a[0].startsWith(BATCH_MARK) || !(r instanceof Promise)) return r;
    return (r as Promise<Pg.QueryResult | Pg.QueryResult[]>).then((x) => {
      const all = (Array.isArray(x) ? x : [x]).map((r) => ({ command: r.command, rowCount: r.rowCount, rows: r.rows }));
      return { command: "BATCH", rowCount: all.length, rows: all, fields: [] };
    });
  };
}

/** A statement's text with each `$n` outside quotes and comments replaced by its value as a literal, for a batch sent with no parameters. */
export function inlineParams(text: string, values: readonly unknown[]): string {
  let out = "", last = 0;
  for (let i = 0; i < text.length;) {
    const c = text[i]!;
    if (c === "'" || c === '"') {
      // E'...' strings take backslash escapes.
      const backslash = c === "'" && /[eE]/.test(text[i - 1] ?? "") && !/[\w$]/.test(text[i - 2] ?? "");
      for (i++; i < text.length; i++) {
        if (backslash && text[i] === "\\") { i++; continue; }
        if (text[i] === c) {
          if (text[i + 1] !== c) break;
          i++;
        }
      }
      i++;
      continue;
    }
    if (c === "-" && text[i + 1] === "-") {
      const nl = text.indexOf("\n", i);
      i = nl < 0 ? text.length : nl;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 2;
      continue;
    }
    if (c === "$" && !/[\w$]/.test(text[i - 1] ?? "")) {
      const ahead = text.slice(i, i + 64);
      const param = /^\$(\d+)/.exec(ahead);
      if (param) {
        const k = Number(param[1]) - 1;
        if (k < 0 || k >= values.length) throw new Error(`db.batch: no value for $${param[1]}`);
        out += text.slice(last, i) + sqlLiteral(values[k]);
        i += param[0].length;
        last = i;
        continue;
      }
      const tag = /^\$(?:[A-Za-z_]\w*)?\$/.exec(ahead);
      if (tag) {
        const end = text.indexOf(tag[0], i + tag[0].length);
        i = end < 0 ? text.length : end + tag[0].length;
        continue;
      }
    }
    i++;
  }
  return out + text.slice(last);
}

/**
 * A parameter value as an SQL literal of unknown type, which Postgres resolves from its use as it does an untyped parameter:
 * the text pg would send for it, quoted (E'' when it holds a backslash, whatever standard_conforming_strings says).
 */
function sqlLiteral(v: unknown): string {
  if (v === null || v === undefined) return "NULL";
  let text: string;
  if (typeof v === "string") {
    if (v.includes("\0")) throw new Error("db.batch: a string with a NUL character cannot be inlined (Postgres text holds none)");
    text = v;
  }
  else if (typeof v === "number" || typeof v === "bigint" || typeof v === "boolean") text = String(v);
  else if (v instanceof Uint8Array) text = `\\x${Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString("hex")}`;
  // pg writes a Date in the process's time zone and an array as a Postgres array; the code passes neither.
  else if (typeof v === "object" && !(v instanceof Date) && !Array.isArray(v)) text = JSON.stringify(v);
  else throw new Error(`db.batch: a parameter of type ${Object.prototype.toString.call(v)} cannot be inlined`);
  return text.includes("\\") ? ` E'${text.replaceAll("\\", "\\\\").replaceAll("'", "''")}'` : `'${text.replaceAll("'", "''")}'`;
}

/** What a batch statement returned: changes counted for row writes only, as Kysely counts them. */
const batchResult = (r: Pg.QueryResult): BatchResult => ({
  rows: (r.rows ?? []) as Row[],
  changes: r.command === "INSERT" || r.command === "UPDATE" || r.command === "DELETE" || r.command === "MERGE" ? Number(r.rowCount ?? 0) : 0,
});

/** Ms since the server received the batch: after its locks, and after its statements (Tx.lockWaitMs, Tx.holdMs). */
const BATCH_CLOCK = "SELECT (extract(epoch FROM clock_timestamp() - statement_timestamp()) * 1000)::float8 AS ms";

/**
 * Ends `client` once a round trip fails because its connection broke, so the pool drops it at its release instead of handing
 * it out again: a session the server ended (57P01) can still look usable until its socket closes.
 */
function dropWhenLost(client: Pg.PoolClient): void {
  const query = client.query.bind(client) as (...a: unknown[]) => unknown;
  (client as { query: unknown }).query = (...a: unknown[]): unknown => {
    const r = query(...a);
    if (r instanceof Promise) void r.catch((e: unknown) => { if (markBroken(e)) void client.end().catch(() => undefined); });
    return r;
  };
}

/** The text the client answers itself with the client (clientOf): Kysely keeps the pool client of its connection private. */
const CLIENT_OF = "/* client */";
function answerClientOf(client: Pg.PoolClient): void {
  const query = client.query.bind(client) as (...a: unknown[]) => unknown;
  (client as { query: unknown }).query = (...a: unknown[]): unknown =>
    a[0] === CLIENT_OF ? Promise.resolve({ command: "SELECT", rowCount: 1, rows: [{ client }] }) : query(...a);
}

/** Counts every round trip on `client` in the current meter, and emits a query event for it while someone observes. */
function observeClient(client: Pg.PoolClient, ctx: EngineContext): void {
  const query = client.query.bind(client) as (...a: unknown[]) => unknown;
  (client as { query: unknown }).query = (...a: unknown[]): unknown => {
    const text = a[0];
    const m = ctx.meter();
    // The round trip and its time also count under the site that sent it (DbStats.sites).
    const at = m && ctx.meterSite(typeof text === "string" ? text : "");
    if (m) m.roundTrips++;
    if (at) at.roundTrips++;
    const observed = ctx.observed();
    if ((!m && !observed) || typeof text !== "string" || typeof a.at(-1) === "function") return query(...a);
    const site = observed && ctx.sites() ? (ctx.site() ?? callSite(siteError())) : "";
    const t0 = performance.now();
    return (query(...a) as Promise<Pg.QueryResult | Pg.QueryResult[]>).then((r) => {
      const ms = performance.now() - t0;
      if (m) m.ms += ms;
      if (at) at.ms += ms;
      if (!observed) return r;
      // A script with several statements answers with one result per statement.
      const rows = (Array.isArray(r) ? r : [r]).flatMap((x) => x.rows ?? []);
      ctx.emit({ kind: "query", sql: observedText(text), rows: rows.length, bytes: rows.length ? Buffer.byteLength(JSON.stringify(rows)) : 0, ms, site });
      return r;
    }, (e: unknown) => {
      const ms = performance.now() - t0;
      if (m) m.ms += ms;
      if (at) at.ms += ms;
      throw e;
    });
  };
}

/**
 * Kysely's counterpart of the `main.`/`temp.` rewrite raw statements get (src/db/params.ts rewriteForPostgres): table
 * names `main.x` and `temp.x` (typed in src/db/types.ts for code that reads past the scoped views or writes a shadowed
 * table) lose the schema, or with `mainSchema` (a scoped handle) `main.x` names `<mainSchema>.x`, past the views. Done
 * while compiling: a plugin would copy every query's tree.
 */
function schemaCompiler(k: typeof K, mainSchema: string | undefined): K.QueryCompiler {
  class Compiler extends k.PostgresQueryCompiler {
    protected override visitSchemableIdentifier(node: K.SchemableIdentifierNode): void {
      const schema = node.schema?.name.toLowerCase();
      if (schema !== "main" && schema !== "temp") return super.visitSchemableIdentifier(node);
      if (schema === "main" && mainSchema) {
        this.append(`"${this.sanitizeIdentifier(mainSchema)}".`);
      }
      this.visitNode(node.identifier);
    }
  }
  return new Compiler();
}

/** How many answer limits (answerMs) a request waits for a free pool connection before it fails; 0 (no limit) without a statement timeout. */
const POOL_WAIT_ANSWERS = 6;

/** What pg-pool calls a connection that did not open in time; isConnectionLost and lostAfterWaiting know it. */
const CONNECT_TIMEOUT_TEXT = "Connection terminated due to connection timeout";

/**
 * The pool's client class: a connection that has not opened within `ms` fails, as it did under the pool's own
 * connectionTimeoutMillis, which would also bound the wait for a free connection. pg's own timer fails it as "timeout
 * expired", given the pool's text here. `pg.Client` itself when `ms` is 0.
 */
function boundedClient(pg: typeof Pg.default, ms: number): typeof Pg.Client {
  if (ms <= 0) return pg.Client;
  return class BoundedClient extends pg.Client {
    constructor(config?: string | Pg.ClientConfig) {
      super({ ...(typeof config === "string" ? { connectionString: config } : config), connectionTimeoutMillis: ms });
    }

    override connect(): Promise<Pg.Client>;
    override connect(callback: ((err: Error) => void) | ((err: null, c: Pg.Client) => void)): void;
    override connect(callback?: ((err: Error) => void) | ((err: null, c: Pg.Client) => void)): Promise<Pg.Client> | void {
      if (!callback) return new Promise((resolve, reject) => this.connect((e: Error | null) => (e ? reject(e) : resolve(this))));
      const done = callback as (err: Error | null, c?: Pg.Client) => void;
      super.connect((e: Error | null) => done(e?.message === "timeout expired" ? new Error(CONNECT_TIMEOUT_TEXT, { cause: e }) : e, this));
    }
  };
}

/** An engine on the Postgres database at `url`. `k` and `pg` are the modules src/db/open.ts loaded. */
export function postgresEngine(k: typeof K, pg: typeof Pg.default, url: string, opts: PgOptions, ctx: EngineContext): Engine {
  const lockTimeout = (tx: Tx | undefined) => Math.max(1, Math.floor(tx?.lockTimeoutMs ?? opts.busyTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS));
  const statementTimeout = opts.statementTimeoutMs ?? DEFAULT_STATEMENT_TIMEOUT_MS;
  const answerMs = statementTimeout > 0 ? statementTimeout + Math.min(ANSWER_MARGIN_MS, statementTimeout) : 0;
  /**
   * The answer limit of a message that replaces `trips` round trips (a BEGIN, statements, a COMMIT): the time they had, a
   * statement timeout each, which also bounds each statement's lock waits on the server, and one margin.
   */
  const answerFor = (trips: number, tx: Tx | undefined): number => statementTimeout > 0
    ? Math.min(Math.max(1, trips) * statementTimeout, lockTimeout(tx) + ANSWER_STATEMENTS_MAX * statementTimeout) + Math.min(ANSWER_MARGIN_MS, statementTimeout)
    : 0;
  const pool = new pg.Pool({
    connectionString: pgConnectionString(opts.scope ? scopedUrl(url, opts.scope) : url),
    max: POOL_MAX[opts.role],
    // A large limit on the wait for a free connection, several times the answer limit: a waiter behind several holders waits
    // for all of them, so a limit of one answer per waiter fails a queue of short holders. It stays a backstop for a holder
    // that does not end (a transaction held across a network call, a load that waits for the connection its caller holds).
    // Opening a connection keeps its own, shorter limit (boundedClient).
    connectionTimeoutMillis: answerMs * POOL_WAIT_ANSWERS,
    Client: boundedClient(pg, answerMs),
    keepAlive: true,
    keepAliveInitialDelayMillis: CLIENT_KEEPALIVE_MS,
    allowExitOnIdle: true,
    application_name: `autocraft-${opts.role}`,
    // A startup parameter of every connection, so it also bounds statements outside transactions; no SET is sent.
    statement_timeout: statementTimeout,
    // A lone write of a rowWrites handle waits for row locks no longer than a transaction waits for its lock.
    ...(opts.rowWrites && { lock_timeout: lockTimeout(undefined) }),
    types: typesFor(pg),
  });
  // An idle connection that fails (server restart, network) is dropped by the pool; without a listener it would crash the process.
  pool.on("error", (e) => console.warn(`db: idle Postgres connection failed: ${e.message}`));
  pool.on("connect", (client) => {
    answerWithin(client, answerMs);
    observeClient(client, ctx);
    dropWhenLost(client);
    // Outside the others, so the meter and observers see a batch's own results.
    batchResults(client);
    answerClientOf(client);
    // The pool listens only while a connection is idle. One the server ends while it is checked out (an idle transaction
    // past its limit, a terminated backend) must not crash the process: its next statement fails, and the pool drops it.
    client.on("error", () => {});
  });
  const raw = (text: string, values?: unknown[]) => k.CompiledQuery.raw(text, values);
  /** The pool client of each connection (CLIENT_OF), so a connection can be ended from this side (endConnection). */
  const clients = new WeakMap<K.DatabaseConnection, Pg.PoolClient>();
  /** Connections ended by endConnection: the server ended their transaction with the session, so no ROLLBACK follows. */
  const ended = new WeakSet<K.DatabaseConnection>();
  /**
   * Ends `conn`'s session from the client side, with no answer to wait for: the server releases its locks, session locks
   * included, and the pool drops the client at its release (an ending client is never handed out again).
   */
  const endConnection = (conn: K.DatabaseConnection): void => {
    ended.add(conn);
    void clients.get(conn)?.end().catch(() => undefined);
  };
  const sessionSettings = { ...SERVER_KEEPALIVE, ...NO_JIT, idle_in_transaction_session_timeout: opts.idleInTransactionMs ?? DEFAULT_IDLE_IN_TRANSACTION_MS };
  /**
   * The driver awaits this once per new pool client before the client's first statement (pg's own `connect` event cannot
   * wait), so every statement runs with the session settings in effect.
   */
  const prepareConnection = async (conn: K.DatabaseConnection): Promise<void> => {
    const client = ((await conn.executeQuery(raw(CLIENT_OF))).rows[0] as { client?: Pg.PoolClient } | undefined)?.client;
    if (client) clients.set(conn, client);
    lockWrites(conn);
    await setSession((text) => conn.executeQuery(raw(text)), sessionSettings, "pool connections", (l) => console.warn(l));
  };
  // Locks are taken in one order: domains, gate, writer, named, role fence, job fence, streams. A write takes the writer lock exclusive unless
  // it names a lock or writes rows only (WriteOptions.rows); those take it only while `row_writes` is "off" (a named one also
  // in a fenced process or a leased job, where it takes ROWS_GATE for the fence locks). A write with domains (WriteOptions.locks) whose
  // classes are all enabled (`tx.shared`) takes it shared: first its domains' locks, in their one order (src/db/domains.ts),
  // so its wait for a domain holds no writer lock and keeps no exclusive writer waiting, nor the shared requests queued
  // behind one; then the gate, the writer lock, the fence and its declared stream locks. Nothing that holds the writer lock
  // waits for a domain lock (a nested write under other domains throws or runs again under the writer lock exclusive), so no
  // cycle forms; every writer takes stream locks after the writer lock (Db.lockStreams). A serializable write
  // (`tx.serializable`, src/db/write-mode.ts) takes the gate ROW EXCLUSIVE and no writer or domain lock, then the fence and
  // its stream locks (the domains it takes first are session locks before its BEGIN, sessionFirst); a declared write in that
  // mode whose classes are all enabled (`tx.noWriter`) takes its domains' locks, then the gate ROW EXCLUSIVE, and no writer
  // lock. A write under the writer lock takes the gate SHARE (shared) or EXCLUSIVE (exclusive) before it. It is
  // all one round trip, whose statements the server runs in this order. A fenced process (src/db/fence.ts) checks its epoch
  // under its fence lock, and a leased job its job's lease under the job's fence lock (a write batch of several jobs,
  // src/agents/batch.ts, each of its jobs' leases under their locks, taken in key order); a serializable write in a leased job
  // takes those locks before its BEGIN, after its first domains (sessionFirst), so the claim of the job, which takes it
  // exclusive after the role fence, can meet it in a cycle only while the processes disagree on `pg_write_mode`, or when
  // one transaction claims several jobs of one batch in another order (claimReady), where Postgres ends one of them as a
  // deadlock: the batch's rows write runs again (retryRows), and so does claimReady's, in any write mode.
  const beginWrite = (tx: Tx | undefined, gate: boolean) => {
    const fence = fenceSql({ serializable: !!tx?.serializable });
    const head = (level: string): string => `BEGIN ISOLATION LEVEL ${level}; SET LOCAL lock_timeout = ${lockTimeout(tx)}`;
    const sql = (ls: ReturnType<typeof domainLocks>) => domainLockSql(ls).map((l) => `; ${l}`).join("");
    const streamsOf = (locks: ReturnType<typeof domainLocks>) => sql(locks.filter((l) => l.cls === "stream"));
    const gated = (mode: Parameters<typeof gateSql>[0]): string => (gate ? `; ${gateSql(mode)}` : "");
    if (tx?.serializable) return `${head("SERIALIZABLE")}${gated("ROW EXCLUSIVE")}${fence}${tx.locks ? streamsOf(domainLocks(tx.locks)) : ""}`;
    if (tx?.shared && tx.locks) {
      const locks = domainLocks(tx.locks);
      const domains = sql(locks.filter((l) => l.cls !== "stream"));
      if (tx.noWriter) return `${head("READ COMMITTED")}${domains}${gated("ROW EXCLUSIVE")}${fence}${streamsOf(locks)}`;
      return `${head("READ COMMITTED")}${domains}${gated("SHARE")}; SELECT pg_advisory_xact_lock_shared(${WRITER_LOCK})${fence}${streamsOf(locks)}`;
    }
    const writer = [...(gate ? [gateSql("EXCLUSIVE")] : []), `SELECT pg_advisory_xact_lock(${WRITER_LOCK})`];
    const locks = [
      ...(!tx?.lock && !tx?.rows ? writer : tx?.rows || fence ? [ROWS_GATE] : []),
      ...(tx?.lock ? [`SELECT pg_advisory_xact_lock(${NAMED_LOCKS}, hashtext(${quoteLiteral(tx.lock)}))`] : []),
    ];
    return `${head("READ COMMITTED")}${locks.map((l) => `; ${l}`).join("")}${fence}`;
  };
  /**
   * The settings that shape a write's BEGIN, as this process last read them: the domain classes `writer_lock_domains`
   * enables and the mode `pg_write_mode` picks, with whether the database has the write gate (a database made from a
   * schema of its own, as some tests make, has none: its writes take no gate). Read again on the transaction's own
   * connection, before its BEGIN, once DOMAINS_TTL_MS passed (or forgetDomainSetting was called). A failed read keeps what
   * was read before, or counts as no class enabled and the default mode, with the gate taken, and is tried again at the
   * next write. A database with no settings table (a test's own schema) stores no setting: only the gate is looked up.
   */
  type WriteSettings = { classes: ReadonlySet<DomainClass>; mode: WriteMode; gate: boolean };
  let writeSetting: (WriteSettings & { at: number; generation: number }) | undefined;
  const writeSettings = async (read: (q: K.CompiledQuery) => Promise<K.QueryResult<unknown>>): Promise<WriteSettings> => {
    const now = performance.now();
    const generation = domainSettingGeneration();
    if (writeSetting && writeSetting.generation === generation && now - writeSetting.at < DOMAINS_TTL_MS) return writeSetting;
    const gateSelect = `SELECT '' AS key, to_regclass(${quoteLiteral(WRITE_GATE)})::text AS value`;
    try {
      let r: K.QueryResult<unknown>;
      try {
        r = await read(raw(`SELECT key, value FROM settings WHERE key IN (${quoteLiteral(DOMAINS_SETTING)}, ${quoteLiteral(WRITE_MODE_SETTING)}) UNION ALL ${gateSelect}`));
      } catch (e) {
        if ((e as { code?: unknown } | null)?.code !== "42P01") throw e;
        r = await read(raw(gateSelect));
      }
      const value = (key: string) => (r.rows as { key: string; value: string | null }[]).find((x) => x.key === key)?.value;
      const mode = value(WRITE_MODE_SETTING);
      writeSetting = { at: now, generation, classes: parseDomainClasses(value(DOMAINS_SETTING)), mode: mode == null ? defaultWriteMode() : parseWriteMode(mode), gate: !!value("") };
      return writeSetting;
    } catch {
      return writeSetting ?? { classes: new Set(), mode: defaultWriteMode(), gate: true };
    }
  };
  /**
   * Sets how a write transaction `tx` begins from the settings (serializable, or under the writer lock shared or exclusive)
   * and returns whether it takes the gate.
   */
  const shapeWrite = async (tx: Tx, read: (q: K.CompiledQuery) => Promise<K.QueryResult<unknown>>): Promise<boolean> => {
    if (tx.rows || tx.lock) return false;
    const s = await writeSettings(read);
    const serializable = s.mode === "serializable" && !tx.global;
    const enabled = !!tx.locks?.length && tx.locks.every((k) => s.classes.has(classOf(k) as DomainClass));
    // Serializable mode: a declared write whose classes the setting all enables runs under its domains' locks alone; any
    // other SERIALIZABLE, taking first the domains of enabled classes it declares or joins (sessionFirst).
    tx.noWriter = serializable && enabled;
    tx.serializable = serializable && !tx.noWriter;
    if (tx.serializable) tx.lockedClasses = s.classes;
    tx.shared = tx.noWriter || (!serializable && !tx.global && enabled);
    return s.gate;
  };
  /** Connections between their BEGIN and its COMMIT or ROLLBACK. */
  const inTransaction = new WeakSet<K.DatabaseConnection>();
  /** Each connection's executeQuery before lockWrites wrapped it. */
  const rawRuns = new WeakMap<K.DatabaseConnection, K.DatabaseConnection["executeQuery"]>();
  /**
   * Failures of a broken connection after which the work may run again on a fresh one (retryLost): nothing it did can have
   * committed. Set where the failure happens, which alone knows: opening a connection, a transaction's BEGIN, and outside a
   * transaction a read, a write's own BEGIN or statement before its COMMIT, or a statement the driver never sent.
   */
  const retrySafe = new WeakSet<object>();
  const safeIf = (e: unknown, safe: boolean): unknown => {
    if (safe && e instanceof Error && brokenConnection.has(e) && !lostAfterWaiting(e)) retrySafe.add(e);
    return e;
  };

  /**
   * Every statement on `conn` passes here. Outside a transaction, a write runs as a transaction of its own under the writer
   * lock, so it waits for an open write transaction as on SQLite, where a count-then-write inside db.write would otherwise
   * race with it. Reads outside a transaction take no lock, nor do the writes of a rowWrites handle in a process without a fence outside a leased job (inside one, a lone write takes its locks and checks the fence).
   */
  const lockWrites = (conn: K.DatabaseConnection): void => {
    const run = conn.executeQuery.bind(conn);
    rawRuns.set(conn, run);
    conn.executeQuery = async <R>(q: K.CompiledQuery): Promise<K.QueryResult<R>> => {
      const inTx = inTransaction.has(conn);
      const tx = ctx.tx();
      if (inTx && tx?.committed && tx.conn === conn) throw new Error("db: a statement after its transaction's batch committed it");
      const pipe = inTx && tx?.conn === conn ? pipes.get(tx) : undefined;
      if (pipe) {
        const r = await piped<R>(conn, tx!, pipe, q);
        if (r !== SENT_IN_TURN) return r;
      }
      if (inTx || !writesRows(q.sql) || (opts.rowWrites && !fenceSql())) {
        try {
          return await run<R>(q);
        } catch (e) {
          // Kysely refuses a discarded connection itself, before the client sees the statement.
          markBroken(e);
          if (inTx && isConflict(e)) { const tx = ctx.tx(); if (tx && tx.conflict === undefined) tx.conflict = e; }
          // A lone write in autocommit may have committed before the connection broke. Transaction control is never run
          // again: Kysely's ROLLBACK after a failed COMMIT comes once the connection has left `inTransaction`, and running its
          // transaction again would run the callback twice.
          throw safeIf(e, !inTx && !TX_CONTROL.test(q.sql) && (readsOnly(q.sql) || neverSent(e)));
        }
      }
      // A serializable statement that fails on a conflict committed nothing: it runs again, as a write transaction would.
      const lone: Tx = { mode: "write", state: "opening" };
      const gate = await shapeWrite(lone, run);
      for (let attempt = 1; ; attempt++) {
        let committing = false;
        try {
          // A serializable lone write in a leased job takes the job's fence lock before its BEGIN (sessionFirst).
          await run(raw(sessionFirst(lone) + beginWrite(lone, gate)));
          const r = await run<R>(q);
          committing = true;
          await run(raw(holding.has(lone) ? `COMMIT; ${UNLOCK}` : "COMMIT"));
          holding.delete(lone);
          return r;
        } catch (e) {
          markBroken(e);
          await run(raw("ROLLBACK")).catch(() => undefined);
          await unlockSession(conn, lone);
          if (lone.serializable && isConflict(e) && !fromBrokenConnection(e)) {
            if (attempt >= SERIAL_TRIES) {
              noteSerialFailure();
              throw new SerializationGaveUp(attempt, e, callSite(siteError()));
            }
            noteSerialRetry(callSite(siteError()));
            await new Promise((r) => setTimeout(r, serialBackoffMs(attempt)));
            continue;
          }
          // The server rolls back the open transaction of a connection that broke; only a COMMIT that went out may have committed.
          throw safeIf(e, !committing || neverSent(e));
        }
      }
    };
  };

  const UNLOCK = "SELECT pg_advisory_unlock_all()";

  // ---- pipelined writes (WriteOptions.pipeline, and a `rows` write's lone statement, WriteOptions.lone) ----
  // A pipelined write's BEGIN text waits to head its first message. Statements the code issues without awaiting each other are
  // gathered until the next macrotask and sent as one simple-query message (parameters inlined, as Engine.batch sends a batch),
  // a locking read moved before the plain reads gathered since the last write; deferred writes (Engine.defer) go with the
  // next message, after the statements already gathered for it (at its head when none is), or with the COMMIT. A part whose parameters cannot be inlined sends the message's parts one by one.
  type Part = { sql: string; params: readonly unknown[]; onRows?: (rows: Row[]) => void; resolve?: (r: K.QueryResult<any>) => void; reject?: (e: unknown) => void };
  type Pipe = { begin: string | null; deferred: Part[]; gather: Part[]; scheduled: boolean; issued: number; sending: Promise<void> };
  /** The most macrotasks a gathered message waits for more statements. */
  const GATHER_TURNS = 4;
  const pipes = new WeakMap<Tx, Pipe>();
  const isLocking = (text: string): boolean => STATEMENT_HEAD.exec(text)?.[1]?.toLowerCase() === "select" && /\bfor\s+(?:no\s+key\s+)?(?:update|share)\b/i.test(text);
  /** The gathered parts in the order they go: each locking read before the plain reads gathered since the last write. */
  const lockFirst = (parts: readonly Part[]): Part[] => {
    const out: Part[] = [];
    let at = 0;
    for (const p of parts) {
      if (isLocking(p.sql)) out.splice(at++, 0, p);
      else {
        out.push(p);
        if (!readsOnly(p.sql)) at = out.length;
      }
    }
    return out;
  };
  const resultOf = (r: Pg.QueryResult): K.QueryResult<any> => {
    const c = r.command;
    return c === "INSERT" || c === "UPDATE" || c === "DELETE" || c === "MERGE" ? { rows: r.rows ?? [], numAffectedRows: BigInt(r.rowCount ?? 0) } : { rows: r.rows ?? [] };
  };
  /** A failure of a pipelined message as the caller sees it: a deferred write's check as a DeferredMismatch. */
  const pipeError = (tx: Tx, e: unknown, safe: boolean): unknown => {
    markBroken(e);
    safeIf(e, safe);
    if (isConflict(e) && tx.conflict === undefined) tx.conflict = e;
    const m = e instanceof Error ? e.message : "";
    const err = (e as { code?: unknown } | null)?.code === "22P02" && m.includes(DEFERRED_MARK) ? new DeferredMismatch(`db: a deferred write did not do what it predicted (${m})`, { cause: e }) : e;
    // The server aborted the transaction: the error fails it even when the code whose statement got it catches it (#transaction).
    tx.pipeFailure ??= err;
    return err;
  };
  /**
   * The ms of the BATCH_CLOCK result at `i` of a message's results: the BEGIN text holds several statements, so the clock marks
   * where they end; a result there that is not the clock means the message's statements were miscounted.
   */
  const clockMs = (all: readonly Pg.QueryResult[], i: number): number => {
    const ms = (all[i]?.rows?.[0] as { ms?: unknown } | undefined)?.ms;
    if (i < 0 || ms === undefined) throw new Error(`db: a pipelined message's results do not line up with its statements (${all.length} results)`);
    return Number(ms);
  };
  /** A COMMIT the server answered with another tag (ROLLBACK: the transaction had failed) committed nothing. */
  const committed = (r: Pg.QueryResult | undefined): void => {
    if (r?.command !== "COMMIT") throw new Error(`db: the transaction did not commit (the server answered ${r?.command ?? "nothing"} to its COMMIT)`);
  };
  /**
   * Sends what `pipe` holds, then `tail` (COMMIT and the session-lock release): one message, or one statement at a time when a
   * part's parameters cannot be inlined. Settles each gathered part; throws the message's error after rejecting them with it.
   */
  const flushPipe = async (conn: K.DatabaseConnection, tx: Tx, pipe: Pipe, tail: readonly string[]): Promise<void> => {
    const run = rawRuns.get(conn) ?? conn.executeQuery.bind(conn);
    const begin = pipe.begin;
    pipe.begin = null;
    const deferred = pipe.deferred.splice(0);
    const gather = lockFirst(pipe.gather.splice(0));
    // After a failed message the transaction is aborted: nothing more goes, and above all no COMMIT.
    if (tx.pipeFailure !== undefined) {
      for (const p of gather) p.reject?.(tx.pipeFailure);
      throw tx.pipeFailure;
    }
    const parts = [...deferred, ...gather];
    let texts: string[] | null = [];
    try { for (const p of parts) texts.push(inlineParams(p.sql, p.params)); } catch { texts = null; }
    try {
      if (texts) {
        // The clock after BEGIN tells how long its locks took (Tx.lockWaitMs), and marks where the parts' results start.
        const head = begin !== null ? [begin, BATCH_CLOCK] : [];
        const body = [...head, ...texts, ...tail];
        if (!body.length) return;
        const text = BATCH_MARK + body.join(";\n");
        const done = showBatchAs(text, BATCH_MARK + [...head, ...parts.map((p) => p.sql), ...tail].join(";\n"));
        const unbound = boundAnswer(text, answerFor((begin !== null ? 1 : 0) + parts.length + tail.length, tx));
        let all: Pg.QueryResult[];
        try {
          all = (await run(raw(text))).rows as unknown as Pg.QueryResult[];
        } finally {
          done();
          unbound();
        }
        // BEGIN's text holds several statements: the parts' results are counted from the end.
        const start = all.length - tail.length - parts.length;
        // The COMMIT's tag first: once it committed, a miscount is reported, not thrown, as the write is done.
        if (tail.length) committed(all[all.length - tail.length]);
        let lined = true;
        try {
          if (begin !== null) tx.lockWaitMs = clockMs(all, start - 1);
          else if (start !== 0) throw new Error(`db: a pipelined message answered ${all.length} results for ${parts.length + tail.length} statements`);
        } catch (e) {
          if (!tail.length) throw e;
          lined = false;
          console.error(`${e instanceof Error ? e.message : String(e)} (committed)`);
        }
        // Committed: the write is done, so what follows must not fail it nor run its rollback hooks.
        if (tail.length) tx.committed = true;
        // Results that do not line up with the parts (a part with no result or several) are not given to any of them.
        if (lined) {
          parts.forEach((p, i) => {
            const r = all[start + i]!;
            p.onRows?.((r.rows ?? []) as Row[]);
            p.resolve?.(resultOf(r));
          });
        }
        return;
      }
      if (begin !== null) {
        const sent = performance.now();
        await run(raw(begin));
        tx.lockWaitMs = performance.now() - sent;
      }
      for (const p of parts) {
        const r = await run(raw(p.sql, [...p.params]));
        p.onRows?.([...r.rows] as Row[]);
        p.resolve?.(r);
      }
      if (tail.length) committed(((await run(raw(BATCH_MARK + tail.join(";\n")))).rows as unknown as Pg.QueryResult[])[0]);
    } catch (e) {
      // As at a BEGIN of its own: a lost connection before any COMMIT went out committed nothing, and the transaction may run
      // again on a fresh one; with the COMMIT in the message, only one the driver never sent.
      const err = pipeError(tx, e, tail.length ? neverSent(e) : begin !== null);
      for (const p of gather) p.reject?.(err);
      throw err;
    }
  };
  /** Sends what `pipe` holds now, after any message under way. */
  const drainPipe = async (conn: K.DatabaseConnection, tx: Tx, pipe: Pipe, tail: readonly string[] = []): Promise<void> => {
    await pipe.sending;
    if (pipe.begin !== null || pipe.deferred.length || pipe.gather.length || tail.length) await flushPipe(conn, tx, pipe, tail);
  };
  /**
   * A statement of a transaction with a pipe: a `rows` write's lone write statement goes out with BEGIN and COMMIT; a pipelined
   * transaction's joins the next message. SENT_IN_TURN: a lone transaction's statement that goes out as any other (its BEGIN sent).
   */
  const piped = async <R>(conn: K.DatabaseConnection, tx: Tx, pipe: Pipe, q: K.CompiledQuery): Promise<K.QueryResult<R> | typeof SENT_IN_TURN> => {
    if (!tx.pipeline) {
      pipes.delete(tx);
      const begin = pipe.begin;
      if (begin === null) return SENT_IN_TURN;
      let text: string | null = null;
      try { text = inlineParams(q.sql, q.parameters); } catch { /* sent with its parameters, after the BEGIN */ }
      const run = rawRuns.get(conn) ?? conn.executeQuery.bind(conn);
      if (text === null || !writesRows(q.sql)) {
        try {
          const at = performance.now();
          await run(raw(begin));
          tx.lockWaitMs = performance.now() - at;
        } catch (e) {
          throw pipeError(tx, e, true);
        }
        return SENT_IN_TURN;
      }
      const unlock = holding.has(tx);
      const tail = unlock ? ["COMMIT", UNLOCK] : ["COMMIT"];
      const sent = BATCH_MARK + [begin, BATCH_CLOCK, text, ...tail].join(";\n");
      const done = showBatchAs(sent, BATCH_MARK + [begin, BATCH_CLOCK, q.sql, ...tail].join(";\n"));
      const unbound = boundAnswer(sent, answerFor(2 + tail.length, tx));
      let all: Pg.QueryResult[];
      // Marked before it is sent: a second statement issued while the message is in flight is refused (lockWrites), not queued
      // behind its COMMIT.
      tx.committed = true;
      try {
        all = (await run(raw(sent))).rows as unknown as Pg.QueryResult[];
      } catch (e) {
        tx.committed = false;
        throw pipeError(tx, e, neverSent(e));
      } finally {
        done();
        unbound();
      }
      try {
        committed(all[all.length - tail.length]);
      } catch (e) {
        tx.committed = false;
        throw e;
      }
      try {
        tx.lockWaitMs = clockMs(all, all.length - tail.length - 2);
      } catch (e) {
        console.error(`${e instanceof Error ? e.message : String(e)} (committed)`);
      }
      if (unlock) holding.delete(tx);
      return resultOf(all[all.length - 1 - tail.length]!) as K.QueryResult<R>;
    }
    return await new Promise<K.QueryResult<R>>((resolve, reject) => {
      pipe.gather.push({ sql: q.sql, params: q.parameters, resolve, reject });
      pipe.issued++;
      if (pipe.scheduled) return;
      pipe.scheduled = true;
      // The timer that sends the message has none of the caller's frames: the site observers see is taken now, from the statement
      // that began the message.
      const site = ctx.observed() && ctx.sites() ? ctx.site() ?? callSite(siteError()) : undefined;
      // The message goes once a macrotask passed with no statement added (at most GATHER_TURNS of them): the reads a step issues
      // together reach the driver after different numbers of hops.
      const wait = (turns: number, seen: number): void => void setImmediate(() => {
        if (pipe.issued !== seen && turns < GATHER_TURNS) return wait(turns + 1, pipe.issued);
        pipe.scheduled = false;
        // A statement left running when its transaction ended goes nowhere.
        if (pipes.get(tx) !== pipe) {
          for (const p of pipe.gather.splice(0)) p.reject?.(new Error("db: a statement after its transaction ended"));
          return;
        }
        pipe.sending = pipe.sending.then(() => ctx.withSite(site, () => flushPipe(conn, tx, pipe, []))).catch(() => undefined);
      });
      wait(1, pipe.issued);
    });
  };
  /** Transactions whose session locks (Tx.sessionLocks) are not released yet. */
  const holding = new WeakSet<Tx>();
  /**
   * A serializable write's domains to take first (src/db/write-mode.ts, joins): those of enabled classes it declares, joined
   * on an earlier try or its site joined before; then the fence locks of the jobs whose leases it checks (src/db/fence.ts). Marks them
   * held on `tx`, and returns the text that takes them as session locks in this order, each in the implicit transaction the
   * COMMIT ends, so the write's snapshot comes after the wait.
   */
  const sessionFirst = (tx: Tx | undefined): string => {
    if (!tx?.serializable) return "";
    const first = domainLocks([...(tx.locks ?? []), ...(tx.preLocks?.() ?? [])]).filter((l) => l.cls !== "stream" && tx.lockedClasses?.has(l.cls));
    const job = jobFenceSessionSql();
    if (!first.length && !job) return "";
    if (first.length) tx.sessionLocks = first.map((l) => l.key);
    holding.add(tx);
    return `SELECT set_config('lock_timeout', '${lockTimeout(tx)}', true); ${[...domainSessionLockSql(first), ...(job ? [job] : [])].join("; ")}; COMMIT; `;
  };
  /**
   * Releases a connection's session locks; a pooled connection holds none but a transaction's (Tx.sessionLocks). Past the
   * transaction's own guard (lockWrites), which refuses statements after a batch's COMMIT. A connection whose release
   * fails may still hold them (an aborted transaction refuses the release as it would any statement), so it is ended
   * (endConnection). The release's own failure is not thrown: the caller keeps the error that ended the transaction.
   */
  const releaseSession = async (conn: K.DatabaseConnection): Promise<void> => {
    const run = rawRuns.get(conn) ?? conn.executeQuery.bind(conn);
    try {
      await run(raw(UNLOCK));
    } catch (e) {
      markBroken(e);
      endConnection(conn);
    }
  };
  /** Releases the session locks a transaction took before its BEGIN, if it still holds them. */
  const unlockSession = async (conn: K.DatabaseConnection, tx: Tx | undefined): Promise<void> => {
    if (tx && holding.delete(tx)) await releaseSession(conn);
  };
  /** COMMIT or ROLLBACK with the release of the session locks in one round trip; after a failed end, the release alone. */
  const endUnlocking = async (conn: K.DatabaseConnection, tx: Tx, end: "COMMIT" | "ROLLBACK"): Promise<void> => {
    try {
      await conn.executeQuery(raw(`${end}; ${UNLOCK}`));
      holding.delete(tx);
    } catch (e) {
      await unlockSession(conn, tx);
      throw e;
    }
  };

  class Driver extends k.PostgresDriver {
    // Nothing was sent for the work that waits for the connection.
    override async acquireConnection(o?: K.AbortableOperationOptions): Promise<K.DatabaseConnection> {
      try {
        return await super.acquireConnection(o);
      } catch (e) {
        markBroken(e);
        throw safeIf(e, true);
      }
    }

    // BEGIN, its settings and, for a write, its locks go in one round trip; a pipelined or lone write only stores that text, which
    // goes out with its first message (pipes), so no round trip opens it here. A write runs READ COMMITTED
    // under the one writer lock, so writes see each other's commits in order as on SQLite, or SERIALIZABLE
    // (src/db/write-mode.ts); a read is one REPEATABLE READ snapshot that refuses writes.
    override async beginTransaction(conn: K.DatabaseConnection, settings: K.TransactionSettings): Promise<void> {
      const tx = ctx.tx();
      if (tx) tx.conn = conn;
      const gate = tx?.mode === "write" && settings.accessMode !== "read only" ? await shapeWrite(tx, (q) => conn.executeQuery(q)) : false;
      inTransaction.add(conn);
      const text = settings.accessMode === "read only" ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY" : sessionFirst(tx) + beginWrite(tx, gate);
      // A pipelined write, and a `rows` write of one statement, send their BEGIN with their first statement.
      if (tx?.mode === "write" && settings.accessMode !== "read only" && (tx.pipeline || tx.lone)) {
        // A transaction run again on a fresh connection (retryLost) starts with no failure.
        tx.pipeFailure = undefined;
        pipes.set(tx, { begin: text, deferred: [], gather: [], scheduled: false, issued: 0, sending: Promise.resolve() });
        return;
      }
      try {
        const sent = performance.now();
        await conn.executeQuery(raw(text));
        if (tx?.mode === "write") tx.lockWaitMs = performance.now() - sent;
      } catch (e) {
        // Kysely rolls back only a transaction that began; a failed lock wait leaves this one open on the connection.
        await super.rollbackTransaction(conn as Parameters<K.PostgresDriver["rollbackTransaction"]>[0]).catch(() => undefined);
        await unlockSession(conn, tx);
        inTransaction.delete(conn);
        // The transaction's callback has not run.
        throw safeIf(e, true);
      }
    }

    // A batch with `commit` sent the COMMIT already (Tx.committed); a rollback after it has nothing left to undo. Session
    // locks taken before BEGIN go with the COMMIT or ROLLBACK, in its round trip.
    override async commitTransaction(conn: K.DatabaseConnection): Promise<void> {
      const tx = ctx.tx();
      const pipe = tx ? pipes.get(tx) : undefined;
      if (tx && pipe) pipes.delete(tx);
      try {
        if (tx && pipe && !tx.committed) {
          await pipe.sending;
          // Nothing was sent: no transaction was opened on the server, and no session lock taken.
          if (pipe.begin !== null && !pipe.deferred.length && !pipe.gather.length) holding.delete(tx);
          else {
            const unlock = holding.has(tx);
            await flushPipe(conn, tx, pipe, unlock ? ["COMMIT", UNLOCK] : ["COMMIT"]);
            if (unlock) holding.delete(tx);
          }
        }
        else if (tx?.committed) await unlockSession(conn, tx);
        else if (tx && holding.has(tx)) await endUnlocking(conn, tx, "COMMIT");
        else await super.commitTransaction(conn);
      } finally { inTransaction.delete(conn); }
    }

    override async rollbackTransaction(conn: K.DatabaseConnection): Promise<void> {
      const tx = ctx.tx();
      const pipe = tx ? pipes.get(tx) : undefined;
      if (tx && pipe) {
        pipes.delete(tx);
        await pipe.sending;
        // Its BEGIN was never sent: there is nothing to roll back on the server.
        if (pipe.begin !== null) {
          holding.delete(tx);
          inTransaction.delete(conn);
          return;
        }
      }
      // A message broke its connection (the server ended the session and what it held), also a lone write's, whose pipe is
      // gone by then: a ROLLBACK on the dead client would only fail, in place of the error that is safe to retry.
      if (tx && fromBrokenConnection(tx.pipeFailure)) {
        holding.delete(tx);
        inTransaction.delete(conn);
        return;
      }
      try {
        // A failed COMMIT whose release ended the connection: a ROLLBACK there would only fail, in place of the COMMIT's error.
        if (ended.has(conn)) return;
        if (tx?.committed) await unlockSession(conn, tx);
        else if (tx && holding.has(tx)) await endUnlocking(conn, tx, "ROLLBACK");
        else await super.rollbackTransaction(conn as Parameters<K.PostgresDriver["rollbackTransaction"]>[0]);
      } finally { inTransaction.delete(conn); }
    }
  }

  class Dialect extends k.PostgresDialect {
    override createDriver(): K.Driver {
      return new Driver({ pool, onCreateConnection: prepareConnection });
    }

    override createQueryCompiler(): K.QueryCompiler {
      return schemaCompiler(k, opts.scope);
    }
  }

  const kysely = new k.Kysely<DB>({ dialect: new Dialect({ pool }) });
  retryLost(kysely.getExecutor(), retrySafe);
  const parsed = new Map<string, ParsedParams>();
  const parse = (text: string): ParsedParams => {
    let p = parsed.get(text);
    if (p) parsed.delete(text);
    else {
      p = parseParams(rewriteForPostgres(text, opts.scope));
      if (parsed.size >= PARSE_CACHE) parsed.delete(parsed.keys().next().value!);
    }
    parsed.set(text, p);
    return p;
  };
  // Inside a transaction a statement runs on the connection the transaction holds; outside one, on any pooled connection.
  const on = async <T>(tx: Tx | undefined, f: (conn: K.DatabaseConnection) => Promise<T>): Promise<T> => {
    if (!tx) return kysely.getExecutor().provideConnection(f);
    if (!tx.conn) throw new Error("db: transaction has no connection");
    return f(tx.conn);
  };

  const engine: Engine = {
    dialect: "postgres",
    kysely,
    // A job process the runner started listens through the runner (src/db/ipc-listener.ts).
    listener: () => (listensViaParent() ? parentListener(() => pgListener(pg, url)) : pgListener(pg, url)),
    loneRowWrite: () => !!opts.rowWrites && !fenceSql(),
    exclusiveLock: async (name: string, waitMs: number) => {
      // A connection of its own, outside the pool (a job's pool has one connection), closed with the lock: closing the
      // session releases it, and so does the server when this process dies (SERVER_KEEPALIVE). A worker or job worker process runs
      // many jobs, so its lock connections are capped (EXCLUSIVE_AT_ONCE); the wait for a turn counts toward `waitMs`.
      const t0 = Date.now();
      const turn = opts.role === "worker" || opts.role === "jobworker" ? await lockTurns.take(waitMs) : () => {};
      const wait = Math.max(1, Math.floor(waitMs - (Date.now() - t0)));
      const c = new pg.Client({ connectionString: pgConnectionString(url), application_name: "autocraft-lock", keepAlive: true, keepAliveInitialDelayMillis: CLIENT_KEEPALIVE_MS, connectionTimeoutMillis: 10_000, query_timeout: wait + 5_000 });
      let held = false;
      c.on("error", () => (held = false));
      c.on("end", () => (held = false));
      const end = async (): Promise<void> => {
        held = false;
        await c.end().catch(() => undefined);
      };
      try {
        await c.connect();
        await setSession((text) => c.query(text), SERVER_KEEPALIVE, "the lock connection", (l) => console.warn(l), 10_000);
        await c.query(`SET lock_timeout = ${wait}`);
        await c.query(`SELECT pg_advisory_lock(${EXCLUSIVE_LOCKS}, hashtext($1))`, [name]);
        held = true;
      } catch (e) {
        await end();
        turn();
        throw e;
      }
      return { release: async () => { await end(); turn(); }, held: () => held };
    },
    exec: async (op: Op, text: string, args: Args, tx: Tx | undefined) => {
      const { text: q, values } = bindParams(parse(text), args, (i) => `$${i + 1}`);
      const r = await on(tx, (conn) => conn.executeQuery<Row>(raw(q, values)));
      if (op === "get") return r.rows[0];
      if (op === "all") return [...r.rows];
      return withoutInsertId(Number(r.numAffectedRows ?? 0n));
    },
    script: async (text, tx) => void (await on(tx, async (conn) => {
      // A script holds several statements: it goes by itself, after what a pipelined transaction holds.
      const pipe = tx ? pipes.get(tx) : undefined;
      if (!tx || !pipe) return await conn.executeQuery(raw(rewriteScriptForPostgres(text, opts.scope)));
      // Rolling back to a savepoint after a failure: nothing can be sent before it, and what waits was issued in the aborted part.
      if (tx.pipeFailure !== undefined && /^\s*rollback\s+to\b/i.test(text)) {
        await pipe.sending;
        for (const p of pipe.gather.splice(0)) p.reject?.(tx.pipeFailure);
      } else await drainPipe(conn, tx, pipe);
      return await (rawRuns.get(conn) ?? conn.executeQuery.bind(conn))(raw(rewriteScriptForPostgres(text, opts.scope)));
    })),
    defer: (statement, tx, o) => {
      const pipe = pipes.get(tx);
      if (!pipe) throw new Error("db.defer: the transaction is not pipelined");
      if (tx.committed) throw new Error("db.defer: a deferred write after its transaction's batch committed it");
      // After statements already gathered for the next message it takes its place among them, in the order it was issued.
      (pipe.gather.length ? pipe.gather : pipe.deferred).push({ sql: statement.sql, params: statement.parameters, ...(o.onRows ? { onRows: o.onRows } : {}) });
    },
    // One simple-query message: a failed statement skips the rest, COMMIT included, and leaves an open transaction aborted.
    batch: async (statements, tx, o) => {
      const body = statements.map((c) => inlineParams(c.sql, c.parameters));
      // Observers see the statements with their parameters, not their values (showBatchAs).
      const send = async (conn: K.DatabaseConnection, parts: readonly string[]): Promise<Pg.QueryResult[]> => {
        const text = BATCH_MARK + parts.join(";\n");
        let i = 0;
        const done = showBatchAs(text, BATCH_MARK + parts.map((p) => (p === body[i] ? statements[i++]!.sql : p)).join(";\n"));
        // In a pipelined transaction the batch goes by itself, after what the pipe holds (drainPipe): as one gathered part its
        // several results would be read as one statement's.
        const exec = pipes.has(tx) ? rawRuns.get(conn) ?? conn.executeQuery.bind(conn) : conn.executeQuery.bind(conn);
        const unbound = boundAnswer(text, answerFor(parts.length, tx));
        try {
          return (await exec(raw(text))).rows as unknown as Pg.QueryResult[];
        } catch (e) {
          if (pipes.has(tx)) throw pipeError(tx, e, false);
          throw e;
        } finally {
          done();
          unbound();
        }
      };
      if (tx.state === "open") {
        if (!tx.conn) throw new Error("db: transaction has no connection");
        const pipe = pipes.get(tx);
        // What was issued while the pipe drained goes first too: nothing is left in it once the batch is sent.
        if (pipe) do await drainPipe(tx.conn, tx, pipe); while (pipe.deferred.length || pipe.gather.length);
        if (pipe && tx.pipeFailure !== undefined) throw tx.pipeFailure;
        // Session locks taken before BEGIN go with the COMMIT, in its round trip: no statement may follow it (lockWrites).
        const unlock = o.commit && holding.has(tx);
        // In a pipelined transaction (its message goes past lockWrites' guard) marked before it is sent: a statement or deferred
        // write issued while the message is in flight is refused, not queued behind the COMMIT.
        const early = !!o.commit && !!pipe;
        if (early) tx.committed = true;
        let all: Pg.QueryResult[];
        try {
          all = await send(tx.conn, o.commit ? [...body, "COMMIT", ...(unlock ? [UNLOCK] : [])] : body);
        } catch (e) {
          if (early) tx.committed = false;
          throw e;
        }
        if (o.commit) tx.committed = true;
        if (unlock) holding.delete(tx);
        return all.slice(0, statements.length).map(batchResult);
      }
      return await on(undefined, async (conn) => {
        const gate = await shapeWrite(tx, (q) => conn.executeQuery(q));
        tx.conn = conn;
        inTransaction.add(conn);
        try {
          const first = sessionFirst(tx);
          const all = await send(conn, [first + beginWrite(tx, gate), BATCH_CLOCK, ...body, BATCH_CLOCK, "COMMIT", ...(first ? [UNLOCK] : [])]);
          holding.delete(tx);
          // BEGIN's text holds several statements: the batch's own results are counted from the end.
          const end = all.length - (first ? 3 : 2), start = end - statements.length;
          const ms = (r: Pg.QueryResult | undefined): number => Number((r?.rows[0] as { ms?: unknown } | undefined)?.ms ?? 0);
          tx.lockWaitMs = ms(all[start - 1]);
          tx.holdMs = Math.max(0, ms(all[end]) - tx.lockWaitMs);
          tx.committed = true;
          return all.slice(start, end).map(batchResult);
        } catch (e) {
          await conn.executeQuery(raw("ROLLBACK")).catch(() => undefined);
          await unlockSession(conn, tx);
          throw safeIf(e, neverSent(e));
        } finally {
          inTransaction.delete(conn);
        }
      });
    },
    // Each read becomes `(select coalesce(json_agg(agg), '[]') from (<read>) as agg) AS qN`, as Kysely's jsonArrayFrom
    // helper writes it; the compiler puts the parentheses around a SELECT inside raw SQL. CTEs the reads share head the statement.
    fuse: (kysely, nodes) => {
      const { shared, reads } = hoistShared(nodes);
      const parts = reads.map((n, i) => k.sql`(select coalesce(json_agg(agg), '[]') from ${{ toOperationNode: () => n }} as agg) as ${k.sql.ref(`q${i}`)}`);
      const head = shared ? k.sql`${{ toOperationNode: () => shared }} ` : k.sql``;
      return k.sql<Row>`${head}select ${k.sql.join(parts)}`.compile(kysely);
    },
    configure: (b, mode) => (mode === "read" ? b.setIsolationLevel("repeatable read").setAccessMode("read only") : b.setIsolationLevel("read committed")),
    // A pool of its own: the search path is a startup parameter of each connection, never a session SET.
    scope: async () => {
      if (opts.scope) return engine;
      const r = await on(undefined, (conn) => conn.executeQuery<{ s: string }>(raw("SELECT current_schema() AS s")));
      return postgresEngine(k, pg, url, { ...opts, scope: r.rows[0]!.s }, ctx);
    },
    close: () => kysely.destroy(),
  };
  return engine;
}

/**
 * Every use of a pool connection outside a transaction passes the root executor's provideConnection: a lone statement (Kysely's
 * or the engine's raw ones) and a whole transaction. A failure of a broken connection (a driver error in `brokenConnection`, or
 * one caused by it) is run again on a fresh one, after each of LOST_RETRY_MS, when `retrySafe` has it; the pool has dropped the
 * broken one (dropWhenLost). Any other failure of a broken connection, or the last, surfaces as a ConnectionLost, which a job
 * treats as transient; every other error passes unchanged. An executor Kysely derives from
 * this one (withSchema, withPlugin) would not retry; the code uses none.
 */
function retryLost(executor: K.QueryExecutor, retrySafe: WeakSet<object>): void {
  const provide = executor.provideConnection.bind(executor);
  (executor as { provideConnection: unknown }).provideConnection = async <T>(consumer: (conn: K.DatabaseConnection) => Promise<T>, o?: K.AbortableOperationOptions): Promise<T> => {
    for (let tries = 0; ; tries++) {
      try {
        return await provide(consumer, o);
      } catch (e) {
        if (e instanceof ConnectionLost || !fromBrokenConnection(e)) throw e;
        // The driver's error may sit under a wrapper (a labelled read): the mark is on it.
        const broken = brokenError(e);
        if (!broken || !retrySafe.has(broken) || tries >= LOST_RETRY_MS.length) throw new ConnectionLost(e);
        await new Promise((r) => setTimeout(r, LOST_RETRY_MS[tries]));
      }
    }
  };
}

/**
 * The CTEs that two or more reads of a wave declare alike (same name, query and parameters), moved to one WITH at the head of the fused
 * statement, so Postgres plans and runs each once; `reads` are the reads without them. A read gives up only a leading run of its CTEs: a
 * later CTE may refer to an earlier one, and one left in place shadows a hoisted CTE of its name. Two different CTEs of one name are
 * never both hoisted, nor one named as a table, which would shadow the table in every read.
 */
export function hoistShared(nodes: readonly K.OperationNode[]): { shared: K.WithNode | undefined; reads: K.OperationNode[] } {
  const ctes = (n: K.OperationNode): readonly K.CommonTableExpressionNode[] => {
    const w = n.kind === "SelectQueryNode" ? (n as K.SelectQueryNode).with : undefined;
    return w && !w.recursive ? w.expressions : [];
  };
  const keyOf = (c: K.CommonTableExpressionNode): string => JSON.stringify(c, (_, v: unknown) => (typeof v === "bigint" ? `${v}n` : v));
  const nameOf = (c: K.CommonTableExpressionNode): string => c.name.table.table.identifier.name;
  const uses = new Map<string, number>();
  for (const n of nodes) for (const key of new Set(ctes(n).map(keyOf))) uses.set(key, (uses.get(key) ?? 0) + 1);
  const hoisted = new Map<string, K.CommonTableExpressionNode>();
  const byName = new Map<string, string>();
  const reads = nodes.map((n) => {
    const list = ctes(n);
    let i = 0;
    for (; i < list.length; i++) {
      const c = list[i]!, key = keyOf(c), name = nameOf(c);
      if ((uses.get(key) ?? 0) < 2 || (byName.get(name) ?? key) !== key || Object.hasOwn(COLUMNS, name)) break;
      byName.set(name, key);
      hoisted.set(key, c);
    }
    if (i === 0) return n;
    const s = n as K.SelectQueryNode;
    return { ...s, with: i < list.length ? { ...s.with!, expressions: list.slice(i) } : undefined } as K.SelectQueryNode;
  });
  return { shared: hoisted.size ? ({ kind: "WithNode", expressions: [...hoisted.values()] } as K.WithNode) : undefined, reads };
}

const RECONNECT_MS = [1_000, 2_000, 5_000, 10_000, 30_000];
const LISTEN_CONNECT_MS = 5_000;

/**
 * LISTEN on one connection of its own, outside the pool, opened in the background at the first listen (5 s connect
 * limit). A lost connection is opened again (1 s, then backing off to 30 s) while anything listens; after a reconnect
 * every listener is called with null, since notifications sent meanwhile are lost. `listening(channel)` says whether the
 * channel's LISTEN is in effect now; callers poll at their short interval while it is not. The connection must be a
 * direct or session-mode one: a transaction-mode pooler drops LISTEN between statements.
 */
export function pgListener(pg: typeof Pg.default, url: string): Listener {
  const fns = new Map<string, Set<(payload: string | null) => void>>();
  /** ListenOptions.onListening of the subscriptions, per channel. */
  const watchers = new Map<string, Set<(on: boolean) => void>>();
  /** Channels whose LISTEN went through on `client`. */
  const active = new Set<string>();
  const changed = (channel: string, on: boolean): void => {
    for (const w of watchers.get(channel) ?? []) {
      try { w(on); } catch (e) { console.warn(`db: listening watcher of ${channel} failed: ${(e as Error).message}`); }
    }
  };
  let client: Pg.Client | null = null;
  let connecting: Promise<Pg.Client | null> | null = null;
  let closed = false, failures = 0, warned = false;
  let retry: NodeJS.Timeout | undefined;

  /** Subscriptions that are not `background`. */
  let waits = 0;
  // The connection keeps the process alive only while something waits for a notification, so a process can end once its
  // waits are over; a background subscription (a cache) never holds it.
  const hold = (): void => {
    const c = client as (Pg.Client & { ref?: () => void; unref?: () => void }) | null;
    if (waits) c?.ref?.();
    else c?.unref?.();
  };
  const dispatch = (channel: string, payload: string | null): void => rootSection(`listen ${channel}`, () => {
    for (const fn of fns.get(channel) ?? []) {
      try { fn(payload); } catch (e) { console.warn(`db: listener of ${channel} failed: ${(e as Error).message}`); }
    }
  });
  const lost = (c: Pg.Client, why: string): void => {
    if (client !== c) return;
    client = null;
    const was = [...active];
    active.clear();
    for (const ch of was) changed(ch, false);
    c.removeAllListeners("notification");
    void c.end().catch(() => undefined);
    if (!warned) console.warn(`db: listening connection lost (${why}); reconnecting`);
    warned = true;
    schedule();
  };
  const schedule = (): void => {
    if (closed || retry || !fns.size) return;
    retry = setTimeout(() => { retry = undefined; void connect(); }, RECONNECT_MS[Math.min(failures, RECONNECT_MS.length - 1)]!);
    retry.unref();
  };
  /** LISTENs every registered channel not yet in effect on the connection. */
  const sync = async (c: Pg.Client): Promise<void> => {
    for (const ch of [...fns.keys()]) {
      if (active.has(ch)) continue;
      try {
        await c.query(`LISTEN ${ch}`);
        if (client === c && fns.has(ch) && !active.has(ch)) {
          active.add(ch);
          changed(ch, true);
        }
      } catch (e) {
        lost(c, (e as Error).message);
        return;
      }
    }
  };
  const connect = (): Promise<Pg.Client | null> => {
    if (client) return Promise.resolve(client);
    connecting ??= (async () => {
      const reconnect = failures > 0 || warned;
      const c = new pg.Client({ connectionString: pgConnectionString(url), application_name: "autocraft-listen", keepAlive: true, keepAliveInitialDelayMillis: CLIENT_KEEPALIVE_MS, connectionTimeoutMillis: LISTEN_CONNECT_MS });
      c.on("error", (e) => lost(c, e.message));
      c.on("end", () => lost(c, "closed"));
      try {
        await c.connect();
        if (closed) { await c.end(); return null; }
        c.on("notification", (m) => dispatch(m.channel, m.payload ?? ""));
        client = c;
        hold();
        await sync(c);
        if (client !== c) return null;
        failures = 0;
        warned = false;
        if (reconnect) for (const ch of fns.keys()) dispatch(ch, null);
        return c;
      } catch (e) {
        if (!warned) console.warn(`db: cannot open the listening connection: ${(e as Error).message}`);
        warned = true;
        failures++;
        await c.end().catch(() => undefined);
        schedule();
        return null;
      } finally {
        connecting = null;
      }
    })();
    return connecting;
  };

  return {
    listen(channel, fn, o) {
      if (!CHANNEL.test(channel)) throw new Error(`db: bad channel name ${channel}`);
      if (closed) throw new Error("db: the handle is closed");
      let set = fns.get(channel);
      if (!set) fns.set(channel, set = new Set());
      set.add(fn);
      const watch = o?.onListening;
      if (watch) {
        let ws = watchers.get(channel);
        if (!ws) watchers.set(channel, ws = new Set());
        ws.add(watch);
      }
      const waiting = !o?.background;
      if (waiting) waits++;
      hold();
      if (client) void sync(client);
      else void connect();
      return {
        listening: () => client !== null && active.has(channel),
        off: () => {
          if (!set.delete(fn)) return;
          if (watch) watchers.get(channel)?.delete(watch);
          if (waiting) waits--;
          hold();
          if (set.size || fns.get(channel) !== set) return;
          fns.delete(channel);
          watchers.delete(channel);
          active.delete(channel);
          if (client) void client.query(`UNLISTEN ${channel}`).catch(() => undefined);
        },
      };
    },
    async close() {
      closed = true;
      clearTimeout(retry);
      fns.clear();
      watchers.clear();
      active.clear();
      const c = client ?? await connecting;
      client = null;
      if (c) { c.removeAllListeners("notification"); await c.end().catch(() => undefined); }
    },
  };
}
