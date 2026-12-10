// A PR's place for its wait, its check text and its status comment: in the queue with the close rule's wait, or car n of m with the
// CI minutes left. Minutes are rounded up to 5 so the text does not change at every pass.
import type { CarPlace } from "./events.ts";
import type { Car, CarRun, CloseWait, Train, Waiting } from "./types.ts";

export const MINUTES_STEP = 5;

/** About how many minutes of CI car `car` has left at `now` with CI time `ciMs`; null before its CI started. */
export function minutesLeft(car: Car, ciMs: number, now: Date): number | null {
  if (!car.prAt) return null;
  const left = ciMs - (now.getTime() - Date.parse(car.prAt));
  return Math.max(0, Math.ceil(left / 60_000 / MINUTES_STEP) * MINUTES_STEP);
}

/**
 * Each PR's place by number: every member of the train's cars (car n of m, bottom first), then every queued PR in no car, which waits
 * on `wait` (left out when null: nothing waits).
 */
export function placesOf(train: Train, queue: readonly Waiting[], wait: CloseWait | null, ciMs: number, now: Date): Map<number, CarPlace> {
  const out = new Map<number, CarPlace>();
  const of = train.cars.length;
  for (const [i, car] of train.cars.entries()) {
    for (const m of car.members) out.set(m.number, { in: "car", car: car.id, index: i + 1, of, minutesLeft: minutesLeft(car, ciMs, now) });
  }
  if (wait) for (const w of queue) if (!out.has(w.item.number)) out.set(w.item.number, { in: "queue", wait });
  return out;
}

const PASSED = new Set(["success", "skipped", "neutral"]);

/** Whether a car's recorded runs ended passing: the newest run of each workflow, cancelled runs not counted, passed. Pure. */
export function runsGreen(runs: readonly Pick<CarRun, "workflow" | "createdAt" | "completedAt" | "conclusion" | "cancelled">[]): boolean {
  const newest = new Map<string, (typeof runs)[number]>();
  for (const r of runs) {
    const had = newest.get(r.workflow);
    if (!r.cancelled && (!had || r.createdAt >= had.createdAt)) newest.set(r.workflow, r);
  }
  const counted = [...newest.values()];
  return counted.length > 0 && counted.every((r) => r.completedAt !== null && r.conclusion !== null && PASSED.has(r.conclusion));
}
