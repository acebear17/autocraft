// The live topics this module's tables feed (src/db/live.ts).
import { registerTriggerSource } from "../../db/live.ts";

// A statement removed makes its source a candidate again. Operators' comments, chat messages and roles are registered by the
// mirror, chat and access modules.
registerTriggerSource("statement-sources",
  { table: "owner_statements", ops: ["DELETE"] },
);
