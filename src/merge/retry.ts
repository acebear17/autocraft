// When a merge refusal that no event on the item would clear is tried again (src/merge/index.ts): failure backoffs, registered
// with the core's timers (src/stages/registry.ts CORE_TIMERS).

/** Minutes before a refusal from GitHub or the network is tried again: after the 1st, 2nd, 3rd and every later one in a row at the head. */
export const TRANSIENT_BACKOFF_MIN = [2, 10, 30, 60] as const;
/**
 * Minutes before a refusal whose reason says nothing yet is tried again: after the 1st, 2nd and 3rd such refusal in a row at the head.
 * Past the series the item waits `github` on the refusal, which any change to the PR ends and health lists once it is delayed.
 */
export const UNCLEAR_BACKOFF_MIN = [10, 30, 60] as const;
/** Minutes before a PR left for later in a pass (GitHub's state not computed yet, a read that failed, no room in the day's limit) is tried again. */
export const SOON_RETRY_MIN = 1;
