// The live topic the stage log feeds (src/db/live.ts).
import { registerTriggerSource } from "../../db/live.ts";

registerTriggerSource("stages",
  { table: "stages" },
);
