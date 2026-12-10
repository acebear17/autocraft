// Task routing hands out no more workspace slots than are free (src/runner/core-steps.ts routedTasks): with one free slot and
// several queued pushing tasks, the schedule queues one task job, not one per task, and the next only once a slot frees. Its own
// file, so the routing's per-process cache of which tasks wait for a runner starts empty.
import assert from "node:assert/strict";
import { test } from "node:test";
import { world } from "./world-db.ts";
import type { Db } from "../src/db/index.ts";
import { claim, taskWork } from "../src/runner/core-steps.ts";
import { insertTask, loadTask } from "../src/data/task/index.ts";
import { queryDb } from "../src/db/query-db.ts";
import { createEnv } from "../src/build/envs.ts";
import { createWorkspace, endWorkspace } from "../src/build/workspaces.ts";

const HEAD = "sha1";

test("with one free workspace slot, task routing binds one of several queued pushing tasks, and the next only once a slot frees", async () => {
  const w = await (await world()).repo();
  const db = w.db as unknown as Db;
  const q = queryDb(db);
  const now = new Date().toISOString();
  await w.db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1')").run();

  // Item sessions run in the one Kubernetes environment, of two workspace slots; a workspace of the CLI holds one.
  await createEnv(db, { id: "pods", label: "Pods", kind: "kubernetes", slots: 2, settings: { image: "autocraft:test", workspaceSlots: 2 } }, "op");
  const cli = await createWorkspace(db, { repo: "app", baseSha: "a".repeat(40), envId: "pods", owner: "cli" });

  // maint, a maintainer, has a Task Runner online with room for every task here.
  await w.db.prepare("INSERT INTO access (login, role) VALUES ('maint', 'maintainer')").run();
  const tok = await q.get(q.k.insertInto("main.mcp_tokens").values({ login: "maint", token_hash: "t-maint", label: "test", created_at: now, expires_at: new Date(Date.now() + 86_400_000).toISOString(), kind: "runner", can_run: 1, can_agent: 1 }).returning("id"));
  await q.run(q.k.insertInto("main.remote_helpers").values({ token_id: Number(tok!.id), login: "maint", readiness: "ready", reason: null, harness: "claude", models: JSON.stringify({ top: "claude-opus-4-5", mid: "claude-sonnet-4-5", small: "claude-haiku-4-5" }), reserve: "{}", reported_at: Date.now(), slots: 16, busy: 0, idle_claim_at: Date.now() }));

  // Three PRs maint approved, each waiting for a runner with a queued fix task maint asked for.
  const tasks = [];
  for (const n of [1, 2, 3]) {
    await w.pr(n);
    await w.db.prepare(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, approved_via, started_by, started_at, started_via, accepted_head, seen_head, wait_kind, wait_ref, wait_since, wait_detail, updated_at)
      VALUES ('app', ?, 'pr', 'waiting', 'merge', 'maint', ?, 'github', 'maint', ?, 'github', ?, ?, 'runner', 'login:maint', ?, ?, ?)`)
      .run(n, now, now, HEAD, HEAD, now, JSON.stringify({ task: "fix" }), now);
    tasks.push(await insertTask(db, {
      item: { repo: "app", number: n }, kind: "fix", scope: null, pushes: true, instruction: "fix it", trigger: {},
      requestedBy: { login: "maint", at: now, via: "github" }, headAtStart: HEAD,
    }, now));
  }
  const ids = new Set(tasks.map((t) => t.id));
  const queued = async (at: string) => (await taskWork(db, at)).filter((t) => ids.has(t.task.id));

  const first = await queued(now);
  assert.equal(first.length, 1, `one task job for the one free slot, not ${first.length}`);
  const task = (await loadTask(db, first[0]!.task.id))!;
  assert.ok(await claim(db, task, "maint", now), "the routed task's claim takes the free slot");

  // The claimed run holds the last slot: the other tasks get no job, though their answer "waits for a runner" is still kept.
  const later = new Date(Date.parse(now) + 1_000).toISOString();
  assert.deepEqual((await queued(later)).map((t) => t.task.id), [task.id], "only the claimed task's live run");

  // The CLI's workspace ends: its slot goes to one more of the queued tasks.
  assert.ok(await endWorkspace(db, cli));
  const freed = (await queued(new Date(Date.parse(now) + 2_000).toISOString())).filter((t) => t.task.id !== task.id);
  assert.equal(freed.length, 1, `one more task job for the freed slot, not ${freed.length}`);
  w.close();
});
