// A review whose specialist passes all ended because their calls were given back (no Task Runner could take them) ends with an
// error that keeps the GIVEN_BACK prefix (src/task/review/variant.ts), so the retry rule binds it again at once and counts it
// toward neither the same-error nor the give-up bound. A review where some pass failed otherwise, or was cut at the time
// bound, keeps the counted "none of the N specialist passes" end.
import assert from "node:assert/strict";
import { test } from "node:test";
import { insertTask } from "../src/data/task/index.ts";
import { writeSetting } from "../src/data/control/index.ts";
import { InfraError } from "../src/effects/infra.ts";
import { GIVEN_BACK, INFRA_GIVE_UP_MAX, INFRA_SAME_MAX, infraErrorKey, type KindModule, type PassContext, type SessionInput, type SessionReport, type Task } from "../src/task/contract.ts";
import type { TurnAs } from "../src/task/session.ts";
import { reviewPasses, type PassBounds } from "../src/task/review/variant.ts";
import { resetTries, retryRule } from "../src/task/retry.ts";
import type { Db } from "../src/db/index.ts";
import { testDatabase } from "./test-db.ts";

const HEAD = "1".repeat(40);
const BOUNDS: PassBounds = { waitMs: 300, stragglerMs: 50, settleMs: 2000 };
const diff = "diff --git a/src/a.rs b/src/a.rs\n--- a/src/a.rs\n+++ b/src/a.rs\n@@ -1 +1 @@\n-old\n+new\n";

const base: KindModule = {
  kind: "review", seed: () => ({ at: "head", ref: null }), prompt: () => "review", scopeSentence: () => null,
  end: (_t, r) => ({ end: "outcome", outcome: r.outcome, result: { summary: r.summary } }) as never,
};

/** A pass's turn: `back` has its call given back, `fail` fails its call, `stuck` never returns until withdrawn, `report` reports. */
type Behaviour = "back" | "fail" | "stuck" | "report";

async function setup(passes: number, parallel: boolean): Promise<{ db: Db; task: Task; close: () => Promise<void> }> {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  await writeSetting(db, "review_variant", JSON.stringify({ preset: "arm-c", specialists: { count: passes }, parallel }));
  const task = await insertTask(db, { item: { repo: "demo", number: 9 }, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD }, "2026-01-01T00:00:00Z");
  return { db, task, close: async () => await t.close() };
}

function context(task: Task, of: readonly Behaviour[], parallel: boolean): PassContext {
  const input: SessionInput = { task, item: { title: "Change", body: "", comments: [] }, diff, ciLogs: [], instruction: "", parts: [], ownerStatements: [], earlier: null, context: null };
  const hung = new Map<string, (e: Error) => void>();
  return {
    task, input, saved: null,
    save: async () => {},
    place: async () => {},
    treeChanged: () => false,
    stalled: async () => null,
    withdraw: async (keys, reason) => {
      for (const k of keys) hung.get(k)?.(new InfraError("call", `call failed: ${reason}`));
    },
    turn: async (_prompt: string, as: TurnAs, _resume?: string | null, o?: { sibling?: boolean; key?: string }) => {
      const n = Number(o!.key!.split(" ")[1]);
      const b = of[n]!;
      // A sibling (parallel) pass is given back by routed() (session.ts); a serial pass by turnCall's give-back check.
      if (b === "back") throw new InfraError("runner", parallel ? `${GIVEN_BACK} no Task Runner can take the pass now, and alice's Task Runner cannot take calls` : `${GIVEN_BACK} alice's Task Runner can no longer take it (offline)`);
      if (b === "fail") throw new InfraError("call", "call 7 failed: the helper crashed");
      if (b === "stuck") return await new Promise<never>((_, reject) => { hung.set(o!.key!, (e) => { hung.delete(o!.key!); reject(e); }); });
      const report = { outcome: "replied", summary: "pass", candidates: [{ title: `Defect seen by pass ${n}`, detail: "d", file: "src/a.rs", line: 1 + 20 * n }] };
      return { callId: String(100 + n), report: report as unknown as SessionReport, cost: 0.01, model: as.model, ms: 5 };
    },
  };
}

/** The error the review's passes end with. */
async function endOf(of: readonly Behaviour[], parallel: boolean): Promise<InfraError> {
  const { db, task, close } = await setup(of.length, parallel);
  try {
    const e = await reviewPasses(db, context(task, of, parallel), base, BOUNDS).then(() => null, (x: unknown) => x);
    assert.ok(e instanceof InfraError, `the review fails on an infra layer, not ${String(e)}`);
    return e;
  } finally {
    await close();
  }
}

/** The retry rule's answer to `e` with the tries one end short of both infra bounds on that same error. */
function retried(e: InfraError, now: string) {
  const tries = { ...resetTries(HEAD, null), infra: 2, infraBound: INFRA_GIVE_UP_MAX - 1, sameInfra: { key: infraErrorKey(e.message), n: INFRA_SAME_MAX - 1, taskId: 1 } };
  return { tries, d: retryRule(tries, { end: "infra", layer: e.layer, error: e.message }, now, 0, 1) };
}

for (const parallel of [true, false]) {
  test(`a review whose passes are all given back keeps the given-back end and is bound again at once (${parallel ? "parallel" : "serial"} passes)`, async () => {
    const e = await endOf(["back", "back"], parallel);
    assert.equal(e.layer, "runner");
    assert.ok(e.message.startsWith(GIVEN_BACK), e.message);
    assert.match(e.message, /none of the 2 specialist passes returned a report/);
    const now = new Date().toISOString();
    const { tries, d } = retried(e, now);
    assert.deepEqual(d, { type: "backoff", until: now, infraFailures: tries.infra }, "rebound at once, counted toward no bound");
  });
}

test("a review where one pass was given back and another failed on its call keeps the counted end", async () => {
  const e = await endOf(["back", "fail"], true);
  assert.ok(!e.message.startsWith(GIVEN_BACK), e.message);
  assert.ok(e.message.startsWith("none of the 2 specialist passes"), e.message);
  const { d } = retried(e, new Date().toISOString());
  assert.equal(d.type, "cannot", "it counts toward the infra bound");
});

test("a review where one pass was given back and another was cut at the time limit keeps the counted end", async () => {
  const e = await endOf(["back", "stuck"], true);
  assert.ok(!e.message.startsWith(GIVEN_BACK), e.message);
  assert.match(e.message, /^none of the 2 specialist passes returned a report \(1 cut at the time limit\)/);
  const { d } = retried(e, new Date().toISOString());
  assert.equal(d.type, "cannot", "it counts toward the infra bound");
});
