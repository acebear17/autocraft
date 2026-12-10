// What the workspaces operators and maintainers open from their own agents read and write (src/build/agent-workspaces.ts):
// the `workspace_calls` rows marked with `agent_login`.
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { LIVE_STATES } from "./types.ts";
import type { WorkspaceCallRow } from "./types.ts";

/** Ids of the workspaces whose owner starts with `ownerPrefix`, newest first; `owner`, `envId`, `repos` and `live` narrow them. 1 statement. */
export async function loadOwnedWorkspaceIds(db: Db, f: { ownerPrefix: string; owner?: string; envId?: string; repos?: string[]; live?: boolean; limit?: number }): Promise<number[]> {
  if (f.repos && !f.repos.length) return [];
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.workspaces").select("id").where((eb) => kx.like(db, "owner", eb.val(`${kx.likeEscape(f.ownerPrefix)}%`), "\\"))
    .$if(f.owner !== undefined, (b) => b.where("owner", "=", f.owner!)).$if(f.envId !== undefined, (b) => b.where("env_id", "=", f.envId!))
    .$if(!!f.repos, (b) => b.where(kx.inList(db, "repo", f.repos!))).$if(!!f.live, (b) => b.where("state", "in", LIVE_STATES))
    .orderBy("id", "desc").$if(f.limit !== undefined, (b) => b.limit(f.limit!)));
  return rows.map((r) => Number(r.id));
}

/** The workspace's newest `limit` agent calls, newest first, without the rows a build runs for its lines. 1 statement. */
export async function loadAgentCalls(db: Db, workspaceId: number, limit: number): Promise<Pick<WorkspaceCallRow, "id" | "tool" | "state" | "created_at" | "finished_at" | "result" | "progress">[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.workspace_calls").select(["id", "tool", "state", "created_at", "finished_at", "result", "progress"])
    .where("workspace_id", "=", workspaceId).where("agent_login", "is not", null).where("parent_id", "is", null).orderBy("id", "desc").limit(limit));
  return rows.map((r) => ({ ...r, id: Number(r.id) }));
}

/** The queued agent calls of workspaces whose owner starts with `ownerPrefix`, oldest first. 1 statement. */
export async function loadQueuedAgentCalls(db: Db, ownerPrefix: string): Promise<Pick<WorkspaceCallRow, "id" | "workspace_id" | "tool" | "args" | "agent_login">[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.workspace_calls as c").innerJoin("main.workspaces as w", "w.id", "c.workspace_id")
    // The state is a literal, not a parameter, so every plan can use the partial index of queued agent calls (src/db.ts).
    .select(["c.id", "c.workspace_id", "c.tool", "c.args", "c.agent_login"]).where("c.state", "=", kx.literal("queued")).where("c.agent_login", "is not", null)
    .where((eb) => kx.like(db, "w.owner", eb.val(`${kx.likeEscape(ownerPrefix)}%`), "\\")).orderBy("c.id"));
  return rows.map((r) => ({ ...r, id: Number(r.id), workspace_id: Number(r.workspace_id) }));
}

/** The agent calls still marked running, oldest first. 1 statement. */
export async function loadRunningAgentCalls(db: Db): Promise<Pick<WorkspaceCallRow, "id" | "workspace_id" | "tool" | "args" | "n" | "progress" | "agent_login" | "parent_id">[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.workspace_calls").select(["id", "workspace_id", "tool", "args", "n", "progress", "agent_login", "parent_id"])
    .where("state", "=", "running").where("agent_login", "is not", null).orderBy("id"));
  return rows.map((r) => ({ ...r, id: Number(r.id), workspace_id: Number(r.workspace_id), parent_id: r.parent_id === null ? null : Number(r.parent_id) }));
}

/** The calls of `tool` in the workspaces, oldest first. 1 statement. */
export async function loadCallsOfTool(db: Db, workspaceIds: number[], tool: string): Promise<Pick<WorkspaceCallRow, "workspace_id" | "state" | "result">[]> {
  if (!workspaceIds.length) return [];
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.workspace_calls").select(["workspace_id", "state", "result"]).where("tool", "=", tool)
    .where(kx.inList(db, "workspace_id", workspaceIds, "bigint")).orderBy("id"));
  return rows.map((r) => ({ ...r, workspace_id: Number(r.workspace_id) }));
}

/** Fails the workspace's queued agent calls with `result`; returns their ids. */
export async function refuseAgentCalls(db: Db, workspaceId: number, result: string): Promise<number[]> {
  const q = queryDb(db);
  const rows = await db.write(async () => await q.all(q.k.updateTable("main.workspace_calls").set({ state: "failed", result, finished_at: new Date().toISOString() })
    .where("workspace_id", "=", workspaceId).where("state", "=", "queued").where("agent_login", "is not", null).returning("id")));
  return rows.map((r) => Number(r.id));
}

/** A call's state, result and build progress. 1 statement. */
export async function loadAgentCall(db: Db, workspaceId: number, id: number): Promise<Pick<WorkspaceCallRow, "tool" | "state" | "result" | "progress" | "agent_login"> | null> {
  const q = queryDb(db);
  return (await q.get(q.k.selectFrom("main.workspace_calls").select(["tool", "state", "result", "progress", "agent_login"]).where("id", "=", id).where("workspace_id", "=", workspaceId))) ?? null;
}
