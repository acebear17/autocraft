// The infra failure and progress-stop counts of design 3.5, as triesAt and taskStops read them from the task tables.
import assert from "node:assert/strict";
import { test } from "node:test";
import { endRun, insertRun, insertTask, itemRunCost, markStop, moveTask, noteRun, runsOf, taskStops, triesAt } from "../src/data/task/index.ts";
import type { ItemKey } from "../src/item/contract.ts";
import { GIVEN_BACK, type PackagesMissingEnd, type RunEnd, type StoppedEnd } from "../src/task/contract.ts";
import { retryRule } from "../src/task/retry.ts";
import { connectDb } from "./helpers/raw-db.ts";

const T0 = "2026-11-29T10:00:00.000Z";
const at = (min: number) => new Date(Date.parse(T0) + min * 60_000).toISOString();
const item: ItemKey = { repo: "org/app", number: 3 };

test("a live task started at an older head keeps counting its infra failures since the last reset", async () => {
  const db = await connectDb(":memory:");
  const ask = await insertTask(db, { item, kind: "do", scope: "read-only", pushes: false, instruction: "why?", trigger: {}, requestedBy: null, headAtStart: "h1" }, at(0));
  const key = `do:${ask.id}` as const;
  const fail = async (min: number, layer: "pod" | "own" = "pod", requeue = true) => {
    await moveTask(db, ask.id, ["queued"], { state: "running", at: at(min) });
    const run = await insertRun(db, { taskId: ask.id, try: 1, runner: { login: "m", helper: null }, callId: null, workspaceId: null, claimedAt: at(min) });
    await endRun(db, run.id, layer === "own" ? { end: "fault", error: "no seed" } : { end: "infra", layer, error: "no pod" }, { at: at(min) });
    if (requeue) await moveTask(db, ask.id, ["running"], { state: "queued", at: at(min) });
  };
  await fail(1);
  await fail(2);
  // The author pushes twice: the head is h3 and the counts reset at minute 3. The failures before it no longer count.
  const since = at(3);
  assert.equal((await triesAt(db, item, "h3", since))[key]?.infra ?? 0, 0);
  await fail(4);
  await fail(5);
  const two = (await triesAt(db, item, "h3", since))[key]?.infra ?? 0;
  assert.ok(two > 0, "the infra failures after the reset are counted for a task from an older head");
  // AutoCraft's own fault is no layer's failure.
  await fail(6, "own");
  assert.equal((await triesAt(db, item, "h3", since))[key]?.infra, two);
  // An end the reducer is applying (the task still running) is not counted before it is applied.
  await fail(7, "pod", false);
  assert.equal((await triesAt(db, item, "h3", since))[key]?.infra, two);
  await moveTask(db, ask.id, ["running"], { state: "queued", at: at(7) });
  assert.ok(((await triesAt(db, item, "h3", since))[key]?.infra ?? 0) > two);
});

test("a progress stop stays pending across an infra end; the stop after one that went on is a work try that keeps an earlier own fault asking", async () => {
  const db = await connectDb(":memory:");
  const task = await insertTask(db, { item, kind: "do", scope: "read-only", pushes: false, instruction: "check it", trigger: {}, requestedBy: null, headAtStart: "h1" }, at(0));
  let tries = 0;
  const run = async (min: number, n: number, end: RunEnd, o: { counts?: boolean; wentOnFrom?: number } = {}) => {
    await moveTask(db, task.id, ["queued"], { state: "running", at: at(min) });
    const r = await insertRun(db, { taskId: task.id, try: n, runner: { login: "m", helper: null }, callId: null, workspaceId: "w1", claimedAt: at(min) });
    if (o.wentOnFrom !== undefined) await markStop(db, o.wentOnFrom, true);
    await endRun(db, r.id, end, { at: at(min) });
    if (o.counts) tries += 1;
    await moveTask(db, task.id, ["running"], { state: "queued", at: at(min), tries });
    return r.id;
  };
  const stop: RunEnd = { end: "stopped", limit: "idle", error: "no progress", note: "" };
  await run(1, 1, { end: "outcome", outcome: "failed", why: "the harness failed", own: true }, { counts: true });
  const first = await run(2, 2, stop);
  assert.equal((await taskStops(db, task.id)).pending?.id, first);
  await run(3, 2, { end: "infra", layer: "pod", error: "pod lost" }, { wentOnFrom: first });
  assert.deepEqual(await taskStops(db, task.id).then((s) => [s.pending?.id, s.wentOn]), [first, 1], "the run after the backoff still goes on from the stop");
  await run(4, 2, stop, { wentOnFrom: first, counts: true });
  assert.equal((await taskStops(db, task.id)).pending, null, "a stop after one that went on does not go on");
  // New code released the own faults after all of this; the newest try was the counted stop, so the own fault stays counted.
  assert.equal((await triesAt(db, item, "h1", null, at(10)))[`do:${task.id}`]?.work, 2);
});

test("a stop that went on and whose workspace a later run found gone counts as dropped, and the task's next stop goes on", async () => {
  const db = await connectDb(":memory:");
  const task = await insertTask(db, { item, kind: "do", scope: "read-only", pushes: false, instruction: "check it", trigger: {}, requestedBy: null, headAtStart: "h1" }, at(0));
  const key = `do:${task.id}` as const;
  const begin = async (min: number) => {
    await moveTask(db, task.id, ["queued"], { state: "running", at: at(min) });
    return (await insertRun(db, { taskId: task.id, try: 1, runner: { login: "m", helper: null }, callId: null, workspaceId: "w1", claimedAt: at(min) })).id;
  };
  const finish = async (id: number, min: number, end: RunEnd) => {
    await endRun(db, id, end, { at: at(min) });
    await moveTask(db, task.id, ["running"], { state: "queued", at: at(min) });
  };
  const stop: StoppedEnd = { end: "stopped", limit: "idle", error: "no progress", note: "" };
  const infra: RunEnd = { end: "infra", layer: "pod", error: "pod lost" };
  await finish(await begin(1), 1, infra);
  const first = await begin(2);
  await finish(first, 2, stop);
  // The run after the stop goes on from it and ends on infra.
  const lost = await begin(3);
  await markStop(db, first, true);
  await finish(lost, 3, infra);
  // The run after the backoff finds the stop's workspace gone and starts at the seed.
  const next = await begin(4);
  await markStop(db, first, false);
  assert.deepEqual(await taskStops(db, task.id).then((s) => [s.pending, s.wentOn]), [null, 0], "the stop is no longer pending and did not go on");
  const dropped = (await runsOf(db, task.id)).find((r) => r.id === first)?.end;
  assert.ok(dropped?.end === "stopped" && dropped.wentOn === false, "the stop reads as dropped");
  const before = (await triesAt(db, item, "h1", null))[key]!;
  assert.equal(before.infraBound, 1, "the bound still starts after the stop a run had gone on from");
  await endRun(db, next, stop, { at: at(4) });
  const decision = retryRule(before, stop, at(4), (await taskStops(db, task.id, next)).wentOn, task.id);
  assert.equal(decision.type, "continue", "the task's next stop goes on");
  await moveTask(db, task.id, ["running"], { state: "queued", at: at(4) });
  assert.equal((await taskStops(db, task.id)).pending?.id, next);
  assert.equal((await triesAt(db, item, "h1", null))[key]?.work, 0, "no failed work try");
});

test("a turn that reported no cost is counted apart from the reported costs, for the run and the item", async () => {
  const db = await connectDb(":memory:");
  const task = await insertTask(db, { item, kind: "do", scope: "read-only", pushes: false, instruction: "check it", trigger: {}, requestedBy: null, headAtStart: "h1" }, at(0));
  await moveTask(db, task.id, ["queued"], { state: "running", at: at(1) });
  const r = await insertRun(db, { taskId: task.id, try: 1, runner: { login: "m", helper: null }, callId: null, workspaceId: "w1", claimedAt: at(1) });
  await noteRun(db, r.id, { addTurns: 1, addCost: 0.5 });
  await noteRun(db, r.id, { addTurns: 1, addCost: 0, addCostUnreported: 1 });
  const [run] = await runsOf(db, task.id);
  assert.deepEqual([run?.cost, run?.costUnreported], [0.5, 1]);
  assert.deepEqual(await itemRunCost(db, item), { cost: 0.5, costUnreported: 1 });
});

test("a call given back after an infra failure leaves that failure the newest end the infra hold reads", async () => {
  const db = await connectDb(":memory:");
  const task = await insertTask(db, { item, kind: "do", scope: "read-only", pushes: false, instruction: "check it", trigger: {}, requestedBy: null, headAtStart: "h1" }, at(0));
  const key = `do:${task.id}` as const;
  const run = async (min: number, end: RunEnd) => {
    await moveTask(db, task.id, ["queued"], { state: "running", at: at(min) });
    const r = await insertRun(db, { taskId: task.id, try: 1, runner: { login: "m", helper: null }, callId: null, workspaceId: null, claimedAt: at(min) });
    await endRun(db, r.id, end, { at: at(min) });
    await moveTask(db, task.id, ["running"], { state: "queued", at: at(min) });
  };
  await run(1, { end: "infra", layer: "pod", error: "pod lost" });
  const failed = (await triesAt(db, item, "h1", null))[key];
  await run(2, { end: "infra", layer: "runner", error: `${GIVEN_BACK} the Task Runner can no longer take it (login-refresh)` });
  const after = (await triesAt(db, item, "h1", null))[key];
  assert.deepEqual([after?.lastLayer, after?.lastEndedAt, after?.infra], [failed?.lastLayer, failed?.lastEndedAt, failed?.infra]);
});

test("runs whose task was cancelled while they ran count toward no infra failure, also old runner-layer ends of such a stop", async () => {
  const db = await connectDb(":memory:");
  const task = await insertTask(db, { item, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: "h1" }, at(0));
  const run = async (min: number, end: RunEnd) => {
    await moveTask(db, task.id, ["queued"], { state: "running", at: at(min) });
    const r = await insertRun(db, { taskId: task.id, try: 1, runner: { login: "m", helper: null }, callId: null, workspaceId: null, claimedAt: at(min) });
    await endRun(db, r.id, end, { at: at(min) });
    await moveTask(db, task.id, ["running"], { state: "queued", at: at(min) });
  };
  await run(1, { end: "infra", layer: "pod", error: "pod lost" });
  const failed = (await triesAt(db, item, "h1", null)).review;
  await run(2, { end: "cancelled", error: `the job was stopped: task ${task.id} is cancelled` });
  await run(3, { end: "infra", layer: "runner", error: `the job was stopped: task ${task.id} is cancelled` });
  await run(4, { end: "infra", layer: "runner", error: `the job was stopped: task ${task.id} is gone` });
  const after = (await triesAt(db, item, "h1", null)).review;
  assert.deepEqual([after?.infra, after?.infraBound, after?.sameInfra, after?.lastLayer, after?.lastEndedAt],
    [failed?.infra, failed?.infraBound, failed?.sameInfra, failed?.lastLayer, failed?.lastEndedAt]);
  // A stop of the job itself still counts.
  await run(5, { end: "infra", layer: "runner", error: "the job was stopped: the pipeline was switched off" });
  const off = (await triesAt(db, item, "h1", null)).review;
  assert.ok((off?.infra ?? 0) > (after?.infra ?? 0) && (off?.infraBound ?? 0) > (after?.infraBound ?? 0));
  assert.equal(off?.lastLayer, "runner");
});

test("ends on packages a toolchain image lacks hold the task every time, count toward no infra failure, and name the newest image", async () => {
  const db = await connectDb(":memory:");
  const task = await insertTask(db, { item, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: "h1" }, at(0));
  const run = async (min: number, end: RunEnd) => {
    await moveTask(db, task.id, ["queued"], { state: "running", at: at(min) });
    const r = await insertRun(db, { taskId: task.id, try: 1, runner: { login: "m", helper: null }, callId: null, workspaceId: null, claimedAt: at(min) });
    await endRun(db, r.id, end, { at: at(min) });
    await moveTask(db, task.id, ["running"], { state: "queued", at: at(min) });
  };
  const lacks = (image: string): PackagesMissingEnd => ({ end: "packages-missing", toolchain: "rust-stable", image, packages: ["ffmpeg"], error: `lint task 7: the lint task failed before any step ran: packages missing: toolchain rust-stable, image ${image}, packages ffmpeg; build pods cannot install packages` });
  await run(1, { end: "infra", layer: "pod", error: "pod lost" });
  const failed = (await triesAt(db, item, "h1", null)).review!;
  // More ends in a row than the infra bound allows: each is a hold, never a backoff, an infra wait or an infra-repeats question.
  for (let n = 0; n < 8; n++) {
    const before = (await triesAt(db, item, "h1", null)).review!;
    assert.deepEqual(retryRule(before, lacks(`rust:${n}`), at(10 + n), 0, task.id), { type: "hold" });
    await run(10 + n, lacks(`rust:${n}`));
  }
  const held = (await triesAt(db, item, "h1", null)).review!;
  assert.deepEqual([held.infra, held.infraBound, held.sameInfra, held.work], [failed.infra, failed.infraBound, failed.sameInfra, failed.work]);
  assert.deepEqual(held.lastPackages, { toolchain: "rust-stable", image: "rust:7", packages: ["ffmpeg"] });
  assert.equal(held.lastLayer, undefined, "no infra hold reads it");
  // Any later end clears it.
  await run(30, { end: "infra", layer: "pod", error: "pod lost" });
  assert.equal((await triesAt(db, item, "h1", null)).review?.lastPackages, undefined);
});
