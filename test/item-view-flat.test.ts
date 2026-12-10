// views() reads each of its inputs once per chunk of up to a hundred items: a dozen items (one chunk) cost no more statements
// than two, with or without their history, and each view still shows what was seeded for its own item.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { views } from "../src/item/view.ts";
import type { ItemKey } from "../src/item/contract.ts";
import { expectFlat } from "./helpers/query-count.ts";
import { T0, world, type World } from "./world-db.ts";

let current: World[] = [];
afterEach(() => { for (const w of current) w.close(); current = []; });

const BREAK = { consumer: "texturecraft", uses: 2 };
const PLAN = { approach: "Read each input once.", files: [], tests: [], risks: [], size: "S" };

/** A PR's parts: the first suggests the title the PR already has (the view drops its suggestion), the second a new one. */
const partsOf = (n: number) => [
  { n: 1, title: "Name it", source: "review", blocking: false, state: "listed", suggested: { title: `PR ${n}`, edits: [] } },
  { n: 2, title: "Rename it", source: "review", blocking: false, state: "listed", suggested: { title: `Better PR ${n}`, edits: [] } },
];

/**
 * Items 1..n of repo "app", issues (odd) and PRs (even) in turn. Each issue names the PR after it as its implementation, has a
 * done plan and an open question, and is working: a running plan task whose open run (runner `lee<n>`) holds a workspace of its
 * own, bound to a leased call of its session and a read-only sibling call. Each PR is idle with no goal, has done full reviews at
 * its head, the newer listing breaks on PR 2, 6, 10 and none on the others, and two parts with suggested titles (partsOf). Every
 * item has a history line.
 */
async function seed(n: number): Promise<World> {
  const w = await (await world()).repo();
  current.push(w);
  const run = (sql: string, ...args: (string | number | null)[]) => w.db.prepare(sql).run(...args);
  const call = async (state: string, workspace: number | null) => Number((await w.db.prepare(`INSERT INTO remote_calls (step, stage, prompt_id, prompt_version, tier, effort, asked_model, bundle, state, repo, since, seen_at, queued_since, max_attempts, timeout_ms, workspace_id)
    VALUES ('plan', 1, 'p', '1', 'top', 'high', 'opus', '{}', ?, 'app', 0, 0, 0, 2, 60000, ?) RETURNING id`).get(state, workspace))!.id);
  await run("INSERT INTO build_envs (id, label, kind, enabled, slots, key_hash, created_at) VALUES ('pods', 'Pods', 'remote', 1, 2, 'k', ?)", T0);
  for (let i = 1; i <= n; i++) {
    if (i % 2) {
      await w.issue(i);
      await run("INSERT INTO item_state (repo, number, kind, state, goal, pr_number, started_by, started_at, started_via, updated_at) VALUES ('app', ?, 'issue', 'working', 'implement', ?, 'op', ?, 'github', ?)",
        i, i + 1, T0, T0);
      await run("INSERT INTO tasks (repo, number, kind, requested_by, requested_via, state, outcome, result, created_at, ended_at) VALUES ('app', ?, 'plan', 'op', 'github', 'done', 'replied', ?, ?, ?)",
        i, JSON.stringify({ summary: "planned", plan: PLAN }), T0, T0);
      await run("INSERT INTO questions (repo, number, kind, text, recommendation, cause, asked_at, inbox, state) VALUES ('app', ?, 'decision', 'Which way?', '[]', '{}', ?, '[\"op\"]', 'open')", i, T0);
      const ws = Number((await w.db.prepare("INSERT INTO workspaces (repo, base_sha, env_id, state, state_at, created_at, updated_at) VALUES ('app', 'b', 'pods', 'live', ?, ?, ?) RETURNING id").get(T0, T0, T0))!.id);
      await run("UPDATE workspaces SET remote_call_id = ? WHERE id = ?", await call("leased", null), ws);
      await call("leased", ws);
      const task = await w.db.prepare("INSERT INTO tasks (repo, number, kind, requested_by, requested_via, state, created_at) VALUES ('app', ?, 'plan', 'op', 'github', 'running', ?) RETURNING id").get(i, T0);
      await run("INSERT INTO task_runs (task_id, try, runner_login, claimed_at, workspace_id, turns, cost) VALUES (?, 1, ?, ?, ?, 0, 0)", Number(task!.id), `lee${i}`, T0, String(ws));
    } else {
      await w.pr(i);
      await run("INSERT INTO item_state (repo, number, kind, state, parts, updated_at) VALUES ('app', ?, 'pr', 'idle', ?, ?)", i, JSON.stringify(partsOf(i)), T0);
      // Two full reviews at its head: the newer one's breaks are shown, on every other PR none.
      const review = "INSERT INTO tasks (repo, number, kind, scope, requested_by, requested_via, head_at_start, state, outcome, result, created_at, ended_at) VALUES ('app', ?, 'review', 'full', 'op', 'github', ?, 'done', 'replied', ?, ?, ?)";
      const said = [JSON.stringify({ summary: "reviewed" }), JSON.stringify({ summary: "reviewed", breaks: [BREAK] })];
      for (const result of i % 4 ? said : said.reverse()) await run(review, i, `sha${i}`, result, T0, T0);
    }
    await run("INSERT INTO item_events (repo, number, at, kind, actor, via, state_after, line) VALUES ('app', ?, ?, 'command', 'op', 'github', 'idle', ?)", i, T0, `line of ${i}`);
  }
  return w;
}

const keys = (n: number): ItemKey[] => Array.from({ length: n }, (_, i) => ({ repo: "app", number: i + 1 }));

for (const history of [true, false]) {
  test(`views() of a dozen items costs no more statements than of two (history ${history ? "on" : "off"})`, async () => {
    let shown: Awaited<ReturnType<typeof views>> = new Map();
    await expectFlat(async (size) => {
      const w = await seed(size);
      return { db: w.db, run: async () => { shown = await views(w.db, keys(size), history ? {} : { history: false }); } };
    }, 2, 12);
    // The views of the large run: each keeps its own item's inputs.
    assert.equal(shown.size, 12);
    for (const [id, v] of shown) {
      const n = v.item.number;
      if (v.kind === "issue") {
        assert.deepEqual(v.link, { repo: "app", number: n + 1 }, `${id} links its PR`);
        assert.equal(v.plan?.plan.approach, PLAN.approach, `${id} shows its plan`);
        assert.equal(v.question?.text, "Which way?", `${id} shows its question`);
        assert.equal(v.task?.runner, `lee${n}`, `${id} shows its own run's runner`);
      } else {
        assert.deepEqual(v.link, { repo: "app", number: n - 1 }, `${id} links the issue it implements`);
        assert.equal(v.reviewed, true, `${id} was fully reviewed at its head`);
        assert.equal(v.question, null);
        assert.deepEqual(v.breaks, n % 4 ? [BREAK] : null, `${id} shows the breaks of its newest review only`);
        assert.deepEqual(v.parts.map((p) => p.suggested?.title ?? null), [null, `Better PR ${n}`], `${id} keeps only the suggestion its own title does not say`);
        assert.equal(v.task, null);
      }
      assert.deepEqual(v.history.map((h) => h.line), history ? [`line of ${n}`] : [], `${id} shows its own history only when asked`);
    }
  });
}
