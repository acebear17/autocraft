// The workspace tool host (workspace_tool_host = pool): a leased model call's tool calls are served by the holder of the
// workspace's serve lease while no job waits for the call, in order and once each with two hosts competing; a lease whose
// holder ran out or exited is taken over, its shells re-attached and its other running calls failed; one workspace whose
// earlier run's kill hangs holds back neither another workspace's calls nor, past its wait limit, its own.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { allocation } from "../src/agents/call.ts";
import { addLogin } from "../src/access.ts";
import { queueWorkspaceCall } from "../src/build/workspace-call.ts";
import { adoptSeedFetches } from "../src/build/workspace-fetch.ts";
import { IDLE_RELEASE_MS, startWorkspaceHost, WorkspaceHost } from "../src/build/workspace-host.ts";
import { relayWorkspaceCall, type ToolSession } from "../src/build/workspace-relay.ts";
import { WAIT_LIMIT } from "../src/build/workspace-tools.ts";
import { saveSettings } from "../src/data/control/index.ts";
import { createToken } from "../src/dash/mcp/tokens.ts";
import { awaitCall, claimCall, submitCall, type Caller } from "../src/remote/calls.ts";
import { PROTOCOL_VERSION } from "../src/remote/protocol.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";
import { SCRATCH } from "./scratch.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "workspace-host-"));

/** The pid of a process that has exited. */
const deadPid = async (): Promise<number> => {
  const c = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await new Promise((r) => c.once("exit", r));
  return c.pid!;
};

describe("workspace tool host", async () => {
  const db = await connectDb(join(dir, "t.db"));
  let caller: Caller;
  let claims = 0;

  before(async () => {
    allocation.pollMs = 10;
    await addLogin(db, "cli", "bob", "maintainer", null);
    const now = new Date().toISOString();
    await putRepos(db, { name: "photocraft", owner: "storytold", visibility: "public" });
    await db.run(db.k.insertInto("items").values({ repo: "photocraft", number: 7, kind: "issue", state: "OPEN", title: "t", body: "b", author: "alice", created_at: now, updated_at: now }));
    caller = { tokenId: (await createToken(db, "bob", "helper", { kind: "runner" })).row.id, login: "bob", role: "maintainer" };
    await saveSettings(db, [{ key: "workspace_tool_host", value: "pool" }], "test");
  });
  after(async () => {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const request = (workspaceId: number) => ({ workspaceId, promptId: "workspace.try", promptVersion: "1", model: "opus", tier: "top" as const, effort: "medium" as const, stdin: "x", timeoutSeconds: 600, maxTurns: 50, items: [{ repo: "photocraft", number: 7 }], servers: ["items"] });

  /** A ready workspace with a leased session call bound to it. */
  const session = async (): Promise<{ ws: number; id: number; secret: string; runId: number | null }> => {
    const now = new Date().toISOString();
    const ws = Number((await db.get(db.k.insertInto("workspaces").values({ repo: "photocraft", base_sha: "a".repeat(40), env_id: "k", state: "ready", state_at: now, created_at: now, updated_at: now }).returning("id")))!.id);
    await queueWorkspaceCall(db, request(ws));
    const r = await claimCall(db, caller, { requestId: `ws-host-claim-${++claims}`, protocol: PROTOCOL_VERSION, helperVersion: "1.3.7", harness: "claude", harnessVersion: "2", tiers: { top: "opus" } }, async () => true);
    assert.ok(r.lease, JSON.stringify(r));
    const runId = (await db.get(db.k.selectFrom("remote_calls").select("run_id").where("id", "=", r.lease.id)))!.run_id;
    return { ws, id: r.lease.id, secret: r.lease.secret, runId };
  };

  /** A session stand-in that settles its row itself, as WorkspaceSession does, and records the rows it ran. */
  const recording = (ran: { row: number; tool: string; by: string }[], by: string, hold?: (tool: string, row: number) => Promise<void>): ToolSession => ({
    call: async (tool, _args, row) => {
      ran.push({ row, tool, by });
      await hold?.(tool, row);
      const result = { text: `${tool} ran by ${by}` };
      await db.run(db.k.updateTable("workspace_calls").set({ state: "done", result: JSON.stringify(result), finished_at: new Date().toISOString() }).where("id", "=", row));
      return result;
    },
  });
  const lease = async (ws: number) => (await db.get(db.k.selectFrom("workspaces").select(["served_by", "served_until"]).where("id", "=", ws)))!;
  const live = async () => true;

  test("calls are served in order and once each while no job waits, the waiting job serves none, and an idle lease is given up", { timeout: 30_000 }, async () => {
    const s = await session();
    const ran: { row: number; tool: string; by: string }[] = [];
    const ac = new AbortController();
    const a = startWorkspaceHost(db, ac.signal, { holder: `${hostname()}:${process.pid}-a`, sessionOf: () => recording(ran, "a"), accepting: () => true });
    const b = startWorkspaceHost(db, ac.signal, { holder: `${hostname()}:${process.pid}-b`, sessionOf: () => recording(ran, "b"), accepting: () => true });
    try {
      // No job waits for the model call: the host serves its tool calls alone.
      const tools = ["shell", "read", "glob", "grep", "write"];
      const out = await Promise.all(tools.map((t) => relayWorkspaceCall(db, s, t, {}, { live })));
      assert.ok(out.every((o) => !o.isError), JSON.stringify(out));
      const rows = (await db.all(db.k.selectFrom("workspace_calls").select("id").where("workspace_id", "=", s.ws).orderBy("id"))).map((r) => Number(r.id));
      assert.deepEqual(ran.map((r) => r.row).sort((x, y) => x - y), rows, "each call ran exactly once");
      assert.equal(new Set(ran.map((r) => r.by)).size, 1, "one holder serves the workspace");
      for (let i = 1; i < ran.length; i++) if (ran[i - 1]!.by === ran[i]!.by && ran[i - 1]!.row > ran[i]!.row) assert.fail(`row ${ran[i]!.row} started before ${ran[i - 1]!.row}`);
      const holder = (await lease(s.ws)).served_by;
      assert.ok(holder === a.holder || holder === b.holder);

      // A job that waits in pool mode reads the call and runs nothing itself.
      const waiting = awaitCall(db, s.id, { workspace: () => ({ call: async () => assert.fail("the waiting job served a tool call") }) });
      assert.equal((await relayWorkspaceCall(db, s, "glob", {}, { live })).isError, undefined);
      await submitCall(db, s.secret, { ok: true, text: "done", model: "claude-opus-4-5", usage: { inputTokens: 1, outputTokens: 1 }, durationMs: 1 });
      assert.equal((await waiting).state, "done");

      // With the call over and nothing running, the holder gives the workspace up once it has been idle long enough.
      const host = holder === a.holder ? a : b;
      await host.tick();
      await host.tick(Date.now() + IDLE_RELEASE_MS + 1);
      assert.deepEqual(host.held, []);
      assert.equal((await lease(s.ws)).served_by, null);
    } finally {
      ac.abort();
    }
  });

  test("a free workspace goes to the host holding fewer: one holding more waits before it takes one", { timeout: 30_000 }, async () => {
    const mine = new Set<number>();
    const count = (h: WorkspaceHost | undefined) => (h?.held ?? []).filter((id) => mine.has(id)).length;
    let a: WorkspaceHost | undefined, b: WorkspaceHost | undefined;
    // As a pool worker yields (src/runner/worker-main.ts): per workspace held beyond the fewest the other host holds.
    const yieldOf = (self: () => WorkspaceHost | undefined, other: () => WorkspaceHost | undefined) => () => Math.max(0, count(self()) - count(other())) * 300;
    const ac = new AbortController();
    a = startWorkspaceHost(db, ac.signal, { holder: `${hostname()}:${process.pid}-sa`, sessionOf: () => recording([], "a"), accepting: () => true, yieldMs: yieldOf(() => a, () => b) });
    // b is the slower to take: without the wait a would take every workspace.
    const slow = async () => { await new Promise((r) => setTimeout(r, 100)); return true; };
    b = startWorkspaceHost(db, ac.signal, { holder: `${hostname()}:${process.pid}-sb`, sessionOf: () => recording([], "b"), accepting: slow, yieldMs: yieldOf(() => b, () => a) });
    try {
      for (let i = 0; i < 4; i++) {
        const s = await session();
        mine.add(s.ws);
        assert.equal((await relayWorkspaceCall(db, s, "read", {}, { live })).isError, undefined);
        // The model call ends; its workspace stays held until idle, so it still counts.
        await submitCall(db, s.secret, { ok: true, text: "done", model: "claude-opus-4-5", usage: { inputTokens: 1, outputTokens: 1 }, durationMs: 1 });
      }
      assert.deepEqual([count(a), count(b)], [2, 2], "the four workspaces spread over both hosts");
    } finally {
      ac.abort();
    }
  });

  test("a lease whose holder ran out or exited is taken over: shells re-attach, other running calls fail, queued ones run", { timeout: 30_000 }, async () => {
    const s = await session();
    const ran: { row: number; tool: string; by: string }[] = [];
    const now = new Date().toISOString();
    const add = async (tool: string, state: string, n: number | null) => Number((await db.get(db.k.insertInto("workspace_calls")
      .values({ workspace_id: s.ws, n, run_id: s.runId, tool, args: "{}", state, created_at: now, started_at: state === "running" ? now : null }).returning("id")))!.id);
    const shell = await add("shell", "running", 1);
    const read = await add("read", "running", null);
    const glob = await add("glob", "queued", null);
    // Another machine's holder is waited out until its lease runs out.
    await db.run(db.k.updateTable("workspaces").set({ served_by: "elsewhere:1", served_until: new Date(Date.now() + 60_000).toISOString() }).where("id", "=", s.ws));
    const c = new WorkspaceHost(db, { holder: `${hostname()}:${process.pid}-c`, sessionOf: () => recording(ran, "c"), accepting: () => true });
    await c.tick();
    assert.deepEqual([c.held, ran], [[], []]);
    await db.run(db.k.updateTable("workspaces").set({ served_until: new Date(Date.now() - 1000).toISOString() }).where("id", "=", s.ws));
    await c.tick();
    assert.deepEqual(c.held, [s.ws]);
    for (let i = 0; i < 200 && ran.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(ran.map((r) => r.row).sort((x, y) => x - y), [shell, glob], "the started shell re-attaches and the queued call runs");
    const failed = await db.get(db.k.selectFrom("workspace_calls").select(["state", "result"]).where("id", "=", read));
    assert.equal(failed!.state, "failed");
    assert.match(failed!.result!, /outcome is unknown/);

    // A holder on this machine whose process exited is taken over at once, lease or not.
    const s2 = await session();
    const hung = new Set<number>();
    const gone = `${hostname()}:${await deadPid()}`;
    const d = new WorkspaceHost(db, { holder: gone, sessionOf: () => recording(ran, "d", async (_tool, row) => {
      hung.add(row);
      await db.run(db.k.updateTable("workspace_calls").set({ n: 1 }).where("id", "=", row));
      await new Promise(() => {});
    }), accepting: () => true });
    const first = relayWorkspaceCall(db, s2, "shell", { command: "cargo build" }, { live });
    for (let i = 0; i < 200 && !hung.size; i++) {
      await d.tick();
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(hung.size, 1, "the first holder started the command");
    assert.equal((await lease(s2.ws)).served_by, gone);
    await c.tick();
    assert.ok(c.held.includes(s2.ws), "the exited holder's lease is taken over before it runs out");
    assert.equal((await first).text, "shell ran by c", "the command's call is answered by the new holder");
    // The new holder serves the session's next calls.
    const next = relayWorkspaceCall(db, s2, "read", {}, { live });
    let answered = false;
    void next.finally(() => { answered = true; });
    for (let i = 0; i < 500 && !answered; i++) {
      await c.tick();
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal((await next).text, "read ran by c");
    await c.close();
    assert.equal((await lease(s2.ws)).served_by, null, "a closed host gives its leases up");
  });
  test("a workspace whose earlier run's kill hangs holds back neither another workspace's calls nor, past its wait limit, its own", { timeout: 30_000 }, async () => {
    const a = await session(), b = await session();
    const ran: { row: number; tool: string; by: string }[] = [];
    let stopping = 0;
    // A's kill of its earlier run's shells never returns (an exec that hangs).
    const hanging: ToolSession = { ...recording(ran, "a"), stopShells: async () => { stopping++; return await new Promise<number>(() => {}); } };
    const host = new WorkspaceHost(db, { holder: `${hostname()}:${process.pid}-f`, sessionOf: (_db, id) => (id === a.ws ? hanging : recording(ran, "b")), accepting: () => true });
    const serveUntil = async (p: Promise<unknown>): Promise<void> => {
      let done = false;
      void p.finally(() => { done = true; });
      for (let i = 0; i < 500 && !done; i++) {
        await host.tick();
        await new Promise((r) => setTimeout(r, 10));
      }
    };
    const was = WAIT_LIMIT.ms;
    WAIT_LIMIT.ms = 3000;
    try {
      const first = relayWorkspaceCall(db, a, "shell", { command: "cargo build" }, { live });
      await serveUntil(first);
      assert.equal((await first).text, "shell ran by a");
      // The pod ran it; then A's model call goes on under a new lease, whose calls wait for the earlier run's shells to be killed.
      const shell = Number((await db.get(db.k.selectFrom("workspace_calls").select("id").where("workspace_id", "=", a.ws)))!.id);
      await db.run(db.k.updateTable("workspace_calls").set({ n: 1 }).where("id", "=", shell));
      const next = a.runId! + 1000;
      await db.run(db.k.updateTable("remote_calls").set({ run_id: next }).where("id", "=", a.id));
      const waiting = relayWorkspaceCall(db, { id: a.id, runId: next }, "read", {}, { live });
      const other = relayWorkspaceCall(db, b, "read", {}, { live });
      await serveUntil(other);
      assert.equal((await other).text, "read ran by b", "the other workspace's call is served");
      assert.equal(stopping, 1, "A's kill has started");
      const open = await db.get(db.k.selectFrom("workspace_calls").select("state").where("workspace_id", "=", a.ws).where("tool", "=", "read"));
      assert.equal(open!.state, "running", "while A's call still waits for it");
      await serveUntil(waiting);
      const r = await waiting;
      assert.ok(r.isError && /not run: .*still being stopped/.test(r.text), r.text);
      assert.ok(!ran.some((x) => x.tool === "read" && x.by === "a"), "A's call did not run before the kill");
    } finally {
      WAIT_LIMIT.ms = was;
      await host.close();
      for (const c of [a, b]) await submitCall(db, c.secret, { ok: true, text: "done", model: "claude-opus-4-5", usage: { inputTokens: 1, outputTokens: 1 }, durationMs: 1 });
    }
  });

  test("rows a live process runs (the job serving the workspace when the setting moved to pool) are left to it, and taken over once it exits", { timeout: 30_000 }, async () => {
    const s = await session();
    const ran: { row: number; tool: string; by: string }[] = [];
    const job = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
    const holder = `${hostname()}:${job.pid}`;
    const now = new Date().toISOString();
    const shell = Number((await db.get(db.k.insertInto("workspace_calls")
      .values({ workspace_id: s.ws, n: 1, run_id: s.runId, tool: "shell", args: "{}", state: "running", created_at: now, started_at: now, held_by: holder }).returning("id")))!.id);
    const seed = Number((await db.get(db.k.insertInto("workspace_calls")
      .values({ workspace_id: s.ws, n: null, run_id: null, tool: "seed", args: JSON.stringify({ fetch: "/work/src" }), state: "running", created_at: now, started_at: now, deadline_at: now, held_by: holder }).returning("id")))!.id);
    // A new tool call of the session brings the workspace to the host.
    const glob = Number((await db.get(db.k.insertInto("workspace_calls")
      .values({ workspace_id: s.ws, n: null, run_id: s.runId, tool: "glob", args: "{}", state: "queued", created_at: now }).returning("id")))!.id);
    const e = new WorkspaceHost(db, { holder: `${hostname()}:${process.pid}-e`, sessionOf: () => recording(ran, "e"), accepting: () => true });
    const rowsRan = () => ran.map((r) => r.row);
    try {
      await e.tick();
      assert.deepEqual(e.held, [s.ws]);
      for (let i = 0; i < 200 && !ran.length; i++) await new Promise((r) => setTimeout(r, 10));
      await adoptSeedFetches(db, {} as never, s.ws);
      const rows = async () => await db.all(db.k.selectFrom("workspace_calls").select(["id", "state", "held_by", "deadline_at"]).where("id", "in", [shell, seed]).orderBy("id"));
      assert.deepEqual(await rows(), [{ id: shell, state: "running", held_by: holder, deadline_at: null }, { id: seed, state: "running", held_by: holder, deadline_at: now }], "the live job's rows are not touched");
      assert.deepEqual(rowsRan(), [glob], "the new call runs");
      job.kill("SIGKILL");
      await new Promise((r) => job.once("exit", r));
      for (let i = 0; i < 200 && ran.length < 2; i++) {
        await e.tick();
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.deepEqual(rowsRan(), [glob, shell], "the exited job's shell re-attaches to the host");
    } finally {
      job.kill("SIGKILL");
      await e.close();
    }
  });
});
