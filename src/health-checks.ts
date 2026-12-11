// Health checks computed from the database: one list read by the dashboard's warnings menu and by GET /healthz/checks.
// Every check reads rows the runner, the sync and the build workers already write; none starts work or wakes the planner.
import { queueWhy, type QueueWhy } from "./sched/build-queue-why.ts";
import type { IncomingMessage, ServerResponse } from "node:http";
import { stepTitle } from "./dash/api/step-title.ts";
import { itemPath } from "../web/src/lib/links.ts";
import { knownOwner } from "./owners.ts";
import { coverageSnapshot, githubIdentity } from "./github/identity.ts";
import { readAppSecrets } from "./github/install-token.ts";
import { FOREIGN_WARN_MS } from "./github/allowed-owners.ts";
import { PROBE_HEADERS } from "./health.ts";
import { CALLER_STALE_MS } from "./remote/room.ts";
import { NO_TAKER_MS } from "./remote/takers.ts";
import { slotsOf } from "./remote/interactive-slots.ts";
import { skipsIn, taskOfStep } from "./remote/my-tasks.ts";
import { acceptedModels, familyOf } from "./remote/mode.ts";
import { envVar } from "./env.ts";
import type { Db } from "./db/index.ts";
import { BEAT_MS } from "./db/leader.ts";
import { RUNNER_FAILING_MS } from "./runner/deadlines.ts";
import { capacityOf, capacityText } from "./runner/capacity.ts";
import { connectionsText, scaleOf, scaleText, SCALE_CONNECTIONS_SHARE, SCALE_WAITERS_MS, SCALE_WAITERS_WARN } from "./runner/scale.ts";
import { entryText, idleText, idleWarnings } from "./sched/idle.ts";
import { STATUS_FRESH_MS } from "./data/runners/index.ts";
import { freshWorker, JOB_WORKER_FRESH_MS, RUNNER_CRASH_LIMIT } from "./data/jobs/index.ts";
import { loadHealthFacts, loadTakerRows, PATHS_LONG_WINDOW_MS, START_DEADLINE_WINDOW_MS, SYNC_RUN_WINDOW, type CoreWait, type HealthEnv, type HealthFacts, type TakerRow } from "./data/views/health.ts";
import { delayed } from "./item/line.ts";
import { ciMedianMsOf } from "./data/item/index.ts";
import { itemId, type Wait } from "./item/contract.ts";
import { SWEEP_EVERY_MS } from "./item/sweep.ts";
import { BACKSTOP_MS, pollRunState } from "./mirror.ts";
import { pathDef, PATHS } from "./db/path-meter.ts";
import type { PathStatRow } from "./data/jobs/index.ts";

/** Thresholds, in one place. */
export const THRESHOLDS = {
  /** The runner writes its heartbeat every few seconds. */
  runnerStaleMs: 2 * 60_000,
  /** A part of the runner's work that keeps failing this long shows. */
  runnerFailingMs: RUNNER_FAILING_MS,
  /** The leader of the runner and of the periodic chores writes its status every BEAT_MS; standbys too. */
  leaderStaleMs: 6 * BEAT_MS,
  /** The leader rewrites the worker API's EndpointSlice at its next beat; past this it names another address for real. */
  endpointGraceMs: 3 * BEAT_MS,
  /** A build worker polls at least every few seconds while it runs. */
  workerStaleMs: 5 * 60_000,
  /** A queued build task older than this has had time to be claimed. */
  taskQueuedMs: 10 * 60_000,
  /** The sync timer runs every minute. */
  syncStaleMs: 10 * 60_000,
  /** Consecutive failed sync runs that make a failure of the run itself. */
  syncFailStreak: 3,
  /** Polls in a row that stopped at their time budget (pollRunState), not counting runs with no poll, no budget or that failed: the poll keeps falling behind. */
  pollStoppedStreak: 3,
  /** With tracked repos, a poll finishes at least every BACKSTOP_MS; past three of those, polls keep stopping or leaving a repo unread. */
  pollStaleMs: 3 * BACKSTOP_MS,
  /** GitHub API points left in the hour: warn below `warn`, fail below `fail`. */
  rateWarn: 500,
  rateFail: 100,
  /** A call queued this long with no claim by any helper in that time. */
  remoteQueuedMs: 10 * 60_000,
  /** With a ready helper, the longest a queued call of each tier may wait. */
  /** A Discord (interactive) call is withdrawn after a few seconds without a taker; one queued this long means claims are failing. */
  interactiveWaitMs: 60_000,
  remoteTierWaitMs: { top: 30 * 60_000, mid: 20 * 60_000, small: 5 * 60_000 },
  /** A job worker whose event-loop delay or memory has stayed at or over its limit this long (it claims nothing meanwhile). */
  jobWorkerOverMs: 60_000,
  /** A dispatched job no fresh job worker can read the saved state of, waiting this long. */
  jobWorkerVersionWaitMs: 10 * 60_000,
  /** A repo's reference shingle rebuild that has kept failing this long, or this many times in a row, turns its quote check off for real. */
  referenceRebuildFailingMs: 30 * 60_000,
  referenceRebuildFailures: 3,
  /** An inbox event that has failed to apply since this long ago, still retrying or failed for good, fails health. */
  inboxStuckFailMs: 30 * 60_000,
  /** A path whose queue age has stayed over its target this long warns, and this long fails (src/db/path-meter.ts PATHS). */
  pathQueueWarnMs: 5 * 60_000,
  pathQueueFailMs: 15 * 60_000,
  /** A path whose round trips per unit have stayed over twice its budget this long warns. */
  pathTripsMs: 10 * 60_000,
  /** A path's minutes count only while its latest is at most this old: a process that stopped writing is another check's. */
  pathStaleMs: 3 * 60_000,
} as const;

export type CheckState = "ok" | "warn" | "fail";
export type Check = {
  /** Stable name: `runner`, `sync`, `worker:<env id>`, `sync-repo:<repo>`, … */
  id: string;
  state: CheckState;
  /** One plain sentence for operators and maintainers. */
  text: string;
  /** The same for viewers: says that something is wrong, not why. */
  brief: string;
  /** When the check turned bad; null when unknown or ok. */
  since: string | null;
  /** The repo a check is about; viewers who cannot see the repo do not see the check. */
  repo?: string;
  /** Checks of one kind that /healthz/checks reports as one entry with counts, so no repo or environment name leaves the server. */
  group?: "workers" | "sync-repos" | "deadlines" | "steps" | "workflows" | "reference-hashes" | "paths";
  /** Set on a job stopped for running past its step's limit or ended at the crash limit: the step an operator acknowledges to clear it. */
  ackStep?: string;
  /** Set on a warning an operator clears by acknowledging it (other than deadline stops and crash-limit ends). */
  ack?: "app-foreign-install";
  /** Items a check counts (the liveness check); reported with `of`. */
  count?: number;
  /** Size of the group the check is counted against (tracked repos for `sync-repos`). */
  of?: number;
  /** Dashboard page that shows the cause. */
  to: string;
};
/** `textless`: the caller reads states and counts only, never a check's text (the unauthenticated endpoint), so a check that reads more only to word its text skips that read. `probe`: the unauthenticated endpoint and the monitor's own read; it reads stored and cached state only (no GitHub App token work). `f` is what the checks read, loaded once. */
export type CheckCtx = { db: Db; nowMs: number; f: HealthFacts; probe?: boolean; textless?: boolean };

const ok = (id: string, to: string, extra: Partial<Check> = {}): Check => ({ id, state: "ok", text: "", brief: "", since: null, to, ...extra });
const minutes = (ms: number): string => (ms < 90 * 60_000 ? `${Math.max(1, Math.round(ms / 60_000))} min` : `${Math.round(ms / 3_600_000)} h`);
const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

async function runnerCheck({ nowMs, f }: CheckCtx): Promise<Check[]> {
  const hb = f.heartbeat;
  const beat = hb ? Date.parse(hb) : NaN;
  if (!Number.isNaN(beat) && nowMs - beat <= THRESHOLDS.runnerStaleMs) {
    const t = f.tickFailure;
    if (!t || nowMs - Date.parse(t.since) < THRESHOLDS.runnerFailingMs) {
      // An ok runner says how many jobs it runs at once and why (count: the cap).
      const cap = capacityOf(f.jobCapacity);
      return [ok("runner", "/pipeline", cap ? { text: capacityText(cap), count: cap.max } : {})];
    }
    const brief = "A part of the runner's work has been failing";
    return [{ id: "runner", state: t.state, text: `${brief} for ${minutes(nowMs - Date.parse(t.since))}: ${t.error}`, brief, since: t.since, to: "/pipeline" }];
  }
  const text = Number.isNaN(beat) ? "The runner has not reported" : `The runner has not reported for ${minutes(nowMs - beat)}`;
  return [{ id: "runner", state: "fail", text, brief: text, since: hb, to: "/pipeline" }];
}

/**
 * The runner's scale reading (src/runner/scale.ts): warns when more than SCALE_WAITERS_WARN sessions have waited for the
 * writer lock at every reading for SCALE_WAITERS_MS, or the server's client connections pass SCALE_CONNECTIONS_SHARE of its
 * max_connections; ok otherwise, with the reading as its text. No reading or a stale one: ok without text (the runner check
 * covers a runner that stopped reporting).
 */
async function scaleCheck({ nowMs, f }: CheckCtx): Promise<Check[]> {
  const m = scaleOf(f.scale);
  if (!m || nowMs - Date.parse(m.at) > THRESHOLDS.runnerStaleMs) return [ok("scale", "/pipeline")];
  const s = m.lock;
  const out: Check[] = [];
  if (s && m.waitersHighSince && nowMs - Date.parse(m.waitersHighSince) >= SCALE_WAITERS_MS) {
    const holder = s.oldestHolder ? `; the oldest holder is ${s.oldestHolder.app}, for ${Math.round(s.oldestHolder.ageMs / 100) / 10} s` : "";
    out.push({ id: "scale", state: "warn", since: m.waitersHighSince, count: s.waiters, to: "/pipeline", brief: "Database writes are waiting for each other",
      text: `More than ${SCALE_WAITERS_WARN} sessions have waited for the writer lock for ${minutes(nowMs - Date.parse(m.waitersHighSince))} (${s.waiters} now)${holder}` });
  } else if (s && s.maxConnections > 0 && s.connections > SCALE_CONNECTIONS_SHARE * s.maxConnections) {
    out.push({ id: "scale", state: "warn", since: m.at, count: s.connections, of: s.maxConnections, to: "/pipeline", brief: "The database is close to its connection limit",
      text: `The database is close to its connection limit: ${connectionsText(s)}` });
  }
  return out.length ? out : [ok("scale", "/pipeline", { text: scaleText(m) })];
}

/**
 * Free capacity idle while work waits for it (src/sched/idle.ts, read with the scale mark): warns when a resource has had a free
 * unit and a request that waited over a minute on it alone at every reading for IDLE_WARN_MS; the text names the resources, how
 * many wait and the rules that kept them from the free units. No reading or a stale one: ok without text.
 */
async function idleCheck({ nowMs, f }: CheckCtx): Promise<Check[]> {
  const m = scaleOf(f.scale);
  if (!m?.idle || nowMs - Date.parse(m.at) > THRESHOLDS.runnerStaleMs) return [ok("scale-idle", "/pipeline")];
  const warn = idleWarnings(m.idle, nowMs);
  if (!warn.length) return [ok("scale-idle", "/pipeline", { text: idleText(m.idle) })];
  const since = warn[0]!.entry.since!;
  return [{ id: "scale-idle", state: "warn", since, count: warn.reduce((n, w) => n + w.entry.waiting, 0), to: "/pipeline", brief: "Free capacity sits idle while work waits for it",
    text: `Free capacity has sat idle while work waited for it for ${minutes(nowMs - Date.parse(since))}: ${warn.map((w) => entryText(w.resource, w.entry)).join("; ")}` }];
}

/**
 * Leader election on Postgres (src/db/leader.ts): `runner-leader` and `periodic-leader` are ok while a leader writes its
 * status, with `since` its start and `count` the standbys waiting; a standby is not a problem unless a copy is set to one
 * replica (warn). No row: one process, no check. In Kubernetes `runner-leader` also fails while the worker API's
 * EndpointSlice has named another address than the leader's (or could not be read) for longer than endpointGraceMs.
 */
async function leaderChecks({ nowMs, f }: CheckCtx): Promise<Check[]> {
  const out: Check[] = [];
  for (const { role, status: s } of f.leaders) {
    if (!s) continue;
    const id = `${role}-leader`, at = s.leader ? Date.parse(s.leader.at) : NaN;
    const name = role === "runner" ? "runner" : "periodic chores (sync)";
    if (!Number.isNaN(at) && nowMs - at <= THRESHOLDS.leaderStaleMs) {
      if (s.unwatched) {
        const text = `A standby of the ${name} runs while AUTOCRAFT_RUNNER_REPLICAS is 1, so the leader runs without the watchdog two copies need; set it to the number of copies`;
        out.push({ id, state: "warn", text, brief: `The ${name} copies are misconfigured`, since: s.leader!.since, count: s.standbys, to: "/pipeline" });
      } else {
        const wrong = role === "runner" ? wrongEndpoint(f, nowMs) : null;
        out.push(wrong ? { id, state: "fail", text: wrong.text, brief: "Build workers cannot reach the runner", since: wrong.since, count: s.standbys, to: "/pipeline" }
          : ok(id, "/pipeline", { since: s.leader!.since, count: s.standbys }));
      }
      continue;
    }
    const text = `No copy of the ${name} has reported as leader for ${Number.isNaN(at) ? "a while" : minutes(nowMs - at)}${s.standbys ? `; ${s.standbys} standby waiting` : ""}`;
    out.push({ id, state: "fail", text, brief: text, since: s.leader?.at ?? null, count: s.standbys, to: "/pipeline" });
  }
  return out;
}

/**
 * Workspace tool calls that hit a start deadline in the last hour (HealthFacts.startDeadlines): their exec into the workspace pod
 * did not start in either try (the cluster's exec), or the relay had no result by the call's deadline. Warns with the count of
 * each; ok with none. The model was told each time, so the sessions went on.
 */
async function workspaceStartCheck({ f }: CheckCtx): Promise<Check[]> {
  const { exec, relay, since } = f.startDeadlines;
  if (!exec && !relay) return [ok("workspace-start", "/envs")];
  const parts = [...(exec ? [`${exec} did not start their exec into the workspace pod (cluster exec)`] : []), ...(relay ? [`${relay} had no result by their deadline (relay)`] : [])];
  return [{
    id: "workspace-start", state: "warn", count: exec + relay, to: "/envs", since, brief: "Workspace tool calls are failing to start",
    text: `Workspace tool calls hit a start deadline in the last ${minutes(START_DEADLINE_WINDOW_MS)}: ${parts.join("; ")}`,
  }];
}

/** The leader's latest check of the worker API's EndpointSlice, when it has named something else for too long. */
function wrongEndpoint(f: HealthFacts, nowMs: number): { text: string; since: string } | null {
  const e = f.endpoint;
  if (!e?.wrongSince || nowMs - Date.parse(e.at) > THRESHOLDS.leaderStaleMs || nowMs - Date.parse(e.wrongSince) <= THRESHOLDS.endpointGraceMs) return null;
  const names = e.slice === null ? "could not be read" : `names ${e.slice.length ? e.slice.join(", ") : "no address"}`;
  return { text: `The worker API's EndpointSlice ${names} instead of the leading runner (${e.ip}) for ${minutes(nowMs - Date.parse(e.wrongSince))}${e.error ? `: ${e.error}` : ""}`, since: e.wrongSince };
}

const seenRecently = (e: HealthEnv, nowMs: number): boolean => e.last_seen_at !== null && nowMs - Date.parse(e.last_seen_at) <= THRESHOLDS.workerStaleMs;

type StoredHealth = { state?: unknown; text?: unknown; since?: unknown; volumes?: unknown };
const healthOf = (e: HealthEnv): StoredHealth | null => {
  try {
    return e.health ? (JSON.parse(e.health) as StoredHealth) : null;
  } catch {
    return null;
  }
};
/** The stalled volume provisioner a stored health names (src/build/volumes.ts VolumeStall), or null. */
function volumesOf(h: StoredHealth): { provisioner: string; claims: number; since: string; namespace: string } | null {
  const v = h.volumes as Record<string, unknown> | null | undefined;
  if (!v || typeof v !== "object" || typeof v.provisioner !== "string" || typeof v.claims !== "number" || typeof v.since !== "string" || typeof v.namespace !== "string") return null;
  return { provisioner: v.provisioner, claims: v.claims, since: v.since, namespace: v.namespace };
}

/** A kubernetes environment: the runner's pod launcher reports for it each pass (src/build/launcher.ts). */
function kubeCheck(e: HealthEnv, nowMs: number): Check {
  const id = `worker:${e.id}`;
  const at = e.health_at ? Date.parse(e.health_at) : NaN;
  if (Number.isNaN(at) || nowMs - at > THRESHOLDS.workerStaleMs) {
    const text = Number.isNaN(at) ? `The runner has not started build pods for ${e.label} yet` : `The runner has not checked the build pods of ${e.label} for ${minutes(nowMs - at)}`;
    return { id, state: "fail", text, brief: "A build environment is not reporting", since: e.health_at ?? e.created_at, to: "/envs", group: "workers" };
  }
  const h = healthOf(e);
  // A stalled volume provisioner is the `build-volumes` check's, so the header shows it once.
  if (!h || (h.state !== "warn" && h.state !== "fail") || typeof h.text !== "string" || volumesOf(h)) return ok(id, "/envs", { group: "workers" });
  return { id, state: h.state, text: `${e.label}: ${clip(h.text, 300)}`, brief: "A build environment has a problem", since: typeof h.since === "string" ? h.since : null, to: "/envs", group: "workers" };
}

async function workerChecks({ nowMs, f }: CheckCtx): Promise<Check[]> {
  return f.envs.map((e) => {
    if (e.kind === "kubernetes") return kubeCheck(e, nowMs);
    const id = `worker:${e.id}`;
    if (seenRecently(e, nowMs)) return ok(id, "/envs", { group: "workers" });
    const text = e.last_seen_at ? `Build worker ${e.label} has not reported for ${minutes(nowMs - Date.parse(e.last_seen_at))}` : `Build worker ${e.label} has never reported`;
    return { id, state: "fail", text, brief: "A build worker is not reporting", since: e.last_seen_at ?? e.created_at, to: "/envs", group: "workers" };
  });
}

/**
 * `build-volumes`: fails while a kubernetes environment's fresh health (src/build/launcher.ts) says its volume claims have waited
 * on the volume provisioner for over VOLUME_STALL_MS (src/build/volumes.ts), so no build or workspace pod can start; `since` is
 * when the oldest claim was made. Ok otherwise; a stale health is the `worker:<env id>` check's.
 */
async function volumesCheck({ nowMs, f }: CheckCtx): Promise<Check[]> {
  const out: Check[] = [];
  for (const e of f.envs) {
    if (e.kind !== "kubernetes" || !e.health_at || nowMs - Date.parse(e.health_at) > THRESHOLDS.workerStaleMs) continue;
    const h = healthOf(e);
    const v = h?.state === "fail" ? volumesOf(h) : null;
    if (!v) continue;
    const claims = v.claims === 1 ? "1 volume claim" : `${v.claims} volume claims`;
    const text = `${claims} in ${v.namespace} ${v.claims === 1 ? "has" : "have"} waited on the volume provisioner ${v.provisioner}, the oldest for ${minutes(nowMs - Date.parse(v.since))}; it is not creating volumes, so build and workspace pods cannot start`;
    out.push({ id: "build-volumes", state: "fail", text: clip(text, 300), brief: "Build and workspace volumes are not being created", since: v.since, count: v.claims, to: "/envs" });
  }
  // One entry: the oldest stall names the outage.
  out.sort((a, b) => (a.since ?? "").localeCompare(b.since ?? ""));
  return out.length ? [out[0]!] : [ok("build-volumes", "/envs")];
}

/**
 * `build-queue`: build tasks queued longer than THRESHOLDS.taskQueuedMs. Staff read them sorted by why they wait
 * (src/sched/build-queue-why.ts): a job that already ended, no environment that takes them (with the claim's reason), or room:
 * build pods or workers all busy, or free while no claim came. Viewers get the count only: the reasons name repos and items.
 * Warn while an environment reports, fail while none does. The sorting is a claim read, so a caller that reads no text (the
 * unauthenticated endpoint) skips it; the monitor and the dashboard read it, reused for QUEUE_WHY_KEEP_MS.
 */
async function queueCheck({ db, nowMs, f, textless }: CheckCtx): Promise<Check[]> {
  // Private tasks that no confidential environment can take are the confidential-env check's.
  const excludePrivate = f.confidentialReadyAt === null;
  const r = excludePrivate ? f.queued.withoutPrivate : f.queued.all;
  if (!r.n) return [ok("build-queue", "/envs")];
  const anyUp = f.envs.some((e) => seenRecently(e, nowMs));
  const head = `${r.n} build task${r.n === 1 ? " has" : "s have"} waited over ${minutes(THRESHOLDS.taskQueuedMs)}`;
  const brief = `${head} for a worker or build pod capacity`;
  const why = textless ? undefined : await queueWhyKept(db, { nowMs, olderThan: new Date(nowMs - THRESHOLDS.taskQueuedMs).toISOString(), excludePrivate, n: r.n });
  const text = why === undefined ? brief : `${head}: ${why ? queueWhyText(why) : "why they wait could not be read"}`;
  return [{ id: "build-queue", state: anyUp ? "warn" : "fail", text: clip(text, 400), brief, since: r.oldest, to: "/envs" }];
}

/** How long a sorting of the waiting build tasks is reused. */
const QUEUE_WHY_KEEP_MS = 60_000;
const keptQueueWhy = new WeakMap<Db, { key: string; at: number; why: Promise<QueueWhy | null> }>();

/** queueWhy, null when it could not be read, reused for QUEUE_WHY_KEEP_MS while the same tasks wait. */
function queueWhyKept(db: Db, o: { nowMs: number; olderThan: string; excludePrivate: boolean; n: number }): Promise<QueueWhy | null> {
  const key = `${o.excludePrivate}:${o.n}`;
  const kept = keptQueueWhy.get(db);
  if (kept && kept.key === key && o.nowMs - kept.at >= 0 && o.nowMs - kept.at < QUEUE_WHY_KEEP_MS) return kept.why;
  const why = queueWhy(db, o).catch((e: unknown) => {
    console.error(`health: build queue not sorted: ${(e as Error)?.message ?? e}`);
    return null;
  });
  keptQueueWhy.set(db, { key, at: o.nowMs, why });
  return why;
}

/** The parts of a QueueWhy in words, largest first. */
export function queueWhyText(w: QueueWhy): string {
  const parts: { n: number; text: string }[] = [];
  const s = (n: number): string => (n === 1 ? "s" : "");
  if (w.orphans) parts.push({ n: w.orphans, text: `${w.orphans} belong${s(w.orphans)} to a job that already ended` });
  for (const [reason, n] of w.refused) parts.push({ n, text: `${n} no environment takes (${reason})` });
  if (w.claimFree) parts.push({ n: w.claimFree, text: `${w.claimFree} wait${s(w.claimFree)} for a claim although ${w.freeSlots} build slot${w.freeSlots === 1 ? " is" : "s are"} free on environments that take them` });
  const busy = w.claimable - w.claimFree;
  if (busy) parts.push({ n: busy, text: `${busy} wait${s(busy)} for build pod capacity (every environment that takes them is busy)` });
  if (w.unread) parts.push({ n: w.unread, text: `${w.unread} past the tasks the claim reads` });
  return parts.sort((a, b) => b.n - a.n).map((p) => p.text).join("; ");
}

/** Security fixes and scan tests wait, with no other sign, until a confidential build environment has reported. */
async function confidentialCheck({ f }: CheckCtx): Promise<Check[]> {
  if (f.confidentialReadyAt !== null) return [ok("confidential-env", "/envs")];
  const t = f.privateQueued, w = f.envWaits;
  if (!t.n && !w.n) return [ok("confidential-env", "/envs")];
  const parts = [w.n ? `${w.n} security fix${w.n === 1 ? "" : "es"}` : "", t.n ? `${t.n} security build task${t.n === 1 ? "" : "s"}` : ""].filter(Boolean);
  const text = `${parts.join(" and ")} ${t.n + w.n === 1 ? "is" : "are"} waiting for a confidential build environment`;
  const since = [t.oldest, w.oldest].filter((x): x is string => !!x).sort()[0] ?? null;
  return [{ id: "confidential-env", state: "warn", text, brief: "Some builds are waiting for a build environment", since, to: "/envs" }];
}

async function syncCheck({ nowMs, f }: CheckCtx): Promise<Check[]> {
  const runs = f.syncRuns.filter((r) => r.ended_at !== null || r.error !== null);
  const streak = runs.findIndex((r) => r.error === null);
  const failing = streak === -1 ? runs.length : streak;
  if (failing >= THRESHOLDS.syncFailStreak) {
    return [{ id: "sync", state: "fail", text: `Sync is failing: ${clip(runs[0]!.error ?? "", 140)}`, brief: "Sync is failing", since: runs[failing - 1]!.started_at, to: "/pipeline" }];
  }
  const good = runs.find((r) => r.error === null);
  const last = good?.ended_at ? Date.parse(good.ended_at) : NaN;
  if (Number.isNaN(last)) {
    return f.tracked.size ? [{ id: "sync", state: "fail", text: "Sync has not succeeded yet", brief: "Sync has not succeeded yet", since: null, to: "/pipeline" }] : [ok("sync", "/pipeline")];
  }
  if (nowMs - last > THRESHOLDS.syncStaleMs) {
    const text = `No successful sync in ${minutes(nowMs - last)}`;
    return [{ id: "sync", state: "fail", text, brief: text, since: good!.ended_at, to: "/pipeline" }];
  }
  return [pollBehind(nowMs, f) ?? ok("sync", "/pipeline")];
}

const clock = (at: string): string => `${new Date(at).toISOString().slice(11, 16)} UTC`;

/**
 * The sync's warning when its polls keep falling behind: the last pollStoppedStreak runs that polled under a time budget
 * all stopped at it (src/mirror.ts pollRunState; no-poll, unbudgeted and failed runs are passed over), or, with tracked repos,
 * polled_at (the last finished poll; the oldest run kept while it was never written) is older than pollStaleMs. Null when
 * neither holds. A run that failed (it has no mode) is passed over as well: it neither extends nor breaks a streak.
 * The runs are the newest SYNC_RUN_WINDOW: a streak that fills them is reported as "At least N".
 */
function pollBehind(nowMs: number, f: HealthFacts): Check | null {
  const polls = f.syncRuns.flatMap((r) => {
    const s = pollRunState(r.mode);
    return s ? [{ s, at: r.started_at }] : [];
  });
  const finished = polls.findIndex((p) => p.s === "finished");
  const stopped = finished === -1 ? polls.length : finished;
  const parts: string[] = [];
  let since: string | null = null;
  if (stopped >= THRESHOLDS.pollStoppedStreak) {
    since = polls[stopped - 1]!.at;
    // A streak that reaches the oldest row of a full window may be longer: the count and its start are then lower bounds.
    const cut = finished === -1 && f.syncRuns.length >= SYNC_RUN_WINDOW;
    parts.push(`${cut ? "At least " : ""}${stopped} polls in a row stopped at the time budget, since ${clock(since)}${cut ? " or earlier" : ""}`);
  }
  // A polled_at never written (every poll since the first run left a repo unread or failed) counts from the oldest run kept.
  const polled = f.syncState.polled_at ?? f.firstSyncRunAt, at = polled ? Date.parse(polled) : NaN;
  if (f.tracked.size && !Number.isNaN(at) && nowMs - at > THRESHOLDS.pollStaleMs) {
    since ??= polled;
    parts.push(`No poll has finished in ${minutes(nowMs - at)} (since ${clock(polled!)})`);
  }
  if (!parts.length) return null;
  return { id: "sync", state: "warn", text: parts.join("; "), brief: "Sync polls keep falling behind", since, to: "/pipeline" };
}

/** `owner/name` for a check's text; a repo without a known owner still gets its check, never a throw that fails every check. */
const shownSlug = (repo: string): string => `${knownOwner(repo) ?? "(owner unknown)"}/${repo}`;

async function syncRepoChecks({ f }: CheckCtx): Promise<Check[]> {
  const errors = f.repoErrors;
  const total = f.tracked.size;
  // When most repos cannot be read the cause is shared (a token that lost access), not one repo: that is a failure.
  const state: CheckState = errors.length * 2 > total ? "fail" : "warn";
  if (!errors.length) return [ok("sync-repos", "/repos", { group: "sync-repos", of: total })];
  return errors.map((e) => {
    const slug = shownSlug(e.repo);
    const why = e.kind === "not-found"
      ? `${slug} no longer resolves on GitHub (${e.moved_to ? `moved to ${e.moved_to}` : "moved, renamed or deleted"})`
      : e.kind === "forbidden" ? `${slug} cannot be read: GitHub denied access`
      : e.kind === "transient" ? `${slug} could not be read: GitHub kept failing`
      : `${slug} failed to sync: ${clip(e.message, 120)}`;
    return { id: `sync-repo:${e.repo}`, state, text: why, brief: `${slug} is not syncing`, since: e.since, repo: e.repo, group: "sync-repos", of: total, to: "/repos" } satisfies Check;
  });
}

async function rateCheck({ nowMs, f }: CheckCtx): Promise<Check[]> {
  const left = f.syncState.rate_remaining === null ? NaN : Number(f.syncState.rate_remaining);
  const reset = Date.parse(f.syncState.rate_reset_at ?? "");
  // A reading from before the last reset says nothing about the new hour.
  if (f.syncState.rate_remaining === null || Number.isNaN(left) || Number.isNaN(reset) || reset < nowMs || left >= THRESHOLDS.rateWarn) return [ok("github-rate", "/pipeline")];
  const text = `GitHub rate limit is nearly used up: ${left} points left until ${new Date(reset).toISOString().slice(11, 16)} UTC`;
  return [{ id: "github-rate", state: left < THRESHOLDS.rateFail ? "fail" : "warn", text, brief: "GitHub rate limit is nearly used up", since: null, to: "/pipeline" }];
}

/**
 * One warning per step whose job the runner stopped for running past its limit, or that ended at the crash limit (RUNNER_CRASH_LIMIT),
 * until an operator acknowledges it or a later job of the step succeeds.
 */
async function deadlineChecks({ f }: CheckCtx): Promise<Check[]> {
  return f.deadlines.map((d): Check => {
    const times = d.count > 1 ? `, ${d.count} times in a row` : "";
    const crash = d.error === RUNNER_CRASH_LIMIT;
    return {
      id: `deadline:${d.step}`, state: "warn", group: "deadlines", ackStep: d.step, to: `/pipeline/${d.jobId}`, since: d.endedAt,
      text: crash
        ? `${stepTitle(d.step)} failed: job ${d.jobId} ended uncleanly (a crash, a lost lease or database connection) more often than a job may resume from${times}; the warning stays until acknowledged or a later success${d.step === "eval" ? ", and no new eval is queued until then" : ""}`
        : `${stepTitle(d.step)} was stopped (job ${d.jobId}: ${d.error})${times}`,
      brief: crash ? `${stepTitle(d.step)} hit the runner's crash limit` : `${stepTitle(d.step)} was stopped for running too long`,
    };
  });
}

/** A wait as the item core reads it, from its stored columns. */
function waitOf(w: CoreWait): Wait {
  let detail: unknown = {};
  try { detail = w.detail ? JSON.parse(w.detail) : {}; } catch { /* an unreadable detail is none */ }
  return { kind: w.kind, ref: w.ref, since: w.since, detail, ...(w.until === null ? {} : { until: w.until }) } as Wait;
}

/** "a 2, b 1": counts by key, largest first. */
const countsText = (keys: string[]): string => {
  const n = new Map<string, number>();
  for (const k of keys) n.set(k, (n.get(k) ?? 0) + 1);
  return [...n].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([k, c]) => `${k} ${c}`).join(", ");
};

/**
 * The item core (design 2.6, 10.6): the last sweep's corrections (each a missed event, by the wait kind the item had), the broken
 * invariants known from the latest sweep of each part, the waits past their kind's bound (Delayed) by kind, and the items waiting
 * on an unhealthy layer of AutoCraft by layer. A broken invariant, or no sweep for three of its periods while the core is on,
 * fails; the others warn. Of the CI waits only those on a default branch with no red-main PR are bounded here (by the repo's CI
 * median): no event of AutoCraft's ends them.
 */
async function coreCheck({ db, nowMs, f }: CheckCtx): Promise<Check[]> {
  const { on, sweep, waits } = f.core;
  const now = new Date(nowMs).toISOString();
  const onMain = (w: Wait): boolean => w.kind === "ci" && !!w.detail.main && !w.detail.main.redMainPr;
  const mainRepos = [...new Set(waits.filter((w) => onMain(waitOf(w))).map((w) => w.repo))];
  const medians = new Map(await db.together(() => Promise.all(mainRepos.map(async (r) => [r, await ciMedianMsOf(db, r)] as const))));
  const late = (w: CoreWait): boolean => { const x = waitOf(w); return delayed(x, now, onMain(x) ? medians.get(w.repo) ?? null : null); };
  const delayedKinds = waits.filter((w) => w.kind !== "infra" && late(w)).map((w) => w.kind);
  const infraLayers = waits.filter((w) => w.kind === "infra").map((w) => w.ref ?? "unknown");
  const corrected = sweep?.corrected ?? [], broken = sweep?.violations ?? [];
  const stale = on && (!sweep || nowMs - Date.parse(sweep.at) > 3 * SWEEP_EVERY_MS);
  const parts = [
    stale ? (sweep ? `no sweep since ${sweep.at.slice(11, 16)} UTC` : "no sweep has run") : null,
    broken.length ? `${broken.length} broken invariant${broken.length === 1 ? "" : "s"} (${countsText(broken.map((v) => v.invariant))}; ${broken[0]!.ref}: ${clip(broken[0]!.detail, 120)})` : null,
    corrected.length ? `${corrected.length} sweep correction${corrected.length === 1 ? "" : "s"}, each a missed event (${countsText(corrected.map((c) => c.waitKind ?? "no wait"))})` : null,
    delayedKinds.length ? `${delayedKinds.length} delayed wait${delayedKinds.length === 1 ? "" : "s"} (${countsText(delayedKinds)})` : null,
    infraLayers.length ? `${infraLayers.length} item${infraLayers.length === 1 ? "" : "s"} waiting on the infrastructure (${countsText(infraLayers)})` : null,
  ].filter((x): x is string => x !== null);
  const count = broken.length + corrected.length + delayedKinds.length + infraLayers.length;
  if (!parts.length) return [ok("core", "/items", { count: 0, of: waits.length })];
  const oldest = waits.find((w) => w.kind === "infra" || late(w));
  return [{
    id: "core", state: broken.length || stale ? "fail" : "warn", count, of: waits.length, since: oldest?.since ?? sweep?.at ?? null,
    to: oldest ? itemPath(oldest.repo, oldest.number) : "/items",
    text: `Item core: ${parts.join("; ")}`, brief: broken.length || stale ? "The item core is not keeping its items right" : "Some items wait longer than they should",
  }];
}

/** Rows read per pass: the jobs table is large, so only the newest ids are looked at. */
const STEP_WINDOW = 20_000;
const STEP_DAYS = 7;
const STEP_FAILED_RUNS = 3;
const STEP_MIN_STALL_MS = 6 * 3_600_000;

/**
 * One check per pipeline step (jobs the autopilot started) whose last three finished runs failed on more than one repo, or else whose
 * last three runs on one repo all failed, unless a run of the step on another repo succeeded since the first of them or within the
 * stall limit: a step that works on other repos is not stalled, and one repo's failing job waits out its own backoff
 * (src/runner/autopilot.ts failureBackoff). The stall limit is max(6 h, 4 x the median gap between successes over the last week, the
 * step's or the repo's); the check fails when the last success is older, else it warns.
 */
async function stepStalledChecks({ nowMs, f }: CheckCtx): Promise<Check[]> {
  const rows = f.stepRuns.map((r) => ({ step: r.step, repo: r.repo, state: r.state, error: r.error, endedAt: r.ended_at }));
  const bySteps = new Map<string, typeof rows>();
  for (const r of rows) bySteps.set(r.step, [...(bySteps.get(r.step) ?? []), r]);
  const out: Check[] = [];
  const stallOf = (runs: typeof rows): { lastOk: number | null; limit: number } => {
    const times = runs.filter((r) => r.state === "done" && r.endedAt).map((r) => Date.parse(r.endedAt!)).filter((t) => !Number.isNaN(t));
    const gaps = times.slice(0, -1).map((t, i) => t - times[i + 1]!).sort((a, b) => a - b);
    return { lastOk: times[0] ?? null, limit: Math.max(STEP_MIN_STALL_MS, 4 * (gaps.length ? gaps[Math.floor(gaps.length / 2)]! : 0)) };
  };
  for (const [step, all] of bySteps) {
    let worst: { repo: string | null; last: typeof rows; lastOk: number | null; limit: number } | null = null;
    // The step fails on several repos: its last three runs failed (the rows hold every repo's newest), not all on one repo.
    const newest = all.slice(0, STEP_FAILED_RUNS);
    if (newest.length === STEP_FAILED_RUNS && newest.every((r) => r.state === "failed") && new Set(newest.map((r) => r.repo)).size > 1) worst = { repo: null, last: newest, ...stallOf(all) };
    for (const repo of worst ? [] : new Set(all.map((r) => r.repo))) {
      const runs = all.filter((r) => r.repo === repo);
      const last = runs.slice(0, STEP_FAILED_RUNS);
      if (last.length < STEP_FAILED_RUNS || last.some((r) => r.state !== "failed")) continue;
      const { lastOk, limit } = stallOf(runs);
      // The step works on another repo: one of its runs there succeeded since this repo's failures began, or within the stall limit.
      const from = Date.parse(last[last.length - 1]!.endedAt ?? "");
      if (all.some((r) => r.repo !== repo && r.state === "done" && r.endedAt && (Date.parse(r.endedAt) > from || nowMs - Date.parse(r.endedAt) <= limit))) continue;
      if (!worst || (worst.lastOk !== null && (lastOk === null || lastOk < worst.lastOk))) worst = { repo, last, lastOk, limit };
    }
    if (!worst) continue;
    const { repo, last, lastOk, limit } = worst;
    const label = stepTitle(step);
    const errors = last.map((r) => (r.error ?? "failed").replace(/\s+/g, " ").trim()).sort((a, b) => a.length - b.length);
    const since7 = lastOk === null ? `in ${STEP_DAYS} days` : `since ${new Date(lastOk).toISOString().slice(0, 16).replace("T", " ")} UTC`;
    out.push({
      id: `step-stalled:${step}`, state: lastOk === null || nowMs - lastOk > limit ? "fail" : "warn", group: "steps", to: "/pipeline",
      since: last[last.length - 1]!.endedAt,
      text: `${label} has not completed a run${repo ? ` on ${repo}` : ""} ${since7}; its last ${last.length} runs${repo ? " there" : ""} failed (${clip(errors[0]!, 120)})`,
      brief: `${label} is failing`,
    });
  }
  return out;
}

/** Under the GitHub App identity: the app's keys must be readable (fail), and every tracked repo should be in its installation (warn). Nothing is listed under the box account. */
async function appIdentityChecks({ db, probe }: CheckCtx): Promise<Check[]> {
  if (await githubIdentity(db) !== "app") return [];
  let keys = false;
  try { keys = readAppSecrets() !== null; } catch { keys = false; }
  if (!keys) {
    const text = "The GitHub identity is the GitHub App, but no app keys are available";
    return [{ id: "app-keys", state: "fail", text, brief: "GitHub sign-in and writes are unavailable", since: null, to: "/admin/github-app" }];
  }
  const { uncovered } = coverageSnapshot(db, !probe);
  if (!uncovered.length) return [ok("app-keys", "/admin/github-app"), ok("app-coverage", "/admin/github-app")];
  const text = `The GitHub App does not cover ${uncovered.length} tracked repo${uncovered.length === 1 ? "" : "s"}: ${clip(uncovered.join(", "), 120)}`;
  return [ok("app-keys", "/admin/github-app"), { id: "app-coverage", state: "warn", text, brief: "The GitHub App does not cover every tracked repo", since: null, count: uncovered.length, to: "/admin/github-app" }];
}

/** Operators and maintainers whose stored GitHub App user token can no longer be refreshed: AutoCraft cannot act as them until they authorize again. Viewers approve nothing, so their tokens are left out. */
async function userTokensCheck({ f }: CheckCtx): Promise<Check[]> {
  const rows = f.userTokens;
  if (!rows.length) return [ok("user-tokens", "/admin/github-app")];
  const text = `AutoCraft can no longer act on GitHub as ${clip(rows.map((r) => r.login).join(", "), 120)} until ${rows.length === 1 ? "they authorize" : "each authorizes"} it again`;
  return [{ id: "user-tokens", state: "warn", text, brief: "AutoCraft can no longer act as some people on GitHub", since: rows[0]!.updated_at, count: rows.length, to: "/admin/github-app" }];
}

type Removal = { account: string; at: string; refused?: string };

/** Removals and refusals of the last FOREIGN_WARN_MS that no operator has acknowledged, newest first. */
function unackedRemovals(f: HealthFacts, nowMs: number): Removal[] {
  const from = new Date(nowMs - FOREIGN_WARN_MS).toISOString();
  const { ack, rows } = f.removals;
  return rows.filter((r) => r.at >= (ack && ack > from ? ack : from)).flatMap((r): Removal[] => {
    if (!r.target || (ack && r.at <= ack)) return [];
    try {
      const d = JSON.parse(r.details ?? "{}") as { state?: unknown; already?: unknown; refused?: unknown };
      if (typeof d.refused === "string") return [{ account: r.target, at: r.at, refused: d.refused }];
      return d.state === "done" && !d.already ? [{ account: r.target, at: r.at }] : [];
    } catch { return []; }
  });
}

/** The GitHub App was uninstalled from an account that is not an allowed owner (src/github/allowed-owners.ts): a warning for 24 hours, or until an operator acknowledges it. */
async function foreignInstallCheck({ nowMs, f }: CheckCtx): Promise<Check[]> {
  const removed = unackedRemovals(f, nowMs);
  if (!removed.length) return [ok("app-foreign-install", "/admin/github-app")];
  const gone = [...new Set(removed.filter((r) => !r.refused).map((r) => r.account))];
  const kept = removed.filter((r) => r.refused).map((r) => `${r.account} (covers ${r.refused})`);
  const parts = [
    ...(gone.length ? [`The GitHub App was installed on ${clip(gone.join(", "), 100)}, not ${gone.length === 1 ? "an allowed owner" : "allowed owners"}, and removed`] : []),
    ...(kept.length ? [`The GitHub App's installation on ${clip([...new Set(kept)].join(", "), 120)} is not on the allowed owners list and was kept`] : []),
  ];
  const text = parts.join("; ");
  return [{ id: "app-foreign-install", state: "warn", text, brief: "The GitHub App was installed on an account that may not use it", since: removed[0]!.at, count: removed.length, ack: "app-foreign-install", to: "/admin/github-app" }];
}

/** The last pass that binds contributors' account ids failed: the earlier PRs of the logins it did not bind count toward no tier until a pass succeeds. */
async function authorIdsCheck({ f }: CheckCtx): Promise<Check[]> {
  const err = f.syncState.author_ids_error;
  const passed = f.syncState.author_ids_backfilled_at;
  // A pass that succeeded after the error supersedes it.
  if (!err || (passed && passed >= (err.split(" ")[0] ?? ""))) return [ok("author-ids", "/contributors")];
  const n = f.unboundLogins;
  if (!n) return [ok("author-ids", "/contributors")];
  const at = err.split(" ")[0] ?? null;
  return [{ id: "author-ids", state: "warn", count: n, since: at, to: "/contributors",
    text: `Contributor account ids could not be read (${err.slice(at ? at.length + 1 : 0).trim() || "error"}): the earlier PRs of ${n} login${n === 1 ? "" : "s"} count toward no whitelist tier until the next sync reads them`,
    brief: "Some contributors' whitelist history cannot be read" }];
}

/** The outside-author surge breaker (src/outside.ts) while it is tripped; an operator resumes it on the Pipeline page. */
async function outsideSurgeCheck({ f }: CheckCtx): Promise<Check[]> {
  const t = f.surge.trip;
  if (!t?.active) return [ok("outside-surge", "/pipeline")];
  return [{ id: "outside-surge", state: "warn", text: `New items from outside authors are held: ${t.reason}`, brief: "New items from outside authors are held", since: t.trippedAt, count: f.surge.held, to: "/pipeline" }];
}

/** Model calls have waited for a helper and none has claimed anything in that time. */
async function remoteCallsCheck({ nowMs, f }: CheckCtx): Promise<Check[]> {
  const r = f.runner;
  if (!r) return [];
  const cutoff = nowMs - THRESHOLDS.remoteQueuedMs;
  const q = r.queued;
  if (!q.total || (r.lastLeaseAt !== null && r.lastLeaseAt >= cutoff)) return [ok("remote-calls", "/pipeline")];
  const text = `${q.total} model call${q.total === 1 ? " has" : "s have"} waited over ${minutes(THRESHOLDS.remoteQueuedMs)} for a user's helper, and no helper has claimed a call in that time`;
  return [{ id: "remote-calls", state: "warn", text, brief: "Model calls are waiting and no helper is claiming them", since: new Date(q.oldestMs ?? cutoff).toISOString(), count: q.total, to: "/pipeline" }];
}

/**
 * A helper that takes calls on its own is ready, yet the oldest queued call of a tier has waited past that
 * tier's limit (the helpers' models, reserves or repo choices may not fit it). Manual only helpers (manual-only.ts) do not count.
 */
async function remoteStarvedCheck({ nowMs, f }: CheckCtx): Promise<Check[]> {
  const r = f.runner;
  if (!r) return [];
  const ready = r.ready - r.manualOnly;
  if (!ready) return [ok("remote-starved", "/pipeline")];
  const out: Check[] = [];
  for (const tier of ["top", "mid", "small"] as const) {
    const limit = THRESHOLDS.remoteTierWaitMs[tier];
    const q = r.queued.byTier[tier];
    if (!q || !q.n || q.oldestMs === null) continue;
    out.push({ id: `remote-starved-${tier}`, state: "warn", count: q.n, since: new Date(q.oldestMs).toISOString(), to: "/pipeline",
      text: `The oldest queued ${tier}-tier model call has waited ${minutes(nowMs - q.oldestMs)} (limit ${minutes(limit)}) while ${ready} helper${ready === 1 ? " is" : "s are"} ready`,
      brief: `${tier[0]!.toUpperCase()}${tier.slice(1)}-tier model calls wait although a helper is ready` });
  }
  return out.length ? out : [ok("remote-starved", "/pipeline")];
}

/** Calls have waited past remoteQueuedMs while every fresh, ready Task Runner is Manual only: they wait for a person to pick them. */
async function remoteManualCheck({ f }: CheckCtx): Promise<Check[]> {
  const r = f.runner;
  if (!r) return [];
  if (!r.ready || r.manualOnly < r.ready) return [ok("remote-manual", "/agents?state=waiting")];
  const q = r.queued;
  if (!q.total || q.oldestMs === null) return [ok("remote-manual", "/agents?state=waiting")];
  return [{ id: "remote-manual", state: "warn", count: q.total, since: new Date(q.oldestMs).toISOString(), to: "/agents?state=waiting",
    text: `${q.total} model call${q.total === 1 ? " has" : "s have"} waited over ${minutes(THRESHOLDS.remoteQueuedMs)} while every ready Task Runner is Manual only`,
    brief: "Model calls wait for a pick: every ready Task Runner is Manual only" }];
}

/**
 * Pipeline-on repos that no Task Runner has been able to take calls on for NO_TAKER_MS (src/remote/takers.ts:
 * the dashboard's minute maintenance keeps the marks). Their queued calls are withdrawn and their work waits, often with
 * nothing queued at all, so the check goes by repo.
 */
async function remoteNoTakerCheck({ f }: CheckCtx): Promise<Check[]> {
  const r = f.runner;
  if (!r) return [];
  const rows = r.noTakerRepos;
  if (!rows.length) return [ok("remote-no-taker", "/agents?state=waiting")];
  const n = rows.length;
  return [{ id: "remote-no-taker", state: "warn", count: n, since: new Date(Math.min(...rows.map((x) => x.since))).toISOString(), to: "/agents?state=waiting",
    text: `No ready Task Runner has been able to take calls on ${clip(rows.map((x) => x.repo).join(", "), 120)} for over ${minutes(NO_TAKER_MS)}: their model work waits`,
    brief: "Some repos have no Task Runner that may take their model calls" }];
}

const READINESS_WORDS: Record<string, string> = { "quota-held": "holding for its reserve", paused: "paused", "cooled-off": "cooling off", "sandbox-failed": "failing its sandbox check", "version-refused": "too old to run calls", "harness-missing": "missing its model tool", failing: "failing", "login-refresh": "waiting for its Claude login to refresh" };

/**
 * Whether a Task Runner can take Discord calls now, from the runner rows of maintainers and operators, and when not, why. A runner
 * counts when its user has Interactive slots (slotsOf) and settings that let it take a Discord call: not Manual only, Other ticked
 * in My tasks (a Discord call's task), every item (a Discord call is about no item, or one nobody started).
 */
async function takersOf(db: Db, rows: TakerRow[], nowMs: number): Promise<{ ready: boolean; why: string | null }> {
  const accepted = await acceptedModels(db);
  const withSlots = rows.filter((r) => slotsOf(r.settings, r.role) > 0);
  const setting = (r: TakerRow): string | null => r.settings.manualOnly ? "set to Manual only"
    : skipsIn(r.settings.skipTasks).has(taskOfStep("discord-signal")) ? "set to skip Other tasks"
    : r.settings.taskItems !== "all" ? "set to take only some items" : null;
  const offersSmall = (models: string | null): boolean => {
    try { const m = JSON.parse(models ?? "{}") as Record<string, unknown>; return typeof m.small === "string" && familyOf(m.small, accepted.small) !== null; } catch { return false; }
  };
  const state = (r: TakerRow): string => setting(r) ?? (r.reported_at === null || Number(r.reported_at) < nowMs - STATUS_FRESH_MS ? "not connected"
    : r.cooled ? READINESS_WORDS["cooled-off"]! : r.readiness !== "ready" ? (READINESS_WORDS[r.readiness ?? ""] ?? "not ready") + (r.readiness === "quota-held" && r.until ? ` until ${r.until.slice(11, 16)} UTC` : "")
    : !offersSmall(r.models) ? "offering no small-tier model" : "ready");
  const states = withSlots.map(state);
  if (states.includes("ready")) return { ready: true, why: null };
  const why = !withSlots.length ? "no Task Runner has Interactive slots"
    : `${withSlots.length} Task Runner${withSlots.length === 1 ? " has" : "s have"} Interactive slots, ${states.length === 1 ? "and it is" : "but they are"} ${[...new Set(states)].join(" / ")}`;
  return { ready: false, why };
}

/** Whether a Task Runner can take Discord calls now (Discord configured; `applies` is false otherwise), and when not, why. Shared by interactiveNoTakerCheck and the Discord usage page. */
export async function interactiveTakers(db: Db, nowMs: number): Promise<{ applies: boolean; ready: boolean; why: string | null }> {
  if (!envVar("DISCORD_KEY_FILE")) return { applies: false, ready: true, why: null };
  return { applies: true, ...await takersOf(db, await loadTakerRows(db, nowMs), nowMs) };
}

/**
 * With Discord configured, Discord calls run in the Interactive slots (src/remote/interactive-slots.ts) of any maintainer's or
 * operator's Task Runner whose settings take them (takersOf), when it is ready and offers the small tier. Warns when none can take them now, or when a Discord call has waited
 * past THRESHOLDS.interactiveWaitMs (claims failing although a taker looks ready). The text names no login.
 */
async function interactiveNoTakerCheck({ db, nowMs, f }: CheckCtx): Promise<Check[]> {
  const id = "interactive-no-taker", to = "/agents?state=waiting";
  if (!f.takers || !f.runner) return [ok(id, to)];
  const t = await takersOf(db, f.takers, nowMs);
  if (!t.ready) return [{ id, state: "warn", to, since: null, text: `No Task Runner takes Discord calls: ${t.why}`, brief: "No Task Runner takes Discord calls" }];
  const q = f.runner.queued.interactive;
  if (!q.n || q.oldestMs === null) return [ok(id, to)];
  return [{ id, state: "warn", to, count: q.n, since: new Date(q.oldestMs).toISOString(),
    text: `${q.n} Discord call${q.n === 1 ? " has" : "s have"} waited over ${Math.round(THRESHOLDS.interactiveWaitMs / 1000)} seconds although a Task Runner has a free Interactive slot`,
    brief: "Discord calls wait although a Task Runner looks ready" }];
}

/** Core faults shown this long after they happened; a deploy that fixes the code makes the next try pass. */
const CORE_FAULT_SHOWN_MS = 24 * 3_600_000;

/** AutoCraft's own faults in item core tasks of the last day (task_runs.fault, FaultEnd), while the core is on. */
async function coreFaultsCheck({ db, nowMs, f }: CheckCtx): Promise<Check[]> {
  if (!f.core.on) return [];
  const faults = await (await import("./data/task/index.ts")).ownFaultsSince(db, new Date(nowMs - CORE_FAULT_SHOWN_MS).toISOString());
  const out: Check[] = faults.map((x) => ({
    id: `core-fault:${x.taskId}`, state: "warn", group: "steps", repo: x.item.repo, since: x.at, to: itemPath(x.item.repo, x.item.number),
    text: `${itemId(x.item)}: task ${x.taskId} (${x.kind}) stopped on AutoCraft's own fault: ${clip(x.error, 200)}`, brief: "A task stopped on AutoCraft's own fault",
  }) satisfies Check);
  return out.length ? out : [ok("core-faults", "/pipeline", { group: "steps" })];
}

/** A repo's merge pass or CI read in the core's merge job, or its clone's compaction, that failed, until that pass succeeds there (src/runner/core-pass-faults.ts). */
async function corePassChecks({ db, f }: CheckCtx): Promise<Check[]> {
  if (!f.core.on) return [];
  const faults = await (await import("./runner/core-pass-faults.ts")).loadPassFaults(db);
  const out: Check[] = faults.map((x) => ({
    id: `core-pass:${x.pass}:${x.repo}`, state: "warn", group: "steps", repo: x.repo, since: x.at, to: "/pipeline",
    text: `${x.pass === "merge" ? "The merge pass" : x.pass === "ci" ? "The CI read" : "Compacting the cached clone"} on ${x.repo} failed at ${x.at.slice(11, 16)} UTC: ${clip(x.error, 200)}`,
    brief: x.pass === "merge" ? "A merge pass failed" : x.pass === "ci" ? "Reading CI failed" : "Compacting a cached clone failed",
  }) satisfies Check);
  return out.length ? out : [ok("core-passes", "/pipeline", { group: "steps" })];
}

/**
 * Events the reducer failed to apply (src/item/events.ts), waiting for their retry or failed for good, while the core is on: their
 * item does not move until one applies or the sweep finds it. One check per repo (and one for re-checks), so a viewer sees those of
 * the repos they may see. Warns while any is stored; fails once the oldest was stored over THRESHOLDS.inboxStuckFailMs ago. The
 * text names its event, its item and its error.
 */
async function coreInboxCheck({ db, nowMs, f }: CheckCtx): Promise<Check[]> {
  if (!f.core.on) return [];
  const stuck = await (await import("./data/item/index.ts")).stuckInbox(db);
  if (!stuck.length) return [ok("core-inbox", "/pipeline", { group: "steps" })];
  return stuck.map(({ repo, count, oldest }) => {
    const e = oldest.event;
    const item = e && "item" in e ? e.item : null;
    const what = e ? `The ${e.kind} event${item ? ` on ${itemId(item)}` : " (a re-check)"}` : "An unreadable event";
    const state = oldest.failedAt ? `failed for good after ${oldest.tries} tries, kept until new code` : `still retrying after ${oldest.tries} tr${oldest.tries === 1 ? "y" : "ies"}`;
    const others = count > 1 ? `; ${count - 1} other event${count === 2 ? " is" : "s are"} not applied either` : "";
    return {
      id: repo === null ? "core-inbox" : `core-inbox:${repo}`, state: nowMs - Date.parse(oldest.createdAt) > THRESHOLDS.inboxStuckFailMs ? "fail" : "warn", group: "steps", count, since: oldest.createdAt,
      ...(repo !== null && { repo }), to: item ? itemPath(item.repo, item.number) : "/pipeline",
      text: `${what} has not been applied since ${oldest.createdAt.slice(11, 16)} UTC (${state}): ${clip(oldest.error ?? "no error recorded", 200)}${others}`,
      brief: "An event was not applied to an item",
    } satisfies Check;
  });
}

/**
 * GitHub refuses the app's writes of the "AutoCraft merge" check (no Checks: write permission, or no installation on a repo): merges
 * in repos whose merge check is on wait for it (src/merge/check.ts). Ok again once a write of the check goes through.
 */
async function mergeCheckCheck({ db }: CheckCtx): Promise<Check[]> {
  const { mergeCheckDeniedSince, mergeCheckUnseen } = await import("./data/merge/index.ts");
  const [since, unseen] = await Promise.all([mergeCheckDeniedSince(db), mergeCheckUnseen(db)]);
  if (since !== null) {
    const { DENIED_REASON } = await import("./merge/check.ts");
    return [{ id: "merge-check", state: "warn", since, to: "/pipeline", text: `Merges in repositories with the merge check on wait: ${DENIED_REASON}`, brief: "Merges wait for a GitHub App permission" }];
  }
  if (unseen.length) {
    const { MERGE_CHECK_NAME } = await import("./merge/check.ts");
    return [{ id: "merge-check", state: "warn", since: unseen[0]!.since, to: "/pipeline", text: `GitHub keeps refusing merges for the "${MERGE_CHECK_NAME}" check AutoCraft posts in ${unseen.map((u) => u.repo).join(", ")}: the ruleset may require the check from another app or under another name; the PRs ask a person`, brief: "A ruleset does not accept AutoCraft's merge check" }];
  }
  return [ok("merge-check", "/pipeline")];
}

/**
 * GitHub refuses the app's writes of the "AutoCraft CI" check in a repo whose CI AutoCraft runs (no Checks: write permission, or no
 * installation there): its PRs never see their CI result (src/autoci). Ok again once a write of the check goes through there.
 */
async function ciCheckCheck({ db }: CheckCtx): Promise<Check[]> {
  const [{ ciCheckDenied }, { CI_CHECK_NAME }] = await Promise.all([import("./data/build/index.ts"), import("./autoci/report.ts")]);
  const denied = await ciCheckDenied(db);
  if (!denied.length) return [ok("ci-check", "/pipeline")];
  return [{
    id: "ci-check", state: "warn", since: denied[0]!.since, to: "/pipeline",
    text: `GitHub refuses the "${CI_CHECK_NAME}" check in ${denied.map((d) => d.repo).join(", ")}: the GitHub App needs the Checks: write permission (and an installation on the repository) to report the CI AutoCraft runs`,
    brief: "AutoCraft CI waits for a GitHub App permission",
  }];
}

/**
 * A required check that never reports on merge cars holds each such car (src/merge/train/pass.ts readCars): a setup problem of the
 * repository, not of a PR, so a person sees the repo and the check here. Ok once no car waits for one.
 */
async function trainChecksCheck({ db, f }: CheckCtx): Promise<Check[]> {
  if (!f.core.on) return [];
  const [{ loadCarsNoted }, { UNREPORTED_NOTE }] = await Promise.all([import("./data/merge/index.ts"), import("./merge/train/pass.ts")]);
  const cars = await loadCarsNoted(db, UNREPORTED_NOTE);
  const byRepo = new Map<string, { checks: Set<string>; since: string }>();
  for (const c of cars) {
    const names = (c.summary ?? "").slice(UNREPORTED_NOTE.length).replace(/^:\s*/, "").split(", ").filter(Boolean);
    const e = byRepo.get(c.repo) ?? byRepo.set(c.repo, { checks: new Set(), since: c.updatedAt }).get(c.repo)!;
    for (const n of names) e.checks.add(n);
  }
  const out: Check[] = [...byRepo].map(([repo, e]) => ({
    id: `train-check:${repo}`, state: "warn", group: "steps", repo, since: e.since, to: "/landing-queue",
    text: `The landing queue in ${repo} waits: the required check${e.checks.size === 1 ? "" : "s"} ${[...e.checks].map((n) => `"${n}"`).join(", ")} never report${e.checks.size === 1 ? "s" : ""} on merge cars; the repository's workflows or rules need to run ${e.checks.size === 1 ? "it" : "them"} on the integration branches`,
    brief: "A landing queue waits for a required check",
  }) satisfies Check);
  return out.length ? out : [ok("train-checks", "/landing-queue", { group: "steps" })];
}

/**
 * The job workers (src/jobworker/main.ts, src/data/jobs/workers.ts): warns while job_host is `workers` and jobs are queued but no worker
 * has beat within JOB_WORKER_FRESH_MS; when a fresh worker's event-loop delay or memory has stayed over its limit for
 * THRESHOLDS.jobWorkerOverMs; and when a dispatched job has waited THRESHOLDS.jobWorkerVersionWaitMs while no fresh worker reads its
 * saved-state version (a rollback, or workers of an older release). Ok otherwise, with the fresh workers and their room.
 */
async function jobWorkersCheck({ nowMs, f }: CheckCtx): Promise<Check[]> {
  const w = f.jobWorkers;
  const fresh = w.workers.filter((r) => freshWorker(r, nowMs));
  const out: Check[] = [];
  if (w.host === "workers" && w.queued > 0 && !fresh.length) {
    const last = w.workers.map((r) => r.beat_at).filter((b): b is string => !!b).sort().at(-1) ?? null;
    const brief = "No job worker is running";
    out.push({ id: "job-workers", state: "warn", brief, since: last, count: w.queued, to: "/pipeline",
      text: `${w.queued} job${w.queued === 1 ? " is" : "s are"} queued while job_host is workers, and no job worker has reported in the last ${Math.round(JOB_WORKER_FRESH_MS / 1000)} s` });
  }
  const over = fresh.filter((r) => r.over_since && nowMs - Date.parse(r.over_since) >= THRESHOLDS.jobWorkerOverMs).sort((a, b) => a.over_since!.localeCompare(b.over_since!));
  if (over.length) {
    const r = over[0]!;
    out.push({ id: "job-workers", state: "warn", brief: "A job worker is overloaded", since: r.over_since, count: over.length, to: "/pipeline",
      text: `${over.length} job worker${over.length === 1 ? " has" : "s have"} been over the event-loop delay or memory limit for ${minutes(nowMs - Date.parse(r.over_since!))} and claim nothing meanwhile (${r.id}: ${r.lag_ms ?? "-"} ms delay, ${r.rss_mb ?? "-"} MB)` });
  }
  const u = w.unreadable;
  if (u && nowMs - Date.parse(u.dispatched_at) >= THRESHOLDS.jobWorkerVersionWaitMs) {
    out.push({ id: "job-workers", state: "warn", brief: "A job waits for a newer job worker", since: u.dispatched_at, to: "/pipeline",
      text: `Job ${u.id} has waited ${minutes(nowMs - Date.parse(u.dispatched_at))} for a job worker that reads its saved state (version ${u.saved_version}); no running worker does` });
  }
  // One entry per check id: the first cause names the check, and the texts of all are joined.
  if (out.length) return [{ ...out[0]!, text: out.map((c) => c.text).join("; "), since: out.map((c) => c.since).filter((x): x is string => !!x).sort()[0] ?? null }];
  const room = fresh.filter((r) => !r.draining).reduce((n, r) => n + (r.room ?? 0), 0);
  return [ok("job-workers", "/pipeline", fresh.length ? { text: `${fresh.length} job worker${fresh.length === 1 ? "" : "s"}, room for ${room} jobs`, count: fresh.length } : {})];
}

/**
 * Repos whose reference quote check is off because the rebuild of their stored shingle hashes keeps failing in a running job worker
 * (src/reference-lint.ts referenceRebuildFailures, published with the worker's beat): one warning per repo once it has failed for
 * THRESHOLDS.referenceRebuildFailingMs or THRESHOLDS.referenceRebuildFailures times in a row. Ok again once a rebuild succeeds.
 */
async function referenceHashesCheck({ nowMs, f }: CheckCtx): Promise<Check[]> {
  // One worker's entry as a whole (its stamp is not published, so entries of two workers do not add up): of those over a
  // threshold, the one with the most failures, then the earliest first failure.
  const byRepo = new Map<string, { since: string; failures: number; error: string }>();
  for (const w of f.jobWorkers.workers) {
    if (!freshWorker(w, nowMs)) continue;
    for (const x of w.reference_failing ?? []) {
      if (x.failures < THRESHOLDS.referenceRebuildFailures && !(nowMs - Date.parse(x.since) >= THRESHOLDS.referenceRebuildFailingMs)) continue;
      const e = byRepo.get(x.repo);
      if (!e || x.failures > e.failures || (x.failures === e.failures && x.since < e.since)) byRepo.set(x.repo, { since: x.since, failures: x.failures, error: x.error });
    }
  }
  const out: Check[] = [];
  for (const [repo, e] of [...byRepo].sort(([a], [b]) => a.localeCompare(b))) {
    const ms = nowMs - Date.parse(e.since);
    out.push({
      id: `reference-hashes:${repo}`, state: "warn", group: "reference-hashes", repo, since: e.since, to: "/pipeline",
      text: `The reference quote check is off for ${repo}: the rebuild of its stored shingle hashes has failed ${e.failures} time${e.failures === 1 ? "" : "s"} in ${minutes(Math.max(0, ms))} (${clip(e.error, 200)}); replies that quote its reference pages go out unchecked until a rebuild succeeds`,
      brief: "A repo's reference quote check is off",
    });
  }
  return out.length ? out : [ok("reference-hashes", "/pipeline", { group: "reference-hashes" })];
}

/**
 * Since when the minutes of one path (oldest first) have met `over` without a break, up to the latest, which is at most
 * THRESHOLDS.pathStaleMs old; null when the latest does not meet it, or is older. A gap of more than one missing minute (the path
 * did not run) breaks the run.
 */
export function overSince(rows: readonly PathStatRow[], over: (r: PathStatRow) => boolean, nowMs: number): string | null {
  const ms = (m: string): number => Date.parse(`${m}:00Z`);
  const last = rows.at(-1);
  if (!last || nowMs - ms(last.minute) > THRESHOLDS.pathStaleMs || !over(last)) return null;
  let start = last.minute;
  for (let i = rows.length - 2; i >= 0; i--) {
    const r = rows[i]!;
    if (ms(start) - ms(r.minute) > 2 * 60_000 || !over(r)) break;
    start = r.minute;
  }
  return start;
}

/**
 * How long a run that started at `since` (a minute from overSince) has lasted, as text. The minutes of a path whose run reaches
 * back from the latest are read PATHS_LONG_WINDOW_MS back (loadHealthFacts), so a run that starts at their start is longer than it
 * shows: "at least".
 */
function runFor(since: string, nowMs: number): string {
  const start = Date.parse(`${since}:00Z`);
  return `${start - (nowMs - PATHS_LONG_WINDOW_MS) <= 60_000 ? "at least " : ""}${minutes(nowMs - start)}`;
}

/** A path minute's queue age: the larger of its p95 and the oldest unit it left waiting. */
const queueAge = (r: PathStatRow): number => Math.max(r.queue_p95_ms, r.queue_oldest_ms);
const seconds = (ms: number): string => (ms < 10_000 ? `${(ms / 1000).toFixed(1)} s` : ms < 120_000 ? `${Math.round(ms / 1000)} s` : minutes(ms));

/** The minutes of each path in HealthFacts.paths, oldest first. */
function pathRows(f: HealthFacts): Map<string, PathStatRow[]> {
  const out = new Map<string, PathStatRow[]>();
  for (const r of f.paths) if (pathDef(r.scope)) (out.get(r.scope) ?? out.set(r.scope, []).get(r.scope)!).push(r);
  return out;
}

/**
 * Each path with a queue-age target (src/db/path-meter.ts PATHS): its queue age (the larger of the p95 of the units it handled and
 * the oldest it left waiting) has been over the target in every minute for THRESHOLDS.pathQueueWarnMs (warn) or
 * THRESHOLDS.pathQueueFailMs (fail). Ok otherwise, with the latest minute's age as its text.
 */
async function pathQueueChecks({ nowMs, f }: CheckCtx): Promise<Check[]> {
  const rows = pathRows(f);
  return Object.entries(PATHS).filter(([, d]) => d.targetMs !== null).map(([path, d]) => {
    const id = `path-queue:${path}`, mine = rows.get(path) ?? [], target = d.targetMs!;
    const since = overSince(mine, (r) => queueAge(r) > target, nowMs);
    const forMs = since === null ? 0 : nowMs - Date.parse(`${since}:00Z`);
    const last = mine.at(-1);
    if (since === null || forMs < THRESHOLDS.pathQueueWarnMs) {
      return ok(id, "/pipeline", { group: "paths", ...(last && nowMs - Date.parse(`${last.minute}:00Z`) <= THRESHOLDS.pathStaleMs && { text: `${path}: queue age ${seconds(queueAge(last))} (target ${seconds(target)})` }) });
    }
    const worst = Math.max(...mine.filter((r) => r.minute >= since).map(queueAge));
    return {
      id, group: "paths", state: forMs >= THRESHOLDS.pathQueueFailMs ? "fail" : "warn", since: new Date(Date.parse(`${since}:00Z`)).toISOString(), to: "/pipeline",
      text: `${path}: the queue age has been over its target of ${seconds(target)} for ${runFor(since, nowMs)}, up to ${seconds(worst)} (units: ${d.units})`,
      brief: "Work waits longer than its target",
    } satisfies Check;
  });
}

/** Each path with a round-trip budget whose minutes with units have used over twice the budget per unit for THRESHOLDS.pathTripsMs (warn). */
async function pathTripsChecks({ nowMs, f }: CheckCtx): Promise<Check[]> {
  const out: Check[] = [];
  for (const [path, mine] of pathRows(f)) {
    const d = pathDef(path)!;
    if (d.budget === null) continue;
    const perUnit = (r: PathStatRow): number => r.round_trips / r.units;
    const since = overSince(mine.filter((r) => r.units > 0), (r) => perUnit(r) > 2 * d.budget!, nowMs);
    if (since === null || nowMs - Date.parse(`${since}:00Z`) < THRESHOLDS.pathTripsMs) continue;
    const run = mine.filter((r) => r.minute >= since && r.units > 0);
    const trips = run.reduce((n, r) => n + r.round_trips, 0), units = run.reduce((n, r) => n + r.units, 0);
    out.push({
      id: `path-trips:${path}`, group: "paths", state: "warn", since: new Date(Date.parse(`${since}:00Z`)).toISOString(), to: "/pipeline",
      text: `${path}: ${(trips / units).toFixed(1)} database round trips per unit (units: ${d.units}) for ${runFor(since, nowMs)}, over twice its budget of ${d.budget}`,
      brief: "A path costs more database round trips than it should",
    });
  }
  return out.length ? out : [ok("path-trips", "/pipeline", { group: "paths" })];
}

/** Webhook deliveries the delivery checks found failed in the last hour (src/github/deliveries.ts), by status (warn). */
async function webhookFailuresCheck({ f }: CheckCtx): Promise<Check[]> {
  const n = f.webhookFailed.reduce((k, r) => k + r.n, 0);
  if (!n) return [ok("webhook-failures", "/pipeline")];
  return [{
    id: "webhook-failures", state: "warn", since: null, count: n, to: "/pipeline", brief: "Webhook deliveries failed",
    text: `${n} webhook deliver${n === 1 ? "y" : "ies"} failed in the last hour (${f.webhookFailed.map((r) => `${r.n}× ${r.status}`).join(", ")}); each is asked for again up to three attempts, and the next sync run polls`,
  }];
}

/**
 * The p99 of the time from GitHub's creation of an item to its `opened` event in the core, over the items opened in the last hour:
 * ok with it as the text, warn when it passes the new-items path's target.
 */
async function newItemLatencyCheck({ f }: CheckCtx): Promise<Check[]> {
  const xs = [...f.newItemLatencies].sort((a, b) => a - b);
  if (!xs.length) return [ok("new-item-latency", "/pipeline")];
  const p99 = xs[Math.min(xs.length - 1, Math.ceil(0.99 * xs.length) - 1)]!;
  const target = PATHS["new-items"]!.targetMs!;
  const text = `New items reached the core ${seconds(p99)} after GitHub created them (p99 of ${xs.length} in the last hour)`;
  return [p99 > target
    ? { id: "new-item-latency", state: "warn", since: null, count: xs.length, to: "/pipeline", brief: "New items reach AutoCraft late", text: `${text}, over the target of ${seconds(target)}` }
    : ok("new-item-latency", "/pipeline", { text, count: xs.length })];
}

/** Every check, in the order the lists show them. */
const SOURCES: ((ctx: CheckCtx) => Promise<Check[]>)[] = [runnerCheck, scaleCheck, idleCheck, jobWorkersCheck, referenceHashesCheck, leaderChecks, workerChecks, volumesCheck, workspaceStartCheck, queueCheck, confidentialCheck, syncCheck, syncRepoChecks, rateCheck, deadlineChecks, coreCheck, coreFaultsCheck, corePassChecks, coreInboxCheck, stepStalledChecks, appIdentityChecks, userTokensCheck, foreignInstallCheck, authorIdsCheck, outsideSurgeCheck, remoteCallsCheck, remoteStarvedCheck, remoteManualCheck, remoteNoTakerCheck, interactiveNoTakerCheck, mergeCheckCheck, ciCheckCheck, trainChecksCheck, pathQueueChecks, pathTripsChecks, webhookFailuresCheck, newItemLatencyCheck];

/** What `loadHealthFacts` needs from the thresholds and the environment. */
export const healthOptions = () => ({
  leaderStaleMs: THRESHOLDS.leaderStaleMs, taskQueuedMs: THRESHOLDS.taskQueuedMs, foreignWarnMs: FOREIGN_WARN_MS, discord: !!envVar("DISCORD_KEY_FILE"), stepWindow: STEP_WINDOW, stepDays: STEP_DAYS, stepLast: STEP_FAILED_RUNS,
  thresholds: { queuedMs: THRESHOLDS.remoteQueuedMs, tierWaitMs: { ...THRESHOLDS.remoteTierWaitMs }, interactiveWaitMs: THRESHOLDS.interactiveWaitMs, callerStaleMs: CALLER_STALE_MS, noTakerMs: NO_TAKER_MS },
});

/** Every check over facts already loaded; the checks that probe GitHub or the identity run here, after the load. */
export async function checksOf(db: Db, f: HealthFacts, o: { nowMs: number; probe?: boolean; textless?: boolean }): Promise<Check[]> {
  return (await Promise.all(SOURCES.map((c) => c({ db, nowMs: o.nowMs, probe: o.probe, textless: o.textless, f })))).flat();
}

export async function computeChecks(db: Db, nowMs: number = Date.now(), probe = false, textless = false): Promise<Check[]> {
  return await checksOf(db, await loadHealthFacts(db, nowMs, healthOptions()), { nowMs, probe, textless });
}

/** The answer of GET /healthz/checks for staff: states, times and counts only; no repo, environment, account or error text. */
export type PublicCheck = { id: string; state: CheckState; since: string | null; count?: number; of?: number };

export function publicChecks(checks: Check[]): { status: CheckState; checks: PublicCheck[] } {
  const out: PublicCheck[] = [];
  const groups = new Map<string, Check[]>();
  for (const c of checks) {
    if (c.group) groups.set(c.group, [...(groups.get(c.group) ?? []), c]);
    else out.push({ id: c.id, state: c.state, since: c.since, ...(c.count !== undefined ? { count: c.count } : {}), ...(c.of !== undefined ? { of: c.of } : {}) });
  }
  for (const [id, list] of groups) {
    const bad = list.filter((c) => c.state !== "ok");
    out.push({
      id, state: bad.some((c) => c.state === "fail") ? "fail" : bad.length ? "warn" : "ok",
      since: bad.map((c) => c.since).filter((x): x is string => !!x).sort()[0] ?? null, count: bad.length, of: list[0]!.of ?? list.length,
    });
  }
  const status = out.some((c) => c.state === "fail") ? "fail" : out.some((c) => c.state === "warn") ? "warn" : "ok";
  return { status, checks: out };
}

/** What an anonymous caller (external monitoring) reads: each check's name and state, without counts or times. */
export const anonymousChecks = (body: ReturnType<typeof publicChecks>): { status: CheckState; checks: Pick<PublicCheck, "id" | "state">[] } =>
  ({ status: body.status, checks: body.checks.map(({ id, state }) => ({ id, state })) });

let cached: { db: Db; at: number; full: string; plain: string; fail: boolean } | null = null;

/**
 * Answers GET/HEAD /healthz/checks: 200 when every check is ok or warn, 503 when one fails; returns false for any other request.
 * No auth: anyone gets the names and states (`anonymousChecks`); `staff` (a signed-in operator or maintainer) also gets the times and
 * counts of `publicChecks`. The answer is reused for `ttlMs`, since anyone can call this.
 */
export async function serveChecks(req: IncomingMessage, res: ServerResponse, db: Db, nowMs: number = Date.now(), ttlMs = 5_000, staff: (req: IncomingMessage) => Promise<boolean> = async () => false): Promise<boolean> {
  if ((req.method !== "GET" && req.method !== "HEAD") || (req.url ?? "").split("?")[0] !== "/healthz/checks") return false;
  const who = staff(req);
  void who.catch(() => {});
  if (!cached || cached.db !== db || Date.now() - cached.at >= ttlMs) {
    let body: ReturnType<typeof publicChecks>;
    try {
      body = publicChecks(await computeChecks(db, nowMs, true, true));
    } catch {
      body = { status: "fail", checks: [{ id: "database", state: "fail", since: null }] };
    }
    cached = { db, at: Date.now(), full: JSON.stringify({ ...body, at: new Date(nowMs).toISOString() }), plain: JSON.stringify(anonymousChecks(body)), fail: body.status === "fail" };
  }
  const text = await who ? cached.full : cached.plain;
  res.writeHead(cached.fail ? 503 : 200, { ...PROBE_HEADERS, "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "content-length": Buffer.byteLength(text) });
  res.end(req.method === "HEAD" ? undefined : text);
  return true;
}
