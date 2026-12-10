// reads: access.mcp_tokens, access.access, runners.remote_helpers, runners.remote_calls, agents.agent_runs, item_state, tasks, mirror.items,
//        merge.merge_batches, merge.merge_car_runs, merge.merge_car_checks, jobs.jobs, effects, control.stage_trips, control.audit, write_pace,
//        jobs.lane_state, main.settings (leader lease), build.build_envs, build.build_tasks, build.workspaces
// The Overview page's facts (GET /api/v2/overview): one wave of small reads over the stored rows, each narrowed to the repos the reader
// sees where the row has a repo. Counting, hourly buckets and percentiles are left to the handler (src/dash/api/v2/overview.ts).
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { BEAT_MS, leaderStatus, type LeaderStatus } from "../../db/leader.ts";
import { queryDb } from "../../db/query-db.ts";
import { loadEnvs } from "../build/envs.ts";
import type { EnvRecord } from "../build/types.ts";
import { loadPaceUse } from "../control/audit.ts";
import { loadTrips } from "../control/trips.ts";
import type { TripRow } from "../control/types.ts";
import { loadLaneState } from "../jobs/lanes.ts";
import { ACTIVE_BATCH, CLOSE_REASONS } from "../merge/types.ts";
import { STATUS_FRESH_MS } from "../runners/helpers.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** Runner runs are read from this far back, so a run that began before the day's window and ran into it counts its part. */
const RUNS_FROM_MS = DAY_MS + 6 * HOUR_MS;
/** A car's CI job not started this long after it was queued waits for a runner. */
export const CAR_JOB_WAIT_MS = 10 * 60_000;
/** A leader or standby copy whose beat is older than this is gone (as the health checks read it). */
const COPY_FRESH_MS = 6 * BEAT_MS;
const OPEN_STATES = ["working", "waiting", "asking", "parked"] as const;
const FINISHED_KINDS = ["review", "fix", "ci-fix", "conflict", "implement"] as const;
/** Workspace states that hold a pod. */
const POD_STATES = ["starting", "seeding", "ready"];

export type OverviewOpenRow = {
  repo: string; number: number; state: (typeof OPEN_STATES)[number]; waitKind: string | null; parkedKind: string | null;
  updatedAt: string; waitSince: string | null; parkedAt: string | null;
};
export type OverviewFacts = {
  nowMs: number;
  /** Staff only (empty otherwise): the connected Task Runners of maintainers and operators, with what they report. */
  runners: { harness: string | null; slots: number | null; busy: number | null }[];
  /** Staff only (empty otherwise): the runner model calls (agent runs on a Task Runner) since RUNS_FROM_MS ago, with their end (null: running). */
  runs: { harness: string | null; startedAt: string; endedAt: string | null }[];
  /** Model calls queued for a Task Runner: how many and since when the oldest waits (ms). */
  calls: { n: number; oldestMs: number | null };
  /** Items in an open state (working, waiting, asking, parked). */
  open: OverviewOpenRow[];
  /** PRs merged in the last day: when, whether AutoCraft carried them (a person started or approved it), and when they were approved. */
  merged: { repo: string; closedAt: string; ours: boolean; approvedAt: string | null }[];
  /** Tasks that ended done (not failed) in the last day, per kind. */
  finished: { kind: string; n: number }[];
  /** PRs in each repo's merge queue. */
  queued: { repo: string; n: number }[];
  /** Cars a train rebuild superseded in the last day, per repo and reason (null: superseded before the reason was stored, or for another end). */
  rebuilt: { repo: string; reason: string | null; n: number }[];
  /** CI jobs and runs of active cars still queued CAR_JOB_WAIT_MS after they were (a run) or the car's PR opened (a check). */
  carJobs: { repo: string; car: number; pr: number | null; name: string; since: string; url: string | null }[];
  /** Item tasks queued and running. */
  tasks: { queued: number; running: number };
  /** Pipeline jobs queued and running, and the jobs that failed in the last hour per step. */
  jobs: { queued: number; running: number; failed: { step: string; n: number }[] };
  /** Pending GitHub writes and the oldest one's creation. */
  effects: { n: number; oldest: string | null };
  /** Active breakers, oldest first. */
  trips: TripRow[];
  /** Staff only (null otherwise): the runner's job cap and scale marks as stored (JSON). */
  marks: { jobCapacity: string | null; scale: string | null } | null;
  /** Staff only (null otherwise): the runner role's leader lease and its fresh standbys; null on SQLite, where no copy is elected. */
  leader: { leader: LeaderStatus | null; standbys: number } | null;
  /** Staff only (empty otherwise): the enabled build environments with their running tasks. */
  envs: EnvRecord[];
  /** Staff only (0 otherwise): workspaces that hold a pod. */
  workspacePods: number;
  /** Staff only (empty otherwise): the last hour's paced GitHub writes per identity and owner, with the hourly budget. */
  pace: { identity: string; owner: string; used: number; limit: number }[];
};

const num = (v: unknown): number => Number(v ?? 0);
const iso = (ms: number): string => new Date(ms).toISOString();

/** The Overview's facts for `repos`; `staff` adds the reads only operators and maintainers see. One wave of statements. */
export async function loadOverviewFacts(db: Db, repos: readonly string[], nowMs: number, o: { staff: boolean }): Promise<OverviewFacts> {
  const q = queryDb(db);
  const any = repos.length > 0;
  const list = [...repos];
  const inRepos = (col: string) => kx.inList(db, col, any ? list : [""]);
  const dayAgo = iso(nowMs - DAY_MS);
  const hourAgo = iso(nowMs - HOUR_MS);
  const jobWaitBefore = iso(nowMs - CAR_JOB_WAIT_MS);
  const none = <T>(v: T) => Promise.resolve(v);
  const staff = <T>(read: () => Promise<T>, empty: T) => (o.staff ? read() : none(empty));

  const [runners, runs, calls, open, merged, finished, queued, rebuilt, carRuns, carChecks, tasks, jobs, failed, effects, trips, lanes, leader, envs, pods, pace] =
    await db.together(() => Promise.all([
      staff(() => q.all(q.k.selectFrom("main.mcp_tokens as t").innerJoin("main.remote_helpers as h", "h.token_id", "t.id").innerJoin("main.access as a", "a.login", "t.login")
        .select(["h.harness", "h.slots", "h.busy"]).where("a.role", "in", ["maintainer", "operator"])
        .where("t.kind", "=", "runner").where("t.expires_at", ">", iso(nowMs)).where("h.reported_at", ">=", nowMs - STATUS_FRESH_MS)), []),
      staff(() => q.all(q.k.selectFrom("main.agent_runs").select(["harness", "started_at", "ended_at", "state"])
        .where("started_at", ">=", iso(nowMs - RUNS_FROM_MS)).where("user_login", "is not", null)), []),
      q.get(q.k.selectFrom("main.remote_calls").select((eb) => [eb.fn.countAll<number>().as("n"), eb.fn.min<number | null>("queued_since").as("oldest")])
        .where("state", "=", "queued").where((eb) => eb.or([eb("repo", "is", null), inRepos("repo")]))),
      any ? q.all(q.k.selectFrom("main.item_state").select(["repo", "number", "state", "wait_kind", "parked_kind", "updated_at", "wait_since", "parked_at"])
        .where("state", "in", [...OPEN_STATES]).where(inRepos("repo"))) : none([]),
      any ? q.all(q.k.selectFrom(kx.indexedBy(db, "main.items", "items_closed", "i"))
        .leftJoin("main.item_state as s", (j) => j.onRef("s.repo", "=", "i.repo").onRef("s.number", "=", "i.number"))
        .select(["i.repo", "i.closed_at", "s.started_at", "s.approved_at"])
        .where("i.closed_at", ">=", dayAgo).where("i.state", "=", "MERGED").where(inRepos("i.repo"))) : none([]),
      any ? q.all(q.k.selectFrom("main.tasks").select((eb) => ["kind", eb.fn.countAll<number>().as("n")])
        .where("state", "=", "done").where("ended_at", ">=", dayAgo).where("outcome", "<>", "failed").where("kind", "in", [...FINISHED_KINDS]).where(inRepos("repo"))
        .groupBy("kind")) : none([]),
      any ? q.all(q.k.selectFrom("main.item_state").select((eb) => ["repo", eb.fn.countAll<number>().as("n")]).where("merge_head", "is not", null).where(inRepos("repo"))
        .groupBy("repo")) : none([]),
      any ? q.all(q.k.selectFrom("main.merge_batches").select((eb) => ["repo", "rebuild_reason", eb.fn.countAll<number>().as("n")])
        .where("state", "=", "superseded").where("updated_at", ">=", dayAgo).where(inRepos("repo"))
        .where((eb) => eb.or([eb("rebuild_reason", "is", null), eb("rebuild_reason", "not in", [...CLOSE_REASONS])])).groupBy(["repo", "rebuild_reason"])) : none([]),
      any ? q.all(q.k.selectFrom("main.merge_car_runs as r").innerJoin("main.merge_batches as b", "b.id", "r.batch_id")
        .select(["r.repo", "r.batch_id", "b.pr_number", "r.workflow", "r.created_at"])
        .where("b.state", "in", ACTIVE_BATCH).where("r.started_at", "is", null).where("r.completed_at", "is", null).where("r.cancelled", "=", 0)
        .where("r.created_at", "<", jobWaitBefore).where(inRepos("r.repo"))) : none([]),
      any ? q.all(q.k.selectFrom("main.merge_car_checks as c").innerJoin("main.merge_batches as b", "b.id", "c.batch_id")
        .select(["c.repo", "c.batch_id", "b.pr_number", "c.name", "b.pr_at", "c.url"])
        .where("b.state", "in", ACTIVE_BATCH).where("c.status", "=", "queued").where("c.started_at", "is", null)
        .where("b.pr_at", "is not", null).where("b.pr_at", "<", jobWaitBefore).where(inRepos("c.repo"))) : none([]),
      any ? q.all(q.k.selectFrom("main.tasks").select((eb) => ["state", eb.fn.countAll<number>().as("n")]).where("state", "in", ["queued", "running"]).where(inRepos("repo"))
        .groupBy("state")) : none([]),
      q.all(q.k.selectFrom("main.jobs").select((eb) => ["state", eb.fn.countAll<number>().as("n")]).where("state", "in", ["queued", "running"])
        .where((eb) => eb.or([eb("repo", "is", null), inRepos("repo")])).groupBy("state")),
      q.all(q.k.selectFrom("main.jobs").select((eb) => ["step", eb.fn.countAll<number>().as("n")])
        .where("state", "=", "failed").where("started_at", ">=", dayAgo).where("ended_at", ">=", hourAgo)
        .where((eb) => eb.or([eb("repo", "is", null), inRepos("repo")])).groupBy("step")),
      any ? q.get(q.k.selectFrom("main.effects").select((eb) => [eb.fn.countAll<number>().as("n"), eb.fn.min<string | null>("created_at").as("oldest")])
        .where("state", "=", "pending").where(inRepos("repo"))) : none(undefined),
      loadTrips(db),
      staff(() => loadLaneState(db, ["mark"]), null),
      staff(() => leaderStatus(db, "runner", COPY_FRESH_MS, nowMs), null),
      staff(() => loadEnvs(db, { enabled: true, nowMs }), []),
      staff(() => q.get(q.k.selectFrom("main.workspaces").select((eb) => eb.fn.countAll<number>().as("n")).where("state", "in", POD_STATES)), undefined),
      staff(() => loadPaceUse(db, nowMs), []),
    ]));

  const byState = new Map(tasks.map((r) => [String(r.state), num(r.n)]));
  const jobsBy = new Map(jobs.map((r) => [String(r.state), num(r.n)]));
  return {
    nowMs,
    runners: runners.map((r) => ({ harness: r.harness ?? null, slots: r.slots === null ? null : num(r.slots), busy: r.busy === null ? null : num(r.busy) })),
    runs: runs.flatMap((r) => (r.state === "running" || r.ended_at ? [{ harness: r.harness ?? null, startedAt: r.started_at, endedAt: r.state === "running" ? null : r.ended_at }] : [])),
    calls: { n: num(calls?.n), oldestMs: calls?.oldest === null || calls?.oldest === undefined ? null : num(calls.oldest) },
    open: open.map((r) => ({
      repo: r.repo, number: num(r.number), state: r.state as OverviewOpenRow["state"], waitKind: r.wait_kind ?? null, parkedKind: r.parked_kind ?? null,
      updatedAt: r.updated_at, waitSince: r.wait_since ?? null, parkedAt: r.parked_at ?? null,
    })),
    merged: merged.flatMap((r) => (r.closed_at ? [{ repo: r.repo, closedAt: r.closed_at, ours: r.started_at !== null || r.approved_at !== null, approvedAt: r.approved_at ?? null }] : [])),
    finished: finished.map((r) => ({ kind: String(r.kind), n: num(r.n) })),
    queued: queued.map((r) => ({ repo: String(r.repo), n: num(r.n) })),
    rebuilt: rebuilt.map((r) => ({ repo: String(r.repo), reason: r.rebuild_reason ?? null, n: num(r.n) })),
    carJobs: [
      ...carChecks.map((c) => ({ repo: c.repo, car: num(c.batch_id), pr: c.pr_number === null ? null : num(c.pr_number), name: c.name, since: c.pr_at!, url: c.url ?? null })),
      ...carRuns.map((r) => ({ repo: r.repo, car: num(r.batch_id), pr: r.pr_number === null ? null : num(r.pr_number), name: r.workflow, since: r.created_at, url: null })),
    ],
    tasks: { queued: byState.get("queued") ?? 0, running: byState.get("running") ?? 0 },
    jobs: { queued: jobsBy.get("queued") ?? 0, running: jobsBy.get("running") ?? 0, failed: failed.map((r) => ({ step: r.step, n: num(r.n) })) },
    effects: { n: num(effects?.n), oldest: effects?.oldest ?? null },
    trips: [...trips.values()],
    marks: lanes ? { jobCapacity: lanes.get("mark|job_capacity|")?.value ?? null, scale: lanes.get("mark|scale|")?.value ?? null } : null,
    leader: leader ? { leader: leader.leader, standbys: leader.standbys } : null,
    envs,
    workspacePods: num(pods?.n),
    pace,
  };
}
