// State writers; the cross-table orchestration is feature code `src/runner/lifecycle.ts` (M07 jobs).
import { AsyncLocalStorage } from "node:async_hooks";
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import { atomically } from "../../db/rows.ts";
import type { Expression, SqlBool } from "kysely";
import * as kx from "../../db/kx.ts";
import { MAX_RESUMES, MAX_TOTAL_RESUMES } from "../../runner/resuming.ts";
import { mergeDbSites, OTHER_SITE } from "./db-sites.ts";
import { addJobItems, drainJobItems, jobItemsInsert, sinkJobItems } from "./items.ts";
import type { HeldRow, LeaseGuard } from "./leases.ts";
import { nowIso, numberOf } from "./sql.ts";
import type { JobFlags, JobPatch, JobPulse, JobResult, NewJobItem, PulseRow } from "./types.ts";

const PIPELINE_USER = "pipeline";
/** The error a job carries once the runner asked it to stop at its deadline or for lack of progress. */
const DEADLINE_ERROR = /^stopped: (ran past|no progress for) /;

/** One `UPDATE ... WHERE state IN ('queued', 'waiting') ... RETURNING`: a parked job holds no process, so it ends at once too. `pipelineOnly` leaves out jobs of people. */
export async function markCancelQueued(db: Db, where: { ids?: number[]; pipelineOnly?: boolean }, by: string): Promise<{ id: number; resumes: number; step: string }[]> {
  if (where.ids && !where.ids.length) return [];
  const q = queryDb(db);
  const t = nowIso();
  return await q.all(q.k.updateTable("jobs").set({ state: "cancelled", ended_at: t, cancel_requested_at: t, cancel_requested_by: by, wake_key: null, wake_at: null })
    .where("state", "in", ["queued", "waiting"])
    .$if(!!where.ids, (b) => b.where(kx.inList(db, "id", where.ids!, "bigint")))
    .$if(!!where.pipelineOnly, (b) => b.where("requested_by", "=", PIPELINE_USER))
    .returning(["id", "resumes", "step"]));
}

/**
 * Ends queued jobs that never started (`resumes` 0), each with its reason as the summary; a job that started or resumed meanwhile is
 * untouched. One statement per 500 rows.
 */
export const markEndedUnstarted = (db: Db, rows: { id: number; reason: string }[], by: string): Promise<{ id: number; step: string }[]> => endQueued(db, rows, by, true);

/**
 * Ends queued and parked jobs whatever their `resumes`, like markEndedUnstarted; a job that started meanwhile is untouched. The caller
 * drops the remote calls an earlier run of a resumed one left (runner/lifecycle.ts dropJobCalls).
 */
export const markEndedQueued = (db: Db, rows: { id: number; reason: string }[], by: string): Promise<{ id: number; step: string }[]> => endQueued(db, rows, by, false);

async function endQueued(db: Db, rows: { id: number; reason: string }[], by: string, unstarted: boolean): Promise<{ id: number; step: string }[]> {
  if (!rows.length) return [];
  const q = queryDb(db);
  const t = nowIso();
  const out: { id: number; step: string }[] = [];
  for (const part of kx.batches(rows)) {
    out.push(...await q.all(q.k.updateTable("jobs").set({ state: "cancelled", ended_at: t, cancel_requested_at: t, cancel_requested_by: by, wake_key: null, wake_at: null, summary: kx.caseOf("id", part.map((r) => [r.id, r.reason] as const)) })
      .where(kx.inList(q, "id", part.map((r) => r.id), "bigint")).where("state", "in", unstarted ? ["queued"] : ["queued", "waiting"]).$if(unstarted, (b) => b.where("resumes", "=", 0))
      .returning(["id", "step"])));
  }
  return out;
}

/** The LIKE pattern of the summary of a job `by` ended before it ran because its item has no work of its step due (src/runner/autopilot.ts). */
export const NOT_DUE_END_LIKE = "Ended before it % no longer due";

/**
 * Whether `by` already ended a job older than `before` of `step` for the item, at `head` when one is given, because its item had no
 * work of the step due: the planner ends such a job once per step, item and head, and leaves a later one queued.
 */
export async function endedNotDueBefore(db: Db, w: { step: string; repo: string; number: number; head: string | null; before: number }, by: string): Promise<boolean> {
  const q = queryDb(db);
  const head = w.head;
  const row = await q.get(q.k.selectFrom("jobs").select("id")
    .where("step", "=", w.step).where("repo", "=", w.repo).where((eb) => eb(numberOf(db), "=", w.number)).where("id", "<", w.before)
    .where("state", "=", "cancelled").where("cancel_requested_by", "=", by).where("summary", "like", `${NOT_DUE_END_LIKE}%`)
    .$if(head !== null, (b) => b.where((eb) => eb(kx.jsonText(db, "params", "$.head"), "=", head!)))
    .limit(1));
  return !!row;
}

/** The running branch; `coalesce` keeps the first requester. */
export async function markCancelRequested(db: Db, ids: number[], by: string): Promise<number> {
  if (!ids.length) return 0;
  const q = queryDb(db);
  const t = nowIso();
  return (await q.run(q.k.updateTable("jobs")
    .set((eb) => ({ cancel_requested_at: eb.fn.coalesce("cancel_requested_at", eb.val(t)), cancel_requested_by: eb.fn.coalesce("cancel_requested_by", eb.val(by)) }))
    .where(kx.inList(db, "id", ids, "bigint")).where("state", "=", "running"))).changes;
}

/** The job in the enclosing `jobs` statement only waits for a Task Runner: it has a queued remote call and none leased (running). */
const waitingForTaker = (eb: kx.AnyEb) => {
  const t = kx.schemaEb(eb);
  const calls = (state: string[]) => t.selectFrom("main.remote_calls as rc").select(eb.lit(1).as("one")).where("rc.job_id", "=", kx.ref<number>("jobs.id")).where("rc.state", "in", state);
  return eb.and([eb.exists(calls(["queued"])), eb.not(eb.exists(calls(["leased"])))]);
};

/**
 * How a running job resumes: `graceful` after a stop of its runner, `crash` after a crash or kill (it counts toward MAX_RESUMES),
 * `handover` when its run found saved state newer than its build (NEWER_STATE_EXIT, src/runner/lifecycle.ts endJob), so a newer
 * worker goes on with it; a handover is limited as a graceful resume is, and counts as neither a crash nor a failure.
 */
export type ResumeKind = "graceful" | "crash" | "handover";

/**
 * The condition of one statement over `rows` that keeps it off a row whose lease changed since a take-back read it (LeaseGuard): a
 * row without a guard passes; one with a guard passes while it has the holder and claim number read and, when its lease was read
 * run out, while that lease is still run out by the server's clock. Null when no row has a guard. Its values travel as parameters:
 * a batch (jobsBatch), which writes them into its text, takes no guard.
 */
function leaseKept(db: Db, rows: readonly { id: number; lease?: LeaseGuard }[]): ((eb: kx.AnyEb) => Expression<SqlBool>) | null {
  const guarded = rows.flatMap((r) => (r.lease ? [{ id: r.id, lease: r.lease }] : []));
  if (!guarded.length) return null;
  const expired = guarded.filter((r) => r.lease.expired).map((r) => r.id);
  return (eb) => eb.or([
    kx.inList(db, "id", guarded.map((r) => r.id), "bigint", true),
    eb.and([
      eb("held_by", "is not distinct from", kx.caseOf<string | null>("id", guarded.map((r) => [r.id, r.lease.held_by] as const))),
      // The CASE is cast: Postgres reads its parameters as text, and it has no bigint = text.
      eb("hold_epoch", "=", eb.cast<number>(kx.caseOf<number>("id", guarded.map((r) => [r.id, r.lease.hold_epoch] as const)), "bigint")),
      ...(expired.length ? [eb.or([kx.inList(db, "id", expired, "bigint", true), eb("held_until", "<", kx.serverIso(db))])] : []),
    ]),
  ]);
}

/**
 * The guarded update of `resumeJob` over many ids: a running job without a cancel request, resumed fewer than
 * MAX_TOTAL_RESUMES times (a graceful resume of a job that only waits for a Task Runner to take a queued call is not
 * limited; a crash resume fewer than MAX_RESUMES), not a command-line run and not stopped at its deadline
 * goes back to the queue, its lease given up; a dispatched job stays dispatched (its `dispatched_at` moves to now). A row with a `lease`
 * resumes only while that lease is kept (leaseKept). Ids missing from the result did not resume.
 */
export async function markResumed(db: Db, rows: { id: number; kind: ResumeKind; lease?: LeaseGuard }[]): Promise<{ id: number; resumes: number; crash_resumes: number; log_path: string | null; dispatched_at: string | null }[]> {
  if (!rows.length) return [];
  const q = queryDb(db);
  const at = nowIso();
  // A job the runner dispatched to the job workers stays dispatched, claimable again from now (as a woken one, src/data/jobs/park.ts).
  const batch = async (part: typeof rows, crash: boolean) => await q.all(q.k.updateTable("jobs")
    .set((eb) => ({
      state: "queued", resumes: eb("resumes", "+", 1), crash_resumes: crash ? eb("crash_resumes", "+", 1) : eb.ref("crash_resumes"), items_before: eb.ref("items"), acted_before: eb.ref("acted"), started_at: null, ended_at: null, pid: null, progress: null, error: null, held_by: null, held_until: null,
      dispatched_at: eb.case().when("dispatched_at", "is", null).then(eb.lit(null)).else(eb.val(at)).end(),
    }))
    .where(kx.inList(db, "id", part.map((r) => r.id), "bigint")).where("state", "=", "running").where("cancel_requested_at", "is", null)
    .$call((b) => { const kept = leaseKept(db, part); return kept ? b.where(kept) : b; })
    // A park counts in `resumes` too (src/runner/park.ts) but not toward the restart limit: `waits` has its own cap.
    .where((eb) => crash ? eb(eb("resumes", "-", eb.ref("waits")), "<", MAX_TOTAL_RESUMES) : eb.or([eb(eb("resumes", "-", eb.ref("waits")), "<", MAX_TOTAL_RESUMES), waitingForTaker(eb)]))
    .$if(crash, (b) => b.where("crash_resumes", "<", MAX_RESUMES)).where("requested_by", "<>", "cli")
    .where((eb) => eb.or([eb("error", "is", null), eb.and([eb.not(kx.like(db, "error", eb.val("stopped: ran past %"))), eb.not(kx.like(db, "error", eb.val("stopped: no progress for %")))])]))
    .returning(["id", "resumes", "crash_resumes", "log_path", "dispatched_at"]));
  // One statement per 500 rows: a guarded row binds four parameters (leaseKept).
  const parts = [
    ...kx.batches(rows.filter((r) => r.kind !== "crash")).map((part) => [part, false] as const),
    ...kx.batches(rows.filter((r) => r.kind === "crash")).map((part) => [part, true] as const),
  ];
  const run = async () => {
    const out: Awaited<ReturnType<typeof batch>> = [];
    for (const [part, crash] of parts) out.push(...await batch(part, crash));
    return out;
  };
  return parts.length > 1 ? await db.write(run) : await run();
}

/** One job end markEnded writes; with `lease`, it is written only while that lease is kept (leaseKept). */
export type JobEnd = { id: number; state: string; error: string | null; clearProgress: boolean; lease?: LeaseGuard };

/**
 * Sets the end of running jobs (a job that left `running` meanwhile is untouched, as is one whose `lease` was not kept): state, error
 * as given, pid and lease cleared, progress cleared where asked; one statement per 500 rows. Returns the ids it ended.
 */
export async function markEnded(db: Db, rows: JobEnd[]): Promise<number[]> {
  const q = queryDb(db);
  const ids: number[] = [];
  for (const s of markEndedStatements(db, rows)) ids.push(...(await q.all(s.returning("id"))).map((r) => Number(r.id)));
  return ids;
}

/** markEnded's statements, one per 500 rows; a batch takes them only without an error text or a lease, which travel as parameters. */
export function markEndedStatements(db: Db, rows: JobEnd[]) {
  const q = queryDb(db);
  const t = nowIso();
  return kx.batches(rows).map((part) => q.k.updateTable("jobs").set({
    state: kx.caseOf("id", part.map((r) => [r.id, r.state] as const)), ended_at: t, pid: null, held_by: null, held_until: null,
    error: kx.caseOf<string | null>("id", part.map((r) => [r.id, r.error] as const)),
    progress: (eb) => eb.case().when(kx.inList(db, "id", part.filter((r) => r.clearProgress).map((r) => r.id), "bigint")).then(eb.lit(null)).else(eb.ref("progress")).end(),
  }).where(kx.inList(db, "id", part.map((r) => r.id), "bigint")).where("state", "=", "running")
    .$call((b) => { const kept = leaseKept(db, part); return kept ? b.where(kept) : b; }));
}

/** Sets the stop error of running jobs the runner flagged for their deadline or lack of progress. */
export async function markDeadlineStops(db: Db, rows: { id: number; error: string }[]): Promise<number> {
  if (!rows.length) return 0;
  const q = queryDb(db);
  let n = 0;
  for (const part of kx.batches(rows)) {
    n += (await q.run(q.k.updateTable("jobs").set({ error: kx.caseOf("id", part.map((r) => [r.id, r.error] as const)) })
      .where(kx.inList(db, "id", part.map((r) => r.id), "bigint")).where("state", "=", "running"))).changes;
  }
  return n;
}

/** Running jobs with their leases, for `recover`; `error` lets the caller keep or fill the stored one. */
export async function loadRunning(db: Db): Promise<HeldRow[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("jobs").select(["id", "pid", "cancel_requested_at", "error", "held_by", "held_until", "hold_epoch", "crash_resumes"]).where("state", "=", "running").orderBy("id"));
  return rows.map((r) => ({ ...r, hold_epoch: Number(r.hold_epoch) }));
}

/**
 * Inserts `rows` (at most one batch, kx.batches) beside the statement `then` builds: on Postgres in the same statement, as a
 * data-modifying WITH; on SQLite, whose statements cost no round trip, as a statement of its own before it, in one transaction with
 * it, so a failed write inserts no row its retry inserts again.
 */
const writeWithItems = <T>(db: Db, rows: readonly NewJobItem[], then: (q: ReturnType<typeof queryDb>["k"]) => Promise<T>): Promise<T> =>
  atomically(db, rows.length && db.dialect !== "postgres" ? 2 : 1, () => withItems(db, rows, then));

async function withItems<T>(db: Db, rows: readonly NewJobItem[], then: (q: ReturnType<typeof queryDb>["k"]) => Promise<T>): Promise<T> {
  const q = queryDb(db);
  if (!rows.length) return await then(q.k);
  if (db.dialect !== "postgres") {
    await addJobItems(db, rows);
    return await then(q.k);
  }
  return await then(q.k.with("job_items_in", () => jobItemsInsert(db, rows).returning("job_id")) as unknown as ReturnType<typeof queryDb>["k"]);
}

/**
 * One `UPDATE ... RETURNING` that writes progress or counts and the job's item rows (`jobItems`, at most one batch) and returns
 * the cancel flag, stop error and claim time (a select when the patch has neither). It takes only the job's row lock: it sets the
 * job's own progress and counts, which its one pulse chain writes in order, and reads only that row.
 */
export async function pulseJob(db: Db, id: number, patch: JobPatch): Promise<JobFlags> {
  const q = queryDb(db);
  const set: { progress?: string | null; items?: number; acted?: number } = {};
  if (patch.progress !== undefined) set.progress = patch.progress;
  if (patch.items !== undefined) set.items = patch.items;
  if (patch.acted !== undefined) set.acted = patch.acted;
  const rows = patch.jobItems ?? [];
  const cols = ["cancel_requested_at", "error", "started_at"] as const;
  const row = Object.keys(set).length
    ? await writeWithItems(db, rows, (k) => q.get(k.updateTable("jobs").set(set).where("id", "=", id).returning([...cols])))
    : rows.length
      ? await writeWithItems(db, rows, (k) => q.get(k.selectFrom("jobs").select([...cols]).where("id", "=", id)))
      : await q.get(q.k.selectFrom("jobs").select([...cols]).where("id", "=", id));
  return row ?? { cancel_requested_at: null, error: null, started_at: null };
}

/**
 * The final writes of `exec.ts` as one update; stats add to the four count columns (integers: Postgres refuses a fraction) so resumed runs accumulate,
 * and their sites to the record of the earlier runs (db_sites, mergeDbSites).
 * It takes only the job's row lock: the row is the job's own, and the update reads nothing else. Its texts (summary, error, usage)
 * travel as parameters, never in a batch's text.
 */
export async function recordResult(db: Db, id: number, r: JobResult): Promise<void> {
  const q = queryDb(db);
  const s = r.stats;
  const { jobItems = [], ...patch } = r.patch ?? {};
  const set: Record<string, unknown> = { ...patch };
  if (r.usage !== undefined) set.usage = r.usage;
  if (r.summary !== undefined) set.summary = r.summary;
  if (r.error !== undefined) set.error = r.error;
  if (r.leaseSkips !== undefined) set.lease_skips = r.leaseSkips;
  if (r.leaseSkipKeys !== undefined) set.lease_skip_keys = JSON.stringify(r.leaseSkipKeys);
  if (s) {
    set.db_statements = (eb: kx.AnyEb) => eb(eb.fn.coalesce("db_statements", eb.lit(0)), "+", s.statements);
    set.db_round_trips = (eb: kx.AnyEb) => eb(eb.fn.coalesce("db_round_trips", eb.lit(0)), "+", s.roundTrips);
    set.db_ms = (eb: kx.AnyEb) => eb(eb.fn.coalesce("db_ms", eb.lit(0)), "+", Math.round(s.ms));
    set.effects = (eb: kx.AnyEb) => eb(eb.fn.coalesce("effects", eb.lit(0)), "+", s.effects);
    // Only this job's own run writes its record, so the one the run read at its start is the latest.
    if (s.sites) {
      // A job that ran before sites were recorded has counts and no record: they start as "other", so the record adds up.
      const c = s.sitesBefore == null ? s.countsBefore : undefined;
      const unsited = c?.db_statements || c?.db_round_trips
        ? [new Map([[OTHER_SITE, { statements: Number(c.db_statements ?? 0), roundTrips: Number(c.db_round_trips ?? 0), rows: 0, ms: Number(c.db_ms ?? 0) }]])]
        : [];
      set.db_sites = JSON.stringify(mergeDbSites(s.sitesBefore, ...unsited, ...s.sites));
    }
  }
  // The rows past one batch (a pulse writes one batch at a time) go first, each batch a statement of its own.
  const parts = kx.batches(jobItems);
  const last = parts.pop() ?? [];
  if (parts.length) await addJobItems(db, parts.flat());
  if (!Object.keys(set).length) {
    if (last.length) await addJobItems(db, last);
    return;
  }
  await writeWithItems(db, last, (k) => q.run(k.updateTable("jobs").set(set as never).where("id", "=", id)));
}

/**
 * In-process cache over `pulseJob`: writes merge into the next pulse, at most `minMs` later; `cancelled()` and `timeUp()`
 * return the last flags when younger than `minMs`. `handled` and `acted` take the job's own count; a resumed job's counts add to those of its
 * earlier runs, which `row` carries.
 */
export async function openJobPulse(db: Db, row: PulseRow, o: { minMs: number }): Promise<JobPulse> {
  const itemsBefore = row.resumes ? Number(row.items ?? 0) : 0, actedBefore = row.resumes ? Number(row.acted ?? 0) : 0;
  const claimedAt = row.started_at ?? nowIso();
  let pending: JobPatch = {};
  // The claimed row's flags, when it carries them, are as fresh as a pulse read now.
  let flags: JobFlags | null = row.cancel_requested_at !== undefined && row.error !== undefined ? { cancel_requested_at: row.cancel_requested_at, error: row.error, started_at: row.started_at ?? null } : null;
  let flagsAt = flags ? Date.now() : 0;
  /** The job's item rows not written yet: each write takes one batch of them. */
  let rows: NewJobItem[] = [];
  // Pulses run one after another, so an older count never lands after a newer one.
  let chain: Promise<unknown> = Promise.resolve();
  const doPulse = async (): Promise<JobFlags> => {
    const patch = pending, taken = rows.splice(0, kx.BATCH_ROWS);
    pending = {};
    try {
      flags = await pulseJob(db, row.id, taken.length ? { ...patch, jobItems: taken } : patch);
    } catch (e) {
      pending = { ...patch, ...pending };
      rows.unshift(...taken);
      throw e;
    }
    flagsAt = Date.now();
    return flags;
  };
  const pulse = (): Promise<JobFlags> => {
    const p = chain.then(doPulse, doPulse);
    chain = p.catch(() => {});
    return p;
  };
  const fresh = async (): Promise<JobFlags> => (flags && Date.now() - flagsAt < o.minMs ? flags : await pulse());
  // A note is stored within `minMs`, also when the step says nothing after it. Outside the note's async context: a transaction open there has ended by then.
  const apart = AsyncLocalStorage.snapshot();
  let timer: NodeJS.Timeout | null = null, writing = false, ended = false;
  const later = (ms: number): void => { if (!ended) timer ??= apart(() => setTimeout(() => { timer = null; write(); }, ms).unref()); };
  const due = (): boolean => Object.keys(pending).length > 0 || rows.length > 0;
  const write = (): void => {
    if (writing || !due()) return;
    writing = true;
    void apart(pulse).catch(() => {}).finally(() => {
      writing = false;
      // Notes made meanwhile, or put back by a write that failed.
      if (due()) later(o.minMs);
    });
  };
  const lazyWrite = (): void => {
    const due = flagsAt + o.minMs - Date.now();
    if (due > 0) later(due);
    else write();
  };
  // The job's item rows (src/runner/job-items.ts) go with the next write; a full batch is written at once.
  const unsink = sinkJobItems(row.id, (r) => {
    rows.push(r);
    if (rows.length >= kx.BATCH_ROWS) write(); else lazyWrite();
  });
  return {
    progress(text) { pending.progress = text; lazyWrite(); },
    handled(n) { pending.items = itemsBefore + n; lazyWrite(); },
    acted(n) { pending.acted = actedBefore + n; lazyWrite(); },
    cancelled: async () => { const f = await fresh(); return !!f.cancel_requested_at || DEADLINE_ERROR.test(f.error ?? ""); },
    timeUp: async (sliceMs) => { const f = await fresh(); return Date.now() - Date.parse(f.started_at ?? claimedAt) >= sliceMs; },
    async end() {
      ended = true;
      unsink();
      if (timer) clearTimeout(timer);
      await drainJobItems(db, row.id);
      // A pulse under way that fails puts its patch back.
      await chain;
      const patch = pending;
      pending = {};
      const left = rows.splice(0);
      return left.length ? { ...patch, jobItems: left } : patch;
    },
  };
}
