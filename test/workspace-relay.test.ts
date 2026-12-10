// The workspace relay on SQLite: a session's tool calls queued by the dashboard side reach the session of the job waiting
// for the remote call, run side by side, and come back with their images; a call still queued when the remote call ends
// is answered with a refusal, and so is one no job takes in time, and one a job took but has no result by its deadline; a
// later lease's calls start once the earlier run's shells are killed, outside the claim's transaction.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { allocation } from "../src/agents/call.ts";
import { addLogin } from "../src/access.ts";
import { queueWorkspaceCall } from "../src/build/workspace-call.ts";
import { createHash } from "node:crypto";
import { dependencyFetchDown, IMAGE_KEEP_MS, KEPT_IMAGES, pruneWorkspaceImages, QUEUED_LIMIT_MS, relayWorkspaceCall, STOPPED_STREAK, WorkspaceRows, WorkspaceServer, workspaceStopped, workspaceStoppedFor, type ToolSession } from "../src/build/workspace-relay.ts";
import { WAIT_LIMIT } from "../src/build/workspace-tools.ts";
import { WorkspaceInfraError } from "../src/build/workspaces.ts";
import { calls, image } from "../src/dash/api/workspaces.ts";
import type { Req } from "../src/dash/types.ts";
import { mcpReply } from "../src/dash/mcp/index.ts";
import { createToken } from "../src/dash/mcp/tokens.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { awaitCall, claimCall, submitCall, type Caller } from "../src/remote/calls.ts";
import { PROTOCOL_VERSION, type TaskBundle } from "../src/remote/protocol.ts";
import { SCRATCH } from "./scratch.ts";
import { claimQueuedCalls, loadWorkspacePass } from "../src/data/build/index.ts";
import { insertSession } from "../src/data/task/index.ts";
import { endItemSessions } from "../src/task/stop.ts";
import { putRepos } from "./helpers/repos.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "workspace-relay-"));
const PNG = Buffer.from("not really a png").toString("base64");

describe("workspace relay", async () => {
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
  });
  after(async () => {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // A failed call counts toward the helper's failure breaker: tests that need no failure end their call with a reply.
  const ok = { ok: true as const, text: "done", model: "claude-opus-4-5", usage: { inputTokens: 1, outputTokens: 1 }, durationMs: 1 };
  const request = (workspaceId: number) => ({ workspaceId, promptId: "workspace.try", promptVersion: "1", model: "opus", tier: "top" as const, effort: "medium" as const, stdin: "x", timeoutSeconds: 600, maxTurns: 50, items: [{ repo: "photocraft", number: 7 }], servers: ["items"] });

  /** A ready workspace with a leased session call bound to it. */
  const session = async (): Promise<{ ws: number; id: number; secret: string; runId: number | null }> => {
    const now = new Date().toISOString();
    const ws = Number((await db.get(db.k.insertInto("workspaces").values({ repo: "photocraft", base_sha: "a".repeat(40), env_id: "k", state: "ready", state_at: now, created_at: now, updated_at: now }).returning("id")))!.id);
    await queueWorkspaceCall(db, request(ws));
    const r = await claimCall(db, caller, { requestId: `ws-relay-claim-${++claims}`, protocol: PROTOCOL_VERSION, helperVersion: "1.3.7", harness: "claude", harnessVersion: "2", tiers: { top: "opus" } }, async () => true);
    assert.ok(r.lease, JSON.stringify(r));
    const lease = r.lease;
    const runId = (await db.get(db.k.selectFrom("remote_calls").select("run_id").where("id", "=", lease.id)))!.run_id;
    return { ws, id: lease.id, secret: lease.secret, runId };
  };

  test("tool calls reach the job's session side by side and their images come back", { timeout: 20_000 }, async () => {
    const s = await session();
    const b = JSON.parse((await db.get(db.k.selectFrom("remote_calls").select("bundle").where("id", "=", s.id)))!.bundle) as TaskBundle;
    assert.deepEqual(b.mcpServers, ["items", "work"]);
    const allowed = b.hints.claude!.args[b.hints.claude!.args.indexOf("--allowedTools") + 1];
    assert.ok(allowed!.split(",").includes("mcp__work__*"));
    await assert.rejects(queueWorkspaceCall(db, request(s.ws)), /in use by call/, "a workspace serves one live call at a time");

    // Each call waits until both have started: served one after the other, neither would finish.
    let started = 0, both: () => void = () => {};
    const bothStarted = new Promise<void>((r) => { both = r; });
    // Like WorkspaceSession, the fake settles its row itself.
    const fake: ToolSession = {
      call: async (name, args, row) => {
        if (++started === 2) both();
        await bothStarted;
        const result = { text: `${name} ran ${JSON.stringify(args)}`, images: [{ data: PNG, mimeType: "image/png" as const }] };
        await db.run(db.k.updateTable("workspace_calls").set({ state: "done", result: JSON.stringify({ ...result, acct: { ms: 1 } }), finished_at: new Date().toISOString() }).where("id", "=", row));
        return result;
      },
    };
    const waiting = awaitCall(db, s.id, { workspace: () => fake });
    const live = async () => true;
    const [a, c] = await Promise.all([
      relayWorkspaceCall(db, s, "shell", { command: "ls", stdin: "x".repeat(5000) }, { live }),
      relayWorkspaceCall(db, s, "screenshot", {}, { live }),
    ]);
    assert.equal(a.text, `shell ran ${JSON.stringify({ command: "ls", stdin: "x".repeat(5000) })}`, "the arguments reach the session whole");
    assert.deepEqual(c.images, [{ data: PNG, mimeType: "image/png" }]);
    assert.deepEqual(Object.keys(a).sort(), ["images", "text"], "the session's bookkeeping stays in the row");
    const rows = await db.all(db.k.selectFrom("workspace_calls").select(["args", "result"]).where("workspace_id", "=", s.ws).orderBy("id"));
    assert.ok(rows[0]!.args.length < 5000, "the row keeps the arguments cut once claimed");
    assert.ok(rows.every((r) => r.result!.includes(PNG)), "a delivered image keeps its bytes for the Workspaces page");

    await submitCall(db, s.secret, { ok: false, error: "done", durationMs: 1 });
    assert.equal((await waiting).state, "failed");

    const mcp = await mcpReply({ name: "t", title: "t", tools: [], call: async () => c }, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "screenshot" } });
    assert.deepEqual((mcp!.result as { content: unknown[] }).content.map((x) => (x as { type: string }).type), ["text", "image"]);
  });

  test("a session's screenshots serve whole from the Workspaces page up to its image limit, until their workspace has long ended", { timeout: 20_000 }, async () => {
    const s = await session();
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 131 + 7) % 256))]);
    const sha = createHash("sha256").update(png).digest("hex");
    const at = new Date().toISOString();
    const earlier = JSON.stringify({ text: "shot", images: [{ data: PNG, mimeType: "image/png" }], acct: { images: 1 } });
    for (let i = 0; i < KEPT_IMAGES - 1; i++) {
      await db.run(db.k.insertInto("workspace_calls").values({ workspace_id: s.ws, run_id: s.runId, tool: "screenshot", args: "{}", state: "done", result: earlier, created_at: at }));
    }
    const fake: ToolSession = {
      call: async (_name, _args, row) => {
        const result = { text: "shot", images: [{ data: png.toString("base64"), mimeType: "image/png" as const }] };
        await db.run(db.k.updateTable("workspace_calls").set({ state: "done", result: JSON.stringify({ ...result, acct: { images: 1 } }), finished_at: new Date().toISOString() }).where("id", "=", row));
        return result;
      },
    };
    const waiting = awaitCall(db, s.id, { workspace: () => fake });
    const live = async () => true;
    const last = await relayWorkspaceCall(db, s, "screenshot", {}, { live });
    const over = await relayWorkspaceCall(db, s, "screenshot", {}, { live });
    assert.deepEqual([last.images![0]!.data, over.images![0]!.data], [png.toString("base64"), png.toString("base64")], "the session gets every image whole");
    await submitCall(db, s.secret, { ok: false, error: "done", durationMs: 1 });
    await waiting;

    const op = (params: Record<string, string>): Req =>
      ({ params, query: new URLSearchParams(), user: { login: "op", role: "operator", canRead: async () => true, canWrite: async () => true } }) as unknown as Req;
    const [kept, stubbed] = (await calls(db, op({ id: String(s.ws) }))).calls.slice(-2);
    const served = await image(db, op({ id: String(s.ws), call: String(kept!.id) }));
    assert.equal(createHash("sha256").update(served.body as Buffer).digest("hex"), sha, "the kept image serves byte for byte");
    assert.equal(kept!.notKept, null);
    assert.deepEqual(stubbed!.notKept && [stubbed!.notKept.bytes, stubbed!.notKept.sha256], [png.length, sha], "past the limit only the size and hash stay");
    assert.equal((await image(db, op({ id: String(s.ws), call: String(stubbed!.id) }))).status, 404);

    await db.run(db.k.updateTable("workspaces").set({ state: "ended", ended_at: new Date(Date.now() - IMAGE_KEEP_MS - 60_000).toISOString() }).where("id", "=", s.ws));
    assert.ok(await pruneWorkspaceImages(db) >= KEPT_IMAGES);
    assert.equal((await image(db, op({ id: String(s.ws), call: String(kept!.id) }))).status, 404, "kept bytes are dropped once the workspace has long ended");
    assert.ok((await calls(db, op({ id: String(s.ws) }))).calls.every((c) => c.notKept !== null));
  });

  test("a tool call whose claim fails half way stays queued and runs at the next poll", { timeout: 20_000 }, async (t) => {
    const s = await session();
    const fake: ToolSession = { call: async () => ({ text: "ran" }) };
    const server = (await WorkspaceServer.open(db, s.id, () => fake))!;
    const all = db.all.bind(db);
    let failed = false;
    t.mock.method(db, "all", (async (q: Parameters<typeof db.all>[0], o?: Parameters<typeof db.all>[1]) => {
      // Enough frames to reach markCalls through the transaction and retry wrappers.
      const limit = Error.stackTraceLimit;
      Error.stackTraceLimit = 50;
      const stack = new Error().stack!;
      Error.stackTraceLimit = limit;
      if (!failed && stack.includes("markCalls")) {
        failed = true;
        throw new Error("the second write failed");
      }
      return await all(q, o);
    }) as typeof db.all);
    // Arguments the row keeps cut, so the claim writes twice.
    const relayed = relayWorkspaceCall(db, s, "shell", { command: "ls", stdin: "x".repeat(5000) }, { live: async () => true });
    while (!await db.get(db.k.selectFrom("workspace_calls").select("id").where("workspace_id", "=", s.ws))) await new Promise((r) => setTimeout(r, 5));
    for (let i = 0; i < 100 && !failed; i++) await server.serve().catch(() => new Promise((r) => setTimeout(r, 5)));
    assert.ok(failed);
    await server.serve();
    assert.equal((await relayed).text, "ran");
    await server.end();
    await submitCall(db, s.secret, { ok: false, error: "done", durationMs: 1 });
  });

  test("a running call's result reaches the session through failed reads of its row", { timeout: 20_000 }, async (t) => {
    const s = await session();
    let release: () => void = () => {}, started: () => void = () => {};
    const done = new Promise<void>((r) => { release = r; });
    const running = new Promise<void>((r) => { started = r; });
    const fake: ToolSession = {
      call: async (_name, _args, row) => {
        started();
        await done;
        const result = { text: "cargo fetch finished in 900 s through the crate mirror." };
        await db.run(db.k.updateTable("workspace_calls").set({ state: "done", result: JSON.stringify(result), finished_at: new Date().toISOString() }).where("id", "=", row));
        return result;
      },
    };
    const waiting = awaitCall(db, s.id, { workspace: () => fake });
    const fresh = db.fresh.bind(db);
    let failures = 0;
    t.mock.method(db, "fresh", (async <T>(fn: () => Promise<T>): Promise<T> => {
      // The relay's reads of the row, once the job runs the call; the job's own reads go through.
      if (failures < 2 && new Error().stack!.includes("relayPoll")) {
        await running;
        failures++;
        if (failures === 2) release();
        throw new Error("SQLITE_BUSY: database is locked");
      }
      return await fresh(fn);
    }) as typeof db.fresh);
    // The job's call ends either way, so a relay that gave up fails this test instead of leaving the job waiting.
    const r = await relayWorkspaceCall(db, s, "fetch_dependencies", {}, { live: async () => true }).finally(() => release()).catch((e: unknown) => ({ text: String(e), isError: true }));
    t.mock.restoreAll();
    await submitCall(db, s.secret, ok);
    await waiting;
    assert.equal(failures, 2);
    assert.equal(r.isError, undefined, r.text);
    assert.match(r.text, /cargo fetch finished/, "the job's result, not the failed read");
  });

  test("a tool call no job takes is refused after the queued limit, with no progress sent meanwhile", { timeout: 20_000 }, async (t) => {
    const s = await session();
    const now = Date.now.bind(Date);
    let shift = 0, ticks = 0;
    t.mock.method(Date, "now", () => now() + shift);
    // Each poll moves the clock past the limit: the next poll finds the call still queued.
    const r = await relayWorkspaceCall(db, s, "shell", { command: "ls" }, { live: async () => { shift += QUEUED_LIMIT_MS; return true; }, tick: () => { ticks++; } });
    t.mock.restoreAll();
    assert.ok(r.isError && /no job took the call/.test(r.text), r.text);
    assert.equal(ticks, 0, "a queued call gets no progress");
    assert.equal((await db.get(db.k.selectFrom("workspace_calls").select("state").where("workspace_id", "=", s.ws)))!.state, "failed");
    await submitCall(db, s.secret, ok);
  });

  test("a later lease's calls start once the earlier run's shells are killed, outside the claim's transaction", { timeout: 20_000 }, async () => {
    const s = await session();
    const order: string[] = [];
    let killedInTransaction: boolean | null = null;
    const fake: ToolSession = {
      call: async (_name, _args, row) => {
        order.push(`call ${row}`);
        return { text: "ran" };
      },
      stopShells: async (rows) => {
        killedInTransaction = db.inTransaction("write");
        order.push(`stop ${rows.join(",")}`);
        return rows.length;
      },
    };
    const server = (await WorkspaceServer.open(db, s.id, () => fake))!;
    const live = async () => true;
    const relay = async (lease: { id: number; runId: number | null }, name: string): Promise<number> => {
      const before = await db.all(db.k.selectFrom("workspace_calls").select("id").where("workspace_id", "=", s.ws));
      const relayed = relayWorkspaceCall(db, lease, name, { command: "cargo build" }, { live });
      let row: number | undefined;
      while (!(row = (await db.all(db.k.selectFrom("workspace_calls").select("id").where("workspace_id", "=", s.ws))).map((r) => Number(r.id)).find((id) => !before.some((b) => Number(b.id) === id)))) await new Promise((r) => setTimeout(r, 5));
      await server.serve();
      assert.equal((await relayed).text, "ran");
      return row;
    };
    const first = await relay(s, "shell");
    // The pod ran it (it has a call number); then the call's lease ends and a new one runs under another run.
    await db.run(db.k.updateTable("workspace_calls").set({ n: 1 }).where("id", "=", first));
    const next = s.runId! + 1000;
    await db.run(db.k.updateTable("remote_calls").set({ run_id: next }).where("id", "=", s.id));
    const second = await relay({ id: s.id, runId: next }, "read");
    assert.deepEqual(order, [`call ${first}`, `stop ${first}`, `call ${second}`]);
    assert.equal(killedInTransaction, false);
    await server.end();
    await submitCall(db, s.secret, ok);
  });

  test("every claimed call starts when the check for a read-only sibling fails on one of them", { timeout: 20_000 }, async () => {
    const s = await session();
    const at = new Date().toISOString();
    for (let i = 0; i < 3; i++) await db.run(db.k.insertInto("workspace_calls").values({ workspace_id: s.ws, run_id: s.runId, tool: "shell", args: JSON.stringify({ command: `echo ${i}` }), state: "queued", created_at: at }));
    const ran = new Map<number, boolean | undefined>();
    const fake: ToolSession = {
      call: async (_name, _args, row, o) => {
        ran.set(row, o?.sibling);
        await db.run(db.k.updateTable("workspace_calls").set({ state: "done", result: JSON.stringify({ text: "ran" }), finished_at: new Date().toISOString() }).where("id", "=", row));
        return { text: "ran" };
      },
    };
    const rows = new WorkspaceRows(db, s.ws, fake, "relay-test:1");
    let checks = 0;
    const check = (): boolean => {
      if (++checks === 2) throw new Error("lock timeout");
      return true;
    };
    await rows.serve(async (d) => await claimQueuedCalls(db, s.ws, s.id, "relay-test:1", d), () => s.id, check);
    const ids = (await db.all(db.k.selectFrom("workspace_calls").select("id").where("workspace_id", "=", s.ws).orderBy("id"))).map((r) => Number(r.id));
    for (let i = 0; i < 200 && (ran.size < ids.length || rows.running); i++) await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual([...ran.keys()].sort((a, b) => a - b), ids, "each claimed call ran once");
    assert.equal(ran.get(ids[1]!), undefined, "the call whose check failed runs as the workspace's own call's");
    assert.ok(ran.get(ids[0]!) && ran.get(ids[2]!), "the others run as a sibling's, as their checks said");
    const left = await db.all(db.k.selectFrom("workspace_calls").select("id").where("workspace_id", "=", s.ws).where("state", "=", "running"));
    assert.deepEqual(left, [], "no claimed call is left running");
    await submitCall(db, s.secret, ok);
  });

  test("a model call whose last tool calls the workspace's infrastructure failed has seen the workspace stop", { timeout: 20_000 }, async () => {
    const s = await session();
    let down = false;
    const fake: ToolSession = { call: async () => { if (down) throw new WorkspaceInfraError(500, "exec in ws-1: HTTP 500 error dialing backend"); return { text: "ran" }; } };
    const waiting = awaitCall(db, s.id, { workspace: () => fake });
    const shell = async () => await relayWorkspaceCall(db, s, "shell", { command: "ls" }, { live: async () => true });
    assert.equal((await shell()).text, "ran");
    down = true;
    for (let i = 1; i < STOPPED_STREAK; i++) assert.match((await shell()).text, /dialing backend/);
    assert.equal(await workspaceStoppedFor(db, s.ws, s.id), null, "fewer failures in a row than the streak");
    await shell();
    assert.deepEqual(await workspaceStoppedFor(db, s.ws, s.id), { text: "failed: exec in ws-1: HTTP 500 error dialing backend", layer: "workspace" });
    down = false;
    await shell();
    assert.equal(await workspaceStoppedFor(db, s.ws, s.id), null, "a call that ran after them");
    await submitCall(db, s.secret, ok);
    await waiting;
  });

  test("a streak of infrastructure failures is the workspace's failure, also when every call's exec never started", () => {
    const row = (result: object) => ({ result: JSON.stringify(result) });
    const start = row({ text: "failed: workspace exec could not start: connect timed out", isError: true, infra: true, layer: "cluster", start: "exec" });
    const pod = row({ text: "failed: workspace 3: its pod is not running", isError: true, infra: true });
    assert.equal(workspaceStopped(Array.from({ length: STOPPED_STREAK }, () => start))?.layer, "workspace");
    assert.equal(workspaceStopped([...Array.from({ length: STOPPED_STREAK - 1 }, () => start), pod])?.layer, "workspace");
  });

  test("fetch_dependencies calls that AutoCraft's infrastructure failed neither make nor break a workspace's stop streak", () => {
    const row = (tool: string, result: object) => ({ tool, result: JSON.stringify(result) });
    const pod = row("shell", { text: "failed: workspace 3: its pod is not running", isError: true, infra: true });
    const start = row("shell", { text: "failed: workspace exec could not start: connect timed out", isError: true, infra: true, layer: "cluster", start: "exec" });
    const mirror = row("fetch_dependencies", { text: "failed: the crate mirror did not accept connections", isError: true, infra: true, layer: "network" });
    const fetched = row("fetch_dependencies", { text: "cargo fetch finished in 3 s through the crate mirror." });
    const streak = <T>(r: T, n = STOPPED_STREAK) => Array.from({ length: n }, () => r);
    assert.deepEqual(workspaceStopped([pod, mirror, ...streak(pod, STOPPED_STREAK - 1)]), { text: "failed: workspace 3: its pod is not running", layer: "workspace" }, "a mirror failure inside the streak");
    assert.equal(workspaceStopped([start, mirror, ...streak(start, STOPPED_STREAK - 1)])?.layer, "workspace");
    assert.equal(workspaceStopped(streak(mirror)), null, "mirror failures alone are the fetch's");
    assert.equal(workspaceStopped([pod, ...streak(mirror, STOPPED_STREAK - 1)]), null, "too few other failures");
    assert.equal(workspaceStopped([...streak(pod, STOPPED_STREAK - 1), fetched, pod]), null, "a fetch that worked breaks the streak");
  });

  test("a claimed call with no result by its deadline is answered with an error, and the workspace's next call gets its result", { timeout: 20_000 }, async (t) => {
    const s = await session();
    let release: () => void = () => {};
    const held = new Promise<void>((r) => { release = r; });
    let first: number | null = null;
    // The first call hangs in the session (a stalled exec); later ones run.
    const fake: ToolSession = {
      call: async (_name, _args, row) => {
        first ??= row;
        if (row === first) await held;
        return { text: "ran" };
      },
    };
    const server = (await WorkspaceServer.open(db, s.id, () => fake))!;
    const live = async () => true;
    const was = WAIT_LIMIT.ms;
    WAIT_LIMIT.ms = 100;
    try {
      const relayed = relayWorkspaceCall(db, s, "shell", { command: "cat a b" }, { live });
      while (first === null) {
        await server.serve();
        await new Promise((r) => setTimeout(r, 5));
      }
      // The clock passes the claim's deadline (the wait limit and the call's grace).
      const now = Date.now.bind(Date);
      t.mock.method(Date, "now", () => now() + 120_000);
      const r = await relayed;
      t.mock.restoreAll();
      assert.ok(r.isError && /no result by the call's deadline/.test(r.text), r.text);
      const row = async () => (await db.get(db.k.selectFrom("workspace_calls").select(["state", "result"]).where("id", "=", first!)))!;
      assert.equal((await row()).state, "failed");
      assert.equal((JSON.parse((await row()).result!) as { start?: string }).start, "relay");

      // Serve until the call's result is in: on Postgres the server's own listener may claim the row before a poll sees it queued.
      let answered = false;
      const next = relayWorkspaceCall(db, s, "read", { path: "/work/src/a" }, { live }).finally(() => { answered = true; });
      while (!answered) {
        await server.serve();
        await new Promise((r) => setTimeout(r, 5));
      }
      assert.equal((await next).text, "ran");
      // The hung call ends late: what the session was told stays on its row.
      release();
      await new Promise((r) => setTimeout(r, 50));
      assert.equal((JSON.parse((await row()).result!) as { start?: string }).start, "relay");
    } finally {
      WAIT_LIMIT.ms = was;
      release();
      await server.end();
      await submitCall(db, s.secret, ok);
    }
  });

  test("a model call's last fetch_dependencies call that AutoCraft's infrastructure failed names its layer", () => {
    const row = (tool: string, result: object) => ({ tool, result: JSON.stringify(result) });
    const mirror = row("fetch_dependencies", { text: "failed: the crate mirror did not accept connections", isError: true, infra: true, layer: "network" });
    const cargo = row("fetch_dependencies", { text: "failed: cargo fetch exited 101", isError: true });
    const read = row("read", { text: "[dependencies]" });
    assert.deepEqual(dependencyFetchDown([read, mirror, read, row("shell", { text: "exited 0" })]), { layer: "network", text: "failed: the crate mirror did not accept connections" }, "later calls that worked leave it the last fetch");
    assert.equal(dependencyFetchDown([mirror, row("fetch_dependencies", { text: "cargo fetch finished" })]), null, "a later fetch worked");
    assert.equal(dependencyFetchDown([mirror, cargo]), null, "cargo refusing the change is the work's failure");
    assert.equal(dependencyFetchDown([read]), null);
  });

  test("a tool call still queued when the remote call ends is refused", { timeout: 20_000 }, async () => {
    const s = await session();
    await submitCall(db, s.secret, { ok: false, error: "done", durationMs: 1 });
    // The dashboard request does not notice the end itself here, so only the job's end can answer it.
    const relayed = relayWorkspaceCall(db, s, "shell", { command: "ls" }, { live: async () => true });
    while (!await db.get(db.k.selectFrom("workspace_calls").select("id").where("workspace_id", "=", s.ws))) await new Promise((r) => setTimeout(r, 5));
    const fake: ToolSession = { call: async () => { throw new Error("nothing runs after the call ended"); } };
    assert.equal((await awaitCall(db, s.id, { workspace: () => fake })).state, "failed");
    const r = await relayed;
    assert.equal(r.isError, true);
    assert.match(r.text, /refused: the model call is over/);
  });
  test("read-only passes share a workspace: both relay tools to it, it stays bound until both end, and a stop ends both", { timeout: 20_000 }, async () => {
    const now = new Date().toISOString();
    const ready = async (): Promise<number> => Number((await db.get(db.k.insertInto("workspaces").values({ repo: "photocraft", base_sha: "a".repeat(40), env_id: "siblings", state: "ready", state_at: now, created_at: now, updated_at: now }).returning("id")))!.id);
    const pass = async (ws: number): Promise<number> => await queueWorkspaceCall(db, { ...request(ws), tools: ["read", "grep"], sibling: true });
    const claim = async () => {
      const r = await claimCall(db, caller, { requestId: `ws-relay-claim-${++claims}`, protocol: PROTOCOL_VERSION, helperVersion: "1.3.7", harness: "claude", harnessVersion: "2", tiers: { top: "opus" } }, async () => true);
      assert.ok(r.lease, JSON.stringify(r));
      return { id: r.lease.id, secret: r.lease.secret, runId: (await db.get(db.k.selectFrom("remote_calls").select("run_id").where("id", "=", r.lease.id)))!.run_id };
    };
    const ws = await ready();
    await pass(ws);
    await pass(ws);
    const [a, b] = [await claim(), await claim()];
    await assert.rejects(queueWorkspaceCall(db, request(ws)), /in use by call/, "the session's own call waits until the passes end");
    await assert.rejects(queueWorkspaceCall(db, { ...request(ws), sibling: true }), /read-only/, "a pass that could edit the tree is not a sibling");

    const servedIn: number[] = [];
    const fake: ToolSession = {
      call: async (name, _args, row) => {
        const result = { text: `${name} ran` };
        await db.run(db.k.updateTable("workspace_calls").set({ state: "done", result: JSON.stringify(result), finished_at: new Date().toISOString() }).where("id", "=", row));
        return result;
      },
    };
    const sessionOf = (_db: unknown, id: number): ToolSession => { servedIn.push(id); return fake; };
    const waits = [awaitCall(db, a.id, { workspace: sessionOf }), awaitCall(db, b.id, { workspace: sessionOf })];
    const live = async () => true;
    const replies = await Promise.all([relayWorkspaceCall(db, a, "read", { path: "/work/src/a.rs" }, { live }), relayWorkspaceCall(db, b, "grep", { pattern: "x" }, { live })]);
    assert.deepEqual(replies.map((r) => r.text), ["read ran", "grep ran"], "each pass's tool call runs");
    assert.deepEqual(servedIn, [ws, ws], "both in the one workspace");

    const bound = async (): Promise<boolean> => (await loadWorkspacePass(db, "siblings", Date.now())).bound.has(ws);
    assert.ok(await bound(), "a workspace with live passes does not park");
    await submitCall(db, a.secret, ok);
    await waits[0];
    assert.ok(await bound(), "nor while one pass still runs");
    await submitCall(db, b.secret, ok);
    await waits[1];
    assert.equal(await bound(), false, "once both ended it may park");

    const other = await ready();
    const leased = await pass(other);
    const queued = await pass(other);
    assert.equal((await claim()).id, leased);
    await insertSession(db, { item: { repo: "photocraft", number: 7 }, form: "read-only", workspaceId: String(other), head: "a".repeat(40), lastCallId: null, startedAt: now });
    await endItemSessions(db, { repo: "photocraft", number: 7 }, new Date().toISOString());
    const states = await db.all(db.k.selectFrom("remote_calls").select("state").where("id", "in", [leased, queued]));
    assert.deepEqual(states.map((r) => r.state), ["failed", "failed"], "a stop withdraws the leased pass and the queued one");
  });
});
