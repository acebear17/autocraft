// The command-item budget on a real database: command and run_skill charge each item of a batch, dry runs too, before any of
// them is read or applied, so a batch over the budget applies nothing.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { itemEvents } from "../src/dash/api/v2/events.ts";
import { handleMcp, type McpEnv } from "../src/dash/mcp/index.ts";
import { TokenBucket } from "../src/dash/server/limits.ts";
import type { Req } from "../src/dash/types.ts";
import { coreOn, coreRows } from "./helpers/core.ts";
import { world, type World } from "./world-db.ts";

let current: World | null = null;
afterEach(() => current?.close());

const as = (login: string): Req => ({
  method: "GET", path: "", params: {}, query: new URLSearchParams(), form: new URLSearchParams(),
  user: { login, role: "maintainer", canWrite: async () => true, canRead: async () => true }, csrf: "", nonce: "",
});

test("a batch uses up the login's command-item budget, and a batch refused for it applies none of its items", async () => {
  const w = (current = await (await (await world()).repo()).acting("op"));
  for (const n of [1, 2, 3, 4, 5]) await w.issue(n);
  await coreOn(w.db);
  await coreRows(w.db);
  // A burst of 3 that refills far slower than the test runs.
  const budget = new TokenBucket(3, 1e-6);
  const env: McpEnv = {
    db: w.db, baseUrl: null, credential: "runner", canAnswer: true, expensive: () => 0, commandItems: (n) => budget.take("op", n),
    user: async () => ({ login: "op", role: "maintainer", canWrite: async () => true, canRead: async () => true }) as never,
  };
  const call = async (name: string, args: object) => {
    const r = await handleMcp(env, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) as { result: { isError?: boolean; content: { text: string }[] } };
    return { isError: r.result.isError === true, text: r.result.content[0]!.text };
  };
  const state = async (n: number) => String((await w.db.prepare("SELECT state FROM item_state WHERE repo = 'app' AND number = ?").get(n))?.state);
  const events = async (n: number) => (await itemEvents(w.db, as("op"), { repo: "app", number: n }, { before: null, limit: 50 })).entries.length;

  const before3 = await state(3);
  const sent = await call("command", { items: ["app#1", "app#2", "app#3"], text: "hold" });
  assert.equal(sent.isError, false, sent.text);
  assert.notEqual(await state(3), before3, "the batch within the budget is applied");

  const kept = { s4: await state(4), s5: await state(5), e4: await events(4), e5: await events(5) };
  const dry = await call("command", { items: ["app#4"], text: "hold", dry_run: true });
  assert.equal(dry.isError, true, "a dry run counts too");
  assert.match(dry.text, /wait \d+ seconds/);
  const refused = await call("command", { items: ["app#4", "app#5"], text: "hold" });
  assert.equal(refused.isError, true, refused.text);
  assert.match(refused.text, /wait \d+ seconds/);
  const skill = await call("run_skill", { items: ["app#4", "app#5"], skill: "hold" });
  assert.equal(skill.isError, true, skill.text);
  assert.deepEqual({ s4: await state(4), s5: await state(5), e4: await events(4), e5: await events(5) }, kept, "nothing of the refused batches is applied");
  const listing = await call("run_skill", { item: "app#4" });
  assert.equal(listing.isError, false, "listing the skills sends nothing and is not charged");
});

test("items listed in the command text are charged too, and a list over the budget applies none of them", async () => {
  const w = (current = await (await (await world()).repo()).acting("op"));
  for (const n of [1, 2, 3, 4, 5]) await w.issue(n);
  await coreOn(w.db);
  await coreRows(w.db);
  const budget = new TokenBucket(3, 1e-6);
  const env: McpEnv = {
    db: w.db, baseUrl: null, credential: "runner", canAnswer: true, expensive: () => 0, commandItems: (n) => budget.take("op", n),
    user: async () => ({ login: "op", role: "maintainer", canWrite: async () => true, canRead: async () => true }) as never,
  };
  const call = async (args: object) => {
    const r = await handleMcp(env, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "command", arguments: args } }) as { result: { isError?: boolean; content: { text: string }[] } };
    return { isError: r.result.isError === true, text: r.result.content[0]!.text };
  };
  const state = async (n: number) => String((await w.db.prepare("SELECT state FROM item_state WHERE repo = 'app' AND number = ?").get(n))?.state);
  const kept = [await state(2), await state(3), await state(4), await state(5)];
  // One item is given, four are listed in the text: the three beyond the one charged do not fit what is left.
  const listed = await call({ item: "app#1", text: "hold: app#2, app#3, app#4, app#5" });
  assert.equal(listed.isError, true, listed.text);
  assert.match(listed.text, /wait \d+ seconds/);
  assert.deepEqual([await state(2), await state(3), await state(4), await state(5)], kept, "none of the listed items is applied");
});
