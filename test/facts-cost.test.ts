// The statement budget of loading item facts: loadFactsMany at 1, 16 and 100 PRs with the rows a day's work leaves them
// (tasks with runs, effects, checks, commits, comments, files, questions; some red heads), first on a handle that has read
// nothing (cold) and then again (warm: the facts context, src/item/facts-context.ts, holds the repo-wide rows), one reducer
// step that writes, and a task job's first run (routing, claim, run, end) and resumed run. Each is measured both ways: with a
// statement per loader and with the per-item rows in one statement (src/data/item/facts-query.ts), where a step loads the facts
// once before its transaction (src/item/reduce.ts prepareStep). A task job's first run is bound to the login the schedule routed
// its task to (src/runner/core-schedule.ts); a job with no login routes the whole queue first (`unbound`). The bounds are the
// measured counts with a small margin: work
// that makes the load cheaper lowers them. The kept reads (the runner routing view, the environments, the workspace slot use)
// and the slot check a claim makes are bounded on their own. A parked task job's wake that finds its call still queued and parks
// again is bounded per wake (`wake`): it reads its run's rows in one statement (src/task/run-rows.ts), and its next wake in the
// same process skips the environments, repo and item it kept.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { ItemEvent, ItemKey } from "../src/item/contract.ts";
import { installFactsDeps, loadFactsMany, sessionEnvironments, shadowFacts, workspacePool, workspaceSlotFree } from "../src/item/facts.ts";
import { loadRouteView } from "../src/runner/core-route.ts";
import { reduceItem } from "../src/item/reduce.ts";
import type { DbStats } from "../src/db/index.ts";
import { bindTaskSession, insertRun, insertSession, insertTask, loadRun, loadTask, moveTask, noteRun } from "../src/data/task/index.ts";
import { taskStep } from "../src/runner/core-steps.ts";
import { JobScope } from "../src/runner/job-scope.ts";
import { ParkedError, parkJob, stopParking, withParking } from "../src/runner/park.ts";
import { KINDS } from "../src/task/kinds/index.ts";
import type { KindModule } from "../src/task/contract.ts";
import { sessionDeps, type SessionDeps } from "../src/task/session.ts";
import { workspaceDeps } from "../src/task/workspace.ts";
import { CHECK, T0, T1, world, type World } from "./world-db.ts";
import { reportingTaskRunner } from "./fake-runner.ts";

const at = (min: number): string => new Date(Date.parse(T0) + min * 60_000).toISOString();

/**
 * Upper bounds on the statements, by items loaded, cold and warm; the reducer step's under `step`. `one`: with the per-item rows
 * in the facts context's statement and the conditional rows in one more (src/data/item/facts-round.ts); warm, its Postgres round
 * trips are bounded too (`warmTrips`).
 */
const BUDGET = {
  loaders: { cold: { 1: 36, 16: 42, 100: 76 }, warm: { 1: 36, 16: 42, 100: 76 }, step: 87, job: { first: 134, unbound: 136, resumed: 58, wake: 42 } },
  one: { cold: { 1: 2, 16: 3, 100: 3 }, warm: { 1: 2, 16: 3, 100: 3 }, step: 18, job: { first: 23, unbound: 31, resumed: 20, wake: 42 } },
} as const;
/** The reads a facts load keeps (src/item/facts-context.ts KEPT_TOPICS) and the pool's race guard: one statement each. */
const KEPT_READ = 1;
const warmTrips = 3;
/**
 * Postgres round trips of a task job with the facts statement (BEGIN and COMMIT count), measured with a small margin: the claim's
 * and the end's writes are pipelined (WriteOptions.pipeline). A progress write of a run (noteRun) is one. A wake's: its run's rows
 * in one statement, the item's inputs and prompt reads, the adoption (pipelined), the call's first poll and the park (one statement).
 */
const JOB_TRIPS = { first: 12, unbound: 19, resumed: 10, progress: 1, wake: 36 } as const;

// The budgets count one way's statements: the shadow check (AUTOCRAFT_FACTS_SHADOW) loads the facts both ways and is left off
// here; test/facts-single-query.test.ts compares the two ways.
shadowFacts(null);

let current: World[] = [];
afterEach(() => { for (const w of current) w.close(); current = []; installFactsDeps({}); });

/**
 * Tracked repo "app" with open PRs 1..n, approved for merge, each by its own author: three commits, two comments, five changed
 * files, a done review and a failed CI fix with two runs at its head, a pending comment effect and a done rerun, and on every
 * other PR an open question. Every fifth PR's head is red.
 */
async function setup(n: number, way: "loaders" | "one"): Promise<World> {
  const w = await (await world()).repo();
  current.push(w);
  installFactsDeps({ sensitive: async () => [], readHead: async () => ({ kind: "skip", why: "not read in this test" }), oneQuery: way === "one" });
  const run = (sql: string, ...args: (string | number | null)[]) => w.db.prepare(sql).run(...args);
  for (let i = 1; i <= n; i++) {
    const head = `${i}`.padEnd(40, "a"), author = `dev${i}`, red = i % 5 === 0;
    await w.pr(i, { head, author, ci: red ? "failure" : "success" });
    await run("UPDATE items SET base_ref = 'main' WHERE repo = 'app' AND number = ?", i);
    await run("UPDATE pr_checks SET checks = ? WHERE repo = 'app' AND number = ?", JSON.stringify([
      { name: CHECK, state: red ? "failure" : "success", status: "completed", conclusion: red ? "failure" : "success", run: 100 + i },
      { name: "lint", state: "success", status: "completed", conclusion: "success", run: 200 + i },
      { name: "docs", state: "success", status: "completed", conclusion: "success", run: 300 + i },
    ]), i);
    await run(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, approved_via, accepted_head, updated_at)
      VALUES ('app', ?, 'pr', 'working', 'merge', 'op', ?, 'github', ?, ?)`, i, T0, head, T0);
    for (const [c, oid] of [`${i}`.padEnd(40, "c"), `${i}`.padEnd(40, "d"), head].entries()) {
      await run("INSERT INTO pr_commits (repo, number, oid, committed_at, author, first_seen_at) VALUES ('app', ?, ?, ?, ?, ?)", i, oid, at(c), author, at(c));
    }
    await run("INSERT INTO comments (repo, number, id, kind, author, created_at, body) VALUES ('app', ?, ?, 'comment', ?, ?, 'Ready.')", i, `C_${i}_a`, author, at(3));
    await run("INSERT INTO comments (repo, number, id, kind, author, created_at, body) VALUES ('app', ?, ?, 'comment', 'other', ?, 'Looks fine.')", i, `C_${i}_o`, at(4));
    for (let f = 0; f < 5; f++) {
      await run("INSERT INTO pr_files (repo, number, head, path, additions, deletions, change_type) VALUES ('app', ?, ?, ?, 3, 1, 'MODIFIED')", i, head, `src/mod${f}.rs`);
    }
    await run(`INSERT INTO tasks (repo, number, kind, scope, pushes, trigger, head_at_start, state, outcome, created_at, ended_at)
      VALUES ('app', ?, 'review', 'full', 0, '{}', ?, 'done', 'replied', ?, ?)`, i, head, at(5), at(6));
    const fix = Number(((await w.db.prepare(`INSERT INTO tasks (repo, number, kind, pushes, trigger, head_at_start, state, outcome, tries, created_at, ended_at)
      VALUES ('app', ?, 'ci-fix', 1, '{}', ?, 'done', 'failed', 1, ?, ?) RETURNING id`).get(i, head, at(6), at(8))) as { id: number | string }).id);
    await run("INSERT INTO task_runs (task_id, try, runner_login, claimed_at, ended_at, end_kind, outcome, turns, cost) VALUES (?, 1, 'op', ?, ?, 'outcome', 'failed', 1, 0)", fix, at(6), at(7));
    await run("INSERT INTO task_runs (task_id, try, runner_login, claimed_at, ended_at, end_kind, layer, error, turns, cost) VALUES (?, 2, 'op', ?, ?, 'infra', 'pod', 'no pod', 0, 0)", fix, at(7), at(8));
    await run("INSERT INTO effects (repo, number, kind, payload, state, next_at, created_at) VALUES ('app', ?, 'comment', '{}', 'pending', ?, ?)", i, at(9), at(9));
    await run("INSERT INTO effects (repo, number, kind, payload, state, next_at, created_at, done_at) VALUES ('app', ?, 'rerun-failed', ?, 'done', ?, ?, ?)",
      i, JSON.stringify({ kind: "rerun-failed", item: { repo: "app", number: i }, head }), at(9), at(9), at(10));
    if (i % 2 === 0) {
      await run("INSERT INTO questions (repo, number, kind, text, recommendation, cause, asked_at, inbox, state) VALUES ('app', ?, 'decision', 'Merge?', '[]', '{}', ?, '[]', 'open')", i, at(11));
    }
  }
  return w;
}

const keys = (n: number): ItemKey[] => Array.from({ length: n }, (_, i) => ({ repo: "app", number: i + 1 }));
const shown = (s: DbStats): string => `${s.statements} statements${s.roundTrips ? `, ${s.roundTrips} round trips` : ""}`;

for (const way of ["loaders", "one"] as const) for (const k of [1, 16, 100] as const) {
  test(`loading the facts of ${k} PR${k > 1 ? "s" : ""} (${way}) stays within its statement budget`, async () => {
    const w = await setup(k, way);
    for (const run of ["cold", "warm"] as const) {
      const { value, stats } = await w.db.meter(() => loadFactsMany(w.db, keys(k), T1));
      assert.equal(value.size, k, "every PR has facts");
      console.log(`facts of ${k} (${way}), ${run}: ${shown(stats)}`);
      assert.ok(stats.statements <= BUDGET[way][run][k], `facts of ${k} (${way}), ${run}: ${stats.statements} statements, budget ${BUDGET[way][run][k]}`);
      if (way === "one" && run === "warm" && stats.roundTrips) assert.ok(stats.roundTrips <= warmTrips, `facts of ${k} (one), warm: ${stats.roundTrips} round trips, budget ${warmTrips}`);
    }
  });
}

for (const way of ["loaders", "one"] as const) test(`a reducer step that writes (${way}) stays within its statement budget`, async () => {
  const w = await setup(3, way);
  // PR 4 is idle: a merge command starts it.
  await w.pr(4, { head: "4".padEnd(40, "a") });
  await w.db.prepare("INSERT INTO item_state (repo, number, kind, state, updated_at) VALUES ('app', 4, 'pr', 'idle', ?)").run(T0);
  const event: ItemEvent = { item: { repo: "app", number: 4 }, at: T1, key: "comment:cost-1", kind: "command", by: { login: "op", at: T1, via: "github" }, commands: [{ word: "merge", fullReview: false }], text: "merge" };
  const { value, stats } = await w.db.meter(() => reduceItem(w.db, event, { emit: async () => {} }));
  assert.ok(value.changed, "the command changed the item");
  console.log(`reducer step (${way}): ${shown(stats)}`);
  assert.ok(stats.statements <= BUDGET[way].step, `reducer step (${way}): ${stats.statements} statements, budget ${BUDGET[way].step}`);
});

for (const way of ["loaders", "one"] as const) test(`a task job's first, unbound and resumed runs (${way}) stay within their statement budgets`, async () => {
  const w = await setup(3, way);
  // A Task Runner with room, the workspace environment and the core on: the job routes, claims, runs and ends PR 1's review.
  await reportingTaskRunner(w.db, "op", 8, "operator");
  await w.db.prepare("INSERT INTO build_envs (id, label, kind, enabled, slots, key_hash, created_at) VALUES ('pods', 'pods', 'kubernetes', 1, 8, 'k', ?)").run(T0);
  await w.db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1')").run();
  const review: KindModule = { ...KINDS.review, run: async () => ({ end: "outcome", outcome: "replied", result: { summary: "Nothing blocks." } }) };
  const first = await insertTask(w.db, { item: { repo: "app", number: 1 }, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: "1".padEnd(40, "a") }, T1);
  await loadFactsMany(w.db, keys(3), T1);
  const ran = await w.db.meter(() => taskStep(w.db, new Date().toISOString(), { kinds: { review } }, { taskId: first.id, login: "op", item: { repo: "app", number: 1 }, job: { id: 1, resumes: 0 } }));
  assert.equal((await loadTask(w.db, first.id))?.state, "done", "the job ran the review to its end");
  // PR 3's review, in a job queued with no login: it routes the queue before it claims.
  const routed = await insertTask(w.db, { item: { repo: "app", number: 3 }, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: "3".padEnd(40, "a") }, T1);
  const unbound = await w.db.meter(() => taskStep(w.db, new Date().toISOString(), { kinds: { review } }, { taskId: routed.id, job: { id: 3, resumes: 0 } }));
  assert.equal((await loadTask(w.db, routed.id))?.state, "done", "the unbound job ran the review to its end");
  // PR 2's review runs on a Task Runner; its job resumes after a restart.
  const resumed = await insertTask(w.db, { item: { repo: "app", number: 2 }, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: "2".padEnd(40, "a") }, T1);
  await moveTask(w.db, resumed.id, ["queued"], { state: "running", at: T1 });
  const open = await insertRun(w.db, { taskId: resumed.id, try: 1, runner: { login: "op", helper: null }, callId: null, workspaceId: null, claimedAt: T1 });
  const progress = await w.db.meter(() => noteRun(w.db, open.id, { addTurns: 1, addCost: 0.5 }));
  const again = await w.db.meter(() => taskStep(w.db, new Date().toISOString(), { kinds: { review } }, { taskId: resumed.id, job: { id: 2, resumes: 1 } }));
  assert.equal((await loadTask(w.db, resumed.id))?.state, "done", "the resumed job ran the review to its end");
  console.log(`task job (${way}): first run ${shown(ran.stats)}; unbound ${shown(unbound.stats)}; resumed ${shown(again.stats)}; progress write ${shown(progress.stats)}`);
  assert.ok(ran.stats.statements <= BUDGET[way].job.first, `task job's first run (${way}): ${ran.stats.statements} statements, budget ${BUDGET[way].job.first}`);
  assert.ok(unbound.stats.statements <= BUDGET[way].job.unbound, `task job's unbound run (${way}): ${unbound.stats.statements} statements, budget ${BUDGET[way].job.unbound}`);
  assert.ok(again.stats.statements <= BUDGET[way].job.resumed, `task job resumed (${way}): ${again.stats.statements} statements, budget ${BUDGET[way].job.resumed}`);
  if (way === "one") for (const [name, m] of [["first", ran], ["unbound", unbound], ["resumed", again], ["progress", progress]] as const) {
    if (m.stats.roundTrips) assert.ok(m.stats.roundTrips <= JOB_TRIPS[name], `task job's ${name} run (one): ${m.stats.roundTrips} round trips, budget ${JOB_TRIPS[name]}`);
  }
});

for (const way of ["loaders", "one"] as const) test(`a parked task job's wake that finds its call still queued parks again within its budget (${way})`, async () => {
  const w = await setup(3, way);
  const db = w.db;
  // A Task Runner with room, the workspace environment, the core and parking on (with the pool's tool host).
  await reportingTaskRunner(db, "op", 8, "operator");
  await db.prepare("INSERT INTO build_envs (id, label, kind, enabled, slots, key_hash, created_at) VALUES ('pods', 'pods', 'kubernetes', 1, 8, 'k', ?)").run(T0);
  for (const [key, value] of [["core_v2", "1"], ["runner_park", "1"], ["workspace_tool_host", "pool"]] as const) await db.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").run(key, value);
  // PR 2's review as its job left it at its park: its session in a ready workspace, and its call queued for a Task Runner.
  const head = "2".padEnd(40, "a"), item = { repo: "app", number: 2 };
  const task = await insertTask(db, { item, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: head }, T1);
  await moveTask(db, task.id, ["queued"], { state: "running", at: T1 });
  const run = await insertRun(db, { taskId: task.id, try: 1, runner: { login: "op", helper: null }, callId: null, workspaceId: null, claimedAt: T1 });
  const now = Date.now(), at = new Date(now).toISOString();
  const ws = Number((await db.prepare("INSERT INTO workspaces (repo, base_sha, env_id, state, state_at, created_at, updated_at) VALUES ('app', ?, 'pods', 'ready', ?, ?, ?) RETURNING id").get(head, at, at, at))!.id);
  const session = await insertSession(db, { item, form: "read-only", workspaceId: String(ws), head, lastCallId: null, startedAt: at });
  await bindTaskSession(db, task.id, session.id);
  const jobId = Number((await db.prepare("INSERT INTO jobs (step, params, requested_by, requested_at, state, started_at, resumes, waits) VALUES ('task', ?, 'core', ?, 'running', ?, 1, 1) RETURNING id")
    .get(JSON.stringify({ task: task.id }), at, at))!.id);
  const bundle = JSON.stringify({ promptId: "task.review", stdin: "review", system: null, mcpServers: [], hints: {}, maxTurns: null });
  const call = Number((await db.prepare(`INSERT INTO remote_calls (job_id, step, stage, prompt_id, prompt_version, tier, effort, asked_model, bundle, state, items, repo, since, seen_at, queued_since, max_attempts, timeout_ms, workspace_id, base_stdin, user_login)
    VALUES (?, 'task', 7, 'task.review', 'v', 'top', 'medium', 'opus', ?, 'queued', '[]', 'app', ?, ?, ?, 2, 1200000, ?, 'review', 'op') RETURNING id`).get(jobId, bundle, now, now, now, ws))!.id);
  await noteRun(db, run.id, { workspaceId: String(ws), callId: String(call), firstCallId: String(call) });
  // The kind and the turn as production runs them (the steering, the adoption and the call's wait); only GitHub's diff, the item's
  // discussion, the CI logs and the reference docs are stubbed.
  const deps: SessionDeps = {
    ...sessionDeps, workspace: workspaceDeps,
    inputs: { item: async () => ({ title: "Change", body: "", comments: [] }), prDiff: async () => ({ ok: true, text: "diff" }), ciLogs: async () => [], reference: async () => false },
  };
  const rows: number[] = [];
  for (const waits of [1, 2]) {
    // The job's host stops it at once, so the call's wait parks at its first look, as one does after PARK_AFTER_MS.
    const woken = await db.meter(() => new JobScope(jobId, () => {}).run(async () => {
      stopParking();
      const e = await withParking({ db, jobId, waits }, () => taskStep(db, new Date().toISOString(), { kinds: { review: KINDS.review }, session: deps }, { taskId: task.id, job: { id: jobId, resumes: waits } }))
        .then(() => null, (x: unknown) => x);
      assert.ok(e instanceof ParkedError, `the wake parked again: ${String(e)}`);
      return await parkJob(db, jobId, e.req);
    }));
    assert.equal(woken.value, "waiting", "the job parks again on its call");
    assert.equal((await loadRun(db, run.id))?.endedAt, null, "the run stays open");
    console.log(`task job wake ${waits} (${way}): ${shown(woken.stats)}, ${woken.stats.rows} rows`);
    assert.ok(woken.stats.statements <= BUDGET[way].job.wake, `task job wake ${waits} (${way}): ${woken.stats.statements} statements, budget ${BUDGET[way].job.wake}`);
    if (woken.stats.roundTrips) assert.ok(woken.stats.roundTrips <= JOB_TRIPS.wake, `task job wake ${waits} (${way}): ${woken.stats.roundTrips} round trips, budget ${JOB_TRIPS.wake}`);
    rows.push(woken.stats.rows);
    // Woken again: the call's end or the tick queues the job, and a runner starts it.
    await db.prepare("UPDATE jobs SET state = 'running', wake_key = NULL, wake_at = NULL WHERE id = ?").run(jobId);
  }
  assert.ok(rows[1]! <= rows[0]!, `the second wake read ${rows[1]} rows, the first ${rows[0]}`);
});

test("the routing view, environments and workspace slot use each read in one statement", async () => {
  const w = await setup(3, "one");
  await reportingTaskRunner(w.db, "op", 8, "operator");
  await reportingTaskRunner(w.db, "dev1", 2, "maintainer");
  await w.db.prepare("INSERT INTO build_envs (id, label, kind, enabled, slots, key_hash, created_at) VALUES ('pods', 'pods', 'kubernetes', 1, 8, 'k', ?)").run(T0);
  const nowMs = Date.now();
  for (const run of ["cold", "warm"]) {
    const route = await w.db.meter(() => loadRouteView(w.db, nowMs));
    const envs = await w.db.meter(() => sessionEnvironments(w.db, nowMs));
    const pool = await w.db.meter(() => workspacePool(w.db, envs.value, nowMs));
    const free = await w.db.meter(() => w.db.write(() => workspaceSlotFree(w.db, { repo: "app", number: 1 }, nowMs, true, envs.value)));
    console.log(`kept reads, ${run}: route view ${shown(route.stats)}; environments ${shown(envs.stats)}; slot use ${shown(pool.stats)}; slot check ${shown(free.stats)}`);
    for (const [name, m] of [["route view", route], ["environments", envs], ["slot use", pool], ["slot check", free]] as const) {
      assert.ok(m.stats.statements <= KEPT_READ, `${name} (${run}): ${m.stats.statements} statements, budget ${KEPT_READ}`);
    }
  }
});
