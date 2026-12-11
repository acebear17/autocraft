// The round-trip budget of a parked task run's wake (src/task/session.ts runTask through the core's task step): a review whose
// specialist passes run as sibling calls on a Task Runner parks its job while they wait; the end of one call wakes the job, which
// takes that call's reply, keeps the pass and parks again on the passes still open. A review with N passes is woken N times, so
// a wake may not cost more for each pass still open: the passes that start together take back their open calls in one statement,
// and those still queued stay queued for the next wake to take back. The units are the passes still open at the wake. The wake runs as a stopping job's does, so each wait parks at its first look (the clock stands still in the
// measured run, test/budgets/budget.ts, and a wait would otherwise sit out PARK_AFTER_MS in memory).
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { allocation, setCallContext } from "../../src/agents/call.ts";
import { claimCall, STEER_HELPER, submitCall } from "../../src/remote/calls.ts";
import { PROTOCOL_VERSION } from "../../src/remote/protocol.ts";
import { saveSettings } from "../../src/data/control/settings.ts";
import { insertRun, insertTask, loadTask, moveTask, updateSession } from "../../src/data/task/index.ts";
import { taskStep } from "../../src/runner/core-steps.ts";
import { JobScope } from "../../src/runner/job-scope.ts";
import { ParkedError, parkJob, stopParking, withParking } from "../../src/runner/park.ts";
import { runTask, sessionDeps, type SessionDeps } from "../../src/task/session.ts";
import type { KindModule, PassContext } from "../../src/task/contract.ts";
import type { WorkspaceDeps } from "../../src/task/workspace.ts";
import type { Db } from "../../src/db/index.ts";
import { reportingTaskRunner } from "../fake-runner.ts";
import { withLocalNotify } from "../helpers/local-notify.ts";
import { connectDb } from "../helpers/raw-db.ts";
import { putRepos } from "../helpers/repos.ts";
import { tmpdir } from "../world-db.ts";
import { asJob, expectBudget } from "./budget.ts";

const item = { repo: "demo", number: 9 };
const HEAD = "1".repeat(40);
const REPORT = JSON.stringify({ outcome: "replied", summary: "Looks right." });
/** Round trips of one wake on Postgres: the job's start, the run's state, the ended call taken back and kept, the park. */
const TRIPS = 15;
/** Statements of the same on SQLite. */
const STATEMENTS = 25;
/** What each pass still open at the wake may add: none. */
const NONE = { perUnit: 0, tripsPerUnit: 0 };

/** A review kind whose `n` passes run as sibling calls, each kept in the plan's state once it reports. */
const passesKind = (n: number): KindModule => ({
  kind: "review", seed: () => ({ at: "head", ref: null }), prompt: () => "Review the change.", scopeSentence: () => null,
  end: (_t, r) => ({ end: "outcome", outcome: r.outcome, result: { summary: r.summary } }) as never,
  passes: async (_db, c: PassContext) => {
    const state = (c.saved ?? { done: {} }) as { done: Record<number, string> };
    if (!c.saved) await c.save(state);
    const ran = await Promise.allSettled(Array.from({ length: n }, async (_, k) => {
      if (state.done[k] !== undefined) return;
      const r = await c.turn(`Look at part ${k}.`, { promptId: "task.review.find", model: "opus", effort: "medium" }, null, { sibling: true, key: `pass ${k}` });
      state.done[k] = r.report?.summary ?? "";
      await c.save(state);
    }));
    const thrown = ran.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (thrown) throw thrown.reason;
    return { end: { end: "outcome", outcome: "replied", result: { summary: "done" } } as never };
  },
});

const inputs: SessionDeps["inputs"] = {
  item: async () => ({ title: "Change", body: "", comments: [] }), parts: async () => [], question: async () => null, standing: async () => null, repoDocs: async () => [],
  reference: async () => false, isPr: async () => false, ciLogs: async () => [], ownerStatements: async () => [], quiet: async () => false, consumers: async () => [],
};

/**
 * Runs `fn` as job `jobId`'s run that its host is stopping: every wait parks at its first look. Returns what it threw. The run's
 * calls carry the job, as a job's do, so its park waits on all of them (parkJob), whichever pass parked first.
 */
const parked = (db: Db, jobId: number, waits: number, fn: () => Promise<unknown>): Promise<ParkedError> =>
  new JobScope(jobId, () => {}).run(async () => {
    setCallContext({ jobId, step: "task", stage: 0, cancelled: async () => false });
    stopParking();
    const e = await withParking({ db, jobId, waits }, fn).then(() => null, (x: unknown) => x);
    assert.ok(e instanceof ParkedError, `the run parked: ${String(e)}`);
    return e;
  });

/** A review whose k + 1 passes were queued and parked on, and one of whose calls a Task Runner answered: the job is woken. */
const unit = async (k: number) => {
  allocation.pollMs = 10;
  const file = join(tmpdir("budget-task-resume"), "t.db");
  const raw = await connectDb(file);
  const db = withLocalNotify(raw);
  await saveSettings(db, [{ key: "core_v2", value: "1" }, { key: "runner_park", value: "1" }, { key: "workspace_tool_host", value: "pool" }], "test");
  await putRepos(db, { name: item.repo, owner: "storytold", visibility: "public" });
  const now = new Date().toISOString();
  await db.run(db.k.insertInto("items").values({ repo: item.repo, number: item.number, kind: "pr", state: "OPEN", title: "t", body: "b", author: "alice", created_at: now, updated_at: now }));
  const ws = Number((await db.get(db.k.insertInto("workspaces").values({ repo: item.repo, base_sha: HEAD, env_id: "k", state: "ready", state_at: now, created_at: now, updated_at: now }).returning("id")))!.id);
  const workspace: WorkspaceDeps = {
    async workspaceFor(d, s, seed) {
      await updateSession(d, s.id, { workspaceId: String(ws), head: seed.ref ?? HEAD });
      s.workspaceId = String(ws);
      s.head = seed.ref ?? HEAD;
      return { id: String(ws), repo: s.item.repo, head: s.head };
    },
    async workspaceAsIs(_d, s, id) { return s.workspaceId === id && s.head ? { id, repo: s.item.repo, head: s.head } : null; },
    async placeInputs() {},
    async readChange() { return null; },
    async releaseWorkspace() {},
  };
  const tokenId = await reportingTaskRunner(db, "op", 70);
  const kind = passesKind(k + 1);
  const task = await insertTask(db, { item, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD }, now);
  assert.ok(await moveTask(db, task.id, ["queued"], { state: "running", at: now }));
  const run = await insertRun(db, { taskId: task.id, try: 1, runner: { login: "op", helper: null }, callId: null, workspaceId: null, claimedAt: now });
  const jobId = Number((await db.get(db.k.insertInto("jobs").values({ step: "task", params: JSON.stringify({ task: task.id }), requested_by: "core", requested_at: now, state: "running", started_at: now, pid: 4242 }).returning("id")))!.id);
  const deps: SessionDeps = { ...sessionDeps, workspace, inputs };
  // The first run queues every pass's call and parks on them.
  const first = await parked(db, jobId, 0, () => asJob(db, async () => await runTask(db, (await loadTask(db, task.id))!, run, kind, deps)));
  assert.equal(await parkJob(db, jobId, first.req), "waiting");
  const queued = await db.all(db.k.selectFrom("remote_calls").select("id").where("state", "=", "queued"));
  assert.equal(queued.length, k + 1, "every pass queued its call");
  // A Task Runner answers one of them, which wakes the job.
  const lease = (await claimCall(db, { tokenId, login: "op", role: "operator" }, { requestId: `c-${k}-${Math.random()}`, protocol: PROTOCOL_VERSION, helperVersion: STEER_HELPER, harness: "claude", harnessVersion: "2.1", tiers: { top: "opus" } }, async () => true)).lease!;
  assert.deepEqual(await submitCall(db, lease.secret, { ok: true, text: REPORT, model: "claude-opus-4-5", usage: { inputTokens: 10, outputTokens: 2 } }), { accepted: true });
  assert.equal((await db.get(db.k.selectFrom("jobs").select("state").where("id", "=", jobId)))!.state, "queued", "the reply woke the job");
  // The runner looks for more work and reports in, as a connected Task Runner does: the passes still queued wait for it.
  await db.run(db.k.updateTable("remote_helpers").set({ idle_claim_at: Date.now(), idle_tiers: JSON.stringify(["top", "mid", "small"]) }).where("token_id", "=", tokenId));
  await db.run(db.k.updateTable("jobs").set({ state: "running", started_at: new Date().toISOString() }).where("id", "=", jobId));
  const resumes = Number((await db.get(db.k.selectFrom("jobs").select("resumes").where("id", "=", jobId)))!.resumes);
  return {
    db, file,
    run: async (on: typeof db) => {
      const again = await parked(on, jobId, 1, () => asJob(on, async () => await taskStep(on, new Date().toISOString(), { kinds: { review: kind }, session: deps }, { taskId: task.id, job: { id: jobId, resumes } })));
      const open = again.req.on.filter((x) => x.startsWith("call:"));
      assert.ok(open.length >= 1, `parks again on the passes still open: ${again.req.on.join(", ")}`);
    },
    close: async () => {
      const plan = (await db.get(db.k.selectFrom("task_runs").select("pass_record").where("id", "=", run.id)))!.pass_record;
      const open = await db.all(db.k.selectFrom("remote_calls").select(["id", "state", "consumed_at"]).where("id", "!=", lease.id));
      await raw.close();
      assert.equal(open.filter((c) => c.state === "queued" && c.consumed_at === null).length, k, "the passes still open stay queued, for the next wake to take back");
      assert.equal(Object.keys((JSON.parse(String(plan)) as { plan: { done: object } }).plan.done).length, 1, "the answered pass is kept");
    },
  };
};

test("a parked review's wake costs the same however many of its passes are still open", { timeout: 600_000 }, async () => {
  const { one } = await expectBudget("task resume: open passes", unit, NONE);
  if (one.roundTrips > 0) assert.ok(one.roundTrips <= TRIPS, `a wake costs ${one.roundTrips} round trips, at most ${TRIPS}`);
  else assert.ok(one.statements <= STATEMENTS, `a wake costs ${one.statements} statements, at most ${STATEMENTS}`);
});

