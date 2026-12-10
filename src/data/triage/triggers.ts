// The live topics this module's tables feed (src/db/live.ts).
import { registerTriggerSource } from "../../db/live.ts";

registerTriggerSource("ranks",
  { table: "item_rank" },
  { table: "item_priority" },
);

registerTriggerSource("classify",
  { table: "classifications" },
  { table: "item_areas" },
  { table: "area_lists" },
  { table: "area_proposals" },
);

registerTriggerSource("dupes",
  { table: "duplicate_pairs" },
  { table: "duplicate_scans" },
  { table: "dupe_comparisons" },
  { table: "dupe_groups" },
  { table: "dupe_group_items" },
);

// Planner input no other input topic reports (src/db/plan-inputs.ts). A rewritten vector is a new row.
registerTriggerSource("plan-inputs",
  { table: "item_embeddings", ops: ["INSERT"] },
  { table: "item_embeddings", ops: ["UPDATE"], when: "old.model IS NOT new.model OR old.hash IS NOT new.hash" },
  { table: "classify_state", ops: ["INSERT"], when: "new.kind = 'jev_failed'" },
  { table: "classify_state", ops: ["UPDATE"], when: "new.kind = 'jev_failed' AND old.value IS NOT new.value" },
);

// What decides an item's next pipeline step and its place in line: its duplicate group, rank and classification.
registerTriggerSource("steps",
  { table: "dupe_group_items" },
  { table: "item_rank" },
  { table: "classifications", ops: ["INSERT","DELETE"] },
  { table: "classifications", ops: ["UPDATE"], when: "old.classifier IS NOT new.classifier OR old.run_id IS NOT new.run_id OR old.at IS NOT new.at OR old.type_label IS NOT new.type_label OR old.want IS NOT new.want OR old.reference IS NOT new.reference OR old.flags IS NOT new.flags OR old.dup_of IS NOT new.dup_of OR old.reason IS NOT new.reason OR old.probs IS NOT new.probs OR old.input_hash IS NOT new.input_hash" },
  { table: "classify_state", ops: ["INSERT","UPDATE"], when: "new.kind = 'current_run'" },
  { table: "classify_state", ops: ["DELETE"], when: "old.kind = 'current_run'" },
);

// What runRank reads (src/rank/index.ts): the rank lane's work test. Only the columns that move a score.
registerTriggerSource("rank-inputs",
  { table: "item_priority", ops: ["INSERT","DELETE"] },
  { table: "item_priority", ops: ["UPDATE"], when: "old.impact IS NOT new.impact OR old.score IS NOT new.score" },
  { table: "classifications" },
  { table: "classify_state", ops: ["INSERT","UPDATE"], when: "new.kind = 'current_run'" },
  { table: "classify_state", ops: ["DELETE"], when: "old.kind = 'current_run'" },
);
