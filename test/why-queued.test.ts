import assert from "node:assert/strict";
import { test } from "node:test";
import { testDatabase } from "./test-db.ts";

test("a queued job whose saved state is newer than the job host reads gets the saved-state reason; a current one does not", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  const { queuedJobWaits } = await import("../src/runner/why-queued.ts");
  const { saveSettings } = await import("../src/data/control/settings.ts");
  const { beatJobWorker } = await import("../src/data/jobs/index.ts");
  const { SAVED_STATE_VERSION } = await import("../src/runner/saved-state.ts");
  try {
    const nowMs = Date.now(), at = new Date(nowMs).toISOString();
    const job = async (repo: string, saved: number) => Number((await db.get(db.k.insertInto("jobs")
      .values({ step: "labels-ensure", params: JSON.stringify({ repo }), repo, requested_by: "boss", requested_at: at, state: "queued", saved_version: saved }).returning("id")))!.id);
    const tooNew = await job("o/a", SAVED_STATE_VERSION + 1), current = await job("o/b", SAVED_STATE_VERSION);
    const waits = () => queuedJobWaits(db, [tooNew, current], { shown: true, nowMs });
    const savedLine = /saved state is version/;

    const runner = await waits();
    assert.match(runner.get(tooNew) ?? "", savedLine, "under job_host runner this build does not claim a newer saved state");
    assert.equal(runner.get(current), undefined, "a job this build reads waits for nothing");

    await saveSettings(db, [{ key: "job_host", value: "workers" }], "test");
    const worker = (saved: number) => beatJobWorker(db, { id: "pod-a:1", version: "v", saved_version: saved, started_at: at, beat_at: at, active: 0, room: 4, rss_mb: 100, lag_ms: 0, draining: false, over_since: null });
    await worker(SAVED_STATE_VERSION);
    const old = await waits();
    assert.match(old.get(tooNew) ?? "", savedLine, "no fresh worker reads its saved state");
    assert.doesNotMatch(old.get(current) ?? "", savedLine);

    await worker(SAVED_STATE_VERSION + 1);
    const fresh = await waits();
    for (const id of [tooNew, current]) assert.doesNotMatch(fresh.get(id) ?? "", savedLine, "a fresh worker of the newer version reads both");
  } finally {
    await t.close();
  }
});
