// Once, at the release where operators and maintainers have the workspaces permission by default (src/dash/mcp/tokens.ts): a
// login whose permission an operator turned off (its latest `access-workspaces` audit row says on: false) keeps it off, through
// `access.workspaces_off`. A login never granted nor turned off gets it by default.
// Runs on SQLite with backfill() (src/db.ts) and on Postgres inside migratePg's transaction (src/db/pg-triggers.ts); the
// WORKSPACES_OFF_DONE marker makes a second run change nothing.
import type { DatabaseSync } from "node:sqlite";
import type { PgClient } from "./pg-triggers.ts";

/** Part of the Postgres stamp, so a database migrated before this code reaches the migration; the marker decides whether it runs. */
export const WORKSPACES_OFF_VERSION = 1;
export const WORKSPACES_OFF_DONE = "workspaces_off_done";

/** The latest access-workspaces audit row of the login turned the permission off. */
const LAST_OFF_SQLITE = `(SELECT json_extract(a.details, '$.on') FROM main.audit a WHERE a.action = 'access-workspaces' AND a.target = access.login COLLATE NOCASE AND json_valid(a.details)
  ORDER BY a.at DESC, a.rowid DESC LIMIT 1) = 0`;
const LAST_OFF_PG = `(SELECT a.details::jsonb ->> 'on' FROM audit a WHERE a.action = 'access-workspaces' AND lower(a.target) = lower(access.login::text)
  ORDER BY a.at DESC, a.rowid DESC LIMIT 1) = 'false'`;

export function workspacesOffSqlite(db: DatabaseSync): void {
  if (db.prepare("SELECT 1 FROM main.settings WHERE key = ?").get(WORKSPACES_OFF_DONE)) return;
  db.exec(`UPDATE main.access SET workspaces_off = 1 WHERE workspaces = 0 AND workspaces_off = 0 AND ${LAST_OFF_SQLITE}`);
  db.prepare("INSERT INTO main.settings (key, value) VALUES (?, '1') ON CONFLICT (key) DO NOTHING").run(WORKSPACES_OFF_DONE);
}

export async function workspacesOffPg(client: PgClient): Promise<void> {
  if ((await client.query("SELECT 1 FROM settings WHERE key = $1", [WORKSPACES_OFF_DONE])).rows.length) return;
  await client.query(`UPDATE access SET workspaces_off = 1 WHERE workspaces = 0 AND workspaces_off = 0 AND ${LAST_OFF_PG}`);
  await client.query("INSERT INTO settings (key, value) VALUES ($1, '1') ON CONFLICT (key) DO NOTHING", [WORKSPACES_OFF_DONE]);
}
