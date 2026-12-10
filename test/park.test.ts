// Parking (src/runner/park.ts): a task run whose model call waits for a Task Runner, or runs on one, parks its job (`waiting`, no
// process); the call's end wakes it in the end's transaction (a lost lease's return to the queue too), and the resumed run takes
// the call's reply without asking again. The runner
// tick wakes a job whose `wake_at` came; a task's stop wakes its parked job, which then loses the run, and a cancel ends a parked
// job at once. With `runner_park` off the same wait stays in the job's process. In the worker pool a job parks in its worker
// beside other jobs. The time scale shortens the park's 60 s.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { SCRATCH } from "./scratch.ts";

process.env.AUTOCRAFT_REMOTE_TIME_SCALE = "0.01";
process.env.AUTOCRAFT_EXTRA_STEPS = fileURLToPath(new URL("./park-steps.ts", import.meta.url));
const { insertRun, insertTask, loadRun, loadTask, moveTask } = await import("../src/data/task/index.ts");
const { saveSettings, readSettingsSnapshot } = await import("../src/data/control/settings.ts");
const { adoptCall, expireLeases, loadQueue, CALLER_GONE_MS } = await import("../src/data/runners/index.ts");
const { allocation } = await import("../src/agents/call.ts");
const { awaitCall, claimCall, leaseHeartbeat, submitCall } = await import("../src/remote/calls.ts");
const { PROTOCOL_VERSION } = await import("../src/remote/protocol.ts");
const { CALLER_STALE_MS } = await import("../src/remote/room.ts");
const { createToken } = await import("../src/dash/mcp/tokens.ts");
const { cancelJob } = await import("../src/runner/lifecycle.ts");
const { taskStep } = await import("../src/runner/core-steps.ts");
const { earlierCallOf, LOST_REPLY_MESSAGE, runTask } = await import("../src/task/session.ts");
const { Runner } = await import("../src/runner/runner.ts");
const { ParkedError, parkJob, parksIn, wakeDueJobs, withParking } = await import("../src/runner/park.ts");
const { HEAD, REPORT, firstTurn, inputs, item, review, workspace } = await import("./park-steps.ts");
const { needsPg, testDatabase } = await import("./test-db.ts");
const { failQueuedTasks, loadTasks } = await import("../src/data/build/index.ts");
const { awaitBuildTask, gateTaskOnce, LINT_STEP } = await import("../src/task/build-check.ts");
const { JobScope } = await import("../src/runner/job-scope.ts");
const { SAVED_STATE_VERSION } = await import("../src/runner/saved-state.ts");
const { JOBS_READY_CHANNEL, WAKE_CHANNEL, wakeJobs, wakeKeysOf, wakePayloads } = await import("../src/data/jobs/index.ts");
const { withLocalNotify } = await import("./helpers/local-notify.ts");
type TurnRequest = import("../src/task/session.ts").TurnRequest;
type SessionDeps = import("../src/task/session.ts").SessionDeps;
type KindModule = import("../src/task/contract.ts").KindModule;
type GateResult = import("../src/task/contract.ts").GateResult;
type WorkspaceDeps = import("../src/task/workspace.ts").WorkspaceDeps;

type Db = Awaited<ReturnType<Awaited<ReturnType<typeof testDatabase>>["open"]>>;

const CLAIMED = "2026-01-01T00:00:00Z";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "park-test-"));
after(() => rmSync(dir, { recursive: true, force: true }));

/** A running review task with its claimed run and a running task job; `park` stores runner_park (with the pool's tool host it needs). */
async function setup(park: boolean) {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  allocation.pollMs = 10;
  await saveSettings(db, [{ key: "core_v2", value: "1" }, ...(park ? [{ key: "runner_park", value: "1" }, { key: "workspace_tool_host", value: "pool" }] : [])], "test");
  await db.run(db.k.insertInto("access").values({ login: "bob", role: "maintainer" }));
  const bob = { tokenId: (await createToken(db, "bob", "helper", { kind: "runner" })).row.id, login: "bob", role: "maintainer" as const };
  const task = await insertTask(db, { item, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD }, CLAIMED);
  assert.ok(await moveTask(db, task.id, ["queued"], { state: "running", at: CLAIMED }));
  const run = await insertRun(db, { taskId: task.id, try: 1, runner: { login: "bob", helper: null }, callId: null, workspaceId: null, claimedAt: CLAIMED });
  const now = new Date().toISOString();
  const jobId = Number((await db.get(db.k.insertInto("jobs").values({ step: "task", params: JSON.stringify({ task: task.id }), requested_by: "core", requested_at: now, state: "running", started_at: now, pid: 4242 }).returning("id")))!.id);
  const calls = async () => await db.all(db.k.selectFrom("remote_calls").select(["id", "state", "consumed_at", "seen_at"]).orderBy("id"));
  const job = async () => (await db.get(db.k.selectFrom("jobs").select(["state", "wake_key", "wake_at", "waits", "resumes", "pid"]).where("id", "=", jobId)))!;
  const lease = async () => (await claimCall(db, bob, { requestId: `c-${Math.random()}`, protocol: PROTOCOL_VERSION, helperVersion: "1.2.0", harness: "claude", harnessVersion: "2.1", tiers: { top: "opus" } }, async () => true)).lease!;
  return { t, db, task, run, jobId, calls, job, lease, bob };
}

/** The job's first run, as its process runs it: parkable only when runner_park is on (exec.ts). */
async function firstRun(s: Awaited<ReturnType<typeof setup>>): Promise<unknown> {
  const task = (await loadTask(s.db, s.task.id))!;
  const go = () => runTask(s.db, task, s.run, review, { turn: firstTurn(s.db, s.jobId), workspace, inputs, taskState: async () => (await loadTask(s.db, s.task.id))!.state });
  return parksIn("task", await readSettingsSnapshot(s.db)) ? await withParking({ db: s.db, jobId: s.jobId, waits: 0 }, go) : await go();
}

/** The woken job's resumed run (the task step of a job with `resumes`), whose turns may only take the run's call. */
async function resumedRun(s: Awaited<ReturnType<typeof setup>>, asked: TurnRequest[]): Promise<void> {
  await s.db.run(s.db.k.updateTable("jobs").set({ state: "running", started_at: new Date().toISOString() }).where("id", "=", s.jobId).where("state", "=", "queued"));
  const { resumes } = await s.job();
  await taskStep(s.db, new Date().toISOString(), { kinds: { review }, session: {
    async turn(o) {
      asked.push(o);
      if (o.adopt === undefined) throw new Error("the call was asked again");
      assert.ok(await adoptCall(s.db, Number(o.adopt)));
      const out = await awaitCall(s.db, Number(o.adopt));
      assert.equal(out.state, "done");
      return { callId: o.adopt, report: JSON.parse((out as { text: string }).text), cost: 0 };
    },
    workspace, inputs, taskState: async () => (await loadTask(s.db, s.task.id))!.state,
  } }, { taskId: s.task.id, job: { id: s.jobId, resumes: Number(resumes) } });
}

test("a task run waiting for a Task Runner parks its job; it sleeps through the lease, the reply wakes it and the resumed run takes the reply without asking again", async () => {
  const s = await setup(true);
  const thrown = await firstRun(s).then(() => null, (e: unknown) => e);
  assert.ok(thrown instanceof ParkedError, `the run parked: ${String(thrown)}`);
  assert.equal(await parkJob(s.db, s.jobId, thrown.req), "waiting");
  const parked = await s.job();
  assert.equal(parked.state, "waiting");
  assert.equal(parked.pid, null, "a parked job holds no process");
  const [call] = await s.calls();
  assert.ok(parked.wake_key!.includes(`|call:${call!.id}|`) && parked.wake_key!.includes(`|task:${s.task.id}|`), parked.wake_key!);
  assert.equal(call!.state, "queued");
  assert.ok(Number(call!.seen_at) >= Date.parse(parked.wake_at!), "its call stays offered to Task Runners while nobody polls");
  assert.equal((await loadRun(s.db, s.run.id))!.endedAt, null, "the run stays open");

  // A Task Runner takes the call: the job sleeps on, and the reply's transaction wakes it.
  const lease = await s.lease();
  assert.equal(lease.id, call!.id);
  assert.equal((await s.job()).state, "waiting", "a running call needs nothing of its job");
  assert.deepEqual(await submitCall(s.db, lease.secret, { ok: true, text: JSON.stringify(REPORT), model: "claude-opus-4-5", usage: { inputTokens: 10, outputTokens: 2 } }), { accepted: true });
  assert.equal((await s.job()).state, "queued");

  const asked: TurnRequest[] = [];
  await resumedRun(s, asked);
  assert.deepEqual(asked.map((o) => o.adopt), [String(call!.id)]);
  const after = await s.calls();
  assert.equal(after.length, 1, "no second call");
  assert.notEqual(after[0]!.consumed_at, null, "the reply was read");
  assert.equal((await loadRun(s.db, s.run.id))!.end?.end, "outcome");
  await s.t.close();
});

test("a progress heartbeat of a running call sends its wake to waiting processes but leaves the job parked on it waiting", async () => {
  const s = await setup(true);
  const thrown = await firstRun(s).then(() => null, (e: unknown) => e);
  assert.ok(thrown instanceof ParkedError, `the run parked: ${String(thrown)}`);
  assert.equal(await parkJob(s.db, s.jobId, thrown.req), "waiting");
  const lease = await s.lease();
  const h = withLocalNotify(s.db);
  const heard: string[] = [];
  const sub = h.listen(WAKE_CHANNEL, (p) => { if (p !== null) heard.push(...wakeKeysOf(p)); });
  try {
    await leaseHeartbeat(h, lease.secret, { phase: "running", progress: "reading files" });
    await leaseHeartbeat(h, lease.secret, { phase: "running", progress: "reading files" });
    await leaseHeartbeat(h, lease.secret, { phase: "running", progress: "editing" });
    await sleep(50);
  } finally {
    sub?.off();
  }
  assert.deepEqual(heard, [`call:${lease.id}`, `call:${lease.id}`], "a new line sends the wake, a repeated one does not");
  assert.equal((await s.job()).state, "waiting", "the job parked on the running call is not woken by its progress");
  await s.t.close();
});

test("a claim that reads the queue after a park sees the park's seen_at stamp, not a cached one from before it", async () => {
  const s = await setup(true);
  const thrown = await firstRun(s).then(() => null, (e: unknown) => e);
  assert.ok(thrown instanceof ParkedError, `the run parked: ${String(thrown)}`);
  // A queue read (the dashboard's, the runner's) caches the call with its caller's stamp from before the park.
  const cachedAt = Date.now();
  const [before] = (await loadQueue(s.db, cachedAt)).calls;
  assert.equal(await parkJob(s.db, s.jobId, thrown.req), "waiting");
  const [call] = await s.calls();
  assert.ok(Number(call!.seen_at) > before!.seenAt, "the park stamped the call");
  // A claim later than the caller-stale window after the old stamp, while the park's stamp still holds the call.
  const at = cachedAt + 1_500;
  assert.ok(before!.seenAt < at - CALLER_STALE_MS && Number(call!.seen_at) >= at - CALLER_STALE_MS, "only the cached stamp is stale then");
  const claim = await claimCall(s.db, s.bob, { requestId: "c-cached", protocol: PROTOCOL_VERSION, helperVersion: "1.2.0", harness: "claude", harnessVersion: "2.1", tiers: { top: "opus" } }, async () => true, at);
  assert.equal(claim.lease?.id, call!.id, "the parked job's call is leased");
  await s.t.close();
});

test("parallel waits park the job on every open call, so the end of any of them wakes it", async () => {
  const s = await setup(true);
  const task = (await loadTask(s.db, s.task.id))!;
  const session = { db: s.db, task, run: s.run } as unknown as TurnRequest;
  const turn = firstTurn(s.db, s.jobId);
  // Two passes wait side by side, as a review's parallel passes do; the first rejection is the one that reaches the job's host.
  const thrown = await withParking({ db: s.db, jobId: s.jobId, waits: 0 }, async () => {
    const settled = await Promise.allSettled([turn({ ...session, prompt: "a", resume: null, readOnly: true }), turn({ ...session, prompt: "b", resume: null, readOnly: true })]);
    const r = settled.find((x): x is PromiseRejectedResult => x.status === "rejected");
    if (r) throw r.reason;
  }).then(() => null, (e: unknown) => e);
  assert.ok(thrown instanceof ParkedError, String(thrown));
  const [a, b] = await s.calls();
  assert.equal(await parkJob(s.db, s.jobId, { ...thrown.req, on: thrown.req.on.filter((k) => k !== `call:${b!.id}`) }), "waiting");
  const parked = await s.job();
  assert.ok(parked.wake_key!.includes(`|call:${a!.id}|`) && parked.wake_key!.includes(`|call:${b!.id}|`), parked.wake_key!);
  // The second call's reply wakes the job; its lease does not.
  await s.db.run(s.db.k.updateTable("remote_calls").set({ state: "failed" }).where("id", "=", a!.id));
  const lease = await s.lease();
  assert.equal(lease.id, b!.id);
  assert.equal((await s.job()).state, "waiting");
  assert.deepEqual(await submitCall(s.db, lease.secret, { ok: true, text: JSON.stringify(REPORT), model: "claude-opus-4-5", usage: { inputTokens: 10, outputTokens: 2 } }), { accepted: true });
  assert.equal((await s.job()).state, "queued");
  await s.t.close();
});

test("a run whose call a Task Runner runs parks its job; the reply wakes it and the resumed run reads the reply once", async () => {
  const s = await setup(true);
  const first = firstRun(s).then(() => null, (e: unknown) => e);
  // The Task Runner takes the call before the wait could park; the wait parks while the call runs.
  let [call] = await s.calls();
  while (!call) { await sleep(5); [call] = await s.calls(); }
  const lease = await s.lease();
  assert.equal(lease.id, call.id);
  const thrown = await first;
  assert.ok(thrown instanceof ParkedError, `the run parked: ${String(thrown)}`);
  assert.equal(await parkJob(s.db, s.jobId, thrown.req), "waiting");
  const parked = await s.job();
  assert.ok(parked.wake_key!.includes(`|call:${call.id}|`), parked.wake_key!);
  assert.equal((await s.calls())[0]!.state, "leased");
  assert.ok(Number((await s.calls())[0]!.seen_at) >= Date.parse(parked.wake_at!), "the call counts as waited on while the job sleeps");

  assert.deepEqual(await submitCall(s.db, lease.secret, { ok: true, text: JSON.stringify(REPORT), model: "claude-opus-4-5", usage: { inputTokens: 10, outputTokens: 2 } }), { accepted: true });
  assert.equal((await s.job()).state, "queued", "the reply woke the job");
  const asked: TurnRequest[] = [];
  await resumedRun(s, asked);
  assert.deepEqual(asked.map((o) => o.adopt), [String(call.id)], "the call was taken back, not asked again");
  const after = await s.calls();
  assert.equal(after.length, 1);
  assert.notEqual(after[0]!.consumed_at, null, "the reply was read");
  assert.equal(await earlierCallOf(s.db, String(call.id)), "read", "and is not handed out again");
  assert.equal((await loadRun(s.db, s.run.id))!.end?.end, "outcome");
  await s.t.close();
});

test("a lease lost while its job is parked puts the call back in the queue and wakes the job, and the call is not failed for want of a caller", async () => {
  const s = await setup(true);
  const first = firstRun(s).then(() => null, (e: unknown) => e);
  let [call] = await s.calls();
  while (!call) { await sleep(5); [call] = await s.calls(); }
  await s.lease();
  const thrown = await first;
  assert.ok(thrown instanceof ParkedError);
  assert.equal(await parkJob(s.db, s.jobId, thrown.req), "waiting");
  // The Task Runner goes quiet: the next expiry finds the lease lost.
  await s.db.run(s.db.k.updateTable("remote_calls").set({ heartbeat_at: 0, leased_at: 0 }).where("id", "=", call.id));
  const now = Date.now();
  const out = await expireLeases(s.db, { now });
  assert.deepEqual(out.requeued, [call.id]);
  assert.equal((await s.job()).state, "queued", "the loss woke the job");
  // While the woken job waits for a start, later expiries leave the queued call alone.
  const later = await expireLeases(s.db, { now: now + CALLER_GONE_MS });
  assert.deepEqual([...later.failed, ...later.withdrawn], []);
  const [again] = await s.calls();
  assert.equal(again!.state, "queued");

  // A Task Runner takes it again and answers; the resumed run reads that reply.
  const lease = await s.lease();
  assert.equal(lease.id, call.id);
  assert.deepEqual(await submitCall(s.db, lease.secret, { ok: true, text: JSON.stringify(REPORT), model: "claude-opus-4-5", usage: { inputTokens: 10, outputTokens: 2 } }), { accepted: true });
  const asked: TurnRequest[] = [];
  await resumedRun(s, asked);
  assert.deepEqual(asked.map((o) => o.adopt), [String(call.id)]);
  assert.equal((await loadRun(s.db, s.run.id))!.end?.end, "outcome");
  await s.t.close();
});

test("a call of a parked job that is requeued keeps a fresh caller stamp; one that fails wakes the job once, and after its read the job parks again", async () => {
  const s = await setup(true);
  const first = firstRun(s).then(() => null, (e: unknown) => e);
  let [call] = await s.calls();
  while (!call) { await sleep(5); [call] = await s.calls(); }
  await s.lease();
  const thrown = await first;
  assert.ok(thrown instanceof ParkedError);
  assert.equal(await parkJob(s.db, s.jobId, thrown.req), "waiting");
  const parkedSeen = Number((await s.calls())[0]!.seen_at);

  // A lost lease puts the call back with a stamp no older than the requeue, so it does not look abandoned.
  await s.db.run(s.db.k.updateTable("remote_calls").set({ heartbeat_at: 0, leased_at: 0 }).where("id", "=", call.id));
  const now = Math.max(Date.now(), parkedSeen) + 10 * 60_000;
  assert.deepEqual((await expireLeases(s.db, { now })).requeued, [call.id]);
  assert.ok(Number((await s.calls())[0]!.seen_at) >= now, "the requeued call's caller stamp moved forward");
  assert.equal((await s.job()).state, "queued");

  // Its attempts used up, the next lost lease fails the call and the job is woken for it.
  await s.lease();
  await s.db.run(s.db.k.updateTable("remote_calls").set({ heartbeat_at: 0, leased_at: 0, attempt: 99 }).where("id", "=", call.id));
  await s.db.run(s.db.k.updateTable("jobs").set({ state: "running", wake_key: null, wake_at: null }).where("id", "=", s.jobId));
  const failedAt = Date.now() + 20 * 60_000;
  assert.deepEqual((await expireLeases(s.db, { now: failedAt })).failed, [call.id]);
  const { peekCall } = await import("../src/remote/calls.ts");
  // Unread, the failure keeps a park from sleeping; once the job reads it, the park holds.
  assert.equal(await parkJob(s.db, s.jobId, { on: [], until: failedAt + 60_000, since: failedAt - 1 }), "queued");
  await s.db.run(s.db.k.updateTable("jobs").set({ state: "running", wake_key: null, wake_at: null }).where("id", "=", s.jobId));
  assert.equal((await peekCall(s.db, call.id, failedAt)).state, "failed");
  assert.equal(await parkJob(s.db, s.jobId, { on: [], until: failedAt + 60_000, since: failedAt - 1 }), "waiting");
  await s.t.close();
});

test("with the tool host `job`, leasing the call of a parked job wakes it to serve the workspace tools", async () => {
  const s = await setup(true);
  const first = firstRun(s).then(() => null, (e: unknown) => e);
  let [call] = await s.calls();
  while (!call) { await sleep(5); [call] = await s.calls(); }
  const thrown = await first;
  assert.ok(thrown instanceof ParkedError);
  assert.equal(await parkJob(s.db, s.jobId, thrown.req), "waiting");
  // Back to the default host, which is stored as no row.
  await saveSettings(s.db, [{ key: "workspace_tool_host", value: null }], "test");
  await s.lease();
  assert.equal((await s.job()).state, "queued", "the lease woke the job");
  await s.t.close();
});

test("parked jobs count against no job ceiling: a queued job starts beside them", async () => {
  const s = await setup(true);
  await s.db.run(s.db.k.updateTable("jobs").set({ state: "waiting", pid: null, wake_key: "|call:999|", wake_at: new Date(Date.now() + 3_600_000).toISOString() }).where("id", "=", s.jobId));
  const now = new Date().toISOString();
  const other = Number((await s.db.get(s.db.k.insertInto("jobs").values({ step: "read", params: "{}", requested_by: "boss", requested_at: now, state: "queued" }).returning("id")))!.id);
  const runner = new Runner({ db: s.db, dbTarget: s.t.target, logs: join(dir, "logs"), killAfterMs: 5000, maxJobs: 1, log: () => {}, detect: async () => ({ proposals: [], logs: [] }) });
  mkdirSync(join(dir, "logs"), { recursive: true });
  try {
    const end = Date.now() + 30_000;
    while ((await s.db.get(s.db.k.selectFrom("jobs").select("state").where("id", "=", other)))!.state === "queued") {
      assert.ok(Date.now() < end, "the queued job did not start");
      await runner.tick();
      await sleep(50);
    }
    assert.equal((await s.job()).state, "waiting");
  } finally {
    await runner.stop();
    await s.t.close();
  }
});

test("a run waiting for a queued gate build task parks its job at once; the task's end wakes it, and the resumed run reads that task though the default branch moved", async () => {
  const s = await setup(true);
  const lint = (main: string) => ({
    jobId: s.jobId, step: LINT_STEP, repo: item.repo, number: item.number, headSha: HEAD, baseSha: main, requires: { os: "linux" as const, toolchains: ["rust-stable"] },
    plan: [{ name: "clippy", cmd: ["true"], network: "none" as const, timeoutSec: 60 }], patch: "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n",
  });
  // The gate's wait, as one execution of the job makes it: ask for the task (a resumed run gets the one it waited for), wait, read it.
  const gateWait = (main: string, waits: number) => new JobScope(s.jobId, () => {}).run(() => withParking({ db: s.db, jobId: s.jobId, waits }, async () => {
    const id = await gateTaskOnce(s.db, lint(main), async () => false);
    await awaitBuildTask(s.db, id);
    return (await loadTasks(s.db, [id])).get(id)!;
  }));
  const thrown = await gateWait("b".repeat(40), 0).then(() => null, (e: unknown) => e);
  assert.ok(thrown instanceof ParkedError, "a queued build task parks the run without waiting in the process first");
  assert.equal(await parkJob(s.db, s.jobId, thrown.req), "waiting");
  const parked = await s.job();
  assert.equal(parked.pid, null, "the parked job holds no process");
  const [task] = await s.db.all(s.db.k.selectFrom("build_tasks").select("id"));
  assert.ok(parked.wake_key?.includes(`|build:${task!.id}|`));

  // The task ends (here: no environment can run it); its end wakes the job.
  await failQueuedTasks(s.db, [{ id: task!.id, summary: "no environment runs it" }], new Date().toISOString());
  assert.equal((await s.job()).state, "queued", "the build task's end woke the job");

  await s.db.run(s.db.k.updateTable("jobs").set({ state: "running", started_at: new Date().toISOString() }).where("id", "=", s.jobId));
  const read = await gateWait("c".repeat(40), 1);
  assert.equal(read.id, task!.id, "the resumed run reads the task it waited for, not a new one");
  assert.equal(read.state, "failed");
  assert.equal((await s.db.all(s.db.k.selectFrom("build_tasks").select("id"))).length, 1, "nothing was queued again");
  await s.t.close();
});

test("a run parked at its gate's build tasks goes on from its gate stage when woken: the session is not asked again and no build task is queued twice", async () => {
  const s = await setup(true);
  const fix: KindModule = { ...review, kind: "fix", prompt: () => "fix", scopeSentence: () => "Fixes it." };
  const pushing = await insertTask(s.db, { item, kind: "fix", scope: null, pushes: true, instruction: null, trigger: { parts: [1] }, requestedBy: null, headAtStart: HEAD }, CLAIMED);
  assert.ok(await moveTask(s.db, pushing.id, ["queued"], { state: "running", at: CLAIMED }));
  const run = await insertRun(s.db, { taskId: pushing.id, try: 1, runner: { login: "bob", helper: null }, callId: null, workspaceId: null, claimedAt: CLAIMED });
  const prompts: string[] = [];
  const build = (name: string) => ({
    jobId: s.jobId, step: LINT_STEP, repo: item.repo, number: item.number, headSha: HEAD, baseSha: "b".repeat(40), requires: { os: "linux" as const, toolchains: ["rust-stable"] },
    plan: [{ name, cmd: ["true"], network: "none" as const, timeoutSec: 60 }],
  });
  // The gate's two build tasks one after the other, as the lint of a failing change and then of its base waits for them.
  const gate = async (): Promise<GateResult> => {
    for (const name of ["changed", "base"]) await awaitBuildTask(s.db, await gateTaskOnce(s.db, build(name), async () => false));
    return { pass: true, head: "3".repeat(40), steps: [] };
  };
  const deps: SessionDeps = {
    async turn(o) {
      prompts.push(o.prompt);
      await o.queued?.("41");
      return { callId: "41", report: { outcome: "pushed", summary: "Fix it" }, cost: 0 };
    },
    earlierCall: async () => "read",
    workspace: { ...workspace, async readChange() { return { commit: "2".repeat(40), diff: [{ path: "src/lib.rs", status: "modified", patch: "diff --git a/src/lib.rs b/src/lib.rs\n" }] }; } },
    inputs, gate, recordGate: async () => {}, taskState: async () => "running",
  };
  // One execution of the job: a fresh scope, as a woken or restarted job's process has.
  const execute = (waits: number) => new JobScope(s.jobId, () => {}).run(() => withParking({ db: s.db, jobId: s.jobId, waits }, async () =>
    await runTask(s.db, (await loadTask(s.db, pushing.id))!, (await loadRun(s.db, run.id))!, fix, deps)));
  const parkOn = async (waits: number): Promise<number> => {
    const e = await execute(waits).then(() => null, (x: unknown) => x);
    assert.ok(e instanceof ParkedError, "the queued build task parks the run");
    assert.equal(await parkJob(s.db, s.jobId, e.req), "waiting");
    const ids = (await s.db.all(s.db.k.selectFrom("build_tasks").select("id").where("state", "=", "queued"))).map((r) => r.id);
    assert.equal(ids.length, 1);
    await failQueuedTasks(s.db, [{ id: ids[0]!, summary: "no environment runs it" }], new Date().toISOString());
    assert.equal((await s.job()).state, "queued", "the build task's end woke the job");
    await s.db.run(s.db.k.updateTable("jobs").set({ state: "running", started_at: new Date().toISOString() }).where("id", "=", s.jobId));
    return ids[0]!;
  };
  const changed = await parkOn(0);
  await parkOn(1);
  // Woken after the second task ended, in yet another execution: the stage reads both tasks it waited for and pushes.
  const end = await execute(2);
  assert.equal(end.end === "outcome" && end.outcome, "pushed");
  assert.deepEqual(prompts, ["fix"], "the session gave its report once and was never asked for it again");
  assert.equal((await s.db.all(s.db.k.selectFrom("build_tasks").select("id"))).length, 2, "each build task was queued once");
  // The stage read the tasks: outside it, the same input gets a new task, also in a later execution.
  const again = await new JobScope(s.jobId, () => {}).run(() => gateTaskOnce(s.db, build("changed"), async () => false));
  assert.notEqual(again, changed);
  await s.t.close();
});

test("a gate stage whose commit this pod's clone lacks makes it again from the workspace, or asks the session when the tree changed", async () => {
  const s = await setup(true);
  const fix: KindModule = { ...review, kind: "fix", prompt: () => "fix", scopeSentence: () => "Fixes it." };
  const pushing = await insertTask(s.db, { item, kind: "fix", scope: null, pushes: true, instruction: null, trigger: { parts: [1] }, requestedBy: null, headAtStart: HEAD }, CLAIMED);
  assert.ok(await moveTask(s.db, pushing.id, ["queued"], { state: "running", at: CLAIMED }));
  const run = await insertRun(s.db, { taskId: pushing.id, try: 1, runner: { login: "bob", helper: null }, callId: null, workspaceId: null, claimedAt: CLAIMED });
  const diff = (patch: string) => [{ path: "src/lib.rs", status: "modified" as const, patch }];
  let tree = diff("diff --git a/src/lib.rs b/src/lib.rs\n"), commits = 0;
  const prompts: string[] = [], gated: string[] = [];
  let stop = true;
  const deps: SessionDeps = {
    async turn(o) {
      prompts.push(o.prompt);
      await o.queued?.("41");
      return { callId: "41", report: { outcome: "pushed", summary: "Fix it" }, cost: 0 };
    },
    earlierCall: async () => "read",
    workspace: { ...workspace, hasChange: async () => false, async readChange() { return { commit: String(++commits).repeat(40), diff: tree }; } },
    inputs, recordGate: async () => {}, taskState: async () => "running",
    // The first gate is cut off (as by a restart in another pod); the later ones pass.
    gate: async (_d, input) => {
      gated.push(input.commit);
      if (stop) throw new ParkedError({ on: [`task:${pushing.id}`], until: Date.now() + 60_000 });
      return { pass: true, head: input.commit, steps: [] };
    },
  };
  const execute = () => new JobScope(s.jobId, () => {}).run(() => withParking({ db: s.db, jobId: s.jobId, waits: 0 }, async () =>
    await runTask(s.db, (await loadTask(s.db, pushing.id))!, (await loadRun(s.db, run.id))!, fix, deps)));
  assert.ok(await execute().then(() => false, (e: unknown) => e instanceof ParkedError));
  stop = false;
  const end = await execute();
  assert.equal(end.end === "outcome" && end.outcome, "pushed");
  assert.deepEqual(gated, ["1".repeat(40), "2".repeat(40)], "the gate checks the change made again from the same tree");
  assert.deepEqual(prompts, ["fix"]);

  // The tree no longer gives the recorded diff: the session is asked for its report, and its change is read again.
  await s.db.run(s.db.k.updateTable("task_run_stages").set({ result: null, ended_at: null }));
  tree = diff("diff --git a/src/lib.rs b/src/lib.rs\n+other\n");
  await execute();
  assert.equal(prompts[1], LOST_REPLY_MESSAGE);
  await s.t.close();
});

test("a call of the job that ends while the park waits for its row lock is not lost: the park sends the job back to the queue", { skip: needsPg }, async () => {
  const s = await setup(true);
  const now = Date.now();
  const call = Number((await s.db.get(s.db.k.insertInto("remote_calls").values({
    job_id: s.jobId, step: "task", stage: 7, prompt_id: "task.review", prompt_version: "v", tier: "top", effort: "medium", asked_model: "opus",
    bundle: JSON.stringify({ promptId: "task.review", stdin: "review", system: null, mcpServers: [], hints: {}, maxTurns: null }), state: "queued",
    items: "[]", repo: item.repo, since: now, seen_at: now, queued_since: now, max_attempts: 2, timeout_ms: 1_200_000,
  }).returning("id")))!.id);
  // Another connection ends the call and holds its row until the park waits for it.
  const other = await s.t.open({ app: true });
  let release!: () => void, holding!: () => void;
  const held = new Promise<void>((r) => { release = r; }), locked = new Promise<void>((r) => { holding = r; });
  const ending = other.write(async () => {
    await other.run(other.k.updateTable("remote_calls").set({ state: "done", ended_at: Date.now(), reply: "{}" }).where("id", "=", call));
    holding();
    await held;
  }, { rows: true });
  await locked;
  const parking = parkJob(s.db, s.jobId, { on: [`task:${s.task.id}`], until: Date.now() + 60_000, since: now - 1000 });
  await sleep(300);
  release();
  await ending;
  assert.equal(await parking, "queued", "the call's end, unread, sends the job back at once");
  await s.t.close();
});

test("a build task that ends while a park holds its row wakes the job the park left waiting on it", { skip: needsPg }, async () => {
  const s = await setup(true);
  const { createEnv, hello } = await import("../src/build/envs.ts");
  const { claim, createTaskSet, finishTask, startTask } = await import("../src/build/tasks.ts");
  const { putRepos } = await import("./helpers/repos.ts");
  const caps = { os: "linux", arch: "x86_64", cpus: 8, memGb: 32, diskGb: 200, display: false, gpu: false, toolchains: ["node-24"] };
  await s.db.run(s.db.k.insertInto("tracked_repos").values({ name: item.repo, pipeline: 1 }).onConflict((oc) => oc.column("name").doNothing()));
  await putRepos(s.db, { name: item.repo, visibility: "public" });
  await createEnv(s.db, { id: "env", label: "env", kind: "local-sandbox", slots: 1 }, "op");
  await hello(s.db, "env", { version: "1.0", capabilities: caps, slots: 1 });
  const [id] = await createTaskSet(s.db, [{ step: "verify", repo: item.repo, headSha: HEAD, plan: [{ name: "t", cmd: ["true"], network: "none" as const, timeoutSec: 10 }] }]);
  assert.equal((await claim(s.db, "env", 1)).tasks.length, 1);
  await startTask(s.db, "env", id!);
  // Another connection parks the job: it reads the task's row for share, as a park does, and leaves the job waiting on it.
  const other = await s.t.open({ app: true });
  let release!: () => void, holding!: () => void;
  const held = new Promise<void>((r) => { release = r; }), locked = new Promise<void>((r) => { holding = r; });
  const parking = other.write(async () => {
    await other.all(other.k.selectFrom("build_tasks").select("id").where("id", "=", id!).forShare());
    await other.run(other.k.updateTable("jobs").set({ state: "waiting", wake_key: `|build:${id}|`, wake_at: new Date(Date.now() + 3600_000).toISOString(), pid: null }).where("id", "=", s.jobId));
    holding();
    await held;
  });
  await locked;
  const finishing = finishTask(s.db, "env", id!, { results: [{ step: "t", exitCode: 0, durationMs: 1, timedOut: false }], summary: "ok" });
  await sleep(300);
  release();
  await parking;
  assert.equal((await finishing).state, "done");
  assert.equal((await s.job()).state, "queued", "the end woke the job the park left waiting");
  await other.close();
  await s.t.close();
});

test("the runner tick wakes a parked job whose time came, and only that one", async () => {
  const s = await setup(true);
  const now = new Date().toISOString();
  const other = Number((await s.db.get(s.db.k.insertInto("jobs").values({ step: "task", params: "{}", requested_by: "core", requested_at: now, state: "waiting", wake_key: "|call:999|", wake_at: new Date(Date.now() + 3_600_000).toISOString() }).returning("id")))!.id);
  await s.db.run(s.db.k.updateTable("jobs").set({ state: "waiting", wake_key: "|call:998|", wake_at: new Date(Date.now() - 1000).toISOString() }).where("id", "=", s.jobId));
  // A call of the job a Task Runner runs keeps its stamp: the wake moves only queued calls'.
  await s.db.run(s.db.k.insertInto("remote_calls").values({ job_id: s.jobId, step: "task", stage: 7, prompt_id: "x", prompt_version: "v", tier: "top", effort: "high", asked_model: "opus", bundle: "{}", state: "leased", items: "[]", repo: "app", since: 1, seen_at: 1, max_attempts: 2, timeout_ms: 60_000 }));
  assert.deepEqual(await wakeDueJobs(s.db), [s.jobId]);
  assert.equal((await s.job()).state, "queued");
  assert.equal((await s.db.get(s.db.k.selectFrom("jobs").select("state").where("id", "=", other)))!.state, "waiting");
  assert.equal(Number((await s.calls())[0]!.seen_at), 1, "the leased call's stamp is left alone");
  await s.t.close();
});

for (const take of ["claim", "adoption"] as const) {
  test(`a job woken at its time and held back from starting keeps its queued call offered past the caller-stale window (${take})`, async () => {
    const s = await setup(true);
    const thrown = await firstRun(s).then(() => null, (e: unknown) => e);
    assert.ok(thrown instanceof ParkedError, `the run parked: ${String(thrown)}`);
    assert.equal(await parkJob(s.db, s.jobId, thrown.req), "waiting");
    const [call] = await s.calls();
    // The park's time came long ago: its stamp has gone stale.
    const old = Date.now() - 10 * CALLER_STALE_MS;
    await s.db.run(s.db.k.updateTable("jobs").set({ wake_at: new Date(old).toISOString() }).where("id", "=", s.jobId));
    await s.db.run(s.db.k.updateTable("remote_calls").set({ seen_at: old, queued_since: old, queued_ms: 0 }).where("id", "=", call!.id));
    const wokeAt = Date.now();
    assert.deepEqual(await wakeDueJobs(s.db, wokeAt), [s.jobId]);
    assert.equal((await s.job()).state, "queued");
    // The job waits for a job process (the process cap) past the caller-stale window, and nothing polls its call meanwhile.
    const at = wokeAt + 2 * CALLER_STALE_MS;
    assert.ok(Number((await s.calls())[0]!.seen_at) >= at - CALLER_STALE_MS, "the wake stamped the queued call ahead");
    if (take === "claim") {
      const claim = await claimCall(s.db, s.bob, { requestId: "c-woken", protocol: PROTOCOL_VERSION, helperVersion: "1.2.0", harness: "claude", harnessVersion: "2.1", tiers: { top: "opus" } }, async () => true, at);
      assert.equal(claim.lease?.id, call!.id, "a Task Runner takes the woken job's call before the job starts");
    } else {
      assert.ok(await adoptCall(s.db, call!.id, at));
      const row = (await s.db.get(s.db.k.selectFrom("remote_calls").select(["queued_ms", "queued_since"]).where("id", "=", call!.id)))!;
      assert.ok(Number(row.queued_ms) >= at - old, "the wait to start counts toward the call's wait");
    }
    await s.t.close();
  });
}

test("every wake goes out on the wake channel for the waits of running jobs, also when no job is parked on it, at its write's commit", async () => {
  const t = await testDatabase();
  // SQLite has no NOTIFY: an in-process bus carries the handle's notifications as Postgres would.
  const db = withLocalNotify(await t.open({ app: true }));
  const heard: string[] = [];
  const sub = db.listen(WAKE_CHANNEL, (p) => { if (p !== null) heard.push(...wakeKeysOf(p)); })!;
  for (let end = Date.now() + 10_000; !sub.listening() && Date.now() < end;) await sleep(20);
  assert.equal(await wakeJobs(db, ["call:5", "task:9", "not a key"]), 0, "no job is parked");
  for (let end = Date.now() + 10_000; heard.length < 2 && Date.now() < end;) await sleep(20);
  assert.deepEqual(heard.sort(), ["call:5", "task:9"], "the keys go out, a malformed one not");
  // Inside a write that rolls back nothing goes out.
  await assert.rejects(db.write(async () => { await wakeJobs(db, ["call:6"]); throw new Error("rolled back"); }), /rolled back/);
  await sleep(100);
  assert.ok(!heard.includes("call:6"), "a rolled-back wake sends nothing");
  sub.off();
  await t.close();
  // A wake of many keys is split into payloads Postgres takes, every key in one of them.
  const many = Array.from({ length: 2000 }, (_, i) => `call:${i}`);
  const parts = wakePayloads(many);
  assert.ok(parts.length > 1 && parts.every((p) => p.length < 8000));
  assert.deepEqual(parts.flatMap(wakeKeysOf), many);
});

test("a wake of a dispatched parked job, by its key or at its time, keeps it dispatched at its rank and tells the job workers", async () => {
  const s = await setup(true);
  // On Postgres a job worker's subscription hears the wakes (SQLite has none: its workers poll).
  let heard = 0;
  const sub = s.db.listen(JOBS_READY_CHANNEL, () => { heard++; });
  for (let end = Date.now() + 10_000; sub && !sub.listening() && Date.now() < end;) await sleep(20);
  const before = "2026-01-01T00:00:00.000Z";
  const row = async () => (await s.db.get(s.db.k.selectFrom("jobs").select(["state", "dispatched_at", "dispatch_rank"]).where("id", "=", s.jobId)))!;
  const park = async (wakeAt: number) => await s.db.run(s.db.k.updateTable("jobs").set({ state: "waiting", wake_key: "|call:998|", wake_at: new Date(wakeAt).toISOString(), dispatched_at: before, dispatch_rank: 7 }).where("id", "=", s.jobId));
  for (const wake of ["key", "time"] as const) {
    const was = heard;
    await park(wake === "key" ? Date.now() + 3_600_000 : Date.now() - 1000);
    if (wake === "key") assert.equal(await wakeJobs(s.db, ["call:998"]), 1);
    else assert.deepEqual(await wakeDueJobs(s.db), [s.jobId]);
    const r = await row();
    assert.equal(r.state, "queued");
    assert.ok(r.dispatched_at !== null && r.dispatched_at > before, `woken by its ${wake}, it stays dispatched, claimable from its wake`);
    assert.equal(Number(r.dispatch_rank), 7, "at its rank");
    for (let end = Date.now() + 10_000; sub && heard === was && Date.now() < end;) await sleep(20);
    if (sub) assert.ok(heard > was, `the wake by its ${wake} sent jobs_ready`);
  }
  // A job the runner never dispatched stays undispatched when woken.
  await s.db.run(s.db.k.updateTable("jobs").set({ state: "waiting", wake_key: "|call:998|", dispatched_at: null, dispatch_rank: null }).where("id", "=", s.jobId));
  assert.equal(await wakeJobs(s.db, ["call:998"]), 1);
  assert.equal((await row()).dispatched_at, null);
  sub?.off();
  await s.t.close();
});

test("a task's stop wakes its parked job, which loses the run; a cancel ends a parked job at once", async () => {
  const s = await setup(true);
  const thrown = await firstRun(s).then(() => null, (e: unknown) => e);
  assert.ok(thrown instanceof ParkedError);
  assert.equal(await parkJob(s.db, s.jobId, thrown.req), "waiting");
  assert.ok(await moveTask(s.db, s.task.id, ["running"], { state: "cancelled", at: new Date().toISOString() }));
  assert.equal((await s.job()).state, "queued", "the task's stop woke the job");
  const asked: TurnRequest[] = [];
  await resumedRun(s, asked);
  assert.deepEqual(asked, [], "nothing goes on from a stopped task's run");
  assert.equal((await loadRun(s.db, s.run.id))!.end?.end, "cancelled", "the cancelled task's run is no infra failure");
  assert.equal((await s.calls())[0]!.state, "failed", "the run's call is withdrawn");

  // A parked job is cancelled like a queued one: no process to stop, its calls withdrawn.
  await s.db.run(s.db.k.updateTable("jobs").set({ state: "waiting", wake_key: "|call:997|", wake_at: new Date(Date.now() + 60_000).toISOString() }).where("id", "=", s.jobId));
  await cancelJob(s.db, s.jobId, "mira");
  assert.equal((await s.job()).state, "cancelled");
  await s.t.close();
});

test("a park stamps the job's saved-state version and gives up its lease, whether it waits or its wait already ended", async () => {
  for (const ended of [false, true]) {
    const s = await setup(true);
    await s.db.run(s.db.k.updateTable("jobs").set({ held_by: "w:1", held_until: new Date(Date.now() + 30_000).toISOString() }).where("id", "=", s.jobId));
    if (ended) assert.ok(await moveTask(s.db, s.task.id, ["running"], { state: "cancelled", at: new Date().toISOString() }));
    assert.equal(await parkJob(s.db, s.jobId, { on: [`task:${s.task.id}`], until: Date.now() + 60_000 }), ended ? "queued" : "waiting");
    const job = (await s.db.get(s.db.k.selectFrom("jobs").select(["saved_version", "held_by", "held_until"]).where("id", "=", s.jobId)))!;
    assert.equal(Number(job.saved_version), SAVED_STATE_VERSION);
    assert.equal(job.held_by, null);
    assert.equal(job.held_until, null);
    await s.t.close();
  }
});

test("with runner_park off the wait stays in the job's process", async () => {
  const s = await setup(false);
  const first = firstRun(s);
  // Past the park's wait in memory, the call is still queued and the job still runs.
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal((await s.job()).state, "running");
  const lease = await s.lease();
  assert.deepEqual(await submitCall(s.db, lease.secret, { ok: true, text: JSON.stringify(REPORT), model: "claude-opus-4-5", usage: { inputTokens: 10, outputTokens: 2 } }), { accepted: true });
  assert.equal(((await first) as { end: string }).end, "outcome");
  const job = await s.job();
  assert.equal(job.state, "running");
  assert.equal(Number(job.waits), 0);
  await s.t.close();
});

/**
 * The task's workspace as the real ready wait sees it (src/task/workspace.ts workspaceFor, a pod still starting): an enabled
 * cluster environment and no cluster calls, since the wait only reads the workspace row. `made` collects the requests' log lines.
 */
async function startingWorkspace(db: Db, made: string[]): Promise<WorkspaceDeps> {
  const { workspaceFor, workspaceAsIs } = await import("../src/task/workspace.ts");
  const { loadOwners } = await import("../src/owners.ts");
  loadOwners(() => ({ rows: [{ name: item.repo, owner: "acme" }], home: "acme" }));
  await db.run(db.k.insertInto("build_envs").values({ id: "k8s", label: "cluster", kind: "kubernetes", enabled: 1, slots: 4, key_hash: "none", created_at: new Date().toISOString(),
    settings: JSON.stringify({ image: "x", toolchainImages: { "rust-stable": "y" }, workspaceSlots: 4 }) }));
  // A small source: the size check before a workspace is made reads no clone.
  const env = (d: import("../src/db/index.ts").Db, stop?: () => Promise<void>) => ({ db: d, api: {} as never, log: (l: string) => void made.push(l), pollMs: 10, sourceBytes: async () => 1024, ...(stop && { stop }) });
  return { ...workspace, workspaceFor: (d, s, seed, stop, run) => workspaceFor(d, s, seed, env(d, stop), run), workspaceAsIs: (d, s, id) => workspaceAsIs(d, s, id, env(d)) };
}

/** Runs `go` as a parking job's run and returns what it parked on. */
async function parksOn(s: Awaited<ReturnType<typeof setup>>, go: () => Promise<unknown>): Promise<string[]> {
  const { waits } = await s.job();
  const thrown = await withParking({ db: s.db, jobId: s.jobId, waits: Number(waits) }, go).then(() => null, (e: unknown) => e);
  assert.ok(thrown instanceof ParkedError, `the run parked: ${String(thrown)}`);
  return thrown.req.on;
}

for (const how of ["park", "restart"] as const) {
  test(`a run resumed after a ${how} while its workspace pod starts waits for that workspace in its session, and requests no second one`, async () => {
    const s = await setup(true);
    const made: string[] = [];
    const ws = await startingWorkspace(s.db, made);
    const task = (await loadTask(s.db, s.task.id))!;
    const first = await parksOn(s, () => runTask(s.db, task, s.run, review, { turn: firstTurn(s.db, s.jobId), workspace: ws, inputs, taskState: async () => "running" }));
    const wsKey = first.find((k) => k.startsWith("workspace:"))!;
    assert.ok(wsKey, first.join(", "));
    assert.equal(`workspace:${(await loadRun(s.db, s.run.id))!.requestedWorkspaceId}`, wsKey, "the run noted its workspace when it was requested");
    assert.equal((await loadRun(s.db, s.run.id))!.workspaceId, null, "it works in no workspace until one is ready");
    // Claimed long before FIRST_CALL_WAIT_MS, with its pod still starting: it holds none of its runner's call slots.
    const { liveRunLanes } = await import("../src/data/task/index.ts");
    assert.deepEqual((await liveRunLanes(s.db, Date.now())).map((l) => l.calling), [false]);
    if (how === "park") {
      assert.equal(await parkJob(s.db, s.jobId, { on: first, until: Date.now() + 60_000 }), "waiting");
      await s.db.run(s.db.k.updateTable("jobs").set({ state: "queued", wake_key: null, wake_at: null }).where("id", "=", s.jobId));
    } else {
      const { resumeJob } = await import("../src/runner/lifecycle.ts");
      assert.ok(await resumeJob(s.db, s.jobId, "the runner stopped", "graceful"));
    }
    await s.db.run(s.db.k.updateTable("jobs").set({ state: "running", started_at: new Date().toISOString() }).where("id", "=", s.jobId));
    const { resumes } = await s.job();
    const again = await parksOn(s, () => taskStep(s.db, new Date().toISOString(), { kinds: { review }, session: { turn: firstTurn(s.db, s.jobId), workspace: ws, inputs, taskState: async () => "running" } },
      { taskId: s.task.id, job: { id: s.jobId, resumes: Number(resumes) } }));
    assert.ok(again.includes(wsKey), `waits for ${wsKey} again: ${again.join(", ")}; requests: ${made.join(" | ")}`);
    assert.equal((await s.db.all(s.db.k.selectFrom("workspaces").select("id"))).length, 1, made.join(" | "));
    assert.ok(made.some((l) => l.includes("goes on for the run that requested it")), made.join(" | "));
    assert.equal((await s.db.all(s.db.k.selectFrom("item_sessions").select("id"))).length, 1, "one session");
    assert.equal((await loadRun(s.db, s.run.id))!.endedAt, null, "the same run goes on");
    await s.t.close();
  });
}

test("a run woken from a park while its pod started keeps the default head its workspace was requested at, so it is not reseeded and no second seed fetch starts", async () => {
  const s = await setup(true);
  const made: string[] = [];
  const ws = await startingWorkspace(s.db, made);
  // An issue's review: seeded at the default branch head, which moves while the pod starts.
  const issueKind: KindModule = { ...review, seed: () => ({ at: "default-head", ref: null }) };
  let moved = false;
  const io: SessionDeps["inputs"] = { ...inputs, defaultHead: async () => (moved ? "2".repeat(40) : HEAD) };
  const task = (await loadTask(s.db, s.task.id))!;
  const first = await parksOn(s, () => runTask(s.db, task, s.run, issueKind, { turn: firstTurn(s.db, s.jobId), workspace: ws, inputs: io, taskState: async () => "running" }));
  const wsId = (await loadRun(s.db, s.run.id))!.requestedWorkspaceId!;
  assert.ok(first.includes(`workspace:${wsId}`), first.join(", "));
  assert.equal(await parkJob(s.db, s.jobId, { on: first, until: Date.now() + 60_000 }), "waiting");
  moved = true;
  // The launcher seeds the pod, runs its seed fetch to its end, and the workspace gets ready.
  const { recordSeedFetch } = await import("../src/build/workspace-fetch.ts");
  const row = await recordSeedFetch(s.db, Number(wsId), "/work/src");
  await s.db.run(s.db.k.updateTable("workspace_calls").set({ state: "done", result: JSON.stringify({ output: "" }), finished_at: new Date().toISOString() }).where("id", "=", row));
  await s.db.run(s.db.k.updateTable("workspaces").set({ state: "ready" }).where("id", "=", Number(wsId)));
  await s.db.run(s.db.k.updateTable("jobs").set({ state: "running", started_at: new Date().toISOString(), wake_key: null, wake_at: null }).where("id", "=", s.jobId));
  const { resumes } = await s.job();
  const again = await parksOn(s, () => taskStep(s.db, new Date().toISOString(), { kinds: { review: issueKind }, session: { turn: firstTurn(s.db, s.jobId), workspace: ws, inputs: io, taskState: async () => "running" } },
    { taskId: s.task.id, job: { id: s.jobId, resumes: Number(resumes) } }));
  assert.ok(again.some((k) => k.startsWith("call:")), `waits for its model call: ${again.join(", ")}; log: ${made.join(" | ")}`);
  const rows = await s.db.all(s.db.k.selectFrom("workspaces").select(["id", "base_sha"]));
  assert.deepEqual(rows.map((r) => String(r.id)), [wsId], made.join(" | "));
  assert.equal(rows[0]!.base_sha, HEAD, "the tree stays at the head it was requested at");
  assert.ok(made.some((l) => l.includes("goes on for the run that requested it")), made.join(" | "));
  assert.ok(!made.some((l) => l.includes("reseeded")), made.join(" | "));
  const seeds = await s.db.all(s.db.k.selectFrom("workspace_calls").select("id").where("workspace_id", "=", Number(wsId)).where("tool", "=", "seed"));
  assert.deepEqual(seeds.map((r) => Number(r.id)), [row], "only the launcher's seed fetch");
  assert.equal((await loadRun(s.db, s.run.id))!.workspaceId, wsId, "the run works in the workspace it requested");
  await s.t.close();
});

test("a run in its passes holds a slot of its runner only while one of its pass calls is queued on that runner, not for its workspace, and one of the login a pass call is queued on", async () => {
  const s = await setup(false);
  const { liveRunLanes } = await import("../src/data/task/index.ts");
  const { noteRun, savePassRecord } = await import("../src/data/task/sessions.ts");
  const { loadPassView, loadRouteView } = await import("../src/runner/core-route.ts");
  const call = async (state: string) => String((await s.db.get(s.db.k.insertInto("remote_calls").values({
    step: "review", stage: 1, prompt_id: "task.review", prompt_version: "1", tier: "top", effort: "medium", asked_model: "opus", bundle: "{}", state,
    since: Date.now() - 1000, seen_at: Date.now(), max_attempts: 1, timeout_ms: 60_000,
  }).returning("id")))!.id);
  const slots = async () => {
    const lanes = await liveRunLanes(s.db, Date.now()), { pending } = await loadRouteView(s.db, Date.now());
    return { calling: lanes.map((l) => l.calling), elsewhere: lanes.map((l) => l.elsewhere), bob: pending.get("bob") ?? 0, eve: pending.get("eve") ?? 0 };
  };
  // The workspace is ready and the run has made no main call: before its passes it is about to call.
  await noteRun(s.db, s.run.id, { workspaceId: "1" });
  assert.deepEqual(await slots(), { calling: [true], elsewhere: [[]], bob: 1, eve: 0 });
  // Its pass calls are leased (counted among the leases) or done: it holds none of bob's free slots.
  const leased = await call("leased"), done = await call("done");
  const calls: Record<string, { call: string; login?: string }> = { a: { call: leased, login: "bob" }, b: { call: done, login: "eve" } };
  await savePassRecord(s.db, s.run.id, { plan: null, calls });
  assert.deepEqual(await slots(), { calling: [false], elsewhere: [[]], bob: 0, eve: 0 });
  // A pass call still queued on bob's runner holds one.
  calls.c = { call: await call("queued") };
  await savePassRecord(s.db, s.run.id, { plan: null, calls });
  assert.deepEqual(await slots(), { calling: [true], elsewhere: [[]], bob: 1, eve: 0 });
  // Queued on another login's runner, it holds one of that login's, not bob's.
  calls.c.login = "Eve";
  await savePassRecord(s.db, s.run.id, { plan: null, calls });
  assert.deepEqual(await slots(), { calling: [false], elsewhere: [["Eve"]], bob: 0, eve: 1 });
  // The pass router counts the review's queued call on eve once: the view already holds it, and the session's placed calls name it again.
  const task = (await loadTask(s.db, s.task.id))!;
  const routed = await loadPassView(s.db, task, new Map([["eve", 1]]));
  assert.deepEqual({ bob: routed.pending.get("bob") ?? 0, eve: routed.pending.get("eve") ?? 0 }, { bob: 0, eve: 1 });
  // A call the session placed that its pass record does not name yet is counted on top.
  assert.equal((await loadPassView(s.db, task, new Map([["eve", 2]]))).pending.get("eve"), 2);
  // Two pass calls its record names queued on bob, of which the session has placed only one (after a restart): both count.
  calls.d = { call: await call("queued") };
  calls.e = { call: await call("queued"), login: "bob" };
  await savePassRecord(s.db, s.run.id, { plan: null, calls });
  // The general view, with no placed calls, counts both on bob as well.
  assert.deepEqual({ ...await slots(), calling: undefined, elsewhere: undefined }, { calling: undefined, elsewhere: undefined, bob: 2, eve: 1 });
  const both = await loadPassView(s.db, task, new Map([["bob", 1], ["eve", 1]]));
  assert.deepEqual({ bob: both.pending.get("bob") ?? 0, eve: both.pending.get("eve") ?? 0 }, { bob: 2, eve: 1 });
  await s.t.close();
});

test("in the worker pool a parked job ends in its worker beside a sibling that runs on; the reply wakes it and its resumed run in a worker takes the call's reply", async () => {
  const s = await setup(true);
  await saveSettings(s.db, [{ key: "runner_pool_steps", value: "task,test-park-sibling" }], "test");
  // The run was claimed before this job (setup): a task job goes on with such a run only as a resumed job.
  await s.db.run(s.db.k.updateTable("jobs").set({ state: "queued", started_at: null, pid: null, resumes: 1 }).where("id", "=", s.jobId));
  const sibling = Number((await s.db.get(s.db.k.insertInto("jobs").values({ step: "test-park-sibling", params: JSON.stringify({ job: s.jobId }), requested_by: "boss", requested_at: new Date().toISOString(), state: "queued" }).returning("id")))!.id);
  const lines: string[] = [];
  const runner = new Runner({ db: s.db, dbTarget: s.t.target, logs: join(dir, "logs"), killAfterMs: 5000, workers: 1, log: (l) => lines.push(l), detect: async () => ({ proposals: [], logs: [] }) });
  mkdirSync(join(dir, "logs"), { recursive: true });
  const until = async (what: string, cond: () => Promise<boolean>, ms = 60_000): Promise<void> => {
    const end = Date.now() + ms;
    while (!await cond()) {
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}; runner log:\n${lines.join("\n")}`);
      await runner.tick();
      await sleep(50);
    }
  };
  const stateOf = async (id: number) => (await s.db.get(s.db.k.selectFrom("jobs").select(["state", "error"]).where("id", "=", id)))!;
  const pidOf = (id: number) => runner.running.get(id)?.proc.pid;
  try {
    await until("both jobs running", async () => (await s.job()).state === "running" && (await stateOf(sibling)).state === "running");
    const worker = pidOf(sibling);
    assert.ok(worker !== undefined && pidOf(s.jobId) === worker, "both jobs run in the one worker");

    await until("the park", async () => (await s.job()).state === "waiting");
    await until("the park's end recorded", async () => !runner.running.has(s.jobId));
    assert.ok(lines.includes(`job ${s.jobId}: parked`), lines.join("\n"));
    assert.equal((await stateOf(sibling)).state, "running", "the sibling runs on");
    assert.equal(pidOf(sibling), worker, "in the same worker");

    // A Task Runner takes the call and answers; the reply wakes the job, which resumes in a worker and takes it.
    // The claim may come before the queue shows the parked job's call (a cached snapshot): ask again until it is offered.
    const [call] = await s.calls();
    let lease: Awaited<ReturnType<typeof s.lease>> | undefined;
    await until("a claim of the call", async () => ((lease = await s.lease()) !== undefined));
    assert.equal(lease!.id, call!.id);
    assert.deepEqual(await submitCall(s.db, lease!.secret, { ok: true, text: JSON.stringify(REPORT), model: "claude-opus-4-5", usage: { inputTokens: 10, outputTokens: 2 } }), { accepted: true });
    await until("the resumed job's end", async () => ["done", "failed", "cancelled"].includes((await s.job()).state));
    assert.equal((await stateOf(s.jobId)).state, "done", `${(await stateOf(s.jobId)).error}; runner log:\n${lines.join("\n")}`);
    assert.equal(lines.filter((l) => l.startsWith(`job ${s.jobId}: started (worker pool`)).length, 2, lines.join("\n"));
    const calls = await s.calls();
    assert.equal(calls.length, 1, "no second call");
    assert.notEqual(calls[0]!.consumed_at, null, "the reply was read");
    assert.equal((await loadRun(s.db, s.run.id))!.end?.end, "outcome");
    await until("the sibling's end", async () => (await stateOf(sibling)).state !== "running");
    assert.deepEqual(await stateOf(sibling), { state: "done", error: null }, "no error of the parked job reached the sibling");
    assert.ok(!lines.some((l) => /worker \d+ .*(restarts|takes no new jobs)/.test(l)), lines.join("\n"));
  } finally {
    await runner.stop();
    await s.t.close();
  }
});
