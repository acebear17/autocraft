// The labels stage is queued only for a repo with an item due for labels, and its idle hold reads that repo's due items, not global
// topic counters, which move with any change on any repo: without this a repo got a new idle job after every unrelated change, also
// when a job could not label its due item.
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyProposals, detectAutopilot, LANES } from "../src/runner/autopilot.ts";
import { T0, world } from "./world-db.ts";

test("labels-apply is not queued for a repo with no item due for labels, whatever other topics do", async () => {
  const w = await (await world()).repo();
  // An open issue without a classification: nothing to label.
  await w.db.prepare("INSERT INTO items (repo, number, kind, state, title, body, author, created_at, updated_at) VALUES ('app', 1, 'issue', 'OPEN', 'A', 'b', 'someone', ?, ?)").run(T0, T0);
  const lanes = LANES.filter((l) => l.name === "labels");
  assert.deepEqual((await detectAutopilot(w.db, { lanes })).proposals, []);

  // An input topic labelling does not read moves.
  const before = await w.db.seqs(["checks"]);
  await w.db.prepare(`INSERT INTO pr_checks (repo, number, head_oid, state, is_draft, overall, checks, mergeable, maintainer_can_modify, fetched_at)
    VALUES ('app', 9, 'sha9', 'OPEN', 0, 'success', '[]', 'MERGEABLE', 1, ?)`).run(T0);
  assert.notDeepEqual(await w.db.seqs(["checks"]), before, "the unrelated topic moved");
  assert.deepEqual((await detectAutopilot(w.db, { lanes })).proposals, []);

  // An issue with a settled classification is due for its labels: the repo gets a job.
  await w.issue(2, { label: "bugfix" });
  assert.deepEqual((await detectAutopilot(w.db, { lanes })).proposals.map((p) => [p.step, p.params.repo]), [["labels-apply", "app"]]);
});

test("a repo whose due item a job could not label is not queued again until its due items change", async () => {
  const w = await (await world()).repo();
  await w.issue(2, { label: "bugfix" });
  // The lane's clock reading (it changes every 4 hours) is fixed, so a 4-hour mark passing during the test cannot change the fingerprint.
  const lanes = LANES.filter((l) => l.name === "labels").map((l) => ({ ...l, extra: async () => "0" }));
  const found = await detectAutopilot(w.db, { lanes });
  assert.deepEqual(found.proposals.map((p) => [p.step, p.params.repo]), [["labels-apply", "app"]]);
  const [job] = await applyProposals(w.db, found.proposals);
  assert.ok(job, "the job was queued");

  // The job ends without errors but labels nothing (e.g. no node id for #2): #2 is still due.
  const at = new Date().toISOString();
  await w.db.prepare("UPDATE jobs SET state = 'done', started_at = ?, ended_at = ?, items = 0, acted = 0 WHERE id = ?").run(at, at, job);

  // An input topic labelling does not read moves: the repo's due items are as the idle job saw them.
  const before = await w.db.seqs(["checks"]);
  await w.db.prepare(`INSERT INTO pr_checks (repo, number, head_oid, state, is_draft, overall, checks, mergeable, maintainer_can_modify, fetched_at)
    VALUES ('app', 9, 'sha9', 'OPEN', 0, 'success', '[]', 'MERGEABLE', 1, ?)`).run(T0);
  assert.notDeepEqual(await w.db.seqs(["checks"]), before, "the unrelated topic moved");
  const held = await detectAutopilot(w.db, { lanes });
  assert.deepEqual(held.proposals, []);
  assert.match(held.status?.["labels-apply"] ?? "", /input has not changed/);

  // A new item due for labels in that repo changes its input: the repo gets a job again.
  await w.issue(3, { label: "bugfix" });
  assert.deepEqual((await detectAutopilot(w.db, { lanes })).proposals.map((p) => [p.step, p.params.repo]), [["labels-apply", "app"]]);
});
