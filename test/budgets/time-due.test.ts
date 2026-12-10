// The round-trip budget of the item job's time-due re-check (src/runner/core-steps.ts itemStep) at an infra wait's hourly mark.
// An infra wait with no end on a layer whose stored check fails holds until that check passes, which re-checks it on its own
// (`health-changed`): the mark steps none of them, so the pass costs the same whatever the number of such waits.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { itemStep } from "../../src/runner/core-steps.ts";
import { codeVersion } from "../../src/runner/core-health.ts";
import { installFactsDeps } from "../../src/item/facts.ts";
import { INFRA_RECHECK_MS } from "../../src/item/contract.ts";
import { T0, world } from "../world-db.ts";
import { asJob, expectBudget } from "./budget.ts";

afterEach(() => installFactsDeps({}));

const at = (ms: number) => new Date(Date.parse(T0) + ms).toISOString();

test("the time-due re-check at an hourly mark costs nothing per infra wait on a layer whose check fails", async () => {
  await expectBudget("time-due pass", async (k) => {
    const w = await (await world()).repo();
    installFactsDeps({ sensitive: async () => [], readHead: async () => ({ kind: "skip", why: "not read in this test" }) });
    const health = { releasedFor: [codeVersion()], layers: { runner: { healthy: false, at: at(INFRA_RECHECK_MS) } }, releases: [] };
    await w.db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1'), ('core_health', ?), ('core_due_at', ?)").run(JSON.stringify(health), at(INFRA_RECHECK_MS / 2));
    for (let i = 1; i <= k; i++) {
      await w.pr(i, { head: `${i}`.padEnd(40, "a"), author: `dev${i}` });
      await w.db.prepare(`INSERT INTO item_state (repo, number, kind, state, wait_kind, wait_ref, wait_since, wait_detail, updated_at)
        VALUES ('app', ?, 'pr', 'waiting', 'infra', 'runner', ?, ?, ?)`).run(i, T0, JSON.stringify({ layer: "runner", error: "Its health check fails" }), T0);
    }
    return {
      db: w.db, file: w.file,
      run: async (on) => {
        // Past the first hourly mark of every wait, within the layer's check interval (no check runs).
        await asJob(on, () => itemStep(on, at(INFRA_RECHECK_MS + 60_000), { probe: async () => new Map() }));
        const [mark] = await w.rows("SELECT value FROM settings WHERE key = 'core_due_at'");
        assert.equal(mark?.value, at(INFRA_RECHECK_MS + 60_000), "the pass ran to its end");
        assert.equal((await w.rows("SELECT number FROM item_state WHERE state = 'waiting' AND wait_kind = 'infra'")).length, k, "every wait holds");
      },
    };
  }, { perUnit: 0 });
});
