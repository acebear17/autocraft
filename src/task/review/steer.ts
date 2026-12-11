// A review kept through someone else's push (src/item/reduce.ts goesOn) is steered to the new head: its live model calls (the
// find passes and the integrator, or the one loop call) are sent the commits after the reviewed head and asked to check their
// findings against the new head and review the new commits as part of the review. A call queued after the steer gets the same
// note in its prompt. When every call took it, the review's result covers the new head (TaskResult.steeredTo) and no delta review
// of those commits follows; any call that could not take it (not leased yet, an older Task Runner, Codex, a lease that ended
// first) leaves the result as it is, and the delta review runs after it as before.
import type { Db } from "../../db/index.ts";
import type { ItemKey } from "../../item/contract.ts";
import type { ReviewSteer, Task } from "../contract.ts";
import { loadSteerRecord, loadTask, saveSteerRecord, updateSteerRecord } from "../../data/task/index.ts";
import { loadCalls, loadSteers } from "../../data/runners/index.ts";
import { getWorkspace } from "../../build/workspaces.ts";
import { readConfig, SETTINGS } from "../../data/control/index.ts";
import { steerCall, type SteerResult } from "../../remote/steer.ts";
import { liveWorkOf } from "../stop.ts";
import { placeInputs, type InputFile, type WorkspaceRef } from "../workspace.ts";
import type { SessionDeps, TurnRequest } from "../session.ts";
import { ownDelta, type Delta, type Unseparated } from "./context.ts";
import { NEW_COMMITS_PATH } from "./prompts.ts";

/** The sender name of the messages, in the call's transcript and in remote_steers. */
export const STEER_SENDER = "review-push";

export type SteerReviewDeps = {
  /** Whether calls are steered at all (setting call_steering). */
  enabled(db: Db): Promise<boolean>;
  /** What the commits from `from` up to `to` changed in the PR's own diff (ownDelta). */
  delta(db: Db, task: Task, from: string, to: string): Promise<Delta | Unseparated>;
  /** Whether the workspace is ready now: a parked one is not resumed for a steer (placeInputs would wait for it up to its ready limit). */
  ready(db: Db, workspaceId: number): Promise<boolean>;
  /** Writes files into the review's workspace (placeInputs). */
  place(db: Db, ws: WorkspaceRef, task: Task, files: InputFile[]): Promise<void>;
  /** Queues a message for a running call (steerCall). */
  steer(db: Db, callId: number, text: string, by: string): Promise<SteerResult>;
  now(): number;
  log(line: string): void;
};

export const steerReviewDeps: SteerReviewDeps = {
  enabled: async (db) => (await readConfig(db, [SETTINGS.callSteering.name])).callSteering,
  delta: (db, task, from, to) => ownDelta(db, task, from, to),
  ready: async (db, id) => (await getWorkspace(db, id))?.state === "ready",
  place: (db, ws, task, files) => placeInputs(db, ws, { task }, files),
  steer: (db, callId, text, by) => steerCall(db, callId, text, by),
  now: () => Date.now(),
  log: (line) => console.log(line),
};

const short = (sha: string): string => sha.slice(0, 8);
const why = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * What a steered call is told: the new head, that /work/src stays at the reviewed head, where the new commits' delta is, and to check
 * its findings against the new head and review the new commits before it reports. A delta review's verdict covers them too.
 */
export function steerNote(record: Pick<ReviewSteer, "from" | "to">, scope: string | null): string {
  return [
    `Someone else pushed new commits to this pull request while you review it: its head is now ${short(record.to)}, on top of ${short(record.from)}, the head you review.`,
    `/work/src stays at ${short(record.from)}. ${NEW_COMMITS_PATH} holds what the new commits changed in the pull request's own diff: each head's diff against its merge base with the base branch, so a merge of the base branch shows only where it changed the pull request's lines; lines marked "(gone)" were in the pull request before and are no longer.`,
    `Before you report, check each of your findings against the new head and drop those the new commits fix, and review the new commits as part of this review, with the same care: report what you find in them as you report the rest, naming the file and the line the new commits give them.`,
    ...(scope === "delta" ? ["Your verdict on whether the commits are accepted covers the new commits too."] : []),
  ].join("\n\n");
}

/**
 * For someone else's push to `head` that kept the running reviews `taskIds`: steers each (steerReview). A failure is logged and
 * leaves that review unsteered, so its delta review follows as before.
 */
export async function steerKeptReviews(db: Db, item: ItemKey, taskIds: readonly number[], head: string, deps: SteerReviewDeps = steerReviewDeps): Promise<void> {
  if (!taskIds.length || !(await deps.enabled(db).catch(() => false))) return;
  for (const id of new Set(taskIds)) {
    try {
      await steerReview(db, id, head, deps);
    } catch (e) {
      deps.log(`review task ${id} of ${item.repo}#${item.number} not steered to ${short(head)}: ${why(e)}`);
    }
  }
}

/**
 * Steers the running review `taskId` to `to`. Its newest open run keeps the steer record. Commits that leave the PR's own diff as it
 * was (a merge of the base branch, a rebase) are covered with no message, as a delta review accepts them without a model call;
 * commits that cannot be told apart from the rest of the PR, a run with no workspace yet, or a workspace that is not ready (the
 * launcher parks it while the run waits on a queued call, which the steer could not reach, and the push's step must not wait for it
 * to come back), record nothing. Otherwise the delta is placed in the workspace, the record is saved, and only then are the live calls listed and steered: a call queued after the
 * save carries the note in its prompt (steerTracker). A later push replaces the record. Returns the record, or null.
 */
export async function steerReview(db: Db, taskId: number, to: string, deps: SteerReviewDeps = steerReviewDeps): Promise<ReviewSteer | null> {
  const task = await loadTask(db, taskId);
  if (!task || task.state !== "running" || task.kind !== "review" || task.pushes || task.headAtStart === null || task.headAtStart === to) return null;
  const from = task.headAtStart;
  const work = await liveWorkOf(db, task);
  const run = work.runs.at(-1);
  if (!run) return null;
  const d = await deps.delta(db, task, from, to);
  if ("unseparated" in d) {
    deps.log(`review task ${taskId} not steered to ${short(to)}: the commits after ${short(from)} cannot be told apart from the rest of the pull request (${d.unseparated})`);
    return null;
  }
  if (!d.delta) {
    const record: ReviewSteer = { from, to, at: deps.now(), calls: [], missed: [], done: true, unchanged: true };
    return (await saveSteerRecord(db, run.id, record)) ? record : null;
  }
  const ws = run.workspaceId ?? work.sessions.find((s) => s.workspaceId !== null)?.workspaceId ?? null;
  if (ws === null) {
    deps.log(`review task ${taskId} not steered to ${short(to)}: its run has no workspace yet`);
    return null;
  }
  if (!(await deps.ready(db, Number(ws)))) {
    deps.log(`review task ${taskId} not steered to ${short(to)}: its workspace is not ready (parked, or not running)`);
    return null;
  }
  await deps.place(db, { id: ws, repo: task.item.repo, head: from }, task, [{ path: NEW_COMMITS_PATH, text: d.delta }]);
  const record: ReviewSteer = { from, to, at: deps.now(), calls: [], missed: [] };
  if (!(await saveSteerRecord(db, run.id, record))) return null;
  const { callIds } = await liveWorkOf(db, task);
  const text = steerNote(record, task.scope);
  for (const id of callIds) {
    const r = await deps.steer(db, id, text, STEER_SENDER).catch((e: unknown): SteerResult => ({ delivered: false, reason: why(e) }));
    if ("queued" in r) record.calls.push({ id, seq: r.seq });
    else {
      record.missed.push(id);
      deps.log(`review task ${taskId}: call ${id} not steered to ${short(to)}: ${r.reason}`);
    }
  }
  record.done = true;
  // The run's executor may have marked the record meanwhile (SteerTracker): only what the steer found is added to it.
  const saved = await updateSteerRecord(db, run.id, (cur) => (cur.at === record.at && cur.to === record.to ? { ...cur, calls: record.calls, missed: record.missed, done: true } : null));
  return saved ? record : null;
}

/**
 * What a review run's executor knows of its own calls under a steer record: `wrap` wraps the session's turn, and `steeredTo` reads
 * at the run's end the head its result covers.
 */
export type SteerTracker = { wrap(turn: SessionDeps["turn"]): SessionDeps["turn"]; steeredTo(): Promise<string | null> };

/**
 * The steering of one review run's executor. A turn asked while the run has a steer record (and its commits change the PR's own
 * diff) gets the record's note: a fresh call in its prompt, a follow-up only when the session it continues was neither steered nor
 * noted; the prompt of a fresh call a follow-up falls back to always has it. When a turn returns, a call that took no note of the
 * record then in force and is not among its steered calls (it ran while the record was being written) marks that record `untaken`;
 * a turn whose calls all took the note marks it `informed`. The marks are kept in the record, so a run that parked or restarted
 * in between still knows them. An adopted call (queued before a restart) is informed only when the record steered it; the fresh
 * call it falls back to gets the note, so a turn that ran as that one is informed. A record that cannot be read or marked counts
 * as not covered: `steeredTo` then claims nothing.
 *
 * `steeredTo`: the record's new head when its writing ended (`done`) and the commits leave the own diff as it was, or else nothing was
 * missed, no call ran past it uninformed, every steered call's message was delivered to the lease that produced the call's reply
 * (a call run again on a later lease did not read it), and at least one call took the new commits.
 */
export function steerTracker(db: Db, task: Task, runId: number, read: () => Promise<ReviewSteer | null> = () => loadSteerRecord(db, runId)): SteerTracker {
  // The record (its `at`) each call of this executor took the note of, for a follow-up that continues one of them.
  const informed = new Map<number, number>();
  let unsure = false;
  // `read`: the record as it is now (the run's kept rows, src/task/run-rows.ts, look again for each read).
  const active = async (): Promise<ReviewSteer | null> => {
    const r = await read().catch(() => { unsure = true; return undefined; });
    return r && !r.unchanged ? r : null;
  };
  const steered = (r: ReviewSteer, id: number): boolean => r.calls.some((c) => c.id === id);
  /** Marks the record `at` in the store; a record that is gone or was replaced needs none, any other failure is unsure. */
  const mark = async (at: number, marks: Pick<ReviewSteer, "untaken" | "informed">): Promise<void> => {
    let replaced = false;
    const ok = await updateSteerRecord(db, runId, (cur) => { if (cur.at !== at) { replaced = true; return null; } return { ...cur, ...marks }; }).catch(() => false);
    if (!ok && !replaced && marks.untaken) unsure = true;
  };
  const wrap = (inner: SessionDeps["turn"]): SessionDeps["turn"] => async (o: TurnRequest) => {
    const r = await active();
    const adopted = o.adopt === undefined ? null : Number(o.adopt);
    const ids: number[] = adopted === null ? [] : [adopted];
    const notes = o.notes;
    let req: TurnRequest = {
      ...o, queued: async (id) => { ids.push(Number(id)); await o.queued?.(id); },
      ...(notes && { notes: { ...notes, told: (id: string) => { ids.push(Number(id)); notes.told?.(id); } } }),
    };
    // The record each call of this turn is informed of; null: none.
    let at: number | null = null;
    if (r && adopted !== null) req = { ...req, freshNote: steerNote(r, task.scope) };
    else if (r) {
      at = r.at;
      const note = steerNote(r, task.scope);
      const from = o.resume === null ? null : Number(o.resume);
      const carried = from !== null && (steered(r, from) || informed.get(from) === r.at);
      // A follow-up that falls back to a fresh call queues `fresh` (or else its own prompt): that call takes the note too.
      const fresh = o.fresh !== undefined ? `${o.fresh}\n\n${note}` : carried ? `${o.prompt}\n\n${note}` : undefined;
      req = { ...req, ...(!carried && { prompt: `${o.prompt}\n\n${note}` }), ...(fresh !== undefined && { fresh }) };
    }
    const reply = await inner(req);
    ids.push(Number(reply.callId));
    // Another call than the adopted one replied: the adopted one fell back to a fresh call, which got the note.
    if (r && adopted !== null) at = steered(r, adopted) || Number(reply.callId) !== adopted ? r.at : null;
    const now = await active();
    let late = false;
    for (const id of new Set(ids)) {
      if (at !== null) informed.set(id, at);
      if (now && at !== now.at && !steered(now, id)) late = true;
    }
    if (at !== null) await mark(at, { informed: true });
    if (now && late) await mark(now.at, { untaken: true });
    return reply;
  };
  return {
    wrap,
    steeredTo: async () => {
      const r = await loadSteerRecord(db, runId).catch(() => null);
      if (!r?.done) return null;
      if (r.unchanged) return r.to;
      if (unsure || r.missed.length || r.untaken) return null;
      if (r.calls.length) {
        const calls = await loadCalls(db, r.calls.map((c) => c.id));
        const messages = new Map<number, Awaited<ReturnType<typeof loadSteers>>>();
        for (const c of r.calls) {
          if (!messages.has(c.id)) messages.set(c.id, await loadSteers(db, c.id));
          const m = messages.get(c.id)!.find((x) => x.seq === c.seq);
          // A call whose lease ended and was run again on another lease started from its original bundle: its message went to the first.
          const leasedAt = calls.get(c.id)?.leasedAt ?? null;
          if (m?.state !== "delivered" || leasedAt === null || leasedAt > m.createdAt) return null;
        }
      }
      return r.calls.length || r.informed || [...informed.values()].includes(r.at) ? r.to : null;
    },
  };
}
