// The reads of the wait line (src/sched/wait-line.ts) for a batch of items: each item's resource from its own state, and only the
// dispatcher readings those resources need, side by side. The routing pass is this process's last one (cachedAhead), else one
// run here over the same inputs (aheadOf); the model queue is the reading the views made (queueViewIn); the build queue is the
// claim's own candidates (loadClaimInputs) that some environment taking builds would take (claimable). A part that fails is
// logged and gives no line for its resource: never a guessed one.
import type { Db } from "../db/index.ts";
import type { ItemRow } from "../item/contract.ts";
import { loadClaimInputs, loadEnvs, loadWorkspacePass, type ClaimInputs, type EnvRecord, type TaskRecord } from "../data/build/index.ts";
import { loadPaceRooms, readConfig, SETTINGS, type Config } from "../data/control/index.ts";
import { loadWaitRows } from "../data/sched/index.ts";
import { envSettings, workspaceSlotsOf } from "../build/envs.ts";
import { claimable, claimConfigKeys, claimRefusal, kubeOf, refusalText } from "../build/choose.ts";
import { itemSessionOf, POD_STATES } from "../build/workspaces.ts";
import { workspacePool } from "../item/facts.ts";
import { sessionEnvs } from "../build/slot-promises.ts";
import type { QueuedCall, ReadyRunner } from "../remote/queue-view.ts";
import type { RemoteView } from "../remote/view.ts";
import { t } from "../i18n/index.ts";
import { aheadOf, cachedAhead, keepAhead, loadRouteView, queuedCands, type AheadView } from "../runner/core-route.ts";
import {
  budgetKey, buildRecord, buildTaskRecord, callRecord, callRoom, claimRecord, githubRecord, launchRecord, routeRecord, type BuildRoom, type LaunchRow, type WaitRecord,
} from "./wait-line.ts";

/**
 * One item to place: its row, its running task's queued model call (as queueViewIn read it), its run's workspace while that is
 * requested, and the queued build task its run's gate waits on (`build`, absent when none).
 */
export type WaitAsk = { id: string; row: ItemRow; call: QueuedCall | null; workspace: { id: number; envId: string } | null; build?: { id: number; step: string; queuedAt: string } | null };
/** The model queue reading the views made: the runners and the calls queueViewIn gave. */
export type CallReading = { v: RemoteView; runners: readonly ReadyRunner[] };

type Need =
  | { kind: "runner" } | { kind: "build" } | { kind: "build-task"; task: { id: number; step: string; queuedAt: string } } | { kind: "claim" } | { kind: "github"; ref: string }
  | { kind: "launch"; workspace: { id: number; envId: string } } | { kind: "call"; call: QueuedCall };

/** What an item waits on that has a queue: from its wait while waiting, from its run while working; null for anything else (an author, CI, a pause). */
export function needOf(a: { row: Pick<ItemRow, "state" | "wait">; call: QueuedCall | null; workspace: WaitAsk["workspace"]; build?: WaitAsk["build"] }): Need | null {
  const { row } = a;
  // A run whose gate waits on its own queued build task waits on that task, whatever Task Runner claimed the run.
  if (row.state === "working" && a.build) return { kind: "build-task", task: a.build };
  // A working item's other queued tasks wait in the routing pass too (aheadOf takes the tasks of working items): routeRecord gives none for an item with no task in the pass.
  if (row.state === "working") return a.workspace ? { kind: "launch", workspace: a.workspace } : a.call ? { kind: "call", call: a.call } : { kind: "runner" };
  if (row.state !== "waiting" || !row.wait) return null;
  const w = row.wait;
  switch (w.kind) {
    case "runner": return { kind: "runner" };
    case "ci": return w.detail.build ? { kind: "build" } : null;
    case "pod": return w.ref.startsWith("build:") ? { kind: "build" } : w.detail.workspaceId == null && w.detail.unhealthy == null ? { kind: "claim" } : null;
    case "github": return w.detail.what === "budget" && w.ref.startsWith("budget:") ? { kind: "github", ref: w.ref } : null;
    default: return null;
  }
}

const settled = async <T>(what: string, p: () => Promise<T>): Promise<T | null> => {
  try {
    return await p();
  } catch (e) {
    console.error(`wait line: ${what}: ${(e as Error)?.message ?? e}`);
    return null;
  }
};

/** Per item id, its wait record; an item with no queue to place it in, or whose resource could not be read, has none. */
export async function waitRecords(db: Db, asks: readonly WaitAsk[], o: { nowMs: number; calls: CallReading | null }): Promise<Map<string, WaitRecord>> {
  const out = new Map<string, WaitRecord>();
  const needs = asks.flatMap((a) => {
    const n = needOf(a);
    return n ? [{ a, n }] : [];
  });
  if (!needs.length) return out;
  const nowMs = o.nowMs;
  const has = (k: Need["kind"]): boolean => needs.some((x) => x.n.kind === k);
  const launchEnvs = [...new Set(needs.flatMap((x) => (x.n.kind === "launch" ? [x.n.workspace.envId] : [])))];
  const budgets = [...new Set(needs.flatMap((x) => (x.n.kind === "github" ? [x.n.ref] : [])))];
  const [ahead, rows, envs, launches, park, rooms] = await db.together(() => Promise.all([
    has("runner") ? settled("routing pass", () => routingPass(db, nowMs)) : null,
    has("claim") || has("github") ? settled("queues", () => loadWaitRows(db, { claims: has("claim"), paced: has("github") })) : null,
    has("build") || has("build-task") || has("claim") || has("launch") ? settled("environments", () => loadEnvs(db, { nowMs })) : null,
    launchEnvs.length ? settled("workspaces", async () => new Map(await Promise.all(launchEnvs.map(async (env) => [env, await loadWorkspacePass(db, env, nowMs)] as const)))) : null,
    has("launch") ? settled("settings", () => readConfig(db, [SETTINGS.workspaceWaitPark.name])) : null,
    budgets.length ? settled("write budgets", () => loadPaceRooms(db, budgets.flatMap((r) => budgetKey(r) ?? []), nowMs)) : null,
  ]));
  const [claimRoom, builds] = await db.together(() => Promise.all([
    has("claim") && envs ? settled("workspace pool", () => poolRoom(db, envs, nowMs)) : null,
    (has("build") || has("build-task")) && envs ? settled("build claim", () => buildQueue(db, envs, nowMs)) : null,
  ]));
  const build = envs ? buildRoom(envs) : null;
  for (const { a, n } of needs) {
    const item = a.row.item;
    const rec = ((): WaitRecord | null => {
      switch (n.kind) {
        case "runner": return ahead ? routeRecord(ahead, item, sinceOf(a.row)) : null;
        case "build": return builds ? buildRecord(builds.claimable, item, build) : null;
        case "build-task": {
          // No environment taking builds at all: every queued build task waits for one.
          if (!builds) return envs && !envs.some(takesBuilds) ? buildTaskRecord([], n.task, { reason: noBuildEnv(), priority: null }, build) : null;
          const at = builds.candidates.find((x) => x.id === n.task.id);
          const reason = at ? builds.refused.get(at.id) : undefined;
          return buildTaskRecord(builds.claimable, n.task, at && reason !== undefined ? { reason, priority: at.priority } : null, build);
        }
        case "claim": return rows ? claimRecord(rows.claims, item, claimRoom) : null;
        case "github": {
          if (!rows) return null;
          const key = budgetKey(n.ref);
          return githubRecord(rows.paced, item, n.ref, key && rooms ? rooms.get(`${key.identity}\t${key.owner}`) ?? null : null);
        }
        case "launch": {
          const pass = launches?.get(n.workspace.envId);
          if (!pass || !park) return null;
          const live: LaunchRow[] = pass.rows.map((w) => ({ id: Number(w.id), state: w.state, stateAt: w.state_at, session: itemSessionOf(w) !== null }));
          const env = envs?.find((e) => e.id === n.workspace.envId);
          const room = env ? { busy: live.filter((w) => (POD_STATES as readonly string[]).includes(w.state)).length, total: workspaceSlotsOf(env) } : null;
          return launchRecord(live, n.workspace.id, park.workspaceWaitPark ? (w) => pass.bound.get(w.id) ?? null : null, room);
        }
        case "call": return callRecord(n.call, o.calls ? callRoom(n.call.tier, o.calls.runners, o.calls.v.snapshot.runners) : null, nowMs);
      }
    })();
    if (rec) out.set(a.id, rec);
  }
  return out;
}

/** The item's wait start (ms), or null. */
const sinceOf = (row: ItemRow): number | null => {
  const ms = row.wait ? Date.parse(row.wait.since) : NaN;
  return Number.isFinite(ms) ? ms : null;
};

/** This process's last routing pass, else one pass over the same inputs the runner's pass reads (primeAhead's), kept for AHEAD_KEEP_MS so the next item page reuses it. */
async function routingPass(db: Db, nowMs: number): Promise<AheadView> {
  const kept = cachedAhead(db, nowMs);
  if (kept) return kept;
  const [v, cands] = await Promise.all([loadRouteView(db, nowMs), queuedCands(db, new Date(nowMs).toISOString())]);
  const ahead = aheadOf(v, cands);
  keepAhead(db, nowMs, ahead);
  return ahead;
}

/** The environments that take builds: enabled, online (called recently), not paused, with reported capabilities, and not the warm producer. */
export const takesBuilds = (e: EnvRecord): boolean => e.enabled && e.online && !e.pausedReason && !!e.capabilities && !(e.kind === "kubernetes" && envSettings(e).warmWriter);

/** The warm producers: enabled, online, unpaused, with reported capabilities, and a kubernetes environment set as the warm writer; the only environments that claim warm builds. */
export const takesWarm = (e: EnvRecord): boolean => e.enabled && e.online && !e.pausedReason && !!e.capabilities && e.kind === "kubernetes" && envSettings(e).warmWriter;

/**
 * The claim's candidates (`inputs.candidates`, the queued tasks in claim order) that at least one environment taking builds would
 * take by the claim's per-task rules (src/build/choose.ts claimable): the tasks the wait line counts. Pure.
 */
export function claimableBuilds(envs: readonly EnvRecord[], inputs: ClaimInputs, config: Config): TaskRecord[] {
  const take = envs.filter(takesBuilds).map((e) => ({ e, kube: kubeOf(e) }));
  return inputs.candidates.filter((t) => take.some(({ e, kube }) => claimable(e, t, inputs, config, kube)));
}

/**
 * Why no environment taking builds would take each of `tasks`: the distinct refusals of those environments (claimRefusal), joined;
 * a task some environment takes is left out. With no such environment, every task gets that reason. Pure.
 */
export function refusedBuilds(envs: readonly EnvRecord[], inputs: Pick<ClaimInputs, "tracked" | "startedRefs" | "batches" | "repinMovers">, config: Config, tasks: readonly TaskRecord[]): Map<number, string> {
  const take = envs.filter(takesBuilds).map((e) => ({ e, kube: kubeOf(e) }));
  const out = new Map<number, string>();
  for (const task of tasks) {
    const why = new Set<string>();
    let taken = false;
    for (const { e, kube } of take) {
      const r = claimRefusal(e, task, inputs, config, kube);
      if (r === null) { taken = true; break; }
      why.add(refusalText(r, task.repo));
    }
    if (!taken) out.set(task.id, take.length ? [...why].join("; ") : noBuildEnv());
  }
  return out;
}

/** The reason of every queued build task while no environment takes builds (takesBuilds). */
export const noBuildEnv = (): string => t("no build environment is enabled, unpaused and reporting");

/**
 * The build queue as the claim sees it: its candidates (the queued tasks in claim order, up to the claim's limit), those some
 * environment taking builds would take, and why none takes each of the others. The candidates, tracked repos, started refs and
 * batches loadClaimInputs reads do not depend on the environment, so one read for the first that takes builds serves all; null
 * when none does.
 */
export type BuildReading = { candidates: TaskRecord[]; claimable: TaskRecord[]; refused: Map<number, string> };

async function buildQueue(db: Db, envs: readonly EnvRecord[], nowMs: number): Promise<BuildReading | null> {
  const first = envs.find(takesBuilds);
  if (!first) return null;
  const inputs = await loadClaimInputs(db, first.id, nowMs);
  const config = await readConfig(db, claimConfigKeys(inputs));
  const claimable = claimableBuilds(envs, inputs, config);
  const taken = new Set(claimable.map((t) => t.id));
  return { candidates: inputs.candidates, claimable, refused: refusedBuilds(envs, inputs, config, inputs.candidates.filter((t) => !taken.has(t.id))) };
}

/**
 * The build slots of the environments that may run a PR build (takesBuilds: enabled, not paused, with capabilities, not the warm
 * producer), and the tasks they run: as src/build/choose.ts rules, not a confidential environment's (no PR code) or one holding
 * the warm-snapshot signing key.
 */
export function buildRoom(envs: readonly EnvRecord[]): BuildRoom | null {
  const take = envs.filter((e) => takesBuilds(e) && !e.confidential && !e.capabilities?.warmSigner);
  return take.length ? { slots: take.reduce((n, e) => n + e.slots, 0), running: take.reduce((n, e) => n + e.running, 0) } : null;
}

/** The session pool as a claim counts it (src/item/facts.ts workspacePool): its slots, and those held; null without exactly one session environment. */
async function poolRoom(db: Db, envs: readonly EnvRecord[], nowMs: number): Promise<{ busy: number; total: number } | null> {
  const session = sessionEnvs(envs);
  if (session.length !== 1) return null;
  const { active } = await workspacePool(db, envs.filter((e) => e.enabled), nowMs);
  return { busy: active, total: workspaceSlotsOf(session[0]!) };
}
