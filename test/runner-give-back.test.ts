// A Task Runner that keeps giving its bound calls back cools off; a busy one keeps its calls and is not counted. One refreshing its
// login or holding for its reserve until a known time keeps them until then, and the model queue names that wait. A turn whose
// runner stays full until its queue limit goes back without counting as an infra failure; so does the gate's push check.
import assert from "node:assert/strict";
import { mock } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { queryDb } from "../src/db/query-db.ts";
import { dropSnapshotCache } from "../src/data/runners/snapshot-cache.ts";
import { dropQueueCache } from "../src/data/runners/calls-shared.ts";
import { loadCallPolls } from "../src/data/runners/calls-read.ts";
import { DROP_DEDUPE_MS, DROP_LIMIT } from "../src/remote/cooloff.ts";
import { GIVE_BACK_AFTER_MS, giveBackCheck } from "../src/runner/core-route.ts";
import { both, NOW, seedCall, seedRunners } from "./data/runners-helpers.ts";
import { createToken } from "../src/dash/mcp/tokens.ts";
import { awaitCall, enqueueCall, withdrawCall } from "../src/remote/calls.ts";
import { allocation, GivenBackError, WaitLimitError } from "../src/agents/call.ts";
import { CALL_WAIT_LIMIT } from "../src/data/jobs/index.ts";
import { resetTries, retryRule } from "../src/task/retry.ts";
import { GIVEN_BACK, NO_ROOM } from "../src/task/contract.ts";
import { askTaskRunner, PUSH_CHECK_ID, PUSH_CHECK_QUEUE_WAIT_MS } from "../src/task/push-check.ts";
import { insertRun, insertTask, moveTask } from "../src/data/task/index.ts";
import { InfraError } from "../src/effects/infra.ts";
import { parseStatus, storeStatus } from "../src/remote/helpers.ts";
import { queueView } from "../src/remote/queue-view.ts";
import { noteRoomSeen } from "../src/data/runners/calls-queue.ts";
import { unlease } from "../src/data/runners/calls-unlease.ts";
import { withoutListen } from "./helpers/local-notify.ts";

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

both("giveBackCheck: a hold's end reported by a runner of the login that would not take the turn (another harness, without its tier, a helper too old for workspaces, or the credential that declined the call) does not keep it", async ({ db }) => {
  const q = queryDb(db);
  const HOLD = 30 * 60_000, MIN = 60_000, at = NOW, iso = (ms: number) => new Date(ms).toISOString();
  // u0..u3 each have a claude runner offering the top tier, held for its reserve with no known end.
  const held = await seedRunners(db, 4);
  await q.run(q.k.updateTable("main.remote_helpers").set({ readiness: "quota-held", until: null }).where("token_id", "in", held));
  // Each login's second runner reports a login refresh that ends in 10 minutes: u0's runs codex, u1's is claude without the top tier,
  // u2's helper is too old for workspaces, and u3's is the credential that declined the call.
  const others: { login: string; harness: string; models: Record<string, string>; helperVersion?: string; refused?: boolean }[] = [
    { login: "u0", harness: "codex", models: { top: "gpt-6-astra", small: "gpt-6-mini" } },
    { login: "u1", harness: "claude", models: { small: "claude-haiku-4" } },
    { login: "u2", harness: "claude", models: { top: "claude-opus-4" }, helperVersion: "1.3.2" },
    { login: "u3", harness: "claude", models: { top: "claude-opus-4" }, refused: true },
  ];
  const refusedByLogin = new Map<string, number>();
  for (const o of others) {
    const id = Number((await q.get(q.k.insertInto("main.mcp_tokens").values({ login: o.login, token_hash: `h2-${o.login}`, kind: "runner", created_at: "2026-05-01T00:00:00.000Z", expires_at: "2099-01-01T00:00:00.000Z" }).returning("id")))!.id);
    if (o.refused) refusedByLogin.set(o.login, id);
    await q.run(q.k.insertInto("main.remote_helpers").values({ token_id: id, login: o.login, readiness: "login-refresh", until: iso(at + 10 * MIN), harness: o.harness, models: JSON.stringify(o.models),
      helper_version: o.helperVersion ?? null, reserve: JSON.stringify({ fiveHour: 20, weekly: 20 }), reported_at: at, slots: 3, busy: 0 }));
  }
  await q.run(q.k.updateTable("main.remote_helpers").set({ reported_at: at }).where("token_id", "in", held));
  dropSnapshotCache(db);

  for (const login of ["u0", "u1", "u2", "u3"]) {
    const check = giveBackCheck(db, login, "org/b", "top", "slots", HOLD);
    const refused = refusedByLogin.get(login) ?? null;
    if (refused !== null) check.watch(1, null, refused);
    assert.equal(await check(at, 0), null, `${login}: the hold has just begun`);
    assert.equal(check.holding(), false, `${login}: no runner that takes the turn named an end`);
    assert.match((await check(at + GIVE_BACK_AFTER_MS, GIVE_BACK_AFTER_MS)) ?? "", /quota-held/, `${login}: given back by the 2-minute rule`);
    assert.equal(check.holding(), false);
  }
});

both("a bound call whose runner holds for its usage limit until a known time within the turn's queue limit names that wait", async ({ db }) => {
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
  // An end past the turn's queue limit: the turn gives the call back instead of waiting, so the hold is not named.
  await status({ readiness: "quota-held", until: new Date(Date.now() + 3 * 60 * 60_000).toISOString() });
  const far = await why();
  assert.match(far, /not ready/, "a hold ending hours away: the runner is not ready");
  assert.doesNotMatch(far, /usage limit/);
  // A sooner end reported by runners that would not take the turn (another harness, without its tier, a helper too old for workspaces, or the credential that declined the call) is not the turn's hold.
  const otherRunners: readonly [string, { harness: string; models: Record<string, string>; helperVersion?: string; refused?: boolean }][] = [
    ["codex", { harness: "codex", models: { top: "gpt-6-astra" } }],
    ["haiku", { harness: "claude", models: { small: "claude-haiku-4" } }],
    ["old-helper", { harness: "claude", models: { top: "opus" }, helperVersion: "1.3.2" }],
    ["refused", { harness: "claude", models: { top: "opus" }, refused: true }],
  ];
  for (const [n, other] of otherRunners) {
    const otherId = (await createToken(db, "olga", `helper-${n}`, { kind: "runner" })).row.id;
    if (other.refused) {
      await q.run(q.k.updateTable("main.remote_calls").set({ refused_token: otherId }).where("id", "=", id));
      dropQueueCache(db);
      assert.equal((await loadCallPolls(db, [id], Date.now())).get(id)?.queued?.refusedToken, otherId, "loadCallPolls reports refused_token on queued calls");
    }
    await storeStatus(db, otherId, "olga", parseStatus({ slots: 2, busy: 0, reserve: { fiveHour: 0, weekly: 0 }, harness: other.harness, models: other.models, ...(other.helperVersion && { helperVersion: other.helperVersion }), readiness: "quota-held", until: new Date(Date.now() + 20 * 60_000).toISOString() }));
    const text = await why();
    assert.match(text, /not ready/, `${n}: the hold the turn waits for ends hours away`);
    assert.doesNotMatch(text, /usage limit/, `${n}: the other runner's end is not named`);
    // When the runner that would take the turn has a hold within the limit, a sooner end on an excluded runner does not hide it.
    await status({ readiness: "quota-held", until: new Date(Date.now() + 25 * 60_000).toISOString() });
    const kept = await why();
    assert.match(kept, /olga's Task Runner \(usage limit until \d\d:\d\d UTC\)/, `${n}: the taking runner's hold is still named`);
    await status({ readiness: "quota-held", until: new Date(Date.now() + 3 * 60 * 60_000).toISOString() });
    if (other.refused) {
      await q.run(q.k.updateTable("main.remote_calls").set({ refused_token: null }).where("id", "=", id));
      dropQueueCache(db);
    }
    await storeStatus(db, otherId, "olga", parseStatus({ slots: 2, busy: 0, reserve: { fiveHour: 0, weekly: 0 }, harness: other.harness, models: other.models, readiness: "paused" }));
  }
});

both("a turn whose bound runner stays full until its queue limit is given back and retried at once; one whose runner had room ends at the wait limit naming its state", async ({ db }) => {
  const q = queryDb(db);
  const HOLD = 30 * 60_000, LIMIT = 5 * 60_000, poll = allocation.pollMs;
  allocation.pollMs = 10;
  try {
    const [fullToken, roomy] = await seedRunners(db, 2);
    // Fresh in real time, since awaitCall reads Date.now(): u0's one slot runs another call, u1 has room and claims nothing.
    const fresh = async () => {
      const now = Date.now();
      await q.run(q.k.updateTable("main.remote_helpers").set({ reported_at: now, idle_claim_at: now }).where("token_id", "=", roomy!));
      await q.run(q.k.updateTable("main.remote_helpers").set({ reported_at: now }).where("token_id", "=", fullToken!));
      await q.run(q.k.updateTable("main.remote_calls").set({ heartbeat_at: now, leased_at: now - 5000 }).where("state", "=", "leased"));
      dropSnapshotCache(db);
    };
    await q.run(q.k.updateTable("main.remote_helpers").set({ slots: 1 }).where("token_id", "=", fullToken!));
    await seedCall(db, { state: "leased", tokenId: fullToken!, userLogin: "u0", tier: "top" });
    const turn = async (login: string) => {
      const id = await enqueueCall(db, { promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", askedModel: "opus", items: [{ repo: "org/b", number: 1 }], level: 0, maxAttempts: 1, forLogin: login, boundSlot: true,
        bundle: { promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", timeoutSeconds: 3600, maxTurns: null, stdin: "x", system: null, mounts: [], mcpServers: [], keepSession: false, hints: {} } });
      // It has waited past the limit already.
      await q.run(q.k.updateTable("main.remote_calls").set({ queued_ms: LIMIT + 60_000 }).where("id", "=", id));
      return id;
    };
    const ended = async (id: number) => q.get(q.k.selectFrom("main.remote_calls").select(["state", "error"]).where("id", "=", id));

    // The full runner: the call goes back, uncounted, and the try is retried at once with the infra count unchanged.
    await fresh();
    const busyCall = await turn("u0");
    const busy = giveBackCheck(db, "u0", "org/b", "top", "slots", HOLD);
    const e = await awaitCall(db, busyCall, { log: () => {}, maxWaitMs: LIMIT, giveBack: busy }).then(() => null, (x: unknown) => x);
    assert.ok(e instanceof GivenBackError, `given back, not ${String(e)}`);
    assert.match(e.message, /u0's Task Runner stayed full/);
    assert.equal(busy.full(), true);
    const row = await ended(busyCall);
    assert.equal(row?.state, "failed");
    assert.match(row?.error ?? "", /^given back: /);
    assert.equal(await q.get(q.k.selectFrom("main.remote_runner_cooloffs").select("token_id").where("token_id", "=", fullToken!)), undefined, "a full runner does not cool off");
    const tries = { ...resetTries("h1", null), infra: 3 }, at = new Date().toISOString();
    const d = retryRule(tries, { end: "infra", layer: "runner", error: `${GIVEN_BACK} ${e.message}` }, at);
    assert.ok(d.type === "backoff" && d.until === at && d.infraFailures === tries.infra, JSON.stringify(d));

    // The runner with room that did not take it: the wait limit, naming its state.
    await fresh();
    const roomCall = await turn("u1");
    const ok = giveBackCheck(db, "u1", "org/b", "top", "slots", HOLD);
    const w = await awaitCall(db, roomCall, { log: () => {}, maxWaitMs: LIMIT, giveBack: ok }).then(() => null, (x: unknown) => x);
    assert.ok(w instanceof WaitLimitError, `the wait limit, not ${String(w)}`);
    assert.ok(w.message.startsWith(CALL_WAIT_LIMIT));
    assert.match(w.message, /u1's runner: ok/);
    assert.equal(ok.full(), false);

    // A person's own-lane call uses no slots: at full slots it is never judged full, so it ends at the wait limit, not given back.
    await fresh();
    const ownCall = await turn("u0");
    const own = giveBackCheck(db, "u0", "org/b", "top", "own", HOLD);
    const o = await awaitCall(db, ownCall, { log: () => {}, maxWaitMs: LIMIT, giveBack: own }).then(() => null, (x: unknown) => x);
    assert.ok(o instanceof WaitLimitError, `the wait limit, not ${String(o)}`);
    assert.match(o.message, /u0's runner: ok/);
    assert.equal(own.full(), false);
  } finally {
    allocation.pollMs = poll;
  }
});

both("a push check whose bound runner stays full until its queue limit, or is offline for 2 minutes, is given back and retried at once, not ended as no room", async ({ db }) => {
  const q = queryDb(db);
  const poll = allocation.pollMs;
  allocation.pollMs = 10;
  // Every check started, so the end of the test settles those an earlier failed step left waiting in the queue.
  const started: { done: boolean }[] = [];
  try {
    const [fullToken, offlineToken] = await seedRunners(db, 2);
    // Fresh in real time, since awaitCall reads Date.now(): u0's one slot runs another call. Each write to the runner rows also
    // makes the call poller read the push-check call again.
    const fresh = async () => {
      const now = Date.now();
      await q.run(q.k.updateTable("main.remote_helpers").set({ reported_at: now }).where("token_id", "=", fullToken!));
      await q.run(q.k.updateTable("main.remote_helpers").set({ reported_at: now - 10 * 60_000 }).where("token_id", "=", offlineToken!));
      await q.run(q.k.updateTable("main.remote_calls").set({ heartbeat_at: now, leased_at: now - 5000 }).where("state", "=", "leased"));
      dropSnapshotCache(db);
    };
    await q.run(q.k.updateTable("main.remote_helpers").set({ slots: 1 }).where("token_id", "=", fullToken!));
    await seedCall(db, { state: "leased", tokenId: fullToken!, userLogin: "u0", tier: "top" });
    // A running conflict task whose open run is on `login`'s Task Runner.
    const running = async (number: number, login: string) => {
      const at = new Date().toISOString();
      const task = await insertTask(db, { item: { repo: "org/b", number }, kind: "conflict", scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: "a".repeat(40) }, at);
      assert.ok(await moveTask(db, task.id, ["queued"], { state: "running", at }));
      await insertRun(db, { taskId: task.id, try: 1, runner: { login, helper: null }, callId: null, workspaceId: null, claimedAt: at });
      return task;
    };
    const check = (task: Awaited<ReturnType<typeof running>>) => {
      const s = { done: false };
      started.push(s);
      // Polled: the offline rule below is made due by the clock moved by hand, which a wait on wakes (read at its fallback) does not follow.
      return askTaskRunner(withoutListen(db), task, PUSH_CHECK_ID,
        [{ ref: `org/b#${task.item.number}`, kind: "conflict", scope: "Resolve the conflict.", title: "t", files: [{ path: "a.ts", status: "modified" }], diff: "+x\n" }], "push check")
        .then(() => null, (x: unknown) => x)
        .finally(() => { s.done = true; });
    };
    const queuedCheck = async (): Promise<number> => {
      for (let i = 0; i < 500; i++) {
        const r = await q.get(q.k.selectFrom("main.remote_calls").select("id").where("prompt_id", "=", PUSH_CHECK_ID).where("state", "=", "queued"));
        if (r) return Number(r.id);
        await sleep(10);
      }
      throw new Error("the push check was never queued");
    };
    const ended = async (id: number) => q.get(q.k.selectFrom("main.remote_calls").select(["state", "error"]).where("id", "=", id));
    const retriedAtOnce = (error: string) => {
      const tries = { ...resetTries("h1", null), infra: 3 }, at = new Date().toISOString();
      const d = retryRule(tries, { end: "infra", layer: "runner", error }, at);
      assert.ok(d.type === "backoff" && d.until === at && d.infraFailures === tries.infra, JSON.stringify(d));
    };

    // The full runner: at the limit the push check goes back, not as no room, and the try is retried at once.
    await fresh();
    const fullCheck = check(await running(1, "u0"));
    const fullId = await queuedCheck();
    await q.run(q.k.updateTable("main.remote_calls").set({ queued_ms: PUSH_CHECK_QUEUE_WAIT_MS + 60_000 }).where("id", "=", fullId));
    await fresh();
    const e = await fullCheck;
    assert.ok(e instanceof InfraError && e.layer === "runner", `a runner infra error, not ${String(e)}`);
    assert.ok(e.message.startsWith(GIVEN_BACK) && !e.message.startsWith(NO_ROOM), e.message);
    assert.match(e.message, /u0's Task Runner stayed full/);
    assert.match((await ended(fullId))?.error ?? "", /^given back: /);
    retriedAtOnce(e.message);

    // The offline runner: given back by the 2-minute rule, long before the queue limit. The clock runs ahead while the check waits.
    await fresh();
    const real = Date.now.bind(Date);
    let shift = 0;
    const clock = mock.method(Date, "now", () => real() + shift);
    try {
      let out: unknown, done = false;
      void check(await running(2, "u1")).then((x) => { out = x; done = true; });
      const offlineId = await queuedCheck();
      while (!done && shift < PUSH_CHECK_QUEUE_WAIT_MS) {
        shift += 5_000;
        await sleep(20);
      }
      for (let i = 0; i < 500 && !done; i++) await sleep(10);
      assert.ok(shift >= GIVE_BACK_AFTER_MS, "not given back before the runner was offline for GIVE_BACK_AFTER_MS");
      assert.ok(shift < PUSH_CHECK_QUEUE_WAIT_MS, "given back before the queue limit");
      assert.ok(out instanceof InfraError && out.layer === "runner", `a runner infra error, not ${String(out)}`);
      assert.ok(out.message.startsWith(GIVEN_BACK), out.message);
      assert.match(out.message, /u1's Task Runner can no longer take it \(offline\)/);
      assert.match((await ended(offlineId))?.error ?? "", /^given back: /);
      retriedAtOnce(out.message);
    } finally {
      clock.mock.restore();
    }
  } finally {
    // A check still waiting ends with its withdrawn call, so no poll loop outlives the test.
    for (let i = 0; i < 500 && started.some((s) => !s.done); i++) {
      for (const r of await q.all(q.k.selectFrom("main.remote_calls").select("id").where("prompt_id", "=", PUSH_CHECK_ID).where("state", "=", "queued"))) {
        await withdrawCall(db, Number(r.id), "the test ended", ["queued"]);
      }
      await sleep(10);
    }
    allocation.pollMs = poll;
  }
});

both("a turn whose runner had room before its job parked ends at the wait limit naming its state, not as stayed full; one full in both runs is still given back", async ({ db }) => {
  const q = queryDb(db);
  const HOLD = 30 * 60_000, LIMIT = 5 * 60_000, poll = allocation.pollMs;
  allocation.pollMs = 10;
  try {
    const [fullToken, roomy] = await seedRunners(db, 2);
    // Fresh in real time, since awaitCall reads Date.now(): u0's one slot runs another call; u1 claims nothing while it has room.
    const fresh = async (u1Idle: boolean) => {
      const now = Date.now();
      await q.run(q.k.updateTable("main.remote_helpers").set({ reported_at: now, ...(u1Idle && { idle_claim_at: now }) }).where("token_id", "=", roomy!));
      await q.run(q.k.updateTable("main.remote_helpers").set({ reported_at: now }).where("token_id", "=", fullToken!));
      await q.run(q.k.updateTable("main.remote_calls").set({ heartbeat_at: now, leased_at: now - 5000 }).where("state", "=", "leased"));
      dropSnapshotCache(db);
    };
    await q.run(q.k.updateTable("main.remote_helpers").set({ slots: 1 }).where("token_id", "=", fullToken!));
    await seedCall(db, { state: "leased", tokenId: fullToken!, userLogin: "u0", tier: "top" });
    const turn = async (login: string) => await enqueueCall(db, { promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", askedModel: "opus", items: [{ repo: "org/b", number: 1 }], level: 0, maxAttempts: 1, forLogin: login, boundSlot: true,
      bundle: { promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", timeoutSeconds: 3600, maxTurns: null, stdin: "x", system: null, mounts: [], mcpServers: [], keepSession: false, hints: {} } });
    const parked = new Error("parked");
    // Each run of the turn makes a fresh check, as turnCall does; the first parks its job while the call waits.
    const run = async (id: number, login: string, park: boolean) => {
      const check = giveBackCheck(db, login, "org/b", "top", "slots", HOLD);
      const out = await awaitCall(db, id, { log: () => {}, maxWaitMs: LIMIT, giveBack: check, ...(park && { park: async () => { throw parked; } }) }).then(() => null, (x: unknown) => x);
      return { check, out };
    };
    const pastLimit = async (id: number) => await q.run(q.k.updateTable("main.remote_calls").set({ queued_ms: LIMIT + 60_000 }).where("id", "=", id));

    await fresh(true);
    const roomCall = await turn("u1"), fullCall = await turn("u0");
    assert.equal((await run(roomCall, "u1", true)).out, parked, "u1 had room: the wait parks");
    assert.equal((await run(fullCall, "u0", true)).out, parked, "u0 is full: the wait parks");

    // u1 is full by the time the resumed runs reach the limit.
    await q.run(q.k.updateTable("main.remote_helpers").set({ slots: 1 }).where("token_id", "=", roomy!));
    await seedCall(db, { state: "leased", tokenId: roomy!, userLogin: "u1", tier: "top" });
    await pastLimit(roomCall);
    await pastLimit(fullCall);
    await fresh(false);

    const room = await run(roomCall, "u1", false);
    assert.ok(room.out instanceof WaitLimitError, `the wait limit, not ${String(room.out)}`);
    assert.ok(room.out.message.startsWith(CALL_WAIT_LIMIT));
    assert.match(room.out.message, /u1's runner: (busy|at-limit)/, "it names the state at the last look");
    assert.equal(room.check.full(), false, "the room seen before the park counts");
    assert.equal(await q.get(q.k.selectFrom("main.remote_runner_cooloffs").select("token_id").where("token_id", "=", roomy!)), undefined, "no cool-off");

    const stayed = await run(fullCall, "u0", false);
    assert.ok(stayed.out instanceof GivenBackError, `given back, not ${String(stayed.out)}`);
    assert.match(stayed.out.message, /u0's Task Runner stayed full/);
    assert.equal(await q.get(q.k.selectFrom("main.remote_runner_cooloffs").select("token_id").where("token_id", "=", fullToken!)), undefined, "a full runner does not cool off");
  } finally {
    allocation.pollMs = poll;
  }
});

both("the room a look saw is kept only while the call waits in the queue: a claim in between leaves it empty and a requeue clears it", async ({ db }) => {
  const q = queryDb(db);
  const stamp = async (id: number) => (await q.get(q.k.selectFrom("main.remote_calls").select("room_seen_at").where("id", "=", id)))!.room_seen_at;
  const [token] = await seedRunners(db, 1);
  const id = await seedCall(db, { tier: "top" });
  await noteRoomSeen(db, id, NOW);
  assert.notEqual(await stamp(id), null, "a queued call keeps the look");
  await q.run(q.k.updateTable("main.remote_calls").set({ state: "leased", token_id: token!, user_login: "u0", leased_at: NOW, heartbeat_at: NOW, lease_secret_hash: "h", room_seen_at: null }).where("id", "=", id));
  await noteRoomSeen(db, id, NOW + 1000);
  assert.equal(await stamp(id), null, "a look that raced the claim stamps nothing");
  await q.run(q.k.updateTable("main.remote_calls").set({ room_seen_at: NOW }).where("id", "=", id));
  assert.equal(await unlease(db, { id, runId: null, hash: "h" }, "released", NOW + 2000), true);
  assert.equal(await stamp(id), null, "a requeued call is judged afresh");
});
