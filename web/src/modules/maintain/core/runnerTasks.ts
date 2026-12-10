// The item's queued model tasks as the Task Runners marker shows them: the runner answers grouped by task, how many logins take
// each task now, and the marker's label, which counts per task so a task no runner takes shows without opening the list. Plain
// data with no React, so the root test suite can load it.
import { t } from "../../../../../src/i18n/index.ts";
import type { ItemRunnerReason } from "../../../api/v2.ts";

/** One queued task of the item with its runner answers; `takers` the distinct logins that take it now. */
export type RunnerTask = {
  task: number;
  kind: ItemRunnerReason["kind"];
  since: string;
  reasons: ItemRunnerReason[];
  takers: number;
};

/** The answers grouped by task, in the order the tasks first appear. A login listed in two places of a route counts once. */
export function runnerTasks(items: ItemRunnerReason[]): RunnerTask[] {
  const byTask = new Map<number, { first: ItemRunnerReason; reasons: ItemRunnerReason[]; logins: Set<string> }>();
  for (const r of items) {
    let g = byTask.get(r.task);
    if (!g) byTask.set(r.task, (g = { first: r, reasons: [], logins: new Set() }));
    g.reasons.push(r);
    if (r.takes) g.logins.add(r.login);
  }
  return [...byTask.values()].map((g) => ({ task: g.first.task, kind: g.first.kind, since: g.first.since, reasons: g.reasons, takers: g.logins.size }));
}

/** The marker's label: the takers of a single task, whether every task has a runner, or how many have none. */
export function runnerLabel(tasks: RunnerTask[]): string {
  const n = tasks.length;
  const uncovered = tasks.filter((x) => x.takers === 0).length;
  if (uncovered === n) return t("No Task Runner takes it now");
  if (uncovered === 1) return t("1 of {n} tasks has no Task Runner now", { n });
  if (uncovered > 1) return t("{m} of {n} tasks have no Task Runner now", { m: uncovered, n });
  if (n > 1) return t("All {n} tasks have a Task Runner now", { n });
  const takers = tasks[0]!.takers;
  return takers === 1 ? t("1 Task Runner takes it now") : t("{n} Task Runners take it now", { n: takers });
}

/** The line under a task's heading in the list. */
export function taskTakersLine(takers: number): string {
  if (takers === 0) return t("No Task Runner takes this task now");
  return takers === 1 ? t("1 Task Runner takes this task now") : t("{n} Task Runners take this task now", { n: takers });
}
