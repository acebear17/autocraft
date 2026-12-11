// Kubernetes build environments with a fake API: a queued task goes through its task, source, step and upload pods, the
// runner reads the results from pod status, and the pod key can read the task but never report a result; a task whose
// pod disappears or whose node is lost is requeued once, then failed; a claim that cannot start goes back to the queue;
// a stage's pod that cannot be created is retried; with a compile cache, only offline build steps read it, as CI would; a warm
// producer's pod gets the cache's write credentials and the signing key only where it needs them, and only it takes warm builds;
// a running step's output reaches the task log while it runs, each line once across a runner restart.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { decodeManifest, encodeManifest, makeHeader } from "../src/warm/manifest.ts";
import { authenticate, createEnv, kubeReport, updateEnv } from "../src/build/envs.ts";
import { deleteSetting, writeSetting } from "../src/data/control/index.ts";
import { KubeError, type CapacityApi, type ExecResult, type KNode, type KPod, type KPvc, type KResourceQuota, type KubeApi } from "../src/build/kube-api.ts";
import { podLimits, podRequest } from "../src/build/capacity.ts";
import { launcherPass, LauncherState, MAX_RESTARTS } from "../src/build/launcher.ts";
import { computeChecks } from "../src/health-checks.ts";
import { BUILD_CLASSES, DEFAULT_SETTINGS, groupsOf, PENDING_LIMIT_MS, PREFER_WORKERS, preferWorkers, kubeCapabilities, parseSettings, quantity, stepPod, taskLimits, taskRequest, type Prepared, missingNamesOf, PACKAGES_CHECK, parsePackagesMissing } from "../src/build/pods.ts";
import { claim, createTask, getTask, sourceRefusalOf, warmKeyOf } from "../src/build/tasks.ts";
import { podPhase } from "../src/worker/pod.ts";
import { clearBuildSize, setBuildSize, setWarmTarget } from "../src/build/sizing.ts";
import { stepLines } from "../src/autoci/report.ts";
import { changeWarmRepos, queueWarm, recordWarmBytes, WARM_PRODUCER_REV, warmPass } from "../src/build/warm-queue.ts";
import { createWorkspace } from "../src/build/workspaces.ts";
import { warmPlan } from "../src/worker/rust.ts";
import { startWorkerServer } from "../src/build/worker-api.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";
import { watchRepoOwners } from "../src/repos.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "build-pods-"));
process.env.AUTOCRAFT_ARTIFACT_DIR = join(dir, "artifacts");
const db = await connectDb(join(dir, "pods.db"));
await db.script("INSERT INTO tracked_repos (name, pipeline) VALUES ('open-app', 1)");
await putRepos(db, { name: "open-app", visibility: "public" });
// The process's repo owners are those of the database opened last; a test that opens its own hands them back to the shared one.
beforeEach(() => watchRepoOwners(db));
after(async () => {
  await db.close();
  rmSync(dir, { recursive: true, force: true });
});

type Pod = Omit<KPod, "spec"> & { spec: Record<string, any> };
const matches = (labels: Record<string, string> | undefined, selector: string) => selector.split(",").every((kv) => labels?.[kv.split("=")[0]!] === kv.split("=")[1]);

class FakeKube implements KubeApi, CapacityApi {
  pods = new Map<string, Pod>();
  pvcs = new Map<string, KPvc>();
  /** Makes the next creates that match throw, as a rate limit or quota would. */
  refuse: ((kind: "pod" | "pvc", labels: Record<string, string>) => boolean) | null = null;
  #refused(kind: "pod" | "pvc", o: object) {
    if (this.refuse?.(kind, (o as { metadata: { labels: Record<string, string> } }).metadata.labels)) throw new Error("HTTP 429 too many requests");
  }
  /** The API does not answer a list. */
  down = false;
  async listPods(_ns: string, sel: string) {
    if (this.down) throw new Error("connect ECONNREFUSED");
    return [...this.pods.values()].filter((p) => matches(p.metadata.labels, sel));
  }
  /** A ResourceQuota on `quotaKey` (bytes) that counts the live pods and refuses a create past it, as the API would; null for none. */
  quotaMemory: number | null = null;
  quotaKey: "requests.memory" | "limits.memory" = "requests.memory";
  /** The pod creates that quota refused. */
  quotaRefusals = 0;
  /** What a pod counts against that quota. */
  quotaOf(spec: KPod["spec"]) {
    return this.quotaKey === "limits.memory" ? podLimits(spec).limMem : podRequest(spec).mem;
  }
  /** What the live pods count, as the quota's status reports it. */
  quotaUsed() {
    return [...this.pods.values()].filter((p) => p.status?.phase !== "Succeeded" && p.status?.phase !== "Failed").reduce((n, p) => n + this.quotaOf(p.spec), 0);
  }
  async createPod(ns: string, pod: object) {
    this.#refused("pod", pod);
    const p = structuredClone(pod) as Pod;
    assert.equal((p.metadata as { namespace?: string }).namespace, ns);
    if (this.quotaMemory !== null && this.quotaUsed() + this.quotaOf(p.spec) > this.quotaMemory) {
      this.quotaRefusals++;
      throw new KubeError(403, `pods "${p.metadata.name}" is forbidden: exceeded quota: build, requested: ${this.quotaKey}=${this.quotaOf(p.spec)}, used: ${this.quotaKey}=${this.quotaUsed()}, limited: ${this.quotaKey}=${this.quotaMemory}`);
    }
    this.pods.set(p.metadata.name, { ...p, status: { phase: "Pending" } });
  }
  async deletePod(_ns: string, name: string) { this.pods.delete(name); }
  /** A container's output as the kubelet keeps it, one stamped line each ("<RFC 3339 time> <text>\n"); others say hello. */
  logs = new Map<string, string>();
  logReads: { container: string; limitBytes: number; sinceTime?: string }[] = [];
  async podLog(_ns: string, name: string, container: string, limitBytes: number, opts?: { sinceTime?: string; timestamps?: boolean }) {
    const raw = this.logs.get(`${name}/${container}`);
    if (raw === undefined) return `${container} of ${name} says hello\n`;
    this.logReads.push({ container, limitBytes, ...(opts?.sinceTime ? { sinceTime: opts.sinceTime } : {}) });
    const since = opts?.sinceTime ? Date.parse(opts.sinceTime) : -Infinity;
    const lines = raw.split(/(?<=\n)/).filter((l) => Date.parse(l.slice(0, l.indexOf(" "))) >= since).map((l) => opts?.timestamps ? l : l.slice(l.indexOf(" ") + 1));
    return Buffer.from(lines.join("")).subarray(0, limitBytes).toString("utf8");
  }
  async listPvcs(_ns: string, sel: string) { return [...this.pvcs.values()].filter((v) => matches(v.metadata.labels, sel)); }
  async createPvc(_ns: string, pvc: object) { this.#refused("pvc", pvc); const v = structuredClone(pvc) as KPvc; this.pvcs.set(v.metadata.name, v); }
  async deletePvc(_ns: string, name: string) { this.pvcs.delete(name); }
  async getNode() { return null; }
  /** What the capacity reads return; `forbidden` makes them throw as a 403 would. */
  nodes: object[] = [];
  quotas: object[] = [];
  forbidden = false;
  async listNodes() { if (this.forbidden) throw new Error("HTTP 403"); return structuredClone(this.nodes) as KNode[]; }
  async listNamespacePods() {
    if (this.forbidden) throw new Error("HTTP 403");
    return structuredClone([...this.pods.values()].filter((p) => p.status?.phase !== "Succeeded" && p.status?.phase !== "Failed")) as KPod[];
  }
  async getQuota() {
    if (this.forbidden) throw new Error("HTTP 403");
    if (this.quotaMemory !== null) return [{ metadata: { name: "build" }, status: { hard: { [this.quotaKey]: String(this.quotaMemory) }, used: { [this.quotaKey]: String(this.quotaUsed()) } } }];
    return structuredClone(this.quotas) as KResourceQuota[];
  }
  async canI() { return true; }
  async resizePodCpu(_ns: string, name: string): Promise<KPod> { return { metadata: { name } }; }
  /** What the next execs return, and the argv of each call. */
  execResult: ExecResult = { exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), truncated: false };
  execs: string[][] = [];
  async exec(_ns: string, _pod: string, _container: string, argv: string[]) { this.execs.push(argv); return { ...this.execResult }; }
  /** The single pod of a task, or fails. */
  only(task: number): Pod {
    const p = [...this.pods.values()].filter((x) => x.metadata.labels?.["craft.build/task"] === String(task));
    assert.equal(p.length, 1, `one pod for task ${task}`);
    return p[0]!;
  }
  /** Ends every container of a pod with the given exit codes (0 when not named). */
  end(pod: Pod, codes: Record<string, { exitCode: number; message?: string }> = {}) {
    const st = (c: { name: string }) => ({ name: c.name, state: { terminated: { startedAt: "2026-01-01T00:00:00Z", finishedAt: "2026-01-01T00:00:03Z", ...(codes[c.name] ?? { exitCode: 0 }) } } });
    const init = (pod.spec.initContainers ?? []) as { name: string }[], main = pod.spec.containers as { name: string }[];
    const failed = [...init, ...main].some((c) => (codes[c.name]?.exitCode ?? 0) !== 0);
    pod.status = { phase: failed ? "Failed" : "Succeeded", initContainerStatuses: init.map(st), containerStatuses: main.map(st) };
  }
}

const envOf = (c: { env?: { name: string; value: string }[] }) => Object.fromEntries((c.env ?? []).map((e) => [e.name, e.value]));
const SHA = "b".repeat(40);
let clock = Date.now();
const kube = new FakeKube();
const state = new LauncherState();
const pass = () => launcherPass({ db, api: kube, defaultImage: null, log: () => {}, now: () => clock }, state);

await createEnv(db, { id: "pods", label: "Pods", kind: "kubernetes", slots: 2, settings: { image: "autocraft:test", toolchainImages: { "rust-stable": "rust-stable:test" } } }, "op");

test("a task runs through its pods and its results come from pod status", async () => {
  const id = await createTask(db, {
    step: "verify", repo: "open-app", headSha: SHA, requires: { os: "linux", toolchains: ["rust-stable"] },
    plan: [
      { name: "fetch deps", cmd: ["cargo", "fetch"], network: "fetch", timeoutSec: 600 },
      { name: "build", cmd: ["cargo", "build"], network: "none", timeoutSec: 600 },
      { name: "test", cmd: ["cargo", "test"], network: "none", timeoutSec: 600, artifacts: ["report.json"] },
    ],
  });
  await pass();
  assert.equal((await getTask(db, id))!.state, "running");
  assert.equal(kube.pvcs.size, 1);
  const taskPod = kube.only(id);
  const spec = taskPod.spec;
  assert.equal(taskPod.metadata.labels!["craft.build/network"], "api");
  assert.equal(spec.automountServiceAccountToken, false);
  assert.equal(spec.restartPolicy, "Never");
  assert.deepEqual(spec.nodeSelector, { "kubernetes.io/arch": "amd64" });
  assert.equal(spec.tolerations, undefined);
  assert.equal(spec.securityContext.runAsNonRoot, true);
  assert.equal(spec.priorityClassName, BUILD_CLASSES.merge, "a task on the merge path's priority starts in the merge class");
  assert.ok(spec.activeDeadlineSeconds > 0);
  assert.ok(spec.volumes.every((v: Record<string, unknown>) => v.persistentVolumeClaim || v.emptyDir), "only the task's volume and emptyDirs");
  const c = spec.containers[0];
  assert.equal(c.image, "autocraft:test");
  assert.ok(c.resources.limits.cpu && c.resources.limits.memory && c.resources.limits["ephemeral-storage"]);
  const key = envOf(c).AUTOCRAFT_POD_KEY!;
  assert.equal((await authenticate(db, key))?.taskId, id);

  // The key reads its task and nothing else: no result, no claim, no other task.
  const w = await startWorkerServer({ db, listen: "127.0.0.1:0" });
  try {
    const call = (method: string, path: string, body?: object) =>
      fetch(`${w.url}${path}`, { method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const got = await call("GET", "/worker/pod/task");
    assert.equal(got.status, 200);
    assert.equal(((await got.json()) as { steps: unknown[] }).steps.length, 3);
    assert.equal((await call("POST", `/worker/tasks/${id}/finish`, { results: [{ step: "build", exitCode: 0, durationMs: 1, timedOut: false }], summary: "ok" })).status, 403);
    assert.equal((await call("POST", "/worker/claim", { free: 1 })).status, 403);
  } finally {
    await w.close();
  }

  kube.end(taskPod);
  await pass();
  assert.equal(await authenticate(db, key), null, "the task pod's key dies before repository code runs");
  const source = kube.only(id);
  assert.equal(source.metadata.labels!["craft.build/network"], "fetch");
  assert.equal(source.spec.priorityClassName, BUILD_CLASSES.continue, "a stage after the task pod continues its started run");
  assert.equal(envOf(source.spec.containers[0]).AUTOCRAFT_POD_KEY, undefined);

  kube.end(source, { source: { exitCode: 0, message: JSON.stringify({ ok: true, env: { GATE_FLAG: "1" }, mounts: [], packages: [], checkouts: [] }) } });
  await pass();
  const fetchPod = kube.only(id);
  assert.equal(fetchPod.metadata.labels!["craft.build/network"], "fetch");
  assert.deepEqual(fetchPod.spec.initContainers.map((x: { name: string; image: string }) => [x.name, x.image]), [["disk", "autocraft:test"]], "the volume is measured by trusted code first");
  assert.deepEqual(fetchPod.spec.containers.map((x: { name: string }) => x.name), ["step-0"]);
  assert.equal(fetchPod.spec.containers[0].image, "rust-stable:test");
  assert.equal(envOf(fetchPod.spec.containers[0]).GATE_FLAG, undefined, "a fetch step gets no gate env");

  kube.end(fetchPod);
  await pass();
  const offline = kube.only(id);
  assert.equal(offline.metadata.labels!["craft.build/network"], "none");
  assert.deepEqual(offline.spec.initContainers.map((x: { name: string }) => x.name), ["disk", "step-1"]);
  assert.deepEqual(offline.spec.containers.map((x: { name: string }) => x.name), ["step-2"]);
  assert.equal(envOf(offline.spec.containers[0]).GATE_FLAG, "1");

  kube.end(offline, { "step-1": { exitCode: 0, message: "autocraft-peak-anon 123456789\nautocraft-cpu-usec 2500000\n" } });
  await pass();
  const upload = kube.only(id);
  assert.equal(upload.metadata.labels!["craft.build/network"], "api");
  assert.ok(await authenticate(db, envOf(upload.spec.containers[0]).AUTOCRAFT_POD_KEY!));

  kube.end(upload);
  await pass();
  const t = (await getTask(db, id))!;
  assert.equal(t.state, "done");
  assert.deepEqual(t.results.map((r) => [r.step, r.exitCode]), [["fetch deps", 0], ["build", 0], ["test", 0]]);
  assert.deepEqual(t.results.map((r) => [r.peakMemBytes, r.cpuMs]), [[undefined, undefined], [123456789, 2500], [undefined, undefined]], "a step's memory and CPU time come from its termination message");
  assert.equal(kube.pods.size, 0);
  assert.equal(kube.pvcs.size, 0);
  assert.equal(await authenticate(db, envOf(upload.spec.containers[0]).AUTOCRAFT_POD_KEY!), null);
});

test("a failing step ends the task without running later pods", async () => {
  const id = await createTask(db, {
    step: "verify", repo: "open-app", headSha: SHA, requires: { os: "linux", toolchains: ["rust-stable"] },
    plan: [
      { name: "build", cmd: ["cargo", "build"], network: "none", timeoutSec: 600 },
      { name: "fetch more", cmd: ["cargo", "fetch"], network: "fetch", timeoutSec: 600 },
    ],
  });
  await pass();
  kube.end(kube.only(id));
  await pass();
  kube.end(kube.only(id), { source: { exitCode: 0, message: JSON.stringify({ ok: true, env: {}, mounts: [], packages: [], checkouts: [] }) } });
  await pass();
  kube.end(kube.only(id), { "step-0": { exitCode: 101 } });
  await pass();
  const t = (await getTask(db, id))!;
  assert.equal(t.state, "failed");
  assert.match(t.summary ?? "", /build failed \(exit 101\)/);
  assert.equal(kube.pods.size, 0);
});

test("a toolchain image that lacks packages the CI gate installs ends the task with a summary naming the toolchain, the image and the packages", async () => {
  // The check's own output, with a dpkg-query that knows no package, is what the launcher reads.
  const bin = join(dir, "packages-check");
  mkdirSync(bin);
  writeFileSync(join(bin, "dpkg-query"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  // The kubelet's termination-log file is the host's own where it exists: the check writes a temp file instead.
  const script = PACKAGES_CHECK.replaceAll("/dev/termination-log", join(bin, "termination-log"));
  const check = spawnSync("/bin/sh", ["-c", script, "check", "ffmpeg", "libfoo-dev"], { env: { PATH: `${bin}:${process.env.PATH}` }, encoding: "utf8" });
  assert.equal(check.status, 3);
  assert.deepEqual(missingNamesOf(check.stderr), ["ffmpeg", "libfoo-dev"], check.stderr);

  const run = async (message: string) => {
    const id = await createTask(db, { step: "gate-lint", repo: "open-app", headSha: SHA, requires: { os: "linux", toolchains: ["rust-stable"] }, plan: [{ name: "build", cmd: ["cargo", "build"], network: "none", timeoutSec: 600 }] });
    await pass();
    kube.end(kube.only(id));
    await pass();
    kube.end(kube.only(id), { source: { exitCode: 0, message: JSON.stringify({ ok: true, env: {}, mounts: [], packages: ["ffmpeg", "pkg-config"], checkouts: [] }) } });
    await pass();
    const pod = kube.only(id);
    assert.ok(pod.spec.initContainers.some((x: { name: string }) => x.name === "packages"), "the first step pod checks the packages");
    kube.end(pod, { packages: { exitCode: 3, message } });
    await pass();
    return (await getTask(db, id))!;
  };
  const lacking = await run("packages missing: ffmpeg\n");
  assert.equal(lacking.state, "failed");
  assert.deepEqual(lacking.results, []);
  assert.deepEqual(parsePackagesMissing(lacking.summary), { toolchain: "rust-stable", image: "rust-stable:test", packages: ["ffmpeg"] }, lacking.summary ?? "");
  // A message of another form (an image of an older release) keeps the text it says.
  const other = await run("the toolchain image lacks packages the CI gate installs: ffmpeg");
  assert.equal(parsePackagesMissing(other.summary), null, other.summary ?? "");
  assert.match(other.summary ?? "", /ffmpeg/);
});

test("the steps of a parallel run are one pod's concurrent containers; the next step waits for all of them, and a failure in any one fails the task", async () => {
  const plan = [
    { name: "fetch deps", cmd: ["cargo", "fetch"], network: "fetch" as const, timeoutSec: 600 },
    { name: "a", cmd: ["true"], network: "none" as const, timeoutSec: 600, parallel: "x" },
    { name: "b", cmd: ["true"], network: "none" as const, timeoutSec: 900, parallel: "x", cpuFromRequest: true },
    { name: "after", cmd: ["true"], network: "none" as const, timeoutSec: 600 },
  ];
  const task = { step: "verify", repo: "open-app", headSha: SHA, requires: { os: "linux" as const, toolchains: ["rust-stable"] } };
  await assert.rejects(createTask(db, { ...task, plan: [{ ...plan[0]!, parallel: "x" }, plan[1]!, plan[2]!] }), /parallel is only for offline steps/);
  await assert.rejects(createTask(db, { ...task, plan: [plan[1]!, plan[3]!, plan[2]!] }), /must be consecutive/);
  /** A task's pod of its parallel run, after its task, source and fetch pods. */
  const toRun = async (id: number): Promise<Pod> => {
    await pass();
    kube.end(kube.only(id));
    await pass();
    kube.end(kube.only(id), { source: { exitCode: 0, message: JSON.stringify({ ok: true, env: {}, mounts: [], packages: [], checkouts: [] }) } });
    await pass();
    kube.end(kube.only(id));
    await pass();
    return kube.only(id);
  };
  type C = { name: string; resources: { requests: { cpu: string } }; env: { name: string; value: string }[] };

  const failing = await createTask(db, { ...task, plan });
  const pod = await toRun(failing);
  assert.deepEqual(pod.spec.initContainers.map((x: C) => x.name), ["disk"], "nothing of the run waits on another step");
  assert.deepEqual(pod.spec.containers.map((x: C) => x.name), ["step-1", "step-2"], "the run's steps start together; the step after it is not in this pod");
  const [a, b] = pod.spec.containers as C[];
  assert.ok(quantity(b!.resources.requests.cpu) > quantity(a!.resources.requests.cpu), "each step has its own CPU request");
  for (const c of [a!, b!]) assert.equal(Number(envOf(c).CARGO_BUILD_JOBS), Math.ceil(quantity(c.resources.requests.cpu)), "and job count from it");
  assert.ok(pod.spec.activeDeadlineSeconds < plan[1]!.timeoutSec + plan[2]!.timeoutSec, "the deadline counts the run's longest step, not their sum");

  kube.end(pod, { "step-1": { exitCode: 1 } });
  await pass();
  const failed = (await getTask(db, failing))!;
  assert.equal(failed.state, "failed");
  assert.match(failed.summary ?? "", /a failed \(exit 1\)/);
  assert.deepEqual(failed.results.map((r) => [r.step, r.exitCode]), [["fetch deps", 0], ["a", 1], ["b", 0]], "a step after the failed one in the run keeps its result");
  assert.equal(kube.pods.size, 0, "the step after the run never starts");

  const passing = await createTask(db, { ...task, plan });
  kube.end(await toRun(passing));
  await pass();
  const next = kube.only(passing);
  assert.deepEqual(next.spec.containers.map((x: C) => x.name), ["step-3"], "the step after the run starts once all of it passed");
  kube.end(next);
  await pass();
  const done = (await getTask(db, passing))!;
  assert.equal(done.state, "done");
  assert.deepEqual(done.results.map((r) => r.step), ["fetch deps", "a", "b", "after"]);
  assert.deepEqual(done.plan.filter((s) => s.parallel === "x").map((s) => s.name), ["a", "b"], "a build pod's claim keeps the parallel run");
  const lines = stepLines(done.plan, done.results);
  const together = lines.indexOf("- at the same time:");
  assert.ok(together >= 0, "the check shows the run's steps as run at the same time");
  assert.deepEqual(lines.slice(together + 1, together + 3).map((l) => l.split(":")[0]), ["  - a", "  - b"]);

  /** Ends the run's pod evicted with `message`, both of its steps killed. */
  const evict = async (message: string) => {
    const id = await createTask(db, { ...task, plan });
    const pod = await toRun(id);
    const at = { startedAt: "2026-01-01T00:00:00Z", finishedAt: "2026-01-01T00:00:03Z" };
    pod.status = { phase: "Failed", reason: "Evicted", message, containerStatuses: ["step-1", "step-2"].map((name) => ({ name, state: { terminated: { ...at, exitCode: 137, reason: "Error" } } })) };
    await pass();
    const t = (await getTask(db, id))!;
    assert.equal(t.state, "failed");
    return { summary: t.summary ?? "", exits: t.results.slice(1).map((r) => r.exitCode) };
  };
  const one = await evict("Usage of EmptyDir volume \"tmp-2\" exceeds the limit \"2Gi\".");
  assert.match(one.summary, /^b failed: .*tmp-2/, "the step whose volume the kubelet names is blamed, not the first in plan order");
  assert.deepEqual(one.exits, [null, 137], "the other was only stopped");
  const none = await evict("Pod ephemeral local storage usage exceeds the total limit of containers 32Gi.");
  assert.match(none.summary, /^the build pod was evicted: /, "no step is blamed for the pod's own limit");
  assert.deepEqual(none.exits, [null, null]);
});

test("under cluster capacity, a parallel run larger than a node runs capped to it, its steps sharing the room", async () => {
  const cpu = 6, memory = 6;
  kube.nodes = [{ ...node("node-a", String(cpu)), status: { conditions: [{ type: "Ready", status: "True" }], allocatable: { cpu: String(cpu), memory: `${memory}Gi` } } }];
  const step = (name: string) => ({ name, cmd: ["true"], network: "none" as const, timeoutSec: 600, parallel: "x" });
  const id = await createTask(db, { step: "verify", repo: "open-app", headSha: SHA, requires: { os: "linux", toolchains: ["rust-stable"] }, plan: [step("a"), step("b"), step("c")] });
  await capacityPass();
  assert.equal((await queued(id)).state, "running", "its steps fit one at a time, so it is not too large");
  kube.end(kube.only(id));
  await capacityPass();
  kube.end(kube.only(id), { source: { exitCode: 0, message: SOURCE_OK } });
  await capacityPass();
  const steps = kube.only(id).spec.containers as { resources: { requests: { cpu: string; memory: string } } }[];
  assert.equal(steps.length, 3);
  const sum = (key: "cpu" | "memory") => steps.reduce((n, c) => n + quantity(c.resources.requests[key]), 0);
  assert.ok(sum("cpu") <= cpu && sum("memory") <= quantity(`${memory}Gi`), "together they fit the node");
  await db.run(db.k.updateTable("build_tasks").set({ state: "cancelled" }).where("id", "=", id));
  await capacityPass();
  assert.equal(kube.pods.size, 0);
  kube.nodes = [];
});

/** One node of `cpu` cores and `memory` GiB, Ready. */
const sizedNode = (cpu: number, memory: number) => ({ ...node("node-a", String(cpu)), status: { conditions: [{ type: "Ready", status: "True" }], allocatable: { cpu: String(cpu), memory: `${memory}Gi` } } });
const parallelStep = (name: string) => ({ name, cmd: ["true"], network: "none" as const, timeoutSec: 600, parallel: "x" });
type Requested = { resources: { requests: { cpu: string; memory: string } } };
/** The summed CPU or memory requests of a pod's regular containers (a parallel run's steps). */
const summed = (p: Pod, key: "cpu" | "memory") => (p.spec.containers as Requested[]).reduce((n, c) => n + quantity(c.resources.requests[key]), 0);

test("under fixed capacity, a parallel run larger than a node runs capped to it, and the environment keeps its fixed slots", async () => {
  const d = await connectDb(":memory:");
  await watchRepoOwners(d);
  await d.script("INSERT INTO tracked_repos (name, pipeline) VALUES ('app', 1)");
  await putRepos(d, { name: "app", visibility: "public" });
  await createEnv(d, { id: "fixed", label: "Fixed", kind: "kubernetes", slots: 2, settings: { capacity: "fixed", image: "autocraft:test", toolchainImages: { "rust-stable": "rust-stable:test" } } }, "op");
  const k = new FakeKube();
  k.nodes = [sizedNode(6, 6)];
  const run = () => launcherPass({ db: d, api: k, capacity: k, defaultImage: null, log: () => {}, now: () => clock }, new LauncherState());
  const id = await createTask(d, { step: "verify", repo: "app", headSha: SHA, requires: { os: "linux", toolchains: ["rust-stable"] }, plan: [parallelStep("a"), parallelStep("b"), parallelStep("c")] });
  await run();
  k.end(k.only(id));
  await run();
  k.end(k.only(id), { source: { exitCode: 0, message: SOURCE_OK } });
  await run();
  const steps = k.only(id);
  assert.equal(steps.spec.containers.length, 3);
  assert.ok(summed(steps, "cpu") <= 6 && summed(steps, "memory") <= quantity("6Gi"), "together they fit the node");
  const slots = (await d.get(d.k.selectFrom("build_envs").select("reported_slots").where("id", "=", "fixed")))!.reported_slots;
  assert.equal(slots, 2, "the slots stay the fixed ones");
  await d.close();
});

test("when the capacity reads fail after a good one, a parallel run is capped to the last good read and the health says so", async () => {
  kube.nodes = [sizedNode(6, 6)];
  const health = async () => JSON.parse((await db.get(db.k.selectFrom("build_envs").select("health").where("id", "=", "pods")))!.health ?? "null") as { text: string } | null;
  // A queued task makes the pass read the nodes and the quota.
  const first = await simple();
  await capacityPass();
  await db.run(db.k.updateTable("build_tasks").set({ state: "cancelled" }).where("id", "=", first));
  await capacityPass();
  kube.forbidden = true;
  try {
    const id = await createTask(db, { step: "verify", repo: "open-app", headSha: SHA, requires: { os: "linux", toolchains: ["rust-stable"] }, plan: [parallelStep("a"), parallelStep("b"), parallelStep("c")] });
    await capacityPass();
    assert.equal((await queued(id)).state, "running", "the environment runs its fixed slots");
    kube.end(kube.only(id));
    await capacityPass();
    kube.end(kube.only(id), { source: { exitCode: 0, message: SOURCE_OK } });
    await capacityPass();
    const steps = kube.only(id);
    assert.equal(steps.spec.containers.length, 3);
    assert.ok(summed(steps, "cpu") <= 6 && summed(steps, "memory") <= quantity("6Gi"), "together they fit the node of the last good read");
    const said = (await health())?.text ?? "";
    assert.match(said, /could not be read.*capped to the nodes and quota read/);
    // A pass that sizes no run, with a line of its own about the waiting pod: the warning stays first, its text unchanged.
    clock += 6 * 60_000;
    await capacityPass();
    assert.equal((await health())?.text, said);
    await db.run(db.k.updateTable("build_tasks").set({ state: "cancelled" }).where("id", "=", id));
  } finally {
    kube.forbidden = false;
  }
  await capacityPass();
  assert.equal(kube.pods.size, 0);
  assert.doesNotMatch((await health())?.text ?? "", /could not be read/, "a good read ends the warning");
  kube.nodes = [];
});

test("a memory-short pinned parallel stage runs again with less shared memory, then ends as too large when no node can hold its steps one at a time", async () => {
  kube.nodes = [sizedNode(6, 6)];
  const id = await createTask(db, { step: "verify", repo: "open-app", headSha: SHA, requires: { os: "linux", toolchains: ["rust-stable"] }, plan: [parallelStep("a"), parallelStep("b"), parallelStep("c")] });
  await capacityPass();
  kube.end(kube.only(id));
  await capacityPass();
  kube.end(kube.only(id), { source: { exitCode: 0, message: SOURCE_OK } });
  await capacityPass();
  const reserved = async () => (await db.get(db.k.selectFrom("build_pod_runs").select("reserved_mem_bytes").where("task_id", "=", id)))!.reserved_mem_bytes!;
  const step = kube.only(id);
  const before = { memory: summed(step, "memory"), reserved: await reserved() };
  step.status = structuredClone(SHORT_MEMORY);
  clock += 6 * 60_000;
  await capacityPass();
  const again = kube.only(id);
  assert.notEqual(again.metadata.name, step.metadata.name);
  assert.equal(again.metadata.labels!["craft.build/stage"], step.metadata.labels!["craft.build/stage"], "the same stage, not a restart");
  assert.ok(summed(again, "memory") < before.memory, "its steps request less memory together");
  const now = await reserved();
  assert.ok(now < before.reserved, "the run's reservation is lowered");
  assert.ok(now >= quantity(DEFAULT_SETTINGS.memoryRequest), "but not below what one step needs");
  const log = (await db.all(db.k.selectFrom("build_task_logs").select("chunk").where("task_id", "=", id))).map((r) => String(r.chunk)).join("");
  assert.match(log, /less memory/);

  kube.nodes = [sizedNode(6, 3)];
  again.status = structuredClone(SHORT_MEMORY);
  clock += 6 * 60_000;
  await capacityPass();
  const t = (await getTask(db, id))!;
  assert.equal(t.state, "failed");
  assert.match(t.summary ?? "", /more than any build node offers/);
  assert.equal(kube.pods.size, 0);
  kube.nodes = [];
});

test("a memory-short pinned stage whose steps fit a node only without the in-memory warm copy restarts rather than failing as too large", async () => {
  const d = await connectDb(":memory:");
  await watchRepoOwners(d);
  await d.script("INSERT INTO tracked_repos (name, pipeline) VALUES ('app', 1)");
  await putRepos(d, { name: "app", visibility: "public" });
  await createEnv(d, { id: "fixed", label: "Fixed", kind: "kubernetes", slots: 2, settings: { capacity: "fixed", image: "autocraft:test", toolchainImages: { "rust-stable": "rust-stable:test" } } }, "op");
  await setWarmTarget(d, "app", "tmpfs", "op");
  await recordWarmBytes(d, warmKeyOf("app"), 2e9);
  const k = new FakeKube();
  // Room for a step's 4Gi, not for that and the copy.
  k.nodes = [sizedNode(6, 5)];
  const state = new LauncherState();
  const run = () => launcherPass({ db: d, api: k, capacity: k, defaultImage: null, log: () => {}, now: () => clock }, state);
  const id = await createTask(d, { step: "verify", repo: "app", headSha: SHA, requires: { os: "linux", toolchains: ["rust-stable"] }, plan: [{ name: "t", cmd: ["true"], network: "none", timeoutSec: 600 }] });
  await run();
  k.end(k.only(id));
  await run();
  k.end(k.only(id), { source: { exitCode: 0, message: SOURCE_OK } });
  await run();
  k.only(id).status = structuredClone(SHORT_MEMORY);
  clock += 6 * 60_000;
  await run();
  assert.equal((await getTask(d, id))!.state, "running");
  const log = (await d.all(d.k.selectFrom("build_task_logs").select("chunk").where("task_id", "=", id))).map((r) => String(r.chunk)).join("");
  assert.match(log, /Restarted on another node/);
  await d.close();
});

test("under cluster capacity, a step whose request is above a node's room or the quota's hard requests.cpu runs with its request capped to them", async () => {
  // A test step sized from the CPU request, with no history, asks for more than the environment's cpuRequest.
  // With a Postgres sidecar, the sidecar runs beside the step within the same reservation.
  const cpuRequest = quantity(DEFAULT_SETTINGS.cpuRequest);
  const runCapped = async (room: number, postgres: boolean) => {
    const requires = { os: "linux" as const, toolchains: ["rust-stable"], ...(postgres ? { services: ["postgres"] } : {}) };
    const id = await createTask(db, { step: "verify", repo: "open-app", headSha: SHA, requires, plan: [{ name: "test", cmd: ["true"], network: "none", timeoutSec: 60, cpuFromRequest: true, ...(postgres ? { postgres: true } : {}) }] });
    await capacityPass();
    assert.equal((await queued(id)).state, "running", "it fits at the environment's cpuRequest, so it is not too large");
    kube.end(kube.only(id));
    await capacityPass();
    kube.end(kube.only(id), { source: { exitCode: 0, message: SOURCE_OK } });
    await capacityPass();
    const spec = kube.only(id).spec as { containers: { name: string; resources: { requests: { cpu: string } } }[]; initContainers?: { restartPolicy?: string; resources: { requests: { cpu: string } } }[] };
    const step = spec.containers.find((c) => c.name.startsWith("step-"))!;
    const want = quantity(step.resources.requests.cpu);
    assert.ok(want <= room, "the step container's request fits the room");
    assert.ok(want > cpuRequest, "and keeps what the room holds above the cpuRequest");
    const running = [...spec.containers, ...(spec.initContainers ?? []).filter((c) => c.restartPolicy === "Always")];
    assert.equal(running.length, postgres ? 2 : 1, postgres ? "the sidecar runs beside the step" : "the step runs alone");
    assert.ok(running.reduce((n, c) => n + quantity(c.resources.requests.cpu), 0) <= room, "the pod's running containers fit it too");
    await db.run(db.k.updateTable("build_tasks").set({ state: "cancelled" }).where("id", "=", id));
    for (let i = 0; i < 3 && kube.pods.size; i++) await capacityPass();
    assert.equal(kube.pods.size, 0);
  };
  await updateEnv(db, "pods", { settings: { postgresImage: "postgres:18@sha256:" + "0".repeat(64) } }, "op");
  for (const postgres of [false, true]) {
    const nodeRoom = 6;
    kube.nodes = [node("node-a", String(nodeRoom))];
    await runCapped(nodeRoom, postgres);

    const quotaCpu = 5;
    kube.nodes = [node("node-a", "64")];
    kube.quotas = [{ metadata: { name: "q" }, status: { hard: { "requests.cpu": String(quotaCpu) }, used: { "requests.cpu": "0" } } }];
    await runCapped(quotaCpu, postgres);
    kube.quotas = [];
  }
  await updateEnv(db, "pods", { settings: { postgresImage: null } }, "op");
  kube.nodes = [];
});

test("a task whose pod disappears is requeued once, then failed", async () => {
  const id = await createTask(db, { step: "verify", repo: "open-app", headSha: SHA, requires: { os: "linux", toolchains: ["rust-stable"] }, plan: [{ name: "t", cmd: ["true"], network: "none", timeoutSec: 60 }] });
  await pass();
  kube.pods.delete(kube.only(id).metadata.name);
  clock += 60_000;
  await pass();
  // Requeued, and claimed again in the same pass.
  assert.equal((await db.get(db.k.selectFrom("build_tasks").select("attempts").where("id", "=", id)))!.attempts, 2);
  kube.pods.delete(kube.only(id).metadata.name);
  clock += 60_000;
  await pass();
  const t = (await getTask(db, id))!;
  assert.equal(t.state, "failed");
  assert.match(t.summary ?? "", /disappeared/);
  assert.equal(kube.pods.size, 0);
  assert.equal(kube.pvcs.size, 0);
});

const queued = async (id: number) => (await db.get(db.k.selectFrom("build_tasks").select(["state", "attempts"]).where("id", "=", id)))!;
const runOf = async (id: number) => await db.get(db.k.selectFrom("build_pod_runs").select(["stage", "pod"]).where("task_id", "=", id));
const simple = async () => await createTask(db, { step: "verify", repo: "open-app", headSha: SHA, requires: { os: "linux", toolchains: ["rust-stable"] }, plan: [{ name: "t", cmd: ["true"], network: "none", timeoutSec: 60 }] });
const SOURCE_OK = JSON.stringify({ ok: true, env: {}, mounts: [], packages: [], checkouts: [] });

test("a failed artifact upload after passing steps loses the task instead of marking it done", async () => {
  const id = await createTask(db, {
    step: "verify", repo: "open-app", headSha: SHA, requires: { os: "linux", toolchains: ["rust-stable"] },
    plan: [{ name: "test", cmd: ["cargo", "test"], network: "none", timeoutSec: 600, artifacts: ["report.json"] }],
  });
  try {
    await pass();
    kube.end(kube.only(id));
    await pass();
    kube.end(kube.only(id), { source: { exitCode: 0, message: SOURCE_OK } });
    await pass();
    kube.end(kube.only(id));
    await pass();
    const upload = kube.only(id);
    assert.equal(upload.metadata.labels!["craft.build/network"], "api");
    kube.end(upload, { upload: { exitCode: 1 } });
    await pass();
    // Upload failure after passing steps loses the task: requeued and claimed again, never done.
    assert.equal((await getTask(db, id))!.state, "running");
    assert.equal((await queued(id)).attempts, 2);
  } finally {
    await db.run(db.k.updateTable("build_tasks").set({ state: "cancelled" }).where("id", "=", id));
    await pass();
  }
  assert.equal(kube.pods.size, 0);
  assert.equal(kube.pvcs.size, 0);
});

test("a failed artifact upload after a failed step keeps the step failure instead of losing the task", async () => {
  const id = await createTask(db, {
    step: "verify", repo: "open-app", headSha: SHA, requires: { os: "linux", toolchains: ["rust-stable"] },
    plan: [{ name: "test", cmd: ["cargo", "test"], network: "none", timeoutSec: 600, artifacts: ["report.json"] }],
  });
  await pass();
  kube.end(kube.only(id));
  await pass();
  kube.end(kube.only(id), { source: { exitCode: 0, message: SOURCE_OK } });
  await pass();
  kube.end(kube.only(id), { "step-0": { exitCode: 2 } });
  await pass();
  const upload = kube.only(id);
  kube.end(upload, { upload: { exitCode: 1 } });
  await pass();
  const t = (await getTask(db, id))!;
  assert.equal(t.state, "failed");
  assert.equal((await queued(id)).attempts, 1, "not requeued when a step already failed");
  assert.equal(t.results.length, 1);
  assert.equal(t.results[0]!.exitCode, 2);
  assert.match(t.summary ?? "", /test.*2/);
  assert.doesNotMatch(t.summary ?? "", /artifact upload failed/);
  const log = (await db.all(db.k.selectFrom("build_task_logs").select(["step", "chunk"]).where("task_id", "=", id).orderBy("seq")))
    .filter((r) => r.step === "artifacts").map((r) => r.chunk).join("");
  assert.match(log, /artifact upload failed/);
  assert.equal(kube.pods.size, 0);
  assert.equal(kube.pvcs.size, 0);
});

test("claims that cannot start go back to the queue without using an attempt", async () => {
  const a = await simple(), b = await simple();
  kube.refuse = (kind) => kind === "pvc";
  await pass();
  kube.refuse = null;
  for (const id of [a, b]) assert.deepEqual({ ...await queued(id) }, { state: "queued", attempts: 0 });
  assert.equal(await runOf(a) ?? await runOf(b), undefined);
  clock += 61_000;
  await pass();
  assert.equal((await queued(a)).state, "running");
  assert.equal((await queued(b)).state, "running");
  await db.run(db.k.updateTable("build_tasks").set({ state: "cancelled" }).where("id", "in", [a, b]));
  await pass();
  assert.equal(kube.pods.size, 0);
});

test("a build pod whose claim times out on volume binding leaves the task waiting, with its attempt count unchanged, and re-runs it once the claim binds", async () => {
  const id = await simple();
  await pass();
  const pod = kube.only(id);
  const claim = [...kube.pvcs.values()].find((v) => v.metadata.labels?.["craft.build/task"] === String(id))!;
  const attempts = (await queued(id)).attempts;
  pod.status = { phase: "Pending", conditions: [{ type: "PodScheduled", status: "False", reason: "SchedulerError", message: 'running PreBind plugin "VolumeBinding": binding volumes: context deadline exceeded' }] };
  claim.metadata.annotations = { "volume.kubernetes.io/storage-provisioner": "rancher.io/local-path" };
  claim.metadata.creationTimestamp = new Date(clock).toISOString();
  claim.status = { phase: "Pending" };
  clock += PENDING_LIMIT_MS + 60_000;
  await pass();
  assert.equal(kube.only(id).metadata.name, pod.metadata.name, "the pod keeps waiting for its volume");
  assert.deepEqual({ ...await queued(id) }, { state: "running", attempts });
  const other = await simple();
  await pass();
  assert.equal((await queued(other)).state, "queued", "no new task is claimed while the provisioner creates no volumes");
  const volumes = async () => (await computeChecks(db, clock)).find((c) => c.id === "build-volumes")!;
  const stalled = await volumes();
  assert.equal(stalled.state, "fail");
  assert.match(stalled.text, /rancher\.io\/local-path/);

  claim.status = { phase: "Bound" };
  pod.status = { phase: "Running" };
  for (let i = 0; i < 5 && (await queued(id)).state !== "done"; i++) {
    kube.end(kube.only(id), { source: { exitCode: 0, message: SOURCE_OK } });
    await pass();
  }
  assert.deepEqual({ ...await queued(id) }, { state: "done", attempts });
  assert.equal((await volumes()).state, "ok");
  await db.run(db.k.updateTable("build_tasks").set({ state: "cancelled" }).where("id", "=", other));
  await pass();
  assert.equal(kube.pods.size, 0);
});

test("a stage's pod that cannot be created is retried, not given up at once", async () => {
  const id = await simple();
  await pass();
  kube.end(kube.only(id));
  kube.refuse = (kind, labels) => kind === "pod" && labels["craft.build/stage"] === "1";
  await pass();
  kube.refuse = null;
  assert.equal((await queued(id)).state, "running");
  assert.deepEqual({ ...await runOf(id) }, { stage: 1, pod: null });
  await pass();
  assert.equal(kube.pods.size, 0, "waits for the backoff");
  clock += 20_000;
  await pass();
  assert.equal(kube.only(id).metadata.labels!["craft.build/stage"], "1");
  kube.end(kube.only(id), { source: { exitCode: 0, message: SOURCE_OK } });
  await pass();
  kube.end(kube.only(id));
  await pass();
  assert.equal((await queued(id)).state, "done");
});

test("a pod on a lost node loses its task", async () => {
  const id = await simple();
  await pass();
  const first = kube.only(id);
  first.status = { phase: "Running" };
  first.metadata.deletionTimestamp = new Date(clock - 6 * 60_000).toISOString();
  await pass();
  assert.equal((await queued(id)).attempts, 2, "requeued and claimed again");
  const second = kube.only(id);
  assert.notEqual(second.metadata.name, first.metadata.name);
  second.status = { phase: "Unknown" };
  await pass();
  assert.equal((await queued(id)).state, "running");
  clock += 6 * 60_000;
  await pass();
  const t = (await getTask(db, id))!;
  assert.equal(t.state, "failed");
  assert.match(t.summary ?? "", /stopped reporting/);
  assert.equal(kube.pods.size, 0);
});

test("a pod on a lost node loses its task while another environment's pass runs beside it", async () => {
  const d = await connectDb(":memory:");
  await watchRepoOwners(d);
  await d.script("INSERT INTO tracked_repos (name, pipeline) VALUES ('app', 1)");
  await putRepos(d, { name: "app", visibility: "public" });
  for (const id of ["pods-a", "pods-b"]) await createEnv(d, { id, label: id, kind: "kubernetes", slots: 2, settings: { image: "autocraft:test", toolchainImages: { "rust-stable": "rust-stable:test" } } }, "op");
  const k = new FakeKube(), st = new LauncherState();
  const run = () => launcherPass({ db: d, api: k, defaultImage: null, log: () => {}, now: () => clock }, st);
  const id = await createTask(d, { step: "verify", repo: "app", headSha: SHA, requires: { os: "linux", toolchains: ["rust-stable"] }, plan: [{ name: "t", cmd: ["true"], network: "none", timeoutSec: 60 }] });
  await run();
  const attempts = async () => (await d.get(d.k.selectFrom("build_tasks").select("attempts").where("id", "=", id)))!.attempts;
  const first = k.only(id);
  first.status = { phase: "Unknown" };
  await run();
  assert.equal((await getTask(d, id))!.state, "running");
  clock += 6 * 60_000;
  await run();
  assert.ok(!k.pods.has(first.metadata.name), "the other environment's pass does not restart the pod's timer");
  assert.equal(await attempts(), 2, "requeued and claimed again");
  const second = k.only(id);
  second.status = { phase: "Unknown" };
  await run();
  clock += 6 * 60_000;
  await run();
  const t = (await getTask(d, id))!;
  assert.equal(t.state, "failed");
  assert.match(t.summary ?? "", /stopped reporting/);
  assert.equal(k.pods.size, 0);
  await d.close();
});

const capacityPass = () => launcherPass({ db, api: kube, capacity: kube, defaultImage: null, log: () => {}, now: () => clock }, state);
const node = (name: string, cpu: string) => ({ metadata: { name, labels: { "kubernetes.io/arch": "amd64" } }, status: { conditions: [{ type: "Ready", status: "True" }], allocatable: { cpu, memory: "64Gi" } } });
const UNSCHEDULABLE = { phase: "Pending" as const, conditions: [{ type: "PodScheduled", status: "False", reason: "Unschedulable", message: "0/1 nodes are available: 1 Insufficient cpu." }] };
const SHORT_MEMORY = { phase: "Pending" as const, conditions: [{ type: "PodScheduled", status: "False", reason: "Unschedulable", message: "0/1 nodes are available: 1 Insufficient memory." }] };

test("under cluster capacity, claims take the tasks that fit and stop while one of our pods is unschedulable", async () => {
  kube.nodes = [node("node-a", "6")];
  const a = await simple(), b = await simple();
  await capacityPass();
  assert.equal((await queued(a)).state, "running");
  assert.equal((await queued(b)).state, "queued", "the node has no room left for a second step pod");
  const first = kube.only(a);
  const prefs = first.spec.affinity.nodeAffinity.preferredDuringSchedulingIgnoredDuringExecution;
  assert.deepEqual(prefs[0].preference.matchExpressions[0].values, ["node-a"]);
  assert.deepEqual(prefs.slice(1), [PREFER_WORKERS], "a chosen node is a preference next to the worker preference");
  const slots = async () => (await db.get(db.k.selectFrom("build_envs").select("reported_slots").where("id", "=", "pods")))!.reported_slots;
  assert.equal(await slots(), 1);

  kube.nodes = [node("node-a", "64")];
  first.status = structuredClone(UNSCHEDULABLE);
  await capacityPass();
  assert.equal((await queued(b)).state, "queued", "the scheduler found no room for our pod: nothing new is claimed");
  first.status = { phase: "Running" };
  await capacityPass();
  assert.equal((await queued(b)).state, "running");
  assert.equal(await slots(), 2, "with room to spare the environment offers its slots, the ceiling");

  await db.run(db.k.updateTable("build_tasks").set({ state: "cancelled" }).where("id", "in", [a, b]));
  await capacityPass();
  assert.equal(kube.pods.size, 0);
  kube.nodes = [];
});

test("under cluster capacity, a small task backfills behind a head that does not fit; once the head has waited, its room is held until it starts", async () => {
  kube.nodes = [node("node-a", "10")];
  const reserveMinutes = 30;
  await writeSetting(db, "build_head_reserve_minutes", String(reserveMinutes));
  const health = async () => JSON.parse((await db.get(db.k.selectFrom("build_envs").select("health").where("id", "=", "pods")))!.health ?? "null") as { text: string } | null;
  const a = await simple();
  await capacityPass();
  assert.equal((await queued(a)).state, "running");
  // A test step sized from the CPU request asks for more than a default step: more than the room a's run leaves.
  const head = await createTask(db, { step: "verify", repo: "open-app", headSha: SHA, requires: { os: "linux", toolchains: ["rust-stable"] }, plan: [{ name: "test", cmd: ["true"], network: "none", timeoutSec: 60, cpuFromRequest: true }] });
  const small = await simple();
  const queuedAt = async (id: number, at: number) => await db.run(db.k.updateTable("build_tasks").set({ queued_at: new Date(at).toISOString() }).where("id", "=", id));
  await queuedAt(head, clock);
  await capacityPass();
  assert.equal((await queued(head)).state, "queued", "the head does not fit beside a's run");
  assert.equal((await queued(small)).state, "running", "a smaller task behind it takes the room that is free");
  assert.doesNotMatch((await health())?.text ?? "", /held/);

  // The head has waited past build_head_reserve_minutes; a's run ends, which leaves room for a small task but not for the head.
  await queuedAt(head, clock - (reserveMinutes + 1) * 60_000);
  const later = await simple();
  await db.run(db.k.updateTable("build_tasks").set({ state: "cancelled" }).where("id", "=", a));
  await capacityPass();
  assert.equal((await queued(head)).state, "queued");
  assert.equal((await queued(later)).state, "queued", "the room the head needs is held for it");
  assert.match((await health())?.text ?? "", /held for it/);

  await db.run(db.k.updateTable("build_tasks").set({ state: "cancelled" }).where("id", "=", small));
  await capacityPass();
  assert.equal((await queued(head)).state, "running", "the head starts as soon as its room frees");
  assert.equal((await queued(later)).state, "queued", "before the task queued after it");

  await db.run(db.k.updateTable("build_tasks").set({ state: "cancelled" }).where("id", "in", [head, later]));
  await capacityPass();
  assert.equal(kube.pods.size, 0);
  await deleteSetting(db, "build_head_reserve_minutes");
  kube.nodes = [];
});

test("under cluster capacity, a head that only a cordoned node could run holds no room: the health text does not say so and a small task is claimed", async () => {
  const cordoned = { ...node("node-big", "64"), spec: { unschedulable: true } };
  const small8 = { ...node("node-a", "6"), status: { conditions: [{ type: "Ready", status: "True" }], allocatable: { cpu: "6", memory: "8Gi" } } };
  kube.nodes = [small8, cordoned];
  await db.script("INSERT INTO tracked_repos (name, pipeline) VALUES ('big-app', 1)");
  await putRepos(db, { name: "big-app", visibility: "public" });
  await setBuildSize(db, "big-app", quantity("12Gi"), null, "op");
  const reserveMinutes = 30;
  await writeSetting(db, "build_head_reserve_minutes", String(reserveMinutes));
  const health = async () => JSON.parse((await db.get(db.k.selectFrom("build_envs").select("health").where("id", "=", "pods")))!.health ?? "null") as { text: string } | null;
  const a = await simple();
  await capacityPass();
  assert.equal((await queued(a)).state, "running");
  // With its step memory, even with its steps one at a time at the least a run reserves (CPU is capped to a node's room, memory
  // is not), the head asks for more than node-a holds even when empty; only the cordoned node could run it.
  const head = await createTask(db, { step: "verify", repo: "big-app", headSha: SHA, requires: { os: "linux", toolchains: ["rust-stable"] }, plan: [{ name: "t", cmd: ["true"], network: "none", timeoutSec: 60 }] });
  await db.run(db.k.updateTable("build_tasks").set({ queued_at: new Date(clock - (reserveMinutes + 1) * 60_000).toISOString() }).where("id", "=", head));
  await db.run(db.k.updateTable("build_tasks").set({ state: "cancelled" }).where("id", "=", a));
  const small = await simple();
  await capacityPass();
  assert.equal((await queued(head)).state, "queued", "the head does not fit on the ready node");
  assert.equal((await queued(small)).state, "running", "no room is held for it, so a small task takes the free room");
  assert.doesNotMatch((await health())?.text ?? "", /held/);

  await db.run(db.k.updateTable("build_tasks").set({ state: "cancelled" }).where("id", "in", [head, small]));
  await capacityPass();
  assert.equal(kube.pods.size, 0);
  await deleteSetting(db, "build_head_reserve_minutes");
  await clearBuildSize(db, "big-app", "op");
  kube.nodes = [];
});

test("under cluster capacity, a waited head's room is held from an environment processed before its own, which cannot run it", async () => {
  const d = await connectDb(":memory:");
  await watchRepoOwners(d);
  await d.script("INSERT INTO tracked_repos (name, pipeline) VALUES ('app', 1)");
  await putRepos(d, { name: "app", visibility: "public" });
  const reserveMinutes = 30;
  await writeSetting(d, "build_head_reserve_minutes", String(reserveMinutes));
  // Both share the default namespace and its nodes; only pods-b, whose pass comes second, has the head's second toolchain.
  await createEnv(d, { id: "pods-a", label: "pods-a", kind: "kubernetes", slots: 2, settings: { image: "autocraft:test", toolchainImages: { "rust-stable": "rust-stable:test", extra: "extra:test" } } }, "op");
  await createEnv(d, { id: "pods-b", label: "pods-b", kind: "kubernetes", slots: 2, settings: { image: "autocraft:test", toolchainImages: { "rust-stable": "rust-stable:test", "node-24": "node:test" } } }, "op");
  const k = new FakeKube(), st = new LauncherState();
  k.nodes = [node("node-a", "10")];
  const run = () => launcherPass({ db: d, api: k, capacity: k, defaultImage: null, log: () => {}, now: () => clock }, st);
  const task = (toolchains: string[], cpuFromRequest = false, priority = 0) => createTask(d, {
    step: "verify", repo: "app", headSha: SHA, priority, requires: { os: "linux", toolchains }, plan: [{ name: "test", cmd: ["true"], network: "none", timeoutSec: 60, cpuFromRequest }],
  });
  const stateOf = async (id: number) => (await d.get(d.k.selectFrom("build_tasks").select(["state", "env_id"]).where("id", "=", id)))!;
  const health = async (env: string) => JSON.parse((await d.get(d.k.selectFrom("build_envs").select("health").where("id", "=", env)))!.health ?? "null") as { text: string } | null;

  const a = await task(["rust-stable"]);
  await run();
  assert.equal((await stateOf(a)).state, "running");
  // The head asks for more than a's run leaves; the small task behind it fits beside a's run, not beside the head. Both have
  // waited past build_head_reserve_minutes.
  const head = await task(["rust-stable", "node-24"], true);
  const small = await task(["rust-stable"]);
  await d.run(d.k.updateTable("build_tasks").set({ queued_at: new Date(clock - (reserveMinutes + 1) * 60_000).toISOString() }).where("id", "in", [head, small]));
  await run();
  assert.equal((await stateOf(head)).state, "queued", "the head does not fit beside a's run");
  assert.equal((await stateOf(small)).state, "queued", "the environment processed first does not claim into the head's room");
  assert.match((await health("pods-b"))?.text ?? "", /held for it/);

  const urgent = await task(["extra"], false, 5);
  await run();
  assert.equal((await stateOf(urgent)).state, "running", "a task ahead of the head in claim order is not kept out by its hold, waited or not");

  await d.run(d.k.updateTable("build_tasks").set({ state: "cancelled" }).where("id", "in", [a, urgent]));
  await run();
  assert.deepEqual({ ...await stateOf(head) }, { state: "running", env_id: "pods-b" }, "the head starts as soon as its room frees, though the small task's hold came first");
  assert.equal((await stateOf(small)).state, "queued");

  await d.run(d.k.updateTable("build_tasks").set({ state: "cancelled" }).where("id", "in", [head, small]));
  await run();
  assert.equal(k.pods.size, 0);

  // The first task needs the room held for the head behind it; once it has it, the head's room is held again.
  const first = await task(["extra"]);
  const big = await task(["rust-stable", "node-24"], true);
  const later = await task(["rust-stable"]);
  await d.run(d.k.updateTable("build_tasks").set({ queued_at: new Date(clock - (reserveMinutes + 1) * 60_000).toISOString() }).where("id", "in", [first, big, later]));
  await run();
  assert.equal((await stateOf(first)).state, "running");
  assert.equal((await stateOf(big)).state, "queued");
  assert.equal((await stateOf(later)).state, "queued", "the first task's environment does not backfill into the head's room next");
  await d.close();
});

test("under cluster capacity, a node the build namespace's other pods fill is not picked; the run follows the node its task pod lands on", async () => {
  kube.nodes = [node("node-a", "16"), node("node-b", "8")];
  const workspace: Pod = {
    metadata: { name: "ws-1", labels: { "app.kubernetes.io/name": "autocraft-workspace" } },
    spec: { nodeName: "node-a", containers: [{ name: "ws", resources: { requests: { cpu: "14", memory: "1Gi" } } }] },
    status: { phase: "Running" },
  };
  kube.pods.set("ws-1", workspace);
  const id = await simple();
  await capacityPass();
  const first = kube.only(id);
  assert.deepEqual(first.spec.affinity.nodeAffinity.preferredDuringSchedulingIgnoredDuringExecution[0].preference.matchExpressions[0].values, ["node-b"], "the workspace's request leaves node-a less room than node-b");
  assert.equal(first.spec.affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution, undefined, "the scheduler may place the task pod elsewhere");

  first.spec.nodeName = "node-a";
  first.status = { phase: "Running" };
  await capacityPass();
  const reserved = await db.get(db.k.selectFrom("build_pod_runs").select("node").where("task_id", "=", id));
  assert.equal(reserved?.node, "node-a", "the reservation moves to the node the scheduler picked");
  kube.end(first);
  await capacityPass();
  const source = kube.only(id);
  assert.deepEqual(source.spec.affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms[0].matchExpressions[0].values, ["node-a"], "later stages follow the volume");

  await db.run(db.k.updateTable("build_tasks").set({ state: "cancelled" }).where("id", "=", id));
  await capacityPass();
  kube.pods.delete("ws-1");
  assert.equal(kube.pods.size, 0);
  kube.nodes = [];
});

test("a preempted step pod runs again on the same volume without using an attempt", async () => {
  const id = await simple();
  await pass();
  kube.end(kube.only(id));
  await pass();
  kube.end(kube.only(id), { source: { exitCode: 0, message: SOURCE_OK } });
  await pass();
  const step = kube.only(id);
  step.status = {
    phase: "Failed", conditions: [{ type: "DisruptionTarget", status: "True", reason: "PreemptionByScheduler", message: "preempted by a higher priority pod" }],
    initContainerStatuses: [{ name: "step-0", state: { terminated: { exitCode: 137, reason: "Error" } } }],
  };
  await pass();
  const again = kube.only(id);
  assert.notEqual(again.metadata.name, step.metadata.name);
  assert.equal(again.metadata.labels!["craft.build/stage"], step.metadata.labels!["craft.build/stage"]);
  assert.deepEqual(again.spec.volumes[0], step.spec.volumes[0], "the same volume");
  assert.deepEqual({ ...await queued(id) }, { state: "running", attempts: 1 });
  kube.end(again);
  await pass();
  assert.equal((await queued(id)).state, "done");
});

test("a task pod recreated after a disruption stays on its volume's node; an eviction for the pod's own size limit is the step's failure", async () => {
  const id = await simple();
  await pass();
  const first = kube.only(id);
  first.status = { phase: "Failed", conditions: [{ type: "DisruptionTarget", status: "True", reason: "TerminationByKubelet" }] };
  await pass();
  const again = kube.only(id);
  assert.notEqual(again.metadata.name, first.metadata.name);
  again.status = structuredClone(UNSCHEDULABLE);
  clock += 20 * 60_000;
  await pass();
  assert.equal(kube.only(id).metadata.name, again.metadata.name, "its volume is bound: it waits for room instead of moving");
  assert.equal((await queued(id)).state, "running");
  kube.end(again);
  await pass();
  kube.end(kube.only(id), { source: { exitCode: 0, message: SOURCE_OK } });
  await pass();
  const step = kube.only(id);
  step.status = {
    phase: "Failed", reason: "Evicted", message: "Usage of EmptyDir volume \"tmp\" exceeds the limit \"16Gi\".",
    initContainerStatuses: [{ name: "step-0", state: { terminated: { exitCode: 137, reason: "Error" } } }],
  };
  await pass();
  const t = (await getTask(db, id))!;
  assert.equal(t.state, "failed");
  assert.equal((await queued(id)).attempts, 1);
  assert.match(t.summary ?? "", /exceeds the limit/);
});

test("a step pod its volume's node has no room for starts the task again from its first pod on a new volume; a first pod waits", async () => {
  const id = await simple();
  await pass();
  kube.end(kube.only(id));
  await pass();
  kube.end(kube.only(id), { source: { exitCode: 0, message: SOURCE_OK } });
  await pass();
  const step = kube.only(id);
  const volume = step.spec.volumes[0].persistentVolumeClaim.claimName;
  step.status = structuredClone(SHORT_MEMORY);
  clock += 6 * 60_000;
  await pass();
  const again = kube.only(id);
  assert.equal(again.metadata.labels!["craft.build/stage"], "0", "back to the task pod");
  assert.notEqual(again.spec.volumes[0].persistentVolumeClaim.claimName, volume, "on a new volume");
  assert.ok(!kube.pvcs.has(volume) && kube.pvcs.has(again.spec.volumes[0].persistentVolumeClaim.claimName));
  assert.deepEqual({ ...await queued(id) }, { state: "running", attempts: 1 }, "not a failed attempt");
  const log = (await db.all(db.k.selectFrom("build_task_logs").select("chunk").where("task_id", "=", id))).map((r) => String(r.chunk)).join("");
  assert.match(log, /Restarted on another node/);

  again.status = structuredClone(SHORT_MEMORY);
  clock += 6 * 60_000;
  await pass();
  assert.equal(kube.only(id).metadata.name, again.metadata.name, "a first pod can go to any node: it waits");
  await db.run(db.k.updateTable("build_tasks").set({ state: "cancelled" }).where("id", "=", id));
  await pass();
  assert.equal(kube.pods.size, 0);
});

test("a step pod short of CPU on its volume's node, with no restarts left, runs there again with a smaller CPU request", async () => {
  const id = await simple();
  await pass();
  kube.end(kube.only(id));
  await pass();
  kube.end(kube.only(id), { source: { exitCode: 0, message: SOURCE_OK } });
  await pass();
  await db.run(db.k.updateTable("build_pod_runs").set({ restarts: MAX_RESTARTS }).where("task_id", "=", id));
  const cpuOf = (p: KPod) => Math.max(...[...p.spec?.containers ?? [], ...p.spec?.initContainers ?? []].map((x) => quantity(x.resources?.requests?.cpu ?? "0") * 1000));
  const step = kube.only(id);
  const before = cpuOf(step);
  const affinity = JSON.stringify(step.spec?.affinity);
  const reserved = async () => (await db.all(db.k.selectFrom("build_pod_runs").select("reserved_cpu_m").where("task_id", "=", id)))[0]!.reserved_cpu_m!;
  step.status = structuredClone(UNSCHEDULABLE);
  clock += 6 * 60_000;
  await pass();
  const again = kube.only(id);
  assert.notEqual(again.metadata.name, step.metadata.name);
  assert.equal(again.metadata.labels!["craft.build/stage"], step.metadata.labels!["craft.build/stage"], "the same stage, not a restart");
  assert.equal(JSON.stringify(again.spec?.affinity), affinity, "pinned the same way");
  assert.ok(cpuOf(again) < before && cpuOf(again) >= 1000);
  assert.ok(await reserved() <= cpuOf(again) + 1);
  const log = (await db.all(db.k.selectFrom("build_task_logs").select("chunk").where("task_id", "=", id))).map((r) => String(r.chunk)).join("");
  assert.match(log, /smaller CPU request/);
});

test("a pod whose sidecar or overhead keeps it above a shrunk request is not made again and again", async () => {
  const id = await simple();
  await pass();
  kube.end(kube.only(id));
  await pass();
  kube.end(kube.only(id), { source: { exitCode: 0, message: SOURCE_OK } });
  await pass();
  await db.run(db.k.updateTable("build_pod_runs").set({ restarts: MAX_RESTARTS }).where("task_id", "=", id));
  /** The step pod after a wait for CPU, with an overhead as a RuntimeClass would add. */
  const stuck = async () => {
    const p = kube.only(id);
    p.spec.overhead = { cpu: "1" };
    p.status = structuredClone(UNSCHEDULABLE);
    clock += 6 * 60_000;
    await pass();
    return { before: p.metadata.name, after: kube.only(id).metadata.name };
  };
  let seen = await stuck();
  // Each shrink lowers the reservation, so after a few of them the pod stays and waits.
  for (let i = 0; i < 5 && seen.after !== seen.before; i++) seen = await stuck();
  assert.equal(seen.after, seen.before);
  await db.run(db.k.updateTable("build_tasks").set({ state: "cancelled" }).where("id", "=", id));
  await pass();
});

test("a pinned step pod's wait for room does not use the task's deadline; a wait as long as the deadline ends the task", async () => {
  const id = await simple();
  await pass();
  kube.end(kube.only(id));
  await pass();
  kube.end(kube.only(id), { source: { exitCode: 0, message: SOURCE_OK } });
  await pass();
  // Its earlier stages ran for 2 hours.
  await db.run(db.k.updateTable("build_pod_runs").set({ restarts: MAX_RESTARTS, started_at: new Date(clock - 2 * 3600_000).toISOString() }).where("task_id", "=", id));
  const step = kube.only(id);
  step.status = structuredClone(SHORT_MEMORY);
  await pass();
  clock += 90 * 60_000;
  await pass();
  assert.equal((await queued(id)).state, "running", "past the deadline from its start, but most of that time it waited for room");
  assert.equal(kube.only(id).metadata.name, step.metadata.name);
  clock += 2 * 3600_000;
  await pass();
  assert.equal((await queued(id)).state, "failed");
});

test("with a compile cache, offline build steps read it at the CI runners' paths; fetch and bare steps never reach it", () => {
  const s = { ...DEFAULT_SETTINGS, sccacheUrl: "http://cache.test:8080" };
  const plan = [
    { name: "fetch deps", cmd: ["cargo", "fetch"], network: "fetch" as const, timeoutSec: 600 },
    { name: "build", cmd: ["cargo", "build"], network: "none" as const, timeoutSec: 600 },
    { name: "format", cmd: ["cargo", "fmt"], network: "none" as const, timeoutSec: 600, bare: true },
  ];
  const gate: Prepared = { env: { CARGO_PROFILE_DEV_DEBUG: "0" }, mounts: [], packages: [], checkouts: [], cacheVersion: "v2" };
  const [fetchGroup, offlineGroup] = groupsOf(plan);
  const podOf = (group: typeof fetchGroup, prepared: Prepared) =>
    stepPod({ s, envId: "pods", taskId: 1, stage: 2, name: "p", pvc: "v", deadlineSec: 600 }, "rust-stable:test", "autocraft:test", plan, group!, prepared, false, "open-app") as unknown as Pod;
  const steps = (p: Pod): Record<string, any> => Object.fromEntries([...p.spec.initContainers, ...p.spec.containers].map((c: { name: string }) => [c.name, c]));

  assert.equal(podOf(fetchGroup, gate).metadata.labels!["craft.build/cache"], undefined);
  assert.equal(envOf(steps(podOf(fetchGroup, gate))["step-0"]).RUSTC_WRAPPER, undefined);

  const offline = podOf(offlineGroup, gate);
  assert.equal(offline.metadata.labels!["craft.build/cache"], "read");
  const build = steps(offline)["step-1"], env = envOf(build);
  assert.equal(env.SCCACHE_WEBDAV_RW_MODE, "READ_ONLY");
  assert.equal(env.CARGO_PROFILE_DEV_DEBUG, "0", "the gate's env reaches the cached step");
  assert.equal(env.CARGO_TARGET_DIR, undefined, "sccache keys on CARGO_* variables, and CI sets no target dir");
  assert.ok(build.workingDir.startsWith("/home/runner/_work/"), "the step works where CI checks the repo out");
  const target = build.volumeMounts.find((m: { subPath?: string }) => m.subPath === "target");
  assert.equal(target.mountPath, `${build.workingDir}/target`, "the build output is the checkout's default target dir");
  assert.equal(envOf(steps(offline)["step-2"]).SCCACHE_WEBDAV_ENDPOINT, undefined, "a bare step has no build dirs and no cache");

  assert.equal(podOf(offlineGroup, { ...gate, cacheVersion: null }).metadata.labels!["craft.build/cache"], undefined, "no CI gate, no cache");
});

test("a fetch pod before a warm offline pod copies only CARGO_HOME first; only that copy mounts the node's warm dir", () => {
  const plan = [
    { name: "fetch deps", cmd: ["cargo", "fetch"], network: "fetch" as const, timeoutSec: 600 },
    { name: "build", cmd: ["cargo", "build"], network: "none" as const, timeoutSec: 600 },
  ];
  const gate: Prepared = { env: {}, mounts: [], packages: [], checkouts: [], cacheVersion: "v2" };
  const [fetchGroup] = groupsOf(plan);
  const ctx = { s: DEFAULT_SETTINGS, envId: "pods", taskId: 1, stage: 2, name: "p", pvc: "v", deadlineSec: 600 };
  const use = { target: "pvc" as const, node: "node-1", key: "open-app-0123", commit: SHA, bytes: 1e9, sameLock: true };
  const podOf = (u?: typeof use) => stepPod(ctx, "rust-stable:test", "autocraft:test", plan, fetchGroup!, gate, false, "open-app", undefined, u) as unknown as Pod;
  const all = (p: Pod): Record<string, any>[] => [...(p.spec.initContainers ?? []), ...p.spec.containers];
  const seeded = podOf(use), plain = podOf();
  const warmMounts = all(seeded).filter((c) => (c.volumeMounts ?? []).some((m: { name: string }) => m.name === "warm-node")).map((c) => c.name);
  assert.deepEqual(warmMounts, ["warm-copy"]);
  const copy = all(seeded).find((c) => c.name === "warm-copy")!;
  assert.equal(envOf(copy).AUTOCRAFT_WARM_PART, "cargo");
  assert.equal(envOf(copy).AUTOCRAFT_WARM_SAME_LOCK, undefined, "the fetch adds what another Cargo.lock needs");
  assert.ok(!copy.volumeMounts.some((m: { mountPath: string }) => m.mountPath.endsWith("/target")), "the copy before the fetch has no target");
  const step = (p: Pod) => all(p).find((c) => c.name === "step-0")!;
  assert.deepEqual(step(seeded).env, step(plain).env);
  assert.deepEqual(step(seeded).volumeMounts, step(plain).volumeMounts);
  assert.equal(seeded.metadata.labels!["craft.build/network"], "fetch");
});

const WARM = parseSettings({
  namespace: "craft-warm", image: "autocraft:test", toolchainImages: { "rust-stable": "rust-stable:test" }, warmWriter: true, crateMirror: "10.43.250.25",
  sccacheUrl: "http://cache.test:8080", cacheWriteUrl: "http://cache.test:8081", writerSecret: "writer", signingSecret: "signing",
});

test("a warm producer's pods: the mirror for the fetch, then restore, build with cache writes and publish, each with only the secrets it needs", () => {
  const plan = warmPlan({ mirror: true });
  const gate: Prepared = { env: {}, mounts: [], packages: [], checkouts: [], cacheVersion: "v2", warmCommand: "cargo test --workspace --no-run --locked" };
  const [fetchGroup, buildGroup] = groupsOf(plan);
  const ctx = { s: WARM, envId: "warm", taskId: 1, stage: 2, name: "p", pvc: "v", deadlineSec: 600 };
  const all = (p: Pod): Record<string, any>[] => [...(p.spec.initContainers ?? []), ...p.spec.containers];
  const secretsOf = (c: Record<string, any>) => (c.env ?? []).filter((e: { valueFrom?: unknown }) => e.valueFrom).map((e: { valueFrom: { secretKeyRef: { name: string } } }) => e.valueFrom.secretKeyRef.name);
  const mounts = (c: Record<string, any>) => (c.volumeMounts as { name: string; mountPath: string }[]);

  const fetchPod = stepPod(ctx, "rust-stable:test", "autocraft:test", plan, fetchGroup!, gate, true, "open-app", { key: "k", gc: false }) as unknown as Pod;
  assert.equal(fetchPod.metadata.labels!["craft.build/network"], "mirror");
  assert.equal(fetchPod.metadata.labels!["craft.build/cache"], undefined, "the fetch pod writes no cache");
  assert.deepEqual(fetchPod.spec.hostAliases, [{ ip: "10.43.250.25", hostnames: ["index.crates.io", "static.crates.io", "github.com", "api.github.com"] }]);
  const fetchStep = fetchPod.spec.containers[0];
  assert.equal(envOf(fetchStep).CARGO_HTTP_CAINFO, "/etc/craft-mirror/ca.crt");
  assert.ok(mounts(fetchStep).some((m) => m.mountPath === "/etc/craft-mirror"));
  assert.ok(all(fetchPod).every((c) => !secretsOf(c).length), "no credentials while dependencies are fetched");

  const build = stepPod(ctx, "rust-stable:test", "autocraft:test", plan, buildGroup!, gate, false, "open-app", { key: "k", gc: true, bytes: 2 * 1024 ** 3 }) as unknown as Pod;
  assert.equal(build.metadata.labels!["craft.build/network"], "none");
  assert.equal(build.metadata.labels!["craft.build/cache"], "write");
  const names = all(build).map((c) => c.name);
  assert.ok(names.indexOf("warm-restore") < names.indexOf("step-1") && names.indexOf("step-1") < names.indexOf("step-2") && names.indexOf("step-2") < names.indexOf("warm-publish"), "restore, build, clippy, publish in that order");
  assert.equal(names.at(-1), "warm-gc");
  const byName = Object.fromEntries(all(build).map((c) => [c.name, c]));
  for (const c of all(build)) {
    assert.deepEqual(secretsOf(c).length > 0, ["step-1", "step-2", "warm-publish", "warm-gc"].includes(c.name), `writer credentials on ${c.name}`);
    assert.equal(mounts(c).some((m) => m.name === "warm-signing"), c.name === "warm-publish", `private signing key on ${c.name}`);
    assert.equal(mounts(c).some((m) => m.name === "warm-verify"), ["warm-restore", "warm-gc"].includes(c.name), `public key on ${c.name}`);
  }
  const step = byName["step-1"]!, clippy = byName["step-2"]!;
  for (const c of [step, clippy]) {
    const env = envOf(c);
    assert.equal(env.SCCACHE_WEBDAV_ENDPOINT, "http://cache.test:8081");
    assert.equal(env.SCCACHE_WEBDAV_RW_MODE, undefined);
    assert.equal(env.AUTOCRAFT_WARM_COMMAND, gate.warmCommand);
  }
  assert.deepEqual(envOf(clippy), envOf(step), "clippy runs with the build's env, or cargo would rebuild");
  const target = `${step.workingDir}/target`;
  for (const c of [step, clippy, byName["warm-restore"]!, byName["warm-publish"]!]) assert.ok(mounts(c).some((m) => m.name === "warm-target" && m.mountPath === target), `${c.name} sees the build's target dir`);
  assert.equal(build.spec.volumes.find((v: { name: string }) => v.name === "warm-target").emptyDir.medium, "Memory");
  assert.equal(envOf(byName["warm-publish"]!).AUTOCRAFT_WARM_TARGET, target, "published at the path the build used");
  const slug = envOf(byName["warm-publish"]!).AUTOCRAFT_WARM_REPO!;
  assert.match(slug, /^[\w.-]+\/open-app$/, "the publish gets the repo as owner/name although the task stores the bare name");
  const header = makeHeader({ key: "a".repeat(8), repo: slug, commit: "c".repeat(40), stored: 1, image: null, rustc: null, envHash: null, checkout: null, targetDir: target, cargoHome: "/cache/cargo" }, []);
  assert.equal(decodeManifest(encodeManifest({ header, entries: [] })).header.repo, slug, "the header is accepted when written and when read back");
});

test("a warm producer's memory limit grows with the expected warm bytes; a large or unknown version puts the target on the volume", () => {
  const plan = warmPlan({ mirror: true });
  const gate: Prepared = { env: {}, mounts: [], packages: [], checkouts: [], cacheVersion: "v2", warmCommand: null };
  const buildGroup = groupsOf(plan)[1]!;
  const ctx = { s: WARM, envId: "warm", taskId: 1, stage: 2, name: "p", pvc: "v", deadlineSec: 600 };
  const podOf = (bytes?: number) => stepPod(ctx, "rust-stable:test", "autocraft:test", plan, buildGroup, gate, false, "open-app", { key: "k", gc: false, ...(bytes !== undefined && { bytes }) }) as unknown as Pod;
  const memOf = (p: Pod) => Number((p.spec.containers.concat(p.spec.initContainers ?? []).find((c: Record<string, any>) => c.name === "step-1") as Record<string, any>).resources.limits.memory);
  const inMemory = (p: Pod) => p.spec.volumes.some((v: { name: string; emptyDir?: { medium?: string } }) => v.name === "warm-target" && v.emptyDir?.medium === "Memory");
  const GiB = 1024 ** 3;
  const small = podOf(2 * GiB), smaller = podOf(1 * GiB);
  assert.ok(inMemory(small));
  assert.ok(memOf(small) > memOf(smaller) && memOf(smaller) >= quantity(WARM.memoryLimit) + 1.2 * GiB, "the limit adds the warm bytes");
  for (const p of [podOf(), podOf(40 * GiB)]) {
    assert.ok(!inMemory(p), "no version known, or a large one: the target is on the volume");
    assert.equal(p.spec.containers.concat(p.spec.initContainers ?? []).find((c: Record<string, any>) => c.name === "step-1")!.resources.limits.memory, WARM.memoryLimit);
    assert.ok(!p.spec.volumes.some((v: { name: string }) => v.name === "warm-target"));
  }
});

test("a workspace is refused on a warm writer environment", async () => {
  const d = await connectDb(":memory:");
  await putRepos(d, { name: "app" });
  await createEnv(d, { id: "warm", label: "Warm", kind: "kubernetes", slots: 1, settings: WARM }, "op");
  await assert.rejects(createWorkspace(d, { repo: "app", baseSha: "a".repeat(40), envId: "warm", owner: null }), /warm writer/);
});

test("a finished warm build blocks a new one only when it was queued under the current producer revision", async () => {
  const d = await connectDb(":memory:");
  await d.script("INSERT INTO tracked_repos (name, pipeline) VALUES ('app', 1)");
  await putRepos(d, { name: "app", visibility: "public" });
  const at = "2026-01-01T00:00:00Z";
  await d.run(d.k.insertInto("main_ci").values({
    repo: "app", head_sha: "a".repeat(40), branch: "main", state: "green", failing: "[]", checks: "[]", committed_at: at, headline: null, first_seen_at: at, state_changed_at: at, updated_at: at,
  }));
  const first = await queueWarm(d, "app", WARM);
  assert.ok(first);
  await d.run(d.k.updateTable("build_tasks").set({ state: "done" }).where("id", "=", first));
  assert.equal(await queueWarm(d, "app", WARM), null, "a done build of the current revision blocks");
  for (const rev of [null, WARM_PRODUCER_REV - 1]) {
    await d.run(d.k.updateTable("build_tasks").set({ warm_rev: rev }).where("id", "=", first));
    const again = await queueWarm(d, "app", WARM);
    assert.ok(again, `a done build of revision ${rev} does not block`);
    await d.run(d.k.updateTable("build_tasks").set({ state: "cancelled" }).where("id", "=", again));
  }
  await d.run(d.k.updateTable("build_tasks").set({ warm_rev: WARM_PRODUCER_REV }).where("id", "=", first));
  assert.ok(await queueWarm(d, "app", WARM, true), "a forced rebuild queues anyway");
});

test("a failed warm build is retried under a new AutoCraft version, once per version", async () => {
  const d = await connectDb(":memory:");
  await d.script("INSERT INTO tracked_repos (name, pipeline) VALUES ('app', 1)");
  await putRepos(d, { name: "app", visibility: "public" });
  const at = "2026-01-01T00:00:00Z";
  await d.run(d.k.insertInto("main_ci").values({
    repo: "app", head_sha: "a".repeat(40), branch: "main", state: "green", failing: "[]", checks: "[]", committed_at: at, headline: null, first_seen_at: at, state_changed_at: at, updated_at: at,
  }));
  const saved = process.env.AUTOCRAFT_IMAGE;
  try {
    process.env.AUTOCRAFT_IMAGE = "autocraft@sha256:old";
    const first = await queueWarm(d, "app", WARM);
    assert.ok(first);
    await d.run(d.k.updateTable("build_tasks").set({ state: "failed" }).where("id", "=", first));
    assert.equal(await queueWarm(d, "app", WARM), null, "the same version does not retry its own failure");
    process.env.AUTOCRAFT_IMAGE = "autocraft@sha256:new";
    const second = await queueWarm(d, "app", WARM);
    assert.ok(second, "a new version retries");
    await d.run(d.k.updateTable("build_tasks").set({ state: "failed" }).where("id", "=", second));
    assert.equal(await queueWarm(d, "app", WARM), null, "one attempt per version");
    await d.run(d.k.updateTable("build_tasks").set({ state: "done" }).where("id", "=", second));
    process.env.AUTOCRAFT_IMAGE = "autocraft@sha256:newer";
    assert.equal(await queueWarm(d, "app", WARM), null, "a successful build blocks under any version");
  } finally {
    if (saved === undefined) delete process.env.AUTOCRAFT_IMAGE; else process.env.AUTOCRAFT_IMAGE = saved;
  }
});

test("a warm writer takes only warm builds, at the newest default-branch head; no other environment takes them", async () => {
  const d = await connectDb(":memory:");
  await d.script("INSERT INTO tracked_repos (name, pipeline) VALUES ('app', 1)");
  await putRepos(d, { name: "app", visibility: "public" });
  const pods = parseSettings({ toolchainImages: { "rust-stable": "rust-stable:test" } });
  await createEnv(d, { id: "pods", label: "Pods", kind: "kubernetes", slots: 4, settings: pods }, "op");
  await createEnv(d, { id: "warm", label: "Warm", kind: "kubernetes", slots: 4, settings: WARM }, "op");
  await kubeReport(d, "pods", kubeCapabilities(pods), 4, undefined, true);
  await kubeReport(d, "warm", kubeCapabilities(WARM), 4, undefined, true);
  const head = async (sha: string, at: string) => await d.run(d.k.insertInto("main_ci").values({
    repo: "app", head_sha: sha, branch: "main", state: "green", failing: "[]", checks: "[]", committed_at: at, headline: null, first_seen_at: at, state_changed_at: at, updated_at: at,
  }));
  await head("a".repeat(40), "2026-01-01T00:00:00Z");
  const pr = await createTask(d, { step: "verify", repo: "app", number: 1, headSha: "c".repeat(40), baseSha: "d".repeat(40), requires: { os: "linux", toolchains: ["rust-stable"] }, plan: warmPlan({ mirror: false }) });
  const warm = await queueWarm(d, "app", WARM);
  assert.ok(warm);
  assert.equal(await queueWarm(d, "app", WARM), null, "one queued warm build per repo");
  await head("e".repeat(40), "2026-01-01T01:00:00Z");

  const got = (await claim(d, "warm", 4)).tasks;
  assert.deepEqual(got.map((t) => t.id), [warm], "the warm writer takes no PR build");
  assert.equal(got[0]!.headSha, "e".repeat(40), "the warm build takes the newest head");
  assert.equal(got[0]!.plan[0]!.network, "mirror", "with a crate mirror the environment fetches through it");
  await d.run(d.k.updateTable("build_tasks").set({ state: "queued", env_id: null }).where("id", "=", warm));
  assert.deepEqual((await claim(d, "pods", 4)).tasks.map((t) => t.id), [pr], "a plain environment never takes a warm build");
  await d.close();
});

for (const quotaKey of ["requests.memory", "limits.memory"] as const) test(`under cluster capacity, a warm run's unused reservation is held in a quota on ${quotaKey}: a task that fits only in it is not claimed, and the run's last pod is created`, async () => {
  const d = await connectDb(":memory:");
  await d.script("INSERT INTO tracked_repos (name, pipeline) VALUES ('app', 1), ('lib', 1)");
  await putRepos(d, [{ name: "app", visibility: "public" }, { name: "lib", visibility: "public" }]);
  const at = "2026-01-01T00:00:00Z";
  await d.run(d.k.insertInto("main_ci").values({
    repo: "app", head_sha: "a".repeat(40), branch: "main", state: "green", failing: "[]", checks: "[]", committed_at: at, headline: null, first_seen_at: at, state_changed_at: at, updated_at: at,
  }));
  // Both environments build in the warm namespace under its one quota; the plain one's pods ask for, and are limited to, less memory than the warm target adds.
  const plain = parseSettings({ namespace: WARM.namespace, image: "autocraft:test", toolchainImages: { "rust-stable": "rust-stable:test" }, memoryRequest: "2Gi", memoryLimit: "4Gi" });
  await createEnv(d, { id: "plain", label: "Plain", kind: "kubernetes", slots: 2, settings: plain }, "op");
  await createEnv(d, { id: "warm", label: "Warm", kind: "kubernetes", slots: 2, settings: WARM }, "op");
  // A known version small enough for memory: the producer's last pod adds an in-memory warm target, which its fetch pod does not.
  await recordWarmBytes(d, warmKeyOf("app"), 8 * 1024 ** 3);
  const k = new FakeKube();
  k.quotaKey = quotaKey;
  k.nodes = [node("node-a", "64")];
  const st = new LauncherState();
  const run = () => launcherPass({ db: d, api: k, capacity: k, defaultImage: null, log: () => {}, now: () => clock }, st);
  const stateOf = async (id: number) => (await d.get(d.k.selectFrom("build_tasks").select("state").where("id", "=", id)))!.state;
  const onlyOf = (id: number) => [...k.pods.values()].filter((p) => p.metadata.labels?.["craft.build/task"] === String(id));
  try {
    const warm = (await queueWarm(d, "app", WARM))!;
    assert.ok(warm);
    await run();
    assert.equal(await stateOf(warm), "running");
    k.end(onlyOf(warm)[0]!);
    await run();
    k.end(onlyOf(warm)[0]!, { source: { exitCode: 0, message: SOURCE_OK } });
    await run();
    const fetchPod = onlyOf(warm)[0]!;
    assert.equal(fetchPod.metadata.labels!["craft.build/network"], "mirror");
    fetchPod.status = { phase: "Running" };

    const stored = (await d.get(d.k.selectFrom("build_pod_runs").select(["reserved_mem_bytes", "reserved_lim_mem_bytes", "reserved_lim_cpu_m"]).where("task_id", "=", warm)))!;
    const gap = Number(quotaKey === "limits.memory" ? stored.reserved_lim_mem_bytes : stored.reserved_mem_bytes) - k.quotaOf(fetchPod.spec);
    assert.ok(gap > 0, "the fetch pod is smaller than the run's reservation");
    assert.ok((quotaKey === "limits.memory" ? taskLimits(plain) : taskRequest(plain)).memBytes <= gap, "a plain task fits in the share the fetch pod leaves");
    // The quota has room beside the fetch pod only for the share the run's last pod needs.
    k.quotaMemory = k.quotaUsed() + gap;
    const other = await createTask(d, { step: "verify", repo: "lib", headSha: SHA, requires: { os: "linux", toolchains: ["rust-stable"] }, plan: [{ name: "t", cmd: ["true"], network: "none", timeoutSec: 60 }] });
    await run();
    assert.equal(await stateOf(other), "queued", "the share the warm run holds is not claimed");

    k.end(fetchPod);
    await run();
    assert.equal(await stateOf(other), "queued", "between its pods the run holds its whole reservation");
    const last = onlyOf(warm);
    assert.equal(last.length, 1);
    assert.equal(last[0]!.metadata.labels!["craft.build/network"], "none", "the run's last pod is created");
    assert.ok(podLimits(last[0]!.spec).limCpu <= Number(stored.reserved_lim_cpu_m), "its warm containers are within the run's reserved CPU limit");
    assert.equal(k.quotaRefusals, 0, "the quota refused no pod");

    // The plain environment's pass comes first: the warm run ends in the first pass, its share is free in the next.
    await d.run(d.k.updateTable("build_tasks").set({ state: "cancelled" }).where("id", "=", warm));
    await run();
    await run();
    assert.equal(await stateOf(other), "running", "once the warm run ends its share is claimed");
    assert.equal(k.quotaRefusals, 0);
  } finally {
    await d.close();
  }
});

test("under cluster capacity, a plain run reserves the CPU limit of its largest pod, below the environment's cpuLimit", async () => {
  const d = await connectDb(":memory:");
  await d.script("INSERT INTO tracked_repos (name, pipeline) VALUES ('lib', 1)");
  await putRepos(d, [{ name: "lib", visibility: "public" }]);
  const s = parseSettings({ image: "autocraft:test", toolchainImages: { "rust-stable": "rust-stable:test" } });
  await createEnv(d, { id: "plain", label: "Plain", kind: "kubernetes", slots: 1, settings: s }, "op");
  const k = new FakeKube();
  k.nodes = [node("node-a", "64")];
  const st = new LauncherState();
  const run = () => launcherPass({ db: d, api: k, capacity: k, defaultImage: null, log: () => {}, now: () => clock }, st);
  try {
    const id = await createTask(d, { step: "verify", repo: "lib", headSha: SHA, requires: { os: "linux", toolchains: ["rust-stable"] }, plan: [{ name: "t", cmd: ["true"], network: "none", timeoutSec: 60 }] });
    await run();
    const reserved = Number((await d.get(d.k.selectFrom("build_pod_runs").select("reserved_lim_cpu_m").where("task_id", "=", id)))!.reserved_lim_cpu_m);
    const limits: number[] = [];
    // The task, source and step pods, one after another.
    for (let stage = 0; stage < 3; stage++) {
      const pod = k.only(id);
      limits.push(podLimits(pod.spec).limCpu);
      k.end(pod, { source: { exitCode: 0, message: SOURCE_OK } });
      await run();
    }
    assert.equal(reserved, Math.max(...limits), "the run reserves what its largest pod is limited to");
    assert.ok(reserved < quantity(s.cpuLimit) * 1000);
  } finally {
    await d.close();
  }
});

test("while the cluster API is unreachable, a pod's wait for room ends: the outage counts against the deadline", async () => {
  const id = await simple();
  await pass();
  kube.end(kube.only(id));
  await pass();
  kube.end(kube.only(id), { source: { exitCode: 0, message: SOURCE_OK } });
  await pass();
  await db.run(db.k.updateTable("build_pod_runs").set({ restarts: MAX_RESTARTS, started_at: new Date(clock - 2 * 3600_000).toISOString() }).where("task_id", "=", id));
  kube.only(id).status = structuredClone(SHORT_MEMORY);
  await pass();
  kube.down = true;
  try {
    clock += 30 * 60_000;
    await pass();
    clock += 70 * 60_000;
    await pass();
    assert.equal(await runOf(id), undefined, "given up while the API is down");
    assert.equal((await queued(id)).state, "queued", "lost: requeued once");
  } finally {
    kube.down = false;
  }
});

test("an added repo's warm build is taken with its switch off; within the interval only a head whose Cargo.lock changed is", async () => {
  const d = await connectDb(":memory:");
  await d.script("INSERT INTO tracked_repos (name, pipeline) VALUES ('app', 0)");
  await putRepos(d, { name: "app", visibility: "public" });
  await createEnv(d, { id: "warm", label: "Warm", kind: "kubernetes", slots: 4, settings: WARM }, "op");
  await kubeReport(d, "warm", kubeCapabilities(WARM), 4, undefined, true);
  await changeWarmRepos(d, "add", "app", "op");
  const head = async (sha: string, at: string) => await d.run(d.k.insertInto("main_ci").values({
    repo: "app", head_sha: sha, branch: "main", state: "green", failing: "[]", checks: "[]", committed_at: at, headline: null, first_seen_at: at, state_changed_at: at, updated_at: at,
  }));
  const [a, b, c] = ["a", "b", "c"].map((x) => x.repeat(40));
  const lockOf: Record<string, string> = { [a]: "1", [b]: "1", [c]: "2" };
  const compare = async (_repo: string, from: string | null, to: string) => lockOf[from ?? ""] !== lockOf[to];
  await head(a, "2026-01-01T00:00:00Z");
  assert.equal(await warmPass(d, { compare }), 1);
  const first = (await claim(d, "warm", 4)).tasks;
  assert.deepEqual(first.map((t) => t.headSha), [a], "a switched-off repo's warm build is taken");
  await d.run(d.k.updateTable("build_tasks").set({ state: "done" }).where("id", "=", first[0]!.id));

  await head(b, "2026-01-01T01:00:00Z");
  assert.equal(await warmPass(d, { compare }), 1);
  assert.deepEqual((await claim(d, "warm", 4)).tasks, [], "the same Cargo.lock waits for the interval");
  await head(c, "2026-01-01T02:00:00Z");
  await warmPass(d, { compare });
  assert.deepEqual((await claim(d, "warm", 4)).tasks.map((t) => t.headSha), [c], "a changed Cargo.lock skips it");
  await d.close();
});

test("a running step's output reaches the task log while it runs, each line once across a runner restart and its end", async () => {
  const id = await simple();
  await pass();
  kube.end(kube.only(id));
  await pass();
  kube.end(kube.only(id), { source: { exitCode: 0, message: SOURCE_OK } });
  await pass();
  const pod = kube.only(id);
  const key = `${pod.metadata.name}/step-0`;
  const logOf = async () => (await db.all(db.k.selectFrom("build_task_logs").select(["step", "chunk"]).where("task_id", "=", id).orderBy("seq")))
    .filter((r) => r.step === "t").map((r) => r.chunk).join("");
  const running = () => {
    pod.status = { phase: "Pending", initContainerStatuses: [
      { name: "disk", state: { terminated: { exitCode: 0, startedAt: "2026-01-01T00:00:00Z", finishedAt: "2026-01-01T00:00:01Z" } } },
      { name: "step-0", state: { running: { startedAt: "2026-01-01T00:00:01Z" } } },
    ] };
  };
  running();
  // Lines that share a second, and two that share the exact time across a read's boundary.
  kube.logs.set(key, "2026-01-01T00:00:01.5Z one\n2026-01-01T00:00:02.000000001Z two\n2026-01-01T00:00:02.000000001Z three\n2026-01-01T00:00:02.9Z four (");
  await pass();
  assert.equal((await queued(id)).state, "running");
  assert.equal(await logOf(), "one\ntwo\nthree\n", "complete lines appear while the step runs");

  // The runner restarts: new launcher state, the same run row.
  kube.logs.set(key, `${kube.logs.get(key)}unfinished)\n2026-01-01T00:00:02.000000001Z five\n2026-01-01T00:00:03Z six\n`);
  await launcherPass({ db, api: kube, defaultImage: null, log: () => {}, now: () => clock }, new LauncherState());
  assert.equal(await logOf(), "one\ntwo\nthree\nfour (unfinished)\nfive\nsix\n");
  assert.ok(kube.logReads.at(-1)!.sinceTime, "a later read starts at a time, not from the start");

  kube.logs.set(key, `${kube.logs.get(key)}2026-01-01T00:00:03Z seven\n2026-01-01T00:00:04Z eight`);
  kube.end(pod);
  await launcherPass({ db, api: kube, defaultImage: null, log: () => {}, now: () => clock }, new LauncherState());
  assert.equal((await queued(id)).state, "done");
  assert.equal(await logOf(), "one\ntwo\nthree\nfour (unfinished)\nfive\nsix\nseven\neight", "each line once, the last one without its newline as written");
});

test("every pod of a task uses the AutoCraft image its first pod had, though a deploy moves the runner's image mid-task", async () => {
  const d = await connectDb(":memory:");
  await watchRepoOwners(d);
  await d.script("INSERT INTO tracked_repos (name, pipeline) VALUES ('app', 1)");
  await putRepos(d, { name: "app", visibility: "public" });
  await createEnv(d, { id: "pods", label: "Pods", kind: "kubernetes", slots: 2, settings: { capacity: "fixed", toolchainImages: { "rust-stable": "rust-stable:test" } } }, "op");
  const k = new FakeKube();
  let image = "autocraft@sha256:old";
  const run = () => launcherPass({ db: d, api: k, defaultImage: image, log: () => {}, now: () => clock }, new LauncherState());
  const plan = [{ name: "fetch deps", cmd: ["cargo", "fetch"], network: "fetch" as const, timeoutSec: 600 }, { name: "build", cmd: ["cargo", "build"], network: "none" as const, timeoutSec: 600 }];
  const id = await createTask(d, { step: "verify", repo: "app", headSha: SHA, requires: { os: "linux", toolchains: ["rust-stable"] }, plan });
  await run();
  const appImages = (p: Pod) => [...(p.spec.initContainers ?? []), ...p.spec.containers].filter((c: { image: string }) => c.image.startsWith("autocraft")).map((c: { image: string }) => c.image);
  assert.deepEqual(appImages(k.only(id)), ["autocraft@sha256:old"]);
  image = "autocraft@sha256:new";
  k.end(k.only(id));
  await run();
  assert.deepEqual(appImages(k.only(id)), ["autocraft@sha256:old"], "the source pod");
  k.end(k.only(id), { source: { exitCode: 0, message: JSON.stringify({ ok: true, env: {}, mounts: [], packages: [], checkouts: [] }) } });
  await run();
  k.end(k.only(id));
  await run();
  const offline = k.only(id);
  assert.equal(offline.metadata.labels!["craft.build/network"], "none");
  assert.deepEqual(appImages(offline), ["autocraft@sha256:old"], "the later step pod's own AutoCraft containers");
  const next = await createTask(d, { step: "verify", repo: "app", headSha: "c".repeat(40), requires: { os: "linux", toolchains: ["rust-stable"] }, plan });
  await run();
  assert.deepEqual(appImages(k.only(next)), ["autocraft@sha256:new"], "a task started after the deploy takes the new image");
  await d.close();
});

// ---- the source of a repo that is not public: AutoCraft's clone, never GitHub's anonymous download ----------------------------

const gitIn = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } }).trim();

/** A fetch for the pod phases that fails the test on any request to GitHub and passes the rest (the worker API) through. */
const noGithub = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = typeof input === "object" && "url" in input ? input.url : String(input);
  if (/(^|\.)github\.com$/.test(new URL(url).hostname)) assert.fail(`the source was read from GitHub: ${url}`);
  return await fetch(input, init);
}) as typeof fetch;

/** A database with `repos` tracked at their stored visibility, a Kubernetes environment and AutoCraft's clones under `fixups`. */
async function cloneSetup(name: string, repos: Record<string, string>) {
  const root = join(dir, name);
  const fixups = join(root, "fixups");
  mkdirSync(fixups, { recursive: true });
  const d = await connectDb(":memory:");
  await watchRepoOwners(d);
  for (const [repo, visibility] of Object.entries(repos)) {
    await d.script(`INSERT INTO tracked_repos (name, pipeline) VALUES ('${repo}', 1)`);
    await putRepos(d, { name: repo, visibility });
  }
  await createEnv(d, { id: "pods", label: "Pods", kind: "kubernetes", slots: 4, settings: { image: "autocraft:test", toolchainImages: { "rust-stable": "rust-stable:test" } } }, "op");
  const k = new FakeKube();
  const st = new LauncherState();
  const run = () => launcherPass({ db: d, api: k, defaultImage: null, log: () => {}, now: () => clock }, st);
  const task = async (repo: string, head: string) => await createTask(d, { step: "smoke-test", repo, headSha: head, requires: { os: "linux", toolchains: ["rust-stable"] }, plan: [{ name: "t", cmd: ["true"], network: "none", timeoutSec: 60 }] });
  const was = process.env.AUTOCRAFT_FIXUP_DIR;
  process.env.AUTOCRAFT_FIXUP_DIR = fixups;
  const close = async () => {
    if (was === undefined) delete process.env.AUTOCRAFT_FIXUP_DIR;
    else process.env.AUTOCRAFT_FIXUP_DIR = was;
    await d.close();
    await watchRepoOwners(db);
  };
  return { root, fixups, d, k, run, task, close };
}

/** The task and source phases of a task's pods on a scratch volume, as the task and source pods run them; the source pod's report. */
async function podPhases(root: string, key: string, url: string) {
  const work = join(root, "work");
  mkdirSync(work, { recursive: true });
  const message = join(root, "message");
  const env = { AUTOCRAFT_POD_WORK: work, AUTOCRAFT_POD_MESSAGE: message };
  assert.equal(await podPhase("task", { ...env, AUTOCRAFT_POD_KEY: key, AUTOCRAFT_WORKER_URL: url }, noGithub), 0, "the task pod reads its task");
  const rc = await podPhase("source", env, noGithub);
  return { work, rc, message: readFileSync(message, "utf8") };
}

test("a task of an internal repo gets its source from AutoCraft's clone, never from GitHub, and runs its first step", async () => {
  const s = await cloneSetup("clone-source", { inner: "internal" });
  try {
    // AutoCraft's clone holds the commit: a file in a subdirectory and a relative symlink to it.
    const src = join(s.root, "src");
    mkdirSync(join(src, "sub"), { recursive: true });
    gitIn(src, "init", "-q");
    writeFileSync(join(src, "sub", "a.txt"), "inside\n");
    symlinkSync("sub/a.txt", join(src, "link"));
    gitIn(src, "add", "-A");
    gitIn(src, "commit", "-qm", "c");
    const head = gitIn(src, "rev-parse", "HEAD");
    gitIn(s.root, "clone", "-q", "--bare", src, join(s.fixups, "inner"));

    const id = await s.task("inner", head);
    await s.run();
    const taskPod = s.k.only(id);
    const key = envOf(taskPod.spec.containers[0]).AUTOCRAFT_POD_KEY!;
    const never = async () => assert.fail("the clone has the commit: nothing is fetched");
    const w = await startWorkerServer({ db: s.d, listen: "127.0.0.1:0", repair: { fetch: never, commitFetch: never } });
    let phases;
    try {
      phases = await podPhases(s.root, key, w.url);
    } finally {
      await w.close();
    }
    assert.equal(phases.rc, 0, phases.message);
    assert.equal(readFileSync(join(phases.work, "src", "sub", "a.txt"), "utf8"), "inside\n", "the tree is unpacked at the volume's src, nothing stripped");
    assert.ok(lstatSync(join(phases.work, "src", "link")).isSymbolicLink());
    assert.deepEqual(readdirSync(phases.work).filter((f) => f.startsWith("source")), [], "the tar is gone once unpacked");

    s.k.end(taskPod);
    await s.run();
    const sourcePod = s.k.only(id);
    assert.equal(sourcePod.metadata.labels!["craft.build/stage"], "1");
    s.k.end(sourcePod, { source: { exitCode: phases.rc, message: phases.message } });
    await s.run();
    const step = s.k.only(id);
    assert.deepEqual(step.spec.containers.map((c: { name: string }) => c.name), ["step-0"], "the first step pod was created");
    assert.equal((await getTask(s.d, id))!.state, "running");
  } finally {
    await s.close();
  }
});

test("a private repo's commit that GitHub does not have ends the task as a source refusal of a missing commit", async () => {
  const s = await cloneSetup("clone-missing", { secret: "private" });
  try {
    const head = "d".repeat(40);
    const id = await s.task("secret", head);
    await s.run();
    const taskPod = s.k.only(id);
    const asked: string[] = [];
    const gone = async (_g: unknown, _repo: string, sha: string) => {
      asked.push(sha);
      throw new Error(`git fetch failed: fatal: remote error: upload-pack: not our ref ${sha}`);
    };
    const w = await startWorkerServer({ db: s.d, listen: "127.0.0.1:0", repair: { fetch: async () => assert.fail("no repair of a commit the clone lacks"), commitFetch: gone } });
    let phases;
    try {
      phases = await podPhases(s.root, envOf(taskPod.spec.containers[0]).AUTOCRAFT_POD_KEY!, w.url);
    } finally {
      await w.close();
    }
    assert.deepEqual(asked, [head], "the clone fetched the commit first");
    assert.equal(phases.rc, 1);
    s.k.end(taskPod);
    await s.run();
    s.k.end(s.k.only(id), { source: { exitCode: phases.rc, message: phases.message } });
    await s.run();
    const t = (await getTask(s.d, id))!;
    assert.equal(t.state, "failed");
    assert.deepEqual(t.results, []);
    const refusal = sourceRefusalOf(t);
    assert.ok(refusal?.missing, t.summary ?? "");
    assert.equal(s.k.pods.size, 0, "no step pod");
  } finally {
    await s.close();
  }
});

test("only a public repo's task downloads its source from GitHub; a pod key reads only its own task's clone source", async () => {
  const s = await cloneSetup("clone-which", { "open-lib": "public", inner: "internal", secret: "private" });
  try {
    const ids = { "open-lib": await s.task("open-lib", SHA), inner: await s.task("inner", SHA), secret: await s.task("secret", SHA) };
    await s.run();
    const w = await startWorkerServer({ db: s.d, listen: "127.0.0.1:0" });
    try {
      const keyOf = (id: number) => envOf(s.k.only(id).spec.containers[0]).AUTOCRAFT_POD_KEY!;
      const read = async (id: number, path: string) => await fetch(`${w.url}${path}`, { headers: { authorization: `Bearer ${keyOf(id)}` } });
      const taskOf = async (id: number) => (await (await read(id, "/worker/pod/task")).json()) as { source?: string; sourceUrl: string };
      const open = await taskOf(ids["open-lib"]);
      assert.equal(open.source, undefined);
      assert.match(open.sourceUrl, /^https:\/\/codeload\.github\.com\//);
      assert.equal((await taskOf(ids.inner)).source, "clone");
      assert.equal((await taskOf(ids.secret)).source, "clone");
      assert.equal((await read(ids.inner, `/worker/tasks/${ids.secret}/source`)).status, 403, "another task's source");
    } finally {
      await w.close();
    }
  } finally {
    await s.close();
  }
});

test("the worker preference joins a pod's anti-affinity and required node terms instead of replacing them", () => {
  const anti = { podAntiAffinity: { preferredDuringSchedulingIgnoredDuringExecution: [{ weight: 50 }] } };
  const a = preferWorkers(anti) as any;
  assert.deepEqual(a.podAntiAffinity, anti.podAntiAffinity);
  assert.deepEqual(a.nodeAffinity.preferredDuringSchedulingIgnoredDuringExecution, [PREFER_WORKERS]);
  const req = { nodeAffinity: { requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms: [] } } };
  const b = preferWorkers(req) as any;
  assert.equal(b.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution, req.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution);
  assert.equal(PREFER_WORKERS.preference.matchExpressions[0].operator, "DoesNotExist");
});
