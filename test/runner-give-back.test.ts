// A Task Runner that keeps giving its bound calls back cools off; a busy one keeps its calls and is not counted. One refreshing its
// login or holding for its reserve until a known time keeps them until then, and the model queue names that wait.
import assert from "node:assert/strict";
import { queryDb } from "../src/db/query-db.ts";
import { dropSnapshotCache } from "../src/data/runners/snapshot-cache.ts";
import { DROP_DEDUPE_MS, DROP_LIMIT } from "../src/remote/cooloff.ts";
import { GIVE_BACK_AFTER_MS, giveBackCheck } from "../src/runner/core-route.ts";
import { both, NOW, seedCall, seedRunners } from "./data/runners-helpers.ts";
import { createToken } from "../src/dash/mcp/tokens.ts";
import { enqueueCall } from "../src/remote/calls.ts";
import { parseStatus, storeStatus } from "../src/remote/helpers.ts";
import { queueView } from "../src/remote/queue-view.ts";

both("giveBackCheck: repeated not-ready give-backs cool the runner's credential off; a busy runner's waiting call is not given back", async ({ db }) => {
  const q = queryDb(db);
  const [notReady, busy] = await seedRunners(db, 2);
  await q.run(q.k.updateTable("main.remote_helpers").set({ readiness: "failing" }).where("token_id", "=", notReady!));
  // u1's one slot runs a call, so it is full.
  await q.run(q.k.updateTable("main.remote_helpers").set({ slots: 1 }).where("token_id", "=", busy!));
  await seedCall(db, { state: "leased", tokenId: busy!, userLogin: "u1", tier: "top" });
  const cooloff = async (token: number) => q.get(q.k.selectFrom("main.remote_runner_cooloffs").select(["until", "reason"]).where("token_id", "=", token));

  for (let i = 0; i < DROP_LIMIT; i++) {
    const at = NOW + i * (DROP_DEDUPE_MS + 60_000), back = at + GIVE_BACK_AFTER_MS;
    await q.run(q.k.updateTable("main.remote_helpers").set({ reported_at: back }).where("token_id", "in", [notReady!, busy!]));
    await q.run(q.k.updateTable("main.remote_calls").set({ heartbeat_at: back }).where("state", "=", "leased"));
    dropSnapshotCache(db);
    const gone = giveBackCheck(db, "u0", "org/b", "top"), full = giveBackCheck(db, "u1", "org/b", "top");
    assert.equal(await gone(at), null);
    assert.match((await gone(back)) ?? "", /not-ready/);
    await gone.gaveBack(1000 + i, back);
    assert.equal(await full(at), null);
    assert.equal(await full(back), null, "a busy runner keeps its call");
    assert.equal(full.unable(), false);
  }
  const c = await cooloff(notReady!);
  assert.ok(c && Number(c.until) > NOW, "the runner that kept giving calls back is cooling off");
  assert.match(c.reason ?? "", /gave its calls back .*not ready/);
  assert.equal(await cooloff(busy!), undefined, "the busy runner is not");
});

both("giveBackCheck: a turn on a runner refreshing its login or holding for its reserve until a known time waits for it, up to the hold limit", async ({ db }) => {
  const q = queryDb(db);
  const HOLD = 30 * 60_000, MIN = 60_000, at = NOW, iso = (ms: number) => new Date(ms).toISOString();
  const [refresh, quota, quotaOpen, quotaLong, failing] = await seedRunners(db, 5);
  const set = async (token: number, o: { readiness: string; until?: number | null; idle?: number }) =>
    await q.run(q.k.updateTable("main.remote_helpers").set({ readiness: o.readiness, until: o.until == null ? null : iso(o.until), ...(o.idle !== undefined && { idle_claim_at: o.idle }) }).where("token_id", "=", token));
  const reported = async (ms: number) => {
    await q.run(q.k.updateTable("main.remote_helpers").set({ reported_at: ms }).where("token_id", "in", [refresh!, quota!, quotaOpen!, quotaLong!, failing!]));
    dropSnapshotCache(db);
  };
  await set(refresh!, { readiness: "login-refresh", until: at + 10 * MIN });
  await set(quota!, { readiness: "quota-held", until: at + 10 * MIN });
  await set(quotaOpen!, { readiness: "quota-held", until: null });
  await set(quotaLong!, { readiness: "quota-held", until: at + 3 * HOLD });
  await set(failing!, { readiness: "failing", until: at + 5 * MIN });
  await reported(at);
  const check = (login: string) => giveBackCheck(db, login, "org/b", "top", "slots", HOLD);
  const [r, h, open, long, notReady] = ["u0", "u1", "u2", "u3", "u4"].map(check);
  const late = at + GIVE_BACK_AFTER_MS;
  for (const c of [r!, h!, open!, long!, notReady!]) assert.equal(await c(at, 0), null);

  // An end within the hold limit keeps the call past the give-back wait; no end, an end past the limit or another readiness does not.
  assert.equal(await r!(late, GIVE_BACK_AFTER_MS), null, "a login refresh with a known end keeps the call");
  assert.equal(r!.holding(), true);
  assert.equal(await h!(late, GIVE_BACK_AFTER_MS), null, "a usage hold with a known end keeps the call");
  assert.equal(h!.holding(), true);
  assert.match((await open!(late, GIVE_BACK_AFTER_MS)) ?? "", /quota-held/, "a usage hold with no known end gives the call back");
  assert.equal(open!.holding(), false);
  assert.match((await long!(late, GIVE_BACK_AFTER_MS)) ?? "", /quota-held/, "a usage hold that ends past the limit gives the call back");
  assert.match((await notReady!(late, GIVE_BACK_AFTER_MS)) ?? "", /not-ready/, "a runner that is not ready gives the call back as before");

  // At the hold limit the call goes back at once.
  assert.match((await r!(late + 1000, HOLD)) ?? "", /login-refresh/, "the hold ends at the limit");
  assert.equal(r!.holding(), false);

  // An end that passes without the runner taking calls again starts the give-back wait there.
  const end = at + 10 * MIN;
  await reported(end);
  assert.equal(await h!(end + 15_000, 10 * MIN), null, "just past the end the give-back wait has only started");
  assert.equal(h!.holding(), false);
  assert.match((await h!(end + GIVE_BACK_AFTER_MS + 15_000, 12 * MIN)) ?? "", /quota-held/, "the give-back wait from the end");

  // A runner that is ready again ends the hold: the call stays for it.
  const ready = check("u0");
  await reported(late);
  assert.equal(await ready(late, GIVE_BACK_AFTER_MS), null);
  assert.equal(ready.holding(), true);
  await set(refresh!, { readiness: "ready", until: null, idle: late + 3 * MIN });
  await reported(late + 3 * MIN);
  assert.equal(await ready(late + 3 * MIN, GIVE_BACK_AFTER_MS + 3 * MIN), null);
  assert.equal(ready.holding(), false);
  assert.equal(ready.unable(), false, "the runner takes calls again");
});

both("giveBackCheck: a runner that stops taking calls during a hold, or a hold that starts at the limit, gives the call back by the 2-minute rule", async ({ db }) => {
  const q = queryDb(db);
  const HOLD = 30 * 60_000, MIN = 60_000, at = NOW, iso = (ms: number) => new Date(ms).toISOString();
  const [first, second] = await seedRunners(db, 2);
  const set = async (token: number, o: { readiness: string; until?: number | null }) => {
    await q.run(q.k.updateTable("main.remote_helpers").set({ readiness: o.readiness, until: o.until == null ? null : iso(o.until) }).where("token_id", "=", token));
    dropSnapshotCache(db);
  };
  const reported = async (ms: number) => {
    await q.run(q.k.updateTable("main.remote_helpers").set({ reported_at: ms, idle_claim_at: ms }).where("token_id", "in", [first!, second!]));
    dropSnapshotCache(db);
  };
  const check = (login: string) => giveBackCheck(db, login, "org/b", "top", "slots", HOLD);

  // A hold with a known end, then the runner is paused: the 2 minutes count from the pause, not from the old end.
  await set(first!, { readiness: "login-refresh", until: at + 10 * MIN });
  await reported(at);
  const paused = check("u0");
  assert.equal(await paused(at, 0), null);
  assert.equal(paused.holding(), true);
  await set(first!, { readiness: "paused" });
  await reported(at + MIN);
  assert.equal(await paused(at + MIN, MIN), null, "just paused");
  assert.equal(paused.holding(), false);
  assert.match((await paused(at + MIN + GIVE_BACK_AFTER_MS, MIN + GIVE_BACK_AFTER_MS)) ?? "", /not-ready/, "given back 2 minutes after the pause, long before the old end");

  // A call 29 minutes in the queue whose runner then holds with no known end: the 2-minute rule, not an instant give-back.
  const late = at + 29 * MIN;
  await set(second!, { readiness: "ready" });
  await reported(late);
  const open = check("u1");
  assert.equal(await open(late, 29 * MIN), null);
  await set(second!, { readiness: "quota-held", until: null });
  await reported(late + 2 * MIN);
  assert.equal(await open(late + 2 * MIN, 31 * MIN), null, "the hold has just begun");
  assert.match((await open(late + 2 * MIN + GIVE_BACK_AFTER_MS, 31 * MIN + GIVE_BACK_AFTER_MS)) ?? "", /quota-held/);
});

both("giveBackCheck: heldUntil ignores runners with another harness or without the turn's tier", async ({ db }) => {
  const q = queryDb(db);
  const HOLD = 30 * 60_000, MIN = 60_000, at = NOW, iso = (ms: number) => new Date(ms).toISOString();
  const [r0, r1] = await seedRunners(db, 2);
  const addRunner = async (login: string, hash: string, harness: string, models: Record<string, string>) => {
    const id = Number((await q.get(q.k.insertInto("main.mcp_tokens").values({ login, token_hash: hash, kind: "runner", created_at: "2026-05-01T00:00:00.000Z", expires_at: "2027-01-01T00:00:00.000Z" }).returning("id")))!.id);
    await q.run(q.k.insertInto("main.remote_helpers").values({
      token_id: id, login, readiness: "login-refresh", until: iso(at + 10 * MIN), harness, models: JSON.stringify(models),
      reserve: JSON.stringify({ fiveHour: 20, weekly: 20 }), reported_at: at, slots: 3, busy: 0,
    }));
    return id;
  };
  // Both logins' claude top runners are quota-held with no known end.
  await q.run(q.k.updateTable("main.remote_helpers").set({ readiness: "quota-held", until: null, reported_at: at }).where("token_id", "in", [r0!, r1!]));
  // u0 also has a codex runner refreshing until +10 min; u1 also has a small-only claude runner refreshing until +10 min.
  const codex = await addRunner("u0", "h-u0-codex", "codex", { top: "claude-opus-4" });
  const smallOnly = await addRunner("u1", "h-u1-small", "claude", { small: "claude-haiku-4" });
  dropSnapshotCache(db);

  const checkCodex = giveBackCheck(db, "u0", "org/b", "top", "slots", HOLD);
  const checkSmall = giveBackCheck(db, "u1", "org/b", "top", "slots", HOLD);
  assert.equal(await checkCodex(at, 0), null);
  assert.equal(await checkSmall(at, 0), null);
  assert.equal(checkCodex.holding(), false, "a codex runner's refresh end does not hold a claude turn");
  assert.equal(checkSmall.holding(), false, "a small-only runner's refresh end does not hold a top-tier turn");
  const late = at + GIVE_BACK_AFTER_MS;
  await q.run(q.k.updateTable("main.remote_helpers").set({ reported_at: late }).where("token_id", "in", [r0!, r1!, codex, smallOnly]));
  dropSnapshotCache(db);
  assert.match((await checkCodex(late, GIVE_BACK_AFTER_MS)) ?? "", /quota-held/);
  assert.match((await checkSmall(late, GIVE_BACK_AFTER_MS)) ?? "", /quota-held/);

  // Once u1's second claude runner offers the top tier, its refresh end holds the turn.
  await q.run(q.k.updateTable("main.remote_helpers").set({ models: JSON.stringify({ top: "claude-opus-4", small: "claude-haiku-4" }) }).where("token_id", "=", smallOnly));
  dropSnapshotCache(db);
  const checkTop = giveBackCheck(db, "u1", "org/b", "top", "slots", HOLD);
  assert.equal(await checkTop(late, GIVE_BACK_AFTER_MS), null);
  assert.equal(checkTop.holding(), true, "a claude runner offering the turn's tier holds the turn");
});

both("a bound call whose runner holds for its usage limit until a known time names that wait", async ({ db }) => {
  const q = queryDb(db);
  await q.run(q.k.insertInto("main.access").values({ login: "olga", role: "operator" }));
  const tokenId = (await createToken(db, "olga", "helper", { kind: "runner" })).row.id;
  const status = async (extra: Record<string, unknown>) => await storeStatus(db, tokenId, "olga", parseStatus({ slots: 2, busy: 0, harness: "claude", models: { top: "opus" }, reserve: { fiveHour: 0, weekly: 0 }, ...extra }));
  await status({ readiness: "quota-held" });
  const id = await enqueueCall(db, { promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", askedModel: "opus", items: [{ repo: "photocraft", number: 1 }], level: 0, maxAttempts: 1, forLogin: "olga", boundSlot: true,
    bundle: { promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", timeoutSeconds: 3600, maxTurns: null, stdin: "x", system: null, mounts: [], mcpServers: [], keepSession: false, hints: {} } });
  const why = async () => (await queueView(db, Date.now(), true)).calls.find((c) => c.id === id)?.why.text ?? "";

  assert.match(await why(), /not ready/, "a usage hold with no known end: the runner is not ready");
  await status({ readiness: "quota-held", until: new Date(Date.now() + 20 * 60_000).toISOString() });
  const held = await why();
  assert.match(held, /olga's Task Runner \(usage limit until \d\d:\d\d UTC\)/, "the hold and when it ends");
  assert.doesNotMatch(held, /not ready/);
});
