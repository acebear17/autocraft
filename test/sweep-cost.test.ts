// The statement budget of a sweep (src/item/sweep.ts) with the facts statement on: its re-runs read a page of items at once and
// run each item's step in memory, so a sweep where nothing changes costs the same at any size within one page (FACTS_CHUNK), and
// the items it changes take their steps together in a round (src/item/batch.ts reduceRound), so a sweep that changes k items costs
// that plus one round, whatever k is within a round.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { DbStats } from "../src/db/index.ts";
import { installFactsDeps, shadowFacts } from "../src/item/facts.ts";
import { sweep, SWEEP_DEPS, type SweepReport } from "../src/item/sweep.ts";
import { refreshWriteSettings } from "./budgets/budget.ts";
import { settled } from "./helpers/core-cost.ts";
import { T1, type World } from "./world-db.ts";

/** Statements one round of the changed items adds (its facts load, its write and the page's second read of their rows), with a margin. */
const ROUND = 16;
/** Statements each changed item adds to the round's write (its row and its history line), which goes out as one message on Postgres. */
const WRITES = 2;
/** Postgres round trips of the same, with a margin. */
const ROUND_TRIPS = 8;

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

  // A lost event leaves rows waiting on another layer than the one their queued review waits for: the sweep corrects exactly
  // those, in one round, whether there are 3 or 30 of them.
  let few: DbStats | null = null;
  for (const stale of [[7, 23, 51], Array.from({ length: 30 }, (_, i) => 2 * i + 1)]) {
    for (const n of stale) await large.db.prepare("UPDATE item_state SET wait_ref = 'pod' WHERE repo = 'app' AND number = ?").run(n);
    const fixed = await metered(large);
    console.log(`sweep of 60 items with ${stale.length} changed: ${shown(fixed.stats)}`);
    assert.deepEqual(fixed.value.corrected.map((c) => c.item.number), stale, "the stale rows, and only they, are corrected");
    assert.deepEqual(fixed.value.violations, [], "and no fault is left");
    const rows = await large.rows("SELECT number FROM item_state WHERE wait_ref IS DISTINCT FROM 'workspace' ORDER BY number");
    assert.deepEqual(rows, [], "every row waits for the workspace again");
    const budget = quiet60.stats.statements + ROUND + WRITES * stale.length;
    assert.ok(fixed.stats.statements <= budget, `${fixed.stats.statements} statements, budget ${budget}`);
    if (fixed.stats.roundTrips) {
      assert.ok(fixed.stats.roundTrips <= quiet60.stats.roundTrips + ROUND_TRIPS, `${fixed.stats.roundTrips} round trips, budget ${quiet60.stats.roundTrips} + ${ROUND_TRIPS}`);
    }
    if (few?.roundTrips) assert.ok(fixed.stats.roundTrips <= few.roundTrips, `30 changed: ${fixed.stats.roundTrips} round trips, 3 changed: ${few.roundTrips}`);
    few ??= fixed.stats;
  }
  const after = await metered(large);
  assert.deepEqual(after.value.corrected, [], "the next sweep corrects nothing");
  assert.ok(after.stats.statements <= quiet60.stats.statements, "and costs what a sweep where nothing changes costs");
});

test("a row whose wait an event moves between the page's read and its round, where the round finds nothing to do, is no correction", async () => {
  const w = await settled(10);
  // Item 7 waits on a stale layer when the page reads it; an event puts it back on the workspace before its round runs.
  await w.db.prepare("UPDATE item_state SET wait_ref = 'pod' WHERE repo = 'app' AND number = 7").run();
  const report = await sweep(w.db, T1, {
    recheckRound: async (db, items, at, stop) => {
      await w.db.prepare("UPDATE item_state SET wait_ref = 'workspace', version = version + 1 WHERE repo = 'app' AND number = 7").run();
      return await SWEEP_DEPS.recheckRound(db, items, at, stop);
    },
  });
  assert.deepEqual(report.corrected, [], "no missed event is reported");
  assert.deepEqual(report.violations, [], "and no fault");
});
