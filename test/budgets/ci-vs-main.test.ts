// The round-trip budget of a comparison with the default branch (src/mainci/no-new.ts noNewFailures): a PR's failing tests are
// looked up in the stored failures of the default branch at the CI's base and at its current head. The repo's kept heads and their
// stored failures are read once, so a hundred failing tests against a branch with a hundred heads cost what one test against one
// head costs.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { saveMainFailures, type CheckFailures } from "../../src/data/merge/index.ts";
import { noNewFailures } from "../../src/mainci/no-new.ts";
import { connectDb } from "../helpers/raw-db.ts";
import { putRepos } from "../helpers/repos.ts";
import { tmpdir } from "../world-db.ts";
import { expectBudget } from "./budget.ts";

/** Round trips one comparison costs on Postgres. */
const TRIPS = 1;
const T0 = Date.parse("2026-11-29T00:00:00.000Z");
const sha = (i: number): string => i.toString(16).padStart(40, "0");
const iso = (i: number): string => new Date(T0 + i * 60_000).toISOString();

test("a comparison of a hundred failing tests with a branch of a hundred red heads costs what one test against one head costs", async () => {
  const { one } = await expectBudget("ci vs main", async (k) => {
    const file = join(tmpdir("budget-ci-vs-main"), "t.db");
    const db = await connectDb(file);
    await putRepos(db, { name: "app" });
    const tests = Array.from({ length: k }, (_, i) => `a::t${i}`);
    for (let i = 0; i < k; i++) {
      await db.run(db.k.insertInto("main_ci").values({ repo: "app", head_sha: sha(i + 1), branch: "main", state: "red", failing: "[]", checks: "[]", committed_at: iso(i), headline: null, first_seen_at: iso(i), state_changed_at: iso(i), updated_at: iso(i) }));
      const check: CheckFailures = { steps: [{ step: "test", keys: tests.map((t) => `test ${t}`), targets: [], crash: false }], tests, summary: null, bad: null, runId: 1 };
      await saveMainFailures(db, { repo: "app", headSha: sha(i + 1), state: "read", keys: { "linux / test": check }, reason: null, readAt: iso(i) });
    }
    const failing = tests.map((id) => ({ id, check: "linux / test" }));
    return {
      db, file,
      run: async (on) => assert.equal(await noNewFailures(on, "app", { head: "p".repeat(40), base: sha(1) }, failing, null, T0 + k * 60_000), true, "every failing test fails on the default branch"),
      close: () => db.close(),
    };
  }, { perUnit: 0 });
  if (one.roundTrips > 0) assert.ok(one.roundTrips <= TRIPS, `a comparison costs ${one.roundTrips} round trips, at most ${TRIPS}`);
});
