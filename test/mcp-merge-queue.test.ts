// list_merge_queue shows every reader who approved each queued PR, as the Merge train page does; a quiet PR shows a viewer no approver.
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
const db = await connectDb(join(mkdtempSync(join(SCRATCH, "mcp-merge-queue-")), "t.db"));
await trackRepo(db, "op", "storytold/photocraft");
await putRepos(db, [{ name: "photocraft", visibility: "public" }]);
const T = "2026-11-05T00:00:00Z";
/** A PR next() queued for merge at its head, approved by mira. */
const queued = (number: number) => ({
  repo: "photocraft", number, kind: "pr", state: "waiting", goal: "merge", approved_by: "mira", approved_at: T, accepted_head: `sha${number}`,
  wait_kind: "ci", wait_ref: "queue:photocraft", wait_since: T, wait_detail: JSON.stringify({ head: `sha${number}`, running: 0, total: 0 }), merge_head: `sha${number}`, merge_mode: "batch", merge_queued_at: T, updated_at: T,
});
await db.write(async () => {
  await db.run(db.k.insertInto("main.items").values([
    itemRow("photocraft", 1, { kind: "pr", author: "alice", head_oid: "sha1", updated_at: T, title: "Wave filter" }),
    itemRow("photocraft", 2, { kind: "pr", author: "carol", head_oid: "sha2", updated_at: T, title: "Quiet landing fix" }),
  ] as never));
  await db.run(db.k.insertInto("main.item_state").values([queued(1), queued(2)] as never));
  // photocraft#2 lands a security finding by the quiet route.
  await db.run(db.k.insertInto("main.security_findings").values({ repo: "photocraft", number: 1, scan_id: 1, area: "a", title: "t", severity: "high", state: "landing", refs: "[]", reach: "r", impact: "i", fingerprint: "f", created_at: "x", updated_at: "x", fix_pr: 2 }));
});

const as = (login: string, role: "maintainer" | "viewer"): McpEnv => ({
  db, baseUrl: null, credential: "connector", canAnswer: false, expensive: () => 0, commandItems: () => 0,
  user: async () => ({ login, role, canWrite: async () => role !== "viewer", canRead: async () => true }) as never,
});
const data = (text: string) => JSON.parse(text.slice(text.indexOf("\n", text.indexOf("<<<untrusted")) + 1, text.lastIndexOf("<<<end untrusted>>>")));
const approvers = async (env: McpEnv) => {
  const r = await handleMcp(env, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_merge_queue", arguments: { repo: "photocraft" } } }) as { result: { isError?: boolean; content: { text: string }[] } };
  assert.notEqual(r.result.isError, true, r.result.content[0]!.text);
  const { prs } = data(r.result.content[0]!.text) as { prs: { item: string; approvedBy: string | null }[] };
  return Object.fromEntries(prs.map((p) => [p.item, p.approvedBy]));
};

test("list_merge_queue shows a viewer who approved a queued PR, and no approver for a quiet one", async () => {
  // A maintainer sees the approver of both, so the viewer's blank on the quiet PR comes from its veil, not from the role.
  assert.deepEqual(await approvers(as("mia", "maintainer")), { "photocraft#1": "mira", "photocraft#2": "mira" });
  assert.deepEqual(await approvers(as("vic", "viewer")), { "photocraft#1": "mira", "photocraft#2": null });
});
