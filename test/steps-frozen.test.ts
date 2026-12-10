import assert from "node:assert/strict";
import { test } from "node:test";
import type { Db } from "../src/db/index.ts";
import type { StepContext } from "../src/runner/steps.ts";
import { STEPS } from "../src/runner/steps.ts";

const FROZEN = ["security-scan", "security-fix", "security-land", "security-advisory", "security-publish", "nightly", "areas-propose", "areas-suggest", "areas-rescan"];

test("the steps of the features frozen at the cut-over refuse to be requested and to run", async () => {
  for (const name of FROZEN) {
    const step = STEPS.find((s) => s.name === name);
    assert.ok(step, `${name} is registered`);
    assert.match(String(await step.check?.({} as Db, {})), /off until/, `${name} refuses a request`);
    await assert.rejects(step.run({} as StepContext), /off until/, `${name} refuses to run`);
  }
});
