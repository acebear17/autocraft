// The live topic of the core's tables (src/db/live.ts): the item, Items and queue pages read state, questions, history,
// tasks and notes from them. The item's log reads its GitHub writes from their audit rows (the `github` topic), so effect
// rows, which change on every write attempt, move no page. Not planner input: the core re-checks items by its own events
// (src/runner/autopilot.ts).
import { registerTriggerSource } from "../../db/live.ts";

registerTriggerSource("core",
  { table: "item_state" },
  { table: "questions" },
  { table: "item_events" },
  { table: "tasks" },
  { table: "task_runs" },
  { table: "item_links" },
  { table: "item_notes" },
);

// A plan that ends with its size estimate changes its issue's work rank (src/rank/index.ts sizeOfItem).
registerTriggerSource("rank-inputs",
  { table: "tasks", ops: ["UPDATE"], when: "new.kind = 'plan' AND new.outcome = 'replied' AND old.outcome IS NOT new.outcome" },
);
