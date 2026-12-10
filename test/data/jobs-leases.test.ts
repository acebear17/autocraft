import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { claimJob, claimReady, clearLeases, dispatchJobs, expiredHolds, loadHeldLeaseKeys, loadJobs, markResumed, releaseJobHold, markEnded, parkJob, releaseLeases, renewJobHolds, serverNowIso, takeLeases, takenFrom, type ClaimRules, type ReadyJob } from "../../src/data/jobs/index.ts";
import { openRun } from "../../src/data/inference/index.ts";
import { queryDb } from "../../src/db/query-db.ts";
import type { Db } from "../../src/db/index.ts";
import { takeBackExpired } from "../../src/runner/lifecycle.ts";
import { MAX_RESUMES } from "../../src/runner/resuming.ts";
import { expectFlat } from "../helpers/query-count.ts";
import { both, flat, seedJobs } from "./jobs-fixture.ts";

both("takeLeases takes free keys, keys of the same job and keys of jobs that are not running, and leaves a running job's keys", async (db) => {
  const [a, b, ended] = await seedJobs(db, [{ state: "running" }, { state: "running" }, { state: "done" }]);
  assert.deepEqual([...await takeLeases(db, ["k1", "k2", "k2"], { id: ended!, step: "review" })].sort(), ["k1", "k2"]);
  assert.deepEqual([...await takeLeases(db, ["k1", "k3"], { id: a!, step: "review" })].sort(), ["k1", "k3"], "a key of an ended job is free");
  assert.deepEqual([...await takeLeases(db, ["k1", "k3", "k4"], { id: b!, step: "verify" })], ["k4"], "keys of a running job are not taken");
  assert.deepEqual([...await takeLeases(db, ["k1"], { id: a!, step: "review" })], ["k1"], "the holder takes its own key again");
  assert.deepEqual([...await loadHeldLeaseKeys(db)].sort(), ["k1", "k3", "k4"]);
  assert.equal(await releaseLeases(db, { keys: ["k1"], jobId: b! }), 0, "only the holder releases a key");
  assert.equal(await releaseLeases(db, { keys: ["k1"], jobId: a! }), 1);
  assert.equal(await releaseLeases(db, { jobIds: [b!] }), 1);
  assert.equal(await clearLeases(db), 2);
  return null;
});

test("taking leases is one statement for 2 or 12 keys", async () => {
  await expectFlat(flat(async (db, size) => {
    const [id] = await seedJobs(db, [{ state: "running" }]);
    return async () => { assert.equal((await takeLeases(db, Array.from({ length: size }, (_, i) => `k${i}`), { id: id!, step: "review" })).size, size); };
  }), 2, 12);
});

both("a claim takes the job's lease under a new claim number; once another process claims the job, the old holder's renewal finds it lost", async (db) => {
  const [id] = await seedJobs(db, [{ step: "review", repo: "app" }]);
  const rules = { step: "review", repo: "app", number: null, cap: null, mutexSteps: [], logPath: "/tmp/x.log" };
  const first = await claimJob(db, { ...rules, id: id!, holder: "pod-a:1" });
  assert.notEqual(first, null);
  const held = (await loadJobs(db, [id!])).get(id!)!;
  assert.equal(held.held_by, "pod-a:1");
  assert.ok(held.held_until! > await serverNowIso(db), "the claim's lease runs ahead of the server's clock");
  const q = queryDb(db);
  const past = new Date(Date.now() - 1000).toISOString();
  await q.run(q.k.updateTable("jobs").set({ held_until: past }).where("id", "=", id!));
  assert.deepEqual(await renewJobHolds(db, "pod-a:1", [{ id: id!, epoch: first! }]), [], "the holder renews its own lease");
  const renewed = (await loadJobs(db, [id!])).get(id!)!.held_until!;
  assert.ok(renewed > past && renewed > await serverNowIso(db), "the renewal moved the lease's end later, ahead of the server's clock");
  assert.deepEqual((await renewJobHolds(db, "pod-b:1", [{ id: id!, epoch: first! }])).map((r) => r.id), [id], "another process renews nothing");
  // The holder gives the job up at its stop; another process claims it.
  assert.equal((await markResumed(db, [{ id: id!, kind: "handover" }])).length, 1);
  const handed = (await loadJobs(db, [id!])).get(id!)!;
  assert.deepEqual([handed.state, handed.held_by, handed.held_until, Number(handed.crash_resumes)], ["queued", null, null, 0], "a handover gives the lease up and is no crash");
  const second = await claimJob(db, { ...rules, id: id!, holder: "pod-b:1" });
  assert.ok(second !== null && second > first!, "the next claim raises the claim number");
  const lost = await renewJobHolds(db, "pod-a:1", [{ id: id!, epoch: first! }]);
  assert.deepEqual(lost.map((r) => r.id), [id], "the first holder's lease is lost");
  assert.ok(takenFrom("pod-a:1", { id: id!, epoch: first! }, lost[0]!), "it is taken by the later claim");
  assert.equal(await releaseJobHold(db, "pod-a:1", { id: id!, epoch: first! }), false, "nor can it give the lease up");
  assert.deepEqual(await renewJobHolds(db, "pod-b:1", [{ id: id!, epoch: second! }]), []);
  assert.equal(await releaseJobHold(db, "pod-b:1", { id: id!, epoch: second! }), true);
  return null;
});

both("an unrenewed lease comes back with its row: a job that parked itself is not taken, one another process ended, resumed or claimed is", async (db) => {
  const q = queryDb(db);
  const repos = ["a", "b", "c", "d", "e"];
  const ids = await seedJobs(db, repos.map((repo) => ({ repo })));
  const rules = (i: number) => ({ step: "review", repo: repos[i]!, number: null, cap: null, mutexSteps: [], logPath: "/tmp/x.log" });
  const holds: { id: number; epoch: number }[] = [];
  for (const [i, id] of ids.entries()) holds.push({ id: id!, epoch: (await claimJob(db, { ...rules(i), id: id!, holder: "pod-a:1" }))! });
  assert.ok(holds.every((h) => h.epoch !== null), "every job is claimed");
  const [waiting, queued, ended, resumed, claimed] = holds;
  const wait = { calls: [], workspaces: [], tasks: [], builds: [] };
  assert.equal(await parkJob(db, waiting!.id, { wakeAt: Date.now() + 60_000, keys: [], wait, look: async () => ({ ready: false, keys: [], calls: [] }) }), "waiting");
  // A park whose wait had already ended: queued at once, as parkJob writes it.
  await q.run(q.k.updateTable("jobs").set((eb) => ({ state: "queued", waits: eb("waits", "+", 1), resumes: eb("resumes", "+", 1), pid: null, held_by: null, held_until: null })).where("id", "=", queued!.id));
  assert.deepEqual(await markEnded(db, [{ id: ended!.id, state: "failed", error: "taken back", clearProgress: false }]), [ended!.id]);
  assert.equal((await markResumed(db, [{ id: resumed!.id, kind: "crash" }])).length, 1);
  assert.equal((await markResumed(db, [{ id: claimed!.id, kind: "handover" }])).length, 1);
  assert.notEqual(await claimJob(db, { ...rules(4), id: claimed!.id, holder: "pod-b:1" }), null);
  const rows = new Map((await renewJobHolds(db, "pod-a:1", holds)).map((r) => [r.id, r]));
  assert.deepEqual([...rows.keys()].sort((a, b) => a - b), [...ids].sort((a, b) => a! - b!), "no lease is renewed");
  assert.deepEqual([waiting, queued, ended, resumed, claimed].map((h) => rows.get(h!.id)!.state), ["waiting", "queued", "failed", "queued", "running"]);
  assert.equal(rows.get(claimed!.id)!.held_by, "pod-b:1");
  const taken = (h: { id: number; epoch: number }) => takenFrom("pod-a:1", h, rows.get(h.id)!);
  assert.equal(taken(waiting!), false, "a job that parked itself waits; its process exits");
  assert.equal(taken(queued!), false, "nor when its wait had ended as it parked");
  assert.equal(taken(ended!), true, "another process ended it");
  assert.equal(taken(resumed!), true, "another process resumed it");
  assert.equal(taken(claimed!), true, "another process claimed it");
  assert.equal(takenFrom("pod-a:1", { id: 0, epoch: 1 }, { id: 0, state: "running", held_by: "pod-b:1", hold_epoch: 1, started_at: "2026-01-01T00:00:00.000Z" }), true, "a running row of another holder is taken");
  assert.equal(takenFrom("pod-a:1", { id: 0, epoch: 1 }, { id: 0, state: null, held_by: null, hold_epoch: null, started_at: null }), false, "a row that is gone is not");
  return [...rows.values()].map((r) => [r.state, r.held_by]);
});

for (const renew of [true, false]) {
  test(`renewing job leases is flat for 2 or 12 holds, ${renew ? "all renewed" : "none renewed"}`, async () => {
    await expectFlat(flat(async (db, size) => {
      const ids = await seedJobs(db, Array.from({ length: size }, (_, i) => ({ repo: `r${i}` })));
      const holds: { id: number; epoch: number }[] = [];
      for (const [i, id] of ids.entries()) holds.push({ id: id!, epoch: (await claimJob(db, { step: "review", repo: `r${i}`, number: null, cap: null, mutexSteps: [], logPath: "/tmp/x.log", id: id!, holder: "pod-a:1" }))! });
      assert.ok(holds.every((h) => h.epoch !== null), "every job is claimed");
      return async () => { assert.equal((await renewJobHolds(db, renew ? "pod-a:1" : "pod-b:1", holds)).length, renew ? 0 : size); };
    }), 2, 12);
  });
}

both("expiredHolds finds running jobs whose lease ran out, not one still held or one with no lease", async (db) => {
  // The third, a command-line run, has no lease.
  const [expired, live, , parked] = await seedJobs(db, [{ state: "running" }, { state: "running" }, { state: "running", requested_by: "cli" }, { state: "waiting" }]);
  const q = queryDb(db);
  const past = new Date(Date.now() - 1000).toISOString(), later = new Date(Date.now() + 60_000).toISOString();
  await q.run(q.k.updateTable("jobs").set({ held_by: "pod-a:1", held_until: past }).where("id", "in", [expired!, parked!]));
  await q.run(q.k.updateTable("jobs").set({ held_by: "pod-a:1", held_until: later }).where("id", "=", live!));
  assert.deepEqual((await expiredHolds(db)).map((r) => r.id), [expired]);
  return null;
});

for (const c of ["claimed again", "claimed again at the crash limit", "renewed by its holder"] as const) {
  both(`a take-back of a lease read run out leaves a job that was ${c} since the read, with its work lease, call and agent run`, async (db) => {
    const q = queryDb(db);
    const [id] = await seedJobs(db, [{ step: "review", repo: "app" }]);
    const rules = { step: "review", repo: "app", number: null, cap: null, mutexSteps: [], logPath: "/tmp/x.log" };
    const first = (await claimJob(db, { ...rules, id: id!, holder: "pod-a:1" }))!;
    const runOut = () => q.run(q.k.updateTable("jobs").set({ held_until: new Date(Date.now() - 1000).toISOString() }).where("id", "=", id!));
    await runOut();
    // What one process read; the take-back it writes later is stale.
    const stale = await expiredHolds(db);
    assert.deepEqual(stale.map((r) => [r.id, r.held_by, r.hold_epoch]), [[id, "pod-a:1", first]]);
    const quiet = { skip: () => false, stop: () => {}, log: () => {} };
    let holder = "pod-a:1";
    if (c === "renewed by its holder") {
      assert.deepEqual(await renewJobHolds(db, "pod-a:1", [{ id: id!, epoch: first }]), [], "the holder renews its lease before the take-back");
    } else {
      // Another process takes the job back and claims it again first.
      assert.deepEqual(await takeBackExpired(db, await expiredHolds(db), quiet), [id]);
      assert.ok((await claimJob(db, { ...rules, id: id!, holder: "pod-b:1" }))! > first);
      holder = "pod-b:1";
      if (c === "claimed again at the crash limit") await q.run(q.k.updateTable("jobs").set({ crash_resumes: MAX_RESUMES }).where("id", "=", id!));
    }
    await takeLeases(db, [`held:${id}`], { id: id!, step: "review" });
    await q.run(q.k.insertInto("remote_calls").values({ job_id: id!, step: "review", stage: 1, prompt_id: "review.item", prompt_version: "v", tier: "top", effort: "high", asked_model: "opus", bundle: "{}", state: "queued", items: "[]", repo: "app", since: 1, seen_at: 1, queued_since: 1, max_attempts: 2, timeout_ms: 1_200_000 }));
    const run = await openRun(db, { jobId: id!, stage: 1, step: "review", promptId: "review.item", promptVersion: "v1", provider: "claude", model: "opus", items: [], prompt: "hello" }, (s) => s);
    const look = async (d: Db) => {
      const job = (await loadJobs(d, [id!])).get(id!)!;
      const call = (await q.get(q.k.selectFrom("remote_calls").select("state").where("job_id", "=", id!)))!;
      const agent = (await q.get(q.k.selectFrom("agent_runs").select("state").where("id", "=", run)))!;
      const leases = (await q.all(q.k.selectFrom("work_leases").select("key").where("job_id", "=", id!))).length;
      return { state: job.state, held_by: job.held_by, hold_epoch: Number(job.hold_epoch), crash_resumes: Number(job.crash_resumes), error: job.error, call: call.state, agent: agent.state, leases };
    };
    const before = await look(db);
    assert.deepEqual([before.state, before.held_by], ["running", holder]);
    const stops: number[] = [], lines: string[] = [];
    assert.deepEqual(await takeBackExpired(db, stale, { skip: () => false, stop: (r) => stops.push(r.id), log: (l) => lines.push(l) }), [], "the stale take-back takes nothing");
    assert.deepEqual([stops, lines], [[], []], "it stops no process and logs nothing");
    assert.deepEqual(await look(db), before, "the job runs on under its holder, with its crash resumes, work lease, call and agent run");
    return { ...before, hold_epoch: before.hold_epoch - first };
  });
}

/** Runs `fn` with this process's clock (Date) `skewMs` off the real time; the database's clock stays right. */
async function withSkewedClock<T>(skewMs: number, fn: () => Promise<T>): Promise<T> {
  mock.timers.enable({ apis: ["Date"], now: Date.now() + skewMs });
  try {
    return await fn();
  } finally {
    mock.timers.reset();
  }
}

both("job leases are written and judged on the server's clock: a process whose clock runs fast or slow agrees on a live lease", async (db) => {
  const [fastRead, slowClaim] = await seedJobs(db, [{ step: "review", repo: "app" }, { step: "review", repo: "lib" }]);
  const rules = (repo: string) => ({ step: "review", repo, number: null, cap: null, mutexSteps: [], logPath: "/tmp/x.log" });
  assert.notEqual(await claimJob(db, { ...rules("app"), id: fastRead!, holder: "pod-a:1" }), null);
  // A claim made by a process whose clock runs 5 minutes slow still takes a lease that has not already run out.
  assert.notEqual(await withSkewedClock(-300_000, () => claimJob(db, { ...rules("lib"), id: slowClaim!, holder: "pod-b:1" })), null);
  assert.ok((await loadJobs(db, [slowClaim!])).get(slowClaim!)!.held_until! > await serverNowIso(db), "the slow process's lease runs ahead of the server's clock");
  // A process whose clock runs 5 minutes fast finds neither lease run out.
  assert.deepEqual(await withSkewedClock(300_000, () => expiredHolds(db)), []);
  return null;
});

both("dispatchJobs wakes the workers for a newly dispatched job, not for a new rank alone", async (db) => {
  const ids = await seedJobs(db, [{ step: "review", repo: "app" }]);
  const notify = mock.method(db, "notify");
  try {
    await dispatchJobs(db, [{ id: ids[0]!, rank: 1 }]);
    const woken = notify.mock.callCount();
    assert.ok(woken > 0, "a dispatch wakes");
    assert.equal(await dispatchJobs(db, [{ id: ids[0]!, rank: 2 }]), 1);
    assert.equal(notify.mock.callCount(), woken, "a new rank alone does not");
  } finally {
    notify.mock.restore();
  }
  return null;
});

both("claimReady: two holders claim disjoint jobs, at once too, and a job whose work another claim took stays queued", async (db) => {
  const ids = await seedJobs(db, [
    { step: "review", repo: "app" }, { step: "review", repo: "app" }, { step: "review", repo: "lib" }, { step: "review", repo: "web" }, { step: "sync", repo: null }, { step: "review", repo: "doc" },
  ]);
  const rules = (j: ReadyJob): ClaimRules | null => ({ step: j.step, repo: j.repo, number: null, cap: null, mutexSteps: [], logPath: `/tmp/job-${j.id}.log` });
  await dispatchJobs(db, ids.map((id, i) => ({ id, rank: i + 1 })));
  const [a, b] = await Promise.all([claimReady(db, { holder: "pod-a:1", limit: 3, rules }), claimReady(db, { holder: "pod-b:1", limit: 3, rules })]);
  const claimed = [...a, ...b].map((j) => j.id);
  assert.equal(new Set(claimed).size, claimed.length, "no job is claimed twice");
  const rows = await loadJobs(db, ids);
  for (const j of a) assert.equal(rows.get(j.id)!.held_by, "pod-a:1");
  for (const j of b) assert.equal(rows.get(j.id)!.held_by, "pod-b:1");
  // The two reviews of `app` are the same work: one runs, the other stays queued.
  assert.equal([ids[0], ids[1]].filter((id) => rows.get(id!)!.state === "running").length, 1);
  assert.equal(claimed.length, ids.length - 1);
  assert.deepEqual(await claimReady(db, { holder: "pod-c:1", limit: 3, rules: () => null }), [], "a holder that runs none of the steps claims nothing");
  return claimed.length;
});

both("claimReady reads past full pages of blocked or unclaimable queued rows", async (db) => {
  // For limit 1 a page is 4 rows: 8 reviews of `app` blocked by the running one fill two pages, 4 rows rules leave queued a third.
  const ids = await seedJobs(db, [
    { step: "review", repo: "app", state: "running" },
    ...Array.from({ length: 8 }, () => ({ step: "review", repo: "app" })),
    ...Array.from({ length: 4 }, (_, i) => ({ step: "other", repo: `o${i}` })),
    { step: "review", repo: "lib" }, { step: "review", repo: "web" },
  ]);
  const lib = ids.length - 2, web = ids.length - 1;
  await dispatchJobs(db, ids.map((id, i) => ({ id, rank: i + 1 })));
  const rules = (j: ReadyJob): ClaimRules | null => (j.step === "other" ? null : { step: j.step, repo: j.repo, number: null, cap: null, mutexSteps: [], logPath: `/tmp/job-${j.id}.log` });
  const at = (jobs: { id: number }[]): number[] => jobs.map((j) => ids.indexOf(j.id));
  const first = at(await claimReady(db, { holder: "pod-a:1", limit: 1, rules }));
  assert.deepEqual(first, [lib], "the claimable job behind the blocked and unclaimable rows is claimed");
  const rows = await loadJobs(db, ids);
  assert.deepEqual(ids.slice(1).map((id) => rows.get(id)!.state), ids.slice(1).map((_, i) => (i + 1 === lib ? "running" : "queued")), "the rest stays queued");
  const second = at(await claimReady(db, { holder: "pod-a:1", limit: 1, rules }));
  assert.deepEqual(second, [web]);
  return [first, second];
});

both("claimReady claims only dispatched jobs, in their dispatch order; a claimed job keeps its dispatch, and a resume queues it claimable again", async (db) => {
  const ids = await seedJobs(db, ["a", "b", "c", "d"].map((repo) => ({ step: "review", repo })));
  const rules = (j: ReadyJob): ClaimRules | null => ({ step: j.step, repo: j.repo, number: null, cap: null, mutexSteps: [], logPath: `/tmp/job-${j.id}.log` });
  assert.deepEqual(await claimReady(db, { holder: "pod-a:1", limit: 4, rules }), [], "nothing is claimed before the runner dispatches");
  // The runner dispatches the last two, the later one first, and leaves the first two queued.
  assert.equal(await dispatchJobs(db, [{ id: ids[3]!, rank: 1 }, { id: ids[2]!, rank: 2 }]), 2);
  const first = await claimReady(db, { holder: "pod-a:1", limit: 1, rules });
  assert.deepEqual(first.map((j) => j.id), [ids[3]], "the dispatch order, not the id order");
  assert.deepEqual((await claimReady(db, { holder: "pod-a:1", limit: 4, rules })).map((j) => j.id), [ids[2]], "an undispatched job is never claimed");
  const rows = await loadJobs(db, ids);
  assert.deepEqual(ids.map((id) => rows.get(id)!.state), ["queued", "queued", "running", "running"]);
  assert.equal(rows.get(ids[0]!)!.dispatched_at, null);
  assert.notEqual(rows.get(ids[3]!)!.dispatched_at, null, "a claimed job keeps its dispatch");
  assert.equal((await markResumed(db, [{ id: ids[3]!, kind: "crash" }]))[0]!.dispatched_at !== null, true);
  assert.deepEqual((await claimReady(db, { holder: "pod-b:1", limit: 4, rules })).map((j) => j.id), [ids[3]], "a resumed dispatched job is claimed with no new dispatch");
  return null;
});
