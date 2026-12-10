// The sync lanes of the periodic process (src/sync/lanes.ts): re-reads and new items go before a bulk poll's next page, the poll
// does not wait for a re-read queue that is on time, the re-read lane keeps reading where the bulk lane's reserve stops it, a due
// repo is reconciled in the bulk lane, and a stop ends every loop.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { backupDir, BULK_RESERVE, runLanes, type LaneOptions } from "../src/sync/lanes.ts";
import { ONE_QUERY, SYNC_RESERVE } from "../src/mirror.ts";
import { setHomeOwner } from "../src/repos.ts";
import { loadSyncRuns, queueSyncRequests, saveSyncState } from "../src/data/mirror/index.ts";
import { validating } from "./gql.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb, type Db } from "./helpers/raw-db.ts";
import { putRepos, TEST_OWNER } from "./helpers/repos.ts";

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");

const node = (number: number) => ({
  __typename: "Issue", repository: { name: "a", owner: { login: TEST_OWNER } }, number, title: `t${number}`, body: "", url: "u", author: { login: "x" },
  authorAssociation: "NONE", createdAt: "2026-01-01T00:00:00Z", updatedAt: iso(Date.now() - 1000), closedAt: null, state: "OPEN",
  labels: { nodes: [] }, assignees: { nodes: [] }, commentCount: { totalCount: 0 }, stateReason: null, comments: { nodes: [] },
});

/** A tracked repo `a` the sync has read in full, so a poll searches; `reconciledAt` is when it was last reconciled. */
async function world(reconciledAt: string): Promise<Db> {
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "lanes-")), "m.db"));
  await setHomeOwner(db, "t", TEST_OWNER);
  await db.run(db.k.deleteFrom("tracked_repos"));
  await db.run(db.k.insertInto("tracked_repos").values({ name: "a", added_by: "t", added_at: "x", pipeline: 1 }));
  const seen = iso(Date.now() - 3_600_000);
  await putRepos(db, { name: "a", synced_at: seen, high_water: seen, reconciled_at: reconciledAt });
  await saveSyncState(db, { org_high_water: seen, repos_refreshed_at: "2999-01-01T00:00:00Z", search_catchup_at: "2999-01-01T00:00:00Z" });
  return db;
}

/** A gate a fake GitHub answer waits at until it is opened. */
function gate(): { wait: Promise<void>; open: () => void } {
  let open = () => {};
  const wait = new Promise<void>((r) => { open = r; });
  return { wait, open };
}

async function until(what: string, ok: () => boolean | Promise<boolean>, ms = 15_000): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (await ok()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`timed out waiting for ${what}`);
}

/**
 * Fake GitHub clients of the re-read and bulk lanes that log every request in order: the poll's search answers two pages (the
 * first at `o.page1`), a re-read answers the item (at `o.reread`, started when the read is sent; only the read of item `o.hang` when
 * that is given), the new-items check finds nothing, and a reconcile lists `a`'s
 * open items (none). A wait for the rate limit's reset is logged and resets the client once `o.reset` holds.
 */
function github(order: string[], o: { page1?: Promise<void>; reread?: Promise<void> | (() => Promise<void>); hang?: number; reconcile?: Promise<void>; remaining?: number; reset?: () => boolean } = {}) {
  const client = (lane: "reread" | "bulk") => {
    const c = validating({
      spent: 0, remaining: (o.remaining ?? 4000) as number | null, resetAt: null as Date | null,
      async sleepUntilReset(_why: string) {
        order.push(`${lane} waits for the reset`);
        await until("the reset", () => o.reset?.() ?? true);
        c.remaining = 4000;
      },
      async query(query: string, v: Record<string, unknown>) {
        if (query.includes("search(")) {
          if (!v.after) {
            order.push("poll page 1");
            await o.page1;
            return { search: { issueCount: 2, pageInfo: { hasNextPage: true, endCursor: "p2" }, nodes: [node(1)] } };
          }
          order.push("poll page 2");
          return { search: { issueCount: 2, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [node(2)] } };
        }
        if (query === ONE_QUERY) {
          order.push(`reading a#${String(v.number)}`);
          if (o.hang === undefined || o.hang === v.number) await (typeof o.reread === "function" ? o.reread() : o.reread);
          order.push(`re-read a#${String(v.number)}`);
          return { repository: { issueOrPullRequest: node(Number(v.number)) } };
        }
        if (query.includes("repositoryOwner")) return { repositoryOwner: {} };
        order.push(`${lane} other`);
        await o.reconcile;
        const none = { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
        return { repository: { items: none, issues: none, pullRequests: none } };
      },
    });
    return c;
  };
  return { reread: client("reread"), bulk: client("bulk") };
}

/** Runs the re-read and bulk lanes on `db` with quick waits; `stop()` ends them and waits for the loops. */
function lanes(db: Db, clients: LaneOptions["clients"], o: Partial<LaneOptions> = {}) {
  const ac = new AbortController();
  const logs: string[] = [];
  const done = runLanes(db, {
    signal: ac.signal, lanes: ["reread", "bulk"], clients, log: (l) => logs.push(l), pollReason: async () => "asked",
    every: { reread: 200, rest: 60_000, behindCache: 0, behindPoll: 10 }, ...o,
  });
  return { logs, stop: async () => { ac.abort(); await done; } };
}

const queued = async (db: Db, number: number): Promise<boolean> =>
  !!(await db.get(db.k.selectFrom("sync_requests").select("number").where("number", "=", number)));

test("a new item queued during a running bulk poll is read before the poll's next page, and the poll then finishes", async () => {
  const db = await world(iso(Date.now()));
  const order: string[] = [];
  const page1 = gate();
  const run = lanes(db, github(order, { page1: page1.wait }));
  try {
    // The re-read lane has run a round, and the poll is answering its first page.
    await until("the poll's first page", () => order.includes("poll page 1"));
    await new Promise((r) => setTimeout(r, 300));
    // A delivery for a new item arrives; its request has waited past the re-read lane's target.
    await queueSyncRequests(db, [{ repo: "a", number: 5, event: "issues", requestedAt: iso(Date.now() - 120_000) }]);
    page1.open();
    await until("the poll's second page", () => order.includes("poll page 2"));
    const read = order.indexOf("re-read a#5");
    assert.ok(read >= 0 && read < order.indexOf("poll page 2"), `the new item is read before the poll's next page: ${order.join(", ")}`);
    await until("the poll's end", async () => (await loadSyncRuns(db, 5)).some((r) => r.ended_at !== null && r.mode === "search"));
    assert.ok(run.logs.some((l) => /paused while the re-read lane is behind/.test(l)), run.logs.join("\n"));
  } finally {
    page1.open();
    await run.stop();
    await db.close();
  }
});

test("a bulk poll does not wait for a re-read queue whose oldest request is within its target", async () => {
  const db = await world(iso(Date.now()));
  const order: string[] = [];
  const reread = gate();
  const poll = gate();
  // A request the re-read lane reads at once: its round ends, so the lane counts as running, and the next one hangs on a fresh request.
  await queueSyncRequests(db, [{ repo: "a", number: 6, event: "issues", requestedAt: iso(Date.now()) }]);
  const run = lanes(db, github(order, { reread: reread.wait, hang: 8 }), { pollReason: async () => { await poll.wait; return "asked"; } });
  try {
    await until("the first read", async () => order.includes("re-read a#6") && !(await queued(db, 6)));
    await queueSyncRequests(db, [{ repo: "a", number: 8, event: "issues", requestedAt: iso(Date.now()) }]);
    // The second round has begun, so the first one has recorded its end; the read of the fresh request never answers.
    await until("the read of the fresh request", () => order.includes("reading a#8"));
    poll.open();
    await until("the poll's second page", () => order.includes("poll page 2"));
    assert.ok(!order.includes("re-read a#8") && await queued(db, 8), "the poll read on while the request was still queued");
    assert.ok(!run.logs.some((l) => /paused while the re-read lane is behind/.test(l)), run.logs.join("\n"));
  } finally {
    poll.open();
    reread.open();
    await run.stop();
    await db.close();
  }
});

test("between the two reserves the re-read lane still reads while the bulk lane waits for the reset", async () => {
  const db = await world(iso(Date.now()));
  const order: string[] = [];
  const left = Math.round((SYNC_RESERVE + BULK_RESERVE) / 2);
  await queueSyncRequests(db, [{ repo: "a", number: 7, event: "issues", requestedAt: iso(Date.now()) }]);
  // The re-read is answered once the bulk lane waits, and the bulk lane's limit resets once the re-read is answered.
  const run = lanes(db, github(order, { remaining: left, reread: () => until("the bulk lane's wait", () => order.includes("bulk waits for the reset")), reset: () => order.includes("re-read a#7") }));
  try {
    await until("the poll's first page", () => order.includes("poll page 1"));
    const wait = order.indexOf("bulk waits for the reset"), read = order.indexOf("re-read a#7");
    assert.ok(wait >= 0 && read > wait && read < order.indexOf("poll page 1"), `the bulk lane waited at its reserve while the re-read lane read: ${order.join(", ")}`);
    assert.ok(!order.includes("reread waits for the reset"), "the re-read lane did not wait");
  } finally {
    await run.stop();
    await db.close();
  }
});

test("the bulk lane reconciles a repo whose reconcile is due", async () => {
  const db = await world("2026-01-01T00:00:00Z");
  const order: string[] = [];
  const run = lanes(db, github(order), { pollReason: async () => null });
  try {
    await until("the reconcile", async () => (await db.get(db.k.selectFrom("repos").select("reconciled_at").where("name", "=", "a")))!.reconciled_at !== "2026-01-01T00:00:00Z");
    assert.ok(order.includes("bulk other"), "the bulk lane's client listed the open items");
  } finally {
    await run.stop();
    await db.close();
  }
});

// The loops rest for a minute between rounds: a stop that did not cut the rests short would hold the test to its timeout.
test("a reconcile that is still reading does not hold the next poll back", async () => {
  const db = await world("2026-01-01T00:00:00Z");
  const order: string[] = [];
  const reconcile = gate();
  // The reconcile's listing never answers until the gate opens; the poll runs every 50 ms of rest meanwhile.
  const run = lanes(db, github(order, { reconcile: reconcile.wait }), { every: { reread: 200, rest: 50, behindCache: 0, behindPoll: 10 } });
  try {
    await until("the reconcile's listing", () => order.includes("bulk other"));
    const before = order.filter((l) => l === "poll page 1").length;
    await until("another poll while the reconcile reads", () => order.filter((l) => l === "poll page 1").length > before);
  } finally {
    reconcile.open();
    await run.stop();
    await db.close();
  }
});

test("a stop ends every lane's loop, though each rests for a minute between rounds", { timeout: 30_000 }, async () => {
  const db = await world(iso(Date.now()));
  const order: string[] = [];
  const clients = github(order);
  let chores = 0;
  const ac = new AbortController();
  const done = runLanes(db, {
    signal: ac.signal, clients: { ...clients, chores: clients.bulk }, backup: false, log: () => {}, pollReason: async () => null,
    chores: () => [{ name: "count", run: async () => { chores++; } }], every: { reread: 60_000, rest: 60_000, chores: 60_000 },
  });
  try {
    await until("a round of the chores", () => chores > 0);
    await until("the poll pass", async () => (await loadSyncRuns(db, 5)).some((r) => r.ended_at !== null));
    const ran = chores;
    ac.abort();
    await done;
    assert.equal(chores, ran, "no round started after the stop");
  } finally {
    ac.abort();
    await done.catch(() => {});
    await db.close();
  }
});

test("an empty backup directory or database URL counts as unset, as in deploy/backup.sh", () => {
  assert.equal(backupDir({ AUTOCRAFT_DB: "/srv/data/m.db", AUTOCRAFT_BACKUP_DIR: "" }), "/srv/data/backups");
  assert.equal(backupDir({ AUTOCRAFT_DB: "/srv/data/m.db", AUTOCRAFT_BACKUP_DIR: "", CRAFT_AUTO_BACKUP_DIR: "/b" }), "/b");
  assert.equal(backupDir({ AUTOCRAFT_DB_URL: "", CRAFT_AUTO_DB_URL: "postgres://x" }), null);
  assert.notEqual(backupDir({ AUTOCRAFT_DB_URL: "", AUTOCRAFT_DB: "/srv/data/m.db" }), null);
});
