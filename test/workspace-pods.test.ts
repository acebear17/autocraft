// Workspace pods with a fake Kubernetes API: a requested workspace gets its volume and pod, is seeded from AutoCraft's
// clone over exec stdin, parks after it sits idle (checkpoint stored, pod deleted, volume kept), and its parked volume
// goes after the keep time while the checkpoint stays. The build-task launcher leaves workspace pods alone. A background
// command keeps a workspace from parking; a parked one comes back for its bound call, on its volume or rebuilt from the
// base and the checkpoint; on a new volume, at its first start or rebuilt, it fetches its crates through the crate mirror before a
// call that needs them runs. The cargo config seeding writes names only the workspace's own crates. Under cluster capacity
// the pool is what fits, and holds while one of its pods cannot be placed. A clone that lacks objects of the base commit is
// repaired before the seed, and one the repair cannot complete fails the seed once.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { computeCapacity, poolRoom, toCapNode, type CapNode } from "../src/build/capacity.ts";
import { createEnv, envSettings, updateEnv, workspaceSlotsOf } from "../src/build/envs.ts";
import { loadEnvs } from "../src/data/build/index.ts";
import type { ExecOptions, ExecResult, KNode, KPod, KubeApi } from "../src/build/kube-api.ts";
import { launcherPass, LauncherState, type LauncherDeps } from "../src/build/launcher.ts";
import { queueWorkspaceCall } from "../src/build/workspace-call.ts";
import { CHECKPOINT_EVERY_MS, IDLE_PARK_MS, NODE_LOST_MS, PARKED_VOLUME_MS, RESUME_PENDING_MS, workspacePass, WorkspaceState } from "../src/build/workspace-launch.ts";
import { createWorkspace, endWorkspace, getCheckpoint, getWorkspace, RESUME_TRIES, resumeWorkspace } from "../src/build/workspaces.ts";
import { WS_POD_PATH } from "../src/build/workspace.ts";
import { FETCH_LABEL, fetchCommand, memberOptConfig, movedBuildPodSpec, workspaceBuildPodSpec, workspaceFetchPodSpec } from "../src/build/workspace-pods.ts";
import { parseSettings, settingsOf, type KubeSettings } from "../src/build/pods.ts";
import { idleReady } from "../src/build/workspace-idle.ts";
import { seedFetchDir, seedFetchWait } from "../src/build/workspace-fetch.ts";
import { setSourceMaxMib } from "../src/build/source-limit.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";
import { SCRATCH } from "./scratch.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "workspace-pods-"));
process.env.AUTOCRAFT_FIXUP_DIR = join(dir, "fixups");
const db = await connectDb(join(dir, "ws.db"));
await db.script("INSERT INTO tracked_repos (name, pipeline) VALUES ('open-app', 1)");
await putRepos(db, { name: "open-app", visibility: "public" });
after(async () => {
  await db.close();
  rmSync(dir, { recursive: true, force: true });
});

// AutoCraft's clone of the repo: a bare repository with one commit.
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } }).trim();
const src = join(dir, "src");
mkdirSync(src);
git(src, "init", "-q");
writeFileSync(join(src, "README.md"), "hello\n");
git(src, "add", "-A");
git(src, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "base");
const SHA = git(src, "rev-parse", "HEAD");
// A later commit that has a Cargo.lock: its tree's crates are not on a new volume.
writeFileSync(join(src, "Cargo.lock"), "version = 4\n");
git(src, "add", "-A");
git(src, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "crates");
const LOCK_SHA = git(src, "rev-parse", "HEAD");
mkdirSync(join(dir, "fixups"));
git(dir, "clone", "-q", "--bare", src, join(dir, "fixups", "open-app"));
// A second repo whose tree is over 1 MiB: a file of 1.5 MiB beside the README.
await db.script("INSERT INTO tracked_repos (name, pipeline) VALUES ('big-app', 1)");
await putRepos(db, { name: "big-app", visibility: "public" });
const big = join(dir, "big");
mkdirSync(big);
git(big, "init", "-q");
writeFileSync(join(big, "README.md"), "hello\n");
writeFileSync(join(big, "blob.bin"), Buffer.alloc(1.5 * 1024 ** 2, 7));
git(big, "add", "-A");
git(big, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "big");
const BIG_SHA = git(big, "rev-parse", "HEAD");
git(dir, "clone", "-q", "--bare", big, join(dir, "fixups", "big-app"));
// A third repo, whose clone lacks a blob and a tree of its commit, as a fetch cut off partway leaves it.
await db.script("INSERT INTO tracked_repos (name, pipeline) VALUES ('broken-app', 1)");
await putRepos(db, { name: "broken-app", visibility: "public" });
const broken = join(dir, "broken");
mkdirSync(join(broken, "d", "e"), { recursive: true });
git(broken, "init", "-q");
writeFileSync(join(broken, "README.md"), "hello\n");
writeFileSync(join(broken, "lost.txt"), "the lost file\n");
writeFileSync(join(broken, "d", "e", "deep.txt"), "deep\n");
git(broken, "add", "-A");
git(broken, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "broken");
const BROKEN_SHA = git(broken, "rev-parse", "HEAD");
/** AutoCraft's clone of broken-app made again as loose objects, without the blob of lost.txt and the tree of d. */
function breakClone(): void {
  const clone = join(dir, "fixups", "broken-app");
  rmSync(clone, { recursive: true, force: true });
  git(dir, "clone", "-q", "--bare", "--no-local", broken, clone);
  const packs = join(clone, "objects", "pack");
  const pack = readdirSync(packs).find((n) => n.endsWith(".pack"))!;
  renameSync(join(packs, pack), join(dir, "broken.pack"));
  for (const n of readdirSync(packs)) rmSync(join(packs, n));
  execFileSync("git", ["unpack-objects", "-q"], { input: readFileSync(join(dir, "broken.pack")), env: { ...process.env, GIT_DIR: clone } });
  for (const path of ["lost.txt", "d"]) {
    const id = git(broken, "rev-parse", `${BROKEN_SHA}:${path}`);
    rmSync(join(clone, "objects", id.slice(0, 2), id.slice(2)));
  }
}

type Pod = Omit<KPod, "spec"> & { spec: Record<string, any> };
const matches = (labels: Record<string, string> | undefined, selector: string) => selector.split(",").every((kv) => labels?.[kv.split("=")[0]!] === kv.split("=")[1]);
const DIFF = Buffer.from("diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-hello\n+hello, workspace\n");
const POD_COMMIT = "c".repeat(40);

class FakeKube implements KubeApi {
  pods = new Map<string, Pod>();
  pvcs = new Map<string, { metadata: { name: string; labels?: Record<string, string> } }>();
  execs: string[][] = [];
  /** The pod of each exec, in the same order. */
  execPods: string[] = [];
  untarBytes = 0;
  /** The tar of the last untar. */
  tar: Buffer | null = null;
  /** Whether the volume still holds the tree (the resume check's answer). */
  kept = true;
  put: Buffer | null = null;
  /** The checkpoint's read fails. */
  checkpointFails = false;
  /** Untars whose exec connection drops before the exit status. */
  untarDrops = 0;
  /** Nodes by name; a missing one is gone. */
  nodes = new Map<string, KNode>([["node-a", { metadata: { name: "node-a" }, status: { conditions: [{ type: "Ready", status: "True" }] } }]]);
  async getNode(name: string) { return this.nodes.get(name) ?? null; }
  async listPods(_ns: string, sel: string) { return [...this.pods.values()].filter((p) => matches(p.metadata.labels, sel)); }
  /** The namespace each pod was created in, by name. */
  podNs = new Map<string, string>();
  async createPod(ns: string, pod: object) { const p = structuredClone(pod) as Pod; this.pods.set(p.metadata.name, { ...p, status: { phase: "Pending" } }); this.podNs.set(p.metadata.name, ns); }
  async deletePod(_ns: string, name: string) { this.pods.delete(name); }
  async podLog() { return ""; }
  async listPvcs(_ns: string, sel: string) { return [...this.pvcs.values()].filter((v) => matches(v.metadata.labels, sel)); }
  async createPvc(_ns: string, pvc: object) { const v = structuredClone(pvc) as { metadata: { name: string } }; this.pvcs.set(v.metadata.name, v); }
  async deletePvc(_ns: string, name: string) { this.pvcs.delete(name); }
  async canI() { return true; }
  async resizePodCpu(_ns: string, name: string): Promise<KPod> { return { metadata: { name } }; }
  async exec(_ns: string, pod: string, _container: string, argv: string[], opts: ExecOptions): Promise<ExecResult> {
    this.execs.push(argv);
    this.execPods.push(pod);
    const ok = (stdout: Buffer | string): ExecResult => ({ exitCode: 0, stdout: Buffer.from(stdout), stderr: Buffer.alloc(0), truncated: false });
    if (argv[0] === WS_POD_PATH && argv[1] === "untar" && this.untarDrops > 0) {
      this.untarDrops--;
      return { exitCode: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), truncated: false, error: "EOF", transport: true };
    }
    if (argv[0] === WS_POD_PATH && argv[1] === "untar") {
      const chunks: Buffer[] = [];
      const input = opts.stdin ?? Buffer.alloc(0);
      for await (const c of Buffer.isBuffer(input) ? [input] : input) chunks.push(c);
      const tar = Buffer.concat(chunks);
      this.untarBytes = tar.length;
      this.tar = tar;
      // A tar of the base commit: the ustar magic of its first header, and the file in it.
      assert.equal(tar.subarray(257, 262).toString(), "ustar");
      assert.ok(tar.includes(Buffer.from("hello\n")));
      return ok(`WS ok ${POD_COMMIT}\n`);
    }
    if (argv[0] === WS_POD_PATH && argv[1] === "run" && argv.includes("cat-file")) return ok(`WS exited ${this.kept ? 0 : 128} 15 0\n`);
    if (argv[0] === WS_POD_PATH && argv[1] === "run") return ok("WS exited 0 15 0\n");
    if (argv[0] === WS_POD_PATH && argv[1] === "put") {
      this.put = Buffer.isBuffer(opts.stdin) ? opts.stdin : null;
      return ok(`WS ok ${this.put?.length ?? 0} ${"d".repeat(64)}\n`);
    }
    // The Cargo.lock diff a fetch returns.
    if (argv[0] === "git" && argv.includes("diff")) return ok("");
    if (argv[0] === "head") return this.checkpointFails ? { exitCode: 1, stdout: Buffer.alloc(0), stderr: Buffer.from("no"), truncated: false } : ok(DIFF);
    return { exitCode: 2, stdout: Buffer.from("WS error usage unknown\n"), stderr: Buffer.alloc(0), truncated: false };
  }
  /** The scheduler cannot place the pod. */
  unschedulable(name: string, message: string) {
    this.pods.get(name)!.status = { phase: "Pending", conditions: [{ type: "PodScheduled", status: "False", reason: "Unschedulable", message }] };
  }
  /** The pod runs and its container is ready, on node-a. */
  run(name: string) {
    const p = this.pods.get(name)!;
    p.spec.nodeName = "node-a";
    p.status = { phase: "Running", containerStatuses: (p.spec.containers as { name: string }[]).map((c) => ({ name: c.name, ready: true, state: { running: { startedAt: "2026-01-01T00:00:00Z" } } })) };
  }
}

let clock = Date.now();
const kube = new FakeKube();
const state = new WorkspaceState();
const deps: LauncherDeps = { db, api: kube, defaultImage: null, log: () => {}, now: () => clock };
const pass = async () => {
  await workspacePass(deps, state);
  await state.idle();
};

await createEnv(db, { id: "pods", label: "Pods", kind: "kubernetes", slots: 2, settings: { image: "autocraft:test", toolchainImages: { "rust-stable": "rust-stable:test" } } }, "op");
await createEnv(db, { id: "mirrored", label: "Mirrored", kind: "kubernetes", slots: 2, settings: { image: "autocraft:test", toolchainImages: { "rust-stable": "rust-stable:test" }, crateMirror: "10.43.0.9" } }, "op");

test("a workspace starts, is seeded, parks when idle and keeps its checkpoint after its volume goes", async () => {
  const id = await createWorkspace(db, { repo: "open-app", baseSha: SHA, envId: "pods", owner: "cli" }, clock);
  await pass();
  assert.equal((await getWorkspace(db, id))!.state, "starting");
  const pod = kube.pods.get(`ws-${id}`)!;
  assert.ok(pod && kube.pvcs.has(`ws-${id}`), "pod and volume created");
  const spec = pod.spec;
  assert.equal(pod.metadata.labels!["app.kubernetes.io/name"], "autocraft-workspace");
  assert.equal(pod.metadata.labels!["craft.build/network"], "none");
  assert.equal(spec.automountServiceAccountToken, false);
  assert.equal(spec.enableServiceLinks, false);
  assert.equal(spec.securityContext.runAsNonRoot, true);
  for (const c of [...spec.initContainers, ...spec.containers]) {
    assert.equal(c.securityContext.allowPrivilegeEscalation, false);
    assert.equal(c.securityContext.readOnlyRootFilesystem, true);
    assert.ok(c.resources.requests.cpu && c.resources.requests.memory, `${c.name} has requests (the namespace quota needs them)`);
  }
  assert.equal(spec.containers[0].image, "rust-stable:test");
  assert.ok(spec.initContainers[0].command.includes(WS_POD_PATH), "the helper is copied in");

  // The build-task launcher's sweep deletes only build pods.
  await launcherPass(deps, new LauncherState());
  assert.ok(kube.pods.has(`ws-${id}`) && kube.pvcs.has(`ws-${id}`), "the build launcher leaves workspace pods and volumes alone");

  kube.run(`ws-${id}`);
  await pass();
  let w = (await getWorkspace(db, id))!;
  assert.equal(w.state, "ready");
  assert.equal(w.base_commit, POD_COMMIT);
  assert.equal(w.node, "node-a");
  assert.ok(kube.untarBytes > 0, "the source went over exec stdin");

  // A call still within its time limit keeps the pod past the idle limit.
  const iso = (t: number) => new Date(t).toISOString();
  const call = (await db.get(db.k.insertInto("workspace_calls")
    .values({ workspace_id: id, n: 99, tool: "shell", state: "running", created_at: iso(clock), started_at: iso(clock), deadline_at: iso(clock + 2 * IDLE_PARK_MS) }).returning("id")))!.id;
  clock += IDLE_PARK_MS + 60_000;
  await pass();
  assert.equal((await getWorkspace(db, id))!.state, "ready", "a running call keeps the workspace from parking");
  await db.run(db.k.updateTable("workspace_calls").set({ state: "done" }).where("id", "=", call));

  await pass();
  w = (await getWorkspace(db, id))!;
  assert.equal(w.state, "parked");
  assert.equal(w.pod, null);
  assert.ok(!kube.pods.has(`ws-${id}`), "the parked workspace's pod is deleted");
  assert.ok(kube.pvcs.has(`ws-${id}`), "its volume is kept");
  assert.deepEqual(Buffer.from((await getCheckpoint(db, id))!), DIFF);
  const run = kube.execs.find((a) => a[1] === "run")!;
  assert.ok(run.includes(POD_COMMIT), "the checkpoint diffs against the pod's base commit");
  const calls = await db.all(db.k.selectFrom("workspace_calls").select(["tool", "state", "n"]).where("workspace_id", "=", id).where("tool", "!=", "shell").orderBy("id"));
  assert.equal(calls[0]?.tool, "seed");
  assert.ok(calls.length > 1 && calls.slice(1).every((c) => c.tool === "checkpoint" && c.state === "done" && c.n! > 0), "seeding and checkpoints are recorded");

  clock += PARKED_VOLUME_MS + 60_000;
  await pass();
  w = (await getWorkspace(db, id))!;
  assert.equal(w.state, "parked");
  assert.equal(w.pvc, null);
  assert.ok(!kube.pvcs.has(`ws-${id}`), "the parked volume is deleted after its keep time");
  assert.ok((await getCheckpoint(db, id))?.length, "the checkpoint stays");
});

const iso = (t: number) => new Date(t).toISOString();

/** A new workspace, started and seeded. */
async function readyWorkspace(o: { baseSha?: string; envId?: string } = {}): Promise<number> {
  const id = await createWorkspace(db, { repo: "open-app", baseSha: o.baseSha ?? SHA, envId: o.envId ?? "pods", owner: "cli" }, clock);
  await pass();
  kube.run(`ws-${id}`);
  await pass();
  assert.equal((await getWorkspace(db, id))!.state, "ready");
  return id;
}

test("a seed whose exec connection drops is tried once more; a second drop fails the workspace", async () => {
  for (const drops of [1, 2]) {
    const id = await createWorkspace(db, { repo: "open-app", baseSha: SHA, envId: "pods", owner: "cli" }, clock);
    await pass();
    kube.untarDrops = drops;
    kube.run(`ws-${id}`);
    await pass();
    assert.equal((await getWorkspace(db, id))!.state, "seeding", "the first drop is not the end");
    clock += 20_000;
    await pass();
    const w = (await getWorkspace(db, id))!;
    if (drops === 1) assert.equal(w.state, "ready");
    else assert.match(`${w.state} ${w.error}`, /^failed Seeding failed in 2 tries/);
    await endWorkspace(db, id, clock);
    await pass();
  }
});

test("a source over the repo's size limit fails its seed once, naming the size, the limit and the setting; the repo's own limit wins", async () => {
  const untars = () => kube.execs.filter((a) => a[1] === "untar").length;
  const seeded = async () => {
    const id = await createWorkspace(db, { repo: "big-app", baseSha: BIG_SHA, envId: "pods", owner: "cli" }, clock);
    await pass();
    kube.run(`ws-${id}`);
    await pass();
    return id;
  };
  try {
    await setSourceMaxMib(db, "big-app", 1, "test");
    const before = untars();
    const id = await seeded();
    let w = (await getWorkspace(db, id))!;
    assert.equal(w.state, "failed", `${w.state} ${w.error}`);
    assert.match(w.error ?? "", /Seeding failed: the source of big-app@\w+ is [\d.]+ MiB, over the 1 MiB source size limit \(setting source_max_mib:big-app\)/);
    assert.doesNotMatch(w.error ?? "", /tries/, "no second seed");
    assert.equal(untars(), before, "nothing went to the pod");
    clock += 20_000;
    await pass();
    assert.equal(untars(), before, "a later pass seeds nothing again");
    await endWorkspace(db, id, clock);
    await pass();

    // The instance's limit is below the source and the repo's above it: the repo's wins.
    await setSourceMaxMib(db, null, 1, "test");
    await setSourceMaxMib(db, "big-app", 8, "test");
    const ok = await seeded();
    w = (await getWorkspace(db, ok))!;
    assert.equal(w.state, "ready", `${w.state} ${w.error}`);
    await endWorkspace(db, ok, clock);
    await pass();
  } finally {
    await setSourceMaxMib(db, null, null, "test");
    await setSourceMaxMib(db, "big-app", null, "test");
  }
});

test("a clone that lacks objects of the base commit is repaired before the seed; one the repair cannot complete fails the seed once", async () => {
  const untars = () => kube.execs.filter((a) => a[1] === "untar").length;
  const seeded = async () => {
    const id = await createWorkspace(db, { repo: "broken-app", baseSha: BROKEN_SHA, envId: "pods", owner: "cli" }, clock);
    await pass();
    kube.run(`ws-${id}`);
    await pass();
    return id;
  };
  try {
    // The repair's fetch from the fixture repository (file transport, which AutoCraft's own git config refuses).
    deps.repairFetch = async (to, _repo, sha) => {
      execFileSync("git", ["-c", "protocol.file.allow=always", "fetch", "-q", "--depth=1", "--no-tags", `file://${broken}`, `+${sha}:refs/repair/head`], { env: { ...process.env, GIT_DIR: to, GIT_CONFIG_GLOBAL: "/dev/null" } });
    };
    breakClone();
    const ok = await seeded();
    let w = (await getWorkspace(db, ok))!;
    assert.equal(w.state, "ready", `${w.state} ${w.error}`);
    assert.ok(kube.tar?.includes(Buffer.from("the lost file\n")) && kube.tar.includes(Buffer.from("deep\n")), "the seed's tar holds the lost objects");
    await endWorkspace(db, ok, clock);
    await pass();

    // A fetch that brings nothing: the seed fails at once, naming the clone, and nothing goes to the pod.
    deps.repairFetch = async () => {};
    breakClone();
    const before = untars();
    const id = await seeded();
    w = (await getWorkspace(db, id))!;
    assert.equal(w.state, "failed", `${w.state} ${w.error}`);
    assert.match(w.error ?? "", /^Seeding failed: AutoCraft's clone of broken-app lacks 2 objects of \w+/);
    assert.doesNotMatch(w.error ?? "", /tries/, "no second seed");
    assert.equal(untars(), before, "nothing went to the pod");
    clock += 20_000;
    await pass();
    assert.equal(untars(), before, "a later pass seeds nothing again");
    await endWorkspace(db, id, clock);
    await pass();
  } finally {
    delete deps.repairFetch;
  }
});

test("a background command the session has not seen end keeps the workspace from parking", async () => {
  const id = await readyWorkspace();
  const done = (tool: string, acct: object) => db.run(db.k.insertInto("workspace_calls").values({
    workspace_id: id, n: 7, tool, state: "done", result: JSON.stringify({ text: "", acct }), created_at: iso(clock), started_at: iso(clock), finished_at: iso(clock),
  }).returning("id"));
  const bg = Number((await db.get(db.k.insertInto("workspace_calls").values({
    workspace_id: id, n: 7, tool: "shell", state: "done", result: JSON.stringify({ text: "{}", acct: { bg: 1, limit: 3 * 3600 } }), created_at: iso(clock), started_at: iso(clock), finished_at: iso(clock),
  }).returning("id")))!.id);
  clock += IDLE_PARK_MS + 60_000;
  await pass();
  assert.equal((await getWorkspace(db, id))!.state, "ready", "the background command holds the pod");
  await done("shell_status", { ref: bg, ms: 1000, bytes: 0, ended: 0 });
  await pass();
  assert.equal((await getWorkspace(db, id))!.state, "ready", "a status that saw it running does not let it go");
  await done("shell_status", { ref: bg, ms: 2000, bytes: 0, ended: 1 });
  await pass();
  assert.equal((await getWorkspace(db, id))!.state, "parked", "parked once the session saw it end");
});

test("a foreground command waiting in line for its build pod keeps the workspace from parking past its own limit", async () => {
  const id = await readyWorkspace();
  const queued = Number((await db.get(db.k.insertInto("workspace_calls").values({
    workspace_id: id, n: 8, tool: "shell", state: "done", result: JSON.stringify({ text: "", acct: { bg: 1, limit: 120, later: 1 } }), created_at: iso(clock), started_at: iso(clock), finished_at: iso(clock),
  }).returning("id")))!.id);
  clock += IDLE_PARK_MS + 60_000;
  await pass();
  assert.equal((await getWorkspace(db, id))!.state, "ready", "the waiting command holds the pod past its own limit");
  assert.ok(!(await idleReady(db, "pods", clock)).has(id), "and its slot");
  await db.run(db.k.insertInto("workspace_calls").values({
    workspace_id: id, n: 8, tool: "shell_status", state: "done", result: JSON.stringify({ text: "", acct: { ref: queued, ms: 1000, bytes: 0, ended: 1 } }), created_at: iso(clock), started_at: iso(clock), finished_at: iso(clock),
  }));
  await pass();
  assert.equal((await getWorkspace(db, id))!.state, "parked", "parked once the session saw it end");
});

test("a parked workspace comes back for its bound call: on its volume, else rebuilt from base and checkpoint", async () => {
  const id = await readyWorkspace();
  clock += IDLE_PARK_MS + 60_000;
  await pass();
  let w = (await getWorkspace(db, id))!;
  assert.equal(w.state, "parked");
  const base = w.base_commit;

  // A follow-up turn's call is queued: the workspace resumes on its kept volume, under a new pod name.
  const call = () => queueWorkspaceCall(db, { workspaceId: id, promptId: "workspace.try", promptVersion: "1", model: "opus", tier: "top", effort: "medium", stdin: "x", timeoutSeconds: 600, maxTurns: 5, items: [] });
  const first = await call();
  await pass();
  await pass();
  w = (await getWorkspace(db, id))!;
  assert.equal(w.state, "starting");
  assert.notEqual(w.pod, `ws-${id}`, "the new pod has a name of its own");
  assert.equal(w.pvc, `ws-${id}`, "on the kept volume");
  kube.run(w.pod!);
  const untars = kube.execs.filter((a) => a[1] === "untar").length;
  await pass();
  w = (await getWorkspace(db, id))!;
  assert.equal(w.state, "ready");
  assert.equal(w.base_commit, base, "the kept tree and its base commit are used as they are");
  assert.equal(kube.execs.filter((a) => a[1] === "untar").length, untars, "nothing is seeded again");

  // Parked again, its volume goes after the keep time; the next call rebuilds the tree and applies the checkpoint.
  await db.run(db.k.updateTable("remote_calls").set({ state: "done" }).where("id", "=", first));
  clock += IDLE_PARK_MS + 60_000;
  await pass();
  clock += PARKED_VOLUME_MS + 60_000;
  await pass();
  w = (await getWorkspace(db, id))!;
  assert.equal(w.state, "parked");
  assert.equal(w.pvc, null);
  await call();
  await pass();
  await pass();
  w = (await getWorkspace(db, id))!;
  assert.equal(w.state, "starting");
  assert.ok(w.pvc && kube.pvcs.has(w.pvc), "a new volume");
  kube.run(w.pod!);
  await pass();
  w = (await getWorkspace(db, id))!;
  assert.equal(w.state, "ready");
  assert.ok(kube.execs.filter((a) => a[1] === "untar").length > untars, "the base is seeded again");
  assert.deepEqual(kube.put, DIFF, "the checkpoint goes into the pod");
  assert.ok(kube.execs.some((a) => a.includes("apply") && a.includes("--binary")), "and is applied");
  assert.equal(w.restored?.split(" ")[0], "checkpoint");
  assert.equal(fetchPods(id).length, 0, "a tree without a Cargo.lock fetches nothing");
  assert.deepEqual(await seedFetchRows(id), []);
});

/** The fetch pods of workspace `id`. */
const fetchPods = (id: number) => [...kube.pods.values()].filter((p) => p.metadata.labels?.[FETCH_LABEL] === String(id));
/** The workspace's seed rows of a dependency fetch, oldest first. */
const seedFetchRows = async (id: number) =>
  (await db.all(db.k.selectFrom("workspace_calls").select(["id", "state", "args"]).where("workspace_id", "=", id).where("tool", "=", "seed").orderBy("id")))
    .filter((r) => seedFetchDir(r.args ?? "") !== null).map((r) => ({ id: r.id, state: r.state }));

/** Lets the fetch pod of workspace `id` (which its seed fetch makes in the background) succeed, and returns it. */
async function fetchSucceeds(id: number) {
  for (let i = 0; i < 200 && !fetchPods(id).length; i++) await new Promise((r) => setTimeout(r, 25));
  const [pod] = fetchPods(id);
  assert.ok(pod, "a fetch pod was made");
  pod.status = { phase: "Succeeded", containerStatuses: [{ name: "fetch", state: { terminated: { exitCode: 0 } } }] };
  assert.equal(await seedFetchWait(db, id), null, "a call that waited runs once the fetch succeeded");
  return pod;
}

test("a workspace on a new volume, at its first start and rebuilt, fetches its crates through the crate mirror before a call that needs them runs", async () => {
  // Started as the CLI starts one, with no item session to fetch for it.
  const id = await readyWorkspace({ baseSha: LOCK_SHA, envId: "mirrored" });
  assert.deepEqual((await seedFetchRows(id)).map((r) => r.state), ["running"], "the first seed's fetch is in flight once the workspace is ready");
  assert.match(await seedFetchWait(db, id, { noWait: true }) ?? "", /still running/, "a call that needs the crates does not run in the cold tree before the fetch");
  await fetchSucceeds(id);
  assert.deepEqual((await seedFetchRows(id)).map((r) => r.state), ["done"]);

  clock += IDLE_PARK_MS + 60_000;
  await pass();
  clock += PARKED_VOLUME_MS + 60_000;
  await pass();
  let w = (await getWorkspace(db, id))!;
  assert.equal(w.state, "parked");
  assert.equal(w.pvc, null, "the volume, with the crates it had, is gone");

  await queueWorkspaceCall(db, { workspaceId: id, promptId: "workspace.try", promptVersion: "1", model: "opus", tier: "top", effort: "medium", stdin: "x", timeoutSeconds: 600, maxTurns: 5, items: [] });
  await pass();
  await pass();
  w = (await getWorkspace(db, id))!;
  assert.equal(w.state, "starting");
  kube.run(w.pod!);
  await pass();
  w = (await getWorkspace(db, id))!;
  assert.equal(w.state, "ready");
  assert.deepEqual((await seedFetchRows(id)).map((r) => r.state), ["done", "running"], "the rebuild's fetch is in flight once the workspace is ready");
  assert.match(await seedFetchWait(db, id, { noWait: true }) ?? "", /still running/, "a call that needs the crates does not run in the rebuilt tree before the fetch");

  const pod = await fetchSucceeds(id);
  assert.equal(pod.metadata.labels!["craft.build/network"], "mirror");
  assert.ok((pod.spec.volumes as { persistentVolumeClaim?: { claimName: string } }[]).some((v) => v.persistentVolumeClaim?.claimName === w.pvc), "on the new volume");
  assert.deepEqual((await seedFetchRows(id)).map((r) => r.state), ["done", "done"]);
  assert.equal(fetchPods(id).length, 0, "the fetch pods are deleted");
});

/** A workspace parked after it sat idle, with a session call queued for it (so the launcher resumes it). */
async function parkedWithCall(): Promise<number> {
  const id = await readyWorkspace();
  clock += IDLE_PARK_MS + 60_000;
  await pass();
  assert.equal((await getWorkspace(db, id))!.state, "parked");
  await queueWorkspaceCall(db, { workspaceId: id, promptId: "workspace.try", promptVersion: "1", model: "opus", tier: "top", effort: "medium", stdin: "x", timeoutSeconds: 600, maxTurns: 5, items: [] });
  return id;
}

test("a kept volume is only checked, never seeded again; a resume that fails goes back to parked with it", async () => {
  const id = await parkedWithCall();
  const volume = (await getWorkspace(db, id))!.pvc!;
  const untars = kube.execs.filter((a) => a[1] === "untar").length;
  kube.kept = false;
  for (let i = 1; i <= RESUME_TRIES; i++) {
    await pass();
    const w = (await getWorkspace(db, id))!;
    assert.equal(w.state, "starting", `resume ${i} starts`);
    assert.equal(w.pvc, volume, "on the kept volume");
    kube.run(w.pod!);
    await pass();
    const back = (await getWorkspace(db, id))!;
    assert.equal(back.state, "parked", "a volume without the base commit sends it back to parked");
    assert.equal(back.pvc, volume);
    assert.equal(back.resume_tries, i);
    assert.ok(kube.pvcs.has(volume), "the volume is kept");
  }
  assert.equal(kube.execs.filter((a) => a[1] === "untar").length, untars, "the kept volume is never seeded or wiped");
  assert.ok(!kube.execs.some((a) => a.includes("-delete")), "nor emptied");
  await pass();
  assert.equal((await getWorkspace(db, id))!.state, "parked", "after its tries it stays parked");
  assert.equal(await resumeWorkspace(db, id), false);
  assert.match((await getWorkspace(db, id))!.error ?? "", /stays parked/);
  kube.kept = true;
});

test("a kept volume is dropped only when its node is gone, and never while it holds work no checkpoint has", async () => {
  const id = await readyWorkspace();
  // The checkpoint at parking fails: the volume is the only copy of the latest work and outlives the keep time.
  kube.checkpointFails = true;
  clock += IDLE_PARK_MS + 60_000;
  await pass();
  kube.checkpointFails = false;
  let w = (await getWorkspace(db, id))!;
  assert.equal(w.state, "parked");
  assert.ok(w.checkpoint_error);
  clock += PARKED_VOLUME_MS + 60_000;
  await pass();
  w = (await getWorkspace(db, id))!;
  const volume = w.pvc!;
  assert.ok(volume && kube.pvcs.has(volume), "kept past the keep time");

  await queueWorkspaceCall(db, { workspaceId: id, promptId: "workspace.try", promptVersion: "1", model: "opus", tier: "top", effort: "medium", stdin: "x", timeoutSeconds: 600, maxTurns: 5, items: [] });
  const unscheduled = async (message: string) => {
    await pass();
    const s = (await getWorkspace(db, id))!;
    assert.equal(s.state, "starting");
    kube.unschedulable(s.pod!, message);
    clock += RESUME_PENDING_MS + 60_000;
    await pass();
    return (await getWorkspace(db, id))!;
  };
  // A full node is waited for.
  w = await unscheduled("0/3 nodes are available: 1 Insufficient cpu, 2 node(s) had volume node affinity conflict.");
  assert.equal(w.state, "starting");
  assert.equal(w.pvc, volume, "a full node keeps the volume");

  // The node is gone, but the last checkpoint failed: back to parked with the volume.
  kube.nodes.set("node-a", { metadata: { name: "node-a" }, status: { conditions: [{ type: "Ready", status: "Unknown", lastTransitionTime: iso(clock - NODE_LOST_MS - 60_000) }] } });
  await pass();
  w = (await getWorkspace(db, id))!;
  assert.equal(w.state, "parked");
  assert.equal(w.pvc, volume);
  assert.ok(kube.pvcs.has(volume), "never dropped while it holds work no checkpoint has");

  // With a good checkpoint, a node that is gone loses its volume and the workspace rebuilds on a new one.
  await db.run(db.k.updateTable("workspaces").set({ checkpoint: DIFF, checkpoint_at: iso(clock), checkpoint_error: null }).where("id", "=", id));
  kube.nodes.delete("node-a");
  w = await unscheduled("0/2 nodes are available: 2 node(s) had volume node affinity conflict.");
  assert.equal(w.state, "starting");
  assert.notEqual(w.pvc, volume);
  assert.equal(w.volume_fresh, 1);
  assert.ok(!kube.pvcs.has(volume), "the lost volume is deleted");
  kube.nodes.set("node-a", { metadata: { name: "node-a" }, status: { conditions: [{ type: "Ready", status: "True" }] } });
  await pass();
  kube.run((await getWorkspace(db, id))!.pod!);
  await pass();
  w = (await getWorkspace(db, id))!;
  assert.equal(w.state, "ready");
  assert.equal(w.restored?.split(" ")[0], "checkpoint", "rebuilt from the checkpoint");
});

test("the opt-level config names only the workspace's members, and only names a cargo config can hold", () => {
  const pkg = (name: string) => ({ id: `path+file:///work/src/${name}#0.1.0`, name });
  const config = memberOptConfig(JSON.stringify({ packages: [pkg("app"), pkg("lib-two"), pkg("dep"), pkg('x"]\n[evil')], workspace_members: [pkg("app").id, pkg("lib-two").id, pkg('x"]\n[evil').id] }))!;
  const tables = [...config.matchAll(/^\[profile\.dev\.package\."([^"]+)"\]$/gm)].map((m) => m[1]);
  assert.deepEqual(tables, ["app", "lib-two"]);
  assert.ok(!/\[profile\.dev\]|"\*"/.test(config), "the dev profile and the other packages keep their settings");
  assert.equal(memberOptConfig("not json"), null);
  assert.equal(memberOptConfig(JSON.stringify({ packages: [], workspace_members: [] })), null);
});

test("workspacePriority cluster-default leaves the priority class out of a review workspace and its session pods; without it they keep Craft's classes", async () => {
  await createEnv(db, {
    id: "ops", label: "Ops", kind: "kubernetes", slots: 1,
    settings: { namespace: "ops-review", image: "autocraft:test", toolchainImages: { "rust-stable": "rust-stable:test" }, workspacePriority: "cluster-default" },
  }, "op");
  const stored = async (id: string) => envSettings((await loadEnvs(db, { ids: [id] }))[0]!);
  const ops = await createWorkspace(db, { repo: "open-app", baseSha: SHA, envId: "ops", owner: "cli" }, clock);
  const craft = await createWorkspace(db, { repo: "open-app", baseSha: SHA, envId: "pods", owner: "cli" }, clock);
  try {
    await pass();
    const opsPod = kube.pods.get(`ws-${ops}`)!, craftPod = kube.pods.get(`ws-${craft}`)!;
    assert.ok(opsPod && craftPod, "both workspaces' pods were created");
    assert.equal(kube.podNs.get(`ws-${ops}`), "ops-review");
    assert.ok(!("priorityClassName" in opsPod.spec), "the cluster's default priority");
    assert.ok(craftPod.spec.priorityClassName, "Craft's environment names a class");
    // Only the priority differs: isolation, labels and scheduling rules are the same.
    const rest = (p: Pod) => {
      const { priorityClassName: _class, ...spec } = p.spec;
      const { "craft.build/env": _env, "craft.build/workspace": _id, ...labels } = p.metadata.labels!;
      return { labels, securityContext: spec.securityContext, affinity: spec.affinity, nodeSelector: spec.nodeSelector, keys: Object.keys(spec).sort(),
        containers: [...spec.initContainers, ...spec.containers].map((c: { name: string; securityContext: unknown }) => [c.name, c.securityContext]) };
    };
    assert.deepEqual(rest(opsPod), rest(craftPod));

    // The session pods, built from the stored settings as the fetch, build and move jobs build them.
    const sessionPods = (s: KubeSettings, envId: string, id: number) => {
      const base = { s, envId, id, appImage: "autocraft:test", toolchainImage: "rust-stable:test", toolchain: "rust-stable", pvc: `ws-${id}` };
      const ci = { checkout: "/src", prepared: { env: {}, checkouts: [], cacheVersion: null, cargoLock: null }, copy: null };
      const build = workspaceBuildPodSpec({ ...base, name: `ws-${id}-build-1`, ci, n: 1, limitSec: 600, cwd: "/src", command: "cargo test", stdinFile: null, size: { cpuM: 4000, cpuLimitM: 8000, memoryRequest: "4Gi", memoryLimit: "8Gi", threads: 4 } });
      const moved = movedBuildPodSpec({
        s, name: `ws-${id}-build-1-m1`, labels: build.metadata.labels, appImage: "autocraft:test", ci, cargoLock: "d".repeat(64), storageBytes: 1e10,
        use: { target: "pvc", node: "node-b", key: "k", commit: "b".repeat(40), bytes: 1e9, sameLock: true },
        container: build.spec.containers[0]!, n: 1, limitSec: 600, cwd: "/src", command: "cargo test", stdinFile: null,
      });
      return [workspaceFetchPodSpec({ ...base, name: `ws-${id}-fetch-1`, command: fetchCommand("/work/src") }), build, moved];
    };
    for (const p of sessionPods(await stored("ops"), "ops", ops)) {
      assert.ok(!("priorityClassName" in p.spec), `${p.metadata.name} names no priority class`);
      assert.equal(p.metadata.namespace, "ops-review");
    }
    // An environment stored before the setting existed keeps Craft's classes.
    const { workspacePriority: _unset, ...older } = await stored("pods");
    for (const s of [await stored("pods"), settingsOf(JSON.stringify(older))]) {
      const classes = sessionPods(s, "pods", craft).map((p) => p.spec.priorityClassName);
      assert.ok(classes.every((c) => c && c === classes[0] && c !== craftPod.spec.priorityClassName), `one session class of their own, not the workspace's: ${classes.join(", ")}`);
    }
    assert.throws(() => parseSettings({ workspacePriority: "none" }), /workspacePriority must be craft or cluster-default/);
  } finally {
    await endWorkspace(db, ops, clock);
    await endWorkspace(db, craft, clock);
    await pass();
    await db.run(db.k.updateTable("build_envs").set({ enabled: 0 }).where("id", "=", "ops"));
  }
});

test("under cluster capacity the pool is what fits below its ceiling, and holds while one of its pods cannot be placed", async () => {
  const GI = 1024 ** 3;
  await createEnv(db, {
    id: "roomy", label: "Roomy", kind: "kubernetes", slots: 1,
    settings: { image: "autocraft:test", toolchainImages: { "rust-stable": "rust-stable:test" }, capacity: "cluster", workspaceSlots: 4, workspaceCpuRequest: "1", workspaceMemoryRequest: "1Gi" },
  }, "op");
  // The workspace pass's capacity view: one node, with room for one such workspace at first.
  let room = { cpu: 1500, mem: 8 * GI };
  state.capacity = async () => ({
    cap: computeCapacity({ nodes: [{ name: "node-a", ready: true, unschedulable: false, arch: "amd64", labels: {}, allocatable: room }], pods: [], quota: null, reservations: new Map(), settings: { archLabel: "amd64", nodeReserve: { cpu: 0, mem: 0 }, buildPriority: 0 } }),
    tooLarge: () => null, hard: null, bounds: { rooms: [{ node: "node-a", room, usable: true }], hard: null, at: clock }, nodeMaxMem: null, runs: new Map(), cpuUse: null, held: new Map(),
  });
  const stored = async (id: string) => (await loadEnvs(db, { ids: [id] }))[0]!;
  await updateEnv(db, "pods", { settings: { capacity: "fixed" } }, "op");
  try {
    const a = await createWorkspace(db, { repo: "open-app", baseSha: SHA, envId: "roomy", owner: "cli" }, clock);
    const b = await createWorkspace(db, { repo: "open-app", baseSha: SHA, envId: "roomy", owner: "cli" }, clock);
    await pass();
    assert.equal((await getWorkspace(db, a))!.state, "starting");
    assert.equal((await getWorkspace(db, b))!.state, "requested", "only what fits starts");
    const small = await stored("roomy");
    assert.ok(workspaceSlotsOf(small) < 4, "the stored pool is below the ceiling");
    assert.equal((await stored("pods")).reportedWorkspaceSlots, null, "a fixed environment keeps its setting and ignores the view");

    // The view has room now, but the scheduler cannot place the pool's pod: nothing more starts.
    room = { cpu: 4000, mem: 8 * GI };
    kube.unschedulable(`ws-${a}`, "0/1 nodes are available: 1 Insufficient cpu.");
    await pass();
    assert.equal((await getWorkspace(db, b))!.state, "requested", "an Unschedulable pod holds the pool");

    // Placed: the second starts in the room the view shows, and the stored pool grows.
    kube.run(`ws-${a}`);
    await pass();
    assert.equal((await getWorkspace(db, b))!.state, "starting");
    assert.ok(workspaceSlotsOf(await stored("roomy")) > workspaceSlotsOf(small), "the pool grew with the room");
  } finally {
    state.capacity = null;
    await updateEnv(db, "pods", { settings: { capacity: "cluster" } }, "op");
    await db.run(db.k.updateTable("build_envs").set({ enabled: 0 }).where("id", "=", "roomy"));
  }
});

test("under cluster capacity the pool counts no room on a node whose taint keeps workspace pods off", async () => {
  await createEnv(db, {
    id: "tainted", label: "Tainted", kind: "kubernetes", slots: 1,
    settings: { image: "autocraft:test", toolchainImages: { "rust-stable": "rust-stable:test" }, capacity: "cluster", workspaceSlots: 4, workspaceCpuRequest: "1", workspaceMemoryRequest: "1Gi" },
  }, "op");
  const knode = (name: string, cpu: string, taints?: { key: string; effect: string }[]): KNode => ({
    metadata: { name, labels: { "kubernetes.io/arch": "amd64" } }, spec: taints ? { taints } : undefined,
    status: { conditions: [{ type: "Ready", status: "True" }], allocatable: { cpu, memory: "8Gi" } },
  });
  // Room for one workspace on the node that takes them, for several on the one whose taint refuses them.
  const open = toCapNode(knode("node-open", "1500m")), refusing = toCapNode(knode("node-tainted", "8", [{ key: "dedicated", effect: "NoSchedule" }]));
  const view = (nodes: CapNode[]) => computeCapacity({ nodes, pods: [], quota: null, reservations: new Map(), settings: { archLabel: "amd64", nodeReserve: { cpu: 0, mem: 0 }, buildPriority: 0 } });
  state.capacity = async () => ({ cap: view([open, refusing]), tooLarge: () => null, hard: null, bounds: { rooms: [{ node: "node-open", room: { cpu: 1500, mem: 8 * 1024 ** 3 }, usable: true }, { node: "node-tainted", room: { cpu: 8000, mem: 8 * 1024 ** 3 }, usable: false }], hard: null, at: clock }, nodeMaxMem: null, runs: new Map(), cpuUse: null, held: new Map() });
  await updateEnv(db, "pods", { settings: { capacity: "fixed" } }, "op");
  try {
    const ids = [];
    for (let i = 0; i < 3; i++) ids.push(await createWorkspace(db, { repo: "open-app", baseSha: SHA, envId: "tainted", owner: "cli" }, clock));
    await pass();
    const states = await Promise.all(ids.map(async (id) => (await getWorkspace(db, id))!.state));
    assert.equal(states.filter((s) => s === "starting").length, 1, "only what the untainted node holds starts");
    assert.equal(states.filter((s) => s === "requested").length, 2, "the rest wait");
    const env = (await loadEnvs(db, { ids: ["tainted"] }))[0]!;
    const untaintedOnly = poolRoom(4, 0, view([open]), { cpu: 1000, mem: 1024 ** 3 }, false);
    assert.ok(workspaceSlotsOf(env) <= untaintedOnly, "the pool is sized to the untainted node's room alone");
  } finally {
    state.capacity = null;
    await updateEnv(db, "pods", { settings: { capacity: "cluster" } }, "op");
    await db.run(db.k.updateTable("build_envs").set({ enabled: 0 }).where("id", "=", "tainted"));
  }
});

test("a failing checkpoint keeps its schedule across another environment's pass", async () => {
  // The workspace is in "pods"; "mirrored" runs its pass in the same workspacePass.
  const id = await readyWorkspace();
  const pod = (await getWorkspace(db, id))!.pod;
  const reads = () => kube.execs.filter((a, i) => a[0] === "head" && kube.execPods[i] === pod).length;
  kube.checkpointFails = true;
  try {
    const before = reads();
    // Two checkpoint turns stay under IDLE_PARK_MS, so the workspace stays ready throughout.
    clock += CHECKPOINT_EVERY_MS + 60_000;
    await pass();
    assert.equal(reads(), before + 1, "the checkpoint is due");
    await pass();
    await pass();
    assert.equal(reads(), before + 1, "a failed checkpoint is not retried before its next turn, whatever the other environment's pass does");
    clock += CHECKPOINT_EVERY_MS + 60_000;
    await pass();
    assert.equal(reads(), before + 2, "it is tried again on its schedule");
    assert.equal((await getWorkspace(db, id))!.state, "ready");
  } finally {
    kube.checkpointFails = false;
    await endWorkspace(db, id, clock);
    await pass();
  }
});
