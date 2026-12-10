// The agent build share's rows (agent_build_slots, src/build/agent-build-slots.ts): one per build pod a heavy command of an agent
// workspace asks for, waiting in line or granted. The writes run inside the caller's db.write under the AGENT_BUILD_SLOTS domain.
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { LIVE_STATES } from "./types.ts";

export type AgentSlotState = "waiting" | "granted";
/** One row as stored; `login` as the workspace's owner names it. */
export type AgentSlotRow = { id: number; workspace_id: number; n: number; env_id: string; login: string; state: AgentSlotState; created_at: string; granted_at: string | null; seen_at: string };

const COLS = ["id", "workspace_id", "n", "env_id", "login", "state", "created_at", "granted_at", "seen_at"] as const;

/** Every row, oldest first. 1 statement. */
export async function loadAgentSlots(db: Db, f: { envId?: string } = {}): Promise<AgentSlotRow[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.agent_build_slots").select([...COLS]).$if(f.envId !== undefined, (b) => b.where("env_id", "=", f.envId!)).orderBy("id"));
  return rows.map((r) => ({ ...r, id: Number(r.id), workspace_id: Number(r.workspace_id), n: Number(r.n), state: r.state === "granted" ? "granted" : "waiting" }));
}

/**
 * Records that command `n` of the workspace asks for a slot at `at`: a new row waits; a row it already has keeps its state and
 * its `created_at` (a command asking again keeps its place) and only moves `seen_at`. 1 statement.
 */
export async function askAgentSlot(db: Db, a: { workspaceId: number; n: number; envId: string; login: string; at: string }): Promise<void> {
  const q = queryDb(db);
  await q.run(q.k.insertInto("main.agent_build_slots")
    .values({ workspace_id: a.workspaceId, n: a.n, env_id: a.envId, login: a.login, state: "waiting", created_at: a.at, granted_at: null, seen_at: a.at })
    .onConflict((oc) => oc.columns(["workspace_id", "n"]).doUpdateSet({ seen_at: a.at })));
}

/** Moves `seen_at` of the row of command `n` of the workspace to `at`, when it has one: it keeps its place or its slot. 1 statement. */
export async function touchAgentSlot(db: Db, workspaceId: number, n: number, at: string): Promise<void> {
  const q = queryDb(db);
  await q.run(q.k.updateTable("main.agent_build_slots").set({ seen_at: at }).where("workspace_id", "=", workspaceId).where("n", "=", n));
}

/** Grants the waiting rows `ids` at `at`. 1 statement, none without ids. */
export async function grantAgentSlots(db: Db, ids: readonly number[], at: string): Promise<void> {
  if (!ids.length) return;
  const q = queryDb(db);
  await q.run(q.k.updateTable("main.agent_build_slots").set({ state: "granted", granted_at: at }).where(kx.inList(db, "id", [...ids], "bigint")).where("state", "=", "waiting"));
}

/** Deletes the row of command `n` of the workspace. 1 statement. */
export async function dropAgentSlot(db: Db, workspaceId: number, n: number): Promise<void> {
  const q = queryDb(db);
  await q.run(q.k.deleteFrom("main.agent_build_slots").where("workspace_id", "=", workspaceId).where("n", "=", n));
}

/** Deletes the rows `ids`. 1 statement, none without ids. */
export async function dropAgentSlotIds(db: Db, ids: readonly number[]): Promise<void> {
  if (!ids.length) return;
  const q = queryDb(db);
  await q.run(q.k.deleteFrom("main.agent_build_slots").where(kx.inList(db, "id", [...ids], "bigint")));
}

/** Deletes the waiting rows last seen before `before`: their waiter is gone. 1 statement. */
export async function dropStaleAgentWaiters(db: Db, before: string): Promise<void> {
  const q = queryDb(db);
  await q.run(q.k.deleteFrom("main.agent_build_slots").where("state", "=", "waiting").where("seen_at", "<", before));
}

/**
 * Deletes the granted rows whose workspace is gone or no longer live, or whose environment is gone or disabled: no workspace
 * pass gives their slots back. 1 statement.
 */
export async function dropOrphanAgentSlots(db: Db): Promise<void> {
  const q = queryDb(db);
  await q.run(q.k.deleteFrom("main.agent_build_slots").where("state", "=", "granted").where((eb) => eb.or([
    eb.not(eb.exists(eb.selectFrom("main.workspaces as w").select(eb.lit(1).as("one")).whereRef("w.id", "=", "main.agent_build_slots.workspace_id").where("w.state", "in", LIVE_STATES))),
    eb.not(eb.exists(eb.selectFrom("main.build_envs as e").select(eb.lit(1).as("one")).whereRef("e.id", "=", "main.agent_build_slots.env_id").where("e.enabled", "=", 1))),
  ])));
}

/** Live workspaces whose owner starts with `ownerPrefix`, counted per owner and state. 1 statement. */
export async function countLiveOwnedWorkspaces(db: Db, ownerPrefix: string): Promise<{ owner: string; state: string; count: number }[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.workspaces").select((eb) => ["owner", "state", eb.fn.countAll().as("count")])
    .where((eb) => kx.like(db, "owner", eb.val(`${kx.likeEscape(ownerPrefix)}%`), "\\")).where("state", "in", LIVE_STATES).groupBy(["owner", "state"]).orderBy("owner"));
  return rows.map((r) => ({ owner: r.owner ?? "", state: r.state, count: Number(r.count) }));
}
