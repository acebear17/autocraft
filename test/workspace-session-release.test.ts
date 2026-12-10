// An item session's pushing workspace holds its pod only while its item has a live task: once the task ends, the next pass
// parks it (volume kept for the next task's resume) without waiting for the idle time, and the item core is sent a
// capacity-freed re-check so the next item waiting for a workspace pod starts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";
import { writeSetting } from "../src/data/control/index.ts";
import { insertSession, insertTask, moveTask, updateSession } from "../src/data/task/index.ts";
import { createEnv } from "../src/build/envs.ts";
import type { ExecResult, KPod, KubeApi } from "../src/build/kube-api.ts";
import { workspacePass, WorkspaceState } from "../src/build/workspace-launch.ts";
import { workspaceEnvSelector } from "../src/build/workspace-pods.ts";
import { createWorkspace, getWorkspace, ITEM_SESSION_WORKSPACE_OWNER, moveWorkspace } from "../src/build/workspaces.ts";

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

test("a pushing session's workspace parks as soon as its item has no live task, and frees its slot", async () => {
  const db = await connectDb(":memory:");
  await writeSetting(db, "core_v2", "1");
  await db.script("INSERT INTO tracked_repos (name, pipeline) VALUES ('open-app', 1)");
  await putRepos(db, { name: "open-app", visibility: "public" });
  await createEnv(db, { id: "pods", label: "Pods", kind: "kubernetes", slots: 2, settings: { image: "autocraft:test", toolchainImages: { "rust-stable": "rust-stable:test" } } }, "op");
  const item = { repo: "open-app", number: 7 };
  const at = new Date().toISOString();
  const session = await insertSession(db, { item, form: "push", workspaceId: null, head: null, lastCallId: null, startedAt: at });
  const id = await createWorkspace(db, { repo: "open-app", baseSha: "a".repeat(40), envId: "pods", owner: `${ITEM_SESSION_WORKSPACE_OWNER} ${session.id}` });
  await updateSession(db, session.id, { workspaceId: String(id), head: "a".repeat(40) });
  const pod = `ws-${id}`;
  assert.ok(await moveWorkspace(db, id, ["requested"], "ready", { pod, pvc: pod, node: "node-a", base_commit: "b".repeat(40), volume_fresh: 0 }));
  const kube = new FakeKube();
  const [k1, k2] = workspaceEnvSelector("pods").split(",").map((kv) => kv.split("="));
  kube.pods.set(pod, {
    metadata: { name: pod, labels: { [k1![0]!]: k1![1]!, [k2![0]!]: k2![1]!, "craft.build/workspace": String(id) } },
    spec: { nodeName: "node-a" },
    status: { phase: "Running", containerStatuses: [{ name: "ws", ready: true, state: { running: { startedAt: at } } }] },
  } as KPod);
  const task = await insertTask(db, { item, kind: "fix", scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: "a".repeat(40) }, at);
  assert.ok(await moveTask(db, task.id, ["queued"], { state: "running", at }));

  let rechecks = 0;
  db.observe((e) => {
    if (e.kind === "query" && /item_state/.test(e.sql) && /wait_kind/.test(e.sql)) rechecks++;
  });
  const state = new WorkspaceState();
  const pass = async () => {
    await workspacePass({ db, api: kube, defaultImage: null, log: () => {} }, state);
    await state.idle();
  };

  await pass();
  assert.equal((await getWorkspace(db, id))!.state, "ready", "the workspace stays while its item's task runs");
  assert.equal(rechecks, 0, "no slot was freed");

  assert.ok(await moveTask(db, task.id, ["running"], { state: "done", at: new Date().toISOString(), outcome: "pushed" }));
  await pass();
  const w = (await getWorkspace(db, id))!;
  assert.equal(w.state, "parked", "parked without waiting for the idle time");
  assert.equal(w.pvc, pod, "the volume stays for the next task's resume");
  assert.ok(!kube.pods.has(pod), "the pod is deleted");
  assert.ok(rechecks > 0, "the item core re-checks the items waiting for a workspace pod");
  await db.close();
});
