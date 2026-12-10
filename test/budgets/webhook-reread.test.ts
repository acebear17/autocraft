// The round-trip budget of the webhook re-reads (src/github/webhooks.ts drainSyncRequests): the items GitHub's deliveries
// queued, taken a batch (DRAIN_BATCH) at a time, read from GitHub together and written in one transaction per batch; a batch's
// requests are removed with the claim of the next one. So the drain costs a fixed amount per batch, however many requests it holds.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { queueSyncRequests } from "../../src/data/mirror/index.ts";
import { DRAIN_BATCH, drainSyncRequests } from "../../src/github/webhooks.ts";
import { validating } from "../gql.ts";
import { connectDb } from "../helpers/raw-db.ts";
import { putRepos } from "../helpers/repos.ts";
import { tmpdir } from "../world-db.ts";
import { expectBudget } from "./budget.ts";

/** Statements of one batch on main today: the claim that removes the last batch's requests, and the write of its items. */
const PER_BATCH = 12;
/**
 * Round trips of one batch on Postgres: its claim, which removes the previous batch's requests in the same message, the read
 * before its items' write, and that write's pipelined transaction.
 */
const TRIPS_PER_BATCH = 6;

/** An open issue as GitHub's item query returns it. */
const issue = (number: number) => ({
  __typename: "Issue", repository: { name: "a", owner: { login: "storytold" } }, number, title: "t", body: "", url: "u", author: { login: "x" },
  authorAssociation: "NONE", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-11-02T10:00:00Z", closedAt: null, state: "OPEN",
  labels: { nodes: [] }, assignees: { nodes: [] }, commentCount: { totalCount: 0 }, stateReason: null, comments: { nodes: [] },
});

test("the webhook re-reads cost a fixed amount per batch of requests", async () => {
  await expectBudget("webhook re-read", async (k) => {
    const file = join(tmpdir("budget-reread"), "t.db");
    const db = await connectDb(file);
    await db.run(db.k.deleteFrom("tracked_repos"));
    await db.run(db.k.insertInto("tracked_repos").values({ name: "a", added_by: "t", added_at: "x", pipeline: 1 }));
    await putRepos(db, { name: "a" });
    const at = new Date(Date.now() - 60_000).toISOString().replace(/\.\d+Z$/, "Z");
    await queueSyncRequests(db, Array.from({ length: k }, (_, i) => ({ repo: "a", number: i + 1, event: "issues", requestedAt: at })));
    const client = validating({ spent: 0, remaining: 4000 as number | null, async query(_q: string, v: Record<string, unknown>) { return { repository: { issueOrPullRequest: issue(Number(v.number)) } }; } });
    return {
      db, file,
      run: async (on) => assert.equal(await drainSyncRequests(on, client, { limit: k }), k, "every queued item is read and written"),
      close: () => db.close(),
    };
  }, { perUnit: 0, chunk: DRAIN_BATCH, perChunk: PER_BATCH, tripsPerChunk: TRIPS_PER_BATCH });
});
