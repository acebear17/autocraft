// GET /api/health: what it lists, and that nothing of a private repo or of the staff's texts reaches a viewer.
import assert from "node:assert/strict";
import { test } from "node:test";
import { health } from "../src/dash/api/health.ts";
import type { Req } from "../src/dash/types.ts";
import { connectDb } from "./helpers/raw-db.ts";
import * as kx from "../src/db/kx.ts";
import { putRepos } from "./helpers/repos.ts";

const req = (role: "operator" | "viewer"): Req => ({
  method: "GET", path: "", params: {}, query: new URLSearchParams(), form: new URLSearchParams(),
  user: { login: role, role, canWrite: async () => false, canRead: async () => false }, csrf: "", nonce: "",
} as unknown as Req);

test("health lists a failing sync, a tripped breaker and failed jobs, and hides a private repo and error texts from a viewer", async () => {
  const db = await connectDb(":memory:");
  const at = (minAgo: number) => new Date(Date.now() - minAgo * 60_000).toISOString();
  await putRepos(db, [{ name: "photocraft", visibility: "public" }, { name: "secretcraft", visibility: "private" }]);
  await db.run(db.k.insertInto("tracked_repos").values([{ name: "photocraft" }, { name: "secretcraft" }]).onConflict((oc) => oc.doNothing()));
  await db.run(db.k.updateTable("tracked_repos").set({ pipeline: 1 }));
  for (const m of [30, 20, 10]) await db.run(db.k.insertInto("sync_runs").values({ started_at: at(m), ended_at: at(m - 1), mode: "full", items: 0, error: "HTTP 502 from GitHub" }));
  await db.run(db.k.insertInto("stage_trips").values({ stage: "outside-surge", reason: "40 new items from outside authors in an hour, most in secretcraft", tripped_at: at(5), active: 1, evidence: "[\"secretcraft#3\"]" }));
  for (const repo of ["photocraft", "secretcraft"]) await db.run(db.k.insertInto("jobs").values({ step: "opus-review", params: "{}", requested_by: "pipeline", requested_at: at(4), state: "failed", started_at: at(4), ended_at: at(2), error: "exit 1", repo }));

  const op = await health(db, req("operator"));
  const of = (h: typeof op, area: string) => h.problems.filter((p) => p.area === area);
  assert.match(of(op, "sync").map((p) => p.text).join("\n"), /HTTP 502/);
  assert.equal(of(op, "breaker").length, 1);
  assert.match(of(op, "jobs")[0]!.text, /2 jobs failed/);

  const viewer = await health(db, req("viewer"));
  assert.ok(!JSON.stringify(viewer).includes("secretcraft"), "nothing of the private repo");
  assert.ok(!JSON.stringify(viewer).includes("HTTP 502"), "no error text");
  assert.ok(of(viewer, "sync").length > 0 && of(viewer, "breaker").length === 1);
  assert.match(of(viewer, "jobs")[0]!.text, /1 job failed/);
});

test("an outside call made inside a transaction in the last hour warns staff only", async () => {
  const { note } = await import("../src/db/effects.ts");
  const db = await connectDb(":memory:");
  assert.ok(!(await health(db, req("operator"))).problems.some((p) => p.area === "database"));
  note("process", "a transaction", "test/health-api.test.ts:effect-site", false);
  assert.ok((await health(db, req("operator"))).problems.some((p) => p.area === "database"));
  assert.ok(!(await health(db, req("viewer"))).problems.some((p) => p.area === "database"));
});

test("polls that keep stopping at their time budget warn, and a finished poll after them clears it", async () => {
  const { syncRunMode, NO_POLL_MODE } = await import("../src/mirror.ts");
  const { saveSyncState } = await import("../src/data/mirror/sync.ts");
  const { THRESHOLDS } = await import("../src/health-checks.ts");
  const n = THRESHOLDS.pollStoppedStreak;
  const freshMin = THRESHOLDS.pollStaleMs / 60_000 / 2;
  const at = (minAgo: number) => new Date(Date.now() - minAgo * 60_000).toISOString();
  for (const finisher of [syncRunMode("search", { budget: true }), syncRunMode("search", { catchupStopped: true, budget: true })]) {
    const db = await connectDb(":memory:");
    await db.run(db.k.insertInto("tracked_repos").values([{ name: "photocraft" }]).onConflict((oc) => oc.doNothing()));
    await db.run(db.k.updateTable("tracked_repos").set({ pipeline: 1 }));
    await saveSyncState(db, { polled_at: at(freshMin) });
    const run = (m: number, mode: string | null) => db.run(db.k.insertInto("sync_runs").values({ started_at: at(m), ended_at: at(m - 0.5), mode, items: 0, error: mode ? null : "boom" }));
    // Stopped polls with no-poll rows and a failed run between them; the run order is oldest first.
    for (let i: number = n; i >= 1; i--) {
      await run(i * 10 + 5, syncRunMode("search", { stopped: true, budget: true }));
      await run(i * 10, i === 1 ? null : NO_POLL_MODE);
    }
    // A --full or --repo run never stops at a budget: it neither counts nor breaks the streak.
    await run(6, syncRunMode("per-repo", { budget: false }));
    await run(3, NO_POLL_MODE);
    const sync = async () => (await health(db, req("operator"))).problems.filter((p) => p.area === "sync");
    const warned = await sync();
    assert.equal(warned.length, 1);
    assert.equal(warned[0]!.tone, "warn");
    assert.match(warned[0]!.text, new RegExp(`${n} polls in a row stopped at the time budget`));
    assert.ok(!(await health(db, req("viewer"))).problems.some((p) => p.area === "sync" && /time budget/.test(p.text)), "a viewer gets the brief");

    await run(2, finisher);
    await saveSyncState(db, { polled_at: at(2) });
    assert.deepEqual(await sync(), [], finisher);
  }
});

test("a streak that fills the window of runs read is worded as a lower bound", async () => {
  const { syncRunMode } = await import("../src/mirror.ts");
  const { saveSyncState } = await import("../src/data/mirror/sync.ts");
  const { SYNC_RUN_WINDOW } = await import("../src/data/views/health.ts");
  const { THRESHOLDS } = await import("../src/health-checks.ts");
  const at = (minAgo: number) => new Date(Date.now() - minAgo * 60_000).toISOString();
  const db = await connectDb(":memory:");
  await db.run(db.k.insertInto("tracked_repos").values([{ name: "photocraft" }]).onConflict((oc) => oc.doNothing()));
  await saveSyncState(db, { polled_at: at(THRESHOLDS.pollStaleMs / 60_000 / 2) });
  for (let i = 0; i < SYNC_RUN_WINDOW + 5; i++) {
    await db.run(db.k.insertInto("sync_runs").values({ started_at: at(i + 1), ended_at: at(i + 0.5), mode: syncRunMode("search", { stopped: true, budget: true }), items: 0 }));
  }
  const sync = (await health(db, req("operator"))).problems.filter((p) => p.area === "sync");
  assert.equal(sync.length, 1);
  assert.match(sync[0]!.text, /^At least \d+ polls in a row/);
  assert.ok(Number(/\d+/.exec(sync[0]!.text)![0]) >= SYNC_RUN_WINDOW);
});

test("no finished poll for three backstops warns while repos are tracked", async () => {
  const { syncRunMode, NO_POLL_MODE } = await import("../src/mirror.ts");
  const { saveSyncState } = await import("../src/data/mirror/sync.ts");
  const { THRESHOLDS } = await import("../src/health-checks.ts");
  const staleMin = THRESHOLDS.pollStaleMs / 60_000;
  const at = (minAgo: number) => new Date(Date.now() - minAgo * 60_000).toISOString();
  // polled_at is old, or was never written: a tracked-only poll that leaves a repo unread finishes its run without recording it.
  for (const polledAgo of [staleMin + 5, null]) {
    for (const tracked of [true, false]) {
      const db = await connectDb(":memory:");
      if (tracked) await db.run(db.k.insertInto("tracked_repos").values([{ name: "photocraft" }]).onConflict((oc) => oc.doNothing()));
      if (polledAgo !== null) await saveSyncState(db, { polled_at: at(polledAgo) });
      // Runs of a plain tracked poll (it did not stop), the oldest one past the stale limit.
      for (const m of [staleMin + 5, 15, 4]) await db.run(db.k.insertInto("sync_runs").values({ started_at: at(m), ended_at: at(m - 1), mode: syncRunMode("tracked", { budget: true }), items: 0 }));
      await db.run(db.k.insertInto("sync_runs").values({ started_at: at(2), ended_at: at(1), mode: NO_POLL_MODE, items: 0 }));
      const sync = (await health(db, req("operator"))).problems.filter((p) => p.area === "sync");
      if (tracked) {
        assert.equal(sync.length, 1, `polled ${polledAgo}`);
        assert.equal(sync[0]!.tone, "warn");
        assert.match(sync[0]!.text, /No poll has finished/);
      } else assert.deepEqual(sync, []);
    }
  }
});
