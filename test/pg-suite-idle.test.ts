// A test's event loop may empty for a moment while it waits (an unref'd timer beside a promise that holds no handle). On
// Postgres (test/pg-suite.ts) its databases must outlive that moment: they are dropped only when the process exits.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { connectDb } from "./helpers/raw-db.ts";
import { pgSuite } from "./pg-suite.ts";

test("a test's database survives a moment in which its event loop is empty", { skip: pgSuite ? false : "Postgres only: databases are dropped by test/pg-suite.ts, SQLite has nothing to drop" }, async () => {
  let emptied = false;
  // Resolves when the loop empties, however long the database's own sockets and timers take to settle first.
  const loopEmptied = new Promise<void>((r) => {
    process.once("beforeExit", () => {
      emptied = true;
      r();
    });
  });
  const db = await connectDb(":memory:");
  try {
    await db.script("CREATE TABLE idle_probe (v TEXT NOT NULL); INSERT INTO idle_probe (v) VALUES ('kept');");
    // Nothing holds the loop open while this waits: the timer is unref'd and the other promise has no handle. The timer is a
    // bound, not the wait: a short one expires before the loop empties when the connection is still settling after the
    // script (a busy runner), and the test then fails without the loop ever having been empty.
    await Promise.race([loopEmptied, new Promise<void>((r) => setTimeout(r, 10_000).unref())]);
    // Without this the race never emptied the loop, and the test would pass without testing anything.
    assert.ok(emptied, "'beforeExit' did not fire during the race: something held the event loop open");
    // A ref'd wait, long enough for a drop started in that moment to finish, so a regression fails every time.
    await sleep(1000);
    assert.deepEqual(await db.prepare("SELECT v FROM idle_probe").all(), [{ v: "kept" }]);
  } finally {
    await db.close();
  }
});
