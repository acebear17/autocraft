// A session's heavy shell command runs in a build pod of its own, not in the workspace pod: a fake Kubernetes API runs the
// real helper locally (deploy/container/ws, /work mapped to a scratch directory) for the workspace pod's execs, and runs the
// build pod's own command the same way once the pod "starts". The pod mounts the workspace's volume with the workspace's
// isolation and the repository's build size; while the node has no room the command waits and says so; its output and exit
// status come back as the tool result; the workspace pod is never resized. A cargo check, clippy or test moves to
// another warm node when the workspace's node has no room for its pod (workspace-move.ts): the fake runs that pod on a volume
// of its own, which gets the working tree through the job.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { createEnv, envSettings } from "../src/build/envs.ts";
import { KubeError, type ExecOptions, type ExecResult, type KPod, type KubeApi } from "../src/build/kube-api.ts";
import { quantity } from "../src/build/pods.ts";
import { WS_POD_PATH } from "../src/build/workspace.ts";
import { heavyCpuM } from "../src/build/workspace-cpu.ts";
import { BUILD_CONTAINER, MOVED_LABEL, SESSION_BUILD_CLASS, workspacePodSpec } from "../src/build/workspace-pods.ts";
import { workspaceEnvHash } from "../src/build/workspace-layout.ts";
import { moveTiming } from "../src/build/workspace-move.ts";
import { buildPodOf, seenBuildPods } from "../src/build/workspace-build.ts";
import { warmKeyOfRepo } from "../src/data/build/warm-key.ts";
import { setSizes } from "../src/data/build/sizes.ts";
import { WorkspaceSession } from "../src/build/workspace-tools.ts";
import { createWorkspace, moveWorkspace } from "../src/build/workspaces.ts";
import { loadEnvs } from "../src/data/build/index.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";
import { SCRATCH } from "./scratch.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "workspace-build-"));
const root = join(dir, "work");
for (const d of ["src", "home", ".ws/calls"]) mkdirSync(join(root, d), { recursive: true });
const db = await connectDb(join(dir, "ws.db"));
after(async () => await db.close());
const helper = new URL("../deploy/container/ws", import.meta.url).pathname;
const localIn = (at: string) => (p: string) => (p === WS_POD_PATH ? helper : p === "/work" || p.startsWith("/work/") ? at + p.slice(5) : p);
const local = localIn(root);
const run = (argv: string[], stdin?: Buffer, at = root) => {
  const p = spawn(argv[0]!, argv.slice(1), { env: { ...process.env, WS_ROOT: at } });
  const out: Buffer[] = [];
  p.stdout.on("data", (b: Buffer) => out.push(b));
  p.stdin.end(stdin);
  return new Promise<{ code: number | null; stdout: Buffer }>((r) => p.on("close", (code) => r({ code, stdout: Buffer.concat(out) })));
};

type Spec = { metadata: { name: string; labels: Record<string, string> }; spec: any };

/**
 * Reads shell call `id` with shell_status until it reads a final state or an error, or the tries run out, and keeps the output
 * of every read: a read may take part of the output while the command still runs, and the read that sees its end only the rest.
 * Returns the last read's status line and the output of all reads, joined.
 */
async function untilExited(call: (tool: string, args: unknown) => Promise<{ text: string; isError?: boolean }>, id: number, { waitSec = 2, tries = 60 } = {}) {
  let status = "";
  const output: string[] = [];
  for (let i = 0; i < tries; i++) {
    const { text, isError } = await call("shell_status", { id, wait_sec: waitSec });
    const nl = text.indexOf("\n");
    status = nl < 0 ? text : text.slice(0, nl);
    const body = nl < 0 ? "" : text.slice(nl + 1);
    // Reads of the wait for a pod or a slot carry no output of the command.
    if (/^(running|exited|killed|timed out) /.test(status) && body !== "(no new output)") output.push(body);
    if (isError || /^(exited|killed|timed out|failed)/.test(status)) break;
  }
  return { status, output: output.join("") };
}

class BuildKube implements Partial<KubeApi> {
  created: Spec[] = [];
  resized = 0;
  buildExecs: string[][] = [];
  builds = new Map<string, KPod>();
  /** List reads a build pod stays unscheduled for. */
  pendingReads = 2;
  /** Creates the namespace's quota refuses before one goes through. */
  quotaRefusals = 0;
  /** Reads of the build pods that fail before they answer. */
  listFailures = 0;
  /** The warm status ConfigMaps the nodes' agents wrote. */
  warm: object[] = [];
  /** Each moved pod's own volume. */
  roots = new Map<string, string>();
  /** Moved pods that fail before they run anything (an init container failing). */
  failMoved = 0;
  /** The read of a moved call's files (READ_SH) that fails, counting from 1; 0 for none. */
  failRead = 0;
  reads = 0;
  /** Writes of a moved call's end (WRITE_SH with an exit) cut after the append, before the exit. */
  cutEnds = 0;
  /** `ws status` reads in the workspace pod, by call number. */
  statusReads = new Map<string, number>();
  /** Files a moved pod's warm copy leaves on its volume, by path below /work. */
  movedFiles: Record<string, string> = {};
  /** Workspaces that moved to a pod of another name, by id; it runs on the same volume as ws-1. */
  workspacePods = new Map<string, string>();
  /** Whether `ws mark-killed` fails before it runs. */
  failMarkKilled = false;
  async listConfigMaps(): Promise<object[]> {
    return this.warm;
  }
  async getNode(): Promise<null> {
    return null;
  }
  async listPods(_ns: string, selector: string): Promise<KPod[]> {
    // Every workspace of the test runs in the one workspace pod ws-1, unless it moved (workspacePods).
    if (!selector.includes("workspace-build")) {
      const id = /craft\.build\/workspace=(\d+)/.exec(selector)?.[1] ?? "1";
      return [{ metadata: { name: this.workspacePods.get(id) ?? "ws-1", labels: { "craft.build/workspace": id } }, status: { phase: "Running" } } as KPod];
    }
    if (this.listFailures > 0 && this.listFailures--) throw new KubeError(503, "the API server is restarting");
    const call = /build-call=(\d+)/.exec(selector)?.[1];
    const workspace = /workspace-build=(\d+)/.exec(selector)?.[1];
    const pods = [...this.builds.values()].filter((p) => (!call || p.metadata.labels?.["craft.build/build-call"] === call) && (!workspace || p.metadata.labels?.["craft.build/workspace-build"] === workspace));
    for (const p of pods) if (p.status?.phase === "Pending" && (p.metadata.labels?.[MOVED_LABEL] || this.pendingReads-- <= 0)) this.start(p);
    return pods;
  }
  /** Priority classes the cluster does not have: a create that names one is refused, as Kubernetes's priority admission does. */
  missingClasses: (name: string) => boolean = () => false;
  async createPod(_ns: string, pod: object): Promise<void> {
    if (this.quotaRefusals > 0 && this.quotaRefusals--) throw new KubeError(403, "pods \"x\" is forbidden: exceeded quota: craft-builds, requested: cpu=4");
    const spec = pod as Spec;
    const cls = spec.spec.priorityClassName as string | undefined;
    if (cls !== undefined && this.missingClasses(cls)) throw new KubeError(403, `pods "${spec.metadata.name}" is forbidden: no PriorityClass with name ${cls} was found`);
    this.created.push(spec);
    this.builds.set(spec.metadata.name, {
      metadata: { name: spec.metadata.name, labels: spec.metadata.labels }, spec: { containers: spec.spec.containers, initContainers: spec.spec.initContainers },
      status: { phase: "Pending", conditions: [{ type: "PodScheduled", status: "False", reason: "Unschedulable", message: "0/3 nodes are available: 1 Insufficient cpu." }] },
    });
  }
  private start(p: KPod): void {
    const node = p.metadata.labels?.[MOVED_LABEL];
    p.spec = { ...p.spec, nodeName: node ?? "node-a" };
    p.status = { phase: "Running", startTime: new Date().toISOString() };
    if (node && this.failMoved > 0 && this.failMoved--) {
      p.status = { phase: "Failed", reason: "Error" };
      return;
    }
    const at = node ? mkdtempSync(join(dir, "moved-")) : root;
    if (node) {
      // What the moved pod's init containers leave: the layout's dirs and a finished warm copy.
      for (const d of ["src", "ext", "home", ".ws/calls"]) mkdirSync(join(at, d), { recursive: true });
      writeFileSync(join(at, "warm-copy.json"), JSON.stringify({ state: "done" }));
      for (const [f, body] of Object.entries(this.movedFiles)) {
        mkdirSync(dirname(join(at, f)), { recursive: true });
        writeFileSync(join(at, f), body);
      }
      this.roots.set(p.metadata.name, at);
    }
    const c = this.created.find((x) => x.metadata.name === p.metadata.name)!.spec.containers[0];
    // The pod's own display stays out of the test: it would start on this machine.
    const argv = (c.command as string[]).map((a, i) => (i === 2 ? a.replace(/if command -v Xvfb[\s\S]*?\nfi\n/, "") : localIn(at)(a)));
    assert.ok(!argv[2]!.includes("Xvfb"));
    // As on a node, the pod reads Running for a moment after its command's end is on the volume, until the kubelet sees the exit.
    void run(argv, undefined, at).then(() => setTimeout(() => { p.status = { phase: "Succeeded" }; }, 1500));
  }
  async exec(_ns: string, pod: string, container: string, argv: string[], o: ExecOptions): Promise<ExecResult> {
    assert.ok(argv[0] === WS_POD_PATH || (argv[0] === "sh" && argv[1] === "-c"), argv.join(" "));
    assert.ok(pod === "ws-1" || [...this.workspacePods.values()].includes(pod) || container === BUILD_CONTAINER, `exec in ${pod}/${container}`);
    if (container === BUILD_CONTAINER) this.buildExecs.push(argv.slice(1));
    if (argv[0] === WS_POD_PATH && argv[1] === "status") this.statusReads.set(argv[2]!, (this.statusReads.get(argv[2]!) ?? 0) + 1);
    if (argv[3] === "read" && ++this.reads === this.failRead) throw new KubeError(500, "the kubelet is restarting");
    if (this.failMarkKilled && argv[0] === WS_POD_PATH && argv[1] === "mark-killed") throw new KubeError(500, "the kubelet is restarting");
    const at = this.roots.get(pod) ?? root;
    let stdin: Buffer | undefined;
    if (Buffer.isBuffer(o.stdin)) stdin = o.stdin;
    else if (o.stdin) {
      const parts: Buffer[] = [];
      for await (const b of o.stdin) parts.push(b);
      stdin = Buffer.concat(parts);
    }
    if (argv[3] === "write" && argv[9] !== "-" && this.cutEnds > 0 && this.cutEnds--) {
      await run(["sh", "-c", argv[2]!, ...argv.slice(3).map((a, i) => (i === 6 ? "-" : localIn(at)(a)))], stdin, at);
      throw new KubeError(500, "the exec stream closed");
    }
    const r = argv[0] === "sh" ? await run(["sh", "-c", argv[2]!, ...argv.slice(3).map(localIn(at))], stdin, at) : await run(["sh", helper, ...argv.slice(1).map(localIn(at))], stdin, at);
    if (o.onStdout) await o.onStdout(r.stdout);
    return { exitCode: r.code, stdout: o.onStdout ? Buffer.alloc(0) : r.stdout, stderr: Buffer.alloc(0), truncated: false };
  }
  async resizePodCpu(): Promise<KPod> {
    this.resized++;
    throw new Error("resize refused in this test");
  }
  async deletePod(_ns: string, name: string): Promise<void> {
    this.builds.delete(name);
  }
  async podLog(): Promise<string> {
    return "";
  }
}
const kube = new BuildKube();
const api = kube as unknown as KubeApi;

await createEnv(db, { id: "pods", label: "Pods", kind: "kubernetes", slots: 2, settings: { image: "autocraft:test", toolchainImages: { "rust-stable": "toolchain:test" } } }, "op");
await db.script("INSERT INTO tracked_repos (name, pipeline) VALUES ('open-app', 1)");
await putRepos(db, { name: "open-app" });
const ws = await createWorkspace(db, { repo: "open-app", baseSha: "a".repeat(40), envId: "pods", owner: "test" });
await moveWorkspace(db, ws, ["requested"], "ready", { pod: "ws-1", pvc: "ws-1", node: "node-a" });
const s = envSettings((await loadEnvs(db, { ids: ["pods"] }))[0]!);
// Another agent's live workspace, whose builds hold slots of the agent build share.
const bobWs = await createWorkspace(db, { repo: "open-app", baseSha: "a".repeat(40), envId: "pods", owner: "agent:bob" });
await moveWorkspace(db, bobWs, ["requested"], "ready", { pod: "ws-1", pvc: "ws-1", node: "node-a" });

test("a heavy command runs in a build pod on the workspace's volume, waits for room by name, and returns its output and exit status", async () => {
  writeFileSync(join(root, "src/ci.sh"), "echo building in $(pwd)\necho to stderr >&2\nexit 3\n");
  const args = { command: "sh ./ci.sh", timeout_sec: 60 };
  const row = Number((await db.get(db.k.insertInto("workspace_calls")
    .values({ workspace_id: ws, tool: "shell", args: JSON.stringify(args), state: "queued", created_at: new Date().toISOString() }).returning("id")))!.id);
  const r = await new WorkspaceSession(db, api, ws).call("shell", args, row);

  assert.match(r.text, /^exited 3 after/, r.text);
  assert.ok(r.text.includes(`building in ${root}/src`) && r.text.includes("to stderr"), r.text);
  assert.match(r.text, /waited .* for the build pod: waiting for cluster room on node-a/, "the wait for room is named in the result");
  assert.equal(kube.resized, 0, "the workspace pod keeps its idle size");

  assert.equal(kube.created.length, 1);
  const pod = kube.created[0]!;
  const ws1 = workspacePodSpec({ s, envId: "pods", id: ws, appImage: "autocraft:test", toolchainImage: "toolchain:test", toolchain: "rust-stable", limits: { deadlineSec: 3600 } });
  // The workspace's isolation: no token, no service links, its network class and uid, the same volume and paths; a session build class of its own.
  assert.equal(pod.spec.automountServiceAccountToken, false);
  assert.equal(pod.spec.enableServiceLinks, false);
  assert.equal(pod.metadata.labels["craft.build/network"], ws1.metadata.labels["craft.build/network"]);
  assert.deepEqual(pod.spec.securityContext, ws1.spec.securityContext);
  assert.equal(pod.spec.priorityClassName, SESSION_BUILD_CLASS);
  assert.notEqual(pod.spec.priorityClassName, ws1.spec.priorityClassName);
  assert.deepEqual(pod.spec.volumes.find((v: any) => v.name === "work"), { name: "work", persistentVolumeClaim: { claimName: "ws-1" } });
  const c = pod.spec.containers[0];
  assert.deepEqual(c.volumeMounts.map((m: any) => m.mountPath), ws1.spec.containers[0]!.volumeMounts.map((m: any) => m.mountPath));
  assert.ok(!JSON.stringify(pod).includes("secretKeyRef") && !JSON.stringify(pod).includes("\"secret\""), "no secrets reach the pod");
  // Its own request: the repository's build size, a limit above it, and jobs and test threads at the request.
  const cpuM = heavyCpuM(s, {});
  assert.equal(c.resources.requests.cpu, `${cpuM}m`);
  assert.ok(quantity(c.resources.limits.cpu) > quantity(c.resources.requests.cpu));
  assert.ok(quantity(c.resources.requests.cpu) > quantity(s.workspaceCpuRequest), "it requests more than the idle workspace");
  const env = Object.fromEntries(c.env.map((e: { name: string; value: string }) => [e.name, e.value]));
  assert.equal(env.CARGO_BUILD_JOBS, String(Math.ceil(cpuM / 1000)));
  assert.equal(env.RUST_TEST_THREADS, env.CARGO_BUILD_JOBS);
});

test("a background heavy command reports its wait for room, then runs, and shell_kill stops it in its build pod", async () => {
  writeFileSync(join(root, "src/test.sh"), "echo started\nsleep 30\n");
  const session = new WorkspaceSession(db, api, ws);
  const call = async (tool: string, args: unknown) => await session.call(tool, args, Number((await db.get(db.k.insertInto("workspace_calls")
    .values({ workspace_id: ws, tool, args: JSON.stringify(args), state: "queued", created_at: new Date().toISOString() }).returning("id")))!.id));
  kube.pendingReads = 1000;
  const { id } = JSON.parse((await call("shell", { command: "sh ./test.sh", background: true })).text) as { id: number };
  const waiting = await call("shell_status", { id, wait_sec: 0 });
  assert.match(waiting.text, /waiting for cluster room on node-a.*has not started/, waiting.text);

  kube.pendingReads = 0;
  let st = await call("shell_status", { id, wait_sec: 5 });
  for (let i = 0; i < 10 && !/started/.test(st.text); i++) st = await call("shell_status", { id, wait_sec: 2 });
  assert.match(st.text, /^running for .*\nstarted/, st.text);

  const killed = await call("shell_kill", { id });
  assert.match(killed.text, /^killed after/, killed.text);
  assert.deepEqual(kube.buildExecs.at(-1)?.[0], "kill", "the kill goes to the build pod that runs the command");
  assert.equal(kube.resized, 0);
});

test("a foreground command still waiting for room at its bound goes on in the background, and shell_status later returns its output and exit status", async () => {
  writeFileSync(join(root, "src/check.sh"), "echo checked\nexit 4\n");
  const session = new WorkspaceSession(db, api, ws);
  const call = async (tool: string, args: unknown) => await session.call(tool, args, Number((await db.get(db.k.insertInto("workspace_calls")
    .values({ workspace_id: ws, tool, args: JSON.stringify(args), state: "queued", created_at: new Date().toISOString() }).returning("id")))!.id));
  kube.pendingReads = 1000;
  // A 1-second limit makes the bound 1 second of waiting.
  const queued = await call("shell", { command: "sh ./check.sh", timeout_sec: 1 });
  assert.ok(!queued.isError, queued.text);
  assert.match(queued.text, /^queued: waiting for cluster room on node-a/, queued.text);
  const id = Number(/shell call (\d+)/.exec(queued.text)?.[1]);
  assert.ok(id > 0 && queued.text.includes("shell_status"), queued.text);
  assert.match((await call("shell_status", { id, wait_sec: 0 })).text, /waiting for cluster room/);

  kube.pendingReads = 0;
  const st = await untilExited(call, id);
  assert.match(st.status, /^exited 4 after/, st.status);
  assert.ok(st.output.includes("checked"), st.output);
});

const shellCall = async (args: Record<string, unknown>) => await new WorkspaceSession(db, api, ws).call("shell", args, Number((await db.get(db.k.insertInto("workspace_calls")
  .values({ workspace_id: ws, tool: "shell", args: JSON.stringify(args), state: "queued", created_at: new Date().toISOString() }).returning("id")))!.id));

test("a background heavy command behind the workspace's other build pod is refused at once", async () => {
  kube.builds.set("ws-1-build-9999", { metadata: { name: "ws-1-build-9999", labels: { "craft.build/workspace-build": "1", "craft.build/build-call": "9999" } }, spec: { nodeName: "node-a" }, status: { phase: "Running" } });
  const before = kube.created.length;
  const from = Date.now();
  const r = await shellCall({ command: "sh ./ci.sh", background: true });
  kube.builds.delete("ws-1-build-9999");
  assert.ok(r.isError && /^not run: the workspace's other build command/.test(r.text), r.text);
  assert.ok(Date.now() - from < 1500, "no wait");
  assert.equal(kube.created.length, before);
});

test("a build pod still running a call its restarted workspace pod marked killed holds the next command back, and its call is read once in a while", async () => {
  kube.builds.set("ws-1-build-9997", { metadata: { name: "ws-1-build-9997", labels: { "craft.build/workspace-build": String(ws), "craft.build/build-call": "9997" } }, spec: { nodeName: "node-a" }, status: { phase: "Running" } });
  // The workspace pod started again: `ws init` marked the call killed while its build pod still runs it.
  assert.equal((await run(["sh", helper, "mark-killed", "9997"])).code, 0);
  const before = kube.created.length;
  const r = await shellCall({ command: "sh ./ci.sh", timeout_sec: 3 });
  kube.builds.delete("ws-1-build-9997");
  assert.ok(r.isError && /^not run: the workspace's other build command/.test(r.text), r.text);
  assert.equal(kube.created.length, before);
  assert.equal(kube.statusReads.get("9997"), 1, "seen running on the first look, read on the next, not again within the interval");
});

test("a pod the namespace's quota refuses is a named wait, made once the quota lets it, through a failed read", async () => {
  kube.quotaRefusals = 2;
  kube.listFailures = 1;
  kube.pendingReads = 0;
  const r = await shellCall({ command: "sh ./ci.sh", timeout_sec: 60 });
  assert.match(r.text, /^exited 3 after/, r.text);
  assert.match(r.text, /waiting for build quota/, "the wait is named");
  assert.equal(kube.quotaRefusals, 0);
  // The quota hold ended with the command: the next one is not kept behind it.
  const next = await shellCall({ command: "sh ./ci.sh", timeout_sec: 60 });
  assert.match(next.text, /^exited 3 after/, next.text);
});

test("commands that start a server, send work to the background or ask for the workspace stay in the workspace pod", async () => {
  const before = kube.created.length;
  for (const args of [{ command: "sh ./ci.sh & wait" }, { command: "cargo run --bin app" }, { command: "sh ./ci.sh", in_workspace: true }]) {
    const r = await shellCall({ ...args, timeout_sec: 30 });
    assert.ok(!/build pod/.test(r.text), r.text);
  }
  assert.equal(kube.created.length, before, "no build pod");
  assert.ok(kube.resized > 0, "the heavy ones were raised in place");
});

test("an agent workspace's heavy command waits for an agent build slot by its place in line, then runs in a pod of the agent build share's priority", async () => {
  const agent = await createWorkspace(db, { repo: "open-app", baseSha: "a".repeat(40), envId: "pods", owner: "agent:alice" });
  await moveWorkspace(db, agent, ["requested"], "ready", { pod: "ws-1", pvc: "ws-1", node: "node-a" });
  // Its call numbers stay clear of the other workspace's call files in the shared scratch tree.
  await db.run(db.k.updateTable("workspaces").set({ next_call: 5000 }).where("id", "=", agent));
  await db.run(db.k.insertInto("settings").values({ key: "agent_build_slots", value: "1" }));
  // Another agent's build holds the one slot.
  const at = new Date().toISOString();
  await db.run(db.k.insertInto("agent_build_slots").values({ workspace_id: bobWs, n: 1, env_id: "pods", login: "bob", state: "granted", created_at: at, granted_at: at, seen_at: at }));
  writeFileSync(join(root, "src/test.sh"), "echo agent build\n");
  const session = new WorkspaceSession(db, api, agent);
  const call = async (tool: string, args: unknown) => await session.call(tool, args, Number((await db.get(db.k.insertInto("workspace_calls")
    .values({ workspace_id: agent, tool, args: JSON.stringify(args), state: "queued", created_at: new Date().toISOString() }).returning("id")))!.id));
  kube.pendingReads = 0;
  const before = kube.created.length;

  const started = await call("shell", { command: "sh ./test.sh", background: true });
  assert.ok(!started.isError, started.text);
  const { id } = JSON.parse(started.text) as { id: number };
  const waiting = await call("shell_status", { id, wait_sec: 0 });
  assert.match(waiting.text, /^waiting for an agent build slot: 1st in line; 1 of 1 in use \(bob 1\); the command has not started/, waiting.text);
  assert.equal(kube.created.length, before, "no pod while it has no slot");

  // The other build ends: the command gets the slot, its pod, and runs to its end.
  await db.run(db.k.deleteFrom("agent_build_slots").where("workspace_id", "=", bobWs).where("n", "=", 1));
  const st = await untilExited(call, id);
  assert.match(st.status, /^exited 0 after/, st.status);
  assert.ok(st.output.includes("agent build"), st.output);

  const pod = kube.created.at(-1)!;
  assert.equal(pod.spec.priorityClassName, "craft-session-build");
  assert.equal(pod.metadata.labels["craft.build/agent-build"], "alice");
  assert.equal(kube.created[0]!.metadata.labels["craft.build/agent-build"], undefined, "another workspace's build pod is not in the agent build share");
  assert.deepEqual(await db.all(db.k.selectFrom("agent_build_slots").select("id")), [], "the slot went back when the command ended");
});

test("under workspacePriority cluster-default an agent's build pod names no priority class, also where the cluster has none; under craft it falls back to the workspace's", async () => {
  await createEnv(db, { id: "plain", label: "Plain", kind: "kubernetes", slots: 2, settings: { namespace: "ops-review", image: "autocraft:test", toolchainImages: { "rust-stable": "toolchain:test" }, workspacePriority: "cluster-default" } }, "op");
  writeFileSync(join(root, "src/test-class.sh"), "echo classed build\n");
  kube.pendingReads = 0;
  const runAgent = async (envId: string, login: string, from: number) => {
    const agent = await createWorkspace(db, { repo: "open-app", baseSha: "a".repeat(40), envId, owner: `agent:${login}` });
    await moveWorkspace(db, agent, ["requested"], "ready", { pod: "ws-1", pvc: "ws-1", node: "node-a" });
    await db.run(db.k.updateTable("workspaces").set({ next_call: from }).where("id", "=", agent));
    const args = { command: "sh ./test-class.sh", timeout_sec: 60 };
    const row = Number((await db.get(db.k.insertInto("workspace_calls")
      .values({ workspace_id: agent, tool: "shell", args: JSON.stringify(args), state: "queued", created_at: new Date().toISOString() }).returning("id")))!.id);
    const before = kube.created.length;
    const r = await new WorkspaceSession(db, api, agent).call("shell", args, row);
    assert.match(r.text, /^exited 0 after/, r.text);
    assert.ok(r.text.includes("classed build"), r.text);
    const made = kube.created.slice(before);
    assert.equal(made.length, 1, "one build pod");
    return made[0]!;
  };
  try {
    // A cluster with no priority class at all.
    kube.missingClasses = () => true;
    const plain = await runAgent("plain", "heidi", 5500);
    assert.equal(plain.spec.priorityClassName, undefined, "the cluster's default priority");
    assert.equal(plain.metadata.labels["craft.build/agent-build"], "heidi", "still in the agent build share");

    // Without the setting, a cluster that lacks only the session build class runs the agent's pod at the workspace's.
    kube.missingClasses = (c) => c === SESSION_BUILD_CLASS;
    const craft = await runAgent("pods", "ivan", 5600);
    const wsPod = workspacePodSpec({ s, envId: "pods", id: ws, appImage: "autocraft:test", toolchainImage: "toolchain:test", toolchain: "rust-stable", limits: { deadlineSec: 3600 } });
    assert.equal(craft.spec.priorityClassName, wsPod.spec.priorityClassName, "the workspace pod's class");
  } finally {
    kube.missingClasses = () => false;
  }
});

test("a background command waiting for an agent build slot survives a runner restart: the next job makes its pod again from its row, and it runs", async () => {
  const agent = await createWorkspace(db, { repo: "open-app", baseSha: "a".repeat(40), envId: "pods", owner: "agent:carol" });
  await moveWorkspace(db, agent, ["requested"], "ready", { pod: "ws-1", pvc: "ws-1", node: "node-a" });
  await db.run(db.k.updateTable("workspaces").set({ next_call: 6000 }).where("id", "=", agent));
  await db.run(db.k.deleteFrom("settings").where("key", "=", "agent_build_slots"));
  await db.run(db.k.insertInto("settings").values({ key: "agent_build_slots", value: "1" }));
  const at = new Date().toISOString();
  await db.run(db.k.insertInto("agent_build_slots").values({ workspace_id: bobWs, n: 2, env_id: "pods", login: "bob", state: "granted", created_at: at, granted_at: at, seen_at: at }));
  writeFileSync(join(root, "src/test-resume.sh"), "echo resumed\ncat\n");
  const newRow = async (tool: string, args: unknown) => Number((await db.get(db.k.insertInto("workspace_calls")
    .values({ workspace_id: agent, tool, args: JSON.stringify(args), state: "queued", created_at: new Date().toISOString() }).returning("id")))!.id);
  kube.pendingReads = 0;
  const before = kube.created.length;
  // A command longer than a row's args keep, with stdin: both reach the pod whole.
  const args = { command: `sh ./test-resume.sh # ${"x".repeat(3000)}`, stdin: "from stdin", background: true };
  const id = await newRow("shell", args);
  const first = new WorkspaceSession(db, api, agent);
  assert.deepEqual(JSON.parse((await first.call("shell", args, id)).text), { id });
  // The runner ends: the test stops its job's loop that goes on making the pod, as the process's exit would.
  const loop = (first as unknown as { creating: Map<number, { stopped: boolean; done: Promise<void> }> }).creating.get(id)!;
  loop.stopped = true;
  await loop.done;
  assert.equal(kube.created.length, before);

  const next = new WorkspaceSession(db, api, agent);
  await next.resumeBuilds();
  const call = async (tool: string, a: unknown) => await next.call(tool, a, await newRow(tool, a));
  let st = await call("shell_status", { id, wait_sec: 0 });
  for (let i = 0; i < 20 && !/agent build slot/.test(st.text); i++) st = await call("shell_status", { id, wait_sec: 1 });
  assert.match(st.text, /^waiting for an agent build slot: 1st in line.*the command has not started/, st.text);
  assert.equal(kube.created.length, before, "no pod while it has no slot");

  await db.run(db.k.deleteFrom("agent_build_slots").where("workspace_id", "=", bobWs).where("n", "=", 2));
  const done = await untilExited(call, id);
  assert.match(done.status, /^exited 0 after/, done.status);
  assert.ok(done.output.includes("resumed\nfrom stdin"), done.output);
  assert.ok(kube.created.at(-1)!.spec.containers[0].command.join(" ").includes("x".repeat(3000)), "the whole command ran");
});

test("a shell_status whose wait sees the build pod start the command waits the rest of wait_sec for its end, and returns all its output in one read", async () => {
  const agent = await createWorkspace(db, { repo: "open-app", baseSha: "a".repeat(40), envId: "pods", owner: "agent:dave" });
  await moveWorkspace(db, agent, ["requested"], "ready", { pod: "ws-1", pvc: "ws-1", node: "node-a" });
  await db.run(db.k.updateTable("workspaces").set({ next_call: 6500 }).where("id", "=", agent));
  await db.run(db.k.deleteFrom("settings").where("key", "=", "agent_build_slots"));
  await db.run(db.k.insertInto("settings").values({ key: "agent_build_slots", value: "1" }));
  const at = new Date().toISOString();
  await db.run(db.k.insertInto("agent_build_slots").values({ workspace_id: bobWs, n: 5, env_id: "pods", login: "bob", state: "granted", created_at: at, granted_at: at, seen_at: at }));
  // It runs for longer than the wait's own reads are apart, so one of them sees it running.
  writeFileSync(join(root, "src/test-wait.sh"), "echo early\nsleep 3\necho late\n");
  const session = new WorkspaceSession(db, api, agent);
  const call = async (tool: string, args: unknown) => await session.call(tool, args, Number((await db.get(db.k.insertInto("workspace_calls")
    .values({ workspace_id: agent, tool, args: JSON.stringify(args), state: "queued", created_at: new Date().toISOString() }).returning("id")))!.id));
  kube.pendingReads = 0;
  const started = await call("shell", { command: "sh ./test-wait.sh", background: true });
  assert.ok(!started.isError, started.text);
  const { id } = JSON.parse(started.text) as { id: number };

  await db.run(db.k.deleteFrom("agent_build_slots").where("workspace_id", "=", bobWs).where("n", "=", 5));
  const st = await call("shell_status", { id, wait_sec: 30 });
  assert.match(st.text, /^exited 0 after/, st.text);
  assert.ok(st.text.includes("early\nlate"), st.text);
});

/** An agent workspace of `login` whose call numbers start at `from`, its rows, and a background command waiting for a slot whose runner ended. */
async function restartedWaiter(login: string, from: number) {
  const agent = await createWorkspace(db, { repo: "open-app", baseSha: "a".repeat(40), envId: "pods", owner: `agent:${login}` });
  await moveWorkspace(db, agent, ["requested"], "ready", { pod: "ws-1", pvc: "ws-1", node: "node-a" });
  await db.run(db.k.updateTable("workspaces").set({ next_call: from }).where("id", "=", agent));
  const newRow = async (tool: string, args: unknown) => Number((await db.get(db.k.insertInto("workspace_calls")
    .values({ workspace_id: agent, tool, args: JSON.stringify(args), state: "queued", created_at: new Date().toISOString() }).returning("id")))!.id);
  const args = { command: "sh ./test-stale.sh", background: true };
  const id = await newRow("shell", args);
  const first = new WorkspaceSession(db, api, agent);
  assert.deepEqual(JSON.parse((await first.call("shell", args, id)).text), { id });
  const loop = (first as unknown as { creating: Map<number, { stopped: boolean; done: Promise<void> }> }).creating.get(id)!;
  loop.stopped = true;
  await loop.done;
  // The runner's exit would have left the command's place in line, which the stop above gave back.
  const n = Number((await db.get(db.k.selectFrom("workspace_calls").select("n").where("id", "=", id)))!.n);
  const at = new Date().toISOString();
  await db.run(db.k.insertInto("agent_build_slots").values({ workspace_id: agent, n, env_id: "pods", login, state: "waiting", created_at: at, granted_at: null, seen_at: at }));
  const next = new WorkspaceSession(db, api, agent);
  const call = async (tool: string, a: unknown) => await next.call(tool, a, await newRow(tool, a));
  const slots = async () => await db.all(db.k.selectFrom("agent_build_slots").select("id").where("workspace_id", "=", agent));
  return { agent, id, n, next, call, slots };
}

/** One agent build slot, held by bob's build of call `n`. */
async function bobHoldsTheSlot(n: number): Promise<void> {
  await db.run(db.k.deleteFrom("settings").where("key", "=", "agent_build_slots"));
  await db.run(db.k.insertInto("settings").values({ key: "agent_build_slots", value: "1" }));
  const at = new Date().toISOString();
  await db.run(db.k.insertInto("agent_build_slots").values({ workspace_id: bobWs, n, env_id: "pods", login: "bob", state: "granted", created_at: at, granted_at: at, seen_at: at }));
  writeFileSync(join(root, "src/test-stale.sh"), "echo ran\n");
  kube.pendingReads = 0;
}

test("a command waiting for an agent build slot whose workspace was set to a new commit or moved to a new pod before a runner restart is not run", async () => {
  await bobHoldsTheSlot(3);
  const before = kube.created.length;
  const newCommit = async (id: number) => {
    await db.run(db.k.updateTable("workspaces").set({ base_commit: "c".repeat(40), restored: "reseed", restored_at: new Date().toISOString() }).where("id", "=", id));
  };
  // The last flag: the call is not marked killed (the exec fails), so only its row says it was not run.
  const cases: [string, number, (id: number) => Promise<void>, RegExp, boolean][] = [
    ["erin", 7000, newCommit, /^not run: the workspace was set to a new commit/, false],
    ["frank", 7100, async (id) => {
      kube.workspacePods.set(String(id), "ws-1-resumed");
      await db.run(db.k.updateTable("workspaces").set({ pod: "ws-1-resumed" }).where("id", "=", id));
    }, /^not run: the workspace moved to a new pod/, false],
    ["ivy", 7900, newCommit, /^not run: the workspace was set to a new commit/, true],
  ];
  try {
    for (const [login, from, change, why, unmarked] of cases) {
      const w = await restartedWaiter(login, from);
      await change(w.agent);
      kube.failMarkKilled = unmarked;
      await w.next.resumeBuilds();
      const st = await w.call("shell_status", { id: w.id, wait_sec: 0 });
      assert.ok(st.isError, st.text);
      assert.match(st.text, why);
      assert.match(st.text, /never started/);
      assert.deepEqual(await w.slots(), [], "its place in line went back");
      const again = await w.call("shell_status", { id: w.id, wait_sec: 0 });
      assert.match(again.text, why, again.text);
      assert.match(again.text, /never started/, again.text);
      // Another restart: the reason is on the row, and a kill of the command charges nothing.
      const later = new WorkspaceSession(db, api, w.agent);
      const asked = async (tool: string, a: unknown) => {
        const row = Number((await db.get(db.k.insertInto("workspace_calls")
          .values({ workspace_id: w.agent, tool, args: JSON.stringify(a), state: "queued", created_at: new Date().toISOString() }).returning("id")))!.id);
        const r = await later.call(tool, a, row);
        return { r, acct: (JSON.parse((await db.get(db.k.selectFrom("workspace_calls").select("result").where("id", "=", row)))!.result!) as { acct?: { ms?: number } }).acct };
      };
      const reread = await asked("shell_status", { id: w.id, wait_sec: 0 });
      assert.match(reread.r.text, why, reread.r.text);
      assert.match(reread.r.text, /never started/, reread.r.text);
      assert.equal(reread.acct?.ms, 0);
      kube.failMarkKilled = false;
      const kill = await asked("shell_kill", { id: w.id });
      assert.equal(kill.acct?.ms, 0, "the kill charged nothing");
    }
  } finally {
    kube.failMarkKilled = false;
  }
  // Bob's build ends: no command is left to take the slot.
  await db.run(db.k.deleteFrom("agent_build_slots").where("workspace_id", "=", bobWs).where("n", "=", 3));
  await new Promise((res) => setTimeout(res, 4500));
  assert.equal(kube.created.length, before, "no build pod was made");
});

test("two relaunches of one waiting command after a runner restart start one loop, so shell_kill stops it", async () => {
  await bobHoldsTheSlot(4);
  const before = kube.created.length;
  const w = await restartedWaiter("grace", 7200);
  // A shell_status and the restart's resumeBuilds relaunch the command at the same moment.
  const inner = w.next as unknown as { loaded: Promise<void> | null; load(): Promise<void>; relaunch(id: number, n: number): Promise<boolean> };
  await (inner.loaded = inner.load());
  assert.deepEqual(await Promise.all([inner.relaunch(w.id, w.n), inner.relaunch(w.id, w.n)]), [true, true]);

  const killed = await w.call("shell_kill", { id: w.id });
  assert.match(killed.text, /^killed after/, killed.text);
  await db.run(db.k.deleteFrom("agent_build_slots").where("workspace_id", "=", bobWs).where("n", "=", 4));
  await new Promise((res) => setTimeout(res, 4500));
  assert.equal(kube.created.length, before, "no build pod was made");
  assert.deepEqual(await w.slots(), [], "it holds no slot or place");
});

test("a workspace's build pod that ended is forgotten at the next look at its call", async () => {
  const other = await createWorkspace(db, { repo: "open-app", baseSha: "a".repeat(40), envId: "pods", owner: "test" });
  await moveWorkspace(db, other, ["requested"], "ready", { pod: "ws-1", pvc: "ws-1", node: "node-a" });
  await db.run(db.k.updateTable("workspaces").set({ next_call: 7300 }).where("id", "=", other));
  kube.pendingReads = 0;
  const args = { command: "sh ./test-stale.sh", timeout_sec: 60 };
  const row = Number((await db.get(db.k.insertInto("workspace_calls")
    .values({ workspace_id: other, tool: "shell", args: JSON.stringify(args), state: "queued", created_at: new Date().toISOString() }).returning("id")))!.id);
  const r = await new WorkspaceSession(db, api, other).call("shell", args, row);
  assert.match(r.text, /^exited 0 after/, r.text);
  assert.ok(seenBuildPods(other) > 0, "its pod was seen running");

  const n = Number((await db.get(db.k.selectFrom("workspace_calls").select("n").where("id", "=", row)))!.n);
  const pod = [...kube.builds.values()].find((p) => p.metadata.labels?.["craft.build/build-call"] === String(n) && p.metadata.labels?.["craft.build/workspace-build"] === String(other))!;
  for (let i = 0; i < 50 && pod.status?.phase === "Running"; i++) await new Promise((res) => setTimeout(res, 100));
  assert.equal(pod.status?.phase, "Succeeded");
  await buildPodOf({ db, api, workspaceId: other }, n);
  assert.equal(seenBuildPods(other), 0);
});

test("a cargo check moves to a warm node once its pod waits a minute for room, with the crates its warm version lacks, and brings back Cargo.lock; a clippy --fix keeps waiting", async () => {
  Object.assign(moveTiming, { unschedulableMs: 300, pollMs: 50, relayMs: 50, planEveryMs: 0 });
  // A git working tree with an uncommitted edit, and a cargo that shows where it runs and what tree it sees.
  const src = join(root, "src");
  const lockText = ["version = 3", "", "[[package]]", 'name = "open-app"', 'version = "0.1.0"', ""]
    .concat(...["serde 1.0.1", "log 0.4.0"].map((p) => ["[[package]]", `name = "${p.split(" ")[0]}"`, `version = "${p.split(" ")[1]}"`, 'source = "registry+https://github.com/rust-lang/crates.io-index"', ""]))
    .join("\n");
  writeFileSync(join(src, "Cargo.lock"), lockText);
  // The workspace's dependency fetch put both crates in its CARGO_HOME; node-b's warm version, from an older lock, has only log.
  const idx = "cache/cargo/registry/cache/index.crates.io-0123";
  for (const [f, body] of [[`${idx}/serde-1.0.1.crate`, "fetched serde"], [`${idx}/log-0.4.0.crate`, "fetched log"], ["cache/cargo/registry/index/index.crates.io-0123/.cache/se/rd/serde", "serde index"]]) {
    mkdirSync(dirname(join(root, f!)), { recursive: true });
    writeFileSync(join(root, f!), body!);
  }
  kube.movedFiles = { [`${idx}/log-0.4.0.crate`]: "warm log" };
  const git = (...a: string[]) => run(["git", "-C", src, ...a]);
  assert.equal((await git("init", "-q")).code, 0);
  writeFileSync(join(src, "edit.txt"), "uncommitted edit\n");
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  // It also rewrites Cargo.lock and leaves a pending snapshot in the tree, as cargo and insta do.
  writeFileSync(join(bin, "cargo"), '#!/bin/sh\necho "cargo $* in $(pwd): $(cat edit.txt)"\nsleep 0.5\necho done\necho "# updated by cargo" >>Cargo.lock\necho pending >out.snap.new\nexit 2\n');
  chmodSync(join(bin, "cargo"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  after(() => { process.env.PATH = path; });
  // The workspace builds at the CI paths, and node-b holds the repository's warm version, built from another Cargo.lock.
  const lock = createHash("sha256").update(lockText).digest("hex");
  const prepared = { env: {}, checkouts: [], cacheVersion: null, cargoLock: lock };
  await db.run(db.k.updateTable("workspaces").set({ layout: 2, prepared: JSON.stringify(prepared) }).where("id", "=", ws));
  await setSizes(db, [{ repo: "open-app", warmTarget: "pvc" }], "test");
  const key = warmKeyOfRepo("open-app");
  const status = {
    version: 1, node: "node-b", updated: Date.now(), fs: { sizeBytes: 1, usedBytes: 0, usedPct: 10 }, warmBytes: { current: 0, grace: 0 }, pending: {}, badBlobs: {},
    keys: { [key]: { commit: "b".repeat(40), stored: Date.now(), bytes: 1e9, image: "toolchain:test", envHash: workspaceEnvHash(prepared), synced: Date.now(), cargoLock: "d".repeat(64) } },
  };
  kube.warm = [{ metadata: { name: "warm-status-node-b" }, data: { "status.json": JSON.stringify(status) } }];
  kube.pendingReads = 1e9;
  // A failed read of the moved pod's call files while it runs is read again.
  kube.failRead = 3;
  // So is a last write that appended the log and its note and was cut before the exit.
  kube.cutEnds = 1;

  const r = await shellCall({ command: "cargo check --workspace 2>&1", timeout_sec: 60 });
  assert.match(r.text, /^exited 2 after/, r.text);
  const moved = kube.created.filter((p) => p.metadata.labels[MOVED_LABEL]);
  assert.equal(moved.length, 1, "one moved pod");
  assert.equal(moved[0]!.metadata.labels[MOVED_LABEL], "node-b");
  const at = kube.roots.get(moved[0]!.metadata.name)!;
  assert.ok(r.text.includes(`cargo check --workspace in ${at}/src: uncommitted edit\ndone`), `it ran on the moved pod's volume with the working tree: ${r.text}`);
  assert.ok(kube.reads > kube.failRead, "a read failed and the copy went on");
  assert.equal(readFileSync(join(at, idx, "serde-1.0.1.crate"), "utf8"), "fetched serde", "the crate the warm version lacks came with the tree");
  assert.equal(readFileSync(join(at, "cache/cargo/registry/index/index.crates.io-0123/.cache/se/rd/serde"), "utf8"), "serde index", "with its index entry");
  assert.equal(readFileSync(join(at, idx, "log-0.4.0.crate"), "utf8"), "warm log", "a crate the warm version has is not sent");
  assert.match(r.text, /waited .* for the build pod/, r.text);
  // What it wrote into the tree there: Cargo.lock came back, the pending snapshot is named, as staying on node-b.
  assert.equal(readFileSync(join(src, "Cargo.lock"), "utf8"), `${lockText}# updated by cargo\n`, "cargo's Cargo.lock came back");
  assert.ok(!existsSync(join(src, "out.snap.new")), "the snapshot file stays on the other node");
  assert.match(r.text, /node-b.*out\.snap\.new.*Cargo\.lock: .*copied back/s, r.text);
  assert.ok(r.text.indexOf("out.snap.new") > r.text.indexOf("\ndone"), "the note follows the command's output");
  assert.equal(kube.cutEnds, 0, "the last write was cut once");
  assert.equal(r.text.split("[autocraft]").length, 2, "the note is in the log once");
  assert.ok(![...kube.builds.values()].some((p) => p.metadata.labels?.["craft.build/build-call"] === moved[0]!.metadata.labels["craft.build/build-call"] && !p.metadata.labels?.[MOVED_LABEL]), "the on-node pod is gone");

  // The moved pod ends once the call's end is copied back; the next build command waits for that.
  for (let i = 0; i < 50 && [...kube.builds.values()].some((p) => p.status?.phase === "Running"); i++) await new Promise((res) => setTimeout(res, 100));
  const writes = JSON.parse((await shellCall({ command: "cargo clippy --fix --allow-dirty", background: true })).text) as { id: number };
  await new Promise((res) => setTimeout(res, 1000));
  const session = new WorkspaceSession(db, api, ws);
  const call = async (tool: string, args: unknown) => await session.call(tool, args, Number((await db.get(db.k.insertInto("workspace_calls")
    .values({ workspace_id: ws, tool, args: JSON.stringify(args), state: "queued", created_at: new Date().toISOString() }).returning("id")))!.id));
  const st = await call("shell_status", { id: writes.id, wait_sec: 0 });
  assert.match(st.text, /waiting for cluster room on node-a.*not moved to another node: `cargo clippy --fix --allow-dirty`: --fix writes outside the target/, st.text);
  assert.equal(kube.created.filter((p) => p.metadata.labels[MOVED_LABEL]).length, 1, "the tree-writing command did not move");
  await call("shell_kill", { id: writes.id });
});

test("a moved pod that fails before it gets the tree is given up, and the command runs on the workspace's node without a failure", async () => {
  for (let i = 0; i < 50 && [...kube.builds.values()].some((p) => p.status?.phase === "Running"); i++) await new Promise((res) => setTimeout(res, 100));
  const movedBefore = new Set(kube.created.filter((p) => p.metadata.labels[MOVED_LABEL]).map((p) => p.metadata.name));
  const path = process.env.PATH;
  process.env.PATH = `${join(dir, "bin")}:${path}`;
  after(() => { process.env.PATH = path; });
  kube.failMoved = 1;
  kube.pendingReads = 1e9;
  const result = shellCall({ command: "cargo test", timeout_sec: 60 });
  const tried = () => kube.created.filter((p) => p.metadata.labels[MOVED_LABEL] && !movedBefore.has(p.metadata.name)).map((p) => p.metadata.name);
  for (let i = 0; i < 100 && !(tried().length && !tried().some((name) => kube.builds.has(name))); i++) await new Promise((res) => setTimeout(res, 100));
  assert.equal(tried().length, 1, "it tried to move");
  assert.ok(!kube.builds.has(tried()[0]!), "the failed moved pod is deleted");
  kube.pendingReads = 0;
  const r = await result;
  assert.match(r.text, /^exited 2 after/, r.text);
  assert.ok(r.text.includes(`cargo test in ${root}/src`), `it ran on the workspace's volume: ${r.text}`);
});
