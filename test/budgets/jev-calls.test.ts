// The round-trip budgets of Jev calls' bookkeeping (src/classify/run.ts askJev): the run record, its usage, Jev's state and the
// answers a step keeps. A classify chunk (runJev) and a tiered step's Jev pass (runTiered, the priority step) each ask Jev once per
// item through a fake `jev`, and record their calls, usage and answers once per chunk: no statement per call. The duplicate check's
// Jev requests (checkPairs) store their pairs' verdicts SAVE_EVERY requests at a time.
//
// A call reads the prompts' change counter where no read of it is under way on SQLite, which has no notifications
// (src/data/prompts/active.ts ensurePrompts): calls running side by side share one read. Postgres reads nothing between
// notifications, so a call costs it no round trip. Each further batch of SAVE_EVERY duplicate requests costs its store's write.
import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { runJev, setRunner } from "../../src/classify/run.ts";
import { runTiered } from "../../src/agents/step.ts";
import { PRIORITY } from "../../src/agents/steps.ts";
import { checkPairs, defaultCheckDeps, type PairKey } from "../../src/dupes/check.ts";
import { ROUND_FLUSH_AT } from "../../src/agents/runs.ts";
import { fillEmbedHashes } from "../../src/itemhash.ts";
import { connectDb } from "../helpers/raw-db.ts";
import { tmpdir, world } from "../world-db.ts";
import { ensurePrompts } from "../../src/data/prompts/index.ts";
import type { Db } from "../../src/db/index.ts";
import { asJob, expectBudget } from "./budget.ts";

/** Statements a call may add: its share of a read of the prompts' counter on SQLite (see above), one per few calls running side by side. */
const PER_CALL = 0.5;

/**
 * Warms a measured handle as a running service has it: its listening connection hears the prompts' notifications, so the prompt
 * cache needs no read between them (Postgres; SQLite has none).
 */
async function warm(db: Db): Promise<void> {
  const sub = db.listen("prompts", () => {}, { background: true });
  for (let i = 0; sub && !sub.listening() && i < 250; i++) await new Promise((r) => setTimeout(r, 20));
  sub?.off();
  await ensurePrompts(db);
}

let restore: (() => void) | null = null;
afterEach(() => { restore?.(); restore = null; });

/** A `jev` that answers every request at once with `answers` and a usage field. */
const fakeJev = (answers: unknown): void => {
  restore = setRunner(async () => ({ code: 0, stderr: "", stdout: JSON.stringify({ answers, usage: { input_tokens: 10, output_tokens: 1 } }) }));
};

const item = (number: number) => ({ repo: "a", number, kind: "issue" as const, title: `t${number}`, body: "b", lines_changed: null, files_changed: null, author_association: null });

async function fresh(name: string) {
  const file = join(tmpdir(name), "t.db");
  return { file, db: await connectDb(file) };
}

test("a classify chunk records its Jev calls once per chunk", async () => {
  fakeJev({ type: { choice: "bugfix", confidence: 0.9, probabilities: { bugfix: 0.9, feature: 0.1 } }, security: { noul: 0.1 }, needs_decision: { noul: 0.1 } });
  await expectBudget("jev classify chunk", async (k) => {
    const { db, file } = await fresh("budget-jev-classify");
    const items = Array.from({ length: k }, (_, i) => item(i + 1));
    return {
      db, file, close: () => db.close(), warm,
      run: async (on) => {
        const r = await asJob(on, () => runJev(on, "run1", items, 8));
        assert.equal(r.saved.size, k, "every verdict is saved");
      },
    };
  }, { perUnit: PER_CALL, tripsPerUnit: 0, chunk: ROUND_FLUSH_AT });
});

test("a tiered step's Jev pass records its calls and kept answers once per pass", async () => {
  fakeJev({ impact: { choice: "P2", probabilities: { P2: 0.97, P3: 0.03 } } });
  await expectBudget("jev tiered pass", async (k) => {
    const { db, file } = await fresh("budget-jev-tiered");
    const items = Array.from({ length: k }, (_, i) => ({ ...item(i + 1), hash: `h${i + 1}` }));
    return {
      db, file, close: () => db.close(), warm,
      run: async (on) => {
        const r = await asJob(on, () => runTiered(on, PRIORITY, items, { jevWidth: 8 }));
        assert.equal([...r.jev.values()].filter((v) => v !== null).length, k, "Jev answers every item");
        assert.equal(r.asked.size, 0, "and is sure of each, so Haiku is not asked");
      },
    };
  }, { perUnit: PER_CALL, tripsPerUnit: 0, chunk: ROUND_FLUSH_AT });
});

/** Jev requests whose verdicts the duplicate check stores in one write (src/dupes/check.ts SAVE_EVERY). */
const SAVE_EVERY = 50;

test("the duplicate check records its Jev requests and stores their verdicts a batch of requests at a time", async () => {
  // Jev is sure no pair is a duplicate.
  const answers = Object.fromEntries(Array.from({ length: 2 * 100 + 2 }, (_, i) => [`same_${i + 1}`, { noul: 0.02 }]));
  fakeJev(answers);
  await expectBudget("jev dupes check", async (k) => {
    let w = await (await world()).repo();
    for (let n = 1; n <= 2 * k; n++) w = await w.issue(n, { title: `crash ${n}` });
    await fillEmbedHashes(w.db);
    const hashes = new Map((await w.db.all(w.db.k.selectFrom("items").select(["number", "embed_hash"]).where("repo", "=", "app"))).map((r) => [Number(r.number), r.embed_hash!]));
    const keys: PairKey[] = Array.from({ length: k }, (_, i) => ({ repo: "app", a: 2 * i + 1, b: 2 * i + 2, a_hash: hashes.get(2 * i + 1)!, b_hash: hashes.get(2 * i + 2)!, similarity: 0.9 }));
    return {
      db: w.db, file: w.file, warm,
      run: async (on) => {
        const c = await asJob(on, () => checkPairs(on, keys, defaultCheckDeps(on)));
        assert.equal(c.checked, k, "every pair gets a verdict");
      },
    };
  }, { perUnit: PER_CALL, tripsPerUnit: 0, chunk: SAVE_EVERY, perChunk: 3 });
});
