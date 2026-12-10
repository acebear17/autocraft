// A stopped run keeps its passes record (task_runs.pass_record) while its task is live, as the task's next try goes on from it;
// an infra end keeps its record too. The task's end drops the records of its ended runs, except a done task's last run, whose
// record is the only cost record of a review that ended after a stop or an infra end (scripts/review-cost.mjs); a run ending
// after its task was cancelled keeps none. A run not yet ended keeps its record through the task's end, as its own end reads it
// to withdraw its calls. The upgrade drops the records that ended runs of ended tasks kept before, but for done tasks' last runs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { connectDb, dbFor } from "./helpers/raw-db.ts";
import { connect } from "../src/db.ts";
import { PASS_RECORDS_ENDED_DONE, passRecordsEndedSqlite } from "../src/db/pass-records-ended.ts";
import { endRun, insertRun, insertTask, moveTask } from "../src/data/task/index.ts";
import { loadPassRecord, savePassRecord } from "../src/data/task/sessions.ts";
import type { Db } from "../src/db/index.ts";
import type { PassRecord } from "../src/task/contract.ts";

const HEAD = "a".repeat(40);
const at = (m: number): string => new Date(Date.UTC(2026, 11, 7, 12, m)).toISOString();
const record = (n: number): PassRecord => ({ plan: { step: n }, calls: { [`pass-${n}`]: { call: String(100 + n), login: "runner" } } });

async function runningTask(db: Db, number: number) {
  const task = await insertTask(db, { item: { repo: "app", number }, kind: "implement", scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD }, at(0));
  assert.ok(await moveTask(db, task.id, ["queued"], { state: "running", at: at(1) }));
  return task;
}

async function runWithRecord(db: Db, taskId: number, n: number) {
  const run = await insertRun(db, { taskId, try: n, runner: { login: "runner", helper: null }, callId: null, workspaceId: null, claimedAt: at(n) });
  await savePassRecord(db, run.id, record(n));
  return run;
}

for (const end of ["done", "cancelled"] as const) {
  test(`a stopped run's passes record stays through a later infra run of its task and goes when the task ends ${end}`, async () => {
    const db = await connectDb(":memory:");
    const task = await runningTask(db, end === "done" ? 1 : 2);
    const first = await runWithRecord(db, task.id, 1);
    assert.ok(await endRun(db, first.id, { end: "stopped", limit: "cap", error: "the session reached its cap", note: "" }, { at: at(2) }));
    assert.ok(await moveTask(db, task.id, ["running"], { state: "queued", at: at(3) }));
    assert.ok(await moveTask(db, task.id, ["queued"], { state: "running", at: at(4) }));
    const second = await runWithRecord(db, task.id, 2);
    assert.ok(await endRun(db, second.id, { end: "infra", layer: "runner", error: "the runner went away" }, { at: at(5) }));
    assert.deepEqual(await loadPassRecord(db, first.id), record(1), "the next try of a live task goes on from the stopped run");
    assert.deepEqual(await loadPassRecord(db, second.id), record(2));

    assert.ok(await moveTask(db, task.id, ["running"], { state: "queued", at: at(6) }));
    assert.deepEqual(await loadPassRecord(db, first.id), record(1), "a requeued task is still live");
    assert.ok(await moveTask(db, task.id, ["queued"], { state: "running", at: at(7) }));
    assert.ok(await moveTask(db, task.id, ["running"], { state: end, at: at(8), ...(end === "done" && { outcome: "pushed" as const }) }));
    assert.equal(await loadPassRecord(db, first.id), null);
    if (end === "done") assert.deepEqual(await loadPassRecord(db, second.id), record(2), "a done task's last run keeps the review's cost record");
    else assert.equal(await loadPassRecord(db, second.id), null);
    await db.close();
  });
}

test("an unfinished run keeps its passes record through its task's cancel, and drops it when it ends after", async () => {
  const db = await connectDb(":memory:");
  const task = await runningTask(db, 3);
  const other = await runningTask(db, 4);
  const run = await runWithRecord(db, task.id, 1);
  const live = await runWithRecord(db, other.id, 1);
  assert.ok(await moveTask(db, task.id, ["running"], { state: "cancelled", at: at(2) }));
  assert.deepEqual(await loadPassRecord(db, run.id), record(1), "the run's end withdraws the calls its record names");
  assert.ok(await endRun(db, run.id, { end: "infra", layer: "runner", error: `the job was stopped: task ${task.id} is cancelled` }, { at: at(3) }));
  assert.equal(await loadPassRecord(db, run.id), null);

  assert.ok(await endRun(db, live.id, { end: "infra", layer: "runner", error: "the runner went away" }, { at: at(3) }));
  assert.deepEqual(await loadPassRecord(db, live.id), record(1), "a live task's infra end keeps its record until the task ends");
  await db.close();
});

test("at the upgrade, the passes records of ended runs of ended tasks are dropped; live tasks, done tasks' last runs and unfinished runs keep theirs", async () => {
  const sync = connect(":memory:");
  sync.prepare("DELETE FROM main.settings WHERE key = ?").run(PASS_RECORDS_ENDED_DONE); // opening the database ran it on no rows
  const db = await dbFor(sync);
  const done = await runningTask(db, 5), queued = await runningTask(db, 6), cancelled = await runningTask(db, 7);
  const endedOfDone = await runWithRecord(db, done.id, 1);
  const lastOfDone = await runWithRecord(db, done.id, 2);
  const endedOfQueued = await runWithRecord(db, queued.id, 1);
  const openOfCancelled = await runWithRecord(db, cancelled.id, 1);
  // Rows as an older release left them: ended runs with their record, and tasks ended around them.
  sync.prepare("UPDATE main.task_runs SET ended_at = ?, end_kind = 'infra' WHERE id IN (?, ?, ?)").run(at(2), endedOfDone.id, lastOfDone.id, endedOfQueued.id);
  sync.prepare("UPDATE main.tasks SET state = 'done', ended_at = ? WHERE id = ?").run(at(3), done.id);
  sync.prepare("UPDATE main.tasks SET state = 'queued' WHERE id = ?").run(queued.id);
  sync.prepare("UPDATE main.tasks SET state = 'cancelled', ended_at = ? WHERE id = ?").run(at(3), cancelled.id);
  passRecordsEndedSqlite(sync);
  passRecordsEndedSqlite(sync); // a second run changes nothing
  assert.equal(await loadPassRecord(db, endedOfDone.id), null);
  assert.deepEqual(await loadPassRecord(db, lastOfDone.id), record(2), "a done task's last run keeps the review's cost record");
  assert.deepEqual(await loadPassRecord(db, endedOfQueued.id), record(1));
  assert.deepEqual(await loadPassRecord(db, openOfCancelled.id), record(1));
});
