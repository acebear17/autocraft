// Enqueue, load, claim and list (M07 jobs).
import type { Compilable } from "kysely";
import type { BatchResult, Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import * as kx from "../../db/kx.ts";
import { retryRows } from "../../db/rows.ts";
import { JOBS_DOMAIN } from "../../db/domains.ts";
import { domainWrite } from "../../db/domain-write.ts";
import { jobClaimLock } from "../../db/fence.ts";
import { lastLeaseOf, remoteQueuedOf } from "../runners/fragments.ts";
import { LIVE_JOB_STATES } from "./fragments.ts";
import { onMergePath, type Goal, type ItemKind } from "../../item/contract.ts";
import type { TaskKind, TaskScope } from "../../task/contract.ts";
import { hasFilter, nowIso, numberOf, octets, perItemOf, repoVisible } from "./sql.ts";
import { JOB_HOLD_MS } from "./leases.ts";
import { JOBS_READY_CHANNEL } from "./workers.ts";
import { SAVED_STATE_VERSION } from "../../runner/saved-state.ts";
import type { CliJob, HiddenRepos, JobRow, JobState, LiveJob, LogCursor, NewJob, QueuedJob, RunningState } from "./types.ts";

/** Longest a Task Runner caller may go unseen and still count as polling; the runner passes `CALLER_STALE_MS` of the remote protocol. */
const CALLER_STALE_MS = 75_000;

/**
 * A write under the job queue's domain (JOBS_DOMAIN). Inside an open write it joins; the job rows lie outside another class's
 * domains, so a transaction holding the writer lock shared under them runs again under it exclusive (domainWrite).
 */
export const jobsWrite = <T>(db: Db, fn: () => Promise<T>): Promise<T> => domainWrite(db, [JOBS_DOMAIN], "the job queue", fn);

/**
 * Statements under the job queue's domain as one batch (QueryDb.batch: one round trip on Postgres); inside an open write they join it,
 * as jobsWrite, and with `commit` end it. A batch's values are written into its text: ids, states, numbers and times only.
 */
export async function jobsBatch(db: Db, qs: readonly Compilable<unknown>[], o: { commit?: boolean } = {}): Promise<BatchResult[]> {
  const q = queryDb(db);
  return db.inTransaction("write") ? await jobsWrite(db, () => q.batch(qs, { commit: o.commit })) : await q.batch(qs, { locks: [JOBS_DOMAIN] });
}

/**
 * One `INSERT ... SELECT ... WHERE NOT EXISTS` (a queued or parked job with the same step and params) `RETURNING id`; maps input index to job id, refused indexes are duplicates. Validation stays in feature code.
 * A repeat of the same step and params within `jobs` is refused too: the first one is queued. Under the job queue's domain, so
 * two enqueues of the same job cannot both find none queued.
 */
export async function enqueueJobs(db: Db, jobs: NewJob[]): Promise<{ queued: Map<number, number>; refused: number[] }> {
  if (!jobs.length) return { queued: new Map(), refused: [] };
  const q = queryDb(db);
  const at = nowIso();
  const keyOf = (step: string, params: string): string => `${step}\0${params}`;
  const first = new Map<string, number>();
  const rows: { idx: number; step: string; params: string; repo: string | null; by: string; at: string }[] = [];
  jobs.forEach((j, idx) => {
    const params = JSON.stringify(j.params), key = keyOf(j.step, params);
    if (first.has(key)) return;
    first.set(key, idx);
    rows.push({ idx, step: j.step, params, repo: j.repo, by: j.by, at });
  });
  const insert = async (chunk: typeof rows, queued: Map<number, number>): Promise<void> => {
    const v = kx.valuesTable(db, chunk, { idx: "bigint", step: "text", params: "text", repo: "text", by: "text", at: "text" }, "v");
    const out = await q.all(q.k.insertInto("jobs").columns(["step", "params", "repo", "requested_by", "requested_at", "state"])
      .expression((eb) => eb.selectFrom(v).select(["v.step", "v.params", "v.repo", "v.by", "v.at", kx.literal("queued").as("state")])
        .where((e) => e.not(e.exists(e.selectFrom("jobs as dup").select(e.lit(1).as("one")).where("dup.state", "in", ["queued", "waiting"]).whereRef("dup.step", "=", "v.step").whereRef("dup.params", "=", "v.params"))))
        .orderBy("v.idx"))
      .returning(["id", "step", "params"]));
    for (const r of out) {
      const idx = first.get(keyOf(r.step, r.params));
      if (idx !== undefined) queued.set(idx, r.id);
    }
  };
  const parts = kx.chunks(rows);
  // A fresh map per try: the write runs again after a deadlock.
  const queued = await jobsWrite(db, async () => {
    const out = new Map<number, number>();
    for (const p of parts) await insert(p, out);
    return out;
  });
  return { queued, refused: jobs.map((_, i) => i).filter((i) => !queued.has(i)) };
}

/** Job rows by id. */
export async function loadJobs(db: Db, ids: number[]): Promise<Map<number, JobRow>> {
  const out = new Map<number, JobRow>();
  if (!ids.length) return out;
  const q = queryDb(db);
  for (const part of kx.chunks(ids)) {
    for (const r of await q.all(jobsQuery(db, part))) out.set(r.id, r);
  }
  return out;
}

/** loadJobs' statement for one chunk of ids. */
export const jobsQuery = (db: Db, ids: readonly number[]) => queryDb(db).k.selectFrom("jobs").select(kx.cols("jobs")).$narrowType<{ state: JobState }>().where(kx.inList(db, "id", [...ids], "bigint"));

/** jobsQuery's rows by id, as loadJobs gives them. */
export function jobsFrom(rows: readonly unknown[], out = new Map<number, JobRow>()): Map<number, JobRow> {
  for (const r of rows as JobRow[]) out.set(Number(r.id), r);
  return out;
}

/** Page and total in one wave. */
export async function listJobs(db: Db, filter: { step?: string; state?: string; limit: number; offset: number; hidden?: HiddenRepos }): Promise<{ rows: JobRow[]; total: number }> {
  const q = queryDb(db);
  const where = <B extends ReturnType<typeof q.k.selectFrom<"jobs">>>(b: B): B => b
    .$if(!!filter.step, (b) => b.where("step", "=", filter.step!))
    .$if(!!filter.state, (b) => b.where("state", "=", filter.state!))
    .$if(hasFilter(filter.hidden), (b) => b.where((eb) => repoVisible(db, eb, "repo", filter.hidden!))) as B;
  const limit = Math.min(Math.max(filter.limit, 1), 200), offset = Math.max(filter.offset, 0);
  const [total, rows] = await db.together(() => Promise.all([
    q.get(where(q.k.selectFrom("jobs")).select((eb) => eb.fn.countAll<number>().as("n"))),
    q.all(where(q.k.selectFrom("jobs")).select(kx.cols("jobs")).$narrowType<{ state: JobState }>().orderBy("id", "desc").limit(limit).offset(offset)),
  ]));
  return { rows, total: Number(total?.n ?? 0) };
}

const liveJobs = (db: Db) => {
  const q = queryDb(db);
  return q.k.selectFrom("jobs").select(["id", "step", "state", "repo", numberOf(db).as("number"), "params", "items", "requested_by", "requested_at", "resumes", "cancel_requested_at", "started_at", "pid", "wake_key", "wake_at", "saved_version"])
    .$narrowType<{ state: JobState }>().where("state", "in", LIVE_JOB_STATES).orderBy("id");
};

/** Queued, running and parked (`waiting`) jobs. */
export async function loadLiveJobs(db: Db): Promise<LiveJob[]> {
  // The conversion of the bigint saved_version is defensive: the pool already parses int8 to a number.
  return (await queryDb(db).all(liveJobs(db))).map((r) => ({ ...r, number: r.number === null ? null : Number(r.number), saved_version: r.saved_version === null ? null : Number(r.saved_version) }));
}

/** The running jobs' rows as the job host's checks read them (RunningState); `ids` limits them to those jobs. */
const runningStates = (db: Db, nowMs: number, callerStaleMs: number, ids?: readonly number[]) => {
  const q = queryDb(db);
  return q.k.selectFrom("jobs").select((eb) => ["jobs.id", "jobs.cancel_requested_at", "jobs.error", "jobs.started_at",
    remoteQueuedOf(eb, "jobs.id", nowMs, callerStaleMs).as("remote_queued"), lastLeaseOf(eb, "jobs.id").as("last_lease")]).where("jobs.state", "=", "running")
    .$if(ids !== undefined, (b) => b.where(kx.inList(db, "jobs.id", [...ids!], "bigint"))).orderBy("jobs.id");
};

const runningStateOf = (r: { id: number; cancel_requested_at: string | null; error: string | null; started_at: string | null; remote_queued: unknown; last_lease: unknown }): RunningState =>
  ({ id: r.id, cancel_requested_at: r.cancel_requested_at, error: r.error, started_at: r.started_at, queued: Number(r.remote_queued) === 1, lastLeaseAt: r.last_lease === null ? null : Number(r.last_lease) });

/** The log chunks stored so far, per job, as a resumed job's log copy goes on from them. */
function logCursorsOf(chunks: readonly { job_id: number; seq: number | bigint; next_start: number | bigint; bytes: unknown }[]): Map<number, LogCursor> {
  const logCursors = new Map<number, LogCursor>();
  for (const c of chunks) {
    const cur = logCursors.get(c.job_id) ?? { lastSeq: 0, lastNextStart: 0, bytes: [] };
    cur.lastSeq = Number(c.seq);
    cur.lastNextStart = Number(c.next_start);
    cur.bytes.push(Number(c.bytes));
    logCursors.set(c.job_id, cur);
  }
  return logCursors;
}

/**
 * Everything a runner tick reads, in one round trip of three statements. `callerStaleMs` is how long a remote-call
 * caller may go unseen and still hold its call in the queue.
 */
export async function loadRunnerTick(db: Db, nowMs: number, callerStaleMs: number = CALLER_STALE_MS): Promise<{ queued: QueuedJob[]; running: RunningState[]; logCursors: Map<number, LogCursor> }> {
  const q = queryDb(db);
  const [running, queued, chunks] = await db.together(() => Promise.all([
    q.all(runningStates(db, nowMs, callerStaleMs)),
    q.all(q.k.selectFrom("jobs").select(["id", "step", "repo", "params", "requested_by", "resumes", "dispatched_at", "dispatch_rank"]).where("state", "=", "queued").orderBy("id")),
    q.all(q.k.selectFrom("job_log_chunks").select(["job_id", "seq", "next_start", octets(db, "chunk").as("bytes")])
      .where("job_id", "in", q.k.selectFrom("jobs as rj").select("rj.id").where("rj.state", "=", "queued").where("rj.resumes", ">", 0)).orderBy("job_id").orderBy("seq")),
  ]));
  return {
    queued: queued.map((r): QueuedJob => ({
      id: r.id, step: r.step, repo: r.repo, params: r.params, limit: limitOf(r.params), requested_by: r.requested_by, resumes: Number(r.resumes),
      dispatched: r.dispatched_at !== null, rank: r.dispatch_rank === null ? null : Number(r.dispatch_rank),
    })),
    running: running.map(runningStateOf),
    logCursors: logCursorsOf(chunks),
  };
}

/** The running jobs among `ids`, as the job host's checks read them (loadRunnerTick's `running` for those jobs). One statement. */
export async function loadRunningStates(db: Db, ids: readonly number[], nowMs: number, callerStaleMs: number = CALLER_STALE_MS): Promise<RunningState[]> {
  if (!ids.length) return [];
  return (await queryDb(db).all(runningStates(db, nowMs, callerStaleMs, ids))).map(runningStateOf);
}

/** Where the stored logs of jobs `ids` end, for the copies of their resumed runs (loadRunnerTick's `logCursors` for those jobs). */
export async function loadLogCursors(db: Db, ids: readonly number[]): Promise<Map<number, LogCursor>> {
  if (!ids.length) return new Map();
  const q = queryDb(db);
  return logCursorsOf(await q.all(q.k.selectFrom("job_log_chunks").select(["job_id", "seq", "next_start", octets(db, "chunk").as("bytes")])
    .where(kx.inList(db, "job_id", [...ids], "bigint")).orderBy("job_id").orderBy("seq")));
}

/** The job's `limit` param when it is a number. */
function limitOf(params: string): number | null {
  try {
    const p = JSON.parse(params) as { limit?: unknown };
    return typeof p.limit === "number" ? p.limit : null;
  } catch { return null; }
}

/**
 * One guarded `UPDATE ... WHERE state = 'queued' AND NOT EXISTS (...)`; false when no row changed. The block rules
 * (the same work running, the step already working `cap` repos, a running job of a mutex step) are the SQL twin of
 * `jobBlock` with `states: ["running"]`. `lane`: the job's lane param; a per-item job (`approved` or `item`) is one per PR
 * `number`, outside the repo count, and an `item` job also clashes with a job of its repo without a lane. A core `task` job is
 * one per `task`. Under the job queue's domain: under READ COMMITTED two claims whose rules clash would each find the other's
 * job still queued.
 * The claim takes the job's lease for `holder` (src/data/jobs/leases.ts): `held_by`, `held_until` JOB_HOLD_MS ahead of the server's clock, and the next
 * claim number, which it returns; null when no row changed. A job whose saved_version is newer than this build's
 * SAVED_STATE_VERSION (src/runner/saved-state.ts) is not claimed: it stays queued for a newer worker. On Postgres it first
 * takes the job's fence lock exclusive (src/db/fence.ts), in the same round trip: it waits for the writes under way of the
 * job's earlier holder, and that holder's later writes find the new claim number and are refused.
 */
export async function claimJob(db: Db, c: ClaimRules & { id: number; holder: string }): Promise<number | null> {
  const q = queryDb(db);
  const running = (eb: kx.AnyEb, alias: string): any => (kx.schemaEb(eb) as any).selectFrom(`jobs as ${alias}`).where(`${alias}.state`, "=", "running");
  const all = await jobsBatch(db, [...(db.dialect === "postgres" ? [jobClaimLock(db, c.id)] : []), q.k.updateTable("jobs").set((eb) => ({ state: "running", started_at: nowIso(), log_path: c.logPath, held_by: c.holder, held_until: kx.serverIso(db, JOB_HOLD_MS), hold_epoch: eb("hold_epoch", "+", 1) }))
    .where("id", "=", c.id).where("state", "=", "queued")
    .where((eb) => {
      // The claimed row's own step and repo, not values: the batch's text carries no job parameters.
      const same = running(eb, "s").whereRef("s.step", "=", "jobs.step").select(eb.lit(1).as("one"));
      const sameNumber = (e: kx.AnyEb) => (c.number === null ? e(numberOf(db, "s.params"), "is", null) : e(numberOf(db, "s.params"), "=", c.number));
      const perItem = c.lane === "approved" || c.lane === "item";
      const laneless = (e: kx.AnyEb) => e(e.fn.coalesce(kx.jsonText(db, "s.params", "$.lane"), e.val("")), "=", "");
      // Per-item: any job naming the same item, or (an item job) a job of the repo without a lane or item. Without a lane: naming an
      // item, a job without a lane or a per-item job of that item; naming none, any job but an approved one.
      // A core task job (step `task`) is one per task: tasks of one item run beside each other (I10 keeps one pushing task).
      const sameTask = (e: kx.AnyEb) => (c.task == null ? e(kx.jsonNum(db, "s.params", "$.task"), "is", null) : e(kx.jsonNum(db, "s.params", "$.task"), "=", c.task));
      const lane = c.step === "task" ? sameTask
        : c.step === "security-fix" ? sameNumber
        : perItem ? (e: kx.AnyEb) => e.or([sameNumber(e), ...(c.lane === "item" ? [e.and([laneless(e), e(numberOf(db, "s.params"), "is", null)])] : [])])
        : c.number !== null ? (e: kx.AnyEb) => e.or([laneless(e), e.and([perItemOf(db, e, "s.params"), sameNumber(e)])])
        : (e: kx.AnyEb) => e(e.fn.coalesce(kx.jsonText(db, "s.params", "$.lane"), e.val("")), "<>", "approved");
      const sameWork = c.repo === null ? same : same.where((e: kx.AnyEb) => e.or([e("s.repo", "is", null), e.and([e("s.repo", "=", e.ref("jobs.repo")), lane(e)])]));
      const conds = [eb.not(eb.exists(sameWork))];
      if (c.cap !== null && !perItem) {
        const repos = running(eb, "p").whereRef("p.step", "=", "jobs.step").where((e: kx.AnyEb) => e.not(perItemOf(db, e, "p.params")));
        conds.push(eb.or([
          eb(repos.select((e: kx.AnyEb) => e.fn.count<number>(e.fn.coalesce("p.repo", e.val(""))).distinct().as("n")), "<", c.cap),
          eb.exists(running(eb, "r").whereRef("r.step", "=", "jobs.step").where((e: kx.AnyEb) => e.and([e(e.fn.coalesce("r.repo", e.val("")), "=", e.fn.coalesce("jobs.repo", e.val(""))), e.not(perItemOf(db, e, "r.params"))])).select(eb.lit(1).as("one"))),
        ]));
      }
      if (c.mutexSteps.length) conds.push(eb.not(eb.exists(running(eb, "m").where("m.step", "in", c.mutexSteps).select(eb.lit(1).as("one")))));
      // A job whose saved state a newer build wrote stays queued for a worker of that build.
      conds.push(eb.or([eb("jobs.saved_version", "is", null), eb("jobs.saved_version", "<=", eb.lit(SAVED_STATE_VERSION))]));
      return eb.and(conds);
    }).returning("hold_epoch")]);
  // The update's result is the last; the fence lock's comes before it.
  const row = all[all.length - 1]!.rows[0];
  return row ? Number(row.hold_epoch) : null;
}

/**
 * What claimJob checks of a job beside its row: its step, repo, item, task and lane, its step's repo cap and mutex steps, and the
 * log file it gets.
 */
export type ClaimRules = { step: string; repo: string | null; number: number | null; task?: number | null; lane?: string | null; cap: number | null; mutexSteps: string[]; logPath: string };

/** A queued job as claimReady offers it to its caller's rules. */
export type ReadyJob = Pick<QueuedJob, "id" | "step" | "repo" | "params" | "limit" | "requested_by" | "resumes">;

/**
 * claimReady's page size, in queued rows per job it may claim: some rows of a page are blocked by a job that runs or left queued by
 * `rules`, so claimReady reads further pages until it has `limit` claims or the queue ends.
 */
const READY_SCAN = 4;

/**
 * Dispatches queued jobs to the job workers (the runner's start pass under job_host `workers`): each row's job becomes claimable
 * (claimReady) at `rank`, its place in the claim order. A job already dispatched keeps its `dispatched_at` and takes the new rank;
 * a job that left the queue meanwhile is untouched. One statement per 500 rows under the job queue's domain; once a write that
 * dispatched a job commits, a NOTIFY on JOBS_READY_CHANNEL wakes the workers (Db.afterCommit); new ranks alone wake nobody.
 * Returns the rows changed.
 */
export async function dispatchJobs(db: Db, rows: readonly { id: number; rank: number }[]): Promise<number> {
  if (!rows.length) return 0;
  const q = queryDb(db);
  const at = nowIso();
  return await jobsWrite(db, async () => {
    let n = 0, fresh = false;
    for (const part of kx.batches([...rows])) {
      const [first, ...rest] = part as [{ id: number; rank: number }, ...{ id: number; rank: number }[]];
      const changed = await q.all(q.k.updateTable("jobs").set((eb) => {
        // The ranks as integer literals, so Postgres reads the CASE as a number; the ids are bound.
        let rank = eb.case("id").when(first.id).then(eb.lit(Math.trunc(first.rank)));
        for (const r of rest) rank = rank.when(r.id).then(eb.lit(Math.trunc(r.rank)));
        return { dispatched_at: eb.fn.coalesce("dispatched_at", eb.val(at)), dispatch_rank: rank.end() };
      }).where(kx.inList(q, "id", part.map((r) => r.id), "bigint")).where("state", "=", "queued").returning("dispatched_at"));
      n += changed.length;
      // A job dispatched now has this call's time; one dispatched before keeps its own.
      fresh ||= changed.some((r) => r.dispatched_at === at);
    }
    if (fresh) db.afterCommit(() => db.notify(JOBS_READY_CHANNEL, ""));
    return n;
  });
}

/**
 * Claims up to `limit` dispatched queued jobs (dispatchJobs) for `holder`, in their dispatch order (`dispatch_rank`, then id), in one
 * transaction under the job queue's domain; a queued job the runner has not dispatched is never claimed. The rows are read page by
 * page in that order, each page `limit * READY_SCAN` rows past the last one read, so rows that are blocked, or that `rules` leaves
 * queued, do not hide claimable jobs behind them; the reads stop at `limit` claims or a short page (the queue's end). On Postgres
 * the rows are read `FOR UPDATE SKIP LOCKED`, so a row another transaction holds is passed over, not waited for; SQLite runs every
 * write alone and reads them plainly. `rules` gives each row's ClaimRules, or null to leave it queued (a step this process does not
 * run); each row then takes claimJob's guarded update, which applies its block rules and takes its lease, so a row a claim earlier
 * in the same transaction blocks stays queued. A claimed job keeps its dispatch: a wake or resume queues it claimable again.
 * It takes the jobs' fence locks exclusive in dispatch order, while a write batch of several jobs takes them shared in key order
 * (src/db/fence.ts), so Postgres can end the claim as a deadlock whatever the write mode; the claim runs again (retryRows) then.
 * Returns the jobs claimed with their claim numbers.
 */
export async function claimReady(db: Db, o: { holder: string; limit: number; rules: (job: ReadyJob) => ClaimRules | null }): Promise<(ReadyJob & { epoch: number })[]> {
  if (o.limit <= 0) return [];
  const q = queryDb(db);
  const page = o.limit * READY_SCAN;
  return await retryRows(db, () => jobsWrite(db, async () => {
    // Fresh per try: the write runs again after a deadlock.
    const out: (ReadyJob & { epoch: number })[] = [];
    let lastRank: number | null = null, lastId = 0;
    for (;;) {
      // Past the last (rank, id) read, not OFFSET: jobs claimed on earlier pages leave the queued set and would shift an offset.
      const rank: number | null = lastRank, id: number = lastId;
      const rows: { id: number; step: string; repo: string | null; params: string; requested_by: string; resumes: number; dispatch_rank: number | null }[] = await q.all(q.k.selectFrom("jobs")
        .select(["id", "step", "repo", "params", "requested_by", "resumes", "dispatch_rank"]).where("state", "=", "queued").where("dispatched_at", "is not", null)
        .$if(rank !== null, (b) => b.where((eb) => eb.or([eb("dispatch_rank", ">", rank!), eb.and([eb("dispatch_rank", "=", rank!), eb("id", ">", id)])])))
        .orderBy("dispatch_rank").orderBy("id").limit(page).$if(db.dialect === "postgres", (b) => b.forUpdate().skipLocked()));
      for (const r of rows) {
        if (out.length >= o.limit) break;
        const job: ReadyJob = { id: Number(r.id), step: r.step, repo: r.repo, params: r.params, limit: limitOf(r.params), requested_by: r.requested_by, resumes: Number(r.resumes) };
        lastRank = Number(r.dispatch_rank ?? 0);
        lastId = job.id;
        const rules = o.rules(job);
        if (!rules) continue;
        const epoch = await claimJob(db, { ...rules, id: job.id, holder: o.holder });
        if (epoch !== null) out.push({ ...job, epoch });
      }
      if (out.length >= o.limit || rows.length < page) return out;
    }
  }));
}

/**
 * One statement per row, in one batch that takes only row locks: each row sets the pid of a job the caller has just started,
 * which nothing else writes. Callers set one job at a time; several rows are tried again after a deadlock.
 */
export async function setPids(db: Db, rows: { id: number; pid: number }[]): Promise<number> {
  if (!rows.length) return 0;
  const q = queryDb(db);
  const out = await retryRows(db, () => q.batch(rows.map((r) => q.k.updateTable("jobs").set({ pid: r.pid }).where("id", "=", r.id)), { rows: true }));
  return out.reduce((n, r) => n + r.changes, 0);
}

/** Fails queued jobs that cannot run (unknown step, no Task Runner); a job that left the queue meanwhile is untouched. */
export async function failQueued(db: Db, rows: { id: number; error: string }[]): Promise<number> {
  if (!rows.length) return 0;
  const q = queryDb(db);
  const at = nowIso();
  return await jobsWrite(db, async () => {
    let n = 0;
    for (const part of kx.batches(rows)) {
      n += (await q.run(q.k.updateTable("jobs").set({ state: "failed", ended_at: at, error: kx.caseOf("id", part.map((r) => [r.id, r.error] as const)) })
        .where(kx.inList(q, "id", part.map((r) => r.id), "bigint")).where("state", "=", "queued"))).changes;
    }
    return n;
  });
}

/**
 * A command-line run: inserts the `running` row and sets its log file `<logDir>/job-<id>.log` (the id names it). The
 * caller opens the gate and this insert in one `db.write` under the job queue's domain (JOBS_DOMAIN); the pid follows through `setPids`.
 */
export async function claimCliJob(db: Db, o: { step: string; params: Record<string, unknown>; repo: string | null; logDir: string }): Promise<CliJob> {
  const q = queryDb(db);
  const t = nowIso();
  return await jobsWrite(db, async () => {
    const id = Number((await q.get(q.k.insertInto("jobs").values({ step: o.step, params: JSON.stringify(o.params), repo: o.repo, requested_by: "cli", requested_at: t, state: "running", started_at: t }).returning("id")))!.id);
    const logPath = `${o.logDir}/job-${id}.log`;
    await q.run(q.k.updateTable("jobs").set({ log_path: logPath }).where("id", "=", id));
    return { id, logPath };
  });
}

/**
 * For queued `task` jobs (`jobs`: id with the item and the task its params name), whether the item is a person's work (started or
 * approved by someone other than the automatic merge rule, `person`), its weight, and whether the task is on the merge path
 * (src/item/contract.ts onMergePath); jobs whose item has no row are left out.
 */
export async function taskJobItems(db: Db, jobs: readonly { id: number; repo: string; number: number; task: number | null }[], autoRule: string): Promise<Map<number, { person: boolean; weight: number; mergePath: boolean; redMain: boolean }>> {
  const out = new Map<number, { person: boolean; weight: number; mergePath: boolean; redMain: boolean }>();
  if (!jobs.length) return out;
  const q = queryDb(db);
  const taskIds = jobs.flatMap((j) => (j.task === null ? [] : [j.task]));
  const [rows, tasks] = await db.together(() => Promise.all([
    q.all(q.k.selectFrom("main.item_state as s").select(["s.repo", "s.number", "s.kind", "s.goal", "s.started_by", "s.approved_by", "s.weight", "s.red_main"])
      .where(kx.refIn(db, "s", jobs.map((j) => [j.repo, j.number] as const))), { label: "jobs.taskJobItems" }),
    taskIds.length ? q.all(q.k.selectFrom("main.tasks").select(["id", "kind", "scope", "pushes"]).where("id", "in", taskIds), { label: "jobs.taskJobKinds" }) : Promise.resolve([]),
  ]));
  const byItem = new Map(rows.map((r) => [`${r.repo}#${Number(r.number)}`, r]));
  const byTask = new Map(tasks.map((t) => [Number(t.id), t]));
  for (const j of jobs) {
    const r = byItem.get(`${j.repo}#${j.number}`);
    if (!r) continue;
    const person = [r.started_by, r.approved_by].some((b) => !!b && b !== autoRule);
    const t = j.task === null ? undefined : byTask.get(j.task);
    const row = { kind: r.kind as ItemKind, goal: r.goal as Goal | null, approved: r.approved_by ? { login: r.approved_by } : null };
    const mergePath = !!t && onMergePath({ kind: t.kind as TaskKind, scope: t.scope as TaskScope | null, pushes: !!t.pushes }, row);
    out.set(j.id, { person, weight: Number(r.weight ?? 0), mergePath, redMain: r.red_main !== null });
  }
  return out;
}
