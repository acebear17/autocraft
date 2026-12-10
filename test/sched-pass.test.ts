// The scheduler's leader pass bands build priorities: a red main's gate builds above the merge path's above the rest, all above
// pr-build, warm and nightly (which it leaves alone); AutoCraft CI on main and on merge-path PRs with the train's builds, above
// band-1 gate builds, and no CI run behind unapproved gate builds; in a band people's work before automatic work and urgent before
// lighter, a fully ready build first only in its own people/tier group; only changed values written, and a statement count that does
// not grow with the builds.
import assert from "node:assert/strict";
import { test } from "node:test";
import { connectDb, type Db } from "./helpers/raw-db.ts";
import { PASS_ROUND_TRIPS, schedPass } from "../src/sched/pass.ts";
import { BAND_SPAN, baseOf, BUILD_BAND_SPAN, priorityOf, topPriorityOf, TRAIN_PRIORITY, TIER_SPAN } from "../src/sched/score.ts";

const NOW = Date.parse("2026-12-04T12:00:00Z");
const T = new Date(NOW - 10 * 60_000).toISOString();

/** An item with a running fix task in a live session, its job and a queued gate build. */
async function seedItem(db: Db, number: number, item: Record<string, unknown>): Promise<{ job: number }> {
  const { k } = db;
  await db.run(k.insertInto("item_state").values({ repo: "app", number, kind: "pr", state: "working", weight: 5, updated_at: T, started_by: "mira", started_at: T, started_via: "github", ...item } as never));
  const s = await db.get(k.insertInto("item_sessions").values({ repo: "app", number, form: "push", state: "live", started_at: T }).returning("id"));
  const t = await db.get(k.insertInto("tasks").values({ repo: "app", number, kind: "fix", pushes: 1, state: "running", created_at: T, session_id: Number(s!.id) }).returning("id"));
  const j = await db.get(k.insertInto("jobs").values({ step: "task", params: JSON.stringify({ number, task: Number(t!.id) }), requested_by: "pipeline", requested_at: T, state: "running" }).returning("id"));
  const job = Number(j!.id);
  await db.run(k.insertInto("build_tasks").values({ job_id: job, step: "gate-lint", repo: "app", number, head_sha: "h", requires: "{}", priority: 0, plan: "[]", state: "queued", queued_at: T }));
  return { job };
}

async function addCi(db: Db, number: number | null, n = 1): Promise<void> {
  const rows = Array.from({ length: n }, () => ({ step: "autocraft-ci", repo: "app", number, head_sha: "h", requires: "{}", priority: 0, plan: "[]", state: "queued", queued_at: T }));
  for (let i = 0; i < rows.length; i += 200) await db.run(db.k.insertInto("build_tasks").values(rows.slice(i, i + 200)));
}

test("one pass bands a red main's builds over the merge path over the rest, puts CI with the train, leaves negative priorities alone, and rewrites nothing unchanged", async () => {
  const db = await connectDb(":memory:");
  const red = await seedItem(db, 1, { goal: "merge", approved_by: "mira", approved_at: T, approved_via: "github", red_main: "[]" });
  const merge = await seedItem(db, 2, { goal: "merge", approved_by: "mira", approved_at: T, approved_via: "github" });
  const rest = await seedItem(db, 3, { goal: "review" });
  for (const [step, priority] of [["pr-build", -5], ["warm", -10], ["nightly", -20]] as const) {
    await db.run(db.k.insertInto("build_tasks").values({ step, repo: "app", head_sha: "h", requires: "{}", priority, plan: "[]", state: "queued", queued_at: T }));
  }
  for (const number of [null, 2, 3]) await addCi(db, number);

  const first = await schedPass(db, NOW);
  assert.ok(first.written > 0);
  const builds = await db.all(db.k.selectFrom("build_tasks").select(["job_id", "step", "number", "priority"]));
  const gate = new Map(builds.filter((b) => b.job_id !== null).map((b) => [Number(b.job_id), Number(b.priority)]));
  assert.ok(gate.get(red.job)! > gate.get(merge.job)! && gate.get(merge.job)! > gate.get(rest.job)!, JSON.stringify([...gate]));
  assert.ok(gate.get(rest.job)! >= 0, "every gate build stays above pr-build, warm and nightly");
  assert.ok(gate.get(merge.job)! < TRAIN_PRIORITY, "the train's builds go before band-1 gate builds");
  const ci = new Map(builds.filter((b) => b.step === "autocraft-ci").map((b) => [b.number === null ? "main" : Number(b.number), Number(b.priority)]));
  assert.equal(ci.get("main"), TRAIN_PRIORITY, "CI on main tells whether main is red");
  assert.equal(ci.get(2), TRAIN_PRIORITY, "CI on a PR on the merge path");
  assert.ok(ci.get(3)! >= BUILD_BAND_SPAN && ci.get(3)! > gate.get(rest.job)!, "CI never waits behind gate builds of work nobody approved");
  assert.deepEqual(builds.filter((b) => b.job_id === null && b.step !== "autocraft-ci").map((b) => [b.step, Number(b.priority)]), [["pr-build", -5], ["warm", -10], ["nightly", -20]]);

  const again = await schedPass(db, NOW);
  assert.equal(again.written, 0, "nothing changed, nothing written");
  assert.deepEqual([...again.scores.keys()].sort(), [...first.scores.keys()].sort());
});

test("a gate build its item waits on alone goes before the other gate builds of its people/tier group, still below the train's builds", async () => {
  const db = await connectDb(":memory:");
  const approved = { goal: "merge", approved_by: "mira", approved_at: T, approved_via: "github" };
  const ready = await seedItem(db, 1, approved);
  const twoBuilds = await seedItem(db, 2, approved);
  await db.run(db.k.insertInto("build_tasks").values({ job_id: twoBuilds.job, step: "gate-lint", repo: "app", number: 2, head_sha: "h", requires: "{}", priority: 0, plan: "[]", state: "queued", queued_at: T }));
  const twoTasks = await seedItem(db, 3, approved);
  await db.run(db.k.insertInto("tasks").values({ repo: "app", number: 3, kind: "review", pushes: 0, state: "queued", created_at: T }));

  await schedPass(db, NOW);
  const builds = await db.all(db.k.selectFrom("build_tasks").select(["job_id", "priority"]).where("job_id", "is not", null));
  const of = (job: number) => Math.max(...builds.filter((b) => Number(b.job_id) === job).map((b) => Number(b.priority)));
  assert.ok(of(ready.job) > of(twoBuilds.job), "another queued build of the same task: the item waits on more than this one");
  assert.ok(of(ready.job) > of(twoTasks.job), "another live task of the item: the item waits on more than this build");
  assert.ok(Math.min(of(twoBuilds.job), of(twoTasks.job)) >= BUILD_BAND_SPAN, "all in the same band");
  assert.ok(of(ready.job) < TRAIN_PRIORITY);
});

/** The highest priority of a job's gate builds. */
async function gateOf(db: Db): Promise<(job: number) => number> {
  const builds = await db.all(db.k.selectFrom("build_tasks").select(["job_id", "priority"]).where("job_id", "is not", null));
  return (job) => Math.max(...builds.filter((b) => Number(b.job_id) === job).map((b) => Number(b.priority)));
}

test("a person's gate build that is not fully ready goes before a fully ready automatic one of the same band", async () => {
  const db = await connectDb(":memory:");
  const personal = await seedItem(db, 1, { goal: "review" });
  await db.run(db.k.insertInto("build_tasks").values({ job_id: personal.job, step: "gate-lint", repo: "app", number: 1, head_sha: "h", requires: "{}", priority: 0, plan: "[]", state: "queued", queued_at: T }));
  const auto = await seedItem(db, 2, { goal: "review", started_by: null, started_at: null, started_via: null });

  await schedPass(db, NOW);
  const of = await gateOf(db);
  assert.ok(of(personal.job) > of(auto.job), `people's work first: ${of(personal.job)} against ${of(auto.job)}`);
  for (const p of [of(personal.job), of(auto.job)]) assert.ok(p >= 0 && p < BUILD_BAND_SPAN, `${p} stays in band 0`);
});

test("among fully ready gate builds of a band an urgent or heavier one goes before a lighter, older one", async () => {
  const db = await connectDb(":memory:");
  const urgent = await seedItem(db, 1, { goal: "review", weight: 10 });
  const high = await seedItem(db, 2, { goal: "review", weight: 8 });
  const older = await seedItem(db, 3, { goal: "review", weight: 5 });
  await db.run(db.k.updateTable("tasks").set({ created_at: new Date(NOW - 5 * 3600_000).toISOString() }).where("number", "=", 3));

  await schedPass(db, NOW);
  const of = await gateOf(db);
  assert.ok(of(urgent.job) > of(high.job) && of(high.job) > of(older.job), JSON.stringify([of(urgent.job), of(high.job), of(older.job)]));
});

test("inside a people/tier group a higher score never ranks lower and one steps higher ranks higher, a fully ready build is above the rest, and the bands keep their bounds", () => {
  for (const strict of [true, false]) {
    for (const person of [true, false]) {
      for (const weight of [5, 8, 10]) {
        const base = baseOf(0, weight, person, strict);
        const rests = [0.5, 1, 3, 10, 30, 100, 300, 1000];
        const tops = rests.map((r) => topPriorityOf(base + r, strict)), lows = rests.map((r) => priorityOf(base + r, strict));
        for (let i = 1; i < rests.length; i++) assert.ok(tops[i]! >= tops[i - 1]! && lows[i]! >= lows[i - 1]!, `non-decreasing: ${tops} / ${lows}`);
        assert.ok(tops.at(-1)! > tops[0]!, `the rest still counts among fully ready builds: ${tops}`);
        assert.ok(Math.min(...tops) > Math.max(...lows), "a fully ready build goes before its group's other builds");
        const low = (r: number) => priorityOf(base + r, strict), top = (r: number) => topPriorityOf(base + r, strict);
        assert.ok(low(100) > low(10), `scores steps apart do not tie among builds not fully ready: ${lows}`);
        assert.ok(top(30) > top(3) && top(300) > top(30), `scores steps apart do not tie among fully ready builds: ${tops}`);
      }
    }
  }
  for (const strict of [true, false]) {
    assert.ok(topPriorityOf(baseOf(1, 10, true, strict) + TIER_SPAN - 1, strict) < TRAIN_PRIORITY, "band 1 stays below the train's builds");
    assert.ok(priorityOf(0, strict) >= 0, "band 0's floor stays above pr-build, warm and nightly");
    assert.ok(topPriorityOf(2 * BAND_SPAN + BAND_SPAN - 1, strict) < 3 * BUILD_BAND_SPAN, "band 2 keeps under its span");
  }
});

test("a pass over a thousand queued builds takes no more statements than over a few, within its round trips", async () => {
  const db = await connectDb(":memory:");
  await seedItem(db, 1, { goal: "review" });
  await schedPass(db, NOW);
  const small = await schedPass(db, NOW + 60_000);
  await addCi(db, 1, 1000);
  const big = await schedPass(db, NOW + 120_000);
  assert.ok(big.written >= 1000);
  assert.ok(big.statements <= small.statements + 1, `${big.statements} statements against ${small.statements}`);
  assert.ok(big.roundTrips <= PASS_ROUND_TRIPS, `${big.roundTrips} round trips`);
});
