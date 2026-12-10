// The job worker (src/jobworker/main.ts) on the parking tests' task fixtures (test/park-steps.ts), with in-process workers that
// stand for two pods: they claim disjoint jobs, also when their claims run at once; a job whose lease ran out is taken back by
// another worker as a crash resume, but a worker in the runner's process neither takes back nor claims a job the runner runs or has
// not recorded the end of; the old holder's next renewal stops its run without recording an end; a stop parks or
// resumes its jobs and gives their leases up; under job_host `runner` a worker claims nothing, and under `workers` it claims only
// the jobs the runner dispatched.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { SCRATCH } from "./scratch.ts";

process.env.AUTOCRAFT_EXTRA_STEPS = fileURLToPath(new URL("./park-steps.ts", import.meta.url));
const { insertRun, insertTask, loadRun, moveTask } = await import("../src/data/task/index.ts");
const { saveSettings } = await import("../src/data/control/settings.ts");
const { dispatchJobs, loadJobWorkers } = await import("../src/data/jobs/index.ts");
const { allocation } = await import("../src/agents/call.ts");
const { claimCall, submitCall } = await import("../src/remote/calls.ts");
const { PROTOCOL_VERSION } = await import("../src/remote/protocol.ts");
const { createToken } = await import("../src/dash/mcp/tokens.ts");
const { JobWorker } = await import("../src/jobworker/main.ts");
const { currentScope } = await import("../src/runner/job-scope.ts");
const { HEAD, REPORT, item } = await import("./park-steps.ts");
const { testDatabase } = await import("./test-db.ts");

type TestDatabase = Awaited<ReturnType<typeof testDatabase>>;
type Db = Awaited<ReturnType<TestDatabase["open"]>>;
type Worker = InstanceType<typeof JobWorker>;

const CLAIMED = "2026-01-01T00:00:00Z";
const ENDED = ["done", "failed", "cancelled"];

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "job-worker-test-"));
after(() => rmSync(dir, { recursive: true, force: true }));
allocation.pollMs = 10;

/**
 * A database with job_host `workers` (unless `host` says otherwise), and workers. On Postgres each worker has a handle of its own,
 * as each pod has; on SQLite they share one, as the processes of one machine take turns at its writes.
 */
async function world(o: { host?: "runner" | "workers" | null; park?: boolean } = {}) {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  const host = o.host === undefined ? "workers" : o.host;
  await saveSettings(db, [{ key: "core_v2", value: "1" }, ...(host ? [{ key: "job_host", value: host }] : []),
    ...(o.park ? [{ key: "runner_park", value: "1" }, { key: "workspace_tool_host", value: "pool" }] : [])], "test");
  const lines: string[] = [];
  const workers: Worker[] = [];
  const worker = async (holder: string, room = 4, alsoMine?: (id: number) => boolean, times: { killAfterMs?: number; settleMs?: number; pollMs?: number } = {}): Promise<Worker> => {
    const w = new JobWorker({ db: t.dialect === "postgres" ? await t.open({ app: true }) : db, dbTarget: t.target, logs: join(dir, "logs"), holder, room, killAfterMs: 5000, ...times, log: (l) => lines.push(`${holder} ${l}`), ...(alsoMine && { alsoMine }) });
    workers.push(w);
    return w;
  };
  const row = async (id: number) => (await db.get(db.k.selectFrom("jobs").select(["state", "error", "held_by", "hold_epoch", "resumes", "crash_resumes"]).where("id", "=", id)))!;
  /** Passes every worker until `cond` holds. */
  const until = async (what: string, cond: () => Promise<boolean>, ms = 60_000): Promise<void> => {
    const end = Date.now() + ms;
    while (!await cond()) {
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}; workers' log:\n${lines.join("\n")}`);
      for (const w of workers) if (!w.draining) await w.pass();
      await sleep(20);
    }
  };
  const close = async (): Promise<void> => {
    for (const w of workers) await w.stop();
    await t.close();
  };
  return { t, db, lines, worker, row, until, close };
}

/** Dispatches job `id` to the job workers, as the runner's start pass under job_host `workers` does. */
async function dispatch(db: Db, id: number): Promise<number> {
  await dispatchJobs(db, [{ id, rank: id }]);
  return id;
}

/** A queued job of a step that returns at once, one per repo so their claims do not block each other; dispatched unless `dispatched` is false. */
async function queueIdle(db: Db, repo: string, dispatched = true): Promise<number> {
  const id = Number((await db.get(db.k.insertInto("jobs").values({ step: "read", params: "{}", repo, requested_by: "boss", requested_at: new Date().toISOString(), state: "queued" }).returning("id")))!.id);
  return dispatched ? await dispatch(db, id) : id;
}

/** A running review task whose run a Task Runner of bob's claimed, and its queued task job (resumed: the run was claimed before it). */
async function taskJob(db: Db) {
  await db.run(db.k.insertInto("access").values({ login: "bob", role: "maintainer" }));
  const bob = { tokenId: (await createToken(db, "bob", "helper", { kind: "runner" })).row.id, login: "bob", role: "maintainer" as const };
  const task = await insertTask(db, { item, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD }, CLAIMED);
  assert.ok(await moveTask(db, task.id, ["queued"], { state: "running", at: CLAIMED }));
  const run = await insertRun(db, { taskId: task.id, try: 1, runner: { login: "bob", helper: null }, callId: null, workspaceId: null, claimedAt: CLAIMED });
  const jobId = await dispatch(db, Number((await db.get(db.k.insertInto("jobs").values({ step: "task", params: JSON.stringify({ task: task.id }), requested_by: "core", requested_at: new Date().toISOString(), state: "queued", resumes: 1 }).returning("id")))!.id));
  const calls = async () => await db.all(db.k.selectFrom("remote_calls").select(["id", "state", "consumed_at"]).where("job_id", "=", jobId).orderBy("id"));
  const lease = async () => (await claimCall(db, bob, { requestId: `c-${Math.random()}`, protocol: PROTOCOL_VERSION, helperVersion: "1.2.0", harness: "claude", harnessVersion: "2.1", tiers: { top: "opus" } }, async () => true)).lease;
  const jobEnds = async () => Number((await db.get(db.k.selectFrom("task_runs").select("job_ends").where("id", "=", run.id)))!.job_ends);
  return { task, run, jobId, calls, lease, jobEnds };
}

test("two workers claim disjoint jobs, also when their claims run at once; each job is claimed once, and each worker beats into its row", async () => {
  const w = await world();
  try {
    const ids: number[] = [];
    for (let i = 0; i < 6; i++) ids.push(await queueIdle(w.db, `r${i}`));
    const a = await w.worker("pod-a:1", 3), b = await w.worker("pod-b:1", 3);
    const [byA, byB] = await Promise.all([a.pass(), b.pass()]);
    assert.ok(byA.length > 0 || byB.length > 0, "the workers claimed");
    assert.deepEqual(byA.filter((id) => byB.includes(id)), [], "no job claimed by both");
    assert.ok(byA.length <= 3 && byB.length <= 3, "within each worker's room");
    await w.until("every job's end", async () => (await Promise.all(ids.map(w.row))).every((r) => ENDED.includes(r.state)));
    for (const id of ids) {
      const r = await w.row(id);
      assert.equal(r.state, "done", `job ${id}: ${r.error}`);
      assert.equal(Number(r.hold_epoch), 1, `job ${id} was claimed once`);
      assert.equal(r.held_by, null, "its lease was given up at its end");
    }
    await a.beat();
    await b.beat();
    const rows = await loadJobWorkers(w.db);
    assert.deepEqual(rows.map((r) => [r.id, r.room, r.draining]), [["pod-a:1", 3, false], ["pod-b:1", 3, false]]);
    await a.stop();
    assert.deepEqual((await loadJobWorkers(w.db)).map((r) => r.id), ["pod-b:1"], "a stopped worker removes its row");
  } finally {
    await w.close();
  }
});

test("a job whose holder is gone is taken back by another worker once its lease ran out, as a crash resume, and finishes there with no failure", async () => {
  const w = await world();
  try {
    const s = await taskJob(w.db);
    const a = await w.worker("pod-a:1"), b = await w.worker("pod-b:1");
    assert.deepEqual(await a.pass(), [s.jobId]);
    await w.until("the run's call", async () => (await s.calls()).length > 0);
    // Pod a is killed: nothing of its run writes again, and nothing renews or gives up its lease, which then runs out.
    await a.host.abandon();
    assert.deepEqual(await b.pass(), [], "a lease that has not run out is not taken back");
    await w.db.run(w.db.k.updateTable("jobs").set({ held_until: "2000-01-01T00:00:00.000Z" }).where("id", "=", s.jobId));
    assert.deepEqual(await b.pass(), [s.jobId], "the other worker takes it back and claims it");
    const r = await w.row(s.jobId);
    assert.deepEqual([r.state, r.held_by, Number(r.hold_epoch), Number(r.crash_resumes)], ["running", "pod-b:1", 2, 1]);

    // The Task Runner answers the call the resumed run adopted; the job ends done.
    let lease: Awaited<ReturnType<typeof s.lease>>;
    await w.until("a claim of the call", async () => (lease = await s.lease()) != null);
    assert.deepEqual(await submitCall(w.db, lease!.secret, { ok: true, text: JSON.stringify(REPORT), model: "claude-opus-4-5", usage: { inputTokens: 10, outputTokens: 2 } }), { accepted: true });
    await w.until("the job's end", async () => ENDED.includes((await w.row(s.jobId)).state));
    const end = await w.row(s.jobId);
    assert.equal(end.state, "done", `${end.error}; workers' log:\n${w.lines.join("\n")}`);
    assert.equal(Number(end.crash_resumes), 1);
    assert.equal((await s.calls()).length, 1, "the resumed run asked no second call");
    assert.equal((await loadRun(w.db, s.run.id))!.end?.end, "outcome", "the task recorded its outcome, no failure");
  } finally {
    await w.close();
  }
});

test("a worker in the runner's process does not take back a job the runner runs whose lease ran out", async () => {
  const w = await world({ host: "runner" });
  try {
    const id = await queueIdle(w.db, "r1");
    await w.db.run(w.db.k.updateTable("jobs").set({ state: "running", held_by: "runner:1", held_until: "2000-01-01T00:00:00.000Z", hold_epoch: 1 }).where("id", "=", id));
    await (await w.worker("runner:1", 4, (job) => job === id)).pass();
    const r = await w.row(id);
    assert.deepEqual([r.state, r.held_by, Number(r.crash_resumes)], ["running", "runner:1", 0]);
  } finally {
    await w.close();
  }
});

test("a worker in the runner's process claims no woken job the runner has not recorded the end of", async () => {
  const w = await world();
  try {
    const id = await queueIdle(w.db, "r1");
    // The job parked in the runner and was woken before the runner recorded its end: alsoMine still counts it.
    let theirs = true;
    const a = await w.worker("runner:1", 4, (job) => theirs && job === id);
    assert.deepEqual(await a.pass(), []);
    const r = await w.row(id);
    assert.deepEqual([r.state, r.held_by], ["queued", null]);
    theirs = false;
    assert.deepEqual(await a.pass(), [id], "once the runner recorded its end, the worker claims it");
  } finally {
    await w.close();
  }
});

test("a worker whose job another worker took back stops its run at its next renewal and records no end", async () => {
  const w = await world();
  try {
    // A job that runs until it is stopped.
    const id = await dispatch(w.db, Number((await w.db.get(w.db.k.insertInto("jobs").values({ step: "test-park-sibling", params: JSON.stringify({ job: 999_999 }), requested_by: "boss", requested_at: new Date().toISOString(), state: "queued" }).returning("id")))!.id));
    const a = await w.worker("pod-a:1"), b = await w.worker("pod-b:1");
    assert.deepEqual(await a.pass(), [id]);
    // Pod a stalled past its lease; meanwhile pod b took the job back and claimed it.
    await w.db.run(w.db.k.updateTable("jobs").set({ held_until: "2000-01-01T00:00:00.000Z" }).where("id", "=", id));
    assert.deepEqual(await b.pass(), [id]);
    await a.host.renew();
    const end = Date.now() + 60_000;
    while (a.host.running.size) {
      if (Date.now() > end) throw new Error(`the old holder's run did not end; workers' log:\n${w.lines.join("\n")}`);
      await a.pass();
      await sleep(20);
    }
    assert.ok(w.lines.some((l) => l.startsWith(`pod-a:1 job ${id}: its lease is held by another process now`)), w.lines.join("\n"));
    const r = await w.row(id);
    assert.deepEqual([r.state, r.held_by, Number(r.hold_epoch), Number(r.crash_resumes)], ["running", "pod-b:1", 2, 1], "the old holder recorded no end");
    assert.ok(b.host.running.has(id), "the job runs on in the other worker");
  } finally {
    await w.close();
  }
});

test("an in-process job killed while its step never yields makes its worker stuck: it claims nothing more, and serve exits once its other jobs have ended", async () => {
  const w = await world();
  const ac = new AbortController();
  try {
    const held = await queueIdle(w.db, "r1");
    // A job that runs until it is stopped.
    const sibling = await dispatch(w.db, Number((await w.db.get(w.db.k.insertInto("jobs").values({ step: "test-park-sibling", params: JSON.stringify({ job: 999_999 }), requested_by: "boss", requested_at: new Date().toISOString(), state: "queued" }).returning("id")))!.id));
    const a = await w.worker("pod-a:1", 4, undefined, { killAfterMs: 100, settleMs: 200, pollMs: 50 });
    // The held job's opening load never returns: its stop waits for it forever, so its run's `done` never resolves.
    const meter = a.db.meter.bind(a.db);
    a.db.meter = <T>(fn: () => Promise<T>) => currentScope()?.jobId === held ? new Promise<never>(() => {}) : meter(fn);
    assert.deepEqual((await a.pass()).sort((x, y) => x - y), [held, sibling]);
    await w.db.run(w.db.k.updateTable("jobs").set({ cancel_requested_at: new Date().toISOString() }).where("id", "=", held));
    // Stopped, then killed after its kill time: its end is recorded although its step still runs.
    const end = Date.now() + 30_000;
    while (!a.stuck) {
      if (Date.now() > end) throw new Error(`the killed job never made its worker stuck; workers' log:\n${w.lines.join("\n")}`);
      await a.pass();
      await sleep(20);
    }
    assert.notEqual((await w.row(held)).state, "running", "the kill recorded the held job's end");
    assert.ok(!a.host.running.has(held));
    assert.ok(a.host.running.has(sibling), "the other job runs on");
    const queued = await queueIdle(w.db, "r2");
    assert.deepEqual(await a.pass(), [], "a stuck worker claims nothing");
    assert.equal((await w.row(queued)).state, "queued");
    assert.equal(Number((await w.row(held)).hold_epoch), 1, "the killed job was not claimed again beside its old run");

    let served = false;
    const serving = a.serve(ac.signal).then(() => { served = true; });
    await sleep(300);
    assert.equal(served, false, "serve goes on while another job runs");
    await w.db.run(w.db.k.updateTable("jobs").set({ cancel_requested_at: new Date().toISOString() }).where("id", "=", sibling));
    await Promise.race([serving, sleep(30_000).then(() => { throw new Error(`serve did not exit; workers' log:\n${w.lines.join("\n")}`); })]);
    assert.equal(a.host.running.size, 0, "serve exited once the other job had ended");
    assert.notEqual((await w.row(sibling)).state, "running");
    assert.equal(Number((await w.row(held)).hold_epoch), 1, "nor claimed again while serve ran");
  } finally {
    ac.abort();
    await w.close();
  }
});

test("a stopped worker claims nothing more; its parkable task job parks or resumes, gives its lease up, and counts no crash and no job end on its run", async () => {
  const w = await world({ park: true });
  try {
    const s = await taskJob(w.db);
    const a = await w.worker("pod-a:1");
    assert.deepEqual(await a.pass(), [s.jobId]);
    await w.until("the run's call", async () => (await s.calls()).length > 0);
    const ends = await s.jobEnds();
    await a.beat();
    await a.stop();
    const r = await w.row(s.jobId);
    assert.ok(r.state === "waiting" || r.state === "queued", `${r.state}: ${r.error}; workers' log:\n${w.lines.join("\n")}`);
    assert.equal(r.held_by, null, "the lease was given up");
    assert.equal(Number(r.crash_resumes), 0);
    assert.equal(await s.jobEnds(), ends, "no job end counted on the task's run");
    assert.equal((await loadRun(w.db, s.run.id))!.endedAt, null, "the run goes on");
    assert.deepEqual(await loadJobWorkers(w.db), [], "its row is removed");
    const queued = await queueIdle(w.db, "r1");
    assert.deepEqual(await a.pass(), [], "a stopped worker claims nothing");
    assert.equal((await w.row(queued)).state, "queued");
  } finally {
    await w.close();
  }
});

for (const host of ["runner", null] as const) {
  test(`under job_host ${host ?? "unset (runner)"} a worker claims nothing; switched to workers it claims`, async () => {
    const w = await world({ host });
    try {
      const id = await queueIdle(w.db, "r1");
      const a = await w.worker("pod-a:1");
      assert.deepEqual(await a.pass(), []);
      assert.equal((await w.row(id)).state, "queued");
      await saveSettings(w.db, [{ key: "job_host", value: "workers" }], "test");
      assert.deepEqual(await a.pass(), [id]);
      await saveSettings(w.db, [{ key: "job_host", value: "runner" }], "test");
      const next = await queueIdle(w.db, "r2");
      await w.until("the first job's end", async () => ENDED.includes((await w.row(id)).state));
      assert.deepEqual(await a.pass(), [], "switched back, it claims nothing new");
      assert.equal((await w.row(next)).state, "queued");
    } finally {
      await w.close();
    }
  });
}

test("a worker claims only dispatched jobs: one the runner has not dispatched stays queued", async () => {
  const w = await world();
  try {
    const held = await queueIdle(w.db, "r1", false);
    const a = await w.worker("pod-a:1");
    assert.deepEqual(await a.pass(), []);
    assert.equal((await w.row(held)).state, "queued");
    await dispatch(w.db, held);
    assert.deepEqual(await a.pass(), [held], "dispatched, it is claimed");
  } finally {
    await w.close();
  }
});
