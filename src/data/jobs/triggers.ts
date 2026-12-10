// The live topics this module's tables feed (src/db/live.ts).
import { registerTriggerSource } from "../../db/live.ts";

registerTriggerSource("jobs",
  { table: "jobs" },
);

// Jobs that ended, whoever asked for them and whenever their end is dated, and leases given back: what they kept others from can start.
registerTriggerSource("job-ends",
  { table: "jobs", ops: ["INSERT"], when: "new.ended_at IS NOT NULL" },
  { table: "jobs", ops: ["UPDATE"], when: "new.ended_at IS NOT NULL AND old.ended_at IS NOT new.ended_at" },
  { table: "work_leases", ops: ["DELETE"] },
);

// What the item trace reads that no page topic watches.
registerTriggerSource("trace",
  { table: "job_items" },
  { table: "jobs", ops: ["INSERT"] },
  { table: "jobs", ops: ["UPDATE"], when: "old.state IS NOT new.state OR old.started_at IS NOT new.started_at OR old.ended_at IS NOT new.ended_at" },
);
