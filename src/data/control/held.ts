// The process's last reading of the control tables on a handle (the settings rows and the tracked repos), shared by every job
// and pass the process runs on that handle, so a step reads them again only once they changed (M05 control-a).
//
// Postgres only. A reading is current while the handle listens on the `settings` notification channel, no notification arrived
// and no write to the settings table on the handle began since it was read, and it is younger than SAFETY_MS. The channel is
// notified at the commit of every settings write except the bookkeeping keys, through the `settings` topic or, for the build
// switches, the `build-features` topic (src/db/live.ts NOTIFY_CHANNELS), and of every tracked-repo write; a bookkeeping key is served from a reading younger than BOOKKEEPING_MS only, the
// bound a running job's snapshot has always had. A reading made inside a transaction is not kept: it may hold that
// transaction's own uncommitted writes. SQLite has no notifications, and its statements cost no round trip: nothing is held there.
import type { Db, Subscription } from "../../db/index.ts";
import { isBookkeepingSetting } from "../../db/live.ts";
import { outsideJob } from "../../runner/job-scope.ts";

/** A reading no notification invalidated is read again after this long anyway, in case one was lost. */
export const SAFETY_MS = 30_000;
/** How old a reading may be to serve a bookkeeping key, whose writes notify nobody. */
export const BOOKKEEPING_MS = 5000;

/** One reading: the settings rows by key, or the tracked repos' rows. */
export type Held<T> = { value: T; at: number };

type TrackedRow = { name: string; pipeline: number | string; switched_by: string | null; switched_at: string | null; added_by: string | null; added_at: string | null };

type Watch = {
  sub: Subscription | null;
  /** Bumped by every notification, every change of `listening()` and every settings write on the handle. */
  gen: number;
  settings: (Held<ReadonlyMap<string, string | null>> & { gen: number }) | null;
  tracked: (Held<readonly TrackedRow[]> & { gen: number }) | null;
};

const watches = new WeakMap<object, Watch>();

function watchOf(db: Db): Watch {
  let w = watches.get(db);
  if (w) return w;
  const made: Watch = { sub: null, gen: 0, settings: null, tracked: null };
  watches.set(db, made);
  if (db.dialect === "postgres") {
    // The listening connection is the process's, not the job's that happened to read first.
    made.sub = outsideJob(() => db.listen("settings", () => { made.gen++; }, { background: true, onListening: () => { made.gen++; } }));
  }
  return made;
}

/**
 * The mark a reading of the control tables takes before it starts, for holdSettings and holdTracked; null when a reading made now
 * may not be kept (SQLite, not listening, inside a transaction).
 */
export function readingMark(db: Db): number | null {
  if (db.transaction()) return null;
  const w = watchOf(db);
  return w.sub?.listening() ? w.gen : null;
}

/** Keeps a settings reading made from `mark` on; dropped when something changed while it was read. */
export function holdSettings(db: Db, mark: number | null, value: ReadonlyMap<string, string | null>): void {
  const w = watchOf(db);
  if (mark === null || mark !== w.gen) return;
  w.settings = { value: new Map(value), at: Date.now(), gen: mark };
}

/** Keeps a reading of every tracked repo's row made from `mark` on; dropped when something changed while it was read. */
export function holdTracked(db: Db, mark: number | null, value: readonly TrackedRow[]): void {
  const w = watchOf(db);
  if (mark === null || mark !== w.gen) return;
  w.tracked = { value: [...value], at: Date.now(), gen: mark };
}

const current = <T>(w: Watch, h: (Held<T> & { gen: number }) | null, maxMs: number): Held<T> | undefined =>
  h && h.gen === w.gen && w.sub?.listening() && Date.now() - h.at < maxMs ? h : undefined;

/**
 * The switches that stop work (the pipeline, the item core): a read that names one always goes to the table, so an Off is seen at once
 * even when the listening connection died without a word, and the safety re-read has not come yet.
 */
const KILL_SWITCHES = ["pipeline_enabled", "core_v2"];

/**
 * The held settings reading when it is current for `keys` (any non-bookkeeping key when none are named; `"all"`: every key, the
 * bookkeeping ones included); undefined inside a transaction, which reads the table, and for a kill switch. Callers must not change
 * the map.
 */
export function processSettings(db: Db, keys: readonly string[] | "all" = []): Held<ReadonlyMap<string, string | null>> | undefined {
  if (db.transaction() || (keys !== "all" && keys.some((k) => KILL_SWITCHES.includes(k)))) return undefined;
  const w = watches.get(db);
  if (!w) { watchOf(db); return undefined; }
  return current(w, w.settings, keys === "all" || keys.some(isBookkeepingSetting) ? BOOKKEEPING_MS : SAFETY_MS);
}

/** The held tracked repos' rows when current; undefined inside a transaction. */
export function processTracked(db: Db): readonly TrackedRow[] | undefined {
  if (db.transaction()) return undefined;
  const w = watches.get(db);
  if (!w) { watchOf(db); return undefined; }
  return current(w, w.tracked, SAFETY_MS)?.value;
}

/** Drops the readings held on `db`: a write to the settings table or the tracked repos began on it. */
export function dropHeld(db: object): void {
  const w = watches.get(db);
  if (w) w.gen++;
}
