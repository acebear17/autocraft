// The reducer's rounds (design R2, R3): up to ROUND_SIZE items at a time, one facts load for all of them, each item's step
// decided in memory on that load, and one write for every item whose step writes. The write opens with one locking read of
// all the items' rows (lockItemRowsApplied); an item whose row version, live tasks or open question changed since the load is
// left out of the write and taken again by the next round, on a new load. The steps' writes are compare-and-sets, guarded
// moves and appends, which the write sends together with its COMMIT on Postgres (WriteOptions.pipeline); it takes only those
// rows' locks, no writer lock and no item domain lock. A step that needs a read its load did not make, or a write of another
// kind, takes its own locked step (src/item/reduce.ts step), as does an item still left after ROUNDS rounds.
import type { Db } from "../db/index.ts";
import { itemId, type EventKind, type ItemEvent, type ItemKey } from "./contract.ts";
import { liveSignature, type LockedRow } from "../data/item/index.ts";
import { sensitiveDue, type Preload } from "./facts.ts";
import type { Facts } from "./contract.ts";
import { AHEAD_KEEP_MS } from "../runner/core-route.ts";
import { noteStep, underEmitter } from "./step-stats.ts";
import type { Reduced } from "./contract.ts";
import { eventKeyOf } from "./events.ts";
import { isConflict } from "../db/errors.ts";
import { depsOf, REVIEW_IDS, step, type Probe, type ReduceDeps } from "./reduce.ts";

/** Items one round loads and writes together. */
export const ROUND_SIZE = 100;

let sizeForTests: number | null = null;
/** Tests only: rounds of `n` items (null: ROUND_SIZE). */
export function useRoundSize(n: number | null): void {
  sizeForTests = n;
}
/** Items per round: ROUND_SIZE, or what a test set (useRoundSize). */
export const roundSize = (): number => sizeForTests ?? ROUND_SIZE;

/** Rounds an item is taken again in after its row changed under the round's load, before it takes its own step. */
export const ROUNDS = 3;

/**
 * The kinds of item event a page of events applies together (reduceBatch): those a mirror page carries. An item with an event of
 * another kind (a person's message, a run's end, the merge train) takes a step per event (src/item/events.ts).
 */
export const FOLDS: readonly EventKind[] = ["opened", "reopened", "head-moved", "base-changed", "draft-changed", "mergeable-changed", "checks-changed",
  "files-read", "review-submitted", "comment", "merged", "closed", "links-changed"];

/**
 * Tests only: false sends every unit to its own locked step on the round's load, with no plan run and no round write: the path a
 * round must agree with (test/round-equal.test.ts).
 */
let roundsOn = true;
export function useRounds(on: boolean): void {
  roundsOn = on;
}

/** One item of a round: its events in order (none for a re-check), and the kind its history line names. */
export type RoundUnit = { item: ItemKey; events: readonly ItemEvent[]; at: string; kind: EventKind };

/** How a round runs beside its units. */
export type RoundOptions = {
  /** Items whose rows the caller made just before (createItemRows): their steps tell them as new while the rows are as made. */
  made?: ReadonlySet<string>;
  /** Items per round (default roundSize()). */
  size?: number;
  /** A round whose facts load fails sends its items to their own steps instead of throwing (re-checks). */
  ownIfLoadFails?: boolean;
  /**
   * A deadline (a re-check part's, RecheckRounds.stop), asked before each item that takes its own step after the rounds: once it
   * says so, those left get no outcome.
   */
  stop?: () => Promise<boolean>;
};

/** An item's outcome in reduceRound: its step's result, or what the step failed with. */
export type RoundOutcome = { ok: true; reduced: Reduced } | { ok: false; error: unknown };

/**
 * Reduces `units` in rounds (one unit per item). Gives each item's outcome by its id (none for an item `stop` left). Throws
 * when a round's facts load fails: the items of the rounds before it were applied, the others not.
 */
export async function reduceRound(db: Db, units: readonly RoundUnit[], deps?: Partial<ReduceDeps>, o: RoundOptions = {}): Promise<Map<string, RoundOutcome>> {
  const d = depsOf(deps);
  const out = new Map<string, RoundOutcome>();
  const size = o.size ?? roundSize();
  const own: Own[] = [];
  let pending: Own[] = units.map((u) => ({ u }));
  for (let r = 0; r < ROUNDS && pending.length; r++) {
    const again: Own[] = [];
    for (let i = 0; i < pending.length; i += size) {
      const done = await oneRound(db, pending.slice(i, i + size).map((p) => p.u), d, o);
      for (const [id, v] of done.out) out.set(id, v);
      own.push(...done.own);
      again.push(...done.again);
    }
    pending = again;
  }
  own.push(...pending);
  // The items no round could take: each its own locked step, as a single event's.
  for (const { u, load } of own) {
    if (o.stop && (await o.stop())) break;
    const id = itemId(u.item);
    try {
      const reduced = await underEmitter(u.events.at(-1) ?? { kind: u.kind }, () => step(db, u.item, u.at, u.events, u.kind, d, {
        ...(load ? { readFirst: false, given: load.pre, page: { facts: load.facts, later: load.later, ...(o.made?.has(id) ? { made: true } : {}) } } : {}),
      }));
      out.set(id, { ok: true, reduced });
    } catch (error) {
      out.set(id, { ok: false, error });
    }
  }
  return out;
}

/** What a round's load read for an item: its facts, the load, and the reads the load left for after its step. */
type Loaded = { facts: Facts | null; pre: Preload; later: [string, () => Promise<unknown>][] };
/** A unit whose plan run wrote, with what the round's load read for it. */
type Writer = { u: RoundUnit; facts: Facts } & Loaded;
/** A unit that takes its own step, with what the last round's load read for it, which its step uses while its lock finds it so. */
type Own = { u: RoundUnit; load?: Loaded };

/**
 * One round: the load, each item's plan run, and the write of those that write. `own`: the units that take their own step;
 * `again`: those whose rows changed under the load.
 */
async function oneRound(db: Db, units: readonly RoundUnit[], d: ReduceDeps, o: RoundOptions): Promise<{ out: Map<string, RoundOutcome>; own: Own[]; again: Own[] }> {
  const out = new Map<string, RoundOutcome>();
  const own: Own[] = [], again: Own[] = [];
  const now = units.reduce((m, u) => (u.at > m ? u.at : m), units[0]!.at);
  const later = new Map<string, () => Promise<unknown>>();
  const loading = d.preloadFactsMany(db, units.map((u) => u.item), now, { page: true, readLater: (k, read) => { if (!later.has(k)) later.set(k, read); } });
  const load = o.ownIfLoadFails ? await loading.catch((e: unknown) => { console.error(`core: a round's facts load failed; each item takes its own step: ${e instanceof Error ? e.message : String(e)}`); return null; }) : await loading;
  const loadedAt = Date.now();
  if (!load) return { out, own: units.map((u) => ({ u })), again };
  // The page's routing view, environments and pool are handed on only while they are as fresh as a kept routing view may be.
  const preNow = (): Preload => (Date.now() - loadedAt < AHEAD_KEEP_MS ? load.pre : { ...load.pre, kept: null });
  const dry: RoundUnit[] = [];
  const writers: Writer[] = [];
  for (const u of units) {
    const id = itemId(u.item);
    const row = load.pre.g?.rows.get(id) ?? null;
    const facts = load.facts.get(id) ?? null;
    const mine = (): Loaded["later"] => {
      const m = [...later].filter(([k]) => k === `${REVIEW_IDS}${id}`);
      for (const [k] of m) later.delete(k);
      return m;
    };
    if (!row || (facts && sensitiveDue(facts, u.at))) { own.push({ u, load: { facts, pre: preNow(), later: mine() } }); continue; }
    if (!roundsOn) { own.push({ u, load: { facts, pre: preNow(), later: mine() } }); continue; }
    const probe: Probe = { writes: 0 };
    const planned = await underEmitter(u.events.at(-1) ?? { kind: u.kind }, () =>
      step(db, u.item, u.at, u.events, u.kind, d, { given: preNow(), loaded: { row: facts?.row ?? row, facts }, probe, ...(o.made?.has(id) ? { page: { facts, later: [], made: true } } : {}) }).catch(() => null));
    if (!planned || (probe.writes > 0 && !facts)) own.push({ u, load: { facts, pre: preNow(), later: mine() } });
    else if (probe.writes === 0) { dry.push(u); out.set(id, { ok: true, reduced: planned }); }
    else writers.push({ u, facts: facts!, pre: preNow(), later: mine() });
  }
  if (writers.length) {
    const g = load.pre.g!;
    const keysOf = (w: Writer): string[] => w.u.events.flatMap((e) => { const k = eventKeyOf(e); return k ? [k] : []; });
    // What the load read of each item's live tasks and open question, as the lock read gives them.
    const read = (w: Writer) => ({ live: liveSignature(g.live.get(itemId(w.u.item)) ?? []), question: g.openQuestions.get(itemId(w.u.item))?.id ?? null });
    try {
      const taken = await db.write(async () => {
        let ok: Writer[];
        let lockOf: (w: Writer) => LockedRow;
        if (db.defers()) {
          // Pipelined (Postgres): the guard goes out with the writes and the COMMIT, in one message. An item whose row moved fails
          // the guard and the transaction, and the write runs again without the pipeline, on the lock read below.
          await d.guardItemRows(db, writers.map((w) => ({ item: w.u.item, version: w.facts.row.version, ...read(w), keys: keysOf(w) })));
          ok = writers;
          lockOf = (w) => ({ row: w.facts.row, applied: new Set(), ...read(w) });
        } else {
          const locked = await d.lockItemRowsApplied(db, writers.map((w) => ({ item: w.u.item, keys: keysOf(w) })));
          ok = writers.filter((w) => {
            const l = locked.get(itemId(w.u.item)), r = read(w);
            return !!l?.row && l.row.version === w.facts.row.version && l.live === r.live && l.question === r.question;
          });
          lockOf = (w) => locked.get(itemId(w.u.item))!;
        }
        const run = async (w: Writer) => [w, await underEmitter(w.u.events.at(-1) ?? { kind: w.u.kind }, () => step(db, w.u.item, w.u.at, w.u.events, w.u.kind, d, {
          given: w.pre, page: { facts: w.facts, later: w.later, ...(o.made?.has(itemId(w.u.item)) ? { made: true } : {}) }, round: lockOf(w),
        }))] as const;
        // On Postgres the steps run side by side, so the statements they wait on go out together; their writes go with the COMMIT.
        if (db.defers()) {
          const ran = await Promise.allSettled(ok.map(run));
          const failed = ran.find((x): x is PromiseRejectedResult => x.status === "rejected");
          if (failed) throw failed.reason;
          return ran.flatMap((x) => (x.status === "fulfilled" ? [x.value] : []));
        }
        const results: (readonly [Writer, Reduced])[] = [];
        for (const w of ok) results.push(await run(w));
        return results;
      }, { rows: true, joinWrites: true, pipeline: true });
      const byWriter = new Map(taken);
      for (const w of writers) {
        const reduced = byWriter.get(w);
        if (reduced) out.set(itemId(w.u.item), { ok: true, reduced });
        else again.push({ u: w.u, load: w });
      }
    } catch (e) {
      // A deadlock or serialization failure may not happen again: the next round takes the items on a new load.
      if (isConflict(e)) again.push(...writers.map((w) => ({ u: w.u, load: w })));
      else {
        console.error(`core: a round's write of ${writers.length} items failed; each takes its own step: ${e instanceof Error ? e.message : String(e)}`);
        own.push(...writers.map((w) => ({ u: w.u, load: w })));
      }
    }
  }
  // As in the sweep: a stored review without its id is read live, and the item reduced again on what was stored.
  for (const u of dry) {
    const read = later.get(`${REVIEW_IDS}${itemId(u.item)}`);
    if (!read) continue;
    try {
      await read().catch(() => undefined);
      await step(db, u.item, u.at, [], "checks-changed", d, { again: false });
    } catch (e) {
      console.error(`core: ${itemId(u.item)} not reduced again after its review read: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { out, own, again };
}

/**
 * Applies a committed page of events (src/item/events.ts), each item's events (of the FOLDS kinds, in order) in one step, in
 * rounds (reduceRound). One read finds the events applied before, of every item at once; the items the mirror sees for the first
 * time get their rows first, so the round's load reads them with the others. Gives each item's outcome by its id: null when
 * applied, else what it failed with. Throws when the page's reads fail: nothing was applied then (the rows made for new items
 * are taken back, as are those of an item that failed, while nothing else wrote them).
 */
export async function reduceBatch(db: Db, groups: readonly { item: ItemKey; events: readonly ItemEvent[] }[], deps?: Partial<ReduceDeps>): Promise<Map<string, unknown>> {
  const d = depsOf(deps);
  const out = new Map<string, unknown>();
  const keyed = groups.flatMap((g) => g.events.flatMap((e) => { const key = eventKeyOf(e); return key ? [{ item: g.item, key }] : []; }));
  const applied = keyed.length ? await d.eventsApplied(db, keyed) : new Set<string>();
  // Each item's events not applied before, each key once.
  const todo = groups.flatMap((g) => {
    const id = itemId(g.item), seen = new Set<string>();
    const events = g.events.filter((e) => {
      const key = eventKeyOf(e);
      if (key === null) return true;
      if (applied.has(`${id}:${key}`) || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    if (events.length) return [{ item: g.item, events }];
    noteStep(g.events.at(-1)?.kind ?? "sweep", "applied", false);
    out.set(id, null);
    return [];
  });
  if (!todo.length) return out;
  const now = todo.reduce((m, g) => (g.events.at(-1)!.at > m ? g.events.at(-1)!.at : m), todo[0]!.events.at(-1)!.at);
  const opened = todo.flatMap((g) => g.events.flatMap((e) => (e.kind === "opened" ? [{ item: g.item, kind: e.itemKind }] : [])).slice(0, 1));
  const made = opened.length ? await d.createItemRows(db, opened, now) : new Set<string>();
  // A row made here that nothing else wrote is taken away again when its item is not applied: its retry then makes the row itself
  // and tells it as new, as a single step does (a step that failed rolled back its own row).
  const unmake = async (ids: Iterable<string>): Promise<void> => {
    const want = new Set(ids);
    const items = opened.filter((o) => want.has(itemId(o.item))).map((o) => o.item);
    if (items.length) await d.removeItemRows(db, items).catch((e: unknown) => console.error(`core: rows made for a page not removed: ${e instanceof Error ? e.message : String(e)}`));
  };
  const done = await reduceRound(db, todo.map((g) => ({ item: g.item, events: g.events, at: g.events.at(-1)!.at, kind: g.events.at(-1)!.kind })), d, { made })
    .catch(async (e: unknown) => { await unmake(made); throw e; });
  for (const [id, v] of done) out.set(id, v.ok ? null : v.error);
  await unmake([...made].filter((id) => !done.get(id)?.ok));
  return out;
}
