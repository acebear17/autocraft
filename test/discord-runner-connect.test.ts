// `/autocraft runner setup`, `connect` and `remove`: only a member in an allowed channel, with an allowed role and a verified GitHub
// link, connects their own restricted Task Runner from Discord, by approving the waiting login after seeing its computer; anyone else
// gets one line naming what is missing, and no steps. A runner ends when its server stops allowing it.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { Interactions, type Interaction } from "../src/discord/interactions.ts";
import { DiscordKeys } from "../src/discord/keys.ts";
import { installRunnerCommands, sweepRunnerMembers } from "../src/discord/runner-connect.ts";
import { unlinkLogin } from "../src/discord/links.ts";
import type { CommandDef, DiscordRest, EditBody, MessageBody } from "../src/discord/rest.ts";
import { linkProven } from "../src/data/access/index.ts";
import { changeRunnerRole, markRunner } from "../src/data/discord/index.ts";
import { putChannel } from "../src/dash/api/discord.ts";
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
  callbacks: { type: number; content?: string }[] = [];
  async createMessage(_c: string, _b: MessageBody) { return { id: "r" }; }
  async startThread() { return { id: "t" }; }
  async editMessage() {}
  async deleteMessage() {}
  async interactionCallback(_i: string, _t: string, type: number, data?: { content?: string }) { this.callbacks.push({ type, content: data?.content }); }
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
/** The custom_id of a button of the last reply. */
const buttonOf = (label: "Approve" | "Deny"): string => {
  const rows = (rest.edits.at(-1)?.components ?? []) as { components: { label: string; custom_id: string }[] }[];
  const b = rows.flatMap((r) => r.components).find((c) => c.label === label);
  assert.ok(b, `the reply has a ${label} button`);
  return b.custom_id;
};
/** Presses the button `id` as `user` holding `roles`: the text it left, the edited reply's or a refused press's own answer. */
const press = async (id: string, user: string, roles: readonly string[] = [SENIOR]): Promise<string> => {
  const [edits, calls] = [rest.edits.length, rest.callbacks.length];
  const i: Interaction = { id: `i${++ids}`, token: "t", type: 3, application_id: "app1", guild_id: "g1", channel_id: "dev", member: { user: { id: user }, roles: [...roles] }, data: { custom_id: id } };
  ix.dispatch("INTERACTION_CREATE", i);
  const answered = (): boolean => rest.edits.length > edits || rest.callbacks.slice(calls).some((c) => c.content !== undefined);
  for (let k = 0; k < 1000 && !answered(); k++) await new Promise((r) => setTimeout(r, 5));
  return rest.edits.length > edits ? rest.edits.at(-1)?.content ?? "" : rest.callbacks.at(-1)?.content ?? "";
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

test("a qualifying member gets the steps, sees the waiting computer and approves it as one restricted runner with no scope, then removes it", async () => {
  const steps = await runner("setup", "u1", { channel: "devth", roles: [OTHER, SENIOR] });
  assert.match(steps, /https:\/\/autocraft\.example\/mcp\/autocraft\.mjs/);
  assert.match(steps, /setup https:\/\/autocraft\.example/);
  assert.match(steps, /\/autocraft runner connect/);

  const { code, credential } = await waiting();
  const shown = await runner("connect", "u1", { roles: [SENIOR], code: showCode(code) });
  for (const what of ["laptop", "h (linux, x64)", "10.0.0.1"]) assert.ok(shown.includes(what), `the reply names ${what}`);
  assert.equal(await stateOf(credential), "pending", "typing the code approves nothing");
  const approve = buttonOf("Approve");

  // Only the member who sent the code answers it.
  assert.doesNotMatch(await press(approve, "u2"), /^Connected/);
  assert.equal(await stateOf(credential), "pending");

  assert.match(await press(approve, "u1"), /^Connected/);
  assert.equal(await stateOf(credential), "approved");
  assert.deepEqual(await restricted(), [{ login: "olli", can_agent: 0, can_answer: 0 }]);
  assert.doesNotMatch(await press(approve, "u1"), /^Connected/, "an answered code is not approved again");

  // One per verified login.
  const second = await waiting();
  await runner("connect", "u1", { roles: [SENIOR], code: showCode(second.code) });
  const [again, deny] = [buttonOf("Approve"), buttonOf("Deny")];
  assert.match(await press(again, "u1"), /already have a Task Runner/);
  assert.equal(await stateOf(second.credential), "pending");
  assert.match(await press(deny, "u1"), /^Denied/);
  assert.equal(await stateOf(second.credential), "denied");

  assert.match(await runner("remove", "u1"), /^Removed/);
  assert.deepEqual(await restricted(), []);
  assert.match(await runner("remove", "u1"), /no Task Runner/);
});

test("an expired restricted runner makes room for a new one", async () => {
  const first = await waiting();
  await runner("connect", "u1", { roles: [SENIOR], code: showCode(first.code) });
  assert.match(await press(buttonOf("Approve"), "u1"), /^Connected/);
  await db.run(db.k.updateTable("main.mcp_tokens").set({ expires_at: new Date(clock - 1000).toISOString() }).where("restricted", "=", 1));
  const next = await waiting();
  await runner("connect", "u1", { roles: [SENIOR], code: showCode(next.code) });
  assert.match(await press(buttonOf("Approve"), "u1"), /^Connected/);
  assert.equal(await stateOf(next.credential), "approved");
  assert.equal((await restricted()).length, 1);
});

test("a server whose operator turns off its last runner channel ends the restricted runners connected there", async () => {
  assert.equal((await restricted()).length, 1, "the runner of the test before");
  await putChannel(db, { user: { login: "op", role: "operator" }, json: { channelId: "dev", runner: false } } as never);
  assert.deepEqual(await restricted(), []);
});

test("the member check ends a runner whose member lost every allowed role, and keeps it while Discord cannot be asked", async () => {
  await markRunner(db, "dev", true);
  const { code } = await waiting();
  await runner("connect", "u1", { roles: [SENIOR], code: showCode(code) });
  assert.match(await press(buttonOf("Approve"), "u1"), /^Connected/);
  const asked: string[] = [];
  const failing = { memberRoles: async (_g: string, user: string) => { asked.push(user); throw new Error("HTTP 503"); } };
  assert.deepEqual(await sweepRunnerMembers(db, keys, failing, () => {}), []);
  assert.deepEqual(asked, ["u1"], "the member is read by their own Discord user id");
  assert.equal((await restricted()).length, 1, "kept while Discord cannot be asked");

  const lost = { memberRoles: async () => [OTHER] };
  assert.deepEqual(await sweepRunnerMembers(db, keys, lost, () => {}), ["olli"]);
  assert.deepEqual(await restricted(), []);
});

test("the member check ends a runner whose sealed Discord id does not open, without asking Discord", async () => {
  const { code } = await waiting();
  await runner("connect", "u1", { roles: [SENIOR], code: showCode(code) });
  assert.match(await press(buttonOf("Approve"), "u1"), /^Connected/);
  await db.run(db.k.updateTable("mcp_tokens").set({ discord_user_sealed: "not-sealed" }).where("restricted", "=", 1));
  const asked: string[] = [];
  const member = { memberRoles: async (_g: string, user: string) => { asked.push(user); return [SENIOR]; } };
  assert.deepEqual(await sweepRunnerMembers(db, keys, member, () => {}), ["olli"]);
  assert.deepEqual(asked, []);
  assert.deepEqual(await restricted(), []);
});

test("removing the login's Discord link ends its restricted runner", async () => {
  const { code } = await waiting();
  await runner("connect", "u1", { roles: [SENIOR], code: showCode(code) });
  assert.match(await press(buttonOf("Approve"), "u1"), /^Connected/);
  assert.deepEqual((await unlinkLogin(db, "olli")).runners, ["olli"]);
  assert.deepEqual(await restricted(), []);
});
