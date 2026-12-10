// Database errors that callers handle the same way on both backends.

const pgCode = (e: unknown): unknown => (e as { code?: unknown } | null)?.code;

/**
 * Whether `e` is a lock wait that ran out: SQLite's "database is locked" (SQLITE_BUSY, any extended code) after the busy
 * timeout, or Postgres's lock_not_available (55P03) after lock_timeout, from the writer lock or any row or table lock.
 */
export function isLockTimeout(e: unknown): boolean {
  const errcode = (e as { errcode?: unknown } | null)?.errcode;
  return (typeof errcode === "number" && (errcode & 0xff) === 5) || pgCode(e) === "55P03";
}

/**
 * Whether `e` is the database refusing the data itself: Postgres's data exception (class 22) or integrity constraint violation
 * (class 23), SQLite's SQLITE_TOOBIG, SQLITE_CONSTRAINT or SQLITE_MISMATCH. Writing the same rows again fails the same way.
 */
export function isDataError(e: unknown): boolean {
  const errcode = (e as { errcode?: unknown } | null)?.errcode;
  if (typeof errcode === "number") return [18, 19, 20].includes(errcode & 0xff);
  const c = pgCode(e);
  return typeof c === "string" && /^2[23][0-9A-Z]{3}$/.test(c);
}

/** Whether `e` is a Postgres serialization failure (40001) or deadlock (40P01): the transaction may succeed if run again. */
export function isConflict(e: unknown): boolean {
  const c = pgCode(e);
  return c === "40001" || c === "40P01";
}

/**
 * Whether `e` is a Postgres query_canceled (57014), which a statement fails with once it ran past statement_timeout: running it
 * again would wait out the same limit.
 */
export function isStatementTimeout(e: unknown): boolean {
  return pgCode(e) === "57014";
}

/**
 * A deferred write of a pipelined write transaction (WriteOptions.pipeline) whose result was not the one it predicted: the
 * transaction rolled back, and Db.write runs it again without the pipeline. `cause` is the server's error.
 */
export class DeferredMismatch extends Error {}

/** The text a deferred write's check raises with (kx.deferredCheck, src/db/kx.ts; src/db/postgres.ts matches it), inside Postgres's invalid-integer error (22P02). */
export const DEFERRED_MARK = "ac-deferred:";

/** Whether `e`, or an error it was caused by, is a DeferredMismatch. */
export function isDeferredMismatch(e: unknown): boolean {
  for (let x = e, depth = 0; x && depth < 5; x = (x as { cause?: unknown }).cause, depth++) if (x instanceof DeferredMismatch) return true;
  return false;
}

/** The error a statement fails with when its answer did not come within the limit (src/db/postgres.ts answerWithin): the connection is closed. */
export class AnswerTimeout extends Error {}

/**
 * A statement or transaction that failed because its database connection broke (isConnectionLost) and could not safely be run
 * again: the work may succeed in a moment, so a job that fails with it is resumed rather than failed (src/runner/lifecycle.ts endJob).
 * `cause` is the driver's error.
 */
export class ConnectionLost extends Error {
  constructor(cause: unknown) {
    super(`db: the database connection was lost: ${(cause as Error | null)?.message ?? String(cause)}`, { cause });
    const code = pgCode(cause);
    if (code !== undefined) (this as { code?: unknown }).code = code;
  }
}

/** Socket errors of a connection that broke or never opened. */
const LOST_SOCKET = new Set(["ECONNRESET", "EPIPE", "ECONNREFUSED", "ECONNABORTED", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "ENETDOWN", "ENOTFOUND", "EAI_AGAIN"]);
/**
 * Server and proxy codes of a session that ended: class 08 (connection exception, which poolers such as PgBouncer also send when
 * they drop or refuse a client), admin, crash and immediate shutdown (57P01-57P03), idle-session timeout (57P05), the
 * idle-in-transaction timeout (25P03, which ends the session; the transaction is lost and never run again), and too many
 * connections (53300), which refuses a connection before any statement.
 */
const LOST_SQLSTATE = /^(?:08[0-9A-Z]{3}|57P0[1235]|25P03|53300)$/;
/** The driver's own texts for a connection that broke, timed out while opening, or was already closed when a statement came. */
const LOST_TEXT = /^Connection terminated unexpectedly$|^Connection terminated due to connection timeout$|is not queryable$|^Postgres connection has been discarded$/;

/**
 * Whether an error of the Postgres driver (or an error it was caused by) says the database connection broke or could not be
 * opened: the statement's outcome says nothing about the statement, and a fresh connection may succeed. Only for errors the
 * driver raised (src/db/postgres.ts marks them): other network clients (fetch) fail with the same socket codes.
 */
export function isConnectionLost(e: unknown): boolean {
  for (let x = e, depth = 0; x && depth < 5; x = (x as { cause?: unknown }).cause, depth++) {
    if (x instanceof AnswerTimeout) return true;
    const code = pgCode(x);
    if (typeof code === "string" && (LOST_SOCKET.has(code) || LOST_SQLSTATE.test(code))) return true;
    if (x instanceof Error && LOST_TEXT.test(x.message)) return true;
  }
  return false;
}

/** Whether `e` is a ConnectionLost or was caused by one: work that failed because its database connection broke. */
export function hasConnectionLost(e: unknown): boolean {
  for (let x = e, depth = 0; x && depth < 5; x = (x as { cause?: unknown }).cause, depth++) if (x instanceof ConnectionLost) return true;
  return false;
}

/** Whether a lost connection was given up after waiting (an answer or a connect that timed out): running again would wait as long. */
export function lostAfterWaiting(e: unknown): boolean {
  for (let x = e, depth = 0; x && depth < 5; x = (x as { cause?: unknown }).cause, depth++) {
    if (x instanceof AnswerTimeout || pgCode(x) === "ETIMEDOUT" || (x instanceof Error && /^Connection terminated due to connection timeout$/.test(x.message))) return true;
  }
  return false;
}

/** Whether the driver refused the statement before sending it, on a connection already broken: it never reached the server. */
export function neverSent(e: unknown): boolean {
  return e instanceof Error && /is not queryable$|^Postgres connection has been discarded$/.test(e.message);
}
