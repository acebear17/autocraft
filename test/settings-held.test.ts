// The process's held reading of the settings (src/data/control/held.ts) never hides a change: one another process makes reaches
// this process's reads as soon as its notification arrives (a running job's snapshot once it is 5 s old, as it always has), one
// made on the handle at once, and a bookkeeping key, whose writes notify nobody, is read again once the reading is 5 s old. On
// SQLite nothing is held and every read goes to the table. The tracked repos are held the same way: a switch flipped by any
// writer, a migration's plain UPDATE too, reaches the scope of automatic work at once. The clock stands still but for the ticks: the held reading's safety
// re-read (30 s) never comes, so only a notification can show another process's change.
import assert from "node:assert/strict";
import { join } from "node:path";
import { mock, test } from "node:test";
import { freshConfig, loadTrackedRepos, setting, settingsReading, withSettingsSnapshot, writeSetting } from "../src/data/control/index.ts";
import { scopeRepos } from "../src/runner/scope.ts";
import { testRedirect } from "../src/db/role.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { tmpdir } from "./world-db.ts";

/** Waits up to 3 s for `cond`: a notification takes milliseconds, the held reading's safety re-read 30 s. */
async function soon(cond: () => Promise<boolean>, what: string): Promise<void> {
  const end = performance.now() + 3000;
  while (!await cond()) {
    assert.ok(performance.now() < end, what);
    await new Promise((r) => setTimeout(r, 20));
  }
}

test("a held settings reading gives way to every change: another process's, the handle's own, and a bookkeeping key's", async () => {
  const file = join(tmpdir("settings-held"), "t.db");
  const a = await connectDb(file);
  const redirect = testRedirect();
  const b = await connectDb(a.dialect === "postgres" && redirect ? await redirect(file) : file);
  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  try {
    await writeSetting(a, "jev_parallel", "3");
    await writeSetting(a, "warm_report", "r1");
    // On Postgres a reading is held once the handle listens: a guard's read then sends nothing.
    await soon(async () => {
      await settingsReading(a);
      const { value, stats } = await a.meter(() => freshConfig(a, ["jev_parallel"]));
      return value.jevParallel === 3 && (a.dialect !== "postgres" || stats.statements === 0);
    }, "the first reading is held");
    const kill = await a.meter(() => freshConfig(a, ["pipeline_enabled"]));
    assert.equal(kill.stats.statements, 1, "a kill switch is always read from the table");

    await writeSetting(b, "jev_parallel", "5");
    await soon(async () => (await freshConfig(a, ["jev_parallel"])).jevParallel === 5, "another process's change reaches a guard's read");
    await withSettingsSnapshot(a, async () => {
      await writeSetting(b, "jev_parallel", "6");
      mock.timers.tick(6000);
      await soon(async () => (await setting(a, "jev_parallel")) === "6", "and a running job's snapshot");
    }, undefined, { watchWrites: true });

    await writeSetting(a, "jev_parallel", "7");
    assert.equal((await freshConfig(a, ["jev_parallel"])).jevParallel, 7, "the handle's own write is read at once");

    // A build switch moves `build-features`, not the planner's `settings` input, and still reaches a held reading at once.
    await settingsReading(a);
    await writeSetting(b, "build_feature:nightly:app", "1");
    await soon(async () => (await setting(a, "build_feature:nightly:app")) === "1", "another process's build switch too");

    await settingsReading(a);
    assert.equal(await setting(a, "warm_report"), "r1");
    await writeSetting(b, "warm_report", "r2");
    mock.timers.tick(6000);
    assert.equal(await setting(a, "warm_report"), "r2", "a bookkeeping key is read again once the reading is 5 s old");

    await a.run(a.k.insertInto("tracked_repos").values([{ name: "app", pipeline: 1 }, { name: "lib", pipeline: 1 }]));
    await soon(async () => {
      const { value, stats } = await a.meter(() => loadTrackedRepos(a));
      return value.size === 2 && (a.dialect !== "postgres" || stats.statements === 0);
    }, "the tracked repos are held");
    assert.deepEqual([...await scopeRepos(a)].sort(), ["app", "lib"]);
    await b.run(b.k.updateTable("tracked_repos").set({ pipeline: 0 }).where("name", "=", "lib"));
    await soon(async () => !(await scopeRepos(a)).has("lib"), "a repo switched off elsewhere leaves the scope at once");
  } finally {
    mock.timers.reset();
    await b.close();
    await a.close();
  }
});
