// Opening a database from before `sonarcloud / *` was a default optional check gives each stored list that names a job of the
// SonarCloud workflow the prefix, once; lists that already have it, that name no such job, that an operator removed it from, or
// that cannot be read stay as they are.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { sqliteOnly } from "./test-db.ts";
import { SONAR_PREFIX_DONE } from "../src/db/sonar-prefix.ts";
import { addAudit } from "../src/data/control/audit.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "sonar-prefix-"));
after(() => rmSync(dir, { recursive: true, force: true }));

test("stored lists naming a sonarcloud / job gain sonarcloud / * once; others stay", { skip: sqliteOnly("SQLite data migration in src/db.ts backfill(); Postgres runs the same change in migratePg") }, async () => {
  const path = join(dir, "m.db");
  const db = await connectDb(path);
  const old = ["sonarcloud / SonarCloud Scan", "SonarCloud Code Analysis"];
  const stored: Record<string, string> = {
    "optional_checks:old": JSON.stringify(old),
    "optional_checks:has": JSON.stringify(["sonarcloud / SonarCloud Scan", "sonarcloud / *"]),
    "optional_checks:analysis": JSON.stringify(["SonarCloud Code Analysis"]),
    "optional_checks:lint": JSON.stringify(["lint"]),
    "optional_checks:broken": "not json",
    "optional_checks:object": JSON.stringify({ x: 1 }),
    "optional_checks:removed": JSON.stringify(old),
  };
  await db.run(db.k.deleteFrom("settings").where("key", "in", Object.keys(stored)));
  await db.run(db.k.insertInto("settings").values(Object.entries(stored).map(([key, value]) => ({ key, value }))));
  // An operator removed the prefix from this repo's list before the upgrade.
  await addAudit(db, [{ login: "operator", action: "optional-check-remove", target: "removed", details: { check: "sonarcloud / *" } }]);
  // A database from before this release: no marker, an older schema stamp.
  await db.run(db.k.deleteFrom("settings").where("key", "in", [SONAR_PREFIX_DONE, "schema_stamp"]));
  await db.close();

  const lists = async (d: typeof db) => Object.fromEntries((await d.all(d.k.selectFrom("settings").select(["key", "value"]).where("key", "in", Object.keys(stored))))
    .map((r) => [r.key, r.value]));
  const opened = await connectDb(path);
  const first = await lists(opened);
  const list = JSON.parse(first["optional_checks:old"]!) as string[];
  assert.deepEqual(list.slice(0, old.length), old, "the old entries stay, in order");
  assert.ok(list.includes("sonarcloud / *"), "the list that names a sonarcloud / job gains the prefix");
  assert.equal(list.length, old.length + 1);
  for (const key of Object.keys(stored).filter((k) => k !== "optional_checks:old")) assert.equal(first[key], stored[key], `${key} is unchanged`);
  assert.ok(await opened.get(opened.k.selectFrom("settings").select("key").where("key", "=", SONAR_PREFIX_DONE)), "the marker is stored");

  // An operator removes the prefix again: a second migration run does not bring it back.
  await opened.run(opened.k.updateTable("settings").set({ value: stored["optional_checks:old"]! }).where("key", "=", "optional_checks:old"));
  await opened.run(opened.k.deleteFrom("settings").where("key", "=", "schema_stamp"));
  await opened.close();
  const again = await connectDb(path);
  assert.deepEqual(await lists(again), stored);
  await again.close();
});
