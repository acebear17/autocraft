// The Stats page's item numbers come from item_state: open items split by label (an item without a row is not started), and
// closed items count as AutoCraft's only when a person started or approved them.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { closedSince, doneByRepo, funnelByRepo } from "../src/data/views/funnel.ts";
import { T0, world, type World } from "./world-db.ts";

let current: World | null = null;
afterEach(() => current?.close());

test("the funnel counts open items by label and done items by who carried them", async () => {
  const w = (current = await (await world()).repo());
  for (const n of [1, 2, 3, 4]) await w.issue(n);
  const row = (n: number, state: string, extra = "") => w.db.prepare(`INSERT INTO item_state (repo, number, kind, state, updated_at${extra ? ", started_by, started_at, started_via" : ""}) VALUES ('app', ?, 'issue', ?, ?${extra ? ", 'mira', ?, 'github'" : ""})`).run(...(extra ? [n, state, T0, T0] : [n, state, T0]));
  await row(1, "working", "started");
  await row(2, "asking", "started");
  // Item 3 has no row; item 4 is idle.
  await row(4, "idle");
  const [f] = await funnelByRepo(w.db);
  assert.equal(f!.open, 4);
  assert.deepEqual([f!.working, f!.needsAnswer, f!.notStarted], [1, 1, 2]);

  await w.db.prepare("UPDATE items SET state = 'MERGED', closed_at = ? WHERE number = 1").run(T0);
  await w.db.prepare("UPDATE items SET state = 'CLOSED', closed_at = ? WHERE number IN (3, 4)").run(T0);
  const [d] = await doneByRepo(w.db, "2000-01-01T00:00:00Z");
  assert.deepEqual([d!.merged_pipeline, d!.closed_pipeline, d!.closed_others], [1, 0, 2]);
  const hours = await closedSince(w.db, "2000-01-01T00:00:00Z", [] as never);
  assert.deepEqual(hours.map((h) => h.ours).sort(), [false, false, true]);
});
