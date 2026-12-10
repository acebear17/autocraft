// Once, at the release where a task's end drops the passes records of its ended runs (src/data/task/index.ts moveTask, endRun):
// runs that ended as stopped or infra before it kept their record (task_runs.pass_record) after their task was done or
// cancelled, where no try reads it. Those are dropped, except on a done task's last run, whose record is the review's only cost
// record when its result has none (scripts/review-cost.mjs). A run not yet ended keeps its record, from which its end withdraws
// its calls, and so do the ended runs of a task still live: its next try goes on from a stopped run's record.
// Runs on SQLite with backfill() (src/db.ts) and on Postgres inside migratePg's transaction (src/db/pg-triggers.ts); the
// PASS_RECORDS_ENDED_DONE marker makes a second run change nothing.
import type { DatabaseSync } from "node:sqlite";
import type { PgClient } from "./pg-triggers.ts";

/** Part of the Postgres stamp, so a database migrated before this code reaches the migration; the marker decides whether it runs. */
export const PASS_RECORDS_ENDED_VERSION = 1;
export const PASS_RECORDS_ENDED_DONE = "pass_records_ended_done";

const clear = (schema: string) => `UPDATE ${schema}task_runs SET pass_record = NULL WHERE pass_record IS NOT NULL AND ended_at IS NOT NULL
  AND (task_id IN (SELECT id FROM ${schema}tasks WHERE state = 'cancelled') OR (task_id IN (SELECT id FROM ${schema}tasks WHERE state = 'done')
    AND EXISTS (SELECT 1 FROM ${schema}task_runs l WHERE l.task_id = ${schema}task_runs.task_id AND l.id > ${schema}task_runs.id)))`;

export function passRecordsEndedSqlite(db: DatabaseSync): void {
  if (db.prepare("SELECT 1 FROM main.settings WHERE key = ?").get(PASS_RECORDS_ENDED_DONE)) return;
  db.exec(clear("main."));
  db.prepare("INSERT INTO main.settings (key, value) VALUES (?, '1') ON CONFLICT (key) DO NOTHING").run(PASS_RECORDS_ENDED_DONE);
}

export async function passRecordsEndedPg(client: PgClient): Promise<void> {
  if ((await client.query("SELECT 1 FROM settings WHERE key = $1", [PASS_RECORDS_ENDED_DONE])).rows.length) return;
  await client.query(clear(""));
  await client.query("INSERT INTO settings (key, value) VALUES ($1, '1') ON CONFLICT (key) DO NOTHING", [PASS_RECORDS_ENDED_DONE]);
}
