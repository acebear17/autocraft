// The load rig gives each Task Runner the scenario's Max calls at once on its credential (remote_helpers.max_calls), which the
// claim reads: a credential with no status row gets one with no status, and one that has reported keeps its status.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { connect } from "../src/db.ts";
import { DEFAULT_MAX_CALLS } from "../src/data/runners/index.ts";
import { loadRunnerRole } from "../src/data/runners/cross.ts";
import { setRunnerMaxCalls } from "../scripts/loadtest/rig.mjs";
import { SCRATCH } from "./scratch.ts";
import { dbFor } from "./helpers/raw-db.ts";
import { sqliteOnly } from "./test-db.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "loadtest-rig-max-calls-"));
after(() => rmSync(dir, { recursive: true, force: true }));

test("the rig's limit reaches the claim for a runner with and without a status row", { skip: sqliteOnly("the rig writes its SQLite file through a raw handle") }, async () => {
  const sync = connect(join(dir, "rig.db"));
  const db = await dbFor(sync);
  const at = "2026-01-01T00:00:00Z";
  sync.prepare("INSERT INTO main.access (login, role, added_by, added_at) VALUES ('rig-user', 'maintainer', 'rig', ?)").run(at);
  const token = (hash: string): number => Number(sync.prepare("INSERT INTO main.mcp_tokens (login, token_hash, created_at, expires_at, kind) VALUES ('rig-user', ?, ?, ?, 'runner') RETURNING id")
    .get(hash, at, new Date(Date.now() + 86_400_000).toISOString())!.id);
  const a = token("a"), b = token("b");
  sync.prepare("INSERT INTO main.remote_helpers (token_id, login, readiness, harness, models, reserve, reported_at, slots) VALUES (?, 'rig-user', 'ready', 'claude', '{}', '{}', 5, 3)").run(b);
  const status = (id: number) => ({ ...sync.prepare("SELECT readiness, reported_at, slots, max_calls FROM main.remote_helpers WHERE token_id = ?").get(id) });
  const before = status(b);

  const [two, five] = [2, 5];
  assert.ok(![two, five].includes(DEFAULT_MAX_CALLS), "limits the default would not give");
  setRunnerMaxCalls(sync, a, "rig-user", two);
  setRunnerMaxCalls(sync, b, "rig-user", five);
  const now = Date.now();
  assert.equal((await loadRunnerRole(db, a, now))?.maxCalls, two);
  assert.equal((await loadRunnerRole(db, b, now))?.maxCalls, five);
  assert.equal(status(a).reported_at, 0, "a credential with no status row gets one with no status");
  assert.deepEqual(status(b), { ...before, max_calls: five }, "a reported status stays");

  // Set again: only the limit changes.
  const placeholder = status(a);
  setRunnerMaxCalls(sync, a, "rig-user", five);
  assert.deepEqual(status(a), { ...placeholder, max_calls: five });
  assert.equal((await loadRunnerRole(db, a, now))?.maxCalls, five);
  await db.close();
});
