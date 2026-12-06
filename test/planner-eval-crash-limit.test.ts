// Once an eval job ends past its crash-resume limit (RUNNER_CRASHED), it counts as a failure and the eval lane waits
// for an operator to start the step again instead of queueing another eval every 55 minutes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadLaneInputs, loadStepRuns, RUNNER_CRASHED, RUNNER_STOPPED } from "../src/data/jobs/index.ts";
import { setEvalRepo } from "../src/eval/schedule.ts";
import { detectAutopilot, LANES, planCtx } from "../src/runner/autopilot.ts";
import { world } from "./world-db.ts";

test("eval lane stops re-queueing after RUNNER_CRASHED and counts it as a step failure", async () => {
  const w = await (await world()).repo();
  await setEvalRepo(w.db, "app", "op");
  const evalLane = LANES.find((l) => l.name === "eval")!;
  const nowMs = Date.now();
  const twoHoursAgo = new Date(nowMs - 2 * 3_600_000).toISOString();

  // RUNNER_STOPPED is excluded from failure counts; RUNNER_CRASHED is counted.
  const stoppedId = Number((await w.db.get(w.db.k.insertInto("jobs").values({
    step: "eval", params: JSON.stringify({ repo: "app" }), repo: "app", requested_by: "pipeline",
    requested_at: twoHoursAgo, state: "failed", started_at: twoHoursAgo, ended_at: twoHoursAgo, error: RUNNER_STOPPED,
  }).returning("id")))!.id);
  const crashedId = Number((await w.db.get(w.db.k.insertInto("jobs").values({
    step: "eval", params: JSON.stringify({ repo: "app" }), repo: "app", requested_by: "pipeline",
    requested_at: twoHoursAgo, state: "failed", started_at: twoHoursAgo, ended_at: twoHoursAgo, error: RUNNER_CRASHED,
  }).returning("id")))!.id);

  const inputs = await loadLaneInputs(w.db, nowMs);
  assert.deepEqual(inputs.streaks.filter((s) => s.step === "eval").map((s) => s.id), [crashedId]);
  const runs = await loadStepRuns(w.db, { requestedBy: "pipeline", sinceDays: 7, window: 5000, last: 5, nowMs });
  assert.deepEqual(runs.filter((r) => r.step === "eval").map((r) => r.id), [crashedId]);
  assert.notEqual(stoppedId, crashedId);

  const ctx = await planCtx(w.db);
  assert.deepEqual(await evalLane.detect(w.db, ctx), []);
  assert.equal(ctx.notes.eval, "waiting for an operator to start the step again");

  const detected = await detectAutopilot(w.db, { lanes: [evalLane], nowMs });
  assert.deepEqual(detected.proposals, []);
  assert.equal(detected.status?.eval, "waiting for an operator to start the step again");

  // Once an operator starts eval again and it ends cleanly, the lane resumes its normal schedule.
  await w.db.run(w.db.k.insertInto("jobs").values({
    step: "eval", params: JSON.stringify({ repo: "app" }), repo: "app", requested_by: "op",
    requested_at: twoHoursAgo, state: "done", started_at: twoHoursAgo, ended_at: twoHoursAgo,
  }));
  const resumedCtx = await planCtx(w.db);
  assert.deepEqual(await evalLane.detect(w.db, resumedCtx), [{ step: "eval", params: { repo: "app" } }]);
  assert.equal(resumedCtx.notes.eval, undefined);
});
