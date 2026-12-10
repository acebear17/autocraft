// reads: item_events, tasks, task_runs, questions, remote_calls, audit, mirror.comments, mirror.item_activity, item_sessions, workspaces, workspace_calls
// The rows of one item's Events and chat log (the item page): the core's history lines, tasks with their runs and questions,
// AutoCraft's GitHub writes (audit rows that carry the identity they were made as), and the mirror's comments, reviews and
// timeline events. Each source is read newest first, at most `limit` rows at or before `atMost`, so a page never reads an
// item's whole history; the dashboard merges them (src/dash/api/v2/events.ts).
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import type { EventKind, EventLine, ItemKey, Question, State, Via } from "../../item/contract.ts";
import type { Task, TaskRun } from "../../task/contract.ts";
import { questionsOf } from "../item/index.ts";
import { itemRunCost, runsOfTasks, tasksOf } from "../task/index.ts";
import { loadRunningSeeds, loadWorkspaces } from "../build/index.ts";

export type LogComment = { id: string; kind: "comment" | "review"; author: string | null; at: string; body: string; reviewState: string | null; url: string | null };
/** A history line with its event key: a GitHub comment's request carries `request:github:comment:<the comment's database id>`. */
export type LogEvent = EventLine & { key: string | null };
export type LogActivity = { id: string; kind: string; at: string; actor: string | null; label: string | null; afterOid: string | null };
/** One GitHub write: `identity` is `app`, `user:<login>` or `legacy` (the box account); `state` started, done or failed. */
export type LogWrite = { rowid: number; at: string; action: string; identity: string; state: string; url: string | null; commit: string | null; writeKey: string | null; error: string | null };
/** The model call a run's last turn went to: the model the Task Runner declared, else the one asked for, and its agent run. */
export type LogCall = { model: string | null; agentRun: number | null; progress: string | null };
/** What a running try's workspace is doing before or beside its model call: installing its dependencies, or being made or seeded. */
export type LogPreparing = "packages" | "workspace";

export type ItemLog = {
  events: LogEvent[];
  tasks: Task[];
  runs: Map<number, TaskRun[]>;
  questions: Question[];
  writes: LogWrite[];
  comments: LogComment[];
  activity: LogActivity[];
  /** By the run's `callId`. */
  calls: Map<string, LogCall>;
  /** By the run's id: the running tries whose workspace is being prepared. */
  preparing: Map<number, LogPreparing>;
  /** By the id of a run that has not ended: the session's tool calls in its workspace since the claim (seeding excluded). */
  toolCalls: Map<number, number>;
  /** What the runs of every task of the item cost, not only the page's: the reported costs, and the turns that reported none. */
  cost: number;
  costUnreported: number;
};

const parse = (text: string | null): Record<string, unknown> => {
  try {
    const v = text ? JSON.parse(text) as unknown : null;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

export async function loadItemLog(db: Db, item: ItemKey, o: { atMost: string | null; limit: number }): Promise<ItemLog> {
  const q = queryDb(db);
  const { repo, number } = item;
  const atMost = o.atMost ?? undefined;
  const [events, tasks, questions, writes, comments, activity, cost] = await db.together(() => Promise.all([
    q.all(q.k.selectFrom("item_events").select(["id", "at", "kind", "event_key", "actor", "via", "data", "state_before", "state_after", "line"])
      .where("repo", "=", repo).where("number", "=", number).$if(atMost !== undefined, (b) => b.where("at", "<=", atMost!))
      .orderBy("at", "desc").orderBy("id", "desc").limit(o.limit)),
    tasksOf(db, item, { limit: o.limit, ...(atMost !== undefined ? { atMost } : {}) }),
    questionsOf(db, item),
    // Every write through src/github/write.ts records the identity it was made as; other audit rows of the item are not GitHub writes.
    q.all(q.k.selectFrom("main.audit").select([kx.rowid("main.audit").as("rowid"), "at", "action", "details"])
      .where("target", "=", `${repo}#${number}`).where((eb) => kx.like(db, "details", eb.val('%"identity":%')))
      .$if(atMost !== undefined, (b) => b.where("at", "<=", atMost!))
      .orderBy("at", "desc").orderBy(kx.rowid("main.audit"), "desc").limit(o.limit)),
    q.all(q.k.selectFrom("main.comments").select(["id", "kind", "author", "created_at", "body", "review_state", "url"])
      .where("repo", "=", repo).where("number", "=", number).where("created_at", "is not", null)
      .$if(atMost !== undefined, (b) => b.where("created_at", "<=", atMost!))
      .orderBy("created_at", "desc").orderBy("id", "desc").limit(o.limit)),
    q.all(q.k.selectFrom("main.item_activity").select(["id", "kind", "at", "actor", "label", "after_oid"])
      .where("repo", "=", repo).where("number", "=", number).$if(atMost !== undefined, (b) => b.where("at", "<=", atMost!))
      .orderBy("at", "desc").orderBy("id", "desc").limit(o.limit)),
    itemRunCost(db, item),
  ]));
  const runs = await runsOfTasks(db, tasks.map((t) => t.id));
  const callIds = [...new Set([...runs.values()].flat().map((r) => r.callId).filter((c): c is string => c !== null && /^\d{1,15}$/.test(c)))];
  const calls = new Map<string, LogCall>();
  if (callIds.length) {
    const rows = await q.all(q.k.selectFrom("remote_calls").select(["id", "model", "asked_model", "run_id", "state", "progress"]).where(kx.inList(db, "id", callIds.map(Number), "bigint")));
    for (const r of rows) calls.set(String(r.id), { model: r.model ?? r.asked_model ?? null, agentRun: r.run_id === null ? null : Number(r.run_id), progress: r.state === "leased" ? r.progress ?? null : null });
  }
  const preparing = await preparingRuns(db, tasks, runs);
  // A run's `turns` counts finished model turns; a turn can hold many tool calls, so a running run also shows its workspace's calls.
  const toolCalls = new Map<number, number>();
  for (const r of [...runs.values()].flat()) {
    if (r.endedAt !== null || r.workspaceId === null || !/^\d{1,15}$/.test(r.workspaceId)) continue;
    const row = await q.get(q.k.selectFrom("main.workspace_calls").select((eb) => eb.fn.countAll().as("n"))
      .where("workspace_id", "=", Number(r.workspaceId)).where("created_at", ">=", r.claimedAt).where("tool", "!=", "seed"));
    toolCalls.set(r.id, Number(row?.n ?? 0));
  }
  return {
    events: events.map((r) => ({
      id: Number(r.id), key: r.event_key, item, at: r.at, kind: r.kind as EventKind, actor: r.actor, via: r.via as Via | null, data: parse(r.data),
      before: r.state_before as State | null, after: r.state_after as State, line: r.line,
    })),
    tasks, runs,
    questions: atMost === undefined ? questions : questions.filter((x) => x.askedAt <= atMost),
    writes: writes.map((r) => {
      const d = parse(r.details);
      return {
        rowid: Number(r.rowid), at: r.at, action: r.action, identity: str(d.identity) ?? "app", state: str(d.state) ?? "started", url: str(d.url),
        commit: str(d.commit) ?? str(d.sha), writeKey: str(d.writeKey), error: str(d.error),
      };
    }),
    comments: comments.map((r) => ({ id: r.id, kind: r.kind === "review" ? "review" : "comment", author: r.author, at: r.created_at!, body: r.body ?? "", reviewState: r.review_state, url: r.url })),
    activity: activity.map((r) => ({ id: r.id, kind: r.kind, at: r.at, actor: r.actor, label: r.label, afterOid: r.after_oid })),
    calls, preparing, toolCalls, cost: cost.cost, costUnreported: cost.costUnreported,
  };
}

/**
 * The running tries whose workspace is being prepared: a dependency fetch of a seed runs (`packages`, also beside the model call),
 * or the workspace is being made, or another seed step runs (`workspace`). A try's workspace is its own once noted, else its
 * session's. 3 statements, only while a try runs.
 */
async function preparingRuns(db: Db, tasks: Task[], runs: Map<number, TaskRun[]>): Promise<Map<number, LogPreparing>> {
  const out = new Map<number, LogPreparing>();
  const live = tasks.flatMap((t) => (runs.get(t.id) ?? []).filter((r) => r.endedAt === null).map((r) => ({ run: r, session: t.sessionId })));
  if (!live.length) return out;
  const q = queryDb(db);
  const sessionIds = [...new Set(live.filter((l) => l.run.workspaceId === null && l.session !== null).map((l) => l.session!))];
  const sessions = sessionIds.length
    ? new Map((await q.all(q.k.selectFrom("main.item_sessions").select(["id", "workspace_id"]).where(kx.inList(db, "id", sessionIds, "bigint")))).map((r) => [Number(r.id), r.workspace_id]))
    : new Map<number, string | null>();
  const wsOf = new Map<number, number>();
  for (const l of live) {
    const ws = l.run.workspaceId ?? (l.session !== null ? sessions.get(l.session) ?? null : null);
    if (ws !== null && /^\d{1,15}$/.test(ws)) wsOf.set(l.run.id, Number(ws));
  }
  const ids = [...new Set(wsOf.values())];
  if (!ids.length) return out;
  const [workspaces, seeds] = await db.together(() => Promise.all([loadWorkspaces(db, { ids }), loadRunningSeeds(db, ids)]));
  for (const [run, ws] of wsOf) {
    const mine = seeds.filter((r) => r.workspace_id === ws);
    const state = workspaces.get(ws)?.state;
    if (mine.some((r) => /"fetch"\s*:/.test(r.args))) out.set(run, "packages");
    else if (mine.length || state === "requested" || state === "starting" || state === "seeding") out.set(run, "workspace");
  }
  return out;
}
