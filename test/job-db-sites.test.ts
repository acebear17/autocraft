// A task job records its database statements by call site (jobs.db_sites) as it runs through runJobScoped, and a resumed run adds
// to the record: after each run the record, "other" included, adds up to the job's db_statements and db_round_trips.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { T0, T1, world } from "./world-db.ts";
import { reportingTaskRunner } from "./fake-runner.ts";

process.env.AUTOCRAFT_EXTRA_STEPS = fileURLToPath(new URL("./job-db-sites-steps.ts", import.meta.url));

const { runJobScoped } = await import("../src/runner/exec.ts");
const { JobScope, routeConsoleToJobs } = await import("../src/runner/job-scope.ts");
const { resumeJob } = await import("../src/runner/lifecycle.ts");
const { loadJobs, parseDbSites } = await import("../src/data/jobs/index.ts");
const { insertTask, loadTask } = await import("../src/data/task/index.ts");
const { installFactsDeps, shadowFacts } = await import("../src/item/facts.ts");

test("a task job records its statements by call site, a resumed run adds to the record, and the record adds up to the job's statements and round trips", async () => {
  routeConsoleToJobs();
  shadowFacts(null);
  installFactsDeps({ sensitive: async () => [], readHead: async () => ({ kind: "skip", why: "not read in this test" }) });
  const w = await (await world()).repo();
  try {
    // PR 1, approved for merge, a Task Runner with room, the workspace environment and the core on: the job runs PR 1's review.
    const head = "1".padEnd(40, "a");
    await w.pr(1, { head, author: "dev1" });
    await w.db.prepare(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, approved_via, accepted_head, updated_at)
      VALUES ('app', 1, 'pr', 'working', 'merge', 'op', ?, 'github', ?, ?)`).run(T0, head, T0);
    await reportingTaskRunner(w.db, "op", 8, "operator");
    await w.db.prepare("INSERT INTO build_envs (id, label, kind, enabled, slots, key_hash, created_at) VALUES ('pods', 'pods', 'kubernetes', 1, 8, 'k', ?)").run(T0);
    await w.db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1')").run();
    const task = await insertTask(w.db, { item: { repo: "app", number: 1 }, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: head }, T1);
    const now = new Date().toISOString();
    const id = Number((await w.db.get(w.db.k.insertInto("jobs").values({
      step: "task", params: JSON.stringify({ repo: "app", number: 1, task: task.id, login: "op" }), repo: "app", requested_by: "core", requested_at: now, state: "running", started_at: now,
    }).returning("id")))!.id);

    let log = "";
    const run = async () => {
      const scope = new JobScope(id, (t) => { log += t; });
      const code = await runJobScoped(id, { db: w.db, scope, deadlineMin: null }).done;
      scope.end({ cut: false });
      assert.equal(code, 0, log);
      const row = (await loadJobs(w.db, [id])).get(id)!;
      const sites = parseDbSites(row.db_sites);
      assert.ok(sites.length > 0, `the job recorded its sites: ${row.db_sites}`);
      assert.equal(sites.reduce((n, s) => n + s.statements, 0), Number(row.db_statements), `the record's statements add up to the job's: ${row.db_sites}`);
      assert.equal(sites.reduce((n, s) => n + s.roundTrips, 0), Number(row.db_round_trips), `and its round trips: ${row.db_sites}`);
      return Number(row.db_statements);
    };

    const first = await run();
    assert.equal((await loadTask(w.db, task.id))?.state, "done", `the job ran the review to its end: ${log}`);
    // The runner stops; the job resumes and is claimed again.
    assert.ok(await resumeJob(w.db, id, "the runner stopped", "graceful"));
    await w.db.run(w.db.k.updateTable("jobs").set({ state: "running", started_at: new Date().toISOString() }).where("id", "=", id));
    const second = await run();
    assert.ok(second > first, `the resumed run's statements add to the first run's: ${first}, then ${second}`);
  } finally {
    w.close();
    installFactsDeps({});
  }
});
