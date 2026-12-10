// A review kept through someone else's push is steered to the new head: each live call of the review gets one message naming the
// new commits' delta, placed in the review's workspace, and the review covers the new head once every message was delivered. A call
// that cannot take it (an older Task Runner), a message still pending when its lease ends, or a call queued while the steer was
// being written leaves the review at its own head, so the delta review follows. Commits that leave the own diff as it was are
// covered with no message; commits that cannot be told apart from the rest of the PR are not steered.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { addLogin } from "../src/access.ts";
import { writeSetting } from "../src/data/control/index.ts";
import { createToken } from "../src/dash/mcp/tokens.ts";
import { insertRun, insertTask, loadSteerRecord, loadTask, moveTask, noteRun } from "../src/data/task/index.ts";
import { unlease } from "../src/data/runners/calls-unlease.ts";
import { claimCall, enqueueCall, leaseHeartbeat, parseClaim, STEER_HELPER, submitCall, type Caller } from "../src/remote/calls.ts";
import { PROTOCOL_VERSION, STEER_TEXT_MAX, type TaskBundle } from "../src/remote/protocol.ts";
import { steerState } from "../src/remote/steer.ts";
import type { Task } from "../src/task/contract.ts";
import { NEW_COMMITS_PATH } from "../src/task/review/prompts.ts";
import { STEER_SENDER, steerKeptReviews, steerReview, steerReviewDeps, steerTracker, type SteerReviewDeps } from "../src/task/review/steer.ts";
import type { TurnReply, TurnRequest } from "../src/task/session.ts";
import type { InputFile } from "../src/task/workspace.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "review-steer-"));
const db = await connectDb(join(dir, "t.db"));
await writeSetting(db, "call_steering", "1");
after(async () => {
  await db.close();
  rmSync(dir, { recursive: true, force: true });
});

const A = "a".repeat(40), B = "b".repeat(40);
const item = { repo: "photocraft", number: 7 };
const now = new Date().toISOString();
await putRepos(db, { name: "photocraft", owner: "storytold", visibility: "public" });
await db.run(db.k.insertInto("items").values({ repo: "photocraft", number: 7, kind: "pr", state: "OPEN", title: "Export loses quality", body: "b", author: "alice", created_at: now, updated_at: now }));
await addLogin(db, "cli", "bob", "maintainer", null);
const caller: Caller = { tokenId: (await createToken(db, "bob", "helper", { kind: "runner" })).row.id, login: "bob", role: "maintainer" };

const bundle: Omit<TaskBundle, "callId"> = { promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", timeoutSeconds: 600, maxTurns: 10, stdin: "review it", system: null, mounts: [], mcpServers: [], keepSession: false, hints: { claude: { args: ["-p", "--model", "opus", "--output-format", "stream-json", "--verbose"] } } };
let claims = 0;
/** A call of the review, leased by a Task Runner (protocol 5: one that cannot steer); with `ws`, a sibling bound to that workspace. */
async function leased(o: { protocol?: number; ws?: number } = {}): Promise<{ id: number; secret: string }> {
  const id = await enqueueCall(db, { promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", askedModel: "opus", items: [item], level: 2, maxAttempts: 3, bundle });
  const body = { requestId: `review-steer-${String(++claims).padStart(4, "0")}`, protocol: o.protocol ?? PROTOCOL_VERSION, helperVersion: STEER_HELPER, harness: "claude", harnessVersion: "2.1", tiers: { top: "opus" }, steer: true };
  const l = (await claimCall(db, caller, parseClaim(body), async () => true)).lease!;
  assert.equal(l.id, id);
  if (o.ws !== undefined) await db.run(db.k.updateTable("remote_calls").set({ workspace_id: o.ws }).where("id", "=", id));
  return { id, secret: l.secret };
}
const end = async (secret: string) => { await submitCall(db, secret, { ok: true, text: "ok", model: "claude-opus-4", usage: { inputTokens: 1, outputTokens: 1 }, durationMs: 10 }); };

/** A running full review at A with its workspace and open run; `calls`: its pass (a sibling in the workspace) and its integrator (the run's call). */
async function review(o: { calls?: boolean; protocol?: number; scope?: "full" | "delta" } = {}) {
  const task = await insertTask(db, { item, kind: "review", scope: o.scope ?? "full", pushes: false, instruction: null, trigger: o.scope === "delta" ? { from: "c".repeat(40) } : {}, requestedBy: null, headAtStart: A }, now);
  assert.ok(await moveTask(db, task.id, ["queued"], { state: "running", at: now }));
  const ws = Number((await db.get(db.k.insertInto("workspaces").values({ repo: "photocraft", base_sha: A, env_id: "pods", state: "ready", state_at: now, created_at: now, updated_at: now }).returning("id")))!.id);
  const run = await insertRun(db, { taskId: task.id, try: 1, runner: { login: "bob", helper: null }, callId: null, workspaceId: String(ws), claimedAt: now });
  const calls = o.calls === false ? [] : [await leased({ ws }), await leased({ protocol: o.protocol })];
  if (calls[1]) await noteRun(db, run.id, { callId: String(calls[1].id) });
  return { task: (await loadTask(db, task.id))!, run, ws, calls };
}

const DELTA = "diff --git a/src/export.rs b/src/export.rs\n@@ -1,1 +1,1 @@\n-quality = 80\n+quality = 95\n";
function deps(delta: string | { unseparated: string } = DELTA) {
  const placed: { ws: string; files: InputFile[] }[] = [];
  const d: SteerReviewDeps = {
    ...steerReviewDeps, enabled: async () => true, log: () => {},
    delta: async (_db, _task, from, to) => (typeof delta === "string" ? { from, to, base: "main", delta } : { from, to, ...delta }),
    place: async (_db, ws, _task, files) => { placed.push({ ws: ws.id, files }); },
  };
  return { d, placed };
}

/** A session turn that only answers, for the tracker; `during` runs while its call is out. */
const inner = (prompts: string[], callId: string, during?: () => Promise<void>) => async (o: TurnRequest): Promise<TurnReply> => {
  prompts.push(o.prompt);
  await o.queued?.(callId);
  await during?.();
  return { callId, report: null, cost: 0 };
};
const turnOf = (task: Task, run: { id: number }, resume: string | null = null) => ({ db, task, run, prompt: "Review the pull request.", resume, readOnly: true }) as unknown as TurnRequest;

test("each live call of a kept review gets one message with the new commits; the review covers the new head once both took it", async () => {
  const r = await review();
  const { d, placed } = deps();
  await steerKeptReviews(db, item, [r.task.id], B, d);
  assert.deepEqual(placed, [{ ws: String(r.ws), files: [{ path: NEW_COMMITS_PATH, text: DELTA }] }], "the delta from the reviewed head to the new one is in the review's workspace");
  for (const c of r.calls) {
    const sent = await steerState(db, c.id);
    assert.equal(sent.length, 1, `call ${c.id} has one message`);
    assert.equal(sent[0]!.by, STEER_SENDER);
    assert.ok(sent[0]!.text.includes(NEW_COMMITS_PATH) && sent[0]!.text.includes(B.slice(0, 8)), "it names the new head and the file");
    assert.ok(sent[0]!.text.length < STEER_TEXT_MAX);
  }
  const tracker = steerTracker(db, r.task, r.run.id);
  assert.equal(await tracker.steeredTo(), null, "not yet delivered");
  for (const c of r.calls) await leaseHeartbeat(db, c.secret, { phase: "running", steerAck: 1 });
  assert.equal(await tracker.steeredTo(), B);

  // A turn asked after the steer carries the note; a follow-up of a steered call's session does not need it.
  const prompts: string[] = [];
  await tracker.wrap(inner(prompts, "900001"))(turnOf(r.task, r.run));
  await tracker.wrap(inner(prompts, "900002"))(turnOf(r.task, r.run, String(r.calls[1]!.id)));
  assert.ok(prompts[0]!.includes(NEW_COMMITS_PATH), "a fresh call gets the note");
  assert.equal(prompts[1], "Review the pull request.", "a follow-up of the steered session gets none");
  assert.equal(await tracker.steeredTo(), B);
  for (const c of r.calls) await end(c.secret);
});

test("a call on a Task Runner that cannot steer, or a message pending when its lease ends, leaves the review at its own head", async () => {
  const old = await review({ protocol: 5 });
  await steerReview(db, old.task.id, B, deps().d);
  const record = await loadSteerRecord(db, old.run.id);
  assert.deepEqual(record?.missed, [old.calls[1]!.id], "the older runner's call is missed");
  await leaseHeartbeat(db, old.calls[0]!.secret, { phase: "running", steerAck: 1 });
  assert.equal(await steerTracker(db, old.task, old.run.id).steeredTo(), null, "so the delta review runs");
  for (const c of old.calls) await end(c.secret);

  const late = await review();
  await steerReview(db, late.task.id, B, deps().d);
  await leaseHeartbeat(db, late.calls[0]!.secret, { phase: "running", steerAck: 1 });
  await end(late.calls[1]!.secret);
  assert.equal(await steerTracker(db, late.task, late.run.id).steeredTo(), null, "a lease that ended before its acknowledgement");
  await end(late.calls[0]!.secret);
});

test("commits that leave the own diff as it was are covered with no message; commits that cannot be told apart are not steered", async () => {
  const same = await review();
  const { d, placed } = deps("");
  await steerReview(db, same.task.id, B, d);
  assert.deepEqual(placed, []);
  for (const c of same.calls) assert.deepEqual(await steerState(db, c.id), []);
  assert.equal(await steerTracker(db, same.task, same.run.id).steeredTo(), B);
  for (const c of same.calls) await end(c.secret);

  const mixed = await review();
  assert.equal(await steerReview(db, mixed.task.id, B, deps({ unseparated: "the own diff at the new head could not be read" }).d), null);
  assert.equal(await loadSteerRecord(db, mixed.run.id), null);
  for (const c of mixed.calls) assert.deepEqual(await steerState(db, c.id), []);
  assert.equal(await steerTracker(db, mixed.task, mixed.run.id).steeredTo(), null);
  for (const c of mixed.calls) await end(c.secret);
});

test("with no live call, the review covers the new head only through a call that took the note; one queued while the steer was written does not", async () => {
  const idle = await review({ calls: false });
  await steerReview(db, idle.task.id, B, deps().d);
  const tracker = steerTracker(db, idle.task, idle.run.id);
  assert.equal(await tracker.steeredTo(), null, "no call has read the new commits");
  const prompts: string[] = [];
  await tracker.wrap(inner(prompts, "900003"))(turnOf(idle.task, idle.run));
  assert.ok(prompts[0]!.includes(NEW_COMMITS_PATH));
  assert.equal(await tracker.steeredTo(), B, "the integrator queued after the steer read them");
  assert.equal(await steerTracker(db, idle.task, idle.run.id).steeredTo(), B, "the executor of a run that parked and resumed knows it");

  const racing = await review({ calls: false, scope: "delta" });
  const raced = steerTracker(db, racing.task, racing.run.id);
  const seen: string[] = [];
  // The call's prompt was written before the steer record, and the steer listed the live calls before it was queued.
  await raced.wrap(inner(seen, "900004", async () => { await steerReview(db, racing.task.id, B, deps().d); }))(turnOf(racing.task, racing.run));
  assert.equal(seen[0], "Review the pull request.");
  assert.equal(await raced.steeredTo(), null, "a call that ran past the steer uninformed");
  assert.equal(await steerTracker(db, racing.task, racing.run.id).steeredTo(), null, "the executor of a run that parked and resumed knows it too");
  const note = await raced.wrap(inner(seen, "900005"))(turnOf(racing.task, racing.run));
  assert.ok(note && /verdict on whether the commits are accepted/.test(seen[1]!), "a delta review's note says its verdict covers them");
  assert.equal(await raced.steeredTo(), null, "a later informed call does not undo the miss");
});

test("a call run again on a later lease did not read the message its first lease took", async () => {
  const r = await review({ calls: false });
  const call = await leased({ ws: r.ws });
  await db.run(db.k.updateTable("task_runs").set({ call_id: String(call.id) }).where("id", "=", r.run.id));
  await steerReview(db, r.task.id, B, deps().d);
  await leaseHeartbeat(db, call.secret, { phase: "running", steerAck: 1 });
  const hash = (await db.get(db.k.selectFrom("remote_calls").select("lease_secret_hash").where("id", "=", call.id)))!.lease_secret_hash!;
  assert.equal(await steerTracker(db, r.task, r.run.id).steeredTo(), B, "delivered on the lease that ran it");
  // The lease ends and the call goes back to the queue: the next lease starts from the original bundle, with no note.
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(await unlease(db, { id: call.id, runId: null, hash }, "the runner gave it back", Date.now()));
  const body = { requestId: `review-steer-again-${call.id}`, protocol: PROTOCOL_VERSION, helperVersion: STEER_HELPER, harness: "claude", harnessVersion: "2.1", tiers: { top: "opus" }, steer: true };
  const again = (await claimCall(db, caller, parseClaim(body), async () => true)).lease;
  assert.ok(again && again.id === call.id, "the same call is leased again");
  await end(again.secret);
  assert.equal(await steerTracker(db, r.task, r.run.id).steeredTo(), null, "the reply came from a lease that was never told");
});

test("a follow-up that falls back to a fresh call, and a failed read of the record, do not count as covered", async () => {
  const r = await review();
  await steerReview(db, r.task.id, B, deps().d);
  for (const c of r.calls) await leaseHeartbeat(db, c.secret, { phase: "running", steerAck: 1 });
  const tracker = steerTracker(db, r.task, r.run.id);
  // A follow-up of a steered session carries no note in its prompt, but the fresh call it may fall back to does.
  const asked: TurnRequest[] = [];
  const seen = async (o: TurnRequest): Promise<TurnReply> => { asked.push(o); await o.queued?.("900010"); return { callId: "900010", report: null, cost: 0 }; };
  await tracker.wrap(seen)(turnOf(r.task, r.run, String(r.calls[1]!.id)));
  assert.equal(asked[0]!.prompt, "Review the pull request.");
  assert.ok(asked[0]!.fresh?.startsWith("Review the pull request.") && asked[0]!.fresh.includes(NEW_COMMITS_PATH), "the fallback call is told");
  assert.equal(await tracker.steeredTo(), B);

  // A call taken back after a restart, queued before the steer record, falls back too: the fresh call gets the note and counts.
  const idle = await review({ calls: false });
  await steerReview(db, idle.task.id, B, deps().d);
  const resumed = steerTracker(db, idle.task, idle.run.id);
  await resumed.wrap(seen)({ ...turnOf(idle.task, idle.run), adopt: "900009" });
  assert.ok(asked[1]!.freshNote?.includes(NEW_COMMITS_PATH), "the fallback call of a call taken back is told");
  assert.equal(await resumed.steeredTo(), B);

  // A record that cannot be read when a turn ends is not covered, though a read at the run's end works.
  let broken = false;
  const flaky = new Proxy(db, {
    get: (t, k) => {
      if (k === "get" && broken) return async () => { throw new Error("read failed"); };
      const v: unknown = Reflect.get(t, k);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  const unread = steerTracker(flaky, r.task, r.run.id);
  await unread.wrap(async (o) => { await o.queued?.("900011"); broken = true; return { callId: "900011", report: null, cost: 0 }; })(turnOf(r.task, r.run));
  broken = false;
  assert.equal(await unread.steeredTo(), null);
  for (const c of r.calls) await end(c.secret);
});

test("a call that has ended is not listed, and a parked workspace is not steered", async () => {
  const done = await review({ calls: false });
  const call = await leased({ ws: done.ws });
  await db.run(db.k.updateTable("task_runs").set({ call_id: String(call.id) }).where("id", "=", done.run.id));
  await end(call.secret);
  const { liveWorkOf } = await import("../src/task/stop.ts");
  assert.deepEqual((await liveWorkOf(db, done.task)).callIds, [], "the run's last call has finished");

  const parked = await review();
  await db.run(db.k.updateTable("workspaces").set({ state: "parked" }).where("id", "=", parked.ws));
  const { d, placed } = deps();
  assert.equal(await steerReview(db, parked.task.id, B, d), null);
  assert.deepEqual(placed, [], "nothing is placed in a parked workspace");
  assert.equal(await loadSteerRecord(db, parked.run.id), null);
  for (const c of parked.calls) { assert.deepEqual(await steerState(db, c.id), []); await end(c.secret); }
});
