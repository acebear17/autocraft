// A Task Runner change steps only the items that runner takes now (src/item/runner-wake.ts): the others waiting on it get their
// wait's detail rewritten, and the next ones are stepped by their claims once a slot frees. Its own file, so the routing's
// per-process caches start empty.
import assert from "node:assert/strict";
import { test } from "node:test";
import { world } from "./world-db.ts";
import type { Db } from "../src/db/index.ts";
import { claim, taskWork } from "../src/runner/core-steps.ts";
import { insertTask, loadTask } from "../src/data/task/index.ts";
import { loadItemRows } from "../src/data/item/index.ts";
import { queryDb } from "../src/db/query-db.ts";
import { createEnv } from "../src/build/envs.ts";
import { applyRunnerChange } from "../src/item/runner-wake.ts";
import { itemId, type ItemKey } from "../src/item/contract.ts";

const HEAD = "sha1";

test("a runner change steps only the items the runner takes now; the next ones follow as its slots free", async () => {
  const w = await (await world()).repo();
  const db = w.db as unknown as Db;
  const q = queryDb(db);
  const now = new Date().toISOString();
  const at = (s: number) => new Date(Date.parse(now) + s * 1_000).toISOString();
  await w.db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1')").run();
  await createEnv(db, { id: "pods", label: "Pods", kind: "kubernetes", slots: 20, settings: { image: "autocraft:test", workspaceSlots: 20 } }, "op");

  // maint's Task Runner is online with two slots for tasks (a third is its fast lane); the items still read it as offline.
  await w.db.prepare("INSERT INTO access (login, role) VALUES ('maint', 'maintainer')").run();
  const tok = await q.get(q.k.insertInto("main.mcp_tokens").values({ login: "maint", token_hash: "t-maint", label: "test", created_at: now, expires_at: new Date(Date.now() + 86_400_000).toISOString(), kind: "runner", can_run: 1, can_agent: 1 }).returning("id"));
  await q.run(q.k.insertInto("main.remote_helpers").values({ token_id: Number(tok!.id), login: "maint", readiness: "ready", reason: null, harness: "claude", models: JSON.stringify({ top: "claude-opus-4-5", mid: "claude-sonnet-4-5", small: "claude-haiku-4-5" }), reserve: "{}", reported_at: Date.now(), slots: 3, busy: 0, idle_claim_at: Date.now() }));

  // Five PRs maint approved, each waiting for maint's runner with a queued fix maint asked for.
  const items: ItemKey[] = [];
  const taskOf = new Map<string, number>();
  for (const n of [1, 2, 3, 4, 5]) {
    const item = { repo: "app", number: n };
    await w.pr(n);
    const task = await insertTask(db, { item, kind: "fix", scope: null, pushes: true, instruction: "fix it", trigger: {}, requestedBy: { login: "maint", at: now, via: "github" }, headAtStart: HEAD }, now);
    await w.db.prepare(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, approved_via, started_by, started_at, started_via, accepted_head, seen_head, wait_kind, wait_ref, wait_since, wait_detail, updated_at)
      VALUES ('app', ?, 'pr', 'waiting', 'merge', 'maint', ?, 'github', 'maint', ?, 'github', ?, ?, 'runner', 'login:maint', ?, ?, ?)`)
      .run(n, now, now, HEAD, HEAD, now, JSON.stringify({ task: "fix", taskId: task.id, login: "maint", why: "offline", offlineSince: now }), now);
    items.push(item);
    taskOf.set(itemId(item), task.id);
  }

  const stepped = await applyRunnerChange(db, { kind: "runner-changed", login: "maint", at: at(1), keys: [{ kind: "runner", ref: "login:maint" }, { kind: "runner", ref: "repo:app" }] });
  assert.deepEqual(stepped.map((r) => itemId(r.item)), ["app#1", "app#2"], "the two items the runner takes now, in claim order, and no more");
  const rows = await loadItemRows(db, items);
  for (const item of items.slice(2)) {
    const wait = rows.get(itemId(item))!.wait;
    assert.equal(wait?.kind, "runner");
    assert.equal(wait.ref, "login:maint", "the others keep waiting on the runner");
    assert.notEqual(wait.kind === "runner" && wait.detail.why, "offline", "their wait no longer reads the runner as offline");
  }

  // The schedule binds the two tasks the runner takes, and each claim steps its item.
  const routed = await taskWork(db, at(2));
  assert.deepEqual(routed.map((r) => r.task.id).sort((a, b) => a - b), [taskOf.get("app#1"), taskOf.get("app#2")]);
  const runs = [];
  for (const r of routed) runs.push((await claim(db, (await loadTask(db, r.task.id))!, "maint", at(2)))!);
  assert.equal(runs.length, 2);
  assert.ok((await taskWork(db, at(3))).every((r) => r.login === null), "a full runner takes no further task");

  // One run ends: its slot goes to the next task in claim order, whose claim steps its item.
  await w.db.prepare("UPDATE task_runs SET ended_at = ?, end_kind = 'outcome', outcome = 'pushed' WHERE id = ?").run(at(4), runs[0]!.run.id);
  await w.db.prepare("UPDATE tasks SET state = 'done', ended_at = ? WHERE id = ?").run(at(4), runs[0]!.task.id);
  const next = (await taskWork(db, at(5))).filter((r) => r.login !== null);
  assert.deepEqual(next.map((r) => r.task.id), [taskOf.get("app#3")]);
  assert.ok(await claim(db, (await loadTask(db, next[0]!.task.id))!, "maint", at(5)));
  assert.equal((await loadItemRows(db, [items[2]!])).get("app#3")!.state, "working", "the claim stepped the next item");
  w.close();
});

test("a shared runner going offline under many waiting items steps none of them and rewrites their waits in one go", async () => {
  const w = await (await world()).repo();
  const db = w.db as unknown as Db;
  const q = queryDb(db);
  const now = new Date().toISOString();
  await w.db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1')").run();
  // pool's Task Runner takes anything, and stopped reporting an hour ago; maint, who approved the PRs, has none.
  await w.db.prepare("INSERT INTO access (login, role) VALUES ('pool', 'maintainer'), ('maint', 'maintainer')").run();
  const tok = await q.get(q.k.insertInto("main.mcp_tokens").values({ login: "pool", token_hash: "t-pool", label: "test", created_at: now, expires_at: new Date(Date.now() + 86_400_000).toISOString(), kind: "runner", can_run: 1, can_agent: 1 }).returning("id"));
  await q.run(q.k.insertInto("main.remote_helpers").values({ token_id: Number(tok!.id), login: "pool", readiness: "ready", reason: null, harness: "claude", models: JSON.stringify({ top: "claude-opus-4-5", mid: "claude-sonnet-4-5", small: "claude-haiku-4-5" }), reserve: "{}", reported_at: Date.now() - 3_600_000, slots: 3, busy: 0, idle_claim_at: Date.now() }));

  // Many PRs maint approved wait on the repo's shared runners, as their steps left them while pool was online.
  const n = 30;
  for (let i = 1; i <= n; i++) {
    await w.pr(i);
    const task = await insertTask(db, { item: { repo: "app", number: i }, kind: "fix", scope: null, pushes: true, instruction: "fix it", trigger: {}, requestedBy: null, headAtStart: HEAD }, now);
    await w.db.prepare(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, approved_via, accepted_head, seen_head, wait_kind, wait_ref, wait_since, wait_detail, updated_at)
      VALUES ('app', ?, 'pr', 'waiting', 'merge', 'maint', ?, 'github', ?, ?, 'runner', 'repo:app', ?, ?, ?)`)
      .run(i, now, HEAD, HEAD, now, JSON.stringify({ task: "fix", taskId: task.id }), now);
  }

  const later = new Date(Date.parse(now) + 1_000).toISOString();
  const stepped = await applyRunnerChange(db, { kind: "runner-changed", login: "pool", at: later, keys: [{ kind: "runner", ref: "login:pool" }, { kind: "runner", ref: "repo:app" }] });
  assert.deepEqual(stepped, [], "the runner takes none of them, so none takes a step");
  const rows = await w.rows("SELECT wait_ref, wait_since, version FROM item_state WHERE repo = 'app' ORDER BY number");
  assert.equal(rows.length, n);
  for (const r of rows) {
    assert.equal(r.wait_ref, "login:maint", "each now waits on its approver's runner");
    assert.equal(r.wait_since, later, "from the change");
    assert.equal(Number(r.version), 1);
  }
  const lines = await w.rows("SELECT number FROM item_events WHERE kind = 'runner-changed'");
  assert.equal(lines.length, n, "one history line for each wait that moved");
  w.close();
});
