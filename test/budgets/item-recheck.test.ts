// The round-trip budget of a re-check a caller asks for a set of items it found itself (src/item/reduce.ts recheckItems): here a
// repo's CI setting changing hands, which re-plans every working, waiting and asking item of the repo (src/autoci/index.ts setCi).
// The items go through the reducer's rounds, one facts load and one write for a round of them, as a keyed re-check's do.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { FACTS_CHUNK } from "../../src/data/item/facts-query.ts";
import { setCi } from "../../src/autoci/index.ts";
import { installFactsDeps, shadowFacts } from "../../src/item/facts.ts";
import { settled } from "../helpers/core-cost.ts";
import { asJob, expectBudget } from "./budget.ts";

// The budget counts one way's statements: the shadow check loads the facts both ways and is left off here.
shadowFacts(null);

afterEach(() => { installFactsDeps({}); });

test("a CI setting change re-plans a hundred working items for what it re-plans one", async () => {
  await expectBudget("ci setting re-plan", async (k) => {
    const w = await settled(k);
    let on = false;
    return {
      db: w.db, file: w.file,
      run: async (db) => {
        on = !on;
        assert.equal(await asJob(db, () => setCi(db, "op", "app", on ? "autocraft" : "off")), true, "the setting changed");
      },
    };
  }, { perUnit: 0, chunk: FACTS_CHUNK });
});
