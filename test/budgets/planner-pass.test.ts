// The round-trip budget of the planner's detection pass (src/runner/autopilot.ts detectAutopilot): every lane's detection over the
// tracked repos, then the checks of the proposals it keeps. Each repo here has a merge no grooming saw, so the groom lane finds all
// of them; a pass over a hundred such repos costs what a pass over one costs.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { detectAutopilot, setEnabled } from "../../src/runner/autopilot.ts";
import { reportingTaskRunner } from "../fake-runner.ts";
import { connectDb } from "../helpers/raw-db.ts";
import { putRepos } from "../helpers/repos.ts";
import { OPERATOR, tmpdir } from "../world-db.ts";
import { expectBudget } from "./budget.ts";

const T = "2026-01-01T00:00:00.000Z";

test("a planner pass over a hundred repos with new merges costs what a pass over one costs", async () => {
  await expectBudget("planner pass", async (k) => {
    const file = join(tmpdir("budget-planner"), "t.db");
    const db = await connectDb(file);
    const repos = Array.from({ length: k }, (_, i) => `app${i}`);
    await db.run(db.k.insertInto("tracked_repos").values(repos.map((name) => ({ name, pipeline: 1 }))));
    await putRepos(db, repos.map((name) => ({ name, visibility: "public", default_branch: "main" })));
    await db.run(db.k.insertInto("items").values(repos.map((repo) => ({ repo, number: 1, kind: "pr", state: "MERGED", title: "t", body: "b", is_draft: 0, author: "ann", created_at: T, updated_at: T, merged_at: T, base_ref: "main", head_oid: "h" }))));
    await setEnabled(db, true, OPERATOR);
    await reportingTaskRunner(db, "op", 8, "operator");
    return {
      db, file,
      run: async (on) => {
        const r = await detectAutopilot(on);
        assert.ok(r.proposals.some((p) => p.step === "groom"), `the groom lane proposes: ${JSON.stringify(r.status)}`);
      },
      close: () => db.close(),
    };
  }, { perUnit: 0 });
});
