// Reads and writes of tasks and task_runs (design 8.1), on SQLite and Postgres. T1.2. Sessions: ./sessions.ts (T1.5).
import type { AliasedExpression, SelectQueryBuilder } from "kysely";
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { atomically, retryRows } from "../../db/rows.ts";
import { deferWakeJobs, wakeJobs, wakeKey } from "../jobs/index.ts";
import { boundCallsOf, boundCallsQuery, envsColumns, envsOf, envWorkspacesQuery, workspacesByIdQuery, workspacesOf, type BoundCall, type EnvRecord, type WorkspaceRow, type WorkspaceStateName } from "../build/index.ts";
import { callOriginOf, callOriginsQuery, callsOf, callsQuery, type CallOrigin, type CallSummary } from "../runners/index.ts";
import { itemsFrom, itemsQuery, refKey, reposOf, reposQuery, type ItemOf, type RepoRow } from "../mirror/index.ts";
import { triesKey, type By, type ItemKey, type RouteRow, type Tries, type TriesKey, type Via } from "../../item/contract.ts";
import { GATE_STAGE_PREFIX, GIVEN_BACK, infraErrorKey, NO_ROOM, REPORT_LOST, STOPS_CONTINUED_MAX, type CannotBlock, type GateRecord, type InfraLayer, type ItemSession, type PassRecord, type ReviewSteer, type RunEnd, type SessionLimit, type SourceSizeEnd, type CloneIncompleteEnd, type PackagesMissingEnd, type Break, type Task, type TaskKind, type TaskResult, type TaskRun, type TaskSpec, type TaskState, type TaskTrigger } from "../../task/contract.ts";
import { earlierTasksOf, earlierTasksQuery, earlierTriesOf, earlierTriesQuery, liveSessionsQuery, runRecordOf, runRecordQuery, sessionRowsOf, sessionsQuery, type EarlierTask, type EarlierTry } from "./sessions.ts";
import { settingsQuery } from "../control/settings.ts";
import { sameTakeover } from "../../task/takeover-text.ts";
import { isStopLayer, STOP_LAYERS, STOPPED_LAYERS, stopsOfRuns, wentOnOfLayer, type TaskStops } from "./stops.ts";

const parse = <T>(text: string | null | undefined, fallback: T): T => {
  if (text === null || text === undefined) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
};
const json = (v: unknown): string => JSON.stringify(v);
const keyOf = (i: ItemKey): string => `${i.repo}#${i.number}`;

// ---- tasks

type TaskDbRow = {
  id: number | string; repo: string; number: number | string; kind: string; scope: string | null; pushes: number | string; instruction: string | null;
  trigger: string | null; requested_by: string | null; requested_via: string | null; head_at_start: string | null; state: string; outcome: string | null;
  result: string | null; pushed_head: string | null; tries: number | string; infra_failures: number | string; not_before: string | null;
  session_id: number | string | null; created_at: string; ended_at: string | null; restricted?: number | string | null;
};
const TASK_COLS = kx.cols("tasks");

/** `requestedBy.at` is the task's creation time: the table keeps no separate request time. */
const taskOf = (r: TaskDbRow): Task => ({
  id: Number(r.id), item: { repo: r.repo, number: Number(r.number) }, kind: r.kind as TaskKind, scope: r.scope as Task["scope"], pushes: Number(r.pushes) === 1,
  instruction: r.instruction, trigger: parse<TaskTrigger>(r.trigger, {}),
  requestedBy: r.requested_by === null ? null : ({ login: r.requested_by, at: r.created_at, via: (r.requested_via ?? "github") as Via } satisfies By),
  headAtStart: r.head_at_start, state: r.state as TaskState, outcome: r.outcome as Task["outcome"], result: parse<TaskResult | null>(r.result, null),
  pushedHead: r.pushed_head, tries: Number(r.tries), infraFailures: Number(r.infra_failures), notBefore: r.not_before,
  sessionId: r.session_id === null ? null : Number(r.session_id), createdAt: r.created_at, endedAt: r.ended_at,
  ...(Number(r.restricted ?? 0) === 1 && { restricted: true as const }),
});

/**
 * Inserts a queued task; the unique index refuses a second live pushing task for the item (I10): the insert throws. Callers never
 * rely on the refusal: a person's pushing task behind a live one waits on the row (`ItemRow.requests`, src/commands/apply.ts).
 */
export async function insertTask(db: Db, spec: TaskSpec, at: string): Promise<Task> {
  const q = queryDb(db);
  return db.write(async () => {
    const r = await q.get(q.k.insertInto("main.tasks").values({
      repo: spec.item.repo, number: spec.item.number, kind: spec.kind, scope: spec.scope, pushes: spec.pushes ? 1 : 0, instruction: spec.instruction,
      trigger: json(spec.trigger), requested_by: spec.requestedBy?.login ?? null, requested_via: spec.requestedBy?.via ?? null,
      head_at_start: spec.headAtStart, state: "queued", created_at: at,
    }).returning(TASK_COLS));
    return taskOf(r as TaskDbRow);
  });
}

export async function loadTask(db: Db, id: number): Promise<Task | null> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("tasks").select(TASK_COLS).where("id", "=", id));
  return r ? taskOf(r as TaskDbRow) : null;
}

/** The item's live tasks (queued or running), oldest first. */
export async function liveTasks(db: Db, item: ItemKey): Promise<Task[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("tasks").select(TASK_COLS).where("repo", "=", item.repo).where("number", "=", item.number)
    .where("state", "in", ["queued", "running"]).orderBy("id"));
  return rows.map((r) => taskOf(r as TaskDbRow));
}

export async function liveTasksMany(db: Db, items: ItemKey[]): Promise<Map<string, Task[]>> {
  const out = new Map<string, Task[]>();
  if (!items.length) return out;
  const q = queryDb(db);
  for (const part of kx.chunks(items.map((i): [string, number] => [i.repo, i.number]))) tasksFrom(await q.all(liveTasksQuery(db, part)), out);
  return out;
}

/** The live tasks of `pairs`, oldest first (liveTasksMany's statement). */
export const liveTasksQuery = (db: Db, pairs: readonly (readonly [string, number])[]) =>
  queryDb(db).k.selectFrom("tasks").select(TASK_COLS).where(kx.refIn(db, "tasks", pairs)).where("state", "in", ["queued", "running"]).orderBy("id");

/**
 * The repo's PRs whose conflict resolution on AutoCraft's side is being made now (a live `conflict` task with `batchResolve`), each at
 * the head it resolves with the time its task was made, oldest task first.
 */
export async function liveOwnSideResolutions(db: Db, repo: string): Promise<{ number: number; head: string; at: string }[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("tasks").select(TASK_COLS).where("repo", "=", repo).where("kind", "=", "conflict")
    .where("state", "in", ["queued", "running"]).orderBy("id"));
  return rows.map((r) => taskOf(r as TaskDbRow)).flatMap((t) => (t.trigger.batchResolve && t.headAtStart ? [{ number: t.item.number, head: t.headAtStart, at: t.createdAt }] : []));
}

/** Adds task rows (TASK_COLS) to `out`, by `repo#number`, in row order. */
export function tasksFrom(rows: readonly unknown[], out = new Map<string, Task[]>()): Map<string, Task[]> {
  for (const r of rows) {
    const t = taskOf(r as TaskDbRow);
    const list = out.get(keyOf(t.item));
    if (list) list.push(t);
    else out.set(keyOf(t.item), [t]);
  }
  return out;
}

/** Queued tasks across items, for the task worker and the runners' pick, oldest first. `notBefore` is the caller's to check. */
export async function queuedTasks(db: Db, o?: { repo?: string; kinds?: TaskKind[]; limit?: number }): Promise<Task[]> {
  if (o?.kinds && !o.kinds.length) return [];
  const q = queryDb(db);
  let sel = q.k.selectFrom("tasks").select(TASK_COLS).where("state", "=", "queued");
  if (o?.repo !== undefined) sel = sel.where("repo", "=", o.repo);
  if (o?.kinds) sel = sel.where(kx.inList(db, "kind", o.kinds));
  sel = sel.orderBy("created_at").orderBy("id");
  if (o?.limit !== undefined) sel = sel.limit(o.limit);
  return (await q.all(sel)).map((r) => taskOf(r as TaskDbRow));
}

/**
 * The queued tasks with the part of their item's row the routing reads (RouteRow), oldest first, for a routing pass: the tasks carry
 * no instruction or result (both null), so a task is loaded whole (loadTask) before it runs. Tasks of an item with no row are left out.
 * `sched`: what the scheduler's score reads beside them: the item's rank score (item_rank; null: none) and whether the task's session
 * is live and holds a workspace. `taskId`: only that task, when it is queued.
 */
export async function queuedRouteCands(db: Db, o: { taskId?: number } = {}): Promise<QueuedRouteCand[]> {
  return queuedRouteCandsFrom(await queryDb(db).all(queuedRouteCandsQuery(db, o)));
}

export type QueuedRouteCand = { task: Task; row: RouteRow; sched: { rank: number | null; kept: boolean } };

/** queuedRouteCands' statement, for a statement that reads it beside its own (queuedRouteCandsFrom decodes its rows). */
export function queuedRouteCandsQuery(db: Db, o: { taskId?: number } = {}) {
  const q = queryDb(db);
  return q.k.selectFrom("tasks as t").innerJoin("item_state as s", (j) => j.onRef("s.repo", "=", "t.repo").onRef("s.number", "=", "t.number"))
    .leftJoin("item_rank as r", (j) => j.onRef("r.repo", "=", "t.repo").onRef("r.number", "=", "t.number"))
    .leftJoin("item_sessions as ss", (j) => j.onRef("ss.id", "=", "t.session_id").on("ss.state", "=", "live").on("ss.workspace_id", "is not", null))
    .select(["t.id", "t.repo", "t.number", "t.kind", "t.scope", "t.pushes", "t.trigger", "t.requested_by", "t.requested_via", "t.head_at_start", "t.state", "t.outcome",
      "t.pushed_head", "t.tries", "t.infra_failures", "t.not_before", "t.session_id", "t.created_at", "t.ended_at",
      "s.kind as item_kind", "s.state as item_state", "s.goal", "s.weight", "s.wait_kind", "s.red_main", "s.started_by", "s.started_at", "s.started_via", "s.approved_by", "s.approved_at", "s.approved_via",
      "r.score as rank", "ss.id as kept"])
    .where("t.state", "=", "queued").$if(o.taskId !== undefined, (qb) => qb.where("t.id", "=", o.taskId!)).orderBy("t.created_at").orderBy("t.id");
}

/** The candidates of queuedRouteCandsQuery read as another statement's column (kx.readColumns). */
export function queuedRouteCandsOfColumn(v: unknown): QueuedRouteCand[] {
  return queuedRouteCandsFrom(kx.columnRows(v) ?? []);
}

/** The candidates of queuedRouteCandsQuery's rows. */
export function queuedRouteCandsFrom(rows: readonly Record<string, unknown>[]): QueuedRouteCand[] {
  const by = (login: string | null, at: string | null, via: string | null): By | null => (login === null || at === null ? null : { login, at, via: (via ?? "github") as Via });
  return rows.map((r) => ({
    task: taskOf({ ...(r as unknown as TaskDbRow), instruction: null, result: null }),
    row: {
      item: { repo: r.repo as string, number: Number(r.number) }, kind: r.item_kind as RouteRow["kind"], state: r.item_state as RouteRow["state"], goal: (r.goal ?? null) as RouteRow["goal"], weight: Number(r.weight),
      started: by(r.started_by as string | null, r.started_at as string | null, r.started_via as string | null),
      approved: by(r.approved_by as string | null, r.approved_at as string | null, r.approved_via as string | null),
      redMain: parse<RouteRow["redMain"]>(r.red_main as string | null, null), wait: r.wait_kind === null ? null : { kind: r.wait_kind as NonNullable<RouteRow["wait"]>["kind"] },
    },
    sched: { rank: r.rank === null || r.rank === undefined ? null : Number(r.rank), kept: r.kept !== null && r.kept !== undefined },
  }));
}

/** The item's tasks, oldest first. With `limit`, the latest that many (created at or before `atMost`, when given). */
export async function tasksOf(db: Db, item: ItemKey, o?: { limit?: number; atMost?: string }): Promise<Task[]> {
  const q = queryDb(db);
  let sel = q.k.selectFrom("tasks").select(TASK_COLS).where("repo", "=", item.repo).where("number", "=", item.number);
  if (o?.atMost !== undefined) sel = sel.where("created_at", "<=", o.atMost);
  const rows = await q.all(o?.limit === undefined ? sel.orderBy("id") : sel.orderBy("id", "desc").limit(o.limit));
  if (o?.limit !== undefined) rows.reverse();
  return rows.map((r) => taskOf(r as TaskDbRow));
}

/**
 * The latest `limit` tasks of each item, oldest first, by `<repo>#<n>` (tasksOf with `limit` over a set); an item with none is
 * absent. 1 statement per chunk of 10,000 items.
 */
export async function tasksOfMany(db: Db, items: readonly ItemKey[], o: { limit: number }): Promise<Map<string, Task[]>> {
  const out = new Map<string, Task[]>();
  if (!items.length) return out;
  const q = queryDb(db);
  for (const part of kx.chunks(items.map((i): [string, number] => [i.repo, i.number]))) tasksFrom(await q.all(tasksWindowQuery(db, part, o.limit), { label: "task.tasksOfMany" }), out);
  return out;
}

/** Every task of `pairs`, oldest first (tasksOf's statement over a set, without a limit). */
export const tasksAllQuery = (db: Db, pairs: readonly (readonly [string, number])[]) =>
  queryDb(db).k.selectFrom("tasks").select(TASK_COLS).where(kx.refIn(db, "tasks", pairs)).orderBy("id");

/** The latest `limit` tasks of each of `pairs`, oldest first (tasksOfMany's statement). */
export const tasksWindowQuery = (db: Db, pairs: readonly (readonly [string, number])[], limit: number) =>
  queryDb(db).k.selectFrom((eb) => eb.selectFrom("tasks as t").select([...kx.cols("tasks", "t"), (e) => e.fn.agg<number>("row_number").over((w) => w.partitionBy(["t.repo", "t.number"]).orderBy("t.id", "desc")).as("rn")])
    .where(kx.refIn(db, "t", pairs)).as("s"))
    .select(TASK_COLS.map((c) => `s.${c}` as const)).where("s.rn", "<=", limit).orderBy("s.id");

/**
 * The newest done code review (kind `review`, no post-merge, fix-check, issue or investigation scope, not failed) of each PR that started at
 * the given head, by `<repo>#<n>`; a PR with none is absent. The merge train's risk read takes its uncovered files. 1 statement per
 * chunk of heads.
 */
export async function latestReviewsAt(db: Db, heads: readonly (ItemKey & { head: string })[]): Promise<Map<string, Task>> {
  const out = new Map<string, Task>();
  if (!heads.length) return out;
  const q = queryDb(db);
  for (const part of kx.chunks(heads.map((h): [string, number, string] => [h.repo, h.number, h.head]))) {
    const rows = await q.all(q.k.selectFrom("tasks").select(TASK_COLS)
      .where((eb) => kx.tupleIn(db, [eb.ref("repo"), eb.ref("number"), eb.ref("head_at_start")], part, ["text", "bigint", "text"]))
      .where("kind", "=", "review").where("state", "=", "done").where("restricted", "=", 0).where((eb) => eb.or([eb("outcome", "is", null), eb("outcome", "<>", "failed")]))
      .where((eb) => eb.or([eb("scope", "is", null), eb("scope", "not in", ["post-merge", "fix-check", "issue", "investigate"])])).orderBy("id"), { label: "task.reviewsAt" });
    // Oldest first: the newest of each PR stays.
    for (const r of rows) { const t = taskOf(r as TaskDbRow); out.set(keyOf(t.item), t); }
  }
  return out;
}

/**
 * The item's newest review (kind `review`, no post-merge or fix-check scope) that is queued or running, or that is done and did not
 * fail at `head` (a pull request's head at the review's start; for an issue, whose `head` is null, any such done review); null with
 * none. A cancelled review does not count. 1 statement.
 */
export async function reviewAtHead(db: Db, item: ItemKey, head: string | null): Promise<Task | null> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("tasks").select(TASK_COLS).where("repo", "=", item.repo).where("number", "=", item.number).where("kind", "=", "review")
    .where((eb) => eb.or([eb("scope", "is", null), eb("scope", "not in", ["post-merge", "fix-check"])]))
    .where((eb) => eb.or([
      eb("state", "in", ["queued", "running"]),
      eb.and([
        eb("state", "=", "done"), eb.or([eb("outcome", "is", null), eb("outcome", "<>", "failed")]),
        ...(head === null ? [] : [eb("head_at_start", "=", head)]),
      ]),
    ])).orderBy("id", "desc").limit(1), { label: "task.reviewAtHead" });
  return r ? taskOf(r as TaskDbRow) : null;
}

/**
 * The consumers each pull request's newest full review that replied or asked a decision at the pull request's current head (the
 * mirror's) found the change breaks, by `repo#number`; a PR with no such review, or whose newest lists none, is absent, so a push
 * leaves no stale line. Only the newest review's result is read, and parsed only when it mentions `breaks`. 1 statement per chunk.
 */
export async function latestBreaksOf(db: Db, prs: readonly ItemKey[]): Promise<Map<string, Break[]>> {
  const out = new Map<string, Break[]>();
  if (!prs.length) return out;
  const q = queryDb(db);
  for (const part of kx.chunks(prs.map((p): [string, number] => [p.repo, p.number]))) {
    const newest = q.k.selectFrom("main.tasks as t").innerJoin("main.items as i", (j) => j.onRef("i.repo", "=", "t.repo").onRef("i.number", "=", "t.number"))
      .select((eb) => eb.fn.max("t.id").as("id")).where(kx.refIn(db, "t", part))
      .where("t.kind", "=", "review").where("t.state", "=", "done").where("t.restricted", "=", 0).where(() => kx.inList(db, "t.outcome", ["replied", "needs-decision"]))
      .where((eb) => eb.or([eb("t.scope", "is", null), eb("t.scope", "=", "full")])).whereRef("t.head_at_start", "=", "i.head_oid").groupBy(["t.repo", "t.number"]);
    const rows = await q.all(q.k.selectFrom("main.tasks").select(["repo", "number", "result"]).where("id", "in", newest), { label: "task.latestBreaks" });
    for (const r of rows) {
      if (!r.result?.includes('"breaks"')) continue;
      const breaks = parse<TaskResult | null>(r.result, null)?.breaks;
      if (breaks) out.set(keyOf({ repo: r.repo, number: Number(r.number) }), breaks);
    }
  }
  return out;
}

/**
 * Each item's plan tasks and issue reviews (investigations included) that ended with a result, oldest first, by `repo#number`: what
 * its plans, current plan and investigation read (src/task/plan.ts, src/task/investigate.ts). An item with none is absent. 1
 * statement per chunk.
 */
export async function planTasksMany(db: Db, items: readonly ItemKey[]): Promise<Map<string, Task[]>> {
  const out = new Map<string, Task[]>();
  if (!items.length) return out;
  const q = queryDb(db);
  for (const part of kx.chunks(items.map((i): [string, number] => [i.repo, i.number]))) {
    const rows = await q.all(q.k.selectFrom("tasks").select(TASK_COLS).where(kx.refIn(db, "tasks", part))
      .where("state", "=", "done").where("outcome", "=", "replied").where((eb) => eb.or([eb("kind", "=", "plan"), eb.and([eb("kind", "=", "review"), eb("scope", "in", ["issue", "investigate"])])])).orderBy("id"));
    for (const r of rows) {
      const t = taskOf(r as TaskDbRow);
      (out.get(keyOf(t.item)) ?? out.set(keyOf(t.item), []).get(keyOf(t.item))!).push(t);
    }
  }
  return out;
}

/** What moveTask sets on a task. */
export type TaskPatch = { state: TaskState; at: string; outcome?: Task["outcome"]; result?: TaskResult | null; pushedHead?: string | null; tries?: number; infraFailures?: number; notBefore?: string | null; sessionId?: number | null };

/** Task `t` as the table holds it after a moveTask with `patch` matched it. Pure. */
export function movedTask(t: Task, patch: TaskPatch): Task {
  const out: Task = { ...t, state: patch.state, endedAt: patch.state === "done" || patch.state === "cancelled" ? patch.at : null };
  if (patch.outcome !== undefined) out.outcome = patch.outcome;
  if (patch.result !== undefined) out.result = patch.result === null ? null : parse<TaskResult | null>(json(patch.result), null);
  if (patch.pushedHead !== undefined) out.pushedHead = patch.pushedHead;
  if (patch.tries !== undefined) out.tries = patch.tries;
  if (patch.infraFailures !== undefined) out.infraFailures = patch.infraFailures;
  if (patch.notBefore !== undefined) out.notBefore = patch.notBefore;
  if (patch.sessionId !== undefined) out.sessionId = patch.sessionId;
  return out;
}

/**
 * Moves a task's state; false when it was not in `from`. A move to done or cancelled sets `ended_at` to `at`; a field left out of
 * the patch is not changed. A move to done or cancelled also drops the passes record (pass_record) of the task's ended runs, which
 * no later try reads. A done task's last run keeps its record: when it ended stopped or infra, that record is the review's only cost
 * record (scripts/review-cost.mjs reads it when the result has none). A run not yet ended keeps its record, from which its end
 * (src/runner/core-steps.ts lose) withdraws its calls.
 */
export async function moveTask(db: Db, id: number, from: TaskState[], patch: TaskPatch): Promise<boolean> {
  if (!from.length) return false;
  const q = queryDb(db);
  const set: Record<string, unknown> = { state: patch.state, ended_at: patch.state === "done" || patch.state === "cancelled" ? patch.at : null };
  if (patch.outcome !== undefined) set.outcome = patch.outcome;
  if (patch.result !== undefined) set.result = patch.result === null ? null : json(patch.result);
  if (patch.pushedHead !== undefined) set.pushed_head = patch.pushedHead;
  if (patch.tries !== undefined) set.tries = patch.tries;
  if (patch.infraFailures !== undefined) set.infra_failures = patch.infraFailures;
  if (patch.notBefore !== undefined) set.not_before = patch.notBefore;
  if (patch.sessionId !== undefined) set.session_id = patch.sessionId;
  const ends = patch.state === "done" || patch.state === "cancelled";
  const wakes = from.includes("running") && patch.state !== "running";
  const droppable = (eb: kx.AnyEb) => {
    const ended = eb("ended_at", "is not", null);
    return patch.state === "cancelled" ? ended : eb.and([ended, eb.exists(eb.selectFrom("main.task_runs as l").select(eb.lit(1).as("one"))
      .whereRef("l.task_id", "=", "main.task_runs.task_id").whereRef("l.id", ">", "main.task_runs.id"))]);
  };
  if (db.dialect === "postgres" && (ends || q.defers())) {
    // One statement: the move and the older runs' records, which are dropped only when the move matched. The wake is a statement
    // of its own after it: a park that held the task's row while the move waited is seen only by a statement that starts later.
    const k = q.k as any;
    return db.write(async () => {
      const moved = (eb: kx.AnyEb) => eb.exists(eb.selectFrom("t").select(eb.lit(1).as("one")));
      let qb = k.with("t", () => k.updateTable("main.tasks").set(set).where("id", "=", id).where("state", "in", from).returning("id"));
      if (ends) qb = qb.with("r", () => k.updateTable("main.task_runs").set({ pass_record: null }).where("task_id", "=", id).where("pass_record", "is not", null).where(moved).where(droppable).returning("id"));
      // Deferred in a pipelined write (predicted: moved). The wake is a second deferred statement queued after the move's: the
      // server runs a message's statements in turn, each READ COMMITTED statement with a snapshot taken when it starts, so the
      // wake's snapshot is taken after the move's lock wait ended and sees a park that held the row meanwhile. A move that did
      // not match fails its check, which aborts the transaction before the wake runs; the write then runs again without the
      // pipeline, on the paths below.
      if (q.defers()) {
        await q.defer(qb.selectNoFrom([kx.deferredCheck("t", 1, `task ${id} move`)]));
        if (wakes) await deferWakeJobs(db, [wakeKey.task(id)]);
        return true;
      }
      const row = await q.get(qb.selectFrom("t").select(["t.id"]));
      if (!row) return false;
      if (wakes) await wakeJobs(db, [wakeKey.task(id)]);
      return true;
    });
  }
  return db.write(async () => {
    if ((await q.run(q.k.updateTable("main.tasks").set(set as never).where("id", "=", id).where("state", "in", from))).changes !== 1) return false;
    if (ends) await q.run(q.k.updateTable("main.task_runs").set({ pass_record: null }).where("task_id", "=", id).where("pass_record", "is not", null).where(droppable));
    // A task that stops running wakes the job parked on one of its waits (src/runner/park.ts), which then sees the stop.
    if (wakes) await wakeJobs(db, [wakeKey.task(id)]);
    return true;
  });
}

/**
 * Of tasks `ids`, those still running; inside a write on Postgres their rows are locked for share, so a move out of running waits
 * for the caller's transaction (a park, src/data/jobs/park.ts).
 */
export async function runningTasksOf(db: Db, ids: number[]): Promise<number[]> {
  if (!ids.length) return [];
  const q = queryDb(db);
  const sel = q.k.selectFrom("main.tasks").select(["id", "state"]).where(kx.inList(db, "id", ids, "bigint")).orderBy("id");
  const rows = await q.all(db.dialect === "postgres" && db.inTransaction("write") ? sel.forShare() : sel);
  return rows.filter((r) => r.state === "running").map((r) => Number(r.id));
}

/**
 * Whether a task's end leaves what started it in place: a nothing-to-do, a pushing kind that only replied, or a delta review
 * with no accepted verdict. A nothing-to-do moved the item on when it marked parts fixed (a fix that found them made), listed
 * parts whose code is not in the PR's own diff (`notInPr`), found that the branch cannot take the default branch's merge
 * (`landing`: the PR goes to a merge batch), kept the head as it is for a batch (`resolution`), or found that a car's base
 * takes no resolution (`carBase`: the PR goes back to the merge queue).
 */
/** The landing an older release kept in a task's result (`forkWorkflows`, `pushDenied`), which its tries still read as progress. */
const legacyLanding = (result: TaskResult | null): boolean => {
  const old = result as { forkWorkflows?: string[]; pushDenied?: string } | null;
  return !!old?.forkWorkflows?.length || !!old?.pushDenied;
};

export function endsWithoutProgress(task: { kind: TaskKind; scope: Task["scope"]; pushes: boolean }, outcome: Task["outcome"], result: TaskResult | null): boolean {
  if (outcome === "nothing-to-do") return !result?.fixedParts?.length && !result?.notInPr?.length && !result?.landing && !result?.resolution && !result?.carBase && !result?.unclean && !legacyLanding(result);
  if (outcome !== "replied") return false;
  if (task.pushes) return true;
  return task.kind === "review" && task.scope === "delta" && result?.accepted === undefined;
}

/** A CI fix of the PR's own red CI: not a red-main PR's, a merge car's the PR failed alone in, or a car's triage. */
const ownCiFix = (task: { kind: TaskKind; trigger: TaskTrigger }): boolean => task.kind === "ci-fix" && !task.trigger.redMain && !task.trigger.failedBatch && !task.trigger.carFix;

/**
 * A CI fix that found the failure not the PR's (a nothing-to-do with no progress whose report says notThePrs), with evidence: a
 * failed step's log the session read, or the default branch failing the same checks (TaskResult.noLog `onDefault`). The
 * failure is the default branch's, which may have fixed it since, or a flake. It is no failed try (Tries.notOurs). A
 * red-main PR's CI fix, whose failure is its task, one for a merge car the PR failed alone in (its end sets the ejection
 * aside), and a car's CI fix (the train goes on without it) count as any task's; so does a plain nothing-to-do.
 */
export function notOursEnd(task: { kind: TaskKind; scope: Task["scope"]; pushes: boolean; trigger: TaskTrigger }, outcome: Task["outcome"], result: TaskResult | null): boolean {
  return ownCiFix(task) && outcome === "nothing-to-do" && endsWithoutProgress(task, outcome, result) && result?.notThePrs === true && (!result.noLog || result.noLog.onDefault === true);
}

/**
 * A CI fix that pushed nothing while none of the failing checks had a readable log and the default branch does not fail them
 * (TaskResult.noLog without `onDefault`): the PR's own failure, which AutoCraft cannot diagnose (Tries `undiagnosed`). It counts
 * as a failed try, as any end without progress does.
 */
export function undiagnosedEnd(task: { kind: TaskKind; scope: Task["scope"]; pushes: boolean; trigger: TaskTrigger }, outcome: Task["outcome"], result: TaskResult | null): boolean {
  return ownCiFix(task) && endsWithoutProgress(task, outcome, result) && !!result?.noLog && result.noLog.onDefault !== true;
}

/** How many of AutoCraft's own updates back from a head triesAt follows (carryOwnChain). */
const OWN_CHAIN_MAX = 5;

/**
 * Retry counts at a head (design 3.5), keyed by `triesKey`: by kind, and each do task on its own. Work tries come from the
 * item's tasks at `head` that are in the window of `since` (`ItemRow.triesSince`; null counts every task at the head):
 * created at or after it, still live, or with a run that ended at or after it. A task queued before the reset keeps
 * counting, so its tries reach failed-twice, and so does the task a failed-twice question names after its last run. Infra
 * failures are the infra ends since `since` of those tasks and of every live task, whatever head it started at: a task
 * queued before an author's push keeps retrying, and its backoff series must still rise to the `infra` wait. An end of a task
 * that ended at the bound sets them back to zero, so the next task of its key starts its own series. The retry rule's
 * bound counts those ends since the newest outcome, stop that went on, stop counted as a failed work try, or end of a task
 * that ended at the bound (`infraBound`: the next task starts its own count) and the newest same-error streak of one task
 * (`sameInfra`, which such a task carries to the next), without the ends that found no room (NO_ROOM); for a queued or
 * running task it counts its ends before `since` too, so a new head or command does not reset the bound of a task that stays
 * live, and a stop that was dropped or is still pending does not reset it either, unless a run had gone on from it before it
 * was dropped (StoppedData.wentOnBefore). Not counted:
 * AutoCraft's own faults (FaultEnd), progress stops, ends at a head the PR had left (InfraEnd.movedTo), runs whose task was
 * cancelled while they ran (CancelledEnd, cancelledRun), and the newest run of a running task, whose end the reducer is
 * applying now. A progress stop the retry rule did not let go on (its task had a stop
 * that went on already) was a failed work try.
 * A failed work try that was AutoCraft's own fault (`FailedEnd.own`, kept as task_runs.fault `own`) counts under the code it
 * failed on: once new code released the own faults (`releasedAt`, src/runner/core-health.ts releaseFaults) after it
 * ended, it no longer counts, so the step is tried again under the new code, unless the newest counted try of its key was
 * the work's failure. A null head counts the tasks at every head:
 * an issue's tries are per issue, while its tasks start at the default branch's head of the time. At a head AutoCraft's own
 * update made, the not-the-PR's CI fix ends and not-ours updates of the heads it came from count too (carryOwnChain).
 */
export async function triesAt(db: Db, item: ItemKey, head: string | null, since: string | null, releasedAt: string | null = null): Promise<Partial<Record<TriesKey, Tries>>> {
  return (await triesAtMany(db, [{ item, head, since }], releasedAt)).get(keyOf(item)) ?? {};
}

/** One item of triesAtMany: its head and `since`, as triesAt takes them. */
export type TriesSpec = { item: ItemKey; head: string | null; since: string | null };

type TriesTaskRow = {
  id: number | string; kind: string; scope: string | null; pushes: number | string; state: string; outcome: string | null; result: string | null;
  trigger: string | null; tries: number | string; head_at_start: string | null; created_at: string; ended_at: string | null;
};
type TriesRunRow = {
  id: number | string; task_id: number | string; end_kind: string | null; outcome: string | null; layer: string | null; fault: string | null;
  error: string | null; ended_at: string | null; end_data: string | null;
};
type OwnRow = { head_at_start: string | null; pushed_head: string | null };
type CarryRow = Omit<TriesTaskRow, "state" | "tries">;

const pushRow = <T>(m: Map<string, T[]>, key: string, row: T): void => { const list = m.get(key); if (list) list.push(row); else m.set(key, [row]); };

/**
 * triesAt for many items, by `<repo>#<n>`, one spec per item: each item's tries at its own head in the window of its own
 * `since`, as triesAt gives them. 2 statements per chunk of 10,000 items for the tasks and the runs of every item; when an item
 * has a head, carryOwnChain adds 1 per chunk of 10,000 items for AutoCraft's own updates, and 1 per chunk of 10,000 head
 * tuples for the tasks at the heads of their chains (one tuple for each head and chain head, up to 1 + OWN_CHAIN_MAX per
 * item, so up to 9 statements for 10,000 items with full chains).
 */
export async function triesAtMany(db: Db, specs: readonly TriesSpec[], releasedAt: string | null = null): Promise<Map<string, Partial<Record<TriesKey, Tries>>>> {
  return triesOfMany(await triesRowsMany(db, specs), specs, releasedAt);
}

/**
 * The rows triesAtMany counts from (triesOfMany): the tasks and runs in each spec's scope; with a spec that has a head, AutoCraft's
 * own updates and the done CI fixes and updates at the heads of each such spec's own chain. 2 statements per chunk of 10,000
 * items, and with a head up to 2 more per chunk (carryOwnChain's reads).
 */
export async function triesRowsMany(db: Db, specs: readonly TriesSpec[]): Promise<TriesRows> {
  if (!specs.length) return { tasks: [], runs: [] };
  const q = queryDb(db);
  const tasks: unknown[] = [], runs: unknown[] = [];
  for (const part of kx.chunks(specs)) {
    const want = kx.valuesTable(db, part.map((s) => ({ repo: s.item.repo, number: s.item.number, head: s.head, since: s.since })), { repo: "text", number: "bigint", head: "text", since: "text" }, "k");
    const pairs = part.map((s): [string, number] => [s.item.repo, s.item.number]);
    const t = triesQueries(db, want, pairs);
    const [taskRows, runRows] = await Promise.all([q.all(t.tasks, { label: "task.triesAtMany.tasks" }), q.all(t.runs, { label: "task.triesAtMany.runs" })]);
    for (const r of taskRows) tasks.push(r);
    for (const r of runRows) runs.push(r);
  }
  const headed = specs.filter((s): s is TriesSpec & { head: string } => s.head !== null);
  if (!headed.length) return { tasks, runs };
  return { tasks, runs, ...(await carryRows(db, headed)) };
}

/**
 * What triesAt carries to `head` from the heads AutoCraft's own updates came from (an update or conflict task nobody requested
 * that pushed the head, followed back up to OWN_CHAIN_MAX times): their CI fixes' not-the-PR's ends (tagged with their head)
 * and the default-branch heads of their not-ours updates, in the window of `since` as the head's own are, so a further CI fix
 * that finds the same is asked about instead of run again. `update.ownFrom` names those heads. `ci-fix.undiagnosed` is the
 * newest CI fix end at the head or those heads when it is undiagnosedEnd, `answered` when it is outside the window (an answer or
 * command reset the tries after it). These are its rows: an item's own updates, and its done CI fixes and updates at its own
 * chain's heads, oldest first.
 */
async function carryRows(db: Db, items: readonly { item: ItemKey; head: string }[]): Promise<{ own: unknown[]; carry: unknown[] }> {
  const q = queryDb(db);
  const own: unknown[] = [], carry: unknown[] = [];
  const ownBy = new Map<string, OwnRow[]>();
  for (const part of kx.chunks(items.map((i): [string, number] => [i.item.repo, i.item.number]))) {
    for (const r of await q.all(ownChainQuery(db, part), { label: "task.carryOwnChains.own" })) { own.push(r); pushRow(ownBy, `${r.repo}#${Number(r.number)}`, r as OwnRow); }
  }
  const heads = items.flatMap((i) => [i.head, ...ownChainOf(ownBy.get(keyOf(i.item)) ?? [], i.head)].map((h): [string, number, string] => [i.item.repo, i.item.number, h]));
  for (const part of kx.chunks(heads)) {
    const rows = await q.all(q.k.selectFrom("tasks as t")
      .select(["t.repo", "t.number", "t.id", "t.kind", "t.scope", "t.pushes", "t.outcome", "t.result", "t.trigger", "t.head_at_start", "t.created_at", "t.ended_at"])
      .where((eb) => kx.tupleIn(db, [eb.ref("t.repo"), eb.ref("t.number"), eb.ref("t.head_at_start")], part, ["text", "bigint", "text"]))
      .where("t.state", "=", "done").where("t.kind", "in", ["ci-fix", "update"]).orderBy("t.id"), { label: "task.carryOwnChains.tasks" });
    for (const r of rows) carry.push(r);
  }
  // One item's tuples may fall into two chunks, whose rows then arrive in two runs: carryOwnChain wants them oldest first.
  carry.sort((a, b) => Number((a as CarryRow).id) - Number((b as CarryRow).id));
  return { own, carry };
}

/** The rows of triesQueries and the carry queries, as triesFromRows reads them. */
export type TriesRows = { tasks: readonly unknown[]; runs: readonly unknown[]; own?: readonly unknown[]; carry?: readonly unknown[] };

/**
 * triesAtMany's statements for the tasks and runs in scope: `want` is a table named `k` with each item's repo, number, head and
 * since; `pairs` the same items.
 */
export function triesQueries(db: Db, want: AliasedExpression<{ repo: string | null; number: number | null; head: string | null; since: string | null }, "k">, pairs: readonly (readonly [string, number])[]) {
  const q = queryDb(db);
  // Each item's scope (triesAt): at its head (any head when null), created since `since`, or with a run that ended since (no
  // bound when null); live tasks always. With head and since both null, every task of the item.
  const scoped = (eb: any) => eb.or([
    eb.and([
      eb.or([eb("k.head", "is", null), eb("t.head_at_start", "=", eb.ref("k.head"))]),
      eb.or([eb("k.since", "is", null), eb("t.created_at", ">=", eb.ref("k.since")),
        eb.exists(eb.selectFrom("task_runs as e").select(eb.lit(1).as("one")).whereRef("e.task_id", "=", "t.id").whereRef("e.ended_at", ">=", "k.since"))]),
    ]),
    eb("t.state", "in", ["queued", "running"]),
  ]);
  const tasks = q.k.selectFrom("tasks as t").innerJoin(want, (j) => j.onRef("k.repo", "=", "t.repo").onRef("k.number", "=", "t.number"))
    .select(["t.repo", "t.number", "t.id", "t.kind", "t.scope", "t.pushes", "t.state", "t.outcome", "t.result", "t.trigger", "t.tries", "t.head_at_start", "t.created_at", "t.ended_at"])
    .where(kx.refIn(db, "t", pairs)).where(scoped).orderBy("t.id");
  const runs = q.k.selectFrom("task_runs as r").innerJoin("tasks as t", "t.id", "r.task_id").innerJoin(want, (j) => j.onRef("k.repo", "=", "t.repo").onRef("k.number", "=", "t.number"))
    .select(["t.repo", "t.number", "r.id", "r.task_id", "r.end_kind", "r.outcome", "r.layer", "r.fault", "r.error", "r.ended_at"])
    // Only infra ends need their data here (movedEnd): an outcome end's holds its whole result.
    .select((eb) => eb.case().when("r.end_kind", "=", "infra").then(eb.ref("r.end_data")).else(null).end().as("end_data"))
    .where(kx.refIn(db, "t", pairs)).where(scoped).orderBy("r.id");
  return { tasks, runs };
}

/** AutoCraft's own updates of `pairs`, the rows ownChainOf follows (carryOwnChains' first statement). */
export const ownChainQuery = (db: Db, pairs: readonly (readonly [string, number])[]) =>
  queryDb(db).k.selectFrom("tasks as t").select(["t.repo", "t.number", "t.head_at_start", "t.pushed_head"])
    .where(kx.refIn(db, "t", pairs)).where("t.state", "=", "done")
    .where("t.kind", "in", ["update", "conflict"]).where("t.requested_by", "is", null).where("t.pushed_head", "is not", null).orderBy("t.id");

/**
 * The tasks carryOwnChain may read for each item of `want` (a table named `k` with repo, number and head): its done CI fixes and
 * updates at its head or at a head one of its own updates started from, a superset of the heads of its chain. Oldest first.
 */
export function carryCandidatesQuery(db: Db, want: AliasedExpression<{ repo: string | null; number: number | null; head: string | null }, "k">, pairs: readonly (readonly [string, number])[]) {
  const q = queryDb(db);
  return q.k.selectFrom("tasks as t").innerJoin(want, (j) => j.onRef("k.repo", "=", "t.repo").onRef("k.number", "=", "t.number"))
    .select(["t.repo", "t.number", "t.id", "t.kind", "t.scope", "t.pushes", "t.outcome", "t.result", "t.trigger", "t.head_at_start", "t.created_at", "t.ended_at"])
    .where(kx.refIn(db, "t", pairs)).where("k.head", "is not", null).where("t.state", "=", "done").where("t.kind", "in", ["ci-fix", "update"])
    .where((eb) => eb.or([eb("t.head_at_start", "=", eb.ref("k.head")), eb("t.head_at_start", "in", ownChainQuery(db, pairs).clearSelect().clearOrderBy()
      .select("t.head_at_start").where("t.repo", "=", kx.ref<string>("k.repo")).where("t.number", "=", kx.ref<number>("k.number")))]))
    .orderBy("t.id");
}

/** triesAtMany from its rows: triesOfRows of each spec, then, with `own` and `carry` given, carryOwnChain of each spec with a head. */
export function triesOfMany(rows: TriesRows, specs: readonly TriesSpec[], releasedAt: string | null): Map<string, Partial<Record<TriesKey, Tries>>> {
  const out = new Map<string, Partial<Record<TriesKey, Tries>>>();
  const tasksBy = new Map<string, TriesTaskRow[]>(), runsBy = new Map<string, TriesRunRow[]>();
  for (const r of rows.tasks as (TriesTaskRow & { repo: string; number: number | string })[]) pushRow(tasksBy, `${r.repo}#${Number(r.number)}`, r);
  for (const r of rows.runs as (TriesRunRow & { repo: string; number: number | string })[]) pushRow(runsBy, `${r.repo}#${Number(r.number)}`, r);
  for (const s of specs) {
    const key = keyOf(s.item);
    out.set(key, triesOfRows(tasksBy.get(key) ?? [], runsBy.get(key) ?? [], s.head, s.since, releasedAt));
  }
  if (rows.own && rows.carry) {
    const ownBy = new Map<string, OwnRow[]>(), carryBy = new Map<string, CarryRow[]>();
    for (const r of rows.own as (OwnRow & { repo: string; number: number | string })[]) pushRow(ownBy, `${r.repo}#${Number(r.number)}`, r);
    for (const r of rows.carry as (CarryRow & { repo: string; number: number | string })[]) pushRow(carryBy, `${r.repo}#${Number(r.number)}`, r);
    for (const s of specs) {
      if (s.head === null) continue;
      const key = keyOf(s.item), chain = ownChainOf(ownBy.get(key) ?? [], s.head), heads = new Set([s.head, ...chain]);
      carryOwnChain((carryBy.get(key) ?? []).filter((t) => t.head_at_start !== null && heads.has(t.head_at_start)), s.head, s.since, chain, out.get(key)!);
    }
  }
  return out;
}

/**
 * triesRowsMany's rows of `item` after a step moved tasks (`moved`, each as the table holds it now) and inserted others
 * (`inserted`), read again at the same `head` with a tries window `since` no wider than the one they were read with: the rows of
 * `rows` of the item, changed in memory. Null when they cannot follow in memory: a window that widened, a task that came into
 * scope with runs not read, or a move that changed AutoCraft's own chain from the head (whose tasks were not read). Pure.
 */
export function triesRowsAfter(rows: TriesRows, item: ItemKey, o: { head: string | null; since: string | null; readSince: string | null; moved: readonly Task[]; inserted: readonly Task[] }): TriesRows | null {
  const { head, since } = o;
  if (o.readSince !== null && (since === null || since < o.readSince)) return null;
  const mine = (r: unknown): boolean => { const x = r as { repo: string; number: number | string }; return x.repo === item.repo && Number(x.number) === item.number; };
  const taskRow = (t: Task) => ({
    repo: t.item.repo, number: t.item.number, id: t.id, kind: t.kind, scope: t.scope, pushes: t.pushes ? 1 : 0, state: t.state, outcome: t.outcome,
    result: t.result === null ? null : json(t.result), trigger: json(t.trigger), tries: t.tries, head_at_start: t.headAtStart, created_at: t.createdAt, ended_at: t.endedAt,
  });
  const live = (state: string): boolean => state === "queued" || state === "running";
  const byId = new Map<number, unknown>(rows.tasks.filter(mine).map((r) => [Number((r as TriesTaskRow).id), r]));
  for (const t of o.moved) {
    if (byId.has(t.id)) byId.set(t.id, taskRow(t));
    else if (live(t.state)) return null;
  }
  for (const t of o.inserted) byId.set(t.id, taskRow(t));
  const runs = rows.runs.filter(mine) as TriesRunRow[];
  const endedSince = new Set(runs.filter((r) => since !== null && r.ended_at !== null && r.ended_at >= since).map((r) => Number(r.task_id)));
  const inScope = (t: TriesTaskRow): boolean => live(t.state)
    || ((head === null || t.head_at_start === head) && (since === null || t.created_at >= since || endedSince.has(Number(t.id))));
  const tasks = [...byId.values()].filter((r) => inScope(r as TriesTaskRow)).sort((a, b) => Number((a as TriesTaskRow).id) - Number((b as TriesTaskRow).id));
  const kept = new Set(tasks.map((r) => Number((r as TriesTaskRow).id)));
  const out: TriesRows = { tasks, runs: runs.filter((r) => kept.has(Number(r.task_id))) };
  if (!rows.own || !rows.carry) return out;
  const own = (rows.own.filter(mine) as OwnRow[]).slice();
  const carry = new Map<number, unknown>((rows.carry.filter(mine) as CarryRow[]).map((r) => [Number(r.id), r]));
  for (const t of o.moved) {
    if (t.state === "done" && (t.kind === "update" || t.kind === "conflict") && t.requestedBy === null && t.pushedHead !== null) own.push({ repo: item.repo, number: item.number, head_at_start: t.headAtStart, pushed_head: t.pushedHead } as OwnRow);
    if (t.state === "done" && (t.kind === "ci-fix" || t.kind === "update")) { const { state: _s, tries: _t, ...r } = taskRow(t); carry.set(t.id, r); }
    else carry.delete(t.id);
  }
  if (head !== null && JSON.stringify(ownChainOf(own, head)) !== JSON.stringify(ownChainOf(rows.own.filter(mine) as OwnRow[], head))) return null;
  return { ...out, own, carry: [...carry.values()].sort((a, b) => Number((a as CarryRow).id) - Number((b as CarryRow).id)) };
}

/** triesAt's counts of one item from its tasks and runs in scope (oldest first), before carryOwnChain. */
function triesOfRows(taskRows: readonly TriesTaskRow[], runRows: readonly TriesRunRow[], head: string | null, since: string | null, releasedAt: string | null): Partial<Record<TriesKey, Tries>> {
  const endedSince = new Set(runRows.filter((r) => since !== null && r.ended_at !== null && (r.ended_at as string) >= since).map((r) => Number(r.task_id)));
  const counted = (t: { id: number | string; state: string; head_at_start: string | null; created_at: string }) => (head === null || t.head_at_start === head)
    && (since === null || t.created_at >= since || t.state === "queued" || t.state === "running" || endedSince.has(Number(t.id)));
  const out: Partial<Record<TriesKey, Tries>> = {};
  const keyOfTask = new Map<number, TriesKey>();
  const running = new Set<number>();
  // Queued or running tasks: the infra bound counts all their ends, also those before `since`.
  const live = new Set<number>();
  // The `tries` of each counted task that runs may still take off `work`: a failed run whose end the reducer never applied raised none.
  const triesLeft = new Map<number, number>();
  const stalledTasks = new Set<number>();
  // Tasks that ended at the infra bound: the next task of their key goes on with their same-error streak, while its backoff
  // series and overall bound count afresh. Their own ends clear `infra` and `infraBound` instead of raising them: such a task is
  // done, so every later end is another task's, and the first of them, which the reducer applies without it in the counts, finds
  // both at zero.
  const atBound = new Set<number>();
  // A proof-only retry of a review takeover (trigger.takeover.proof) is a new `do` task with a key of its own, but it goes on from
  // the takeover task that ended at the infra bound: per retry task, that task, whose same-error streak it carries (seedProofRetry).
  const proofFrom = new Map<number, number>();
  const takeovers: { id: number; trigger: TaskTrigger }[] = [];
  for (const t of taskRows) {
    const trigger = parse<TaskTrigger>(t.trigger as string | null, {});
    const key = triesKey({ kind: t.kind as TaskKind, id: Number(t.id), trigger }) as TriesKey;
    keyOfTask.set(Number(t.id), key);
    if (t.state === "done" && parse<TaskResult | null>(t.result as string | null, null)?.cannot?.rule === "infra-repeats") atBound.add(Number(t.id));
    if (t.kind === "do" && trigger.preset === "takeover" && trigger.takeover) {
      const tk = trigger.takeover;
      if (tk.proof) {
        const before = takeovers.filter((x) => x.trigger.takeover && sameTakeover(trigger, x.trigger.takeover.reviews, x.trigger.takeover.clock) && atBound.has(x.id)).pop();
        if (before) proofFrom.set(Number(t.id), before.id);
      }
      if (t.state === "done") takeovers.push({ id: Number(t.id), trigger });
    }
    if (t.state === "running") running.add(Number(t.id));
    if (t.state === "queued" || t.state === "running") live.add(Number(t.id));
    const e = (out[key] ??= { head, since, work: 0, infra: 0 });
    if (!counted(t as { id: number; state: string; head_at_start: string | null; created_at: string })) continue;
    triesLeft.set(Number(t.id), Number(t.tries));
    e.work += Number(t.tries);
    // An end that leaves the trigger in place counts as one failed work try (design 3.4); `tries` is raised only by failed runs.
    const result = parse<TaskResult | null>(t.result as string | null, null);
    const shape = { kind: t.kind as TaskKind, scope: t.scope as Task["scope"], pushes: Number(t.pushes) === 1, trigger };
    if (t.kind === "update" && trigger.notOurs) (e.updatedFor ??= []).push(trigger.notOurs.main);
    if (t.kind === "update" && t.state === "done") {
      if (result?.unclean) {
        e.unclean = { taskId: Number(t.id), base: result.unclean.base };
        // The default head the poll had stored when the update started: the mirror may not have read `base` yet.
        if (trigger.notOurs?.main) e.unclean.from = trigger.notOurs.main;
        if (result.unclean.problems?.length) e.unclean.problems = result.unclean.problems;
      }
      else delete e.unclean;
    }
    // A conflict that did not fail ends the unclean update's hold. One started for a lint refusal ends it only once it pushed,
    // found the default branch merged, or found the branch cannot take the merge (a landing refusal: the merge batch merges on
    // AutoCraft's side): a session that changed nothing leaves the problems in place, so it counts toward the conflict's tries
    // instead of sending the PR back to an update that fails at lint again.
    const conflictEnded = t.outcome !== "failed" && (!trigger.lintRefused || t.outcome === "pushed" || !!result?.mergedDefault || !!result?.landing);
    if (t.kind === "conflict" && t.state === "done" && conflictEnded && out.update?.unclean) delete out.update.unclean;
    const notOurs = t.state === "done" && notOursEnd(shape, t.outcome as Task["outcome"], result);
    if (notOurs) (e.notOurs ??= []).push({ taskId: Number(t.id), tests: trigger.failingTests ?? [] });
    const stalled = t.state === "done" && !notOurs && endsWithoutProgress(shape, t.outcome as Task["outcome"], result);
    if (stalled) { e.work += 1; stalledTasks.add(Number(t.id)); }
    if (t.state === "done") e.nothingToDo = stalled && t.outcome === "nothing-to-do";
    if (Number(t.tries) > 0 || t.outcome === "nothing-to-do") e.lastTaskId = Number(t.id);
  }
  const newest = new Map<number, number>();
  for (const r of runRows) newest.set(Number(r.task_id), Number(r.id));
  // Per key: own faults from before the release, and whether the newest counted try was an own fault. Only then are they
  // released: a question whose last failure was the work's stays.
  const releasable = new Map<TriesKey, number>();
  const lastTry = new Map<TriesKey, { at: string; own: boolean }>();
  const tried = (key: TriesKey, at: string, own: boolean) => { if (at >= (lastTry.get(key)?.at ?? "")) lastTry.set(key, { at, own }); };
  // Per task: its stops that a later run went on from, before the run read now (stopsOfRuns).
  const wentOn = new Map<number, number>();
  // A proof-only retry starts with the same-error streak of the takeover task that ended at the infra bound, as a later task of
  // the same key does (atBound): its backoff series and overall bound count afresh. Once per retry task, before its first run is
  // counted; its predecessor's runs are all counted by then.
  const seeded = new Set<number>();
  const seedProofRetry = (taskId: number) => {
    const from = proofFrom.get(taskId);
    if (from === undefined || seeded.has(taskId)) return;
    seeded.add(taskId);
    const e = out[keyOfTask.get(taskId) as TriesKey], p = out[keyOfTask.get(from) as TriesKey];
    if (!e || !p) return;
    if (p.sameInfra) e.sameInfra = { ...p.sameInfra, taskId, carries: true };
  };
  for (const r of runRows) {
    if (r.ended_at === null) continue;
    const taskId = Number(r.task_id);
    seedProofRetry(taskId);
    const e = out[keyOfTask.get(taskId) as TriesKey];
    if (!e) continue;
    const ended = r.ended_at as string;
    const applying = running.has(taskId) && newest.get(taskId) === Number(r.id);
    const key = keyOfTask.get(taskId)!;
    // A progress stop is never an own fault.
    const stopped = r.end_kind === "infra" && isStopLayer(r.layer as string | null);
    const unread = r.end_kind === "infra" && r.layer === UNREAD_LAYER;
    // A source over its size limit is no try and no infra failure; only the newest end's reading holds the item (lastSource).
    // So is a commit AutoCraft's clone lacks objects of after a repair, which holds it as lastClone, and a toolchain image that
    // lacks packages the CI gate installs, which holds it as lastPackages; all count as `sourceSize` here.
    const sourceSize = r.end_kind === "infra" && (r.layer === SOURCE_SIZE_LAYER || r.layer === CLONE_INCOMPLETE_LAYER || r.layer === PACKAGES_LAYER);
    // A run whose task stopped running while it ran (CancelledEnd, and old runner-layer ends of such a stop) is no try, no infra
    // failure and no end of the task's that decides a hold: it counts toward nothing, as a call given back does not.
    const cancelled = cancelledRun(r.end_kind as string | null, r.layer as string | null, r.error as string | null);
    const own = !stopped && !unread && !sourceSize && !cancelled && ownFault(r);
    const before = wentOn.get(taskId) ?? 0;
    if (stopped && wentOnOfLayer(r.layer as string) === true) wentOn.set(taskId, before + 1);
    // A stop that could not go on ended the try as a failed one, which raised the task's `tries` as a failed end does.
    const countedStop = stopped && before >= STOPS_CONTINUED_MAX;
    // A call its bound Task Runner gave back, or a report lost with its session, says nothing about the task or a layer
    // (retry.ts): it never counts, also for runs before this rule.
    // A head the PR had left before the run read its diff (InfraEnd.movedTo): the reducer cancelled the task, so it says nothing
    // about a layer either.
    const givenBack = r.end_kind === "infra" && ((r.layer === "runner" && (String(r.error ?? "").startsWith(GIVEN_BACK) || String(r.error ?? "").startsWith(REPORT_LOST))) || movedEnd(r));
    const inWindow = (since === null || ended >= since) && !applying;
    // The infra bound's window: a live task's ends count whatever moved `since`, so a task that stays queued cannot rerun for days.
    const boundWindow = (live.has(taskId) || since === null || ended >= since) && !applying;
    if (r.end_kind === "infra" && !stopped && !own && !givenBack && !unread && !sourceSize && !cancelled) {
      if (inWindow) e.infra = atBound.has(taskId) ? 0 : e.infra + 1;
      if (boundWindow && !String(r.error ?? "").startsWith(NO_ROOM)) {
        // The next task's bound starts again from its own first end. A task that ended at the bound need not have asked a person
        // (a car's CI fix asks nobody): a later car's fix at the head gets its own count too.
        if (atBound.has(taskId)) delete e.infraBound;
        else e.infraBound = (e.infraBound ?? 0) + 1;
        const k = infraErrorKey(String(r.error ?? "")), s = e.sameInfra;
        const goesOn = s !== undefined && s.key === k && (s.taskId === taskId || s.carries === true);
        e.sameInfra = { key: k, n: goesOn ? s.n + 1 : 1, taskId, ...(atBound.has(taskId) && { carries: true as const }) };
      }
    } else if (r.end_kind === "infra" && unread && !givenBack && inWindow) e.unread = (e.unread ?? 0) + 1;
    // Only an outcome, a stop a run went on from, or a stop past STOPS_CONTINUED_MAX (a failed work try, as a failed outcome
    // is) ends the bound: a dropped stop started over at the seed, and a pending one may still be dropped. A stop dropped after
    // a run had gone on from it (StoppedData.wentOnBefore) still ends it, though it no longer counts among the task's stops
    // that went on.
    else if ((r.end_kind === "outcome" || countedStop || (stopped && (wentOnOfLayer(r.layer as string) === true
      || (r.layer === STOP_LAYERS.dropped && parse<StoppedData | null>(r.end_data as string | null, null)?.wentOnBefore === true)))) && boundWindow) {
      delete e.sameInfra;
      delete e.infraBound;
    }
    // Each failed run raised its task's `tries` by one, so a released own fault can come off `work` again.
    const left = triesLeft.get(taskId) ?? 0;
    if (countedStop && left > 0 && !applying) {
      triesLeft.set(taskId, left - 1);
      tried(key, ended, false);
    } else if (r.outcome === "failed" && left > 0 && !applying) {
      triesLeft.set(taskId, left - 1);
      tried(key, ended, own);
      if (own && releasedAt !== null && ended < releasedAt) releasable.set(key, (releasable.get(key) ?? 0) + 1);
      else if (own) e.own = (e.own ?? 0) + 1;
    } else if (r.end_kind === "outcome" && stalledTasks.has(taskId) && newest.get(taskId) === Number(r.id)) tried(key, ended, false);
    // A call given back, a lost report or a cancelled run is no end of the task's: the newest end before it still decides the infra hold.
    if (!givenBack && !cancelled && (e.lastEndedAt === undefined || ended >= e.lastEndedAt)) {
      e.lastEndedAt = ended;
      delete e.lastLayer;
      delete e.lastFault;
      delete e.lastUnread;
      delete e.lastSource;
      delete e.lastClone;
      delete e.lastPackages;
      if (r.end_kind === "infra" && own) e.lastFault = true;
      else if (unread) e.lastUnread = (r.error as string | null) ?? "";
      else if (sourceSize && r.layer === PACKAGES_LAYER) {
        const d = parse<Partial<PackagesMissingData>>(r.end_data as string | null, {});
        const packages = Array.isArray(d.packages) ? d.packages.filter((p): p is string => typeof p === "string") : [];
        if (typeof d.toolchain === "string" && d.toolchain && typeof d.image === "string" && d.image) e.lastPackages = { toolchain: d.toolchain, image: d.image, packages, ...(typeof d.more === "number" && d.more > 0 && { more: d.more }) };
      }
      else if (sourceSize && r.layer === CLONE_INCOMPLETE_LAYER) {
        const d = parse<Partial<CloneIncompleteData>>(r.end_data as string | null, {});
        if (d.head && (d.on === "pr" || d.on === "default")) {
          const missing = Array.isArray(d.missing) ? d.missing.filter((m): m is string => typeof m === "string") : [];
          e.lastClone = { head: d.head, on: d.on, missing, lacks: typeof d.lacks === "number" ? d.lacks : missing.length };
        }
      }
      else if (sourceSize) {
        const d = parse<Partial<SourceSizeData>>(r.end_data as string | null, {});
        if (d.head && (d.on === "pr" || d.on === "default") && typeof d.bytes === "number") e.lastSource = { head: d.head, on: d.on, bytes: d.bytes, setting: d.setting ?? "", ...(d.atLeast && { atLeast: d.atLeast }), ...(d.seen !== undefined && { seen: d.seen }) };
      }
      else if (r.end_kind === "infra" && !stopped) e.lastLayer = r.layer as InfraLayer;
    }
  }
  for (const taskId of proofFrom.keys()) seedProofRetry(taskId);
  for (const [key, n] of releasable) if (lastTry.get(key)?.own) out[key]!.work -= n;
  return out;
}

/** The heads AutoCraft's own updates of an item (`own`: its done update and conflict tasks nobody requested that pushed) came from, back from `head`, newest first. */
function ownChainOf(own: readonly OwnRow[], head: string): string[] {
  const from = new Map<string, string>();
  for (const r of own) if (r.head_at_start && r.pushed_head && r.head_at_start !== r.pushed_head) from.set(r.pushed_head, r.head_at_start);
  const chain: string[] = [];
  const seen = new Set([head]);
  for (let cur = from.get(head); cur && !seen.has(cur) && chain.length < OWN_CHAIN_MAX; cur = from.get(cur)) {
    chain.push(cur);
    seen.add(cur);
  }
  return chain;
}

/** carryOwnChain of one item from its done CI fixes and updates at `head` and the heads of `chain` (`rows`, oldest first). */
function carryOwnChain(rows: readonly CarryRow[], head: string, since: string | null, chain: string[], out: Partial<Record<TriesKey, Tries>>): void {
  const inWindow = (t: { created_at: string; ended_at: string | null }) => since === null || t.created_at >= since || (t.ended_at !== null && t.ended_at >= since);
  const ends: NonNullable<Tries["notOurs"]> = [];
  const updatedFor: NonNullable<Tries["updatedFor"]> = [];
  // Of the newest CI fix end so far (rows run oldest first).
  let undiagnosed: Tries["undiagnosed"];
  for (const t of rows) {
    const trigger = parse<TaskTrigger>(t.trigger as string | null, {});
    const result = parse<TaskResult | null>(t.result as string | null, null);
    const shape = { kind: t.kind as TaskKind, scope: t.scope as Task["scope"], pushes: Number(t.pushes) === 1, trigger };
    const window = inWindow(t as { created_at: string; ended_at: string | null });
    if (t.kind === "ci-fix" && triesKey({ kind: "ci-fix", trigger }) === "ci-fix") {
      const outcome = t.outcome as Task["outcome"];
      undiagnosed = undiagnosedEnd(shape, outcome, result) ? { taskId: Number(t.id), checks: [...(result?.noLog?.checks ?? [])].sort(), ...(!window && { answered: true as const }) } : undefined;
      if (t.head_at_start !== head && window && notOursEnd(shape, outcome, result)) ends.push({ taskId: Number(t.id), tests: trigger.failingTests ?? [], head: t.head_at_start as string });
    }
    if (t.kind === "update" && t.head_at_start !== head && window && trigger.notOurs) updatedFor.push(trigger.notOurs.main);
  }
  const entry = (key: TriesKey): Tries => (out[key] ??= { head, since, work: 0, infra: 0 });
  if (ends.length) {
    const e = entry("ci-fix");
    e.notOurs = [...ends, ...(e.notOurs ?? [])];
  }
  if (updatedFor.length) {
    const e = entry("update");
    e.updatedFor = [...updatedFor, ...(e.updatedFor ?? [])];
  }
  if (chain.length) entry("update").ownFrom = chain;
  if (undiagnosed) entry("ci-fix").undiagnosed = undiagnosed;
}

// ---- task_runs

type RunDbRow = {
  id: number | string; task_id: number | string; try: number | string; runner_login: string | null; runner_helper: string | null; call_id: string | null;
  workspace_id: string | null; requested_workspace_id: string | null; claimed_at: string; ended_at: string | null; end_kind: string | null; outcome: string | null; layer: string | null;
  fault: string | null; error: string | null; end_data: string | null; gate: string | null; turns: number | string; cost: number | string; cost_unreported: number | string; transcript: string | null;
  merged_default: string | null; no_log_checks: string | null;
};
/** Every column but pass_record and steer_record, read on their own where wanted: pass_record by a try that resumes or goes on from an earlier run, and to withdraw a run's calls (loadPassRecord); steer_record by a review run's steering, before and after each of its turns and at its end, and by a try that would go on from that run's passes (loadSteerRecord). */
const RUN_COLS = kx.cols("task_runs").filter((c) => c !== "pass_record" && c !== "steer_record");

/** What `end_data` holds for an outcome end: the parts of a RunEnd the table has no column for. `error` holds a failed end's `why`. */
type OutcomeData = { why?: string; result?: TaskResult; cannot?: CannotBlock; pushedHead?: string };

/**
 * A diff that could not be read (UnreadEnd) is stored as end_kind `infra` with this layer, which no InfraLayer takes, as a
 * progress stop is (STOP_LAYERS); its head is in `end_data`.
 */
export const UNREAD_LAYER = "diff-unread";
type UnreadData = { head: string };
/**
 * A source over its size limit (SourceSizeEnd) is stored as end_kind `infra` with this layer, which no InfraLayer takes, as an
 * unread diff is: no try and no infra failure. Its error is the end's `error`, the rest is in `end_data`.
 */
export const SOURCE_SIZE_LAYER = "source-size";
type SourceSizeData = Omit<SourceSizeEnd, "end" | "error">;
/**
 * A commit AutoCraft's clone lacks objects of after a repair (CloneIncompleteEnd) is stored as end_kind `infra` with this layer,
 * which no InfraLayer takes, as a source over its size limit is: no try and no infra failure. Its error is the end's `error`, the
 * rest is in `end_data`.
 */
export const CLONE_INCOMPLETE_LAYER = "clone-incomplete";
type CloneIncompleteData = Omit<CloneIncompleteEnd, "end" | "error">;
/**
 * A gate build task's toolchain image that lacks packages the CI gate installs (PackagesMissingEnd) is stored as end_kind `infra`
 * with this layer, which no InfraLayer takes, as a source over its size limit is: no try and no infra failure. Its error is the
 * end's `error`, the rest is in `end_data`.
 */
export const PACKAGES_LAYER = "packages-missing";
type PackagesMissingData = Omit<PackagesMissingEnd, "end" | "error">;
/**
 * A run whose task stopped running while it ran (CancelledEnd) is stored as end_kind `infra` with this layer, which no InfraLayer
 * takes, as an unread diff is: no try and no infra failure.
 */
export const CANCELLED_LAYER = "cancelled";
/** How the error of an old run starts that a cancelled task's stop ended as a runner-layer infra end, before CANCELLED_LAYER. */
const OLD_CANCELLED = /^the job was stopped: task \d+ is (cancelled|gone)\b/;
/**
 * Whether a stored run end is a cancelled end (CancelledEnd): layer CANCELLED_LAYER, or a runner-layer end of an older release
 * whose error says its task was cancelled or gone while it ran (src/task/session.ts TaskStoppedError).
 */
export const cancelledRun = (endKind: string | null, layer: string | null, error: string | null): boolean =>
  endKind === "infra" && (layer === CANCELLED_LAYER || (layer === "runner" && OLD_CANCELLED.test(error ?? "")));

/** What `end_data` holds for an infra end that names the live head its diff read found (InfraEnd.movedTo). */
type InfraData = { movedTo?: string };
/** Whether a run's stored end is an infra end that names the live head its diff read found (InfraEnd.movedTo). */
const movedEnd = (r: { end_kind: string | null; end_data: string | null }): boolean =>
  r.end_kind === "infra" && typeof parse<InfraData>(r.end_data, {}).movedTo === "string";

/** What `end_data` holds for a progress stop (src/data/task/stops.ts STOP_LAYERS); readers go through `endOf`. */
type StoppedData = {
  limit: SessionLimit; note: string; fromStop?: true;
  /** A stop a run went on from and a later run dropped, its workspace or session gone (markStop); endRun never sets it. */
  wentOnBefore?: true;
};

/**
 * Whether a run failed on AutoCraft's own fault: fault `own`, or layer `harness`, the only mark of a release before the fault
 * column. Drop the layer test with the layer write in endRun, after the next deploy after 2026-12-07.
 */
const ownFault = (r: { fault: string | null; layer: string | null }): boolean => r.fault === "own" || r.layer === "harness";

function endOf(r: RunDbRow): RunEnd | null {
  if (r.end_kind === null) return null;
  if (r.end_kind === "infra" && isStopLayer(r.layer)) {
    const d = parse<StoppedData>(r.end_data, { limit: "cap", note: "" });
    const wentOn = wentOnOfLayer(r.layer as string);
    return { end: "stopped", limit: d.limit, error: r.error ?? "", note: d.note, ...(wentOn !== undefined && { wentOn }), ...(d.fromStop && { fromStop: true as const }) };
  }
  if (r.end_kind === "infra" && r.layer === UNREAD_LAYER) return { end: "unread", head: parse<UnreadData>(r.end_data, { head: "" }).head, error: r.error ?? "" };
  if (r.end_kind === "infra" && r.layer === PACKAGES_LAYER) return { end: "packages-missing", ...parse<PackagesMissingData>(r.end_data, { toolchain: "", image: "", packages: [] }), error: r.error ?? "" };
  if (r.end_kind === "infra" && r.layer === CLONE_INCOMPLETE_LAYER) return { end: "clone-incomplete", ...parse<CloneIncompleteData>(r.end_data, { head: "", on: "pr", missing: [], lacks: 0 }), error: r.error ?? "" };
  if (r.end_kind === "infra" && r.layer === SOURCE_SIZE_LAYER) return { end: "source-size", ...parse<SourceSizeData>(r.end_data, { head: "", on: "pr", bytes: 0, limitBytes: 0, setting: "" }), error: r.error ?? "" };
  if (r.end_kind === "infra" && r.layer === CANCELLED_LAYER) return { end: "cancelled", error: r.error ?? "" };
  const own = ownFault(r);
  if (r.end_kind === "infra") {
    if (own) return { end: "fault", error: r.error ?? "" };
    const movedTo = parse<InfraData>(r.end_data, {}).movedTo;
    return { end: "infra", layer: r.layer as InfraLayer, error: r.error ?? "", ...(typeof movedTo === "string" && { movedTo }) };
  }
  const d = parse<OutcomeData>(r.end_data, {});
  if (r.outcome === "failed") return { end: "outcome", outcome: "failed", why: d.why ?? r.error ?? "", ...(d.result ? { result: d.result } : {}), ...(d.cannot ? { cannot: d.cannot } : {}), ...(own ? { own: true as const } : {}) };
  return { end: "outcome", outcome: r.outcome as "pushed", result: d.result ?? { summary: "" }, ...(d.pushedHead ? { pushedHead: d.pushedHead } : {}) };
}

const runOf = (r: RunDbRow): TaskRun => ({
  id: Number(r.id), taskId: Number(r.task_id), try: Number(r.try),
  runner: r.runner_login === null ? null : { login: r.runner_login, helper: r.runner_helper }, callId: r.call_id, workspaceId: r.workspace_id,
  ...(r.requested_workspace_id !== null && { requestedWorkspaceId: r.requested_workspace_id }),
  claimedAt: r.claimed_at, endedAt: r.ended_at, end: endOf(r), gate: parse<GateRecord[]>(r.gate, []), turns: Number(r.turns), cost: Number(r.cost),
  ...(Number(r.cost_unreported) > 0 && { costUnreported: Number(r.cost_unreported) }), transcript: r.transcript,
  ...(r.merged_default !== null && { mergedDefault: r.merged_default }),
  // SQL NULL is nothing recorded; the JSON text 'null' is a first read that found a log.
  ...(r.no_log_checks !== null && { noLogChecks: parse<string[] | null>(r.no_log_checks, null) }),
});

export async function insertRun(db: Db, run: Omit<TaskRun, "id" | "endedAt" | "end" | "gate" | "turns" | "cost" | "transcript">, restricted: 0 | 1 = 0): Promise<TaskRun> {
  const q = queryDb(db);
  return db.write(async () => {
    const r = await q.get(q.k.insertInto("task_runs").values({
      task_id: run.taskId, try: run.try, runner_login: run.runner?.login ?? null, runner_helper: run.runner?.helper ?? null, call_id: run.callId,
      workspace_id: run.workspaceId, claimed_at: run.claimedAt, restricted,
    }).returning(RUN_COLS));
    return runOf(r as RunDbRow);
  });
}

/**
 * Moves a queued task to running and inserts its run: null when the task was not queued (moveTask's guard), else the run. On
 * Postgres one statement (the update as a CTE the insert reads), on SQLite the two statements in turn.
 */
export async function claimRun(db: Db, taskId: number, run: Omit<TaskRun, "id" | "endedAt" | "end" | "gate" | "turns" | "cost" | "transcript">, o: { id?: number | null; restricted?: boolean } = {}): Promise<TaskRun | null> {
  const restricted = o.restricted === true ? 1 : 0;
  if (db.dialect !== "postgres") return (await moveTask(db, taskId, ["queued"], { state: "running", at: run.claimedAt })) ? await insertRun(db, run, restricted) : null;
  const q = queryDb(db);
  return db.write(async () => {
    const k = q.k as any;
    const id = o.id ?? null;
    const moved = k.with("m", () => k.updateTable("main.tasks").set({ state: "running", ended_at: null }).where("id", "=", taskId).where("state", "in", ["queued"]).returning("id"));
    const insert = (b: any) => b.insertInto("main.task_runs").columns([...(id === null ? [] : ["id"]), "task_id", "try", "runner_login", "runner_helper", "call_id", "workspace_id", "claimed_at", "restricted"])
      .expression((eb: any) => eb.selectFrom("m").select([
        ...(id === null ? [] : [eb.cast(eb.val(id), "bigint").as("id")]),
        "m.id", eb.cast(eb.val(run.try), "bigint").as("try"), eb.cast(eb.val(run.runner?.login ?? null), "text").as("runner_login"), eb.cast(eb.val(run.runner?.helper ?? null), "text").as("runner_helper"),
        eb.cast(eb.val(run.callId), "text").as("call_id"), eb.cast(eb.val(run.workspaceId), "text").as("workspace_id"), eb.cast(eb.val(run.claimedAt), "text").as("claimed_at"),
        eb.cast(eb.val(restricted), "bigint").as("restricted"),
      ]));
    // With its id taken beforehand (nextRunId), deferred in a pipelined write (predicted: the task was still queued), so the
    // statements the claim issues next go in the same message. Data-modifying CTEs must be at the top level.
    if (id !== null && q.defers()) {
      await q.defer(moved.with("w", (b: any) => insert(b).returning("id")).selectNoFrom([kx.deferredCheck("w", 1, `claim of task ${taskId}`)]));
      return { ...run, id, endedAt: null, end: null, gate: [], turns: 0, cost: 0, transcript: null };
    }
    const r = await q.get(insert(moved).returning(RUN_COLS));
    return r ? runOf(r as RunDbRow) : null;
  });
}

/**
 * Postgres, in a pipelined write (Db.defers): an id for the run a claim inserts (claimRun `id`), taken from the table's identity
 * sequence. A read that goes in the message of the statements issued beside it. Null elsewhere: the insert takes its own.
 */
export async function nextRunId(db: Db): Promise<number | null> {
  if (db.dialect !== "postgres" || !db.defers()) return null;
  const q = queryDb(db);
  const r = await q.get(q.k.selectNoFrom(kx.nextSerial("task_runs", "id").as("id")));
  return r ? Number(r.id) : null;
}

/**
 * Marks a task as run on its starter's restricted Task Runner, or not (src/remote/restricted.ts): each claim sets it by the route it
 * took, so a try a trusted runner takes after a restricted one is trusted again. Joins the caller's write.
 */
export async function setTaskRestricted(db: Db, taskId: number, restricted: boolean): Promise<void> {
  const q = queryDb(db);
  await q.run(q.k.updateTable("main.tasks").set({ restricted: restricted ? 1 : 0 }).where("id", "=", taskId).where("restricted", "<>", restricted ? 1 : 0));
}

/** Ends a live run once; false when it had ended. */
/** Ends an open run; false when it had ended. `turns` and `cost` replace what the run's turns added (noteRun) only when given. */
export async function endRun(db: Db, id: number, end: RunEnd, o: { at: string; turns?: number; cost?: number; transcript?: string | null }): Promise<boolean> {
  const q = queryDb(db);
  let error: string | null = null, endData: string | null = null;
  // An own fault (and an own failed try, which triesAt releases under new code; a cannot end is never one) is fault `own`.
  // AutoCraft's own fault is stored as an end without an outcome, as an infra end is. Layer `harness` beside fault `own` keeps
  // a rollback to the release before the fault column reading both as AutoCraft's own; drop it after the next deploy after
  // 2026-12-07 (with ownFault's layer test).
  const own = end.end === "fault" || (end.end === "outcome" && end.outcome === "failed" && end.own === true && !end.cannot);
  if (end.end === "infra" || end.end === "fault" || end.end === "cancelled") {
    error = end.error;
    if (end.end === "infra" && end.movedTo !== undefined) endData = json({ movedTo: end.movedTo } satisfies InfraData);
  } else if (end.end === "unread") {
    error = end.error;
    endData = json({ head: end.head } satisfies UnreadData);
  } else if (end.end === "source-size") {
    error = end.error;
    endData = json({ head: end.head, on: end.on, bytes: end.bytes, limitBytes: end.limitBytes, setting: end.setting, ...(end.atLeast && { atLeast: end.atLeast }), ...(end.seen !== undefined && { seen: end.seen }) } satisfies SourceSizeData);
  } else if (end.end === "clone-incomplete") {
    error = end.error;
    endData = json({ head: end.head, on: end.on, missing: end.missing, lacks: end.lacks } satisfies CloneIncompleteData);
  } else if (end.end === "packages-missing") {
    error = end.error;
    endData = json({ toolchain: end.toolchain, image: end.image, packages: end.packages, ...(end.more && { more: end.more }) } satisfies PackagesMissingData);
  } else if (end.end === "stopped") {
    error = end.error;
    endData = json({ limit: end.limit, note: end.note, ...(end.fromStop && { fromStop: true as const }) } satisfies StoppedData);
  } else if (end.outcome === "failed") {
    error = end.why;
    endData = json({ why: end.why, ...(end.result ? { result: end.result } : {}), ...(end.cannot ? { cannot: end.cannot } : {}) } satisfies OutcomeData);
  }
  else endData = json({ result: end.result, ...(end.pushedHead ? { pushedHead: end.pushedHead } : {}) } satisfies OutcomeData);
  const set = {
    ended_at: o.at, end_kind: end.end === "fault" || end.end === "stopped" || end.end === "unread" || end.end === "source-size" || end.end === "clone-incomplete" || end.end === "packages-missing" || end.end === "cancelled" ? "infra" : end.end, outcome: end.end === "outcome" ? end.outcome : null,
    layer: end.end === "infra" ? end.layer : end.end === "stopped" ? STOP_LAYERS.stopped : end.end === "unread" ? UNREAD_LAYER : end.end === "source-size" ? SOURCE_SIZE_LAYER : end.end === "clone-incomplete" ? CLONE_INCOMPLETE_LAYER : end.end === "packages-missing" ? PACKAGES_LAYER : end.end === "cancelled" ? CANCELLED_LAYER : own ? "harness" : null, fault: own ? "own" : null, error, end_data: endData,
    ...(o.turns !== undefined && { turns: o.turns }), ...(o.cost !== undefined && { cost: o.cost }), transcript: o.transcript ?? null,
  };
  const keepsRecord = end.end === "stopped" || end.end === "infra";
  // The run's journal serves only its own next job; a later try starts its stages afresh. A gate stage still open at an infra
  // end stays (pruneStages takes it later): its push may have landed before the cut, and the task's next run finds it there
  // (src/task/session.ts headMovedEnd).
  const keepsGate = (eb: kx.AnyEb) => eb.not(eb.and([eb("stage", "like", `${GATE_STAGE_PREFIX}%`), eb("result", "is", null)]));
  // A stop or infra end of a task that had already ended drops its own passes record, unless it is the last run of a done task.
  const dropsRecord = (eb: kx.AnyEb) => eb.or([
    eb("task_id", "in", eb.selectFrom("main.tasks").select("id").where("state", "=", "cancelled")),
    eb.and([eb("task_id", "in", eb.selectFrom("main.tasks").select("id").where("state", "=", "done")),
      eb.exists(eb.selectFrom("main.task_runs as l").select(eb.lit(1).as("one")).whereRef("l.task_id", "=", "main.task_runs.task_id").where("l.id", ">", id))]),
  ]);
  if (db.dialect === "postgres") {
    // One statement: the end, then the journal's rows, which read the run the end touched.
    const k = q.k as any;
    return db.write(async () => {
      const qb = k.with("e", () => k.updateTable("main.task_runs").set({ ...set, pass_record: keepsRecord ? (eb: kx.AnyEb) => eb.case().when(dropsRecord(eb)).then(null).else(eb.ref("pass_record")).end() : null })
        .where("id", "=", id).where("ended_at", "is", null).returning("id"))
        .with("d", () => k.deleteFrom("main.task_run_stages").where("run_id", "=", id).where((eb: kx.AnyEb) => eb.exists(eb.selectFrom("e").select(eb.lit(1).as("one"))))
          .$if(end.end === "infra", (qb: any) => qb.where(keepsGate)).returning("run_id"));
      // Deferred in a pipelined write (predicted: the run was open).
      if (q.defers()) {
        await q.defer(qb.selectNoFrom([kx.deferredCheck("e", 1, `run ${id} end`)]));
        return true;
      }
      const row = await q.get(qb.selectFrom("e").select("e.id"));
      return row !== undefined;
    });
  }
  return db.write(async () => {
    const ended = (await q.run(q.k.updateTable("task_runs").set({
      ...set,
      // A stop keeps its passes record while its task is live: the next try goes on from it (src/task/session.ts continuation). An
      // infra end keeps its record too, though no try reads it: if it is a done task's last run, the record is its only cost
      // record (moveTask). Any other end drops it. The task's end drops what such runs kept (moveTask).
      ...(!keepsRecord && { pass_record: null }),
    }).where("id", "=", id).where("ended_at", "is", null))).changes === 1;
    if (ended && keepsRecord) {
      await q.run(q.k.updateTable("main.task_runs").set({ pass_record: null }).where("id", "=", id).where("pass_record", "is not", null).where(dropsRecord));
    }
    if (ended) {
      const rows = q.k.deleteFrom("main.task_run_stages").where("run_id", "=", id);
      await q.run(end.end !== "infra" ? rows : rows.where(keepsGate));
    }
    return ended;
  });
}

/** Whether a run ended on AutoCraft's own fault (FaultEnd) after `after`, or ever when `after` is null. */
export async function ownFaultAfter(db: Db, after: string | null): Promise<boolean> {
  const q = queryDb(db);
  return (await q.get(ownFaultQuery(db, after))) !== undefined;
}

/** ownFaultAfter's statement: one row while such a run exists. */
export function ownFaultQuery(db: Db, after: string | null) {
  let sel = queryDb(db).k.selectFrom("task_runs").select("id").where((eb) => eb.or([eb("fault", "=", "own"), eb("layer", "=", "harness")])).where("end_kind", "=", "infra");
  if (after !== null) sel = sel.where("ended_at", ">", after);
  return sel.limit(1);
}

/** The runs that ended on AutoCraft's own fault (FaultEnd) at or after `since`, newest task first, one per task. */
export async function ownFaultsSince(db: Db, since: string): Promise<{ taskId: number; kind: string; item: ItemKey; at: string; error: string }[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("task_runs as r").innerJoin("tasks as t", "t.id", "r.task_id")
    .select(["r.task_id", "t.kind", "t.repo", "t.number", "r.ended_at", "r.error"])
    .where((eb) => eb.or([eb("r.fault", "=", "own"), eb("r.layer", "=", "harness")])).where("r.end_kind", "=", "infra").where("r.ended_at", ">=", since).orderBy("r.id", "desc").limit(50));
  const seen = new Set<number>();
  return rows.flatMap((r) => {
    const taskId = Number(r.task_id);
    if (seen.has(taskId)) return [];
    seen.add(taskId);
    return [{ taskId, kind: r.kind as string, item: { repo: r.repo as string, number: Number(r.number) }, at: r.ended_at as string, error: (r.error as string | null) ?? "" }];
  }).slice(0, 20);
}

export async function addGateRecord(db: Db, runId: number, record: GateRecord): Promise<void> {
  const q = queryDb(db);
  await db.write(async () => {
    const r = await q.get(q.k.selectFrom("task_runs").select("gate").where("id", "=", runId));
    if (!r) return;
    const gate = parse<GateRecord[]>(r.gate, []);
    // One record per gate pass: a journaled stage's replay writes its record again when a stop came before it.
    if (record.commit !== undefined && gate.some((g) => g.turn === record.turn && g.commit === record.commit)) return;
    gate.push(record);
    await q.run(q.k.updateTable("task_runs").set({ gate: json(gate) }).where("id", "=", runId));
  });
}

export async function loadRun(db: Db, id: number): Promise<TaskRun | null> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("task_runs").select(RUN_COLS).where("id", "=", id));
  return r ? runOf(r as RunDbRow) : null;
}

/** Records the default-branch head an open merge run (update, conflict or ci-fix) merged (TaskRun.mergedDefault). 1 statement. */
export async function pinMergedDefault(db: Db, runId: number, sha: string): Promise<void> {
  const q = queryDb(db);
  await retryRows(db, () => atomically(db, 1, async () => await q.run(q.k.updateTable("main.task_runs").set({ merged_default: sha }).where("id", "=", runId).where("ended_at", "is", null))));
}

/** Records what the logs an open ci-fix run's session was given showed (TaskRun.noLogChecks): the unread checks, or null when a log was read. 1 statement. */
export async function pinNoLogChecks(db: Db, runId: number, checks: string[] | null): Promise<void> {
  const q = queryDb(db);
  await retryRows(db, () => atomically(db, 1, async () => await q.run(q.k.updateTable("main.task_runs").set({ no_log_checks: json(checks) }).where("id", "=", runId).where("ended_at", "is", null))));
}

/** The runs of each task, oldest first; one statement. */
export async function runsOfTasks(db: Db, taskIds: readonly number[]): Promise<Map<number, TaskRun[]>> {
  const out = new Map<number, TaskRun[]>();
  if (!taskIds.length) return out;
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("task_runs").select(RUN_COLS).where(kx.inList(db, "task_id", taskIds, "bigint")).orderBy("id"));
  for (const r of rows.map((x) => runOf(x as RunDbRow))) (out.get(r.taskId) ?? out.set(r.taskId, []).get(r.taskId)!).push(r);
  return out;
}

/** What the runs of all of an item's tasks cost together: the reported costs, and the turns that reported none. */
export async function itemRunCost(db: Db, item: ItemKey): Promise<{ cost: number; costUnreported: number }> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("task_runs as r").innerJoin("tasks as t", "t.id", "r.task_id")
    .select((eb) => [eb.fn.sum<number | string | null>("r.cost").as("cost"), eb.fn.sum<number | string | null>("r.cost_unreported").as("unreported")])
    .where("t.repo", "=", item.repo).where("t.number", "=", item.number));
  return { cost: Number(r?.cost ?? 0), costUnreported: Number(r?.unreported ?? 0) };
}

export async function runsOf(db: Db, taskId: number): Promise<TaskRun[]> {
  return (await queryDb(db).all(runsQuery(db, taskId))).map((r) => runOf(r as RunDbRow));
}

/** The query of runsOf, for a statement that reads it beside its own. */
const runsQuery = (db: Db, taskId: number) => queryDb(db).k.selectFrom("task_runs").select(RUN_COLS).where("task_id", "=", taskId).orderBy("id");

/** The passes and steer records of a task run, as a wake reads them for its earlier runs (RunRowsRead.records). */
export type RunRecords = { pass: PassRecord | null; steer: ReviewSteer | null };

/**
 * The change topics whose counters a task run's kept rows (src/task/run-rows.ts) are read at: its task and its steer record (task_runs
 * is a `core` table), its workspace, and the environments (their rows only), repo and item a wake reads.
 */
export const RUN_ROW_TOPICS = { task: "core", steer: "core", workspace: "workspaces", envs: "envs", repo: "repos", item: "items" } as const;
export type RunRowPart = keyof typeof RUN_ROW_TOPICS;

/**
 * What a wake of a task run (each start of its job: the first, a resume after a restart, or a wake from a park) reads beside the kept parts: the item's sessions, the run's
 * passes record, the calls `callIds` with the session each continues and the prompt it was queued with, the calls bound to the
 * workspace, the environments, the repo and the item (its `ref` row).
 */
export type RunRowsWake = {
  item: ItemKey; callIds: readonly number[];
  /** The run's try: the wake also reads the earlier tries' ends (earlierTries), the task's runs and the ended tasks of the item's live sessions. */
  try?: number;
  /** With `try`, the passes and steer records of the task's earlier runs that ended on infrastructure (what a fresh try carries). */
  records?: boolean;
  /** The calls the run's passes record names, with the session each continues and the prompt it was queued with (an open one's). */
  passCalls?: boolean;
};

/** The rows readRunRows read; a kept part it skipped is undefined, and so is a part it was not asked for. */
export type RunRowsRead = {
  seqs: Record<RunRowPart, number>;
  task: Task | null | undefined;
  workspace: WorkspaceRow | null | undefined;
  /** The run's steer record (null: none, or the run is gone). */
  steer?: ReviewSteer | null;
  /** The run's passes record (null: none, or the run is gone). */
  pass?: PassRecord | null;
  sessions?: ItemSession[];
  /** The task's runs, oldest first, the run itself included. */
  runs?: TaskRun[];
  /** The ends of the task's tries before the run's (earlierTries). */
  tries?: EarlierTry[];
  /** The ended tasks other than this one of each of the item's live sessions (earlierTasks), by session id. */
  earlier?: Map<number, EarlierTask[]>;
  /** RunRecords of the task's earlier runs that ended on infrastructure, by run id. */
  records?: Map<number, RunRecords>;
  calls?: Map<number, CallSummary>;
  origins?: Map<number, CallOrigin>;
  /** With `passCalls`, the ids of the calls the passes record names that `calls` holds (the others are gone). */
  passCalls?: number[];
  bound?: BoundCall[];
  envs?: EnvRecord[];
  repo?: RepoRow | null;
  item?: ItemOf<"ref"> | null;
};

/**
 * A task run's rows in one statement: the counters of RUN_ROW_TOPICS, the task, workspace `workspaceId` when given and run
 * `runId`'s steer record when given (its passes record too with `wake`); with `wake`, also the parts RunRowsWake names; with
 * `slow`, that item's and repo's rows and the environments; with `envs`, the environments; with `earlierOf`, the ended tasks of
 * that session (earlierTasks). A kept part (one of RUN_ROW_TOPICS)
 * whose topic's counter equals the one in `kept` is not read (undefined): no write to its table committed since the caller read
 * it. The sessions, calls and runs have no counter of their own and are read whenever asked for. Inside a write transaction every
 * part is read, as Postgres moves the counters only at commit.
 */
export async function readRunRows(db: Db, o: { taskId: number; workspaceId: number | null; runId?: number; wake?: RunRowsWake; slow?: ItemKey; envs?: boolean; earlierOf?: number; kept: Partial<Record<RunRowPart, number>> }): Promise<RunRowsRead> {
  const k = queryDb(db).k;
  const fresh = db.inTransaction("write");
  const part = (query: SelectQueryBuilder<any, any, any>, name: RunRowPart): kx.ColumnRead => {
    const kept = o.kept[name];
    return fresh || kept === undefined ? query : {
      query, skip: (eb) => eb(eb.fn.coalesce(eb.selectFrom("change_seq").select("seq").where("topic", "=", RUN_ROW_TOPICS[name]), eb.lit(0)), "=", kept),
    };
  };
  const cols: Record<string, kx.ColumnRead> = {
    seqs: k.selectFrom("change_seq").select(["topic", "seq"]).where("topic", "in", [...new Set(Object.values(RUN_ROW_TOPICS))]),
    task: part(k.selectFrom("tasks").select(TASK_COLS).where("id", "=", o.taskId), "task"),
  };
  if (o.workspaceId !== null) cols.workspace = part(workspacesByIdQuery(db, [o.workspaceId]), "workspace");
  if (o.runId !== undefined) cols.steer = part(runRecordQuery(db, o.runId, "steer_record"), "steer");
  const w = o.wake;
  const slow = w?.item ?? o.slow;
  if (w) {
    const ids = [...new Set(w.callIds)];
    if (o.runId !== undefined) cols.pass = runRecordQuery(db, o.runId, "pass_record");
    cols.sessions = sessionsQuery(db, w.item);
    if (ids.length) {
      cols.calls = callsQuery(db, ids);
      cols.origins = callOriginsQuery(db, ids);
    }
    if (w.passCalls && o.runId !== undefined) {
      const named = passCallIds(db, o.runId);
      cols.passCalls = callsQuery(db, named);
      // Only an open call is taken back, the only reader of its origin.
      cols.passOrigins = callOriginsQuery(db, named).where((eb) => eb.or([eb("state", "in", ["queued", "leased"]), eb.and([eb("state", "=", "done"), eb("consumed_at", "is", null)])]));
    }
    if (o.workspaceId !== null) cols.bound = boundCallsQuery(db, o.workspaceId);
    if (w.try !== undefined) {
      cols.runs = runsQuery(db, o.taskId);
      cols.tries = earlierTriesQuery(db, o.taskId, w.try);
      cols.earlier = earlierTasksQuery(db, { item: w.item }, o.taskId);
      if (w.records && o.runId !== undefined) {
        cols.records = k.selectFrom("task_runs").select(["id", "pass_record", "steer_record"]).where("task_id", "=", o.taskId).where("id", "<", o.runId).where("end_kind", "=", "infra");
      }
    }
  }
  if (o.earlierOf !== undefined && !w) cols.earlier = earlierTasksQuery(db, { sessionId: o.earlierOf }, o.taskId);
  if (slow || o.envs) cols.envs = part(envsColumns(db).envs, "envs");
  if (slow) {
    cols.repo = part(reposQuery(db, { names: [slow.repo] }), "repo");
    cols.item = part(itemsQuery(db, [slow], "ref"), "item");
  }
  const r = await kx.readColumns(db, cols, "task.readRunRows");
  const seq = (t: string): number => Number((r.seqs ?? []).find((x) => x.topic === t)?.seq ?? 0);
  const task = r.task === null ? undefined : r.task[0] ? taskOf(r.task[0] as unknown as TaskDbRow) : null;
  const workspace = o.workspaceId === null ? null : r.workspace === null ? undefined : workspacesOf(r.workspace ?? []).get(o.workspaceId) ?? null;
  const out: RunRowsRead = { seqs: Object.fromEntries(Object.entries(RUN_ROW_TOPICS).map(([name, topic]) => [name, seq(topic)])) as Record<RunRowPart, number>, task, workspace };
  if (o.runId !== undefined && r.steer !== null) out.steer = runRecordOf<ReviewSteer>(r.steer?.[0], "steer_record");
  if (w) {
    if (o.runId !== undefined) out.pass = runRecordOf<PassRecord>(r.pass?.[0], "pass_record");
    out.sessions = sessionRowsOf(r.sessions ?? []);
    out.calls = callsOf([...(r.calls ?? []), ...(r.passCalls ?? [])]);
    out.origins = new Map([...(r.origins ?? []), ...(r.passOrigins ?? [])].map((x) => [Number(x.id), callOriginOf(x as Parameters<typeof callOriginOf>[0])]));
    if (cols.passCalls) out.passCalls = [...new Set((r.passCalls ?? []).map((x) => Number(x.id)))];
    if (o.workspaceId !== null) out.bound = boundCallsOf(r.bound ?? []);
    if (w.try !== undefined) {
      out.runs = (r.runs ?? []).map((x) => runOf(x as unknown as RunDbRow));
      out.tries = earlierTriesOf(r.tries ?? []);
      out.earlier = earlierTasksOf(r.earlier ?? []);
      if (cols.records) {
        out.records = new Map((r.records ?? []).map((x) => [Number(x.id), { pass: runRecordOf<PassRecord>(x, "pass_record"), steer: runRecordOf<ReviewSteer>(x, "steer_record") }]));
      }
    }
  }
  if (o.earlierOf !== undefined && !w) out.earlier = earlierTasksOf(r.earlier ?? []);
  if (cols.envs && r.envs !== null) out.envs = envsOf(r.envs ?? [], [], []);
  if (slow) {
    if (r.repo !== null) out.repo = reposOf(r.repo ?? []).get(slow.repo) ?? null;
    if (r.item !== null) out.item = itemsFrom<"ref">(r.item ?? []).get(refKey(slow.repo, slow.number)) ?? null;
  }
  return out;
}

/** A task and its runs, oldest first, in one statement: what a run's end reads (its newest run, the run, its stops). */
export async function loadTaskRuns(db: Db, taskId: number): Promise<{ task: Task | null; runs: TaskRun[] }> {
  const k = queryDb(db).k;
  const r = await kx.readColumns(db, {
    task: k.selectFrom("tasks").select(TASK_COLS).where("id", "=", taskId),
    runs: k.selectFrom("task_runs").select(RUN_COLS).where("task_id", "=", taskId).orderBy("id"),
  }, "task.loadTaskRuns");
  const task = r.task?.[0];
  return { task: task ? taskOf(task as unknown as TaskDbRow) : null, runs: (r.runs ?? []).map((x) => runOf(x as unknown as RunDbRow)) };
}

/** A task's progress stops as its runs show them (stopsOfRuns); `exclude`: the run whose end is being applied. 1 statement. */
export async function taskStops(db: Db, taskId: number, exclude: number | null = null): Promise<TaskStops> {
  return stopsOfRuns(await runsOf(db, taskId), exclude);
}

/**
 * Marks whether the task's next run went on from a stop's workspace (StoppedEnd.wentOn). The run after an infra end looks at
 * the same pending stop again: when it finds the workspace or session gone, it starts at the kind's seed and the stop counts
 * as dropped (not pending, not among the stops that went on), and a stop that had gone on keeps that in its end_data
 * (StoppedData.wentOnBefore), so triesAt still ends the infra bound at it. A stop already dropped stays as it is. Marking
 * went on: 1 statement; marking dropped: 2 statements.
 */
export async function markStop(db: Db, runId: number, wentOn: boolean): Promise<void> {
  const q = queryDb(db);
  if (wentOn) {
    await db.write(async () => await q.run(q.k.updateTable("task_runs").set({ layer: STOP_LAYERS.wentOn })
      .where("id", "=", runId).where("end_kind", "=", "infra").where(kx.inList(db, "layer", STOPPED_LAYERS.filter((l) => l !== STOP_LAYERS.wentOn)))));
    return;
  }
  await db.write(async () => {
    const r = await q.get(q.k.selectFrom("task_runs").select(["layer", "end_data"]).where("id", "=", runId).where("end_kind", "=", "infra"));
    if (r?.layer === STOP_LAYERS.stopped) {
      await q.run(q.k.updateTable("task_runs").set({ layer: STOP_LAYERS.dropped })
        .where("id", "=", runId).where("end_kind", "=", "infra").where("layer", "=", STOP_LAYERS.stopped));
    } else if (r?.layer === STOP_LAYERS.wentOn) {
      // The layer guard keeps a mark made since the read from being overwritten with stale end_data.
      const d = parse<StoppedData>(r.end_data as string | null, { limit: "cap", note: "" });
      await q.run(q.k.updateTable("task_runs").set({ layer: STOP_LAYERS.dropped, end_data: json({ ...d, wentOnBefore: true as const } satisfies StoppedData) })
        .where("id", "=", runId).where("end_kind", "=", "infra").where("layer", "=", STOP_LAYERS.wentOn));
    }
  });
}

/** The tasks of the runs claimed by a Task Runner, not ended and with no workspace recorded yet, by id. 1 statement; joins a wave. */
export async function unplacedRunTasks(db: Db): Promise<Map<number, Task>> {
  return unplacedRunTasksOf(await queryDb(db).all(unplacedRunTasksQuery(db)));
}

const unplacedRunTasksQuery = (db: Db) => {
  const k = queryDb(db).k;
  return k.selectFrom("tasks").select(TASK_COLS).where("id", "in", k.selectFrom("task_runs").select("task_id")
    .where("ended_at", "is", null).where("runner_login", "is not", null).where("workspace_id", "is", null));
};
const unplacedRunTasksOf = (rows: readonly Record<string, unknown>[]): Map<number, Task> =>
  new Map(rows.map((r) => { const t = taskOf(r as unknown as TaskDbRow); return [t.id, t] as const; }));

/** Runs claimed and not ended, for the sweep and the runner lease checks. */
export async function liveRuns(db: Db, o?: { runner?: string; taskId?: number }): Promise<TaskRun[]> {
  return liveRunsOf(await queryDb(db).all(liveRunsQuery(db, o)));
}

const liveRunsQuery = (db: Db, o?: { runner?: string; taskId?: number }) => {
  let sel = queryDb(db).k.selectFrom("task_runs").select(RUN_COLS).where("ended_at", "is", null);
  if (o?.runner !== undefined) sel = sel.where("runner_login", "=", o.runner);
  if (o?.taskId !== undefined) sel = sel.where("task_id", "=", o.taskId);
  return sel.orderBy("id");
};
const liveRunsOf = (rows: readonly Record<string, unknown>[]): TaskRun[] => rows.map((r) => runOf(r as unknown as RunDbRow));

/** What the session environment's slot use reads (src/item/facts.ts workspacePool). */
export type SlotUse = { workspaces: Map<number, WorkspaceRow>; runs: TaskRun[]; sessions: ItemSession[]; runTasks: Map<number, Task> };

/**
 * The slot use of environment `env` in one statement: its workspaces in `states`, the live runs, the live item sessions and the
 * tasks of the runs not placed yet.
 */
export async function loadSlotUse(db: Db, env: string, states: readonly WorkspaceStateName[]): Promise<SlotUse> {
  return slotUseOf(await kx.readColumns(db, slotUseColumns(db, states, env), "task.loadSlotUse"), env);
}

/**
 * The enabled environments (loadEnvs) and the slot use of the workspaces in `states` of every environment, which slotUseOf narrows to
 * one (slotUseColumns' rows), in one statement: what the session environment's pool reads (src/item/facts.ts loadPool).
 */
export async function loadEnvsAndSlotUse(db: Db, states: readonly WorkspaceStateName[], nowMs: number): Promise<{ envs: EnvRecord[]; use: Parameters<typeof slotUseOf>[0] }> {
  const r = await kx.readColumns(db, { ...envsColumns(db, { enabled: true }), ...slotUseColumns(db, states) }, "task.loadEnvsAndSlotUse");
  return { envs: envsOf(r.envs ?? [], r.running ?? [], r.logSteps ?? [], nowMs), use: r };
}

/**
 * The queries of loadSlotUse as columns (`kx.readColumns`), for a statement that reads them beside its own; without `env`, the
 * workspaces of every environment, which slotUseOf narrows to one.
 */
export function slotUseColumns(db: Db, states: readonly WorkspaceStateName[], env?: string) {
  return { workspaces: envWorkspacesQuery(db, states, env), runs: liveRunsQuery(db), sessions: liveSessionsQuery(db), runTasks: unplacedRunTasksQuery(db) };
}

/** The slot use of environment `env` from slotUseColumns' rows. Pure. */
export function slotUseOf(r: Readonly<Record<keyof ReturnType<typeof slotUseColumns>, readonly Record<string, unknown>[] | null>>, env: string): SlotUse {
  return {
    workspaces: workspacesOf((r.workspaces ?? []).filter((w) => w.env_id === env)), runs: liveRunsOf(r.runs ?? []), sessions: sessionRowsOf(r.sessions ?? []),
    runTasks: unplacedRunTasksOf(r.runTasks ?? []),
  };
}

/** How long a claimed run with no workspace and no call yet counts as about to call (liveRunLanes): its pod normally starts within it. */
export const FIRST_CALL_WAIT_MS = 3 * 60_000;

/**
 * The runs claimed and not ended: their login, what decides where they run (src/runner/core-route.ts runLane), and `calling`: the
 * run is about to take one of its runner's call slots, as its current call is queued and not yet leased, its workspace is ready
 * and it has made no call yet, or it was claimed within FIRST_CALL_WAIT_MS and has neither (so one routing pass after another does
 * not bind the same room again while its pod starts). A run in its passes (no main call, and a pass record that names calls) is
 * calling only while one of its pass calls is queued on its own login: a leased pass call is counted among the leases, a finished
 * one takes no slot, and one queued on another login is not this login's: it holds a slot of the login it waits on, and
 * `elsewhere` names that login once for each such call (empty for a run with a main call or no pass calls). The workspace rule
 * applies only to a run with neither a main call nor pass calls. A run whose call is leased (counted among the leases), whose pod
 * is slow to start, or that works between calls (a build, a check, a push) is not calling. `taskId`: the run's task. `ownQueued`:
 * how many of its pass calls are queued on its own login (0 for a run with a main call or no pass calls).
 */
export async function liveRunLanes(db: Db, nowMs: number): Promise<RunLane[]> {
  const q = queryDb(db);
  const rows = await q.all(liveRunLanesQuery(db));
  const callIds = laneCallIds(rows);
  const queued: Record<string, unknown>[] = [];
  for (const part of kx.chunks(callIds)) queued.push(...await q.all(q.k.selectFrom("main.remote_calls").select("id").where(kx.inList(db, "id", part, "bigint")).where("state", "=", "queued")));
  return runLanesOf(rows, queued, nowMs);
}

/** A live run as liveRunLanes gives it. */
export type RunLane = { taskId: number; login: string; kind: TaskKind; pushes: boolean; requestedBy: { login: string } | null; calling: boolean; elsewhere: string[]; ownQueued: number };

/** The calls run `runId`'s passes record names, as a condition on remote_calls.id (the record holds call ids as text). */
function passCallIds(db: Db, runId: number) {
  const pass = kx.jsonObjectValues(db, "pr.pass_record", "$.calls", "call", "pc");
  return (eb: kx.AnyEb) => eb("id", "in", kx.schemaEb(eb).selectFrom("task_runs as pr").crossJoin(pass.from).select(kx.digitsInt(db, pass.value, 15).as("v")).where("pr.id", "=", runId));
}

/**
 * The queries of liveRunLanes in one statement's columns (`kx.readColumns`): `lanes` the runs, `queued` the queued calls among
 * every call a live run names (its main call, or the calls of its pass record), which runLanesOf narrows to the ones it reads.
 */
export function runLanesColumns(db: Db) {
  const k = queryDb(db).k;
  // task_runs.call_id and the pass record hold call ids as text.
  const live = (eb: kx.Eb) => kx.schemaEb(eb).selectFrom("task_runs as lr").where("lr.ended_at", "is", null).where("lr.runner_login", "is not", null);
  const pass = kx.jsonObjectValues(db, "pr.pass_record", "$.calls", "call", "pc");
  return {
    lanes: liveRunLanesQuery(db),
    queued: k.selectFrom("main.remote_calls as c").select("c.id").where("c.state", "=", "queued").where((eb) => eb.or([
      eb("c.id", "in", live(eb).select(kx.digitsInt(db, "lr.call_id", 15).as("v")).where("lr.call_id", "is not", null)),
      eb("c.id", "in", kx.schemaEb(eb).selectFrom("task_runs as pr").crossJoin(pass.from).select(kx.digitsInt(db, pass.value, 15).as("v"))
        .where("pr.ended_at", "is", null).where("pr.runner_login", "is not", null).where("pr.call_id", "is", null)),
    ])).orderBy("c.id"),
  };
}

const liveRunLanesQuery = (db: Db) => queryDb(db).k.selectFrom("task_runs as r").innerJoin("tasks as t", "t.id", "r.task_id")
  .select((eb) => ["r.task_id as task_id", "r.runner_login as login", "t.kind as kind", "t.pushes as pushes", "t.requested_by as requested_by", "r.call_id as call_id", "r.workspace_id as workspace_id", "r.claimed_at as claimed_at",
    // The record holds the whole saved plan; only a run with no main call reads it, so no other run's is fetched.
    eb.case().when("r.call_id", "is", null).then(eb.ref("r.pass_record")).else(null).end().as("pass_record")])
  .where("r.ended_at", "is", null).where("r.runner_login", "is not", null);

// Each run's pass calls (task_runs.pass_record), with the login each was placed on; only runs with no main call read them.
const passCallsOf = (rows: readonly Record<string, unknown>[]): { id: number; login: string | null }[][] => rows.map((r) => {
  if (r.call_id) return [];
  const calls = parse<Partial<PassRecord> | null>(r.pass_record as string | null, null)?.calls;
  return calls && typeof calls === "object"
    ? Object.values(calls).flatMap((c) => (c && typeof c.call === "string" && /^\d{1,15}$/.test(c.call) ? [{ id: Number(c.call), login: c.login ?? null }] : []))
    : [];
});

const laneCallIds = (rows: readonly Record<string, unknown>[]): number[] =>
  [...new Set([...rows.flatMap((r) => (r.call_id ? [Number(r.call_id)] : [])), ...passCallsOf(rows).flatMap((cs) => cs.map((c) => c.id))])];

/** The live runs of liveRunLanes from its rows and the queued calls read (`queued` may name calls no run names). Pure. */
export function runLanesOf(rows: readonly Record<string, unknown>[], queuedRows: readonly Record<string, unknown>[], nowMs: number): RunLane[] {
  const passCalls = passCallsOf(rows);
  const named = new Set(laneCallIds(rows));
  const queued = new Set(queuedRows.map((c) => Number(c.id)).filter((id) => named.has(id)));
  return rows.map((r, i) => {
    const own = (r.login as string).toLowerCase(), passes = passCalls[i]!;
    const waiting = passes.filter((c) => queued.has(c.id));
    const ownLogin = (c: { login: string | null }) => c.login === null || c.login.toLowerCase() === own;
    return {
      taskId: Number(r.task_id), login: r.login as string, kind: r.kind as TaskKind, pushes: Number(r.pushes) === 1, requestedBy: r.requested_by ? { login: r.requested_by as string } : null,
      calling: r.call_id ? queued.has(Number(r.call_id))
        : passes.length ? waiting.some(ownLogin)
        : r.workspace_id !== null || nowMs - Date.parse(r.claimed_at as string) < FIRST_CALL_WAIT_MS,
      elsewhere: waiting.flatMap((c) => (ownLogin(c) ? [] : [c.login!])),
      ownQueued: waiting.filter(ownLogin).length,
    };
  });
}

/**
 * The newest run of each running task when that run has ended: its end was written but the reducer has not applied it (a
 * lost `run-ended` or `run-lost`). The task step hands each end to the reducer again; the event keys make that idempotent.
 */
export async function endedRunsOfRunningTasks(db: Db, o?: { taskId?: number }): Promise<TaskRun[]> {
  return (await queryDb(db).all(endedRunsQuery(db, o))).map((r: unknown) => runOf(r as RunDbRow));
}

function endedRunsQuery(db: Db, o?: { taskId?: number }) {
  const q = queryDb(db);
  let sel = q.k.selectFrom("task_runs as r").innerJoin("tasks as t", "t.id", "r.task_id").select(RUN_COLS.map((c) => `r.${c}` as const) as any)
    .where("t.state", "=", "running").where("r.ended_at", "is not", null)
    .where((eb: any) => eb.not(eb.exists(eb.selectFrom("task_runs as n").select(eb.lit(1).as("one")).whereRef("n.task_id", "=", "r.task_id").whereRef("n.id", ">", "r.id"))));
  if (o?.taskId !== undefined) sel = sel.where("r.task_id", "=", o.taskId);
  return sel.orderBy("r.id");
}

/** What a task job reads before it acts on its task (taskJobRows). */
export type TaskJobRows = {
  task: Task | null;
  /** The task's open runs (liveRuns of the task). */
  live: TaskRun[];
  /** Its newest run when that ended while the task runs (endedRunsOfRunningTasks of the task). */
  ended: TaskRun[];
  /** The settings under the keys asked for (settingsQuery). */
  settings: Map<string, string | null>;
};

/** Task `taskId` with its open and lost-end runs, and the settings under `keys`, in one statement. */
export async function taskJobRows(db: Db, taskId: number, keys: readonly string[]): Promise<TaskJobRows> {
  return taskJobRowsOf(await kx.readColumns(db, taskJobColumns(db, taskId, keys), "task.jobRows"));
}

/** The queries of taskJobRows as columns (`kx.readColumns`), for a statement that reads them beside its own. */
export function taskJobColumns(db: Db, taskId: number, keys: readonly string[]) {
  return {
    task: queryDb(db).k.selectFrom("tasks").select(TASK_COLS).where("id", "=", taskId),
    live: liveRunsQuery(db, { taskId }), ended: endedRunsQuery(db, { taskId }), settings: settingsQuery(db, keys),
  };
}

/** Columns a statement reads beside its own (`kx.readColumns`, a facts load's `carry`). */
export type CarriedColumns = Readonly<Record<string, kx.ColumnRead>>;

/**
 * TaskJobRows from taskJobColumns read as columns of another statement (`carried`: its rows by column name); null when that
 * statement did not carry them.
 */
export function taskJobRowsOfCarried(carried: Readonly<Record<string, unknown>> | undefined): TaskJobRows | null {
  if (!carried?.task || !carried.settings) return null;
  const col = (name: string): Record<string, unknown>[] => [...(kx.columnRows(carried[name]) ?? [])];
  return taskJobRowsOf({ task: col("task"), live: col("live"), ended: col("ended"), settings: col("settings") });
}

/** TaskJobRows from taskJobColumns' rows. Pure. */
export function taskJobRowsOf(r: Readonly<Partial<Record<keyof ReturnType<typeof taskJobColumns>, readonly Record<string, unknown>[] | null>>>): TaskJobRows {
  const task = r.task?.[0];
  return {
    task: task ? taskOf(task as unknown as TaskDbRow) : null,
    live: liveRunsOf(r.live ?? []), ended: (r.ended ?? []).map((x) => runOf(x as unknown as RunDbRow)),
    settings: new Map((r.settings ?? []).map((x) => [String(x.key), x.value === null || x.value === undefined ? null : String(x.value)] as const)),
  };
}

/**
 * The agent run of each remote call among `callIds` (task_runs.call_id) that has one (remote_calls.run_id): the run whose
 * transcript is at `/agents/<run>/transcript`. Ids that are not remote call numbers are skipped.
 */
export async function agentRunsOfCalls(db: Db, callIds: readonly (string | null)[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const ids = [...new Set(callIds.filter((c): c is string => c !== null && /^\d{1,15}$/.test(c)).map(Number))];
  if (!ids.length) return out;
  const q = queryDb(db);
  for (const part of kx.chunks(ids)) {
    for (const r of await q.all(q.k.selectFrom("main.remote_calls").select(["id", "run_id"]).where(kx.inList(db, "id", part, "bigint")).where("run_id", "is not", null))) {
      out.set(String(r.id), Number(r.run_id));
    }
  }
  return out;
}

/** A task's newest run: its id and whether it is open; null when the task has none. */
export async function newestRunOf(db: Db, taskId: number): Promise<{ id: number; open: boolean } | null> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("task_runs").select(["id", "ended_at"]).where("task_id", "=", taskId).orderBy("id", "desc").limit(1));
  return r ? { id: Number(r.id), open: r.ended_at === null } : null;
}

/**
 * `stranded`: running tasks with no open run whose newest run ended before `endedBefore`, or that never had one: no executor ends
 * them, and no end the reducer applied moved them (the sweep corrects them, src/item/sweep.ts). Each with its item and its newest
 * run. `pendingEnd`: the ids of the running tasks whose newest run ended at or after `endedBefore`, whose own end may still apply
 * (a later sweep corrects them once it has not); never one with an open run or with no run.
 */
export async function strandedTasks(db: Db, endedBefore: string): Promise<{ stranded: { taskId: number; item: ItemKey; runId: number | null }[]; pendingEnd: Set<number> }> {
  const q = queryDb(db);
  const pendingEnd = new Set<number>();
  const running = await q.all(q.k.selectFrom("main.tasks").select(["id", "repo", "number"]).where("state", "=", "running").orderBy("id"));
  if (!running.length) return { stranded: [], pendingEnd };
  const runs = await q.all(q.k.selectFrom("task_runs").select(["id", "task_id", "ended_at"]).where(kx.inList(db, "task_id", running.map((r) => Number(r.id)), "bigint")));
  const newest = new Map<number, { id: number; endedAt: string | null }>();
  for (const r of runs) {
    const id = Number(r.id), taskId = Number(r.task_id);
    if ((newest.get(taskId)?.id ?? -1) < id) newest.set(taskId, { id, endedAt: r.ended_at === null ? null : String(r.ended_at) });
  }
  const stranded: { taskId: number; item: ItemKey; runId: number | null }[] = [];
  for (const t of running) {
    const n = newest.get(Number(t.id));
    if (n && n.endedAt === null) continue;
    if (n && n.endedAt !== null && n.endedAt >= endedBefore) { pendingEnd.add(Number(t.id)); continue; }
    stranded.push({ taskId: Number(t.id), item: { repo: t.repo, number: Number(t.number) }, runId: n?.id ?? null });
  }
  return { stranded, pendingEnd };
}
export * from "./sessions.ts";
export * from "./stops.ts";
export * from "./stages.ts";
