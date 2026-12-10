// Once per row, at the release where the event inbox keeps one row per event (item_event_inbox.event_key, src/data/item/inbox-key.ts):
// the rows stored before it get their key, and the copies a failed event's retries added (one per retry) are deleted, keeping the
// oldest row of each key. Rows with a key are left as they are, so a second run changes nothing.
// Runs on SQLite with backfill() (src/db.ts) and on Postgres as a migratePg step with its own transaction (src/db/pg-triggers.ts).
import type { DatabaseSync } from "node:sqlite";
import type { PgClient } from "./pg-triggers.ts";
import { inboxKey } from "../data/item/inbox-key.ts";
import type { Event } from "../item/contract.ts";

/** Part of the Postgres stamp, so a database migrated before this code reaches the migration. */
export const INBOX_KEYS_VERSION = 1;

type Row = { id: number | string; event: string };

/** The key of a stored row; a row whose event does not read keeps a key of its own. */
function keyOf(r: Row): string {
  try {
    return inboxKey(JSON.parse(r.event) as Event, r.event);
  } catch {
    return `unread|${Number(r.id)}`;
  }
}

/** What to do with the rows without a key, given the keys already stored: the copies to delete, and the keys to set (oldest first). */
export function inboxKeyPlan(keyed: readonly string[], rows: readonly Row[]): { drop: number[]; set: { id: number; key: string }[] } {
  const seen = new Set(keyed);
  const drop: number[] = [], set: { id: number; key: string }[] = [];
  for (const r of [...rows].sort((a, b) => Number(a.id) - Number(b.id))) {
    const key = keyOf(r);
    if (seen.has(key)) drop.push(Number(r.id));
    else {
      seen.add(key);
      set.push({ id: Number(r.id), key });
    }
  }
  return { drop, set };
}

const KEYED = (m: string) => `SELECT event_key FROM ${m}item_event_inbox WHERE event_key IS NOT NULL`;
const UNKEYED = (m: string) => `SELECT id, event FROM ${m}item_event_inbox WHERE event_key IS NULL ORDER BY id`;

export function inboxKeysSqlite(db: DatabaseSync): void {
  // Looked up first: a write that changes nothing still takes the write lock.
  if (!db.prepare("SELECT 1 FROM main.item_event_inbox WHERE event_key IS NULL LIMIT 1").get()) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    const keyed = (db.prepare(KEYED("main.")).all() as { event_key: string }[]).map((r) => r.event_key);
    const plan = inboxKeyPlan(keyed, db.prepare(UNKEYED("main.")).all() as Row[]);
    const del = db.prepare("DELETE FROM main.item_event_inbox WHERE id = ?");
    for (const id of plan.drop) del.run(id);
    const set = db.prepare("UPDATE main.item_event_inbox SET event_key = ? WHERE id = ?");
    for (const s of plan.set) set.run(s.key, s.id);
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

export async function inboxKeysPg(client: PgClient): Promise<void> {
  if (!(await client.query("SELECT 1 FROM item_event_inbox WHERE event_key IS NULL LIMIT 1")).rows.length) return;
  const keyed = ((await client.query(KEYED(""))).rows as { event_key: string }[]).map((r) => r.event_key);
  const plan = inboxKeyPlan(keyed, (await client.query(UNKEYED(""))).rows as Row[]);
  if (plan.drop.length) await client.query("DELETE FROM item_event_inbox WHERE id = ANY($1::bigint[])", [plan.drop]);
  for (const s of plan.set) await client.query("UPDATE item_event_inbox SET event_key = $1 WHERE id = $2", [s.key, s.id]);
}
