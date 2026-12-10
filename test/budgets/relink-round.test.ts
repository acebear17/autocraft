// The round-trip budget of finding dependency links again after a mirror write (src/deps/links.ts relinkRequested), which every
// webhook re-read batch and poll page whose items moved links runs once it committed: the items to relink are found in one wave
// of reads, their links in two more for all of them, and the links, the events that tell the items and the removal of the
// write's relink requests go in one write. So a round costs a fixed amount, however many items it relinks.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { addRelinkRequests, loadLinks } from "../../src/data/deps/index.ts";
import { relinkRequested, relinkRows, type LinkChanges } from "../../src/deps/links.ts";
import { connectDb } from "../helpers/raw-db.ts";
import { putRepos, TEST_OWNER } from "../helpers/repos.ts";
import { tmpdir } from "../world-db.ts";
import { expectBudget } from "./budget.ts";

const AT = "2026-12-01T10:00:00Z";

test("finding the links a mirror write moved costs a fixed amount, however many items it relinks", async () => {
  await expectBudget("relink round", async (k) => {
    const file = join(tmpdir("budget-relink"), "t.db");
    const db = await connectDb(file);
    await db.run(db.k.deleteFrom("tracked_repos"));
    await db.run(db.k.insertInto("tracked_repos").values([{ name: "app", added_by: "t", added_at: "x", pipeline: 1 }, { name: "lib", added_by: "t", added_at: "x", pipeline: 1 }]));
    await putRepos(db, [{ name: "app" }, { name: "lib" }]);
    // The item core is off: the events the round sends are applied after it, one by one, under the item core's own budget.
    await db.run(db.k.insertInto("settings").values({ key: "core_v2", value: "0" }).onConflict((oc) => oc.column("key").doUpdateSet({ value: "0" })));
    const n = Array.from({ length: k }, (_, i) => i + 1);
    // Each app PR states on a line of its own that it depends on the lib PR of its number; the lib PRs are new and just closed.
    await db.run(db.k.insertInto("items").values(n.flatMap((i) => [
      { repo: "app", number: i, kind: "pr", state: "OPEN", title: "t", head_oid: i.toString(16).padStart(40, "a"), body: `Fixes the build.\n\nDepends on ${TEST_OWNER}/lib#${i}\n` },
      { repo: "lib", number: i, kind: "pr", state: "OPEN", title: "t", head_oid: i.toString(16).padStart(40, "b"), body: "" },
    ])));
    const c: LinkChanges = {
      relinked: n.map((i) => ({ repo: "app", number: i })), firstSeen: n.map((i) => ({ repo: "lib", number: i })),
      heads: n.map((i) => ({ item: { repo: "app", number: i }, oid: i.toString(16).padStart(40, "a") })), unmerged: [],
      moved: n.map((i) => ({ item: { repo: "lib", number: i }, why: `state:OPEN::${AT}` })),
    };
    const ids = await addRelinkRequests(db, relinkRows(c, AT));
    return {
      db, file,
      run: async (on) => {
        await relinkRequested(on, c, AT, ids);
        const { from } = await loadLinks(on, c.relinked);
        assert.equal([...from.values()].flat().filter((l) => l.on.repo === "lib" && l.hold).length, k, `each app PR waits on its lib PR: ${JSON.stringify([...from.values()].flat().slice(0, 3))}`);
      },
      close: () => db.close(),
    };
  }, { perUnit: 0 });
});
