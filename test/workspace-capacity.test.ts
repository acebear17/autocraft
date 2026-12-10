// The workspace pool and the build pass read the same kind of view of the cluster's room (src/build/launcher.ts sharedCapacity):
// a workspace that holds a pod takes its request off its node for builds, what the build loop claimed is already gone from the
// view the workspace loop reads fresh each pass (workspaceReads), and a pod that has a node but is not ready yet (image pull,
// warm copy) takes room too, so the pool does not grow over room that is already spoken for. The workspace loop runs beside
// the build loop (runLauncherLoops), so a build pass that does not end never holds up a requested workspace.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { envSettings, createEnv, workspaceSlotsOf } from "../src/build/envs.ts";
import type { CapacityApi, ExecResult, KNode, KPod, KResourceQuota, KubeApi } from "../src/build/kube-api.ts";
import { launcherPass, LauncherState, PassReads, runLauncherLoops, sharedCapacity, workspaceLauncherPass, workspaceReads } from "../src/build/launcher.ts";
import { createTask } from "../src/build/tasks.ts";
import { WORKSPACE_APP, workspacePvcSpec, workspaceRequest, WS_CONTAINER } from "../src/build/workspace-pods.ts";
import { workspacePass, WorkspaceState } from "../src/build/workspace-launch.ts";
import { createWorkspace, getWorkspace } from "../src/build/workspaces.ts";
import { loadEnvs } from "../src/data/build/index.ts";
import { deleteSetting, writeSetting } from "../src/data/control/index.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";
import { SCRATCH } from "./scratch.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "workspace-capacity-"));
process.env.AUTOCRAFT_FIXUP_DIR = join(dir, "fixups");
const db = await connectDb(join(dir, "cap.db"));
await db.script("INSERT INTO tracked_repos (name, pipeline) VALUES ('open-app', 1)");
await putRepos(db, { name: "open-app", visibility: "public" });
after(async () => {
  await db.close();
  rmSync(dir, { recursive: true, force: true });
});

const GI = 1024 ** 3;
const SHA = "b".repeat(40);
const matches = (labels: Record<string, string> | undefined, selector: string) => selector.split(",").every((kv) => labels?.[kv.split("=")[0]!] === kv.split("=")[1]);

class FakeKube implements KubeApi, CapacityApi {
  pods = new Map<string, KPod>();
  pvcs = new Map<string, { metadata: { name: string; labels?: Record<string, string> } }>();
  nodes: KNode[] = [];
  quotas: KResourceQuota[] = [];
  async getNode(name: string) { return this.nodes.find((n) => n.metadata.name === name) ?? null; }
  async listPods(_ns: string, sel: string) { return [...this.pods.values()].filter((p) => matches(p.metadata.labels, sel)); }
  async createPod(_ns: string, pod: object) { const p = structuredClone(pod) as KPod; this.pods.set(p.metadata.name, { ...p, status: { phase: "Pending" } }); }
  async deletePod(_ns: string, name: string) { this.pods.delete(name); }
  async resizePodCpu(_ns: string, name: string): Promise<KPod> { return { metadata: { name } }; }
  async podLog() { return ""; }
  async listPvcs(_ns: string, sel: string) { return [...this.pvcs.values()].filter((v) => matches(v.metadata.labels, sel)); }
  async createPvc(_ns: string, pvc: object) { const v = structuredClone(pvc) as { metadata: { name: string } }; this.pvcs.set(v.metadata.name, v); }
  async deletePvc(_ns: string, name: string) { this.pvcs.delete(name); }
  async canI() { return true; }
  async exec(): Promise<ExecResult> { return { exitCode: 2, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), truncated: false }; }
  async listNodes() { return structuredClone(this.nodes); }
  async listNamespacePods(_ns: string): Promise<KPod[]> { return []; }
  async getQuota() { return structuredClone(this.quotas); }
}

const node = (name: string, cpu: string): KNode => ({ metadata: { name, labels: { "kubernetes.io/arch": "amd64" } }, status: { conditions: [{ type: "Ready", status: "True" }], allocatable: { cpu, memory: "64Gi" } } });

let clock = Date.now();
const kube = new FakeKube();
const deps = { db, api: kube, capacity: kube, defaultImage: null, log: () => {}, now: () => clock };
const SETTINGS = { image: "autocraft:test", toolchainImages: { "rust-stable": "rust-stable:test" }, capacity: "cluster", workspaceSlots: 6, workspaceCpuRequest: "1", workspaceMemoryRequest: "1Gi" } as const;
const stored = async (id: string) => (await loadEnvs(db, { ids: [id] }))[0]!;
const disable = async (id: string) => { await db.run(db.k.updateTable("build_envs").set({ enabled: 0 }).where("id", "=", id)); };

test("a placed workspace and a build claim each take room the workspace pass then sees gone", async () => {
  await createEnv(db, { id: "shared", label: "Shared", kind: "kubernetes", slots: 4, settings: SETTINGS }, "op");
  const s = envSettings(await stored("shared"));
  const probe = workspaceRequest(s);
  kube.nodes = [node("node-a", "8")];
  const lstate = new LauncherState();
  const room = async () => (await sharedCapacity(deps, lstate, s) as { cap: { countFit(r: typeof probe): number } }).cap.countFit(probe);

  await launcherPass(deps, lstate);
  const empty = await room();
  assert.ok(empty > 0);

  // A workspace that holds a pod on node-a: builds see less room there.
  const ws = await createWorkspace(db, { repo: "open-app", baseSha: SHA, envId: "shared", owner: "cli" }, clock);
  await db.run(db.k.updateTable("workspaces").set({ state: "ready", node: "node-a", pod: `ws-${ws}` }).where("id", "=", ws));
  await launcherPass(deps, lstate);
  const placed = await room();
  assert.ok(placed < empty, "a placed workspace's request is off its node");

  // A build the pass claims: the view the workspace pass reads afterwards has it taken off already.
  const task = await createTask(db, { step: "verify", repo: "open-app", headSha: SHA, requires: { os: "linux", toolchains: ["rust-stable"] }, plan: [{ name: "t", cmd: ["true"], network: "none", timeoutSec: 60 }] });
  await launcherPass(deps, lstate);
  assert.equal((await db.get(db.k.selectFrom("build_tasks").select("state").where("id", "=", task)))!.state, "running");
  assert.ok(await room() < placed, "the build's claim is off the build pass's view");
  const fresh = (await sharedCapacity(deps, workspaceReads(lstate), s) as { cap: { countFit(r: typeof probe): number } }).cap.countFit(probe);
  assert.ok(fresh < placed, "a workspace pass's own fresh view sees the build's stored reservation");

  await db.run(db.k.updateTable("build_tasks").set({ state: "cancelled" }).where("id", "=", task));
  await db.run(db.k.updateTable("workspaces").set({ state: "ended" }).where("id", "=", ws));
  await disable("shared");
});

test("a requested workspace starts while the build pass never ends", async () => {
  await createEnv(db, { id: "beside", label: "Beside", kind: "kubernetes", slots: 4, settings: SETTINGS }, "op");
  kube.nodes = [node("node-d", "8")];
  const wstate = new WorkspaceState();
  const ws = await createWorkspace(db, { repo: "open-app", baseSha: SHA, envId: "beside", owner: "cli" }, clock);
  const stop = new AbortController();
  const lines: string[] = [];
  const log = (l: string) => { lines.push(l); };
  // The workspace pass in flight, so the test ends only after the loop's last one.
  let current: Promise<void> = Promise.resolve();
  void runLauncherLoops(stop.signal, log, {
    pods: () => new Promise<void>(() => {}),
    workspaces: () => (current = workspaceLauncherPass({ ...deps, log }, new LauncherState(), wstate)),
  });
  let state = (await getWorkspace(db, ws))!.state;
  // Bounded, so a workspace that never starts fails this test rather than the file's time limit.
  for (const until = Date.now() + 60_000; state === "requested" && Date.now() < until;) {
    await new Promise((r) => setTimeout(r, 20));
    state = (await getWorkspace(db, ws))!.state;
  }
  stop.abort();
  await current;
  await wstate.idle();
  assert.equal(state, "starting");
  // Besides a start and the pool's status, every line of the pass is an error.
  assert.deepEqual(lines.filter((l) => !/ starting on beside$|: workspaces \d+\//.test(l)), [], "the workspace loop logged no error");
  await db.run(db.k.updateTable("workspaces").set({ state: "ended" }).where("id", "=", ws));
  await disable("beside");
});

/** An environment on one node of `cpu` cores whose builds ask for 4 of them, and what drives its two launchers. */
async function contended(envId: string, nodeName: string, cpu: string, workspaceCpu: string) {
  await createEnv(db, { id: envId, label: envId, kind: "kubernetes", slots: 4, settings: { ...SETTINGS, workspaceCpuRequest: workspaceCpu } }, "op");
  kube.nodes = [node(nodeName, cpu)];
  const lstate = new LauncherState();
  const wstate = new WorkspaceState();
  const build = () => createTask(db, { step: "verify", repo: "open-app", headSha: SHA, requires: { os: "linux", toolchains: ["rust-stable"] }, plan: [{ name: "t", cmd: ["true"], network: "none", timeoutSec: 60 }] });
  const workspace = () => createWorkspace(db, { repo: "open-app", baseSha: SHA, envId, owner: "cli" }, clock);
  const taskState = async (id: number) => (await db.get(db.k.selectFrom("build_tasks").select("state").where("id", "=", id)))!.state;
  const workspaceState = async (id: number) => (await getWorkspace(db, id))!.state;
  const workspaces = async () => {
    await workspaceLauncherPass(deps, lstate, wstate);
    await wstate.idle();
  };
  const end = async (tasks: number[], ids: number[]) => {
    await db.run(db.k.updateTable("build_tasks").set({ state: "cancelled" }).where("id", "in", tasks));
    await db.run(db.k.updateTable("workspaces").set({ state: "ended" }).where("id", "in", ids));
    await launcherPass(deps, lstate);
    await disable(envId);
  };
  return { lstate, build, workspace, taskState, workspaceState, workspaces, end };
}

/** Runs `then` once, while the first pod whose name starts with `prefix` is being created. */
async function duringCreate(prefix: string, then: () => Promise<void>, run: () => Promise<void>): Promise<void> {
  const create = kube.createPod;
  let done = false;
  kube.createPod = async (ns, pod) => {
    if (!done && (pod as KPod).metadata.name.startsWith(prefix)) {
      done = true;
      await then();
    }
    await create.call(kube, ns, pod);
  };
  try {
    await run();
  } finally {
    kube.createPod = create;
  }
  assert.ok(done, `a ${prefix} pod was created`);
}

test("the workspace pool stays out of the room held for the build queue's head", async () => {
  const e = await contended("headroom", "node-e", "6", "1");
  await writeSetting(db, "build_head_reserve_minutes", "0");
  const running = await e.build(), head = await e.build();
  // The file's clock, past the tasks' queue times.
  clock = Date.now();
  await launcherPass(deps, e.lstate);
  assert.equal(await e.taskState(head), "queued", "the head does not fit beside the first build");
  const ws = await e.workspace();
  await e.workspaces();
  assert.equal(await e.workspaceState(ws), "requested", "the room left is held for the head");

  await db.run(db.k.updateTable("build_tasks").set({ state: "cancelled" }).where("id", "=", head));
  await launcherPass(deps, e.lstate);
  await e.workspaces();
  assert.equal(await e.workspaceState(ws), "starting", "with no head waiting the room is free again");
  await deleteSetting(db, "build_head_reserve_minutes");
  await e.end([running], [ws]);
});

test("a workspace started during a build pass takes its room from that pass's next claim", async () => {
  const e = await contended("between", "node-f", "8", "4");
  const first = await e.build(), second = await e.build();
  let ws = 0;
  await duringCreate("acb-", async () => {
    ws = await e.workspace();
    await e.workspaces();
  }, () => launcherPass(deps, e.lstate));
  assert.equal(await e.taskState(first), "running");
  assert.equal(await e.workspaceState(ws), "starting");
  assert.equal(await e.taskState(second), "queued", "the node's room went to the workspace");
  await e.end([first, second], [ws]);
});

test("a build claimed during a workspace pass takes its room from that pass's next start", async () => {
  const e = await contended("meanwhile", "node-g", "8", "4");
  const first = await e.workspace(), second = await e.workspace();
  let task = 0, over = 0;
  await duringCreate("ws-", async () => {
    task = await e.build();
    over = await e.build();
    await launcherPass(deps, e.lstate);
  }, e.workspaces);
  assert.equal(await e.workspaceState(first), "starting");
  assert.equal(await e.taskState(task), "running", "it fits beside the workspace being created");
  assert.equal(await e.taskState(over), "queued", "the workspace being created holds its room");
  assert.equal(await e.workspaceState(second), "requested", "the node's room went to the build");
  await e.end([task, over], [first, second]);
});

test("a resumed workspace's pod is booked against the build views on its volume's node, not the node with the most room", async () => {
  await createEnv(db, { id: "resumed", label: "Resumed", kind: "kubernetes", slots: 4, settings: { ...SETTINGS, workspaceCpuRequest: "2" } }, "op");
  const s = envSettings(await stored("resumed"));
  kube.nodes = [node("node-p", "8"), node("node-q", "16")];
  const lstate = new LauncherState();
  const wstate = new WorkspaceState();
  // A build view read now: what the workspace loop is creating comes off it.
  const free = async () => {
    lstate.reads = new PassReads(lstate.starting);
    const view = await sharedCapacity(deps, lstate, s) as { cap: { nodes: { name: string; free: { cpu: number } }[] } };
    return new Map(view.cap.nodes.map((n) => [n.name, n.free.cpu]));
  };
  const before = await free();
  // A parked workspace whose kept volume local-path bound to node-p.
  const ws = await createWorkspace(db, { repo: "open-app", baseSha: SHA, envId: "resumed", owner: "cli" }, clock);
  const kept = `ws-${ws}-kept`;
  await kube.createPvc(s.namespace, workspacePvcSpec(s, "resumed", ws, kept));
  await db.run(db.k.updateTable("workspaces").set({ pvc: kept, node: "node-p", base_commit: SHA }).where("id", "=", ws));
  let during = new Map<string, number>();
  await duringCreate(`ws-${ws}-`, async () => { during = await free(); }, async () => {
    await workspaceLauncherPass(deps, lstate, wstate);
    await wstate.idle();
  });
  assert.equal((await getWorkspace(db, ws))!.state, "starting");
  assert.ok(during.get("node-p")! < before.get("node-p")!, "the pod's room is off its volume's node");
  assert.equal(during.get("node-q"), before.get("node-q"), "the node with the most room keeps it");
  await db.run(db.k.updateTable("workspaces").set({ state: "ended" }).where("id", "=", ws));
  await disable("resumed");
});

/** Starts three workspaces on a node with room for one and passes five times; the ones that waited, and the stored sizes. */
async function startsOverRoom(envId: string, nodeName: string, hold: (id: number) => Promise<void>) {
  await createEnv(db, { id: envId, label: envId, kind: "kubernetes", slots: 4, settings: SETTINGS }, "op");
  kube.nodes = [node(nodeName, "1500m")];
  const lstate = new LauncherState();
  const wstate = new WorkspaceState();
  const cycle = async () => {
    await launcherPass(deps, lstate);
    const reads = workspaceReads(lstate);
    wstate.capacity = (s) => sharedCapacity(deps, reads, s);
    await workspacePass(deps, wstate);
    await wstate.idle();
  };
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push(await createWorkspace(db, { repo: "open-app", baseSha: SHA, envId, owner: "cli" }, clock));
  await cycle();
  const first = (await getWorkspace(db, ids[0]!))!;
  assert.equal(first.state, "starting");
  await hold(ids[0]!);
  const size = workspaceSlotsOf(await stored(envId));
  for (let i = 0; i < 5; i++) await cycle();
  const states = await Promise.all(ids.map(async (id) => (await getWorkspace(db, id))!.state));
  const after = workspaceSlotsOf(await stored(envId));
  await db.run(db.k.updateTable("workspaces").set({ state: "ended" }).where("id", "in", ids));
  await disable(envId);
  return { states, size, after };
}

test("a pod pinned to its warm node that is not ready yet keeps its room, so the pool does not grow over passes", async () => {
  const r = await startsOverRoom("pinned", "node-b", async (id) => {
    const warm = { target: "pvc", storageBytes: GI, use: { target: "pvc", node: "node-b", key: "k", commit: "c".repeat(40), bytes: GI, sameLock: true }, why: null };
    await db.run(db.k.updateTable("workspaces").set({ warm: JSON.stringify(warm), volume_fresh: 1 }).where("id", "=", id));
  });
  assert.deepEqual(r.states.slice(1), ["requested", "requested"], "nothing starts on the room the first pod holds");
  assert.equal(r.after, r.size, "the stored size does not grow");
});

test("a pod the scheduler placed but that is not ready yet keeps its room, so the pool does not grow over passes", async () => {
  const r = await startsOverRoom("plain", "node-c", async (id) => {
    kube.pods.get((await getWorkspace(db, id))!.pod!)!.spec!.nodeName = "node-c";
  });
  assert.deepEqual(r.states.slice(1), ["requested", "requested"], "nothing starts on the room the first pod holds");
  assert.equal(r.after, r.size, "the stored size does not grow");
});

test("a workspace pod of another namespace counts at its raised CPU request, not its idle one", async () => {
  await createEnv(db, { id: "builds-ns", label: "Builds", kind: "kubernetes", slots: 4, settings: { ...SETTINGS, namespace: "craft-builds-a" } }, "op");
  await createEnv(db, { id: "ws-ns", label: "Workspaces", kind: "kubernetes", slots: 4, settings: { ...SETTINGS, namespace: "craft-workspaces-a" } }, "op");
  const s = envSettings(await stored("builds-ns"));
  const probe = workspaceRequest(s);
  kube.nodes = [node("node-d", "8")];
  const lstate = new LauncherState();
  const room = async () => (await sharedCapacity(deps, lstate, s) as { cap: { countFit(r: typeof probe): number } }).cap.countFit(probe);

  const ws = await createWorkspace(db, { repo: "open-app", baseSha: SHA, envId: "ws-ns", owner: "cli" }, clock);
  const name = `ws-${ws}`;
  await db.run(db.k.updateTable("workspaces").set({ state: "ready", node: "node-d", pod: name }).where("id", "=", ws));
  const cpuRequest = (cpu: string): KPod => ({
    metadata: { name, labels: { "app.kubernetes.io/name": WORKSPACE_APP } },
    spec: { nodeName: "node-d", containers: [{ name: WS_CONTAINER, resources: { requests: { cpu, memory: "1Gi" } } }] },
    status: { phase: "Running" },
  });

  kube.pods.set(name, cpuRequest("1"));
  await launcherPass(deps, lstate);
  const idle = await room();
  assert.ok(idle > 0);

  // A heavy command raised the pod's CPU request in place: builds and the workspace pool see that room gone.
  kube.pods.set(name, cpuRequest("6"));
  await launcherPass(deps, lstate);
  assert.ok(await room() < idle, "the raised request is off the node");

  kube.pods.delete(name);
  await db.run(db.k.updateTable("workspaces").set({ state: "ended" }).where("id", "=", ws));
  await disable("builds-ns");
  await disable("ws-ns");
});
