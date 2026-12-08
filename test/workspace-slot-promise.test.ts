// A claim counts a workspace slot as free and records its run with no workspace yet; the run requests its workspace only after
// its start work. Until then the launcher keeps that slot from any workspace that is not an item session's (an agent's, the
// CLI's, a try session's), so the claimed run's workspace starts first once it is requested.
import assert from "node:assert/strict";
import { test } from "node:test";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";
import { writeSetting } from "../src/data/control/index.ts";
import { endRun, endSessionRow, insertRun, insertSession, insertTask, moveTask, updateSession } from "../src/data/task/index.ts";
import { createEnv } from "../src/build/envs.ts";
import type { ExecResult, KPod, KubeApi } from "../src/build/kube-api.ts";
import { workspacePass, WorkspaceState } from "../src/build/workspace-launch.ts";
import { workspaceEnvSelector } from "../src/build/workspace-pods.ts";
import { queueWorkspaceCall } from "../src/build/workspace-call.ts";
import { createWorkspace, endWorkspace, getWorkspace, ITEM_SESSION_WORKSPACE_OWNER, moveWorkspace, RESUME_TRIES, RESUME_WANTED_MS, resumeWorkspace } from "../src/build/workspaces.ts";
import { YIELD_IDLE_MS } from "../src/build/workspace-idle.ts";
import { workspaceSlotFree } from "../src/item/facts.ts";
import { launchRecord, type LaunchRow } from "../src/sched/wait-line.ts";

class FakeKube implements KubeApi {
  pods = new Map<string, KPod>();
  async getNode() { return null; }
  async listPods() { return [...this.pods.values()]; }
  async createPod() {}
  async deletePod(_ns: string, name: string) { this.pods.delete(name); }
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
  const kube = new FakeKube();
  const pass = async (now = Date.now()) => {
    await workspacePass({ db, api: kube, defaultImage: null, log: () => {}, now: () => now }, state);
    await state.idle();
  };
  const addRunningPod = (id: number, pod: string, startedAt: string) => {
    const [k1, k2] = workspaceEnvSelector("pods").split(",").map((kv) => kv.split("="));
    kube.pods.set(pod, {
      metadata: { name: pod, labels: { [k1![0]!]: k1![1]!, [k2![0]!]: k2![1]!, "craft.build/workspace": String(id) } },
      spec: { nodeName: "node-a" },
      status: { phase: "Running", containerStatuses: [{ name: "ws", ready: true, state: { running: { startedAt } } }] },
    } as KPod);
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
  return { db, pass, other, parked, bind, addRunningPod };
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

test("resuming a parked workspace does not take a slot promised to a claimed run, and holds the next freed slot against new claims", async () => {
  const t0 = Date.now();
  const at = new Date(t0).toISOString();
  const s = await setup(2);
  // Fill both slots: one busy ready workspace, and one item session's workspace that then parks.
  const busy = await s.other();
  assert.ok(await moveWorkspace(s.db, busy, ["requested"], "ready", { pod: "ws-busy" }, t0));
  s.addRunningPod(busy, "ws-busy", at);
  const parked = await s.parked();

  // Claim a new run for a second item: one slot is free, so the claim is promised that slot.
  const item2 = { repo: "open-app", number: 8 };
  const item3 = { repo: "open-app", number: 9 };
  const session2 = await insertSession(s.db, { item: item2, form: "push", workspaceId: null, head: null, lastCallId: null, startedAt: at });
  const task2 = await insertTask(s.db, { item: item2, kind: "implement", scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: "b".repeat(40) }, at);
  assert.ok(await moveTask(s.db, task2.id, ["queued"], { state: "running", at }));
  await insertRun(s.db, { taskId: task2.id, try: 1, runner: { login: "runner", helper: null }, callId: null, workspaceId: null, claimedAt: at });
  assert.equal(await workspaceSlotFree(s.db, item3, t0), false, "busy workspace plus the claimed run fill both slots");

  // Trying to resume the parked workspace — directly or through a leased bound call — leaves it parked and records resume_wanted_at.
  assert.equal(await resumeWorkspace(s.db, parked, t0 + 1_000), true, "a held resume still reports the workspace as coming back");
  let pw = (await getWorkspace(s.db, parked))!;
  assert.equal(pw.state, "parked", "the parked workspace does not take the claimed run's promised slot");
  assert.ok(pw.resume_wanted_at !== null, "the refused resume records resume_wanted_at");
  await s.bind(parked, "leased");
  await s.pass(t0 + 2_000);
  assert.equal((await getWorkspace(s.db, parked))!.state, "parked", "a leased bound call does not push the parked row into the promised slot either");

  // The claimed run requests its workspace and starts first in its promised slot (even with a leased call on the parked row).
  const own = await createWorkspace(s.db, { repo: "open-app", baseSha: "b".repeat(40), envId: "pods", owner: `${ITEM_SESSION_WORKSPACE_OWNER} ${session2.id}` }, t0 + 3_000);
  await updateSession(s.db, session2.id, { workspaceId: String(own), head: "b".repeat(40) });
  assert.equal(await resumeWorkspace(s.db, parked, t0 + 3_500), true);
  assert.equal((await getWorkspace(s.db, parked))!.state, "parked", "the parked row still waits behind the claimed run's requested workspace");
  await s.pass(t0 + 4_000);
  assert.equal((await getWorkspace(s.db, own))!.state, "starting", "the claimed run's workspace starts first");
  assert.equal((await getWorkspace(s.db, parked))!.state, "parked", "the parked workspace waits until another slot frees");

  // Once the busy workspace frees its slot, the held resume blocks a third claim from starving it, and then starts on the next pass.
  assert.ok(await endWorkspace(s.db, busy, t0 + 5_000));
  assert.equal(await workspaceSlotFree(s.db, item3, t0 + 5_000), false, "the held resume reserves the freed slot against new claims");
  await s.pass(t0 + 6_000);
  pw = (await getWorkspace(s.db, parked))!;
  assert.equal(pw.state, "starting", "the parked workspace takes the freed slot");
  assert.equal(pw.resume_wanted_at, null, "resume_wanted_at clears once the workspace resumes");
  await s.db.close();
});

test("a claimed run resuming its own session's parked workspace is not blocked by its own promised slot", async () => {
  const t0 = Date.now();
  const at = new Date(t0).toISOString();
  const s = await setup(1);
  const parked = await s.parked();
  const owner = (await getWorkspace(s.db, parked))!.owner!;
  const sessionId = Number(owner.slice(ITEM_SESSION_WORKSPACE_OWNER.length + 1));

  const task = await insertTask(s.db, { item, kind: "implement", scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: "a".repeat(40) }, at);
  assert.ok(await moveTask(s.db, task.id, ["queued"], { state: "running", at, sessionId }));
  await insertRun(s.db, { taskId: task.id, try: 1, runner: { login: "runner", helper: null }, callId: null, workspaceId: null, claimedAt: at });

  assert.equal(await resumeWorkspace(s.db, parked, t0 + 1_000), true);
  const w = (await getWorkspace(s.db, parked))!;
  assert.equal(w.state, "requested", "the run's own promised slot does not block resuming its session's parked workspace");
  assert.equal(w.resume_wanted_at, null);
  await s.pass(t0 + 2_000);
  assert.equal((await getWorkspace(s.db, parked))!.state, "starting");
  await s.db.close();
});

test("an expired held resume stops holding a slot and is cleared by the launcher", async () => {
  const t0 = Date.now();
  const at = new Date(t0).toISOString();
  const s = await setup(1);
  const parked = await s.parked();
  const item2 = { repo: "open-app", number: 8 };
  const item3 = { repo: "open-app", number: 9 };
  const task2 = await insertTask(s.db, { item: item2, kind: "implement", scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: "b".repeat(40) }, at);
  assert.ok(await moveTask(s.db, task2.id, ["queued"], { state: "running", at }));
  const run2 = await insertRun(s.db, { taskId: task2.id, try: 1, runner: { login: "runner", helper: null }, callId: null, workspaceId: null, claimedAt: at });

  assert.equal(await resumeWorkspace(s.db, parked, t0), true);
  assert.equal((await getWorkspace(s.db, parked))!.state, "parked");
  assert.ok((await getWorkspace(s.db, parked))!.resume_wanted_at !== null);

  await endRun(s.db, run2.id, { end: "cancelled", error: "stopped" }, { at: new Date(t0 + 1_000).toISOString() });
  assert.equal(await workspaceSlotFree(s.db, item3, t0 + 1_000), false, "held resume blocks new claims while fresh");

  const stale = t0 + RESUME_WANTED_MS + 1_000;
  assert.equal(await workspaceSlotFree(s.db, item3, stale), true, "once stale, the held resume no longer holds a slot");
  await s.pass(stale);
  const pw = (await getWorkspace(s.db, parked))!;
  assert.equal(pw.state, "parked", "a stale held resume with no bound call does not resume on its own");
  assert.equal(pw.resume_wanted_at, null, "the launcher clears the stale resume_wanted_at");
  await s.db.close();
});

test("a parked workspace resumes when the only occupied slot is an idle ready workspace", async () => {
  const t0 = Date.now();
  const s = await setup(1);
  const idle = await s.other();
  assert.ok(await moveWorkspace(s.db, idle, ["requested"], "ready", { pod: "ws-idle" }, t0 - YIELD_IDLE_MS - 1_000));
  const parked = await s.parked();

  assert.equal(await resumeWorkspace(s.db, parked, t0), true);
  const pw = (await getWorkspace(s.db, parked))!;
  assert.equal(pw.state, "requested", "an idle ready workspace does not block resuming into requested so yieldSlots can park it");
  assert.equal(pw.resume_wanted_at, null);
  await s.db.close();
});
