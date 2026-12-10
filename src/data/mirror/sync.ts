// Sync bookkeeping: `sync_state`, runs, requests and repo failures (M02 mirror-b).
// Every write here is a row write: single upserts, compare-and-sets and deletes of bookkeeping rows with no invariant across rows.
// reads: control.tracked_repos
import type { Db } from "../../db/index.ts";
import { atomically, retryRows } from "../../db/rows.ts";
import { queryDb } from "../../db/query-db.ts";
import * as kx from "../../db/kx.ts";
import { COLUMNS } from "../../db/types.ts";
import { resolveKeys, type KeySource } from "../keys.ts";
import { trackedRepo } from "../control/fragments.ts";
import type { RefKey, RepoErrorRow, RepoFailure, SyncRequestRow, SyncRunRow, SyncState } from "./types.ts";

const refKey = (repo: string, number: number): RefKey => `${repo}#${number}`;
const TWO_DAYS_MS = 2 * 86_400_000;
const iso = (ms: number): string => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");

/** The row before anything was recorded: every field null. */
const EMPTY_STATE: SyncState = {
  id: 1, org_high_water: null, full_sync_cursor: null, search_catchup_at: null, repos_refreshed_at: null, main_ci_polled_at: null, releases_polled_at: null,
  releases_offset: null, rate_remaining: null, rate_reset_at: null, points_last_run: null, full_points_last_run: null, author_ids_backfilled_at: null,
  author_ids_error: null, app_install_sweep_at: null, webhook_at: null, webhook_started_at: null, polled_at: null, poll_missed_at: null, poll_missed: null,
  deliveries_checked_at: null, deliveries_failed_at: null,
};

/** The one `sync_state` row; every field null before the first write. */
export async function loadSyncState(db: Db): Promise<SyncState> {
  const q = queryDb(db);
  return (await q.get(q.k.selectFrom("main.sync_state").select(kx.cols("sync_state")).where("id", "=", 1))) ?? { ...EMPTY_STATE };
}

/** Upserts the named columns only; an undefined field is left alone, null clears it. */
export async function saveSyncState(db: Db, patch: Partial<SyncState>): Promise<void> {
  const set = patch as Record<string, unknown>;
  const names = Object.keys(set).filter((c) => c !== "id" && set[c] !== undefined);
  if (!names.length) return;
  const known = COLUMNS.sync_state as readonly string[];
  for (const n of names) if (!known.includes(n)) throw new Error(`sync_state has no column ${n}`);
  const q = queryDb(db);
  const values = { id: 1, ...Object.fromEntries(names.map((c) => [c, set[c]])) };
  await retryRows(db, () => atomically(db, 1, async () => {
    await q.run((q.k as any).insertInto("main.sync_state").values(values).onConflict((oc: any) => oc.column("id").doUpdateSet(kx.excluded(names))));
  }));
}

/** Compare-and-set, forward only; false when the stored value is not older. */
export async function advanceOrgHighWater(db: Db, t: string): Promise<boolean> {
  const q = queryDb(db);
  return await retryRows(db, () => atomically(db, 1, async () => {
    const r = await q.run(q.k.insertInto("main.sync_state").values({ id: 1, org_high_water: t })
      .onConflict((oc) => oc.column("id").doUpdateSet(kx.excluded(["org_high_water"]))
        .where((eb) => eb.or([eb("main.sync_state.org_high_water", "is", null), eb("main.sync_state.org_high_water", "<", eb.ref("excluded.org_high_water"))]))));
    return r.changes > 0;
  }));
}

/** Inserts a run, prunes runs older than two days and returns the id in one row write. */
export async function startSyncRun(db: Db, startedAt: string): Promise<number> {
  const q = queryDb(db);
  return await retryRows(db, () => atomically(db, 2, async () => {
    const row = await q.get(q.k.insertInto("sync_runs").values({ started_at: startedAt }).returning(kx.rowid("sync_runs").as("rowid")));
    await q.run(q.k.deleteFrom("sync_runs").where("started_at", "<", iso(Date.parse(startedAt) - TWO_DAYS_MS)));
    return Number(row!.rowid);
  }));
}

/** Closes a run; only the given fields are written. */
export async function finishSyncRun(db: Db, id: number, r: { endedAt: string; mode?: string; items?: number; error?: string | null }): Promise<void> {
  const q = queryDb(db);
  const set = { ended_at: r.endedAt, ...(r.mode !== undefined ? { mode: r.mode } : {}), ...(r.items !== undefined ? { items: r.items } : {}), ...(r.error !== undefined ? { error: r.error } : {}) };
  await retryRows(db, () => atomically(db, 1, async () => {
    await q.run(q.k.updateTable("sync_runs").set(set).where(kx.rowid("sync_runs"), "=", id));
  }));
}

/** Recent runs, newest first. */
export async function loadSyncRuns(db: Db, limit: number): Promise<SyncRunRow[]> {
  const q = queryDb(db);
  return await q.all(q.k.selectFrom("sync_runs").select(["started_at", "ended_at", "mode", "items", "error"]).orderBy("started_at", "desc").limit(Math.floor(limit)));
}

/** Start of the oldest run still kept (rows older than two days are deleted), null before any run. */
export async function loadFirstSyncRunAt(db: Db): Promise<string | null> {
  const q = queryDb(db);
  return (await q.get(q.k.selectFrom("sync_runs").select((eb) => eb.fn.min<string | null>("started_at").as("t"))))?.t ?? null;
}

/** End time of the last run without an error. */
export async function loadLastSyncEnd(db: Db): Promise<string | null> {
  const q = queryDb(db);
  return (await q.get(q.k.selectFrom("sync_runs").select((eb) => eb.fn.max<string | null>("ended_at").as("t")).where("error", "is", null)))?.t ?? null;
}

/**
 * The events of re-reads nobody waits for: CI results (a commit status, a completed check suite). Every other request (an issue or
 * pull request opened or changed, a comment, a review, a read a person asked for) is read before them, until CI_WAIT_CAP_MS after
 * the item was first queued for CI (`first_at`, loadSyncRequests).
 */
export const CHECK_EVENTS: readonly string[] = ["status", "check_suite"];

/**
 * Queues re-reads. By default a ref that already has a request keeps it; with `replace` the later row of the call wins and
 * replaces the stored event and time (a webhook delivery), except that a CI event never replaces another event, so a request
 * someone waits for stays before the CI rows (loadSyncRequests). `first_at` is the request's time on insert, and a replacement
 * keeps the stored one (a row without one: its `requested_at`): the item keeps its place in line however often new deliveries
 * for it arrive, and later CI deliveries cannot restart the CI wait cap, until a read of the item removes the earlier requests
 * (removeSyncRequests, dropSyncRequestsReadBy). `requested_at` takes the incoming time, so a read sent before the latest delivery
 * leaves the row queued.
 * One row per ref in a statement.
 */
export async function queueSyncRequests(db: Db, rows: { repo: string; number: number; event: string; requestedAt: string }[], o: { replace?: boolean } = {}): Promise<void> {
  if (!rows.length) return;
  const one = new Map<string, { repo: string; number: number; event: string; requested_at: string; first_at: string }>();
  for (const r of rows) {
    const k = refKey(r.repo, r.number);
    if (o.replace || !one.has(k)) one.set(k, { repo: r.repo, number: r.number, event: r.event, requested_at: r.requestedAt, first_at: r.requestedAt });
  }
  const q = queryDb(db);
  await retryRows(db, () => q.batch([...kx.batches([...one.values()]).map((part) => q.k.insertInto("main.sync_requests").values(part)
    .onConflict((oc) => o.replace
      ? oc.columns(["repo", "number"]).doUpdateSet((eb) => ({
        requested_at: eb.ref("excluded.requested_at"),
        event: eb.case().when(eb.and([eb("main.sync_requests.event", "not in", [...CHECK_EVENTS]), eb("excluded.event", "in", [...CHECK_EVENTS])]))
          .then(eb.ref("main.sync_requests.event")).else(eb.ref("excluded.event")).end(),
        // The first time stays (a row from before the column: its request time).
        first_at: eb.fn.coalesce("main.sync_requests.first_at", "main.sync_requests.requested_at"),
      }))
      : oc.columns(["repo", "number"]).doNothing())), ...queuedNote(db)], { rows: true }));
}

/** The channel a queued sync request is announced on at its commit (Postgres; Db.listen): the re-read lane's readers listen on it. */
export const SYNC_REQUESTS_CHANNEL = "sync_requests";

/** The statement that announces queued requests on SYNC_REQUESTS_CHANNEL, sent with their insert; none on SQLite. */
const queuedNote = (db: Db) => (db.dialect === "postgres" ? [queryDb(db).k.selectNoFrom((eb) => eb.fn<unknown>("pg_notify", [eb.val(SYNC_REQUESTS_CHANNEL), eb.val("")]).as("n"))] : []);

/**
 * How long a CI request (CHECK_EVENTS) waits behind requests someone waits for, counted from when the item was first queued for CI
 * (`first_at`); past it, it is read in time order with them, so a steady stream of person rows cannot hold CI re-reads back until
 * they are dropped, however often new CI deliveries for the item arrive.
 */
export const CI_WAIT_CAP_MS = 5 * 60_000;

/**
 * Items the mirror does not have yet first (a newly opened issue or pull request, whatever event named it), then requests someone
 * waits for and CI events (CHECK_EVENTS) first queued at least CI_WAIT_CAP_MS before `now` (default the current time), then the
 * newer CI events, each oldest first by when the item was first queued (`first_at`); with `only: "person"` the requests someone
 * waits for only, never a CI event.
 */
export async function loadSyncRequests(db: Db, limit: number, o: { only?: "person"; now?: Date } = {}): Promise<SyncRequestRow[]> {
  return await queryDb(db).all(syncRequestsQuery(db, limit, o));
}

/** loadSyncRequests' statement. */
function syncRequestsQuery(db: Db, limit: number, o: { only?: "person"; now?: Date }) {
  const q = queryDb(db);
  // Stored times have no milliseconds (queueDelivery, requestReadsAfter), so the cutoff is compared as text in the same form.
  const cutoff = iso((o.now ?? new Date()).getTime() - CI_WAIT_CAP_MS);
  // A row from before `first_at` counts from its request time.
  const since = (eb: any) => eb.fn.coalesce("s.first_at", "s.requested_at");
  return q.k.selectFrom("main.sync_requests as s").select(["s.repo", "s.number", "s.event", "s.requested_at", "s.first_at"])
    .$if(o.only === "person", (b) => b.where("s.event", "not in", [...CHECK_EVENTS]))
    .orderBy((eb) => eb.case().when(eb.exists(eb.selectFrom("main.items as i").select(eb.lit(1).as("one")).whereRef("i.repo", "=", "s.repo").whereRef("i.number", "=", "s.number"))).then(1).else(0).end())
    .orderBy((eb) => eb.case().when(eb.and([eb("s.event", "in", [...CHECK_EVENTS]), eb(since(eb), ">", cutoff)])).then(1).else(0).end())
    .orderBy((eb) => since(eb))
    .orderBy("s.repo").orderBy("s.number").limit(Math.floor(limit));
}

/**
 * Deletes rows still at that request time; a request that arrived after the read stays, and its CI wait starts at its own time
 * (`first_at`), since the read just made ended the wait of the earlier ones.
 */
export async function removeSyncRequests(db: Db, rows: { repo: string; number: number; requestedAt: string }[]): Promise<void> {
  if (!rows.length) return;
  const q = queryDb(db);
  // Each request named with its time, so one queued again since stays: a row write.
  await retryRows(db, () => q.batch(kx.chunks(rows).flatMap((part) => removalOf(db, part)), { rows: true }));
}

/** removeSyncRequests' two statements for one chunk of requests. */
function removalOf(db: Db, part: readonly { repo: string; number: number; requestedAt: string }[]) {
  const q = queryDb(db);
  return [
    q.k.deleteFrom("main.sync_requests").where(kx.tupleIn(db, ["repo", "number", "requested_at"], part.map((r) => [r.repo, r.number, r.requestedAt]), ["text", "bigint", "text"])),
    // What is left for these items was queued during the read: it must not go ahead of newer requests by a time from before it.
    q.k.updateTable("main.sync_requests").set((eb) => ({ first_at: eb.ref("requested_at") }))
      .where(kx.tupleIn(db, ["repo", "number"], part.map((r) => [r.repo, r.number]), ["text", "bigint"])),
  ];
}

/**
 * One step of a drain in one round trip: the requests `done` deleted as removeSyncRequests deletes them, then the next `limit`
 * requests in loadSyncRequests' order. Without `done`, loadSyncRequests.
 */
export async function nextSyncRequests(db: Db, done: readonly { repo: string; number: number; requestedAt: string }[], limit: number, o: { only?: "person"; now?: Date } = {}): Promise<SyncRequestRow[]> {
  if (!done.length) return await loadSyncRequests(db, limit, o);
  const q = queryDb(db);
  const removals = kx.chunks(done).flatMap((part) => removalOf(db, part));
  const out = await retryRows(db, () => q.batch([...removals, syncRequestsQuery(db, limit, o)], { rows: true }));
  return out[out.length - 1]!.rows as SyncRequestRow[];
}

/**
 * Deletes the requests of `refs` queued before `readAt`: a read that started then (a poll's page, which stored the item with its
 * comments) brought what they asked for. Both times are cut to whole seconds, so a request of the second the read started in
 * stays: the read may have been sent before its delivery. A request that stays starts its CI wait at its own time (`first_at`),
 * as in removeSyncRequests. Two statements per chunk of refs, a row write.
 */
export async function dropSyncRequestsReadBy(db: Db, refs: { repo: string; number: number }[], readAt: string): Promise<void> {
  if (!refs.length) return;
  const q = queryDb(db);
  const parts = kx.chunks(refs);
  await retryRows(db, () => atomically(db, parts.length * 2, async () => {
    for (const part of parts) {
      const of = part.map((r) => [r.repo, r.number] as const);
      await q.run(q.k.deleteFrom("main.sync_requests").where(kx.tupleIn(db, ["repo", "number"], of, ["text", "bigint"])).where("requested_at", "<", readAt));
      await q.run(q.k.updateTable("main.sync_requests").set((eb) => ({ first_at: eb.ref("requested_at") }))
        .where(kx.tupleIn(db, ["repo", "number"], of, ["text", "bigint"])));
    }
  }));
}

/**
 * For each of `refs`: whether the mirror has the item, the GitHub update time it stores and whether a re-read of it is queued.
 * One statement.
 */
export async function loadStoredUpdates(db: Db, refs: { repo: string; number: number }[]): Promise<Map<RefKey, StoredUpdate>> {
  const out = new Map<RefKey, StoredUpdate>();
  if (!refs.length) return out;
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom(kx.refPairs(db, refs.map((r) => [r.repo, r.number] as const), "kk"))
    .leftJoin("main.items as i", (j) => j.onRef("i.repo", "=", "kk.repo").onRef("i.number", "=", "kk.number"))
    .leftJoin("main.sync_requests as s", (j) => j.onRef("s.repo", "=", "kk.repo").onRef("s.number", "=", "kk.number"))
    .select(["kk.repo", "kk.number", "i.number as mirrored", "i.updated_at", "i.ci_state", "i.mergeable", "i.review_decision", "i.reactions_count", "i.maintainer_can_modify", "s.requested_at"]));
  for (const r of rows) {
    out.set(refKey(r.repo, Number(r.number)), {
      mirrored: r.mirrored != null, updatedAt: r.updated_at ?? null, queued: r.requested_at != null,
      volatile: { ci_state: r.ci_state ?? null, mergeable: r.mergeable ?? null, review_decision: r.review_decision ?? null },
      reactions: r.reactions_count == null ? null : Number(r.reactions_count), maintainerCanModify: r.maintainer_can_modify == null ? null : Number(r.maintainer_can_modify),
    });
  }
  return out;
}

/** The item columns GitHub changes without moving the item's update time (CI results, mergeable state, review decision). */
export const VOLATILE_COLUMNS = ["ci_state", "mergeable", "review_decision"] as const;
export type StoredUpdate = {
  mirrored: boolean; updatedAt: string | null; queued: boolean; volatile: Record<(typeof VOLATILE_COLUMNS)[number], string | null>;
  /** The stored `reactions_count` and, of a pull request read in full, `maintainer_can_modify`: columns GitHub may change without moving the update time. */
  reactions: number | null; maintainerCanModify: number | null;
};

/**
 * Records a read of `refs` that started at `readAt` and found each item as the mirror holds it: their read time moves forward
 * (never back). One statement per batch of refs, a row write.
 */
export async function noteItemsRead(db: Db, refs: { repo: string; number: number }[], readAt: string): Promise<void> {
  // One statement that names a key twice fails on Postgres (ON CONFLICT DO UPDATE affects a row once): one entry per ref.
  const once = [...new Map(refs.map((r) => [refKey(r.repo, r.number), r])).values()];
  if (!once.length) return;
  const q = queryDb(db);
  const parts = kx.batches(once);
  await retryRows(db, () => atomically(db, parts.length, async () => {
    for (const part of parts) {
      await q.run(q.k.insertInto("main.item_reads").values(part.map((r) => ({ repo: r.repo, number: r.number, synced_at: readAt })))
        .onConflict((oc) => oc.columns(["repo", "number"]).doUpdateSet((eb) => ({ synced_at: eb.ref("excluded.synced_at") }))
          .where((eb) => eb("main.item_reads.synced_at", "<", eb.ref("excluded.synced_at")))));
    }
  }));
}

/**
 * Queues a re-read (`event`, at `at`) of each of `refs` the mirror does not have and that has none queued yet. Returns the refs it
 * queued. One read and one insert.
 */
export async function queueUnmirrored(db: Db, refs: { repo: string; number: number }[], event: string, at: string): Promise<RefKey[]> {
  if (!refs.length) return [];
  const known = await loadStoredUpdates(db, refs);
  const missing = refs.filter((r) => { const k = known.get(refKey(r.repo, r.number)); return !k || (!k.mirrored && !k.queued); });
  await queueSyncRequests(db, missing.map((r) => ({ repo: r.repo, number: r.number, event, requestedAt: at })));
  return missing.map((r) => refKey(r.repo, r.number));
}

/**
 * When the oldest of the requests a drain takes first was first queued (`first_at`, else its request time; loadSyncRequests): an item
 * the mirror does not have yet, a request someone waits for, or a CI request first queued at least CI_WAIT_CAP_MS before `now`. Null
 * when none is queued. With `after`, requests first queued at or before it are left out. One statement.
 */
export async function oldestSyncRequestAt(db: Db, now: Date, o: { after?: Date } = {}): Promise<string | null> {
  const q = queryDb(db);
  const cutoff = iso(now.getTime() - CI_WAIT_CAP_MS);
  const since = (eb: any) => eb.fn.coalesce("s.first_at", "s.requested_at");
  const row = await q.get(q.k.selectFrom("main.sync_requests as s").select((eb) => eb.fn.min<string | null>(since(eb)).as("at"))
    .where((eb) => eb.or([
      eb("s.event", "not in", [...CHECK_EVENTS]),
      eb(since(eb), "<=", cutoff),
      eb.not(eb.exists(eb.selectFrom("main.items as i").select(eb.lit(1).as("one")).whereRef("i.repo", "=", "s.repo").whereRef("i.number", "=", "s.number"))),
    ]))
    .$if(o.after !== undefined, (b) => b.where((eb) => eb(since(eb), ">", iso(o.after!.getTime())))));
  return row?.at ?? null;
}

/** oldestSyncRequestAt, and whether any request is queued at all, whatever its time: a look at the re-read queue. One statement. */
export async function syncQueue(db: Db, now: Date, o: { after?: Date } = {}): Promise<{ oldest: string | null; queued: boolean }> {
  const q = queryDb(db);
  const cutoff = iso(now.getTime() - CI_WAIT_CAP_MS);
  const since = (eb: any) => eb.fn.coalesce("s.first_at", "s.requested_at");
  const row = await q.get(q.k.selectFrom("main.sync_requests as s").select((eb) => [
    eb.fn.min<string | null>(eb.case().when(eb.and([eb.or([
      eb("s.event", "not in", [...CHECK_EVENTS]),
      eb(since(eb), "<=", cutoff),
      eb.not(eb.exists(eb.selectFrom("main.items as i").select(eb.lit(1).as("one")).whereRef("i.repo", "=", "s.repo").whereRef("i.number", "=", "s.number"))),
    ]), ...(o.after ? [eb(since(eb), ">", iso(o.after.getTime()))] : [])])).then(since(eb)).else(null).end()).as("at"),
    eb.fn.countAll<number>().as("n"),
  ]));
  return { oldest: row?.at ?? null, queued: Number(row?.n ?? 0) > 0 };
}

/** Whether any request is queued, or with `of` one for that item. */
export async function hasSyncRequests(db: Db, of?: { repo: string; number: number }): Promise<boolean> {
  const q = queryDb(db);
  return (await q.get(q.k.selectFrom("main.sync_requests").select((eb) => eb.lit(1).as("one"))
    .$if(!!of, (b) => b.where("repo", "=", of!.repo).where("number", "=", of!.number)).limit(1))) !== undefined;
}

/**
 * The refs with no read, or a read that started at or before `after` (`stale`), and those of them that had no request, which are queued
 * one (`asked`). The read times and the existing requests come in one wave; the insert is one statement. The caller stamps `tried_at`
 * of the command it asked for.
 */
export async function requestReadsAfter(db: Db, wants: { ref: RefKey; after: string }[], now: string): Promise<{ stale: RefKey[]; asked: RefKey[] }> {
  if (!wants.length) return { stale: [], asked: [] };
  const after = new Map(wants.map((w) => [w.ref, w.after]));
  const refs = [...after.keys()];
  const q = queryDb(db);
  const [reads, asked] = await db.together(() => Promise.all([
    q.all(q.k.selectFrom("main.item_reads as r").innerJoin(kx.refPairs(db, refs, "kk"), (j) => j.onRef("kk.repo", "=", "r.repo").onRef("kk.number", "=", "r.number")).select(["r.repo", "r.number", "r.synced_at"])),
    q.all(q.k.selectFrom("main.sync_requests as s").innerJoin(kx.refPairs(db, refs, "kk"), (j) => j.onRef("kk.repo", "=", "s.repo").onRef("kk.number", "=", "s.number")).select(["s.repo", "s.number"])),
  ]));
  const readAt = new Map(reads.map((r) => [refKey(r.repo, Number(r.number)), r.synced_at]));
  const has = new Set(asked.map((r) => refKey(r.repo, Number(r.number))));
  const stale = refs.filter((ref) => {
    const read = readAt.get(ref);
    return !read || Date.parse(read) <= Date.parse(after.get(ref)!);
  });
  const ask = stale.filter((ref) => !has.has(ref));
  if (stale.length) {
    const at = now.replace(/\.\d+Z$/, "Z");
    const rows = stale.map((ref) => ({ repo: ref.slice(0, ref.lastIndexOf("#")), number: Number(ref.slice(ref.lastIndexOf("#") + 1)), event: "issue_comment", requested_at: at }));
    // A queued CI row becomes a person's row, so the read someone asked for is not left behind the CI rows; its time stays.
    await retryRows(db, () => q.batch([...kx.batches(rows).map((part) => q.k.insertInto("main.sync_requests").values(part).onConflict((oc) => oc.columns(["repo", "number"]).doUpdateSet((eb) => ({
      event: eb.case().when("main.sync_requests.event", "in", [...CHECK_EVENTS]).then(eb.ref("excluded.event")).else(eb.ref("main.sync_requests.event")).end(),
    })))), ...queuedNote(db)], { rows: true }));
  }
  return { stale, asked: ask };
}

/** Upsert keeping `since` while the kind is unchanged; one row per repo in a statement (the later row of the call wins). */
export async function recordRepoFailures(db: Db, rows: RepoFailure[]): Promise<void> {
  if (!rows.length) return;
  const last = new Map(rows.map((r) => [r.repo, r]));
  const q = queryDb(db);
  await retryRows(db, () => atomically(db, 2, async () => {
    for (const part of kx.batches([...last.values()])) {
      await q.run(q.k.insertInto("main.sync_repo_errors").values(part.map((r) => ({ repo: r.repo, kind: r.kind, message: r.message, moved_to: r.movedTo, since: r.at, at: r.at })))
        .onConflict((oc) => oc.column("repo").doUpdateSet((eb) => ({
          kind: eb.ref("excluded.kind"), message: eb.ref("excluded.message"), moved_to: eb.ref("excluded.moved_to"), at: eb.ref("excluded.at"),
          since: eb.case().when("main.sync_repo_errors.kind", "=", eb.ref("excluded.kind")).then(eb.ref("main.sync_repo_errors.since")).else(eb.ref("excluded.since")).end(),
        }))));
    }
  }));
}

/** Deletes the failure rows of `repos`, only of the given kinds and only those recorded before `before`. */
export async function clearRepoFailures(db: Db, repos: string[], o: { kinds?: string[]; before?: string } = {}): Promise<void> {
  if (!repos.length || (o.kinds && !o.kinds.length)) return;
  const q = queryDb(db);
  await retryRows(db, () => atomically(db, 2, async () => {
    for (const part of kx.chunks(repos)) {
      await q.run(q.k.deleteFrom("main.sync_repo_errors").where(kx.inList(db, "repo", part))
        .$if(!!o.kinds, (b) => b.where(kx.inList(db, "kind", o.kinds!)))
        .$if(!!o.before, (b) => b.where("at", "<", o.before!)));
    }
  }));
}

/** Errors of tracked repos, oldest streak first. */
export async function loadRepoErrors(db: Db): Promise<RepoErrorRow[]> {
  const q = queryDb(db);
  return await q.all(q.k.selectFrom("main.sync_repo_errors as e").select(["e.repo", "e.kind", "e.message", "e.moved_to", "e.since", "e.at"])
    .where((eb) => trackedRepo(eb, "e.repo")).orderBy("e.since").orderBy("e.repo"));
}

/** Sync time of each item's last read. */
export async function loadItemReads(db: Db, keys: KeySource): Promise<Map<RefKey, string>> {
  return itemReadsFrom(await queryDb(db).all(itemReadsQuery(db, keys)));
}

/** loadItemReads' statement. */
export const itemReadsQuery = (db: Db, keys: KeySource) => queryDb(db).k.selectFrom("main.item_reads as r").innerJoin(resolveKeys(db, keys, "kk"), (j) => j.onRef("kk.repo", "=", "r.repo").onRef("kk.number", "=", "r.number")).select(["r.repo", "r.number", "r.synced_at"]);

/** The rows of itemReadsQuery by ref. */
export const itemReadsFrom = (rows: readonly unknown[]): Map<RefKey, string> =>
  new Map((rows as { repo: string; number: number; synced_at: string }[]).map((r) => [refKey(r.repo, Number(r.number)), r.synced_at]));

/** A webhook delivery the delivery check asked GitHub to send again. */
export type Redelivery = { guid: string; asked: number; asked_at: string | null };

/** The recorded redeliveries of these GUIDs. */
export async function loadRedeliveries(db: Db, guids: string[]): Promise<Map<string, Redelivery>> {
  const q = queryDb(db);
  const out = new Map<string, Redelivery>();
  for (const part of kx.batches([...new Set(guids)])) {
    for (const r of await q.all(q.k.selectFrom("main.webhook_redeliveries").select(["guid", "asked", "asked_at"]).where("guid", "in", part))) {
      out.set(r.guid, { guid: r.guid, asked: Number(r.asked), asked_at: r.asked_at });
    }
  }
  return out;
}

/** Records one more request for `guid` (`accepted`: GitHub took it, at `at`) and prunes rows not touched since `pruneBefore` in one row write. */
export async function noteRedelivery(db: Db, guid: string, accepted: boolean, at: string, pruneBefore: string): Promise<void> {
  const q = queryDb(db);
  await retryRows(db, () => atomically(db, 2, async () => {
    await q.run(q.k.insertInto("main.webhook_redeliveries").values({ guid, asked: 1, asked_at: accepted ? at : null, updated_at: at })
      .onConflict((oc) => oc.column("guid").doUpdateSet((eb) => ({
        asked: eb("main.webhook_redeliveries.asked", "+", 1),
        updated_at: eb.ref("excluded.updated_at"),
        ...(accepted ? { asked_at: eb.ref("excluded.asked_at") } : {}),
      }))));
    await q.run(q.k.deleteFrom("main.webhook_redeliveries").where("updated_at", "<", pruneBefore));
  }));
}
