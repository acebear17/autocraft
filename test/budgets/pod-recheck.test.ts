// The round-trip budget of the re-check a workspace leaving its slot sends (src/build/core-events.ts workspaceFreed, event
// `capacity-freed`), which a task job applies in its own process when its run's workspace ends: every item waiting for a workspace
// pod of a tracked repo is woken by its wait's key and ends on what that key names while the pool is still full (src/item/wait-check.ts
// readWaitState, waitHolds). The pool (the environments and the slot use) is the same for every item of the re-check: it is read
// once for all of them, and what each item's wait depends on is read for all of them at once: K waiting items cost the reads of
// one, and their own rows in the wave that reads every item's.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { createEnv } from "../../src/build/envs.ts";
import { workspaceFreed } from "../../src/build/core-events.ts";
import { installFactsDeps } from "../../src/item/facts.ts";
import { settled } from "../helpers/core-cost.ts";
import { asJob, expectBudget } from "./budget.ts";

afterEach(() => { installFactsDeps({}); });

/**
 * Statements each further waiting item adds: its row's read (the reducer's lockItemRow), in the wave that reads every item's. What
 * its wait depends on (its tasks, tries, mirror row) is read for every item at once, and the pool once.
 */
const PER_ITEM = 1;
/** Round trips each further item adds on Postgres: none, as its row's read goes in the wave of the others'. */
const TRIPS_PER_ITEM = 0;
/** The reads Postgres fuses into one statement of a wave (src/db/handle.ts FUSED_MAX): each further 40 rows' reads take one more. */
const FUSED = 40;

test("a freed workspace re-checks a hundred items waiting for a pod for the pool reads of one", { timeout: 600_000 }, async () => {
  await expectBudget("pod re-check", async (k) => {
    const w = await settled(k, async (db) => {
      await db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1')").run();
      // One slot, taken by a workspace still starting: every item waits for a workspace pod.
      await createEnv(db, { id: "pods", label: "Pods", kind: "kubernetes", slots: 1, settings: { image: "autocraft:test", workspaceSlots: 1 } }, "op");
      const now = new Date().toISOString();
      await db.run(db.k.insertInto("workspaces").values({ repo: "other", base_sha: "b".repeat(40), env_id: "pods", state: "requested", state_at: now, created_at: now, updated_at: now }));
      // A parked workspace with resumes left: the pool reads its bound calls, to count it if the launcher is about to resume it.
      await db.run(db.k.insertInto("workspaces").values({ repo: "other", base_sha: "c".repeat(40), env_id: "pods", state: "parked", state_at: now, created_at: now, updated_at: now }));
    });
    const waiting = async (): Promise<number> => Number((await w.db.get(w.db.k.selectFrom("item_state").select((eb) => eb.fn.countAll().as("n"))
      .where("state", "=", "waiting").where("wait_kind", "=", "pod").where("wait_ref", "=", "workspace:app")))!.n);
    assert.equal(await waiting(), k, "every item waits for a workspace pod");
    return {
      db: w.db, file: w.file,
      run: async (db) => {
        await asJob(db, () => workspaceFreed(db));
        assert.equal(await waiting(), k, "the pool is still full, so every item still waits");
      },
    };
  }, { perUnit: PER_ITEM, tripsPerUnit: TRIPS_PER_ITEM, chunk: FUSED, perChunk: 0, tripsPerChunk: 1 });
});
