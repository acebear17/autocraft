// Counts of reducer steps by event kind and by the code that sent the event or called the step, for finding fan-out.
// Off unless AUTOCRAFT_STEP_STATS=1: then each emit and each step reads a stack trace, which is slow.
import { AsyncLocalStorage } from "node:async_hooks";

export const STEP_STATS = process.env.AUTOCRAFT_STEP_STATS === "1";

/** What one emitter and event kind cost: events sent, items stepped, and how those steps ended. */
export type StepCount = { events: number; steps: number; dry: number; locked: number; applied: number; changed: number };

const origins = new WeakMap<object, string>();
const current = new AsyncLocalStorage<string>();
let counts = new Map<string, StepCount>();

const SKIP = /\/(events|step-stats|reduce)\.ts:|node:|node_modules/;

/** The first two stack frames outside the core's intake and the database layer, as `path:line` from src/ or test/. */
function caller(skip: RegExp): string {
  const frames = (new Error().stack ?? "").split("\n").slice(2);
  const out: string[] = [];
  for (const f of frames) {
    if (skip.test(f) || f.includes("/src/db/")) continue;
    const m = /((?:src|test|scripts)\/[^:)]+:\d+)/.exec(f);
    if (m) out.push(m[1]!);
    if (out.length === 2) break;
  }
  return out.join(" < ") || "?";
}

function count(key: string): StepCount {
  let c = counts.get(key);
  if (!c) counts.set(key, (c = { events: 0, steps: 0, dry: 0, locked: 0, applied: 0, changed: 0 }));
  return c;
}

/** Called by emit(): remembers which code sent these events. */
export function noteEmit(events: readonly object[]): void {
  if (!STEP_STATS) return;
  const at = caller(/\/(events|step-stats)\.ts:|node:|node_modules/);
  for (const e of events) origins.set(e, at);
}

/** Runs one event's reduce with its emitter as the context the steps count under. */
export async function underEmitter<T>(event: object & { kind: string }, fn: () => Promise<T>): Promise<T> {
  if (!STEP_STATS) return await fn();
  const at = origins.get(event) ?? "inbox";
  count(`${at} ${event.kind}`).events++;
  return await current.run(`${at} ${event.kind}`, fn);
}

/** Called by each reducer step with how it ended. */
export function noteStep(kind: string, how: "dry" | "locked" | "applied", changed: boolean): void {
  if (!STEP_STATS) return;
  const key = current.getStore() ?? `${caller(SKIP)} ${kind} (direct)`;
  const c = count(key);
  c.steps++;
  c[how]++;
  if (changed) c.changed++;
}

/** The counts since the last call, busiest first; resets them. */
export function takeStepStats(): [string, StepCount][] {
  const out = [...counts.entries()].sort((a, b) => b[1].steps - a[1].steps);
  counts = new Map();
  return out;
}
