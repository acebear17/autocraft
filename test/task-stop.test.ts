// A task that ends other than by its own run gives back what it holds at once: its model calls are withdrawn (a leased one and
// one still queued, and a pushing task's push check), a read-only task's session ends with its workspace, and the gate's build
// task ends, which ends the gate's wait. Another task's call on the same item stays. The item stopping ends its pushing session;
// the session sweep ends sessions nothing will use again and keeps one an open item's running task may still bind. A read-only
// task leaves a workspace slot free for pushing tasks.
import assert from "node:assert/strict";
import { test } from "node:test";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";
import { queueWorkspaceCall } from "../src/build/workspace-call.ts";
import { createTask } from "../src/build/tasks.ts";
import { getWorkspace } from "../src/build/workspaces.ts";
import { loadTasks } from "../src/data/build/index.ts";
import { ensureItemRow } from "../src/data/item/index.ts";
import { bindTaskSession, insertRun, insertSession, insertTask, liveSession, moveTask, sessionsOf, updateSession } from "../src/data/task/index.ts";
import { podsOf } from "../src/item/facts.ts";
import type { EnvRecord } from "../src/data/build/index.ts";
import { awaitBuildTask, LINT_STEP } from "../src/task/build-check.ts";
import { PUSH_CHECK_ID } from "../src/task/push-check.ts";
import { endSession, sweepSessions } from "../src/task/session.ts";
import type { WorkspaceDeps } from "../src/task/workspace.ts";
import { endItemSessions, endSessionWork, stopTasks } from "../src/task/stop.ts";

const HEAD = "a".repeat(40);
const item = { repo: "open-app", number: 7 };

async function setup() {
  const db = await connectDb(":memory:");
  const now = new Date().toISOString();
  await putRepos(db, { name: "open-app", visibility: "public" });
  await db.run(db.k.insertInto("items").values({ repo: "open-app", number: 7, kind: "pr", state: "OPEN", title: "t", body: "b", author: "alice", created_at: now, updated_at: now }));
  const workspace = async (): Promise<number> => Number((await db.get(db.k.insertInto("workspaces")
    .values({ repo: "open-app", base_sha: HEAD, env_id: "pods", state: "ready", state_at: now, created_at: now, updated_at: now }).returning("id")))!.id);
  const call = async (ws: number, promptId = "workspace.try"): Promise<number> => await queueWorkspaceCall(db, {
    workspaceId: ws, promptId, promptVersion: "1", model: "opus", tier: "top", effort: "medium", stdin: "x", timeoutSeconds: 600, maxTurns: 50, items: [item],
  });
  const state = async (id: number): Promise<string> => (await db.get(db.k.selectFrom("remote_calls").select("state").where("id", "=", id)))!.state;
  /** A running task with its session, a workspace and the call bound to it; `leased` as a Task Runner holds it. */
  const running = async (o: { pushes: boolean; kind: "fix" | "review" | "do"; leased?: boolean }) => {
    const task = await insertTask(db, { item, kind: o.kind, scope: o.kind === "review" ? "final" : o.kind === "do" ? "read-only" : null, pushes: o.pushes, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD }, now);
    assert.ok(await moveTask(db, task.id, ["queued"], { state: "running", at: now }));
    const ws = await workspace();
    const session = await insertSession(db, { item, form: o.pushes ? "push" : "read-only", workspaceId: String(ws), head: HEAD, lastCallId: null, startedAt: now });
    await bindTaskSession(db, task.id, session.id);
    await insertRun(db, { taskId: task.id, try: 1, runner: { login: "bob", helper: null }, callId: null, workspaceId: String(ws), claimedAt: now });
    const c = await call(ws);
    if (o.leased) await db.run(db.k.updateTable("remote_calls").set({ state: "leased" }).where("id", "=", c));
    return { task, ws, session, call: c };
  };
  return { db, now, workspace, call, state, running };
}

test("a cancelled task's calls, read-only session and gate build task end at once; another task's call stays", async () => {
  const { db, now, workspace, call, state, running } = await setup();
  const fix = await running({ pushes: true, kind: "fix", leased: true });
  const review = await running({ pushes: false, kind: "review" });
  const chat = await running({ pushes: false, kind: "do" });
  const check = await call(await workspace(), PUSH_CHECK_ID);
  const lint = await createTask(db, { step: LINT_STEP, repo: item.repo, number: item.number, headSha: HEAD, baseSha: HEAD, requires: { os: "linux", toolchains: ["rust-stable"] }, plan: [{ name: "t", cmd: ["true"], network: "none", timeoutSec: 60 }] });
  const gateWait = awaitBuildTask(db, lint);

  for (const t of [fix.task, review.task]) assert.ok(await moveTask(db, t.id, ["running"], { state: "cancelled", at: now }));
  await db.write(async () => await stopTasks(db, [fix.task.id, review.task.id], now));

  assert.equal(await state(fix.call), "failed", "the leased turn is withdrawn, so its Task Runner stops it");
  assert.equal(await state(review.call), "failed", "the queued turn is withdrawn");
  assert.equal(await state(check), "failed", "the pushing task's push check is withdrawn");
  assert.notEqual(await state(chat.call), "failed", "a task that was not cancelled keeps its call");
  const sessions = new Map((await sessionsOf(db, item)).map((s) => [s.id, s.state]));
  assert.equal(sessions.get(review.session.id), "ended", "the read-only session ends with its task");
  assert.equal((await getWorkspace(db, review.ws))!.state, "ended", "and its workspace with it");
  assert.equal(sessions.get(fix.session.id), "live", "the pushing session stays for the item's next task");
  assert.equal((await loadTasks(db, [lint])).get(lint)!.state, "cancelled", "the gate's build task is cancelled");
  await Promise.race([gateWait, new Promise((_, no) => setTimeout(() => no(new Error("the gate's wait did not end")), 2000))]);

  // The item stops (held): its sessions that no live task runs in end; the chat's, which still runs, stays.
  assert.equal(await db.write(async () => await endItemSessions(db, item, now, "held")), 1);
  assert.equal((await getWorkspace(db, fix.ws))!.state, "ended");
  assert.equal(new Map((await sessionsOf(db, item)).map((s) => [s.id, s.state])).get(chat.session.id), "live");
  await db.close();
});

test("the session sweep ends sessions nothing uses again and keeps those a running task of an open item may bind", async () => {
  const { db, now, workspace } = await setup();
  await ensureItemRow(db, item, "pr", now);
  const left = await insertSession(db, { item, form: "read-only", workspaceId: String(await workspace()), head: HEAD, lastCallId: null, startedAt: now });
  assert.equal(await sweepSessions(db, now), 1, "a read-only session whose task is gone ends");
  assert.equal((await sessionsOf(db, item)).find((s) => s.id === left.id)!.state, "ended");

  const task = await insertTask(db, { item, kind: "review", scope: "final", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD }, now);
  assert.ok(await moveTask(db, task.id, ["queued"], { state: "running", at: now }));
  const making = await insertSession(db, { item, form: "read-only", workspaceId: null, head: null, lastCallId: null, startedAt: now });
  assert.equal(await sweepSessions(db, now), 0, "a running task may be between making its session and binding it");

  const closed = { repo: "open-app", number: 8 };
  await ensureItemRow(db, closed, "pr", now);
  await db.run(db.k.updateTable("item_state").set({ state: "closed" }).where("number", "=", 8));
  await insertSession(db, { item: closed, form: "push", workspaceId: null, head: null, lastCallId: null, startedAt: now });
  assert.equal(await sweepSessions(db, now), 1, "a closed item's pushing session ends");
  assert.equal((await sessionsOf(db, item)).find((s) => s.id === making.id)!.state, "live");
  await db.close();
});

test("ending a session read before its workspace request committed ends the new workspace and its call too", async () => {
  const { db, now, workspace, call, state } = await setup();
  const first = await workspace();
  const stale = await insertSession(db, { item, form: "read-only", workspaceId: String(first), head: HEAD, lastCallId: null, startedAt: now });
  // The session's workspace request commits after the read: a new workspace, with a call bound to it.
  const second = await workspace();
  assert.ok(await updateSession(db, stale.id, { workspaceId: String(second) }));
  const bound = await call(second);

  assert.ok(await db.write(async () => await endSessionWork(db, stale, now, "withdrawn: the item stopped")));
  assert.equal((await sessionsOf(db, item)).find((s) => s.id === stale.id)!.state, "ended");
  assert.equal((await getWorkspace(db, first))!.state, "ended", "the workspace read ends");
  assert.equal((await getWorkspace(db, second))!.state, "ended", "the workspace the ended row held ends too");
  assert.equal(await state(bound), "failed", "the call bound to it is withdrawn");
  await db.close();
});

test("ending a pushing session read before its workspace request committed releases both workspaces", async () => {
  const { db, now, workspace } = await setup();
  const first = await workspace();
  const { id } = await insertSession(db, { item, form: "push", workspaceId: String(first), head: HEAD, lastCallId: null, startedAt: now });
  const read = (await liveSession(db, item, "push"))!;
  // The session's workspace request commits after the read.
  const second = await workspace();
  assert.ok(await updateSession(db, id, { workspaceId: String(second) }));
  const released: string[] = [];
  const fake: WorkspaceDeps = {
    async workspaceFor() { throw new Error("no workspace is asked for"); },
    async placeInputs() {},
    async readChange() { return null; },
    async releaseWorkspace(_db, ws) { released.push(ws.id); },
  };

  await endSession(db, read, now, fake);
  assert.equal((await sessionsOf(db, item)).find((s) => s.id === id)!.state, "ended");
  assert.deepEqual(released.sort(), [String(first), String(second)].sort(), "the workspace read and the one the ended row holds are both released");
  await db.close();
});

test("a read-only task takes a workspace only while a slot stays free for pushing tasks", () => {
  const env = (slots: number): EnvRecord => ({ id: "pods", label: "Pods", kind: "kubernetes", enabled: true, confidential: false, settings: { workspaceSlots: slots } } as unknown as EnvRecord);
  const two = podsOf([env(2)], { active: 1 });
  assert.ok(two.workspace && !two.readOnly, "the last free slot is kept for a pushing task");
  assert.ok(podsOf([env(2)], { active: 0 }).readOnly, "with two free, a review takes one");
  assert.ok(podsOf([env(1)], { active: 0 }).readOnly, "one slot in all: a review is not kept out for ever");
});
