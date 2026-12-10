// Task admission (src/runner/admission.ts) over a real model queue: under `inflight` queued task calls hold no room of the other
// steps' jobs, task jobs start by the in-flight limit with no room check, and a run whose call has waited too long for a Task
// Runner stops counting toward the limit; `jobs` keeps the room for new task jobs, and a resumed one starts without it.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createToken } from "../src/dash/mcp/tokens.ts";
import { enqueueCall } from "../src/remote/calls.ts";
import { parseStatus, storeStatus } from "../src/remote/helpers.ts";
import { setUserRepos } from "../src/remote/my-repos.ts";
import { roomState } from "../src/remote/room.ts";
import { jobCalls } from "../src/runner/runner.ts";
import { admission, admit, admitted, roomGated, STALL_MS, stalledTaskJobs, startRooms, taskCounts } from "../src/runner/admission.ts";
import { dropQueueCache } from "../src/data/runners/calls-shared.ts";
import { dropSnapshotCache, markHelperIdle } from "../src/data/runners/index.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";

mkdirSync(SCRATCH, { recursive: true });

test("task admission: task calls leave other jobs their room under inflight, stalled runs stop counting, jobs mode gates new task jobs only", async () => {
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "task-admission-")), "t.db"));
  await db.run(db.k.insertInto("access").values({ login: "olga", role: "operator" }));
  const token = (await createToken(db, "olga", "helper", { kind: "runner" })).row.id;
  // Two slots: one for calls, the other the fast lane, which is no room.
  await storeStatus(db, token, "olga", parseStatus({ slots: 2, busy: 0, readiness: "ready", harness: "claude", models: { top: "opus" }, reserve: { fiveHour: 0, weekly: 0 } }));
  await markHelperIdle(db, { tokenId: token, login: "olga", role: "operator" }, { now: Date.now(), tiers: ["top"] });
  await setUserRepos(db, "olga", ["deckcraft"]);
  const call = (n: number) => enqueueCall(db, { promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", askedModel: "opus", items: [{ repo: "deckcraft", number: n }], level: 0, maxAttempts: 1,
    bundle: { promptId: "review.opus", promptVersion: "1", tier: "top", effort: "medium", timeoutSeconds: 60, maxTurns: null, stdin: "x", system: null, mounts: [], mcpServers: [], keepSession: false, hints: {} } });
  // Two parked task runs (jobs 11 and 12) whose calls wait for olga's one slot; job 11's has waited past the stall time.
  const now = Date.now();
  for (const [job, n] of [[11, 1], [12, 2]] as const) {
    const id = await call(n);
    await db.run(db.k.updateTable("remote_calls").set({ step: "task", job_id: job, queued_since: job === 11 ? now - STALL_MS - 1000 : now }).where("id", "=", id));
  }
  dropQueueCache(db);
  dropSnapshotCache(db);
  const st = await roomState(db);
  const other = jobCalls("dupes-compare", "deckcraft", JSON.stringify({ repo: "deckcraft", limit: 1 }));

  const jobs = admission("jobs", 2, 10, 40, { inFlight: 0, all: 0 });
  assert.equal(startRooms(st, jobs).room(0, other), 0, "under jobs the queued task calls hold olga's slot");
  assert.ok(roomGated(jobs, true, false), "and new task jobs wait for room");
  assert.equal(roomGated(jobs, true, true), false, "a resumed task job is bound already and starts without room");
  assert.ok(roomGated(jobs, false, true), "other model jobs still need it");
  assert.equal(admit(jobs, jobs.activeCap, { task: true, resumed: true, serving: false }), "wait", "the process cap still holds a resumed task job");

  const live = [{ id: 11, step: "task", state: "waiting" as const, resumes: 1 }, { id: 12, step: "task", state: "waiting" as const, resumes: 1 }];
  const stalled = stalledTaskJobs(st.queue.all, now);
  assert.deepEqual([...stalled], [11], "the call that waited past the stall time marks its run stalled");
  const a = admission("inflight", 2, 10, 40, taskCounts(live, stalled));
  assert.ok(startRooms(st, a).room(0, other) > 0, "under inflight the task calls leave the other steps' jobs their room");
  assert.equal(roomGated(a, true, false), false, "task jobs start without room");
  assert.equal(roomGated(a, false, false), true, "other model jobs still need it");

  // Limit 2 with one run stalled: one new task starts, the next waits; a woken run starts past the limit.
  const task = { task: true, resumed: false, serving: false };
  assert.equal(admit(a, 0, task), "start");
  admitted(a, task);
  assert.equal(admit(a, 1, task), "wait", "the limit counts the runs not stalled");
  assert.equal(admit(a, 1, { ...task, resumed: true }), "start", "a woken run is in flight already");
  assert.equal(admit(a, 1, { task: false, resumed: false, serving: false }), "start", "other work is not held by the limit");
  // Stalled runs count toward the ceiling of CEILING_FACTOR × the limit.
  const b = admission("inflight", 2, 10, 40, { inFlight: 0, all: 4 });
  assert.equal(admit(b, 0, task), "wait", "all runs in flight stay within the ceiling");
  // The process cap: task jobs leave the other-work share, other jobs stop only at the ceiling.
  assert.equal(admit(a, a.activeCap, { ...task, resumed: true }), "wait");
  assert.equal(admit(a, a.activeCap, { task: false, resumed: false, serving: false }), "start");
  assert.equal(admit(a, a.processes, { task: false, resumed: false, serving: false }), "full");
});
