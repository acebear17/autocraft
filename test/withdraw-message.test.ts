// Withdrawing a message on a real database: the work it asked for that still waits for a Task Runner is cancelled and the item
// is planned again into a state of its own (no stall behind the cancelled task); work a Task Runner already runs is refused and
// keeps running, and only the sender or an operator may withdraw.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { request } from "../src/commands/request.ts";
import { withdraw } from "../src/commands/withdraw.ts";
import { itemEvents } from "../src/dash/api/v2/events.ts";
import { handleMcp, type McpEnv } from "../src/dash/mcp/index.ts";
import type { Req } from "../src/dash/types.ts";
import { liveTasks, moveTask } from "../src/data/task/index.ts";
import { coreOn, coreRows } from "./helpers/core.ts";
import { T0, world, type World } from "./world-db.ts";

let current: World | null = null;
afterEach(() => current?.close());

const ITEM = { repo: "app", number: 1 };
const SENT = new Date(Date.parse(T0) + 60 * 60_000).toISOString();
const as = (login: string): Req => ({
  method: "GET", path: "", params: {}, query: new URLSearchParams(), form: new URLSearchParams(),
  user: { login, role: "maintainer", canWrite: async () => true, canRead: async () => true }, csrf: "", nonce: "",
});

test("a queued message is withdrawn and the item re-plans; one whose work runs is refused", async () => {
  const w = (current = await (await world()).repo());
  await w.pr(1);
  await coreOn(w.db);
  await coreRows(w.db);
  const ask = async (text: string) => {
    const r = await request(w.db, { actor: { login: "op", githubId: null }, on: ITEM, items: [], text, via: "dashboard" }, { readers: false, store: { refusal: async () => null }, now: () => SENT });
    assert.equal(r.kind, "applied");
    return r.kind === "applied" ? r.said : "";
  };
  const state = async () => String((await w.db.prepare("SELECT state FROM item_state WHERE repo = 'app' AND number = 1").get())?.state);
  const idle = await state();

  const first = await ask("ask why does the export drop the alpha channel?");
  const [queued] = await liveTasks(w.db, ITEM);
  assert.equal(queued?.state, "queued");
  assert.notEqual(await state(), idle, "the queued question holds the item");
  const before = await itemEvents(w.db, as("op"), ITEM, { before: null, limit: 50 });
  assert.ok(before.entries.some((e) => e.kind === "said" && e.key === first && e.withdrawable), "the sender sees Withdraw on it");
  const other = await itemEvents(w.db, as("lee"), ITEM, { before: null, limit: 50 });
  assert.ok(!other.entries.some((e) => e.kind === "said" && e.withdrawable), "another maintainer does not");
  assert.equal((await withdraw(w.db, { item: ITEM, said: first, login: "lee", operator: false, via: "dashboard" })).ok, false);

  const done = await withdraw(w.db, { item: ITEM, said: first, login: "op", operator: false, via: "dashboard" });
  assert.ok(done.ok, done.line);
  assert.deepEqual(await liveTasks(w.db, ITEM), [], "the queued task is cancelled");
  assert.equal(await state(), idle, "the item is planned again without it");
  const after = await itemEvents(w.db, as("op"), ITEM, { before: null, limit: 50 });
  const said = after.entries.find((e) => e.kind === "said" && e.key === first);
  assert.ok(said?.kind === "said" && said.withdrawnBy === "op" && !said.withdrawable, "the chat shows it withdrawn");

  const second = await ask("ask is the 4 GiB case covered?");
  const [running] = await liveTasks(w.db, ITEM);
  assert.ok(running && (await moveTask(w.db, running.id, ["queued"], { state: "running", at: SENT })), "a Task Runner takes it");
  const refused = await withdraw(w.db, { item: ITEM, said: second, login: "op", operator: false, via: "dashboard" });
  assert.equal(refused.ok, false);
  assert.match(refused.line, /cannot be withdrawn/);
  assert.equal((await liveTasks(w.db, ITEM))[0]?.state, "running", "running work goes on");
});

test("withdraw_message without a key lists the messages whose work waits when there are several, and withdraws only the one named", async () => {
  const w = (current = await (await world()).repo());
  await w.pr(1);
  await coreOn(w.db);
  await coreRows(w.db);
  const ask = async (text: string) => {
    const r = await request(w.db, { actor: { login: "op", githubId: null }, on: ITEM, items: [], text, via: "dashboard" }, { readers: false, store: { refusal: async () => null }, now: () => SENT });
    assert.equal(r.kind, "applied");
    return r.kind === "applied" ? r.said : "";
  };
  const env: McpEnv = {
    db: w.db, baseUrl: null, credential: "runner", canAnswer: true, expensive: () => 0, commandItems: () => 0,
    user: async () => ({ login: "op", role: "maintainer", canWrite: async () => true, canRead: async () => true }) as never,
  };
  const call = async (args: object) => {
    const r = await handleMcp(env, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "withdraw_message", arguments: args } }) as { result: { isError?: boolean; content: { text: string }[] } };
    return { isError: r.result.isError === true, text: r.result.content[0]!.text };
  };
  const queued = async () => (await liveTasks(w.db, ITEM)).filter((x) => x.state === "queued").length;

  const first = await ask("ask why does the export drop the alpha channel?");
  const second = await ask("ask is the 4 GiB case covered?");
  const waiting = await queued();
  assert.ok(waiting >= 2, "both questions wait for a Task Runner");

  const listed = await call({ item: "app#1" });
  assert.equal(listed.isError, true);
  assert.ok(listed.text.includes(first) && listed.text.includes(second), listed.text);
  assert.equal(await queued(), waiting, "nothing is withdrawn until one is named");

  const named = await call({ item: "app#1", message: first });
  assert.equal(named.isError, false, named.text);
  assert.ok(await queued() < waiting, "the named message's work is cancelled");
  const left = await queued();
  assert.ok(left > 0, "the other message's work still waits");

  const one = await call({ item: "app#1" });
  assert.equal(one.isError, false, one.text);
  assert.equal(await queued(), 0, "with one message waiting, it is withdrawn without its key");
});
