// The activity pass (src/activity.ts syncActivity) stores what it read in one write; an item the database rejects is recorded as a
// failed attempt, and the other items of the pass are kept.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { syncActivity } from "../src/activity.ts";
import type { Querier } from "../src/mirror.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";
import { tmpdir } from "./world-db.ts";

test("an item the database rejects is recorded as failed and the rest of the pass is stored", async () => {
  const db = await connectDb(join(tmpdir("activity-store"), "t.db"));
  await db.run(db.k.deleteFrom("tracked_repos"));
  await db.run(db.k.insertInto("tracked_repos").values({ name: "app", added_by: "t", added_at: "x", pipeline: 1 }));
  await putRepos(db, { name: "app", synced_at: "2026-12-01T00:00:00Z" });
  const now = new Date("2026-12-10T10:00:00Z");
  const numbers = [1, 2, 3, 4, 5];
  await db.run(db.k.insertInto("items").values(numbers.map((n) => ({ repo: "app", number: n, kind: "pr", state: "OPEN", title: "t", head_oid: `h${n}`, head_ref: "f", head_repo: "storytold/app", body: "", updated_at: `2026-12-10T09:0${n}:00Z` }))));
  const client: Querier = {
    spent: 0, remaining: null,
    query: async (_q, v) => {
      const n = Number((v as { number: number }).number);
      // #3's commit has no time, which pr_commits refuses.
      const commit = { oid: `c${n}`, messageHeadline: "m", author: { user: { login: "x" } }, ...(n === 3 ? {} : { committedDate: "2026-12-09T00:00:00Z" }) };
      return { repository: { issueOrPullRequest: { __typename: "PullRequest", headRefOid: `h${n}`, files: { nodes: [{ path: `f${n}.rs`, additions: 1, deletions: 0, changeType: "MODIFIED" }] }, commits: { nodes: [{ commit }] }, prTimeline: { nodes: [] } } } } as never;
    },
  };
  assert.equal(await syncActivity(db, client, now), numbers.length);
  const sync = new Map((await db.all(db.k.selectFrom("activity_sync").select(["number", "error", "retry_at"]).where("repo", "=", "app"))).map((r) => [Number(r.number), r]));
  assert.ok(sync.get(3)?.error && sync.get(3)?.retry_at, "the rejected item is a failed attempt with a retry time");
  for (const n of [1, 2, 4, 5]) assert.equal(sync.get(n)?.error, null, `#${n} is stored as read`);
  const files = (await db.all(db.k.selectFrom("pr_files").select("number").where("repo", "=", "app"))).map((r) => Number(r.number)).sort();
  assert.deepEqual(files, [1, 2, 4, 5]);
  await db.close();
});
