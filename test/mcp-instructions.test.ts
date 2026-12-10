// The MCP instructions tell an agent to act with the command tool only where that tool is offered: a credential that sends no
// commands (a read-only token, or a user who does not steer) neither lists `command` nor is told to call it, and still gets the
// reading steps.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { handleMcp, type McpEnv } from "../src/dash/mcp/index.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { SCRATCH } from "./scratch.ts";

mkdirSync(SCRATCH, { recursive: true });
const db = await connectDb(join(mkdtempSync(join(SCRATCH, "mcp-instructions-")), "t.db"));

const env = (role: string, canAnswer: boolean): McpEnv => ({
  db, baseUrl: null, credential: "connector", canAnswer, expensive: () => 0, commandItems: () => 0,
  user: async () => ({ login: "mia", role, canWrite: async () => true, canRead: async () => true }) as never,
});

async function connect(e: McpEnv): Promise<{ instructions: string; tools: string[] }> {
  const init = await handleMcp(e, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }) as { result: { instructions: string } };
  const list = await handleMcp(e, { jsonrpc: "2.0", id: 2, method: "tools/list" }) as { result: { tools: { name: string }[] } };
  return { instructions: init.result.instructions, tools: list.result.tools.map((t) => t.name) };
}

// Phrases that only make sense with the command tool; the base text's "a command in plain words" describes AutoCraft, not the tool.
const COMMAND_TOOL = [/\bcommand sends\b/, /\bPass asked\b/, /\bpass head\b/];

test("a credential that sends no commands is not told to call command and is not offered it; one that sends commands gets both", async () => {
  for (const [who, e] of [["a read-only token", env("maintainer", false)], ["a viewer's command token", env("viewer", true)]] as const) {
    const { instructions, tools } = await connect(e);
    for (const phrase of COMMAND_TOOL) assert.doesNotMatch(instructions, phrase, `${who} is told about the command tool`);
    assert.ok(!tools.includes("command"), `${who} is offered command`);
    assert.match(instructions, /get_item/, `${who} keeps the reading steps`);
    assert.match(instructions, /my_items/);
  }
  const { instructions, tools } = await connect(env("maintainer", true));
  for (const phrase of COMMAND_TOOL) assert.match(instructions, phrase, "a command token is told how to act");
  assert.ok(tools.includes("command"));
  assert.match(instructions, /get_item/);
});
