// The round-trip budget of a task run's session driver (src/task/session.ts runTask), from the wake to its end, outside the job's
// claim and finish: a pushing task that ran before, whose session ended other tasks and whose earlier tries ended, runs two turns
// (the first reply is not the report, so the session is asked for it) and ends with the report. The turns are stand-ins that note
// their call as the real one does: what a call costs on the relay and the Task Runner is the budget of the workspace tool call and
// test/session-trips.test.ts. The run reads its history (the task's runs, the earlier tries, the session's ended tasks) once, in its
// wake's statement, and keeps it: K earlier tries and K ended tasks cost what one of each costs.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { saveSettings } from "../../src/data/control/settings.ts";
import { bindTaskSession, endRun, insertRun, insertSession, insertTask, moveTask, noteRunIfRunning, updateSession } from "../../src/data/task/index.ts";
import type { KindModule } from "../../src/task/contract.ts";
import { runTask, type SessionDeps } from "../../src/task/session.ts";
import type { WorkspaceDeps } from "../../src/task/workspace.ts";
import { connectDb } from "../helpers/raw-db.ts";
import { putRepos } from "../helpers/repos.ts";
import { tmpdir } from "../world-db.ts";
import { expectBudget } from "./budget.ts";

const item = { repo: "demo", number: 9 };
const HEAD = "1".repeat(40);
/**
 * What the run costs at one earlier try and one ended task: its wake, the look after the workspace's wait, the session bound and
 * the workspace noted, the prompts' revisions, and per turn its stop check, its call's note and its bookkeeping.
 */
const STATEMENTS = 15;
/** Round trips of the same on Postgres. */
const TRIPS = 12;

const fix: KindModule = {
  kind: "fix", seed: () => ({ at: "head", ref: null }), prompt: (i) => `Fix the change.\n\n${i.earlier ?? ""}`, scopeSentence: () => null,
  end: (_t, r) => ({ end: "outcome", outcome: r.outcome, result: { summary: r.summary } }) as never,
};
const inputs: SessionDeps["inputs"] = {
  item: async () => ({ title: "Change", body: "", comments: [] }), parts: async () => [], question: async () => null, standing: async () => null, repoDocs: async () => [],
  reference: async () => false, isPr: async () => false, ciLogs: async () => [], ownerStatements: async () => [], quiet: async () => false, consumers: async () => [],
};

test("a task run's session reads its history once, however many tries and tasks came before it", { timeout: 600_000 }, async () => {
  const { one } = await expectBudget("task run session", async (k) => {
    const file = join(tmpdir("budget-task-run"), "t.db");
    const db = await connectDb(file);
    await saveSettings(db, [{ key: "core_v2", value: "1" }], "test");
    await putRepos(db, { name: item.repo, owner: "storytold", visibility: "public" });
    const now = new Date().toISOString();
    await db.run(db.k.insertInto("items").values({ repo: item.repo, number: item.number, kind: "pr", state: "OPEN", title: "t", body: "b", author: "alice", created_at: now, updated_at: now }));
    const ws = Number((await db.get(db.k.insertInto("workspaces").values({ repo: item.repo, base_sha: HEAD, env_id: "k", state: "ready", state_at: now, created_at: now, updated_at: now }).returning("id")))!.id);
    // The item's pushing session, live, with K tasks that ended in it.
    const session = await insertSession(db, { item, form: "push", workspaceId: String(ws), head: HEAD, lastCallId: null, startedAt: now });
    for (let i = 0; i < k; i++) {
      const t = await insertTask(db, { item, kind: "fix", scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD }, now);
      await bindTaskSession(db, t.id, session.id);
      await moveTask(db, t.id, ["queued"], { state: "done", at: now, outcome: "replied", result: { summary: `Task ${i} looked.` } });
    }
    // The task, with K earlier tries that failed.
    const task = await insertTask(db, { item, kind: "fix", scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD }, now);
    assert.ok(await moveTask(db, task.id, ["queued"], { state: "running", at: now }));
    for (let i = 1; i <= k; i++) {
      const r = await insertRun(db, { taskId: task.id, try: i, runner: { login: "op", helper: null }, callId: null, workspaceId: null, claimedAt: now });
      await endRun(db, r.id, { end: "outcome", outcome: "failed", why: `try ${i} failed` }, { at: now });
    }
    const run = await insertRun(db, { taskId: task.id, try: k + 1, runner: { login: "op", helper: null }, callId: null, workspaceId: null, claimedAt: now });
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
    // The first reply is no report; the session is asked again and replies with it.
    const prompts: string[] = [];
    const turn: SessionDeps["turn"] = async (o) => {
      const id = String(1000 + prompts.length);
      prompts.push(o.prompt);
      // The real turn notes its call on the run in the statement that queues it.
      if (o.notes) {
        assert.ok(await noteRunIfRunning(o.db, o.notes.runId, { callId: id }), "the task still runs");
        o.notes.told?.(id);
      }
      else await o.queued?.(id);
      return prompts.length === 1 ? { callId: id, cost: 0, model: "opus", report: null, error: "not JSON" } : { callId: id, cost: 0, model: "opus", report: { outcome: "replied", summary: "Looked." } };
    };
    return {
      db, file,
      run: async (on) => {
        const end = await runTask(on, { ...task, state: "running", sessionId: session.id }, run, fix, { turn, workspace, inputs });
        assert.equal(end.end === "outcome" && end.outcome, "replied");
        assert.equal(prompts.length, 2, "the session was asked for its report");
        assert.match(prompts[0]!, new RegExp(`Task ${task.id - 1} \\(fix\\): replied[\\s\\S]*Try ${k} of this task ended failed`), "the prompt names the earlier tasks and tries");
      },
      close: () => db.close(),
    };
  }, { perUnit: 0 });
  if (one.roundTrips > 0) assert.ok(one.roundTrips <= TRIPS, `a run costs ${one.roundTrips} round trips, at most ${TRIPS}`);
  else assert.ok(one.statements <= STATEMENTS, `a run costs ${one.statements} statements, at most ${STATEMENTS}`);
});
