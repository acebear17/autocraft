// create_token never makes a token that may do more than the credential asking: only a Connector token makes one, a read-only
// one makes read-only tokens only, and no token outlives 90 days. The token it makes is listed and can be revoked.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { handleMcp, type McpEnv } from "../src/dash/mcp/index.ts";
import { createToken, listTokens } from "../src/dash/mcp/tokens.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { SCRATCH } from "./scratch.ts";

mkdirSync(SCRATCH, { recursive: true });
const db = await connectDb(join(mkdtempSync(join(SCRATCH, "mcp-tokens-")), "t.db"));

const env = (canAnswer: boolean, credential: McpEnv["credential"] = "connector"): McpEnv => ({
  db, baseUrl: null, credential, canAnswer, expensive: () => 0, commandItems: () => 0,
  user: async () => ({ login: "mia", role: "maintainer", canWrite: async () => true, canRead: async () => true }) as never,
});
const call = (e: McpEnv, name: string, args: unknown) => handleMcp(e, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) as Promise<{ result: { isError?: boolean; content: { text: string }[] } }>;

test("a Task Runner credential makes no token; a read-only token makes only read-only tokens, a command token a command token", async () => {
  assert.equal((await call(env(true, "runner"), "create_token", { label: "laptop" })).result.isError, true);
  assert.equal((await call(env(false), "create_token", { label: "laptop", answer: true })).result.isError, true);
  assert.deepEqual(await listTokens(db, "mia", "connector"), []);

  const read = await call(env(false), "create_token", { label: "laptop" });
  assert.equal(read.result.isError, undefined);
  assert.match(read.result.content[0]!.text, /acmcp_/);
  assert.equal((await call(env(true), "create_token", { label: "agent", answer: true })).result.isError, undefined);
  const made = await listTokens(db, "mia", "connector");
  assert.deepEqual(made.map((t) => t.canAnswer).sort(), [false, true]);
  const latest = Date.now() + 90 * 24 * 3600_000;
  assert.ok(made.every((t) => Date.parse(t.expiresAt) <= latest), "a token outlives 90 days");

  const id = made.find((t) => !t.canAnswer)!.id;
  assert.equal((await call(env(true), "revoke_token", { id })).result.isError, undefined);
  assert.deepEqual((await listTokens(db, "mia", "connector")).map((t) => t.canAnswer), [true]);
});

test("a token made by a token ends no later than it, names it in the audit, and is revoked with it", async () => {
  const parentEnds = new Date(Date.now() + 3600_000).toISOString();
  const parent = await createToken(db, "zed", "parent", { canAnswer: true });
  const e = (token: McpEnv["token"]): McpEnv => ({ ...env(true), token, user: async () => ({ login: "zed", role: "maintainer", canWrite: async () => true, canRead: async () => true }) as never });
  const first = await call(e({ id: parent.row.id, expiresAt: parentEnds }), "create_token", { label: "child" });
  assert.equal(first.result.isError, undefined);
  const child = (await listTokens(db, "zed", "connector")).find((t) => t.label === "child")!;
  assert.equal(child.expiresAt, parentEnds, "capped at the parent's expiry");
  const second = await call(e({ id: child.id, expiresAt: child.expiresAt }), "create_token", { label: "grandchild" });
  assert.equal(second.result.isError, undefined);
  const grand = (await listTokens(db, "zed", "connector")).find((t) => t.label === "grandchild")!;
  const audits = await db.all(db.k.selectFrom("audit").select("details").where("action", "=", "mcp-token-create").where("login", "=", "zed"));
  assert.ok(audits.some((a) => JSON.parse(String(a.details)).parentId === parent.row.id), "the audit entry names the parent");
  assert.ok(Date.parse(grand.expiresAt) <= Date.parse(parentEnds));

  assert.equal((await call(e(undefined), "revoke_token", { id: parent.row.id })).result.isError, undefined);
  assert.deepEqual(await listTokens(db, "zed", "connector"), [], "the children went with the parent");
  assert.ok(!(await listTokens(db, "zed")).some((t) => t.id === grand.id));
});

test("revoke_token is listed and allowed only to a credential that sends commands", async () => {
  const listed = async (canAnswer: boolean) => ((await handleMcp(env(canAnswer), { jsonrpc: "2.0", id: 1, method: "tools/list" }) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name));
  assert.ok(!(await listed(false)).includes("revoke_token"));
  assert.ok((await listed(true)).includes("revoke_token"));
  assert.equal((await call(env(false), "revoke_token", { id: 1 })).result.isError, true);
});
