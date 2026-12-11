// Core v2 jobs (T2.7): the runner steps that run the reducer, tasks, the merge passes, the outbox, the status passes and the
// sweep. Each does nothing while the core_v2 setting is off. Registered as steps item, task, merge, effects, status and sweep
// (src/runner/steps.ts) and queued by the core's schedule (src/runner/core-schedule.ts).
import type { Db } from "../db/index.ts";
import { metered, noteUnits } from "../db/path-meter.ts";
import { sessionDeps as realSessionDeps, runTask, sweepSessions, type SessionDeps } from "../task/session.ts";
import { cancelGateBuildTasks } from "../task/stop.ts";
import { gate, gateDeps as realGateDeps, type GateDeps } from "../task/gate.ts";
import { effectWritersInstalled, installEffectWriters, runOutbox, sendEffect, type EffectSender } from "../effects/outbox.ts";
import { coreWriters } from "../effects/writers.ts";
import type { EffectKind } from "../effects/contract.ts";
import { mergeAdapter, type MergeAdapter, type MergeEvent, type MergeJob, type MergePass } from "../merge/adapter.ts";
import { queueStatusEffects } from "../prstatus/write.ts";
import { queueMergeCheckEffects } from "../merge/check.ts";
import { KINDS } from "../task/kinds/index.ts";
import { handLate } from "../task/kinds/implement.ts";
import { HARNESS_KINDS, type InfraLayer, type KindModule, type RunEnd, type Task, type TaskKind, type TaskRun } from "../task/contract.ts";
import { itemId, refs, SWEPT_STATES, type Facts, type ItemKey, type ItemRow, type ItemEvent, type RecheckEvent, type RecheckKey } from "../item/contract.ts";
import { drainInbox, emit } from "../item/events.ts";
import { inboxDue, releaseFailedInbox, unrepliedMessages } from "../data/item/index.ts";
import { t } from "../i18n/index.ts";
import { prepareStep, recheckItem, reduce, reduceItem, type RecheckRounds } from "../item/reduce.ts";
import { applyPlaces, type PlaceEvent } from "../item/place.ts";
import { loadFacts, loadFactsMany, poolTakes, preloadFactsMany, sessionEnvironments, workspacePool, workspaceSlotFree, type Preload } from "../item/facts.ts";
import { sessionEnvs } from "../build/slot-promises.ts";
import { cancelOrphanTasks, type EnvRecord } from "../data/build/index.ts";
import { workspaceSlotsOf } from "../build/envs.ts";
import { queuedHold } from "../item/next.ts";
import { reRan, sweep, type SweepCursor, type SweepReport } from "../item/sweep.ts";
import { infraLayerOf } from "../effects/infra.ts";
import { StoppedError } from "../agents/call.ts";
import { takeReplies } from "../data/runners/index.ts";
import { countReviewStart, reviewChannelMarks } from "../data/discord/index.ts";
import { restrictedStarter } from "../remote/restricted.ts";
import { earlierCallOf, HarnessFault, runCallIds, TaskStoppedError, withdrawRunCalls } from "../task/session.ts";
import { ParkedError, parkAlso, wakeKey } from "./park.ts";
import { NewerStateError } from "./saved-state.ts";
import { codeVersion, loadCoreHealth, released, releaseFaults, storeLayerHealth } from "./core-health.ts";
import { emitAutoEligible } from "../item/auto-rule.ts";
import { probedLayers, probeLayers } from "../effects/infra.ts";
import { anyItemChangedSince, infraWaitLayers, itemsInStates, loadItemRow, loadItemRows, waitsDue } from "../data/item/index.ts";
import { overdueNotices } from "../item/notices.ts";
import { dueEffects, insertEffects } from "../data/effects/index.ts";
import { claimRun, nextRunId, setTaskRestricted, endedRunsOfRunningTasks, endRun, liveRuns, loadPassRecord, loadRun, loadTask, pruneStages, queuedRouteCandsOfColumn, queuedRouteCandsQuery, takeOverRun, taskJobColumns, taskJobRows, taskJobRowsOfCarried, type CarriedColumns, type TaskJobRows } from "../data/task/index.ts";
import { configOf, freshConfig, SETTINGS, writeSetting } from "../data/control/index.ts";
import { claimMergeLanes, finishMergeLane, MERGE_LANE_LEASE_MS, MergeLaneLost, mergeLanesDue, wakeMergeLanes, type ClaimedLane, type LaneHolder } from "../data/merge/index.ts";
import { release, take } from "./leases.ts";
import { endedSince, loadLaneState, loadLiveJobs, loadSweepCursor, loadSweepMark, saveLaneState, saveSweepCursor, saveSweepMark, type JobRow, type LiveJob, type SweepMark } from "../data/jobs/index.ts";
import { MESSAGE_PREFIX, READ_STEP } from "../commands/request.ts";
import { keepAhead, loadRouteView, primeAhead, queuedCands, queuedCandsOf, routeOn, routeRunnable, slotBudgetOf, type ReviewCount, type Route, type RouteView, type SlotBudget } from "./core-route.ts";
import { Client, type Querier } from "../mirror.ts";
import { queueSyncRequests } from "../data/mirror/index.ts";
import { ciReadWork, readCi } from "../item/ci-poll.ts";
import { withSharedReads } from "../item/pass-reads.ts";
import { clearPassFaults, loadPassFaults, recordPassFault, type PassKind } from "./core-pass-faults.ts";
import { itemDomain, WORKSPACE_SLOTS } from "../db/domains.ts";

export type StepReport = { did: number; note?: string };

/**
 * The seams below the core steps: Task Runner turns and workspace pods (`session`), the gate's lint, push check and push
 * (`gate`), the effect sender (`send`), the merge mechanics (`merge`), the layers' health checks (`probe`) and the GitHub
 * reader of the CI read (`querier`). Each absent one is the real one (`sessionDeps`, `gateDeps`, `sendEffect`, `mergeAdapter`,
 * `probeLayers`, a GraphQL `Client`), except `probe` when a fake `session` is given and `querier` when a fake `send` is given:
 * the simulator and the smoke scenario check no real layer and read no real GitHub. `querier` null reads no CI. `now` is the clock the steps stamp what
 * happens after their start with (a claim, a run's end, a merge pass's events); the wall clock when absent. `kinds` replaces
 * task kinds (src/task/kinds) by name. `codeVersion` is the version of the running code (codeVersion when absent).
 */
export type CoreDeps = {
  session: SessionDeps; gate: GateDeps; send: EffectSender; merge: MergeAdapter; probe?: typeof probeLayers; querier?: Querier | null;
  now?: () => string; kinds?: Partial<Record<TaskKind, KindModule>>; codeVersion?: string;
};

/** What a step's job adds: the job a merge pass runs in, the one task a task job works, and the job's log. */
export type StepOptions = {
  /** The runner job the step runs in (its id and resume count); a merge pass's started calls are checked by it. */
  job?: MergeJob;
  /** A task job's task; without it the task step claims and runs every task it may (the simulator's one lane). */
  taskId?: number;
  /**
   * The Task Runner login the schedule bound the task job's task to (taskWork): the job checks only that its task may still go
   * there (claimableOn) instead of routing every queued task. Absent: a job queued without it, which routes the queue.
   */
  login?: string;
  /**
   * The item of the task job's task (the job's params). With `login`, the job's first statement reads its task, the task's runs,
   * the core switch and the claim's check with the item's facts (startRead).
   */
  item?: ItemKey;
  log?: (line: string) => void;
  /**
   * True once the job used its slice of its deadline (src/runner/steps.ts StepContext.timeUp): the effects step then starts no
   * further write or merge pass, a merge pass already running starts no further round and tells no further place after its first
   * (src/merge/train/pass.ts), and the CI read sends no further query after its first; what is left goes to the next job. The
   * sweep step re-runs no further item.
   */
  timeUp?: () => Promise<boolean>;
  /** When the task job was queued (its request): a claim's queue age counts from it (the `task-claim` path, src/db/path-meter.ts). */
  queuedAt?: string;
};

const OFF: StepReport = { did: 0, note: "the core is off" };
const wall = () => new Date().toISOString();

export async function coreOn(db: Db): Promise<boolean> {
  return (await freshConfig(db, [SETTINGS.coreV2.name])).coreV2;
}

// ---- item ---------------------------------------------------------------------------------------------------------------

/** Least time between two runs of a layer's health check while an item waits on the layer or its last check failed. */
export const LAYER_PROBE_MS = 5 * 60_000;

/**
 * The time-due re-check: every item whose wait comes due by time between the previous run's `now` and this one (a backoff,
 * a limit's `until`, an infra wait's hourly mark) goes through the reducer again, after the layers' health (healthFlips).
 * Events themselves are applied where they are emitted (src/item/events.ts); this is the one time-driven re-check. Both the
 * inbox drain and the re-check stop at the job's deadline (`timeUp`). A re-check that stopped, or never started because the
 * drain used the job's time, keeps the end of its window and the last item it tried (core_due_part), and the next item step goes
 * on from there, stepping its items at that step's own time, before it re-checks what came due since. While such a part is left,
 * the drain and the re-check take turns going first, so neither keeps the other from running.
 */
export async function itemStep(db: Db, now: string, deps?: Partial<CoreDeps>, o: StepOptions = {}): Promise<StepReport> {
  if (!(await coreOn(db))) return OFF;
  // The facts of the items it reduces read the queue ahead of each (core-route.ts aheadFor): one pass, outside the writes.
  await primeAhead(db, Date.parse(now)).catch((e: unknown) => console.error(`core: queue ahead not read for the item lines: ${e instanceof Error ? e.message : String(e)}`));
  const flips = await healthFlips(db, now, deps);
  const cfg = await freshConfig(db, [SETTINGS.coreDueAt.name, SETTINGS.coreDuePart.name]);
  const mark = cfg.coreDueAt, part = duePartOf(cfg.coreDuePart);
  // Events a commit stored and never applied (a crash, a failed reduce whose retry came due): one `core-inbox` round (src/db/path-meter.ts).
  const drain = () => metered(db, "core-inbox", () => drainInbox(db, now, undefined, o.timeUp ? { timeUp: o.timeUp } : {}));
  const due = !!part || mark === null || mark < now;
  if (part?.lead === "drain") {
    const r = await timeDue(db, now, mark, part, "time", o);
    const drained = o.timeUp && (await o.timeUp()) ? 0 : await drain();
    return { did: flips + r.changed + drained, ...(!r.done && { note: "the time-due re-check goes on in the next item step" }) };
  }
  const drained = await drain();
  if (!due) return { did: flips + drained };
  if (o.timeUp && (await o.timeUp())) {
    // The window is fixed now, and the re-check goes first in the next item step, so the drain cannot keep it from running.
    await writeSetting(db, SETTINGS.coreDuePart.name, `${part?.at ?? now} ${part?.after ?? ""} drain`);
    return { did: flips + drained, note: "the time-due re-check goes on in the next item step" };
  }
  const r = await timeDue(db, now, mark, part, "drain", o);
  return { did: flips + drained + r.changed, ...(!r.done && { note: "the time-due re-check goes on in the next item step" }) };
}

/**
 * One time-due re-check over the window (`mark`, the part's end or `now`], as one `core-item` round (waitsDue ages each timed
 * wait from when it came due), its items stepped at `now`. Done: core_due_at moves to the window's end. Stopped by the deadline or
 * by a failure that is not an item's own (RecheckRounds): core_due_part keeps where it got to, with `lead`, which went first.
 */
async function timeDue(db: Db, now: string, mark: string | null, part: DuePart | null, lead: DuePart["lead"], o: StepOptions): Promise<{ changed: number; done: boolean }> {
  const end = part?.at ?? now;
  return await metered(db, "core-item", async () => {
    const rounds: RecheckRounds = { after: part?.after ?? null, ...(o.timeUp && { stop: o.timeUp }) };
    const keep = () => writeSetting(db, SETTINGS.coreDuePart.name, `${end} ${rounds.after ?? ""} ${lead}`);
    let out;
    try {
      out = await reduce(db, { kind: "time-due", at: now, keys: [] }, { ...(mark !== null && { after: mark }), dueBy: end, rounds });
    } catch (e) {
      await keep().catch(() => {});
      throw e;
    }
    if (rounds.done) {
      await writeSetting(db, SETTINGS.coreDueAt.name, end);
      if (part) await writeSetting(db, SETTINGS.coreDuePart.name, "");
    } else await keep();
    noteUnits(out.length);
    return { changed: out.filter((r) => r.changed).length, done: !!rounds.done };
  });
}

/** A stored time-due part (SETTINGS.coreDuePart): the end of its window, the last item it tried, and which went first in its job. */
type DuePart = { at: string; after: string | null; lead: "drain" | "time" };

/** The stored time-due part; null when none. */
function duePartOf(v: string | null): DuePart | null {
  if (!v) return null;
  const [at, after, lead] = v.split(" ");
  return at && Number.isFinite(Date.parse(at)) ? { at, after: after || null, lead: lead === "time" ? "time" : "drain" } : null;
}

/**
 * `health-changed` for each layer whose health changed, as stored in the database (src/runner/core-health.ts), so a flip is
 * seen once whichever job finds it. The first item step under new code releases AutoCraft's own faults and re-checks every
 * item that waits on an infra layer or asks failed-twice or cannot; a restart of the same code does not. Then the checks due
 * (layersToProbe) run, and the infra waits on a layer are re-checked when its check passed (whether or not that changed what was
 * stored) or flipped to failing. Checks run at most every LAYER_PROBE_MS per layer, and only while something needs them.
 */
async function healthFlips(db: Db, now: string, deps?: Partial<CoreDeps>): Promise<number> {
  let n = 0;
  if (await releaseFaults(db, deps?.codeVersion ?? codeVersion(), now)) {
    // Events the reducer failed on to the end of the retry series: new code may apply them.
    await releaseFailedInbox(db, now);
    await emit(db, { kind: "health-changed", layer: "harness", healthy: true, at: now, keys: [{ kind: "infra", ref: "harness" }] });
    n++;
  }
  const probe = deps?.probe ?? (deps?.session ? null : probeLayers);
  if (!probe) return n;
  const layers = await layersToProbe(db, Date.parse(now));
  if (!layers.length) return n;
  const found = await probe(db, layers);
  const flips = await storeLayerHealth(db, found, now);
  // A flip to failing re-checks the layer's waits; so does every pass, also one that changes nothing stored: a task past its
  // infra retries waits for a pass after its last failure (next.ts queuedHold).
  const sent = new Map<InfraLayer, boolean>([...flips.filter((x) => !x.healthy).map((x) => [x.layer, false] as const), ...[...found].filter(([, ok]) => ok)]);
  const recovered = new Set(flips.filter((x) => x.healthy).map((x) => x.layer));
  for (const [layer, healthy] of sent) {
    await emit(db, { kind: "health-changed", layer, healthy, ...(recovered.has(layer) && { recovered: true as const }), at: now, keys: [{ kind: "infra", ref: layer }] });
    n++;
  }
  return n;
}

/**
 * The layers whose health check is due: a layer with a check that an item waits on in an infra wait, or whose last check
 * failed, and that was not checked in the last LAYER_PROBE_MS. Layers nothing waits on are not checked.
 */
async function layersToProbe(db: Db, nowMs: number): Promise<InfraLayer[]> {
  const seen = (await loadCoreHealth(db)).layers;
  const waited = new Set<string>(await infraWaitLayers(db));
  return probedLayers().filter((l) => {
    const s = seen[l];
    if (!waited.has(l) && s?.healthy !== false) return false;
    return !s || nowMs - Date.parse(s.at) >= LAYER_PROBE_MS;
  });
}

/**
 * Whether an item step has work: a wait comes due after the last one's mark or a stopped time-due re-check to go on with, new code
 * to release faults, a health check or a stored event due.
 */
export async function itemWork(db: Db, now: string): Promise<boolean> {
  if (!(await released(db, codeVersion(), now))) return true;
  if ((await layersToProbe(db, Date.parse(now))).length) return true;
  if (await inboxDue(db, now)) return true;
  const cfg = await freshConfig(db, [SETTINGS.coreDueAt.name, SETTINGS.coreDuePart.name]);
  if (duePartOf(cfg.coreDuePart)) return true;
  const mark = cfg.coreDueAt;
  if (mark !== null && mark >= now) return false;
  return (await waitsDue(db, now, { ...(mark !== null && { after: mark }), limit: 1 })).length > 0;
}

// ---- task ---------------------------------------------------------------------------------------------------------------

/** Runs this process executes now: the task step neither claims nor reaps them. */
const executing = new Set<number>();

/** How many jobs of a task may end with its run open, each leaving the run to the next job; the next job after that loses it. */
export const RUN_TAKEOVERS_MAX = 3;

/** How long this process reuses a task's answer to "does it wait for a runner": the schedule's passes and task jobs read it again within seconds. */
const RUNNABLE_KEEP_MS = 10_000;
const runnableKept = new Map<number, { at: number; yes: boolean }>();

/** For the simulator's restart and new worlds: what the stopped process kept (the runs it executed, its runnable answers) is not this process's. */
export function forgetProcessForTests(): void {
  executing.clear();
  runnableKept.clear();
}

/**
 * The facts of `items` by item id, null for one whose facts could not be read: one batch read, and when it fails, each item on its
 * own, so one item's failure leaves the others' tasks routable. A failed item's tasks wait for a runner pass that can read it.
 */
async function factsOf(db: Db, items: readonly ItemKey[], now: string, view?: RouteView): Promise<Map<string, Loaded>> {
  const out = new Map<string, Loaded>();
  try {
    // With the facts statement the load is also what a claim of any of the items reads before its write (prepareStep), and it is
    // handed the routing view `view` the caller read just now; a view the pass kept within AHEAD_KEEP_MS (cachedAhead) takes
    // precedence over it. Without the statement the view is not handed in: the facts read the kept one or their own.
    const loaded = await preloadFactsMany(db, [...items], now, view ? { deps: { kept: { view } } } : {});
    const got = loaded?.facts ?? await loadFactsMany(db, [...items], now);
    for (const k of items) out.set(itemId(k), { facts: got.get(itemId(k)) ?? null, pre: loaded?.pre ?? null });
    return out;
  } catch {
    for (const k of items) {
      try {
        out.set(itemId(k), { facts: await loadFacts(db, k, now), pre: null });
      } catch (e) {
        console.error(`core: facts of ${itemId(k)} not read for task routing: ${e instanceof Error ? e.message : String(e)}`);
        out.set(itemId(k), { facts: null, pre: null });
      }
    }
    return out;
  }
}

/** An item's facts for the task routing, and the load they came from when a claim may read it (factsOf). */
type Loaded = { facts: Facts | null; pre: Preload | null };

/**
 * Every queued model task a Task Runner may claim now with the login it is bound to, in claim order (core-route.ts claimOrder: the
 * merge path first, people's work before work nobody asked for, then the heaviest item; shared runners first), of every queued task: a read-only task
 * whatever its item waits on, a pushing one of an item that works or waits for a runner, none in its backoff; and of those only
 * the tasks whose hold (src/item/next.ts queuedHold) is the runner wait, so a paused task, or one waiting for a pod or an infra
 * layer, holds no runner's room ahead of the tasks behind it. Automatic work a switch pauses, and tasks the workspace pool holds
 * (poolCands), are left out before any facts are read; the other holds are read for the tasks the pass would bind, and kept
 * RUNNABLE_KEEP_MS. Each item's facts read the workspace slots as if no other task took one, so the pass also binds no more tasks
 * than the session environment has free slots for (slotBudget, of poolCands' read), read once per call: a task past them waits for this pass only,
 * never kept, and the tasks behind it get its runner room. claim checks the slot again. The schedule reads it and passes each
 * task's login to the task's job, which checks only its own task there (claimableOn); a job queued without a login reads the same
 * order over all queued tasks, so it claims only what this order gives its task.
 */
async function routedTasks(db: Db, now: string): Promise<{ routes: Map<number, { task: Task; login: string } & RouteKind>; fresh: Map<string, Loaded> }> {
  // The facts this call read, by item id: claimable reads again only the items whose answer came from runnableKept.
  const fresh = new Map<string, Loaded>();
  const queued = await queuedCands(db, now);
  if (!queued.length) return { routes: new Map(), fresh };
  const nowMs = Date.parse(now);
  const { cands, slots } = await poolCands(db, queued, nowMs);
  const view = await loadRouteView(db, nowMs);
  // The view the facts are handed is as read, not the pass's copy that counts its claims (they use it only where no kept view
  // takes precedence, and only with the facts statement: factsOf).
  const asRead: RouteView = { ...view, pending: new Map(view.pending), interactivePending: new Map(view.interactivePending) };
  for (const [id, k] of runnableKept) if (nowMs - k.at >= RUNNABLE_KEEP_MS || nowMs < k.at) runnableKept.delete(id);
  const runnable = async (batch: readonly { task: Task }[]): Promise<Set<number>> => {
    const unkept = batch.filter(({ task }) => !runnableKept.has(task.id));
    if (unkept.length) {
      const facts = await factsOf(db, [...new Map(unkept.map(({ task }) => [itemId(task.item), task.item] as const)).values()], now, asRead);
      for (const [id, f] of facts) fresh.set(id, f);
      for (const { task } of unkept) {
        const f = facts.get(itemId(task.item))?.facts;
        const hold = f ? queuedHold(task, f) : null;
        runnableKept.set(task.id, { at: nowMs, yes: !!hold && hold !== "harness" && hold.kind === "runner" });
      }
    }
    return new Set(batch.flatMap(({ task }) => (runnableKept.get(task.id)?.yes ? [task.id] : [])));
  };
  const routes = await routeRunnable(view, cands, runnable, (ahead) => keepAhead(db, nowMs, ahead), slots);
  return { routes: new Map(cands.flatMap(({ task }) => { const r = routes.get(task.id); return r ? [[task.id, { task, login: r.login, ...routeKind(r) }] as const] : []; })), fresh };
}

/**
 * The free workspace slots a routing pass may hand out, as podsOf counts them (src/item/facts.ts workspacePool), of the session
 * environment in `envs` and its `pool`: undefined without exactly one session environment, where every task waits for a pod or
 * an infra wait anyway. Pure.
 */
function slotBudget(envs: readonly EnvRecord[], pool: { active: number; holders: ReadonlySet<string> }): SlotBudget | undefined {
  const session = sessionEnvs(envs);
  if (session.length !== 1) return undefined;
  return slotBudgetOf(workspaceSlotsOf(session[0]!), pool.active, pool.holders);
}

/**
 * The tasks of `cands` the workspace pool takes now (src/item/facts.ts poolTakes, one read of the environments and the pool): a
 * task it holds would wait `pod` in queuedHold, so it takes no runner's room and needs no facts. Every one when the read fails.
 * `slots`: the routing pass's slot budget (slotBudget) from the same read; when that read failed, the budget is read again on
 * its own, and a failure then fails the pass.
 */
async function poolCands<C extends { task: Task }>(db: Db, cands: readonly C[], nowMs: number): Promise<{ cands: readonly C[]; slots: SlotBudget | undefined }> {
  try {
    const envs = await sessionEnvironments(db, nowMs);
    const pool = await workspacePool(db, envs, nowMs);
    const takes = poolTakes(envs, pool);
    return { cands: cands.filter(({ task }) => takes(task)), slots: slotBudget(envs, pool) };
  } catch (e) {
    console.error(`core: workspace pool not read for task routing: ${e instanceof Error ? e.message : String(e)}`);
    const envs = await sessionEnvironments(db, nowMs);
    return { cands, slots: slotBudget(envs, await workspacePool(db, envs, nowMs)) };
  }
}

/**
 * The queued tasks a Task Runner may claim now (routedTasks), each with the login it goes to, of those `only` names (every one
 * when absent), each whose hold is still the runner wait on facts read now (the routing may reuse an answer some seconds old).
 * Harness tasks are claimed by the reducer itself.
 */
async function claimable(db: Db, now: string, only?: number): Promise<Claimable[]> {
  const { routes, fresh } = await routedTasks(db, now);
  const routed = [...routes.values()].filter(({ task }) => only === undefined || task.id === only);
  if (!routed.length) return [];
  const stale = [...new Map(routed.filter(({ task }) => !fresh.has(itemId(task.item))).map(({ task }) => [itemId(task.item), task.item] as const)).values()];
  const facts = stale.length ? new Map([...fresh, ...await factsOf(db, stale, now)]) : fresh;
  return routed.flatMap(({ task, login, ...kind }) => {
    const f = facts.get(itemId(task.item));
    const hold = f?.facts ? queuedHold(task, f.facts) : null;
    return !!hold && hold !== "harness" && hold.kind === "runner" ? [{ task, login, pre: f?.pre ?? null, ...kind }] : [];
  });
}

/**
 * The task a task job may claim on the login the schedule bound it to (taskWork), checked on its own: still queued and routable
 * (queuedCands: no backoff, no switch pausing it, a pushing task's item working or waiting for a runner), `login` still a route
 * for it with room (routeOn: its settings or its user's part in the item, its runners' readiness, models and free slots less the
 * runs bound to it), and its hold the runner wait on facts read now (a pause, an infra or pod wait or an upstream holds it).
 * None when any of that fails: the task stays queued with the wait its item has, for the schedule's next routing pass. `known`: the
 * task as the job read it; while it is queued, its item lets the whole check be read with the item's facts (claimRead).
 */
async function claimableOn(db: Db, now: string, taskId: number, login: string, known?: Task | null, started?: ClaimLoaded | null): Promise<Claimable[]> {
  // With the facts statement, a task read as queued: the check comes with its item's facts load (claimRead), or with the job's
  // first statement, which read the task with them (startRead).
  if (known?.state === "queued") {
    const read = started ? claimOf(started, now, known, login) : await claimRead(db, now, known, login);
    if (read) return read;
  }
  const [cand] = await queuedCands(db, now, { taskId });
  if (!cand) return [];
  const view = await loadRouteView(db, Date.parse(now));
  const route = routeOn(view, cand, login);
  if (!route) return [];
  // With the facts statement, the facts are handed the routing view read here (a kept one within AHEAD_KEEP_MS takes precedence),
  // and their load is what the claim's preload starts from; without it the claim loads its own.
  const f = (await factsOf(db, [cand.task.item], now, view)).get(itemId(cand.task.item));
  const hold = f?.facts ? queuedHold(cand.task, f.facts) : null;
  return hold && hold !== "harness" && hold.kind === "runner" ? [{ task: cand.task, login: route.login, pre: f?.pre ?? null, ...routeKind(route) }] : [];
}

/**
 * A task a job may claim, on `login`, with the facts load the claim's reduce reads (`pre`) and, read with it, the environments.
 * `restricted`: the route is its starter's restricted Task Runner (core-route.ts restrictedRoute); `counts`: a review-channel start the
 * claim counts toward its poster's daily limit (Route.counts).
 */
type Claimable = { task: Task; login: string; pre: Preload | null; envs?: EnvRecord[] } & RouteKind;

/** What of a route the claim reads beside its login (Route): whether it is restricted, and the review-channel start it counts. */
type RouteKind = { restricted?: true; counts?: ReviewCount };
const routeKind = (r: Route): RouteKind => ({ ...(r.restricted && { restricted: true as const }), ...(r.counts && { counts: r.counts }) });

/**
 * claimableOn over one facts load of `task`'s item (preloadFactsMany), whose context statement also reads the task's candidate
 * row (queuedRouteCands), the routing view and the environments afresh; the tracked repos and the pipeline switch come from
 * that context, the quiet pull requests from the facts. The facts' conditional rows may take more statements. Null without the
 * facts statement or when the read fails: the caller reads as claimableOn does.
 */
async function claimRead(db: Db, now: string, task: Task, login: string): Promise<Claimable[] | null> {
  const loaded = await claimLoad(db, now, task.id, task.item);
  return loaded ? claimOf(loaded, now, task, login) : null;
}

type ClaimLoaded = NonNullable<Awaited<ReturnType<typeof preloadFactsMany>>>;

/**
 * The facts load of task `taskId`'s item whose statement also reads the task's candidate row, the routing view and the environments
 * afresh, and the columns in `carry`. Null when it fails: the caller reads as without it.
 */
async function claimLoad(db: Db, now: string, taskId: number, item: ItemKey, carry: CarriedColumns = {}): Promise<ClaimLoaded | null> {
  return await preloadFactsMany(db, [item], now, { deps: { with: { carry: { ...carry, cand: queuedRouteCandsQuery(db, { taskId }) }, fresh: ["route", "envs"] } } })
    .catch((e: unknown) => {
      console.error(`core: claim read of task ${taskId} failed: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    });
}

/**
 * A bound task job's first statement (StepOptions.item): its task with the task's runs and the core switch (taskJobRows), with
 * its item's facts load for the claim's check (claimLoad), so a job that claims reads once before its claim's write. Null when the
 * load fails or does not carry the rows (no facts statement): the job reads its task alone.
 */
async function startRead(db: Db, now: string, taskId: number, item: ItemKey): Promise<{ rows: TaskJobRows; loaded: ClaimLoaded } | null> {
  const loaded = await claimLoad(db, now, taskId, item, taskJobColumns(db, taskId, [SETTINGS.coreV2.name]));
  const rows = loaded ? taskJobRowsOfCarried(loaded.pre.g?.withRead?.rows) : null;
  if (!loaded || !rows) return null;
  return rows.task && itemId(rows.task.item) === itemId(item) ? { rows, loaded } : null;
}

/** claimableOn over `loaded` (claimLoad); null when it read no routing view: the caller reads as claimableOn does. */
function claimOf(loaded: ClaimLoaded, now: string, task: Task, login: string): Claimable[] | null {
  const g = loaded.pre.g;
  if (!g?.withRead?.route) return [];
  const [cand] = queuedCandsOf(queuedRouteCandsOfColumn(g.withRead.rows.cand), now, g.tracked, g.cfg.pipelineEnabled, g.quiet);
  if (!cand) return [];
  const route = routeOn(g.withRead.route, cand, login);
  if (!route) return [];
  const f = loaded.facts.get(itemId(task.item));
  const hold = f ? queuedHold(cand.task, f) : null;
  return hold && hold !== "harness" && hold.kind === "runner" ? [{ task: cand.task, login: route.login, pre: loaded.pre, ...(g.withRead.envs ? { envs: g.withRead.envs } : {}), ...routeKind(route) }] : [];
}

/**
 * Claims queued tasks for Task Runners and runs them, each to its end, at once beside each other. A harness task's run,
 * which the reducer claimed in its own transaction, is run here too. A claimed run this process does not execute is lost
 * (the job that ran it ended): it ends as infra on the runner layer, and the retry rule backs it off; a cancelled task's run
 * ends as cancelled, which counts for nothing.
 *
 * With `o.taskId` (a task job) only that task: claimed when it may be (on `o.login`, the schedule's binding, checked by
 * claimableOn; with no login, by a routing pass over the queue), and not looked for when its run goes on or it is not queued;
 * its harness run run; or its open run ended as lost when a job before this one left it. A harness run goes on in any job, a resumed one too (a park on the gate's build task, or a
 * restart): it makes its merge again from the task's starting head, its gate finds the build task it waited for
 * (src/task/build-check.ts gateTaskOnce), and the push's head lease refuses a second push of a branch an earlier execution moved.
 * A task's jobs never overlap (src/runner/core-schedule.ts), so the Task Runner run a job finds open was begun by a job whose
 * process is gone: this job itself before the runner restarted, or an earlier job of the task that ended. It goes on from its
 * last model call (src/task/session.ts cutOff) instead of being lost: always in a resumed job, and in any other job when that
 * call is still open (a Task Runner works on it, or its reply waits unread), or, for a run in its passes, when a pass call its
 * passes record names is (openCallLeft), at most RUN_TAKEOVERS_MAX times per run. A stop the job may not resume from leaves such
 * calls (openRunCall), so a restart never fails the work a Task Runner does meanwhile; a cancel or the job's own end withdraws
 * them, and the next job loses the run.
 */
export async function taskStep(db: Db, now: string, deps?: Partial<CoreDeps>, o: StepOptions = {}): Promise<StepReport> {
  // A task job reads its task, the task's runs and the core switch in one statement. What it reads after a write of its own (a
  // lost end sent again, a run lost) it reads again. A bound job's first start, which claims its task, reads them with the
  // claim's facts load (startRead); a resumed one goes on from its open run and claims nothing.
  const bound = o.taskId !== undefined && o.login !== undefined && o.item !== undefined && (o.job?.resumes ?? 0) === 0;
  const started = bound ? await startRead(db, now, o.taskId!, o.item!) : null;
  const first = started?.rows ?? (o.taskId !== undefined ? await taskJobRows(db, o.taskId, [SETTINGS.coreV2.name]) : null);
  if (!(first ? configOf(first.settings).coreV2 : await coreOn(db))) return OFF;
  if (o.taskId !== undefined) parkAlso([wakeKey.task(o.taskId)]);
  const clock = deps?.now ?? wall;
  const log = o.log ?? (() => {});
  const work: { task: Task; run: TaskRun }[] = [];
  let lost = 0;
  let wrote = false;
  const taskOf = async (id: number): Promise<Task | null> => (first && !wrote && first.task?.id === id ? first.task : await loadTask(db, id));

  // A run whose end was written but not applied (the reducer's event was lost): its end goes to the reducer again.
  for (const run of first ? first.ended : await endedRunsOfRunningTasks(db)) {
    if (executing.has(run.id) || !run.end) continue;
    const task = await taskOf(run.taskId);
    if (!task) continue;
    const at = run.endedAt ?? clock();
    wrote = true;
    await emit(db, endEvent(task, run.id, run.end, at));
    await readMoved(db, task, run.end, at);
    lost++;
  }

  for (const run of first && !wrote ? first.live : await liveRuns(db, o.taskId !== undefined ? { taskId: o.taskId } : undefined)) {
    if (executing.has(run.id)) continue;
    const task = await taskOf(run.taskId);
    if (!task) continue;
    const resumed = o.taskId !== undefined && (o.job?.resumes ?? 0) > 0;
    const harness = run.runner === null && HARNESS_KINDS.includes(task.kind);
    const goesOn = run.runner !== null && !HARNESS_KINDS.includes(task.kind) && task.state === "running" && (resumed
      || (await openCallLeft(db, run, deps) && await takeOverRun(db, run.id, RUN_TAKEOVERS_MAX)));
    if ((harness || goesOn) && task.state === "running") work.push({ task, run });
    else {
      wrote = true;
      if (await lose(db, task, run, clock(), "the job that ran it ended")) lost++;
    }
  }

  const own = o.taskId;
  const claims = own === undefined ? await claimable(db, now)
    : work.some(({ task }) => task.id === own) ? []
    : o.login !== undefined ? await claimableOn(db, now, own, o.login, await taskOf(own), wrote ? null : started?.loaded)
    : (await taskOf(own))?.state === "queued" ? await claimable(db, now, own) : [];
  for (const { task: routed, login, pre, envs, ...kind } of claims) {
    // The routing reads tasks without their instruction (queuedRouteCands): the run gets the whole task.
    const task = await taskOf(routed.id);
    if (!task) continue;
    try {
      // One `task-claim` round (src/db/path-meter.ts): a task claimed, aged from when it could be claimed (its job's request, or
      // its creation or backoff end when later).
      const claimed = await metered(db, "task-claim", async () => {
        const at = clock();
        const c = await claim(db, task, login, at, pre, envs, kind);
        const from = Math.max(...[o.queuedAt, task.createdAt, task.notBefore].map((t) => Date.parse(t ?? "")).filter(Number.isFinite));
        if (c) noteUnits(1, { ages: Number.isFinite(from) ? [Date.parse(at) - from] : [] });
        return c;
      });
      if (claimed) work.push(claimed);
    } catch (e) {
      log(`task ${task.id} (${task.kind}) on ${itemId(task.item)}: not claimed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // A run that parked (src/runner/park.ts) stays open: the job parks once every run here settled, and goes on from it when woken.
  // A run whose saved state is newer than this build (NewerStateError) stays open too, and the job is handed over to a newer
  // worker: that wins over a park, since the resumed job parks again on its own wait.
  let parked: ParkedError | null = null, newer: NewerStateError | null = null;
  await Promise.all(work.map(async ({ task, run }) => {
    try {
      await execute(db, task, run, deps, clock, log);
    } catch (e) {
      if (e instanceof ParkedError) parked ??= e;
      else if (e instanceof NewerStateError) newer ??= e;
      else log(`task ${task.id} (${task.kind}) on ${itemId(task.item)}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }));
  if (newer) throw newer;
  if (parked) throw parked;
  return { did: work.length + lost };
}

/**
 * Whether a run whose job ended left a model call still open that the task's next job can go on from (src/task/session.ts
 * cutOff): its last call (task_runs.call_id), or, for a run in its passes, a pass call its passes record names. A pass call
 * counts only when the record has a plan and the run noted its workspace, as cutOff goes on from such a record only.
 */
async function openCallLeft(db: Db, run: TaskRun, deps: Partial<CoreDeps> | undefined): Promise<boolean> {
  const earlier = deps?.session?.earlierCall ?? earlierCallOf;
  if (run.callId !== null && await earlier(db, run.callId) === "open") return true;
  if (run.workspaceId === null) return false;
  const record = await loadPassRecord(db, run.id);
  if (record?.plan == null) return false;
  for (const c of Object.values(record.calls ?? {})) {
    if (typeof c?.call === "string" && await earlier(db, c.call) === "open") return true;
  }
  return false;
}

/**
 * Binds a queued task to a runner in one transaction with the claim's event: the task is running, its run claimed and the
 * item working, or none of it (I2). The workspace slot is checked inside that transaction, as claimable() read it before
 * other task jobs claimed: with none free the task stays queued, and the item is reduced again into its pod wait. The
 * transaction holds the item's domain and the workspace slots, which every claim of a slot takes, so claims of other items
 * wait only for each other's slot check and take. The environments are read before it, as no claim changes them (`read`: as the
 * claim's check read them just before, claimRead), and so is what the claim's reduce reads outside the item's rows (prepareStep).
 * `kind`: the route's restriction, and the review-channel start a claim on a shared runner counts toward its poster's daily limit;
 * at the limit nothing is claimed and the task stays queued, and the routing leaves it until the limit's window frees a review. A
 * restricted route is checked again against the item's row and mark under its lock: when its start is no longer the poster's own
 * (a maintainer started or approved it since the routing read), nothing is claimed and the next routing pass routes it normally.
 */
export async function claim(db: Db, task: Task, login: string, at: string, given?: Preload | null, read?: EnvRecord[], kind: RouteKind = {}): Promise<{ task: Task; run: TaskRun } | null> {
  const restricted = kind.restricted === true;
  let full = false;
  const envs = read ?? await sessionEnvironments(db, Date.parse(at));
  const pre = await prepared(db, task.item, at, given);
  const run = await db.write(async () => {
    full = false;
    // The run's id is taken in the slot check's message, so the claim's insert can go with the reduce's reads.
    const [free, id] = await Promise.all([workspaceSlotFree(db, task.item, Date.parse(at), task.pushes, envs), nextRunId(db)]);
    if (!free) {
      full = true;
      return null;
    }
    if (restricted && !(await stillRestricted(db, task))) return null;
    const r = await claimRun(db, task.id, { taskId: task.id, try: task.tries + 1, runner: { login, helper: null }, callId: null, workspaceId: null, claimedAt: at }, { id, restricted });
    if (!r) return null;
    // Counted only with a claim that took: at the limit the claim is rolled back.
    if (kind.counts && !restricted && !(await countReviewStart(db, task.item, kind.counts.at, kind.counts.limit, at))) throw new AtReviewLimit();
    // The route decides whether this try runs on the starter's restricted Task Runner (src/remote/restricted.ts).
    if (restricted || task.restricted) await setTaskRestricted(db, task.id, restricted);
    await reduceItem(db, { item: task.item, at, kind: "run-claimed", taskId: task.id, runId: r.id, runner: login }, undefined, { pre });
    return r;
  }, { locks: [itemDomain(task.item), WORKSPACE_SLOTS], pipeline: true }).catch((e: unknown) => {
    if (e instanceof AtReviewLimit) return null;
    throw e;
  });
  if (full) await recheckItem(db, task.item, at, "recheck");
  if (!run) return null;
  const { restricted: _was, ...rest } = task;
  return { task: { ...rest, state: "running", ...(restricted && { restricted: true as const }) }, run };
}

/** A claim's review-channel start found its poster at the daily limit: the claim's write rolls back. */
class AtReviewLimit extends Error {}

/** Whether the task's item still routes its review to the starter's restricted Task Runner (restrictedStarter), read in the caller's write. */
async function stillRestricted(db: Db, task: Task): Promise<boolean> {
  const [row, marks] = await Promise.all([loadItemRow(db, task.item), reviewChannelMarks(db, [task.item])]);
  return restrictedStarter(task, row, marks.get(itemId(task.item))) !== null;
}

/**
 * prepareStep for a reduce inside a claim's or a run end's write, over `given` (the routing's load) when there is one; when it
 * fails, the reduce reads everything itself.
 */
async function prepared(db: Db, item: ItemKey, at: string, given?: Preload | null): Promise<Preload | null> {
  return await prepareStep(db, item, at, { ...(given ? { pre: given } : {}) }).catch((e: unknown) => {
    console.error(`core: facts of ${itemId(item)} not read before the write: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  });
}

/** Runs one claimed run to its end through the item session and hands its end to the reducer. */
async function execute(db: Db, task: Task, run: TaskRun, deps: Partial<CoreDeps> | undefined, clock: () => string, log: (line: string) => void): Promise<void> {
  executing.add(run.id);
  let end: RunEnd;
  try {
    const g = deps?.gate ?? realGateDeps;
    const session: SessionDeps = { gate: (d, input) => gate(d, input, g), ...(deps?.session ?? realSessionDeps), now: deps?.session?.now ?? clock };
    const kind = deps?.kinds?.[task.kind] ?? KINDS[task.kind];
    end = kind.run ? await kind.run(db, task, run, { session, gate: g }) : await runTask(db, task, run, kind, session);
  } catch (e) {
    if (e instanceof ParkedError || e instanceof NewerStateError) throw e;
    // runTask ends every failure itself, except a stop of its job (StoppedError), AutoCraft's own fault (HarnessFault) and a
    // fault before it ran. An own fault (FaultEnd) holds `harness` on health, and the task waits for a deploy of new code
    // (src/runner/core-health.ts releaseFaults), with no backoff and no try. A stop because the task no longer runs
    // (TaskStoppedError: it was cancelled) is a cancelled end, no try and no layer's failure; any other stop of the job (the
    // pipeline switched off) is a runner-layer infra end, and the task is tried again.
    const message = e instanceof Error ? e.message : String(e);
    end = e instanceof HarnessFault
      ? { end: "fault", error: `AutoCraft's own fault: ${message}` }
      : e instanceof TaskStoppedError
        ? { end: "cancelled", error: `the job was stopped: ${message}` }
        : { end: "infra", layer: infraLayerOf(e) ?? "runner", error: e instanceof StoppedError ? `the job was stopped: ${message}` : message };
  } finally {
    executing.delete(run.id);
  }
  const at = clock();
  // The run's turns and cost were added turn by turn (noteRun).
  await finish(db, task, run.id, end, at);
  log(`task ${task.id} (${task.kind}) on ${itemId(task.item)}: ${end.end === "infra" ? `infra (${end.layer}): ${end.error}` : end.end === "stopped" ? `stopped (${end.limit}): ${end.error}` : end.end === "fault" ? end.error : end.end === "unread" ? `diff unread: ${end.error}` : end.end === "source-size" ? `source size: ${end.error}` : end.end === "clone-incomplete" ? `clone incomplete: ${end.error}` : end.end === "packages-missing" ? `packages missing: ${end.error}` : end.end === "cancelled" ? `cancelled: ${end.error}` : end.outcome}`);
}

/**
 * A run whose executor is gone ends as infra on the runner layer, or as cancelled (CancelledEnd) when its task was cancelled,
 * which is no try and no layer's failure; false when it had ended meanwhile. Its last model call and
 * the pass calls its passes record names are withdrawn when still open, so they hold no Task Runner slot and no workspace the
 * next try needs, and their unread replies are cleared. The gate build tasks it left stay while the task runs: its next try
 * gates the same change on them (src/task/build-check.ts queue); they are cancelled when the task ends (src/task/stop.ts
 * stopTasks) or no longer runs.
 */
async function lose(db: Db, task: Task, run: TaskRun, at: string, why: string): Promise<boolean> {
  const failed = (what: string) => (e: unknown) => console.error(`core: ${what} of task ${task.id}'s run ${run.id} failed: ${e instanceof Error ? e.message : String(e)}`);
  const record = await loadPassRecord(db, run.id).catch((e: unknown) => (failed("reading the passes record")(e), null));
  const ids = runCallIds(run.callId, record);
  await withdrawRunCalls(db, run.callId, record, `its task's run ended: ${why}`).catch(failed("withdrawing the calls"));
  if (ids.length) await takeReplies(db, ids, Date.parse(at)).catch(failed("clearing the replies"));
  if (task.state !== "running") await cancelGateBuildTasks(db, task).catch((e: unknown) => console.error(`core: gate build tasks of task ${task.id} not cancelled: ${e instanceof Error ? e.message : String(e)}`));
  const endAt = (state: Task["state"] | undefined): RunEnd => state === "cancelled" ? { end: "cancelled", error: why } : { end: "infra", layer: "runner", error: why };
  // The task's state is read again in the end's write: a cancel since `task` was read (stopTasks leaves the open run to its
  // job) still ends the run as cancelled.
  return await finish(db, task, run.id, endAt(task.state), at, async () => endAt((await loadTask(db, task.id))?.state ?? task.state));
}

/** Sentinel thrown inside a write transaction to roll back `handLate` when `endRun` finds the run already ended. */
class RunAlreadyEnded extends Error {}

/**
 * Ends `runId` inside the caller's write transaction, running `handLate` first when `opened` is set. Returns false without
 * calling `handLate` when the run had already ended; throws `RunAlreadyEnded` to roll back `handLate` if another writer ended
 * the run between the open check and `endRun`.
 */
async function endWithHandover(db: Db, task: Task, runId: number, end: RunEnd, at: string, opened: number | undefined): Promise<boolean> {
  if (opened === undefined) return await endRun(db, runId, end, { at });
  const run = await loadRun(db, runId);
  if (!run || run.endedAt !== null) return false;
  const ended = await handLate(db, task.item, end, at);
  if (!(await endRun(db, runId, ended, { at }))) throw new RunAlreadyEnded();
  return true;
}

/**
 * Ends a run and applies its end to the item in one transaction, so the item is never working without a claimed run (I2).
 * When that write fails, the end is written alone and its event is sent again by the next task step (the ended run of a
 * running task). An implementation that opened a PR then first tries the late hand-over (handLate) again with its end, in a
 * write of its own under the same locks, so the instructions that came after the push still reach the PR and the issue marks
 * them handed when the event applies; only when that write fails too is the end written as it came. False when the run had
 * ended (without committing any hand-over on the PR). `again`, when given, decides the end once more inside the write, from
 * what holds then (lose: the task's state); it never decides an implementation's pushed end.
 */
async function finish(db: Db, task: Task, runId: number, given: RunEnd, at: string, again?: () => Promise<RunEnd>): Promise<boolean> {
  // One `task-finish` round (src/db/path-meter.ts): a run ended.
  return await metered(db, "task-finish", async () => {
    const ended = await finishRun(db, task, runId, given, at, again);
    if (ended) noteUnits(1);
    return ended;
  });
}

async function finishRun(db: Db, task: Task, runId: number, given: RunEnd, at: string, again?: () => Promise<RunEnd>): Promise<boolean> {
  let end = given;
  let event = endEvent(task, runId, end, at);
  // An implementation that opened a PR hands it the instructions that came since its push's hand-over, in the same write as its end.
  const opened = task.kind === "implement" && end.end === "outcome" && end.outcome === "pushed" ? end.result.openedPr : undefined;
  const locks = [itemDomain(task.item), ...(opened === undefined ? [] : [itemDomain({ repo: task.item.repo, number: opened })])];
  // What the reduce reads outside the item's rows, and GitHub, is read before the write.
  const loaded = await prepared(db, task.item, at);
  // Not its workspace pool: the run's end frees a slot, which a pool read before the write still counts, and a task the step
  // queues would wait for a pod with none to wake it. The reduce in the write reads the pool afresh.
  const pre = loaded?.kept ? { ...loaded, kept: { ahead: loaded.kept.ahead, envs: loaded.kept.envs } } : loaded;
  try {
    const wrote = await db.write(async () => {
      if (again) {
        end = await again();
        event = endEvent(task, runId, end, at);
      }
      if (!(await endWithHandover(db, task, runId, end, at, opened))) return false;
      await reduceItem(db, event, undefined, { pre });
      return true;
    }, { locks, pipeline: true });
    if (wrote) await readMoved(db, task, end, at);
    return wrote;
  } catch (e) {
    if (e instanceof RunAlreadyEnded) return false;
    console.error(`core: event ${event.kind} on ${itemId(task.item)} not applied with its run's end: ${e instanceof Error ? e.message : String(e)}`);
    if (!(await endAlone(db, task, runId, end, at, opened, locks))) return false;
    // The event reads the run's end as written (loadTaskRuns), so the parts the retried hand-over handed reach the issue's reduce.
    try {
      await emit(db, event);
    } finally {
      await readMoved(db, task, end, at);
    }
    return true;
  }
}

/**
 * The run's end written without its event (finish's fallback); false when the run had ended. For an implementation that opened
 * PR `opened`, the late hand-over is made again in the same write, under the issue's and the PR's locks, without committing the
 * hand-over if the run had already ended; when that write fails for another reason, it is logged and the end is written as it came.
 */
async function endAlone(db: Db, task: Task, runId: number, end: RunEnd, at: string, opened: number | undefined, locks: string[]): Promise<boolean> {
  if (opened !== undefined) {
    try {
      return await db.write(() => endWithHandover(db, task, runId, end, at, opened), { locks });
    } catch (e) {
      if (e instanceof RunAlreadyEnded) return false;
      console.error(`core: instructions on ${itemId(task.item)} since its push not handed to #${opened}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return await endRun(db, runId, end, { at });
}

/**
 * A run whose diff read found the PR's live head moved on (InfraEnd.movedTo): the PR is read again, so the head-moved event of
 * the live head comes without waiting for a webhook or the poll, and next() starts the work there. A failed queue is logged; the
 * poll still reads the PR, and the run's end stands. The request replaces one the PR has queued (`replace`), so a CI row does not
 * keep it behind the other events and a read the drain has started at the old head does not remove it.
 */
async function readMoved(db: Db, task: Task, end: RunEnd, at: string): Promise<void> {
  if (end.end !== "infra" || end.movedTo === undefined) return;
  try {
    await queueSyncRequests(db, [{ repo: task.item.repo, number: task.item.number, event: "pull_request", requestedAt: at.replace(/\.\d+Z$/, "Z") }], { replace: true });
  } catch (e) {
    console.error(`core: re-read of ${itemId(task.item)} at its live head ${end.movedTo.slice(0, 7)} not queued: ${e instanceof Error ? e.message : String(e)}`);
  }
}

function endEvent(task: Task, runId: number, end: RunEnd, at: string): ItemEvent {
  return end.end === "infra"
    ? { item: task.item, at, kind: "run-lost", taskId: task.id, runId, layer: end.layer, error: end.error, ...(end.movedTo !== undefined && { movedTo: end.movedTo }) }
    : { item: task.item, at, kind: "run-ended", taskId: task.id, runId, ...(end.end === "cancelled" && { cancelled: true as const }) };
}

/**
 * The tasks a task job is due for: the queued model tasks the routing binds now (routedTasks: those whose hold is the runner wait,
 * bound to a runner with room), each with the login it was bound to; harness tasks the reducer claimed; and tasks with an open run
 * (`login` null). The job itself decides (taskStep with its task and login) on facts read then, so a job queued for a task whose
 * hold or route changed meanwhile ends having done nothing.
 */
export async function taskWork(db: Db, now: string): Promise<{ task: Task; login: string | null }[]> {
  const out = new Map<number, { task: Task; login: string | null }>();
  for (const r of (await routedTasks(db, now)).routes.values()) out.set(r.task.id, r);
  for (const run of [...(await liveRuns(db)), ...(await endedRunsOfRunningTasks(db))]) {
    if (out.has(run.taskId)) continue;
    const task = await loadTask(db, run.taskId);
    if (task) out.set(task.id, { task, login: null });
  }
  return [...out.values()];
}

// ---- merge --------------------------------------------------------------------------------------------------------------

/**
 * The effects that only wake their repo's merge pass, which takes a PR that left the queue out of its car; their outcome never
 * reports a refusal (design 3.6). The merge step claims them and the effects step leaves them out, so a wake stays pending
 * until a merge job takes it.
 */
export const MERGE_WAKE_KINDS: readonly EffectKind[] = ["request-merge", "leave-merge"];

/**
 * Works the merge lanes (src/data/merge/lanes.ts): wakes the lanes of repos with a due `request-merge` or `leave-merge` effect
 * (MERGE_WAKE_KINDS), reads the CI of PRs with a goal that is due (src/item/ci-poll.ts) through `querier`, and runs, through `merge`,
 * a merge pass for each due lane it claims, up to MERGE_PASSES_AT_ONCE at a time, claiming the next as each ends. Other merge jobs
 * claim other lanes beside it, so no repo waits for another's pass. What the merge mechanics did comes back as item events and
 * batch re-checks; the status step brings their status comments and merge checks up to date. A repo whose CI read or merge pass
 * fails is logged and listed on health until that pass succeeds there (src/runner/core-pass-faults.ts); the other repos go on.
 * Once `o.timeUp` is true no further lane is claimed, a pass already running starts no further round and, once it has built its
 * car, tells no further place after its first (src/merge/train/pass.ts), and the CI read sends no further query batch: a pass cut
 * short leaves its lane due at once, and keeps its repo's stored fault until one reaches the end.
 */
export async function mergeStep(db: Db, now: string, deps?: Partial<CoreDeps>, o: StepOptions = {}): Promise<StepReport> {
  if (!(await coreOn(db))) return OFF;
  const clock = deps?.now ?? wall;
  const log = o.log ?? (() => {});
  const timeUp = o.timeUp;
  const job: MergeJob = o.job ?? { id: 0, resumes: 0 };
  const holder: LaneHolder = { job: job.id, epoch: job.epoch ?? null };
  // The lanes' clock: the step's time, advanced by how long the step has run (the wall clock, or the simulator's).
  const t0 = Date.parse(clock());
  const laneMs = (): number => Date.parse(now) + Date.parse(clock()) - t0;
  // Counted as `effects` rounds (src/db/path-meter.ts), like the other effects' (effectsStep).
  let did = await metered(db, "effects", () => wakeMergeLanes(db, MERGE_WAKE_KINDS, now, now));
  const marks = await loadLaneState(db, ["mark"]);
  const faults = await loadPassFaults(db, marks);
  const passes: { pass: PassKind; repo: string; error: string }[] = [];
  // Repos whose CI read or merge pass stopped at the time limit before all of it: their stored faults stay until one reaches them.
  const unread: { pass: PassKind; repo: string }[] = [];
  // Repos whose merge pass ran in this job: a stored merge fault of another repo is that repo's next pass's to clear.
  const passed = new Set<string>();
  const ran = new Set<PassKind>();
  // A caller that brings its own sender (the simulator, tests) reads no real GitHub.
  const querier = deps?.querier !== undefined ? deps.querier : deps?.send ? null : undefined;
  // Below its reserve the read fails as each repo's `ci` fault rather than sleep. GitHub's REST endpoint is asked for an unknown
  // mergeable state only where the reads go to GitHub itself. The merge passes do not wait for it: they read next()'s queue, which
  // a reading reaches only through the reducer's next item job. One merge job reads at a time (the `ci-read` lease): merge jobs
  // run side by side, and two reads of the same due PRs would ask GitHub twice.
  const ciRead = async (): Promise<void> => {
    if (querier === null) return;
    if (!(await take(db, CI_READ_LEASE, job.id, "merge"))) return;
    try {
      ran.add("ci");
      const read = await readCi(db, () => querier ?? new Client(1000, undefined, { waits: false }), now, log, querier ? null : undefined, timeUp ? { timeUp } : {});
      for (const r of read) {
        if (r.error !== undefined) passes.push({ pass: "ci", repo: r.repo, error: r.error });
        else if (r.left) unread.push({ pass: "ci", repo: r.repo });
      }
      did += read.reduce((n, r) => n + r.read, 0);
    } finally {
      await release(db, CI_READ_LEASE, job.id);
    }
  };
  const merge = deps?.merge ?? mergeAdapter;
  let applied = 0;
  // A repo's `car-place` events wait here and are applied together (applyPlaces), before the repo's next other event and before
  // its pass releases the repo's lease, so each item still sees its events in order. Those that move more than the place go through
  // the reducer. flushPlaces never rejects: it runs as a pass ends, where its failure would replace the pass's own result, and the
  // train counts every buffered place as told, so one that cannot be emitted must not drop those behind it.
  const places = new Map<string, PlaceEvent[]>();
  const flushPlaces = async (repo: string): Promise<void> => {
    const due = places.get(repo);
    if (!due) return;
    places.delete(repo);
    const left = await applyPlaces(db, due, clock()).catch((e) => {
      log(`merge places: ${repo}: ${e instanceof Error ? e.message : String(e)}; applied through the reducer`);
      return due;
    });
    for (const e of left) {
      await emit(db, { item: e.item, at: clock(), kind: "merge-event", event: e })
        .catch((err) => log(`merge places: ${e.item.repo}#${e.item.number}: ${err instanceof Error ? err.message : String(err)}`));
    }
  };
  // Each other merge event is applied as it happens: a merge-started is written before the merge call it names (I2).
  const apply = async (e: MergeEvent) => {
    applied++;
    if (e.kind === "car-place") {
      const due = places.get(e.item.repo);
      if (due) due.push(e);
      else places.set(e.item.repo, [e]);
      return;
    }
    await flushPlaces(e.item.repo);
    await emit(db, { item: e.item, at: clock(), kind: "merge-event", event: e });
  };
  // The events of one pass share the facts' repo-wide reads (src/item/pass-reads.ts), and a pass whose time is up stops at its
  // next clean point (between rounds, between places told), leaving its lane due at once.
  let stopped: StoppedError | null = null;
  // A pass whose lane is due again by the time it ended (a row queued meanwhile, work left): the job claims again.
  let dueAgain = false;
  // Passes of each repo in this job: past MERGE_REPASSES_MAX a lane due again waits for the poll instead.
  const passesOf = new Map<string, number>();
  // Repos whose passes run now: the job's claims pass over them.
  const inPass = new Set<string>();
  const passOf = async (lane: ClaimedLane): Promise<void> => {
    const repo = lane.repo;
    const start = laneMs();
    let left = false;
    let failed = false;
    let queued: string[] | undefined;
    let wakeAt: string | undefined;
    passed.add(repo);
    ran.add("merge");
    const nth = (passesOf.get(repo) ?? 0) + 1;
    passesOf.set(repo, nth);
    // One `merge:<repo>` round (src/db/path-meter.ts): the repo's pass as one unit, aged from when its lane came due, its lane's
    // release included.
    await metered(db, `merge:${repo}`, async () => {
      try {
        await withSharedReads(db, async () => {
          noteUnits(1, lane.dueAt ? { ages: [Math.max(0, start - Date.parse(lane.dueAt))] } : {});
          // Its places are applied before the cars' re-checks (emitPass), which read them, and also when the pass failed. The adapter
          // flushes them under the repo's lease; the `finally` writes what one that does not left buffered.
          const flush = () => flushPlaces(repo);
          let pass: Awaited<ReturnType<typeof merge.run>>;
          try { pass = await merge.run(db, repo, job, apply, { flush, held: true, ...(timeUp ? { timeUp } : {}) }); } finally { await flush(); }
          did += pass.events.length + pass.batches.length;
          queued = pass.queued;
          wakeAt = pass.wakeAt;
          if (pass.left) { left = true; unread.push({ pass: "merge", repo }); }
          await emitPass(db, pass, clock());
        });
      } catch (e) {
        // A stop of the job ends the job once the passes already running are done; any other failure is this repo's alone.
        if (e instanceof StoppedError) { stopped ??= e; left = true; } else if (e instanceof MergeLaneLost) {
          // Another job's pass has the repo now: not a fault of the repo's pass, and its stored fault is that pass's to clear.
          log(`merge pass: ${repo}: ${e.message}`);
          unread.push({ pass: "merge", repo });
        } else {
          const error = e instanceof Error ? e.message : String(e);
          log(`merge pass: ${repo}: ${error}`);
          passes.push({ pass: "merge", repo, error });
          failed = true;
        }
      } finally {
        const end = laneMs();
        const endAt = new Date(end).toISOString();
        // The poll, or the end of the train's wait when that comes first: never at once, so a wait read on another clock (the
        // simulator's) cannot keep the job claiming the lane again.
        const wake = wakeAt === undefined ? NaN : Date.parse(wakeAt);
        const pollAt = new Date(wake < end + QUEUE_POLL_MS ? Math.max(wake, end + 1000) : end + QUEUE_POLL_MS).toISOString();
        // A queue that changes during every pass leaves the repo's next pass to the poll once it passed MERGE_REPASSES_MAX times.
        const again = nth >= MERGE_REPASSES_MAX ? undefined : queued;
        if (queued && !again) log(`merge pass: ${repo}: passed ${nth} times in this job; what was queued meanwhile waits for the poll`);
        const due = await finishMergeLane(db, { repo, holder, at: endAt, passMs: end - start, again: left ? now : null, failed, pollAt, ...(again ? { queued: again } : {}) })
          .catch((e) => { log(`merge lane: ${repo}: not released (${e instanceof Error ? e.message : String(e)}); free again once this job ends`); return null; });
        if (due !== null && due <= endAt) dueAgain = true;
      }
    });
  };
  // Claims as many due lanes as passes may start; each time a pass ends it claims again while the last claim found more due lanes
  // than it had room for, or a lane of its own is due again. None once time is up or the job stops. Lanes that come due otherwise
  // meanwhile are the next merge job's (the schedule keeps one queued beside the running ones).
  const mergePasses = async (): Promise<void> => {
    const running = new Set<Promise<void>>();
    let late = false;
    let more = true;
    for (let first = true; ; first = false) {
      if (!first && !late && timeUp && (await timeUp())) late = true;
      const room = stopped || late ? 0 : MERGE_PASSES_AT_ONCE - running.size;
      const t = laneMs();
      const claim: boolean = room > 0 && (more || dueAgain);
      dueAgain = false;
      // The first claim also takes back the lanes this job held before it was stopped and resumed.
      const lanes: ClaimedLane[] = claim ? await claimMergeLanes(db, { holder, at: new Date(t).toISOString(), leaseUntil: new Date(t + MERGE_LANE_LEASE_MS).toISOString(), limit: room, own: first, skip: [...inPass] }) : [];
      if (claim) more = lanes.length === room;
      for (const lane of lanes) {
        inPass.add(lane.repo);
        const p: Promise<void> = passOf(lane).finally(() => { running.delete(p); inPass.delete(lane.repo); });
        running.add(p);
      }
      if (!running.size) break;
      await Promise.race(running);
    }
    if (late) log("merge passes: time is up; the lanes still due wait for the next merge job");
  };
  // Both end before the job goes on, also when one fails: a merge pass never outlives its job.
  const [ci, merged] = await Promise.allSettled([ciRead(), mergePasses()]);
  // Events a pass told for an item of another repo than its own.
  for (const repo of [...places.keys()]) await flushPlaces(repo);
  if (stopped) throw stopped;
  for (const r of [ci, merged]) if (r.status === "rejected") throw r.reason;
  await notePasses(db, faults.filter((f) => f.pass !== "merge" || passed.has(f.repo)), passes, ran, clock(), unread).catch((e) => log(`pass faults: ${e instanceof Error ? e.message : String(e)}`));
  return { did: did + applied };
}

/**
 * Stores the passes that failed, and clears the stored failures of the passes that ran in this job and did not fail on their
 * repo: they succeeded there, or the repo had nothing left for them. A repo the pass did not finish (`unread`: its time was
 * up) keeps its stored failure.
 */
async function notePasses(db: Db, known: Awaited<ReturnType<typeof loadPassFaults>>, failed: readonly { pass: PassKind; repo: string; error: string }[], ran: ReadonlySet<PassKind>, at: string, unread: readonly { pass: PassKind; repo: string }[] = []): Promise<void> {
  for (const p of failed) await recordPassFault(db, { pass: p.pass, repo: p.repo, at, error: p.error });
  const kept = (f: { pass: PassKind; repo: string }) => [...failed, ...unread].some((p) => p.pass === f.pass && p.repo === f.repo);
  await clearPassFaults(db, known.filter((f) => ran.has(f.pass) && !kept(f)));
}

/** How soon a lane whose repo still has a merge queue or a car in flight is due again: CI and the default branch move outside AutoCraft. */
export const QUEUE_POLL_MS = 60_000;
/** Merge passes one merge job runs at the same time. */
export const MERGE_PASSES_AT_ONCE = 8;
/** Merge jobs the schedule keeps live at most: a further one starts on due lanes while the others' passes run. */
export const MERGE_JOBS_AT_ONCE = 3;
/** Passes of one repo in one merge job after which a lane due again at once (its queue changed during the pass) waits for the poll. */
export const MERGE_REPASSES_MAX = 20;
/** The work lease of the CI read: one merge job reads at a time. */
const CI_READ_LEASE = "merge-ci-read";

/**
 * A merge pass as events: each item's merge event, then each batch's move as a re-check of its members and the cars behind. A car
 * that forms re-checks no PR waiting in the queue: its members moved on their `joined-car` events, and the pass tells each queued
 * PR whose place changed with a `car-place` event.
 */
export async function emitPass(db: Db, pass: MergePass, at: string): Promise<void> {
  for (const e of pass.events) await emit(db, { item: e.item, at, kind: "merge-event", event: e });
  for (const b of pass.batches) {
    const keys: RecheckKey[] = [{ kind: "ci", ref: refs.batch(b.batch) }, { kind: "item", ref: refs.batch(b.batch) }];
    const event: RecheckEvent = { kind: "batch-changed", repo: b.repo, batch: b.batch, change: b.change, at, keys };
    await emit(db, event);
  }
}

/**
 * Whether a merge job is due: a `request-merge` or `leave-merge` due now, or, where the schedule asks (`check`), a merge lane due
 * and free (or a repo with a merge queue or a car in flight whose lane is asleep), or a PR whose CI read is due. One wave for the
 * lanes; the CI read is asked only when they answer no.
 */
export async function mergeWork(db: Db, now: string, check: { queues: boolean; ci: boolean }): Promise<boolean> {
  const d = await mergeLanesDue(db, MERGE_WAKE_KINDS, now, now);
  if (d.wake || (check.queues && (d.lanes > 0 || d.asleep))) return true;
  return check.ci && await ciReadWork(db, now);
}

// ---- effects ------------------------------------------------------------------------------------------------------------

/**
 * Sends the due effects (src/effects/outbox.ts) through `send`, all but the merge wakes (MERGE_WAKE_KINDS, the merge step's).
 * It runs no merge pass, CI read or status pass. Once `o.timeUp` is true no further write is sent: what is left stays due, so
 * the next job carries on, and nothing is sent twice.
 */
export async function effectsStep(db: Db, now: string, deps?: Partial<CoreDeps>, o: StepOptions = {}): Promise<StepReport> {
  if (!(await coreOn(db))) return OFF;
  // The real sender's writers, installed once in the process that sends (src/effects/writers.ts).
  if (!deps?.send && !effectWritersInstalled()) installEffectWriters(coreWriters());
  const send = deps?.send ?? sendEffect;
  const log = o.log ?? (() => {});
  const timeUp = o.timeUp;
  // One `effects` round (src/db/path-meter.ts): the outbox reports the effects it sends, aged from when each came due.
  const sent = await metered(db, "effects", () => runOutbox(db, now, { send, kinds: { not: MERGE_WAKE_KINDS }, ...(timeUp && { timeUp }) }));
  if (sent.left) log(`effects: ${sent.left} due writes left for the next job (time is up)`);
  return { did: sent.sent + sent.failed + sent.retried };
}

/** Whether an effects job is due: an effect other than a merge wake is due now. 1 statement. */
export async function effectsWork(db: Db, now: string): Promise<boolean> {
  return (await dueEffects(db, now, 1, { not: MERGE_WAKE_KINDS })).length > 0;
}

// ---- status -------------------------------------------------------------------------------------------------------------

/** The lane_state marks of the status step's passes: where the next pass of each starts (statusStep). */
const STATUS_MARK = "core_status";
const MERGE_CHECK_MARK = "core_merge_check";

/** The steps whose jobs change rows the status step's passes read: their running jobs hold its marks back. */
const STATUS_SOURCES = ["merge", "effects"];

/**
 * Queues the status comments of the items whose rows changed since the last pass (STATUS_MARK; every candidate on the first
 * pass), then the merge checks of the repos where a row changed since the last pass (a change of one row moves the places of
 * the others in its queue; MERGE_CHECK_MARK, every candidate on the first pass); the effects step sends them. Each mark moves
 * only once its pass went through, to the earlier of `now` and the start of every merge or effects job still running: rows
 * those jobs stamp before they commit are read by the next pass. A caller that brings its own sender (the simulator, tests)
 * gets no comments.
 */
export async function statusStep(db: Db, now: string, deps?: Partial<CoreDeps>, o: StepOptions = {}): Promise<StepReport> {
  if (!(await coreOn(db))) return OFF;
  if (deps?.send) return { did: 0, note: "no status comments for a caller's own sender" };
  const log = o.log ?? (() => {});
  const [marks, live] = await db.together(() => Promise.all([loadLaneState(db, ["mark"]), loadLiveJobs(db)]));
  const mark = statusMark(now, live);
  const failures: unknown[] = [];
  // The marks of the passes that went through, written together after both.
  const moved: string[] = [];
  const pass = async (step: string, run: (since: string | undefined) => Promise<number>): Promise<number> => {
    try {
      const n = await run(marks.get(`mark|${step}|`)?.value || undefined);
      moved.push(step);
      return n;
    } catch (e) {
      log(`${step === STATUS_MARK ? "status comments" : "merge checks"}: ${e instanceof Error ? e.message : String(e)}`);
      failures.push(e);
      return 0;
    }
  };
  const comments = await pass(STATUS_MARK, (since) => queueStatusEffects(db, now, since !== undefined ? { changedSince: since } : {}));
  const checks = await pass(MERGE_CHECK_MARK, (since) => queueMergeCheckEffects(db, now, since !== undefined ? { changedSince: since } : {}));
  if (moved.length) await saveLaneState(db, moved.map((step) => ({ kind: "mark" as const, step, value: mark })));
  if (failures.length) throw failures[0];
  return { did: comments + checks, note: `${comments} status comments and ${checks} merge checks queued` };
}

/** The status step's next mark: `now`, or the start of the earliest merge or effects job still running when that is earlier. */
export function statusMark(now: string, live: readonly Pick<LiveJob, "step" | "state" | "started_at">[]): string {
  let ms = Date.parse(now);
  for (const j of live) {
    if (j.state !== "running" || !STATUS_SOURCES.includes(j.step) || !j.started_at) continue;
    const at = Date.parse(j.started_at);
    if (Number.isFinite(at) && at < ms) ms = at;
  }
  return new Date(ms).toISOString();
}

/** Least time between two status jobs that follow a row change alone, and before a failed status job is queued again. */
export const STATUS_POLL_MS = 60_000;

/**
 * Whether a status job is due, given the newest status job (`status`, any state):
 * - a merge or effects job ended after it was requested and may have changed rows: it acted, failed, was cancelled or was resumed
 *   (any such job, not only the newest of its step);
 * - it failed, and STATUS_POLL_MS passed since it ended (its marks did not move);
 * - a row changed after it was requested (an item or task step, a webhook or a command), once STATUS_POLL_MS passed since.
 * At most 2 statements.
 */
export async function statusDue(db: Db, nowMs: number, status: Pick<JobRow, "id" | "state" | "requested_at" | "ended_at"> | undefined): Promise<boolean> {
  const requested = status?.requested_at ?? null;
  if (status?.state === "failed" && status.ended_at && nowMs - Date.parse(status.ended_at) >= STATUS_POLL_MS) return true;
  if (await endedSince(db, STATUS_SOURCES, requested, Number(status?.id ?? 0))) return true;
  if (requested && nowMs - Date.parse(requested) < STATUS_POLL_MS) return false;
  return await anyItemChangedSince(db, requested);
}

// ---- sweep --------------------------------------------------------------------------------------------------------------

/**
 * The 10-minute sweep (src/item/sweep.ts): a state it changes is a missed event, logged with its wait kind and stored with its
 * broken invariants for the `core` health check. Its re-runs stop at the job's time slice (`o.timeUp`) and the next sweep goes
 * on after the last item re-run (the mark's `resumeAfter`); the mark and the passes after the re-runs run either way. The mark's
 * corrections are this sweep's; its faults are this sweep's and those earlier parts found on the rows it did not check
 * (`earlierFaults`), so a fault that stays shows in health on every sweep, not only on those whose part covers its item.
 */
export async function sweepStep(db: Db, now: string, _deps?: Partial<CoreDeps>, o: StepOptions = {}): Promise<StepReport> {
  if (!(await coreOn(db))) return OFF;
  // One `core-sweep` round (src/db/path-meter.ts): the items it checked as units.
  return await metered(db, "core-sweep", () => sweepRound(db, now, o));
}

async function sweepRound(db: Db, now: string, o: StepOptions): Promise<StepReport> {
  const prev = await loadSweepMark(db);
  // A deploy restarts the runner, and a sweep takes minutes: a resumed sweep job goes on after the last item its earlier run saved.
  const job = o.job;
  const from = job && job.resumes > 0 ? sweepCursorOf(await loadSweepCursor(db, job.id)) : null;
  const r = await sweep(db, now, undefined, {
    timeUp: o.timeUp, after: prev?.resumeAfter ?? null,
    ...job ? { from, save: (c: SweepCursor) => saveSweepCursor(db, job.id, JSON.stringify(c)) } : {},
  });
  noteUnits(r.checked);
  const log = o.log ?? (() => {});
  const kept = await earlierFaults(db, prev?.violations ?? [], r).catch((e): StoredFault[] => (log(`earlier sweep faults: ${e instanceof Error ? e.message : String(e)}`), []));
  await saveSweepMark(db, {
    at: now, checked: r.checked,
    corrected: r.corrected.map((c) => ({ ref: itemId(c.item), waitKind: c.waitKind })),
    violations: [...r.violations.map((v) => ({ ref: itemId(v.item), invariant: v.invariant, detail: v.detail })), ...kept],
    resumeAfter: r.resumeAfter,
  });
  const left = r.resumeAfter ? `stopped after ${itemId(r.resumeAfter)} at its time slice; the rest go in the next sweep` : null;
  if (left) log(`sweep: ${left}`);
  // The automatic rule's new work: idle PRs that meet it now (a verdict, an opt-in, a switch or a tier changed since).
  const eligible = await emitAutoEligible(db, now).catch((e) => (log(`automatic rule: ${e instanceof Error ? e.message : String(e)}`), 0));
  // Status comments whose state line changed without a row change (CI counts, a runner's state): open started items, and rows
  // changed since their comment's last write that a status pass missed.
  await queueStatusEffects(db, now, { sweep: true }).catch((e) => log(`status comments: ${e instanceof Error ? e.message : String(e)}`));
  // Merge checks a status pass missed: rows changed after their check was written, approved items with no open check, open
  // checks in repos whose check was turned off, and successes left on items not merged (src/merge/check.ts SUCCESS_GRACE_MS).
  await queueMergeCheckEffects(db, now, { sweep: true }).catch((e) => log(`merge checks: ${e instanceof Error ? e.message : String(e)}`));
  const notices = await queueNotices(db, now).catch((e) => (log(`overdue notices: ${e instanceof Error ? e.message : String(e)}`), 0));
  const sessions = await sweepSessions(db, now).catch((e) => (log(`item sessions: ${e instanceof Error ? e.message : String(e)}`), 0));
  // Build tasks a task job queued and nobody will read: its job and its task ended before they started (a gate head the task's
  // own end did not cancel).
  const orphans = await cancelOrphanTasks(db).catch((e) => (log(`orphan build tasks: ${e instanceof Error ? e.message : String(e)}`), 0));
  const lost = await answerLostMessages(db, now).catch((e) => (log(`unread messages: ${e instanceof Error ? e.message : String(e)}`), 0));
  // Journal rows a run left behind (src/task/journal.ts): its end went past endRun, or a release before the journal ended it.
  await pruneStages(db, now).catch((e) => log(`task run stages: ${e instanceof Error ? e.message : String(e)}`));
  for (const c of r.corrected) log(`sweep: ${itemId(c.item)} changed (a missed event${c.waitKind ? `, wait ${c.waitKind}` : ""})`);
  for (const v of r.violations) log(`sweep: ${itemId(v.item)} ${v.invariant}: ${v.detail}`);
  return { did: r.corrected.length + eligible, note: `${r.checked} items checked${left ? ` (${left})` : ""}, ${r.corrected.length} corrected, ${r.violations.length} invariant faults${kept.length ? ` (${kept.length} more kept from earlier parts)` : ""}, ${eligible} taken up by the automatic rule, ${notices} overdue notices, ${sessions} item sessions ended, ${orphans} orphan build tasks cancelled, ${lost} lost readings answered` };
}

type StoredFault = SweepMark["violations"][number];

/**
 * The faults of the previous mark that this sweep did not check again, kept in its mark until the part covering their item
 * checks it: those on working, waiting and asking rows outside the part `r` re-ran. Not kept: I1, fixed when it is found (the
 * check creates the missing row); `reduce`, which every sweep finds again in full; and the faults of rows no longer in those
 * states (an item that left them, or an idle or parked row with work, which every sweep checks).
 */
async function earlierFaults(db: Db, faults: readonly StoredFault[], r: Pick<SweepReport, "start" | "resumeAfter">): Promise<StoredFault[]> {
  if (r.start === null && r.resumeAfter === null) return [];
  const outside: { fault: StoredFault; item: ItemKey }[] = [];
  for (const fault of faults) {
    if (fault.invariant === "I1" || fault.invariant === "reduce") continue;
    const item = itemKeyOf(fault.ref);
    if (item && !reRan(item, r)) outside.push({ fault, item });
  }
  if (!outside.length) return [];
  const rows = await loadItemRows(db, [...new Map(outside.map((o) => [itemId(o.item), o.item])).values()]);
  return outside.filter((o) => {
    const row = rows.get(itemId(o.item));
    return !!row && SWEPT_STATES.includes(row.state);
  }).map((o) => o.fault);
}

/** `<repo>#<n>` (itemId) as its key; null when it is not one. */
function itemKeyOf(ref: string): ItemKey | null {
  const at = ref.lastIndexOf("#");
  const number = Number(ref.slice(at + 1));
  return at > 0 && Number.isInteger(number) && number > 0 ? { repo: ref.slice(0, at), number } : null;
}

/** A stored sweep cursor, or null when it is unreadable. */
function sweepCursorOf(value: string | null): SweepCursor | null {
  if (!value) return null;
  try {
    const c = JSON.parse(value) as SweepCursor;
    const startOk = c.start === null || (typeof c.start?.repo === "string" && typeof c.start.number === "number");
    return typeof c.after?.repo === "string" && typeof c.after.number === "number" && startOk && typeof c.checked === "number" && Array.isArray(c.corrected) ? c : null;
  } catch { return null; }
}

/** A message's reading has this long to reply before the sweep looks at it (src/commands/request.ts readMessage). */
const LOST_READING_MS = 10 * 60_000;
/** How far back the sweep looks for messages without a reply. */
const LOST_READING_WINDOW_MS = 24 * 60 * 60_000;

/**
 * Answers the messages whose reading was lost, so none waits for a reply forever: no reply and no live `read` job (the job
 * ended without one, or was never queued). A message whose job is queued or running is a pending reading and is left to it.
 */
async function answerLostMessages(db: Db, now: string): Promise<number> {
  const at = Date.parse(now);
  const unreplied = await unrepliedMessages(db, { since: new Date(at - LOST_READING_WINDOW_MS).toISOString(), before: new Date(at - LOST_READING_MS).toISOString() });
  if (!unreplied.length) return 0;
  const pending = new Set((await loadLiveJobs(db)).filter((j) => j.step === READ_STEP).map((j) => readingOfParams(j.params)));
  const lost = unreplied.filter((m) => !pending.has(m.key));
  if (!lost.length) return 0;
  // The reading may have applied the message before it stopped: then the reply says what ran, else nothing is claimed either way.
  const text = (ran: string | null): string => ran
    ? t("AutoCraft lost track of this message after it ran: {line}", { line: ran })
    : t("AutoCraft lost track of this message; check the history before sending it again.");
  await emit(db, ...lost.map((m): ItemEvent => ({ item: m.item, at: now, key: `reply:${m.key}`, kind: "reply", to: m.key, text: text(m.ran) })));
  return lost.length;
}

/** The message key a `read` job's params name, or null. */
function readingOfParams(params: string): string | null {
  try {
    const m = (JSON.parse(params) as { message?: unknown }).message;
    return typeof m === "string" ? `${MESSAGE_PREFIX}${m}` : null;
  } catch {
    return null;
  }
}

/** Queues the overdue notices of waiting items (src/item/notices.ts); a notice already queued under its key is not added again. */
async function queueNotices(db: Db, now: string): Promise<number> {
  const rows: ItemRow[] = [];
  let after: ItemKey | undefined;
  for (;;) {
    const page = await itemsInStates(db, ["waiting"], { after, limit: 500 });
    rows.push(...(await loadItemRows(db, page)).values());
    if (page.length < 500) break;
    after = page[page.length - 1];
  }
  const effects = overdueNotices(rows, now);
  if (!effects.length) return 0;
  return (await db.write(() => insertEffects(db, effects, now))).length;
}
