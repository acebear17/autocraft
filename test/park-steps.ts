// The parking tests' task fixtures (test/park.test.ts), and the steps a pooled job runs with them (AUTOCRAFT_EXTRA_STEPS): `task`
// runs the core's task step with these fixtures in place of the model, the workspace and the item's inputs; `test-park-sibling`
// reads the database until a job is done, beside it in the same worker; the core's own steps do nothing. The importer sets
// AUTOCRAFT_REMOTE_TIME_SCALE first.
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { loadTask, updateSession } from "../src/data/task/index.ts";
import { queryDb } from "../src/db/query-db.ts";
import { adoptCall } from "../src/data/runners/index.ts";
import { awaitCall } from "../src/remote/calls.ts";
import { taskStep } from "../src/runner/core-steps.ts";
import { PARK_RECHECK_MS, parkPoint, wakeKey } from "../src/runner/park.ts";
import type { Db } from "../src/db/index.ts";
import type { StepDef } from "../src/runner/steps.ts";
import type { SessionDeps } from "../src/task/session.ts";
import type { KindModule } from "../src/task/contract.ts";
import type { WorkspaceDeps } from "../src/task/workspace.ts";

export const item = { repo: "demo", number: 9 };
export const HEAD = "1".repeat(40);
export const REPORT = { outcome: "replied", summary: "Looks right." };

export const review: KindModule = {
  kind: "review", seed: () => ({ at: "head", ref: null }), prompt: () => "review", scopeSentence: () => null,
  end: (_t, r) => ({ end: "outcome", outcome: r.outcome, result: { summary: r.summary } }) as never,
};
export const workspace: WorkspaceDeps = {
  async workspaceFor(d, s, seed) {
    await updateSession(d, s.id, { workspaceId: "5", head: seed.ref ?? HEAD });
    s.workspaceId = "5";
    s.head = seed.ref ?? HEAD;
    return { id: "5", repo: s.item.repo, head: s.head };
  },
  async workspaceAsIs(_d, s, id) { return s.workspaceId === id && s.head ? { id, repo: s.item.repo, head: s.head } : null; },
  async placeInputs() {},
  async readChange() { return null; },
  async releaseWorkspace() {},
};
export const inputs: SessionDeps["inputs"] = {
  item: async () => ({ title: "Change", body: "", comments: [] }), parts: async () => [], question: async () => null, standing: async () => null, repoDocs: async () => [],
  reference: async () => false, isPr: async () => false, ciLogs: async () => [], ownerStatements: async () => [], quiet: async () => false,
};

/**
 * A turn as turnCall makes it: queues the call (or adopts the one a resumed run names) and waits for it, parkable as turnCall's
 * wait is.
 */
export function firstTurn(db: Db, jobId: number): SessionDeps["turn"] {
  const q = queryDb(db);
  return async (o) => {
    let id: number;
    if (o.adopt !== undefined) {
      id = Number(o.adopt);
      assert.ok(await adoptCall(db, id));
    } else {
      const now = Date.now();
      id = Number((await q.get(q.k.insertInto("remote_calls").values({
        job_id: jobId, step: "task", stage: 7, prompt_id: "task.review", prompt_version: "v", tier: "top", effort: "medium", asked_model: "opus",
        bundle: JSON.stringify({ promptId: "task.review", stdin: "review", system: null, mcpServers: [], hints: {}, maxTurns: null }), state: "queued",
        items: "[]", repo: item.repo, since: now, seen_at: now, queued_since: now, max_attempts: 2, timeout_ms: 1_200_000,
      }).returning("id")))!.id);
      await o.queued?.(String(id));
    }
    const check = parkPoint([wakeKey.call(id), wakeKey.task(o.task.id)]);
    const out = await awaitCall(db, id, { log: () => {}, ...(check && { park: async (due: number) => await check(Math.min(due, Date.now() + PARK_RECHECK_MS)) }) });
    assert.equal(out.state, "done");
    return { callId: String(id), report: JSON.parse((out as { text: string }).text), cost: 0 };
  };
}

const idle = (name: string): StepDef => ({ name, title: name, description: "Does nothing in the parking tests.", stage: 0, requires: "operator", params: [], run: async () => "idle" });

export const steps: StepDef[] = [
  {
    name: "task",
    title: "Task (parking test)",
    description: "The core's task step on the parking tests' fixtures.",
    stage: 7,
    requires: "operator",
    models: [],
    params: [{ name: "task", label: "Task", kind: "int", min: 1, max: 1_000_000_000_000, required: true }],
    run: async (ctx) => {
      const taskId = Number(ctx.params.task);
      const r = await taskStep(ctx.db, new Date().toISOString(), { kinds: { review }, session: {
        turn: firstTurn(ctx.db, ctx.job.id), workspace, inputs, taskState: async () => (await loadTask(ctx.db, taskId))!.state,
      } }, { taskId, job: { id: ctx.job.id, resumes: ctx.job.resumes }, log: ctx.log });
      return r.note ?? `task ${taskId}: ${r.did}`;
    },
  },
  {
    name: "test-park-sibling",
    title: "Sibling",
    description: "Reads the database until job `job` is done.",
    stage: 4,
    requires: "operator",
    params: [{ name: "job", label: "Job", kind: "int", min: 1, max: 1_000_000_000, required: true }],
    run: async (ctx) => {
      const q = queryDb(ctx.db);
      for (let reads = 1; ; reads++) {
        const r = await q.get(q.k.selectFrom("jobs").select("state").where("id", "=", Number(ctx.params.job)));
        if (r?.state === "done") return `${reads} reads`;
        await sleep(20);
      }
    },
  },
  idle("item"), idle("merge"), idle("effects"), idle("status"), idle("sweep"), idle("estimates"), idle("read"),
];
