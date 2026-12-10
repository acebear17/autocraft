import { test } from "node:test";
import assert from "node:assert/strict";
import { needsPg, testDatabase } from "./test-db.ts";

test("afterCommit runs its callbacks in order once the outer write commits, drops them on rollback, and runs at once outside a write", async () => {
  const tdb = await testDatabase("CREATE TABLE t (id INTEGER PRIMARY KEY)");
  try {
    const db = await tdb.open();
    const ran: string[] = [];
    await db.write(async () => {
      db.afterCommit(() => void ran.push("outer"));
      await db.write(async () => db.afterCommit(() => void ran.push("nested")));
      db.afterCommit(() => {
        throw new Error("logged, not thrown");
      });
      assert.deepEqual(ran, [], "nothing runs before the commit");
    });
    assert.deepEqual(ran, ["outer", "nested"]);

    await assert.rejects(db.write(async () => {
      db.afterCommit(() => void ran.push("rolled back"));
      throw new Error("roll back");
    }));
    db.afterCommit(() => void ran.push("outside"));
    assert.deepEqual(ran, ["outer", "nested", "outside"]);
  } finally {
    await tdb.close();
  }
});

test("afterRollback undoes once when the outer write rolls back, the last queued first; a commit drops it, and outside a write it does nothing", async () => {
  const tdb = await testDatabase("CREATE TABLE t (id INTEGER PRIMARY KEY)");
  try {
    const db = await tdb.open();
    const ran: string[] = [];
    await assert.rejects(db.write(async () => {
      db.afterRollback(() => void ran.push("outer"));
      await db.write(async () => db.afterRollback(() => void ran.push("nested")));
      db.afterRollback(() => {
        throw new Error("logged, not thrown");
      });
      assert.deepEqual(ran, [], "nothing runs before the rollback");
      throw new Error("roll back");
    }), /roll back/);
    assert.deepEqual(ran, ["nested", "outer"]);

    await db.write(async () => db.afterRollback(() => void ran.push("committed")));
    db.afterRollback(() => void ran.push("outside"));
    assert.deepEqual(ran, ["nested", "outer"]);
  } finally {
    await tdb.close();
  }
});

test("afterRollback in an attempt that rolls back to its savepoint runs only what the attempt queued, once; the earlier undo is kept and dropped by the commit", { skip: needsPg }, async () => {
  const tdb = await testDatabase("CREATE TABLE t (id INTEGER PRIMARY KEY)");
  try {
    const db = await tdb.open();
    assert.equal(db.dialect, "postgres");
    const ran: string[] = [];
    await db.write(async () => {
      db.afterRollback(() => void ran.push("before"));
      await assert.rejects(db.attempt(async () => {
        db.afterRollback(() => void ran.push("inside"));
        throw new Error("attempt failed");
      }), /attempt failed/);
      assert.deepEqual(ran, ["inside"], "the attempt's undo ran when it rolled back to its savepoint");
    });
    assert.deepEqual(ran, ["inside"], "the commit ran no undo, and the inside one did not run again");
  } finally {
    await tdb.close();
  }
});

test("a background write returns once committed; its callbacks run after it in order, settled and close wait for them, a rollback drops them", async () => {
  const tdb = await testDatabase("CREATE TABLE t (id INTEGER PRIMARY KEY)");
  const db = await tdb.open();
  const ran: string[] = [];
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  const value = await db.write(async () => {
    await db.prepare("INSERT INTO t (id) VALUES (?)").run(1);
    db.afterCommit(async () => {
      await gate;
      ran.push("first");
    });
    // A nested write keeps the outer one's mode, whatever it asks.
    await db.write(async () => db.afterCommit(() => void ran.push("nested")), { afterCommit: "await" });
    return "stored";
  }, { afterCommit: "background" });
  assert.equal(value, "stored");
  assert.equal(ran.length, 0, "the write returned while its first callback waits");
  assert.ok(await db.prepare("SELECT id FROM t WHERE id = ?").get(1), "and what it wrote is committed");

  let settled = false;
  const waiting = db.settled().then(() => (settled = true));
  await new Promise((r) => setImmediate(r));
  assert.equal(settled, false, "settled waits for the pending callbacks");
  open();
  await waiting;
  assert.deepEqual(ran, ["first", "nested"]);

  await assert.rejects(db.write(async () => {
    db.afterCommit(() => void ran.push("rolled back"));
    throw new Error("roll back");
  }, { afterCommit: "background" }));
  await db.settled();
  assert.deepEqual(ran, ["first", "nested"], "a rollback drops the queue");

  let release!: () => void;
  const late = new Promise<void>((r) => (release = r));
  await db.write(async () => db.afterCommit(async () => {
    await late;
    ran.push("before close");
  }), { afterCommit: "background" });
  const closing = tdb.close().then(() => ran.push("closed"));
  await new Promise((r) => setImmediate(r));
  release();
  await closing;
  assert.deepEqual(ran, ["first", "nested", "before close", "closed"], "close waits for the pending callbacks");
});
