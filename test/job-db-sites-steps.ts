// The step test/job-db-sites.test.ts runs as a job (AUTOCRAFT_EXTRA_STEPS): `task`, the core's task step with a review that ends at
// once in place of the model, as test/facts-cost.test.ts runs it.
import { taskStep } from "../src/runner/core-steps.ts";
import { STEPS, type StepDef } from "../src/runner/steps.ts";
import type { KindModule } from "../src/task/contract.ts";
import { KINDS } from "../src/task/kinds/index.ts";

const review: KindModule = { ...KINDS.review, run: async () => ({ end: "outcome", outcome: "replied", result: { summary: "Nothing blocks." } }) };
const task = STEPS.find((s) => s.name === "task")!;

export const steps: StepDef[] = [{
  ...task,
  run: async (ctx) => {
    const login = typeof ctx.params.login === "string" ? ctx.params.login : undefined;
    const r = await taskStep(ctx.db, new Date().toISOString(), { kinds: { review } }, { taskId: Number(ctx.params.task), ...(login !== undefined && { login }), job: { id: ctx.job.id, resumes: ctx.job.resumes }, log: ctx.log });
    return r.note ?? `task ${ctx.params.task}: ${r.did}`;
  },
}];
