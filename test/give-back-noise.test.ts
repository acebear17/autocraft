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
    runs.push({ id: ++id, taskId, kind: "review", repo: "app", number: 100 + taskId, try: n, claimedAt: iso(claimed), endedAt: null, endKind: null, outcome: null, layer: null, error: null, workspaceId: null, firstCallId: null, taskState: "done", moved: false, ...o });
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
    // A cancelled end (CANCELLED_LAYER), also one whose job was gone when the task was cancelled.
    cancelled.run(10 + t, 1, end - 10 * M, { endedAt: iso(end), endKind: "infra", layer: "cancelled", error: "the job that ran it ended" });
  }
  assert.deepEqual(stepFailing(cancelled.runs), [], "a stopped job of a cancelled task is no failure of its step");
});

test("step-failing and retries: runs that ended on a source over its size limit are neither a failure nor a retry", () => {
  const over = runsOf();
  // The same refusal of one task again and again, and of three tasks of one kind, each with the commit's sha and sizes in its text.
  for (let n = 1; n <= 6; n++) over.run(1, 1, NOW - 3 * H + n * M, { endedAt: iso(NOW - 3 * H + n * M + 1_000), endKind: "infra", layer: "source-size", error: `the source of app@${n}abcdef0 is ${900 + n}.5 MiB, over the 512 MiB source size limit (setting source_max_mib)` });
  for (let t = 2; t <= 4; t++) over.run(t, 1, NOW - 2 * H + t * M, { endedAt: iso(NOW - 2 * H + t * M + 1_000), endKind: "infra", layer: "source-size", error: `the source of app@${t}abcdef0 is 99${t}.5 MiB, over the 512 MiB source size limit (setting source_max_mib)` });
  const groups = detect({ facts: facts(over.runs), checks: [], nowMs: NOW, runnerFreshMs: 0 });
  assert.deepEqual(groups.map((g) => g.key), [], "source-size ends raise no group");
});

test("step-failing (autocraft#1038): unless it is part of a streak of giveBacksInRow, a give-back counts only when its task was not queued again, once the infra backoff has passed", () => {
  // Three tasks given back once each, whose retries waited for runner room or a workspace slot well past the backoff, then ran and ended done.
  const waited = runsOf();
  for (let t = 1; t <= 3; t++) {
    const end = NOW - 2 * H + t * M;
    waited.back(t, 1, end);
    waited.run(t, 1, end + INFRA_BACKOFF_MS[0]! + 7 * M, { endedAt: iso(end + 40 * M), endKind: "outcome", outcome: "done" });
  }
  assert.deepEqual(stepFailing(waited.runs), [], "give-backs whose retries waited for room and then ran are no step failure");

  // Three give-backs long ago with no next run, of tasks still queued (their retries wait for room) or cancelled before one.
  const pending = runsOf();
  pending.back(1, 1, NOW - 2 * H, { taskState: "queued" });
  pending.back(2, 1, NOW - 2 * H + M, { taskState: "queued" });
  pending.back(3, 1, NOW - 2 * H + 2 * M, { taskState: "cancelled" });
  assert.deepEqual(stepFailing(pending.runs), [], "give-backs of tasks still queued or cancelled are no step failure");

  // Three give-backs long ago with no next run, of tasks still running: their ends were not applied, so no retry was queued.
  const lost = runsOf();
  lost.back(1, 1, NOW - 2 * H, { taskState: "running" });
  lost.back(2, 1, NOW - 2 * H + M, { taskState: "running" });
  lost.back(3, 1, NOW - 2 * H + 2 * M, { taskState: "running" });
  assert.equal(stepFailing(lost.runs).length, 1, "give-backs whose tasks were not queued again are reported");

  // The same three, but the latest ended just now: its end may still be applied, so it does not count yet.
  const fresh = runsOf();
  fresh.back(1, 1, NOW - 2 * H, { taskState: "running" });
  fresh.back(2, 1, NOW - 2 * H + M, { taskState: "running" });
  fresh.back(3, 1, NOW - 10_000, { taskState: "running" });
  assert.deepEqual(stepFailing(fresh.runs), [], "a give-back whose end may still be applied is not reported yet");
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
