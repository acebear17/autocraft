// A Jev pass that gets status 429 sends nothing more until the wait Jev names (or the backoff) ends, writes no failure for the
// items it left, keeps them from Haiku, and has Jev classify them once the wait is over.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setRunner } from "../src/classify/run.ts";
import type { Item } from "../src/classify/parse.ts";
import { jevPass } from "../src/runner/classify.ts";
import type { StepContext } from "../src/runner/steps.ts";
import { runTiered } from "../src/agents/step.ts";
import { PRIORITY } from "../src/agents/steps.ts";
import { JEV_RATE_LIMIT_KEY, jevAvailable, jevRateLimit, jevRateLimitedUntil, jevRetryAfterMs, jevRetryAt, markJevRateLimited } from "../src/agents/jev.ts";
import { writeSetting } from "../src/data/control/index.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";

mkdirSync(SCRATCH, { recursive: true });

type Db = Awaited<ReturnType<typeof connectDb>>;
const fresh = async (): Promise<Db> => {
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "jev-rate-limit-")), "t.db"));
  await writeSetting(db, "jev_parallel", "1");
  return db;
};
const items = (n: number): Item[] => Array.from({ length: n }, (_, i) => ({ repo: "a", number: i + 1, kind: "issue" as const, title: `t${i + 1}`, body: "b", lines_changed: null, files_changed: null, author_association: null }));
const hashes = (xs: Item[]) => new Map(xs.map((x) => [`${x.repo}#${x.number}`, `h${x.number}`]));
const answer = JSON.stringify({ answers: { type: { choice: "bugfix", confidence: 0.95, probabilities: { bugfix: 0.95, feature: 0.05 } }, security: { noul: 0.01 }, needs_decision: { noul: 0.01 }, impact: { choice: "P2", probabilities: { P2: 0.95 } } }, usage: { input_tokens: 10, output_tokens: 1 } });
const limited = (retryAfter?: number) => ({ code: 1, stdout: "", stderr: `jev: API error status=429: rate limited${retryAfter === undefined ? "" : ` (retry-after: ${retryAfter})`}\n` });

function fakeCtx(db: Db, sliceMs: number, lines: string[]): StepContext {
  const end = Date.now() + sliceMs;
  return {
    db, job: { id: 1, requestedBy: "test", startedAt: new Date().toISOString(), resumes: 0 }, params: {},
    progress: async (text) => void lines.push(text), log: (line) => void lines.push(line),
    usageRun: () => {}, handled: () => {}, acted: () => {},
    cancelled: async () => false, stopping: async () => false,
    timeUp: async () => Date.now() >= end, sliceEndsAt: () => end,
  };
}
const tally = () => ({ sent: () => {}, answered: () => {}, asked: () => 0 });
const jevFailedRows = async (db: Db) => (await db.all(db.k.selectFrom("classify_state").select("number").where("kind", "=", "jev_failed"))).length;

test("a rate-limited classify pass sends no chunk until the wait ends, then Jev classifies the items it left", { timeout: 30_000 }, async () => {
  const db = await fresh();
  const calls: { at: number; waitEnd: number | null }[] = [];
  const restore = setRunner(async () => {
    const l = await jevRateLimit(db);
    calls.push({ at: Date.now(), waitEnd: l ? Date.parse(l.until) : null });
    return calls.length === 1 ? limited(1) : { code: 0, stderr: "", stdout: answer };
  });
  const lines: string[] = [];
  const todo = items(3);
  try {
    const r = await jevPass(fakeCtx(db, 60_000, lines), "run1", todo, hashes(todo), tally(), async () => true);
    assert.equal(r.limitedUntil, undefined, "the wait ended within the slice");
    assert.deepEqual([...r.done].sort(), ["a#1", "a#2", "a#3"], "Jev classified every item after the wait");
  } finally { restore(); }
  assert.equal(calls.length, 4, "one rate-limited call, then one per item");
  const waitEnd = calls[1]!.waitEnd;
  assert.ok(waitEnd !== null && waitEnd > calls[0]!.at, "the 429 recorded a wait");
  for (const c of calls.slice(1)) assert.ok(c.at >= waitEnd, "no call started before the recorded wait ended");
  const verdicts = await db.all(db.k.selectFrom("classifications").select(["number", "classifier"]));
  assert.deepEqual(verdicts.map((v) => v.classifier), ["jev", "jev", "jev"]);
  assert.equal(await jevFailedRows(db), 0, "a rate-limited item is not a failed one");
  assert.ok(lines.some((l) => /Jev is rate limiting; retry at \d\d:\d\d/.test(l)), "the wait is logged by name");
  assert.equal(await jevRateLimit(db), null, "a call that answered ends the wait's series");
});

test("a wait past the job's slice ends the pass, leaving the items for Jev in the next job", async () => {
  const db = await fresh();
  let calls = 0;
  const restore = setRunner(async () => { calls++; return limited(600); });
  const lines: string[] = [];
  const todo = items(3);
  try {
    const r = await jevPass(fakeCtx(db, 60_000, lines), "run1", todo, hashes(todo), tally(), async () => true);
    assert.ok(r.limitedUntil !== undefined && r.limitedUntil > Date.now() + 60_000, "the pass ended for a wait past the slice");
    assert.equal(r.done.size, 0);
  } finally { restore(); }
  assert.equal(calls, 1, "no further call after the 429");
  assert.equal(await jevFailedRows(db), 0);
  assert.equal(await jevAvailable(db), true, "a rate limit is not an outage, so nothing goes to Haiku alone");
  assert.ok(lines.some((l) => /Jev is rate limiting; retry at \d\d:\d\d/.test(l)));
});

test("a wait lengthened past the slice while the job sleeps ends the pass instead of sleeping on", { timeout: 30_000 }, async () => {
  const db = await fresh();
  let calls = 0;
  const restore = setRunner(async () => { calls++; return limited(2); });
  // Another Jev caller (duplicates, areas) gets a 429 meanwhile and pushes the end of the wait far out.
  const later = setTimeout(() => void markJevRateLimited(db, 3_600_000), 300);
  const todo = items(2);
  const t0 = Date.now();
  try {
    const r = await jevPass(fakeCtx(db, 20_000, []), "run1", todo, hashes(todo), tally(), async () => true);
    assert.ok(r.limitedUntil !== undefined && r.limitedUntil > t0 + 20_000, "the pass ended for the wait past the slice");
    assert.ok(Date.now() - t0 < 10_000, "the sleep did not run on to the lengthened end");
  } finally { clearTimeout(later); restore(); }
  assert.equal(calls, 1);
});

test("priority leaves items Jev rate-limited for a later pass instead of asking Haiku, and Jev rates them after the wait", async () => {
  const db = await fresh();
  let calls = 0;
  let restore = setRunner(async () => { calls++; return limited(); });
  const todo = items(2);
  try {
    const t = await runTiered(db, PRIORITY, todo, { jevWidth: 1 });
    assert.equal(calls, 1, "no retry and no further item after the 429");
    assert.equal(t.asked.size + t.skipped.size + t.alone.size + t.haiku.size, 0, "no item went to Haiku");
    assert.deepEqual([...t.held].sort(), ["a#1", "a#2"], "both items are recorded as held by the wait");
    assert.ok(await jevRateLimitedUntil(db) !== null, "without Retry-After the backoff wait runs");
  } finally { restore(); }
  // The wait is over.
  const past = new Date(Date.now() - 1000).toISOString();
  await writeSetting(db, JEV_RATE_LIMIT_KEY, JSON.stringify({ until: past, at: past, streak: 0 }));
  restore = setRunner(async () => ({ code: 0, stderr: "", stdout: answer }));
  try {
    const t = await runTiered(db, PRIORITY, todo, { jevWidth: 1 });
    assert.deepEqual([...t.jev.keys()].sort(), ["a#1", "a#2"]);
    assert.ok([...t.jev.values()].every((v) => v !== null));
  } finally { restore(); }
});

test("a Retry-After beyond any date is capped, and parallel 429s keep the longest wait", async () => {
  const db = await fresh();
  const t0 = Date.parse("2026-12-10T01:40:00Z");
  const huge = await markJevRateLimited(db, 8.7e15, t0);
  assert.ok(Date.parse(huge.until) > t0 && Date.parse(huge.until) - t0 <= 24 * 3_600_000, "the wait is capped, not a RangeError");
  assert.equal(jevRetryAfterMs("jev: API error status=429 (retry-after: 99999999999999999999)", t0) !== null, true);
  const other = await fresh();
  await Promise.all([markJevRateLimited(other, 600_000, t0), markJevRateLimited(other, 5_000, t0), markJevRateLimited(other, 60_000, t0)]);
  assert.equal(Date.parse((await jevRateLimit(other))!.until), t0 + 600_000, "a shorter wait written later does not replace the longer one");
});

test("the retry time names its date when it is not today", () => {
  const t0 = Date.parse("2026-12-10T23:00:00Z");
  assert.ok(!/\d{4}-\d\d-\d\d/.test(jevRetryAt(t0 + 1000, t0)));
  assert.ok(/2026-12-11/.test(jevRetryAt(t0 + 2 * 3_600_000, t0)));
});

test("the backoff grows with each rate-limited period in a row, and parallel 429s within one wait do not grow it", async () => {
  const db = await fresh();
  const t0 = Date.parse("2026-12-10T01:40:00Z");
  const first = Date.parse((await markJevRateLimited(db, null, t0)).until) - t0;
  const same = await markJevRateLimited(db, null, t0 + 1000);
  assert.equal(same.streak, 0, "a 429 during the wait keeps the period");
  const after = Date.parse(same.until) + 1;
  const second = Date.parse((await markJevRateLimited(db, null, after)).until) - after;
  assert.ok(second > first, "the next period is longer");
  const named = await markJevRateLimited(db, 5_000, after + 10);
  assert.ok(Date.parse(named.until) >= after + second, "a shorter Retry-After does not end a running wait early");
});
