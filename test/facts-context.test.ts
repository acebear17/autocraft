// The facts context (src/item/facts-context.ts) keeps the repo-wide rows of item facts between loads: a write to any table it
// keeps must reach the next load, also inside the writing transaction, and a kept read must not outlive its window.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { markLoginRenewal } from "../src/data/runners/index.ts";
import { KEEP_MS, keptRead, loadFactsContext } from "../src/item/facts-context.ts";
import { T0, T1, world, type World } from "./world-db.ts";

let current: World[] = [];
afterEach(() => { for (const w of current) w.close(); current = []; });

async function setup(): Promise<World> {
  const w = await (await world()).repo();
  current.push(w);
  return w;
}

const load = (w: World) => loadFactsContext(w.db, { limitDefaults: { merge: 50 }, mergedSince: () => "2026-01-01T00:00:00.000Z" });

test("a write to each table the facts context keeps reaches the next load", async () => {
  const w = await setup();
  await load(w);
  const warm = await w.db.meter(() => load(w));
  assert.equal(warm.stats.statements, 1, "a warm load is one statement");
  const writes: [string, string, (c: Awaited<ReturnType<typeof load>>) => boolean][] = [
    ["tracked", `INSERT INTO tracked_repos (name, added_by, added_at, pipeline) VALUES ('lib', 'op', '${T0}', 1)`, (c) => c.tracked.get("lib")?.on === true],
    ["repos", "UPDATE repos SET default_branch = 'trunk' WHERE name = 'app'", (c) => c.repos.get("app")?.default_branch === "trunk"],
    ["settings", "INSERT INTO settings (key, value) VALUES ('pipeline_login', 'ctx-login') ON CONFLICT (key) DO UPDATE SET value = excluded.value", (c) => c.config.pipelineLogin === "ctx-login"],
    ["trips", `INSERT INTO stage_trips (stage, active, reason, evidence, tripped_at) VALUES ('ctx-stage', 1, 'test', '[]', '${T0}')`, (c) => c.trips.has("ctx-stage")],
    ["limits", "INSERT INTO stage_limits (step, per_day, limit_set) VALUES ('merge', 3, 1) ON CONFLICT (step) DO UPDATE SET per_day = excluded.per_day, limit_set = 1", (c) => c.limits.get("merge")?.perDay === 3],
    // A repo name may end like a bookkeeping key.
    ["settings of a repo", "INSERT INTO settings (key, value) VALUES ('merge_dry_run:x_points_last_run', 'on')", (c) => c.config.repo("x_points_last_run").mergeDryRun],
    ["app", `INSERT INTO github_app (id, slug, updated_at) VALUES (1, 'ctx-app', '${T0}') ON CONFLICT (id) DO UPDATE SET slug = excluded.slug`, (c) => c.appSlug === "ctx-app"],
    ["merged", `INSERT INTO merges (repo, number, head_oid, run_id, at, path, outcome) VALUES ('app', 1, 'h', 'r', '${T1}', 'rule', 'merged')`, (c) => c.merged === 1],
  ];
  for (const [part, sql, sees] of writes) {
    assert.ok(!sees(await load(w)), `${part}: not there before the write`);
    await w.db.prepare(sql).run();
    assert.ok(sees(await load(w)), `${part}: the next load sees the write`);
  }
});

test("inside a write transaction the facts context sees its writes and keeps none of them", async () => {
  const w = await setup();
  await load(w);
  await assert.rejects(w.db.write(async () => {
    await w.db.prepare("UPDATE repos SET default_branch = 'inside' WHERE name = 'app'").run();
    assert.equal((await load(w)).repos.get("app")?.default_branch, "inside");
    throw new Error("rolled back");
  }), /rolled back/);
  assert.equal((await load(w)).repos.get("app")?.default_branch, "main");
});

test("a kept read is read again once its window passes, its clock moves or its topics change", async (t) => {
  const w = await setup();
  const ctx = await load(w);
  let reads = 0;
  const read = (c = ctx, nowMs = 1_000_000) => keptRead(w.db, c, "envs", nowMs, async () => ++reads);
  await read();
  await read();
  assert.equal(reads, 1, "kept within its window");
  await read(ctx, 1_000_000 + KEEP_MS);
  assert.equal(reads, 2, "a clock past the window reads again");
  await read({ ...ctx, seqs: { ...ctx.seqs, envs: ctx.seqs.envs! + 1 } }, 1_000_000 + KEEP_MS);
  assert.equal(reads, 3, "a moved counter reads again");
  const at = Date.now();
  t.mock.method(Date, "now", () => at + KEEP_MS);
  await read({ ...ctx, seqs: { ...ctx.seqs, envs: ctx.seqs.envs! + 1 } }, 1_000_000 + KEEP_MS);
  assert.equal(reads, 4, "past the window in time it reads again");
});

test("the kept routing view is read again after a runner's status changes and inside a transaction", async () => {
  const w = await setup();
  const ctx = await load(w);
  let reads = 0;
  const read = () => keptRead(w.db, ctx, "route", 1_000_000, async () => ++reads);
  await read();
  await w.db.read(read);
  assert.equal(reads, 2, "a read transaction reads for itself");
  await markLoginRenewal(w.db, 1, null);
  await read();
  assert.equal(reads, 3, "a runner write that leaves the queue alone drops it");
});
