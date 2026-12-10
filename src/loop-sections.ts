// Labelled sections of a process's work, for the stall watcher (src/runner/stalls.ts): a stall it logs names the section
// that held the event loop. Off (each section only runs its function) until a watcher turns it on, so code shared with job
// processes and dashboards pays nothing there.
//
// A section's path is its label under the sections it runs in (`pipeline/start`, `webhooks/mirror`), carried through awaits
// by AsyncLocalStorage. Two kinds of record find what held the loop:
// - a section that began and ended with no turn of the loop in between ran in one piece: it held the loop that long;
// - at a section's start and end, the time since the loop last turned: a continuation of an async section that ran long
//   before reaching one of them shows as that section's path.
// The watcher's timer marks each turn (`turn`) and reads the records of the turns since the last one (`takeHeld`).
import { AsyncLocalStorage } from "node:async_hooks";

/** Shorter holds are not recorded. */
const NOTE_MS = 50;

const scope = new AsyncLocalStorage<string>();
let on = false;
let turns = 0;
let lastTurn = 0;

export type Held = { path: string; ms: number };
/** The section that ran in one piece longest since the last take; an outer one counts only when the inner one explains less than half of it. */
let whole: Held | null = null;
/** The longest time since the last turn seen at a section's start or end, with the path that saw it. */
let seen: Held | null = null;

/** Told the path of each section as it starts, while sections are on: the runner's watchdog (src/runner/watchdog.ts). */
let enterHook: ((path: string) => void) | null = null;

/** Sets (or with null clears) the function told each section's path as the section starts. */
export function onSectionEnter(fn: ((path: string) => void) | null): void {
  enterHook = fn;
}

export function sectionsOn(v: boolean): void {
  on = v;
  lastTurn = performance.now();
}

/** The watcher's timer ran: the loop turned. */
export function turn(now: number): void {
  turns++;
  lastTurn = now;
}

/** What held the loop since the last take, and clears it. */
export function takeHeld(): { whole: Held | null; seen: Held | null } {
  const out = { whole, seen };
  whole = seen = null;
  return out;
}

const look = (path: string, now: number): void => {
  const ms = now - lastTurn;
  if (ms >= NOTE_MS && (!seen || ms > seen.ms)) seen = { path: path || "(no section)", ms };
};

const ended = (path: string, t0: number, turn0: number): void => {
  const now = performance.now();
  look(path, now);
  if (turns !== turn0) return;
  const ms = now - t0;
  if (ms < NOTE_MS || !whole) {
    if (ms >= NOTE_MS) whole = { path, ms };
    return;
  }
  // An enclosing section ends after its inner ones: the inner one stays named while it explains at least half of the time.
  const inner = whole.path.startsWith(`${path}/`) && whole.ms * 2 >= ms;
  if (!inner && ms > whole.ms) whole = { path, ms };
};

/**
 * Runs `fn` as the section `label` inside the current one. For a function returning a promise, the section lasts until it
 * settles. Costs a few clock reads: wrap parts of a pass, not the bodies of hot loops.
 */
export function section<T>(label: string, fn: () => T): T {
  return run(label, fn, false);
}

/**
 * A section at the top: for work a part of a pass starts and leaves running (an off-tick task), and for callbacks of handles
 * that were opened inside some section (a child process's exit, a listening connection's notifications).
 */
export function rootSection<T>(label: string, fn: () => T): T {
  return run(label, fn, true);
}

function run<T>(label: string, fn: () => T, root: boolean): T {
  if (!on) return fn();
  const parent = scope.getStore();
  const path = parent && !root ? `${parent}/${label}` : label;
  enterHook?.(path);
  const t0 = performance.now(), turn0 = turns;
  // What ran before this section began belongs to the one it runs in.
  look(parent ?? "", t0);
  let out: T;
  try {
    out = scope.run(path, fn);
  } catch (e) {
    ended(path, t0, turn0);
    throw e;
  }
  if (out instanceof Promise) {
    return out.finally(() => ended(path, t0, turn0)) as T;
  }
  ended(path, t0, turn0);
  return out;
}

/** The event loop's setImmediate as the module found it, so tests that mock timers do not hold a yield back. */
const immediate = globalThis.setImmediate.bind(globalThis);

/** Lets the event loop turn: between chunks of a long synchronous loop. */
export const nextTurn = (): Promise<void> => new Promise((r) => immediate(r));
