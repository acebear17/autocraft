// With workspace_wait_park, an item session's workspace gives its slot back while its task run waits for a gate build task and
// the pool has requests waiting, never while a Task Runner holds its call or a shell command runs in it; parked so, it stays
// parked while its next call is only queued and comes back once a Task Runner leases that call.
import assert from "node:assert/strict";
import { test } from "node:test";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";
import { writeSetting } from "../src/data/control/index.ts";
import { addWorkspaceCalls, markCalls } from "../src/data/build/index.ts";
import { insertSession, insertTask, moveTask, updateSession } from "../src/data/task/index.ts";
import { createEnv } from "../src/build/envs.ts";
import type { ExecResult, KPod, KubeApi } from "../src/build/kube-api.ts";
import { createTask } from "../src/build/tasks.ts";
import { queueWorkspaceCall } from "../src/build/workspace-call.ts";
import { workspacePass, WorkspaceState } from "../src/build/workspace-launch.ts";
import { workspaceEnvSelector } from "../src/build/workspace-pods.ts";
import { createWorkspace, getWorkspace, ITEM_SESSION_WORKSPACE_OWNER, moveWorkspace } from "../src/build/workspaces.ts";
import { LINT_STEP } from "../src/task/build-check.ts";

const matches = (labels: Record<string, string> | undefined, selector: string) => selector.split(",").every((kv) => labels?.[kv.split("=")[0]!] === kv.split("=")[1]);

class FakeKube implements KubeApi {
  pods = new Map<string, KPod>();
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
  async exec(): Promise<ExecResult> {
    return { exitCode: 2, stdout: Buffer.from("WS error usage unknown\n"), stderr: Buffer.alloc(0), truncated: false };
  }
}

test("a waiting run's workspace parks for a full pool, but not under a leased call or a running shell, and comes back on the lease", async () => {
  const db = await connectDb(":memory:");
  await writeSetting(db, "core_v2", "1");
  await writeSetting(db, "workspace_wait_park", "1");
  await db.script("INSERT INTO tracked_repos (name, pipeline) VALUES ('open-app', 1)");
  await putRepos(db, { name: "open-app", visibility: "public" });
  await createEnv(db, { id: "pods", label: "Pods", kind: "kubernetes", slots: 1, settings: { workspaceSlots: 1, image: "autocraft:test", toolchainImages: { "rust-stable": "rust-stable:test" } } }, "op");
  let clock = Date.now();
  const iso = () => new Date(clock).toISOString();
  const item = { repo: "open-app", number: 7 };
  const session = await insertSession(db, { item, form: "push", workspaceId: null, head: null, lastCallId: null, startedAt: iso() });
  const id = await createWorkspace(db, { repo: "open-app", baseSha: "a".repeat(40), envId: "pods", owner: `${ITEM_SESSION_WORKSPACE_OWNER} ${session.id}` }, clock);
  await updateSession(db, session.id, { workspaceId: String(id), head: "a".repeat(40) });
  const pod = `ws-${id}`;
  assert.ok(await moveWorkspace(db, id, ["requested"], "ready", { pod, pvc: pod, node: "node-a", base_commit: "b".repeat(40), volume_fresh: 0 }, clock));
  const kube = new FakeKube();
  const [k1, k2] = workspaceEnvSelector("pods").split(",").map((kv) => kv.split("="));
  kube.pods.set(pod, {
    metadata: { name: pod, labels: { [k1![0]!]: k1![1]!, [k2![0]!]: k2![1]!, "craft.build/workspace": String(id) } },
    spec: { nodeName: "node-a" },
    status: { phase: "Running", containerStatuses: [{ name: "ws", ready: true, state: { running: { startedAt: iso() } } }] },
  } as KPod);
  const task = await insertTask(db, { item, kind: "fix", scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: "a".repeat(40) }, iso());
  assert.ok(await moveTask(db, task.id, ["queued"], { state: "running", at: iso() }));
  // Two other items' workspaces wait for the one slot: the pool is full.
  for (const _ of [1, 2]) await createWorkspace(db, { repo: "open-app", baseSha: "c".repeat(40), envId: "pods", owner: "cli" }, clock);

  const state = new WorkspaceState();
  const pass = async () => {
    await workspacePass({ db, api: kube, defaultImage: null, log: () => {}, now: () => clock }, state);
    await state.idle();
  };
  const stateOf = async () => (await getWorkspace(db, id))!.state;
  const call = () => queueWorkspaceCall(db, { workspaceId: id, promptId: "workspace.try", promptVersion: "1", model: "opus", tier: "top", effort: "medium", stdin: "x", timeoutSeconds: 600, maxTurns: 5, items: [] });
  const setCall = async (callId: number, s: "leased" | "done" | "queued") =>
    await db.run(db.k.updateTable("remote_calls").set({ state: s, queued_since: s === "queued" ? clock : null }).where("id", "=", callId));

  // The session's call is leased while the run's gate build task waits in the build queue.
  const turn = await call();
  await setCall(turn, "leased");
  await createTask(db, { step: LINT_STEP, repo: item.repo, number: item.number, headSha: "a".repeat(40), baseSha: "a".repeat(40), requires: { os: "linux", toolchains: ["rust-stable"] }, plan: [{ name: "t", cmd: ["true"], network: "none", timeoutSec: 60 }] });
  clock += 5 * 60_000;
  await pass();
  assert.equal(await stateOf(), "ready", "a leased call's session may make tool calls in it");

  // The call is done, but a shell command still runs in the pod.
  await setCall(turn, "done");
  const [shell] = await addWorkspaceCalls(db, [{ workspace_id: id, n: 1, tool: "shell", args: "{}", state: "running", result: null, created_at: iso(), started_at: iso(), deadline_at: new Date(clock + 3600_000).toISOString(), finished_at: null, run_id: null }]);
  clock += 2 * 60_000;
  await pass();
  assert.equal(await stateOf(), "ready", "a running command keeps its pod");

  await markCalls(db, [{ id: shell!, set: { state: "done", finished_at: iso() } }]);
  await pass();
  const w = (await getWorkspace(db, id))!;
  assert.equal(w.state, "parked", "the gate wait gives the slot back to the items waiting for one");
  assert.equal(w.pvc, pod, "the volume stays for the resume");
  assert.ok(!kube.pods.has(pod), "the pod is deleted");

  // The next turn's call is only queued: the workspace stays parked while the pool is full.
  const next = await call();
  await setCall(next, "queued");
  await pass();
  assert.equal(await stateOf(), "parked", "a queued call does not take a slot back while others wait for one");

  // A Task Runner leases it: the workspace comes back for the session's tool calls.
  await setCall(next, "leased");
  await pass();
  assert.notEqual(await stateOf(), "parked", "the lease resumes it");
  await db.close();
});
