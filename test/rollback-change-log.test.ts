// The old core's change log survives the item core's migration: an old release pinned for a rollback (design 10.5) serves on
// this schema without migrating it, and its planner reads item_changes and plan_full and calls ac_mark_full (Postgres).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "change-log-"));

test("a migrated database logs planner-input writes for an old release's planner", async () => {
  const db = await connectDb(join(dir, "c.db"));
  const gen = async () => Number(((await db.prepare("SELECT seq FROM plan_full WHERE id = 1").get()) as { seq: number } | undefined)?.seq ?? -1);
  await db.write(async () => { await db.prepare("DELETE FROM item_changes").run(); });

  await db.write(async () => {
    await db.prepare("INSERT INTO item_rank (repo, number, score, breakdown, computed_at) VALUES ('o/r', 7, 1, '{}', '2026-11-29T00:00:00Z')").run();
  });
  assert.deepEqual((await db.prepare("SELECT repo, number FROM item_changes").all()).map((r) => `${r.repo}#${Number(r.number)}`), ["o/r#7"]);

  const before = await gen();
  await db.write(async () => {
    await db.prepare("INSERT INTO settings (key, value) VALUES ('change-log-test', '1') ON CONFLICT (key) DO UPDATE SET value = excluded.value").run();
  });
  assert.ok(await gen() > before, "a write to a global input moves the full-pass generation");
  if (db.dialect === "postgres") {
    // A bulk write's end (the old core's endBulk) takes its full-pass mark through this function.
    const mark = await gen();
    await db.write(async () => { await db.prepare("SELECT ac_mark_full('bulk:test')").get(); });
    assert.ok(await gen() > mark, "ac_mark_full moves the generation at commit");
  }
  await db.close();
});
