// The wait line (scheduler 4): where a waiting task stands in the queue of the resource it waits for, read from the order each
// dispatcher itself uses, so the line cannot disagree with what happens. The Task Runner routing pass (src/runner/core-route.ts
// claimOrder, placeIn), the model call lease (src/remote/queue-view.ts queueViewIn), the build claim (src/build/choose.ts
// byClaimOrder), the workspace launcher (src/build/launch-order.ts launchOrder), the claims waiting for a workspace slot (no
// strict queue: a count, not a place) and the GitHub write budget (the held writes in retry order). Pure: src/sched/wait-read.ts reads the rows.
// The line is never part of the item's state sentence (View.line): that is the status comment's too, which would be edited at
// every move of a queue.
import type { ItemKey } from "../item/contract.ts";
import { itemId } from "../item/contract.ts";
import { t } from "../i18n/index.ts";
import { byClaimOrder } from "../build/choose.ts";
import { launchOrder } from "../build/launch-order.ts";
import type { WaitBuildTask, WaitClaim, WaitPaced } from "../data/sched/index.ts";
import type { RunnerRow } from "../data/runners/types.ts";
import type { QueuedCall, ReadyRunner } from "../remote/queue-view.ts";
import type { Tier } from "../remote/protocol.ts";
import { freeSlotsOf, freshReady, isActive, slotsLimitOf, takesCalls } from "../remote/view.ts";
import { placeIn, type AheadView, type RouteView } from "../runner/core-route.ts";

export const WAIT_RESOURCES = ["runner", "call", "build", "workspace", "github"] as const;
/** The resource a wait line is about: Task Runner routing, the model call lease, build pods, workspace pods and slots, GitHub's write budget. */
export type WaitResource = (typeof WAIT_RESOURCES)[number];

/**
 * What the dispatcher orders the queue by, as data. `route`: the scheduler's score the routing orders by (src/sched/score.ts,
 * absent from a pass that has none), with the claim class (core-route.ts claimClass) and item weight it comes from; `call`: the class the call ranks with (claim-class.ts), `gating` a running step waits
 * on it; `build`: the task's priority; `launch`: a requested workspace, item sessions' first, in request order (state_at, then id), `leased` (with workspace_wait_park on, else null)
 * whether its call is leased, which starts first; `claim`: a freed workspace slot goes to the first item re-checked (repo, then number) that may take it; `github`: the next try.
 */
export type WaitOrder =
  | { kind: "route"; cls: number; weight: number; score?: number }
  | { kind: "call"; cls: number; gating: boolean }
  | { kind: "build"; priority: number | null }
  | { kind: "launch"; leased: boolean | null }
  | { kind: "claim" }
  | { kind: "github"; nextAt: number };

/** The resource's units: how many are in use of how many, or (a budget) how much is left now. */
export type WaitRoom = { busy: number; total: number } | { left: number };

/**
 * One waiting task's record: its `place` (from 1) of `of` in the dispatcher's order, the resource's room, when the next unit frees
 * (`freesAt`, ms; null until scheduler 2's estimates exist), since when it waits (ms) and the order key.
 */
export type WaitRecord = {
  resource: WaitResource; place: number; of: number; room: WaitRoom | null; freesAt: number | null; since: number | null; order: WaitOrder;
  /**
   * A running task's own build task it waits on (its gate's lint, licences or build and test), named by id and step. With `refused`,
   * no environment taking builds would claim it, for that reason (src/build/choose.ts claimRefusal), and `place` is 0: it has none.
   */
  task?: { id: number; step: string }; refused?: string;
};

/** The place of the first entry `mine` picks in `ordered`, the dispatcher's own order: from 1, of all; null when none is the item's. */
export function placeOf<T>(ordered: readonly T[], mine: (x: T) => boolean): { place: number; of: number; at: T } | null {
  const i = ordered.findIndex(mine);
  return i < 0 ? null : { place: i + 1, of: ordered.length, at: ordered[i]! };
}

const msOf = (iso: string | null | undefined): number | null => {
  const ms = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(ms) ? ms : null;
};

const sameItem = (item: ItemKey) => (x: { repo: string; number: number | null }): boolean => x.repo === item.repo && x.number === item.number;

/**
 * Task Runner slots as the routing pass reads them: of the claiming, fresh and ready runners that take calls, their slots within
 * Max calls at once (`total`) and those leased or about to be taken by a bound run (`busy`). Pure.
 */
export function routeRoom(v: RouteView): WaitRoom | null {
  const s = v.snapshot;
  const ready = s.runners.filter((r) => takesCalls(r) && freshReady(s, r, v.now) && isActive(r, v.now));
  if (!ready.length) return null;
  const total = ready.reduce((n, r) => n + slotsLimitOf(r), 0);
  const leased = ready.reduce((n, r) => n + (slotsLimitOf(r) - freeSlotsOf(r)), 0);
  const logins = new Set(ready.map((r) => r.login.toLowerCase()));
  const pending = [...v.pending].reduce((n, [login, k]) => n + (logins.has(login) ? k : 0), 0);
  return { busy: Math.min(total, leased + pending), total };
}

/** A task waiting for a Task Runner: its item's first queued task in the routing pass. `since`: when the item's wait began (ms). */
export function routeRecord(a: AheadView, item: ItemKey, since: number | null): WaitRecord | null {
  const p = placeIn(a, itemId(item));
  return p && { resource: "runner", place: p.place, of: p.of, room: routeRoom(a.view), freesAt: null, since, order: { kind: "route", cls: p.rank, weight: p.weight, ...(p.score !== undefined && { score: p.score }) } };
}

/** The ready runners' slots for a call of `tier`: their slots within Max calls at once, and those not free. Pure. */
export function callRoom(tier: Tier, runners: readonly ReadyRunner[], rows: readonly RunnerRow[]): WaitRoom | null {
  const byToken = new Map(rows.map((r) => [r.tokenId, r]));
  const mine = runners.filter((r) => r.tiers.has(tier) && byToken.has(r.tokenId));
  if (!mine.length) return null;
  const total = mine.reduce((n, r) => n + slotsLimitOf(byToken.get(r.tokenId)!), 0);
  return { busy: Math.max(0, total - mine.reduce((n, r) => n + r.free, 0)), total };
}

/**
 * A running task's queued model call, in the model queue's claim order (queueViewIn): only while the queue itself is why it waits
 * (whyWaiting's "behind" and "busy"); a call held by a pick, a session, a binding or a person's runner has its own reason.
 */
export function callRecord(c: QueuedCall, room: WaitRoom | null, nowMs: number): WaitRecord | null {
  if (c.why.code !== "behind" && c.why.code !== "busy") return null;
  return { resource: "call", place: c.ahead + 1, of: c.of, room, freesAt: null, since: nowMs - c.waitedMs, order: { kind: "call", cls: c.cls, gating: c.gating } };
}

/** The build slots of the environments that take builds: their slots and the tasks they run. */
export type BuildRoom = { slots: number; running: number };

/**
 * An item's first queued build task (its PR's) in the build claim's order (byClaimOrder), against the environments' slots. `tasks`:
 * the queued tasks some environment would take (src/sched/wait-read.ts claimableBuilds), so place and total count only those.
 */
export function buildRecord(tasks: readonly WaitBuildTask[], item: ItemKey, room: BuildRoom | null): WaitRecord | null {
  const p = placeOf([...tasks].sort(byClaimOrder), sameItem(item));
  return p && {
    resource: "build", place: p.place, of: p.of, room: room && { busy: room.running, total: room.slots }, freesAt: null, since: msOf(p.at.queuedAt),
    order: { kind: "build", priority: p.at.priority },
  };
}

/**
 * A running task's own queued build task `task` in the build claim's order among the queued tasks some environment would take
 * (`tasks`, claimableBuilds), or, when no environment takes it, its `refused` reason with no place. Null when the claim's reading
 * does not hold the task (claimed since, or past the candidates the claim reads).
 */
export function buildTaskRecord(tasks: readonly WaitBuildTask[], task: { id: number; step: string; queuedAt: string }, refused: { reason: string; priority: number | null } | null, room: BuildRoom | null): WaitRecord | null {
  const roomOf = room && { busy: room.running, total: room.slots };
  const named = { id: task.id, step: task.step };
  if (refused) {
    return { resource: "build", place: 0, of: tasks.length, room: roomOf, freesAt: null, since: msOf(task.queuedAt), order: { kind: "build", priority: refused.priority }, task: named, refused: refused.reason };
  }
  const p = placeOf([...tasks].sort(byClaimOrder), (x) => x.id === task.id);
  return p && { resource: "build", place: p.place, of: p.of, room: roomOf, freesAt: null, since: msOf(p.at.queuedAt), order: { kind: "build", priority: p.at.priority }, task: named };
}

/** A live workspace row as the launcher orders it; `session`: it is an item session's workspace (src/build/workspaces.ts itemSessionOf). */
export type LaunchRow = { id: number; state: string; stateAt: string; session: boolean };

/**
 * A running task's requested workspace in the launcher's start order (launchOrder) among the requested rows of its environment:
 * item sessions' first, each group in request order (`stateAt`, then id).
 * `bound`: with workspace_wait_park on, each row's bound call state; null while it is off. `room`: the environment's workspace slots
 * and the rows holding a pod.
 */
export function launchRecord(rows: readonly LaunchRow[], workspaceId: number, bound: ((w: LaunchRow) => "queued" | "leased" | null) | null, room: { busy: number; total: number } | null): WaitRecord | null {
  const requested = launchOrder(rows, (w) => w.stateAt, bound, (w) => w.session).filter((w) => w.state === "requested");
  const p = placeOf(requested, (w) => w.id === workspaceId);
  return p && { resource: "workspace", place: p.place, of: p.of, room, freesAt: null, since: msOf(p.at.stateAt), order: { kind: "launch", leased: bound ? bound(p.at) === "leased" : null } };
}

/**
 * An item waiting for a workspace slot at its claim, among the items that do. A freed slot re-checks every waiting item in repo
 * then number order (itemsWaitingOn) and the first that may take it does, a read-only task needing one slot more free than a
 * pushing task: so this is no strict queue, and the line says how many wait (placeText), not a place. `room`: the session pool's
 * slots and their use.
 */
export function claimRecord(claims: readonly WaitClaim[], item: ItemKey, room: { busy: number; total: number } | null): WaitRecord | null {
  const ordered = [...claims].sort((a, b) => (a.repo < b.repo ? -1 : a.repo > b.repo ? 1 : a.number - b.number));
  const p = placeOf(ordered, sameItem(item));
  return p && { resource: "workspace", place: p.place, of: p.of, room, freesAt: null, since: msOf(p.at.since), order: { kind: "claim" } };
}

/**
 * An item's write held by GitHub's write budget `ref` (`budget:<key>`), among the writes the same budget holds in the order they
 * are tried again (the next try, then the oldest effect). `left`: the budget's room now (loadPaceRooms), null when not read.
 */
export function githubRecord(paced: readonly WaitPaced[], item: ItemKey, ref: string, left: number | null): WaitRecord | null {
  const held = paced.filter((p) => p.ref === ref).sort((a, b) => (a.nextAt < b.nextAt ? -1 : a.nextAt > b.nextAt ? 1 : a.id - b.id));
  const p = placeOf(held, sameItem(item));
  return p && {
    resource: "github", place: p.place, of: p.of, room: left === null ? null : { left }, freesAt: null, since: msOf(p.at.createdAt),
    order: { kind: "github", nextAt: msOf(p.at.nextAt) ?? 0 },
  };
}

/** The key of a budget ref (`budget:<identity> on <owner>`) as loadPaceRooms takes it; null for another form. */
export function budgetKey(ref: string): { identity: string; owner: string } | null {
  const m = /^budget:(.+?) on (.+)$/.exec(ref);
  return m ? { identity: m[1]!, owner: m[2] === "all owners" ? "" : m[2]! } : null;
}

// ---- the words ---------------------------------------------------------------------------------------------------------------

/** A wait's length in words: under a minute, minutes, hours and minutes, or days and hours. */
export function waitedText(ms: number): string {
  const min = Math.floor(Math.max(0, ms) / 60_000);
  if (min < 1) return t("under a minute");
  if (min < 120) return t("{n} min", { n: min });
  if (min < 48 * 60) return t("{h} h {m} min", { h: Math.floor(min / 60), m: min % 60 });
  return t("{d} d {h} h", { d: Math.floor(min / 1440), h: Math.floor((min % 1440) / 60) });
}

function whatOf(r: WaitRecord): string {
  switch (r.resource) {
    case "runner": return t("Waiting for a Task Runner");
    case "call": return t("Waiting for a Task Runner to take the call");
    case "build": return r.task ? t("Waiting on build task {id} ({step})", { id: r.task.id, step: r.task.step }) : t("Waiting for a build pod");
    case "workspace": return r.order.kind === "launch" ? t("Waiting for a workspace pod to start") : t("Waiting for a workspace slot");
    case "github": return t("Waiting for GitHub's write budget");
  }
}

function placeText(r: WaitRecord): string {
  if (r.of <= 1) return t("the only one waiting");
  if (r.order.kind === "claim") return t("{of} waiting for a slot", { of: r.of });
  return r.place === 1 ? t("next of {of}", { of: r.of }) : t("#{place} of {of}", { place: r.place, of: r.of });
}

function roomText(room: WaitRoom | null): string | null {
  if (!room) return null;
  if ("left" in room) return room.left > 0 ? t("room for {n} more writes now", { n: room.left }) : t("no room left in the budget now");
  if (room.total <= 0) return t("none open");
  return room.busy >= room.total ? t("all {total} busy", { total: room.total }) : t("{busy} of {total} busy", { busy: room.busy, total: room.total });
}

const hhmm = (ms: number): string => new Date(ms).toISOString().slice(11, 16);

const ROUTE_CLASS = (cls: number): string => {
  switch (cls) {
    case 0: return t("merge path");
    case 1: return t("automatic merge path");
    case 2: return t("people's work");
    default: return t("automatic work");
  }
};

/** A score as the line shows it: three significant digits, so it reads the same between two passes of the same order. */
const scoreText = (s: number): string => (s >= 1000 ? String(Math.round(s)) : Number(s.toPrecision(3)).toString());

function orderParts(o: WaitOrder): string[] {
  switch (o.kind) {
    case "route": return [ROUTE_CLASS(o.cls), ...(o.score !== undefined ? [t("score {n}", { n: scoreText(o.score) })] : []), t("weight {w}", { w: o.weight })];
    case "call": return [o.gating ? t("a running step waits on it") : t("class {n}", { n: o.cls })];
    case "build": return o.priority === null ? [] : [t("priority {n}", { n: o.priority })];
    case "launch": return [t("item sessions' workspaces start first"), o.leased === null ? t("oldest request first within each group") : o.leased ? t("its call is leased, which starts first within its group") : t("workspaces whose call is leased start first within each group")];
    case "claim": return [t("a freed slot goes to the first item re-checked that may take it")];
    case "github": return [t("next try at {time} UTC", { time: hhmm(o.nextAt) })];
  }
}

/**
 * The record in words: `text` for every reader ("Waiting for a build pod: #7 of 31, all 80 busy."), and `order` the order key for
 * staff ("Order: priority -5, waited 40 min."). The next unit's time is said only once the record has one.
 */
export function waitLineText(r: WaitRecord, nowMs: number): { text: string; order: string } {
  if (r.refused !== undefined) {
    const queued = r.since !== null ? t(", queued {d}", { d: waitedText(nowMs - r.since) }) : "";
    const parts = orderParts(r.order);
    return { text: t("{what}{queued}: no build environment takes it: {reason}.", { what: whatOf(r), queued, reason: r.refused }), order: parts.length ? t("Order: {parts}.", { parts: parts.join(", ") }) : "" };
  }
  const details = [placeText(r), roomText(r.room), r.freesAt !== null ? t("the next frees in about {n} min", { n: Math.max(1, Math.round((r.freesAt - nowMs) / 60_000)) }) : null]
    .filter((x): x is string => x !== null);
  const parts = [...orderParts(r.order), ...(r.since !== null ? [t("waited {d}", { d: waitedText(nowMs - r.since) })] : [])];
  return { text: t("{what}: {details}.", { what: whatOf(r), details: details.join(", ") }), order: t("Order: {parts}.", { parts: parts.join(", ") }) };
}

/**
 * What a running task's open run does when no queue holds it: its gate's build task runs (`build`), its gate's build task is queued
 * but the build queue's reading gave no place for it (`build-queued`), a Task Runner runs its model call
 * (`call`, `since` when it was leased), its own model call bound to no workspace waits to be leased (`call-queued`), or nothing live (`none`, `since` when the run was claimed): no model call, build task or
 * workspace start, which is a run that does not move unless its job is busy outside them.
 */
export type RunNow =
  | { kind: "build"; id: number; step: string; since: number }
  | { kind: "build-queued"; id: number; step: string; since: number }
  | { kind: "call"; since: number | null }
  | { kind: "call-queued"; since: number }
  | { kind: "none"; since: number };

/** The run's activity in words, as waitLineText gives a record's: `order` is empty, since nothing is ordered. */
export function runNowText(a: RunNow, nowMs: number): { text: string; order: string } {
  switch (a.kind) {
    case "build": return { text: t("Its build task {id} ({step}) runs, for {d}.", { id: a.id, step: a.step, d: waitedText(nowMs - a.since) }), order: "" };
    case "build-queued": return { text: t("Its build task {id} ({step}) is queued for a build environment, for {d}; its place in the queue could not be read.", { id: a.id, step: a.step, d: waitedText(nowMs - a.since) }), order: "" };
    case "call": return { text: a.since === null ? t("A Task Runner runs its model call.") : t("A Task Runner runs its model call, for {d}.", { d: waitedText(nowMs - a.since) }), order: "" };
    case "call-queued": return { text: t("Its model call waits for a Task Runner to take it, for {d}.", { d: waitedText(nowMs - a.since) }), order: "" };
    case "none": return { text: t("Nothing runs for it now: no model call, build task or workspace start is live; the run was claimed {d} ago.", { d: waitedText(nowMs - a.since) }), order: "" };
  }
}
