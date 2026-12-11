// The labels stage is queued only for a repo with an item due for labels, and its idle hold reads that repo's due items, not global
// topic counters, which move with any change on any repo: without this a repo got a new idle job after every unrelated change, also
// when a job could not label its due item.
import assert from "node:assert/strict";
import { test } from "node:test";
import { addAudit, setRepoSwitches } from "../src/data/control/index.ts";
import { ensureItemRow, writeItemRow } from "../src/data/item/index.ts";
import { applyProposals, detectAutopilot, LANES } from "../src/runner/autopilot.ts";
import { LABEL_AUTO_PER_HOUR } from "../src/stages/registry.ts";
import { putRepos } from "./helpers/repos.ts";
import { OPERATOR, T0, world } from "./world-db.ts";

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

test("the hour's label room goes only to as many repos as it covers, after what queued labels jobs will spend", async () => {
  const w = await (await world()).repo();
  // A second tracked repo, "lib", each repo with one item no person started due for labels.
  await putRepos(w.db, { name: "lib", visibility: "public", default_branch: "main" });
  await w.db.prepare("INSERT INTO tracked_repos (name, added_by, added_at, pipeline) VALUES ('lib', ?, ?, 0)").run(OPERATOR, T0);
  await setRepoSwitches(w.db, [{ repo: "lib", on: true }], OPERATOR);
  await w.issue(1, { label: "bugfix" });
  const lib = async (n: number) => {
    await w.db.prepare("INSERT INTO items (repo, number, kind, state, title, body, author, created_at, updated_at) VALUES ('lib', ?, 'issue', 'OPEN', 'A', 'b', 'someone', ?, ?)").run(n, T0, T0);
    await w.db.prepare("INSERT INTO classifications (repo, number, classifier, run_id, at, type_label, flags, probs) VALUES ('lib', ?, 'jev', 'r1', ?, 'bugfix', '[]', '{\"top\":0.97}')").run(n, T0);
  };
  await lib(1);
  const lanes = LANES.filter((l) => l.name === "labels").map((l) => ({ ...l, extra: async () => "0" }));
  const repos = async () => (await detectAutopilot(w.db, { lanes })).proposals.map((p) => p.params.repo);
  assert.deepEqual(await repos(), ["app", "lib"], "with the hour's room free both repos get a job");

  // Room for one more label this hour: only the first repo gets a job, so the second does not start one that finds the room spent.
  await addAudit(w.db, Array.from({ length: LABEL_AUTO_PER_HOUR - 1 }, (_, i) => ({ login: "pipeline", action: "labels-apply", target: `other#${i}`, details: {} })));
  const found = await detectAutopilot(w.db, { lanes });
  assert.deepEqual(found.proposals.map((p) => p.params.repo), ["app"]);
  assert.ok(await applyProposals(w.db, found.proposals));

  // The queued job will spend that room: the next pass gives "lib" no job either, and says why.
  const held = await detectAutopilot(w.db, { lanes });
  assert.deepEqual(held.proposals, []);
  assert.match(held.status?.["labels-apply"] ?? "", /Label pacing/);

  // An item a person started is labelled whatever the room: "lib" gets a job for it.
  await lib(2);
  const row = await ensureItemRow(w.db, { repo: "lib", number: 2 }, "issue", T0);
  assert.ok(await writeItemRow(w.db, { ...row, state: "working", goal: "review", started: { login: "bob", at: T0, via: "github" } } as typeof row, row.version));
  assert.deepEqual(await repos(), ["lib"]);
});
