// The merge queue report's maths (src/merge/report.ts) on a two-day fixture: latency split by stretch and by how a PR landed,
// AutoCraft's share of the repo's merges, the cars superseded by reason, and red time with its culprit.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeReport } from "../src/merge/report.ts";
import type { MergeReportData } from "../src/data/merge/report.ts";

const D1 = "2026-11-10", D2 = "2026-11-11";
const at = (day: string, hm: string) => `${day}T${hm}:00.000Z`;

test("the report splits latency by stretch and landing, and counts shares, superseded cars and AutoCraft's red episodes", () => {
  const data: MergeReportData = {
    // #3 is a person's merge; #900 the landed car's own PR, which the loader leaves out of `merged`.
    merged: [{ number: 1, mergedAt: at(D1, "11:00") }, { number: 2, mergedAt: at(D1, "11:30") }, { number: 4, mergedAt: at(D1, "11:30") }, { number: 3, mergedAt: at(D2, "08:00") }],
    attempts: [
      { number: 1, at: at(D1, "10:50"), outcome: "refused" }, { number: 1, at: at(D1, "11:00"), outcome: "merged" },
      { number: 2, at: at(D1, "11:30"), outcome: "merged" }, { number: 4, at: at(D1, "11:30"), outcome: "merged" },
    ],
    approvals: [{ number: 1, at: at(D1, "10:00") }, { number: 2, at: at(D1, "09:00") }, { number: 4, at: at(D1, "09:00") }],
    finalChecks: [{ number: 1, endedAt: at(D1, "10:20") }],
    cars: [
      { id: 1, state: "superseded", summary: "the car below it, integration-app-20261110-7, ended without landing", createdAt: at(D1, "09:30"), updatedAt: at(D1, "09:50"), prNumber: 899, mergeSha: null, members: [2] },
      { id: 2, state: "merged", summary: null, createdAt: at(D1, "10:00"), updatedAt: at(D1, "11:30"), prNumber: 900, mergeSha: "c0ffee1", members: [2, 4] },
      { id: 3, state: "superseded", summary: "a PR in the batch changed or is no longer ready", createdAt: at(D1, "12:00"), updatedAt: at(D1, "12:10"), prNumber: null, mergeSha: null, members: [5] },
    ],
    // The car's merge commit turns the default branch red for two hours.
    main: [
      { sha: "a", state: "green", committedAt: at(D1, "08:00"), firstSeenAt: at(D1, "08:00"), stateChangedAt: at(D1, "08:30"), headline: "Something (#7)" },
      { sha: "c0ffee1", state: "red", committedAt: at(D1, "11:30"), firstSeenAt: at(D1, "11:30"), stateChangedAt: at(D1, "12:00"), headline: "Merge pull request #900 from autocraft/x" },
      { sha: "b", state: "green", committedAt: at(D1, "13:00"), firstSeenAt: at(D1, "13:00"), stateChangedAt: at(D1, "14:00"), headline: "Fix (#8)" },
    ],
    runs: [],
    ejections: [],
  };
  const r = mergeReport("app", data, { since: at(D1, "00:00"), until: at(D2, "23:59") });
  const [day1, day2] = r.days;
  assert.deepEqual(r.days.map((d) => d.day), [D1, D2]);

  assert.deepEqual(day1!.merges, { all: 3, autocraft: 3, direct: 1, car: 2, autocraftShare: 1, directShare: 0.333 });
  assert.equal(day2!.merges.autocraftShare, 0, "a person's merge counts in the repo's merges, not AutoCraft's");
  assert.equal(r.total.merges.autocraftShare, 0.75);

  // #1: approved 10:00, final check to 10:20, first attempt 10:50, merged 11:00. #2: approved 09:00, first car 09:30, merged 11:30.
  // #4: approved 09:00, its car 10:00, merged 11:30.
  const l = day1!.latency;
  assert.deepEqual(l.queueDirect, { n: 1, p50: 10, p90: 10 });
  assert.deepEqual(l.queueCar, { n: 2, p50: 90, p90: 120 }, "a car PR's queue time starts at the first car it was in");
  assert.deepEqual(l.finalCheck, { n: 3, p50: 0, p90: 20 });
  assert.deepEqual(l.ci, { n: 3, p50: 30, p90: 60 });
  assert.deepEqual(l.total, { n: 3, p50: 150, p90: 150 });

  assert.equal(day1!.cars.started, 3);
  assert.equal(day1!.cars.supersededShare, 0.667);
  assert.deepEqual(day1!.cars.byReason, { "the car below it, <car>, ended without landing": 1, "a PR in the batch changed or is no longer ready": 1 });
  assert.equal(day1!.cars.prsPerLandedCar, 2);

  assert.deepEqual(day1!.main, { redHours: 2, episodes: 1, autocraftEpisodes: 1 }, "the red episode's first red head is AutoCraft's car merge");
  assert.equal(day2!.main.redHours, 0);
});
