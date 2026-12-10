// The live topics this module's tables feed (src/db/live.ts).
import { registerTriggerSource } from "../../db/live.ts";

registerTriggerSource("repos",
  { table: "repos" },
);

registerTriggerSource("sync",
  { table: "sync_runs" },
);

// A PR's changed files decide which approved PRs land together.
registerTriggerSource("items",
  { table: "items" },
  { table: "comments" },
  { table: "pr_files" },
);

// An operator's comment may become an owner statement (src/data/memory/statements.ts).
registerTriggerSource("statement-sources",
  { table: "comments", ops: ["INSERT", "UPDATE"], when: "EXISTS (SELECT 1 FROM access sa WHERE sa.login = new.author AND sa.role = 'operator')",
    pg: "EXISTS (SELECT 1 FROM access sa WHERE sa.login = new.author::citext AND sa.role = 'operator')" },
);

registerTriggerSource("checks",
  { table: "pr_checks" },
);

registerTriggerSource("mainci",
  { table: "main_ci" },
);

// diff_facts: what the merge rule reads from a reviewed head's diff (sensitive content, size, extras pending).
registerTriggerSource("reviews",
  { table: "diff_facts" },
);

registerTriggerSource("downloads",
  { table: "release_assets" },
  { table: "release_apps" },
  { table: "download_deltas" },
  { table: "star_samples" },
);

// Planner input no other input topic reports (src/db/plan-inputs.ts). Failed reads of an author's permission only hold back.
registerTriggerSource("plan-inputs",
  { table: "author_permissions", ops: ["INSERT"], when: "new.permission IS NOT NULL" },
  { table: "author_permissions", ops: ["UPDATE"], when: "old.permission IS NOT new.permission OR old.author_id IS NOT new.author_id OR (old.failures > 0 AND new.failures = 0)" },
  { table: "author_ids" },
);

// What decides an item's next pipeline step and its place in line. Narrower than the page topics: no comment writes, and only
// the item columns that change a step.
registerTriggerSource("steps",
  { table: "items", ops: ["INSERT","DELETE"] },
  { table: "items", ops: ["UPDATE"], when: "old.state IS NOT new.state OR old.head_oid IS NOT new.head_oid OR old.kind IS NOT new.kind OR old.author IS NOT new.author" },
  { table: "pr_checks" },
);

// What runRank reads (src/rank/index.ts): the rank lane's work test. Only the columns that move a score.
registerTriggerSource("rank-inputs",
  { table: "items", ops: ["INSERT","DELETE"] },
  { table: "items", ops: ["UPDATE"], when: "old.state IS NOT new.state OR old.kind IS NOT new.kind OR old.additions IS NOT new.additions OR old.deletions IS NOT new.deletions" },
);

// What the item trace reads that no page topic watches.
registerTriggerSource("trace",
  { table: "pr_files" },
  { table: "pr_commits" },
  { table: "item_activity" },
);
