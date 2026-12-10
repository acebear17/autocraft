// The step test/budgets/job-shell.test.ts runs as a job (AUTOCRAFT_EXTRA_STEPS): what every step does through the job shell. It
// reads the settings and the tracked repos as steps do, then handles `n` items: a job item, a count, a progress line and a look at
// the cancel flag each.
import { freshConfig, loadLiveConfig, loadTrackedRepos, setting } from "../../src/data/control/index.ts";
import { jobItem } from "../../src/runner/job-items.ts";
import type { StepDef } from "../../src/runner/steps.ts";

export const steps: StepDef[] = [{
  name: "shell-probe",
  title: "Job shell probe",
  description: "Handles n items through the job shell, for its round-trip budget.",
  stage: 0,
  requires: "operator",
  params: [{ name: "n", label: "Items", kind: "int", min: 1, max: 10_000, default: 1 }],
  run: async (ctx) => {
    await Promise.all([setting(ctx.db, "jev_parallel"), loadTrackedRepos(ctx.db), loadLiveConfig(ctx.db), freshConfig(ctx.db, ["jev_parallel"])]);
    const n = Number(ctx.params.n);
    for (let i = 1; i <= n; i++) {
      if (await ctx.stopping()) return "stopped";
      await jobItem(ctx.db, "app", i, "handled", ctx.log);
      ctx.handled(i);
      await ctx.progress(`${i} of ${n}`);
    }
    return `${n} items`;
  },
}];
