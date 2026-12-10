import assert from "node:assert/strict";
import { test } from "node:test";
import { t } from "../src/i18n/index.ts";
import type { ItemRunnerReason } from "../web/src/api/v2.ts";
import { runnerLabel, runnerTasks } from "../web/src/modules/maintain/core/runnerTasks.ts";

const reason = (task: number, login: string, takes: boolean, place: ItemRunnerReason["place"] = "shared"): ItemRunnerReason => ({
  task, kind: "implement", since: new Date(Date.UTC(2026, 11, 1, 9, task)).toISOString(), login, place,
  takes, why: takes ? null : "full", text: takes ? "takes it" : "no room",
});

test("a task no runner takes shows in the label, though a runner takes the item's other task", () => {
  const label = runnerLabel(runnerTasks([reason(1, "mira", true), reason(2, "mira", false)]));
  assert.notEqual(label, t("1 Task Runner takes it now"));
  assert.equal(label, t("1 of {n} tasks has no Task Runner now", { n: 2 }));
});

test("several tasks with no taker say no runner takes it", () => {
  assert.equal(runnerLabel(runnerTasks([reason(1, "mira", false), reason(2, "octo", false)])), t("No Task Runner takes it now"));
});

test("several tasks that all have a taker count the tasks, not the first task's takers", () => {
  const tasks = runnerTasks([reason(1, "mira", true), reason(2, "mira", true), reason(2, "octo", false)]);
  assert.equal(runnerLabel(tasks), t("All {n} tasks have a Task Runner now", { n: 2 }));
});

test("a login listed in two places of a task's route counts once", () => {
  const tasks = runnerTasks([reason(1, "mira", true, "shared"), reason(1, "mira", true, "approver"), reason(1, "octo", true)]);
  assert.equal(runnerLabel(tasks), t("{n} Task Runners take it now", { n: 2 }));
});

test("the answers stay under their own task, in the order the tasks first appear", () => {
  const tasks = runnerTasks([reason(2, "mira", true), reason(1, "octo", false), reason(2, "octo", false)]);
  assert.deepEqual(tasks.map((x) => x.task), [2, 1]);
  for (const x of tasks) assert.ok(x.reasons.every((r) => r.task === x.task));
  assert.equal(tasks.flatMap((x) => x.reasons).length, 3);
});
