// The round-trip budgets of the periodic process's sync lanes (src/sync/lanes.ts). A re-read lane round checks its queue's age,
// asks GitHub for new items, then drains the queued requests a batch (DRAIN_BATCH) at a time: a fixed amount per batch. The
// bulk lane's requests ask before each one whether the re-read lane is behind (rereadBehind): a reconcile through that yielding
// querier costs a fixed amount per page of open items, so the check adds one statement per request and none per item.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { queueSyncRequests } from "../../src/data/mirror/index.ts";
import { DRAIN_BATCH } from "../../src/github/webhooks.ts";
import { lowPriority, reconcileRepo } from "../../src/mirror.ts";
import { BULK_RESERVE, rereadBehind, rereadRound } from "../../src/sync/lanes.ts";
import { validating } from "../gql.ts";
import { connectDb } from "../helpers/raw-db.ts";
import { putRepos } from "../helpers/repos.ts";
import { tmpdir } from "../world-db.ts";
import { expectBudget } from "./budget.ts";

/** Statements of one drain batch on main today (as test/budgets/webhook-reread.test.ts): its claim, which removes the last batch's requests, and its items' write. */
const PER_BATCH = 12;
/** Round trips of one batch on Postgres (as test/budgets/webhook-reread.test.ts). */
const TRIPS_PER_BATCH = 6;
/** The items of one reconcile page (src/mirror.ts FULL_PAGE). */
const PAGE = 30;
/** Statements of one reconcile page on main today: the yield check before its request (one), and the page's write (nine). */
const PER_PAGE = 10;
/** Round trips of one reconcile page on Postgres: its write, and the yield check while queued requests are not announced yet. */
const TRIPS_PER_PAGE = 5;

/** An open issue of `a` as GitHub's item queries return it. */
const issue = (number: number) => ({
  __typename: "Issue", repository: { name: "a", owner: { login: "storytold" } }, number, title: "t", body: "", url: "u", author: { login: "x" },
  authorAssociation: "NONE", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-11-02T10:00:00Z", closedAt: null, state: "OPEN",
  labels: { nodes: [] }, assignees: { nodes: [] }, commentCount: { totalCount: 0 }, stateReason: null, comments: { nodes: [] },
});

/** A database with one tracked repo `a` the sync has read. */
async function repo(name: string) {
  const file = join(tmpdir(name), "t.db");
  const db = await connectDb(file);
  await db.run(db.k.deleteFrom("tracked_repos"));
  await db.run(db.k.insertInto("tracked_repos").values({ name: "a", added_by: "t", added_at: "x", pipeline: 1 }));
  await putRepos(db, { name: "a", synced_at: "2026-11-01T00:00:00Z", high_water: "2026-11-01T00:00:00Z" });
  return { db, file };
}

test("a re-read lane round costs a fixed amount per batch of queued requests", async () => {
  await expectBudget("re-read lane round", async (k) => {
    const { db, file } = await repo("budget-lane-reread");
    const at = new Date(Date.now() - 60_000).toISOString().replace(/\.\d+Z$/, "Z");
    await queueSyncRequests(db, Array.from({ length: k }, (_, i) => ({ repo: "a", number: i + 1, event: "issues", requestedAt: at })));
    const client = validating({
      spent: 0, remaining: 4000 as number | null,
      async query(q: string, v: Record<string, unknown>) {
        // The new-items check finds nothing the mirror lacks beyond what is queued.
        if (q.includes("repositoryOwner")) return { repositoryOwner: {} };
        return { repository: { issueOrPullRequest: issue(Number(v.number)) } };
      },
    });
    return {
      db, file,
      run: async (on) => {
        // A failed new-items check is logged and the round goes on, so its statements would silently be missing from the count.
        const logs: string[] = [];
        const r = await rereadRound(on, client, { newItems: true, log: (l) => logs.push(l) });
        assert.equal(r.read, k, "every queued item is read and written");
        assert.ok(!logs.some((l) => /new items not checked/.test(l)), logs.join("\n"));
      },
      close: () => db.close(),
    };
  }, { perUnit: 0, chunk: DRAIN_BATCH, perChunk: PER_BATCH, tripsPerChunk: TRIPS_PER_BATCH });
});

test("a reconcile through the bulk lane's yielding querier costs a fixed amount per page", async () => {
  await expectBudget("bulk lane reconcile", async (k) => {
    const { db, file } = await repo("budget-lane-reconcile");
    const page = (nodes: unknown[], after: number) => ({ nodes, pageInfo: { hasNextPage: after < k && nodes.length > 0, endCursor: String(after) } });
    const client = validating({
      spent: 0, remaining: 4000 as number | null, async sleepUntilReset() {},
      async query(q: string, v: Record<string, unknown>) {
        if (q.includes("pullRequests(")) return { repository: { pullRequests: page([], 0) } };
        const from = Number(v.after ?? 0), to = Math.min(k, from + Number(v.first));
        return { repository: { issues: page(Array.from({ length: to - from }, (_, i) => issue(from + i + 1)), to) } };
      },
    });
    return {
      db, file,
      run: async (on) => {
        // A re-read lane that has just run a round: every request of the reconcile asks whether it is behind.
        const behind = rereadBehind(on, () => ({ at: Date.now(), low: false }), { signal: new AbortController().signal, cacheMs: 0 });
        const r = await reconcileRepo(on, lowPriority(client, { busy: behind, minRemaining: BULK_RESERVE }), "a");
        assert.equal(r.open, k, "every open item is listed");
      },
      close: () => db.close(),
    };
  }, { perUnit: 0, chunk: PAGE, perChunk: PER_PAGE, tripsPerChunk: TRIPS_PER_PAGE });
});
