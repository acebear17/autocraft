// The wakes of running jobs: a job that waits in its process for a model call, a workspace or a task (src/remote/calls.ts
// CallPoller, src/task/workspace.ts readyRow) waits for that row's wake key (wakeKey) on WAKE_CHANNEL instead of reading the row
// again on every pass. Every wake goes out on the channel (wakeJobs), so the waits hear of the same events that wake parked jobs.
// One subscription per handle (a job process listens through its runner, src/db/ipc-listener.ts) hands each key to its waiters.
// A wake is a hint to read the row again, never the data. While the subscription is not listening (SQLite, which has no NOTIFY;
// a Postgres connection that is down or not yet listening) a wake may be missed: the waits then poll as before, and a drop of the
// connection wakes every waiter, so none sits out its long fallback.
import type { Db, Subscription } from "../../db/index.ts";
import { WAKE_CHANNEL, wakeKeysOf } from "./park.ts";

type Hub = { sub: Subscription | null; fns: Map<string, Set<() => void>> };

/** The subscription of each handle and its waiters by key, opened at the first wait and kept for the handle's life. */
const hubs = new WeakMap<Db, Hub>();

function deliver(h: Hub, payload: string | null): void {
  // Null: the connection was opened again and some wakes may have been missed, so every waiter looks again.
  const fns = payload === null ? [...h.fns.values()].flatMap((s) => [...s]) : wakeKeysOf(payload).flatMap((k) => [...(h.fns.get(k) ?? [])]);
  for (const fn of new Set(fns)) {
    try {
      fn();
    } catch (e) {
      console.warn(`jobs: a wake waiter failed: ${(e as Error).message}`);
    }
  }
}

function hubOf(db: Db): Hub {
  let h = hubs.get(db);
  if (!h) {
    const hub: Hub = { sub: null, fns: new Map() };
    hubs.set(db, hub);
    // Background: the waits keep their own timers, and a handle that waits for nothing must not be kept alive by it. When the
    // connection stops listening every waiter is woken, so a wait armed with its long fallback looks again and polls from then on.
    hub.sub = db.listen(WAKE_CHANNEL, (p) => deliver(hub, p), { background: true, onListening: (on) => { if (!on) deliver(hub, null); } });
    h = hub;
  }
  return h;
}

/**
 * Calls `fn` on every wake of one of `keys`, and on a wake that may stand for any key (the subscription's connection was opened
 * again), until the returned function is called. Opens the handle's subscription at the first call.
 */
export function onWake(db: Db, keys: readonly string[], fn: () => void): () => void {
  const h = hubOf(db);
  for (const k of keys) {
    let s = h.fns.get(k);
    if (!s) h.fns.set(k, (s = new Set()));
    s.add(fn);
  }
  return () => {
    for (const k of keys) {
      const s = h.fns.get(k);
      if (!s) continue;
      s.delete(fn);
      if (!s.size) h.fns.delete(k);
    }
  };
}

/** Whether wakes reach this handle's waiters now; while false a wait polls at its short interval. Opens the subscription at the first call. */
export function wakeListening(db: Db): boolean {
  return hubOf(db).sub?.listening() ?? false;
}

/**
 * A wait on wake keys, held across the passes of one loop: made before the loop's first read, so a wake that comes between a
 * read and the next wait ends that wait at once. `wait(ms)` ends at a wake of one of the keys since the last wait, or after `ms`.
 */
export class WakeWatch {
  #woken = false;
  #fire: (() => void) | null = null;
  readonly #off: () => void;

  constructor(db: Db, keys: readonly string[]) {
    this.#off = onWake(db, keys, () => {
      this.#woken = true;
      this.#fire?.();
    });
  }

  /** Waits until a wake or `ms`; true when a wake ended it. */
  async wait(ms: number): Promise<boolean> {
    if (!this.#woken) {
      await new Promise<void>((resolve) => {
        const t = setTimeout(done, Math.max(0, ms));
        function done(): void {
          clearTimeout(t);
          resolve();
        }
        this.#fire = done;
      });
      this.#fire = null;
    }
    const woken = this.#woken;
    this.#woken = false;
    return woken;
  }

  off(): void {
    this.#fire?.();
    this.#off();
  }
}
