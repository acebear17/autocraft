// The view's question says when it is a planned issue's plan question (View question `planFeedback`): on it, text that is no
// command changes the plan at once (request.ts planAsked), so the dashboard's composer must not say a Task Runner reads it.
import test from "node:test";
import assert from "node:assert/strict";
import type { ItemRow, Question } from "../src/item/contract.ts";
import type { Task } from "../src/task/contract.ts";
import { viewOf } from "../src/item/view.ts";
import { questionShape } from "../src/dash/api/v2/common.ts";
import { questionOf } from "../src/dash/api/v2/item.ts";

const at = "2026-12-01T10:00:00.000Z";
const item = { repo: "r", number: 5 };
const planTask = { id: 10, kind: "plan", state: "done", outcome: "replied", item, headAtStart: "abc", createdAt: at, endedAt: at, result: { plan: { approach: "a", files: [], tests: [], risks: [], size: "S" } } } as unknown as Task;
const question = (cause: object, state: Question["state"] = "open"): Question => ({
  id: 1, item, kind: "recommendation", cause, text: "Plan revision 1 is ready. Implement it as planned?", recommendation: [{ word: "implement", thenMerge: false }],
  options: [{ label: "Implement", commands: [{ word: "implement", thenMerge: false }] }], taskId: null, askedAt: at, inbox: [], state,
} as unknown as Question);
const planAsk = question({ kind: "recommendation", head: null, taskId: null, plan: 10 });
const issue = (r: Partial<ItemRow> = {}): ItemRow => ({
  item, kind: "issue", state: "asking", goal: "review", prNumber: null, wait: null, parked: null, mergeStarted: null, parts: [], started: null, approved: null, ...r,
} as unknown as ItemRow);
const view = (row: ItemRow, q: Question | null, planTasks: Task[] = [planTask]) =>
  viewOf({ row, question: q, task: null, runner: null, queue: null, link: null, history: [], planTasks, now: at, ciMedianMs: null });

test("a planned issue's plan question is marked as plan feedback, and the API shape carries the mark", () => {
  const v = view(issue(), planAsk);
  assert.equal(v.planned, true);
  assert.equal(v.question?.planFeedback, true);
  assert.equal(questionShape(v.question!).planFeedback, true);
});

test("no plan feedback on a pull request, an issue with its PR, an unstarted issue, an unplanned issue or another question", () => {
  const cases: [string, ReturnType<typeof view>][] = [
    ["pull request", view(issue({ kind: "pr" }), planAsk)],
    ["issue with an implementation PR", view(issue({ prNumber: 7 }), planAsk)],
    ["issue not started", view(issue({ goal: null }), planAsk)],
    ["issue with no current plan", view(issue(), planAsk, [])],
    ["question that is not the plan's", view(issue(), question({ kind: "recommendation", head: null, taskId: 3 }))],
  ];
  for (const [what, v] of cases) {
    assert.ok(v.question, what);
    assert.equal(v.question.planFeedback, undefined, what);
    assert.equal(questionShape(v.question).planFeedback, undefined, what);
  }
});

test("the log's question carries no plan feedback mark: only the item's view knows the issue is planned", () => {
  assert.equal(questionOf(planAsk).planFeedback, undefined);
});
