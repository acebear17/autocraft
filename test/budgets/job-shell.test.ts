// The round-trip budget of the job shell (src/runner/exec.ts runJobScoped): a job's start, its reads of the settings and the
// tracked repos, and the items, counts, progress and cancel looks of its step, then its end. The items, counts and progress go
// with the pulse's writes and the job's last write, so a job that handles a hundred items costs what a job that handles one
// costs; on Postgres that is the start read, one read of the kill switches (src/data/control/held.ts keeps them out of the held
// reading; loadLiveConfig shares that read for 2 s across the process's jobs) and the end write.
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { setCallContext } from "../../src/agents/call.ts";
import { connectDb } from "../helpers/raw-db.ts";
import { tmpdir } from "../world-db.ts";
import { expectBudget } from "./budget.ts";

process.env.AUTOCRAFT_EXTRA_STEPS = fileURLToPath(new URL("./job-shell-steps.ts", import.meta.url));
const { runJobScoped } = await import("../../src/runner/exec.ts");
const { JobScope, routeConsoleToJobs } = await import("../../src/runner/job-scope.ts");
routeConsoleToJobs();
const { loadJobItems, loadJobs } = await import("../../src/data/jobs/index.ts");

after(() => setCallContext(null));

test("a job that handles a hundred items costs what a job that handles one costs: on Postgres its start read, a kill-switch read and its end write", async () => {
  const { one } = await expectBudget("job shell", async (k) => {
    const file = join(tmpdir("budget-job-shell"), "t.db");
    const db = await connectDb(file);
    await db.run(db.k.insertInto("tracked_repos").values({ name: "app", pipeline: 1 }));
    const now = new Date().toISOString();
    const id = Number((await db.get(db.k.insertInto("jobs").values({ step: "shell-probe", params: JSON.stringify({ n: k }), repo: null, requested_by: "op", requested_at: now, state: "running", started_at: now }).returning("id")))!.id);
    return {
      db, file,
      run: async (on) => {
        let log = "";
        const scope = new JobScope(id, (t) => { log += t; });
        const code = await runJobScoped(id, { db: on, scope, deadlineMin: null }).done;
        scope.end({ cut: false });
        assert.equal(code, 0, log);
      },
      close: async () => {
        const row = (await loadJobs(db, [id])).get(id)!;
        assert.equal(Number(row.items), k, "the job's count is stored");
        assert.equal((await loadJobItems(db, [id])).get(id)?.length, k, "and every item it handled");
        await db.close();
      },
    };
  }, { perUnit: 0 });
  // The other settings, the tracked repos and the cancel flag come from the process's readings and the claimed row; the items,
  // counts and progress go with the end. SQLite holds no reading, and its statements cost no round trip.
  if (one.roundTrips > 0) assert.ok(one.roundTrips <= 3, `a job costs ${one.roundTrips} round trips, more than its start read, a kill-switch read and its end write`);
});
