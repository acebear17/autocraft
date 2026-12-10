// One git fetch per cached clone at a time, across every process that shares the clone directory (the runner's job
// processes, the periodic container, a pod mounting the same volume). git takes no repository-wide lock for a fetch, so
// concurrent fetches into one clone each negotiate from the same refs and each download and index the history the clone
// lacks: N jobs fetching a large repository into a fresh clone do that work N times at once.
//
// The lock is a file created exclusively, kept fresh by its holder's heartbeat. Liveness is read from the heartbeat
// alone, not from a pid: the processes sharing the clone may sit in different pid namespaces (containers of one pod,
// pods on one volume). A lock whose heartbeat stopped is taken over; a holder whose event loop stalled past that point
// only lets a second fetch run beside its own, which git tolerates.
//
// The clones sit on a shared volume, so every file system call here is asynchronous: a slow one must not hold the event loop.
import { randomBytes } from "node:crypto";
import { link, mkdir, open, readdir, readFile, rename, stat, unlink, utimes, writeFile, type FileHandle } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";

/** The fetch lock's file name inside a clone. */
export const FETCH_LOCK = "autocraft-fetch.lock";

export type FetchLockOpts = { pollMs?: number; heartbeatMs?: number; staleMs?: number; maxWaitMs?: number };

const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
const ignore = (): void => {};

/**
 * Runs `fn` while holding the lock file `path`, waiting for any other holder first. The lock only saves work, so `fn` runs
 * without it when it could not be taken: after `maxWaitMs` (60 s) of waiting, or when the file system refuses the lock file.
 * `held` tells `fn` which: work that is safe only under the lock (removing what another fetch may still be writing) checks it.
 */
export async function withFileLock<T>(path: string, fn: (held: boolean) => Promise<T>, o: FetchLockOpts = {}): Promise<T> {
  let release: (() => Promise<void>) | null = null;
  try {
    release = await acquire(path, o);
  } catch (e) {
    warnOnce(path, e);
  }
  try {
    return await fn(release !== null);
  } finally {
    await release?.();
  }
}

let warned = false;
function warnOnce(path: string, e: unknown): void {
  if (warned) return;
  warned = true;
  console.warn(`fetch lock ${path} unavailable, fetching without it: ${(e as Error).message ?? e}`);
}

/** When this process last released each lock, for the hand-over to waiters. */
const released = new Map<string, number>();

async function acquire(path: string, o: FetchLockOpts): Promise<(() => Promise<void>) | null> {
  const poll = o.pollMs ?? 200, beat = o.heartbeatMs ?? 5_000, stale = o.staleMs ?? 30_000;
  const until = Date.now() + (o.maxWaitMs ?? 60_000);
  // Waiters mark this file each time they look; a process that just released the lock while others wait lets one of
  // them take it before trying again, so a loop of fetches cannot keep it from them.
  const waiting = `${path}.waiting`;
  await mkdir(dirname(path), { recursive: true });
  const token = randomBytes(8).toString("hex");
  if (Date.now() - (released.get(path) ?? 0) < 1_000 && Date.now() - await mtimeOf(waiting) < 1_000) await sleep(2 * poll + Math.floor(Math.random() * poll));
  for (;;) {
    const release = await create(path, token, beat);
    if (release) return release;
    if (await takeOver(path, stale)) continue;
    if (Date.now() >= until) return null;
    // Only the hand-over is lost when the mark cannot be written.
    await writeFile(waiting, "").catch(ignore);
    await sleep(poll + Math.floor(Math.random() * poll));
  }
}

/** The lock file made with `token`, and its release; null when another holder has it. */
async function create(path: string, token: string, beat: number): Promise<(() => Promise<void>) | null> {
  let fh: FileHandle;
  try {
    fh = await open(path, "wx");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return null;
    throw e;
  }
  try {
    await fh.write(token);
    // The heartbeat's clock, not the file server's: a skewed server clock must not make a new lock look stale.
    const now = new Date();
    await utimes(path, now, now);
  } catch (e) {
    await fh.close().catch(ignore);
    await unlink(path).catch(ignore); // gone already
    throw e;
  }
  await fh.close();
  // A beat still waiting on the file server is not joined by another: stuck calls do not pile up.
  let beating: Promise<void> | null = null;
  const timer = setInterval(() => {
    if (beating) return;
    const now = new Date();
    // Taken over or removed: the release below finds out.
    beating = utimes(path, now, now).catch(ignore).finally(() => { beating = null; });
  }, beat);
  timer.unref();
  return async () => {
    clearInterval(timer);
    released.set(path, Date.now());
    try {
      if (await readFile(path, "utf8") === token) await unlink(path);
    } catch {
      // already gone
    }
  };
}

/**
 * Removes the lock when its heartbeat stopped. It is first renamed to a name of this process's own, so of two waiters
 * that both found it stale only one gets it; that one checks the file it got is still the stale one, and puts back a
 * lock made in between.
 */
async function takeOver(path: string, stale: number): Promise<boolean> {
  if (Date.now() - await mtimeOf(path) <= stale) return false;
  const mine = `${path}.stale-${randomBytes(4).toString("hex")}`;
  try {
    await rename(path, mine);
  } catch {
    return !await exists(path); // released or taken over by another waiter: try again at once
  }
  try {
    if (Date.now() - (await stat(mine)).mtimeMs <= stale) await link(mine, path);
  } catch {
    // a newer lock is already in place
  }
  await unlink(mine).catch(ignore); // gone already
  return true;
}

async function mtimeOf(path: string): Promise<number> {
  try {
    return (await stat(path)).mtimeMs;
  } catch {
    return Number.NEGATIVE_INFINITY;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** How long a finished fetch is remembered for waiters that asked before it started. */
const REMEMBER_MS = 10 * 60_000;

/**
 * Whether a fetch with these exact arguments started after `since` and succeeded: it brought what a caller asking at
 * `since` would have got. Read under the clone's lock.
 */
export async function fetchedSince(record: string, key: string, since: number): Promise<boolean> {
  const at = (await readRecord(record))[key];
  return at !== undefined && at > since;
}

/** Notes a successful fetch with these arguments that started at `started`. Written under the clone's lock. */
export async function noteFetched(record: string, key: string, started: number): Promise<void> {
  const now = Date.now();
  const kept = Object.fromEntries(Object.entries(await readRecord(record)).filter(([, at]) => now - at < REMEMBER_MS));
  kept[key] = started;
  try {
    const tmp = `${record}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(kept));
    await rename(tmp, record);
  } catch {
    // only a later identical fetch is lost
  }
}

async function readRecord(record: string): Promise<Record<string, number>> {
  try {
    const v: unknown = JSON.parse(await readFile(record, "utf8"));
    return v && typeof v === "object" ? (v as Record<string, number>) : {};
  } catch {
    return {};
  }
}

/**
 * Age past which a git lock file or temporary pack in a clone is a leftover of a killed git process: git holds its locks for
 * moments, and a fetch's temporary pack lives only while that fetch runs. The clones outlive the processes (a persistent
 * volume), so without this a SIGKILLed git would leave the clone refusing ref updates for good.
 */
export const LEFTOVER_MS = 2 * 60_000;

/** Removes the git lock file `path` named in an "Unable to create '…lock'" error when it is inside `dir` and a leftover. */
export async function clearLeftoverLock(dir: string, path: string, now = Date.now()): Promise<boolean> {
  const p = resolve(dir, path), root = resolve(dir) + sep;
  if (!p.startsWith(root) || !p.endsWith(".lock") || basename(p) === FETCH_LOCK) return false;
  try {
    if (now - (await stat(p)).mtimeMs <= LEFTOVER_MS) return false;
    await unlink(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Removes the temporary loose-object files (`objects/??/tmp_obj_*`) a git process killed while writing an object left in the
 * clone, once they are older than `maxAgeMs` (a fetch's time limit: no running fetch is still writing them).
 */
export async function sweepLooseLeftovers(dir: string, maxAgeMs: number, now = Date.now()): Promise<number> {
  const objects = join(dir, "objects");
  let fans: string[];
  try {
    fans = (await readdir(objects)).filter((n) => /^[0-9a-f]{2}$/.test(n));
  } catch {
    return 0;
  }
  let removed = 0;
  for (const fan of fans) {
    let names: string[];
    try {
      names = (await readdir(join(objects, fan))).filter((n) => n.startsWith("tmp_obj_"));
    } catch {
      continue;
    }
    for (const n of names) {
      const p = join(objects, fan, n);
      try {
        if (now - (await stat(p)).mtimeMs <= maxAgeMs) continue;
        await unlink(p);
        removed++;
      } catch {
        // gone already
      }
    }
  }
  return removed;
}

/**
 * Removes what an interrupted fetch left in the clone: its temporary pack files and the .keep file that holds its pack
 * back from repacking. Run under the clone's fetch lock, so no fetch of ours is writing them.
 */
export async function sweepInterruptedFetch(dir: string, now = Date.now()): Promise<void> {
  const packs = join(dir, "objects", "pack");
  let names: string[];
  try {
    names = await readdir(packs);
  } catch {
    return;
  }
  for (const n of names) {
    const p = join(packs, n);
    try {
      if (now - (await stat(p)).mtimeMs <= LEFTOVER_MS) continue;
      if (/^tmp_(pack|idx|rev)_/.test(n) || (n.endsWith(".keep") && (await readFile(p, "utf8")).startsWith("fetch-pack"))) await unlink(p);
    } catch {
      // gone already
    }
  }
}
