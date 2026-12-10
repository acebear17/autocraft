// The one-statement reads of the runner routing view, the build environments and the workspace slot use (each query a JSON
// column, mapped by its loader's mapper) against the reads of those queries one by one, on a world with several Task Runners,
// leases, a cool-off, a permission denial, live runs with a queued main call and with pass calls queued on two logins, live
// item sessions, workspaces in several states and environments, running build tasks, estimates and merge odds; also as the
// facts context statement reads them (`fold`).
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { loadPermissionDenials } from "../src/data/access/index.ts";
import { envsColumns, envsOf, loadEnvs, loadWorkspaces } from "../src/data/build/index.ts";
import { loadRunnerSnapshot } from "../src/data/runners/index.ts";
import { setting, SETTINGS } from "../src/data/control/index.ts";
import { forgetEstimates, forgetMergeOdds } from "../src/data/sched/index.ts";
import { insertRun, insertTask, liveRunLanes, liveRuns, liveSessions, loadSlotUse, slotUseColumns, slotUseOf, unplacedRunTasks } from "../src/data/task/index.ts";
import { ensurePrompts } from "../src/data/prompts/index.ts";
import { queryDb } from "../src/db/query-db.ts";
import { loadFactsContext, SLOT_STATES } from "../src/item/facts-context.ts";
import { acceptedModels } from "../src/remote/mode.ts";
import { loadRouteView, pendingOf } from "../src/runner/core-route.ts";
import { envUnitsOf, loadScoreContext, withRunnerUnits } from "../src/sched/score-read.ts";
import { reportingTaskRunner } from "./fake-runner.ts";
import { T0, T1, world, type World } from "./world-db.ts";

let current: World[] = [];
afterEach(() => { for (const w of current) w.close(); current = []; });

async function populated(): Promise<World> {
  const w = await (await world()).repo();
  current.push(w);
  const db = w.db, run = (sql: string, ...args: (string | number | null)[]) => db.prepare(sql).run(...args);
  const op = await reportingTaskRunner(db, "op", 8, "operator");
  const maint = await reportingTaskRunner(db, "maint", 4, "maintainer");
  await reportingTaskRunner(db, "third", 2, "maintainer");
  await run("INSERT INTO remote_runner_cooloffs (token_id, login, until, reason) VALUES ((SELECT id FROM mcp_tokens WHERE login = 'third' AND kind = 'runner'), 'third', ?, 'testing cool-off')", Date.now() + 60_000);
  await run("INSERT INTO user_settings (login, key, value, updated_at) VALUES ('maint', 'repos', '[\"app\"]', ?), ('maint', 'interactive_slots', '2', ?), ('op', 'manual_only', '1', ?)", T0, T0, T0);
  await run("INSERT INTO repo_permissions (login, repo, permission, checked_at) VALUES ('maint', 'app', 'read', ?)", new Date().toISOString());
  await run("INSERT INTO settings (key, value) VALUES ('sched_tau_minutes', '45'), ('sched_strict_people_first', '1')");
  const call = async (state: string, extra: { token?: number; login?: string; prompt?: string } = {}) => Number((await db.prepare(`INSERT INTO remote_calls (step, stage, prompt_id, prompt_version, tier, effort, asked_model, bundle, state, repo, since, seen_at, queued_since, max_attempts, timeout_ms, token_id, user_login, own_lane, heartbeat_at)
    VALUES ('plan', 1, ?, '1', 'top', 'high', 'opus', '{}', ?, 'app', 0, 0, 0, 2, 60000, ?, ?, 0, ?) RETURNING id`).get(extra.prompt ?? "p", state, extra.token ?? null, extra.login ?? null, extra.token ? Date.now() : null))!.id);
  await call("leased", { token: op, login: "op" });
  await call("leased", { token: op, login: "op", prompt: "task:review" });
  await call("leased", { token: maint, login: "maint" });
  const queuedMain = await call("queued"), queuedOwn = await call("queued"), queuedOther = await call("queued"), leasedPass = await call("leased", { token: maint, login: "maint" });
  await call("queued");
  // Three live runs: one whose main call is queued, one in its passes, one just claimed with neither.
  for (let i = 1; i <= 3; i++) await w.pr(i, { head: `${i}`.padEnd(40, "a") });
  const tasks = [];
  for (let i = 1; i <= 3; i++) {
    tasks.push(await insertTask(db, { item: { repo: "app", number: i }, kind: i === 3 ? "fix" : "review", scope: i === 3 ? null : "full", pushes: i === 3, instruction: null, trigger: {}, requestedBy: i === 2 ? { login: "maint", via: "github", at: T1 } : null, headAtStart: `${i}`.padEnd(40, "a") }, T1));
  }
  await insertRun(db, { taskId: tasks[0]!.id, try: 1, runner: { login: "op", helper: null }, callId: String(queuedMain), workspaceId: null, claimedAt: T1 });
  const passRun = await insertRun(db, { taskId: tasks[1]!.id, try: 1, runner: { login: "maint", helper: null }, callId: null, workspaceId: null, claimedAt: T1 });
  await run("UPDATE task_runs SET pass_record = ? WHERE id = ?", JSON.stringify({ calls: { a: { call: String(queuedOwn), login: "maint" }, b: { call: String(queuedOther), login: "op" }, c: { call: String(leasedPass), login: null }, d: { call: "x1" } } }), passRun.id);
  await insertRun(db, { taskId: tasks[2]!.id, try: 1, runner: { login: "op", helper: null }, callId: null, workspaceId: null, claimedAt: new Date().toISOString() });
  // Two environments; workspaces of both in several states; a live session on one; running build tasks; the score's tables.
  await run("INSERT INTO build_envs (id, label, kind, enabled, slots, key_hash, created_at, settings) VALUES ('pods', 'pods', 'kubernetes', 1, 8, 'k', ?, '{\"workspaceSlots\":3}')", T0);
  await run("INSERT INTO build_envs (id, label, kind, enabled, slots, key_hash, created_at) VALUES ('box', 'box', 'remote', 0, 2, 'k', ?)", T0);
  const ws: number[] = [];
  for (const [env, state] of [["pods", "ready"], ["pods", "starting"], ["pods", "requested"], ["pods", "ended"], ["box", "ready"]] as const) {
    ws.push(Number((await db.prepare("INSERT INTO workspaces (repo, base_sha, env_id, state, state_at, created_at, updated_at) VALUES ('app', 'b', ?, ?, ?, ?, ?) RETURNING id").get(env, state, T0, T0, T0))!.id));
  }
  await run("INSERT INTO item_sessions (repo, number, form, workspace_id, head, state, turns, cost, started_at) VALUES ('app', 1, 'push', ?, 'h', 'live', 2, 0.5, ?)", String(ws[0]), T0);
  await run("INSERT INTO item_sessions (repo, number, form, state, turns, cost, started_at, ended_at) VALUES ('app', 2, 'read-only', 'ended', 1, 0, ?, ?)", T0, T1);
  await run(`INSERT INTO build_tasks (step, repo, number, head_sha, requires, plan, state, queued_at, env_id, claimed_at) VALUES ('build', 'app', 1, 'h', '[]', '{}', 'running', ?, 'pods', ?)`, T0, T0);
  await run(`INSERT INTO resource_estimates (resource, repo, kind, stage, n, p50, p90, cpu_millicores, memory_bytes, computed_at) VALUES ('build', 'app', 'review', 'gate', 12, 30.5, 90, 2000, NULL, ?)`, T0);
  await run("INSERT INTO merge_odds (stage, n, merged, computed_at) VALUES ('review', 40, 30, ?)", T0);
  return w;
}

/** The routing view as the per-loader reads give it (the waves loadRouteView was made of). */
async function routeByLoaders(w: World, nowMs: number) {
  const db = w.db;
  forgetEstimates(db);
  forgetMergeOdds(db);
  const [snapshot, accepted, runs, , score, cap, reviews] = await Promise.all([
    loadRunnerSnapshot(db, nowMs, { started: async () => ({ live: [], prs: [] }), denials: loadPermissionDenials }), acceptedModels(db), liveRunLanes(db, nowMs), ensurePrompts(db), loadScoreContext(db, nowMs),
    setting(db, SETTINGS.restrictedRunnerMaxCalls.name), setting(db, SETTINGS.discordReviewsPerDay.name),
  ]);
  return {
    snapshot, accepted, ...pendingOf(runs), now: nowMs, score: withRunnerUnits(db, score, snapshot, nowMs),
    restrictedCap: SETTINGS.restrictedRunnerMaxCalls.read(cap), reviewLimit: SETTINGS.discordReviewsPerDay.read(reviews),
  };
}

test("the one-statement routing, environment and slot-use reads give what their queries read one by one give", async () => {
  const w = await populated();
  const db = w.db, q = queryDb(db), nowMs = Date.now();
  const plain = async <T extends Record<string, Parameters<typeof q.all>[0]>>(cols: T) =>
    Object.fromEntries(await Promise.all(Object.entries(cols).map(async ([k, b]) => [k, await q.all(b)] as const))) as Record<keyof T, Record<string, unknown>[]>;

  const view = await loadRouteView(db, nowMs);
  assert.deepEqual(view, await routeByLoaders(w, nowMs), "the routing view");
  assert.ok(view.snapshot.runners.length >= 3 && view.snapshot.cooled.size === 1 && view.snapshot.denied.size === 1, "the snapshot has runners, a cool-off and a denial");
  const lanes = await liveRunLanes(db, nowMs);
  assert.ok(lanes.some((l) => l.calling) && lanes.some((l) => l.elsewhere.length > 0), "a run's main call and a pass call on another login are queued");

  for (const opt of [{ enabled: true, nowMs }, { nowMs }]) {
    const p = await plain(envsColumns(db, opt));
    assert.deepEqual(await loadEnvs(db, opt), envsOf(p.envs!, p.running!, p.logSteps!, nowMs), "the environments");
  }
  const envs = await loadEnvs(db, { nowMs });
  assert.deepEqual({ ...view.score!.units, inference: 0 }, { ...envUnitsOf(envs), inference: 0 }, "the score's environment units");

  const byLoaders = { workspaces: await loadWorkspaces(db, { env: "pods", states: SLOT_STATES }), runs: await liveRuns(db), sessions: await liveSessions(db), runTasks: await unplacedRunTasks(db) };
  assert.ok(byLoaders.workspaces.size >= 3 && byLoaders.sessions.length === 1 && byLoaders.runTasks.size >= 2, "the pool reads workspaces, a session and unplaced runs");
  assert.deepEqual(await loadSlotUse(db, "pods", SLOT_STATES), byLoaders, "the slot use");
  assert.deepEqual(slotUseOf(await plain(slotUseColumns(db, SLOT_STATES)), "pods"), byLoaders, "the slot use of every environment's rows, narrowed");

  // The same reads in the facts context statement, fresh and inside a write transaction.
  for (const inWrite of [false, true]) {
    const load = () => loadFactsContext(db, { limitDefaults: { merge: 50 }, mergedSince: () => null, fold: { nowMs, route: true, envs: true, pool: true } });
    const ctx = inWrite ? await db.write(load) : await load();
    assert.deepEqual(await ctx.folded.route?.value, await loadRouteView(db, nowMs), `the folded routing view${inWrite ? " in a write" : ""}`);
    assert.deepEqual(await ctx.folded.envs?.value, await loadEnvs(db, { enabled: true, nowMs }), "the folded environments");
    assert.deepEqual(slotUseOf(ctx.slotUse!, "pods"), byLoaders, "the folded slot use");
  }
});
