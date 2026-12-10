// The command tool when the command's write gave up on contention (a serializable write that conflicted SERIAL_TRIES times,
// after request()'s own retries): the person is told the command was not recorded and to send it again, not "server error".
import assert from "node:assert/strict";
import { test } from "node:test";
import { commandBusyLine } from "../src/commands/request.ts";
import { handleMcp, type McpEnv } from "../src/dash/mcp/index.ts";
import type { Db } from "../src/db/index.ts";
import { SerializationGaveUp } from "../src/db/write-mode.ts";

test("send_command answers a write that gave up on conflicts with the busy line, not a server error", async () => {
  // Every use of the database gives up as a contended serializable write does.
  const db = new Proxy({}, { get: () => { throw new SerializationGaveUp(8, new Error("could not serialize access due to read/write dependencies among transactions")); } }) as Db;
  const env: McpEnv = {
    db, baseUrl: null, credential: "connector", canAnswer: true, expensive: () => 0, commandItems: () => 0,
    user: async () => ({ login: "mira", role: "maintainer", canWrite: async () => true, canRead: async () => true }) as never,
  };
  const warn = console.warn;
  console.warn = () => {};
  try {
    const r = await handleMcp(env, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "command", arguments: { item: "app#1", text: "review and merge" } } }) as { result: { isError?: boolean; content: { text: string }[] } };
    assert.equal(r.result.isError, true);
    const text = r.result.content.map((c) => c.text).join("");
    assert.equal(text, commandBusyLine());
    assert.doesNotMatch(text, /server error/);
  } finally {
    console.warn = warn;
  }
});
