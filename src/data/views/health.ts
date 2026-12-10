// reads: build.build_envs, access.user_tokens, access.access, control.audit
// The inputs of every health check, loaded in one wave. The checks stay pure functions over these facts in src/health-checks.ts.
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import { leaderStatus } from "../../db/leader.ts";
import { LEADER_ROLES } from "../../db/fence.ts";
import * as build from "../build/index.ts";
import * as control from "../control/index.ts";
import * as intake from "../intake/index.ts";
import * as jobs from "../jobs/index.ts";
import * as mirror from "../mirror/index.ts";
import * as runners from "../runners/index.ts";
import * as security from "../security/index.ts";
import type { RunnerHealth, UserSettings } from "../runners/types.ts";
import type { HealthThresholds } from "../runners/views.ts";
import type { EndpointStatus } from "../build/types.ts";
import type { DeadlineStop, PathStatRow, StepRun } from "../jobs/types.ts";
import { minuteOf, pathDef, WEBHOOK_FAILED_PREFIX } from "../../db/path-meter.ts";
import type { RepoErrorRow, SyncRunRow, SyncState } from "../mirror/types.ts";
import type { TrackedRepo, TripRow } from "../control/types.ts";

export type HealthEnv = { id: string; label: string; kind: string; last_seen_at: string | null; created_at: string; health: string | null; health_at: string | null };
export type LeaderFacts = { role: string; status: { leader: { at: string; since: string } | null; standbys: number; unwatched: boolean } | null };
export type RemovalRow = { at: string; target: string | null; details: string | null };
/** A waiting item's wait as item_state stores it (src/data/item). */
export type CoreWait = { repo: string; number: number; kind: string; ref: string | null; since: string; until: string | null; detail: string | null };
/** A maintainer's or operator's Task Runner token with its last status and its user's Task Runner settings (the Discord taker check). */
export type TakerRow = { id: number; login: string; role: string; settings: UserSettings; readiness: string | null; until: string | null; models: string | null; reported_at: number | string | null; cooled: boolean };

export type HealthFacts = {
  heartbeat: string | null;
  /** A part of the runner's work fails since then (src/runner/runner.ts TickFailure). */
  tickFailure: { since: string; state: "warn" | "fail"; error: string } | null;
  /** The runner's job cap and its parts as JSON (src/runner/capacity.ts JobCapacity), as it stored them last. */
  jobCapacity: string | null;
  /** The runner's latest scale reading as JSON (src/runner/scale.ts ScaleMark). */
  scale: string | null;
  leaders: LeaderFacts[];
  endpoint: EndpointStatus | null;
  envs: HealthEnv[];
  /** Queued build tasks older than the window; the private ones are counted apart when no confidential environment has reported. */
  queued: { all: { n: number; oldest: string | null }; withoutPrivate: { n: number; oldest: string | null } };
  confidentialReadyAt: number | null;
  privateQueued: { n: number; oldest: string | null };
  envWaits: { n: number; oldest: string | null };
  syncRuns: SyncRunRow[];
  /** Start of the oldest sync run kept: the earliest time a never-written `polled_at` can be counted from. */
  firstSyncRunAt: string | null;
  syncState: SyncState;
  tracked: Map<string, TrackedRepo>;
  repoErrors: RepoErrorRow[];
  deadlines: DeadlineStop[];
  stepRuns: StepRun[];
  /** The item core: whether it is on (setting core_v2), its last sweep, and every waiting item's wait. */
  core: { on: boolean; sweep: jobs.SweepMark | null; waits: CoreWait[] };
  userTokens: { login: string; updated_at: string }[];
  removals: { ack: string | null; rows: RemovalRow[] };
  unboundLogins: number;
  surge: { trip: TripRow | undefined; held: number };
  runner: RunnerHealth | null;
  takers: TakerRow[] | null;
  /**
   * Workspace tool calls of the last START_DEADLINE_WINDOW_MS that hit a start deadline: of the exec into the pod, or of the relay.
   * `since`: the first failure of the current run (start-deadline failures less than START_DEADLINE_WINDOW_MS apart, however far back
   * the run goes); null with none in the window.
   */
  startDeadlines: { exec: number; relay: number; since: string | null };
  /** The job workers and the jobs dispatched to them (src/data/jobs/workers.ts), and where jobs run (setting job_host). */
  jobWorkers: jobs.JobWorkerFacts & { host: "runner" | "workers" };
  /**
   * The per-path minutes (db_stats, src/db/path-meter.ts) of the last PATHS_WINDOW_MS, failure counts left out, oldest first; a path
   * whose latest run over its target or budget reaches the start of that window has its minutes of the last PATHS_LONG_WINDOW_MS.
   */
  paths: PathStatRow[];
  /** Failed webhook deliveries the delivery checks found in the last hour, by status (`502`, `no answer`), most first. */
  webhookFailed: { status: string; n: number }[];
  /**
   * The items opened in the core in the last hour (their `opened` event) that GitHub created at most NEW_ITEM_SPAN_MS before it:
   * ms from GitHub's created_at to the event. An item first seen long after it was created (a repo just tracked) is left out.
   */
  newItemLatencies: number[];
};

/** The span of HealthFacts.paths: long enough for a queue age over its target for the fail threshold, with room. */
export const PATHS_WINDOW_MS = 20 * 60_000;
/**
 * How far back the minutes of a path whose run over its target (or its round-trip budget) reaches the start of that window are
 * read, so the run's start and length show beyond PATHS_WINDOW_MS. A run longer than this is shown as starting here.
 */
export const PATHS_LONG_WINDOW_MS = 24 * 3600_000;
/** The span of HealthFacts.webhookFailed and newItemLatencies. */
export const FAILED_WINDOW_MS = 3600_000;
/** An item counts toward the new-item latency only when GitHub created it at most this long before the window starts. */
const NEW_ITEM_SPAN_MS = 3600_000;

/** The window of HealthFacts.startDeadlines. */
export const START_DEADLINE_WINDOW_MS = 3600_000;
/** How many of the newest sync runs the health facts load; a streak that fills them is longer than they show. */
export const SYNC_RUN_WINDOW = 20;

export type HealthOptions = {
  thresholds: HealthThresholds; leaderStaleMs: number; taskQueuedMs: number; foreignWarnMs: number;
  /** Whether Discord is configured: the Interactive taker rows are read only then. */
  discord: boolean; stepWindow: number; stepDays: number; stepLast: number;
};

/**
 * The live Task Runner tokens of maintainers and operators (the roles whose runners take Discord calls) with their helper status and
 * their users' Task Runner settings, for the Discord taker check. One wave of 2 statements.
 */
export async function loadTakerRows(db: Db, nowMs: number): Promise<TakerRow[]> {
  const q = queryDb(db);
  const [rows, settings] = await db.together(() => Promise.all([
    q.all(q.k.selectFrom("main.mcp_tokens as t").innerJoin("main.access as a", "a.login", "t.login")
      .leftJoin("main.remote_helpers as h", "h.token_id", "t.id")
      .select(["t.id", "t.login", "a.role", "h.readiness", "h.until", "h.models", "h.reported_at",
        (eb) => eb.exists(eb.selectFrom("main.remote_runner_cooloffs as co").select(eb.lit(1).as("one")).whereRef("co.token_id", "=", "t.id").where("co.until", ">", nowMs)).as("cooled")])
      .where("t.kind", "=", "runner").where("t.expires_at", ">", new Date(nowMs).toISOString()).where("a.role", "in", ["maintainer", "operator"])),
    runners.loadUserSettings(db, "all"),
  ]));
  return rows.map((r) => ({
    ...r, id: Number(r.id), cooled: !!Number(r.cooled),
    settings: settings.get(r.login.toLowerCase()) ?? runners.settingsByLogin([], [r.login]).get(r.login.toLowerCase())!,
  })) as TakerRow[];
}

/** The `webhook-failed:<status>` minutes added up by status, most first. */
function failedByStatus(rows: readonly PathStatRow[]): HealthFacts["webhookFailed"] {
  const by = new Map<string, number>();
  for (const r of rows) by.set(r.scope.slice(WEBHOOK_FAILED_PREFIX.length), (by.get(r.scope.slice(WEBHOOK_FAILED_PREFIX.length)) ?? 0) + r.units);
  return [...by].filter(([, n]) => n > 0).map(([status, n]) => ({ status, n })).sort((a, b) => b.n - a.n || a.status.localeCompare(b.status));
}

function failureOf(value: string | undefined): HealthFacts["tickFailure"] {
  try { return value ? JSON.parse(value) as HealthFacts["tickFailure"] : null; } catch { return null; }
}

/**
 * `rows` (the last PATHS_WINDOW_MS) with the minutes of the last PATHS_LONG_WINDOW_MS for each path whose first minute is at the
 * window's start and over its target or twice its round-trip budget: its run may reach back further than the rows show.
 * (The checks in src/health-checks.ts decide the same over-ness.) Reads nothing more when no path is over at the start.
 */
async function longRuns(db: Db, nowMs: number, rows: readonly PathStatRow[]): Promise<PathStatRow[]> {
  const first = new Map<string, PathStatRow>();
  for (const r of rows) if (!first.has(r.scope)) first.set(r.scope, r);
  const edge = nowMs - PATHS_WINDOW_MS + 60_000;
  const longer = [...first.values()].filter((r) => {
    const d = pathDef(r.scope);
    if (!d || Date.parse(`${r.minute}:00Z`) > edge) return false;
    return (d.targetMs !== null && Math.max(r.queue_p95_ms, r.queue_oldest_ms) > d.targetMs) || (d.budget !== null && r.units > 0 && r.round_trips / r.units > 2 * d.budget);
  }).map((r) => r.scope);
  if (!longer.length) return [...rows];
  const since = minuteOf(nowMs - PATHS_LONG_WINDOW_MS);
  const more = (await Promise.all(longer.map(async (scope) => (await jobs.loadPathStats(db, since, { prefix: scope })).filter((r) => r.scope === scope)))).flat();
  return [...rows.filter((r) => !longer.includes(r.scope)), ...more].sort((a, b) => a.minute.localeCompare(b.minute) || a.scope.localeCompare(b.scope));
}

export async function loadHealthFacts(db: Db, nowMs: number, o: HealthOptions): Promise<HealthFacts> {
  const q = queryDb(db);
  const cutoff = new Date(nowMs - o.taskQueuedMs).toISOString();
  const from = new Date(nowMs - o.foreignWarnMs).toISOString();
  const [lanes, endpoint, envs, queuedAll, queuedPublic, confidentialReadyAt, privateQueued, envWaits, syncRuns, firstSyncRunAt, syncState, tracked, repoErrors, deadlines, stepRuns,
    userTokens, ack, removalRows, trip, held, runner, takers, leaders, coreCfg, coreWaits, startDeadlines, jobWorkers, recentPaths, failed, opened] = await db.together(() => Promise.all([
    jobs.loadLaneState(db, ["mark"]),
    build.loadEndpointStatus(db),
    q.all(q.k.selectFrom("build_envs").select(["id", "label", "kind", "last_seen_at", "created_at", "health", "health_at"]).where("enabled", "=", 1).orderBy("id")),
    build.loadQueuedStats(db, { olderThan: cutoff }),
    build.loadQueuedStats(db, { olderThan: cutoff, excludePrivate: true }),
    build.loadConfidentialReadyAt(db),
    build.loadQueuedStats(db, { privateOnly: true }),
    security.countEnvWaits(db),
    mirror.loadSyncRuns(db, SYNC_RUN_WINDOW),
    mirror.loadFirstSyncRunAt(db),
    mirror.loadSyncState(db),
    control.loadTrackedRepos(db),
    mirror.loadRepoErrors(db),
    jobs.loadDeadlineStops(db),
    jobs.loadStepRuns(db, { requestedBy: "pipeline", sinceDays: o.stepDays, window: o.stepWindow, last: o.stepLast, nowMs }),
    q.all(q.k.selectFrom("user_tokens").innerJoin("access", "access.login", "user_tokens.login")
      .select(["user_tokens.login", "user_tokens.updated_at"]).where("user_tokens.status", "=", "refresh-failed")
      .where("access.role", "in", ["operator", "maintainer"]).orderBy("user_tokens.updated_at")),
    q.get(q.k.selectFrom("audit").select((eb) => eb.fn.max<string | null>("at").as("at")).where("action", "=", "app-foreign-install-ack")),
    q.all(q.k.selectFrom("audit").select(["at", "target", "details"]).where("action", "=", "app-install-removed").where("at", ">=", from).orderBy("at", "desc")),
    control.loadTrip(db, "outside-surge"),
    intake.countHolds(db, { reason: "surge" }),
    runners.loadRunnerHealth(db, nowMs, o.thresholds),
    o.discord ? loadTakerRows(db, nowMs) : Promise.resolve(null),
    Promise.all(LEADER_ROLES.map(async (role): Promise<LeaderFacts> => ({ role, status: await leaderStatus(db, role, o.leaderStaleMs, nowMs) }))),
    control.readConfig(db, [control.SETTINGS.coreV2.name, control.SETTINGS.jobHost.name]),
    q.all(q.k.selectFrom("item_state").select(["repo", "number", "wait_kind as kind", "wait_ref as ref", "wait_since as since", "wait_until as until", "wait_detail as detail"])
      .where("state", "=", "waiting").where("wait_kind", "is not", null).orderBy("wait_since")),
    build.countStartDeadlines(db, nowMs, START_DEADLINE_WINDOW_MS),
    jobs.loadJobWorkerFacts(db, nowMs),
    jobs.loadPathStats(db, minuteOf(nowMs - PATHS_WINDOW_MS), { notPrefix: WEBHOOK_FAILED_PREFIX }),
    jobs.loadPathStats(db, minuteOf(nowMs - FAILED_WINDOW_MS), { prefix: WEBHOOK_FAILED_PREFIX }),
    q.all(q.k.selectFrom("item_events as e").innerJoin("items as i", (j) => j.onRef("i.repo", "=", "e.repo").onRef("i.number", "=", "e.number"))
      .select(["e.at", "i.created_at"]).where("e.kind", "=", "opened").where("e.at", ">=", new Date(nowMs - FAILED_WINDOW_MS).toISOString())
      .where("i.created_at", ">=", new Date(nowMs - FAILED_WINDOW_MS - NEW_ITEM_SPAN_MS).toISOString())),
  ]));
  const paths = await longRuns(db, nowMs, recentPaths);
  // Reading the unbound logins costs a scan, so it waits for an error that could make it matter.
  const unbound = syncState.author_ids_error ? new Set((await mirror.loadUnboundLoginPrs(db)).map((r) => r.login)).size : 0;
  const ackAt = ack?.at ?? null;
  return {
    heartbeat: lanes.get("mark|heartbeat|")?.value ?? null, tickFailure: failureOf(lanes.get("mark|tick_failure|")?.value), jobCapacity: lanes.get("mark|job_capacity|")?.value ?? null,
    scale: lanes.get("mark|scale|")?.value ?? null,
    leaders, endpoint, envs: envs as HealthEnv[],
    queued: { all: queuedAll, withoutPrivate: queuedPublic }, confidentialReadyAt, privateQueued, envWaits,
    syncRuns, firstSyncRunAt, syncState, tracked, repoErrors, deadlines, stepRuns,
    core: { on: coreCfg.coreV2, sweep: jobs.sweepMarkOf(lanes.get(`mark|${jobs.CORE_SWEEP_MARK}|`)?.value), waits: coreWaits.map((w) => ({ ...w, number: Number(w.number) }) as CoreWait) },
    userTokens, removals: { ack: ackAt, rows: removalRows }, unboundLogins: unbound, surge: { trip, held: held.surge }, runner, takers, startDeadlines,
    jobWorkers: { ...jobWorkers, host: coreCfg.jobHost },
    paths,
    webhookFailed: failedByStatus(failed),
    newItemLatencies: opened.flatMap((r) => { const ms = Date.parse(r.at) - Date.parse(r.created_at ?? ""); return Number.isFinite(ms) ? [Math.max(0, ms)] : []; }),
  };
}
