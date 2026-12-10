// The item page's log: history lines, tasks with their runs, AutoCraft's GitHub writes and the mirror's comments come back oldest
// first, a person's command once (not again as their GitHub comment), cost per run and for the item, and no staff text for viewers.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { addNotes, noteAudience, noteParticipants, unreadNotes, unrepliedMessages } from "../src/data/item/index.ts";
import { itemEvents } from "../src/dash/api/v2/events.ts";
import { itemResponse, notesRead } from "../src/dash/api/v2/item.ts";
import type { ItemEntry } from "../src/dash/api/v2/shapes.ts";
import type { Req } from "../src/dash/types.ts";
import { T0, world, type World } from "./world-db.ts";

let current: World | null = null;
afterEach(() => current?.close());

const as = (login: string, role: "viewer" | "operator"): Req => ({
  method: "GET", path: "", params: {}, query: new URLSearchParams(), form: new URLSearchParams(),
  user: { login, role, canWrite: async () => role === "operator", canRead: async () => true }, csrf: "", nonce: "",
});
const at = (minute: number) => new Date(Date.parse(T0) + minute * 60_000).toISOString();

test("an item's log lists its history, tasks, writes and comments in order, with run and item cost, and no staff text for viewers", async () => {
  const w = (current = await (await world()).repo());
  await w.pr(1);
  const run = (sql: string, ...args: (string | number | null)[]) => w.db.prepare(sql).run(...args);
  await run("INSERT INTO item_state (repo, number, kind, state, updated_at) VALUES ('app', 1, 'pr', 'working', ?)", T0);
  const line = "INSERT INTO item_events (repo, number, at, kind, event_key, actor, via, data, state_after, line) VALUES ('app', 1, ?, ?, ?, ?, ?, ?, 'working', ?)";
  await run(line, at(1), "command", "request:github:comment:555", "op", "github", JSON.stringify({ kind: "command", text: "review and merge" }), "Started by op: full review, then merge.");
  await run(line, at(9), "run-lost", "run-lost:2", null, null, "{}", "Task 1 lost (workspace): pod evicted at node-7");
  await run("INSERT INTO tasks (id, repo, number, kind, scope, state, outcome, result, requested_by, requested_via, created_at, ended_at) VALUES (1, 'app', 1, 'review', 'full', 'done', 'replied', ?, 'op', 'github', ?, ?)",
    JSON.stringify({ summary: "one blocking problem" }), at(2), at(20));
  await run("INSERT INTO tasks (id, repo, number, kind, scope, state, outcome, created_at, ended_at) VALUES (2, 'app', 1, 'review', 'delta', 'done', 'replied', ?, ?)", at(30), at(31));
  const tryRow = "INSERT INTO task_runs (task_id, try, runner_login, claimed_at, ended_at, end_kind, outcome, layer, error, turns, cost) VALUES (?, 1, 'op', ?, ?, ?, ?, ?, ?, ?, ?)";
  await run(tryRow, 1, at(3), at(8), "infra", null, "workspace", "pod evicted at node-7", 2, 0.25);
  await run(tryRow, 1, at(10), at(20), "outcome", "replied", null, null, 9, 0.5);
  await run(tryRow, 2, at(30), at(31), "outcome", "replied", null, null, 3, 1);
  await run("INSERT INTO audit (at, login, action, target, details) VALUES (?, 'pipeline', 'review-post', 'app#1', ?)", at(21), JSON.stringify({ identity: "user:op", state: "done", url: "https://github.com/o/app/pull/1#pullrequestreview-9" }));
  await run("INSERT INTO audit (at, login, action, target, details) VALUES (?, 'op', 'answer', 'app#1', '{}')", at(22));
  const comment = "INSERT INTO comments (repo, number, id, kind, author, created_at, body, url) VALUES ('app', 1, ?, 'comment', ?, ?, ?, ?)";
  await run(comment, "C1", "op", at(1), "@app review and merge", "https://github.com/o/app/pull/1#issuecomment-555");
  await run(comment, "C2", "lee", at(25), "thanks", "https://github.com/o/app/pull/1#issuecomment-556");

  const item = { repo: "app", number: 1 };
  const staff = await itemEvents(w.db, as("op", "operator"), item, { before: null, limit: 50 });
  const ids = staff.entries.map((e) => e.id);
  const times = staff.entries.map((e) => e.at);
  assert.deepEqual(times, [...times].sort(), "oldest first");
  assert.equal(staff.entries.filter((e) => e.kind === "said").length, 1);
  assert.ok(!ids.includes("cC1"), "the command's GitHub comment is the command's entry, not listed again");
  assert.ok(ids.includes("cC2"));
  assert.ok(!staff.entries.some((e) => e.line.includes("answer")), "audit rows that are not GitHub writes are left out");
  const review = staff.entries.find((e): e is Extract<ItemEntry, { kind: "task" }> => e.id === "t1")!;
  assert.deepEqual(review.runs.map((r) => r.cost), [0.25, 0.5]);
  assert.equal(review.cost, 0.75);
  assert.ok(review.runs[0]!.durationMs! > 0);
  assert.equal(staff.cost, 1.75, "the item's cost is every run's");
  const write = staff.entries.find((e) => e.kind === "write")!;
  assert.equal(write.kind === "write" && write.as, "op");
  assert.match(JSON.stringify(staff), /pod evicted/);
  assert.match(JSON.stringify(staff), /one blocking problem/);

  const viewer = await itemEvents(w.db, as("vic", "viewer"), item, { before: null, limit: 50 });
  assert.equal(viewer.cost, staff.cost);
  assert.doesNotMatch(JSON.stringify(viewer), /pod evicted|one blocking problem/, "viewers get no failure text or task output");
  assert.ok(viewer.entries.some((e) => e.kind === "task" && e.runs.length === 2), "viewers still see the runs");

  // Pages: the latest two, then the rest before them, with nothing repeated or skipped.
  const last = await itemEvents(w.db, as("op", "operator"), item, { before: null, limit: 2 });
  assert.deepEqual(last.entries.map((e) => e.id), ids.slice(-2));
  const [cAt, ...cId] = last.older!.split("|");
  const rest = await itemEvents(w.db, as("op", "operator"), item, { before: { at: cAt!, id: cId.join("|") }, limit: 50 });
  assert.deepEqual([...rest.entries, ...last.entries].map((e) => e.id), ids);
  assert.equal(rest.older, null);
});

test("a dashboard message shows its reply under it once the reply comes, and a note shows whom it is to", async () => {
  const w = (current = await (await world()).repo());
  await w.pr(1);
  const run = (sql: string, ...args: (string | number | null)[]) => w.db.prepare(sql).run(...args);
  await run("INSERT INTO item_state (repo, number, kind, state, updated_at) VALUES ('app', 1, 'pr', 'working', ?)", T0);
  const line = "INSERT INTO item_events (repo, number, at, kind, event_key, actor, via, data, state_after, line) VALUES ('app', 1, ?, ?, ?, ?, ?, ?, 'working', ?)";
  await run(line, at(1), "message", "msg:1", "op", "dashboard", JSON.stringify({ kind: "message", text: "why is CI red?" }), "op: why is CI red?");
  await run(line, at(2), "note", "note:1", "op", "dashboard", JSON.stringify({ kind: "note", text: "@lee can you look", to: ["lee"] }), "op: @lee can you look");
  const item = { repo: "app", number: 1 };
  const said = async () => (await itemEvents(w.db, as("op", "operator"), item, { before: null, limit: 50 })).entries.filter((e): e is Extract<ItemEntry, { kind: "said" }> => e.kind === "said");

  const before = await said();
  assert.deepEqual(before.map((e) => [e.text, e.waiting, e.to]), [["why is CI red?", true, null], ["@lee can you look", false, ["lee"]]]);
  await run(line, at(3), "reply", "reply:1", null, null, JSON.stringify({ kind: "reply", to: "msg:1", text: "A clippy warning fails the build." }), "A clippy warning fails the build.");
  const after = await itemEvents(w.db, as("op", "operator"), item, { before: null, limit: 50 });
  const message = after.entries.find((e) => e.kind === "said" && e.text === "why is CI red?");
  assert.equal(message?.kind === "said" && message.reply, "A clippy warning fails the build.");
  assert.equal(message?.kind === "said" && message.waiting, false);
  assert.ok(!after.entries.some((e) => e.kind === "event" && e.event === "reply"), "the reply is the message's, not an entry of its own");
});

test("reading an item leaves its notes unread until the pane says they were seen, and a note reaches only people who may read the item", async () => {
  const w = (current = await (await world()).repo());
  await w.pr(1);
  await w.acting("op");
  await w.db.prepare("INSERT INTO access (login, role) VALUES ('vic', 'viewer')").run();
  await w.db.prepare("INSERT INTO item_state (repo, number, kind, state, updated_at) VALUES ('app', 1, 'pr', 'working', ?)").run(T0);
  const item = { repo: "app", number: 1 };
  assert.deepEqual(await noteAudience(w.db, "app", ["OP", "vic", "stranger"], false), { to: ["op", "vic"], refused: ["stranger"] });
  assert.deepEqual(await noteAudience(w.db, "app", ["op", "vic"], true), { to: ["op"], refused: ["vic"] }, "a viewer may not read a quiet item");

  await addNotes(w.db, { item, from: "vic", to: ["op"], text: "@op look", at: at(1) });
  assert.deepEqual(await noteParticipants(w.db, item), ["op"], "only people with write access join the question inbox");
  const op = as("op", "operator");
  await itemResponse(w.db, op, item);
  assert.equal((await unreadNotes(w.db, "op")).length, 1, "reading the item marks nothing");
  assert.deepEqual(await notesRead(w.db, { ...op, method: "POST", params: { repo: "app", n: "1" } }), { read: 1 });
  assert.equal((await unreadNotes(w.db, "op")).length, 0);
});

test("a message whose reading was lost says what its reading ran when the same person's command followed it", async () => {
  const w = (current = await (await world()).repo());
  await w.pr(1);
  const run = (sql: string, ...args: (string | number | null)[]) => w.db.prepare(sql).run(...args);
  await run("INSERT INTO item_state (repo, number, kind, state, updated_at) VALUES ('app', 1, 'pr', 'working', ?)", T0);
  const line = "INSERT INTO item_events (repo, number, at, kind, event_key, actor, via, data, state_after, line) VALUES ('app', 1, ?, ?, ?, ?, 'dashboard', ?, 'working', ?)";
  await run(line, at(1), "message", "message:a", "op", JSON.stringify({ kind: "message", text: "get this in" }), "op: get this in");
  await run(line, at(2), "command", null, "op", JSON.stringify({ kind: "command", text: "get this in" }), "Approved for merge by op.");
  await run(line, at(3), "message", "message:b", "op", JSON.stringify({ kind: "message", text: "why red?" }), "op: why red?");
  const lost = await unrepliedMessages(w.db, { since: at(0), before: at(10) });
  assert.deepEqual(lost.map((m) => [m.key, m.ran]), [["message:a", "Approved for merge by op."], ["message:b", null]]);
});

test("a running try shows the tool calls its workspace made since the claim, not seeding or earlier calls; an ended try shows none", async () => {
  const w = (current = await (await world()).repo());
  await w.pr(1);
  const run = (sql: string, ...args: (string | number | null)[]) => w.db.prepare(sql).run(...args);
  await run("INSERT INTO item_state (repo, number, kind, state, updated_at) VALUES ('app', 1, 'pr', 'working', ?)", T0);
  await run("INSERT INTO tasks (id, repo, number, kind, scope, state, created_at) VALUES (1, 'app', 1, 'review', 'full', 'running', ?)", at(1));
  await run("INSERT INTO task_runs (task_id, try, runner_login, claimed_at, workspace_id, turns, cost) VALUES (1, 1, 'op', ?, '7', 0, 0)", at(2));
  const call = "INSERT INTO workspace_calls (workspace_id, tool, state, created_at) VALUES (?, ?, 'done', ?)";
  await run(call, 7, "seed", at(3));
  await run(call, 7, "run", at(4));
  await run(call, 7, "run", at(5));
  await run(call, 7, "run", at(0));
  await run(call, 8, "run", at(5));
  const r = await itemEvents(w.db, as("op", "operator"), { repo: "app", number: 1 }, { before: null, limit: 50 });
  const task = r.entries.find((e): e is Extract<ItemEntry, { kind: "task" }> => e.id === "t1")!;
  assert.equal(task.runs[0]!.toolCalls, 2);
  await run("UPDATE task_runs SET ended_at = ?, end_kind = 'outcome', outcome = 'replied'", at(9));
  const done = await itemEvents(w.db, as("op", "operator"), { repo: "app", number: 1 }, { before: null, limit: 50 });
  assert.equal((done.entries.find((e): e is Extract<ItemEntry, { kind: "task" }> => e.id === "t1")!).runs[0]!.toolCalls, undefined);
});
