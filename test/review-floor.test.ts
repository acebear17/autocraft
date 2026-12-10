// The auto plan past its small tier (src/task/review/variant.ts AUTO): its passes are told to mark style-only points minor, those
// candidates are dropped and counted before the merge so the integrator never reads them, and the integrator only checks the
// candidates, without a review of its own.
import assert from "node:assert/strict";
import { test } from "node:test";
import { insertTask } from "../src/data/task/index.ts";
import type { KindModule, PassContext, ReviewPasses, SessionInput, SessionReport, Task } from "../src/task/contract.ts";
import { TURN_CALL, type TurnAs } from "../src/task/session.ts";
import { writeSetting } from "../src/data/control/index.ts";
import { candidatesOf, candidatesSection, reviewPasses } from "../src/task/review/variant.ts";
import { testDatabase } from "./test-db.ts";

const HEAD = "1".repeat(40);
const hunk = (path: string, n: number): string => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,0 +1,${n} @@\n${"+let x = 1;\n".repeat(n)}`;
const NORMAL = hunk("src/a.rs", 300) + hunk("src/b.rs", 300);
const SMALL = hunk("src/a.rs", 20);

const base: KindModule = {
  kind: "review", seed: () => ({ at: "head", ref: null }), prompt: () => "review", scopeSentence: () => null,
  end: (_t, r) => ({ end: "outcome", outcome: r.outcome, result: { summary: r.summary } }) as never,
};

const REAL = "Row index read past the end";
const STYLE = "Variable name says rows but holds columns";
const CLASSED = "Hardcoded signing key in source";

function context(task: Task, diff: string, opts: { styleOnly?: boolean } = {}) {
  const input: SessionInput = { task, item: { title: "Change", body: "", comments: [] }, diff, ciLogs: [], instruction: "", parts: [], ownerStatements: [], earlier: null, context: null };
  const prompts: string[] = [];
  const c: PassContext = {
    task, input, saved: null,
    save: async () => {},
    place: async () => {},
    treeChanged: () => false,
    stalled: async () => null,
    withdraw: async () => {},
    turn: async (prompt: string, as: TurnAs, _resume?: string | null, o?: { sibling?: boolean; key?: string }) => {
      prompts.push(prompt);
      const n = Number(o!.key!.split(" ")[1]);
      // Every pass reports the style point as minor (with styleOnly, nothing else); the first also reports the real defect, the second the same defect unmarked.
      const candidates = opts.styleOnly ? [{ title: STYLE, detail: "naming", file: "src/b.rs", line: 40, minor: true }] : [
        { title: STYLE, detail: "naming", file: "src/b.rs", line: 40, minor: true },
        ...(n === 0 ? [{ title: REAL, detail: "the loop reads rows[len]", file: "src/a.rs", line: 10 }] : []),
        // A minor mark on a candidate the pass also classed as blocking does not drop it.
        ...(n === 0 ? [{ title: CLASSED, detail: "key in source", file: "src/c.rs", line: 5, class: "security", minor: true }] : []),
        ...(n === 1 ? [{ title: "Off by one: row index read past the end", detail: "rows[len]", file: "src/a.rs", line: 11 }] : []),
      ];
      return { callId: String(100 + n), report: { outcome: "replied", summary: "pass", candidates } as unknown as SessionReport, cost: 0.01, model: as.model, ms: 5 };
    },
  };
  return { c, prompts };
}

async function setup() {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  const task = await insertTask(db, { item: { repo: "demo", number: 9 }, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD }, "2026-01-01T00:00:00Z");
  return { db, task, close: async () => await t.close() };
}

test("under the auto plan minor candidates are dropped before the merge and the integrator only checks the rest", async () => {
  const { db, task, close } = await setup();
  try {
    const { c, prompts } = context(task, NORMAL);
    const plan = await reviewPasses(db, c, base);
    assert.ok(plan && "prompt" in plan, "a normal-size change goes to the integrator");
    assert.ok(prompts.length > 1 && prompts.every((p) => p.includes('"minor": true')), "every pass is told to mark style-only points minor");
    assert.ok(!plan.prompt.includes(STYLE), "the style-only candidate never reaches the integrator");
    assert.ok(plan.prompt.includes("read past the end"), "the real defect does");
    assert.ok(plan.prompt.includes(CLASSED), "a minor candidate that also has a class is kept");
    assert.ok(plan.prompt.includes("Do not review beyond the candidates"), "the integrator has no review of its own");
    assert.equal(plan.as?.model, "opus");
    const end = plan.finish!({ end: "outcome", outcome: "replied", result: { summary: "s" } } as never);
    const record = (end as { result: { passes: ReviewPasses } }).result.passes;
    assert.equal(record.floored, prompts.length, "each pass's minor candidate is counted as floored");
    assert.ok(record.flooredCandidates?.every((x) => x.title === STYLE && x.file === "src/b.rs"), "what the floor dropped is kept by title and place");
    assert.equal(record.flooredCandidates?.length, record.floored);
    assert.ok(record.checked! >= 1 && record.checked === record.candidates - record.cut, "the record counts the candidates given to the integrator");
  } finally {
    await close();
  }
});

test("an integrator without its own pass and with every candidate floored gets fewer turns than a full session", async () => {
  const { db, task, close } = await setup();
  try {
    const { c, prompts } = context(task, NORMAL, { styleOnly: true });
    const plan = await reviewPasses(db, c, base);
    assert.ok(plan && "prompt" in plan, "a normal-size change goes to the integrator");
    assert.ok(prompts.length > 1, "the passes ran");
    const end = plan.finish!({ end: "outcome", outcome: "replied", result: { summary: "s" } } as never);
    const record = (end as { result: { passes: ReviewPasses } }).result.passes;
    assert.equal(record.checked, 0, "the floor left no candidate to check");
    assert.ok(plan.as?.maxTurns !== undefined && plan.as.maxTurns < TURN_CALL.maxTurns, "the call is not sized for a review of its own");
  } finally {
    await close();
  }
});

test("an integrator with its own pass keeps the full session's turns", async () => {
  const { db, task, close } = await setup();
  try {
    await writeSetting(db, "review_variant", JSON.stringify({ preset: "arm-c", specialists: { count: 2 }, parallel: true }));
    const { c } = context(task, NORMAL);
    const plan = await reviewPasses(db, c, base);
    assert.ok(plan && "prompt" in plan);
    assert.ok(plan.prompt.includes("Also review the change yourself"), "the variant has the own pass");
    const end = plan.finish!({ end: "outcome", outcome: "replied", result: { summary: "s" } } as never);
    const record = (end as { result: { passes: ReviewPasses } }).result.passes;
    assert.ok(record.checked! >= 1);
    assert.ok(plan.as?.maxTurns !== undefined && plan.as.maxTurns > TURN_CALL.maxTurns, "the full budget, and more for the candidates");
  } finally {
    await close();
  }
});

test("a small change under the auto plan stays one review without passes", async () => {
  const { db, task, close } = await setup();
  try {
    const { c, prompts } = context(task, SMALL);
    const plan = await reviewPasses(db, c, base);
    assert.ok(plan && "prompt" in plan);
    assert.equal(prompts.length, 0, "no pass runs");
    assert.equal(plan.prompt, "review", "the small tier keeps the review kind's own prompt");
  } finally {
    await close();
  }
});

test("a pass's minor mark is kept on its candidate, and only a true one counts", () => {
  const got = candidatesOf([{ title: "a", detail: "", minor: true }, { title: "b", detail: "", minor: "yes" }, { title: "c", detail: "" }]);
  assert.deepEqual(got.map((x) => x.minor), [true, undefined, undefined]);
});

test("an empty list after the floor is not called passes that reported nothing", () => {
  const section = candidatesSection([], 0, 3, false, [], [], [], 0, 4);
  assert.ok(section.includes("4 candidates") && !section.includes("reported no candidates"), "the section says the floor left none");
});
