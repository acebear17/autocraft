// The close rule: when the PRs waiting in a repo's queue become a car, and in what layers. Pure, so its timing (a lone PR in a quiet
// hour, a trickle, a burst) can be tested without a database or GitHub. Waits it returns are the registered train timers.
//
// A car closes when all of these hold:
// 1. a PR waits and fewer than K runs are in flight (else `slots`);
// 2. no approval arrived for the quiet time, or the oldest waiting PR has waited the hold limit (else `quiet` or `hold`, whichever
//    ends first);
// 3. with cars in flight: the last car started at least C / K ago (else `pace`), and the value test passes (else `value`).
// The hold limit bounds only step 2: with cars in flight a lone PR may still wait for company or for the newest run to end, which
// the value test ends by itself as that run's time left falls.
import { orderLayers } from "./order.ts";
import type { CloseDecision, CloseOn, InFlight, Params, Waiting } from "./types.ts";

export type CloseInput = {
  now: Date;
  /** The queue, rank order, without the PRs already in a car. */
  waiting: readonly Waiting[];
  /** The cars whose CI runs, bottom first. */
  inFlight: readonly InFlight[];
  /** When the newest car's CI started; null with none in flight. */
  lastStartAt: string | null;
  params: Params;
};

const iso = (ms: number): string => new Date(ms).toISOString();

/** Whether to close a car now: the waits of the quiet time, hold limit, slots, pace and value test, then the layers (order.ts). */
export function closeRule(input: CloseInput): CloseDecision {
  const { waiting, inFlight, params: p } = input;
  if (!waiting.length) return { close: false, wait: null };
  const now = input.now.getTime();
  const freeSlots = p.runs - inFlight.length;
  if (freeSlots < 1) return { close: false, wait: { kind: "slots" } };
  const times = waiting.map((w) => Date.parse(w.queuedAt)).filter(Number.isFinite);
  const newest = times.length ? Math.max(...times) : now;
  const oldest = times.length ? Math.min(...times) : now;
  const quietAt = newest + p.quietMs, holdAt = oldest + p.holdMs;
  const on: CloseOn | null = now >= quietAt ? "quiet" : now >= holdAt ? "hold" : null;
  if (on === null) return { close: false, wait: quietAt <= holdAt ? { kind: "quiet", until: iso(quietAt) } : { kind: "hold", until: iso(holdAt) } };
  if (inFlight.length) {
    const starts = [input.lastStartAt, ...inFlight.map((f) => f.startedAt)].flatMap((s) => (s === null ? [] : [Date.parse(s)])).filter(Number.isFinite);
    const paceAt = (starts.length ? Math.max(...starts) : now) + p.paceMs;
    if (now < paceAt) return { close: false, wait: { kind: "pace", until: iso(paceAt) } };
    if (!valueTest(waiting.length, inFlight[inFlight.length - 1]!.leftMs, p)) return { close: false, wait: { kind: "value" } };
  }
  return { close: true, on, layers: orderLayers(waiting, { on, layer: p.layer, freeSlots }) };
}

/**
 * The value test: stack now when `n × L ≥ beta × C × P`, with P = 1 − exp(−rate × L) and L the newest run's CI left. A stacked run
 * costs one CI run; waiting saves it only if another approval arrives before the newest run ends to share it.
 */
export function valueTest(n: number, leftMs: number, params: Params): boolean {
  const left = Math.max(0, leftMs);
  const arrives = 1 - Math.exp(-params.rate * (left / 60_000));
  return n * left >= params.beta * params.ciMs * arrives;
}
