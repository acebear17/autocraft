// The live topics of the old core's tables, frozen at the cut-over (design 8.2): nothing writes them under the item core, and their
// triggers stay as they are until the tables are dropped after the rollback window, so the schema does not change with the deletion
// and a release pinned for a rollback finds the triggers it made. The sources of the kept tables are their own modules'.
import { registerTriggerSource } from "../../db/live.ts";

/** The candidate states of src/workflow/auto-stop.ts, on a plan of a PR the automatic merge rule takes up by itself (PlanView.auto). */
const AUTO = `LIKE '%"auto":true%'`;
const AUTO_STOP = `new.kind = 'pr' AND new.state IN ('needs-decision', 'opus-hold', 'opus-close', 'verify-failed', 'verify-error') AND new.view ${AUTO}`;

// The planner's Plan cache; its own output, so the planner does not plan again for it.
registerTriggerSource("plans",
  { table: "item_plans" },
  { table: "liveness_items" },
  { table: "item_status" },
  { table: "item_status_moves" },
);

// A stored plan of a PR on the automatic merge rule that enters a state the rule stops in for a person, changes its reasons there, or
// comes back to the rule there: the workflow pass starts its question at once (src/workflow/auto-stop.ts). Not a planner input.
registerTriggerSource("auto-stops",
  { table: "item_plans", ops: ["INSERT"], when: `${AUTO_STOP}` },
  { table: "item_plans", ops: ["UPDATE"], when: `${AUTO_STOP} AND (old.state IS NOT new.state OR old.reasons IS NOT new.reasons OR old.view NOT ${AUTO})` },
);

// The old core's tables among what decides an item's next pipeline step and its place in line.
registerTriggerSource("steps",
  { table: "verifications" },
  { table: "implementations" },
  { table: "postmerge_followups" },
  { table: "premerge_reviews" },
  { table: "premerge_followups" },
  { table: "review_followups" },
  { table: "push_outcomes" },
  { table: "item_workflows" },
);

// The old core's tables the item trace reads.
registerTriggerSource("trace",
  { table: "model_checks" },
  { table: "conflict_merges" },
  { table: "plan_history" },
  { table: "patch_checks" },
  { table: "screenshot_runs" },
  { table: "workflow_events", ops: ["INSERT", "UPDATE"], when: "new.kind <> 'archived'" },
  { table: "workflow_events", ops: ["DELETE"], when: "old.kind <> 'archived'" },
);

// Started items of the maintainer workflow: entry, approval, weight, plan, blocker, recommendation. Planner input.
registerTriggerSource("workflows",
  { table: "item_workflows" },
);

// What people said to items of the maintainer workflow: an unclear answer lives only here. Lists only; not planner input.
// Archived rows of the decision system are history: they move no topic.
registerTriggerSource("workflow-events",
  { table: "workflow_events", ops: ["INSERT", "UPDATE"], when: "new.kind <> 'archived'" },
  { table: "workflow_events", ops: ["DELETE"], when: "old.kind <> 'archived'" },
);

// Pre-approved merges and the operator fix-ups behind them: the planner works them, so the topic is planner input.
registerTriggerSource("preapprovals",
  { table: "preapprovals" },
  { table: "operator_fixups" },
);

registerTriggerSource("actions",
  { table: "workflow_actions" },
);

// The planner's lane fingerprints.
registerTriggerSource("plans",
  { table: "lane_next" },
);

// The stage log's latest row per item, kept by a trigger for the old planner.
registerTriggerSource("stages",
  { table: "item_stage" },
);

registerTriggerSource("mainci",
  { table: "main_fixes" },
);

// The screenshot setup of the Verify step.
registerTriggerSource("build-features",
  { table: "screenshot_config" },
);

// Issue implementations, their checks and reviews, and the Implement switches.
registerTriggerSource("fixes",
  { table: "patch_checks" },
  { table: "implementations" },
  { table: "implementation_rounds" },
  { table: "settings", when: "new_key LIKE 'build\\_feature:implement%' ESCAPE '\\'" },
  { table: "issue_reviews" },
);

registerTriggerSource("verify",
  { table: "fixups" },
  { table: "ci_fixes" },
  { table: "verifications" },
);

registerTriggerSource("postmerge",
  { table: "postmerge_reviews" },
  { table: "postmerge_followups" },
  { table: "premerge_reviews" },
  { table: "premerge_followups" },
  { table: "review_followups" },
);

registerTriggerSource("conversations",
  { table: "conversations" },
  { table: "conversation_turns" },
  { table: "conversation_cards" },
);

// The old core's planner inputs (src/db/plan-inputs.ts): a conflict merge, a stale review, a review gate read. review_gates is not
// frozen: the landing's live review read stores there (src/merge/changes-requested.ts).
registerTriggerSource("plan-inputs",
  { table: "conflict_merges" },
  { table: "review_state", ops: ["INSERT"], when: "new.stale_at IS NOT NULL" },
  { table: "review_state", ops: ["UPDATE"], when: "old.stale_at IS NOT new.stale_at" },
  { table: "review_gates", ops: ["INSERT"], when: "new.read_at IS NOT NULL" },
  { table: "review_gates", ops: ["UPDATE"], when: `old.blocked IS NOT new.blocked OR old.by_login IS NOT new.by_login
    OR (old.read_at IS NOT new.read_at AND EXISTS (SELECT 1 FROM items gi WHERE gi.repo = new.repo AND gi.number = new.number AND COALESCE(gi.updated_at, '') >= COALESCE(old.read_at, '')))` },
);
