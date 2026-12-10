// A core task's call bound to one person's Task Runner, while that runner waits for its Claude login to renew (its claims leave
// the call for want of the login's room, or it reports login-refresh): the model queue says the call waits for the renewal, which
// the item line shows instead of naming the runner as running the task. Claude Code refreshes a login only in its last minutes,
// so the runner cannot renew early: from its first claim with too little room no core task is routed to it until the renewal.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createToken } from "../src/dash/mcp/tokens.ts";
import { claimCall, enqueueCall } from "../src/remote/calls.ts";
import { parseStatus, storeStatus } from "../src/remote/helpers.ts";
import { PROTOCOL_VERSION } from "../src/remote/protocol.ts";
import { queueView } from "../src/remote/queue-view.ts";
import { loadRouteView, ownRunner, routeTasks } from "../src/runner/core-route.ts";
import type { ItemRow } from "../src/item/contract.ts";
import type { Task } from "../src/task/contract.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";

mkdirSync(SCRATCH, { recursive: true });

test("a bound call whose runner waits for its login's renewal says so, until the runner takes calls again", async () => {
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "runner-login-renewal-")), "t.db"));
  await db.run(db.k.insertInto("access").values({ login: "olga", role: "operator" }));
  const tokenId = (await createToken(db, "olga", "helper", { kind: "runner" })).row.id;
  const status = async (extra: Record<string, unknown>) => await storeStatus(db, tokenId, "olga", parseStatus({ slots: 2, busy: 0, harness: "claude", models: { top: "opus" }, reserve: { fiveHour: 0, weekly: 0 }, ...extra }));
  await status({ readiness: "ready" });
  const id = await enqueueCall(db, { promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", askedModel: "opus", items: [{ repo: "photocraft", number: 1 }], level: 0, maxAttempts: 1, forLogin: "olga", boundSlot: true,
    bundle: { promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", timeoutSeconds: 3600, maxTurns: null, stdin: "x", system: null, mounts: [], mcpServers: [], keepSession: false, hints: {} } });
  const why = async () => (await queueView(db, Date.now(), true)).calls.find((c) => c.id === id)?.why.text ?? "";

  assert.doesNotMatch(await why(), /login renews/, "a ready runner with room: no renewal named");
  const left = await claimCall(db, { tokenId, login: "olga", role: "operator" },
    { requestId: "renewal-claim", protocol: PROTOCOL_VERSION, helperVersion: "1.4.2", harness: "claude", harnessVersion: "2.1", tiers: { top: "opus" }, maxTimeoutSeconds: 600 }, async () => true);
  assert.equal(left.lease, null, "the hour-long call does not fit the login's room");
  assert.match(await why(), /olga's Task Runner \(login renews at \d\d:\d\d/, "the claim that left it for the login's room");

  await status({ readiness: "login-refresh", until: new Date(Date.now() + 15 * 60_000).toISOString() });
  assert.match(await why(), /olga's Task Runner \(login renews at \d\d:\d\d/, "a runner that reports login-refresh");

  await status({ readiness: "ready" });
  const renewed = await claimCall(db, { tokenId, login: "olga", role: "operator" },
    { requestId: "renewed-claim", protocol: PROTOCOL_VERSION, helperVersion: "1.4.2", harness: "claude", harnessVersion: "2.1", tiers: { top: "opus" } }, async () => true);
  assert.equal(renewed.lease?.id, id, "after the renewal the runner takes the call");
  await db.close();
});

test("a runner whose claims name too little login room gets no core task until a claim with room", async () => {
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "runner-login-route-")), "t.db"));
  await db.run(db.k.insertInto("access").values({ login: "olga", role: "operator" }));
  const tokenId = (await createToken(db, "olga", "helper", { kind: "runner" })).row.id;
  await storeStatus(db, tokenId, "olga", parseStatus({ readiness: "ready", slots: 2, busy: 0, harness: "claude", models: { top: "opus" }, reserve: { fiveHour: 0, weekly: 0 } }));
  const task = { id: 1, kind: "review", scope: null, item: { repo: "photocraft", number: 1 }, requestedBy: null, trigger: {} } as unknown as Task;
  const row = { approved: { login: "olga" }, started: null } as unknown as ItemRow;
  const route = async () => routeTasks(await loadRouteView(db, Date.now()), [{ task, row }]).get(task.id)?.login ?? null;
  const claim = async (requestId: string, room?: number) => await claimCall(db, { tokenId, login: "olga", role: "operator" },
    { requestId, protocol: PROTOCOL_VERSION, helperVersion: "1.4.2", harness: "claude", harnessVersion: "2.1", tiers: { top: "opus" }, ...(room !== undefined && { maxTimeoutSeconds: room }) }, async () => true);

  await claim("first-claim");
  assert.equal(await route(), "olga", "a ready, claiming runner with no known login limit takes the approver's task");
  await claim("short-room", 600);
  assert.equal(await route(), null, "with no long call queued, the short room alone keeps the task off the runner");
  assert.equal(ownRunner(await loadRouteView(db, Date.now()), "olga", "photocraft", "review").why, "login-refresh", "the item says it waits for the login");
  await claim("room-again");
  assert.equal(await route(), "olga", "a claim with room again routes the task to the runner");
  await db.close();
});
