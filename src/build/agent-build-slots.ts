// The agent build share: heavy commands of agent workspaces (opened through the MCP Connector, owner `agent:<login>`) run their
// build pods (src/build/workspace-build.ts) within at most `agent_build_slots` at once over all users and at most
// `agent_build_slots_per_login` per user, or the operator's limit for that user (access.agent_build_slots_max, set with
// `access limits`), never above the total. The slots are not reserved: they only bound agents, and AutoCraft's own builds use the
// room agents leave.
//
// A command asks for a slot before its pod is made (takeAgentBuildSlot), and asks again at each look while it waits. The line
// takes users in turn: a waiting command's round is the slots its user already holds plus its place among that user's waiting
// commands that can take a slot, oldest first; the line goes by round, then by when the command first asked. Grants go down the
// line while slots are free and the user is under their own cap. A workspace runs one build pod at a time, so a grant skips a
// command whose workspace already holds a slot (granted before or earlier in the same pass): it keeps its first ask, takes no
// round of its user's turns, and the slot goes to the next in line. It is shown last in the line, as waiting for its workspace's
// other build, not as next. The wait never fails: it is named in the call's progress and result
// (slotWaitText), with the user's cap and where it comes from once they are at it. The rows are in the database
// (agent_build_slots), so every process sees one line, a command asking again keeps its place, and a waiting row whose waiter
// stopped asking (WAITER_GONE_MS) loses it.
//
// A slot is given back when the session sees its command end (releaseAgentBuildSlot), when the command never got its pod, and
// by the workspace launcher's pass (syncAgentBuildSlots): a granted row whose pod ended, or that has no pod and whose waiter has
// not asked for GRANT_GRACE_MS. Each ask also drops the granted rows no pass covers: their workspace is no longer live, or their
// environment is disabled or gone. Under `workspacePriority` `craft` an agent's build pod is placed ahead of AutoCraft's own by
// its priority class alone (SESSION_BUILD_CLASS, src/build/workspace-pods.ts); under `cluster-default` it names no class and
// waits behind them, still within the share's caps.
import type { Db } from "../db/index.ts";
import { AGENT_BUILD_SLOTS } from "../db/domains.ts";
import { askAgentSlot, countLiveOwnedWorkspaces, dropAgentSlot, dropAgentSlotIds, dropOrphanAgentSlots, dropStaleAgentWaiters, grantAgentSlots, loadAgentSlots, touchAgentSlot, type AgentSlotRow } from "../data/build/index.ts";
import { readConfig, SETTINGS } from "../data/control/index.ts";
import { loadAgentLimitOverrides } from "../data/access/index.ts";
import type { KPod } from "./kube-api.ts";
import { BUILD_CALL_LABEL, BUILD_LABEL } from "./workspace-pods.ts";

/** A waiting row whose waiter has not asked for this long lost its waiter (a job or runner that ended) and its place. */
export const WAITER_GONE_MS = 60_000;
/** A granted row with no pod whose waiter has not asked for this long gave its slot back (its pod ended and is gone, or never came). */
export const GRANT_GRACE_MS = 60_000;
/** The owner prefix of an agent workspace: `agent:<login>` (src/build/agent-workspaces.ts). */
export const AGENT_OWNER_PREFIX = "agent:";
/** The login an agent workspace belongs to, or null for any other workspace. */
export const agentLoginOf = (w: { owner: string | null }): string | null => (w.owner?.startsWith(AGENT_OWNER_PREFIX) ? w.owner.slice(AGENT_OWNER_PREFIX.length) : null);

const iso = (ms: number): string => new Date(ms).toISOString();
const key = (login: string): string => login.toLowerCase();

/** The parts of a row the line reads. */
export type SlotRow = Pick<AgentSlotRow, "id" | "workspace_id" | "login" | "state" | "created_at">;

/** Where a user's cap comes from: an operator's limit for the user, the per-user setting, or the total below either. */
export type CapSource = "override" | "setting" | "total";

/** A user's cap: their operator's limit (`overrides`, by lower-cased login) or `perLogin`, never above `total`. */
export function capOf(login: string, total: number, perLogin: number, overrides: ReadonlyMap<string, number>): { cap: number; by: CapSource } {
  const own = overrides.get(key(login));
  const raw = own ?? perLogin;
  return { cap: Math.max(0, Math.min(raw, total)), by: raw > total ? "total" : own !== undefined ? "override" : "setting" };
}

/**
 * The line over `rows` with `total` slots and at most `perLogin` per user, or a user's own limit in `overrides` (by lower-cased
 * login), never above `total`: `order`, every waiting row next first; `grant`, those of them that get a slot now; `line`, the
 * rest in order; `blocked`, those of `line` that wait for their own workspace's other build; `held`, the slots per user once
 * granted, most first; `inUse`, their sum; `perLogin`, the cap of a user without an override. A waiting row whose workspace
 * already holds a slot, granted before or earlier in this pass, is not granted (a workspace runs one build pod at a time): it
 * stays in `line` and in `blocked`, and the slot goes on down the line. It takes no round of its user's turns.
 */
export function slotLine(rows: readonly SlotRow[], total: number, perLogin: number, overrides: ReadonlyMap<string, number> = new Map()): { order: number[]; grant: number[]; line: number[]; blocked: number[]; held: [string, number][]; inUse: number; total: number; perLogin: number } {
  const cap = Math.max(0, Math.min(perLogin, total));
  const caps = new Map<string, number>();
  const capFor = (k: string): number => {
    let c = caps.get(k);
    if (c === undefined) caps.set(k, c = capOf(k, total, perLogin, overrides).cap);
    return c;
  };
  const held = new Map<string, number>();
  const names = new Map<string, string>();
  const waiting = new Map<string, SlotRow[]>();
  // The workspaces holding a slot: a second command of one of them would only wait for the other's pod with its slot unused.
  const busy = new Set<number>();
  for (const r of rows) {
    const k = key(r.login);
    if (!names.has(k)) names.set(k, r.login);
    if (r.state === "granted") {
      held.set(k, (held.get(k) ?? 0) + 1);
      busy.add(r.workspace_id);
    } else waiting.set(k, [...(waiting.get(k) ?? []), r]);
  }
  const byAge = (a: SlotRow, b: SlotRow): number => a.created_at.localeCompare(b.created_at) || a.id - b.id;
  // A user's round counts only the rows that can take a slot: not a row whose workspace holds one, nor a workspace's later row
  // behind its older waiting one. Those would be skipped, so they must not push the user's other rows back a round.
  const order = [...waiting].flatMap(([k, rs]) => {
    const seen = new Set<number>();
    let i = 0;
    return rs.sort(byAge).map((r) => {
      const round = (held.get(k) ?? 0) + i;
      if (!busy.has(r.workspace_id) && !seen.has(r.workspace_id)) i++;
      seen.add(r.workspace_id);
      return { r, round };
    });
  }).sort((a, b) => a.round - b.round || byAge(a.r, b.r)).map((x) => x.r);
  let inUse = [...held.values()].reduce((a, b) => a + b, 0);
  const grant: number[] = [], line: number[] = [], blocked: number[] = [];
  for (const r of order) {
    const k = key(r.login);
    if (busy.has(r.workspace_id)) {
      line.push(r.id);
      blocked.push(r.id);
    } else if (inUse < total && (held.get(k) ?? 0) < capFor(k)) {
      grant.push(r.id);
      held.set(k, (held.get(k) ?? 0) + 1);
      busy.add(r.workspace_id);
      inUse++;
    } else line.push(r.id);
  }
  const counts = [...held].filter(([, c]) => c > 0).map(([k, c]): [string, number] => [names.get(k)!, c]).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return { order: order.map((r) => r.id), grant, line, blocked, held: counts, inUse, total, perLogin: cap };
}

/**
 * A command's ask: granted, or its place in line (1 = next; the commands waiting for their own workspace's other build come
 * last, `ownWorkspace`) with the slots in use, the total, who holds them, how many the asking user holds, and that user's cap
 * (`perLogin`) and where it comes from (`capBy`).
 */
export type SlotTake = { granted: true } | { granted: false; place: number; ownWorkspace: boolean; inUse: number; total: number; perLogin: number; capBy: CapSource; held: [string, number][]; mine: number };

/** The settings and the operators' per-login limits of build pods (by lower-cased login), read outside the write. */
async function caps(db: Db): Promise<{ total: number; perLogin: number; overrides: Map<string, number> }> {
  const [c, overrides] = await Promise.all([readConfig(db, [SETTINGS.agentBuildSlots.name, SETTINGS.agentBuildSlotsPerLogin.name]), loadAgentLimitOverrides(db, "builds")]);
  return { total: c.agentBuildSlots, perLogin: c.agentBuildSlotsPerLogin, overrides };
}

/**
 * Asks for a slot for command `n` of agent workspace `workspaceId`, or asks again: one write under the share's domain, so
 * parallel asks never grant past the caps. It drops the waiters that stopped asking and the granted rows no workspace pass gives
 * back (dropOrphanAgentSlots), records the ask (a row it already has
 * keeps its place), grants down the line and returns whether this command holds a slot, or its place.
 */
export async function takeAgentBuildSlot(db: Db, a: { workspaceId: number; n: number; envId: string; login: string }, now: number = Date.now()): Promise<SlotTake> {
  const { total, perLogin, overrides } = await caps(db);
  const own = capOf(a.login, total, perLogin, overrides);
  return await db.write(async () => {
    const at = iso(now);
    await dropStaleAgentWaiters(db, iso(now - WAITER_GONE_MS));
    await dropOrphanAgentSlots(db);
    await askAgentSlot(db, { ...a, at });
    const rows = await loadAgentSlots(db);
    const l = slotLine(rows, total, perLogin, overrides);
    await grantAgentSlots(db, l.grant, at);
    const mine = rows.find((r) => r.workspace_id === a.workspaceId && r.n === a.n);
    if (!mine || mine.state === "granted" || l.grant.includes(mine.id)) return { granted: true as const };
    return { granted: false as const, place: waitOrder(l).indexOf(mine.id) + 1, ownWorkspace: l.blocked.includes(mine.id), inUse: l.inUse, total: l.total, perLogin: own.cap, capBy: own.by, held: l.held, mine: l.held.find(([x]) => key(x) === key(a.login))?.[1] ?? 0 };
  }, { locks: [AGENT_BUILD_SLOTS] });
}

/** 1st, 2nd, 3rd, 4th, ... 11th, 12th, 13th, ... 21st. */
export function ordinal(n: number): string {
  const teen = n % 100 >= 11 && n % 100 <= 13;
  const suffix = teen ? "th" : n % 10 === 1 ? "st" : n % 10 === 2 ? "nd" : n % 10 === 3 ? "rd" : "th";
  return `${n}${suffix}`;
}

/** Where a cap comes from, as the wait and the queue name it. */
const capSourceText = (by: CapSource, login: string): string => (by === "override" ? `an operator's limit for ${login}` : by === "total" ? "agent_build_slots" : "agent_build_slots_per_login");

/** The waiting rows in the order the line shows them: those that can take a slot, next first, then those waiting for their own workspace's other build. */
const waitOrder = (l: { line: number[]; blocked: number[] }): number[] => [...l.line.filter((id) => !l.blocked.includes(id)), ...l.line.filter((id) => l.blocked.includes(id))];

/** The wait of a command that has no slot yet: its place in line (or that it waits for its workspace's other build), the slots in use of the total and who holds them, and the user's cap and its source when the user is at it. */
export function slotWaitText(t: Extract<SlotTake, { granted: false }>, login: string): string {
  const who = t.held.length ? ` (${t.held.map(([l, c]) => `${l} ${c}`).join(", ")})` : "";
  const cap = t.mine >= t.perLogin ? `; ${login} has ${t.mine}, at most ${t.perLogin} at once (${capSourceText(t.capBy, login)})` : "";
  const where = t.ownWorkspace ? "waits for its workspace's other build" : `${ordinal(Math.max(1, t.place))} in line`;
  return `waiting for an agent build slot: ${where}; ${t.inUse} of ${t.total} in use${who}${cap}`;
}

/**
 * Records that command `n` of the workspace still waits (behind its own workspace's other build pod, before it may ask for a
 * slot): a row it has keeps its place or its slot, which the launcher's pass would give back after GRANT_GRACE_MS and the next
 * ask would drop after WAITER_GONE_MS. A waiting row kept so is not granted while its workspace holds a slot (slotLine), so it
 * never holds an unused slot for the whole of the other build. Nothing when it has no row. One write.
 */
export async function keepAgentBuildSlot(db: Db, workspaceId: number, n: number, now: number = Date.now()): Promise<void> {
  await db.write(async () => await touchAgentSlot(db, workspaceId, n, iso(now)), { locks: [AGENT_BUILD_SLOTS] });
}

/** Gives back the slot or the place of command `n` of the workspace (nothing when it has none). One write. */
export async function releaseAgentBuildSlot(db: Db, workspaceId: number, n: number): Promise<void> {
  await db.write(async () => await dropAgentSlot(db, workspaceId, n), { locks: [AGENT_BUILD_SLOTS] });
}

// A pod being deleted is not ended: its command may run on for the termination grace, so its slot stays until the pod is gone
// (then the row has no pod and goes back after GRANT_GRACE_MS) or its phase says it ended.
const ended = (p: KPod): boolean => p.status?.phase === "Succeeded" || p.status?.phase === "Failed";

/**
 * The workspace launcher's pass over environment `envId`'s pods: gives back the granted rows whose build pod ended, and those
 * with no pod whose waiter has not asked for GRANT_GRACE_MS. One write when a row has a granted slot.
 */
export async function syncAgentBuildSlots(db: Db, envId: string, pods: readonly KPod[], now: number = Date.now()): Promise<void> {
  if (!(await loadAgentSlots(db, { envId })).some((r) => r.state === "granted")) return;
  await db.write(async () => {
    const rows = (await loadAgentSlots(db, { envId })).filter((r) => r.state === "granted");
    const gone = rows.filter((r) => {
      // A command may have two pods, its on-node one and a moved one (workspace-move.ts): all of them must have ended.
      const mine = pods.filter((x) => x.metadata.labels?.[BUILD_LABEL] === String(r.workspace_id) && x.metadata.labels?.[BUILD_CALL_LABEL] === String(r.n));
      return mine.length ? mine.every(ended) : Date.parse(r.seen_at) < now - GRANT_GRACE_MS;
    });
    await dropAgentSlotIds(db, gone.map((r) => r.id));
  }, { locks: [AGENT_BUILD_SLOTS] });
}

/** Who uses the agent build share and who waits, as workspace_queue and the dashboard show it. */
export type AgentBuildQueue = {
  slots: { inUse: number; total: number; free: number; perLogin: number };
  /** Per user with a live agent workspace or a build: the live workspaces by state, the builds running and waiting. */
  logins: { login: string; workspaces: { state: string; count: number }[]; running: number; waiting: number }[];
  /** The builds holding a slot, oldest first; `workspace` and `call` (the command's `ws run` number) only for the viewer's own or an operator. */
  running: { login: string; workspace: number | null; call: number | null; since: string }[];
  /** The builds waiting, next first; the ones waiting for their own workspace's other build (`waitsForWorkspace`) come last. */
  line: { place: number; login: string; workspace: number | null; call: number | null; since: string; waitsForWorkspace: boolean }[];
  /** The viewer's own caps: build pods at once and live agent workspaces, and whether each is an operator's limit for the viewer. */
  limits: { builds: number; workspaces: number; buildsOverride: boolean; workspacesOverride: boolean };
};

/**
 * The share's state for `viewer`: other users' workspace ids are left out unless the viewer is an operator. A waiting row whose
 * waiter stopped asking for WAITER_GONE_MS has lost its place (the next ask drops it) and is not shown.
 */
export async function agentBuildQueue(db: Db, viewer: { login: string; operator: boolean }, now: number = Date.now()): Promise<AgentBuildQueue> {
  const [{ total, perLogin, overrides }, all, counts, ws, wsOwn] = await Promise.all([
    caps(db), loadAgentSlots(db), countLiveOwnedWorkspaces(db, AGENT_OWNER_PREFIX), readConfig(db, [SETTINGS.agentWorkspacesPerLogin.name]), loadAgentLimitOverrides(db, "workspaces", viewer.login),
  ]);
  const rows = all.filter((r) => r.state === "granted" || Date.parse(r.seen_at) >= now - WAITER_GONE_MS);
  const l = slotLine(rows, total, perLogin, overrides);
  const builds = capOf(viewer.login, total, perLogin, overrides);
  const workspaces = wsOwn.get(key(viewer.login));
  const shown = (r: AgentSlotRow) => viewer.operator || key(r.login) === key(viewer.login);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const logins = new Map<string, AgentBuildQueue["logins"][number]>();
  const of = (login: string) => {
    let e = logins.get(key(login));
    if (!e) logins.set(key(login), e = { login, workspaces: [], running: 0, waiting: 0 });
    return e;
  };
  for (const c of counts) of(c.owner.slice(AGENT_OWNER_PREFIX.length)).workspaces.push({ state: c.state, count: c.count });
  for (const r of rows) of(r.login)[r.state === "granted" ? "running" : "waiting"]++;
  const granted = rows.filter((r) => r.state === "granted").sort((a, b) => (a.granted_at ?? "").localeCompare(b.granted_at ?? "") || a.id - b.id);
  const inUse = granted.length;
  return {
    slots: { inUse, total: l.total, free: Math.max(0, l.total - inUse), perLogin: l.perLogin },
    logins: [...logins.values()].sort((a, b) => b.running - a.running || b.waiting - a.waiting || a.login.localeCompare(b.login)),
    running: granted.map((r) => ({ login: r.login, workspace: shown(r) ? r.workspace_id : null, call: shown(r) ? r.n : null, since: r.granted_at ?? r.created_at })),
    line: [...l.order.filter((id) => !l.blocked.includes(id)), ...l.blocked].map((id, i) => {
      const r = byId.get(id)!;
      return { place: i + 1, login: r.login, workspace: shown(r) ? r.workspace_id : null, call: shown(r) ? r.n : null, since: r.created_at, waitsForWorkspace: l.blocked.includes(id) };
    }),
    limits: { builds: builds.cap, workspaces: workspaces ?? ws.agentWorkspacesPerLogin, buildsOverride: builds.by === "override", workspacesOverride: workspaces !== undefined },
  };
}

/** The share as text: the slots, the viewer's own limits, each user's workspaces and builds, the builds running and the line. */
export function agentBuildQueueText(q: AgentBuildQueue): string {
  const own = (n: number, what: string, override: boolean) => `${n} ${what}${override ? " (an operator's limit for you)" : ""}`;
  const where = (e: { workspace: number | null; call: number | null }) => (e.workspace !== null ? `, workspace ${e.workspace} command ${e.call}` : "");
  const at = (s: string) => `${s.slice(0, 16).replace("T", " ")} UTC`;
  return [
    `Agent build slots: ${q.slots.inUse} of ${q.slots.total} in use, ${q.slots.free} free; at most ${q.slots.perLogin} per user unless an operator set a limit for that user. They are not reserved: AutoCraft's own builds use the room agents leave.`,
    `Your limits: ${own(q.limits.builds, "build pods at once", q.limits.buildsOverride)}, ${own(q.limits.workspaces, "live workspaces", q.limits.workspacesOverride)}.`,
    ...(q.logins.length ? ["By user:", ...q.logins.map((u) => {
      const ws = u.workspaces.reduce((a, w) => a + w.count, 0);
      const states = u.workspaces.map((w) => `${w.count} ${w.state}`).join(", ");
      return `  ${u.login}: ${ws} live workspace${ws === 1 ? "" : "s"}${states ? ` (${states})` : ""}, ${u.running} build${u.running === 1 ? "" : "s"} running, ${u.waiting} waiting`;
    })] : ["No user has a live agent workspace or a build."]),
    ...(q.running.length ? ["Running:", ...q.running.map((r) => `  ${r.login}${where(r)}, since ${at(r.since)}`)] : []),
    ...(q.line.length ? ["Line (next first):", ...q.line.map((r) => `  ${r.place}. ${r.login}${where(r)}, waiting since ${at(r.since)}${r.waitsForWorkspace ? "; waits for its workspace's other build" : ""}`)] : ["Nobody waits for a slot."]),
  ].join("\n");
}
