// The narrow re-check of a woken item (src/item/reduce.ts stepNow): an item a re-check key woke reads only the state of the
// thing its wait names, and keeps its wait without loading its facts while that state says next() would give the same wait.
// Conservative: a kind or a case not covered here, and any input missing, means the full step.
import type { Db } from "../db/index.ts";
import { itemId, type ItemKey, type ItemRow, type PodFacts, type RecheckKey, type Tries, type TriesKey, type Wait } from "./contract.ts";
import { HARNESS_KINDS, type HealthLayer, type Task, type TaskKind } from "../task/contract.ts";
import { loadItems } from "../data/mirror/index.ts";
import { loadItemRows } from "../data/item/index.ts";
import { liveTasksMany, triesAtMany } from "../data/task/index.ts";
import { isSessionEnvProblem } from "../build/envs.ts";
import { loadTrackedRepos, loadTrips, OUTSIDE_SURGE_KEY, readConfig } from "../data/control/index.ts";
import { loadEnvs } from "../data/build/index.ts";
import { loadQuiet } from "../data/security/index.ts";
import { isOutsideAuthor, loadInsiders } from "../data/intake/index.ts";
import { aheadFor, type AheadView } from "../runner/core-route.ts";
import { loadCoreHealth } from "../runner/core-health.ts";
import { itemRoutes, layerHealthyNow, liveOf, loadPool, pausesOf, podsOf } from "./facts.ts";
import { runnerWait } from "./next.ts";
import { redMainHead } from "./red-main.ts";

/**
 * What next() (queuedHold) checks before the pod and the runner of a queued task, read for the item: its live tasks, the pipeline
 * and repo switches, the active trips and its tries.
 */
type Holds = { live: readonly Task[]; pipelineOn: boolean; repoOn: boolean; trips: ReadonlySet<string>; tries: Partial<Record<TriesKey, Tries>> };

/**
 * What a woken item's wait depends on, read for its key alone (readWaitState):
 * - `item`: the mirror's state of the item waited on (`OPEN`, `MERGED`, `CLOSED`; null: not mirrored).
 * - `pod`: the workspace pool as the facts read it (podsOf, with the item's own held workspace), and the holds next() checks
 *   before it (Holds).
 * - `runner`: the routing pass ahead (aheadFor), whether the PR is quiet, and whether its branch is a red-main branch (whose
 *   routing the full step reads); the workspace pool and the holds next() checks before the runner (Holds).
 * - `infra`: whether the layer's check passes, whether it has a stored check, the newest release of new code, and on the pod and
 *   workspace layers the session environment's stalled volume provisioner and whether the pool is misconfigured; and the holds
 *   next() checks before it (Holds).
 * - `paused`: the pipeline switch, the repo's switch, the active trips, whether the item's author is outside (read for a surge
 *   wait only; null: not read), and whether its branch is a red-main branch.
 * - `access`: nothing; no access wait holds (waitHolds).
 */
export type WaitState =
  | { kind: "item"; state: string | null }
  | ({ kind: "pod"; pods: PodFacts } & Holds)
  | ({ kind: "runner"; ahead: AheadView; quiet: boolean; redBranch: boolean; pods: PodFacts } & Holds)
  | ({ kind: "infra"; healthy: boolean; checked: boolean; releasedAt: string | null; volumes?: string; misconfigured?: string } & Holds)
  | { kind: "paused"; pipelineOn: boolean; repoOn: boolean; trips: ReadonlySet<string>; outside: boolean | null; redBranch: boolean }
  | { kind: "access" };

/** `<repo>#<n>` as an item; null for any other ref (a batch). */
function itemOfRef(ref: string): ItemKey | null {
  const at = ref.lastIndexOf("#");
  const number = at > 0 ? Number(ref.slice(at + 1)) : NaN;
  return Number.isInteger(number) && number > 0 ? { repo: ref.slice(0, at), number } : null;
}

const POOL_LAYERS: readonly HealthLayer[] = ["pod", "workspace"];

/**
 * What the narrow re-checks of one wave read (readWaitState), for the woken items `keyed`: each read is made once, when the first
 * item that needs it asks, for every item of the wave at once. The pool, the environments, the settings, the trips, the core health
 * and the routing pass are the same for every item; the live tasks, mirror rows, core rows, tries and quiet marks are read for all
 * the items in one statement each. A re-check that wakes K items thus reads what it reads for one.
 */
export function waitReads(db: Db, keyed: readonly { item: ItemKey; on: RecheckKey }[], at: string) {
  const nowMs = Date.parse(at);
  const items = [...new Map(keyed.map((x) => [itemId(x.item), x.item] as const)).values()];
  const once = <T>(read: () => Promise<T>): (() => Promise<T>) => {
    let p: Promise<T> | undefined;
    return () => (p ??= read());
  };
  const others = [...new Map(keyed.flatMap((x) => {
    const other = x.on.kind === "item" ? itemOfRef(x.on.ref) : null;
    return other ? [[itemId(other), other] as const] : [];
  })).values()];
  const surge = items.filter((i) => keyed.some((x) => itemId(x.item) === itemId(i) && x.on.kind === "paused" && x.on.ref === "surge"));
  const live = once(() => liveTasksMany(db, items));
  const mirror = once(() => loadItems(db, items, "pr"));
  const rows = once(() => loadItemRows(db, items));
  const cfg = once(() => readConfig(db, ["pipeline_enabled"]));
  const tracked = once(() => loadTrackedRepos(db, [...new Set(items.map((i) => i.repo))]));
  const trips = once(() => loadTrips(db, { active: true }));
  const health = once(() => loadCoreHealth(db));
  const refs = once(() => loadItems(db, others, "ref"));
  const text = once(() => loadItems(db, surge, "text"));
  const insiders = once(() => loadInsiders(db));
  // The tries of every item, from the mirror's heads and the core rows' tries starts, with the newest release of new code.
  const tries = once(async () => {
    const [m, r, h] = await Promise.all([mirror(), rows(), health()]);
    return await triesAtMany(db, items.map((item) => {
      const row = r.get(itemId(item));
      return { item, head: row?.kind === "pr" ? m.get(itemId(item))?.head_oid ?? null : null, since: row?.triesSince ?? null };
    }), h.releasedAt ?? null);
  });
  /** The pipeline switch, the item's repo switch and the active trips. */
  const switches = async (item: ItemKey): Promise<Pick<Holds, "pipelineOn" | "repoOn" | "trips">> => {
    const [c, t, tr] = await Promise.all([cfg(), tracked(), trips()]);
    return { pipelineOn: c.pipelineEnabled, repoOn: t.get(item.repo)?.on ?? false, trips: new Set(tr.keys()) };
  };
  return {
    pool: once(() => loadPool(db, nowMs)),
    envs: once(() => loadEnvs(db, { enabled: true, nowMs })),
    ahead: once(() => aheadFor(db, nowMs)),
    quiet: once(() => loadQuiet(db, items.map(itemId))),
    mirror, health, switches,
    /** The holds next() checks before the pod and the runner, for the item (Holds). */
    async holds(item: ItemKey): Promise<Holds> {
      const id = itemId(item);
      const [l, sw, rs] = await Promise.all([live(), switches(item), tries()]);
      return { live: l.get(id) ?? [], ...sw, tries: rs.get(id) ?? {} };
    },
    /** The mirror row of `other`, an item a woken item waits on. */
    async ref(other: ItemKey) {
      return (await refs()).get(itemId(other));
    },
    /** Whether the item's author is outside (src/data/intake isOutsideAuthor). */
    async outside(item: ItemKey): Promise<boolean> {
      const [t, ins] = await Promise.all([text(), insiders()]);
      const author = t.get(itemId(item));
      return !!author && isOutsideAuthor(author, ins);
    },
  };
}

/** What one wave of re-checks woken by their keys reads (waitReads). */
export type WaitReads = ReturnType<typeof waitReads>;

/** The workspace pool as the facts read it, with the item's own held workspace. */
async function podsFor(reads: WaitReads, item: ItemKey): Promise<PodFacts> {
  const { envs, pool } = await reads.pool();
  return podsOf(envs, { active: pool.active, holds: pool.holders.has(itemId(item)) });
}

/**
 * Reads what `on`, the key that woke `item`, names (WaitState): a few statements, issued at once so they join the caller's
 * `db.together` wave; with `reads` (waitReads over the wave's items), what the wave's items share is read once for all of them.
 * Null for a key whose wait always takes the full step (ci, github, author, backoff, a batch item, a build pool, the harness layer).
 */
export async function readWaitState(db: Db, item: ItemKey, on: RecheckKey, at: string, reads: WaitReads = waitReads(db, [{ item, on }], at)): Promise<WaitState | null> {
  switch (on.kind) {
    case "item": {
      const other = itemOfRef(on.ref);
      if (!other) return null;
      const row = await reads.ref(other);
      return { kind: "item", state: row?.state ?? null };
    }
    case "pod": {
      if (on.ref !== `workspace:${item.repo}`) return null;
      const [pods, holds] = await Promise.all([podsFor(reads, item), reads.holds(item)]);
      return { kind: "pod", pods, ...holds };
    }
    case "runner": {
      const id = itemId(item);
      const [holds, ahead, quiet, mirror, pods] = await Promise.all([reads.holds(item), reads.ahead(), reads.quiet(), reads.mirror(), podsFor(reads, item)]);
      return { kind: "runner", ahead, quiet: quiet.has(id), redBranch: !!redMainHead(mirror.get(id)?.head_ref ?? ""), pods, ...holds };
    }
    case "infra": {
      const layer = on.ref;
      if (layer === "harness") return null;
      const core = await reads.health();
      const [healthy, envs, holds] = await Promise.all([layerHealthyNow(layer, db), POOL_LAYERS.includes(layer) ? reads.envs() : Promise.resolve(null), reads.holds(item)]);
      const { volumes, misconfigured } = envs ? podsOf(envs) : { volumes: undefined, misconfigured: undefined };
      return {
        kind: "infra", healthy, checked: core.layers[layer] !== undefined, releasedAt: core.releasedAt ?? null,
        ...(volumes !== undefined && { volumes }), ...(misconfigured !== undefined && { misconfigured }), ...holds,
      };
    }
    case "paused": {
      const by = on.ref.startsWith("switch:") || on.ref === "surge" || on.ref.startsWith("breaker:");
      if (!by) return null;
      const surge = on.ref === "surge";
      const [sw, mirror, outside] = await Promise.all([reads.switches(item), reads.mirror(), surge ? reads.outside(item) : Promise.resolve(null)]);
      return { kind: "paused", ...sw, outside, redBranch: !!redMainHead(mirror.get(itemId(item))?.head_ref ?? "") };
    }
    case "access":
      return { kind: "access" };
    default:
      return null;
  }
}

/**
 * Whether next() over the item's full facts would give the row's wait again, as far as `state` (read for key `on`) tells: the row
 * waits on `on`, and the thing it names has not moved. Only true where that is certain from `state` and the row. A key reaches an
 * item only through its stored wait's kind and ref, so a change to an earlier hold of next() does not wake a wait of a later
 * kind: the pod, runner and infra checks read those holds too (Holds, nothingEarlierHolds, pausedOrHeld). Pure.
 * - item: the item waited on (an implementation PR, a blocker, an upstream PR) is open in the mirror.
 * - pod: the item has queued tasks and nothing next() checks before the pod holds any of them, the session environment is set up,
 *   has no free slot for a pushing or a read-only task, and is as healthy as the wait says.
 * - runner: the waiting task is still queued, nothing next() checks before the runner holds it, and its route, rebuilt as the
 *   facts build it, gives the same wait.
 * - infra: a wait with no end while the layer's check still fails (on the pod and workspace layers, with the same stalled
 *   provisioner), before its `until` when it names one; a misconfigured session pool's wait while the pool is still misconfigured
 *   the same way; a wait that ends at a time on another layer while that time is ahead, the layer passes and has the same kind of
 *   check, and no new code came since it began. A deploy wait takes the full step. A wait of a task holds only while the task is
 *   queued and no pause, source size, incomplete clone or missing packages holds it.
 * - paused: the switch, surge or breaker pause covering the wait's step is still the one the wait names.
 * - access: never: no step makes an access wait any more, so the full step leaves it.
 */
export function waitHolds(row: ItemRow, on: RecheckKey, state: WaitState | null, now: string): boolean {
  const w = row.wait;
  if (!state || row.state !== "waiting" || !w || w.kind !== on.kind || w.ref !== on.ref || state.kind !== w.kind) return false;
  switch (w.kind) {
    case "item":
      return state.kind === "item" && itemOfRef(w.ref) !== null && state.state === "OPEN";
    case "pod": {
      if (state.kind !== "pod" || w.detail.pool !== "workspace" || w.ref !== `workspace:${row.item.repo}`) return false;
      // The wait names no task: it holds while some task is queued and none is held by what comes before the pod.
      const queued = state.live.filter((t) => t.state === "queued");
      if (!queued.length || !queued.every((t) => nothingEarlierHolds(row, t, state, now))) return false;
      const p = state.pods;
      return !p.misconfigured && !p.workspace && !(p.readOnly ?? p.workspace) && p.unhealthy === w.detail.unhealthy && p.volumes === w.detail.volumes;
    }
    case "runner": {
      if (state.kind !== "runner" || (row.kind === "pr" && state.redBranch)) return false;
      const id = w.detail.taskId;
      const task = id === undefined ? undefined : state.live.find((t) => t.id === id);
      if (!task || task.state !== "queued" || task.kind !== w.detail.task || HARNESS_KINDS.includes(task.kind)) return false;
      if (!nothingEarlierHolds(row, task, state, now)) return false;
      const p = state.pods;
      if (p.misconfigured || !(task.pushes ? p.workspace : p.readOnly ?? p.workspace)) return false;
      const routes = itemRoutes(state.ahead, row, liveOf(state.live), { quiet: row.kind === "pr" && state.quiet, redMain: false });
      return sameWaitBody(runnerWait(task, { item: row.item, row, now, ...routes }, id), w);
    }
    case "infra": {
      if (state.kind !== "infra") return false;
      const d = w.detail, pool = POOL_LAYERS.includes(d.layer);
      if (d.layer !== w.ref || d.layer === "harness") return false;
      if (d.taskId !== undefined) {
        const task = state.live.find((t) => t.id === d.taskId);
        if (!task || task.state !== "queued" || pausedOrHeld(row, task, state)) return false;
      }
      if (d.ends === undefined) {
        // A misconfigured session pool's wait ends when the environments are fixed, whatever the stored check says.
        if (d.layer === "workspace" && d.error !== undefined && isSessionEnvProblem(d.error)) return state.misconfigured === d.error;
        // A wait that names the time its rerun goes holds only before it.
        if (d.until !== undefined && !(Date.parse(now) < Date.parse(d.until))) return false;
        return !state.healthy && (pool ? state.volumes : undefined) === d.volumes;
      }
      if (d.ends === "deploy" || pool || !state.healthy || d.until === undefined || !(Date.parse(now) < Date.parse(d.until))) return false;
      if (state.checked !== (d.ends === "check")) return false;
      return state.releasedAt === null || state.releasedAt <= w.since;
    }
    case "paused": {
      if (state.kind !== "paused" || state.redBranch) return false;
      const d = w.detail;
      if ((d.by !== "switch" && d.by !== "surge" && d.by !== "breaker") || d.step === undefined) return false;
      // The surge comes before a breaker: without the author read, a tripped surge leaves the answer to the full step.
      if (state.outside === null && d.by !== "switch" && state.trips.has(OUTSIDE_SURGE_KEY)) return false;
      const pauses = pausesOf({ row, repo: row.item.repo, repoOn: state.repoOn, pipelineOn: state.pipelineOn, outside: state.outside ?? false, trips: state.trips, mergeLimit: null });
      const p = pauses[d.step as TaskKind | "merge"];
      return !!p && p.ref === w.ref && p.by === d.by;
    }
    default:
      return false;
  }
}

/**
 * Whether a pause covers the queued `task`'s kind, or its tries hold it on a source size, an incomplete clone or packages its
 * toolchain image lacks, or either is unknown: a tripped surge (who is outside is not read).
 */
function pausedOrHeld(row: ItemRow, task: Task, h: Holds): boolean {
  if (h.trips.has(OUTSIDE_SURGE_KEY)) return true;
  if (pausesOf({ row, repo: row.item.repo, repoOn: h.repoOn, pipelineOn: h.pipelineOn, outside: false, trips: h.trips, mergeLimit: null })[task.kind]) return true;
  return Object.values(h.tries).some((t) => t && (t.lastSource || t.lastClone || t.lastPackages));
}

/**
 * Whether none of the holds next() (queuedHold) checks before the pod applies to the queued `task`, as far as `h` tells: no pause,
 * source size, incomplete clone or missing packages (pausedOrHeld), no infra failure or AutoCraft's own fault in its tries, no
 * backoff, and no upstream pull request of an autorepin.
 */
function nothingEarlierHolds(row: ItemRow, task: Task, h: Holds, now: string): boolean {
  if (pausedOrHeld(row, task, h)) return false;
  if (Object.values(h.tries).some((t) => t && (t.lastFault || t.lastLayer !== undefined))) return false;
  if (task.notBefore && task.notBefore > now) return false;
  return !(task.kind === "do" && task.trigger.preset === "autorepin");
}

/** Two waits alike but for their start: kind, ref, time and detail, with absent and undefined fields the same. */
export function sameWaitBody(a: Wait, b: Wait): boolean {
  const body = (w: Wait) => canonical({ kind: w.kind, ref: w.ref, until: "until" in w ? w.until : undefined, detail: w.detail });
  return body(a) === body(b);
}

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    const keys = Object.keys(v).filter((k) => (v as Record<string, unknown>)[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}
