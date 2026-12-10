// Once, at the release where work the automatic merge rule started weighs less than a person's: a live item row that the rule
// started, with no person's start or approval and the person default weight, gets the `low` weight and `weight_auto` = 1 (the
// weight is the automatic default; a person's start or command replaces it, a weight a person gave never is).
// Runs on SQLite with backfill() (src/db.ts) and on Postgres inside migratePg's transaction (src/db/pg-triggers.ts); the
// WEIGHT_AUTO_DONE marker makes a second run change nothing.
import type { DatabaseSync } from "node:sqlite";
import type { PgClient } from "./pg-triggers.ts";
import { AUTO_RULE, WEIGHT_AUTO, WEIGHT_DEFAULT } from "../item/contract.ts";

/** Part of the Postgres stamp, so a database migrated before this code reaches the migration; the marker decides whether it runs. */
export const WEIGHT_AUTO_VERSION = 1;
export const WEIGHT_AUTO_DONE = "weight_auto_done";

const SET = (m: string, p: (i: number) => string) =>
  `UPDATE ${m}item_state SET weight = ${p(3)}, weight_auto = 1 WHERE state NOT IN ('merged', 'closed') AND started_by = ${p(1)} AND (approved_by IS NULL OR approved_by = ${p(1)}) AND weight = ${p(2)}`;

export function weightAutoSqlite(db: DatabaseSync): void {
  if (db.prepare("SELECT 1 FROM main.settings WHERE key = ?").get(WEIGHT_AUTO_DONE)) return;
  db.prepare(SET("main.", () => "?")).run(AUTO_RULE, WEIGHT_DEFAULT, WEIGHT_AUTO);
  db.prepare("INSERT INTO main.settings (key, value) VALUES (?, '1') ON CONFLICT (key) DO NOTHING").run(WEIGHT_AUTO_DONE);
}

export async function weightAutoPg(client: PgClient): Promise<void> {
  if ((await client.query("SELECT 1 FROM settings WHERE key = $1", [WEIGHT_AUTO_DONE])).rows.length) return;
  await client.query(SET("", (i) => `$${i}`), [AUTO_RULE, WEIGHT_DEFAULT, WEIGHT_AUTO]);
  await client.query("INSERT INTO settings (key, value) VALUES ($1, '1') ON CONFLICT (key) DO NOTHING", [WEIGHT_AUTO_DONE]);
}
