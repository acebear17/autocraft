// The round-trip budget of a pool's room check (src/agents/call.ts poolRoom): each round of the pool asks the model queue's room
// again. While no change counter of the room moved, a round reads only the counters and keeps the room it read last; the room itself
// (the Task Runners, their users' settings and permissions, the queued calls) is read once.
import assert from "node:assert/strict";
import { test } from "node:test";
import { poolRoom } from "../../src/agents/call.ts";
import { createToken } from "../../src/dash/mcp/tokens.ts";
import { parseStatus, storeStatus } from "../../src/remote/helpers.ts";
import { world } from "../world-db.ts";
import { asJob, expectBudget } from "./budget.ts";

test("a pool's room check reads only the change counters while nothing moved", async () => {
  await expectBudget("pool room check", async (k) => {
    const w = await (await world()).repo();
    await w.db.run(w.db.k.insertInto("access").values({ login: "bob", role: "maintainer" }));
    const runner = await createToken(w.db, "bob", "runner", { kind: "runner" });
    await storeStatus(w.db, runner.row.id, "bob", parseStatus({ slots: 2, busy: 0, readiness: "ready", harness: "claude", models: { top: "opus", small: "haiku" }, reserve: { fiveHour: 0, weekly: 0 } }));
    return {
      db: w.db, file: w.file,
      run: async (on) => await asJob(on, async () => {
        const room = poolRoom(on, () => ["app"], () => [], { promptId: "dupes.haiku" });
        for (let i = 0; i < k; i++) {
          room.round();
          assert.ok(await room.taker(0), "the runner takes the calls");
          await room.room(0);
        }
      }),
    };
  }, { perUnit: 1 });
});
