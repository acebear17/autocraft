// Serve leases of workspaces (`workspaces.served_by`, `served_until`) and the tool calls their holders serve (package build-b).
// reads: runners.remote_calls (through runners/fragments.ts: leasedRuns, boundCallsOf)
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { atomically, retryRows } from "../../db/rows.ts";
import { boundCallsOf, leasedRuns } from "../runners/fragments.ts";
import type { WorkspaceCallRow } from "./types.ts";
import { LIVE_STATES } from "./types.ts";

/** A workspace's serve lease as stored. */
export type ServeLease = { workspaceId: number; servedBy: string | null; servedUntil: string | null };

/**
 * Takes the serve lease of live workspace `workspaceId` for `holder` until `untilIso` when nobody holds it, it ran out before
 * `nowIso`, `holder` has it already, or `from` holds it (a holder found gone). True when taken. 1 statement.
 */
export async function takeServeLease(db: Db, workspaceId: number, holder: string, nowIso: string, untilIso: string, from?: string): Promise<boolean> {
  const q = queryDb(db);
  const rows = await retryRows(db, () => atomically(db, 1, async () => await q.all(q.k.updateTable("main.workspaces").set({ served_by: holder, served_until: untilIso })
    .where("id", "=", workspaceId).where("state", "in", LIVE_STATES)
    .where((eb) => eb.or([eb("served_by", "is", null), eb("served_until", "<", nowIso), eb("served_by", "=", holder), ...(from ? [eb("served_by", "=", from)] : [])]))
    .returning("id"))));
  return rows.length > 0;
}

/** Moves `holder`'s leases of `ids` on to `untilIso`; returns the ids it still holds (a workspace that ended is no longer held). 1 statement. */
export async function renewServeLeases(db: Db, ids: readonly number[], holder: string, untilIso: string): Promise<Set<number>> {
  if (!ids.length) return new Set();
  const q = queryDb(db);
  const rows = await retryRows(db, () => atomically(db, 1, async () => await q.all(q.k.updateTable("main.workspaces").set({ served_until: untilIso })
    .where(kx.inList(db, "id", [...ids], "bigint")).where("served_by", "=", holder).where("state", "in", LIVE_STATES).returning("id"))));
  return new Set(rows.map((r) => Number(r.id)));
}

/** Gives up `holder`'s leases of `ids`. 1 statement. */
export async function releaseServeLeases(db: Db, ids: readonly number[], holder: string): Promise<void> {
  if (!ids.length) return;
  const q = queryDb(db);
  await retryRows(db, () => atomically(db, 1, async () => {
    await q.run(q.k.updateTable("main.workspaces").set({ served_by: null, served_until: null }).where(kx.inList(db, "id", [...ids], "bigint")).where("served_by", "=", holder));
  }));
}

/** The serve lease of workspace `workspaceId`, or null when it is gone. 1 statement. */
export async function loadServeLease(db: Db, workspaceId: number): Promise<ServeLease | null> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("main.workspaces").select(["id", "served_by", "served_until"]).where("id", "=", workspaceId));
  return r ? { workspaceId: Number(r.id), servedBy: r.served_by, servedUntil: r.served_until } : null;
}

/**
 * Live workspaces that need a host and that `holder` does not hold: a queued tool call under a leased model call's run, or
 * another holder's lease over a call still running under one (the caller takes it once it ran out or its holder is gone). 1 statement.
 */
export async function loadHostWork(db: Db, holder: string): Promise<ServeLease[]> {
  const q = queryDb(db);
  const open = (state: string) => q.k.selectFrom("main.workspace_calls").select("workspace_id").where("state", "=", state).where("run_id", "in", leasedRuns(db));
  const rows = await q.all(q.k.selectFrom("main.workspaces").select(["id", "served_by", "served_until"]).where("state", "in", LIVE_STATES)
    .where((eb) => eb.or([eb("served_by", "is", null), eb("served_by", "<>", holder)]))
    .where((eb) => eb.or([
      eb("id", "in", open("queued")),
      eb.and([eb("served_by", "is not", null), eb("id", "in", open("running"))]),
    ])).orderBy("id"));
  return rows.map((r) => ({ workspaceId: Number(r.id), servedBy: r.served_by, servedUntil: r.served_until }));
}

/**
 * Starts the queued calls of the workspace that belong to any leased model call's run, while `holder` holds its serve lease: one
 * `UPDATE ... RETURNING`, oldest first. The arguments returned are the stored ones in full, as claimQueuedCalls returns them.
 * `deadlineAt`: the claimed rows' deadline until their exec starts (null: none).
 */
export async function claimHostedCalls(db: Db, workspaceId: number, holder: string, deadlineAt: string | null = null): Promise<{ id: number; tool: string; args: string; runId: number | null }[]> {
  const q = queryDb(db);
  // A row write: the claim locks the workspace row for share, so a takeover of the serve lease (which updates that row) waits for
  // it, and a claim after a takeover sees the new holder and takes nothing.
  const lease = q.k.selectFrom("main.workspaces").select((eb) => eb.lit(1).as("one")).where("id", "=", workspaceId).where("served_by", "=", holder);
  const rows = await atomically(db, 1, async () => await q.all(q.k.updateTable("main.workspace_calls").set({ state: "running", started_at: new Date().toISOString(), held_by: holder, deadline_at: deadlineAt })
    .where("workspace_id", "=", workspaceId).where("state", "=", "queued").where("run_id", "in", leasedRuns(db))
    .where((eb) => eb.exists(db.dialect === "postgres" ? lease.forShare() : lease))
    .returning(["id", "tool", "args", "run_id"])));
  return rows.map((r) => ({ id: Number(r.id), tool: r.tool, args: r.args, runId: r.run_id === null ? null : Number(r.run_id) })).sort((a, b) => a.id - b.id);
}

/** Calls of the workspace under a leased model call's run still marked running, for a new holder's takeover; oldest first. 1 statement. */
export async function loadRunningHosted(db: Db, workspaceId: number): Promise<WorkspaceCallRow[]> {
  const q = queryDb(db);
  return await q.all(q.k.selectFrom("main.workspace_calls").selectAll().where("workspace_id", "=", workspaceId).where("state", "=", "running")
    .where("run_id", "in", leasedRuns(db)).orderBy("id"));
}

/**
 * The model calls bound to the workspace that are queued or leased, and the calls of `also` in any state: each one's state and
 * the run of its last lease. 2 statements in one wave.
 */
export async function loadHostedCalls(db: Db, workspaceId: number, also: readonly number[]): Promise<Map<number, { state: string; runId: number | null }>> {
  const q = queryDb(db);
  const [bound, known] = await db.together(() => Promise.all([
    q.all(boundCallsOf(db, workspaceId).where("state", "in", ["queued", "leased"])) as Promise<{ id: number; state: string; run_id: number | null }[]>,
    also.length ? q.all(q.k.selectFrom("main.remote_calls").select(["id", "state", "run_id"]).where(kx.inList(db, "id", [...also], "bigint"))) : Promise.resolve([]),
  ]));
  return new Map([...bound, ...known].map((r) => [Number(r.id), { state: r.state, runId: r.run_id === null ? null : Number(r.run_id) }] as const));
}
