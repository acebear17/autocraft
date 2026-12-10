// The merge train's close rule over simulated time: when waiting PRs become a car, how a burst splits, and that the slots and pace
// bound the cars in flight. Each test drives closeRule once per tick over a stream of approvals, with cars that run C minutes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { closeRule } from "../src/merge/train/close.ts";
import { orderLayers } from "../src/merge/train/order.ts";
import { publishWait } from "../src/merge/train/pass.ts";
import type { CloseDecision, CloseWait, Params, Waiting } from "../src/merge/train/types.ts";

const MIN = 60_000;
const T0 = Date.parse("2026-12-01T10:00:00Z");
const at = (min: number): string => new Date(T0 + min * MIN).toISOString();

const params = (o: Partial<Params> = {}): Params => {
  const ciMs = o.ciMs ?? 60 * MIN, runs = o.runs ?? 4;
  return { repo: "o/r", ciMs, quietMs: 2 * MIN, holdMs: 10 * MIN, runs, paceMs: ciMs / runs, beta: 1, layer: 14, rate: 0, ...o };
};

const pr = (number: number, min: number, o: { red?: boolean; resolved?: boolean } = {}): Waiting => ({
  item: { repo: "o/r", number }, head: `h${number}`, approver: "m", queuedAt: at(min),
  rank: { redMain: !!o.red, weight: 5, startedAt: at(min) },
  redMain: o.red ? [] : null,
  resolution: o.resolved ? { commit: `r${number}`, base: "b", at: at(min) } : null,
});

type Close = { min: number; layers: Waiting[][]; on: string; inFlightBefore: number; lastStartBefore: number | null };
type Sim = { closes: Close[]; waits: { min: number; wait: CloseWait | null }[]; maxInFlight: number };

/** Runs the close rule each `step` minutes up to `until`; cars run `params.ciMs` and leave the train when their CI ends. */
function simulate(arrivals: readonly Waiting[], p: Params, o: { until: number; step?: number; cars?: { startMin: number }[] } = { until: 0 }): Sim {
  const step = o.step ?? 1;
  const cars = (o.cars ?? []).map((c) => ({ start: c.startMin }));
  let lastStart: number | null = cars.length ? Math.max(...cars.map((c) => c.start)) : null;
  const waiting: Waiting[] = [];
  const sim: Sim = { closes: [], waits: [], maxInFlight: 0 };
  const pending = [...arrivals].sort((a, b) => a.queuedAt.localeCompare(b.queuedAt));
  for (let min = 0; min <= o.until; min += step) {
    while (pending.length && Date.parse(pending[0]!.queuedAt) <= T0 + min * MIN) waiting.push(pending.shift()!);
    for (let i = cars.length - 1; i >= 0; i--) if (cars[i]!.start * MIN + p.ciMs <= min * MIN) cars.splice(i, 1);
    const inFlight = cars.map((c, i) => ({ car: i, startedAt: at(c.start), leftMs: Math.max(0, (c.start - min) * MIN + p.ciMs) }));
    const d: CloseDecision = closeRule({ now: new Date(T0 + min * MIN), waiting, inFlight, lastStartAt: lastStart === null ? null : at(lastStart), params: p });
    if (d.close) {
      sim.closes.push({ min, layers: d.layers, on: d.on, inFlightBefore: cars.length, lastStartBefore: lastStart });
      const taken = new Set(d.layers.flat());
      for (let i = waiting.length - 1; i >= 0; i--) if (taken.has(waiting[i]!)) waiting.splice(i, 1);
      for (const _ of d.layers) cars.push({ start: min });
      lastStart = min;
    } else {
      if (waiting.length) assert.ok(d.wait, `a queued PR names its wait at minute ${min}`);
      if (d.wait?.until) assert.ok(Date.parse(d.wait.until) > T0 + min * MIN, "a timed wait ends after now");
      sim.waits.push({ min, wait: d.wait });
    }
    sim.maxInFlight = Math.max(sim.maxInFlight, cars.length);
  }
  return sim;
}

test("a lone PR in a quiet hour stacks on the running car as soon as the quiet time ends", () => {
  const p = params({ rate: 1 / 120 });
  const sim = simulate([pr(1, 0)], p, { until: 30, cars: [{ startMin: -20 }] });
  assert.equal(sim.closes.length, 1);
  assert.ok(sim.closes[0]!.min <= p.quietMs / MIN, "closes once the quiet time ends");
  assert.equal(sim.closes[0]!.inFlightBefore, 1, "stacks on the running car instead of waiting for it");
});

test("a lone PR in a trickle waits for company, then stacks with it", () => {
  const p = params({ rate: 1 / 10 });
  const sim = simulate([pr(1, 0), pr(2, 8)], p, { until: 20, cars: [{ startMin: -20 }] });
  const before = sim.waits.filter((w) => w.min >= 3 && w.min < 8);
  assert.ok(before.length && before.every((w) => w.wait?.kind === "value"), "the lone PR waits on the value test");
  assert.equal(sim.closes.length, 1);
  assert.ok(sim.closes[0]!.min > 8 && sim.closes[0]!.min < 40, "closes once company arrived, before the running car ends");
  assert.deepEqual(sim.closes[0]!.layers.flat().map((w) => w.item.number).sort(), [1, 2]);
});

test("a burst closes once, split evenly into stacked layers with a red-main PR alone at the bottom and resolved PRs last", () => {
  const p = params({ rate: 2 });
  const burst = Array.from({ length: 40 }, (_, i) => pr(i + 1, i * 0.1, { resolved: i === 3 }));
  burst.push(pr(100, 2, { red: true }));
  const sim = simulate(burst, p, { until: 60, step: 0.25 });
  assert.equal(sim.closes.length, 1, "one close for the whole burst");
  const { layers } = sim.closes[0]!;
  assert.ok(layers.length <= p.runs, "no more layers than run slots");
  assert.equal(layers.flat().length, 41, "every PR of the burst is in it");
  assert.deepEqual(layers[0]!.map((w) => w.item.number), [100], "the red-main PR goes first and alone");
  const sizes = layers.slice(1).map((l) => l.length);
  assert.ok(sizes.length > 1 && Math.max(...sizes) - Math.min(...sizes) <= 1, "the rest splits evenly");
  assert.ok(layers[layers.length - 1]!.some((w) => w.item.number === 4), "the resolved PR is in the last layer");
});

test("the hold limit bounds the wait while approvals keep arriving", () => {
  const p = params({ rate: 1 });
  const stream = Array.from({ length: 30 }, (_, i) => pr(i + 1, i));
  const sim = simulate(stream, p, { until: 30 });
  assert.ok(sim.closes.length >= 1);
  assert.equal(sim.closes[0]!.on, "hold");
  assert.ok(sim.closes[0]!.min <= p.holdMs / MIN, "the oldest PR waits no longer than the hold limit");
  assert.ok(sim.waits.filter((w) => w.min < sim.closes[0]!.min).every((w) => w.wait?.kind === "quiet" || w.wait?.kind === "hold"));
});

test("a steady stream never has more than K cars in flight, and stacked cars keep the pace", () => {
  const p = params({ rate: 1 / 3 });
  const stream = Array.from({ length: 120 }, (_, i) => pr(i + 1, i * 3));
  const sim = simulate(stream, p, { until: 480 });
  assert.ok(sim.closes.length > 4, "the stream keeps closing cars");
  assert.ok(sim.maxInFlight <= p.runs, "never more than K cars in flight");
  for (const c of sim.closes) {
    assert.ok(c.inFlightBefore + c.layers.length <= p.runs, "a close takes only free slots");
    if (c.inFlightBefore > 0 && c.lastStartBefore !== null) assert.ok((c.min - c.lastStartBefore) * MIN >= p.paceMs, `pace kept at minute ${c.min}`);
  }
  assert.ok(sim.waits.some((w) => w.wait?.kind === "pace"), "the pace held a car back at least once");
});

const risky = (w: Waiting): Waiting => ({ ...w, alone: [{ kind: "failed-in-car", text: `its head ${w.head} failed in car 1` }] });
const numbers = (layers: Waiting[][]): number[][] => layers.map((l) => l.map((w) => w.item.number));

test("a risky PR rides in a car of its own above the others, in rank order, while the others keep their split and the red-main PR the bottom", () => {
  const clean = Array.from({ length: 40 }, (_, i) => pr(i + 1, 0));
  const queue = [pr(100, 0, { red: true }), clean[0]!, risky(pr(50, 0)), ...clean.slice(1, 30), risky(pr(60, 0)), ...clean.slice(30)];
  const layers = orderLayers(queue, { on: "quiet", layer: 14, freeSlots: 8 });
  const without = orderLayers([pr(100, 0, { red: true }), ...clean], { on: "quiet", layer: 14, freeSlots: 8 });
  assert.deepEqual(numbers(layers)[0], [100], "the red-main PR stays the bottom layer");
  assert.deepEqual(numbers(layers).slice(-2), [[50], [60]], "each risky PR is a layer of its own on top, in rank order");
  assert.deepEqual(numbers(layers).slice(0, -2), numbers(without), "the other PRs split as they would without the risky ones");
});

test("slots go out in rank order: a risky PR ranked first takes the only slot and the others wait, and the other way round", () => {
  const first = orderLayers([risky(pr(1, 0)), pr(2, 0), pr(3, 0)], { on: "quiet", layer: 14, freeSlots: 1 });
  assert.deepEqual(numbers(first), [[1]], "the risky PR is never starved");
  const after = orderLayers([pr(2, 0), pr(3, 0), risky(pr(1, 0))], { on: "quiet", layer: 14, freeSlots: 1 });
  assert.deepEqual(numbers(after), [[2, 3]], "the others take the slot, and the risky PR waits for the next car");
  const two = orderLayers([pr(2, 0), risky(pr(1, 0)), pr(3, 0), risky(pr(4, 0))], { on: "quiet", layer: 14, freeSlots: 2 });
  assert.deepEqual(numbers(two), [[2, 3], [1]], "a risky PR past the last slot stays in the queue");
});

test("a hold close packs the other PRs in one layer under the risky ones", () => {
  const clean = Array.from({ length: 40 }, (_, i) => pr(i + 1, 0));
  const layers = orderLayers([...clean.slice(0, 20), risky(pr(99, 0)), ...clean.slice(20)], { on: "hold", layer: 14, freeSlots: 4 });
  assert.deepEqual(numbers(layers), [clean.map((w) => w.item.number), [99]]);
});

test("cars that keep failing to publish back off for a bounded series, then wait for a change since the last failure", () => {
  const now = Date.parse("2026-03-02T12:00:00Z");
  const last = "2026-03-02T11:50:00Z";
  const none = { mainAt: "2026-03-01T00:00:00Z", queuedAt: ["2026-03-01T00:00:00Z"], releasedAt: "2026-03-01T00:00:00Z" };
  const within = publishWait({ count: 2, inRow: 2, lastAt: last, lastInRowAt: last }, none, now);
  assert.ok(within?.until && within.until > new Date(now).toISOString(), "within the series the next car waits for a period");
  const past = { count: 9, inRow: 9, lastAt: last, lastInRowAt: last };
  const waits = publishWait(past, none, now + 30 * 86_400_000);
  assert.ok(waits && waits.until === undefined, "past the series no time ends the wait");
  for (const change of [{ mainAt: "2026-03-02T11:55:00Z" }, { queuedAt: ["2026-03-02T11:55:00Z"] }, { releasedAt: "2026-03-02T11:55:00Z" }]) {
    assert.equal(publishWait(past, { ...none, ...change }, now), null, `a change after the last failure starts the next car: ${JSON.stringify(change)}`);
  }
});
