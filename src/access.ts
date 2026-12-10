// The dashboard's access list. The Access API and the CLI both write through
// these functions, so every change ends the login's sessions and is audited.
import type { Role } from "./dash/types.ts";
import * as access from "./data/access/index.ts";
import { AccessRefused } from "./data/access/index.ts";
import type { AccessRow } from "./data/access/index.ts";
import type { Db } from "./db/index.ts";
import { openDb } from "./db/open.ts";
import { closeLoginWorkspaces } from "./build/agent-workspaces.ts";
import { audit } from "./dash/audit.ts";
import { workspacesPermission } from "./dash/mcp/tokens.ts";

export type { AccessRow };

export const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;

export const ROLES: readonly Role[] = ["operator", "maintainer", "viewer"];
export const isRole = (v: unknown): v is Role => (ROLES as readonly unknown[]).includes(v);

export class AccessError extends Error {}

/** The module refuses with a reason; the dashboard and the CLI show its message as an AccessError. */
async function refusing<T>(f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e) {
    if (e instanceof AccessRefused) throw new AccessError(e.message);
    throw e;
  }
}

export const listAccess = access.listAccess;

// The access entry's GitHub id is stored when the entry is added (or, for an
// entry added without one, at the first sign-in). Sign-ins must present the
// same id: a login that was renamed or released and taken by someone else is
// not the person who was added.
export const checkGithubId = access.bindGithubId;

export async function getAccess(db: Db, login: string): Promise<AccessRow | undefined> {
  return (await access.loadAccess(db, [login])).get(login.toLowerCase());
}

export async function addLogin(db: Db, by: string, login: string, role: Role, note: string | null, githubId: number | null = null): Promise<void> {
  if (!LOGIN.test(login)) throw new AccessError(`not a GitHub login: ${JSON.stringify(login)}`);
  if (!isRole(role)) throw new AccessError(`role must be ${ROLES.join(", ")}`);
  await refusing(() => access.addLogin(db, by, { login, role, note, githubId }));
}

export type AccessWriteOptions = { keepOperator?: boolean };

/** Ends the login's workspaces once it may no longer use them, so nothing it started keeps running; audited when there were any. */
async function closeWorkspaces(db: Db, by: string, login: string): Promise<void> {
  const closed = await closeLoginWorkspaces(db, login);
  if (closed.length) await audit(db, by, "access-workspaces-closed", login, { workspaces: closed });
}

export async function removeLogin(db: Db, by: string, login: string, opts: AccessWriteOptions = {}): Promise<void> {
  const removed = await refusing(() => access.removeLogin(db, by, login, opts));
  await closeWorkspaces(db, by, removed.login);
}

export async function setRole(db: Db, by: string, login: string, role: Role, opts: AccessWriteOptions = {}): Promise<boolean> {
  if (!isRole(role)) throw new AccessError(`role must be ${ROLES.join(", ")}`);
  const r = await refusing(() => access.setRole(db, by, login, role, opts));
  if (r.changed && role === "viewer") await closeWorkspaces(db, by, r.login);
  return r.changed;
}

/**
 * Grants or turns off the login's workspaces permission (the MCP Connector's workspace tools), which operators and maintainers
 * have by default until it is turned off; false when it already was so. Turning it off closes the login's workspaces: their
 * queued calls are refused and their running builds and commands stop.
 */
export async function setWorkspaces(db: Db, by: string, login: string, on: boolean): Promise<boolean> {
  const r = await refusing(() => access.setWorkspaces(db, by, login, on));
  if (!on) await closeWorkspaces(db, by, r.login);
  return r.changed;
}

export type AgentLimits = access.AgentLimits;
/** The range of an operator's per-login limit of agents' live workspaces or build pods at once (the settings' range). */
export const AGENT_LIMIT = { min: 1, max: 1000 } as const;

/** One limit as given: a whole number in AGENT_LIMIT, or null or 0 to clear it (the instance setting applies); undefined leaves it. */
export function agentLimitOf(v: unknown, what: string): number | null | undefined {
  if (v === undefined) return undefined;
  if (v === null || v === 0) return null;
  if (typeof v !== "number" || !Number.isInteger(v) || v < AGENT_LIMIT.min || v > AGENT_LIMIT.max) throw new AccessError(`${what} must be a whole number from ${AGENT_LIMIT.min} to ${AGENT_LIMIT.max}, or null or 0 for the instance setting`);
  return v;
}

/**
 * Sets an operator's per-login limits of the login's agents (`workspaces`: live agent workspaces, `builds`: agent build pods at
 * once), each a whole number from 1 to 1000, or null or 0 to clear it so the instance setting applies; a field left out stays.
 * Audited as `access-agent-limits`. Only operators call this: the dashboard route and the MCP tools check the role.
 */
export async function setAgentLimits(db: Db, by: string, login: string, limits: { workspaces?: unknown; builds?: unknown }, o?: { via?: string }): Promise<{ changed: boolean; login: string; limits: AgentLimits }> {
  const workspaces = agentLimitOf(limits.workspaces, "workspaces");
  const builds = agentLimitOf(limits.builds, "builds");
  if (workspaces === undefined && builds === undefined) throw new AccessError("give workspaces or builds");
  return await refusing(() => access.setAgentLimits(db, by, login, { ...(workspaces !== undefined && { workspaces }), ...(builds !== undefined && { builds }) }, o));
}

export const operatorCount = access.countOperators;

const USAGE = "usage: autocraft-server access list | add <login> [--operator|--maintainer] [--note TEXT] | remove <login> | role <login> operator|maintainer|viewer | workspaces <login> on|off | limits <login> [--workspaces N|default] [--builds N|default]";

/** A CLI limit: a whole number, or `default` for the instance setting. */
function cliLimit(v: string | undefined, flag: string): number | null {
  if (v === "default") return null;
  if (v === undefined || !/^\d{1,4}$/.test(v) || Number(v) === 0) throw new AccessError(`${flag} needs a whole number from ${AGENT_LIMIT.min} to ${AGENT_LIMIT.max}, or default\n${USAGE}`);
  return Number(v);
}

const limitText = (v: number | null): string => (v === null ? "default" : String(v));

async function run(args: string[]): Promise<void> {
  const [sub, login, ...rest] = args;
  const db = await openDb();
  try {
    switch (sub) {
      case "list": {
        const rows = await listAccess(db);
        if (!rows.length) console.log("access list is empty");
        for (const r of rows) {
          const ws = workspacesPermission({ role: r.role as Role, workspaces: r.workspaces, workspaces_off: r.workspaces_off });
          const wsText = ws === "granted" ? "  workspaces" : ws === "default" ? "  workspaces by default" : ws === "off" ? "  workspaces off" : "";
          const limits = `${r.agent_workspaces_max !== null ? `  workspaces max ${Number(r.agent_workspaces_max)}` : ""}${r.agent_build_slots_max !== null ? `  builds max ${Number(r.agent_build_slots_max)}` : ""}`;
          console.log(`${r.login.padEnd(40)} ${r.role.padEnd(10)} added ${r.added_at?.slice(0, 10) ?? "-"} by ${r.added_by ?? "-"}${wsText}${limits}${r.note ? `  ${r.note}` : ""}`);
        }
        return;
      }
      case "add": {
        if (!login) break;
        let role: Role = "viewer";
        let note: string | null = null;
        for (let i = 0; i < rest.length; i++) {
          if (rest[i] === "--operator") role = "operator";
          else if (rest[i] === "--maintainer") role = "maintainer";
          else if (rest[i] === "--note" && i + 1 < rest.length) note = rest[++i]!;
          else throw new AccessError(`unknown argument ${rest[i]}\n${USAGE}`);
        }
        await addLogin(db, "cli", login, role, note);
        console.log(`added ${login} as ${role}`);
        return;
      }
      case "remove":
        if (!login) break;
        await removeLogin(db, "cli", login);
        console.log(`removed ${login}; their sessions are ended`);
        return;
      case "role": {
        const role = rest[0];
        if (!login || !isRole(role)) break;
        await setRole(db, "cli", login, role);
        console.log(`${login} is ${role}; their sessions are ended`);
        return;
      }
      case "workspaces": {
        const on = rest[0];
        if (!login || rest.length !== 1 || (on !== "on" && on !== "off")) break;
        const changed = await setWorkspaces(db, "cli", login, on === "on");
        console.log(`${login} ${changed ? "now" : "already"} ${on === "on" ? "has" : "lacks"} the workspaces permission${on === "off" ? " (turned off, also for an operator or maintainer, who have it by default); their workspaces are closed" : ""}`);
        return;
      }
      case "limits": {
        if (!login || !rest.length) break;
        const limits: { workspaces?: number | null; builds?: number | null } = {};
        for (let i = 0; i < rest.length; i++) {
          if (rest[i] === "--workspaces") limits.workspaces = cliLimit(rest[++i], "--workspaces");
          else if (rest[i] === "--builds") limits.builds = cliLimit(rest[++i], "--builds");
          else throw new AccessError(`unknown argument ${rest[i]}\n${USAGE}`);
        }
        const r = await setAgentLimits(db, "cli", login, limits, { via: "cli" });
        console.log(`${r.login} ${r.changed ? "now has" : "already had"} live agent workspaces ${limitText(r.limits.workspaces)}, agent build pods at once ${limitText(r.limits.builds)} (default: the instance setting)`);
        return;
      }
    }
    throw new AccessError(USAGE);
  } catch (e) {
    if (!(e instanceof AccessError)) throw e;
    console.error(e.message);
    process.exitCode = 1;
  } finally {
    await db.close();
  }
}

export const commands = {
  access: { summary: "dashboard access list: list | add <login> [--operator|--maintainer] [--note] | remove <login> | role <login> operator|maintainer|viewer | workspaces <login> on|off | limits <login> [--workspaces N|default] [--builds N|default]", run },
};
