// A review's parallel specialist passes run against a time bound (src/task/review/variant.ts PASSES_WAIT_MS, PASS_STRAGGLER_MS):
// a sibling pass whose turn never returns is cut, named by what it was waiting on (PassContext.stalled), and its call withdrawn
// (PassContext.withdraw), and the review goes on with the passes that finished; with none reporting it fails naming each pass.
// A pass cut at the bound does not count toward the rule that most passes failing fails the review.
import assert from "node:assert/strict";
import { test } from "node:test";
import { endRun, insertRun, insertTask, triesAt } from "../src/data/task/index.ts";
import { writeSetting } from "../src/data/control/index.ts";
import { InfraError } from "../src/effects/infra.ts";
import { triesKey } from "../src/item/contract.ts";
import { GIVEN_BACK, type KindModule, type PassCall, type PassContext, type SessionInput, type SessionReport, type Task } from "../src/task/contract.ts";
import { resetTries, retryRule } from "../src/task/retry.ts";
import type { TurnAs } from "../src/task/session.ts";
import { reviewPasses, type PassBounds } from "../src/task/review/variant.ts";
import { REVIEW_LENSES } from "../src/prompts/tasks.ts";
import type { Db } from "../src/db/index.ts";
import { testDatabase } from "./test-db.ts";

const HEAD = "1".repeat(40);
const BOUNDS: PassBounds = { waitMs: 300, stragglerMs: 50, settleMs: 2000 };
const STALL = "its last workspace tool call (shell) was running for 20 min";
const diff = "diff --git a/src/a.rs b/src/a.rs\n--- a/src/a.rs\n+++ b/src/a.rs\n@@ -1 +1 @@\n-old\n+new\n";

const base: KindModule = {
  kind: "review", seed: () => ({ at: "head", ref: null }), prompt: () => "review", scopeSentence: () => null,
  end: (_t, r) => ({ end: "outcome", outcome: r.outcome, result: { summary: r.summary } }) as never,
};

/** A pass's turn: `report` gives candidates, `fail` fails its call, `given-back` loses its runner, `stuck` never returns until its call is withdrawn. */
type Behaviour = "report" | "fail" | "given-back" | "stuck";

async function setup(passes: number): Promise<{ db: Db; task: Task; close: () => Promise<void> }> {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  await writeSetting(db, "review_variant", JSON.stringify({ preset: "arm-c", specialists: { count: passes }, parallel: true }));
  const task = await insertTask(db, { item: { repo: "demo", number: 9 }, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD }, "2026-01-01T00:00:00Z");
  return { db, task, close: async () => await t.close() };
}

/** A pass context whose pass n behaves as `of[n]`, with what it saw: the keys withdrawn, the stuck turns still open, the state saved. */
function context(task: Task, of: readonly Behaviour[]) {
  const input: SessionInput = { task, item: { title: "Change", body: "", comments: [] }, diff, ciLogs: [], instruction: "", parts: [], ownerStatements: [], earlier: null, context: null };
  const hung = new Map<string, (e: Error) => void>();
  const seen = { withdrawn: [] as string[], open: 0, saved: null as unknown };
  const c: PassContext = {
    task, input, saved: null,
    save: async (s) => { seen.saved = structuredClone(s); },
    place: async () => {},
    treeChanged: () => false,
    stalled: async (key) => (hung.has(key) ? STALL : null),
    withdraw: async (keys, reason) => {
      for (const k of keys) {
        seen.withdrawn.push(k);
        hung.get(k)?.(new InfraError("call", `call failed: ${reason}`));
      }
    },
    turn: async (_prompt: string, as: TurnAs, _resume?: string | null, o?: { sibling?: boolean; key?: string }) => {
      assert.equal(o?.sibling, true, "parallel passes are sibling calls");
      const n = Number(o!.key!.split(" ")[1]);
      const b = of[n]!;
      if (b === "fail") throw new InfraError("call", "call 7 failed: the helper crashed");
      if (b === "given-back") throw new InfraError("runner", `${GIVEN_BACK} no Task Runner can take the pass now`);
      if (b === "stuck") {
        seen.open++;
        return await new Promise<never>((_, reject) => { hung.set(o!.key!, (e) => { seen.open--; hung.delete(o!.key!); reject(e); }); });
      }
      const report = { outcome: "replied", summary: "pass", candidates: [{ title: `Defect seen by pass ${n}`, detail: "d", file: "src/a.rs", line: 1 + 20 * n }] };
      return { callId: String(100 + n), report: report as unknown as SessionReport, cost: 0.01, model: as.model, ms: 5 };
    },
  };
  return { c, seen };
}

const callsOf = (saved: unknown): PassCall[] => (saved as { merged: { calls: PassCall[] } }).merged.calls;

test("a stuck sibling pass is cut at the bound, named and withdrawn, and the review goes on with the passes that finished", async () => {
  const { db, task, close } = await setup(3);
  const { c, seen } = context(task, ["report", "report", "stuck"]);
  const plan = await reviewPasses(db, c, base, BOUNDS);
  assert.ok(plan && "prompt" in plan, "the review goes on to the integrator");
  assert.deepEqual(seen.withdrawn, ["pass 2"], "only the stuck pass's call is withdrawn");
  assert.equal(seen.open, 0, "the withdrawn turn ended before the integrator's turn");
  const calls = callsOf(seen.saved);
  assert.equal(calls.length, 3);
  assert.ok(calls[2]!.late, "the cut pass is marked late on the record");
  assert.ok(calls[2]!.error?.includes(STALL), `the cut pass is named by what it waited on: ${calls[2]!.error}`);
  assert.ok(!calls[0]!.late && calls[0]!.candidates === 1 && calls[1]!.candidates === 1, "the finished passes keep their candidates");
  assert.ok(plan.prompt.includes("Defect seen by pass 0") && plan.prompt.includes("Defect seen by pass 1"));
  const cut = plan.prompt.slice(plan.prompt.indexOf("did not finish"));
  assert.ok(plan.prompt.includes("did not finish") && cut.includes(REVIEW_LENSES[2]!), "the integrator is told which lens got no candidates");
  await close();
});

test("with every pass stuck the review fails naming each pass and what it waited on", async () => {
  const { db, task, close } = await setup(2);
  const { c, seen } = context(task, ["stuck", "stuck"]);
  await assert.rejects(reviewPasses(db, c, base, BOUNDS), (e: unknown) => {
    assert.ok(e instanceof InfraError && e.layer === "call");
    assert.match(e.message, /pass 1 \(.*\): did not finish within .*its last workspace tool call \(shell\)/);
    assert.match(e.message, /pass 2 \(.*\): did not finish within/);
    return true;
  });
  assert.deepEqual(seen.withdrawn.sort(), ["pass 0", "pass 1"]);
  assert.equal(seen.open, 0, "no pass runs on after the review failed");
  await close();
});

test("passes cut at the bound do not count toward the rule that most failed passes fail the review", async () => {
  const { db, task, close } = await setup(4);
  const { c, seen } = context(task, ["report", "fail", "stuck", "stuck"]);
  const plan = await reviewPasses(db, c, base, BOUNDS);
  assert.ok(plan && "prompt" in plan, "one reporting pass and one failed one: the review goes on");
  const calls = callsOf(seen.saved);
  assert.ok(calls[1]!.error && !calls[1]!.late, "the failed pass stays a failure, not a late pass");
  assert.equal(calls.filter((x) => x.late).length, 2);
  await close();
});

test("when every specialist pass is given back, the error keeps GIVEN_BACK so retryRule rebinds at once without counting infra", async () => {
  const { db, task, close } = await setup(2);
  const { c } = context(task, ["given-back", "given-back"]);
  let caught: unknown;
  try {
    await reviewPasses(db, c, base, BOUNDS);
    assert.fail("expected reviewPasses to throw");
  } catch (e) {
    caught = e;
  }
  assert.ok(caught instanceof InfraError && caught.layer === "runner");
  assert.ok(caught.message.startsWith(GIVEN_BACK), caught.message);
  const now = "2026-01-01T00:05:00Z";
  const end = { end: "infra" as const, layer: caught.layer, error: caught.message };
  const run = await insertRun(db, { taskId: task.id, try: 1, runner: { login: "alice", helper: null }, callId: null, workspaceId: null, claimedAt: "2026-01-01T00:01:00Z" });
  await endRun(db, run.id, end, { at: now });
  const tries = (await triesAt(db, task.item, HEAD, null, null))[triesKey("review", "full")] ?? resetTries(HEAD, null);
  assert.equal(tries.infra, 0, "a given-back specialist failure is not counted in infra");
  assert.equal(tries.sameInfra, undefined, "nor in sameInfra");
  assert.deepEqual(retryRule(tries, end, now), { type: "backoff", until: now, infraFailures: 0 });

  // A mix with a cut or non-given-back pass does not get the GIVEN_BACK prefix.
  for (const mix of [["given-back", "stuck"], ["given-back", "fail"]] as const) {
    const { c: c2 } = context(task, mix);
    await assert.rejects(reviewPasses(db, c2, base, BOUNDS), (e: unknown) => {
      assert.ok(e instanceof InfraError && !e.message.startsWith(GIVEN_BACK), String(e));
      return true;
    });
  }
  await close();
});
