// A repo's merge train as people read it: its cars bottom first, each as car n of m with its members and the CI minutes left, and
// the wait the close rule names for the PRs not in a car yet. Read by `merge queue` (src/merge/cli.ts), the dashboard's queue
// (GET /api/v2/queue) and MCP list_merge_queue. Nothing here writes.
import type { Db } from "../db/index.ts";
import { loadCarChecks, loadCarRuns } from "../data/merge/index.ts";
import { mergeQueueRows } from "../data/item/index.ts";
import type { BatchState } from "../data/merge/types.ts";
import type { MergeQueue } from "./adapter.ts";
import { carFeeds, waitOf, type CarFeedEntry, type CarWait } from "./car-feed.ts";
import { CAR_FIX_NOTE } from "./train/ci.ts";
import { closeRule } from "./train/close.ts";
import { loadMetrics } from "./train/metrics.ts";
import { loadParams } from "./train/params.ts";
import { minutesLeft, runsGreen } from "./train/status.ts";
import type { Car, CarCheck, CarRun, CloseWait, InFlight, Train, Waiting } from "./train/types.ts";

/**
 * What a car is doing, as people read it: `building` (built, or waiting for conflict resolutions, before its CI starts), `running`
 * (its CI runs), `green` (every run on its tip passed; the next pass lands it), `failed` (a job failed), `culprit` (a job failed and
 * the train asks which PR caused it), `fixing` (a job failed with no PR named in the log, and the car waits for its model triage).
 */
export type CarPhase = "building" | "running" | "green" | "failed" | "culprit" | "fixing";

/**
 * A car in flight: `index` of `of`, bottom first. `minutesLeft`: about how much CI it has left, rounded up to 5; null before its CI
 * started. `ciEndsAt`: when its CI is expected to end, from the repo's CI time; null before its CI started.
 */
export type CarLine = {
  id: number; branch: string; state: BatchState; index: number; of: number; below: number | null;
  pr: number | null; prUrl: string | null; members: number[]; minutesLeft: number | null; ciEndsAt: string | null; phase: CarPhase; failedJob: string | null;
  summary: string | null;
  /** Why it rides alone: its one PR was risky when it was packed (src/merge/train/risk.ts); null: not so. */
  alone: string | null;
  /** When the car was made, and when its CI started (its PR opened). */
  openedAt: string; ciStartedAt: string | null;
  /** Its tip's checks as the last CI read saw them, required ones first. */
  checks: CarCheck[];
  /** What it waits on now, worked out from its phase and checks. */
  wait: CarWait;
  /** Its timeline, oldest first. */
  feed: CarFeedEntry[];
};

/** The car's phase from its row and its recorded runs (the newest run per workflow counts; cancelled runs do not). Pure. */
export function carPhase(car: Car, runs: readonly CarRun[]): CarPhase {
  if (car.state !== "open") return "building";
  if (car.culpritCall !== null) return "culprit";
  // From the ask on, while the car waits for its triage (failure.ts carFixed); a wait that ran out rewrites the summary.
  if (car.fixAt !== null && car.summary?.startsWith(CAR_FIX_NOTE)) return "fixing";
  if (car.firstFailedAt !== null || car.buildState === "failed") return "failed";
  if (car.buildState === "passed" || car.buildState === "skipped") return "green";
  if (runsGreen(runs)) return "green";
  return car.prAt ? "running" : "building";
}

/** The train's cars as lines; the repo's CI time and the cars' runs are read only when a car's CI runs. */
export async function carLines(db: Db, train: Train, now: Date): Promise<CarLine[]> {
  return (await carLinesWithCi(db, train, now, false)).lines;
}

/** The train's cars as lines and the repo's CI time they were worked out with (`always`: read it even when no car's CI runs). */
export async function carLinesWithCi(db: Db, train: Train, now: Date, always: boolean): Promise<{ lines: CarLine[]; ciMs: number }> {
  // A car's runs can start with the push of its branch, before its PR opens: they are read from when the car was made.
  const made = train.cars.flatMap((c) => (c.prAt ? [c.createdAt] : []));
  const since = made.length ? made.reduce((a, b) => (b < a ? b : a)) : null;
  const [ciMs, runs] = since === null && !always ? [0, []] : await Promise.all([loadMetrics(db, train.repo, now).then((m) => m.ciMs), since === null ? Promise.resolve([]) : loadCarRuns(db, train.repo, since)]);
  const [checks, feeds] = await Promise.all([loadCarChecks(db, train.cars.map((c) => c.id)), carFeeds(db, train.repo, train.cars)]);
  const of = train.cars.length;
  const lines = train.cars.map((c, i) => {
    const phase = carPhase(c, runs.filter((r) => r.car === c.id));
    const mine = [...(checks.get(c.id) ?? [])].sort((a, b) => Number(b.role === "required") - Number(a.role === "required") || Number(a.role === "optional") - Number(b.role === "optional") || a.name.localeCompare(b.name));
    return {
      id: c.id, branch: c.branch, state: c.state, index: i + 1, of, below: c.below, pr: c.pr?.number ?? null, prUrl: c.pr?.url ?? null,
      members: c.members.map((m) => m.number), minutesLeft: minutesLeft(c, ciMs, now), ciEndsAt: c.prAt ? new Date(Date.parse(c.prAt) + ciMs).toISOString() : null,
      phase, failedJob: c.failedJob, summary: c.summary, alone: c.alone, openedAt: c.createdAt, ciStartedAt: c.prAt, checks: mine, wait: waitOf(c, phase, mine, ciMs), feed: feeds.get(c.id) ?? [],
    };
  });
  return { lines, ciMs };
}

/**
 * The close rule's wait for the queued PRs in no car, worked out now as the next pass would: null when nothing waits outside a car,
 * `close: true` when the next pass closes a car.
 */
export async function closeWaitNow(db: Db, queue: MergeQueue, train: Train, now: Date): Promise<{ close: true } | { close: false; wait: CloseWait | null } | null> {
  const inCar = new Set(train.cars.flatMap((c) => c.members.map((m) => m.number)));
  const rows = new Map((await mergeQueueRows(db, queue.repo)).map((r) => [r.item.number, r] as const));
  const waiting = queue.entries.filter((e) => !inCar.has(e.item.number)).map((e): Waiting => ({
    item: e.item, head: e.head, approver: e.approver, queuedAt: rows.get(e.item.number)?.mergeQueued?.at ?? e.rank.startedAt, rank: e.rank, redMain: e.redMain, resolution: e.resolution,
    ...(e.alone?.length ? { alone: e.alone } : {}),
  }));
  if (!waiting.length) return null;
  const params = await loadParams(db, queue.repo, now);
  const running = train.cars.filter((c): c is Car & { prAt: string } => c.prAt !== null);
  const inFlight = running.map((c): InFlight => ({ car: c.id, startedAt: c.prAt, leftMs: Math.max(0, params.ciMs - (now.getTime() - Date.parse(c.prAt))) }));
  const lastStartAt = running.reduce<string | null>((a, c) => (a === null || c.prAt > a ? c.prAt : a), null);
  const d = closeRule({ now, waiting, inFlight, lastStartAt, params });
  return d.close ? { close: true } : { close: false, wait: d.wait };
}

/** The close wait as words: `quiet time until 10:42`, `CI slots: 4 runs in flight`. */
export function closeWaitText(w: { close: true } | { close: false; wait: CloseWait | null } | null): string {
  if (w === null) return "no PR waits outside a car";
  if (w.close) return "the next pass closes a car";
  if (!w.wait) return "nothing waits";
  const until = w.wait.until ? ` until ${w.wait.until.slice(11, 16)} UTC` : "";
  switch (w.wait.kind) {
    case "quiet": return `quiet time: approvals still arrive${until}`;
    case "hold": return `hold limit of the oldest PR${until}`;
    case "pace": return `pace between car starts${until}`;
    case "value": return "value test: stacking on the running cars does not pay yet (checked each pass)";
    case "slots": return "every CI slot is in use (a car ending frees one)";
    case "repin": return "the top car waits for its repin's lockfile rebuild";
    case "red": return "a car failed and does not land as it is; no car is stacked on it until it is resolved";
    case "publish": return "cars in a row did not publish; the next starts once new code is released, the default branch moves or a PR is queued";
  }
}
