// The Stats headline counts merges per day split by who carried them, each reviewed PR and implemented issue once however
// many tasks it had, and the backlog change as the items created minus the items closed in the period.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { headlineFacts } from "../src/data/views/funnel.ts";
import { T0, T1, world, type World } from "./world-db.ts";

let current: World | null = null;
afterEach(() => current?.close());

test("the headline counts merges per day, reviewed PRs, implemented issues and the backlog change", async () => {
  const w = (current = await (await world()).repo());
  for (const n of [1, 2, 3, 4]) await w.pr(n);
  for (const n of [5, 6]) await w.issue(n);
  await w.db.prepare("INSERT INTO item_state (repo, number, kind, state, updated_at, started_by, started_at, started_via) VALUES ('app', 1, 'pr', 'merged', ?, 'mira', ?, 'github')").run(T0, T0);
  await w.db.prepare("UPDATE items SET state = 'MERGED', closed_at = ? WHERE number IN (1, 2)").run(T1);
  // Merged before the period: neither a merge nor a close of it.
  await w.db.prepare("UPDATE items SET state = 'MERGED', created_at = '2025-12-20T00:00:00Z', closed_at = '2025-12-25T00:00:00Z' WHERE number = 3").run();
  const task = (n: number, kind: string, outcome: string) => w.db.prepare(`INSERT INTO tasks (repo, number, kind, pushes, state, outcome, created_at, ended_at) VALUES ('app', ?, ?, ?, 'done', ?, ?, ?)`).run(n, kind, kind === "implement" ? 1 : 0, outcome, T0, T1);
  await task(4, "review", "replied");
  await task(4, "review", "needs-decision");
  await task(1, "review", "failed");
  await task(5, "review", "replied");
  await task(5, "implement", "pushed");
  await task(5, "implement", "pushed");
  await task(6, "implement", "failed");

  const f = await headlineFacts(w.db, ["app"], T0);
  const day = T1.slice(0, 10);
  assert.deepEqual(f.merged.map((m) => [m.day, m.ours, m.n]).sort(), [[day, false, 1], [day, true, 1]]);
  assert.equal(f.reviewed, 1);
  assert.equal(f.implemented, 1);
  assert.equal(f.open, 3);
  assert.equal(f.created - f.closed, 3);
  assert.deepEqual(await headlineFacts(w.db, [], T0), { merged: [], created: 0, closed: 0, open: 0, reviewed: 0, implemented: 0 });
});
