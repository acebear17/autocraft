// An exec into a workspace pod whose connection fails is the workspace layer's failure, not AutoCraft's own fault; a refused exec stays one.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createEnv } from "../src/build/envs.ts";
import { KubeError, type ExecOptions, type ExecResult, type KPod, type KubeApi } from "../src/build/kube-api.ts";
import { createWorkspace, execInWorkspace, moveWorkspace } from "../src/build/workspaces.ts";
import { HarnessFault, runTask, type SessionDeps } from "../src/task/session.ts";
import type { KindModule, Task, TaskRun } from "../src/task/contract.ts";
import { putRepos } from "./helpers/repos.ts";
import { testDatabase } from "./test-db.ts";
import { T0 } from "./world-db.ts";

test("an exec whose connection to the workspace pod fails ends the run on the workspace layer; a refused exec is AutoCraft's own fault", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  await createEnv(db, { id: "kube", label: "Kube", kind: "kubernetes", slots: 2, settings: { image: "autocraft:test" } }, "op");
  await db.script("INSERT INTO tracked_repos (name, pipeline) VALUES ('demo', 1)");
  await putRepos(db, { name: "demo" });
  const wsId = await createWorkspace(db, { repo: "demo", baseSha: "1".repeat(40), envId: "kube", owner: "test" });
  await moveWorkspace(db, wsId, ["requested"], "ready", { pod: `ws-${wsId}`, pvc: `ws-${wsId}`, base_commit: "1".repeat(40) });
  let fail = new KubeError(0, `exec in ws-${wsId}: connect timed out`);
  const api = {
    listPods: async (): Promise<KPod[]> => [{ metadata: { name: `ws-${wsId}`, labels: { "craft.build/workspace": String(wsId) } }, status: { phase: "Running" } } as KPod],
    exec: async (_ns: string, _pod: string, _c: string, _argv: string[], _o: ExecOptions): Promise<ExecResult> => { throw fail; },
  } as unknown as KubeApi;

  const item = { repo: "demo", number: 7 };
  const task: Task = {
    id: 1, item, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: "1".repeat(40),
    state: "running", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: null, createdAt: T0, endedAt: null,
  };
  const run = (id: number): TaskRun => ({ id, taskId: 1, try: id, runner: { login: "maintainer", helper: null }, callId: null, workspaceId: null, claimedAt: T0, endedAt: null, end: null, gate: [], turns: 0, cost: 0, transcript: null });
  const kind: KindModule = { kind: "review", seed: () => ({ at: "head", ref: null }), prompt: () => "review", scopeSentence: () => "", end: () => ({ end: "outcome", outcome: "replied", result: { summary: "" } }) };
  const deps: SessionDeps = {
    turn: async () => { throw new Error("no turn runs"); },
    workspace: {
      workspaceFor: async (_db, s) => ({ id: String(wsId), repo: s.item.repo, head: "1".repeat(40) }),
      // Placing the inputs execs into the pod, as the real workspace layer does.
      placeInputs: async () => { await execInWorkspace(db, api, wsId, ["true"], { maxOut: 1024, timeoutMs: 1000 }); },
      readChange: async () => { throw new Error("no change"); },
      releaseWorkspace: async () => {},
    },
    gate: async () => { throw new Error("no gate"); },
    recordGate: async () => {},
    taskState: async () => "running",
    inputs: {
      item: async () => ({ title: "t", body: "", comments: [] }), parts: async () => [], question: async () => null,
      prDiff: async () => ({ ok: true, text: "" }), ciLogs: async () => [], ownerStatements: async () => [], quiet: async () => false,
    },
  };
  const end = await runTask(db, task, run(1), kind, deps);
  assert.ok(end.end === "infra" && end.layer === "workspace", `a connect failure is the workspace's: ${JSON.stringify(end)}`);
  fail = new KubeError(403, `exec in ws-${wsId}: forbidden`);
  await assert.rejects(runTask(db, task, run(2), kind, deps), HarnessFault, "a refused exec stays AutoCraft's own fault");
  await t.close();
});
