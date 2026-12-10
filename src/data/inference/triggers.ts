// The live topics this module's tables feed (src/db/live.ts).
import { registerTriggerSource } from "../../db/live.ts";

registerTriggerSource("usage",
  { table: "token_usage" },
);

registerTriggerSource("agents",
  { table: "agent_runs" },
  { table: "agent_run_items" },
  { table: "agent_run_texts" },
);

// The nightly selection, runs, results and bench points; written by the nightly step's bookkeeping, not planner input.
registerTriggerSource("nightly",
  { table: "nightly_selection" },
  { table: "nightly_runs" },
  { table: "nightly_results" },
  { table: "nightly_bench" },
);

// What the item trace reads that no page topic watches. A model call's progress line is not a change here.
registerTriggerSource("trace",
  { table: "agent_run_items" },
  { table: "agent_run_tools" },
  { table: "agent_runs", ops: ["INSERT"] },
  { table: "agent_runs", ops: ["UPDATE"], when: "old.state IS NOT new.state OR old.ended_at IS NOT new.ended_at OR old.cost_usd IS NOT new.cost_usd OR old.summary IS NOT new.summary" },
);

// A running call's live events, the stored transcript that replaces them and the run's end: read by the run's transcript page, not planner input.
registerTriggerSource("live-transcripts",
  { table: "live_transcript_chunks", ops: ["INSERT", "DELETE"] },
  { table: "agent_run_transcripts", ops: ["INSERT"] },
  { table: "agent_runs", ops: ["UPDATE"], when: "old.state IS NOT new.state" },
);
