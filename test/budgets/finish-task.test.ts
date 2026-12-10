// The round-trip budget of a worker's last word on a task (src/build/tasks.ts finishTask): one update decides the task's state
// with all of its step results, and the task's end is announced once, however many steps it ran and however many other tasks
// run on the environment. A worker sends at most 40 step results (parseResults), so the large run finishes a task of 40 steps
// among a hundred others.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { createEnv, hello } from "../../src/build/envs.ts";
import { claim, createTaskSet, finishTask, startTask } from "../../src/build/tasks.ts";
import { connectDb } from "../helpers/raw-db.ts";
import { putRepos } from "../helpers/repos.ts";
import { tmpdir } from "../world-db.ts";
import { expectBudget } from "./budget.ts";

/** Round trips one finish costs on Postgres: the end with its notification, then the wake of the jobs parked on the task. */
const TRIPS = 2;
const SHA = "a".repeat(40);
const CAPS = { os: "linux", arch: "x86_64", cpus: 8, memGb: 32, diskGb: 200, display: false, gpu: false, toolchains: ["node-24"] };
/** The most step results a finish may carry. */
const MOST_RESULTS = 40;

test("finishing a task of forty steps beside a hundred running tasks costs what finishing one of one step beside one costs", async () => {
  const { one } = await expectBudget("task finish", async (k) => {
    const file = join(tmpdir("budget-finish"), "t.db");
    const db = await connectDb(file);
    process.env.AUTOCRAFT_ARTIFACT_DIR = tmpdir("budget-finish-artifacts");
    await db.run(db.k.insertInto("tracked_repos").values({ name: "open-app", pipeline: 1 }));
    await putRepos(db, { name: "open-app", visibility: "public" });
    await createEnv(db, { id: "env", label: "env", kind: "local-sandbox", slots: k + 1 }, "op");
    await hello(db, "env", { version: "1.0", capabilities: CAPS, slots: k + 1 });
    const steps = Array.from({ length: Math.min(k, MOST_RESULTS) }, (_, i) => `step ${i + 1}`);
    const plan = [{ name: "t", cmd: ["true"], network: "none" as const, timeoutSec: 10 }];
    const ids = await createTaskSet(db, Array.from({ length: k + 1 }, () => ({ step: "verify", repo: "open-app", headSha: SHA, plan })));
    assert.equal((await claim(db, "env", k + 1)).tasks.length, k + 1);
    for (const id of ids) await startTask(db, "env", id);
    const results = steps.map((step) => ({ step, exitCode: 0, durationMs: 1000, timedOut: false }));
    return {
      db, file,
      run: async (on) => assert.equal((await finishTask(on, "env", ids[0]!, { results, summary: `${steps.length} steps passed` })).state, "done"),
      close: () => db.close(),
    };
  }, { perUnit: 0 });
  if (one.roundTrips > 0) assert.ok(one.roundTrips <= TRIPS, `a finish costs ${one.roundTrips} round trips, at most ${TRIPS}`);
});
