// Once, at the release where a repo's owner is never assumed (src/owners.ts): a database that tracks or knows a repo gets the
// setting `home_owner` (the AUTOCRAFT_HOME_OWNER environment variable when set, else LEGACY_HOME, the home org until now), and
// every tracked repo without a `repos` row gets one under LEGACY_HOME, the owner it was read and written under until now. The
// old seeded repos count. A row of a table made before the owner column existed gets LEGACY_HOME too. Postgres drops the
// old owner default (migratePg); an older SQLite table keeps it unused, since every insert names the owner. One
// `owners-explicit` audit row lists the rows. An empty database only gets the marker: its instance sets the home owner itself
// (`repos home-owner`, or the environment variable).
// Runs on SQLite with backfill() (src/db.ts) and on Postgres inside migratePg's transaction (src/db/pg-triggers.ts); the
// OWNERS_EXPLICIT_DONE marker makes a second run change nothing.
import type { DatabaseSync } from "node:sqlite";
import type { PgClient } from "./pg-triggers.ts";
import { envVar } from "../env.ts";
import { HOME_OWNER_KEY, OWNER } from "../owners.ts";
import { MIGRATION_LOGIN } from "./switch-off-unapproved.ts";

/** Part of the Postgres stamp, so a database migrated before this code reaches the migration; the marker decides whether it runs. */
export const OWNERS_EXPLICIT_VERSION = 1;
export const OWNERS_EXPLICIT_DONE = "owners_explicit_done";
/** The owner every repo without a stored owner was read and written under before this release. */
const LEGACY_HOME = "storytold";

const IN_USE = (m: string) => `SELECT 1 FROM ${m}repos UNION ALL SELECT 1 FROM ${m}tracked_repos LIMIT 1`;
const DONE = (m: string) => `SELECT 1 FROM ${m}settings WHERE key = '${OWNERS_EXPLICIT_DONE}'`;
const HOME = (m: string) => `SELECT value FROM ${m}settings WHERE key = '${HOME_OWNER_KEY}'`;
/** Rows of a table that had no owner column: until it existed every repo was LEGACY_HOME's. */
const UNOWNED = (m: string) => `UPDATE ${m}repos SET owner = '${LEGACY_HOME}' WHERE owner IS NULL OR owner = ''`;
/** The `repos` row of a tracked repo that has none; `a` and `b` are the placeholders of its name and owner. */
const ADD_ROW = (m: string, a: string, b: string) => `INSERT INTO ${m}repos (name, owner) VALUES (${a}, ${b}) ON CONFLICT (name) DO NOTHING`;
const ROWLESS = (m: string) => `SELECT t.name FROM ${m}tracked_repos t WHERE NOT EXISTS (SELECT 1 FROM ${m}repos r WHERE r.name = t.name)`;
const details = (home: string, rows: string[]): string => JSON.stringify({ home, rows, owner: LEGACY_HOME, why: "repo owners are explicit: the home owner is a setting, and every tracked repo has a repos row naming its owner" });

/** The home owner the database has had: its setting, else the environment variable, else LEGACY_HOME. */
function homeOf(stored: string | undefined): string {
  if (stored && OWNER.test(stored)) return stored;
  const env = envVar("HOME_OWNER")?.trim();
  return env && OWNER.test(env) ? env : LEGACY_HOME;
}

export function ownersExplicitSqlite(db: DatabaseSync): void {
  if (db.prepare(DONE("main.")).get()) return;
  if (db.prepare(IN_USE("main.")).get()) {
    const stored = db.prepare(HOME("main.")).get() as { value: string } | undefined;
    const home = homeOf(stored?.value);
    const rows = (db.prepare(ROWLESS("main.")).all() as { name: string }[]).map((r) => r.name);
    db.exec(UNOWNED("main."));
    db.prepare("INSERT INTO main.settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING").run(HOME_OWNER_KEY, home);
    for (const name of rows) db.prepare(ADD_ROW("main.", "?", "?")).run(name, LEGACY_HOME);
    db.prepare("INSERT INTO main.audit (at, login, action, target, details) VALUES (?, ?, 'owners-explicit', ?, ?)").run(new Date().toISOString(), MIGRATION_LOGIN, home, details(home, rows));
  }
  db.prepare("INSERT INTO main.settings (key, value) VALUES (?, '1') ON CONFLICT (key) DO NOTHING").run(OWNERS_EXPLICIT_DONE);
}

export async function ownersExplicitPg(client: PgClient): Promise<void> {
  if ((await client.query(DONE(""))).rows.length) return;
  if ((await client.query(IN_USE(""))).rows.length) {
    const home = homeOf((await client.query(HOME(""))).rows[0]?.value as string | undefined);
    const rows = ((await client.query(ROWLESS(""))).rows as { name: string }[]).map((r) => r.name);
    await client.query(UNOWNED(""));
    await client.query("INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING", [HOME_OWNER_KEY, home]);
    for (const name of rows) await client.query(ADD_ROW("", "$1", "$2"), [name, LEGACY_HOME]);
    await client.query("INSERT INTO audit (at, login, action, target, details) VALUES ($1, $2, 'owners-explicit', $3, $4)", [new Date().toISOString(), MIGRATION_LOGIN, home, details(home, rows)]);
  }
  await client.query("INSERT INTO settings (key, value) VALUES ($1, '1') ON CONFLICT (key) DO NOTHING", [OWNERS_EXPLICIT_DONE]);
}
