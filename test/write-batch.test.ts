import assert from "node:assert/strict";
import { test } from "node:test";
import { WriteBatch } from "../src/agents/batch.ts";
import type { Db } from "../src/db/index.ts";
import { FENCED_CODE, fenceSql, isFenced } from "../src/db/fence.ts";
import { JobScope } from "../src/runner/job-scope.ts";

const db = (inTx = false): Db => ({ inTransaction: () => inTx }) as unknown as Db;

test("rows asked for side by side share a write, and those asked for during it the next", async () => {
  const writes: number[][] = [];
  let later: Promise<number>[] = [];
  const d = db();
  const batch: WriteBatch<number, number> = new WriteBatch(async (_db, rows) => {
    writes.push(rows);
    if (!later.length) later = [4, 5].map((n) => batch.add(d, n));
    return rows.map((r) => r * 10);
  });
  const first = await Promise.all([1, 2, 3].map((n) => batch.add(d, n)));
  assert.deepEqual([...first, ...await Promise.all(later)], [10, 20, 30, 40, 50]);
  assert.deepEqual(writes, [[1, 2, 3], [4, 5]]);
});

test("a row that cannot be written fails alone, and a batch that failed takes new rows", async () => {
  const batch = new WriteBatch<number, number>(async (_db, rows) => {
    if (rows.includes(2)) throw new Error("bad row");
    return rows;
  });
  const d = db();
  const got = await Promise.allSettled([1, 2, 3].map((n) => batch.add(d, n)));
  assert.deepEqual(got.map((r) => r.status), ["fulfilled", "rejected", "fulfilled"]);
  assert.equal(await batch.add(d, 4), 4);
});

test("a batch the job fence refuses is written again per lease: only the stale lease's rows fail, and one bad row still fails alone", async () => {
  const writes: { rows: string[]; sql: string }[] = [];
  const batch = new WriteBatch<string, string>(async (_db, rows) => {
    const sql = fenceSql();
    writes.push({ rows, sql });
    if (sql.includes("id = 11 AND")) throw Object.assign(new Error("job 11 is no longer held by this run"), { code: FENCED_CODE });
    if (rows.includes("bad")) throw new Error("bad row");
    return rows.map((r) => r.toUpperCase());
  });
  const d = db();
  const stale = new JobScope(11, () => {}, { holder: "pod-a:1", epoch: 3 });
  const live = new JobScope(22, () => {}, { holder: "pod-a:1", epoch: 4 });
  const added = [
    stale.run(() => batch.add(d, "a1")),
    live.run(() => batch.add(d, "b1")),
    live.run(() => batch.add(d, "bad")),
    batch.add(d, "u"),
    stale.run(() => batch.add(d, "a2")),
  ];
  const got = await Promise.allSettled(added);
  const fenced = (r: PromiseSettledResult<string>) => r.status === "rejected" && isFenced(r.reason);
  assert.ok(fenced(got[0]!) && fenced(got[4]!), "the stale lease's rows are refused by the fence");
  assert.deepEqual(got[1], { status: "fulfilled", value: "B1" });
  assert.ok(got[2]!.status === "rejected" && !isFenced(got[2].reason), "the bad row fails alone");
  assert.deepEqual(got[3], { status: "fulfilled", value: "U" });
  assert.deepEqual(writes.map((w) => w.rows), [["a1", "b1", "bad", "u", "a2"], ["a1", "a2"], ["b1", "bad"], ["b1"], ["bad"], ["u"]]);
  assert.ok(writes[0]!.sql.includes("id = 11 AND") && writes[0]!.sql.includes("id = 22 AND"), "the batch checks every row's lease");
  assert.ok(!writes[2]!.sql.includes("id = 11 AND") && writes[2]!.sql.includes("id = 22 AND"), "a lease's rows again are checked under that lease only");
  assert.equal(writes[5]!.sql, "", "rows of no lease are checked under none");
});

test("inside a transaction a row is written at once, as part of it", async () => {
  const writes: number[][] = [];
  const batch = new WriteBatch<number, void>(async (_db, rows) => { writes.push(rows); return rows.map(() => undefined); });
  const added = [batch.add(db(true), 1), batch.add(db(true), 2)];
  assert.deepEqual(writes, [[1], [2]]);
  await Promise.all(added);
});
