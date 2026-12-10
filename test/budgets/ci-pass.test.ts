// The round-trip budget of AutoCraft CI's planning pass (src/autoci/index.ts ciPass) over one repo's open PRs: new heads get their
// runs, build tasks and in-progress checks; ended tasks end their runs and complete their checks. The pass reads the runs, tasks
// and trains of every repo at once and writes the runs' changes together; what grows with the runs is the GitHub write of each
// check and its audit row.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ACTIVE_MAX, ciPass } from "../../src/autoci/index.ts";
import type { ExecResult } from "../../src/github/exec.ts";
import { T0, T1, world } from "../world-db.ts";
import { asJob, expectBudget } from "./budget.ts";

const sha = (c: string, n: number): string => `${c}${n.toString(16)}`.padEnd(40, "0");

/** Each check write GitHub answers with a new check run id. */
function gh() {
  let id = 1000;
  let writes = 0;
  return {
    writes: () => writes,
    deps: {
      mint: async () => "installation-token",
      exec: async (): Promise<ExecResult> => { writes++; return { code: 0, stdout: JSON.stringify({ id: id++ }), stderr: "" }; },
    },
  };
}

/** Tracked repo "app" with AutoCraft CI on, its default branch read, and open PRs 1..k into it. */
async function repoWith(k: number) {
  const w = await (await world()).repo();
  await w.db.prepare("INSERT INTO settings (key, value) VALUES ('ci:app', 'autocraft')").run();
  await w.db.prepare("INSERT INTO main_ci (repo, head_sha, branch, state, failing, checks, first_seen_at, state_changed_at, updated_at) VALUES ('app', ?, 'main', 'running', '[]', '[]', ?, ?, ?)")
    .run(sha("f", 0), T0, T0, T0);
  for (let i = 1; i <= k; i++) await w.pr(i, { head: sha("a", i) });
  await w.db.prepare("UPDATE items SET base_ref = 'main' WHERE repo = 'app'").run();
  return w;
}

/**
 * What each further run adds: its check's GitHub write, which keeps an audit row (src/github/write.ts) in two statements and, on
 * Postgres, four round trips.
 */
const PER_CHECK: { perUnit: number; tripsPerUnit: number } = { perUnit: 2, tripsPerUnit: 4 };

test("a pass over a hundred new heads costs their check writes and a fixed number of reads and writes", async () => {
  await expectBudget("ci pass, new heads", async (k) => {
    const w = await repoWith(k);
    const g = gh();
    return {
      db: w.db, file: w.file,
      run: async (on) => {
        const r = await asJob(on, () => ciPass(on, g.deps));
        assert.equal(r.created, k + 1, "every PR's head and the default branch's get a run");
        assert.equal(r.queued, Math.min(k + 1, ACTIVE_MAX), "runs queue up to the repo's room");
        assert.equal(r.posted, k + 1, "each run's check goes out in progress");
      },
    };
  }, PER_CHECK);
});

test("a pass over a hundred ended runs costs their check writes and a fixed number of reads and writes", async () => {
  await expectBudget("ci pass, ended runs", async (k) => {
    const w = await repoWith(k);
    const results = JSON.stringify([{ step: "test", exitCode: 0, durationMs: 1000, timedOut: false }]);
    for (let i = 1; i <= k; i++) {
      const task = Number(((await w.db.prepare(`INSERT INTO build_tasks (step, repo, number, head_sha, requires, plan, state, queued_at, ended_at, results)
        VALUES ('autocraft-ci', 'app', ?, ?, '{}', '[]', 'done', ?, ?, ?) RETURNING id`).get(i, sha("a", i), T0, T1, results)) as { id: number }).id);
      await w.db.prepare(`INSERT INTO ci_runs (repo, number, head, task_id, attempts, state, created_at, posted, posted_bytes, check_id, posted_title, posted_at)
        VALUES ('app', ?, ?, ?, 1, 'active', ?, 'in_progress', 0, ?, 'Running', ?)`).run(i, sha("a", i), task, T0, String(500 + i), T0);
    }
    // The default branch's run at its head ended and is posted: it changes nothing.
    await w.db.prepare(`INSERT INTO ci_runs (repo, number, head, task_id, attempts, state, conclusion, created_at, ended_at, posted, posted_bytes, check_id, posted_title, posted_at)
      VALUES ('app', 0, ?, NULL, 1, 'ended', 'success', ?, ?, 'completed', 0, '499', 'All steps passed', ?)`).run(sha("f", 0), T0, T1, T1);
    const g = gh();
    return {
      db: w.db, file: w.file,
      run: async (on) => {
        const r = await asJob(on, () => ciPass(on, g.deps));
        assert.equal(r.ended, k, "every run whose task ended ends");
        assert.equal(r.posted, k, "each ended run's check completes");
      },
    };
  }, PER_CHECK);
});
