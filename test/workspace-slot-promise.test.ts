// A claim counts a workspace slot as free and records its run with no workspace yet; the run requests its workspace only after
// its start work. Until then the launcher keeps that slot from any workspace that is not an item session's (an agent's, the
// CLI's, a try session's), so the claimed run's workspace starts first once it is requested.
import assert from "node:assert/strict";
import { test } from "node:test";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";
import { writeSetting } from "../src/data/control/index.ts";
import { endSessionRow, insertRun, insertSession, insertTask, moveTask, updateSession } from "../src/data/task/index.ts";
import { createEnv } from "../src/build/envs.ts";
import type { ExecResult, KPod, KubeApi } from "../src/build/kube-api.ts";
import { workspacePass, WorkspaceState } from "../src/build/workspace-launch.ts";
import { queueWorkspaceCall } from "../src/build/workspace-call.ts";
import { createWorkspace, getWorkspace, ITEM_SESSION_WORKSPACE_OWNER, moveWorkspace, RESUME_TRIES } from "../src/build/workspaces.ts";
import { workspaceSlotFree } from "../src/item/facts.ts";
import { launchRecord, type LaunchRow } from "../src/sched/wait-line.ts";

class FakeKube implements KubeApi {
  async getNode() { return null; }
  async listPods() { return []; }
  async createPod() {}
  async deletePod() {}
  async podLog() { return ""; }
  async listPvcs() { return []; }
  async createPvc() {}
  async deletePvc() {}
  async canI() { return true; }
  async resizePodCpu(_ns: string, name: string): Promise<KPod> { return { metadata: { name } }; }
  async exec(): Promise<ExecResult> {
    return { exitCode: 2, stdout: Buffer.from("WS error usage unknown\n"), stderr: Buffer.alloc(0), truncated: false };
  }
}

const item = { repo: "open-app", number: 7 };

/** One session environment with a single workspace slot (or `slots`), and nothing in it. */
async function setup(slots = 1) {
  const db = await connectDb(":memory:");
  await writeSetting(db, "core_v2", "1");
  await db.script("INSERT INTO tracked_repos (name, pipeline) VALUES ('open-app', 1)");
  await putRepos(db, { name: "open-app", visibility: "public" });
  await createEnv(db, { id: "pods", label: "Pods", kind: "kubernetes", slots: 2, settings: { image: "autocraft:test", toolchainImages: { "rust-stable": "rust-stable:test" }, workspaceSlots: slots } }, "op");
  const state = new WorkspaceState();
  const pass = async () => {
    await workspacePass({ db, api: new FakeKube(), defaultImage: null, log: () => {} }, state);
    await state.idle();
  };
  // A workspace that is not an item session's, as an agent or the CLI requests one.
  const other = async () => await createWorkspace(db, { repo: "open-app", baseSha: "c".repeat(40), envId: "pods", owner: "cli" });
  // An item session's workspace, parked.
  const parked = async () => {
    const session = await insertSession(db, { item, form: "push", workspaceId: null, head: null, lastCallId: null, startedAt: new Date().toISOString() });
    const id = await createWorkspace(db, { repo: "open-app", baseSha: "a".repeat(40), envId: "pods", owner: `${ITEM_SESSION_WORKSPACE_OWNER} ${session.id}` });
    await updateSession(db, session.id, { workspaceId: String(id), head: "a".repeat(40) });
    assert.ok(await moveWorkspace(db, id, ["requested"], "parked"));
    return id;
  };
  // A remote call bound to workspace `id`, in state `call`.
  const bind = async (id: number, call: "queued" | "leased") => {
    const callId = await queueWorkspaceCall(db, { workspaceId: id, promptId: "workspace.try", promptVersion: "1", model: "opus", tier: "top", effort: "medium", stdin: "x", timeoutSeconds: 600, maxTurns: 5, items: [] });
    await db.run(db.k.updateTable("remote_calls").set({ state: call, queued_since: call === "queued" ? Date.now() : null }).where("id", "=", callId));
  };
  return { db, pass, other, parked, bind };
}

test("with no claimed run, a workspace that is not an item session's takes a free slot", async () => {
  const s = await setup();
  const id = await s.other();
  await s.pass();
  assert.equal((await getWorkspace(s.db, id))!.state, "starting");
  await s.db.close();
});

test("a claimed run's workspace gets the slot its claim counted, ahead of a workspace requested before it", async () => {
  const s = await setup();
  const at = new Date().toISOString();
  const session = await insertSession(s.db, { item, form: "read-only", workspaceId: null, head: null, lastCallId: null, startedAt: at });
  const task = await insertTask(s.db, { item, kind: "review", scope: null, pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: "a".repeat(40) }, at);
  assert.ok(await moveTask(s.db, task.id, ["queued"], { state: "running", at }));
  await insertRun(s.db, { taskId: task.id, try: 1, runner: { login: "runner", helper: null }, callId: null, workspaceId: null, claimedAt: at });
  assert.equal(await workspaceSlotFree(s.db, { repo: "open-app", number: 8 }, Date.now()), false, "the claimed run holds the one slot");

  const other = await s.other();
  await s.pass();
  assert.equal((await getWorkspace(s.db, other))!.state, "requested", "the other workspace leaves the promised slot free");

  const own = await createWorkspace(s.db, { repo: "open-app", baseSha: "a".repeat(40), envId: "pods", owner: `${ITEM_SESSION_WORKSPACE_OWNER} ${session.id}` });
  await updateSession(s.db, session.id, { workspaceId: String(own), head: "a".repeat(40) });
  assert.ok(own > other, "the run's workspace is requested after the other one");
  await s.pass();
  assert.equal((await getWorkspace(s.db, own))!.state, "starting", "the run's workspace starts in the slot");
  assert.equal((await getWorkspace(s.db, other))!.state, "requested", "the other workspace still waits");
  await s.db.close();
});

test("a parked workspace the launcher is about to resume holds its slot at the claim", async () => {
  const other = { repo: "open-app", number: 8 };
  const s = await setup();
  const id = await s.parked();
  assert.equal(await workspaceSlotFree(s.db, other, Date.now()), true, "a parked workspace with no live call holds no slot");
  await s.bind(id, "leased");
  assert.equal(await workspaceSlotFree(s.db, other, Date.now()), false, "its leased call brings it back into the one slot");
  await s.db.run(s.db.k.updateTable("workspaces").set({ resume_tries: RESUME_TRIES }).where("id", "=", id));
  assert.equal(await workspaceSlotFree(s.db, other, Date.now()), true, "with its resumes used up it stays parked");
  await s.db.close();

  // The launcher ends a parked workspace whose item session ended instead of resuming it: it holds no slot at the claim.
  const u = await setup();
  const gone = await u.parked();
  await u.bind(gone, "leased");
  assert.equal(await workspaceSlotFree(u.db, other, Date.now()), false, "a live session's parked workspace comes back");
  const owner = (await getWorkspace(u.db, gone))!.owner!;
  await endSessionRow(u.db, Number(owner.slice(ITEM_SESSION_WORKSPACE_OWNER.length + 1)), new Date().toISOString());
  assert.equal(await workspaceSlotFree(u.db, other, Date.now()), true, "the launcher ends it, so it holds no slot");
  await u.db.close();

  // Two slots, one taken by a requested workspace: a session's parked workspace whose call is only queued comes back, and holds
  // the other slot, unless workspace_wait_park keeps it parked while the pool has requests waiting.
  const t = await setup(2);
  await t.other();
  await t.bind(await t.parked(), "queued");
  assert.equal(await workspaceSlotFree(t.db, other, Date.now()), false, "the queued call resumes it");
  await writeSetting(t.db, "workspace_wait_park", "1");
  assert.equal(await workspaceSlotFree(t.db, other, Date.now()), true, "wait-park holds it while a request waits");
  await t.db.close();
});

test("within a group, requested workspaces start in the order they were requested, and the wait line places them so", async () => {
  const s = await setup();
  const t0 = Date.now() - 10_000;
  const first = await s.other();
  const second = await s.other();
  assert.ok(first < second);
  // The older row went parked and was requested again after the newer one was requested.
  assert.ok(await moveWorkspace(s.db, first, ["requested"], "parked", {}, t0 + 1_000));
  assert.ok(await moveWorkspace(s.db, first, ["parked"], "requested", {}, t0 + 2_000));
  await s.db.run(s.db.k.updateTable("workspaces").set({ state_at: new Date(t0).toISOString() }).where("id", "=", second));

  const rows: LaunchRow[] = [];
  for (const id of [first, second]) {
    const w = (await getWorkspace(s.db, id))!;
    rows.push({ id: w.id, state: w.state, stateAt: w.state_at, session: false });
  }
  const placeOf = (id: number) => launchRecord(rows, id, null, null)!.place;
  assert.ok(placeOf(second) < placeOf(first), "the wait line puts the earlier request ahead");

  await s.pass();
  assert.equal((await getWorkspace(s.db, second))!.state, "starting", "the earlier request takes the slot");
  assert.equal((await getWorkspace(s.db, first))!.state, "requested", "the later request waits");
  await s.db.close();
});

test("a parked workspace whose bound call lapsed sends the capacity re-check once per bound call", async () => {
  const s = await setup(2);
  const id = await s.parked();
  let rechecks = 0;
  s.db.observe((e) => {
    if (e.kind === "query" && /item_state/.test(e.sql) && /wait_kind/.test(e.sql)) rechecks++;
  });
  await s.pass();
  const first = rechecks;
  assert.ok(first > 0, "a parked workspace with no live call sends one");
  await s.pass();
  assert.equal(rechecks, first, "not again for the same row and call");

  // A call is bound after the claim counted the row and withdrawn before the launcher's next pass: the launcher never sees it live.
  await s.bind(id, "queued");
  await s.db.run(s.db.k.updateTable("remote_calls").set({ state: "cancelled" }).where("state", "=", "queued"));
  await s.pass();
  assert.ok(rechecks > first, "the new call's lapse sends its own");
  await s.db.close();
});
