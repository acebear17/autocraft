// A read of one item from GitHub that a person waits for (MCP read_item and get_item, a command on an item the mirror lacks): it
// is queued as a sync request, which the periodic process's re-read lane reads (src/github/webhooks.ts drainSyncRequests). The process
// that asks never writes the mirror itself.
import type { Db } from "../db/index.ts";
import { hasSyncRequests, loadItemReads, requestReadsAfter } from "../data/mirror/index.ts";

const refText = (r: { repo: string; number: number }): string => `${r.repo}#${r.number}`;

/** How often a wait calls its `tick`, as the workspace tools' wait does (src/build/agent-workspaces.ts awaitCall). */
export const READ_TICK_MS = 15_000;

/**
 * How a caller waits: `signal` is the caller going away (the wait ends early and gives what it has), `tick` is called about every
 * `tickMs` (default READ_TICK_MS) while it waits, so an idle HTTP reply stays open behind proxies.
 */
export type ReadWait = { signal?: AbortSignal; tick?: () => void; tickMs?: number };

/** A pause of `ms` that ends early once `signal` aborts; it never rejects. */
const pause = (ms: number, signal?: AbortSignal): Promise<void> => new Promise((resolve) => {
  if (signal?.aborted) return resolve();
  const t = setTimeout(done, ms);
  function done(): void { clearTimeout(t); signal?.removeEventListener("abort", done); resolve(); }
  signal?.addEventListener("abort", done, { once: true });
});

/** Calls `o.tick` once `o.tickMs` passed since it was made or last ticked; one beat paces a whole wait. */
const beatOf = (o: ReadWait | undefined): (() => void) => {
  const tick = o?.tick, every = o?.tickMs ?? READ_TICK_MS;
  if (!tick) return () => {};
  let last = Date.now();
  return () => { if (Date.now() - last >= every) { last = Date.now(); tick(); } };
};

/**
 * Queues a read of the item from GitHub that starts after `after` unless one is queued (the re-read lane reads it), and waits
 * up to `waitMs` for it, or until `o.signal` aborts, calling `o.tick` while it waits. A request that was there before may be a read
 * under way at the call, which started too early: once it is gone, another is queued. A call queues at most one: the drain also drops
 * a read that gave no copy, so once that one is gone the wait ends. The item's last read, whether it is that new, and `queued`: a read
 * is still asked for (a wait that ends early leaves it queued, so the drain still reads the item).
 */
export async function readAfter(db: Db, r: { repo: string; number: number }, after: Date, waitMs: number, o?: ReadWait): Promise<{ readAt: string | null; fresh: boolean; queued: boolean }> {
  return await waitRead(db, r, after, waitMs, o?.signal, beatOf(o));
}

async function waitRead(db: Db, r: { repo: string; number: number }, after: Date, waitMs: number, signal: AbortSignal | undefined, beat: () => void): Promise<{ readAt: string | null; fresh: boolean; queued: boolean }> {
  const ref = refText(r);
  const ask = () => db.fresh(() => requestReadsAfter(db, [{ ref, after: after.toISOString() }], new Date().toISOString()));
  const lastRead = async (): Promise<string | null> => (await db.fresh(() => loadItemReads(db, [r]))).get(ref) ?? null;
  // Freshness is by requestReadsAfter's rule: a read that started after `after`.
  const isFresh = (at: string | null): boolean => at !== null && Date.parse(at) > after.getTime();
  const until = Date.now() + waitMs;
  const first = await ask();
  let queued = first.stale.length > 0, own = first.asked.length > 0;
  while (queued && Date.now() < until && !signal?.aborted) {
    beat();
    await pause(Math.min(500, until - Date.now()), signal);
    if (signal?.aborted) break;
    if (own) {
      queued = (await db.fresh(() => hasSyncRequests(db, r))) && !isFresh(await lastRead());
    } else {
      const next = await ask();
      queued = next.stale.length > 0;
      own = next.asked.length > 0;
    }
  }
  const readAt = await lastRead();
  const fresh = isFresh(readAt);
  return { readAt, fresh, queued: !fresh && queued };
}

/** How long a person's request waits for the read of an item the mirror lacks. */
export const MISSING_READ_WAIT_MS = 20_000;
/** How long after that read the caller looks for the item: the item core's row comes from the mirror write's events right after it commits. */
const SETTLE_MS = 2_000;

/**
 * An item the mirror has no copy of that a person named: reads it from GitHub through the drain (readAfter, where any read at all
 * will do, so an item read before is not queued again), then looks for it with `load` for a moment. `pending`: the read did not
 * finish in `waitMs`, or `o.signal` aborted before the read finished or before the item showed up; else a null `found` means GitHub
 * gave no copy, or the copy is of an item AutoCraft does not take up. `o.tick` is paced over the read and the look that follows it together.
 */
export async function readMissing<T>(db: Db, r: { repo: string; number: number }, load: () => Promise<T | null>, waitMs: number, o?: ReadWait): Promise<{ found: T | null; pending: boolean }> {
  const signal = o?.signal, beat = beatOf(o);
  const read = await waitRead(db, r, new Date(0), waitMs, signal, beat);
  if (!read.fresh) return { found: null, pending: read.queued };
  const until = Date.now() + SETTLE_MS;
  for (;;) {
    const found = await db.fresh(load);
    if (found !== null) return { found, pending: false };
    if (Date.now() >= until) return { found: null, pending: false };
    // The caller left before the item core's row showed up: the item may still come, so this is no "no copy".
    if (signal?.aborted) return { found: null, pending: true };
    beat();
    await pause(Math.min(200, Math.max(1, until - Date.now())), signal);
  }
}
