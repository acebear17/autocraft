// Core v2 contract: the one adapter between the core and the merge train (design 4.2). The core hands src/merge each repo's queue of
// ready items; the train reports what it did as events, which the reducer applies. Nothing in src/merge reads the core's state any
// other way.
import type { Db } from "../db/index.ts";
import { setting, SETTINGS } from "../data/control/index.ts";
import { runsAs, type ItemRow, type MergeStarted } from "../item/contract.ts";
import { loadJobs } from "../data/jobs/index.ts";
import { loadLanding, type Resolution } from "../data/landing/index.ts";
import { latestInstructions, mergePausedRows, mergeQueueRows } from "../data/item/index.ts";
import { getBatch, loadBatches } from "../data/merge/index.ts";
import { loadGates } from "../data/mirror/index.ts";
import { ACTIVE_BATCH } from "../data/merge/types.ts";
import { queueLease, release, take } from "../runner/leases.ts";
import { compareQueueRank } from "./rank.ts";
import { instructionsOf, instructs, type Instructions } from "./changes-requested.ts";
import { mergeDryRun } from "./dry-run.ts";
import { trainPass, type PassOptions } from "./train/pass.ts";
import { queueRisk } from "./train/risk.ts";
import type { CarChange, MergeCall, MergeEvent, MergeJob, TrainPassResult } from "./train/events.ts";
import type { TrainDeps, Waiting } from "./train/types.ts";

export type { MergeCall, MergeEvent, MergeJob };

/** A queued item, as next() put it in the queue (`ItemRow.mergeQueued`) with the row's approver and rank. */
export type MergeQueueEntry = Waiting;

/** One repo's queue, in rank order. Items left out since the last queue leave any car at the next pass. */
export type MergeQueue = { repo: string; entries: MergeQueueEntry[] };

/** A car's step in the train. Each is sent as a `batch-changed` re-check event, keyed `ci`/`item` on `batch:<id>`. */
export type BatchChange = CarChange;

/** One pass: what happened to each item, and each car that moved; `left` when the job's time ran out before the pass was done. */
/**
 * What a pass did. `queued`: of a pass run under its repo's merge lane (`held`), the queue rows it read, as queueMark gives them;
 * a row queued after the read is the lane's next pass's (src/data/merge/lanes.ts finishMergeLane). `wakeAt`: when the train's wait
 * that pass told ends (TrainPassResult.wakeAt).
 */
export type MergePass = { events: MergeEvent[]; batches: { repo: string; batch: number; change: BatchChange }[]; left?: true; queued?: string[]; wakeAt?: string };

/**
 * Applies one merge event through the reducer (`merge-event`) and resolves once it is written. A `car-place` may instead be held
 * back: it resolves before the write, which comes before the repo's next other event is applied and at the latest with the pass's
 * `FlushMergeEvents` (without the reducer where only the PR's place moves, src/item/place.ts).
 */
export type ApplyMergeEvent = (e: MergeEvent) => Promise<void>;

/** Writes what `ApplyMergeEvent` held back of the repo's events. It does not reject. */
export type FlushMergeEvents = () => Promise<void>;

export interface MergeAdapter {
  /**
   * Hands the repo's queue to the train, in the runner job `job`; returns what it did in this pass. The queue is read under the repo's
   * lease, so every entry (head, approver, rank, red main) is the one next() last wrote. With `apply` each event is applied through it
   * as it happens, and awaited before the train goes on (a landing's `merge-started` before its push), and `events` comes back empty;
   * without it the events come back in `events`. `o.flush` is called before each round releases the lease, so what `apply` held
   * back is written under it and never over what a later pass wrote. With `o.timeUp` (the job's time slice) the pass stops at its
   * next clean point once it is true (runQueue), the rest of the queue waits for the next pass, and the pass comes back with `left`.
   * With `o.held` the caller holds the repo's merge lane (src/data/merge/lanes.ts), which stands for the repo's lease.
   */
  run(db: Db, repo: string, job: MergeJob, apply?: ApplyMergeEvent, o?: { timeUp?: () => Promise<boolean>; flush?: FlushMergeEvents; held?: boolean }): Promise<MergePass>;
}

/**
 * The seams of one pass: the train's outside world (GitHub, git, the clock), its failure seams, the log, `apply`, `flush`, and
 * `timeUp`, true once the job's time is up.
 */
export type PassDeps = { train?: TrainDeps; failure?: PassOptions["failure"]; log?: (line: string) => void; apply?: ApplyMergeEvent; flush?: FlushMergeEvents; timeUp?: () => Promise<boolean>; held?: boolean };

/** The adapter over the train. */
export const mergeAdapter: MergeAdapter = {
  run: (db, repo, job, apply, o) => runQueue(db, repo, job, { ...(apply ? { apply } : {}), ...(o?.flush ? { flush: o.flush } : {}), ...(o?.timeUp ? { timeUp: o.timeUp } : {}), ...(o?.held ? { held: true } : {}) }),
};

const refOf = (repo: string, n: number) => `${repo}#${n}`;

/** Repos with a pass running in this process: a second pass of the same job would hold the lease too. */
const passing = new Set<string>();
/** A queue row as one entry of it: its head and when next() queued it, so a row queued again at the same head reads as new. */
/** A queue row as one pass read it: a row with another mark was queued after that read. finishMergeLane builds the same text. */
export const queueMark = (r: ItemRow): string => `${r.item.number}@${r.mergeQueued!.head}@${r.mergeQueued!.at}`;
const markOf = queueMark;
/** Rounds of one pass before it leaves the rest to the next request; only a loop bug reaches it (each round needs new rows). */
const MAX_ROUNDS = 20;

/**
 * One merge pass over the repo's queue, in the runner job `job`: one train pass (src/merge/train/pass.ts) per round. What happened
 * comes back as merge events (through `deps.apply` when given) and each car that moved.
 *
 * Only one pass runs per repo (the repo's merge lane when the caller holds it (`deps.held`), else a work lease; and a lock in this
 * process). The queue, its pauses and the repo's settings are read in one wave. A pass that finds the repo's pass running returns at
 * once: the running pass reads the queue again once it is done and runs another round for any row queued meanwhile, so no request
 * is lost. Under the lane the pass runs one round and returns the rows it read (`queued`): the lane is due again at once when a row
 * was queued meanwhile.
 * Once `deps.timeUp` is true no further round starts, and the train pass itself stops at its next clean point (PassOptions.timeUp):
 * the queue stays, so the repo's next pass takes it up, and the pass comes back with `left`.
 */
export async function runQueue(db: Db, repo: string, job: MergeJob, deps: PassDeps = {}): Promise<MergePass> {
  const log = deps.log ?? console.log;
  // Until the cut-over the planner merges; the item core's queue acts only once it is switched on.
  if (!SETTINGS.coreV2.read(await setting(db, SETTINGS.coreV2.name))) { log(`merge ${repo}: the item core is off; its queue is not merged`); return { events: [], batches: [] }; }
  const held = !!deps.held;
  const events: MergeEvent[] = [];
  const apply: ApplyMergeEvent = deps.apply ?? (async (e) => { events.push(e); });
  const batches: MergePass["batches"] = [];
  const busy = () => log(`merge ${repo}: another pass is merging this repo's queue; it takes up what was queued meanwhile`);
  if (passing.has(repo)) { busy(); return { events, batches }; }
  passing.add(repo);
  let left = false;
  try {
    for (let round = 1; ; round++) {
      if (round > 1 && deps.timeUp && (await deps.timeUp())) { log(`merge ${repo}: the job's time is up; what was queued meanwhile waits for the next pass`); left = true; break; }
      if (!held && !await take(db, queueLease(repo), job.id, "merge")) { busy(); break; }
      let seen: Set<string>;
      let rows: ItemRow[] = [];
      let wakeAt: string | undefined;
      try {
        // The rows read under the lease are the whole queue of this round: a row queued after this read is a new round's. PRs a
        // merge pause or unread pins hold out of the queue stay in their cars until it lifts (ItemRow.mergePaused). Item steps take
        // no queue lease, so both are read in one snapshot: a PR whose pause starts or lifts meanwhile is in one of them.
        // One wave reads one snapshot (Db.together).
        const [queued, paused, dryRun] = await db.together(() => Promise.all([mergeQueueRows(db, repo), mergePausedRows(db, repo), mergeDryRun(db, repo)]));
        rows = queued;
        seen = new Set(rows.map(markOf));
        const queue = await rankedQueue(db, repo, rows);
        const o: PassOptions = { emit: apply, log, dryRun, ...(held ? { lane: { job: job.id, epoch: job.epoch ?? null } } : {}), ...(paused.size ? { paused } : {}), ...(deps.failure ? { failure: deps.failure } : {}), ...(deps.timeUp ? { timeUp: deps.timeUp } : {}) };
        const pass = await trainPass(db, repo, queue.entries, o, deps.train);
        batches.push(...pass.cars.map((c) => ({ repo: c.repo, batch: c.car, change: c.change })));
        if (pass.left) left = true;
        wakeAt = pass.wakeAt;
      } finally {
        try {
          await deps.flush?.();
        } finally {
          if (!held) await release(db, queueLease(repo), job.id);
        }
      }
      if (held) return { events, batches, ...(left ? { left: true as const } : {}), queued: rows.map(markOf), ...(wakeAt ? { wakeAt } : {}) };
      if (!(await mergeQueueRows(db, repo)).some((r) => !seen.has(markOf(r)))) break;
      if (round >= MAX_ROUNDS) { log(`merge ${repo}: the queue still changed after ${round} rounds; the rest waits for the next pass`); break; }
    }
  } finally {
    passing.delete(repo);
  }
  return { events, batches, ...(left ? { left: true as const } : {}) };
}

/**
 * The pass as the simulator drives it: one `runQueue` round set over the repo's queue, read under the repo's lease, with the train's
 * outside world (`deps`) and failure seams given.
 */
export async function runTrainPass(p: { db: Db; repo: string; job: MergeJob; apply: ApplyMergeEvent; deps: TrainDeps; failure?: PassOptions["failure"]; log?: (line: string) => void }): Promise<TrainPassResult> {
  const r = await runQueue(p.db, p.repo, p.job, { train: p.deps, apply: p.apply, ...(p.failure ? { failure: p.failure } : {}), ...(p.log ? { log: p.log } : {}) });
  return { events: r.events, cars: r.batches.map((b) => ({ repo: b.repo, car: b.batch, change: b.change })) };
}

/**
 * Whether a started merge call is still live, from the train's own records, never from item_state: a `job` call while that job is
 * running with the same resume count (src/data/jobs), a `batch` call while that car is active (a car of one has no PR and counts the
 * same). The facts (`MergeFacts.inFlight`) and the sweep's I2 check (`invariants`, src/item/sweep.ts) read it.
 */
export async function mergeCallLive(db: Db, started: MergeStarted): Promise<boolean> {
  const call = started.call;
  return mergeCallLiveOf(started, call.by === "job" ? (await loadJobs(db, [call.job.id])).get(call.job.id) : undefined, call.by === "job" ? undefined : await getBatch(db, call.batch));
}

/** mergeCallLive of many started calls, in their order: their jobs and cars read in one wave (the sweep's invariant check). */
export async function mergeCallsLive(db: Db, started: readonly MergeStarted[]): Promise<boolean[]> {
  if (!started.length) return [];
  const jobIds = [...new Set(started.flatMap((s) => (s.call.by === "job" ? [s.call.job.id] : [])))];
  const carIds = [...new Set(started.flatMap((s) => (s.call.by === "job" ? [] : [s.call.batch])))];
  const [jobs, cars] = await db.together(() => Promise.all([loadJobs(db, jobIds), loadBatches(db, carIds)]));
  return started.map((s) => (s.call.by === "job" ? mergeCallLiveOf(s, jobs.get(s.call.job.id), undefined) : mergeCallLiveOf(s, undefined, cars.get(s.call.batch))));
}

/** mergeCallLive of the call's job row (a `job` call) or car row (a `batch` call), as read. */
export function mergeCallLiveOf(started: MergeStarted, job: { state: string; resumes: number | string } | undefined, car: { state: string } | undefined): boolean {
  const call = started.call;
  if (call.by === "job") return !!job && job.state === "running" && Number(job.resumes) === call.job.resumes;
  // A car lands from an active state; once it ended, the call's result is in the car row (merged) or it is lost.
  return !!car && (ACTIVE_BATCH as readonly string[]).includes(car.state);
}

/**
 * The repo's queue: the rows whose last next() was `merge` (`item_state.merge_head` set), ranked: a red-main PR first, then weight
 * (higher first), then start order. A projection of next()'s results; it judges no readiness of its own (design 4.1 lives in next() only).
 */
export async function queueOf(db: Db, repo: string): Promise<MergeQueue> {
  return await rankedQueue(db, repo, await mergeQueueRows(db, repo));
}

/**
 * The queue of `rows` with each queued head's conflict resolution, which the core keeps for the merge (src/data/landing), each
 * person's latest instruction on the item, which the landing's live review read needs (src/merge/changes-requested.ts), and each PR's
 * stored reasons to ride in a car of its own (src/merge/train/risk.ts), so the pass, `merge queue` and the dashboard read the same.
 */
async function rankedQueue(db: Db, repo: string, rows: readonly ItemRow[]): Promise<MergeQueue> {
  if (!rows.length) return { repo, entries: [] };
  // The resolutions, the stored reviews and the risk reads go out in one wave; the risk needs only each entry's item, head and red main.
  const [landing, gates, risked] = await db.together(() => Promise.all([
    loadLanding(db, rows.map((r) => ({ ...r.item, head: r.mergeQueued!.head }))),
    loadGates(db, rows.map((r) => r.item)),
    queueRisk(db, repo, rankQueue(repo, rows, new Map(), new Map()).entries),
  ]));
  // Only a PR whose stored reviews hold a changes-requested opinion needs its events read (src/item/facts.ts does the same).
  const crItems = rows.map((r) => r.item).filter((i) => {
    try { return (JSON.parse(gates.get(refOf(repo, i.number))?.reviews ?? "[]") as { state?: string }[]).some((r) => r.state === "CHANGES_REQUESTED"); } catch { return false; }
  });
  const queue = rankQueue(repo, rows, landing, crItems.length ? await latestInstructions(db, crItems, instructs) : new Map());
  const alone = new Map(risked.map((e) => [e.item.number, e.alone]));
  return { repo, entries: queue.entries.map((e) => { const a = alone.get(e.item.number); return a ? { ...e, alone: a } : e; }) };
}

/** The queue of the repo's rows in the merge queue (`mergeQueueRows`), ranked as `queueOf` says, with each head's resolution. */
function rankQueue(repo: string, rows: readonly ItemRow[], landing: ReadonlyMap<string, { resolution: Resolution | null }>, instructions: ReadonlyMap<string, Instructions>): MergeQueue {
  if (!rows.length) return { repo, entries: [] };
  const entries = rows.map((r): MergeQueueEntry => ({
    item: r.item, head: r.mergeQueued!.head, approver: runsAs(r), queuedAt: r.mergeQueued!.at,
    rank: { redMain: r.redMain !== null, weight: r.weight, startedAt: r.started?.at ?? r.mergeQueued!.at },
    redMain: r.redMain, resolution: landing.get(refOf(repo, r.item.number))?.resolution ?? null,
    instructed: instructionsOf(instructions.get(refOf(repo, r.item.number)), r),
  }));
  entries.sort((a, b) => compareQueueRank({ rank: a.rank, number: a.item.number }, { rank: b.rank, number: b.item.number }));
  return { repo, entries };
}
