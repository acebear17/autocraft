// Parked jobs (state `waiting`, src/runner/park.ts): the park, the wakes and the rollback (M07 jobs). A park stamps the job's
// `saved_version`, the saved-state version (src/runner/saved-state.ts) its wait rows and its run's journal were written in; a job
// handed over because its saved state was newer than its build has it raised to that version (markSavedVersion). A build older
// than a job's saved_version does not claim it (claimJob).
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import { atomically } from "../../db/rows.ts";
import { JOBS_DOMAIN } from "../../db/domains.ts";
import * as kx from "../../db/kx.ts";
import { parkStatement } from "../../db/park-statement.ts";
import { TERMINAL } from "../build/types.ts";
import { SAVED_STATE_VERSION } from "../../runner/saved-state.ts";
import { STARTING } from "../build/workspaces.ts";
import { releaseLeases } from "./leases.ts";
import { jobsWrite } from "./queue.ts";
import { JOBS_READY_CHANNEL } from "./workers.ts";
import type { JobRow } from "./types.ts";

/** A wake key: a class and an id (`call:5`, `workspace:7`, `task:9`, `build:3`). */
const KEY = /^[a-z]+:\d+$/;

/** The wake keys of the events parked jobs wait for. */
export const wakeKey = {
  /** A model call that ended, was given back or went back to the queue (not its lease: a running call needs nothing of its job). */
  call: (id: number | string): string => `call:${id}`,
  /** A workspace that left its start: ready, parked, ended or failed. */
  workspace: (id: number | string): string => `workspace:${id}`,
  /** A task that stopped running (cancelled, superseded, ended). */
  task: (id: number | string): string => `task:${id}`,
  /** A build task that ended: done, failed, cancelled or lost. */
  build: (id: number | string): string => `build:${id}`,
};

/** The keys as jobs.wake_key holds them: each between bars, so one LIKE finds a key. */
export function wakeKeyText(keys: readonly string[]): string {
  for (const k of keys) if (!KEY.test(k)) throw new Error(`jobs: "${k}" is not a wake key`);
  return `|${[...new Set(keys)].join("|")}|`;
}

/** The keys of a stored wake_key. */
export const wakeKeysOf = (text: string | null): string[] => (text ?? "").split("|").filter((k) => k !== "");

/**
 * A parked job back in the queue: its wake keys and time cleared. A job the runner dispatched to the job workers (dispatched_at,
 * src/data/jobs/queue.ts dispatchJobs) stays dispatched, so a worker claims it without a new dispatch, and its `dispatched_at` moves
 * to `at`: it is claimable again from then on. One that was not dispatched stays so.
 */
const woken = (at: string) => (eb: kx.AnyEb) => ({
  state: "queued", wake_key: null, wake_at: null,
  dispatched_at: eb.case().when("dispatched_at", "is", null).then(eb.lit(null)).else(eb.val(at)).end(),
});

/** Tells the job workers that dispatched jobs became claimable; inside a write transaction it is sent at its commit (Db.notify). */
const jobsReady = (db: Db): Promise<void> => db.notify(JOBS_READY_CHANNEL, "");

/**
 * The rows a park's wait is on (src/runner/park.ts): its named calls, workspaces, tasks and build tasks, and `since`, when the
 * job's run began (ms): a call of the job that ended unread after it may be one a parallel wait parked on.
 */
export type ParkWait = { calls: readonly number[]; workspaces: readonly number[]; tasks: readonly number[]; builds: readonly number[]; since?: number };

/**
 * Parks running job `id`: `waiting` with its wake keys and `wakeAt`, one more wait and one more resume (its next run is a resumed
 * run: it adopts the calls this run left, src/runner/resuming.ts), its process, its lease and its work leases given up. The look comes first in
 * the same transaction and reads (Postgres: locks for share) the rows the wait is on: whether the wait already ended (a named
 * call no longer open, a workspace no longer starting, a task no longer running, a build task that ended, or a call of the job
 * that ended unread since `wait.since`: an event came before the park could see it), and the job's calls still open, whose keys
 * join `keys`. A wait that ended sends the job straight back to `queued`. An event's wake updates the same row before it wakes
 * (wakeJobs in its transaction), so it either waits for this transaction and then finds the job `waiting`, or ends before it
 * and the look sees it. The calls the job waits for get their caller stamp moved to `wakeAt`, so Task Runners keep taking them
 * while nobody polls, and a call put back in the queue while the job sleeps stays offered until the woken job polls it again.
 * Null, and nothing written, when the job no longer runs, or a cancel or a stop at its deadline was asked.
 * On Postgres all of it is one statement, sent with BEGIN and COMMIT in one round trip (parkStatement); SQLite runs `look`
 * (the same reads) and the writes in turn.
 */
export async function parkJob(db: Db, id: number, o: {
  wakeAt: number; keys: readonly string[]; wait: ParkWait;
  look: () => Promise<{ ready: boolean; keys: readonly string[]; calls: number[] }>; stampCalls?: (ids: number[], atMs: number) => Promise<void>;
}): Promise<"waiting" | "queued" | null> {
  const q = queryDb(db);
  if (db.dialect === "postgres") {
    const stmt = parkStatement(db, id, { ...o, wakeText: wakeKeyText(o.keys), starting: STARTING, terminal: TERMINAL });
    // Inside an open write the park joins it, which commits later.
    const rows = db.inTransaction("write") ? await jobsWrite(db, async () => (await q.batch([stmt]))[0]!.rows) : (await q.batch([stmt], { locks: [JOBS_DOMAIN] }))[0]!.rows;
    const state = rows[0]?.state;
    // A dispatched job whose wait had ended is claimable again at once (inside an open write, at its commit).
    if (state === "queued" && rows[0]?.dispatched_at != null) await jobsReady(db);
    return state === "waiting" || state === "queued" ? state : null;
  }
  return await jobsWrite(db, async () => {
    const { ready, keys, calls } = await o.look();
    const text = wakeKeyText(keys);
    const parked = await q.get(q.k.updateTable("jobs").set((eb) => ({
      ...(ready ? woken(new Date().toISOString())(eb) : { state: "waiting", wake_key: text, wake_at: new Date(o.wakeAt).toISOString() }),
      waits: eb("waits", "+", 1), resumes: eb("resumes", "+", 1), items_before: eb.ref("items"), acted_before: eb.ref("acted"), pid: null, progress: null, held_by: null, held_until: null, saved_version: SAVED_STATE_VERSION,
    })).where("id", "=", id).where("state", "=", "running").where("cancel_requested_at", "is", null).where("error", "is", null)
      .returning(["state", "dispatched_at"]));
    if (!parked) return null;
    await releaseLeases(db, { jobIds: [id] });
    if (ready && parked.dispatched_at !== null) await jobsReady(db);
    if (!ready && calls.length > 0 && o.stampCalls) await o.stampCalls(calls, o.wakeAt);
    return ready ? "queued" : "waiting";
  });
}

/**
 * Raises running job `id`'s saved_version to `version` (the newer saved state its run found), so only a build that reads that
 * version claims it again; a higher saved_version stays. 1 statement.
 */
export async function markSavedVersion(db: Db, id: number, version: number): Promise<void> {
  const q = queryDb(db);
  await jobsWrite(db, async () => await q.run(q.k.updateTable("jobs").set({ saved_version: version }).where("id", "=", id).where("state", "=", "running")
    .where((eb) => eb.or([eb("saved_version", "is", null), eb("saved_version", "<", version)]))));
}

/**
 * The channel every wake also goes out on, whether or not a job is parked on its keys: the running jobs that wait in their
 * process (a model call's end, a workspace leaving its start, a task's stop) wait on it (src/data/jobs/wake-listen.ts) instead of
 * reading their rows again on every pass. Payload: some of the wake's keys as jobs.wake_key holds them (wakeKeyText).
 */
export const WAKE_CHANNEL = "job_wake";
/** The longest payload a wake notification carries; Postgres takes up to 8000 bytes. */
const WAKE_PAYLOAD_MAX = 7000;

/** The payloads of WAKE_CHANNEL notifications that carry `keys`: each as many keys as fit WAKE_PAYLOAD_MAX, as wakeKeyText writes them. */
export function wakePayloads(keys: readonly string[]): string[] {
  const out: string[] = [];
  let part: string[] = [], size = 1;
  for (const k of new Set(keys)) {
    if (part.length && size + k.length + 1 > WAKE_PAYLOAD_MAX) {
      out.push(wakeKeyText(part));
      part = [];
      size = 1;
    }
    part.push(k);
    size += k.length + 1;
  }
  if (part.length) out.push(wakeKeyText(part));
  return out;
}

/**
 * Wakes the parked jobs that wait for any of `keys`: back to `queued`, where the runner starts them as resumed jobs, or (dispatched
 * ones, see woken) a job worker claims them; for those a NOTIFY on JOBS_READY_CHANNEL follows. Called inside
 * the transaction that made the event (a call ended or requeued, a workspace ready, a task stopped), after its write to the row the
 * key names, or right after that write commits (a build task's end, src/data/build/ended.ts): a park reads the row for share, so
 * the end either waits for the park and then wakes it, or commits first and the park's look sees it. Only row locks: a wake moves no job to running, and a parked job already counts as live for every enqueue rule.
 * The keys also go out on WAKE_CHANNEL for the jobs that wait while they run, sent at the commit: on Postgres in the same round
 * trip as the wake's update (one batch); on SQLite through Db.notify, which sends nothing there (its waiters poll).
 */
export async function wakeJobs(db: Db, keys: readonly string[]): Promise<number> {
  const list = [...new Set(keys)].filter((k) => KEY.test(k));
  if (!list.length) return 0;
  const q = queryDb(db);
  const parts = kx.batches(list.map((key) => ({ key })));
  const at = new Date().toISOString();
  const update = (part: { key: string }[]) => q.k.updateTable("jobs").set(woken(at)).where("state", "=", "waiting")
    .where((eb) => eb.or(part.map((p) => kx.like(db, "wake_key", eb.val(`%|${p.key}|%`))))).returning("dispatched_at");
  const payloads = wakePayloads(list);
  if (db.dialect === "postgres") {
    const notify = q.k.selectNoFrom(kx.pgNotifies(WAKE_CHANNEL, payloads));
    const out = await q.batch([...parts.map(update), notify], { rows: true });
    const rows = out.slice(0, parts.length).flatMap((r) => r.rows as { dispatched_at: string | null }[]);
    // Inside an open write it is sent at that write's commit (Db.notify).
    if (rows.some((r) => r.dispatched_at !== null)) await jobsReady(db);
    return rows.length;
  }
  // One statement more for the notify, so the wake is a transaction it is sent at the commit of.
  return await atomically(db, parts.length + 1, async () => {
    let n = 0, dispatched = false;
    for (const part of parts) {
      const rows = await q.all(update(part));
      n += rows.length;
      dispatched ||= rows.some((r) => r.dispatched_at !== null);
    }
    if (dispatched) await jobsReady(db);
    for (const p of payloads) await db.notify(WAKE_CHANNEL, p);
    return n;
  });
}

/**
 * Sends only the WAKE_CHANNEL notifications of `keys` (what wakeJobs sends besides its update): for the jobs that wait while they
 * run, with no change to a parked job (a hint to read again, not an event a parked job's wake stands for). Inside an open write it is sent at its commit (Db.notify).
 */
export async function notifyWakes(db: Db, keys: readonly string[]): Promise<void> {
  for (const p of wakePayloads([...new Set(keys)].filter((k) => KEY.test(k)))) await db.notify(WAKE_CHANNEL, p);
}

/**
 * wakeJobs as writes deferred in the open pipelined write (QueryDb.defer, Postgres): each a statement of its own, sent after the
 * statements queued before it; a dispatched job's NOTIFY goes from the statement itself (pg_notify, delivered at the commit as
 * Db.notify's is). The woken count is not known when it returns.
 */
export async function deferWakeJobs(db: Db, keys: readonly string[]): Promise<void> {
  const list = [...new Set(keys)].filter((k) => KEY.test(k));
  const q = queryDb(db);
  const k = q.k as any;
  const at = new Date().toISOString();
  for (const part of kx.batches(list.map((key) => ({ key })))) {
    await q.defer(k.with("w", () => k.updateTable("jobs").set(woken(at)).where("state", "=", "waiting")
      .where((eb: kx.AnyEb) => eb.or(part.map((p) => kx.like(db, "wake_key", eb.val(`%|${p.key}|%`))))).returning("dispatched_at"))
      .selectNoFrom((eb: kx.AnyEb) => [eb.selectFrom("w").select(kx.pgNotify(JOBS_READY_CHANNEL).as("n")).where("w.dispatched_at", "is not", null).limit(1).as("notified")]));
  }
}

/**
 * Wakes the parked jobs whose `wake_at` has come (the runner tick, or a job worker's pass), or with `all` every parked job (`runner
 * unpark`); returns their ids. When it woke a dispatched job (see woken), a NOTIFY on JOBS_READY_CHANNEL follows the write.
 * `stampAt` (ms): the queued calls of the jobs it wakes get their caller stamp (`seen_at`) moved to it, in the same transaction
 * and round trip as the wake, so a failure leaves neither the wake nor the stamp and the next pass tries both again.
 */
export async function wakeDue(db: Db, o: { now: string; stampAt?: number } | { all: true }): Promise<number[]> {
  const q = queryDb(db);
  const due = "now" in o ? o.now : null;
  const stampAt = "now" in o ? o.stampAt : undefined;
  // The stamp goes first, over the same due jobs, while they are still `waiting`; leased calls keep their own stamp.
  const stamp = due !== null && stampAt !== undefined
    ? [q.k.updateTable("main.remote_calls").set({ seen_at: stampAt }).where("state", "=", "queued")
      .where("job_id", "in", (eb) => eb.selectFrom("jobs").select("id").where("state", "=", "waiting").where("wake_at", "<=", due))]
    : [];
  const wake = q.k.updateTable("jobs").set(woken(new Date().toISOString())).where("state", "=", "waiting");
  const out = await q.batch([...stamp, (due === null ? wake : wake.where("wake_at", "<=", due)).returning(["id", "dispatched_at"])], { rows: true });
  const rows = out[out.length - 1]!.rows as { id: number; dispatched_at: string | null }[];
  if (rows.some((x) => x.dispatched_at !== null)) await jobsReady(db);
  return rows.map((x) => Number(x.id));
}

/** Parked jobs, oldest first: what each waits for and until when. */
export async function loadWaiting(db: Db): Promise<Pick<JobRow, "id" | "step" | "params" | "wake_key" | "wake_at" | "waits">[]> {
  const q = queryDb(db);
  return await q.all(q.k.selectFrom("jobs").select(["id", "step", "params", "wake_key", "wake_at", "waits"]).where("state", "=", "waiting").orderBy("id"));
}
