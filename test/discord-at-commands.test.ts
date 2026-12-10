// @AutoCraft commands in a channel: a reply to a message that names items acts on all of them or on the one named, answers in a
// thread, a sender with no linked login runs nothing, and `ask <question>` is answered by Opus on the asker's own Task Runner as a
// reply to the question.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { AtCommands } from "../src/discord/at-commands.ts";
import { DiscordKeys } from "../src/discord/keys.ts";
import { createLinkCode, redeemLinkCode } from "../src/discord/links.ts";
import { Pings } from "../src/discord/pings.ts";
import type { CommandDef, DiscordRest, EditBody, MessageBody } from "../src/discord/rest.ts";
import type { Search } from "../src/discord/search.ts";
import { handleDispatch } from "../src/discord/store.ts";
import { followOf, threadTarget } from "../src/discord/threads.ts";
import type { AppPermission } from "../src/remote/permission.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";
import { coreOn, coreRows, startedItems } from "./helpers/core.ts";
import { ensureItemRow, eventLines, insertQuestion, writeItemRow } from "../src/data/item/index.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "discord-at-"));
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
const pings = new Pings({ db, keys, rest, search: {} as Search, log: (l) => assert.fail(l), commands: new AtCommands({ db, keys, rest, log: (l) => assert.fail(l) }) });
const say = async (id: string, user: string, content: string, repliesTo?: { id: string; author: string }) => {
  const m = {
    id, channel_id: "c1", guild_id: "g1", content, type: repliesTo ? 19 : 0, author: { id: user },
    ...(repliesTo ? { message_reference: { message_id: repliesTo.id }, referenced_message: { author: { id: repliesTo.author } } } : {}),
  };
  await handleDispatch(db, keys, "MESSAGE_CREATE", m);
  await pings.dispatch("MESSAGE_CREATE", m);
  await pings.idle();
};
const started = (): Promise<string[]> => startedItems(db);

before(async () => {
  await coreOn(db);
  await db.run(db.k.insertInto("tracked_repos").values([{ name: "photocraft" }]).onConflict((oc) => oc.doNothing()));
  await putRepos(db, [{ name: "photocraft", owner: "storytold", visibility: "public" }]);
  await db.run(db.k.insertInto("discord_channels").values([{ channel_id: "c1", guild_id: "g1", guild_name: "G", name: "dev", watched: 1 }]));
  for (const n of [4, 7]) {
    await db.run(db.k.insertInto("items").values({ repo: "photocraft", number: n, kind: "pr", state: "OPEN", title: `Fix ${n}`, body: "", head_oid: `sha${n}`, url: `https://github.com/storytold/photocraft/pull/${n}` }));
  }
  await db.run(db.k.insertInto("main.access").values({ login: "nora", role: "maintainer" }).onConflict((oc) => oc.doNothing()));
  await db.run(db.k.insertInto("main.settings").values({ key: "github_identity", value: "app" }).onConflict((oc) => oc.column("key").doUpdateSet({ value: "app" })));
  await db.run(db.k.insertInto("main.repo_permissions").values({ login: "nora", repo: "photocraft", permission: "write", checked_at: new Date().toISOString() }));
  const { code } = await createLinkCode(db, keys, "nora");
  assert.equal(await redeemLinkCode(db, keys, code, "u70"), "nora");
  await coreRows(db);
  await pings.dispatch("READY", { user: { id: "100" } });
  await say("m1", "u2", "both of these: photocraft#4 and photocraft#7");
});

test("a reply to a message that names items runs on the one named, then on all of them, and answers in a thread", async () => {
  await say("c-one", "u70", "<@100> review photocraft#7", { id: "m1", author: "u2" });
  assert.deepEqual(await started(), ["photocraft#7"]);
  assert.equal(rest.threads.at(-1)!.messageId, "c-one");
  assert.match(rest.threads.at(-1)!.name, /^review · photocraft#7$/);

  await say("c-all", "u70", "<@100> review all", { id: "m1", author: "u2" });
  assert.deepEqual(await started(), ["photocraft#4", "photocraft#7"]);
  const thread = rest.threads.at(-1)!;
  assert.equal(thread.messageId, "c-all");
  // The confirmation lines go into the thread, mention nobody, and the thread follows the items that ran.
  const posted = rest.sent.filter((s) => s.channelId === thread.id);
  assert.equal(posted.length, 1);
  assert.deepEqual(posted[0]!.body.allowed_mentions, { parse: [] });
  assert.ok((await followOf(db, keys, threadTarget(keys, thread.id)))!.items.some((i) => i.number === 4));
  // The command is an event in each item's history, by the linked login, from Discord, keyed by the message it came in.
  for (const n of [4, 7]) {
    const said = (await eventLines(db, { repo: "photocraft", number: n })).filter((e) => e.kind === "command" && (e.data as { key?: string }).key?.endsWith("/c-all"));
    assert.equal(said.length, 1, `photocraft#${n}`);
    assert.equal(said[0]!.actor, "nora");
    assert.equal(said[0]!.via, "discord");
  }
});

test("a sender with no linked login gets one short reply and nothing runs", async () => {
  const before = await started();
  const sent = rest.sent.length;
  await say("u-1", "u99", "<@100> merge photocraft#4");
  await say("u-2", "u99", "<@100> merge photocraft#4");
  assert.deepEqual(await started(), before);
  assert.equal(rest.sent.length, sent + 1);
  assert.match(rest.sent.at(-1)!.body.content!, /\/autocraft account action:link/);
});

test("an item of a private repo shows a status line and its link, never the recommendation", async () => {
  await db.run(db.k.insertInto("tracked_repos").values([{ name: "hidden" }]).onConflict((oc) => oc.doNothing()));
  await putRepos(db, [{ name: "hidden", owner: "storytold", visibility: "private" }]);
  await db.run(db.k.insertInto("items").values({ repo: "hidden", number: 3, kind: "pr", state: "OPEN", title: "Fix 3", body: "", head_oid: "sha1", url: "https://github.com/storytold/hidden/pull/3" }));
  await db.run(db.k.insertInto("main.repo_permissions").values({ login: "nora", repo: "hidden", permission: "write", checked_at: new Date().toISOString() }));
  const at = new Date().toISOString();
  const item = { repo: "hidden", number: 3 };
  const row = await ensureItemRow(db, item, "pr", at);
  assert.ok(await writeItemRow(db, { ...row, state: "asking", goal: "review", started: { login: "nora", at, via: "github" } }, row.version));
  await insertQuestion(db, {
    item, kind: "recommendation", text: "SECRETPLAN rewrite the vault code.", recommendation: [{ word: "merge", fullReview: false }], options: [],
    cause: { kind: "recommendation", head: "sha1", taskId: 1 }, taskId: null, askedAt: at, inbox: ["nora"],
  });
  const sent = rest.sent.length;
  await say("p-1", "u70", "<@100> merge hidden#3");
  const posted = rest.sent.slice(sent).map((s) => s.body.content ?? "").join("\n");
  assert.ok(posted.includes("hidden#3"), posted);
  assert.ok(posted.includes("https://github.com/storytold/hidden/pull/3"), posted);
  assert.ok(!posted.includes("SECRETPLAN"), posted);
});

test("text that starts with a command word but reads as ambiguous goes to search, not the link refusal", async () => {
  const sent = rest.sent.length;
  const searched: string[] = [];
  const own = new Pings({ db, keys, rest, search: { allow: () => true, find: async (q: string) => { searched.push(q); return { matches: [] }; } } as unknown as Search, log: () => {}, commands: new AtCommands({ db, keys, rest, log: () => {} }) });
  await own.dispatch("READY", { user: { id: "100" } });
  const m = { id: "s-1", channel_id: "c1", guild_id: "g1", content: "<@100> stop button does nothing on the export panel", type: 0, author: { id: "u99" } };
  await handleDispatch(db, keys, "MESSAGE_CREATE", m);
  await own.dispatch("MESSAGE_CREATE", m);
  await own.idle();
  assert.equal(searched.length, 1);
  assert.ok(!rest.sent.slice(sent).some((s) => /\/autocraft account action:link/.test(s.body.content ?? "")));
});

test("a replayed message runs its command once", async () => {
  const sent = rest.sent.length;
  await say("dup-1", "u70", "<@100> review photocraft#4");
  const first = rest.sent.length;
  assert.ok(first > sent);
  await say("dup-1", "u70", "<@100> review photocraft#4");
  assert.equal(rest.sent.length, first);
});

test("a write permission cached over a minute ago is read again through the GitHub App, which decides", async () => {
  await db.run(db.k.insertInto("tracked_repos").values([{ name: "texturecraft" }]).onConflict((oc) => oc.doNothing()));
  await putRepos(db, [{ name: "texturecraft", owner: "storytold", visibility: "public" }]);
  for (const n of [1, 2]) {
    await db.run(db.k.insertInto("items").values({ repo: "texturecraft", number: n, kind: "pr", state: "OPEN", title: `Fix ${n}`, body: "", head_oid: `sha${n}`, url: `https://github.com/storytold/texturecraft/pull/${n}` }));
  }
  await coreRows(db);
  await db.run(db.k.insertInto("main.repo_permissions").values({ login: "nora", repo: "texturecraft", permission: "admin", checked_at: new Date(Date.now() - 2 * 3_600_000).toISOString() }));
  let answer = "admin";
  const asked: string[] = [];
  const own = new Pings({ db, keys, rest, search: {} as Search, log: (l) => assert.fail(l), commands: new AtCommands({ db, keys, rest, log: (l) => assert.fail(l), permission: async (_d, login, repo) => { asked.push(`${login} ${repo}`); return { kind: "ok", permission: answer }; } }) });
  await own.dispatch("READY", { user: { id: "100" } });
  const send = async (id: string, content: string) => {
    const m = { id, channel_id: "c1", guild_id: "g1", content, type: 0, author: { id: "u70" } };
    await handleDispatch(db, keys, "MESSAGE_CREATE", m);
    await own.dispatch("MESSAGE_CREATE", m);
    await own.idle();
  };
  await send("w-1", "<@100> review texturecraft#1");
  assert.ok(asked.length > 0, "the stale row is not trusted");
  assert.ok((await started()).includes("texturecraft#1"));

  answer = "read";
  const sent = rest.sent.length;
  await send("w-2", "<@100> review texturecraft#2");
  assert.ok(!(await started()).includes("texturecraft#2"));
  assert.match(rest.sent.slice(sent).map((s) => s.body.content ?? "").join("\n"), /no write access to texturecraft/);
});

test("a public @-command reply on a repo whose permission GitHub could not read gives a fixed reason, never the API path or the error text", async () => {
  await db.run(db.k.insertInto("tracked_repos").values([{ name: "secret" }]).onConflict((oc) => oc.doNothing()));
  await putRepos(db, [{ name: "secret", owner: "storytold", visibility: "private" }]);
  await db.run(db.k.insertInto("items").values({ repo: "secret", number: 1, kind: "pr", state: "OPEN", title: "Fix 1", body: "", head_oid: "sha1", url: "https://github.com/storytold/secret/pull/1" }));
  await coreRows(db);
  // No repo_permissions row for nora on it: the permission function is asked.
  const logged: string[] = [];
  let next: () => Promise<AppPermission> = async () => ({ kind: "unavailable" });
  const own = new Pings({ db, keys, rest, search: {} as Search, log: (l) => assert.fail(l), commands: new AtCommands({ db, keys, rest, log: (l) => logged.push(l), permission: () => next() }) });
  await own.dispatch("READY", { user: { id: "100" } });
  const cases: { id: string; raw: string; answer: () => Promise<AppPermission> }[] = [
    { id: "e-1", raw: "GitHub permission check failed: GET /repos/owner/secret/collaborators/nora/permission: HTTP 502", answer: async () => ({ kind: "error", why: "GitHub permission check failed: GET /repos/owner/secret/collaborators/nora/permission: HTTP 502" }) },
    { id: "e-2", raw: "SQLITE_BUSY: database is locked DBSECRET", answer: async () => { throw new Error("SQLITE_BUSY: database is locked DBSECRET"); } },
  ];
  for (const c of cases) {
    next = c.answer;
    const sent = rest.sent.length;
    const logs = logged.length;
    const m = { id: c.id, channel_id: "c1", guild_id: "g1", content: "<@100> review secret#1", type: 0, author: { id: "u70" } };
    await handleDispatch(db, keys, "MESSAGE_CREATE", m);
    await own.dispatch("MESSAGE_CREATE", m);
    await own.idle();
    assert.ok(!(await started()).includes("secret#1"), c.id);
    const posted = rest.sent.slice(sent).map((s) => s.body.content ?? "").join("\n");
    assert.match(posted, /could not read/, c.id);
    assert.ok(!posted.includes("/repos/"), posted);
    assert.ok(!posted.includes(c.raw), posted);
    assert.ok(logged.slice(logs).some((l) => l.includes(c.raw)), c.id);
  }
});

test("`status` in reply to a message that links a pull request answers with that pull request only, not search results", async () => {
  await db.run(db.k.insertInto("tracked_repos").values([{ name: "texturecraft" }]).onConflict((oc) => oc.doNothing()));
  await putRepos(db, [{ name: "texturecraft", owner: "storytold", visibility: "public" }]);
  for (const n of [763, 764, 765, 775]) {
    await db.run(db.k.insertInto("items").values({ repo: "texturecraft", number: n, kind: "pr", state: n === 775 ? "OPEN" : "MERGED", title: `Change ${n}`, body: "", url: `https://github.com/storytold/texturecraft/pull/${n}` }));
  }
  const merged = [763, 764, 765].map((n) => ({ repo: "texturecraft", number: n, title: `Change ${n}`, url: `https://github.com/storytold/texturecraft/pull/${n}`, closed: true, pr: true, merged: true }));
  const own = new Pings({ db, keys, rest, search: { allow: () => true, find: async () => ({ matches: merged }) } as unknown as Search, log: (l) => assert.fail(l), commands: new AtCommands({ db, keys, rest, log: (l) => assert.fail(l) }) });
  await own.dispatch("READY", { user: { id: "100" } });
  const quoted = { id: "tx-q", channel_id: "c1", guild_id: "g1", type: 0, author: { id: "u2" }, content: "…I pushed the coderabbit response, needs your final merge. https://github.com/storytold/texturecraft/pull/775" };
  await handleDispatch(db, keys, "MESSAGE_CREATE", quoted);
  const m = { id: "tx-s", channel_id: "c1", guild_id: "g1", type: 19, author: { id: "u5" }, content: "<@100> status", message_reference: { message_id: quoted.id }, referenced_message: { author: quoted.author, content: quoted.content } };
  await handleDispatch(db, keys, "MESSAGE_CREATE", m);
  const sent = rest.sent.length;
  await own.dispatch("MESSAGE_CREATE", m);
  await own.idle();
  const answers = rest.sent.slice(sent);
  assert.equal(answers.length, 1);
  const shown = JSON.stringify(answers[0]!.body);
  assert.ok(shown.includes("texturecraft#775"), shown);
  assert.ok(![763, 764, 765].some((n) => shown.includes(`#${n}`)), shown);
});

test("`fix and merge <item>` to the bot's role starts the fix-up with the merge approved, as it does to the bot", async () => {
  await db.run(db.k.insertInto("tracked_repos").values([{ name: "texturecraft" }]).onConflict((oc) => oc.doNothing()));
  await putRepos(db, [{ name: "texturecraft", owner: "storytold", visibility: "public" }]);
  for (const n of [850, 851]) {
    await db.run(db.k.insertInto("items").values({ repo: "texturecraft", number: n, kind: "pr", state: "OPEN", title: `Change ${n}`, body: "", head_oid: `sha${n}`, url: `https://github.com/storytold/texturecraft/pull/${n}` }));
  }
  await coreRows(db);
  // No Task Runner reads the text: the parser alone must read it.
  const own = new Pings({ db, keys, rest, search: {} as Search, log: (l) => assert.fail(l), commands: new AtCommands({ db, keys, rest, log: (l) => assert.fail(l), read: { translate: async () => null }, permission: async () => ({ kind: "ok", permission: "write" }) }) });
  await own.dispatch("READY", { user: { id: "100" } });
  await own.dispatch("GUILD_CREATE", { id: "g1", roles: [{ id: "1569325571970965618", tags: { bot_id: "100" } }] });
  const outcome: string[] = [];
  for (const [id, n, content] of [["fm-role", 850, "<@&1569325571970965618> fix and merge texturecraft#850"], ["fm-user", 851, "<@100> fix and merge texturecraft#851"]] as const) {
    const m = { id, channel_id: "c1", guild_id: "g1", content, type: 0, author: { id: "u70" } };
    await handleDispatch(db, keys, "MESSAGE_CREATE", m);
    const sent = rest.sent.length;
    await own.dispatch("MESSAGE_CREATE", m);
    await own.idle();
    const wf = await db.get(db.k.selectFrom("main.item_state").select(["goal", "approved_by"]).where("repo", "=", "texturecraft").where("number", "=", n));
    const reply = rest.sent.slice(sent).map((s) => s.body.content ?? "").join("\n").replaceAll(String(n), "N");
    outcome.push(JSON.stringify([wf?.goal, wf?.approved_by, reply]));
  }
  assert.deepEqual(JSON.parse(outcome[0]!).slice(0, 2), ["merge", "nora"]);
  assert.equal(outcome[1], outcome[0]);
});
