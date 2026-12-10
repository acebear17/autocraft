// The merge train's `car-place` events without the reducer. Each pass tells every queued PR whose place moved where it now stands:
// car n of m with its minutes of CI left, or the close rule's wait in the queue. Where the PR already waits in that car or in that
// queue at that head, the reducer's step would change only its `ci` wait's detail (next.ts mergeHold: the place and, in a car, the
// car's check counts, rerun and PR; no history line, as the wait keeps its kind and ref) after loading every fact. Those details
// are written here together, from reads of the rows and their cars alone; any other place event (a wait on another ref, another
// head, a held car past its retry time) goes through the reducer as before.
import type { Db } from "../db/index.ts";
import { loadItemRows, writeWaitDetails } from "../data/item/index.ts";
import { loadBatches } from "../data/merge/index.ts";
import { loadChecks } from "../data/mirror/index.ts";
import type { MergeEvent } from "../merge/train/events.ts";
import { optionalChecksOf } from "../optional-checks.ts";
import { itemId, refs, type CiWait, type ItemRow } from "./contract.ts";
import { carReading } from "./facts.ts";
import { carDetail, type CarFacts } from "./next.ts";

export type PlaceEvent = Extract<MergeEvent, { kind: "car-place" }>;

/**
 * Applies `events` (place events of one pass, in order) where each only moves the place its PR's wait already holds: one read of
 * the rows, the reads of their cars (carsOf) and one write statement per 500 changed rows. Returns the events left for the
 * reducer, in order: all of an item's events when any of them does not fit its row, or when its row changed between the read and
 * the write.
 */
export async function applyPlaces(db: Db, events: readonly PlaceEvent[], at: string): Promise<PlaceEvent[]> {
  if (!events.length) return [];
  const rows = await loadItemRows(db, [...new Map(events.map((e) => [itemId(e.item), e.item])).values()]);
  const cars = await carsOf(db, events);
  const reducer = new Set<string>();
  const placed = new Map<string, { row: ItemRow; detail: CiWait["detail"] }>();
  for (const e of events) {
    const id = itemId(e.item);
    if (reducer.has(id)) continue;
    const row = rows.get(id);
    const detail = row && placeIn(row, placed.get(id)?.detail, e, cars, at);
    if (row && detail) placed.set(id, { row, detail });
    else { reducer.add(id); placed.delete(id); }
  }
  const writes = [...placed.values()].filter((p) => JSON.stringify(p.detail) !== JSON.stringify(p.row.wait!.detail));
  const written = writes.length ? await writeWaitDetails(db, writes.map((p) => ({ item: p.row.item, version: p.row.version, detail: p.detail })), at) : new Set<string>();
  for (const p of writes) if (!written.has(itemId(p.row.item))) reducer.add(itemId(p.row.item));
  return events.filter((e) => reducer.has(itemId(e.item)));
}

/** The cars the events place a PR in, as mergeHold reads them (MergeFacts.batch), by id; nothing is read without a car place. */
async function carsOf(db: Db, events: readonly PlaceEvent[]): Promise<Map<number, CarFacts>> {
  const ids = [...new Set(events.flatMap((e) => (e.place.in === "car" ? [e.place.car] : [])))];
  if (!ids.length) return new Map();
  const [batches, optionalOf] = await db.together(() => Promise.all([loadBatches(db, ids), optionalChecksOf(db)]));
  const checks = await loadChecks(db, [...batches.values()].flatMap((b) => (b.pr_number == null ? [] : [{ repo: b.repo, number: b.pr_number }])));
  return new Map([...batches.values()].map((b) => [b.id, { id: b.id, ...carReading(b, checks, optionalOf(b.repo)) }]));
}

/**
 * The `ci` wait detail with the event's place, as mergeHold writes it (a car's through carDetail, with the car as it is stored
 * now); null when the row does not wait for the merge in that place at the event's head. `detail`: what an earlier event of this
 * pass made of the row's detail.
 */
function placeIn(row: ItemRow, detail: CiWait["detail"] | undefined, e: PlaceEvent, cars: ReadonlyMap<number, CarFacts>, at: string): CiWait["detail"] | null {
  const w = row.wait;
  if (row.kind !== "pr" || row.state !== "waiting" || row.parked || w?.kind !== "ci" || row.mergeQueued?.head !== e.head) return null;
  const d = detail ?? w.detail;
  if (d.head !== e.head) return null;
  const p = e.place;
  if (p.in === "queue") return w.ref === refs.queue(e.item.repo) && d.batch === undefined ? { ...d, close: p.wait } : null;
  // A car held for a retry whose time has come is the reducer's to release.
  const car = cars.get(p.car);
  if (!car || w.ref !== refs.batch(p.car) || d.batch !== p.car || !d.car || (d.until !== undefined && at >= d.until)) return null;
  return carDetail(d.head, car, { ...(d.held !== undefined ? { held: d.held } : {}), ...(d.until !== undefined ? { until: d.until } : {}) }, p);
}
