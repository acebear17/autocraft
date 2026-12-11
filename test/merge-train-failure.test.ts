// Failure handling of the merge train (src/merge/train/failure.ts): a culprit leaves the train for good, a known flake is rerun only
// once, a K-split keeps the culprit in its first failing part, an ejection that did not remove the failure sends the PR back, and a
// car whose log names no PR goes to the model triage, whose verdict the train acts on while the cars above it are paused.
// The car CI is faked; the cars, ejections and events are real rows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadCars, loadEjections, loadTrain, openBurst, recordEjections, updateCars } from "../src/data/merge/train.ts";
import { insertTask, moveTask } from "../src/data/task/index.ts";
import { addCarFix, carFixesAt } from "../src/data/landing/index.ts";
import type { Db } from "../src/db/index.ts";
import type { FailingTest } from "../src/item/contract.ts";
import type { BatchGit } from "../src/merge/batch-git.ts";
import type { MergeEvent } from "../src/merge/train/events.ts";
import { recordFlakes } from "../src/data/merge/flakes.ts";
import { applyVerdict, decideFailure, handleFailures, rebuildWithTriageFix, splitParts, waitsForTriage, type RedFacts, type StartInput } from "../src/merge/train/failure.ts";
import { rebuildFrom } from "../src/merge/train/outside.ts";
import { repinFailed } from "../src/merge/train/pass.ts";
import { repinFailedText } from "../src/merge/train/repin.ts";
import { insertQuestion } from "../src/data/item/index.ts";
import type { Car, CarCi, CarCiReading, CarMember, Params, PassCtx, RerunStart, Waiting } from "../src/merge/train/types.ts";
import { CAR_FIX_NOTE, PAUSED_NOTE } from "../src/merge/train/ci.ts";
import type { CulpritCalls } from "../src/merge/train/culprit.ts";
import { parseCulpritReply, type CulpritAsk } from "../src/merge/train/culprit-ask.ts";
import type { CarTriage } from "../src/task/contract.ts";
import { loadOwners } from "../src/owners.ts";
import { testDatabase } from "./test-db.ts";

const REPO = "app";
const AT = "2026-12-01T10:00:00.000Z";
const LATER = "2026-12-01T10:20:00.000Z";
const PARAMS: Params = { repo: REPO, ciMs: 3_600_000, quietMs: 120_000, holdMs: 600_000, runs: 4, paceMs: 900_000, beta: 1, layer: 8, rate: 0.1 };

const member = (n: number): CarMember => ({ number: n, head: `head${n}`, resolved: false });
const waiting = (n: number): Waiting => ({ item: { repo: REPO, number: n }, head: `head${n}`, approver: null, queuedAt: AT, rank: {} as Waiting["rank"], redMain: null, resolution: null });
const failed = (at = AT): CarCiReading => ({ state: "failed", runs: [{ runId: 7, workflow: "ci", createdAt: AT, startedAt: AT, completedAt: at, conclusion: "failure", cancelled: false }], first: { runId: 7, job: "test", at }, at, ended: true });

type World = { ctx: PassCtx; events: MergeEvent[]; started: StartInput[]; reran: number[][]; failing: Map<string, FailingTest[]>; cancelled: number[] };

/** A pass context over `db` with a faked car CI; `start` opens the rebuilt cars as real rows, one car per layer. */
function worldOf(db: Db, queue: Waiting[]): World {
  const events: MergeEvent[] = [];
  const started: StartInput[] = [];
  const reran: number[][] = [];
  const failing = new Map<string, FailingTest[]>();
  const cancelled: number[] = [];
  const ci = {
    failing: async (car: Car) => failing.get(car.tip) ?? [],
    rerunFailed: async (_car: Car, ids: readonly number[]) => { reran.push([...ids]); return "started" as const; },
    cancel: async (car: Car) => { cancelled.push(car.id); return true; },
    close: async () => {},
    start: async () => ({ ok: true, pr: { number: 900, url: "https://example.test/pr/900" }, fork: `org/${REPO}`, at: LATER }),
  } as unknown as CarCi;
  const git = { git: async () => ({ code: 1, stdout: "", stderr: "" }), keepCar: async () => {} } as unknown as BatchGit;
  const ctx: PassCtx = {
    db, repo: REPO, ci, git, params: PARAMS, queue, now: new Date(LATER), dryRun: false,
    deps: { exec: async () => ({ code: 1, stdout: "", stderr: "" }), querier: {} as PassCtx["deps"]["querier"], now: () => new Date(LATER), root: "", mainHead: async () => null },
    emit: async (e) => { events.push(e); },
    log: () => {},
  };
  return { ctx, events, started, reran, failing, cancelled };
}

/** A split's parts, recorded and opened as real rows, one car per part. */
const startInto = (w: World) => async (ctx: PassCtx, input: StartInput): Promise<Car[]> => {
  w.started.push(input);
  return openBurst(ctx.db, input.layers.map((l, i) => ({
    repo: REPO, base: input.base, tip: `part${i}`, below: input.below?.id ?? null, root: input.root, members: l.map((p) => ({ ...p, resolved: false })), splitOf: input.splitOf,
  })), ctx.now.toISOString(), "test");
};

/** The rebuild after an ejection with a car builder that merges every PR cleanly. */
const REBUILD = {
  who: { name: "bot", email: "bot@example.test" },
  build: async (_git: BatchGit, i: { base: string; prs: readonly { number: number; head: string }[] }) => ({
    tip: `${i.base}+${i.prs.map((p) => p.number).join("+")}`, merged: i.prs.map((p) => ({ ...p, commit: `m${p.number}`, resolved: false })), unresolved: [], later: [],
  }),
};

/** A migrated database; closing it drops it. */
async function migrated(): Promise<Db> {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  return Object.assign(db, { close: () => t.close() });
}

const noFacts = (over: Partial<RedFacts> = {}): RedFacts => ({ failing: [{ id: "test a", check: "ci" }], knownFlake: false, culprits: "none", belowRunning: false, wrong: [], above: [], ...over });

test("a culprit is ejected and never lands: it leaves the car and the cars above, and the rebuild leaves it out", async () => {
  const db = await migrated();
  try {
    const [red, above] = await openBurst(db, [
      { repo: REPO, base: "main1", tip: "tipA", below: null, root: "main1", members: [member(1), member(2)], state: "open" },
      { repo: REPO, base: "tipA", tip: "tipB", below: null, root: "main1", members: [member(3)], state: "open" },
    ], AT, "test");
    // #2 is still in the queue snapshot when the pass ejects it.
    const w = worldOf(db, [waiting(1), waiting(2), waiting(3)]);
    const train = await loadTrain(db, REPO);
    const facts = noFacts({ culprits: [{ number: 2, head: "head2", car: red!.id, source: "trace", reason: "the error at src/a.rs:3 is in its commit" }] });
    const verdict = decideFailure(red!, failed(), facts, PARAMS);
    assert.equal(verdict.kind, "eject");
    const after = await applyVerdict(w.ctx, train, red!, failed(), facts, verdict, { start: startInto(w), rebuild: REBUILD });

    assert.ok(w.events.some((e) => e.kind === "ejected" && e.item.number === 2));
    assert.ok(!w.events.some((e) => e.kind === "left-car" && e.item.number === 2), "the culprit is not sent back to the queue");
    const inCars = after.cars.flatMap((c) => c.members.map((m) => m.number));
    assert.ok(!inCars.includes(2), "the culprit is in no car that can land");
    assert.ok(![red!.id, above!.id].some((id) => after.cars.some((c) => c.id === id)), "the red car and the car above it ended");
    for (const n of [1, 3]) assert.ok(inCars.includes(n), `#${n} is rebuilt`);
    const rows = await loadEjections(db, REPO);
    assert.deepEqual(rows.map((r) => [r.number, r.outcome]), [[2, null]]);
  } finally {
    await db.close();
  }
});

test("a rerun asks only for the runs that did not pass: GitHub refuses a rerun of a skipped run", async () => {
  const db = await migrated();
  try {
    const [car] = await openBurst(db, [{ repo: REPO, base: "main1", tip: "tipA", below: null, root: "main1", members: [member(1)], state: "open" }], AT, "test");
    const run = (runId: number, conclusion: string) => ({ runId, workflow: `w${runId}`, createdAt: AT, startedAt: AT, completedAt: AT, conclusion, cancelled: false });
    const reading: CarCiReading = { ...failed(), runs: [run(7, "failure"), run(8, "skipped"), run(9, "success")] };
    const verdict = decideFailure(car!, reading, noFacts({ knownFlake: true }), PARAMS);
    assert.ok(verdict.kind === "rerun", `decided ${verdict.kind}`);
    assert.ok(verdict.runIds.includes(7), "the failed run is rerun");
    assert.ok(!verdict.runIds.includes(8) && !verdict.runIds.includes(9), "the skipped and the passed run are not");
  } finally {
    await db.close();
  }
});

test("a known flake reruns the failed jobs once, and a second failure after the rerun is not rerun again", async () => {
  const db = await migrated();
  try {
    const [car] = await openBurst(db, [{ repo: REPO, base: "main1", tip: "tipA", below: null, root: "main1", members: [member(1), member(2)], state: "open" }], AT, "test");
    const w = worldOf(db, [waiting(1), waiting(2)]);
    const facts = noFacts({ knownFlake: true });
    const first = decideFailure(car!, failed(), facts, PARAMS);
    assert.equal(first.kind, "rerun");
    const after = await applyVerdict(w.ctx, await loadTrain(db, REPO), car!, failed(), facts, first, { start: startInto(w) });
    assert.equal(w.reran.length, 1);
    const rerun = after.cars.find((c) => c.id === car!.id)!;
    // The old failure is the rerun's to replace: the car waits; a failure after the rerun gets no second rerun.
    assert.equal(decideFailure(rerun, failed(AT), facts, PARAMS).kind, "wait");
    const again = decideFailure(rerun, failed("2026-12-01T10:40:00.000Z"), facts, PARAMS);
    assert.notEqual(again.kind, "rerun");
  } finally {
    await db.close();
  }
});

test("a K-split keeps the culprit in the first failing part, and the parts below it hold no culprit", () => {
  for (let n = 2; n <= 12; n++) {
    const members = Array.from({ length: n }, (_, i) => member(i + 1));
    for (const k of [2, 3, 4]) {
      const parts = splitParts(members, k);
      assert.ok(parts.length <= k && parts.length >= Math.min(2, n));
      assert.deepEqual(parts.flat().map((m) => m.number), members.map((m) => m.number), "every member once, in order");
      for (const culprit of members) {
        // Stacked parts: part j holds every part up to it, so it fails when the culprit is at or below it.
        const firstFailing = parts.findIndex((_, j) => parts.slice(0, j + 1).flat().some((m) => m.number === culprit.number));
        assert.ok(parts[firstFailing]!.some((m) => m.number === culprit.number));
      }
    }
  }
  const car = { members: [member(1), member(2), member(3), member(4), member(5)], ciReruns: 0, ciRerunAt: null } as unknown as Car;
  const v = decideFailure(car, failed(), noFacts(), PARAMS);
  assert.equal(v.kind, "split");
});

test("an ejection that did not remove the failure sends the PR back to the queue and the rebuilt car splits", async () => {
  const db = await migrated();
  try {
    const [parent] = await openBurst(db, [{ repo: REPO, base: "main1", tip: "tipP", below: null, root: "main1", members: [member(1), member(2), member(3)], state: "open" }], AT, "test");
    await updateCars(db, REPO, [{ id: parent!.id, at: AT, set: { state: "failed" } }]);
    await recordEjections(db, [{ repo: REPO, number: 2, head: "head2", car: parent!.id, at: AT, source: "model", reason: "named by the model" }]);
    const [rebuilt] = await openBurst(db, [{ repo: REPO, base: "main1", tip: "tipC", below: null, root: "main1", members: [member(1), member(3)], parentId: parent!.id, state: "open" }], AT, "test");
    const w = worldOf(db, [waiting(1), waiting(3)]);
    w.failing.set("tipP", [{ id: "test a", check: "ci" }]);
    w.failing.set("tipC", [{ id: "test a", check: "ci" }]);

    await handleFailures(w.ctx, await loadTrain(db, REPO), new Map([[rebuilt!.id, failed()]]), { culprit: null, start: startInto(w), newFailuresOf: (ctx, _t, car) => ctx.ci.failing(car) });

    assert.ok(w.events.some((e) => e.kind === "left-car" && e.item.number === 2), "the ejected PR goes back to the queue");
    assert.deepEqual((await loadEjections(db, REPO)).map((r) => [r.number, r.outcome]), [[2, "wrong"]]);
    assert.ok(w.started.some((s) => s.splitOf === rebuilt!.id), "the rebuilt car is handled as having no culprit");
  } finally {
    await db.close();
  }
});

test("a car whose repin failed is rebuilt without the PRs that moved the pins, and a second failure for the same target asks on one of them", async () => {
  const db = await migrated();
  try {
    const plan = { targets: [{ ecosystem: "cargo", upstream: "libs", slug: "acme/libs", commit: "c".repeat(40), crates: ["libs"] }], movers: [1, 2] };
    for (const failures of [1, 2]) {
      const [car] = await openBurst(db, [{ repo: REPO, base: "main1", tip: `tip${failures}`, below: null, root: "main1", members: [member(1), member(2), member(3)], state: "checking" }], AT, "test");
      const w = worldOf(db, [waiting(1), waiting(2), waiting(3)]);
      const after = await repinFailed(w.ctx, await loadTrain(db, REPO), 0, car!, { kind: "failed", why: "its lockfile rebuild failed", plan, failures }, REBUILD);
      assert.deepEqual(after.cars.flatMap((c) => c.members.map((m) => m.number)), [3], "the car is rebuilt with the PR that moved no pin");
      for (const n of [1, 2]) {
        const left = w.events.find((e) => e.kind === "left-car" && e.item.number === n);
        assert.ok(left?.kind === "left-car" && left.reason.includes("its lockfile rebuild failed"), `#${n} goes back to the queue with the reason`);
      }
      const asked = w.events.filter((e) => e.kind === "refused" && e.repin);
      assert.deepEqual(asked.map((e) => e.item.number), failures >= 2 ? [1] : [], failures >= 2 ? "the second failure asks once" : "the first failure asks nothing");
      await updateCars(db, REPO, after.cars.map((c) => ({ id: c.id, at: LATER, set: { state: "superseded" } })));
    }
    await insertQuestion(db, {
      item: { repo: REPO, number: 1 }, kind: "cannot", text: "repin", recommendation: [], options: [],
      cause: { kind: "cannot", head: "head1", rule: "repin-failed", detail: repinFailedText(plan, "its lockfile rebuild failed") }, taskId: null, askedAt: AT, inbox: [],
    });
    const [car] = await openBurst(db, [{ repo: REPO, base: "main1", tip: "tip3", below: null, root: "main1", members: [member(2), member(3)], state: "checking" }], AT, "test");
    const w = worldOf(db, [waiting(2), waiting(3)]);
    const after = await repinFailed(w.ctx, await loadTrain(db, REPO), 0, car!, { kind: "failed", why: "its lockfile rebuild failed", plan, failures: 3 }, REBUILD);
    assert.ok(!w.events.some((e) => e.kind === "refused"), "while a question about the upstream is open, no other PR is asked");
    assert.ok(w.events.some((e) => e.kind === "left-car" && e.item.number === 2), "the PR that moved the pin still leaves the car");
    assert.deepEqual(after.cars.flatMap((c) => c.members.map((m) => m.number)), [3], "and the rest of the car goes on without waiting for the answer");
  } finally {
    await db.close();
  }
});

test("a failure every car shares, whose job passed on the commit the cars are built on, is the cars' own and waits for no main CI", async () => {
  const db = await migrated();
  try {
    const [low, high] = await openBurst(db, [
      { repo: REPO, base: "main1", tip: "tipA", below: null, root: "main1", members: [member(1)], state: "open" },
      { repo: REPO, base: "tipA", tip: "tipB", below: null, root: "main1", members: [member(2)], state: "open" },
    ], AT, "test");
    loadOwners(() => ({ rows: [{ name: REPO, owner: "acme" }], home: null }));
    const w = worldOf(db, [waiting(1), waiting(2)]);
    // The log names no test, and the default branch commit ran the job on two runner labels, one still going.
    w.failing.set("tipA", [{ id: "check:gate / lint (ubuntu-24.04)", check: "gate / lint (ubuntu-24.04)" }]);
    w.failing.set("tipB", [{ id: "check:gate / lint (ubuntu-24.04)", check: "gate / lint (ubuntu-24.04)" }]);
    const rootChecks = [
      { name: "gate / lint (ubuntu-24.04)", status: "completed", conclusion: "success" },
      { name: "gate / lint (main-runners)", status: "in_progress", conclusion: null },
    ];
    w.ctx.deps.exec = async (_cmd: string, args: readonly string[]) => (args.some((a) => a.includes("acme/app/commits/main1/check-runs"))
      ? { code: 0, stdout: rootChecks.map((c) => JSON.stringify(c)).join("\n"), stderr: "" }
      : { code: 1, stdout: "", stderr: "" });
    const readings = new Map([[low!.id, failed()], [high!.id, failed()]]);
    const newFailuresOf = async (_ctx: PassCtx, _train: unknown, car: Car): Promise<FailingTest[]> => w.failing.get(car.tip) ?? [];
    await handleFailures(w.ctx, await loadTrain(db, REPO), readings, { culprit: null, start: startInto(w), rebuild: REBUILD, newFailuresOf });
    // The lowest car is handled as its own failure (a car of one reruns once), not sent to wait for the default branch's CI.
    assert.equal(w.reran.length, 1);
    assert.doesNotMatch((await loadTrain(db, REPO)).cars.find((c) => c.id === low!.id)?.summary ?? "", /outside the car/);
  } finally {
    await db.close();
  }
});

/**
 * A red car of #1 and #2 under a running car of #3, whose log names no PR; the core is faked as the reducer applies the triage ask
 * (it starts the ci-fix of the car on the last PR). `end` ends the triage task. The red car is one moved to the top before
 * (`moved`, the default), which pauses the cars above it while its triage runs; `waiting` are PRs queued in no car.
 */
async function triageWorld(dbs: Db[], tag: string, o: { moved?: boolean; waiting?: number[]; runs?: number } = {}) {
  const db = await migrated();
  dbs.push(db);
  loadOwners(() => ({ rows: [{ name: REPO, owner: "acme" }], home: null }));
  const m = (n: number): CarMember => ({ ...member(n), head: `head${n}${tag}` });
  const q = (n: number): Waiting => ({ ...waiting(n), head: `head${n}${tag}` });
  const [red, above] = await openBurst(db, [
    { repo: REPO, base: "main1", tip: `tip${tag}`, below: null, root: "main1", members: [m(1), m(2)], state: "open", moved: o.moved ?? true, firstFailedAt: AT, failedJob: "docs" },
    { repo: REPO, base: `tip${tag}`, tip: `top${tag}`, below: null, root: "main1", members: [m(3)], state: "open" },
  ], AT, "test");
  const w = worldOf(db, [q(1), q(2), q(3), ...(o.waiting ?? []).map(q)]);
  if (o.runs !== undefined) w.ctx.params = { ...PARAMS, runs: o.runs };
  w.failing.set(red!.tip, [{ id: "check:docs", check: "docs" }]);
  // The commit before a tip's last merge.
  w.ctx.git = { ...w.ctx.git, git: async (args: string[]) => (args[0] === "rev-parse" ? { code: 0, stdout: `${args.at(-1)!.replace(/\^1$/, "")}~before\n`, stderr: "" } : { code: 1, stdout: "", stderr: "" }) } as unknown as BatchGit;
  const tasks: number[] = [];
  w.ctx.emit = async (e) => {
    w.events.push(e);
    if (e.kind !== "needs-car-fix") return;
    const t = await insertTask(db, { item: e.item, kind: "ci-fix", scope: null, pushes: true, instruction: null, trigger: { carFix: { car: e.car, tip: e.tip, base: e.base, prs: e.prs } }, requestedBy: null, headAtStart: e.head }, LATER);
    tasks.push(t.id);
  };
  const asked: number[] = [];
  const culprit = { ask: async () => { asked.push(1); return 1; }, read: async () => ({ state: "waiting" as const }) };
  // A log the trace names no PR in, which the culprit call could read.
  const readLog = async (_c: PassCtx, c: Car) => ({ head: c.tip, checks: [{ name: "docs", conclusion: "failure", runId: 7, steps: [{ job: "docs", step: "build", tail: "docs/scorecard.md is stale" }] }] });
  const opts = { culprit, readLog, start: startInto(w), rebuild: REBUILD, newFailuresOf: async (_c: PassCtx, _t: unknown, c: Car) => w.failing.get(c.tip) ?? [] };
  const running: CarCiReading = { state: "pending", runs: [], first: null, at: LATER, ended: false };
  await handleFailures(w.ctx, await loadTrain(db, REPO), new Map([[red!.id, failed()], [above!.id, running]]), opts);
  const end = (outcome: "pushed" | "nothing-to-do", carTriage: CarTriage) =>
    moveTask(db, tasks[0]!, ["queued"], { state: "done", at: LATER, outcome, result: { summary: carTriage.why, carTriage } });
  return { db, red: red!, above: above!, w, tasks, o: opts, asked, end };
}

test("a red car whose log names no PR goes to the triage at once and pauses the cars above; a clear fix rebuilds it with no ejection, culprits are ejected with no culprit call", async () => {
  const dbs: Db[] = [];
  try {
    const fixed = await triageWorld(dbs, "a");
    const ask = fixed.w.events.find((e) => e.kind === "needs-car-fix");
    assert.ok(ask && ask.item.number === 2 && ask.base === `${fixed.red.tip}~before` && ask.prs.join() === "1,2", "the car's last PR gets the triage, with the car's PRs");
    assert.deepEqual(fixed.w.cancelled, [fixed.above.id], "the car above has its CI cancelled at once");
    assert.match((await loadCars(fixed.db, [fixed.above.id])).get(fixed.above.id)?.summary ?? "", new RegExp(PAUSED_NOTE));
    await fixed.end("pushed", { verdict: "fix", culprits: [], why: "the scorecard was stale", ran: "make docs: passed" });
    const after = await handleFailures(fixed.w.ctx, await loadTrain(fixed.db, REPO), new Map([[fixed.red.id, failed()], [fixed.above.id, failed()]]), fixed.o);
    assert.ok(after.train.cars.some((c) => c.parentId === fixed.red.id) && after.train.cars.some((c) => c.parentId === fixed.above.id), "the car and the car above are rebuilt with the fix");
    assert.ok(!fixed.w.events.some((e) => e.kind === "ejected") && !fixed.w.started.length && !fixed.asked.length, "nobody is ejected, nothing split, no culprit call");

    const blamed = await triageWorld(dbs, "b");
    await blamed.end("nothing-to-do", { verdict: "culprits", culprits: [1], why: "#1 breaks the docs build", ran: null });
    await handleFailures(blamed.w.ctx, await loadTrain(blamed.db, REPO), new Map([[blamed.red.id, failed()], [blamed.above.id, failed()]]), blamed.o);
    const out = blamed.w.events.find((e) => e.kind === "ejected");
    assert.ok(out && out.item.number === 1 && out.source === "triage", "the triage's culprit is ejected");
    assert.equal(blamed.asked.length, 0, "the culprit call is not asked once the triage answered");

    // A triage still running when the wait ends is cancelled, and the car goes on as a red car with no triage: the culprit call.
    const late = await triageWorld(dbs, "c");
    late.w.ctx.now = new Date(Date.parse(LATER) + 3 * PARAMS.ciMs);
    await handleFailures(late.w.ctx, await loadTrain(late.db, REPO), new Map([[late.red.id, failed()], [late.above.id, failed()]]), late.o);
    assert.ok(late.w.events.some((e) => e.kind === "car-fix-ended" && e.car === late.red.id), "the running triage is cancelled");
    assert.equal(late.asked.length, 1, "the culprit call decides instead");
    assert.ok((await loadTrain(late.db, REPO)).cars.some((c) => c.parentId === late.above.id), "the paused car runs again once the wait ran out, though the red car still reads red");
  } finally {
    for (const db of dbs) await db.close();
  }
});

test("a car whose runs could not be cancelled does not say they are cancelled", async () => {
  const db = await migrated();
  try {
    const [car] = await openBurst(db, [{ repo: REPO, base: "main1", tip: "tipA", below: null, root: "main1", members: [member(1)], state: "open" }], AT, "test");
    const w = worldOf(db, [waiting(1)]);
    w.ctx.ci.cancel = async () => false;
    const going: CarCiReading = { ...failed(), runs: [...failed().runs, { runId: 8, workflow: "lint", createdAt: AT, startedAt: AT, completedAt: null, conclusion: null, cancelled: false }] };
    const verdict = decideFailure(car!, going, noFacts(), PARAMS);
    await applyVerdict(w.ctx, await loadTrain(db, REPO), car!, going, noFacts(), verdict);
    const summary = (await loadCars(db, [car!.id])).get(car!.id)!.summary ?? "";
    assert.match(summary, /could not be cancelled/);
    assert.doesNotMatch(summary, /are cancelled/);
    assert.deepEqual(w.reran, [], "no rerun while its runs go on");
  } finally {
    await db.close();
  }
});

test("cars paused for a red car's triage run again as soon as it judges a flake, and the flaky car is rerun", async () => {
  const dbs: Db[] = [];
  try {
    const t = await triageWorld(dbs, "d");
    await t.end("nothing-to-do", { verdict: "flake", culprits: [], why: "the runner ran out of disk", ran: null });
    await handleFailures(t.w.ctx, await loadTrain(t.db, REPO), new Map([[t.red.id, failed()], [t.above.id, failed()]]), t.o);
    assert.equal(t.w.reran.length, 1, "the red car's failed jobs are rerun once");
    const after = await loadTrain(t.db, REPO);
    const back = after.cars.find((c) => c.parentId === t.above.id);
    assert.ok(back && back.base === t.red.tip && after.cars.some((c) => c.id === t.red.id), "the paused car is rebuilt on the red car, which stays");
  } finally {
    for (const db of dbs) await db.close();
  }
});

test("a rerun of a car whose runs still go cancels them first and reruns only in a later pass, once they ended", async () => {
  const db = await migrated();
  try {
    const [car] = await openBurst(db, [{ repo: REPO, base: "main1", tip: "tipA", below: null, root: "main1", members: [member(1)], state: "open" }], AT, "test");
    const w = worldOf(db, [waiting(1)]);
    const going: CarCiReading = { ...failed(), runs: [...failed().runs, { runId: 8, workflow: "lint", createdAt: AT, startedAt: AT, completedAt: null, conclusion: null, cancelled: false }] };
    const verdict = decideFailure(car!, going, noFacts(), PARAMS);
    assert.equal(verdict.kind, "rerun");
    const after = await applyVerdict(w.ctx, await loadTrain(db, REPO), car!, going, noFacts(), verdict);
    assert.deepEqual(w.cancelled, [car!.id], "the runs still going are cancelled");
    assert.deepEqual(w.reran, [], "no rerun while the cancel goes through");
    const still = after.cars.find((c) => c.id === car!.id)!;
    assert.equal(still.ciReruns, 0, "the rerun is not used up");
    const ended: CarCiReading = { ...going, runs: going.runs.map((r) => ({ ...r, completedAt: r.completedAt ?? LATER, cancelled: r.completedAt === null })) };
    const next = decideFailure(still, ended, noFacts(), PARAMS);
    assert.equal(next.kind, "rerun");
    await applyVerdict(w.ctx, after, still, ended, noFacts(), next);
    assert.equal(w.reran.length, 1, "the next pass reruns them");
  } finally {
    await db.close();
  }
});

test("a red car with a paused member asks no rerun, which could count as used, until the pause lifts", async () => {
  const db = await migrated();
  try {
    const [car] = await openBurst(db, [{ repo: REPO, base: "main1", tip: "tipA", below: null, root: "main1", members: [member(1), member(2)], state: "open" }], AT, "test");
    const w = worldOf(db, [waiting(2)]);
    const facts = noFacts({ knownFlake: true });
    const verdict = decideFailure(car!, failed(), facts, PARAMS);
    const held = await applyVerdict({ ...w.ctx, paused: new Map([[1, "head1"]]) }, await loadTrain(db, REPO), car!, failed(), facts, verdict, { start: startInto(w) });
    assert.deepEqual(w.reran, [], "no rerun is asked while the pause holds");
    assert.equal(held.cars.find((c) => c.id === car!.id)?.ciReruns, 0, "the rerun is not used up");
    await applyVerdict({ ...w.ctx, queue: [waiting(1), waiting(2)] }, held, car!, failed(), facts, verdict, { start: startInto(w) });
    assert.equal(w.reran.length, 1, "the failed jobs are rerun once the pause lifted");
  } finally {
    await db.close();
  }
});

/** A red car of one (#2) on a car of #1, under a car of #3; the car below has a reading, so the red car's failure is read. */
async function aloneWorld(db: Db, failing: FailingTest[], log: string | null, rerun: RerunStart = "started") {
  const [below, red, above] = await openBurst(db, [
    { repo: REPO, base: "main1", tip: "tipA", below: null, root: "main1", members: [member(1)], state: "open" },
    { repo: REPO, base: "tipA", tip: "tipB", below: null, root: "main1", members: [member(2)], state: "open" },
    { repo: REPO, base: "tipB", tip: "tipC", below: null, root: "main1", members: [member(3)], state: "open" },
  ], AT, "test");
  loadOwners(() => ({ rows: [{ name: REPO, owner: "acme" }], home: null }));
  const w = worldOf(db, [waiting(1), waiting(2), waiting(3)]);
  w.ctx.ci = { ...w.ctx.ci, rerunFailed: async (_car: Car, ids: readonly number[]) => { w.reran.push([...ids]); return rerun; } };
  // The car above fails the same way, which is nothing new against the car below it.
  w.failing.set("tipB", failing);
  // #2 adds the test file the panic names; blame is not available, so the trace goes by the file only it changed.
  w.ctx.git = { ...w.ctx.git, git: async (args: string[]) => (args[0] === "diff" && args.includes("--name-only") && args.some((a) => a.endsWith("head2"))
    ? { code: 0, stdout: "crates/paint/src/dissolve_tests.rs\n", stderr: "" } : { code: 1, stdout: "", stderr: "" }) } as unknown as BatchGit;
  const asked: number[] = [];
  const culprit = { ask: async () => { asked.push(1); return 1; }, read: async () => ({ state: "waiting" as const }) };
  const readLog = async (_c: PassCtx, c: Car) => (log === null ? null : { head: c.tip, checks: [{ name: "gate / test 4/4", conclusion: "failure", runId: 7, steps: [{ job: "test", step: "test", tail: log }] }] });
  const green: CarCiReading = { state: "green", runs: [], first: null, at: LATER, ended: true };
  const out = await handleFailures(w.ctx, await loadTrain(db, REPO), new Map([[below!.id, green], [red!.id, failed()], [above!.id, failed()]]),
    { culprit, readLog, start: startInto(w), rebuild: REBUILD, newFailuresOf: async (_c, _t, c) => w.failing.get(c.tip) ?? [] });
  return { below: below!, red: red!, w, asked, out };
}

test("a red car of one whose failure traces to its PR ejects it at once, with no triage, model read or rerun", async () => {
  const db = await migrated();
  try {
    const failing = [{ id: "cmd::dissolve_tests::keeps_blending", check: "gate / test 4/4" }];
    const t = await aloneWorld(db, failing, "thread 'cmd::dissolve_tests::keeps_blending' (5771) panicked at crates/paint/src/dissolve_tests.rs:112:5:\n");
    const ejected = t.w.events.find((e) => e.kind === "ejected");
    assert.ok(ejected && ejected.item.number === 2 && ejected.source === "trace", "the car's one PR is ejected by the trace");
    assert.ok(!t.w.events.some((e) => e.kind === "needs-car-fix") && !t.asked.length && !t.w.reran.length, "no triage, model read or rerun holds the train");
    assert.ok(t.out.train.cars.some((c) => c.id === t.below.id), "the car below runs on");
    assert.ok(t.out.train.cars.some((c) => c.members.some((m) => m.number === 3) && c.parentId === t.red.id), "the car above is rebuilt without it at once");
  } finally {
    await db.close();
  }
});

test("a red car of one whose failure names no place (a job that timed out) reruns its failed jobs before its PR is ejected", async () => {
  const db = await migrated();
  try {
    const t = await aloneWorld(db, [{ id: "check:gate / test 4/4", check: "gate / test 4/4" }], null);
    assert.equal(t.w.reran.length, 1, "the failed jobs are rerun once");
    assert.ok(!t.w.events.some((e) => e.kind === "ejected" || e.kind === "needs-car-fix") && !t.asked.length, "nobody is ejected and no model is asked");
  } finally {
    await db.close();
  }
  // A rerun that cannot start is the rerun used: the car's one PR is ejected in the same pass instead of the rerun being asked forever.
  const db2 = await migrated();
  try {
    const t = await aloneWorld(db2, [{ id: "check:gate / test 4/4", check: "gate / test 4/4" }], null, "used");
    const ejected = t.w.events.find((e) => e.kind === "ejected");
    assert.ok(ejected && ejected.item.number === 2, "the car's one PR is ejected");
    assert.equal(t.w.reran.length, 1, "the rerun is not asked again");
  } finally {
    await db2.close();
  }
});

test("after an ejection the cars above are packed with the waiting PRs as fresh PRs, not rebuilt one car for one", async () => {
  const db = await migrated();
  try {
    const [red] = await openBurst(db, [
      { repo: REPO, base: "main1", tip: "tipA", below: null, root: "main1", members: [member(1), member(2)], state: "open" },
      { repo: REPO, base: "tipA", tip: "tipB", below: null, root: "main1", members: [member(3)], state: "open" },
      { repo: REPO, base: "tipB", tip: "tipC", below: null, root: "main1", members: [member(4)], state: "open" },
    ], AT, "test");
    // #5 was approved while the cars ran and waits in no car.
    const w = worldOf(db, [waiting(1), waiting(2), waiting(3), waiting(4), waiting(5)]);
    const facts = noFacts({ culprits: [{ number: 2, head: "head2", car: red!.id, source: "trace", reason: "the panic at src/a.rs:3 is in its commit" }] });
    const after = await applyVerdict(w.ctx, await loadTrain(db, REPO), red!, failed(), facts, decideFailure(red!, failed(), facts, PARAMS), { start: startInto(w), rebuild: REBUILD });
    assert.equal(after.cars.length, 1, "three cars of few PRs become one car");
    assert.deepEqual(after.cars[0]!.members.map((m) => m.number).sort(), [1, 3, 4, 5]);
    const ejection = (await loadEjections(db, REPO))[0]!;
    assert.equal(after.cars[0]!.parentId, ejection.car, "the packed car settles the ejection it came from");
  } finally {
    await db.close();
  }
});

test("a red car waiting for its triage is known red, so nothing is stacked on it", async () => {
  const dbs: Db[] = [];
  try {
    const t = await triageWorld(dbs, "r");
    const out = await handleFailures(t.w.ctx, await loadTrain(t.db, REPO), new Map([[t.red.id, failed()], [t.above.id, failed()]]), t.o);
    assert.equal(out.red?.id, t.red.id);
  } finally {
    for (const db of dbs) await db.close();
  }
});

/** The car of `t` on top of the train: the one its red car moved to. */
const movedOf = async (db: Db, red: Car): Promise<Car | undefined> => (await loadTrain(db, REPO)).cars.find((c) => c.moved && c.parentId === red.id);

test("a red car of two going to its triage moves to the top: the other PRs run on its base at once, and the moved car keeps the triage and is known red", async () => {
  const dbs: Db[] = [];
  try {
    const t = await triageWorld(dbs, "m", { moved: false, waiting: [4] });
    const train = await loadTrain(t.db, REPO);
    const moved = await movedOf(t.db, t.red);
    assert.ok(moved, "the red car's PRs are on top of the train");
    assert.deepEqual(moved.members.map((m) => m.number), [1, 2]);
    assert.equal(train.cars.at(-1)!.id, moved.id);
    const packed = train.cars.find((c) => c.base === t.red.base);
    assert.ok(packed && packed.id !== moved.id && packed.prAt !== null, "a car is built on the red car's base and started");
    assert.deepEqual(packed.members.map((m) => m.number).sort(), [3, 4], "the car above and the waiting PR run under it");
    assert.ok(!train.cars.some((c) => c.id === t.red.id || c.id === t.above.id), "the red car and the car above ended");
    assert.ok(!t.w.events.some((e) => e.kind === "left-car" && (e.item.number === 1 || e.item.number === 2)), "the red car's PRs never left the train");
    assert.doesNotMatch((await loadCars(t.db, [t.above.id])).get(t.above.id)?.summary ?? "", new RegExp(PAUSED_NOTE), "nothing is paused");
    // The triage is asked on the moved car, of the failure the red car's tip showed.
    const ask = t.w.events.find((e) => e.kind === "needs-car-fix");
    assert.ok(ask?.kind === "needs-car-fix" && ask.car === moved.id && ask.tip === t.red.tip && ask.item.number === 2);
    assert.equal(moved.fixTask, t.tasks[0]);
    assert.ok(moved.fixAt !== null);
    assert.equal(moved.firstFailedAt, null, "it carries no first failed job: its fresh CI has not failed, so it does not read as a failed car");

    // While its triage runs it is known red, so nothing is stacked on it, even while its own CI runs; the hold ends as for any red car.
    const pending: CarCiReading = { state: "pending", runs: [], first: null, at: LATER, ended: false };
    const readings = new Map([[packed.id, pending], [moved.id, pending]]);
    assert.equal((await handleFailures(t.w.ctx, train, readings, t.o)).red?.id, moved.id);
    t.w.ctx.now = new Date(Date.parse(AT) + 2 * PARAMS.ciMs + 10 * 60_000);
    assert.equal((await handleFailures(t.w.ctx, train, readings, t.o)).red, null);
  } finally {
    for (const db of dbs) await db.close();
  }
});

test("the verdict of a moved car's triage is carried out on it: culprits are ejected from it, and a fix rebuilds it", async () => {
  const dbs: Db[] = [];
  try {
    const blamed = await triageWorld(dbs, "v", { moved: false, waiting: [4] });
    const moved = (await movedOf(blamed.db, blamed.red))!;
    await blamed.end("nothing-to-do", { verdict: "culprits", culprits: [1], why: "#1 breaks the docs build", ran: null });
    blamed.w.failing.set(moved.tip, [{ id: "check:docs", check: "docs" }]);
    const out = await handleFailures(blamed.w.ctx, await loadTrain(blamed.db, REPO), new Map([[moved.id, failed(LATER)]]), blamed.o);
    const ejected = blamed.w.events.find((e) => e.kind === "ejected");
    assert.ok(ejected?.kind === "ejected" && ejected.item.number === 1 && ejected.car === moved.id && ejected.source === "triage", "the triage's culprit is ejected from the moved car");
    const rebuilt = out.train.cars.find((c) => c.parentId === moved.id);
    assert.deepEqual(rebuilt?.members.map((m) => m.number), [2]);
    assert.equal(blamed.asked.length, 0, "no culprit call");

    const fixed = await triageWorld(dbs, "f", { moved: false, waiting: [4] });
    const top = (await movedOf(fixed.db, fixed.red))!;
    // The session's fix, kept for #2 onto the commit before its merge in the red car's tip it ran on.
    await addCarFix(fixed.db, REPO, { number: 2, head: "head2f", base: `${fixed.red.tip}~before`, tip: fixed.red.tip, commit: "fix1", jobs: ["docs"], remote: null, branch: null, car: top.id, at: LATER, taskId: fixed.tasks[0]! });
    await moveTask(fixed.db, fixed.tasks[0]!, ["queued"], { state: "done", at: LATER, outcome: "pushed", result: { summary: "fixed", carTriage: { verdict: "fix", culprits: [], why: "stale docs", ran: null }, carFix: { commit: "fix1", tip: fixed.red.tip } } });
    fixed.w.failing.set(top.tip, [{ id: "check:docs", check: "docs" }]);
    const after = await handleFailures(fixed.w.ctx, await loadTrain(fixed.db, REPO), new Map([[top.id, failed(LATER)]]), fixed.o);
    assert.ok(after.train.cars.some((c) => c.parentId === top.id), "the moved car is rebuilt with the fix");
    assert.ok(!fixed.w.events.some((e) => e.kind === "ejected"));
    const fixes = await carFixesAt(fixed.db, { repo: REPO, number: 2 }, "head2f");
    assert.ok(fixes.some((f) => f.commit === "fix1" && f.base === `${top.tip}~before`), "the fix is kept onto the commit before #2's merge in the moved car, where the rebuild looks for it");
  } finally {
    for (const db of dbs) await db.close();
  }
});

test("a red car whose triage already runs moves once PRs wait: the PR in triage goes with it, the car starts once the triage ended, and a wait that ran out ends the triage of the red car", async () => {
  const db = await migrated();
  try {
    loadOwners(() => ({ rows: [{ name: REPO, owner: "acme" }], home: null }));
    const [red] = await openBurst(db, [{ repo: REPO, base: "main1", tip: "tipT", below: null, root: "main1", members: [member(1), member(2)], state: "open", firstFailedAt: AT, fixAt: AT }], AT, "test");
    const task = await insertTask(db, { item: { repo: REPO, number: 2 }, kind: "ci-fix", scope: null, pushes: true, instruction: null, trigger: { carFix: { car: red!.id, tip: "tipT", base: "tipT~before", prs: [1, 2] } }, requestedBy: null, headAtStart: "head2" }, AT);
    await updateCars(db, REPO, [{ id: red!.id, at: AT, set: { fixTask: task.id } }]);
    // #2 is out of the merge queue while its triage runs; #4 was approved since.
    const w = worldOf(db, [waiting(1), waiting(4)]);
    const o = { culprit: null, start: startInto(w), rebuild: REBUILD, newFailuresOf: async (_c: PassCtx, _t: unknown, c: Car) => w.failing.get(c.tip) ?? [] };
    w.failing.set("tipT", [{ id: "check:docs", check: "docs" }]);
    const out = await handleFailures(w.ctx, await loadTrain(db, REPO), new Map([[red!.id, failed()]]), o);
    const moved = out.train.cars.find((c) => c.moved && c.parentId === red!.id);
    assert.deepEqual(moved?.members.map((m) => m.number), [1, 2], "the PR in triage stays with its car");
    assert.equal(moved.fixTask, task.id);
    // Its start would be refused (#2 is out of the queue): it is not tried, and the wait note it carries stays as its summary.
    assert.ok(moved.state === "checking" && moved.pr === null && moved.summary?.startsWith(CAR_FIX_NOTE), "the moved car waits to start, with the wait note of the red car");
    assert.equal(moved.firstFailedAt, null);
    assert.deepEqual(out.train.cars[0]!.members.map((m) => m.number), [4]);
    assert.equal(out.red?.id, moved.id);
    assert.ok(!w.events.some((e) => e.kind === "left-car" || e.kind === "car-fix-ended"), "the triage goes on");

    assert.equal(await waitsForTriage(w.ctx, moved, [member(2)]), true, "the moved car does not start while #2 is in triage");
    w.ctx.now = new Date(Date.parse(AT) + 3 * PARAMS.ciMs);
    assert.equal(await waitsForTriage(w.ctx, moved, [member(2)]), true);
    const ended = w.events.find((e) => e.kind === "car-fix-ended");
    assert.ok(ended?.kind === "car-fix-ended" && ended.car === red!.id, "the wait ran out: the triage, asked for the red car, is ended by its car");
    await moveTask(db, task.id, ["queued"], { state: "cancelled", at: LATER });
    assert.equal(await waitsForTriage(w.ctx, moved, [member(2)]), false);
  } finally {
    await db.close();
  }
});

test("a red car waiting for its culprit call moves to the top, and a moved car that fails again is not moved again", async () => {
  const db = await migrated();
  try {
    loadOwners(() => ({ rows: [{ name: REPO, owner: "acme" }], home: null }));
    const [red, above] = await openBurst(db, [
      { repo: REPO, base: "main1", tip: "tipC", below: null, root: "main1", members: [member(1), member(2)], state: "open", culpritCall: 5, firstFailedAt: AT },
      { repo: REPO, base: "tipC", tip: "topC", below: null, root: "main1", members: [member(3)], state: "open" },
    ], AT, "test");
    const w = worldOf(db, [waiting(1), waiting(2), waiting(3), waiting(4)]);
    w.failing.set("tipC", [{ id: "check:docs", check: "docs" }]);
    const culprit = { ask: async () => 6, read: async () => ({ state: "waiting" as const }) };
    const readLog = async (_c: PassCtx, c: Car) => ({ head: c.tip, checks: [{ name: "docs", conclusion: "failure", runId: 7, steps: [{ job: "docs", step: "build", tail: "stale" }] }] });
    const o = { culprit, readLog, start: startInto(w), rebuild: REBUILD, newFailuresOf: async (_c: PassCtx, _t: unknown, c: Car) => w.failing.get(c.tip) ?? [] };
    const running: CarCiReading = { state: "pending", runs: [], first: null, at: LATER, ended: false };
    const out = await handleFailures(w.ctx, await loadTrain(db, REPO), new Map([[red!.id, failed()], [above!.id, running]]), o);
    const moved = out.train.cars.find((c) => c.moved && c.parentId === red!.id);
    assert.ok(moved && moved.culpritCall === 5 && out.train.cars.at(-1)!.id === moved.id, "the car moves with its culprit call");
    assert.match(moved.summary ?? "", /model read of the failure/, "the wait note goes with it");
    assert.deepEqual(out.train.cars[0]!.members.map((m) => m.number).sort(), [3, 4]);
    assert.ok(!w.events.some((e) => e.kind === "needs-car-fix"), "no triage is asked of it");

    // The moved car fails again while the call still waits and a new PR is approved: it stays where it is.
    w.ctx.queue = [...w.ctx.queue, waiting(5)];
    w.failing.set(moved.tip, [{ id: "check:docs", check: "docs" }]);
    const again = await handleFailures(w.ctx, out.train, new Map([[out.train.cars[0]!.id, running], [moved.id, failed(LATER)]]), o);
    assert.ok(again.train.cars.some((c) => c.id === moved.id), "the moved car stays");
    assert.ok(!again.train.cars.some((c) => c.parentId === moved.id), "it is not moved again");
  } finally {
    await db.close();
  }
});

test("a moved car's culprit call is read against the PRs it was asked about: its own culprit is ejected, one packed below it is left to its car", async () => {
  const db = await migrated();
  try {
    loadOwners(() => ({ rows: [{ name: REPO, owner: "acme" }], home: null }));
    const [red, above] = await openBurst(db, [
      { repo: REPO, base: "main1", tip: "tipC", below: null, root: "main1", members: [member(1), member(2)], state: "open", firstFailedAt: AT },
      { repo: REPO, base: "tipC", tip: "topC", below: null, root: "main1", members: [member(3)], state: "open", firstFailedAt: AT },
    ], AT, "test");
    // #2 had its triage at this head before (for an earlier car), so the culprit call is asked instead.
    await insertTask(db, { item: { repo: REPO, number: 2 }, kind: "ci-fix", scope: null, pushes: true, instruction: null, trigger: { carFix: { car: red!.id + 100, tip: "tipOld", base: "tipOld~before", prs: [1, 2] } }, requestedBy: null, headAtStart: "head2" }, AT);
    const w = worldOf(db, [waiting(1), waiting(2), waiting(3), waiting(4)]);
    w.failing.set("tipC", [{ id: "check:docs", check: "docs" }]);
    w.failing.set("topC", [{ id: "check:docs", check: "docs" }]);
    const asks: CulpritAsk[] = [];
    let answered = false;
    const reply = JSON.stringify({ suspects: [{ number: 1, confidence: 0.9, why: "breaks the docs" }, { number: 3, confidence: 0.9, why: "breaks the docs too" }], flake: null });
    const culprit: CulpritCalls = {
      ask: async (_db, ask) => { asks.push(ask); return 5; },
      asked: async () => asks[0]?.prs.map((p) => p.number) ?? null,
      read: async (_db, _id, members) => (answered ? { state: "done", answer: parseCulpritReply(reply, members) ?? null } : { state: "waiting" }),
    };
    const readLog = async (_c: PassCtx, c: Car) => ({ head: c.tip, checks: [{ name: "docs", conclusion: "failure", runId: 7, steps: [{ job: "docs", step: "build", tail: "stale" }] }] });
    const o = { culprit, readLog, start: startInto(w), rebuild: REBUILD, newFailuresOf: async (_c: PassCtx, _t: unknown, c: Car) => w.failing.get(c.tip) ?? [] };
    const out = await handleFailures(w.ctx, await loadTrain(db, REPO), new Map([[red!.id, failed()], [above!.id, failed()]]), o);
    assert.deepEqual(asks[0]?.prs.map((p) => p.number).sort(), [1, 2, 3], "the call is asked over the red car and the failed car above it");
    const moved = out.train.cars.find((c) => c.moved && c.parentId === red!.id);
    assert.ok(moved && moved.culpritCall === 5, "the car moves with its culprit call");
    const packed = out.train.cars.find((c) => c.members.some((m) => m.number === 3));
    assert.ok(packed && packed.id !== moved.id, "the PR of the car above is packed below the moved car");

    // The moved car fails again once the call answered, naming a PR of its own and the one now packed below it.
    answered = true;
    w.failing.set(moved.tip, [{ id: "check:docs", check: "docs" }]);
    const green: CarCiReading = { state: "green", runs: [], first: null, at: LATER, ended: true };
    const again = await handleFailures(w.ctx, out.train, new Map([[packed.id, green], [moved.id, failed(LATER)]]), o);
    const ejected = w.events.filter((e) => e.kind === "ejected");
    assert.ok(ejected.some((e) => e.kind === "ejected" && e.item.number === 1 && e.car === moved.id && e.source === "model"), "the moved car's culprit is ejected");
    assert.ok(!ejected.some((e) => e.kind === "ejected" && e.item.number === 3), "the PR packed below is left to its own car");
    assert.ok(again.train.cars.some((c) => c.id === packed.id), "the car holding it runs on");
    assert.ok(!w.started.some((s) => s.splitOf === moved.id), "the moved car is not split as having no culprit");
  } finally {
    await db.close();
  }
});

const pendingReading = (): CarCiReading => ({ state: "pending", runs: [], first: null, at: LATER, ended: false });

/**
 * A car of #1 whose CI still runs, a red car of #2 and #3 on it, and a car of #4 above; #5 waits in no car. The red car's failure is
 * read against the car below (redmain.ts carBaseline), so it is unread while that car runs.
 */
async function belowRunningWorld(db: Db) {
  loadOwners(() => ({ rows: [{ name: REPO, owner: "acme" }], home: null }));
  const [below, red, above] = await openBurst(db, [
    { repo: REPO, base: "main1", tip: "tipA", below: null, root: "main1", members: [member(1)], state: "open" },
    { repo: REPO, base: "tipA", tip: "tipB", below: null, root: "main1", members: [member(2), member(3)], state: "open", firstFailedAt: AT },
    { repo: REPO, base: "tipB", tip: "tipC", below: null, root: "main1", members: [member(4)], state: "open" },
  ], AT, "test");
  const w = worldOf(db, [waiting(1), waiting(2), waiting(3), waiting(4), waiting(5)]);
  const o = { culprit: null, readLog: async () => null, start: startInto(w), rebuild: REBUILD };
  return { below: below!, red: red!, above: above!, w, o };
}

const CHANGED = { id: "paint::blend::keeps_alpha", check: "test" };
const FLAKY = { id: "paint::timer::ticks_in_time", check: "test" };

test("a red car of two whose car below still runs is not moved, and the cars above keep their CI", async () => {
  const db = await migrated();
  try {
    const t = await belowRunningWorld(db);
    t.w.failing.set(t.red.tip, [CHANGED, FLAKY]);
    const readings = new Map([[t.below.id, pendingReading()], [t.red.id, failed()], [t.above.id, pendingReading()]]);
    const out = await handleFailures(t.w.ctx, await loadTrain(db, REPO), readings, t.o);
    assert.ok(!out.train.cars.some((c) => c.parentId === t.red.id), "the red car is not moved");
    assert.deepEqual(out.train.cars.map((c) => c.id), [t.below.id, t.red.id, t.above.id], "every car stays where it was");
    assert.deepEqual(t.w.cancelled, [], "no car's CI is cancelled");
    assert.ok(!t.w.events.some((e) => e.kind === "left-car"), "no PR leaves its car");
    assert.equal(out.red?.id, t.red.id, "the red car is known red, so nothing is stacked on it");
  } finally {
    await db.close();
  }
});

test("once the car below ended green, a known flake of the red car only reruns its failed jobs, and the cars above keep their CI", async () => {
  const db = await migrated();
  try {
    const t = await belowRunningWorld(db);
    await recordFlakes(db, REPO, "elsewhere", [{ entry: FLAKY.id, check: FLAKY.check }], AT, "2026-01-01T00:00:00.000Z");
    t.w.failing.set(t.red.tip, [FLAKY]);
    const greenReading: CarCiReading = { state: "green", runs: [], first: null, at: LATER, ended: true };
    const readings = new Map([[t.below.id, greenReading], [t.red.id, failed()], [t.above.id, pendingReading()]]);
    const out = await handleFailures(t.w.ctx, await loadTrain(db, REPO), readings, t.o);
    assert.deepEqual(t.w.reran, [[7]], "the failed run is rerun once");
    assert.ok(!out.train.cars.some((c) => c.parentId === t.red.id), "the red car is not moved");
    assert.deepEqual(out.train.cars.map((c) => c.id), [t.below.id, t.red.id, t.above.id], "no car is moved or rebuilt");
    assert.deepEqual(t.w.cancelled, [], "the car above keeps its CI");
    assert.ok(!t.w.events.some((e) => e.kind === "left-car"), "no PR leaves its car");
  } finally {
    await db.close();
  }
});

test("a read new failure with a lower car still running still moves the car", async () => {
  const db = await migrated();
  try {
    loadOwners(() => ({ rows: [{ name: REPO, owner: "acme" }], home: null }));
    // The bottom car still runs; the car right under the red car is green, so the red car's failure is read against it.
    const [bottom, green, red, above] = await openBurst(db, [
      { repo: REPO, base: "main1", tip: "tipA", below: null, root: "main1", members: [member(1)], state: "open" },
      { repo: REPO, base: "tipA", tip: "tipB", below: null, root: "main1", members: [member(2)], state: "open" },
      { repo: REPO, base: "tipB", tip: "tipC", below: null, root: "main1", members: [member(3), member(4)], state: "open", firstFailedAt: AT },
      { repo: REPO, base: "tipC", tip: "tipD", below: null, root: "main1", members: [member(5)], state: "open" },
    ], AT, "test");
    const w = worldOf(db, [1, 2, 3, 4, 5, 6].map(waiting));
    w.failing.set("tipC", [CHANGED]);
    const greenReading: CarCiReading = { state: "green", runs: [], first: null, at: LATER, ended: true };
    const readings = new Map([[bottom!.id, pendingReading()], [green!.id, greenReading], [red!.id, failed()], [above!.id, pendingReading()]]);
    const out = await handleFailures(w.ctx, await loadTrain(db, REPO), readings, { culprit: null, readLog: async () => null, start: startInto(w), rebuild: REBUILD });
    const moved = out.train.cars.at(-1);
    assert.ok(moved?.moved && moved.parentId === red!.id, "the red car's PRs are on top of the train");
    assert.deepEqual(moved.members.map((m) => m.number), [3, 4]);
    const packed = out.train.cars.find((c) => c.base === red!.base);
    assert.ok(packed && packed.id !== moved.id, "a car is built on the red car's base");
    assert.deepEqual(packed.members.map((m) => m.number).sort(), [5, 6], "the car above and the waiting PR run under it");
    assert.ok(out.train.cars.some((c) => c.id === bottom!.id) && out.train.cars.some((c) => c.id === green!.id), "the cars below stay");
  } finally {
    await db.close();
  }
});

/** A red car of #1 and #2 whose triage on #2 runs (#2 is out of the merge queue), moved to the top by the pass; #4 waits in no car. */
async function movedInTriageWorld(db: Db) {
  loadOwners(() => ({ rows: [{ name: REPO, owner: "acme" }], home: null }));
  const [red] = await openBurst(db, [{ repo: REPO, base: "main1", tip: "tipT", below: null, root: "main1", members: [member(1), member(2)], state: "open", firstFailedAt: AT, fixAt: AT }], AT, "test");
  const task = await insertTask(db, { item: { repo: REPO, number: 2 }, kind: "ci-fix", scope: null, pushes: true, instruction: null, trigger: { carFix: { car: red!.id, tip: "tipT", base: "tipT~before", prs: [1, 2] } }, requestedBy: null, headAtStart: "head2" }, AT);
  await updateCars(db, REPO, [{ id: red!.id, at: AT, set: { fixTask: task.id } }]);
  const w = worldOf(db, [waiting(1), waiting(4)]);
  w.ctx.git = { ...w.ctx.git, git: async (args: string[]) => (args[0] === "rev-parse" ? { code: 0, stdout: `${args.at(-1)!.replace(/\^1$/, "")}~before\n`, stderr: "" } : { code: 1, stdout: "", stderr: "" }) } as unknown as BatchGit;
  w.failing.set("tipT", [{ id: "check:docs", check: "docs" }]);
  const o = { culprit: null, start: startInto(w), rebuild: REBUILD, newFailuresOf: async (_c: PassCtx, _t: unknown, c: Car) => w.failing.get(c.tip) ?? [] };
  const out = await handleFailures(w.ctx, await loadTrain(db, REPO), new Map([[red!.id, failed()]]), o);
  const moved = out.train.cars.find((c) => c.moved && c.parentId === red!.id)!;
  return { red: red!, task, w, out, moved };
}

test("a rebuild that passes through a moved car whose PR is out of the queue ends the triage asked for its red car", async () => {
  const db = await migrated();
  try {
    const t = await movedInTriageWorld(db);
    const idx = t.out.train.cars.findIndex((c) => c.id === t.moved.id);
    await rebuildFrom(t.w.ctx, t.out.train, idx, t.moved.base, { text: "an outside push", cause: "outside" }, REBUILD);
    const left = t.w.events.find((e) => e.kind === "left-car" && e.item.number === 2);
    assert.ok(left?.kind === "left-car" && left.car === t.moved.id);
    const ended = t.w.events.find((e) => e.kind === "car-fix-ended");
    assert.ok(ended?.kind === "car-fix-ended" && ended.car === t.red.id && ended.item.number === 2, "the session is ended by the car it was asked for");
  } finally {
    await db.close();
  }
});

test("a moved car keeps waiting while its ended triage's PR is not back in the queue, and is rebuilt with the fix once it is", async () => {
  const db = await migrated();
  try {
    const t = await movedInTriageWorld(db);
    const idx = t.out.train.cars.findIndex((c) => c.id === t.moved.id);
    await addCarFix(db, REPO, { number: 2, head: "head2", base: "tipT~before", tip: "tipT", commit: "fix1", jobs: ["docs"], remote: null, branch: null, car: t.red.id, at: LATER, taskId: t.task.id });
    await moveTask(db, t.task.id, ["queued"], { state: "done", at: LATER, outcome: "pushed", result: { summary: "fixed", carTriage: { verdict: "fix", culprits: [], why: "stale docs", ran: null }, carFix: { commit: "fix1", tip: "tipT" } } });
    assert.equal(await waitsForTriage(t.w.ctx, t.moved, [member(2)]), true, "the PR is not back in the queue yet: it is not dropped from the car");
    assert.equal(await rebuildWithTriageFix(t.w.ctx, t.out.train, idx, t.moved, REBUILD), null, "nothing to rebuild before the PR is back");

    t.w.ctx.queue = [...t.w.ctx.queue, waiting(2)];
    const after = await rebuildWithTriageFix(t.w.ctx, t.out.train, idx, t.moved, REBUILD);
    const rebuilt = after?.cars.find((c) => c.parentId === t.moved.id);
    assert.deepEqual(rebuilt?.members.map((m) => m.number), [1, 2], "the moved car is rebuilt before its CI starts");
    const fixes = await carFixesAt(db, { repo: REPO, number: 2 }, "head2");
    assert.ok(fixes.some((f) => f.commit === "fix1" && f.base === `${t.moved.tip}~before`), "the fix is kept where the rebuild looks for it");
  } finally {
    await db.close();
  }
});

test("a moved car rebuilt after a fix that cannot be recorded onto it says so, and does not claim the fix is in", async () => {
  const dbs: Db[] = [];
  try {
    const t = await triageWorld(dbs, "g", { moved: false, waiting: [4] });
    const top = (await movedOf(t.db, t.red))!;
    await moveTask(t.db, t.tasks[0]!, ["queued"], { state: "done", at: LATER, outcome: "pushed", result: { summary: "fixed", carTriage: { verdict: "fix", culprits: [], why: "stale docs", ran: null }, carFix: { commit: "lost", tip: t.red.tip } } });
    t.w.failing.set(top.tip, [{ id: "check:docs", check: "docs" }]);
    await handleFailures(t.w.ctx, await loadTrain(t.db, REPO), new Map([[top.id, failed(LATER)]]), t.o);
    const summary = (await loadCars(t.db, [top.id])).get(top.id)?.summary ?? "";
    assert.match(summary, /could not be recorded/);
    assert.doesNotMatch(summary, /fix from task #\d+ is in/);
  } finally {
    for (const db of dbs) await db.close();
  }
});

test("a move never starts more cars than the runs allowed: the moved car takes one of them", async () => {
  const dbs: Db[] = [];
  try {
    const t = await triageWorld(dbs, "k", { moved: false, runs: 2, waiting: Array.from({ length: 30 }, (_, i) => i + 4) });
    const train = await loadTrain(t.db, REPO);
    assert.ok(train.cars.some((c) => c.moved), "the car moved");
    assert.ok(train.cars.filter((c) => c.prAt !== null).length <= 2, "no more CI runs than the runs allowed");
  } finally {
    for (const db of dbs) await db.close();
  }
});
