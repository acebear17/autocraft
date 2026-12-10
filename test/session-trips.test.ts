// What a task run's session costs the database while it waits: a read-only review whose real turns
// (src/task/session.ts turnCall) run on a stand-in Task Runner that makes M workspace tool calls per call through the relay and then
// holds its reply. Its first reply is not the report, so the session is asked again (N = 2 replies). While the wakes reach the
// process (an in-process bus stands in for Postgres NOTIFY on SQLite) the run's statements grow with N + M at most, not with the
// hold: a hold many times the poll interval adds no more than a few tool calls do (the workspace server takes the tool calls on
// their own wake, outside the run's reads). On a plain SQLite handle, which gets no
// wakes, the same hold is polled every poll interval. A wait for a starting workspace ends at its wake, not at its next poll.
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { mock, test } from "node:test";
import { allocation } from "../src/agents/call.ts";
import { relayWorkspaceCall } from "../src/build/workspace-relay.ts";
import { STEER_HELPER } from "../src/remote/calls.ts";
import { saveSettings } from "../src/data/control/settings.ts";
import { insertRun, insertTask, moveTask, updateSession } from "../src/data/task/index.ts";
import type { DbStats } from "../src/db/index.ts";
import { runTask, sessionDeps, type SessionDeps } from "../src/task/session.ts";
import type { KindModule } from "../src/task/contract.ts";
import { workspaceAsIs, type WorkspaceDeps } from "../src/task/workspace.ts";
import { moveWorkspaces } from "../src/data/build/index.ts";
import { fakeTaskRunner } from "./fake-runner.ts";
import { withLocalNotify } from "./helpers/local-notify.ts";
import { putRepos } from "./helpers/repos.ts";
import { sqliteOnly, testDatabase } from "./test-db.ts";

const item = { repo: "demo", number: 9 };
const HEAD = "1".repeat(40);
const LOGIN = "op";
/** The reply that ends the session: the review's report. */
const REPORT = JSON.stringify({ outcome: "replied", summary: "Looks right." });

const review: KindModule = {
  kind: "review", seed: () => ({ at: "head", ref: null }), prompt: () => "Review the change.", scopeSentence: () => null,
  end: (_t, r) => ({ end: "outcome", outcome: r.outcome, result: { summary: r.summary } }) as never,
};
const inputs: SessionDeps["inputs"] = {
  item: async () => ({ title: "Change", body: "", comments: [] }), parts: async () => [], question: async () => null, standing: async () => null, repoDocs: async () => [],
  reference: async () => false, isPr: async () => false, ciLogs: async () => [], ownerStatements: async () => [], quiet: async () => false,
};

const cost = (s: DbStats): number => s.roundTrips || s.statements;

/**
 * One review run: its session's two calls make `tools` workspace tool calls between them and hold each reply `holdMs`. `wakes`:
 * the handle gets the in-process notification bus. Returns the run's database cost and its end.
 */
async function measure(o: { tools: number; holdMs: number; wakes: boolean }): Promise<{ stats: DbStats; end: string; calls: number }> {
  const t = await testDatabase();
  try {
    const raw = await t.open({ app: true });
    const db = o.wakes ? withLocalNotify(raw) : raw;
    allocation.pollMs = 10;
    await saveSettings(db, [{ key: "core_v2", value: "1" }], "test");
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
    let calls = 0;
    const perCall = [Math.floor(o.tools / 2), o.tools - Math.floor(o.tools / 2)];
    // The runner's work runs outside the run's meter, as a Task Runner and the dashboard's relay do.
    const runner = await fakeTaskRunner(db, async (b) => {
      const n = calls++;
      const runId = Number((await db.get(db.k.selectFrom("remote_calls").select("run_id").where("id", "=", b.callId)))!.run_id);
      for (let i = 0; i < (perCall[n] ?? 0); i++) {
        const out = await relayWorkspaceCall(db, { id: b.callId, runId }, "read", { path: `src/${i}.rs` }, { live: async () => true });
        assert.ok(out.text, "each tool call gets its result");
      }
      await sleep(o.holdMs);
      // The first reply is no report: the session is asked for it again, on the same harness session.
      return { text: n === 0 ? "I looked at the change." : REPORT, sessionId: `s-${b.callId}` };
    }, LOGIN, "operator", { helperVersion: STEER_HELPER });
    try {
      const task = await insertTask(db, { item, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD }, now);
      assert.ok(await moveTask(db, task.id, ["queued"], { state: "running", at: now }));
      const run = await insertRun(db, { taskId: task.id, try: 1, runner: { login: LOGIN, helper: null }, callId: null, workspaceId: null, claimedAt: now });
      // The clock stands still for the run, as in the budget tests (test/budgets/budget.ts): the caches that age by wall time would
      // otherwise read again as often as a loaded machine makes the run slow, and the counts compared would be the machine's.
      mock.timers.enable({ apis: ["Date"], now: Date.now() });
      let measured: Awaited<ReturnType<typeof db.meter<Awaited<ReturnType<typeof runTask>>>>>;
      try {
        measured = await db.meter(() => runTask(db, { ...task, state: "running" }, run, review, { ...sessionDeps, workspace, inputs }));
      } finally {
        mock.timers.reset();
      }
      const { value, stats } = measured;
      return { stats, end: value.end === "outcome" ? value.outcome : value.end, calls };
    } finally {
      await runner.stop();
    }
  } finally {
    await t.close();
  }
}

test("a task run's session costs statements per reply and tool call, not per poll interval of its wait", { timeout: 120_000 }, async () => {
  const shortHold = 20, longHold = 1500, longerHold = 4500;
  // A first run fills the process's caches (settings, the runner snapshot), which the measured runs then share.
  await measure({ tools: 2, holdMs: shortHold, wakes: true });
  const short = await measure({ tools: 2, holdMs: shortHold, wakes: true });
  // Four more tool calls, with the short hold and with each reply held 75 times longer: 150 poll intervals.
  const tools = await measure({ tools: 6, holdMs: shortHold, wakes: true });
  const long = await measure({ tools: 6, holdMs: longHold, wakes: true });
  const longer = await measure({ tools: 6, holdMs: longerHold, wakes: true });
  for (const [name, m] of [["short", short], ["six-tool", tools], ["long", long], ["longer", longer]] as const) {
    assert.equal(m.end, "replied", `the ${name} run ends with the report`);
    assert.equal(m.calls, 2, `the ${name} run's session was asked twice (N = 2)`);
  }
  const [c2, c6, cLong, cLonger] = [cost(short.stats), cost(tools.stats), cost(long.stats), cost(longer.stats)];
  console.log(`session cost (N=2): M=2 ${c2}, M=6 ${c6}, M=6 with the long hold ${cLong}, with the longer hold ${cLonger}`);
  // One read of the call per reply either way: on Postgres the NOTIFY timing decides how the call's wakes coalesce into reads
  // (a reply and the lease's end in one read or in two). One read is a round trip of the fused poll and one of the queue's read
  // on Postgres, and about eight statements on SQLite.
  const slack = 2 * (long.stats.roundTrips > 0 ? 2 : 8);
  assert.ok(c6 + slack >= c2, `four more tool calls cost no less: ${c6} against ${c2}`);
  assert.ok(cLong - c6 <= c6 - c2 + slack, `the long hold adds no more than four tool calls do: ${cLong} against ${c6}, and ${c6} against ${c2}`);
  // A cost per poll interval of the wait would grow with the hold: three times the hold costs what the hold costs.
  assert.ok(Math.abs(cLonger - cLong) <= slack, `a hold three times as long costs the same: ${cLonger} against ${cLong}`);
});

test("without wakes the same hold is polled every poll interval", { timeout: 120_000, skip: sqliteOnly("a Postgres handle always gets its wakes") }, async () => {
  const woken = await measure({ tools: 2, holdMs: 1000, wakes: true });
  const polled = await measure({ tools: 2, holdMs: 1000, wakes: false });
  assert.equal(polled.end, "replied");
  console.log(`a 1 s hold: ${woken.stats.statements} statements with wakes, ${polled.stats.statements} polled`);
  assert.ok(polled.stats.statements > 2 * woken.stats.statements, `polled: ${polled.stats.statements}, with wakes: ${woken.stats.statements}`);
});

test("a wait for a starting workspace ends at the workspace's wake, not at its next poll", { timeout: 30_000, skip: sqliteOnly("the wake comes over the in-process bus") }, async () => {
  const t = await testDatabase();
  try {
    const db = withLocalNotify(await t.open({ app: true }));
    const now = new Date().toISOString();
    const ws = Number((await db.get(db.k.insertInto("workspaces").values({ repo: item.repo, base_sha: HEAD, env_id: "k", state: "starting", state_at: now, created_at: now, updated_at: now }).returning("id")))!.id);
    const session = { id: 1, item, form: "read-only" as const, workspaceId: String(ws), head: HEAD, lastCallId: null, state: "live" as const, turns: 0, cost: 0, startedAt: now, endedAt: null };
    // A poll interval far past the test's limit: only the wake can end the wait in time.
    const pollMs = 10 * 60_000;
    const started = Date.now();
    let reads = 0;
    const ready = workspaceAsIs(db, session, String(ws), { db, api: {} as never, log: () => {}, pollMs, stop: async () => { reads++; } });
    await sleep(50);
    assert.ok(await moveWorkspaces(db, [{ id: ws, from: ["starting"], to: "ready" }], new Date().toISOString()));
    assert.deepEqual(await ready, { id: String(ws), repo: item.repo, head: HEAD });
    assert.ok(Date.now() - started < pollMs, "the wake, not the poll interval, ended the wait");
    assert.ok(reads <= 2, `the wait read the workspace only at its start and at its wake: ${reads} reads`);
  } finally {
    await t.close();
  }
});
