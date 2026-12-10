// Event intake (design 2.6): the one entry point emitters call (mirror, runners, pods, switches, sign-ins, due times,
// merge events). It runs nothing while core_v2 is off. Inside a write transaction the events are stored with it (the
// inbox, src/data/item/inbox.ts), so a crash after the commit or a failed reduce loses none: the item step applies what
// is left. T1.3.
import type { Db } from "../db/index.ts";
import { noteUnits } from "../db/path-meter.ts";
import { readConfig, SETTINGS } from "../data/control/index.ts";
import { addInbox, claimDueInbox, findInbox, inboxTries, releaseInbox, removeInbox, removeInboxEvent, removeInboxMany, resumeInbox, retryInbox, type InboxRow } from "../data/item/index.ts";
import { INFRA_BACKOFF_MS } from "../task/contract.ts";
import type { CloseWaitKind } from "../merge/train/types.ts";
import { noteEmit, underEmitter } from "./step-stats.ts";
import { REVIEWS_READ } from "../merge/writer-reviews.ts";
import { INBOX_LEASE_MS, itemId, type Event, type EventKind, type ItemEvent, type RecheckEvent, type State, type Wait } from "./contract.ts";
import type { RecheckRounds } from "./reduce.ts";

/**
 * Hands events to the reducer. Inside a write transaction they are stored with it and applied once it has committed, so an
 * emitter's own write never waits on the reducer, a rolled-back write sends nothing, and a crash in between leaves them to
 * the item step. Outside one they are applied at once. An event the reducer fails on is kept, in one inbox row however often it
 * fails or is sent again, and tried again on the retry series (INFRA_BACKOFF_MS); a failure never reaches the emitter.
 */
export async function emit(db: Db, ...events: Event[]): Promise<void> {
  if (!events.length || !(await coreOn(db))) return;
  await emitOn(db, events);
}

/**
 * emit() for a caller that read the core's switch itself and found it on: one that reads it before its write, so the setting's
 * row stays out of what the write reads.
 */
export async function emitOn(db: Db, events: readonly Event[]): Promise<void> {
  if (!events.length) return;
  noteEmit(events);
  const at = new Date().toISOString();
  if (db.inTransaction("write")) {
    const ids = await addInbox(db, events, at, new Date(Date.parse(at) + INBOX_LEASE_MS).toISOString());
    db.afterCommit(() => applyPage(db, events, ids));
    return;
  }
  for (const e of events) await applyOne(db, e, { id: null, tries: 0 });
}

/**
 * Applies the inbox rows due by `now` (a commit that never applied its events, a retry come due). Returns how many it
 * applied. Called by the item step (src/runner/core-steps.ts). `timeUp`: true once the step's job used its slice of its deadline;
 * the drain then starts no further row, and the rows it claimed and did not start are due again at once. A re-check goes in parts
 * (applyInParts): a part the deadline stopped keeps where it got to on its row, and the next drain goes on from there.
 */
export async function drainInbox(db: Db, now: string, limit = 200, o: { timeUp?: () => Promise<boolean> } = {}): Promise<number> {
  if (!(await coreOn(db))) return 0;
  const rows = await claimDueInbox(db, now, new Date(Date.parse(now) + INBOX_LEASE_MS).toISOString(), limit);
  let applied = 0;
  const done: typeof rows = [];
  for (const [i, r] of rows.entries()) {
    if (o.timeUp && (await o.timeUp())) {
      await releaseInbox(db, rows.slice(i).map((x) => x.id), now);
      break;
    }
    const parts = isRecheck(r.event) && r.event.kind !== "runner-changed";
    const result = parts ? await applyInParts(db, r.event as RecheckEvent, r, now, o.timeUp) : await applyOne(db, r.event, { id: r.id, tries: r.tries });
    if (result === true) { applied++; done.push(r); }
    if (result === "stopped") {
      await releaseInbox(db, rows.slice(i + 1).map((x) => x.id), now);
      break;
    }
  }
  // For the `core-inbox` round (src/runner/core-steps.ts itemStep): the rows applied, aged from when each was stored. A row kept
  // for a retry counts when it is applied.
  const t = Date.now();
  noteUnits(applied, { ages: done.flatMap((r) => (r.createdAt ? [t - Date.parse(r.createdAt)] : [])) });
  return applied;
}

/**
 * Applies a stored re-check from where an earlier part stopped (RecheckRounds): true when every item was tried and the row is
 * deleted; "stopped" when `timeUp` ended the part, which leaves the row due again at `now` with where it got to; false when the
 * re-check failed, which keeps the row for a retry (keep), also with where it got to.
 */
async function applyInParts(db: Db, e: RecheckEvent, row: InboxRow, now: string, timeUp?: () => Promise<boolean>): Promise<boolean | "stopped"> {
  const { reduce } = await import("./reduce.ts");
  const from = row.resumeAfter ?? null;
  // The row's claim lasts INBOX_LEASE_MS: a part that runs longer takes it again (with where it got to) before it runs out, so no
  // other drain starts the same re-check meanwhile.
  let leaseEnds = Date.now() + INBOX_LEASE_MS;
  const rounds: RecheckRounds = {
    after: from,
    stop: async () => {
      if (Date.now() > leaseEnds - INBOX_LEASE_MS / 5) {
        leaseEnds = Date.now() + INBOX_LEASE_MS;
        await resumeInbox(db, row.id, rounds.after, new Date(leaseEnds).toISOString());
      }
      return timeUp ? await timeUp() : false;
    },
  };
  try {
    await underEmitter(e, () => reduce(db, e, { rounds }));
  } catch (err) {
    if (rounds.after !== from) await resumeInbox(db, row.id, rounds.after, now).catch(() => {});
    await keep(db, e, { id: row.id, tries: row.tries }, err);
    return false;
  }
  if (!rounds.done) {
    await resumeInbox(db, row.id, rounds.after, now);
    return "stopped";
  }
  try {
    await removeInbox(db, row.id);
  } catch {
    // Applied: a row left behind is applied again from where it got to, which changes nothing.
  }
  return true;
}

type InboxRef = { id: number | null; tries: number };

/**
 * Applies the events a write committed with their inbox rows `ids` (in the events' order). The item events of the kinds a page
 * carries (FOLDS) go to the reducer together, each item's in one step (reduceBatch), and their rows are deleted in one statement;
 * an item that failed keeps its rows for a retry. An item with an event of another kind, and the re-check events, are applied one
 * by one after them, in order. When the page's reads fail, every event is applied one by one.
 */
async function applyPage(db: Db, events: readonly Event[], ids: readonly number[]): Promise<void> {
  const { FOLDS, reduceBatch } = await import("./reduce.ts");
  const groups = new Map<string, { item: ItemEvent["item"]; events: ItemEvent[]; rows: InboxRef[] }>();
  const rest: [Event, InboxRef][] = [];
  for (const [i, e] of events.entries()) {
    const row = { id: ids[i] ?? null, tries: 0 };
    if (!isItemEvent(e)) { rest.push([e, row]); continue; }
    const id = itemId(e.item);
    const g = groups.get(id) ?? groups.set(id, { item: e.item, events: [], rows: [] }).get(id)!;
    g.events.push(e);
    g.rows.push(row);
  }
  const page = [...groups.values()].filter((g) => g.events.every((e) => FOLDS.includes(e.kind)));
  const alone = [...groups.values()].filter((g) => !page.includes(g));
  if (page.length) {
    const done = await reduceBatch(db, page.map((g) => ({ item: g.item, events: g.events }))).catch((err: unknown) => {
      console.error(`core: the page of ${page.length} items was not applied together; each event is applied alone: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    });
    if (!done) {
      for (const g of page) for (const [i, e] of g.events.entries()) await applyOne(db, e, g.rows[i]!);
    } else {
      const applied: number[] = [];
      for (const g of page) {
        const err = done.has(itemId(g.item)) ? done.get(itemId(g.item)) : new Error("not reduced");
        if (err === null) applied.push(...g.rows.flatMap((r) => (r.id !== null ? [r.id] : [])));
        else for (const [i, e] of g.events.entries()) await keep(db, e, g.rows[i]!, err);
      }
      try {
        await removeInboxMany(db, applied);
      } catch {
        // Applied: rows left behind are applied again, which changes nothing (eventKeyOf).
      }
    }
  }
  for (const g of alone) for (const [i, e] of g.events.entries()) await applyOne(db, e, g.rows[i]!);
  for (const [e, row] of rest) await applyOne(db, e, row);
}

/**
 * Keeps an event the reducer failed on for a retry on the INFRA_BACKOFF_MS series. An event has one row (addInbox): one that had
 * none gets it, or finds the row an earlier failure of the same event left. The retry series counts the first failure, the drain's
 * retries and a copy stored again in a write; a failed copy sent without a row id (a resend) leaves a row that has failed as it is.
 */
async function keep(db: Db, e: Event, row: InboxRef, err: unknown): Promise<void> {
  const error = err instanceof Error ? err.message : String(err);
  const at = new Date().toISOString();
  const where = `${e.kind}${isItemEvent(e) ? ` on ${e.item.repo}#${e.item.number}` : ""}`;
  try {
    const kept = row.id === null ? await findInbox(db, e) : null;
    // The task step sends a lost run end again on each of its jobs: counted, those would use up the series before its backoffs.
    if (kept && kept.tries > 0) {
      console.error(`core: event ${where} not applied again; its inbox row keeps its retries: ${error}`);
      return;
    }
    const id = row.id ?? kept?.id ?? (await addInbox(db, [e], at, new Date(Date.parse(at) + INBOX_LEASE_MS).toISOString()))[0];
    if (id === undefined) throw new Error("no inbox row");
    // The row may hold earlier failures of the same event (a copy emitted again): its tries go on from there.
    const tries = Math.max(row.tries, await inboxTries(db, id)) + 1;
    const nextAt = tries <= INFRA_BACKOFF_MS.length ? new Date(Date.parse(at) + INFRA_BACKOFF_MS[tries - 1]!).toISOString() : null;
    console.error(`core: event ${where} not applied (try ${tries})${nextAt ? `; tried again at ${nextAt}` : "; kept until new code"}: ${error}`);
    await retryInbox(db, id, { tries, nextAt, at, error });
  } catch (failed) {
    console.error(`core: event ${where} not applied: ${error}`);
    console.error(`core: event ${e.kind} could not be kept for a retry: ${failed instanceof Error ? failed.message : String(failed)}`);
  }
}

/** The events the task step sends again when their run's end was not applied (src/runner/core-steps.ts taskStep). */
const RESENT: readonly EventKind[] = ["run-ended", "run-lost"];

/** Applies one event; its inbox row is deleted once applied, or kept for a retry (keep). */
async function applyOne(db: Db, e: Event, row: InboxRef): Promise<boolean> {
  // Loaded when an event is applied: emitters (the mirror, runners, the GitHub writer) sit below the item core, and a static
  // import would make every module that reads them load the whole core (an import cycle).
  const { reduce } = await import("./reduce.ts");
  try {
    await underEmitter(e, () => reduce(db, e));
  } catch (err) {
    await keep(db, e, row, err);
    return false;
  }
  try {
    if (row.id !== null) await removeInbox(db, row.id);
    // A resent run end that applied now ends the row its earlier failures left, which would otherwise show as failed.
    else if (RESENT.includes(e.kind)) await removeInboxEvent(db, e);
  } catch {
    // Applied: a row left behind is applied again, which changes nothing (eventKeyOf).
  }
  return true;
}

async function coreOn(db: Db): Promise<boolean> {
  return (await readConfig(db, [SETTINGS.coreV2.name])).coreV2;
}

export function isRecheck(event: Event): event is RecheckEvent {
  return "keys" in event;
}

export function isItemEvent(event: Event): event is ItemEvent {
  return "item" in event;
}

/**
 * The identity of an event whose second application would change something again (a run end counts a try, a head move
 * cancels tasks): the event's own `key` when the emitter gave one, else one derived from what names it. Null for events
 * that are idempotent as they are (checks changed, a merge refusal): applying them twice leaves the row as once.
 */
export function eventKeyOf(event: ItemEvent): string | null {
  if (event.key) return event.key;
  switch (event.kind) {
    case "head-moved": return `head:${event.head}`;
    case "run-claimed": return `run-claimed:${event.runId}`;
    case "run-ended": return `run-ended:${event.runId}`;
    case "run-lost": return `run-lost:${event.runId}`;
    case "task-stranded": return `task-stranded:${event.taskId}:${event.runId ?? "none"}`;
    case "answer": return `answer:${event.questionId}`;
    case "merged": return "merged";
    case "closed": return `closed:${event.at}`;
    case "reopened": return `reopened:${event.at}`;
    case "auto-eligible": return `auto-eligible:${event.at}`;
    case "effect-failed": return `effect-failed:${event.effectId}`;
    case "comment": return `comment:${event.commentId}`;
    case "files-read": return `files:${event.head}`;
    case "merge-event": {
      const m = event.event;
      if (m.kind === "merged") return `merge:merged:${m.sha}`;
      if (m.kind === "merge-started") return `merge:started:${m.head}:${m.call.by === "job" ? `job:${m.call.job.id}:${m.call.job.resumes}` : `batch:${m.call.batch}`}`;
      return null;
    }
    default: return null;
  }
}

/** The person or thing that caused an event, for item_events.actor. */
export function actorOf(event: ItemEvent): string | null {
  switch (event.kind) {
    case "command": case "answer": case "message": case "note": case "proposal": case "withdraw": return event.by.login;
    case "head-moved": return event.own ? null : event.pusher;
    case "comment": return event.author;
    case "review-submitted": return event.reviewer;
    case "merged": case "closed": return event.by;
    case "run-claimed": return event.runner;
    case "merge-event": return event.event.kind === "merged" ? event.event.by : null;
    default: return null;
  }
}

const short = (sha: string) => sha.slice(0, 7);

/** What the merge train's close rule waits for (CloseWait), as words. */
export function closeWords(kind: CloseWaitKind): string {
  switch (kind) {
    case "quiet": return "a quiet time after the last approval";
    case "hold": return "the oldest PR's hold limit";
    case "pace": return "the pace between cars";
    case "value": return "enough PRs to be worth a car";
    case "slots": return "a running car to finish";
    case "repin": return "the repin of the car ahead";
    case "red": return "the failed car ahead to be resolved";
    case "publish": return "cars to publish again";
  }
}

const STATE_WORDS: Record<State, string> = {
  idle: "Not started", working: "Working", waiting: "Waiting", asking: "Needs answer", parked: "Parked", merged: "Merged", closed: "Closed",
};

function what(event: ItemEvent): string {
  switch (event.kind) {
    case "opened": return event.itemKind === "pr" ? "Pull request opened" : "Issue opened";
    case "head-moved": return event.own ? `AutoCraft pushed ${short(event.head)}` : `${event.pusher ?? "Someone"} pushed ${short(event.head)}`;
    case "checks-changed": return `Checks changed at ${short(event.head)}`;
    case "files-read": return `Files read at ${short(event.head)}`;
    case "draft-changed": return event.draft ? "Marked as draft" : "Marked ready for review";
    case "base-changed": return `Base changed to ${event.base}`;
    case "mergeable-changed": return event.mergeable === "mergeable" ? "GitHub reports the branch can merge" : event.mergeable === "conflicting" ? "GitHub reports a conflict" : "GitHub has no merge state yet";
    case "comment": return `${event.author} commented`;
    case "review-submitted": return event.state === REVIEWS_READ ? "The reviews were read from GitHub again" : `${event.reviewer} reviewed (${event.state.toLowerCase().replace(/_/g, " ")})`;
    case "merged": return event.by ? `Merged by ${event.by}` : "Merged";
    case "closed": return event.by ? `Closed by ${event.by}` : "Closed";
    case "reopened": return "Reopened; goal and approval cleared";
    case "command": return `${event.by.login}: ${event.text}`;
    case "answer": return `${event.by.login} answered: ${event.text}`;
    case "message": return `${event.by.login}: ${event.text}`;
    case "reply": return event.text;
    case "note": return `${event.by.login}: ${event.text}`;
    case "proposal": return `${event.by.login}: ${event.text}`;
    case "withdraw": return `${event.by.login} withdrew ${event.from === event.by.login ? "their" : `${event.from}'s`} message`;
    case "auto-eligible": return "Started by the automatic merge rule";
    case "permissions-granted": return `GitHub permissions on ${event.owner} changed; the refused push is tried again`;
    case "carried": return `Carries ${event.from.repo}#${event.from.number} by ${event.author ?? "its author"}, whose commits it keeps`;
    case "carry-ended": return `Not carried to a pull request of AutoCraft's own: ${event.why}`;
    case "carry-back": return `${event.to.repo}#${event.to.number} was closed; the work goes on here`;
    case "links-changed": return event.from.repo === event.item.repo && event.from.number === event.item.number ? "Its dependency links changed" : `${event.from.repo}#${event.from.number} changed its dependency links or its work`;
    case "run-claimed": return event.runner ? `Task ${event.taskId} claimed by ${event.runner}'s Task Runner` : `Task ${event.taskId} started`;
    case "run-ended": return event.cancelled ? `Task ${event.taskId} ended: it was cancelled while it ran` : `Task ${event.taskId} ended`;
    case "run-lost": return `Task ${event.taskId} lost (${event.layer}): ${event.error}`;
    case "task-stranded": return `Task ${event.taskId} was running with no run; the sweep ended its try`;
    case "effect-failed": return `Could not ${event.effect.replace(/-/g, " ")}: ${event.error}`;
    case "sweep": return "Re-checked by the sweep";
    case "migrated": return "Moved to the new core";
    case "merge-event": {
      const m = event.event;
      switch (m.kind) {
        case "merged": return m.by ? `Merged as ${m.by} (${short(m.sha)})` : `Merged (${short(m.sha)})`;
        case "refused": return `Merge refused: ${m.reason}`;
        case "merge-started": return `Merge started at ${short(m.head)}`;
        case "dry-run": return `Dry run: ${m.would}`;
        case "joined-car": return `Joined car ${m.place.index} of the landing queue`;
        case "left-car": return `Left its merge car: ${m.reason}`;
        case "ejected": return `Ejected from its merge car: ${m.reason}`;
        case "needs-resolution": return `Does not merge onto ${short(m.base)} in the landing queue: its conflict is resolved there`;
        case "car-fix-ended": return `Its merge car no longer waits for the triage of its failure: ${m.reason}`;
        case "needs-car-fix": return `Its merge car failed with no pull request named in the log: a model triages the failure on the car and fixes it where the fix is clear, kept with this pull request`;
        case "car-place": return m.place.in === "car" ? `Car ${m.place.index} in the landing queue`
          : m.place.wait.kind === "unreadable" ? `In the landing queue: cars are built without it because ${m.place.wait.why}`
          : m.place.wait.kind === "resolution" ? `In the landing queue: its conflict resolution waits for #${m.place.wait.behind}'s, whose changes conflict with its own`
          : `In the landing queue: the next car waits for ${closeWords(m.place.wait.kind)}`;
      }
    }
  }
}

function transition(before: State | null, after: State): string {
  return before === after ? "" : `; now ${STATE_WORDS[after]}`;
}

/** The sentence people read for a state change caused by an event (item_events.line), in English for i18n. */
export function eventLine(event: ItemEvent, before: State | null, after: State): string {
  return `${what(event)}${transition(before, after)}`;
}

/** The sentence for a re-check or sweep that changed the item's state or wait. */
export function recheckLine(kind: EventKind, before: State | null, after: State, wait: Wait | null): string {
  const cause = kind === "sweep" ? "Re-checked by the sweep" : `Re-checked (${kind.replace(/-/g, " ")})`;
  return `${cause}${wait ? `; now waiting (${wait.kind})` : transition(before, after)}`;
}

/** The event kinds that always write a history line, even without a state change. */
export const LINE_KINDS: readonly EventKind[] = ["command", "answer", "message", "reply", "note", "proposal", "withdraw", "head-moved", "run-ended", "merge-event", "merged", "closed", "reopened"];
