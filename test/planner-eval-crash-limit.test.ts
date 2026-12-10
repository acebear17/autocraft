// An eval job the runner kept going down under fails at the crash limit with an error the planner counts, and no new eval is queued
// until an operator acknowledges its warning: without that, the eval lane queued the same failing run every interval.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ackDeadline, deadlineStops, detectAutopilot, failureBackoff, LANES } from "../src/runner/autopilot.ts";
import { recoverJobs, RUNNER_CRASH_LIMIT } from "../src/runner/lifecycle.ts";
import { MAX_RESUMES } from "../src/runner/resuming.ts";
import { EVAL_EVERY_MS, setEvalRepo } from "../src/eval/schedule.ts";
import { reportingTaskRunner } from "./fake-runner.ts";
import { world } from "./world-db.ts";

test("an eval job recovered past its crash limit holds the next eval until an operator acknowledges it", async () => {
  const w = await (await world()).repo();
  const db = w.db;
  await setEvalRepo(db, "app", "op");
  // The eval calls Claude: a Task Runner that takes the repo lets the planner queue it.
  await reportingTaskRunner(db);
  const lanes = LANES.filter((l) => l.name === "eval");
  const asked = new Date(Date.now() - 2 * EVAL_EVERY_MS).toISOString();
  const id = Number((await db.get(db.k.insertInto("jobs").values({
    step: "eval", params: JSON.stringify({ repo: "app" }), repo: "app", requested_by: "pipeline", requested_at: asked, state: "running", started_at: asked,
    resumes: MAX_RESUMES, crash_resumes: MAX_RESUMES,
  }).returning("id")))!.id);

  // A runner that is gone (no stop begun) left it running: it may not resume again.
  await recoverJobs(db, { skip: () => false, stop: () => {}, log: () => {} });
  const row = (await db.get(db.k.selectFrom("jobs").select(["state", "error"]).where("id", "=", id)))!;
  assert.deepEqual([row.state, row.error], ["failed", RUNNER_CRASH_LIMIT]);
  assert.ok(await failureBackoff(db, "eval", Date.now(), { repo: "app" }), "the crash-limit end counts as the step's failure");
  // Long past any failure backoff: only the crash limit holds the eval.
  await db.run(db.k.updateTable("jobs").set({ ended_at: new Date(Date.now() - 86_400_000).toISOString() }).where("id", "=", id));

  const held = await detectAutopilot(db, { lanes });
  assert.deepEqual(held.proposals, []);
  assert.match(held.status?.eval ?? "", /acknowledges/);
  assert.deepEqual((await deadlineStops(db)).map((d) => [d.step, d.jobId]), [["eval", id]], "the end warns until acknowledged");

  // A later eval that was cancelled, and more newer jobs than the deadline stops look back over: the hold and its warning stay.
  const later = { params: "{}", requested_by: "op", requested_at: asked, ended_at: asked };
  await db.run(db.k.insertInto("jobs").values({ ...later, step: "eval", state: "cancelled" }));
  await db.run(db.k.insertInto("jobs").values({ ...later, id: id + 10_000, step: "rank", state: "done" }));
  assert.deepEqual((await detectAutopilot(db, { lanes })).proposals, []);
  assert.deepEqual((await deadlineStops(db)).map((d) => [d.step, d.jobId]), [["eval", id]]);

  await ackDeadline(db, "eval", "op");
  assert.deepEqual(await deadlineStops(db), []);
  assert.deepEqual((await detectAutopilot(db, { lanes })).proposals.map((p) => [p.step, p.params.repo]), [["eval", "app"]]);
});
