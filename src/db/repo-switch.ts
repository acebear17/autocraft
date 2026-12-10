// Once: every repo whose switch is on gets who switched it on and when (tracked_repos.switched_by, switched_at), from its newest
// `repo-pipeline` audit row, or who added the repo where there is none. Runs on SQLite with backfill() (src/db.ts) and on Postgres inside migratePg's transaction
// (src/db/pg-triggers.ts); the REPO_SWITCH_DONE marker makes a second run change nothing.
import type { DatabaseSync } from "node:sqlite";
import type { PgClient } from "./pg-triggers.ts";

/** Part of the Postgres stamp, so a database migrated before this code reaches the migration; the marker decides whether it runs. */
export const REPO_SWITCH_VERSION = 1;
export const REPO_SWITCH_DONE = "repo_switch_by_done";

const NEWEST = (main: string) => `(SELECT a.rowid FROM ${main}audit a WHERE a.action = 'repo-pipeline' AND a.target = t.name ORDER BY a.rowid DESC LIMIT 1)`;
const UPDATE = (main: string) => `UPDATE ${main}tracked_repos AS t SET
    switched_by = COALESCE((SELECT a.login FROM ${main}audit a WHERE a.rowid = ${NEWEST(main)}), t.added_by),
    switched_at = COALESCE((SELECT a.at FROM ${main}audit a WHERE a.rowid = ${NEWEST(main)}), t.added_at)
  WHERE t.pipeline = 1 AND t.switched_by IS NULL`;
const DONE = (main: string) => `SELECT 1 FROM ${main}settings WHERE key = '${REPO_SWITCH_DONE}'`;

export function repoSwitchSqlite(db: DatabaseSync): void {
  if (db.prepare(DONE("main.")).get()) return;
  db.exec(UPDATE("main."));
  db.prepare("INSERT INTO main.settings (key, value) VALUES (?, '1') ON CONFLICT (key) DO NOTHING").run(REPO_SWITCH_DONE);
}

export async function repoSwitchPg(client: PgClient): Promise<void> {
  if ((await client.query(DONE(""))).rows.length) return;
  await client.query(UPDATE(""));
  await client.query("INSERT INTO settings (key, value) VALUES ($1, '1') ON CONFLICT (key) DO NOTHING", [REPO_SWITCH_DONE]);
}
