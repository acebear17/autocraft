// What a failed try depends on, and whether another try may run. A retry that repeats on an unchanged cause only repeats the
// failure, so every failure that leads to a retry is classified by what would have to change for the next try to go differently:
// a layer working again, a new toolchain image, a new lock file (a new head), the time a rate limit named, the base branch or the
// author's branch moving, or nothing named (unknown). A try runs again only once that changed. A failure nothing names backs off
// on a bounded series and then waits for new code or a changed input; a rate limit that names no end repeats the series' last
// period, since it lifts by itself; a job stopped at its deadline that saved progress goes on at once, up to a few times in a row.
// Pure: callers read the current state (src/runner/autopilot.ts streakBackoff for pipeline jobs). The task path keeps its own
// typed ends with the same rule (src/task/retry.ts): holds on image, size and clone, a question on a stale lock file, infra waits
// that end on a layer's health check, and counts reset by a new head or base.
import { RETRY_BACKOFF_MIN, RETRY_DEADLINE_MIN_MS } from "../stages/registry.ts";

export type RetryDependency =
  /** An infra layer (the network, GitHub, the database): it ends once the layer is seen working after the failure. */
  | { kind: "layer"; layer: "network" | "github" | "database" }
  /** The toolchain image lacks what the work needs: a different image. */
  | { kind: "image"; image: string | null }
  /** A lock file that does not match its manifests: a different commit. */
  | { kind: "lockfile"; head: string | null }
  /** A service refused for a while: the time it named (ms), or null when it named none; it lifts by itself either way. */
  | { kind: "rate-limit"; until: number | null }
  /** The base branch: it moves. */
  | { kind: "base"; base: string | null }
  /** The author's branch: a new push. */
  | { kind: "head"; head: string | null }
  /** Stopped at its deadline; `progressed`: it ran past its deadline after handling items or making other progress in this run, which is saved. */
  | { kind: "deadline"; progressed: boolean }
  | { kind: "unknown" };

export type RetryKind = RetryDependency["kind"];

/** The current state a failure's dependency is compared with. A value the caller does not read is left out. */
export type RetryState = {
  ms: number;
  image?: string | null;
  head?: string | null;
  base?: string | null;
  /** The input the failed try saw has changed. */
  inputChanged?: boolean;
  /** New code was released after `ms`. */
  newCodeSince: (ms: number) => boolean;
  /** The layer was seen working after `ms`: its health check passed, or a later job of the same step and repo succeeded. */
  layerWorksSince: (layer: string, ms: number) => boolean;
};

/** Another try may run now; else the time it may (null: only the change named in `waitsFor` ends the wait). */
export type RetryVerdict = { retry: true } | { retry: false; until: number | null; waitsFor: string };

/** Failures in a row after which a failure nothing names stops retrying on time and waits for a change. */
export const RETRY_TRIES_MAX = RETRY_BACKOFF_MIN.length + 1;
/**
 * The same for a deadline stop that saved nothing: each try is paid work up to the deadline. Also the number of deadline stops
 * in a row that saved progress and go on at once; the stops after them wait on the deadline series.
 */
export const RETRY_DEADLINE_TRIES_MAX = 3;

/**
 * Whether another try may run after `failures` failures in a row, the newest ended at `endedMs` with `on`. New code ends every
 * wait but a rate limit's, since it may change how the failure is read.
 */
export function retryVerdict(on: RetryDependency, endedMs: number, failures: number, now: RetryState): RetryVerdict {
  const code = now.newCodeSince(endedMs);
  const changed = (was: string | null, is: string | null | undefined, what: string): RetryVerdict | null => {
    if (is === undefined || was === null) return null;
    return is !== was || code ? { retry: true } : { retry: false, until: null, waitsFor: what };
  };
  switch (on.kind) {
    case "rate-limit": {
      // A rate limit lifts by itself: one that named no end is tried after each period of the series in turn, the last repeating.
      const until = on.until ?? endedMs + delayMs(failures);
      return now.ms >= until ? { retry: true } : { retry: false, until, waitsFor: on.until === null ? "the rate limit to lift" : "the end of the rate limit" };
    }
    case "deadline":
      if (on.progressed && failures <= RETRY_DEADLINE_TRIES_MAX) return { retry: true };
      // Past the stops that go on at once, the deadline series counts from the first stop after them.
      return series(endedMs, on.progressed ? failures - RETRY_DEADLINE_TRIES_MAX : failures, now, code, { max: RETRY_DEADLINE_TRIES_MAX, minMs: RETRY_DEADLINE_MIN_MS, inputEnds: false });
    case "image": return changed(on.image, now.image, "a new toolchain image") ?? series(endedMs, failures, now, code);
    case "lockfile": return changed(on.head, now.head, "a commit that updates the lock file") ?? series(endedMs, failures, now, code);
    case "base": return changed(on.base, now.base, "the base branch to move") ?? series(endedMs, failures, now, code);
    case "head": return changed(on.head, now.head, "a new push to the branch") ?? series(endedMs, failures, now, code);
    case "layer":
      return series(endedMs, failures, now, code, { inputEnds: false, also: { what: `the ${on.layer} layer to work again`, seen: () => now.layerWorksSince(on.layer, endedMs) } });
    case "unknown":
      return series(endedMs, failures, now, code);
  }
}

/** The wait before the try after `failures` failures in a row, from the bounded series (its last period past the end). */
export const delayMs = (failures: number): number => RETRY_BACKOFF_MIN[Math.min(Math.max(failures, 1), RETRY_BACKOFF_MIN.length) - 1]! * 60_000;

type SeriesOptions = {
  /** Failures in a row the series covers. */
  max?: number;
  /** The least wait after a failure. */
  minMs?: number;
  /** A changed input ends the wait after a single failure, and past the series once per change. */
  inputEnds?: boolean;
  /** Past the series, a change besides new code (and a changed input) that ends the wait, and whether it was seen. */
  also?: { what: string; seen: () => boolean };
};

/**
 * The bounded series: within `max` failures the next try runs after the series' wait (at least `minMs`). Past it only a change
 * ends the wait: new code at once; a changed input or what `also` names, once the series' last period (at least `minMs`) has
 * passed since the last try, so a change seen on every pass does not retry on every pass.
 */
function series(endedMs: number, failures: number, now: RetryState, code: boolean, o: SeriesOptions = {}): RetryVerdict {
  const max = o.max ?? RETRY_TRIES_MAX, minMs = o.minMs ?? 0, inputEnds = o.inputEnds ?? true;
  if (code) return { retry: true };
  const until = endedMs + Math.max(minMs, delayMs(failures));
  if (failures >= max) {
    if (!((inputEnds && now.inputChanged) || o.also?.seen())) {
      const what = [o.also?.what, inputEnds ? "a changed input" : null, "new code"].filter((x): x is string => !!x);
      return { retry: false, until: null, waitsFor: what.length > 2 ? `${what.slice(0, -1).join(", ")} or ${what.at(-1)}` : what.join(" or ") };
    }
    return now.ms >= until ? { retry: true } : { retry: false, until, waitsFor: "the backoff" };
  }
  if (inputEnds && failures === 1 && now.inputChanged) return { retry: true };
  return now.ms >= until ? { retry: true } : { retry: false, until, waitsFor: "the backoff" };
}

/** A job's error that names a deadline stop or a lack of progress (src/runner/job-host.ts deadlineError, noProgressError). */
const DEADLINE = /^stopped: (ran past|no progress for) /;
/** Only a job that ran past its deadline can have saved progress at its stop: one stopped for no progress hung. */
const RAN_PAST = /^stopped: ran past /;

/**
 * Whether a job made progress in its last run: its items or other progress grew in that run. A resume or a park carries the
 * earlier runs' counts in `items` and `acted`, and records them in `items_before` and `acted_before`.
 */
export const progressThisRun = (r: { items?: number | null; acted?: number | null; items_before?: number | null; acted_before?: number | null }): boolean =>
  Number(r.items ?? 0) > Number(r.items_before ?? 0) || Number(r.acted ?? 0) > Number(r.acted_before ?? 0);

/** Whether a job stopped at its deadline (`error`, DEADLINE) saved progress it goes on from: it ran past its deadline after making progress in this run. */
export const deadlineSaved = (error: string | null, progress: boolean): boolean => progress && RAN_PAST.test(error ?? "");

/** A rate limit or GitHub's write budget. */
const RATE_LIMIT = /\b(?:429|rate[- ]limit(?:ed|ing)?|write budget)\b/i;
/** The time a rate limit ends: an ISO time, or the "retry at [yyyy-mm-dd ]hh:mm UTC" the services' wait lines write (src/agents/jev.ts jevRetryAt, src/github/write.ts budgetLine). */
const RETRY_AT_ISO = /retry at (\d{4}-\d\d-\d\dT[\d:.]+Z)/i;
const RETRY_AT_CLOCK = /retry at (?:(\d{4})-(\d\d)-(\d\d) )?(\d\d):(\d\d) UTC/i;
/** A Retry-After value: seconds or an HTTP date. */
const RETRY_AFTER = /retry-after:\s*([^;)\n]+)/i;

/** When the rate limit `e` names ends (ms), read against the failure's end `endedMs`; null when it names no time that can be read. */
export function rateLimitEnd(e: string, endedMs: number): number | null {
  const iso = RETRY_AT_ISO.exec(e)?.[1];
  if (iso && Number.isFinite(Date.parse(iso))) return Date.parse(iso);
  const clock = RETRY_AT_CLOCK.exec(e);
  if (clock) {
    const [, y, mo, d, h, mi] = clock;
    const ended = new Date(endedMs);
    const at = y ? Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi)) : Date.UTC(ended.getUTCFullYear(), ended.getUTCMonth(), ended.getUTCDate(), Number(h), Number(mi));
    // A time without a date is the next such time: today's, or tomorrow's once today's has passed.
    if (Number.isFinite(at)) return y || at > endedMs ? at : at + 86_400_000;
  }
  const after = RETRY_AFTER.exec(e)?.[1]?.trim();
  if (after) {
    if (/^\d+(?:\.\d+)?$/.test(after)) return endedMs + Math.max(1000, Math.round(Number(after) * 1000));
    const at = Date.parse(after);
    if (Number.isFinite(at)) return Math.max(at, endedMs + 1000);
  }
  return null;
}

/** Errors of the services AutoCraft's jobs use that say nothing about the work (as INFRA_ERROR in src/data/jobs/fragments.ts). */
const DATABASE = /database connection was lost/i;
const GITHUB = /\bHTTP\/?[\d.]* ?5\d\d\b|\b5\d\d (?:Bad Gateway|Service Unavailable|Gateway Timeout|Internal Server Error)\b/i;
const NETWORK = /fetch failed|ECONNRESET|ETIMEDOUT|socket hang up|ENOTFOUND|EAI_AGAIN/i;
const IMAGE = /toolchain image/i;
const LOCKFILE = /Cargo\.lock|lock ?file|--locked|--frozen-lockfile/i;

/**
 * What a failed job's error depends on. `progress`: the job handled items or made other progress in its last run
 * (progressThisRun). A rate limit without a time that can be read backs off on the series from `endedMs`.
 */
export function jobFailureDependency(error: string | null, endedMs: number, progress: boolean): RetryDependency {
  const e = error ?? "";
  if (DEADLINE.test(e)) return { kind: "deadline", progressed: deadlineSaved(e, progress) };
  if (RATE_LIMIT.test(e)) return { kind: "rate-limit", until: rateLimitEnd(e, endedMs) };
  if (DATABASE.test(e)) return { kind: "layer", layer: "database" };
  if (GITHUB.test(e)) return { kind: "layer", layer: "github" };
  if (NETWORK.test(e)) return { kind: "layer", layer: "network" };
  if (IMAGE.test(e)) return { kind: "image", image: null };
  if (LOCKFILE.test(e)) return { kind: "lockfile", head: null };
  return { kind: "unknown" };
}
