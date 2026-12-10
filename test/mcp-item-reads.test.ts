// read_item reads the mirror, and with refresh or max_age_minutes asks for a read from GitHub and waits for it; search_items lists
// what the Items page lists to the user; find_related_items ranks what the user may see by meaning.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { handleMcp, type McpEnv } from "../src/dash/mcp/index.ts";
import { toBlob } from "../src/embed/store.ts";
import { VectorIndex } from "../src/embed/vectors.ts";
import { readAfter } from "../src/github/read-after.ts";
import { trackRepo } from "../src/repos.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";
import { itemRow } from "./data/mirror-fixture.ts";
import { SCRATCH } from "./scratch.ts";

mkdirSync(SCRATCH, { recursive: true });
const db = await connectDb(join(mkdtempSync(join(SCRATCH, "mcp-item-reads-")), "t.db"));
await trackRepo(db, "op", "storytold/photocraft");
await trackRepo(db, "op", "storytold/vaultcraft");
await putRepos(db, [{ name: "photocraft", visibility: "public" }, { name: "vaultcraft", visibility: "private" }]);
const T = "2026-11-05T00:00:00Z";
await db.write(async () => {
  await db.run(db.k.insertInto("main.items").values([
    itemRow("photocraft", 1, { kind: "pr", author: "alice", head_oid: "a1", updated_at: "2026-11-03T00:00:00Z", title: "Wave filter" }),
    itemRow("photocraft", 2, { kind: "issue", author: "alice_b", updated_at: "2026-11-02T00:00:00Z", title: "Sepia looks wrong", labels: '["bug"]' }),
    itemRow("photocraft", 3, { kind: "issue", author: "bob", updated_at: "2026-11-01T00:00:00Z", title: "Crash on a tripod" }),
    itemRow("secretcraft", 4, { kind: "issue", author: "alice", updated_at: "2026-11-04T00:00:00Z", title: "Untracked" }),
    itemRow("photocraft", 5, { kind: "pr", author: "carol", updated_at: "2026-10-01T00:00:00Z", title: "Quiet landing fix" }),
    itemRow("vaultcraft", 6, { kind: "issue", author: "alice", updated_at: "2026-11-04T00:00:00Z", title: "Vault key rotation" }),
  ] as never));
  // The Items page lists the items AutoCraft has a row for: #1 runs a full review, #2 waits for its author, the others rest.
  await db.run(db.k.insertInto("main.item_state").values([
    { repo: "photocraft", number: 1, kind: "pr", state: "working", goal: "review", updated_at: T },
    { repo: "photocraft", number: 2, kind: "issue", state: "waiting", goal: "review", wait_kind: "author", wait_ref: "item:photocraft#2", wait_since: T, wait_detail: "{}", updated_at: T },
    { repo: "photocraft", number: 3, kind: "issue", state: "idle", updated_at: T },
    { repo: "secretcraft", number: 4, kind: "issue", state: "idle", updated_at: T },
    { repo: "photocraft", number: 5, kind: "pr", state: "idle", updated_at: T },
    { repo: "vaultcraft", number: 6, kind: "issue", state: "idle", updated_at: T },
  ] as never));
  await db.run(db.k.insertInto("main.tasks").values({ repo: "photocraft", number: 1, kind: "review", scope: "full", state: "running", created_at: T } as never));
  // photocraft#5 lands a security finding by the quiet route.
  await db.run(db.k.insertInto("main.security_findings").values({ repo: "photocraft", number: 1, scan_id: 1, area: "a", title: "t", severity: "high", state: "landing", refs: "[]", reach: "r", impact: "i", fingerprint: "f", created_at: "x", updated_at: "x", fix_pr: 5 }));
  await db.run(db.k.insertInto("main.item_reads").values({ repo: "photocraft", number: 1, synced_at: "2026-11-03T00:00:00Z" }));
});

/** A maintainer reads every repo; a viewer reads the public ones only. */
const as = (login: string, role: "maintainer" | "viewer"): McpEnv => ({
  db, baseUrl: null, credential: "connector", canAnswer: false, expensive: () => 0, commandItems: () => 0,
  user: async () => ({ login, role, canWrite: async () => role !== "viewer", canRead: async (repo: string) => role !== "viewer" || repo === "photocraft" }) as never,
});
const call = async (name: string, args: unknown, env = as("mia", "maintainer")) => {
  const r = await handleMcp(env, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) as { result: { isError?: boolean; content: { text: string }[] } };
  return { isError: r.result.isError === true, text: r.result.content[0]!.text };
};
const data = (text: string) => JSON.parse(text.slice(text.indexOf("\n", text.indexOf("<<<untrusted")) + 1, text.lastIndexOf("<<<end untrusted>>>")));
const requests = async () => (await db.all(db.k.selectFrom("main.sync_requests").select(["repo", "number"]))).map((r) => `${r.repo}#${r.number}`);
type Row = { item: string; title: string; state: string; step: string | null; waitsOn: string | null; url: string | null };
const search = async (args: object, env?: McpEnv) => {
  const r = await call("search_items", args, env);
  assert.equal(r.isError, false, r.text);
  return data(r.text) as { q: string; items: Row[]; next: string | null; notApplied: string[] };
};
const refs = (rows: Row[]) => rows.map((x) => x.item).sort();

test("search_items lists the tracked items the Items page lists, the author as a login, in pages that do not repeat", async () => {
  assert.deepEqual(refs((await search({ limit: 25 })).items), ["photocraft#1", "photocraft#2", "photocraft#3", "photocraft#5", "vaultcraft#6"]);
  assert.deepEqual(refs((await search({ author: "ALICE" })).items), ["photocraft#1", "vaultcraft#6"]);
  assert.equal((await call("search_items", { author: "alice%" })).isError, true);
  assert.deepEqual(refs((await search({ query: "tripod" })).items), ["photocraft#3"]);
  assert.deepEqual(refs((await search({ label: "bug" })).items), ["photocraft#2"]);
  const first = await search({ limit: 2 });
  assert.ok(first.next);
  const second = await search({ limit: 2, cursor: first.next });
  assert.equal(second.items.some((x) => first.items.some((y) => y.item === x.item)), false);
});

test("search_items with since pages through the recent items only, newest GitHub update first", async () => {
  // Every state row changed at T, so the state-change order would mix the older photocraft#3 and #5 in.
  const first = await search({ since: "2026-11-02", limit: 2 });
  assert.deepEqual(first.items.map((x) => x.item), ["vaultcraft#6", "photocraft#1"]);
  assert.ok(first.next);
  assert.match(first.q, /updated:>=2026-11-02/);
  const second = await search({ since: "2026-11-02", limit: 2, cursor: first.next });
  assert.deepEqual(second.items.map((x) => x.item), ["photocraft#2"]);
  assert.equal(second.next, null, "no pages are left once the recent items run out");
  // A sort the query gives stays.
  const created = await search({ since: "2026-11-02", query: "sort:created" });
  assert.match(created.q, /sort:created/);
  assert.doesNotMatch(created.q, /sort:activity/);
  assert.deepEqual(refs(created.items), ["photocraft#1", "photocraft#2", "vaultcraft#6"]);
  assert.equal((await call("search_items", { since: "2026-02-30" })).isError, true);
  // What the grammar rejects is still listed as not applied.
  const bad = await search({ since: "2026-11-02", query: "sort:bogus updated:2026-02-30" });
  assert.deepEqual(bad.notApplied, ["sort:bogus", "updated:2026-02-30"]);
  assert.deepEqual(bad.items.map((x) => x.item), ["vaultcraft#6", "photocraft#1", "photocraft#2"]);
  // A query with no room left for since's two terms is refused, not searched without them.
  const words = (n: number) => Array<string>(n).fill("a").join(" ");
  assert.equal((await call("search_items", { since: "2026-11-02", query: words(39) })).isError, true);
  assert.match((await search({ since: "2026-11-02", query: words(38) })).q, /updated:>=2026-11-02 sort:activity$/);
});

test("search_items filters by the Items page's views, AutoCraft states and steps, and says where each item is", async () => {
  // The running view is the page's `is:open autocraft:running`: the item under review.
  const running = await search({ view: "running" });
  assert.deepEqual(refs(running.items), ["photocraft#1"]);
  assert.equal(running.items[0]!.step, "review");
  assert.deepEqual(refs((await search({ step: "review" })).items), ["photocraft#1"]);
  assert.deepEqual((await search({ step: "fix-up" })).items, []);
  const author = await search({ state: "author" });
  assert.deepEqual(refs(author.items), ["photocraft#2"]);
  assert.equal(author.items[0]!.waitsOn, "author");
  // The state argument replaces the view's state of the same kind, and kind narrows it.
  assert.deepEqual(refs((await search({ view: "waiting", kind: "pr" })).items), []);
  assert.deepEqual(refs((await search({ view: "all", kind: "pr" })).items), ["photocraft#1", "photocraft#5"]);
});

test("search_items shows a viewer neither a private repo nor a quiet PR's title", async () => {
  const viewer = as("vic", "viewer");
  const all = await search({ limit: 25 }, viewer);
  assert.equal(all.items.some((x) => x.item.startsWith("vaultcraft#")), false);
  assert.equal((await call("search_items", { repo: "vaultcraft" }, viewer)).isError, true);
  assert.deepEqual((await search({ query: "vault" }, viewer)).items, []);
  // The maintainer finds the quiet PR by its title; the viewer finds it by no title or author, and sees no title on its row.
  assert.deepEqual(refs((await search({ query: "quiet" })).items), ["photocraft#5"]);
  assert.deepEqual((await search({ query: "quiet" }, viewer)).items, []);
  assert.deepEqual((await search({ author: "carol" }, viewer)).items, []);
  const quiet = all.items.find((x) => x.item === "photocraft#5");
  assert.ok(quiet);
  assert.equal(quiet.title, "");
  assert.equal(quiet.url, null);
  assert.doesNotMatch(JSON.stringify(all), /Quiet landing fix/);
});

test("find_related_items ranks within the given repo and shows a viewer only what it may see", async () => {
  const at = new Date().toISOString();
  const vec = (repo: string, number: number, v: [number, number]) => ({ repo, number, model: "test", hash: `${repo}#${number}`, vec: toBlob(new Float32Array(v)), at });
  await db.write(async () => {
    await db.run(db.k.insertInto("main.item_embeddings").values([
      vec("vaultcraft", 6, [1, 0]), vec("photocraft", 5, [0.9, 0.436]), vec("photocraft", 2, [0.8, 0.6]), vec("photocraft", 1, [0.6, 0.8]), vec("photocraft", 3, [0, 1]),
    ]));
  });
  // Every intent embeds to [1, 0]: vaultcraft#6 is the closest item, then the quiet photocraft#5.
  const vectors = new VectorIndex({ id: "test", dim: 2, embed: async (texts) => texts.map(() => new Float32Array([1, 0])) });
  const maintainer = { ...as("mia", "maintainer"), vectors };
  const viewer = { ...as("vic", "viewer"), vectors };
  const related = async (args: object, env: McpEnv) => {
    const r = await call("find_related_items", { intent: "filters look wrong", ...args }, env);
    assert.equal(r.isError, false, r.text);
    return { text: r.text, items: (data(r.text) as { items: { item: string }[] }).items.map((x) => x.item) };
  };
  assert.deepEqual((await related({ repo: "photocraft", limit: 2 }, maintainer)).items, ["photocraft#5", "photocraft#2"], "ranked within the repo, though vaultcraft#6 is closer");
  assert.deepEqual((await related({ limit: 1 }, maintainer)).items, ["vaultcraft#6"]);
  // A viewer finds neither the private repo's item nor the quiet PR, scoped or not.
  assert.deepEqual((await related({ repo: "photocraft", limit: 2 }, viewer)).items, ["photocraft#2", "photocraft#1"]);
  const across = await related({ limit: 2 }, viewer);
  assert.deepEqual(across.items, ["photocraft#2", "photocraft#1"]);
  assert.doesNotMatch(across.text, /Quiet landing fix|Vault key rotation/);
  // A repo the viewer may not read is refused as one AutoCraft does not track.
  const hidden = await call("find_related_items", { intent: "keys", repo: "vaultcraft" }, viewer);
  const untracked = await call("find_related_items", { intent: "keys", repo: "nocraft" }, viewer);
  assert.equal(hidden.isError && untracked.isError, true);
  assert.equal(hidden.text.replace("vaultcraft", "R"), untracked.text.replace("nocraft", "R"));
  // A server without the index says the search is unavailable rather than finding nothing.
  const none = await call("find_related_items", { intent: "keys" });
  assert.equal(none.isError, true);
  assert.match(none.text, /not available/);
});

test("read_item without a refresh asks GitHub for nothing; with max_age_minutes a copy older than that is read again", async () => {
  const plain = data((await call("read_item", { item: "photocraft#1" })).text);
  assert.equal(plain.head, "a1");
  assert.equal(plain.fresh, null);
  assert.deepEqual(await requests(), []);
  // The last read was weeks ago: a read is queued, and with no runner to make it the answer says the copy is still old.
  const old = await call("read_item", { item: "photocraft#1", max_age_minutes: 30, wait_seconds: 0 });
  assert.equal(data(old.text).fresh, false);
  assert.equal(data(old.text).refreshQueued, true);
  assert.match(old.text, /older than asked/);
  assert.deepEqual(await requests(), ["photocraft#1"]);
});

test("read_item with refresh waits for the read it asked for and then reports the copy fresh", async () => {
  await db.run(db.k.deleteFrom("main.sync_requests"));
  // The runner's drain: once the request is queued, it reads the item and records the read.
  const drain = (async () => {
    while (!(await requests()).length) await new Promise((r) => setTimeout(r, 50));
    const at = new Date().toISOString().replace(/\.\d+Z$/, "Z");
    await db.write(async () => {
      await db.run(db.k.updateTable("main.item_reads").set({ synced_at: at }).where("repo", "=", "photocraft").where("number", "=", 1));
      await db.run(db.k.deleteFrom("main.sync_requests"));
    });
  })();
  const r = data((await call("read_item", { item: "photocraft#1", refresh: true, wait_seconds: 10 })).text);
  await drain;
  assert.equal(r.fresh, true);
  assert.equal(r.refreshQueued, false);
  // That read is newer than 30 minutes, so nothing more is asked of GitHub.
  assert.equal(data((await call("read_item", { item: "photocraft#1", max_age_minutes: 30, wait_seconds: 0 })).text).fresh, true);
  assert.deepEqual(await requests(), []);
});

test("read_item with refresh asks again when the read under way at the call ends with an older copy", async () => {
  await db.run(db.k.deleteFrom("main.sync_requests"));
  await db.run(db.k.updateTable("main.item_reads").set({ synced_at: "2026-11-03T00:00:00Z" }).where("repo", "=", "photocraft").where("number", "=", 1));
  // A read queued before the call is under way; it started before the call, so its copy is too old.
  await db.run(db.k.insertInto("main.sync_requests").values({ repo: "photocraft", number: 1, event: "issues", requested_at: new Date().toISOString().replace(/\.\d+Z$/, "Z") }));
  const started = new Date(Date.now() - 5_000).toISOString().replace(/\.\d+Z$/, "Z");
  const drain = (async () => {
    await new Promise((r) => setTimeout(r, 300));
    await db.write(async () => {
      await db.run(db.k.updateTable("main.item_reads").set({ synced_at: started }).where("repo", "=", "photocraft").where("number", "=", 1));
      await db.run(db.k.deleteFrom("main.sync_requests"));
    });
  })();
  const r = data((await call("read_item", { item: "photocraft#1", refresh: true, wait_seconds: 2 })).text);
  await drain;
  assert.equal(r.fresh, false);
  assert.equal(r.refreshQueued, true);
  assert.deepEqual(await requests(), ["photocraft#1"]);
});

test("read_item queues no second read when the one it queued ends without a copy, and says so", async () => {
  await db.run(db.k.deleteFrom("main.sync_requests"));
  // The runner's drain drops a request whose read gave no copy, and records no read.
  const drain = (async () => {
    while (!(await requests()).length) await new Promise((r) => setTimeout(r, 50));
    await db.run(db.k.deleteFrom("main.sync_requests"));
  })();
  const r = await call("read_item", { item: "photocraft#99", refresh: true, wait_seconds: 2 });
  await drain;
  assert.equal(r.isError, true);
  assert.match(r.text, /finished without a copy/);
  assert.deepEqual(await requests(), []);
});

test("read_item stops waiting for its refresh when the client goes away, and says the read is still queued", async () => {
  await db.run(db.k.deleteFrom("main.sync_requests"));
  // No runner drains the request; the client hangs up a moment into the wait.
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 300);
  const started = Date.now();
  const r = await call("read_item", { item: "photocraft#1", refresh: true, wait_seconds: 10 }, { ...as("mia", "maintainer"), wait: { signal: ac.signal, tick: () => {} } });
  assert.ok(Date.now() - started < 3_000, `waited ${Date.now() - started} ms`);
  assert.equal(r.isError, false, r.text);
  assert.equal(data(r.text).fresh, false);
  assert.equal(data(r.text).refreshQueued, true);
  await db.run(db.k.deleteFrom("main.sync_requests"));
});

test("get_item on an item the mirror lacks stops waiting when the client goes away, and says the read is still pending", async () => {
  await db.run(db.k.deleteFrom("main.sync_requests"));
  const gone = new AbortController();
  gone.abort();
  const env = { ...as("mia", "maintainer"), wait: { signal: gone.signal, tick: () => {} } };
  // No read was made: the wait for it ends at once, and the request stays queued for the drain.
  let started = Date.now();
  const unread = await call("get_item", { item: "photocraft#8" }, env);
  assert.ok(Date.now() - started < 3_000, `waited ${Date.now() - started} ms`);
  assert.equal(unread.isError, true);
  assert.match(unread.text, /did not finish in time/);
  assert.deepEqual(await requests(), ["photocraft#8"]);
  await db.run(db.k.deleteFrom("main.sync_requests"));
  // The read finished, but the item core's row has not shown up: the look for it ends at once too, as pending, not as "no copy".
  await db.run(db.k.insertInto("main.item_reads").values({ repo: "photocraft", number: 9, synced_at: new Date().toISOString().replace(/\.\d+Z$/, "Z") }));
  started = Date.now();
  const settling = await call("get_item", { item: "photocraft#9" }, env);
  assert.ok(Date.now() - started < 1_500, `waited ${Date.now() - started} ms`);
  assert.equal(settling.isError, true);
  assert.match(settling.text, /did not finish in time/);
  await db.run(db.k.deleteFrom("main.item_reads").where("number", "=", 9));
});

test("readAfter calls tick while it waits longer than the tick interval", async () => {
  await db.run(db.k.deleteFrom("main.sync_requests"));
  let ticks = 0;
  const read = await readAfter(db, { repo: "photocraft", number: 1 }, new Date(), 1_200, { tick: () => ticks++, tickMs: 300 });
  assert.ok(ticks >= 1, `ticked ${ticks} times`);
  assert.equal(read.queued, true);
  await db.run(db.k.deleteFrom("main.sync_requests"));
});

test("get_item gives a maintainer the running task's tries with their transcript links, the running one's in the header; a viewer neither", async () => {
  const task = await db.get(db.k.selectFrom("main.tasks").select("id").where("repo", "=", "photocraft").where("number", "=", 1));
  const taskId = Number(task!.id);
  await db.write(async () => {
    // Try 1 ended after a call of agent run 701; try 2 runs, and its call is agent run 702.
    for (const [id, run] of [[811, 701], [812, 702]] as const) {
      await db.run(db.k.insertInto("main.remote_calls").values({
        id, step: "task", stage: 6, prompt_id: "review.full", prompt_version: "v", tier: "top", effort: "high", asked_model: "opus", bundle: "{}", state: id === 811 ? "done" : "leased",
        items: "[]", since: 1, seen_at: 1, queued_since: 1, max_attempts: 2, timeout_ms: 1_200_000, run_id: run,
      } as never));
    }
    await db.run(db.k.insertInto("main.task_runs").values([
      { task_id: taskId, try: 1, runner_login: "mira", call_id: "811", claimed_at: T, ended_at: "2026-11-05T00:10:00Z", end_kind: "infra", layer: "runner", turns: 1, cost: 0 },
      { task_id: taskId, try: 2, runner_login: "mira", call_id: "812", claimed_at: "2026-11-05T00:20:00Z", turns: 0, cost: 0 },
      // Try 3 is claimed and has made no call yet: no transcript, and no header line of its own.
      { task_id: taskId, try: 3, runner_login: "mira", call_id: null, claimed_at: "2026-11-05T00:30:00Z", turns: 0, cost: 0 },
    ] as never));
  });
  const maintainer = { ...as("mia", "maintainer"), baseUrl: "https://auto.example" };
  const got = await call("get_item", { item: "photocraft#1" }, maintainer);
  assert.equal(got.isError, false, got.text);
  const tries = data(got.text).task.tries as { try: number; endedAt: string | null; transcript: string | null }[];
  assert.deepEqual(tries.map((x) => x.try), [1, 2, 3]);
  assert.ok(tries[0]!.transcript?.startsWith("https://auto.example/") && tries[0]!.transcript.endsWith("/agents/701/transcript"), tries[0]!.transcript ?? "none");
  assert.ok(tries[1]!.transcript?.endsWith("/agents/702/transcript"), tries[1]!.transcript ?? "none");
  assert.equal(tries[2]!.transcript, null);
  // The header carries the latest running try that has a transcript (try 2), not the ended one's and not the one without a call.
  const header = got.text.slice(0, got.text.indexOf("<<<untrusted"));
  assert.match(header, /Transcript of try 2 \(live\): \S+\/agents\/702\/transcript/);
  assert.doesNotMatch(header, /\/agents\/701\//);
  assert.doesNotMatch(header, /Transcript of try 3/);
  assert.equal(header.match(/\(live\)/g)?.length, 1);
  const viewer = await call("get_item", { item: "photocraft#1" }, { ...as("vic", "viewer"), baseUrl: "https://auto.example" });
  assert.equal(viewer.isError, false, viewer.text);
  assert.equal(data(viewer.text).task.tries, undefined);
  assert.doesNotMatch(viewer.text, /\/agents\//);
});

test("get_item on an item AutoCraft has not read yet reads it from GitHub first and shows it", async () => {
  await db.run(db.k.deleteFrom("main.sync_requests"));
  // The runner's drain: once the read is queued, it writes the new issue, its read and the row the mirror write's events make.
  const drain = (async () => {
    while (!(await requests()).length) await new Promise((r) => setTimeout(r, 50));
    const at = new Date().toISOString().replace(/\.\d+Z$/, "Z");
    await db.write(async () => {
      await db.run(db.k.insertInto("main.items").values(itemRow("photocraft", 7, { kind: "issue", author: "alice", updated_at: at, title: "Opened a moment ago" }) as never));
      await db.run(db.k.insertInto("main.item_reads").values({ repo: "photocraft", number: 7, synced_at: at }));
      await db.run(db.k.deleteFrom("main.sync_requests"));
    });
    await new Promise((r) => setTimeout(r, 100));
    await db.run(db.k.insertInto("main.item_state").values({ repo: "photocraft", number: 7, kind: "issue", state: "idle", updated_at: at } as never));
  })();
  const r = await call("get_item", { item: "photocraft#7" });
  await drain;
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /photocraft#7/);
  assert.deepEqual(await requests(), []);
});

test("get_item gives a pull request's head, which command and run_skill take back as the head the user saw; an issue has none", async () => {
  const pr = await call("get_item", { item: "photocraft#1" });
  assert.equal(pr.isError, false, pr.text);
  assert.equal(data(pr.text).head, "a1");
  const issue = await call("get_item", { item: "photocraft#3" });
  assert.equal(data(issue.text).head, null);
});
