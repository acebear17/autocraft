// Review channels: a verified poster without write access gets their own pull requests and issues reviewed, once per head, within
// a daily limit, and nothing else runs for them; a maintainer's @-command in the channel still runs.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { AtCommands } from "../src/discord/at-commands.ts";
import { DiscordKeys } from "../src/discord/keys.ts";
import { createLinkCode, redeemLinkCode } from "../src/discord/links.ts";
import { Pings } from "../src/discord/pings.ts";
import { ReviewChannel, fitLines } from "../src/discord/review-channel.ts";
import type { CommandDef, DiscordRest, EditBody, MessageBody } from "../src/discord/rest.ts";
import type { Search } from "../src/discord/search.ts";
import { handleDispatch } from "../src/discord/store.ts";
import { linkProven } from "../src/data/access/index.ts";
import { addReviewStart } from "../src/data/discord/index.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";
import { coreOn, coreRows } from "./helpers/core.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "discord-review-"));
const db = await connectDb(join(dir, "d.db"));
const keys = new DiscordKeys("k".repeat(40));
after(async () => {
  await db.close();
  rmSync(dir, { recursive: true, force: true });
});

class FakeRest implements DiscordRest {
  sent: { channelId: string; body: MessageBody }[] = [];
  threads: { channelId: string; messageId: string; name: string; id: string }[] = [];
  async createMessage(channelId: string, body: MessageBody) { this.sent.push({ channelId, body }); return { id: `r${this.sent.length}` }; }
  async startThread(channelId: string, messageId: string, name: string) { const id = `t${this.threads.length + 1}`; this.threads.push({ channelId, messageId, name, id }); return { id }; }
  async editMessage() {}
  async deleteMessage() {}
  async interactionCallback() {}
  async editInteractionResponse(_a: string, _t: string, _b: EditBody) {}
  async overwriteGuildCommands(_a: string, _g: string, _c: CommandDef[]) {}
}

const rest = new FakeRest();
const review = new ReviewChannel({ db, keys, rest, log: (l) => assert.fail(l), baseUrl: "https://autocraft.example" });
const pings = new Pings({ db, keys, rest, search: {} as Search, log: (l) => assert.fail(l), review, commands: new AtCommands({ db, keys, rest, log: (l) => assert.fail(l) }) });
let ids = 0;
/** Posts `content` as `user` in `channel` and returns what the bot sent for it. */
const say = async (user: string, content: string, channel = "c1"): Promise<string> => {
  const before = rest.sent.length;
  const m = { id: `m${++ids}`, channel_id: channel, guild_id: "g1", content, type: 0, author: { id: user } };
  await handleDispatch(db, keys, "MESSAGE_CREATE", m);
  await pings.dispatch("MESSAGE_CREATE", m);
  await pings.idle();
  await db.settled();
  return rest.sent.slice(before).map((s) => s.body.content ?? "").join("\n");
};
const reviews = async (repo: string, number: number): Promise<number> =>
  (await db.all(db.k.selectFrom("main.tasks").select("id").where("repo", "=", repo).where("number", "=", number).where("kind", "=", "review"))).length;
const url = (repo: string, n: number) => `https://github.com/storytold/${repo}/pull/${n}`;

before(async () => {
  await coreOn(db);
  await db.run(db.k.insertInto("tracked_repos").values([{ name: "photocraft" }, { name: "hidden" }]).onConflict((oc) => oc.doNothing()));
  await putRepos(db, [{ name: "photocraft", owner: "storytold", visibility: "public" }, { name: "hidden", owner: "storytold", visibility: "private" }]);
  await db.run(db.k.insertInto("discord_channels").values([
    { channel_id: "c1", guild_id: "g1", guild_name: "G", name: "dev-testing", watched: 1, review: 1, parent_id: null },
    { channel_id: "th1", guild_id: "g1", guild_name: "G", name: "a thread", watched: 0, review: 0, parent_id: "c1" },
    { channel_id: "c2", guild_id: "g1", guild_name: "G", name: "general", watched: 1, review: 0, parent_id: null },
    // A review channel that is not watched, with a thread: only the review channel's own parent lookup reaches the thread's parent.
    { channel_id: "c3", guild_id: "g1", guild_name: "G", name: "reviews", watched: 0, review: 1, parent_id: null },
    { channel_id: "th3", guild_id: "g1", guild_name: "G", name: "a thread", watched: 0, review: 0, parent_id: "c3" },
  ]));
  const items: [string, number, string][] = [["photocraft", 4, "Olli"], ["photocraft", 5, "olli"], ["photocraft", 6, "someone"], ["hidden", 3, "olli"], ["photocraft", 8, "olli"], ["photocraft", 9, "nora"]];
  for (let n = 20; n < 23; n++) items.push(["photocraft", n, "pia"]);
  items.push(["photocraft", 10, "olli"], ["photocraft", 40, "vera"]);
  for (let n = 30; n < 34; n++) items.push(["photocraft", n, "quin"]);
  for (const [repo, number, author] of items) {
    await db.run(db.k.insertInto("items").values({ repo, number, kind: "pr", state: "OPEN", title: `Fix ${number}`, body: "", author, head_oid: `sha${number}`, url: url(repo, number) }));
  }
  await coreRows(db);
  // The outsiders: verified through the /verify pages only (no dashboard login, no access row, no write access).
  await linkProven(db, keys.hash("author", "u50"), "olli", new Date().toISOString());
  await linkProven(db, keys.hash("author", "u51"), "pia", new Date().toISOString());
  await linkProven(db, keys.hash("author", "u52"), "quin", new Date().toISOString());
  // The maintainer: a dashboard code link, an access row and write access.
  await db.run(db.k.insertInto("main.access").values({ login: "nora", role: "maintainer" }).onConflict((oc) => oc.doNothing()));
  await db.run(db.k.insertInto("main.settings").values({ key: "github_identity", value: "app" }).onConflict((oc) => oc.column("key").doUpdateSet({ value: "app" })));
  await db.run(db.k.insertInto("main.repo_permissions").values({ login: "nora", repo: "photocraft", permission: "write", checked_at: new Date().toISOString() }));
  const { code } = await createLinkCode(db, keys, "nora");
  assert.equal(await redeemLinkCode(db, keys, code, "u70"), "nora");
  // A viewer with a dashboard code link: the access row is no operator's or maintainer's, so the commands are refused and the post is a review post.
  await db.run(db.k.insertInto("main.access").values({ login: "vera", role: "viewer" }).onConflict((oc) => oc.doNothing()));
  assert.equal(await redeemLinkCode(db, keys, (await createLinkCode(db, keys, "vera")).code, "u71"), "vera");
  await pings.dispatch("READY", { user: { id: "100" } });
});

test("a verified poster's own pull request is reviewed once at its head, with no merge approval, and the answer is a thread under the post", async () => {
  const said = await say("u50", `could you look at this? ${url("photocraft", 4)}`);
  assert.equal(await reviews("photocraft", 4), 1);
  const row = await db.get(db.k.selectFrom("main.item_state").select(["goal", "approved_by", "started_by"]).where("repo", "=", "photocraft").where("number", "=", 4));
  assert.deepEqual([row?.goal, row?.approved_by, row?.started_by], ["review", null, "olli"]);
  assert.equal(rest.threads.at(-1)!.channelId, "c1");
  assert.ok(said.length > 0);

  const again = await say("u50", "photocraft#4");
  assert.equal(await reviews("photocraft", 4), 1, "the same head is not reviewed again");
  assert.match(again, /photocraft#4/);
  assert.match(again, /github\.com\/storytold\/photocraft/);
});

test("a post in a thread of a review channel is reviewed and answered in that thread", async () => {
  const before = rest.threads.length;
  await say("u50", "photocraft#5", "th1");
  assert.equal(await reviews("photocraft", 5), 1);
  assert.equal(rest.threads.length, before, "no thread is started inside a thread");
  assert.equal(rest.sent.at(-1)!.channelId, "th1");
});

test("a post in a thread of a review channel that is not watched is answered in that thread", async () => {
  const before = rest.threads.length;
  await say("u50", "photocraft#10", "th3");
  assert.equal(await reviews("photocraft", 10), 1);
  assert.equal(rest.threads.length, before, "no thread is started inside a thread");
  assert.equal(rest.sent.at(-1)!.channelId, "th3");
});

test("merge, other commands and free text from the poster run nothing", async () => {
  const fresh = new ReviewChannel({ db, keys, rest, log: (l) => assert.fail(l), baseUrl: "https://autocraft.example" });
  const own = new Pings({ db, keys, rest, search: {} as Search, log: (l) => assert.fail(l), review: fresh });
  const post = async (content: string): Promise<string> => {
    const before = rest.sent.length;
    const m = { id: `m${++ids}`, channel_id: "c1", guild_id: "g1", content, type: 0, author: { id: "u50" } };
    await own.dispatch("MESSAGE_CREATE", m);
    await own.idle();
    return rest.sent.slice(before).map((s) => s.body.content ?? "").join("\n");
  };
  const merge = await post("merge photocraft#8");
  assert.match(merge, /Only reviews/);
  for (const text of ["<@100> fix-up and merge photocraft#8", "urgent photocraft#8", "hold photocraft#8", "this channel is great"]) await post(text);
  assert.equal(await reviews("photocraft", 8), 0);
  const row = await db.get(db.k.selectFrom("main.item_state").select(["goal", "weight", "parked_by"]).where("repo", "=", "photocraft").where("number", "=", 8));
  assert.deepEqual([row?.goal, row?.parked_by], [null, null]);
});

test("another author's item, a private repo's item and an unverified poster get nothing reviewed", async () => {
  const other = await say("u50", "photocraft#6");
  assert.equal(await reviews("photocraft", 6), 0);
  assert.match(other, /own items/);
  await say("u50", "hidden#3");
  assert.equal(await reviews("hidden", 3), 0);
  const unverified = await say("u99", "photocraft#9");
  assert.equal(await reviews("photocraft", 9), 0);
  assert.match(unverified, /https:\/\/autocraft\.example\/verify/);
});

test("a maintainer's @-command in the review channel runs as in any watched channel", async () => {
  await say("u70", "<@100> review photocraft#6");
  assert.equal(await reviews("photocraft", 6), 1);
});

test("a poster's reviews stop at the daily limit and the reply says when the next is possible", async () => {
  const author = keys.hash("author", "u51");
  const at = new Date(Date.now() - 3_600_000).toISOString();
  // 19 earlier starts: the 20th review starts, the 21st does not.
  for (let i = 0; i < 19; i++) await addReviewStart(db, { author, repo: "photocraft", number: 100 + i, head: null, at });
  await say("u51", "photocraft#20");
  assert.equal(await reviews("photocraft", 20), 1);
  const over = await say("u51", "photocraft#21");
  assert.equal(await reviews("photocraft", 21), 0);
  const next = Number(/<t:(\d+):R>/.exec(over)?.[1]);
  assert.ok(next > Date.now() / 1000, "the next possible time is in the future");
  // Another channel is not a review channel: nothing is started there.
  await say("u51", "photocraft#22", "c2");
  assert.equal(await reviews("photocraft", 22), 0);
});

test("posts sent at the same time do not start more reviews than the daily limit allows", async () => {
  const author = keys.hash("author", "u52");
  const at = new Date(Date.now() - 3_600_000).toISOString();
  for (let i = 0; i < 19; i++) await addReviewStart(db, { author, repo: "photocraft", number: 200 + i, head: null, at });
  await Promise.all([say("u52", "photocraft#30"), say("u52", "photocraft#31")]);
  assert.equal(await reviews("photocraft", 30) + await reviews("photocraft", 31), 1);
});

test("a dashboard viewer's own item posted in a review channel is reviewed like an outsider's", async () => {
  const said = await say("u71", "photocraft#40");
  assert.equal(await reviews("photocraft", 40), 1);
  assert.ok(said.length > 0);
});

test("a limit of 0 starts nothing and the reply names no time", async () => {
  await db.run(db.k.insertInto("main.settings").values({ key: "discord_reviews_per_day", value: "0" }).onConflict((oc) => oc.column("key").doUpdateSet({ value: "0" })));
  try {
    const said = await say("u52", "photocraft#32");
    assert.equal(await reviews("photocraft", 32), 0);
    assert.doesNotMatch(said, /<t:\d+:R>/);
  } finally {
    await db.run(db.k.deleteFrom("main.settings").where("key", "=", "discord_reviews_per_day"));
  }
});

test("a message naming too many items, or only items of a private repo, starts nothing", async () => {
  const many = Array.from({ length: 25 }, (_, i) => `photocraft#${300 + i}`).join(" ");
  const said = await say("u52", many);
  assert.match(said, /at most/);
  const hidden = await say("u99", "hidden#3");
  assert.doesNotMatch(hidden, /private/);
});

test("a reply that is too long keeps the started reviews' lines whole and says lines were left out", () => {
  const lines = [
    ...Array.from({ length: 30 }, (_, i) => ({ line: `photocraft#${i} 😀 ${"x".repeat(80)}`, first: false })),
    { line: "photocraft#99 is being reviewed", first: true },
  ];
  const out = fitLines(lines);
  assert.ok(out.length <= 1990);
  assert.ok(out.includes("photocraft#99 is being reviewed"));
  assert.ok(out.split("\n").length < lines.length + 1);
  assert.doesNotMatch(out, /[\ud800-\udbff](?![\udc00-\udfff])/);
  assert.equal(fitLines([{ line: "a", first: false }]), "a");
});
