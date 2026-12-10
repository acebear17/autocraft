// Once, at the release that made the repo switch gate only automatic work:
// - a tracked repo whose switch is on but that never had a write approval of the release before the switch (a repo_step_approvals row
//   of a step other than `mainfix`) is switched off, as `migration`, with a `repo-pipeline` audit row that says why: its switch was
//   on only because the release before read no approval from it, and automatic work there starts when a maintainer switches it on.
//   Repos with such an approval keep their switch.
// - the PR status comments ramp up: the daily limit of the `pr-status` step is lowered to PR_STATUS_RAMP when it is higher (or none),
//   as `migration`, with a `stage-limit` audit row; an operator raises it later.
// Runs on SQLite with backfill() (src/db.ts) and on Postgres inside migratePg's transaction (src/db/pg-triggers.ts); the
// SWITCH_OFF_DONE marker makes a second run change nothing. A database that never ran a job is new: it only gets the marker.
import type { DatabaseSync } from "node:sqlite";
import type { PgClient } from "./pg-triggers.ts";

/** Part of the Postgres stamp, so a database migrated before this code reaches the migration; the marker decides whether it runs. */
export const SWITCH_OFF_VERSION = 1;
export const SWITCH_OFF_DONE = "switch_off_unapproved_done";
export const MIGRATION_LOGIN = "migration";
/** Decision (owner): status comments in repos that never had them start at 200 a day. */
export const PR_STATUS_RAMP = 200;
/** The pr-status step's default daily limit (src/stages/registry.ts) when this migration was written: a row with limit_set 0 or no row has it. */
const PR_STATUS_DEFAULT = 2000;

const WHY = "switched off once at the release where the switch gates automatic work: the repo had no write approval of the release before it, so automatic work there starts when a maintainer switches it on";
const DETAILS = JSON.stringify({ on: false, why: WHY });

const UNAPPROVED = (main: string) => `${main}tracked_repos t WHERE t.pipeline = 1
  AND NOT EXISTS (SELECT 1 FROM ${main}repo_step_approvals a WHERE a.repo = t.name AND a.step <> 'mainfix')`;
const DONE = (main: string) => `SELECT 1 FROM ${main}settings WHERE key = '${SWITCH_OFF_DONE}'`;
const IN_USE = (main: string) => `SELECT 1 FROM ${main}jobs LIMIT 1`;
const LIMIT = (main: string) => `SELECT per_day, limit_set FROM ${main}stage_limits WHERE step = 'pr-status'`;

type LimitRow = { per_day: number | null; limit_set: number } | undefined;
/** Whether the step's daily limit now is above the ramp: no limit, or a higher one. */
const aboveRamp = (r: LimitRow): boolean => {
  const perDay = r && Number(r.limit_set) === 1 ? r.per_day : PR_STATUS_DEFAULT;
  return perDay === null || Number(perDay) > PR_STATUS_RAMP;
};

export function switchOffUnapprovedSqlite(db: DatabaseSync): void {
  if (db.prepare(DONE("main.")).get()) return;
  if (db.prepare(IN_USE("main.")).get()) migrateSqlite(db);
  db.prepare("INSERT INTO main.settings (key, value) VALUES (?, '1') ON CONFLICT (key) DO NOTHING").run(SWITCH_OFF_DONE);
}

function migrateSqlite(db: DatabaseSync): void {
  const at = new Date().toISOString();
  db.prepare(`INSERT INTO main.audit (at, login, action, target, details) SELECT ?, ?, 'repo-pipeline', t.name, ? FROM ${UNAPPROVED("main.")}`).run(at, MIGRATION_LOGIN, DETAILS);
  db.prepare(`UPDATE main.tracked_repos SET pipeline = 0, switched_by = ?, switched_at = ? WHERE name IN (SELECT t.name FROM ${UNAPPROVED("main.")})`).run(MIGRATION_LOGIN, at);
  if (aboveRamp(db.prepare(LIMIT("main.")).get() as LimitRow)) {
    db.prepare(`INSERT INTO main.stage_limits (step, per_day, updated_by, updated_at, limit_set) VALUES ('pr-status', ?, ?, ?, 1)
      ON CONFLICT (step) DO UPDATE SET per_day = excluded.per_day, updated_by = excluded.updated_by, updated_at = excluded.updated_at, limit_set = 1`).run(PR_STATUS_RAMP, MIGRATION_LOGIN, at);
    db.prepare("INSERT INTO main.audit (at, login, action, target, details) VALUES (?, ?, 'stage-limit', 'step:pr-status', ?)").run(at, MIGRATION_LOGIN, JSON.stringify({ perDay: PR_STATUS_RAMP, why: "status comments start in repos that never had them" }));
  }
}

export async function switchOffUnapprovedPg(client: PgClient): Promise<void> {
  if ((await client.query(DONE(""))).rows.length) return;
  if ((await client.query(IN_USE(""))).rows.length) await migratePg(client);
  await client.query("INSERT INTO settings (key, value) VALUES ($1, '1') ON CONFLICT (key) DO NOTHING", [SWITCH_OFF_DONE]);
}

async function migratePg(client: PgClient): Promise<void> {
  const at = new Date().toISOString();
  await client.query(`INSERT INTO audit (at, login, action, target, details) SELECT $1, $2, 'repo-pipeline', t.name, $3 FROM ${UNAPPROVED("")}`, [at, MIGRATION_LOGIN, DETAILS]);
  await client.query(`UPDATE tracked_repos SET pipeline = 0, switched_by = $1, switched_at = $2 WHERE name IN (SELECT t.name FROM ${UNAPPROVED("")})`, [MIGRATION_LOGIN, at]);
  if (aboveRamp((await client.query(LIMIT(""))).rows[0] as LimitRow)) {
    await client.query(`INSERT INTO stage_limits (step, per_day, updated_by, updated_at, limit_set) VALUES ('pr-status', $1, $2, $3, 1)
      ON CONFLICT (step) DO UPDATE SET per_day = excluded.per_day, updated_by = excluded.updated_by, updated_at = excluded.updated_at, limit_set = 1`, [PR_STATUS_RAMP, MIGRATION_LOGIN, at]);
    await client.query("INSERT INTO audit (at, login, action, target, details) VALUES ($1, $2, 'stage-limit', 'step:pr-status', $3)", [at, MIGRATION_LOGIN, JSON.stringify({ perDay: PR_STATUS_RAMP, why: "status comments start in repos that never had them" })]);
  }
}
