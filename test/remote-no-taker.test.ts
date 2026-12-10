// A queued call whose only taker went away is withdrawn after NO_TAKER_MS; its caller skips the unit without a failure, and
// the remote-no-taker health check names the repo. A Manual only Task Runner is no taker for automatic work, only for the work it claims.
// Approved work, and a call that names a person as its fallback, go to a shared Task Runner first and to that person's when no shared
// one has room. An approver's Task Runner holds
// the work they approved for the taker rule while it reports, and stops holding it once silent past OWNER_GONE_MS.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { WORKSPACE_SERVER } from "../src/build/workspace-tools.ts";
import { pool } from "../src/classify/run.ts";
import { createToken } from "../src/dash/mcp/tokens.ts";
import { connect } from "../src/db.ts";
import { backfillItemSessionsSqlite } from "../src/db/item-session-flags.ts";
import { computeChecks } from "../src/health-checks.ts";
import { awaitCall, enqueueCall, withdrawCall } from "../src/remote/calls.ts";
import { parseStatus, STATUS_FRESH_MS, storeStatus } from "../src/remote/helpers.ts";
import { setManualOnly } from "../src/remote/manual-only.ts";
import { setUserInteractiveSlots } from "../src/remote/interactive-slots.ts";
import { claimCall } from "../src/remote/calls.ts";
import { pickCall } from "../src/remote/picks.ts";
import { PROTOCOL_VERSION } from "../src/remote/protocol.ts";
import { OWNER_GONE_MS } from "../src/remote/started.ts";
import { freeTakerTestIn, NO_TAKER_MS, sweepTakers, takerTest, tierTaker } from "../src/remote/takers.ts";
import { loadView } from "../src/remote/view.ts";
import { leaseSkips } from "../src/runner/leases.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";

mkdirSync(SCRATCH, { recursive: true });

test("a call whose only taker went stale is withdrawn, its caller skips it, and the health check names the repo", async () => {
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "remote-no-taker-")), "t.db"));
  await db.run(db.k.insertInto("tracked_repos").values({ name: "photocraft", pipeline: 1 }).onConflict((oc) => oc.column("name").doUpdateSet({ pipeline: 1 })));
  await db.run(db.k.insertInto("access").values({ login: "dave", role: "maintainer" }));
  await db.run(db.k.insertInto("repo_permissions").values({ login: "dave", repo: "photocraft", permission: "write", checked_at: new Date().toISOString() }));
  const t0 = Date.now();
  const token = (await createToken(db, "dave", "helper", { kind: "runner" })).row.id;
  await storeStatus(db, token, "dave", parseStatus({ slots: 1, busy: 0, readiness: "ready", harness: "claude", models: { top: "opus" }, reserve: { fiveHour: 0, weekly: 0 } }), t0);
  const id = await enqueueCall(db, { promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", askedModel: "opus", items: [{ repo: "photocraft", number: 7 }], level: 0, maxAttempts: 1,
    bundle: { promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", timeoutSeconds: 60, maxTurns: null, stdin: "x", system: null, mounts: [], mcpServers: [], keepSession: false, hints: {} } }, t0);
  // The caller keeps polling: its stamp follows the test clock.
  const sweep = async (at: number): Promise<number> => { await db.run(db.k.updateTable("remote_calls").set({ seen_at: at }).where("id", "=", id)); return await sweepTakers(db, at); };
  const noTaker = async (at: number) => (await computeChecks(db, at)).find((c) => c.id === "remote-no-taker")!;

  assert.equal(await sweep(t0), 0);
  assert.equal((await db.get(db.k.selectFrom("remote_calls").select("no_taker_since as s").where("id", "=", id)))!.s, null, "dave's runner takes it");

  // Dave's laptop sleeps: his status goes stale.
  const t1 = t0 + STATUS_FRESH_MS + 1000;
  assert.equal(await sweep(t1), 0);
  assert.equal((await noTaker(t1)).state, "ok", "not yet ten minutes");
  assert.equal(await sweep(t1 + NO_TAKER_MS - 1000), 0);
  const t2 = t1 + NO_TAKER_MS;
  assert.equal(await sweep(t2), 1);
  const row = (await db.get(db.k.selectFrom("remote_calls").select(["state", "error"]).where("id", "=", id)))!;
  assert.deepEqual({ ...row }, { state: "failed", error: "no Task Runner can take calls on photocraft" });
  const check = await noTaker(t2);
  assert.equal(check.state, "warn");
  assert.match(check.text, /photocraft/);

  // The pool unit that waits on the call is skipped: no failure, and the job counts a skipped item so the planner runs it again.
  const skips = leaseSkips();
  let after = false;
  await pool([async () => { await awaitCall(db, id, { log: () => {} }); after = true; }], 1);
  assert.equal(after, false);
  assert.equal(leaseSkips(), skips + 1);
});

test("an unbound call on a tier no ready Task Runner offers is marked and withdrawn with the tier reason", async () => {
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "remote-no-taker-tier-")), "t.db"));
  await db.run(db.k.insertInto("tracked_repos").values({ name: "photocraft", pipeline: 1 }).onConflict((oc) => oc.column("name").doUpdateSet({ pipeline: 1 })));
  await db.run(db.k.insertInto("access").values({ login: "dave", role: "maintainer" }));
  await db.run(db.k.insertInto("repo_permissions").values({ login: "dave", repo: "photocraft", permission: "write", checked_at: new Date().toISOString() }));
  const t0 = Date.now();
  const token = (await createToken(db, "dave", "helper", { kind: "runner" })).row.id;
  // Dave's runner is fresh and ready with free slots, but offers only the mid tier.
  const ready = (at: number) => storeStatus(db, token, "dave", parseStatus({ slots: 4, busy: 0, readiness: "ready", harness: "claude", models: { mid: "sonnet" }, reserve: { fiveHour: 0, weekly: 0 } }), at);
  await ready(t0);
  const id = await enqueueCall(db, { promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", askedModel: "opus", items: [{ repo: "photocraft", number: 7 }], level: 0, maxAttempts: 1,
    bundle: { promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", timeoutSeconds: 60, maxTurns: null, stdin: "x", system: null, mounts: [], mcpServers: [], keepSession: false, hints: {} } }, t0);
  const sweep = async (at: number): Promise<number> => { await ready(at); await db.run(db.k.updateTable("remote_calls").set({ seen_at: at }).where("id", "=", id)); return await sweepTakers(db, at); };
  const row = async () => (await db.get(db.k.selectFrom("remote_calls").select(["state", "error", "no_taker_since"]).where("id", "=", id)))!;

  const takes = takerTest(db, t0);
  assert.equal(await takes({ prompt_id: "review.sonnet", repos: ["photocraft"], tier: "mid" }), true, "the runner takes a mid call there");
  assert.equal(await takes({ prompt_id: "review.opus", repos: ["photocraft"], tier: "top" }), false, "but no top call");

  assert.equal(await sweep(t0), 0);
  assert.notEqual((await row()).no_taker_since, null, "no ready runner offers the top tier");
  const t1 = t0 + NO_TAKER_MS;
  assert.equal(await sweep(t1), 1);
  const gone = await row();
  assert.equal(gone.state, "failed");
  assert.match(gone.error ?? "", /^no Task Runner can take calls on photocraft: .*top tier/);
  await db.close();
});

test("a top call is not withdrawn for lack of the tier when a ready runner offers it but its settings exclude the call", async () => {
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "remote-no-taker-tier-excluded-")), "t.db"));
  await db.run(db.k.insertInto("tracked_repos").values({ name: "photocraft", pipeline: 1 }).onConflict((oc) => oc.column("name").doUpdateSet({ pipeline: 1 })));
  for (const login of ["dave", "erin"]) {
    await db.run(db.k.insertInto("access").values({ login, role: "maintainer" }));
    await db.run(db.k.insertInto("repo_permissions").values({ login, repo: "photocraft", permission: "write", checked_at: new Date().toISOString() }));
  }
  const t0 = Date.now();
  const tokens = { dave: (await createToken(db, "dave", "helper", { kind: "runner" })).row.id, erin: (await createToken(db, "erin", "helper", { kind: "runner" })).row.id };
  // Dave's runner offers top but is on Manual only; erin's takes the repo but offers only mid.
  const ready = async (at: number) => {
    await storeStatus(db, tokens.dave, "dave", parseStatus({ slots: 2, busy: 0, readiness: "ready", harness: "claude", models: { top: "opus" }, reserve: { fiveHour: 0, weekly: 0 } }), at);
    await storeStatus(db, tokens.erin, "erin", parseStatus({ slots: 2, busy: 0, readiness: "ready", harness: "claude", models: { mid: "sonnet" }, reserve: { fiveHour: 0, weekly: 0 } }), at);
  };
  await ready(t0);
  await setManualOnly(db, "dave", true);
  const id = await enqueueCall(db, { promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", askedModel: "opus", items: [{ repo: "photocraft", number: 7 }], level: 0, maxAttempts: 1,
    bundle: { promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", timeoutSeconds: 60, maxTurns: null, stdin: "x", system: null, mounts: [], mcpServers: [], keepSession: false, hints: {} } }, t0);
  const sweep = async (at: number): Promise<number> => { await ready(at); await db.run(db.k.updateTable("remote_calls").set({ seen_at: at }).where("id", "=", id)); return await sweepTakers(db, at); };

  assert.equal(await sweep(t0), 0);
  assert.equal(await sweep(t0 + NO_TAKER_MS), 1);
  const gone = (await db.get(db.k.selectFrom("remote_calls").select(["state", "error"]).where("id", "=", id)))!;
  assert.equal(gone.state, "failed");
  assert.doesNotMatch(gone.error ?? "", /tier/);
  assert.match(gone.error ?? "", /Manual only/);
  await db.close();
});

test("a Manual only runner is no taker for an automatic call, which is withdrawn, but still takes the work its user started", async () => {
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "remote-no-taker-manual-")), "t.db"));
  await db.run(db.k.insertInto("tracked_repos").values({ name: "deckcraft", pipeline: 1 }).onConflict((oc) => oc.column("name").doUpdateSet({ pipeline: 1 })));
  await db.run(db.k.insertInto("access").values({ login: "dave", role: "maintainer" }));
  await db.run(db.k.insertInto("repo_permissions").values({ login: "dave", repo: "deckcraft", permission: "write", checked_at: new Date().toISOString() }));
  const t0 = Date.now();
  const token = (await createToken(db, "dave", "helper", { kind: "runner" })).row.id;
  const ready = (at: number) => storeStatus(db, token, "dave", parseStatus({ slots: 2, busy: 0, readiness: "ready", harness: "claude", models: { top: "opus" }, reserve: { fiveHour: 0, weekly: 0 } }), at);
  await ready(t0);
  await setManualOnly(db, "dave", true);
  const at = new Date(t0).toISOString();
  await db.run(db.k.insertInto("item_state").values({ repo: "deckcraft", number: 8, kind: "pr", state: "working", goal: "merge", weight: 5, started_by: "dave", approved_by: "dave", started_at: at, started_via: "github", updated_at: at } as never));
  const call = (number: number) => enqueueCall(db, { promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", askedModel: "opus", items: [{ repo: "deckcraft", number }], level: 0, maxAttempts: 1,
    bundle: { promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", timeoutSeconds: 60, maxTurns: null, stdin: "x", system: null, mounts: [], mcpServers: [], keepSession: false, hints: {} } }, t0);
  const auto = await call(7), started = await call(8);
  const sweep = async (when: number): Promise<number> => { await db.run(db.k.updateTable("remote_calls").set({ seen_at: when }).where("id", "in", [auto, started])); return await sweepTakers(db, when); };
  const row = async (id: number) => (await db.get(db.k.selectFrom("remote_calls").select(["state", "error", "no_taker_since"]).where("id", "=", id)))!;

  assert.equal(await sweep(t0), 0);
  assert.notEqual((await row(auto)).no_taker_since, null, "the automatic call has no taker");
  assert.equal((await row(started)).no_taker_since, null, "dave's own work has his runner");

  const t1 = t0 + NO_TAKER_MS;
  await ready(t1);
  assert.equal(await sweep(t1), 1);
  const gone = await row(auto);
  assert.equal(gone.state, "failed");
  assert.match(gone.error ?? "", /^no Task Runner can take calls on deckcraft.*Manual only/);
  assert.equal((await row(started)).state, "queued");

  const claim = await claimCall(db, { tokenId: token, login: "dave", role: "maintainer" },
    { requestId: "manual-claim-1", protocol: PROTOCOL_VERSION, helperVersion: "9.9.9", harness: "claude", harnessVersion: "2.1", tiers: { top: "opus" } }, async () => true, t1);
  assert.equal(claim.lease?.id, started);

  const takes = takerTest(db, t1);
  assert.equal(await takes({ prompt_id: "review.opus", repos: ["fontcraft"], step: "task" }), false, "an automatic task there has none");
  await db.close();
});

test("an item session's turn bound to a login whose runner reported the end of its login refresh within the turn's queue limit stays queued past the no-taker wait, and is withdrawn once the end has passed and no taker came", async () => {
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "remote-no-taker-held-")), "t.db"));
  await db.run(db.k.insertInto("access").values({ login: "dave", role: "maintainer" }));
  await db.run(db.k.insertInto("repo_permissions").values({ login: "dave", repo: "photocraft", permission: "write", checked_at: new Date().toISOString() }));
  const t0 = Date.now(), MIN = 60_000, until = t0 + 25 * MIN;
  const token = (await createToken(db, "dave", "helper", { kind: "runner" })).row.id;
  const report = async (at: number) => await storeStatus(db, token, "dave", parseStatus({ slots: 1, busy: 0, readiness: "login-refresh", until: new Date(until).toISOString(), harness: "claude", models: { top: "opus" }, reserve: { fiveHour: 0, weekly: 0 } }), at);
  await report(t0);
  const id = await enqueueCall(db, { promptId: "task.implement", promptVersion: "1", tier: "top", effort: "medium", askedModel: "opus", items: [{ repo: "photocraft", number: 7 }], level: 0, maxAttempts: 1, forLogin: "dave", boundSlot: true,
    bundle: { promptId: "task.implement", promptVersion: "1", tier: "top", effort: "medium", timeoutSeconds: 60, maxTurns: null, stdin: "x", system: null, mounts: [], mcpServers: [], keepSession: true, itemSession: true, hints: {} } }, t0);
  const sweep = async (at: number): Promise<number> => { await report(at); await db.run(db.k.updateTable("remote_calls").set({ seen_at: at }).where("id", "=", id)); return await sweepTakers(db, at); };
  const state = async () => (await db.get(db.k.selectFrom("remote_calls").select("state").where("id", "=", id)))!.state;

  for (let at = t0; at < t0 + 2 * NO_TAKER_MS; at += MIN) assert.equal(await sweep(at), 0, "kept while the runner is back at a known time");
  assert.equal(await state(), "queued");
  // The end passes with the runner still not ready: the usual wait for a taker starts there.
  const over = until + MIN;
  assert.equal(await sweep(over), 0);
  assert.equal(await sweep(over + NO_TAKER_MS), 1);
  assert.equal(await state(), "failed");
  await db.close();
});

test("a bound call that is no item session's turn is withdrawn after the no-taker wait, and reaches the stalled hook, although its runner reported the end of its login refresh", async () => {
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "remote-no-taker-held-other-")), "t.db"));
  await db.run(db.k.insertInto("access").values({ login: "dave", role: "maintainer" }));
  await db.run(db.k.insertInto("repo_permissions").values({ login: "dave", repo: "photocraft", permission: "write", checked_at: new Date().toISOString() }));
  const t0 = Date.now(), MIN = 60_000, until = t0 + 25 * MIN;
  const token = (await createToken(db, "dave", "helper", { kind: "runner" })).row.id;
  const report = async (at: number) => await storeStatus(db, token, "dave", parseStatus({ slots: 1, busy: 0, readiness: "login-refresh", until: new Date(until).toISOString(), harness: "claude", models: { top: "opus" }, reserve: { fiveHour: 0, weekly: 0 } }), at);
  await report(t0);
  const call = (promptId: string) => enqueueCall(db, { promptId, promptVersion: "1", tier: "top", effort: "medium", askedModel: "opus", items: [{ repo: "photocraft", number: 7 }], level: 0, maxAttempts: 1, forLogin: "dave", boundSlot: true,
    bundle: { promptId, promptVersion: "1", tier: "top", effort: "medium", timeoutSeconds: 60, maxTurns: null, stdin: "x", system: null, mounts: [], mcpServers: [], keepSession: false, hints: {} } }, t0);
  const pushCheck = await call("task.push-check"), implement = await call("implement.opus");
  const stalled = new Set<number>();
  const sweep = async (at: number): Promise<number> => {
    await report(at);
    await db.run(db.k.updateTable("remote_calls").set({ seen_at: at }).where("id", "in", [pushCheck, implement]));
    return await sweepTakers(db, at, { stalled: async (_v, calls) => { for (const c of calls) stalled.add(c.id); } });
  };
  const row = async (id: number) => (await db.get(db.k.selectFrom("remote_calls").select(["state", "error", "no_taker_since"]).where("id", "=", id)))!;

  assert.equal(await sweep(t0), 0);
  for (const id of [pushCheck, implement]) assert.notEqual((await row(id)).no_taker_since, null, "a known end spares no call but a turn");
  assert.equal(await sweep(t0 + NO_TAKER_MS - 1000), 0);
  assert.equal(await sweep(t0 + NO_TAKER_MS), 2, "both are withdrawn before the end of the refresh");
  for (const id of [pushCheck, implement]) {
    const gone = await row(id);
    assert.equal(gone.state, "failed");
    assert.match(gone.error ?? "", /for dave: none of their Task Runners is connected and ready/);
  }
  assert.ok(stalled.has(implement), "the item workflow's implementation call is handed to the stalled hook");
  await db.close();
});

test("an item session's turn whose runner holds for its reserve until past the turn's queue limit is marked and withdrawn after the no-taker wait", async () => {
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "remote-no-taker-held-late-")), "t.db"));
  await db.run(db.k.insertInto("access").values({ login: "dave", role: "maintainer" }));
  await db.run(db.k.insertInto("repo_permissions").values({ login: "dave", repo: "photocraft", permission: "write", checked_at: new Date().toISOString() }));
  const t0 = Date.now(), MIN = 60_000, until = t0 + 45 * MIN;
  const token = (await createToken(db, "dave", "helper", { kind: "runner" })).row.id;
  const report = async (at: number) => await storeStatus(db, token, "dave", parseStatus({ slots: 1, busy: 0, readiness: "quota-held", until: new Date(until).toISOString(), harness: "claude", models: { top: "opus" }, reserve: { fiveHour: 0, weekly: 0 } }), at);
  await report(t0);
  const id = await enqueueCall(db, { promptId: "task.implement", promptVersion: "1", tier: "top", effort: "medium", askedModel: "opus", items: [{ repo: "photocraft", number: 7 }], level: 0, maxAttempts: 1, forLogin: "dave", boundSlot: true,
    bundle: { promptId: "task.implement", promptVersion: "1", tier: "top", effort: "medium", timeoutSeconds: 60, maxTurns: null, stdin: "x", system: null, mounts: [], mcpServers: [], keepSession: true, itemSession: true, hints: {} } }, t0);
  const sweep = async (at: number): Promise<number> => { await report(at); await db.run(db.k.updateTable("remote_calls").set({ seen_at: at }).where("id", "=", id)); return await sweepTakers(db, at); };
  const row = async () => (await db.get(db.k.selectFrom("remote_calls").select(["state", "error", "no_taker_since"]).where("id", "=", id)))!;

  assert.equal(await sweep(t0), 0);
  assert.notEqual((await row()).no_taker_since, null, "an end past the turn's queue limit does not keep it");
  assert.equal(await sweep(t0 + NO_TAKER_MS), 1);
  const gone = await row();
  assert.equal(gone.state, "failed");
  assert.match(gone.error ?? "", /for dave: none of their Task Runners is connected and ready/);
  await db.close();
});

test("the time an item session's turn already waited counts against its queue limit, so a hold end it would otherwise wait for does not keep it", async () => {
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "remote-no-taker-held-waited-")), "t.db"));
  await db.run(db.k.insertInto("access").values({ login: "dave", role: "maintainer" }));
  await db.run(db.k.insertInto("repo_permissions").values({ login: "dave", repo: "photocraft", permission: "write", checked_at: new Date().toISOString() }));
  const t0 = Date.now(), MIN = 60_000, until = t0 + 25 * MIN;
  const token = (await createToken(db, "dave", "helper", { kind: "runner" })).row.id;
  await storeStatus(db, token, "dave", parseStatus({ slots: 1, busy: 0, readiness: "login-refresh", until: new Date(until).toISOString(), harness: "claude", models: { top: "opus" }, reserve: { fiveHour: 0, weekly: 0 } }), t0);
  // 5 minutes in the current queued spell and 5 in an earlier one: either alone would leave the end within the limit.
  const id = await enqueueCall(db, { promptId: "task.implement", promptVersion: "1", tier: "top", effort: "medium", askedModel: "opus", items: [{ repo: "photocraft", number: 7 }], level: 0, maxAttempts: 1, forLogin: "dave", boundSlot: true,
    bundle: { promptId: "task.implement", promptVersion: "1", tier: "top", effort: "medium", timeoutSeconds: 60, maxTurns: null, stdin: "x", system: null, mounts: [], mcpServers: [], keepSession: true, itemSession: true, hints: {} } }, t0 - 5 * MIN);
  await db.run(db.k.updateTable("remote_calls").set({ queued_ms: 5 * MIN, seen_at: t0 }).where("id", "=", id));

  await sweepTakers(db, t0);
  assert.notEqual((await db.get(db.k.selectFrom("remote_calls").select("no_taker_since").where("id", "=", id)))!.no_taker_since, null);
  await db.close();
});

test("an item session's turn is kept for a hold's end only when a runner of the login that would take it reported it: one offering its tier, not its refused credential, and claude on a helper recent enough for workspaces", async () => {
  const MIN = 60_000;
  const codex = { harness: "codex", models: { top: "gpt-6-astra" } };
  const claudeTop = { harness: "claude", models: { top: "opus" } };
  const others: { label: string; harness: string; models: Record<string, string>; helperVersion?: string; refused?: boolean; workspace: boolean; kept: boolean }[] = [
    { label: "codex, a workspace call", ...codex, workspace: true, kept: false },
    { label: "claude without tier", harness: "claude", models: { small: "haiku" }, workspace: false, kept: false },
    { label: "codex, a call without tools", ...codex, workspace: false, kept: true },
    { label: "old helper, a workspace call", ...claudeTop, helperVersion: "1.3.2", workspace: true, kept: false },
    { label: "old helper, a call without tools", ...claudeTop, helperVersion: "1.3.2", workspace: false, kept: true },
    { label: "refused credential, a workspace call", ...claudeTop, refused: true, workspace: true, kept: false },
    { label: "refused credential, a call without tools", ...claudeTop, refused: true, workspace: false, kept: false },
  ];
  for (const other of others) {
    const what = other.label;
    const db = await connectDb(join(mkdtempSync(join(SCRATCH, "remote-no-taker-held-other-")), "t.db"));
    await db.run(db.k.insertInto("access").values({ login: "dave", role: "maintainer" }));
    await db.run(db.k.insertInto("repo_permissions").values({ login: "dave", repo: "photocraft", permission: "write", checked_at: new Date().toISOString() }));
    const t0 = Date.now(), until = t0 + 25 * MIN;
    const held = (await createToken(db, "dave", "helper", { kind: "runner" })).row.id, refreshing = (await createToken(db, "dave", "second", { kind: "runner" })).row.id;
    // Dave's claude runner holds for its reserve with no known end; his other runner's login refresh ends in 25 minutes.
    const report = async (at: number) => {
      await storeStatus(db, held, "dave", parseStatus({ slots: 1, busy: 0, readiness: "quota-held", harness: "claude", models: { top: "opus" }, reserve: { fiveHour: 0, weekly: 0 } }), at);
      await storeStatus(db, refreshing, "dave", parseStatus({ slots: 1, busy: 0, readiness: "login-refresh", until: new Date(until).toISOString(), harness: other.harness, models: other.models, ...(other.helperVersion && { helperVersion: other.helperVersion }), reserve: { fiveHour: 0, weekly: 0 } }), at);
    };
    await report(t0);
    // A workspace call that only names its workspace, as a read-only sibling does.
    const id = await enqueueCall(db, { promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", askedModel: "opus", items: [{ repo: "photocraft", number: 7 }], level: 0, maxAttempts: 1, forLogin: "dave", boundSlot: true, ...(other.workspace && { workspaceId: 1 }),
      bundle: { promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", timeoutSeconds: 60, maxTurns: null, stdin: "x", system: null, mounts: [], mcpServers: other.workspace ? [WORKSPACE_SERVER] : [], keepSession: true, itemSession: true, hints: {} } }, t0);
    if (other.refused) await db.run(db.k.updateTable("remote_calls").set({ refused_token: refreshing }).where("id", "=", id));
    const sweep = async (at: number): Promise<number> => { await report(at); await db.run(db.k.updateTable("remote_calls").set({ seen_at: at }).where("id", "=", id)); return await sweepTakers(db, at); };
    const marked = async () => (await db.get(db.k.selectFrom("remote_calls").select(["state", "no_taker_since"]).where("id", "=", id)))!;

    assert.equal(await sweep(t0), 0);
    const first = await marked();
    assert.equal(first.state, "queued");
    assert.equal(first.no_taker_since === null, other.kept, `${what}: the wait for a taker starts at once unless the end keeps the call`);
    assert.equal(await sweep(t0 + NO_TAKER_MS), other.kept ? 0 : 1, `${what}: withdrawn after NO_TAKER_MS, long before an end that does not count`);
    assert.equal((await marked()).state, other.kept ? "queued" : "failed");
    await db.close();
  }
});

test("a ready non-claude runner is no taker for a bound workspace call, so the sweep marks and withdraws it", async () => {
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "remote-no-taker-bound-workspace-")), "t.db"));
  await db.run(db.k.insertInto("access").values({ login: "dave", role: "maintainer" }));
  await db.run(db.k.insertInto("repo_permissions").values({ login: "dave", repo: "photocraft", permission: "write", checked_at: new Date().toISOString() }));
  const t0 = Date.now();
  const codex = (await createToken(db, "dave", "codex", { kind: "runner" })).row.id;
  const ready = (at: number) => storeStatus(db, codex, "dave", parseStatus({ slots: 2, busy: 0, readiness: "ready", harness: "codex", models: { top: "gpt-6-astra" }, reserve: { fiveHour: 0, weekly: 0 } }), at);
  await ready(t0);
  await db.run(db.k.updateTable("remote_helpers").set({ idle_claim_at: t0 }).where("token_id", "=", codex));

  const wsTakerCall = { prompt_id: "review.opus", repos: ["photocraft"], forLogin: "dave", tier: "top" as const, workspace: true };
  const plainTakerCall = { prompt_id: "review.opus", repos: ["photocraft"], forLogin: "dave", tier: "top" as const, workspace: false };
  const takes = takerTest(db, t0);
  assert.equal(await takes(wsTakerCall), false, "codex cannot take a bound workspace call");
  assert.equal(await takes(plainTakerCall), true, "codex still takes a bound call without workspace tools");
  const v0 = await loadView(db, t0);
  assert.equal(freeTakerTestIn(v0)(wsTakerCall), false, "freeTakerTestIn excludes codex for a bound workspace call");
  assert.equal(freeTakerTestIn(v0)(plainTakerCall), true, "freeTakerTestIn still counts codex for a non-workspace bound call");
  assert.equal(tierTaker(v0, wsTakerCall, null), false, "tierTaker excludes codex for a bound workspace call");
  assert.equal(tierTaker(v0, plainTakerCall, null), true, "tierTaker still counts codex for a non-workspace bound call");

  const wsCall = await enqueueCall(db, { promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", askedModel: "opus", items: [{ repo: "photocraft", number: 7 }], level: 0, maxAttempts: 1, forLogin: "dave", boundSlot: true, workspaceId: 1,
    bundle: { promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", timeoutSeconds: 60, maxTurns: null, stdin: "x", system: null, mounts: [], mcpServers: [WORKSPACE_SERVER], keepSession: true, itemSession: true, hints: {} } }, t0);
  const plainCall = await enqueueCall(db, { promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", askedModel: "opus", items: [{ repo: "photocraft", number: 7 }], level: 0, maxAttempts: 1, forLogin: "dave", boundSlot: true,
    bundle: { promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", timeoutSeconds: 60, maxTurns: null, stdin: "x", system: null, mounts: [], mcpServers: [], keepSession: false, hints: {} } }, t0);
  const sweep = async (at: number): Promise<number> => {
    await ready(at);
    await db.run(db.k.updateTable("remote_calls").set({ seen_at: at }).where("id", "in", [wsCall, plainCall]));
    return await sweepTakers(db, at);
  };
  const row = async (id: number) => (await db.get(db.k.selectFrom("remote_calls").select(["state", "error", "no_taker_since"]).where("id", "=", id)))!;

  assert.equal(await sweep(t0), 0);
  assert.notEqual((await row(wsCall)).no_taker_since, null, "the bound workspace call has no taker");
  assert.equal((await row(plainCall)).no_taker_since, null, "the non-workspace bound call still has codex");
  assert.equal(await sweep(t0 + NO_TAKER_MS), 1);
  const gone = await row(wsCall);
  assert.equal(gone.state, "failed");
  assert.match(gone.error ?? "", /for dave: none of their ready Task Runners runs the claude harness/);
  assert.equal((await row(plainCall)).state, "queued");

  // A ready claude runner of dave's offering the tier is a taker for the bound workspace call.
  const t1 = t0 + NO_TAKER_MS + 1000;
  const claude = (await createToken(db, "dave", "claude", { kind: "runner" })).row.id;
  await storeStatus(db, claude, "dave", parseStatus({ slots: 2, busy: 0, readiness: "ready", harness: "claude", models: { top: "opus" }, reserve: { fiveHour: 0, weekly: 0 } }), t1);
  await db.run(db.k.updateTable("remote_helpers").set({ idle_claim_at: t1 }).where("token_id", "=", claude));
  assert.equal(await takerTest(db, t1)(wsTakerCall), true, "claude takes the bound workspace call");
  const v1 = await loadView(db, t1);
  assert.equal(freeTakerTestIn(v1)(wsTakerCall), true, "freeTakerTestIn counts claude for a bound workspace call");
  assert.equal(tierTaker(v1, wsTakerCall, null), true, "tierTaker counts claude for a bound workspace call");
  await db.close();
});

test("approved work goes to a shared runner first, to the approver's Manual only runner when no shared runner has room, and to any runner that allows it once the approver's is silent", async () => {
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "remote-no-taker-approved-")), "t.db"));
  for (const login of ["dave", "erin"]) {
    await db.run(db.k.insertInto("access").values({ login, role: "maintainer" }));
    await db.run(db.k.insertInto("repo_permissions").values({ login, repo: "photocraft", permission: "write", checked_at: new Date().toISOString() }));
  }
  const t0 = Date.now();
  const tokens = { dave: (await createToken(db, "dave", "helper", { kind: "runner" })).row.id, erin: (await createToken(db, "erin", "helper", { kind: "runner" })).row.id };
  const ready = (login: "dave" | "erin", at: number) => storeStatus(db, tokens[login], login, parseStatus({ slots: login === "erin" ? 3 : 2, busy: 0, readiness: "ready", harness: "claude", models: { top: "opus" }, reserve: { fiveHour: 0, weekly: 0 } }), at);
  await ready("dave", t0);
  await ready("erin", t0);
  // Dave's own settings take no automatic work: only his approval sends calls to his runner. Erin's take anything: she is the shared pool.
  await setManualOnly(db, "dave", true);
  const at = new Date(t0).toISOString();
  for (const number of [8, 9, 10, 11]) await db.run(db.k.insertInto("item_state").values({ repo: "photocraft", number, kind: "pr", state: "working", goal: "merge", weight: 5, started_by: "dave", approved_by: "dave", started_at: at, started_via: "github", updated_at: at } as never));
  const call = (number: number) => enqueueCall(db, { promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", askedModel: "opus", items: [{ repo: "photocraft", number }], level: 0, maxAttempts: 1,
    bundle: { promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", timeoutSeconds: 60, maxTurns: null, stdin: "x", system: null, mounts: [], mcpServers: [], keepSession: false, hints: {} } }, t0);
  let n = 0;
  const claim = async (login: "dave" | "erin", when: number) => (await claimCall(db, { tokenId: tokens[login], login, role: "maintainer" },
    { requestId: `approved-claim-${++n}`, protocol: PROTOCOL_VERSION, helperVersion: "9.9.9", harness: "claude", harnessVersion: "2.1", tiers: { top: "opus" } }, async () => true, when)).lease?.id ?? null;
  // Erin's runner has asked for work and found none: it counts as room for the tier it asked for.
  assert.equal(await claim("erin", t0), null);
  const first = await call(8), next = await call(9), last = await call(10), second = await call(11);
  const sweep = async (when: number): Promise<number> => { await db.run(db.k.updateTable("remote_calls").set({ seen_at: when }).where("id", "=", second)); return await sweepTakers(db, when); };
  const marked = async () => (await db.get(db.k.selectFrom("remote_calls").select("no_taker_since as s").where("id", "=", second)))!.s !== null;

  assert.equal(await claim("erin", t0), first, "the shared runner takes approved work first");
  assert.equal(await claim("dave", t0), null, "the approver's runner passes it over while a shared runner has room");
  assert.equal(await claim("erin", t0), next);
  assert.equal(await claim("dave", t0), last, "with no shared runner room left, the approver's runner takes it at once");
  for (const id of [first, next, last]) await withdrawCall(db, id, "test", ["leased"], t0);

  // Neither runner reports any more. Dave's runner still holds his work for a while, so the call waits for it.
  const t1 = t0 + STATUS_FRESH_MS + 1000;
  await sweep(t1);
  assert.equal(await marked(), false, "a runner that reported lately still holds its approver's work");
  // Silent past OWNER_GONE_MS, it holds nothing: with no other taker the call is marked for the no-taker withdrawal.
  const t2 = t0 + OWNER_GONE_MS + 1000;
  await sweep(t2);
  assert.equal(await marked(), true, "a silent approver's runner holds nothing");
  // Erin's runner comes back and may take photocraft: it takes the call.
  await ready("erin", t2);
  assert.equal(await claim("erin", t2), second);
  // Dave's pick of his own approved work holds it for his runner, so his runner takes it although Erin's still has room.
  await ready("dave", t2);
  await db.run(db.k.insertInto("item_state").values({ repo: "photocraft", number: 12, kind: "pr", state: "working", goal: "merge", weight: 5, started_by: "dave", approved_by: "dave", started_at: at, started_via: "github", updated_at: at } as never));
  const picked = await enqueueCall(db, { promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", askedModel: "opus", items: [{ repo: "photocraft", number: 12 }], level: 0, maxAttempts: 1,
    bundle: { promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", timeoutSeconds: 60, maxTurns: null, stdin: "x", system: null, mounts: [], mcpServers: [], keepSession: false, hints: {} } }, t2);
  await pickCall(db, { login: "dave", role: "maintainer", canWrite: async () => true }, picked, t2);
  assert.equal(await claim("erin", t2), null, "the shared runner leaves another user's pick");
  assert.equal(await claim("dave", t2), picked, "the picker's own runner takes its pick whatever the shared room");
  await db.close();
});

test("a call with a fallback login goes to a shared runner while one has room, and to the fallback's own runner when none has", async () => {
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "remote-no-taker-fallback-")), "t.db"));
  for (const login of ["dave", "erin"]) {
    await db.run(db.k.insertInto("access").values({ login, role: "maintainer" }));
    await db.run(db.k.insertInto("repo_permissions").values({ login, repo: "photocraft", permission: "write", checked_at: new Date().toISOString() }));
  }
  const t0 = Date.now();
  const tokens = { dave: (await createToken(db, "dave", "helper", { kind: "runner" })).row.id, erin: (await createToken(db, "erin", "helper", { kind: "runner" })).row.id };
  for (const login of ["dave", "erin"] as const) await storeStatus(db, tokens[login], login, parseStatus({ slots: login === "erin" ? 3 : 2, busy: 0, readiness: "ready", harness: "claude", models: { top: "opus" }, reserve: { fiveHour: 0, weekly: 0 }, interactiveLane: true }), t0);
  // Dave takes no automatic work and keeps no Interactive slot; Erin takes anything and keeps one.
  await setManualOnly(db, "dave", true);
  await setUserInteractiveSlots(db, "erin", "maintainer", 1);
  const call = (promptId: string) => enqueueCall(db, { promptId, promptVersion: "1", tier: "top", effort: "low", askedModel: "opus", items: [{ repo: "photocraft", number: 7 }], level: 0, maxAttempts: 1, fallbackLogin: "dave",
    bundle: { promptId, promptVersion: "1", tier: "top", effort: "low", timeoutSeconds: 60, maxTurns: null, stdin: "x", system: null, mounts: [], mcpServers: [], keepSession: false, hints: {} } }, t0);
  let n = 0;
  const claim = async (login: "dave" | "erin", o: { interactiveLane?: true } = {}) => (await claimCall(db, { tokenId: tokens[login], login, role: "maintainer" },
    { requestId: `fallback-claim-${++n}`, protocol: PROTOCOL_VERSION, helperVersion: "9.9.9", harness: "claude", harnessVersion: "2.1", tiers: { top: "opus" }, ...o }, async () => true, t0)).lease?.id ?? null;

  // In slots: Erin's runner has two free (three less the fast lane), and asked for work before the calls came.
  assert.equal(await claim("erin"), null);
  const a = await call("lint.reference.haiku"), b = await call("lint.reference.haiku"), c = await call("lint.reference.haiku");
  assert.equal(await claim("erin"), a, "the shared runner takes it first");
  assert.equal(await claim("dave"), null, "the fallback's runner passes it over while a shared runner has room");
  assert.equal(await claim("erin"), b);
  assert.equal(await claim("dave"), c, "with no shared room left, the fallback's runner takes it");
  for (const id of [a, b, c]) await withdrawCall(db, id, "test", ["leased"], t0);

  // On the interactive lane: Erin's one Interactive slot first, then Dave's own runner outside the lane. Her lane is claiming.
  assert.equal(await claim("erin", { interactiveLane: true }), null);
  const x = await call("interactive.command-read"), y = await call("interactive.command-read");
  assert.equal(await claim("dave"), null, "another user's Interactive slot has room");
  assert.equal(await claim("erin", { interactiveLane: true }), x);
  assert.equal(await claim("dave"), y, "with every other Interactive slot taken, the sender's own runner reads it");
  for (const id of [x, y]) await withdrawCall(db, id, "test", ["leased"], t0);
  // A Codex runner runs no interactive lane, Interactive slots or not: it is no room, and the sender's own runner reads it at once.
  await storeStatus(db, tokens.erin, "erin", parseStatus({ slots: 3, busy: 0, readiness: "ready", harness: "codex", models: { top: "astra" }, reserve: { fiveHour: 0, weekly: 0 }, interactiveLane: false }), t0);
  const z = await call("interactive.command-read");
  assert.equal(await claim("dave"), z);
  await db.close();
});

test("at the upgrade, a queued turn gets its item session flag from its stored bundle, and a call that only names the key in its text or is no longer queued keeps none", () => {
  const sync = connect(":memory:");
  const insert = sync.prepare(`INSERT INTO main.remote_calls (step, stage, prompt_id, prompt_version, tier, effort, asked_model, bundle, state, since, seen_at, max_attempts, timeout_ms)
    VALUES ('s', 0, 'p', '1', 'top', 'medium', 'opus', ?, ?, 0, 0, 1, 1000) RETURNING id`);
  const bundle = (o: Record<string, unknown>) => JSON.stringify({ promptId: "p", stdin: "x", keepSession: false, ...o });
  const turn = (insert.get(bundle({ keepSession: true, itemSession: true }), "queued") as { id: number }).id;
  const named = (insert.get(bundle({ stdin: '"itemSession":true' }), "queued") as { id: number }).id;
  const ended = (insert.get(bundle({ itemSession: true }), "done") as { id: number }).id;
  backfillItemSessionsSqlite(sync);
  backfillItemSessionsSqlite(sync); // a second run changes nothing
  const flag = (id: number) => (sync.prepare("SELECT item_session AS f FROM main.remote_calls WHERE id = ?").get(id) as { f: number }).f;
  assert.deepEqual([flag(turn), flag(named), flag(ended)], [1, 0, 0]);
});
