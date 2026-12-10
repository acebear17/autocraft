// A task run's kept rows (src/task/run-rows.ts): a wake reads the run's rows in one statement and serves each once; a later wake of
// the same run in the same process skips the environments, repo and item while their counters stand, and reads them again after a
// write to their tables; calls are read on every wake; inside a write transaction every part is read; the steer record a stop
// check read is the one the turn's steering gets, and a write to it is seen at the next look; a wake with the run's try reads its
// history (runs, earlier tries, earlier tasks of the item's live sessions) in the same statement, as separate reads give it, and
// the look after a wait for the workspace reads the ended tasks of the run's session again.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { bindTaskSession, endRun, insertRun, insertSession, insertTask, moveTask, noteRun, readRunRows, saveSteerRecord } from "../src/data/task/index.ts";
import { sessionInput } from "../src/task/session.ts";
import { RunRows } from "../src/task/run-rows.ts";
import type { ReviewSteer } from "../src/task/contract.ts";
import { T0, T1, world, type World } from "./world-db.ts";

let current: World[] = [];
afterEach(() => { for (const w of current) w.close(); current = []; });

const item = { repo: "app", number: 2 };
const HEAD = "2".padEnd(40, "a");

/** PR 2's review in its run, with its session in a ready workspace, a queued call and the workspace environment. */
async function setup() {
  const w = await (await world()).repo();
  current.push(w);
  const db = w.db;
  await w.pr(2, { head: HEAD });
  await db.prepare("INSERT INTO build_envs (id, label, kind, enabled, slots, key_hash, created_at) VALUES ('pods', 'pods', 'kubernetes', 1, 8, 'k', ?)").run(T0);
  const task = await insertTask(db, { item, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD }, T1);
  await moveTask(db, task.id, ["queued"], { state: "running", at: T1 });
  const run = await insertRun(db, { taskId: task.id, try: 1, runner: { login: "op", helper: null }, callId: null, workspaceId: null, claimedAt: T1 });
  const now = Date.now(), at = new Date(now).toISOString();
  const ws = Number((await db.prepare("INSERT INTO workspaces (repo, base_sha, env_id, state, state_at, created_at, updated_at) VALUES ('app', ?, 'pods', 'ready', ?, ?, ?) RETURNING id").get(HEAD, at, at, at))!.id);
  const session = await insertSession(db, { item, form: "read-only", workspaceId: String(ws), head: HEAD, lastCallId: null, startedAt: at });
  await bindTaskSession(db, task.id, session.id);
  const bundle = JSON.stringify({ promptId: "task.review", stdin: "from the bundle", system: null, mcpServers: [], hints: {}, maxTurns: null });
  const call = Number((await db.prepare(`INSERT INTO remote_calls (step, stage, prompt_id, prompt_version, tier, effort, asked_model, bundle, state, items, repo, since, seen_at, queued_since, max_attempts, timeout_ms, workspace_id, base_stdin)
    VALUES ('task', 7, 'task.review', 'v', 'top', 'medium', 'opus', ?, 'queued', '[]', 'app', ?, ?, ?, 2, 1200000, ?, 'review') RETURNING id`).get(bundle, now, now, now, ws))!.id);
  await noteRun(db, run.id, { workspaceId: String(ws), callId: String(call), firstCallId: String(call) });
  const wake = (rows: RunRows) => rows.wake({ item, callId: String(call), workspaceId: String(ws) });
  return { w, db, task, run, ws, session, call, wake };
}

test("a wake serves the run's task, records, sessions, call, workspace, environments, repo and item, each once", async () => {
  const s = await setup();
  const rows = new RunRows(s.db, s.task.id, s.run.id);
  const { stats } = await s.db.meter(() => s.wake(rows));
  assert.equal(stats.statements, 1, "one statement");
  assert.deepEqual(rows.sessions()?.map((x) => x.id), [s.session.id]);
  assert.equal(rows.sessions(), undefined, "served once");
  assert.equal(rows.passRecord(), null, "the run has no passes record");
  assert.equal(rows.call(s.call)?.state, "queued");
  assert.equal(rows.call(s.call), undefined, "served once");
  assert.deepEqual(rows.origin(s.call), { parentId: null, stdin: "review" });
  assert.deepEqual(rows.bound(s.ws)?.map((c) => [c.id, c.state, c.alone]), [[s.call, "queued", false]]);
  assert.equal(rows.wokenWorkspace(s.ws)?.state, "ready");
  assert.deepEqual(rows.envs()?.map((e) => e.id), ["pods"]);
  assert.equal(rows.repo("app")?.default_branch, "main");
  assert.equal(rows.repo("other"), undefined, "only the task's repo");
  assert.equal(rows.item(item)?.kind, "pr");
  assert.equal(rows.item(item), undefined, "served once");
  // A stop check is one look.
  const stop = await s.db.meter(() => rows.taskState());
  assert.equal(stop.stats.statements, 1);
  assert.equal(stop.value, "running");
  assert.equal(await rows.steerRecord(), null);
});

test("a later wake of the run in the same process skips the kept environments, repo and item until a write to their tables", async () => {
  const s = await setup();
  const first = new RunRows(s.db, s.task.id, s.run.id);
  await s.wake(first);
  // The data read it skips the kept parts, and still reads the calls and sessions.
  const seqs = await readRunRows(s.db, { taskId: s.task.id, workspaceId: s.ws, runId: s.run.id, wake: { item, callIds: [s.call] }, kept: {} });
  const again = await readRunRows(s.db, { taskId: s.task.id, workspaceId: s.ws, runId: s.run.id, wake: { item, callIds: [s.call] }, kept: { envs: seqs.seqs.envs, repo: seqs.seqs.repo, item: seqs.seqs.item } });
  assert.equal(again.envs, undefined);
  assert.equal(again.repo, undefined);
  assert.equal(again.item, undefined);
  assert.equal(again.calls?.get(s.call)?.state, "queued", "calls have no counter: read on every wake");
  assert.equal(again.sessions?.length, 1);
  // Inside a write transaction every part is read: the counters move only at commit on Postgres.
  const inWrite = await s.db.write(() => readRunRows(s.db, { taskId: s.task.id, workspaceId: s.ws, runId: s.run.id, wake: { item, callIds: [s.call] }, kept: { ...seqs.seqs } }));
  assert.ok(inWrite.task && inWrite.workspace && inWrite.steer !== undefined && inWrite.pass !== undefined && inWrite.envs && inWrite.repo && inWrite.item, "every part read in a write");

  // The run's next wake, unchanged: the kept rows are served.
  const second = new RunRows(s.db, s.task.id, s.run.id);
  await s.wake(second);
  assert.equal(second.repo("app")?.default_branch, "main");
  assert.equal(second.item(item)?.kind, "pr");
  assert.deepEqual(second.envs()?.map((e) => e.label), ["pods"]);

  // Writes to the tables: the next wake reads the rows again, and the call as it is now.
  await s.db.prepare("UPDATE repos SET default_branch = 'trunk' WHERE name = 'app'").run();
  await s.db.prepare("UPDATE items SET kind = 'issue' WHERE repo = 'app' AND number = 2").run();
  await s.db.prepare("UPDATE build_envs SET label = 'pods 2' WHERE id = 'pods'").run();
  await s.db.prepare("UPDATE workspaces SET state = 'parked' WHERE id = ?").run(s.ws);
  await s.db.prepare("UPDATE remote_calls SET state = 'failed' WHERE id = ?").run(s.call);
  const third = new RunRows(s.db, s.task.id, s.run.id);
  await s.wake(third);
  assert.equal(third.repo("app")?.default_branch, "trunk");
  assert.equal(third.item(item)?.kind, "issue");
  assert.deepEqual(third.envs()?.map((e) => e.label), ["pods 2"]);
  assert.equal(third.wokenWorkspace(s.ws)?.state, "parked");
  assert.equal(third.call(s.call)?.state, "failed");

  // The run ended: nothing is kept for it.
  third.end();
  const fourth = new RunRows(s.db, s.task.id, s.run.id);
  await fourth.task();
  assert.equal(fourth.repo("app"), undefined, "no wake, nothing kept");
});

test("the steer record is read at each read of the steering, so a write after a stop check is seen", async () => {
  const s = await setup();
  const rows = new RunRows(s.db, s.task.id, s.run.id);
  await s.wake(rows);
  assert.equal(await rows.steerRecord(), null);
  const record: ReviewSteer = { from: HEAD, to: "3".padEnd(40, "a"), at: 1, calls: [], missed: [] };
  assert.ok(await saveSteerRecord(s.db, s.run.id, record));
  // The steering's next read looks again: the record written since the last look.
  assert.deepEqual(await rows.steerRecord(), record);
  // A stop check (a look) then a write: the steering's read is not answered from that look.
  await rows.taskState();
  assert.ok(await saveSteerRecord(s.db, s.run.id, { ...record, at: 2 }));
  assert.equal((await rows.steerRecord())?.at, 2);
});

test("a wake with the run's try reads its history in the same statement: the note it gives is the one separate reads give", async () => {
  const s = await setup();
  const db = s.db;
  // A pushing session with an ended task, and two earlier runs of this task: a try that failed, and an infra end, which is no try.
  const push = await insertSession(db, { item, form: "push", workspaceId: null, head: HEAD, lastCallId: null, startedAt: T1 });
  const done = await insertTask(db, { item, kind: "fix", scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD }, T1);
  await bindTaskSession(db, done.id, push.id);
  await moveTask(db, done.id, ["queued"], { state: "done", at: T1, outcome: "replied", result: { summary: "Looked at it." } });
  const failed = await insertRun(db, { taskId: s.task.id, try: 1, runner: null, callId: null, workspaceId: null, claimedAt: T1 });
  await endRun(db, failed.id, { end: "outcome", outcome: "failed", why: "the tests failed" }, { at: T1 });
  const infra = await insertRun(db, { taskId: s.task.id, try: 2, runner: null, callId: null, workspaceId: null, claimedAt: T1 });
  await endRun(db, infra.id, { end: "infra", layer: "runner", error: "gone" }, { at: T1 });
  const run = { ...s.run, try: 2 };
  const rows = new RunRows(db, s.task.id, s.run.id);
  const { stats } = await db.meter(() => rows.wake({ item, callId: null, workspaceId: null, try: run.try }));
  assert.equal(stats.statements, 1, "one statement");
  assert.deepEqual(rows.runs()?.map((r) => r.id).sort(), [s.run.id, failed.id, infra.id].sort());
  const inputs = {
    item: async () => ({ title: "t", body: "", comments: [] }), parts: async () => [], question: async () => null, standing: async () => null, repoDocs: async () => [],
    ciLogs: async () => [], ownerStatements: async () => [], quiet: async () => false, isPr: async () => false, reference: async () => false, consumers: async () => [],
  };
  const pushTask = { ...s.task, kind: "fix" as const, pushes: true };
  const read = (await sessionInput(db, pushTask, push, { run, inputs })).input.earlier;
  assert.match(read ?? "", /Task \d+ \(fix\): replied\. Looked at it\.[\s\S]*Try 1 of this task ended failed/);
  const kept = await db.meter(() => sessionInput(db, pushTask, push, { run, inputs, rows }));
  assert.equal(kept.value.input.earlier, read, "the wake's history gives the same note");
  assert.equal(kept.stats.statements, 0, "and reads nothing for it");
  // A task that ends in the session while the run waits for its workspace is in the note: the look after the wait reads them.
  const later = await insertTask(db, { item, kind: "fix", scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD }, T1);
  await bindTaskSession(db, later.id, push.id);
  await moveTask(db, later.id, ["queued"], { state: "done", at: T1, outcome: "replied", result: { summary: "Ended meanwhile." } });
  rows.dropSlow();
  const waited = await db.meter(() => sessionInput(db, pushTask, push, { run, inputs, rows }));
  assert.match(waited.value.input.earlier ?? "", new RegExp(`Task ${later.id} \\(fix\\): replied\\. Ended meanwhile\\.`));
  assert.equal(waited.stats.statements, 1, "in the one look after the wait");
  // A session the wake did not read is read on its own.
  const fresh = await insertSession(db, { item, form: "read-only", workspaceId: null, head: HEAD, lastCallId: null, startedAt: T1 });
  assert.equal(rows.earlierTasks(fresh.id), undefined);
});
