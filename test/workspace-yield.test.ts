// A ready workspace that runs nothing gives its slot up when another workspace waits for one: the launcher parks it (volume
// kept for a quick resume) and starts the waiting one, and the item core's slot count does not count it, so a waiting task is
// claimed. While nothing waits it stays up; one that runs or is about to run something keeps its slot.
import assert from "node:assert/strict";
import { test } from "node:test";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";
import { writeSetting } from "../src/data/control/index.ts";
import { insertRun, insertSession, insertTask, moveTask, updateSession } from "../src/data/task/index.ts";
import { createEnv } from "../src/build/envs.ts";
import type { ExecResult, KPod, KubeApi } from "../src/build/kube-api.ts";
import { IDLE_PARK_MS, workspacePass, WorkspaceState } from "../src/build/workspace-launch.ts";
import { YIELD_IDLE_MS } from "../src/build/workspace-idle.ts";
import { workspaceEnvSelector } from "../src/build/workspace-pods.ts";
import { createWorkspace, getWorkspace, ITEM_SESSION_WORKSPACE_OWNER, moveWorkspace } from "../src/build/workspaces.ts";
import { workspaceSlotFree } from "../src/item/facts.ts";

const matches = (labels: Record<string, string> | undefined, selector: string) => selector.split(",").every((kv) => labels?.[kv.split("=")[0]!] === kv.split("=")[1]);

class FakeKube implements KubeApi {
  pods = new Map<string, KPod>();
  /** Pods whose execs wait until their hold is released, so a checkpoint, and a park with it, stays in flight. */
  holds = new Map<string, Promise<void>>();
  async getNode() { return null; }
  async listPods(_ns: string, sel: string) { return [...this.pods.values()].filter((p) => matches(p.metadata.labels, sel)); }
  async createPod() {}
  async deletePod(_ns: string, name: string) { this.pods.delete(name); }
  async podLog() { return ""; }
  async listPvcs() { return []; }
  async createPvc() {}
  async deletePvc() {}
  async canI() { return true; }
  async resizePodCpu(_ns: string, name: string): Promise<KPod> { return { metadata: { name } }; }
  /** Holds the pod's execs until the returned function is called. */
  hold(pod: string): () => void {
    let release!: () => void;
    this.holds.set(pod, new Promise<void>((r) => release = r));
    return () => {
      this.holds.delete(pod);
      release();
    };
  }
  async exec(_ns: string, pod: string): Promise<ExecResult> {
    await this.holds.get(pod);
    return { exitCode: 2, stdout: Buffer.from("WS error usage unknown\n"), stderr: Buffer.alloc(0), truncated: false };
  }
}

const T0 = Date.parse("2026-12-01T22:00:00Z");
const iso = (t: number) => new Date(t).toISOString();
const item = { repo: "open-app", number: 7 };

/**
 * A database with no environment yet, a cluster, a clock well past YIELD_IDLE_MS and short of the idle park, and one launcher
 * state that every environment's pass shares.
 */
async function world() {
  const db = await connectDb(":memory:");
  await writeSetting(db, "core_v2", "1");
  await db.script("INSERT INTO tracked_repos (name, pipeline) VALUES ('open-app', 1)");
  await putRepos(db, { name: "open-app", visibility: "public" });
  const kube = new FakeKube();
  const clock = { now: T0 + 4 * YIELD_IDLE_MS };
  const state = new WorkspaceState();
  /** One pass over every environment; what it started in the background may still run. */
  const passOnce = async () => await workspacePass({ db, api: kube, defaultImage: null, log: () => {}, now: () => clock.now }, state);
  const pass = async () => {
    await passOnce();
    await state.idle();
  };
  const env = async (id: string, workspaceSlots: number) =>
    await createEnv(db, { id, label: id, kind: "kubernetes", slots: 2, settings: { image: "autocraft:test", toolchainImages: { "rust-stable": "rust-stable:test" }, workspaceSlots } }, "op");
  /** A workspace of `envId` that got ready at T0, with its running pod; `lastCallAt`, `checkpointAt`: those columns. */
  const ready = async (envId: string, o: { owner?: string | null; lastCallAt?: number; checkpointAt?: number } = {}) => {
    const id = await createWorkspace(db, { repo: "open-app", baseSha: "a".repeat(40), envId, owner: o.owner ?? null }, T0);
    const pod = `ws-${id}`;
    assert.ok(await moveWorkspace(db, id, ["requested"], "ready", { pod, pvc: pod, node: "node-a", base_commit: "b".repeat(40), volume_fresh: 0 }, T0));
    if (o.lastCallAt !== undefined || o.checkpointAt !== undefined) {
      await db.run(db.k.updateTable("workspaces").set({
        ...(o.lastCallAt !== undefined ? { last_call_at: iso(o.lastCallAt) } : {}),
        ...(o.checkpointAt !== undefined ? { checkpoint_at: iso(o.checkpointAt) } : {}),
      }).where("id", "=", id));
    }
    const [k1, k2] = workspaceEnvSelector(envId).split(",").map((kv) => kv.split("="));
    kube.pods.set(pod, {
      metadata: { name: pod, labels: { [k1![0]!]: k1![1]!, [k2![0]!]: k2![1]!, "craft.build/workspace": String(id) } },
      spec: { nodeName: "node-a" },
      status: { phase: "Running", containerStatuses: [{ name: "ws", ready: true, state: { running: { startedAt: iso(T0) } } }] },
    } as KPod);
    return { id, pod };
  };
  const waiter = async (envId: string) => await createWorkspace(db, { repo: "open-app", baseSha: "c".repeat(40), envId, owner: null }, clock.now);
  const stateOf = async (id: number) => (await getWorkspace(db, id))!.state;
  return { db, kube, clock, state, pass, passOnce, env, ready, waiter, stateOf };
}

/**
 * One environment with a single workspace slot, held by a ready workspace that got ready at T0 (of an item session's pushing
 * session when `session`). The clock is well past YIELD_IDLE_MS and short of the idle park.
 */
async function setup(o: { session?: boolean } = {}) {
  const w = await world();
  const { db } = w;
  await w.env("pods", 1);
  const session = o.session ? await insertSession(db, { item, form: "push", workspaceId: null, head: null, lastCallId: null, startedAt: iso(T0) }) : null;
  const { id, pod } = await w.ready("pods", { owner: session ? `${ITEM_SESSION_WORKSPACE_OWNER} ${session.id}` : null });
  if (session) await updateSession(db, session.id, { workspaceId: String(id), head: "a".repeat(40) });
  let rechecks = 0;
  db.observe((e) => {
    if (e.kind === "query" && /item_state/.test(e.sql) && /wait_kind/.test(e.sql)) rechecks++;
  });
  const waiter = async () => await w.waiter("pods");
  return { db, id, pod, kube: w.kube, clock: w.clock, pass: w.pass, waiter, session, rechecks: () => rechecks };
}

test("an idle ready workspace stays up while nothing waits, and gives its slot to a requested one", async () => {
  const s = await setup();
  await s.pass();
  assert.equal((await getWorkspace(s.db, s.id))!.state, "ready", "nothing waits: the idle workspace stays up");

  const other = await s.waiter();
  const before = s.rechecks();
  await s.pass();
  const w = (await getWorkspace(s.db, s.id))!;
  assert.equal(w.state, "parked", "parked for the waiting workspace");
  assert.equal(w.pvc, s.pod, "its volume stays for a resume");
  assert.ok(!s.kube.pods.has(s.pod), "its pod is deleted");
  assert.ok(s.rechecks() > before, "the item core re-checks the items waiting for a workspace pod");

  await s.pass();
  assert.equal((await getWorkspace(s.db, other))!.state, "starting", "the waiting workspace starts in the freed slot");
  await s.db.close();
});

test("a ready workspace that runs or is about to run something keeps its slot while another waits", async () => {
  const cases: [string, (s: Awaited<ReturnType<typeof setup>>) => Promise<void>, { session?: boolean }?][] = [
    ["its last call is recent", async (s) => {
      await s.db.run(s.db.k.updateTable("workspaces").set({ last_call_at: iso(s.clock.now - YIELD_IDLE_MS / 3) }).where("id", "=", s.id));
    }],
    ["a call runs in it", async (s) => {
      await s.db.run(s.db.k.insertInto("workspace_calls").values({ workspace_id: s.id, n: 1, tool: "shell", state: "running", created_at: iso(s.clock.now), started_at: iso(s.clock.now), deadline_at: iso(s.clock.now + 3_600_000) }));
    }],
    ["its session's item has a running task", async (s) => {
      const task = await insertTask(s.db, { item, kind: "fix", scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: "a".repeat(40) }, iso(s.clock.now));
      assert.ok(await moveTask(s.db, task.id, ["queued"], { state: "running", at: iso(s.clock.now) }));
    }, { session: true }],
  ];
  for (const [why, arrange, o] of cases) {
    const s = await setup(o);
    await arrange(s);
    const other = await s.waiter();
    await s.pass();
    assert.equal((await getWorkspace(s.db, s.id))!.state, "ready", `${why}: it keeps its pod`);
    assert.ok(s.kube.pods.has(s.pod), `${why}: its pod stays`);
    assert.equal((await getWorkspace(s.db, other))!.state, "requested", `${why}: the other one waits`);
    await s.db.close();
  }
});

test("the slot count leaves out an idle ready workspace and counts it once its session's task runs", async () => {
  const s = await setup({ session: true });
  // The session's item has a task waiting for a runner: nothing runs in the workspace yet.
  const task = await insertTask(s.db, { item, kind: "fix", scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: "a".repeat(40) }, iso(s.clock.now));
  const other = { repo: "open-app", number: 8 };
  assert.equal(await workspaceSlotFree(s.db, other, s.clock.now), true, "the idle workspace's slot is free for another item");
  assert.ok(await moveTask(s.db, task.id, ["queued"], { state: "running", at: iso(s.clock.now) }));
  assert.equal(await workspaceSlotFree(s.db, other, s.clock.now), false, "the workspace is about to run its session's task");
  await s.db.close();
});

test("an idle ready workspace's item does not claim through it once its slot went to another claim", async () => {
  const s = await setup({ session: true });
  await insertTask(s.db, { item, kind: "fix", scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: "a".repeat(40) }, iso(s.clock.now));
  assert.equal(await workspaceSlotFree(s.db, item, s.clock.now), true, "no other claim: the item reuses its idle workspace");
  // Another item's task claims the idle workspace's slot: its run has no workspace yet.
  const other = await insertTask(s.db, { item: { repo: "open-app", number: 8 }, kind: "fix", scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: "a".repeat(40) }, iso(s.clock.now));
  assert.ok(await moveTask(s.db, other.id, ["queued"], { state: "running", at: iso(s.clock.now) }));
  await insertRun(s.db, { taskId: other.id, try: 1, runner: { login: "r", helper: null }, callId: null, workspaceId: null, claimedAt: iso(s.clock.now) });
  assert.equal(await workspaceSlotFree(s.db, item, s.clock.now), false, "the idle workspace's slot went to another claim");
  await s.db.close();
});

test("a park in flight in one environment does not hold up another environment's yield", async () => {
  const w = await world();
  // Each environment: one slot, held by an idle ready workspace with no checkpoint due, and a request waiting for it.
  const envs = ["pods-a", "pods-b"];
  const ws = [];
  for (const env of envs) {
    await w.env(env, 1);
    ws.push(await w.ready(env, { checkpointAt: w.clock.now }));
    await w.waiter(env);
  }
  // The parks' checkpoints wait, so whichever environment passes first still has its park in flight when the other passes.
  const release = ws.map((x) => w.kube.hold(x.pod));
  await w.passOnce();
  for (const r of release) r();
  await w.state.idle();
  for (const [i, x] of ws.entries()) assert.equal(await w.stateOf(x.id), "parked", `${envs[i]}: its idle workspace gave its slot up`);
  await w.db.close();
});

test("a workspace already being parked counts for a waiting request, so no second idle workspace is parked", async () => {
  const w = await world();
  w.clock.now = T0 + IDLE_PARK_MS + 60_000;
  await w.env("pods", 2);
  // Past the idle park, and idle (past YIELD_IDLE_MS) without its idle park due.
  const old = await w.ready("pods", { checkpointAt: w.clock.now });
  const idle = await w.ready("pods", { lastCallAt: w.clock.now - 4 * YIELD_IDLE_MS, checkpointAt: w.clock.now });
  await w.waiter("pods");
  const release = w.kube.hold(old.pod);
  await w.passOnce();
  release();
  await w.state.idle();
  assert.equal(await w.stateOf(old.id), "parked", "the workspace past its idle time parks");
  assert.equal(await w.stateOf(idle.id), "ready", "its park frees the slot the request waits for: the other idle workspace keeps its pod");
  await w.db.close();
});

test("a workspace whose park ended without parking no longer counts as being parked while a checkpoint runs on it", async () => {
  const w = await world();
  await w.env("pods", 2);
  // Both idle, `first` the least recently used, so the yield takes it.
  const first = await w.ready("pods", { checkpointAt: w.clock.now });
  const second = await w.ready("pods", { lastCallAt: T0 + 60_000, checkpointAt: w.clock.now });
  await w.waiter("pods");
  let release = w.kube.hold(first.pod);
  await w.passOnce();
  // A call while its checkpoint runs: the park finds it no longer idle and leaves it up. With no checkpoint stored, the next pass takes one.
  await w.db.run(w.db.k.updateTable("workspaces").set({ last_call_at: iso(w.clock.now), checkpoint_at: null }).where("id", "=", first.id));
  release();
  await w.state.idle();
  assert.equal(await w.stateOf(first.id), "ready", "the park left it up");
  assert.equal(await w.stateOf(second.id), "ready", "one park was in flight for the one request");

  release = w.kube.hold(first.pod);
  await w.passOnce();
  release();
  await w.state.idle();
  assert.equal(await w.stateOf(first.id), "ready", "it is in use");
  assert.equal(await w.stateOf(second.id), "parked", "the request still waits: the other idle workspace gives its slot up");
  await w.db.close();
});
