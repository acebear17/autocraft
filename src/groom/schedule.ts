// When the grooming runs (src/runner/autopilot.ts lane `groom`): kept apart from src/groom/index.ts so the planner loads no model
// or GitHub code.

/** Checks of an issue in a row without a valid answer, after which it waits for a new reference. */
export const GROOM_MAX_FAILURES = 3;
/** Time between two sweeps of a repo's timelines for commits on the default branch. */
export const GROOM_SWEEP_MS = 24 * 3_600_000;
/** Checks (model calls, one per issue) one run makes: the job's deadline allows for this many (src/runner/deadlines.ts); the others stay due for the next run. */
export const GROOM_MAX_CHECKS = 10;
