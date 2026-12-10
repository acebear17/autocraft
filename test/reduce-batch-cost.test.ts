// The statement budget of a page of item events (src/item/events.ts applyPage, src/item/reduce.ts reduceBatch): the events a write
// committed reach the reducer together, one read finds those applied before, one facts load reads every item's facts, each item's
// events fold into one step that runs in memory, and only an item whose step writes takes the locked step, on the page's facts.
// So a page costs about one facts load, however many events each item has, and an item that writes about a locked step without
// its facts load. Measured both ways (a statement per loader, and the facts statement). On Postgres (the test suite's Postgres
// run) the round trips are bounded the same way.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { DbStats } from "../src/db/index.ts";
import type { ItemEvent } from "../src/item/contract.ts";
import { installFactsDeps, loadFacts, preloadFactsMany, shadowFacts } from "../src/item/facts.ts";
import { emitOn } from "../src/item/events.ts";
import { reduceBatch, type ReduceDeps } from "../src/item/reduce.ts";
import { addPr, comments, item, range, setup } from "./helpers/core-cost.ts";
import { T1, type World } from "./world-db.ts";

/**
 * Statements per item of a page whose steps change nothing (one facts load for the page, read every item's applied events and
 * delete their inbox rows), measured at 10 items with a margin: the load's statements are shared, so the bound per item falls
 * as the page grows.
 */
const PER_ITEM = { loaders: 5, one: 2 } as const;
/**
 * Statements of the locked step of an item whose fold writes, with the page's facts (the lock with the events applied before, the
 * writes, the history lines, and for a new item the re-check of what waits on it), measured with a margin.
 */
const LOCKED = { loaders: 8, one: 8 } as const;

// The budgets count one way's statements: the shadow check loads the facts both ways and is left off here.
shadowFacts(null);

afterEach(() => { installFactsDeps({}); });

/** `per` of AutoCraft's own pushes on each PR: each keeps a history line, so each item takes the locked step. */
const pushes = (nums: number[], per: number, round: string): ItemEvent[] =>
  nums.flatMap((n) => range(1, per).map((j): ItemEvent => ({ item: item(n), at: T1, kind: "head-moved", head: `${round}${n}x${j}`.padEnd(40, "b"), own: true, pusher: null })));

/** Emits `events` in one write, as the mirror does with a page, and measures it with what the commit applies. */
async function page(w: World, events: ItemEvent[]): Promise<DbStats> {
  const { stats } = await w.db.meter(() => w.db.write(() => emitOn(w.db, events)));
  const left = await w.rows("SELECT id FROM item_event_inbox");
  assert.deepEqual(left, [], "every event of the page was applied");
  return stats;
}

const shown = (s: DbStats): string => `${s.statements} statements${s.roundTrips ? `, ${s.roundTrips} round trips` : ""}`;

for (const way of ["loaders", "one"] as const) test(`a page of events costs one facts load, however many events each item has (${way})`, async () => {
  const n = 10;
  const w = await setup(2 * n, way);
  // A first page warms the handle's caches, as a running service has them.
  await page(w, comments(range(1, 2 * n), 1, "warm"));
  const one = await page(w, comments(range(1, n), 1, "a"));
  const three = await page(w, comments(range(1, n), 3, "b"));
  const twice = await page(w, comments(range(1, 2 * n), 1, "c"));
  console.log(`page of comments (${way}): ${n} items × 1: ${shown(one)}; ${n} items × 3: ${shown(three)}; ${2 * n} items × 1: ${shown(twice)}`);
  assert.ok(one.statements <= n * PER_ITEM[way], `${n} items: ${one.statements} statements, budget ${n} × ${PER_ITEM[way]}`);
  assert.ok(three.statements <= one.statements, `three events per item: ${three.statements} statements, one: ${one.statements}`);
  assert.ok(twice.statements <= 2 * n * PER_ITEM[way] && twice.statements < 2 * one.statements, `${2 * n} items: ${twice.statements} statements, ${n}: ${one.statements}`);
  if (one.roundTrips) {
    assert.ok(three.roundTrips <= one.roundTrips, `three events per item: ${three.roundTrips} round trips, one: ${one.roundTrips}`);
    assert.ok(twice.roundTrips < 2 * one.roundTrips, `${2 * n} items: ${twice.roundTrips} round trips, ${n}: ${one.roundTrips}`);
  }
  const lines = await w.rows("SELECT COUNT(*) AS n FROM item_events");
  assert.deepEqual(lines, [{ n: 0 }], "comments that change nothing keep no history line");
});

for (const way of ["loaders", "one"] as const) test(`an item whose folded step writes costs about one locked step, and folding three events costs no more than one (${way})`, async () => {
  const n = 10;
  const w = await setup(n, way);
  await page(w, comments(range(1, n), 1, "warm"));
  const quiet = await page(w, comments(range(1, n), 1, "a"));
  const one = await page(w, pushes(range(1, n), 1, "a"));
  const three = await page(w, pushes(range(1, n), 3, "b"));
  console.log(`page of pushes (${way}): quiet ${shown(quiet)}; ${n} items × 1: ${shown(one)}; ${n} items × 3: ${shown(three)}`);
  assert.ok(one.statements <= quiet.statements + n * LOCKED[way], `${one.statements} statements, budget ${quiet.statements} + ${n} × ${LOCKED[way]}`);
  assert.ok(three.statements <= one.statements, `three pushes per item: ${three.statements} statements, one: ${one.statements}`);
  if (one.roundTrips) assert.ok(three.roundTrips <= one.roundTrips, `three pushes per item: ${three.roundTrips} round trips, one: ${one.roundTrips}`);
  // Exactly once: every push keeps its line under its key, one each.
  const keys = await w.rows("SELECT event_key, COUNT(*) AS n FROM item_events WHERE event_key LIKE 'head:%' GROUP BY event_key HAVING COUNT(*) > 1");
  assert.deepEqual(keys, [], "no key twice");
  const recorded = await w.rows("SELECT COUNT(*) AS n FROM item_events WHERE event_key LIKE 'head:%'");
  assert.equal(Number(recorded[0]!.n), n * 4, "each push applied once");
  // The same page again (a redelivery): every event was applied, so nothing is.
  const again = await page(w, pushes(range(1, n), 3, "b"));
  assert.ok(again.statements <= quiet.statements, `a page applied before: ${again.statements} statements, a quiet page ${quiet.statements}`);
  assert.equal(Number((await w.rows("SELECT COUNT(*) AS n FROM item_events WHERE event_key LIKE 'head:%'"))[0]!.n), n * 4, "and none applied twice");
});

for (const way of ["loaders", "one"] as const) test(`a page of new PRs costs one facts load and about a locked step each (${way})`, async () => {
  const n = 10;
  const w = await setup(n, way);
  await page(w, comments(range(1, n), 1, "warm"));
  const quiet = await page(w, comments(range(1, n), 1, "a"));
  for (const i of range(n + 1, 2 * n)) await addPr(w, i, false);
  // Each new PR is opened, and a comment on it comes in the same page.
  const opened = await page(w, range(n + 1, n).flatMap((i): ItemEvent[] => [
    { item: item(i), at: T1, kind: "opened", itemKind: "pr" }, { item: item(i), at: T1, kind: "comment", author: "someone", commentId: `C-new-${i}` },
  ]));
  console.log(`page of new PRs (${way}): quiet ${shown(quiet)}; ${n} new: ${shown(opened)}`);
  assert.ok(opened.statements <= quiet.statements + n * LOCKED[way], `${opened.statements} statements, budget ${quiet.statements} + ${n} × ${LOCKED[way]}`);
  const rows = await w.rows("SELECT number FROM item_state WHERE number > ? ORDER BY number", n);
  assert.equal(rows.length, n, "every new PR has its row");
  // The opening's line tells the row as new, as a step that makes the row itself does.
  const first = await w.rows("SELECT state_before, line FROM item_events WHERE number = ? ORDER BY id", n + 1);
  assert.equal(first[0]!.state_before, null, `the first line starts from no state: ${JSON.stringify(first)}`);
  assert.match(String(first.at(-1)!.line), /Not started/, "and the last tells the state the row is in");
  assert.deepEqual((await w.rows("SELECT event_key FROM item_events WHERE number = ? AND event_key IS NOT NULL", n + 1)).map((r) => r.event_key), [`comment:C-new-${n + 1}`], "the comment folded with the opening is recorded as applied");
});

test("the locked step of a page uses the page's facts while its lock finds the item as the page read it, and loads them again when a task started between", async () => {
  const w = await setup(2, "loaders");
  let loads = 0;
  let between = async (): Promise<void> => {};
  const deps: Partial<ReduceDeps> = {
    loadFacts: async (...args) => { loads++; return await loadFacts(...args); },
    preloadFactsMany: async (...args) => { const load = await preloadFactsMany(...args); await between(); return load; },
  };
  const apply = (round: string) => reduceBatch(w.db, [{ item: item(1), events: pushes([1], 1, round) }], deps);
  assert.deepEqual([...(await apply("a")).values()], [null]);
  assert.equal(loads, 0, "the page's facts serve the locked step");
  between = async () => {
    await w.db.prepare("INSERT INTO tasks (repo, number, kind, scope, pushes, trigger, state, created_at) VALUES ('app', 1, 'review', 'full', 0, '{}', 'queued', ?)").run(T1);
  };
  assert.deepEqual([...(await apply("b")).values()], [null]);
  assert.equal(loads, 1, "a task queued after the page's load: the step loads the facts again under its lock");
});
