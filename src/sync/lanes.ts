// The sync lanes of the periodic process (`autocraft-server periodic`, src/periodic.ts): three loops, each with its own GitHub
// client and its own share of the rate budget, so webhook re-reads and new items never wait behind a bulk poll.
//  - re-read: every REREAD_EVERY_MS the items webhook deliveries named are read again (src/github/webhooks.ts drainSyncRequests),
//    and every NEW_ITEMS_EVERY_MS the new items the mirror lacks are queued first (mirror.ts queueNewItems); the drain reads
//    items the mirror does not have yet first. It reads down to SYNC_RESERVE.
//  - bulk: the poll (search pages and the hourly catch-up, under the incremental sync's lock), then REST_MS of rest; beside it, in a
//    loop of its own, the daily reconcile of one repo when one is due (every RECONCILE_CHECK_MS), which gives way to the poll. Its requests stop at BULK_RESERVE, so the re-read lane keeps REREAD_SHARE points
//    the bulk work cannot spend, and pause while the re-read lane is behind (rereadBehind): the oldest request the drain takes
//    first is older than REREAD_TARGET_MS. They go on once it caught up.
//  - chores: the chores after the old sync run (mirror.ts syncChores) with the default-branch CI poll on its own 30 s timer, every
//    CHORES_EVERY_MS after the last round ends, and on SQLite the daily snapshot (deploy/backup.sh) once the newest is a day old.
// Each round is metered as a path (`lane:reread`, `lane:bulk`, `lane:chores`, src/db/path-meter.ts) with the lane's queue age:
// for the re-read lane the oldest request it takes first, for the others the time since their previous round started.
import { execFile } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { Db } from "../db/index.ts";
import { isFenced } from "../db/fence.ts";
import { metered, noteUnits } from "../db/path-meter.ts";
import { exclusive } from "../async-seq.ts";
import { SYNC_REQUESTS_CHANNEL, syncQueue } from "../data/mirror/index.ts";
import {
  acquireLock, Client, fullLockPath, lockHeld, lockPath, lowPriority, MAIN_CI_CHECK_MS, POLL_BUDGET_MS, pollPass, queueNewItems, reconcileNext,
  seedRate, SYNC_RESERVE, syncChores, type Chore, type Querier, type WaitingQuerier,
} from "../mirror.ts";

export type LaneName = "reread" | "bulk" | "chores";
export const LANES: readonly LaneName[] = ["reread", "bulk", "chores"];
/** The path each lane's rounds are metered under (src/db/path-meter.ts PATHS). */
export const lanePath = (lane: LaneName): string => `lane:${lane}`;

/** The queue age the re-read lane keeps its oldest request under: bulk work pauses while it is over. */
export const REREAD_TARGET_MS = 60_000;
/** The rate-limit points above SYNC_RESERVE that only the re-read lane spends. */
export const REREAD_SHARE = 500;
/** Where the bulk lane and the chores stop and wait for the rate limit's reset. */
export const BULK_RESERVE = SYNC_RESERVE + REREAD_SHARE;

/** How often the re-read lane looks for requests; a drain that stopped at its row limit goes on at once. */
export const REREAD_EVERY_MS = 5_000;
/** How long one drain reads at most, and how many rows it takes at most. */
const REREAD_BUDGET_MS = 20_000;
const REREAD_ROWS = 100;
/** How often the re-read lane first checks GitHub for new items the mirror lacks. */
export const NEW_ITEMS_EVERY_MS = 60_000;
/** How long the bulk lane rests after a round; a poll is due at most once a minute (mirror.ts pollReason). */
const REST_MS = 60_000;
/** How often the bulk lane checks for a repo due for its daily reconcile. */
export const RECONCILE_CHECK_MS = 5 * 60_000;
/** How long the chores lane rests after a round. */
const CHORES_EVERY_MS = 60_000;
/** Longest one chore holds the chores lane: one still running after it is left to finish, and not started again until it has. */
const CHORE_MS = 15 * 60_000;
/** How long one reading of whether the re-read lane is behind serves the bulk lane's requests. */
const BEHIND_CACHE_MS = 2_000;
/** How long a paused bulk request waits before it asks again. */
const BEHIND_POLL_MS = 2_000;
/** The re-read lane counts as running while it finished a round this recently: a stopped lane never holds bulk work. */
const REREAD_ALIVE_MS = 2 * 60_000;
/**
 * Requests first queued longer ago than this hold no bulk work: the re-read lane has not managed to read them (a read that keeps
 * failing), and the poll reads their items anyway.
 */
const YIELD_WINDOW_MS = 10 * 60_000;
/** How old the newest daily snapshot may be before the chores lane takes another. */
const BACKUP_EVERY_MS = 86_400_000;

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

export type LaneOptions = {
  /** Ends every loop: a round in progress finishes, and runLanes resolves once all have. */
  signal: AbortSignal;
  /** Each lane's GitHub client (tests); default a mirror Client keeping the lane's reserve. */
  clients?: Partial<Record<LaneName, WaitingQuerier & { remaining: number | null; resetAt?: Date | null }>>;
  /** The lanes to run (default all). */
  lanes?: readonly LaneName[];
  /** Whether the chores lane takes the daily SQLite snapshot (default true; `periodic --no-backup` for a host whose timer does). */
  backup?: boolean;
  log?: (line: string) => void;
  /** Why the bulk lane polls (tests; default mirror.ts whyPoll). */
  pollReason?: () => Promise<string | null>;
  /** The chores (tests; default syncChores). */
  chores?: (db: Db, client: WaitingQuerier) => Chore[];
  /** Shorter waits (tests). */
  every?: Partial<{ reread: number; rest: number; chores: number; behindCache: number; behindPoll: number }>;
};

/** What the bulk lane knows of the re-read lane: when it last finished a round, and whether it stopped there below its reserve. */
type RereadState = { at: number; low: boolean };

const msg = (e: unknown): string => String((e as Error)?.message ?? e).slice(0, 200);

/** Waits `ms`, or less when `signal` ends it. */
async function rest(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return;
  try { await sleep(ms, undefined, { signal }); } catch { /* aborted */ }
}

/** Runs `round` until `signal` ends it, resting `gap(result)` after each; a failed round is logged, a fenced one ends the loop. */
async function loop<T>(name: string, signal: AbortSignal, log: (line: string) => void, round: () => Promise<T>, gap: (r: T | undefined) => number): Promise<void> {
  while (!signal.aborted) {
    let r: T | undefined;
    try {
      r = await round();
    } catch (e) {
      if (isFenced(e)) throw e;
      log(`${name}: ${msg(e)}`);
    }
    await rest(gap(r), signal);
  }
}

/**
 * Whether the bulk lane gives way now: the re-read lane finished a round within REREAD_ALIVE_MS and did not stop below its
 * reserve, and the oldest request it takes first (first queued within YIELD_WINDOW_MS) is older than REREAD_TARGET_MS. One
 * statement per reading, each reading kept for `cacheMs`. Where queued requests are announced (Postgres, SYNC_REQUESTS_CHANNEL),
 * a reading that found the queue empty is kept until one is: an empty queue costs no reads. A queue that holds requests is read
 * again each time, since a request starts to count with time (a CI request after CI_WAIT_CAP_MS) and as its `first_at` moves.
 */
export function rereadBehind(db: Db, state: () => RereadState | null, o: { signal: AbortSignal; cacheMs?: number; log?: (line: string) => void }): () => Promise<boolean> {
  let kept: { at: number; behind: boolean; none: boolean } | null = null;
  let paused = false;
  // Whether a request may have been queued since the last reading: one was announced, or the listener started or stopped
  // hearing announcements (one sent meanwhile is lost).
  let heard = true;
  const sub = db.listen(SYNC_REQUESTS_CHANNEL, () => { heard = true; }, { background: true, onListening: () => { heard = true; } });
  if (sub) o.signal.addEventListener("abort", () => sub.off(), { once: true });
  return async () => {
    const s = state();
    let behind = false;
    if (!o.signal.aborted && s && Date.now() - s.at <= REREAD_ALIVE_MS && !s.low) {
      const quiet = kept?.none && !heard && !!sub?.listening();
      if (kept && (quiet || Date.now() - kept.at < (o.cacheMs ?? BEHIND_CACHE_MS))) behind = kept.behind;
      else {
        heard = false;
        const now = new Date();
        const { oldest, queued } = await syncQueue(db, now, { after: new Date(now.getTime() - YIELD_WINDOW_MS) });
        behind = oldest !== null && now.getTime() - Date.parse(oldest) > REREAD_TARGET_MS;
        kept = { at: Date.now(), behind, none: !queued };
      }
    }
    if (behind !== paused) o.log?.(behind ? "bulk: paused while the re-read lane is behind" : "bulk: the re-read lane caught up; going on");
    paused = behind;
    return behind;
  };
}

/**
 * One round of the re-read lane, metered as `lane:reread` with the age of the oldest request it takes first: with `newItems` it
 * first queues the new items the mirror lacks (queueNewItems), then, when requests are queued, drains them (drainSyncRequests;
 * the drain reads items the mirror lacks first) for at most REREAD_BUDGET_MS or REREAD_ROWS rows. Returns the items it read, and
 * whether the drain took all its rows, so a backlog may remain.
 */
export async function rereadRound(db: Db, c: Querier, o: { newItems: boolean; log: (line: string) => void }): Promise<{ read: number; full: boolean }> {
  const { log } = o;
  return await metered(db, lanePath("reread"), async () => {
    const now = new Date();
    const { oldest, queued } = await syncQueue(db, now);
    noteUnits(0, { oldest: oldest === null ? 0 : Math.max(0, now.getTime() - Date.parse(oldest)) });
    let requests = queued;
    if (o.newItems) {
      // A failed check never keeps this round's re-reads back; the next one is a minute on.
      const added = await metered(db, "new-items", () => queueNewItems(db, c, new Date(), log)).catch((e: unknown): string[] => {
        if (isFenced(e)) throw e;
        log(`re-read: new items not checked: ${msg(e)}`);
        return [];
      });
      if (added.length) {
        log(`re-read: queued ${added.length} new items the mirror lacked: ${added.slice(0, 10).join(" ")}`);
        requests = true;
      }
    }
    if (!requests) return { read: 0, full: false };
    const { drainSyncRequestsCounted } = await import("../github/webhooks.ts");
    const { done, full } = await metered(db, "rereads", () => drainSyncRequestsCounted(db, c, { limit: REREAD_ROWS, budgetMs: REREAD_BUDGET_MS, reserve: SYNC_RESERVE, log }));
    noteUnits(done);
    if (done) log(`re-read: read ${done} items again`);
    return { read: done, full };
  });
}

/** The directory deploy/backup.sh writes to, or null on Postgres, whose provider keeps the backups. */
export function backupDir(env: NodeJS.ProcessEnv = process.env): string | null {
  // An empty value counts as unset, as in deploy/backup.sh and the shell loop this replaced (`:-`), also for the older name.
  const set = (name: string): string | undefined => env[`AUTOCRAFT_${name}`] || env[`CRAFT_AUTO_${name}`] || undefined;
  if (set("DB_URL")) return null;
  const data = set("DATA_DIR");
  const db = set("DB") || (data ? join(data, "mirror.db") : "");
  return set("BACKUP_DIR") ?? join(dirname(db || "."), "backups");
}

/** When the newest daily snapshot in `dir` was written (epoch ms), 0 when there is none: a restart keeps the schedule. */
export function lastBackupMs(dir: string): number {
  let names: string[];
  try { names = readdirSync(dir); } catch { return 0; }
  let last = 0;
  for (const n of names) {
    if (!/^daily-.*\.db\./.test(n)) continue;
    try { last = Math.max(last, statSync(join(dir, n)).mtimeMs); } catch { /* gone meanwhile */ }
  }
  return last;
}

/** Takes the daily snapshot (deploy/backup.sh daily 7, keeping 7); its failure is logged. */
async function takeBackup(log: (line: string) => void): Promise<void> {
  await new Promise<void>((resolve) => {
    execFile("bash", [join(ROOT, "deploy/backup.sh"), "daily", "7"], { cwd: ROOT, maxBuffer: 1 << 20 }, (e, out, err) => {
      const text = `${out}${err}`.trim();
      if (e) log(`backup: exited ${(e as { code?: unknown }).code ?? "?"}${text ? `: ${text.slice(-300)}` : ""}`);
      else if (text) log(`backup: ${text.slice(-300)}`);
      resolve();
    });
  });
}

/**
 * Runs the sync lanes until `o.signal` ends them; resolves once every loop has ended. A fenced write (this copy lost the periodic
 * lease) rejects at once: the caller exits.
 */
export async function runLanes(db: Db, o: LaneOptions): Promise<void> {
  const log = o.log ?? ((l: string) => console.log(l));
  const { signal } = o;
  const lanes = new Set(o.lanes ?? LANES);
  const every = o.every ?? {};
  const clientOf = (lane: LaneName, reserve: number) => o.clients?.[lane] ?? new Client(reserve);
  let reread: RereadState | null = null;

  const rereadLane = async (): Promise<void> => {
    const c = clientOf("reread", SYNC_RESERVE);
    let newItemsAt = 0;
    await loop("re-read", signal, log, async () => {
      await seedRate(db, c);
      const newItems = Date.now() - newItemsAt >= NEW_ITEMS_EVERY_MS && (c.remaining === null || c.remaining >= SYNC_RESERVE);
      if (newItems) newItemsAt = Date.now();
      try {
        return await rereadRound(db, c, { newItems, log });
      } finally {
        reread = { at: Date.now(), low: c.remaining !== null && c.remaining < SYNC_RESERVE };
      }
    }, (r) => (r?.full ? 0 : every.reread ?? REREAD_EVERY_MS));
  };

  const bulkLane = async (): Promise<void> => {
    const c = clientOf("bulk", BULK_RESERVE);
    const behind = rereadBehind(db, () => (lanes.has("reread") ? reread : null), { signal, cacheMs: every.behindCache, log });
    const pollMs = every.behindPoll ?? BEHIND_POLL_MS;
    const poller = lowPriority(c, { busy: behind, minRemaining: BULK_RESERVE, pollMs });
    // The reconcile runs beside the poll in a loop of its own, so a long one never holds the next poll back. It gives way to the
    // poll while that holds the sync lock, to a sync run by hand and to a full re-sync, as it always did, with a client of its own:
    // a client's rate figures follow one request at a time.
    const rc = o.clients?.bulk ?? new Client(BULK_RESERVE);
    const reconciler = lowPriority(rc, { busy: async () => lockHeld(lockPath()) || lockHeld(fullLockPath()) || await behind(), minRemaining: BULK_RESERVE, pollMs });
    let started: number | null = null;
    const polling = loop("bulk", signal, log, async () => {
      await seedRate(db, c);
      await metered(db, lanePath("bulk"), async () => {
        const t = Date.now();
        noteUnits(1, { oldest: started === null ? null : t - started });
        started = t;
        const release = acquireLock(lockPath());
        if (!release) log("poll: a sync run holds the sync lock; this pass leaves the poll to it");
        else {
          try {
            const deadline = Date.now() + POLL_BUDGET_MS;
            await pollPass(db, poller, { pastBudget: () => signal.aborted || Date.now() >= deadline, ...(o.pollReason && { reason: o.pollReason }) });
          } catch (e) {
            if (isFenced(e)) throw e;
            log(`poll: ${msg(e)}`);
          } finally {
            release();
          }
        }
      });
    }, () => every.rest ?? REST_MS);
    // Every RECONCILE_CHECK_MS the repo due for its daily reconcile, if any.
    const reconciling = loop("reconcile", signal, log, async () => {
      await seedRate(db, rc);
      await reconcileNext(db, reconciler, new Date(), log);
    }, () => RECONCILE_CHECK_MS);
    await Promise.all([polling, reconciling]);
  };

  const choresLane = async (): Promise<void> => {
    const c = clientOf("chores", BULK_RESERVE);
    // The default-branch poll, and the warm builds it queues, keep their own cadence while a long chore runs. Its own client:
    // a client's rate figures follow one request at a time.
    const mainCiClient = o.clients?.chores ?? new Client(BULK_RESERVE);
    const mainCi = exclusive(async () => {
      try {
        await (await import("../mainci/index.ts")).pollMainCiIfDue(db, await seedRate(db, mainCiClient));
      } catch (e) {
        // A failed read of the default branches never fails the lane; the next check asks again.
        log(`main-ci: ${msg(e)}`);
      }
    });
    const timer = setInterval(() => void mainCi.skip(), MAIN_CI_CHECK_MS);
    timer.unref();
    const chores = o.chores ? o.chores(db, c) : syncChores(db, c, c, mainCi, { compact: true });
    // Chores still running after CHORE_MS, by name: not started again until they end.
    const running = new Map<string, Promise<void>>();
    const dir = o.backup === false ? null : backupDir();
    if (o.backup !== false && dir === null) log("backup: AUTOCRAFT_DB_URL is set; no snapshots here, the database provider keeps the backups");
    let started: number | null = null;
    try {
      await loop("chores", signal, log, async () => {
        await seedRate(db, c);
        await metered(db, lanePath("chores"), async () => {
          const t = Date.now();
          noteUnits(1, { oldest: started === null ? null : t - started });
          started = t;
          for (const ch of chores) {
            if (signal.aborted) return;
            if (running.has(ch.name)) {
              log(`${ch.name}: still running from an earlier round; not started again`);
              continue;
            }
            // A chore's failure is its own; one that lost the lease ends the process (src/periodic.ts).
            const p = ch.run().catch((e: unknown) => log(`${ch.name}: ${msg(e)}`)).finally(() => running.delete(ch.name));
            running.set(ch.name, p);
            let t2: NodeJS.Timeout | undefined;
            const late = new Promise<false>((r) => { t2 = setTimeout(() => r(false), CHORE_MS); });
            try {
              if (!(await Promise.race([p.then(() => true), late]))) log(`${ch.name}: still running after ${Math.round(CHORE_MS / 1000)} s; the lane goes on without it`);
            } finally {
              clearTimeout(t2);
            }
          }
          if (dir !== null && !signal.aborted && Date.now() - lastBackupMs(dir) >= BACKUP_EVERY_MS) await takeBackup(log);
        });
      }, () => every.chores ?? CHORES_EVERY_MS);
    } finally {
      clearInterval(timer);
    }
  };

  const loops: Promise<void>[] = [];
  if (lanes.has("reread")) loops.push(rereadLane());
  if (lanes.has("bulk")) loops.push(bulkLane());
  if (lanes.has("chores")) loops.push(choresLane());
  await Promise.all(loops);
}
