// Workspace tool calls (`workspace_calls`) (package build-b).
// reads: runners.remote_calls (through runners/fragments.ts: callSince, leasedRunOf, leasedRunsOf, runOfCall), inference.agent_runs (through inference/fragments.ts: runsOfCall)
import { createHash } from "node:crypto";
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { callSince, leasedRunOf, leasedRunsOf, runOfCall } from "../runners/fragments.ts";
import { runsOfCall } from "../inference/fragments.ts";
import { domainLocks, streamDomain } from "../../db/domains.ts";
import { leaseHeldExpr } from "../runners/cross.ts";
import { patchRows } from "./row-patch.ts";
import type { CallAccounting, NewWorkspaceCall, ToolCallQuery, WorkspaceCallRow } from "./types.ts";
import { LIVE_STATES } from "./types.ts";
import { atomically, retryRows } from "../../db/rows.ts";

/** Tools whose results carry images. */
export const IMAGE_TOOLS = ["screenshot", "read"];
/** How long after its workspace ended a call keeps its image bytes. */
export const IMAGE_KEEP_MS = 30 * 24 * 3600_000;
const PRUNE_BATCH = 200;
const NUMERIC = ["workspace_id", "n", "run_id"] as const;
const STUCK = { text: "failed: the process running this call ended before it finished, so its outcome is unknown; check the workspace and call it again", isError: true, infra: true };

/** `created_at` (ISO text) in epoch ms, within float error; compared with a 0.5 ms margin so an equal ms counts as not before. */
const createdMs = (eb: any) => eb(eb.parens(eb.fn("julianday", [eb.ref("created_at")]), "-", eb.lit(2440587.5)), "*", eb.lit(86400000));

/**
 * When the bound call's work started (the first call not in `ownTools` since the call was queued) and the tool and result of each such
 * call. `since` is `runners.fragments.callSince` embedded; a call never queued gives no rows. `own`: only the calls the call's own
 * leases made, not those of sibling calls in the same workspace. 2 statements in one wave.
 */
export async function loadWorkspaceCallSince(db: Db, workspaceId: number, callId: number, ownTools: string[], o: { own?: boolean } = {}): Promise<{ firstWorkAt: string | null; stats: { tool: string; result: string | null }[] }> {
  const q = queryDb(db);
  const since = (b: any) => b.where("workspace_id", "=", workspaceId).where(kx.inList(db, "tool", ownTools, "text", true))
    .where((eb: any) => eb(createdMs(eb), ">=", eb(callSince(eb, eb.lit(callId)), "-", eb.lit(0.5))))
    .$if(o.own === true, (x: any) => x.where("run_id", "in", runsOfCall(db, callId)));
  const [first, stats] = await db.together(() => Promise.all([
    q.get(since(q.k.selectFrom("main.workspace_calls").select("created_at")).orderBy("id").limit(1)) as Promise<{ created_at: string } | undefined>,
    q.all(since(q.k.selectFrom("main.workspace_calls").select(["tool", "result"])).orderBy("id")) as Promise<{ tool: string; result: string | null }[]>,
  ]));
  return { firstWorkAt: first?.created_at ?? null, stats };
}

/** The newest tool call in the workspace that any run (lease) of remote call `callId` made: its tool, state and times; null for none. 1 statement. */
export async function loadLastCallOf(db: Db, workspaceId: number, callId: number): Promise<{ tool: string; state: string; createdAt: string; startedAt: string | null; finishedAt: string | null } | null> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("main.workspace_calls").select(["tool", "state", "created_at", "started_at", "finished_at"]).where("workspace_id", "=", workspaceId)
    .where("run_id", "in", runsOfCall(db, callId)).orderBy("id", "desc").limit(1));
  return r ? { tool: r.tool, state: r.state, createdAt: r.created_at, startedAt: r.started_at, finishedAt: r.finished_at } : null;
}

/**
 * Batched insert returning ids, in row order: one statement per batch, after the insert locks of the workspaces' call streams,
 * so a workspace's calls commit in id order and the dashboard's live refresh (loadWorkspaceCalls `after`) skips none. On
 * Postgres the locks and the inserts go out in one round trip with their BEGIN and COMMIT.
 */
export async function addWorkspaceCalls(db: Db, rows: NewWorkspaceCall[]): Promise<number[]> {
  if (!rows.length) return [];
  const q = queryDb(db);
  const parts = kx.batches(rows);
  const streams = [...new Set(rows.map((r) => streamDomain("workspace_calls", r.workspace_id)))];
  if (db.dialect === "postgres") {
    const k = q.k as any;
    const locks = domainLocks(streams).map((l) => k.selectNoFrom(kx.advisoryXactLock(l).as("locked")));
    const out = await retryRows(db, () => q.batch([...locks, ...parts.map((part) => q.k.insertInto("main.workspace_calls").values(part).returning("id"))], { rows: true }));
    return out.slice(locks.length).flatMap((r) => r.rows.map((x) => Number((x as { id: unknown }).id)));
  }
  return await atomically(db, parts.length, async () => {
    const ids: number[] = [];
    for (const part of parts) ids.push(...(await q.all(q.k.insertInto("main.workspace_calls").values(part).returning("id"))).map((r) => Number(r.id)));
    return ids;
  });
}

/** A harness call's row as startWorkspaceCall adds it: running, with no result yet. */
export type StartedCall = Pick<WorkspaceCallRow, "tool" | "args" | "created_at" | "started_at" | "deadline_at">;

/**
 * Adds a running harness call to workspace `workspaceId`: with `numbered` it takes the workspace's next `ws run` number for it,
 * and with `touch` it stamps the workspace's last call at that time. Null when the workspace does not exist. On Postgres one
 * round trip: the call stream's lock and one statement that moves the workspace's counter and inserts the row.
 */
export async function startWorkspaceCall(db: Db, workspaceId: number, row: StartedCall, o: { numbered: boolean; touch: string | null }): Promise<{ id: number; n: number | null } | null> {
  const full: NewWorkspaceCall = { workspace_id: workspaceId, n: null, ...row, state: "running", result: null, finished_at: null, run_id: null };
  const q = queryDb(db);
  if (!o.numbered && o.touch === null) return { id: (await addWorkspaceCalls(db, [full]))[0]!, n: null };
  const bump = (k: any) => k.updateTable("main.workspaces").set((eb: any) => ({ next_call: eb("next_call", "+", o.numbered ? 1 : 0), ...(o.touch !== null && { last_call_at: o.touch, updated_at: o.touch }) }))
    .where("id", "=", workspaceId).returning("next_call");
  if (db.dialect === "postgres") {
    const k = q.k as any;
    const lock = domainLocks([streamDomain("workspace_calls", workspaceId)])[0]!;
    const insert = k.with("w", bump).insertInto("main.workspace_calls").columns(["workspace_id", "n", "tool", "args", "state", "result", "created_at", "started_at", "deadline_at", "finished_at", "run_id"])
      .expression((eb: any) => eb.selectFrom("w").select([
        eb.val(workspaceId).as("workspace_id"), o.numbered ? eb("w.next_call", "-", 1).as("n") : eb.val(null).as("n"), eb.val(row.tool).as("tool"), eb.val(row.args).as("args"),
        kx.literal("running").as("state"), eb.val(null).as("result"), eb.val(row.created_at).as("created_at"), eb.val(row.started_at).as("started_at"), eb.val(row.deadline_at).as("deadline_at"),
        eb.val(null).as("finished_at"), eb.val(null).as("run_id"),
      ])).returning(["id", "n"]);
    const [, out] = await retryRows(db, () => q.batch([k.selectNoFrom(kx.advisoryXactLock(lock).as("locked")), insert], { rows: true }));
    const r = out!.rows[0] as { id: unknown; n: unknown } | undefined;
    return r ? { id: Number(r.id), n: r.n === null ? null : Number(r.n) } : null;
  }
  return await atomically(db, 2, async () => {
    const w = await q.get(bump(q.k)) as { next_call: number } | undefined;
    if (!w) return null;
    const n = o.numbered ? Number(w.next_call) - 1 : null;
    const r = await q.get(q.k.insertInto("main.workspace_calls").values({ ...full, n }).returning("id"));
    return { id: Number(r!.id), n };
  });
}

/** Ends harness call `id` with `set` and, with `touch`, stamps its workspace's last call: one write, on Postgres one round trip. */
export async function endWorkspaceCall(db: Db, id: number, set: Pick<WorkspaceCallRow, "state" | "result" | "finished_at">, touch: { workspaceId: number; at: string } | null): Promise<void> {
  const q = queryDb(db);
  await retryRows(db, () => q.batch([
    q.k.updateTable("main.workspace_calls").set(set).where("id", "=", id),
    ...(touch ? [q.k.updateTable("main.workspaces").set({ last_call_at: touch.at, updated_at: touch.at }).where("id", "=", touch.workspaceId)] : []),
  ], { rows: true }));
}

/** The workspace whose tools call `callId` uses, as callWorkspaceId finds it, as a scalar subquery. */
const boundIdOf = (eb: any, callId: number) => eb.fn.coalesce(
  eb.selectFrom("main.remote_calls as bc").select("bc.workspace_id").where("bc.id", "=", callId),
  eb.selectFrom("main.workspaces as bw").select("bw.id").where("bw.remote_call_id", "=", callId).orderBy("bw.id", "desc").limit(1));

/**
 * The live workspace whose tools remote call `callId` uses (its own, or one it is a read-only sibling call in: `sibling` when the
 * workspace's remote_call_id is not the call), or null. 1 statement.
 */
export async function loadBoundWorkspace(db: Db, callId: number): Promise<{ id: number; sibling: boolean } | null> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("main.workspaces as w").select(["w.id", "w.remote_call_id"]).where("w.state", "in", LIVE_STATES)
    .where((eb) => eb("w.id", "=", boundIdOf(eb, callId))));
  return r ? { id: Number(r.id), sibling: r.remote_call_id === null || Number(r.remote_call_id) !== callId } : null;
}

/**
 * Queues one tool call of remote call `callId` in workspace `workspaceId`, while that is still the call's live workspace, and wakes
 * the process that serves it with `channel` (payload: the workspace id). On Postgres one round trip: the workspace's call-stream
 * insert lock (Db.lockStreams), the insert and its NOTIFY in one transaction. Returns the row's id, null when the workspace is no
 * longer the call's or not live.
 */
export async function queueToolCall(db: Db, callId: number, workspaceId: number, row: { run_id: number | null; tool: string; args: string; created_at: string }, channel: string): Promise<number | null> {
  const q = queryDb(db);
  const v = kx.valuesTable(db, [{ workspace_id: workspaceId, ...row }], { workspace_id: "bigint", run_id: "bigint", tool: "text", args: "text", created_at: "text" }, "v");
  const insert = (k: any) => k.insertInto("main.workspace_calls").columns(["workspace_id", "run_id", "tool", "args", "state", "created_at"])
    .expression(k.selectFrom(v).select(["v.workspace_id", "v.run_id", "v.tool", "v.args", kx.literal("queued").as("state"), "v.created_at"])
      .where((eb: any) => eb.exists(eb.selectFrom("main.workspaces as w").select(eb.lit(1).as("one")).whereRef("w.id", "=", "v.workspace_id").where("w.state", "in", LIVE_STATES)
        .where((x: any) => x("w.id", "=", boundIdOf(x, callId))))));
  if (db.dialect === "postgres") {
    const lock = domainLocks([streamDomain("workspace_calls", workspaceId)])[0]!;
    const k = q.k as any;
    const [, out] = await q.batch([
      k.selectNoFrom(kx.advisoryXactLock(lock).as("locked")),
      k.with("ins", (c: any) => insert(c).returning(["id", "workspace_id"])).selectFrom("ins").select(["ins.id", kx.pgNotifyOf(channel, "ins.workspace_id").as("n")]),
    ], { rows: true });
    const id = (out!.rows[0] as { id?: unknown } | undefined)?.id;
    return id === undefined ? null : Number(id);
  }
  const r = await atomically(db, 1, async () => await q.get(insert(q.k).returning("id")) as { id: number } | undefined);
  if (!r) return null;
  await db.notify(channel, String(workspaceId));
  return Number(r.id);
}

/**
 * One read of a queued tool call for the dashboard's wait: its state, result and deadline, with `live` (with `lease`, while the call
 * is open: 1 when the lease is held as leaseHeldExpr reads it, 0 when the caller must ask loadLiveLease) and `kept` (once it has a
 * result whose first image has its bytes: the image calls of its run before it that still keep their bytes, as countKeptImages
 * counts them). 1 statement; callers wrap it in `db.fresh`.
 */
export async function loadCallPoll(db: Db, id: number, o: { lease?: { secret: string; callId: number }; now: number }): Promise<{ state: string; result: string | null; deadline_at: string | null; live: number | null; kept: number | null; workspaceId: number; runId: number | null } | null> {
  const q = queryDb(db);
  const ended = (eb: any) => eb("c.state", "in", ["done", "failed"]);
  const r = await q.get(q.k.selectFrom("main.workspace_calls as c").select((eb) => [
    "c.state", "c.result", "c.deadline_at", "c.workspace_id", "c.run_id",
    (o.lease ? eb.case().when(ended(eb)).then(eb.lit(null)).when(leaseHeldExpr(db, eb, o.lease.secret, o.lease.callId, o.now)).then(1).else(0).end() as any : eb.lit(null)).as("live"),
    eb.case().when(eb.and([ended(eb), eb(kx.jsonType(db, "c.result", "$.images[0].data"), "=", "text")])).then(
      eb.selectFrom("main.workspace_calls as p").select((x) => x.fn.countAll().as("n")).whereRef("p.workspace_id", "=", "c.workspace_id").whereRef("p.id", "<", "c.id")
        .where(kx.inList(db, "p.tool", IMAGE_TOOLS)).where((x) => x.or([x.and([x("c.run_id", "is", null), x("p.run_id", "is", null)]), x("p.run_id", "=", x.ref("c.run_id"))]))
        .where(kx.jsonType(db, "p.result", "$.images[0].data"), "=", "text")).end().as("kept"),
  ] as any).where("c.id", "=", id)) as Record<string, unknown> | undefined;
  if (!r) return null;
  const n = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
  return { state: r.state as string, result: r.result as string | null, deadline_at: r.deadline_at as string | null, live: n(r.live), kept: n(r.kept), workspaceId: Number(r.workspace_id), runId: n(r.run_id) };
}

/**
 * Settles tool call `id` while it is still in one of `where` (compare-and-set) and wakes the dashboard's wait on it with `channel`
 * (payload: the id) whether or not it moved. On Postgres one round trip. Returns whether it moved.
 */
export async function settleToolCall(db: Db, id: number, where: string[], set: Partial<Omit<WorkspaceCallRow, "id">>, channel: string): Promise<boolean> {
  const q = queryDb(db);
  if (db.dialect === "postgres" && !db.inTransaction()) {
    const [out] = await retryRows(db, () => q.batch([
      q.k.updateTable("main.workspace_calls").set(set).where("id", "=", id).where("state", "in", where).returning("id"),
      q.k.selectNoFrom(kx.pgNotifies(channel, [String(id)])),
    ], { rows: true }));
    return out!.rows.length > 0;
  }
  const moved = (await markCalls(db, [{ id, where, set }])).has(id);
  await db.notify(channel, String(id));
  return moved;
}

/**
 * Batched settle, start or refuse by id, with compare-and-set on `where` (the states the row must be in) and on `heldBy` (the
 * holder the row must still name); returns the ids changed. Values are set as given.
 */
export async function markCalls(db: Db, rows: { id: number; where?: string[]; heldBy?: string | null; set: Partial<Omit<WorkspaceCallRow, "id">> }[]): Promise<Set<number>> {
  return await patchRows(db, "workspace_calls", rows.map((r) => ({ id: r.id, from: r.where, set: r.set, ...(r.heldBy !== undefined && { where: { held_by: r.heldBy } }) })), NUMERIC);
}

/** True while no workspace tool host holds the workspace's serve lease (src/build/workspace-host.ts): its holder serves every call. */
const unhosted = (db: Db, workspaceId: number) => (eb: any) => eb.not(eb.exists(queryDb(db).k.selectFrom("main.workspaces").select(eb.lit(1).as("one"))
  .where("id", "=", workspaceId).where("served_by", "is not", null).where("served_until", ">=", new Date().toISOString())));

/**
 * Starts the queued calls of the workspace that belong to the live lease of `callId`: one `UPDATE ... RETURNING`. The arguments
 * returned are the stored ones in full; the caller cuts the row's copy to its record size with `markCalls`. None while a
 * workspace tool host holds the workspace. `deadlineAt`: the claimed rows' deadline until their exec starts (null: none).
 */
export async function claimQueuedCalls(db: Db, workspaceId: number, callId: number, holder: string, deadlineAt: string | null = null): Promise<{ id: number; tool: string; args: string; runId: number | null }[]> {
  const q = queryDb(db);
  const rows = await atomically(db, 1, async () => await q.all(q.k.updateTable("main.workspace_calls").set({ state: "running", started_at: new Date().toISOString(), held_by: holder, deadline_at: deadlineAt })
    .where("workspace_id", "=", workspaceId).where("state", "=", "queued").where("run_id", "=", leasedRunOf(db, callId)).where(unhosted(db, workspaceId)).returning(["id", "tool", "args", "run_id"])));
  return rows.map((r) => ({ id: Number(r.id), tool: r.tool, args: r.args, runId: r.run_id === null ? null : Number(r.run_id) })).sort((a, b) => a.id - b.id);
}

/**
 * claimQueuedCalls for the job that serves the call, inside its write transaction, with what the session needs to start the rows
 * without reading them again: each row's start time and the workspace's state as of the claim (null: no row claimed). On
 * Postgres one statement.
 */
export async function claimToolCalls(db: Db, workspaceId: number, callId: number, holder: string, deadlineAt: string | null): Promise<{ rows: { id: number; tool: string; args: string; runId: number | null; startedAt: string }[]; workspaceState: string | null }> {
  const q = queryDb(db);
  const startedAt = new Date().toISOString();
  const update = (k: any) => k.updateTable("main.workspace_calls").set({ state: "running", started_at: startedAt, held_by: holder, deadline_at: deadlineAt })
    .where("workspace_id", "=", workspaceId).where("state", "=", "queued").where("run_id", "=", leasedRunOf(db, callId)).where(unhosted(db, workspaceId)).returning(["id", "tool", "args", "run_id"]);
  const k = q.k as any;
  const rows: { id: unknown; tool: string; args: string; run_id: unknown; ws_state?: string | null }[] = db.dialect === "postgres"
    ? await q.all(k.with("up", update).selectFrom("up").select(["up.id", "up.tool", "up.args", "up.run_id", (eb: any) => eb.selectFrom("main.workspaces as w").select("w.state").where("w.id", "=", workspaceId).as("ws_state")]))
    : await q.all(update(k));
  const claimed = rows.map((r) => ({ id: Number(r.id), tool: r.tool, args: r.args, runId: r.run_id === null ? null : Number(r.run_id), startedAt })).sort((a, b) => a.id - b.id);
  if (!claimed.length) return { rows: [], workspaceState: null };
  const state = db.dialect === "postgres" ? rows[0]!.ws_state ?? null : (await q.get(q.k.selectFrom("main.workspaces").select("state").where("id", "=", workspaceId)))?.state ?? null;
  return { rows: claimed, workspaceState: state };
}

/**
 * Writes tool call `id`'s row while it is in one of `where` (compare-and-set), stamps the workspace's last call at `touch` (`always`,
 * or only when the row moved) and, with `wake`, wakes the dashboard's wait on the row with that channel (payload: the id) whether or
 * not it moved. On Postgres one statement. Returns whether the row moved.
 */
export async function writeToolCall(db: Db, workspaceId: number, id: number, where: string[], set: Partial<Omit<WorkspaceCallRow, "id">>, o: { touch: string; touchWhen: "always" | "moved"; wake?: string }): Promise<boolean> {
  const q = queryDb(db);
  const touch = { last_call_at: o.touch, updated_at: o.touch };
  if (db.dialect === "postgres" && !db.inTransaction()) {
    const k = q.k as any;
    const stmt = k.with("c", (c: any) => c.updateTable("main.workspace_calls").set(set).where("id", "=", id).where("state", "in", where).returning("id"))
      .with("t", (c: any) => c.updateTable("main.workspaces").set(touch).where("id", "=", workspaceId)
        .$if(o.touchWhen === "moved", (b: any) => b.where((eb: any) => eb.exists(eb.selectFrom("c").select("c.id")))).returning("id"))
      .selectNoFrom((eb: any) => [eb.selectFrom("c").select("c.id").as("id"), ...(o.wake ? kx.pgNotifies(o.wake, [String(id)]) : [])]);
    const [out] = await retryRows(db, () => q.batch([stmt], { rows: true }));
    return (out!.rows[0] as { id?: unknown } | undefined)?.id != null;
  }
  const moved = await retryRows(db, () => atomically(db, 2, async () => {
    const m = (await markCalls(db, [{ id, where, set }])).has(id);
    if (m || o.touchWhen === "always") await patchRows(db, "workspaces", [{ id: workspaceId, set: touch }], []);
    return m;
  }));
  if (o.wake) await db.notify(o.wake, String(id));
  return moved;
}

/** The shell calls of one model run in the workspace that the pod ran (they have a call number). 1 statement. */
export async function loadRunShells(db: Db, workspaceId: number, runId: number): Promise<number[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.workspace_calls").select("id").where("workspace_id", "=", workspaceId).where("run_id", "=", runId)
    .where("tool", "=", "shell").where("n", "is not", null));
  return rows.map((r) => Number(r.id)).sort((a, b) => a - b);
}

/** The run of the call's last lease when the call failed (ended without a reply), else null. 1 statement. */
export async function loadFailedRunOf(db: Db, callId: number): Promise<number | null> {
  const r = await queryDb(db).get(runOfCall(db, callId).select("state"));
  return r?.run_id == null || (r as { state?: string }).state !== "failed" ? null : Number(r.run_id);
}

/**
 * The workspaces of `pairs` with a call claimQueuedCalls would claim; for a pair with `queuedBefore` (ISO), only a call queued
 * before then. 1 statement.
 */
export async function loadQueuedWorkspaces(db: Db, pairs: { workspaceId: number; callId: number; queuedBefore?: string }[]): Promise<Set<number>> {
  if (!pairs.length) return new Set();
  const q = queryDb(db);
  const any = pairs.filter((p) => p.queuedBefore === undefined).map((p) => p.workspaceId);
  const late = pairs.filter((p) => p.queuedBefore !== undefined);
  const rows = await q.all(q.k.selectFrom("main.workspace_calls").select("workspace_id").distinct()
    .where((eb) => eb.or([
      ...(any.length ? [kx.inList(db, "workspace_id", any, "bigint")] : []),
      ...late.map((p) => eb.and([eb("workspace_id", "=", p.workspaceId), eb("created_at", "<", p.queuedBefore!)])),
    ]))
    .where("state", "=", "queued").where((eb) => eb("run_id", "in", leasedRunsOf(db, pairs.map((p) => p.callId)))));
  return new Set(rows.map((r) => Number(r.workspace_id)));
}

/** Refuses the queued calls of the workspace under the last run of `callId` (no live lease needed) with `result`; returns their ids. */
export async function refuseQueuedCalls(db: Db, workspaceId: number, callId: number, result: string): Promise<number[]> {
  const q = queryDb(db);
  const rows = await retryRows(db, () => atomically(db, 1, async () => await q.all(q.k.updateTable("main.workspace_calls").set({ state: "failed", result, finished_at: new Date().toISOString() })
    .where("workspace_id", "=", workspaceId).where("state", "=", "queued").where("run_id", "=", runOfCall(db, callId)).returning("id"))));
  return rows.map((r) => Number(r.id)).sort((a, b) => a - b);
}

/** Calls of the live lease of `callId` still marked running (a dead process left them), for takeover; oldest first. None while a workspace tool host holds the workspace. */
export async function loadRunningCalls(db: Db, workspaceId: number, callId: number): Promise<WorkspaceCallRow[]> {
  const q = queryDb(db);
  return await q.all(q.k.selectFrom("main.workspace_calls").selectAll().where("workspace_id", "=", workspaceId).where("state", "=", "running")
    .where("run_id", "=", leasedRunOf(db, callId)).where(unhosted(db, workspaceId)).orderBy("id"));
}

/**
 * Fails calls running more than `marginMs` past their deadline: the process that ran them died. A claimed tool call has one from
 * its claim, then from its exec; rows without a deadline are the relay's own. The margin must be longer than the relay's longest
 * wait between polls of a row (src/build/workspace-relay.ts: its safety poll and keep-alive tick), so a live relay always reaches
 * a row past its deadline first and settles it with its own `start: "relay"` result; only rows whose relay or process is gone
 * reach this sweep, which marks them `infra`. The rows of a running agent build (`agent-build`, src/build/agent-workspaces.ts) are
 * left: the runner that restarts decides each one (a line's start row may still run in the pod, and the resumed build hands it
 * back to the session). Returns the ids failed, in order. A row write: a compare-and-set on each call's running state, as a settle
 * of the call is (markCalls).
 */
export async function failStuckCalls(db: Db, nowIso: string, marginMs: number): Promise<number[]> {
  const q = queryDb(db);
  const before = new Date(Date.parse(nowIso) - marginMs).toISOString();
  const rows = await retryRows(db, () => atomically(db, 1, async () => await q.all(q.k.updateTable("main.workspace_calls").set({ state: "failed", result: JSON.stringify(STUCK), finished_at: nowIso })
    .where("state", "=", "running").where("deadline_at", "is not", null).where("deadline_at", "<", before)
    .where((eb) => eb.or([eb("parent_id", "is", null), eb("parent_id", "not in", eb.selectFrom("main.workspace_calls as b").select("b.id").where("b.tool", "=", "agent-build").where("b.state", "=", "running"))]))
    .returning("id"))));
  return rows.map((r) => Number(r.id)).sort((a, b) => a - b);
}

/** The state, result and deadline of one call (of the workspace when given), or null; callers wrap it in `db.fresh`. */
export async function loadCallResult(db: Db, id: number, workspaceId?: number): Promise<{ state: string; result: string | null; deadline_at: string | null } | null> {
  const q = queryDb(db);
  return (await q.get(q.k.selectFrom("main.workspace_calls").select(["state", "result", "deadline_at"]).where("id", "=", id)
    .$if(workspaceId !== undefined, (b) => b.where("workspace_id", "=", workspaceId!)))) ?? null;
}

/** How far back, at least, countStartDeadlines reads in one step when it looks for the start of the current run of start-deadline failures. */
export const START_DEADLINE_LOOKBACK_MS = 24 * 3600_000;
/** Rows countStartDeadlines reads per statement while walking back. */
const START_DEADLINE_PAGE = 500;

/**
 * Tool calls that failed at a start deadline in the `windowMs` before `nowMs`, by where: their exec into the pod did not start
 * in either try (`exec`, marked by the session), or the relay had no result by the call's deadline (`relay`). `since`: when the
 * current run of such failures began, the oldest failure reached walking back from the newest while each is less than `windowMs`
 * before the next; null with none in the window. The counts come from one grouped statement; the walk reads newest first in pages,
 * in steps of max(START_DEADLINE_LOOKBACK_MS, windowMs), and goes on past a step's start only while the run does, so it ends at
 * the first real gap however long the run is. 1 statement, plus 1 per page and step walked.
 */
export async function countStartDeadlines(db: Db, nowMs: number, windowMs: number): Promise<{ exec: number; relay: number; since: string | null }> {
  const q = queryDb(db);
  const start = (eb: any) => kx.jsonText(db, eb.case().when(kx.jsonValid(db, "result")).then(eb.ref("result")).end(), "$.start");
  const counts = await q.all(q.k.selectFrom("main.workspace_calls")
    .select((eb) => [start(eb).as("start"), eb.fn.countAll<number>().as("n")] as const)
    .where("state", "=", "failed").where("finished_at", ">=", new Date(nowMs - windowMs).toISOString())
    .where((eb) => eb(start(eb), "in", ["exec", "relay"])).groupBy("start"));
  const out = { exec: 0, relay: 0, since: null as string | null };
  for (const c of counts) if (c.start === "exec" || c.start === "relay") out[c.start] = Number(c.n);
  if (!out.exec && !out.relay) return out;
  const step = Math.max(START_DEADLINE_LOOKBACK_MS, windowMs);
  let below: number | null = null, oldestMs = NaN;
  for (;;) {
    const lo: number = (below ?? nowMs) - step;
    const page = await q.all(q.k.selectFrom("main.workspace_calls").select("finished_at")
      .where("state", "=", "failed").where("finished_at", ">=", new Date(lo).toISOString())
      .$if(below !== null, (b) => b.where("finished_at", "<", new Date(below!).toISOString()))
      .where((eb) => eb(start(eb), "in", ["exec", "relay"])).orderBy("finished_at", "desc").limit(START_DEADLINE_PAGE));
    for (const r of page) {
      if (r.finished_at === null) continue;
      const ms = Date.parse(r.finished_at);
      if (out.since !== null && oldestMs - ms >= windowMs) return out;
      out.since = r.finished_at;
      oldestMs = ms;
    }
    if (out.since === null) return out;
    if (page.length === START_DEADLINE_PAGE) below = oldestMs;
    else if (oldestMs - lo >= windowMs) return out;
    else below = lo;
  }
}

/** Calls of the workspace for the tool session, oldest first: by id, ids, tool, call number `n` and the build that made them (all given filters apply). */
export async function loadToolCalls(db: Db, workspaceId: number, f: ToolCallQuery): Promise<WorkspaceCallRow[]> {
  if (f.ids && !f.ids.length) return [];
  const q = queryDb(db);
  return await q.all(q.k.selectFrom("main.workspace_calls").selectAll().where("workspace_id", "=", workspaceId)
    .$if(f.id !== undefined, (b) => b.where("id", "=", f.id!))
    .$if(!!f.ids, (b) => b.where(kx.inList(db, "id", f.ids!, "bigint")))
    .$if(f.tool !== undefined, (b) => b.where("tool", "=", f.tool!))
    .$if(f.n !== undefined, (b) => b.where("n", "=", f.n!))
    .$if(f.parentId !== undefined, (b) => b.where("parent_id", "=", f.parentId!))
    .orderBy("id"));
}

/** The bookkeeping of the workspace's calls of tools other than `skipTools`, oldest first; whole results are not read. 1 statement. */
export async function loadCallAccounting(db: Db, workspaceId: number, skipTools: readonly string[]): Promise<CallAccounting[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.workspace_calls")
    .select((eb) => {
      const res = eb.case().when(kx.jsonValid(db, "result")).then(eb.ref("result")).end();
      const arg = eb.case().when(kx.jsonValid(db, "args")).then(eb.ref("args")).end();
      const num = (path: string) => kx.jsonNum(db, res, `$.acct.${path}`);
      return ["id", "n", "run_id", "tool", "state", "started_at", num("ms").as("ms"), num("bytes").as("bytes"), num("bg").as("bg"), num("limit").as("lim"), num("ref").as("ref"),
        num("ended").as("ended"), num("images").as("images"), num("later").as("later"), kx.jsonBool(db, arg, "$.background").as("background"), kx.jsonNum(db, arg, "$.timeout_sec").as("timeout")] as const;
    })
    .where("workspace_id", "=", workspaceId).$if(skipTools.length > 0, (b) => b.where("tool", "not in", [...skipTools])).orderBy("id"));
  const n = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
  return rows.map((r) => ({
    id: Number(r.id), n: n(r.n), run_id: n(r.run_id), tool: r.tool, state: r.state, started_at: r.started_at, ms: n(r.ms), bytes: n(r.bytes), bg: n(r.bg), lim: n(r.lim), ref: n(r.ref),
    ended: n(r.ended), images: n(r.images), later: n(r.later), background: Number(r.background) === 1 ? 1 : 0, timeout: n(r.timeout),
  }));
}

/** Image calls of the run (`runId` null: calls with no run) before call `beforeId` that still keep their image bytes. */
export async function countKeptImages(db: Db, workspaceId: number, runId: number | null, beforeId: number): Promise<number> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("main.workspace_calls").select((eb) => eb.fn.countAll<number>().as("n"))
    .where("workspace_id", "=", workspaceId).where("id", "<", beforeId).where(kx.inList(db, "tool", IMAGE_TOOLS))
    .where((eb) => runId === null ? eb("run_id", "is", null) : eb("run_id", "=", runId))
    .where(kx.jsonType(db, "result", "$.images[0].data"), "=", "text"));
  return Number(r?.n ?? 0);
}

/** A stored result with its images as type, size and hash plus `note`; null when it has no images or is not JSON. */
export function stubbedImages(stored: string, note: string): string | null {
  let o: { images?: { data?: unknown; mimeType?: unknown }[] };
  try { o = JSON.parse(stored) as typeof o; } catch { return null; }
  if (!Array.isArray(o.images)) return null;
  const images = o.images.map((i) => {
    if (typeof i?.data !== "string") return i;
    const bytes = Buffer.from(i.data, "base64");
    return { mimeType: i.mimeType, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), note };
  });
  return JSON.stringify({ ...o, images });
}

/** Replaces stored results with their stubs where the row still holds `stored` (compare-and-set): one statement per 10,000 rows. Returns the rows changed. */
export async function stubImages(db: Db, rows: { id: number; stored: string; stubbed: string }[]): Promise<number> {
  if (!rows.length) return 0;
  const q = queryDb(db);
  const parts = kx.chunks(rows);
  return await atomically(db, parts.length, async () => {
    let n = 0;
    for (const part of parts) {
      const v = kx.valuesTable(db, part, { id: "bigint", stored: "text", stubbed: "text" }, "v");
      n += Number((await q.run(q.k.updateTable("main.workspace_calls").from(v).set((eb) => ({ result: eb.ref("v.stubbed") }))
        .whereRef("main.workspace_calls.id", "=", "v.id").whereRef("main.workspace_calls.result", "=", "v.stored"))).changes);
    }
    return n;
  });
}

/**
 * One batch of the image prune: up to 200 image calls after id `after` in workspaces that ended more than IMAGE_KEEP_MS before `nowMs`
 * and still keep image bytes, stubbed. `rows` is the batch size (0: done), `last` the id to continue after. 2 statements.
 */
export async function pruneWorkspaceImageBatch(db: Db, nowMs: number, after: number): Promise<{ rows: number; last: number }> {
  const before = new Date(nowMs - IMAGE_KEEP_MS).toISOString();
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.workspace_calls as c").innerJoin("main.workspaces as w", "w.id", "c.workspace_id").select(["c.id", "c.result"])
    .where("w.ended_at", "is not", null).where("w.ended_at", "<", before).where(kx.inList(db, "c.tool", IMAGE_TOOLS))
    .where("c.id", ">", after).where(kx.jsonType(db, "c.result", "$.images[0].data"), "=", "text").orderBy("c.id").limit(PRUNE_BATCH));
  if (!rows.length) return { rows: 0, last: after };
  const note = `${IMAGE_KEEP_MS / 86_400_000} days after the workspace ended`;
  const stubs = rows.flatMap((r) => {
    const stubbed = r.result === null ? null : stubbedImages(r.result, note);
    return stubbed === null ? [] : [{ id: Number(r.id), stored: r.result!, stubbed }];
  });
  await stubImages(db, stubs);
  return { rows: rows.length, last: Number(rows.at(-1)!.id) };
}

/** The `seed` calls of the workspaces still marked running, oldest first. 1 statement. */
export async function loadRunningSeeds(db: Db, workspaceIds: number[]): Promise<{ id: number; workspace_id: number; args: string; deadline_at: string | null; held_by: string | null }[]> {
  if (!workspaceIds.length) return [];
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.workspace_calls").select(["id", "workspace_id", "args", "deadline_at", "held_by"])
    .where(kx.inList(db, "workspace_id", workspaceIds, "bigint")).where("tool", "=", "seed").where("state", "=", "running").orderBy("id"));
  return rows.map((r) => ({ id: Number(r.id), workspace_id: Number(r.workspace_id), args: r.args, deadline_at: r.deadline_at, held_by: r.held_by }));
}
