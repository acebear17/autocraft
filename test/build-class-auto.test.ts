// Opening a database whose kubernetes environment stored `craft-build-task` (every environment's stored default before build
// pods chose their own class) makes it automatic; an operator's other class stays.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { sqliteOnly } from "./test-db.ts";
import { createEnv, envSettings } from "../src/build/envs.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "build-class-auto-"));
after(() => rmSync(dir, { recursive: true, force: true }));

test("a stored craft-build-task class becomes automatic; another class stays", { skip: sqliteOnly("SQLite migration on connect in src/db/build-class-auto.ts; Postgres runs the same change in migratePg") }, async () => {
  const path = join(dir, "m.db");
  const db = await connectDb(path);
  await createEnv(db, { id: "old", label: "Old", kind: "kubernetes", slots: 1, settings: { priorityClassName: "craft-build-task" } }, "op");
  await createEnv(db, { id: "set", label: "Set", kind: "kubernetes", slots: 1, settings: { priorityClassName: "ops-builds" } }, "op");
  await db.close();

  const opened = await connectDb(path);
  const classOf = async (id: string) => {
    const r = await opened.get(opened.k.selectFrom("build_envs").select("settings").where("id", "=", id));
    return envSettings({ settings: JSON.parse(r!.settings!) }).priorityClassName;
  };
  assert.equal(await classOf("old"), null);
  assert.equal(await classOf("set"), "ops-builds");
  await opened.close();
});
