// The resource estimates' reader falls back from a repo's own row of a kind to the kind's row over every repo, then to the
// typed-in default, as the rows' sample counts fall below the minimum.
import assert from "node:assert/strict";
import { test } from "node:test";
import { connectDb } from "./helpers/raw-db.ts";
import { ANY_REPO, AUTO_MIN_BUILDS, estimateOf, forgetEstimates, loadEstimates, replaceEstimates, type EstimateRow } from "../src/data/sched/index.ts";

test("an estimate comes from the repo's row of the kind, then the kind's row, then the default, as sample counts change", async () => {
  const db = await connectDb(":memory:");
  const at = "2026-12-01T10:00:00.000Z";
  const key = { resource: "inference", repo: "app", kind: "fix", stage: "calls" } as const;
  const row = (repo: string, n: number, p50: number): EstimateRow => ({ ...key, repo, n, p50, p90: p50 * 2, cpuMillicores: null, memoryBytes: null });
  const read = async () => {
    forgetEstimates(db);
    return estimateOf(await loadEstimates(db), key);
  };

  await replaceEstimates(db, [row("app", AUTO_MIN_BUILDS, 111_000), row(ANY_REPO, AUTO_MIN_BUILDS + 5, 222_000), row("other", AUTO_MIN_BUILDS, 333_000)], at);
  const own = await read();
  assert.equal(own.source, "repo-kind");
  assert.equal(own.p50, 111_000);

  await replaceEstimates(db, [row("app", AUTO_MIN_BUILDS - 1, 111_000), row(ANY_REPO, AUTO_MIN_BUILDS + 5, 222_000)], at);
  const kind = await read();
  assert.equal(kind.source, "kind");
  assert.equal(kind.p50, 222_000);

  await replaceEstimates(db, [row("app", AUTO_MIN_BUILDS - 1, 111_000), row(ANY_REPO, AUTO_MIN_BUILDS - 1, 222_000)], at);
  const fallback = await read();
  assert.equal(fallback.source, "default");
  assert.ok(fallback.p50 > 0 && fallback.p90 >= fallback.p50, "the default is an estimate of its own");
  assert.notEqual(fallback.p50, 111_000);
  assert.notEqual(fallback.p50, 222_000);
});
