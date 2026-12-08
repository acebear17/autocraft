// The hourly self-evaluation: detectors group evidence by a stable cause key and a later run adds to the same group without
// counting what it saw before; filing makes one issue per cause (one per detector for the causes it misreads) and puts new
// evidence in one comment a day; grooming keeps the open list to one issue per live problem.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { AUTOCRAFT_CI_STEP, WARM_STEP } from "../src/data/build/index.ts";
import { writeSetting } from "../src/data/control/index.ts";
import { loadEvalCauses, loadEvalFacts, saveEvalCauses, type EvalCause, type EvalFacts } from "../src/data/eval/index.ts";
import { detect, type RunnerWaitFact } from "../src/eval/detect.ts";
import { runEvalFiling } from "../src/eval/file.ts";
import { checkGroom, loadGroomFacts } from "../src/eval/groom.ts";
import type { GroomAction } from "../src/eval/groom-prompt.ts";
import type { EvalFinding, EvalInput } from "../src/eval/prompt.ts";
import { dryRunEval, runEval, type EvalDeps } from "../src/eval/run.ts";
import { setEvalRepo } from "../src/eval/schedule.ts";
import { exec as realExec, Git, type Exec } from "../src/github/git.ts";
import type { Querier } from "../src/mirror.ts";
import { queryDb } from "../src/db/query-db.ts";
import { OPERATOR, world, type World } from "./world-db.ts";
import { putRepos } from "./helpers/repos.ts";
import { SCRATCH } from "./scratch.ts";

let current: World | null = null;
afterEach(() => current?.close());

const H = 3_600_000;
const NOW = Date.parse("2026-11-27T12:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

async function queueCall(w: World, id: number, queuedSince: number): Promise<void> {
  await w.db.run(w.db.k.insertInto("remote_calls").values({
    id, step: "fixup", stage: 7, prompt_id: "fixup.patch", prompt_version: "v", tier: "top", effort: "high", asked_model: "opus", bundle: "{}", state: "queued",
    items: JSON.stringify([{ repo: "app", number: 4 }]), repo: "app", since: queuedSince, seen_at: NOW, queued_since: queuedSince, max_attempts: 2, timeout_ms: 1_200_000,
  }));
}

test("a call queued past an idle Task Runner makes one group, and a later run adds only new evidence", async () => {
  const w = current = await (await world()).repo();
  await setEvalRepo(w.db, "app", OPERATOR);
  await w.db.run(w.db.k.insertInto("remote_helpers").values({ token_id: 1, login: "maintainer", readiness: "ready", harness: "claude", models: "{}", reserve: "{}", reported_at: NOW, slots: 2, busy: 0 }));
  await queueCall(w, 41, NOW - 45 * 60_000);

  const asked: string[] = [];
  const deps = (now: number): EvalDeps => ({
    now: () => now, runnerFreshMs: 10 * 60_000, checks: async () => [], checkout: async () => null,
    ask: async (input) => { asked.push(input.key); return { value: { real_defect: false, severity: "low", title: "Intended wait", cause: "A documented wait.", evidence: [], fix: "" }, model: "opus" }; },
  });
  const seen = async () => [...(await loadEvalCauses(w.db)).values()].map((c) => [c.key, c.seen, c.verdict]).sort();

  await runEval(w.db, { repo: "app", by: { operator: OPERATOR } }, () => {}, deps(NOW));
  assert.deepEqual(await seen(), [["queued-call:fixup", 1, "not-defect"]]);

  await queueCall(w, 42, NOW - 10 * 60_000);
  await w.db.run(w.db.k.updateTable("remote_helpers").set({ reported_at: NOW + H }));
  await runEval(w.db, { repo: "app", by: { operator: OPERATOR } }, () => {}, deps(NOW + H));
  assert.deepEqual(await seen(), [["queued-call:fixup", 2, "not-defect"]]);
  assert.deepEqual(asked, ["queued-call:fixup"], "a group that grew within a day is not investigated again");
});

test("a real defect is filed once; new evidence becomes one comment a day on that issue, and private repos stay out of the text", async () => {
  const w = current = await (await world()).repo();
  await setEvalRepo(w.db, "app", OPERATOR);
  await putRepos(w.db, { name: "secretcraft", visibility: "private", default_branch: "main" });
  const finding: EvalFinding = { real_defect: true, severity: "high", title: "Fix-up call waits while a Task Runner idles", cause: "The claim refuses calls that need more time than the login has left.", evidence: [{ where: "src/remote/calls.ts:120", what: "refuses the claim" }], fix: "Refresh the login before refusing." };
  const cause = (seen: number, n: number): EvalCause => ({
    key: "queued-call:fixup", detector: "queued-call-idle-runner", summary: "s", state: "investigated", firstSeen: iso(NOW - 2 * H), lastSeen: iso(NOW), seen,
    evidence: Array.from({ length: n }, (_, i) => ({ id: `call:${100 + i}`, at: iso(NOW - i * 60_000), note: "fixup.patch queued", ref: { repo: i % 2 ? "secretcraft" : "app", number: 4 + i } })),
    investigatedAt: iso(NOW), investigatedSeen: seen, verdict: "defect", failures: 0, finding, model: "claude-opus-5-5", runId: "r", issueNumber: null, filedAt: null, reportedSeen: 0, commentedAt: null, attempts: 0, note: null,
  });
  await saveEvalCauses(w.db, [cause(3, 3)]);

  const gh: { args: string[]; input: string }[] = [];
  const exec: Exec = async (_cmd, args, o) => {
    gh.push({ args, input: String((o as { input?: string } | undefined)?.input ?? "") });
    if (args[0] === "issue" && args[1] === "create") return { code: 0, stdout: "https://github.com/storytold/app/issues/501\n", stderr: "" };
    if (args[0] === "issue" && args[1] === "comment") return { code: 0, stdout: "https://github.com/storytold/app/issues/501#issuecomment-1\n", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const file = (now: number) => runEvalFiling(w.db, { repo: "app", by: { operator: OPERATOR } }, () => {}, { exec, now: () => new Date(now) });
  const calls = (sub: string) => gh.filter((c) => c.args[0] === "issue" && c.args[1] === sub);

  assert.deepEqual((await file(NOW)).filed, [501]);
  const created = calls("create")[0]!;
  assert.ok(created.args.includes("autocraft-eval"));
  assert.ok(!created.input.includes("secretcraft") && created.input.includes("src/remote/calls.ts:120"));

  await saveEvalCauses(w.db, [{ ...(await loadEvalCauses(w.db)).get("queued-call:fixup")!, seen: 5, evidence: cause(5, 5).evidence }]);
  await file(NOW + H);
  assert.equal(calls("comment").length, 0, "no second post on the issue within a day");
  await file(NOW + 25 * H);
  await file(NOW + 26 * H);
  assert.deepEqual([calls("create").length, calls("comment").length], [1, 1]);
  assert.ok(!calls("comment")[0]!.input.includes("secretcraft"));
});

test("posted text carries no known login (bare, mentioned, in code or a path), home directory, internal or known host, private repo, unknown mention or e-mail address", async () => {
  const w = current = await (await world()).repo();
  await setEvalRepo(w.db, "app", OPERATOR);
  await w.db.run(w.db.k.insertInto("remote_helpers").values({ token_id: 7, login: "dana-k", readiness: "ready", harness: "claude", models: "{}", reserve: "{}", reported_at: NOW, slots: 1, busy: 0 }));
  await w.db.run(w.db.k.insertInto("access").values({ login: "bob-dev", role: "maintainer" }));
  await putRepos(w.db, { name: "secretrepo", visibility: "private", default_branch: "main" });
  const baseUrl = process.env.AUTOCRAFT_BASE_URL;
  process.env.AUTOCRAFT_BASE_URL = "https://dash.example-host.dev";
  const finding: EvalFinding = {
    real_defect: true, severity: "medium", title: "Approval by dana-k never reaches the queue",
    cause: "The answer from dana-k (mentioned as @dana-k, then @someone-else) is read by `src/core/answer.ts`; write to dana@example.org or see http://runner.internal:8080/jobs/9.",
    evidence: [{ where: "src/core/answer.ts:40", what: "drops the answer of dana-k" }],
    fix: "Queue the answer. Seen as `@dana-k` in /home/dana-k/x, /Users/jdoe/y and C:\\Users\\jdoe\\z, users/bob-dev, dana-k/pub, github.com/dana-k/x, k8s.example-host.dev, autocraft-db.craft.svc.cluster.local:5432 and `secretrepo.git`.",
  };
  await saveEvalCauses(w.db, [{
    key: "queued-call:fixup", detector: "queued-call-idle-runner", summary: "s", state: "investigated", firstSeen: iso(NOW - H), lastSeen: iso(NOW), seen: 1,
    evidence: [{ id: "call:3", at: iso(NOW), note: "answered by dana-k", ref: { repo: "app", number: 3 } }],
    investigatedAt: iso(NOW), investigatedSeen: 1, verdict: "defect", failures: 0, finding, model: "claude-opus-5-5", runId: "r", issueNumber: null, filedAt: null, reportedSeen: 0, commentedAt: null, attempts: 0, note: null,
  }]);
  const posted: string[] = [];
  const exec: Exec = async (_cmd, args, o) => {
    if (args[0] === "issue" && args[1] === "create") { posted.push(args.join(" "), String((o as { input?: string } | undefined)?.input ?? "")); return { code: 0, stdout: "https://github.com/storytold/app/issues/9\n", stderr: "" }; }
    return { code: 0, stdout: "", stderr: "" };
  };
  try {
    assert.deepEqual((await runEvalFiling(w.db, { repo: "app", by: { operator: OPERATOR } }, () => {}, { exec, now: () => new Date(NOW) })).filed, [9]);
  } finally {
    if (baseUrl === undefined) delete process.env.AUTOCRAFT_BASE_URL; else process.env.AUTOCRAFT_BASE_URL = baseUrl;
  }
  const text = posted.join("\n");
  for (const gone of ["dana-k", "bob-dev", "jdoe", "someone-else", "@", "dana@example.org", "runner.internal", "example-host", "svc.cluster", "secretrepo"]) assert.ok(!text.includes(gone), `${gone} is posted`);
  assert.ok(text.includes("a Task Runner owner") && text.includes("src/core/answer.ts:40"));
});

test("a build is slow only when it is both long and well over its own repo, step and plan's median", () => {
  const M = 60_000;
  let id = 0;
  const PLAIN = ["fetch deps", "check", "test"], PG = ["fetch deps", "check", "test", "test:pg:ci"];
  // A build of `min` minutes that ended `agoH` hours before NOW, with the planned steps `plan`.
  const build = (repo: string, step: string, min: number, agoH = 1, plan = PLAIN): EvalFacts["builds"][number] => {
    const end = NOW - agoH * H;
    return { id: ++id, step, repo, number: null, state: "done", queuedAt: iso(end - min * M), claimedAt: iso(end - min * M + M), endedAt: iso(end), plan, steps: [{ step: "test", durationMs: (min - 2) * M }] };
  };
  const builds = [
    // Usual builds of 10 to 16 minutes, the 16-minute one within its median's range; one of 40 minutes.
    build("app", "ci", 10, 30), build("app", "ci", 12, 50), build("app", "ci", 14, 70), build("app", "ci", 16), build("app", "ci", 40),
    // Another step of the same repo is not compared with it: its builds are all long.
    build("app", "car", 40, 30), build("app", "car", 42, 50), build("app", "car", 45),
    // Well over the median but short.
    build("lib", "ci", 2, 30), build("lib", "ci", 2, 50), build("lib", "ci", 2, 70), build("lib", "ci", 9),
    // Too few builds for a median.
    build("tool", "ci", 5, 30), build("tool", "ci", 60),
    // Slow, but it ended before the last 24 hours.
    build("app", "ci", 50, 30),
    // Builds that also run test:pg:ci take longer than the plain ones; pooled with them, all would be over 1.5 times the median.
    build("svc", "ci", 10, 30), build("svc", "ci", 11, 50), build("svc", "ci", 12), build("svc", "ci", 10, 70), build("svc", "ci", 11, 90),
    build("svc", "ci", 30, 2, PG), build("svc", "ci", 32, 3, PG), build("svc", "ci", 34, 4, PG),
    // Slow for its own plan, which lists the same steps in another order.
    build("svc", "ci", 60, 1, [...PG].reverse()),
  ];
  const facts: EvalFacts = { queuedCalls: [], runners: [], liveJobs: [], endedJobs: [], audit: [], merged: [], builds, taskRuns: [], firstCalls: [], podPhases: [] };
  const slow = detect({ facts, checks: [], nowMs: NOW, runnerFreshMs: 0 }).filter((g) => g.detector === "ci-slow").flatMap((g) => g.evidence.map((e) => e.id));
  assert.deepEqual(slow.sort(), [`build:${builds[4]!.id}`, `build:${builds.at(-1)!.id}`].sort());
});

test("ci-slow skips warm producer builds while still flagging slow autocraft-ci builds", () => {
  const M = 60_000;
  let id = 0;
  const PLAN = ["warm build"];
  const build = (step: string, min: number, agoH = 1): EvalFacts["builds"][number] => {
    const end = NOW - agoH * H;
    return { id: ++id, step, repo: "app", number: null, state: "done", queuedAt: iso(end - min * M), claimedAt: iso(end - min * M + M), endedAt: iso(end), plan: PLAN, steps: [{ step: "warm build", durationMs: (min - 1) * M }] };
  };
  const builds = [
    build(WARM_STEP, 5, 30), build(WARM_STEP, 6, 50), build(WARM_STEP, 7, 70), build(WARM_STEP, 30, 1),
    build(AUTOCRAFT_CI_STEP, 5, 30), build(AUTOCRAFT_CI_STEP, 6, 50), build(AUTOCRAFT_CI_STEP, 7, 70), build(AUTOCRAFT_CI_STEP, 30, 1),
  ];
  const facts: EvalFacts = { queuedCalls: [], runners: [], liveJobs: [], endedJobs: [], audit: [], merged: [], builds, taskRuns: [], firstCalls: [], podPhases: [] };
  const groups = detect({ facts, checks: [], nowMs: NOW, runnerFreshMs: 0 }).filter((g) => g.detector === "ci-slow");
  assert.deepEqual(groups.map((g) => g.key), [`ci-slow:${AUTOCRAFT_CI_STEP}`]);
  assert.deepEqual(groups[0]!.evidence.map((e) => e.id), [`build:${builds[7]!.id}`]);
});

test("ci-slow labels a requeued build's claim span as queued → last claim and times that attempt's first pod", () => {
  const M = 60_000, S = 1000;
  const PLAN = ["check", "test"];
  const build = (id: number, min: number, agoH: number, claimOffsetMin = 1): EvalFacts["builds"][number] => {
    const end = NOW - agoH * H;
    return { id, step: AUTOCRAFT_CI_STEP, repo: "app", number: 42, state: "done", queuedAt: iso(end - min * M), claimedAt: iso(end - min * M + claimOffsetMin * M), endedAt: iso(end), plan: PLAN, steps: [{ step: "test", durationMs: 8 * M }] };
  };
  const slow = build(4, 45, 1, 35);
  const lastClaim = Date.parse(slow.claimedAt!);
  const pod = (name: string, created: number, schedAfterS: number): EvalFacts["podPhases"] => [
    { kind: "build", refId: 4, pod: name, podCreatedAt: iso(created), stage: 0, phase: "created", startedAt: iso(created), endedAt: null },
    { kind: "build", refId: 4, pod: name, podCreatedAt: iso(created), stage: 0, phase: "scheduled", startedAt: iso(created + schedAfterS * S), endedAt: null },
  ];
  const podPhases = [
    // First attempt's pod created 30 min before the requeue's last claim.
    ...pod("build-4-attempt-1", lastClaim - 30 * M, 5),
    // Requeued attempt's pod created 20 s after last claim and scheduled 10 s later (30 s after last claim).
    ...pod("build-4-attempt-2", lastClaim + 20 * S, 10),
  ];
  const facts: EvalFacts = {
    queuedCalls: [], runners: [], liveJobs: [], endedJobs: [], audit: [], merged: [],
    builds: [build(1, 10, 30), build(2, 11, 50), build(3, 12, 70), slow],
    taskRuns: [], firstCalls: [], podPhases,
  };
  const groups = detect({ facts, checks: [], nowMs: NOW, runnerFreshMs: 0 }).filter((g) => g.detector === "ci-slow");
  assert.equal(groups.length, 1);
  const note = groups[0]!.evidence[0]!.note;
  assert.match(note, /queued → last claim 35 min/);
  assert.match(note, /last claim → first pod scheduled 30 s/);
  assert.doesNotMatch(note, /queued → claimed/);
});

test("the eval facts carry the planned step names of every build in the window, and step times only of the recent ones", async () => {
  const w = current = await (await world()).repo();
  const now = Date.now(), DAY = 24 * H, q = queryDb(w.db);
  const add = async (plan: string[], state: string, endedAgo: number | null) => Number((await q.get(q.k.insertInto("build_tasks").values({
    step: "autocraft-ci", repo: "app", head_sha: "a".repeat(40), requires: "{}", state, queued_at: iso(now - 4 * DAY), claimed_at: iso(now - 4 * DAY),
    ended_at: endedAgo === null ? null : iso(now - endedAgo), results: JSON.stringify([{ step: "check", exitCode: 0, durationMs: 5, timedOut: false }]),
    plan: JSON.stringify(plan.map((name) => ({ name, cmd: ["pnpm", "run", name], network: "none", timeoutSec: 600 }))),
  }).returning("id")))!.id);
  const old = await add(["fetch deps", "check", "test:pg:ci"], "done", 3 * DAY);
  const live = await add(["fetch deps", "test"], "running", null);
  const gone = await add(["fetch deps", "test"], "done", 9 * DAY);
  const facts = await loadEvalFacts(w.db, { sinceMs: now - DAY, mergedSinceMs: now - 7 * DAY, buildsSinceMs: now - 7 * DAY });
  const byId = new Map(facts.builds.map((b) => [b.id, b]));
  assert.deepEqual(byId.get(old)?.plan, ["check", "fetch deps", "test:pg:ci"]);
  assert.equal(byId.get(old)?.steps, null, "a build that ended before sinceMs has no step times");
  assert.deepEqual(byId.get(live)?.plan, ["fetch deps", "test"]);
  assert.ok(!byId.has(gone), "a build that ended before the window is not read");
});

test("a resumed workspace pod is timed from when it was made, a workspace's first pod from the claim", () => {
  const M = 60_000, S = 1000;
  const claimed = NOW - 3 * H;
  const phases: EvalFacts["podPhases"] = [];
  // One workspace pod: made at `made`, scheduled `schedS` seconds later and ready `readyS` seconds after it was made.
  const pod = (ws: number, name: string, made: number, schedS: number, readyS: number) => {
    const row = (phase: string, at: number) => ({ kind: "workspace" as const, refId: ws, pod: name, podCreatedAt: iso(made), stage: null, phase, startedAt: iso(at), endedAt: null });
    phases.push(row("created", made), row("scheduled", made + schedS * S), row("ready", made + readyS * S));
  };
  // A: its first pod was up before the claim; it resumed 40 minutes after the claim and was ready 20 s later.
  pod(1, "ws-1-a", claimed - H, 5, 30);
  pod(1, "ws-1-b", claimed + 40 * M, 5, 20);
  // B: resumed 30 minutes after the claim and waited 10 minutes for a node.
  pod(2, "ws-2-a", claimed - H, 5, 30);
  pod(2, "ws-2-b", claimed + 30 * M, 600, 630);
  // C: its first pod was made 10 minutes after the claim and was ready quickly.
  pod(3, "ws-3-a", claimed + 10 * M, 5, 20);
  const run = (id: number, workspaceId: number): EvalFacts["taskRuns"][number] => ({
    id, taskId: id, kind: "ci-fix", repo: "app", number: id, try: 1, claimedAt: iso(claimed), endedAt: iso(claimed + 2 * H), endKind: "done", outcome: "pushed",
    layer: null, error: null, workspaceId, firstCallId: null, taskState: "done",
  });
  const facts: EvalFacts = { queuedCalls: [], runners: [], liveJobs: [], endedJobs: [], audit: [], merged: [], builds: [], taskRuns: [run(11, 1), run(12, 2), run(13, 3)], firstCalls: [], podPhases: phases };
  const evidence = detect({ facts, checks: [], nowMs: NOW, runnerFreshMs: 0 }).filter((g) => g.detector === "pod-start-slow").flatMap((g) => g.evidence);
  assert.deepEqual(evidence.map((e) => e.id).sort(), ["run:12", "run:13"]);
  assert.match(evidence.find((e) => e.id === "run:12")!.note, /resumed pod/);
  assert.doesNotMatch(evidence.find((e) => e.id === "run:13")!.note, /resumed pod/);
});

test("a task's start gap leaves out the queue wait for a busy Task Runner", () => {
  const M = 60_000;
  const facts: EvalFacts = { queuedCalls: [], runners: [], liveJobs: [], endedJobs: [], audit: [], merged: [], builds: [], taskRuns: [], firstCalls: [], podPhases: [] };
  // A conflict task run whose workspace was seeded at `ready`, and its first call.
  const run = (id: number, ready: number, call: Omit<EvalFacts["firstCalls"][number], "id">) => {
    facts.taskRuns.push({ id, taskId: id, kind: "conflict", repo: "app", number: id, try: 1, claimedAt: iso(ready - 3 * M), endedAt: null, endKind: null, outcome: null, layer: null, error: null, workspaceId: id, firstCallId: 100 + id, taskState: "running" });
    facts.firstCalls.push({ id: 100 + id, ...call });
    facts.podPhases.push(
      { kind: "workspace", refId: id, pod: `ws-${id}`, podCreatedAt: iso(ready - 2 * M), stage: null, phase: "created", startedAt: iso(ready - 2 * M), endedAt: null },
      { kind: "workspace", refId: id, pod: `ws-${id}`, podCreatedAt: iso(ready - 2 * M), stage: null, phase: "seeded", startedAt: iso(ready), endedAt: null },
    );
  };
  const t = NOW - 2 * H;
  // Queued seconds after the workspace was ready, taken by the Task Runner 20 minutes later, running at once.
  run(1, t, { state: "done", since: t + 10_000, leasedAt: t + 10_000 + 20 * M, startedAt: t + 10_000 + 20 * M + 5_000 });
  // Queued 5 minutes after the workspace was ready and taken at once.
  run(2, t, { state: "done", since: t + 5 * M, leasedAt: t + 5 * M, startedAt: t + 5 * M + 1_000 });
  // Queued seconds after the workspace was ready and still queued 25 minutes later.
  run(3, NOW - 25 * M, { state: "queued", since: NOW - 25 * M + 30_000, leasedAt: null, startedAt: null });
  const groups = detect({ facts, checks: [], nowMs: NOW, runnerFreshMs: 0 }).filter((g) => g.detector === "task-start-gap");
  assert.deepEqual(groups.map((g) => [g.key, g.evidence.map((e) => e.id)]), [["task-start-gap:conflict", ["run:2"]]]);
  assert.match(groups[0]!.evidence[0]!.note, /queued → taken by the Task Runner/);
});

const D = 24 * H;
const BOT = "craft-bot";

const groomFinding = (title: string): EvalFinding => ({ real_defect: true, severity: "medium", title, cause: `${title}: the claim refuses the call.`, evidence: [{ where: "src/remote/calls.ts:120", what: "refuses the claim" }], fix: "Refresh the login first." });
/** A cause with one piece of evidence at `at`, filed on `issue` (null: a new real defect with no issue yet). */
const groomCause = (key: string, at: number, issue: number | null): EvalCause => ({
  key, detector: "queued-call-idle-runner", summary: `${key} seen`, state: issue === null ? "investigated" : "filed", firstSeen: iso(at - D), lastSeen: iso(NOW), seen: 1,
  evidence: [{ id: `call:${key}`, at: iso(at), note: "queued" }], investigatedAt: iso(at), investigatedSeen: 1, verdict: "defect", failures: 0,
  finding: groomFinding(key), model: "claude-opus-5-5", runId: "r", issueNumber: issue, filedAt: issue === null ? null : iso(at - D), reportedSeen: issue === null ? 0 : 1, commentedAt: null, attempts: 0, note: null,
});

test("grooming consolidates a duplicate pair, closes a quiet fixed cause, links a matching new cause with a comment and refuses a close that fresh evidence contradicts", async () => {
  const w = current = await (await world()).repo();
  const db = w.db;
  await setEvalRepo(db, "app", OPERATOR);
  await writeSetting(db, "pipeline_login", BOT);
  // Deploys 5 and 2 days ago.
  await writeSetting(db, "core_health", JSON.stringify({ releasedFor: ["a", "b"], layers: {}, releases: [{ version: "a", at: iso(NOW - 5 * D) }, { version: "b", at: iso(NOW - 2 * D) }] }));
  const issue = (number: number, title: string) => ({ repo: "app", number, kind: "issue", state: "OPEN", title, body: "b", author: BOT, created_at: iso(NOW - 10 * D), updated_at: iso(NOW - D), labels: JSON.stringify(["autocraft-eval"]) });
  await db.run(db.k.insertInto("items").values([
    issue(10, "Fix-up calls wait while a Task Runner idles"), issue(11, "Review calls wait while a Task Runner idles"), issue(12, "Main CI poll fails"), issue(13, "Fix tasks retry"), issue(15, "Quiet poll fails"),
    // Issues a person commented on after the last sync: the mirror holds no comment on them, the live read does.
    issue(16, "Other calls wait while a Task Runner idles"), issue(17, "Other poll fails"),
    // A person's eval-labelled issue is not AutoCraft's: never touched.
    { ...issue(14, "Someone's own issue"), author: "dana" },
    // PR 30 closes issue 12 and was merged before the second deploy; PR 31 mentions issue 13.
    { repo: "app", number: 30, kind: "pr", state: "MERGED", title: "Fix the poll", body: "", author: "dana", created_at: iso(NOW - 4 * D), merged_at: iso(NOW - 3 * D), closing_issues: "[12]", text_refs: "[[12],[12]]", labels: "[]" },
    { repo: "app", number: 31, kind: "pr", state: "MERGED", title: "Retry less", body: "", author: "dana", created_at: iso(NOW - 4 * D), merged_at: iso(NOW - 3 * D), closing_issues: "[]", text_refs: "[[],[13]]", labels: "[]" },
  ]));
  await saveEvalCauses(db, [
    groomCause("queued-call:fixup", NOW - H, 10), groomCause("queued-call:review", NOW - 2 * H, 11),
    // Quiet since 4 days, before PR 30's deploy.
    groomCause("job-failed:main-ci:3f2a", NOW - 4 * D, 12),
    // Evidence a day ago, after the deploy that holds PR 31.
    groomCause("retries:fix", NOW - D, 13),
    // Quiet since 4 days, with the deploy of 2 days ago since: closes with no pull request.
    groomCause("quiet:poll", NOW - 4 * D, 15),
    groomCause("running-jobs-wait-on-calls", NOW - H, null),
    groomCause("queued-call:other", NOW - 3 * H, 16), groomCause("quiet:other", NOW - 4 * D, 17),
  ]);

  const actions: GroomAction[] = [
    { action: "consolidate", canonical: 10, duplicates: [11, 16], reason: "Both wait on the same claim rule." },
    { action: "close-fixed", issue: 12, pr: 30, reason: "Pull request 30 fixed the poll." },
    { action: "comment", cause: "running-jobs-wait-on-calls", issue: 10, reason: "The jobs wait on the same refused claims." },
    { action: "close-fixed", issue: 13, pr: 31, reason: "Pull request 31 should have fixed it." },
    { action: "close-fixed", issue: 14, pr: null, reason: "Quiet." },
    { action: "close-fixed", issue: 15, pr: null, reason: "No evidence for days, and a deploy since." },
    { action: "close-fixed", issue: 17, pr: null, reason: "No evidence for days, and a deploy since." },
  ];
  const asked: number[][] = [];
  const gh: { args: string[]; input: string }[] = [];
  const exec: Exec = async (_cmd, args, o) => {
    gh.push({ args, input: String((o as { input?: string } | undefined)?.input ?? "") });
    if (args[0] === "issue" && args[1] === "comment") return { code: 0, stdout: `https://github.com/storytold/app/issues/${args[2]}#issuecomment-${gh.length}\n`, stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const closes: { id: string; reason?: string; dup?: string }[] = [];
  const querier = {
    spent: 0, remaining: 5000,
    async query(query: string, vars: Record<string, unknown>) {
      if (query.includes("issueOrPullRequest")) {
        const comments = vars.n === 16 || vars.n === 17 ? { totalCount: 1, nodes: [{ author: { login: "dana" } }] } : { totalCount: 0, nodes: [] };
        return { repository: { issueOrPullRequest: { __typename: "Issue", id: `I_${String(vars.n)}`, state: "OPEN", comments } } };
      }
      if (query.includes("closeIssue")) closes.push(vars as { id: string });
      return {};
    },
  } as unknown as Querier;
  const deps: EvalDeps = {
    now: () => NOW, runnerFreshMs: 10 * 60_000, checks: async () => [], checkout: async () => null,
    groom: async (input) => { asked.push(input.issues.map((i) => i.number)); return { value: actions, model: "claude-opus-5-5" }; },
    file: { exec, now: () => new Date(NOW), querier: () => querier },
  };
  const s = await runEval(db, { repo: "app", by: { operator: OPERATOR } }, () => {}, deps);

  assert.deepEqual(asked, [[10, 11, 12, 13, 15, 16, 17]], "the call sees only AutoCraft's own open eval issues");
  const causes = await loadEvalCauses(db);
  const commentsOn = (n: number) => gh.filter((c) => c.args[0] === "issue" && c.args[1] === "comment" && c.args[2] === String(n)).map((c) => c.input);

  // The duplicate closes as a duplicate of the canonical issue, and its cause reports there now.
  assert.ok(closes.some((c) => c.id === "I_11" && c.reason === "DUPLICATE" && c.dup === "I_10"));
  assert.equal(causes.get("queued-call:review")!.issueNumber, 10);
  assert.ok(commentsOn(11).some((t) => t.includes("duplicate of issue 10")));
  assert.ok(commentsOn(10).some((t) => t.includes("queued-call:review")), "the canonical issue lists the moved cause");

  // The fixed issue closes as completed, with a comment that names the pull request.
  assert.ok(closes.some((c) => c.id === "I_12" && c.reason === "COMPLETED"));
  assert.ok(commentsOn(12).some((t) => t.includes("pull request 30")));

  // The quiet issue closes as completed with no pull request, on the 3 quiet days and the deploy since.
  assert.ok(closes.some((c) => c.id === "I_15" && c.reason === "COMPLETED"));
  assert.ok(commentsOn(15).length === 1);

  // The new cause is linked to the open issue by one comment and never filed on its own.
  const linked = causes.get("running-jobs-wait-on-calls")!;
  assert.deepEqual([linked.state, linked.issueNumber], ["filed", 10]);
  assert.equal(commentsOn(10).filter((t) => t.includes("running-jobs-wait-on-calls")).length, 1);
  assert.equal(gh.filter((c) => c.args[0] === "issue" && c.args[1] === "create").length, 0);

  // Fresh evidence after the deploy refuses the close, and the person's issue is out of scope.
  assert.ok(!closes.some((c) => c.id === "I_13" || c.id === "I_14"));
  assert.deepEqual([commentsOn(13).length, commentsOn(14).length], [0, 0]);

  // A person's comment since the last sync, seen only by the live read, stops the close as fixed and the close as a duplicate:
  // neither issue gets a comment, and the duplicate's cause stays on it.
  assert.ok(!closes.some((c) => c.id === "I_16" || c.id === "I_17"));
  assert.deepEqual([commentsOn(16).length, commentsOn(17).length], [0, 0]);
  assert.equal(causes.get("queued-call:other")!.issueNumber, 16);
  assert.ok(!commentsOn(10).some((t) => t.includes("queued-call:other")), "the canonical issue does not list a cause that stayed");
  assert.ok(s.grooming && s.grooming.refused >= 2 && s.grooming.closed === 2 && s.grooming.consolidated === 1 && s.grooming.linked === 1);
});

test("a task waiting 5 minutes for a Task Runner that may take it and reports free slots makes one group with that runner's answer; a later run adds nothing for it", async () => {
  const w = current = await (await world()).repo();
  await setEvalRepo(w.db, "app", OPERATOR);
  const free = [{ slots: 21, busy: 7, skip: null }];
  const answer = (login: string, why: string | null, o: { userLeased?: number; runners?: typeof free } = {}) => ({
    login, takes: why === null, why, text: `${login} (shared Task Runner): ${why ?? "takes it now"}`, numbers: { maxCalls: 20, userLeased: o.userLeased ?? 10 }, runners: o.runners ?? free,
  });
  const waiting = (taskId: number, minutes: number, reasons: RunnerWaitFact["reasons"]): RunnerWaitFact => ({ taskId, kind: "fix", item: { repo: "app", number: taskId }, since: iso(NOW - minutes * 60_000), reasons });
  const waits = [
    waiting(1, 6, [answer("dylan", "reserved"), answer("ben", "task-kind")]),
    // Not yet 5 minutes.
    waiting(2, 4, [answer("dylan", "reserved")]),
    // Its only runner with free slots skips the task kind; the one that would take it reports none free.
    waiting(3, 6, [answer("ben", "task-kind"), answer("cy", "busy", { runners: [{ slots: 4, busy: 4, skip: null }] })]),
    // Max calls at once reached by leases alone is the user's own limit.
    waiting(4, 6, [answer("ana", "at-limit", { userLeased: 20 })]),
    // A full multi-slot runner: 3 of 4 slots busy leaves only the fast lane, which routing does not count as room.
    waiting(5, 6, [answer("cy", "busy", { runners: [{ slots: 4, busy: 3, skip: null }] })]),
  ];
  const facts: EvalFacts = { queuedCalls: [], runners: [], liveJobs: [], endedJobs: [], audit: [], merged: [], builds: [], taskRuns: [], firstCalls: [], podPhases: [] };
  const groups = detect({ facts, checks: [], nowMs: NOW, runnerFreshMs: 0, runnerWaits: waits }).filter((g) => g.detector === "task-waits-free-runner");
  assert.deepEqual(groups.map((g) => [g.key, g.evidence.map((e) => e.id)]), [["runner-wait:reserved", ["task:1:0"]]]);
  assert.ok(groups.every((g) => g.evidence.every((e) => !e.id.includes("dylan"))));
  assert.match(groups[0]!.evidence[0]!.note, /dylan \(shared Task Runner\): reserved/);

  const deps = (now: number): EvalDeps => ({
    now: () => now, runnerFreshMs: 10 * 60_000, checks: async () => [], checkout: async () => null, runnerWaits: async () => waits,
    ask: async () => ({ value: { real_defect: false, severity: "low", title: "Held slots", cause: "Runs bound without a call hold them.", evidence: [], fix: "" }, model: "opus" }),
  });
  await runEval(w.db, { repo: "app", by: { operator: OPERATOR } }, () => {}, deps(NOW));
  await runEval(w.db, { repo: "app", by: { operator: OPERATOR } }, () => {}, deps(NOW + 30_000));
  const cause = (await loadEvalCauses(w.db)).get("runner-wait:reserved");
  assert.deepEqual([cause?.seen, cause?.evidence.map((e) => e.id)], [1, ["task:1:0"]]);
});

/** A cause of the task-start-gap detector with two pieces of evidence, the newest at `at`; `verdict` detector-wrong carries a finding that blames the detector. */
const startGap = (kind: string, at: number, verdict: "detector-wrong" | "defect"): EvalCause => ({
  key: `task-start-gap:${kind}`, detector: "task-start-gap", summary: `${kind} tasks start late`, state: "investigated", firstSeen: iso(at - H), lastSeen: iso(at), seen: 2,
  evidence: [{ id: `run:${kind}-1`, at: iso(at), note: "first call 4 min after ready" }, { id: `run:${kind}-2`, at: iso(at - 30 * 60_000), note: "first call 3 min after ready" }],
  investigatedAt: iso(at), investigatedSeen: 2, verdict, failures: 0,
  finding: verdict === "detector-wrong"
    ? { real_defect: false, detector_wrong: true, severity: "medium", title: "The start-gap detector measures from the wrong pod phase", cause: "It counts the seeding of the tree as the gap.", evidence: [{ where: "src/eval/detect.ts:300", what: "starts the gap at ready, not at seeded" }], fix: "Start the gap at the seeded phase." }
    : { real_defect: true, severity: "medium", title: `${kind} tasks wait for their first call`, cause: "The first call waits for the session lock.", evidence: [{ where: "src/task/session.ts:40", what: "waits for the lock" }], fix: "Take the lock earlier." },
  model: "claude-opus-5-5", runId: "r", issueNumber: null, filedAt: null, reportedSeen: 0, commentedAt: null, attempts: 0, note: null,
});

test("causes whose detector misreads its records file one issue per detector, and hold its other causes back until a deploy after that issue closes", async () => {
  const w = current = await (await world()).repo();
  const db = w.db;
  await setEvalRepo(db, "app", OPERATOR);
  await saveEvalCauses(db, [startGap("fix", NOW - H, "detector-wrong"), startGap("review", NOW - 2 * H, "detector-wrong")]);
  const created: string[] = [];
  const exec: Exec = async (_cmd, args, o) => {
    if (args[0] === "issue" && args[1] === "create") { created.push(String((o as { input?: string } | undefined)?.input ?? "")); return { code: 0, stdout: `https://github.com/storytold/app/issues/${600 + created.length}\n`, stderr: "" }; }
    return { code: 0, stdout: "", stderr: "" };
  };
  const file = (now: number) => runEvalFiling(db, { repo: "app", by: { operator: OPERATOR } }, () => {}, { exec, now: () => new Date(now) });

  assert.deepEqual((await file(NOW)).filed, [601]);
  assert.equal(created.length, 1);
  for (const named of ["detector:task-start-gap", "task-start-gap:fix", "task-start-gap:review", "src/eval/detect.ts:300"]) assert.ok(created[0]!.includes(named), `the issue names ${named}`);
  let causes = await loadEvalCauses(db);
  assert.deepEqual([causes.get("detector:task-start-gap")?.state, causes.get("detector:task-start-gap")?.issueNumber], ["filed", 601]);
  assert.deepEqual(["fix", "review"].map((k) => causes.get(`task-start-gap:${k}`)?.issueNumber), [null, null]);
  await file(NOW + H);
  assert.equal(created.length, 1, "the misreadings are filed once");

  // A real defect of the same detector waits while the detector's issue is open.
  await saveEvalCauses(db, [startGap("implement", NOW + H, "defect")]);
  await db.run(db.k.insertInto("items").values({ repo: "app", number: 601, kind: "issue", state: "OPEN", title: "t", body: "b", author: "craft-bot", created_at: iso(NOW), updated_at: iso(NOW), labels: JSON.stringify(["autocraft-eval"]) }));
  await file(NOW + 2 * H);
  assert.equal(created.length, 1, "held back while the detector's issue is open");

  // Closed as completed with no deploy after the close: still held back.
  await db.run(db.k.updateTable("items").set({ state: "CLOSED", state_reason: "COMPLETED", closed_at: iso(NOW + 3 * H) }).where("number", "=", 601));
  await file(NOW + 4 * H);
  assert.equal(created.length, 1, "held back until a deploy follows the close");

  // A deploy after the close lifts the hold for evidence newer than it.
  await writeSetting(db, "core_health", JSON.stringify({ releasedFor: ["a"], layers: {}, releases: [{ version: "a", at: iso(NOW + 5 * H) }] }));
  await file(NOW + 6 * H);
  assert.equal(created.length, 1, "evidence from before the deploy is not filed");
  await saveEvalCauses(db, [startGap("implement", NOW + 6 * H, "defect")]);
  assert.deepEqual((await file(NOW + 7 * H)).filed, [602]);
  assert.ok(created[1]!.includes("task-start-gap:implement") && !created[1]!.includes("detector:task-start-gap"));
  causes = await loadEvalCauses(db);
  assert.equal(causes.get("detector:task-start-gap")?.issueNumber, 601, "old misreadings bring no new detector issue");
});

test("an investigation gets the head and the commits since the cause was first seen, and a cause a later commit fixed is not filed", async () => {
  const w = current = await (await world()).repo();
  await setEvalRepo(w.db, "app", OPERATOR);
  await w.db.run(w.db.k.insertInto("remote_helpers").values({ token_id: 1, login: "maintainer", readiness: "ready", harness: "claude", models: "{}", reserve: "{}", reported_at: NOW, slots: 2, busy: 0 }));
  await queueCall(w, 41, NOW - 45 * 60_000);
  const head = "c0ffee".padEnd(40, "0");
  const fix = { sha: head, at: iso(NOW - 10 * 60_000), subject: "Refresh the login before a claim is refused", files: ["src/remote/calls.ts"] };
  const read: { repo: string; head: string; since: string }[] = [];
  let created = 0;
  const exec: Exec = async (_cmd, args) => {
    if (args[0] === "issue" && args[1] === "create") { created++; return { code: 0, stdout: "https://github.com/storytold/app/issues/700\n", stderr: "" }; }
    return { code: 0, stdout: "", stderr: "" };
  };
  const deps: EvalDeps = {
    now: () => NOW, runnerFreshMs: 10 * 60_000, checks: async () => [],
    checkout: async () => ({ dir: "/tmp/checkout", head }),
    commits: async (repo, h, since) => { read.push({ repo, head: h, since }); return [fix]; },
    ask: async (input) => {
      assert.equal(input.head, head);
      assert.deepEqual(input.commits!.map((c) => c.sha), [head]);
      assert.ok(input.commits![0]!.at > input.evidence.reduce((m, e) => (e.at > m ? e.at : m), ""), "the commit came after the last evidence");
      return { value: { real_defect: false, severity: "medium", title: "Fixed by a later commit", cause: `Commit ${head.slice(0, 12)} refreshes the login before the claim is refused.`, evidence: [], fix: "" }, model: "opus" };
    },
    file: { exec, now: () => new Date(NOW) },
  };
  await runEval(w.db, { repo: "app", by: { operator: OPERATOR } }, () => {}, deps);
  assert.deepEqual(read.map((r) => [r.repo, r.head]), [["app", head]]);
  assert.ok(read[0]!.since <= iso(NOW - 45 * 60_000), "the commits reach back to the oldest evidence");
  const cause = (await loadEvalCauses(w.db)).get("queued-call:fixup");
  assert.deepEqual([cause?.verdict, cause?.issueNumber, created], ["not-defect", null, 0]);
});

test("the commits an investigation reads are the default branch's own since a time, a merge with the files it brought in", async () => {
  const work = join(SCRATCH, "eval-log-work");
  mkdirSync(work, { recursive: true });
  const git = (at: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: work, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at } }).trim();
  const commit = (at: string, file: string, subject: string) => { writeFileSync(join(work, file), subject); git(at, "add", "-A"); git(at, "commit", "-q", "-m", subject); };
  git("2026-11-01T00:00:00Z", "init", "-q", "-b", "main");
  commit("2026-11-01T00:00:00Z", "old.ts", "Before the cause");
  commit("2026-11-20T00:00:00Z", "a.ts", "Change a");
  git("2026-11-21T00:00:00Z", "checkout", "-q", "-b", "side");
  commit("2026-11-21T00:00:00Z", "b.ts", "Side change");
  git("2026-11-22T00:00:00Z", "checkout", "-q", "main");
  git("2026-11-22T00:00:00Z", "merge", "-q", "--no-ff", "-m", "Merge side", "side");
  commit("2026-11-23T00:00:00Z", " é.ts ", "A name git would quote");
  git("2026-11-22T00:00:00Z", "clone", "-q", "--bare", work, join(SCRATCH, "eval-log-mirror", "app"));
  const head = git("2026-11-22T00:00:00Z", "rev-parse", "HEAD");
  const got = await new Git(realExec, join(SCRATCH, "eval-log-mirror"), "app").logSince(head, "2026-11-10T00:00:00.000Z", 10);
  assert.deepEqual(got.map((c) => [c.subject, c.files]), [["A name git would quote", [" é.ts "]], ["Merge side", ["b.ts"]], ["Change a", ["a.ts"]]]);
  assert.equal(got[0]!.sha, head);
  assert.ok(got.every((c) => c.at >= "2026-11-10T00:00:00.000Z"));
});

test("a cut commit list keeps the commits right after the last evidence and says what it leaves out; a failed read is unknown, not empty", async () => {
  const w = current = await (await world()).repo();
  await setEvalRepo(w.db, "app", OPERATOR);
  await w.db.run(w.db.k.insertInto("remote_helpers").values({ token_id: 1, login: "maintainer", readiness: "ready", harness: "claude", models: "{}", reserve: "{}", reported_at: NOW, slots: 2, busy: 0 }));
  await queueCall(w, 41, NOW - 45 * 60_000);
  const head = "c0ffee".padEnd(40, "0");
  // Newest first, all after the last evidence; the oldest one changed many files.
  const many = Array.from({ length: 100 }, (_, i) => ({ sha: String(i).padStart(40, "0"), at: iso(NOW - i * 1000), subject: `c${i}`, files: i === 99 ? Array.from({ length: 100 }, (_, n) => `f${n}.ts`) : ["a.ts"] }));
  const inputs: EvalInput[] = [];
  const logs: string[] = [];
  const deps = (commits: NonNullable<EvalDeps["commits"]>): EvalDeps => ({
    now: () => NOW, runnerFreshMs: 10 * 60_000, checks: async () => [], checkout: async () => ({ dir: "/tmp/checkout", head }), commits,
    ask: async (input) => { inputs.push(input); return null; },
    file: { exec: async () => ({ code: 0, stdout: "", stderr: "" }), now: () => new Date(NOW) },
  });
  const run = (commits: NonNullable<EvalDeps["commits"]>) => dryRunEval(w.db, { repo: "app", investigate: true, text: false }, (l) => logs.push(l), deps(commits));

  await run(async () => many);
  const shown = inputs[0]!.commits!;
  assert.ok(shown.length < many.length);
  assert.equal(inputs[0]!.commits_omitted, many.length - shown.length);
  const first = shown.at(-1)!;
  assert.equal(first.subject, "c99", "the commit nearest after the last evidence is kept");
  assert.equal(first.files.length + first.files_omitted!, 100);

  await run(async () => { throw new Error("bad object"); });
  assert.equal(inputs[1]!.commits, null);
  assert.ok(logs.some((l) => l.includes("bad object")), "the failed read is logged");
});

test("a detector's issue is not quiet while its causes are misread, a new one gathers only what came after the deploy, and failed filing keeps the hold", async () => {
  const w = current = await (await world()).repo();
  const db = w.db;
  await setEvalRepo(db, "app", OPERATOR);
  await saveEvalCauses(db, [startGap("fix", NOW - H, "detector-wrong"), startGap("review", NOW - 2 * H, "detector-wrong")]);
  const created: string[] = [];
  let fail = false;
  const exec: Exec = async (_cmd, args, o) => {
    if (args[0] === "issue" && args[1] === "create") {
      if (fail) return { code: 1, stdout: "", stderr: "HTTP 422: Validation Failed" };
      created.push(String((o as { input?: string } | undefined)?.input ?? ""));
      return { code: 0, stdout: `https://github.com/storytold/app/issues/${600 + created.length}\n`, stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const logs: string[] = [];
  const file = (now: number) => runEvalFiling(db, { repo: "app", by: { operator: OPERATOR } }, (l) => logs.push(l), { exec, now: () => new Date(now) });
  await file(NOW);
  await db.run(db.k.insertInto("items").values({ repo: "app", number: 601, kind: "issue", state: "OPEN", title: "t", body: "b", author: "craft-bot", created_at: iso(NOW), updated_at: iso(NOW), labels: JSON.stringify(["autocraft-eval"]) }));
  const deploy = (at: number) => writeSetting(db, "core_health", JSON.stringify({ releasedFor: ["a"], layers: {}, releases: [{ version: "a", at: iso(at) }] }));
  await deploy(NOW + H);

  const later = NOW + 10 * 24 * H;
  const close = async () => checkGroom(await loadGroomFacts(db, "app", [...(await loadEvalCauses(db)).values()]), [{ action: "close-fixed", issue: 601, pr: null, reason: "quiet" }], later, 5);
  assert.equal((await close()).kept.length, 1, "quiet while no misreading is new");
  await saveEvalCauses(db, [startGap("fix", later - H, "detector-wrong")]);
  assert.equal((await close()).kept.length, 0, "a new misreading of a gathered cause keeps it open");

  // Closed as completed and deployed; only the fix cause is misread after that deploy. Every create fails.
  await db.run(db.k.updateTable("items").set({ state: "CLOSED", state_reason: "COMPLETED", closed_at: iso(NOW + 2 * H) }).where("number", "=", 601));
  await deploy(later - 5 * H);
  await saveEvalCauses(db, [startGap("implement", later - H, "defect")]);
  fail = true;
  for (let i = 0; i < 4; i++) await file(later + i * H);
  assert.equal(created.length, 1, "the detector's other cause stays held back");
  assert.ok(logs.some((l) => l.includes("detector:task-start-gap: not filed")), "the hold of a failed filing is logged");
  const row = (await loadEvalCauses(db)).get("detector:task-start-gap")!;
  assert.ok(row.evidence.every((e) => e.at > iso(later - 5 * H)), "a create tried again gathers nothing from before the deploy");
  assert.ok(!row.summary.includes("task-start-gap:review"));
});
