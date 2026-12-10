// The merge train's fakes on the simulator, driven by a small pass of the train's own modules (build, CI, outside push, landing),
// until src/merge/train/pass.ts takes its place: every git, gh and CI call they make has an answer, the default branch moves only by
// the push with a lease, GitHub marks the landed PRs merged by reachability, and the fake push catches a landing that breaks
// invariant (a) or (b).
import assert from "node:assert/strict";
import { test } from "node:test";
import { testDatabase } from "../test-db.ts";
import { coreSimDeps } from "../core-sim.ts";
import { runScenario } from "./run.ts";
import { sim, simWorld, SIM_APP, SIM_CHECK, SIM_MENTION, type Sim } from "./world.ts";
import { runTrainPass, type TrainMerge, type TrainPassRunner } from "./merge-real.ts";
import type { Db } from "../../src/db/index.ts";
import { queryDb } from "../../src/db/query-db.ts";
import type { ItemKey } from "../../src/item/contract.ts";
import { queueOf } from "../../src/merge/adapter.ts";
import { BatchGit } from "../../src/merge/batch-git.ts";
import { buildBurst } from "../../src/merge/train/build.ts";
import { land, planLanding } from "../../src/merge/train/land.ts";
import { handleOutside, isOutsidePush } from "../../src/merge/train/outside.ts";
import { loadParams } from "../../src/merge/train/params.ts";
import type { Car, PassCtx, Waiting } from "../../src/merge/train/types.ts";
import { TIP_MISSING } from "../../src/merge/train/ci.ts";
import { loadCars, loadTrain, openBurst, recordEjections, releaseEjection, updateCars } from "../../src/data/merge/train.ts";
import { saveSettings, SETTINGS } from "../../src/data/control/index.ts";
import { computeChecks } from "../../src/health-checks.ts";
import { PUBLISH_FAILED_NOTE, UNREPORTED_NOTE } from "../../src/merge/train/pass.ts";
import { carLines } from "../../src/merge/queue-view.ts";
import { queueText } from "../../src/merge/cli.ts";

const START = "2026-12-01T08:00:00.000Z";
const MIN = 60_000;
const REPO = "app";
const who = { name: SIM_APP, email: "sim@example.invalid" };

/**
 * A pass of the train's modules: an outside push rebuilds, a green car lands, and with the train empty the queue goes into one car.
 * `bad` lands a car whose run ended red, its first PR ejected at its head after the guard: both invariants must catch it, unless
 * `bad.release` sets the ejection aside, which (b) accepts as the guard does.
 */
function testPass(bad: { release: boolean } | null): TrainPassRunner {
  return async (p) => {
    const { db, repo, deps } = p;
    const now = deps.now();
    const queue: Waiting[] = (await queueOf(db, repo)).entries.map((e) => ({ item: e.item, head: e.head, approver: e.approver, queuedAt: now.toISOString(), rank: e.rank, redMain: e.redMain, resolution: e.resolution }));
    const git = new BatchGit(deps.exec, deps.root, repo);
    // `bad`: the first member is ejected at its head once the landing passed its guard (another pass ejecting it meanwhile), so
    // only the push invariant can catch its head reaching the default branch.
    let ejected = false;
    const emit: PassCtx["emit"] = async (e) => {
      if (bad && !ejected && e.kind === "merge-started" && e.call.by === "batch") {
        ejected = true;
        await recordEjections(db, [{ repo, number: e.item.number, head: e.head, car: e.call.batch, at: now.toISOString(), source: "model", reason: "test" }]);
        if (bad.release) await releaseEjection(db, "test", { repo, number: e.item.number, head: e.head }, e.call.batch, "test");
      }
      await p.apply(e);
    };
    const ctx: PassCtx = { db, repo, deps, ci: deps.ci!, git, params: await loadParams(db, repo, now), queue, now, emit, log: p.log, dryRun: false };
    let train = await loadTrain(db, repo);
    const main = (await deps.mainHead(repo, "main"))!;
    if (await isOutsidePush(ctx, train, main)) train = await handleOutside(ctx, train, main, { who });
    const landing = new Set<number>();
    for (const car of train.cars) {
      if (car.state !== "open") continue;
      const r = await ctx.ci.read(car);
      if (r.state === "green") landing.add(car.id);
      else if (bad && r.state === "failed" && r.runs.every((x) => x.completedAt !== null)) landing.add(car.id);
    }
    const before = train.cars.length;
    train = await land(ctx, train, planLanding(train, landing, main));
    if (train.cars.length || before || !queue.length) return { events: [], cars: [] };
    const built = await buildBurst(git, { repo, base: main, layers: [queue.map((w) => ({ number: w.item.number, head: w.head }))], who, resolution: async () => null });
    const cars = await openBurst(db, built.cars.map((c) => ({ repo, base: c.base, tip: c.tip, below: null, root: main, members: c.merged.map((m) => ({ number: m.number, head: m.head, resolved: m.resolved })) })), now.toISOString(), `test:${repo}`);
    for (const car of cars) {
      const s = await ctx.ci.start(car);
      assert.ok(s.ok, `the car started: ${s.ok ? "" : s.error}`);
    }
    return { events: [], cars: [] };
  };
}

/** `o.pass` replaces the test pass; `o.after` reads the database once the scenario ended. */
async function run(bad: { release: boolean } | null, act: (w: Sim, prs: ItemKey[]) => Promise<void>, o: { pass?: TrainPassRunner; after?: (db: Db) => Promise<void> } = {}): Promise<{ w: Sim; prs: ItemKey[]; real: TrainMerge; core: string[] }> {
  const t = await testDatabase("", "sqlite");
  const db = await t.open({ app: true });
  const w = simWorld(db, START);
  const real = (await coreSimDeps(w, { train: true, trainPass: o.pass ?? testPass(bad) })) as TrainMerge;
  const prs: ItemKey[] = [];
  await runScenario(w, {
    name: "train fakes", repos: [REPO], maintainers: ["mira"], settleMs: 2 * 60 * MIN,
    steps: [
      { atMs: 0, act: async (x) => {
        await x.runners.connect("mira", { slots: 4 });
        for (let i = 0; i < 2; i++) prs.push(await x.github.openPr({ repo: REPO, author: "contributor" }));
        await act(sim(x), prs);
      } },
      { atMs: MIN, act: async (x) => { for (const k of prs) await x.github.comment(k, "mira", `${SIM_MENTION} merge`); } },
    ],
  });
  const rows = await w.state.q.all(w.state.q.k.selectFrom("main.item_state").select(["number", "state"]).where("repo", "=", REPO).where("number", "in", prs.map((k) => k.number)));
  if (o.after) await o.after(db);
  await t.close();
  return { w, prs, real, core: rows.map((x) => x.state) };
}

test("a car lands by the push with a lease after an outside push rebuilt it, and GitHub marks its PRs merged", async () => {
  const outside: string[] = [];
  const { w, prs, real, core } = await run(null, async (s) => {
    // Once the first car's run is going, someone pushes to the default branch: the car is rebuilt on it.
    s.clock.at(s.clock.ms() + 14 * MIN, async () => { await s.github.mainMoves(REPO); outside.push(s.state.repos.get(REPO)!.mainHead); });
  });
  const s = w.state;
  const r = s.repos.get(REPO)!;
  assert.deepEqual([...real.unknown.keys()], []);
  assert.deepEqual(s.trainFindings, []);
  for (const k of prs) assert.equal(s.items.get(`${REPO}#${k.number}`)!.state, "merged");
  assert.deepEqual(core, ["merged", "merged"]);
  // The landing is a car tip on top of the outside commit; the car built before the push never landed.
  const cars = [...s.items.values()].filter((it) => it.batchOf !== null);
  assert.ok(cars.length >= 2, `${cars.length} integration PRs`);
  assert.equal(cars.filter((c) => c.state === "merged").length, 1);
  assert.ok(outside.length === 1 && r.mainHead !== outside[0]);
  assert.ok([...s.graph.keys()].includes(r.mainHead));
  const runs = s.runs.get(r.mainHead) ?? [];
  assert.ok(runs.length > 0, "main moved to a commit with a run on it");
});

test("a car whose tip stays missing from the git cache is rebuilt on its base at once, without a start try, and its PRs land", async () => {
  // The first car's start finds its tip gone from the cache (as after the cache was wiped), however often it is asked: built again
  // in place, its start still misses the tip, so it is rebuilt.
  let lost: Car | null = null;
  const started: Car[] = [];
  const pass: TrainPassRunner = (p) => {
    const ci = p.deps.ci!;
    return runTrainPass({ ...p, deps: { ...p.deps, ci: { ...ci, start: async (car) => {
      started.push(car);
      lost ??= car;
      return car.id === lost.id ? { ok: false, error: TIP_MISSING } : ci.start(car);
    } } } });
  };
  let summaries: (string | null)[] = [];
  let after: Car | undefined;
  const { real, core } = await run(null, async () => {}, { pass, after: async (db) => {
    const q = queryDb(db);
    summaries = (await q.all(q.k.selectFrom("merge_batches").select("summary").where("repo", "=", REPO))).map((r) => r.summary);
    after = (await loadCars(db, [lost!.id])).get(lost!.id);
  } });
  assert.deepEqual([...real.unknown.keys()], []);
  assert.ok(lost, "a car was built");
  const old: Car = lost;
  assert.equal(started.filter((c) => c.id === old.id).length, 3, "the next pass tries the start, builds the car again and tries once more, then rebuilds it instead of trying again");
  assert.equal(after?.state, "superseded");
  assert.equal(after?.summary, TIP_MISSING);
  const rebuilt = started.find((c) => c.parentId === old.id);
  assert.ok(rebuilt, "the car was rebuilt");
  assert.deepEqual([rebuilt.base, rebuilt.tip], [old.base, old.tip], "the same base gives the same tip");
  assert.deepEqual(rebuilt.members.map((m) => [m.number, m.head]), old.members.map((m) => [m.number, m.head]));
  assert.ok(!summaries.some((s) => s !== null && (/start try/.test(s) || s.startsWith(PUBLISH_FAILED_NOTE))), `no start try counted: ${summaries.join(" | ")}`);
  assert.deepEqual(core, ["merged", "merged"]);
});

test("a car whose tip is missing under a running car is built again in place: the car above keeps its PR and both land", async () => {
  const t = await testDatabase("", "sqlite");
  const db = await t.open({ app: true });
  const w = simWorld(db, START);
  const prs: ItemKey[] = [];
  let world: Sim | null = null;
  // The first car's start fails with another error until a car above it opened, then finds its tip gone from the cache once.
  let lower: Car | null = null;
  let upper: { car: Car; pr: number } | null = null;
  let missing = false;
  const order: string[] = [];
  const startsAfter: number[] = [];
  const seen: (string | null)[] = [];
  const pass: TrainPassRunner = async (p) => {
    const ci = p.deps.ci!;
    const r = await runTrainPass({ ...p, deps: { ...p.deps, ci: { ...ci, start: async (car) => {
      if (!lower) {
        lower = car;
        // Approved once the first car exists: it goes into a car above it.
        const s = world!;
        s.clock.at(s.clock.ms(), async () => { await s.github.comment(prs[1]!, "mira", `${SIM_MENTION} merge`); });
      }
      if (car.id === lower.id) {
        if (!upper) return { ok: false, error: "push failed: the remote hung up" };
        if (!missing) { missing = true; order.push("missing"); return { ok: false, error: TIP_MISSING }; }
        startsAfter.push(car.id);
        return ci.start(car);
      }
      const s = await ci.start(car);
      if (s.ok && !upper) { upper = { car, pr: s.pr.number }; order.push("upper-opened"); }
      return s;
    } } } });
    if (missing) for (const c of (await loadTrain(p.db, p.repo)).cars) seen.push(c.summary);
    return r;
  };
  const real = (await coreSimDeps(w, { train: true, trainPass: pass })) as TrainMerge;
  await runScenario(w, {
    name: "tip missing under a running car", repos: [REPO], maintainers: ["mira"], settleMs: 3 * 60 * MIN,
    steps: [
      { atMs: 0, act: async (x) => {
        world = sim(x);
        await x.runners.connect("mira", { slots: 4 });
        for (let i = 0; i < 2; i++) prs.push(await x.github.openPr({ repo: REPO, author: "contributor" }));
        // A default branch the PRs are behind: the first does not land alone on its own CI, it goes into a car.
        await world.github.mainMoves(REPO);
      } },
      { atMs: MIN, act: async (x) => { await x.github.comment(prs[0]!, "mira", `${SIM_MENTION} merge`); } },
    ],
  });
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("merge_batches").select(["id", "state", "parent_id"]).where("repo", "=", REPO));
  const cars = lower && upper ? await loadCars(db, [(lower as Car).id, (upper as { car: Car }).car.id]) : new Map<number, Car>();
  await t.close();

  assert.deepEqual([...real.unknown.keys()], []);
  assert.ok(lower && upper, "a car opened above the first car while its start failed");
  const [low, up] = [lower as Car, (upper as { car: Car; pr: number })];
  assert.deepEqual(order, ["upper-opened", "missing"], "the car above opened before the first car's tip went missing");
  assert.ok(startsAfter.includes(low.id), "the first car started again at its tip");
  assert.equal(cars.get(up.car.id)?.pr?.number, up.pr, "the car above kept its PR");
  for (const id of [low.id, up.car.id]) {
    assert.equal(cars.get(id)?.state, "merged", `car ${id} landed`);
    assert.ok(!rows.some((r) => Number(r.parent_id) === id), `no car was rebuilt from car ${id}`);
  }
  assert.ok(!rows.some((r) => r.state === "superseded"), "no car was superseded");
  assert.ok(!seen.some((s) => s !== null && (/start try [2-9]/.test(s) || s.startsWith(PUBLISH_FAILED_NOTE))), `no start try counted after the tip went missing: ${seen.join(" | ")}`);
  for (const k of prs) assert.equal(w.state.items.get(`${REPO}#${k.number}`)!.state, "merged", `#${k.number} landed`);
});

test("the fake push catches a landing on a red run and an ejected head reaching the default branch", async () => {
  const checks = async (release: boolean) => (await run({ release }, async (s, prs) => { s.github.pair(prs[0]!, prs[1]!, "semantic"); })).w.state.trainFindings.map((f) => f.check).sort();
  assert.deepEqual(await checks(false), ["a", "b"]);
  assert.deepEqual(await checks(true), ["a"], "an ejection set aside may reach the default branch");
});

test("a car held by a required check that never reports shows as a health warning that names the repo and the check", async () => {
  const t = await testDatabase("", "sqlite");
  const db = await t.open({ app: true });
  await saveSettings(db, [{ key: SETTINGS.coreV2.name, value: "1" }], "test");
  const at = START;
  const [car] = await openBurst(db, [{ repo: REPO, base: "a".repeat(40), tip: "b".repeat(40), below: null, root: "a".repeat(40), members: [{ number: 1, head: "c".repeat(40), resolved: false }] }], at, "test");
  const warned = async () => (await computeChecks(db, Date.parse(at))).filter((c) => c.id.startsWith("train-check:"));
  assert.deepEqual(await warned(), []);
  await updateCars(db, REPO, [{ id: car!.id, at, set: { summary: `${UNREPORTED_NOTE}: ci / build` } }]);
  const [w] = await warned();
  assert.equal(w?.repo, REPO);
  assert.equal(w?.state, "warn");
  assert.match(w!.text, new RegExp(`${REPO}.*"ci / build"`));
  await t.close();
});

test("a PR that fails in every car costs the clean PRs at most one rebuild, then rides alone and lands alone once fixed", async () => {
  const t = await testDatabase("", "sqlite");
  const db = await t.open({ app: true });
  const w = simWorld(db, START);
  /** What `merge queue` and the car lines said about cars that ride alone, after each pass. */
  const said: { car: number; members: number[]; alone: string }[] = [];
  const text: string[] = [];
  const pass: TrainPassRunner = async (p) => {
    const r = await runTrainPass(p);
    const train = await loadTrain(p.db, p.repo);
    for (const c of await carLines(p.db, train, p.deps.now())) if (c.alone) said.push({ car: c.id, members: c.members, alone: c.alone });
    if (train.cars.some((c) => c.alone)) text.push(await queueText(p.db, p.repo, p.deps.now()));
    return r;
  };
  const real = (await coreSimDeps(w, { train: true, trainPass: pass })) as TrainMerge;
  const prs: ItemKey[] = [];
  await runScenario(w, {
    name: "risky alone", repos: [REPO], maintainers: ["mira"], settleMs: 6 * 60 * MIN,
    steps: [
      { atMs: 0, act: async (x) => {
        await x.runners.connect("mira", { slots: 4 });
        for (let i = 0; i < 5; i++) prs.push(await x.github.openPr({ repo: REPO, author: "contributor" }));
        // The first PR fails merged with the default branch, so in every car, until its CI fix; its own head still passes alone.
        sim(x).github.failsWithMain(prs[0]!, [{ id: "test app::with_main", check: SIM_CHECK }]);
        // The car's triage runs on its last PR and finds no cause there: the culprit read decides, as for a car with no triage.
        for (const k of prs.slice(1)) sim(x).runners.script(k, "ci-fix", Array.from({ length: 6 }, () => ({ outcome: "nothing-to-do" as const, summary: "Nothing to change in this PR.", notThePrs: true })));
        await sim(x).github.mainMoves(REPO);
      } },
      { atMs: MIN, act: async (x) => { for (const k of prs) await x.github.comment(k, "mira", `${SIM_MENTION} merge`); } },
    ],
  });
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("merge_batch_prs as bp").innerJoin("merge_batches as b", "b.id", "bp.batch_id")
    .select(["bp.number", "bp.head_oid", "b.id", "b.state", "b.alone"]).where("b.repo", "=", REPO).orderBy("b.id"));
  const members = new Map<number, number>();
  for (const r of rows) members.set(Number(r.id), (members.get(Number(r.id)) ?? 0) + 1);
  const carsOf = (n: number) => rows.filter((r) => Number(r.number) === n);
  await t.close();

  assert.deepEqual([...real.unknown.keys()].filter((k) => k.startsWith("git")), [], "every git command of the pass has an answer");
  const [bad, ...clean] = prs.map((k) => k.number) as [number, ...number[]];
  for (const k of prs) assert.equal(w.state.items.get(`${REPO}#${k.number}`)!.state, "merged", `#${k.number} landed`);
  for (const n of clean) assert.ok(carsOf(n).length <= 2, `#${n} was built once and rebuilt at most once (${carsOf(n).length} cars)`);
  const badCars = carsOf(bad);
  const firstHead = badCars[0]!.head_oid;
  const later = badCars.filter((r) => r.head_oid !== firstHead);
  assert.ok(later.length > 0, "the bad PR came back at a fixing head");
  for (const r of later) {
    assert.equal(members.get(Number(r.id)), 1, `car ${r.id} of the fixed head holds the bad PR alone`);
    assert.match(r.alone ?? "", /failed in car/, "the car names why it rides alone");
  }
  assert.equal(later.at(-1)!.state, "merged", "the bad PR landed alone once fixed");
  assert.ok(said.some((c) => c.members.length === 1 && c.members[0] === bad && /failed in car/.test(c.alone)), "the car lines name the reason");
  assert.ok(text.some((x) => x.includes("rides alone: ") && /failed in car/.test(x)), "`merge queue` names the reason");
});

test("a red car of two in a slow triage moves to the top: the PRs above it land before the triage ends, and the culprit is ejected", async () => {
  const t = await testDatabase("", "sqlite");
  const db = await t.open({ app: true });
  const w = simWorld(db, START);
  const real = (await coreSimDeps(w, { train: true, trainPass: runTrainPass })) as TrainMerge;
  const prs: ItemKey[] = [];
  await runScenario(w, {
    name: "moved red car", repos: [REPO], maintainers: ["mira"], settleMs: 6 * 60 * MIN,
    steps: [
      { atMs: 0, act: async (x) => {
        const s = sim(x);
        await x.runners.connect("mira", { slots: 4 });
        for (let i = 0; i < 4; i++) prs.push(await x.github.openPr({ repo: REPO, author: "contributor" }));
        // #1 and #2 fail only together, and nothing in the log names either; their car's triage, on #2, outlasts its wait.
        s.github.pair(prs[0]!, prs[1]!, "semantic");
        x.runners.script(prs[1]!, "ci-fix", [{ minutes: 90 }]);
        // A default branch the PRs are behind: none lands alone on its own CI.
        await s.github.mainMoves(REPO);
      } },
      { atMs: MIN, act: async (x) => { for (const k of prs.slice(0, 2)) await x.github.comment(k, "mira", `${SIM_MENTION} merge`); } },
      // Approved once the car of #1 and #2 runs: they go into a car above it.
      { atMs: 13 * MIN, act: async (x) => { for (const k of prs.slice(2)) await x.github.comment(k, "mira", `${SIM_MENTION} merge`); } },
    ],
  });
  const q = w.state.q;
  const merges = await q.all(q.k.selectFrom("main.merges").select(["number", "head_oid", "at"]).where("repo", "=", REPO).where("outcome", "=", "merged").orderBy("at"));
  const landedAt = (k: ItemKey): string | undefined => merges.find((m) => m.number === k.number)?.at;
  const triage = await q.get(q.k.selectFrom("main.tasks").select(["id", "ended_at"]).where("repo", "=", REPO).where("number", "=", prs[1]!.number).where("kind", "=", "ci-fix").orderBy("id"));
  const moved = await q.all(q.k.selectFrom("merge_batches").select(["id", "parent_id"]).where("repo", "=", REPO).where("moved", "=", 1));
  const ejections = await q.all(q.k.selectFrom("merge_ejections").select(["number", "head", "batch_id"]).where("repo", "=", REPO));
  await t.close();

  assert.deepEqual([...real.unknown.keys()], []);
  assert.deepEqual(w.state.trainFindings, []);
  assert.equal(moved.length, 1, "the red car moved to the top once");
  assert.ok(triage?.ended_at, "the triage ended");
  for (const k of prs.slice(2)) {
    const at = landedAt(k);
    assert.ok(at && at < triage.ended_at!, `#${k.number} landed at ${at}, before the triage ended at ${triage.ended_at}`);
  }
  const out = ejections.find((e) => e.number === prs[1]!.number && e.batch_id === moved[0]!.id);
  assert.ok(out, "the culprit is ejected from the moved car");
  assert.ok(!merges.some((m) => m.number === prs[1]!.number && m.head_oid === out.head), "the culprit never lands at the head it was ejected at");
  assert.ok(landedAt(prs[0]!), "its partner lands");
});
