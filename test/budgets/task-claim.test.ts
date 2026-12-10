// The round-trip budget of a worker's claim (src/build/tasks.ts claim): an environment with free slots takes queued build
// tasks, read, chosen, claimed with a compare-and-set and loaded with their patches together, so the claim costs the same for
// one task as for a hundred.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { createEnv, hello } from "../../src/build/envs.ts";
import { claim, createTaskSet } from "../../src/build/tasks.ts";
import { connectDb } from "../helpers/raw-db.ts";
import { putRepos } from "../helpers/repos.ts";
import { tmpdir } from "../world-db.ts";
import { expectBudget, K } from "./budget.ts";

/** Round trips one claim costs on Postgres. */
const TRIPS = 5;
const SHA = "a".repeat(40);
const PLAN = [{ name: "t", cmd: ["true"], network: "none" as const, timeoutSec: 10 }];
const CAPS = { os: "linux", arch: "x86_64", cpus: 8, memGb: 32, diskGb: 200, display: false, gpu: false, toolchains: ["node-24"] };

test("a claim of a hundred queued tasks costs what a claim of one costs", async () => {
  const { one } = await expectBudget("task claim", async (k) => {
    const file = join(tmpdir("budget-claim"), "t.db");
    const db = await connectDb(file);
    process.env.AUTOCRAFT_ARTIFACT_DIR = tmpdir("budget-claim-artifacts");
    await db.run(db.k.insertInto("tracked_repos").values({ name: "open-app", pipeline: 1 }));
    await putRepos(db, { name: "open-app", visibility: "public" });
    await createEnv(db, { id: "env", label: "env", kind: "local-sandbox", slots: k }, "op");
    await hello(db, "env", { version: "1.0", capabilities: CAPS, slots: k });
    await createTaskSet(db, Array.from({ length: k }, () => ({ step: "verify", repo: "open-app", headSha: SHA, plan: PLAN })));
    return {
      db, file,
      run: async (on) => assert.equal((await claim(on, "env", k)).tasks.length, k, "every queued task is handed out"),
      close: () => db.close(),
    };
  }, { perUnit: 0 });
  if (one.roundTrips > 0) assert.ok(one.roundTrips <= TRIPS, `a claim costs ${one.roundTrips} round trips, at most ${TRIPS}`);
});
