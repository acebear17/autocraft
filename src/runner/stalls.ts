// Logs stalls of the runner's event loop. The leader renews its lease in a thread of its own (src/db/lease-thread.ts), so
// a stall delays the pipeline but loses the lease only past STALL_MS (src/db/leader.ts): each stall over a second is logged
// with the step the runner was in when it began, the labelled section that held the loop (src/loop-sections.ts), the CPU
// time the main thread spent meanwhile and the garbage collection inside it. CPU time well below the stall means the thread
// waited (a synchronous system call, or no CPU to run on); the collector's share is part of the CPU time.
//
// Those lines come once a stall has ended. A block is also reported while it lasts, from a thread of its own (the watchdog,
// src/runner/watchdog.ts): past 5 s, then every 10 s, with the step, the last section entered and the main thread's state.
import { PerformanceObserver } from "node:perf_hooks";
import { onSectionEnter, sectionsOn, takeHeld, turn, type Held } from "../loop-sections.ts";
import { startWatchdog, type WatchdogOptions } from "./watchdog.ts";

const EVERY_MS = 100;
const MIN_MS = 1_000;
/** GC pauses kept to attribute to a stall logged a turn later. */
const GC_KEEP = 256;

export type Stalls = {
  /** The step the runner enters now; named in the stalls logged from here on. */
  step(name: string): void;
  /** Logs the stall now running out, if any: for a caller about to exit, before the next tick would. */
  check(): void;
  /** Resolves once the watchdog thread watches (at once without one). */
  ready: Promise<void>;
  stop(): void;
};

const s = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;

/**
 * Where the stall was spent: the section that held the loop in one piece for at least half of it, else the section whose
 * start or end came at least halfway into it (the work before it belongs to the section it runs in).
 */
function placeOf(h: { whole: Held | null; seen: Held | null }, stalled: number): string {
  if (h.whole && h.whole.ms * 2 >= stalled) return `in ${h.whole.path} ${s(h.whole.ms)}`;
  if (h.seen && h.seen.ms * 2 >= stalled) return `reached ${h.seen.path} after ${s(h.seen.ms)}`;
  return `in no labelled section${h.whole ? ` (longest ${h.whole.path} ${s(h.whole.ms)})` : ""}`;
}

/** `watchdog`: the options of the thread that reports a block while it lasts; false starts none. */
export function watchStalls(log: (line: string) => void, opts: { minMs?: number; everyMs?: number; watchdog?: WatchdogOptions | false } = {}): Stalls {
  const everyMs = opts.everyMs ?? EVERY_MS, minMs = opts.minMs ?? MIN_MS;
  let step = "startup";
  const dog = opts.watchdog === false ? null : startWatchdog(opts.watchdog);
  let last = performance.now();
  const cpuNow = (): number => { const u = process.threadCpuUsage?.(); return u ? (u.user + u.system) / 1000 : NaN; };
  let cpu = cpuNow();
  // GC entries reach the observer a turn after the pause: a stall's line waits for the next tick to count them.
  const gcs = new Float64Array(GC_KEEP * 2);
  let gcAt = 0;
  const gc = new PerformanceObserver((list) => {
    for (const e of list.getEntries()) {
      const i = (gcAt++ % GC_KEEP) * 2;
      gcs[i] = e.startTime;
      gcs[i + 1] = e.startTime + e.duration;
    }
  });
  try { gc.observe({ entryTypes: ["gc"] }); } catch { /* no GC entries: the line leaves them out */ }
  const gcIn = (from: number, to: number): number => {
    let ms = 0;
    for (let i = 0; i < Math.min(gcAt, GC_KEEP) * 2; i += 2) ms += Math.max(0, Math.min(to, gcs[i + 1]!) - Math.max(from, gcs[i]!));
    return ms;
  };
  let pending: { from: number; to: number; text: string } | null = null;
  const flush = (): void => {
    if (!pending) return;
    const p = pending;
    pending = null;
    log(`${p.text}gc ${s(gcIn(p.from, p.to))})`);
  };
  sectionsOn(true);
  if (dog) onSectionEnter(dog.section);
  const check = (): void => {
    dog?.beat();
    flush();
    const now = performance.now(), used = cpuNow();
    const stalled = now - last - everyMs;
    const from = last, spent = used - cpu;
    last = now;
    cpu = used;
    turn(now);
    const held = takeHeld();
    if (stalled < minMs) return;
    const cpuText = Number.isNaN(spent) ? "" : `cpu ${s(spent)}, `;
    pending = { from, to: now, text: `the event loop was blocked for ${s(stalled)} (during ${step}; ${placeOf(held, stalled)}; ${cpuText}` };
  };
  const timer = setInterval(check, everyMs);
  timer.unref();
  return {
    step: (name) => {
      step = name;
      dog?.step(name);
    },
    check: () => (check(), flush()),
    ready: dog?.ready ?? Promise.resolve(),
    stop: () => {
      clearInterval(timer);
      flush();
      gc.disconnect();
      if (dog) {
        onSectionEnter(null);
        dog.stop();
      }
      sectionsOn(false);
    },
  };
}
