// A status comment on an item a person started needs neither the global switch nor the repo's; one on an automatic item needs both.
import assert from "node:assert/strict";
import { test } from "node:test";
import { testDatabase } from "./test-db.ts";
import { TEST_OWNER } from "./helpers/repos.ts";
import { reloadRepoOwners } from "../src/repos.ts";
import { queryDb } from "../src/db/query-db.ts";
import { ensureItemRow, recentUnstarted, statusCandidates, writeItemRow } from "../src/data/item/index.ts";
import { AUTO_RULE } from "../src/item/contract.ts";
import { writeStatusComment } from "../src/prstatus/write.ts";
import type { Effect, EffectRow } from "../src/effects/contract.ts";

const AT = "2026-12-01T08:00:00.000Z";

test("a status comment passes both switches off for a person's item and is refused for the automatic rule's", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const db = await t.open({ app: true });
    const q = queryDb(db);
    // Tracked, with the repo switch off; pipeline_enabled is never set.
    await q.run(q.k.insertInto("main.tracked_repos").values({ name: "app", added_by: "op", added_at: AT, pipeline: 0 }));
    await q.run(q.k.insertInto("main.repos").values({ name: "app", owner: TEST_OWNER, default_branch: "main" }).onConflict((oc) => oc.column("name").doUpdateSet({ owner: TEST_OWNER, default_branch: "main" })));
    await reloadRepoOwners(db);
    const start = async (number: number, login: string): Promise<Extract<Effect, { kind: "status-comment" }>> => {
      const item = { repo: "app", number };
      const row = await ensureItemRow(db, item, "pr", AT);
      assert.ok(await writeItemRow(db, { ...row, state: "working", goal: "review", started: { login, at: AT, via: "github" } }, row.version));
      return { item, as: null, key: `status:${number}`, kind: "status-comment", line: "Working.", body: "Working.", person: login !== AUTO_RULE, final: false, issue: false };
    };
    const row = { id: 1 } as EffectRow;
    const exec = async () => ({ code: 0, stdout: "https://github.com/x/app/pull/1#issuecomment-5\n", stderr: "" });
    const o = { exec: exec as never, mint: async () => "token" };
    assert.deepEqual(await writeStatusComment(db, await start(1, "maint"), row, o), { commentId: "5" });
    await assert.rejects(writeStatusComment(db, await start(2, AUTO_RULE), row, o), /pipeline is off/);
    // The flag the queue pass stored decides, not the item's row as it is at send time.
    await assert.rejects(writeStatusComment(db, { ...(await start(3, "maint")), person: false }, row, o), /pipeline is off/);
    assert.deepEqual(await writeStatusComment(db, { ...(await start(4, AUTO_RULE)), person: true }, row, o), { commentId: "5" });
  } finally {
    await t.close();
  }
});

test("an unstarted item gets a first comment only if opened after the first pass or among the backfill's most recent", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const db = await t.open({ app: true });
    const q = queryDb(db);
    await q.run(q.k.insertInto("main.tracked_repos").values({ name: "app", added_by: "op", added_at: AT, pipeline: 1 }));
    const add = async (number: number, created: string, updated: string): Promise<void> => {
      await q.run(q.k.insertInto("main.items").values({ repo: "app", number, kind: "pr", state: "OPEN", created_at: created, updated_at: updated } as never));
      await ensureItemRow(db, { repo: "app", number }, "pr", AT);
    };
    await add(1, "2026-01-01T00:00:00.000Z", "2026-02-01T00:00:00.000Z");
    await add(2, "2026-01-01T00:00:00.000Z", "2026-03-01T00:00:00.000Z");
    const keep = await recentUnstarted(db, 1);
    assert.deepEqual(keep, [{ repo: "app", number: 2 }]);
    await add(3, "2026-12-02T00:00:00.000Z", "2026-12-02T00:00:00.000Z");
    const got = (await statusCandidates(db, { unstarted: { since: AT, backfill: keep } })).map((c) => c.item.number).sort();
    assert.deepEqual(got, [2, 3]);
  } finally {
    await t.close();
  }
});
