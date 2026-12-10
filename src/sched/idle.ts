// Idle-while-waiting and held-but-idle, per resource (scheduler plan, section 6): measurement only, no dispatcher reads it.
//
// Idle-while-waiting: a resource has free units while a request has waited over IDLE_WAIT_MS whose only unmet need is that
// resource and that the resource's own dispatch rules would serve now. Each such request carries, in words, what kept it from the
// free unit; a request that also waits on something else (a CI gate read, a person, another resource) is not counted. A request a
// dispatch rule keeps from the free units (no free Task Runner takes the repo, the job processes' cap) is kept apart (`kept`): the
// rule works as set, and no health check warns on it. Held-but-idle: units taken but not used: a workspace ready with no call past
// the wait-park grace, a build pod none of whose containers has started HELD_POD_MS after its create, a call bound to one person's
// Task Runner and not leased for HELD_ROUTE_MS.
//
// The runner leader reads it with the `scale` mark (src/runner/scale.ts, src/sched/idle-read.ts); the `scale-idle` health check
// warns when a resource has had idle-while-waiting at every reading for IDLE_WARN_MS. Pure: the reads are idle-read.ts's.
import { POD_STATES } from "../data/build/types.ts";
import type { IdleWorkspace } from "../data/sched/index.ts";

export const IDLE_WAIT_MS = 60_000;
export const IDLE_WARN_MS = 5 * 60_000;
export const HELD_POD_MS = 5 * 60_000;
export const HELD_ROUTE_MS = 2 * 60_000;

export const RESOURCES = ["inference", "workspace", "build", "admission", "github"] as const;
export type Resource = (typeof RESOURCES)[number];

const NAMES: Record<Resource, string> = {
  inference: "Task Runner slots", workspace: "workspace pool", build: "build pods", admission: "task admission", github: "GitHub write budget",
};

/** One waiting request: how long it has waited, and the rule that keeps it from a free unit; null when it waits on something else too. */
export type IdleRequest = { waitedMs: number; rule: string | null };

export type IdleEntry = {
  /** Free units now. */
  free: number;
  /** Requests waiting over IDLE_WAIT_MS on this resource alone while `free` > 0, and the longest wait among them (ms). */
  waiting: number;
  oldestMs: number | null;
  /** The rules that kept them from the free units, most requests first (at most RULES_KEPT). */
  rules: { rule: string; n: number }[];
  /** Since when `waiting` has been above 0 at every reading; null while it is 0. */
  since: string | null;
};

export type HeldEntry = { n: number; oldestMs: number | null; what: string };

export type IdleReading = {
  /** When it was read (ISO). */
  at: string;
  idle: Partial<Record<Resource, IdleEntry>>;
  /** Requests waiting over IDLE_WAIT_MS while free units exist that a dispatch rule keeps from them; `since` stays null. Only resources with some. */
  kept?: Partial<Record<Resource, IdleEntry>>;
  /** Only the resources with units held idle. */
  held: Partial<Record<Resource, HeldEntry>>;
  /**
   * Claims waiting over IDLE_WAIT_MS for a workspace slot while Task Runner slots are free: the task needs both, and takes the
   * workspace first (scheduler plan PR 8). Not idle-while-waiting: the pool has no free slot.
   */
  order?: { waiting: number; oldestMs: number; rule: string };
  /** A part that could not be read, by resource; the others are still read. */
  errors?: Partial<Record<Resource, string>>;
};

const RULES_KEPT = 3;

/** The entry of `free` units and `requests` (since left null: withSince sets it on idle entries). */
export function entryOf(free: number, requests: readonly IdleRequest[]): IdleEntry {
  const out: IdleEntry = { free: Math.max(0, free), waiting: 0, oldestMs: null, rules: [], since: null };
  if (out.free <= 0) return out;
  const rules = new Map<string, number>();
  for (const r of requests) {
    if (r.rule === null || r.waitedMs <= IDLE_WAIT_MS) continue;
    out.waiting++;
    out.oldestMs = Math.max(out.oldestMs ?? 0, r.waitedMs);
    rules.set(r.rule, (rules.get(r.rule) ?? 0) + 1);
  }
  out.rules = [...rules].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, RULES_KEPT).map(([rule, n]) => ({ rule, n }));
  return out;
}

/** Held units of `ages` (ms since each was taken or last used) past `afterMs`; null when none. */
export function heldOf(ages: readonly number[], afterMs: number, what: string): HeldEntry | null {
  const past = ages.filter((a) => a > afterMs);
  return past.length ? { n: past.length, oldestMs: Math.max(...past), what } : null;
}

/** The reading with each entry's `since` carried from the reading before (`prev`), or set to `at` where waiting starts. */
export function withSince(r: IdleReading, prev: IdleReading | null | undefined, at: string): IdleReading {
  for (const k of RESOURCES) {
    const e = r.idle[k];
    if (e) e.since = e.waiting > 0 ? prev?.idle?.[k]?.since ?? at : null;
  }
  return r;
}

/** The resources whose idle-while-waiting has lasted IDLE_WARN_MS, the longest first. */
export function idleWarnings(r: IdleReading | null | undefined, nowMs: number): { resource: Resource; entry: IdleEntry }[] {
  if (!r) return [];
  return RESOURCES.flatMap((k) => {
    const e = r.idle?.[k];
    return e?.since && nowMs - Date.parse(e.since) >= IDLE_WARN_MS ? [{ resource: k, entry: e }] : [];
  }).sort((a, b) => Date.parse(a.entry.since!) - Date.parse(b.entry.since!));
}

const ago = (ms: number): string => (ms < 90_000 ? `${Math.round(ms / 1000)} s` : ms < 90 * 60_000 ? `${Math.round(ms / 60_000)} min` : `${(ms / 3_600_000).toFixed(1)} h`);

/** One resource's idle-while-waiting in words: "workspace pool: 3 free, 2 waiting (longest 4 min): <rule> (2)". */
export function entryText(k: Resource, e: IdleEntry): string {
  const rules = e.rules.map((r) => `${r.rule}${e.rules.length > 1 || r.n > 1 ? ` (${r.n})` : ""}`).join("; ");
  return `${NAMES[k]}: ${e.free} free, ${e.waiting} waiting${e.oldestMs !== null ? ` (longest ${ago(e.oldestMs)})` : ""}${rules ? `: ${rules}` : ""}`;
}

/** The reading in one line for operators: the resources idle while work waits, the work rules keep from free units, then the units held idle. */
export function idleText(r: IdleReading): string {
  const idle = RESOURCES.flatMap((k) => (r.idle[k]?.waiting ? [entryText(k, r.idle[k]!)] : []));
  const kept = RESOURCES.flatMap((k) => (r.kept?.[k]?.waiting ? [entryText(k, r.kept[k]!)] : []));
  const held = RESOURCES.flatMap((k) => {
    const h = r.held[k];
    return h ? [`${NAMES[k]}: ${h.n} ${h.what}${h.oldestMs !== null ? ` (longest ${ago(h.oldestMs)})` : ""}`] : [];
  });
  const parts = [idle.length ? `idle while work waits: ${idle.join("; ")}` : "no free capacity idle while work waits"];
  if (kept.length) parts.push(`kept from free units by a rule: ${kept.join("; ")}`);
  if (r.order) parts.push(`${r.order.waiting} ${r.order.rule} (longest ${ago(r.order.oldestMs)})`);
  if (held.length) parts.push(`held idle: ${held.join("; ")}`);
  const errors = Object.entries(r.errors ?? {});
  if (errors.length) parts.push(`not read: ${errors.map(([k, e]) => `${NAMES[k as Resource]} (${e})`).join(", ")}`);
  return parts.join("; ");
}

// ---- the workspace pool ------------------------------------------------------------------------------------------------------

/** The workspace states that hold a slot as a claim counts them (src/item/facts.ts SLOT_STATES): requested ones too. */
const CLAIM_STATES = ["requested", ...POD_STATES];

/** A workspace row with whether it is an item session's (owner `item session <id>`, src/build/workspaces.ts itemSessionOf). */
export type PoolWorkspace = IdleWorkspace & { session?: boolean };

/** A workspace environment as the check reads it: its slots, and its pod launcher's health text while that is not ok. */
export type WorkspaceEnv = { id: string; enabled: boolean; slots: number; health: string | null };

/**
 * The workspace pool's requests, each against the free slots of its own pool: a requested workspace against its environment's
 * slots less its starting, seeding and ready ones (the launcher's count), unless it still waits for its CI gate read; a claim
 * that found no slot (an item waiting on `pod` workspace:<repo>) against the session environment's slots less its requested,
 * starting, seeding and ready ones (the claim's count, which also holds the parked workspaces the launcher is about to resume).
 * `claimActive`: the claim's own count with the runs it holds slots for and those parked workspaces (src/item/facts.ts
 * workspacePool), when read. `promised`: the slots of the session environment promised to claimed runs whose workspace
 * is not requested yet (src/build/slot-promises.ts promisedSlots), when read; while they and the item sessions' requested workspaces
 * fill the free slots, the launcher keeps every other requested workspace waiting, so those are `kept`, not idle.
 */
export function workspaceEntry(o: {
  nowMs: number; envs: readonly WorkspaceEnv[]; rows: readonly PoolWorkspace[]; session: string | null;
  claims: readonly { since: string }[]; claimActive?: number | null; promised?: number | null;
}): { idle: IdleEntry; kept: IdleEntry } {
  const live = (envId: string, states: readonly string[]): number => o.rows.filter((w) => w.envId === envId && states.includes(w.state)).length;
  let free = 0;
  const requests: IdleRequest[] = [], kept: IdleRequest[] = [];
  for (const env of o.envs) {
    if (!env.enabled || env.slots <= 0) continue;
    const room = env.slots - live(env.id, POD_STATES);
    if (room <= 0) continue;
    free += room;
    const why = env.health ? `pod launcher: ${env.health.slice(0, 100)}` : "requested and not started by the launcher";
    // The session environment's launcher starts a workspace that is not an item session's only while the slots in use, the slots
    // promised to claimed runs and the item sessions' workspaces it leaves waiting stay below the slots (src/build/workspace-launch.ts).
    const held = env.id === o.session && o.promised !== undefined && o.promised !== null
      ? o.promised + o.rows.filter((w) => w.envId === env.id && w.state === "requested" && w.session).length : 0;
    const keeps = held >= room;
    for (const w of o.rows) {
      if (w.envId !== env.id || w.state !== "requested") continue;
      if (keeps && !w.session && !w.unprepared && !env.health) kept.push({ waitedMs: o.nowMs - Date.parse(w.stateAt), rule: "the launcher keeps the free slots for runs claimed without a workspace yet" });
      else requests.push({ waitedMs: o.nowMs - Date.parse(w.stateAt), rule: w.unprepared ? null : why });
    }
  }
  const session = o.envs.find((e) => e.id === o.session && e.enabled);
  if (session && session.slots - live(session.id, CLAIM_STATES) > 0) {
    // Runs claimed without a workspace yet, and parked workspaces about to resume (not among the rows counted above), hold a slot by
    // the claim's rule; past them, the claim missed a slot that freed.
    const counted = o.claimActive !== undefined && o.claimActive !== null && o.claimActive >= session.slots;
    for (const c of o.claims) {
      (counted ? kept : requests).push({ waitedMs: o.nowMs - Date.parse(c.since), rule: counted ? "the claim counts runs claimed without a workspace yet, and parked workspaces the launcher is about to resume, as holding slots" : "the claim found no slot and was not re-checked when one freed" });
    }
  }
  return { idle: entryOf(free, requests), kept: entryOf(free, kept) };
}

/** Ready workspaces whose session has made no call for `graceMs` and whose bound call (if any) no Task Runner holds. */
export function heldWorkspaces(rows: readonly IdleWorkspace[], nowMs: number, graceMs: number): HeldEntry | null {
  const ages = rows.filter((w) => w.state === "ready" && w.callState !== "leased")
    .map((w) => nowMs - Math.max(Date.parse(w.stateAt), w.lastCallAt ? Date.parse(w.lastCallAt) : 0));
  return heldOf(ages, graceMs, "ready with no call past the grace");
}
