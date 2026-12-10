// A failed pipeline job runs again only once what its failure depends on changed (src/runner/retry-on.ts).
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { jevRateLimitLine } from "../src/agents/jev.ts";
import { budgetLine } from "../src/github/write.ts";
import { deadlineStops, failureBackoff } from "../src/runner/autopilot.ts";
import { releaseFaults, storeLayerHealth } from "../src/runner/core-health.ts";
import { endJob } from "../src/runner/lifecycle.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { SCRATCH } from "./scratch.ts";

const NOW = Date.parse("2026-12-10T12:00:00Z");
const minAgo = (m: number) => new Date(NOW - m * 60_000).toISOString();

type Run = { step: string; repo: string; state: "done" | "failed" | "running"; m: number; error?: string; items?: number; itemsBefore?: number };

async function seed(runs: Run[]) {
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "retry-on-")), "m.db"));
  for (const r of runs) await add(db, r);
  return db;
}

async function add(db: Awaited<ReturnType<typeof connectDb>>, r: Run): Promise<number> {
  const row = await db.get(db.k.insertInto("jobs").values({
    step: r.step, params: JSON.stringify({ repo: r.repo }), requested_by: "pipeline", requested_at: minAgo(r.m), state: r.state, started_at: minAgo(r.m),
    ended_at: r.state === "running" ? null : minAgo(r.m), error: r.error ?? null, repo: r.repo, items: r.items ?? 0, items_before: r.itemsBefore ?? null,
  }).returning("id"));
  return Number(row!.id);
}

/** `n` failures of `step` on app with `error`, one every 10 minutes, the newest `m` minutes ago. */
const failures = (n: number, error: string, m = 250, step = "verify"): Run[] => Array.from({ length: n }, (_, i) => ({ step, repo: "app", state: "failed" as const, m: m + (n - 1 - i) * 10, error }));
const PAST_SERIES = 6;

test("a failure waits while what it depends on is unchanged and runs again once it changes", async () => {
  // A failure that names nothing, past the bounded series: hours later it still waits, for new code, which ends it.
  const unknown = await seed([...[300, 290, 280, 270, 260, 250].map((m) => ({ step: "verify", repo: "app", state: "failed" as const, m, error: "the reply could not be read" }))]);
  const w = await failureBackoff(unknown, "verify", NOW, { repo: "app" });
  assert.equal(w?.until, null);
  assert.match(w?.waitsFor ?? "", /new code/);
  await releaseFaults(unknown, "v2", minAgo(5));
  assert.equal(await failureBackoff(unknown, "verify", NOW, { repo: "app" }), null);

  // A rate limit waits for the time it named, however many tries were made.
  const limited = await seed([{ step: "classify-new", repo: "app", state: "failed", m: 1, error: `rate limited; retry at ${minAgo(-30)}` }]);
  assert.equal((await failureBackoff(limited, "classify-new", NOW, { repo: "app" }))?.until, NOW + 30 * 60_000);
  assert.equal(await failureBackoff(limited, "classify-new", NOW + 31 * 60_000, { repo: "app" }), null);

  // A layer that failed past the series waits until it is seen working: another step's success elsewhere says nothing of it,
  // its health check passing after the failure ends it.
  const layer = await seed(failures(PAST_SERIES, "GitHub: fetch failed"));
  assert.match((await failureBackoff(layer, "verify", NOW, { repo: "app" }))?.waitsFor ?? "", /network layer/);
  await add(layer, { step: "embed", repo: "other", state: "done", m: 2 });
  assert.equal((await failureBackoff(layer, "verify", NOW, { repo: "app" }))?.until, null);
  await storeLayerHealth(layer, new Map([["network", true]]), minAgo(2));
  assert.equal(await failureBackoff(layer, "verify", NOW, { repo: "app" }), null);
  // Seen working right after a recent failure, it still waits a while: a check that passes on every pass does not retry on every pass.
  const recent = await seed(failures(PAST_SERIES, "GitHub: fetch failed", 3));
  await storeLayerHealth(recent, new Map([["network", true]]), minAgo(1));
  assert.ok(((await failureBackoff(recent, "verify", NOW, { repo: "app" }))?.until ?? 0) > NOW);

  // A job stopped at its deadline after it handled items goes on at once; one that handled nothing waits.
  const progressed = await seed([{ step: "verify", repo: "app", state: "failed", m: 1, error: "stopped: ran past 20 min", items: 3 }]);
  assert.equal(await failureBackoff(progressed, "verify", NOW, { repo: "app" }), null);
  const idle = await seed([{ step: "verify", repo: "app", state: "failed", m: 1, error: "stopped: ran past 20 min" }]);
  assert.ok((await failureBackoff(idle, "verify", NOW, { repo: "app", fp: "changed" }))?.until);
});

test("a rate limit waits for the time its wait line names, and one without a time never waits for new code", async () => {
  // The services' wait lines name a clock time: the next such time after the failure.
  for (const line of [jevRateLimitLine(NOW + 30 * 60_000), budgetLine(NOW + 30 * 60_000)]) {
    const db = await seed([{ step: "classify-new", repo: "app", state: "failed", m: 1, error: line }]);
    const w = await failureBackoff(db, "classify-new", NOW, { repo: "app" });
    assert.ok(w?.until && w.until > NOW, line);
    assert.equal(await failureBackoff(db, "classify-new", w.until + 60_000, { repo: "app" }), null, line);
  }
  // A clock time already past at the failure is tomorrow's.
  const passed = await seed([{ step: "classify-new", repo: "app", state: "failed", m: 1, error: "Jev is rate limiting; retry at 11:00 UTC" }]);
  assert.ok(((await failureBackoff(passed, "classify-new", NOW, { repo: "app" }))?.until ?? 0) > NOW + 12 * 3600_000);
  // No time named: past the series it still retries on time, since the limit lifts by itself.
  const unnamed = await seed(failures(PAST_SERIES + 2, "gh: API rate limit exceeded for installation", 1));
  const w = await failureBackoff(unnamed, "verify", NOW, { repo: "app" });
  assert.ok(w?.until && w.until > NOW);
  assert.doesNotMatch(w.waitsFor, /new code/);
  assert.equal(await failureBackoff(unnamed, "verify", w.until, { repo: "app" }), null);
});

test("only a job that ran past its deadline after progress in that run goes on at once, a few times in a row", async () => {
  const waits = async (runs: Run[]) => (await failureBackoff(await seed(runs), "verify", NOW, { repo: "app" })) !== null;
  assert.equal(await waits([{ step: "verify", repo: "app", state: "failed", m: 1, error: "stopped: ran past 20 min", items: 3 }]), false);
  // Stopped for showing no progress: it hung, whatever it handled before.
  assert.equal(await waits([{ step: "verify", repo: "app", state: "failed", m: 1, error: "stopped: no progress for 10 min", items: 3 }]), true);
  // Its items were carried over from before a resume: nothing was handled in the run that ran past.
  assert.equal(await waits([{ step: "verify", repo: "app", state: "failed", m: 1, error: "stopped: ran past 20 min", items: 3, itemsBefore: 3 }]), true);
  // Stop after stop with progress: the going on at once ends.
  assert.equal(await waits(failures(10, "stopped: ran past 20 min", 1).map((r) => ({ ...r, items: 2 }))), true);
});

test("past the series a failure that names nothing runs once when its input changes", async () => {
  const db = await seed(failures(PAST_SERIES, "the reply could not be read"));
  const last = await db.get(db.k.selectFrom("jobs").select((eb) => eb.fn.max("id").as("id")));
  await db.run(db.k.insertInto("lane_state").values({ kind: "fp", step: "verify", repo: "app", value: "seen", job_id: Number(last!.id), at: minAgo(250) }));
  assert.equal((await failureBackoff(db, "verify", NOW, { repo: "app", fp: "seen" }))?.until, null);
  assert.equal(await failureBackoff(db, "verify", NOW, { repo: "app", fp: "changed" }), null);
});

test("a job that ran past its deadline after progress in its run ends done and still warns as a deadline stop", async () => {
  const db = await seed([]);
  const saved = await add(db, { step: "verify", repo: "app", state: "running", m: 30, error: "stopped: ran past 20 min", items: 2 });
  assert.equal((await endJob(db, saved, 0, null, null))?.state, "done");
  assert.deepEqual((await deadlineStops(db)).map((d) => d.jobId), [saved]);
  // Its counts all came from before a resume: it ends failed.
  const carried = await add(db, { step: "verify", repo: "app", state: "running", m: 30, error: "stopped: ran past 20 min", items: 2, itemsBefore: 2 });
  assert.equal((await endJob(db, carried, 0, null, null))?.state, "failed");
});
