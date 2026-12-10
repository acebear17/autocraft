// Label writes create no content, so the planner queues the labels stage even while the repo's GitHub write budget is used up by comments.
import assert from "node:assert/strict";
import { test } from "node:test";
import { detectAutopilot, LANES } from "../src/runner/autopilot.ts";
import { world } from "./world-db.ts";
import { setRepoSwitches } from "../src/data/control/index.ts";

test("labels-apply is not held while the repo's write budget is used up by comments", async () => {
  const w = await (await (await world()).repo()).issue(1, { label: "bugfix" });
  await setRepoSwitches(w.db, [{ repo: "app", on: true }], "op");
  const lanes = LANES.filter((l) => l.name === "labels");
  assert.deepEqual((await detectAutopilot(w.db, { lanes })).proposals.map((p) => p.step), ["labels-apply"]);

  const now = Date.now();
  for (let i = 0; i < 60; i++) await w.db.run(w.db.k.insertInto("audit").values({
    at: new Date(now - 30_000 + i * 100).toISOString(), login: "pipeline", action: "act-comment", target: "app#2", details: JSON.stringify({ identity: "legacy", paceOwner: "", state: "done" }),
  }));
  const full = await detectAutopilot(w.db, { lanes });
  assert.deepEqual(full.proposals.map((p) => p.step), ["labels-apply"]);
  assert.equal(full.status?.["labels-apply"], undefined);
});
