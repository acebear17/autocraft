// The workspace half of the pod launcher: one pass every PASS_MS, per kubernetes environment, in a loop of its own beside the
// build-task pass (src/build/launcher.ts runLauncherLoops), so a long build pass never holds up requested workspaces.
//
//   requested  → starting  volume and pod created when a workspace slot is free, item sessions' workspaces first, each group
//                          in the order they were requested (state_at, then id: a resumed parked row queues behind a
//                          workspace requested before it); any other one also leaves free the slots that claims promised
//                          to runs whose workspace is not requested yet (src/build/slot-promises.ts)
//   starting   → seeding   the pod runs and its container is ready; the node is recorded
//   seeding    → ready     `git archive <base_sha>` from AutoCraft's clone streamed into `ws untar`, which commits it
//                          and, when the tree needs its dependencies fetched, records that fetch before ready and starts
//                          it after (freshVolumeFetch). A clone that lacks objects of the commit is repaired once
//                          (src/build/clone-repair.ts, withArchive); objects still missing fail the seed at once.
//   ready      → parked    no call for IDLE_PARK_MS, or at once for a pushing item session whose item has no queued or
//                          running task; no bound remote call queued or leased and no background command running:
//                          checkpoint, pod deleted, volume kept (PARKED_VOLUME_MS, then deleted). With workspace_wait_park, also
//                          an item session's workspace whose run waits on something that does not use it (waitParks).
//   ready      → parked    a requested workspace waits for a slot and this one is idle (src/build/workspace-idle.ts holdsSlot):
//                          as many as wait, less the parks already in flight in that environment (whatever started
//                          them), least recently used first, the same way
//   parked     → requested its bound remote call is queued or leased, or a session asks for it (resumeWorkspace). With
//                          workspace_wait_park, an item session's workspace whose call is only queued waits while the pool has
//                          requests waiting (waitHolds), and comes back when the call is leased. The claim's slot count
//                          counts a parked row this rule resumes as holding a slot (resumePending). The new
//                          pod uses the kept volume, which seeding only checks (never seeds again); without one, seeding
//                          fills a new volume from the base and applies the checkpoint, and when the tree needs its
//                          dependencies fetched (the new volume holds none), records that fetch before ready and starts it
//                          after, so the calls that need them wait for it (freshVolumeFetch). A resume onto a volume whose node
//                          is gone drops the volume and rebuilds, unless the last checkpoint failed.
//   resuming   → parked    a resume that cannot start or seed goes back to parked with its kept volume and checkpoint, up to
//                          RESUME_TRIES times; then it stays parked with the reason in its error.
// A parked volume whose last checkpoint failed holds work no checkpoint has: it is kept past PARKED_VOLUME_MS.
// A review's own workspace ends once its job is gone and not resuming, or, made outside a job, once parked (reviewWorkspaceDone).
// An item session's workspace ends once its session has ended (sessionRelease).
// A workspace that leaves its slot (parked, ended, failed) sends the item core a capacity-freed re-check.
//   any live   → failed    the pod could not start or seed, or passed its time limit; pod and volume deleted
//   ended                  set by whoever is done with it; the pass deletes pod and volume
// While ready, a checkpoint (`git diff --binary` against the base commit) is stored every CHECKPOINT_EVERY_MS. Seeding,
// checkpoints and parking run in the background, at most one per workspace, so a slow exec never holds up the pass.
// Stateless between passes apart from what is in flight: after a restart a `seeding` row seeds again (from an empty tree).
// A ready workspace's seed fetch a launcher that restarted left running is fetched again on its row (adoptLauncherFetches).
// A pod of a resumed workspace has a new name (workspaceName with an incarnation), and so has a volume it rebuilds on.
// A layout-2 workspace (src/build/workspace-layout.ts) first reads its CI gate at the base commit (`prepared`, in the
// background while requested), picks the node whose warm version its target starts from when it starts (`warm`), and
// while seeding also copies in the gate's extra checkouts and sets the checkout's mtimes.
// The pool's size: `workspaceSlots` under capacity `fixed`. Under `cluster`, the workspaces holding a pod plus how many more
// fit on the nodes and in the quota, read from a capacity view read fresh each workspace pass, never older than the pass
// (src/build/launcher.ts sharedCapacity over workspaceReads), with `workspaceSlots` as the ceiling. So that builds and
// workspaces book the same room, the view takes build runs' stored reservations off their nodes and holds the room of the
// build queue's waiting heads, and each loop's pod comes off the other's views while it is created (launcher.ts book). The
// pool stays where it is while one of its pods is Unschedulable. The pass stores it on the environment
// (reported_workspace_slots, read by the claim's slot check through workspaceSlotsOf) and sends a capacity-freed re-check
// when it grows.
import { UPSTREAM_CLONE_TOOL } from "./workspace-tools.ts";
import { spawn } from "node:child_process";
import type { Db } from "../db/index.ts";
import { exec, failReason, fixupDir, GIT_ENV, gitDirEnv, Git, HARDENING } from "../github/git.ts";
import { CloneIncompleteError, repairClone, SourceArchiveError, type RepairFetch } from "./clone-repair.ts";
import { ownerOf, slugOf } from "../owners.ts";
import { loadJobs } from "../data/jobs/index.ts";
import { failStuckCalls, loadEnvPass, loadWorkspaces, loadWorkspacePass, patchWorkspaces, reportWorkspaceSlots, reviewWorkspaceJob } from "../data/build/index.ts";
import type { WorkspacePass } from "../data/build/index.ts";
import { feedbackCapacity, nodeRefusal, poolRoom, type Capacity, type Res } from "./capacity.ts";
import { envSettings, workspaceSlotsOf } from "./envs.ts";
import { KubeError, type KPod, type KPvc, type KubeApi } from "./kube-api.ts";
import { waitsOnVolume } from "./volumes.ts";
import { podPhases, recordPodPhases, SEEDED_PHASE } from "./pod-phases.ts";
import type { CapView, LauncherDeps } from "./launcher.ts";
import { CREATE_TRIES, ciCheckout, LIST_GRACE_MS, PENDING_LIMIT_MS, PULL_LIMIT_MS, PULL_REASONS, quantity, STUCK_MS, type KubeSettings } from "./pods.ts";
import { repoWarmTarget } from "./sizing.ts";
import { RESIZE_HOLD_MS, resizePending, workspaceCpu } from "./workspace-cpu.ts";
import { warmKeyOf } from "./tasks.ts";
import { COPY_MARK_FILE, type WarmTarget, type WarmUse } from "./warm-mount.ts";
import { warmBytes } from "./warm-queue.ts";
import type { WarmStatus } from "./warm-status.ts";
import { chooseWarm, LAYOUT_CI, sha256, warmOf, WARM_CHANGED_DIRS, WARM_CHANGED_FILES, WARM_MTIMES_SH, workspacePreparedOf, workspaceStorageBytes, type WorkspacePrepared, type WorkspaceWarm } from "./workspace-layout.ts";
import { buildPodKept, fetchPodKept, MEMBER_OPT_MARK, MEMBER_OPT_SH, memberOptConfig, workspaceEnvSelector, workspaceName, workspacePodSpec, workspacePvcSpec, workspaceRequest, workspaceSelector, WS_CONTAINER, type WorkspaceCiLayout } from "./workspace-pods.ts";
import { SRC_ROOT } from "./workspace-tool-specs.ts";
import { checkoutRefs, resolveGate } from "../worker/gate.ts";
import { gateConfig } from "./gate-settings.ts";
import { EXT_ARCHIVE_MAX_BYTES, gateStepEnv } from "../worker/environment.ts";
import { CARGO_MARK_FILE, changedFrom, parseLsTree, type CopyMark } from "../worker/warm-copy.ts";
import { launchOrder } from "./launch-order.ts";
import { REPLY_CHANNEL } from "./workspace-relay.ts";
import { CALL_GRACE_MS, describeHeader, endWorkspace, execInWorkspace, execWs, getCheckpoint, getWorkspace, itemSessionOf, limitsOf, LIVE_STATES, moveWorkspace, POD_STATES, RESUME_TRIES, resumeWorkspace, WorkspaceInfraError, type WorkspaceRow, type WorkspaceStateName, type WsCallResult } from "./workspaces.ts";
import { infraOf } from "../github/push-error.ts";
import { effect } from "../db/effects.ts";
import { liveSessions, liveTasks, liveTasksMany } from "../data/task/index.ts";
import { loadOpenTasks, workspaceInUse } from "../data/build/index.ts";
import { readConfig, SETTINGS } from "../data/control/index.ts";
import { workspaceSlotWaiters } from "../data/item/index.ts";
import { itemId, type ItemKey } from "../item/contract.ts";
import { workspaceFreed, workspaceReady } from "./core-events.ts";
import { backgroundRunning, boundCall, callRunning, idleReady, jobKeepsWorkspace, lastActive, resumePending, resumesFor } from "./workspace-idle.ts";
import { syncAgentBuildSlots } from "./agent-build-slots.ts";
import { sourceLimit, SourceTooLargeError, type SourceLimit } from "./source-limit.ts";
import { loadPromisedSlots, sessionEnvs } from "./slot-promises.ts";

export const SEED_LIMIT_MS = 10 * 60_000;
export const IDLE_PARK_MS = 30 * 60_000;
export const CHECKPOINT_EVERY_MS = 10 * 60_000;
/** A parked workspace's volume is deleted after this long; the checkpoint stays, and a resume rebuilds from base plus checkpoint. */
export const PARKED_VOLUME_MS = 60 * 60_000;
/** A parked workspace whose volume is gone ends this long after it parked; the checkpoint stays on the row. */
export const PARKED_END_MS = 24 * 3600_000;
/** A resume onto a kept volume whose pod is still unscheduled after this long asks whether the volume's node is gone. */
export const RESUME_PENDING_MS = 3 * 60_000;
/** A node not ready for this long counts as gone, with the volumes it holds. */
export const NODE_LOST_MS = 5 * 60_000;
/** How often seeding checks a kept volume again after an unclear answer. */
const KEPT_RETRY_MS = 10_000;
/** The longest a workspace takes from requested (or parked) to ready before the launcher fails it; a minute more covers its pass interval. */
export const READY_LIMIT_MS = PENDING_LIMIT_MS + SEED_LIMIT_MS + 60_000;
/**
 * A wait for a workspace to be ready that its wake ends (the workspace leaving its start, src/data/build/workspaces.ts
 * moveWorkspaces) reads the row again this long after the last read, for a wake that was missed.
 */
export const READY_FALLBACK_MS = 60_000;
/** While the bound remote call is leased, the idle time is counted from at most this long ago, so it parks only after the lease ends. */
const LEASE_TOUCH_MS = 60_000;
/** A bound call back in the queue (its Task Runner was lost) gets a fresh checkpoint for the next session's prompt, tried this often. */
const REQUEUE_CHECKPOINT_MS = 60_000;
export const MAX_CHECKPOINT_BYTES = 5 * 1024 ** 2;
const CREATE_BACKOFF_MS = 60_000;
const CHECKPOINT_FILE = "/work/.ws/checkpoint.diff";
const RESUME_FILE = "/work/.ws/resume.diff";
/** Reads of a layout-2 workspace's CI gate before it fails, and the wait between them. */
export const PREPARE_TRIES = 3;
export const PREPARE_RETRY_MS = 30_000;
/** A pod pinned to a warm node that the scheduler cannot place there for this long starts again on another warm node, or cold on any node. */
export const WARM_PLACE_MS = 3 * 60_000;
/**
 * WARM_PLACE_MS when the scheduler says the warm node lacks the CPU or memory requested: workspaces never preempt (their
 * `craft` class does not, and under `cluster-default` they run at the cluster's default priority), so a full node rarely frees up soon.
 */
export const WARM_FULL_MS = 30_000;
/** How long a warm node the scheduler found without the CPU or memory requested is passed over for new warm starts. */
export const WARM_FULL_MARK_MS = 5 * 60_000;
/** Warm nodes a start tries before it goes cold: each takes WARM_PLACE_MS of the READY_LIMIT_MS a session waits. */
export const WARM_NODE_TRIES = 3;
/**
 * The script that writes the workspace's diff against the commit in `$1` to `/work/.ws/<name>.diff`, with its own index copy and
 * temporary files per name. `flags` go before the commit. The diff is cut one byte past the cap, so an oversized one shows as such;
 * head stopping early makes git's status 141. It works on a copy of the index, so the session's index and its lock are never touched.
 * The copy keeps the index's mtime (cp -p): git re-reads a file whose mtime is not older than the index, so an edit of the same size
 * made in the second the index was written still shows, which a copy with a new mtime would hide.
 */
export const diffScript = (name: string, flags = ""): string => `set -e
GIT_INDEX_FILE=/work/.ws/${name}.index
export GIT_INDEX_FILE
rm -f "$GIT_INDEX_FILE" "$GIT_INDEX_FILE.lock"
cp -p .git/index "$GIT_INDEX_FILE" 2>/dev/null || :
git add -A -N
{ git diff --binary --no-ext-diff --no-textconv${flags ? ` ${flags}` : ""} "$1"; echo $? >/work/.ws/${name}.rc; } | head -c ${MAX_CHECKPOINT_BYTES + 1} >/work/.ws/${name}.tmp
rc=$(cat /work/.ws/${name}.rc)
[ "$rc" = 0 ] || [ "$(wc -c </work/.ws/${name}.tmp)" -gt ${MAX_CHECKPOINT_BYTES} ] || exit "$rc"
mv /work/.ws/${name}.tmp /work/.ws/${name}.diff`;
const CHECKPOINT_SH = diffScript("checkpoint");

/**
 * What is in flight between passes. One state is shared by every environment's pass: each per-workspace entry swept at the end
 * of a pass carries the environment it belongs to, so a pass drops only its own environment's entries (sweepOwn), also when the
 * pass fails; the entries of an environment that gets no pass (deleted, or a warm writer) are dropped by workspacePass (sweepUnpassed).
 * `parking` is not swept by sweepOwn: park() removes its own entry when it ends, on every way out, so no sweep drops it.
 */
export class WorkspaceState {
  busy = new Map<number, Promise<void>>();
  /** Since when each workspace's pod has been in phase Unknown, and its environment. */
  unknownSince = new Map<number, { since: number; env: string }>();
  /** When each workspace's last checkpoint was tried, so a failing one is retried on the same schedule, not every pass; and its environment. */
  checkpointTried = new Map<number, { at: number; env: string }>();
  backoff = new Map<string, number>();
  counts = new Map<string, string>();
  /** Failed reads of each requested workspace's CI gate: how many, when the next may start, and its environment. */
  prepareTries = new Map<number, { tries: number; next: number; env: string }>();
  /** Seeds of each seeding workspace that failed in a way that passes (seedPasses): how many, when the next may start, and its environment. */
  seedTries = new Map<number, { tries: number; next: number; env: string }>();
  /** The parked workspaces with resumes left whose bound call was gone when the launcher saw them, and their environment: it sent the capacity re-check for each once per bound call (remote_call_id). */
  parkedFree = new Map<number, { env: string; call: WorkspaceRow["remote_call_id"] }>();
  /**
   * Every park in flight, whatever started it (a yield, a wait park, a session release, the idle time), with its workspace's
   * environment. Set and cleared by park() itself, so a checkpoint or seed that runs on the same workspace later is not counted.
   */
  parking = new Map<number, { env: string }>();
  /** Per workspace, the pod resize the kubelet reported it cannot apply now that the log already has, and its environment. */
  resizeNoted = new Map<number, { pending: string; env: string }>();
  /** Per workspace, the last failure of lowering its CPU request that the log has, and its environment. */
  lowerFailed = new Map<number, { why: string; env: string }>();
  /** Why the nodes could not be read for the warm choice, logged when it changes. */
  nodesError: string | null = null;
  /**
   * Warm nodes a pinned workspace pod found without the CPU or memory it requests, until when (WARM_FULL_MARK_MS). The runner
   * reads only its own namespace's pods, so the scheduler's answer is the one view of the room other namespaces' pods take.
   */
  fullUntil = new Map<string, number>();
  /** The nodes' warm status, shared with the build-task launcher (its pass refreshes it; the workspace loop copies it in before each pass); null: no workspace starts warm. */
  warm: WarmStatus | null = null;
  /**
   * This pass's capacity view for an environment's settings, read fresh for the pass (src/build/launcher.ts sharedCapacity over
   * workspaceReads), with build runs and held queue heads taken off; null: every pool runs its fixed slots.
   */
  capacity: ((s: KubeSettings) => Promise<CapView | null>) | null = null;
  /** Takes a pod about to be created off the build pass's views (src/build/launcher.ts book); the returned call ends that, once the create returned. */
  book: ((ns: string, node: string, request: Res) => () => void) | null = null;
  /** Per environment, why its capacity view could not be read, logged when it changes. */
  capacityError = new Map<string, string>();
  /** Resolves when nothing runs in the background (tests). */
  async idle(): Promise<void> {
    while (this.busy.size) await Promise.allSettled([...this.busy.values()]);
  }
}

/**
 * Fails the calls still marked running more than CALL_GRACE_MS past their deadline (their time limit plus CALL_GRACE_MS): the
 * process that ran them died (a runner or dashboard pod replaced mid-call), so nothing will settle them. A claimed tool call's
 * deadline is its claim's until its exec starts (WAIT_LIMIT and CALL_GRACE_MS); rows without a deadline are left alone. The
 * margin is longer than the relay's wait between polls, so a live relay settles its own call first (failStuckCalls). Each row
 * failed gets a REPLY_CHANNEL notice, so a waiter still listening reads it at once. Returns the ids failed.
 */
export async function sweepStuckCalls(db: Db, now: number): Promise<number[]> {
  const failed = await failStuckCalls(db, new Date(now).toISOString(), CALL_GRACE_MS);
  for (const id of failed) await db.notify(REPLY_CHANNEL, String(id));
  return failed;
}

type EnvRow = { id: string; enabled: boolean; settings: unknown; reportedWorkspaceSlots: number | null };
/** `ended`: the item session the workspace belongs to has ended; `idle`: it is a pushing session whose `item` has no live task. */
type Release = { kind: "ended" } | { kind: "idle"; item: ItemKey };
/**
 * What a pass reads to park an item session's workspace while its run waits (workspace_wait_park): the grace and the condition,
 * whether the pool has requests waiting (`requested` rows, or items waiting for a workspace slot), and per item whose session
 * holds an idle ready workspace its open gate build tasks: when the first was queued, and whether one is still queued.
 */
type WaitPark = { graceMs: number; when: "pool" | "pool-or-long"; pressure: boolean; items: Map<number, ItemKey>; gate: Map<string, { since: number; queued: boolean }> };
type Ctx = { d: LauncherDeps; state: WorkspaceState; api: KubeApi; env: EnvRow; s: KubeSettings; now: () => number; pass: WorkspacePass; release: Map<number, Release>; waitPark: WaitPark | null;
  /** The environment is the one item sessions run in, whose slots the item core promises to claimed runs (src/build/slot-promises.ts). */
  promises: boolean;
  /** The pass's unusableNodes, once read. */
  unusable: Promise<ReadonlyMap<string, string>> | null };

const clean = (s: string | undefined): string => (s ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 300);
const errText = (e: unknown): string => clean(e instanceof Error ? e.message : String(e));

export async function workspacePass(d: LauncherDeps, state: WorkspaceState): Promise<void> {
  try {
    // Loaded here: the session module imports this one.
    const { sweepSessions } = await import("./workspace-session.ts");
    await sweepSessions(d.db, d.log);
  } catch (e) {
    d.log(`workspace launcher: session sweep: ${(e as Error).stack ?? e}`);
  }
  try {
    await sweepStuckCalls(d.db, (d.now ?? Date.now)());
  } catch (e) {
    d.log(`workspace launcher: call sweep: ${(e as Error).stack ?? e}`);
  }
  const api = d.api;
  if (!api) return;
  const envs = (await loadEnvPass(d.db, "workspace")).envs;
  const session = sessionEnvs(envs);
  const sessionEnv = session.length === 1 ? session[0]!.id : null;
  const passed = new Set<string>();
  for (const env of envs) {
    const s = envSettings(env);
    if (s.warmWriter) continue;
    passed.add(env.id);
    const c: Ctx = { d, state, api, env, s, now: d.now ?? Date.now, pass: { rows: [], calls: new Map(), bound: new Map(), queuedSince: new Map() }, release: new Map(), waitPark: null, promises: env.id === sessionEnv, unusable: null };
    try {
      await envPass(c);
    } catch (e) {
      d.log(`workspace launcher: ${env.id}: ${(e as Error).stack ?? e}`);
      // The pass stopped before its own sweep: run it, or this environment's entries stay while only its pass drops them.
      try {
        sweepOwn(c, await liveRows(c));
      } catch (e2) {
        d.log(`workspace launcher: ${env.id}: sweep: ${(e2 as Error).stack ?? e2}`);
      }
    }
  }
  sweepUnpassed(state, passed);
}

const liveRows = async (c: Ctx): Promise<WorkspaceRow[]> =>
  [...(await loadWorkspaces(c.d.db, { env: c.env.id, states: LIVE_STATES })).values()].sort((a, b) => a.id - b.id);

/** Patches a row only while columns of it still hold what the pass read. */
async function patchIf(c: Ctx, w: WorkspaceRow, whereState: WorkspaceStateName[], where: Partial<Pick<WorkspaceRow, "pvc" | "pod" | "checkpoint_error">>, set: Partial<Omit<WorkspaceRow, "id">>): Promise<boolean> {
  return await patchWorkspaces(c.d.db, [{ id: w.id, whereState, where, set }]) > 0;
}

async function envPass(c: Ctx): Promise<void> {
  const { api, s } = c;
  const ns = s.namespace;
  const [pods, pvcs] = await Promise.all([api.listPods(ns, workspaceEnvSelector(c.env.id)), api.listPvcs(ns, workspaceEnvSelector(c.env.id))]);
  // The agent build share: slots whose build pod ended or never came go back.
  await syncAgentBuildSlots(c.d.db, c.env.id, pods, c.now()).catch((e: unknown) => c.d.log(`workspace launcher: ${c.env.id}: agent build slots: ${errText(e)}`));
  c.pass = await loadWorkspacePass(c.d.db, c.env.id, c.now());
  markFull(c, pods);
  c.release = await sessionRelease(c);
  c.waitPark = await waitParkOf(c);
  for (const w of c.pass.rows) if (!c.state.busy.has(w.id)) await advance(c, w, pods, pvcs);
  // A parked workspace with resumes left and no live call: the claim counted it while a call was bound (src/item/facts.ts
  // resumingParked), and the call was withdrawn or expired since, which no event tells. The items the claim refused check again, once per row
  // and bound call: noted with the row's remote_call_id, so a call bound after the note sends its own re-check.
  const lapsed: WorkspaceRow[] = [];
  for (const w of c.pass.rows) {
    if (w.state === "parked" && w.resume_tries < RESUME_TRIES && !resumesOf(c, w)) {
      // A call bound since the row was noted (remote_call_id moved on) lapsed too, whether or not a pass saw it live.
      const noted = c.state.parkedFree.get(w.id);
      if (!noted || noted.call !== w.remote_call_id) lapsed.push(w);
    } else c.state.parkedFree.delete(w.id);
  }
  for (const w of lapsed) c.state.parkedFree.set(w.id, { env: c.env.id, call: w.remote_call_id });
  if (lapsed.length) await workspaceFreed(c.d.db);
  for (const w of c.pass.rows) if (w.state === "ready" && !c.state.busy.has(w.id)) await cpuPass(c, w, pods);
  // The seed fetches a launcher that restarted left running, on this machine or another: fetched again on the same rows.
  const adopt = c.pass.rows.filter((w) => w.state === "ready" && !c.state.busy.has(w.id)).map((w) => w.id);
  if (adopt.length) {
    await (await import("./workspace-fetch.ts")).adoptLauncherFetches(c.d.db, api, adopt, { now: c.now, defaultImage: c.d.defaultImage, log: (line) => c.d.log(`workspace launcher: ${line} after its takeover`), fail: (id, e) => c.d.log(`workspace launcher: ${c.env.id}: workspace ${id}: seed fetch takeover: ${errText(e)}`) })
      .catch((e: unknown) => c.d.log(`workspace launcher: ${c.env.id}: seed fetch takeover: ${errText(e)}`));
  }

  const back = c.state.backoff.get(c.env.id);
  // The pool's size under cluster capacity; null: the fixed workspaceSlots.
  let live: number | null = null;
  if (c.env.enabled) {
    const rows = await liveRows(c);
    let active = rows.filter((w) => POD_STATES.includes(w.state as WorkspaceStateName)).length;
    const pool = await clusterPool(c, rows, pods);
    if (pool) live = poolRoom(s.workspaceSlots, active, pool.cap, pool.request, pool.stalled);
    const size = live ?? s.workspaceSlots;
    const order = launchOrder(rows, (w) => w.state_at, c.waitPark ? (w) => boundCall(c.pass, w) : null, (w) => itemSessionOf(w) !== null);
    // The requested workspaces left without a slot, a CI layout whose gate is still unread included: it starts once one is free.
    let waiting = 0;
    // The item sessions' requested workspaces this pass leaves requested, which keep their slots from the other rows.
    let sessionLeft = 0;
    // The slots the other rows may not take: those claims promised to runs whose workspace is not requested yet, and sessionLeft.
    // Read once, at the first other row while a slot is free, after every item session's row had its turn.
    let held: number | null = null;
    if (!(back && back > c.now())) for (const w of order) {
      if (w.state !== "requested") continue;
      const session = itemSessionOf(w) !== null;
      if (!session && held === null && active < size) held = sessionLeft + (c.promises ? await loadPromisedSlots(c.d.db, rows.filter((r) => r.state === "requested" || POD_STATES.includes(r.state as WorkspaceStateName))) : 0);
      if (active + (session ? 0 : held ?? 0) >= size) {
        waiting++;
        continue;
      }
      if (c.state.busy.has(w.id)) {
        if (session) sessionLeft++;
        continue;
      }
      if (w.layout === LAYOUT_CI && w.prepared === null) {
        if ((c.state.prepareTries.get(w.id)?.next ?? 0) <= c.now()) background(c, w.id, () => prepare(c, w.id));
        if (session) sessionLeft++;
        continue;
      }
      const started = await start(c, w, pool && placeIn(c, pool));
      // No room: a build claim took it since the pool was sized.
      if (started === null) {
        waiting++;
        continue;
      }
      if (!started) break;
      active++;
    }
    if (waiting) await yieldSlots(c, rows, waiting);
  }
  if (live !== c.env.reportedWorkspaceSlots) await reportWorkspaceSlots(c.d.db, c.env.id, live);
  // A pool that grew: claims waiting for a workspace slot check again at once.
  if ((live ?? s.workspaceSlots) > workspaceSlotsOf(c.env)) await workspaceFreed(c.d.db);

  // Pods and volumes no live row owns: ended and failed workspaces, a parked one's old pod, a create that failed late, and
  // fetch and build pods whose workspace is no longer ready on the pod they were made for, fetch pods that outlived any fetch,
  // and build pods that ended.
  const owned = await liveRows(c);
  const podNames = new Set(owned.filter((w) => POD_STATES.includes(w.state as WorkspaceStateName)).map((w) => w.pod));
  const pvcNames = new Set(owned.map((w) => w.pvc));
  const kept = (p: KPod): boolean => podNames.has(p.metadata.name) || fetchPodKept(p, owned, c.now()) || buildPodKept(p, owned);
  for (const p of pods) if (!kept(p) && !p.metadata.deletionTimestamp) await api.deletePod(ns, p.metadata.name).catch((e: Error) => c.d.log(`workspace launcher: delete pod ${p.metadata.name}: ${e.message}`));
  for (const v of pvcs) if (!pvcNames.has(v.metadata.name)) await api.deletePvc(ns, v.metadata.name).catch((e: Error) => c.d.log(`workspace launcher: delete volume ${v.metadata.name}: ${e.message}`));
  sweepOwn(c, owned);

  const n = (st: string) => owned.filter((w) => w.state === st).length;
  const sizeText = live === null ? `${s.workspaceSlots}` : `${live} (cluster room, at most ${s.workspaceSlots})`;
  const line = `${n("starting") + n("seeding") + n("ready")}/${sizeText} running (${n("ready")} ready), ${n("parked")} parked, ${n("requested")} waiting`;
  if (c.state.counts.get(c.env.id) !== line) {
    c.state.counts.set(c.env.id, line);
    c.d.log(`workspace launcher: ${c.env.id}: workspaces ${line}`);
  }
}

/**
 * Under capacity `cluster`, this pass's capacity view (its free room, with build runs and held queue heads taken off), one
 * workspace pod's request, and whether one of the pool's pods sits Unschedulable. A pod pinned to one node (a resume onto its
 * kept volume, a warm copy from its node) is left out of that: no room there says nothing of the others. Null under `fixed`,
 * or when the view cannot be read (logged when the reason changes): the pool then runs its fixed slots.
 */
async function clusterPool(c: Ctx, rows: readonly WorkspaceRow[], pods: readonly KPod[]): Promise<{ cap: Capacity; request: Res; stalled: boolean } | null> {
  if (c.s.capacity !== "cluster" || !c.state.capacity) return null;
  let why: string | null;
  let view: CapView | null = null;
  try {
    view = await c.state.capacity(c.s);
    why = !view ? "no node and quota reads" : "error" in view ? view.error : null;
  } catch (e) {
    why = errText(e);
  }
  const before = c.state.capacityError.get(c.env.id) ?? null;
  if (why !== before) c.d.log(`workspace launcher: ${c.env.id}: ${why === null ? "cluster capacity can be read again; the pool is sized to what fits" : `cluster capacity could not be read, so the pool runs its fixed ${c.s.workspaceSlots} slots: ${why}`}`);
  if (why === null) c.state.capacityError.delete(c.env.id);
  else c.state.capacityError.set(c.env.id, why);
  if (why !== null || !view || "error" in view) return null;
  const pinned = (w: WorkspaceRow): boolean => (w.volume_fresh === 0 && w.node !== null) || (w.volume_fresh === 1 && !!warmOf(w)?.use);
  const held = new Set(rows.filter((w) => POD_STATES.includes(w.state as WorkspaceStateName) && !pinned(w)).map((w) => w.pod));
  const stalled = pods.some((p) => held.has(p.metadata.name) && feedbackCapacity(null, p).stop);
  return { cap: view.cap, request: workspaceRequest(c.s), stalled };
}

/**
 * Takes a workspace pod's room off its pool's view and books it against the build pass's views (state.book), once start
 * knows the node the pod is pinned to (`pin`: its kept volume's, or the node of the warm version it copies), before the
 * create: so an environment that shares the view later in the pass, and a build claim made beside it, see the pod on the node
 * it goes to. A pinned pod goes to its node whatever room that has, once the pool has room for a pod; any other pod takes the
 * node with the most room. Null when there is no room. The returned call ends the booking once the create returned, and
 * gives the room back to the view when the create failed.
 */
function placeIn(c: Ctx, pool: { cap: Capacity; request: Res }): Place {
  return (pin) => {
    let node: string | null = null;
    if (pin === null) node = pool.cap.take(pool.request);
    else if (pool.cap.fit(pool.request) !== null) {
      pool.cap.book(pool.request, pin, true);
      node = pin;
    }
    if (node === null) return null;
    const created = c.state.book?.(c.s.namespace, node, pool.request);
    return (failed) => {
      created?.();
      if (failed) pool.cap.release(pool.request, node);
    };
  };
}

/**
 * Drops the per-workspace entries of this pass's environment whose workspace is no longer live. The state is shared by every
 * environment's pass, and a workspace never moves between environments: each pass takes back only its own environment's entries.
 */
function sweepOwn(c: Ctx, owned: readonly WorkspaceRow[]): void {
  const live = new Set(owned.map((w) => w.id));
  const { state } = c;
  for (const m of [state.unknownSince, state.checkpointTried, state.prepareTries, state.seedTries, state.resizeNoted, state.lowerFailed, state.parkedFree]) {
    for (const [id, t] of m) if (t.env === c.env.id && !live.has(id)) m.delete(id);
  }
}

/** Drops the per-workspace entries of the environments that got no pass this round (deleted, or a warm writer): no pass of theirs will sweep them. */
function sweepUnpassed(state: WorkspaceState, passed: ReadonlySet<string>): void {
  for (const m of [state.unknownSince, state.checkpointTried, state.prepareTries, state.seedTries, state.resizeNoted, state.lowerFailed, state.parkedFree]) {
    for (const [id, t] of m) if (!passed.has(t.env)) m.delete(id);
  }
}

/**
 * The item-session workspaces this pass lets go of before their idle time. A pushing session keeps its tree for its item's next
 * pushing task, but its pod holds a slot only while the item has a queued or running task: done, failed, held, closed or merged,
 * it parks (the next task resumes it). A workspace whose session ended (or is gone) ends.
 */
async function sessionRelease(c: Ctx): Promise<Map<number, Release>> {
  const out = new Map<number, Release>();
  const owned = c.pass.rows.flatMap((w) => {
    const session = itemSessionOf(w);
    return session === null ? [] : [{ w, session }];
  });
  if (!owned.length) return out;
  const live = new Map((await liveSessions(c.d.db)).map((s) => [s.id, s]));
  const pushing = new Map<number, ItemKey>();
  for (const { w, session } of owned) {
    const s = live.get(session);
    if (!s) out.set(w.id, { kind: "ended" });
    else if (s.form === "push" && w.state === "ready") pushing.set(w.id, s.item);
  }
  if (pushing.size) {
    const tasks = await liveTasksMany(c.d.db, [...pushing.values()]);
    for (const [id, item] of pushing) if (!tasks.get(`${item.repo}#${item.number}`)?.length) out.set(id, { kind: "idle", item });
  }
  return out;
}

/**
 * Parks idle ready workspaces (workspace-idle.ts) for the `waiting` requested ones that found no free slot, least recently used
 * first, less the parks already in flight in this environment, whatever started them (a yield, a wait park, a session release,
 * the idle time): each frees a slot once it parks. Each park checks again, after its checkpoint, that the workspace is still idle:
 * one that got a call or a running task meanwhile keeps its pod. Its capacity-freed re-check lets the next pass start a waiting one.
 */
async function yieldSlots(c: Ctx, rows: readonly WorkspaceRow[], waiting: number): Promise<void> {
  // Ready by the rows read after this pass's moves, not only by the pass's own read.
  const ready = new Set(rows.filter((w) => w.state === "ready").map((w) => w.id));
  // A park whose row has left `ready` has already freed its slot, so it no longer counts.
  const need = waiting - [...c.state.parking].filter(([id, p]) => p.env === c.env.id && ready.has(id)).length;
  if (need <= 0) return;
  const idle = await idleReady(c.d.db, c.env.id, c.now(), c.pass);
  const take = c.pass.rows.filter((w) => ready.has(w.id) && idle.has(w.id) && !c.state.busy.has(w.id)).sort((a, b) => lastActive(a) - lastActive(b)).slice(0, need);
  for (const w of take) {
    background(c, w.id, () => park(c, w.id, "another workspace waits for its slot", async () => (await idleReady(c.d.db, c.env.id, c.now())).has(w.id)));
  }
}

/** The gate's build steps on a build pod (src/task/build-check.ts), loaded here: that module reaches this one through its imports. */
const gateSteps = async (): Promise<Set<string>> => {
  const g = await import("../task/build-check.ts");
  return new Set([g.LINT_STEP, g.LICENCES_STEP, g.BUILD_CHECK_STEP]);
};

/** The pass's WaitPark, or null while workspace_wait_park is off. */
async function waitParkOf(c: Ctx): Promise<WaitPark | null> {
  const db = c.d.db;
  const cfg = await readConfig(db, [SETTINGS.workspaceWaitPark.name, SETTINGS.workspaceWaitParkGraceSec.name, SETTINGS.workspaceWaitParkWhen.name]);
  if (!cfg.workspaceWaitPark) return null;
  const graceMs = cfg.workspaceWaitParkGraceSec * 1000;
  const pressure = c.pass.rows.some((w) => w.state === "requested") || await workspaceSlotWaiters(db) > 0;
  const now = c.now();
  // Only an idle ready workspace with no bound call can be in a gate wait; a parked one is held only by its queued call.
  const idle = c.pass.rows.filter((w) => w.state === "ready" && itemSessionOf(w) !== null && !c.pass.bound.has(w.id) && now - lastCallOf(w) >= graceMs);
  const items = new Map<number, ItemKey>();
  const gate = new Map<string, { since: number; queued: boolean }>();
  if (idle.length) {
    const sessions = new Map((await liveSessions(db)).map((s) => [s.id, s.item]));
    for (const w of idle) {
      const item = sessions.get(itemSessionOf(w)!);
      if (item) items.set(w.id, item);
    }
    if (items.size) {
      const steps = await gateSteps();
      for (const [key, tasks] of await loadOpenTasks(db, [...items.values()])) {
        const open = tasks.filter((t) => steps.has(t.step));
        if (open.length) gate.set(key, { since: Math.min(...open.map((t) => Date.parse(t.queuedAt))), queued: open.some((t) => t.state === "queued") });
      }
    }
  }
  return { graceMs, when: cfg.workspaceWaitParkWhen, pressure, items, gate };
}

/** When the workspace was last used: its last call, or its arrival at ready. */
const lastCallOf = (w: WorkspaceRow): number => Math.max(Date.parse(w.state_at), w.last_call_at ? Date.parse(w.last_call_at) : 0);

/**
 * Why a ready item session's workspace parks now while its task run waits on something that does not use it, or null. The wait is
 * a gate build task on a build pod (open since `grace` or longer), or the session's model call queued for `grace` or longer with no
 * Task Runner taking it. It parks while the pool has requests waiting, or, with `pool-or-long`, when the wait is known to be long (a
 * gate build task still queued). Never while a bound call is leased (its session's tool calls run here), a call runs in the pod, a
 * background command may still run, or within `grace` of the workspace's last call.
 */
function waitParks(c: Ctx, w: WorkspaceRow, now: number, bound: "queued" | "leased" | null): string | null {
  const wp = c.waitPark;
  if (!wp || itemSessionOf(w) === null || bound === "leased" || now - lastCallOf(w) < wp.graceMs) return null;
  if (callRunning(c.pass, w.id, now) || backgroundRunning(c.pass, w, now)) return null;
  const pool = "the workspace pool has requests waiting";
  if (bound === "queued") {
    const since = c.pass.queuedSince.get(w.id);
    if (since === undefined || !Number.isFinite(since) || now - since < wp.graceMs || !wp.pressure) return null;
    return `its model call has waited ${Math.round((now - since) / 1000)} s for a Task Runner and ${pool}`;
  }
  const item = wp.items.get(w.id);
  const gate = item ? wp.gate.get(itemId(item)) : undefined;
  if (!gate || now - gate.since < wp.graceMs) return null;
  if (wp.pressure) return `its run waits for a gate build task and ${pool}`;
  if (wp.when === "pool-or-long" && gate.queued) return "its run waits for a gate build task that is still queued";
  return null;
}

/** The re-check for a workspace that left its slot; nothing for one that held none (requested, parked). */
async function freed(c: Ctx, from: string): Promise<void> {
  if (POD_STATES.includes(from as WorkspaceStateName)) await workspaceFreed(c.d.db);
}

/** Runs `f` in the background as the workspace's one step in flight. */
function background(c: Ctx, id: number, f: () => Promise<void>): void {
  const p = (async () => {
    try {
      await f();
    } catch (e) {
      c.d.log(`workspace launcher: workspace ${id}: ${(e as Error).stack ?? e}`);
    } finally {
      c.state.busy.delete(id);
    }
  })();
  c.state.busy.set(id, p);
}

/** `kind` capacity: the pod found no room (never scheduled, or its create refused by the namespace's quota), which a fix session does not count as a failed start. */
async function fail(c: Ctx, w: WorkspaceRow, reason: string, kind: "capacity" | null = null): Promise<void> {
  if (!await moveWorkspace(c.d.db, w.id, [w.state as WorkspaceStateName], "failed", { error: reason.slice(0, 300), fail_kind: kind }, c.now())) return;
  c.d.log(`workspace launcher: workspace ${w.id} failed: ${reason}`);
  if (w.pod) await c.api.deletePod(c.s.namespace, w.pod).catch(() => {});
  if (w.pvc) await c.api.deletePvc(c.s.namespace, w.pvc).catch(() => {});
  await freed(c, w.state);
}

/**
 * A workspace that could not start or seed. One that is resuming (it was ready before) goes back to parked with its kept
 * volume and its checkpoint, counting the try: the launcher resumes it again while its call is live, up to RESUME_TRIES.
 * Any other fails. A volume made for this start holds nothing the checkpoint lacks and is deleted.
 */
async function giveUp(c: Ctx, w: WorkspaceRow, reason: string, kind: "capacity" | null = null): Promise<void> {
  if (!w.base_commit) return fail(c, w, reason, kind);
  const tries = w.resume_tries + 1;
  const keep = w.pvc !== null && w.volume_fresh === 0;
  const what = `${keep ? "its volume" : ""}${keep && w.checkpoint_at ? " and " : ""}${w.checkpoint_at ? "its checkpoint" : ""}` || "nothing to rebuild from";
  const error = `${reason}${tries >= RESUME_TRIES ? `; resuming failed ${tries} times, so it stays parked with ${what}` : ` (resume try ${tries} of ${RESUME_TRIES})`}`;
  if (!await moveWorkspace(c.d.db, w.id, [w.state as WorkspaceStateName], "parked", { pod: null, pvc: keep ? w.pvc : null, node: keep ? w.node : null, volume_fresh: 0, resume_tries: tries, error: error.slice(0, 300) }, c.now())) return;
  c.d.log(`workspace launcher: workspace ${w.id} back to parked: ${error}`);
  if (w.pod) await c.api.deletePod(c.s.namespace, w.pod).catch(() => {});
  if (!keep && w.pvc) await c.api.deletePvc(c.s.namespace, w.pvc).catch(() => {});
  await freed(c, w.state);
}

type Images = { appImage: string; toolchainImage: string };

/**
 * The images a workspace pod of a repo whose toolchain is `toolchain` (src/build/toolchain-choice.ts) needs, or why the
 * environment cannot start one. `defaultImage`: the runner's own (AUTOCRAFT_IMAGE).
 */
export function workspaceImages(s: KubeSettings, defaultImage: string | null, toolchain: string): Images | string {
  const appImage = s.image ?? defaultImage;
  const toolchainImage = s.toolchainImages[toolchain];
  if (!appImage) return "No AutoCraft image is known for workspace pods: set AUTOCRAFT_IMAGE on the runner or the environment's image";
  if (!toolchainImage) return `The environment has no ${toolchain} toolchain image for workspace pods`;
  return { appImage, toolchainImage };
}
/** The images of the toolchain the workspace was made with: a resume runs the toolchain its volume was seeded in. */
const imagesOf = (c: Ctx, w: Pick<WorkspaceRow, "toolchain">): Images | string => workspaceImages(c.s, c.d.defaultImage, w.toolchain);

/**
 * Takes a pod's room before its create, given the node the pod is pinned to (null: none); null when there is no room. The
 * returned call is made once the create returned, `failed` when it failed.
 */
type Place = (pin: string | null) => ((failed: boolean) => void) | null;

/**
 * Starts a requested workspace, its room taken through `place` when given. False when the environment should wait before the
 * next create; null when `place` found no room, and the workspace stays requested.
 */
async function start(c: Ctx, w: WorkspaceRow, place: Place | null): Promise<boolean | null> {
  const images = imagesOf(c, w);
  if (typeof images === "string") {
    await giveUp(c, w, images);
    return true;
  }
  // A workspace that was ready before (it has a base commit) is resuming: its pod gets a new name, and so does a volume it rebuilds on.
  const name = workspaceName(w.id, w.base_commit ? c.now().toString(36) : undefined);
  const pvc = w.pvc ?? name;
  const fresh = w.pvc ? 0 : 1;
  let ci: Partial<Pick<WorkspaceRow, "warm" | "warm_commit">> = {};
  const warm = w.layout === LAYOUT_CI ? await planWarm(c, w, fresh === 1, images.toolchainImage) : null;
  // The node the pod is pinned to: its kept volume's (a resume), or the node of the warm version a fresh volume copies.
  const end = place?.(fresh ? warm?.use?.node ?? null : w.node);
  if (end === null) return null;
  if (warm) {
    const full = warm.use && !warm.use.cargoOnly ? warm.use : null;
    ci = { warm: JSON.stringify(warm), warm_commit: fresh ? full?.commit ?? null : w.warm_commit };
    const crates = warm.use?.cargoOnly ? `; copies CARGO_HOME from ${warm.use.key}@${warm.use.commit.slice(0, 12)} on ${warm.use.node}` : "";
    c.d.log(`workspace launcher: workspace ${w.id}: ${full ? `starts warm from ${full.key}@${full.commit.slice(0, 12)} on ${full.node} (${full.target})` : warm.why ? `starts cold: ${warm.why}${crates}` : "keeps its volume's target"}`);
  }
  let created: boolean | undefined;
  try {
    if (!await moveWorkspace(c.d.db, w.id, ["requested"], "starting", { pod: name, pvc, volume_fresh: fresh, create_tries: 0, error: null, ...ci }, c.now())) return true;
    created = await create(c, { ...w, state: "starting", pod: name, pvc, volume_fresh: fresh, create_tries: 0, ...ci }, images);
    return created;
  } finally {
    end?.(created === false);
  }
}

// ---- layout 2 ------------------------------------------------------------------------

const parse = <T>(s: string | null): T | null => {
  try {
    return s ? (JSON.parse(s) as T) : null;
  } catch {
    return null;
  }
};
const preparedOf = (w: Pick<WorkspaceRow, "prepared">): WorkspacePrepared | null => workspacePreparedOf(w.prepared);

/** The pod-spec part of a layout-2 row; null for layout 1, or before its gate was read. */
export function ciLayoutOf(w: WorkspaceRow): WorkspaceCiLayout | null {
  const checkout = ciCheckout(w.repo);
  const prepared = preparedOf(w);
  if (w.layout !== LAYOUT_CI || !checkout || !prepared) return null;
  return { checkout, prepared, copy: warmOf(w)?.use ?? null };
}

/**
 * Reads a requested layout-2 workspace's CI gate at its base commit, as a build's source pod does, and the sha256 of the
 * base commit's Cargo.lock from AutoCraft's clone. A failed read is tried again after PREPARE_RETRY_MS, PREPARE_TRIES times.
 */
async function prepare(c: Ctx, id: number): Promise<void> {
  const { db } = c.d;
  const w = await getWorkspace(db, id);
  if (!w || w.state !== "requested" || w.prepared !== null) return;
  try {
    const f = c.d.fetchImpl ?? fetch;
    const config = await gateConfig(db);
    const gate = await resolveGate(w.repo, w.base_sha, slugOf, config, f);
    const g = await cloneWith(w.repo, w.base_sha);
    const lock = await g.git(["cat-file", "blob", `${w.base_sha}:Cargo.lock`]);
    const p: WorkspacePrepared = {
      env: gate ? gateStepEnv(gate) : {}, checkouts: checkoutRefs(gate, config.checkouts), cacheVersion: gate?.cacheVersion ?? null,
      cargoLock: lock.code === 0 ? sha256(lock.stdout) : null,
    };
    await patchWorkspaces(db, [{ id, whereState: ["requested"], set: { prepared: JSON.stringify(p), error: null, updated_at: new Date(c.now()).toISOString() } }]);
    c.state.prepareTries.delete(id);
  } catch (e) {
    const tries = (c.state.prepareTries.get(id)?.tries ?? 0) + 1;
    const why = `The CI gate at ${w.base_sha.slice(0, 8)} could not be read: ${errText(e)}`;
    if (tries >= PREPARE_TRIES) {
      c.state.prepareTries.delete(id);
      return await giveUp(c, w, `${why} (${tries} tries)`);
    }
    c.state.prepareTries.set(id, { tries, next: c.now() + PREPARE_RETRY_MS, env: c.env.id });
    c.d.log(`workspace launcher: workspace ${id}: ${why} (try ${tries} of ${PREPARE_TRIES})`);
  }
}

/**
 * How a layout-2 workspace's target starts. A fresh volume is sized for the repository's warm version and starts from the
 * best node's version, or cold. A kept volume keeps its target.
 */
async function planWarm(c: Ctx, w: WorkspaceRow, fresh: boolean, image: string): Promise<WorkspaceWarm> {
  const { db } = c.d;
  const prev = warmOf(w);
  const key = warmKeyOf(w.repo);
  // The session's target always lives on its volume, whatever the repository's warm target says; that only decides warm or cold.
  const target: WarmTarget = fresh ? (await repoWarmTarget(db, w.repo) === "none" ? "none" : "pvc") : prev?.target === "pvc" ? "pvc" : "none";
  const storageBytes = fresh || !prev ? workspaceStorageBytes(quantity(c.s.workspaceStorage), target, await warmBytes(db, key)) : prev.storageBytes;
  const prepared = preparedOf(w);
  const checkout = ciCheckout(w.repo);
  if (!prepared || !checkout) return { target, storageBytes, use: null, why: "the workspace has no CI layout" };
  if (!fresh) return { target, storageBytes, use: null, why: null, ...(prev?.crates && { crates: prev.crates }) };
  const d = await pickWarm(c, w, target, image, prepared, checkout);
  return { target, storageBytes, use: d.use, why: d.why };
}

/**
 * The nodes that take no new workspace pod (nodeRefusal) and why, read at most once per pass. Empty when the nodes cannot be
 * read: the scheduler's answer decides then.
 */
function unusableNodes(c: Ctx): Promise<ReadonlyMap<string, string>> {
  return c.unusable ??= (async () => {
    try {
      const nodes = await c.d.capacity?.listNodes() ?? [];
      c.state.nodesError = null;
      return new Map(nodes.flatMap((n) => {
        const why = nodeRefusal(n);
        return why ? [[n.metadata.name, why] as const] : [];
      }));
    } catch (e) {
      const why = errText(e);
      if (c.state.nodesError !== why) c.d.log(`workspace launcher: the nodes cannot be read (${why}); a workspace may be placed on a warm node that takes no pods`);
      c.state.nodesError = why;
      return new Map<string, string>();
    }
  })();
}

/** The scheduler's message when it cannot place the pod for lack of CPU or memory on the node it may go to, else null. */
function fullMessage(pod: KPod | undefined): string | null {
  const sched = pod?.status?.conditions?.find((x) => x.type === "PodScheduled");
  return sched?.status === "False" && /Insufficient (cpu|memory)/.test(sched.message ?? "") ? sched.message! : null;
}

/** Marks the warm nodes this pass's pinned pods were refused on for lack of room (fullUntil), and drops expired marks. */
function markFull(c: Ctx, pods: readonly KPod[]): void {
  const now = c.now();
  for (const [n, until] of c.state.fullUntil) if (until <= now) c.state.fullUntil.delete(n);
  for (const w of c.pass.rows) {
    const node = w.state === "starting" && w.volume_fresh === 1 ? warmOf(w)?.use?.node : undefined;
    if (node && fullMessage(pods.find((p) => p.metadata.name === w.pod))) c.state.fullUntil.set(node, now + WARM_FULL_MARK_MS);
  }
}

/**
 * The warm choice for a fresh volume, without the nodes that take no pods and those this start has `tried`. Nodes marked full
 * are passed over while a warm choice remains without them.
 */
async function pickWarm(c: Ctx, w: WorkspaceRow, target: WarmTarget, image: string, prepared: WorkspacePrepared, checkout: string, tried: readonly string[] = []): Promise<ReturnType<typeof chooseWarm>> {
  const key = warmKeyOf(w.repo);
  const nodes = c.state.warm?.warmNodesFor(key) ?? [];
  const skip = new Map(nodes.length ? await unusableNodes(c) : []);
  for (const n of tried) skip.set(n, "had no room");
  const load = new Map<string, number>();
  for (const r of await liveRows(c)) {
    const n = r.node ?? warmOf(r)?.use?.node;
    if (n && r.id !== w.id) load.set(n, (load.get(n) ?? 0) + 1);
  }
  const choice = (skip: ReadonlyMap<string, string>) => chooseWarm({
    target, key, image, toolchain: c.state.warm?.toolchainOf(image) ?? null, prepared, checkout, nodes, skip, load, memoryLimitBytes: quantity(c.s.workspaceMemoryLimit),
  });
  const now = c.now();
  const full = new Map(skip);
  for (const n of nodes) if ((c.state.fullUntil.get(n.node) ?? 0) > now && !full.has(n.node)) full.set(n.node, "had no room recently");
  if (full.size > skip.size) {
    const d = choice(full);
    if (d.use) return d;
  }
  return choice(skip);
}

/**
 * A starting pod pinned to its warm node that the scheduler cannot place there: it starts again on another warm node, or
 * once WARM_NODE_TRIES had no room or none is left, cold wherever it fits. The new pod gets a new volume: an earlier pod of
 * this start that was placed and then deleted has bound the old one to the node that now has no room.
 */
async function warmElsewhere(c: Ctx, w: WorkspaceRow, warm: WorkspaceWarm, use: WarmUse, message: string): Promise<void> {
  const name = workspaceName(w.id, c.now().toString(36));
  const { crates: _crates, ...rest } = warm;
  const tried = [...(warm.tried ?? []), use.node];
  const noRoom = `${tried.length > 1 ? `nodes ${tried.join(", ")}` : `node ${use.node}`} had no room for it (${message})`;
  const images = imagesOf(c, w);
  const prepared = preparedOf(w);
  const checkout = ciCheckout(w.repo);
  const d = tried.length < WARM_NODE_TRIES && typeof images !== "string" && prepared && checkout
    ? await pickWarm(c, w, warm.target, images.toolchainImage, prepared, checkout, tried) : null;
  const full = d?.use && !d.use.cargoOnly ? d.use : null;
  // The target starts cold when only a node's CARGO_HOME is left to copy: a full copy had no room, or no version ever fitted.
  const cold = !d?.use ? noRoom : use.cargoOnly ? warm.why : `${noRoom}; ${d.why}`;
  const next: WorkspaceWarm = { ...rest, use: d?.use ?? null, why: full ? null : cold, tried };
  const at = new Date(c.now()).toISOString();
  if (!await patchIf(c, w, ["starting"], { pod: w.pod }, { pod: name, pvc: name, warm: JSON.stringify(next), warm_commit: full?.commit ?? null, create_tries: 0, pod_created_at: null, state_at: at, updated_at: at })) return;
  c.d.log(`workspace launcher: workspace ${w.id}: ${noRoom}; ${d?.use ? `trying warm node ${d.use.node}${full ? "" : " (CARGO_HOME only)"}` : "starting cold on another node"}`);
  if (w.pod) await c.api.deletePod(c.s.namespace, w.pod).catch(() => {});
  if (w.pvc) await c.api.deletePvc(c.s.namespace, w.pvc).catch(() => {});
}

/** The row's warm plan once its volume is replaced by an empty one: nothing to copy from the old node, and no crates on the new volume. */
const lostWarm = (w: WorkspaceRow, why: string): Partial<Pick<WorkspaceRow, "warm" | "warm_commit">> => {
  const warm = warmOf(w);
  if (!warm) return {};
  const { crates: _crates, ...rest } = warm;
  return { warm: JSON.stringify({ ...rest, use: null, why } satisfies WorkspaceWarm), warm_commit: null };
};

/** A pod of the same name is still being deleted: the create is tried again once it is gone. */
class PodDeleting extends Error {}

/**
 * Creates the volume and pod of a starting workspace, counting the try. The row keeps its pod and volume names whatever
 * happens, so the sweep leaves objects a failed create may still have made. False after a failure.
 */
async function create(c: Ctx, row: WorkspaceRow, images: Images): Promise<boolean> {
  const { db } = c.d;
  let w = row;
  const ns = c.s.namespace;
  const tries = w.create_tries + 1;
  const at = new Date(c.now()).toISOString();
  await patchWorkspaces(db, [{ id: w.id, whereState: ["starting"], set: { create_tries: tries, pod_created_at: at, updated_at: at } }]);
  // A create that answered with an error may still have made the object; the name is the workspace's own.
  const conflict = (e: unknown) => e instanceof KubeError && e.status === 409;
  try {
    if (w.volume_fresh === 0 && w.pvc) {
      // The kept volume must still be there: a create would otherwise make an empty one of its name, which seeding would take for the kept tree.
      const v = (await c.api.listPvcs(ns, workspaceSelector(w.id))).find((x) => x.metadata.name === w.pvc);
      if (!v || v.metadata.deletionTimestamp) w = await freshVolume(c, w, v ? "its kept volume is being deleted" : "its kept volume is gone");
    }
    if (w.layout === LAYOUT_CI && !ciLayoutOf(w)) throw new Error("the workspace's CI layout is missing its gate");
    await c.api.createPvc(ns, workspacePvcSpec(c.s, c.env.id, w.id, w.pvc ?? undefined, warmOf(w)?.storageBytes)).catch((e: unknown) => {
      if (!conflict(e)) throw e;
    });
    effect("build-launch");
    await c.api.createPod(ns, workspacePodSpec({ s: c.s, envId: c.env.id, id: w.id, ...images, toolchain: w.toolchain, limits: limitsOf(w), pod: w.pod ?? undefined, pvc: w.pvc ?? undefined, ci: ciLayoutOf(w) ?? undefined })).catch(async (e: unknown) => {
      if (!conflict(e)) throw e;
      const old = (await c.api.listPods(ns, workspaceSelector(w.id))).find((p) => p.metadata.name === w.pod);
      if (old?.metadata.deletionTimestamp) throw new PodDeleting();
    });
    c.d.log(`workspace launcher: workspace ${w.id} (${w.repo}@${w.base_sha.slice(0, 8)}) starting on ${c.env.id}${tries > 1 ? ` (try ${tries})` : ""}`);
    return true;
  } catch (e) {
    if (e instanceof PodDeleting) {
      c.d.log(`workspace launcher: workspace ${w.id}: an earlier pod of the same name is still being deleted; creating again later`);
      return true;
    }
    // Quota, rate limits or an API error: tried again on a later pass, up to CREATE_TRIES.
    const why = `The workspace pod could not be created: ${errText(e)}`;
    c.state.backoff.set(c.env.id, c.now() + CREATE_BACKOFF_MS);
    c.d.log(`workspace launcher: workspace ${w.id}: ${why} (try ${tries} of ${CREATE_TRIES})`);
    // A ResourceQuota refuses the create with 403 Forbidden: no room in the namespace, as for a pod never scheduled.
    if (tries >= CREATE_TRIES) await giveUp(c, w, why, e instanceof KubeError && e.status === 403 ? "capacity" : null);
    else await patchWorkspaces(db, [{ id: w.id, whereState: ["starting"], set: { error: why.slice(0, 300) } }]);
    return false;
  }
}

function podFailure(pod: KPod): string {
  const st = pod.status;
  return `The workspace pod stopped${st?.reason ? ` (${st.reason}${st.message ? `: ${st.message}` : ""})` : ""}`.slice(0, 300);
}

/**
 * Why a review's own workspace is one no review will use again, or null: its job ended without ending
 * it (stopped, failed) and is not waiting to resume, or, made outside a job, it is parked with no call it resumes for (it went
 * idle, or its resumes ran out). A running or resuming job's workspace stays for that job, also parked: a pod lost before the
 * review bound its call (preempted while the tree was made ready) is resumed by the review, one lost under its call by that call.
 */
async function reviewWorkspaceDone(c: Ctx, w: WorkspaceRow): Promise<string | null> {
  const job = reviewWorkspaceJob(w);
  if (job === undefined) return null;
  if (job === null) return w.state === "parked" && !resumesOf(c, w) ? "idle" : null;
  const j = (await loadJobs(c.d.db, [job])).get(job);
  return jobKeepsWorkspace(j) ? null : "its job is gone";
}

async function advance(c: Ctx, w: WorkspaceRow, pods: KPod[], pvcs: KPvc[]): Promise<void> {
  const now = c.now();
  const age = now - Date.parse(w.state_at);
  const done = await reviewWorkspaceDone(c, w);
  if (done) {
    if (await endWorkspace(c.d.db, w.id, now)) c.d.log(`workspace launcher: review workspace ${w.id} ended (${done})`);
    return;
  }
  const release = c.release.get(w.id);
  if (release?.kind === "ended") {
    if (await endWorkspace(c.d.db, w.id, now)) c.d.log(`workspace launcher: workspace ${w.id} ended: its item session ended`);
    return;
  }
  if (w.state === "parked") {
    const bound = resumesOf(c, w);
    // Held while only queued (waitHolds): the claim's slot count leaves it out by the same rule (resumePending).
    if (bound && !resumePending(w, bound, !!c.waitPark?.pressure)) return;
    if (bound) {
      if (await resumeWorkspace(c.d.db, w.id, now)) c.d.log(`workspace launcher: workspace ${w.id} resuming for call ${w.remote_call_id} (${bound})${w.pvc ? " on its volume" : "; rebuilding from base and checkpoint"}`);
      return;
    }
    // TODO(AUTO-43): also delete parked volumes oldest first when the node's disk passes 70%, once there is a disk metric.
    // A volume whose last checkpoint failed holds the only copy of the latest work, so it stays (the row's error says why).
    if (w.pvc && age > PARKED_VOLUME_MS && w.checkpoint_error === null) {
      // The row lets go of the volume first, so a resume meanwhile starts on a new one instead of taking this one.
      if (!await patchIf(c, w, ["parked"], { pvc: w.pvc, checkpoint_error: null }, { pvc: null, node: null, updated_at: new Date(now).toISOString() })) return;
      await c.api.deletePvc(c.s.namespace, w.pvc);
      c.d.log(`workspace launcher: workspace ${w.id}: parked volume deleted after ${PARKED_VOLUME_MS / 60_000} min; the checkpoint stays`);
    } else if (!w.pvc && age > PARKED_END_MS) {
      // TODO(W7): end a parked workspace when its item closes, and keep it while the item is open.
      if (await moveWorkspace(c.d.db, w.id, ["parked"], "ended", {}, now)) c.d.log(`workspace launcher: workspace ${w.id} ended after ${PARKED_END_MS / 3600_000} h parked; the checkpoint stays`);
    }
    return;
  }
  if (!POD_STATES.includes(w.state as WorkspaceStateName)) return;
  const pod = pods.find((p) => p.metadata.name === w.pod);
  if (!pod) {
    if (w.state !== "starting") return lost(c, w, "The workspace pod disappeared (deleted, or its node went away)");
    // Not made, or gone before it started (a failed create, an old pod of the same name deleted meanwhile): create again.
    if (now - Date.parse(w.pod_created_at ?? w.state_at) < LIST_GRACE_MS) return;
    if (w.create_tries >= CREATE_TRIES) return giveUp(c, w, `The workspace pod could not be created in ${CREATE_TRIES} tries${w.error ? `: ${w.error}` : ""}`);
    const images = imagesOf(c, w);
    if (typeof images === "string") return giveUp(c, w, images);
    await create(c, w, images);
    return;
  }
  const deleting = pod.metadata.deletionTimestamp;
  if (deleting) {
    if (now - Date.parse(deleting) > STUCK_MS) return lost(c, w, "The workspace pod has been stuck in deletion (its node may be gone)");
    return;
  }
  const phase = pod.status?.phase;
  if (phase === "Unknown") {
    const since = c.state.unknownSince.get(w.id)?.since ?? now;
    c.state.unknownSince.set(w.id, { since, env: c.env.id });
    if (now - since > STUCK_MS) return lost(c, w, "The workspace pod's node stopped reporting");
    return;
  }
  c.state.unknownSince.delete(w.id);
  if (phase === "Succeeded" || phase === "Failed") {
    if (pod.status?.reason === "DeadlineExceeded") return (w.state === "ready" ? fail : giveUp)(c, w, `The workspace passed its time limit of ${Math.round(limitsOf(w).deadlineSec / 60)} min`);
    return lost(c, w, podFailure(pod));
  }

  if (w.state === "starting") {
    const statuses = [...(pod.status?.initContainerStatuses ?? []), ...(pod.status?.containerStatuses ?? [])];
    const pull = statuses.find((x) => PULL_REASONS.has(x.state?.waiting?.reason ?? ""));
    if (pull && age > PULL_LIMIT_MS) return giveUp(c, w, `The workspace pod's container ${pull.name} could not start: ${pull.state!.waiting!.reason}${pull.state!.waiting!.message ? ` (${clean(pull.state!.waiting!.message)})` : ""}`);
    const main = pod.status?.containerStatuses?.find((x) => x.name === WS_CONTAINER);
    if (phase === "Running" && main?.ready && main.state?.running) {
      if (await moveWorkspace(c.d.db, w.id, ["starting"], "seeding", { node: pod.spec?.nodeName ?? null }, now)) {
        await recordPodPhases(c.d.db, { kind: "workspace", refId: w.id, pod: pod.metadata.name, podCreatedAt: w.pod_created_at ?? w.state_at, phases: podPhases(pod) }, c.d.log);
        background(c, w.id, () => seed(c, w.id));
      }
      return;
    }
    const sched = pod.status?.conditions?.find((x) => x.type === "PodScheduled");
    const warm = warmOf(w);
    if (warm?.use && w.volume_fresh === 1 && sched?.status === "False") {
      if (now - Date.parse(w.pod_created_at ?? w.state_at) > (fullMessage(pod) ? WARM_FULL_MS : WARM_PLACE_MS)) {
        return warmElsewhere(c, w, warm, warm.use, clean(sched.message ?? sched.reason ?? "not scheduled"));
      }
    }
    // A resume onto a kept volume, which local-path pins to its node (`node`): a pod that cannot go there may mean the node is gone.
    if (w.volume_fresh === 0 && w.node !== null && sched?.status === "False" && now - Date.parse(w.pod_created_at ?? w.state_at) > RESUME_PENDING_MS) {
      const gone = await volumeNodeGone(c, w.node, sched.message ?? "", now);
      if (gone && w.checkpoint_error !== null) return giveUp(c, w, `${gone}, and the last checkpoint failed (${w.checkpoint_error}): the latest work is only on its volume`);
      if (gone) return dropVolume(c, w, gone);
    }
    // Its volume waits on the cluster's storage, not on room: given up, it would use a resume try. The build launcher's
    // health names a stalled provisioner (src/build/volumes.ts), and the workspace waits until the volume is there.
    if (waitsOnVolume(pod, pvcs.find((v) => v.metadata.name === w.pvc))) return;
    if (age > PENDING_LIMIT_MS) {
      const unscheduled = sched?.status === "False";
      const why = unscheduled ? clean(sched.message ?? sched.reason ?? "not scheduled") : pull ? pull.state!.waiting!.reason! : "its container did not become ready";
      return giveUp(c, w, `The workspace pod did not start within ${PENDING_LIMIT_MS / 60_000} min: ${why}`, unscheduled ? "capacity" : null);
    }
    return;
  }
  if (w.state === "seeding") {
    // Nothing in flight for a seeding row: the runner restarted while it seeded, or its last seed failed in a way that passes.
    if (age > SEED_LIMIT_MS) return giveUp(c, w, `Seeding took longer than ${SEED_LIMIT_MS / 60_000} min`);
    if ((c.state.seedTries.get(w.id)?.next ?? 0) > now) return;
    background(c, w.id, () => seed(c, w.id));
    return;
  }
  // ready
  const lastCall = lastActive(w);
  const bound = boundCall(c.pass, w);
  const waiting = waitParks(c, w, now, bound);
  if (waiting) {
    // Parked only if nothing started using it while the checkpoint ran: no call, no lease, no tool call since this look.
    const seen = w.last_call_at;
    return background(c, w.id, () => park(c, w.id, waiting, async () =>
      !await workspaceInUse(c.d.db, w.id, c.now()) && (await getWorkspace(c.d.db, w.id))?.last_call_at === seen));
  }
  if (bound === "leased" && now - lastCall > LEASE_TOUCH_MS) {
    const at = new Date(now).toISOString();
    await patchWorkspaces(c.d.db, [{ id: w.id, whereState: ["ready"], set: { last_call_at: at, updated_at: at } }]);
  } else if (!bound && (release?.kind === "idle" || now - lastCall > IDLE_PARK_MS) && !callRunning(c.pass, w.id, now) && !backgroundRunning(c.pass, w, now)) {
    if (release?.kind !== "idle") return background(c, w.id, () => park(c, w.id, `${IDLE_PARK_MS / 60_000} min without a call`));
    // A task queued while the checkpoint ran takes the workspace as it is.
    const { item } = release;
    return background(c, w.id, () => park(c, w.id, "its item has no queued or running task", async () => !(await liveTasks(c.d.db, item)).length));
  }
  const tried = c.state.checkpointTried.get(w.id)?.at ?? 0;
  const lastCheckpoint = Math.max(Date.parse(w.state_at), w.checkpoint_at ? Date.parse(w.checkpoint_at) : 0, tried);
  // A call back in the queue after its session did work: the next session's prompt states the checkpoint's changes.
  const requeued = bound === "queued" && w.last_call_at !== null && (w.checkpoint_at === null || w.last_call_at > w.checkpoint_at) && now - tried > REQUEUE_CHECKPOINT_MS;
  // A checkpoint waits for a dependency fetch, which rewrites Cargo.lock, and for a seed call (a fix session's reseed, restore
  // or dependency fetch), which replaces the tree: the next pass takes it. (a fix session's reseed, restore or dependency fetch) replaces the tree: the next pass takes it.
  if ((now - lastCheckpoint > CHECKPOINT_EVERY_MS || requeued) && !callRunning(c.pass, w.id, now, "fetch_dependencies") && !callRunning(c.pass, w.id, now, "seed") && !callRunning(c.pass, w.id, now, UPSTREAM_CLONE_TOOL)) {
    c.state.checkpointTried.set(w.id, { at: now, env: c.env.id });
    background(c, w.id, async () => void await checkpoint(c, w.id));
  }
}

/** The state of the call a parked workspace resumes for, while it has resumes left, or null. */
const resumesOf = (c: Ctx, w: WorkspaceRow): "queued" | "leased" | null => resumesFor(w, boundCall(c.pass, w));

/**
 * The CPU request of a ready workspace's pod (workspace-cpu.ts). Logs once a resize the kubelet reports it cannot apply now.
 * Lowers a raised request to the idle size when nothing in the workspace may be a heavy command: no call running, no
 * background shell command that may still run, and no shell call finished within RESIZE_HOLD_MS. The process that raised
 * it lowers it itself; this pass covers one that ended meanwhile. A background command that runs on (a dev server) keeps a
 * raise the pass found, as it keeps the workspace from parking.
 */
async function cpuPass(c: Ctx, w: WorkspaceRow, pods: KPod[]): Promise<void> {
  const pod = pods.find((p) => p.metadata.name === w.pod);
  if (!pod || pod.metadata.deletionTimestamp || pod.status?.phase !== "Running" || pod.metadata.labels?.["craft.build/workspace"] !== String(w.id)) return;
  const pending = resizePending(pod);
  if (!pending) c.state.resizeNoted.delete(w.id);
  else if (c.state.resizeNoted.get(w.id)?.pending !== pending) {
    c.state.resizeNoted.set(w.id, { pending, env: c.env.id });
    c.d.log(`workspace launcher: workspace ${w.id}: its pod's CPU resize is ${pending}; its commands run at the current request`);
  }
  const requested = pod.spec?.containers?.find((x) => x.name === WS_CONTAINER)?.resources?.requests?.cpu;
  if (!requested || !(quantity(requested) > quantity(c.s.workspaceCpuRequest))) return;
  const now = c.now();
  if (workspaceCpu.busy(w.id) || callRunning(c.pass, w.id, now) || backgroundRunning(c.pass, w, now)) return;
  const lastShell = Math.max(0, ...(c.pass.calls.get(w.id)?.background ?? []).map((r) => r.finishedAt ? Date.parse(r.finishedAt) : 0));
  if (now - lastShell < RESIZE_HOLD_MS) return;
  try {
    await c.api.resizePodCpu(c.s.namespace, pod.metadata.name, WS_CONTAINER, c.s.workspaceCpuRequest);
    c.state.lowerFailed.delete(w.id);
    c.d.log(`workspace launcher: workspace ${w.id}: CPU request ${requested} lowered to ${c.s.workspaceCpuRequest}, nothing runs in it`);
  } catch (e) {
    // A pod this pass's own steps just deleted (parked, lost) needs no lowering.
    if (e instanceof KubeError && e.status === 404) return;
    const why = errText(e);
    if (c.state.lowerFailed.get(w.id)?.why === why) return;
    c.state.lowerFailed.set(w.id, { why, env: c.env.id });
    c.d.log(`workspace launcher: workspace ${w.id}: lowering its CPU request failed: ${why}`);
  }
}

/**
 * Why the node holding a kept volume is gone, or null when it may not be. Gone: the node does not exist, or has not been
 * ready for NODE_LOST_MS, or (when nodes cannot be read) the scheduler refused the pod on every node for the volume's
 * node affinity. Never for a node that is only full or tainted: the pod waits for it.
 */
async function volumeNodeGone(c: Ctx, node: string, message: string, now: number): Promise<string | null> {
  try {
    const n = await c.api.getNode(node);
    if (!n) return `its volume's node ${node} is gone`;
    const ready = n.status?.conditions?.find((x) => x.type === "Ready");
    const since = ready?.lastTransitionTime ? Date.parse(ready.lastTransitionTime) : NaN;
    if (ready && ready.status !== "True" && now - since > NODE_LOST_MS) return `its volume's node ${node} has not been ready since ${new Date(since).toISOString().slice(11, 16)}`;
    return null;
  } catch {
    // Nodes cannot be read: the scheduler's answer decides.
  }
  const m = /^0\/(\d+) nodes are available: ([^]*?)(?:preemption:|$)/.exec(message);
  if (!m) return null;
  let conflicts = 0;
  for (const x of m[2]!.matchAll(/(\d+) node\(s\) (?:had volume node affinity conflict|didn't match PersistentVolume's node affinity)/g)) conflicts += Number(x[1]);
  return Number(m[1]) > 0 && conflicts === Number(m[1]) ? "no node of the cluster can hold its volume (its node is gone)" : null;
}

/** Moves a starting workspace onto a new, empty volume, which seeding fills from the base and the checkpoint; returns the updated row. */
async function freshVolume(c: Ctx, w: WorkspaceRow, why: string): Promise<WorkspaceRow> {
  const name = workspaceName(w.id, c.now().toString(36));
  const at = new Date(c.now()).toISOString();
  const lost = lostWarm(w, why);
  if (!await patchIf(c, w, ["starting"], { pvc: w.pvc }, { pvc: name, node: null, volume_fresh: 1, updated_at: at, ...lost })) throw new Error("the workspace changed while its volume was replaced");
  c.d.log(`workspace launcher: workspace ${w.id}: ${why}; starting on a new volume rebuilt from base and ${w.checkpoint_at ? `the checkpoint of ${w.checkpoint_at}` : "no checkpoint"}${w.checkpoint_error ? ` (the last checkpoint failed: ${w.checkpoint_error})` : ""}`);
  return { ...w, pvc: name, node: null, volume_fresh: 1, ...lost };
}

/** The kept volume of a resuming workspace is lost with its node: the pod and volume are deleted and the workspace starts on a new volume. */
async function dropVolume(c: Ctx, w: WorkspaceRow, why: string): Promise<void> {
  const name = workspaceName(w.id, c.now().toString(36));
  const at = new Date(c.now()).toISOString();
  if (!await patchIf(c, w, ["starting"], { pod: w.pod, checkpoint_error: null }, { pod: name, pvc: name, node: null, volume_fresh: 1, create_tries: 0, pod_created_at: null, updated_at: at, ...lostWarm(w, why) })) return;
  c.d.log(`workspace launcher: workspace ${w.id}: ${why}; rebuilding on a new volume from base and ${w.checkpoint_at ? `the checkpoint of ${w.checkpoint_at}` : "no checkpoint"}`);
  if (w.pod) await c.api.deletePod(c.s.namespace, w.pod).catch(() => {});
  if (w.pvc) await c.api.deletePvc(c.s.namespace, w.pvc).catch(() => {});
}

/** The pod went away. A ready workspace keeps its volume and checkpoint (parked, for a resume); an earlier one gives up. */
async function lost(c: Ctx, w: WorkspaceRow, reason: string): Promise<void> {
  if (w.state !== "ready") return giveUp(c, w, reason);
  if (!await moveWorkspace(c.d.db, w.id, ["ready"], "parked", { pod: null, error: reason.slice(0, 300) }, c.now())) return;
  c.d.log(`workspace launcher: workspace ${w.id} parked: ${reason}`);
  if (w.pod) await c.api.deletePod(c.s.namespace, w.pod).catch(() => {});
  await freed(c, w.state);
}

// ---- seeding ---------------------------------------------------------------------

/**
 * The size of the tar of `sha` from AutoCraft's clone of `repo` (fetching the commit first when the clone lacks it), from its tree:
 * a 512-byte header per entry and each blob padded to 512 bytes. What the source size limit (`source_max_mib`) measures.
 */
export async function sourceBytes(repo: string, sha: string, o: RepairOpts = {}): Promise<number> {
  return (await measured(repo, sha, o)).bytes;
}

/**
 * `fetch`: how a clone repair fetches the commit (src/build/clone-repair.ts; default from GitHub). `commitFetch`: how a commit the
 * clone lacks is fetched into it as `refs/workspace/<ref>` (cloneWith; default from GitHub); it throws when the fetch fails.
 */
export type RepairOpts = { fetch?: RepairFetch; commitFetch?: CommitFetch };
/** Fetches commit `sha` of `repo` into AutoCraft's clone `g` as `refs/workspace/<ref>`. */
export type CommitFetch = (g: Git, repo: string, sha: string, ref: string) => Promise<void>;

/** The commit fetch of AutoCraft's clones: the commit alone from GitHub. */
const githubCommitFetch: CommitFetch = async (g, repo, sha, ref) => {
  await g.must(["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", `https://github.com/${ownerOf(repo)}/${repo}.git`, `+${sha}:refs/workspace/${ref}`]);
};

/**
 * The clone with `sha` and the size of its tar. A tree the clone cannot read whole (ls-tree fails, as for a missing tree, or a
 * blob's size reads `BAD`, a missing blob) has the clone repaired once (repairClone) and is measured again; objects still
 * missing after it throw CloneIncompleteError.
 */
async function measured(repo: string, sha: string, o: RepairOpts): Promise<{ g: Git; bytes: number }> {
  const g = await cloneWith(repo, sha, "base", o.commitFetch);
  let r = await treeBytes(g, sha);
  if (typeof r !== "number") {
    const repaired = await repairClone(g, repo, sha, o);
    if (repaired.missing.length) throw new CloneIncompleteError(repo, sha, repaired.missing);
    r = await treeBytes(g, sha);
    if (typeof r !== "number") throw new Error(r.error);
  }
  return { g, bytes: r };
}

/** The tar size of the tree of `sha`, or why the clone cannot read it whole. */
async function treeBytes(g: Git, sha: string): Promise<number | { error: string }> {
  const r = await g.git(["ls-tree", "-r", "-t", "-l", "-z", sha]);
  if (r.code !== 0) return { error: `git ls-tree failed: ${failReason(r)}` };
  let bytes = 1024;
  for (const e of r.stdout.split("\0")) {
    const m = /^\d+ \w+ ([0-9a-f]+) +(\d+|-|BAD)\t/.exec(e);
    if (m?.[2] === "BAD") return { error: `git ls-tree cannot read the size of ${m[1]}` };
    if (m) bytes += 512 + (m[2] === "-" ? 0 : Math.ceil(Number(m[2]) / 512) * 512);
  }
  return bytes;
}

/** A source's tar: its size, a new stream of it for each `open`, and the failure of the newest stream when its git archive failed. */
export type SourceTar = { bytes: number; open: () => AsyncIterable<Buffer>; failed: () => SourceArchiveError | null };

/**
 * The tar of `sha` from AutoCraft's clone of `repo`, fetching the commit first when the clone lacks it. Refuses a source over
 * `limit` (sourceBytes): over the repo's source size limit (src/build/source-limit.ts) with SourceTooLargeError, over a plain
 * byte count (an extra checkout's) with an Error. A stream whose git archive fails throws SourceArchiveError with git's reason,
 * which is the input's failure, not an exec connection's (src/build/kube-api.ts LocalInputError); `failed` keeps it.
 */
export async function sourceArchive(repo: string, sha: string, limit: SourceLimit | number, o: RepairOpts = {}): Promise<SourceTar> {
  const { g, bytes } = await measured(repo, sha, o);
  if (typeof limit !== "number" && bytes > limit.bytes) throw new SourceTooLargeError(repo, sha, bytes, limit);
  if (typeof limit === "number" && bytes > limit) throw new Error(`the source of ${repo}@${sha.slice(0, 8)} is ${Math.round(bytes / 1024 ** 2)} MiB, over the ${limit / 1024 ** 2} MiB limit`);
  const env = { ...process.env, ...GIT_ENV, ...gitDirEnv(g.dir) };
  let failure: SourceArchiveError | null = null;
  return {
    bytes,
    failed: () => failure,
    open: async function* () {
      failure = null;
      const p = spawn("git", [...HARDENING, "archive", "--format=tar", sha], { env, stdio: ["ignore", "pipe", "pipe"] });
      // Only git's last lines are kept: its reason.
      let err = "";
      p.stderr.on("data", (d: Buffer) => (err = (err + d.toString("utf8")).slice(-4096)));
      // `started` is false when git could not start; a git ended by a signal closes with a null code and that signal.
      const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null; started: boolean }>((ok) => {
        p.on("close", (code, signal) => ok({ code, signal, started: true }));
        p.on("error", () => ok({ code: null, signal: null, started: false }));
      });
      try {
        for await (const chunk of p.stdout) yield chunk as Buffer;
        const { code, signal, started } = await closed;
        if (code !== 0) {
          failure = new SourceArchiveError(repo, sha, err.trim().split("\n").filter((l) => l.trim()).pop() ?? (!started ? "git could not start" : signal ? `git was killed by ${signal}` : `exit ${code} with no output`));
          throw failure;
        }
      } finally {
        if (p.exitCode === null) p.kill();
      }
    },
  };
}

/**
 * Runs `send` with the tar of `sha` (sourceArchive, with its refusals). When the stream's git archive failed (`send` threw or
 * returned), AutoCraft's clone is repaired once (repairClone) and `send` runs again with a new tar: the objects it lacked are
 * fetched again, or another caller's repair made the clone whole meanwhile. Objects still missing after the repair throw
 * CloneIncompleteError; a second stream that fails throws its SourceArchiveError (git's reason). When `canResend()` says `send` cannot
 * run again (a response already partly sent), the clone is still repaired, for the next caller, and the first stream's
 * SourceArchiveError is thrown without measuring the source again.
 */
export async function withArchive<T>(repo: string, sha: string, limit: SourceLimit | number, send: (src: SourceTar) => Promise<T>, o: RepairOpts = {}, canResend: () => boolean = () => true): Promise<T> {
  const first = await sourceArchive(repo, sha, limit, o);
  let out: T;
  try {
    out = await send(first);
  } catch (e) {
    if (!first.failed()) throw e;
  }
  const failure = first.failed();
  if (!failure) return out!;
  const repaired = await repairClone(new Git(exec, fixupDir(), repo), repo, sha, o);
  if (repaired.missing.length) throw new CloneIncompleteError(repo, sha, repaired.missing);
  if (!canResend()) throw failure;
  const again = await sourceArchive(repo, sha, limit, o);
  let second: T;
  try {
    second = await send(again);
  } catch (e) {
    throw again.failed() ?? e;
  }
  const still = again.failed();
  if (still) throw still;
  return second;
}

/** AutoCraft's clone of `repo`, with `sha` fetched (as refs/workspace/<ref>) when it lacks it. */
async function cloneWith(repo: string, sha: string, ref = "base", fetchCommit: CommitFetch = githubCommitFetch): Promise<Git> {
  const g = new Git(exec, fixupDir(), repo);
  await g.init();
  if ((await g.git(["cat-file", "-e", `${sha}^{commit}`])).code !== 0) await fetchCommit(g, repo, sha, ref);
  return g;
}

/**
 * The base commit's files that differ from the warm commit's, with the deleted-file rule of a build pod's list
 * (warm-copy.ts changedFrom), from AutoCraft's clone.
 */
export async function warmChanges(repo: string, warmCommit: string, base: string): Promise<{ files: string[] | null; dirs?: string[] }> {
  const g = await cloneWith(repo, base);
  if ((await g.git(["cat-file", "-e", `${warmCommit}^{commit}`])).code !== 0) await cloneWith(repo, warmCommit, "warm");
  const tree = parseLsTree(await g.must(["ls-tree", "-r", "-z", "--full-tree", warmCommit]));
  const head = parseLsTree(await g.must(["ls-tree", "-r", "-z", "--full-tree", base]));
  const dirs = new Set<string>();
  for (const p of head.keys()) for (let i = p.indexOf("/"); i > 0; i = p.indexOf("/", i + 1)) dirs.add(p.slice(0, i));
  return changedFrom(tree, head, (d) => dirs.has(d));
}

/**
 * Whether the Cargo.lock files of `to` differ from those of `from`, read in AutoCraft's clone; with `from` null, whether `to` has
 * any. A clone that cannot tell counts as a difference.
 */
export const cargoLocksDiffer = async (repo: string, from: string | null, to: string): Promise<boolean> => (await compareCargoLocks(repo, from, to)) ?? true;

/** As cargoLocksDiffer, but null when the clone cannot tell. */
export async function compareCargoLocks(repo: string, from: string | null, to: string): Promise<boolean | null> {
  try {
    const g = await cloneWith(repo, to);
    if (from === null) return (await g.must(["ls-tree", "-r", "-z", "--name-only", to])).split("\0").some((p) => p === "Cargo.lock" || p.endsWith("/Cargo.lock"));
    if ((await g.git(["cat-file", "-e", `${from}^{commit}`])).code !== 0) await cloneWith(repo, from, "warm");
    const r = await g.git(["diff", "--quiet", from, to, "--", "Cargo.lock", ":(glob)**/Cargo.lock"]);
    return r.code === 0 ? false : r.code === 1 ? true : null;
  } catch {
    return null;
  }
}

/** The base commit `ws untar` made, or null when it failed. */
const untarCommit = (r: WsCallResult): string | null => (r.header?.kind === "ok" && /^[0-9a-f]{40}$/.test(r.header.fields[0] ?? "") ? r.header.fields[0]! : null);

/** Seeds of one workspace start, the first included, when the earlier ones failed in a way that passes; the next starts SEED_RETRY_MS after a failure. */
const SEED_TRIES = 2;
const SEED_RETRY_MS = 15_000;

/**
 * A seed failure that passes: a git command of AutoCraft's clone ended by its time limit (a stalled share; the same command
 * normally takes a second), the exec connection to the pod failing (WorkspaceInfraError, a cluster API error that passes), or
 * a network failure (push-error.ts infraOf). A source over its size limit never does: the same commit is refused again. Nor does
 * a failed git archive of AutoCraft's clone (SourceArchiveError, after withArchive's repair), or a commit the clone still lacks
 * objects of after it (CloneIncompleteError): the same clone fails the same way.
 */
const seedPasses = (e: unknown): boolean => !(e instanceof SourceTooLargeError) && !(e instanceof SourceArchiveError) && !(e instanceof CloneIncompleteError)
  && (infraOf(e) !== null || /killed by SIG[A-Z]+|error dialing backend|\bEOF\b/.test(errText(e)));

/** The error of a `ws` call that failed: a WorkspaceInfraError when the exec connection failed before the command's exit status. */
const wsFailure = (r: WsCallResult, message: string): Error => (r.transport ? new WorkspaceInfraError(502, message) : new Error(message));

async function seed(c: Ctx, id: number): Promise<void> {
  const { db } = c.d;
  const w = await getWorkspace(db, id);
  if (!w || w.state !== "seeding") return;
  const deadline = Date.parse(w.state_at) + SEED_LIMIT_MS;
  if (w.base_commit && w.volume_fresh === 0) return await seedKept(c, w, w.base_commit, deadline);
  // The fetch row recorded for this seed but not yet started or dropped.
  let fetchRow: number | null = null;
  try {
    // A volume made for this start: an earlier seed cut off by a restart (or by a failed archive) may be wiped. A source over the
    // repo's limit, or a commit AutoCraft's clone lacks objects of that a repair did not bring, fails the workspace at once (never
    // tried again, seedPasses): the task that asked for it ends on the named wait (src/task/workspace.ts).
    // The clone repair between the sends (withArchive) is not the untar's time: its limit moves by the time the repair took.
    let sentAt: number | null = null, repairedMs = 0;
    const untar = async (src: SourceTar) => await execWs(db, c.api, id, ["untar"], { tool: "seed", args: { repo: w.repo, sha: w.base_sha, bytes: src.bytes }, stdin: src.open(), timeoutMs: Math.max(10_000, deadline + repairedMs - c.now()) }, c.now);
    const sendSeed = async (src: SourceTar) => {
      const first = await untar(src);
      if (src.failed() || !(first.header?.kind === "error" && first.header.code === "conflict")) return first;
      // An earlier seed was cut off (a restart): start again from an empty tree. In layout 2 /work/src links to the checkout,
      // whose `target` is a mount point that stays.
      const find = w.layout === LAYOUT_CI ? ["find", "/work/src/", "-mindepth", "1", "-maxdepth", "1", "!", "-name", "target", "-exec", "rm", "-rf", "--", "{}", "+"] : ["find", "/work/src", "-mindepth", "1", "-delete"];
      const wipe = await execWs(db, c.api, id, ["run", "300", "--", ...find], { tool: "seed", args: { wipe: true }, timeoutMs: 310_000 }, c.now);
      if (wipe.header?.kind !== "status" || wipe.header.exit !== 0) throw new Error(`could not empty /work/src: ${describeHeader(wipe.header)}`);
      return await untar(src);
    };
    const r = await withArchive(w.repo, w.base_sha, await sourceLimit(db, w.repo), async (src) => {
      if (sentAt !== null) repairedMs += c.now() - sentAt;
      try {
        return await sendSeed(src);
      } finally {
        sentAt = c.now();
      }
    }, { ...(c.d.repairFetch && { fetch: c.d.repairFetch }) });
    const commit = untarCommit(r);
    if (!commit) throw wsFailure(r, `ws untar: ${r.error ?? describeHeader(r.header)}${r.stderr ? `: ${r.stderr.trim().split("\n").pop()}` : ""}`);
    // Before the checkpoint: the files it changes get newer mtimes when it applies.
    // The untar's clone repair is not the checkouts' time either: their limit moves by it too.
    const ci = w.layout === LAYOUT_CI ? await seedCi(c, w, deadline + repairedMs) : {};
    const checkpoint = w.base_commit ? await applyCheckpoint(c, id) : null;
    const applied = checkpoint !== null;
    const restored = !w.base_commit ? null : applied && w.checkpoint_at ? `checkpoint ${w.checkpoint_at}` : "empty";
    await memberOptLevel(c, id);
    // A fresh volume holds none of the tree's dependencies beyond a warm copy: their fetch is recorded before the workspace counts
    // as ready, so the calls that need them wait for it, whoever started the workspace.
    fetchRow = await freshVolumeFetch(c, { ...w, ...ci }, checkpoint);
    const at = new Date(c.now()).toISOString();
    const moved = await moveWorkspace(db, id, ["seeding"], "ready", { base_commit: commit, volume_fresh: 0, resume_tries: 0, ...(restored && { restored, restored_at: at }), ...ci }, c.now());
    const fetching = fetchRow !== null;
    if (fetchRow !== null && moved) {
      (await import("./workspace-fetch.ts")).startSeedFetchOn(db, c.api, w, fetchRow, SRC_ROOT, { now: c.now, defaultImage: c.d.defaultImage, log: (line) => c.d.log(`workspace launcher: ${line} after its ${w.base_commit ? "rebuild" : "seed"}`) });
      fetchRow = null;
    }
    if (moved) {
      await recordPodPhases(db, { kind: "workspace", refId: id, pod: w.pod ?? "", podCreatedAt: w.pod_created_at ?? w.state_at, phases: [{ phase: SEEDED_PHASE, startedAt: at, endedAt: null }] }, c.d.log);
      c.d.log(`workspace launcher: workspace ${id} ${w.base_commit ? `rebuilt from base and ${applied ? `the checkpoint of ${w.checkpoint_at}` : "no checkpoint"}${fetching ? "; its dependencies are being fetched" : ""}` : `ready${fetching ? "; its dependencies are being fetched" : ""}`} (base ${commit.slice(0, 8)})`);
      await workspaceReady(db, w.repo);
    }
    c.state.seedTries.delete(id);
  } catch (e) {
    // One that passes is tried again by a later pass while the row stays seeding (within SEED_LIMIT_MS of its start).
    const tries = (c.state.seedTries.get(id)?.tries ?? 0) + 1;
    if (tries < SEED_TRIES && seedPasses(e) && c.now() + SEED_RETRY_MS < deadline) {
      c.state.seedTries.set(id, { tries, next: c.now() + SEED_RETRY_MS, env: c.env.id });
      c.d.log(`workspace launcher: workspace ${id}: seeding failed in a way that passes (${errText(e)}); trying again in ${SEED_RETRY_MS / 1000} s (try ${tries + 1} of ${SEED_TRIES})`);
      return;
    }
    c.state.seedTries.delete(id);
    await giveUp(c, w, `Seeding failed${tries > 1 ? ` in ${tries} tries` : ""}: ${errText(e)}`);
  } finally {
    // The workspace did not become ready on this seed: no call waits for a fetch that will not run.
    if (fetchRow !== null) await (await import("./workspace-fetch.ts")).dropSeedFetch(db, fetchRow, "the workspace did not become ready on this seed", { now: c.now }).catch((e: unknown) => c.d.log(`workspace launcher: workspace ${id}: ${errText(e)}`));
  }
}

/**
 * Has the session's own builds compile the repository's crates at opt-level 0 (memberOptConfig): reads the workspace
 * members with `cargo metadata` in the pod and writes the config into its CARGO_HOME, which a kept volume keeps. A tree
 * without a cargo workspace, or a CARGO_HOME config it did not write, is left as it is; nothing here fails the seed.
 */
async function memberOptLevel(c: Ctx, id: number): Promise<void> {
  const { db } = c.d;
  try {
    const meta = await execInWorkspace(db, c.api, id, ["cargo", "metadata", "--no-deps", "--offline", "--format-version", "1", "--manifest-path", `${SRC_ROOT}/Cargo.toml`], { maxOut: 16 * 1024 ** 2, timeoutMs: 60_000 });
    const config = meta.exitCode === 0 && !meta.truncated ? memberOptConfig(meta.stdout.toString("utf8")) : null;
    if (!config) return;
    const r = await execInWorkspace(db, c.api, id, ["sh", "-c", MEMBER_OPT_SH, "member-opt", MEMBER_OPT_MARK], { stdin: Buffer.from(config), maxOut: 4096, timeoutMs: 30_000 });
    if (r.exitCode !== 0) c.d.log(`workspace launcher: workspace ${id}: its own crates keep the dev profile's opt-level (${r.exitCode === 3 ? "CARGO_HOME has a config of its own" : `the config was not written: exit ${r.exitCode}`})`);
  } catch (e) {
    c.d.log(`workspace launcher: workspace ${id}: its own crates keep the dev profile's opt-level: ${errText(e)}`);
  }
}

/**
 * Seeding a resume onto a kept volume: the volume holds the tree and every change since the last checkpoint, so it is only
 * checked for the base commit, never seeded or wiped. An unclear answer is asked again until SEED_LIMIT_MS; a volume
 * without the base commit, or no answer in time, sends the workspace back to parked with the volume as it is.
 */
async function seedKept(c: Ctx, w: WorkspaceRow, base: string, deadline: number): Promise<void> {
  const { db } = c.d;
  let why = "no answer";
  for (let i = 0; i < SEED_LIMIT_MS / KEPT_RETRY_MS; i++) {
    try {
      const r = await execWs(db, c.api, w.id, ["run", "60", "--", "git", "cat-file", "-e", `${base}^{commit}`], { tool: "seed", args: { resume: "check" }, timeoutMs: 70_000 }, c.now);
      if (r.header?.kind === "status" && r.header.state === "exited") {
        if (r.header.exit !== 0) return await giveUp(c, w, `The kept volume does not hold the base commit ${base.slice(0, 8)} (git exit ${r.header.exit}); the volume is left as it is`);
        const at = new Date(c.now()).toISOString();
        if (await moveWorkspace(db, w.id, ["seeding"], "ready", { resume_tries: 0, restored: "kept", restored_at: at }, c.now())) {
          await recordPodPhases(db, { kind: "workspace", refId: w.id, pod: w.pod ?? "", podCreatedAt: w.pod_created_at ?? w.state_at, phases: [{ phase: SEEDED_PHASE, startedAt: at, endedAt: null }] }, c.d.log);
          c.d.log(`workspace launcher: workspace ${w.id} resumed on its volume`);
          await workspaceReady(db, w.repo);
        }
        return;
      }
      why = r.error ?? describeHeader(r.header);
    } catch (e) {
      why = errText(e);
    }
    if (c.now() + KEPT_RETRY_MS >= deadline || (await getWorkspace(db, w.id))?.state !== "seeding") break;
    await new Promise((r) => setTimeout(r, KEPT_RETRY_MS));
  }
  const now = await getWorkspace(db, w.id);
  if (now?.state === "seeding") await giveUp(c, now, `The kept volume could not be checked: ${why}`);
}

/** Seeding's layout-2 part on a fresh volume: the gate's checkouts, then the outcome of the warm copy and the checkout's mtimes. */
async function seedCi(c: Ctx, w: WorkspaceRow, deadline: number): Promise<Partial<Pick<WorkspaceRow, "warm" | "warm_commit">>> {
  const prepared = preparedOf(w);
  if (!prepared) throw new Error("the workspace's CI layout is missing its gate");
  // Each checkout's clone repair moves the limit of the checkouts after it as well.
  let repairedMs = 0;
  for (const x of prepared.checkouts) if (x.ref) repairedMs += await putExt(c, w.id, x.repo, x.ref, deadline + repairedMs);
  const warm = warmOf(w);
  return warm ? await warmDone(c, w, warm, true) : {};
}

const EXT_SH = 'set -e; d=/work/ext/$1; find "$d" -mindepth 1 -delete; tar -x -f "/work/.ws/$1.tar" -C "$d" --no-same-owner --no-same-permissions; rm -f "/work/.ws/$1.tar"';

/**
 * Copies a checkout the CI gate mounts at `ref` from AutoCraft's clone into the volume's `ext/<name>`. Returns the time its
 * clone repair took (0 without one).
 */
async function putExt(c: Ctx, id: number, name: string, ref: string, deadline: number): Promise<number> {
  const { db } = c.d;
  // The clone repair between the sends (withArchive) is not the put's time: its limit moves by the time the repair took.
  let sentAt: number | null = null, repairedMs = 0;
  const left = () => Math.max(10_000, deadline + repairedMs - c.now());
  const put = await withArchive(name, ref, EXT_ARCHIVE_MAX_BYTES, async (src) => {
    if (sentAt !== null) repairedMs += c.now() - sentAt;
    try {
      return await execWs(db, c.api, id, ["put", `/work/.ws/${name}.tar`], { tool: "seed", args: { ext: name, ref, bytes: src.bytes }, stdin: src.open(), timeoutMs: left() }, c.now);
    } finally {
      sentAt = c.now();
    }
  }, { ...(c.d.repairFetch && { fetch: c.d.repairFetch }) });
  if (put.header?.kind !== "ok") throw new Error(`${name} could not be copied in: ${put.error ?? describeHeader(put.header)}`);
  const r = await execWs(db, c.api, id, ["run", "300", "--", "sh", "-c", EXT_SH, "ext", name], { tool: "seed", args: { ext: name, unpack: true }, timeoutMs: 310_000 }, c.now);
  if (r.header?.kind !== "status" || r.header.state !== "exited" || r.header.exit !== 0) throw new Error(`${name} could not be unpacked (${r.error ?? describeHeader(r.header)})`);
  return repairedMs;
}

/** The row's `warm` with seeding's note (and `more`), and its `warm_commit`. */
type WarmDone = (note: string, commit: string | null, more?: Pick<WorkspaceWarm, "crates">) => Partial<Pick<WorkspaceRow, "warm" | "warm_commit">>;

/**
 * What warm-copy did in the current pod (its mark on the volume), as the row's note: the copy's size and time, or why it
 * started cold. With `mtimes` (a fresh checkout) it then sets the checkout's mtimes against the warm commit: every file old
 * and the changed ones new when the version is trimmed and the list is known, else every file new.
 */
async function warmDone(c: Ctx, w: WorkspaceRow, warm: WorkspaceWarm, mtimes: boolean): Promise<Partial<Pick<WorkspaceRow, "warm" | "warm_commit">>> {
  const { db } = c.d;
  const at = new Date(c.now()).toISOString();
  const done: WarmDone = (note, commit, more) => {
    c.d.log(`workspace launcher: workspace ${w.id}: ${note}`);
    return { warm: JSON.stringify({ ...warm, ...more, note, at } satisfies WorkspaceWarm), warm_commit: commit };
  };
  const use = warm.use;
  if (!use) return done(warm.why ? `started cold: ${warm.why}` : "kept its volume's target", mtimes ? null : w.warm_commit);
  if (use.cargoOnly) return await cratesDone(c, w, warm, use, done);
  const raw = await execInWorkspace(db, c.api, w.id, ["cat", `/work/${COPY_MARK_FILE}`], { maxOut: 4096, timeoutMs: 30_000 });
  const mark = raw.exitCode === 0 ? parse<CopyMark>(raw.stdout.toString("utf8")) : null;
  if (mark?.state !== "done" || mark.commit !== use.commit) return done(`started cold: ${mark?.why ?? "the warm copy left no result"}`, null);
  let how = "";
  if (mtimes) {
    const ch = mark.trimmed ? await warmChanges(w.repo, use.commit, w.base_sha).catch((e: Error) => ({ error: errText(e) })) : null;
    let list = ch && "files" in ch && ch.files ? { files: ch.files, dirs: ch.dirs ?? [] } : null;
    if (list) {
      const put = async (file: string, paths: string[]) => {
        const r = await execWs(db, c.api, w.id, ["put", file], { tool: "seed", args: { warm: "changed", paths: paths.length }, stdin: Buffer.from(paths.join("\0")), timeoutMs: 120_000 }, c.now);
        if (r.header?.kind !== "ok") throw new Error(`the changed-file list could not be copied in: ${r.error ?? describeHeader(r.header)}`);
      };
      try {
        await put(WARM_CHANGED_FILES, list.files);
        await put(WARM_CHANGED_DIRS, list.dirs.map((d) => d || "."));
      } catch (e) {
        list = null;
      }
    }
    const mode = list ? "list" : "all";
    const r = await execWs(db, c.api, w.id, ["run", "600", "--", "sh", "-c", WARM_MTIMES_SH, "mtimes", mode], { tool: "seed", args: { warm: "mtimes", mode }, timeoutMs: 610_000 }, c.now);
    if (r.header?.kind !== "status" || r.header.state !== "exited" || r.header.exit !== 0) throw new Error(`the checkout's mtimes could not be set (${r.error ?? describeHeader(r.header)})`);
    how = list ? `; ${list.files.length} files changed since ${use.commit.slice(0, 12)}`
      : `; every file counts as changed (${!mark.trimmed ? "the version may hold units its build did not check" : ch && "error" in ch ? `no list of changed files: ${ch.error}` : "too many files changed"})`;
  }
  return done(`warm copy ${((mark.bytes ?? use.bytes) / 1e9).toFixed(1)} GB in ${Math.round(mark.secs ?? 0)} s from ${use.key}@${use.commit.slice(0, 12)} on ${use.node} (${use.target === "pvc" ? "volume" : "memory"})${how}`, use.commit);
}

/**
 * The outcome of a copy of CARGO_HOME only (the target started cold): its mark on the volume names the version it copied, which
 * the row keeps as `crates` when it was built with the workspace's toolchain, so the seed's fetch runs only when the base
 * commit's Cargo.lock files differ from that version's.
 */
async function cratesDone(c: Ctx, w: WorkspaceRow, warm: WorkspaceWarm, use: WarmUse, done: WarmDone): Promise<Partial<Pick<WorkspaceRow, "warm" | "warm_commit">>> {
  const raw = await execInWorkspace(c.d.db, c.api, w.id, ["cat", `/work/${CARGO_MARK_FILE}`], { maxOut: 4096, timeoutMs: 30_000 });
  const mark = raw.exitCode === 0 ? parse<{ commit?: string }>(raw.stdout.toString("utf8")) : null;
  const cold = `started cold: ${warm.why ?? "the target has no warm version"}`;
  if (mark?.commit !== use.commit) return done(`${cold}; CARGO_HOME was not copied from ${use.key}@${use.commit.slice(0, 12)}`, null);
  // A version of another toolchain still saves the downloads, but the seed's fetch runs anyway: only `crates` skips it.
  return done(`${cold}; CARGO_HOME copied from ${use.key}@${use.commit.slice(0, 12)} on ${use.node}`, null, use.sameToolchain ? { crates: use.commit } : {});
}

/**
 * The dependency fetch a tree seeded on a fresh volume needs (src/build/workspace-fetch.ts seedFetchNeed, against the base commit
 * and the applied `checkpoint`): its running seed row, recorded now and started once the workspace is ready, or null when none is
 * needed or there is no crate mirror (recorded as such for the session, and logged). Loaded here: the fetch module imports this one.
 */
async function freshVolumeFetch(c: Ctx, w: WorkspaceRow, checkpoint: Uint8Array | null): Promise<number | null> {
  const f = await import("./workspace-fetch.ts");
  const need = await f.seedFetchNeed(c.d.db, w, w.base_sha, { lockChanged: checkpoint !== null && f.touchesCargoLock(checkpoint) });
  if (need === "no-mirror") {
    await f.recordNoMirror(c.d.db, w.id, SRC_ROOT, { now: c.now });
    c.d.log(`workspace launcher: workspace ${w.id}: seeded on a new volume without its crates: the environment has no crate mirror to fetch them through`);
  }
  if (need !== "fetch") return null;
  return await f.recordSeedFetch(c.d.db, w.id, SRC_ROOT, { now: c.now, launcher: true });
}

/** Applies the stored checkpoint to a rebuilt tree: the diff applied, or null when there is none. Throws when it does not apply. */
async function applyCheckpoint(c: Ctx, id: number): Promise<Uint8Array | null> {
  const { db } = c.d;
  const diff = await getCheckpoint(db, id);
  if (!diff?.length) return null;
  const put = await execWs(db, c.api, id, ["put", RESUME_FILE], { tool: "seed", args: { resume: "checkpoint", bytes: diff.length }, stdin: Buffer.from(diff), timeoutMs: 120_000 }, c.now);
  if (put.header?.kind !== "ok") throw new Error(`the checkpoint could not be copied in: ${put.error ?? describeHeader(put.header)}`);
  const r = await execWs(db, c.api, id, ["run", "300", "--", "git", "apply", "--binary", "--whitespace=nowarn", RESUME_FILE], { tool: "seed", args: { resume: "apply" }, timeoutMs: 310_000 }, c.now);
  if (r.header?.kind !== "status" || r.header.state !== "exited" || r.header.exit !== 0) {
    throw new Error(`the checkpoint does not apply (${r.error ?? describeHeader(r.header)})${r.output.trim() ? `: ${clean(r.output.trim().split("\n").pop())}` : ""}`);
  }
  return diff;
}

// ---- checkpoints and parking -------------------------------------------------------

/**
 * Stores the workspace's diff against its base commit. Problems are recorded on the row and never fail the workspace; false then,
 * and when nothing was stored. Both writes hold only while the row is at the tree the diff was read from: a reseed or a restore
 * meanwhile (a new base commit or restored_at) makes the diff stale.
 */
async function checkpoint(c: Ctx, id: number): Promise<boolean> {
  const { db } = c.d;
  const w = await getWorkspace(db, id);
  if (w?.state !== "ready" || !w.base_commit) return false;
  const same = { base_commit: w.base_commit, restored_at: w.restored_at };
  // While checkpoint_error is set the volume holds work no checkpoint has, so it is not deleted with time or dropped with a lost node.
  const problem = async (why: string) => {
    await patchWorkspaces(db, [{ id, whereState: ["ready"], where: same, set: { error: `checkpoint: ${why}`.slice(0, 300), checkpoint_error: why.slice(0, 300), updated_at: new Date(c.now()).toISOString() } }]);
    c.d.log(`workspace launcher: workspace ${id}: checkpoint: ${why}`);
    return false;
  };
  try {
    const r = await execWs(db, c.api, id, ["run", "300", "--", "sh", "-c", CHECKPOINT_SH, "checkpoint", w.base_commit], { tool: "checkpoint", timeoutMs: 310_000 }, c.now);
    if (r.header?.kind !== "status" || r.header.state !== "exited" || r.header.exit !== 0) {
      return await problem(`the diff failed (${r.error ?? describeHeader(r.header)})${r.output.trim() ? `: ${clean(r.output.trim().split("\n").pop())}` : ""}`);
    }
    const raw = await execInWorkspace(db, c.api, id, ["head", "-c", String(MAX_CHECKPOINT_BYTES + 1), CHECKPOINT_FILE], { maxOut: MAX_CHECKPOINT_BYTES + 1, timeoutMs: 120_000 });
    if (raw.exitCode !== 0) return await problem(`the diff could not be read (${raw.error ?? `exit ${raw.exitCode}`})`);
    if (raw.stdout.length > MAX_CHECKPOINT_BYTES) return await problem(`the diff is over ${MAX_CHECKPOINT_BYTES / 1024 ** 2} MiB; the previous checkpoint is kept`);
    const at = new Date(c.now()).toISOString();
    return await patchWorkspaces(db, [{ id, whereState: ["ready"], where: same, set: { checkpoint: raw.stdout, checkpoint_at: at, checkpoint_error: null, error: null, updated_at: at } }]) > 0;
  } catch (e) {
    return await problem(errText(e));
  }
}

/**
 * Checkpoints and parks a ready workspace. It counts as a park in flight (WorkspaceState.parking) from its call, before its first
 * await, so the pass that started it sees it, until it ends, parked or not.
 */
async function park(c: Ctx, id: number, why: string, still?: () => Promise<boolean>): Promise<void> {
  c.state.parking.set(id, { env: c.env.id });
  try {
    const saved = await checkpoint(c, id);
    if (still && !await still()) return;
    if (!saved) c.d.log(`workspace launcher: workspace ${id}: parking without a new checkpoint; its volume is kept until one succeeds`);
    const w = await getWorkspace(c.d.db, id);
    if (w?.state !== "ready") return;
    if (!await moveWorkspace(c.d.db, id, ["ready"], "parked", { pod: null }, c.now())) return;
    if (w.pod) await c.api.deletePod(c.s.namespace, w.pod).catch((e: Error) => c.d.log(`workspace launcher: delete pod ${w.pod}: ${e.message}`));
    c.d.log(`workspace launcher: workspace ${id} parked: ${why}`);
    await freed(c, "ready");
  } finally {
    c.state.parking.delete(id);
  }
}
