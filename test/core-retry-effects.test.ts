import { test } from "node:test";
import assert from "node:assert/strict";
import { connectDb } from "../src/db/open.ts";
import { retryRule, resetTries } from "../src/task/retry.ts";
import { EFFECT_LEASE_MS, enqueue, runOutbox } from "../src/effects/outbox.ts";
import { claimEffects, releaseEffects } from "../src/data/effects/index.ts";
import { writeSetting } from "../src/data/control/index.ts";
import type { Effect } from "../src/effects/contract.ts";
import { REPORT_LOST } from "../src/task/contract.ts";

const T0 = "2026-01-01T00:00:00.000Z";
const infra = { end: "infra", layer: "pod", error: "lost" } as const;
const failed = { end: "outcome", outcome: "failed", why: "tests red" } as const;

test("three infra failures back off, the fourth is wait infra, and they are not tries", () => {
  let t = resetTries("h1", null);
  const kinds: string[] = [];
  for (let i = 0; i < 4; i++) {
    const d = retryRule(t, infra, T0);
    kinds.push(d.type);
    t = { ...t, infra: t.infra + 1 };
  }
  assert.deepEqual(kinds, ["backoff", "backoff", "backoff", "infra"]);
  assert.equal(retryRule(resetTries("h1", null), infra, T0).type, "backoff");
  const d = retryRule({ ...resetTries("h1", null), infra: 1 }, infra, T0);
  assert.ok(d.type === "backoff" && Date.parse(d.until) - Date.parse(T0) === 5 * 60_000);
});

test("a call given back by its bound Task Runner is bound again at once and does not count toward wait infra", () => {
  const givenBack = { end: "infra", layer: "runner", error: "call given back: m's Task Runner can no longer take it (not-ready)" } as const;
  const t = { ...resetTries("h1", null), infra: 3 };
  const d = retryRule(t, givenBack, T0);
  assert.ok(d.type === "backoff" && d.until === T0 && d.infraFailures === t.infra);
  const stayedFull = retryRule(t, { ...givenBack, error: "call given back: m's Task Runner stayed full for 30 min" }, T0);
  assert.ok(stayedFull.type === "backoff" && stayedFull.until === T0 && stayedFull.infraFailures === t.infra, "a runner that stayed full is no infra failure");
  assert.equal(retryRule(t, { ...givenBack, error: "no user-local helper took the call in time" }, T0).type, "infra");
});

test("a report lost with its session after a restart tries again at once and counts as neither a work try nor an infra failure", () => {
  const lost = { end: "infra", layer: "runner", error: `${REPORT_LOST} the session of call 7 cannot be resumed` } as const;
  for (const t of [resetTries("h1", null), { ...resetTries("h1", null), infra: 3, work: 1 }]) {
    const d = retryRule(t, lost, T0);
    assert.ok(d.type === "backoff" && d.until === T0 && d.infraFailures === t.infra, JSON.stringify(d));
  }
});

test("a progress stop goes on once per task; the task's next stop is a failed try", () => {
  const stop = { end: "stopped" as const, limit: "cap" as const, error: "timed out", note: "" };
  assert.equal(retryRule(resetTries("h1", null), stop, T0).type, "continue");
  const again = retryRule(resetTries("h1", null), { ...stop, fromStop: true }, T0, 1);
  assert.equal(again.type, "retry-now");
  assert.match(again.type === "retry-now" ? again.note : "", /went on from an earlier stop/);
  // A later try's first stop went on from nothing: it says the task went on once already, not that it stopped again.
  const first = retryRule(resetTries("h1", null), stop, T0, 1);
  assert.doesNotMatch(first.type === "retry-now" ? first.note : "", /again/);
  assert.equal(retryRule({ ...resetTries("h1", null), work: 1 }, stop, T0, 1).type, "failed-twice");
});

test("a second work failure at a head asks failed-twice; a new head starts over", () => {
  assert.equal(retryRule(resetTries("h1", null), failed, T0).type, "retry-now");
  assert.equal(retryRule({ ...resetTries("h1", null), work: 1 }, failed, T0).type, "failed-twice");
  assert.equal(retryRule({ ...resetTries("h1", null), work: 1 }, { end: "trigger-holds" }, T0).type, "failed-twice");
  assert.equal(retryRule(resetTries("h2", null), failed, T0).type, "retry-now");
});

test("the outbox sends once per key, retries on the 1, 5, 15 series and then fails for good", async () => {
  const db = await connectDb(":memory:");
  await writeSetting(db, "core_v2", "1");
  const e: Effect = { item: { repo: "o/r", number: 1 }, as: null, key: "k1", kind: "comment", body: "hi" };
  assert.equal((await enqueue(db, [e, e], T0)).length, 1);
  let calls = 0;
  const send = async () => (++calls, { ok: false as const, error: "boom", retry: true });
  let now = Date.parse(T0);
  const results = [];
  for (let i = 0; i < 5; i++) {
    results.push(await runOutbox(db, new Date(now).toISOString(), { send }));
    now += 15 * 60_000;
  }
  assert.equal(calls, 4);
  assert.deepEqual(results.map((r) => r.retried + r.failed), [1, 1, 1, 1, 0]);
  assert.equal(results[3].failed, 1);
  const ok = await enqueue(db, [{ ...e, key: "k2" }], T0);
  assert.equal((await runOutbox(db, T0, { send: async () => ({ ok: true, result: 7 }) })).sent, 1);
  assert.equal(ok.length, 1);
});

test("overlapping outbox runs send a row once, a thrown error is retried, and an older status line never follows a newer one", async () => {
  const db = await connectDb(":memory:");
  await writeSetting(db, "core_v2", "1");
  const item = { repo: "o/r", number: 2 };
  await enqueue(db, [{ item, as: null, key: "c1", kind: "comment", body: "hi" }], T0);
  let sends = 0;
  const send = async () => { sends++; await new Promise((r) => setTimeout(r, 20)); return { ok: true as const, result: 1 }; };
  await Promise.all([runOutbox(db, T0, { send }), runOutbox(db, T0, { send })]);
  assert.equal(sends, 1);

  await enqueue(db, [{ item, as: null, key: "t1", kind: "comment", body: "x" }], T0);
  const thrown = await runOutbox(db, T0, { send: async () => { throw new Error("502"); } });
  assert.equal(thrown.retried, 1);

  const line = (n: number): Effect => ({ item, as: null, key: `s${n}`, kind: "status-comment", line: `l${n}`, body: `b${n}` });
  await enqueue(db, [line(1)], T0);
  await enqueue(db, [line(2)], T0);
  const seen: string[] = [];
  await runOutbox(db, T0, { send: async (_d, row) => (seen.push(row.effect.kind === "status-comment" ? row.effect.line : ""), { ok: true, result: null }) });
  assert.deepEqual(seen.filter(Boolean), ["l2"]);
});

test("a row an overlapping run held when this run reached it holds its item's newer rows until the next run", async () => {
  const db = await connectDb(":memory:");
  await writeSetting(db, "core_v2", "1");
  const add = async (number: number, key: string) => (await enqueue(db, [{ item: { repo: "o/r", number }, as: null, key, kind: "comment", body: key }], T0))[0]!;
  const [b1, a1, c1, a2] = [await add(1, "b1"), await add(2, "a1"), await add(3, "c1"), await add(2, "a2")];
  const lease = new Date(Date.parse(T0) + EFFECT_LEASE_MS).toISOString();
  const order: number[] = [];
  // Another run claims a1 before this one reaches it, and gives it back before this run reads its next page, where a2 is.
  const send = async (_d: unknown, row: { id: number }) => {
    order.push(row.id);
    if (row.id === b1) await claimEffects(db, [a1], T0, lease);
    if (row.id === c1) await releaseEffects(db, [{ id: a1, nextAt: T0 }], lease);
    return { ok: true as const, result: null };
  };
  await runOutbox(db, T0, { send, limit: 3, atOnce: 1 });
  await runOutbox(db, T0, { send, limit: 3, atOnce: 1 });
  assert.deepEqual(order, [b1, c1, a1, a2]);
});
