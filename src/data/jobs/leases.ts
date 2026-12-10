// Work leases and job leases (M07 jobs).
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import * as kx from "../../db/kx.ts";
import { retryRows } from "../../db/rows.ts";
import { nowIso } from "./sql.ts";

/**
 * One statement; returns the keys taken (free, held by the same job, or held by a job that is not running). The takes
 * of one call are atomic with each other and with every other statement on the table.
 */
export async function takeLeases(db: Db, keys: string[], job: { id: number; step: string }): Promise<Set<string>> {
  const unique = [...new Set(keys)];
  if (!unique.length) return new Set();
  const q = queryDb(db);
  const at = nowIso();
  const v = kx.valuesTable(db, unique.map((key) => ({ key })), { key: "text" }, "v");
  const rows = await q.all(q.k.insertInto("work_leases").columns(["key", "job_id", "step", "taken_at"])
    .expression((eb) => eb.selectFrom(v).select(["v.key", eb.cast<number>(eb.val(job.id), "integer").as("job_id"), eb.val(job.step).as("step"), eb.val(at).as("taken_at")]).where(eb.lit(true)))
    .onConflict((oc) => oc.column("key").doUpdateSet(kx.excluded(["job_id", "step", "taken_at"]))
      .where((eb) => eb.or([eb("work_leases.job_id", "=", eb.ref("excluded.job_id")),
        eb.not(eb.exists(eb.selectFrom("jobs as lj").select(eb.lit(1).as("one")).whereRef("lj.id", "=", "work_leases.job_id").where("lj.state", "=", "running")))])))
    .returning("key"));
  return new Set(rows.map((r) => r.key));
}

/** Releases leases: the keys one job holds, or every lease of the jobs. */
export async function releaseLeases(db: Db, o: { keys: string[]; jobId: number } | { jobIds: number[] }): Promise<number> {
  const q = queryDb(db);
  if ("keys" in o) {
    if (!o.keys.length) return 0;
    return (await q.run(q.k.deleteFrom("work_leases").where("job_id", "=", o.jobId).where(kx.inList(db, "key", o.keys)))).changes;
  }
  if (!o.jobIds.length) return 0;
  return (await q.run(releaseJobLeases(db, o.jobIds))).changes;
}

/** The statement that releases every lease of the jobs `jobIds` (not empty). */
export const releaseJobLeases = (db: Db, jobIds: number[]) => queryDb(db).k.deleteFrom("work_leases").where(kx.inList(db, "job_id", jobIds, "bigint"));

/** `recover` clears every lease but those of the jobs `except` (jobs that still run under a live holder). */
export async function clearLeases(db: Db, except: readonly number[] = []): Promise<number> {
  const q = queryDb(db);
  return (await q.run(q.k.deleteFrom("work_leases").$if(except.length > 0, (b) => b.where(kx.inList(db, "job_id", [...except], "bigint", true))))).changes;
}

/** Keys held by running jobs. */
export async function loadHeldLeaseKeys(db: Db): Promise<Set<string>> {
  const q = queryDb(db);
  return new Set((await q.all(q.k.selectFrom("work_leases as l").innerJoin("jobs as j", "j.id", "l.job_id").select("l.key").where("j.state", "=", "running"))).map((r) => r.key));
}

/** The job that holds each item's work lease, by `repo#number` (keys `pr:`, `issue:`; findings left out). One statement; joins the caller's wave. */
export async function loadItemLeases(db: Db): Promise<Map<string, number>> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("work_leases").select(["key", "job_id"]).where((eb) => eb.or([eb("key", "like", "pr:%"), eb("key", "like", "issue:%")])), { label: "jobs.loadItemLeases" });
  return new Map(rows.map((r) => [r.key.slice(r.key.indexOf(":") + 1), Number(r.job_id)]));
}

// Job leases: the process that runs a job (`held_by`) holds it until `held_until` and renews it while it works; each claim raises
// `hold_epoch`, so the process a lease was taken from finds it gone at its next renewal. A lease that ran out is taken back
// (src/runner/lifecycle.ts reclaimExpired); a job that leaves `running` gives its lease up. Leases are written and judged on the
// database server's clock (kx.serverIso), as the leader lease is (src/db/leader.ts): processes on machines whose clocks differ
// still agree on whether a lease ran out.

/** How long a job lease runs from its claim or its last renewal; its holder renews it every third of it. */
export const JOB_HOLD_MS = 30_000;

/** A job lease: the job and the claim number its holder took it under. */
export type JobHold = { id: number; epoch: number };

/**
 * A lease renewJobHolds did not renew, with its job's row as it read it after the renewal: `state` null when the row is gone.
 * `started_at` tells a job's own park (which keeps it) from a resume (which clears it).
 */
export type Unrenewed = { id: number; state: string | null; held_by: string | null; hold_epoch: number | null; started_at: string | null };

/**
 * Renews the leases `holds` of `holder` by JOB_HOLD_MS: one statement that extends only the running rows still held by `holder` under
 * their claim number. Returns the leases it did not renew, each with its row's state, holder and claim number (takenFrom reads them):
 * the job left `running` (it parked, or it ended), or another process holds it now. Those rows are read in one more statement, and only
 * when some lease was not renewed. It takes only the rows' locks: each row is written by its holder alone while it runs.
 */
export async function renewJobHolds(db: Db, holder: string, holds: readonly JobHold[]): Promise<Unrenewed[]> {
  if (!holds.length) return [];
  const q = queryDb(db);
  const out: Unrenewed[] = [];
  for (const part of kx.batches([...holds])) {
    const [r] = await retryRows(db, () => q.batch([q.k.updateTable("jobs").set({ held_until: kx.serverIso(db, JOB_HOLD_MS) })
      .where(kx.inList(db, "id", part.map((h) => h.id), "bigint")).where("state", "=", "running").where("held_by", "=", holder)
      // The CASE is cast: its inlined literals are of unknown type, Postgres reads them as text, and it has no bigint = text.
      .where((eb) => eb("hold_epoch", "=", eb.cast<number>(kx.caseOf<number>("id", part.map((h) => [h.id, h.epoch] as const)), "bigint")))
      .returning("id")], { rows: true }));
    const renewed = new Set(r!.rows.map((row) => Number(row.id)));
    const left = part.filter((h) => !renewed.has(h.id)).map((h) => h.id);
    if (!left.length) continue;
    const rows = new Map((await q.all(q.k.selectFrom("jobs").select(["id", "state", "held_by", "hold_epoch", "started_at"]).where(kx.inList(db, "id", left, "bigint"))))
      .map((row) => [Number(row.id), row]));
    for (const id of left) {
      const row = rows.get(id);
      out.push(row ? { id, state: row.state, held_by: row.held_by, hold_epoch: Number(row.hold_epoch), started_at: row.started_at } : { id, state: null, held_by: null, hold_epoch: null, started_at: null });
    }
  }
  return out;
}

/**
 * Whether another process has taken job `row` from `holder`, whose lease `hold` renewJobHolds did not renew: a later claim (another
 * claim number), another holder, or a row someone else ended (done, failed or cancelled: this process records its own jobs' ends only
 * after they stopped renewing) or resumed (queued with no start: recovery's resume clears it). A row the job parked itself (waiting,
 * or queued when its wait had ended as it parked: no holder, the same claim number, its start kept) is not taken: its process is
 * about to exit. Neither is a row that is gone.
 */
export function takenFrom(holder: string, hold: JobHold, row: Unrenewed): boolean {
  if (row.state === null) return false;
  if (row.hold_epoch !== hold.epoch || (row.held_by !== null && row.held_by !== holder)) return true;
  return !((row.state === "waiting" || row.state === "queued") && row.held_by === null && row.started_at !== null);
}

/** Gives up `holder`'s lease of job `id` under claim number `epoch`; false when it no longer held it. */
export async function releaseJobHold(db: Db, holder: string, hold: JobHold): Promise<boolean> {
  const q = queryDb(db);
  const [r] = await retryRows(db, () => q.batch([q.k.updateTable("jobs").set({ held_by: null, held_until: null })
    .where("id", "=", hold.id).where("held_by", "=", holder).where("hold_epoch", "=", hold.epoch).returning("id")], { rows: true }));
  return r!.rows.length > 0;
}

/** A running job's row as recovery reads it: its process, its lease (with the claim number it was taken under), the stored error it keeps or fills, and its crash resumes (which tell a refused crash resume's cause). */
export type HeldRow = { id: number; pid: number | null; cancel_requested_at: string | null; error: string | null; held_by: string | null; held_until: string | null; hold_epoch: number; crash_resumes: number };

/**
 * The lease a take-back read a running job under (src/runner/lifecycle.ts takeBack): its write changes the row only while the row
 * still has that holder and claim number and, with `expired`, while the lease is still run out by the server's clock. A row another
 * process took back and claimed again since the read is left to it.
 */
export type LeaseGuard = { held_by: string | null; hold_epoch: number; expired: boolean };

/** Running jobs whose lease ran out by the server's clock; a job without a lease (a command-line run) is not among them. */
export async function expiredHolds(db: Db): Promise<HeldRow[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("jobs").select(["id", "pid", "cancel_requested_at", "error", "held_by", "held_until", "hold_epoch", "crash_resumes"])
    .where("state", "=", "running").where("held_until", "<", kx.serverIso(db)).orderBy("id"));
  return rows.map((r) => ({ ...r, hold_epoch: Number(r.hold_epoch) }));
}

/** The server's current time as `held_until` holds it, for judging leases read earlier (src/runner/lifecycle.ts mayRecover). */
export async function serverNowIso(db: Db): Promise<string> {
  const q = queryDb(db);
  return (await q.get(q.k.selectNoFrom(kx.serverIso(db).as("now"))))!.now;
}
