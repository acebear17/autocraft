// The round-trip budget of a sweep page (src/item/sweep.ts): its re-runs read a page of items at once and run each item's step in
// memory, so a sweep where nothing changes costs the same at any size within one page (FACTS_CHUNK). Beside
// test/sweep-cost.test.ts, whose worlds it shares.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { FACTS_CHUNK } from "../../src/data/item/facts-query.ts";
import { installFactsDeps, shadowFacts } from "../../src/item/facts.ts";
import { sweep } from "../../src/item/sweep.ts";
import { settled, settledRed } from "../helpers/core-cost.ts";
import { T1 } from "../world-db.ts";
import { expectBudget } from "./budget.ts";

// The budget counts one way's statements: the shadow check loads the facts both ways and is left off here.
shadowFacts(null);

afterEach(() => { installFactsDeps({}); });

test("a sweep page where nothing changes costs the same at a hundred items as at one", async () => {
  await expectBudget("sweep page", async (k) => {
    const w = await settled(k);
    return {
      db: w.db, file: w.file,
      warm: (on) => sweep(on, T1),
      run: async (on) => {
        const report = await sweep(on, T1);
        assert.equal(report.checked, k, "the sweep re-runs every item");
        assert.deepEqual(report.corrected, [], "and corrects none");
      },
    };
  }, { perUnit: 0, chunk: FACTS_CHUNK });
});

test("a sweep page whose items all compare their CI with the red default branch reads the branch once, at any size", async () => {
  await expectBudget("sweep page, red default branch", async (k) => {
    const w = await settledRed(k);
    return {
      db: w.db, file: w.file,
      warm: (on) => sweep(on, T1),
      run: async (on) => {
        const report = await sweep(on, T1);
        assert.equal(report.checked, k, "the sweep re-runs every item");
        assert.deepEqual(report.corrected, [], "and corrects none");
      },
    };
  }, { perUnit: 0, chunk: FACTS_CHUNK });
});
