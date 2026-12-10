// The scheduler's score: a band always beats the ones below it; in a band, urgent before high before the rest whatever the wait;
// in a tier, a lighter task that has waited passes a fresh heavier one once its aging makes up the weight, and at equal weight
// the cheaper task goes first; strict people-first claims a person's work before automatic work below a red main.
import assert from "node:assert/strict";
import { test } from "node:test";
import { byClaim, DEFAULT_SCORE_CTX, quantize, score, taskInput, type ScoreCtx, type ScoreInput } from "../src/sched/score.ts";
import { ANY_REPO, AUTO_MIN_BUILDS, estimateKey, type EstimateRow } from "../src/data/sched/index.ts";

const NOW = Date.parse("2026-12-04T12:00:00Z");
const HOUR = 3600_000;
const ctx: ScoreCtx = { ...DEFAULT_SCORE_CTX, tauMs: HOUR, strict: false };
const input = (o: Partial<ScoreInput> = {}): ScoreInput => ({
  repo: "app", kind: "fix", band: 0, stage: "started-pr", weight: 5, level: null, size: null, person: false, kept: false, since: NOW, ...o,
});
const at = (o: Partial<ScoreInput>, c: ScoreCtx = ctx): number => score(input(o), c, NOW);

test("a higher band beats any weight and any wait in the band below", () => {
  assert.ok(at({ band: 1, weight: 1 }) > at({ band: 0, weight: 10, since: NOW - 24 * HOUR, stage: "approved-push" }));
  assert.ok(at({ band: 2, weight: 1 }) > at({ band: 1, weight: 10, since: NOW - 24 * HOUR }));
});

test("in a band an urgent task goes before a high one, and that before the rest, however long the lighter one waited", () => {
  const day = NOW - 24 * HOUR;
  assert.ok(at({ weight: 10 }) > at({ weight: 8, since: day, stage: "approved-push", level: 4 }));
  assert.ok(at({ weight: 8 }) > at({ weight: 7, since: day, stage: "approved-push", level: 4 }));
  assert.ok(at({ band: 1, weight: 1 }) > at({ band: 0, weight: 10 }), "the band still comes first");
  // Quantizing for storage keeps the tier.
  assert.ok(quantize(at({ weight: 8 })) > quantize(at({ weight: 7, since: day, stage: "approved-push", level: 4 })));
});

test("in a tier a weight-2 task passes a fresh weight-6 task of the same stage and cost after (6/2 - 1) τ", () => {
  const fresh = at({ weight: 6 });
  const bound = (6 / 2 - 1) * ctx.tauMs;
  assert.ok(at({ weight: 2, since: NOW - bound + 60_000 }) < fresh, "just before the bound it is still behind");
  assert.ok(at({ weight: 2, since: NOW - bound - 60_000 }) > fresh, "just past the bound it is ahead");
  // τ is the setting's: with twice the τ it takes twice as long.
  const slow = { ...ctx, tauMs: 2 * HOUR };
  assert.ok(at({ weight: 2, since: NOW - bound - 60_000 }, slow) < at({ weight: 6 }, slow));
});

test("at equal weight the cheaper task wins: fewer remaining stages, a kept workspace, or a smaller size", () => {
  const row = (stage: string, resource: EstimateRow["resource"], p50: number): EstimateRow =>
    ({ resource, repo: ANY_REPO, kind: "fix", stage, n: AUTO_MIN_BUILDS, p50, p90: p50, cpuMillicores: null, memoryBytes: null });
  // Seeding is the scarce part here: a workspace pool of one slot.
  const rows = [row("seed", "workspace", 30 * 60_000), row("session", "workspace", 10 * 60_000)];
  const c: ScoreCtx = { ...ctx, estimates: new Map(rows.map((r) => [estimateKey(r), r])), units: { workspace: 1, inference: 100, build: 100 } };
  assert.ok(at({ kept: true }, c) > at({ kept: false }, c), "a kept volume drops the seeding cost");
  assert.ok(at({ from: "push-check" }, c) > at({}, c), "a task past its workspace stages needs less");
  assert.ok(at({ size: "S", kept: true }, c) > at({ size: "XL", kept: true }, c), "a smaller item's session costs less");
  // Merge odds and urgency count as weight does.
  assert.ok(at({ stage: "approved-push" }) > at({ stage: "unstarted-pr" }));
  assert.ok(at({ level: 4 }) > at({ level: null }) && at({ level: null }) > at({ level: 0 }));
});

test("strict people-first claims a person's fresh task before automatic work that waited longer, the merge path included, but not before a red main", () => {
  const strict = { ...ctx, strict: true };
  const theirs = { person: true, weight: 2 }, automatic = { person: false, weight: 10, since: NOW - 48 * HOUR };
  const first = (a: Partial<ScoreInput>, b: Partial<ScoreInput>, c: ScoreCtx): boolean => byClaim(at(a, c), at(b, c)) < 0;
  assert.ok(first(theirs, automatic, strict));
  assert.ok(first(automatic, theirs, ctx), "off, weight and waiting order them together");
  assert.ok(first(theirs, { ...automatic, band: 1, stage: "approved-push" }, strict), "a person's work goes before the automatic merge path");
  assert.ok(first({ ...theirs, band: 1 }, theirs, strict), "among people's work the merge path still goes first");
  assert.ok(first({ ...automatic, band: 2 }, { ...theirs, band: 1 }, strict), "a red main's work still goes first");
});

test("a task ages from the end of its retry backoff, not from its creation", () => {
  const task = (notBefore: string | null) => ({ item: { repo: "app", number: 1 }, kind: "fix" as const, scope: null, pushes: true, trigger: {}, requestedBy: null, createdAt: new Date(NOW - 24 * HOUR).toISOString(), notBefore });
  const row = { kind: "pr" as const, goal: "review" as const, weight: 5, redMain: null, approved: null, started: null };
  const backedOff = score(taskInput(task(new Date(NOW - HOUR).toISOString()), row), ctx, NOW);
  assert.ok(backedOff < score(taskInput(task(null), row), ctx, NOW));
});
