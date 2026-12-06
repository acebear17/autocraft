// autocraft#988: a burst of give-backs from one Task Runner whose calls are retried elsewhere is no step failure, a task that keeps
// being given back is, runs of cancelled tasks are none, and the give-back reason names the readiness the runner reported.
// A give-back does not raise the task's try count, so the fixtures give its retry the same try, as the claim does.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { EvalFacts } from "../src/data/eval/index.ts";
import { detect } from "../src/eval/detect.ts";
import { queryDb } from "../src/db/query-db.ts";
import { dropSnapshotCache } from "../src/data/runners/snapshot-cache.ts";
import { DROP_DEDUPE_MS, DROP_LIMIT } from "../src/remote/cooloff.ts";
import { GIVE_BACK_AFTER_MS, giveBackCheck } from "../src/runner/core-route.ts";
import { GIVEN_BACK, INFRA_BACKOFF_MS } from "../src/task/contract.ts";
import { both, NOW as RNOW, seedRunners } from "./data/runners-helpers.ts";

const M = 60_000, H = 60 * M, NOW = Date.parse("2026-12-05T12:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
type Run = EvalFacts["taskRuns"][number];
const facts = (taskRuns: Run[]): EvalFacts => ({ queuedCalls: [], runners: [], liveJobs: [], endedJobs: [], audit: [], merged: [], builds: [], taskRuns, firstCalls: [], podPhases: [] });
const backErr = `${GIVEN_BACK} alice's Task Runner can no longer take it (not-ready)`;

/** The runs the step-failing detector reports, as `key: n runs`. */
const stepFailing = (runs: Run[]): string[] =>
  detect({ facts: facts(runs), checks: [], nowMs: NOW, runnerFreshMs: 0 }).filter((g) => g.detector === "step-failing").map((g) => `${g.key}: ${g.evidence.length} runs`);

function runsOf() {
  let id = 0;
  const runs: Run[] = [];
  const run = (taskId: number, n: number, claimed: number, o: Partial<Run>): void => {
    runs.push({ id: ++id, taskId, kind: "review", repo: "app", number: 100 + taskId, taskState: "running", taskNotBefore: null, try: n, claimedAt: iso(claimed), endedAt: null, endKind: null, outcome: null, layer: null, error: null, workspaceId: null, firstCallId: null, ...o });
  };
  const back = (taskId: number, n: number, end: number, o: Partial<Run> = {}): void => run(taskId, n, end - 10 * M, { endedAt: iso(end), endKind: "infra", layer: "runner", error: backErr, ...o });
  return { runs, run, back };
}

test("step-failing: give-backs whose next try started at once are no step failure; a task given back 3 times in a row is", () => {
  // 25 review tasks: each first try given back by alice's runner within one minute; the next try started at once elsewhere and ended done.
  const burst = runsOf();
  for (let t = 1; t <= 25; t++) {
    const end = NOW - 3 * H + t * 2_000;
    burst.back(t, 1, end);
    burst.run(t, 1, end + 1_000, { endedAt: iso(end + 20 * M), endKind: "outcome", outcome: "done" });
  }
  assert.deepEqual(stepFailing(burst.runs), [], "a retried burst of give-backs is no step failure");

  // One task given back 3 times in a row is a problem, even when each next try started at once.
  const stuck = runsOf();
  for (let n = 1; n <= 3; n++) stuck.back(99, 1, NOW - 2 * H + n * 11 * M);
  stuck.run(99, 1, NOW - 2 * H + 3 * 11 * M + 1_000, {});
  assert.equal(stepFailing(stuck.runs).length, 1, "a task that keeps being given back is reported");

  // Two give-backs in a row, each retried at once, stay below the streak.
  const twice = runsOf();
  for (const t of [1, 2]) {
    for (let n = 1; n <= 2; n++) twice.back(t, 1, NOW - 2 * H + t * M + n * 11 * M);
    twice.run(t, 1, NOW - 2 * H + t * M + 2 * 11 * M + 1_000, { endedAt: iso(NOW - H), endKind: "outcome", outcome: "done" });
  }
  assert.deepEqual(stepFailing(twice.runs), [], "give-backs broken by a try that ran are no streak");
});

test("step-failing: runs of cancelled tasks are no step failure", () => {
  const cancelled = runsOf();
  for (let t = 1; t <= 6; t++) {
    const end = NOW - 3 * H + t * M;
    cancelled.run(t, 1, end - 10 * M, { endedAt: iso(end), endKind: "infra", layer: "runner", error: `the job was stopped: task ${t} is cancelled` });
  }
  assert.deepEqual(stepFailing(cancelled.runs), [], "a stopped job of a cancelled task is no failure of its step");
});

test("step-failing: a give-back waiting in the queue or cancelled does not count, while a lost or backed-off retry does", () => {
  // Waiting for runner or workspace room past the backoff: claimed 10 min later, still queued now, or cancelled after the give-back.
  const waiting = runsOf();
  for (let t = 1; t <= 5; t++) {
    const end = NOW - 2 * H + t * M;
    waiting.back(t, 1, end, { taskState: "done" });
    waiting.run(t, 1, end + 10 * M, { taskState: "done", endedAt: iso(end + 20 * M), endKind: "outcome", outcome: "done" });
  }
  for (let t = 6; t <= 10; t++) waiting.back(t, 1, NOW - 2 * H + t * M, { taskState: "queued", taskNotBefore: iso(NOW - 2 * H + t * M) });
  for (let t = 11; t <= 15; t++) waiting.back(t, 1, NOW - 2 * H + t * M, { taskState: "cancelled" });
  assert.deepEqual(stepFailing(waiting.runs), [], "queued retries, late claims and cancelled tasks after give-back are no step failure");

  // Three tasks whose retries did not go on: one backed off past the slack, one ended done without another run, one stuck running past the slack.
  const lost = runsOf();
  lost.back(1, 1, NOW - 2 * H, { taskState: "queued", taskNotBefore: iso(NOW - 2 * H + INFRA_BACKOFF_MS[0]! + M) });
  lost.back(2, 1, NOW - 2 * H + M, { taskState: "done" });
  lost.back(3, 1, NOW - 2 * H + 2 * M, { taskState: "running" });
  assert.equal(stepFailing(lost.runs).length, 1, "give-backs whose tries did not go on are reported");

  // The same three, but the latest ended just now: its retry may still be re-queued, so it does not count yet.
  const fresh = runsOf();
  fresh.back(1, 1, NOW - 2 * H, { taskState: "running" });
  fresh.back(2, 1, NOW - 2 * H + M, { taskState: "running" });
  fresh.back(3, 1, NOW - 10_000, { taskState: "running" });
  assert.deepEqual(stepFailing(fresh.runs), [], "a give-back whose retry may still be re-queued is not reported yet");
});

both("giveBackCheck: a quota-held runner's give-backs name quota-held, also once its give-backs cooled it off", async ({ db }) => {
  const q = queryDb(db);
  const [held] = await seedRunners(db, 1, { readiness: "quota-held" });
  const reasons: string[] = [];
  for (let i = 0; i <= DROP_LIMIT; i++) {
    const at = RNOW + i * (DROP_DEDUPE_MS + 60_000), back = at + GIVE_BACK_AFTER_MS;
    await q.run(q.k.updateTable("main.remote_helpers").set({ reported_at: back }).where("token_id", "=", held!));
    dropSnapshotCache(db);
    const check = giveBackCheck(db, "u0", "org/b", "top");
    assert.equal(await check(at), null);
    const why = (await check(back)) ?? "";
    reasons.push(why);
    await check.gaveBack(1000 + i, back);
  }
  const row = await q.get(q.k.selectFrom("main.remote_helpers").select("readiness").where("token_id", "=", held!));
  assert.equal(row?.readiness, "quota-held", "the runner still reports quota-held");
  for (const r of reasons) assert.match(r, /\(quota-held\)/, `every give-back names the reported state: ${JSON.stringify(reasons)}`);
});
