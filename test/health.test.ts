import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { dbReady, serveHealth } from "../src/health.ts";
import { testDatabase, testDb } from "./test-db.ts";

test("healthz answers while the process is up; readyz follows the database", async () => {
  const db = await testDb();
  const server = createServer((req, res) => void (async () => {
    if (!await serveHealth(req, res, async () => await dbReady(db))) res.writeHead(404).end();
  })());
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    for (const p of ["/healthz", "/readyz"]) assert.equal((await fetch(base + p)).status, 200);
    assert.equal((await fetch(base + "/healthz", { method: "POST" })).status, 404);
    assert.equal((await fetch(base + "/other")).status, 404);
    await db.close();
    assert.equal((await fetch(base + "/healthz")).status, 200);
    const r = await fetch(base + "/readyz");
    assert.equal(r.status, 503);
    assert.equal(await r.text(), "not ready\n");
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("the workspace-start check's since is when the current run of start-deadline failures began", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  const { computeChecks } = await import("../src/health-checks.ts");
  const { START_DEADLINE_WINDOW_MS } = await import("../src/data/views/health.ts");
  try {
    const nowMs = Date.now(), min = 60_000, ago = (ms: number) => new Date(nowMs - ms).toISOString();
    const check = async () => (await computeChecks(db, nowMs)).find((c) => c.id === "workspace-start")!;
    const fail = async (msAgo: number, result: object) => await db.run(db.k.insertInto("workspace_calls")
      .values({ workspace_id: 1, tool: "shell", args: "{}", state: "failed", result: JSON.stringify(result), created_at: ago(msAgo + 1000), finished_at: ago(msAgo) }));
    assert.equal((await check()).state, "ok", "no failures");
    await fail(10 * min, { start: "relay" });
    const one = await check();
    assert.equal(one.state, "warn", "one recent failure");
    assert.ok(Date.parse(one.since!) > nowMs - START_DEADLINE_WINDOW_MS, "one failure has not been on for the whole window");
    const isolated = 5 * 60 * min;
    for (const m of [40, 80, 110]) await fail(m * min, { start: "exec" });
    await fail(isolated, { start: "exec" });
    await fail(20 * min, { text: "some other failure" });
    const run = await check();
    assert.equal(run.state, "warn");
    assert.ok(Date.parse(run.since!) < nowMs - START_DEADLINE_WINDOW_MS, "failures closer together than the window go back past it");
    assert.ok(Date.parse(run.since!) > nowMs - isolated, "the run stops at a gap as long as the window");
    const inWindow = [10, 40, 80, 110, 300].filter((m) => m * min <= START_DEADLINE_WINDOW_MS).length;
    assert.equal(run.count, inWindow, "the count is of the window's start-deadline failures");
    const day = 24 * 60 * min;
    for (let m = 120; m <= 30 * 60; m += 30) if (m !== 40 && m !== 80 && m !== 110) await fail(m * min, { start: "exec" });
    const long = await check();
    assert.ok(Date.parse(long.since!) < nowMs - day, "a run of failures longer than a day goes back past it");
    assert.equal(long.since, ago(30 * 60 * min), "the long run goes back to its first failure");
  } finally {
    await t.close();
  }
});

test("the job-workers check warns while jobs wait under job_host workers with no worker running, for a worker over its limits, and for a job no running worker can read", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  const { computeChecks } = await import("../src/health-checks.ts");
  const { saveSettings } = await import("../src/data/control/settings.ts");
  const { beatJobWorker } = await import("../src/data/jobs/index.ts");
  try {
    const nowMs = Date.now(), ago = (ms: number) => new Date(nowMs - ms).toISOString();
    const check = async () => (await computeChecks(db, nowMs)).find((c) => c.id === "job-workers")!;
    const job = Number((await db.get(db.k.insertInto("jobs").values({ step: "review", params: "{}", requested_by: "boss", requested_at: ago(60_000), state: "queued" }).returning("id")))!.id);
    assert.equal((await check()).state, "ok", "under job_host runner the runner runs the queued job");
    await saveSettings(db, [{ key: "job_host", value: "workers" }], "test");
    const stale = await check();
    assert.equal(stale.state, "warn", "jobs queued under workers with no worker running");
    assert.match(stale.text, /no job worker has reported/);
    const worker = (o: { saved?: number; overSince?: string | null }) => beatJobWorker(db, { id: "pod-a:1", version: "v", saved_version: o.saved ?? 2, started_at: ago(3_600_000), beat_at: ago(1000), active: 0, room: 4, rss_mb: 100, lag_ms: 0, draining: false, over_since: o.overSince ?? null });
    await worker({});
    assert.equal((await check()).state, "ok", "a running worker takes them");
    await worker({ overSince: ago(5000) });
    assert.equal((await check()).state, "ok", "a worker briefly over its limits");
    await worker({ overSince: ago(120_000) });
    assert.match((await check()).text, /over the event-loop delay or memory limit/, "a worker that stays over them");
    await worker({});
    await db.run(db.k.updateTable("jobs").set({ saved_version: 3, dispatched_at: ago(11 * 60_000), dispatch_rank: 1 }).where("id", "=", job));
    const old = await check();
    assert.equal(old.state, "warn", "a dispatched job whose saved state no running worker reads");
    assert.match(old.text, new RegExp(`Job ${job} has waited`));
    await worker({ saved: 3 });
    assert.equal((await check()).state, "ok", "a worker of its version takes it");
  } finally {
    await t.close();
  }
});
