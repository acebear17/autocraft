// Once, at the release where a refused permission is a wait of its own and a run that waits for no approval any more is settled:
// rows of `ci_run_approvals` with a run at MAX_FAILURES failed attempts lose their failure counts, so the next ci-approve job asks
// GitHub about those runs once more. Before it, such a refusal or a "not waiting for approval" answer counted as a failure, and the
// PR waited for a person to approve runs that GitHub no longer held or that a granted permission would let AutoCraft approve. What the
// runs' state is cannot be told without asking GitHub, so the step asks. One `ci-runs-recheck` audit row counts the rows.
// Runs on SQLite with backfill() (src/db.ts) and on Postgres inside migratePg's transaction (src/db/pg-triggers.ts); the
// RUNS_RECHECK_DONE marker makes a second run change nothing.
import type { DatabaseSync } from "node:sqlite";
import type { PgClient } from "./pg-triggers.ts";
import { MAX_FAILURES } from "../core/rules.ts";
import { MIGRATION_LOGIN } from "./switch-off-unapproved.ts";

/** Part of the Postgres stamp, so a database migrated before this code reaches the migration; the marker decides whether it runs. */
export const RUNS_RECHECK_VERSION = 1;
export const RUNS_RECHECK_DONE = "runs_recheck_done";

type Row = { repo: string; number: number | string; head_oid: string; failed: string };

/** Whether a row's failure counts hold a run at MAX_FAILURES. */
function stuck(failed: string): boolean {
  try {
    return Object.values(JSON.parse(failed) as Record<string, unknown>).some((n) => typeof n === "number" && n >= MAX_FAILURES);
  } catch { return false; }
}

const details = (rows: number): string => JSON.stringify({ rows, why: "failure counts of CI runs reset once, so the ci-approve step asks GitHub about them again" });

export function runsRecheckSqlite(db: DatabaseSync): void {
  if (db.prepare("SELECT 1 FROM main.settings WHERE key = ?").get(RUNS_RECHECK_DONE)) return;
  const rows = (db.prepare("SELECT repo, number, head_oid, failed FROM main.ci_run_approvals WHERE failed <> '{}'").all() as Row[]).filter((r) => stuck(r.failed));
  const reset = db.prepare("UPDATE main.ci_run_approvals SET failed = '{}' WHERE repo = ? AND number = ? AND head_oid = ?");
  for (const r of rows) reset.run(r.repo, r.number, r.head_oid);
  if (rows.length) db.prepare("INSERT INTO main.audit (at, login, action, target, details) VALUES (?, ?, 'ci-runs-recheck', NULL, ?)").run(new Date().toISOString(), MIGRATION_LOGIN, details(rows.length));
  db.prepare("INSERT INTO main.settings (key, value) VALUES (?, '1') ON CONFLICT (key) DO NOTHING").run(RUNS_RECHECK_DONE);
}

export async function runsRecheckPg(client: PgClient): Promise<void> {
  if ((await client.query("SELECT 1 FROM settings WHERE key = $1", [RUNS_RECHECK_DONE])).rows.length) return;
  const rows = ((await client.query("SELECT repo, number, head_oid, failed FROM ci_run_approvals WHERE failed <> '{}'")).rows as Row[]).filter((r) => stuck(r.failed));
  for (const r of rows) await client.query("UPDATE ci_run_approvals SET failed = '{}' WHERE repo = $1 AND number = $2 AND head_oid = $3", [r.repo, r.number, r.head_oid]);
  if (rows.length) await client.query("INSERT INTO audit (at, login, action, target, details) VALUES ($1, $2, 'ci-runs-recheck', NULL, $3)", [new Date().toISOString(), MIGRATION_LOGIN, details(rows.length)]);
  await client.query("INSERT INTO settings (key, value) VALUES ($1, '1') ON CONFLICT (key) DO NOTHING", [RUNS_RECHECK_DONE]);
}
