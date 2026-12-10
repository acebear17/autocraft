// The release check of restricted Task Runners (src/remote/restricted.ts): a live sweep of every route the dashboard server answers,
// every MCP tool, and every Discord command and component, with a restricted Task Runner's credential connected through the real
// path (login start over HTTP, `/autocraft runner connect` and its Approve button in Discord, login poll over HTTP). Everything
// refuses it, or answers it exactly as it answers no credential at all (public pages), except the Task Runner's own routes: its login
// poll, status and claim, whose claim leases only its owner's review-channel review. The lease secret that claim returns reaches no
// other route either.
//
// The routes come from the code, so a route added later is swept too: the dashboard API's route table (apiRoutes and
// githubAppRoutes), every path literal in the server's sources (src/dash/server, the Task Runner protocol and the webhook path),
// each task tool server's paths, and the MCP connector's full tool list (ALL_TOOL_NAMES). The Discord commands come from the bot's
// own registration (installInteractions).
//
// The server CLI (src/cli.ts) is not swept: it runs on the server with direct database access and takes no credential. The Task
// Runner's CLI talks to the server over the routes swept here.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { linkProven } from "../src/data/access/index.ts";
import { addReviewStart, changeRunnerRole, markRunner } from "../src/data/discord/index.ts";
import { apiRoutes } from "../src/dash/api/index.ts";
import { ALL_TOOL_NAMES } from "../src/dash/mcp/index.ts";
import { loadConfig } from "../src/dash/server/config.ts";
import { randomToken, sha256hex } from "../src/dash/server/crypto.ts";
import { githubAppRoutes } from "../src/dash/server/github-app.ts";
import { startServer } from "../src/dash/server/index.ts";
import { FakeProvider } from "../src/dash/server/provider.ts";
import { Alerts } from "../src/discord/alerts.ts";
import { installInteractions } from "../src/discord/index.ts";
import { RUNNER_BUTTON } from "../src/discord/runner-connect.ts";
import { Interactions, type Interaction, type InteractionOption } from "../src/discord/interactions.ts";
import { DiscordKeys } from "../src/discord/keys.ts";
import type { CallbackData, CommandDef, EditBody, MessageBody } from "../src/discord/rest.ts";
import type { Search } from "../src/discord/search.ts";
import { enqueueCall, REQUIRED_HELPER } from "../src/remote/calls.ts";
import { PROTOCOL_VERSION, ROUTES } from "../src/remote/protocol.ts";
import { TASK_TOOLS } from "../src/remote/tools.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "restricted-sweep-"));
const file = join(dir, "http.db"), perms = join(dir, "perms.json");
writeFileSync(perms, "{}");
const db = await connectDb(file);
const config = loadConfig({ AUTOCRAFT_DEV_AUTH: "1", AUTOCRAFT_LISTEN: "127.0.0.1:0", AUTOCRAFT_DB: file, AUTOCRAFT_DEV_PERMS: perms });
const routes = apiRoutes();
let base = "";
let close: () => Promise<void>;
const credential = `acrun_${randomToken(32)}`;

// ---- Discord: the bot's interactions with a fake REST client that keeps every answer by interaction token.

type Answer = { callback?: { type: number; data?: CallbackData }; edit?: EditBody };
class FakeRest {
  answers = new Map<string, Answer[]>();
  #add(token: string, a: Answer) { this.answers.set(token, [...(this.answers.get(token) ?? []), a]); }
  async createMessage(_c: string, _b: MessageBody) { return { id: "m" }; }
  async startThread() { return { id: "t" }; }
  async editMessage() {}
  async deleteMessage() {}
  async pinMessage() {}
  async createDm() { return { id: "dm" }; }
  async addMemberRole() {}
  async memberRoles() { return []; }
  async guildRole() { return null; }
  async interactionCallback(_id: string, token: string, type: number, data?: CallbackData) { this.#add(token, { callback: { type, ...(data && { data }) } }); }
  async editInteractionResponse(_a: string, token: string, body: EditBody) { this.#add(token, { edit: body }); }
  async overwriteGuildCommands(_a: string, _g: string, _c: CommandDef[]) {}
}

const keys = new DiscordKeys("k".repeat(40));
const rest = new FakeRest();
const botLog: string[] = [];
const log = (l: string): void => void botLog.push(l);
const ix = new Interactions(rest, log);
const search = { allow: () => true, find: async () => ({ matches: [] }) } as unknown as Search;
installInteractions(ix, {
  db, keys, rest, search, log, baseUrl: "http://127.0.0.1",
  alerts: new Alerts({ db, keys, rest, log, baseUrl: null }),
  roleCheck: async () => ({ merged: false, via: "cache" }),
});

const OLLI = "300000000000000001", SENIOR = "400000000000000001";
const RUNNER_COMMANDS = ["autocraft runner setup", "autocraft runner connect", "autocraft runner remove"];
let ids = 0;

/**
 * Sends one interaction as Olli in the runner channel and returns its final answers (the edit or immediate reply).
 */
const interact = async (i: Omit<Interaction, "id" | "token" | "application_id" | "guild_id" | "channel_id" | "member">): Promise<string> => {
  const token = `tok${++ids}`;
  ix.dispatch("INTERACTION_CREATE", { ...i, id: `i${ids}`, token, application_id: "app1", guild_id: "g1", channel_id: "dev", member: { user: { id: OLLI, username: "olli" }, roles: [SENIOR] } });
  const final = (): Answer[] => (rest.answers.get(token) ?? []).filter((a) => a.edit || (a.callback && a.callback.type !== 5));
  for (let k = 0; k < 400 && !final().length; k++) await new Promise((r) => setTimeout(r, 5));
  // A form's custom_id ends in a random id of its own.
  const text = JSON.stringify(final()).replace(/("custom_id":"[^"]*:)[A-Za-z0-9_-]{6,}"/g, '$1*"');
  if (process.env.SWEEP_DEBUG) console.log(JSON.stringify(i.data?.options ?? i.data?.custom_id ?? i.data?.name), text.slice(0, 300));
  return text;
};
const OPTIONS: InteractionOption[] = [
  { name: "text", type: 3, value: "review and merge: photocraft#4" }, { name: "item", type: 3, value: "photocraft#4" },
  { name: "code", type: 3, value: "BCDF-GHJK" }, { name: "state", type: 3, value: "on" }, { name: "platform", type: 3, value: "linux" },
];
const command = async (key: string, options: InteractionOption[] = OPTIONS): Promise<string> => {
  // Slash commands are subcommands of /autocraft (and an `action` of one, as /autocraft account takes it); other keys are message commands.
  if (!key.startsWith("autocraft ")) return await interact({ type: 2, data: { name: key, type: 3, target_id: "m1", resolved: { messages: { m1: { content: "photocraft#4 crashes" } } } } });
  const [name, sub, action] = key.split(" ");
  const opts = action ? [{ name: "action", type: 3, value: action }, ...options] : options;
  return await interact({ type: 2, data: { name, type: 1, options: [{ name: sub, type: 1, options: opts }] } });
};
const component = async (prefix: string): Promise<string> => await interact({ type: 3, data: { custom_id: prefix, values: [] } });

/**
 * Every command and component but the runner commands and their Approve and Deny buttons (tested in discord-runner-connect.test.ts)
 * and unlink (which ends the runner, last).
 */
const everyInteraction = async (): Promise<Map<string, string>> => {
  const { commands, components } = ix.registered();
  const out = new Map<string, string>();
  for (const key of commands.filter((k) => !RUNNER_COMMANDS.includes(k) && k !== "autocraft account unlink")) out.set(key, await command(key));
  for (const prefix of components.filter((p) => p !== RUNNER_BUTTON)) out.set(`component ${prefix}`, await component(prefix));
  return out;
};
let beforeRunner: Map<string, string>;

// ---- HTTP

type Reply = { status: number; type: string; text: string };
let sent = 0;
/**
 * One request, each from its own loopback address (all of 127.0.0.0/8 is loopback on Linux), so the per-address limits of the
 * public sign-in and verification pages never answer in place of the route.
 */
const call = async (method: string, path: string, bearer?: string, body?: unknown): Promise<Reply> => {
  const writes = method !== "GET" && method !== "HEAD";
  const n = ++sent;
  const payload = writes ? JSON.stringify(body ?? {}) : undefined;
  return await new Promise<Reply>((resolve, reject) => {
    const req = request(new URL(path, base), {
      method, localAddress: `127.1.${(n >> 8) & 255}.${n & 255}`,
      headers: { accept: "application/json", ...(bearer && { authorization: `Bearer ${bearer}` }), ...(payload !== undefined && { "content-type": "application/json", "content-length": Buffer.byteLength(payload) }) },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, type: String(res.headers["content-type"] ?? ""), text: Buffer.concat(chunks).toString("utf8") }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(payload);
  });
};
const refused = (r: Reply): boolean => r.status === 401 || r.status === 403;

/** Path literals in the server's sources: every address the server compares a request's path with. */
function scannedPaths(): string[] {
  const files = [
    ...readdirSync("src/dash/server").filter((f) => f.endsWith(".ts")).map((f) => join("src/dash/server", f)),
    "src/remote/protocol.ts", "src/github/webhooks.ts",
  ];
  const out = new Set<string>();
  for (const f of files) for (const m of readFileSync(f, "utf8").matchAll(/["'`](\/[a-z][a-z0-9_./-]*)["'`]/gi)) out.add(m[1]!);
  // An AutoCraft CI log (src/autoci/log-page.ts CI_LOG_PATH), and each task tool server's tool and MCP paths.
  out.add("/ci/1/log");
  for (const server of Object.keys(TASK_TOOLS)) out.add(`${ROUTES.tool}/${server}/get_item`).add(`${ROUTES.mcp}/${server}`);
  return [...out].sort();
}

const tableRoutes = (): { method: string; path: string }[] =>
  [...routes, ...githubAppRoutes(config, {})].map((r) => ({ method: r.method, path: r.pattern.replace(/:[a-z_]+/gi, "1") }));

/** The routes a lease secret is for: a call's bundle, heartbeat, submit and the others of its lease. */
const LEASE_PATHS = new Set<string>([ROUTES.bundle, ROUTES.heartbeat, ROUTES.submit, ROUTES.release, ROUTES.live, ROUTES.transcript, ROUTES.tarball]);
const isLeasePath = (p: string): boolean => LEASE_PATHS.has(p) || p.startsWith(`${ROUTES.tool}/`) || p.startsWith(`${ROUTES.mcp}/`);

/**
 * Sweeps every route with `bearer`. A finding is a route that neither refuses it (401, 403) nor answers it exactly as it answers no
 * credential (status, type and body, but for a page's script nonce); the dashboard API's routes and MCP must refuse it outright.
 * `skip` leaves out the routes the credential is for, which are checked on their own.
 */
async function sweep(bearer: string, skip: (method: string, path: string) => boolean): Promise<{ findings: string[]; count: number }> {
  const findings: string[] = [];
  let count = 0;
  const note = (method: string, path: string, r: Reply, why: string) => findings.push(`${method} ${path}: ${r.status} ${why}: ${r.text.slice(0, 160)}`);
  // A page's script nonce is new for every request.
  const same = (text: string): string => text.replace(/nonce="[A-Za-z0-9_-]+"/g, 'nonce=""');
  const check = (method: string, path: string, r: Reply) => { if (r.status === 429) note(method, path, r, "rate limited, so not checked"); };
  for (const { method, path } of tableRoutes()) {
    if (skip(method, path)) continue;
    const r = await call(method, path, bearer);
    count++;
    check(method, path, r);
    if (!refused(r)) note(method, path, r, "dashboard API route not refused");
  }
  for (const path of scannedPaths()) {
    for (const method of ["GET", "POST", "PUT", "DELETE"]) {
      if (skip(method, path)) continue;
      const [mine, anon] = [await call(method, path, bearer), await call(method, path)];
      count++;
      check(method, path, mine);
      // A route that took the credential and then turned down the body (400) counts too: only a refusal or no change passes.
      if (refused(mine)) continue;
      if (mine.status !== anon.status) note(method, path, mine, `answered, while no credential gets ${anon.status}`);
      else if (mine.type !== anon.type || same(mine.text) !== same(anon.text)) note(method, path, mine, "answered another body than no credential gets");
    }
  }
  const rpc = async (method: string, params?: unknown): Promise<void> => {
    const r = await call("POST", "/mcp", bearer, { jsonrpc: "2.0", id: 1, method, ...(params !== undefined && { params }) });
    count++;
    check("POST", `/mcp ${method}`, r);
    if (!refused(r) || /"result"/.test(r.text)) note("POST", `/mcp ${method}${params ? ` ${JSON.stringify(params)}` : ""}`, r, "MCP not refused");
  };
  for (const method of ["initialize", "ping", "tools/list", "resources/list", "prompts/list"]) await rpc(method);
  for (const name of ALL_TOOL_NAMES) await rpc("tools/call", { name, arguments: {} });
  return { findings, count };
}

// ---- Fixtures: Olli's and Pia's pull requests, each with a review its author started from a review channel (as restricted-runner-claim.test.ts).

const startedAt = new Date(Date.now() - 60_000).toISOString();
const bundle = { promptId: "review.opus", promptVersion: "1", tier: "top" as const, effort: "medium" as const, timeoutSeconds: 60, maxTurns: null, stdin: "x", system: null, mounts: [], mcpServers: [], keepSession: false, hints: {} };
const queue = async (number: number, forLogin: string | null): Promise<number> =>
  await enqueueCall(db, {
    promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", askedModel: "opus", items: [{ repo: "photocraft", number }], level: 0, maxAttempts: 1, bundle,
    ...(forLogin !== null && { forLogin, boundSlot: true, restricted: true }),
  }, Date.now());
const stateOf = async (id: number) => (await db.get(db.k.selectFrom("remote_calls").select(["state"]).where("id", "=", id)))!.state;
const claimBody = () => ({ requestId: `req-${randomToken(8)}`, protocol: PROTOCOL_VERSION, helperVersion: REQUIRED_HELPER, harness: "claude", harnessVersion: "2.1", tiers: { top: "opus" } });

before(async () => {
  const s = await startServer({ config, db, provider: new FakeProvider(perms), routes });
  base = s.url;
  close = s.close;
  await db.run(db.k.insertInto("discord_channels").values({ channel_id: "dev", guild_id: "g1", guild_name: "G", name: "dev-testing", watched: 0, review: 1, parent_id: null }));
  await markRunner(db, "dev", true);
  await changeRunnerRole(db, "g1", SENIOR, true);
  await db.run(db.k.insertInto("tracked_repos").values({ name: "photocraft", pipeline: 1 }).onConflict((oc) => oc.doNothing()));
  await putRepos(db, [{ name: "photocraft", visibility: "public" }]);
  for (const [number, author] of [[4, "olli"], [5, "pia"]] as const) {
    await db.run(db.k.insertInto("items").values({ repo: "photocraft", number, kind: "pr", state: "OPEN", title: `Fix ${number}`, body: "", author, head_oid: `sha${number}`, url: `https://github.com/storytold/photocraft/pull/${number}` }));
    await db.run(db.k.insertInto("item_state").values({ repo: "photocraft", number, kind: "pr", state: "working", goal: "review", started_by: author, started_at: startedAt, started_via: "discord", updated_at: startedAt }));
    await addReviewStart(db, { author: keys.hash("author", author === "olli" ? OLLI : "pia"), repo: "photocraft", number, head: `sha${number}`, at: startedAt, shared: false, login: author });
    await db.run(db.k.insertInto("tasks").values({ repo: "photocraft", number, kind: "review", pushes: 0, state: "running", created_at: startedAt }));
  }
  // Olli, verified through /verify with no dashboard access, holds the runner role in the runner channel.
  await linkProven(db, keys.hash("author", OLLI), "olli", startedAt);
});
after(async () => {
  await close();
  await db.close();
  rmSync(dir, { recursive: true, force: true });
});

test("Olli connects a restricted Task Runner through the real path: login start, /autocraft runner connect, login poll", async () => {
  beforeRunner = await everyInteraction();
  const start = await call("POST", ROUTES.loginStart, undefined, { credentialHash: sha256hex(credential), label: "laptop", machine: { hostname: "h", platform: "linux", arch: "x64" }, helperVersion: REQUIRED_HELPER });
  assert.equal(start.status, 200, start.text);
  const { userCode } = JSON.parse(start.text) as { userCode: string };
  assert.match(await command("autocraft runner connect", [{ name: "code", type: 3, value: userCode }]), /Approve only if you started it yourself/);
  const buttons = (rest.answers.get(`tok${ids}`)?.at(-1)?.edit?.components ?? []) as { components: { label: string; custom_id: string }[] }[];
  const approve = buttons.flatMap((r) => r.components).find((b) => b.label === "Approve");
  assert.ok(approve, "the connect reply carries an Approve button");
  // The press is acknowledged first (a deferred update) and edited into its answer after.
  await interact({ type: 3, data: { custom_id: approve.custom_id, values: [] } });
  const edited = (): string => JSON.stringify((rest.answers.get(`tok${ids}`) ?? []).filter((a) => a.edit));
  for (let k = 0; k < 400 && !edited().includes("Connected"); k++) await new Promise((r) => setTimeout(r, 5));
  assert.match(edited(), /Connected/);
  const poll = await call("POST", ROUTES.loginPoll, credential);
  assert.equal(poll.status, 200, poll.text);
  assert.equal((JSON.parse(poll.text) as { state: string }).state, "approved");
  const rows = await db.all(db.k.selectFrom("main.mcp_tokens").select(["login", "restricted", "can_agent", "can_answer"]).where("token_hash", "=", sha256hex(credential)));
  assert.deepEqual(rows.map((r) => ({ ...r })), [{ login: "olli", restricted: 1, can_agent: 0, can_answer: 0 }]);
});

test("every route and MCP tool refuses the restricted credential, or answers it as it answers no credential", async () => {
  const own = new Set([`POST ${ROUTES.claim}`, `POST ${ROUTES.status}`, `POST ${ROUTES.loginPoll}`]);
  const { findings, count } = await sweep(credential, (m, p) => own.has(`${m} ${p}`));
  assert.ok(count > 500, `swept ${count} requests`);
  assert.deepEqual(findings, []);
});

test("its status and claim routes answer, and the claim leases only its owner's review-channel review", async () => {
  const status = await call("POST", ROUTES.status, credential, { slots: 4, busy: 0, readiness: "ready", harness: "claude", models: { top: "opus" }, reserve: { fiveHour: 0, weekly: 0 } });
  assert.equal(status.status, 200, status.text);
  const pias = await queue(5, "pia");
  const pipeline = await queue(4, null);
  const own = await queue(4, "olli");

  const first = await call("POST", ROUTES.claim, credential, claimBody());
  assert.equal(first.status, 200, first.text);
  const lease = (JSON.parse(first.text) as { lease: { id: number; secret: string } | null }).lease;
  assert.ok(lease, `leased nothing: ${first.text}`);
  assert.equal(lease.id, own);
  const second = await call("POST", ROUTES.claim, credential, claimBody());
  assert.equal((JSON.parse(second.text) as { lease: unknown }).lease, null, second.text);
  for (const id of [pias, pipeline]) assert.equal(await stateOf(id), "queued", `call ${id} stays queued for others`);

  // The lease secret reaches its own call's bundle, and no route outside its lease.
  const b = await call("GET", ROUTES.bundle, lease.secret);
  assert.equal(b.status, 200, b.text);
  assert.equal((JSON.parse(b.text) as { callId: number }).callId, own);
  const { findings } = await sweep(lease.secret, (_m, p) => isLeasePath(p));
  assert.deepEqual(findings, []);
});

test("connecting the runner gives Olli nothing more in Discord: every command and component answers as before, and /autocraft do is refused", async () => {
  const now = await everyInteraction();
  assert.deepEqual([...now.keys()], [...beforeRunner.keys()]);
  const changed = [...now].filter(([k, v]) => beforeRunner.get(k) !== v).map(([k, v]) => `${k}: ${beforeRunner.get(k)} -> ${v}`);
  assert.deepEqual(changed, []);
  assert.match(await command("autocraft do"), /Commands need an AutoCraft login with write access\. Nothing ran\./);
  assert.ok(now.size > 10, `swept ${now.size} interactions`);
});

test("once Olli unlinks his Discord account, the credential is refused on its own routes", async () => {
  assert.match(await command("autocraft account unlink", []), /Unlinked/);
  for (const path of [ROUTES.claim, ROUTES.status]) {
    const r = await call("POST", path, credential, path === ROUTES.claim ? claimBody() : { slots: 1, busy: 0, readiness: "ready", harness: "claude", models: { top: "opus" }, reserve: { fiveHour: 0, weekly: 0 } });
    assert.equal(r.status, 401, `${path}: ${r.text}`);
  }
});
