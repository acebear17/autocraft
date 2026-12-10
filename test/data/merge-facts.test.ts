// merge module, part a: batch membership and batch updates (SQLite; Postgres when AUTOCRAFT_TEST_PG_URL is set).
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Db, Dialect } from "../../src/db/index.ts";
import { queryDb } from "../../src/db/query-db.ts";
import { TEST_PG_URL, testDatabase } from "../test-db.ts";
import { expectFlat } from "../helpers/query-count.ts";
import { loadActiveBatches, loadBatchMembership, loadBatches, updateBatches } from "../../src/data/merge/index.ts";

const T0 = "2026-01-01T00:00:00.000Z";

async function withDb(dialect: Dialect, fn: (db: Db) => Promise<unknown>): Promise<unknown> {
  const t = await testDatabase("", dialect);
  try { return await fn(await t.open({ app: true })); } finally { await t.close(); }
}

/** Runs on SQLite, and on Postgres when a server is configured. */
function both(name: string, fn: (db: Db) => Promise<unknown>): void {
  test(name, async () => {
    const lite = await withDb("sqlite", fn);
    if (TEST_PG_URL) assert.deepEqual(await withDb("postgres", fn), lite);
  });
}

const refs = (n: number) => Array.from({ length: n }, (_, i) => ({ repo: "app", number: i + 1 }));

/** `n` PRs, each with two attempts at one head and a run approval; PR 1 is in an open batch whose own PR is number 1000. */
async function seed(db: Db, n: number): Promise<void> {
  const q = queryDb(db);
  const k = q.k as any;
  for (const r of refs(n)) {
    await q.run(k.insertInto("merges").values([
      { repo: r.repo, number: r.number, head_oid: `h${r.number}`, run_id: "r1", at: T0, path: "rule", method: null, outcome: "refused", reason: "ci pending", ci: "pending", mergeable: "MERGEABLE" },
      { repo: r.repo, number: r.number, head_oid: `h${r.number}`, run_id: "r2", at: "2026-01-02T00:00:00.000Z", path: "rule", method: "squash", outcome: r.number % 2 ? "merged" : "refused", reason: null, ci: "success", mergeable: "MERGEABLE" },
    ]));
    await q.run(k.insertInto("ci_run_approvals").values({ repo: r.repo, number: r.number, head_oid: `h${r.number}`, runs: "[]", approved: "[]", failed: "{}", checked_at: T0 }));
  }
  const { id } = (await q.get(k.insertInto("merge_batches").values({ repo: "app", branch: "integration-app-20260101-1", state: "open", base_sha: "b", commit_sha: "tip", pr_number: 1000, created_at: T0, updated_at: T0 }).returning("id"))) as { id: number };
  // Members written by an old pod have no repo column value.
  await q.run(k.insertInto("merge_batch_prs").values(refs(Math.min(n, 3)).map((r, i) => ({ batch_id: id, number: r.number, head_oid: `h${r.number}`, position: i, repo: i === 0 ? null : r.repo }))));
}

both("batch membership finds members whose repo column is empty, and loadBatches keeps position order", async (db) => {
  await seed(db, 3);
  const m = await loadBatchMembership(db, refs(3));
  assert.deepEqual([...m.keys()].sort(), ["app#1", "app#2", "app#3"]);
  assert.equal(m.get("app#1")!.prNumber, 1000);
  const active = (await loadActiveBatches(db)).filter((b) => b.repo === "app");
  assert.deepEqual(active[0]!.members.map((x) => x.number), [1, 2, 3]);
  assert.deepEqual([...(await loadBatches(db, active.map((b) => b.id))).keys()], active.map((b) => b.id));
});

test("batch membership issues the same number of statements at 2 and 12 PRs", async () => {
  const unit = (run: (db: Db, n: number) => Promise<unknown>) => async (size: number) => {
    const t = await testDatabase("", "sqlite");
    const db = await t.open({ app: true });
    await seed(db, size);
    return { db, run: () => run(db, size), close: () => t.close() };
  };
  await expectFlat(unit((db, n) => loadBatchMembership(db, refs(n))), 2, 12);
});

both("updateBatches: compare-and-set holds", async (db) => {
  await seed(db, 2);
  const id = (await loadActiveBatches(db)).find((b) => b.repo === "app")!.id;
  // The batch is open, so a row that expects it checking changes nothing.
  assert.deepEqual(await updateBatches(db, "app", [{ id, at: T0, set: { state: "failed", summary: "x" }, onlyIf: ["checking"] }]), []);
  assert.deepEqual(await updateBatches(db, "app", [{ id, at: T0, set: { state: "failed", summary: "x", retries: 2 }, onlyIf: ["open"] }]), [id]);
  const b = (await loadBatches(db, [id])).get(id)!;
  assert.equal(b.state, "failed");
  assert.equal(b.retries, 2);
  assert.equal(b.members.length, 2);
  return b.state;
});
