// Once: every repo's stored optional checks that name a job of the SonarCloud workflow (an entry starting with SONAR_WORKFLOW)
// gain the workflow's prefix entry (SONAR_PREFIX) where they lack it, so every job of that workflow, also its test shards, fails no
// merge; a list without such an entry (an operator removed SonarCloud, or never had it) stays as it is, as does the list of a repo
// where an operator removed SONAR_PREFIX (an `optional-check-remove` audit row), and unreadable values are left alone. A list that
// changed after it was read keeps that change. Runs on SQLite with backfill() (src/db.ts) and on Postgres in its own migratePg step
// (src/db/pg-triggers.ts); the SONAR_PREFIX_DONE marker makes a second run change nothing.
import type { DatabaseSync } from "node:sqlite";
import type { PgClient } from "./pg-triggers.ts";

/** Part of the Postgres stamp, so a database migrated before this code reaches the migration; the marker decides whether it runs. */
export const SONAR_PREFIX_VERSION = 1;
export const SONAR_PREFIX_DONE = "optional_checks_sonar_prefix";
/** The entry the stored lists gain; one of DEFAULT_OPTIONAL_CHECKS (src/core/rules.ts). */
const SONAR_PREFIX = "sonarcloud / *";
/** The text SONAR_PREFIX matches: a list with an entry starting with it names a job of the workflow. */
const SONAR_WORKFLOW = "sonarcloud / ";

type Row = { key: string; value: string | null };
type Update = Row & { was: string | null };

/** The stored lists that name a SonarCloud workflow job but lack SONAR_PREFIX, with it appended, but for those in `removed`. */
function updated(rows: Row[], removed: Row[]): Update[] {
  const kept = new Set(removed.map((r) => r.key));
  const out: Update[] = [];
  for (const r of rows) {
    if (kept.has(r.key)) continue;
    let list: unknown;
    try { list = JSON.parse(r.value ?? "[]"); } catch { continue; }
    if (!Array.isArray(list)) continue;
    if (list.includes(SONAR_PREFIX)) continue;
    if (!list.some((e) => typeof e === "string" && e.startsWith(SONAR_WORKFLOW))) continue;
    out.push({ key: r.key, value: JSON.stringify([...list, SONAR_PREFIX]), was: r.value });
  }
  return out;
}

const ROWS = (main: string) => `SELECT key, value FROM ${main}settings WHERE key LIKE 'optional\\_checks:%' ESCAPE '\\'`;
/** The settings keys of the repos where an operator removed SONAR_PREFIX, as setOptionalCheck (src/optional-checks.ts) records it. */
const REMOVED = (main: string) => `SELECT 'optional_checks:' || target AS key FROM ${main}audit WHERE action = 'optional-check-remove' AND details = '${JSON.stringify({ check: SONAR_PREFIX })}'`;
const DONE = (main: string) => `SELECT 1 FROM ${main}settings WHERE key = '${SONAR_PREFIX_DONE}'`;

export function sonarPrefixSqlite(db: DatabaseSync): void {
  if (db.prepare(DONE("main.")).get()) return;
  const put = db.prepare("UPDATE main.settings SET value = ? WHERE key = ? AND value IS ?");
  // The lists are read before the removals, so a removal made before a list was read is seen.
  const rows = db.prepare(ROWS("main.")).all() as Row[];
  for (const r of updated(rows, db.prepare(REMOVED("main.")).all() as Row[])) put.run(r.value, r.key, r.was);
  db.prepare("INSERT INTO main.settings (key, value) VALUES (?, '1') ON CONFLICT (key) DO NOTHING").run(SONAR_PREFIX_DONE);
}

export async function sonarPrefixPg(client: PgClient): Promise<void> {
  if ((await client.query(DONE(""))).rows.length) return;
  // The lists are read before the removals, as on SQLite.
  const rows = (await client.query(ROWS(""))).rows as Row[];
  for (const r of updated(rows, (await client.query(REMOVED(""))).rows as Row[])) {
    await client.query("UPDATE settings SET value = $1 WHERE key = $2 AND value IS NOT DISTINCT FROM $3", [r.value, r.key, r.was]);
  }
  await client.query("INSERT INTO settings (key, value) VALUES ($1, '1') ON CONFLICT (key) DO NOTHING", [SONAR_PREFIX_DONE]);
}
