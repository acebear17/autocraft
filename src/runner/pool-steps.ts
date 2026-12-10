// Which steps run in the runner's worker pool (src/runner/pool.ts): the setting `runner_pool_steps`, the pool's rollout switch
// and its rollback. `none` (the default) runs every job in a process of its own.

/** The named sets, each the one before plus more: the item core's short steps, then its task step. */
export const POOL_STEP_SETS: Record<string, readonly string[]> = {
  core: ["item", "merge", "effects", "status", "sweep", "read"],
  task: ["item", "merge", "effects", "status", "sweep", "read", "task"],
};

/** The pooled steps: every step (`all`), or these. */
export type PoolSteps = { all: boolean; steps: ReadonlySet<string> };

const WORD = /^[a-z][a-z0-9-]{0,47}$/;

/** A stored value read: `none`, `all`, the words of POOL_STEP_SETS and step names, comma separated; anything else is left out. */
export function parsePoolSteps(raw: string | null | undefined): PoolSteps {
  const steps = new Set<string>();
  let all = false;
  for (const w of (raw ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    if (w === "all") all = true;
    else if (POOL_STEP_SETS[w]) for (const s of POOL_STEP_SETS[w]) steps.add(s);
    else if (w !== "none" && WORD.test(w)) steps.add(w);
  }
  return { all, steps };
}

/** The value as stored: `all`, `none`, or the step names sorted. */
export function poolStepsText(p: PoolSteps): string {
  return p.all ? "all" : [...p.steps].sort().join(",") || "none";
}

export const pooledStep = (p: PoolSteps, step: string): boolean => p.all || p.steps.has(step);
