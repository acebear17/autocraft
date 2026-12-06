// The sweep (design 2.6): every 10 minutes re-run the reducer for every item that is not idle, parked or terminal, apply the
// end or reopening the mirror shows for a row in any state, end the try of a task left running with no run, and check
// invariants I1–I5. A sweep that changes an item's state counts in health as a missed event. T1.3. The re-runs work in slices:
// a sweep whose job used its time slice stops after the item it is on and returns where it stopped, and the next sweep goes on
// from there.
import type { Db } from "../db/index.ts";
import { STATES, SWEPT_STATES, TERMINAL_STATES, WAIT_KINDS, itemId, proposalOf } from "./contract.ts";
import type { ItemEvent, ItemKey, ItemRow, State, Wait, WaitKind } from "./contract.ts";
import type { Task } from "../task/contract.ts";
import type { Question } from "./contract.ts";
import * as itemData from "../data/item/index.ts";
import * as taskData from "../data/task/index.ts";
import { mergeCallLive } from "../merge/adapter.ts";
import { recheckItem, reduceItem, stateOf } from "./reduce.ts";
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
 * `checked` counts the items re-run in this sweep (with those an interrupted run of it re-ran before). `startedAfter` is the item
 * after which this sweep's re-runs began (null when they started at the first item). `resumeAfter` is the last item re-run when
 * the sweep stopped at its time slice, the start of the next sweep's re-runs; null when the re-runs reached the last item.
 * `checkedRefs` holds every item whose invariants or mirror-diff step this sweep ran.
 */
export type SweepReport = {
  checked: number;
  corrected: { item: ItemKey; waitKind: WaitKind | null }[];
  violations: Violation[];
  startedAfter: ItemKey | null;
  resumeAfter: ItemKey | null;
  checkedRefs: Set<string>;
};
/**
 * How far a sweep's re-runs got: the last item re-run (in repo, number order) and the report until then. `start` is the item after
 * which this sweep's re-runs began (null: at the first item).
 */
export type SweepCursor = { after: ItemKey; start: ItemKey | null; checked: number; corrected: SweepReport["corrected"] };
/**
 * A sweep's slice: `timeUp` is asked before each re-run after the first (StepContext.timeUp), so every sweep re-runs at least
 * one item; `after` is the previous sweep's `resumeAfter`, the item after which the re-runs start.
 * `from`: the cursor an interrupted run of the same sweep saved; its re-runs go on after it. `save` is called with the cursor every
 * CURSOR_EVERY re-runs, so a runner restart costs at most that many again.
 */
export type SweepOptions = {
  timeUp?: () => Promise<boolean>; after?: ItemKey | null;
  from?: SweepCursor | null; save?: (c: SweepCursor) => Promise<void>;
};

/** Re-runs between two saves of the cursor: about half a minute of a sweep on a large instance. */
export const CURSOR_EVERY = 25;

const PAGE = 200;

/** What the sweep reads and runs; each absent entry is the real one. */
export type SweepDeps = {
  itemsInStates: typeof itemData.itemsInStates;
  loadItemRow: typeof itemData.loadItemRow;
  loadItemRows: typeof itemData.loadItemRows;
  ensureItemRows: typeof itemData.ensureItemRows;
  openQuestionsOf: typeof itemData.openQuestionsOf;
  liveTasksMany: typeof taskData.liveTasksMany;
  liveRuns: typeof taskData.liveRuns;
  recheckItem: (db: Db, item: ItemKey, at: string) => ReturnType<typeof recheckItem>;
  mergeCallLive: typeof mergeCallLive;
  /** Lifts the merge breakers left by post-merge reviews, which no longer pause merges (src/item/merge-breaker.ts). */
  liftPostMergeTrips: (db: Db) => Promise<string[]>;
  /** Open mirror items of tracked repos with no row (I1), at most `limit`. */
  openItemsWithoutRow: typeof itemData.openItemsWithoutRow;
  /** Idle and parked rows with a live task or an open question: the only ones of them whose invariants the schema does not hold. */
  restingRowsWithWork: typeof itemData.restingRowsWithWork;
  rowsOffMirror: typeof itemData.rowsOffMirror;
  /** Running tasks with no open run whose newest run ended before a time, or that have none. */
  strandedTasks: typeof taskData.strandedTasks;
  reduceItem: (db: Db, event: ItemEvent) => ReturnType<typeof reduceItem>;
};

export const SWEEP_DEPS: SweepDeps = {
  itemsInStates: itemData.itemsInStates, loadItemRow: itemData.loadItemRow, loadItemRows: itemData.loadItemRows,
  ensureItemRows: itemData.ensureItemRows, openQuestionsOf: itemData.openQuestionsOf,
  liveTasksMany: taskData.liveTasksMany, liveRuns: taskData.liveRuns,
  recheckItem: (db, item, at) => recheckItem(db, item, at, "sweep"),
  mergeCallLive, openItemsWithoutRow: itemData.openItemsWithoutRow, restingRowsWithWork: itemData.restingRowsWithWork, liftPostMergeTrips: (db) => liftPostMergeTrips(db), rowsOffMirror: itemData.rowsOffMirror,
  strandedTasks: taskData.strandedTasks,
  reduceItem: (db, event) => reduceItem(db, event),
};

/**
 * Applies the end or reopening the mirror shows for a row it contradicts, in any state, and ends the try of every task left
 * running with no open run for STRANDED_GRACE_MS (`task-stranded`: the retry rule queues its next try or ends the task, a
 * correction), then re-runs every working, waiting and asking item after `o.after` (a state or wait either changes is a missed
 * event, `corrected`) until `o.timeUp`, then checks I1–I5 and I10 on every open row that can break one (the working, waiting and
 * asking rows this sweep re-ran, since a row it did not reach would show a missed event as a fault; every idle or parked one with
 * a live task or an open question). If the rows after `o.after` are gone, the re-runs start again at the first item. An open
 * mirror item with no row gets one (state idle) and is reported under I1.
 */
export async function sweep(db: Db, now: string, deps?: Partial<SweepDeps>, o: SweepOptions = {}): Promise<SweepReport> {
  const d = deps ? { ...SWEEP_DEPS, ...deps } : SWEEP_DEPS;
  const checkedRefs = new Set<string>();
  const report: SweepReport = { checked: o.from?.checked ?? 0, corrected: [...o.from?.corrected ?? []], violations: [], startedAfter: null, resumeAfter: null, checkedRefs };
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
      checkedRefs.add(itemId(r.item));
      if (done.after !== r.state) report.corrected.push({ item: r.item, waitKind: null });
    } catch (e) {
      failed(r.item, `the ${event.kind} event the mirror shows`, e);
    }
  }

  // Tasks running with no open run, whose end the reducer never applied: no executor will end them, and their items stay working
  // with nothing behind them (I2). Each try ends on the runner layer, so the item shows the next try's wait or its run. One that
  // fails is left to the next sweep, and its row is reported under I2 meanwhile.
  for (const s of await d.strandedTasks(db, new Date(Date.parse(now) - STRANDED_GRACE_MS).toISOString())) {
    try {
      const done = await d.reduceItem(db, { item: s.item, at: now, kind: "task-stranded", taskId: s.taskId, runId: s.runId });
      if (done.changed) report.corrected.push({ item: s.item, waitKind: null });
    } catch (e) {
      console.error(`sweep: task ${s.taskId} on ${itemId(s.item)}, running with no run, not corrected: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // Each re-run may read GitHub and git before its transaction: the job's time slice ends the re-runs, and the next sweep starts
  // after the last one re-run here. The re-runs take most of a sweep's time: a runner restart (a deploy) between two saves of the
  // cursor repeats only the re-runs since the last.
  let last: ItemKey | null = null;
  let unsaved = 0;
  // The items after the resume point may have left the swept states since: a resumed pass that finds none starts again at the
  // first item, so every sweep re-runs at least one. A sweep an interrupted run saved goes on after its cursor, from its start.
  let from: ItemKey | undefined = o.from ? o.from.start ?? undefined : o.after ?? undefined;
  const rechecked = new Set<string>();
  const rerunFrom = async (start: ItemKey | undefined): Promise<void> => {
    for await (const page of pages(db, d, SWEPT_STATES, start)) {
      for (const item of page) {
        if (last && o.timeUp && await o.timeUp()) { report.resumeAfter = last; return; }
        try {
          const before = await d.loadItemRow(db, item);
          if (before) {
            report.checked++;
            last = item;
            rechecked.add(itemId(item));
            checkedRefs.add(itemId(item));
            const r = await d.recheckItem(db, item, now);
            const wait = stateOf(r.next, before).wait;
            if (r.after !== before.state || (before.state === "waiting" && (wait?.kind !== before.wait?.kind || wait?.ref !== before.wait?.ref))) {
              report.corrected.push({ item, waitKind: before.wait?.kind ?? null });
            }
          }
        } catch (e) {
          failed(item, "the re-run", e);
        }
        if (o.save && ++unsaved >= CURSOR_EVERY) {
          unsaved = 0;
          await o.save({ after: item, start: from ?? null, checked: report.checked, corrected: report.corrected });
        }
      }
    }
  };
  await rerunFrom(o.from?.after ?? from);
  if (from && !report.checked) { from = undefined; await rerunFrom(from); }
  report.startedAfter = from ?? null;

  const runsByTask = new Map<number, number>();
  for (const run of await d.liveRuns(db)) runsByTask.set(run.taskId, (runsByTask.get(run.taskId) ?? 0) + 1);
  // Working, waiting and asking rows in pages; of the idle and parked rows only those with a live task or an open question: the
  // schema's checks hold every other invariant of a resting row (no wait, no goal when idle, its parked fields), so the
  // others cannot break one.
  const checks = async function* (): AsyncGenerator<ItemKey[]> {
    // The rows this sweep re-ran (from `from` up to `resumeAfter`): the others wait for the sweep that reaches them, which
    // re-runs them first, so a missed event on one is corrected there, not reported as a fault.
    const stopAt = report.resumeAfter ? itemId(report.resumeAfter) : null;
    // Up to the cursor an interrupted run of this sweep saved, the rows were re-run by that run.
    let earlier = !!o.from;
    swept: for await (const page of pages(db, d, SWEPT_STATES, from)) {
      const inSlice = stopAt ? page.filter((item) => {
        const before = earlier;
        if (o.from && itemId(item) === itemId(o.from.after)) earlier = false;
        return before || rechecked.has(itemId(item));
      }) : page;
      if (inSlice.length) yield inSlice;
      if (stopAt && page.some((item) => itemId(item) === stopAt)) break swept;
    }
    const resting = await d.restingRowsWithWork(db);
    for (let i = 0; i < resting.length; i += PAGE) yield resting.slice(i, i + PAGE);
  };
  for await (const page of checks()) {
    const [rows, tasks, questions] = await db.together(() => Promise.all([
      d.loadItemRows(db, page),
      d.liveTasksMany(db, page),
      d.openQuestionsOf(db, page),
    ]));
    for (const item of page) {
      checkedRefs.add(itemId(item));
      const row = rows.get(itemId(item));
      if (!row) continue;
      const live = tasks.get(itemId(item)) ?? [];
      const q = questions.get(itemId(item));
      const mergeInFlight = row.mergeStarted ? await d.mergeCallLive(db, row.mergeStarted) : false;
      const claimedRuns = live.reduce((n, t) => n + (runsByTask.get(t.id) ?? 0), 0);
      report.violations.push(...invariants(row, { tasks: live, claimedRuns, mergeInFlight, questions: q ? [q] : [] }));
    }
  }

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

/** Order of items in `itemsInStates`: repo bytewise, then number ascending. */
const cmpItem = (a: ItemKey, b: ItemKey): number => (a.repo < b.repo ? -1 : a.repo > b.repo ? 1 : a.number - b.number);

/** Parses `repo#number` from a stored violation ref; null when unreadable. */
function parseItemRef(ref: string): ItemKey | null {
  const i = ref.lastIndexOf("#");
  if (i <= 0) return null;
  const n = Number(ref.slice(i + 1));
  return Number.isInteger(n) ? { repo: ref.slice(0, i), number: n } : null;
}

/** Whether `item` falls inside the swept slice `(after, through]` (null after = from the start; null through = to the end). */
function inSlice(item: ItemKey, after: ItemKey | null, through: ItemKey | null): boolean {
  if (after && cmpItem(item, after) <= 0) return false;
  if (through && cmpItem(item, through) > 0) return false;
  return true;
}

/**
 * Combines the latest sweep's violations with the previous sweep mark's: a partial sweep checks invariants only on its slice
 * (`startedAfter`..`resumeAfter`), so earlier faults on items outside that slice stay in health until a later sweep covers them.
 * I1 (a missing row) is fixed on the sweep that reports it and is never carried over; any item checked in this sweep (including
 * resting rows with work and mirror diffs) or inside its slice is replaced by this sweep's result.
 */
export function mergeSweepViolations(
  prev: readonly { ref: string; invariant: string; detail: string }[],
  r: Pick<SweepReport, "violations" | "startedAfter" | "resumeAfter" | "checkedRefs">,
): { ref: string; invariant: string; detail: string }[] {
  const current = r.violations.map((v) => ({ ref: itemId(v.item), invariant: v.invariant, detail: v.detail }));
  if (!prev.length || (!r.startedAfter && !r.resumeAfter)) return current;
  const covered = new Set<string>([...r.checkedRefs, ...current.map((v) => v.ref)]);
  const carried = prev.filter((v) => {
    if (v.invariant === "I1" || covered.has(v.ref)) return false;
    const key = parseItemRef(v.ref);
    return key !== null && !inSlice(key, r.startedAfter, r.resumeAfter);
  });
  return [...carried, ...current];
}

/** Rows the I1 check creates per read, and reads per sweep: the rest are created by the next sweep. */
const I1_CHUNK = 500;
const I1_ROUNDS = 20;

async function* pages(db: Db, d: SweepDeps, states: readonly State[], start?: ItemKey): AsyncGenerator<ItemKey[]> {
  let after: ItemKey | undefined = start;
  for (;;) {
    const page = await d.itemsInStates(db, states, { after, limit: PAGE });
    if (!page.length) return;
    yield page;
    if (page.length < PAGE) return;
    after = page[page.length - 1];
  }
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
 * row's `mergeStarted`, never the column alone: a row left working by a lost merge call is an I2 violation. A row working only
 * for a task left running with no run is one only when the sweep could not correct it (`task-stranded`, before the checks).
 */
export function invariants(row: ItemRow, live: { tasks: Task[]; claimedRuns: number; mergeInFlight: boolean; questions: Question[] }): Violation[] {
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
  if (row.state === "working" && !(live.claimedRuns > 0 || live.mergeInFlight)) add("I2", "working with no claimed run and no merge call in flight");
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
  // workflow, open in any state but parked, merged or closed, so it counts for neither.
  const open = live.questions.filter((q) => q.state === "open" && !proposalOf(q));
  if (row.state === "asking" && open.length !== 1) add("I4", `asking with ${open.length} open questions`);
  if (row.state !== "asking" && open.length) add("I4", `question ${open.map((q) => q.id).join(", ")} open in state ${row.state}`);

  // I5: parked exactly with its kind, by whom and when; idle with no goal, no task and no question.
  if ((row.state === "parked") !== (row.parked !== null)) add("I5", row.state === "parked" ? "parked with no kind" : `parked data in state ${row.state}`);
  if (row.parked && (!row.parked.by || !row.parked.at)) add("I5", "parked without by whom or when");
  if (row.state === "idle") {
    if (row.goal !== null) add("I5", `idle with goal ${row.goal}`);
    if (tasks.length) add("I5", `idle with live task ${tasks.map((t) => t.id).join(", ")}`);
  }
  return out;
}
