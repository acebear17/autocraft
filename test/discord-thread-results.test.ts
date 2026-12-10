// A thread that follows several items shows their work in one status message, edited in place; it gets a new post only for a
// question (once per text) and for a finish.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { insertQuestion, loadItemRow, openQuestion, withdrawQuestion, writeItemRow } from "../src/data/item/index.ts";
import type { Goal, State } from "../src/item/contract.ts";
import { DiscordKeys } from "../src/discord/keys.ts";
import { ThreadResults } from "../src/discord/results.ts";
import { RestError, THREAD_ARCHIVED, UNKNOWN_MESSAGE, type EditBody, type MessageBody } from "../src/discord/rest.ts";
import { follow, threadTarget } from "../src/discord/threads.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";
import { coreOn, coreRows } from "./helpers/core.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "discord-thread-results-"));
const db = await connectDb(join(dir, "d.db"));
const keys = new DiscordKeys("k".repeat(40));
after(async () => {
  await db.close();
  rmSync(dir, { recursive: true, force: true });
});

class FakeRest {
  created: { id: string; channelId: string; body: MessageBody }[] = [];
  edits: { channelId: string; messageId: string; body: EditBody }[] = [];
  /** Message ids Discord no longer has. */
  gone = new Set<string>();
  /** Message ids whose edit Discord refuses, with the error code. */
  refuse = new Map<string, number>();
  async createMessage(channelId: string, body: MessageBody) {
    const id = `m${this.created.length + 1}`;
    this.created.push({ id, channelId, body });
    return { id };
  }
  async editMessage(channelId: string, messageId: string, body: EditBody) {
    if (this.gone.has(messageId)) throw new RestError(404, "Unknown Message", UNKNOWN_MESSAGE);
    const code = this.refuse.get(messageId);
    if (code !== undefined) throw new RestError(403, "Refused", code);
    this.edits.push({ channelId, messageId, body });
  }
}

const REPO = "texturecraft";
const at = (): string => new Date().toISOString();
/**
 * Puts the item in `state` toward `goal`; with `q`, asks it a question recommending to fix `fix` and with those blocking parts. The
 * other parts are follow-ups (listed), `dropped` ones excepted; `retitle` changes their titles.
 */
const put = async (number: number, state: State, o: { goal?: Goal; q?: { fix: number[]; blocking: number[]; planned?: number[]; dropped?: number[]; retitle?: string } } = {}): Promise<void> => {
  const item = { repo: REPO, number }, q = o.q;
  const row = (await loadItemRow(db, item))!;
  const parts = [1, 2, 3].map((n) => {
    const blocking = q?.blocking.includes(n) ?? false;
    const state = q?.dropped?.includes(n) ? "dropped" as const : blocking || !q || q.planned?.includes(n) ? "planned" as const : "listed" as const;
    return { n, title: blocking ? `Part ${n}` : `Part ${n}${q?.retitle ?? ""}`, source: "review" as const, blocking, state };
  });
  const goal = ["merged", "closed"].includes(state) ? null : o.goal ?? "review";
  assert.ok(await writeItemRow(db, { ...row, state, goal, started: { login: "nora", at: at(), via: "discord" }, wait: null, parked: null, parts }, row.version));
  const open = await openQuestion(db, item);
  if (open) await withdrawQuestion(db, open.id, "reseeded", at());
  if (q) await insertQuestion(db, {
    item, kind: "recommendation", text: "Recommendation", recommendation: [{ word: "fix", parts: q.fix }, { word: "merge", fullReview: false }], options: [],
    cause: { kind: "recommendation", head: `sha${number}`, taskId: null }, taskId: null, askedAt: at(), inbox: ["nora"],
  });
};

let thread = 0;
/** A new thread that follows `numbers`, and the thread results with their fake rest. */
const followed = async (numbers: number[]): Promise<{ rest: FakeRest; results: ThreadResults; channelId: string }> => {
  const channelId = `th${++thread}`;
  await follow(db, keys, {
    targetHash: threadTarget(keys, channelId), channelHash: keys.hash("channel", "c1"), target: { kind: "thread", guildId: "g1", channelId, messageId: `cmd${thread}` },
    author: keys.hash("author", "u1"), items: numbers.map((number) => ({ repo: REPO, number })), command: "review", login: "nora", at: at(),
  });
  const rest = new FakeRest();
  return { rest, results: new ThreadResults({ db, keys, rest, log: (l) => assert.fail(l), summarize: async () => null }), channelId };
};
const text = (b: { content?: string | null }): string => b.content ?? "";

before(async () => {
  await coreOn(db);
  await db.run(db.k.insertInto("tracked_repos").values([{ name: REPO }]).onConflict((oc) => oc.doNothing()));
  await putRepos(db, [{ name: REPO, owner: "storytold", visibility: "public" }]);
  for (const n of [1, 2, 3, 4, 5, 6, 7, 8]) {
    await db.run(db.k.insertInto("items").values({ repo: REPO, number: n, kind: "pr", state: "OPEN", title: `Change ${n}`, body: "", head_oid: `sha${n}`, url: `https://github.com/storytold/${REPO}/pull/${n}` }));
  }
  await coreRows(db);
});

test("status changes of several items edit one status message and post nothing new", async () => {
  for (const n of [1, 2, 3]) await put(n, "working");
  const { rest, results } = await followed([1, 2, 3]);
  await results.sync();
  assert.equal(rest.created.length, 1, "the first pass posts the status message");
  const status = rest.created[0]!;
  for (const n of [1, 2, 3]) assert.ok(text(status.body).includes(`${REPO}#${n}`), text(status.body));

  const steps: [number, State][] = [[1, "asking"], [2, "asking"], [1, "working"], [3, "asking"], [2, "working"]];
  let edits = 0;
  for (const [n, state] of steps) {
    await put(n, state);
    await results.sync();
    assert.equal(rest.created.length, 1, `no new message after #${n} turns ${state}`);
    assert.ok(rest.edits.length > edits, `the status message is edited after #${n} turns ${state}`);
    edits = rest.edits.length;
  }
  assert.ok(rest.edits.every((e) => e.messageId === status.id));
  const last = text(rest.edits.at(-1)!.body);
  assert.equal(last.split("\n").length, 3, last);
  assert.notEqual(last, text(status.body), "the edits carry the current lines");

  // Discord no longer has the message: it is posted anew, and that one is edited after.
  rest.gone.add(status.id);
  await put(1, "asking");
  await results.sync();
  assert.equal(rest.created.length, 2);
  await put(1, "working");
  await results.sync();
  assert.equal(rest.created.length, 2);
  assert.equal(rest.edits.at(-1)!.messageId, rest.created[1]!.id);
});

test("a question is posted once; asked again unchanged it posts nothing, changed it posts again", async () => {
  await put(4, "working");
  const { rest, results } = await followed([4]);
  await results.sync();
  const statusPosts = rest.created.length;
  const questions = () => rest.created.slice(statusPosts);

  const q = { fix: [1, 2, 3], blocking: [1] };
  await put(4, "asking", { q });
  await results.sync();
  assert.equal(questions().length, 1, "the question is posted");
  const post = text(questions()[0]!.body);
  assert.ok(post.includes("Part 1") && !post.includes("Part 2"), `the blocking part is listed, the follow-ups only counted: ${post}`);

  // Back to work, then the same question again.
  await put(4, "working");
  await results.sync();
  await put(4, "asking", { q });
  await results.sync();
  assert.equal(questions().length, 1, "the same question is not posted again");

  // What the post does not show does not post it again: a follow-up's new title.
  await put(4, "asking", { q: { ...q, retitle: " reworded" } });
  await results.sync();
  assert.equal(questions().length, 1, "a follow-up's title is not in the post");

  // What it shows does: the count of follow-ups, a changed recommendation, changed blocking parts.
  await put(4, "asking", { q: { ...q, dropped: [3] } });
  await results.sync();
  assert.equal(questions().length, 2, "the follow-up count changed");
  assert.notEqual(text(questions()[1]!.body), post);
  await put(4, "asking", { q: { ...q, fix: [1, 2], dropped: [3] } });
  await results.sync();
  assert.equal(questions().length, 3);
  await put(4, "asking", { q: { fix: [1, 2], blocking: [1, 2], dropped: [3] } });
  await results.sync();
  assert.equal(questions().length, 4);
  await results.sync();
  assert.equal(questions().length, 4);
});

test("a planned part that does not block is shown in the question, a follow-up only counted", async () => {
  await put(8, "working");
  const { rest, results } = await followed([8]);
  await results.sync();
  await put(8, "asking", { q: { fix: [1, 2], blocking: [1], planned: [2] } });
  await results.sync();
  const post = rest.created.map((c) => text(c.body)).find((s) => s.includes(`${REPO}#8`) && s.includes("Part 1")) ?? "";
  assert.ok(post.includes("Part 1") && post.includes("Part 2") && !post.includes("Part 3"), post);
});

test("a refused edit of the status message does not hold back a question, and is tried again", async () => {
  await put(7, "working");
  const lines: string[] = [];
  const channelId = `th${++thread}`;
  await follow(db, keys, {
    targetHash: threadTarget(keys, channelId), channelHash: keys.hash("channel", "c1"), target: { kind: "thread", guildId: "g1", channelId, messageId: `cmd${thread}` },
    author: keys.hash("author", "u1"), items: [{ repo: REPO, number: 7 }], command: "review", login: "nora", at: at(),
  });
  const rest = new FakeRest();
  let now = Date.now();
  const results = new ThreadResults({ db, keys, rest, log: (l) => lines.push(l), summarize: async () => null, now: () => now });
  await results.sync();
  const status = rest.created[0]!;
  // Discord refuses edits (missing permissions, say); a post still goes through.
  rest.refuse.set(status.id, 50013);
  await put(7, "asking", { q: { fix: [1], blocking: [1] } });
  await results.sync();
  assert.equal(rest.created.length, 2, rest.created.map((c) => text(c.body)).join(" | "));
  assert.ok(lines.length > 0, "the refusal is logged");
  // Once edits work again, the status message is brought up to date.
  rest.refuse.clear();
  now += 24 * 3_600_000;
  await put(7, "asking", { q: { fix: [1], blocking: [1], retitle: "!" } });
  await results.sync();
  assert.ok(rest.edits.some((e) => e.messageId === status.id));
  assert.equal(rest.created.length, 2);
});

test("a status change in an archived thread posts the status message anew, and later changes edit that one", async () => {
  await put(8, "working");
  const lines: string[] = [];
  const channelId = `th${++thread}`;
  await follow(db, keys, {
    targetHash: threadTarget(keys, channelId), channelHash: keys.hash("channel", "c1"), target: { kind: "thread", guildId: "g1", channelId, messageId: `cmd${thread}` },
    author: keys.hash("author", "u1"), items: [{ repo: REPO, number: 8 }], command: "review", login: "nora", at: at(),
  });
  const rest = new FakeRest();
  const results = new ThreadResults({ db, keys, rest, log: (l) => lines.push(l), summarize: async () => null });
  await results.sync();
  const mine = () => rest.created.filter((c) => c.channelId === channelId);
  const status = mine()[0]!;
  rest.refuse.set(status.id, THREAD_ARCHIVED);
  await put(8, "asking");
  await results.sync();
  assert.equal(mine().length, 2, "the status message is posted anew, which reopens the thread");
  assert.deepEqual(lines, [], "an archived thread is no failure");
  await put(8, "working");
  await results.sync();
  assert.equal(mine().length, 2);
  assert.equal(rest.edits.filter((e) => e.channelId === channelId).at(-1)!.messageId, mine()[1]!.id);
});

test("a merge posts once, however the merged item's status changes after", async () => {
  await put(5, "working");
  await put(6, "working");
  const { rest, results } = await followed([5, 6]);
  await results.sync();
  const before = rest.created.length;
  await put(5, "merged");
  await results.sync();
  await results.sync();
  await put(6, "asking");
  await results.sync();
  const posts = rest.created.slice(before);
  assert.equal(posts.length, 1, posts.map((p) => text(p.body)).join(" | "));
  assert.ok(text(posts[0]!.body).includes(`${REPO}#5`));

  // A thread that starts following an item already merged posts no finish for it.
  const late = await followed([5]);
  await late.results.sync();
  await late.results.sync();
  assert.equal(late.rest.created.length, 1, "only the status message");
});
