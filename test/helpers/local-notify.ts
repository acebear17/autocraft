// An in-process stand-in for Postgres LISTEN/NOTIFY on a SQLite test handle, whose own `listen` returns null (its processes poll):
// the returned handle's `listen` and `notify` share one bus, so code that waits on notifications (the job wakes, the workspace
// relay) runs its listening path in a SQLite test. A notify inside a write transaction is delivered after its commit, as Postgres
// sends it; every subscription is listening at once. A Postgres handle, which has the real thing, is returned as it is.
import type { Db, ListenOptions, Subscription } from "../../src/db/index.ts";

export function withLocalNotify<T extends Db>(db: T): T {
  if (db.dialect === "postgres") return db;
  const subs = new Map<string, Set<(payload: string | null) => void>>();
  const deliver = (channel: string, payload: string): void => {
    // After the current turn, as a notification arrives on its own connection.
    setImmediate(() => { for (const fn of [...(subs.get(channel) ?? [])]) fn(payload); });
  };
  const listen = (channel: string, fn: (payload: string | null) => void, o?: ListenOptions): Subscription => {
    let s = subs.get(channel);
    if (!s) subs.set(channel, (s = new Set()));
    const entry = (p: string | null): void => fn(p);
    s.add(entry);
    queueMicrotask(() => o?.onListening?.(true));
    return { listening: () => true, off: () => { subs.get(channel)?.delete(entry); } };
  };
  const notify = async (channel: string, payload: string): Promise<void> => {
    if (db.inTransaction("write")) db.afterCommit(() => deliver(channel, payload));
    else deliver(channel, payload);
  };
  return new Proxy(db, {
    get: (t, k) => {
      if (k === "listen") return listen;
      if (k === "notify") return notify;
      const v = Reflect.get(t, k) as unknown;
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    },
  });
}

/**
 * The handle as a process whose wakes do not reach it (its own `listen` returns null, as on SQLite, or a Postgres connection that
 * is down): its waits poll every allocation.pollMs. For a test of that path, or one that moves the clock by hand, which a wait on
 * wakes (read at its fallback) does not follow.
 */
export function withoutListen<T extends Db>(db: T): T {
  return new Proxy(db, {
    get: (t, k) => {
      if (k === "listen") return () => null;
      const v = Reflect.get(t, k) as unknown;
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    },
  });
}
