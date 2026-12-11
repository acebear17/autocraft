// The round-trip budget of a task run's turns as they run on a Task Runner (src/task/session.ts turnCall): a read-only review whose
// session is asked twice (its first reply is no report), on a stand-in Task Runner that makes the session's workspace tool calls
// through the relay and sends progress beats while it holds its reply. The tool calls are served by the workspace's server and
// read by the dashboard's relay, outside the run, so the run's cost does not grow with them. A beat wakes the run's wait, which
// reads the call only when it changed state, so the beats of a running call cost the run nothing.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { allocation } from "../../src/agents/call.ts";
import { relayWorkspaceCall, WorkspaceServer } from "../../src/build/workspace-relay.ts";
import { onWake, wakeKey, wakeListening } from "../../src/data/jobs/index.ts";
import type { Db } from "../../src/db/index.ts";
import { STEER_HELPER } from "../../src/remote/calls.ts";
import { saveSettings } from "../../src/data/control/settings.ts";
import { insertRun, insertTask, moveTask, updateSession } from "../../src/data/task/index.ts";
import { runTask, sessionDeps, type SessionDeps } from "../../src/task/session.ts";
import type { KindModule } from "../../src/task/contract.ts";
import type { WorkspaceDeps } from "../../src/task/workspace.ts";
import { fakeTaskRunner } from "../fake-runner.ts";
import { withLocalNotify } from "../helpers/local-notify.ts";
import { connectDb } from "../helpers/raw-db.ts";
import { putRepos } from "../helpers/repos.ts";
import { tmpdir } from "../world-db.ts";
import { asJob, expectBudget } from "./budget.ts";

const item = { repo: "demo", number: 9 };
const HEAD = "1".repeat(40);
const REPORT = JSON.stringify({ outcome: "replied", summary: "Looks right." });
/**
 * Round trips of the two turns on Postgres: the run's wake and look after its workspace, then per turn its prompt, one write that
 * queues, binds and notes its call (which checks that the task runs), its wait's reads and one write that takes the reply and
 * records the turn. The wait reads its call at each wake that finds it changed (leased, then ended), and its queued looks depend
 * on when the stand-in runner takes the call: 21 to 25 in repeated runs.
 */
const TRIPS = 25;
/** Statements of the same on SQLite, where the runner takes each call after the wait's first look: 63. */
const STATEMENTS = 63;
/**
 * What K tool calls or beats may add: none. The slack covers only the wait's reads, which vary from run to run with when the
 * stand-in runner takes the call (35 to 55 statements and 21 to 25 round trips on Postgres), not with the tool calls.
 */
const NONE = { perUnit: 0, slack: 16, tripsSlack: 4 };
/**
 * What each tool call adds when the run's job serves it (workspace_tool_host `job`): none. The serves run in the job's workspace
 * server, outside the run's own statements. The slack covers the wait's reads, which vary from run to run with when the
 * stand-in runner takes the call (60 to 82 statements and 36 to 42 round trips on Postgres at either size), not with the tool calls.
 */
const JOB_TOOL = { perUnit: 0, slack: 20, tripsSlack: 5 };

/**
 * Before the meter, the measured handle listens for the wakes of waits, as a running job's does: a wait on a handle not listening
 * yet polls at its short interval until its LISTEN is in effect, so the run's reads would depend on how long the connection took.
 * The subscription stays open through the run.
 */
async function listening(on: Db): Promise<() => void> {
  const off = onWake(on, [wakeKey.task(0)], () => {});
  for (let i = 0; i < 500 && !wakeListening(on); i++) await new Promise((r) => setTimeout(r, 10));
  return off;
}

const review: KindModule = {
  kind: "review", seed: () => ({ at: "head", ref: null }), prompt: () => "Review the change.", scopeSentence: () => null,
  end: (_t, r) => ({ end: "outcome", outcome: r.outcome, result: { summary: r.summary } }) as never,
};
const inputs: SessionDeps["inputs"] = {
  item: async () => ({ title: "Change", body: "", comments: [] }), parts: async () => [], question: async () => null, standing: async () => null, repoDocs: async () => [],
  reference: async () => false, isPr: async () => false, ciLogs: async () => [], ownerStatements: async () => [], quiet: async () => false, consumers: async () => [],
};

/**
 * A review run whose session makes `tools` tool calls and sends `beats` progress beats in its first turn. `host`: who serves the
 * tool calls, the pool's tool host (default) or the run's job itself (workspace_tool_host `job`, the self-hosting default).
 */
const unit = (o: { tools: (k: number) => number; beats: (k: number) => number; host?: "pool" | "job" }) => async (k: number) => {
  const host = o.host ?? "pool";
  allocation.pollMs = 10;
  const file = join(tmpdir("budget-task-turns"), "t.db");
  const raw = await connectDb(file);
  const db = withLocalNotify(raw);
  await saveSettings(db, [{ key: "core_v2", value: "1" }, { key: "workspace_tool_host", value: host }], "test");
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
    async placeInputs() {},
    async readChange() { return null; },
    async releaseWorkspace() {},
  };
  let asked = 0;
  // The runner works on the unit's own handle, outside the measured run, as a Task Runner and the dashboard's relay do.
  const runner = await fakeTaskRunner(db, async (b, beat) => {
    const n = asked++;
    const runId = Number((await db.get(db.k.selectFrom("remote_calls").select("run_id").where("id", "=", b.callId)))!.run_id);
    if (n === 0 && o.tools(k) > 0) {
      // The pool's tool host serves the session's tool calls on a handle of its own, as it does beside a parked or waiting run.
      const server = host === "pool" ? await WorkspaceServer.open(db, b.callId) : null;
      try {
        for (let i = 0; i < o.tools(k); i++) assert.ok((await relayWorkspaceCall(db, { id: b.callId, runId }, "read", { path: `src/${i}.rs` }, { live: async () => true })).text);
      } finally {
        await server?.end();
      }
    }
    if (n === 0) {
      for (let i = 0; i < o.beats(k); i++) {
        await beat(`step ${i}`);
        await new Promise((r) => setTimeout(r, 20));
      }
    }
    return { text: n === 0 ? "I looked at the change." : REPORT, sessionId: `s-${b.callId}` };
  }, "op", "operator", {
    helperVersion: STEER_HELPER,
    // The runner takes a call once the run's wait has looked at it queued (its look stores that the runner had room), so the wait's
    // reads do not depend on whether the runner or the wait's first read comes first.
    claimWhen: async () => {
      const queued = await db.get(db.k.selectFrom("remote_calls").select("room_seen_at").where("state", "=", "queued").orderBy("id", "desc").limit(1));
      return !queued || queued.room_seen_at !== null;
    },
  });
  const task = await insertTask(db, { item, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD }, now);
  assert.ok(await moveTask(db, task.id, ["queued"], { state: "running", at: now }));
  const run = await insertRun(db, { taskId: task.id, try: 1, runner: { login: "op", helper: null }, callId: null, workspaceId: null, claimedAt: now });
  let unlisten = (): void => {};
  return {
    db, file,
    warm: async (on: typeof db) => { unlisten = await listening(on); },
    run: async (on: typeof db) => {
      const end = await asJob(on, () => runTask(on, { ...task, state: "running" }, run, review, { ...sessionDeps, workspace, inputs }));
      assert.equal(end.end === "outcome" && end.outcome, "replied");
      assert.equal(asked, 2, "the session was asked twice");
    },
    close: async () => {
      unlisten();
      await runner.stop();
      await raw.close();
    },
  };
};

test("a task run's turns cost the same however many tool calls their session makes", { timeout: 600_000 }, async () => {
  const { one } = await expectBudget("task turns: tool calls", unit({ tools: (k) => k, beats: () => 0 }), NONE);
  if (one.roundTrips > 0) assert.ok(one.roundTrips <= TRIPS, `two turns cost ${one.roundTrips} round trips, at most ${TRIPS}`);
  else assert.ok(one.statements <= STATEMENTS, `two turns cost ${one.statements} statements, at most ${STATEMENTS}`);
});

test("a task run waiting on a running call costs nothing per progress beat", { timeout: 600_000 }, async () => {
  await expectBudget("task turns: progress beats", unit({ tools: () => 0, beats: (k) => k }), NONE);
});

test("a task run whose job serves its session's tool calls costs a bounded number of statements per tool call", { timeout: 600_000 }, async () => {
  await expectBudget("task turns: tool calls served by the job", unit({ tools: (k) => k, beats: () => 0, host: "job" }), JOB_TOOL);
});
