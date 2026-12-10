// loadFactsMany reads each item's own records (tasks, runs, questions, effects, comment stats) with set queries over all its
// items: those statements do not grow with the items, and each item's facts are the ones loadFacts gives it alone. Reads
// that go per repo (the CI times) or per red PR (noNew) are not covered: the fixture has one repo and green CI.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { installFactsDeps, loadFacts, loadFactsMany } from "../src/item/facts.ts";
import { applyPlan, planOn } from "../src/item/apply-plan.ts";
import { insertTask } from "../src/data/task/index.ts";
import { answerQuestion, loadQuestion, openQuestion } from "../src/data/item/index.ts";
import { measure } from "./helpers/query-count.ts";
import type { ItemKey } from "../src/item/contract.ts";
import { expectFlat } from "./helpers/query-count.ts";
import { T0, T1, world, type World } from "./world-db.ts";

const at = (min: number): string => new Date(Date.parse(T0) + min * 60_000).toISOString();

let current: World[] = [];
afterEach(() => { for (const w of current) w.close(); current = []; installFactsDeps({}); });

/**
 * Tracked repo "app" with open PRs 1..n, each by its own author, with goal merge and a comment by its author (and one by
 * someone else). Every other PR has a CI fix at its head with a failed run, an open question and an effect; every third came
 * from an older head through AutoCraft's own update, with a not-the-PR's CI fix at that older head; every fourth has its
 * tries reset (at(5)) after a failed CI fix at its head, which the reset leaves out of the count.
 */
async function setup(n: number): Promise<World> {
  const w = await (await world()).repo();
  current.push(w);
  installFactsDeps({ sensitive: async () => [] });
  const run = (sql: string, ...args: (string | number | null)[]) => w.db.prepare(sql).run(...args);
  for (let i = 1; i <= n; i++) {
    const head = `${i}`.padEnd(40, "a"), older = `${i}`.padEnd(40, "b"), author = `dev${i}`;
    await w.pr(i, { head, author });
    await run(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, approved_via, tries_since, updated_at)
      VALUES ('app', ?, 'pr', 'working', 'merge', 'op', ?, 'github', ?, ?)`, i, T0, i % 4 === 0 ? at(5) : null, T0);
    await run("INSERT INTO comments (repo, number, id, kind, author, created_at, body, url) VALUES ('app', ?, ?, 'comment', ?, ?, ?, ?)", i, `C_${i}_a`, author, at(i), `Comment ${i}`, i % 2 ? `https://x/${i}` : null);
    await run("INSERT INTO comments (repo, number, id, kind, author, created_at, body) VALUES ('app', ?, ?, 'comment', 'other', ?, 'Looks fine.')", i, `C_${i}_o`, at(i + 1));
    if (i % 3 === 0) {
      // AutoCraft's own update moved the PR from `older` to `head`; the CI fix at `older` found the failure not the PR's.
      await run(`INSERT INTO tasks (repo, number, kind, pushes, trigger, head_at_start, state, outcome, result, created_at, ended_at)
        VALUES ('app', ?, 'ci-fix', 1, '{"failingTests":["t1"]}', ?, 'done', 'nothing-to-do', '{"notThePrs":true}', ?, ?)`, i, older, at(1), at(2));
      await run(`INSERT INTO tasks (repo, number, kind, pushes, trigger, head_at_start, state, outcome, pushed_head, created_at, ended_at)
        VALUES ('app', ?, 'update', 1, '{"notOurs":{"main":"m1"}}', ?, 'done', 'pushed', ?, ?, ?)`, i, older, head, at(3), at(4));
    }
    if (i % 4 === 0) {
      // Before the reset: outside the item's `since` window, so it does not count.
      await run(`INSERT INTO tasks (repo, number, kind, pushes, trigger, head_at_start, state, outcome, tries, created_at, ended_at)
        VALUES ('app', ?, 'ci-fix', 1, '{}', ?, 'done', 'failed', 1, ?, ?)`, i, head, at(1), at(2));
    }
    if (i % 2 === 0) {
      const id = Number(((await w.db.prepare(`INSERT INTO tasks (repo, number, kind, pushes, trigger, head_at_start, state, outcome, tries, created_at, ended_at)
        VALUES ('app', ?, 'ci-fix', 1, '{}', ?, 'done', 'failed', 1, ?, ?) RETURNING id`).get(i, head, at(6), at(8))) as { id: number | string }).id);
      await run(`INSERT INTO task_runs (task_id, try, runner_login, claimed_at, ended_at, end_kind, outcome, turns, cost) VALUES (?, 1, 'op', ?, ?, 'outcome', 'failed', 1, 0)`, id, at(6), at(7));
      await run(`INSERT INTO task_runs (task_id, try, runner_login, claimed_at, ended_at, end_kind, layer, error, turns, cost) VALUES (?, 2, 'op', ?, ?, 'infra', 'pod', 'no pod', 0, 0)`, id, at(7), at(8));
      await run("INSERT INTO questions (repo, number, kind, text, recommendation, cause, asked_at, inbox, state) VALUES ('app', ?, 'decision', 'Merge?', '[]', '{}', ?, '[]', 'open')", i, at(9));
      await run("INSERT INTO effects (repo, number, kind, payload, state, next_at, created_at) VALUES ('app', ?, 'comment', '{}', 'pending', ?, ?)", i, at(9), at(9));
    }
  }
  return w;
}

const keys = (n: number): ItemKey[] => Array.from({ length: n }, (_, i) => ({ repo: "app", number: i + 1 }));

test("loading the facts of many items costs no more statements than of a few", async () => {
  await expectFlat(async (size) => {
    const w = await setup(size);
    return { db: w.db, run: async () => assert.equal((await loadFactsMany(w.db, keys(size), T1)).size, size) };
  }, 2, 12);
});

test("each item's facts from loadFactsMany are the ones loadFacts gives it alone", async () => {
  const n = 12;
  const w = await setup(n);
  const many = await loadFactsMany(w.db, keys(n), T1);
  for (const k of keys(n)) {
    const one = await loadFacts(w.db, k, T1);
    assert.ok(one, `facts of #${k.number}`);
    assert.deepEqual(many.get(`app#${k.number}`), one, `#${k.number}`);
  }
  // The set reads found what each item holds, not only what they share.
  const facts = (i: number) => many.get(`app#${i}`)! as unknown as { tries?: Record<string, { work: number; notOurs?: unknown[]; ownFrom?: string[] }>; question?: unknown };
  assert.ok(facts(2).question, "an item's open question");
  assert.equal(facts(1).question ?? null, null, "no question of another item");
  assert.ok((facts(2).tries?.["ci-fix"]?.work ?? 0) > 0, "the failed CI fix at the head counts");
  // #4 and #8 were reset after a failed CI fix at their head: only the one after the reset counts, as for #2 without a reset.
  const work = (i: number) => facts(i).tries?.["ci-fix"]?.work;
  assert.equal(work(4), work(2), "#4's CI fix before its reset is left out");
  assert.equal(work(8), work(2), "#8's CI fix before its reset is left out");
  assert.deepEqual(facts(3).tries?.update?.ownFrom, [`3`.padEnd(40, "b")], "the own update's chain");
  assert.ok(facts(6).tries?.["ci-fix"]?.notOurs?.length, "the not-the-PR's end carried from the older head");
});

for (const oneQuery of [false, true]) for (const many of [false, true]) {
  test(`an item's facts after its own writes, applied in memory, are the ones a full load gives${oneQuery ? ", with the facts statement" : ""}${many ? ", from a load of several items" : ""}`, async () => {
    const w = await setup(3);
    installFactsDeps({ sensitive: async () => [], oneQuery });
    const k = { repo: "app", number: 2 };
    // A load of several items (a page of events, src/item/batch.ts reduceBatch) applies each item's writes on the shared reads.
    const prior = many ? (await loadFactsMany(w.db, keys(3), T1)).get("app#2") : await loadFacts(w.db, k, T1);
    assert.ok(prior);
    // The step's own writes: a queued task and the question answered.
    const plan = planOn(prior.row);
    plan.inserted.push(await insertTask(w.db, { item: k, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: { login: "op", at: at(10), via: "github" }, headAtStart: null }, at(10)));
    const open = await openQuestion(w.db, k);
    assert.ok(open && (await answerQuestion(w.db, open.id, { login: "op", at: at(10), via: "github" }, "yes", [])));
    plan.questions.push((await loadQuestion(w.db, open.id))!);
    let after: Awaited<ReturnType<typeof applyPlan>> = null;
    const m = await measure(w.db, async () => { after = await applyPlan(w.db, prior, plan); });
    assert.ok(after, "only the item's own rows changed: the facts follow in memory");
    assert.equal(m.statements, 0, "applying the writes reads nothing");
    assert.notDeepEqual(after, prior, "the facts follow the writes");
    assert.deepEqual(after, await loadFacts(w.db, k, T1));
  });
}
