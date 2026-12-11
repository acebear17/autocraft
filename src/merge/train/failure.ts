// A red car at its first failed job, without waiting for the run to end. Only the lowest red car of the stack is worked on in a pass:
// every car above it holds its PRs too, so their failures are read with it.
//
// 1. Only known flakes failed (src/merge/flakes.ts), or a model judges a flake: rerun the failed jobs once on the same commit.
// 2. Culprits named (the blame trace, then the triage session of case 5, else one queued model call over the red car and the failed
//    cars above it): eject them, end the red car and every car above it, and pack their other PRs with the PRs approved meanwhile
//    as waiting PRs (the old cars' boundaries are not kept: three cars of few PRs become one), built on the red car's base and started
//    at once.
//    A car of one is traced like any car, unless it is built on a default-branch head whose failing set is not read.
// 3. No culprit: rerun a car of one PR once (then eject it), with no triage or model read and no wait for the car below; else wait
//    while a car below still runs; else split it into K stacked parts, so the first part that fails holds the culprit and the parts
//    below it land.
// 4. A car rebuilt after an ejection that shows the same failure: the ejection was wrong. The PR goes back to the queue and the car
//    is handled as case 3.
// 5. Triage: a car whose log traces no culprit (after the known-flake rerun) and whose failure points inside the cars (the red-main
//    check takes the rest), once no car below still runs, goes to one model session on the car's tip in a workspace (`needs-car-fix`:
//    a ci-fix of the car on its last PR). It judges the failure a flake, a clear fix it makes, culprit PRs, or unclear. Only a fix is a
//    commit, made on AutoCraft's side and never pushed to a PR's branch; the car waits while the session runs, at most carFixWaitMs
//    from the ask, and is rebuilt with the fix once the PR is back in the queue (build.ts). A flake is rerun once, culprits are ejected
//    (the one PR of a car of one with no rerun), and unclear goes on as case 3, with no culprit call. A session that ended with no
//    verdict, a wait that ran out, or a car rebuilt with the fix that fails one of its jobs again (the fix is retired) goes on as cases
//    1 to 3 with the culprit call. One triage per PR head, in any car.
//
// A red car of two or more PRs that goes to its triage, waits for its culprit call or waits for a lower car that still runs with its
// failure read and new (the car right under it ended green), with PRs to run under it (cars above it, or PRs that wait in no car),
// moves to the top of the train once (moveRed): the other PRs are packed on its base and start at once, and its PRs are built on top
// of them as a `moved` car that carries the diagnosis, whose verdict is carried out on that car. While its failure is not read
// because the car below still runs, it stays where it is and the cars above run on. Only a moved car, or a car with nothing to run
// under it, keeps cars above it waiting: while its triage session runs, the CI of every car above it is cancelled (pauseAbove), and a
// fix, an ejection or a split rebuilds or ends those cars; otherwise they are rebuilt on the red car as they were once the session
// ended or its wait ran out (resumePaused).
//
// Every ejection is a merge_ejections row whose outcome is settled by the rebuilt cars: `held` when the failure left with the PR,
// `wrong` when it stayed. decideFailure is pure; handleFailures reads the facts, decides and carries the verdict out.
import { addCarFix, carFixesAt, carFixesByIds, retireCarFixes } from "../../data/landing/index.ts";
import { liveOwnSideResolutions, loadTask, tasksOf } from "../../data/task/index.ts";
import { CAR_FIX_WAIT_MIN_MS, RED_HOLD_MIN_MS } from "../../stages/registry.ts";
import { loadCars, loadEjections, loadPrHeadFailures, loadTrain, openBurst, recordEjections, settleEjections, updateCars, type CarUpdate } from "../../data/merge/index.ts";
import { ACTIVE_BATCH, type RebuildReason } from "../../data/merge/types.ts";
import { pipelineActor } from "../../github/pipeline-account.ts";
import { ciReportBoundMs, type FailingTest } from "../../item/contract.ts";
import { END_WRITE_SPAN_MS } from "../../autoci/index.ts";
import { checkFamily, mainFailingKnown } from "../../mainci/no-new.ts";
import type { CarTriage, Task } from "../../task/contract.ts";
import { optionalChecks } from "../../optional-checks.ts";
import { readFailure, type CiFailure } from "../../task/ci-logs.ts";
import { flakeConfig, knownFlakesIn, learnFlakes, passedSince } from "../flakes.ts";
import { queueAuthors } from "./authors.ts";
import { buildCar, fixesOf, REPIN_BELOW } from "./build.ts";
import { repinEnvFor, repinHook } from "./repin.ts";
import { CAR_FIX_NOTE, failingOf as storedFailing, PASSED, PAUSED_NOTE, RERUN_REFUSED_MAX_MS, UNREPORTED_NOTE } from "./ci.ts";
import { MAX_SUSPECTS } from "../batch-blame.ts";
import { culpritAsk, culpritsOf, modelCulpritCalls, traceCulprits, type CulpritCalls } from "./culprit.ts";
import { movedFrom, movedOnTop, pausedMembers, pausedOnStart, rebuildFrom, stackOf, type RebuildOptions } from "./outside.ts";
import { carBaseline, handleRedMain, mainRerunWaits, newFailures, outsideFailures, passedOnRoot } from "./redmain.ts";
import { carFixLookup, resolutionAsks, resolutionLookup } from "./resolve.ts";
import type { Car, CarCiReading, CarMember, Culprit, Ejection, FailureFacts, FailureVerdict, NewCar, Params, PassCtx, Train } from "./types.ts";

/** A PR of a layer to build, at its head. */
export type LayerPr = { number: number; head: string };

/**
 * The parts of a split to build and start at once on `base` (the tip of `below`, or the default branch `root`), one car per layer.
 * `belowCount`: cars in flight under them, for the places.
 */
export type StartInput = {
  below: Car | null;
  belowCount: number;
  base: string;
  root: string;
  layers: LayerPr[][];
  splitOf: number;
  /** One public-safe line: why the cars were built. */
  why: string;
};

/** Builds and starts cars; tests and the simulator may replace it. Returns the cars opened. */
export type StartLayers = (ctx: PassCtx, input: StartInput) => Promise<Car[]>;

export type FailureOptions = {
  /** The model read (default: the queued merge.culprit call); null: never asked. */
  culprit?: CulpritCalls | null;
  /** The failed checks of a car's tip with their log tails, or null when they cannot be read. */
  readLog?: (ctx: PassCtx, car: Car) => Promise<CiFailure | null>;
  start?: StartLayers;
  /** The car builder and merge identity of the rebuild after an ejection (outside.ts rebuildFrom). */
  rebuild?: Omit<RebuildOptions, "drop">;
  /** Every car's reading by id; failureFacts reads the cars below and above from it. */
  readings?: ReadonlyMap<number, CarCiReading>;
  /** A car's new failures against its baseline (default: its tip's failing set against redmain.ts carBaseline). */
  newFailuresOf?: (ctx: PassCtx, train: Train, car: Car) => Promise<FailingTest[] | "unread">;
};

/** How long after a rerun was asked for its runs may still read as ended with the old failure (GitHub has not queued them yet). */
export const RERUN_START_GRACE_MS = 5 * 60_000;

/** What failureFacts finds beyond FailureFacts: the failed cars above the red one with their new failures (empty while unread). */
export type RedFacts = FailureFacts & { above: { car: Car; failing: FailingTest[] }[] };

/** The summary note of a car whose failure was sent to the red-main check (redmain.ts); it is sent there once per car. */
export const OUTSIDE_NOTE = "its new failures point outside the car";

// ---- the decision (pure) ------------------------------------------------------------

/**
 * The runs a rerun covers: every run of the tip that did not pass, running ones included (they are cancelled first). A run that
 * passed has no failed job to rerun, and GitHub refuses a rerun of a skipped one (a workflow whose jobs all were skipped).
 */
const rerunIds = (reading: CarCiReading): number[] => reading.runs.filter((r) => r.conclusion === null || !PASSED.has(r.conclusion)).map((r) => r.runId);

/**
 * Whether AutoCraft's own CI run at the tip may still replace its failed check there. Each state has its bound, so a run that gets
 * no build (no room in the build queue, a repo whose task cannot be made) or an end GitHub keeps refusing never holds the car for
 * good; past it, the rerun counts as used. A passed end waits out the end's whole write series: the car must not be decided on
 * the failed check it replaces.
 */
function ownCiPending(reading: CarCiReading, ciMs: number): boolean {
  const own = reading.ownCi;
  if (!own) return false;
  const bound = own.state === "running" ? RERUN_REFUSED_MAX_MS + ciReportBoundMs(ciMs) : own.passed ? RERUN_REFUSED_MAX_MS + END_WRITE_SPAN_MS : RERUN_REFUSED_MAX_MS;
  return Date.parse(reading.at) - Date.parse(own.since) < bound;
}

/**
 * What to do with red car `car`. Pure. `params.runs` is the number of parts a split may use (the runs free for it). A failure seen
 * before the last rerun was asked for is that rerun's, so the car waits for it.
 */
export function decideFailure(car: Car, reading: CarCiReading, facts: FailureFacts, params: Params): FailureVerdict {
  // A failure older than the rerun is the rerun's to replace while a run (or AutoCraft's own CI) still goes, or GitHub has not started
  // it yet. Once every run ended past that grace with the old failure, the rerun never ran, and the car is handled without it.
  const rerunPending = reading.runs.some((r) => r.conclusion === null) || ownCiPending(reading, params.ciMs)
    || Date.parse(reading.at) - Date.parse(car.ciRerunAt ?? reading.at) < RERUN_START_GRACE_MS;
  if (car.ciRerunAt && (!reading.first || reading.first.at <= car.ciRerunAt) && rerunPending) return { kind: "wait", why: "rerun-running" };
  if (facts.failing === "unread") return { kind: "wait", why: facts.belowRunning ? "below-running" : "log-unread" };
  // Nothing new against the baseline: the car's run counts by the red-main rule, which landing reads.
  if (!facts.failing.length) return { kind: "wait", why: "tip-run" };
  const requeue = [...new Set(facts.wrong.map((e) => e.number))];
  if (!requeue.length) {
    if (facts.knownFlake && car.ciReruns === 0) return { kind: "rerun", why: "known-flake", runIds: rerunIds(reading) };
    if (facts.triage) return { kind: "car-fix" };
    if (Array.isArray(facts.culprits) && facts.culprits.length) return { kind: "eject", culprits: facts.culprits };
    if (facts.culprits === "asking") return { kind: "wait", why: "culprit-call" };
    if (facts.culprits === "flake" && car.ciReruns === 0) return { kind: "rerun", why: "model-flake", runIds: rerunIds(reading) };
  }
  const back = requeue.length ? { requeue } : {};
  // A car of one does not wait for the car below: its rerun, or its PR's ejection after it, frees the cars above it at once.
  if (car.members.length === 1) {
    if (car.ciReruns === 0) return { kind: "rerun", why: "single", runIds: rerunIds(reading), ...back };
    const m = car.members[0]!;
    // No rerun stamp with the rerun used: none could start (applyVerdict).
    const why = car.ciRerunAt === null ? "and its failed check could not be rerun"
      : reading.ownCi && (!reading.first || reading.first.at <= car.ciRerunAt) ? `and the rerun of its ${reading.ownCi.state === "running" ? "check did not end" : "check's end was not written"} in time`
        : "also after a rerun of the failed jobs";
    return { kind: "eject", culprits: [{ number: m.number, head: m.head, car: car.id, source: "split", reason: `it failed alone in a car of its own, ${why}` }] };
  }
  if (facts.belowRunning) return { kind: "wait", why: "below-running" };
  return { kind: "split", parts: splitParts(car.members, Math.max(2, params.runs)), ...back };
}

/**
 * K stacked parts of a red car's members, in order, as even as the count allows (earlier parts take the extra). Each part is built on
 * the one before it, so the first part that fails holds the culprit and every part below it holds none.
 */
export function splitParts(members: readonly CarMember[], k: number): CarMember[][] {
  const n = Math.max(1, Math.min(k, members.length));
  const size = Math.floor(members.length / n);
  const extra = members.length % n;
  const out: CarMember[][] = [];
  let at = 0;
  for (let i = 0; i < n; i++) {
    const take = size + (i < extra ? 1 : 0);
    out.push(members.slice(at, at + take));
    at += take;
  }
  return out.filter((p) => p.length);
}

/** The verdicts that mean the car has no culprit of its own: where a failure that points outside the car is checked first. */
const noCulprit = (v: FailureVerdict): boolean =>
  v.kind === "split" || (v.kind === "rerun" && v.why === "single") || (v.kind === "eject" && v.culprits.every((c) => c.source === "split"));

// ---- the facts ----------------------------------------------------------------------

/** A car's new failures against its baseline (redmain.ts), or `unread` while either side's log is not read. */
async function newOf(ctx: PassCtx, train: Train, car: Car, o: FailureOptions): Promise<FailingTest[] | "unread"> {
  if (o.newFailuresOf) return o.newFailuresOf(ctx, train, car);
  const [tip, base] = await Promise.all([ctx.ci.failing(car), carBaseline(ctx, train, car, o.readings)]);
  if (tip === "unread" || base.failing === "unread") return "unread";
  return newFailures(tip, base.failing);
}

/**
 * The open ejections of the eject that rebuilt car `car`, all recorded at one time. An eject rebuilds the red car and every car above
 * it, each from its own old car (`parentId`), so the red car the PRs were ejected from is the parent or a car below it.
 */
async function lineageOf(ctx: PassCtx, car: Car): Promise<Ejection[]> {
  // A moved car (moveRed) holds the PRs of the red car it moved: it has that car's lineage, however often it was rebuilt meanwhile
  // (a moved car it could not be traced back from has none).
  const from = await movedFrom(ctx.db, car);
  if (from.moved || from.parentId === null) return [];
  const open = await loadEjections(ctx.db, ctx.repo, { open: true });
  if (!open.length) return [];
  let id: number | null = from.parentId;
  for (let steps = 0; id !== null && steps < 64; steps++) {
    const first = open.find((e) => e.car === id);
    if (first) return open.filter((e) => e.at === first.at);
    id = (await loadCars(ctx.db, [id])).get(id)?.below ?? null;
  }
  return [];
}

/** The failing entries of the cars the ejections came out of, as ids. */
async function ejectedFailures(ctx: PassCtx, ejections: readonly Ejection[]): Promise<Set<string>> {
  const cars = await loadCars(ctx.db, [...new Set(ejections.flatMap((e) => (e.car === null ? [] : [e.car])))]);
  const out = new Set<string>();
  for (const c of cars.values()) {
    const f = await ctx.ci.failing(c);
    if (f !== "unread") for (const t of f) out.add(t.id);
  }
  return out;
}

/** Whether `car` is the highest car of the rebuild it came from (its burst): its run holds every PR of that rebuild. */
const topOfLineage = (train: Train, car: Car): boolean => {
  const same = stackOf(train).filter((c) => c.burstId === car.burstId);
  return same[same.length - 1]?.id === car.id;
};

/**
 * The default log reader: every failed check of the car's tip that is not optional, with its log tails, read at once (a failed check
 * without "gate" in its name is not held back while the gate checks run: every required check counts for a car). Read-only.
 */
async function readCarFailure(ctx: PassCtx, car: Car): Promise<CiFailure | null> {
  const gh = async (args: string[]): Promise<string> => {
    const r = await ctx.deps.exec("gh", args);
    if (r.code !== 0) throw new Error((r.stderr || r.stdout || `gh exited ${r.code}`).replace(/\s+/g, " ").slice(0, 300));
    return r.stdout;
  };
  try {
    const r = await readFailure(gh, ctx.repo, car.tip, await optionalChecks(ctx.db, ctx.repo), undefined, { every: true });
    return r.kind === "skip" ? null : r.failure;
  } catch {
    return null;
  }
}

/**
 * Whether red car `car` goes to the triage session (case 5): it had none yet and no culprit call, and its last PR had no triage at its
 * head before, in any car.
 */
async function triageDue(ctx: PassCtx, car: Car): Promise<boolean> {
  const last = car.members[car.members.length - 1];
  if (!last || car.fixAt !== null || car.culpritCall !== null) return false;
  const tasks = await tasksOf(ctx.db, { repo: ctx.repo, number: last.number }, { limit: 50 });
  return !tasks.some((t) => t.kind === "ci-fix" && t.trigger.carFix && t.headAtStart === last.head);
}

/**
 * The verdict of the car's ended triage session that the train acts on: the culprits it named (PRs of the car, at most MAX_SUSPECTS
 * and fewer than all of them, or the one PR of a car of one, which is ejected with no rerun), `flake`, or `none` for unclear (or
 * culprits outside those bounds). Null when the session gave none, or gave a fix (carFixed takes a fix that was made; a fix it did
 * not make counts as no verdict): the culprit call decides then. carFixed logs the verdict once, as the wait ends.
 */
async function triageVerdict(ctx: PassCtx, car: Car): Promise<Culprit[] | "flake" | "none" | null> {
  const task = await carFixTask(ctx, car);
  const said: CarTriage | undefined = task?.state === "done" && task.outcome !== "pushed" ? task.result?.carTriage : undefined;
  if (!said || said.verdict === "fix") return null;
  if (said.verdict === "flake") return car.ciReruns === 0 ? "flake" : "none";
  if (said.verdict !== "culprits") return "none";
  const named = car.members.filter((m) => said.culprits.includes(m.number));
  if (!named.length || named.length > MAX_SUSPECTS || (car.members.length > 1 && named.length >= car.members.length)) return "none";
  return named.map((m) => ({ number: m.number, head: m.head, car: car.id, source: "triage", reason: "the model triage of the car's failure, in a workspace on the car's tip, names it" }));
}

/**
 * Retires the car fixes this car was built with (Car.carFixes) whose jobs it fails again: the car builder no longer merges them, and
 * the car goes on as a red car with no fix.
 */
async function retireFailedFixes(ctx: PassCtx, car: Car, failing: readonly FailingTest[]): Promise<void> {
  const jobs = new Set(failing.flatMap((f) => (f.check ? [checkFamily(f.check)] : [])));
  if (!jobs.size) return;
  const ids = (await carFixesByIds(ctx.db, car.carFixes)).filter((f) => f.retiredAt === null && f.jobs.some((j) => jobs.has(j))).map((f) => f.id);
  if (!ids.length) return;
  await retireCarFixes(ctx.db, ids, ctx.now.toISOString());
  ctx.log(`  ${car.branch}: the car built with AutoCraft's CI fix fails the same job again; the fix is retired`);
}

const isRunning = (r: CarCiReading | undefined): boolean => !r || (r.state !== "green" && r.state !== "failed");

/**
 * The facts decideFailure needs about red car `car`: its new failures, known flakes, culprits, the car below, earlier ejections, and
 * the failed cars above it. Asking a model is part of reading the culprits: the triage session (case 5) first, then, when it gave no
 * verdict, the culprit call, queued once (recorded on the car) and read once per pass until it ends. Neither is asked while a car below
 * still runs; the culprit call is not asked in a dry run or for a car of one PR. verdictOf sends a failure that points outside the
 * cars to the red-main check before the triage is asked.
 */
export async function failureFacts(ctx: PassCtx, train: Train, car: Car, reading: CarCiReading, o: FailureOptions = {}): Promise<RedFacts> {
  const readings = o.readings ?? new Map([[car.id, reading]]);
  const idx = train.cars.findIndex((c) => c.id === car.id);
  const belowRunning = train.cars.slice(0, idx).some((c) => isRunning(readings.get(c.id)));
  // A car whose CI was cancelled for this one (pauseAbove) failed nothing of its own.
  const aboveCars = train.cars.slice(idx + 1).filter((c) => c.burstId !== null && !isPaused(c) && (c.firstFailedAt !== null || readings.get(c.id)?.state === "failed"));
  const failing = await newOf(ctx, train, car, o);
  const above: RedFacts["above"] = [];
  for (const c of aboveCars) { const f = await newOf(ctx, train, c, o); above.push({ car: c, failing: f === "unread" ? [] : f }); }
  const facts: RedFacts = { failing, knownFlake: false, culprits: "none", belowRunning, wrong: [], above };
  if (failing === "unread" || !failing.length) return facts;
  const lineage = await lineageOf(ctx, car);
  if (lineage.length) {
    const before = await ejectedFailures(ctx, lineage);
    if (failing.some((t) => before.has(t.id))) return { ...facts, wrong: lineage };
  }
  const cfg = await flakeConfig(ctx.db, ctx.now.getTime());
  if (cfg.reruns > 0 && await knownFlakesIn(ctx.db, ctx.repo, failing, cfg)) {
    if (car.ciReruns === 0) return { ...facts, knownFlake: true };
  }
  const readLog = o.readLog ?? readCarFailure;
  const logs = new Map<number, CiFailure>();
  const logOf = async (c: Car): Promise<CiFailure | null> => {
    if (!logs.has(c.id)) { const f = await readLog(ctx, c); if (f) logs.set(c.id, f); }
    return logs.get(c.id) ?? null;
  };
  const traced = async (c: Car): Promise<Culprit[]> => {
    const f = await logOf(c);
    if (!f) return [];
    try {
      return await traceCulprits(ctx.git, c, f);
    } catch (e) {
      ctx.log(`  ${c.branch}: the failure could not be traced: ${String((e as Error).message ?? e).replace(/\s+/g, " ").slice(0, 120)}`);
      return [];
    }
  };
  const alone = car.members.length === 1;
  // A car of one built on the default branch whose failing set there is not read: its trace could name a failure the branch has too,
  // so it goes the way of an untraced car of one (a rerun first, with the red-main check: verdictOf).
  const mainUnknown = alone && !train.cars.some((c) => c.id === car.below) && !await mainFailingKnown(ctx.db, ctx.repo, car.base, ctx.now.getTime());
  const own = mainUnknown ? [] : await traced(car);
  if (own.length) {
    const more: Culprit[] = [];
    for (const a of above) if (a.failing.length) more.push(...await traced(a.car));
    return { ...facts, culprits: [...own, ...more] };
  }
  // The log names no PR: the triage session reads the failure first, once no car below still runs (the car is rebuilt if that one
  // fails). Its verdict stands in for the culprit call, which is asked only when the session gave none.
  // A car of one with no trace gets no triage: decideFailure reruns its failed jobs once, then ejects its PR (case 3).
  if (!alone && !belowRunning && await triageDue(ctx, car)) return { ...facts, triage: true };
  if (car.fixAt !== null) {
    const said = await triageVerdict(ctx, car);
    if (said) return { ...facts, culprits: said };
  }
  if (car.members.length < 2) return facts;
  const calls = o.culprit === undefined ? modelCulpritCalls : o.culprit;
  const cars = [car, ...aboveCars];
  if (car.culpritCall !== null) {
    // The read ended before the car's rerun: its answer was used; the rerun failing again leaves no culprit.
    if (car.ciReruns > 0 || !calls) return facts;
    // The read goes by the PRs the call was asked about: a moved car (moveRed) carries a call asked over the failed cars that were
    // above it, which are packed below it now, so its own cars are not all the call names.
    const asked = (await calls.asked?.(ctx.db, car.culpritCall)) ?? cars.flatMap((c) => c.members.map((m) => m.number));
    const read = await calls.read(ctx.db, car.culpritCall, asked);
    if (read.state === "waiting") return { ...facts, culprits: "asking" };
    return { ...facts, culprits: culpritsOf(read, asked, cars, ctx.log) };
  }
  if (!calls || belowRunning || ctx.dryRun) return facts;
  for (const c of aboveCars) await logOf(c);
  await logOf(car);
  const ask = await culpritAsk(ctx.db, ctx.git, car, aboveCars, logs);
  if (!ask) return facts;
  const id = await calls.ask(ctx.db, ask);
  await updateCars(ctx.db, ctx.repo, [{ id: car.id, at: ctx.now.toISOString(), set: { culpritCall: id, summary: "its CI failed and the log traces to no PR; a model read of the failure is asked" }, onlyIf: ACTIVE_BATCH }]);
  ctx.log(`  ${car.branch}: the failure traces to no PR; asked a model read of it (call ${id})`);
  return { ...facts, culprits: "asking" };
}

// ---- carrying a verdict out -----------------------------------------------------------

const WAIT_NOTE: Record<Extract<FailureVerdict, { kind: "wait" }>["why"], string> = {
  "below-running": "its CI failed; it waits for the car below, whose CI still runs",
  "culprit-call": "its CI failed and the log traces to no PR; it waits for the model read of the failure",
  "log-unread": "its CI failed; it waits until the failure log can be read",
  "rerun-running": "its failed jobs were rerun; it waits for the rerun",
  "tip-run": "its CI failed with nothing new against its base",
  // Starts with OUTSIDE_NOTE: the car stays marked as sent to the red-main check.
  "main-rerun": `${OUTSIDE_NOTE}; it waits for CI on the default branch's tip`,
};

const list = (ns: readonly number[]): string => ns.map((n) => `#${n}`).join(", ");

/** The default StartLayers: builds the parts in the cache, opens them as one burst and starts each car's CI. */
export async function startLayers(ctx: PassCtx, input: StartInput): Promise<Car[]> {
  const layers = input.layers;
  if (ctx.dryRun) {
    for (const [i, l] of layers.entries()) for (const p of l) await ctx.emit({ kind: "dry-run", item: { repo: ctx.repo, number: p.number }, head: p.head, would: `join car ${input.belowCount + i + 1} of a rebuild: ${input.why}` });
    return [];
  }
  const at = ctx.now.toISOString();
  const actor = await pipelineActor(ctx.db, ctx.repo, ctx.deps.exec, ctx.deps.bot);
  const resolution = resolutionLookup(ctx.db, ctx.repo, ctx.git);
  const repin = repinHook(await repinEnvFor(ctx, input.root, { name: actor.name, email: actor.email }));
  const fix = carFixLookup(ctx.db, ctx.repo, ctx.git);
  const authors = await queueAuthors(ctx.db, ctx.queue);
  const asks = resolutionAsks(ctx.repo, ctx.git, () => liveOwnSideResolutions(ctx.db, ctx.repo), ctx.queue);
  const news: NewCar[] = [];
  const held = new Set<number>();
  let cur = input.base;
  for (const [i, layer] of layers.entries()) {
    if (!layer.length) continue;
    const built = await buildCar(ctx.git, { repo: ctx.repo, base: cur, prs: layer, who: { name: actor.name, email: actor.email }, authors, resolution, repin, fix });
    const { asks: ask, waits } = await asks.of(built);
    for (const e of ask) await ctx.emit(e);
    for (const l of [...built.later, ...waits]) await ctx.emit({ kind: "left-car", item: { repo: ctx.repo, number: l.number }, car: input.splitOf, reason: l.why });
    if (!built.merged.length) continue;
    if (built.held) held.add(news.length);
    news.push({
      repo: ctx.repo, base: cur, tip: built.tip, below: news.length ? null : input.below?.id ?? null, root: input.root, state: "checking",
      members: built.merged.map((m) => ({ number: m.number, head: m.head, resolved: m.resolved })), carFixes: fixesOf(built.merged), splitOf: input.splitOf, summary: built.held ?? input.why,
    });
    cur = built.tip;
    if (built.held) {
      // The layers above would be built on a tip the repin replaces: their PRs wait for the next car.
      for (const p of layers.slice(i + 1).flat()) await ctx.emit({ kind: "left-car", item: { repo: ctx.repo, number: p.number }, car: input.splitOf, reason: REPIN_BELOW });
      break;
    }
  }
  const cars = await openBurst(ctx.db, news, at, `train-${ctx.repo}-${at.replace(/[-:]/g, "").slice(0, 15)}`);
  const live = [...(await loadTrain(ctx.db, ctx.repo)).cars.map((c) => c.id)];
  for (const c of cars) await ctx.git.keepCar(c.id, c.tip, live);
  const of = input.belowCount + cars.length;
  for (const [i, car] of cars.entries()) {
    // Held for its repin: the pass's start step starts it once the repin commit is written.
    const r = held.has(i) ? null : await ctx.ci.start(car);
    if (r?.ok) await updateCars(ctx.db, ctx.repo, [{ id: car.id, at, set: { state: "open", pr: r.pr, fork: r.fork, prAt: r.at }, onlyIf: ACTIVE_BATCH }]);
    else if (r && !await pausedOnStart(ctx, car, r.error)) {
      await updateCars(ctx.db, ctx.repo, [{ id: car.id, at, set: { summary: `${input.why}; its CI did not start: ${r.error.replace(/\s+/g, " ").slice(0, 200)}` }, onlyIf: ACTIVE_BATCH }]);
      ctx.log(`  ${car.branch}: its CI did not start: ${r.error.slice(0, 200)}`);
    }
    for (const m of car.members) {
      await ctx.emit({ kind: "joined-car", item: { repo: ctx.repo, number: m.number }, head: m.head, car: car.id, place: { in: "car", car: car.id, index: input.belowCount + i + 1, of, minutesLeft: null } });
    }
  }
  return cars;
}

/** Ends cars: closes their integration PRs (which cancels their runs) and records their end state. */
async function endCars(ctx: PassCtx, cars: readonly { car: Car; state: "failed" | "split" | "superseded"; summary: string; rebuildReason?: RebuildReason }[]): Promise<void> {
  for (const c of cars) await ctx.ci.close(c.car, c.summary);
  await updateCars(ctx.db, ctx.repo, cars.map((c): CarUpdate => ({ id: c.car.id, at: ctx.now.toISOString(), set: { state: c.state, summary: c.summary, ...(c.rebuildReason ? { rebuildReason: c.rebuildReason } : {}) }, onlyIf: ACTIVE_BATCH })));
}

/** The wrongly ejected PRs go back to the queue, and their ejections are settled `wrong`. */
async function requeue(ctx: PassCtx, wrong: readonly Ejection[]): Promise<void> {
  if (!wrong.length) return;
  await settleEjections(ctx.db, ctx.repo, wrong.map((e) => e.id), "wrong");
  for (const e of wrong) {
    await ctx.emit({ kind: "left-car", item: { repo: ctx.repo, number: e.number }, car: e.car ?? 0, reason: "its ejection did not remove the failure: the car rebuilt without it failed the same way, so it goes back to the queue" });
  }
  ctx.log(`  ejections of ${list(wrong.map((e) => e.number))} did not remove the failure; back to the queue`);
}

/** The car's CI fix task: the one recorded on the car, else the newest ci-fix of its last PR made for this car. */
async function carFixTask(ctx: PassCtx, car: Car): Promise<Task | null> {
  if (car.fixTask !== null) return await loadTask(ctx.db, car.fixTask);
  const last = car.members[car.members.length - 1];
  if (!last) return null;
  const tasks = await tasksOf(ctx.db, { repo: ctx.repo, number: last.number }, { limit: 50 });
  return tasks.reverse().find((t) => t.kind === "ci-fix" && t.trigger.carFix?.car === car.id) ?? null;
}

/** How long a car waits for its triage session, from the ask: twice the repo's CI time, at least CAR_FIX_WAIT_MIN_MS. */
export const carFixWaitMs = (ciMs: number): number => Math.max(CAR_FIX_WAIT_MIN_MS, 2 * ciMs);
const fixUntil = (ctx: PassCtx, fixAt: string): string => new Date(Date.parse(fixAt) + carFixWaitMs(ctx.params.ciMs)).toISOString();
/** The wait in the car's summary: what it waits for and when the wait ends at the latest. */
const fixWaitNote = (what: string, until: string): string => `${CAR_FIX_NOTE}; it waits for ${what}, until ${until.slice(11, 16)} UTC at the latest`;
/** The summary of a car whose triage was asked but brings no fix, ahead of the reason. */
const NO_CAR_FIX = "it is handled as a red car with no CI fix of the car";
const isLive = (t: Task): boolean => t.state === "queued" || t.state === "running";

/** Why a car is rebuilt after its triage made a fix: with it, or, when it could not be recorded onto the moved car, without it. */
const fixRebuildNote = (task: Task, missing: string | null): string => (missing
  ? `${CAR_FIX_NOTE}; AutoCraft's CI fix from task #${task.id} could not be recorded onto the moved car (${missing}), so the car is rebuilt without it`
  : `${CAR_FIX_NOTE}; AutoCraft's CI fix from task #${task.id} is in, and the car is rebuilt with it`);

/**
 * The moved car (moveRed) that waited to start its CI for its triage, started in a rebuild with the triage's fix once the triage made
 * one and its PR is back in the merge queue at its head (outside.ts startPending): the car's CI would otherwise run without the fix.
 * The train after, or null when there is nothing to rebuild (no fix, the PR not back yet, or the fix could not be recorded onto the
 * car: it starts as it is).
 */
export async function rebuildWithTriageFix(ctx: PassCtx, train: Train, idx: number, car: Car, rebuild: RebuildOptions): Promise<Train | null> {
  const last = car.members[car.members.length - 1];
  if (ctx.dryRun || !car.moved || car.fixTask === null || !last || !queuedAt(ctx, last)) return null;
  const task = await loadTask(ctx.db, car.fixTask);
  if (!task || task.state !== "done" || task.outcome !== "pushed") return null;
  const missing = await fixOntoMoved(ctx, car, task);
  if (missing) {
    ctx.log(`  ${car.branch}: AutoCraft's CI fix from task #${task.id} could not be recorded onto the moved car (${missing}); the car starts without it`);
    return null;
  }
  const reason = fixRebuildNote(task, null);
  ctx.log(`  ${car.branch}: ${reason}`);
  const after = await rebuildFrom(ctx, train, idx, car.base, { text: `Closing: ${reason}.`, cause: "ejected" }, rebuild);
  await updateCars(ctx.db, ctx.repo, [{ id: car.id, at: ctx.now.toISOString(), set: { fixTask: task.id, summary: reason } }]);
  return after;
}

/**
 * Case 5 for a car whose triage was asked: it waits while the session runs, with the cars above it paused (or it moves to the top of
 * the train, when it may: moveRed), and once a fix is made and the fixed PR is back in the merge queue at its head, the car and every
 * car above it are rebuilt, the fix merged in its PR's place (on a moved car, recorded onto it first: fixOntoMoved). The wait ends at
 * carFixWaitMs after the ask: a session still running is cancelled (`car-fix-ended`). Null when no fix is coming (no task started, it
 * ended without one, or the wait ran out): the car is handled as any red car, with the session's verdict when it gave one
 * (triageVerdict).
 */
async function carFixed(ctx: PassCtx, train: Train, car: Car, o: FailureOptions): Promise<Train | null> {
  const task = await carFixTask(ctx, car);
  const last = car.members[car.members.length - 1];
  const at = ctx.now.toISOString();
  // No fix is coming: the summary stops naming the wait, so the car reads as failed (queue-view.ts carPhase) until its verdict.
  const ended = async (reason: string): Promise<null> => {
    if (ctx.dryRun || !car.summary?.startsWith(CAR_FIX_NOTE)) return null;
    await updateCars(ctx.db, ctx.repo, [{ id: car.id, at, set: { summary: `${NO_CAR_FIX}: ${reason}` }, onlyIf: ACTIVE_BATCH }]);
    ctx.log(`  ${car.branch}: ${NO_CAR_FIX}: ${reason}`);
    return null;
  };
  if (!task || !last) return await ended("no triage of the car started");
  const until = fixUntil(ctx, car.fixAt!);
  if (at >= until) {
    if (isLive(task) && !ctx.dryRun) {
      // The triage names the car it was asked for, which a moved car (moveRed) is not.
      await ctx.emit({ kind: "car-fix-ended", item: { repo: ctx.repo, number: last.number }, head: last.head, car: task.trigger.carFix?.car ?? car.id, reason: `the car's wait for it ended at ${until.slice(11, 16)} UTC` });
    }
    return await ended(`its triage in task #${task.id} did not end before ${until.slice(11, 16)} UTC`);
  }
  const wait = async (what: string): Promise<Train> => {
    const summary = fixWaitNote(what, until);
    if (!ctx.dryRun && (car.fixTask !== task.id || car.summary !== summary)) {
      await updateCars(ctx.db, ctx.repo, [{ id: car.id, at, set: { fixTask: task.id, summary }, onlyIf: ACTIVE_BATCH }]);
    }
    return train;
  };
  if (isLive(task)) {
    const waiting = await wait(`its triage in task #${task.id}`);
    if (movable(ctx, train, car)) {
      const moved = await moveRed(ctx, train, car, o);
      if (moved) return moved.train;
    }
    await pauseAbove(ctx, train, car);
    return waiting;
  }
  if (task.state !== "done" || task.outcome !== "pushed") {
    const said = task.result?.carTriage;
    // The session's own words go to the job log only.
    if (said && car.summary?.startsWith(CAR_FIX_NOTE)) ctx.log(`  ${car.branch}: the triage in task #${task.id} says ${said.verdict}${said.culprits.length ? ` (${list(said.culprits)})` : ""}: ${said.why.slice(0, 200)}`);
    return await ended(`its triage in task #${task.id} ${said && said.verdict !== "fix" ? `judges the failure ${said.verdict}` : "ended with no fix"}`);
  }
  if (ctx.dryRun) return null;
  // The rebuild keeps only PRs queued at their car head: the fixed PR comes back to the queue once the core read the task's end.
  if (!ctx.queue.some((w) => w.item.number === last.number && w.head === last.head)) return await wait(`#${last.number} to be back in the merge queue with the fix from task #${task.id}`);
  const missing = car.moved ? await fixOntoMoved(ctx, car, task) : null;
  const reason = fixRebuildNote(task, missing);
  ctx.log(`  ${car.branch}: ${reason}`);
  const after = await rebuildFrom(ctx, train, stackOf(train).findIndex((c) => c.id === car.id), car.base, { text: `Closing: ${reason}.`, cause: "ejected" }, o.rebuild ?? {});
  await updateCars(ctx.db, ctx.repo, [{ id: car.id, at, set: { fixTask: task.id, summary: reason } }]);
  return after;
}

/**
 * Case 5: asks the core for the car's triage on its last PR (`needs-car-fix`, applied as it is emitted), records the ask on the car
 * and pauses the cars above it. A car that may move (movable) moves to the top of the train first, while its last PR is in the merge
 * queue at its head (the triage takes it out until the session ended, and a car's CI starts only with every PR queued; a member that
 * left the queue meanwhile is sent out of the car by the rebuild): the ask is
 * recorded on the moved car, for the failure of this car's tip. The train after once the core started the task, or null when it did
 * not (the PR is held): the ask ends (`car-fix-ended`), and the car is handled as one with no triage; a moved car is handled so once it
 * fails again.
 */
async function askCarFix(ctx: PassCtx, train: Train, car: Car, facts: RedFacts, o: FailureOptions): Promise<Train | null> {
  const last = car.members[car.members.length - 1]!;
  const failing = facts.failing === "unread" ? [] : facts.failing;
  // The commit before the last PR's merge: the car's tip is that merge, and the fix is kept onto what it merges onto.
  const parent = await ctx.git.git(["rev-parse", "--verify", "--quiet", `${car.tip}^1`]);
  const base = parent.code === 0 ? parent.stdout.trim() : "";
  if (!base) { ctx.log(`  ${car.branch}: the car's tip ${car.tip.slice(0, 7)} is not in the cache; no triage of the car`); return null; }
  if (ctx.dryRun) {
    await ctx.emit({ kind: "dry-run", item: { repo: ctx.repo, number: last.number }, head: last.head, would: `get the triage of car ${car.branch}: ${CAR_FIX_NOTE}` });
    return train;
  }
  let on = car;
  if (movable(ctx, train, car) && queuedAt(ctx, last)) {
    const moved = await moveRed(ctx, train, car, o);
    // Its PRs could not go on top (a repin below holds them out): they are back in the queue, with no triage asked.
    if (moved && !moved.car) return moved.train;
    if (moved?.car) { train = moved.train; on = moved.car; }
  }
  const at = ctx.now.toISOString();
  const until = fixUntil(ctx, at);
  await updateCars(ctx.db, ctx.repo, [{ id: on.id, at, set: { fixAt: at, summary: fixWaitNote(`its triage on #${last.number} to start`, until) }, onlyIf: ACTIVE_BATCH }]);
  const prs = car.members.map((m) => m.number);
  await ctx.emit({ kind: "needs-car-fix", item: { repo: ctx.repo, number: last.number }, head: last.head, car: on.id, tip: car.tip, base, prs, failing });
  const task = await carFixTask(ctx, { ...on, fixAt: at });
  if (!task) {
    const reason = `#${last.number} started no triage of the car`;
    ctx.log(`  ${on.branch}: ${CAR_FIX_NOTE}; ${reason}`);
    await updateCars(ctx.db, ctx.repo, [{ id: on.id, at, set: { summary: `${NO_CAR_FIX}: ${reason}` }, onlyIf: ACTIVE_BATCH }]);
    await ctx.emit({ kind: "car-fix-ended", item: { repo: ctx.repo, number: last.number }, head: last.head, car: on.id, reason });
    return on === car ? null : await loadTrain(ctx.db, ctx.repo);
  }
  await updateCars(ctx.db, ctx.repo, [{ id: on.id, at, set: { fixTask: task.id, summary: fixWaitNote(`its triage in task #${task.id}`, until) }, onlyIf: ACTIVE_BATCH }]);
  ctx.log(`  ${on.branch}: ${CAR_FIX_NOTE}; it runs in task #${task.id} on #${last.number}`);
  await pauseAbove(ctx, train, on);
  return await loadTrain(ctx.db, ctx.repo);
}

const queuedAt = (ctx: PassCtx, m: CarMember): boolean => ctx.queue.some((w) => w.item.number === m.number && w.head === m.head);

/**
 * Whether red car `car` moves to the top of the train while its failure is diagnosed (moveRed): a car of two or more PRs the train
 * built, not moved before, outside a dry run, with PRs to run under it: PRs of the cars above it still queued at their car heads, or
 * PRs that wait in no car, and a free run for them besides the moved car's.
 */
function movable(ctx: PassCtx, train: Train, car: Car): boolean {
  if (ctx.dryRun || car.moved || car.burstId === null || car.members.length < 2) return false;
  const stack = stackOf(train);
  const idx = stack.findIndex((c) => c.id === car.id);
  if (idx < 0) return false;
  // The moved car runs too, and the cars started never exceed the runs allowed: a slot is left for the PRs packed under it.
  if (ctx.params.runs - stack.slice(0, idx).filter((c) => c.prAt !== null).length < 2) return false;
  const upTo = new Set(stack.slice(0, idx + 1).flatMap((c) => c.members.map((m) => m.number)));
  const above = new Map(stack.slice(idx + 1).flatMap((c) => c.members.map((m) => [m.number, m.head] as const)));
  return ctx.queue.some((w) => !upTo.has(w.item.number) && !ctx.gone?.has(`${w.item.number}@${w.head}`) && (above.get(w.item.number) ?? w.head) === w.head);
}

/**
 * Moves red car `car` to the top of the train while its failure is diagnosed (its triage runs, or it waits for its culprit call or,
 * with its failure read and new against the green car right under it, for a lower car that still runs), so the other PRs do not wait
 * for the diagnosis: the car and every car above it end, and the PRs of the cars above with the PRs that wait in no car are packed on
 * its base and start at once (outside.ts rebuildFrom, as after an ejection).
 * Its own PRs, those still queued at their car heads and the one its running triage took out of the queue, are built as one car on
 * top of them, with this car as its parent. That car is `moved` and carries the triage, the culprit call, the reruns and the wait
 * note, so the verdict is read and carried out on it; its PRs do not leave the train, so the triage goes on. The train after
 * and the moved car (null when its PRs could not be built on top: a repin below holds them out, or none is left in the queue), or
 * null when the car is not in the stack and nothing moved.
 */
async function moveRed(ctx: PassCtx, train: Train, car: Car, o: FailureOptions): Promise<{ train: Train; car: Car | null } | null> {
  const idx = stackOf(train).findIndex((c) => c.id === car.id);
  if (idx < 0) return null;
  // The wait note on the red car (applyVerdict, carFixed) goes with it (outside.ts carryOf).
  const onTop = await movedOnTop(ctx, car);
  const reason = `its CI failed, and its PRs move to the top of the landing queue while the failure is diagnosed; the other PRs are rebuilt on its base`;
  ctx.log(`  ${car.branch}: ${reason}`);
  const after = await rebuildFrom(ctx, train, idx, car.base, { text: `Closing: ${reason}.`, cause: "below" }, { ...o.rebuild, pack: true, onTop });
  const top = stackOf(after).at(-1);
  return { train: after, car: top?.moved && top.parentId === car.id ? top : null };
}

/**
 * Before moved car `car` is rebuilt with the fix of its triage `task`: the fix is recorded again onto the commit before its last PR's
 * merge in this car. The triage made it on the tip of the red car the car moved from, whose commit before that merge the rebuild on
 * this car's base does not have, so the car builder would not find it (resolve.ts carFixLookup). Null when it is recorded there; else
 * why it could not be, and the rebuild would not find the fix.
 */
async function fixOntoMoved(ctx: PassCtx, car: Car, task: Task): Promise<string | null> {
  const last = car.members[car.members.length - 1];
  const commit = task.result?.carFix?.commit;
  if (!last || !commit) return "the triage's result names no fix commit";
  const fix = (await carFixesAt(ctx.db, { repo: ctx.repo, number: last.number }, last.head)).find((f) => f.commit === commit);
  if (!fix) return `no car fix of #${last.number} is recorded for commit ${commit.slice(0, 7)}`;
  const parent = await ctx.git.git(["rev-parse", "--verify", "--quiet", `${car.tip}^1`]);
  const base = parent.code === 0 ? parent.stdout.trim() : "";
  if (!base) return `the car's tip ${car.tip.slice(0, 7)} is not in the cache`;
  if (fix.base === base) return null;
  await addCarFix(ctx.db, ctx.repo, { number: fix.number, head: fix.head, base, tip: car.tip, commit: fix.commit, jobs: fix.jobs, remote: fix.remote, branch: fix.branch, car: car.id, at: ctx.now.toISOString(), taskId: null });
  return null;
}

const isPaused = (c: Car): boolean => c.summary?.startsWith(PAUSED_NOTE) === true;

/**
 * Cancels the CI of every car above red car `car` whose CI started and that is not paused yet, and marks it paused, while the car's
 * triage session runs: a fix, an ejection or a split rebuilds or ends the cars above, and otherwise they are rebuilt as they were
 * (resumePaused). Called again each pass the session runs, so cars stacked meanwhile are paused too.
 */
async function pauseAbove(ctx: PassCtx, train: Train, car: Car): Promise<void> {
  if (ctx.dryRun) return;
  const idx = train.cars.findIndex((c) => c.id === car.id);
  const above = train.cars.slice(idx + 1).filter((c) => c.burstId !== null && c.state === "open" && !isPaused(c));
  if (!above.length) return;
  const at = ctx.now.toISOString();
  const summary = `${PAUSED_NOTE} (${car.branch})`;
  for (const c of above) {
    try {
      await ctx.ci.cancel(c);
    } catch (e) {
      ctx.log(`  ${c.branch}: its CI could not be cancelled: ${String((e as Error).message ?? e).replace(/\s+/g, " ").slice(0, 160)}`);
    }
  }
  await updateCars(ctx.db, ctx.repo, above.map((c) => ({ id: c.id, at, set: { summary }, onlyIf: ACTIVE_BATCH })));
  ctx.log(`  ${car.branch}: the CI of ${above.length} car${above.length === 1 ? "" : "s"} above it is cancelled while it is red`);
}

/**
 * Whether red car `c` holds the cars above it paused: its triage runs, or made a fix the car is about to be rebuilt with, and the
 * wait for it (fixUntil) has not ended.
 */
async function holdsPause(ctx: PassCtx, c: Car, readings: ReadonlyMap<number, CarCiReading>): Promise<boolean> {
  if (readings.get(c.id)?.state !== "failed" || c.fixAt === null || ctx.now.toISOString() >= fixUntil(ctx, c.fixAt)) return false;
  const task = await carFixTask(ctx, c);
  return !!task && (isLive(task) || (task.state === "done" && task.outcome === "pushed"));
}

/**
 * The paused cars come back once no car below the lowest of them holds them (holdsPause: the triage ended with no fix, or its wait
 * ran out), and every car below has a reading (a read that failed waits for the next pass): that car and every car above it are
 * rebuilt on the same base, which starts their CI again. The train after, or null when nothing came back. Cars the red car's verdict
 * ended or rebuilt are no longer in the train.
 */
async function resumePaused(ctx: PassCtx, train: Train, readings: ReadonlyMap<number, CarCiReading>, o: FailureOptions): Promise<Train | null> {
  if (ctx.dryRun) return null;
  const stack = stackOf(train);
  const from = stack.findIndex(isPaused);
  if (from < 0) return null;
  const below = stack.slice(0, from);
  if (below.some((c) => !readings.has(c.id))) return null;
  for (const c of below) if (await holdsPause(ctx, c, readings)) return null;
  const reason = "the car below it is no longer in its model triage, so the cars paused for it run their CI again";
  ctx.log(`  ${stack[from]!.branch}: ${reason}`);
  return await rebuildFrom(ctx, train, from, stack[from]!.base, { text: `Closing: ${reason}.`, cause: "below" }, o.rebuild ?? {});
}

/** Carries out `verdict` for red car `car`. Returns the train after. */
export async function applyVerdict(ctx: PassCtx, train: Train, car: Car, reading: CarCiReading, facts: RedFacts, verdict: FailureVerdict, o: FailureOptions = {}): Promise<Train> {
  const at = ctx.now.toISOString();
  const note = async (summary: string): Promise<void> => {
    if (car.summary === summary || ctx.dryRun) return;
    await updateCars(ctx.db, ctx.repo, [{ id: car.id, at, set: { summary }, onlyIf: ACTIVE_BATCH }]);
    ctx.log(`  ${car.branch}: ${summary}`);
  };
  const dry = async (would: string, members: readonly CarMember[] = car.members): Promise<Train> => {
    for (const m of members) await ctx.emit({ kind: "dry-run", item: { repo: ctx.repo, number: m.number }, head: m.head, would });
    return train;
  };
  if (verdict.kind === "wait") { await note(WAIT_NOTE[verdict.why]); return train; }
  if (verdict.kind === "car-fix") return (await askCarFix(ctx, train, car, facts, o)) ?? train;
  if (verdict.kind === "outside") {
    const summary = `${OUTSIDE_NOTE}: ${verdict.failing.slice(0, 3).map((t) => t.id).join(", ")}; CI runs once on the default branch's tip`;
    if (ctx.dryRun) return dry(`wait: ${summary}`);
    await note(summary);
    await handleRedMain(ctx, train, car, verdict.failing);
    return train;
  }
  const idx = train.cars.findIndex((c) => c.id === car.id);
  const below = idx > 0 ? train.cars[idx - 1]! : null;
  const above = train.cars.slice(idx + 1).filter((c) => c.burstId !== null);
  const start = o.start ?? startLayers;

  if (verdict.kind === "rerun") {
    const why = verdict.why === "known-flake" ? "only known flakes of the repo failed" : verdict.why === "model-flake" ? "a model read judges the failure a flake" : "it holds one PR";
    if (ctx.dryRun) return dry(`rerun the failed jobs of car ${car.branch} once: ${why}`);
    await requeue(ctx, facts.wrong);
    // GitHub reruns the failed jobs of a run only once it has ended: the runs still going are cancelled, and their jobs are rerun
    // by a later pass, once the cancel went through (GitHub refuses a rerun while a run is still being cancelled).
    if (reading.runs.some((r) => r.completedAt === null && !r.cancelled)) {
      const cancelled = await ctx.ci.cancel(car);
      await note(cancelled
        ? `its CI failed (${why}); its runs still going are cancelled, and its failed jobs are rerun once they ended`
        : `its CI failed (${why}); its runs still going could not be cancelled, and its failed jobs are rerun once they ended on their own`);
      return train;
    }
    // A paused member's car gets no grant for the rerun. That is no refusal of GitHub's: the rerun is not asked, so it neither
    // counts as used nor runs out of time while the pause holds.
    const held = await pausedMembers(ctx, car.members);
    if (held.length) {
      await note(`its CI failed (${why}); its failed jobs are rerun once ${list(held.map((m) => m.number))} ${held.length === 1 ? "is" : "are"} back in the merge queue after the merge pause`);
      return train;
    }
    const started = await ctx.ci.rerunFailed(car, verdict.runIds);
    if (started === "again") {
      // The bound counts from the car's first refused try, as rerunFailed stored it: this one, when none was refused before.
      const refusedAt = (await loadCars(ctx.db, [car.id])).get(car.id)?.rerunRefusedAt ?? car.rerunRefusedAt ?? at;
      const until = new Date(Date.parse(refusedAt) + RERUN_REFUSED_MAX_MS).toISOString().slice(11, 16);
      await note(`its CI failed (${why}); the rerun of its failed jobs was refused and is asked again until ${until} UTC, then counts as used`);
      return train;
    }
    if (started === "used") {
      // No rerun can start: the car is decided again as one whose rerun was used (a car of one ejects its PR), in this same pass.
      const used: Car = { ...car, ciReruns: car.ciReruns + 1, ciRerunAt: null, rerunRefusedAt: null, summary: `its CI failed (${why}); its failed jobs could not be rerun, so its rerun counts as used` };
      await updateCars(ctx.db, ctx.repo, [{ id: car.id, at, set: { ciReruns: used.ciReruns, ciRerunAt: null, rerunRefusedAt: null, firstFailedAt: car.firstFailedAt, failedJob: car.failedJob, summary: used.summary }, onlyIf: ACTIVE_BATCH }]);
      ctx.log(`  ${car.branch}: ${used.summary}`);
      const next = await loadTrain(ctx.db, ctx.repo);
      // The PRs that were wrong were sent back above; the decision again must not send them back twice.
      const rest = { ...facts, wrong: [] };
      return applyVerdict(ctx, next, used, reading, rest, await verdictOf(ctx, next, used, reading, rest, idx), o);
    }
    await updateCars(ctx.db, ctx.repo, [{ id: car.id, at, set: { ciReruns: car.ciReruns + 1, ciRerunAt: at, rerunRefusedAt: null, firstFailedAt: null, failedJob: null, summary: `its CI failed (${why}); its failed jobs are rerun once` }, onlyIf: ACTIVE_BATCH }]);
    ctx.log(`  ${car.branch}: ${why}; reran its failed jobs once`);
    return await loadTrain(ctx.db, ctx.repo);
  }

  if (verdict.kind === "eject") {
    const names = verdict.culprits.map((c) => c.number);
    const summary = `its CI failed; ${list(names)} ${names.length === 1 ? "is" : "are"} ejected and the cars behind are rebuilt without ${names.length === 1 ? "it" : "them"}`;
    if (ctx.dryRun) {
      for (const c of verdict.culprits) await ctx.emit({ kind: "dry-run", item: { repo: ctx.repo, number: c.number }, head: c.head, would: `eject from car ${car.branch}: ${c.reason}` });
      return train;
    }
    await requeue(ctx, facts.wrong);
    await recordEjections(ctx.db, verdict.culprits.map((c) => ({ repo: ctx.repo, number: c.number, head: c.head, car: c.car, at, source: c.source, reason: c.reason })));
    const failingOf = (id: number): FailingTest[] => (id === car.id ? (facts.failing === "unread" ? [] : facts.failing) : facts.above.find((a) => a.car.id === id)?.failing ?? []);
    for (const c of verdict.culprits) {
      await ctx.emit({ kind: "ejected", item: { repo: ctx.repo, number: c.number }, head: c.head, car: c.car, source: c.source, reason: c.reason, failing: failingOf(c.car) });
    }
    ctx.log(`  ${car.branch}: ejected ${verdict.culprits.map((c) => `#${c.number} (${c.source}: ${c.reason})`).join("; ")}`);
    // The rebuild ends the red car and every car above it and rebuilds their other PRs at once (outside.ts). The culprits leave
    // through their `ejected` event, not as PRs back in the queue.
    const drop = new Set(names);
    const quiet: PassCtx = { ...ctx, emit: (e) => (e.kind === "left-car" && drop.has(e.item.number) ? Promise.resolve() : ctx.emit(e)) };
    await rebuildFrom(quiet, train, stackOf(train).findIndex((c) => c.id === car.id), car.base, { text: `Closing: ${summary}.`, cause: "ejected" }, { ...o.rebuild, drop, pack: true });
    await updateCars(ctx.db, ctx.repo, [{ id: car.id, at, set: { state: "failed", summary } }]);
    return await loadTrain(ctx.db, ctx.repo);
  }

  // split
  const parts = verdict.parts;
  if (ctx.dryRun) return dry(`split car ${car.branch} into ${parts.length} stacked parts`);
  await requeue(ctx, facts.wrong);
  const summary = `its CI failed and no PR was named; split into ${parts.length} stacked parts`;
  await endCars(ctx, [
    { car, state: "split", summary },
    ...above.map((c) => ({ car: c, state: "superseded" as const, summary: `the car below it (${car.branch}) failed and was split`, rebuildReason: "below" as const })),
  ]);
  const byNumber = new Map(ctx.queue.map((w) => [w.item.number, w]));
  const still = (m: CarMember): boolean => byNumber.get(m.number)?.head === m.head;
  for (const m of car.members) if (!still(m)) await ctx.emit({ kind: "left-car", item: { repo: ctx.repo, number: m.number }, car: car.id, reason: "it left the queue or has a new head" });
  // The cars above go back to the queue: the close rule stacks them again on the parts within the runs left.
  for (const c of above) for (const m of c.members) await ctx.emit({ kind: "left-car", item: { repo: ctx.repo, number: m.number }, car: c.id, reason: `the car below it (${car.branch}) failed and was split` });
  const layers = parts.map((p) => p.filter(still).map((m) => ({ number: m.number, head: m.head }))).filter((l) => l.length);
  if (layers.length) await start(ctx, { below, belowCount: idx, base: car.base, root: car.root, layers, splitOf: car.id, why: `a part of ${car.branch}, which failed with no PR named` });
  return await loadTrain(ctx.db, ctx.repo);
}

// ---- outside failures, settled ejections, learned flakes --------------------------------

/** The file of a failure location `file:line`. */
const fileOf = (location: string): string => location.replace(/:\d+(?::\d+)?$/, "");

/**
 * The failures of the red car and the failed cars above it that point outside them (redmain.ts outsideFailures). A failure counts as
 * explained by a car when it names no location, or its location's file is one a PR of the car changes.
 */
async function outsideOf(ctx: PassCtx, car: Car, facts: RedFacts): Promise<FailingTest[]> {
  if (facts.failing === "unread" || car.summary?.startsWith(OUTSIDE_NOTE)) return [];
  const cars = [{ car, failing: facts.failing }, ...facts.above.filter((a) => a.failing.length)];
  try {
    const rows = [];
    for (const c of cars) {
      const files = new Set<string>();
      for (const m of c.car.members) {
        const r = await ctx.git.git(["diff", "--name-only", "--no-renames", `${c.car.base}...${m.head}`]);
        if (r.code === 0) for (const f of r.stdout.split("\n")) if (f.trim()) files.add(f.trim());
      }
      rows.push({ car: c.car, failing: c.failing, explained: c.failing.filter((t) => !t.location || files.has(fileOf(t.location))) });
    }
    return outsideFailures(rows);
  } catch (e) {
    ctx.log(`  ${car.branch}: the outside check failed: ${String((e as Error).message ?? e).replace(/\s+/g, " ").slice(0, 120)}`);
    return [];
  }
}

/**
 * For the cars that read green: the ejections of the eject that built them are settled `held` once the highest car of that rebuild
 * is green (the failure left with the PRs), and a car whose failed jobs were rerun and passed teaches its failures as flakes.
 */
async function settleGreen(ctx: PassCtx, train: Train, readings: ReadonlyMap<number, CarCiReading>): Promise<void> {
  if (ctx.dryRun) return;
  for (const car of train.cars) {
    if (readings.get(car.id)?.state !== "green") continue;
    if (car.parentId !== null && topOfLineage(train, car)) {
      const lineage = await lineageOf(ctx, car);
      if (lineage.length) { await settleEjections(ctx.db, ctx.repo, lineage.map((e) => e.id), "held"); ctx.log(`  ${car.branch}: green without ${list(lineage.map((e) => e.number))}: their ejections held`); }
    }
    if (car.ciReruns > 0) {
      // What failed before the rerun is the read stored then; a read of the green tip now names nothing that failed.
      const stored = await loadPrHeadFailures(ctx.db, ctx.repo, car.tip);
      if (stored?.state !== "read" || !car.ciRerunAt || stored.readAt > car.ciRerunAt) continue;
      const failing = storedFailing(stored.keys);
      await learnFlakes(ctx.db, ctx.repo, car.tip, passedSince(failing, new Set(failing.flatMap((t) => (t.check ? [t.check] : [])))), ctx.now);
    }
  }
}

/**
 * Handles the train's red cars (`readings` holds every car's reading by id): the lowest red car is decided and carried out (the cars
 * above it hold its PRs, so their own turn comes after it). Green cars settle the ejections behind them first. Returns the train after.
 */
export async function handleFailures(ctx: PassCtx, train: Train, readings: ReadonlyMap<number, CarCiReading>, o: FailureOptions = {}): Promise<FailureOutcome> {
  await settleGreen(ctx, train, readings);
  // After the red car's turn: a verdict that ends or rebuilds the paused cars leaves nothing to resume.
  const after = await handleLowestRed(ctx, train, readings, o);
  const resumed = await resumePaused(ctx, after.train, readings, o);
  const out = resumed ?? after.train;
  const known = after.red ?? await movedInTriage(ctx, out, readings);
  const red = known && out.cars.some((c) => c.id === known.id) && await redHolds(ctx, known) ? known : null;
  return { train: out, red };
}

/**
 * A moved car (moveRed) whose triage still runs, or made a fix it is about to be rebuilt with, within its wait: it holds the red car's
 * PRs, so it does not land as it is, even while its own CI runs. Its hold counts from the red car's first failed job.
 */
async function movedInTriage(ctx: PassCtx, train: Train, readings: ReadonlyMap<number, CarCiReading>): Promise<Car | null> {
  for (const c of stackOf(train)) {
    if (readings.get(c.id)?.state !== "green" && await triageWaits(ctx, c)) return c;
  }
  return null;
}

/** Whether moved car `car`'s triage still runs, or made a fix it is about to be rebuilt with, within the car's wait. */
async function triageWaits(ctx: PassCtx, car: Car): Promise<boolean> {
  if (!car.moved || car.fixAt === null || ctx.now.toISOString() >= fixUntil(ctx, car.fixAt)) return false;
  const task = await carFixTask(ctx, car);
  return !!task && (isLive(task) || (task.state === "done" && task.outcome === "pushed"));
}

/**
 * Whether moved car `car` waits to start its CI, which needs every PR in the merge queue: its `gone` PRs are the one its triage took
 * out of the queue while the session runs (moveRed of a car whose triage already ran), and the wait for the triage has not ended: the
 * session runs, or has ended and the PR is not back in the queue yet. Once the wait ended, a session still running is cancelled
 * (`car-fix-ended`); the PR comes back to the queue, and the car starts.
 */
export async function waitsForTriage(ctx: PassCtx, car: Car, gone: readonly CarMember[]): Promise<boolean> {
  if (!car.moved || car.fixTask === null || car.fixAt === null || gone.length !== 1) return false;
  const task = await loadTask(ctx.db, car.fixTask);
  const m = gone[0]!;
  if (!task || task.item.number !== m.number || task.headAtStart !== m.head) return false;
  const until = fixUntil(ctx, car.fixAt);
  // An ended session's PR comes back to the queue once the core read its end (as carFixed waits for it), within the wait.
  if (!isLive(task)) return ctx.now.toISOString() < until;
  if (ctx.now.toISOString() >= until && !ctx.dryRun) {
    await ctx.emit({ kind: "car-fix-ended", item: { repo: ctx.repo, number: m.number }, head: m.head, car: task.trigger.carFix?.car ?? car.id, reason: `the car's wait for it ended at ${until.slice(11, 16)} UTC` });
  }
  return true;
}

/** How long a red car keeps new cars off it, from its first failed job: whatever it waits for, cars stack on it again after that. */
export const redHoldMs = (ciMs: number): number => Math.max(RED_HOLD_MIN_MS, 2 * ciMs);
/**
 * When the hold of red car `car` started: its first failed job. A car failed through its build stores no firstFailedAt; its last update
 * stands in, so every hold ends. A moved car's hold counts from the red car it moved from: it carries no first failed job of its own
 * until its fresh CI fails.
 */
async function redSince(ctx: PassCtx, car: Car): Promise<string> {
  const from = await movedFrom(ctx.db, car);
  return from.firstFailedAt ?? from.updatedAt;
}
const redHolds = async (ctx: PassCtx, car: Car): Promise<boolean> => ctx.now.getTime() < Date.parse(await redSince(ctx, car)) + redHoldMs(ctx.params.ciMs);

/**
 * Whether red car `car` of `train`, as the last pass left it, keeps waiting PRs off it, as pass step 5 would: within its hold
 * (redHolds), either it failed and waits for a car below that still runs (its stored summary is that wait's note, and a car below
 * has no failed job yet), or it is a moved car whose triage still runs (movedInTriage). A moved car waits for the car below only
 * once its own CI failed (its own first failed job): the note it carried over from the red car it moved from holds nothing before.
 * Read before the pass's failure step, by a rebuild above it that would otherwise pack them (pass.ts leftQueue), so it reads stored
 * facts, not the cars' readings: the note of a wait that ended holds nothing. The culprit call and the default branch's rerun hold no
 * new car off a red car anywhere.
 */
export async function holdsNewCarsOff(ctx: PassCtx, train: Train, car: Car): Promise<boolean> {
  const idx = train.cars.findIndex((c) => c.id === car.id);
  if (idx < 0) return false;
  if (car.moved && await triageWaits(ctx, car)) return await redHolds(ctx, car);
  // A moved car carries no first failed job (outside.ts carryOf) until its own CI fails, so a carried note alone holds nothing.
  if (car.summary !== WAIT_NOTE["below-running"] || car.burstId === null || car.firstFailedAt === null) return false;
  if (!train.cars.slice(0, idx).some((c) => c.burstId !== null && c.firstFailedAt === null)) return false;
  return await redHolds(ctx, car);
}

/**
 * The train after handleFailures, and the car known not to land as it is (`red`): its new failures stay while it waits for its
 * triage or the car below, for at most redHoldMs from its first failed job. No car is stacked on it (pass.ts): a car on top of it
 * could not land either, and its PRs are packed when the red car is resolved.
 */
export type FailureOutcome = { train: Train; red: Car | null };

/**
 * The waits of a red car that has new failures, or a failure not read yet while a car below still runs, and no rerun coming: it does
 * not land as it is, and no car is stacked on it. Not the culprit call, which no timer bounds, nor a failure unread with no car below
 * running (log-unread).
 */
const RED_WAITS: ReadonlySet<string> = new Set(["below-running"]);

/**
 * The waits of a red car that move it to the top of the train (moveRed), besides its triage. The wait for the car below moves it only
 * once its failure was read and found new (movesOn): until then it may be a known flake, rerun on its own, or a failure the car below
 * has too, so the car stays where it is and the cars above keep their CI.
 */
const MOVE_WAITS: ReadonlySet<string> = new Set(["culprit-call", "below-running"]);

/** Whether wait `verdict` moves the red car with `facts` to the top of the train (MOVE_WAITS). */
const movesOn = (verdict: FailureVerdict, facts: FailureFacts): boolean =>
  verdict.kind === "wait" && MOVE_WAITS.has(verdict.why)
  && (verdict.why !== "below-running" || (facts.failing !== "unread" && facts.failing.length > 0));

/** The lowest red car's turn in handleFailures. Returns the train after. */
async function handleLowestRed(ctx: PassCtx, train: Train, readings: ReadonlyMap<number, CarCiReading>, o: FailureOptions): Promise<FailureOutcome> {
  const idx = train.cars.findIndex((c) => c.burstId !== null && readings.get(c.id)?.state === "failed");
  if (idx < 0) return { train, red: null };
  let car = train.cars[idx]!;
  const reading = readings.get(car.id)!;
  if (car.fixAt !== null) {
    const fixing = await carFixed(ctx, train, car, o);
    if (fixing) return { train: fixing, red: fixing.cars.find((c) => c.id === car.id) ?? null };
  }
  let facts = await failureFacts(ctx, train, car, reading, { ...o, readings });
  if (facts.failing !== "unread" && !facts.failing.length) {
    // Nothing new: the landing decides once everything ended, which a required check that never reports keeps from happening.
    if (reading.unreported?.length && !ctx.dryRun) {
      const summary = `${UNREPORTED_NOTE}: ${reading.unreported.join(", ")}`;
      if (car.summary !== summary) await updateCars(ctx.db, ctx.repo, [{ id: car.id, at: ctx.now.toISOString(), set: { summary }, onlyIf: ACTIVE_BATCH }]);
    }
    return { train, red: null };
  }
  if (facts.failing !== "unread" && !ctx.dryRun) await retireFailedFixes(ctx, car, facts.failing);
  let verdict = await verdictOf(ctx, train, car, reading, facts, idx);
  if (verdict.kind === "car-fix") {
    const asked = await askCarFix(ctx, train, car, facts, o);
    if (asked) return { train: asked, red: asked.cars.find((c) => c.id === car.id) ?? null };
    // No triage of the car started: it is handled as a car whose triage was asked.
    car = { ...car, fixAt: car.fixAt ?? ctx.now.toISOString() };
    facts = await failureFacts(ctx, train, car, reading, { ...o, readings });
    verdict = await verdictOf(ctx, train, car, reading, facts, idx);
  }
  // A rebuilt car at the top of its rebuild that fails, but not the way its parent did: the ejections behind it held.
  if (verdict.kind !== "wait" && !facts.wrong.length && !facts.belowRunning && car.parentId !== null && topOfLineage(train, car) && !ctx.dryRun) {
    const lineage = await lineageOf(ctx, car);
    if (lineage.length) await settleEjections(ctx.db, ctx.repo, lineage.map((e) => e.id), "held");
  }
  const after = await applyVerdict(ctx, train, car, reading, facts, verdict, o);
  // A car that waits for its culprit call, or for the car below with a new failure read, moves to the top, so the other PRs do not
  // wait with it. One whose failure is unread while the car below runs stays: the cars above keep running.
  if (movesOn(verdict, facts) && movable(ctx, after, car)) {
    const moved = await moveRed(ctx, after, car, o);
    if (moved) return { train: moved.train, red: null };
  }
  const red = verdict.kind === "wait" && RED_WAITS.has(verdict.why) ? after.cars.find((c) => c.id === car.id) ?? null : null;
  return { train: after, red };
}

/**
 * decideFailure for the lowest red car, with a failure that points outside the cars sent to the red-main check (redmain.ts), before
 * the triage is asked or a car with no culprit is split. A car whose triage was asked had that check before it.
 */
async function verdictOf(ctx: PassCtx, train: Train, car: Car, reading: CarCiReading, facts: RedFacts, idx: number): Promise<FailureVerdict> {
  const verdict = decideFailure(car, reading, facts, { ...ctx.params, runs: Math.max(2, ctx.params.runs - idx) });
  if (facts.failing === "unread") return verdict;
  if (verdict.kind !== "car-fix" && (!noCulprit(verdict) || car.fixAt !== null)) return verdict;
  // A failure whose job passed on the default-branch commit the cars are built on came in with the cars' PRs: it neither points
  // outside nor waits for main's CI.
  const own = await passedOnRoot(ctx, car.root);
  const open = facts.failing.filter((f) => !own(f));
  // A car already sent to the red-main check waits for the run on the default branch's tip before it is split or ejected.
  if (open.length && car.summary?.startsWith(OUTSIDE_NOTE)) {
    if (await mainRerunWaits(ctx, train, car, open, car.updatedAt)) return { kind: "wait", why: "main-rerun" };
  } else if (open.length) {
    const out = await outsideOf(ctx, car, { ...facts, failing: open, above: facts.above.map((a) => ({ ...a, failing: a.failing.filter((f) => !own(f)) })) });
    if (out.length) return { kind: "outside", failing: out };
  }
  return verdict;
}
