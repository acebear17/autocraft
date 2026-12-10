// Opening a database from before the switch gated only automatic work switches off, once, the repos that had no write approval of the
// release before it, keeps the switch of repos that had one, and lowers the PR status comments' daily limit for the ramp.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { sqliteOnly } from "./test-db.ts";
import { PR_STATUS_RAMP, SWITCH_OFF_DONE } from "../src/db/switch-off-unapproved.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "switch-off-"));
after(() => rmSync(dir, { recursive: true, force: true }));

test("repos without an old write approval are switched off once; repos with one keep their switch", { skip: sqliteOnly("SQLite data migration in src/db.ts backfill(); Postgres runs the same statements in migratePg") }, async () => {
  const path = join(dir, "m.db");
  const db = await connectDb(path);
  const at = "2026-01-01T00:00:00Z";
  await db.run(db.k.deleteFrom("tracked_repos"));
  for (const name of ["plain", "fixonly", "approved", "off"]) {
    await db.run(db.k.insertInto("tracked_repos").values({ name, added_by: "op", added_at: at, pipeline: name === "off" ? 0 : 1 }));
  }
  await db.run(db.k.insertInto("repo_step_approvals").values([{ repo: "fixonly", step: "mainfix", by: "op", at }, { repo: "approved", step: "merge", by: "op", at }]));
  // A database in use (it ran a job) from before this release: no marker, an older schema stamp.
  await db.run(db.k.insertInto("jobs").values({ step: "sync", params: "{}", requested_by: "pipeline", requested_at: at, state: "done" }));
  await db.run(db.k.deleteFrom("settings").where("key", "in", [SWITCH_OFF_DONE, "schema_stamp"]));
  await db.close();

  const again = await connectDb(path);
  const on = async () => (await again.all(again.k.selectFrom("tracked_repos").select(["name", "pipeline", "switched_by"]).orderBy("name")))
    .map((r) => `${r.name}:${r.pipeline}:${r.switched_by ?? "-"}`);
  assert.deepEqual(await on(), ["approved:1:-", "fixonly:0:migration", "off:0:-", "plain:0:migration"]);
  const audit = await again.all(again.k.selectFrom("audit").select(["target", "details"]).where("action", "=", "repo-pipeline").where("login", "=", "migration").orderBy("target"));
  assert.deepEqual(audit.map((a) => a.target), ["fixonly", "plain"]);
  assert.match(audit[0]!.details ?? "", /no write approval/);
  const limit = await again.get(again.k.selectFrom("stage_limits").select(["per_day", "limit_set"]).where("step", "=", "pr-status"));
  assert.deepEqual({ ...limit }, { per_day: PR_STATUS_RAMP, limit_set: 1 });
  // A maintainer switches a repo on again: the migration does not run a second time.
  await again.run(again.k.updateTable("tracked_repos").set({ pipeline: 1 }).where("name", "=", "plain"));
  await again.run(again.k.deleteFrom("settings").where("key", "=", "schema_stamp"));
  await again.close();
  const third = await connectDb(path);
  assert.equal((await third.get(third.k.selectFrom("tracked_repos").select("pipeline").where("name", "=", "plain")))?.pipeline, 1);
  await third.close();
});
