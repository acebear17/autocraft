// Steering a running call: a message queued for a call's live lease goes out in its heartbeat replies until a heartbeat
// acknowledges it; a call that is not running, or whose lease cannot be steered, reports it not delivered; a message still
// pending when its lease ends is not delivered, and the call's next lease never gets it.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { addLogin } from "../src/access.ts";
import { writeSetting } from "../src/data/control/index.ts";
import { handleMcp, type McpEnv } from "../src/dash/mcp/index.ts";
import { createToken } from "../src/dash/mcp/tokens.ts";
import { HttpError } from "../src/dash/server/util.ts";
import type { Role } from "../src/dash/types.ts";
import { bundleOf, claimCall, enqueueCall, expireLeases, leaseHeartbeat, parseClaim, STEER_HELPER, steerable, submitCall, withdrawCall, type Caller } from "../src/remote/calls.ts";
import { PROTOCOL_VERSION, STEER_PENDING_MAX, type Claim, type TaskBundle } from "../src/remote/protocol.ts";
import { steerByUser, steerCall, steerState } from "../src/remote/steer.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "remote-steer-"));
const db = await connectDb(join(dir, "t.db"));
// Steering mode is off by default (call_steering); these tests cover it switched on.
await writeSetting(db, "call_steering", "1");
after(async () => {
  await db.close();
  rmSync(dir, { recursive: true, force: true });
});

const now = new Date().toISOString();
await putRepos(db, { name: "photocraft", owner: "storytold", visibility: "public" });
await db.run(db.k.insertInto("items").values({ repo: "photocraft", number: 7, kind: "pr", state: "OPEN", title: "Export loses quality", body: "b", author: "alice", created_at: now, updated_at: now }));
await addLogin(db, "cli", "bob", "maintainer", null);
const caller: Caller = { tokenId: (await createToken(db, "bob", "helper", { kind: "runner" })).row.id, login: "bob", role: "maintainer" };

/** A sandboxed call's hints stream JSON output; a call without a sandbox prints one JSON result. */
const STREAMED = ["-p", "--model", "opus", "--output-format", "stream-json", "--verbose"];
const JSON_OUT = ["-p", "--model", "opus", "--output-format", "json"];
const bundleWith = (args: string[]): Omit<TaskBundle, "callId"> => ({ promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", timeoutSeconds: 600, maxTurns: 10, stdin: "review it", system: null, mounts: [], mcpServers: [], keepSession: false, hints: { claude: { args } } });
const queue = async (args = STREAMED) => await enqueueCall(db, { promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", askedModel: "opus", items: [{ repo: "photocraft", number: 7 }], level: 2, maxAttempts: 3, bundle: bundleWith(args) });
let claims = 0;
/** A claim body as the runner sends it, read by the claim route's parser. */
const body = (extra: Record<string, unknown> = {}) => ({ requestId: `steer-claim-${String(++claims).padStart(4, "0")}`, protocol: PROTOCOL_VERSION, helperVersion: STEER_HELPER, harness: "claude", harnessVersion: "2.1", tiers: { top: "opus" }, steer: true, ...extra });
const lease = async (extra: Record<string, unknown> = {}) => (await claimCall(db, caller, parseClaim(body(extra)), async () => true)).lease!;
/**
 * An MCP session of a credential that sends commands, for `login` with `role`, who may write to the repos `canWrite` allows.
 * Only the user read for a write has that access, as when the read user's cached permission is stale or missing.
 */
const mcp = (login: string, role: Role, canWrite: (repo: string) => boolean = () => true): McpEnv => ({
  db, baseUrl: null, credential: "connector", canAnswer: true, expensive: () => 0, commandItems: () => 0,
  user: async (forWrite) => ({ login, role, canWrite: async (repo: string) => forWrite && canWrite(repo), canRead: async () => true }) as never,
});
const tool = async (e: McpEnv, name: string, args: unknown) => ((await handleMcp(e, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })) as { result: { isError?: boolean; content: { text: string }[] } }).result;
/** The JSON a tool reply frames after its header line. */
const framed = (text: string): unknown => JSON.parse(text.slice(text.indexOf("\n["), text.lastIndexOf("]") + 1));
const end = async (secret: string) => assert.deepEqual(await submitCall(db, secret, { ok: true, text: "ok", model: "claude-opus-4", usage: { inputTokens: 1, outputTokens: 1 }, durationMs: 10 }), { accepted: true });

test("a claim says it steers from protocol 6 on; an older one's field is not read, a newer protocol is refused", () => {
  assert.equal(parseClaim(body()).steer, true);
  assert.equal(parseClaim(body({ protocol: 5 })).steer, undefined);
  assert.throws(() => parseClaim(body({ steer: "yes" })), (e: unknown) => e instanceof HttpError && e.status === 400);
  assert.throws(() => parseClaim(body({ protocol: PROTOCOL_VERSION + 1 })), (e: unknown) => e instanceof HttpError && e.status === 409);
});

test("a steer message goes out in each heartbeat reply until a heartbeat acknowledges it", async () => {
  const id = await queue();
  const l = await lease();
  assert.equal(l.id, id);
  assert.equal((await bundleOf(db, l.secret))?.steer, true, "a protocol 6 claude claim leases a stream-json call as steerable");
  assert.deepEqual(await leaseHeartbeat(db, l.secret, { phase: "running" }), { ok: true }, "nothing queued, nothing sent");
  const sent = await steerCall(db, id, "The PR has a new head: review that one.", "review-push");
  assert.deepEqual(sent, { queued: true, seq: 1 });
  const first = await leaseHeartbeat(db, l.secret, { phase: "running" });
  assert.deepEqual(first?.steer, [{ seq: 1, text: "The PR has a new head: review that one.", by: "review-push" }]);
  assert.deepEqual((await leaseHeartbeat(db, l.secret, { phase: "running" }))?.steer, first?.steer, "unacknowledged, it is sent again");
  assert.deepEqual((await steerState(db, id)).map((m) => m.state), ["pending"]);
  assert.deepEqual(await leaseHeartbeat(db, l.secret, { phase: "running", steerAck: 1 }), { ok: true }, "acknowledged, it is not sent again");
  assert.deepEqual((await steerState(db, id)).map((m) => [m.seq, m.state, m.by]), [[1, "delivered", "review-push"]]);
  assert.deepEqual(await steerCall(db, id, "and one more", "bob"), { queued: true, seq: 2 }, "the next message of the call follows it");
  assert.deepEqual((await leaseHeartbeat(db, l.secret, { phase: "running" }))?.steer?.map((m) => m.seq), [2]);
  await end(l.secret);
  assert.deepEqual((await steerState(db, id)).map((m) => m.state), ["delivered", "not-delivered"], "the lease ended before the second was acknowledged");
});

test("a call that is not running, or whose lease cannot be steered, reports the message not delivered", async () => {
  const queued = await queue();
  const r = await steerCall(db, queued, "hello", "bob");
  assert.ok("reason" in r && /waits for a Task Runner/.test(r.reason), "a queued call");
  const old = await lease({ protocol: 5 });
  assert.equal(old.id, queued);
  assert.equal((await bundleOf(db, old.secret))?.steer, undefined);
  const before6 = await steerCall(db, queued, "hello", "bob");
  assert.ok("reason" in before6 && /cannot steer/.test(before6.reason), "a lease of a protocol 5 runner, which sent steer: true anyway");
  assert.deepEqual(await leaseHeartbeat(db, old.secret, { phase: "running", steerAck: 3 }), { ok: true });
  await end(old.secret);
  const ended = await steerCall(db, queued, "hello", "bob");
  assert.ok("reason" in ended && /not running: it is done/.test(ended.reason), "an ended call");
  const missing = await steerCall(db, 999_999, "hello", "bob");
  assert.ok("reason" in missing && /no such model call/.test(missing.reason));

  const json = await queue(JSON_OUT);
  const jl = await lease();
  assert.equal(jl.id, json);
  const out = await steerCall(db, json, "hello", "bob");
  assert.ok("reason" in out && /cannot steer/.test(out.reason), "a call without stream-json output takes no stream-json input");
  await withdrawCall(db, json, "test over");

  // A runner older than the steering minimum keeps stdin open after a quiet turn and would wait out the idle limit.
  const stale = await queue();
  const sl = await lease({ helperVersion: "1.16.1" });
  assert.equal(sl.id, stale);
  assert.equal((await bundleOf(db, sl.secret))?.steer, undefined, "a 1.16.1 claude claim that says it steers leases a stream-json call unsteerable");
  const tooOld = await steerCall(db, stale, "hello", "bob");
  assert.ok("reason" in tooOld && /cannot steer/.test(tooOld.reason) && tooOld.reason.includes(`minimum ${STEER_HELPER}`) && !tooOld.reason.includes("${"), "a lease of a runner older than the steering minimum");
  await end(sl.secret);

  assert.equal(steerable({ steer: true, harness: "codex", helperVersion: STEER_HELPER }, bundleWith(STREAMED)), false, "Codex cannot steer");
  assert.equal(steerable({ harness: "claude", helperVersion: STEER_HELPER }, bundleWith(STREAMED)), false, "a claim that did not say it steers");
  assert.equal(steerable({ steer: true, harness: "claude", helperVersion: "1.16.1" }, bundleWith(STREAMED)), false, "a helper older than the steering minimum");
  assert.equal(steerable({ steer: true, harness: "claude", helperVersion: STEER_HELPER }, bundleWith(STREAMED)), true, "the steering minimum steers");
  assert.equal(steerable({ steer: true, harness: "claude", helperVersion: "1.17.0" }, bundleWith(STREAMED)), true, "a newer helper steers");
});

test("a lease the server already counts as lost takes no message, and a lease holds only a few unacknowledged ones", async () => {
  const id = await queue();
  const l = await lease();
  await leaseHeartbeat(db, l.secret, { phase: "running" });
  const silent = await steerCall(db, id, "anyone there?", "bob", Date.now() + 3 * 3600_000);
  assert.ok("reason" in silent && /lease is lost/.test(silent.reason), "no heartbeat for the whole idle window: the next heartbeat gets 410, so the message is refused at once");
  const results = [];
  for (let i = 0; i < STEER_PENDING_MAX + 2; i++) results.push(await steerCall(db, id, `message ${i}`, "bob"));
  assert.equal(results.filter((r) => "queued" in r).length, STEER_PENDING_MAX);
  assert.ok(results.slice(STEER_PENDING_MAX).every((r) => "reason" in r && /already wait/.test(r.reason)));
  assert.equal((await leaseHeartbeat(db, l.secret, { phase: "running" }))?.steer?.length, STEER_PENDING_MAX, "a reply repeats no more than the cap");
  await end(l.secret);
});

test("a message pending when its lease ends is not delivered, and the call's next lease does not get it", async () => {
  const id = await queue();
  const first = await lease();
  assert.equal(first.id, id);
  assert.deepEqual(await steerCall(db, id, "look at the new head", "bob"), { queued: true, seq: 1 });
  // The runner went quiet: its lease is lost and the call goes back to the queue.
  await db.run(db.k.updateTable("remote_calls").set((eb) => ({ heartbeat_at: eb("heartbeat_at", "-", 3600_000), leased_at: eb("leased_at", "-", 3600_000) })).where("id", "=", id));
  await expireLeases(db);
  assert.equal((await db.get(db.k.selectFrom("remote_calls").select("state").where("id", "=", id)))?.state, "queued");
  assert.deepEqual((await steerState(db, id)).map((m) => m.state), ["not-delivered"]);
  const second = await lease();
  assert.equal(second.id, id);
  assert.deepEqual(await leaseHeartbeat(db, second.secret, { phase: "running", steerAck: 1 }), { ok: true }, "the earlier lease's message stays behind");
  assert.deepEqual(await steerCall(db, id, "again", "bob"), { queued: true, seq: 2 });
  assert.deepEqual((await leaseHeartbeat(db, second.secret, { phase: "running", steerAck: 1 }))?.steer?.map((m) => m.seq), [2], "an ack of the earlier lease's seq leaves the new lease's message pending");
  await withdrawCall(db, id, "test over");
});

test("steering by a person takes the permission of cancelling the call's work, checks the text and is audited", async () => {
  const id = await queue();
  const l = await lease();
  const viewer = { login: "carol", role: "viewer" as const, canWrite: async () => true };
  await assert.rejects(steerByUser(db, viewer, id, "hi"), (e: unknown) => e instanceof HttpError && e.status === 403);
  const noWrite = { login: "dave", role: "maintainer" as const, canWrite: async () => false };
  await assert.rejects(steerByUser(db, noWrite, id, "hi"), (e: unknown) => e instanceof HttpError && e.status === 403);
  const bob = { login: "bob", role: "maintainer" as const, canWrite: async (repo: string) => repo === "photocraft" };
  await assert.rejects(steerByUser(db, bob, id, "   "), (e: unknown) => e instanceof HttpError && e.status === 400);
  assert.deepEqual(await steerByUser(db, bob, id, "use the new head", "mcp"), { queued: true, seq: 1 });
  assert.deepEqual((await leaseHeartbeat(db, l.secret, { phase: "running" }))?.steer, [{ seq: 1, text: "use the new head", by: "bob" }]);
  const audit = await db.get(db.k.selectFrom("audit").select(["login", "action", "target"]).where("action", "=", "call-steer"));
  assert.deepEqual({ ...audit }, { login: "bob", action: "call-steer", target: "photocraft#7" });
  await withdrawCall(db, id, "test over");
});

test("a queued message that an expired lease left behind reads not delivered through model_call_steers", async () => {
  const id = await queue();
  await lease();
  const bob = mcp("bob", "maintainer", (repo) => repo === "photocraft");
  const sent = await tool(bob, "steer_model_call", { id, text: "look at the new head" });
  assert.equal(sent.isError, undefined);
  assert.match(sent.content[0]!.text, /Queued as message 1/);
  assert.match(sent.content[0]!.text, /model_call_steers/, "the reply says where to check delivery later");
  const before = await tool(bob, "model_call_steers", { id });
  assert.deepEqual((framed(before.content[0]!.text) as { state: string }[]).map((m) => m.state), ["pending"], "the lease still runs");
  // The runner went quiet: its lease is lost and expires, with the message unacknowledged.
  await db.run(db.k.updateTable("remote_calls").set((eb) => ({ heartbeat_at: eb("heartbeat_at", "-", 3600_000), leased_at: eb("leased_at", "-", 3600_000) })).where("id", "=", id));
  await expireLeases(db);
  const after = await tool(bob, "model_call_steers", { id });
  assert.equal(after.isError, undefined);
  assert.match(after.content[0]!.text, /1 not delivered/);
  const rows = framed(after.content[0]!.text) as Record<string, unknown>[];
  assert.deepEqual(rows.map((m) => [m.seq, m.by, m.state, m.deliveredAt]), [[1, "bob", "not-delivered", null]]);
  assert.ok(!JSON.stringify(rows).includes("new head"), "the message text is not shown");
  await withdrawCall(db, id, "test over");
});

test("model_call_steers takes steering's permission", async () => {
  const id = await queue();
  await lease();
  const noWrite = await tool(mcp("dave", "maintainer", () => false), "model_call_steers", { id });
  assert.equal(noWrite.isError, true);
  assert.match(noWrite.content[0]!.text, /write access to photocraft/);
  assert.equal((await tool(mcp("carol", "viewer"), "model_call_steers", { id })).isError, true, "a viewer is refused");
  const quiet = await tool(mcp("bob", "maintainer"), "model_call_steers", { id });
  assert.equal(quiet.isError, undefined);
  assert.match(quiet.content[0]!.text, /No steer messages/);
  const missing = await tool(mcp("olga", "operator"), "model_call_steers", { id: 999_999 });
  assert.equal(missing.isError, true);
  assert.match(missing.content[0]!.text, /no such model call/);
  await withdrawCall(db, id, "test over");
});
