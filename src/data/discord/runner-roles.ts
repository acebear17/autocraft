// The guilds' roles as the gateway last gave them (`discord_roles`), and the roles that allow connecting a restricted Task Runner
// (`discord_runner_roles`, src/discord/runner-connect.ts). No role is allowed until an operator sets one.
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import * as kx from "../../db/kx.ts";

export type GuildRole = { guildId: string; roleId: string; name: string; position: number };

/** Replaces a guild's stored role list with `roles` (a GUILD_CREATE); joins the caller's transaction when there is one. */
export async function saveGuildRoles(db: Db, guildId: string, roles: readonly Omit<GuildRole, "guildId">[]): Promise<void> {
  const q = queryDb(db);
  await db.write(async () => {
    await q.run(q.k.deleteFrom("main.discord_roles").where("guild_id", "=", guildId));
    const unique = [...new Map(roles.map((r) => [r.roleId, r] as const)).values()];
    for (const part of kx.batches(unique)) {
      await q.run(q.k.insertInto("main.discord_roles").values(part.map((r) => ({ guild_id: guildId, role_id: r.roleId, name: r.name, position: r.position }))));
    }
  });
}

/** Adds or updates one role of a guild (GUILD_ROLE_CREATE, GUILD_ROLE_UPDATE). */
export async function saveGuildRole(db: Db, role: GuildRole): Promise<void> {
  const q = queryDb(db);
  await q.run(q.k.insertInto("main.discord_roles").values({ guild_id: role.guildId, role_id: role.roleId, name: role.name, position: role.position })
    .onConflict((oc) => oc.columns(["guild_id", "role_id"]).doUpdateSet(kx.excluded(["name", "position"]))));
}

/** Removes a deleted role (GUILD_ROLE_DELETE), from the list and from the allowed roles. */
export async function removeGuildRole(db: Db, guildId: string, roleId: string): Promise<void> {
  const q = queryDb(db);
  await db.write(async () => {
    await q.run(q.k.deleteFrom("main.discord_roles").where("guild_id", "=", guildId).where("role_id", "=", roleId));
    await q.run(q.k.deleteFrom("main.discord_runner_roles").where("guild_id", "=", guildId).where("role_id", "=", roleId));
  });
}

/** Every stored role, by guild, highest position first (Discord's own order). */
export async function listGuildRoles(db: Db): Promise<GuildRole[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.discord_roles").select(["guild_id", "role_id", "name", "position"])
    .orderBy("guild_id").orderBy("position", "desc").orderBy("role_id"), { label: "discord.listGuildRoles" });
  return rows.map((r) => ({ guildId: r.guild_id, roleId: r.role_id, name: r.name, position: Number(r.position) }));
}

/** The roles of `guildId` (every guild without one) that allow connecting a restricted Task Runner, with their names where known. */
export async function loadRunnerRoles(db: Db, guildId?: string): Promise<{ guildId: string; roleId: string; name: string | null }[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.discord_runner_roles as a")
    .leftJoin("main.discord_roles as r", (j) => j.onRef("r.guild_id", "=", "a.guild_id").onRef("r.role_id", "=", "a.role_id"))
    .select(["a.guild_id", "a.role_id", "r.name"]).$if(guildId !== undefined, (s) => s.where("a.guild_id", "=", guildId!))
    .orderBy("a.guild_id").orderBy("a.role_id"), { label: "discord.loadRunnerRoles" });
  return rows.map((r) => ({ guildId: r.guild_id, roleId: r.role_id, name: r.name ?? null }));
}

/** Sets the guild's allowed roles to exactly `roleIds`; returns what was there before. */
export async function setRunnerRoles(db: Db, guildId: string, roleIds: readonly string[]): Promise<string[]> {
  const q = queryDb(db);
  return await db.write(async () => {
    const before = (await q.all(q.k.selectFrom("main.discord_runner_roles").select("role_id").where("guild_id", "=", guildId))).map((r) => r.role_id);
    await q.run(q.k.deleteFrom("main.discord_runner_roles").where("guild_id", "=", guildId));
    const ids = [...new Set(roleIds)];
    if (ids.length) await q.run(q.k.insertInto("main.discord_runner_roles").values(ids.map((role_id) => ({ guild_id: guildId, role_id }))));
    return before.sort();
  });
}

/** Adds or removes one allowed role; false when nothing changed. */
export async function changeRunnerRole(db: Db, guildId: string, roleId: string, on: boolean): Promise<boolean> {
  const q = queryDb(db);
  if (!on) return Number((await q.run(q.k.deleteFrom("main.discord_runner_roles").where("guild_id", "=", guildId).where("role_id", "=", roleId))).changes) > 0;
  return !!await q.get(q.k.insertInto("main.discord_runner_roles").values({ guild_id: guildId, role_id: roleId })
    .onConflict((oc) => oc.columns(["guild_id", "role_id"]).doNothing()).returning("role_id"));
}

/** Whether any channel allows `/autocraft runner` commands and any role is allowed: with either missing, nobody can connect. */
export async function runnerConnectConfigured(db: Db): Promise<boolean> {
  const q = queryDb(db);
  const [channel, role] = await Promise.all([
    q.get(q.k.selectFrom("main.discord_channels").select("channel_id").where("runner", "=", 1).limit(1)),
    q.get(q.k.selectFrom("main.discord_runner_roles").select("role_id").limit(1)),
  ]);
  return !!channel && !!role;
}
