// Job processes started by the runner listen through it: the runner's one listening connection serves the LISTENs of all
// its job processes over each child's IPC channel, so a job process holds its pool connection and no listening connection.
import type { ChildProcess } from "node:child_process";
import { envVar } from "../env.ts";
import type { Listener } from "./handle.ts";
import type { Db, ListenOptions, Subscription } from "./index.ts";

/** Set to "parent" by the runner for its job processes; "self" in the runner's own environment keeps every job on a listening connection of its own. */
export const LISTEN_VIA_ENV = "AUTOCRAFT_LISTEN_VIA";

/** Channel names a handle may listen on: plain lower-case identifiers, so LISTEN needs no quoting. */
export const CHANNEL = /^[a-z][a-z0-9_]{0,62}$/;

const KIND = "db-listen";
type ToParent = { k: typeof KIND; op: "listen" | "unlisten"; channel: string };
type ToChild = { k: typeof KIND; op: "state"; channel: string; on: boolean } | { k: typeof KIND; op: "note"; channel: string; payload: string | null };

const isMessage = (m: unknown): m is { k: string; op: string; channel: string } =>
  typeof m === "object" && m !== null && (m as { k?: unknown }).k === KIND && typeof (m as { channel?: unknown }).channel === "string";

/** Whether this process listens through the process that started it: asked for, and an IPC channel to it is open. */
export function listensViaParent(): boolean {
  return envVar("LISTEN_VIA") === "parent" && typeof process.send === "function" && process.connected;
}

/** Whether the runner starts its job processes listening through it (not when its environment sets LISTEN_VIA_ENV=self). */
export function forwardsListens(db: Db): boolean {
  return db.dialect === "postgres" && envVar("LISTEN_VIA") !== "self";
}

/** Subscriptions that keep the process alive, over every handle's parentListener: the IPC channel is one for all of them. */
let channelHolds = 0;
const holdChannel = (delta: number): void => {
  channelHolds += delta;
  if (channelHolds > 0) process.channel?.ref();
  else process.channel?.unref();
};

/**
 * The listener of a job process that listens through its parent (listensViaParent), with pgListener's semantics: a channel
 * is listening once the parent's LISTEN for it is in effect, a null payload means the parent's connection was opened again
 * and notifications may be lost, and a subscription that is not `background` keeps the process alive (it holds the IPC
 * channel). When the parent goes away, every subscription moves to `own()`, a listening connection of this process, and each
 * channel gets a null payload once its LISTEN is in effect there.
 */
export function parentListener(own: () => Listener): Listener {
  type Entry = { fn: (payload: string | null) => void; o: ListenOptions | undefined; sub: Subscription | null };
  const fns = new Map<string, Set<Entry>>();
  /** Channels whose LISTEN the parent says is in effect. */
  const active = new Set<string>();
  /** The listener after the parent went away. */
  let mine: Listener | null = null;
  let closed = false, waits = 0;

  /** Moves this listener's count of waiting subscriptions by `delta`, and the process's hold on the channel with it. */
  const hold = (delta: number): void => {
    waits += delta;
    if (!mine) holdChannel(delta);
  };
  const send = (op: ToParent["op"], channel: string): void => {
    if (mine || !process.connected) return;
    // A failed send means the parent is gone: 'disconnect' follows.
    process.send!({ k: KIND, op, channel } satisfies ToParent, undefined, undefined, () => undefined);
  };
  const dispatch = (channel: string, payload: string | null): void => {
    for (const e of [...fns.get(channel) ?? []]) {
      try { e.fn(payload); } catch (err) { console.warn(`db: listener of ${channel} failed: ${(err as Error).message}`); }
    }
  };
  const setActive = (channel: string, on: boolean): void => {
    if (on === active.has(channel)) return;
    if (on) active.add(channel);
    else active.delete(channel);
    for (const e of [...fns.get(channel) ?? []]) {
      try { e.o?.onListening?.(on); } catch (err) { console.warn(`db: listening watcher of ${channel} failed: ${(err as Error).message}`); }
    }
  };
  const onMessage = (m: unknown): void => {
    if (mine || !isMessage(m) || !fns.has(m.channel)) return;
    const msg = m as ToChild;
    if (msg.op === "state") setActive(msg.channel, msg.on);
    else if (msg.op === "note") dispatch(msg.channel, msg.payload);
  };
  const detach = (): void => {
    process.off("message", onMessage);
    process.off("disconnect", onDisconnect);
  };
  function onDisconnect(): void {
    detach();
    if (closed || mine) return;
    console.warn("db: the parent process's listening is gone; listening on a connection of this process");
    for (const ch of [...active]) setActive(ch, false);
    const l = mine = own();
    const resync = new Set(fns.keys());
    for (const [ch, set] of fns) {
      for (const e of set) {
        e.sub = l.listen(ch, e.fn, {
          background: e.o?.background,
          onListening: (on) => {
            e.o?.onListening?.(on);
            if (on && resync.delete(ch)) dispatch(ch, null);
          },
        });
      }
    }
  }
  process.on("message", onMessage);
  process.on("disconnect", onDisconnect);
  hold(0);

  return {
    listen(channel, fn, o) {
      if (!CHANNEL.test(channel)) throw new Error(`db: bad channel name ${channel}`);
      if (closed) throw new Error("db: the handle is closed");
      const e: Entry = { fn, o, sub: mine ? mine.listen(channel, fn, o) : null };
      let set = fns.get(channel);
      const first = !set;
      if (!set) fns.set(channel, set = new Set());
      set.add(e);
      const waiting = !o?.background;
      if (waiting) hold(1);
      if (first) send("listen", channel);
      return {
        listening: () => (mine ? e.sub?.listening() ?? false : active.has(channel)),
        off: () => {
          if (!set.delete(e)) return;
          e.sub?.off();
          if (waiting) hold(-1);
          if (set.size || fns.get(channel) !== set) return;
          fns.delete(channel);
          active.delete(channel);
          send("unlisten", channel);
        },
      };
    },
    async close() {
      closed = true;
      detach();
      for (const ch of fns.keys()) send("unlisten", ch);
      fns.clear();
      active.clear();
      hold(-waits);
      await mine?.close();
    },
  };
}

/**
 * Serves the LISTENs of `child`, started with an 'ipc' stdio entry and LISTEN_VIA_ENV=parent, from `db`'s listener until the
 * child's channel closes: each channel the child listens on is one background subscription here, whose notifications, null
 * payloads (this listener's connection opened again) and listening changes are sent to the child. Every handle of the child
 * listens and unlistens a channel on its own, so the subscription lasts while any of them listens.
 */
export function forwardListens(db: Db, child: ChildProcess): void {
  const subs = new Map<string, { sub: Subscription; handles: number }>();
  const send = (m: ToChild): void => {
    if (child.connected) child.send(m, undefined, undefined, () => undefined);
  };
  const onMessage = (m: unknown): void => {
    if (!isMessage(m)) return;
    const channel = m.channel, op = (m as ToParent).op;
    const cur = subs.get(channel);
    if (op === "unlisten") {
      if (!cur || --cur.handles > 0) return;
      cur.sub.off();
      subs.delete(channel);
      return;
    }
    if (op !== "listen") return;
    if (cur) {
      cur.handles++;
      // The new handle learns the state the others already have.
      if (cur.sub.listening()) send({ k: KIND, op: "state", channel, on: true });
      return;
    }
    let sub: Subscription | null;
    try {
      sub = db.listen(channel, (payload) => send({ k: KIND, op: "note", channel, payload }), { background: true, onListening: (on) => send({ k: KIND, op: "state", channel, on }) });
    } catch (e) {
      console.warn(`db: a job's listen on ${channel} refused: ${(e as Error).message}`);
      return;
    }
    if (!sub) return;
    subs.set(channel, { sub, handles: 1 });
    if (sub.listening()) send({ k: KIND, op: "state", channel, on: true });
  };
  const end = (): void => {
    child.off("message", onMessage);
    for (const s of subs.values()) s.sub.off();
    subs.clear();
  };
  child.on("message", onMessage);
  child.once("disconnect", end);
  child.once("exit", end);
}
