// Once: the tasks table of a database made before the `plan` task kind gets the CHECK that allows it (src/task/contract.ts
// TASK_KINDS). SQLite cannot alter a CHECK, so the table is made again (connect(), src/db.ts); Postgres swaps the constraint
// inside migratePg (src/db/pg-triggers.ts). A table that allows `plan` already is left alone.
import type { DatabaseSync } from "node:sqlite";
import type { PgClient } from "./pg-triggers.ts";

/** The task kinds of tasks.kind's CHECK before `plan`, and with it (src/task/contract.ts TASK_KINDS). */
const TASK_KINDS_BEFORE_PLAN = "'implement', 'do')";
const TASK_KINDS_WITH_PLAN = "'implement', 'plan', 'do')";

/**
 * A tasks table made before the `plan` kind refuses it in its CHECK, which SQLite cannot alter: the table is made again with the
 * wider CHECK, its rows copied, ids and indexes kept. Its triggers are dropped with it; connect() creates them again after this.
 */
export function widenTaskKinds(db: DatabaseSync): void {
  const sqlOf = () => (db.prepare("SELECT sql FROM main.sqlite_master WHERE type = 'table' AND name = 'tasks'").get() as { sql: string } | undefined)?.sql ?? "";
  if (!sqlOf().includes(TASK_KINDS_BEFORE_PLAN)) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    const sql = sqlOf();
    if (sql.includes(TASK_KINDS_BEFORE_PLAN)) {
      const indexes = (db.prepare("SELECT sql FROM main.sqlite_master WHERE type = 'index' AND tbl_name = 'tasks' AND sql IS NOT NULL").all() as { sql: string }[]).map((r) => r.sql);
      const cols = (db.prepare("PRAGMA main.table_info(tasks)").all() as { name: string }[]).map((c) => `"${c.name}"`).join(", ");
      db.exec(sql.replace(TASK_KINDS_BEFORE_PLAN, TASK_KINDS_WITH_PLAN).replace(/^CREATE TABLE\s+(?:main\.)?"?tasks"?/i, "CREATE TABLE main.tasks_widened"));
      db.exec(`INSERT INTO main.tasks_widened (${cols}) SELECT ${cols} FROM main.tasks`);
      db.exec("DROP TABLE main.tasks");
      // Other tables' triggers name tasks; the legacy rename leaves them as written, and the name is tasks again after it.
      db.exec("PRAGMA legacy_alter_table = ON");
      try { db.exec("ALTER TABLE main.tasks_widened RENAME TO tasks"); } finally { db.exec("PRAGMA legacy_alter_table = OFF"); }
      for (const ix of indexes) db.exec(ix);
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

/** The tasks.kind CHECK of src/schema.sql, as Postgres gets it. */
const KIND_CHECK = "CHECK (kind IN ('review', 'fix', 'ci-fix', 'conflict', 'update', 'implement', 'plan', 'do'))";

/**
 * The kind CHECK constraints of tasks that list `implement` without `plan` are dropped and the wide one added. NOT VALID skips the
 * scan under the table lock; every stored row has a known kind, and the validation that follows takes a lighter lock.
 */
export async function widenTaskKindsPg(client: PgClient): Promise<void> {
  const old = (await client.query(`SELECT conname::text AS name FROM pg_constraint WHERE conrelid = 'tasks'::regclass AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%''implement''%' AND pg_get_constraintdef(oid) NOT LIKE '%''plan''%' AND pg_get_constraintdef(oid) NOT LIKE '%pushes%'`)).rows as { name: string }[];
  if (!old.length) return;
  await client.query(`ALTER TABLE tasks ${old.map((r) => `DROP CONSTRAINT "${r.name.replace(/"/g, '""')}"`).join(", ")}, ADD CONSTRAINT tasks_kind_plan_check ${KIND_CHECK} NOT VALID`);
  await client.query("ALTER TABLE tasks VALIDATE CONSTRAINT tasks_kind_plan_check");
}
