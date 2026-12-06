// Core v2 jobs (T2.7): the runner steps that run the reducer, tasks, the outbox and the sweep. Each does nothing while
// the core_v2 setting is off. Registered as steps item, task, effects and sweep (src/runner/steps.ts) and queued by the
// core's schedule (src/runner/core-schedule.ts).
import type { Db } from "../db/index.ts";
import { sessionDeps as realSessionDeps, runTask, sweepSessions, type SessionDeps } from "../task/session.ts";
import { cancelGateBuildTasks } from "../task/stop.ts";
import { gate, gateDeps as realGateDeps, type GateDeps } from "../task/gate.ts";
import { effectWritersInstalled, installEffectWriters, runOutbox, sendEffect, type EffectSender } from "../effects/outbox.ts";
import { coreWriters } from "../effects/writers.ts";
import { mergeAdapter, type MergeAdapter, type MergeEvent, type MergeJob, type MergePass } from "../merge/adapter.ts";
import { queueStatusEffects } from "../prstatus/write.ts";
import { queueMergeCheckEffects } from "../merge/check.ts";
import { KINDS } from "../task/kinds/index.ts";
import { HARNESS_KINDS, type InfraLayer, type KindModule, type RunEnd, type Task, type TaskKind, type TaskRun } from "../task/contract.ts";
import { itemId, refs, type Facts, type ItemKey, type ItemRow, type ItemEvent, type RecheckEvent, type RecheckKey } from "../item/contract.ts";
import { drainInbox, emit } from "../item/events.ts";
import { inboxDue, releaseFailedInbox, unrepliedMessages } from "../data/item/index.ts";
import { t } from "../i18n/index.ts";
import { recheckItem, reduce, reduceItem } from "../item/reduce.ts";
import { loadFacts, loadFactsMany, sessionEnvironments, workspaceSlotFree } from "../item/facts.ts";
import { queuedHold } from "../item/next.ts";
import { sweep, type SweepCursor } from "../item/sweep.ts";
import { infraLayerOf } from "../effects/infra.ts";
import { StoppedError } from "../agents/call.ts";
import { withdrawCall } from "../remote/calls.ts";
import { takeReplies } from "../data/runners/index.ts";
import { earlierCallOf, HarnessFault } from "../task/session.ts";
import { ParkedError, parkAlso, wakeKey } from "./park.ts";
import { NewerStateError } from "./saved-state.ts";
import { codeVersion, loadCoreHealth, released, releaseFaults, storeLayerHealth } from "./core-health.ts";
import { emitAutoEligible } from "../item/auto-rule.ts";
import { probedLayers, probeLayers } from "../effects/infra.ts";
import { infraWaitLayers, itemsInStates, loadItemRows, mergeQueueRepos, waitsDue } from "../data/item/index.ts";
import { overdueNotices } from "../item/notices.ts";
import { dueEffects, insertEffects } from "../data/effects/index.ts";
import { endedRunsOfRunningTasks, endRun, insertRun, liveRuns, loadTask, moveTask, pruneStages, takeOverRun } from "../data/task/index.ts";
import { freshConfig, loadTrackedRepos, SETTINGS, writeSetting } from "../data/control/index.ts";
import { activeBatchRepos } from "../data/merge/index.ts";
import { loadLaneState, loadLiveJobs, loadSweepCursor, loadSweepMark, saveLaneState, saveSweepCursor, saveSweepMark } from "../data/jobs/index.ts";
import { MESSAGE_PREFIX, READ_STEP } from "../commands/request.ts";
import { keepAhead, loadRouteView, primeAhead, queuedCands, routeRunnable } from "./core-route.ts";
import { Client, type Querier } from "../mirror.ts";
import { ciReadWork, readCi } from "../item/ci-poll.ts";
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
  log?: (line: string) => void;
  /**
   * True once the job used its slice of its deadline (src/runner/steps.ts StepContext.timeUp): the effects step then starts no
   * further write or merge pass and leaves them to the next job, and the sweep step re-runs no further item.
   */
  timeUp?: () => Promise<boolean>;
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
 * Events themselves are applied where they are emitted (src/item/events.ts); this is the one time-driven re-check.
 */
export async function itemStep(db: Db, now: string, deps?: Partial<CoreDeps>, _o?: StepOptions): Promise<StepReport> {
  if (!(await coreOn(db))) return OFF;
  // The facts of the items it reduces read the queue ahead of each (core-route.ts aheadFor): one pass, outside the writes.
  await primeAhead(db, Date.parse(now)).catch((e: unknown) => console.error(`core: queue ahead not read for the item lines: ${e instanceof Error ? e.message : String(e)}`));
  const flips = await healthFlips(db, now, deps);
  // Events a commit stored and never applied (a crash, a failed reduce whose retry came due).
  const drained = await drainInbox(db, now);
  const mark = (await freshConfig(db, [SETTINGS.coreDueAt.name])).coreDueAt;
  if (mark !== null && mark >= now) return { did: flips + drained };
  const out = await reduce(db, { kind: "time-due", at: now, keys: [] }, mark !== null ? { after: mark } : {});
  await writeSetting(db, SETTINGS.coreDueAt.name, now);
  return { did: out.filter((r) => r.changed).length + flips + drained };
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

/** Whether an item step has work: a wait comes due after the last one's mark, new code to release faults, a health check or a stored event due. */
export async function itemWork(db: Db, now: string): Promise<boolean> {
  if (!(await released(db, codeVersion()))) return true;
  if ((await layersToProbe(db, Date.parse(now))).length) return true;
  if (await inboxDue(db, now)) return true;
  const mark = (await freshConfig(db, [SETTINGS.coreDueAt.name])).coreDueAt;
  if (mark !== null && mark >= now) return false;
  return (await waitsDue(db, now, { ...(mark !== null && { after: mark }), limit: 1 })).length > 0;
}

// ---- task ---------------------------------------------------------------------------------------------------------------

/** Runs this process executes now: the task step neither claims nor reaps them. */
const executing = new Set<number>();

/** How many jobs of a task may end with its run open, each leaving the run to the next job; the next job after that loses it. */
export const RUN_TAKEOVERS_MAX = 3;

/** For the simulator's restart: the runs the stopped process executed are no longer this process's. */
export function forgetExecutingForTests(): void {
  executing.clear();
}

/** How long this process reuses a task's answer to "does it wait for a runner": the schedule's passes and task jobs read it again within seconds. */
const RUNNABLE_KEEP_MS = 10_000;
const runnableKept = new Map<number, { at: number; yes: boolean }>();

/**
 * The facts of `items` by item id, null for one whose facts could not be read: one batch read, and when it fails, each item on its
 * own, so one item's failure leaves the others' tasks routable. A failed item's tasks wait for a runner pass that can read it.
 */
async function factsOf(db: Db, items: readonly ItemKey[], now: string): Promise<Map<string, Facts | null>> {
  const out = new Map<string, Facts | null>();
  try {
    const got = await loadFactsMany(db, [...items], now);
    for (const k of items) out.set(itemId(k), got.get(itemId(k)) ?? null);
    return out;
  } catch {
    for (const k of items) {
      try {
        out.set(itemId(k), await loadFacts(db, k, now));
      } catch (e) {
        console.error(`core: facts of ${itemId(k)} not read for task routing: ${e instanceof Error ? e.message : String(e)}`);
        out.set(itemId(k), null);
      }
    }
    return out;
  }
}

/**
 * Every queued model task a Task Runner may claim now with the login it is bound to, in claim order (core-route.ts claimOrder: the
 * merge path first, people's work before work nobody asked for, then the heaviest item; shared runners first), of every queued task: a read-only task
 * whatever its item waits on, a pushing one of an item that works or waits for a runner, none in its backoff; and of those only
 * the tasks whose hold (src/item/next.ts queuedHold) is the runner wait, so a paused task, or one waiting for a pod or an infra
 * layer, holds no runner's room ahead of the tasks behind it. Automatic work a switch pauses is left out before any facts are
 * read; the other holds are read for the tasks the pass would bind, and kept RUNNABLE_KEEP_MS. The schedule and every task job
 * read the same order over all queued tasks, so a job claims only what this order gives its task.
 */
async function routedTasks(db: Db, now: string): Promise<Map<number, { task: Task; login: string }>> {
  const cands = await queuedCands(db, now);
  if (!cands.length) return new Map();
  const nowMs = Date.parse(now);
  for (const [id, k] of runnableKept) if (nowMs - k.at >= RUNNABLE_KEEP_MS || nowMs < k.at) runnableKept.delete(id);
  const runnable = async (batch: readonly { task: Task }[]): Promise<Set<number>> => {
    const fresh = batch.filter(({ task }) => !runnableKept.has(task.id));
    if (fresh.length) {
      const facts = await factsOf(db, [...new Map(fresh.map(({ task }) => [itemId(task.item), task.item] as const)).values()], now);
      for (const { task } of fresh) {
        const f = facts.get(itemId(task.item));
        const hold = f ? queuedHold(task, f) : null;
        runnableKept.set(task.id, { at: nowMs, yes: !!hold && hold !== "harness" && hold.kind === "runner" });
      }
    }
    return new Set(batch.flatMap(({ task }) => (runnableKept.get(task.id)?.yes ? [task.id] : [])));
  };
  const routes = await routeRunnable(await loadRouteView(db, nowMs), cands, runnable, (ahead) => keepAhead(db, nowMs, ahead));
  return new Map(cands.flatMap(({ task }) => { const r = routes.get(task.id); return r ? [[task.id, { task, login: r.login }] as const] : []; }));
}

/**
 * The queued tasks a Task Runner may claim now (routedTasks), each with the login it goes to, of those `only` names (every one
 * when absent), each whose hold is still the runner wait on facts read now (the routing may reuse an answer some seconds old).
 * Harness tasks are claimed by the reducer itself.
 */
async function claimable(db: Db, now: string, only?: number): Promise<{ task: Task; login: string }[]> {
  const routed = [...(await routedTasks(db, now)).values()].filter(({ task }) => only === undefined || task.id === only);
  if (!routed.length) return [];
  const facts = await factsOf(db, [...new Map(routed.map(({ task }) => [itemId(task.item), task.item] as const)).values()], now);
  return routed.filter(({ task }) => {
    const f = facts.get(itemId(task.item));
    const hold = f ? queuedHold(task, f) : null;
    return !!hold && hold !== "harness" && hold.kind === "runner";
  });
}

/**
 * Claims queued tasks for Task Runners and runs them, each to its end, at once beside each other. A harness task's run,
 * which the reducer claimed in its own transaction, is run here too. A claimed run this process does not execute is lost
 * (the job that ran it ended): it ends as infra on the runner layer, and the retry rule backs it off.
 *
 * With `o.taskId` (a task job) only that task: claimed when it may be; its harness run run; or its open run ended as lost
 * when a job before this one left it. A harness run goes on in any job, a resumed one too (a park on the gate's build task, or a
 * restart): it makes its merge again from the task's starting head, its gate finds the build task it waited for
 * (src/task/build-check.ts gateTaskOnce), and the push's head lease refuses a second push of a branch an earlier execution moved.
 * A task's jobs never overlap (src/runner/core-schedule.ts), so the Task Runner run a job finds open was begun by a job whose
 * process is gone: this job itself before the runner restarted, or an earlier job of the task that ended. It goes on from its
 * last model call (src/task/session.ts cutOff) instead of being lost: always in a resumed job, and in any other job when that
 * call is still open (a Task Runner works on it, or its reply waits unread), at most RUN_TAKEOVERS_MAX times per run. A stop
 * the job may not resume from leaves such a call (openRunCall), so a restart never fails the work a Task Runner does meanwhile;
 * a cancel or the job's own end withdraws it, and the next job loses the run.
 */
export async function taskStep(db: Db, now: string, deps?: Partial<CoreDeps>, o: StepOptions = {}): Promise<StepReport> {
  if (!(await coreOn(db))) return OFF;
  if (o.taskId !== undefined) parkAlso([wakeKey.task(o.taskId)]);
  const clock = deps?.now ?? wall;
  const log = o.log ?? (() => {});
  const work: { task: Task; run: TaskRun }[] = [];
  let lost = 0;

  // A run whose end was written but not applied (the reducer's event was lost): its end goes to the reducer again.
  for (const run of await endedRunsOfRunningTasks(db, o.taskId !== undefined ? { taskId: o.taskId } : undefined)) {
    if (executing.has(run.id) || !run.end) continue;
    const task = await loadTask(db, run.taskId);
    if (!task) continue;
    await emit(db, endEvent(task, run.id, run.end, run.endedAt ?? clock()));
    lost++;
  }

  for (const run of await liveRuns(db)) {
    if (executing.has(run.id) || (o.taskId !== undefined && run.taskId !== o.taskId)) continue;
    const task = await loadTask(db, run.taskId);
    if (!task) continue;
    const resumed = o.taskId !== undefined && (o.job?.resumes ?? 0) > 0;
    const harness = run.runner === null && HARNESS_KINDS.includes(task.kind);
    const goesOn = run.runner !== null && !HARNESS_KINDS.includes(task.kind) && task.state === "running" && (resumed
      || (run.callId !== null && await (deps?.session?.earlierCall ?? earlierCallOf)(db, run.callId) === "open" && await takeOverRun(db, run.id, RUN_TAKEOVERS_MAX)));
    if ((harness || goesOn) && task.state === "running") work.push({ task, run });
    else if (await lose(db, task, run, clock(), "the job that ran it ended")) lost++;
  }

  for (const { task: routed, login } of await claimable(db, now, o.taskId)) {
    // The routing reads tasks without their instruction (queuedRouteCands): the run gets the whole task.
    const task = await loadTask(db, routed.id);
    if (!task) continue;
    try {
      const claimed = await claim(db, task, login, clock());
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
 * Binds a queued task to a runner in one transaction with the claim's event: the task is running, its run claimed and the
 * item working, or none of it (I2). The workspace slot is checked inside that transaction, as claimable() read it before
 * other task jobs claimed: with none free the task stays queued, and the item is reduced again into its pod wait. The
 * transaction holds the item's domain and the workspace slots, which every claim of a slot takes, so claims of other items
 * wait only for each other's slot check and take. The environments are read before it, as no claim changes them.
 */
export async function claim(db: Db, task: Task, login: string, at: string): Promise<{ task: Task; run: TaskRun } | null> {
  let full = false;
  const envs = await sessionEnvironments(db, Date.parse(at));
  const run = await db.write(async () => {
    full = false;
    if (!(await workspaceSlotFree(db, task.item, Date.parse(at), task.pushes, envs))) {
      full = true;
      return null;
    }
    if (!(await moveTask(db, task.id, ["queued"], { state: "running", at }))) return null;
    const r = await insertRun(db, { taskId: task.id, try: task.tries + 1, runner: { login, helper: null }, callId: null, workspaceId: null, claimedAt: at });
    await reduceItem(db, { item: task.item, at, kind: "run-claimed", taskId: task.id, runId: r.id, runner: login });
    return r;
  }, { locks: [itemDomain(task.item), WORKSPACE_SLOTS] });
  if (full) await recheckItem(db, task.item, at, "recheck");
  if (!run) return null;
  return { task: { ...task, state: "running" }, run };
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
    // (src/runner/core-health.ts releaseFaults), with no backoff and no try.
    const message = e instanceof Error ? e.message : String(e);
    end = e instanceof HarnessFault
      ? { end: "fault", error: `AutoCraft's own fault: ${message}` }
      : { end: "infra", layer: infraLayerOf(e) ?? "runner", error: e instanceof StoppedError ? `the job was stopped: ${message}` : message };
  } finally {
    executing.delete(run.id);
  }
  const at = clock();
  // The run's turns and cost were added turn by turn (noteRun).
  await finish(db, task, run.id, end, at);
  log(`task ${task.id} (${task.kind}) on ${itemId(task.item)}: ${end.end === "infra" ? `infra (${end.layer}): ${end.error}` : end.end === "stopped" ? `stopped (${end.limit}): ${end.error}` : end.end === "fault" ? end.error : end.end === "unread" ? `diff unread: ${end.error}` : end.outcome}`);
}

/**
 * A run whose executor is gone ends as infra on the runner layer; false when it had ended meanwhile. Its last model call is
 * withdrawn when still open, so it holds no Task Runner slot and no workspace the next try needs, and its unread reply is
 * cleared. The gate build tasks it left stay while the task runs: its next try gates the same change on them
 * (src/task/build-check.ts queue); they are cancelled when the task ends (src/task/stop.ts stopTasks) or no longer runs.
 */
async function lose(db: Db, task: Task, run: TaskRun, at: string, why: string): Promise<boolean> {
  const callId = run.callId === null ? NaN : Number(run.callId);
  if (Number.isSafeInteger(callId)) {
    await withdrawCall(db, callId, `its task's run ended: ${why}`).catch(() => false);
    await takeReplies(db, [callId], Date.parse(at)).catch(() => undefined);
  }
  if (task.state !== "running") await cancelGateBuildTasks(db, task).catch((e: unknown) => console.error(`core: gate build tasks of task ${task.id} not cancelled: ${e instanceof Error ? e.message : String(e)}`));
  return await finish(db, task, run.id, { end: "infra", layer: "runner", error: why }, at);
}

/**
 * Ends a run and applies its end to the item in one transaction, so the item is never working without a claimed run (I2).
 * When the reducer fails, the end
 * is written alone and its event is sent again by the next task step (the ended run of a running task). False when the
 * run had ended.
 */
async function finish(db: Db, task: Task, runId: number, end: RunEnd, at: string): Promise<boolean> {
  const event = endEvent(task, runId, end, at);
  try {
    return await db.write(async () => {
      if (!(await endRun(db, runId, end, { at }))) return false;
      await reduceItem(db, event);
      return true;
    }, { locks: [itemDomain(task.item)] });
  } catch (e) {
    console.error(`core: event ${event.kind} on ${itemId(task.item)} not applied with its run's end: ${e instanceof Error ? e.message : String(e)}`);
    if (!(await endRun(db, runId, end, { at }))) return false;
    await emit(db, event);
    return true;
  }
}

function endEvent(task: Task, runId: number, end: RunEnd, at: string): ItemEvent {
  return end.end === "infra"
    ? { item: task.item, at, kind: "run-lost", taskId: task.id, runId, layer: end.layer, error: end.error }
    : { item: task.item, at, kind: "run-ended", taskId: task.id, runId };
}

/**
 * The tasks a task job is due for: the queued model tasks the routing binds now (routedTasks: those whose hold is the runner wait,
 * bound to a runner with room); harness tasks the reducer claimed; and tasks with an open run. The job itself decides (taskStep
 * with its task) on facts read then, so a job queued for a task whose hold changed meanwhile ends having done nothing.
 */
export async function taskWork(db: Db, now: string): Promise<Task[]> {
  const out = new Map<number, Task>();
  for (const { task } of (await routedTasks(db, now)).values()) out.set(task.id, task);
  for (const run of [...(await liveRuns(db)), ...(await endedRunsOfRunningTasks(db))]) {
    if (out.has(run.taskId)) continue;
    const task = await loadTask(db, run.taskId);
    if (task) out.set(task.id, task);
  }
  return [...out.values()];
}

// ---- effects ------------------------------------------------------------------------------------------------------------

/**
 * Sends due effects (src/effects/outbox.ts) through `send`, reads the CI of PRs with a goal that is due (src/item/ci-poll.ts)
 * through `querier`, then runs a merge pass for each repo whose queue a `request-merge` or `leave-merge` woke, or that has a queue
 * or an active batch (whose CI may have moved), through `merge`. What the merge mechanics did comes back as item events and batch
 * re-checks. A repo whose CI read or merge pass fails is logged and listed on health until that pass succeeds there
 * (src/runner/core-pass-faults.ts); the other repos and the status comments go on. Once `o.timeUp` is true no further write is
 * sent, and each merge-pass worker starts no repo after its first (so up to MERGE_PASSES_AT_ONCE passes may still start):
 * what is left stays due, so the next job carries on, and nothing is sent twice.
 */
export async function effectsStep(db: Db, now: string, deps?: Partial<CoreDeps>, o: StepOptions = {}): Promise<StepReport> {
  if (!(await coreOn(db))) return OFF;
  const clock = deps?.now ?? wall;
  // The real sender's writers, installed once in the process that sends (src/effects/writers.ts).
  if (!deps?.send && !effectWritersInstalled()) installEffectWriters(coreWriters());
  const send = deps?.send ?? sendEffect;
  const log = o.log ?? (() => {});
  const woken = new Set<string>();
  // The items an effect or a merge pass touched: their status comments are brought up to date after the pass.
  const touched = new Map<string, ItemKey>();
  const touch = (item: ItemKey) => { if (item.number !== 0) touched.set(itemId(item), item); };
  // A request-merge or a leave-merge only wakes the repo's pass, which takes a PR that left the queue out of its car; its outcome
  // never reports a refusal (design 3.6).
  const wrapped: EffectSender = async (d, row, batch) => {
    if (row.effect.kind !== "status-comment" && row.effect.kind !== "merge-check") touch(row.effect.item);
    if (row.effect.kind !== "request-merge" && row.effect.kind !== "leave-merge") return await send(d, row, batch);
    woken.add(row.effect.item.repo);
    return { ok: true, result: null };
  };
  // The status comments of the items whose rows changed since the last pass (STATUS_MARK; all candidates on the first pass).
  // A caller that brings its own sender (the simulator, tests) gets no comments.
  let queued = 0;
  const marks = await loadLaneState(db, ["mark"]);
  if (!deps?.send) {
    const since = marks.get(`mark|${STATUS_MARK}|`)?.value || undefined;
    queued += await queueStatusEffects(db, now, since !== undefined ? { changedSince: since } : {});
    await saveLaneState(db, [{ kind: "mark", step: STATUS_MARK, value: now }]);
  }
  const timeUp = o.timeUp;
  const sent = await runOutbox(db, now, { send: wrapped, ...(timeUp && { timeUp }) });
  if (sent.left) log(`effects: ${sent.left} due writes left for the next job (time is up)`);
  let did = queued + sent.sent + sent.failed + sent.retried;
  const faults = await loadPassFaults(db, marks);
  const passes: { pass: PassKind; repo: string; error: string }[] = [];
  const ran = new Set<PassKind>(["merge"]);
  const querier = deps?.querier !== undefined ? deps.querier : deps?.send ? null : undefined;
  // Below its reserve the read fails as each repo's `ci` fault rather than sleep. GitHub's REST endpoint is asked for an unknown
  // mergeable state only where the reads go to GitHub itself. The merge passes do not wait for it: they read next()'s queue, which
  // a reading reaches only through the reducer's next item job.
  const ciRead = async (): Promise<void> => {
    if (querier === null) return;
    ran.add("ci");
    const read = await readCi(db, () => querier ?? new Client(1000, undefined, { waits: false }), now, log, querier ? null : undefined);
    for (const r of read) if (r.error !== undefined) passes.push({ pass: "ci", repo: r.repo, error: r.error });
    did += read.reduce((n, r) => n + r.read, 0);
  };
  const merge = deps?.merge ?? mergeAdapter;
  const job: MergeJob = o.job ?? { id: 0, resumes: 0 };
  let applied = 0;
  // Each merge event is applied as it happens: a merge-started is written before the merge call it names (I2).
  const apply = async (e: MergeEvent) => {
    applied++;
    touch(e.item);
    await emit(db, { item: e.item, at: clock(), kind: "merge-event", event: e });
  };
  // The repos' passes run side by side (owner, 11-26: no per-repo serialisation), MERGE_PASSES_AT_ONCE at a time, so a slow batch
  // publish or git fetch in one repo does not hold the others; each repo's own lease keeps one pass per repo (src/merge/adapter.ts).
  let stopped: StoppedError | null = null;
  const passOf = async (repo: string): Promise<void> => {
    try {
      const pass = await merge.run(db, repo, job, apply);
      did += pass.events.length + pass.batches.length;
      for (const e of pass.events) touch(e.item);
      await emitPass(db, pass, clock());
    } catch (e) {
      // A stop of the job ends the job once the passes already running are done; any other failure is this repo's alone.
      if (e instanceof StoppedError) { stopped ??= e; return; }
      const error = e instanceof Error ? e.message : String(e);
      log(`merge pass: ${repo}: ${error}`);
      passes.push({ pass: "merge", repo, error });
    }
  };
  // Once time is up a worker starts no repo past its first; the repos left keep the next job due (effectsWork).
  const mergePasses = async (): Promise<void> => {
    const repos = await queueRepos(db, woken);
    let nextRepo = 0;
    let late = false;
    await Promise.all(Array.from({ length: Math.min(MERGE_PASSES_AT_ONCE, repos.length) }, async () => {
      for (let first = true; ; first = false) {
        if (!first && !late && timeUp && (await timeUp())) late = true;
        if (stopped || late || nextRepo >= repos.length) break;
        await passOf(repos[nextRepo++]!);
      }
    }));
    if (late && nextRepo < repos.length) log(`merge passes: ${repos.length - nextRepo} repos left for the next job (time is up)`);
  };
  // Both end before the job goes on, also when one fails: a merge pass never outlives its job.
  const [ci, merged] = await Promise.allSettled([ciRead(), mergePasses()]);
  if (stopped) throw stopped;
  for (const r of [ci, merged]) if (r.status === "rejected") throw r.reason;
  await notePasses(db, faults, passes, ran, clock()).catch((e) => log(`pass faults: ${e instanceof Error ? e.message : String(e)}`));
  // Rows the pass itself changed (a batch's members, the cars behind it) and the items it touched.
  await queueStatusEffects(db, clock(), { changedSince: now, items: [...touched.values()] }).catch((e) => log(`status comments: ${e instanceof Error ? e.message : String(e)}`));
  // The merge checks of the repos where a row changed since the last pass (a change of one row moves the places of the others in its
  // queue; MERGE_CHECK_MARK, every candidate on the first pass) and of the items touched here. The mark moves only once the pass went through.
  if (!deps?.send) {
    const since = marks.get(`mark|${MERGE_CHECK_MARK}|`)?.value || undefined;
    const scope = since !== undefined ? { changedSince: since, items: [...touched.values()] } : {};
    await queueMergeCheckEffects(db, clock(), scope)
      .then(() => saveLaneState(db, [{ kind: "mark", step: MERGE_CHECK_MARK, value: now }]))
      .catch((e) => log(`merge checks: ${e instanceof Error ? e.message : String(e)}`));
  }
  return { did: did + applied };
}

/**
 * Stores the passes that failed, and clears the stored failures of the passes that ran in this job and did not fail on their
 * repo: they succeeded there, or the repo had nothing left for them.
 */
async function notePasses(db: Db, known: Awaited<ReturnType<typeof loadPassFaults>>, failed: readonly { pass: PassKind; repo: string; error: string }[], ran: ReadonlySet<PassKind>, at: string): Promise<void> {
  for (const p of failed) await recordPassFault(db, { pass: p.pass, repo: p.repo, at, error: p.error });
  await clearPassFaults(db, known.filter((f) => ran.has(f.pass) && !failed.some((p) => p.pass === f.pass && p.repo === f.repo)));
}

/** Repos whose merge passes one effects job runs at the same time. */
export const MERGE_PASSES_AT_ONCE = 8;

/** The lane_state mark of the effects step's status-comment pass: the `now` of the last pass. */
const STATUS_MARK = "core_status";
const MERGE_CHECK_MARK = "core_merge_check";

/**
 * The tracked repos a merge pass is due for: those `woken`, and those with a queue or an active batch. Three reads in one wave,
 * whatever the number of repos; each pass reads its repo's queue itself, under the repo's lease.
 */
async function queueRepos(db: Db, woken: ReadonlySet<string>): Promise<string[]> {
  const [tracked, queued, batched] = await db.together(() => Promise.all([loadTrackedRepos(db), mergeQueueRepos(db), activeBatchRepos(db)]));
  const due = new Set([...woken, ...queued, ...batched]);
  return [...tracked.keys()].filter((r) => due.has(r)).sort();
}

/** A merge pass as events: each item's merge event, then each batch's move as a re-check of its members and the cars behind. */
export async function emitPass(db: Db, pass: MergePass, at: string): Promise<void> {
  for (const e of pass.events) await emit(db, { item: e.item, at, kind: "merge-event", event: e });
  for (const b of pass.batches) {
    const keys: RecheckKey[] = [{ kind: "ci", ref: refs.batch(b.batch) }, { kind: "item", ref: refs.batch(b.batch) }];
    if (b.change === "formed") keys.push({ kind: "ci", ref: refs.queue(b.repo) });
    const event: RecheckEvent = { kind: "batch-changed", repo: b.repo, batch: b.batch, change: b.change, at, keys };
    await emit(db, event);
  }
}

/**
 * Whether an effects job is due: effects due now, or, where the schedule asks (`check`), a repo with a merge queue or an active
 * batch, or a PR whose CI read is due. The reads stop at the first that answers.
 */
export async function effectsWork(db: Db, now: string, check: { queues: boolean; ci: boolean }): Promise<boolean> {
  if ((await dueEffects(db, now, 1)).length > 0) return true;
  if (check.queues && (await queueRepos(db, new Set())).length > 0) return true;
  return check.ci && await ciReadWork(db, now);
}

// ---- sweep --------------------------------------------------------------------------------------------------------------

/**
 * The 10-minute sweep (src/item/sweep.ts): a state it changes is a missed event, logged with its wait kind and stored with its
 * broken invariants for the `core` health check. Its re-runs stop at the job's time slice (`o.timeUp`) and the next sweep goes
 * on after the last item re-run (the mark's `resumeAfter`); the mark and the passes after the re-runs run either way.
 */
export async function sweepStep(db: Db, now: string, _deps?: Partial<CoreDeps>, o: StepOptions = {}): Promise<StepReport> {
  if (!(await coreOn(db))) return OFF;
  const prev = await loadSweepMark(db);
  // A deploy restarts the runner, and a sweep takes minutes: a resumed sweep job goes on after the last item its earlier run saved.
  const job = o.job;
  const from = job && job.resumes > 0 ? sweepCursorOf(await loadSweepCursor(db, job.id)) : null;
  const r = await sweep(db, now, undefined, {
    timeUp: o.timeUp, after: prev?.resumeAfter ?? null,
    ...job ? { from, save: (c: SweepCursor) => saveSweepCursor(db, job.id, JSON.stringify(c)) } : {},
  });
  await saveSweepMark(db, {
    at: now, checked: r.checked,
    corrected: r.corrected.map((c) => ({ ref: itemId(c.item), waitKind: c.waitKind })),
    violations: r.violations.map((v) => ({ ref: itemId(v.item), invariant: v.invariant, detail: v.detail })),
    resumeAfter: r.resumeAfter,
  });
  const log = o.log ?? (() => {});
  const left = r.resumeAfter ? `stopped after ${itemId(r.resumeAfter)} at its time slice; the rest go in the next sweep` : null;
  if (left) log(`sweep: ${left}`);
  // The automatic rule's new work: idle PRs that meet it now (a verdict, an opt-in, a switch or a tier changed since).
  const eligible = await emitAutoEligible(db, now).catch((e) => (log(`automatic rule: ${e instanceof Error ? e.message : String(e)}`), 0));
  // Status comments whose state line changed without a row change (CI counts, a runner's state): open started items, and rows
  // changed since their comment's last write that an effects pass missed.
  await queueStatusEffects(db, now, { sweep: true }).catch((e) => log(`status comments: ${e instanceof Error ? e.message : String(e)}`));
  // Merge checks an effects pass missed: rows changed after their check was written, approved items with no open check, and
  // open checks in repos whose check was turned off.
  await queueMergeCheckEffects(db, now, { sweep: true }).catch((e) => log(`merge checks: ${e instanceof Error ? e.message : String(e)}`));
  const notices = await queueNotices(db, now).catch((e) => (log(`overdue notices: ${e instanceof Error ? e.message : String(e)}`), 0));
  const sessions = await sweepSessions(db, now).catch((e) => (log(`item sessions: ${e instanceof Error ? e.message : String(e)}`), 0));
  const lost = await answerLostMessages(db, now).catch((e) => (log(`unread messages: ${e instanceof Error ? e.message : String(e)}`), 0));
  // Journal rows a run left behind (src/task/journal.ts): its end went past endRun, or a release before the journal ended it.
  await pruneStages(db, now).catch((e) => log(`task run stages: ${e instanceof Error ? e.message : String(e)}`));
  for (const c of r.corrected) log(`sweep: ${itemId(c.item)} changed (a missed event${c.waitKind ? `, wait ${c.waitKind}` : ""})`);
  for (const v of r.violations) log(`sweep: ${itemId(v.item)} ${v.invariant}: ${v.detail}`);
  return { did: r.corrected.length + eligible, note: `${r.checked} items checked${left ? ` (${left})` : ""}, ${r.corrected.length} corrected, ${r.violations.length} invariant faults, ${eligible} taken up by the automatic rule, ${notices} overdue notices, ${sessions} item sessions ended, ${lost} lost readings answered` };
}

/** A stored sweep cursor, or null when it is unreadable. */
function sweepCursorOf(value: string | null): SweepCursor | null {
  if (!value) return null;
  try {
    const c = JSON.parse(value) as SweepCursor;
    const startOk = c.start === null || (typeof c.start?.repo === "string" && typeof c.start.number === "number");
    const wrappedOk = c.wrapped === undefined || typeof c.wrapped === "boolean";
    return typeof c.after?.repo === "string" && typeof c.after.number === "number" && startOk && wrappedOk && typeof c.checked === "number" && Array.isArray(c.corrected) ? c : null;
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
