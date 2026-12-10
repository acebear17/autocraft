// The live topics this module's tables feed (src/db/live.ts).
import { registerTriggerSource } from "../../db/live.ts";

// diff_facts: what the merge rule reads from a reviewed head's diff (sensitive content, size, extras pending).
registerTriggerSource("reviews",
  { table: "opus_reviews" },
  { table: "review_posts" },
);

// What decides an item's next pipeline step: the review of its head.
registerTriggerSource("steps",
  { table: "opus_reviews" },
);

// What the item trace reads that no page topic watches.
registerTriggerSource("trace",
  { table: "opus_review_history" },
);
