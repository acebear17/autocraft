// Each user's task picks for their Task Runners: which kinds of work (pipeline stages) the runners take from the queue. Stored
// in `user_settings` under `skip_tasks` as a JSON list of the tasks the user unticked, so no row means every task, and a task
// added later starts ticked. Picks ("Run on my Task Runner") and follow-ups of the user's own sessions do not go by it, as with
// My repos (my-repos.ts).
import { runnerChanged } from "./core-events.ts";
import { CLAUDE_PROMPTS, type ClaudePromptId } from "../prompts/index.ts";
import type { TaskKind } from "../task/contract.ts";
import { STAGES, stageOfStep } from "../stages/registry.ts";
import type { Db } from "../db/index.ts";
import { loadUserSettings, saveUserSettings } from "../data/runners/index.ts";

export const SKIP_TASKS_KEY = "skip_tasks";
/**
 * The task of a call whose step belongs to no stage that makes model calls (security scans, Discord, and a step not known), and
 * of the item core's steps, whose calls are bound to the task's runner (src/runner/core-route.ts) and go by no choice.
 */
export const OTHER_TASK = "other";

/** `about`: the first sentence of the stage's description; `models`: the Claude models its calls ask for, largest first. */
export type TaskChoice = { id: string; title: string; about: string; models: string[] };

const CLAUDE_MODELS = ["opus", "sonnet", "haiku"] as const;
const firstSentence = (text: string): string => /^.*?\.(?=\s|$)/.exec(text)?.[0] ?? text;

/**
 * The item core's choices, one per kind of work (design 3.1: runners opt in for the repo and the task kind), in place of its one
 * stage. Their ids are those of the stages that did the same work before the core, so a choice a user made then still holds.
 * A person's own `do` task and the harness's `update` have no choice: the first runs on their own runner, the second on none.
 */
const CORE_CHOICES: readonly (Omit<TaskChoice, "models"> & { prompts: readonly ClaudePromptId[] })[] = [
  { id: "review", title: "Review", about: "Reviews a pull request at its head, or an issue, in the item's workspace session; a bug's review is its investigation. An approved pull request's review before the merge and the check of AutoCraft's own fix-ups are reviews too.", prompts: ["task.review.full", "task.review.delta", "task.review.final", "task.review.post-merge", "task.review.fix-check", "task.review.issue", "task.investigate"] },
  { id: "fixup", title: "Fix-up", about: "Fixes review findings, red CI and merge conflicts on a pull request's branch.", prompts: ["task.fix", "task.ci-fix", "task.conflict"] },
  { id: "fix", title: "Implement", about: "Plans and implements an issue and opens its pull request.", prompts: ["task.plan", "task.implement"] },
  { id: "postmerge", title: "Post-merge review", about: "Reviews what a merge landed beyond the head its review before the merge read (a conflict resolution, AutoCraft's CI fix of the merge car), or a merged pull request no review covered.", prompts: ["task.review.post-merge"] },
];

/** The choice a core task of `kind` and `scope` falls under; null for a kind no choice covers (`do`, `update`). */
export function taskChoiceOf(kind: TaskKind, scope: string | null): string | null {
  switch (kind) {
    case "review": return scope === "post-merge" ? "postmerge" : "review";
    case "fix": case "ci-fix": case "conflict": return "fixup";
    case "implement": case "plan": return "fix";
    case "do": case "update": return null;
  }
}

/**
 * The tasks a user can tick, in pipeline order: each stage that is on and makes model calls (the item core's as CORE_CHOICES),
 * then Other.
 */
export const TASK_CHOICES: readonly TaskChoice[] = [
  ...[...STAGES].filter((s) => s.promptIds.length > 0 && s.off === undefined).sort((a, b) => a.order - b.order).flatMap((s): TaskChoice[] => s.id === "core"
    ? CORE_CHOICES.map(({ prompts, ...c }) => ({ ...c, models: CLAUDE_MODELS.filter((m) => prompts.some((id) => (CLAUDE_PROMPTS[id].models as readonly string[]).includes(m))) }))
    : [{ id: s.id, title: s.title, about: firstSentence(s.description), models: CLAUDE_MODELS.filter((m) => s.models.some((x) => x.model === m)) }]),
  {
    id: OTHER_TASK, title: "Other", about: "Calls of steps outside the stages above: the security scan's checks and private fixes, Discord mentions, searches and issue drafts, the self-evaluation's investigations, and any call whose step is not known.",
    models: CLAUDE_MODELS.filter((m) => Object.values(CLAUDE_PROMPTS).some((p) => /^(security|discord)\./.test(p.id) && (p.models as readonly string[]).includes(m))),
  },
];
const TASK_IDS = new Set(TASK_CHOICES.map((t) => t.id));

/** The task a call of `step` belongs to. */
export function taskOfStep(step: string): string {
  const id = stageOfStep(step)?.id;
  return id !== undefined && TASK_IDS.has(id) ? id : OTHER_TASK;
}

/** The tasks the user unticked; empty when they take every task. Ids no longer offered are dropped. */
export async function userSkips(db: Db, login: string): Promise<Set<string>> {
  return skipsIn((await loadUserSettings(db, [login])).get(login.toLowerCase())!.skipTasks);
}

/** The offered tasks among stored skipped ids. */
export const skipsIn = (ids: readonly string[]): Set<string> => new Set(ids.filter((x) => TASK_IDS.has(x)));

/** The unticked tasks of a stored `skip_tasks` value (undefined: no row). */
export function skipsOf(value: string | undefined): Set<string> {
  if (value === undefined) return new Set();
  try {
    const v = JSON.parse(value) as unknown;
    return new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && TASK_IDS.has(x)) : []);
  } catch {
    return new Set();
  }
}

/** The tasks the user takes, in TASK_CHOICES order. */
export const userTasks = async (db: Db, login: string): Promise<string[]> => {
  const skip = await userSkips(db, login);
  return TASK_CHOICES.map((t) => t.id).filter((id) => !skip.has(id));
};

/** Ticked tasks from a request body, checked against TASK_CHOICES; throws with the reason for a bad list. */
export function parseTasks(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length > TASK_CHOICES.length * 2 || !raw.every((x) => typeof x === "string")) throw new Error("tasks must be a list of task ids");
  const unknown = (raw as string[]).filter((x) => !TASK_IDS.has(x));
  if (unknown.length) throw new Error(`unknown task: ${unknown.slice(0, 5).join(", ")}; tasks are ${[...TASK_IDS].join(", ")}`);
  return [...new Set(raw as string[])];
}

/** Stores the ticked tasks as the unticked rest (every task ticked removes the row); a change is audited. */
export async function setUserTasks(db: Db, login: string, tasks: readonly string[]): Promise<string[]> {
  const on = new Set(tasks);
  const skip = skipsIn((await saveUserSettings(db, login, { skipTasks: TASK_CHOICES.map((t) => t.id).filter((id) => !on.has(id)) }, login)).skipTasks);
  await runnerChanged(db, login);
  return TASK_CHOICES.map((t) => t.id).filter((id) => !skip.has(id));
}
