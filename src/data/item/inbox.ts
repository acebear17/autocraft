// The event inbox (src/item/events.ts): events stored with an emitter's write transaction, deleted once the reducer applied
// them. The item step applies what a crash or a failed reduce left.
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import type { Event } from "../../item/contract.ts";
import * as kx from "../../db/kx.ts";
import { atomically, retryRows } from "../../db/rows.ts";
import { inboxKey } from "./inbox-key.ts";

/**
 * `createdAt`: when the row was stored, where the reader read it (claimDueInbox). `resumeAfter`: of a re-check applied in parts, the
 * last item an earlier part tried (src/item/reduce.ts RecheckRounds).
 */
export type InboxRow = { id: number; event: Event; tries: number; nextAt: string; createdAt?: string; resumeAfter?: string | null };

/**
 * Stores events, one row per event (its key, inboxKey): an event that has a row already, a failed one waiting for its retry or a
 * copy sent again, keeps that row, so its retries count on it. Such a row is due again at `nextAt`, also one that had failed for
 * good, so the drain applies the event when the emitter dies after its commit. Returns each event's row id, in the order of
 * `events`. Call inside the emitter's write transaction. Inside a pipelined write the insert is deferred: the ids are filled once it
 * was sent, which for an insert that travels with the COMMIT is after the commit (read them in afterCommit).
 */
export async function addInbox(db: Db, events: readonly Event[], at: string, nextAt: string): Promise<number[]> {
  if (!events.length) return [];
  const q = queryDb(db);
  const keys = events.map((e) => inboxKey(e));
  // One row per key in a statement: Postgres refuses an upsert that meets one row twice.
  const rows = [...new Map(events.map((e, i) => [keys[i]!, { event: JSON.stringify(e), event_key: keys[i]!, tries: 0, next_at: nextAt, created_at: at }])).values()];
  const insert = (part: typeof rows) => q.k.insertInto("main.item_event_inbox").values(part)
    // A row of the key keeps its tries and error and is due again; the update returns its id.
    .onConflict((oc) => oc.column("event_key").doUpdateSet((eb) => ({ next_at: eb.ref("excluded.next_at"), failed_at: null })))
    .returning(["id", "event_key"]);
  const ids: number[] = [];
  const byKey = new Map<string, number>();
  const fill = () => {
    ids.length = 0;
    for (const k of keys) {
      const id = byKey.get(k);
      if (id !== undefined) ids.push(id);
    }
  };
  if (q.defers()) {
    for (const part of kx.batches(rows)) {
      await q.defer(q.k.with("ins", () => insert(part)).selectFrom("ins").select(["ins.id", "ins.event_key"]), { onRows: (got) => {
        for (const r of got) byKey.set(String(r.event_key), Number(r.id));
        fill();
      } });
    }
    return ids;
  }
  await db.write(async () => {
    // A write may run again (src/db/write-mode.ts): nothing of a try that rolled back is kept.
    byKey.clear();
    for (const part of kx.batches(rows)) {
      for (const r of await q.all(insert(part))) byKey.set(String(r.event_key), Number(r.id));
    }
  });
  fill();
  return ids;
}

/** How many times the row's event failed to apply; 0 when it has no row. */
export async function inboxTries(db: Db, id: number): Promise<number> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("main.item_event_inbox").select("tries").where("id", "=", id));
  return Number(r?.tries ?? 0);
}

/** The row of an event sent without its row id; null when it has none. */
export async function findInbox(db: Db, event: Event): Promise<{ id: number; tries: number } | null> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("main.item_event_inbox").select(["id", "tries"]).where("event_key", "=", inboxKey(event)));
  return r ? { id: Number(r.id), tries: Number(r.tries) } : null;
}

/** Deletes the row of an event that was applied without its row id (a resend), so it is not applied again or shown as failed. */
export async function removeInboxEvent(db: Db, event: Event): Promise<void> {
  const q = queryDb(db);
  const key = inboxKey(event);
  // Looked up first: an event that has no row (the usual case) takes no write.
  if (!(await q.get(q.k.selectFrom("main.item_event_inbox").select("id").where("event_key", "=", key)))) return;
  await retryRows(db, () => atomically(db, 1, () => q.run(q.k.deleteFrom("main.item_event_inbox").where("event_key", "=", key))));
}

export async function removeInbox(db: Db, id: number): Promise<void> {
  const q = queryDb(db);
  // One row by id: a row write, so the reducer's applied events never wait for the writer lock.
  await retryRows(db, () => atomically(db, 1, () => q.run(q.k.deleteFrom("main.item_event_inbox").where("id", "=", id))));
}

/** removeInbox for the rows of a page the reducer applied together, in one statement. */
export async function removeInboxMany(db: Db, ids: readonly number[]): Promise<void> {
  if (!ids.length) return;
  if (ids.length === 1) return await removeInbox(db, ids[0]!);
  const q = queryDb(db);
  // Rows by id: a row write, as removeInbox.
  await retryRows(db, () => atomically(db, 1, () => q.run(q.k.deleteFrom("main.item_event_inbox").where(kx.inList(db, "id", [...ids], "bigint")))));
}

/** A failed application: tried again at `nextAt`, or failed for good when `nextAt` is null. */
export async function retryInbox(db: Db, id: number, o: { tries: number; nextAt: string | null; at: string; error: string }): Promise<void> {
  const q = queryDb(db);
  await retryRows(db, () => atomically(db, 1, () => q.run(q.k.updateTable("main.item_event_inbox")
    .set({ tries: o.tries, error: o.error.slice(0, 500), ...(o.nextAt === null ? { failed_at: o.at } : { next_at: o.nextAt }) }).where("id", "=", id))));
}

/**
 * Rows due by `now`, oldest first, each claimed until `leaseUntil` so two item steps apply a row once: one statement, whose
 * condition on `next_at` a second claimer finds false on a row the first one took.
 */
export async function claimDueInbox(db: Db, now: string, leaseUntil: string, limit: number): Promise<InboxRow[]> {
  const q = queryDb(db);
  const due = q.k.selectFrom("main.item_event_inbox").select("id").where("failed_at", "is", null).where("next_at", "<=", now).orderBy("id").limit(limit);
  const rows = await retryRows(db, () => atomically(db, 1, () => q.all(q.k.updateTable("main.item_event_inbox").set({ next_at: leaseUntil })
    .where("id", "in", due).where("failed_at", "is", null).where("next_at", "<=", now)
    .returning(["id", "event", "tries", "created_at", "resume_after"]))));
  return rows.map((r) => ({ id: Number(r.id), event: JSON.parse(r.event) as Event, tries: Number(r.tries), nextAt: leaseUntil, createdAt: r.created_at, resumeAfter: r.resume_after }))
    .sort((a, b) => a.id - b.id);
}

/** A re-check applied in part: the row keeps where the next part goes on (`after`) and is due again at `nextAt`. */
export async function resumeInbox(db: Db, id: number, after: string | null, nextAt: string): Promise<void> {
  const q = queryDb(db);
  await retryRows(db, () => atomically(db, 1, () => q.run(q.k.updateTable("main.item_event_inbox").set({ resume_after: after, next_at: nextAt }).where("id", "=", id))));
}

/** Rows a drain claimed and did not get to: due again at `nextAt`, in one statement. */
export async function releaseInbox(db: Db, ids: readonly number[], nextAt: string): Promise<void> {
  if (!ids.length) return;
  const q = queryDb(db);
  await retryRows(db, () => atomically(db, 1, () => q.run(q.k.updateTable("main.item_event_inbox").set({ next_at: nextAt }).where(kx.inList(db, "id", [...ids], "bigint")))));
}

/** Whether a row is due by `now`. */
export async function inboxDue(db: Db, now: string): Promise<boolean> {
  const q = queryDb(db);
  return !!(await q.get(q.k.selectFrom("main.item_event_inbox").select("id").where("failed_at", "is", null).where("next_at", "<=", now).limit(1)));
}

/**
 * The inbox rows of one repo that failed to apply (`repo` null: re-checks, and rows that do not read): their count, and the oldest
 * (by when it was stored) with its event and error.
 */
export type StuckInbox = { repo: string | null; count: number; oldest: { event: Event | null; error: string | null; tries: number; createdAt: string; failedAt: string | null } };

/** The rows whose event failed to apply, failed for good (its retries ran out) or waiting for a retry, by repo: the oldest first. */
export async function stuckInbox(db: Db): Promise<StuckInbox[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.item_event_inbox").select(["event", "error", "tries", "created_at", "failed_at"])
    .where((eb) => eb.or([eb("failed_at", "is not", null), eb("tries", ">", 0)])).orderBy("created_at").orderBy("id"));
  const repos = new Map<string | null, StuckInbox>();
  for (const r of rows) {
    let event: Event | null = null;
    try { event = JSON.parse(r.event) as Event; } catch { event = null; }
    const repo = event && "item" in event ? event.item.repo : null;
    const seen = repos.get(repo);
    if (seen) seen.count++;
    else repos.set(repo, { repo, count: 1, oldest: { event, error: r.error, tries: Number(r.tries), createdAt: r.created_at, failedAt: r.failed_at } });
  }
  return [...repos.values()];
}

/** Failed rows due again at `now` (new code may apply them). Returns how many. */
export async function releaseFailedInbox(db: Db, now: string): Promise<number> {
  const q = queryDb(db);
  const r = await db.write(() => q.run(q.k.updateTable("main.item_event_inbox").set({ failed_at: null, tries: 0, next_at: now }).where("failed_at", "is not", null)));
  return r.changes;
}
