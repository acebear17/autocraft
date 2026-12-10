// The longest a job of a step may run. The bound comes from the code's own limits: every model call the job can make, at its
// prompt's time limit, times its attempts, plus a turn for each lint round, times the items of the job. The registry's `maxMin` (src/stages/registry.ts) is the floor from the history of finished jobs;
// the deadline is the larger of the two, so a job is never stopped while the code would still let it work.
import { GROOM_MAX_CHECKS } from "../groom/schedule.ts";
import { CLAUDE_PROMPTS, type ClaudePromptId } from "../prompts/index.ts";
import { TRY_TURNS_MAX } from "../task/session.ts";
import { TURN_QUEUE_WAIT_MS } from "./core-route.ts";
import { SESSION_LIMIT_DEFAULTS } from "../task/contract.ts";
import { stepMaxMin } from "../stages/registry.ts";

/** How long a part of the runner's work fails before it counts as failing (the health check, and which failure it shows). */
export const RUNNER_FAILING_MS = 60_000;

/** Lint rounds of a call (follow-up turns of the same call). */
const LINT_MAX_ROUNDS = 2;

/** One call per item. `lint`: follow-up turns of the same call (one per lint round). */
type Call = { id: ClaudePromptId; lint?: boolean };
/** `items`: the job's items when its params have no `limit`. */
type Plan = { calls: Call[]; items: number };

const item = (id: ClaudePromptId, lint = false): Call => ({ id, ...(lint && { lint }) });

/**
 * Steps whose job makes one call (or a few) per item. The others keep the registry's `maxMin`: the steps with no model call, and the
 * batched Jev and Haiku steps (classify, priority, duplicates), whose calls take seconds and have their own time limit each.
 */
export const STEP_PLANS: Record<string, Plan> = {
  "dupes-compare": { calls: [item("dupes.compare-prs.opus"), item("dupes.compare-issues.sonnet")], items: 20 },
  "areas-propose": { calls: [item("areas.propose")], items: 1 },
  "areas-suggest": { calls: [item("areas.suggest")], items: 1 },
  // One groom.confirm call per due issue, at most GROOM_MAX_CHECKS in a run (they run in turn when the Task Runners have less room).
  groom: { calls: [item("groom.confirm")], items: GROOM_MAX_CHECKS },
};

/** Minutes one call can take: each attempt runs the first turn and the lint follow-ups at the prompt's time limit. */
function callMin(c: Call): number {
  const p = CLAUDE_PROMPTS[c.id];
  const turns = 1 + (c.lint ? LINT_MAX_ROUNDS : 0);
  return p.limits.attempts * turns * p.limits.timeoutSeconds / 60;
}

/** The longest the code lets a job of `step` work with `items` items (default: the plan's), in minutes, or null for a step with no model call. */
export function stepBoundMin(step: string, items?: number): number | null {
  const plan = STEP_PLANS[step];
  if (!plan) return null;
  const n = items ?? plan.items;
  let total = 0;
  for (const c of plan.calls) {
    total += n * callMin(c);
  }
  return total;
}

/** Environment variable through which the runner tells a job process its deadline in minutes. */
export const JOB_DEADLINE_ENV = "AUTOCRAFT_JOB_DEADLINE_MIN";

/**
 * Share of its deadline after which a job that works in slices (StepContext.timeUp) starts no new unit. The rest covers the unit in
 * flight and the passes after it, so the job ends as a success well before the runner would stop it. Such jobs end near this share of
 * the deadline, so a registry floor taken as twice the longest done job stays at or above the deadline.
 */
export const SLICE_SHARE = 0.5;

/** Margin on the bound: a quarter and a few minutes for the work around the calls (git, GitHub, the database). */
const margin = (min: number): number => Math.ceil(min * 1.25) + 5;

/** The settings job deadlines follow: the hard cap of an item session's turn (setting `session_cap_minutes`). */
export type DeadlineLimits = { sessionCapMinutes: number };
const DEFAULT_LIMITS: DeadlineLimits = { sessionCapMinutes: SESSION_LIMIT_DEFAULTS.capMinutes };

/**
 * The item core's task job (src/runner/core-steps.ts): one try of one task, at most TRY_TURNS_MAX turns, each waiting for
 * its Task Runner at most TURN_QUEUE_WAIT_MS and running at most a session's hard cap (most turns end far sooner).
 */
const CORE_BOUNDS: Record<string, (l: DeadlineLimits) => { bound: number; longest: number }> = {
  task: (l) => {
    const turn = l.sessionCapMinutes + TURN_QUEUE_WAIT_MS / 60_000;
    return { bound: TRY_TURNS_MAX * turn, longest: turn };
  },
};

/** The deadline of a job of `step` in minutes. `items`: the job's `limit` param, when it has one; `limits`: the settings as they are now. */
export function stepDeadlineMin(step: string, items?: number, limits: DeadlineLimits = DEFAULT_LIMITS): number {
  const core = CORE_BOUNDS[step];
  if (core) return Math.max(stepMaxMin(step), margin(core(limits).bound));
  const bound = stepBoundMin(step, items);
  return Math.max(stepMaxMin(step), bound === null ? 0 : margin(bound));
}

/** The longest one model call of `step` can legitimately take, in minutes, or null for a step with no model call in STEP_PLANS. */
export function longestCallMin(step: string): number | null {
  const plan = STEP_PLANS[step];
  return plan ? Math.max(...plan.calls.map(callMin)) : null;
}

/** Minutes a job of `step` may show no progress (no new job log line): its longest single call plus 10; the registry floor for a step with no model call. */
export function stepNoProgressMin(step: string, limits: DeadlineLimits = DEFAULT_LIMITS): number {
  const core = CORE_BOUNDS[step];
  const call = core ? core(limits).longest : longestCallMin(step);
  return call === null ? stepMaxMin(step) : Math.ceil(call) + 10;
}
