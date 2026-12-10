// The autopilot and Jev's rate-limit wait: no classify or prioritize job is queued while the wait runs, and one is queued when it ends,
// even though the job before it ended without handling an item.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { JEV_RATE_LIMIT_KEY, markJevRateLimited } from "../src/agents/jev.ts";
import { writeSetting } from "../src/data/control/index.ts";
import { applyProposals, detectAutopilot, LANES, setEnabled } from "../src/runner/autopilot.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { SCRATCH } from "./scratch.ts";
import { OPERATOR } from "./world-db.ts";

mkdirSync(SCRATCH, { recursive: true });
const T = "2026-01-01T00:00:00.000Z";

for (const lane of ["classify", "priority"]) {
  test(`the ${lane} lane waits out Jev's rate limit and is queued again when it ends`, async () => {
    const db = await connectDb(join(mkdtempSync(join(SCRATCH, "jev-rate-limit-planner-")), "t.db"));
    await db.run(db.k.insertInto("tracked_repos").values({ name: "app", pipeline: 1 }));
    await db.run(db.k.insertInto("items").values({ repo: "app", number: 1, kind: "issue", state: "OPEN", title: "t", body: "b", is_draft: 0, author: "ann", created_at: T, updated_at: T, head_oid: "h" }));
    await setEnabled(db, true, OPERATOR);
    const lanes = LANES.filter((l) => l.name === lane);
    const first = await detectAutopilot(db, { lanes });
    assert.equal(first.proposals.length, 1, "the lane has a job to queue");
    const [id] = await applyProposals(db, first.proposals);
    // The job met a 429 past its slice and ended having handled nothing.
    const row = await markJevRateLimited(db, 600_000);
    await db.run(db.k.updateTable("jobs").set({ state: "done", ended_at: new Date().toISOString(), items: 0, acted: 0 }).where("id", "=", id!));
    const waiting = await detectAutopilot(db, { lanes });
    assert.equal(waiting.proposals.length, 0, "no job while the wait runs");
    assert.equal(waiting.wakeAt, Date.parse(row.until), "the planner wakes when the wait ends");
    // The wait is over.
    const past = new Date(Date.now() - 1000).toISOString();
    await writeSetting(db, JEV_RATE_LIMIT_KEY, JSON.stringify({ until: past, at: past, streak: 0 }));
    assert.equal((await detectAutopilot(db, { lanes })).proposals.length, 1, "a job is queued when the wait has ended");
  });
}
