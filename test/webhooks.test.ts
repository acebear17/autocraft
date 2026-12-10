import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { generateKeyPairSync } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { redeliverWebhook } from "../src/github/write.ts";
import { safeEqual } from "../src/dash/server/crypto.ts";
import { checkDeliveries, parseDeliveries, type Delivery, type DeliveryPage } from "../src/github/deliveries.ts";
import { DRAIN_BATCH, drainSyncRequests, drainSyncRequestsCounted, handleDelivery, resetDeliveryNote, signatureOf } from "../src/github/webhooks.ts";
import { CI_WAIT_CAP_MS, loadSyncState, queueSyncRequests, saveSyncState } from "../src/data/mirror/index.ts";
import { saveSettings, SETTINGS, writeSetting } from "../src/data/control/index.ts";
import { pollReason, queueNewItems, syncBySearch, writeItemNode } from "../src/mirror.ts";
import { setHomeOwner } from "../src/repos.ts";
import type { AppSecrets } from "../src/dash/server/config.ts";
import { validating } from "./gql.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";
import { loadMergeLanes } from "../src/data/merge/index.ts";

const SECRET = "hook-secret";
async function scratch() {
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "hook-")), "m.db"));
  await db.run(db.k.deleteFrom("tracked_repos"));
  await db.run(db.k.insertInto("tracked_repos").values({ name: "a", added_by: "t", added_at: "x", pipeline: 1 }));
  await putRepos(db, { name: "a" });
  return db;
}
const deliver = async (db: Awaited<ReturnType<typeof scratch>>, event: string, payload: unknown, sign = true) => {
  const raw = Buffer.from(JSON.stringify(payload));
  return await handleDelivery(db, SECRET, { event, ...(sign ? { signature: signatureOf(SECRET, raw) } : {}) }, raw, safeEqual);
};
const queued = async (db: Awaited<ReturnType<typeof scratch>>) => (await db.all(db.k.selectFrom("sync_requests").select(["repo", "number"]).orderBy("number"))).map((r) => ({ ...r }));

test("a signed delivery queues one row per item, a bad or missing signature and an untracked repo queue nothing", async () => {
  const db = await scratch();
  const body = (n: number, full = "storytold/a") => ({ repository: { full_name: full, name: full.split("/")[1] }, issue: { number: n } });
  assert.equal((await deliver(db, "issues", body(7))).status, 202);
  assert.equal((await deliver(db, "issue_comment", body(7))).status, 202);
  assert.equal((await deliver(db, "issues", body(8))).status, 202);
  assert.deepEqual(await queued(db), [{ repo: "a", number: 7 }, { repo: "a", number: 8 }], "a burst collapses to one row per item");
  assert.equal((await deliver(db, "issues", body(9), false)).status, 401);
  const raw = Buffer.from(JSON.stringify(body(9)));
  assert.equal((await handleDelivery(db, SECRET, { event: "issues", signature: signatureOf("other", raw) }, raw, safeEqual)).status, 401);
  assert.equal((await handleDelivery(db, null, { event: "issues", signature: signatureOf("", raw) }, raw, safeEqual)).status, 401, "no secret set: refused");
  assert.equal((await deliver(db, "issues", body(10, "storytold/zzz"))).status, 202);
  assert.equal((await deliver(db, "issues", body(11, "someoneelse/a"))).status, 202);
  assert.equal((await deliver(db, "ping", {})).status, 200);
  const suite = (action: string, prs: unknown[], sha = "s1") => ({ action, repository: { full_name: "storytold/a", name: "a", id: 1 }, check_suite: { head_sha: sha, pull_requests: prs } });
  assert.equal((await deliver(db, "check_suite", suite("requested", [{ number: 13, base: { repo: { id: 1 } } }]))).status, 202);
  assert.equal((await deliver(db, "check_suite", suite("completed", [{ number: 12, base: { repo: { id: 1 } } }, { number: 99, base: { repo: { id: 2 } } }]))).status, 202);
  await db.run(db.k.insertInto("items").values({ repo: "a", number: 14, kind: "pr", state: "OPEN", head_oid: "fork-sha" }));
  assert.equal((await deliver(db, "check_suite", suite("completed", [], "fork-sha"))).status, 202);
  assert.deepEqual(await queued(db), [{ repo: "a", number: 7 }, { repo: "a", number: 8 }, { repo: "a", number: 12 }, { repo: "a", number: 14 }]);
});

test("the drain re-reads a queued item, sets synced_at and clears the request", async () => {
  const db = await scratch();
  await deliver(db, "issues", { repository: { full_name: "storytold/a", name: "a" }, issue: { number: 5 } });
  const node = {
    __typename: "Issue", repository: { name: "a", owner: { login: "storytold" } }, number: 5, title: "t", body: "", url: "u", author: { login: "x" },
    authorAssociation: "NONE", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-11-02T10:00:00Z", closedAt: null, state: "OPEN",
    labels: { nodes: [] }, assignees: { nodes: [] }, commentCount: { totalCount: 0 }, stateReason: null, comments: { nodes: [] },
  };
  const calls: Record<string, unknown>[] = [];
  const c = validating({ spent: 0, remaining: 4000 as number | null, async query(_q: string, v: Record<string, unknown>) { calls.push(v); return { repository: { issueOrPullRequest: node } }; } });
  assert.equal(await drainSyncRequests(db, c), 1);
  assert.deepEqual(calls, [{ owner: "storytold", name: "a", number: 5 }]);
  const row = (await db.get(db.k.selectFrom("items as i").select((eb) => ["i.title",
    eb.selectFrom("item_reads as r").select("r.synced_at").whereRef("r.repo", "=", "i.repo").whereRef("r.number", "=", "i.number").as("synced_at")])
    .where("i.repo", "=", "a").where("i.number", "=", 5)))!;
  assert.equal(row.title, "t");
  assert.match(row.synced_at!, /^\d{4}-\d\d-\d\dT/);
  assert.deepEqual(await queued(db), []);
});

test("when the drain returns, the item core has created the row of a new item it read, so a command on it is not refused as unknown", async () => {
  const db = await scratch();
  await saveSettings(db, [{ key: SETTINGS.coreV2.name, value: "1" }], "test");
  await deliver(db, "issues", { repository: { full_name: "storytold/a", name: "a" }, issue: { number: 5 } });
  const node = {
    __typename: "Issue", repository: { name: "a", owner: { login: "storytold" } }, number: 5, title: "t", body: "", url: "u", author: { login: "x" },
    authorAssociation: "NONE", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-11-02T10:00:00Z", closedAt: null, state: "OPEN",
    labels: { nodes: [] }, assignees: { nodes: [] }, commentCount: { totalCount: 0 }, stateReason: null, comments: { nodes: [] },
  };
  const c = validating({ spent: 0, remaining: 4000 as number | null, async query() { return { repository: { issueOrPullRequest: node } }; } });
  assert.equal(await drainSyncRequests(db, c), 1);
  const core = await db.get(db.k.selectFrom("item_state").select("number").where("repo", "=", "a").where("number", "=", 5));
  assert.ok(core, "the core's row exists without waiting for the background application");
});

test("synced_at is when the re-read was sent, not when its answer was written", async () => {
  const db = await scratch();
  await deliver(db, "issues", { repository: { full_name: "storytold/a", name: "a" }, issue: { number: 5 } });
  const node = {
    __typename: "Issue", repository: { name: "a", owner: { login: "storytold" } }, number: 5, title: "t", body: "", url: "u", author: { login: "x" },
    authorAssociation: "NONE", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-11-02T10:00:00Z", closedAt: null, state: "OPEN",
    labels: { nodes: [] }, assignees: { nodes: [] }, commentCount: { totalCount: 0 }, stateReason: null, comments: { nodes: [] },
  };
  let sent = 0;
  // GitHub takes more than a second to answer: a comment made meanwhile is newer than this read.
  const c = { spent: 0, remaining: 4000 as number | null, async query() { sent = Date.now(); await new Promise((r) => setTimeout(r, 1100)); return { repository: { issueOrPullRequest: node } }; } };
  assert.equal(await drainSyncRequests(db, c), 1);
  const at = (await db.get(db.k.selectFrom("item_reads").select("synced_at").where("repo", "=", "a").where("number", "=", 5)))!.synced_at;
  assert.ok(Date.parse(at) <= sent, `${at} is not after the request went out`);
});

test("a read that started before the stored one does not replace it: the item and its read time stay the newer read's", async () => {
  const db = await scratch();
  const node = (title: string) => ({
    __typename: "Issue", repository: { name: "a", owner: { login: "storytold" } }, number: 6, title, body: "", url: "u", author: { login: "x" },
    authorAssociation: "NONE", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-11-02T10:00:00Z", closedAt: null, state: "OPEN",
    labels: { nodes: [] }, assignees: { nodes: [] }, commentCount: { totalCount: 0 }, stateReason: null, comments: { nodes: [] },
  });
  const row = async () => (await db.get(db.k.selectFrom("items as i").innerJoin("item_reads as r", (j) => j.onRef("r.repo", "=", "i.repo").onRef("r.number", "=", "i.number"))
    .select(["i.title", "r.synced_at"]).where("i.repo", "=", "a").where("i.number", "=", 6)))!;
  assert.ok(await writeItemNode(db, "a", node("new"), new Date("2026-11-20T12:00:10Z")));
  // A reconcile that started earlier writes its answer afterwards.
  await writeItemNode(db, "a", node("old"), new Date("2026-11-20T12:00:05Z"));
  assert.deepEqual({ ...await row() }, { title: "new", synced_at: "2026-11-20T12:00:10Z" });
  await writeItemNode(db, "a", node("newer"), new Date("2026-11-20T12:00:20Z"));
  assert.deepEqual({ ...await row() }, { title: "newer", synced_at: "2026-11-20T12:00:20Z" });
});

test("a request that fails for a reason other than a transient one is dropped so the queue moves on", async () => {
  const db = await scratch();
  for (const n of [1, 2]) await deliver(db, "issues", { repository: { full_name: "storytold/a", name: "a" }, issue: { number: n } });
  let calls = 0;
  const c = { spent: 0, remaining: 4000 as number | null, async query() { if (calls++ === 0) throw new Error("graphql error"); return { repository: { issueOrPullRequest: null } }; } };
  await drainSyncRequests(db, c);
  assert.equal(calls, 2);
  assert.deepEqual(await queued(db), []);
});

test("a batch started just above the reserve sends no read below it: the rest stay queued and the drain does not wait", async () => {
  const db = await scratch();
  await queueSyncRequests(db, Array.from({ length: 20 }, (_, i) => ({ repo: "a", number: i + 1, event: "issues", requestedAt: ago(100 - i) })));
  const reserve = 1000;
  const sentAt: number[] = [];
  // Each read costs a point, as the real client's figure shows after the answer; a read below the reserve would sleep until the reset.
  const c = { spent: 0, remaining: 1003 as number | null, async query() { sentAt.push(c.remaining!); await new Promise((r) => setTimeout(r, 5)); c.remaining!--; return { repository: { issueOrPullRequest: null } }; } };
  await drainSyncRequests(db, c, { reserve });
  assert.ok(sentAt.every((x) => x >= reserve), `reads were sent at ${sentAt.join(", ")}`);
  assert.ok((await queued(db)).length > 0, "the unsent requests stay queued");
});

/** An open issue as GitHub's item query returns it. */
const issue = (number: number) => ({
  __typename: "Issue", repository: { name: "a", owner: { login: "storytold" } }, number, title: "t", body: "", url: "u", author: { login: "x" },
  authorAssociation: "NONE", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-11-02T10:00:00Z", closedAt: null, state: "OPEN",
  labels: { nodes: [] }, assignees: { nodes: [] }, commentCount: { totalCount: 0 }, stateReason: null, comments: { nodes: [] },
});
/** Seconds before now, as the queue stores times. */
const ago = (s: number): string => new Date(Date.now() - s * 1000).toISOString().replace(/\.\d+Z$/, "Z");
/** A querier that records the item numbers it reads; GitHub gives no copy, so each request is just dropped. */
const reader = (onQuery?: (n: number) => Promise<void>) => {
  const read: number[] = [];
  return { read, c: { spent: 0, remaining: 4000 as number | null, async query(_q: string, v: Record<string, unknown>) { read.push(Number(v.number)); await onQuery?.(Number(v.number)); return { repository: { issueOrPullRequest: null } }; } } };
};

test("a new issue and a comment are read before older CI rows", async () => {
  const db = await scratch();
  await queueSyncRequests(db, [{ repo: "a", number: 1, event: "check_suite", requestedAt: ago(60) }, { repo: "a", number: 2, event: "status", requestedAt: ago(50) }]);
  await queueSyncRequests(db, [{ repo: "a", number: 3, event: "issues", requestedAt: ago(5) }, { repo: "a", number: 4, event: "issue_comment", requestedAt: ago(4) }], { replace: true });
  const r = reader();
  assert.equal(await drainSyncRequests(db, r.c, { limit: 2 }), 0);
  assert.deepEqual(r.read, [3, 4]);
  assert.deepEqual((await queued(db)).map((x) => x.number), [1, 2]);
});

test("a drain that took its rows says so though it wrote fewer items, and one that stopped early does not", async () => {
  const db = await scratch();
  await queueSyncRequests(db, [3, 4, 5].map((n) => ({ repo: "a", number: n, event: "issues", requestedAt: ago(5) })));
  // The reader finds no item for these requests: taken, not written.
  const r = reader();
  const full = await drainSyncRequestsCounted(db, r.c, { limit: 2 });
  assert.ok(full.done < full.taken && full.full, `took ${full.taken} rows and wrote ${full.done}`);
  const rest = await drainSyncRequestsCounted(db, r.c, { limit: 2 });
  assert.ok(!rest.full && rest.taken < 2, "one row left: not a full drain");
});

test("a request queued while the drain runs is read in the same drain, before older CI rows not yet taken", async () => {
  const db = await scratch();
  const ci = Array.from({ length: DRAIN_BATCH + 2 }, (_, i) => i + 1);
  await queueSyncRequests(db, ci.map((n) => ({ repo: "a", number: n, event: "check_suite", requestedAt: ago(100 - n) })));
  const r = reader(async (n) => { if (n === 1) await queueSyncRequests(db, [{ repo: "a", number: 99, event: "issues", requestedAt: ago(0) }], { replace: true }); });
  await drainSyncRequests(db, r.c, { limit: 100 });
  assert.deepEqual(r.read, [...ci.slice(0, DRAIN_BATCH), 99, ...ci.slice(DRAIN_BATCH)]);
  assert.deepEqual(await queued(db), []);
});

test("a new item is read first, though its delivery was lost and older requests and later deliveries wait", async () => {
  const db = await scratch();
  // Mirrored items with person requests queued before it, as a burst of label changes queues them.
  for (const n of [1, 2, 3]) await db.run(db.k.insertInto("items").values({ repo: "a", number: n, kind: "pr", state: "OPEN", updated_at: ago(600) }));
  await queueSyncRequests(db, [1, 2, 3].map((n) => ({ repo: "a", number: n, event: "pull_request", requestedAt: ago(300 + n) })), { replace: true });
  const read: number[] = [];
  const c = validating({ spent: 0, remaining: 4000 as number | null, async query(q: string, v: Record<string, unknown>) {
    // The newest items of each repo: #12 has no delivery and no request, #3 is mirrored.
    if (/repositoryOwner/.test(q)) return { repositoryOwner: { r0: { issues: { nodes: [{ number: 12 }, { number: 3 }] }, pullRequests: { nodes: [{ number: 2 }] } } } };
    read.push(Number(v.number));
    return { repository: { issueOrPullRequest: Number(v.number) === 12 ? issue(12) : null } };
  } });
  assert.deepEqual(await queueNewItems(db, c), ["a#12"]);
  assert.deepEqual(await queueNewItems(db, c), [], "queued once");
  // A later delivery for a queued mirrored item keeps its place; the new item still goes first.
  await queueSyncRequests(db, [{ repo: "a", number: 3, event: "issue_comment", requestedAt: ago(0) }], { replace: true });
  assert.equal(await drainSyncRequests(db, c, { limit: 2 }), 1);
  assert.deepEqual(read, [12, 3]);
  assert.ok(await db.get(db.k.selectFrom("items").select("number").where("repo", "=", "a").where("number", "=", 12)), "the new item is in the mirror");
});

test("a CI row queued longer than the wait cap is read before newer person rows, a newer CI row still waits behind them", async () => {
  const db = await scratch();
  await queueSyncRequests(db, [{ repo: "a", number: 1, event: "check_suite", requestedAt: ago(CI_WAIT_CAP_MS / 1000 + 60) }, { repo: "a", number: 2, event: "status", requestedAt: ago(60) }]);
  await queueSyncRequests(db, [{ repo: "a", number: 3, event: "issues", requestedAt: ago(5) }, { repo: "a", number: 4, event: "issue_comment", requestedAt: ago(4) }], { replace: true });
  const r = reader();
  await drainSyncRequests(db, r.c, { limit: 3 });
  assert.deepEqual(r.read, [1, 3, 4]);
  assert.deepEqual((await queued(db)).map((x) => x.number), [2]);
});

test("a drain of the requests someone waits for leaves CI rows queued", async () => {
  const db = await scratch();
  await queueSyncRequests(db, [{ repo: "a", number: 1, event: "check_suite", requestedAt: ago(60) }, { repo: "a", number: 2, event: "status", requestedAt: ago(50) }, { repo: "a", number: 3, event: "issues", requestedAt: ago(5) }]);
  const r = reader();
  await drainSyncRequests(db, r.c, { only: "person" });
  assert.deepEqual(r.read, [3]);
  assert.deepEqual((await queued(db)).map((x) => x.number), [1, 2]);
});

test("a drain that nears the rate reserve inside a batch sends no read below it and leaves the rest queued", async () => {
  const db = await scratch();
  const numbers = Array.from({ length: DRAIN_BATCH }, (_, i) => i + 1);
  await queueSyncRequests(db, numbers.map((n) => ({ repo: "a", number: n, event: "issues", requestedAt: ago(60) })));
  const asked: number[] = [];
  const c = { spent: 0, remaining: 1003 as number | null, async query() {
    // What the runner's client looks at before it sends: below its reserve it sleeps until the reset.
    asked.push(c.remaining!);
    await new Promise((r) => setImmediate(r));
    c.remaining!--;
    return { repository: { issueOrPullRequest: null } };
  } };
  await drainSyncRequests(db, c);
  assert.ok(asked.length > 0 && asked.every((n) => n >= 1000), `asked at ${asked.join(", ")}`);
  assert.equal((await queued(db)).length, numbers.length - asked.length, "the reads not sent stay queued");
});

test("a poll that covers a queued re-read of an unchanged item stores its edited comment before it drops the request", async () => {
  const db = await scratch();
  await setHomeOwner(db, "t", "storytold");
  const node = (body: string) => ({ ...issue(5), commentCount: { totalCount: 1 }, comments: { nodes: [{ id: "c1", author: { login: "x", __typename: "User" }, authorAssociation: "NONE", createdAt: "2026-01-02T00:00:00Z", body, url: "u" }] } });
  await writeItemNode(db, "a", node("as written"), new Date(Date.now() - 120_000));
  await queueSyncRequests(db, [{ repo: "a", number: 5, event: "issue_comment", requestedAt: ago(60) }]);
  const search = validating({ spent: 0, remaining: 4000 as number | null, async query() { return { search: { issueCount: 1, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [node("edited")] } }; } });
  await syncBySearch(db, search, ["a"], ago(600), ago(0), []);
  assert.equal((await db.get(db.k.selectFrom("comments").select("body").where("id", "=", "c1")))!.body, "edited");
  assert.deepEqual(await queued(db), []);
});

test("re-reading an unchanged item bumps no items topic and keeps its newest comments", async () => {
  const db = await scratch();
  const comment = (i: number) => ({ id: `c${i}`, author: { login: "x", __typename: "User" }, authorAssociation: "NONE", createdAt: "2026-01-02T00:00:00Z", body: `b${i}`, url: "u" });
  const node = {
    __typename: "Issue", repository: { name: "a", owner: { login: "storytold" } }, number: 5, title: "t", body: "", url: "u", author: { login: "x" },
    authorAssociation: "NONE", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-11-02T10:00:00Z", closedAt: null, state: "OPEN",
    labels: { nodes: [] }, assignees: { nodes: [] }, commentCount: { totalCount: 2 }, stateReason: null, comments: { nodes: [comment(1), comment(2)] },
  };
  const c = validating({ spent: 0, remaining: 4000 as number | null, async query() { return { repository: { issueOrPullRequest: node } }; } });
  const read = async () => { await deliver(db, "issues", { repository: { full_name: "storytold/a", name: "a" }, issue: { number: 5 } }); await drainSyncRequests(db, c); };
  const seq = async () => (await db.prepare("SELECT seq FROM change_seq WHERE topic = 'items'").get() as { seq: number }).seq;
  await read();
  const before = await seq();
  await read();
  assert.equal(await seq(), before);
  node.comments = { nodes: [comment(2)] };
  await read();
  assert.deepEqual((await db.all(db.k.selectFrom("comments").select("id").where("repo", "=", "a").where("number", "=", 5))).map((r) => r.id), ["c2"]);
});

test("with webhooks arriving the poll waits for the backstop; a failed delivery is asked for again once per attempt and makes the run poll", async () => {
  const db = await scratch();
  resetDeliveryNote();
  const t0 = Date.now();
  const none = { webhooks: true, unread: false, deliveries: null };
  assert.equal(pollReason(await loadSyncState(db), t0, none), "no webhook delivery yet");
  await deliver(db, "ping", {});
  const state = await loadSyncState(db);
  assert.ok(state.webhook_at && state.webhook_started_at, "a delivery records that webhooks arrive");
  // A poll right after the receiver started: nothing is due until the backstop.
  await saveSyncState(db, { polled_at: new Date(t0 + 1000).toISOString() });
  assert.equal(pollReason(await loadSyncState(db), t0 + 60_000, none), null);
  assert.equal(pollReason(await loadSyncState(db), t0 + 60_000, { ...none, webhooks: false }), "webhooks are not set up");
  assert.equal(pollReason(await loadSyncState(db), t0 + 16 * 60_000, none), "backstop");

  const at = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
  const page: Delivery[] = [
    { id: "1", guid: "ok", delivered_at: at(t0 - 120_000), status_code: 202, event: "issues" },
    { id: "2", guid: "down", delivered_at: at(t0 - 110_000), status_code: 502, event: "issue_comment" },
    { id: "3", guid: "refused", delivered_at: at(t0 - 100_000), status_code: 401, event: "issues" },
    { id: "4", guid: "fresh", delivered_at: at(t0 - 5_000), status_code: 0, event: "issues" },
  ];
  const asked: string[] = [];
  const deps = { list: async () => ({ deliveries: [...page], next: null }), redeliver: async (d: Delivery) => { asked.push(d.guid); }, log: () => {} };
  const app = {} as AppSecrets;
  const first = await checkDeliveries(db, app, t0, deps);
  assert.deepEqual(asked, ["down", "refused"], "every settled delivery without a 2xx answer, a 4xx too, is asked for again");
  assert.equal(first.failed, 2);
  assert.ok(pollReason(await loadSyncState(db), t0 + 1000, { ...none, deliveries: first }), "a failed delivery makes the run poll");
  // The same list read again while the newest delivery may still be in flight asks for nothing new; it is looked at once it settles.
  const again = await checkDeliveries(db, app, t0 + 5_000, deps);
  assert.deepEqual(asked, ["down", "refused"]);
  assert.equal(again.failed, 0);
  page.push({ id: "5", guid: "down", delivered_at: at(t0 + 25_000), status_code: 202, event: "issue_comment" });
  await checkDeliveries(db, app, t0 + 60_000, deps);
  assert.deepEqual(asked, ["down", "refused", "fresh"], "the redelivered one succeeded; the in-flight one failed once settled");
  // A failure another process's check found (the runner's) makes the next sync run poll without its own check seeing it, until a poll.
  assert.ok(pollReason(await loadSyncState(db), t0 + 61_000, none), "a failed delivery found by any check makes the next run poll");
  await saveSyncState(db, { polled_at: new Date(t0 + 62_000).toISOString() });
  assert.equal(pollReason(await loadSyncState(db), t0 + 63_000, none), null, "a poll after it ends that");
});

test("a failed delivery a check could not have sent again is asked for on the next check, past newer ones and on a later page, and its comment command arrives", async () => {
  const db = await scratch();
  const t0 = Date.now();
  const at = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
  const slug = "autocraft-bot";
  const comment = { action: "created", repository: { full_name: "storytold/a", name: "a" }, issue: { number: 3 },
    comment: { id: 77, body: `@${slug} review`, created_at: new Date(t0 - 90_000).toISOString(), user: { login: "someone", id: 5, type: "User" } } };
  const lost: Delivery = { id: "9", guid: "cmd", delivered_at: at(t0 - 90_000), status_code: 502, event: "issue_comment" };
  const newest: Delivery[] = [{ id: "10", guid: "newer", delivered_at: at(t0 - 40_000), status_code: 202, event: "issues" }];
  const pages = (): Record<string, DeliveryPage> => ({
    first: { deliveries: [...newest], next: "p2" },
    p2: { deliveries: [lost, { id: "1", guid: "old", delivered_at: at(t0 - 4000_000), status_code: 202, event: "issues" }], next: null },
  });
  let down = true;
  const asked: string[] = [];
  const deps = {
    list: async (cursor: string | null) => pages()[cursor ?? "first"]!,
    redeliver: async (d: Delivery) => {
      asked.push(d.guid);
      if (down) throw new Error("HTTP 502");
      const raw = Buffer.from(JSON.stringify(comment));
      await handleDelivery(db, SECRET, { event: d.event, signature: signatureOf(SECRET, raw) }, raw, safeEqual, slug);
    },
    log: () => {},
  };
  await checkDeliveries(db, {} as AppSecrets, t0, deps);
  assert.deepEqual(asked, ["cmd"]);
  down = false;
  newest.unshift({ id: "11", guid: "newest", delivered_at: at(t0 + 20_000), status_code: 202, event: "issues" });
  await checkDeliveries(db, {} as AppSecrets, t0 + 60_000, deps);
  assert.deepEqual(asked, ["cmd", "cmd"], "the next check reads back to the delivery left over and asks for it again");
  const commands = await db.all(db.k.selectFrom("github_commands").select(["comment_id", "number"]));
  assert.deepEqual(commands.map((r) => ({ ...r })), [{ comment_id: 77, number: 3 }]);
});

test("a delivery id above 2^53 reaches the redelivery request exactly", async () => {
  const db = await scratch();
  const id = "3856181105461821437";
  const list = parseDeliveries(`[{"id":${id},"guid":"g","delivered_at":"2026-01-01T00:00:00Z","status_code":502,"event":"issues"}]`) as Delivery[];
  assert.equal(list[0]!.id, id);
  const paths: string[] = [];
  const server = createServer((req, res) => { paths.push(`${req.method} ${req.url}`); res.statusCode = 202; res.end("{}"); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const app = { clientId: "c", privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString() };
    await redeliverWebhook({ db, login: "t" }, { app, id: list[0]!.id, guid: "g", event: "issues", apiBase: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
  } finally { server.close(); }
  assert.deepEqual(paths, [`POST /app/hook/deliveries/${id}/attempts`]);
});

test("under the app identity a comment by the box account is a command; under the box identity it is AutoCraft's own", async () => {
  const slug = "autocraft-bot";
  const send = async (db: Awaited<ReturnType<typeof scratch>>, id: number) => {
    const payload = { action: "created", repository: { full_name: "storytold/a", name: "a" }, issue: { number: 3 },
      comment: { id, body: `@${slug} merge`, created_at: new Date().toISOString(), user: { login: "Owner", id: 5, type: "User" } } };
    const raw = Buffer.from(JSON.stringify(payload));
    await handleDelivery(db, SECRET, { event: "issue_comment", signature: signatureOf(SECRET, raw) }, raw, safeEqual, slug);
    return (await db.all(db.k.selectFrom("github_commands").select("comment_id").where("comment_id", "=", id))).length;
  };
  const db = await scratch();
  await writeSetting(db, "pipeline_login", "owner");
  await writeSetting(db, "github_identity", "box");
  assert.equal(await send(db, 81), 0);
  await writeSetting(db, "github_identity", "app");
  assert.equal(await send(db, 82), 1);
});

test("a push to the default branch of a repo with a merge queue makes its merge lane due now; a repo without one is left alone", async () => {
  const db = await scratch();
  const push = (ref: string) => ({ ref, repository: { full_name: "storytold/a", name: "a", default_branch: "main" } });
  const lane = async () => (await loadMergeLanes(db)).find((l) => l.repo === "a")?.dueAt ?? null;
  await deliver(db, "push", push("refs/heads/main"));
  assert.equal(await lane(), null, "no merge queue: no lane wakes");
  await db.prepare(`INSERT INTO item_state (repo, number, kind, state, goal, wait_kind, wait_ref, wait_since, wait_detail, merge_head, merge_mode, merge_queued_at, updated_at)
    VALUES ('a', 1, 'pr', 'waiting', 'merge', 'ci', 'queue:a', '2026-01-01T00:00:00Z', '{"head":"h1"}', 'h1', 'direct', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`).run();
  await db.run(db.k.insertInto("merge_lanes").values({ repo: "a", due_at: "2999-01-01T00:00:00.000Z" }));
  await deliver(db, "push", push("refs/heads/feature"));
  assert.equal(await lane(), "2999-01-01T00:00:00.000Z", "a push to another branch wakes nothing");
  const before = new Date().toISOString();
  await deliver(db, "push", push("refs/heads/main"));
  const due = await lane();
  assert.ok(due !== null && due >= before && due <= new Date().toISOString(), `the lane is due now: ${due}`);
});
