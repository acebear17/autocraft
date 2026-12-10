// The round-trip budget of the item job's inbox drain (src/item/events.ts drainInbox): the events a commit stored and never
// applied, claimed once their lease ran out and applied. The drain claims its rows in one statement and applies each event with a
// reducer step of its own, so its cost grows by a fixed amount per event: the budget holds that amount, and a change that batches
// the drain lowers it.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { ItemEvent } from "../../src/item/contract.ts";
import { addInbox } from "../../src/data/item/inbox.ts";
import { drainInbox } from "../../src/item/events.ts";
import { installFactsDeps } from "../../src/item/facts.ts";
import { T0, T1, world } from "../world-db.ts";
import { asJob, expectBudget } from "./budget.ts";

afterEach(() => installFactsDeps({}));

/** Statements each further event adds on main today: its reducer step (its facts load, its applied events, the row's delete). */
const PER_EVENT = 43;
/**
 * Round trips each further event may add on Postgres: what it sends on SQLite, BEGIN and COMMIT of its read snapshots included.
 * Postgres fuses a wave's reads into one round trip, so it stays below; a Postgres run that measures it lowers this to its count.
 */
const TRIPS_PER_EVENT = 49;

test("the inbox drain costs a fixed amount per event it applies", async () => {
  await expectBudget("inbox drain", async (k) => {
    const w = await (await world()).repo();
    installFactsDeps({ sensitive: async () => [], readHead: async () => ({ kind: "skip", why: "not read in this test" }) });
    await w.db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1')").run();
    const events: ItemEvent[] = [];
    for (let i = 1; i <= k; i++) {
      await w.pr(i, { head: `${i}`.padEnd(40, "a"), author: `dev${i}` });
      await w.db.prepare("UPDATE items SET base_ref = 'main' WHERE repo = 'app' AND number = ?").run(i);
      await w.db.prepare("INSERT INTO item_state (repo, number, kind, state, updated_at) VALUES ('app', ?, 'pr', 'idle', ?)").run(i, T0);
      events.push({ item: { repo: "app", number: i }, at: T0, kind: "comment", author: "someone", commentId: `C-${i}` });
    }
    // Stored by a commit whose process died before applying them: their lease ran out at T0.
    assert.equal((await addInbox(w.db, events, T0, T0)).length, k);
    return {
      db: w.db, file: w.file,
      run: async (on) => {
        assert.equal(await asJob(on, () => drainInbox(on, T1)), k, "every event is applied");
        assert.deepEqual(await w.rows("SELECT id FROM item_event_inbox"), [], "and its row deleted");
      },
    };
  }, { perUnit: PER_EVENT, tripsPerUnit: TRIPS_PER_EVENT });
});
