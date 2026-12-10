// The handle's query surface, for the data modules (src/data/**) and infra (src/db/**) only. Feature code holds a `Db`.
import type { Compilable, Kysely } from "kysely";
import type { DatabaseSync } from "node:sqlite";
import type { BatchResult, DB, Db, QueryOpts, Row, RunResult, Statement, WriteOptions } from "./index.ts";

export type { QueryOpts };

export interface QueryDb extends Db {
  /** Kysely, routed to the transaction open in the current async context. Read it at each use: one captured outside a transaction stays outside it. */
  readonly k: Kysely<DB>;
  /** Runs a Kysely query: its first row. Inside `together` a SELECT joins the current wave. */
  get<O>(q: Compilable<O>, o?: QueryOpts): Promise<O | undefined>;
  /** Runs a Kysely query: all rows. Inside `together` a SELECT joins the current wave. */
  all<O>(q: Compilable<O>, o?: QueryOpts): Promise<O[]>;
  /** Runs a Kysely write. */
  run(q: Compilable<unknown>): Promise<RunResult>;
  /**
   * Runs Kysely statements whose texts and parameters do not depend on each other's results, in order, as one write under `opts`
   * (WriteOptions): on Postgres in one round trip, BEGIN with its locks and the fence check, the statements and COMMIT, with
   * the parameters inlined as literals. Inside an open write transaction they join it, also in one round trip, and with
   * `commit` that round trip also commits it: they are then its last statements. SQLite runs them in turn, in a write of
   * their own or the open one. A deadlock under domains runs the batch again, as `write` does.
   */
  batch(qs: readonly Compilable<unknown>[], opts?: WriteOptions & { commit?: boolean }): Promise<BatchResult[]>;
  /**
   * Queues a write in the open pipelined transaction (defers() must hold): it goes out with the transaction's next message,
   * after the statements already gathered for it, or with its COMMIT. A write whose result the caller predicts checks it in
   * its own SQL and raises when it differs (deferredCheck). `onRows` gets the statement's rows once it was sent, before the transaction's next statement settles.
   */
  defer(q: Compilable<unknown>, o?: { onRows?: (rows: Row[]) => void }): Promise<void>;
  /** Runs several statements with no parameters (schema scripts, PRAGMAs). */
  script(text: string): Promise<void>;
  /**
   * Runs `fn` so that a statement error inside it leaves the open transaction usable: on Postgres, where a failed
   * statement aborts the whole transaction, `fn` runs under a savepoint that is rolled back when it throws; on SQLite, and
   * outside a transaction, it is a plain call. The error still reaches the caller, which catches it and carries on.
   * Attempts in one transaction run one at a time, like its statements.
   */
  attempt<T>(fn: () => Promise<T>): Promise<T>;
  /** Raw SQL in the SQLite dialect, with `?` and `:name` parameters. It never joins a `together` wave. */
  prepare(text: string): Statement;
  /** The underlying SQLite connection, for code that cannot await yet. Absent on Postgres. */
  readonly sync?: DatabaseSync;
}

/** The query surface of `db`. Every handle implements it; the type keeps queries out of feature code. */
export function queryDb(db: Db): QueryDb {
  return db as QueryDb;
}
