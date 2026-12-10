// The pod launcher: runs in the runner and starts, follows and removes the build pods of kubernetes environments.
// Each pass, per environment: keep its pod runs (build_pod_runs) alive, list its pods and volumes and move every run on by
// what its pod's status says; then, once every environment has done so, hold the room of each claiming one's waited head (holdHead);
// then, per environment, claim queued tasks for free slots one at a time, delete pods and volumes no run owns, and
// record what the environment offers and its health. Stateless between passes apart from caches, so a restarted runner
// picks up where the last one stopped: a run whose pod is gone is lost (requeued once, then failed, as for a worker that
// stops answering) unless its node is still up, and pods and volumes of tasks that are no longer this environment's are deleted. The launcher owns
// the tasks it runs: reapLost leaves them alone.
//
// Capacity (setting `capacity`): `fixed` claims up to the slots. `cluster` reads the nodes, the namespace's quota and
// its pods once per pass when a task waits, and claims, in the queue's order, the tasks that fit node room left by the namespace's
// other pods, our own reservations (build runs, and workspace pods on their nodes) and the quota, less the share build runs hold
// beyond their current pods (a warm producer's fetch pod is smaller than its last pod); the slots are the ceiling. The
// workspace pass runs in a loop of its own beside this one (runLauncherLoops), so a long build pass never holds up requested
// workspaces; it sizes its pool from a view of the same kind read fresh each workspace pass (sharedCapacity over
// workspaceReads). So that builds and workspaces book the same room, a view takes the reservations stored on build runs off
// their nodes and, beyond their current pods, off the quota, and what either loop books while it creates a pod comes off the
// other's views, node and quota (book). Neither loop goes first, and workspace pods never preempt build pods, so workspaces
// can wait behind a steady build queue. Under either capacity, with node and quota reads, a parallel run's summed request is
// capped to what a node and the quota hold, by the last good read while reads fail (capBounds). A task that does not fit (the
// first is the head) stays queued while later ones that fit are claimed (backfill); once the head has waited
// build_head_reserve_minutes, its room is held (unless no schedulable node could take it even when empty), before any
// environment claims, in each pass in which its environment claims, so the tasks behind it in claim order are claimed only
// beside it, by every environment that shares the view, until it starts; the workspace pass's views hold it too
// (LauncherState.heads), so only workspaces that fit beside it start. It sees no pod of another namespace, so a
// task pod only prefers the node picked for it, the scheduler has the final say and the run follows its pod; and while
// one of our pods is Unschedulable, nothing new is claimed. A pod the cluster takes away (preemption, eviction) runs again on the
// same volume without using one of the task's attempts. A later stage's pod that its volume's node has no room for starts
// the task again from its first stage on a new volume, also without using an attempt (restart). The task's deadline does not
// count time its pods waited, unscheduled, for room on a node; once such waits add up to the deadline, the task fails.
//
// Volumes (src/build/volumes.ts): a pod that waits on its volume (its claim waits on the volume provisioner, or the scheduler
// could not bind its volumes) waits for the cluster's storage, not for room: it is never lost, shrunk, restarted or placed
// again, and at the task's deadline its claim goes back to the queue without using an attempt. While any claim of the
// environment, build or workspace, has waited on the provisioner for over VOLUME_STALL_MS, nothing new is claimed and the
// environment's health fails with the stall, so pod and workspace waits name it until volumes provision again.
import { podsFailing, podsReady } from "./core-events.ts";
import type { RepairFetch } from "./clone-repair.ts";
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { Requires, SandboxEnv, TaskResult, TaskStep } from "../../web/src/api/types.ts";
import { envVar } from "../env.ts";
import { envSettings, hashKey, newPodKey, type EnvHeadWait, type EnvHealth } from "./envs.ts";
import { capRequest, computeCapacity, feedbackCapacity, heldByRuns, overQuota, placeOrder, podRequest, quotaHard, quotaRoom, toCapNode, toCapPod, type Capacity, type CapNode, type CapPod, type Res } from "./capacity.ts";
import { classifyPodEnd, disruptionPolicy, MAX_DISRUPTIONS, pendingKind } from "./disruption.ts";
import { guardedApi, inClusterApi, KubeError, type CapacityApi, type KResourceQuota, type ConfigMapApi, type ContainerStatus, type KPod, type KPvc, type KubeApi } from "./kube-api.ts";
import { volumeStall, volumeWaitText, waitsOnVolume, type VolumeStall } from "./volumes.ts";
import { podPhases, recordPodPhases } from "./pod-phases.ts";
import { gib, memoryOf, raiseAfterOom, repoMemory, repoSizing } from "./sizing.ts";
import { decideCargoWarm, decideWarm, WARM_COPY_CONTAINER, type WarmUse } from "./warm-mount.ts";
import { TOOLCHAIN_ID_CONTAINER } from "../warm/toolchain.ts";
import { STATUS_NAMESPACE, WarmStatus } from "./warm-status.ts";
import { takeLog, type LogPos } from "./pod-log.ts";
import { WarmPlacer } from "./warm-place.ts";
import { CacheReporter } from "./caches.ts";
import { MirrorAllowlistWriter } from "./mirror-sources.ts";
import {
  APP_LABEL, ARCH_LABEL, DISK_CONTAINER, MIRROR_WAIT_CONTAINER, POSTGRES_CONTAINER, POSTGRES_WAIT_CONTAINER, envSelector, FIRST_GROUP, groupsOf, CREATE_TRIES, kubeCapabilities, LIST_GRACE_MS, PACKAGES_CONTAINER, parsePrepared, PENDING_LIMIT_MS, PENDING_WARN_MS, PULL_LIMIT_MS,
  ciCheckout, PULL_REASONS, pvcSpec, stepMemory, warmEnvHash, quantity, sourcePod, STAGE_SOURCE, STAGE_TASK, stepCap, stepContainer, stepCpuMs, stepJobs, stepPod, STUCK_MS, taskLimits, taskPod, taskRequest, toolchainImage, toolchainOf, missingNamesOf, packagesMissingText, uploadPod, uploadStage,
  stepPeak, WARM_GC_CONTAINER, WARM_PUBLISH_CONTAINER, WARM_RESTORE_CONTAINER, type Group, type KubeSettings, BUILD_CLASS_FLOOR, laneOf, type PodCtx, copyRoom, parallelRun, parallelRuns, type RunCap, planCpu, shrunkCpu, shrunkMemory, stepCpuOf, widestRun, type StepCpu, type Prepared, type StepMemory, type WarmPod, warmCopyMemory, warmMemory,
} from "./pods.ts";
import { autocraftVersion, recordTrimmedPublish, recordWarmBytes, releaseGc, takeGc, WARM_PRODUCER_REV, warmBytes } from "./warm-queue.ts";
import { workspacePass, WorkspaceState } from "./workspace-launch.ts";
import { WORKSPACE_APP, WS_CONTAINER, workspaceRequest } from "./workspace-pods.ts";
import { warmOf } from "./workspace-layout.ts";
import { byClaimOrder, chooseTasks, claimConfigKeys } from "./choose.ts";
import { readConfig } from "../data/control/index.ts";
import { claimLevels, URGENT_TIER, weightTier } from "../remote/level.ts";
import { appendLog, finishTask, loseTask, pickTasks, satisfies, type ClaimFit, type FitTask, MAX_CHUNK_BYTES, MAX_LOG_BYTES, WARM_STEP, warmKeyOf } from "./tasks.ts";
import { TaskAccessError, WARM_TOOLCHAINS, appendTaskLogs, claimRun, failQueuedTasks, loadClaimInputs, loadEnvPass, loadEnvTasks, loadWorkspacePlacements, loadTasks, reportKubeEnv, releaseClaims, removePodRuns, savePodRuns, saveWarmReflink, touchTasks } from "../data/build/index.ts";
import type { ClaimInputs, EnvRecord, PodRun, PodRunPatch } from "../data/build/index.ts";
import type { Db } from "../db/index.ts";
import { effect } from "../db/effects.ts";
import { atomically, retryRows } from "../db/rows.ts";
import { section } from "../loop-sections.ts";

export const PASS_MS = 5000;
/** Beyond a deadline Kubernetes should have enforced, the runner gives up on the pod itself. */
export const DEADLINE_MARGIN_MS = 5 * 60_000;
/** Failed creates of a stage's pod are retried with backoff (15 s doubling, at most 5 min) up to CREATE_TRIES times or this long. */
export const CREATE_GIVE_UP_MS = 15 * 60_000;
const ACCESS_EVERY_MS = 60_000;
const CREATE_BACKOFF_MS = 60_000;
/** Longest the task, source and upload pods may run. */
const APP_POD_SEC = 30 * 60;
/** What a warm producer's pod adds to its deadline: the restore, the publish and the store's gc. */
const WARM_PHASES_SEC = 30 * 60;
/** What a build pod that starts warm adds to its deadline: the copy from its node. */
const WARM_COPY_SEC = 15 * 60;
/** A stage's pod the quota had no room for is created again after this long (an external wait, until the task's deadline). */
const QUOTA_RETRY_MS = 60_000;
/** A first pod no node had room for is placed again at most this often; after that it is lost as before. */
const MAX_REPLACES = 2;
/** A later stage's pod its volume's node has not taken for this long starts the task again from its first stage, elsewhere. */
export const STUCK_STAGE_MS = 5 * 60_000;
/** How old the last good read of the nodes may be and still fail a task as too large while reads fail (lessMemory). */
const STALE_TOO_LARGE_MS = 15 * 60_000;
/** Restarts of one run from its first stage (restart below); after them it waits for room on its node. */
export const MAX_RESTARTS = 3;

type Run = PodRun;
type TaskRow = { id: number; step: string; state: string; env_id: string | null; repo: string; number: number | null; priority: number; plan: string; requires: string; log_bytes: number; warm_key: string | null };
type EnvRow = { id: string; enabled: boolean; slots: number; settings: unknown; health: EnvRecord["health"] };
/** `toolchain`: the name of the toolchain whose image the run took (absent for a run of before it was kept). */
type Kept = Prepared & { image: string; toolchain?: string };

export type LauncherDeps = {
  db: Db;
  /** null outside a cluster: the environments then report that they cannot start pods. */
  api: KubeApi | null;
  /** Reads the nodes' warm status (src/build/warm-status.ts); null or left out: no warm status is shown. */
  configMaps?: Pick<ConfigMapApi, "listConfigMaps"> | null;
  /** Writes the warm placement (src/build/warm-place.ts) and the crate mirror's derived git allowlist (src/build/mirror-sources.ts); null or left out: neither is written. */
  placement?: Pick<ConfigMapApi, "getConfigMap" | "patchConfigMap"> | null;
  /** Reads the crate mirror's allowlist for the caches report (src/build/caches.ts); null or left out: none is read. */
  caches?: Pick<ConfigMapApi, "getConfigMap"> | null;
  /** The runner's own image (AUTOCRAFT_IMAGE), for environments that name none. */
  defaultImage: string | null;
  log: (line: string) => void;
  now?: () => number;
  /** Blobs of a warm key that consumers reported bad, which the producer's next publish repairs; the nodes' warm-sync status when unset. */
  warmRecheck?: (key: string) => Promise<string[]>;
  /**
   * Node and quota reads: environments with capacity `cluster` claim by them, and every environment caps a parallel run's
   * summed request to what a node and the quota hold (CapBounds); null or left out: they run their fixed slots, uncapped.
   */
  capacity?: CapacityApi | null;
  /** Reads of the CI gate files for workspaces (src/worker/gate.ts); the global fetch when left out. */
  fetchImpl?: typeof fetch;
  /** How a repair of AutoCraft's clone fetches a commit (src/build/clone-repair.ts); from GitHub when left out. */
  repairFetch?: RepairFetch;
};

/**
 * What a parallel run's summed request is capped with (capacity.ts capRequest), from one read of the nodes and the quota: each
 * node of the arch with its room (allocatable less the node reserve) and whether it takes pods now, the quota's hard totals, and
 * when they were read.
 */
export type CapBounds = { rooms: { node: string; room: Res; usable: boolean }[]; hard: Res | null; at: number };
/** The rooms a run is capped to: those of the nodes that take pods now, when there are any, so its reservation can be placed. */
const capRooms = (b: CapBounds): Res[] => {
  const usable = b.rooms.filter((r) => r.usable);
  return (usable.length ? usable : b.rooms).map((r) => r.room);
};

/**
 * One pass's view of cluster capacity for envs that share a namespace, arch and node reserve: `take` and `hold` deduct from it,
 * so envs that share it see each other's claims and held room. `error`: the reads failed, and those envs run their fixed slots.
 */
export type CapView = {
  cap: Capacity;
  /** Why a request can never fit (`by` names what bounds it: the arch's nodes, or the namespace's quota); null when it can. */
  tooLarge: (r: Res) => { text: string; by: "nodes" | "quota" } | null;
  /** The quota's hard totals (quotaHard), or null with none. */
  hard: Res | null;
  /** The nodes' rooms and the quota's hard totals of this read, which a parallel run's summed request is capped to (capBounds). */
  bounds: CapBounds;
  /** The most allocatable memory of any node of the arch, or null with none. */
  nodeMaxMem: number | null;
  /** Every environment's build runs per node, counting those placed this pass (placeOrder). */
  runs: Map<string, number>;
  /** Each node's CPU use in millicores from the metrics API, or null when it cannot be read. */
  cpuUse: Map<string, number> | null;
  /**
   * The queued tasks whose room `cap` holds this pass (the head of an environment's queue, Capacity.hold), each held once (none when no
   * schedulable node could ever take it, so nothing is held): the
   * request held, the node it was held on and the task's priority (its place in claim order). A claim checks a task with its own
   * held room given back and, when it does not fit beside them, the room held for the tasks behind it (fitsHeld).
   */
  held: Map<number, Hold>;
} | { error: string };
/** A pod one loop is creating, which the other loop's reads may not show yet. `node` is null once its reads do. */
type Booking = { ns: string; node: string | null; res: Res };
/** The room the build pass holds for the head of an environment's queue, in the view `view` (viewKey). */
type HeadHold = { view: string; task: number; res: Res; priority: number };
/** Room held in a capacity view for a queued task (CapView.held). */
type Hold = { res: Res; node: string | null; priority: number };
/** A capacity view whose reads succeeded. */
type ReadView = Exclude<CapView, { error: string }>;

/**
 * Reads made once per pass: the nodes, each namespace's quota and pods, and the capacity views built from them. One set per
 * build pass (LauncherState.reads, new at its start) and one per workspace pass (workspaceReads), so neither loop sizes from
 * a view read before its own pass began.
 */
export class PassReads {
  nodes: Promise<CapNode[]> | null = null;
  cpuUse: Promise<Map<string, number> | null> | null = null;
  quotas = new Map<string, Promise<KResourceQuota[]>>();
  pods = new Map<string, Promise<CapPod[]>>();
  /** Each namespace's workspace pods by name: their node and their workspace container's current CPU request (readView). */
  wsPods = new Map<string, Promise<Map<string, { node: string | null; cpu: number }>>>();
  views = new Map<string, Promise<CapView>>();
  /** What the other loop is creating (book): taken off each view as it is read. */
  readonly booking: ReadonlySet<Booking>;
  /** The queue heads whose room each view holds as it is read: the build pass's holds, for a workspace pass. */
  readonly heads: ReadonlyMap<string, HeadHold>;
  constructor(booking: ReadonlySet<Booking> = new Set(), heads: ReadonlyMap<string, HeadHold> = new Map()) {
    this.booking = booking;
    this.heads = heads;
  }
}

/**
 * What the capacity reads keep: the pass's reads, why the nodes' CPU use could not be read (logged when it changes), and each
 * view's last good bounds (LauncherState.lastCap).
 */
export type CapReads = { reads: PassReads; cpuUseError: string | null; lastCap: Map<string, CapBounds> };

/**
 * Fresh reads for one workspace pass. The CPU-use error is the launcher's own, so a failing metrics read is logged once,
 * not once per loop.
 */
export function workspaceReads(state: LauncherState): CapReads {
  const reads = state.workspaceViews = new PassReads(state.claiming, state.heads);
  return {
    reads,
    lastCap: state.lastCap,
    get cpuUseError() { return state.cpuUseError; },
    set cpuUseError(why: string | null) { state.cpuUseError = why; },
  };
}

/** Caches between passes: the access review, a pause after a task could not be started, when a pod's node stopped reporting, and the nodes' warm status. */
export class LauncherState {
  warm: WarmStatus | null = null;
  /** Resolves once a build pass has read the nodes' warm status, or found none to read: the workspace loop's first pass waits for it. */
  readonly warmRead: Promise<void>;
  readonly markWarmRead: () => void;
  placer: WarmPlacer | null = null;
  caches: CacheReporter | null = null;
  mirrorList: MirrorAllowlistWriter | null = null;
  /** The build claims and the workspace starts whose pod is being created (book). */
  claiming = new Set<Booking>();
  starting = new Set<Booking>();
  /** Per environment, the head whose room its latest claims held, which the workspace pass's views hold too. */
  heads = new Map<string, HeadHold>();
  reads = new PassReads(this.starting);
  /** The latest workspace pass's reads (workspaceReads), so build claims come off its views. */
  workspaceViews: PassReads | null = null;
  access = new Map<string, { at: number; missing: string[] }>();
  /** `capacity`: the quota refused a first pod, a capacity wait rather than a fault. */
  backoff = new Map<string, { until: number; why: string; capacity?: boolean }>();
  /**
   * Build pods in phase Unknown, by pod name: since when, and their environment. The state is shared by every environment's pass:
   * each pass sweeps only its own environment's entries, and launcherPass drops those of environments that got no pass.
   */
  unknownSince = new Map<string, { since: number; env: string }>();
  /** Runs whose next pod the quota refused, with the health text shown while they wait for the retry. */
  quotaWait = new Map<number, string>();
  /** Why the nodes' CPU use could not be read, logged when it changes (readView). */
  cpuUseError: string | null = null;
  /** Warm store volumes (`namespace/name`) found missing, so the launcher says so once (warmVolumeThere). */
  warmVolumeMissing = new Set<string>();
  /** Per capacity view (viewKey), the last read of nodes and quota that succeeded: parallel runs are capped with it while reads fail. */
  lastCap = new Map<string, CapBounds>();
  /** Environments that capped a parallel run with such an earlier read: their health says so each pass until a read succeeds. */
  staleCapped = new Set<string>();
  /** This pass's reads for the caps of `fixed` environments, apart from `reads`: those take no claim off them (capBounds). */
  boundReads = new PassReads();
  constructor() {
    const { promise, resolve } = Promise.withResolvers<void>();
    this.warmRead = promise;
    this.markWarmRead = () => resolve();
  }
}

const json = <T>(s: string | null, fallback: T): T => {
  try {
    return s ? (JSON.parse(s) as T) : fallback;
  } catch {
    return fallback;
  }
};
/** A run's stored source report with its image; one stored by an earlier release names its checkouts in fields of their own. */
const keptOf = (s: string | null): Kept | null => {
  const o = json<Record<string, unknown> | null>(s, null);
  if (!o || typeof o !== "object" || typeof o.image !== "string") return null;
  const r = parsePrepared(JSON.stringify({ ...o, ok: true }));
  return r.ok ? { ...r.prepared, image: o.image, ...(typeof o.toolchain === "string" && { toolchain: o.toolchain }) } : null;
};
/**
 * The AutoCraft image of the run's pods: the one fixed when its first pod was created, so a deploy that moves the runner's own
 * image mid-task neither mixes versions within a task nor makes a later stage pull a new image. Runs of before it take the
 * environment's current one.
 */
const runImage = (c: { image: string | null }, run: Run): string => run.image ?? c.image!;
const pvcName = (taskId: number) => `acb-${taskId}-${randomBytes(3).toString("hex")}`;
const minutes = (ms: number) => `${Math.max(1, Math.round(ms / 60_000))} min`;
const statusOf = (pod: KPod, name: string): ContainerStatus | undefined =>
  [...(pod.status?.initContainerStatuses ?? []), ...(pod.status?.containerStatuses ?? [])].find((c) => c.name === name);
const clean = (s: string | undefined): string => (s ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 300);

export async function launcherPass(d: LauncherDeps, state: LauncherState): Promise<void> {
  // First, so this pass never sizes from an earlier pass's view (the workspace loop reads its own, workspaceReads).
  state.reads = new PassReads(state.starting);
  state.boundReads = new PassReads();
  // A pass that cannot read has no warm status to come: the workspace loop's first pass must not wait for one.
  const pass = await loadEnvPass(d.db, "kubernetes").catch((e: unknown) => {
    state.markWarmRead();
    throw e;
  });
  const envs = pass.envs.map((e): EnvRow => ({ id: e.id, enabled: e.enabled, slots: e.operatorSlots, settings: e.settings, health: e.health }));
  if (!envs.length || !d.configMaps) state.markWarmRead();
  else {
    state.warm ??= new WarmStatus(d.configMaps, { namespace: envVar("WARM_STATUS_NAMESPACE"), now: d.now, log: d.log });
    await state.warm.refresh();
    state.markWarmRead();
    const mirrorUsed = envs.some((e) => e.enabled && envSettings(e).crateMirror);
    if (d.placement) {
      state.placer ??= new WarmPlacer(d.placement, { namespace: envVar("WARM_STATUS_NAMESPACE") ?? STATUS_NAMESPACE, now: d.now ?? Date.now, log: d.log });
      await state.placer.pass(d.db, state.warm);
      if (mirrorUsed) {
        state.mirrorList ??= new MirrorAllowlistWriter(d.placement, { namespace: envVar("WARM_STATUS_NAMESPACE") ?? STATUS_NAMESPACE, now: d.now ?? Date.now, log: d.log });
        await state.mirrorList.pass(d.db);
      }
    }
    state.caches ??= new CacheReporter(d.caches ?? null, d.now);
    try {
      await state.caches.pass(d.db, state.warm, state.placer, mirrorUsed);
    } catch (e) {
      d.log(`caches report: ${(e as Error).message}`);
    }
  }
  const earlierHeads = new Map(state.heads);
  const claims: EnvClaim[] = [];
  for (const env of envs) {
    try {
      const c = await envPass(d, state, env, pass.tasks.get(env.id)?.runs ?? []);
      if (c) claims.push(c);
    } catch (e) {
      d.log(`pod launcher: ${env.id}: ${(e as Error).stack ?? e}`);
    }
  }
  // The head of every environment that claims in this pass is held before any environment claims: one processed earlier that
  // cannot run another's head would otherwise backfill into that head's room on every pass. The capacity view is read once per
  // pass (capacityView), already while the runs move on when one needs it: room a later environment frees after that read
  // counts only from the next pass.
  for (const c of claims) {
    if (!c.head) continue;
    try {
      await holdHead(c.ctx, c.head.writer);
    } catch (e) {
      d.log(`pod launcher: ${c.ctx.env.id}: ${(e as Error).stack ?? e}`);
    }
  }
  for (const c of claims) {
    try {
      await c.claim();
    } catch (e) {
      d.log(`pod launcher: ${c.ctx.env.id}: ${(e as Error).stack ?? e}`);
    }
  }
  // Each hold stores a new entry: one left as it was is of an earlier pass, and this pass held nothing.
  for (const [id, h] of earlierHeads) if (state.heads.get(id) === h) state.heads.delete(id);
  // No pass of a deleted environment sweeps its entries.
  const passed = new Set(envs.map((e) => e.id));
  for (const [name, u] of state.unknownSince) if (!passed.has(u.env)) state.unknownSince.delete(name);
}

type EnvCtx = {
  d: LauncherDeps; state: LauncherState; api: KubeApi | null; env: EnvRow; s: KubeSettings; image: string | null; pods: KPod[]; pending: string[]; now: () => number;
  /** The environment's volume claims, build and workspace, and their provisioner's stall when there is one. */
  pvcs: KPvc[];
  stall: VolumeStall | null;
  /** Capacity `cluster` with node and quota reads available. */
  cluster: boolean;
  /** What this pass's claim read: the sizings of the queued tasks' repos and the other environments. */
  inputs: ClaimInputs | null;
  /**
   * Under cluster capacity, the head of the queue that did not fit this pass (its request) and how many default-size build pods
   * would fit within the slots, with the pending line that says so: the health carries it only while that line is the one shown.
   */
  headWait?: EnvHeadWait & { line: string };
  /** The queued tasks' requests (requestFor), worked out once per pass for the head step and every one-at-a-time choice. */
  requests: Map<number, Promise<Res>>;
  /** The runs' tasks as this pass read them, all in one read before it moves the runs on; podLog keeps their log sizes current. */
  tasks: Map<number, TaskRow>;
};

/** A warm writer's claim reads the warm facts of its toolchain image (loadClaimInputs). */
type ClaimWriter = Parameters<typeof loadClaimInputs>[3];

/**
 * An environment after its runs moved on (envPass): `head` when it will claim under cluster capacity (holdHead), and `claim`,
 * which claims, deletes what no run owns and reports its health.
 */
type EnvClaim = { ctx: EnvCtx; head: { writer: ClaimWriter } | null; claim: () => Promise<void> };

/** Moves the environment's runs on; null when it could not reach the API (its health is reported), else what claims next. */
async function envPass(d: LauncherDeps, state: LauncherState, env: EnvRow, firstRuns: Run[]): Promise<EnvClaim | null> {
  const { db } = d;
  const now = d.now ?? Date.now;
  const s = envSettings(env);
  const warm = state.warm?.summary() ?? [];
  const warmErrors = state.warm?.nodeErrors() ?? [];
  const caps = { ...kubeCapabilities(s), ...(warm.length ? { warm } : {}), ...(warmErrors.length ? { warmErrors } : {}) };
  const cluster = s.capacity === "cluster" && !!d.capacity;
  // Under cluster capacity the slots offered come from this pass's capacity reads; undefined keeps the last figure.
  let slots: number | undefined = cluster ? undefined : env.slots;
  const report = async (health: Omit<EnvHealth, "since"> | null, reachable: boolean) => {
    await reportKubeEnv(db, { id: env.id, caps, slots, health, priorHealth: env.health, reachable, at: new Date(now()).toISOString() });
    // Pods can start again: the item core re-checks what waits for them. Pods stopped starting: queued tasks hold on it.
    if (env.health?.state === "fail" && health?.state !== "fail") await podsReady(db);
    else if (env.health?.state !== "fail" && health?.state === "fail") await podsFailing(db);
  };
  const image = s.image ?? d.defaultImage;
  const ctx: EnvCtx = { d, state, api: d.api, env, s, image, pods: [], pending: [], now, cluster, inputs: null, pvcs: [], stall: null, requests: new Map(), tasks: new Map() };
  let first: Run[] | null = firstRuns;
  const runs = async (): Promise<Run[]> => {
    if (first) {
      const r = first;
      first = null;
      return r;
    }
    return (await loadEnvTasks(db, env.id)).runs;
  };
  const started = await runs();
  if (started.length) await touchTasks(db, env.id, started.map((r) => r.task_id), new Date(now()).toISOString());
  first = started;

  const api = d.api;
  // Without the API, runs past their deadline are still given up, so their slots come back. No pod is seen waiting for room
  // meanwhile: an open wait ends here, so the outage counts against the deadline.
  const offline = async (text: string) => {
    for (const run of await runs()) {
      if (run.waiting_since) await trackWait(ctx, run, undefined, false, now(), false);
      if (overdue(ctx, run)) await lose(ctx, run, `The task passed its deadline of ${s.deadlineSec} s while the runner could not reach the Kubernetes API`);
    }
    await report({ state: "fail", text: text.slice(0, 300) }, false);
  };
  if (!api) {
    await offline("The runner is not running in a Kubernetes cluster, so it cannot start build pods");
    return null;
  }
  const ns = s.namespace;
  try {
    // Every claim of the environment, its workspaces' too: a stalled provisioner holds both.
    [ctx.pods, ctx.pvcs] = await Promise.all([api.listPods(ns, envSelector(env.id)), api.listPvcs(ns, `craft.build/env=${env.id}`)]);
  } catch (e) {
    await offline(`The Kubernetes API did not answer: ${(e as Error).message}`);
    return null;
  }
  const stall = ctx.stall = volumeStall(ctx.pvcs, now(), ns);
  // Claims need the capabilities, before any health is known.
  await reportKubeEnv(db, { id: env.id, caps, slots, reachable: true, at: new Date(now()).toISOString() });

  let access = state.access.get(env.id);
  if (!access || now() - access.at > ACCESS_EVERY_MS) {
    const wanted: [string, string][] = [["create", "pods"], ["delete", "pods"], ["get", "pods"], ["create", "persistentvolumeclaims"], ["delete", "persistentvolumeclaims"]];
    const allowed = await Promise.all(wanted.map(([v, r]) => api.canI(ns, v, r).catch(() => false)));
    access = { at: now(), missing: wanted.filter((_, i) => !allowed[i]).map(([v, r]) => `${v} ${r}`) };
    state.access.set(env.id, access);
  }

  notePendingPods(env.id, started, ctx.pods, now());
  const moving = await runs();
  ctx.tasks = await tasksOf(db, moving.map((r) => r.task_id));
  for (const run of moving) {
    try {
      await advance(ctx, run);
    } catch (e) {
      // The task stopped being this environment's while the pass moved it on (cancelled, or gone): its run goes, as advance
      // removes one it reads so; the pass goes on with the other runs.
      if (!(e instanceof TaskAccessError)) throw e;
      d.log(`pod launcher: task ${run.task_id}: ${e.message}`);
      await removeRun(ctx, run);
    }
  }

  const back = state.backoff.get(env.id);
  const open = !!image && !access.missing.length && !(back && back.until > now());
  // The scheduler's answer stands in for the pods we cannot see: while it has no room for one of ours, wait.
  const current = open ? await runs() : [];
  const live = new Set(current.map((r) => r.pod));
  const unschedulable = open && cluster ? ctx.pods.find((p) => live.has(p.metadata.name) && feedbackCapacity(null, p).stop) : undefined;
  let active = current.length;
  // Read before claiming, outside its write transaction, and only when a task waits.
  const writer: ClaimWriter = s.warmWriter ? { version: autocraftVersion(), rev: WARM_PRODUCER_REV, image: toolchainImage(s, [...WARM_TOOLCHAINS]) } : undefined;
  // While the provisioner creates no volumes, a new task's pod could not start either.
  const claims = open && !stall && !unschedulable && active < env.slots;

  const claim = async (): Promise<void> => {
    if (open) {
      const inputs = claims ? await loadClaimInputs(db, env.id, now(), writer) : null;
      const cfg = await readConfig(db, [...(inputs ? claimConfigKeys(inputs) : []), "warm_min_interval_minutes", "build_head_reserve_minutes"]);
      ctx.inputs = inputs;
      const view: CapView | null = cluster && inputs && inputs.candidates.length ? await capacityView(ctx) : null;
      // The head: the first queued task that did not fit, its request, and whether this pass holds its room (Capacity.hold).
      let waiting: { id: number; res: Res; held: boolean } | null = null, quotaFull = false;
      // Called once the pick has taken its room: holds again what its check gave back of the tasks behind it (fitsHeld).
      let holdBehind = (): void => {};
      const fit: ClaimFit | undefined = cluster ? async (t) => {
        // No task was queued at the read: one queued since waits for the next pass's read.
        if (!view) return "misfit";
        if ("error" in view) return "fit";
        const res = await requestFor(ctx, t);
        const large = view.tooLarge(res);
        if (large) {
          const text = `${large.text}; lower the repository's size with \`tasks sizes\``;
          if (!await otherEnvMayRun(ctx, t.requires, large.by)) return { fail: text };
          ctx.pending.push(`Task ${t.id} is left to other environments: ${text}`.slice(0, 300));
          return "skip";
        }
        const held = view.held.has(t.id);
        const fitted = fitsHeld(view, t, res);
        if (!fitted) {
          waiting ??= { id: t.id, res, held: false };
          if (held && waiting.id === t.id) waiting.held = true;
          return "misfit";
        }
        holdBehind = fitted;
        return "fit";
      } : undefined;
      // The head's room, once it has waited build_head_reserve_minutes: held in the view, once per pass, so no environment that
      // shares it claims a task behind it that would take that room. The head step (holdHead) has usually held it already.
      const hold = async (t: FitTask): Promise<boolean> => {
        if (!view || "error" in view) return false;
        const held = await holdRoom(ctx, view, t);
        if (held && waiting?.id === t.id) waiting.held = true;
        return held;
      };
      if (unschedulable) ctx.pending.push(`New tasks wait for build pod capacity: no node has room for pod ${unschedulable.metadata.name} yet`);
      // One at a time: a claim that cannot start goes back to the queue before the next is taken.
      else if (inputs) while (active < env.slots) {
        // Claimed one at a time: a claim that cannot start goes back to the queue before the next is taken.
        const { picks, failed } = await pickTasks(db, env.id, 1, now(), {
          fit, hold: cluster ? hold : undefined, holdAfterMs: cfg.buildHeadReserveMinutes * 60_000, inputs, config: cfg, warmMinIntervalMinutes: cfg.warmMinIntervalMinutes,
        });
        if (failed.length) await failQueuedTasks(db, failed, new Date(now()).toISOString());
        const gone = new Set([...failed.map((f) => f.id), ...picks.map((p) => p.id)]);
        inputs.candidates = inputs.candidates.filter((t) => !gone.has(t.id));
        const pick = picks[0];
        if (!pick) break;
        // An earlier choice may have found this pick not to fit: it no longer waits.
        if ((waiting as { id: number } | null)?.id === pick.id) waiting = null;
        const key = newPodKey(pick.id);
        const claimed = await claimRun(db, {
          envId: env.id, taskId: pick.id, keyHash: hashKey(key), pvc: pvcName(pick.id), stage: STAGE_TASK, at: new Date(now()).toISOString(), image,
          ...(pick.head ? { heads: { head: pick.head, base: pick.base ?? null, plan: pick.plan } } : {}),
        });
        // Another process claimed it first.
        if (!claimed) {
          holdBehind();
          continue;
        }
        inputs.running++;
        // A head that starts is held no longer, whichever environment held it.
        for (const [id, h] of state.heads) if (h.task === pick.id) state.heads.delete(id);
        const r = await start(ctx, claimed.run, claimed.task.id, key, view);
        holdBehind();
        // Back in the queue: the next choice sees the room gone.
        if (r === "full") {
          inputs.running--;
          continue;
        }
        if (r?.quota) {
          // The quota counts what the model may not (another quota key, pods outside AutoCraft): the next try waits a minute.
          state.backoff.set(env.id, { until: now() + CREATE_BACKOFF_MS, why: r.err, capacity: true });
          quotaFull = true;
          break;
        }
        if (r) {
          state.backoff.set(env.id, { until: now() + CREATE_BACKOFF_MS, why: r.err });
          break;
        }
        state.backoff.delete(env.id);
        active++;
      }
      const v = view;
      if (v && "error" in v) {
        // With a parallel run capped to an earlier read, the line below says both.
        if (!state.staleCapped.has(env.id)) ctx.pending.push(`Cluster capacity could not be read, so the environment runs its fixed ${env.slots} slots: ${v.error}`.slice(0, 300));
        slots = env.slots;
      } else if (unschedulable || quotaFull || stall) slots = active;
      else if (v) {
        const head = waiting as { id: number; res: Res; held: boolean } | null, w = head?.res ?? null;
        if (w) {
          const waited = cfg.buildHeadReserveMinutes ? `, as it has waited at least ${cfg.buildHeadReserveMinutes} min` : "";
          const held = head!.held ? `; its room is held for it${waited}` : "";
          const line = `New tasks wait for build pod capacity: the next needs ${cpuText(w.cpu)} CPU and ${gib(w.mem)} of memory${held}`;
          ctx.pending.push(line);
          // Counted after the hold: room held for the head is not free.
          ctx.headWait = { cpuM: w.cpu, memBytes: w.mem, fits: Math.min(v.cap.countFit(toRes(taskRequest(s))), Math.max(0, env.slots - active)), line };
        }
        slots = Math.min(env.slots, active + v.cap.countFit(w ?? toRes(taskRequest(s))));
      }
    }

    // Read again each pass while a parallel run was capped to an earlier read, also a pass that sizes none, until one succeeds.
    if (state.staleCapped.has(env.id)) {
      const b = await capBounds(ctx);
      if (b?.error === undefined) state.staleCapped.delete(env.id);
      else {
        // First, as the health shows only the first line; with the read's time, not its age, so the health's `since` holds.
        const read = `the nodes and quota read at ${new Date(b.at).toISOString()}`;
        const line = cluster
          ? `Cluster capacity could not be read, so the environment runs its fixed ${env.slots} slots, with parallel runs capped to ${read}: ${b.error}`
          : `The cluster's nodes and quota could not be read, so parallel runs are capped to ${read}: ${b.error}`;
        ctx.pending.unshift(line.slice(0, 300));
      }
    }

    // Pods and volumes no run owns: a finished stage whose delete failed, a create that failed late, or a task that is no longer this environment's.
    const owned = await runs();
    const podNames = new Set(owned.map((r) => r.pod)), pvcNames = new Set(owned.map((r) => r.pvc));
    for (const p of ctx.pods) if (!podNames.has(p.metadata.name)) await api.deletePod(ns, p.metadata.name).catch((e: Error) => d.log(`pod launcher: delete pod ${p.metadata.name}: ${e.message}`));
    // The workspace launcher owns the workspaces' volumes.
    const buildPvcs = ctx.pvcs.filter((v) => v.metadata.labels?.["app.kubernetes.io/name"] === APP_LABEL["app.kubernetes.io/name"]);
    for (const v of buildPvcs) if (!pvcNames.has(v.metadata.name)) await api.deletePvc(ns, v.metadata.name).catch((e: Error) => d.log(`pod launcher: delete volume ${v.metadata.name}: ${e.message}`));
    for (const [name, u] of state.unknownSince) if (u.env === env.id && !podNames.has(name)) state.unknownSince.delete(name);

    const backNow = state.backoff.get(env.id);
    const health: Omit<EnvHealth, "since"> | null =
      access.missing.length ? { state: "fail", text: `The runner may not ${access.missing.join(", ")} in namespace ${ns}` }
      : !image ? { state: "fail", text: "No AutoCraft image is known for build pods: set AUTOCRAFT_IMAGE on the runner or the environment's image" }
      : stall ? { state: "fail", text: volumeWaitText(stall.provisioner), volumes: stall }
      : backNow && backNow.until > now() && backNow.capacity ? { state: "warn", text: "New tasks wait for build pod capacity: the namespace's quota has no room" }
      : backNow && backNow.until > now() ? { state: "fail", text: `A build pod could not be created: ${backNow.why}`.slice(0, 300) }
      : ctx.pending.length ? { state: "warn", text: ctx.pending[0]!, ...(ctx.headWait?.line === ctx.pending[0] && { headWait: { cpuM: ctx.headWait.cpuM, memBytes: ctx.headWait.memBytes, fits: ctx.headWait.fits } }) }
      : !Object.keys(s.toolchainImages).length ? { state: "warn", text: "No toolchain image is set, so tasks that name a toolchain (every pipeline build) are not taken" }
      : null;
    await report(health, true);
  };
  return { ctx, head: claims && cluster && env.enabled ? { writer } : null, claim };
}

/** The task's request (requestOf), worked out once per pass (EnvCtx.requests). */
function requestFor(c: EnvCtx, t: FitTask): Promise<Res> {
  let r = c.requests.get(t.id);
  if (!r) {
    r = requestOf(c, t.repo, t.step, t.requires, t.plan).then((x) => x.res);
    c.requests.set(t.id, r);
  }
  return r;
}

/**
 * Holds the task's room in the view (Capacity.hold), once per pass whichever environment asks (CapView.held). Whether room is
 * held: false when no schedulable node could take the task even when empty, which takes nothing, so nothing is recorded to give back.
 * A held task is also the environment's head in LauncherState.heads.
 */
async function holdRoom(c: EnvCtx, view: ReadView, t: FitTask): Promise<boolean> {
  const res = await requestFor(c, t);
  if (!holdTask(view, t.id, res, t.priority)) return false;
  c.state.heads.set(c.env.id, { view: viewKey(c.s), task: t.id, res, priority: t.priority });
  return true;
}

/** holdRoom's hold in one view, also for a workspace pass's view, which gets the build pass's holds (PassReads.heads). */
function holdTask(view: ReadView, task: number, res: Res, priority: number): boolean {
  if (view.held.has(task)) return true;
  const node = view.cap.hold(res);
  if (node === null) return false;
  view.held.set(task, { res, node, priority });
  return true;
}

/** Holds the room of `holds` in the view again, after a check gave it back (fitsHeld). */
function holdAgain(view: ReadView, holds: readonly Hold[]): void {
  for (const h of holds) h.node = view.cap.hold(h.res);
}

/**
 * Whether a claim's task fits: with its own held room given back, and, only when it does not fit beside them, also the room held
 * for the tasks behind it in claim order, so a later task's hold never keeps an earlier one out. Null when it does not fit: all
 * are held again. When it fits it is the claim's pick (one at a time), its own hold ends, and the caller calls the returned
 * function once the pick has taken its room (start), which holds the later tasks' room again.
 */
function fitsHeld(view: ReadView, t: FitTask, res: Res): (() => void) | null {
  const own = view.held.get(t.id);
  if (own) view.cap.release(own.res, own.node);
  let behind: Hold[] = [];
  if (view.cap.fit(res) === null) {
    behind = [...view.held].map(([id, h]) => ({ id, priority: h.priority, h })).filter((e) => byClaimOrder(e, t) > 0).sort(byClaimOrder).map((e) => e.h);
    for (const h of behind) view.cap.release(h.res, h.node);
    if (view.cap.fit(res) === null) {
      holdAgain(view, own ? [own, ...behind] : behind);
      return null;
    }
  }
  view.held.delete(t.id);
  return () => holdAgain(view, behind);
}

/**
 * The head step of a pass, before any environment claims: finds the environment's next task, the first that `fit` would try
 * (chooseTasks headOnly), and once it has waited build_head_reserve_minutes holds its room in the shared view, whether it fits
 * now or not. Every environment that shares the view then claims the tasks behind it only beside it, whatever their order; its own
 * environment's claim gives the room back to it (fitsHeld). Fails, skips and reports nothing: the claim does.
 */
async function holdHead(c: EnvCtx, writer: ClaimWriter): Promise<void> {
  const { db } = c.d;
  const inputs = await loadClaimInputs(db, c.env.id, c.now(), writer);
  if (!inputs.candidates.length) return;
  const cfg = await readConfig(db, [...claimConfigKeys(inputs), "warm_min_interval_minutes", "build_head_reserve_minutes"]);
  c.inputs = inputs;
  const view = await capacityView(c);
  if ("error" in view) return;
  const fit: ClaimFit = async (t) => {
    const res = await requestFor(c, t);
    if (view.tooLarge(res)) return "skip";
    return view.cap.fit(res) === null ? "misfit" : "fit";
  };
  await chooseTasks(inputs, {
    free: 1, nowMs: c.now(), fit, hold: (t) => holdRoom(c, view, t), holdAfterMs: cfg.buildHeadReserveMinutes * 60_000, headOnly: true,
    config: cfg, warmMinIntervalMinutes: cfg.warmMinIntervalMinutes,
  });
}

const taskOf = async (db: Db, id: number): Promise<TaskRow | undefined> => (await tasksOf(db, [id])).get(id);
/** The tasks of `ids` as the launcher reads them, by id; a task that is gone is left out. 1 statement. */
async function tasksOf(db: Db, ids: readonly number[]): Promise<Map<number, TaskRow>> {
  const out = new Map<number, TaskRow>();
  if (!ids.length) return out;
  for (const t of (await loadTasks(db, [...ids])).values()) {
    out.set(t.id, { id: t.id, step: t.step, state: t.state, env_id: t.envId, repo: t.repo, number: t.number, priority: t.priority, plan: JSON.stringify(t.plan), requires: JSON.stringify(t.requires), log_bytes: t.logBytes, warm_key: t.warmKey });
  }
  return out;
}
/** Patches the pod run of a task. */
const patchRun = async (db: Db, taskId: number, patch: PodRunPatch): Promise<void> => void await savePodRuns(db, [{ taskId, patch }]);
/** Whether group `index` is a warm producer's build pod: the last group of a warm task, offline, on a warm writer. */
const isWarmGroup = (c: EnvCtx, t: TaskRow, groups: Group[], index: number): boolean =>
  t.step === WARM_STEP && c.s.warmWriter && index === groups.length - 1 && groups[index]!.network === "none";
/** The size of the version a publish reports in its termination message (JSON with `bytes`); 0 when it says none. */
/** Whether the publish left out the units its build did not use (src/warm/trim.ts). */
function publishedTrimmed(message: string | undefined): boolean {
  try {
    return (JSON.parse(message ?? "") as { trimmed?: unknown }).trimmed === true;
  } catch {
    return false;
  }
}
function publishedBytes(message: string | undefined): number {
  try {
    const n = (JSON.parse(message ?? "") as { bytes?: unknown }).bytes;
    return typeof n === "number" ? n : 0;
  } catch {
    return 0;
  }
}
/**
 * The task's summary when the packages check names packages the toolchain image lacks (packagesMissingText): the run's
 * toolchain and kept image with the names. Null when its message names none, or the run kept no image.
 */
function packagesFailure(c: EnvCtx, run: Run, t: TaskRow, message: string | undefined): string | null {
  const packages = missingNamesOf(message);
  const kept = keptOf(run.prepared);
  if (!packages || !kept) return null;
  const toolchain = kept.toolchain ?? toolchainOf(c.s, json<Requires>(t.requires, {}).toolchains)?.name;
  return toolchain ? packagesMissingText({ toolchain, image: kept.image, packages }) : null;
}
/** The summary in a phase's termination message (JSON with `summary`, or plain text). */
function reported(message: string | undefined): string {
  try {
    const o = JSON.parse(message ?? "") as { summary?: unknown };
    if (o && typeof o.summary === "string") return clean(o.summary);
  } catch { /* plain text */ }
  return clean(message);
}
const runMs = (term: { startedAt?: string; finishedAt?: string }): number => Math.max(0, Date.parse(term.finishedAt ?? "") - Date.parse(term.startedAt ?? "")) || 0;
/** Time the run's pods waited, unscheduled, for room on a node (trackWait): the task's deadline does not count it. */
const waitedMs = (run: Run, now: number): number => run.waited_ms + (run.waiting_since ? Math.max(0, now - Date.parse(run.waiting_since)) : 0);
/** Seconds of the task's deadline left: it counts from the run's start, less the time its pods waited for room. */
const leftSec = (c: EnvCtx, run: Run): number => c.s.deadlineSec - (c.now() - Date.parse(run.started_at) - waitedMs(run, c.now())) / 1000;
const overdue = (c: EnvCtx, run: Run): boolean => leftSec(c, run) * 1000 < -DEADLINE_MARGIN_MS;
const overdueText = (c: EnvCtx) => `The task passed its deadline of ${c.s.deadlineSec} s and its pod did not stop`;

const toRes = (r: { cpuM: number; memBytes: number }): Res => ({ cpu: r.cpuM, mem: r.memBytes });
const cpuText = (m: number): string => String(Math.round(m / 100) / 10);
/** A pod create the namespace's ResourceQuota refused: a wait for capacity, not a failure. */
const quotaRefused = (e: unknown): boolean => e instanceof KubeError && e.status === 403 && /exceeded quota/i.test(e.message);

/** The repository's sizing: from this pass's claim read when it covers the repository, else read now. */
const sizingOf = async (c: EnvCtx, repo: string) => c.inputs?.sizings.get(repo) ?? await repoSizing(c.d.db, repo);

/**
 * The repository's step memory and what one of its runs reserves on its node (pods.ts taskRequest): its largest step's CPU
 * request or its widest parallel run's sum (planCpu, widestRun) and its memory, with an in-memory warm target: a producer's,
 * or a consumer's sized from the key's last published version (decideWarm checks the node's version against what was reserved).
 * With node and quota reads (under either capacity) a parallel run's sum is at most what a node and the quota hold (capBounds,
 * capRequest); its steps share it. Under cluster capacity every run's request, a single step's too, is capped so, and the step
 * containers request at most it (the run's reserved_cpu_m, cpuCap). `least`: what the plan needs with its steps one at a time at
 * the environment's cpuRequest, below which no cap goes.
 * `needMem`: the memory of `least` no start can do without, so without a consumer's warm copy, which a cold start leaves out.
 */
async function requestOf(c: EnvCtx, repo: string, step: string, requires: Requires, plan: readonly TaskStep[]): Promise<{ res: Res; least: Res; needMem: number; memory: StepMemory }> {
  const sizing = await sizingOf(c, repo);
  const memory = memoryOf(sizing, c.s);
  const key = warmKeyOf(repo);
  let extra = 0;
  const producer = step === WARM_STEP && c.s.warmWriter;
  if (producer) extra = warmMemory({ key, gc: false, bytes: sizing.warmBytes, volume: sizing.reflink }) ?? 0;
  else if (step !== WARM_STEP && !c.s.warmWriter && sizing.warmTarget === "tmpfs") extra = warmCopyMemory(sizing.warmBytes) ?? 0;
  // A producer's restore, publish and gc, and a consumer's warm-copy, are limited at the environment's cpuLimit.
  const warm = step === WARM_STEP ? !!c.s.warmWriter : !c.s.warmWriter && sizing.warmTarget !== "none";
  // A task with a `postgres` step holds its sidecar's room too (the service is in its requirements, tasks.ts).
  const postgres = !!requires.services?.includes("postgres");
  const cpu = stepCpuOf(c.s, sizing, plan);
  const reserve = (steps: readonly TaskStep[], stepCpus: StepCpu = cpu): Res => {
    // A parallel run's containers run at the same time: their requests and limits add up.
    const run = widestRun(c.s, stepCpus, steps);
    const lim = taskLimits(c.s, memory, extra, postgres, run, warm);
    return { ...toRes(taskRequest(c.s, memory, extra, postgres, planCpu(c.s, stepCpus, steps), run.steps)), limCpu: lim.cpuM, limMem: lim.memBytes, ephReq: lim.ephRequest, ephLim: lim.ephLimit };
  };
  let res = reserve(plan);
  const parallel = parallelRuns(plan).length > 0;
  // The least: the steps one at a time, each at the environment's cpuRequest (no learned CPU, and without cpuFromRequest,
  // whose step without history asks for half the cpuLimit). A task that does not fit even so is still too large.
  const least = reserve(plan.map(({ parallel: _, cpuFromRequest: __, ...step }) => step), {});
  if (c.cluster || parallel) {
    const b = await parallelBounds(c);
    if (b) res = capRequest(res, least, capRooms(b), b.hard);
  }
  const needMem = taskRequest(c.s, memory, producer ? extra : 0, postgres).memBytes;
  return { res, least, needMem, memory };
}

/**
 * What a parallel run is capped with (CapBounds), for an environment of either capacity with node and quota reads: this pass's
 * read, or, when it failed, the last good one, with why it failed (`error`). Null without those reads, or when none has
 * succeeded yet. A `fixed` environment takes no claim off a view, so it uses the shared one only when another already read it,
 * and else reads apart from it: a later claim or workspace pass must not size by figures read before its pods existed.
 */
async function capBounds(c: EnvCtx): Promise<(CapBounds & { error?: string }) | null> {
  if (!c.d.capacity) return null;
  const view = await capacityView(c, c.cluster || c.state.reads.views.has(viewKey(c.s)) ? c.state.reads : c.state.boundReads);
  if (!("error" in view)) return view.bounds;
  const last = c.state.lastCap.get(viewKey(c.s));
  return last ? { ...last, error: view.error } : null;
}

/** capBounds to size a parallel run by: with an earlier read, the environment's health says so (envPass) until a read succeeds. */
async function parallelBounds(c: EnvCtx): ReturnType<typeof capBounds> {
  const b = await capBounds(c);
  if (b?.error !== undefined) c.state.staleCapped.add(c.env.id);
  return b;
}

/** What the capacity reads use of an environment's pass: a build pass's state, or a workspace pass's reads (workspaceReads). */
type CapCtx = Pick<EnvCtx, "d" | "s"> & { state: CapReads };

/** Environments with the same key (namespace, arch and node reserve) share a capacity view; the key starts with the namespace. */
const viewKey = (s: KubeSettings): string => [s.namespace, s.arch, s.nodeReserveCpu, s.nodeReserveMemory].join("|");

/** This pass's capacity view for the env (see CapView); the reads happen on the first call that needs them. */
async function capacityView(c: CapCtx, reads: PassReads = c.state.reads): Promise<CapView> {
  const key = viewKey(c.s);
  let v = reads.views.get(key);
  if (!v) {
    // As of now: what the other loop books from here on reaches the view through `book`.
    const booked = [...reads.booking].map((b) => ({ ...b }));
    const heads = [...reads.heads.values()].filter((h) => h.view === key);
    v = readView(c, reads).then((view) => {
      for (const b of booked) takeOff(view, key, b);
      if (!("error" in view)) for (const h of heads) holdTask(view, h.task, h.res, h.priority);
      return view;
    });
    reads.views.set(key, v);
  }
  return await v;
}

function takeOff(view: CapView, key: string, b: Booking): void {
  if (!("error" in view)) view.cap.book(b.res, b.node, key.startsWith(`${b.ns}|`));
}

/**
 * Books a pod one loop is about to create against the other loop's views: those of `other` now, and any it reads before the
 * returned call, made once the pod is created or will not be. So neither loop takes room the other has just taken.
 */
function book(booking: Set<Booking>, other: PassReads | null, b: Booking): () => void {
  booking.add(b);
  const now = { ...b };
  for (const [key, view] of other?.views ?? []) void view.then((v) => takeOff(v, key, now));
  return () => void booking.delete(b);
}

/**
 * The capacity view of `reads` for an environment with settings `s`. The workspace loop passes fresh reads each pass
 * (workspaceReads), never the build pass's. Such a view takes the reservations stored on build runs off their nodes (and, beyond their current pods, off the quota), takes off
 * the claims whose pod is still being created (node and quota; also those made after the read, book) and holds the room of
 * the build pass's queue heads. Null without node and quota reads.
 */
export async function sharedCapacity(d: LauncherDeps, reads: CapReads, s: KubeSettings): Promise<CapView | null> {
  return d.capacity ? await capacityView({ d, state: reads, s }) : null;
}

/** The longest the workspace loop's first pass waits for the build loop's first warm status read (LauncherState.warmRead). */
export const FIRST_WARM_WAIT_MS = 30_000;

/** One workspace pass: the build loop's warm status and a capacity view read fresh for this pass (workspaceReads). */
export async function workspaceLauncherPass(d: LauncherDeps, state: LauncherState, workspaces: WorkspaceState): Promise<void> {
  workspaces.warm = state.warm;
  const reads = workspaceReads(state);
  workspaces.capacity = d.capacity ? (s) => sharedCapacity(d, reads, s) : null;
  workspaces.book = (ns, node, res) => book(state.starting, state.reads, { ns, node, res });
  await workspacePass(d, workspaces);
}

/**
 * Runs the build pass and the workspace pass each in a loop of its own, PASS_MS apart, until `signal` aborts: a long build
 * pass (its warm reads, every run's advance with its log reads) never holds up the creation of requested workspaces, whose
 * slot the claim already checked. `workspacesAfter`: what the workspace loop's first pass waits for. Resolves once both loops stop.
 */
export async function runLauncherLoops(
  signal: AbortSignal, log: (line: string) => void,
  passes: { pods: () => Promise<void>; workspaces: () => Promise<void>; workspacesAfter?: Promise<unknown> },
): Promise<void> {
  const loop = async (label: string, prefix: string, pass: () => Promise<void>, after?: Promise<unknown>): Promise<void> => {
    if (after) await after;
    while (!signal.aborted) {
      try {
        await section(label, pass);
      } catch (e) {
        log(`${prefix}: ${(e as Error).stack ?? e}`);
      }
      await sleep(PASS_MS, undefined, { signal }).catch(() => {});
    }
  };
  await Promise.all([loop("pods", "pod launcher", passes.pods), loop("workspaces", "workspace launcher", passes.workspaces, passes.workspacesAfter)]);
}

/** The build loop's first warm status read, or FIRST_WARM_WAIT_MS, whichever comes first: a status that never answers does not hold workspaces back. */
async function firstWarmRead(state: LauncherState, signal: AbortSignal): Promise<void> {
  const done = new AbortController();
  try {
    await Promise.race([state.warmRead, sleep(FIRST_WARM_WAIT_MS, undefined, { signal: AbortSignal.any([signal, done.signal]) }).catch(() => {})]);
  } finally {
    done.abort();
  }
}

async function readView(c: CapCtx, reads: PassReads): Promise<CapView> {
  const api = c.d.capacity!, ns = c.s.namespace;
  try {
    reads.nodes ??= api.listNodes().then((ns) => ns.map(toCapNode));
    let q = reads.quotas.get(ns);
    if (!q) {
      q = api.getQuota(ns);
      reads.quotas.set(ns, q);
    }
    let p = reads.pods.get(ns);
    if (!p) {
      p = api.listNamespacePods(ns).then((ps) => ps.map(toCapPod));
      reads.pods.set(ns, p);
    }
    reads.cpuUse ??= nodeCpuUse(c);
    const [nodes, quotas, pods, cpuUse] = await Promise.all([reads.nodes, q, p, reads.cpuUse]);
    const quota = quotaRoom(quotas), hard = quotaHard(quotas);
    const reserve: Res = { cpu: Math.round(quantity(c.s.nodeReserveCpu) * 1000) || 0, mem: Math.round(quantity(c.s.nodeReserveMemory)) || 0 };
    const archLabel = ARCH_LABEL[c.s.arch];
    // Every environment's runs reserve on the nodes they were placed on, whatever their namespace, and so does every
    // workspace pod on its node, at its environment's workspace request or the larger CPU request its pod holds now.
    const reservations = new Map<string, Res>(), runs = new Map<string, number>();
    const book = (node: string, cpu: number, mem: number) => {
      const u = reservations.get(node) ?? { cpu: 0, mem: 0 };
      u.cpu += cpu;
      u.mem += mem;
      reservations.set(node, u);
    };
    const [pass, placed] = await Promise.all([loadEnvPass(c.d.db, "kubernetes"), loadWorkspacePlacements(c.d.db)]);
    for (const r of pass.reservations) {
      book(r.node, r.cpuM, r.memBytes);
      runs.set(r.node, (runs.get(r.node) ?? 0) + 1);
    }
    const wsRequest = new Map(pass.envs.map((e) => [e.id, workspaceRequest(envSettings(e))]));
    // A workspace pod this namespace's pod list shows bound to a node already comes off that node's room (computeCapacity);
    // booking it too would count it twice.
    const counted = new Set(pods.filter((p) => p.node && p.phase !== "Succeeded" && p.phase !== "Failed").map((p) => p.name));
    const nsOf = (w: { envId: string }): string | null => {
      const e = pass.envs.find((x) => x.id === w.envId);
      return e ? envSettings(e).namespace : null;
    };
    const seen = (w: { envId: string; pod: string | null }): boolean => !!w.pod && nsOf(w) === ns && counted.has(w.pod);
    // A pod takes its node's room from the scheduler's binding on, not only once it is ready (image pull, warm copy): the row's
    // node, else the warm node it is pinned to, else the node the pod's spec names. Its CPU request is raised in place while a
    // heavy command runs (workspace-cpu.ts), so it counts at the larger of its environment's request and the one its pod's
    // spec holds now; a pod the list does not show counts at the environment's. The quota already counts every pod it holds.
    const uncounted = placed.filter((w) => wsRequest.has(w.envId) && !seen(w));
    const listed = new Map<string, Map<string, { node: string | null; cpu: number }>>();
    const kube = c.d.api;
    if (kube) {
      for (const wns of new Set(uncounted.filter((w) => w.pod).map((w) => nsOf(w)!))) {
        let l = reads.wsPods.get(wns);
        if (!l) {
          l = kube.listPods(wns, `app.kubernetes.io/name=${WORKSPACE_APP}`).then((ps) => new Map(ps.map((p) => [p.metadata.name, {
            node: p.spec?.nodeName || null,
            cpu: podRequest({ containers: (p.spec?.containers ?? []).filter((k) => k.name === WS_CONTAINER) }).cpu,
          }]))).catch((e: Error) => {
            // A list that fails shows no pod; it must not fail the view every environment of this key shares.
            c.d.log(`pod launcher: could not list the workspace pods in ${wns} (${e.message}); they count at their environment's request`);
            return new Map();
          });
          reads.wsPods.set(wns, l);
        }
        listed.set(wns, await l);
      }
    }
    for (const w of uncounted) {
      const r = wsRequest.get(w.envId)!;
      const wns = nsOf(w);
      const pod = wns && w.pod ? listed.get(wns)?.get(w.pod) : undefined;
      const node = w.node ?? warmOf(w)?.use?.node ?? pod?.node;
      if (node) book(node, Math.max(r.cpu, pod?.cpu ?? 0), r.mem);
    }
    // Node room subtracts every run's whole reservation; the quota counts only the pods that live. A run between pods, or on a
    // smaller one than it reserved (a warm producer's fetch pod before its last pod), holds the rest of its reservation in this
    // namespace's quota too, so no claim takes the share its next pod needs. Ephemeral storage is not stored on runs.
    if (quota) {
      const held = heldByRuns(pass.runs.filter((r) => nsOf(r) === ns), pods);
      for (const k of ["cpu", "mem", "limCpu", "limMem"] as const) if (quota[k] !== undefined) quota[k] = quota[k]! - held[k];
    }
    // The build namespace's other pods (workspaces at their current, possibly raised, requests) come off their nodes' room;
    // build pods are counted by their runs' reservations, and workspace pods of other namespaces by the bookings above, at
    // their current CPU requests too. Other pods of other namespaces are not readable: the scheduler places a task pod
    // (pods.ts taskPod: a preferred node), so a node full of those still takes no task.
    const cap = computeCapacity({ nodes, pods, quota, reservations, settings: { archLabel, nodeReserve: reserve, buildPriority: BUILD_CLASS_FLOOR } });
    // The bound counts every node of the arch, Ready or not, cordoned or tainted or not: one that comes back may take the task.
    const arch = nodes.filter((n) => n.arch === archLabel);
    const room = arch.map((n) => ({ cpu: n.allocatable.cpu - reserve.cpu, mem: n.allocatable.mem - reserve.mem }));
    const need = (r: Res) => `The task needs ${cpuText(r.cpu)} CPU and ${gib(r.mem)} of memory`;
    // A run is capped to a node that can take pods now (Ready, uncordoned, no NoSchedule or NoExecute taint), when there is
    // one, so its reservation can be placed.
    const bounds: CapBounds = {
      rooms: arch.map((n, i) => ({ node: n.name, room: room[i]!, usable: n.ready && !n.unschedulable && !n.tainted })), hard, at: (c.d.now ?? Date.now)(),
    };
    c.state.lastCap.set(viewKey(c.s), bounds);
    const tooLarge = (r: Res): { text: string; by: "nodes" | "quota" } | null => {
      const over = hard ? overQuota(hard, r) : [];
      if (over.length) return { text: `${need(r)}; it exceeds the namespace's quota in all (${over.join(", ")})`, by: "quota" };
      // With no node of the arch at all nothing is too large for the nodes: the tasks wait for one.
      if (room.length && !room.some((n) => n.cpu >= r.cpu && n.mem >= r.mem)) return { text: `${need(r)}, more than any build node offers`, by: "nodes" };
      return null;
    };
    return { cap, tooLarge, hard, bounds, nodeMaxMem: arch.length ? Math.max(...arch.map((n) => n.allocatable.mem)) : null, runs, cpuUse, held: new Map() };
  } catch (e) {
    return { error: (e as Error).message };
  }
}

/** The nodes' CPU use from the metrics API, or null when there is no such read or it fails (logged when the reason changes). */
async function nodeCpuUse(c: CapCtx): Promise<Map<string, number> | null> {
  const read = c.d.capacity?.nodeCpuUse;
  if (!read) return null;
  try {
    const use = await read.call(c.d.capacity);
    if (c.state.cpuUseError !== null) c.d.log("pod launcher: the nodes' CPU use can be read again; placement prefers the least busy node");
    c.state.cpuUseError = null;
    return use;
  } catch (e) {
    const why = (e as Error).message;
    if (c.state.cpuUseError !== why) c.d.log(`pod launcher: the nodes' CPU use cannot be read (${why}); placement goes by build runs per node and free room`);
    c.state.cpuUseError = why;
    return null;
  }
}

/**
 * Whether an enabled environment other than this one may run a task this one never can: one whose capabilities meet the
 * task's requirements and that is not bound the same way (a kubernetes environment of the same arch shares the nodes, one
 * in the same namespace shares the quota).
 */
async function otherEnvMayRun(c: EnvCtx, requires: Requires, by: "nodes" | "quota"): Promise<boolean> {
  return (c.inputs?.otherEnvs ?? []).some((e) => {
    if (!e.capabilities || !satisfies(e.capabilities, requires)) return false;
    if (e.kind !== "kubernetes") return true;
    const s = envSettings(e);
    return by === "nodes" ? s.arch !== c.s.arch : s.namespace !== c.s.namespace;
  });
}

/** The nodes whose warm status holds the task's warm key, tried first so its build starts warm. */
const warmNodes = (c: EnvCtx, t: TaskRow): string[] => c.state.warm?.warmNodesFor(t.warm_key ?? warmKeyOf(t.repo)).map((n) => n.node) ?? [];

/** The warm version of the repository's key that `node`'s fresh status lists, or null. */
const nodeWarm = (c: EnvCtx, repo: string, node: string | null) =>
  (node && c.state.warm?.warmNodesFor(warmKeyOf(repo)).find((n) => n.node === node)) || null;

/**
 * Whether the node's warm store volume (`craft-warm-<node>`, src/build/warm-mount.ts warmNodeVolume) is in the environment's
 * namespace, so a producer's restore can copy from it. Without it the restore fetches every file; that is logged once per node.
 */
async function warmVolumeThere(c: EnvCtx, node: string): Promise<boolean> {
  const name = `craft-warm-${node}`;
  let names: string[];
  try {
    names = (await c.api!.listPvcs(c.s.namespace, "app.kubernetes.io/name=craft-warm")).filter((p) => !p.metadata.deletionTimestamp).map((p) => p.metadata.name);
  } catch (e) {
    c.d.log(`pod launcher: could not list the warm store volumes in ${c.s.namespace} (${(e as Error).message}); the warm restore fetches every file`);
    return false;
  }
  const there = names.includes(name);
  const said = `${c.s.namespace}/${name}`;
  if (!there && !c.state.warmVolumeMissing.has(said)) {
    c.state.warmVolumeMissing.add(said);
    c.d.log(`pod launcher: no volume ${name} in ${c.s.namespace}; warm restores on ${node} fetch every file from the store`);
  } else if (there) c.state.warmVolumeMissing.delete(said);
  return there;
}

/** Whether a task of this environment may start warm at all: not a warm producer's, and its repository has a warm target. */
async function warmTargetOf(c: EnvCtx, t: TaskRow) {
  return t.step === WARM_STEP || c.s.warmWriter ? "none" as const : (await sizingOf(c, t.repo)).warmTarget;
}

/**
 * Places a run under cluster capacity: picks its node in placeOrder (warm nodes first unless they hold more build runs than
 * the others, then fewer build runs, less CPU in use, more free room; with `avoid`, any other node that fits before it) and
 * records node and reservation; the task pod prefers that node, and the run moves to the node the scheduler picks (advance).
 * Without a view the node is left to the scheduler, whose choice the task pod's preference keeps away from heavy step pods
 * (pods.ts AWAY_FROM_HEAVY), and learnt from the pod. Books the room against the workspace pass's views (book) and returns the
 * call that ends the booking, to make once the run's pod is created or will not be.
 */
async function place(c: EnvCtx, run: Run, t: TaskRow, view: CapView | null, avoid?: string | null): Promise<() => void> {
  const { res } = await requestOf(c, t.repo, t.step, json<Requires>(t.requires, {}), json<TaskStep[]>(t.plan, []));
  let node: string | null = null;
  if (view && !("error" in view)) {
    node = view.cap.take(res, placeOrder(view.cap.nodes, warmNodes(c, t), view.runs, view.cpuUse, avoid));
    if (node) view.runs.set(node, (view.runs.get(node) ?? 0) + 1);
  }
  const booking: Booking | null = node === null ? null : { ns: c.s.namespace, node, res };
  const done = booking ? book(c.state.claiming, c.state.workspaceViews, booking) : () => {};
  const reserved = { node, reserved_cpu_m: res.cpu, reserved_mem_bytes: res.mem, reserved_lim_cpu_m: res.limCpu ?? null, reserved_lim_mem_bytes: res.limMem ?? null };
  Object.assign(run, reserved);
  try {
    await patchRun(c.d.db, run.task_id, reserved);
  } catch (e) {
    done();
    throw e;
  }
  // A view read from here on finds the reservation on the run, on its node and, while no pod counts it, in the quota
  // (heldByRuns). Runs store no ephemeral storage: that stays booked until the pod exists.
  if (booking) Object.assign(booking, { node: null, res: { cpu: 0, mem: 0, ephReq: res.ephReq, ephLim: res.ephLim } });
  return done;
}

/**
 * Starts a claimed task: its run, volume and task pod. Anything that fails undoes the claim and returns the error;
 * `quota` when the namespace's quota had no room, which is a wait for capacity rather than a fault. "full": a workspace took
 * the room since `fit` chose the task, so the claim is undone before anything is created.
 */
async function start(c: EnvCtx, run: Run, taskId: number, key: string, view: CapView | null): Promise<{ err: string; quota: boolean } | "full" | null> {
  const { db } = c.d;
  const pvc = run.pvc;
  let created = (): void => {};
  try {
    const t = (await taskOf(db, taskId))!;
    created = await place(c, run, t, c.cluster ? view : null);
    if (c.cluster && view && !("error" in view) && run.node === null) {
      c.d.log(`pod launcher: task ${taskId}: its room was taken before it started; queued again`);
      await removePodRuns(db, [taskId]);
      await releaseClaims(db, c.env.id, [taskId]);
      return "full";
    }
    await c.api!.createPvc(c.s.namespace, pvcSpec(c.s, c.env.id, taskId, pvc));
    await createPod(c, run, t, STAGE_TASK, (ctx) => taskPod(ctx, runImage(c, run), key));
    c.d.log(`pod launcher: task ${taskId} started on ${c.env.id}${run.node ? ` (prefers node ${run.node})` : ""}`);
    return null;
  } catch (e) {
    const msg = (e as Error).message;
    c.d.log(`pod launcher: task ${taskId}: could not start: ${msg}`);
    await c.api!.deletePvc(c.s.namespace, pvc).catch(() => {});
    await removePodRuns(db, [taskId]);
    await releaseClaims(db, c.env.id, [taskId]);
    return { err: msg, quota: quotaRefused(e) };
  } finally {
    created();
  }
}

/**
 * Whether the task's item is started work of urgent weight, which puts a task below the merge path's priority on the merge
 * lane (pods.ts laneOf). Read when its task pod is made, so a weight set while the task waited counts. A failed read counts as
 * not urgent: the pod starts in its priority's class rather than not at all.
 */
async function urgentItem(c: EnvCtx, t: TaskRow): Promise<boolean> {
  if (t.number === null) return false;
  try {
    const level = (await claimLevels(c.d.db, [{ repo: t.repo, number: t.number }])).get(`${t.repo}#${t.number}`);
    return level !== undefined && weightTier(level) === URGENT_TIER;
  } catch (e) {
    c.d.log(`pod launcher: task ${t.id}: could not read its item's weight (${(e as Error).message}); its pod takes its priority's class`);
    return false;
  }
}

/** Records the stage's pod on the run, then creates it on the run's node; throws when the create fails. */
async function createPod(c: EnvCtx, run: Run, t: TaskRow, stage: number, spec: (ctx: PodCtx) => object, deadlineSec = APP_POD_SEC, memory?: StepMemory, cpu?: StepCpu, runCap?: RunCap): Promise<void> {
  // Only the task pod's class follows the lane (later stages take the continue class), and an operator's class replaces it.
  const lane = stage === STAGE_TASK && !c.s.priorityClassName ? laneOf(t.priority, t.priority < 0 && await urgentItem(c, t)) : undefined;
  const now = c.now();
  const left = leftSec(c, run);
  const name = `acb-${run.task_id}-${stage}-${randomBytes(3).toString("hex")}`;
  const ctx: PodCtx = { s: c.s, envId: c.env.id, taskId: run.task_id, stage, name, pvc: run.pvc, deadlineSec: Math.min(deadlineSec, left), endsAt: Math.floor(now / 1000 + Math.max(60, Math.min(deadlineSec, left))), memory, cpu, node: run.node, ...(run.reserved_cpu_m ? { cpuCap: run.reserved_cpu_m } : {}), ...(runCap ? { runCap } : {}), ...(lane ? { lane } : {}) };
  const at = new Date(now).toISOString();
  await patchRun(c.d.db, run.task_id, { stage, pod: name, pod_created_at: at });
  Object.assign(run, { stage, pod: name, pod_created_at: at });
  effect("build-launch");
  await c.api!.createPod(c.s.namespace, spec(ctx));
}

async function removeRun(c: EnvCtx, run: Run): Promise<void> {
  c.state.quotaWait.delete(run.task_id);
  if (c.api) {
    if (run.pod) await c.api.deletePod(c.s.namespace, run.pod).catch(() => {});
    await c.api.deletePvc(c.s.namespace, run.pvc).catch(() => {});
  }
  await removePodRuns(c.d.db, [run.task_id]);
}

/** Removes a run and its pod and volume and queues its task again without using an attempt, as start() does when a claim cannot start. */
async function giveBack(c: EnvCtx, run: Run, why: string): Promise<void> {
  c.d.log(`pod launcher: task ${run.task_id}: ${why}; queued again without using an attempt`);
  await removeRun(c, run);
  await releaseClaims(c.d.db, c.env.id, [run.task_id]);
}

async function lose(c: EnvCtx, run: Run, reason: string): Promise<void> {
  c.d.log(`pod launcher: task ${run.task_id}: ${reason}`);
  await removeRun(c, run);
  await loseTask(c.d.db, run.task_id, reason, "Cancelled; its build pod stopped.");
}

/** Bytes of new output one read takes; a running container's output is read once per pass. */
const LOG_READ_BYTES = 512 * 1024;

/**
 * Appends a container's output to the task log under `step`, from where the last read of it stopped (LogPos), within the
 * task's log cap. `live` (the container still runs): one read, complete lines only. Otherwise reads to the end and records
 * the container in `logged`, so it is never read again. Each read's lines and the position after them are written in one
 * transaction, so a runner stopped at any point neither repeats nor drops a line.
 */
async function podLog(c: EnvCtx, run: Run, container: string, step: string, live = false): Promise<void> {
  const { db } = c.d;
  const id = `${run.pod}/${container}`;
  if (!run.pod || json<string[]>(run.logged, []).includes(id)) return;
  let budget = LOG_READ_BYTES;
  const t = c.tasks.get(run.task_id) ?? (await taskOf(db, run.task_id));
  if (!t) return;
  c.tasks.set(t.id, t);
  for (;;) {
    const positions = json<Record<string, LogPos>>(run.log_positions, {});
    const pos = positions[id];
    let text: string | null = null;
    let error: string | null = null;
    const limit = (pos?.bytes ?? 0) + budget;
    if (t.log_bytes < MAX_LOG_BYTES) {
      try {
        text = await c.api!.podLog(c.s.namespace, run.pod, container, limit, { timestamps: true, ...(pos ? { sinceTime: pos.since } : {}) });
      } catch (e) {
        if (live) return;
        error = `(the output of ${container} could not be read: ${(e as Error).message})\n`;
      }
    }
    // A shorter answer than asked for is the whole rest; a decoded answer is never shorter in bytes than what was sent.
    const end = !live && (text === null || Buffer.byteLength(text) < limit);
    let took = text === null ? { text: error ?? "", pos, taken: 0 } : takeLog(text, pos, end);
    // No complete line fitted: one line is longer than the read. Read more, up to the log cap, then take what came.
    if (!took.taken && !end && text !== null) {
      if (live) return;
      if (budget < MAX_LOG_BYTES) {
        budget *= 4;
        continue;
      }
      took = takeLog(text, pos, true);
    }
    // The task's log rows and its pod run's row only: a row write, so a log read never waits for the writer lock.
    const wrote = await retryRows(db, () => atomically(db, 4, async () => {
      // A quarter of the chunk cap in characters stays under it in bytes.
      const pieces: string[] = [];
      for (let i = 0; i < took.text.length; i += MAX_CHUNK_BYTES / 4) pieces.push(took.text.slice(i, i + MAX_CHUNK_BYTES / 4));
      const appended = pieces.length ? await appendTaskLogs(db, c.env.id, run.task_id, step.slice(0, 64), pieces) : null;
      const truncated = appended?.truncated ?? false;
      const finished = end || truncated || budget >= MAX_LOG_BYTES || t.log_bytes >= MAX_LOG_BYTES;
      // Positions are kept only for the run's current pod.
      const kept = Object.fromEntries(Object.entries(positions).filter(([k]) => k !== id && k.startsWith(`${run.pod}/`)));
      if (!finished && took.pos) kept[id] = took.pos;
      const patch = { log_positions: JSON.stringify(kept), logged: finished ? JSON.stringify([...json<string[]>(run.logged, []), id]) : run.logged };
      await patchRun(db, run.task_id, patch);
      return { finished, patch, logBytes: appended?.logBytes ?? t.log_bytes };
    }));
    t.log_bytes = wrote.logBytes;
    run.log_positions = wrote.patch.log_positions;
    run.logged = wrote.patch.logged;
    if (wrote.finished || live) return;
  }
}

/**
 * While a step pod runs: its finished warm restore and copy, its finished steps and its running step reach the task log,
 * in that order, as they would at the pod's end (endStage); containers that have not started are not read. The steps of a
 * parallel run (the pod's regular containers) run at the same time, so each of them that runs is read.
 */
async function followStage(c: EnvCtx, run: Run, t: TaskRow, pod: KPod): Promise<void> {
  const plan = json<TaskStep[]>(t.plan, []);
  const groups = groupsOf(plan);
  const g = groups[run.stage - FIRST_GROUP];
  if (!g || run.stage >= uploadStage(plan)) return;
  for (const [name, step] of [[WARM_RESTORE_CONTAINER, "warm restore"], [WARM_COPY_CONTAINER, "warm copy"]] as const) {
    if (statusOf(pod, name)?.state?.terminated?.exitCode === 0) await podLog(c, run, name, step);
  }
  const regular = new Set((pod.spec?.containers ?? []).map((x) => x.name));
  for (const i of g.steps) {
    const st = statusOf(pod, stepContainer(i))?.state;
    if (st?.terminated) await podLog(c, run, stepContainer(i), plan[i]!.name);
    else if (st?.running) await podLog(c, run, stepContainer(i), plan[i]!.name, true);
    else if (!regular.has(stepContainer(i))) break;
  }
}

/** Why a pod ended without its containers saying so. */
function podFailure(pod: KPod): string {
  const st = pod.status;
  if (st?.reason === "DeadlineExceeded") return "The build pod passed its deadline";
  return `The build pod failed${st?.reason ? ` (${st.reason}${st.message ? `: ${st.message}` : ""})` : ""}`.slice(0, 300);
}

/**
 * Keeps the run's wait for room (waited_ms, waiting_since) up to date: a wait starts when its listed pod is seen Pending and
 * unscheduled, and ends when a listed pod is not, or the run has no pod (a quota wait counts against the deadline: the quota is
 * the build budget). A pod waiting on its volume is not waiting for room (its run goes back to the queue at the deadline). A
 * waiting pod deleted and created again (shrink, restart, replace) keeps the wait open: the run still waits for room until a
 * listed pod of it is scheduled. `api: false` (the runner cannot list pods) ends an open wait.
 */
async function trackWait(c: EnvCtx, run: Run, listed: KPod | undefined, onVolume: boolean, now: number, api = true): Promise<void> {
  const waiting = !!listed && !onVolume && listed.status?.phase === "Pending" && !!listed.status.conditions?.some((x) => x.type === "PodScheduled" && x.status === "False");
  let patch: PodRunPatch | null = null;
  if (waiting && !run.waiting_since) patch = { waiting_since: new Date(now).toISOString() };
  else if (run.waiting_since && (!api || (listed ? !waiting : !run.pod))) patch = { waited_ms: waitedMs(run, now), waiting_since: null };
  if (!patch) return;
  await patchRun(c.d.db, run.task_id, patch);
  Object.assign(run, patch);
}

async function advance(c: EnvCtx, run: Run): Promise<void> {
  const { db } = c.d;
  const now = c.now();
  const t = c.tasks.get(run.task_id) ?? (await taskOf(db, run.task_id));
  if (!t || t.env_id !== c.env.id || (t.state !== "claimed" && t.state !== "running")) return removeRun(c, run);
  const listed = run.pod ? c.pods.find((p) => p.metadata.name === run.pod) : undefined;
  const onVolume = !!listed && waitsOnVolume(listed, c.pvcs.find((v) => v.metadata.name === run.pvc));
  await trackWait(c, run, listed, onVolume, now);
  // Waiting for room does not use the deadline, but it is bounded: a run that waited as long as its deadline ends as below.
  if (waitedMs(run, now) > c.s.deadlineSec * 1000) return finish(c, run, run.failed ?? `the task waited ${minutes(waitedMs(run, now))} for room on a node for its build pods`);
  if (overdue(c, run)) {
    // Its time went waiting on the cluster's storage: queued again without using an attempt (it waits for the layer).
    if (onVolume) return giveBack(c, run, "its build pod waited on its volume until the task's deadline");
    // A run that spent its time waiting for room ends as failed: requeued, it would wait again with a fresh deadline.
    const pending = c.pods.find((p) => p.metadata.name === run.pod);
    const unscheduled = pending?.status?.phase === "Pending" && pending.status.conditions?.some((x) => x.type === "PodScheduled" && x.status === "False");
    if (c.state.quotaWait.has(run.task_id) || unscheduled) return finish(c, run, run.failed ?? "the task passed its deadline waiting for build capacity");
    return lose(c, run, overdueText(c));
  }
  if (!run.pod) {
    if (run.retry_at && now < Date.parse(run.retry_at)) {
      const wait = c.state.quotaWait.get(run.task_id);
      if (wait) c.pending.push(wait);
      return;
    }
    return createStage(c, run, t, run.stage);
  }
  const pod = c.pods.find((p) => p.metadata.name === run.pod);
  const age = now - Date.parse(run.pod_created_at ?? run.started_at);
  if (!pod) {
    if (age < LIST_GRACE_MS) return;
    if (classifyPodEnd(null, run.node ? await nodeReady(c, run.node) : null) === "disruption") return disrupted(c, run, t, null, "it disappeared while its node stayed up");
    return lose(c, run, "The build pod disappeared before it finished (deleted, or its node went away).");
  }
  // A run reserves on the node its pod went to: the scheduler places a task pod (fixed capacity, no node fitted, or another
  // node than the preferred one), and later stages follow it there.
  if (pod.spec?.nodeName && pod.spec.nodeName !== run.node) {
    run.node = pod.spec.nodeName;
    await patchRun(db, run.task_id, { node: run.node });
  }
  const phase = pod.status?.phase;
  const deleting = pod.metadata.deletionTimestamp;
  if (deleting && now - Date.parse(deleting) > STUCK_MS) return lose(c, run, "The build pod has been stuck in deletion (its node may be gone).");
  if (phase === "Unknown") {
    const since = c.state.unknownSince.get(pod.metadata.name)?.since ?? now;
    c.state.unknownSince.set(pod.metadata.name, { since, env: c.env.id });
    if (now - since > STUCK_MS) return lose(c, run, "The build pod's node stopped reporting.");
    return;
  }
  c.state.unknownSince.delete(pod.metadata.name);
  // Deadline and image pull count from when a node took the pod: a wait for capacity before that is not the pod's time.
  const ran = pod.status?.startTime ? now - Date.parse(pod.status.startTime) : age;
  const limit = pod.spec?.activeDeadlineSeconds;
  const sched = pod.status?.conditions?.find((x) => x.type === "PodScheduled");
  const unscheduled = phase === "Pending" && sched?.status === "False";
  if (limit !== undefined && !unscheduled && !onVolume && ran > limit * 1000 + PENDING_LIMIT_MS + DEADLINE_MARGIN_MS) return lose(c, run, "The build pod ran past its deadline without stopping.");
  if (phase !== "Succeeded" && phase !== "Failed") {
    const statuses = [...(pod.status?.initContainerStatuses ?? []), ...(pod.status?.containerStatuses ?? [])];
    const pull = statuses.find((s) => PULL_REASONS.has(s.state?.waiting?.reason ?? ""));
    if (pull && ran > PULL_LIMIT_MS) return lose(c, run, `The build pod's container ${pull.name} could not start: ${pull.state!.waiting!.reason}${pull.state!.waiting!.message ? ` (${pull.state!.waiting!.message})` : ""}`.slice(0, 300));
    if (phase === "Pending" && !statuses.some((s) => s.state?.running || s.state?.terminated)) {
      const why = sched?.status === "False" ? sched.message ?? sched.reason ?? "not scheduled" : pull ? `${pull.state!.waiting!.reason}` : "starting";
      if (onVolume) {
        // No node's room is short: the volume is not there yet. The text stays the same so the health check's `since` holds.
        if (age > PENDING_WARN_MS) c.pending.push(`The build pod of task ${t.id} is waiting for its volume`);
        return;
      }
      if (unscheduled) {
        // Later stages are pinned to the node that holds the task's volume, and so is a task pod recreated after a
        // disruption; only a first pod that never ran has an unbound volume.
        const kind = pendingKind(pod, age, run.stage !== STAGE_TASK || run.disruptions > 0);
        const stuck = sched?.reason === "Unschedulable" && age > STUCK_STAGE_MS;
        if (stuck && run.stage >= FIRST_GROUP && shrinkable(why)) {
          const plan = json<TaskStep[]>(t.plan, []);
          // Compared with the reservation too, so every shrink lowers it and the same pod is never made again and again.
          const reserved = run.reserved_cpu_m ?? Infinity;
          const request = shrunkCpu(c.s, stepCpuOf(c.s, await sizingOf(c, t.repo), plan), plan, run.stage - FIRST_GROUP, Math.min(stepsCpuM(pod), reserved), reserved);
          if (request !== null) return shrink(c, run, t, pod, why, request);
        }
        if (stuck && run.stage >= FIRST_GROUP && shortOfMemory(why)) {
          const less = await lessMemory(c, run, t, pod);
          if (less && "tooLarge" in less) {
            await releaseUnrunGc(c, pod);
            return finish(c, run, less.tooLarge);
          }
          if (less) return shrinkMemory(c, run, t, pod, why, less.old, less.bytes);
        }
        if (run.stage !== STAGE_TASK && stuck && run.restarts < MAX_RESTARTS) return restart(c, run, t, pod, why);
        if (kind === "capacity-wait") {
          const restarted = run.restarts >= MAX_RESTARTS ? ` after ${MAX_RESTARTS} restarts on other nodes` : "";
          c.pending.push(`Task ${t.id} waits for room on node ${pod.spec?.nodeName ?? run.node ?? "of its volume"}, at most as long as its deadline in all${restarted}: ${why}`.slice(0, 300));
          return;
        }
        if (kind === "replace" && run.replaces < MAX_REPLACES) return replace(c, run, t, why);
        if (age > PENDING_LIMIT_MS) return lose(c, run, `No node took the build pod within ${minutes(PENDING_LIMIT_MS)}: ${why}`.slice(0, 300));
      }
      // The text stays the same while the pod waits, so the health check's `since` holds.
      if (age > PENDING_WARN_MS) c.pending.push(`The build pod of task ${t.id} is waiting to start: ${why}`.slice(0, 300));
      return;
    }
    return followStage(c, run, t, pod);
  }
  if (phase === "Failed" && classifyPodEnd(pod, null) === "disruption") return disrupted(c, run, t, pod, disruptionText(pod));
  return endStage(c, run, t, pod);
}

/** Whether a node is Ready: null when it is gone or could not be read. */
async function nodeReady(c: EnvCtx, name: string): Promise<boolean | null> {
  try {
    const n = await c.api!.getNode(name);
    return n ? n.status?.conditions?.find((x) => x.type === "Ready")?.status === "True" : null;
  } catch {
    return null;
  }
}

function disruptionText(pod: KPod): string {
  const dt = pod.status?.conditions?.find((x) => x.type === "DisruptionTarget" && x.status === "True");
  const r = dt ?? pod.status;
  return clean(`${r?.reason ?? "taken away"}${r?.message ? `: ${r.message}` : ""}`);
}

/**
 * The cluster took the stage's pod away (preemption, eviction, a vanished pod on a live node): the stage runs again on
 * the same volume without using an attempt, so its build continues from what is there. Past MAX_DISRUPTIONS the task is lost.
 */
async function disrupted(c: EnvCtx, run: Run, t: TaskRow, pod: KPod | null, why: string): Promise<void> {
  const { db } = c.d;
  if (pod) await recordPodPhases(db, { kind: "build", refId: run.task_id, stage: run.stage, pod: pod.metadata.name, podCreatedAt: run.pod_created_at ?? run.started_at, phases: podPhases(pod) }, c.d.log);
  if (!disruptionPolicy(run.disruptions).recreate) return lose(c, run, `The cluster took this task's build pods away ${MAX_DISRUPTIONS + 1} times; the last: ${why}`.slice(0, 300));
  c.d.log(`pod launcher: task ${run.task_id}: stage ${run.stage} pod taken away (${why}); running it again`);
  if (pod && statusOf(pod, WARM_GC_CONTAINER)) await releaseGc(db, c.now());
  await appendLog(db, c.env.id, run.task_id, "environment", `The cluster stopped the build pod (${why}); the stage runs again on the same volume.\n`);
  if (run.pod) await c.api!.deletePod(c.s.namespace, run.pod).catch(() => {});
  const disruptions = run.disruptions + 1;
  await patchRun(db, run.task_id, { pod: null, disruptions, create_tries: 0, failing_since: null, retry_at: null });
  Object.assign(run, { pod: null, disruptions, create_tries: 0, failing_since: null, retry_at: null });
  return createStage(c, run, t, run.stage);
}

/** A pod's CPU request (millicores): the larger of its largest init container and its regular containers and sidecars together (a parallel run's steps). */
const podCpuM = (pod: KPod): number => podRequest(pod.spec).cpu;
/** podCpuM of what a shrink can make smaller: without the pod's overhead and sidecars, which the cap on its steps does not cover. */
const stepsCpuM = (pod: KPod): number => podRequest({ ...pod.spec, overhead: undefined, initContainers: pod.spec?.initContainers?.filter((x) => x.restartPolicy !== "Always") } as KPod["spec"]).cpu;

/** A pod short of CPU only, not memory or storage (the caller checks that it is a step pod). */
const shrinkable = (why: string): boolean => /Insufficient cpu/.test(why) && !/Insufficient (memory|ephemeral-storage)/.test(why);

/** A pod short of memory, not storage (the caller checks that it is a step pod). */
const shortOfMemory = (why: string): boolean => /Insufficient memory/.test(why) && !/Insufficient ephemeral-storage/.test(why);
/** podRequest's memory of what the run's reservation covers: the pod's containers and sidecars, without its overhead. */
const runMemBytes = (pod: KPod): number => podRequest({ ...pod.spec, overhead: undefined } as KPod["spec"]).mem;

/**
 * For a pinned step pod its node had no room for in memory within STUCK_STAGE_MS: `tooLarge` when what the plan needs with its
 * steps one at a time (without an optional warm copy, requestOf `needMem`) is more memory than any node of the arch offers (by
 * this pass's read of the nodes, or, when it fails, the last good one of at most STALE_TOO_LARGE_MS ago, which the text then
 * says), so no restart could run it; else, for a parallel run, the memory its steps share from now on (pods.ts shrunkMemory: half,
 * never below that need) and what it was. Null when neither applies: the run restarts or waits as for any other shortage.
 */
async function lessMemory(c: EnvCtx, run: Run, t: TaskRow, pod: KPod): Promise<{ tooLarge: string } | { old: number; bytes: number } | null> {
  const plan = json<TaskStep[]>(t.plan, []);
  const groups = groupsOf(plan);
  const index = run.stage - FIRST_GROUP, g = groups[index];
  if (!g) return null;
  const { least, needMem } = await requestOf(c, t.repo, t.step, json<Requires>(t.requires, {}), plan);
  const b = await capBounds(c);
  const rooms = b?.rooms ?? [];
  // The failure is for good, so an old read does not decide it: larger nodes may have joined since.
  const age = b?.error === undefined ? null : c.now() - b.at;
  if ((age === null || age <= STALE_TOO_LARGE_MS) && rooms.length && !rooms.some((r) => r.room.mem >= needMem)) {
    const stale = age === null ? "" : ` (by the nodes read ${minutes(age)} ago; they cannot be read now)`;
    return { tooLarge: `the task needs ${gib(needMem)} of memory with its steps one at a time, more than any build node offers${stale}; lower the repository's size with \`tasks sizes\`` };
  }
  // Only a parallel run's steps share the reservation (createStage's runCap); a warm producer's last pod runs none.
  if (isWarmGroup(c, t, groups, index) || !parallelRun(plan, g)) return null;
  // Compared with the reservation too, so every shrink lowers it and the same pod is never made again and again.
  const old = Math.min(runMemBytes(pod), run.reserved_mem_bytes ?? Infinity);
  const bytes = shrunkMemory(old, least.mem);
  return bytes === null ? null : { old, bytes };
}

/**
 * A pinned parallel run's pod its node had no room for in memory within STUCK_STAGE_MS runs on that node with less memory for its
 * steps to share (lessMemory): the run's reservation drops to `bytes`, and createPod scales the steps' memory requests down to it
 * (pods.ts RunCap); their limits stay. The finished earlier stages stay. Not a failed attempt.
 */
async function shrinkMemory(c: EnvCtx, run: Run, t: TaskRow, pod: KPod, why: string, old: number, bytes: number): Promise<void> {
  const { db } = c.d;
  const where = run.node ?? pod.spec?.nodeName ?? "its node";
  // The reservation covers the Postgres sidecar too: the steps share what its request leaves (pods.ts shareRun).
  const sidecar = pod.spec?.initContainers?.find((x) => x.name === POSTGRES_CONTAINER)?.resources?.requests?.memory;
  const steps = gib(bytes - (sidecar ? quantity(sidecar) : 0));
  c.d.log(`pod launcher: task ${run.task_id}: ${where} had no room for stage ${run.stage} (${why}); running it with ${steps} of memory for its steps`);
  await appendLog(db, c.env.id, run.task_id, "environment",
    `Stage ${run.stage} ran with less memory on ${where}: ${where} had no room for ${gib(old)} of memory for ${minutes(STUCK_STAGE_MS)} (${clean(why)}); its steps share ${steps}.\n`);
  await c.api!.deletePod(c.s.namespace, pod.metadata.name).catch(() => {});
  await patchRun(db, run.task_id, { pod: null, reserved_mem_bytes: bytes, create_tries: 0, failing_since: null, retry_at: null });
  Object.assign(run, { pod: null, reserved_mem_bytes: bytes, create_tries: 0, failing_since: null, retry_at: null });
  return createStage(c, run, t, run.stage);
}

/**
 * A pinned step pod its node had no room for in CPU within STUCK_STAGE_MS runs on that node with a smaller CPU request (pods.ts
 * shrunkCpu: half, never below what its and later stages' test steps need; the steps' limits and job counts follow the request): CPU is compressible, and the finished earlier stages
 * stay. The run's reservation drops to the new request, and createPod caps the step containers' requests by it. Not a failed attempt.
 */
async function shrink(c: EnvCtx, run: Run, t: TaskRow, pod: KPod, why: string, request: number): Promise<void> {
  const { db } = c.d;
  const old = podCpuM(pod);
  const where = run.node ?? pod.spec?.nodeName ?? "its node";
  const cores = (m: number) => String(m / 1000);
  c.d.log(`pod launcher: task ${run.task_id}: ${where} had no room for stage ${run.stage} (${why}); running it with a CPU request of ${cores(request)}`);
  await appendLog(db, c.env.id, run.task_id, "environment",
    `Stage ${run.stage} ran with a smaller CPU request on ${where}: ${where} had no room for ${cores(old)} CPU for ${minutes(STUCK_STAGE_MS)} (${clean(why)}); requesting ${cores(request)}.\n`);
  await c.api!.deletePod(c.s.namespace, pod.metadata.name).catch(() => {});
  await patchRun(db, run.task_id, { pod: null, reserved_cpu_m: request, create_tries: 0, failing_since: null, retry_at: null });
  Object.assign(run, { pod: null, reserved_cpu_m: request, create_tries: 0, failing_since: null, retry_at: null });
  return createStage(c, run, t, run.stage);
}

/** The first pod no node took for PENDING_LIMIT_MS: its volume is not bound yet, so it is deleted and placed again, elsewhere when another node fits. */
async function replace(c: EnvCtx, run: Run, t: TaskRow, why: string): Promise<void> {
  c.d.log(`pod launcher: task ${run.task_id}: no node took its first pod (${why}); placing it again`);
  if (run.pod) await c.api!.deletePod(c.s.namespace, run.pod).catch(() => {});
  const replaces = run.replaces + 1;
  await patchRun(c.d.db, run.task_id, { replaces });
  run.replaces = replaces;
  await placeAgain(c, run, t);
  return next(c, run, t, STAGE_TASK);
}

/** A warm producer's pod that never started never ran the day's gc it took. */
async function releaseUnrunGc(c: EnvCtx, pod: KPod): Promise<void> {
  if ([...pod.spec?.initContainers ?? [], ...pod.spec?.containers ?? []].some((x) => x.name === WARM_GC_CONTAINER)) await releaseGc(c.d.db, c.now());
}

/**
 * A later stage's pod that its volume's node had no room for within STUCK_STAGE_MS: the volume holds only what this task's
 * earlier stages made, so the pod and volume are deleted and the task starts again from its first stage on a new volume,
 * which any node may take. Not a failed attempt; after MAX_RESTARTS the run waits for room on its node instead.
 */
async function restart(c: EnvCtx, run: Run, t: TaskRow, pod: KPod, why: string): Promise<void> {
  const { db } = c.d;
  const restarts = run.restarts + 1;
  const where = run.node ? `node ${run.node}` : "the node of its volume";
  const last = restarts >= MAX_RESTARTS ? "; if no node has room again, it waits for room on its node, at most as long as its deadline in all" : "";
  c.d.log(`pod launcher: task ${run.task_id}: ${where} had no room for stage ${run.stage} (${why}); starting it again elsewhere`);
  await appendLog(db, c.env.id, run.task_id, "environment",
    `Restarted on another node: ${where} had no room for stage ${run.stage} for ${minutes(STUCK_STAGE_MS)} (${clean(why)}). The task runs again from its first stage on a new volume (restart ${restarts} of ${MAX_RESTARTS}${last}).\n`);
  await releaseUnrunGc(c, pod);
  await c.api!.deletePod(c.s.namespace, pod.metadata.name).catch(() => {});
  await c.api!.deletePvc(c.s.namespace, run.pvc).catch(() => {});
  const fresh = { pvc: pvcName(run.task_id), pod: null, restarts, replaces: 0, prepared: null, results: "[]", failed: null, ran: 0 };
  await patchRun(db, run.task_id, fresh);
  Object.assign(run, fresh);
  await placeAgain(c, run, t);
  try {
    await c.api!.createPvc(c.s.namespace, pvcSpec(c.s, c.env.id, run.task_id, run.pvc));
  } catch (e) {
    return lose(c, run, `The task's new volume could not be created: ${(e as Error).message}`.slice(0, 300));
  }
  return next(c, run, t, STAGE_TASK);
}

/** Places a run again, on another node than its current one when another fits, after its pod was deleted. */
async function placeAgain(c: EnvCtx, run: Run, t: TaskRow): Promise<void> {
  const avoid = run.node;
  const view = c.cluster ? await capacityView(c) : null;
  // The view counts this run's whole reservation on its node and in the quota (its pod's share, and the rest as held by the
  // run, readView), whether its pod list was read before or after the pod was deleted; both go with the deleted pod. A run of
  // before its limits were stored held none beyond its pod: the computed limits stand in for the pod's.
  if (view && !("error" in view)) {
    const { res } = await requestOf(c, t.repo, t.step, json<Requires>(t.requires, {}), json<TaskStep[]>(t.plan, []));
    view.cap.release({
      ...res, cpu: run.reserved_cpu_m ?? res.cpu, mem: run.reserved_mem_bytes ?? res.mem, limCpu: run.reserved_lim_cpu_m ?? res.limCpu, limMem: run.reserved_lim_mem_bytes ?? res.limMem,
    }, avoid);
    if (avoid && view.runs.has(avoid)) view.runs.set(avoid, Math.max(0, view.runs.get(avoid)! - 1));
  }
  // Its pod comes with the run's next stage: the booking has reached the workspace views by now.
  (await place(c, run, t, view, avoid))();
}

async function endStage(c: EnvCtx, run: Run, t: TaskRow, pod: KPod): Promise<void> {
  const { db } = c.d;
  await recordPodPhases(db, { kind: "build", refId: run.task_id, stage: run.stage, pod: pod.metadata.name, podCreatedAt: run.pod_created_at ?? run.started_at, phases: podPhases(pod) }, c.d.log);
  const plan = json<TaskStep[]>(t.plan, []);
  const groups = groupsOf(plan);
  const up = uploadStage(plan);

  if (run.stage === STAGE_TASK) {
    await podLog(c, run, "task", "source");
    if (statusOf(pod, "task")?.state?.terminated?.exitCode !== 0) return lose(c, run, `The task pod could not read its task: ${podFailure(pod)}`);
    // No key is valid while repository code runs; the upload pod gets a new one.
    await patchRun(db, run.task_id, { key_hash: hashKey(randomBytes(32).toString("hex")) });
    return next(c, run, t, STAGE_SOURCE);
  }
  if (run.stage === STAGE_SOURCE) {
    await podLog(c, run, "source", "source");
    const term = statusOf(pod, "source")?.state?.terminated;
    // Evicted or killed before it could report: the pod's fault, not the task's.
    if (!term || (term.exitCode !== 0 && !term.message?.trim())) return lose(c, run, `The source pod stopped without a report (${term ? term.reason ?? `exit ${term.exitCode}` : podFailure(pod)})`);
    const r = parsePrepared(term.message);
    if (term.exitCode !== 0 || !r.ok) return finish(c, run, r.ok ? `source failed (exit ${term.exitCode})` : r.summary);
    const tc = toolchainOf(c.s, json<Requires>(t.requires, {}).toolchains);
    if (!tc) return finish(c, run, `no toolchain image for ${json<Requires>(t.requires, {}).toolchains?.join(", ") || "this task"}`);
    const kept: Kept = { ...r.prepared, image: tc.image, toolchain: tc.name };
    run.prepared = JSON.stringify(kept);
    await patchRun(db, run.task_id, { prepared: run.prepared });
    return next(c, run, t, FIRST_GROUP);
  }
  if (run.stage >= FIRST_GROUP && run.stage < up) {
    const g = groups[run.stage - FIRST_GROUP]!;
    const warm = isWarmGroup(c, t, groups, run.stage - FIRST_GROUP);
    const results = json<TaskResult[]>(run.results, []);
    let failed: string | null = null;
    let ran = run.ran;
    for (const [name, fallback] of [[DISK_CONTAINER, "the task's volume is over its size"], [MIRROR_WAIT_CONTAINER, "the crate mirror is not reachable"], [POSTGRES_WAIT_CONTAINER, "the Postgres service did not start"], [PACKAGES_CONTAINER, "the toolchain image lacks packages the CI gate installs"], [TOOLCHAIN_ID_CONTAINER, "the toolchain image could not report its rustc"], [WARM_RESTORE_CONTAINER, "the warm restore failed"], [WARM_COPY_CONTAINER, "the warm copy failed"]] as const) {
      const term = statusOf(pod, name)?.state?.terminated;
      if (!term || failed) continue;
      // The restore's and the copy's output say which version the build starts from, or why it starts cold.
      const warmLog = name === WARM_RESTORE_CONTAINER ? "warm restore" : name === WARM_COPY_CONTAINER ? "warm copy" : null;
      if (warmLog) await podLog(c, run, name, warmLog);
      // Its probe of whether the node's warm store reflinks into the task's volume picks memory or the volume for warm targets.
      const probe = warmLog && term.exitCode === 0 ? /"reflink":(true|false)/.exec(term.message ?? "") : null;
      const node = run.node ?? pod.spec?.nodeName;
      if (probe && node) await saveWarmReflink(db, node, probe[1] === "true");
      if (term.exitCode !== 0) {
        if (!warmLog) await podLog(c, run, name, "environment");
        // Why the server did not come up is in its own output.
        if (name === POSTGRES_WAIT_CONTAINER) await podLog(c, run, POSTGRES_CONTAINER, "environment");
        failed = (name === PACKAGES_CONTAINER ? packagesFailure(c, run, t, term.message) : null)
          ?? ((name === WARM_RESTORE_CONTAINER ? reported(term.message) : clean(term.message)) || fallback);
      }
    }
    // The pod's regular containers (a parallel run's steps, or its last step) all ran: each one's log and result are kept, and
    // the first failure in plan order is the stage's. The init containers before them stop at the first failure.
    const regular = new Set((pod.spec?.containers ?? []).map((x) => x.name));
    let oom: Awaited<ReturnType<typeof raiseAfterOom>> | null = null;
    // An eviction kills every running container of a parallel run, so plan order says nothing about its cause: only a step the
    // kubelet's message names, by its container or one of its volumes, is blamed; the others have no exit of their own.
    const evicted = pod.status?.reason === "Evicted" ? pod.status.message ?? "evicted" : null;
    const evictedRun = evicted !== null && g.steps.filter((i) => regular.has(stepContainer(i))).length > 1;
    const culprit = /\b(?:Container step|volume "(?:src|tmp))-(\d+)\b/.exec(evicted ?? "")?.[1];
    let stopped = false;
    for (const i of failed ? [] : g.steps) {
      const step = plan[i]!;
      const concurrent = regular.has(stepContainer(i));
      const st = statusOf(pod, stepContainer(i))?.state;
      const term = st?.terminated;
      const startedAt = term?.startedAt ?? st?.running?.startedAt;
      if (!term && !startedAt) {
        if (concurrent) continue;
        break;
      }
      await podLog(c, run, stepContainer(i), step.name);
      const end = term?.finishedAt ? Date.parse(term.finishedAt) : c.now();
      const durationMs = Math.max(0, end - (startedAt ? Date.parse(startedAt) : end)) || 0;
      // `timeout` exits 124, or 137 after its grace; a step's own 124 before its limit is an ordinary failure. A step still
      // running when the pod ended was stopped by the pod's deadline.
      const ranOut = !!term && (term.exitCode === 124 || term.exitCode === 137) && durationMs >= stepCap(c.s, step) * 1000 - 2000;
      const oomKilled = term?.reason === "OOMKilled";
      const killed = evictedRun && concurrent && !ranOut && !oomKilled && (!term || term.exitCode === 137 || term.exitCode === 143);
      const blamed = killed && culprit === String(i);
      const timedOut = !killed && (!term || ranOut);
      const exitCode = killed ? (blamed ? term?.exitCode ?? 137 : null) : timedOut ? null : term!.exitCode;
      const spec = [...(pod.spec?.initContainers ?? []), ...(pod.spec?.containers ?? [])].find((x) => x.name === stepContainer(i));
      const peak = stepPeak(term?.message, quantity(spec?.resources?.limits?.memory ?? c.s.maxPodMemory));
      const cpuMs = stepCpuMs(term?.message, quantity(spec?.resources?.limits?.cpu ?? c.s.cpuLimit), durationMs);
      // A Node test step is sized from its CPU-seconds (stepCpuOf); its cores count as measured.
      const jobs = step.cpuFromRequest ? null : stepJobs(spec?.env);
      results.push({ step: step.name, exitCode, durationMs, timedOut, ...(peak ? { peakMemBytes: peak } : {}), ...(cpuMs ? { cpuMs } : {}), ...(jobs ? { jobs } : {}), ...(oomKilled ? { oomKilled } : {}) });
      ran = Math.max(ran, i + 1);
      let why: string | null = null;
      if (killed) {
        stopped = true;
        if (blamed) why = `${step.name} failed: ${evicted}`.slice(0, 300);
      } else if (timedOut) why = `${step.name} timed out`;
      else if (oomKilled) {
        // The repository's next builds get more memory, once per pod; this one fails as any failed step does.
        if (!oom) {
          const view = c.cluster ? await capacityView(c) : null;
          oom = await raiseAfterOom(db, t.repo, c.s, view && !("error" in view) ? view.nodeMaxMem : null);
        }
        why = `${step.name} ran out of memory; ${oom.raised ? `the repository's next builds get ${gib(oom.memory.limitBytes)}` : `${gib(oom.memory.limitBytes)} is already the most a build pod gets`}`;
      }
      else if (term!.exitCode !== 0) why = evicted !== null && !evictedRun ? `${step.name} failed: ${evicted}`.slice(0, 300) : `${step.name} failed (exit ${term!.exitCode})`;
      failed ??= why;
      if (why && !concurrent) break;
    }
    if (stopped) failed ??= `the build pod was evicted: ${evicted}`.slice(0, 300);
    // A failed gc leaves the published version as it is: the task still succeeds, and a later warm pod runs the gc (the
    // lease taken at the pod's creation is released, so it is due again in a few hours).
    let gcFailed = false;
    if (warm) {
      const gc = statusOf(pod, WARM_GC_CONTAINER)?.state?.terminated;
      if (!failed) {
        const pub = statusOf(pod, WARM_PUBLISH_CONTAINER)?.state?.terminated;
        if (pub) {
          await podLog(c, run, WARM_PUBLISH_CONTAINER, "warm publish");
          results.push({ step: "warm publish", exitCode: pub.exitCode, durationMs: runMs(pub), timedOut: false });
          if (pub.exitCode !== 0) failed = `warm publish failed${reported(pub.message) ? `: ${reported(pub.message)}` : ` (exit ${pub.exitCode})`}`.slice(0, 300);
          else {
            await recordWarmBytes(db, warmKeyOf(t.repo), publishedBytes(pub.message));
            if (publishedTrimmed(pub.message)) await recordTrimmedPublish(db, t.repo, c.now());
          }
        } else if (pod.status?.phase !== "Failed") {
          // The pod ended with every step run and no publish status: nothing was published.
          failed = "the warm publish did not run";
        }
        if (gc && !failed) await podLog(c, run, WARM_GC_CONTAINER, "warm gc");
      }
      if (statusOf(pod, WARM_GC_CONTAINER) && !(gc && gc.exitCode === 0 && !failed)) {
        await releaseGc(db, c.now());
        gcFailed = !!gc && gc.exitCode !== 0 && !failed;
      }
    }
    if (!failed && !gcFailed && pod.status?.phase === "Failed") return lose(c, run, podFailure(pod));
    await patchRun(db, run.task_id, { results: JSON.stringify(results), ran, failed });
    Object.assign(run, { results: JSON.stringify(results), ran, failed });
    const nextGroup = run.stage - FIRST_GROUP + 1;
    if (!failed && nextGroup < groups.length) return next(c, run, t, FIRST_GROUP + nextGroup);
    if (plan.slice(0, ran).some((s) => s.artifacts?.length)) return next(c, run, t, up);
    return finish(c, run, failed);
  }
  if (run.stage === up) {
    await podLog(c, run, "upload", "artifacts");
    if (statusOf(pod, "upload")?.state?.terminated?.exitCode !== 0) {
      const why = `artifact upload failed: ${podFailure(pod)}`;
      await appendLog(db, c.env.id, run.task_id, "artifacts", `${why}\n`);
      if (run.failed === null) return lose(c, run, why);
    }
    return finish(c, run, run.failed);
  }
  return lose(c, run, `The build pod run is at an unknown stage ${run.stage}`);
}

/** Deletes the stage's pod and starts `stage`. */
async function next(c: EnvCtx, run: Run, t: TaskRow, stage: number): Promise<void> {
  if (run.pod) await c.api!.deletePod(c.s.namespace, run.pod).catch(() => {});
  await patchRun(c.d.db, run.task_id, { stage, pod: null, create_tries: 0, failing_since: null, retry_at: null });
  Object.assign(run, { stage, pod: null, create_tries: 0, failing_since: null, retry_at: null });
  return createStage(c, run, t, stage);
}

/**
 * Creates the pod of the run's stage. Past the task's deadline the task ends instead. A failed create (rate limit, quota,
 * an API error) leaves the run at the stage without a pod and is retried with backoff; after CREATE_TRIES or
 * CREATE_GIVE_UP_MS the task is lost.
 */
async function createStage(c: EnvCtx, run: Run, given: TaskRow, stage: number): Promise<void> {
  const { db } = c.d;
  // Read again before a pod starts: the pass read its runs' tasks once, and one may have been cancelled since.
  const t = await taskOf(db, given.id);
  if (!t || t.env_id !== c.env.id || (t.state !== "claimed" && t.state !== "running")) return removeRun(c, run);
  c.tasks.set(t.id, t);
  const plan = json<TaskStep[]>(t.plan, []);
  const groups = groupsOf(plan);
  const left = leftSec(c, run);
  if (left < 60) return finish(c, run, run.failed ?? `the task passed its deadline of ${c.s.deadlineSec} s`);
  let spec: (ctx: PodCtx) => object;
  let deadline: number | undefined;
  let memory: StepMemory | undefined;
  let cpu: StepCpu | undefined;
  let runCap: RunCap | undefined;
  let gcTaken = false;
  if (stage === STAGE_TASK) {
    // Recreated after a disruption or a replace: the task pod reads its task with a new key.
    const key = newPodKey(run.task_id);
    await patchRun(db, run.task_id, { key_hash: hashKey(key) });
    spec = (ctx) => taskPod(ctx, runImage(c, run), key);
  } else if (stage === STAGE_SOURCE) {
    // The source pod lists what changed since the version the node holds now; a later version means touching every file. A
    // warm producer restores the store's newest version, which the newest one any node holds names (the restore checks it).
    const commit = t.step === WARM_STEP
      ? c.state.warm?.warmNodesFor(warmKeyOf(t.repo))[0]?.commit ?? null
      : (await warmTargetOf(c, t)) !== "none" ? nodeWarm(c, t.repo, run.node)?.commit ?? null : null;
    spec = (ctx) => sourcePod(ctx, runImage(c, run), commit);
  }
  else if (stage >= FIRST_GROUP && stage < FIRST_GROUP + groups.length) {
    const index = stage - FIRST_GROUP;
    const g = groups[index]!;
    const kept = keptOf(run.prepared);
    if (!kept) return lose(c, run, "The build pod run lost its source report");
    if (g.network === "mirror" && !c.s.crateMirror) return finish(c, run, run.failed ?? "a step needs the crate mirror, and this environment has none");
    if (g.steps.some((i) => plan[i]!.postgres) && !c.s.postgresImage) return finish(c, run, run.failed ?? "a step needs a Postgres service, and this environment has no postgres image");
    let warm: WarmPod | undefined;
    gcTaken = false;
    if (t.step === WARM_STEP && index === groups.length - 1) {
      if (!isWarmGroup(c, t, groups, index)) return finish(c, run, run.failed ?? "a warm build needs a warm writer environment and an offline last step");
      const key = warmKeyOf(t.repo);
      gcTaken = await takeGc(db, c.now());
      const node = nodeWarm(c, t.repo, run.node) && await warmVolumeThere(c, run.node!) ? run.node! : undefined;
      warm = {
        key, gc: gcTaken, bytes: await warmBytes(db, key), recheck: c.d.warmRecheck ? await c.d.warmRecheck(key).catch(() => []) : c.state.warm?.badBlobsFor(key) ?? [],
        ...(node ? { node } : {}), volume: (await sizingOf(c, t.repo)).reflink,
      };
    }
    memory = await repoMemory(db, t.repo, c.s);
    cpu = stepCpuOf(c.s, await sizingOf(c, t.repo), plan);
    const par = warm ? null : parallelRun(plan, g);
    if (par) {
      // The run's containers add up to at most what it reserved and what the quota holds in all.
      const hard = (await parallelBounds(c))?.hard;
      runCap = { memBytes: run.reserved_mem_bytes ?? undefined, limCpuM: hard?.limCpu, limMemBytes: hard?.limMem, ephRequest: hard?.ephReq, ephLimit: hard?.ephLim };
    }
    let use: WarmUse | undefined;
    // A network group before an offline group (the dependency fetch) copies CARGO_HOME from the node's version, whether or not
    // the offline group starts warm from it, so the fetch downloads only what it lacks; a warm producer's fetch starts empty,
    // as its publish carries it.
    const seeds = g.network !== "none" && t.step !== WARM_STEP && groups.slice(index + 1).some((x) => x.network === "none");
    const target = (g.network === "none" && !warm) || seeds ? await warmTargetOf(c, t) : "none";
    if (target !== "none") {
      const step = stepMemory(c.s, memory);
      const view = target === "tmpfs" && !seeds && c.cluster ? await capacityView(c) : null;
      const d = seeds ? decideCargoWarm({ target, key: warmKeyOf(t.repo), node: run.node, status: nodeWarm(c, t.repo, run.node), checkout: ciCheckout(t.repo) }) : decideWarm({
        target, key: warmKeyOf(t.repo), node: run.node, status: nodeWarm(c, t.repo, run.node), image: kept.image, toolchain: c.state.warm?.toolchainOf(kept.image) ?? null, envHash: warmEnvHash(kept),
        checkout: ciCheckout(t.repo), cargoLock: kept.cargoLock ?? null, memoryLimitBytes: quantity(step.limit),
        memoryRoomBytes: run.reserved_mem_bytes === null ? null : copyRoom(run.reserved_mem_bytes, quantity(step.request), par?.length, g.steps.some((i) => plan[i]!.postgres)),
        nodeMaxBytes: view && !("error" in view) ? view.nodeMaxMem : null,
      });
      use = d.use ?? undefined;
      if (!seeds) await appendLog(db, c.env.id, run.task_id, "warm copy", d.use ? `starts warm from ${d.use.key}@${d.use.commit.slice(0, 12)} (${d.use.target})\n` : `starts cold: ${d.why}\n`);
      else if (d.use) await appendLog(db, c.env.id, run.task_id, "warm copy", `copies CARGO_HOME from ${d.use.key}@${d.use.commit.slice(0, 12)} before "${plan[g.steps[0]!]!.name}"\n`);
    }
    // The steps' limits, a minute each to copy the source, and two minutes to start the pod and measure its volume. The steps
    // of a parallel run run at the same time: they count as their longest.
    const stepSec = (i: number) => stepCap(c.s, plan[i]!) + 60;
    deadline = g.steps.filter((i) => !par?.includes(i)).reduce((n, i) => n + stepSec(i), 120) + Math.max(0, ...(par ?? []).map(stepSec))
      + (warm ? WARM_PHASES_SEC : 0) + (use ? WARM_COPY_SEC : 0);
    spec = (ctx) => stepPod(ctx, kept.image, runImage(c, run), plan, g, kept, index === 0, t.repo, warm, use);
  } else if (stage === uploadStage(plan)) {
    const key = newPodKey(run.task_id);
    await patchRun(db, run.task_id, { key_hash: hashKey(key) });
    spec = (ctx) => uploadPod(ctx, runImage(c, run), key, run.ran);
  } else return lose(c, run, `The build pod run is at an unknown stage ${stage}`);
  try {
    await createPod(c, run, t, stage, spec, deadline, memory, cpu, runCap);
    c.state.quotaWait.delete(run.task_id);
    await patchRun(db, run.task_id, { create_tries: 0, failing_since: null, retry_at: null });
  } catch (e) {
    if (gcTaken) await releaseGc(db, c.now());
    const now = c.now();
    if (quotaRefused(e)) {
      // The quota is the build budget: wait for room until the task's deadline, without counting a failed create.
      const retry = new Date(now + QUOTA_RETRY_MS).toISOString();
      Object.assign(run, { pod: null, retry_at: retry });
      await patchRun(db, run.task_id, { pod: null, retry_at: retry });
      const wait = `Task ${run.task_id} waits for build pod capacity: the namespace's quota has no room for its next pod`;
      c.state.quotaWait.set(run.task_id, wait);
      c.pending.push(wait);
      c.d.log(`pod launcher: task ${run.task_id}: ${(e as Error).message}`);
      return;
    }
    const tries = run.create_tries + 1;
    const since = run.failing_since ?? new Date(now).toISOString();
    const why = `The next build pod could not be created: ${(e as Error).message}`.slice(0, 300);
    // A create that answered with an error may still have made the pod; with no run naming it, the orphan sweep deletes it.
    Object.assign(run, { pod: null, create_tries: tries, failing_since: since });
    if (tries >= CREATE_TRIES || now - Date.parse(since) > CREATE_GIVE_UP_MS) return lose(c, run, why);
    const retry = new Date(now + Math.min(15_000 * 2 ** (tries - 1), 5 * 60_000)).toISOString();
    await patchRun(db, run.task_id, { pod: null, create_tries: tries, failing_since: since, retry_at: retry });
    run.retry_at = retry;
    c.d.log(`pod launcher: task ${run.task_id}: ${why} (try ${tries}, again at ${retry})`);
  }
}

async function finish(c: EnvCtx, run: Run, failed: string | null): Promise<void> {
  const results = json<TaskResult[]>(run.results, []);
  const kept = keptOf(run.prepared);
  const environment: SandboxEnv | undefined = kept
    ? { image: kept.image, baseImage: kept.image, packages: kept.packages, checkouts: kept.checkouts.map((k) => ({ repo: k.repo, ref: k.ref })) }
    : undefined;
  const summary = failed ?? (results.length ? `${results.length} step${results.length === 1 ? "" : "s"} passed` : "no step ran");
  try {
    await finishTask(c.d.db, c.env.id, run.task_id, { results, summary, ...(failed ? { failed: true } : {}), ...(environment ? { environment } : {}) });
  } catch (e) {
    c.d.log(`pod launcher: task ${run.task_id}: finish: ${(e as Error).message}`);
  }
  await removeRun(c, run);
}

/** Runs build-task and workspace passes until `signal` aborts. Started by the runner; a pass with no kubernetes environment reads one table. */
/** `guard` runs before every Kubernetes call that changes something, and stops it by throwing (src/build/kube-api.ts guardedApi). */
/** Per environment, when its last pass ran and the ages (ms) of its build pods none of whose containers had started then. */
const pendingPods = new Map<string, { at: number; ages: number[] }>();

/** Records the pass's build pods that are Pending with no container (init or main) started yet: read in-process, never stored. */
function notePendingPods(envId: string, runs: readonly Run[], pods: readonly KPod[], nowMs: number): void {
  const byName = new Map(pods.map((p) => [p.metadata.name, p]));
  const ages = runs.flatMap((r) => {
    const p = r.pod ? byName.get(r.pod) : undefined;
    if (!p || p.status?.phase !== "Pending") return [];
    const began = [...(p.status.initContainerStatuses ?? []), ...(p.status.containerStatuses ?? [])].some((c) => c.state?.running || c.state?.terminated);
    return began ? [] : [nowMs - Date.parse(r.pod_created_at ?? r.started_at)];
  });
  pendingPods.set(envId, { at: nowMs, ages });
}

/**
 * The ages (ms) of the build pods this process's launcher last saw Pending with no container started, over its passes within
 * `freshMs` (the held-but-idle check, src/sched/idle.ts); null when no pass ran in that time, as in a process that does not launch.
 */
export function pendingPodAges(nowMs: number, freshMs = 60_000): number[] | null {
  const fresh = [...pendingPods.values()].filter((e) => nowMs - e.at <= freshMs);
  return fresh.length ? fresh.flatMap((e) => e.ages) : null;
}

export function startPodLauncher(db: Db, signal: AbortSignal, log: (line: string) => void, guard?: () => Promise<void>): void {
  const api = inClusterApi();
  const placement = api && {
    getConfigMap: api.getConfigMap,
    patchConfigMap: async (ns: string, name: string, patch: object) => (await guard?.(), await api.patchConfigMap(ns, name, patch)),
  };
  const deps: LauncherDeps = { db, api: api && guard ? guardedApi(api, guard) : api, configMaps: api, placement, caches: api, capacity: api, defaultImage: envVar("IMAGE") ?? null, log };
  const state = new LauncherState();
  const workspaces = new WorkspaceState();
  void runLauncherLoops(signal, log, {
    pods: () => launcherPass(deps, state),
    workspaces: () => workspaceLauncherPass(deps, state, workspaces),
    // So the first workspaces can start warm.
    workspacesAfter: firstWarmRead(state, signal),
  });
}
