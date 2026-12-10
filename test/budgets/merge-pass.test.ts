// The round-trip budget of one repo's merge pass, as the merge job runs it (src/runner/core-steps.ts mergeStep): the real pass
// (runQueue and the train, src/merge/adapter.ts) over the PRs waiting in the repo's queue, inside the pass's shared reads, its
// `car-place` events applied together (applyPlaces). No car forms, so every queued PR is told its place.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { MERGE_PASS_TRIPS, resetPathsForTests, takePaths } from "../../src/db/path-meter.ts";
import type { StatRow } from "../../src/data/jobs/types.ts";
import { installFactsDeps } from "../../src/item/facts.ts";
import { forgetTold } from "../../src/merge/train/pass.ts";
import { mergeStep } from "../../src/runner/core-steps.ts";
import { queuedSetup, trainMerge } from "../helpers/queue-world.ts";
import { T1 } from "../world-db.ts";
import { asJob, expectBudget } from "./budget.ts";

/** T1 as the service writes times. */
const AT = new Date(T1).toISOString();
/** Statements each further queued PR adds on main today. */
const PER_PR = 0;
/**
 * Round trips of the repo's pass on Postgres today (its `merge:<repo>` round: its reads, its place writes, its lane's release). The
 * fresh world adds two writes a steady pass does not make: the default branch head seen first, and the first PR's car-of-one try.
 */
const PASS_TRIPS = 9;
/** Statements of the repo's pass today. */
const PASS_STATEMENTS = 32;

afterEach(() => { installFactsDeps({}); forgetTold(); });

const noWrites = async () => ({ ok: true as const, result: null });

test("one repo's merge pass costs a fixed amount per queued PR it tells its place", async () => {
  const passes: StatRow[] = [];
  await expectBudget("merge pass", async (k) => {
    forgetTold();
    const w = await queuedSetup(k);
    const merge = trainMerge();
    return {
      db: w.db, file: w.file,
      run: async (on) => {
        resetPathsForTests();
        await asJob(on, () => mergeStep(on, AT, { querier: null, merge, send: noWrites }));
        assert.deepEqual([...merge.told.values()], Array.from({ length: k }, () => 1), "every queued PR is told its place once");
        const pass = takePaths().find((r) => r.scope === "merge:app");
        assert.equal(pass?.calls, 1, "the job runs one pass of the repo's lane");
        passes.push(pass!);
      },
    };
  }, { perUnit: PER_PR });
  for (const p of passes) {
    console.log(`merge pass of one repo: ${p.statements} statements, ${p.round_trips} round trips`);
    assert.ok(p.statements <= PASS_STATEMENTS, `one repo's pass: ${p.statements} statements, budget ${PASS_STATEMENTS}`);
    // Round trips are counted on Postgres only.
    assert.ok(p.round_trips <= Math.min(PASS_TRIPS, MERGE_PASS_TRIPS), `one repo's pass: ${p.round_trips} round trips, budget ${PASS_TRIPS}`);
  }
});
