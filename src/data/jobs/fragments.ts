// Predicates other modules embed in their statements (src/data/** only).
import type { AliasableExpression, Expression, SqlBool } from "kysely";
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import * as kx from "../../db/kx.ts";
import { registerKeySource } from "../keys.ts";
import { approvedOf } from "./sql.ts";

const one = (eb: kx.AnyEb) => eb.lit(1).as("one");
const ENDED = ["done", "failed", "cancelled"];
/** Jobs that are not over: queued, running, or parked (`waiting`), which goes on as a queued job once woken. */
export const LIVE_JOB_STATES = ["queued", "running", "waiting"];

/** A job (in any of `o.states`, of `o.steps`) names the item in its params. */
export function jobsOfItems(db: Db, eb: kx.AnyEb, repo: kx.Ex, number: kx.Ex, o: { states?: string[]; steps?: string[] } = {}): AliasableExpression<SqlBool> {
  const t = kx.schemaEb(eb);
  return eb.exists(t.selectFrom("main.jobs as jj").select(one(eb))
    .$if(!!o.states, (b) => b.where("jj.state", "in", o.states!)).$if(!!o.steps, (b) => b.where("jj.step", "in", o.steps!))
    .where((e) => e.and([e(kx.jsonText(db, "jj.params", "$.repo"), "=", kx.exprOf(eb, repo)), e(kx.jsonNum(db, "jj.params", "$.number"), "=", kx.exprOf(eb, number))])));
}

/** A live job (queued, running or waiting) names the item in its params. */
export const activeJobOfItem = (db: Db, eb: kx.AnyEb, repo: kx.Ex, number: kx.Ex, steps?: string[]): AliasableExpression<SqlBool> =>
  jobsOfItems(db, eb, repo, number, { states: LIVE_JOB_STATES, steps });

/** A live job of one of `steps` works on the finding `repoRef#numberRef` (the `NOT EXISTS (jobs ...)` guards of the security steps). */
export const liveJobOfFinding = (db: Db, eb: kx.AnyEb, steps: string[], repoRef: kx.Ex, numberRef: kx.Ex): AliasableExpression<SqlBool> =>
  jobsOfItems(db, eb, repoRef, numberRef, { states: LIVE_JOB_STATES, steps });

/** The job in `jobIdRef` has ended (done, failed or cancelled). */
export const jobEnded = (eb: kx.AnyEb, jobIdRef: kx.Ex): AliasableExpression<SqlBool> =>
  eb.exists(kx.schemaEb(eb).selectFrom("main.jobs as je").select(one(eb)).where("je.id", "=", kx.exprOf(eb, jobIdRef)).where("je.state", "in", ENDED));

/**
 * The job in `jobIdRef` is a core task job (step `task`) that ended, and the item task it ran (its params' `task`) is no longer
 * queued or running: no later job of that task comes back for what it left.
 */
export const endedTaskJob = (db: Db, eb: kx.AnyEb, jobIdRef: kx.Ex): AliasableExpression<SqlBool> => {
  const t = kx.schemaEb(eb);
  return eb.exists(t.selectFrom("main.jobs as jt").select(one(eb)).where("jt.id", "=", kx.exprOf(eb, jobIdRef)).where("jt.step", "=", "task").where("jt.state", "in", ENDED)
    .where((e) => e.not(e.exists(t.selectFrom("main.tasks as tt").select(one(eb)).where("tt.id", "=", kx.jsonNum(db, "jt.params", "$.task") as any).where("tt.state", "in", ["queued", "running"])))));
};

/** The job in `jobIdRef` is of the approved lane: a person started or approved the PR it works on (src/runner/concurrency.ts). */
export const approvedLaneJob = (db: Db, eb: kx.AnyEb, jobIdRef: kx.Ex): AliasableExpression<SqlBool> =>
  eb.exists(kx.schemaEb(eb).selectFrom("main.jobs as ja").select(one(eb)).where("ja.id", "=", kx.exprOf(eb, jobIdRef)).where((e) => approvedOf(db, e, "ja.params")));

/** The repo of the job in `jobIdRef`. */
export const jobRepoOf = (eb: kx.AnyEb, jobIdRef: kx.Ex): Expression<string | null> =>
  kx.schemaEb(eb).selectFrom("main.jobs as jr").select("jr.repo").where("jr.id", "=", kx.exprOf(eb, jobIdRef)) as unknown as Expression<string | null>;

/** Scalar: the state of the job in `jobIdRef` (null when there is none). */
export const jobStateOf = (eb: kx.AnyEb, jobIdRef: kx.Ex): AliasableExpression<string | null> =>
  kx.schemaEb(eb).selectFrom("main.jobs as jsx").select("jsx.state").where("jsx.id", "=", kx.exprOf(eb, jobIdRef)) as unknown as AliasableExpression<string | null>;

/** Ids of jobs waiting to resume: in the queue after a restart or a wake, or parked (every park counts as a resume). */
export const resumingJobs = (db: Db) => queryDb(db).k.selectFrom("main.jobs").select("id").where("state", "in", ["queued", "waiting"]).where("resumes", ">", 0);

/**
 * The remote call in `callIdRef` is one an open task run waits on: its last call (task_runs.call_id, which holds the id as text),
 * or a pass call its passes record names (task_runs.pass_record calls, a review in its passes). A task run outlives the job that
 * ran it: the task's next job goes on from the run's call or its passes' calls (src/runner/core-steps.ts taskStep), so a job's end
 * or a runner restart leaves these calls, their agent runs and their replies alone. The run's own end or loss withdraws them.
 */
export const openRunCall = (db: Db, eb: kx.AnyEb, callIdRef: kx.Ex): AliasableExpression<SqlBool> => {
  const id = kx.bytewise(db, eb.cast<string>(kx.exprOf(eb, callIdRef), "text"));
  const pass = kx.jsonObjectValues(db, "trp.pass_record", "$.calls", "call", "trc");
  return eb.or([
    eb(id, "in", kx.schemaEb(eb).selectFrom("main.task_runs as tro").select("tro.call_id").where("tro.ended_at", "is", null).where("tro.call_id", "is not", null)),
    eb(id, "in", kx.schemaEb(eb).selectFrom("main.task_runs as trp").crossJoin(pass.from).select(kx.bytewise(db, pass.value).as("call")).where("trp.ended_at", "is", null).where("trp.pass_record", "is not", null).where(pass.value, "is not", null)),
  ]);
};

/**
 * A `remote_calls` row (unaliased in the enclosing statement) of an earlier run of a resumed job that has not ended: it waits for adoption, with
 * no caller polling it. While the job waits in the queue its queued and leased calls count (a requeue of a woken job's call must not lose it to the gone-expiry);
 * Every open call of a parked job counts: the job parked on it and its wake comes back for it.
 * So does a leased call an open task run waits on whose job ended (openRunCall: its last call, or a pass call its passes record
 * names): the task's next job takes it.
 */
export const earlierRunCall = (db: Db, eb: kx.AnyEb): AliasableExpression<SqlBool> => eb.or([
  eb.exists(kx.schemaEb(eb).selectFrom("main.jobs as j").select(one(eb)).where("j.id", "=", kx.ref<number>("remote_calls.job_id")).where("j.resumes", ">", 0)
    .where((e) => e.or([e("j.state", "=", "waiting"), e.and([e("j.state", "=", "queued"), e(kx.ref<string>("remote_calls.state"), "in", ["queued", "leased"])]), e.and([e("j.state", "=", "running"),
      e(kx.ref<number>("remote_calls.since"), "<", e(e.parens(e.fn<number>("julianday", [e.ref("j.started_at")]), "-", e.lit(2440587.5)), "*", e.lit(86400000)))])]))),
  eb.and([eb(kx.ref<string>("remote_calls.state"), "=", "leased"), jobEnded(eb, "remote_calls.job_id"), openRunCall(db, eb, "remote_calls.id")]),
]);

/** Sum of `items` of jobs of `step` started at or after `sinceRef`, as a scalar (0 when none). */
export const itemsSumSince = (eb: kx.AnyEb, step: string, sinceRef: kx.Ex): Expression<number> =>
  kx.schemaEb(eb).selectFrom("main.jobs as js").select((e) => e.fn.coalesce(e.fn.sum<number>("js.items"), e.lit(0)).as("n")).where("js.step", "=", step).where("js.started_at", ">=", kx.exprOf(eb, sinceRef)) as unknown as Expression<number>;

/** Error text of jobs a runner stop or restart ended without resuming them; the planner does not count them as failures. A restart's end past the crash limit is RUNNER_CRASH_LIMIT instead, which it does count. */
export const RUNNER_STOPPED = "The runner stopped while this job ran; start it again if needed.";
/**
 * Error text of a job whose crash resume recovery refused at MAX_RESUMES (src/runner/resuming.ts): its runner crashed or its lease ran
 * out, after resumes from such ends or from a lost database connection. Unlike
 * RUNNER_STOPPED it counts as the step's failure, and it warns until an operator acknowledges it (loadDeadlineStops).
 */
export const RUNNER_CRASH_LIMIT = "This job ended uncleanly (a crash, a lost lease or database connection) more often than a job may resume from; it is not resumed again: start it again if needed.";
/** Error text of a job whose run found saved state newer than its build and that could not be handed over (src/runner/lifecycle.ts endJob); like RUNNER_STOPPED, the planner does not count it as a failure. */
export const NEWER_STATE_FAILED = "The job's saved state is newer than this build, and it could not be queued for a newer one; start it again if needed.";
/** The summary prefix of a job that ended waiting for the GitHub write budget (src/runner/exec.ts): it says nothing about its items, so it neither counts as a failure nor ends a failure streak. */
export const PACED_SUMMARY = "waiting: GitHub write budget";
/** Error text of a job whose model call no Task Runner took within the queue's wait limit (src/remote/calls.ts). */
export const CALL_WAIT_LIMIT = "no user-local helper took the call in time";
/** Errors of AutoCraft's services that say nothing about the work: an HTTP 5xx answer, a network error. */
export const INFRA_ERROR = /\bHTTP\/?[\d.]* ?5\d\d\b|\b5\d\d (?:Bad Gateway|Service Unavailable|Gateway Timeout|Internal Server Error)\b|fetch failed|ECONNRESET|ETIMEDOUT|socket hang up|ENOTFOUND|EAI_AGAIN|database connection was lost/i;
/**
 * A failed model call's error that says nothing about the model's work: its Task Runner went quiet or never started it (the lease
 * expiries of src/data/runners), the runner stopped, the call row went away, or a service error. A call past its time limit is the model's.
 */
export const lostCallError = (error: string): boolean =>
  /^lease expired: (?:no heartbeat|still preparing)|^The runner stopped during this call\.$|^the call is gone$/.test(error) || INFRA_ERROR.test(error);

/** The items one job handled: `{ jobId }`, for `mirror.loadShown` in the same statement as the job's items. */
registerKeySource<{ jobId: number }>("jobs.itemsOfJob", (db, a) => queryDb(db).k.selectFrom("job_items").select(["repo", "number"]).where("job_id", "=", a.jobId));
/** The items of several jobs. */
registerKeySource<{ jobIds: number[] }>("jobs.itemsOfJobs", (db, a) => queryDb(db).k.selectFrom("job_items").select(["repo", "number"]).where(kx.inList(db, "job_id", a.jobIds, "bigint")));
