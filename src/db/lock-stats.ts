// How long this process's write transactions waited for their lock and held it, as in-process histograms: a few array
// increments per write, no rows. The runner reads and resets its own every SCALE_EVERY_MS for the `scale` mark
// (src/runner/scale.ts); other processes keep theirs for a reader that may come later.
import { dbRole } from "./role.ts";
import type { DbRole } from "./index.ts";

/** Buckets of a quarter power of two each, from 0.5 ms: bucket b holds times up to 2^(b/4) / 2 ms; the last one everything longer (about 2 h). */
const BUCKETS = 100;

class Hist {
  readonly b = new Uint32Array(BUCKETS);
  n = 0;
  max = 0;

  add(ms: number): void {
    const b = ms <= 0.5 ? 0 : Math.min(BUCKETS - 1, Math.ceil(4 * Math.log2(ms * 2)));
    this.b[b]!++;
    this.n++;
    if (ms > this.max) this.max = ms;
  }

  /** The upper bound of the bucket that holds the `p` quantile, at most the longest time seen. */
  quantile(p: number): number {
    const rank = Math.max(1, Math.ceil(p * this.n));
    let seen = 0;
    for (let i = 0; i < BUCKETS; i++) {
      seen += this.b[i]!;
      if (seen >= rank) return Math.min(this.max, 2 ** (i / 4) / 2);
    }
    return this.max;
  }
}

/**
 * Write transactions under the writer lock exclusive (`writer`), under it shared with their domains' locks (`shared`,
 * WriteOptions.locks), under a named lock of WriteOptions.lock (`named`), under row locks only (`rows`), or SERIALIZABLE
 * (`serializable`, src/db/write-mode.ts), whose wait is for the gate alone.
 */
export type LockKind = "writer" | "shared" | "named" | "rows" | "serializable";

/** Times in ms, rounded to 0.1 ms. */
export type LockTimes = { writes: number; waitP50: number; waitP99: number; waitMax: number; holdP50: number; holdP99: number; holdMax: number };

/**
 * What this process's writes took since `since`: its role and the times per lock kind (null: none of that kind); with
 * domains, how many declared transactions ran again after a deadlock or serialization failure (`domainRetries`) and how
 * many ran again under the writer lock exclusive because they reached state outside their domains (`domainRestarts`);
 * in serializable mode, how many tries of a write failed on a conflict and ran again (`serialRetries`), how many writes
 * gave up after their last try (`serialFailures`), and how many tries ran again because they joined a declared write
 * whose domains they had not taken first (`rejoins`), of them `itemRejoins` for a domain of one item, workspace, call or job
 * (the site-wide ones, the job queue, the workspace slots and GitHub write budgets, are also logged per call site).
 */
export type LockWindow = {
  role: DbRole; since: string; writer: LockTimes | null; shared?: LockTimes | null; named: LockTimes | null; rows: LockTimes | null;
  serializable?: LockTimes | null; domainRetries?: number; domainRestarts?: number; serialRetries?: number; serialFailures?: number;
  rejoins?: number; itemRejoins?: number;
};

const fresh = () => ({ wait: new Hist(), hold: new Hist() });
const freshWindow = () => ({
  since: new Date().toISOString(), writer: fresh(), shared: fresh(), named: fresh(), rows: fresh(), serializable: fresh(), retries: 0, restarts: 0, serialRetries: 0, serialFailures: 0,
  rejoins: 0, itemRejoins: 0,
});
let window = freshWindow();

/** Records one write transaction: `waitMs` from its BEGIN until its lock was granted, `holdMs` from then until it ended. */
export function noteWriteLock(kind: LockKind, waitMs: number, holdMs: number): void {
  const h = window[kind];
  h.wait.add(waitMs);
  h.hold.add(holdMs);
}

export function noteDomainRetry(): void {
  window.retries++;
}

export function noteDomainRestart(): void {
  window.restarts++;
}

/** Most call sites whose retries are counted for the log. */
const RETRY_SITES = 500;
/** Serializable tries run again per call site in this process, and the count its last log line reached. */
const retriesAt = new Map<string, { n: number; logged: number }>();

/**
 * Counts a serializable try that failed on a conflict and runs again, and logs the first of its site and then every
 * 100th, with the tries since the site's last line (`N more`), so every process's retries reach its log
 * (scripts/loadtest/scale.ts adds them up).
 */
export function noteSerialRetry(site = ""): void {
  window.serialRetries++;
  let c = retriesAt.get(site);
  if (!c) {
    if (retriesAt.size >= RETRY_SITES) return;
    retriesAt.set(site, (c = { n: 0, logged: 0 }));
  }
  c.n++;
  if (c.n !== 1 && c.n % 100 !== 0) return;
  console.warn(`db: serializable write ran again (${c.n - c.logged} more, ${c.n} in this process) at ${site || "an unknown site"}`);
  c.logged = c.n;
}

export function noteSerialFailure(): void {
  window.serialFailures++;
}

/** Counts a serializable try that runs again with the domains it joined taken first; `siteWide` when they are all site-wide. */
export function noteRejoin(siteWide: boolean): void {
  window.rejoins++;
  if (!siteWide) window.itemRejoins++;
}

const r1 = (ms: number) => Math.round(ms * 10) / 10;
const timesOf = (h: { wait: Hist; hold: Hist }): LockTimes | null => h.wait.n === 0 ? null : {
  writes: h.wait.n,
  waitP50: r1(h.wait.quantile(0.5)), waitP99: r1(h.wait.quantile(0.99)), waitMax: r1(h.wait.max),
  holdP50: r1(h.hold.quantile(0.5)), holdP99: r1(h.hold.quantile(0.99)), holdMax: r1(h.hold.max),
};

/** The times since the last call (or the process's start), and a new window from now. */
export function takeWriteLockTimes(): LockWindow {
  const w = window;
  window = freshWindow();
  return {
    role: dbRole(), since: w.since, writer: timesOf(w.writer), shared: timesOf(w.shared), named: timesOf(w.named), rows: timesOf(w.rows),
    serializable: timesOf(w.serializable), domainRetries: w.retries, domainRestarts: w.restarts, serialRetries: w.serialRetries, serialFailures: w.serialFailures,
    rejoins: w.rejoins, itemRejoins: w.itemRejoins,
  };
}
