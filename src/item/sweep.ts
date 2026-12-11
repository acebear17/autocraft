// The sweep (design 2.6): every 10 minutes re-run the reducer for every item that is not idle, parked or terminal, apply the
// end or reopening the mirror shows for a row in any state, end the try of a task left running with no run, and check
// invariants I1–I5. A sweep that changes an item's state counts in health as a missed event. T1.3. The re-runs work in slices:
// a sweep whose job used its time slice stops after the item it is on and returns where it stopped, and the next sweep goes on
// from there. A sweep's report holds the faults of its own part (the rows it re-ran), of the resting rows with work, I1 and the
// `reduce` faults of applying the mirror's end or reopening, which can be on any row; the caller keeps the faults the other parts
// found (src/runner/core-steps.ts sweepStep). The re-runs are set-based: a page of up to FACTS_CHUNK items is read once (its
// facts, rows and live work), each item's step runs in memory on it, and the items that step would change (or that it cannot
// decide on what the page read) take their steps in rounds (src/item/batch.ts reduceRound: one facts load and one write per round);
// the page's invariants are checked on the rows it read for the items whose steps changed nothing, and on rows read again for those
// whose steps changed them or failed.
import type { Db } from "../db/index.ts";
import { askedByPerson, STATES, SWEPT_STATES, TERMINAL_STATES, WAIT_KINDS, itemId, proposalOf } from "./contract.ts";
import type { ItemEvent, ItemKey, ItemRow, State, Wait, WaitKind } from "./contract.ts";
import type { Task, TaskRun } from "../task/contract.ts";
import type { Facts, Question } from "./contract.ts";
import * as itemData from "../data/item/index.ts";
import { FACTS_CHUNK } from "../data/item/index.ts";
import * as taskData from "../data/task/index.ts";
import { mergeCallsLive } from "../merge/adapter.ts";
import { preloadFactsMany, sensitiveDue, type Preload } from "./facts.ts";
import { recheckItem, reduceItem, reduceRound, stateOf, sweepDry } from "./reduce.ts";
import type { RoundOutcome } from "./batch.ts";
import { liftPostMergeTrips } from "./merge-breaker.ts";
import { currentScope, JobEndedError } from "../runner/job-scope.ts";

export const SWEEP_EVERY_MS = 10 * 60_000;
/**
 * How long a running task's newest run has ended before the sweep ends its try: longer than the inbox's retries of the run's own
 * end (INFRA_BACKOFF_MS), so the sweep corrects only an end that will not apply.
 */
export const STRANDED_GRACE_MS = 30 * 60_000;

/** `reduce`: the item's reducer step threw; the sweep went on with the other items. */
export type Violation = { item: ItemKey; invariant: "I1" | "I2" | "I3" | "I4" | "I5" | "I8" | "I10" | "reduce"; detail: string };
/**
 * `checked` counts the items re-run in this sweep (with those an interrupted run of it re-ran before). `start` is the item after
 * which the re-runs began (null: at the first item). `resumeAfter` is the last item re-run when the sweep stopped at its time
 * slice, the start of the next sweep's re-runs; null when the re-runs reached the last item. Together they give the part this
 * sweep re-ran and checked (`reRan`). `violations` holds the faults of that part, of the idle and parked rows with work, I1,
 * and the `reduce` faults of applying the mirror's end or reopening, which can be on any row. The invariants of the working,
 * waiting and asking rows outside the part were not checked.
 */
export type SweepReport = {
  checked: number; corrected: { item: ItemKey; waitKind: WaitKind | null }[]; violations: Violation[];
  start: ItemKey | null; resumeAfter: ItemKey | null;
};

/**
 * Item order as itemsInStates reads the rows (repo, then number). Repos compare by code unit: item_state.repo sorts by code point
 * on both databases (SQLite's BINARY, Postgres' COLLATE "C"), which is the same order for the ASCII names GitHub allows.
 */
function compareItems(a: ItemKey, b: ItemKey): number {
  if (a.repo !== b.repo) return a.repo < b.repo ? -1 : 1;
  return a.number - b.number;
}

/** Whether `item` lies in the part a sweep re-ran: after its `start`, up to and including its `resumeAfter`. */
export function reRan(item: ItemKey, r: Pick<SweepReport, "start" | "resumeAfter">): boolean {
  return (r.start === null || compareItems(item, r.start) > 0) && (r.resumeAfter === null || compareItems(item, r.resumeAfter) <= 0);
}
/**
 * How far a sweep's re-runs got: the last item re-run (in repo, number order) and the report until then. `start` is the item after
 * which this sweep's re-runs began (null: at the first item).
 */
export type SweepCursor = { after: ItemKey; start: ItemKey | null; checked: number; corrected: SweepReport["corrected"] };
/**
 * A sweep's slice: `timeUp` is asked before each re-run after the first (StepContext.timeUp), so every sweep re-runs at least
 * one item; `after` is the previous sweep's `resumeAfter`, the item after which the re-runs start.
 * `from`: the cursor an interrupted run of the same sweep saved; its re-runs go on after it. `save` is called with the cursor after
 * the page's steps once CURSOR_EVERY re-runs went by since the last save (after each re-run when items take their full steps one by
 * one), so a runner restart costs at most a page's re-runs again.
 */
export type SweepOptions = {
  timeUp?: () => Promise<boolean>; after?: ItemKey | null;
  from?: SweepCursor | null; save?: (c: SweepCursor) => Promise<void>;
};

/** Re-runs between two saves of the cursor: about half a minute of a sweep on a large instance. */
export const CURSOR_EVERY = 25;

/** What the sweep reads and runs; each absent entry is the real one. */
export type SweepDeps = {
  itemsInStates: typeof itemData.itemsInStates;
  loadItemRows: typeof itemData.loadItemRows;
  ensureItemRows: typeof itemData.ensureItemRows;
  openQuestionsOf: typeof itemData.openQuestionsOf;
  liveTasksMany: typeof taskData.liveTasksMany;
  liveRuns: typeof taskData.liveRuns;
  /** The facts of a page of items, loaded once for their dry runs and handed to the full steps (null: no facts statement). */
  preloadFactsMany: (db: Db, items: ItemKey[], now: string, o?: { readLater?: (key: string, read: () => Promise<unknown>) => void }) => ReturnType<typeof preloadFactsMany>;
  /** One item's step in memory on what its page read: its result when it changes nothing, else null (src/item/reduce.ts sweepDry). */
  dryRecheck: (db: Db, item: ItemKey, at: string, loaded: { row: ItemRow; facts: Facts | null; pre: Preload }) => ReturnType<typeof sweepDry>;
  /** One item's full step, when its page has no facts load (each item then takes it on a row read for it alone). */
  recheckItem: (db: Db, item: ItemKey, at: string, o?: { pre?: Preload; readFirst?: boolean }) => ReturnType<typeof recheckItem>;
  /**
   * The steps of the items of a page whose dry run would read or write, in rounds (src/item/batch.ts reduceRound): one facts load
   * and one write for the round's items, and an item's own locked step only where the round cannot take it.
   */
  recheckRound: (db: Db, items: readonly ItemKey[], at: string, stop?: () => Promise<boolean>) => Promise<Map<string, RoundOutcome>>;
  mergeCallsLive: typeof mergeCallsLive;
  /** Lifts the merge breakers left by post-merge reviews, which no longer pause merges (src/item/merge-breaker.ts). */
  liftPostMergeTrips: (db: Db) => Promise<string[]>;
  /** Open mirror items of tracked repos with no row (I1), at most `limit`. */
  openItemsWithoutRow: typeof itemData.openItemsWithoutRow;
  /** Idle and parked rows with a live task or an open question: the only ones of them whose invariants the schema does not hold. */
  restingRowsWithWork: typeof itemData.restingRowsWithWork;
  rowsOffMirror: typeof itemData.rowsOffMirror;
  /**
   * Running tasks with no open run whose newest run ended before a time, or that have none; and the ids of those whose newest run
   * ended since that time (`pendingEnd`).
   */
  strandedTasks: typeof taskData.strandedTasks;
  reduceItem: (db: Db, event: ItemEvent) => ReturnType<typeof reduceItem>;
};

export const SWEEP_DEPS: SweepDeps = {
  itemsInStates: itemData.itemsInStates, loadItemRows: itemData.loadItemRows,
  ensureItemRows: itemData.ensureItemRows, openQuestionsOf: itemData.openQuestionsOf,
  liveTasksMany: taskData.liveTasksMany, liveRuns: taskData.liveRuns,
  preloadFactsMany: (db, items, now, o) => preloadFactsMany(db, items, now, o),
  dryRecheck: (db, item, at, loaded) => sweepDry(db, item, at, loaded),
  recheckItem: (db, item, at, o) => recheckItem(db, item, at, "sweep", o),
  recheckRound: (db, items, at, stop) => reduceRound(db, items.map((item) => ({ item, events: [], at, kind: "sweep" })), undefined, { ownIfLoadFails: true, ...(stop ? { stop } : {}) }),
  mergeCallsLive, openItemsWithoutRow: itemData.openItemsWithoutRow, restingRowsWithWork: itemData.restingRowsWithWork, liftPostMergeTrips: (db) => liftPostMergeTrips(db), rowsOffMirror: itemData.rowsOffMirror,
  strandedTasks: taskData.strandedTasks,
  reduceItem: (db, event) => reduceItem(db, event),
};

/**
 * Applies the end or reopening the mirror shows for a row it contradicts, in any state, and ends the try of every task left
 * running with no open run for STRANDED_GRACE_MS (`task-stranded`: the retry rule queues its next try or ends the task, a
 * correction; one whose run ended within that time is left to its own end, and its row is no I2 violation meanwhile), then
 * re-runs every working, waiting and asking item after `o.after` (a state or wait either changes is a missed event,
 * `corrected`) until `o.timeUp`, and checks I1–I5 and I10 on every open row that can break one (the working, waiting and
 * asking rows this sweep re-ran, each page's after its re-runs, since a row it did not reach would show a missed event as a
 * fault; every idle or parked one with a live task or an open question). If the rows after `o.after` are gone, the re-runs start again at the first item. An open
 * mirror item with no row gets one (state idle) and is reported under I1.
 */
export async function sweep(db: Db, now: string, deps?: Partial<SweepDeps>, o: SweepOptions = {}): Promise<SweepReport> {
  const d = deps ? { ...SWEEP_DEPS, ...deps } : SWEEP_DEPS;
  const report: SweepReport = { checked: o.from?.checked ?? 0, corrected: [...o.from?.corrected ?? []], violations: [], start: null, resumeAfter: null };
  // First, so the items a lift resumes are re-run in this pass when they fall inside its slice (after `o.after`, before the time
  // slice ends); the others are re-run by the sweep that reaches them.
  await d.liftPostMergeTrips(db);

  // Rows in any state whose end or reopening on GitHub never reached the core (a lost event, a write that sent none): the
  // event the mirror shows, applied first so the re-runs below see the result.
  // One item's step that throws is reported and skipped: it must not stop the sweep for every other item. A stopped job's
  // sweep stops (its cursor resumes it).
  const failed = (item: ItemKey, what: string, e: unknown): void => {
    if (e instanceof JobEndedError || currentScope()?.ended) throw e;
    const why = e instanceof Error ? e.message : String(e);
    console.error(`sweep: ${what} of ${itemId(item)} failed: ${why}`);
    report.violations.push({ item, invariant: "reduce", detail: `${what} failed: ${why}` });
  };
  for (const r of await d.rowsOffMirror(db)) {
    const event: ItemEvent = r.github === "OPEN" ? { item: r.item, at: now, key: `reopened:${r.updatedAt ?? now}`, kind: "reopened" }
      : r.github === "MERGED" ? { item: r.item, at: now, kind: "merged", by: r.mergedBy, sha: null } : { item: r.item, at: now, kind: "closed", by: null };
    try {
      const done = await d.reduceItem(db, event);
      if (done.after !== r.state) report.corrected.push({ item: r.item, waitKind: null });
    } catch (e) {
      failed(r.item, `the ${event.kind} event the mirror shows`, e);
    }
  }

  // Tasks running with no open run, whose end the reducer never applied: no executor will end them, and their items stay working
  // with nothing behind them (I2). Each try ends on the runner layer, so the item shows the next try's wait or its run. One that
  // fails is left to the next sweep, and its row is reported under I2 meanwhile. A task whose run ended within the grace is left
  // to its own end (`pendingEnd`): a row working only for such tasks is no I2 violation yet.
  const { stranded, pendingEnd } = await d.strandedTasks(db, new Date(Date.parse(now) - STRANDED_GRACE_MS).toISOString());
  for (const s of stranded) {
    try {
      const done = await d.reduceItem(db, { item: s.item, at: now, kind: "task-stranded", taskId: s.taskId, runId: s.runId });
      if (done.changed) report.corrected.push({ item: s.item, waitKind: null });
    } catch (e) {
      console.error(`sweep: task ${s.taskId} on ${itemId(s.item)}, running with no run, not corrected: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // The re-runs go page by page, FACTS_CHUNK items each: one facts load of the page (preloadFactsMany, which reads GitHub and git
  // where an item needs it, outside any transaction) and one read of its rows, live tasks, open questions and live runs. Each
  // item's step runs first in memory on what the page read (sweepDry), with no statement; the items that step would change, or
  // cannot decide without a further read, take their steps together in rounds (recheckRound). Without the facts statement every
  // item takes the full step, as one by one. The job's time slice ends the re-runs, and the next sweep starts after the last one
  // re-run here. A runner restart (a deploy) between two saves of the cursor repeats only the re-runs since the last.
  let last: ItemKey | null = null;
  let unsaved = 0;
  // The items after the resume point may have left the swept states since: a resumed pass that finds none starts again at the
  // first item, so every sweep re-runs at least one. A sweep an interrupted run saved goes on after its cursor, from its start.
  let from: ItemKey | undefined = o.from ? o.from.start ?? undefined : o.after ?? undefined;
  // The rows whose invariants this sweep checked: each once.
  const checked = new Set<string>();
  const runsOf = (runs: readonly TaskRun[]): Map<number, number> => {
    const byTask = new Map<number, number>();
    for (const run of runs) byTask.set(run.taskId, (byTask.get(run.taskId) ?? 0) + 1);
    return byTask;
  };
  // I1–I5 and I10 of rows with what is live on them, read together; the merge calls the rows started are read in one wave.
  const check = async (rows: readonly Checked[]): Promise<void> => {
    // A row read with its page has its merge call read with it (`mergeInFlight`); the others are read here.
    const started = rows.filter((c) => c.mergeInFlight === undefined && c.row.mergeStarted);
    const live = started.length ? await d.mergeCallsLive(db, started.map((c) => c.row.mergeStarted!)) : [];
    const inFlight = new Map(started.map((c, i) => [itemId(c.row.item), live[i] === true]));
    for (const c of rows) {
      const id = itemId(c.row.item);
      if (checked.has(id)) continue;
      checked.add(id);
      const claimedRuns = c.tasks.reduce((n, t) => n + (c.runs.get(t.id) ?? 0), 0);
      report.violations.push(...invariants(c.row, { tasks: c.tasks, claimedRuns, pendingEnd, mergeInFlight: c.mergeInFlight ?? inFlight.get(id) ?? false, questions: c.question ? [c.question] : [] }));
    }
  };
  // Reads the rows of `items` and what is live on them in one wave: those without a row are left out.
  const readLive = async (items: ItemKey[]): Promise<Checked[]> => {
    if (!items.length) return [];
    const [rows, tasks, questions, runs] = await db.together(() => Promise.all([
      d.loadItemRows(db, items), d.liveTasksMany(db, items), d.openQuestionsOf(db, items), d.liveRuns(db),
    ]));
    return checkedOf(items, { rows, tasks, questions, runs: runsOf(runs) });
  };
  // The reads of a page: a read that fails is reported once, for the page's first item, and each item then takes the full step
  // on a row read for it alone (a failed read of its own is reported for it). `perItem`: no row was read with the page.
  const readPage = async (page: ItemKey[]): Promise<PageRead> => {
    const later = new Map<string, () => Promise<unknown>>();
    const empty = { rows: new Map(), tasks: new Map(), questions: new Map(), runs: new Map(), merge: new Map(), later: new Map() };
    let load: PageRead["load"] = null;
    try {
      load = await d.preloadFactsMany(db, page, now, { readLater: (k, read) => { if (!later.has(k)) later.set(k, read); } });
    } catch (e) {
      if (e instanceof JobEndedError || currentScope()?.ended) throw e;
      console.error(`sweep: the facts of ${page.length} items from ${itemId(page[0]!)} not loaded; each takes the full step: ${e instanceof Error ? e.message : String(e)}`);
    }
    // Without the page's facts every item takes the full step, on the row read just before it, and its check reads it again.
    if (!load) return { ...empty, load, perItem: true };
    try {
      const [rows, tasks, questions, runs] = await db.together(() => Promise.all([
        d.loadItemRows(db, page), d.liveTasksMany(db, page), d.openQuestionsOf(db, page), d.liveRuns(db),
      ]));
      // The merge calls the rows started, read with the rows: the unchanged rows are checked on both.
      const started = [...rows.values()].filter((r) => r.mergeStarted);
      const live = started.length ? await d.mergeCallsLive(db, started.map((r) => r.mergeStarted!)) : [];
      const merge = new Map(started.map((r, i) => [itemId(r.item), live[i] === true]));
      return { load, perItem: false, rows, tasks, questions, runs: runsOf(runs), merge, later };
    } catch (e) {
      failed(page[0]!, `the read of ${page.length} items`, e);
      return { ...empty, load: null, perItem: true };
    }
  };
  // The state or wait a step changed: a missed event. `before`, the row the page read; a row that moved between that read and the
  // step (`r.before`, the state the step started from) counts by its state alone.
  const correct = (item: ItemKey, before: ItemRow, r: Awaited<ReturnType<SweepDeps["recheckItem"]>>): void => {
    if (r.before !== null && r.before !== undefined && r.before !== before.state) {
      if (r.after !== r.before) report.corrected.push({ item, waitKind: null });
      return;
    }
    const wait = stateOf(r.next, before).wait;
    if (r.after !== before.state || (before.state === "waiting" && (wait?.kind !== before.wait?.kind || wait?.ref !== before.wait?.ref))) {
      report.corrected.push({ item, waitKind: before.wait?.kind ?? null });
    }
  };
  const rerunFrom = async (start: ItemKey | undefined): Promise<void> => {
    for await (const page of pages(db, d, SWEPT_STATES, start)) {
      if (last && o.timeUp && await o.timeUp()) { report.resumeAfter = last; return; }
      const read = await readPage(page);
      const lastBefore = last;
      let reran: ItemKey[] = [];
      // `full`: the items that took a step beyond their dry run, or failed; `again`: those whose rows are read again for the check.
      const full = new Set<string>(), again = new Set<string>();
      // The items whose dry run reads or writes, with the rows their page read: their steps run in rounds after the dry runs.
      const round: { item: ItemKey; before: ItemRow }[] = [];
      let stopped = false;
      for (const [i, item] of page.entries()) {
        if (i > 0 && last && o.timeUp && await o.timeUp()) { report.resumeAfter = last; stopped = true; break; }
        const id = itemId(item);
        try {
          // Without the page's rows each item's row is read for it alone, just before its full step, as one by one.
          const row = read.perItem ? (await d.loadItemRows(db, [item])).get(id) : read.rows.get(id);
          if (row) {
            report.checked++;
            last = item;
            reran.push(item);
            const load = read.load;
            if (!load) {
              full.add(id); again.add(id);
              correct(item, row, await d.recheckItem(db, item, now));
            } else {
              const facts = load.facts.get(id) ?? null;
              // A row that moved between the two reads, and a head whose sensitive content the step reads from GitHub first, go to
              // the round, as does an item whose dry run would read or write.
              const dry = !facts || (facts.row.version === row.version && !sensitiveDue(facts, now));
              const r = dry ? await d.dryRecheck(db, item, now, { row, facts, pre: load.pre }) : null;
              if (r) correct(item, row, r);
              else round.push({ item, before: row });
            }
          }
        } catch (e) {
          full.add(id); again.add(id);
          failed(item, "the re-run", e);
        }
        if (read.perItem && o.save && ++unsaved >= CURSOR_EVERY) {
          unsaved = 0;
          await o.save({ after: item, start: from ?? null, checked: report.checked, corrected: report.corrected });
        }
      }
      if (round.length) {
        const items = round.map((x) => x.item);
        // The job's time slice also ends the round: the items it reaches no step for (each would take its own) are left to the next
        // sweep. A sweep that re-ran no item before goes on without the slice, so every sweep re-runs at least one.
        const run = async (todo: ItemKey[], stop?: () => Promise<boolean>): Promise<Map<string, RoundOutcome>> => {
          try {
            return await d.recheckRound(db, todo, now, stop);
          } catch (e) {
            if (e instanceof JobEndedError || currentScope()?.ended) throw e;
            return new Map(todo.map((k) => [itemId(k), { ok: false, error: e }]));
          }
        };
        const done = await run(items, o.timeUp);
        const firstLeft = (): number => reran.findIndex((k) => round.some((x) => itemId(x.item) === itemId(k)) && !done.has(itemId(k)));
        if (firstLeft() === 0 && lastBefore === null) {
          const left = items.filter((k) => !done.has(itemId(k)));
          for (const [id, v] of await run(left)) done.set(id, v);
        }
        for (const { item, before } of round) {
          const id = itemId(item);
          const r = done.get(id);
          if (!r) continue;
          full.add(id);
          if (r.ok) {
            // A step that changed nothing corrected nothing, though the row may have moved by an event since the page read it.
            if (r.reduced.changed) {
              correct(item, before, r.reduced);
              again.add(id);
            }
          } else {
            again.add(id);
            failed(item, "the re-run", r.error);
          }
        }
        // The re-runs of this sweep end before the first item the round left: the items after it are re-run by the next sweep.
        const cut = firstLeft();
        if (cut >= 0) {
          report.checked -= reran.length - cut;
          reran = reran.slice(0, cut);
          last = reran.at(-1) ?? lastBefore;
          report.resumeAfter = last;
          stopped = true;
        }
      }
      // The cursor is saved after the page's steps: a restart repeats at most the page's, which cost what one item's do.
      if (!read.perItem && o.save && last && (unsaved += reran.length) >= CURSOR_EVERY) {
        unsaved = 0;
        await o.save({ after: last, start: from ?? null, checked: report.checked, corrected: report.corrected });
      }
      // What the page's load left to read after the steps (a stored review without its id, which nothing else reads for a PR
      // nobody touches): for an item whose dry run changed nothing, the read and then a step on what it stored. An item that took
      // the full step made its own read.
      const ran = new Map<string, ItemKey>(reran.map((k) => [itemId(k), k]));
      for (const [key, readOne] of read.later) {
        const id = key.startsWith(REVIEW_IDS) ? key.slice(REVIEW_IDS.length) : "";
        const item = ran.get(id);
        if (!item || full.has(id)) continue;
        full.add(id); again.add(id);
        try {
          await readOne().catch(() => undefined);
          await d.recheckItem(db, item, now);
        } catch (e) {
          failed(item, "the re-run after a read", e);
        }
      }
      // The page's re-run rows are checked now: those a step changed (or that failed) on what is read again, the others on what
      // the page read before their steps, which they left as it was.
      // A read of the page that fails is reported for its first item, as a re-run that throws is; the rows go unchecked.
      try {
        const reread = await readLive(reran.filter((k) => again.has(itemId(k))));
        const kept = checkedOf(reran.filter((k) => !again.has(itemId(k))), read);
        await check([...kept, ...reread]);
      } catch (e) {
        failed(page[0]!, "the check of the page", e);
      }
      if (stopped) return;
    }
  };
  await rerunFrom(o.from?.after ?? from);
  if (from && !report.checked) { from = undefined; await rerunFrom(from); }
  report.start = from ?? null;

  // The rows this sweep re-ran were checked with their pages. Up to the cursor an interrupted run of this sweep saved, the rows
  // were re-run by that run, and are checked here; the rows after this sweep's part wait for the sweep that reaches them, which
  // re-runs them first, so a missed event on one is corrected there, not reported as a fault.
  if (o.from) {
    const upTo = o.from.after;
    for await (const page of pages(db, d, SWEPT_STATES, from)) {
      const earlier = page.filter((k) => compareItems(k, upTo) <= 0);
      await check(await readLive(earlier));
      if (earlier.length < page.length) break;
    }
  }
  // Of the idle and parked rows only those with a live task or an open question: the schema's checks hold every other invariant
  // of a resting row (no wait, no goal when idle, its parked fields), so the others cannot break one.
  const resting = (await d.restingRowsWithWork(db)).filter((k) => !checked.has(itemId(k)));
  for (let i = 0; i < resting.length; i += FACTS_CHUNK) await check(await readLive(resting.slice(i, i + FACTS_CHUNK)));

  // I1: open items of tracked repos with no row, by one anti-join per chunk; each chunk's rows are created before the next read.
  for (let round = 0; round < I1_ROUNDS; round++) {
    const missing = await d.openItemsWithoutRow(db, I1_CHUNK);
    if (!missing.length) break;
    await d.ensureItemRows(db, missing, now);
    for (const m of missing) report.violations.push({ item: m.item, invariant: "I1", detail: "an open item of a tracked repo had no row; created idle" });
    if (missing.length < I1_CHUNK) break;
  }
  return report;
}

/** The key of the read a facts load leaves for a stored review without its id (FactsDeps.readLater), then the item's id. */
const REVIEW_IDS = "review-ids:";

/** Rows the I1 check creates per read, and reads per sweep: the rest are created by the next sweep. */
const I1_CHUNK = 500;
const I1_ROUNDS = 20;

async function* pages(db: Db, d: SweepDeps, states: readonly State[], start?: ItemKey): AsyncGenerator<ItemKey[]> {
  let after: ItemKey | undefined = start;
  for (;;) {
    const page = await d.itemsInStates(db, states, { after, limit: FACTS_CHUNK });
    if (!page.length) return;
    yield page;
    if (page.length < FACTS_CHUNK) return;
    after = page[page.length - 1];
  }
}

/** A row to check with what is live on it: its live tasks, open question and the live runs of each task. */
type Checked = {
  row: ItemRow; tasks: Task[]; question: Question | undefined; runs: ReadonlyMap<number, number>;
  /** Whether the merge call the row started was live, when it was read with the row; undefined: not read. */
  mergeInFlight?: boolean | undefined;
};
/**
 * What a page of re-runs read before them: its facts load (null: none), its rows with what is live on them
 * and the merge calls those rows started. `perItem`: no row was read with the page (no load, or a read that failed); each item's
 * row is read for it alone. `later`: the reads the load left for after the steps.
 */
type PageRead = {
  load: { facts: Map<string, Facts>; pre: Preload } | null; perItem: boolean;
  rows: Map<string, ItemRow>; tasks: Map<string, Task[]>; questions: Map<string, Question>; runs: ReadonlyMap<number, number>;
  merge: ReadonlyMap<string, boolean>; later: ReadonlyMap<string, () => Promise<unknown>>;
};
/** The rows of `items` in `read`, with what is live on them; those without a row are left out. */
function checkedOf(items: readonly ItemKey[], read: Pick<PageRead, "rows" | "tasks" | "questions" | "runs"> & { merge?: ReadonlyMap<string, boolean> }): Checked[] {
  return items.flatMap((item) => {
    const id = itemId(item);
    const row = read.rows.get(id);
    return row ? [{ row, tasks: read.tasks.get(id) ?? [], question: read.questions.get(id), runs: read.runs, mergeInFlight: row.mergeStarted ? read.merge?.get(id) : undefined }] : [];
  });
}

const isLive = (t: Task) => t.state === "queued" || t.state === "running";

/**
 * I3 for a wait on the default branch's failures (ci `main:<repo>` with `main`): it names the failing checks it waits on, and
 * the red-main PR never waits on them, since its CI fix is what ends them. Null when the wait is none of these.
 */
export function mainWaitViolation(wait: Wait | null, redMainPr: boolean): string | null {
  if (wait?.kind !== "ci" || !wait.detail.main) return null;
  if (redMainPr) return `the red-main PR waits for the default branch's failures (${wait.ref}) instead of fixing them`;
  if (!wait.detail.main.checks.length) return `wait ${wait.ref} names no failing check of the default branch`;
  return null;
}

/**
 * I1–I5 and I10 for one row and what is live on it. Pure. I2–I5 are checked on open rows only: a post-merge review's claimed
 * run on a `merged` row is no violation (SWEPT_STATES). `mergeInFlight` is `mergeCallLive` (src/merge/adapter.ts) of the
 * row's `mergeStarted`, never the column alone: a row left working by a lost merge call is an I2 violation. `pendingEnd` holds
 * the running tasks whose newest run ended within STRANDED_GRACE_MS: a row working only for such tasks is no violation (their
 * own end may still apply, or a later sweep corrects them with `task-stranded`). A row working for a task left running past the
 * grace, which the sweep tried and failed to correct, or for no running task at all, is one.
 */
export function invariants(row: ItemRow, live: { tasks: Task[]; claimedRuns: number; pendingEnd: ReadonlySet<number>; mergeInFlight: boolean; questions: Question[] }): Violation[] {
  const out: Violation[] = [];
  const add = (invariant: Violation["invariant"], detail: string) => out.push({ item: row.item, invariant, detail });
  const tasks = live.tasks.filter(isLive);
  const pushing = tasks.filter((t) => t.pushes);
  if (!STATES.includes(row.state)) add("I1", `unknown state ${String(row.state)}`);
  if (pushing.length > 1) add("I10", `${pushing.length} live pushing tasks (${pushing.map((t) => t.id).join(", ")})`);
  if (TERMINAL_STATES.includes(row.state)) return out;

  // I2: working exactly while a claimed run or a merge call in flight decides it (next() check 4).
  const p = pushing[0];
  const runningReadOnly = tasks.some((t) => !t.pushes && t.state === "running");
  const runs = p ? p.state === "running" : runningReadOnly;
  const running = tasks.filter((t) => t.state === "running");
  const endPending = running.length > 0 && running.every((t) => live.pendingEnd.has(t.id));
  if (row.state === "working" && !(live.claimedRuns > 0 || live.mergeInFlight || endPending)) add("I2", "working with no claimed run and no merge call in flight");
  if (row.state === "waiting" && live.mergeInFlight) add("I2", "waiting while a merge call is in flight");
  if (row.state === "waiting" && runs && live.claimedRuns > 0) add("I2", `waiting while task ${p?.id ?? tasks.find((t) => t.state === "running")?.id} runs`);

  // I3: waiting exactly with one wait of the 10 kinds, with its ref and since; a time only on a backoff or a limit (I7).
  const w = row.wait;
  if ((row.state === "waiting") !== (w !== null)) add("I3", row.state === "waiting" ? "waiting with no wait" : `a wait (${w?.kind}) in state ${row.state}`);
  if (w) {
    if (!WAIT_KINDS.includes(w.kind)) add("I3", `unknown wait kind ${String(w.kind)}`);
    if (!w.ref || !w.since) add("I3", `wait ${w.kind} without its ref or since`);
    const until = (w as { until?: string }).until;
    const timed = w.kind === "backoff" || (w.kind === "paused" && w.detail.by === "limit");
    if (timed && !until) add("I3", `wait ${w.kind} without its time`);
    if (!timed && until) add("I3", `wait ${w.kind} carries a time`);
    const main = mainWaitViolation(w, row.redMain !== null);
    if (main) add("I3", main);
  }

  // I4: asking exactly with one open question. A proposal (the router's reading of an unclear message) is an offer beside the
  // workflow, open in any state but parked, merged or closed, so it counts for neither. While a pushing task a person asked for
  // is live, the item works or waits beside its one open question (src/item/next.ts besideQuestion).
  const open = live.questions.filter((q) => q.state === "open" && !proposalOf(q));
  const beside = (row.state === "working" || row.state === "waiting") && open.length === 1 && pushing.some(askedByPerson);
  if (row.state === "asking" && open.length !== 1) add("I4", `asking with ${open.length} open questions`);
  if (row.state !== "asking" && open.length && !beside) add("I4", `question ${open.map((q) => q.id).join(", ")} open in state ${row.state}`);

  // I5: parked exactly with its kind, by whom and when; idle with no goal, no task and no question.
  if ((row.state === "parked") !== (row.parked !== null)) add("I5", row.state === "parked" ? "parked with no kind" : `parked data in state ${row.state}`);
  if (row.parked && (!row.parked.by || !row.parked.at)) add("I5", "parked without by whom or when");
  if (row.state === "idle") {
    if (row.goal !== null) add("I5", `idle with goal ${row.goal}`);
    if (tasks.length) add("I5", `idle with live task ${tasks.map((t) => t.id).join(", ")}`);
  }
  return out;
}
