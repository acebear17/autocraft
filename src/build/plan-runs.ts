// Pure rules over a task's plan: its parallel runs and the steps running now. Type imports only, so the data layer, the check
// and the dashboard's mock share them.
import type { TaskResult, TaskStep } from "../../web/src/api/types.ts";

/**
 * The parallel runs of a plan: each run of consecutive steps with the same `parallel` key and at least two steps, as plan
 * indexes in order (src/build/tasks.ts parsePlan accepts the key only on consecutive offline steps).
 */
export function parallelRuns(plan: readonly { parallel?: string }[]): number[][] {
  const out: number[][] = [];
  plan.forEach((s, i) => {
    if (!s.parallel) return;
    const last = out[out.length - 1];
    if (last && last[last.length - 1] === i - 1 && plan[i - 1]!.parallel === s.parallel) last.push(i);
    else out.push([i]);
  });
  return out.filter((r) => r.length >= 2);
}

/**
 * The plan indexes of the steps running now, in order; [] only when every step has a result. `logStep` is the step of the log's
 * newest chunk: a build pod runs a stage's steps one after another and records their results only when the stage ends, so the log
 * shows the running step before the results do. The running step is the first one without a result, or the log's step when that
 * comes later. The steps of a parallel run run at the same time: while it is on one of them, every one of them without a result
 * runs; when they all have results, the first step without a result (an earlier one) is the running step. `parallel` is false
 * for a runtime that runs the steps of a parallel run one at a time (src/worker/types.ts): the plan then has no parallel runs.
 */
export function runningSteps(plan: readonly Pick<TaskStep, "name" | "parallel">[], results: readonly Pick<TaskResult, "step">[], logStep: string | null, parallel = true): number[] {
  const done = new Set(results.map((r) => r.step));
  const open = plan.findIndex((s) => !done.has(s.name));
  if (open < 0) return [];
  const at = Math.max(open, logStep === null ? -1 : plan.findIndex((s) => s.name === logStep));
  const run = parallel ? parallelRuns(plan).find((r) => r.includes(at)) : undefined;
  const live = run ? run.filter((i) => !done.has(plan[i]!.name)) : [at];
  return live.length ? live : [open];
}
