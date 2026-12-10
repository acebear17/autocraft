// The round-trip budget of commands in GitHub comments (src/github/commands.ts drainCommands): each queued command is read
// again on GitHub, checked against its PR's head and the commenter's live permission, carried out through the command core and
// answered, one after another. On main its cost grows by a fixed amount per command: the budget holds that amount, and a change
// that carries out the drain's commands together lowers it.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { saveSettings, SETTINGS } from "../../src/data/control/index.ts";
import { drainCommands } from "../../src/github/commands.ts";
import { queueDelivery } from "../../src/github/webhooks.ts";
import type { Querier } from "../../src/mirror.ts";
import { acting } from "../acting.ts";
import { connectDb } from "../helpers/raw-db.ts";
import { putRepos, TEST_OWNER } from "../helpers/repos.ts";
import { tmpdir } from "../world-db.ts";
import { expectBudget } from "./budget.ts";

const SLUG = "autocraft-bot";
/**
 * The PRs' repos, of two owners: GitHub's pace of content writes (src/github/write.ts PACE_PER_MINUTE) counts per owner, and would
 * hold back the answers past the eightieth to one owner in a minute.
 */
const REPOS = [{ name: "a", owner: TEST_OWNER }, { name: "b", owner: "other-owner" }];
const repoOf = (n: number) => REPOS[n % REPOS.length]!;
const BODY = `@${SLUG} stop`;
/** Statements each further command adds on main today. */
const PER_COMMAND = 142;
/**
 * Round trips each further command may add on Postgres: what it sends on SQLite, BEGIN and COMMIT included, and the writer lock of
 * each of its four write transactions. A Postgres run that measures it lowers this to its count.
 */
const TRIPS_PER_COMMAND = 166;

test("the commands in comments cost a fixed amount per command", async () => {
  await expectBudget("comment command", async (k) => {
    const file = join(tmpdir("budget-commands"), "t.db");
    const db = await connectDb(file);
    await db.run(db.k.deleteFrom("tracked_repos"));
    await db.run(db.k.insertInto("tracked_repos").values(REPOS.map((r) => ({ name: r.name, added_by: "t", added_at: "x", pipeline: 1 }))));
    await putRepos(db, REPOS);
    await saveSettings(db, [{ key: SETTINGS.coreV2.name, value: "1" }], "test");
    await db.run(db.k.insertInto("access").values({ login: "maint", role: "maintainer", github_id: 5 }));
    for (const r of REPOS) await acting(db, ["maint"], r.name);
    const t0 = Date.now();
    for (let n = 1; n <= k; n++) {
      const { name: repo, owner } = repoOf(n);
      await db.run(db.k.insertInto("items").values({ repo, number: n, kind: "pr", state: "OPEN", head_oid: `h${n}` }));
      await db.run(db.k.insertInto("item_state").values({ repo, number: n, kind: "pr", state: "idle", updated_at: new Date(t0 - 60_000).toISOString() }));
      const comment = {
        action: "created", repository: { full_name: `${owner}/${repo}`, name: repo }, issue: { number: n, pull_request: {} },
        comment: { id: 1000 + n, body: BODY, created_at: new Date(t0 - 5_000).toISOString(), user: { login: "maint", id: 5, type: "User" } },
      };
      await queueDelivery(db, "issue_comment", comment, new Date(t0 - 3_000), SLUG);
    }
    // Each PR was read from GitHub after its command arrived (the webhook's re-read, whose budget is its own).
    await db.run(db.k.insertInto("item_reads").values(Array.from({ length: k }, (_, i) => ({ repo: repoOf(i + 1).name, number: i + 1, synced_at: new Date(t0).toISOString() }))));
    return {
      db, file,
      run: async (on) => {
        const settled = await drainCommands(on, {
          querier: {} as Querier, slug: SLUG, limit: k,
          comment: async () => ({ kind: "ok", authorId: 5, body: BODY }),
          permission: async () => ({ kind: "ok", permission: "write" }),
          pr: async (_q, _repo, number) => ({ head: `h${number}`, opened: "2026-01-01T00:00:00Z", changed: false }),
          exec: async () => ({ code: 0, stdout: "https://github.com/x/a/pull/1#issuecomment-1\n", stderr: "" }),
          mint: async () => "token",
        });
        assert.equal(settled, k, "every command is carried out");
        const rows = await db.all(db.k.selectFrom("github_commands").select(["state", "reply"]));
        assert.deepEqual(rows.filter((r) => r.state !== "done" || r.reply !== "posted"), [], "and answered");
      },
      close: () => db.close(),
    };
  }, { perUnit: PER_COMMAND, tripsPerUnit: TRIPS_PER_COMMAND });
});
