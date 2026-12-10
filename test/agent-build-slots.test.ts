// The agent build share (src/build/agent-build-slots.ts): build pods of agent workspaces run within a number of slots over all
// users and per user, and the rest wait in a line that takes users in turn. The line's order and grants hold their caps under
// generated rows and under parallel asks on a real database; a workspace's second command waits while the workspace holds a
// slot, and the slot goes to the next in line; a command asking again keeps its place, and one that stopped
// asking loses it; the launcher's pass gives back the slots of pods that ended, and an ask those of workspaces no pass covers;
// the queue view hides other users' workspaces from everyone but operators; an operator's limit for one user caps that user
// alone, and the wait names it.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { agentBuildQueue, agentBuildQueueText, GRANT_GRACE_MS, keepAgentBuildSlot, releaseAgentBuildSlot, slotLine, slotWaitText, syncAgentBuildSlots, takeAgentBuildSlot, WAITER_GONE_MS, type SlotRow } from "../src/build/agent-build-slots.ts";
import { createEnv } from "../src/build/envs.ts";
import type { KPod } from "../src/build/kube-api.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { SCRATCH } from "./scratch.ts";

mkdirSync(SCRATCH, { recursive: true });
const db = await connectDb(join(mkdtempSync(join(SCRATCH, "agent-slots-")), "slots.db"));
after(async () => await db.close());
// The rows' environment and live workspaces: a granted row of neither is dropped at the next ask.
await createEnv(db, { id: "pods", label: "Pods", kind: "kubernetes", slots: 2, settings: { image: "autocraft:test" } }, "op");
await createEnv(db, { id: "off", label: "Off", kind: "kubernetes", slots: 2, settings: { image: "autocraft:test" } }, "op");
await db.run(db.k.updateTable("build_envs").set({ enabled: 0 }).where("id", "=", "off"));
{
  const at = new Date().toISOString();
  for (let id = 1; id <= 120; id++) await db.run(db.k.insertInto("workspaces").values({ id, repo: "app", base_sha: "a".repeat(40), env_id: "pods", state: "ready", state_at: at, owner: "agent:alice", created_at: at, updated_at: at }));
}

const setCaps = async (total: number, perLogin: number) => {
  await db.run(db.k.deleteFrom("settings").where("key", "in", ["agent_build_slots", "agent_build_slots_per_login"]));
  await db.run(db.k.insertInto("settings").values([{ key: "agent_build_slots", value: String(total) }, { key: "agent_build_slots_per_login", value: String(perLogin) }]));
};
beforeEach(async () => {
  await db.run(db.k.deleteFrom("agent_build_slots"));
});

const at = (s: number) => new Date(Date.UTC(2026, 11, 4, 12, 0, s)).toISOString();
const row = (id: number, login: string, state: "waiting" | "granted", s = id, workspace_id = id): SlotRow => ({ id, workspace_id, login, state, created_at: at(s) });

/** A small seeded generator, so a failure repeats. */
function rng(seed: number): () => number {
  let x = seed >>> 0 || 1;
  return () => ((x = (x * 1103515245 + 12345) >>> 0) / 2 ** 32);
}

test("over generated lines, grants never take the slots in use past the total, a user past their own cap or a workspace past one slot", () => {
  const r = rng(631);
  for (let world = 0; world < 500; world++) {
    const logins = ["alice", "bob", "carol", "dave"].slice(0, 1 + Math.floor(r() * 4));
    const total = 1 + Math.floor(r() * 8), perLogin = 1 + Math.floor(r() * 10);
    // Some users have an operator's limit of their own, above or below the setting, keyed by the lower-cased login.
    const overrides = new Map(logins.filter(() => r() < 0.4).map((who) => [who, 1 + Math.floor(r() * 10)] as [string, number]));
    const capOf = (who: string) => Math.min(overrides.get(who) ?? perLogin, total);
    // Each user has a few workspaces, so commands share them; a workspace holds at most one slot to begin with.
    const holding = new Set<number>();
    const rows = Array.from({ length: Math.floor(r() * 20) }, (_, i) => {
      const u = Math.floor(r() * logins.length), ws = 10 * (u + 1) + Math.floor(r() * 3);
      const state = r() < 0.3 && !holding.has(ws) ? "granted" : "waiting";
      if (state === "granted") holding.add(ws);
      return row(i + 1, logins[u]!, state, Math.floor(r() * 50), ws);
    });
    const l = slotLine(rows, total, perLogin, overrides);
    const before = rows.filter((x) => x.state === "granted").length;
    const granted = new Set(l.grant);
    assert.ok(l.grant.length === 0 || before + l.grant.length <= total, `world ${world}: past the total`);
    for (const who of logins) {
      const had = rows.filter((x) => x.login === who && x.state === "granted").length;
      const got = rows.filter((x) => x.login === who && granted.has(x.id)).length;
      assert.ok(got === 0 || had + got <= capOf(who), `world ${world}: ${who} past their cap`);
    }
    const slotsOf = new Map<number, number>();
    for (const x of rows) if (x.state === "granted" || granted.has(x.id)) slotsOf.set(x.workspace_id, (slotsOf.get(x.workspace_id) ?? 0) + 1);
    for (const [ws, c] of slotsOf) assert.ok(c <= 1, `world ${world}: workspace ${ws} holds ${c} slots`);
    // Every waiting row is in the order once; the grants and the line split it.
    assert.deepEqual([...l.order].sort((a, b) => a - b), rows.filter((x) => x.state === "waiting").map((x) => x.id).sort((a, b) => a - b));
    assert.deepEqual([...l.grant, ...l.line].sort((a, b) => a - b), [...l.order].sort((a, b) => a - b));
    // Nothing is left waiting while a slot is free to a user under the cap, unless its workspace holds a slot.
    const held = new Map<string, number>();
    for (const x of rows) if (x.state === "granted" || granted.has(x.id)) held.set(x.login, (held.get(x.login) ?? 0) + 1);
    const inUse = [...held.values()].reduce((a, b) => a + b, 0);
    for (const id of l.line) {
      const x = rows.find((y) => y.id === id)!, who = x.login;
      assert.ok(inUse >= total || (held.get(who) ?? 0) >= capOf(who) || slotsOf.has(x.workspace_id), `world ${world}: ${who} waits beside a free slot`);
    }
  }
});

test("a user holding more slots comes after one holding fewer, and within a user the oldest goes first", () => {
  // alice holds two slots and asked first; bob holds none.
  const rows = [row(1, "alice", "granted"), row(2, "alice", "granted"), row(3, "alice", "waiting", 3), row(4, "alice", "waiting", 4), row(5, "bob", "waiting", 9), row(6, "bob", "waiting", 8)];
  const l = slotLine(rows, 2, 8);
  assert.deepEqual(l.grant, []);
  assert.deepEqual(l.order, [6, 5, 3, 4], "bob's older ask first, then his newer, then alice's oldest");
});

test("a waiting row skipped for its workspace takes none of its user's rounds", () => {
  // alice holds workspace 10 and waits with a second command there and an older-than-bob's build of workspace 11; one slot is free.
  const rows = [row(1, "alice", "granted", 0, 10), row(2, "alice", "waiting", 1, 10), row(3, "alice", "waiting", 2, 11), row(4, "bob", "granted", 0, 20), row(5, "bob", "waiting", 3, 21)];
  const l = slotLine(rows, 3, 8);
  assert.deepEqual(l.grant, [3], "alice's workspace-11 build takes the free slot, not bob's newer one");
  assert.deepEqual(l.blocked, [2]);
  assert.ok(l.line.includes(2) && l.line.includes(5));
});

test("two users waiting with nothing held take turns", () => {
  const rows = [1, 2, 3].flatMap((i) => [row(i, "alice", "waiting", i), row(10 + i, "bob", "waiting", 20 + i)]);
  const l = slotLine(rows, 0, 8);
  assert.deepEqual(l.order.map((id) => rows.find((r) => r.id === id)!.login), ["alice", "bob", "alice", "bob", "alice", "bob"]);
});

test("parallel asks on the database never grant past the caps", async () => {
  await setCaps(3, 2);
  const asks = ["alice", "alice", "alice", "bob", "bob", "carol", "carol", "dave"].map((login, i) => ({ workspaceId: 100 + i, n: 1, envId: "pods", login }));
  const got = await Promise.all(asks.map((a) => takeAgentBuildSlot(db, a)));
  const granted = asks.filter((_, i) => got[i]!.granted);
  assert.equal(granted.length, 3);
  for (const who of ["alice", "bob", "carol"]) assert.ok(granted.filter((a) => a.login === who).length <= 2);
  assert.ok(got.every((g) => g.granted || g.place >= 1), "each waiter is told its place");
  const stored = await db.all(db.k.selectFrom("agent_build_slots").select("state").where("state", "=", "granted"));
  assert.equal(stored.length, 3);
  const q = await agentBuildQueue(db, { login: "alice", operator: true });
  assert.deepEqual(q.line.map((e) => e.place), [1, 2, 3, 4, 5], "the line holds every waiter once, in order");
});

test("a command asking again keeps its place; one that stopped asking loses it", async () => {
  await setCaps(1, 1);
  const t0 = Date.parse(at(0));
  assert.ok((await takeAgentBuildSlot(db, { workspaceId: 1, n: 1, envId: "pods", login: "alice" }, t0)).granted);
  const bob = { workspaceId: 2, n: 1, envId: "pods", login: "bob" }, carol = { workspaceId: 3, n: 1, envId: "pods", login: "carol" };
  const first = await takeAgentBuildSlot(db, bob, t0 + 1000);
  const second = await takeAgentBuildSlot(db, carol, t0 + 2000);
  assert.ok(!first.granted && first.place === 1 && !second.granted && second.place === 2);
  // Bob asks again later: still first.
  const again = await takeAgentBuildSlot(db, bob, t0 + 30_000);
  assert.ok(!again.granted && again.place === 1, "asking again keeps the place");
  // Carol goes on asking; bob does not: past the waiter limit he is dropped and carol moves up.
  await takeAgentBuildSlot(db, carol, t0 + 60_000);
  const later = await takeAgentBuildSlot(db, carol, t0 + 30_000 + WAITER_GONE_MS + 1000);
  assert.ok(!later.granted && later.place === 1, "a waiter that stopped asking lost its place");
  // The slot goes back: carol gets it at her next ask.
  await releaseAgentBuildSlot(db, 1, 1);
  assert.ok((await takeAgentBuildSlot(db, carol, t0 + 30_000 + WAITER_GONE_MS + 3000)).granted);
});

test("the wait names the place in line, the slots in use of the total and who holds them", async () => {
  await setCaps(4, 2);
  for (const [i, login] of ["alice", "alice", "bob", "carol"].entries()) assert.ok((await takeAgentBuildSlot(db, { workspaceId: 10 + i, n: 1, envId: "pods", login })).granted);
  await takeAgentBuildSlot(db, { workspaceId: 20, n: 1, envId: "pods", login: "dave" });
  const t = await takeAgentBuildSlot(db, { workspaceId: 21, n: 1, envId: "pods", login: "alice" });
  assert.ok(!t.granted);
  const text = slotWaitText(t, "alice");
  assert.match(text, /^waiting for an agent build slot: 2nd in line; 4 of 4 in use \(/, text);
  for (const part of ["alice 2", "bob 1", "carol 1"]) assert.ok(text.includes(part), text);
  assert.match(text, /alice has 2, at most 2 at once \(agent_build_slots_per_login\)/, "a user at the cap is told so");
});

test("an operator's limit for one user holds that user's third build while another user keeps the setting", async () => {
  await setCaps(8, 8);
  await db.run(db.k.deleteFrom("access").where("login", "in", ["Alice", "bob"]));
  // The access row's login is spelled otherwise than the slot rows': logins match without case.
  await db.run(db.k.insertInto("access").values([{ login: "Alice", role: "maintainer", agent_build_slots_max: 2 }, { login: "bob", role: "maintainer" }]));
  try {
    for (const ws of [1, 2]) assert.ok((await takeAgentBuildSlot(db, { workspaceId: ws, n: 1, envId: "pods", login: "alice" })).granted);
    const third = await takeAgentBuildSlot(db, { workspaceId: 3, n: 1, envId: "pods", login: "alice" });
    assert.ok(!third.granted, "alice's third build waits beside free slots");
    const text = slotWaitText(third, "alice");
    assert.match(text, /alice has 2, at most 2 at once \(an operator's limit for alice\)/, text);
    for (const ws of [4, 5, 6]) assert.ok((await takeAgentBuildSlot(db, { workspaceId: ws, n: 1, envId: "pods", login: "bob" })).granted, `bob's build in workspace ${ws}`);
    const [alice, bob] = await Promise.all([agentBuildQueue(db, { login: "alice", operator: false }), agentBuildQueue(db, { login: "bob", operator: false })]);
    assert.deepEqual([alice.limits.builds, alice.limits.buildsOverride], [2, true]);
    assert.deepEqual([bob.limits.builds, bob.limits.buildsOverride], [8, false]);
    assert.equal(alice.slots.perLogin, 8, "the share's per-user cap stays the setting");
  } finally {
    await db.run(db.k.deleteFrom("access").where("login", "in", ["Alice", "bob"]));
  }
});

const pod = (ws: number, n: number, phase: string): KPod => ({
  metadata: { name: `ws-${ws}-build-${n}`, labels: { "craft.build/workspace-build": String(ws), "craft.build/build-call": String(n), "craft.build/agent-build": "alice" } },
  spec: {}, status: { phase },
} as KPod);

test("the launcher's pass gives back the slots of build pods that ended or never came, and keeps the running ones", async () => {
  await setCaps(8, 8);
  const t0 = Date.parse(at(0));
  for (const ws of [1, 2, 3, 4]) assert.ok((await takeAgentBuildSlot(db, { workspaceId: ws, n: 1, envId: "pods", login: "alice" }, t0)).granted);
  // 1 runs, 2 ended, 3 has no pod yet (within the grace), 4 has no pod past the grace.
  await takeAgentBuildSlot(db, { workspaceId: 3, n: 1, envId: "pods", login: "alice" }, t0 + GRANT_GRACE_MS);
  await syncAgentBuildSlots(db, "pods", [pod(1, 1, "Running"), pod(2, 1, "Succeeded")], t0 + GRANT_GRACE_MS + 1000);
  const left = (await db.all(db.k.selectFrom("agent_build_slots").select("workspace_id"))).map((r) => Number(r.workspace_id)).sort();
  assert.deepEqual(left, [1, 3]);
  // Another environment's pass leaves them alone.
  await syncAgentBuildSlots(db, "other", [], t0 + 10 * GRANT_GRACE_MS);
  assert.equal((await db.all(db.k.selectFrom("agent_build_slots").select("id"))).length, 2);
});

test("the queue lists users, slots and the line; only operators see other users' workspaces", async () => {
  await setCaps(1, 1);
  assert.ok((await takeAgentBuildSlot(db, { workspaceId: 1, n: 4, envId: "pods", login: "alice" })).granted);
  await takeAgentBuildSlot(db, { workspaceId: 2, n: 7, envId: "pods", login: "bob" });
  const bob = await agentBuildQueue(db, { login: "bob", operator: false });
  assert.deepEqual(bob.slots, { inUse: 1, total: 1, free: 0, perLogin: 1 });
  assert.deepEqual(bob.logins.map((u) => [u.login, u.running, u.waiting]), [["alice", 1, 0], ["bob", 0, 1]]);
  assert.deepEqual(bob.running, [{ login: "alice", workspace: null, call: null, since: bob.running[0]!.since }], "another user's workspace is hidden");
  assert.deepEqual(bob.line.map((e) => [e.place, e.login, e.workspace, e.call]), [[1, "bob", 2, 7]], "the reader's own is shown");
  const op = await agentBuildQueue(db, { login: "carol", operator: true });
  assert.deepEqual(op.running.map((e) => [e.workspace, e.call]), [[1, 4]]);
});

test("the queue leaves out a waiting row whose waiter stopped asking, though nobody has asked since", async () => {
  await setCaps(1, 1);
  const t0 = Date.now();
  assert.ok((await takeAgentBuildSlot(db, { workspaceId: 1, n: 1, envId: "pods", login: "alice" }, t0)).granted);
  await takeAgentBuildSlot(db, { workspaceId: 2, n: 1, envId: "pods", login: "bob" }, t0);
  await takeAgentBuildSlot(db, { workspaceId: 3, n: 1, envId: "pods", login: "carol" }, t0 + WAITER_GONE_MS);
  const q = await agentBuildQueue(db, { login: "carol", operator: true }, t0 + WAITER_GONE_MS + 1000);
  assert.deepEqual(q.line.map((e) => e.login), ["carol"]);
  assert.equal(q.logins.find((u) => u.login === "bob")?.waiting ?? 0, 0);
  assert.equal(q.running.length, 1, "a granted row stays");
});

test("a command that is kept (waiting behind its workspace's other pod) keeps its place", async () => {
  await setCaps(1, 1);
  const t0 = Date.now();
  assert.ok((await takeAgentBuildSlot(db, { workspaceId: 1, n: 1, envId: "pods", login: "alice" }, t0)).granted);
  await takeAgentBuildSlot(db, { workspaceId: 2, n: 1, envId: "pods", login: "bob" }, t0);
  await keepAgentBuildSlot(db, 2, 1, t0 + WAITER_GONE_MS - 1000);
  await takeAgentBuildSlot(db, { workspaceId: 3, n: 1, envId: "pods", login: "carol" }, t0 + WAITER_GONE_MS + 1000);
  const q = await agentBuildQueue(db, { login: "carol", operator: true }, t0 + WAITER_GONE_MS + 1000);
  assert.deepEqual(q.line.map((e) => e.login), ["bob", "carol"]);
});

test("two commands of one workspace waiting get one slot between them, and a third user's build gets the other", async () => {
  await setCaps(4, 8);
  const t0 = Date.parse(at(0));
  for (const [ws, login] of [[30, "bob"], [31, "bob"], [21, "carol"], [40, "dave"]] as const) assert.ok((await takeAgentBuildSlot(db, { workspaceId: ws, n: 1, envId: "pods", login }, t0)).granted);
  const first = { workspaceId: 10, n: 1, envId: "pods", login: "alice" }, second = { ...first, n: 2 }, carol = { workspaceId: 20, n: 1, envId: "pods", login: "carol" };
  for (const [i, a] of [first, second, carol].entries()) assert.ok(!(await takeAgentBuildSlot(db, a, t0 + 1000 * (i + 1))).granted);
  const asked = await db.all(db.k.selectFrom("agent_build_slots").select(["id", "created_at"]).where("workspace_id", "=", 10).where("n", "=", 2));
  await releaseAgentBuildSlot(db, 30, 1);
  await releaseAgentBuildSlot(db, 31, 1);
  const t = await takeAgentBuildSlot(db, second, t0 + 5000);
  assert.ok(!t.granted && t.ownWorkspace, "the workspace's second command waits for its workspace's other build");
  assert.match(slotWaitText(t, "alice"), /^waiting for an agent build slot: waits for its workspace's other build; /);
  const q = await agentBuildQueue(db, { login: "alice", operator: true }, t0 + 5000);
  assert.deepEqual(q.line.map((e) => [e.workspace, e.call, e.waitsForWorkspace]), [[10, 2, true]]);
  assert.match(agentBuildQueueText(q), /workspace 10 command 2, .*waits for its workspace's other build/);
  const stored = await db.all(db.k.selectFrom("agent_build_slots").select(["workspace_id", "n", "state", "created_at"]).where("workspace_id", "in", [10, 20]));
  const state = (ws: number, n: number) => stored.find((r) => Number(r.workspace_id) === ws && Number(r.n) === n);
  assert.equal(state(10, 1)?.state, "granted", "the workspace's older command has a slot");
  assert.equal(state(20, 1)?.state, "granted", "the other free slot goes to carol's waiting build");
  assert.equal(state(10, 2)?.state, "waiting");
  assert.equal(state(10, 2)?.created_at, asked[0]?.created_at, "the waiting command keeps its first ask");
});

test("a build pod that is being deleted keeps its slot until it is gone", async () => {
  await setCaps(8, 8);
  const t0 = Date.parse(at(0));
  assert.ok((await takeAgentBuildSlot(db, { workspaceId: 1, n: 1, envId: "pods", login: "alice" }, t0)).granted);
  const deleting = { ...pod(1, 1, "Running"), metadata: { ...pod(1, 1, "Running").metadata, deletionTimestamp: at(1) } } as KPod;
  await syncAgentBuildSlots(db, "pods", [deleting], t0 + 10 * GRANT_GRACE_MS);
  assert.equal((await db.all(db.k.selectFrom("agent_build_slots").select("id"))).length, 1);
});

test("a command with a moved build pod keeps its slot while either of its pods has not ended", async () => {
  await setCaps(8, 8);
  const t0 = Date.parse(at(0));
  assert.ok((await takeAgentBuildSlot(db, { workspaceId: 1, n: 1, envId: "pods", login: "alice" }, t0)).granted);
  await syncAgentBuildSlots(db, "pods", [pod(1, 1, "Failed"), pod(1, 1, "Running")], t0 + 10 * GRANT_GRACE_MS);
  assert.equal((await db.all(db.k.selectFrom("agent_build_slots").select("id"))).length, 1);
});

test("an ask drops the granted rows no workspace pass gives back: a workspace no longer live, an environment disabled or gone", async () => {
  await setCaps(3, 3);
  const at0 = new Date().toISOString();
  await db.run(db.k.updateTable("workspaces").set({ state: "ended" }).where("id", "=", 2));
  const held = [{ workspace_id: 1, env_id: "pods" }, { workspace_id: 2, env_id: "pods" }, { workspace_id: 3, env_id: "off" }, { workspace_id: 4, env_id: "removed" }];
  for (const h of held) await db.run(db.k.insertInto("agent_build_slots").values({ ...h, n: 1, login: "bob", state: "granted", created_at: at0, granted_at: at0, seen_at: at0 }));
  assert.ok((await takeAgentBuildSlot(db, { workspaceId: 5, n: 1, envId: "pods", login: "alice" })).granted, "the slots of the dropped rows are free again");
  const left = (await db.all(db.k.selectFrom("agent_build_slots").select("workspace_id"))).map((r) => Number(r.workspace_id)).sort();
  assert.deepEqual(left, [1, 5]);
  await db.run(db.k.updateTable("workspaces").set({ state: "ready" }).where("id", "=", 2));
});
