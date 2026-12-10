// saveHalving (src/async-seq.ts): a batched save the database rejects is split until the rejected rows stand alone; every other
// row is stored, and the calls stay well under one per row.
import assert from "node:assert/strict";
import { test } from "node:test";
import { saveHalving } from "../src/async-seq.ts";

test("a rejected batch stores every accepted row and names each rejected one, in fewer calls than rows", async () => {
  const rows = Array.from({ length: 64 }, (_, i) => i);
  const bad = new Set([5, 40]);
  const stored: number[] = [], rejected: number[] = [];
  let calls = 0;
  await saveHalving(rows, async (part) => {
    calls++;
    if (part.some((r) => bad.has(r))) throw new Error("rejected");
    stored.push(...part);
  }, (r) => void rejected.push(r));
  assert.deepEqual(stored.sort((a, b) => a - b), rows.filter((r) => !bad.has(r)));
  assert.deepEqual(rejected.sort((a, b) => a - b), [...bad]);
  assert.ok(calls < rows.length / 2, `${calls} calls for ${rows.length} rows`);
});
