// A restricted Task Runner (src/remote/restricted.ts) leases the calls of the review its owner started from a review channel on their
// own item, and nothing else: not another user's queued review-channel review, not a pipeline call, and not its owner's review once a
// maintainer approved the item.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { before, test } from "node:test";
import { linkProven } from "../src/data/access/index.ts";
import { REVIEW_WINDOW_MS, addReviewStart, countReviewStart, pruneReviewStarts } from "../src/data/discord/index.ts";
import { loadRunnerSnapshot } from "../src/data/runners/index.ts";
import { randomToken, sha256hex } from "../src/dash/server/crypto.ts";
import type { RestrictedCaller } from "../src/dash/mcp/tokens.ts";
import { enqueueCall, parseClaim, REQUIRED_HELPER } from "../src/remote/calls.ts";
import { approveRestrictedLogin, startLogin } from "../src/remote/device-login.ts";
import { parseStatus, storeStatus } from "../src/remote/helpers.ts";
import { PROTOCOL_VERSION } from "../src/remote/protocol.ts";
import { claimRestricted } from "../src/remote/restricted.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";

mkdirSync(SCRATCH, { recursive: true });
const db = await connectDb(join(mkdtempSync(join(SCRATCH, "restricted-claim-")), "t.db"));
const t0 = Date.now();
const startedAt = new Date(t0 - 60_000).toISOString();
let olli: RestrictedCaller;

const bundle = { promptId: "review.opus", promptVersion: "1", tier: "top" as const, effort: "medium" as const, timeoutSeconds: 60, maxTurns: null, stdin: "x", system: null, mounts: [], mcpServers: [], keepSession: false, hints: {} };
/** Queues a review call on `number`: bound to `forLogin` as a restricted review's turn, or unbound (a pipeline call). */
const queue = async (number: number, forLogin: string | null): Promise<number> =>
  await enqueueCall(db, {
    promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", askedModel: "opus", items: [{ repo: "photocraft", number }], level: 0, maxAttempts: 1, bundle,
    ...(forLogin !== null && { forLogin, boundSlot: true, restricted: true }),
  }, Date.now());
const claim = async () => await claimRestricted(db, olli, parseClaim({ requestId: `req-${randomToken(8)}`, protocol: PROTOCOL_VERSION, helperVersion: REQUIRED_HELPER, harness: "claude", harnessVersion: "2.1", tiers: { top: "opus" } }), Date.now());
const stateOf = async (id: number) => (await db.get(db.k.selectFrom("remote_calls").select(["state", "token_id"]).where("id", "=", id)))!;

before(async () => {
  await db.run(db.k.insertInto("tracked_repos").values({ name: "photocraft", pipeline: 1 }).onConflict((oc) => oc.doNothing()));
  await putRepos(db, [{ name: "photocraft", visibility: "public" }]);
  for (const [number, author] of [[4, "olli"], [5, "pia"]] as const) {
    await db.run(db.k.insertInto("items").values({ repo: "photocraft", number, kind: "pr", state: "OPEN", title: `Fix ${number}`, body: "", author, head_oid: `sha${number}`, url: `https://github.com/storytold/photocraft/pull/${number}` }));
    // Each author started a review of their own pull request from a review channel.
    await db.run(db.k.insertInto("item_state").values({ repo: "photocraft", number, kind: "pr", state: "working", goal: "review", started_by: author, started_at: startedAt, started_via: "discord", updated_at: startedAt }));
    await addReviewStart(db, { author: `hash-${author}`, repo: "photocraft", number, head: `sha${number}`, at: startedAt, shared: false, login: author });
    // Its review runs (its calls are queued below).
    await db.run(db.k.insertInto("tasks").values({ repo: "photocraft", number, kind: "review", pushes: 0, state: "running", created_at: startedAt }));
  }
  // Olli, verified through /verify with no dashboard access, connected his runner from Discord.
  await linkProven(db, "hash-olli", "olli", startedAt);
  const credential = randomToken(16);
  const { userCode } = await startLogin(db, { credentialHash: sha256hex(credential), label: "laptop", machine: { hostname: "h", platform: "linux", arch: "x64" }, helperVersion: "1.16.5" }, "10.0.0.1", "http://x");
  const r = await approveRestrictedLogin(db, "olli", "hash-olli", { guild: "g1", roles: ["r1"], userSealed: "" }, userCode.replace("-", ""));
  assert.ok(r && r !== "taken");
  const tokenId = Number(r.row.id);
  await storeStatus(db, tokenId, "olli", parseStatus({ slots: 4, busy: 0, readiness: "ready", harness: "claude", models: { top: "opus" }, reserve: { fiveHour: 0, weekly: 0 } }), t0);
  olli = { kind: "restricted", tokenId, login: "olli", discordUser: "hash-olli", expiresAt: new Date(t0 + 86_400_000).toISOString() };
});

test("a restricted runner leases its owner's review-channel review, not another user's review or a pipeline call", async () => {
  const pias = await queue(5, "pia");
  const pipeline = await queue(4, null);
  const own = await queue(4, "olli");

  const first = await claim();
  assert.ok(first.lease, `leased nothing: ${"reason" in first ? first.reason : ""}`);
  assert.deepEqual({ ...await stateOf(own) }, { state: "leased", token_id: olli.tokenId });

  const second = await claim();
  assert.equal(second.lease, null);
  for (const id of [pias, pipeline]) assert.equal((await stateOf(id)).state, "queued", `call ${id} stays queued for others`);
});

test("once a maintainer approves the item, its owner's restricted runner no longer leases its review", async () => {
  await db.run(db.k.updateTable("item_state").set({ approved_by: "nora", approved_at: new Date().toISOString(), approved_via: "github" }).where("repo", "=", "photocraft").where("number", "=", 4));
  const again = await queue(4, "olli");
  const r = await claim();
  assert.equal(r.lease, null);
  assert.equal((await stateOf(again)).state, "queued");
});

test("a review-channel start claimed on a shared runner counts toward its poster's daily limit, and none past it", async () => {
  const marks = async () => (await loadRunnerSnapshot(db, Date.now(), { started: async () => ({ live: [], prs: [] }), denials: async () => new Map() })).reviewMarks;
  // Pia has no restricted runner; her start that went uncounted is read all the same, so routing can count it.
  assert.deepEqual(pick((await marks())?.get("photocraft#5")), { login: "pia", counted: false, used: 0 });
  await addReviewStart(db, { author: "hash-pia", repo: "photocraft", number: 6, head: "sha6", at: startedAt });
  const now = new Date().toISOString();
  assert.equal(await countReviewStart(db, { repo: "photocraft", number: 5 }, startedAt, 1, now), false, "at the limit it does not count");
  assert.equal(await countReviewStart(db, { repo: "photocraft", number: 5 }, startedAt, 2, now), true);
  assert.deepEqual(pick((await marks())?.get("photocraft#5")), { login: "pia", counted: true, used: 2 }, "the start counts, beside her other one");
  assert.equal(await countReviewStart(db, { repo: "photocraft", number: 5 }, startedAt, 2, now), true, "a counted start stays counted");
});

const pick = (m: { login: string; counted?: boolean; used?: number } | undefined) => m && { login: m.login, counted: m.counted, used: m.used };

test("past the window an unfinished review keeps its uncounted start and mark, and a finished review's are pruned", async () => {
  const old = new Date(Date.now() - 2 * REVIEW_WINDOW_MS).toISOString();
  for (const number of [7, 8]) await addReviewStart(db, { author: "hash-pia", repo: "photocraft", number, head: `sha${number}`, at: old, shared: false, login: "pia" });
  await db.run(db.k.insertInto("tasks").values({ repo: "photocraft", number: 7, kind: "review", pushes: 0, state: "queued", created_at: old }));
  await db.run(db.k.insertInto("tasks").values({ repo: "photocraft", number: 8, kind: "review", pushes: 0, state: "done", created_at: old, ended_at: old }));
  await pruneReviewStarts(db, Date.now());
  const marks = (await loadRunnerSnapshot(db, Date.now(), { started: async () => ({ live: [], prs: [] }), denials: async () => new Map() })).reviewMarks;
  assert.equal(marks?.get("photocraft#7")?.counted, false, "the queued review's start still waits to be counted");
  assert.equal(marks?.get("photocraft#8"), undefined);
  const left = async (table: "discord_review_starts" | "review_channel_items") =>
    (await db.all(db.k.selectFrom(table).select("number").where("repo", "=", "photocraft").where("number", "in", [7, 8]))).map((r) => Number(r.number));
  assert.deepEqual(await left("discord_review_starts"), [7]);
  assert.deepEqual(await left("review_channel_items"), [7]);
  assert.equal(await countReviewStart(db, { repo: "photocraft", number: 7 }, old, 20, new Date().toISOString()), true, "and counts when a shared runner claims it");
});
