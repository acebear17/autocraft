import assert from "node:assert/strict";
import { test } from "node:test";
import { Client, Transient, pageMark, untilCutoff } from "../src/mirror.ts";
import { rateLimited } from "../src/github/unsent.ts";
import { SECONDARY_LIMIT } from "../src/data/control/audit.ts";
import { validating } from "./gql.ts";

const page = (...times: string[]) => times.map((updatedAt) => ({ updatedAt }));

test("incremental sync stops at the first old item and requests no further page", async () => {
  let fetched = 0;
  async function* pages() {
    for (const p of [page("2026-02", "2026-01"), page("2025-12"), page("2025-11")]) {
      fetched++;
      yield p;
    }
  }
  const out: string[][] = [];
  for await (const p of untilCutoff(pages(), "2026-01")) out.push(p.map((n) => n.updatedAt));
  assert.deepEqual(out, [["2026-02", "2026-01"]]);
  assert.equal(fetched, 2);
});


// ---- search-based incremental sync ----
import { mkdtempSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { reconcileRepo, runSync } from "../src/mirror.ts";
import { setHomeOwner } from "../src/repos.ts";
import { itemText, textHash } from "../src/embed/text.ts";
import { inputHash } from "../src/runner/classify.ts";
import { SCRATCH } from "./scratch.ts";
import { saveSyncState, loadSyncState, queueSyncRequests } from "../src/data/mirror/index.ts";

const node = (repo: string, number: number, state = "OPEN", updatedAt = "2026-11-02T10:00:00Z") => ({
  __typename: "Issue", repository: { name: repo }, number, title: `t${number}`, body: "", url: "u", author: { login: "a" },
  authorAssociation: "NONE", createdAt: "2026-01-01T00:00:00Z", updatedAt, closedAt: null, state,
  labels: { nodes: [] }, assignees: { nodes: [] }, commentCount: { totalCount: 0 }, stateReason: null,
  comments: { nodes: [] },
});

function fakeClient(nodes: unknown[], issueCount = nodes.length, failAfter = Infinity) {
  const c = validating({
    spent: 0, remaining: 4000 as number | null, calls: [] as { query: string; variables: Record<string, unknown> }[],
    async query(query: string, variables: Record<string, unknown>) {
      c.calls.push({ query, variables });
      if (c.calls.length > failAfter) throw new Error("boom");
      return { search: { issueCount, pageInfo: { hasNextPage: false, endCursor: null }, nodes } };
    },
  });
  return c;
}

async function scratch() {
  const dir = mkdtempSync(join(SCRATCH, "fastsync-"));
  const db = await connectDb(join(dir, "m.db"));
  await setHomeOwner(db, "t", "storytold");
  await db.run(db.k.insertInto("tracked_repos").values(["a", "b"].map((name) => ({ name, added_by: "t", added_at: "x", pipeline: 1 }))));
  const seen = "2026-11-02T09:00:00Z";
  await putRepos(db, ["a", "b"].map((name) => ({ name, synced_at: seen, high_water: seen, reconciled_at: seen })));
  await saveSyncState(db, { org_high_water: "2026-11-02T09:30:00Z", repos_refreshed_at: "2999-01-01T00:00:00Z", search_catchup_at: "2999-01-01T00:00:00Z" });
  return { dir, db };
}
const opts = { only: [], all: false, full: false, perRepo: false };
const hw = async (db: Db) => (await loadSyncState(db)).org_high_water;


test("search mode writes tracked results, ignores untracked, advances the high water", async () => {
  const { db } = await scratch();
  const c = fakeClient([node("a", 1), node("zzz", 2), node("b", 3, "CLOSED")]);
  const r = await runSync(db, c, opts, new Date("2026-11-02T10:05:00Z"));
  assert.deepEqual(r, { mode: "search", items: 2, stopped: false, catchupStopped: false });
  assert.equal(c.calls.length, 1);
  assert.match(String(c.calls[0].variables.q), /updated:2026-11-02T09:20:00Z\.\.2026-11-02T10:05:00Z/);
  const rows = await db.all(db.k.selectFrom("items").select(["repo", "number", "detail_level"]).orderBy("number"));
  assert.deepEqual(rows.map((x) => ({ ...x })), [{ repo: "a", number: 1, detail_level: "full" }, { repo: "b", number: 3, detail_level: "light" }]);
  assert.equal(await hw(db), "2026-11-02T10:00:00Z", "the high water is the newest updatedAt, not the start time");
  const at = (await db.all(db.k.selectFrom("repos").select(["name", "synced_at"]).orderBy("name"))).map((x) => ({ ...x }));
  assert.deepEqual(at, [{ name: "a", synced_at: "2026-11-02T10:05:00Z" }, { name: "b", synced_at: "2026-11-02T10:05:00Z" }], "every tracked repo counts as synced");
});

test("a poll page drops a queued re-read only after it stored the item's edited comment, though the item row is unchanged", async () => {
  const { db } = await scratch();
  const withComment = (body: string) => ({ ...node("a", 1), comments: { nodes: [{ id: "c1", author: { login: "x", __typename: "User" }, authorAssociation: "NONE", createdAt: "2026-11-02T09:59:00Z", body, url: "u" }] } });
  await runSync(db, fakeClient([withComment("first")]), opts, new Date("2026-11-02T10:05:00Z"));
  const bodies = async () => (await db.all(db.k.selectFrom("comments").select("body").where("repo", "=", "a").where("number", "=", 1))).map((r) => r.body);
  assert.deepEqual(await bodies(), ["first"]);
  // The edit leaves the item's updatedAt as it was; the delivery queued a re-read before this run started.
  await queueSyncRequests(db, [{ repo: "a", number: 1, event: "issue_comment", requestedAt: "2026-11-02T10:01:00Z" }]);
  await runSync(db, fakeClient([withComment("edited")]), opts, new Date("2026-11-02T10:06:00Z"));
  assert.deepEqual(await bodies(), ["edited"]);
  assert.deepEqual(await db.all(db.k.selectFrom("sync_requests").select("number")), [], "the request was dropped");
});

// A fake search over `all`: honours `updated:A..B` and the updatedAt sort on the index time (`indexedAt`, else
// `updatedAt`), pages by cursor, and reports the true match count.
type Indexed = ReturnType<typeof node> & { indexedAt?: string };
const indexTime = (n: Indexed) => n.indexedAt ?? n.updatedAt;
function searchClient(all: Indexed[]) {
  const c = validating({
    spent: 0, remaining: 4000 as number | null, queries: [] as string[], windows: [] as { from: string; to: string; matches: number }[],
    async query(query: string, v: Record<string, unknown>) {
      c.queries.push(query);
      assert.ok(query.includes("search("), "only search queries are expected");
      const m = /updated:(\S+)\.\.(\S+)/.exec(String(v.q))!;
      const hits = all.filter((n) => indexTime(n) >= m[1] && indexTime(n) <= m[2]);
      if (/ sort:updated-asc\b/.test(String(v.q))) hits.sort((x, y) => indexTime(x).localeCompare(indexTime(y)));
      const start = Number(v.after ?? 0), size = Number(v.first);
      if (!v.after) c.windows.push({ from: m[1], to: m[2], matches: hits.length });
      const end = Math.min(start + size, 1000, hits.length);
      return { search: { issueCount: hits.length, pageInfo: { hasNextPage: end < Math.min(1000, hits.length), endCursor: String(end) }, nodes: hits.slice(start, end) } };
    },
  });
  return c;
}
const at = (sec: number) => new Date(Date.UTC(2026, 10, 2, 10, 0, 0) + sec * 1000).toISOString().replace(".000Z", "Z");

test("a window with more than 1,000 matches is split into slices; nothing falls back to per-repo passes", async () => {
  const { db } = await scratch();
  const all = Array.from({ length: 2500 }, (_, i) => node(i % 2 ? "a" : "b", i + 1, "OPEN", at(i % 1200)));
  const c = searchClient(all);
  const r = await runSync(db, c, opts, new Date("2026-11-02T10:30:00Z"));
  assert.equal(r.mode, "search");
  assert.equal(r.items, 2500);
  assert.equal((await db.get(db.k.selectFrom("items").select((eb) => eb.fn.countAll<number>().as("n"))))!.n, 2500);
  assert.ok(c.queries.every((q) => q.includes("search(")), "no per-repo query");
  const leaves = c.windows.filter((w) => w.matches <= 1000);
  assert.ok(leaves.length >= 3, "split until each slice fits");
  assert.ok(c.windows.length > leaves.length, "over-cap windows were probed and cut");
  assert.equal(await hw(db), at(1199));
});




test("a search run stopped mid-way keeps the pages it stored, and the high water passes no unstored item", async () => {
  const { db } = await scratch();
  // Three items per second, so equal times straddle page boundaries; listed out of order, the search sorts them.
  const all: Indexed[] = Array.from({ length: 70 }, (_, i) => node(i % 2 ? "a" : "b", i + 1, i % 3 ? "OPEN" : "CLOSED", at(Math.floor(i / 3) * 5))).reverse();
  // The last item of the first page changed just now, and the index still sorts it at its old time.
  const ahead = [...all].sort((x, y) => x.updatedAt.localeCompare(y.updatedAt))[19];
  ahead.indexedAt = ahead.updatedAt;
  ahead.updatedAt = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  const c = searchClient(all);
  const query = c.query;
  let calls = 0;
  c.query = async (q, v) => { if (++calls === 3) throw new Error("stopped"); return query(q, v); };
  await assert.rejects(runSync(db, c, opts, new Date("2026-11-02T10:30:00Z")), /stopped/);
  const stored = new Set((await db.all(db.k.selectFrom("items").select("number"))).map((r) => Number(r.number)));
  const mark = (await hw(db))!;
  assert.ok(stored.size > 0 && stored.size < all.length);
  assert.ok(mark > "2026-11-02T09:30:00Z", "the high water moved with the stored pages");
  assert.ok(all.every((n) => stored.has(n.number) || n.updatedAt >= mark), "every item before the high water is stored");

  const again = searchClient(all);
  await runSync(db, again, opts, new Date("2026-11-02T10:31:00Z"));
  assert.ok(again.windows[0].from > "2026-11-02T09:20:00Z", "the next run starts from the kept high water");
  assert.equal((await db.all(db.k.selectFrom("items").select("number"))).length, all.length);
});

test("a poll slower than its time budget stops with its cursor saved, and the chores after it still run", async () => {
  const { syncPass } = await import("../src/mirror.ts");
  const { db } = await scratch();
  const all: Indexed[] = Array.from({ length: 70 }, (_, i) => node(i % 2 ? "a" : "b", i + 1, "OPEN", at(i * 5)));
  const c = searchClient(all);
  const query = c.query;
  let answered = 0;
  c.query = async (q, v) => { const r = await query(q, v); answered++; return r; };
  let depsRan = false;
  await syncPass(db, c, { ...opts, pastBudget: () => answered > 0 }, {
    reason: async () => "test", chores: [{ name: "deps", run: async () => { depsRan = true; } }], stuck: [],
  });
  assert.ok(depsRan, "the deps chore ran after the stopped poll");
  const run = (await db.get(db.k.selectFrom("sync_runs").select(["ended_at", "mode", "error"])))!;
  assert.ok(run.ended_at, "the run is finished");
  assert.equal(run.error, null, "a stop is no error");
  assert.match(String(run.mode), /stopped/);
  const stored = (await db.all(db.k.selectFrom("items").select("number"))).length;
  assert.ok(stored > 0 && stored < all.length, "the poll read part of the changes");
  assert.ok((await hw(db))! > "2026-11-02T09:30:00Z", "the high water moved with the stored pages");
  assert.equal((await loadSyncState(db)).polled_at, null, "a stopped poll does not count as a poll");

  const again = searchClient(all);
  await runSync(db, again, opts, new Date("2026-11-02T10:31:00Z"));
  assert.ok(again.windows[0].from > "2026-11-02T09:20:00Z", "the next run starts from the kept high water");
  assert.equal((await db.all(db.k.selectFrom("items").select("number"))).length, all.length);
});

test("a chore that never ends leaves the chores after it their time, and one with too little left is skipped by name", async (t) => {
  const { syncPass } = await import("../src/mirror.ts");
  const { db } = await scratch();
  const lines: string[] = [];
  t.mock.method(console, "log", (...a: unknown[]) => { lines.push(a.map(String).join(" ")); });
  const stuck: string[] = [];
  // The run's clock is the test's: it moves only when the "next" chore says time passed.
  let clock = 0;
  let lateRan = false;
  await syncPass(db, fakeClient([]), opts, {
    reason: async () => null, stuck, deadline: 300, floorMs: 100, now: () => clock,
    chores: [
      { name: "slow", run: () => new Promise<void>(() => {}) },
      { name: "next", run: async () => { lines.push("next ran"); clock = 250; } },
      { name: "late", run: async () => { lateRan = true; }, skipped: async () => { lines.push("late waited"); } },
    ],
  });
  assert.deepEqual(stuck, ["slow"]);
  const slow = lines.findIndex((l) => l.startsWith("slow: still running"));
  const next = lines.indexOf("next ran");
  const late = lines.findIndex((l) => l.startsWith("late: skipped"));
  assert.ok(slow >= 0 && slow < next, "the next chore ran after the slow one was left behind");
  assert.ok(next < late, "the chore with too little time left was logged as skipped");
  assert.ok(!lateRan, "a skipped chore does not run");
  assert.ok(lines.indexOf("late waited") > late, "a skipped chore still waits for its work in progress");
});

test("the deps chore runs before the activity chore, and again after it", async () => {
  const { syncChores } = await import("../src/mirror.ts");
  const { db } = await scratch();
  const names = syncChores(db, fakeClient([]), { remaining: 0 }, { run: async () => {}, idle: async () => {} }).map((c) => c.name);
  assert.ok(names.includes("activity") && names.indexOf("deps") >= 0);
  assert.ok(names.indexOf("deps") < names.indexOf("activity"));
  assert.ok(names.slice(names.indexOf("activity") + 1).some((n) => n.startsWith("deps")), "the heads the activity read picks are read in the same run");
});

test("a catch-up cut at the budget after a finished poll is reported as the catch-up, not as a stopped poll", async () => {
  const { syncPass } = await import("../src/mirror.ts");
  const { db } = await scratch();
  await saveSyncState(db, { search_catchup_at: null });
  // Old items only the catch-up's window reaches, on several pages.
  const old = (i: number) => new Date(Date.UTC(2026, 10, 2, 4, 0, 0) + i * 60_000).toISOString().replace(".000Z", "Z");
  const c = searchClient(Array.from({ length: 70 }, (_, i) => node(i % 2 ? "a" : "b", i + 1, "OPEN", old(i))));
  const query = c.query;
  let answered = 0;
  c.query = async (q, v) => { const r = await query(q, v); answered++; return r; };
  // The budget runs out after the main search and the catch-up's first answer.
  await syncPass(db, c, { ...opts, pastBudget: () => answered > 1 }, { reason: async () => "test", chores: [], stuck: [] });
  const run = (await db.get(db.k.selectFrom("sync_runs").select(["mode", "error"])))!;
  assert.equal(run.error, null);
  assert.match(String(run.mode), /catch-up/);
  assert.doesNotMatch(String(run.mode), /^search, stopped/);
  assert.ok((await loadSyncState(db)).polled_at, "the main poll finished");
});

test("a per-repo poll past its budget stops between repos, reads the first one, and records no finished poll", async () => {
  const { db } = await scratch();
  await saveSyncState(db, { org_high_water: null });
  const read: string[] = [];
  const conn = (nodes: unknown[]) => ({ nodes, pageInfo: { hasNextPage: false, endCursor: null } });
  const c = {
    spent: 0, remaining: 4000 as number | null,
    async query(q: string, v: Record<string, unknown>) {
      if (q.includes("repositoryOwner")) {
        const repo = (name: string) => ({ name, visibility: "PUBLIC", defaultBranchRef: { name: "main" }, pullRequests: { totalCount: 0 }, issues: { totalCount: 0 } });
        return { repositoryOwner: { repositories: { nodes: [repo("a"), repo("b")], pageInfo: { hasNextPage: false, endCursor: null } } } };
      }
      if (!read.includes(String(v.name))) read.push(String(v.name));
      const open = (v.states as string[]).includes("OPEN");
      return { repository: { issues: conn(open ? [node(String(v.name), 1, "OPEN", "2026-11-02T10:00:00Z")] : []), pullRequests: conn([]) } };
    },
  };
  const before = (await db.all(db.k.selectFrom("repos").select(["name", "high_water"]).orderBy("name"))).map((r) => ({ ...r }));
  // The budget runs out once the first repo was read.
  const r = await runSync(db, c, { ...opts, pastBudget: () => read.length > 0 }, new Date("2026-11-02T10:05:00Z"));
  assert.equal(r.mode, "per-repo");
  assert.ok(r.stopped);
  assert.deepEqual(read, ["a"], "the first repo was read and the second was not");
  const high = async () => (await db.all(db.k.selectFrom("repos").select(["name", "high_water"]).orderBy("name"))).map((x) => ({ ...x }));
  const after = await high();
  assert.ok(after[0].high_water! > before[0].high_water!, "the repo read kept its own high water");
  assert.deepEqual(after[1], before[1], "the repo not read keeps its high water");
  const state = await loadSyncState(db);
  assert.equal(state.org_high_water, null, "a stopped pass sets no org high water");
  assert.equal(state.polled_at, null, "a stopped pass does not count as a poll");

  // Past its budget from the start, a full re-sync still reads the first repo, and keeps its cursor for the rest.
  read.length = 0;
  const f = await runSync(db, c, { ...opts, full: true, pastBudget: () => true }, new Date("2026-11-02T10:06:00Z"));
  assert.ok(f.stopped);
  assert.deepEqual(read, ["a"]);
  const cursor = await loadSyncState(db);
  assert.equal(cursor.full_sync_cursor, "tracked|a", "the cursor stays after the last repo finished");
  assert.equal(cursor.org_high_water, null);
});

test("a search request that fails with a transient error past the budget is not retried: the poll stops and the chores still run", async () => {
  const { syncPass, Transient } = await import("../src/mirror.ts");
  const { db } = await scratch();
  // More items than a page holds, so the poll needs a second request.
  const all: Indexed[] = Array.from({ length: 70 }, (_, i) => node(i % 2 ? "a" : "b", i + 1, "OPEN", at(i * 5)));
  const c = searchClient(all);
  const query = c.query;
  let calls = 0;
  c.query = async (q, v) => { if (++calls > 1) throw new Transient("502 bad gateway"); return query(q, v); };
  let depsRan = false;
  // The budget runs out while the second request is under way, so its failure is what meets the budget.
  await syncPass(db, c, { ...opts, pastBudget: () => calls > 1 }, {
    reason: async () => "test", chores: [{ name: "deps", run: async () => { depsRan = true; } }], stuck: [],
  });
  assert.equal(calls, 2, "the failed request was not retried, so no backoff ran either");
  assert.ok(depsRan, "the deps chore ran after the stopped poll");
  const run = (await db.get(db.k.selectFrom("sync_runs").select(["ended_at", "mode", "error"])))!;
  assert.ok(run.ended_at, "the run is finished");
  assert.equal(run.error, null, "a stop is no error");
  assert.match(String(run.mode), /stopped/);
  const stored = (await db.all(db.k.selectFrom("items").select("number"))).length;
  assert.ok(stored > 0 && stored < all.length, "the first page is kept, the rest left to the next run");
  assert.equal((await loadSyncState(db)).polled_at, null, "a stopped poll does not count as a poll");
});

test("a per-repo read that fails with a transient error past the budget is a budget stop, not a failed repo", async () => {
  const { Transient } = await import("../src/mirror.ts");
  const { db } = await scratch();
  await saveSyncState(db, { org_high_water: null });
  const conn = (nodes: unknown[], hasNextPage = false) => ({ nodes, pageInfo: { hasNextPage, endCursor: hasNextPage ? "next" : null } });
  let thrown = false;
  let afterThrow = 0;
  const read: string[] = [];
  const c = {
    spent: 0, remaining: 4000 as number | null,
    async query(q: string, v: Record<string, unknown>) {
      if (thrown) afterThrow++;
      if (q.includes("repositoryOwner")) {
        const repo = (name: string) => ({ name, visibility: "PUBLIC", defaultBranchRef: { name: "main" }, pullRequests: { totalCount: 0 }, issues: { totalCount: 0 } });
        return { repositoryOwner: { repositories: { nodes: [repo("a"), repo("b")], pageInfo: { hasNextPage: false, endCursor: null } } } };
      }
      if (!read.includes(String(v.name))) read.push(String(v.name));
      // Repo b answers only the smallest page, and says there is more; the request for the next one fails.
      const b = v.name === "b";
      if (b && v.after) { thrown = true; throw new Transient("502 bad gateway"); }
      if (b && Number(v.first) > 10) throw new Transient("query too heavy");
      const open = (v.states as string[]).includes("OPEN");
      return { repository: { issues: conn(open ? [node(String(v.name), 1, "OPEN", "2026-11-02T10:00:00Z")] : [], b), pullRequests: conn([]) } };
    },
  };
  const high = async () => (await db.all(db.k.selectFrom("repos").select(["name", "high_water"]).orderBy("name"))).map((x) => ({ ...x }));
  const before = await high();
  const r = await runSync(db, c, { ...opts, pastBudget: () => thrown }, new Date("2026-11-02T10:05:00Z"));
  assert.equal(r.mode, "per-repo");
  assert.ok(r.stopped);
  assert.deepEqual(read, ["a", "b"]);
  assert.equal(afterThrow, 0, "no request follows the failed one");
  assert.deepEqual((await high())[1], before[1], "the half-read repo keeps its high water");
  const errors = await db.all(db.k.selectFrom("sync_repo_errors").select("repo").where("repo", "=", "b"));
  assert.equal(errors.length, 0, "the stop is not recorded as a failure of the repo");
  const state = await loadSyncState(db);
  assert.equal(state.org_high_water, null);
  assert.equal(state.polled_at, null);
});

test("a search where every request fails past the budget ends the run with the error, not as a stop", async () => {
  const { syncPass, Transient } = await import("../src/mirror.ts");
  const { db } = await scratch();
  let calls = 0;
  const c = { spent: 0, remaining: 4000 as number | null, async query(): Promise<never> { calls++; throw new Transient("502 bad gateway"); } };
  await assert.rejects(syncPass(db, c, { ...opts, pastBudget: () => calls > 1 }, { reason: async () => "test", chores: [], stuck: [] }), /502/);
  const run = (await db.get(db.k.selectFrom("sync_runs").select("error")))!;
  assert.match(String(run.error), /502/);
});

test("a repo read where every request fails past the budget is recorded as a failed repo, after the page size was halved", async () => {
  const { Transient } = await import("../src/mirror.ts");
  const { db } = await scratch();
  const sizes: number[] = [];
  const c = { spent: 0, remaining: 4000 as number | null, async query(_q: string, v: Record<string, unknown>): Promise<never> { sizes.push(Number(v.first)); throw new Transient("502 bad gateway"); } };
  const r = await runSync(db, c, { ...opts, trackedOnly: true, pastBudget: () => true }, new Date("2026-11-02T10:05:00Z"));
  assert.ok(r.stopped);
  assert.ok(sizes.length > 1 && sizes.at(-1)! < sizes[0], "halving costs no wait, so the budget does not refuse it");
  const errors = await db.all(db.k.selectFrom("sync_repo_errors").select(["repo", "kind"]));
  assert.deepEqual(errors.map((e) => ({ ...e })), [{ repo: "a", kind: "transient" }]);
});

test("no request is sent after a backoff sleep that ran past the budget", async (t) => {
  const { Transient } = await import("../src/mirror.ts");
  const { db } = await scratch();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  // The mirror imports `sleep` by name: the mocked timer reaches it only once the builtin's exports are synced.
  syncBuiltinESMExports();
  t.after(() => { t.mock.timers.reset(); syncBuiltinESMExports(); });
  let calls = 0;
  let slept = false;
  const c = { spent: 0, remaining: 4000 as number | null, async query(): Promise<never> { calls++; throw new Transient("502 bad gateway"); } };
  const run = assert.rejects(runSync(db, c, { ...opts, pastBudget: () => slept }, new Date("2026-11-02T10:05:00Z")), /502/);
  // The second request fails at the smallest page size, so a sleep follows it; the budget runs out during that sleep.
  while (calls < 2) await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  slept = true;
  t.mock.timers.runAll();
  await run;
  assert.equal(calls, 2);
});

test("a per-repo pass stopped at the budget is an error when every repo it read failed, and no error when one read worked", async () => {
  const { syncPass } = await import("../src/mirror.ts");
  const conn = (nodes: unknown[]) => ({ nodes, pageInfo: { hasNextPage: false, endCursor: null } });
  const perRepo = (fail: boolean) => {
    const read: string[] = [];
    const c = {
      spent: 0, remaining: 4000 as number | null, read,
      async query(q: string, v: Record<string, unknown>) {
        if (q.includes("repositoryOwner")) {
          const repo = (name: string) => ({ name, visibility: "PUBLIC", defaultBranchRef: { name: "main" }, pullRequests: { totalCount: 0 }, issues: { totalCount: 0 } });
          return { repositoryOwner: { repositories: { nodes: [repo("a"), repo("b")], pageInfo: { hasNextPage: false, endCursor: null } } } };
        }
        if (!read.includes(String(v.name))) read.push(String(v.name));
        if (fail) throw new Error("boom");
        const open = (v.states as string[]).includes("OPEN");
        return { repository: { issues: conn(open ? [node(String(v.name), 1, "OPEN", "2026-11-02T10:00:00Z")] : []), pullRequests: conn([]) } };
      },
    };
    return c;
  };
  const run = async (db: Db) => (await db.get(db.k.selectFrom("sync_runs").select(["ended_at", "mode", "error"])))!;

  // Every read fails, and the budget stops the pass after the first repo.
  {
    const { db } = await scratch();
    await saveSyncState(db, { org_high_water: null });
    const c = perRepo(true);
    await assert.rejects(syncPass(db, c, { ...opts, pastBudget: () => c.read.length > 0 }, { reason: async () => "test", chores: [], stuck: [] }), /boom/);
    assert.deepEqual(c.read, ["a"], "the budget stopped the pass after the first repo");
    const r = await run(db);
    assert.ok(r.ended_at, "the run is finished");
    assert.match(String(r.error), /boom/, "a pass whose every read failed is an error");
  }

  // The first read works, then the budget stops the pass: a clean stop.
  {
    const { db } = await scratch();
    await saveSyncState(db, { org_high_water: null });
    const c = perRepo(false);
    await syncPass(db, c, { ...opts, pastBudget: () => c.read.length > 0 }, { reason: async () => "test", chores: [], stuck: [] });
    assert.deepEqual(c.read, ["a"]);
    const r = await run(db);
    assert.equal(r.error, null, "a stop is no error");
    assert.match(String(r.mode), /per-repo, stopped at the time budget/);
  }
});

test("sync stores the text hashes the planner compares", async () => {
  const { db } = await scratch();
  const n = { ...node("a", 1), title: "Crash on open", body: "<!-- t -->See [docs](http://x.y) now\n```\ncode\n```" };
  await runSync(db, fakeClient([n]), opts, new Date("2026-11-02T10:05:00Z"));
  const row = (await db.get(db.k.selectFrom("items").select(["embed_hash", "class_hash"]).where("number", "=", 1)))!;
  assert.equal(row.embed_hash, textHash(itemText(n.title, n.body)));
  assert.equal(row.class_hash, inputHash({ repo: "a", number: 1, kind: "issue", title: n.title, body: n.body, lines_changed: null, files_changed: null, author_association: "NONE" }));
  const { pending } = await import("../src/embed/store.ts");
  assert.equal((await pending(db, "m")).length, 1);
  await db.run(db.k.insertInto("item_embeddings").values({ repo: "a", number: 1, model: "m", hash: row.embed_hash!, vec: new Uint8Array([0]), at: "x" }));
  assert.equal((await pending(db, "m")).length, 0);
  assert.equal((await pending(db, "other")).length, 1);
  await db.run(db.k.updateTable("items").set({ embed_hash: null }).where("number", "=", 1)); // legacy row: planning reads the hash from the text and writes nothing
  assert.equal((await pending(db, "m")).length, 0);
  assert.equal((await db.get(db.k.selectFrom("items").select("embed_hash").where("number", "=", 1)))!.embed_hash, null);
  const { fillEmbedHashes } = await import("../src/itemhash.ts");
  assert.equal(await fillEmbedHashes(db), 1); // the embed and dupes jobs fill it
  assert.equal((await db.get(db.k.selectFrom("items").select("embed_hash").where("number", "=", 1)))!.embed_hash, row.embed_hash);
  await db.run(db.k.updateTable("items").set({ body: "new text" }).where("number", "=", 1)); // an edit outside sync clears the hashes
  assert.equal((await pending(db, "m")).length, 1);
});








test("a reconcile keeps what it read before a read that fails, and a re-read item the mirror refuses costs no other", async () => {
  const { db } = await scratch();
  await db.run(db.k.insertInto("items").values([1, 2, 3, 4].map((number) => ({ repo: "a", number, kind: "issue", state: "OPEN", title: "t", created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" }))));
  const reads: number[] = [];
  const run = (read: (n: number) => unknown) => reconcileRepo(db, { spent: 0, remaining: 4000, async query(q: string, v: Record<string, unknown>) {
    if (q.includes("issueOrPullRequest")) { reads.push(v.number as number); return { repository: { issueOrPullRequest: read(v.number as number) } }; }
    return { repository: { items: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } }, issues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } }, pullRequests: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } };
  } }, "a");
  const states = async () => (await db.all(db.k.selectFrom("items").select(["number", "state"]).where("repo", "=", "a").orderBy("number"))).map((r) => r.state);
  await assert.rejects(run((n) => { if (n === 3) throw new Error("boom"); return n === 1 ? null : node("a", n, "CLOSED"); }), /boom/);
  assert.deepEqual(reads, [1, 2, 3]);
  assert.deepEqual(await states(), ["CLOSED", "CLOSED", "OPEN", "OPEN"], "the gone item and the closed one before the failure are stored");
  await assert.rejects(run((n) => ({ ...node("a", n, "CLOSED"), ...(n === 3 && { createdAt: null, updatedAt: null, state: null }) })));
  assert.deepEqual(await states(), ["CLOSED", "CLOSED", "OPEN", "CLOSED"]);
});

test("a deleted item reads as null; a missing repository still fails", async () => {
  const c = new Client(0);
  const answer = (data: unknown) => () => ({ data, errors: [{ type: "NOT_FOUND", message: "Could not resolve to an issue or pull request with the number of 2401." }], text: "", failed: true, stderr: "gh: Could not resolve" });
  (c as unknown as { run: unknown }).run = answer({ rateLimit: { cost: 1, remaining: 4000, resetAt: "2026-11-04T15:00:00Z" }, repository: { issueOrPullRequest: null } });
  assert.equal((await c.query("q", {})).repository.issueOrPullRequest, null);
  (c as unknown as { run: unknown }).run = answer({ repository: null });
  await assert.rejects(c.query("q", {}));
});

test("search results GitHub refuses for lack of access are dropped; other errors still fail", async () => {
  const c = new Client(0);
  const answer = (errors: unknown[]) => () => ({
    data: { rateLimit: { cost: 1, remaining: 4000, resetAt: "2026-11-09T15:00:00Z" }, search: { nodes: [{ number: 1 }, null], pageInfo: { hasNextPage: false } } },
    errors, text: "", failed: true, stderr: "gh: Resource not accessible by integration",
  });
  (c as unknown as { run: unknown }).run = answer([{ type: "FORBIDDEN", path: ["search", "nodes", 1], message: "Resource not accessible by integration" }]);
  assert.deepEqual((await c.query("q", {})).search.nodes, [{ number: 1 }, null]);
  (c as unknown as { run: unknown }).run = answer([{ type: "FORBIDDEN", path: ["search", "nodes", 0, "author"], message: "Resource not accessible by integration" }]);
  assert.deepEqual((await c.query("q", {})).search.nodes, [null, null]);
  (c as unknown as { run: unknown }).run = answer([{ type: "FORBIDDEN", path: ["rateLimit"], message: "Resource not accessible by integration" }]);
  await assert.rejects(c.query("q", {}));
});

// ---- mergeable keeps its known value at one head ----
import { tmpdir } from "node:os";
import { saveChecks, type PrChecks } from "../src/github/pr-checks.ts";
import { connectDb, type Db } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";

test("saveChecks keeps a known mergeable at the same head and replaces it at a new head", async () => {
  const db = await connectDb(join(mkdtempSync(join(tmpdir(), "mergeable-")), "t.db"));
  const save = async (head: string, mergeable: string) => await saveChecks(db, [{ repo: "app", number: 7, head_oid: head, state: "OPEN", is_draft: false, overall: "success", checks: [], mergeable, maintainer_can_modify: true }]);
  const stored = async () => (await db.get(db.k.selectFrom("pr_checks").select("mergeable").where("repo", "=", "app").where("number", "=", 7)))!.mergeable;
  await save("h1", "CONFLICTING");
  await save("h1", "UNKNOWN");
  assert.equal(await stored(), "CONFLICTING");
  await save("h1", "MERGEABLE");
  assert.equal(await stored(), "MERGEABLE");
  await save("h2", "UNKNOWN");
  assert.equal(await stored(), "UNKNOWN");
});

test("saveChecks of many PRs records waiting runs, and a failing query still stores the rows read before it", async () => {
  const db = await connectDb(join(mkdtempSync(join(tmpdir(), "checks-many-")), "t.db"));
  await putRepos(db, { name: "app" });
  const at = "2026-11-01T00:00:00Z";
  const prs = Array.from({ length: 30 }, (_, i) => i + 1);
  for (const n of prs) await db.run(db.k.insertInto("items").values({ repo: "app", number: n, kind: "pr", state: n === 30 ? "CLOSED" : "OPEN", title: "t", author: "a", head_oid: `h${n}`, created_at: at, updated_at: at }));
  const row = (n: number): PrChecks => ({
    repo: "app", number: n, head_oid: `h${n}`, state: "OPEN", is_draft: false, overall: n === 5 ? "failure" : "success", checks: [{ name: "gate", state: n === 5 ? "failure" : "success" }],
    mergeable: n === 3 ? "UNKNOWN" : "MERGEABLE", maintainer_can_modify: true,
    suites: n === 2 ? [{ id: 77, name: "ci", event: "pull_request", status: "COMPLETED", conclusion: "ACTION_REQUIRED" }] : [],
  });
  for (let i = 0; i < 2; i++) await saveChecks(db, prs.slice(0, 29).map(row));
  assert.equal((await db.all(db.k.selectFrom("pr_checks").select("number").where("repo", "=", "app"))).length, 29);
  const runs = await db.all(db.k.selectFrom("ci_run_approvals").select(["number", "runs"]));
  assert.deepEqual(runs.map((r) => [r.number, (JSON.parse(r.runs) as { id: number }[]).map((x) => x.id)]), [[2, [77]]], "only the PR with a run held for approval gets a row");
  // A failing query still stores the rows the earlier queries read.
  const { refreshChecks, CHECKS_PER_QUERY } = await import("../src/github/pr-checks.ts");
  let queries = 0;
  const failing = { query: async (q: string) => {
    if (queries++) throw new Error("GitHub is down");
    const nums = [...q.matchAll(/pullRequest\(number: (\d+)\)/g)].map((m) => Number(m[1]));
    return { repository: Object.fromEntries(nums.map((n) => [`pr${n}`, { number: n, state: "OPEN", isDraft: false, headRefOid: "new", mergeable: "MERGEABLE", maintainerCanModify: true }])) };
  } };
  const many = Array.from({ length: CHECKS_PER_QUERY + 1 }, (_, i) => 101 + i);
  await assert.rejects(refreshChecks(db, failing as never, "app", many), /GitHub is down/);
  assert.equal((await db.all(db.k.selectFrom("pr_checks").select("number").where("head_oid", "=", "new"))).length, CHECKS_PER_QUERY);
});

test("the open-PR references follow an edit of the PR's text, from sync and from any other writer", async () => {
  const { writeItemNode } = await import("../src/mirror.ts");
  const { issuesWithOpenPr } = await import("../src/core/open-prs.ts");
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "refs-")), "m.db"));
  await putRepos(db, { name: "a" });
  const pr = (body: string) => ({
    __typename: "PullRequest", repository: { name: "a", owner: { login: "storytold" } }, number: 7, title: "Change", body, url: "https://github.com/storytold/a/pull/7",
    author: { __typename: "User", login: "x", databaseId: 1 }, authorAssociation: "NONE", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-11-02T10:00:00Z", closedAt: null, state: "OPEN",
    labels: { nodes: [] }, assignees: { nodes: [] }, commentCount: { totalCount: 0 }, comments: { nodes: [] }, reviews: { nodes: [] },
    isDraft: false, mergedAt: null, mergedBy: null, additions: 1, deletions: 0, changedFiles: 1, headRefName: "b", headRefOid: "h1", headRepository: { nameWithOwner: "storytold/a" },
    baseRefName: "main", closingIssuesReferences: { nodes: [] }, maintainerCanModify: true, mergeable: "MERGEABLE", reviewDecision: null, commits: { nodes: [] },
  });
  await writeItemNode(db, "a", pr("Fixes #5"));
  assert.deepEqual((await issuesWithOpenPr(db, "a")).get(5), { number: 7, closes: true });
  await writeItemNode(db, "a", pr("Unrelated to #5 after all"));
  assert.deepEqual((await issuesWithOpenPr(db, "a")).get(5), { number: 7, closes: false });
  await writeItemNode(db, "a", pr("No references"));
  assert.equal((await issuesWithOpenPr(db, "a")).has(5), false);
  // Stored by sync, so the next edit must clear it.
  assert.notEqual((await db.get(db.k.selectFrom("items").select("text_refs").where("repo", "=", "a").where("number", "=", 7)))!.text_refs, null);
  await db.run(db.k.updateTable("items").set({ body: "Closes #6" }).where("repo", "=", "a").where("number", "=", 7));
  assert.deepEqual((await issuesWithOpenPr(db, "a")).get(6), { number: 7, closes: true });
});

test("the sync stores each writer's latest opinion of a PR; a cut-short list or an older read leaves the newer reading", async () => {
  const { writeItemNode } = await import("../src/mirror.ts");
  const { loadGates } = await import("../src/data/mirror/index.ts");
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "opinions-")), "m.db"));
  await putRepos(db, { name: "a" });
  const pr = (opinions: { login: string; state: string }[], totalCount = opinions.length) => ({
    __typename: "PullRequest", repository: { name: "a", owner: { login: "storytold" } }, number: 7, title: "Change", body: "", url: "https://github.com/storytold/a/pull/7",
    author: { __typename: "User", login: "x", databaseId: 1 }, authorAssociation: "NONE", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-11-02T10:00:00Z", closedAt: null, state: "OPEN",
    labels: { nodes: [] }, assignees: { nodes: [] }, commentCount: { totalCount: 0 }, comments: { nodes: [] }, reviews: { nodes: [] },
    isDraft: false, mergedAt: null, mergedBy: null, additions: 1, deletions: 0, changedFiles: 1, headRefName: "b", headRefOid: "h1", headRepository: { nameWithOwner: "storytold/a" },
    baseRefName: "main", closingIssuesReferences: { nodes: [] }, maintainerCanModify: true, mergeable: "MERGEABLE", reviewDecision: null, commits: { nodes: [] },
    latestOpinionatedReviews: { totalCount, nodes: opinions.map((o) => ({ id: `R-${o.login}`, author: { login: o.login }, authorAssociation: "MEMBER", createdAt: "2026-11-02T09:00:00Z", submittedAt: "2026-11-02T09:30:00Z", state: o.state })) },
  });
  const held = async () => (await loadGates(db, [{ repo: "a", number: 7 }])).get("a#7")?.by_login;
  await writeItemNode(db, "a", pr([{ login: "dana", state: "CHANGES_REQUESTED" }]), new Date("2026-11-02T10:01:00Z"));
  assert.equal(await held(), "dana");
  await writeItemNode(db, "a", pr([{ login: "dana", state: "APPROVED" }], 30), new Date("2026-11-02T10:02:00Z"));
  assert.equal(await held(), "dana", "a list GitHub cut short is not stored");
  await writeItemNode(db, "a", pr([{ login: "dana", state: "APPROVED" }]), new Date("2026-11-02T10:00:00Z"));
  assert.equal(await held(), "dana", "a read older than the stored one is not stored");
  await writeItemNode(db, "a", pr([]), new Date("2026-11-02T10:03:00Z"));
  assert.equal(await held(), "", "a dismissed review leaves the list");
});

test("a PR whose writer opinions did not fit the page is read once on its own, and that reading clears a stale hold", async () => {
  const { writeItemNode } = await import("../src/mirror.ts");
  const { loadGates } = await import("../src/data/mirror/index.ts");
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "opinions-")), "m.db"));
  await putRepos(db, { name: "a" });
  const opinion = (login: string, state: string) => ({ id: `R-${login}`, author: { login }, authorAssociation: "MEMBER", createdAt: "2026-11-02T09:00:00Z", submittedAt: "2026-11-02T09:30:00Z", state });
  const pr = (nodes: unknown[], totalCount: number) => ({
    __typename: "PullRequest", repository: { name: "a", owner: { login: "storytold" } }, number: 7, title: "Change", body: "", url: "https://github.com/storytold/a/pull/7",
    author: { __typename: "User", login: "x", databaseId: 1 }, authorAssociation: "NONE", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-11-02T10:00:00Z", closedAt: null, state: "OPEN",
    labels: { nodes: [] }, assignees: { nodes: [] }, commentCount: { totalCount: 0 }, comments: { nodes: [] }, reviews: { nodes: [] },
    isDraft: false, mergedAt: null, mergedBy: null, additions: 1, deletions: 0, changedFiles: 1, headRefName: "b", headRefOid: "h1", headRepository: { nameWithOwner: "storytold/a" },
    baseRefName: "main", closingIssuesReferences: { nodes: [] }, maintainerCanModify: true, mergeable: "MERGEABLE", reviewDecision: null, commits: { nodes: [] },
    latestOpinionatedReviews: { totalCount, nodes },
  });
  const held = async () => (await loadGates(db, [{ repo: "a", number: 7 }])).get("a#7")?.by_login;
  await writeItemNode(db, "a", pr([opinion("dana", "CHANGES_REQUESTED")], 1), new Date("2026-11-02T10:01:00Z"));
  assert.equal(await held(), "dana");
  const none = { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
  let targeted = 0, fail = false;
  const client = { spent: 0, remaining: 4000, async query(q: string) {
    if (q.includes("pullRequest(number")) {
      targeted++;
      if (fail) throw new Error("GitHub did not answer");
      return { repository: { pullRequest: { latestOpinionatedReviews: { totalCount: 30, nodes: [opinion("dana", "APPROVED")] } } } };
    }
    // The page carries 1 of 30 opinions.
    return { repository: { items: none, issues: none, pullRequests: { ...none, nodes: [pr([opinion("lee", "COMMENTED")], 30)] } } };
  } };
  fail = true;
  await reconcileRepo(db, client, "a");
  assert.equal(await held(), "dana", "a failed targeted read keeps the stored reading");
  assert.equal(Number((await loadGates(db, [{ repo: "a", number: 7 }])).get("a#7")?.failures), 1, "and counts as a failed read");
  fail = false;
  await reconcileRepo(db, client, "a");
  assert.equal(targeted, 2);
  assert.equal(await held(), "", "the complete reading clears the hold");
});

test("a page of 20 changed PRs is stored in a few statements, the item core hears each change once, and the links it moved are found again even after a stop", async () => {
  const { writeItemNodes } = await import("../src/mirror.ts");
  const { saveSettings, SETTINGS } = await import("../src/data/control/index.ts");
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "page-")), "m.db"));
  await putRepos(db, { name: "a" });
  await saveSettings(db, [{ key: SETTINGS.coreV2.name, value: "1" }], "test");
  const comment = (n: number, i: number) => ({ id: `C${n}-${i}`, author: { login: "dana" }, authorAssociation: "MEMBER", createdAt: "2026-11-02T09:00:00Z", body: `Note ${i}.`, url: `https://github.com/storytold/a/pull/${n}#c${i}` });
  const pr = (n: number, comments: number, updatedAt: string, head = "h1") => ({
    __typename: "PullRequest", repository: { name: "a", owner: { login: "storytold" } }, number: n, title: `Change ${n}`, body: "", url: `https://github.com/storytold/a/pull/${n}`,
    author: { __typename: "User", login: "x", databaseId: 1 }, authorAssociation: "NONE", createdAt: "2026-01-01T00:00:00Z", updatedAt, closedAt: null, state: "OPEN",
    labels: { nodes: [] }, assignees: { nodes: [] }, commentCount: { totalCount: comments }, comments: { nodes: Array.from({ length: comments }, (_, i) => comment(n, i)) }, reviews: { nodes: [] },
    isDraft: false, mergedAt: null, mergedBy: null, additions: 1, deletions: 0, changedFiles: 1, headRefName: `b${n}`, headRefOid: head, headRepository: { nameWithOwner: "storytold/a" },
    baseRefName: "main", closingIssuesReferences: { nodes: [] }, maintainerCanModify: true, mergeable: "MERGEABLE", reviewDecision: null, commits: { nodes: [] },
    latestOpinionatedReviews: { totalCount: 0, nodes: [] },
  });
  const page = (comments: number, at: string, head?: string) => Array.from({ length: 20 }, (_, i) => ({ repo: "a", n: pr(i + 1, comments, at, head), readAt: new Date(at) }));
  const rows = (site: string, stats: { sites: Map<string, { rows: number }> }) => [...stats.sites].filter(([k]) => k.includes(site)).reduce((n, [, x]) => n + x.rows, 0);
  const requests = async () => Number((await db.get(db.k.selectFrom("relink_requests").select((eb) => eb.fn.countAll().as("n"))))!.n);
  /**
   * Writes a page; returns its statements, the events it stored for the item core (inbox rows) and the relink requests it stored,
   * once the core applied them.
   */
  const write = async (comments: number, at: string, head?: string) => {
    const { stats } = await db.meter(() => writeItemNodes(db, page(comments, at, head), { background: true }));
    await db.settled();
    return { statements: stats.statements, events: rows("inbox.ts", stats), relinks: rows("addRelinkRequests", stats) };
  };
  await write(3, "2026-11-02T10:00:00Z");
  // Each PR gains one comment.
  const changed = await write(4, "2026-11-02T10:05:00Z");
  assert.ok(changed.statements <= 15, `a page of 20 changed PRs: ${changed.statements} statements`);
  assert.equal(changed.events, 20, "one event per changed PR");
  assert.equal(Number((await db.get(db.k.selectFrom("item_event_inbox").select((eb) => eb.fn.countAll().as("n"))))!.n), 0, "the core applied them");
  // The same items read again (a poll after the webhook's re-read): nothing to hear twice.
  assert.equal((await write(4, "2026-11-02T10:06:00Z")).events, 0);
  // New heads may be pinned by other PRs: the write stores a relink request for each, done once it committed.
  const moved = await write(4, "2026-11-02T10:07:00Z", "h2");
  assert.ok(moved.statements <= 15, `a page of 20 new heads: ${moved.statements} statements`);
  assert.equal(moved.relinks, 20, "one request per PR, with the write");
  assert.equal(await requests(), 0, "the requests are done after the commit");

  // A request a stopped process left (stored with its write, never relinked): the relinks chore finds the links.
  const { addRelinkRequests, loadLinks } = await import("../src/data/deps/index.ts");
  const { drainRelinkRequests } = await import("../src/deps/links.ts");
  await db.run(db.k.insertInto("tracked_repos").values({ name: "a", added_by: "t", added_at: "x", pipeline: 1 }));
  for (const [number, body] of [[30, "Depends on #31"], [31, ""]] as const) {
    await db.run(db.k.insertInto("items").values({ repo: "a", number, kind: "pr", state: "OPEN", title: `PR ${number}`, body, author: "x", head_oid: "c".repeat(40), head_ref: `b${number}`, base_ref: "main", created_at: "2026-11-02T10:00:00Z", updated_at: "2026-11-02T10:00:00Z" }));
  }
  const stopped = "2026-11-02T10:08:00Z";
  await db.write(() => addRelinkRequests(db, [{ repo: "a", number: 30, kinds: "relinked", head: null, why: null, at: stopped }]));
  assert.equal(await drainRelinkRequests(db, Date.parse(stopped) + 1_000), 0, "a request a live write may still be doing is left to it");
  assert.equal(await drainRelinkRequests(db, Date.parse(stopped) + 10 * 60_000), 1);
  assert.deepEqual((await loadLinks(db, [{ repo: "a", number: 30 }])).from.get("a#30")?.map((l) => `${l.on.repo}#${l.on.number}`), ["a#31"]);
  assert.equal(await requests(), 0);
});

test("a search page moves the mark although index lag puts neighbours slightly out of order, but not when the sort is not applied", () => {
  const o = { to: "2026-06-01T12:00:00Z", done: false, sliceNewest: null, settledBefore: "2026-06-01T11:00:00Z", prev: null };
  const lagged = pageMark(page("2026-06-01T10:00:00Z", "2026-06-01T10:05:00Z", "2026-06-01T10:02:00Z"), o);
  assert.ok(lagged && lagged <= "2026-06-01T10:05:00Z" && lagged > "2026-06-01T09:00:00Z");
  assert.equal(pageMark(page("2026-06-01T10:50:00Z", "2026-06-01T08:00:00Z"), o), null);
});

test("a search page that descends overall moves no mark even within the index lag", () => {
  const o = { to: "2026-06-01T12:00:00Z", done: false, sliceNewest: null, settledBefore: "2026-06-01T11:00:00Z", prev: null };
  assert.equal(pageMark(page("2026-06-01T10:08:00Z", "2026-06-01T10:04:00Z", "2026-06-01T10:00:00Z"), o), null);
});

test("a client that does not wait fails below its reserve without sleeping, with an error that reads as a rate limit", async () => {
  const c = new Client(1000, {}, { waits: false });
  c.remaining = 999;
  c.resetAt = new Date(Date.now() + 3_600_000);
  let ran = 0;
  (c as unknown as { run: unknown }).run = () => { ran++; return { data: { rateLimit: { cost: 1, remaining: 4000, resetAt: "2026-11-04T15:00:00Z" } }, errors: [], text: "", failed: false, stderr: "" }; };
  const e = await c.query("query { viewer { login } }", {}).then(() => null, (x: unknown) => x);
  assert.ok(e instanceof Transient, `a Transient, not ${String(e)}`);
  assert.ok(rateLimited(e.message), `the outbox reads it as a rate limit: ${e.message}`);
  assert.equal(ran, 0, "no request went out");
});

test("a client that does not wait goes on once its reset has passed, instead of staying refused", async () => {
  const c = new Client(1000, {}, { waits: false });
  c.remaining = 500;
  c.resetAt = new Date(Date.now() - 60_000);
  let ran = 0;
  (c as unknown as { run: unknown }).run = () => { ran++; return { data: { rateLimit: { cost: 1, remaining: 4000, resetAt: "2026-11-04T15:00:00Z" } }, errors: [], text: "", failed: false, stderr: "" }; };
  await c.query("query { viewer { login } }", {});
  await c.query("query { viewer { login } }", {});
  assert.equal(ran, 2, "both reads went out");
  assert.equal(c.remaining, 4000);
});

test("a secondary limit on a client that does not wait reads as the limit the write pacer pauses a key for", async () => {
  const c = new Client(1000, {}, { waits: false });
  (c as unknown as { run: unknown }).run = () => ({ data: undefined, errors: [], text: "you have exceeded a secondary rate limit", failed: true, stderr: "" });
  const e = await c.query("mutation { x }", {}).then(() => null, (x: unknown) => x);
  assert.ok(e instanceof Transient);
  assert.ok(SECONDARY_LIMIT.test(e.message) && rateLimited(e.message), e.message);
});
