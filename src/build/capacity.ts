/**
 * Cluster capacity for build and workspace pods: a pure model over what the cluster reports. Free room on a node is
 * its allocatable minus the requests of every pod it is given that is not a build pod, minus our own reservations there (each
 * build run's, and each workspace pod's request on its node: the row's, the warm node it is pinned to, or the one its pod was placed on), minus a per-node reserve. Build pods are
 * excluded because each run reserves its largest stage's request for its whole life, so the pod itself would count twice.
 * The quota counts the pods that live; a run whose current pod is smaller than its reservation, or that has none, holds the
 * rest (heldByRuns), so the run's larger pod later finds that share of the quota free.
 */
import type { KContainerSpec, KNode, KPod, KResourceQuota } from "./kube-api.ts";
import { APP_LABEL, quantity } from "./pods.ts";
import { BUILD_LABEL, FETCH_LABEL, WORKSPACE_APP } from "./workspace-pods.ts";

/**
 * CPU in millicores, memory in bytes: requests. The optional fields are what quotas may also count: limits of CPU and
 * memory, and requests and limits of ephemeral storage. Nodes count requests only.
 */
export type Res = { cpu: number; mem: number; limCpu?: number; limMem?: number; ephReq?: number; ephLim?: number };
type QuotaKey = keyof Res;

/**
 * A node as capacity sees it. `tainted`: it carries a NoSchedule or NoExecute taint, which our pods (no tolerations) do not
 * get past; such a node, like one not ready or cordoned, is not eligible for them.
 */
export type CapNode = { name: string; ready: boolean; unschedulable: boolean; tainted?: boolean; arch: string | undefined; labels: Record<string, string>; allocatable: Res };
export type CapPod = {
  name: string;
  /** null while the scheduler has not placed it. */
  node: string | null;
  phase: string;
  priority: number;
  request: Res;
  ours: boolean;
  /** PodScheduled=False with reason Unschedulable. */
  unschedulable: boolean;
  /**
   * A workspace pod or one its session started (build, moved build or fetch pod; src/build/workspace-pods.ts). Builds never yield
   * to one: under `workspacePriority` `craft` its class already puts it ahead of build pods in the scheduler's queue and never
   * preempts; under `cluster-default` it names no class and runs at the cluster's default priority; and one pinned to its volume's node cannot
   * get room from builds pausing everywhere.
   */
  workspace?: boolean;
};

export type CapacitySettings = {
  /** kubernetes.io/arch label value a build node must carry (amd64, arm64). */
  archLabel: string;
  /** Held back on every node for the node's own services. */
  nodeReserve: Res;
  /** Priority of the lowest build class; a Pending Unschedulable pod above it (not a workspace's) makes us yield. */
  buildPriority: number;
};

export type NodeFree = {
  name: string;
  labels: Record<string, string>;
  free: Res;
  /** Allocatable minus the node reserve: the room the node has with none of our pods or others on it. */
  total: Res;
};

export type Capacity = {
  /** Eligible nodes, most free CPU first. */
  nodes: NodeFree[];
  /** Quota room, or null when the namespace has no quota on these resources. */
  quota: Res | null;
  /** A higher-priority pod is waiting for room: claim nothing new this pass. */
  yield: boolean;
  /** The node a pod with this request would go to, or null. `prefer` names nodes tried first, in order. */
  fit(request: Res, prefer?: readonly string[]): string | null;
  /** `fit`, and deducts the request from that node and the quota so the next call sees it. */
  take(request: Res, prefer?: readonly string[]): string | null;
  /** Gives back a request taken earlier (on `node`, when it had one) and its share of the quota. */
  release(request: Res, node: string | null): void;
  /**
   * Deducts a pod another view placed: from `node` when this view has it, and from the quota when `inQuota` (the pod counts
   * there). Both may go below none.
   */
  book(request: Res, node: string | null, inQuota: boolean): void;
  /** How many more pods of this size fit, node by node and within quota. */
  countFit(request: Res): number;
  /**
   * Holds room for a request that does not fit now (the head of the build queue): deducts it from the node closest to fitting
   * it (a worker before a control-plane node) among those whose whole room (`total`) covers it, and from the quota; both may
   * go below none, so later calls fit only beside it, also after a release. Returns that node, or null, taking nothing from
   * any node or the quota, when no node could ever take the request.
   */
  hold(request: Res): string | null;
};

const cpuOf = (q: string | undefined): number => (q === undefined ? 0 : Math.round(quantity(q) * 1000) || 0);
const memOf = (q: string | undefined): number => (q === undefined ? 0 : Math.round(quantity(q)) || 0);
const resOf = (r: Record<string, string> | undefined): Res => ({ cpu: cpuOf(r?.cpu), mem: memOf(r?.memory) });

/** The first taint of a node that keeps a pod without tolerations off it (NoSchedule or NoExecute), or undefined. */
const refusingTaint = (n: KNode) => n.spec?.taints?.find((t) => t.effect === "NoSchedule" || t.effect === "NoExecute");

export function toCapNode(n: KNode): CapNode {
  const ready = n.status?.conditions?.find((c) => c.type === "Ready")?.status === "True";
  return {
    name: n.metadata.name, ready, unschedulable: n.spec?.unschedulable === true, tainted: refusingTaint(n) !== undefined,
    arch: n.metadata.labels?.["kubernetes.io/arch"], labels: n.metadata.labels ?? {}, allocatable: resOf(n.status?.allocatable),
  };
}

/**
 * Why the scheduler puts no new workspace pod on a node (they carry no tolerations), or null when it may. The same nodes are
 * not eligible in computeCapacity (CapNode's ready, unschedulable and tainted).
 */
export function nodeRefusal(n: KNode): string | null {
  const { ready, unschedulable } = toCapNode(n);
  if (!ready) return "not ready";
  if (unschedulable) return "cordoned";
  const taint = refusingTaint(n);
  return taint ? `tainted ${taint.key}:${taint.effect}` : null;
}

/** Effective request of a pod: max(largest init container, sum of regular containers and sidecars) per resource, plus overhead. */
export function podRequest(spec: KPod["spec"]): Res {
  const req = (c: KContainerSpec) => resOf(c.resources?.requests);
  const inits = spec?.initContainers ?? [];
  const sum: Res = { cpu: 0, mem: 0 }, initMax: Res = { cpu: 0, mem: 0 };
  for (const c of spec?.containers ?? []) { const r = req(c); sum.cpu += r.cpu; sum.mem += r.mem; }
  for (const c of inits) {
    const r = req(c);
    if (c.restartPolicy === "Always") { sum.cpu += r.cpu; sum.mem += r.mem; } else { initMax.cpu = Math.max(initMax.cpu, r.cpu); initMax.mem = Math.max(initMax.mem, r.mem); }
  }
  const o = resOf(spec?.overhead);
  return { cpu: Math.max(sum.cpu, initMax.cpu) + o.cpu, mem: Math.max(sum.mem, initMax.mem) + o.mem };
}

/** Effective limits of CPU and memory of a pod, counted as a quota on limits counts them: as podRequest does requests. */
export function podLimits(spec: KPod["spec"]): { limCpu: number; limMem: number } {
  const lim = (c: KContainerSpec) => resOf(c.resources?.limits);
  const sum: Res = { cpu: 0, mem: 0 }, initMax: Res = { cpu: 0, mem: 0 };
  for (const c of spec?.containers ?? []) { const r = lim(c); sum.cpu += r.cpu; sum.mem += r.mem; }
  for (const c of spec?.initContainers ?? []) {
    const r = lim(c);
    if (c.restartPolicy === "Always") { sum.cpu += r.cpu; sum.mem += r.mem; } else { initMax.cpu = Math.max(initMax.cpu, r.cpu); initMax.mem = Math.max(initMax.mem, r.mem); }
  }
  const o = resOf(spec?.overhead);
  return { limCpu: Math.max(sum.cpu, initMax.cpu) + o.cpu, limMem: Math.max(sum.mem, initMax.mem) + o.mem };
}

export function toCapPod(p: KPod): CapPod {
  const sched = p.status?.conditions?.find((c) => c.type === "PodScheduled");
  return {
    name: p.metadata.name, node: p.spec?.nodeName || null, phase: p.status?.phase ?? "Unknown", priority: p.spec?.priority ?? 0,
    request: { ...podRequest(p.spec), ...podLimits(p.spec) }, ours: p.metadata.labels?.["app.kubernetes.io/name"] === APP_LABEL["app.kubernetes.io/name"],
    unschedulable: sched?.status === "False" && sched.reason === "Unschedulable",
    workspace: p.metadata.labels?.["app.kubernetes.io/name"] === WORKSPACE_APP || p.metadata.labels?.[BUILD_LABEL] !== undefined || p.metadata.labels?.[FETCH_LABEL] !== undefined,
  };
}

const QUOTA_KEYS: [QuotaKey, string[], (q: string | undefined) => number][] = [
  ["cpu", ["requests.cpu", "cpu"], cpuOf], ["mem", ["requests.memory", "memory"], memOf], ["limCpu", ["limits.cpu"], cpuOf], ["limMem", ["limits.memory"], memOf],
  ["ephReq", ["requests.ephemeral-storage", "ephemeral-storage"], memOf], ["ephLim", ["limits.ephemeral-storage"], memOf],
];

/** Per quota key the smallest of `value(quota, its names)` across quotas; null when no quota limits any key. Missing cpu or mem is Infinity. */
function acrossQuotas(quotas: readonly KResourceQuota[], value: (q: KResourceQuota, name: string, parse: (s: string | undefined) => number) => number): Res | null {
  const out: Partial<Record<QuotaKey, number>> = {};
  for (const q of quotas) {
    for (const [key, names, parse] of QUOTA_KEYS) {
      const name = names.find((n) => q.status?.hard?.[n] !== undefined);
      if (name === undefined) continue;
      const v = value(q, name, parse);
      out[key] = Math.min(out[key] ?? Infinity, v);
    }
  }
  return Object.keys(out).length ? { ...out, cpu: out.cpu ?? Infinity, mem: out.mem ?? Infinity } : null;
}

/** Room left under the namespace's quotas (the smallest across quotas); null when none limits what build pods use. */
export function quotaRoom(quotas: readonly KResourceQuota[]): Res | null {
  return acrossQuotas(quotas, (q, name, parse) => parse(q.status?.hard?.[name]) - parse(q.status?.used?.[name]));
}

/** The smallest hard limit across the namespace's quotas; null when none limits what build pods use. A request above it never fits. */
export function quotaHard(quotas: readonly KResourceQuota[]): Res | null {
  return acrossQuotas(quotas, (q, name, parse) => parse(q.status?.hard?.[name]));
}

/** A build run as the quota sees it: its current pod (null between pods) and what it reserved; limits null when not stored. */
export type HeldRun = { pod: string | null; cpuM: number; memBytes: number; limCpuM: number | null; limMemBytes: number | null };

/**
 * The quota share build runs hold beyond their current pods: per run and key, its reservation less its live pod's request or
 * limit (`pods`, the namespace's), never below none. A run with no pod, or whose pod is not listed or has ended, holds all of
 * its reservation: the quota no longer counts that pod. A limit the run did not store holds nothing.
 */
export function heldByRuns(runs: readonly HeldRun[], pods: readonly CapPod[]): Required<Pick<Res, "cpu" | "mem" | "limCpu" | "limMem">> {
  const live = new Map(pods.filter((p) => p.phase !== "Succeeded" && p.phase !== "Failed").map((p) => [p.name, p.request]));
  const out = { cpu: 0, mem: 0, limCpu: 0, limMem: 0 };
  for (const r of runs) {
    const p = r.pod ? live.get(r.pod) : undefined;
    out.cpu += Math.max(0, r.cpuM - (p?.cpu ?? 0));
    out.mem += Math.max(0, r.memBytes - (p?.mem ?? 0));
    if (r.limCpuM !== null) out.limCpu += Math.max(0, r.limCpuM - (p?.limCpu ?? 0));
    if (r.limMemBytes !== null) out.limMem += Math.max(0, r.limMemBytes - (p?.limMem ?? 0));
  }
  return out;
}

/** The quota keys of `room` that `r` exceeds. */
export function overQuota(room: Res, r: Res): QuotaKey[] {
  return QUOTA_KEYS.map(([k]) => k).filter((k) => room[k] !== undefined && (r[k] ?? 0) > room[k]!);
}

export type CapacityInput = {
  nodes: readonly CapNode[];
  /** The pods the runner can read (the build namespace's); finished pods are ignored. */
  pods: readonly CapPod[];
  /** Quota room (see quotaRoom), or null for none. */
  quota: Res | null;
  /** Our runs' reserved request per node. */
  reservations: ReadonlyMap<string, Res>;
  settings: CapacitySettings;
};

/**
 * `want`, a run's request (its largest step's, or the summed request of a plan's parallel run), lowered to what one node (of
 * `rooms`) and the quota's hard total `hard` can hold, so its step containers request at most it and a parallel run's steps
 * share it (pods.ts cpuCap, runCpu, RunCap) instead of the task never fitting. Never below `least`, what the plan needs with
 * its steps one at a time at the environment's cpuRequest: a task that does not fit even so is still too large.
 */
export function capRequest(want: Res, least: Res, rooms: readonly Res[], hard: Res | null): Res {
  const out: Res = { ...want };
  for (const [k] of QUOTA_KEYS) if (out[k] !== undefined && hard?.[k] !== undefined) out[k] = Math.min(out[k]!, hard[k]!);
  if (rooms.length) {
    /** The smaller share of the CPU and memory asked for that a node holds, at most all of it. */
    const held = (n: Res) => Math.min(1, n.cpu / out.cpu, n.mem / out.mem);
    let best: Res | null = null;
    for (const n of rooms) if (n.cpu >= least.cpu && n.mem >= least.mem && (!best || held(n) > held(best))) best = n;
    out.cpu = best ? Math.min(out.cpu, best.cpu) : least.cpu;
    out.mem = best ? Math.min(out.mem, best.mem) : least.mem;
  }
  for (const [k] of QUOTA_KEYS) if (out[k] !== undefined) out[k] = Math.max(out[k]!, least[k] ?? 0);
  return out;
}

const fits = (free: Res, r: Res) => free.cpu >= r.cpu && free.mem >= r.mem && !overQuota(free, r).length;

export function computeCapacity(input: CapacityInput): Capacity {
  const { settings } = input;
  const used = new Map<string, Res>();
  const add = (node: string, r: Res) => {
    const u = used.get(node) ?? { cpu: 0, mem: 0 };
    u.cpu += r.cpu; u.mem += r.mem;
    used.set(node, u);
  };
  let yielding = false;
  for (const p of input.pods) {
    if (p.phase === "Succeeded" || p.phase === "Failed") continue;
    if (!p.ours && p.node) add(p.node, p.request);
    if (!p.ours && !p.workspace && p.phase === "Pending" && p.unschedulable && p.priority > settings.buildPriority) yielding = true;
  }
  for (const [node, r] of input.reservations) add(node, r);

  const nodes: NodeFree[] = input.nodes
    // Only nodes that take our pods now: Ready, uncordoned and without a taint they do not tolerate.
    .filter((n) => n.ready && !n.unschedulable && !n.tainted && n.arch === settings.archLabel)
    .map((n) => {
      const u = used.get(n.name) ?? { cpu: 0, mem: 0 };
      return {
        name: n.name, labels: n.labels,
        free: {
          cpu: Math.max(0, n.allocatable.cpu - u.cpu - settings.nodeReserve.cpu),
          mem: Math.max(0, n.allocatable.mem - u.mem - settings.nodeReserve.mem),
        },
        total: {
          cpu: Math.max(0, n.allocatable.cpu - settings.nodeReserve.cpu),
          mem: Math.max(0, n.allocatable.mem - settings.nodeReserve.mem),
        },
      };
    })
    .sort((a, b) => b.free.cpu - a.free.cpu || b.free.mem - a.free.mem || a.name.localeCompare(b.name));
  const quota = input.quota ? { ...input.quota } : null;

  // Control-plane nodes (etcd) come after every worker, whatever their room or warmth.
  const cp = (n: NodeFree) => (n.labels["node-role.kubernetes.io/control-plane"] !== undefined ? 1 : 0);
  // Most free room first, so the order is re-derived after each take.
  const ordered = () => [...nodes].sort((a, b) => cp(a) - cp(b) || b.free.cpu - a.free.cpu || b.free.mem - a.free.mem || a.name.localeCompare(b.name));
  const pick = (r: Res, prefer: readonly string[]): NodeFree | null => {
    if (quota && !fits(quota, r)) return null;
    for (const name of prefer) {
      const n = nodes.find((x) => x.name === name);
      if (n && !cp(n) && fits(n.free, r)) return n;
    }
    return ordered().find((n) => fits(n.free, r)) ?? null;
  };
  /** How much of `r` the node's free room covers: the smaller share of CPU and memory (1 or more: it fits). */
  const share = (n: NodeFree, r: Res): number => Math.min(r.cpu > 0 ? n.free.cpu / r.cpu : Infinity, r.mem > 0 ? n.free.mem / r.mem : Infinity);
  const takeQuota = (r: Res, sign: 1 | -1) => {
    if (quota) for (const [k] of QUOTA_KEYS) if (quota[k] !== undefined) quota[k] = quota[k]! - sign * (r[k] ?? 0);
  };
  return {
    nodes, quota, yield: yielding,
    fit: (r, prefer = []) => pick(r, prefer)?.name ?? null,
    take(r, prefer = []) {
      const n = pick(r, prefer);
      if (!n) return null;
      n.free.cpu -= r.cpu; n.free.mem -= r.mem;
      takeQuota(r, 1);
      return n.name;
    },
    release(r, node) {
      const n = nodes.find((x) => x.name === node);
      if (n) { n.free.cpu += r.cpu; n.free.mem += r.mem; }
      takeQuota(r, -1);
    },
    hold(r) {
      // The first of the closest, in the order a pod is placed in; a worker before any control-plane node. A node whose whole
      // room is too small never takes the request: holding there would only block smaller tasks.
      let best: NodeFree | null = null;
      for (const n of ordered()) {
        if (n.total.cpu < r.cpu || n.total.mem < r.mem) continue;
        if (!best || (cp(n) === cp(best) && share(n, r) > share(best, r))) best = n;
      }
      if (!best) return null;
      best.free.cpu -= r.cpu; best.free.mem -= r.mem;
      takeQuota(r, 1);
      return best.name;
    },
    book(r, node, inQuota) {
      const n = nodes.find((x) => x.name === node);
      if (n) { n.free.cpu -= r.cpu; n.free.mem -= r.mem; }
      if (inQuota) takeQuota(r, 1);
    },
    countFit(r) {
      if (r.cpu <= 0 && r.mem <= 0) return 0;
      let n = 0;
      // Held room can leave a node or the quota below none: that counts as no pods, never fewer.
      for (const node of nodes) n += Math.max(0, Math.min(r.cpu > 0 ? Math.floor(node.free.cpu / r.cpu) : Infinity, r.mem > 0 ? Math.floor(node.free.mem / r.mem) : Infinity));
      if (quota) for (const [k] of QUOTA_KEYS) if (quota[k] !== undefined && (r[k] ?? 0) > 0) n = Math.min(n, Math.floor(quota[k]! / r[k]!));
      return Math.max(0, n);
    },
  };
}

/**
 * The size of a pool of pods (the workspace pool) under cluster capacity: the `active` pods it holds plus how many more of
 * `request` fit, never above `ceiling`. While one of its pods is `stalled` (Unschedulable) it stays at `active`: the
 * scheduler has told us there is no room the model sees.
 */
export function poolRoom(ceiling: number, active: number, cap: Pick<Capacity, "countFit">, request: Res, stalled: boolean): number {
  if (stalled) return Math.min(ceiling, active);
  return Math.min(ceiling, active + cap.countFit(request));
}

/**
 * The scheduler's answer for the pods the runner cannot read: the quota is the only capacity figure, and claiming
 * stops while the last pod we created sits Unschedulable (the scheduler told us there is no room).
 */
export type FeedbackCapacity = { quota: Res | null; stop: boolean; fit(request: Res): boolean };

export function feedbackCapacity(quota: Res | null, lastCreated: KPod | null): FeedbackCapacity {
  const stop = lastCreated ? toCapPod(lastCreated).unschedulable : false;
  return { quota, stop, fit: (r) => !stop && (!quota || fits(quota, r)) };
}

/** A warm node keeps its place ahead of the others while it holds at most this many more build runs than the least busy node. */
export const WARM_RUNS_SLACK = 1;

/**
 * The order a new run's node is tried in (Capacity.take's `prefer`): the warm nodes first, unless one holds more than
 * WARM_RUNS_SLACK build runs above the least busy node, then the rest; within each, fewer build runs first (`runs`, every
 * environment's runs placed there), then less CPU in use where the metrics API reports it for both (`cpuUse`, millicores),
 * then the most free room. `avoid` is left out.
 */
export function placeOrder(nodes: readonly NodeFree[], warm: readonly string[], runs: ReadonlyMap<string, number>, cpuUse: ReadonlyMap<string, number> | null, avoid?: string | null): string[] {
  const eligible = nodes.filter((n) => n.name !== avoid);
  const count = (n: string) => runs.get(n) ?? 0;
  const least = Math.min(...eligible.map((n) => count(n.name)));
  const order = (a: NodeFree, b: NodeFree): number => {
    const ua = cpuUse?.get(a.name), ub = cpuUse?.get(b.name);
    return count(a.name) - count(b.name) || (ua !== undefined && ub !== undefined ? ua - ub : 0) || b.free.cpu - a.free.cpu || b.free.mem - a.free.mem || a.name.localeCompare(b.name);
  };
  const first = eligible.filter((n) => warm.includes(n.name) && count(n.name) <= least + WARM_RUNS_SLACK).sort(order);
  return [...first, ...eligible.filter((n) => !first.includes(n)).sort(order)].map((n) => n.name);
}
