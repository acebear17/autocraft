// merge module, part b: PR builds and CI run approvals (SQLite; Postgres when AUTOCRAFT_TEST_PG_URL is set).
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Db, Dialect } from "../../src/db/index.ts";
import { queryDb } from "../../src/db/query-db.ts";
import { TEST_PG_URL, testDatabase } from "../test-db.ts";
import { expectFlat } from "../helpers/query-count.ts";
import {
  loadLateDisagreements, loadPendingPrBuilds, loadPrBuildStates, loadPrBuildViews, loadRunApprovals, markRereads, restartPrBuilds, saveRunResults, settlePrBuilds,
  skipQueuedPrBuilds,
} from "../../src/data/merge/index.ts";

const T0 = "2026-01-01T00:00:00.000Z";

async function withDb(dialect: Dialect, fn: (db: Db) => Promise<unknown>): Promise<unknown> {
  const t = await testDatabase("", dialect);
  try { return await fn(await t.open({ app: true })); } finally { await t.close(); }
}

function both(name: string, fn: (db: Db) => Promise<unknown>): void {
  test(name, async () => {
    const lite = await withDb("sqlite", fn);
    if (TEST_PG_URL) assert.deepEqual(await withDb("postgres", fn), lite);
  });
}

const refs = (n: number) => Array.from({ length: n }, (_, i) => ({ repo: "app", number: i + 1 }));

/** `n` open PRs with started work in the repo "app", which is on, each with a queued build and a run approval at head `h<number>`. */
async function seed(db: Db, n: number): Promise<void> {
  const q = queryDb(db);
  const k = q.k as any;
  await q.run(k.insertInto("tracked_repos").values({ name: "app", pipeline: 1 }).onConflict((oc: any) => oc.column("name").doUpdateSet({ pipeline: 1 })));
  for (const r of refs(n)) {
    await q.run(k.insertInto("items").values({ repo: r.repo, number: r.number, kind: "pr", state: "OPEN", head_oid: `h${r.number}`, title: "t", created_at: T0, updated_at: T0 }));
    await q.run(k.insertInto("item_state").values({ repo: r.repo, number: r.number, kind: "pr", state: "working", goal: "review", started_by: "x", started_at: T0, started_via: "test", updated_at: T0 }));
    await q.run(k.insertInto("pr_builds").values({ repo: r.repo, number: r.number, head_sha: `h${r.number}`, scope: "all", state: "queued", created_at: T0 }));
    await q.run(k.insertInto("ci_run_approvals").values({ repo: r.repo, number: r.number, head_oid: `h${r.number}`, runs: "[]", approved: "[1]", failed: "{}", checked_at: T0 }));
  }
}

/** Runs `fn` at two sizes on each configured engine and checks that the statement count does not grow with the size. */
function flat(name: string, fn: (db: Db, n: number) => Promise<unknown>): void {
  test(name, async () => {
    for (const dialect of (TEST_PG_URL ? ["sqlite", "postgres"] : ["sqlite"]) as Dialect[]) {
      await expectFlat(async (n) => {
        const t = await testDatabase("", dialect);
        const db = await t.open({ app: true });
        await seed(db, n);
        return { db, run: () => fn(db, n), close: () => t.close() };
      }, 2, 12);
    }
  });
}

flat("PR build loaders issue the same statements at 2 and 12 PRs", async (db, n) => {
  await Promise.all([
    loadPrBuildViews(db, refs(n).map((r) => ({ ref: `${r.repo}#${r.number}`, head: `h${r.number}` }))), loadPendingPrBuilds(db, "app"), loadLateDisagreements(db, "app"),
    loadPrBuildStates(db, ["app"], 0),
  ]);
});
flat("run approval reads and writers issue the same statements at 2 and 12 PRs", async (db, n) => {
  await loadRunApprovals(db, refs(n));
  await markRereads(db, refs(n).map((r) => ({ ...r, head: `h${r.number}` })), T0);
  await saveRunResults(db, refs(n).map((r) => ({ key: `app#${r.number}@h${r.number}`, runs: [], approved: [2], failed: {}, approvedNow: true })));
});
flat("PR build writers issue the same statements at 2 and 12 PRs", async (db, n) => {
  const keys = refs(n).map((r) => `app#${r.number}@h${r.number}`);
  await settlePrBuilds(db, keys.map((key) => ({ key, from: "queued", set: { state: "passed", finishedAt: T0 } })));
  await restartPrBuilds(db, keys.map((key) => ({ key, taskId: 7 })));
});

both("PR build settle flags a disagreement once, a retry adds one, and switching builds off makes queued ones stale", async (db) => {
  await seed(db, 2);
  const failed = await settlePrBuilds(db, [{ key: "app#1@h1", from: "queued", set: { state: "failed", summary: "test failed", finishedAt: T0 } }]);
  assert.deepEqual([...failed], ["app#1@h1"]);
  const q = queryDb(db);
  await q.run((q.k as any).insertInto("pr_checks").values({ repo: "app", number: 1, head_oid: "h1", overall: "success", checks: "[]", fetched_at: T0 }));
  assert.deepEqual((await loadLateDisagreements(db, "app")).map((d) => d.number), [1]);
  const flag = { key: "app#1@h1", from: "failed" as const, set: { state: "failed", disagree: true, ciOverall: "success" } };
  assert.equal((await settlePrBuilds(db, [flag])).size, 1);
  assert.equal((await settlePrBuilds(db, [flag])).size, 0);
  assert.equal((await loadLateDisagreements(db, "app")).length, 0);
  assert.equal((await settlePrBuilds(db, [{ key: "app#2@h2", from: "failed", set: { state: "passed" } }])).size, 0);
  await restartPrBuilds(db, [{ key: "app#2@h2", taskId: 9 }, { key: "app#2@h2", taskId: 10 }]);
  // Task states are read for queued builds only; the build task loader lands with the build module.
  await settlePrBuilds(db, [{ key: "app#2@h2", from: "queued", set: { state: "passed" } }]);
  const views = await loadPrBuildViews(db, [{ ref: "app#1", head: "h1" }, { ref: "app#2", head: null }]);
  assert.equal(views.get("app#1")!.disagree, true);
  assert.equal(views.get("app#1")!.state, "failed");
  assert.equal(views.get("app#2")!.retried, 1);
  assert.equal(views.get("app#2")!.taskId, 10);
  const state = (await loadPrBuildStates(db, ["app"], Date.parse(T0) - 1000)).get("app")!;
  assert.equal(state.usedSince, 2);
  assert.ok(state.have.has("1@h1"));
  assert.equal((await loadPrBuildStates(db, ["app"], Date.parse(T0) + 1000)).get("app")?.usedSince, 0);
  await q.run((q.k as any).insertInto("pr_builds").values({ repo: "app", number: 2, head_sha: "h2b", scope: "all", state: "queued", created_at: T0 }));
  await skipQueuedPrBuilds(db, "app");
  const states = await q.all((q.k as any).selectFrom("pr_builds").select(["head_sha", "state"]).where("number", "=", 2).orderBy("head_sha")) as { head_sha: string; state: string }[];
  assert.deepEqual(states.map((r) => [r.head_sha, r.state]), [["h2", "passed"], ["h2b", "stale"]], "only the queued build goes stale");
  return null;
});

both("run results merge approved run ids, clear the reread mark and stamp the approval time", async (db) => {
  await seed(db, 2);
  await markRereads(db, [{ repo: "app", number: 1, head: "h1" }], T0);
  assert.equal((await loadRunApprovals(db, refs(1))).get("app#1@h1")!.reread, true);
  await markRereads(db, [{ repo: "app", number: 1, head: "h1b" }], T0);
  const moved = await loadRunApprovals(db, refs(2));
  assert.ok(moved.has("app#1@h1b") && !moved.has("app#1@h1"));
  await saveRunResults(db, [
    { key: "app#2@h2", runs: [{ id: 5, name: "ci", event: "pull_request" }], approved: [2, 3], failed: { "5": 1 }, approvedNow: true },
    { key: "app#1@h1b", runs: [], approved: [], failed: {}, approvedNow: false },
  ]);
  const got = await loadRunApprovals(db, refs(2));
  const two = got.get("app#2@h2")!;
  assert.deepEqual(two.approved.sort(), [1, 2, 3]);
  assert.equal(two.runs.length, 1);
  assert.ok(two.approvedAt !== null);
  assert.equal(got.get("app#1@h1b")!.reread, false);
  assert.equal(got.get("app#1@h1b")!.approvedAt, null);
  return null;
});
