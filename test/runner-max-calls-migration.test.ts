// Opening a database that still has a user's `max_calls` setting (from when Max calls at once was one setting for all of a user's
// Task Runners) gives each of that user's runner credentials the value where it has none, makes a status row for a credential that
// has none, leaves out-of-range values alone, and deletes the user rows; a second open changes nothing.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { sqliteOnly } from "./test-db.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "runner-max-calls-"));
after(() => rmSync(dir, { recursive: true, force: true }));

test("a user's max_calls row becomes the value of each of their runners that has none, then goes", { skip: sqliteOnly("SQLite migration on connect in src/db/runner-max-calls.ts; Postgres runs the same statements in migratePg") }, async () => {
  const path = join(dir, "m.db");
  const db = await connectDb(path);
  const at = "2026-01-01T00:00:00Z";
  const token = async (login: string, hash: string, kind: "runner" | "connector"): Promise<number> => {
    await db.run(db.k.insertInto("mcp_tokens").values({ login, token_hash: hash, created_at: at, expires_at: "2027-01-01T00:00:00Z", kind }));
    return (await db.get(db.k.selectFrom("mcp_tokens").select("id").where("token_hash", "=", hash)))!.id;
  };
  const helper = (token_id: number, login: string, max_calls: number | null) =>
    db.run(db.k.insertInto("remote_helpers").values({ token_id, login, readiness: "ready", harness: "claude", models: "{}", reserve: "{}", reported_at: 5, max_calls }));
  const setting = (login: string, key: string, value: string) => db.run(db.k.insertInto("user_settings").values({ login, key, value, updated_at: at }));

  // alice: a runner with a status row and no limit, one without a status row, one that has its own limit, and a connector token.
  const a1 = await token("alice", "a1", "runner");
  const a2 = await token("alice", "a2", "runner");
  const a3 = await token("alice", "a3", "runner");
  const a4 = await token("alice", "a4", "connector");
  await helper(a1, "alice", null);
  await helper(a3, "alice", 9);
  await setting("alice", "max_calls", "7");
  // bob: a value outside 1 to 64, which is not copied. carol: no max_calls row, only another setting.
  const b1 = await token("bob", "b1", "runner");
  const b2 = await token("bob", "b2", "runner");
  await helper(b1, "bob", null);
  await setting("bob", "max_calls", "99");
  const c1 = await token("carol", "c1", "runner");
  await setting("carol", "reserve_weekly", "30");
  await db.close();

  const rows = async (d: typeof db) => (await d.all(d.k.selectFrom("remote_helpers").select(["token_id", "login", "readiness", "reported_at", "max_calls"]).orderBy("token_id")))
    .map((r) => ({ ...r }));
  const keys = async (d: typeof db) => (await d.all(d.k.selectFrom("user_settings").select(["login", "key"]).orderBy("login"))).map((r) => `${r.login}:${r.key}`);
  const opened = await connectDb(path);
  const afterFirst = await rows(opened);
  assert.deepEqual(afterFirst, [
    { token_id: a1, login: "alice", readiness: "ready", reported_at: 5, max_calls: 7 },
    { token_id: a2, login: "alice", readiness: "paused", reported_at: 0, max_calls: 7 },
    { token_id: a3, login: "alice", readiness: "ready", reported_at: 5, max_calls: 9 },
    { token_id: b1, login: "bob", readiness: "ready", reported_at: 5, max_calls: null },
  ]);
  assert.ok(![a4, b2, c1].some((id) => afterFirst.some((r) => r.token_id === id)), "no status row for a connector token, an out-of-range value or a user without the setting");
  assert.deepEqual(await keys(opened), ["carol:reserve_weekly"]);
  await opened.close();

  // A second open changes nothing.
  const again = await connectDb(path);
  assert.deepEqual(await rows(again), afterFirst);
  assert.deepEqual(await keys(again), ["carol:reserve_weekly"]);
  await again.close();
});
