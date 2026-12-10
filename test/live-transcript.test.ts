// A running call's events reach the server under its lease while it runs, are read by maintainers as the run's live
// transcript, are refused once the lease is gone, and give way to the stored transcript when it arrives. Without a transcript
// store they are the run's transcript and stay until the week's bound.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { after, test } from "node:test";
import { addLogin } from "../src/access.ts";
import { apiRoutes } from "../src/dash/api/index.ts";
import { createToken } from "../src/dash/mcp/tokens.ts";
import { loadConfig } from "../src/dash/server/config.ts";
import { startServer } from "../src/dash/server/index.ts";
import { FakeProvider } from "../src/dash/server/provider.ts";
import { bundleOf, claimCall, enqueueCall, pruneRemote, submitCall, type Caller } from "../src/remote/calls.ts";
import { finishRuns, loadLiveChunks } from "../src/data/inference/index.ts";
import { saveStore, transcriptsStored } from "../src/transcripts/index.ts";
import { PROTOCOL_VERSION, ROUTES, type TaskBundle } from "../src/remote/protocol.ts";
import type { RunTranscriptView } from "../web/src/api/types.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "live-transcript-"));
const dbFile = join(dir, "t.db");
const permsFile = join(dir, "perms.json");
process.env.AUTOCRAFT_DB = dbFile;
writeFileSync(permsFile, JSON.stringify({ bob: { photocraft: "write" }, carol: { photocraft: "read" } }));
const db = await connectDb(dbFile);
let close: () => Promise<void> = async () => {};
after(async () => {
  await close();
  await db.close();
  rmSync(dir, { recursive: true, force: true });
});

test("live events under a live lease are read as the run's transcript until the stored transcript replaces them", async () => {
  const now = new Date().toISOString();
  await putRepos(db, { name: "photocraft", owner: "storytold", visibility: "public" });
  await db.run(db.k.insertInto("tracked_repos").values({ name: "photocraft" }));
  await db.run(db.k.insertInto("items").values({ repo: "photocraft", number: 7, kind: "issue", state: "OPEN", title: "Export loses quality", body: "b", author: "alice", created_at: now, updated_at: now }));
  await addLogin(db, "cli", "bob", "maintainer", null);
  await addLogin(db, "cli", "carol", "viewer", null);
  const caller: Caller = { tokenId: (await createToken(db, "bob", "helper", { kind: "runner" })).row.id, login: "bob", role: "maintainer" };
  const bundle: Omit<TaskBundle, "callId"> = { promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", timeoutSeconds: 600, maxTurns: 10, stdin: "x", system: null, mounts: [], mcpServers: [], keepSession: false, hints: {} };
  const claim = async (n: number) => {
    await enqueueCall(db, { promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", askedModel: "opus", items: [{ repo: "photocraft", number: 7 }], level: 2, maxAttempts: 1, bundle });
    const { lease } = await claimCall(db, caller, { requestId: `live-claim-${n}`, protocol: PROTOCOL_VERSION, helperVersion: "1.5.6", harness: "claude", harnessVersion: "2", tiers: { top: "opus" } }, async () => true);
    return { lease: lease!, runId: Number((await db.get(db.k.selectFrom("remote_calls").select("run_id").where("id", "=", lease!.id)))!.run_id) };
  };
  const submit = async (secret: string) => assert.deepEqual(await submitCall(db, secret, { ok: true, text: "{\"verdict\": \"ok\"}", model: "claude-opus-4", usage: { inputTokens: 10, outputTokens: 5 }, durationMs: 1000 }), { accepted: true });

  const s = await startServer({ config: loadConfig({ AUTOCRAFT_DEV_AUTH: "1", AUTOCRAFT_LISTEN: "127.0.0.1:0", AUTOCRAFT_DB: dbFile, AUTOCRAFT_DEV_PERMS: permsFile }), db, provider: new FakeProvider(permsFile), routes: apiRoutes() });
  close = s.close;
  const signIn = async (login: string) => {
    const jar = new Map<string, string>();
    const send = async (path: string) => {
      const r = await fetch(new URL(path, s.url), { headers: { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "), accept: "application/json" }, redirect: "manual" });
      for (const c of r.headers.getSetCookie()) { const [kv] = c.split(";"); jar.set(kv!.slice(0, kv!.indexOf("=")), kv!.slice(kv!.indexOf("=") + 1)); }
      return r;
    };
    const start = await send("/auth/signin?return_to=/");
    await send((await send(`${start.headers.get("location")}&login=${login}`)).headers.get("location")!);
    return send;
  };
  const line = (event: unknown) => JSON.stringify({ at: new Date().toISOString(), event });
  const sendLive = async (secret: string, events: string[]) => (await fetch(new URL(ROUTES.live, s.url), { method: "POST", headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" }, body: JSON.stringify({ events }) })).status;
  const bob = await signIn("bob");
  const view = async (runId: number) => (await (await bob(`/api/agents/${runId}/transcript`)).json()) as RunTranscriptView;

  // Without a transcript store the live events are the run's transcript: kept after the run ends, dropped after a week.
  const first = await claim(1);
  assert.equal((await bundleOf(db, first.lease.secret))?.liveEvents, true);
  assert.equal((await bundleOf(db, first.lease.secret))?.transcriptAfter, undefined);
  assert.equal(await sendLive(first.lease.secret, [line({ type: "assistant", message: { content: [{ type: "text", text: "No store here." }] } })]), 200);
  await submit(first.lease.secret);
  // The job that awaited the call ends its run.
  await finishRuns(db, [{ id: first.runId, state: "done" }]);
  await pruneRemote(db, Date.now() + 3600_000);
  const kept = await view(first.runId);
  assert.equal(kept.running, false);
  assert.ok(kept.live?.entries.some((e) => e.text === "No store here."), "an ended run's live events stay its transcript");
  await pruneRemote(db, Date.now() + 8 * 24 * 3600_000);
  assert.deepEqual(await loadLiveChunks(db, first.runId), []);

  await saveStore(db, { kind: "local" }, "operator");
  const { lease, runId } = await claim(2);
  assert.equal((await bundleOf(db, lease.secret))?.transcriptAfter, true);

  assert.equal(await sendLive(lease.secret, [line({ type: "assistant", message: { content: [{ type: "text", text: "Reading the encoder." }, { type: "tool_use", id: "t1", name: "Read", input: { file_path: "crates/export/src/webp.rs" } }] } })]), 200);
  assert.equal(await sendLive("lease_not-a-secret-anyone-was-given", [line({ type: "assistant", message: { content: "x" } })]), 401, "an unknown secret is refused");

  const live = await view(runId);
  assert.equal(live.running, true);
  assert.equal(live.transcript, null);
  assert.ok(live.live?.entries.some((e) => e.kind === "tool" && e.name === "Read"), "the live event is read back");
  const carol = await signIn("carol");
  assert.equal((await carol(`/api/agents/${runId}/transcript`)).status, 403, "viewers read no transcript");

  await submit(lease.secret);
  assert.equal(await sendLive(lease.secret, [line({ type: "assistant", message: { content: "late" } })]), 410, "no live events once the lease ended");

  const final = gzipSync([line({ type: "assistant", message: { content: [{ type: "text", text: "The whole session." }] } }), line({ type: "result", subtype: "success", num_turns: 1, result: "ok" })].join("\n")).toString("base64");
  assert.equal((await fetch(new URL(ROUTES.transcript, s.url), { method: "POST", headers: { authorization: `Bearer ${lease.secret}`, "content-type": "application/json" }, body: JSON.stringify({ transcript: final }) })).status, 200);
  await transcriptsStored();
  const done = await view(runId);
  assert.equal(done.live, null, "the stored transcript replaces the live events");
  assert.ok(done.transcript && done.transcript.lines === 2);
  assert.deepEqual(await loadLiveChunks(db, runId), []);
});
