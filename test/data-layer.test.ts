import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

// Queries live in the data modules (src/data/**) and in infrastructure (src/db/**, src/db.ts): feature code holds a `Db`,
// which has no query methods, and this scan keeps the ways around the type out of it.

const ROOT = new URL("..", import.meta.url).pathname;

/** src/db.ts holds the SQLite migrations: infrastructure, like src/db/. */
const INFRA = ["src/data/", "src/db/", "src/db.ts"];

/** Files the scan passes over, each with the reason. */
const EXCEPTIONS: Record<string, string> = {
  "src/itemtools/server/tools.ts": "reads the item snapshot file in the sandbox with node built-ins only: no Db and no Kysely there",
};

const QUERY_CALLS = /\b(?:selectFrom|selectNoFrom|insertInto|updateTable|deleteFrom|replaceInto|mergeInto|queryDb)\(|\.prepare\(|\.script\(|\bdb\.k\b|\.k\./;
const SQL_TEXT = /\bsql(?:<(?:[^<>\n]|<(?:[^<>\n]|<[^<>\n]*>)*>)*>)?`|\bsql\.(?:raw|ref)\b|["'`]\s*(?:SELECT|INSERT|UPDATE|DELETE|WITH)\s+[A-Za-z_*(]/;
const FROM = /(?:\bfrom\s+|\bimport\s*\(\s*)["']([^"']+)["']/g;
const INFRA_FILES = new Set(["src/db/kx.ts", "src/db/sql.ts", "src/db/portable.ts", "src/db/query-db.ts", "src/db/search.ts", "src/db/types.ts"]);
const MODULE_PUBLIC = new Set(["index.ts", "types.ts"]);

/** Why `text` of the file `file` (a path from the repo root) breaks the boundary, or null. */
function violation(file: string, text: string): string | null {
  const call = QUERY_CALLS.exec(text);
  if (call) return `query call ${call[0]}`;
  const lit = SQL_TEXT.exec(text);
  if (lit) return `SQL text ${lit[0]}`;
  for (const m of text.matchAll(FROM)) {
    const spec = m[1];
    if (spec === "kysely") return "imports kysely";
    if (!spec.startsWith(".")) continue;
    const target = relative(ROOT, resolve(ROOT, dirname(file), spec));
    if (INFRA_FILES.has(target)) return `imports ${target}`;
    const mod = /^src\/data\/([^/]+)\/(.+)$/.exec(target);
    if (mod && mod[1] !== "views" && !MODULE_PUBLIC.has(mod[2])) return `imports ${target}`;
  }
  return null;
}

test("nothing outside src/data and src/db queries the database, and no exception is out of date", () => {
  const found = new Map<string, string>();
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (p.endsWith(".ts")) {
        const file = relative(ROOT, p);
        if (INFRA.some((i) => file === i || file.startsWith(i))) continue;
        const why = violation(file, readFileSync(p, "utf8"));
        if (why) found.set(file, why);
      }
    }
  };
  walk(join(ROOT, "src"));
  assert.deepEqual([...found].filter(([f]) => !(f in EXCEPTIONS)).map(([f, why]) => `${f}: ${why}`), []);
  assert.deepEqual(Object.keys(EXCEPTIONS).filter((f) => !found.has(f)), [], "exceptions that are not needed");
});

test("the scan flags query calls, SQL text and imports of query internals, and passes plain code", () => {
  assert.match(violation("src/x.ts", "db.k.selectFrom('t')") ?? "", /query call/);
  assert.match(violation("src/x.ts", "const q = sql`select 1`") ?? "", /SQL text/);
  assert.match(violation("src/x.ts", 'const q = "SELECT a FROM t"') ?? "", /SQL text/);
  assert.match(violation("src/x.ts", 'import { sql } from "kysely";') ?? "", /kysely/);
  assert.match(violation("src/x.ts", 'import * as kx from "./db/kx.ts";') ?? "", /kx\.ts/);
  assert.match(violation("src/x.ts", 'import type { QueryDb } from "./db/query-db.ts";') ?? "", /query-db\.ts/);
  assert.match(violation("src/x.ts", 'import { f } from "./data/mirror/fragments.ts";') ?? "", /fragments/);
  assert.equal(violation("src/x.ts", 'import { f } from "./data/mirror/index.ts";\nconst s = "select an item";'), null);
  assert.equal(violation("src/x.ts", 'import { v } from "./data/views/snapshot.ts";'), null);
});

/**
 * The old core's tables, frozen at the cut-over (design 8.2) and dropped after the rollback window. `lane_state` is left out: the
 * runner keeps its marks there; so are `item_settled*`: classification settles its verdicts there; and `review_gates`: the landing's
 * live review read stores there for the planner (src/merge/changes-requested.ts).
 */
const FROZEN_TABLES = [
  "item_workflows", "workflow_events", "workflow_actions", "preapprovals", "operator_fixups", "item_plans", "item_plans_rev", "plan_history", "lane_next",
  "item_status", "item_status_moves", "liveness_items", "liveness_state", "review_state",
  "merge_state", "merge_holds", "fast_track", "fixups", "ci_fixes", "conflict_merges", "main_fixes", "fix_attempts", "patch_checks", "model_checks", "push_outcomes",
  "fix_sessions", "fix_session_turns", "implementations", "implementation_rounds", "verifications", "screenshot_config", "screenshot_runs", "premerge_reviews",
  "premerge_followups", "review_followups", "postmerge_reviews", "postmerge_followups", "held_followups", "opus_carried_fixes", "conversations", "conversation_turns",
  "conversation_cards", "conversation_includes", "autorepins", "autorepin_offs", "decisions", "decision_prepares", "decision_opinions", "decision_comments",
  "decision_claims", "decision_choices", "decision_items",
];

/** Files that read or write the frozen tables: the item core's one-time move off them, the rollback intent, their live topics. */
const FROZEN_READERS = new Set(["src/item/migrate.ts", "src/item/export-intent.ts", "src/db/core-v2-cutover.ts", "src/data/frozen/triggers.ts"]);

/** The frozen table that `text` reads, writes, names as a table (`main.<t>`, `<t> as x`) or registers a live topic source on, or null. */
function frozenTableOf(text: string): string | null {
  for (const t of FROZEN_TABLES) {
    const query = new RegExp(`\\b(?:selectFrom|insertInto|updateTable|deleteFrom|replaceInto|mergeInto|innerJoin|leftJoin|rightJoin|fullJoin)\\(\\s*["'\`](?:main\\.)?${t}\\b`
      + `|\\b(?:FROM|JOIN|INTO|UPDATE)\\s+(?:main\\.)?${t}\\b|\\btable:\\s*["']${t}["']|["'\`](?:main\\.${t}\\b|${t} as \\w)`);
    if (query.test(text)) return t;
  }
  return null;
}

test("nothing but the cut-over and the schema reads or writes the old core's frozen tables", () => {
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name), file = relative(ROOT, p);
      if (e.isDirectory()) walk(p);
      // src/db.ts and src/db/ hold the schema, its migrations and the copy, which keep the tables until the drop migration.
      else if (p.endsWith(".ts") && !FROZEN_READERS.has(file) && file !== "src/db.ts" && !file.startsWith("src/db/")) {
        const t = frozenTableOf(readFileSync(p, "utf8"));
        if (t) found.push(`${file}: ${t}`);
      }
    }
  };
  walk(join(ROOT, "src"));
  assert.deepEqual(found, []);
});

test("the frozen-table scan flags reads, writes and topic sources, and passes the same name in prose and in longer names", () => {
  assert.equal(frozenTableOf('q.k.selectFrom("main.decisions as d")'), "decisions");
  assert.equal(frozenTableOf("db.prepare(`UPDATE fixups SET state = 'x'`)"), "fixups");
  assert.equal(frozenTableOf('{ table: "item_workflows" }'), "item_workflows");
  assert.equal(frozenTableOf('const T = "main.preapprovals";'), "preapprovals");
  assert.equal(frozenTableOf("// a question replaces the old decisions; from fixups to tasks"), null);
  assert.equal(frozenTableOf('q.k.selectFrom("decision_items_view")'), null);
});
