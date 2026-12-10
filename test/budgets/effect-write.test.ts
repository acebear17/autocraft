// The round-trip budget of the outbox's writes as an effects job sends them (src/runner/core-steps.ts effectsStep, src/effects/outbox.ts
// runOutbox): due in-progress merge checks of queued PRs, read a page of due rows at a time, each claimed, audited and settled around
// its GitHub call. A page reads the switches, the rows' candidates and checks and their repos' gates once for its writes; each write
// adds a fresh read of its check as posted (src/merge/check.ts writeMergeCheck), its claim with the audit row before the call (one
// message with its BEGIN and COMMIT), and its settle, which stores the check and finishes the audit row and the effect in one
// pipelined message. Merge checks, not comments: GitHub's pace of content writes (src/github/write.ts PACE_PER_MINUTE) holds back a
// hundred comments.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { sql } from "kysely";
import { queryDb } from "../../src/db/query-db.ts";
import type { Exec } from "../../src/github/exec.ts";
import { EFFECTS_AT_ONCE, installEffectWriters } from "../../src/effects/outbox.ts";
import { effectsStep } from "../../src/runner/core-steps.ts";
import { installFactsDeps } from "../../src/item/facts.ts";
import { queueMergeCheckEffects, writeMergeCheck } from "../../src/merge/check.ts";
import { setup } from "../helpers/queue-world.ts";
import { T1 } from "../world-db.ts";
import { asJob, expectBudget } from "./budget.ts";

/** T1 as the service writes times: the outbox moves its `now` on as it runs and compares times as text, milliseconds included. */
const AT = new Date(T1).toISOString();
/** The due rows one round of the outbox reads (runOutbox's default limit). */
const PAGE = 50;
/** Statements each further check adds: the read of its check, its claim, its audit row, and its settle's four (check, audit row, effect, mark). */
const PER_WRITE = 7;
/** Round trips each further check adds on Postgres: the read of its check, its claim with its audit row, and its settle. */
const TRIPS_PER_WRITE = 3;
/** Statements and round trips each further page of due rows adds: the due rows, the settings, the rows' checks and their repos' gates. */
const PER_PAGE = 4;

afterEach(() => { installFactsDeps({}); installEffectWriters({}); });

/** A fake GitHub that creates every check run. */
let runs = 0;
const exec: Exec = async () => ({ code: 0, stdout: JSON.stringify({ id: ++runs }), stderr: "" });

test("the outbox's writes cost a fixed amount per write, and a fixed amount per page of due rows", async () => {
  await expectBudget("effect write", async (k) => {
    const w = await setup(k);
    installEffectWriters({ "merge-check": (db, e, row, batch) => writeMergeCheck(db, e, row, { exec, mint: async () => "installation-token", ...(batch && { batch }) }) });
    assert.equal(await queueMergeCheckEffects(w.db, AT), k);
    return {
      db: w.db, file: w.file,
      // The pool opens a connection for each item the run sends at once, as a running service has them open.
      warm: async (on) => await Promise.all(Array.from({ length: EFFECTS_AT_ONCE }, () => on.write(async () => await queryDb(on).get(queryDb(on).k.selectNoFrom(sql<number>`1`.as("one"))), { rows: true }))),
      run: async (on) => assert.equal((await asJob(on, () => effectsStep(on, AT))).did, k, "every check is created"),
    };
  }, { perUnit: PER_WRITE, tripsPerUnit: TRIPS_PER_WRITE, chunk: PAGE, perChunk: PER_PAGE });
});
