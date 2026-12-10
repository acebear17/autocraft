// The review takeover's period is set in hours (review_takeover_hours). A repo's `review_takeover_days` row becomes its
// `review_takeover_hours` row at days × 24, unless it has one already, then goes. Runs on SQLite with every connect (src/db.ts
// migrateValues) and on Postgres inside migratePg's transaction (src/db/pg-triggers.ts); with no such row left it changes nothing.
import type { DatabaseSync } from "node:sqlite";
import type { PgClient } from "./pg-triggers.ts";

/** Part of the Postgres stamp, so a database migrated before this code reaches the move. */
export const TAKEOVER_HOURS_VERSION = 1;

const DAYS = "review\\_takeover\\_days:%";
/** The stored values the move keeps: whole numbers from 0 to 90, the days setting's range. */
const VALID = `(${Array.from({ length: 91 }, (_, i) => `'${i}'`).join(", ")})`;

const ANY = (p: string) => `SELECT 1 FROM ${p}settings WHERE key LIKE '${DAYS}' ESCAPE '\\' LIMIT 1`;

/** `p`: the schema prefix (`main.` on SQLite). */
const MOVE = (p: string): string[] => [
  `INSERT INTO ${p}settings (key, value)
    SELECT 'review_takeover_hours:' || substr(key, ${"review_takeover_days:".length + 1}), CAST(CAST(value AS INTEGER) * 24 AS TEXT)
    FROM ${p}settings WHERE key LIKE '${DAYS}' ESCAPE '\\' AND value IN ${VALID}
    ON CONFLICT (key) DO NOTHING`,
  `DELETE FROM ${p}settings WHERE key LIKE '${DAYS}' ESCAPE '\\'`,
];

export function takeoverHoursSqlite(db: DatabaseSync): void {
  // Looked up first: a write that changes nothing still takes the write lock.
  if (!db.prepare(ANY("main.")).get()) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const sql of MOVE("main.")) db.exec(sql);
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

export async function takeoverHoursPg(client: PgClient): Promise<void> {
  if (!(await client.query(ANY(""))).rows.length) return;
  for (const sql of MOVE("")) await client.query(sql);
}
