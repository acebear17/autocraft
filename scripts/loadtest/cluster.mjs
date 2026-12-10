// The load test's cluster stand-in: the server src/build/kube-fake.ts talks to (AUTOCRAFT_KUBE_FAKE=<url>). Pods, volumes,
// ConfigMaps and EndpointSlices live in memory. A pod turns Running with every container ready `startMs` after its create
// (the cluster's pod start, scaled). Exec answers the workspace helper (`/opt/ws/ws`) with success: `untar` and `put` say ok,
// `read`, `cat` and `rg` return a file or matches, a session's `run ... -- bash -c` exits 0 with a build's output after
// `toolMs`, `status` and `kill` answer for those commands, the launcher's other `run`s exit 0 with no output (so a tree
// never holds a change), other commands answer ok.
//
//   node scripts/loadtest/cluster.mjs <port> <startMs>      standalone; or import { startCluster }
import { createHash } from "node:crypto";
import { createServer } from "node:http";

const iso = () => new Date().toISOString();
const NODES = 6;
// What the helper answers a session's tool calls with, at production's average sizes: a read of about 8 KB, a search of
// about 3 KB, a shell command's 2 KB of output. The file holds `fn main` for an edit to replace.
const FILE_LINES = 130;
const FILE_TEXT = Array.from({ length: FILE_LINES }, (_, i) => (i === 0 ? "fn main() {}" : `    let value_${i} = compute_something(${i}, "load test line");`)).join("\n") + "\n";
const GREP_LINES = 40;
const GREP_OUT = Array.from({ length: GREP_LINES }, (_, i) => `src/module_${i % 7}.rs:${i * 13 + 1}:    let value_${i} = compute_something(${i});`).join("\n") + "\n";
const SHELL_OUT = Array.from({ length: 30 }, (_, i) => `   Compiling crate_${i} v0.1.${i} (/work/src/crates/crate_${i})`).join("\n") + "\n";

/** A label selector of the forms `k=v`, `k==v`, `k!=v`, `k`, `!k`, comma-joined. */
function matches(labels = {}, selector = "") {
  for (const part of selector.split(",").map((s) => s.trim()).filter(Boolean)) {
    let m;
    if ((m = /^([^!=]+)!=(.*)$/.exec(part))) { if (labels[m[1]] === m[2]) return false; }
    else if ((m = /^([^!=]+)==?(.*)$/.exec(part))) { if (labels[m[1]] !== m[2]) return false; }
    else if (part.startsWith("!")) { if (part.slice(1) in labels) return false; }
    else if (!(part in labels)) return false;
  }
  return true;
}

/** @param {{ port?: number, startMs: number, toolMs?: () => number, log?: (l: string) => void }} o `toolMs`: how long a session's shell command runs */
export function startCluster(o) {
  const pods = new Map(); // `${ns}/${name}` -> pod
  const pvcs = new Map();
  const cms = new Map();
  const slices = new Map();
  const counts = { podCreates: 0, podDeletes: 0, execs: 0, ready: 0 };
  const key = (ns, name) => `${ns}/${name}`;
  const runs = new Map(); // `${pod}#${n}` -> a session's shell command
  const err = (status, message) => Object.assign(new Error(message), { status });
  const node = (i) => ({
    metadata: { name: `fake-node-${i}`, labels: { "kubernetes.io/hostname": `fake-node-${i}`, "kubernetes.io/arch": "amd64" } },
    status: { conditions: [{ type: "Ready", status: "True" }], allocatable: { cpu: "64", memory: "256Gi", "ephemeral-storage": "2000Gi", pods: "250" } },
  });
  let nextNode = 0;

  const api = {
    listPods: (ns, sel) => [...pods.values()].filter((p) => p.metadata.namespace === ns && matches(p.metadata.labels, sel)),
    createPod(ns, pod) {
      const name = pod?.metadata?.name;
      if (!name) throw err(422, "pod has no name");
      if (pods.has(key(ns, name))) throw err(409, `pods "${name}" already exists`);
      const nodeName = pod.spec?.nodeName ?? `fake-node-${nextNode++ % NODES}`;
      const p = structuredClone(pod);
      p.metadata = { ...p.metadata, namespace: ns, creationTimestamp: iso(), uid: createHash("sha1").update(`${ns}/${name}/${Date.now()}`).digest("hex") };
      p.spec = { ...p.spec, nodeName };
      p.status = { phase: "Pending", conditions: [{ type: "PodScheduled", status: "True", lastTransitionTime: iso() }] };
      pods.set(key(ns, name), p);
      counts.podCreates++;
      setTimeout(() => {
        if (pods.get(key(ns, name)) !== p) return;
        const startedAt = iso();
        p.status = {
          phase: "Running", startTime: startedAt, podIP: `10.42.${nextNode % 250}.${(counts.podCreates % 250) + 1}`, hostIP: "10.0.0.1",
          conditions: [{ type: "Ready", status: "True", lastTransitionTime: startedAt }],
          initContainerStatuses: (p.spec.initContainers ?? []).map((c) => ({ name: c.name, ready: true, state: { terminated: { exitCode: 0, reason: "Completed", finishedAt: startedAt } } })),
          containerStatuses: (p.spec.containers ?? []).map((c) => ({ name: c.name, ready: true, state: { running: { startedAt } } })),
        };
        counts.ready++;
      }, o.startMs).unref();
      return undefined;
    },
    deletePod(ns, name) { if (pods.delete(key(ns, name))) counts.podDeletes++; },
    resizePodCpu(ns, name, container, cpu) {
      const p = pods.get(key(ns, name));
      const c = p?.spec?.containers?.find((x) => x.name === container);
      if (!c) throw err(404, `pods "${name}" not found`);
      c.resources = { ...c.resources, requests: { ...c.resources?.requests, cpu } };
      return p;
    },
    podLog: () => "",
    listPvcs: (ns, sel) => [...pvcs.values()].filter((p) => p.metadata.namespace === ns && matches(p.metadata.labels, sel)),
    createPvc(ns, pvc) {
      const name = pvc?.metadata?.name;
      if (pvcs.has(key(ns, name))) throw err(409, `persistentvolumeclaims "${name}" already exists`);
      pvcs.set(key(ns, name), { ...structuredClone(pvc), metadata: { ...pvc.metadata, namespace: ns }, status: { phase: "Bound" } });
    },
    deletePvc(ns, name) { pvcs.delete(key(ns, name)); },
    getNode: (name) => { const i = Number(/^fake-node-(\d+)$/.exec(name)?.[1] ?? NaN); return i >= 0 && i < NODES ? node(i) : null; },
    canI: () => true,
    getConfigMap: (ns, name) => cms.get(key(ns, name)) ?? null,
    createConfigMap(ns, cm) { cms.set(key(ns, cm.metadata.name), { ...structuredClone(cm), metadata: { ...cm.metadata, resourceVersion: "1" } }); },
    patchConfigMap(ns, name, patch) {
      const cm = cms.get(key(ns, name));
      if (!cm) throw err(404, `configmaps "${name}" not found`);
      cm.data = { ...cm.data, ...patch.data };
      cm.metadata.resourceVersion = String(Number(cm.metadata.resourceVersion) + 1);
    },
    listConfigMaps: (ns, sel) => [...cms.entries()].filter(([k, c]) => k.startsWith(`${ns}/`) && matches(c.metadata.labels, sel)).map(([, c]) => c),
    getEndpointSlice: (ns, name) => slices.get(key(ns, name)) ?? { metadata: { name, resourceVersion: "1" }, endpoints: [] },
    patchEndpointSlice(ns, name, patch) {
      const s = slices.get(key(ns, name)) ?? { metadata: { name, resourceVersion: "1" } };
      slices.set(key(ns, name), { ...s, ...patch, metadata: { name, resourceVersion: String(Number(s.metadata.resourceVersion) + 1) } });
    },
    listNodes: () => Array.from({ length: NODES }, (_, i) => node(i)),
    listClusterPods: () => [...pods.values()].filter((p) => p.status?.phase !== "Succeeded" && p.status?.phase !== "Failed"),
    getQuota: () => [],
    nodeCpuUse: () => undefined,
    async exec(ns, name, _container, argv, { stdin }) {
      counts.execs++;
      const p = pods.get(key(ns, name));
      if (!p || p.status?.phase !== "Running") throw err(404, `pods "${name}" not found or not running`);
      const input = stdin ? Buffer.from(stdin, "base64") : Buffer.alloc(0);
      const out = (exitCode, text) => ({ exitCode, stdout: Buffer.from(text).toString("base64"), stderr: "" });
      await new Promise((r) => setTimeout(r, 20 + Math.random() * 30));
      if (argv[0] !== "/opt/ws/ws") return out(argv[0] === "head" ? 0 : 1, "");
      switch (argv[1]) {
        case "untar": return out(0, `WS ok ${createHash("sha1").update(input).digest("hex")}\n`);
        case "reseed": return out(0, `WS ok ${createHash("sha1").update(input).digest("hex")}\n`);
        case "run": {
          // A session's shell command (run n limit --cwd d -- bash -c cmd; the launcher's own runs have no --cwd) runs for toolMs() with a build's output.
          if (!argv.includes("--cwd")) return out(0, "WS exited 0 25 0\n");
          const ms = Math.round(o.toolMs?.() ?? 0);
          let end = () => {};
          const done = new Promise((r) => { end = r; setTimeout(r, ms); });
          runs.set(`${key(ns, name)}#${argv[2]}`, { at: Date.now(), ms, done, end, over: false });
          await done;
          runs.get(`${key(ns, name)}#${argv[2]}`).over = true;
          return out(0, `WS exited 0 ${ms} ${SHELL_OUT.length}\n${SHELL_OUT}`);
        }
        // A restarted host re-attaches the commands it finds running (src/build/workspace-tools.ts reattach).
        case "status": {
          const r = runs.get(`${key(ns, name)}#${argv[2]}`);
          if (!r) return out(1, "WS error nocall no such command\n");
          const wait = argv.indexOf("--wait");
          if (!r.over && wait > 0) await Promise.race([r.done, new Promise((x) => setTimeout(x, Number(argv[wait + 1]) * 1000))]);
          if (!r.over) return out(0, `WS running - ${Date.now() - r.at} 0\n`);
          return out(0, argv.includes("--since") ? `WS exited 0 ${r.ms} ${SHELL_OUT.length}\n` : `WS exited 0 ${r.ms} ${SHELL_OUT.length}\n${SHELL_OUT}`);
        }
        case "kill": {
          runs.get(`${key(ns, name)}#${argv[2]}`)?.end();
          return out(0, "WS ok\n");
        }
        case "read": return out(0, `WS ok text ${FILE_LINES}\n${FILE_TEXT}`);
        case "cat": return out(0, `WS ok ${Buffer.byteLength(FILE_TEXT)} ${createHash("sha256").update(FILE_TEXT).digest("hex")}\n${FILE_TEXT}`);
        case "rg": return out(0, `WS ok 0 ${GREP_LINES}\n${GREP_OUT}`);
        case "put": return out(0, `WS ok ${input.length} ${createHash("sha256").update(input).digest("hex")}\n`);
        default: return out(0, "WS ok\n");
      }
    },
  };

  const server = createServer((req, res) => void (async () => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    let reply;
    try {
      if (req.url === "/state") reply = { ok: { ...counts, pods: pods.size, running: [...pods.values()].filter((p) => p.status?.phase === "Running").length } };
      else {
        const { method, args } = JSON.parse(Buffer.concat(chunks).toString() || "{}");
        if (typeof api[method] !== "function") throw err(404, `fake cluster: no method ${method}`);
        reply = { ok: (await api[method](...(args ?? []))) ?? null };
      }
    } catch (e) {
      reply = { error: { status: e.status ?? 500, message: e.message } };
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reply));
  })());
  server.keepAliveTimeout = 30_000;
  return new Promise((ok) => server.listen(o.port ?? 0, "127.0.0.1", () => ok({
    url: `http://127.0.0.1:${server.address().port}`,
    counts: () => ({ ...counts, pods: pods.size }),
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); }),
  })));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const c = await startCluster({ port: Number(process.argv[2] ?? 0), startMs: Number(process.argv[3] ?? 42_000) });
  console.log(`fake cluster on ${c.url}`);
}
