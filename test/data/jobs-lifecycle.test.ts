import { test } from "node:test";
import assert from "node:assert/strict";
import { queryDb } from "../../src/db/query-db.ts";
import {
  addJobItems, flushJobItems, loadJobItems, loadJobs, markCancelQueued, markCancelRequested, markDeadlineStops, markEnded, markResumed, noteJobItem, openJobPulse, OTHER_SITE, parseDbSites, pulseJob, recordResult, TOP_SITES,
} from "../../src/data/jobs/index.ts";
import { both, seedJobs } from "./jobs-fixture.ts";

both("markResumed requeues running jobs that may resume and reports only those", async (db) => {
  const [ok, cancelled, cli, deadline, tooMany, crashMax] = await seedJobs(db, [
    { state: "running" }, { state: "running" }, { state: "running", requested_by: "cli" }, { state: "running", error: "stopped: ran past 30 min" }, { state: "running", resumes: 12 }, { state: "running" },
  ]);
  const q = queryDb(db);
  await q.run(q.k.updateTable("jobs").set({ cancel_requested_at: "2026-01-01T00:00:00.000Z" }).where("id", "=", cancelled!));
  await q.run(q.k.updateTable("jobs").set({ crash_resumes: 2 }).where("id", "=", crashMax!));
  const got = await markResumed(db, [{ id: ok!, kind: "crash" }, { id: cancelled!, kind: "graceful" }, { id: cli!, kind: "graceful" }, { id: deadline!, kind: "graceful" }, { id: tooMany!, kind: "graceful" }, { id: crashMax!, kind: "crash" }]);
  assert.deepEqual(got.map((r) => [r.id, r.resumes, r.crash_resumes]), [[ok, 1, 1]]);
  const rows = await loadJobs(db, [ok!, cancelled!]);
  assert.equal(rows.get(ok!)!.state, "queued");
  assert.equal(rows.get(cancelled!)!.state, "running");
  return got.length;
});

both("markEnded ends only running jobs, each with its own state and error, and clears progress where asked", async (db) => {
  const [a, b, c] = await seedJobs(db, [{ state: "running" }, { state: "running" }, { state: "queued" }]);
  const q = queryDb(db);
  await q.run(q.k.updateTable("jobs").set({ progress: "half" }));
  const ids = await markEnded(db, [{ id: a!, state: "done", error: null, clearProgress: true }, { id: b!, state: "failed", error: "boom", clearProgress: false }, { id: c!, state: "failed", error: "x", clearProgress: true }]);
  assert.deepEqual(ids.sort((x, y) => x - y), [a, b]);
  const rows = await loadJobs(db, [a!, b!, c!]);
  assert.deepEqual([a!, b!, c!].map((id) => [rows.get(id)!.state, rows.get(id)!.error, rows.get(id)!.progress]), [["done", null, null], ["failed", "boom", "half"], ["queued", null, "half"]]);
  assert.equal(await markDeadlineStops(db, [{ id: b!, error: "late" }, { id: a!, error: "late" }]), 0, "ended jobs keep their error");
  return null;
});

both("a guarded markResumed or markEnded changes a row only while it keeps the lease read: holder, claim number and, when read run out, its expiry", async (db) => {
  const [r, e, x, free] = await seedJobs(db, [{ state: "running" }, { state: "running" }, { state: "running" }, { state: "running" }]);
  const q = queryDb(db);
  const past = new Date(Date.now() - 1000).toISOString(), later = new Date(Date.now() + 60_000).toISOString();
  await q.run(q.k.updateTable("jobs").set({ held_by: "pod-a:1", held_until: past, hold_epoch: 3 }).where("id", "in", [r!, e!]));
  await q.run(q.k.updateTable("jobs").set({ held_by: "pod-a:1", held_until: later, hold_epoch: 3 }).where("id", "=", x!));
  const lease = (hold_epoch: number, expired = true, held_by: string | null = "pod-a:1") => ({ held_by, hold_epoch, expired });
  assert.deepEqual(await markResumed(db, [{ id: r!, kind: "crash", lease: lease(2) }]), [], "another claim number");
  assert.deepEqual(await markResumed(db, [{ id: r!, kind: "crash", lease: lease(3, true, "pod-b:1") }]), [], "another holder");
  assert.deepEqual(await markResumed(db, [{ id: r!, kind: "crash", lease: lease(3, true, null) }]), [], "a holder where none was read");
  assert.deepEqual(await markEnded(db, [{ id: e!, state: "failed", error: "x", clearProgress: false, lease: lease(4) }]), []);
  assert.deepEqual(await markEnded(db, [{ id: x!, state: "failed", error: "x", clearProgress: false, lease: lease(3) }]), [], "a lease read run out that runs again");
  const kept = await loadJobs(db, [r!, e!, x!]);
  assert.deepEqual([r!, e!, x!].map((id) => kept.get(id)!.state), ["running", "running", "running"]);
  assert.deepEqual((await markResumed(db, [{ id: r!, kind: "crash", lease: lease(3) }, { id: free!, kind: "crash" }])).map((row) => row.id).sort((a, b) => a - b), [r, free], "a row without a guard is not held back");
  assert.deepEqual((await markEnded(db, [{ id: e!, state: "failed", error: "x", clearProgress: false, lease: lease(3) }, { id: x!, state: "failed", error: "x", clearProgress: false, lease: lease(3, false) }])).sort((a, b) => a - b), [e, x]);
  const rows = await loadJobs(db, [r!, e!, x!, free!]);
  assert.deepEqual([r!, e!, x!, free!].map((id) => rows.get(id)!.state), ["queued", "failed", "failed", "queued"]);
  return null;
});

both("markCancelQueued cancels queued jobs (of the pipeline only on request) and markCancelRequested keeps the first requester", async (db) => {
  const [mine, theirs, running] = await seedJobs(db, [{ requested_by: "pipeline" }, { requested_by: "ann" }, { state: "running" }]);
  const gone = await markCancelQueued(db, { pipelineOnly: true }, "op");
  assert.deepEqual(gone.map((r) => r.id), [mine]);
  assert.equal(await markCancelRequested(db, [running!, theirs!], "first"), 1);
  assert.equal(await markCancelRequested(db, [running!], "second"), 1);
  assert.equal((await loadJobs(db, [running!])).get(running!)!.cancel_requested_by, "first");
  return null;
});

both("recordResult adds query counts to those of earlier runs and leaves unset fields alone", async (db) => {
  const [id] = await seedJobs(db, [{ state: "running" }]);
  await recordResult(db, id!, { summary: "s", stats: { statements: 5, roundTrips: 2, ms: 10.25, effects: 1 } });
  await recordResult(db, id!, { leaseSkips: 2, leaseSkipKeys: ["pr:a#1"], stats: { statements: 3, roundTrips: 1, ms: 5, effects: 0 } });
  const r = (await loadJobs(db, [id!])).get(id!)!;
  assert.deepEqual([r.summary, r.db_statements, r.db_round_trips, r.db_ms, r.effects, r.lease_skips, r.lease_skip_keys], ["s", 8, 3, 15, 1, 2, '["pr:a#1"]']);
  return null;
});

both("recordResult adds a run's sites to the record of earlier runs, keeps the top ones by round trips and folds the rest into one entry that keeps the sums", async (db) => {
  const [id] = await seedJobs(db, [{ state: "running" }]);
  // Site i has i round trips and i + 1 statements; the second run sends more of five of them.
  const run = (from: number, n: number) => new Map(Array.from({ length: n }, (_, j) => [`site ${from + j}`, { statements: from + j + 1, roundTrips: from + j, rows: 2, ms: 0.5 }]));
  const total = (m: Map<string, { statements: number; roundTrips: number }>) => [...m.values()].reduce((t, s) => ({ statements: t.statements + s.statements, roundTrips: t.roundTrips + s.roundTrips }), { statements: 0, roundTrips: 0 });
  // More sites than the record keeps, and a second run that adds to five of the ranked ones.
  const first = run(0, TOP_SITES + 5), second = run(TOP_SITES, 5);
  const record = async () => (await loadJobs(db, [id!])).get(id!)!;
  await recordResult(db, id!, { stats: { ...total(first), ms: 12, effects: 0, sites: [first], sitesBefore: (await record()).db_sites } });
  const between = parseDbSites((await record()).db_sites);
  await recordResult(db, id!, { stats: { ...total(second), ms: 3, effects: 0, sites: [second], sitesBefore: (await record()).db_sites } });
  const r = await record();
  const sites = parseDbSites(r.db_sites);
  assert.ok(between.length <= TOP_SITES + 1 && sites.length <= TOP_SITES + 1, `at most ${TOP_SITES} sites and "other": ${sites.length}`);
  assert.equal(sites.at(-1)?.site, OTHER_SITE, "the sites past the top ones are folded into one entry, last");
  const named = sites.slice(0, -1);
  assert.ok(named.every((s, i) => i === 0 || named[i - 1]!.roundTrips > s.roundTrips || (named[i - 1]!.roundTrips === s.roundTrips && named[i - 1]!.statements >= s.statements)), "ranked by round trips, then statements");
  assert.ok(named[0]!.roundTrips > Math.max(...[...first.values()].map((s) => s.roundTrips)), "a site of both runs adds them up");
  assert.equal(sites.reduce((n, s) => n + s.statements, 0), Number(r.db_statements), "the record's statements add up to the job's");
  assert.equal(sites.reduce((n, s) => n + s.roundTrips, 0), Number(r.db_round_trips), "and its round trips too");
  return r.db_sites;
});

test("a job pulse merges writes and answers cancel and deadline questions without a statement of its own each time", async () => {
  const { withDb } = await import("./jobs-fixture.ts");
  await withDb("sqlite", async (db) => {
    const [id] = await seedJobs(db, [{ state: "running", items: 4 }]);
    const pulse = await openJobPulse(db, { id: id!, items: 4, resumes: 1 }, { minMs: 60_000 });
    assert.equal(await pulse.cancelled(), false);
    const { stats } = await db.meter(async () => {
      for (let i = 0; i < 20; i++) { await pulse.cancelled(); await pulse.timeUp(1e12); pulse.handled(i); pulse.progress(`p${i}`); }
    });
    assert.equal(stats.statements, 0, "inside minMs nothing is written or read");
    const q = queryDb(db);
    await q.run(q.k.updateTable("jobs").set({ cancel_requested_at: "2026-01-01T00:00:00.000Z" }).where("id", "=", id!));
    assert.equal(await pulse.cancelled(), false, "the flag is the cached one");
    await recordResult(db, id!, { patch: await pulse.end() });
    const r = (await loadJobs(db, [id!])).get(id!)!;
    assert.deepEqual([r.items, r.progress], [4 + 19, "p19"], "a resumed job's count adds to its earlier runs");
    assert.equal((await pulseJob(db, id!, {})).cancel_requested_at !== null, true);
  });
});

test("counts and items noted last are stored a little later without another note, also from inside a transaction", async () => {
  const { withDb } = await import("./jobs-fixture.ts");
  await withDb("sqlite", async (db) => {
    const [id] = await seedJobs(db, [{ state: "running" }]);
    const pulse = await openJobPulse(db, { id: id!, items: 0, resumes: 0 }, { minMs: 50 });
    await pulse.cancelled();
    await db.write(async () => {
      pulse.handled(5);
      await noteJobItem(db, id!, "app", 3, "merged", () => {});
    });
    const until = async (cond: () => Promise<boolean>) => {
      const end = Date.now() + 10_000;
      while (!await cond()) {
        assert.ok(Date.now() < end, "not stored");
        await new Promise((r) => setTimeout(r, 25));
      }
    };
    await until(async () => (await loadJobs(db, [id!])).get(id!)!.items === 5);
    await until(async () => (await loadJobItems(db, [id!])).get(id!)?.length === 1);
    await pulse.end();
  });
});

test("noteJobItem logs at once and stores buffered rows on flush; outside a job nothing is stored", async () => {
  const { withDb } = await import("./jobs-fixture.ts");
  await withDb("sqlite", async (db) => {
    const [id] = await seedJobs(db, [{ state: "running" }]);
    const lines: string[] = [];
    await noteJobItem(db, id!, "app", 3, "  merged\n now ", (l) => lines.push(l));
    await noteJobItem(db, null, "app", 4, "dry", (l) => lines.push(l));
    assert.deepEqual(lines, ["[app#3] merged now", "[app#4] dry"]);
    assert.equal((await loadJobItems(db, [id!])).size, 0, "not stored before the flush");
    await flushJobItems(db, id!);
    assert.deepEqual((await loadJobItems(db, [id!])).get(id!)!.map((r) => [r.repo, r.number, r.outcome]), [["app", 3, "merged now"]]);
    await addJobItems(db, Array.from({ length: 501 }, (_, n) => ({ job_id: id!, repo: "r", number: n, outcome: "o", at: "2026-01-01T00:00:00.000Z" })));
    assert.equal((await loadJobItems(db, [id!])).get(id!)!.length, 502);
  });
});
