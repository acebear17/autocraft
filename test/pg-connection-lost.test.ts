// A Postgres connection that breaks mid-work, on a fake driver: what runs again on a fresh connection and what surfaces as a
// ConnectionLost. Runs without a server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as K from "kysely";
import type * as Pg from "pg";
import { Handle } from "../src/db/handle.ts";
import { postgresEngine } from "../src/db/postgres.ts";
import { queryDb } from "../src/db/query-db.ts";
import { ConnectionLost } from "../src/db/errors.ts";
import { DB_LOST_EXIT, exitCodeOf } from "../src/runner/lifecycle.ts";

const BATCH = "/* batch */ ";
const lost = (code: string, message: string) => Object.assign(new Error(message), { code });

/** A pg stand-in: each statement is logged with its client's number; the first statement matching a `failures` entry fails with its error. */
function fakePg() {
  const log: string[] = [];
  const failures: { match: RegExp; error: Error; soft?: boolean }[] = [];
  let made = 0;
  class Client extends EventEmitter {
    n = ++made;
    ended = false;
    broken = false;
    release: (destroy?: boolean) => void = () => {};
    async query(text: string): Promise<{ command: string; rowCount: number; rows: unknown[] }> {
      if (this.broken || this.ended) throw new Error("Client has encountered a connection error and is not queryable");
      const i = failures.findIndex((f) => f.match.test(text));
      if (i >= 0) {
        const failure = failures.splice(i, 1)[0]!;
        // A statement error (not a broken connection) leaves the client usable.
        if (!failure.soft) this.broken = true;
        throw failure.error;
      }
      // A message of several statements (a batch, a pipelined write) answers with one result per statement.
      const one = (stmt: string) => {
        log.push(`${this.n} ${stmt.split(/[ ;(]/)[0]}`);
        const command = stmt.split(" ")[0]!.toUpperCase();
        return { command, rowCount: command === "INSERT" ? 1 : 0, rows: command === "SELECT" ? [{ n: this.n, ms: 0 }] : [] };
      };
      return text.startsWith(BATCH) ? text.slice(BATCH.length).split(";\n").map(one) as never : one(text);
    }
    async end(): Promise<void> { this.ended = true; }
  }
  class Pool extends EventEmitter {
    options = {};
    Client = Client;
    idle: Client[] = [];
    async connect(): Promise<Client> {
      let c = this.idle.shift();
      if (!c) {
        c = new Client();
        this.emit("connect", c);
      }
      const held = c;
      held.release = (destroy?: boolean) => { if (!destroy && !held.ended) this.idle.push(held); };
      return held;
    }
    async end(): Promise<void> {}
  }
  const types = { builtins: { INT8: 20, NUMERIC: 1700, BOOL: 16, BYTEA: 17 }, getTypeParser: () => (v: string) => v };
  return { pg: { Pool, Client, types } as unknown as typeof Pg.default, log, failures };
}

test("a broken connection is dropped; reads and work that never reached the server run again on a fresh one, a write that may have committed surfaces as ConnectionLost", async () => {
  const { pg, log, failures } = fakePg();
  const db = new Handle((ctx) => postgresEngine(K, pg, "postgres://u@localhost/db", { role: "job" }, ctx));
  try {
    failures.push({ match: /^SELECT n/, error: lost("ECONNRESET", "read ECONNRESET") });
    const rows = await db.prepare("SELECT n FROM t").all() as { n: number }[];
    assert.ok(rows[0]!.n > 1, "the read's rows come from a connection opened after the reset");
    const before = log.length;
    await db.prepare("SELECT n FROM t").all();
    assert.ok(!log.slice(before).some((l) => l.startsWith("1 ")), "the reset connection is not handed out again");

    // The lone write committed or not: it is not sent again.
    failures.push({ match: /^COMMIT$/, error: lost("ECONNRESET", "read ECONNRESET") });
    const inserts = (): number => log.filter((l) => l.endsWith(" INSERT")).length;
    await assert.rejects(db.prepare("INSERT INTO t (v) VALUES (?)").run("x"), (e) => e instanceof ConnectionLost && /ECONNRESET/.test(e.message));
    assert.equal(inserts(), 1);

    // A transaction whose BEGIN failed ran nothing: it runs on a fresh connection, its callback once.
    failures.push({ match: /^BEGIN/, error: lost("57P01", "terminating connection due to administrator command") });
    let calls = 0;
    await db.write(async () => { calls++; await db.prepare("INSERT INTO t (v) VALUES (?)").run("y"); });
    assert.equal(calls, 1);
    assert.equal(inserts(), 2);

    // A statement that breaks mid-callback fails the transaction: the callback is not run again, and the job resumes.
    failures.push({ match: /^INSERT/, error: lost("ECONNRESET", "read ECONNRESET") });
    calls = 0;
    const midway = await db.write(async () => { calls++; await db.prepare("INSERT INTO t (v) VALUES (?)").run("z"); }).catch((e: unknown) => e);
    assert.ok(midway instanceof ConnectionLost, String(midway));
    assert.equal(calls, 1);
    assert.equal(exitCodeOf(midway), DB_LOST_EXIT);

    // A COMMIT that breaks (the server ended the idle transaction) is not run again, nor is the callback.
    failures.push({ match: /^commit$/, error: lost("25P03", "terminating connection due to idle-in-transaction timeout") });
    calls = 0;
    const ended = await db.write(async () => { calls++; await db.prepare("INSERT INTO t (v) VALUES (?)").run("w"); }).catch((e: unknown) => e);
    assert.ok(ended instanceof ConnectionLost, String(ended));
    assert.equal(calls, 1);

    // A pipelined write's first message carries its BEGIN: lost before any COMMIT, it runs again on a fresh connection; its
    // last message carries the COMMIT, which may have committed: that surfaces as a ConnectionLost.
    failures.push({ match: /^\/\* batch \*\/ BEGIN/, error: lost("ECONNRESET", "read ECONNRESET") });
    calls = 0;
    let hooks = 0;
    await db.write(async () => { calls++; db.afterCommit(() => { hooks++; }); await db.prepare("INSERT INTO t (v) VALUES (?)").run("p"); }, { pipeline: true });
    assert.deepEqual({ calls, hooks }, { calls: 2, hooks: 1 }, "the lost try's afterCommit does not run");
    failures.push({ match: /^\/\* batch \*\/ COMMIT/, error: lost("ECONNRESET", "read ECONNRESET") });
    calls = 0;
    const atCommit = await db.write(async () => { calls++; await db.prepare("INSERT INTO t (v) VALUES (?)").run("q"); }, { pipeline: true }).catch((e: unknown) => e);
    assert.ok(atCommit instanceof ConnectionLost, String(atCommit));
    assert.equal(calls, 1);

    // The lost message may be a labelled read, whose error wraps the driver's: it runs again all the same.
    const q = queryDb(db);
    failures.push({ match: /^\/\* batch \*\/ BEGIN/, error: lost("ECONNRESET", "read ECONNRESET") });
    calls = 0;
    await db.write(async () => {
      calls++;
      await q.all(q.k.selectNoFrom((eb) => eb.lit(1).as("n")), { label: "task.first" });
      await db.prepare("INSERT INTO t (v) VALUES (?)").run("l");
    }, { pipeline: true });
    assert.equal(calls, 2);

    // A lone write whose message was never sent (its client was dead already) runs again, with no ROLLBACK to replace the error.
    failures.push({ match: /^\/\* batch \*\/ BEGIN/, error: new Error("Client has encountered a connection error and is not queryable") });
    calls = 0;
    await db.write(async () => { calls++; await db.prepare("INSERT INTO t (v) VALUES (?)").run("n"); }, { rows: true, lone: true });
    assert.equal(calls, 2);

    // A lost first try leaves nothing behind: an ordinary error of the next try's COMMIT is not given its connection error as cause.
    failures.push({ match: /^\/\* batch \*\/ BEGIN/, error: lost("ECONNRESET", "read ECONNRESET") });
    failures.push({ match: /^\/\* batch \*\/ COMMIT/, error: lost("23505", "duplicate key"), soft: true });
    calls = 0;
    const commitFailed = await db.write(async () => { calls++; await db.prepare("INSERT INTO t (v) VALUES (?)").run("c"); }, { pipeline: true }).catch((e: unknown) => e);
    assert.equal(calls, 2);
    assert.ok(commitFailed instanceof Error, String(commitFailed));
    assert.ok(commitFailed.cause === undefined && !(commitFailed instanceof ConnectionLost), "the COMMIT's own error, not caused by the lost first try");

    // Another network client's failure with the same socket code is the caller's own error, not a lost database connection.
    const fetchFailed = new TypeError("fetch failed", { cause: lost("ECONNRESET", "read ECONNRESET") });
    const other = await db.write(async () => { await db.prepare("SELECT n FROM t").all(); throw fetchFailed; }).catch((e: unknown) => e);
    assert.equal(other, fetchFailed);
    assert.equal(exitCodeOf(other), 1);
  } finally {
    await db.close();
  }
});
