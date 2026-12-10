import { test } from "node:test";
import assert from "node:assert/strict";
import { computeCapacity, feedbackCapacity, heldByRuns, podRequest, poolRoom, quotaRoom, toCapNode, toCapPod, type CapNode, type CapPod, type CapacitySettings, type Res } from "../src/build/capacity.ts";
import type { KPod } from "../src/build/kube-api.ts";
import { BUILD_CLASS_FLOOR } from "../src/build/pods.ts";
import { FETCH_LABEL, WORKSPACE_APP } from "../src/build/workspace-pods.ts";

const GI = 1024 ** 3;
const settings: CapacitySettings = { archLabel: "amd64", nodeReserve: { cpu: 0, mem: 0 }, buildPriority: -200 };
const node = (name: string, cpu: number, memGi: number, extra: Partial<CapNode> = {}): CapNode =>
  ({ name, ready: true, unschedulable: false, arch: "amd64", labels: {}, allocatable: { cpu: cpu * 1000, mem: memGi * GI }, ...extra });
const pod = (name: string, nodeName: string | null, cpu: number, memGi: number, extra: Partial<CapPod> = {}): CapPod =>
  ({ name, node: nodeName, phase: "Running", priority: 0, request: { cpu: cpu * 1000, mem: memGi * GI }, ours: false, unschedulable: false, ...extra });
const req = (cpu: number, memGi: number): Res => ({ cpu: cpu * 1000, mem: memGi * GI });
const cap = (o: Partial<Parameters<typeof computeCapacity>[0]>) =>
  computeCapacity({ nodes: [node("a", 16, 64)], pods: [], quota: null, reservations: new Map(), settings, ...o });

test("a node full of other pods gets nothing; our own build pods do not count twice", () => {
  const c = cap({ pods: [pod("svc", "a", 14, 10), pod("done", "a", 2, 50, { phase: "Succeeded" }), pod("build", "a", 8, 8, { ours: true })] });
  assert.equal(c.fit(req(2, 4)), "a");
  assert.equal(c.fit(req(3, 4)), null);
  const full = cap({ pods: [pod("svc", "a", 16, 10)] });
  assert.equal(full.fit(req(1, 1)), null);
  assert.equal(cap({ nodes: [node("a", 16, 64, { ready: false }), node("b", 16, 64, { unschedulable: true }), node("c", 16, 64, { arch: "arm64" })] }).fit(req(1, 1)), null);
});

test("reservations reduce room, the reserve too, and fit prefers the warm node then the roomiest", () => {
  const nodes = [node("a", 16, 64), node("b", 16, 64)];
  const c = cap({ nodes, reservations: new Map([["a", req(10, 10)]]) });
  assert.equal(c.fit(req(8, 8)), "b");
  assert.equal(c.fit(req(4, 4), ["a"]), "a");
  assert.equal(c.fit(req(8, 8), ["a"]), "b");
  assert.equal(cap({ settings: { ...settings, nodeReserve: req(14, 0) } }).fit(req(4, 1)), null);
  const t = cap({ nodes });
  assert.equal(t.take(req(12, 1)), "a");
  assert.equal(t.take(req(12, 1)), "b");
  assert.equal(t.take(req(12, 1)), null);
});

test("yield on a pending unschedulable pod above build priority, not below", () => {
  const stuck = (priority: number) => pod("p", null, 8, 8, { phase: "Pending", priority, unschedulable: true });
  assert.equal(cap({ pods: [stuck(1000)] }).yield, true);
  assert.equal(cap({ pods: [stuck(-300)] }).yield, false);
  assert.equal(cap({ pods: [pod("p", null, 8, 8, { phase: "Pending", priority: 1000 })] }).yield, false);
  const kpod: KPod = { metadata: { name: "p" }, spec: { priority: 1000 }, status: { phase: "Pending", conditions: [{ type: "PodScheduled", status: "False", reason: "Unschedulable" }] } };
  assert.equal(cap({ pods: [toCapPod(kpod)] }).yield, true);
});

test("a workspace's pods never make builds yield; another tenant's pod above the build classes does", () => {
  const floor = { ...settings, buildPriority: BUILD_CLASS_FLOOR };
  const pending = (labels: Record<string, string>, priority: number): CapPod => toCapPod({
    metadata: { name: "p", labels }, spec: { priority },
    status: { phase: "Pending", conditions: [{ type: "PodScheduled", status: "False", reason: "Unschedulable" }] },
  });
  const workspace = pending({ "app.kubernetes.io/name": WORKSPACE_APP }, 5000);
  const fetch = pending({ "app.kubernetes.io/name": WORKSPACE_APP, [FETCH_LABEL]: "1" }, 4500);
  assert.equal(cap({ settings: floor, pods: [workspace, fetch] }).yield, false);
  assert.equal(cap({ settings: floor, pods: [workspace, fetch, pending({ app: "other" }, 3000)] }).yield, true);
});

test("quota room caps fit and count", () => {
  const room = quotaRoom([{ metadata: { name: "q" }, status: { hard: { "requests.cpu": "10", "requests.memory": "100Gi" }, used: { "requests.cpu": "7", "requests.memory": "20Gi" } } }]);
  assert.deepEqual(room, req(3, 80));
  const c = cap({ quota: room });
  assert.equal(c.fit(req(4, 1)), null);
  assert.equal(c.fit(req(3, 1)), "a");
  assert.equal(c.countFit(req(1, 1)), 3);
  assert.equal(quotaRoom([]), null);
});

test("pod request is max(init, sum of containers) plus overhead; nodes and quantities parse", () => {
  const spec = {
    initContainers: [{ resources: { requests: { cpu: "4", memory: "1Gi" } } }, { resources: { requests: { cpu: "500m", memory: "6Gi" } } }],
    containers: [{ resources: { requests: { cpu: "1500m", memory: "2048Mi" } } }, { resources: { requests: { cpu: "500m", memory: "1Gi" } } }, {}],
    overhead: { cpu: "250m", memory: "100Mi" },
  };
  assert.deepEqual(podRequest(spec), { cpu: 4250, mem: 6 * GI + 100 * 1024 ** 2 });
  const n = toCapNode({ metadata: { name: "n", labels: { "kubernetes.io/arch": "amd64" } }, status: { conditions: [{ type: "Ready", status: "True" }], allocatable: { cpu: "3920m", memory: "16384000Ki" } } });
  assert.deepEqual([n.ready, n.allocatable], [true, { cpu: 3920, mem: 16384000 * 1024 }]);
});

test("a node with a NoSchedule or NoExecute taint adds no room; a PreferNoSchedule one still does", () => {
  const knode = (name: string, taints?: { key: string; effect: string }[]) => toCapNode({
    metadata: { name, labels: { "kubernetes.io/arch": "amd64" } }, spec: taints ? { taints } : undefined,
    status: { conditions: [{ type: "Ready", status: "True" }], allocatable: { cpu: "16", memory: "64Gi" } },
  });
  const r = req(2, 8);
  const alone = cap({ nodes: [knode("a")] }).countFit(r);
  assert.ok(alone > 0);
  for (const effect of ["NoSchedule", "NoExecute"]) {
    const nodes = [knode("a"), knode("t", [{ key: "dedicated", effect }])];
    assert.equal(cap({ nodes }).countFit(r), alone, `a ${effect} taint`);
    const c = cap({ nodes });
    const placed = new Set<string | null>();
    for (let i = 0; i <= alone; i++) placed.add(c.take(r, ["t"]));
    assert.ok(!placed.has("t"), `nothing is placed on a node with a ${effect} taint`);
    assert.equal(cap({ nodes: [knode("t", [{ key: "dedicated", effect }])] }).hold(r), null);
  }
  assert.ok(cap({ nodes: [knode("a"), knode("p", [{ key: "dedicated", effect: "PreferNoSchedule" }])] }).countFit(r) > alone);
});

test("scheduler feedback: quota only, stops when the last pod is unschedulable", () => {
  const ok = feedbackCapacity(req(4, 8), { metadata: { name: "p" }, status: { phase: "Running" } });
  assert.equal(ok.fit(req(4, 8)), true);
  assert.equal(ok.fit(req(5, 1)), false);
  const bad = feedbackCapacity(req(40, 80), { metadata: { name: "p" }, status: { phase: "Pending", conditions: [{ type: "PodScheduled", status: "False", reason: "Unschedulable" }] } });
  assert.equal(bad.fit(req(1, 1)), false);
});

test("a control-plane node takes a pod only when no worker has room, even when it has more room or is the warm node", () => {
  const cpLabel = { "node-role.kubernetes.io/control-plane": "" };
  const nodes = [node("cp", 64, 256, { labels: cpLabel }), node("w", 16, 64)];
  const c = cap({ nodes });
  assert.equal(c.fit(req(4, 4)), "w");
  assert.equal(c.fit(req(4, 4), ["cp"]), "w");
  assert.equal(c.fit(req(32, 4)), "cp", "no worker has room");
  assert.equal(c.take(req(10, 1)), "w");
  assert.equal(c.take(req(10, 1)), "cp");
});

test("the head's room is never held on a node that could not take it even when empty", () => {
  const quota = req(100, 100);
  const c = cap({ nodes: [node("a", 4, 64), node("b", 16, 64, { unschedulable: true })], quota });
  const before = c.countFit(req(1, 1));
  assert.equal(c.fit(req(6, 1)), null);
  assert.equal(c.hold(req(6, 1)), null, "the only node large enough is cordoned");
  assert.equal(c.countFit(req(1, 1)), before, "small tasks still fit");
  assert.equal(c.fit(req(4, 1)), "a");
  assert.deepEqual(c.quota, quota, "nor is the quota held");
});

test("the head's room is held on the closest node that could take it, not a closer one too small for it", () => {
  const c = cap({ nodes: [node("a", 4, 64), node("b", 8, 64)], reservations: new Map([["b", req(7, 0)]]) });
  const before = c.countFit(req(1, 1));
  assert.equal(c.fit(req(6, 1)), null);
  assert.equal(c.hold(req(6, 1)), "b");
  assert.equal(c.fit(req(4, 1)), "a", "the small node keeps its room");
  assert.ok(c.countFit(req(1, 1)) >= 4 && c.countFit(req(1, 1)) < before, "only the large node's room is held");
});

test("a workspace pool holds what it has plus what fits, under its ceiling, and stops growing while stalled", () => {
  const ws = { ...req(2, 8), limMem: 16 * GI };
  const roomy = cap({ nodes: [node("a", 16, 64)] });
  const size = poolRoom(20, 3, roomy, ws, false);
  assert.ok(size > 3 && size <= 20, "the pool grows by what fits");
  assert.equal(poolRoom(4, 3, roomy, ws, false), 4, "the ceiling bounds it");
  const busy = cap({ nodes: [node("a", 16, 64)], reservations: new Map([["a", req(12, 40)]]) });
  assert.ok(poolRoom(20, 3, busy, ws, false) < size, "less node room, a smaller pool");
  const quota = cap({ nodes: [node("a", 16, 64)], quota: { cpu: 4000, mem: Infinity } });
  assert.ok(poolRoom(20, 3, quota, ws, false) < size, "less quota room, a smaller pool");
  const limits = cap({ nodes: [node("a", 16, 64)], quota: { cpu: Infinity, mem: Infinity, limMem: 16 * GI } });
  assert.equal(poolRoom(20, 3, limits, ws, false), 4, "a quota on memory limits bounds it");
  assert.equal(poolRoom(20, 3, roomy, ws, true), 3, "a stalled pool keeps what it holds");
});

test("a build run holds the quota share of its reservation its live pod does not use", () => {
  const run = (podName: string | null, lim: number | null = null) => ({ pod: podName, cpuM: 4000, memBytes: 8 * GI, limCpuM: lim === null ? null : lim * 1000, limMemBytes: lim === null ? null : lim * GI });
  const fetch = toCapPod({
    metadata: { name: "fetch" },
    spec: { containers: [{ name: "step-0", resources: { requests: { cpu: "1", memory: "2Gi" }, limits: { cpu: "4", memory: "6Gi" } } }] },
    status: { phase: "Running" },
  } as KPod);
  const smaller = heldByRuns([run("fetch", 10)], [fetch]);
  assert.ok(smaller.cpu > 0 && smaller.mem > 0, "a smaller pod leaves part of the reservation held");
  assert.ok(smaller.limCpu > 0 && smaller.limMem > 0, "and part of its stored limits");
  assert.deepEqual([smaller.mem + fetch.request.mem, smaller.limMem + fetch.request.limMem!], [8 * GI, 10 * GI], "with the pod's share, the whole reservation");
  for (const [why, held] of [
    ["no pod", heldByRuns([run(null)], [fetch])],
    ["a pod not listed", heldByRuns([run("gone")], [fetch])],
    ["an ended pod", heldByRuns([run("fetch")], [{ ...fetch, phase: "Succeeded" }])],
  ] as const) assert.deepEqual([held.cpu, held.mem], [4000, 8 * GI], `${why}: the whole reservation is held`);
  const larger = heldByRuns([run("big", 1)], [pod("big", "a", 8, 16, { request: { cpu: 8000, mem: 16 * GI, limCpu: 16000, limMem: 32 * GI } })]);
  assert.deepEqual(larger, { cpu: 0, mem: 0, limCpu: 0, limMem: 0 }, "a pod larger than the reservation holds nothing beyond itself");
  const unstored = heldByRuns([run(null)], []);
  assert.deepEqual([unstored.limCpu, unstored.limMem], [0, 0], "limits a run did not store hold nothing");
});
