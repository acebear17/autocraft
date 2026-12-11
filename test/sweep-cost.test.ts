// The statement budget of a sweep (src/item/sweep.ts) with the facts statement on: its re-runs read a page of items at once and
// run each item's step in memory, so a sweep where nothing changes costs the same at any size within one page (FACTS_CHUNK), and
// one where k items change costs that plus about one locked reducer step each. Beside test/facts-cost.test.ts, whose `step`
// budget is the locked step's here.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { DbStats } from "../src/db/index.ts";
import { installFactsDeps, shadowFacts } from "../src/item/facts.ts";
import { sweep, type SweepReport } from "../src/item/sweep.ts";
import { refreshWriteSettings } from "./budgets/budget.ts";
import { settled } from "./helpers/core-cost.ts";
import { T1, type World } from "./world-db.ts";

/** Statements of one locked reducer step with the facts statement (test/facts-cost.test.ts BUDGET.one.step). */
const STEP = 18;
/**
 * Postgres round trips of one locked reducer step of the sweep, which takes its page's facts load (BEGIN and COMMIT count): the
 * row lock with the item's facts in one pipelined message, the conditional rows, the deferred writes, with a margin.
 */
const STEP_TRIPS = 8;

// The budgets count one way's statements: the shadow check loads the facts both ways and is left off here.
shadowFacts(null);

afterEach(() => { installFactsDeps({}); });

const shown = (s: DbStats): string => `${s.statements} statements${s.roundTrips ? `, ${s.roundTrips} round trips` : ""}`;
const metered = async (w: World): Promise<{ value: SweepReport; stats: DbStats }> => {
  await refreshWriteSettings(w.db);
  return w.db.meter(() => sweep(w.db, T1));
};

test("a sweep where nothing changes costs no more at 60 items than at 10, and one where k change about a locked step each more", async () => {
  const small = await settled(10);
  const quiet10 = await metered(small);
  const large = await settled(60);
  const quiet60 = await metered(large);
  console.log(`no-change sweep: 10 items ${shown(quiet10.stats)}; 60 items ${shown(quiet60.stats)}`);
  for (const [n, m] of [[10, quiet10], [60, quiet60]] as const) {
    assert.deepEqual(m.value.corrected, [], `the sweep of ${n} corrects nothing`);
    assert.equal(m.value.checked, n, `the sweep of ${n} re-runs every item`);
    assert.deepEqual(m.value.violations, [], `the sweep of ${n} finds no fault`);
  }
  assert.ok(quiet60.stats.statements <= quiet10.stats.statements, `60 items: ${quiet60.stats.statements} statements, 10 items: ${quiet10.stats.statements}`);
  if (quiet10.stats.roundTrips) assert.ok(quiet60.stats.roundTrips <= quiet10.stats.roundTrips, `60 items: ${quiet60.stats.roundTrips} round trips, 10 items: ${quiet10.stats.roundTrips}`);

  // A lost event leaves k rows waiting on another layer than the one their queued review waits for: the sweep corrects
  // exactly those, each with one locked step.
  const stale = [7, 23, 51];
  for (const n of stale) await large.db.prepare("UPDATE item_state SET wait_ref = 'pod' WHERE repo = 'app' AND number = ?").run(n);
  const fixed = await metered(large);
  console.log(`sweep of 60 items with ${stale.length} changed: ${shown(fixed.stats)}`);
  assert.deepEqual(fixed.value.corrected.map((c) => c.item.number), stale, "the stale rows, and only they, are corrected");
  assert.deepEqual(fixed.value.violations, [], "and no fault is left");
  const rows = await large.rows("SELECT number FROM item_state WHERE wait_ref IS DISTINCT FROM 'workspace' ORDER BY number");
  assert.deepEqual(rows, [], "every row waits for the workspace again");
  assert.ok(fixed.stats.statements <= quiet60.stats.statements + stale.length * STEP,
    `${fixed.stats.statements} statements, budget ${quiet60.stats.statements} + ${stale.length} × ${STEP}`);
  if (fixed.stats.roundTrips) {
    assert.ok(fixed.stats.roundTrips <= quiet60.stats.roundTrips + stale.length * STEP_TRIPS,
      `${fixed.stats.roundTrips} round trips, budget ${quiet60.stats.roundTrips} + ${stale.length} × ${STEP_TRIPS}`);
  }
  const after = await metered(large);
  assert.deepEqual(after.value.corrected, [], "the next sweep corrects nothing");
  assert.ok(after.stats.statements <= quiet60.stats.statements, "and costs what a sweep where nothing changes costs");
});
