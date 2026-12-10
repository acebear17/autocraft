// The repo-wide part of an item facts load (src/item/facts.ts gather): tracked repos, repo rows, settings, trips, limits, the
// installed app and the day's merges, kept per handle and checked on every load in the one statement that also reads whatever
// changed (src/data/item/facts-context.ts). A part is kept with the change counters (src/db/live.ts) of the topics its table's
// writes move, read in the same snapshot as its rows; equal counters mean no write to the table committed since. Inside a write
// transaction every part is read and nothing is kept: on Postgres the counters move only at commit, so they cannot show the
// transaction's own writes.
//
// What no topic covers in full (a runner's heartbeat, an environment's last contact, workspace call times, the live item
// sessions the workspace pool counts) is kept for a short time instead (`kept`): it is read again when its topics' counters
// moved, when KEEP_MS passed, or when the caller's clock is KEEP_MS from the one it was read for, as the runner snapshot's cache
// does (src/data/runners/snapshot-cache.ts). Inside any transaction, a read one too, it is read afresh, unless the caller hands
// in what it read before the transaction (src/item/facts.ts FactsDeps.kept: a step's reduce takes the routing view, environments
// and pool its preload read, except where a run's end frees a slot, src/runner/core-steps.ts finish). A session that ends or
// goes live can so be seen up to KEEP_MS late outside one; a claim of a slot checks again inside its write.
import type { Db } from "../db/index.ts";
import { CONTEXT_PARTS, readFactsContext, type ColumnRead, type ContextPart, type PartRead } from "../data/item/index.ts";
import { configOf, stageLimitsOf, trackedReposOf, tripsOf, type Config, type LimitRow, type StageDefaults, type TrackedRepo, type TripRow } from "../data/control/index.ts";
import { countMerges } from "../data/merge/index.ts";
import { onSnapshotDrop, routeColumns } from "../data/runners/index.ts";
import { envsColumns, envsOf, POD_STATES, type WorkspaceStateName } from "../data/build/index.ts";
import type { ExtraRead } from "../data/item/index.ts";
import { routeNeeds, routeViewFrom } from "../runner/core-route.ts";
import { outsideJob } from "../runner/job-scope.ts";
import { slotUseColumns, type slotUseOf } from "../data/task/index.ts";

const SLOT_USE_NAMES = ["workspaces", "runs", "sessions", "runTasks"] as const;

/**
 * The workspace states that hold a slot of the session environment (src/item/facts.ts workspacePool): requested ones too, which
 * start as soon as they can. A ready one holds it only while it runs or is about to run something (src/build/workspace-idle.ts):
 * the launcher parks an idle one when another waits for its slot. A parked one holds it only while the launcher is about to resume
 * it (resumingParked).
 */
export const SLOT_STATES: WorkspaceStateName[] = ["requested", ...POD_STATES];

/** The workspace states workspacePool reads: SLOT_STATES and the parked ones, of which it counts those about to resume. */
export const POOL_STATES: WorkspaceStateName[] = [...SLOT_STATES, "parked"];

/** The rows of slotUseColumns(db, POOL_STATES) read in another statement (the facts context's), for workspacePool. */
export type SlotUseRows = Parameters<typeof slotUseOf>[0];

/** The topics whose counters move with each part's table (the tables' trigger sources, src/data/<module>/triggers.ts). */
const PART_TOPICS: Record<ContextPart, readonly string[]> = {
  tracked: ["repos"],
  repos: ["repos"],
  // The build switches move `build-features` (src/db/live.ts settingsTopicKeys).
  settings: ["settings", "build-features"],
  trips: ["limits"],
  limits: ["limits"],
  app: ["plan-inputs"],
  merged: ["queue"],
};

/** How long a `kept` read is used: the runner snapshot cache's window. */
export const KEEP_MS = 2_000;

/** The kept reads and the topics whose counters each is checked against. */
export const KEPT_TOPICS = {
  route: ["remote-room", "remote-queue", "remote-calls", "core", "settings", "prompts"],
  envs: ["envs", "tasks"],
  pool: ["envs", "tasks", "workspaces", "core", "remote-queue"],
} as const satisfies Record<string, readonly string[]>;
export type KeptRead = keyof typeof KEPT_TOPICS;

const ALL_TOPICS = [...new Set([...Object.values(PART_TOPICS).flat(), ...Object.values(KEPT_TOPICS).flat()])].sort();

type Part = { seqs: Record<string, number>; rows: Record<string, unknown>[]; since?: string };
type Kept = { at: number; nowMs: number; seqs: Record<string, number>; value: Promise<unknown> };
type State = { parts: Partial<Record<ContextPart, Part>>; kept: Map<KeptRead, Kept>; drops: number };

const states = new WeakMap<Db, State>();
const stateOf = (db: Db): State => states.get(db) ?? states.set(db, { parts: {}, kept: new Map(), drops: 0 }).get(db)!;

const rowsOf = <T>(part: Part | undefined): T[] => (part?.rows ?? []) as T[];

// A runner status, cool-off, pick, lease or setting changed in this process, which drops the runner snapshot: the routing view,
// built from it, is read again. A drop is counted too: a route view read in a statement that was running then is not kept.
onSnapshotDrop((db) => {
  const st = states.get(db);
  if (!st) return;
  st.kept.delete("route");
  st.drops++;
});

/** Repo row columns the facts read. */
export type ContextRepo = { name: string; default_branch: string | null; visibility: string | null };

export type FactsContext = {
  /** Every tracked repo, by name. */
  tracked: Map<string, TrackedRepo>;
  /** Every mirrored repo, tracked or not, by name; inside a write transaction, only those `named` names. */
  repos: Map<string, ContextRepo>;
  /**
   * The settings stored under the keys `named` names (all, without it), less the bookkeeping ones, which facts never read:
   * those src/db/live.ts shownSettings leaves out, BOOKKEEPING_SETTINGS and whole key families (`leader:%`, `pipeline_fp:%` and
   * the like).
   */
  config: Config;
  settings: ReadonlyMap<string, string | null>;
  trips: Map<string, TripRow>;
  limits: Map<string, LimitRow>;
  /** The installed GitHub App's slug. */
  appSlug: string | null;
  /** The merges since the day start the caller's `mergedSince` gave, or null when it gave none. */
  merged: number | null;
  /** The counters of every topic, read with the parts. */
  seqs: Readonly<Record<string, number>>;
  /** Read inside a write transaction: nothing of this load is kept. */
  inWrite: boolean;
  /** The kept reads this load's statement read (`fold`), for keptRead to give at the clock they were read for. */
  folded: Partial<Record<KeptRead, { nowMs: number; value: Promise<unknown> }>>;
  /** The workspace slot use rows this load's statement read (`fold.pool`), for the pool's kept read; null when not read. */
  slotUse: SlotUseRows | null;
  /** The values of the columns the caller had the statement carry (`carry`), by name. */
  carried: Record<string, unknown>;
};

/**
 * Kept reads a facts load reads in its context statement: `route` (loadRouteView) and `envs` (the enabled environments), at
 * `nowMs`, and the rows of `pool` (the workspace slot use, which workspacePool maps with the environments the load uses). Each is
 * read only when keptRead would read it: what is kept for it is older than KEEP_MS, or a counter of its topics moved; those
 * `fresh` names are read always.
 */
export type ContextFold = { nowMs: number; route: boolean; envs: boolean; pool: boolean; /** Read whatever is kept for them. */ fresh?: readonly KeptRead[] };

/**
 * The context of one facts load: one statement, which reads the parts whose topics moved since they were kept (all of them the
 * first time, and inside a write transaction). `mergedSince` gives the day start the merges are counted from under the limits, or
 * null when nothing limits merges; when the limits read differ from those it was first given, the count takes a statement more.
 * `named`: the repos and setting keys the caller reads. Inside a write transaction, where nothing is kept, only their rows of
 * those two parts are read.
 */
export async function loadFactsContext(db: Db, o: { limitDefaults: StageDefaults; mergedSince: (limits: Map<string, LimitRow>) => string | null; named?: { repos: readonly string[]; settings: readonly string[] }; fold?: ContextFold; carry?: Readonly<Record<string, ColumnRead>> }): Promise<FactsContext> {
  const st = stateOf(db), inWrite = db.inTransaction("write");
  // The limits kept only guess the day start: the count is checked against the limits read.
  const guess = o.mergedSince(stageLimitsOf(rowsOf(st.parts.limits), o.limitDefaults));
  const reused = new Map<ContextPart, Part>();
  const reads: PartRead[] = CONTEXT_PARTS.flatMap((part): PartRead[] => {
    if (part === "merged" && guess === null) return [];
    const topics = PART_TOPICS[part], kept = inWrite ? undefined : st.parts[part];
    const since = part === "merged" ? guess! : undefined;
    if (kept && (part !== "merged" || kept.since === since)) reused.set(part, kept);
    const names = !inWrite ? undefined : part === "repos" ? o.named?.repos : part === "settings" ? o.named?.settings : undefined;
    return [{ part, topics, ...(reused.has(part) ? { unless: kept!.seqs } : {}), ...(since !== undefined ? { since } : {}), ...(names ? { names } : {}) }];
  });
  // Kept reads are neither used nor kept inside any transaction (keptRead).
  const inTx = db.inTransaction(), drops = st.drops;
  const folds = o.fold ? await foldReads(db, st, inTx, o.fold) : [];
  const { seqs, rows, extra, carried } = await readFactsContext(db, reads, ALL_TOPICS, folds.flatMap((f) => f.extra), o.carry);
  const folded: FactsContext["folded"] = {};
  let slotUse: SlotUseRows | null = null;
  if (o.fold?.pool) {
    const r = Object.fromEntries(SLOT_USE_NAMES.map((n) => [n, extra[`pool_${n}`] ?? null])) as SlotUseRows;
    if (r.workspaces !== null) slotUse = r;
  }
  for (const f of folds) {
    // A kept value is shared by every job of the process: decoded as no job's, as keptRead loads it.
    const value = inTx ? f.decode(extra) : outsideJob(() => f.decode(extra));
    if (!value) continue;
    folded[f.what] = { nowMs: o.fold!.nowMs, value };
    // The read may never be awaited (keptRead is not reached when the load returns early or another read of its wave fails): its
    // failure is then handled here, and keptRead's callers still see it.
    void value.catch(() => undefined);
    // The route view is not kept when the runner snapshot dropped while the statement ran: what it read is older than the drop.
    if (!inTx && !(f.what === "route" && st.drops !== drops)) keep(st, f.what, o.fold!.nowMs, seqs, value);
  }
  const parts: Partial<Record<ContextPart, Part>> = {};
  for (const r of reads) {
    const read = rows[r.part];
    const part = read ? { seqs: pick(seqs, r.topics), rows: read, ...(r.since !== undefined ? { since: r.since } : {}) } : reused.get(r.part)!;
    parts[r.part] = part;
    if (read && !inWrite) st.parts[r.part] = part;
  }
  const limits = stageLimitsOf(rowsOf(parts.limits), o.limitDefaults);
  const since = o.mergedSince(limits);
  const merged = since === null ? null : since === guess ? Number(rowsOf<{ n: unknown }>(parts.merged)[0]?.n ?? 0) : await countMerges(db, { since });
  // The kept rows hold every key: cut to the named ones, so a key left out of them reads unset in and outside a write alike.
  const keys = o.named && new Set(o.named.settings);
  const settings = new Map(rowsOf<{ key: string; value: string | null }>(parts.settings).flatMap((r) => (!keys || keys.has(r.key) ? [[r.key, r.value] as const] : [])));
  return {
    tracked: trackedReposOf(rowsOf(parts.tracked)),
    repos: new Map(rowsOf<ContextRepo>(parts.repos).map((r) => [r.name, r])),
    config: configOf(settings), settings,
    trips: tripsOf(rowsOf(parts.trips)),
    limits,
    appSlug: rowsOf<{ slug: string | null }>(parts.app)[0]?.slug ?? null,
    merged, seqs, inWrite, folded, slotUse, carried,
  };
}

type Fold = { what: KeptRead; extra: ExtraRead[]; decode: (rows: Record<string, Record<string, unknown>[] | null>) => Promise<unknown> | null };

/**
 * The kept reads of `fold` keptRead would read now, as extra columns of the context statement: read always when nothing kept is
 * within KEEP_MS (inside any transaction too, where nothing kept is used), else only when a counter of the read's topics moved.
 * Each decodes to null when its columns were not read.
 */
async function foldReads(db: Db, st: State, inTx: boolean, fold: ContextFold): Promise<Fold[]> {
  const wall = Date.now(), out: Fold[] = [];
  const unlessOf = (what: KeptRead): Record<string, number> | undefined => {
    const k = inTx || fold.fresh?.includes(what) ? undefined : st.kept.get(what);
    return k && wall - k.at < KEEP_MS && Math.abs(fold.nowMs - k.nowMs) < KEEP_MS ? k.seqs : undefined;
  };
  const extraOf = (what: KeptRead, cols: Record<string, ExtraRead["col"]>): ExtraRead[] => {
    const unless = unlessOf(what);
    return Object.entries(cols).map(([name, col]) => ({ name: `${what}_${name}`, col, topics: KEPT_TOPICS[what], ...(unless ? { unless } : {}) }));
  };
  const colsOf = (what: KeptRead, names: readonly string[], all: Record<string, Record<string, unknown>[] | null>) =>
    Object.fromEntries(names.map((n) => [n, all[`${what}_${n}`] ?? null]));
  if (fold.route) {
    const needs = await routeNeeds(db, fold.nowMs), cols = routeColumns(db, fold.nowMs, needs), names = Object.keys(cols);
    out.push({ what: "route", extra: extraOf("route", cols), decode: (all) => {
      const rows = colsOf("route", names, all);
      return rows.creds === null ? null : routeViewFrom(db, fold.nowMs, needs, rows);
    } });
  }
  if (fold.pool) out.push({ what: "pool", extra: extraOf("pool", slotUseColumns(db, POOL_STATES)), decode: () => null });
  if (fold.envs) {
    const cols = envsColumns(db, { enabled: true });
    out.push({ what: "envs", extra: extraOf("envs", cols), decode: (all) => {
      const rows = colsOf("envs", Object.keys(cols), all);
      return rows.envs === null ? null : Promise.resolve(envsOf(rows.envs, rows.running ?? [], rows.logSteps ?? [], fold.nowMs));
    } });
  }
  return out;
}

/** Keeps `value` as the kept read `what` for the clock `nowMs`, at the counters `seqs`; a failed read is not kept. */
function keep(st: State, what: KeptRead, nowMs: number, seqs: Readonly<Record<string, number>>, value: Promise<unknown>): void {
  const entry: Kept = { at: Date.now(), nowMs, seqs: pick(seqs, KEPT_TOPICS[what]), value };
  st.kept.set(what, entry);
  void value.catch(() => { if (st.kept.get(what) === entry) st.kept.delete(what); });
}

/**
 * What `ctx`'s statement read for `what` at the clock `nowMs` (ContextFold); else `load()`, or what it gave within KEEP_MS before for
 * a clock within KEEP_MS of `nowMs`, while the counters `ctx` read for its topics are the ones it was read at. A failed read is not
 * kept. Inside a transaction, a read one too, it reads and keeps nothing: a transaction that waited for a read queued behind its
 * own connection would never end.
 */
export function keptRead<T>(db: Db, ctx: FactsContext, what: KeptRead, nowMs: number, load: () => Promise<T>): Promise<T> {
  const folded = ctx.folded[what];
  if (folded && folded.nowMs === nowMs) return folded.value as Promise<T>;
  if (db.inTransaction()) return load();
  const st = stateOf(db), topics = KEPT_TOPICS[what], wall = Date.now();
  const k = st.kept.get(what);
  if (k && wall - k.at < KEEP_MS && Math.abs(nowMs - k.nowMs) < KEEP_MS && topics.every((t) => k.seqs[t] === ctx.seqs[t])) return k.value as Promise<T>;
  // Shared by every job of the process: read as no job's (src/runner/job-scope.ts).
  const value = outsideJob(load);
  keep(st, what, nowMs, ctx.seqs, value);
  return value;
}

const pick = (seqs: Readonly<Record<string, number>>, topics: readonly string[]): Record<string, number> => Object.fromEntries(topics.map((t) => [t, seqs[t] ?? 0]));
