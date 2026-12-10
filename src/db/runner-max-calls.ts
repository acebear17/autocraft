// Max calls at once is a setting of each Task Runner (remote_helpers.max_calls). A user's `max_calls` row in user_settings,
// from when it was one setting for all of the user's runners, becomes the value of each of that user's runners that has none,
// then goes. Runs on SQLite with every connect (src/db.ts migrateValues) and on Postgres inside migratePg's transaction
// (src/db/pg-triggers.ts); with no such row left it changes nothing.
import type { DatabaseSync } from "node:sqlite";
import type { PgClient } from "./pg-triggers.ts";

/** Part of the Postgres stamp, so a database migrated before this code reaches the move. */
export const RUNNER_MAX_CALLS_VERSION = 1;

/** The stored values the move keeps: whole numbers from 1 to 64 (MAX_CALLS_MAX), as the settings writer stored them. */
const VALID = `(${Array.from({ length: 64 }, (_, i) => `'${i + 1}'`).join(", ")})`;
const USER_ROW = (p: string) => `${p}user_settings s WHERE s.key = 'max_calls' AND s.value IN ${VALID}`;

const ANY = (p: string) => `SELECT 1 FROM ${p}user_settings WHERE key = 'max_calls' LIMIT 1`;

/** `p`: the schema prefix (`main.` on SQLite). A runner credential with no status row yet gets one with no status (`reported_at = 0`, as addHelper makes it). */
const MOVE = (p: string): string[] => [
  `INSERT INTO ${p}remote_helpers (token_id, login, readiness, harness, models, reserve, reported_at, max_calls)
    SELECT t.id, t.login, 'paused', 'claude', '{}', '{"fiveHour":20,"weekly":20}', 0, CAST(s.value AS INTEGER)
    FROM ${p}mcp_tokens t, ${USER_ROW(p)} AND s.login = t.login
    AND t.kind = 'runner' AND NOT EXISTS (SELECT 1 FROM ${p}remote_helpers h WHERE h.token_id = t.id)`,
  `UPDATE ${p}remote_helpers SET max_calls = (SELECT CAST(s.value AS INTEGER) FROM ${USER_ROW(p)} AND s.login = remote_helpers.login)
    WHERE max_calls IS NULL AND EXISTS (SELECT 1 FROM ${USER_ROW(p)} AND s.login = remote_helpers.login)`,
  `DELETE FROM ${p}user_settings WHERE key = 'max_calls'`,
];

export function runnerMaxCallsSqlite(db: DatabaseSync): void {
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

export async function runnerMaxCallsPg(client: PgClient): Promise<void> {
  if (!(await client.query(ANY(""))).rows.length) return;
  for (const sql of MOVE("")) await client.query(sql);
}
