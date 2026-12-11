// Reads and writes of item_sessions (design 8.1; takes over fix_sessions), and the few task and run columns the session
// itself sets: which session a task ran in, and the call and workspace of a run. T1.5. Each write here is one statement on one row
// (a compare-and-set, an insert the unique index guards), run as a row write (src/db/rows.ts): it takes no writer lock, so the
// session's turns, a park and a resume never wait for the writes of other items.
import type { Compilable } from "kysely";
import type { Db } from "../../db/index.ts";
import { takeRepliesQuery } from "../runners/calls-read.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import type { ItemKey } from "../../item/contract.ts";
import type { ItemSession, Outcome, PassRecord, ReviewSteer, SessionForm, TaskKind, TaskResult } from "../../task/contract.ts";
import { STOPPED_LAYERS } from "./stops.ts";
import { atomically, retryRows } from "../../db/rows.ts";

type Raw = Record<string, any>;
const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const parse = <T>(v: unknown): T | null => {
  if (typeof v !== "string") return null;
  try { return JSON.parse(v) as T; } catch { return null; }
};

const sessionOf = (r: Raw): ItemSession => ({
  id: Number(r.id), item: { repo: r.repo, number: Number(r.number) }, form: r.form === "push" ? "push" : "read-only",
  workspaceId: str(r.workspace_id), head: str(r.head), lastCallId: str(r.last_call_id), state: r.state === "live" ? "live" : "ended",
  turns: Number(r.turns), cost: Number(r.cost), startedAt: r.started_at, endedAt: str(r.ended_at),
});

/** The item's live session of `form`; for the read-only form, the newest. 1 statement. */
export async function liveSession(db: Db, item: ItemKey, form: SessionForm): Promise<ItemSession | null> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("main.item_sessions").selectAll().where("repo", "=", item.repo).where("number", "=", item.number)
    .where("form", "=", form).where("state", "=", "live").orderBy("id", "desc").limit(1));
  return r ? sessionOf(r) : null;
}

/** Inserts a live session; the unique index refuses a second live pushing session for the item. 1 statement. */
export async function insertSession(db: Db, s: Omit<ItemSession, "id" | "state" | "turns" | "cost" | "endedAt">): Promise<ItemSession> {
  const q = queryDb(db);
  const r = await retryRows(db, () => atomically(db, 1, async () => await q.get(q.k.insertInto("main.item_sessions").values({
    repo: s.item.repo, number: s.item.number, form: s.form, workspace_id: s.workspaceId, head: s.head, last_call_id: s.lastCallId,
    state: "live", turns: 0, cost: 0, started_at: s.startedAt, ended_at: null,
  }).returningAll())));
  if (!r) throw new Error(`item session of ${s.item.repo}#${s.item.number} not inserted`);
  return sessionOf(r);
}

/** Moves a live session on; false when it was not live. 1 statement. */
export async function updateSession(db: Db, id: number, patch: SessionPatch): Promise<boolean> {
  const q = queryDb(db);
  const r = await retryRows(db, () => atomically(db, 1, async () => await q.get(sessionUpdate(db, id, patch).returning("id"))));
  return !!r;
}

type SessionPatch = { workspaceId?: string | null; head?: string | null; lastCallId?: string | null; addTurns?: number; addCost?: number };

/** The statement of updateSession. */
const sessionUpdate = (db: Db, id: number, patch: SessionPatch) => queryDb(db).k.updateTable("main.item_sessions").set((eb) => ({
  ...(patch.workspaceId !== undefined && { workspace_id: patch.workspaceId }),
  ...(patch.head !== undefined && { head: patch.head }),
  ...(patch.lastCallId !== undefined && { last_call_id: patch.lastCallId }),
  turns: eb("turns", "+", patch.addTurns ?? 0),
  cost: eb("cost", "+", patch.addCost ?? 0),
})).where("id", "=", id).where("state", "=", "live");

/**
 * Ends a live session once: the workspace the ended row held (which a workspace request may have set after the caller read
 * the session), or null when it had ended. 1 statement.
 */
export async function endSessionRow(db: Db, id: number, at: string): Promise<{ workspaceId: string | null } | null> {
  const q = queryDb(db);
  const r = await retryRows(db, () => atomically(db, 1, async () => await q.get(q.k.updateTable("main.item_sessions").set({ state: "ended", ended_at: at })
    .where("id", "=", id).where("state", "=", "live").returning(["id", "workspace_id"]))));
  return r ? { workspaceId: str(r.workspace_id) } : null;
}

/** The item's sessions, oldest first. 1 statement. */
export async function sessionsOf(db: Db, item: ItemKey): Promise<ItemSession[]> {
  return sessionRowsOf(await queryDb(db).all(sessionsQuery(db, item)));
}

/** The query of sessionsOf, for a statement that reads it beside its own; sessionRowsOf maps its rows. */
export const sessionsQuery = (db: Db, item: ItemKey) => queryDb(db).k.selectFrom("main.item_sessions").select(kx.cols("item_sessions"))
  .where("repo", "=", item.repo).where("number", "=", item.number).orderBy("id");

/** Every live session, for the sweep that ends those of closed or merged items. 1 statement. */
export async function liveSessions(db: Db): Promise<ItemSession[]> {
  return sessionRowsOf(await queryDb(db).all(liveSessionsQuery(db)));
}

/** The query of liveSessions, for a statement that reads it beside its own; sessionRowsOf maps its rows. */
export const liveSessionsQuery = (db: Db) => queryDb(db).k.selectFrom("main.item_sessions").select(kx.cols("item_sessions")).where("state", "=", "live").orderBy("id");
export const sessionRowsOf = (rows: readonly Record<string, unknown>[]): ItemSession[] => rows.map(sessionOf);

/** Records the session a task runs in (tasks.session_id). 1 statement. */
export async function bindTaskSession(db: Db, taskId: number, sessionId: number): Promise<void> {
  const q = queryDb(db);
  await retryRows(db, () => atomically(db, 1, async () => await q.run(q.k.updateTable("main.tasks").set({ session_id: sessionId }).where("id", "=", taskId))));
}

/**
 * Records the workspace and the latest model call of a live run (its first in first_call_id), and adds a turn's cost (`addCostUnreported`: turns that reported none).
 * `fellBack`: a follow-up turn was withdrawn for a fresh session (`from`) and asked again as call `to`; a first_call_id that names
 * `from` names `to` instead, the call that ran. `firstCallId`: a call that may be the run's first but is not its call to resume
 * (a review pass's), noted in first_call_id only, never in call_id. 1 statement.
 */
export async function noteRun(db: Db, runId: number, p: RunNote): Promise<void> {
  const stmt = runNote(db, runId, p);
  if (!stmt) return;
  const q = queryDb(db);
  await retryRows(db, () => atomically(db, 1, async () => await q.run(stmt)));
}

/**
 * noteRun while the run's task still runs: false, noting nothing, when the task no longer runs or the run has ended. The check
 * and the note are one statement.
 */
export async function noteRunIfRunning(db: Db, runId: number, p: RunNote): Promise<boolean> {
  const stmt = runNote(db, runId, p);
  if (!stmt) return false;
  const q = queryDb(db);
  const guarded = stmt.where((eb) => eb(eb.selectFrom("main.tasks").select("state").whereRef("main.tasks.id", "=", "main.task_runs.task_id"), "=", "running")).returning("id");
  return !!(await retryRows(db, () => atomically(db, 1, async () => await q.get(guarded))));
}

type RunNote = { callId?: string | null; firstCallId?: string; workspaceId?: string | null; requestedWorkspaceId?: string; addTurns?: number; addCost?: number; addCostUnreported?: number; addLoginCuts?: number; fellBack?: { from: string; to: string } };

/** The statement of noteRun; null when `p` notes nothing. */
function runNote(db: Db, runId: number, p: RunNote) {
  if (p.callId === undefined && p.firstCallId === undefined && p.workspaceId === undefined && p.requestedWorkspaceId === undefined && !p.addTurns && !p.addCost && !p.addCostUnreported && !p.addLoginCuts && !p.fellBack) return null;
  const fellBack = p.fellBack;
  const firstCallId = p.callId == null && !fellBack ? p.firstCallId : undefined;
  return queryDb(db).k.updateTable("main.task_runs").set((eb) => ({
    ...(p.callId !== undefined && { call_id: p.callId }),
    ...(p.callId != null && !fellBack && { first_call_id: eb.fn.coalesce("first_call_id", eb.val(p.callId)) }),
    ...(firstCallId !== undefined && { first_call_id: eb.fn.coalesce("first_call_id", eb.val(firstCallId)) }),
    ...(fellBack && { first_call_id: eb.case().when("first_call_id", "=", fellBack.from).then(eb.val(fellBack.to)).else(p.callId != null ? eb.fn.coalesce("first_call_id", eb.val(p.callId)) : eb.ref("first_call_id")).end() }),
    ...(p.workspaceId !== undefined && { workspace_id: p.workspaceId }),
    ...(p.requestedWorkspaceId !== undefined && { requested_workspace_id: p.requestedWorkspaceId }),
    ...(p.addTurns && { turns: eb("turns", "+", p.addTurns) }),
    ...(p.addCost && { cost: eb("cost", "+", p.addCost) }),
    ...(p.addCostUnreported && { cost_unreported: eb("cost_unreported", "+", p.addCostUnreported) }),
    ...(p.addLoginCuts && { login_cuts: eb("login_cuts", "+", p.addLoginCuts) }),
  })).where("id", "=", runId).where("ended_at", "is", null);
}

/**
 * A session turn's bookkeeping in one write: updateSession's `session` patch of live session `sessionId` and noteRun's `run`
 * note of live run `runId`. On Postgres one round trip (a batch, BEGIN and COMMIT with it); SQLite runs them in one transaction.
 * With `reply`, the turn's call's reply is taken and its run ended in the same write.
 */
export async function recordTurn(db: Db, o: { sessionId: number; session: SessionPatch; runId: number; run: RunNote }, reply?: TurnCallEnd): Promise<void> {
  const q = queryDb(db);
  const note = runNote(db, o.runId, o.run);
  const own = [sessionUpdate(db, o.sessionId, o.session), ...(note ? [note] : [])];
  if (reply) return await reply.finish([takeRepliesQuery(db, [reply.callId], reply.nowMs), ...own]);
  await retryRows(db, () => q.batch(own, { rows: true }));
}

/**
 * The turn's call, whose reply its record takes (takeReplies) and whose run it ends: `finish` writes the run's end with the
 * statements it is given, in one write (src/agents/runs.ts finishCallRunWith).
 */
export type TurnCallEnd = { callId: number; nowMs: number; finish: (also: readonly Compilable<unknown>[]) => Promise<void> };

/**
 * A task job that did not run the open run before takes it over from a job that ended (src/runner/core-steps.ts taskStep): counts
 * that job's end on the run. False, counting nothing, when `max` jobs have ended on it already or it ended. 1 statement.
 */
export async function takeOverRun(db: Db, runId: number, max: number): Promise<boolean> {
  const q = queryDb(db);
  return !!(await retryRows(db, () => atomically(db, 1, async () => await q.get(q.k.updateTable("main.task_runs").set((eb) => ({ job_ends: eb("job_ends", "+", 1) }))
    .where("id", "=", runId).where("ended_at", "is", null).where("job_ends", "<", max).returning("id")))));
}

/** The query of loadPassRecord or loadSteerRecord, for a statement that reads it beside its own; runRecordOf maps its row. */
export const runRecordQuery = (db: Db, runId: number, record: "pass_record" | "steer_record") => queryDb(db).k.selectFrom("main.task_runs").select(record).where("id", "=", runId);

/** A run's record as loadPassRecord or loadSteerRecord gives it, from runRecordQuery's row (none: the run is gone). Pure. */
export const runRecordOf = <T extends PassRecord | ReviewSteer>(r: Raw | undefined, record: "pass_record" | "steer_record"): T | null => parse<T>(r?.[record]);

/** A run's passes record (task_runs.pass_record), null when it has none. 1 statement. */
export async function loadPassRecord(db: Db, runId: number): Promise<PassRecord | null> {
  return runRecordOf<PassRecord>(await queryDb(db).get(runRecordQuery(db, runId, "pass_record")), "pass_record");
}

/** Replaces a live run's passes record (null clears it). 1 statement. */
export async function savePassRecord(db: Db, runId: number, record: PassRecord | null): Promise<void> {
  const q = queryDb(db);
  await retryRows(db, () => atomically(db, 1, async () => await q.run(q.k.updateTable("main.task_runs").set({ pass_record: record === null ? null : JSON.stringify(record) }).where("id", "=", runId).where("ended_at", "is", null))));
}

/** A review run's steer record (task_runs.steer_record), null when it has none. 1 statement. */
export async function loadSteerRecord(db: Db, runId: number): Promise<ReviewSteer | null> {
  return runRecordOf<ReviewSteer>(await queryDb(db).get(runRecordQuery(db, runId, "steer_record")), "steer_record");
}

/** Replaces a live run's steer record; false when the run has ended. 1 statement. */
export async function saveSteerRecord(db: Db, runId: number, record: ReviewSteer): Promise<boolean> {
  const q = queryDb(db);
  const r = await retryRows(db, () => atomically(db, 1, async () => await q.get(q.k.updateTable("main.task_runs").set({ steer_record: JSON.stringify(record) }).where("id", "=", runId).where("ended_at", "is", null).returning("id"))));
  return !!r;
}

/**
 * Changes a live run's steer record in place: `change` gets the stored record and returns the new one, or null to leave it. The
 * write is a compare-and-set on the text read, so two writers (the steer, and the review's executor marking what its calls took)
 * never overwrite each other; it reads again when another writer got in first. False when nothing was written: no record, the run
 * has ended, `change` declined, or it kept losing the race.
 */
export async function updateSteerRecord(db: Db, runId: number, change: (r: ReviewSteer) => ReviewSteer | null): Promise<boolean> {
  const q = queryDb(db);
  for (let i = 0; i < 5; i++) {
    const row = await q.get(q.k.selectFrom("main.task_runs").select(["steer_record", "ended_at"]).where("id", "=", runId));
    const cur = row && row.ended_at === null ? parse<ReviewSteer>(row.steer_record) : null;
    if (!row || !cur) return false;
    const next = change(cur);
    if (next === null) return false;
    const r = await retryRows(db, () => atomically(db, 1, async () => await q.get(q.k.updateTable("main.task_runs").set({ steer_record: JSON.stringify(next) })
      .where("id", "=", runId).where("ended_at", "is", null).where("steer_record", "=", row.steer_record).returning("id"))));
    if (r) return true;
  }
  return false;
}

/** The turns of a task's runs cut by a renewal of their Task Runner's harness login (task_runs.login_cuts). 1 statement. */
export async function loginCutsOf(db: Db, taskId: number): Promise<number> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("main.task_runs").select((eb) => eb.fn.sum<number | string | null>("login_cuts").as("n")).where("task_id", "=", taskId));
  return Number(r?.n ?? 0);
}

/** A task that ran in a session before, for the note a resumed session gets. */
export type EarlierTask = { id: number; kind: TaskKind; outcome: Outcome | null; summary: string | null; pushedHead: string | null };

/** The ended tasks of a session other than `exceptTask`, oldest first. 1 statement. */
export async function earlierTasks(db: Db, sessionId: number, exceptTask: number): Promise<EarlierTask[]> {
  return earlierTasksOf(await queryDb(db).all(earlierTasksQuery(db, { sessionId }, exceptTask))).get(sessionId) ?? [];
}

/**
 * The query of earlierTasks, for a statement that reads it beside its own: the ended tasks other than `exceptTask` of session
 * `sessionId`, or of every live session of `item`; earlierTasksOf maps its rows.
 */
export const earlierTasksQuery = (db: Db, of: { sessionId: number } | { item: ItemKey }, exceptTask: number) => {
  const k = queryDb(db).k;
  const sel = k.selectFrom("main.tasks").select(["id", "kind", "outcome", "result", "pushed_head", "session_id"]);
  const inSessions = "sessionId" in of ? sel.where("session_id", "=", of.sessionId)
    : sel.where("session_id", "in", k.selectFrom("main.item_sessions").select("id").where("repo", "=", of.item.repo).where("number", "=", of.item.number).where("state", "=", "live"));
  return inSessions.where("id", "<>", exceptTask).where("state", "=", "done").orderBy("id");
};

/** earlierTasksQuery's rows by session, oldest first. Pure. */
export function earlierTasksOf(rows: readonly Raw[]): Map<number, EarlierTask[]> {
  const out = new Map<number, EarlierTask[]>();
  for (const r of rows) {
    const t: EarlierTask = { id: Number(r.id), kind: r.kind as TaskKind, outcome: (r.outcome ?? null) as Outcome | null, summary: parse<TaskResult>(r.result)?.summary ?? null, pushedHead: str(r.pushed_head) };
    const sid = Number(r.session_id);
    (out.get(sid) ?? out.set(sid, []).get(sid)!).push(t);
  }
  return out;
}

/**
 * An ended run of an earlier try of a task, for the note the next try's fresh session gets (design 3.5): its outcome, or
 * `stopped` for a session stopped at its progress limits.
 */
export type EarlierTry = { try: number; outcome: Outcome | null; stopped?: true; error: string | null };

/** The outcome and progress-stop ends of a task's runs before `beforeTry`, oldest first (infra ends are no tries and are left out). 1 statement. */
export async function earlierTries(db: Db, taskId: number, beforeTry: number): Promise<EarlierTry[]> {
  return earlierTriesOf(await queryDb(db).all(earlierTriesQuery(db, taskId, beforeTry)));
}

/** The query of earlierTries, for a statement that reads it beside its own; earlierTriesOf maps its rows. */
export const earlierTriesQuery = (db: Db, taskId: number, beforeTry: number) => queryDb(db).k.selectFrom("main.task_runs").select(["try", "end_kind", "layer", "outcome", "error"])
  .where("task_id", "=", taskId).where("try", "<", beforeTry)
  .where((eb) => eb.or([eb("end_kind", "=", "outcome"), eb.and([eb("end_kind", "=", "infra"), eb("layer", "in", [...STOPPED_LAYERS])])])).orderBy("id");

/** earlierTriesQuery's rows as earlierTries gives them. Pure. */
export const earlierTriesOf = (rows: readonly Raw[]): EarlierTry[] =>
  rows.map((r) => ({ try: Number(r.try), outcome: (r.outcome ?? null) as Outcome | null, ...(r.end_kind === "infra" && { stopped: true as const }), error: str(r.error) }));
