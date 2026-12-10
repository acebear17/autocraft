// Once, at the release where a person's `ignore` is kept on the item's row and an autorepin's upstream on its task: the
// `ignored` rows of item_links move into item_state.ignored ({item, head}, the head the person said it at), and the
// `ignored` and `command` rows are deleted (a live autorepin's upstream is read from its task's trigger from here on). An
// ignore of an item without a row is dropped with it. One `links-on-rows` audit row counts what moved.
// Runs on SQLite with backfill() (src/db.ts) and on Postgres inside migratePg's transaction (src/db/pg-triggers.ts); the
// LINKS_ON_ROWS_DONE marker makes a second run change nothing.
import type { DatabaseSync } from "node:sqlite";
import type { PgClient } from "./pg-triggers.ts";
import { MIGRATION_LOGIN } from "./switch-off-unapproved.ts";

/** Part of the Postgres stamp, so a database migrated before this code reaches the migration; the marker decides whether it runs. */
export const LINKS_ON_ROWS_VERSION = 1;
export const LINKS_ON_ROWS_DONE = "links_on_rows_done";

type LinkRow = { repo: string; number: number | string; on_repo: string; on_number: number | string; head: string | null };
type Ignored = { item: { repo: string; number: number }; head: string | null };

const SELECT = (m: string) => `SELECT repo, number, on_repo, on_number, head FROM ${m}item_links WHERE source = 'ignored' ORDER BY repo, number, at`;
const ROW = (m: string, a: string, b: string) => `SELECT ignored FROM ${m}item_state WHERE repo = ${a} AND number = ${b}`;
const SET = (m: string, a: string, b: string, c: string) => `UPDATE ${m}item_state SET ignored = ${a} WHERE repo = ${b} AND number = ${c}`;
const DELETE = (m: string) => `DELETE FROM ${m}item_links WHERE source IN ('ignored', 'command')`;
const details = (moved: number, items: number): string => JSON.stringify({ moved, items, why: "a person's ignore is kept on the item's row, and an autorepin's upstream on its task" });

/** The ignores by item (`<repo>#<n>`), in the order they were said. */
function byItem(rows: LinkRow[]): Map<string, { repo: string; number: number; ignored: Ignored[] }> {
  const out = new Map<string, { repo: string; number: number; ignored: Ignored[] }>();
  for (const r of rows) {
    const k = `${r.repo}#${Number(r.number)}`;
    const e = out.get(k) ?? out.set(k, { repo: r.repo, number: Number(r.number), ignored: [] }).get(k)!;
    e.ignored.push({ item: { repo: r.on_repo, number: Number(r.on_number) }, head: r.head });
  }
  return out;
}

/** The stored ignores with `add` joined in; one per item and head. */
function merged(stored: string | null | undefined, add: readonly Ignored[]): string {
  let was: Ignored[] = [];
  try { was = stored ? JSON.parse(stored) as Ignored[] : []; } catch { was = []; }
  const all = [...(Array.isArray(was) ? was : []), ...add];
  return JSON.stringify([...new Map(all.map((x) => [`${x.item.repo}#${x.item.number}@${x.head ?? ""}`, x])).values()]);
}

export function linksOnRowsSqlite(db: DatabaseSync): void {
  if (db.prepare("SELECT 1 FROM main.settings WHERE key = ?").get(LINKS_ON_ROWS_DONE)) return;
  const groups = byItem(db.prepare(SELECT("main.")).all() as LinkRow[]);
  let items = 0;
  for (const g of groups.values()) {
    const row = db.prepare(ROW("main.", "?", "?")).get(g.repo, g.number) as { ignored: string | null } | undefined;
    if (!row) continue;
    db.prepare(SET("main.", "?", "?", "?")).run(merged(row.ignored, g.ignored), g.repo, g.number);
    items++;
  }
  db.exec(DELETE("main."));
  const moved = [...groups.values()].reduce((n, g) => n + g.ignored.length, 0);
  if (moved) db.prepare("INSERT INTO main.audit (at, login, action, target, details) VALUES (?, ?, 'links-on-rows', NULL, ?)").run(new Date().toISOString(), MIGRATION_LOGIN, details(moved, items));
  db.prepare("INSERT INTO main.settings (key, value) VALUES (?, '1') ON CONFLICT (key) DO NOTHING").run(LINKS_ON_ROWS_DONE);
}

export async function linksOnRowsPg(client: PgClient): Promise<void> {
  if ((await client.query("SELECT 1 FROM settings WHERE key = $1", [LINKS_ON_ROWS_DONE])).rows.length) return;
  const groups = byItem((await client.query(SELECT(""))).rows as LinkRow[]);
  let items = 0;
  for (const g of groups.values()) {
    const row = (await client.query(ROW("", "$1", "$2"), [g.repo, g.number])).rows[0] as { ignored: string | null } | undefined;
    if (!row) continue;
    await client.query(SET("", "$1", "$2", "$3"), [merged(row.ignored, g.ignored), g.repo, g.number]);
    items++;
  }
  await client.query(DELETE(""));
  const moved = [...groups.values()].reduce((n, g) => n + g.ignored.length, 0);
  if (moved) await client.query("INSERT INTO audit (at, login, action, target, details) VALUES ($1, $2, 'links-on-rows', NULL, $3)", [new Date().toISOString(), MIGRATION_LOGIN, details(moved, items)]);
  await client.query("INSERT INTO settings (key, value) VALUES ($1, '1') ON CONFLICT (key) DO NOTHING", [LINKS_ON_ROWS_DONE]);
}
