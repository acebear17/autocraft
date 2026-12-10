// The smoke scenario runs end to end on the simulator with stub core steps: every act reaches the fakes, every command
// reaches request(), the clock runs CI to its results, and with no core nothing is written to GitHub and every commanded
// item is reported as never reaching the core.
import assert from "node:assert/strict";
import { test } from "node:test";
import { testDatabase } from "../test-db.ts";
import { runScenario, stubSteps } from "./run.ts";
import { smokeScenario } from "./smoke.ts";
import { recordingCore, simWorld } from "./world.ts";

test("the smoke scenario runs against stub core steps", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const db = await t.open({ app: true });
    const core = recordingCore();
    const world = simWorld(db, "2026-12-01T08:00:00.000Z", { core });
    const steps = stubSteps();
    const r = await runScenario(world, smokeScenario(), steps);

    assert.equal(r.items.length, 10);
    assert.ok(steps.calls.sweep > 0 && steps.calls.item > steps.calls.sweep);
    assert.deepEqual(r.writes, []);
    const commanded = new Set(core.requests.map((q) => `${q.on!.repo}#${q.on!.number}`));
    assert.equal(commanded.size, 10);
    assert.equal(r.unapplied.length, commanded.size);
    assert.ok(core.requests.every((q) => q.via === "github" && !q.text.startsWith("@")));
    // CI the scenario did not script finishes green at the repo's CI time; scripted results replace it.
    const settled = core.events.filter((e) => e.kind === "checks-changed").length;
    assert.ok(settled >= 2 * 9, `${settled} check changes`);
    assert.ok(r.violations.some((v) => v.invariant === "I1"));
  } finally {
    await t.close();
  }
});
