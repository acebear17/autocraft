import test from "node:test";
import assert from "node:assert/strict";
import { ciMedianMsOf } from "../src/data/item/ci-duration.ts";
import { delayed, waitLine } from "../src/item/line.ts";
import { CORE_TIMERS } from "../src/stages/registry.ts";
import { QUEUE_POLL_MS } from "../src/runner/core-schedule.ts";
import { SWEEP_EVERY_MS } from "../src/item/sweep.ts";
import { ESTIMATES_EVERY_MS } from "../src/sched/estimates.ts";
import type { Wait } from "../src/item/contract.ts";
import { connectDb } from "./helpers/raw-db.ts";

const since = "2026-11-29T10:00:00.000Z";

test("a CI wait reads Delayed past twice the repo's median CI time, from the settled default-branch heads", async () => {
  const db = await connectDb(":memory:");
  const ins = async (sha: string, state: string, first: string, changed: string) =>
    await db.prepare("INSERT INTO main_ci (repo, head_sha, branch, state, failing, checks, committed_at, first_seen_at, state_changed_at, updated_at) VALUES (?, ?, 'main', ?, '[]', '[]', ?, ?, ?, ?)").run("o/r", sha, state, first, first, changed, changed);
  assert.equal(await ciMedianMsOf(db, "o/r"), null, "no history, no bound");
  await ins("a", "green", "2026-11-28T10:00:00.000Z", "2026-11-28T10:10:00.000Z");
  await ins("b", "red", "2026-11-28T11:00:00.000Z", "2026-11-28T11:30:00.000Z");
  await ins("c", "green", "2026-11-28T12:00:00.000Z", "2026-11-28T12:20:00.000Z");
  await ins("d", "pending", "2026-11-28T13:00:00.000Z", "2026-11-28T13:00:00.000Z");
  const median = await ciMedianMsOf(db, "o/r");
  assert.equal(median, 20 * 60_000);
  assert.equal(await ciMedianMsOf(db, "o/other"), null);
  // A head a later re-read settled (state_changed_at after updated_at) says when the poll asked again, not how long CI took.
  await db.prepare("INSERT INTO main_ci (repo, head_sha, branch, state, failing, checks, committed_at, first_seen_at, state_changed_at, updated_at) VALUES ('o/r', 'e', 'main', 'green', '[]', '[]', NULL, '2026-11-28T14:00:00.000Z', '2026-11-28T14:30:00.000Z', '2026-11-28T14:05:00.000Z')").run();
  assert.equal(await ciMedianMsOf(db, "o/r"), median, "a head settled by a re-read is left out");
  const wait: Wait = { kind: "ci", ref: "head:abc", since, detail: { head: "abc", running: 1, total: 2 } };
  assert.equal(delayed(wait, "2026-11-29T10:39:00.000Z", median), false);
  assert.equal(delayed(wait, "2026-11-29T10:41:00.000Z", median), true);
});

test("the core's timers are registered with the periods the code runs on", () => {
  const every = (name: string) => CORE_TIMERS.find((x) => x.name === name)?.everyMs;
  assert.equal(every("Merge queue poll"), QUEUE_POLL_MS);
  assert.equal(every("Sweep"), SWEEP_EVERY_MS);
  assert.equal(every("Resource estimates"), ESTIMATES_EVERY_MS);
});

test("the wait lines name the right thing", () => {
  const refused = (what: string) => waitLine({ kind: "github", ref: "item:r#1", since, detail: { what: "refused", reason: "no", subject: what } } as Wait);
  assert.match(refused("merge"), /refused the merge/);
  assert.doesNotMatch(refused("fork-runs"), /merge/);
  const global = waitLine({ kind: "paused", ref: "switch:*", since, detail: { by: "switch" } });
  assert.doesNotMatch(global, /\*/);
  const infra = waitLine({ kind: "infra", ref: "runner", since, detail: { layer: "runner", error: "3 infra failures at this head" } });
  assert.doesNotMatch(infra, /unhealthy/);
});
