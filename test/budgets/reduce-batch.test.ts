// The round-trip budget of a page of item events (src/item/events.ts applyPage, src/item/reduce.ts reduceBatch): the events a
// write committed reach the reducer together, and a page of comments that change nothing costs one facts load for the page,
// however many items it holds within one chunk of the facts load (FACTS_CHUNK; the budget measures 100 items, below it).
// Beside test/reduce-batch-cost.test.ts, whose worlds it shares.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { FACTS_CHUNK } from "../../src/data/item/facts-query.ts";
import { emitOn } from "../../src/item/events.ts";
import { installFactsDeps, shadowFacts } from "../../src/item/facts.ts";
import { reduceRound } from "../../src/item/batch.ts";
import type { ItemEvent } from "../../src/item/contract.ts";
import { comments, item, range, setup } from "../helpers/core-cost.ts";
import { T1 } from "../world-db.ts";
import { expectBudget, K } from "./budget.ts";

// The budget counts one way's statements: the shadow check loads the facts both ways and is left off here.
shadowFacts(null);

afterEach(() => { installFactsDeps({}); });

for (const way of ["loaders", "one"] as const) test(`a page of quiet comments costs one facts load at a hundred items as at one (${way})`, async () => {
  await expectBudget(`event page (${way})`, async (k) => {
    const w = await setup(k, way);
    // A first page warms the caches, as a running service has them.
    await w.db.write(() => emitOn(w.db, comments(range(1, k), 1, "warm")));
    const events = comments(range(1, k), 1, "a");
    return {
      db: w.db, file: w.file,
      warm: async (on) => await on.write(() => emitOn(on, comments(range(1, k), 1, "warm-measured"))),
      run: async (on) => {
        await on.write(() => emitOn(on, events));
        assert.deepEqual(await w.rows("SELECT id FROM item_event_inbox"), [], "every event of the page was applied");
      },
    };
  }, { perUnit: 0, chunk: FACTS_CHUNK });
});

/** AutoCraft's own push on each PR: each keeps a history line, so each item's step writes. */
const pushes = (nums: number[], round: string): ItemEvent[] =>
  nums.map((n): ItemEvent => ({ item: item(n), at: T1, kind: "head-moved", head: `${round}${n}`.padEnd(40, "b"), own: true, pusher: null }));

for (const way of ["loaders", "one"] as const) test(`a page whose steps all write costs one round at a hundred items as at one (${way})`, async () => {
  await expectBudget(`writing event page (${way})`, async (k) => {
    const w = await setup(k, way);
    await w.db.write(() => emitOn(w.db, comments(range(1, k), 1, "warm")));
    return {
      db: w.db, file: w.file,
      warm: async (on) => await on.write(() => emitOn(on, pushes(range(1, k), "w"))),
      run: async (on) => {
        await on.write(() => emitOn(on, pushes(range(1, k), "a")));
        assert.deepEqual(await w.rows("SELECT id FROM item_event_inbox"), [], "every event of the page was applied");
        assert.equal(Number((await w.rows("SELECT count(*) AS n FROM item_events WHERE kind = 'head-moved'"))[0]!.n), 2 * k, "each push keeps its line");
      },
    };
  }, { perUnit: ROUND_STATEMENTS_PER_ITEM, tripsPerUnit: 0, chunk: FACTS_CHUNK });
});

/** Statements each item of a round adds where all of them write: its history line (Postgres sends them with the COMMIT). */
const ROUND_STATEMENTS_PER_ITEM = 1;

test("a round of a hundred items that all write costs three round trips: the facts load, the locking read, the writes with the COMMIT", async () => {
  const { many } = await expectBudget("reducer round", async (k) => {
    const w = await setup(k, "one");
    await w.db.write(() => emitOn(w.db, comments(range(1, k), 1, "warm")));
    const units = (round: string) => pushes(range(1, k), round).map((e) => ({ item: e.item, events: [e], at: e.at, kind: e.kind }));
    return {
      db: w.db, file: w.file,
      warm: async (on) => await reduceRound(on, units("w")),
      run: async (on) => {
        const out = await reduceRound(on, units("a"));
        assert.ok([...out.values()].every((x) => x.ok), "every item was applied");
      },
    };
  }, { perUnit: ROUND_STATEMENTS_PER_ITEM, tripsPerUnit: 0, chunk: FACTS_CHUNK });
  if (many.roundTrips) assert.ok(many.roundTrips <= 3, `${many.roundTrips} round trips for a round of ${K} items`);
});
