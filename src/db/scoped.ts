// Scoped handles: the dashboard and the runner see tracked repos only. Views with the names of the mirror and work tables
// shadow them, filtered to the repos in tracked_repos; rows of untracked repos stay in the database. Code that must see
// everything, and every write to a shadowed table, names the table with `main.`.
//
// - SQLite: TEMP views on the handle's connection (`sqliteScopeSql`).
// - Postgres: permanent views in schema `scoped`, kept current by migratePg (`pgScopeViews`). A scoped handle connects with
//   `search_path=scoped,<app schema>`, so unqualified names find the views first, and its statements turn `main.x` into
//   `<app schema>.x` (src/db/params.ts rewriteForPostgres).
import { DROP_RETIRED, RETIRED_TABLES } from "./retired-names.ts";

/** The schema of the Postgres views. */
export const SCOPED_SCHEMA = "scoped";

const TRACKED = "IN (SELECT name FROM main.tracked_repos)";

/** Each shadowed table and the condition its view keeps rows by. The core's tables of an item follow the item's repo. */
function views(): [string, string][] {
  const byRepo = (col: string): string => `${col} ${TRACKED}`;
  const all: [string, string][] = [
    ["repos", byRepo("name")],
    ["items", byRepo("repo")],
    ["comments", byRepo("repo")],
    ["stages", byRepo("repo")],
    ["classifications", byRepo("repo")],
    ["item_state", byRepo("repo")],
    ["tasks", byRepo("repo")],
    ["questions", byRepo("repo")],
    ["item_events", byRepo("repo")],
    ["item_notes", byRepo("repo")],
    ["token_usage", `repo IS NULL OR ${byRepo("repo")}`],
  ];
  return all.filter(([t]) => !DROP_RETIRED || !RETIRED_TABLES.includes(t));
}

/** Every table name a scoped handle shadows with a view; writes to them go through `main.`. */
export const SHADOWED_TABLES: readonly string[] = views().map(([t]) => t);

/** Shadowed tables declared WITHOUT ROWID. */
const NO_ROWID: readonly string[] = ["item_state"];

/** The TEMP views that scope a SQLite connection. They carry rowid explicitly because queries order by it (a table without one has none). */
export function sqliteScopeSql(): string {
  return views().map(([t, where]) => `CREATE TEMP VIEW IF NOT EXISTS ${t} AS SELECT ${NO_ROWID.includes(t) ? "" : "rowid AS rowid, "}* FROM main.${t} WHERE ${where};`).join("\n");
}

/** A schema name that needs no quoting: it goes into a connection's startup options and into statement text. */
export function plainSchema(name: string): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`db: schema name ${JSON.stringify(name)} is not a plain lowercase identifier`);
  return name;
}

/**
 * The Postgres views over the tables of `schema` (the app schema), each replaced in place so it picks up added columns
 * (`*` is expanded when a view is created). The tables carry rowid as a column there, so `*` includes it.
 */
export function pgScopeViews(schema: string): { view: string; sql: string }[] {
  const app = plainSchema(schema);
  return views().map(([t, where]) => ({
    view: `${SCOPED_SCHEMA}.${t}`,
    sql: `CREATE OR REPLACE VIEW ${SCOPED_SCHEMA}.${t} AS SELECT * FROM ${app}.${t} WHERE ${where.replaceAll("main.", `${app}.`)}`,
  }));
}
