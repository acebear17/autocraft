// `/autocraft runner setup`, `connect` and `remove`: only a member in an allowed channel, with an allowed role and a verified GitHub
// link, connects their own restricted Task Runner from Discord; anyone else gets one line naming what is missing, and no steps.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { Interactions, type Interaction } from "../src/discord/interactions.ts";
import { DiscordKeys } from "../src/discord/keys.ts";
import { installRunnerCommands } from "../src/discord/runner-connect.ts";
import type { CommandDef, DiscordRest, EditBody, MessageBody } from "../src/discord/rest.ts";
import { linkProven } from "../src/data/access/index.ts";
import { changeRunnerRole, markRunner } from "../src/data/discord/index.ts";
import { randomToken, sha256hex } from "../src/dash/server/crypto.ts";
import { pollLogin, showCode, startLogin } from "../src/remote/device-login.ts";
import { ROUTES } from "../src/remote/protocol.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "discord-runner-connect-"));
const db = await connectDb(join(dir, "d.db"));
const keys = new DiscordKeys("k".repeat(40));
after(async () => {
  await db.close();
  rmSync(dir, { recursive: true, force: true });
});

class FakeRest implements DiscordRest {
  edits: EditBody[] = [];
  async createMessage(_c: string, _b: MessageBody) { return { id: "r" }; }
  async startThread() { return { id: "t" }; }
  async editMessage() {}
  async deleteMessage() {}
  async interactionCallback() {}
  async editInteractionResponse(_a: string, _t: string, body: EditBody) { this.edits.push(body); }
  async overwriteGuildCommands(_a: string, _g: string, _c: CommandDef[]) {}
}

const rest = new FakeRest();
const ix = new Interactions(rest, (l) => assert.fail(l));
// Code entries are limited per user per minute: each test starts a minute after the last.
let clock = Date.now();
installRunnerCommands(ix, { db, keys, baseUrl: "https://autocraft.example", now: () => clock });
beforeEach(() => { clock += 61_000; });

const SENIOR = "300000000000000001", OTHER = "300000000000000002";
let ids = 0;
/** Runs `/autocraft runner <sub>` as `user` in `channel` holding `roles`; the reply's text. */
const runner = async (sub: "setup" | "connect" | "remove", user: string, o: { channel?: string; roles?: readonly string[]; code?: string } = {}): Promise<string> => {
  const seen = rest.edits.length;
  const options = sub === "connect" ? [{ name: "code", type: 3, value: o.code ?? "" }] : sub === "setup" ? [{ name: "platform", type: 3, value: "linux" }] : [];
  const i: Interaction = {
    id: `i${++ids}`, token: "t", type: 2, application_id: "app1", guild_id: "g1", channel_id: o.channel ?? "dev",
    member: { user: { id: user }, roles: [...(o.roles ?? [])] },
    data: { name: "autocraft", type: 1, options: [{ name: "runner", type: 2, options: [{ name: sub, type: 1, options }] }] },
  };
  ix.dispatch("INTERACTION_CREATE", i);
  for (let k = 0; k < 1000 && rest.edits.length === seen; k++) await new Promise((r) => setTimeout(r, 5));
  return rest.edits.at(-1)?.content ?? "";
};
/** A runner login waiting for approval, as `autocraft setup` starts one: its code and the credential it polls with. */
const waiting = async (): Promise<{ code: string; credential: string }> => {
  const credential = randomToken(16);
  const r = await startLogin(db, { credentialHash: sha256hex(credential), label: "laptop", machine: { hostname: "h", platform: "linux", arch: "x64" }, helperVersion: "1.16.5" }, "10.0.0.1", "https://autocraft.example", clock);
  return { code: r.userCode, credential };
};
const stateOf = async (credential: string): Promise<string | undefined> => (await pollLogin(db, credential, clock))?.state;
const restricted = async (): Promise<{ login: string; can_agent: number; can_answer: number }[]> =>
  await db.all(db.k.selectFrom("main.mcp_tokens").select(["login", "can_agent", "can_answer"]).where("restricted", "=", 1));

before(async () => {
  await db.run(db.k.insertInto("discord_channels").values([
    { channel_id: "dev", guild_id: "g1", guild_name: "G", name: "dev-testing", watched: 0, review: 1, parent_id: null },
    { channel_id: "devth", guild_id: "g1", guild_name: "G", name: "a thread", watched: 0, review: 0, parent_id: "dev" },
    { channel_id: "general", guild_id: "g1", guild_name: "G", name: "general", watched: 0, review: 0, parent_id: null },
  ]));
  await linkProven(db, keys.hash("author", "u1"), "olli", new Date().toISOString());
  await linkProven(db, keys.hash("author", "u2"), "pia", new Date().toISOString());
});

test("with no channel or no role set, nobody connects and setup gives no steps", async () => {
  const { code, credential } = await waiting();
  const none = await runner("connect", "u1", { roles: [SENIOR], code: showCode(code) });
  assert.match(none, /^Not allowed: /);
  assert.match(none, /channel/);
  assert.match(none, /role/);
  assert.doesNotMatch(await runner("setup", "u1", { roles: [SENIOR] }), /autocraft\.mjs/);

  // A channel alone is not enough: no role allows it yet.
  await markRunner(db, "dev", true);
  const noRole = await runner("connect", "u1", { roles: [SENIOR], code: showCode(code) });
  assert.match(noRole, /^Not allowed: .*role/);
  assert.doesNotMatch(noRole, /channel/);
  assert.equal(await stateOf(credential), "pending");
  assert.deepEqual(await restricted(), []);
});

test("a member without an allowed role, outside an allowed channel or unverified approves nothing and gets no steps", async () => {
  await changeRunnerRole(db, "g1", SENIOR, true);
  const { code, credential } = await waiting();

  const noRole = await runner("connect", "u1", { roles: [OTHER], code: showCode(code) });
  assert.match(noRole, /^Not allowed: you have none of the roles/);
  assert.doesNotMatch(noRole, /channel|verified/, "only what is missing is named");

  const elsewhere = await runner("connect", "u1", { channel: "general", roles: [SENIOR], code: showCode(code) });
  assert.match(elsewhere, /^Not allowed: this channel does not allow Task Runners\.$/);

  const unverified = await runner("connect", "u9", { roles: [SENIOR], code: showCode(code) });
  assert.match(unverified, /^Not allowed: your GitHub account is not verified/);
  assert.match(unverified, /\/verify/);

  for (const [user, o] of [["u1", { roles: [OTHER] }], ["u1", { channel: "general", roles: [SENIOR] }], ["u9", { roles: [SENIOR] }]] as const) {
    const said = await runner("setup", user, o);
    assert.match(said, /^Not allowed: /);
    assert.doesNotMatch(said, new RegExp(ROUTES.helperMcp.replace(/\./g, "\\.")), "no download step");
    assert.doesNotMatch(said, /autocraft runner connect/);
  }
  assert.equal(await stateOf(credential), "pending", "the waiting login is not approved");
  assert.deepEqual(await restricted(), []);
});

test("a qualifying member gets the steps and connects one restricted runner with no scope, then removes it", async () => {
  const steps = await runner("setup", "u1", { channel: "devth", roles: [OTHER, SENIOR] });
  assert.match(steps, /https:\/\/autocraft\.example\/mcp\/autocraft\.mjs/);
  assert.match(steps, /setup https:\/\/autocraft\.example/);
  assert.match(steps, /\/autocraft runner connect/);

  const { code, credential } = await waiting();
  const ok = await runner("connect", "u1", { roles: [SENIOR], code: showCode(code) });
  assert.match(ok, /^Connected/);
  assert.equal(await stateOf(credential), "approved");
  assert.deepEqual(await restricted(), [{ login: "olli", can_agent: 0, can_answer: 0 }]);

  // One per verified login.
  const second = await waiting();
  assert.match(await runner("connect", "u1", { roles: [SENIOR], code: showCode(second.code) }), /already have a Task Runner/);
  assert.equal(await stateOf(second.credential), "pending");

  assert.match(await runner("remove", "u1"), /^Removed/);
  assert.deepEqual(await restricted(), []);
  assert.match(await runner("remove", "u1"), /no Task Runner/);
});
