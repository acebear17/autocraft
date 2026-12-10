// MCP connector and Task Runner credentials (M04 access-b).
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { retryRows } from "../../db/rows.ts";
import type { Login, LoginState, McpCaller, McpTokenRow, NewRunnerLogin, NewToken, Role, RunnerLoginRow, RunnerTokenRow, TokenScopes } from "./types.ts";

const DAY = 86_400_000;
const TOUCH_EVERY = 60_000;
/** A Task Runner credential lasts this long after its last use. */
const RUNNER_TOKEN_TTL = 90 * DAY;
/** Live tokens per login and kind: Connector tokens, and Task Runners (one per machine or Claude subscription). */
export const TOKENS_PER_LOGIN = { connector: 5, runner: 10 } as const;
const limitOf = (kind: string): number => (kind === "runner" ? TOKENS_PER_LOGIN.runner : TOKENS_PER_LOGIN.connector);
/** Runner logins stay this long past their expiry, for the runner to read the outcome. */
const LOGIN_KEEP_MS = 3_600_000;

/** `addToken` found the login already at its limit of live tokens of that kind. */
export class TokenLimitError extends Error {
  readonly kind: string;
  constructor(kind: string) {
    super(`a login holds at most ${limitOf(kind)} live tokens of kind ${kind}`);
    this.kind = kind;
  }
}

const TOKEN_COLS = ["id", "login", "label", "kind", "can_answer", "can_agent", "can_run", "created_at", "last_used_at", "expires_at", "restricted"] as const;
const iso = (ms: number): string => new Date(ms).toISOString();

/** A person's live tokens, newest first. */
export async function listTokens(db: Db, login: Login, kind?: string): Promise<McpTokenRow[]> {
  const q = queryDb(db);
  return await q.all(q.k.selectFrom("mcp_tokens").select(TOKEN_COLS).where("login", "=", login).where("expires_at", ">", iso(Date.now()))
    .$if(!!kind, (s) => s.where("kind", "=", kind!)).orderBy("created_at", "desc").orderBy("id", "desc"));
}

/** Every live token, for the Access page. */
export async function listAllTokens(db: Db): Promise<(McpTokenRow & { login: string })[]> {
  const q = queryDb(db);
  return await q.all(q.k.selectFrom("mcp_tokens").select(TOKEN_COLS).where("expires_at", ">", iso(Date.now()))
    .orderBy(kx.nocase(db, "login")).orderBy("created_at", "desc").orderBy("id", "desc"));
}

/** Guarded insert (at most TOKENS_PER_LOGIN live tokens per login and kind) in one statement; null is the 409. */
export async function addToken(db: Db, row: NewToken): Promise<McpTokenRow | null> {
  const q = queryDb(db);
  const k = q.k as any;
  const now = iso(Date.now());
  const runner = row.kind === "runner";
  const values = {
    login: row.login, token_hash: row.hash, label: row.label, kind: row.kind, can_answer: row.scopes.canAnswer ? 1 : 0,
    can_agent: runner && row.scopes.canAgent ? 1 : 0, can_run: runner ? 1 : 0, created_at: now, expires_at: row.expiresAt, parent_id: row.parentId ?? null,
  };
  const types = { login: "citext", token_hash: "text", label: "text", kind: "text", can_answer: "bigint", can_agent: "bigint", can_run: "bigint", created_at: "text", expires_at: "text", parent_id: "bigint" } as const;
  const names = Object.keys(types);
  const inserted = await q.get(k.insertInto("mcp_tokens").columns(names)
    .expression((eb: any) => eb.selectFrom(kx.valuesTable(db, [values], types, "v")).select(names.map((n) => `v.${n}`))
      .where((w: any) => w(w.selectFrom("mcp_tokens as t").select(w.fn.countAll().as("n"))
        .where("t.login", "=", row.login).where("t.kind", "=", row.kind).where("t.expires_at", ">", now), "<", limitOf(row.kind))))
    .returning(TOKEN_COLS)) as McpTokenRow | undefined;
  return inserted ?? null;
}

/** Updates the scopes of a runner token; a restricted runner's never change (it has none). */
export async function setRunnerScopes(db: Db, login: Login, id: number, scopes: TokenScopes): Promise<boolean> {
  const q = queryDb(db);
  return Number((await q.run(q.k.updateTable("mcp_tokens").set({ can_agent: scopes.canAgent ? 1 : 0, can_answer: scopes.canAnswer ? 1 : 0 })
    .where("id", "=", id).where("login", "=", login).where("kind", "=", "runner").where("restricted", "=", 0).where("expires_at", ">", iso(Date.now())))).changes) === 1;
}

/**
 * Sets the label of a live runner token: one of `owner`'s, or anyone's when `owner` is null. Returns the token's login and its label
 * before, or null when there is no such token. 2 statements in one transaction.
 */
export async function renameRunner(db: Db, id: number, label: string, owner: Login | null): Promise<{ login: string; was: string | null } | null> {
  const q = queryDb(db);
  return await db.write(async () => {
    const at = iso(Date.now());
    const row = await q.get(q.k.selectFrom("mcp_tokens").select(["login", "label"]).where("id", "=", id).where("kind", "=", "runner").where("expires_at", ">", at)
      .$if(owner !== null, (x) => x.where("login", "=", owner!)));
    if (!row) return null;
    await q.run(q.k.updateTable("mcp_tokens").set({ label }).where("id", "=", id));
    return { login: row.login, was: row.label ?? null };
  });
}

/** One live runner token of the login. */
export async function loadRunnerTokenOf(db: Db, login: Login, id: number): Promise<{ canAnswer: boolean } | null> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("mcp_tokens").select("can_answer").where("id", "=", id).where("login", "=", login).where("kind", "=", "runner").where("expires_at", ">", iso(Date.now())));
  return r ? { canAnswer: Number(r.can_answer) === 1 } : null;
}

/** A person's live runner tokens, newest first. */
export async function loadRunnerTokensOf(db: Db, login: Login): Promise<RunnerTokenRow[]> {
  const q = queryDb(db);
  return await q.all(q.k.selectFrom("mcp_tokens").select(["id", "label", "created_at", "expires_at", "can_agent", "can_answer"])
    .where("login", "=", login).where("kind", "=", "runner").where("expires_at", ">", iso(Date.now())).orderBy("created_at", "desc").orderBy("id", "desc"));
}

/** Deletes one of the login's own tokens of `kind`. */
export async function revokeToken(db: Db, login: Login, id: number, kind: string): Promise<boolean> {
  const q = queryDb(db);
  const gone = Number((await q.run(q.k.deleteFrom("mcp_tokens").where("id", "=", id).where("login", "=", login).where("kind", "=", kind))).changes) === 1;
  if (gone) await deleteDescendants(db, [id]);
  return gone;
}

/** Deletes the tokens made by the given tokens, and those they made in turn. Run inside the revoking write. */
async function deleteDescendants(db: Db, parents: number[]): Promise<void> {
  const q = queryDb(db);
  let frontier = parents;
  while (frontier.length) {
    const rows = await q.all(q.k.deleteFrom("mcp_tokens").where(kx.inList(db, "parent_id", frontier, "bigint")).returning("id"));
    frontier = rows.map((r) => Number(r.id));
  }
}

/** Admin revoke: delete returning. */
export async function revokeAnyToken(db: Db, id: number): Promise<{ login: string; kind: string; restricted: boolean } | null> {
  const q = queryDb(db);
  const gone = (await q.get(q.k.deleteFrom("mcp_tokens").where("id", "=", id).returning(["login", "kind", "restricted"]))) ?? null;
  if (gone) await deleteDescendants(db, [id]);
  return gone ? { login: gone.login, kind: gone.kind, restricted: Number(gone.restricted) === 1 } : null;
}

/** Batched delete: every token of the logins. */
export async function endTokens(db: Db, logins: Login[]): Promise<number> {
  if (logins.length === 0) return 0;
  const q = queryDb(db);
  return Number((await q.run(q.k.deleteFrom("mcp_tokens").where(kx.inList(db, "login", logins, "citext")))).changes);
}

/** Deletes answer tokens and clears the answer scope of the login's runners; one `db.write`. */
export async function endAnswerTokens(db: Db, login: Login): Promise<number> {
  const q = queryDb(db);
  return await db.write(async () =>
    Number((await q.run(q.k.deleteFrom("mcp_tokens").where("login", "=", login).where("can_answer", "=", 1).where("kind", "=", "connector"))).changes)
    + Number((await q.run(q.k.updateTable("mcp_tokens").set({ can_answer: 0 }).where("login", "=", login).where("can_answer", "=", 1).where("kind", "=", "runner"))).changes));
}

/** Joins `access` for the role and the workspaces permission (never a restricted runner's credential: loadRestrictedCaller) (granted, or turned off); moves `last_used_at`, and a runner's expiry, forward at most once a minute. */
export async function loadCaller(db: Db, hash: string): Promise<McpCaller | null> {
  const q = queryDb(db);
  const nowMs = Date.now();
  const row = await q.get(q.k.selectFrom("mcp_tokens as t").innerJoin("access as a", "a.login", "t.login")
    .select([...TOKEN_COLS.map((c) => `t.${c}` as const), "a.role", "a.workspaces", "a.workspaces_off"]).where("t.token_hash", "=", hash).where("t.expires_at", ">", iso(nowMs)).where("t.restricted", "=", 0));
  if (!row) return null;
  if (!row.last_used_at || nowMs - Date.parse(row.last_used_at) > TOUCH_EVERY) {
    await q.run(q.k.updateTable("mcp_tokens")
      .set(row.kind === "runner" ? { last_used_at: iso(nowMs), expires_at: iso(nowMs + RUNNER_TOKEN_TTL) } : { last_used_at: iso(nowMs) })
      .where("id", "=", row.id));
  }
  return { ...row, role: row.role as Role };
}

// ---- restricted Task Runners (src/remote/restricted.ts) ------------------------------------------------------------------------

/** A restricted runner's credential as the caller check reads it. */
export type RestrictedRow = { id: number; login: string; discordUser: string; expiresAt: string };

/**
 * The live restricted runner credential of `hash`, while the Discord account that connected it is still linked to its login (a
 * removed link ends it); its use moves `last_used_at` and its expiry forward at most once a minute, as loadCaller does.
 */
export async function loadRestrictedCaller(db: Db, hash: string): Promise<RestrictedRow | null> {
  const q = queryDb(db);
  const nowMs = Date.now();
  const row = await q.get(q.k.selectFrom("mcp_tokens as t").innerJoin("main.discord_links as l", "l.user_hash", "t.discord_user")
    .select(["t.id", "t.login", "t.discord_user", "t.expires_at", "t.last_used_at", "l.login as linked"])
    .where("t.token_hash", "=", hash).where("t.kind", "=", "runner").where("t.restricted", "=", 1).where("t.expires_at", ">", iso(nowMs)));
  if (!row || row.discord_user === null || row.linked.toLowerCase() !== row.login.toLowerCase()) return null;
  if (!row.last_used_at || nowMs - Date.parse(row.last_used_at) > TOUCH_EVERY) {
    await q.run(q.k.updateTable("mcp_tokens").set({ last_used_at: iso(nowMs), expires_at: iso(nowMs + RUNNER_TOKEN_TTL) }).where("id", "=", row.id));
  }
  return { id: Number(row.id), login: row.login, discordUser: row.discord_user, expiresAt: row.expires_at };
}

/**
 * The live restricted runner credential of a login while the Discord account that connected it is still linked to the login (as
 * loadRestrictedCaller reads it), or null. One per login (approveRunnerLoginRestricted).
 */
export async function loadRestrictedOf(db: Db, login: Login): Promise<{ id: number; discordUser: string | null } | null> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("mcp_tokens as t").innerJoin("main.discord_links as l", "l.user_hash", "t.discord_user").select(["t.id", "t.discord_user"])
    .where("t.login", "=", login).where("t.kind", "=", "runner").where("t.restricted", "=", 1).where("t.expires_at", ">", iso(Date.now()))
    .where((eb) => kx.ciEq(db, "l.login", "t.login")).orderBy("t.id", "desc").limit(1));
  return r ? { id: Number(r.id), discordUser: r.discord_user } : null;
}

/**
 * The Discord server and the roles the member held there when they connected a restricted Task Runner (src/discord/runner-connect.ts),
 * and their user id sealed with the Discord key, which the periodic member check opens.
 */
export type RestrictedHeld = { guild: string; roles: readonly string[]; userSealed: string };

/** approveRunnerLoginRestricted found the runner login no longer pending when it came to mark it: the whole approval is rolled back. */
export class LoginNotPendingError extends Error {
  constructor() { super("the runner login is no longer waiting for approval"); }
}

/** Space-separated with a space at each end, so one role id is matched as ` <id> ` (revokeRestrictedUnqualified). */
const heldRoles = (roles: readonly string[]): string => ` ${[...new Set(roles)].join(" ")} `;

/**
 * Atomic: approves the pending runner login of `code` as `login`'s restricted runner credential, with no agent, answering or command
 * scope whatever the runner asked for, bound to the Discord user (keyed hash) who approved it and the server and roles they held
 * (`held`). Null when no such login is pending; "taken" when the login already has a live restricted runner (a unique index keeps it
 * to one per login; an expired one is deleted to make room). Throws LoginNotPendingError when the login stopped waiting meanwhile
 * (another approval or a denial), which rolls the approval back.
 */
export async function approveRunnerLoginRestricted(db: Db, login: Login, discordUser: string, held: RestrictedHeld, code: string, nowMs: number): Promise<{ token: McpTokenRow; machine: string | null; helperVersion: string | null } | "taken" | null> {
  const q = queryDb(db);
  return await db.write(async () => {
    const r = await loadPendingLogin(db, code, nowMs);
    if (!r) return null;
    const had = await q.get(q.k.selectFrom("mcp_tokens").select(["id", "expires_at"]).where("login", "=", login).where("kind", "=", "runner").where("restricted", "=", 1));
    if (had && had.expires_at > iso(nowMs)) return "taken";
    if (had) await q.run(q.k.deleteFrom("mcp_tokens").where("id", "=", had.id));
    const token = await q.get(q.k.insertInto("mcp_tokens").values({
      login, token_hash: r.secret_hash, label: r.label, kind: "runner", can_answer: 0, can_agent: 0, can_run: 1, created_at: iso(nowMs),
      expires_at: iso(nowMs + RUNNER_TOKEN_TTL), parent_id: null, restricted: 1, discord_user: discordUser, discord_guild: held.guild, discord_roles: heldRoles(held.roles), discord_user_sealed: held.userSealed,
    // A conflict target repeats a partial index's predicate as written there: a bound value does not match it.
    }).onConflict((oc) => oc.column("login").where("restricted", "=", kx.literal(1)).where("kind", "=", kx.literal("runner")).doNothing()).returning(TOKEN_COLS));
    if (!token) return "taken";
    const marked = await q.get(q.k.updateTable("runner_logins").set({ state: "approved", login, token_id: token.id }).where("id", "=", r.id).where("state", "=", "pending").returning("id"));
    if (!marked) throw new LoginNotPendingError();
    return { token, machine: r.machine, helperVersion: r.helper_version };
  });
}

/** The login of the live restricted runner credential the Discord user (keyed hash) connected, or null. */
export async function loadRestrictedLoginOf(db: Db, discordUser: string): Promise<string | null> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("mcp_tokens").select("login").where("discord_user", "=", discordUser).where("kind", "=", "runner")
    .where("restricted", "=", 1).where("expires_at", ">", iso(Date.now())).orderBy("id", "desc").limit(1));
  return r?.login ?? null;
}

/** Deletes the restricted runner credentials the Discord user (keyed hash) connected; returns their ids and logins. */
export async function revokeRestrictedOf(db: Db, discordUser: string): Promise<{ id: number; login: string }[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.deleteFrom("mcp_tokens").where("discord_user", "=", discordUser).where("restricted", "=", 1).returning(["id", "login"]));
  return rows.map((r) => ({ id: Number(r.id), login: r.login }));
}

/**
 * Deletes the restricted runner credentials the Discord user (keyed hash) connected whose login the account is no longer linked to
 * (the link went, or now names another login); returns their ids and logins.
 */
export async function revokeRestrictedUnlinked(db: Db, discordUser: string): Promise<{ id: number; login: string }[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.deleteFrom("mcp_tokens").where("discord_user", "=", discordUser).where("restricted", "=", 1)
    .where((eb) => eb.not(eb.exists(eb.selectFrom("main.discord_links as l").select(eb.lit(1).as("one"))
      .whereRef("l.user_hash", "=", "mcp_tokens.discord_user").where(kx.ciEq(db, "l.login", "mcp_tokens.login")))))
    .returning(["id", "login"]));
  return rows.map((r) => ({ id: Number(r.id), login: r.login }));
}

/** A restricted runner credential as the periodic member check reads it. */
export type RestrictedMember = { id: number; login: string; discordUser: string; guild: string; roles: string[]; userSealed: string };

/** Every restricted runner credential with a server and a sealed Discord user id, for the periodic member check. One read. */
export async function listRestrictedMembers(db: Db): Promise<RestrictedMember[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("mcp_tokens").select(["id", "login", "discord_user", "discord_guild", "discord_roles", "discord_user_sealed"])
    .where("restricted", "=", 1).where("discord_user", "is not", null).where("discord_guild", "is not", null).where("discord_user_sealed", "is not", null));
  return rows.map((r) => ({ id: Number(r.id), login: r.login, discordUser: r.discord_user!, guild: r.discord_guild!, roles: (r.discord_roles ?? "").split(" ").filter(Boolean), userSealed: r.discord_user_sealed! }));
}

/** Stores the roles the member holds now on their restricted runner credentials (by id); none for a member who left the server. */
export async function setRestrictedRoles(db: Db, rows: readonly { id: number; roles: readonly string[] }[]): Promise<void> {
  if (!rows.length) return;
  const q = queryDb(db);
  await db.write(async () => {
    for (const r of rows) await q.run(q.k.updateTable("mcp_tokens").set({ discord_roles: heldRoles(r.roles) }).where("id", "=", r.id).where("restricted", "=", 1));
  });
}

/**
 * Deletes the restricted runner credentials whose Discord server no longer allows connecting one: no channel of the server allows
 * `/autocraft runner` any more, or none of the roles the member holds (as stored at connect and by the member check) is still an allowed role of the server. One
 * statement; returns their ids and logins.
 */
export async function revokeRestrictedUnqualified(db: Db): Promise<{ id: number; login: string }[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.deleteFrom("mcp_tokens").where("restricted", "=", 1).where((eb) => eb.or([
    eb("discord_guild", "is", null),
    eb.not(eb.exists(eb.selectFrom("main.discord_channels as c").select(eb.lit(1).as("one")).whereRef("c.guild_id", "=", "mcp_tokens.discord_guild").where("c.runner", "=", 1))),
    eb.not(eb.exists(eb.selectFrom("main.discord_runner_roles as r").select(eb.lit(1).as("one")).whereRef("r.guild_id", "=", "mcp_tokens.discord_guild")
      .where(kx.like(db, "mcp_tokens.discord_roles", kx.concat(kx.concat(eb.val("% "), "r.role_id"), eb.val(" %")))))),
  ])).returning(["id", "login"]));
  return rows.map((r) => ({ id: Number(r.id), login: r.login }));
}

/**
 * Deletes expired tokens and runner logins an hour past expiry; one `rows` write: the deletes need no other row and are safe to
 * run again, so it takes no writer lock and does not meet the pipeline's serializable writes. retryRows runs it again after a
 * deadlock. Returns the logins of the restricted runner credentials that went, whose posting authorization goes with them.
 */
export async function pruneTokens(db: Db, now: number): Promise<string[]> {
  const q = queryDb(db);
  return await retryRows(db, () => db.write(async () => {
    const gone = await q.all(q.k.deleteFrom("mcp_tokens").where("expires_at", "<=", iso(now)).returning(["login", "restricted"]));
    await q.run(q.k.deleteFrom("runner_logins").where("expires_at", "<=", now - LOGIN_KEEP_MS));
    return [...new Set(gone.filter((r) => Number(r.restricted) === 1).map((r) => r.login))];
  }, { rows: true }));
}

/** Addresses of the pending runner logins (null where none was recorded); their number is the total pending. */
export async function listPendingLoginIps(db: Db, nowMs: number): Promise<(string | null)[]> {
  const q = queryDb(db);
  return (await q.all(q.k.selectFrom("runner_logins").select("ip").where("state", "=", "pending").where("expires_at", ">", nowMs))).map((r) => r.ip);
}

/** Whether a hash is in `runner_logins` or `mcp_tokens`. */
export async function credentialInUse(db: Db, hash: string): Promise<boolean> {
  const q = queryDb(db);
  return !!await q.get(q.k.selectFrom("runner_logins").select((eb) => eb.lit(1).as("one")).where("secret_hash", "=", hash)
    .unionAll(q.k.selectFrom("mcp_tokens").select((eb) => eb.lit(1).as("one")).where("token_hash", "=", hash)));
}

/** Insert on conflict do nothing. */
export async function addRunnerLogin(db: Db, row: NewRunnerLogin): Promise<"added" | "code-taken"> {
  const q = queryDb(db);
  return await q.get(q.k.insertInto("runner_logins").values(row).onConflict((oc) => oc.column("user_code").doNothing()).returning("id")) ? "added" : "code-taken";
}

/** Reads the login; moves an expired one to `expired`. A login pruned an hour after expiry still answers `approved` while its credential lives. */
export async function pollRunnerLogin(db: Db, hash: string, nowMs: number): Promise<LoginState | null> {
  const q = queryDb(db);
  const row = await q.get(q.k.selectFrom("runner_logins").select(["id", "state", "expires_at"]).where("secret_hash", "=", hash));
  if (!row) {
    return await q.get(q.k.selectFrom("mcp_tokens").select((eb) => eb.lit(1).as("one")).where("token_hash", "=", hash).where("kind", "=", "runner").where("expires_at", ">", iso(nowMs)))
      ? { state: "approved" } : null;
  }
  if (row.state === "pending" && Number(row.expires_at) <= nowMs) {
    await q.run(q.k.updateTable("runner_logins").set({ state: "expired" }).where("id", "=", row.id).where("state", "=", "pending"));
    return { state: "expired" };
  }
  return { state: row.state };
}

const pending = (db: Db, code: string, nowMs: number) => {
  const q = queryDb(db);
  return q.k.selectFrom("runner_logins").select(kx.cols("runner_logins")).where("user_code", "=", code).where("state", "=", "pending").where("expires_at", ">", nowMs);
};

/** The pending login of a code. */
export async function loadPendingLogin(db: Db, code: string, nowMs: number): Promise<RunnerLoginRow | null> {
  return (await queryDb(db).get(pending(db, code, nowMs))) ?? null;
}

/**
 * Atomic: read, the caller's pure address check, guarded token insert, mark approved; one `db.write`. `o.label` null keeps the runner's own.
 * Throws `TokenLimitError` (nothing written) when the approver already holds the most runners.
 */
export async function approveRunnerLogin(db: Db, approver: string, code: string, o: { label: string | null; scopes: TokenScopes; nowMs: number; checkAddress: (row: RunnerLoginRow) => void }): Promise<{ token: McpTokenRow; machine: string | null; ip: string | null } | null> {
  const q = queryDb(db);
  return await db.write(async () => {
    const r = await loadPendingLogin(db, code, o.nowMs);
    if (!r) return null;
    o.checkAddress(r);
    const token = await addToken(db, { login: approver, hash: r.secret_hash, label: o.label ?? r.label, kind: "runner", scopes: o.scopes, expiresAt: iso(o.nowMs + RUNNER_TOKEN_TTL) });
    if (!token) throw new TokenLimitError("runner");
    await q.run(q.k.updateTable("runner_logins").set({ state: "approved", login: approver, token_id: token.id }).where("id", "=", r.id));
    return { token, machine: r.machine, ip: r.ip };
  });
}

/** `UPDATE ... WHERE state = 'pending' ... RETURNING`. */
export async function denyRunnerLogin(db: Db, approver: string, code: string, nowMs: number): Promise<{ label: string | null; machine: string | null; ip: string | null } | null> {
  const q = queryDb(db);
  return (await q.get(q.k.updateTable("runner_logins").set({ state: "denied", login: approver })
    .where("user_code", "=", code).where("state", "=", "pending").where("expires_at", ">", nowMs).returning(["label", "machine", "ip"]))) ?? null;
}
