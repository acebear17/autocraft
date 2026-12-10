// export_items gives a repo's open items and those closed or merged since a time, veiled for a viewer as search_items veils them.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { handleMcp, type McpEnv } from "../src/dash/mcp/index.ts";
import { trackRepo } from "../src/repos.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";
import { itemRow } from "./data/mirror-fixture.ts";
import { SCRATCH } from "./scratch.ts";

mkdirSync(SCRATCH, { recursive: true });
const db = await connectDb(join(mkdtempSync(join(SCRATCH, "mcp-item-export-")), "t.db"));
await trackRepo(db, "op", "storytold/photocraft");
await trackRepo(db, "op", "storytold/vaultcraft");
await putRepos(db, [{ name: "photocraft", visibility: "public" }, { name: "vaultcraft", visibility: "private" }]);
const T = "2026-12-05T00:00:00Z";
const SINCE = "2026-12-01T00:00:00Z";
await db.write(async () => {
  await db.run(db.k.insertInto("main.items").values([
    itemRow("photocraft", 1, { kind: "issue", author: "alice", created_at: "2026-11-01T00:00:00Z", updated_at: T, title: "Sepia looks wrong", labels: '["bug"]' }),
    itemRow("photocraft", 2, { kind: "issue", state: "CLOSED", author: "bob", updated_at: "2026-11-20T00:00:00Z", closed_at: "2026-11-20T00:00:00Z", title: "Closed long ago" }),
    itemRow("photocraft", 3, { kind: "pr", state: "MERGED", author: "alice", updated_at: "2026-12-02T00:00:00Z", closed_at: "2026-12-02T00:00:00Z", merged_at: "2026-12-02T00:00:00Z", title: "Fix sepia", body: "Fixes #1, see #2, follow-up to #4: it&#39;s done." }),
    itemRow("photocraft", 4, { kind: "pr", author: "carol", head_oid: "c4", updated_at: T, title: "Quiet landing fix", labels: '["security"]', mergeable: "MERGEABLE" }),
    itemRow("photocraft", 5, { kind: "issue", state: "CLOSED", author: "bob", updated_at: SINCE, closed_at: SINCE, title: "Closed at the start" }),
    // AutoCraft's own stamps: milliseconds (a train landing) and no closed_at yet (a label sync's close).
    itemRow("photocraft", 7, { kind: "pr", state: "MERGED", author: "carol", updated_at: SINCE, closed_at: "2026-12-01T00:00:00.400Z", merged_at: "2026-12-01T00:00:00.400Z", title: "Quiet landed fix" }),
    itemRow("photocraft", 8, { kind: "issue", state: "CLOSED", author: "bob", updated_at: "2026-12-03T00:00:00Z", title: "Closed with no time" }),
    itemRow("vaultcraft", 6, { kind: "issue", author: "alice", updated_at: T, title: "Vault key rotation" }),
  ] as never));
  await db.run(db.k.insertInto("main.item_state").values([
    { repo: "photocraft", number: 1, kind: "issue", state: "idle", updated_at: T },
    { repo: "photocraft", number: 2, kind: "issue", state: "closed", updated_at: T },
    { repo: "photocraft", number: 3, kind: "pr", state: "merged", updated_at: T },
    { repo: "photocraft", number: 4, kind: "pr", state: "idle", updated_at: T },
    { repo: "photocraft", number: 5, kind: "issue", state: "closed", updated_at: T },
    { repo: "photocraft", number: 7, kind: "pr", state: "merged", updated_at: T },
    { repo: "photocraft", number: 8, kind: "issue", state: "closed", updated_at: T },
    { repo: "vaultcraft", number: 6, kind: "issue", state: "idle", updated_at: T },
  ] as never));
  // photocraft#4 lands a security finding by the quiet route, and #7 has landed one.
  const finding = { repo: "photocraft", scan_id: 1, area: "a", title: "t", severity: "high", refs: "[]", reach: "r", impact: "i", created_at: "x", updated_at: "x" };
  await db.run(db.k.insertInto("main.security_findings").values([
    { ...finding, number: 1, state: "landing", fingerprint: "f", fix_pr: 4 },
    { ...finding, number: 2, state: "landed", fingerprint: "g", fix_pr: 7 },
  ] as never));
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
type Row = {
  item: string; title: string; author: string | null; url: string | null; labels: string[]; mergeable: string | null; recommendation: string | null;
  closingIssues: string[]; linkedIssues: string[]; mergedAt: string | null; closedAt: string | null;
  draft: boolean | null; weight: number | null; discord: { count: number } | null;
};
type Page = { repo: string; since: string | null; items: Row[]; next: string | null };
const exported = async (args: object, env?: McpEnv): Promise<Page & { text: string }> => {
  const r = await call("export_items", { ...args, format: "json" }, env);
  assert.equal(r.isError, false, r.text);
  return { ...(JSON.parse(r.text) as Page), text: r.text };
};
const refs = (rows: { item: string }[]) => rows.map((x) => x.item);

test("export_items gives the open items and those closed or merged since the time, not those closed before it, and a viewer what search_items shows", async () => {
  // With since: the open issue, the PRs merged after it, the issues closed since and the open quiet PR; not the issue closed before.
  const page = await exported({ repo: "photocraft", since: SINCE });
  assert.deepEqual(refs(page.items), ["photocraft#1", "photocraft#3", "photocraft#4", "photocraft#5", "photocraft#7", "photocraft#8"]);
  assert.equal(page.next, null);
  const merged = page.items.find((x) => x.item === "photocraft#3")!;
  assert.equal(merged.mergedAt, "2026-12-02T00:00:00Z");
  assert.deepEqual(merged.closingIssues, ["photocraft#1"]);
  assert.deepEqual(merged.linkedIssues, ["photocraft#2"]);
  assert.equal(page.items.find((x) => x.item === "photocraft#4")!.title, "Quiet landing fix", "a maintainer sees the quiet PR in full");
  // Without since, only what is open; a since within a second counts from the next one; the cursor goes on after an item.
  assert.deepEqual(refs((await exported({ repo: "photocraft" })).items), ["photocraft#1", "photocraft#4"]);
  for (const since of ["2026-12-01T00:00:00.500Z", "2026-12-01T00:00:00.0004Z"]) {
    assert.deepEqual(refs((await exported({ repo: "photocraft", since })).items), ["photocraft#1", "photocraft#3", "photocraft#4", "photocraft#8"], since);
  }
  assert.deepEqual(refs((await exported({ repo: "photocraft", since: "9999-12-31T23:59:59.5Z" })).items), ["photocraft#1", "photocraft#4"]);
  assert.deepEqual(refs((await exported({ repo: "photocraft", since: SINCE, cursor: "3" })).items), ["photocraft#4", "photocraft#5", "photocraft#7", "photocraft#8"]);

  // A viewer: no private repo, and the quiet PR's row says nothing its search_items row hides.
  const viewer = as("vic", "viewer");
  assert.equal((await call("export_items", { repo: "vaultcraft" }, viewer)).isError, true);
  const seen = await exported({ repo: "photocraft", since: SINCE }, viewer);
  assert.deepEqual(refs(seen.items), refs(page.items).filter((x) => x !== "photocraft#7"), "since must not date a quiet PR's merge");
  const quiet = seen.items.find((x) => x.item === "photocraft#4")!;
  assert.equal(quiet.title, "");
  assert.equal(quiet.author, null);
  assert.equal(quiet.url, null);
  assert.deepEqual(quiet.labels, []);
  assert.equal(quiet.mergeable, null);
  assert.equal(quiet.recommendation, null);
  assert.deepEqual([quiet.draft, quiet.weight, quiet.discord], [null, null, null]);
  assert.doesNotMatch(seen.text, /Quiet landing fix|carol/);
  const search = await call("search_items", { repo: "photocraft", limit: 25 }, viewer);
  assert.equal(search.isError, false, search.text);
  const searched = JSON.parse(search.text.slice(search.text.indexOf("\n", search.text.indexOf("<<<untrusted")) + 1, search.text.lastIndexOf("<<<end untrusted>>>"))) as { items: Row[] };
  const blank = (rows: Row[]) => rows.filter((x) => seen.items.some((y) => y.item === x.item) && x.title === "").map((x) => x.item).sort();
  assert.deepEqual(blank(seen.items), blank(searched.items));
  assert.notDeepEqual(blank(seen.items), [], "the quiet PR is veiled in both");

  // Arguments that are not a time or a page are refused.
  for (const bad of [{ since: "yesterday" }, { since: "2026-02-30" }, { since: "2026-12-01T10:00:00" }, { cursor: "abc" }]) {
    assert.equal((await call("export_items", { repo: "photocraft", ...bad })).isError, true, JSON.stringify(bad));
  }
});
