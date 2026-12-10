// One pass of a repo's train: the cut-over of cars from before the train, an outside push, a landing whose records were not written,
// members that left the queue, the cars' runs read to their first failed job, failure handling, the landing, the close rule, build
// and start, the sweep. Each step is its own module; this one orders them and tells the core where each PR stands.
//
// Safety: the default branch moves only to a car tip that is green on that exact commit, or whose ended runs fail nothing new against
// the failing set the default branch itself has at its head (never against a car below's failing set the branch does not have).
import { loadCarRepin, loadCars, loadEndedCarBranches, loadOutsideSeen, loadPublishFailures, loadTrain, loadTrainMarks, openBurst, openSuccessMergeChecks, saveOutsideSeen, saveTrainMarks, updateCars, type LaneHolder, type TrainMarks } from "../../data/merge/index.ts";
import { ACTIVE_BATCH } from "../../data/merge/types.ts";
import { liveOwnSideResolutions } from "../../data/task/index.ts";
import type { Db } from "../../db/index.ts";
import { exec } from "../../github/exec.ts";
import { branchOf, mainHeadOf } from "../../github/fork.ts";
import { fixupDir } from "../../github/git.ts";
import { pipelineActor } from "../../github/pipeline-account.ts";
import type { FailingTest, ItemKey } from "../../item/contract.ts";
import { mainFailingAt, newAgainst } from "../../mainci/no-new.ts";
import { ownerOf } from "../../owners.ts";
import { codeVersion, loadCoreHealth } from "../../runner/core-health.ts";
import { CAR_PUBLISH_BACKOFF_MIN, CAR_PUBLISH_RETRY_MIN, CAR_PUBLISH_TRIES, HEAD_UNREADABLE_RETRY_MIN } from "../../stages/registry.ts";
import { BatchGit } from "../batch-git.ts";
import { queueAuthors } from "./authors.ts";
import { buildBurst, buildCar, fixesOf, type BurstCar, type LaterPr } from "./build.ts";
import { githubCarCi, heldForTriage, MEMBER_LEFT, NOT_GRANTED, silentCar, TIP_MISSING, UNREPORTED_NOTE } from "./ci.ts";
import { closeRule } from "./close.ts";
import type { CarChange, CarPlace, MergeEvent, TrainPassResult } from "./events.ts";
import { handleFailures, holdsNewCarsOff, rebuildWithTriageFix, waitsForTriage, type FailureOptions } from "./failure.ts";
import { isRateLimited } from "../../github/unsent.ts";
import { land, landedAlready, planLanding, singleLanding, SINGLE_NOTE } from "./land.ts";
import { handleOutside, isOutsidePush, outsideSettle, pausedOnStart, rebuildFrom, rebuildUnder, stackOf, stranded, triageMoved, type RebuildOptions } from "./outside.ts";
import { loadParams } from "./params.ts";
import { carFixLookup, resolutionAsks, resolutionLookup, resolutionWaitsOf } from "./resolve.ts";
import { advanceRepin, repinAsked, repinEnvFor, repinFailedText, repinHook, type RepinProgress } from "./repin.ts";
import { aloneOf, staleRisk } from "./risk.ts";
import { placesOf } from "./status.ts";
import { BRANCH_SWEEP, sweep } from "./sweep.ts";
import type { Car, CarCi, CarCiReading, CarMember, CloseDecision, CloseWait, InFlight, NewCar, Params, PassCtx, QueueWait, Train, TrainDeps, Waiting } from "./types.ts";

export type PassOptions = {
  /** The merge job that holds the repo's merge lane for this pass (PassCtx.lane). */
  lane?: LaneHolder;
  /** Applies each event as it happens and is awaited before the pass goes on; the events also come back in the result. */
  emit?: (e: MergeEvent) => Promise<void>;
  log?: (line: string) => void;
  /** The repo runs dry (merge_dry_run): work out the next car, write nothing to GitHub. */
  dryRun?: boolean;
  /** Failure handling's seams (the model read, log reads, the rebuild's builder); tests and the simulator replace them. */
  failure?: FailureOptions;
  /**
   * PRs held out of the queue only by a merge pause or unread pins, with the head each was queued at (ItemRow.mergePaused): their
   * cars keep them (PassCtx.paused).
   */
  paused?: ReadonlyMap<number, string>;
  /**
   * True once the job's time is up (StepContext.timeUp). Asked in step 6 before each new place after the first: once true, the
   * places not told wait for the next pass, which starts telling at the first of them (placeFrom), and the pass has `left`.
   * Steps 1–5 always finish once started: they write car rows together with their events, and every pass that starts builds
   * the queue's next car, however late in the job. The stale CI read before them stops reading once it is true (risk.ts staleRisk).
   */
  timeUp?: () => Promise<boolean>;
};

/** The closing comment of the cars the code before the train built: the first pass supersedes them. */
export const CUTOVER_NOTE = "the merge queue moved to the landing queue";
/** The summary start of a car that ended because its CI did not start (registry "Car publish retry"); the backoff counts them. */
export const PUBLISH_FAILED_NOTE = "its CI did not start after";

export async function defaultTrainDeps(): Promise<TrainDeps> {
  const { Client } = await import("../../mirror.ts");
  return { exec, querier: new Client(1000, undefined, { waits: false }), afterLanding: new Client(0, undefined, { waits: false }), now: () => new Date(), root: fixupDir(), mainHead: mainHeadOf };
}

const short = (sha: string): string => sha.slice(0, 7);
const oneLine = (s: string, n = 200): string => s.replace(/\s+/g, " ").trim().slice(0, n);
const key = (repo: string, number: number): ItemKey => ({ repo, number });
const errorOf = (e: unknown): string => oneLine(String((e as Error)?.message ?? e), 160);

/**
 * One pass over `repo` with its queue in rank order (`queueOf`, src/merge/adapter.ts). Every queued PR comes out of it in a car or
 * with the close rule's wait (`car-place`), so none waits without a named reason, except when the job's time runs out while it
 * tells the places (`o.timeUp`): the PRs not told yet keep their last place until the next pass tells them, and the result has
 * `left`. `deps` replaces GitHub, git and the clock (the simulator passes its own `ci` and `exec`).
 */
export async function trainPass(db: Db, repo: string, queued: readonly Waiting[], o: PassOptions = {}, deps?: TrainDeps): Promise<TrainPassResult> {
  const d = deps ?? await defaultTrainDeps();
  const log = o.log ?? console.log;
  const dryRun = !!o.dryRun;
  const now = d.now();
  const events: MergeEvent[] = [];
  // PRs ejected or landed in this pass are still in its queue snapshot; the core dequeues them as it applies `ejected` and `merged`,
  // so no new car takes them.
  const gone = new Set<string>();
  const emit = async (e: MergeEvent): Promise<void> => {
    if (e.kind === "ejected" || e.kind === "merged" || (e.kind === "refused" && e.repin)) gone.add(`${e.item.number}@${e.head}`);
    if (e.kind === "dry-run" && !dryLineNew(repo, e)) return;
    if (e.kind === "car-place" && !placeNew(repo, e.item.number, e.head, e.place)) return;
    if (e.kind === "joined-car") placeNew(repo, e.item.number, e.head, e.place);
    events.push(e);
    if (o.emit) await o.emit(e);
  };
  const git = new BatchGit(d.exec, d.root, repo);
  const ci: CarCi = d.ci ?? githubCarCi(db, d, { log });
  // The repo's parameters, its train, its default branch, the outside push series it waits on (stored in merge_repo_state: each
  // merge job may run in a process of its own) and the later steps' reads (PassCtx.early), in one wave.
  const [params, before, branch, seen, openChecks, ended, stored] = await db.together(() => Promise.all([
    loadParams(db, repo, now), loadTrain(db, repo), branchOf(db, repo), dryRun ? Promise.resolve(null) : loadOutsideSeen(db, repo),
    dryRun ? Promise.resolve(null) : openSuccessMergeChecks(db, repo), dryRun ? Promise.resolve(null) : loadEndedCarBranches(db, repo, BRANCH_SWEEP * 5),
    loadTrainMarks(db, repo),
  ]));
  // A release reads every head again and tries every car of one again: marks another code version noted are forgotten, except the
  // stale CI answers (a git read of each PR head, which no release changes).
  const marks: TrainMarks = stored.version === codeVersion() ? stored : { version: codeVersion(), unreadable: {}, single: {}, stale: stored.stale };
  const early = openChecks && ended ? { early: { openChecks, ended, cars: new Set(before.cars.map((c) => c.id)) } } : {};
  const mainHead = await d.mainHead(repo, branch);
  // The stale-CI risk (risk.ts) reads git once the default branch head is known: the close and every repack see the same reasons. Its
  // read is bounded by its share of the pass and by the job's time; its answers are kept in the marks, stored by the pass's marks
  // write (forgetUnreadable, or before an early return).
  const stale = mainHead ? await staleRisk(git, repo, branch, mainHead, queued, marks.stale, log, o.timeUp ? { timeUp: o.timeUp } : {}) : { queue: [...queued], changed: false };
  const queue = stale.queue;
  const ctx: PassCtx = { db, repo, deps: d, ci, git, params, queue, now, emit, log, dryRun, gone, ...(o.paused?.size ? { paused: o.paused } : {}), ...(o.lane !== undefined ? { lane: o.lane } : {}), ...early, marks };

  // A repo in dry run stays frozen: its cars are left as they are until dry run goes off, the cut-over included.
  let train = dryRun ? before : await cutOver(ctx, before);
  if (!mainHead) {
    log(`merge ${repo}: the default branch head could not be read; the train waits for the next pass`);
    return { events, cars: [] };
  }
  // 1. An outside push first: it records the head on first sight, and rebuilds the train on a head it did not put there once the
  // default branch settled. While it settles nothing lands or starts: every car stands on the old head; their CI runs on.
  const rebuild: RebuildOptions = o.failure?.rebuild ?? {};
  if (await isOutsidePush(ctx, train, mainHead)) {
    if (!dryRun && stackOf(train).length) {
      const settle = outsideSettle(seen, mainHead, now);
      if (settle.seen !== seen) await saveOutsideSeen(db, repo, settle.seen, now.toISOString());
      if (settle.until) {
        log(`merge ${repo}: the default branch moved to ${short(mainHead)} outside the merge queue; the train is rebuilt on it once it stays there, at ${settle.until.slice(11, 16)} UTC at the latest`);
        if (stale.changed) await saveMarks(ctx);
        return { events, cars: await carChanges(db, repo, before, await loadTrain(db, repo)) };
      }
    }
    // The rebuild's saveMainMark ends the series in the write that accepts the head; one that could not run keeps it, so the next
    // pass tries again at once.
    train = await handleOutside(ctx, train, mainHead, rebuild);
  } else {
    // The default branch is back at the head the train accepted (or at one of its own landings): the series waited on ends.
    if (seen) await saveOutsideSeen(db, repo, null, now.toISOString());
    if (!train.main) train = { ...train, main: { sha: mainHead, by: "outside", at: now.toISOString() } };
    // Cars on a head the default branch is not at, with the mark already on the new head: rebuilt as for an outside push.
    if (stranded(train, mainHead)) {
      log(`merge ${repo}: the train's bottom car is not built on the default branch head ${short(mainHead)}`);
      train = await handleOutside(ctx, train, mainHead, rebuild);
    }
  }
  if (!dryRun && stranded(train, mainHead)) {
    // The rebuild did not happen (the head could not be fetched): no car lands or stacks on the old head; the next pass tries again.
    log(`merge ${repo}: the train waits to be rebuilt on ${short(mainHead)}`);
    if (stale.changed) await saveMarks(ctx);
    return { events, cars: await carChanges(db, repo, before, await loadTrain(db, repo)) };
  }
  // A car with new failures that waits for its triage, its model read or the car below: nothing is stacked on it (step 5).
  let red: Car | null = null;
  if (!dryRun) {
    // 2. A landing that pushed but did not record; cars a member left (it is no longer queued at its car head); cars whose CI did
    // not start; every car's runs.
    train = await landedAlready(ctx, train, mainHead);
    train = await leftQueue(ctx, train, rebuild);
    train = await startPending(ctx, train, rebuild);
    const read = await readCars(ctx, train, rebuild);
    train = read.train;
    // 3. Failures, with every car's reading, before the landing reads which cars count green.
    const readTrain = train;
    const handled = await handleFailures(ctx, train, read.readings, o.failure);
    train = handled.train;
    red = handled.red;
    // 4. The landing: the highest car that counts green, or a lone PR whose own head is green on the default branch. A car the
    // failure step reran, rebuilt or ended has no reading that describes its runs any more, so it does not land in this pass.
    const green = await greenCars(ctx, train, stillRead(readTrain, train, read.readings), mainHead);
    // A car whose own CI failed this pass is not carried under a green car above it, also when the failure step reran it.
    const failed = new Set([...read.readings].filter(([, r]) => r.state === "failed").map(([id]) => id));
    let plan = planLanding(train, green, mainHead, failed);
    if (plan.kind === "none" && !train.cars.length) {
      // PRs ejected or landed in this pass are still in the queue snapshot: none of them lands as a car of one.
      const first = ctx.queue.find((w) => !gone.has(`${w.item.number}@${w.head}`));
      if (await singleDue(ctx, first, mainHead)) plan = await singleLanding(ctx, train, mainHead, gone);
    }
    if (plan.kind !== "none") {
      const from = events.length;
      train = await land(ctx, train, plan);
      // A PR that left a car while it landed (pushed to meanwhile, or refused by the guard) stays out of new cars in this pass.
      const heads = new Map(queue.map((w) => [w.item.number, w.head]));
      for (const e of events.slice(from)) if (e.kind === "left-car" && heads.has(e.item.number)) gone.add(`${e.item.number}@${heads.get(e.item.number)}`);
    }
  }
  // 5. The close rule over the PRs in no car (anything the layers leave out stays waiting), then build and start what it closed. A PR
  // whose head the builder could not read twice in a row stays out of it for a while (TrainMarks `unreadable`).
  await forgetUnreadable(ctx, stale.changed);
  const waitingOf = (t: Train): Waiting[] => {
    const inCar = new Set(t.cars.flatMap((c) => c.members.map((m) => m.number)));
    return queue.filter((w) => !inCar.has(w.item.number) && !gone.has(`${w.item.number}@${w.head}`) && !setAside(ctx, w, now));
  };
  const decision = closeOf(train, waitingOf(train), params, now);
  let wait: CloseWait | null = decision.close ? null : decision.wait;
  const redStays = red !== null && train.cars.some((c) => c.id === red!.id);
  const backoff = decision.close && !dryRun && !redStays ? await publishBackoff(ctx, train) : null;
  if (decision.close && redStays) {
    // A car stacked on a car that does not land as it is cannot land either: its PRs wait to be packed once that car is resolved.
    log(`merge ${repo}: no car is stacked on ${red!.branch}, which failed and does not land as it is`);
    wait = { kind: "red" };
  } else if (backoff?.until) {
    log(`merge ${repo}: cars of the repo did not publish; the next car starts after ${backoff.until.slice(11, 16)} UTC`);
    wait = { kind: "pace", until: backoff.until };
  } else if (backoff) {
    log(`merge ${repo}: ${backoff.failures} cars in a row did not publish; the next car starts once new code is released, the default branch moves or a PR is queued`);
    wait = { kind: "publish" };
  } else if (decision.close) {
    const built = await buildAndStart(ctx, train, decision.layers, train.main?.sha ?? mainHead, branch, rebuild.who);
    train = built.train;
    const after = closeOf(train, waitingOf(train), params, now);
    wait = built.retry ? { kind: "pace", until: new Date(now.getTime() + CAR_PUBLISH_RETRY_MIN[0]! * 60_000).toISOString() }
      : built.repin ? { kind: "repin" }
      : after.close ? { kind: "pace", until: new Date(now.getTime() + params.paceMs).toISOString() } : after.wait;
  }
  if (dryRun) return { events, cars: [] };
  await sweepQuietly(ctx, train);
  // 6. Each PR's place: car n of m with its minutes of CI left, or the close rule's wait. Once the job's time is up the places
  // not told yet wait for the next pass (placeNew marks only those told), which starts at the first of them; every pass tells
  // at least one, so the whole queue is told however late each job's passes run.
  const places = placesOf(train, ctx.queue, wait, params.ciMs, now);
  const behind = await resolutionWaitsOf(db, repo, ctx.queue, train.cars);
  for (const w of ctx.queue) {
    const u = unreadableWait(ctx, w) ?? behind.get(w.item.number) ?? null;
    if (u && places.get(w.item.number)?.in !== "car") places.set(w.item.number, { in: "queue", wait: u });
  }
  const toTell = queue.flatMap((w, at) => {
    const place = places.get(w.item.number);
    return place && !gone.has(`${w.item.number}@${w.head}`) && placeIsNew(repo, w.item.number, w.head, place) ? [{ w, at, place }] : [];
  });
  const from = placeFrom.get(repo);
  const fromAt = from === undefined ? -1 : queue.findIndex((w) => w.item.number === from);
  const start = Math.max(0, toTell.findIndex((t) => t.at >= fromAt));
  let left = false;
  for (const [i, { w, place }] of [...toTell.slice(start), ...toTell.slice(0, start)].entries()) {
    if (i > 0 && o.timeUp && (await o.timeUp())) {
      log(`merge ${repo}: the job's time is up; ${toTell.length - i} places not told yet wait for the next pass`);
      placeFrom.set(repo, w.item.number);
      left = true;
      break;
    }
    await emit({ kind: "car-place", item: w.item, head: w.head, place });
  }
  if (!left) placeFrom.delete(repo);
  return { events, cars: await carChanges(db, repo, before, await loadTrain(db, repo)), ...(left ? { left: true as const } : {}), ...(wait?.until ? { wakeAt: wait.until } : {}) };
}

/** The sweep of ended cars. Cleanup only: a failure here never undoes or hides what the pass did. */
async function sweepQuietly(ctx: PassCtx, train: Train): Promise<void> {
  try {
    await sweep(ctx, train);
  } catch (e) {
    ctx.log(`merge ${ctx.repo}: the sweep of ended cars failed: ${errorOf(e)}; tried again next pass`);
  }
}

/**
 * The repo-level car publish backoff (registry "Car publish backoff"): after cars in a row ended because their CI never started, the
 * next car starts only after each CAR_PUBLISH_BACKOFF_MIN period in turn from the last of them in the last 24 hours; a car whose PR
 * opened ends the series. Past the last period another car starts only once something it depends on changed since the last
 * failure (publishWait). The time the next car may start (`until`), or that it waits for such a change (no `until`); null when it
 * may start now.
 */
async function publishBackoff(ctx: PassCtx, train: Train): Promise<PublishWait | null> {
  const now = ctx.now.getTime();
  const [failures, health] = await ctx.db.together(() => Promise.all([
    loadPublishFailures(ctx.db, ctx.repo, new Date(now - 24 * 3_600_000).toISOString(), PUBLISH_FAILED_NOTE), loadCoreHealth(ctx.db),
  ]));
  return publishWait(failures, { mainAt: train.main?.at ?? null, queuedAt: ctx.queue.map((w) => w.queuedAt), releasedAt: health.releasedAt ?? null }, now);
}

export type PublishWait = { until?: string; failures: number };

/**
 * publishBackoff's rule over what it read: within the series, the period of the window's failures in a row (`count`) from the last
 * of them; past it (`inRow` over the series), a wait with no time that a change after the last failure of the row ends: a
 * release (`releasedAt`), a move of the default branch (`mainAt`), or a PR queued (`queuedAt`).
 */
export function publishWait(f: { count: number; inRow: number; lastAt: string | null; lastInRowAt: string | null }, since: { mainAt: string | null; queuedAt: readonly string[]; releasedAt: string | null }, now: number): PublishWait | null {
  const last = f.lastInRowAt;
  if (last && f.inRow > CAR_PUBLISH_BACKOFF_MIN.length) {
    const changed = (since.mainAt !== null && since.mainAt > last) || since.queuedAt.some((at) => at > last) || (since.releasedAt !== null && since.releasedAt > last);
    return changed ? null : { failures: f.inRow };
  }
  if (!f.count || !f.lastAt) return null;
  const until = Date.parse(f.lastAt) + CAR_PUBLISH_BACKOFF_MIN[f.count - 1]! * 60_000;
  return until > now ? { until: new Date(until).toISOString(), failures: f.count } : null;
}

/** The close rule over `waiting` as the pass and the queue view read it: the cars whose CI runs, and when the newest started. */
export function closeOf(train: Train, waiting: readonly Waiting[], params: Params, now: Date): CloseDecision {
  const running = train.cars.filter((c): c is Car & { prAt: string } => c.prAt !== null && c.burstId !== null);
  const inFlight = running.map((c): InFlight => ({ car: c.id, startedAt: c.prAt, leftMs: Math.max(0, params.ciMs - (now.getTime() - Date.parse(c.prAt))) }));
  const lastStartAt = running.reduce<string | null>((a, c) => (a === null || c.prAt > a ? c.prAt : a), null);
  return closeRule({ now, waiting, inFlight, lastStartAt, params });
}

// ---- steps ----------------------------------------------------------------------

/**
 * The cut-over: every active car the code before the train built (no burst) is superseded, its integration PR closed with
 * CUTOVER_NOTE (which cancels its runs); the sweep deletes its branch. Its members go back to the queue. No car is adopted.
 */
async function cutOver(ctx: PassCtx, train: Train): Promise<Train> {
  const old = train.cars.filter((c) => c.burstId === null);
  if (!old.length) return train;
  const at = ctx.now.toISOString();
  for (const c of old) {
    try { await ctx.ci.close(c, CUTOVER_NOTE); } catch (e) { ctx.log(`  ${c.branch}: not closed: ${errorOf(e)}; the sweep closes it`); }
  }
  await updateCars(ctx.db, ctx.repo, old.map((c) => ({ id: c.id, at, set: { state: "superseded", summary: CUTOVER_NOTE, rebuildReason: "cutover" }, onlyIf: ACTIVE_BATCH })));
  for (const c of old) for (const m of c.members) await ctx.emit({ kind: "left-car", item: key(ctx.repo, m.number), car: c.id, reason: CUTOVER_NOTE });
  ctx.log(`merge ${ctx.repo}: ${old.length} car${old.length === 1 ? "" : "s"} from before the train superseded`);
  return { ...train, cars: train.cars.filter((c) => c.burstId !== null) };
}

const START_TRY = /\(start try (\d+)\)/;

/** A start of a car's CI that opened its integration PR. */
type Started = Extract<Awaited<ReturnType<CarCi["start"]>>, { ok: true }>;

/** The fixed refusals of a car's start, kept whole in its summary. */
const fixedWhy = (error: string): string => (error === MEMBER_LEFT || error === NOT_GRANTED || error === TIP_MISSING ? error : oneLine(error));

/** Whether car member `m` is held out of the queue only by a merge pause or unread pins, at its car head (PassCtx.paused). */
const pausedAt = (ctx: PassCtx, m: CarMember): boolean => ctx.paused?.get(m.number) === m.head;

/** The members of `car` that left the queue: neither queued nor paused (`pausedAt`) at their car heads. */
function leftOf(ctx: PassCtx, queued: ReadonlyMap<number, string>, car: Car): CarMember[] {
  return car.members.filter((m) => queued.get(m.number) !== m.head && !pausedAt(ctx, m));
}

/**
 * Members that left the merge queue (held, released, closed, pushed to, or anything else that ends their `merge`): the lowest car
 * holding a member no longer queued at its car head is rebuilt without it, and the cars above are repacked, as after an ejection;
 * each PR that left gets its `left-car`. A car whose CI started is no exception: a held PR never stays in a car that can land.
 * A member held out of the queue only by a merge pause or unread pins at its car head (PassCtx.paused) has not left: its car stays
 * as it is, and the landing's guard refuses it until the pause lifts and it is queued again.
 * The lowest car that waits for its model triage, or is paused for one, and every car above it are left to the failure step and the
 * start step: the triaged PR is out of the queue while its CI fix task runs, and the triage's verdict, the paused cars' resumption or
 * the landing's guard handles them. So is a car below it that lost a member, until the triage ends, since rebuilding it would close
 * the car above it with the triage waiting; the landing leaves such a car alone too (land.ts land), when its guard or a review refuses
 * a member of it and it would not carry the triage car; apart from one case. When that lowest car is an unstarted moved car whose triage, asked
 * for the red car it moved from, still runs (outside.ts triageMoved), a car below it that lost a member is rebuilt without it all
 * the same: the cars from it up, the moved car and the cars above it included, are repacked, and the moved car is rebuilt on top of
 * them with its triage kept (outside.ts rebuildUnder), so no PR waits in a car with one that left. Cars of one are the landing's own.
 * Above a kept red car that waits for the car below within its hold (failure.ts holdsNewCarsOff), only the old cars' PRs are packed:
 * the PRs waiting in no car are not stacked on it. Returns the train after.
 */
export async function leftQueue(ctx: PassCtx, train: Train, rebuild: RebuildOptions): Promise<Train> {
  const queued = new Map(ctx.queue.map((w) => [w.item.number, w.head]));
  const stack = stackOf(train);
  const stop = stack.findIndex(heldForTriage);
  for (const [idx, car] of stack.entries()) {
    if (idx === stop) break;
    if (car.summary === SINGLE_NOTE) continue;
    const gone = leftOf(ctx, queued, car);
    if (!gone.length) continue;
    // An unstarted moved car with a triage task that lost one PR is the start step's: its triage may have taken the PR out of the queue.
    if (car.moved && car.fixTask !== null && car.state === "checking" && !car.pr && gone.length === 1) continue;
    const text = `${gone.map((m) => `#${m.number}`).join(", ")} left the merge queue`;
    if (stop >= 0 && !(await triageMoved(ctx, stack[stop]!))) {
      ctx.log(`  ${car.branch}: ${text}; left in its car until the triage of ${stack[stop]!.branch} ends`);
      return train;
    }
    // A red car below that waits for the car below it takes no waiting PR on top of it (as pass step 5 stacks no car on it).
    let red: Car | undefined;
    for (const c of stack.slice(0, idx)) if (await holdsNewCarsOff(ctx, train, c)) { red = c; break; }
    ctx.log(`  ${car.branch}: ${text}; rebuilt without ${gone.length === 1 ? "it" : "them"}${red ? `; the waiting PRs stay out while ${red.branch} waits for the car below` : ""}`);
    return await rebuildUnder(ctx, train, idx, car.base, { text, cause: "left" }, { ...rebuild, drop: new Set(gone.map((m) => m.number)), pack: true, ...(red ? { keepWaiting: true } : {}) });
  }
  return train;
}

/**
 * Cars whose CI did not start (a push or PR creation that failed, or a pass that stopped between building and starting); a member
 * that left the queue was taken out by `leftQueue` before, except above a car waiting for its triage, which `leftQueue` leaves alone:
 * there the car is rebuilt here without it, and the cars above it. Likewise a moved car that lost a PR: a PR a moved red car's running
 * triage took out of the queue (failure.ts waitsForTriage) keeps the car waiting, and a moved car whose triage made a fix is rebuilt
 * with it before it starts (failure.ts rebuildWithTriageFix). A car whose tip is not in the git cache is built again at once on its
 * base (the same members on the same base give the same tip) and started, without counting a start try, once the base is in the
 * cache; the cars above it keep their PRs and runs. Only when a member left the queue (no start of the car would pass), that build
 * gives another commit or fails, or the start still misses the tip, are it and the cars above rebuilt. A base that cannot be had
 * counts as a try. Otherwise the start is tried again after
 * each CAR_PUBLISH_RETRY_MIN period, and after CAR_PUBLISH_TRIES the car ends, its PRs go back to the queue and the cars above are rebuilt. These rebuilds, and that of a failed
 * repin, rebuild the cars one per old car; a moved car among them that waits for its triage is rebuilt in its place with its triage
 * kept (outside.ts rebuildUnder).
 * A car with a member held out of the queue only by a merge pause or unread pins (PassCtx.paused) stays unstarted, with no start
 * try counted, until it is queued again.
 */
export async function startPending(ctx: PassCtx, train: Train, rebuild: RebuildOptions): Promise<Train> {
  const queued = new Map(ctx.queue.map((w) => [w.item.number, w.head]));
  const stop = stackOf(train).findIndex(heldForTriage);
  for (const [idx, stacked] of stackOf(train).entries()) {
    let car = stacked;
    if (car.state !== "checking" || car.pr || car.summary === SINGLE_NOTE || car.tip === car.base) continue;
    const gone = leftOf(ctx, queued, car);
    if (gone.length && ((stop >= 0 && idx > stop) || car.moved)) {
      // A moved red car whose PR is out of the queue while the car's triage runs starts once the session ended.
      if (await waitsForTriage(ctx, car, gone)) continue;
      return await rebuildFrom(ctx, train, idx, car.base, { text: `${gone.map((m) => `#${m.number}`).join(", ")} left the merge queue before the car's CI started`, cause: "left" }, { ...rebuild, drop: new Set(gone.map((m) => m.number)) });
    }
    // Its start needs every member queued (carGrant): a paused member's car waits for the pause to lift, counting no start try.
    const paused = car.members.filter((m) => queued.get(m.number) !== m.head && pausedAt(ctx, m));
    if (paused.length) {
      ctx.log(`  ${car.branch}: its CI starts once ${paused.map((m) => `#${m.number}`).join(", ")} ${paused.length === 1 ? "is" : "are"} back in the merge queue after the merge pause`);
      continue;
    }
    // A moved red car whose triage made a fix starts in a rebuild with it, not on the tip that lacks it.
    if (car.moved && car.fixTask !== null) {
      const fixed = await rebuildWithTriageFix(ctx, train, idx, car, rebuild);
      if (fixed) return fixed;
    }
    // A car built with a repin waiting starts once the repin commit is its tip.
    const p = await loadCarRepin(ctx.db, ctx.repo, car.tip) ? await advanceRepin(await repinEnvFor(ctx, car.root, rebuild.who), car.tip) : { kind: "none" as const };
    if (p.kind === "wait") { await note(ctx, car, p.note); continue; }
    if (p.kind === "failed") return await repinFailed(ctx, train, idx, car, p, rebuild);
    if (p.kind === "done") {
      const at = ctx.now.toISOString();
      await updateCars(ctx.db, ctx.repo, [{ id: car.id, at, set: { tip: p.tip, summary: null }, onlyIf: ACTIVE_BATCH }]);
      await ctx.git.keepCar(car.id, p.tip, train.cars.map((c) => c.id));
      ctx.log(`  ${car.branch}: repinned ${p.plan.targets.map((t) => `${t.upstream} to ${short(t.commit)}`).join(", ")} at ${short(p.tip)}`);
      car = { ...car, tip: p.tip, summary: null, updatedAt: at };
      train = { ...train, cars: train.cars.map((c) => (c.id === car.id ? car : c)) };
    }
    const tries = Number(START_TRY.exec(car.summary ?? "")?.[1] ?? 0);
    const delay = (CAR_PUBLISH_RETRY_MIN[Math.min(Math.max(tries - 1, 0), CAR_PUBLISH_RETRY_MIN.length - 1)] ?? 1) * 60_000;
    if (tries > 0 && ctx.now.getTime() - Date.parse(car.updatedAt) < delay) continue;
    const at = ctx.now.toISOString();
    const opened = async (s: Started): Promise<void> => {
      await updateCars(ctx.db, ctx.repo, [{ id: car.id, at, set: { state: "open", pr: s.pr, fork: s.fork, prAt: s.at, summary: null }, onlyIf: ACTIVE_BATCH }]);
      train = { ...train, cars: train.cars.map((c) => (c.id === car.id ? { ...c, state: "open", pr: s.pr, fork: s.fork, prAt: s.at, summary: null } : c)) };
    };
    let r = await ctx.ci.start(car);
    // A pause that started during the pass refuses the start (carGrant): it counts no start try either.
    if (!r.ok && await pausedOnStart(ctx, car, r.error)) continue;
    if (r.ok) {
      await opened(r);
      continue;
    }
    let why = fixedWhy(r.error);
    if (r.error === TIP_MISSING) {
      // Pushing again cannot bring the tip back; building the car again on the same base makes the same commit again, which it
      // starts at, the cars above it left running. Only when a member left the queue, that build gives another commit, or its start
      // still misses the tip, are it and the cars above rebuilt (a moved car waiting for its triage kept in its place with its
      // triage: outside.ts rebuildUnder).
      const missing = await baseMissing(ctx, stackOf(train), idx);
      if (!missing) {
        // A car with a member that left cannot start: it goes to the rebuild, which drops that PR.
        if (!gone.length && await buildAgain(ctx, car, rebuild)) {
          await ctx.git.keepCar(car.id, car.tip, train.cars.map((c) => c.id));
          ctx.log(`  ${car.branch}: ${TIP_MISSING}; built again at ${short(car.tip)}`);
          r = await ctx.ci.start(car);
          if (r.ok) {
            await opened(r);
            continue;
          }
          if (await pausedOnStart(ctx, car, r.error)) continue;
        }
        if (r.error === TIP_MISSING) return await rebuildUnder(ctx, train, idx, car.base, { text: TIP_MISSING, cause: "silent" }, rebuild);
        why = fixedWhy(r.error);
      } else {
        why = `${TIP_MISSING}, and ${missing}`;
      }
    }
    // A member that left or lost its grant shows in the queue by the next pass, which rebuilds without it.
    if (tries + 1 >= CAR_PUBLISH_TRIES) {
      const summary = `${PUBLISH_FAILED_NOTE} ${tries + 1} tries: ${why}`.slice(0, 400);
      await updateCars(ctx.db, ctx.repo, [{ id: car.id, at, set: { state: "failed", summary }, onlyIf: ACTIVE_BATCH }]);
      for (const m of car.members) await ctx.emit({ kind: "left-car", item: key(ctx.repo, m.number), car: car.id, reason: summary });
      ctx.log(`  ${car.branch}: ${summary}`);
      return await rebuildUnder(ctx, { ...train, cars: train.cars.filter((c) => c.id !== car.id) }, idx, car.base, { text: `the car below ended: ${summary}`, cause: "below" }, rebuild);
    }
    await updateCars(ctx.db, ctx.repo, [{ id: car.id, at, set: { summary: `CI not started (start try ${tries + 1}): ${why}`.slice(0, 400) }, onlyIf: ACTIVE_BATCH }]);
    ctx.log(`  ${car.branch}: its CI did not start (try ${tries + 1}): ${why}`);
  }
  return train;
}

/**
 * Brings the base of the stack's car `idx` into the git cache for its rebuild: the default branch for the bottom car, the tip of the
 * car below (fetched from the branch it was pushed to) for a car above. Why the base is not there, or null when it is.
 */
async function baseMissing(ctx: PassCtx, stack: readonly Car[], idx: number): Promise<string | null> {
  const car = stack[idx]!;
  const below = idx > 0 ? stack[idx - 1]! : null;
  try {
    await ctx.git.init();
    if (!await ctx.git.hasCommit(car.base)) {
      if (below) await ctx.git.haveCar({ id: below.id, commit_sha: below.tip, branch: below.branch, fork: below.fork });
      else await ctx.git.fetchMain(ownerOf(ctx.repo), ctx.repo, await branchOf(ctx.db, ctx.repo));
    }
    if (await ctx.git.hasCommit(car.base)) return null;
    return `its base ${short(car.base)} could not be fetched`;
  } catch (e) {
    return `its base ${short(car.base)} could not be fetched: ${errorOf(e)}`;
  }
}

/**
 * Builds car `car` again on its base with its members, as the rebuild would (outside.ts rebuildFrom, without a repin): whether that
 * gives its tip again with every member merged, none put off, left unresolved or held. A build that fails gives false.
 */
async function buildAgain(ctx: PassCtx, car: Car, rebuild: RebuildOptions): Promise<boolean> {
  try {
    const repo = ctx.repo;
    const who = rebuild.who ?? await pipelineActor(ctx.db, repo, ctx.deps.exec, ctx.deps.bot);
    const resolution = resolutionLookup(ctx.db, repo, ctx.git);
    const fix = carFixLookup(ctx.db, repo, ctx.git);
    const authors = await queueAuthors(ctx.db, ctx.queue);
    const built = await (rebuild.build ?? buildCar)(ctx.git, { repo, base: car.base, prs: car.members.map((m) => ({ number: m.number, head: m.head })), who, authors, resolution, fix });
    return built.tip === car.tip && !built.later.length && !built.unresolved.length && !built.held && built.merged.length === car.members.length;
  } catch (e) {
    ctx.log(`  ${car.branch}: could not be built again on ${short(car.base)}: ${errorOf(e)}`);
    return false;
  }
}

/**
 * A car whose repin failed: it is rebuilt without the members that change the moved pins, which go back to the queue with the
 * reason. From the second failed try that counts against it (repin.ts advanceRepin), the first of them also asks the repo's
 * maintainers (a merge refusal only a person clears, repin-failed), unless a question about those upstreams is open already: then
 * the PRs are dropped with no question, and while it stays open the cars are built without them (repin.ts repinHook), so the rest
 * of the car and the cars above it go on. A yes tries the repin again.
 */
export async function repinFailed(ctx: PassCtx, train: Train, idx: number, car: Car, p: Extract<RepinProgress, { kind: "failed" }>, rebuild: RebuildOptions): Promise<Train> {
  const text = repinFailedText(p.plan, p.why);
  const drop = new Set(p.plan.movers.filter((n) => car.members.some((m) => m.number === n)));
  ctx.log(`  ${car.branch}: ${text}`);
  const after = await rebuildUnder(ctx, train, idx, car.base, { text, cause: "left" }, { ...rebuild, drop });
  const asked = p.failures >= 2 && !await repinAsked(ctx.db, ctx.repo, p.plan) ? car.members.find((m) => drop.has(m.number)) : undefined;
  if (asked) await ctx.emit({ kind: "refused", item: key(ctx.repo, asked.number), head: asked.head, reason: text, canClear: false, repin: true });
  return after;
}

/**
 * Reads every open car's runs. A car on whose PR no check reports waits for the CI report bound, is then rebuilt once, and then
 * counts as failed with no culprit. A required check that never reports on the car is a setup problem of the repo, not a PR's: the
 * car waits with that named and is never ejected or split for it. A car whose read failed waits for the next pass.
 */
async function readCars(ctx: PassCtx, train: Train, rebuild: RebuildOptions): Promise<{ train: Train; readings: Map<number, CarCiReading> }> {
  const readings = new Map<number, CarCiReading>();
  for (const [idx, car] of stackOf(train).entries()) {
    if (car.state !== "open") continue;
    let r: CarCiReading;
    try {
      r = await ctx.ci.read(car);
    } catch (e) {
      ctx.log(`  ${car.branch}: its CI could not be read: ${errorOf(e)}; waits`);
      continue;
    }
    // A failed car goes on to failure handling (a PR that breaks a workflow file also leaves its checks unreported); it cannot land
    // while the check is missing, and failure.ts names this wait when nothing new failed.
    if (r.unreported?.length && r.state !== "failed") {
      await note(ctx, car, `${UNREPORTED_NOTE}: ${r.unreported.join(", ")}`);
      continue;
    }
    if (r.state === "none") {
      const v = silentCar(car, ctx.params.ciMs, ctx.now);
      if (v.kind === "wait") { await note(ctx, car, v.note); continue; }
      // A moved car above it that waits for its triage is rebuilt in its place with its triage kept (outside.ts rebuildUnder).
      if (v.kind === "rebuild") return { train: await rebuildUnder(ctx, train, idx, car.base, { text: v.note, cause: "silent" }, { ...rebuild, silent: true }), readings };
      const first = { runId: 0, job: v.note, at: ctx.now.toISOString() };
      await updateCars(ctx.db, ctx.repo, [{ id: car.id, at: first.at, set: { summary: v.note, firstFailedAt: car.firstFailedAt ?? first.at, failedJob: v.note }, onlyIf: ACTIVE_BATCH }]);
      r = { ...r, state: "failed", first, ended: true };
      train = { ...train, cars: train.cars.map((c) => (c.id === car.id ? { ...c, failedJob: v.note, firstFailedAt: c.firstFailedAt ?? first.at } : c)) };
    }
    readings.set(car.id, r);
  }
  return { train, readings };
}

export { UNREPORTED_NOTE } from "./ci.ts";

async function note(ctx: PassCtx, car: Car, summary: string): Promise<void> {
  if (car.summary === summary) return;
  await updateCars(ctx.db, ctx.repo, [{ id: car.id, at: ctx.now.toISOString(), set: { summary }, onlyIf: ACTIVE_BATCH }]);
  ctx.log(`  ${car.branch}: ${summary}`);
}

/**
 * The cars whose run counts green for the landing: green on the tip, or every run ended and the tip's failures are all failures the
 * default branch has at `mainHead` (its accepted failing set), a red-main PR's targets excepted. A car below's failing set never
 * excuses anything: main moves only to a commit that fails nothing main itself does not fail.
 */
async function greenCars(ctx: PassCtx, train: Train, readings: ReadonlyMap<number, CarCiReading>, mainHead: string): Promise<Set<number>> {
  const out = new Set<number>();
  let mainFailing: FailingTest[] | "unread" | null = null;
  const targets = new Map(ctx.queue.map((w) => [w.item.number, w.redMain ?? []]));
  for (const car of stackOf(train)) {
    const r = readings.get(car.id);
    if (!r) continue;
    if (r.state === "green") { out.add(car.id); continue; }
    // Only once everything on the tip ended: no run, check or status still going, none waiting for approval, every required
    // check reported. judgeTip calls a tip failed at its first failure, while the rest may still fail something new.
    if (r.state !== "failed" || !r.ended) continue;
    mainFailing ??= await mainFailingAt(ctx.db, ctx.repo, mainHead, ctx.now.getTime());
    if (mainFailing === "unread") continue;
    const failing = await ctx.ci.failing(car);
    if (failing === "unread") continue;
    const redMain = car.members.flatMap((m) => targets.get(m.number) ?? []);
    if (!newAgainst(failing, mainFailing, redMain).length) out.add(car.id);
  }
  return out;
}

/** The readings that still describe their car after the failure step: same car, same tip, no rerun asked since the read. */
function stillRead(before: Train, after: Train, readings: ReadonlyMap<number, CarCiReading>): Map<number, CarCiReading> {
  const was = new Map(before.cars.map((c) => [c.id, c]));
  const out = new Map<number, CarCiReading>();
  for (const c of after.cars) {
    const r = readings.get(c.id), b = was.get(c.id);
    if (r && b && b.tip === c.tip && b.ciReruns === c.ciReruns && b.ciRerunAt === c.ciRerunAt && c.state === "open") out.set(c.id, r);
  }
  return out;
}

/**
 * PR heads the car builder could not read even after repairing the clone (build.ts LaterPr `unreadable`), as the repo's train marks
 * keep them (TrainMarks `unreadable`, stored: the repo's next pass may run in another merge job): `fails` in a row at `head`. The
 * first is read again on the next pass; from the second the PR stays out of cars until `until` (registry "Unreadable PR head"),
 * with a named wait on its row; past the last period (`until` null) only what the read depends on ends it: a new head, or a release
 * (marks another code version noted are forgotten). A car that takes the PR or the PR leaving the queue ends it too. Each change is
 * stored at once (saveMarks).
 */
async function noteUnreadable(ctx: PassCtx, later: readonly LaterPr[], merged: readonly number[]): Promise<void> {
  const marks = ctx.marks;
  if (!marks) return;
  let changed = false;
  for (const n of merged) if (marks.unreadable[n] !== undefined) { delete marks.unreadable[n]; changed = true; }
  for (const l of later) {
    if (!l.unreadable) continue;
    const had = marks.unreadable[l.number];
    const fails = had?.head === l.head ? had.fails + 1 : 1;
    const min = fails < 2 ? 0 : HEAD_UNREADABLE_RETRY_MIN[fails - 2];
    marks.unreadable[l.number] = { head: l.head, why: l.why, fails, until: min === undefined ? null : new Date(ctx.now.getTime() + min * 60_000).toISOString(), at: ctx.now.toISOString() };
    changed = true;
  }
  if (changed) await saveMarks(ctx);
}

/** Drops the marks of PRs that left the queue, and the unreadable heads of PRs with a new head; stores them when any changed or `changed`. */
async function forgetUnreadable(ctx: PassCtx, changed: boolean): Promise<void> {
  const marks = ctx.marks;
  if (!marks) return;
  const heads = new Map(ctx.queue.map((w) => [String(w.item.number), w.head]));
  const gone = Object.entries(marks.unreadable).filter(([n, u]) => heads.get(n) !== u.head).map(([n]) => n);
  const left = Object.keys(marks.single).filter((n) => !heads.has(n));
  for (const n of gone) delete marks.unreadable[n];
  for (const n of left) delete marks.single[n];
  if (changed || gone.length || left.length) await saveMarks(ctx);
}

/** Whether the PR stays out of cars now: its head failed to read twice or more in a row, and its wait has not ended. */
function setAside(ctx: PassCtx, w: Waiting, now: Date): boolean {
  const u = ctx.marks?.unreadable[w.item.number];
  return !!u && u.head === w.head && u.fails >= 2 && (u.until === null || Date.parse(u.until) > now.getTime());
}

/** The PR's own queue wait while its head failed to read twice or more in a row at this head. */
function unreadableWait(ctx: PassCtx, w: Waiting): QueueWait | null {
  const u = ctx.marks?.unreadable[w.item.number];
  return u && u.head === w.head && u.fails >= 2 ? { kind: "unreadable", why: u.why, ...(u.until === null ? {} : { until: u.until }) } : null;
}

/**
 * Car-of-one tries per PR head and default branch head (TrainMarks `single`, stored, forgotten at a release): the check reads
 * GitHub, so one try per pair.
 */
async function singleDue(ctx: PassCtx, first: Waiting | undefined, mainHead: string): Promise<boolean> {
  if (!first || first.resolution || !ctx.marks) return false;
  const had = ctx.marks.single[first.item.number];
  if (had?.head === first.head && had.main === mainHead) return false;
  ctx.marks.single[first.item.number] = { head: first.head, main: mainHead, at: ctx.now.toISOString() };
  await saveMarks(ctx);
  return true;
}

/** Stores the pass's train marks. */
async function saveMarks(ctx: PassCtx): Promise<void> {
  if (ctx.marks) await saveTrainMarks(ctx.db, ctx.repo, ctx.marks, ctx.now.toISOString());
}

/**
 * Builds the closed layers on the top of the stack (or the default branch) and starts their CI, one car per layer, as one layered
 * batch. A red-main PR's layer is built apart, so a conflict of its own never moves it into the last car. PRs that need a
 * resolution ask for one; PRs the builder put off stay queued. `retry`: nothing was built because git failed; the next pass tries again.
 */
async function buildAndStart(ctx: PassCtx, train: Train, layers: Waiting[][], main: string, branch: string, author?: { name: string; email: string }): Promise<{ train: Train; retry: boolean; repin?: true }> {
  const repo = ctx.repo;
  const stack = stackOf(train);
  const top = stack.length ? stack[stack.length - 1]! : null;
  const base = top ? top.tip : main;
  // No car is built on a tip its repin is about to replace.
  if (top && top.state === "checking" && !top.pr) {
    const r = await loadCarRepin(ctx.db, repo, top.tip);
    if (r && r.from === top.tip && r.state !== "done") return { train, retry: false, repin: true };
  }
  try {
    if (!await ctx.git.hasCommit(base)) await ctx.git.fetchMain(ownerOf(repo), repo, branch);
  } catch (e) {
    ctx.log(`merge ${repo}: the default branch could not be fetched: ${errorOf(e)}; waits`);
    return { train, retry: true };
  }
  const red = layers[0]?.length === 1 && layers[0][0]!.redMain !== null ? layers[0] : null;
  const groups = red ? [[red], layers.slice(1)] : [layers];
  const built: BurstCar[] = [];
  try {
    const who = author ?? await pipelineActor(ctx.db, repo, ctx.deps.exec, ctx.deps.bot);
    const resolution = resolutionLookup(ctx.db, repo, ctx.git);
    const repin = repinHook(await repinEnvFor(ctx, top ? top.root : base, { name: who.name, email: who.email }));
    const fix = carFixLookup(ctx.db, repo, ctx.git);
    const authors = await queueAuthors(ctx.db, ctx.queue);
    const asks = resolutionAsks(repo, ctx.git, () => liveOwnSideResolutions(ctx.db, repo), ctx.queue);
    let cur = base;
    for (const g of groups) {
      if (!g.length) continue;
      const b = await buildBurst(ctx.git, { repo, base: cur, layers: g.map((l) => l.map((w) => ({ number: w.item.number, head: w.head }))), who: { name: who.name, email: who.email }, authors, resolution, fix, repin });
      const { asks: ask, waits } = await asks.of({ merged: b.cars.flatMap((c) => c.merged), unresolved: b.unresolved });
      for (const e of ask) await ctx.emit(e);
      for (const l of [...b.later, ...waits]) ctx.log(`  ${repo}#${l.number}: waits for the next car: ${l.why}`);
      await noteUnreadable(ctx, b.later, b.cars.flatMap((c) => c.merged.map((m) => m.number)));
      built.push(...b.cars);
      if (b.cars.length) cur = b.cars[b.cars.length - 1]!.tip;
      if (b.cars.some((c) => c.held)) break;
    }
  } catch (e) {
    ctx.log(`merge ${repo}: the car could not be built: ${errorOf(e)}; waits`);
    return { train, retry: true };
  }
  if (!built.length) return { train, retry: false };
  const of = stack.length + built.length;
  if (ctx.dryRun) {
    for (const [i, c] of built.entries()) {
      const on = i === 0 ? (top ? `car ${top.id} at ${short(base)}` : short(base)) : `car ${stack.length + i} of this build`;
      for (const m of c.merged) await ctx.emit({ kind: "dry-run", item: key(repo, m.number), head: m.head, would: `would build car ${stack.length + i + 1} of ${of}: ${c.merged.map((x) => `#${x.number}`).join(" ")} on ${on}` });
    }
    return { train, retry: false };
  }
  const at = ctx.now.toISOString();
  const news: NewCar[] = built.map((c) => ({
    repo, base: c.base, tip: c.tip, below: top?.id ?? null, root: top ? top.root : base, state: "checking", ...(c.held ? { summary: c.held } : {}),
    members: c.merged.map((m) => ({ number: m.number, head: m.head, resolved: m.resolved })), carFixes: fixesOf(c.merged), alone: aloneOf(ctx.queue, c.merged),
  }));
  for (const c of news) if (c.alone) ctx.log(`  ${repo}#${c.members[0]!.number}: rides alone: ${c.alone}`);
  const opened = await openBurst(ctx.db, news, at, `train:${repo}:${at}`);
  const live = [...stack, ...opened].map((c) => c.id);
  for (const c of opened) await ctx.git.keepCar(c.id, c.tip, live);
  const cars: Car[] = [];
  for (const car of opened) {
    // Held for its repin: startPending starts it once the repin commit is written.
    if (car.summary !== null && built.some((c) => c.tip === car.tip && c.held)) { cars.push(car); continue; }
    let r: Awaited<ReturnType<typeof ctx.ci.start>>;
    try {
      r = await ctx.ci.start(car);
    } catch (e) {
      if (!isRateLimited(e)) throw e;
      // GitHub's limit held back the read before the push: no start try is counted, and startPending starts the car once the limit frees.
      // The cars are stored by now: the others start or wait the same way, and the joined-car events below still go out.
      ctx.log(`  ${car.branch}: its CI start waits for GitHub's rate limit: ${(e as Error).message}`);
      cars.push(car);
      continue;
    }
    if (r.ok) {
      await updateCars(ctx.db, ctx.repo, [{ id: car.id, at, set: { state: "open", pr: r.pr, fork: r.fork, prAt: r.at }, onlyIf: ACTIVE_BATCH }]);
      cars.push({ ...car, state: "open", pr: r.pr, fork: r.fork, prAt: r.at });
    } else if (await pausedOnStart(ctx, car, r.error)) {
      // A pause that started during the pass refuses the start (carGrant): no start try is counted, and startPending starts it once the pause lifts.
      cars.push(car);
    } else {
      // A tip missing from the cache counts no try: the next pass builds the car again at once.
      const summary = (r.error === TIP_MISSING ? `CI not started: ${TIP_MISSING}` : `CI not started (start try 1): ${fixedWhy(r.error)}`).slice(0, 400);
      await updateCars(ctx.db, ctx.repo, [{ id: car.id, at, set: { summary }, onlyIf: ACTIVE_BATCH }]);
      ctx.log(`  ${car.branch}: ${summary}`);
      cars.push({ ...car, summary });
    }
  }
  for (const [i, car] of cars.entries()) {
    for (const m of car.members) {
      await ctx.emit({ kind: "joined-car", item: key(repo, m.number), head: m.head, car: car.id, place: { in: "car", car: car.id, index: stack.length + i + 1, of, minutesLeft: null } });
    }
  }
  ctx.log(`merge ${repo}: closed ${cars.length} car${cars.length === 1 ? "" : "s"} of ${cars.reduce((n, c) => n + c.members.length, 0)} PRs on ${short(base)}`);
  return { train: { ...train, cars: [...train.cars, ...cars] }, retry: false, ...(built.some((c) => c.held) ? { repin: true as const } : {}) };
}

/** Each car that moved in the pass: formed, its CI started (its PR opened or its failed jobs rerun), landed or dissolved. */
async function carChanges(db: Db, repo: string, before: Train, after: Train): Promise<TrainPassResult["cars"]> {
  const out: TrainPassResult["cars"] = [];
  const was = new Map(before.cars.map((c) => [c.id, c]));
  for (const c of after.cars) {
    const prev = was.get(c.id);
    if (!prev) out.push({ repo, car: c.id, change: "formed" });
    if ((!prev || prev.state === "checking") && c.state === "open") out.push({ repo, car: c.id, change: "ci-started" });
    else if (prev && c.ciReruns > prev.ciReruns) out.push({ repo, car: c.id, change: "ci-started" });
  }
  const now = new Set(after.cars.map((c) => c.id));
  const ended = [...was.keys()].filter((id) => !now.has(id));
  const rows = await loadCars(db, ended);
  for (const id of ended) {
    const change: CarChange = rows.get(id)?.state === "merged" ? "landed" : "dissolved";
    out.push({ repo, car: id, change });
  }
  return out;
}

// ---- what the core already heard ------------------------------------------------

/** The last place told per PR in this process (`<repo>#<n>` → head and place), so a pass repeats none. */
const placeTold = new Map<string, string>();
const placeKey = (repo: string, number: number, head: string, place: CarPlace): [string, string] => [`${repo}#${number}`, `${head} ${JSON.stringify(place)}`];
/** Whether the place differs from the last one told for the PR, without marking it told. */
function placeIsNew(repo: string, number: number, head: string, place: CarPlace): boolean {
  const [k, v] = placeKey(repo, number, head, place);
  return placeTold.get(k) !== v;
}
function placeNew(repo: string, number: number, head: string, place: CarPlace): boolean {
  const [k, v] = placeKey(repo, number, head, place);
  if (placeTold.get(k) === v) return false;
  placeTold.set(k, v);
  return true;
}

/**
 * Per repo, the PR whose place a pass cut short by the job's time did not tell first: the next pass starts telling there, so a
 * queue whose top places change every pass cannot keep its tail untold.
 */
const placeFrom = new Map<string, number>();

/** The last `dry-run` line told per PR in this process, so a dry pass that repeats the last one adds nothing to the item's history. */
const dryTold = new Map<string, string>();
function dryLineNew(repo: string, e: Extract<MergeEvent, { kind: "dry-run" }>): boolean {
  const k = `${repo}#${e.item.number}`, v = `${e.head} ${e.would}`;
  if (dryTold.get(k) === v) return false;
  dryTold.set(k, v);
  return true;
}

/** Forgets what this process told the core (tests and the simulator run several worlds in one process). */
export function forgetTold(): void {
  placeTold.clear();
  placeFrom.clear();
  dryTold.clear();
}
