// How write transactions keep each other apart on Postgres (setting `pg_write_mode`). SQLite runs every write alone and
// ignores it.
//
// - `lock` (the default): a write takes the one writer lock, exclusive, or shared with its domains' locks
//   (src/db/domains.ts), and runs READ COMMITTED, so writes see each other's commits in order as on SQLite.
// - `serializable`: an undeclared write runs SERIALIZABLE with no writer lock; Postgres fails one of two writes whose reads
//   and writes would not fit one after the other (40001), or that deadlock (40P01), and the handle runs that write's whole
//   function again (src/db/handle.ts), up to SERIAL_TRIES times in all. A write function therefore makes no effect outside
//   the database before its commit: it queues it with Db.afterCommit. A declared write (WriteOptions.locks) whose classes
//   `writer_lock_domains` all enables runs READ COMMITTED under its domains' locks alone: the checks that count shared state
//   (workspace slots, the job queue, a login's picks, a repo's merge train, a GitHub write budget) queue on their domain
//   instead of failing on each other. One that reaches state outside its domains (Db.requireWriter) runs again as a
//   serializable write that takes its domains first (below). Any other declared write runs SERIALIZABLE and takes first the
//   domains of enabled classes it names.
//
// Joins. Postgres checks only serializable transactions against each other, not against the declared READ COMMITTED ones.
// A serializable write that joins a declared write (domainWrite, or db.write with `locks` inside it) therefore needs that
// write's domain locks, and needs them before its snapshot, or it would act on what it read before a declared write of the
// domain committed. An advisory lock is taken by a SELECT, which takes the snapshot before it waits, so the write rolls back
// and runs again with those domains taken first as session-level locks on its connection, in the same round trip as its BEGIN
// but before it (`SELECT pg_advisory_lock(...); COMMIT; BEGIN ...`), and released right after its COMMIT or ROLLBACK (a
// lost connection releases them with its session; a connection whose release fails is ended). Only domains of enabled
// classes count: the declared writes of the others run SERIALIZABLE too. The handle remembers, per call site, the joined
// domains that are the same on every call (the job queue, the workspace slots, a GitHub write budget), so later writes from
// that site take them up front (src/db/handle.ts); the domain of one item, workspace, call or job is taken again only by the
// write that joined it. Session locks are taken in the domains' one order, before the gate,
// as a declared write takes its domain locks before the gate, so no wait cycle forms.
//
// What stays open: an undeclared serializable write that reads state a declared write owns, without joining that write,
// is not checked against the declared writes running beside it. Each process logs every call site of an undeclared
// serializable write with a count (`db: undeclared serializable write at <site>`), so the frequent ones can be declared.
//
// Writes that take only their row locks (WriteOptions.rows) or a named lock (WriteOptions.lock) run as before in both modes.
// Truly global writes (WriteOptions.global: the leader takeover) run READ COMMITTED under the writer lock exclusive in both.
//
// The gate. Advisory locks are taken by SELECT statements, and a SERIALIZABLE transaction takes its snapshot at its first
// one, before it waits: a write that waited behind a global one would read the state from before it. LOCK TABLE takes no
// snapshot, so the modes meet at the empty table `write_gate`: a serializable-mode write takes it ROW EXCLUSIVE first (a weak
// lock, which never waits for another and takes Postgres's fast path), a lock-mode write SHARE (declared) or EXCLUSIVE
// (undeclared), and a global write EXCLUSIVE. So writes of the two modes never run at once while processes switch, and a
// serializable write that waited for a global write, the leader takeover included, sees its commit and its new epoch
// (src/db/fence.ts). A database made from a schema of its own, as some tests make, has no gate table: its writes take none.
import { envVar } from "../env.ts";

/** The setting that picks the mode; absent means `lock`. */
export const WRITE_MODE_SETTING = "pg_write_mode";

export type WriteMode = "lock" | "serializable";

/** The mode a stored value names: `serializable`, else `lock` (also when absent). */
export const parseWriteMode = (raw: string | null | undefined): WriteMode => (raw?.trim().toLowerCase() === "serializable" ? "serializable" : "lock");

/**
 * The mode of a database that stores no setting: `AUTOCRAFT_PG_WRITE_MODE`, else `lock`. For test runs, whose databases
 * start without settings (`AUTOCRAFT_PG_WRITE_MODE=serializable pnpm test:pg:suite`); an install sets the setting.
 */
export const defaultWriteMode = (): WriteMode => parseWriteMode(envVar("PG_WRITE_MODE"));

/** The gate's table. */
export const WRITE_GATE = "write_gate";

/** The gate statement of each kind of write, for the BEGIN round trip. */
export const gateSql = (mode: "ROW EXCLUSIVE" | "SHARE" | "EXCLUSIVE"): string => `LOCK TABLE ${WRITE_GATE} IN ${mode} MODE`;

/** Tries of a serializable write in all, the first included, before it gives up (SerializationGaveUp). */
export const SERIAL_TRIES = 8;

/** Pause before try `attempt + 1`: doubling from about 10 ms up to about 640 ms, with jitter, so writes that collided spread out. */
export const serialBackoffMs = (attempt: number): number => {
  const base = 10 * 2 ** Math.min(attempt - 1, 6);
  return Math.floor(base / 2 + Math.random() * base);
};

/**
 * A serializable write that failed SERIAL_TRIES times on a conflict. It carries the code of a lock wait that ran out
 * (55P03, errors.ts isLockTimeout), so callers treat it as they treat a write that waited too long for the writer lock.
 */
export class SerializationGaveUp extends Error {
  readonly code = "55P03";
  override readonly name = "SerializationGaveUp";
  constructor(tries: number, cause: unknown, site?: string) {
    super(`db: a serializable write failed on a conflict ${tries} times: ${(cause as Error | null)?.message ?? String(cause)}`, { cause });
    // Logged where it happens, so a job process's give-ups reach its log (the load test counts them) as well as the runner's mark.
    console.warn(`db: serializable write gave up after ${tries} tries${site ? ` at ${site}` : ""}: ${(cause as Error | null)?.message ?? String(cause)}`);
  }
}
