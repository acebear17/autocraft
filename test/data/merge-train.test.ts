// The merge train's rows (src/data/merge/train.ts) on each engine: a layered batch reads back as one stack.
import assert from "node:assert/strict";
import { loadEjections, loadTrain, openBurst, recordCarLanded, recordEjections, saveMainMark, settleEjections, updateCars } from "../../src/data/merge/index.ts";
import { queryDb } from "../../src/db/query-db.ts";
import { AUTO_RULE } from "../../src/item/contract.ts";
import { AT, both } from "./app-db.ts";

both("a layered batch reads back as one stack with its main mark, runs and ejections", async ({ db }) => {
  const opened = await openBurst(db, [
    { repo: "app", base: "m1", tip: "t1", below: null, root: "m1", members: [{ number: 1, head: "h1", resolved: false }, { number: 2, head: "h2", resolved: false }] },
    { repo: "app", base: "t1", tip: "t2", below: null, root: "m1", members: [{ number: 3, head: "h3", resolved: true }] },
  ], AT, "run-1");
  await updateCars(db, "app", [{ id: opened[1]!.id, at: AT, set: { state: "open", runIds: [11, 12], pr: { number: 900, url: "https://github.com/o/app/pull/900" } } }]);
  await saveMainMark(db, "app", { sha: "m1", by: "train", at: AT });
  const [ej] = await recordEjections(db, [{ repo: "app", number: 2, head: "h2", car: opened[0]!.id, at: AT, source: "model", reason: "breaks the parser" }]);
  await settleEjections(db, "app", [ej!], "held");

  const train = await loadTrain(db, "app");
  assert.deepEqual(train.main, { sha: "m1", by: "train", at: AT });
  assert.deepEqual(train.cars.map((c) => c.id), opened.map((c) => c.id), "bottom first");
  assert.equal(train.cars[1]!.below, train.cars[0]!.id, "the upper car is built on the one below");
  assert.ok(train.cars.every((c) => c.burstId === train.cars[0]!.id), "both cars name the burst");
  assert.deepEqual(train.cars[1]!.members, [{ number: 3, head: "h3", resolved: true }]);
  assert.deepEqual(train.cars[1]!.runIds, [11, 12]);
  assert.equal(train.cars[1]!.pr?.number, 900);
  assert.notEqual(train.cars[0]!.branch, train.cars[1]!.branch);
  assert.deepEqual((await loadEjections(db, "app")).map((e) => e.outcome), ["held"]);
  assert.deepEqual(await loadEjections(db, "app", { open: true }), []);
});

both("a landed car records a person's merge only for a member a person approved; the rule's and an unknown approval are the rule's", async ({ db }) => {
  const [car] = await openBurst(db, [{ repo: "app", base: "m1", tip: "t1", below: null, root: "m1", members: [1, 2, 3].map((n) => ({ number: n, head: `h${n}`, resolved: false })) }], AT, "run-1");
  const q = queryDb(db);
  // 3 has no item row: the item left the queue before the landing was recorded.
  await q.run(q.k.insertInto("main.item_state").values([["ann", 1], [AUTO_RULE, 2]].map(([by, number]) => ({ repo: "app", number: number as number, kind: "pr", state: "merged", goal: "merge", approved_by: by as string, approved_at: AT, approved_via: "github", updated_at: AT }))));
  await recordCarLanded(db, { repo: "app", car: car!.id, at: AT, mainSha: "t1", runId: "train:app", by: "train", members: [1, 2, 3].map((n) => ({ number: n, head: `h${n}` })) });
  const rows = await q.all(q.k.selectFrom("main.merges").select(["number", "path", "outcome"]).orderBy("number"));
  assert.deepEqual(rows.map((r) => [Number(r.number), r.path, r.outcome]), [[1, "maintainer", "merged"], [2, "rule", "merged"], [3, "rule", "merged"]]);
});
