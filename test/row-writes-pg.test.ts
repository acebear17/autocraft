// Writes that take only their row locks (WriteOptions.rows) on Postgres: they finish while another session holds the
// writer lock, also in a fenced process, and wait for it again once `row_writes` is "off"; a model call's transcript is
// stored while a long write transaction holds the writer lock. Runs only against a server (AUTOCRAFT_TEST_PG_URL; scripts/pg-test.sh).
import { test } from "node:test";
import assert from "node:assert/strict";
import { takeLease } from "../src/db/leader.ts";
import { isFenced, setFence } from "../src/db/fence.ts";
import { isLockTimeout } from "../src/db/errors.ts";
import { atomically } from "../src/db/rows.ts";
import { addTranscriptWait, appendLiveChunk, insertTranscript, loadLiveChunks, loadRunTranscripts } from "../src/data/inference/index.ts";
import type { Db } from "./helpers/raw-db.ts";
import { needsPg, testDatabase } from "./test-db.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Holds the writer lock on `db` until `release` is called (or `ms` passed); a global write holds it in either write mode. */
function holdWriter(db: Db, ms = 60_000): { release: () => void; done: Promise<unknown> } {
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; setTimeout(r, ms).unref(); });
  const done = db.write(async () => {
    await db.prepare("INSERT INTO settings (key, value) VALUES ('holder', '1') ON CONFLICT (key) DO NOTHING").run();
    await held;
  }, { global: true });
  return { release, done };
}

test("a row-lock-only write finishes while another session holds the writer lock, and waits for it with row_writes off", { skip: needsPg }, async () => {
  const t = await testDatabase("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE leader_leases (role TEXT PRIMARY KEY, holder TEXT NOT NULL, epoch BIGINT NOT NULL, expires_ms BIGINT NOT NULL); CREATE TABLE marks (n INTEGER)");
  try {
    const [a, b] = [await t.open(), await t.open()];
    setFence({ role: "runner", epoch: Number((await takeLease(b, "runner", "me", 60_000))!.epoch) });
    const rowWrite = (n: number, lockTimeoutMs: number) => b.write(() => b.prepare("INSERT INTO marks (n) VALUES (?)").run(n), { rows: true, lockTimeoutMs });

    let h = holdWriter(a);
    await sleep(100);
    const t0 = Date.now();
    await rowWrite(1, 5_000);
    assert.ok(Date.now() - t0 < 2_000, "the write did not wait for the writer lock");
    h.release();
    await h.done;

    await b.prepare("INSERT INTO settings (key, value) VALUES ('row_writes', 'off')").run();
    h = holdWriter(a);
    await sleep(100);
    await assert.rejects(rowWrite(2, 300), (e) => isLockTimeout(e), "with row_writes off the write waits for the writer lock");
    h.release();
    await h.done;
    await rowWrite(3, 5_000);
    assert.deepEqual((await b.prepare("SELECT n FROM marks ORDER BY n").all()).map((r) => Number(r.n)), [1, 3]);
  } finally {
    setFence(null);
    await t.close();
  }
});

test("a fenced one-statement row write goes in one round trip with its BEGIN, fence check and COMMIT", { skip: needsPg }, async () => {
  const t = await testDatabase("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE leader_leases (role TEXT PRIMARY KEY, holder TEXT NOT NULL, epoch BIGINT NOT NULL, expires_ms BIGINT NOT NULL); CREATE TABLE marks (n INTEGER)");
  try {
    const db = await t.open();
    setFence({ role: "runner", epoch: Number((await takeLease(db, "runner", "me", 60_000))!.epoch) });
    const lone = (n: number) => db.meter(() => atomically(db, 1, () => db.prepare("INSERT INTO marks (n) VALUES (?)").run(n)));
    const { value, stats } = await lone(1);
    assert.equal(value.changes, 1);
    assert.equal(stats.roundTrips, 1, "BEGIN, the fence check, the statement and COMMIT went as one message");
    // Another copy took the lease: the same write is refused, and writes nothing.
    await db.prepare("UPDATE leader_leases SET epoch = epoch + 1").run();
    await assert.rejects(lone(2), (e) => isFenced(e));
    assert.deepEqual((await db.prepare("SELECT n FROM marks ORDER BY n").all()).map((r) => Number(r.n)), [1]);
  } finally {
    setFence(null);
    await t.close();
  }
});

test("a model call's transcript and live events are stored while the writer lock is held for 5 s", { skip: needsPg }, async () => {
  const t = await testDatabase();
  try {
    const long = await t.open({ app: true });
    const remote = await t.open({ app: true, rowWrites: true });
    const run = await remote.prepare(`INSERT INTO agent_runs (step, stage, prompt_id, prompt_version, provider, model, state, started_at)
      VALUES ('task', 1, 'p', '1', 'claude', 'm', 'running', '2026-12-01T00:00:00Z') RETURNING id`).get() as { id: number };
    const runId = Number(run.id);
    const h = holdWriter(long, 5_000);
    await sleep(100);
    const t0 = Date.now();
    await appendLiveChunk(remote, { runId, callId: 7, lines: ["{}"], omitted: 0, atMs: t0 }, 1 << 20);
    await addTranscriptWait(remote, "hash", { runId, callId: 7, attempt: 1, outcome: "done", root: null }, t0 + 60_000, t0);
    await insertTranscript(remote, {
      runId, callId: 7, attempt: 1, outcome: "done", store: "local", bucket: null, objectKey: "k", bytes: 1, rawBytes: 1, sha256: "x", lines: 1, toolCount: 0, lastTool: null, createdAt: new Date(t0).toISOString(),
    });
    assert.ok(Date.now() - t0 < 2_000, "the writes did not wait for the writer lock");
    h.release();
    await h.done;
    assert.equal((await loadRunTranscripts(remote, runId)).length, 1);
    assert.equal((await loadLiveChunks(remote, runId)).length, 0, "the stored transcript replaced the live events");
  } finally {
    await t.close();
  }
});
