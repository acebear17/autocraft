// A kubernetes environment's priorityClassName is an operator's class for every build pod; null gives each pod its own
// (src/build/pods.ts buildPriorityClass). `craft-build-task` was the value every environment stored as the default, so it
// becomes null. Runs on SQLite with every connect (src/db.ts migrateValues) and on Postgres inside migratePg's transaction
// (src/db/pg-triggers.ts); with no such row left it changes nothing.
import type { DatabaseSync } from "node:sqlite";
import type { PgClient } from "./pg-triggers.ts";

/** Part of the Postgres stamp, so a database migrated before this code reaches the move. */
export const BUILD_CLASS_AUTO_VERSION = 1;

/** Settings are written by JSON.stringify, so the stored text has no spaces; the JSON test below decides. */
const LIKE = `settings LIKE '%"priorityClassName":"craft-build-task"%'`;
const ANY = (p: string) => `SELECT 1 FROM ${p}build_envs WHERE ${LIKE} LIMIT 1`;

const SQLITE = `UPDATE main.build_envs SET settings = json_set(settings, '$.priorityClassName', json('null'))
  WHERE ${LIKE} AND json_valid(settings) AND json_extract(settings, '$.priorityClassName') = 'craft-build-task'`;
const PG = `UPDATE build_envs SET settings = jsonb_set(settings::jsonb, '{priorityClassName}', 'null'::jsonb)::text
  WHERE ${LIKE} AND settings::jsonb ->> 'priorityClassName' = 'craft-build-task'`;

export function buildClassAutoSqlite(db: DatabaseSync): void {
  // Looked up first: a write that changes nothing still takes the write lock.
  if (!db.prepare(ANY("main.")).get()) return;
  db.exec(SQLITE);
}

export async function buildClassAutoPg(client: PgClient): Promise<void> {
  if (!(await client.query(ANY(""))).rows.length) return;
  await client.query(PG);
}
