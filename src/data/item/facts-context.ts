// The repo-wide rows item facts read (src/item/facts-context.ts), in one statement: a SELECT whose columns are the rows of each part
// as JSON, plus the change counters (src/db/live.ts) of the topics the caller names, all from one snapshot. A part given the
// counters it was read at is read again only when one of its topics' counters moved since; otherwise its column is NULL. A caller's
// extra reads (the routing view, the environments and the workspace slot use of a facts load, src/item/facts-context.ts fold) are
// columns of the same statement, each `x_<name>`, read under the same rule with the counters of the topics they name.
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { shownSettingsWhere } from "../../db/live.ts";
import { stageLimitsQuery, trackedReposQuery, tripsQuery } from "../control/index.ts";
import { countMergesQuery } from "../merge/index.ts";

/** The parts of the context, each one table's rows. */
export const CONTEXT_PARTS = ["tracked", "repos", "settings", "trips", "limits", "app", "merged"] as const;
export type ContextPart = (typeof CONTEXT_PARTS)[number];

/**
 * A part to read: always, or with `unless`, only when a counter of its topics differs from it. `since` is the merged part's day
 * start. `names` limits the repos part to those repo names and the settings part to those keys.
 */
export type PartRead = { part: ContextPart; topics: readonly string[]; unless?: Readonly<Record<string, number>>; since?: string; names?: readonly string[] };

/** A column of another read in the statement (`kx.ColumnRead`), read always or, with `unless`, only when a counter of its topics differs from it. */
export type ExtraRead = { name: string; col: kx.ColumnRead; topics: readonly string[]; unless?: Readonly<Record<string, number>> };

export type ContextRows = {
  /** The counters of the topics asked for; a topic with no row counts 0. */
  seqs: Record<string, number>;
  /** The rows of each part read; a part left out was not read (its counters had not moved). */
  rows: Partial<Record<ContextPart, Record<string, unknown>[]>>;
  /** The rows of each extra column by name; null where it was not read. */
  extra: Record<string, Record<string, unknown>[] | null>;
  /** The value of each carried column by name, as the statement gave it (its reader decodes it). */
  carried: Record<string, unknown>;
};

/** A part's rows. Settings are the ones whose writes move the settings topic: a bookkeeping key's (src/db/live.ts shownSettings) do not. */
function partQuery(db: Db, p: PartRead) {
  const k = queryDb(db).k;
  switch (p.part) {
    case "tracked": return trackedReposQuery(db);
    case "repos": return k.selectFrom("main.repos").select(["name", "default_branch", "visibility"])
      .$if(!!p.names, (b) => b.where(kx.inList(db, "name", p.names!))).orderBy("name");
    case "settings": return k.selectFrom("main.settings").select(["key", "value"]).where(shownSettingsWhere('"key"'))
      .$if(!!p.names, (b) => b.where(kx.inList(db, "key", p.names!))).orderBy("key");
    case "trips": return tripsQuery(db, { active: true });
    case "limits": return stageLimitsQuery(db);
    case "app": return k.selectFrom("main.github_app").select("slug").where("id", "=", 1);
    case "merged": return countMergesQuery(db, { since: p.since ?? "" });
  }
}

/** A fused-wave reader's rows: Postgres JSON gives booleans as true/false, where a plain read gives 1/0. */
function rowsOf(v: unknown): Record<string, unknown>[] {
  const rows = kx.parseJsonRows(typeof v === "string" ? v : v == null ? null : JSON.stringify(v));
  for (const r of rows) for (const key in r) if (typeof r[key] === "boolean") r[key] = r[key] ? 1 : 0;
  return rows;
}

/**
 * Reads `parts`, the `extra` columns and the counters of `topics` (which hold every part's and extra column's topics) in one
 * statement, with the columns `carry` names read always and returned as they come (another reader's, such as the item facts' rows).
 */
export async function readFactsContext(db: Db, parts: readonly PartRead[], topics: readonly string[], extra: readonly ExtraRead[] = [], carry: Readonly<Record<string, kx.ColumnRead>> = {}): Promise<ContextRows> {
  const q = queryDb(db);
  const row = await q.get(q.k.selectNoFrom((eb) => {
    const same = (topics: readonly string[], unless: Readonly<Record<string, number>>) =>
      eb.and(topics.map((t) => eb(eb.fn.coalesce(eb.selectFrom("change_seq").select("seq").where("topic", "=", t), eb.lit(0)), "=", unless[t] ?? 0)));
    return [
      kx.jsonRows(db, eb.selectFrom("change_seq").select(["topic", "seq"]).where("topic", "in", [...topics])).as("seqs"),
      ...parts.map((p) => {
        const rows = kx.jsonRows(db, partQuery(db, p));
        if (!p.unless) return rows.as(p.part);
        return eb.case().when(same(p.topics, p.unless)).then(eb.lit(null)).else(rows).end().as(p.part);
      }),
      ...extra.map((x) => {
        const rows = kx.columnOf(db, eb, x.col);
        return x.unless ? eb.case().when(same(x.topics, x.unless)).then(eb.lit(null)).else(rows).end().as(`x_${x.name}`) : rows.as(`x_${x.name}`);
      }),
      ...Object.entries(carry).map(([name, col]) => kx.columnOf(db, eb, col).as(`c_${name}`)),
    ];
  }), { alone: true, label: "item.readFactsContext" });
  const r = (row ?? {}) as Record<string, unknown>;
  const seqs: Record<string, number> = Object.fromEntries(topics.map((t) => [t, 0]));
  for (const s of rowsOf(r.seqs)) seqs[String(s.topic)] = Number(s.seq);
  const rows: ContextRows["rows"] = {};
  for (const p of parts) if (r[p.part] !== null && r[p.part] !== undefined) rows[p.part] = rowsOf(r[p.part]);
  return { seqs, rows, extra: Object.fromEntries(extra.map((x) => [x.name, kx.columnRows(r[`x_${x.name}`])])), carried: Object.fromEntries(Object.keys(carry).map((n) => [n, r[`c_${n}`]])) };
}
