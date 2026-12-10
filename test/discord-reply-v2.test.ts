import { test } from "node:test";
import assert from "node:assert/strict";
import { connectDb } from "../src/db/open.ts";
import { discordReplyWriter } from "../src/discord/reply-v2.ts";
import { parseReplyRef, replyRef } from "../src/discord/request-v2.ts";
import { DiscordKeys } from "../src/discord/keys.ts";
import { followOf, threadTarget } from "../src/discord/threads.ts";
import { connectDb as testDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";

test("a Discord reply effect is posted in the channel it was asked in, as a reply to the message, and carries no marker", async () => {
  const sent: { channel: string; body: any }[] = [];
  const write = discordReplyWriter({ createMessage: async (channel: string, body: any) => { sent.push({ channel, body }); return { id: "1" }; } } as never);
  const db = await connectDb(":memory:");
  const ref = replyRef({ guildId: "11", channelId: "22", messageId: "33" });
  assert.deepEqual(parseReplyRef(ref), { guildId: "11", channelId: "22", messageId: "33" });
  await write(db, { item: { repo: "o/r", number: 5 }, as: null, key: null, kind: "reply", via: "discord", ref, body: "The answer.\n\n<!-- autocraft-effect:k -->" });
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.channel, "22");
  assert.equal(sent[0]!.body.message_reference.message_id, "33");
  assert.ok(!sent[0]!.body.content.includes("autocraft-effect"));
  await write(db, { item: { repo: "o/r", number: 5 }, as: null, key: null, kind: "reply", via: "discord", ref: "33", body: "x" });
  assert.equal(sent.length, 1, "a reply with no channel posts nothing");
});

test("a message's late reply is one post with every item's line, in a thread on the message that follows the items that ran", async () => {
  const sent: { channel: string; body: any }[] = [];
  const threads: { channel: string; message: string; name: string }[] = [];
  const rest = {
    createMessage: async (channel: string, body: any) => { sent.push({ channel, body }); return { id: String(100 + sent.length) }; },
    startThread: async (channel: string, message: string, name: string) => { threads.push({ channel, message, name }); return { id: "77" }; },
  };
  const keys = new DiscordKeys("k".repeat(40));
  const db = await testDb(":memory:");
  await putRepos(db, { name: "r", visibility: "public", default_branch: "main" });
  await db.prepare("INSERT INTO tracked_repos (name, added_by, added_at) VALUES ('r', 'op', '2026-01-01T00:00:00Z')").run();
  const write = discordReplyWriter(rest, keys);
  const items = [{ item: { repo: "r", number: 5 }, line: "Held by mira.", ran: true }, { item: { repo: "r", number: 6 }, line: "Already on hold.", ran: false }];
  await write(db, { item: { repo: "r", number: 5 }, as: null, key: null, kind: "reply", via: "discord", ref: replyRef({ guildId: "11", channelId: "22", messageId: "33" }), body: "Held by mira.", items, follow: { login: "mira", command: "hold", author: "h" } });
  assert.deepEqual(threads.map((x) => [x.channel, x.message]), [["22", "33"]]);
  assert.equal(sent.length, 1, "one post for the message");
  assert.equal(sent[0]!.channel, "77");
  assert.match(sent[0]!.body.content, /r#5: Held by mira\.[\s\S]*r#6: Already on hold\./);
  assert.deepEqual((await followOf(db, keys, threadTarget(keys, "77")))?.items.map((i) => i.number), [5]);
});
