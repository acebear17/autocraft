// fetch_dependencies against a fake Kubernetes API: a workspace whose environment has no crate mirror is refused before
// any pod is made; with one, the fetch pod runs on the workspace's volume with network `mirror` and the mirror's
// hostAliases, and the tool returns the Cargo.lock diff against the base commit (git run on a local checkout standing in
// for /work/src) and deletes the pod. A Node workspace's seed fetches its packages in a pod of the fetch class, with or without a
// crate mirror, and only then installs them offline in the workspace pod. The seed's fetch runs beside the model call: a shell
// call waits for it and returns its failure, a read does not wait. A cold tree with a Cargo.lock needs its crates fetched. The
// harness takes the launcher's seed fetch as the seed's own, and a tree left without crates and a mirror says so once per run.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { createEnv } from "../src/build/envs.ts";
import type { ExecOptions, ExecResult, KPod, KubeApi } from "../src/build/kube-api.ts";
import { WorkspaceSession } from "../src/build/workspace-tools.ts";
import { createWorkspace, getWorkspace, moveWorkspace } from "../src/build/workspaces.ts";
import { adoptLauncherFetches, adoptSeedFetches, dropSeedFetch, FETCH_CALL_MS, NO_MIRROR_NOTE, recordNoFetch, recordNoMirror, recordSeedFetch, runMirrorPod, seedFetchIdle, seedFetchNeed, seedFetchSettled, seedFetchWait, startSeedFetch, touchesCargoLock } from "../src/build/workspace-fetch.ts";
import { holderId } from "../src/build/holder.ts";
import { markCalls } from "../src/data/build/index.ts";
import { FencedError, isFenced } from "../src/db/fence.ts";
import { fetchIfNeeded } from "../src/task/workspace.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";
import { SCRATCH } from "./scratch.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "workspace-fetch-"));
process.env.AUTOCRAFT_FIXUP_DIR = join(dir, "fixups");
const src = join(dir, "src");
mkdirSync(src);
const git = (...args: string[]) => spawnSync("git", ["-C", src, ...args], { encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" } });
git("init", "-q");
writeFileSync(join(src, "Cargo.lock"), "version = 4\n");
writeFileSync(join(src, "Cargo.toml"), "[package]\nname = \"app\"\n");
git("add", ".");
git("commit", "-q", "-m", "base");
const base = git("rev-parse", "HEAD").stdout.trim();
// AutoCraft's clone of the repo, where whether the Cargo.lock files changed is read.
mkdirSync(join(dir, "fixups"));
spawnSync("git", ["clone", "-q", "--bare", src, join(dir, "fixups", "open-app")], { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });

const db = await connectDb(join(dir, "ws.db"));
after(async () => await db.close());

type Spec = { metadata: { name: string; labels: Record<string, string> }; spec: { hostAliases?: { ip: string }[]; volumes: { persistentVolumeClaim?: { claimName: string } }[]; containers: { command: string[] }[] } };

class FakeKube implements Partial<KubeApi> {
  created: Spec[] = [];
  /** How the fetch pods end. */
  fetchStatus: KPod["status"] = { phase: "Succeeded", containerStatuses: [{ name: "fetch", state: { terminated: { exitCode: 0 } } }] };
  readonly live = new Map<string, Spec>();
  async listPods(_ns: string, selector: string): Promise<KPod[]> {
    if (selector.includes("craft.build/workspace=")) {
      const id = selector.split("craft.build/workspace=")[1]!;
      return [{ metadata: { name: `ws-${id}`, labels: { "craft.build/workspace": id } }, status: { phase: "Running" } } as KPod];
    }
    return [...this.live.values()].map((p) => ({
      metadata: { name: p.metadata.name, labels: p.metadata.labels },
      status: this.fetchStatus,
    }) as KPod);
  }
  async createPod(_ns: string, pod: object): Promise<void> {
    const p = pod as Spec;
    this.created.push(p);
    this.events.push(`pod ${p.metadata.labels["craft.build/network"]}`);
    this.live.set(p.metadata.name, p);
    // What cargo fetch does to the checkout on the volume.
    appendFileSync(join(src, "Cargo.lock"), "\n[[package]]\nname = \"itoa\"\nversion = \"1.0.11\"\n");
  }
  async deletePod(_ns: string, name: string): Promise<void> {
    this.live.delete(name);
  }
  async podLog(): Promise<string> {
    return "    Locking 1 package to latest compatible version\n";
  }
  readonly events: string[] = [];
  async exec(_ns: string, _pod: string, _c: string, argv: string[], _o: ExecOptions): Promise<ExecResult> {
    this.events.push(`exec ${argv.join(" ")}`);
    if (argv[0] === "sh") return { exitCode: 0, stdout: Buffer.from("Packages: +12\n"), stderr: Buffer.alloc(0), truncated: false };
    assert.equal(argv[0], "git");
    const r = spawnSync("git", argv.slice(1).map((a) => (a === "/work/src" ? src : a)), { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
    return { exitCode: r.status, stdout: r.stdout, stderr: r.stderr, truncated: false };
  }
}
const kube = new FakeKube();
const api = kube as unknown as KubeApi;

const settings = { image: "autocraft:test", toolchainImages: { "rust-stable": "toolchain:test", "node-24": "node:test" } };
await createEnv(db, { id: "plain", label: "Plain", kind: "kubernetes", slots: 2, settings }, "op");
await createEnv(db, { id: "mirrored", label: "Mirrored", kind: "kubernetes", slots: 2, settings: { ...settings, crateMirror: "10.43.0.9" } }, "op");
await db.script("INSERT INTO tracked_repos (name, pipeline) VALUES ('open-app', 1)");
await putRepos(db, { name: "open-app" });

const workspace = async (envId: string): Promise<number> => {
  const id = await createWorkspace(db, { repo: "open-app", baseSha: base, envId, owner: "test" });
  await moveWorkspace(db, id, ["requested"], "ready", { pod: `ws-${id}`, pvc: `ws-${id}`, base_commit: base });
  return id;
};
const call = async (ws: number, args: unknown) => (await callRow(ws, args)).r;
/** A fetch_dependencies call: its result and what its row stores. */
const callRow = async (ws: number, args: unknown) => {
  const row = Number((await db.get(db.k.insertInto("workspace_calls")
    .values({ workspace_id: ws, tool: "fetch_dependencies", args: JSON.stringify(args), state: "queued", created_at: new Date().toISOString() }).returning("id")))!.id);
  const r = await new WorkspaceSession(db, api, ws).call("fetch_dependencies", args, row);
  const stored = JSON.parse((await db.get(db.k.selectFrom("workspace_calls").select("result").where("id", "=", row)))!.result!) as { infra?: boolean; layer?: string };
  return { r, stored };
};

test("fetch_dependencies refuses without a crate mirror and returns the Cargo.lock diff through one", async () => {
  const plain = await workspace("plain");
  const no = await call(plain, {});
  assert.ok(no.isError && /no crate mirror/.test(no.text), no.text);
  assert.equal(kube.created.length, 0, "no pod is made without a mirror");

  const ws = await workspace("mirrored");
  const r = await call(ws, {});
  assert.ok(!r.isError, r.text);
  assert.match(r.text, /\+name = "itoa"/);
  assert.equal(kube.created.length, 1);
  const pod = kube.created[0]!;
  assert.equal(pod.metadata.labels["craft.build/network"], "mirror");
  assert.equal(pod.spec.hostAliases?.[0]?.ip, "10.43.0.9");
  assert.ok(pod.spec.volumes.some((v) => v.persistentVolumeClaim?.claimName === `ws-${ws}`), "the pod mounts the workspace's volume");
  assert.equal(kube.live.size, 0, "the fetch pod is deleted afterwards");
});

test("a fetch the crate mirror failed is marked as the network's failure on its row; cargo refusing the change is not", async () => {
  const ws = await workspace("mirrored");
  const ok = kube.fetchStatus;
  try {
    kube.fetchStatus = { phase: "Failed", initContainerStatuses: [{ name: "mirror-wait", state: { terminated: { exitCode: 1 } } }] };
    const down = await callRow(ws, {});
    assert.ok(down.r.isError && /crate mirror did not accept connections/.test(down.r.text), down.r.text);
    assert.equal(down.stored.infra, true);
    assert.equal(down.stored.layer, "network");
    assert.equal("infra" in down.r, false, "the session gets the text, the row keeps the mark");

    kube.fetchStatus = { phase: "Failed", containerStatuses: [{ name: "fetch", state: { terminated: { exitCode: 101 } } }] };
    const refused = await callRow(ws, {});
    assert.ok(refused.r.isError && /cargo fetch exited 101/.test(refused.r.text), refused.r.text);
    assert.equal(refused.stored.infra, undefined, "cargo's own failure is the change's");
  } finally {
    kube.fetchStatus = ok;
  }
});

test("a mirror pod that never ends is given up on and deleted once its limitMs passes, well before FETCH_CALL_MS", async () => {
  const ws = await workspace("mirrored");
  const ok = kube.fetchStatus;
  try {
    kube.fetchStatus = { phase: "Running", startTime: new Date(0).toISOString() };
    const row = Number((await db.get(db.k.insertInto("workspace_calls")
      .values({ workspace_id: ws, tool: "upstream_clone", args: "{}", state: "running", created_at: new Date().toISOString() }).returning("id")))!.id);
    const created = kube.created.length;
    let clock = 0;
    const now = () => (clock += 15_000);
    const limitMs = 270_000;
    const r = await runMirrorPod(db, api, ws, row, ["true"], { pollMs: 1, limitMs, now });
    assert.ok("text" in r && r.isError, JSON.stringify(r));
    assert.match(r.text, /did not end within 270 s/);
    assert.equal(kube.created.length, created + 1, "the pod was made");
    assert.equal(kube.live.size, 0, "the pod that never ended is deleted");
    assert.ok(clock > limitMs, "it waited out its limit");
    assert.ok(clock < FETCH_CALL_MS / 2, "it gave up well before the dependency fetch's limit");
  } finally {
    kube.fetchStatus = ok;
  }
});

test("a Node workspace's seed fetches the lockfile's packages in a fetch-class pod, then installs them offline in the workspace pod", async () => {
  const id = await workspace("plain");
  await moveWorkspace(db, id, ["ready"], "ready", { toolchain: "node-24" });
  kube.created.length = 0;
  kube.events.length = 0;
  const r = await fetchIfNeeded({ db, api, log: () => {} }, (await getWorkspace(db, id))!, base);
  assert.equal(r.state, "started", JSON.stringify(r));
  assert.equal(await seedFetchWait(db, id), null, "the fetch succeeded");
  assert.deepEqual(kube.events.map((e) => e.split(" ").slice(0, 2).join(" ")), ["exec git", "exec git", "pod fetch", "exec sh"], "package.json is compared with the base, then the fetch pod runs, the install after it");
  const pod = kube.created[0]!;
  assert.equal(pod.spec.hostAliases, undefined, "a fetch-class pod does not go through the crate mirror");
  const fetch = pod.spec.containers[0]!.command.join(" ");
  assert.match(fetch, /pnpm fetch --frozen-lockfile/);
  assert.doesNotMatch(fetch, /pnpm install/, "with package.json unchanged, nothing is resolved or installed where the network is");
  assert.match(kube.events[3]!, /pnpm install --offline --frozen-lockfile/);
  assert.doesNotMatch(kube.events[3]!, /pnpm fetch/);
});

test("a shell call made while the seed's fetch runs waits for it and returns its failure; a read does not wait", async () => {
  const id = await workspace("mirrored");
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const slow = Object.create(api) as KubeApi;
  slow.createPod = async () => {
    await gate;
    throw new Error("no room on any node");
  };
  await startSeedFetch(db, slow, (await getWorkspace(db, id))!, "/work/src");
  const queue = async (tool: string, args: object) => Number((await db.get(db.k.insertInto("workspace_calls")
    .values({ workspace_id: id, tool, args: JSON.stringify(args), state: "running", created_at: new Date().toISOString() }).returning("id")))!.id);
  const session = new WorkspaceSession(db, slow, id);
  let shellDone = false;
  const shell = session.call("shell", { command: "cargo build" }, await queue("shell", { command: "cargo build" })).finally(() => { shellDone = true; });
  await session.call("read", { path: "/work/src/Cargo.toml" }, await queue("read", { path: "/work/src/Cargo.toml" }));
  assert.equal(shellDone, false, "the read ran while the shell call still waits for the fetch");
  release();
  const r = await shell;
  assert.ok(r.isError, r.text);
  assert.match(r.text, /^not run: .*dependencies failed/);
  assert.match(r.text, /fetching the crates .* failed at seed.*no room on any node/s);
});

test("a sibling call is told at once that the seed's fetch still runs while the workspace's own call waits; a fetch past its deadline holds no call", async () => {
  const id = await workspace("mirrored");
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const slow = Object.create(api) as KubeApi;
  slow.createPod = async () => {
    await gate;
    throw new Error("no room on any node");
  };
  await startSeedFetch(db, slow, (await getWorkspace(db, id))!, "/work/src");
  const queue = async () => Number((await db.get(db.k.insertInto("workspace_calls")
    .values({ workspace_id: id, tool: "shell", args: JSON.stringify({ command: "cargo test" }), state: "running", created_at: new Date().toISOString() }).returning("id")))!.id);
  const session = new WorkspaceSession(db, slow, id);
  let ownDone = false;
  const own = session.call("shell", { command: "cargo test" }, await queue()).finally(() => { ownDone = true; });
  const sibling = await session.call("shell", { command: "cargo test" }, await queue(), { sibling: true });
  assert.ok(sibling.isError, sibling.text);
  assert.match(sibling.text, /^not run: the workspace's dependency install is still running/);
  assert.equal(ownDone, false, "the workspace's own call still waits for the fetch");

  // Past the fetch's deadline the calls that waited are told so, and later calls run as the workspace is.
  const later = () => Date.now() + 60 * 60_000;
  assert.match((await seedFetchWait(db, id, { now: later })) ?? "", /^not run: .*did not finish within \d+ min/);
  assert.equal(await seedFetchWait(db, id, { now: later }), null, "once told, a call no longer waits for a fetch past its deadline");

  release();
  assert.match((await own).text, /^not run: .*dependencies failed/);
});

test("a reseed waits for the workspace's running seed fetch, in this process or another, until it ends or passes its deadline", async () => {
  const polls = () => new Promise((r) => setTimeout(r, 40));
  // This process's fetch: the wait holds until the fetch has ended and marked its row.
  const id = await workspace("mirrored");
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const slow = Object.create(api) as KubeApi;
  slow.createPod = async () => {
    await gate;
    throw new Error("no room on any node");
  };
  await startSeedFetch(db, slow, (await getWorkspace(db, id))!, "/work/src");
  let told = 0;
  let settled = false;
  const wait = seedFetchSettled(db, id, { pollMs: 5, onWait: () => { told++; } }).finally(() => { settled = true; });
  await polls();
  assert.equal(settled, false, "the wait holds while the fetch runs");
  release();
  assert.equal(await wait, true, "it says it waited");
  assert.equal(told, 1, "the wait is told once");

  // Another process's fetch, seen only through its running row.
  const other = await workspace("mirrored");
  const seed = async (deadline: number) => Number((await db.get(db.k.insertInto("workspace_calls")
    .values({ workspace_id: other, tool: "seed", args: JSON.stringify({ fetch: "/work/src" }), state: "running", created_at: new Date().toISOString(), deadline_at: new Date(Date.now() + deadline).toISOString() }).returning("id")))!.id);
  const row = await seed(60_000);
  settled = false;
  const held = seedFetchSettled(db, other, { pollMs: 5 }).finally(() => { settled = true; });
  await polls();
  assert.equal(settled, false, "the wait holds while another process's fetch row runs");
  await markCalls(db, [{ id: row, set: { state: "done", finished_at: new Date().toISOString() } }]);
  assert.equal(await held, true);

  // A row left by a process that died stops holding at its deadline.
  const dead = await seed(-1000);
  assert.equal(await seedFetchSettled(db, other, { pollMs: 5 }), false, "a row past its deadline does not hold the reseed");
  await markCalls(db, [{ id: dead, set: { state: "failed", finished_at: new Date().toISOString() } }]);

  // A stopped task gives up the wait while the fetch still runs.
  const live = await seed(60_000);
  let calls = 0;
  const stop = async () => { if (++calls > 1) throw new Error("the task was cancelled"); };
  await assert.rejects(seedFetchSettled(db, other, { pollMs: 5, stop }), /cancelled/);
  assert.ok(calls > 1, "the stop is checked again on a later poll");
  await markCalls(db, [{ id: live, set: { state: "done", finished_at: new Date().toISOString() } }]);
});

test("a reseed does not wait for a seed fetch whose job exited: its fetch pod is deleted and its row failed; a live job's fetch still holds it", async () => {
  const polls = () => new Promise((r) => setTimeout(r, 40));
  const deadPid = spawnSync("true").pid!;
  const seedRow = async (ws: number, heldBy: string) => Number((await db.get(db.k.insertInto("workspace_calls")
    .values({ workspace_id: ws, tool: "seed", args: JSON.stringify({ fetch: "/work/src" }), state: "running", created_at: new Date().toISOString(), deadline_at: new Date(Date.now() + 60 * 60_000).toISOString(), held_by: heldBy }).returning("id")))!.id);
  const rowOf = async (row: number) => (await db.get(db.k.selectFrom("workspace_calls").select(["state", "result"]).where("id", "=", row)))!;
  const fakePod = (ws: number, row: number) => {
    const name = `ws-${ws}-fetch-${row}`;
    kube.live.set(name, { metadata: { name, labels: { "craft.build/workspace-fetch": String(ws) } }, spec: { volumes: [], containers: [] } });
    return name;
  };

  // A Rust workspace's row left by a job that exited on this machine.
  const id = await workspace("mirrored");
  const orphan = await seedRow(id, holderId(deadPid));
  const pod = fakePod(id, orphan);
  assert.equal(await seedFetchSettled(db, id, { api, pollMs: 5 }), false, "the reseed does not wait for it");
  assert.equal(kube.live.has(pod), false, "its fetch pod is deleted");
  const ended = await rowOf(orphan);
  assert.equal(ended.state, "failed");
  assert.match(ended.result ?? "", /exited before the workspace was reseeded/);

  // A row that names this process's own holder id but runs no fetch here was left by an earlier process with the same pid.
  const stale = await seedRow(id, holderId());
  const stalePod = fakePod(id, stale);
  assert.equal(await seedFetchSettled(db, id, { api, pollMs: 5 }), false, "the reseed does not wait for it");
  assert.equal(kube.live.has(stalePod), false, "its fetch pod is deleted");
  assert.equal((await rowOf(stale)).state, "failed");

  // Rows a live job holds still hold the wait: a fetch this process runs, and one another live process on this machine runs.
  const mine = await workspace("mirrored");
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const slow = Object.create(api) as KubeApi;
  slow.createPod = async () => {
    await gate;
    throw new Error("no room on any node");
  };
  const ownRow = await startSeedFetch(db, slow, (await getWorkspace(db, mine))!, "/work/src");
  let settled = false;
  const ownWait = seedFetchSettled(db, mine, { api, pollMs: 5 }).finally(() => { settled = true; });
  await polls();
  assert.equal(settled, false, "this process's own fetch holds the reseed");
  assert.equal((await rowOf(ownRow)).state, "running");
  release();
  assert.equal(await ownWait, true);
  const live = await seedRow(id, holderId(process.ppid));
  settled = false;
  const wait = seedFetchSettled(db, id, { api, pollMs: 5 }).finally(() => { settled = true; });
  await polls();
  assert.equal(settled, false, "a live job's fetch holds the reseed");
  assert.equal((await rowOf(live)).state, "running");
  await markCalls(db, [{ id: live, set: { state: "done", finished_at: new Date().toISOString() } }]);
  assert.equal(await wait, true);

  // A Node workspace's orphan row holds the wait while an offline install still runs in the workspace pod.
  const node = await workspace("plain");
  await moveWorkspace(db, node, ["ready"], "ready", { toolchain: "node-24" });
  let installing = true;
  const probes: string[] = [];
  const probing = Object.create(api) as KubeApi;
  probing.exec = async (_ns, _pod, _c, argv) => {
    probes.push(argv.join(" "));
    return { exitCode: installing ? 0 : 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), truncated: false };
  };
  const nodeOrphan = await seedRow(node, holderId(deadPid));
  settled = false;
  const nodeWait = seedFetchSettled(db, node, { api: probing, pollMs: 5 }).finally(() => { settled = true; });
  await polls();
  assert.equal(settled, false, "the install still running holds the reseed");
  assert.equal((await rowOf(nodeOrphan)).state, "running");
  assert.ok(probes.length > 0 && probes.every((p) => /install --offline/.test(p)), "the workspace pod is checked for the install");
  installing = false;
  assert.equal(await nodeWait, true);
  assert.equal((await rowOf(nodeOrphan)).state, "failed", "once the install has ended, the row is failed");

  // Another process takes the row over while it is being released: its row is left running, and its fetch pod is not touched.
  const taken = await workspace("plain");
  await moveWorkspace(db, taken, ["ready"], "ready", { toolchain: "node-24" });
  const takenRow = await seedRow(taken, holderId(deadPid));
  const takeover = Object.create(api) as KubeApi;
  takeover.exec = async () => {
    await markCalls(db, [{ id: takenRow, set: { held_by: "another-machine:1" } }]);
    return { exitCode: 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), truncated: false };
  };
  settled = false;
  const takenWait = seedFetchSettled(db, taken, { api: takeover, pollMs: 5 }).finally(() => { settled = true; });
  await polls();
  assert.equal(settled, false, "the row another process took over holds the reseed");
  const after = await rowOf(takenRow);
  assert.equal(after.state, "running", "the release does not fail a row it no longer holds");
  await markCalls(db, [{ id: takenRow, set: { state: "done", finished_at: new Date().toISOString() } }]);
  assert.equal(await takenWait, true);

  // A Node workspace that is not ready has no pod to check: the row keeps the wait, and the log says why.
  const parked = await workspace("plain");
  await moveWorkspace(db, parked, ["ready"], "parked", { toolchain: "node-24" });
  const parkedRow = await seedRow(parked, holderId(deadPid));
  const said: string[] = [];
  settled = false;
  const parkedWait = seedFetchSettled(db, parked, { api: probing, pollMs: 5, log: (l) => said.push(l) }).finally(() => { settled = true; });
  await polls();
  assert.equal(settled, false, "a row in a workspace with no pod to check holds the reseed");
  assert.equal((await rowOf(parkedRow)).state, "running");
  assert.equal(said.length, 1, "the reason is logged once, however often the row is read");
  assert.match(said[0]!, new RegExp(`row ${parkedRow}.*parked`));
  await markCalls(db, [{ id: parkedRow, set: { state: "done", finished_at: new Date().toISOString() } }]);
  assert.equal(await parkedWait, true);

  // A failed pod delete keeps the wait and is logged once; when it works again the row is released.
  const flaky = await workspace("mirrored");
  const flakyRow = await seedRow(flaky, holderId(deadPid));
  const flakyPod = fakePod(flaky, flakyRow);
  let broken = true;
  const deleting = Object.create(api) as KubeApi;
  deleting.deletePod = async (ns, name) => {
    if (broken) throw new Error("pods is forbidden");
    await api.deletePod(ns, name);
  };
  const flakyLog: string[] = [];
  settled = false;
  const flakyWait = seedFetchSettled(db, flaky, { api: deleting, pollMs: 5, log: (l) => flakyLog.push(l) }).finally(() => { settled = true; });
  await polls();
  assert.equal(settled, false, "a pod that cannot be deleted keeps the wait");
  assert.equal((await rowOf(flakyRow)).state, "running");
  assert.equal(flakyLog.length, 1);
  assert.match(flakyLog[0]!, /pods is forbidden/);
  broken = false;
  assert.equal(await flakyWait, true);
  assert.equal(kube.live.has(flakyPod), false);
  assert.equal((await rowOf(flakyRow)).state, "failed");

  // A fenced error is not swallowed: the process has lost its lease.
  const fenced = await workspace("mirrored");
  const fencedRow = await seedRow(fenced, holderId(deadPid));
  fakePod(fenced, fencedRow);
  const fencing = Object.create(api) as KubeApi;
  fencing.deletePod = async () => { throw new FencedError("another copy took over"); };
  await assert.rejects(seedFetchSettled(db, fenced, { api: fencing, pollMs: 5 }), isFenced);
  await markCalls(db, [{ id: fencedRow, set: { state: "done", finished_at: new Date().toISOString() } }]);
});

test("the launcher takes over its own seed fetch row that a launcher on another machine left running; a job's row stays with the job", async () => {
  const rowOf = async (row: number) => (await db.get(db.k.selectFrom("workspace_calls").select(["state", "held_by", "deadline_at", "args"]).where("id", "=", row)))!;
  /** A running seed row as `launcher` (or a job) records it, but held by `heldBy`, a process that is not this one. */
  const leftRow = async (ws: number, heldBy: string, launcher: boolean) => {
    const recorded = await recordSeedFetch(db, ws, "/work/src", launcher ? { launcher: true } : {});
    const { args } = await rowOf(recorded);
    await dropSeedFetch(db, recorded, "stands in for another process's row");
    const iso = new Date().toISOString();
    return Number((await db.get(db.k.insertInto("workspace_calls")
      .values({ workspace_id: ws, tool: "seed", args, state: "running", created_at: iso, started_at: iso, deadline_at: new Date(Date.now() + 60_000).toISOString(), held_by: heldBy }).returning("id")))!.id);
  };
  const launched = await workspace("mirrored");
  const jobs = await workspace("mirrored");
  const launcherRow = await leftRow(launched, "elsewhere-node:1", true);
  const jobRow = await leftRow(jobs, "elsewhere-node:2", false);
  const jobBefore = await rowOf(jobRow);
  const launcherBefore = await rowOf(launcherRow);
  const podsOf = (ws: number) => kube.created.filter((p) => p.metadata.labels["craft.build/workspace-fetch"] === String(ws)).length;

  // A relay cannot tell that a holder on another machine is gone.
  await adoptSeedFetches(db, api, launched);
  assert.equal((await rowOf(launcherRow)).held_by, "elsewhere-node:1", "the relay leaves the row to its holder");

  await adoptLauncherFetches(db, api, [launched, jobs]);
  const taken = await rowOf(launcherRow);
  assert.equal(taken.held_by, holderId(), "the launcher holds the row now");
  assert.ok(taken.deadline_at! > launcherBefore.deadline_at!, "with a later deadline");
  assert.equal(await seedFetchWait(db, launched), null, "the fetch ran again on the same row and succeeded");
  assert.equal((await rowOf(launcherRow)).state, "done");
  assert.equal(podsOf(launched), 1);
  assert.deepEqual(await rowOf(jobRow), jobBefore, "the job's row is left as it was");
  assert.equal(podsOf(jobs), 0, "and no fetch ran for it");

  // A row this launcher runs is its own: a later pass starts nothing beside it.
  const own = await recordSeedFetch(db, launched, "/work/src", { launcher: true });
  await adoptLauncherFetches(db, api, [launched]);
  assert.equal(podsOf(launched), 1);
  assert.equal((await rowOf(own)).state, "running");
  await dropSeedFetch(db, own, "the test is done with it");

  // A job's relay that takes over a launcher row left on its machine makes it the job's: the launcher leaves it alone afterwards.
  const relayed = await workspace("mirrored");
  const relayedRow = await leftRow(relayed, holderId(spawnSync("true").pid!), true);
  await adoptSeedFetches(db, api, relayed);
  assert.equal(await seedFetchWait(db, relayed), null);
  assert.doesNotMatch((await rowOf(relayedRow)).args, /launcher/, "the relay's takeover drops the launcher's mark");
});

test("the launcher's takeover fails a marked row a later seed row superseded, in a ready workspace only, and does not fetch it again", async () => {
  const rowOf = async (row: number) => (await db.get(db.k.selectFrom("workspace_calls").select(["state", "held_by", "result"]).where("id", "=", row)))!;
  /** A running launcher row held by a process that is not this one. */
  const leftRow = async (ws: number) => {
    const recorded = await recordSeedFetch(db, ws, "/work/src", { launcher: true });
    const args = (await db.get(db.k.selectFrom("workspace_calls").select("args").where("id", "=", recorded)))!.args;
    await dropSeedFetch(db, recorded, "stands in for another process's row");
    const iso = new Date().toISOString();
    return Number((await db.get(db.k.insertInto("workspace_calls")
      .values({ workspace_id: ws, tool: "seed", args, state: "running", created_at: iso, started_at: iso, deadline_at: new Date(Date.now() + 60_000).toISOString(), held_by: "elsewhere-node:1" }).returning("id")))!.id);
  };
  const podsOf = (ws: number) => kube.created.filter((p) => p.metadata.labels["craft.build/workspace-fetch"] === String(ws)).length;

  // A workspace that is not ready is left alone, its rows included.
  const parked = await workspace("mirrored");
  const parkedRow = await leftRow(parked);
  await moveWorkspace(db, parked, ["ready"], "parked");
  await adoptLauncherFetches(db, api, [parked]);
  assert.equal((await rowOf(parkedRow)).state, "running");

  // A later seed row whose fetch already succeeded: the earlier row is failed, naming the launcher, and no fetch runs for it.
  const later = await workspace("mirrored");
  const laterRow = await leftRow(later);
  const done = await recordSeedFetch(db, later, "/work/src", { launcher: true });
  await markCalls(db, [{ id: done, set: { state: "done", finished_at: new Date().toISOString() } }]);
  await adoptLauncherFetches(db, api, [later]);
  const failed = await rowOf(laterRow);
  assert.equal(failed.state, "failed");
  assert.match(failed.result!, /launcher restarted/);
  assert.equal(podsOf(later), 0);

  // A Node workspace's row waits while the earlier launcher's offline install still runs in the workspace pod, or the check cannot tell.
  const node = await workspace("plain");
  await moveWorkspace(db, node, ["ready"], "ready", { toolchain: "node-24" });
  const nodeRow = await leftRow(node);
  let probe = 0;
  const probing = Object.create(api) as KubeApi;
  probing.exec = async (ns, pod, c, argv, o) => {
    if (!argv.join(" ").includes("/proc/")) return await api.exec(ns, pod, c, argv, o);
    return { exitCode: probe, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), truncated: false };
  };
  const errors: unknown[] = [];
  await adoptLauncherFetches(db, probing, [node], { fail: (_id, e) => errors.push(e) });
  assert.equal((await rowOf(nodeRow)).held_by, "elsewhere-node:1", "the row stays with its holder while the install runs");
  assert.equal(podsOf(node), 0, "and no second fetch starts beside it");
  probe = 3;
  await adoptLauncherFetches(db, probing, [node], { fail: (_id, e) => errors.push(e) });
  assert.equal((await rowOf(nodeRow)).held_by, "elsewhere-node:1", "a check that cannot tell keeps the row too");
  assert.equal(errors.length, 1);
  assert.match(String(errors[0]), /could not tell/);
  probe = 1;
  await adoptLauncherFetches(db, probing, [node]);
  assert.equal((await rowOf(nodeRow)).held_by, holderId(), "once no install runs, the launcher takes the row over");
  assert.equal(await seedFetchWait(db, node), null);
  assert.equal((await rowOf(nodeRow)).state, "done");
  assert.equal(podsOf(node), 1);
});

test("a cold tree with a Cargo.lock needs its crates fetched; one warm at the same Cargo.lock does not, unless its checkpoint changed one", async () => {
  const cold = (await getWorkspace(db, await workspace("mirrored")))!;
  assert.equal(cold.warm_commit, null);
  assert.equal(await seedFetchNeed(db, cold, base), "fetch", "a cold volume holds none of the crates");
  assert.equal(await seedFetchNeed(db, (await getWorkspace(db, await workspace("plain")))!, base), "no-mirror");

  const warm = { ...cold, warm_commit: base };
  assert.equal(await seedFetchNeed(db, warm, base), "unchanged", "the warm version's crates are the tree's");
  const lockDiff = "diff --git a/Cargo.lock b/Cargo.lock\n--- a/Cargo.lock\n+++ b/Cargo.lock\n@@ -1 +1,2 @@\n version = 4\n+x\n";
  const readmeDiff = "diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-Cargo.lock\n+Cargo.lock\n";
  assert.ok(touchesCargoLock(Buffer.from(lockDiff)));
  assert.ok(touchesCargoLock("diff --git a/crates/x/Cargo.lock b/crates/x/Cargo.lock\nnew file mode 100644\n--- /dev/null\n+++ b/crates/x/Cargo.lock\n"));
  assert.ok(!touchesCargoLock(readmeDiff), "a file that only mentions Cargo.lock is not one");
  assert.equal(await seedFetchNeed(db, warm, base, { lockChanged: touchesCargoLock(lockDiff) }), "fetch", "a checkpoint that changed a Cargo.lock needs a fetch");
});

test("before a reseed, the workspace's running seed fetch is waited for until it ends or passes its deadline", async () => {
  const id = await workspace("mirrored");
  const row = await startSeedFetch(db, Object.assign(Object.create(api), { createPod: () => new Promise(() => {}) }) as KubeApi, (await getWorkspace(db, id))!, "/work/src");
  let idle = false;
  const waiting = seedFetchIdle(db, id, { pollMs: 10 }).then(() => { idle = true; });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(idle, false, "the fetch still runs");
  await db.script(`UPDATE workspace_calls SET state = 'done', finished_at = '${new Date().toISOString()}' WHERE id = ${row}`);
  await waiting;
  assert.equal(idle, true);

  const stuck = await workspace("mirrored");
  await startSeedFetch(db, Object.assign(Object.create(api), { createPod: () => new Promise(() => {}) }) as KubeApi, (await getWorkspace(db, stuck))!, "/work/src");
  await seedFetchIdle(db, stuck, { pollMs: 10, now: () => Date.now() + 60 * 60_000 });
});

test("the harness takes the launcher's seed fetch as its own; a tree without its crates and a crate mirror says so at the run's first command that needs them", async () => {
  const id = await workspace("mirrored");
  const w = (await getWorkspace(db, id))!;
  const row = await recordSeedFetch(db, id, "/work/src");
  const env = { db, api, log: () => {} };
  const pods = kube.created.length;
  assert.deepEqual(await fetchIfNeeded(env, w, base, { asSeeded: true }), { state: "started", row }, "the launcher's running fetch is the seed's");
  assert.equal(kube.created.length, pods, "no second fetch runs beside it");
  await db.script(`UPDATE workspace_calls SET state = 'done', finished_at = '${new Date().toISOString()}' WHERE id = ${row}`);
  assert.deepEqual(await fetchIfNeeded(env, w, base, { asSeeded: true }), { state: "unchanged" }, "nor after it ended");

  const bare = await workspace("plain");
  await recordNoMirror(db, bare, "/work/src");
  assert.deepEqual(await fetchIfNeeded(env, (await getWorkspace(db, bare))!, base, { asSeeded: true }), { state: "no-mirror" });
  const session = new WorkspaceSession(db, api, bare);
  const texts: string[] = [];
  for (let i = 0; i < 2; i++) {
    const n = Number((await db.get(db.k.insertInto("workspace_calls")
      .values({ workspace_id: bare, tool: "fetch_dependencies", args: "{}", state: "queued", created_at: new Date().toISOString() }).returning("id")))!.id);
    texts.push((await session.call("fetch_dependencies", {}, n)).text);
  }
  assert.ok(texts[0]!.includes(NO_MIRROR_NOTE), texts[0]);
  assert.ok(!texts[1]!.includes(NO_MIRROR_NOTE), "told once per run");
});

test("a reseed records its tree's crate state, so the missing-crates note follows the current tree and not an earlier one's", async () => {
  const env = { db, api, log: () => {} };
  /** The text of the first fetch_dependencies call of a new session's run. */
  const firstCall = async (ws: number): Promise<string> => {
    const n = Number((await db.get(db.k.insertInto("workspace_calls")
      .values({ workspace_id: ws, tool: "fetch_dependencies", args: "{}", state: "queued", created_at: new Date().toISOString() }).returning("id")))!.id);
    return (await new WorkspaceSession(db, api, ws).call("fetch_dependencies", {}, n)).text;
  };

  // An earlier tree's crates were missing; the reseed's tree has the warm crates.
  const id = await workspace("plain");
  await recordNoMirror(db, id, "/work/src");
  const warm = { ...(await getWorkspace(db, id))!, warm_commit: base };
  assert.deepEqual(await fetchIfNeeded(env, warm, base), { state: "unchanged" });
  const text = await firstCall(id);
  assert.ok(!text.includes(NO_MIRROR_NOTE), text);
  assert.deepEqual(await fetchIfNeeded(env, warm, base, { asSeeded: true }), { state: "unchanged" }, "after a restart the seed's row is the reseed's");

  // And the reverse: an earlier tree had its crates; the reseed's tree misses them and has no mirror.
  const bare = await workspace("plain");
  await recordNoFetch(db, bare, "/work/src");
  const cold = (await getWorkspace(db, bare))!;
  assert.equal(cold.warm_commit, null);
  assert.deepEqual(await fetchIfNeeded(env, cold, base), { state: "no-mirror" });
  const told = await firstCall(bare);
  assert.ok(told.includes(NO_MIRROR_NOTE), told);

  // A fetch of the earlier tree failed in this process and no call reported it: the reseed's tree needs none.
  const failing = await workspace("mirrored");
  const broken = Object.create(api) as KubeApi;
  broken.createPod = async () => { throw new Error("no room on any node"); };
  const first = (await getWorkspace(db, failing))!;
  const row = await startSeedFetch(db, broken, first, "/work/src");
  const stateOf = async () => (await db.get(db.k.selectFrom("workspace_calls").select("state").where("id", "=", row)))!.state;
  for (let i = 0; i < 200 && await stateOf() === "running"; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(await stateOf(), "failed");
  await new Promise((r) => setTimeout(r, 20)); // the fetch's record is marked ended just after its row
  assert.deepEqual(await fetchIfNeeded(env, { ...first, warm_commit: base }, base), { state: "unchanged" });
  const stale = await firstCall(failing);
  assert.doesNotMatch(stale, /dependencies failed/);
});
