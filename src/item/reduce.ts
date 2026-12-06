// The reducer (design 2.6): for one item, in one transaction, lock the row, load its facts, apply the event, call next(),
// write the state, the event line and the effects. Idempotent. T1.3.
import type { Db } from "../db/index.ts";
import { AUTO_RULE, itemId, proposalOf, startedByPerson, triesKey, WEIGHT_AUTO, WEIGHT_DEFAULT } from "./contract.ts";
import { t } from "../i18n/index.ts";
import type { Ask, Carry, Cause, DroppedWork, Event, EventKind, Facts, ItemEvent, ItemKey, ItemKind, ItemRow, Next, Part, Question, RecheckEvent, Reduced, State, Tries, UpdateFirst, Via, Wait } from "./contract.ts";
import { askedBy, DIFF_UNREAD_MAX, HARNESS_KINDS, INFRA_LAYERS, isIssueReview, WORK_TRIES_MAX, type CannotBlock, type FailedEnd, type FaultEnd, type InfraEnd, type RetryDecision, type RunEnd, type StoppedEnd, type Task, type TaskResult, type TaskSpec, type TaskState, type TaskTrigger, type UnreadEnd } from "../task/contract.ts";
import type { Effect } from "../effects/contract.ts";
import * as itemData from "../data/item/index.ts";
import * as taskData from "../data/task/index.ts";
import { loadItems } from "../data/mirror/index.ts";
import { loadTrackedRepos } from "../data/control/index.ts";
import { loadCars, releaseEjection } from "../data/merge/index.ts";
import { carFixesByIds, pruneCarFixes, resolutionBranches } from "../data/landing/index.ts";
import { droppedPushes, headAccepted, loadFacts, prefetchReads, prefetchSensitive, readPins, reviewStartsUnder } from "./facts.ts";
import { afterUpdateDropped, afterUpdateHeld, causeHolds, failedTwiceAsk, next } from "./next.ts";
import { answersQuestion, applyCommands, holdsOf, linkedOf, recommendedImplement, reviewedOf, withInstructions } from "../commands/apply.ts";
import { answer, ask, goneWhy, sameQuestion, withdraw } from "./questions.ts";
import { resetTries, retryRule } from "../task/retry.ts";
import { enqueue } from "../effects/outbox.ts";
import { assignmentEffect } from "../effects/assignment.ts";
import { onMainCi } from "./red-main.ts";
import { dismissMessage, reviewersOf } from "../task/takeover-text.ts";
import { ruleTakesUp } from "../runner/core-route.ts";
import { followUpEffects, postMergeEffects, postMergeReviewDue } from "../effects/followups.ts";
import { endItemSessions, stopTasks } from "../task/stop.ts";
import { steerKeptReviews } from "../task/review/steer.ts";
import { noteStep } from "./step-stats.ts";
import { actorOf, emit, eventKeyOf, eventLine, isItemEvent, LINE_KINDS, recheckLine } from "./events.ts";
import { itemDomain } from "../db/domains.ts";
import { section } from "../loop-sections.ts";

// ---- seams ----------------------------------------------------------------------------------------------------------------

/**
 * Everything the reducer reads and writes, so a test or the simulator can run it over fakes. Each absent entry is the real
 * one; every call runs inside the reducer's write transaction.
 */
export type ReduceDeps = {
  lockItemRow: typeof itemData.lockItemRow;
  ensureItemRow: typeof itemData.ensureItemRow;
  writeItemRow: typeof itemData.writeItemRow;
  itemsWaitingOn: typeof itemData.itemsWaitingOn;
  /** Items in the given states, of one repo: a default-branch move re-checks the repo's open questions. */
  itemsInStates: typeof itemData.itemsInStates;
  /** Items with an open question of one kind: new code re-checks failed-twice questions, whose own-fault tries it releases. */
  itemsWithOpenQuestion: typeof itemData.itemsWithOpenQuestion;
  waitsDue: typeof itemData.waitsDue;
  eventApplied: typeof itemData.eventApplied;
  insertEventLine: typeof itemData.insertEventLine;
  insertTask: typeof taskData.insertTask;
  loadTask: typeof taskData.loadTask;
  loadRun: typeof taskData.loadRun;
  /** For a run's end and the sweep's correction: the task's newest run, which alone may end its try. */
  newestRunOf: typeof taskData.newestRunOf;
  /** For a run's end: the task's progress stops before it (whether one went on, and one its next run goes on from). */
  taskStops: typeof taskData.taskStops;
  moveTask: typeof taskData.moveTask;
  insertRun: typeof taskData.insertRun;
  /** The mirror's kind of an item the core has no row for yet; null when the mirror does not have it. */
  itemKindOf: (db: Db, item: ItemKey) => Promise<ItemKind | null>;
  loadFacts: typeof loadFacts;
  /** Whether a head is the row's accepted head or reached from it by AutoCraft's own pushes (I8). */
  headAccepted: typeof headAccepted;
  /** For someone else's push: the heads of our own pushes it dropped, when the branch went back under the accepted head. */
  droppedPushes: typeof droppedPushes;
  /** For someone else's push: which start heads of the running reviews the new head holds (git), so those reviews go on; called outside the transaction. */
  reviewStartsUnder: typeof reviewStartsUnder;
  /** The branches that hold the PR's conflict resolutions for a batch (src/data/landing). */
  resolutionBranches: typeof resolutionBranches;
  /** The PR's car fixes that car `car` (the one that landed it; null: none) was built with; its car_fixes rows are dropped: it ended. */
  carFixesEnded: (db: Db, item: ItemKey, car: number | null) => Promise<{ car: number; tip: string; commit: string }[]>;
  next: typeof next;
  applyCommands: typeof applyCommands;
  answer: typeof answer;
  ask: typeof ask;
  withdraw: typeof withdraw;
  retryRule: typeof retryRule;
  enqueue: typeof enqueue;
  onMainCi: typeof onMainCi;
  followUpEffects: typeof followUpEffects;
  postMergeReviewDue: typeof postMergeReviewDue;
  emit: typeof emit;
  /** Sets aside the failed batch a PR failed alone in, when it still holds the head (Intent.release). */
  /** Sets aside the train's ejection of the PR at its head (Intent.release), when no batch-era batch holds it. */
  releaseEjection: typeof releaseEjection;
  /** Ends what the tasks this step cancelled hold outside their rows: calls, a read-only session, gate build tasks; of tasks it ended done, their gate build tasks (src/task/stop.ts). */
  stopTasks: typeof stopTasks;
  /** Ends the sessions and workspaces of an item that stopped (parked, merged, closed). */
  endItemSessions: typeof endItemSessions;
  /** For someone else's push that kept running reviews (Intent.steer): steers their live calls to the new head; called after the commit. */
  steerReviews: typeof steerKeptReviews;
  /** An item's autorepin pins from GitHub, for the registered poll; called outside the transaction. */
  readPins: typeof readPins;
  /** A rule-approved PR head's sensitive-content reasons from GitHub into the loader's cache, before the transaction. */
  prefetchSensitive: typeof prefetchSensitive;
  /** An open PR's failed head logs and unseen workflow diffs from GitHub and git into the loader's caches, before the transaction. */
  prefetchReads: typeof prefetchReads;
  /** The tracked repos' names, which a command's autorepin target is read against. */
  trackedRepos: (db: Db) => Promise<string[]>;
};

async function carFixesEnded(db: Db, item: ItemKey, car: number | null): Promise<{ car: number; tip: string; commit: string }[]> {
  const ids = car !== null ? (await loadCars(db, [car])).get(car)?.carFixes ?? [] : [];
  const fixes = (await carFixesByIds(db, ids)).filter((f) => f.number === item.number);
  await pruneCarFixes(db, item);
  return fixes.map((f) => ({ car: f.car, tip: f.tip, commit: f.commit }));
}

async function mirrorKind(db: Db, item: ItemKey): Promise<ItemKind | null> {
  const row = (await loadItems(db, [item], "ref")).get(itemId(item));
  return row?.kind === "pr" || row?.kind === "issue" ? row.kind : null;
}

export const REDUCE_DEPS: ReduceDeps = {
  lockItemRow: itemData.lockItemRow, ensureItemRow: itemData.ensureItemRow, writeItemRow: itemData.writeItemRow,
  itemsWaitingOn: itemData.itemsWaitingOn, itemsInStates: itemData.itemsInStates, itemsWithOpenQuestion: itemData.itemsWithOpenQuestion, waitsDue: itemData.waitsDue, eventApplied: itemData.eventApplied,
  insertEventLine: itemData.insertEventLine, insertTask: taskData.insertTask,
  loadTask: taskData.loadTask, loadRun: taskData.loadRun, newestRunOf: taskData.newestRunOf, taskStops: taskData.taskStops, moveTask: taskData.moveTask, insertRun: taskData.insertRun,
  itemKindOf: mirrorKind,
  loadFacts, headAccepted, droppedPushes, reviewStartsUnder, resolutionBranches, carFixesEnded, next, applyCommands, answer, ask, withdraw, retryRule, enqueue, onMainCi, followUpEffects, postMergeReviewDue,
  // Through a wrapper: events.ts imports this module, so its binding is read at call time.
  emit: (db, ...events) => emit(db, ...events),
  releaseEjection, readPins, prefetchSensitive, prefetchReads,
  trackedRepos: async (db) => [...(await loadTrackedRepos(db)).keys()],
  // Through wrappers: src/task/stop.ts sits in an import cycle with this module's importers.
  stopTasks: (db, ids, at) => stopTasks(db, ids, at),
  endItemSessions: (db, item, at, why) => endItemSessions(db, item, at, why),
  steerReviews: (db, item, taskIds, head) => steerKeptReviews(db, item, taskIds, head),
};

const depsOf = (d?: Partial<ReduceDeps>): ReduceDeps => (d ? { ...REDUCE_DEPS, ...d } : REDUCE_DEPS);

// ---- entry points ---------------------------------------------------------------------------------------------------------

/**
 * Applies one event: an item event to its item, a re-check event to every item waiting on one of its keys. `after` is the
 * previous time-due call's time, so infra waits come due at each hourly mark (`waitsDue`).
 */
export async function reduce(db: Db, event: Event, o?: { after?: string; deps?: Partial<ReduceDeps> }): Promise<Reduced[]> {
  const d = depsOf(o?.deps);
  if (isItemEvent(event)) return [await reduceItem(db, event, d)];
  return await recheck(db, event, d, o?.after);
}

async function recheck(db: Db, event: RecheckEvent, d: ReduceDeps, after?: string): Promise<Reduced[]> {
  const redMainPr = event.kind === "main-ci" ? await db.write(() => d.onMainCi(db, event.repo, event.head, event.red, event.failing, event.at)) : null;
  const items = event.kind === "time-due" ? await d.waitsDue(db, event.at, { after }) : event.keys.length ? await d.itemsWaitingOn(db, event.keys) : [];
  // A question's cause can read the default branch: the failed-twice question of an ejection's CI fix on the car's base gives way
  // once the branch moves past that base (the ejection's `onMain`), and failures can be the default branch's. Questions carry no
  // re-check key, so each default-branch head re-runs the repo's.
  if (event.kind === "main-ci" || event.kind === "main-moved") items.push(...(await d.itemsInStates(db, ["asking"], { repo: event.repo })));
  if (redMainPr) items.push(redMainPr);
  // New code released AutoCraft's own faults (src/runner/core-health.ts releaseFaults): it may have fixed what failed on any
  // layer, so every infra wait is re-checked (queuedHold tries again at once), a failed-twice question whose tries were
  // own faults loses its cause, so the step is tried again under the new code, and a cannot question is read by the new
  // code's rules (a rule it no longer asks withdraws it).
  if (event.kind === "health-changed" && event.layer === "harness" && event.healthy) {
    items.push(...(await d.itemsWaitingOn(db, INFRA_LAYERS.map((ref) => ({ kind: "infra" as const, ref })))));
    items.push(...(await d.itemsWithOpenQuestion(db, "failed-twice")));
    items.push(...(await d.itemsWithOpenQuestion(db, "cannot")));
  }
  // A layer whose check passes again ends the infra-repeats questions on it: the task gets one more try.
  if (event.kind === "health-changed" && event.recovered) items.push(...(await d.itemsWithOpenQuestion(db, "cannot")));
  const seen = new Set<string>();
  const out: Reduced[] = [];
  for (const item of items) {
    const id = itemId(item);
    if (seen.has(id)) continue;
    seen.add(id);
    // The registered poll of an autorepin's upstream: GitHub is read here, before the step's write transaction.
    const pins = event.kind === "time-due" ? await d.readPins(db, item) : undefined;
    out.push(await step(db, item, event.at, null, event.kind, d, pins));
  }
  return out;
}

/**
 * Applies one item event to its item in one transaction. An event whose key was applied before changes nothing. With
 * `afterCommit: "background"` (a person's command, who waits for the answer) it returns once the transaction committed, and what
 * the commit queued (re-checks of other items, the step's late reads) runs after it (Db.settled).
 */
export async function reduceItem(db: Db, event: ItemEvent, deps?: Partial<ReduceDeps>, o?: { afterCommit?: "background" }): Promise<Reduced> {
  return await step(db, event.item, event.at, event, event.kind, depsOf(deps), undefined, true, o?.afterCommit);
}

/** Re-runs next() for one item with no new event (re-checks and the sweep). `event` names the re-check in the history line. */
export async function recheckItem(db: Db, item: ItemKey, at: string, cause: "recheck" | "sweep", o?: { event?: EventKind; deps?: Partial<ReduceDeps> }): Promise<Reduced> {
  return await step(db, item, at, null, cause === "sweep" ? "sweep" : (o?.event ?? "time-due"), depsOf(o?.deps));
}

// ---- the pure part --------------------------------------------------------------------------------------------------------

const LIVE: TaskState[] = ["queued", "running"];

/**
 * Item events that most often change nothing (a reading of what next() read already, a comment from someone the item does
 * not wait on): like a re-check, their step runs first on a read snapshot and takes the write lock only when it writes.
 */
const READ_FIRST: readonly EventKind[] = ["checks-changed", "mergeable-changed", "comment", "files-read", "review-submitted", "draft-changed", "base-changed", "description-changed", "links-changed"];

type TaskMove = { id: number; from: TaskState[]; patch: Parameters<typeof taskData.moveTask>[3] };

/** What an event does before next() runs: the row's new intent and the writes that go with it. */
export type Intent = {
  row: ItemRow;
  /** Tasks to insert (a person's do, ask, autorepin). */
  tasks: TaskSpec[];
  /** `all`: every live task except a post-merge review; else these task ids. */
  cancel: "all" | number[];
  moves: TaskMove[];
  /** Questions a task's end or a proposal opens (needs-decision, cannot, the router's reading); the first is asked. */
  asks: Ask[];
  /** The open question is withdrawn with this reason first: the proposal of a person who sent a newer message. */
  withdraws?: string;
  /**
   * A task's second failed try, as its failed-twice question (design 3.5); `own`: every try failed for AutoCraft's own fault. The
   * retry rule only records it; the reducer asks it after next() (step 3), except where next() routes the failure itself.
   */
  failedTwice?: { ask: Ask; own: boolean };
  effects: Effect[];
  /** The history line, when the event has one of its own (a command's confirmation). */
  line: string | null;
  /** The merge call returned merged, with this commit: the item is merged whatever the mirror says yet. */
  merged: string | null;
  /** The event was refused or read as nothing (an answer to a question that is not open, an ambiguous answer): it changes nothing. */
  refused: string | null;
  /**
   * The PR's ejection from car `batch` at `head` is set aside, so next() reads no ejection and the queue tests the PR again: its
   * ci-fix found the failure is not the PR's, or a person answered yes on that ci-fix's failed-twice question.
   */
  release: { batch: number; head: string; by: string; why: string } | null;
  /** Why the requests this intent takes out did not run, when the event alone does not say (a refused update). */
  dropWhy?: string;
  /** Someone else's push to `head` kept these running reviews: after the commit their calls are steered to it (ReduceDeps.steerReviews). */
  steer?: { taskIds: number[]; head: string };
};

/** What applyIntent reads beside the row: the facts before the event, and for a run's end its task and how the run ended. */
export type ApplyCtx = {
  facts: Facts | null;
  task?: Task | null;
  end?: RunEnd | null;
  /** For a run's end: the task's start head was accepted (I8). Absent: only when it is the row's accepted head itself. */
  startAccepted?: boolean;
  /**
   * For a run's end and a stranded task: the task's newest run (null: none). An end applies only to the newest run of a running
   * task, so an end sent late or again never moves a task the sweep corrected or a runner claimed since. Absent: not checked.
   */
  newest?: { id: number; open: boolean } | null;
  /** For a run's end: the task's progress stops before this run (src/data/task/stops.ts). Absent: none. */
  stops?: taskData.TaskStops | null;
  /** For an answer: the task its question's cause names (a failed-twice question's task). */
  causeTask?: Task | null;
  /**
   * For someone else's push: the heads of our own pushes the new head lies under (the accepted head among them), when the
   * branch went back under the accepted head (a force-push of a stale branch); null or absent otherwise.
   */
  dropped?: readonly string[] | null;
  /**
   * For someone else's push: the start heads of running reviews that the new head holds (a push on top of them, not a rewrite).
   * Such a review goes on at its own head, and the delta review next() starts once it ends covers the commits after it. Absent: none.
   */
  kept?: ReadonlySet<string>;
  /** For a command or an answer: the tracked repos, which an autorepin's target is read against (TaskTrigger.upstream). */
  tracked?: readonly string[];
  fns?: PureFns;
};

/** The pure functions of other modules applyIntent calls (the real ones unless a test passes its own). */
type PureFns = Pick<ReduceDeps, "applyCommands" | "retryRule">;

const blank = (row: ItemRow): Intent => ({ row, tasks: [], cancel: [], moves: [], asks: [], effects: [], line: null, merged: null, refused: null, release: null });

/** The intent an event changes on the row (commands, answers, outcomes, pushes), before next() runs. Pure. */
export function applyEvent(row: ItemRow, event: ItemEvent, ctx: ApplyCtx = { facts: null }): ItemRow {
  return applyIntent(row, event, ctx).row;
}

/** The longest note text a notice quotes. */
const NOTE_NOTICE_CHARS = 1000;

/** The row's new intent and the task, question and effect writes one event makes. Pure. */
export function applyIntent(row0: ItemRow, event: ItemEvent, ctx: ApplyCtx): Intent {
  const it = blank({ ...row0 });
  const row = it.row;
  const f = ctx.facts;
  const fns = ctx.fns ?? REDUCE_DEPS;
  const author = f?.github.author ?? null;
  // A conflict onto a car's base, or a car's CI fix, is about the train, not the PR's checks or mergeability: it stays until the head
  // moves or a merge starts.
  const clearable = () => { if (row.mergeRefused?.canClear && !row.mergeRefused.conflict && !row.mergeRefused.carFix) row.mergeRefused = null; };
  switch (event.kind) {
    case "opened": case "run-claimed": case "sweep": case "migrated": case "effect-failed": case "message":
      break;
    // A reading's reply goes back to the surface the message came from when that surface takes late replies (Discord), once per
    // message: only the first item's reply carries the target.
    case "reply": {
      const to = event.replyTo;
      if (to && (to.via === "discord" || to.via === "agent" || to.via === "dashboard")) {
        it.effects.push({
          item: event.item, as: null, key: `message-reply-to:${itemId(event.item)}:${event.to}`, kind: "reply", via: to.via, ref: to.ref, body: event.text,
          ...(to.items ? { items: to.items } : {}), ...(to.follow ? { follow: to.follow } : {}),
        });
      }
      break;
    }
    // A note goes to each person it names as a notice; nothing runs.
    case "note":
      for (const login of event.to) {
        const text = t("{login} wrote to you on {ref}: {text}", { login: event.by.login, ref: itemId(event.item), text: event.text.length > NOTE_NOTICE_CHARS ? `${event.text.slice(0, NOTE_NOTICE_CHARS)}…` : event.text });
        it.effects.push({ item: event.item, as: null, key: `note:${itemId(event.item)}:${event.key ?? event.at}:${login.toLowerCase()}`, kind: "notify", login, text });
      }
      break;
    // A refusal for a draft or another base clears once the PR is marked ready or retargeted.
    case "draft-changed": case "base-changed":
      clearable();
      break;
    case "description-changed":
      break;
    case "head-moved": {
      row.triesSince = event.at;
      if (row.mergeRefused && row.mergeRefused.head !== event.head) row.mergeRefused = null;
      if (row.mergeStarted && row.mergeStarted.head !== event.head) row.mergeStarted = null;
      // A carry is for the head GitHub refused the push at: at a new head the work goes on here, and is carried again if refused.
      if (row.carry && row.carry.head !== event.head) row.carry = null;
      if (!event.own) {
        if (row.authorAsk && event.pusher !== null && event.pusher === author && event.at > row.authorAsk.at) row.authorAsk = null;
        // Someone else's push: a pushing task works from a head that is gone, and a review of the old head says nothing of the new.
        // A running review whose head the new one holds goes on, though: a delta review covers the commits after it once it ends.
        const goesOn: Task[] = [];
        for (const t of liveList(f)) {
          if (t.headAtStart === event.head) continue;
          if (keptReview(f, t, ctx.kept)) goesOn.push(t);
          else if (t.pushes || (t.kind === "review" && t.scope !== "post-merge")) it.moves.push(cancelMove(t.id, event.at));
        }
        // The branch went back under our own pushes: the new head is accepted, as it was before them, and the parts those
        // pushes fixed are planned again. Otherwise the accepted head would stay ahead of a mirror that has synced already.
        const dropped = new Set(ctx.dropped ?? []);
        if (dropped.size && row.kind === "pr") {
          const from = row.acceptedHead;
          row.acceptedHead = event.head;
          const again = row.parts.filter((p) => p.state === "fixed" && p.fixedAt !== undefined && dropped.has(p.fixedAt)).map((p) => p.n);
          if (again.length) row.parts = row.parts.map((p) => (again.includes(p.n) ? { ...p, state: "planned", fixedAt: undefined } : p));
          it.line = `${event.pusher ?? "Someone"} pushed ${short(event.head)}, under our push ${short(from)}: the branch went back${again.length ? `; part${again.length > 1 ? "s" : ""} ${again.join(", ")} planned again` : ""}`;
        }
        if (goesOn.length) {
          // Its live calls are sent the new commits after the commit when steering can reach them (steerKeptReviews); otherwise, or
          // when the review ends with a finding or a question, the delta review of the commits follows it.
          it.steer = { taskIds: goesOn.map((t) => t.id), head: event.head };
          const which = goesOn.map((t) => `review task ${t.id} goes on at ${short(t.headAtStart)}`).join(", ");
          const many = goesOn.length > 1;
          const after = `${which}; its calls are sent the new commits where they can take them, and the commits are reviewed after ${many ? "them" : "it"} where ${many ? "they" : "it"} cannot`;
          // The branch going back sets a line of its own: the review's goes after it.
          it.line = it.line === null ? `${event.pusher ?? "Someone"} pushed ${short(event.head)}; ${after}` : `${it.line}; ${after}`;
        }
      }
      clearable();
      break;
    }
    case "checks-changed":
      clearable();
      break;
    case "mergeable-changed": case "review-submitted": {
      clearable();
      // A refusal only a person can clear (a required human review) goes when a reviewer approves or GitHub's mergeability
      // changes (design 6.2): next() offers the merge again, and the mechanics refuse once more if the rule still holds.
      const r = row.mergeRefused;
      const approval = event.kind === "mergeable-changed" || event.state.toUpperCase() === "APPROVED";
      if (r && !r.canClear && approval) row.mergeRefused = null;
      break;
    }
    case "comment":
      if (row.authorAsk && event.author === author && event.at > row.authorAsk.at) row.authorAsk = null;
      break;
    case "merged":
      row.mergeStarted = null;
      row.requests = [];
      break;
    case "closed":
      row.requests = [];
      break;
    case "carried": {
      // The carrying PR takes the work once; its requests run on this PR from its head, before any asked here. A start of the
      // automatic rule gives way to the moved work; a person's start here keeps its goal and approval.
      if (row.carriedFrom) break;
      const m = event.moved;
      // Work asked after an update that moved with it waits for that update here. Work whose update ran on the carried PR already
      // was kept there only while its head held the merge, and this PR starts at that head: it waits for nothing.
      const updates = new Set(m.requests.flatMap((s) => (s.trigger.update ? [s.trigger.update] : [])));
      const requests = m.requests.map(({ taskId: _, ...spec }): TaskSpec => {
        const { afterUpdate, ...trigger } = spec.trigger;
        return { ...spec, item: row.item, headAtStart: null, trigger: afterUpdate && !updates.has(afterUpdate) ? trigger : spec.trigger };
      });
      const first = m.updateFirst && m.updateFirst.why === undefined && updates.has(m.updateFirst.key) ? { key: m.updateFirst.key, by: m.updateFirst.by } : null;
      if (!startedByPerson(row)) {
        Object.assign(row, {
          goal: m.goal, fullReview: m.fullReview, afterReview: m.afterReview, started: m.started, approved: m.approved, acceptedHead: m.acceptedHead, seenHead: m.seenHead,
          weight: m.weight, weightAuto: m.weightAuto ?? false, weightGiven: m.weightGiven ?? false, parts: m.parts, updateFirst: first, droppedWork: m.droppedWork ?? null,
        });
      }
      Object.assign(row, { requests: [...requests, ...row.requests], triesSince: event.at });
      // Asks, author waits and author activity on this PR are the carried PR's author's, not AutoCraft's (facts.ts prAuthor); the
      // mark also keeps this PR from being carried in turn.
      row.carriedFrom = { item: event.from, author: event.author };
      it.line = `Carries ${itemId(event.from)} by ${event.author ?? "its author"}, whose commits it keeps; its work goes on here`;
      break;
    }
    case "carry-ended": {
      // The carry ended without a carrying PR: the refusal it stood for is asked or answered as it would have been without it.
      const c = row.carry;
      if (!c || c.head !== event.head || c.at !== event.since || c.off !== undefined) break;
      row.carry = { ...c, off: event.why };
      carryRefused(it, c, event.why);
      break;
    }
    case "carry-back": {
      // The carrying PR closed while this one stayed open: the work goes on here. This PR kept its own work through the carry
      // (the carry moved a copy), so the moved work comes back only when it has none any more, and never as a second line of it.
      // A carry a person stopped (a hold, backlog, release or close clears it) gets nothing back.
      const m = event.moved;
      const c = row.carry;
      if (!c || c.head !== event.head || c.at !== event.since || c.off !== undefined) break;
      if (row.kind !== "pr" || row.goal !== null || startedByPerson(row) || row.parked !== null || !startedByPerson(m)) break;
      const requests = m.requests.map(({ taskId: _, ...spec }): TaskSpec => ({ ...spec, item: row.item, headAtStart: null }));
      Object.assign(row, {
        goal: m.goal, fullReview: m.fullReview, afterReview: m.afterReview, started: m.started, approved: m.approved, acceptedHead: m.acceptedHead, seenHead: m.seenHead,
        weight: m.weight, weightAuto: m.weightAuto ?? false, weightGiven: m.weightGiven ?? false, parts: m.parts, updateFirst: null, requests: [...requests, ...row.requests], triesSince: event.at,
      });
      it.line = `${itemId(event.to)} was closed; the work goes on here`;
      break;
    }
    case "permissions-granted":
      // The push GitHub refused for the identity's permissions is tried again: its failed-twice or cannot-push question's
      // cause is gone (causeHolds counts tries and reads cannot-push from triesSince).
      row.triesSince = event.at;
      break;
    case "reopened":
      Object.assign(row, { goal: null, fullReview: false, afterReview: null, started: null, approved: null, authorAsk: null, requests: [], carry: null, mergeQueued: null, mergeStarted: null, mergeRefused: null, parked: null, updateFirst: null, triesSince: event.at });
      it.cancel = "all";
      break;
    case "auto-eligible": {
      // The automatic rule takes up only a PR some runner opted in for the repo can review now; otherwise it stays idle
      // (design 2.4, 10.4). Its head is the one the rule judged, so check 11's final review covers it, not a delta review.
      const head = headOf(f);
      if (row.kind === "pr" && head !== null && ruleTakesUp(f?.runner.review) && row.state === "idle" && row.goal === null && row.parked === null) {
        const by = { login: AUTO_RULE, at: event.at, via: "auto" as const };
        Object.assign(row, { goal: "merge", fullReview: false, started: by, approved: by, acceptedHead: head });
        // Automatic work ranks below a person's; a weight a person gave before stays, even one equal to the person default.
        if (row.weightAuto || (row.weight === WEIGHT_DEFAULT && !row.weightGiven)) Object.assign(row, { weight: WEIGHT_AUTO, weightAuto: true });
      }
      break;
    }
    case "withdraw": {
      const asked = (trigger: TaskTrigger) => askedBy(trigger, event.said);
      const mine = liveList(f).filter((t) => asked(t.trigger));
      const queued = mine.filter((t) => t.state === "queued");
      const waiting = row.requests.filter((s) => asked(s.trigger));
      const whose = event.from.toLowerCase() === event.by.login.toLowerCase() ? "their" : `${event.from}'s`;
      if (!queued.length && !waiting.length) {
        const running = mine.map((t) => t.id);
        return { ...it, row: row0, refused: running.length
          ? `${event.by.login} could not withdraw ${whose} message: task ${running.join(", ")} already runs on a Task Runner`
          : `${event.by.login} could not withdraw ${whose} message: none of its work waits for a Task Runner` };
      }
      for (const t of queued) it.moves.push({ id: t.id, from: ["queued"], patch: { state: "cancelled", at: event.at } });
      row.requests = row.requests.filter((s) => !asked(s.trigger));
      const what = [...queued.map((t) => `task ${t.id} (${t.kind}) cancelled`), ...(waiting.length ? [`${waiting.length} waiting request${waiting.length === 1 ? "" : "s"} dropped`] : [])];
      it.line = `${event.by.login} withdrew ${whose} message: ${what.join(", ")}`;
      break;
    }
    case "command": {
      const applied = commandsAt(fns, row, event.commands, event.by, f, { question: f?.question ?? null, seenHead: f?.kind === "pr" ? event.head ?? null : null, tracked: ctx.tracked, said: eventKeyOf(event) });
      const answered = !!f?.question && answersQuestion(event.commands);
      return { ...commandIntent(it, applied, event.at, `${event.by.login}: ${applied.line}`, answered), ...newerMessage(f?.question, event.by.login) };
    }
    case "proposal": {
      const q = f?.question?.state === "open" ? f.question : null;
      // A proposal never replaces a question the item core asked: request() sends one only beside no open question or a proposal.
      if (q && !proposalOf(q)) return { ...it, row: row0, refused: `${event.by.login}: ${event.text} (not clear; question ${q.id} stays open)` };
      const head = f?.kind === "pr" ? f.github.head : null;
      const ask: Ask = { kind: "recommendation", text: event.line, recommendation: event.recommendation, cause: { kind: "recommendation", head, taskId: null, proposal: { from: event.by.login, via: event.by.via } }, inbox: [event.by.login] };
      return { ...it, asks: [ask], ...newerMessage(q, event.by.login) };
    }
    case "answer": {
      const q = f?.question ?? null;
      if (!q || q.id !== event.questionId) return { ...it, row: row0, refused: `${event.by.login} answered a question that is not open: ${event.text}` };
      if (event.commands === null) return { ...it, row: row0, refused: `${event.by.login} answered: ${event.text} (not clear; nothing runs)`, ...(event.yes ? {} : newerMessage(q, event.by.login)) };
      const applied = commandsAt(fns, row, event.commands, event.by, f, { question: q, seenHead: f?.kind === "pr" ? event.head ?? null : null, tracked: ctx.tracked, said: eventKeyOf(event) });
      const out = commandIntent(it, applied, event.at, `${event.by.login} answered: ${applied.line}`, true);
      // A yes (or merge) on a failed-twice question of a ci-fix for a batch the PR failed alone in: batch it again, since the
      // same ci-fix at the same head would find the same nothing.
      const batch = q.kind === "failed-twice" && q.cause.kind === "failed-twice" && q.cause.task === "ci-fix" && ctx.causeTask?.id === q.cause.taskId ? ctx.causeTask.trigger.failedBatch : undefined;
      const yes = event.commands.every((c) => c.word === "yes" || c.word === "merge");
      // A yes on a merge refusal only a person can clear: they cleared it, so the merge is tried again.
      if (yes && q.cause.kind === "cannot" && (q.cause.rule === "human-review" || q.cause.rule === "repin-failed") && out.row.mergeRefused && !out.row.mergeRefused.canClear) out.row = { ...out.row, mergeRefused: null };
      if (batch && yes && f?.kind === "pr" && f.merge.ejected?.car === batch.id) {
        out.release = { batch: batch.id, head: f.github.head, by: event.by.login, why: `${event.by.login} answered: ${event.text}` };
      }
      return out;
    }
    case "run-ended": {
      const task = ctx.task;
      const end = ctx.end;
      if (!task || !end || !endsTry(task, event.runId, ctx.newest)) break;
      // A review of a head the PR has left whose run ended on the github layer (a head move no head-moved event cancelled it for:
      // someone's push on top of its start head, or an own push) is not tried again: every retry would read the diff at the stale
      // head and fail the same way. The task is cancelled, as a head move cancels it, with no try and no infra failure counted,
      // and the review of the live head follows from next().
      if (f?.kind === "pr" && end.end === "infra" && end.layer === "github" && task.kind === "review" && !task.pushes && task.scope !== "post-merge"
        && task.headAtStart !== null && f.github.head !== task.headAtStart) {
        it.moves.push(cancelMove(task.id, event.at));
        break;
      }
      onRunEnd(it, task, end, triesOf(f, task), event.at, fns, ctx.startAccepted ?? (task.headAtStart !== null && task.headAtStart === row0.acceptedHead), ctx.stops ?? NO_STOPS, prDefaultHead(f), carryCtx(f), prHead(f), f?.kind === "pr" && f.github.ownPr === true);
      // A review that was kept through someone else's push ends at its start head while the PR is already at a newer one: its
      // question is asked at the head the PR has now, or the same step would withdraw it (causeHolds). The delta review of the
      // newer commits starts once it is answered.
      if (f?.kind === "pr" && task.kind === "review" && task.scope !== "post-merge" && task.headAtStart !== null && f.github.head !== task.headAtStart) {
        for (const a of it.asks) {
          if ((a.cause.kind === "decision" || a.cause.kind === "author-work") && a.cause.taskId === task.id && a.cause.head === task.headAtStart) a.cause = { ...a.cause, head: f.github.head };
        }
      }
      // A ci-fix for a batch the PR failed alone in that found nothing of the PR's to fix (notThePrs, or nothing to do): the
      // batch is set aside once per head (no ci-fix try counted at it before), so the queue tests the PR again. A second one
      // at the head counts as the failed try that asks. A ci-fix on the moved default branch (`onMain`) counts its own tries
      // (`ci-fix:main`), so its first such end sets the batch aside even after the ci-fix on the car's base failed twice.
      const batch = task.kind === "ci-fix" ? task.trigger.failedBatch : undefined;
      if (batch && end.end === "outcome" && end.outcome === "nothing-to-do" && f?.kind === "pr" && f.merge.ejected?.car === batch.id
        && task.headAtStart === f.github.head && triesOf(f, task).work === 0) {
        it.release = { batch: batch.id, head: f.github.head, by: "core", why: end.result?.notThePrs ? "the CI fix found the failure is not the PR's" : "the CI fix found nothing to fix" };
      }
      break;
    }
    case "run-lost": {
      const task = ctx.task;
      if (!task || !endsTry(task, event.runId, ctx.newest)) break;
      onRunEnd(it, task, { end: "infra", layer: event.layer, error: event.error }, triesOf(f, task), event.at, fns, false, ctx.stops ?? NO_STOPS, prDefaultHead(f), carryCtx(f), prHead(f));
      break;
    }
    // A task the sweep found running with no open run: its try ended on the runner layer, and the retry rule queues the next
    // one in a fresh session (or ends the task), so the item shows that wait or that run. Only while that still holds.
    case "task-stranded": {
      const task = ctx.task;
      const newest = ctx.newest ?? null;
      if (!task || task.state !== "running" || newest?.open || (newest?.id ?? null) !== event.runId) break;
      onRunEnd(it, task, { end: "infra", layer: "runner", error: "the task was running with no run; the sweep ended its try" }, triesOf(f, task), event.at, fns, false, NO_STOPS, prDefaultHead(f), carryCtx(f), prHead(f));
      break;
    }
    case "merge-event": {
      const m = event.event;
      switch (m.kind) {
        case "merge-started":
          row.mergeStarted = { head: m.head, at: event.at, call: m.call };
          row.mergeRefused = null;
          break;
        case "merged":
          row.mergeStarted = null;
          row.mergeQueued = null;
          row.mergeRefused = null;
          row.requests = [];
          it.merged = m.sha;
          break;
        case "refused": {
          row.mergeStarted = null;
          row.mergeRefused = {
            head: m.head, at: event.at, reason: m.reason, canClear: m.canClear,
            ...(m.retryAt ? { retryAt: m.retryAt } : {}), ...(m.main !== undefined ? { main: m.main } : {}), ...(m.batch !== undefined ? { batch: m.batch } : {}),
            ...(m.repin ? { repin: true as const } : {}),
          };
          break;
        }
        // The head, or its resolution, does not merge onto a car's base: next() starts a conflict task onto that base (check 13).
        case "needs-resolution": {
          const resolution = f?.kind === "pr" && f.github.head === m.head ? f.landing.resolution : null;
          row.mergeRefused = {
            head: m.head, at: event.at, reason: `does not merge onto ${m.base.slice(0, 7)} in the merge train`, canClear: true,
            conflict: { main: m.base, commit: resolution?.commit ?? null },
          };
          break;
        }
        // The car failed with no culprit in its log: while the PR is in that car, next() starts the car's triage (MergeFacts.carFix).
        case "needs-car-fix":
          row.mergeRefused = {
            head: m.head, at: event.at, reason: `merge car ${m.car} failed with no pull request named in its log; a model triages the failure on the car`, canClear: true,
            batch: m.car, carFix: { car: m.car, tip: m.tip, base: m.base, prs: m.prs, failing: m.failing },
          };
          break;
        // The car stopped waiting for its triage (its wait ran out): the session stops, and the PR waits in the car as before.
        case "car-fix-ended":
          if (row.mergeRefused?.carFix?.car === m.car) row.mergeRefused = null;
          for (const t of liveList(f)) if (t.kind === "ci-fix" && t.trigger.carFix?.car === m.car) it.moves.push(cancelMove(t.id, event.at));
          break;
        // Out of the car, with the approval kept: the facts read the ejection (MergeFacts.ejected) and next() starts its ci-fix.
        case "ejected":
          if (row.mergeStarted?.call.by === "batch" && row.mergeStarted.call.batch === m.car) row.mergeStarted = null;
          break;
        // Back to the queue. An ejection the train found wrong no longer holds (outcome `wrong`): its ci-fix stops, unless a newer
        // ejection holds the PR (an `ejected` in the same pass wins).
        case "left-car":
          if (row.mergeStarted?.call.by === "batch" && row.mergeStarted.call.batch === m.car) row.mergeStarted = null;
          if (f?.kind === "pr" && !f.merge.ejected) {
            for (const t of liveList(f)) if (t.kind === "ci-fix" && t.trigger.failedBatch) it.moves.push(cancelMove(t.id, event.at));
          }
          // A CI fix of the car it left fixes a car that is gone.
          for (const t of liveList(f)) if (t.kind === "ci-fix" && t.trigger.carFix?.car === m.car) it.moves.push(cancelMove(t.id, event.at));
          break;
        // Read by this step's facts (withMergeEvent); the item's wait keeps the place.
        case "joined-car": case "car-place":
          break;
        case "dry-run":
          break;
      }
      break;
    }
  }
  return it;
}

/** A message from the person whose unclear message the open question proposes a reading of: that proposal is stale. */
function newerMessage(q: Question | null | undefined, login: string): Pick<Intent, "withdraws"> {
  const p = proposalOf(q);
  return p && p.from.toLowerCase() === login.toLowerCase() ? { withdraws: t("a newer message from {login}", { login }) } : {};
}

/**
 * A command's intent. The tries window restarts (design 3.5: a new instruction or an answer resets the counts) only when
 * the commands change the work: an answer, a pushing task, or any intent but the weight. A weight, a read-only task (an
 * `ask`: a question about the item is no answer to its open question) or a command that applied nothing keeps it, so the
 * failed tries of the work already running still reach failed-twice and the failed-twice question stays open.
 */
function commandIntent(it: Intent, applied: ReturnType<typeof applyCommands>, at: string, line: string, answered: boolean): Intent {
  const changesWork = answered || applied.tasks.some((s) => s.pushes) || applied.cancel === "all" || applied.cancel.length > 0 || applied.effects.length > 0
    || intentOf(applied.row) !== intentOf(it.row);
  const row = changesWork ? { ...applied.row, triesSince: at } : applied.row;
  if (applied.cancel === "all") row.requests = [];
  return { ...it, row, tasks: applied.tasks, effects: applied.effects, cancel: applied.cancel, line };
}

/** The row's intent a command can change, without the weight and the head the person saw. */
const intentOf = ({ weight: _w, weightAuto: _a, weightGiven: _g, seenHead: _s, ...rest }: ItemRow): string => JSON.stringify(rest);

/**
 * applyCommands at the head the commands work from. While our push is ahead of the mirror (next() waits for the mirror) that
 * is the accepted head, not the mirror's head under it: a task they queue is seeded with our push, and a goal they start keeps
 * the accepted head rather than moving it back under our push to the head the mirror shows.
 */
function commandsAt(fns: PureFns, row: ItemRow, commands: Parameters<typeof applyCommands>[1], by: Parameters<typeof applyCommands>[2], f: Facts | null, o: { question: Question | null; seenHead: string | null; tracked?: readonly string[]; said?: string | null }): ReturnType<typeof applyCommands> {
  const under = f?.kind === "pr" && f.review.aheadOfMirror === true && row.acceptedHead !== null ? f.github.head : null;
  const head = under !== null ? row.acceptedHead : headOf(f);
  const applied = fns.applyCommands(row, commands, by, {
    question: o.question, head, seenHead: o.seenHead, live: f?.live ?? { pushing: null, readOnly: [] }, author: f?.github.author ?? null,
    linked: linkedOf(f), holds: holdsOf(f), offDefault: f?.links?.offDefault ?? [], ...(o.tracked ? { tracked: o.tracked } : {}),
    reviewed: reviewedOf(f), ...(o.said ? { said: o.said } : {}), asker: f?.asker ?? null,
    updateDropped: !!row.updateFirst && f?.kind === "pr" && f.afterUpdate?.[row.updateFirst.key]?.state === "dropped",
  });
  if (under === null || applied.row.acceptedHead !== under) return applied;
  return { ...applied, row: { ...applied.row, acceptedHead: row.acceptedHead } };
}

const headOf = (f: Facts | null): string | null => (f ? (f.kind === "pr" ? f.github.head : f.github.defaultHead) : null);

function liveList(f: Facts | null): Task[] {
  if (!f) return [];
  return [...(f.live.pushing ? [f.live.pushing.task] : []), ...f.live.readOnly.map((l) => l.task)];
}

/** Whether run `runId`'s end ends the task's try: the task runs, and the run is its newest (when `newest` was read). */
const endsTry = (task: Task, runId: number, newest: { id: number } | null | undefined): boolean =>
  task.state === "running" && (newest === undefined || newest?.id === runId);

/**
 * Whether someone else's push keeps live task `t`: a running review that is not post-merge, whose start head the new head holds
 * (`kept`, read by the reducer before its transaction: `reviewStartsUnder`).
 */
function keptReview(f: Facts | null, t: Task, kept: ReadonlySet<string> | undefined): boolean {
  if (!kept?.size || t.pushes || t.kind !== "review" || t.scope === "post-merge" || t.headAtStart === null) return false;
  return kept.has(t.headAtStart) && !!f?.live.readOnly.some((l) => l.task.id === t.id && l.claimed);
}

const cancelMove = (id: number, at: string): TaskMove => ({ id, from: LIVE, patch: { state: "cancelled", at } });

function triesOf(f: Facts | null, task: Task): Tries {
  const key = triesKey(task);
  return (key && f?.tries[key]) || resetTries(task.headAtStart, f?.row.triesSince ?? null);
}

const short = (sha: string | null) => (sha ? sha.slice(0, 7) : "the head");

const NO_STOPS: taskData.TaskStops = { wentOn: 0, pending: null };

const prDefaultHead = (f: Facts | null): string | null => (f?.kind === "pr" ? f.github.defaultHead : null);
const prHead = (f: Facts | null): string | null => (f?.kind === "pr" ? f.github.head : null);
/** What a carry needs of the PR's facts (carries): an open PR on the author's fork that AutoCraft did not open. */
type CarryCtx = { app: boolean; editsOff: boolean; reviewed: readonly string[] };
const carryCtx = (f: Facts | null): CarryCtx | null =>
  f?.kind === "pr" && f.github.fork && f.github.state === "open" && !f.github.ownHead
    ? { app: f.app === true, editsOff: !f.github.maintainerCanModify, reviewed: f.review.fullHeads ?? [] } : null;

/**
 * The cause of a `cannot` a task's end found. A PR's `package-sources` also records the default branch's head (`defaultHead`): the
 * sources are the default branch's, so its next head ends the question too.
 */
function cannotCause(task: Task, block: CannotBlock, defaultHead: string | null): Extract<Cause, { kind: "cannot" }> {
  return { kind: "cannot", head: task.headAtStart, rule: block.rule, detail: block.detail, taskId: task.id, ...(block.rule === "package-sources" && defaultHead ? { defaultHead } : {}), ...(block.layer && { layer: block.layer }) };
}

/**
 * `startAccepted`: the task's start head was accepted, so a push from it moves the accepted head (I8). `stops`: the task's progress
 * stops before this run. `defaultHead`: a PR's default-branch head now (cannotCause). `carry`: the PR is open on the author's fork (carries).
 * `liveHead`: a PR's head now. `ownPr`: the PR's GitHub author is AutoCraft (describeEnds).
 */
function onRunEnd(it: Intent, task: Task, end: RunEnd, tries: Tries, at: string, fns: PureFns, startAccepted: boolean, stops: taskData.TaskStops, defaultHead: string | null, carry: CarryCtx | null, liveHead: string | null, ownPr = false): void {
  const row = it.row;
  const done = (outcome: Task["outcome"], result: TaskResult | null, pushedHead: string | null = null, extra: { tries?: number } = {}) =>
    it.moves.push({ id: task.id, from: LIVE, patch: { state: "done", at, outcome, result, pushedHead, ...extra } });
  if (end.end === "infra" || end.end === "stopped" || end.end === "fault" || end.end === "unread" || end.outcome === "failed") {
    if (end.end === "outcome" && end.cannot) {
      // A failed end counts as a work try, as every failed end does (triesAt sums `tries`).
      done("failed", { ...(end.result ?? { summary: end.why }), cannot: end.cannot }, null, { tries: task.tries + 1 });
      // A car's CI fix asks nobody: the train goes on with the car as a red car with no fix.
      if (task.trigger.carFix) return;
      const rule = end.cannot.rule;
      if ((rule === "fork-workflows" || rule === "cannot-push") && carries(row, task, rule, carry)) {
        carryOut(it, task, end.cannot.detail, at, { kind: "cannot", rule, detail: end.cannot.detail, triesLeft: tries.work + 1 < WORK_TRIES_MAX });
        return;
      }
      if (!fixStops(row, task, { kind: "cannot", triesLeft: tries.work + 1 < WORK_TRIES_MAX })) return;
      it.asks.push({ kind: "cannot", text: cannotText(end.cannot), recommendation: [], cause: cannotCause(task, end.cannot, defaultHead) });
      return;
    }
    retry(it, task, end, tries, at, fns, stops, liveHead);
    return;
  }
  const result = end.result;
  switch (end.outcome) {
    case "pushed": {
      const head = end.pushedHead ?? null;
      done("pushed", result, head);
      // A push from a head nobody accepted (a person's do after an author's push) leaves the accepted head, so check 8 still
      // reviews the author's commits. A delta review queued for them stays: it reviews up to its own start head, and this
      // push on top of that head is reached by our own pushes.
      // A car's CI fix is kept on AutoCraft's side: the PR's branch stays where it was.
      if (head && row.kind === "pr" && task.kind !== "implement" && !task.trigger.carFix && startAccepted) row.acceptedHead = head;
      const fixed = fixedBy(task, result);
      if (fixed.size) row.parts = row.parts.map((p) => (fixed.has(p.n) && p.state !== "dropped" ? { ...p, state: "fixed", fixedAt: head ?? undefined } : p));
      if (result.openedPr !== undefined && row.kind === "issue") row.prNumber = result.openedPr;
      if (result.reply) postReply(it, task, result, result.reply);
      takeoverEnds(it, task, result, head);
      describeEnds(it, task, result, ownPr);
      break;
    }
    case "replied": {
      done("replied", result);
      // A post-merge review's findings are filed as issues (postMergeEffects), not added as parts of the merged row.
      if (!(task.kind === "review" && task.scope === "post-merge")) addFindings(row, task, result, result.recommendation);
      reviewEnds(row, task, result, false);
      steeredOn(row, task, result);
      if (task.kind === "review" && task.scope === "delta") {
        // A delta review steered to a newer head (TaskResult.steeredTo) accepted the commits up to that head.
        if (result.accepted === true) row.acceptedHead = result.steeredTo ?? task.headAtStart;
        else if (result.accepted === false && !result.question) {
          it.asks.push({
            kind: "author-work",
            text: `The commits after ${short(row.acceptedHead)} were not accepted: ${result.summary}`,
            recommendation: [{ word: "ask-author" }],
            cause: { kind: "author-work", head: task.headAtStart ?? "", from: task.trigger.from ?? row.acceptedHead ?? "", taskId: task.id },
          });
        }
      }
      if (result.reply) postReply(it, task, result, result.reply);
      break;
    }
    case "nothing-to-do": {
      done("nothing-to-do", result);
      // A car base that takes no resolution (gone from GitHub, or its source refused): the refusal onto it ends, so the same
      // conflict does not start again, and the PR goes back to the merge queue, which asks again onto its current base.
      if (task.kind === "conflict" && result.carBase && row.mergeRefused?.conflict?.main === result.carBase.base) row.mergeRefused = null;
      // A fix that found its parts already made at this head marks them fixed there, as a push would.
      const fixed = result.fixedParts?.length ? fixedBy(task, result) : new Set<number>();
      if (fixed.size) row.parts = row.parts.map((p) => (fixed.has(p.n) && p.state !== "dropped" ? { ...p, state: "fixed", fixedAt: task.headAtStart ?? undefined } : p));
      describeEnds(it, task, result, ownPr);
      // A person's do or ask that changed nothing still answers them: its reply, or else its summary. A review takeover answers
      // nobody: its dismissal or its question says what it found.
      reviewEnds(row, task, result, false);
      const body = result.reply ?? (task.kind === "do" && task.trigger.preset !== "takeover" ? result.summary : null);
      if (body) postReply(it, task, result, body);
      takeoverEnds(it, task, result, task.headAtStart);
      // A person's update (its key: an answer that runs it again keeps it) is carried or answered. A conflict next() started, run
      // again with a person's answer, stays AutoCraft's: its landing refusal sends the PR to a merge batch, as before the answer.
      if (task.kind === "conflict" && task.trigger.update !== undefined && task.requestedBy && result.landing) {
        if (carries(row, task, result.landing.why, carry)) carryOut(it, task, landingWhy(result.landing), at, { kind: "update", landing: result.landing, model: result.model ?? null });
        else updateRefused(it, task, result.model ?? null, result.landing);
      }
      break;
    }
    case "needs-decision": {
      done("needs-decision", result);
      // A full review's recommended fixes are planned before the question; the answer's commands (drop, close, hold) still win.
      addFindings(row, task, result, result.recommendation);
      reviewEnds(row, task, result, true);
      const q = result.question;
      const text = q?.text ?? result.summary;
      // A review takeover that read the reviews as an objection to the scope or design asks until they no longer hold the PR.
      const objection = result.takeover?.classification === "objection" ? { rule: "review-objection" as const, detail: result.takeover.reviews.map((r) => r.id).join(",") } : {};
      const cause = q?.kind === "author-work"
        ? { kind: "author-work" as const, head: task.headAtStart ?? "", from: task.trigger.from ?? row.acceptedHead ?? "", taskId: task.id }
        : { kind: "decision" as const, head: task.headAtStart, taskId: task.id, ...objection };
      it.asks.push({ kind: q?.kind ?? "decision", text, recommendation: q?.recommendation ?? [], options: q?.options, cause });
      if (result.reply) postReply(it, task, result, result.reply);
      break;
    }
  }
  // A fix that made no progress while its parts stay planned counts as a failed try, and step() asks at the second.
  if (task.kind === "fix" && taskData.endsWithoutProgress(task, end.outcome, result) && fns.retryRule(tries, { end: "trigger-holds" }, at).type === "failed-twice") fixStops(row, task, { kind: "stalled" });
}

/**
 * A review of a pull request other than a delta review, kept through someone else's push and steered to its newer head
 * (TaskResult.steeredTo), that started at the accepted head: it read the commits up to that head, so they are accepted as a delta
 * review's acceptance would, and no delta review of them follows (check 8). A full review has no accept/reject verdict, so only one
 * that ended with no finding and no question moves the accepted head; one that flags something leaves it, and the delta review of
 * the commits (and its verdict) follows. A review that started elsewhere leaves the accepted head too.
 */
function steeredOn(row: ItemRow, task: Task, result: TaskResult): void {
  if (!result.steeredTo || row.kind !== "pr" || task.kind !== "review" || task.scope === "delta" || task.scope === "post-merge") return;
  if (result.question || result.findings?.length) return;
  if (task.headAtStart !== null && task.headAtStart === row.acceptedHead) row.acceptedHead = result.steeredTo;
}

/**
 * The end of a fix whose description-only parts gave a change to the PR's title or description (TaskResult.description): on
 * AutoCraft's own PR (`ownPr`) the change is queued as a `pr-description` effect, made once per task; on any other PR it is
 * kept on its parts that are not dropped (`Part.suggested`), and the status comment shows it to the author. Parts a maintainer
 * dropped are left out of both; a change whose parts are all dropped is not made.
 */
function describeEnds(it: Intent, task: Task, result: TaskResult, ownPr: boolean): void {
  const d = result.description;
  if (task.kind !== "fix" || !d || it.row.kind !== "pr") return;
  const item = it.row.item;
  // The wording of a part a maintainer dropped while the run went is not made, on either kind of PR.
  const dropped = new Set(it.row.parts.filter((p) => p.state === "dropped").map((p) => p.n));
  const parts = d.parts.filter((n) => !dropped.has(n));
  if (!parts.length) return;
  if (ownPr) {
    it.effects.push({ item, as: null, key: `pr-description:${itemId(item)}:${task.id}`, kind: "pr-description", parts, ...(d.title && { title: d.title }), edits: d.edits });
    return;
  }
  const named = new Set(parts);
  const suggested = { ...(d.title && { title: d.title }), edits: d.edits };
  it.row.parts = it.row.parts.map((p) => (named.has(p.n) && p.state !== "dropped" ? { ...p, suggested } : p));
}

const lf = (s: string): string => s.replace(/\r\n/g, "\n");

/**
 * Clears or trims `Part.suggested` once the PR ended (merged/closed), the part was dropped, or the PR's current title and body
 * already carry the change (the suggested title matches, or an edit's `old` text is gone or already superseded by `new`). Parts
 * whose suggestion was added in this same step (`prevParts` had none on that part) are kept as written. Returns `parts` unchanged
 * when nothing is cleared.
 */
export function pruneSuggested(parts: Part[], pr: { title: string; body: string | null } | null, ended: boolean, prevParts?: readonly Part[]): Part[] {
  const prevByN = prevParts ? new Map(prevParts.map((p) => [p.n, p])) : null;
  const body = pr?.body !== null && pr?.body !== undefined ? lf(pr.body) : null;
  let changed = false;
  const next = parts.map((p) => {
    const s = p.suggested;
    if (!s) return p;
    if (ended || p.state === "dropped") {
      changed = true;
      const { suggested: _, ...rest } = p;
      return rest;
    }
    if (!pr || (prevByN && !prevByN.get(p.n)?.suggested)) return p;
    const title = s.title && pr.title.trim() !== s.title.trim() ? s.title : undefined;
    const edits = body === null ? s.edits : s.edits.filter((e) => {
      const old = lf(e.old), now = lf(e.new);
      return old.length > 0 && body.includes(old) && !(now.length > 0 && body.includes(now) && now.includes(old));
    });
    if (!title && !edits.length) {
      changed = true;
      const { suggested: _, ...rest } = p;
      return rest;
    }
    if (title !== s.title || edits.length !== s.edits.length) {
      changed = true;
      return { ...p, suggested: { ...(title && { title }), edits } };
    }
    return p;
  });
  return changed ? next : parts;
}

/**
 * The end of a review takeover's session (src/task/takeover.ts) that pushed the requested changes, or found them made already:
 * with every point proven at `commit`, each review it took over is dismissed with a message that names the points, where they
 * were made and the commit, and mentions the reviewer; the merge approval stays, and the hold ends once GitHub no longer lists the
 * review. Any point unproven dismisses nothing and asks the maintainers (rule `takeover-unproven`), until the reviews no longer hold.
 */
function takeoverEnds(it: Intent, task: Task, result: TaskResult, head: string | null): void {
  const tk = result.takeover;
  if (task.trigger.preset !== "takeover" || !tk || tk.classification !== "changes") return;
  const item = it.row.item;
  const commit = tk.commit ?? head;
  if (commit && tk.points.length && tk.points.every((p) => p.proven)) {
    for (const r of tk.reviews) {
      it.effects.push({ item, as: null, key: `dismiss-review:${itemId(item)}:${r.id}:${commit}`, kind: "dismiss-review", reviewId: r.id, reviewer: r.login, head: commit, body: dismissMessage(r.login, tk.points, commit) });
    }
    return;
  }
  const unproven = tk.points.map((p, i) => ({ p, n: i + 1 })).filter(({ p }) => !p.proven);
  const list = unproven.map(({ p, n }) => `${n}. ${p.text}${p.why ? ` (${p.why})` : ""}`).join(" ");
  const why = tk.error ? t("the proof could not run: {error}", { error: tk.error }) : t("these points are not proven: {list}", { list });
  it.asks.push({
    kind: "decision",
    text: t("AutoCraft worked on the changes {reviewers} requested{at}, but {why}. The review was not dismissed: check the changes and dismiss it on GitHub, ask the author, or answer with instructions.", {
      reviewers: reviewersOf(tk.reviews), at: commit ? t(" (at {commit})", { commit: commit.slice(0, 7) }) : "", why,
    }),
    recommendation: [],
    options: [{ label: t("Ask the author"), commands: [{ word: "ask-author" }] }, { label: t("Hold"), commands: [{ word: "hold" }] }],
    cause: { kind: "decision", head: commit, taskId: task.id, rule: "takeover-unproven", detail: tk.reviews.map((r) => r.id).join(",") },
  });
}

/**
 * The question a person-only blocker found by a task asks: what blocks, why only a person can change it, and what to do. A
 * task finds only a protected file (design 5.2); its detail is the path, or the gate's reason when no path was named.
 */
function cannotText(c: CannotBlock): string {
  // A workflow change on a fork names its own way out: edits by maintainers do not let an app push it.
  if (c.rule === "fork-workflows") return `AutoCraft cannot push to this pull request's branch: ${c.detail}. A person must push this change: the author, or a maintainer on GitHub; AutoCraft goes on at the new head.`;
  if (c.rule === "cannot-push") return `AutoCraft cannot push to this pull request's branch: ${c.detail}. The author can allow edits by maintainers, or a person pushes the change; AutoCraft goes on at the new head.`;
  if (c.rule === "diff-unread") return `${c.detail}. AutoCraft tried ${DIFF_UNREAD_MAX} times at this head. Answer yes to try again, or review the pull request on GitHub yourself; AutoCraft goes on at a new head.`;
  if (c.rule === "infra-repeats") return `AutoCraft stopped retrying: ${c.detail}. Another retry gives the same end. Answer yes to try again, or with instructions; AutoCraft tries once more after new code is released or once the failing layer recovers, and goes on at a new head.`;
  if (c.rule === "package-sources") return `AutoCraft cannot install this repository's packages: ${c.detail}. A person changes those sources or settings on the default branch, or answers with instructions; AutoCraft goes on at the new head.`;
  if (c.rule !== "protected-file") return c.detail;
  const what = /\s/.test(c.detail) ? `The change needs a protected file (${c.detail})` : `The change needs ${c.detail}, a protected file`;
  return `${what}. CI workflows, build scripts, toolchain files, agent instructions, licence and ownership files are protected: only a person may change them. Change the file on GitHub yourself, or answer with instructions that avoid it.`;
}

/**
 * Whether a push GitHub refuses on the PR's branch carries the PR to a pull request of AutoCraft's own (src/item/carry.ts) instead of
 * stopping. A carry pushes the author's code to a branch of the base repository, where CI runs with the repository's secrets, so:
 * - the refusal lasts: a workflow change on a fork while AutoCraft writes as the GitHub App, or a fork that allows no edits by
 *   maintainers (any other refusal, such as an expired token or a rate limit, is asked as before);
 * - a person accepted the refused head (personAccepted): they approved the merge at it, or started the work at it and a full
 *   review read it (the writer also refuses author commits that change workflows);
 * - the PR is open on the author's fork, carries nothing yet and was not opened by AutoCraft (a carrying PR, the pipeline
 *   account's fork), and a person started or approved it.
 */
function carries(row: ItemRow, task: Task, rule: "fork-workflows" | "cannot-push" | "push-denied", c: CarryCtx | null): boolean {
  const head = task.headAtStart;
  if (!c || row.kind !== "pr" || row.carry !== null || row.carriedFrom || head === null || !startedByPerson(row)) return false;
  if (!(rule === "fork-workflows" ? c.app : c.editsOff)) return false;
  return personAccepted(row, head, c.reviewed);
}

/**
 * A person accepted `head`: it is the accepted head, and a person approved the merge at it, or started the work at it and a full
 * review read it (By.head). A `do` or an answer that approves nothing moves neither, so they never accept a head.
 */
function personAccepted(row: ItemRow, head: string, reviewed: readonly string[]): boolean {
  if (row.acceptedHead !== head) return false;
  const at = (b: ItemRow["approved"]): boolean => !!b && b.login !== AUTO_RULE && b.head === head;
  return at(row.approved) || (at(row.started) && reviewed.includes(head));
}

/**
 * Carries the PR (ItemRow.carry): next() sends the carry, which moves the item's work to the new pull request. The refused task, when
 * a person asked for it, goes first among the moved requests, so it runs there; work next() starts follows from the moved goal.
 */
function carryOut(it: Intent, task: Task, why: string, at: string, refusal: Carry["refusal"]): void {
  const row = it.row;
  const requeued = task.requestedBy !== null;
  row.carry = { head: task.headAtStart!, at, why, task: { id: task.id, kind: task.kind, trigger: task.trigger, requeued }, refusal };
  if (requeued) {
    const again: TaskSpec = { item: task.item, kind: task.kind, scope: task.scope, pushes: task.pushes, instruction: task.instruction, trigger: task.trigger, requestedBy: task.requestedBy, headAtStart: null };
    row.requests = [again, ...row.requests];
  }
  it.line = `AutoCraft cannot push to the author's fork (${why}): it carries the pull request in a pull request of its own`;
}

/**
 * A carry that ended without a carrying PR (ItemEvent `carry-ended`): the refused task put back for the carrying PR is taken out,
 * and its refusal is asked (`cannot`) or answered (a refused update) as it would have been without the carry, saying why it was not
 * carried.
 */
function carryRefused(it: Intent, c: Carry, why: string): void {
  const row = it.row;
  if (c.task.requeued) {
    const same = JSON.stringify(c.task.trigger);
    const i = row.requests.findIndex((s) => s.kind === c.task.kind && JSON.stringify(s.trigger) === same);
    if (i >= 0) row.requests = row.requests.filter((_, j) => j !== i);
  }
  // Work stopped or released since asks nothing: the next refusal at a new head is asked as usual.
  if (row.parked || !startedByPerson(row)) return;
  const r = c.refusal;
  if (r.kind === "update") {
    updateRefused(it, c.task, r.model, r.landing, why);
    return;
  }
  if (!fixStops(row, c.task, { kind: "cannot", triesLeft: r.triesLeft })) return;
  const block: CannotBlock = { rule: r.rule, detail: r.detail };
  it.asks.push({ kind: "cannot", text: `${cannotText(block)} ${t("It was not carried to a pull request of AutoCraft's own: {why}.", { why })}`, recommendation: [], cause: { kind: "cannot", head: c.head, rule: r.rule, detail: r.detail, taskId: c.task.id } });
}

const landingWhy = (landing: NonNullable<TaskResult["landing"]>): string =>
  landing.why === "fork-workflows" ? t("the branch is on the author's fork, and {detail}", { detail: landing.detail }) : landing.detail;

/**
 * A person's `update` that the branch cannot take from AutoCraft (its landing refusal): the work they asked for after it needs the
 * merged head, so it is dropped rather than run on the old one, and the reply says why.
 */
function updateRefused(it: Intent, task: Pick<Task, "id" | "kind" | "trigger">, model: string | null, landing: NonNullable<TaskResult["landing"]>, notCarried?: string): void {
  const tied = (s: TaskSpec): boolean => task.trigger.update !== undefined && s.trigger.afterUpdate === task.trigger.update;
  const after = it.row.requests.filter(tied);
  it.row.requests = it.row.requests.filter((s) => !tied(s));
  const why = landingWhy(landing);
  if (after.length) it.dropWhy = t("the default branch was not merged into the pull request first: {why}", { why });
  const body = after.length
    ? t("The default branch was not merged into the pull request: {why}. The work asked for after the update did not run, as it needs the merged head. A person must push this: the author can merge the default branch into their branch; send the work again after that.", { why })
    : t("The default branch was not merged into the pull request: {why}. A person must push this: the author can merge the default branch into their branch.", { why });
  postReply(it, task, { model }, notCarried ? `${body} ${t("It was not carried to a pull request of AutoCraft's own: {why}.", { why: notCarried })}` : body);
}

/**
 * The replies for work a person asked for after their `update` that next() left out, as the head will not hold the update's merge
 * (afterUpdateDropped): one per update, on the item and on the surface that asked.
 */
function afterUpdateReplies(item: ItemKey, gone: readonly { request: TaskSpec; why: string }[], held: { tie: UpdateFirst; why: string } | null): Effect[] {
  const out: Effect[] = [];
  const keys = new Set([...gone.map((g) => g.request.trigger.afterUpdate ?? ""), ...(held ? [held.tie.key] : [])]);
  for (const key of keys) {
    const first = gone.find((g) => (g.request.trigger.afterUpdate ?? "") === key);
    const holds = held?.tie.key === key;
    const why = first?.why ?? held!.why;
    const body = !first ? t("The work asked for after the update is on hold, as it needs the default branch merged into the pull request: {why}. Send update again, or any other command, to go on.", { why })
      : holds ? t("The work asked for after the update did not run, as it needs the default branch merged into the pull request: {why}. Its queued changes were dropped and the rest is on hold. Send update again, or any other command, to go on.", { why })
      : t("The work asked for after the update did not run and was dropped, as it needs the default branch merged into the pull request: {why}. Send it again once the branch holds the default branch.", { why });
    const k = `after-update-dropped:${itemId(item)}:${key}`;
    out.push({ item, as: null, key: k, kind: "comment", body });
    const to = first?.request.trigger.replyTo;
    if (to && (to.via === "discord" || to.via === "agent" || to.via === "dashboard")) out.push({ item, as: null, key: `${k}:reply`, kind: "reply", via: to.via, ref: to.ref ?? null, body });
  }
  return out;
}

/** A task's reply: a comment on the item, with the task's kind and model for the note line, and the same text on the surface that asked. */
function postReply(it: Intent, task: Pick<Task, "id" | "kind" | "trigger">, result: { model?: string | null }, body: string): void {
  const item = it.row.item;
  it.effects.push({ item, as: null, key: `task-reply:${itemId(item)}:${task.id}`, kind: "comment", body, note: { kind: task.kind, model: result.model ?? null } });
  const to = task.trigger.replyTo;
  if (to && (to.via === "discord" || to.via === "agent" || to.via === "dashboard")) {
    it.effects.push({ item, as: null, key: `task-reply-to:${itemId(item)}:${task.id}`, kind: "reply", via: to.via, ref: to.ref ?? null, body });
  }
}

/**
 * The one retry rule applied to the task: a fresh try, a backoff, a queued task held by an infra wait, or failed-twice. An
 * infra end or an own fault while the task's next run is to go on from a progress stop (`stops.pending`) keeps the task's
 * session, so the run after the wait still goes on from that stop's workspace. `liveHead`: a PR's head now.
 */
function retry(it: Intent, task: Task, end: FailedEnd | InfraEnd | StoppedEnd | FaultEnd | UnreadEnd, tries: Tries, at: string, fns: PureFns, stops: taskData.TaskStops, liveHead: string | null): void {
  const d: RetryDecision = fns.retryRule(tries, end, at, stops.wentOn, task.id);
  // A progress stop that does not go on counts as a failed work try (the retry rule's `why` names it).
  const work = end.end === "outcome" || end.end === "stopped";
  const keepSession = (end.end === "infra" || end.end === "fault" || end.end === "unread") && stops.pending !== null;
  const requeue = (patch: Omit<TaskMove["patch"], "state" | "at">) => it.moves.push({ id: task.id, from: LIVE, patch: { state: "queued", at, ...(!keepSession && { sessionId: null }), ...patch } });
  const failedTry = () => ({ state: "done" as const, at, outcome: "failed" as const, result: end.end === "outcome" ? (end.result ?? { summary: end.why }) : { summary: end.error }, tries: task.tries + (work ? 1 : 0) });
  switch (d.type) {
    case "continue":
      // The same try goes on in the stopped run's session and workspace (src/task/session.ts continuation), so the session stays bound.
      it.moves.push({ id: task.id, from: LIVE, patch: { state: "queued", at, notBefore: null } });
      break;
    case "retry-now":
      // A harness kind's try gives the same answer again at the same head (a conflicting update conflicts again), so its
      // failure ends the task as a counted try and next() picks what follows: check 13 starts `conflict` (design 5.2).
      if (work && HARNESS_KINDS.includes(task.kind)) {
        it.moves.push({ id: task.id, from: LIVE, patch: failedTry() });
        break;
      }
      requeue({ tries: task.tries + (work ? 1 : 0), notBefore: null });
      break;
    case "backoff":
      // A diff that could not be read is no layer's failure: the task's infra count stays.
      requeue({ ...(end.end !== "unread" && { infraFailures: d.infraFailures }), notBefore: d.until });
      break;
    case "cannot":
      // Neither a work try nor an infra failure: the task ends and a person is asked.
      it.moves.push({ id: task.id, from: LIVE, patch: { state: "done", at, outcome: "failed", result: { summary: d.block.detail, cannot: d.block } } });
      // A car's CI fix asks nobody, and neither does a task the PR's head has moved past at the infra bound: its question would end at once.
      if (task.trigger.carFix || (d.block.rule === "infra-repeats" && liveHead !== null && task.headAtStart !== null && liveHead !== task.headAtStart)) break;
      it.asks.push({ kind: "cannot", text: cannotText(d.block), recommendation: [], cause: cannotCause(task, d.block, null) });
      break;
    case "infra":
      requeue({ infraFailures: d.infraFailures, notBefore: null });
      break;
    case "fault":
      // AutoCraft's own fault counts as no layer's failure: the task's count stays.
      requeue({ notBefore: null });
      break;
    case "failed-twice":
      // The final failure counts too: the question's cause (two work tries at the head) reads the sum of `tries`.
      it.moves.push({ id: task.id, from: LIVE, patch: failedTry() });
      // A car's CI fix asks nobody: the train goes on with the car as a red car with no fix.
      if (task.trigger.carFix) break;
      {
        const own = end.end === "outcome" && end.own === true && (tries.own ?? 0) >= tries.work;
        if (!fixStops(it.row, task, { kind: "failed-twice", own })) break;
        it.failedTwice = { ask: failedTwiceAsk(task, task.id, d.why, own), own };
      }
      break;
  }
}

/**
 * The parts a push marks fixed. A fix task's push passed the push check against its trigger's parts, so those count; the
 * report's `fixedParts` only narrows them (its claims about the diff count for nothing, design 3.1). Other kinds: the report's.
 */
function fixedBy(task: Task, result: TaskResult): Set<number> {
  if (result.reportLost) return new Set();
  const claimed = result.fixedParts ?? [];
  const scope = task.kind === "fix" ? task.trigger.parts ?? [] : [];
  if (!scope.length) return new Set(claimed);
  const narrowed = scope.filter((n) => claimed.includes(n));
  return new Set(narrowed.length ? narrowed : scope);
}

/**
 * A review's findings become parts, each numbered as the review's commands name it: the number its prompt gave (`Finding.n`),
 * or after the item's parts for a finding without one, or when a part added since the prompt holds that number (the commands
 * then name it by the number the prompt gave). On an item approved for merge the blocking ones are planned, and so is what a
 * full review's recommendation (`rec`) names for fixing (`fix <n…>`, or `fix-up` for every finding and listed part): those that
 * do not block are `recommended`. The rest are listed.
 */
function addFindings(row: ItemRow, task: Task, result: TaskResult, rec?: TaskResult["recommendation"]): void {
  const approved = row.goal === "merge" && row.approved !== null;
  // A person's fix-up sent before anything was listed, with no merge approval: the full review's findings are theirs to fix. An
  // approved item plans only the blocking and recommended ones; the rest are follow-ups (owner, 11-26).
  const fixUp = !approved && row.kind === "pr" && row.afterReview === "fix-up" && task.kind === "review" && task.scope === "full";
  const fixes = approved && rec ? rec.commands.flatMap((c) => (c.word === "fix" ? [c.parts] : [])) : [];
  const named = new Set(fixes.flatMap((p) => p ?? []));
  const recommends = (n: number) => fixes.includes(null) || named.has(n);
  const plan = (p: Part): Part => (fixUp ? { ...p, state: "planned" } : { ...p, state: "planned", ...(!p.blocking && { recommended: true as const }) });
  const before = new Set(row.parts.map((p) => p.n));
  if (fixUp) row.parts = row.parts.map((p) => (p.state === "listed" && !p.placement ? plan(p) : p));
  else if (fixes.length) row.parts = row.parts.map((p) => (p.state === "listed" && recommends(p.n) ? plan(p) : p));
  if (!result.findings?.length) return;
  const known = new Set(row.parts.filter((p) => p.state !== "dropped").map((p) => `${p.title}\u0000${p.file ?? ""}\u0000${p.line ?? ""}`));
  const taken = new Set(before);
  const free = () => Math.max(0, ...taken) + 1;
  const added: Part[] = [];
  result.findings.forEach((f, i) => {
    const k = `${f.title}\u0000${f.file ?? ""}\u0000${f.line ?? ""}`;
    if (known.has(k)) return;
    known.add(k);
    // The number the commands name it by: the prompt's, else its place after the parts the item had.
    const said = f.n ?? Math.max(0, ...before) + 1 + i;
    const n = taken.has(said) ? free() : said;
    taken.add(n);
    const part: Part = { n, title: f.title, detail: f.detail, source: "review", blocking: f.blocking, ...(f.class && { class: f.class }), file: f.file, line: f.line, ...(f.placement && { placement: f.placement }), taskId: task.id, state: "listed" };
    // Code that belongs upstream is a follow-up, whatever the recommendation says: moving it is not a change to this PR.
    added.push((approved && f.blocking) || ((fixUp || (approved && recommends(said))) && !f.placement) ? plan(part) : part);
  });
  if (added.length) row.parts = [...row.parts, ...added];
}

/**
 * The end of the review a person's command asked to follow (ItemRow.afterReview): a PR's full review, whose findings
 * addFindings planned for the fix-up, or an issue review. An issue review that recommends implementing starts the
 * implementation, with the recommendation's instructions as a part; for `review and plan` it keeps the plan step, which next()
 * runs and asks about. Any other recommendation, or a question (`asks`), comes back to the person.
 */
function reviewEnds(row: ItemRow, task: Task, result: TaskResult, asks: boolean): void {
  if (row.afterReview === null || (row.kind === "pr" ? task.kind !== "review" || task.scope !== "full" : !isIssueReview(task))) return;
  const then = row.afterReview;
  row.afterReview = null;
  if (then === "fix-up" || asks || row.goal !== "review") return;
  const implement = recommendedImplement(result.recommendation);
  if (!implement) return;
  row.parts = withInstructions(row.parts, implement.instructions);
  if (then === "plan") row.afterReview = "plan";
  else row.goal = "implement";
}

/**
 * A task that stops at this head, and what its fix's recommended parts become: the parts of a fix's scope planned only because the
 * full review recommended them are listed again (follow-ups; the merge goes on), and the return says whether the stop still asks.
 * - `cannot` (only a person can clear what stops it): recommended parts alone ask nothing; beside other parts, a fix with a try
 *   left (`triesLeft`) goes on with those only, so a blocker that needs the file asks then (the file may have been needed only
 *   for a part now listed).
 * - `failed-twice`: asks about the other parts only. AutoCraft's own fault (`own`) is tried again under new code (Tries.own), so
 *   its recommended parts stay planned and it asks.
 * - `stalled` (no progress a second time while the parts stay planned): lists them; step() asks.
 */
function fixStops(row: ItemRow, task: Pick<Task, "kind" | "trigger">, stop: { kind: "cannot"; triesLeft: boolean } | { kind: "failed-twice"; own: boolean } | { kind: "stalled" }): boolean {
  if (stop.kind === "failed-twice" && stop.own) return true;
  const { listed, others } = listRecommended(row, task);
  if (stop.kind === "cannot") return !(listed && (!others || stop.triesLeft));
  return !(listed && !others);
}

/** Lists again the planned recommended parts of a fix's scope. `listed`: it listed some; `others`: other parts of its scope stay planned. */
function listRecommended(row: ItemRow, task: Pick<Task, "kind" | "trigger">): { listed: boolean; others: boolean } {
  if (task.kind !== "fix") return { listed: false, others: false };
  const scope = new Set(task.trigger.parts ?? []);
  let listed = false, others = false;
  row.parts = row.parts.map((p) => {
    if (!scope.has(p.n) || p.state !== "planned") return p;
    if (!p.recommended) { others = true; return p; }
    listed = true;
    const { recommended: _r, ...rest } = p;
    return { ...rest, state: "listed" };
  });
  return { listed, others };
}

/** The state and wait the row takes for a next() result. A wait on the same kind and ref keeps its `since`. Pure. */
export function stateOf(n: Next, row: ItemRow): { state: State; wait: Wait | null } {
  switch (n.type) {
    case "start-task": return n.hold === "harness" ? { state: "working", wait: null } : { state: "waiting", wait: keepSince(n.hold, row.wait) };
    case "merge": return { state: "waiting", wait: keepSince(n.hold, row.wait) };
    case "wait": return { state: "waiting", wait: keepSince(n.wait, row.wait) };
    case "ask": return { state: "asking", wait: null };
    case "done": return { state: n.state, wait: null };
  }
}

function keepSince(w: Wait, prev: Wait | null): Wait {
  return prev && prev.kind === w.kind && prev.ref === w.ref ? ({ ...w, since: prev.since } as Wait) : w;
}

/** The Next a row's current state stands for, for a step that changes nothing. */
function nextOfRow(row: ItemRow, why: string): Next {
  if (row.state === "waiting" && row.wait) return { type: "wait", wait: row.wait, effects: [], why };
  const state = row.state === "waiting" ? "idle" : row.state;
  return { type: "done", state, why };
}

const sameWait = (a: Wait | null, b: Wait | null) => (a === null || b === null ? a === b : a.kind === b.kind && a.ref === b.ref);

function sameRow(a: ItemRow, b: ItemRow): boolean {
  const strip = ({ version: _v, updatedAt: _u, ...rest }: ItemRow) => rest;
  return JSON.stringify(strip(a)) === JSON.stringify(strip(b));
}

/**
 * Work a person asked for in their own words (DroppedWork): a pushing task or request of theirs with instructions, or asked after
 * an update. An autorepin is a preset, not their words.
 */
function askedWork(s: Pick<TaskSpec, "pushes" | "requestedBy" | "instruction" | "trigger">): boolean {
  return s.pushes && s.requestedBy !== null && s.requestedBy.login !== AUTO_RULE && !s.trigger.preset && (s.instruction !== null || s.trigger.afterUpdate !== undefined);
}

function droppedOf(s: Pick<TaskSpec, "requestedBy" | "instruction" | "trigger">, why: string, at: string): DroppedWork {
  return { by: s.requestedBy!.login, words: s.trigger.chose ?? s.instruction ?? "", why, at, ...(s.trigger.afterUpdate !== undefined ? { afterUpdate: true as const } : {}) };
}

/** The row with `drops` recorded, on an item approved for merge only (the row itself when nothing is recorded). */
function withDropped(row: ItemRow, drops: readonly DroppedWork[]): ItemRow {
  if (!drops.length || row.approved === null) return row;
  return { ...row, droppedWork: [...(row.droppedWork ?? []), ...drops] };
}

/**
 * The asked work (askedWork) the event's intent ended without running: requests taken out, live tasks cancelled, and tasks that
 * failed for good. A person's own command, answer or withdraw of their own message ends their work on purpose: only its failures
 * count. A request a task's end put back (a carry) is not dropped.
 */
function intentDrops(original: ItemRow, row: ItemRow, it: Intent, event: ItemEvent | null, live: readonly Task[], task: Task | null, cancelled: readonly number[], at: string): DroppedWork[] {
  const deliberate = event?.kind === "command" || event?.kind === "answer" || (event?.kind === "withdraw" && event.from.toLowerCase() === event.by.login.toLowerCase());
  const why = it.dropWhy ?? dropWhyOf(event);
  const out: DroppedWork[] = [];
  if (!deliberate) {
    for (const s of original.requests) if (askedWork(s) && !row.requests.some((r) => sameSpec(r, s))) out.push(droppedOf(s, why, at));
    for (const t of live) if (cancelled.includes(t.id) && askedWork(t)) out.push(droppedOf(t, dropWhyOf(event), at));
  }
  const tasks = task ? [task, ...live.filter((t) => t.id !== task.id)] : live;
  for (const m of it.moves) {
    if (m.patch.state !== "done" || m.patch.outcome !== "failed") continue;
    const failed = tasks.find((t) => t.id === m.id);
    if (!failed || !askedWork(failed) || row.requests.some((r) => sameSpec(r, failed))) continue;
    const summary = (m.patch.result?.summary ?? "").split("\n")[0]!.trim();
    out.push(droppedOf(failed, summary ? t("it failed: {summary}", { summary: summary.length > 200 ? `${summary.slice(0, 199)}…` : summary }) : t("it failed"), at));
  }
  return out;
}

function dropWhyOf(event: ItemEvent | null): string {
  switch (event?.kind) {
    case "withdraw": return t("{login} withdrew it", { login: event.by.login });
    case "head-moved": return event.pusher ? t("{login} pushed {head} to the branch before it ran", { login: event.pusher, head: short(event.head) }) : t("the branch moved to {head} before it ran", { head: short(event.head) });
    case "carry-ended": return t("the pull request could not be carried to a branch of AutoCraft's own: {why}", { why: event.why });
    default: return t("it was dropped before it ran");
  }
}

const sameSpec = (a: TaskSpec, b: TaskSpec) =>
  a.kind === b.kind && a.scope === b.scope && a.instruction === b.instruction && a.requestedBy?.login === b.requestedBy?.login && a.requestedBy?.at === b.requestedBy?.at;

function viaOf(event: ItemEvent | null): Via | null {
  if (!event) return null;
  if (event.kind === "command" || event.kind === "answer" || event.kind === "message" || event.kind === "note" || event.kind === "proposal" || event.kind === "withdraw") return event.by.via;
  if (event.kind === "auto-eligible") return "auto";
  if (event.kind === "migrated") return "migration";
  return null;
}

// ---- the transaction ------------------------------------------------------------------------------------------------------

/** Thrown by a write seam in a re-check's read-only run (`dryDeps`): the step writes, so it runs again under the write lock. */
const WOULD_WRITE = new Error("core: the re-check writes");

/** The seams that write. In a re-check's run on a read snapshot each throws WOULD_WRITE instead. */
const WRITES = ["ensureItemRow", "writeItemRow", "insertEventLine", "insertTask", "moveTask", "insertRun", "answer", "ask", "withdraw", "enqueue",
  "onMainCi", "emit", "releaseEjection", "stopTasks", "endItemSessions", "steerReviews"] as const satisfies readonly (keyof ReduceDeps)[];

function dryDeps(d: ReduceDeps): ReduceDeps {
  const refuse = () => Promise.reject(WOULD_WRITE);
  return { ...d, ...Object.fromEntries(WRITES.map((k) => [k, refuse])) } as ReduceDeps;
}

/**
 * One reducer step for one item: lock the row, load its facts, apply the event (none for a re-check), call next(), and
 * write the state, the event line and the effects, all in one write transaction (I2, I9). A state change sends
 * `item-moved` for the items that wait on this one, after the commit.
 *
 * A re-check (no event) or a READ_FIRST event first runs on a read snapshot, without the write lock: most of them (the sweep,
 * re-check keys, due waits, repeated CI readings) change nothing, and those end there. One that would write runs again in the write transaction, on facts read there.
 *
 * With `afterCommit` "background" (a command) the step returns once its transaction committed: what the commit queued (the
 * late reads and the step they start, the re-checks its emits apply, a stopped task's gate build cancel) may run after it.
 */
function step(...args: Parameters<typeof stepNow>): Promise<Reduced> {
  return section(`reduce ${itemId(args[1])}`, () => stepNow(...args));
}

async function stepNow(db: Db, item: ItemKey, at: string, event: ItemEvent | null, lineKind: EventKind, d: ReduceDeps, pins?: ReadonlyMap<string, string | null>, again = true, afterCommit?: "background"): Promise<Reduced> {
  // An event applied before changes nothing (a reading sent again, an inbox row left behind): found by one read outside a
  // transaction, it ends here, before the prefetches and the write lock; only then is the row read, for the answer. The locked
  // run checks again for one applied in between.
  const known = event && !db.inTransaction() ? eventKeyOf(event) : null;
  if (known && (await d.eventApplied(db, item, known).catch(() => false))) {
    const seen = await db.read(() => d.lockItemRow(db, item)).catch(() => null);
    if (seen) {
      noteStep(lineKind, "applied", false);
      return { item, before: seen.state, after: seen.state, next: nextOfRow(seen, "the event was applied before"), changed: false, line: null };
    }
  }
  // Git and GitHub are read before the transaction: the sensitive-content check of a rule-approved head (GitHub); a step inside a
  // caller's transaction reads it unread.
  if (!db.inTransaction()) await d.prefetchSensitive(db, item, { ruleMayApprove: event?.kind === "auto-eligible", now: at });
  // And a red head's failed logs and unseen workflow diffs (GitHub, git): the transaction holds only database work.
  const headRead = await d.prefetchReads(db, item);
  // And, for someone else's push, which start heads of the running reviews the new head holds (git): a review goes on when it
  // holds its own, and a failed read counts as a rewrite.
  const kept = event?.kind === "head-moved" && !event.own ? await d.reviewStartsUnder(db, item, event.head).catch(() => new Set<string>()) : undefined;
  const later = new Map<string, () => Promise<unknown>>();
  const factsDeps = {
    ...(pins?.size ? { pins } : {}), headRead, readLater: (k: string, read: () => Promise<unknown>) => { if (!later.has(k)) later.set(k, read); },
  };
  // After the commit, outside the transaction: what the facts missed is read, and once it lands the item is reduced again.
  const after = async () => {
    for (const read of later.values()) await read().catch(() => undefined);
    if (later.size > 0 && again) await step(db, item, at, null, "checks-changed", d, undefined, false);
  };
  let appliedBefore = false;
  // The step's body, in its transaction: the write transaction, or a re-check's read snapshot with `dryDeps`.
  const apply = async (d: ReduceDeps): Promise<Reduced> => {
    const key = event ? eventKeyOf(event) : null;
    let row = await d.lockItemRow(db, item);
    let created = false;
    if (!row) {
      if (!event) return { item, before: null, after: "idle", next: { type: "done", state: "idle", why: "the item has no row" }, changed: false, line: null };
      const kind = event.kind === "opened" ? event.itemKind : await d.itemKindOf(db, item);
      if (!kind) return { item, before: null, after: "idle", next: { type: "done", state: "idle", why: "the mirror does not have the item" }, changed: false, line: null };
      await d.ensureItemRow(db, item, kind, at);
      row = await d.lockItemRow(db, item);
      if (!row) throw new Error(`core: no item_state row for ${itemId(item)} after creating it`);
      created = true;
    }
    const original = row;
    const unchanged = (why: string): Reduced => ({ item, before: original.state, after: original.state, next: nextOfRow(original, why), changed: false, line: null });
    if (key && (await d.eventApplied(db, item, key))) { appliedBefore = true; return unchanged("the event was applied before"); }
    const facts0 = await d.loadFacts(db, item, at, factsDeps);
    if (!facts0) return unchanged("the item is not in the mirror or its repo is not tracked");

    // 1. The event's intent.
    let task: Task | null = null;
    let end: RunEnd | null = null;
    let newest: { id: number; open: boolean } | null = null;
    if (event?.kind === "run-ended" || event?.kind === "run-lost" || event?.kind === "task-stranded") {
      task = await d.loadTask(db, event.taskId);
      newest = await d.newestRunOf(db, event.taskId);
    }
    if (event?.kind === "run-ended") end = (await d.loadRun(db, event.runId))?.end ?? null;
    const stops = task && (event?.kind === "run-ended" || event?.kind === "run-lost") ? await d.taskStops(db, task.id, event.runId) : null;
    const dropped = event?.kind === "head-moved" && !event.own && original.kind === "pr" ? await d.droppedPushes(db, original, event.head) : null;
    let startAccepted: boolean | undefined;
    if (task?.headAtStart && end?.end === "outcome" && end.outcome === "pushed" && original.kind === "pr") {
      startAccepted = task.headAtStart === original.acceptedHead || (await d.headAccepted(db, original, task.headAtStart));
    }
    const q0 = facts0.question;
    const causeTask = event?.kind === "answer" && q0?.id === event.questionId && q0.cause.kind === "failed-twice" ? await d.loadTask(db, q0.cause.taskId) : null;
    const tracked = event?.kind === "command" || event?.kind === "answer" ? await d.trackedRepos(db) : undefined;
    let it = event ? applyIntent(original, event, { facts: facts0, task, end, newest, startAccepted, stops, causeTask, dropped, ...(kept?.size ? { kept } : {}), fns: d, ...(tracked ? { tracked } : {}) }) : blank(original);
    let wrote = false;
    if (event?.kind === "answer" && !it.refused) {
      const answered = await d.answer(db, event.questionId, event.by, event.text, event.commands ?? []);
      if (answered) wrote = true;
      else it = { ...blank(original), refused: `${event.by.login} answered a question that was answered already: ${event.text}` };
    }
    const notes: string[] = [];
    let row1 = it.row;
    // A merge call the mechanics no longer carry: back in the queue (next() reads inFlight null).
    if (facts0.kind === "pr" && original.mergeStarted && row1.mergeStarted === original.mergeStarted && !facts0.merge.inFlight && it.merged === null) {
      row1 = { ...row1, mergeStarted: null };
      notes.push("the merge call was lost; back in the merge queue");
    }

    // 2. Its writes, before next() reads the facts again.
    const live = liveList(facts0);
    const cancelIds = it.cancel === "all" ? live.filter((t) => !(t.kind === "review" && t.scope === "post-merge")).map((t) => t.id) : it.cancel;
    const cancelled: number[] = [];
    // Tasks this step ended done: their gate build tasks are cancelled with the cancelled tasks' work (stopTasks).
    const endedDone: number[] = [];
    for (const id of cancelIds) if (await d.moveTask(db, id, LIVE, { state: "cancelled", at })) { wrote = true; cancelled.push(id); }
    for (const m of it.moves) if (await d.moveTask(db, m.id, m.from, m.patch)) { wrote = true; if (m.patch.state === "cancelled") cancelled.push(m.id); else if (m.patch.state === "done") endedDone.push(m.id); }
    row1 = withDropped(row1, intentDrops(original, row1, it, event, liveList(facts0), task, cancelled, at));
    // The reviews someone else's push kept are steered to its head once the step committed: git, the workspace and the calls'
    // leases are reached outside the transaction. A failure leaves them unsteered, and their delta review follows as before.
    const steer = it.steer;
    if (steer && db.inTransaction("write")) {
      db.afterCommit(async () => {
        await d.steerReviews(db, item, steer.taskIds, steer.head).catch((e: unknown) => console.error(`reviews of ${itemId(item)} not steered to ${short(steer.head)}: ${e instanceof Error ? e.message : String(e)}`));
      });
    }
    if (event?.kind === "withdraw") {
      // A Task Runner claimed a queued task between the facts and the move: that task runs on, and a withdraw that ended nothing is refused.
      const claimed = it.moves.filter((m) => !cancelled.includes(m.id)).map((m) => m.id);
      if (claimed.length && claimed.length === it.moves.length && row1.requests.length === original.requests.length) {
        it = { ...it, line: null, refused: `${event.by.login} could not withdraw the message: task ${claimed.join(", ")} already runs on a Task Runner` };
      } else if (claimed.length) notes.push(`task ${claimed.join(", ")} was taken by a Task Runner first and runs on`);
    }
    for (const spec of it.tasks) { await d.insertTask(db, spec, at); wrote = true; }
    if (it.release) {
      const r = it.release, key = { ...item, head: r.head };
      await d.releaseEjection(db, r.by, key, r.batch, r.why);
      wrote = true;
      notes.push(`merge car ${r.batch} set aside (${r.why}); back in the merge queue`);
    }
    let asked: Question | null = null;
    let withdrawn = false;
    if (it.withdraws && facts0.question && facts0.question.state === "open") {
      await d.withdraw(db, facts0.question, it.withdraws, at);
      notes.push(`question withdrawn: ${it.withdraws}`);
      withdrawn = wrote = true;
    }
    if (it.asks.length) {
      if (facts0.question && facts0.question.state === "open" && !withdrawn) await d.withdraw(db, facts0.question, "a newer question replaces it", at);
      asked = await d.ask(db, item, it.asks[0]!, at);
      wrote = true;
    }
    let version = original.version;
    let stored = original;
    if (!sameRow(row1, original)) {
      stored = { ...provisional(row1), updatedAt: at };
      await writeRow(db, d, stored, version);
      version++;
      wrote = true;
    }
    const facts1 = wrote ? await d.loadFacts(db, item, at, factsDeps) : facts0;
    // next() reads the event's row: the stored row's state and wait may be provisional.
    let facts: Facts = withMergeEvent(facts1 ? ({ ...facts1, row: { ...facts1.row, state: row1.state, wait: row1.wait } } as Facts) : { ...facts0, row: row1 }, event);
    // Work asked for after an update whose merge the head will not hold: next() leaves it out, and the step drops it below. On an
    // approved item it is recorded first, so this next() already holds the merge for it.
    const gone = afterUpdateDropped(facts);
    const goneDrops = gone.filter((g) => askedWork(g.request)).map((g) => droppedOf(g.request, t("it needed the default branch merged into the pull request first: {why}", { why: g.why }), at));
    const withGone = withDropped(row1, goneDrops);
    if (withGone !== row1) {
      row1 = withGone;
      facts = { ...facts, row: { ...facts.row, droppedWork: row1.droppedWork } } as Facts;
    }

    // 3. next().
    let n = d.next(facts);
    if (it.merged !== null) n = { type: "done", state: "merged", why: "the merge call returned merged" };
    if (task && !task.trigger.carFix && end?.end === "outcome" && taskData.endsWithoutProgress(task, end.outcome, end.result ?? null) && !taskData.notOursEnd(task, end.outcome, end.result ?? null) && n.type === "start-task" && n.task.taskId === undefined && n.task.kind === task.kind) {
      // The task ended without progress (nothing to do, a reply from a pushing kind, a delta review with no verdict), yet its trigger still holds: that counts as a failed try (design 3.4).
      // A CI fix that found the failure not the PR's is none: next() updates the branch or reruns the failed jobs after it.
      const r = d.retryRule(triesOf(facts0, task), { end: "trigger-holds" }, at);
      if (r.type === "failed-twice") n = { type: "ask", ask: failedTwiceAsk(task, task.id, r.why), why: "no progress twice while its trigger holds" };
    }
    // A task's second failed try asks failed-twice, in the try's own words. A conflict resolved for a merge batch is the exception:
    // next() routes it to the PR's author or the maintainers (check 13), unless AutoCraft's own fault failed it.
    const routed = task?.kind === "conflict" && task.trigger.batchResolve === true && !it.failedTwice?.own;
    if (it.failedTwice && !routed && it.merged === null && !(n.type === "done" && ["merged", "closed", "parked"].includes(n.state))) {
      n = { type: "ask", ask: it.failedTwice.ask, why: "two tries failed at this head" };
    }

    // 4. The result's writes.
    let row2: ItemRow = { ...row1, version };
    const effects: Effect[] = [...it.effects];
    // Work asked for after an update whose merge the head will not hold: next() left the queued work out, and it is dropped; the
    // goal work set with it holds (next() parks the item). One reply per update says which, and why.
    const held = n.type === "done" && n.state === "parked" && !row2.parked ? afterUpdateHeld(facts) : null;
    if (gone.length) row2 = { ...row2, requests: row2.requests.filter((r) => !gone.some((g) => sameSpec(g.request, r))) };
    if (held) row2 = { ...row2, parked: { kind: "hold", by: held.tie.by, at }, updateFirst: { ...held.tie, why: held.why, at } };
    if (gone.length || held) effects.push(...afterUpdateReplies(item, gone, held));
    // The goal work's update reached the head: the tie ends.
    const tie = row2.updateFirst;
    if (tie && tie.why === undefined && facts.kind === "pr" && facts.afterUpdate?.[tie.key]?.state === "holds") row2 = { ...row2, updateFirst: null };
    if (task && task.kind === "review" && task.scope === "post-merge" && end?.end === "outcome" && end.outcome === "replied" && original.state === "merged") {
      effects.push(...await postMergeEffects(db, item, task.id, end.result));
    }
    let queued = row2.mergeQueued;
    let started = false;
    switch (n.type) {
      case "start-task": {
        const spec = n.task;
        const same = spec.taskId === undefined ? liveList(facts).find((t) => t.kind === spec.kind && t.scope === spec.scope && t.headAtStart === spec.headAtStart && t.state === "queued") : undefined;
        let id = spec.taskId ?? same?.id;
        let tries = same?.tries ?? 0;
        if (id === undefined) {
          const inserted = await d.insertTask(db, spec, at);
          id = inserted.id;
          tries = inserted.tries;
          if (spec.requestedBy) {
            const i = row2.requests.findIndex((r) => sameSpec(r, spec));
            if (i >= 0) row2 = { ...row2, requests: row2.requests.filter((_, j) => j !== i) };
          }
          started = true;
        } else if (spec.taskId !== undefined && n.hold === "harness") {
          tries = (await d.loadTask(db, id))?.tries ?? 0;
        }
        if (n.hold === "harness") {
          await d.insertRun(db, { taskId: id, try: tries + 1, runner: null, callId: null, workspaceId: null, claimedAt: at });
          await d.moveTask(db, id, ["queued"], { state: "running", at });
          started = true;
        }
        queued = null;
        break;
      }
      case "merge": {
        if (!queued || queued.head !== n.head) {
          queued = { head: n.head, at };
          effects.push({ item, as: null, key: `request-merge:${itemId(item)}:${n.head}:${at}`, kind: "request-merge", head: n.head });
        }
        break;
      }
      case "ask": {
        const open = facts.question && facts.question.state === "open" ? facts.question : null;
        // next() asks the open question again only when causeHolds read its cause as gone: the open one stays, so a disagreement
        // between the two cannot withdraw and re-ask it on every pass.
        if (open && sameQuestion(open, n.ask)) {
          notes.push(`question ${open.id} stays open: asked again unchanged`);
          queued = null;
          break;
        }
        if (open) await d.withdraw(db, open, n.why, at);
        asked = await d.ask(db, item, n.ask, at);
        queued = null;
        break;
      }
      case "wait":
        effects.push(...n.effects);
        queued = null;
        break;
      case "done":
        queued = null;
        break;
    }
    // Out of the merge queue: the repo's pass is woken to take the PR out of any car that holds it. Compared with the stored row:
    // the provisional row of a hold has the queue cleared already. A landing, and a step on the train's own event, need none.
    const left = original.mergeQueued;
    if (left && !queued && it.merged === null && event?.kind !== "merge-event") {
      effects.push({ item, as: null, key: `leave-merge:${itemId(item)}:${left.head}:${at}`, kind: "leave-merge", head: left.head });
    }
    const { state, wait } = stateOf(n, { ...row2, wait: original.wait });
    // A proposal stays open beside the workflow while its cause holds.
    const offered = !!proposalOf(facts.question) && causeHolds(facts.question!, facts);
    if (facts.question && facts.question.state === "open" && n.type !== "ask" && state !== "asking" && !offered) {
      // New code released its own faults after the question was asked (Facts.released): the tries it named no longer count.
      const q = facts.question;
      const why = q.kind === "failed-twice" && facts.released !== undefined && facts.released > q.askedAt ? `new AutoCraft code tries again what failed for its own fault (${n.why})`
        : proposalOf(q) ? goneWhy(q, facts) : n.why;
      await d.withdraw(db, facts.question, why, at);
      notes.push(`question withdrawn: ${why}`);
    }
    const entering = (s: State) => state === s && original.state !== s;
    if (entering("merged") || entering("closed")) {
      for (const t of liveList(facts)) {
        if (t.kind === "review" && t.scope === "post-merge") continue;
        if (await d.moveTask(db, t.id, LIVE, { state: "cancelled", at })) cancelled.push(t.id);
      }
      row2 = { ...row2, requests: [] };
    }
    // The branches that held the PR's conflict resolutions and car fixes are AutoCraft's own: they go once the PR ended, and so do
    // its car fixes. Those the car that landed it was built with go to the post-merge review.
    let carFixes: { car: number; tip: string; commit: string }[] = [];
    if ((entering("merged") || entering("closed")) && facts.kind === "pr") {
      for (const b of await d.resolutionBranches(db, item)) {
        effects.push({ item, as: null, key: `delete-resolution:${itemId(item)}:${b.remote}:${b.branch}`, kind: "delete-branch", branch: b.branch, remote: b.remote });
      }
      const call = original.mergeStarted?.call;
      const landedBy = entering("merged") && call?.by === "batch" ? call.batch : null;
      carFixes = await d.carFixesEnded(db, item, landedBy ?? null);
    }
    if (entering("merged")) {
      effects.push(...(await d.followUpEffects(db, item, at)));
      const sha = it.merged ?? (event?.kind === "merged" ? event.sha : null) ?? (facts.kind === "pr" ? facts.github.head : null);
      if (sha && (await d.postMergeReviewDue(db, original, sha, { carFixed: carFixes.length > 0 }))) {
        await d.insertTask(db, { item, kind: "review", scope: "post-merge", pushes: false, instruction: null, trigger: carFixes.length ? { carFixes } : {}, requestedBy: null, headAtStart: sha }, at);
        started = true;
      }
    }
    if (cancelled.length || endedDone.length) await d.stopTasks(db, [...cancelled, ...endedDone], at);
    if (entering("parked") || entering("merged") || entering("closed")) await d.endItemSessions(db, item, at, `${itemId(item)} is ${state}`);
    // The pipeline's account follows whether AutoCraft works the item or it waits on a person.
    const assign = assignmentEffect(item, created ? null : { state: original.state, wait: original.wait, goal: original.goal }, { state, wait, goal: row2.goal }, at);
    if (assign) effects.push(assign);
    // I4: no merge is requested while a question is open.
    const send = state === "asking" ? effects.filter((e) => e.kind !== "request-merge") : effects;
    // Effect keys are unique across items: a key that does not name its item would drop the same write on every other item.
    const unnamed = send.find((e) => e.key !== null && !e.key.includes(itemId(e.item)));
    if (unnamed) throw new Error(`effect key ${unnamed.key} does not name its item ${itemId(unnamed.item)}`);
    if (send.length) await d.enqueue(db, send, at);

    const endedNow = state === "merged" || state === "closed";
    if (row2.parts.some((p) => p.suggested)) {
      const pruned = pruneSuggested(row2.parts, facts.kind === "pr" ? (facts.prText ?? null) : null, endedNow, original.parts);
      if (pruned !== row2.parts) row2 = { ...row2, parts: pruned };
    }
    const final: ItemRow = { ...row2, state, wait, parked: state === "parked" ? row2.parked : null, mergeQueued: queued, redMain: facts.kind === "pr" ? facts.redMain : null, updatedAt: at };
    const rowWritten = !sameRow(final, stored);
    if (rowWritten) await writeRow(db, d, final, version);

    // 5. The history line (I9).
    const before = created ? null : original.state;
    const moved = before !== state || !sameWait(original.wait, wait);
    // A PR that stops waiting for its head's dependency manifests without them says so (src/deps/policy.ts).
    const gaveUp = facts.links?.depsGaveUp;
    if (moved && gaveUp && original.wait?.kind === "github" && original.wait.detail.what === "deps") {
      notes.push(`the dependency pins at ${gaveUp.head.slice(0, 7)} could not be read (${gaveUp.fails} tries): it goes on with the pins CI built`);
    }
    const changedAny = wrote || rowWritten || started || send.length > 0 || asked !== null;
    const refused = it.refused;
    // A place the train tells again (the same car, or only its minutes of CI left) keeps no line; only another wait does.
    const placeOnly = event?.kind === "merge-event" && event.event.kind === "car-place";
    const lineDue = moved || (event !== null && LINE_KINDS.includes(event.kind) && !placeOnly) || (event !== null && key !== null && changedAny) || refused !== null;
    let line: string | null = null;
    if (lineDue) {
      const base = refused ?? it.line ?? (event ? eventLine(event, before, state) : recheckLine(lineKind, before, state, wait));
      const extra = [...notes, ...(asked ? [`asks: ${asked.text}`] : [])];
      line = extra.length ? `${base}; ${extra.join("; ")}` : base;
      const id = await d.insertEventLine(db, { item, at, kind: lineKind, actor: event ? actorOf(event) : null, via: viaOf(event), data: event ?? { kind: lineKind }, before, after: state, line }, refused ? null : key);
      if (id === null && key !== null && !refused) throw new Error(`core: event ${key} on ${itemId(item)} was applied by another step`);
    }
    if (before !== state) await d.emit(db, { kind: "item-moved", other: item, state, at, keys: [{ kind: "item", ref: itemId(item) }] });
    // What waits on the items it links to, and a cycle through it, follow its goal, its parking and its ignores: when one of
    // them changes, the items it links to (before and after) and the PRs of a cycle through it hear it.
    const ended = (x: State): boolean => x === "merged" || x === "closed";
    if (final.goal !== original.goal || !!final.parked !== !!original.parked || JSON.stringify(final.ignored) !== JSON.stringify(original.ignored)
      || JSON.stringify(final.after ?? []) !== JSON.stringify(original.after ?? []) || (ended(state) && !ended(original.state))) {
      const ons = new Map<string, ItemKey>();
      for (const f of [facts0, facts]) {
        for (const l of f.links?.waitsOn ?? []) ons.set(itemId(l.item), l.item);
        for (const k of f.links?.cycle?.chain ?? []) if (itemId(k) !== itemId(item)) ons.set(itemId(k), k);
      }
      for (const x of final.ignored) if (x.item) ons.set(itemId(x.item), x.item);
      for (const x of [...(original.after ?? []), ...(final.after ?? [])]) ons.set(itemId(x), x);
      if (ons.size) await d.emit(db, ...[...ons.values()].map((on): ItemEvent => ({ item: on, at, key: `links:${itemId(item)}:${at}`, kind: "links-changed", from: item })));
    }
    return { item, before, after: state, next: n, changed: changedAny || line !== null, line };
  };
  if ((event === null || READ_FIRST.includes(event.kind)) && !db.inTransaction()) {
    // Any failure of the read-only run (a write seam, or a write a loader makes) leaves the answer to the locked run.
    const dry = await db.read(() => apply(dryDeps(d))).catch(() => null);
    if (dry) {
      noteStep(lineKind, "dry", dry.changed);
      await after();
      return dry;
    }
    later.clear();
  }
  // Under the item's domain: the step reads and writes the item's own rows; what it reaches outside them (breaker trips,
  // the merge train's ejections) runs it again under the writer lock (Db.requireWriter).
  const out = await db.write(async () => {
    db.afterCommit(after);
    return await apply(d);
  }, { locks: [itemDomain(item)], ...(afterCommit ? { afterCommit } : {}) });
  noteStep(lineKind, appliedBefore ? "applied" : "locked", out.changed);
  return out;
}

/**
 * A merge event's own step reads what it carries before the history line keeps it: an ejection's failing tests, and the place the
 * train gave the PR at its current head.
 */
function withMergeEvent(f: Facts, event: ItemEvent | null): Facts {
  if (f.kind !== "pr" || event?.kind !== "merge-event") return f;
  const m = event.event;
  const ejected = f.merge.ejected;
  if (m.kind === "ejected" && ejected?.car === m.car) {
    return { ...f, merge: { ...f.merge, ejected: { ...ejected!, failing: m.failing } } };
  }
  if ((m.kind === "car-place" || m.kind === "joined-car") && m.head === f.github.head) {
    const fits = m.place.in === "car" ? f.merge.batch?.id === m.place.car : f.merge.batch === null;
    if (fits) return { ...f, merge: { ...f.merge, place: m.place } };
  }
  return f;
}

/**
 * The row as written before next() runs: the event's intent with a state the table's checks accept (a goal on an idle row,
 * a hold on an open one, a resumed parked row). Only this transaction sees it; the step's final write sets the real state.
 */
function provisional(row: ItemRow): ItemRow {
  if (row.parked) return { ...row, state: "parked", wait: null, mergeQueued: null };
  const fits = row.state !== "parked" && !(row.state === "idle" && row.goal !== null) && (row.mergeQueued === null || row.state === "waiting" || row.state === "working");
  return fits ? row : { ...row, state: "working", wait: null };
}

async function writeRow(db: Db, d: ReduceDeps, row: ItemRow, version: number): Promise<void> {
  if (!(await d.writeItemRow(db, row, version))) throw new Error(`core: item_state ${itemId(row.item)} changed under the row lock (version ${version})`);
}
