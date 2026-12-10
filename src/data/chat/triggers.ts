// The live topics this module's tables feed (src/db/live.ts).
import { registerTriggerSource } from "../../db/live.ts";

// The chat of an item: what people wrote and AutoCraft's recommendations and end lines. Read by the item page; not planner input
// (src/runner/autopilot.ts INPUT_TOPICS): a message that matters to the pipeline comes with the workflow or turn row it produced.
registerTriggerSource("chat",
  { table: "chat_conversations" },
  { table: "chat_messages" },
);

// A person's chat message that copies no GitHub comment may become an owner statement when an operator wrote it
// (src/data/memory/statements.ts); statementsDue (src/memory/statements.ts) collects only when this moved.
registerTriggerSource("statement-sources",
  { table: "chat_messages", ops: ["INSERT", "UPDATE"],
    when: "new.kind = 'said' AND new.github_comment_id IS NULL AND new.turn_id IS NULL AND EXISTS (SELECT 1 FROM access sa WHERE sa.login = new.author AND sa.role = 'operator')",
    pg: "new.kind = 'said' AND new.github_comment_id IS NULL AND new.turn_id IS NULL AND EXISTS (SELECT 1 FROM access sa WHERE sa.login = new.author::citext AND sa.role = 'operator')" },
);
