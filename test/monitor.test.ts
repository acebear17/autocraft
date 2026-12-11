// The monitor (`autocraft monitor`): replays of the 12-05 incidents each show as a finding, a quiet hour with only waits on people
// shows none, and the eval stores what the monitor reports under the same keys. The rules are checked by behaviour, not thresholds.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { EvalFacts, MonitorFacts } from "../src/data/eval/index.ts";
import { detectMonitor } from "../src/eval/detect-monitor.ts";
import { findProblems, monitorLines, roomLines } from "../src/eval/monitor.ts";
import { yourWork } from "../src/dash/api/v2/monitor.ts";
import { runEval, type EvalDeps } from "../src/eval/run.ts";
import { loadEvalCauses, loadMonitorFacts } from "../src/data/eval/index.ts";
import { setEvalRepo } from "../src/eval/schedule.ts";
import type { MonitorFinding } from "../src/dash/api/v2/shapes.ts";
import { OPERATOR, world, type World } from "./world-db.ts";
import { putRepos } from "./helpers/repos.ts";
import { listQuietPrs } from "../src/data/security/quiet.ts";

let current: World | null = null;
afterEach(() => current?.close());

const M = 60_000, H = 60 * M;
const NOW = Date.parse("2026-12-05T12:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const sources = { checks: async () => [], runnerFreshMs: 0 };
const find = (w: World, o: { staff?: boolean; repos?: string[] } = {}) => findProblems(w.db, { nowMs: NOW, repos: o.repos ?? ["app"], staff: o.staff ?? true, sources });
/** Every finding, folded ones too. */
const flat = (fs: MonitorFinding[]): MonitorFinding[] => fs.flatMap((f) => [f, ...flat(f.folded)]);

async function newWorld(): Promise<World> {
  return (current = await (await world()).repo());
}

/** Model call runs of step `review` that ended at the given times (done unless `failed`). */
async function callRuns(w: World, ends: { at: number; failed?: boolean }[]): Promise<void> {
  for (let i = 0; i < ends.length; i += 200) {
    await w.db.run(w.db.k.insertInto("agent_runs").values(ends.slice(i, i + 200).map((e) => ({
      step: "review", stage: 3, prompt_id: "review.opus", prompt_version: "v", provider: "claude", model: "opus", state: e.failed ? "failed" : "done",
      started_at: iso(e.at - 5 * M), ended_at: iso(e.at), ...(e.failed && { error: "stopped after 900 s without progress" }),
    }))));
  }
}

/** A day of review calls ending at `perHour` an hour, up to `until`. */
const steady = (perHour: number, until: number) => Array.from({ length: Math.floor(((until - (NOW - 24 * H)) / H) * perHour) }, (_, i) => ({ at: NOW - 24 * H + (i + 0.5) * (H / perHour) }));

test("model calls that stop succeeding show as a rate drop within 15 minutes; the same volume of successes does not, and other readers see no repo-less finding", async () => {
  const w = await newWorld();
  await callRuns(w, steady(40, NOW - 15 * M));
  // The last 15 minutes: 2 done and 12 that stopped without progress.
  await callRuns(w, [...Array.from({ length: 12 }, (_, i) => ({ at: NOW - 14 * M + i * M, failed: true })), { at: NOW - 10 * M }, { at: NOW - 5 * M }]);
  const drop = flat((await find(w)).findings).find((f) => f.detector === "rate-drop");
  assert.ok(drop, "the drop is reported");
  assert.ok(drop.evidence.every((e) => /without progress/.test(e.note) && e.link === "/agents"));
  assert.ok(!flat((await find(w, { staff: false })).findings).some((f) => f.detector === "rate-drop"), "a finding tied to no repo is for staff only");

  const calm = await newWorld();
  await callRuns(calm, steady(40, NOW));
  assert.ok(!flat((await find(calm)).findings).some((f) => f.detector === "rate-drop"));
});

/** Car `id` of repo app with PRs `prs`, built on `below`. */
async function car(w: World, id: number, prs: number[], o: { below?: number; firstFailedAt?: number; ciRerunAt?: number; updatedAt?: number } = {}): Promise<void> {
  await w.db.run(w.db.k.insertInto("merge_batches").values({
    id, repo: "app", branch: `integration-app-20261205-${id}`, state: "open", base_sha: "b", commit_sha: `tip${id}`, pr_number: 2000 + id, created_at: iso(NOW - 3 * H), updated_at: iso(o.updatedAt ?? NOW - 5 * M),
    below_id: o.below ?? null, pr_at: iso(NOW - 3 * H), ...(o.firstFailedAt && { first_failed_at: iso(o.firstFailedAt), failed_job: "test (linux)" }), ...(o.ciRerunAt && { ci_rerun_at: iso(o.ciRerunAt) }),
  }));
  if (prs.length) await w.db.run(w.db.k.insertInto("merge_batch_prs").values(prs.map((n, position) => ({ batch_id: id, number: n, head_oid: `h${n}`, position }))));
  for (const n of prs) await queued(w, n, `batch:${id}`);
}

/** PR app#n queued to merge 3 hours ago, waiting on CI at `ref`. */
async function queued(w: World, n: number, ref: string): Promise<void> {
  await w.db.run(w.db.k.insertInto("item_state").values({
    repo: "app", number: n, kind: "pr", state: "waiting", goal: "merge", wait_kind: "ci", wait_ref: ref, wait_since: iso(NOW - 3 * H), updated_at: iso(NOW - 3 * H),
    merge_head: `h${n}`, merge_mode: "batch", merge_queued_at: iso(NOW - 3 * H),
  }));
}

async function carRun(w: World, batch: number, o: { created: number; completed?: number; conclusion?: string }): Promise<void> {
  await w.db.run(w.db.k.insertInto("merge_car_runs").values({ repo: "app", batch_id: batch, run_id: o.created, workflow: "CI", created_at: iso(o.created), started_at: iso(o.created), completed_at: o.completed ? iso(o.completed) : null, conclusion: o.conclusion ?? null }));
}

/** The 12-05 car: red, its rerun asked long ago with no run after it, two cars and four PRs stacked above it. */
async function stalledTrain(w: World): Promise<void> {
  await car(w, 1021, [11, 12], { firstFailedAt: NOW - 90 * M, ciRerunAt: NOW - 80 * M });
  await carRun(w, 1021, { created: NOW - 2 * H, completed: NOW - 95 * M, conclusion: "failure" });
  await car(w, 1022, [13, 14, 15], { below: 1021 });
  await car(w, 1023, [16], { below: 1022 });
}

test("a red car with no progress is reported with the cars and PRs above it, the drought behind it folded under it; a car whose CI runs is not", async () => {
  const w = await newWorld();
  await stalledTrain(w);
  // An unrelated item stuck on a build pod for 2 hours: one item, less impact.
  await w.db.run(w.db.k.insertInto("item_state").values({ repo: "app", number: 30, kind: "pr", state: "waiting", wait_kind: "pod", wait_ref: "build:app", wait_since: iso(NOW - 2 * H), updated_at: iso(NOW - 2 * H) }));
  const { findings, trains } = await find(w);
  const top = findings[0]!;
  assert.equal(top.detector, "car-stalled");
  assert.deepEqual(top.evidence.map((e) => e.id), ["car:1021"], "only the lowest stalled car is reported");
  assert.ok(top.blocked.some((r) => r.number === 16) && top.blockedCount > 2, "the PRs of the cars above it count");
  assert.ok(top.folded.some((f) => f.detector === "merge-drought"), "the PRs waiting behind it are folded under it");
  assert.ok(findings.some((f) => f.key === "stalled:item:pod"), "a stall of its own stays apart");
  assert.ok(findings.findIndex((f) => f.key === "stalled:item:pod") > 0);
  const line = trains.find((t) => t.repo === "app")!;
  assert.ok(line.cars === 3 && line.oldestRed !== null && line.lastLanding === null);

  const running = await newWorld();
  await stalledTrain(running);
  await carRun(running, 1021, { created: NOW - 20 * M });
  assert.ok(!flat((await find(running)).findings).some((f) => f.detector === "car-stalled"), "a car waiting on running CI is not stalled");
});

test("the hourly eval stores the stalled car under the key the monitor reports", async () => {
  const w = await newWorld();
  await setEvalRepo(w.db, "app", OPERATOR);
  await stalledTrain(w);
  const reported = (await find(w)).findings.map((f) => f.key);
  const deps: EvalDeps = { ...sources, now: () => NOW, checkout: async () => null, ask: async () => ({ value: { real_defect: false, severity: "low", title: "t", cause: "c", evidence: [], fix: "" }, model: "opus" }) };
  await runEval(w.db, { repo: "app", by: { operator: OPERATOR } }, () => {}, deps);
  const stored = [...(await loadEvalCauses(w.db)).keys()];
  assert.ok(reported.includes("car-stalled:app") && stored.includes("car-stalled:app"));
});

/** An update task on repo#n whose run failed with the park recorded as a failure, and the failed-twice question it asked. */
async function parkedUpdate(w: World, n: number, build: number, repo = "app"): Promise<void> {
  const at = iso(NOW - (60 - n) * M);
  const { id } = (await w.db.get(w.db.k.insertInto("tasks").values({ repo, number: n, kind: "update", pushes: 1, state: "done", outcome: "failed", created_at: at, ended_at: at }).returning("id"))) as { id: number };
  await w.db.run(w.db.k.insertInto("task_runs").values({ task_id: id, try: 2, claimed_at: at, ended_at: at, end_kind: "outcome", outcome: "failed", error: `the harness failed: parked on build:${build} waiting for its result` }));
  await w.db.run(w.db.k.insertInto("questions").values({ repo, number: n, kind: "failed-twice", text: "update failed twice", recommendation: "[]", cause: JSON.stringify({ kind: "failed-twice", head: "h", task: "update", taskId: id }), task_id: id, asked_at: at, state: "open" }));
}

test("update runs that record a park as a failure show by the third, with their failed-twice questions grouped under it", async () => {
  const w = await newWorld();
  await parkedUpdate(w, 21, 101);
  await parkedUpdate(w, 22, 102);
  assert.ok(!flat((await find(w)).findings).some((f) => f.key.startsWith("task-failed:update:") || f.detector === "repeated-asks"));
  await parkedUpdate(w, 23, 103);
  const failing = (await find(w)).findings.find((f) => f.key.startsWith("task-failed:update:"));
  assert.ok(failing, "the third occurrence is reported");
  assert.ok(failing.folded.some((f) => f.detector === "repeated-asks" && f.count === 3), "the questions it asked are grouped under it");
});

test("runs failing with the same infrastructure error show to every reader, the error text to staff only", async () => {
  const w = await newWorld();
  const error = "the pod went away: node gpu-node-7 was evicted";
  for (const n of [31, 32, 33]) {
    const at = iso(NOW - (60 - n) * M);
    const { id } = (await w.db.get(w.db.k.insertInto("tasks").values({ repo: "app", number: n, kind: "update", pushes: 1, state: "queued", created_at: at }).returning("id"))) as { id: number };
    await w.db.run(w.db.k.insertInto("task_runs").values({ task_id: id, try: 1, claimed_at: at, ended_at: at, end_kind: "infra", layer: "pod", error }));
  }
  const failing = async (staff: boolean) => {
    const r = await find(w, { staff });
    return { f: flat(r.findings).find((f) => f.detector === "step-failing" && f.key.startsWith("task-failed:update:")), text: monitorLines(r, NOW).join("\n") };
  };
  const staff = await failing(true), other = await failing(false);
  assert.ok(staff.f && other.f && staff.f.key === other.f.key, "both readers see the failing step");
  assert.ok(staff.f.evidence.every((e) => e.note.includes(error)) && staff.text.includes(error));
  assert.ok(other.f.evidence.every((e) => !e.note.includes("gpu-node-7") && /update task \d+ try 1 failed \(infrastructure: pod\)/.test(e.note)), "others get the note without the error");
  assert.ok(!other.text.includes("gpu-node-7"), other.text);
});

test("a quiet hour with only waits on people, an open question, held items and normal call volume shows no problem", async () => {
  const w = await newWorld();
  await callRuns(w, steady(40, NOW));
  for (const n of [1, 2]) await w.db.run(w.db.k.insertInto("item_state").values({ repo: "app", number: n, kind: "pr", state: "waiting", wait_kind: "author", wait_ref: "login:dana", wait_since: iso(NOW - 30 * H), updated_at: iso(NOW - 30 * H) }));
  await w.db.run(w.db.k.insertInto("item_state").values({ repo: "app", number: 3, kind: "issue", state: "parked", parked_kind: "hold", parked_by: "mira", parked_at: iso(NOW - 50 * H), updated_at: iso(NOW - 50 * H) }));
  await w.db.run(w.db.k.insertInto("item_state").values({ repo: "app", number: 4, kind: "issue", state: "asking", goal: "implement", updated_at: iso(NOW - 20 * H) }));
  await w.db.run(w.db.k.insertInto("questions").values({ repo: "app", number: 4, kind: "decision", text: "Which option?", recommendation: "[]", cause: "{}", asked_at: iso(NOW - 20 * H), state: "open" }));
  assert.deepEqual((await find(w)).findings, []);
});

test("a reader's findings count only the repos they may see: another repo's records reach no threshold and add to no count", async () => {
  const w = await newWorld();
  await parkedUpdate(w, 21, 101);
  for (const n of [22, 23]) await parkedUpdate(w, n, 80 + n, "secret");
  assert.deepEqual((await find(w)).findings, [], "one occurrence in the visible repo is no finding");
  assert.ok((await find(w, { repos: ["app", "secret"] })).findings.length > 0);

  for (const n of [24, 25]) await parkedUpdate(w, n, 80 + n);
  const seen = flat((await find(w)).findings);
  const asks = seen.find((f) => f.detector === "repeated-asks")!;
  assert.ok(asks.count === 3 && asks.evidence.every((e) => /3 such questions on 3 items/.test(e.note)));
  assert.ok(seen.every((f) => f.summary.startsWith(`${f.count} piece`) && f.firstSeen >= iso(NOW - 40 * M)), "no summary or age from the other repo");
});

test("a quiet PR's records reach no finding of a reader without internals: no evidence, note, blocked item or count of it", async () => {
  const w = await newWorld();
  for (const n of [21, 22, 23, 24]) await parkedUpdate(w, n, 80 + n);
  await w.db.run(w.db.k.insertInto("security_findings").values({ repo: "app", number: 1, scan_id: 1, area: "a", title: "t", severity: "high", urgent: 0, state: "landing", refs: "[]", reach: "r", impact: "i", fingerprint: "f", fix_pr: 22, created_at: "t", updated_at: "t" }));
  const quiet = await listQuietPrs(w.db);
  assert.ok(quiet.has("app#22"));
  const staff = flat((await find(w)).findings);
  const staffAsks = staff.find((f) => f.detector === "repeated-asks")!;
  assert.ok(staffAsks.evidence.some((e) => e.ref?.number === 22 && e.note.includes("app#22")), "staff see the quiet PR");

  const other = flat((await findProblems(w.db, { nowMs: NOW, repos: ["app"], staff: false, quiet, sources })).findings);
  assert.ok(!other.some((f) => f.evidence.some((e) => (e.ref?.repo === "app" && e.ref.number === 22) || e.note.includes("app#22"))), "no evidence names it");
  assert.ok(!other.some((f) => f.blocked.some((r) => r.repo === "app" && r.number === 22)), "it blocks nothing they see");
  const asks = other.find((f) => f.detector === "repeated-asks")!;
  assert.ok(asks.count < staffAsks.count && asks.evidence.every((e) => /3 such questions on 3 items/.test(e.note)), "it adds to no count");
});

test("a task that waits for a Task Runner with free slots is shown to staff only", async () => {
  const w = await newWorld();
  const wait = { taskId: 5, kind: "review", item: { repo: "app", number: 7 }, since: iso(NOW - H), reasons: [{ login: "mira", takes: true, why: null, text: "may take it", numbers: null, runners: [{ slots: 4, busy: 0, skip: null }] }] };
  const read = async (staff: boolean) => (await findProblems(w.db, { nowMs: NOW, repos: ["app"], staff, sources: { ...sources, runnerWaits: async () => [wait] } })).findings;
  assert.ok((await read(true)).some((f) => f.detector === "task-waits-free-runner"));
  assert.deepEqual(await read(false), []);
});

test("a failed read of the monitor's records or the health checks is named in the report, and the eval's other detectors still run", async () => {
  const w = await newWorld();
  await setEvalRepo(w.db, "app", OPERATOR);
  for (const n of [21, 22, 23]) await parkedUpdate(w, n, 80 + n);
  await w.db.prepare("DROP TABLE merge_ejections").run();
  const failing = { ...sources, checks: async () => { throw new Error("no answer"); } };
  const report = await findProblems(w.db, { nowMs: NOW, repos: ["app"], staff: true, sources: failing });
  assert.deepEqual(report.unread, ["records", "health"]);
  assert.ok(report.findings.some((f) => f.detector === "step-failing"));
  await runEval(w.db, { repo: "app", by: { operator: OPERATOR } }, () => {}, { ...failing, now: () => NOW, checkout: async () => null, ask: async () => null });
  assert.ok([...(await loadEvalCauses(w.db)).keys()].some((k) => k.startsWith("task-failed:update:")));
});

test("a reader who is not staff does not read the health checks or Task Runner waits, and none of them shows in unread", async () => {
  const w = await newWorld();
  const calls = { checks: 0, runnerWaits: 0 };
  const counting = {
    ...sources,
    checks: async () => { calls.checks++; throw new Error("no answer"); },
    runnerWaits: async () => { calls.runnerWaits++; throw new Error("no answer"); },
  };
  const other = await findProblems(w.db, { nowMs: NOW, repos: ["app"], staff: false, sources: counting });
  assert.deepEqual(calls, { checks: 0, runnerWaits: 0 });
  assert.deepEqual(other.unread, []);
  const staff = await findProblems(w.db, { nowMs: NOW, repos: ["app"], staff: true, sources: counting });
  assert.deepEqual(calls, { checks: 1, runnerWaits: 1 });
  assert.deepEqual(staff.unread, ["health", "runner-waits"]);
});

test("the investigation of a cause keyed by a private repo does not get its name", async () => {
  const w = await newWorld();
  await putRepos(w.db, { name: "app", visibility: "private", default_branch: "main" });
  await setEvalRepo(w.db, "app", OPERATOR);
  await stalledTrain(w);
  const asked: string[] = [];
  const deps: EvalDeps = { ...sources, now: () => NOW, checkout: async () => null, ask: async (input) => { asked.push(input.key); return null; } };
  await runEval(w.db, { repo: "app", by: { operator: OPERATOR } }, () => {}, deps);
  assert.ok(asked.includes("car-stalled:private-repo-1") && asked.every((k) => !/\bapp\b/.test(k)));
});

// ---- the rules on facts ---------------------------------------------------------------------------------------------------------

const noFacts = (): EvalFacts => ({ queuedCalls: [], runners: [], liveJobs: [], endedJobs: [], audit: [], merged: [], builds: [], taskRuns: [], firstCalls: [], podPhases: [] });
const noMonitor = (): MonitorFacts => ({ items: [], prChecks: [], cars: [], carRuns: [], carChecks: [], landed: [], ejections: [], questions: [], calls: [], leasedCalls: [], liveTasks: [], jobRuns: [] });
const keys = (monitor: MonitorFacts, facts = noFacts()) => detectMonitor({ facts, checks: [], nowMs: NOW, runnerFreshMs: 0, monitor }).map((g) => g.key);
const item = (n: number, o: Partial<MonitorFacts["items"][number]> = {}): MonitorFacts["items"][number] => ({
  repo: "app", number: n, kind: "pr", state: "waiting", waitKind: "ci", waitRef: "head:abc1234", waitSince: iso(NOW - H), waitUntil: null, updatedAt: iso(NOW - H), mergeQueuedAt: null, approvedAt: null, ...o,
});

test("a CI wait whose stored checks at the head are complete is stale; one whose checks still run is not", () => {
  const checks = (overall: string, running: number): MonitorFacts["prChecks"][number] => ({ repo: "app", number: 5, head: "abc1234", overall, running, mergeable: "MERGEABLE", fetchedAt: iso(NOW - 30 * M) });
  assert.deepEqual(keys({ ...noMonitor(), items: [item(5)], prChecks: [checks("success", 0)] }), ["ci-wait:app"]);
  assert.deepEqual(keys({ ...noMonitor(), items: [item(5)], prChecks: [checks("pending", 2)] }), []);
  assert.deepEqual(keys({ ...noMonitor(), items: [item(5)], prChecks: [checks("none", 0)] }), [], "no check reported yet is not complete CI");
});

test("questions of one kind asked again and again on one item flip-flop; one asked twice does not", () => {
  const q = (id: number, agoMin: number): MonitorFacts["questions"][number] => ({ id, repo: "app", number: 40, kind: "recommendation", taskId: null, taskKind: null, taskError: null, text: `Review again ${id}`, askedAt: iso(NOW - agoMin * M), state: "withdrawn", withdrawnAt: iso(NOW - agoMin * M + 2 * H) });
  assert.deepEqual(keys({ ...noMonitor(), questions: [q(1, 300), q(2, 200), q(3, 100)] }), ["asks-flip:recommendation"]);
  assert.deepEqual(keys({ ...noMonitor(), questions: [q(1, 300), q(2, 100)] }), []);
});

test("a live task failing on infrastructure again and again at one head is reported; one with a few failures is not", () => {
  const task = (infraFailures: number): MonitorFacts["liveTasks"][number] => ({ id: 7, repo: "app", number: 9, kind: "fix", state: "queued", createdAt: iso(NOW - 2 * H), infraFailures, headAtStart: "abc1234", runId: null, runClaimedAt: null });
  assert.equal(keys({ ...noMonitor(), liveTasks: [task(9)] }).filter((k) => k.startsWith("infra:")).length, 1);
  assert.deepEqual(keys({ ...noMonitor(), liveTasks: [task(2)] }), []);
});

test("progress stops and ends that found no room are no infrastructure failures", () => {
  const ends = (layer: string, error: string): EvalFacts => ({
    ...noFacts(),
    taskRuns: [1, 2, 3, 4].map((id) => ({
      id, taskId: id, kind: "fix", repo: "app", number: id, try: 1, claimedAt: iso(NOW - 30 * M), endedAt: iso(NOW - 10 * M), endKind: id === 4 ? "outcome" : "infra", outcome: id === 4 ? "pushed" : null,
      layer: id === 4 ? null : layer, error: id === 4 ? null : error, workspaceId: null, firstCallId: null, taskState: "done", moved: false,
    })),
  });
  assert.deepEqual(keys(noMonitor(), ends("pod", "the pod went away")), ["infra:pod"]);
  assert.deepEqual(keys(noMonitor(), ends("stopped", "no progress")), []);
  assert.deepEqual(keys(noMonitor(), ends("pod", "no room: every build slot is taken")), []);
});

test("a timed limit well past its end is a stalled item; one not yet due is not", () => {
  const paused = (until: number) => item(5, { waitKind: "paused", waitRef: "limit:merge", waitUntil: iso(until) });
  assert.deepEqual(keys({ ...noMonitor(), items: [paused(NOW - 2 * H)] }), ["stalled:item:limit"]);
  assert.deepEqual(keys({ ...noMonitor(), items: [paused(NOW + H)] }), []);
});

test("a car failed through its build is red: reported once nothing follows it", () => {
  const car = (buildState: string): MonitorFacts["cars"][number] => ({
    id: 1, repo: "app", state: "open", summary: null, createdAt: iso(NOW - 3 * H), updatedAt: iso(NOW - 40 * M), belowId: null, side: false, prAt: null,
    firstFailedAt: null, failedJob: null, ciRerunAt: null, buildState, fixAt: null, fixTask: null, prs: [11],
  });
  assert.deepEqual(keys({ ...noMonitor(), cars: [car("failed")] }), ["car-stalled:app"]);
  assert.deepEqual(keys({ ...noMonitor(), cars: [car("passed")] }), []);
});

test("queued PRs with no landing since they queued are a drought; a landing after they queued ends it", () => {
  const items = [item(11, { mergeQueuedAt: iso(NOW - 5 * H), waitRef: "queue:app" }), item(12, { mergeQueuedAt: iso(NOW - 4 * H), waitRef: "queue:app" })];
  assert.deepEqual(keys({ ...noMonitor(), items }), ["drought:app"]);
  assert.deepEqual(keys({ ...noMonitor(), items, landed: [{ id: 1, repo: "app", createdAt: iso(NOW - 2 * H), at: iso(NOW - H) }] }), []);
  const held = [{ ...items[0]!, state: "asking", waitKind: null, waitRef: null }, { ...items[1]!, waitKind: "paused", waitRef: "breaker:merge:app" }];
  assert.deepEqual(keys({ ...noMonitor(), items: held }), [], "PRs that ask or sit behind a paused breaker are no drought");
});

test("a lone PR in a live car with running CI or a pending fix is no drought; one past the bound with no car activity still is", () => {
  const lone = [item(11, { mergeQueuedAt: iso(NOW - 3 * H), waitRef: "batch:2" })];
  const rebuilt = (o: Partial<MonitorFacts["cars"][number]> = {}): MonitorFacts["cars"][number] => ({
    id: 2, repo: "app", state: "open", summary: null, createdAt: iso(NOW - 30 * M), updatedAt: iso(NOW - 20 * M), belowId: null, side: false, prAt: iso(NOW - 30 * M),
    firstFailedAt: null, failedJob: null, ciRerunAt: null, buildState: null, fixAt: null, fixTask: null, prs: [11], ...o,
  });
  const runningCi: MonitorFacts["carRuns"][number] = { batchId: 2, repo: "app", createdAt: iso(NOW - 25 * M), startedAt: iso(NOW - 25 * M), completedAt: null, conclusion: null, cancelled: false };
  assert.deepEqual(keys({ ...noMonitor(), items: lone, cars: [rebuilt()], carRuns: [runningCi] }), [], "rebuilt car with running CI is not a drought");
  assert.deepEqual(keys({ ...noMonitor(), items: lone, cars: [rebuilt({ fixAt: iso(NOW - 10 * M) })] }), [], "live car with a recent fix request is not a drought");
  const liveFix: MonitorFacts["liveTasks"][number] = { id: 9, repo: "app", number: 11, kind: "ci-fix", state: "running", createdAt: iso(NOW - 20 * M), infraFailures: 0, headAtStart: null, runId: 10, runClaimedAt: iso(NOW - 15 * M) };
  assert.deepEqual(keys({ ...noMonitor(), items: lone, cars: [rebuilt({ fixTask: 9 })], liveTasks: [liveFix] }), [], "live car with a live fix task is not a drought");
  assert.deepEqual(keys({ ...noMonitor(), items: lone, cars: [rebuilt({ updatedAt: iso(NOW - 20 * M) })] }), ["drought:app"], "live car with no CI running or fix pending is a drought past the bound");
});

test("merge-drought measures landed cars from the first car in their parent_id chain and skips repos whose rebuilt car still runs", async () => {
  const w = await newWorld();
  // Five landed cars over the last 7 days, each rebuilt twice: 3 h from the first car to landing, only 1 h for the final merged row.
  for (let i = 0; i < 5; i++) {
    const landedAt = NOW - (i + 1) * 24 * H;
    const first = 100 + i * 3, second = first + 1, final = first + 2;
    await w.db.run(w.db.k.insertInto("merge_batches").values([
      { id: first, repo: "app", branch: `b-${first}`, state: "superseded", base_sha: "b", commit_sha: `t${first}`, parent_id: null, created_at: iso(landedAt - 3 * H), updated_at: iso(landedAt - 2 * H) },
      { id: second, repo: "app", branch: `b-${second}`, state: "superseded", base_sha: "b", commit_sha: `t${second}`, parent_id: first, created_at: iso(landedAt - 2 * H), updated_at: iso(landedAt - H) },
      { id: final, repo: "app", branch: `b-${final}`, state: "merged", base_sha: "b", commit_sha: `t${final}`, parent_id: second, created_at: iso(landedAt - H), updated_at: iso(landedAt) },
    ]));
  }
  const facts = await loadMonitorFacts(w.db, { nowMs: NOW });
  assert.equal(facts.landed.length, 5);
  assert.ok(facts.landed.every((c) => Date.parse(c.at) - Date.parse(c.createdAt) === 3 * H), "each landed car starts at the first car in its parent_id chain");

  // With a 3 h chain p95, the drought bound is 6 h (without the parent chain, 1 h p95 would give the 2 h floor).
  await w.db.run(w.db.k.insertInto("item_state").values({
    repo: "app", number: 41, kind: "pr", state: "waiting", goal: "merge", wait_kind: "ci", wait_ref: "queue:app",
    wait_since: iso(NOW - 4 * H), updated_at: iso(NOW - 4 * H), merge_head: "h41", merge_mode: "batch", merge_queued_at: iso(NOW - 4 * H),
  }));
  assert.ok(!flat((await find(w)).findings).some((f) => f.detector === "merge-drought"), "4 h wait is within the 6 h chain-based bound");

  // Past the 6 h bound with no live car activity, the drought fires.
  await w.db.run(w.db.k.updateTable("item_state").set({ merge_queued_at: iso(NOW - 7 * H), wait_since: iso(NOW - 7 * H), updated_at: iso(NOW - 7 * H) }).where("repo", "=", "app").where("number", "=", 41));
  assert.ok(flat((await find(w)).findings).some((f) => f.detector === "merge-drought"), "7 h wait with no car activity is a drought");

  // A first car went red and was superseded; the rebuilt car holding the PR still has CI running -> no drought.
  await w.db.run(w.db.k.insertInto("merge_batches").values({
    id: 200, repo: "app", branch: "b-200", state: "superseded", base_sha: "b", commit_sha: "t200", parent_id: null,
    created_at: iso(NOW - 7 * H), updated_at: iso(NOW - 30 * M), first_failed_at: iso(NOW - 5 * H),
  }));
  await w.db.run(w.db.k.insertInto("merge_batches").values({
    id: 201, repo: "app", branch: "b-201", state: "open", base_sha: "b", commit_sha: "t201", parent_id: 200,
    pr_number: 2201, pr_at: iso(NOW - 25 * M), created_at: iso(NOW - 25 * M), updated_at: iso(NOW - 15 * M),
  }));
  await w.db.run(w.db.k.insertInto("merge_batch_prs").values({ batch_id: 201, number: 41, head_oid: "h41", position: 0 }));
  await w.db.run(w.db.k.updateTable("item_state").set({ wait_ref: "batch:201" }).where("repo", "=", "app").where("number", "=", 41));
  await carRun(w, 201, { created: NOW - 20 * M });
  assert.ok(!flat((await find(w)).findings).some((f) => f.detector === "merge-drought"), "a rebuilt car with running CI is not a drought");
});

test("a running job, task or call is stalled only past the bound its own history gives", () => {
  const ran = (step: string, minutes: number) => Array.from({ length: 10 }, (_, i) => ({ step, startedAt: iso(NOW - 10 * H + i * H), endedAt: iso(NOW - 10 * H + i * H + minutes * M) }));
  const facts = (startedMin: number): EvalFacts => ({ ...noFacts(), liveJobs: [{ id: 3, step: "sync", repo: null, state: "running", requestedAt: iso(NOW - startedMin * M), startedAt: iso(NOW - startedMin * M) }] });
  // Jobs of the step usually take 5 hours: 3 hours is within it, 7 hours is not.
  assert.deepEqual(keys({ ...noMonitor(), jobRuns: ran("sync", 300) }, facts(180)), []);
  assert.deepEqual(keys({ ...noMonitor(), jobRuns: ran("sync", 300) }, facts(420)), ["stalled:job:sync"]);
  // With usual jobs of a few minutes, 3 hours is a stall.
  assert.deepEqual(keys({ ...noMonitor(), jobRuns: ran("sync", 5) }, facts(180)), ["stalled:job:sync"]);

  // Fix runs usually take 5 hours: a run claimed 3 hours ago is within it, 7 hours is not.
  const fixRuns: EvalFacts = {
    ...noFacts(),
    taskRuns: Array.from({ length: 10 }, (_, i) => ({
      id: i + 1, taskId: i + 1, kind: "fix", repo: "app", number: i + 1, try: 1, claimedAt: iso(NOW - 20 * H), endedAt: iso(NOW - 15 * H), endKind: "outcome", outcome: "pushed",
      layer: null, error: null, workspaceId: null, firstCallId: null, taskState: "done", moved: false,
    })),
  };
  const task = (claimedMin: number): MonitorFacts["liveTasks"][number] => ({ id: 20, repo: "app", number: 20, kind: "fix", state: "running", createdAt: iso(NOW - 8 * H), infraFailures: 0, headAtStart: null, runId: 21, runClaimedAt: iso(NOW - claimedMin * M) });
  assert.deepEqual(keys({ ...noMonitor(), liveTasks: [task(180)] }, fixRuns), []);
  assert.deepEqual(keys({ ...noMonitor(), liveTasks: [task(420)] }, fixRuns), ["stalled:task:fix"]);

  // A call leased an hour ago is within its 3-hour time limit, but past a lease cut to 20 minutes.
  const call = (leaseTimeoutMs: number | null): MonitorFacts["leasedCalls"][number] => ({ id: 4, step: "review", promptId: "review.opus", repo: "app", leasedAt: NOW - H, startedAt: NOW - H, timeoutMs: 3 * H, leaseTimeoutMs, refs: [] });
  assert.deepEqual(keys({ ...noMonitor(), leasedCalls: [call(null)] }), []);
  assert.deepEqual(keys({ ...noMonitor(), leasedCalls: [call(20 * M)] }), ["stalled:call:review.opus"]);
});

test("the text report prints each distinct evidence note once and no evidence under a folded problem, and keeps every key and item", () => {
  const note = "head moved to ac10a56 since e3784f7";
  const ref = (n: number) => ({ repo: "app", number: n });
  const evidence = [5, 6, 5].map((n, i) => ({ id: `task:${i}`, at: iso(NOW - (i + 1) * H), note, ref: ref(n), link: `/items/app/${n}` }));
  const rule = "A task fails again and again on one step.";
  const finding = (key: string, blocked: number[], folded: MonitorFinding[]): MonitorFinding => ({
    key, detector: "task-failed", rule, summary: `3 pieces of evidence: ${rule}`, impact: 9, blocked: blocked.map(ref), blockedCount: blocked.length,
    ageMs: 3 * H, firstSeen: iso(NOW - 3 * H), lastSeen: iso(NOW - H), count: 3, evidence, link: "/items/app/5", folded,
  });
  const child = finding("infra:diff-unread:app#5", [5, 7], []);
  const lines = monitorLines({ findings: [finding("task-failed:review:app#5", [5, 6], [child])], trains: [], unread: [] }, NOW);
  const text = lines.join("\n");
  assert.equal(text.split(note).length - 1, 1, text);
  const at = lines.findIndex((l) => l.includes(child.key));
  assert.ok(at >= 0, text);
  assert.ok(lines.slice(at + 1).every((l) => !l.includes(note)), text);
  for (const s of ["task-failed:review:app#5", "infra:diff-unread:app#5", "app#5", "app#6", "app#7"]) assert.ok(text.includes(s), `${s} missing:\n${text}`);
  assert.ok(!text.includes(rule) && !text.includes("pieces of evidence"), text);
});

test("the text report says when its notes are from the newest pieces only, and a folded problem lists only the items its parent does not block", () => {
  const ref = (n: number) => ({ repo: "app", number: n });
  const evidence = Array.from({ length: 10 }, (_, i) => ({ id: `task:${i}`, at: iso(NOW - (i + 1) * M), note: "same note", ref: ref(1), link: null }));
  const finding = (key: string, blocked: number[], count: number, more: MonitorFinding["outside"], folded: MonitorFinding[]): MonitorFinding => ({
    key, detector: "task-failed", rule: "r", summary: "s", impact: 9, blocked: blocked.map(ref), blockedCount: count, ageMs: H, firstSeen: iso(NOW - H), lastSeen: iso(NOW - M),
    count: 25, evidence, link: null, folded, ...(more ? { outside: more } : {}),
  });
  const covered = finding("child:covered", [1, 2], 60, { items: [], count: 0 }, []);
  const apart = finding("child:apart", [1, 9], 3, { items: [ref(9)], count: 3 }, []);
  const text = monitorLines({ findings: [finding("parent", [1, 2], 70, undefined, [covered, apart])], trains: [], unread: [] }, NOW).join("\n");
  assert.ok(text.includes("notes of the newest 10 of 25 pieces:"), text);
  assert.ok(/child:covered.*\n/.test(text) && !/child:covered[^\n]*also blocks/.test(text), text);
  assert.ok(/child:apart[^\n]*also blocks app#9 and 2 more/.test(text), text);
});

test("your work names the build task a running task waits on and why no environment takes it, not the finished call's runner; every reader gets the Task Runner line, staff with each user's runners", async () => {
  const w = await newWorld();
  await w.pr(1);
  const now = Date.now(), ago = (min: number) => new Date(now - min * M).toISOString();
  const run = (sql: string, ...args: (string | number | null)[]) => w.db.prepare(sql).run(...args);
  await run("INSERT INTO item_state (repo, number, kind, state, started_by, started_at, started_via, weight, updated_at) VALUES ('app', 1, 'pr', 'working', 'mae', ?, 'github', 5, ?)", ago(600), ago(520));
  await run("INSERT INTO tasks (repo, number, kind, pushes, requested_by, requested_via, state, created_at) VALUES ('app', 1, 'fix', 1, 'mae', 'github', 'running', ?)", ago(560));
  const task = (await w.rows("SELECT id FROM tasks WHERE repo = 'app' AND number = 1"))[0]!;
  // The run was claimed on another maintainer's Task Runner, whose model call ended; its gate's lint waits for a toolchain no environment has.
  const call = (await w.db.prepare(`INSERT INTO remote_calls (step, stage, prompt_id, prompt_version, tier, effort, asked_model, bundle, state, repo, since, seen_at, queued_since, max_attempts, timeout_ms)
    VALUES ('fix', 1, 'p', '1', 'top', 'high', 'opus', '{}', 'done', 'app', 0, 0, 0, 2, 60000) RETURNING id`).get())!.id;
  await run("INSERT INTO task_runs (task_id, try, runner_login, claimed_at, call_id, turns, cost) VALUES (?, 1, 'rowan', ?, ?, 0, 0)", Number(task.id), ago(550), String(call));
  await run("INSERT INTO build_tasks (step, repo, number, head_sha, base_sha, requires, priority, plan, state, queued_at) VALUES ('gate-lint', 'app', 1, 'h1', 'b', ?, 0, '[]', 'queued', ?)", JSON.stringify({ toolchains: ["rust"] }), ago(519));
  const caps = JSON.stringify({ os: "linux", arch: "x86_64", cpus: 8, memGb: 32, diskGb: 100, display: false, gpu: false, toolchains: [] });
  await run("INSERT INTO build_envs (id, label, kind, enabled, slots, key_hash, capabilities, last_seen_at, created_at) VALUES ('pods', 'Pods', 'remote', 1, 4, 'k', ?, ?, ?)", caps, ago(0), ago(9000));
  // The other maintainer's ready Task Runner, which takes anyone's work.
  await run("INSERT INTO access (login, role) VALUES ('rowan', 'maintainer')");
  await run("INSERT INTO mcp_tokens (id, login, token_hash, created_at, expires_at, kind, can_run) VALUES (1, 'rowan', 'h1', ?, ?, 'runner', 1)", ago(9000), new Date(now + 86_400_000).toISOString());
  await run("INSERT INTO remote_helpers (token_id, login, readiness, harness, models, reserve, reported_at, slots, busy, idle_claim_at) VALUES (1, 'rowan', 'ready', 'claude', ?, '{}', ?, 8, 0, ?)", JSON.stringify({ top: "opus", mid: "sonnet", small: "haiku" }), now, now);

  const viewer = await yourWork(w.db, "mae", { repos: ["app"], quiet: new Set(), staff: false, nowMs: now });
  assert.equal(viewer.items.length, 1);
  const line = viewer.items[0]!.now;
  assert.match(line, /build task \d+ \(gate-lint\)/, "the wait is the queued build task");
  assert.match(line, /no build environment takes it: .*toolchain rust/, "with the claim's reason");
  assert.doesNotMatch(line, /rowan|model call/, "not the model call that already ended, nor the Task Runner that ran it");
  assert.ok(viewer.room && viewer.room.shared.runners === 1 && viewer.room.shared.free > 0 && viewer.room.shared.users === undefined, "the shared runner and its free slots are counted, with no user named");
  const text = roomLines(viewer.room!).join("\n");
  assert.match(text, /no runner of your own/);
  assert.doesNotMatch(text, /rowan/);
  const staff = await yourWork(w.db, "mae", { repos: ["app"], quiet: new Set(), staff: true, nowMs: now });
  assert.deepEqual(staff.room?.shared.users?.map((u) => u.login), ["rowan"]);
});

test("your work lists an item the reader asked a live task for although another person started it, only in the repo asked for, and its total says when it is a lower bound", async () => {
  const w = await newWorld();
  await w.pr(1);
  await w.pr(2);
  const now = Date.now(), ago = (min: number) => new Date(now - min * M).toISOString();
  const run = (sql: string, ...args: (string | number | null)[]) => w.db.prepare(sql).run(...args);
  for (const n of [1, 2]) await run("INSERT INTO item_state (repo, number, kind, state, started_by, started_at, started_via, weight, updated_at) VALUES ('app', ?, 'pr', 'working', 'rowan', ?, 'github', 5, ?)", n, ago(600), ago(520));
  // Only the second has a live task mae asked for: the first is no work of mae's.
  await run("INSERT INTO tasks (repo, number, kind, pushes, requested_by, requested_via, state, created_at) VALUES ('app', 2, 'fix', 1, 'mae', 'github', 'running', ?)", ago(560));
  const o = { repos: ["app"], quiet: new Set<string>(), staff: false, nowMs: now };
  const mine = await yourWork(w.db, "mae", o);
  assert.deepEqual(mine.items.map((i) => i.item), ["app#2"]);
  assert.equal(mine.total, 1);
  assert.equal(mine.capped, false);
  assert.deepEqual((await yourWork(w.db, "mae", { ...o, repo: "other" })).items, [], "the repo argument filters the reader's work too");
  assert.deepEqual((await yourWork(w.db, "mae", { ...o, repo: "app" })).items.map((i) => i.item), ["app#2"]);
});
