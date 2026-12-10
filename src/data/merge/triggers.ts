// The live topics this module's tables feed (src/db/live.ts).
import { registerTriggerSource } from "../../db/live.ts";

registerTriggerSource("checks",
  { table: "ci_run_approvals" },
  { table: "ci_vs_main" },
);

registerTriggerSource("queue",
  { table: "merges" },
  { table: "merge_batches" },
  { table: "merge_batch_prs" },
  // The merge train page: a car's checks, its runs and the PRs ejected from it.
  { table: "merge_car_checks" },
  { table: "merge_car_runs" },
  { table: "merge_ejections" },
  { table: "overlap_tries" },
);

// Our workspace builds of PR heads (pr-builds feature); read by the item page and queue cards, not planner input.
registerTriggerSource("pr-builds",
  { table: "pr_builds" },
);

// What decides an item's next pipeline step and its place in line: the merges and batches it is in.
registerTriggerSource("steps",
  { table: "merges" },
  { table: "merge_batches" },
  { table: "merge_batch_prs" },
);
