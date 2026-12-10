// The format version of a job's saved state: the task runs' journal (task_run_stages, src/task/journal.ts) and a parked job's
// wait rows (src/data/jobs/park.ts). Raise SAVED_STATE_VERSION when either format changes. A build reads its own version and
// the one before (OLDEST_READ_VERSION), so a rolling deploy goes on from what the previous release saved; a saved state newer
// than the build is handed back to the queue for a newer worker (NewerStateError), and an older build does not claim it.

/** The version this build writes. */
export const SAVED_STATE_VERSION = 1;
/** The oldest version this build reads: backward compatible for one release. */
export const OLDEST_READ_VERSION = SAVED_STATE_VERSION - 1;
/**
 * A job process's exit code when its run found saved state newer than this build (NewerStateError): endJob puts the job back in
 * the queue as a handover, with no failure. Next to DB_LOST_EXIT (75) and PARKED_EXIT (76).
 */
export const NEWER_STATE_EXIT = 77;

/** Thrown where a job reads saved state of a version newer than this build: the job is left for a newer worker. */
export class NewerStateError extends Error {
  /** The version the saved state was written in. */
  readonly version: number;
  constructor(version: number, what = "saved state") {
    super(`the ${what} is version ${version}, newer than this build's ${SAVED_STATE_VERSION}`);
    this.version = version;
  }
}
