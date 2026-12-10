// The live topics this module's tables feed (src/db/live.ts).
import { registerTriggerSource, settingsTopicKeys } from "../../db/live.ts";
import { GITHUB_ACTIONS } from "../../github/actions.ts";

registerTriggerSource("repos",
  { table: "tracked_repos" },
);

registerTriggerSource("jobs",
  { table: "stage_limits" },
  { table: "stage_trips" },
);

// The breaker and limit rows alone, for pages that do not follow every job.
registerTriggerSource("limits",
  { table: "stage_limits" },
  { table: "stage_trips" },
);

// Settings a page shows but the build switches (on `build-features`, no planner input), the Fix red main approvals and the tracked
// repos with their switches (also on `repos`): every process that holds a reading of them (src/data/control/held.ts) hears of a
// change through the `settings` channel, which both topics notify (src/db/live.ts NOTIFY_CHANNELS).
registerTriggerSource("settings",
  { table: "settings", when: settingsTopicKeys("new_key") },
  { table: "repo_step_approvals" },
  { table: "tracked_repos" },
);

// Rows of the audit table that record a write on GitHub.
registerTriggerSource("github",
  { table: "audit", ops: ["INSERT", "UPDATE"], when: `new.action IN (${Object.keys(GITHUB_ACTIONS).map((a) => `'${a}'`).join(", ")})` },
);

// A purge of old audit rows. Their inserts and updates are the `github` topic's; the access topic follows the same table's deletes only.
registerTriggerSource("access",
  { table: "audit", ops: ["DELETE"] },
);

// What decides an item's next pipeline step: its repo's switch, the breakers and the pipeline login.
registerTriggerSource("steps",
  { table: "stage_trips" },
  { table: "tracked_repos" },
  { table: "settings", when: "new_key = 'pipeline_login'" },
);

// What runRank reads (src/rank/index.ts): which repos are tracked.
registerTriggerSource("rank-inputs",
  { table: "tracked_repos" },
);
