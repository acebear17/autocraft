// Job logs stored in the database: the copy keeps the end of a long log within the cap, and the job page reads it when
// the log file is not on this disk (a dashboard that does not share the runner's).
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { JOB_LOG_KEEP_BYTES, JOB_LOG_KEEP_MS, JobLogCopy, JobLogs, pruneJobLogs, storedLogTail } from "../src/runner/job-log.ts";
import { jobDetail } from "../src/runner/jobs.ts";

test("a long job log keeps its end within the cap, and the job page reads it without the file", async () => {
  const dir = mkdtempSync(join(SCRATCH, "job-log-"));
  const db = await connectDb(join(dir, "jobs.db"));
  try {
    const path = join(dir, "job.log");
    const t = new Date().toISOString();
    const id = Number((await db.get(db.k.insertInto("jobs").values({ step: "test-echo", params: "{}", requested_by: "boss", requested_at: t, state: "running", started_at: t, log_path: path })
      .returning("id")))!.id);
    const copy = JobLogCopy.open(id, path);
    const logs = new JobLogs();
    const line = (i: number) => `line ${i} ${"x".repeat(1000)}\n`;
    let n = 0;
    for (let batch = 0; batch < 20; batch++) {
      for (let i = 0; i < 30; i++) appendFileSync(path, line(n++));
      await logs.copy(db, [copy], true);
    }
    appendFileSync(path, "the last line, unfinished");
    await logs.copy(db, [copy], true);

    const chunks = await db.all(db.k.selectFrom("job_log_chunks").select("chunk").where("job_id", "=", id));
    const stored = chunks.reduce((a, c) => a + Buffer.byteLength(c.chunk), 0);
    assert.ok(n * 1000 > 2 * JOB_LOG_KEEP_BYTES, "the log is longer than the cap");
    assert.ok(stored < 2 * JOB_LOG_KEEP_BYTES, `kept ${stored} bytes`);

    rmSync(path);
    const j = await jobDetail(db, id);
    assert.ok(j.log!.endsWith("the last line, unfinished"), j.log!.slice(-80));
    assert.ok(j.log!.includes(`line ${n - 1} `));
    assert.match(j.log!, /^line \d+ /, "the shown text starts at a whole line");
    assert.equal(j.logTruncated, true);
    // Stored chunks go after 90 days, while the job row stays.
    assert.equal(await pruneJobLogs(db, Date.now()), 0);
    assert.equal(await pruneJobLogs(db, Date.now() + JOB_LOG_KEEP_MS + 60_000), chunks.length);
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a log chunk with a NUL byte is copied without it, and the next chunk still starts at the right offset", async () => {
  const dir = mkdtempSync(join(SCRATCH, "job-log-"));
  const db = await connectDb(join(dir, "jobs.db"));
  try {
    const path = join(dir, "job.log");
    const t = new Date().toISOString();
    const id = Number((await db.get(db.k.insertInto("jobs").values({ step: "test-echo", params: "{}", requested_by: "boss", requested_at: t, state: "running", started_at: t, log_path: path })
      .returning("id")))!.id);
    const copy = JobLogCopy.open(id, path);
    const logs = new JobLogs();
    appendFileSync(path, "a\u0000b\u0007c\td\n");
    await logs.copy(db, [copy], true);
    appendFileSync(path, "second\n");
    await logs.copy(db, [copy], true);
    const rows = await db.all(db.k.selectFrom("job_log_chunks").select(["chunk", "start", "next_start"]).where("job_id", "=", id).orderBy("seq"));
    assert.equal(rows[0]!.chunk, "abc\td\n");
    assert.equal(Number(rows[1]!.start), Number(rows[0]!.next_start));
    assert.equal(rows[1]!.chunk, "second\n");
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a run that gave its job up stores its last lines while the next run copies its own, on another host or on the same file in any process, and no text is lost or stored twice", async () => {
  const dir = mkdtempSync(join(SCRATCH, "job-log-"));
  const db = await connectDb(join(dir, "jobs.db"));
  try {
    const t = new Date().toISOString();
    const id = Number((await db.get(db.k.insertInto("jobs").values({ step: "test-echo", params: "{}", requested_by: "boss", requested_at: t, state: "running", started_at: t, log_path: null })
      .returning("id")))!.id);
    // Two hosts (pods), each with its own disk: the job's log file on each is the same path name in a different directory.
    const a = new JobLogs(), b = new JobLogs();
    const onA = join(dir, "a.log"), onB = join(dir, "b.log");
    const long = `first run ${"x".repeat(200)}\n`;
    const first = JobLogCopy.open(id, onA, 1);
    appendFileSync(onA, long);
    await a.copy(db, [first], true);
    // Parked and claimed again on B, whose first copy runs before the first run's last copy is stored.
    const second = JobLogCopy.open(id, onB, 2, true);
    appendFileSync(onB, "second run\n");
    await b.copy(db, [second], true);
    appendFileSync(onA, "first run, last line\n");
    await a.copy(db, [first], true);
    appendFileSync(onB, "second run, later\n");
    await b.copy(db, [second], true);
    // The second run ends and the job is claimed again on B, on the same file, before that run's last copy is stored.
    appendFileSync(onB, "second run, last line\n");
    const third = JobLogCopy.open(id, onB, 3, true);
    await b.copy(db, [second], true);
    appendFileSync(onB, "third run\n");
    await b.copy(db, [third], true);
    // Claimed again on A by a new process: its file holds the first run's text, more bytes than the stored log ends at in B's file.
    const fourth = JobLogCopy.open(id, onA, 4, true);
    appendFileSync(onA, "fourth run\n");
    await new JobLogs().copy(db, [fourth], true);
    const tail = await storedLogTail(db, id, 4096);
    assert.equal(tail?.log, `${long}first run, last line\nsecond run\nsecond run, later\nsecond run, last line\nthird run\nfourth run\n`);
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
