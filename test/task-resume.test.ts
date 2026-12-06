// A try a restart cut off (its job resumed, owner rule 2026-11-21) goes on from its last model call: an open call is taken again
// in the same session and tree, with no reseed and no second call; a call whose reply was read and lost asks the same harness
// session for the report again; a call that ended starts the try again in the same session. A read-only try cut off before its
// workspace was noted goes on in the session it had started, so that session does not stay live. A restart is a process that stops
// mid-await (its job's process exits, so no finally runs): here a promise that never settles. A call leased on a Task Runner outlives
// the job that queued it: the task's next job takes its reply.
import assert from "node:assert/strict";
import { test } from "node:test";
import { insertRun, insertSession, insertTask, loadRun, loadTask, noteRun, sessionsOf, updateSession } from "../src/data/task/index.ts";
import type { EarlierCall, SessionDeps, TurnRequest } from "../src/task/session.ts";
import { LOST_REPLY_MESSAGE, runTask, sessionDeps } from "../src/task/session.ts";
import { REPORT_LOST, type KindModule, type SessionReport, type Task } from "../src/task/contract.ts";
import { InfraError } from "../src/effects/infra.ts";
import type { Seed, WorkspaceDeps } from "../src/task/workspace.ts";
import { writeSetting } from "../src/data/control/index.ts";
import { reviewPasses } from "../src/task/review/variant.ts";
import { testDatabase } from "./test-db.ts";
import { moveTask } from "../src/data/task/index.ts";
import { saveSettings } from "../src/data/control/settings.ts";
import { adoptCall, SESSION_FALLBACK_PREFIX } from "../src/data/runners/index.ts";
import { allocation } from "../src/agents/call.ts";
import { awaitCall, claimCall, submitCall } from "../src/remote/calls.ts";
import { PROTOCOL_VERSION } from "../src/remote/protocol.ts";
import { createToken } from "../src/dash/mcp/tokens.ts";
import { parseStatus, storeStatus } from "../src/remote/helpers.ts";
import { endJob, recoverJobs, RUNNER_CRASHED } from "../src/runner/lifecycle.ts";
import { taskStep } from "../src/runner/core-steps.ts";
import { claimJob, markSavedVersion } from "../src/data/jobs/index.ts";
import { NEWER_STATE_EXIT, NewerStateError, OLDEST_READ_VERSION, SAVED_STATE_VERSION } from "../src/runner/saved-state.ts";

const item = { repo: "demo", number: 9 };
const HEAD = "1".repeat(40), PUSHED = "3".repeat(40);
const CLAIMED = "2026-01-01T00:00:00Z";

const kind: KindModule = {
  kind: "fix",
  seed: () => ({ at: "head", ref: null }),
  prompt: (input) => `task ${input.task.id}`,
  scopeSentence: () => "Fixes part 1.",
  end: (_t, r) => ({ end: "outcome", outcome: r.outcome, result: { summary: r.summary } }) as never,
};

test("a try cut off by a restart takes its open call, goes on from its gate stage, asks again for a lost reply, and starts again after an ended call", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  const seeds: { session: number; seed: Seed }[] = [];
  let placed = 0;
  // Set while the job "dies" at its next await: the call resolves `entered` and never returns.
  let crash: (() => void) | null = null;
  const die = (): Promise<never> => { crash!(); crash = null; return new Promise(() => {}); };
  const dying = (): Promise<void> => new Promise((r) => { crash = r; });
  const workspace: WorkspaceDeps = {
    async workspaceFor(d, s, seed) {
      seeds.push({ session: s.id, seed });
      await updateSession(d, s.id, { workspaceId: "5", head: seed.ref });
      s.workspaceId = "5";
      s.head = seed.ref;
      return { id: "5", repo: s.item.repo, head: seed.ref! };
    },
    async workspaceAsIs(_d, s, id) { return s.workspaceId === id && s.head ? { id, repo: s.item.repo, head: s.head } : null; },
    async placeInputs() { placed++; },
    async readChange(_d, _ws, base) { return { commit: `c${base.slice(1)}`, diff: [{ path: "src/lib.rs", status: "modified", patch: "diff --git a/src/lib.rs b/src/lib.rs\n" }] }; },
    async releaseWorkspace() {},
  };
  const turns: TurnRequest[] = [];
  let call = 10, earlier: EarlierCall = "open";
  const reply: SessionReport = { outcome: "pushed", summary: "Fix the crash" };
  const deps: SessionDeps = {
    async turn(o) {
      turns.push(o);
      if (o.adopt !== undefined) return { callId: o.adopt, report: reply, cost: 0.1 };
      const id = String(++call);
      await o.queued?.(id);
      if (crash) return await die();
      return { callId: id, report: reply, cost: 0.1 };
    },
    earlierCall: async () => earlier,
    workspace,
    gate: async () => ({ pass: true, head: PUSHED, steps: [] }),
    recordGate: async () => {},
    taskState: async () => "running",
    inputs: {
      item: async () => ({ title: "Crash", body: "", comments: [] }), parts: async () => [], question: async () => null,
      isPr: async () => false, ciLogs: async () => [], ownerStatements: async () => [], quiet: async () => false,
    },
  };
  const spec = { item, kind: "fix" as const, scope: null, pushes: true, instruction: null, trigger: { parts: [1] }, requestedBy: null, headAtStart: HEAD };
  const task = await insertTask(db, spec, CLAIMED);
  const running = async (): Promise<Task> => ({ ...(await loadTask(db, task.id))!, state: "running" });
  const run = await insertRun(db, { taskId: task.id, try: 1, runner: { login: "maintainer", helper: null }, callId: null, workspaceId: null, claimedAt: CLAIMED });

  // The job is stopped while the try waits for its first call.
  const stopped = dying();
  void runTask(db, await running(), run, kind, deps);
  await stopped;
  const cut = (await loadRun(db, run.id))!;
  assert.equal(cut.callId, "11", "the run names its call as soon as it is queued");
  assert.equal(cut.workspaceId, "5");

  // Resumed, the call still open: its reply is taken, in the tree as it is.
  const adopted = await runTask(db, await running(), cut, kind, deps);
  assert.equal(adopted.end === "outcome" && adopted.outcome, "pushed");
  assert.equal(turns.length, 2);
  assert.equal(turns[1]!.adopt, "11", "the resumed try takes the call it had queued instead of asking again");
  assert.equal(seeds.length, 1, "the workspace is not reseeded under the call");
  assert.equal(placed, 1, "the inputs are not placed again");

  // Resumed again, the reply read: the run's journal holds its gate stage, which goes on without asking the session.
  earlier = "read";
  const journaled = await runTask(db, await running(), (await loadRun(db, run.id))!, kind, deps);
  assert.equal(journaled.end === "outcome" && journaled.outcome, "pushed");
  assert.equal(turns.length, 2, "the session is not asked again");

  // The reply read and lost before its report reached the journal: the same harness session is asked for the report.
  await db.run(db.k.deleteFrom("task_run_stages"));
  const asked = await runTask(db, await running(), (await loadRun(db, run.id))!, kind, deps);
  assert.equal(asked.end === "outcome" && asked.outcome, "pushed");
  assert.equal(turns[2]!.adopt, undefined);
  assert.equal(turns[2]!.resume, "11");
  assert.equal(turns[2]!.prompt, LOST_REPLY_MESSAGE);
  assert.equal(seeds.length, 1);

  // Resumed after the call ended: the try starts again, in the session it had.
  earlier = "ended";
  await runTask(db, await running(), (await loadRun(db, run.id))!, kind, deps);
  assert.equal(seeds.length, 2, "the try starts again from a reseeded tree");
  assert.equal(seeds[1]!.session, seeds[0]!.session, "in the session the run bound");
  assert.equal(turns[3]!.prompt, `task ${task.id}`);
  assert.equal(turns[3]!.resume, "12", "continuing the session's last call");
  assert.equal((await sessionsOf(db, item)).length, 1);

  // A read-only try cut off while its workspace was made goes on in the session it had started.
  const review = await insertTask(db, { ...spec, kind: "review", pushes: false }, CLAIMED);
  const reviewRun = await insertRun(db, { taskId: review.id, try: 1, runner: { login: "maintainer", helper: null }, callId: null, workspaceId: null, claimedAt: CLAIMED });
  const reviewKind: KindModule = { ...kind, kind: "review" };
  const made = workspace.workspaceFor;
  const reviewStopped = dying();
  workspace.workspaceFor = async () => await die();
  void runTask(db, { ...(await loadTask(db, review.id))!, state: "running" }, reviewRun, reviewKind, deps);
  await reviewStopped;
  workspace.workspaceFor = made;
  await runTask(db, { ...(await loadTask(db, review.id))!, state: "running" }, (await loadRun(db, reviewRun.id))!, reviewKind, deps);
  const readOnly = (await sessionsOf(db, item)).filter((s) => s.form === "read-only");
  assert.equal(readOnly.length, 1, "the resumed review reuses the session it had started");
  assert.equal(readOnly[0]!.state, "ended");
  await t.close();
});

test("a try cut off in a workspace seeded at a merge goes on only when the kind makes that merge again, else starts again at the new one", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  const MERGE = "4".repeat(40), MOVED = "5".repeat(40), MAIN = "6".repeat(40);
  const seeds: string[] = [], bases: string[] = [], turns: TurnRequest[] = [];
  let crash: (() => void) | null = null, seedAt = MERGE;
  const workspace: WorkspaceDeps = {
    async workspaceFor(d, s, seed) {
      seeds.push(seed.ref!);
      await updateSession(d, s.id, { workspaceId: "5", head: seed.ref });
      s.workspaceId = "5";
      s.head = seed.ref;
      return { id: "5", repo: s.item.repo, head: seed.ref! };
    },
    async workspaceAsIs(_d, s, id) { return s.workspaceId === id && s.head ? { id, repo: s.item.repo, head: s.head } : null; },
    async placeInputs() {},
    async readChange(_d, _ws, base) { bases.push(base); return { commit: PUSHED, diff: [{ path: "src/lib.rs", status: "modified", patch: "diff --git a/src/lib.rs b/src/lib.rs\n" }] }; },
    async releaseWorkspace() {},
  };
  let call = 10;
  const deps: SessionDeps = {
    async turn(o) {
      turns.push(o);
      if (o.adopt !== undefined) return { callId: o.adopt, report: { outcome: "pushed", summary: "Fix CI" }, cost: 0.1 };
      const id = String(++call);
      await o.queued?.(id);
      if (crash) { crash(); crash = null; return await new Promise<never>(() => {}); }
      return { callId: id, report: { outcome: "pushed", summary: "Fix CI" }, cost: 0.1 };
    },
    earlierCall: async () => "open",
    workspace,
    gate: async () => ({ pass: true, head: PUSHED, steps: [] }),
    recordGate: async () => {},
    taskState: async () => "running",
    inputs: {
      item: async () => ({ title: "CI", body: "", comments: [] }), parts: async () => [], question: async () => null,
      isPr: async () => false, ciLogs: async () => [], ownerStatements: async () => [], quiet: async () => false,
    },
  };
  // The kind makes its merge seed at every try, as ci-fix and conflict do; the test sets which commit it comes out as.
  const merge: KindModule = { ...kind, seed: () => ({ at: "merge-commit", ref: seedAt, parents: [MAIN] }) };
  const task = await insertTask(db, { item, kind: "fix", scope: null, pushes: true, instruction: null, trigger: { parts: [1] }, requestedBy: null, headAtStart: HEAD }, CLAIMED);
  const running = async (): Promise<Task> => ({ ...(await loadTask(db, task.id))!, state: "running" });
  const run = await insertRun(db, { taskId: task.id, try: 1, runner: { login: "maintainer", helper: null }, callId: null, workspaceId: null, claimedAt: CLAIMED });
  const stopped = new Promise<void>((r) => { crash = r; });
  void runTask(db, await running(), run, merge, deps);
  await stopped;

  // The same merge made again: the open call's reply is taken in the tree as it is.
  await runTask(db, await running(), (await loadRun(db, run.id))!, merge, deps);
  assert.equal(turns[1]!.adopt, "11");
  assert.deepEqual(seeds, [MERGE], "no reseed");
  assert.equal(bases[0], MERGE);

  // Another merge (the clone never held the tree's commit, which was never pushed): the try starts again at the new merge.
  seedAt = MOVED;
  await runTask(db, await running(), (await loadRun(db, run.id))!, merge, deps);
  assert.equal(turns[2]!.adopt, undefined, "the open call is not taken in a tree whose seed cannot be made again");
  assert.equal(turns[2]!.prompt, `task ${task.id}`);
  assert.deepEqual(seeds, [MERGE, MOVED]);
  assert.equal(bases[1], MOVED, "the change is read against the new seed, never the commit only the old clone held");
  await t.close();
});

test("a review cut off while its passes run takes back their calls, asks none again, and its integrator's verdicts still apply", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  await writeSetting(db, "review_variant", JSON.stringify({ preset: "arm-c", specialists: { count: 2 }, parallel: true }));
  const seeds: string[] = [], turns: TurnRequest[] = [];
  let restores = 0;
  const restoredAt: string[] = [];
  const workspace: WorkspaceDeps = {
    async workspaceFor(d, s, seed) {
      seeds.push(seed.ref!);
      await updateSession(d, s.id, { workspaceId: "5", head: seed.ref });
      s.workspaceId = "5";
      s.head = seed.ref;
      return { id: "5", repo: s.item.repo, head: seed.ref! };
    },
    async workspaceAsIs(_d, s, id) { return s.workspaceId === id && s.head ? { id, repo: s.item.repo, head: s.head } : null; },
    async placeInputs() {},
    async podCommit() { return "pod-commit"; },
    async restoreTree(_d, _ws, base) { restores++; restoredAt.push(base); return true; },
    async readChange() { return null; },
    async releaseWorkspace() {},
  };
  const leak = { title: "Handle leaked on the error path", detail: "d", file: "src/a.rs", line: 10 };
  const typo = { title: "Comment misnames the parameter", detail: "d", file: "src/b.rs", line: 3 };
  // Set while the job "dies": both passes queue their calls, then never return.
  let crash: (() => void) | null = null, queuedPasses = 0, call = 20;
  const deps: SessionDeps = {
    async turn(o) {
      turns.push(o);
      if (o.as?.promptId === "task.review.find") {
        if (o.adopt !== undefined) {
          const candidates = o.adopt === "21" ? [leak] : [typo];
          return { callId: o.adopt, report: { outcome: "replied", summary: "pass", candidates } as SessionReport, cost: 0.01 };
        }
        const id = String(++call);
        await o.queued?.(id);
        if (crash && ++queuedPasses === 2) { crash(); crash = null; }
        return await new Promise<never>(() => {});
      }
      const id = String(++call);
      await o.queued?.(id);
      const report = {
        outcome: "replied", summary: "integrated",
        findings: [{ title: "Leak", detail: "d", class: "regression", file: "src/a.rs", line: 10, candidates: ["c1"] }, { title: "Typo", detail: "d", class: null, candidates: ["c2"] }],
        verdicts: [{ candidate: "c1", verdict: "confirmed", reason: "r" }, { candidate: "c2", verdict: "rejected", reason: "r" }],
      };
      return { callId: id, report: report as unknown as SessionReport, cost: 0.5 };
    },
    earlierCall: async () => "open",
    workspace,
    taskState: async () => "running",
    inputs: {
      item: async () => ({ title: "Change", body: "", comments: [] }), parts: async () => [], question: async () => null, standing: async () => null, repoDocs: async () => [],
      reference: () => false, isPr: async () => false, ciLogs: async () => [], ownerStatements: async () => [], quiet: async () => false,
    },
  };
  const base: KindModule = {
    kind: "review", seed: () => ({ at: "head", ref: null }), prompt: () => "review", scopeSentence: () => null,
    end: (_t, r) => ({ end: "outcome", outcome: r.outcome, result: { summary: r.summary, findings: (r as SessionReport & { findings?: unknown[] }).findings } }) as never,
  };
  const review: KindModule = { ...base, passes: async (d, c) => await reviewPasses(d, c, base) };
  // The review's own Task Runner is ready and claiming, so its passes go to it (passRouter).
  await db.run(db.k.insertInto("access").values({ login: "maintainer", role: "maintainer" }));
  const tokenId = (await createToken(db, "maintainer", "helper", { kind: "runner" })).row.id;
  await storeStatus(db, tokenId, "maintainer", parseStatus({ readiness: "ready", slots: 4, busy: 0, harness: "claude", models: { top: "opus", mid: "sonnet", small: "haiku" }, reserve: { fiveHour: 0, weekly: 0 } }));
  await db.run(db.k.updateTable("remote_helpers").set({ idle_claim_at: Date.now() }).where("token_id", "=", tokenId));
  const task = await insertTask(db, { item, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD }, CLAIMED);
  const running = async (): Promise<Task> => ({ ...(await loadTask(db, task.id))!, state: "running" });
  const run = await insertRun(db, { taskId: task.id, try: 1, runner: { login: "maintainer", helper: null }, callId: null, workspaceId: null, claimedAt: CLAIMED });
  const stopped = new Promise<void>((r) => { crash = r; });
  void runTask(db, await running(), run, review, deps);
  await stopped;
  const cut = (await loadRun(db, run.id))!;
  assert.equal(cut.callId, null, "a pass is not the run's call");

  const end = await runTask(db, await running(), cut, review, deps);
  const resumed = turns.slice(2);
  const passes = resumed.filter((o) => o.as?.promptId === "task.review.find");
  assert.deepEqual(passes.map((o) => o.adopt).sort(), ["21", "22"], "each pass takes back the call it had queued");
  assert.equal(seeds.length, 1, "the workspace is not reseeded under the passes");
  assert.equal(resumed.filter((o) => o.as?.promptId === "task.review.integrate").length, 1, "the integrator runs with the plan's prompt");
  assert.ok(end.end === "outcome" && end.outcome === "replied");
  const result = end.end === "outcome" ? end.result as { findings?: ({ title: string } | null)[]; passes?: { calls: unknown[]; candidates: number; rejected: number } } : undefined;
  assert.deepEqual(result?.findings?.map((f) => f?.title ?? null), ["Leak", null], "the rejected candidate's finding is dropped");
  assert.equal(result?.passes?.calls.length, 3, "both passes and the integrator are on the record");
  assert.equal(result?.passes?.rejected, 1);
  assert.equal(restores, 1, "the tree the passes ran in is put back before the integrator, once");
  assert.deepEqual(restoredAt, ["pod-commit"], "the pod's git holds its own commit, not the repository sha the workspace was seeded from");
  assert.equal((result?.passes as { treeChanged?: true } | undefined)?.treeChanged, true);
  await t.close();
});

test("a review resumed from merged candidates saved before cleared claims were kept goes on to the integrator with its candidates", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  const task = await insertTask(db, { item, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD }, CLAIMED);
  const config = { specialists: { model: "haiku", count: 2, lenses: "split" }, integrator: { model: "opus", ownPass: true }, effort: "high", tools: { ra: false } };
  const leak = { title: "Handle leaked on the error path", detail: "d", file: "src/a.rs", line: 10, id: "c1", passes: 2 };
  // The shape a run saved before this change: merged has no cleared list.
  const saved = {
    run: { name: "arm-c*", config }, done: {},
    merged: { listed: [leak], total: 1, calls: [{ step: "specialist", model: "haiku", effort: "high", ms: 5, cost: 0.01, candidates: 1 }, { step: "specialist", model: "haiku", effort: "high", ms: 5, cost: 0.01, candidates: 1 }], unread: [{ files: [] }, { files: [] }] },
  };
  const diff = "diff --git a/src/a.rs b/src/a.rs\n--- a/src/a.rs\n+++ b/src/a.rs\n@@ -1 +1 @@\n-old\n+new\n";
  const base: KindModule = {
    kind: "review", seed: () => ({ at: "head", ref: null }), prompt: () => "review", scopeSentence: () => null,
    end: (_t, r) => ({ end: "outcome", outcome: r.outcome, result: { summary: r.summary } }) as never,
  };
  let turns = 0;
  const plan = await reviewPasses(db, {
    task, input: { task, item: { title: "Change", body: "", comments: [] }, diff, ciLogs: [], instruction: "", parts: [], ownerStatements: [], earlier: null, context: null },
    saved, save: async () => {}, place: async () => {}, treeChanged: () => false, stalled: async () => null, withdraw: async () => {},
    turn: async () => { turns++; throw new Error("no pass runs again"); },
  }, base);
  assert.ok(plan && "prompt" in plan, "the review goes on to the integrator");
  assert.equal(turns, 0, "no pass runs again");
  assert.equal(plan.as?.promptId, "task.review.integrate");
  assert.ok(plan.prompt.includes("<candidates>") && plan.prompt.includes(leak.title), "the integrator's prompt has its candidates");
  assert.ok(!plan.prompt.includes("<cleared>"), "and no cleared block, as none was saved");
  await t.close();
});

/**
 * A review task whose run, in a job of `job` (inserted running), queued a call that Bob's Task Runner leased; the job's process is
 * then gone. `next(jobId)` runs the task step of the task's next job, whose turns take the run's call (`asked` records them).
 */
async function leasedRunCall(job: { resumes: number; crashResumes: number; cancelled?: boolean }) {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  allocation.pollMs = 10;
  await saveSettings(db, [{ key: "core_v2", value: "1" }], "test");
  await db.run(db.k.insertInto("access").values({ login: "bob", role: "maintainer" }));
  const bob = { tokenId: (await createToken(db, "bob", "helper", { kind: "runner" })).row.id, login: "bob", role: "maintainer" as const };
  const review: KindModule = {
    kind: "review", seed: () => ({ at: "head", ref: null }), prompt: () => "review", scopeSentence: () => null,
    end: (_t, r) => ({ end: "outcome", outcome: r.outcome, result: { summary: r.summary } }) as never,
  };
  const workspace: WorkspaceDeps = {
    async workspaceFor(d, s, seed) {
      await updateSession(d, s.id, { workspaceId: "5", head: seed.ref ?? HEAD });
      s.workspaceId = "5";
      s.head = seed.ref ?? HEAD;
      return { id: "5", repo: s.item.repo, head: s.head };
    },
    async workspaceAsIs(_d, s, id) { return s.workspaceId === id && s.head ? { id, repo: s.item.repo, head: s.head } : null; },
    async placeInputs() {},
    async readChange() { return null; },
    async releaseWorkspace() {},
  };
  const inputs: SessionDeps["inputs"] = {
    item: async () => ({ title: "Change", body: "", comments: [] }), parts: async () => [], question: async () => null, standing: async () => null, repoDocs: async () => [],
    reference: () => false, isPr: async () => false, ciLogs: async () => [], ownerStatements: async () => [], quiet: async () => false,
  };
  const task = await insertTask(db, { item, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD }, CLAIMED);
  assert.ok(await moveTask(db, task.id, ["queued"], { state: "running", at: CLAIMED }));
  const run = await insertRun(db, { taskId: task.id, try: 1, runner: { login: "bob", helper: null }, callId: null, workspaceId: null, claimedAt: CLAIMED });
  const insertJob = async (o: { resumes: number; crashResumes: number; cancelled?: boolean }) => Number((await db.get(db.k.insertInto("jobs").values({
    step: "task", params: JSON.stringify({ task: task.id }), requested_by: "autopilot", requested_at: new Date().toISOString(), state: "running",
    started_at: new Date().toISOString(), resumes: o.resumes, crash_resumes: o.crashResumes, ...(o.cancelled && { cancel_requested_at: new Date().toISOString(), cancel_requested_by: "mira" }),
  }).returning("id")))!.id);
  const first = await insertJob(job);

  // The job's run queues its call, which the Task Runner leases; then the job's process is gone.
  let callId = 0;
  const running = (await loadTask(db, task.id))!;
  await new Promise<void>((queued) => {
    void runTask(db, running, run, review, {
      async turn(o) {
        const now = Date.now();
        callId = Number((await db.get(db.k.insertInto("remote_calls").values({
          job_id: first, step: "task", stage: 7, prompt_id: "task.review", prompt_version: "v", tier: "top", effort: "medium", asked_model: "opus",
          bundle: JSON.stringify({ promptId: "task.review", stdin: "review", system: null, mcpServers: [], hints: {}, maxTurns: null }), state: "queued",
          items: "[]", repo: item.repo, since: now, seen_at: now, queued_since: now, max_attempts: 2, timeout_ms: 1_200_000,
        }).returning("id")))!.id);
        await o.queued?.(String(callId));
        queued();
        return await new Promise<never>(() => {});
      },
      workspace, inputs, taskState: async () => "running",
    });
  });
  const lease = (await claimCall(db, bob, { requestId: "kill-1", protocol: PROTOCOL_VERSION, helperVersion: "1.2.0", harness: "claude", harnessVersion: "2.1", tiers: { top: "opus" } }, async () => true)).lease;
  assert.equal(lease?.id, callId, "the Task Runner leased the run's call");

  const asked: TurnRequest[] = [];
  const next = async (): Promise<void> => {
    await taskStep(db, new Date().toISOString(), { kinds: { review }, session: {
      async turn(o) {
        asked.push(o);
        if (o.adopt === undefined) throw new Error("the call was asked again");
        const id = Number(o.adopt);
        assert.ok(await adoptCall(db, id));
        const out = await awaitCall(db, id);
        assert.equal(out.state, "done");
        return { callId: o.adopt, report: JSON.parse((out as { text: string }).text) as SessionReport, cost: 0 };
      },
      workspace, inputs, taskState: async () => "running",
    } }, { taskId: task.id, job: { id: await insertJob({ resumes: 0, crashResumes: 0 }), resumes: 0 } });
  };
  const call = async () => (await db.get(db.k.selectFrom("remote_calls").select(["state", "error", "consumed_at"]).where("id", "=", callId)))!;
  return { t, db, run, first, callId, lease: lease!, asked, next, call };
}

test("a call leased on a Task Runner outlives a runner killed past its job's crash limit: the task's next job takes the reply sent meanwhile", async () => {
  // The job has crash-resumed as often as it may: the next unclean stop ends it.
  const { t, db, run, first, callId, lease, asked, next, call } = await leasedRunCall({ resumes: 2, crashResumes: 2 });

  // A new leader recovers the job (no stop mark: a kill): past its crash limit it fails, and the call its task's open run waits on stays leased.
  await recoverJobs(db, { skip: () => false, stop: () => {}, log: () => {} });
  assert.equal((await db.get(db.k.selectFrom("jobs").select("error").where("id", "=", first)))!.error, RUNNER_CRASHED);
  assert.equal((await call()).state, "leased");
  // The Task Runner answers while no job runs the task.
  const report = { outcome: "replied", summary: "Looks right." };
  assert.deepEqual(await submitCall(db, lease.secret, { ok: true, text: JSON.stringify(report), model: "claude-opus-4-5", usage: { inputTokens: 10, outputTokens: 2 } }), { accepted: true });

  // The task's next job, a fresh one, goes on from the run's call and reads the reply instead of losing the run.
  await next();
  assert.deepEqual(asked.map((o) => o.adopt), [String(callId)]);
  const c = await call();
  assert.equal(c.state, "done", c.error ?? "");
  assert.notEqual(c.consumed_at, null, "the reply was read");
  const ended = (await loadRun(db, run.id))!;
  assert.equal(ended.end?.end, "outcome", JSON.stringify(ended.end));
  await t.close();
});

test("a cancelled task job withdraws its open run's leased call, and the task's next job loses the run", async () => {
  const { t, db, run, first, asked, next, call } = await leasedRunCall({ resumes: 0, crashResumes: 0, cancelled: true });
  // The runner stops the cancelled job's process (exit 143, the runner itself not stopping).
  assert.equal((await endJob(db, first, 143, null, null))?.state, "cancelled");
  assert.equal((await call()).state, "failed", "the Task Runner's call is withdrawn");
  await next();
  assert.deepEqual(asked, [], "nothing goes on from the run");
  const ended = (await loadRun(db, run.id))!;
  assert.equal(ended.end?.end, "infra", JSON.stringify(ended.end));
  await t.close();
});

test("a resume its runner could never take starts a fresh session at once, and one its runner no longer holds falls back with the run's first call the one that ran: no call fails", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  allocation.pollMs = 10;
  const now = new Date().toISOString();
  await db.run(db.k.insertInto("access").values({ login: "bob", role: "maintainer" }));
  const bob = { tokenId: (await createToken(db, "bob", "helper", { kind: "runner" })).row.id, login: "bob", role: "maintainer" as const };
  const ws = Number((await db.get(db.k.insertInto("workspaces").values({ repo: item.repo, base_sha: HEAD, env_id: "pods", state: "ready", state_at: now, created_at: now, updated_at: now }).returning("id")))!.id);
  const task = await insertTask(db, { item, kind: "fix", scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD }, now);
  assert.ok(await moveTask(db, task.id, ["queued"], { state: "running", at: now }));
  const session = await insertSession(db, { item, form: "push", workspaceId: String(ws), head: HEAD, lastCallId: null, startedAt: now });
  /** An earlier task's last call on the session: done with a harness session, on `login`'s runner, ended `agoMs` ago. */
  const parent = async (login: string, agoMs: number): Promise<string> => String((await db.get(db.k.insertInto("remote_calls").values({
    step: "task", stage: 7, prompt_id: "task.fix", prompt_version: "v", tier: "top", effort: "medium", asked_model: "opus", bundle: "{}", state: "done", items: "[]", repo: item.repo, since: Date.now() - agoMs, seen_at: Date.now(),
    max_attempts: 2, timeout_ms: 60_000, user_login: login, token_id: bob.tokenId, session_id: "s1", ended_at: Date.now() - agoMs,
  }).returning("id")))!.id);
  const report: SessionReport = { outcome: "pushed", summary: "Fix the crash" };
  const MODELS = { top: "claude-opus-4-5", mid: "claude-sonnet-4-5", small: "claude-haiku-4-5" };
  /** Bob's Task Runner, holding no session: claims (withdrawing a follow-up of a session it lost) until it leases a call, and answers it. */
  const runner = async (): Promise<number> => {
    for (const deadline = Date.now() + 30_000; Date.now() < deadline;) {
      const r = await claimCall(db, bob, { requestId: `resume-${Math.random().toString(36).slice(2, 12)}`, protocol: PROTOCOL_VERSION, helperVersion: "1.6.0", harness: "claude", harnessVersion: "2.1", tiers: { top: "opus", mid: "sonnet", small: "haiku" }, sessions: [] }, async () => true);
      if (r.lease) {
        const tier = (await db.get(db.k.selectFrom("remote_calls").select("tier").where("id", "=", r.lease.id)))!.tier as keyof typeof MODELS;
        assert.deepEqual(await submitCall(db, r.lease.secret, { ok: true, text: JSON.stringify(report), model: MODELS[tier], usage: { inputTokens: 10, outputTokens: 2 }, sessionId: "s2" }), { accepted: true });
        return r.lease.id;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error("the runner was offered no call");
  };
  const turn = async (resume: string) => {
    const run = await insertRun(db, { taskId: task.id, try: 1, runner: { login: "bob", helper: null }, callId: null, workspaceId: String(ws), claimedAt: now });
    const [r, ran] = await Promise.all([
      sessionDeps.turn({ db, session, task, run, workspace: { id: String(ws), repo: item.repo, head: HEAD }, prompt: "go on", fresh: "start", resume, readOnly: false, queued: async (id) => await noteRun(db, run.id, { callId: id }) }),
      runner(),
    ]);
    const firstCallId = (await db.get(db.k.selectFrom("task_runs").select("first_call_id").where("id", "=", run.id)))!.first_call_id;
    return { r, ran, firstCallId };
  };
  const calls = async (ids: string[]) => await db.all(db.k.selectFrom("remote_calls").select(["id", "state", "error", "parent_id"]).where("id", "in", ids.map(Number)));

  for (const resume of [await parent("alice", 60_000), await parent("bob", 3 * 3600_000)]) {
    const { r, ran } = await turn(resume);
    assert.equal(r.callId, String(ran));
    assert.deepEqual((await calls([String(ran)])).map((c) => c.parent_id), [null], "another login's session, or one past the runner's keep, is not asked of the queue");
  }
  const lost = await parent("bob", 10 * 60_000);
  const { r, ran, firstCallId } = await turn(lost);
  assert.equal(r.callId, String(ran));
  const asked = await db.all(db.k.selectFrom("remote_calls").select(["id", "state", "error", "parent_id"]).where("parent_id", "=", Number(lost)));
  assert.equal(asked.length, 1, "the resume was queued");
  assert.notEqual(asked[0]!.id, ran, "and withdrawn: the turn ran as a fresh call");
  assert.ok(asked[0]!.error?.startsWith(SESSION_FALLBACK_PREFIX), asked[0]!.error ?? "");
  assert.equal(firstCallId, String(ran), "the run's first call is the one that ran");
  assert.deepEqual((await db.all(db.k.selectFrom("remote_calls").select("error").where("state", "=", "failed"))).filter((c) => !c.error?.startsWith(SESSION_FALLBACK_PREFIX)), [], "no call failed");

  // A report asked again of a session after a restart: neither fallback, since a fresh call holds neither the task nor the
  // report. The report is lost, and the try ends on the runner layer with no fresh call queued.
  const askAgain = async (resume: string): Promise<unknown> => {
    const run = await insertRun(db, { taskId: task.id, try: 1, runner: { login: "bob", helper: null }, callId: null, workspaceId: String(ws), claimedAt: now });
    return await sessionDeps.turn({ db, session, task, run, workspace: { id: String(ws), repo: item.repo, head: HEAD }, prompt: LOST_REPLY_MESSAGE, resume, askAgain: true, readOnly: false, queued: async (id) => await noteRun(db, run.id, { callId: id }) })
      .then(() => null, (e: unknown) => e);
  };
  const freshAfter = async (id: string) => await db.all(db.k.selectFrom("remote_calls").select("id").where("id", ">", Number(id)).where("parent_id", "is", null));
  const reportLost = (e: unknown) => e instanceof InfraError && e.layer === "runner" && e.message.startsWith(REPORT_LOST);
  const alice = await parent("alice", 60_000);
  const refused = await askAgain(alice);
  assert.ok(reportLost(refused), String(refused));
  assert.deepEqual(await freshAfter(alice), [], "a session the runner could never resume is not asked in a fresh call");
  const gone = await parent("bob", 10 * 60_000);
  /** Bob's Task Runner claims until it has withdrawn the follow-up of the session it lost; it is offered nothing else. */
  const withdraws = async (): Promise<void> => {
    for (const deadline = Date.now() + 30_000; Date.now() < deadline;) {
      const r = await claimCall(db, bob, { requestId: `ask-${Math.random().toString(36).slice(2, 12)}`, protocol: PROTOCOL_VERSION, helperVersion: "1.6.0", harness: "claude", harnessVersion: "2.1", tiers: { top: "opus", mid: "sonnet", small: "haiku" }, sessions: [] }, async () => true);
      assert.ok(!r.lease, "no call is offered");
      const asked = await db.get(db.k.selectFrom("remote_calls").select("state").where("parent_id", "=", Number(gone)));
      if (asked?.state === "failed") return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error("the follow-up was never withdrawn");
  };
  const [withdrawn] = await Promise.all([askAgain(gone), withdraws()]);
  assert.ok(reportLost(withdrawn), String(withdrawn));
  assert.deepEqual(await freshAfter(gone), [], "a session the runner no longer holds is not asked in a fresh call");
  await t.close();
});

/**
 * A pushing fix task whose run was cut off by a restart after its call was queued, then resumed once to take that call's reply:
 * the run's journal holds the reply's gate stage, ended. `resume()` runs the try again with the reply read, as a later job does.
 */
async function journaledRun() {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  await saveSettings(db, [{ key: "core_v2", value: "1" }], "test");
  const workspace: WorkspaceDeps = {
    async workspaceFor(d, s, seed) {
      await updateSession(d, s.id, { workspaceId: "5", head: seed.ref ?? HEAD });
      s.workspaceId = "5";
      s.head = seed.ref ?? HEAD;
      return { id: "5", repo: s.item.repo, head: s.head };
    },
    async workspaceAsIs(_d, s, id) { return s.workspaceId === id && s.head ? { id, repo: s.item.repo, head: s.head } : null; },
    async placeInputs() {},
    async readChange(_d, _ws, base) { return { commit: `c${base.slice(1)}`, diff: [{ path: "src/lib.rs", status: "modified", patch: "diff --git a/src/lib.rs b/src/lib.rs\n" }] }; },
    async releaseWorkspace() {},
  };
  const turns: TurnRequest[] = [];
  let crash: (() => void) | null = null, earlier: EarlierCall = "open";
  const reply: SessionReport = { outcome: "pushed", summary: "Fix the crash" };
  const deps: SessionDeps = {
    async turn(o) {
      turns.push(o);
      if (o.adopt !== undefined) return { callId: o.adopt, report: reply, cost: 0.1 };
      await o.queued?.("11");
      if (crash) { crash(); crash = null; return await new Promise<never>(() => {}); }
      return { callId: "11", report: reply, cost: 0.1 };
    },
    earlierCall: async () => earlier,
    workspace,
    gate: async () => ({ pass: true, head: PUSHED, steps: [] }),
    recordGate: async () => {},
    taskState: async () => "running",
    inputs: {
      item: async () => ({ title: "Crash", body: "", comments: [] }), parts: async () => [], question: async () => null,
      isPr: async () => false, ciLogs: async () => [], ownerStatements: async () => [], quiet: async () => false,
    },
  };
  const task = await insertTask(db, { item, kind: "fix", scope: null, pushes: true, instruction: null, trigger: { parts: [1] }, requestedBy: null, headAtStart: HEAD }, CLAIMED);
  assert.ok(await moveTask(db, task.id, ["queued"], { state: "running", at: CLAIMED }));
  const running = async (): Promise<Task> => (await loadTask(db, task.id))!;
  const run = await insertRun(db, { taskId: task.id, try: 1, runner: { login: "maintainer", helper: null }, callId: null, workspaceId: null, claimedAt: CLAIMED });
  await new Promise<void>((r) => { crash = r; void runTask(db, { ...task, state: "running" }, run, kind, deps); });
  await runTask(db, await running(), (await loadRun(db, run.id))!, kind, deps);
  assert.equal(turns.length, 2);
  earlier = "read";
  const stages = async () => await db.all(db.k.selectFrom("task_run_stages").select(["stage", "version"]).where("run_id", "=", run.id));
  assert.equal((await stages()).length, 1, "the gate stage is in the journal");
  const setVersion = async (v: number) => await db.run(db.k.updateTable("task_run_stages").set({ version: v }).where("run_id", "=", run.id));
  const resume = async () => await runTask(db, await running(), (await loadRun(db, run.id))!, kind, deps);
  return { t, db, task, run, turns, deps, stages, setVersion, resume };
}

test("a journal stage written by the previous release goes on from its gate without asking the session again", async () => {
  const { t, stages, setVersion, resume, turns } = await journaledRun();
  assert.deepEqual((await stages()).map((s) => Number(s.version)), [SAVED_STATE_VERSION], "the stage is stamped with this build's version");
  await setVersion(OLDEST_READ_VERSION);
  const end = await resume();
  assert.equal(end.end === "outcome" && end.outcome, "pushed");
  assert.equal(turns.length, 2, "the session is not asked again");
  await t.close();
});

test("a journal stage newer than this build hands its job over: queued with no failure, and only a build that reads it claims the job", async () => {
  const { t, db, task, run, deps, setVersion } = await journaledRun();
  const newer = SAVED_STATE_VERSION + 1;
  await setVersion(newer);
  const now = new Date().toISOString();
  const jobId = Number((await db.get(db.k.insertInto("jobs").values({
    step: "task", params: JSON.stringify({ task: task.id }), requested_by: "autopilot", requested_at: now, state: "running", started_at: now, resumes: 1, crash_resumes: 0, held_by: "w:1", held_until: now,
  }).returning("id")))!.id);
  const jobEnds = async () => Number((await db.get(db.k.selectFrom("task_runs").select("job_ends").where("id", "=", run.id)))!.job_ends);
  const endsBefore = await jobEnds();

  // The resumed task job reads the stage: the step throws, and the run and the task go on unended.
  const thrown = await taskStep(db, now, { kinds: { fix: kind }, session: deps }, { taskId: task.id, job: { id: jobId, resumes: 1 } }).then(() => null, (e: unknown) => e);
  assert.ok(thrown instanceof NewerStateError, String(thrown));
  assert.equal(thrown.version, newer);
  assert.equal((await loadRun(db, run.id))!.endedAt, null, "the run stays open for the newer worker");
  assert.equal((await loadTask(db, task.id))!.state, "running");

  // Its host stamps the version it found, then the runner records the exit: a handover back to the queue.
  await markSavedVersion(db, jobId, thrown.version);
  assert.equal((await endJob(db, jobId, NEWER_STATE_EXIT, null, null))?.state, "queued");
  const job = (await db.get(db.k.selectFrom("jobs").select(["state", "error", "crash_resumes", "saved_version", "held_by", "held_until"]).where("id", "=", jobId)))!;
  assert.equal(job.state, "queued");
  assert.equal(job.error, null, "no failure is recorded");
  assert.equal(Number(job.crash_resumes), 0, "nor a crash resume");
  assert.equal(Number(job.saved_version), newer);
  assert.equal(job.held_by, null, "its lease is released");
  assert.equal(await jobEnds(), endsBefore, "the run's job ends are unchanged");

  // This build does not claim it; once its saved state is one this build reads, it does.
  const claim = async () => await claimJob(db, { id: jobId, holder: "w:2", step: "task", repo: null, number: null, task: task.id, cap: null, mutexSteps: [], logPath: "/dev/null" });
  assert.equal(await claim(), null);
  assert.equal((await db.get(db.k.selectFrom("jobs").select("state").where("id", "=", jobId)))!.state, "queued");
  await db.run(db.k.updateTable("jobs").set({ saved_version: SAVED_STATE_VERSION }).where("id", "=", jobId));
  assert.notEqual(await claim(), null);
  await t.close();
});
