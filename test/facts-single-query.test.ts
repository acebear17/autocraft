// The single facts statement (src/data/item/facts-query.ts) must give the same facts as the loaders it stands for: each load here
// reads both ways in one snapshot (src/item/facts.ts shadowFacts) and compares what gather read and the facts assembled from it, over
// random histories through the core and over a fixture with the rarely filled rows.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { assertSameLoads, installFactsDeps, loadFactsMany, shadowFacts, type FactsLoad } from "../src/item/facts.ts";
import type { PrFacts } from "../src/item/contract.ts";
import { runHistory } from "./sim/property.ts";
import { CHECK, T0, T1, world, type World } from "./world-db.ts";

let current: World[] = [];
/** The pairs of loads the shadow check compared since `recordDiffs`: the check ran, whatever it found. */
let compared: { statements: FactsLoad; oneQuery: FactsLoad }[] = [];
afterEach(() => { for (const w of current) w.close(); current = []; compared = []; shadowFacts(null); installFactsDeps({}); });

/** Installs a shadow check that records each difference (a throw inside the core would only fail the step). */
function recordDiffs(): string[] {
  const diffs: string[] = [];
  compared = [];
  shadowFacts((a, b) => { compared.push({ statements: a, oneQuery: b }); try { assertSameLoads(a, b); } catch (e) { diffs.push((e as Error).message); } });
  return diffs;
}

for (const [seed, train] of [[3, false], [4, false], [7, false], [12, false], [21, true], [26, true]] as const) {
  test(`history ${seed}${train ? " on the train" : ""}: both ways load the same facts`, async () => {
    const diffs = recordDiffs();
    const r = await runHistory(seed, { train });
    assert.ok(r.moves > 0, "the history ran");
    // A load of the one-statement way that threw leaves a finding and no comparison.
    assert.deepEqual(r.findings, [], "the history found nothing wrong");
    assert.ok(compared.length > 0, "the two ways were compared");
    assert.deepEqual([...new Set(diffs)], []);
  });
}

test("both ways load the same facts for the rows few items have", async () => {
  const w = await (await world()).repo();
  current.push(w);
  installFactsDeps({ sensitive: async () => [], readHead: async () => ({ kind: "skip", why: "not read in this test" }) });
  const run = (sql: string, ...args: (string | number | null)[]) => w.db.prepare(sql).run(...args);
  const head = (n: number) => `${n}`.padEnd(40, "a");
  // PR 1: approved, carried from another author's PR, in an active batch, ejected from a car at its head, with more than 500 tasks.
  await w.pr(1, { head: head(1), author: "carrier", ci: "failure" });
  await run(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, approved_via, carried_from, tries_since, updated_at)
    VALUES ('app', 1, 'pr', 'working', 'merge', 'Op', ?, 'github', ?, ?, ?)`, T0, JSON.stringify({ item: { repo: "app", number: 9 }, author: "origin" }), T0, T0);
  await run("INSERT INTO repo_permissions (login, repo, permission, checked_at) VALUES ('op', 'app', 'write', ?)", T0);
  await run("INSERT INTO comments (repo, number, id, kind, author, created_at, body) VALUES ('app', 1, 'C1', 'comment', 'origin', ?, 'Still needed.')", T0);
  await run("INSERT INTO comments (repo, number, id, kind, author, created_at, body) VALUES ('app', 1, 'C2', 'comment', 'carrier', ?, 'Carried.')", T0);
  const batch = Number(((await w.db.prepare(`INSERT INTO merge_batches (repo, branch, state, base_sha, commit_sha, created_at, updated_at)
    VALUES ('app', 'car-1', 'building', 'b0', 'c1', ?, ?) RETURNING id`).get(T0, T0)) as { id: number | string }).id);
  await run("INSERT INTO merge_batch_prs (batch_id, number, head_oid, position) VALUES (?, 1, ?, 0)", batch, head(1));
  await run("INSERT INTO merge_ejections (repo, number, head, batch_id, at, source, reason) VALUES ('app', 1, ?, ?, ?, 'trace', 'broke the build')", head(1), batch, T1);
  await run("INSERT INTO landing_refusals (repo, number, head, why, detail, at) VALUES ('app', 1, ?, 'push-denied', 'protected', ?)", head(1), T0);
  await run("INSERT INTO ci_run_approvals (repo, number, head_oid, runs, approved, failed, checked_at) VALUES ('app', 1, ?, '[]', '[]', '{}', ?)", head(1), T0);
  await run("INSERT INTO own_pushes (repo, number, from_oid, to_oid, action, at) VALUES ('app', 1, 'f0', ?, 'fixup-push', ?)", head(1), T0);
  for (let i = 0; i < 520; i++) {
    await run(`INSERT INTO tasks (repo, number, kind, pushes, trigger, head_at_start, state, outcome, tries, created_at, ended_at)
      VALUES ('app', 1, ?, 1, '{}', ?, 'done', 'failed', 1, ?, ?)`, i % 2 ? "ci-fix" : "update", i % 3 ? head(1) : "f0", T0, T0);
  }
  await run("UPDATE tasks SET pushed_head = ? WHERE repo = 'app' AND number = 1 AND kind = 'update' AND head_at_start = 'f0'", head(1));
  // PR 2 pins PR 1 in its manifest (a dependant of PR 1); issue 3 is implemented by PR 2.
  await w.pr(2, { head: head(2) });
  await run("INSERT INTO item_state (repo, number, kind, state, updated_at) VALUES ('app', 2, 'pr', 'idle', ?)", T0);
  await run("INSERT INTO item_links (repo, number, on_repo, on_number, source, head, pin, at) VALUES ('app', 2, 'app', 1, 'manifest', ?, 'p1', ?)", head(2), T0);
  await w.issue(3);
  await run("INSERT INTO item_state (repo, number, kind, state, goal, pr_number, updated_at) VALUES ('app', 3, 'issue', 'working', 'merge', 2, ?)", T0);
  // The mirror's read marks, a quiet PR (PR 2 is a security finding's fix), the manifest pins of PR 2 and a repo's pin of another.
  await run("INSERT INTO item_reads (repo, number, synced_at) VALUES ('app', 1, ?)", T0);
  await run("INSERT INTO item_reads (repo, number, synced_at) VALUES ('app', 2, ?)", T0);
  await run(`INSERT INTO security_findings (repo, number, scan_id, area, title, severity, state, refs, reach, impact, fingerprint, fix_pr, created_at, updated_at)
    VALUES ('app', 1, 1, 'parser', 'A finding', 'low', 'landed', '[]', 'none', 'none', 'f1', 2, ?, ?)`, T0, T0);
  const pin = JSON.stringify([{ repo: "app", how: "rev", ref: null, commit: head(1), crates: ["core"], patch: false }]);
  await run("INSERT INTO pr_deps (repo, number, head, ecosystems, pins, read_at) VALUES ('app', 2, ?, '[\"cargo\"]', ?, ?)", head(2), pin, T0);
  await run("INSERT INTO repo_deps (repo, upstream, sha, pins, read_at) VALUES ('app', 'lib', 'b0', ?, ?)", pin, T0);
  const keys = [1, 2, 3].map((number) => ({ repo: "app", number }));
  const diffs = recordDiffs();
  const facts = await loadFactsMany(w.db, keys, T1);
  assert.equal(facts.size, 3, "every item has facts");
  // Each of those rows reached the one-statement way's load, so the comparison covers its decoders.
  const g = compared.at(-1)!.oneQuery.gathered!;
  assert.ok(g.commentStats.size > 0, "the carried PR's authors' comments");
  assert.ok(g.made.get("app#1")?.length, "the own push");
  assert.ok(g.approvals.size > 0, "the run approvals");
  assert.ok(g.ownTasks.get("app#1")!.length >= 500, "the task window");
  assert.ok(g.landings.size > 0, "the landing refusal");
  assert.ok(g.aloneOf.size > 0 && g.aloneBatches.size > 0, "the ejection and the car it names");
  assert.ok(g.dependents.size > 0, "the manifest dependant");
  assert.ok(g.perms.size > 0, "the approver's permission");
  assert.ok(g.reads.size > 0, "the read marks");
  assert.ok(g.quiet.size > 0, "the quiet PR");
  assert.ok(g.prDeps.size > 0, "the manifest pins");
  assert.ok(g.depRepos.size > 0, "the repo's pin of another repo");
  assert.deepEqual(diffs, []);
});

test("both ways load the same facts for the rare conditional reads", async () => {
  const w = await (await world()).repo();
  current.push(w);
  installFactsDeps({ sensitive: async () => [], readHead: async () => ({ kind: "skip", why: "not read in this test" }), tested: async () => null });
  const run = (sql: string, ...args: (string | number | null)[]) => w.db.prepare(sql).run(...args);
  const head = (n: number) => `${n}`.padEnd(40, "b");
  const failing = (name: string, conclusion = "failure") => JSON.stringify([{ name, state: "failure", status: "completed", conclusion }]);
  const state = (n: number, extra = "") => run(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, approved_via, updated_at${extra ? `, ${extra.split("=")[0]}` : ""})
    VALUES ('app', ?, 'pr', 'working', 'merge', 'op', ?, 'github', ?${extra ? ", ?" : ""})`, n, T0, T0, ...(extra ? [extra.slice(extra.indexOf("=") + 1)] : []));
  // The default branch: an older red head with stored failures, and a newer green one.
  const red = "d".repeat(40), cur = "c".repeat(40);
  await run(`INSERT INTO main_ci (repo, head_sha, branch, state, failing, checks, committed_at, first_seen_at, state_changed_at, updated_at, settled_state)
    VALUES ('app', ?, 'main', 'red', ?, '[]', ?, ?, ?, ?, NULL)`, red, JSON.stringify([{ name: CHECK }]), T0, T0, T0, T0);
  await run(`INSERT INTO main_ci (repo, head_sha, branch, state, failing, checks, committed_at, first_seen_at, state_changed_at, updated_at, settled_state)
    VALUES ('app', ?, 'main', 'green', '[]', '[]', ?, ?, ?, ?, NULL)`, cur, T1, T1, T1, T1);
  const keys = JSON.stringify({ [CHECK]: { steps: [], tests: ["t::a"], summary: null, bad: null, runId: 1 } });
  await run("INSERT INTO main_ci_failures (repo, head_sha, state, keys, reason, read_at) VALUES ('app', ?, 'read', ?, NULL, ?)", red, keys, T0);
  // PR 4: a red-main PR AutoCraft opened (its intent applied), whose targets are the red head's failures.
  await w.pr(4, { head: head(4), ci: "failure" });
  await run("UPDATE items SET head_ref = ?, head_repo = (SELECT owner || '/' || name FROM repos WHERE name = 'app') WHERE repo = 'app' AND number = 4", `autocraft/red-main-${red}`);
  await state(4);
  await run("INSERT INTO item_events (repo, number, at, kind, event_key, actor, via, data, state_before, state_after, line) VALUES ('app', 4, ?, 'command', 'red-main:intent:app#4', 'op', 'red-main', '{}', 'idle', 'working', 'Fix red main')", T0);
  // PR 5: a writer requested changes; each person's instructions on it.
  await w.pr(5, { head: head(5) });
  await state(5);
  await run("INSERT INTO review_gates (repo, number, blocked, by_login, read_at, failures, reviews) VALUES ('app', 5, 1, 'rev', ?, 0, ?)", T0, JSON.stringify([{ login: "rev", state: "CHANGES_REQUESTED", at: T0, id: 1 }]));
  await run("INSERT INTO item_events (repo, number, at, kind, event_key, actor, via, data, state_before, state_after, line) VALUES ('app', 5, ?, 'command', 'c5', 'op', 'github', ?, 'idle', 'working', 'merge')", T1, JSON.stringify({ by: { login: "op", at: T1 }, commands: [{ word: "merge" }] }));
  // PR 6: AutoCraft CI's own run at the head ended without running, on a build task that failed with no results.
  await w.pr(6, { head: head(6) });
  await run("UPDATE pr_checks SET overall = 'failure', checks = ? WHERE repo = 'app' AND number = 6", failing("AutoCraft CI", "cancelled"));
  await state(6);
  const task = Number(((await w.db.prepare(`INSERT INTO build_tasks (step, repo, number, head_sha, requires, plan, state, queued_at, ended_at, results)
    VALUES ('ci', 'app', 6, ?, '{}', '[]', 'failed', ?, ?, '[]') RETURNING id`).get(head(6), T0, T0)) as { id: number | string }).id);
  await run("INSERT INTO ci_runs (repo, number, head, task_id, attempts, state, conclusion, summary, created_at, ended_at) VALUES ('app', 6, ?, ?, 1, 'ended', 'cancelled', 'No pod.', ?, ?)", head(6), task, T0, T0);
  // PR 7: a fruitless restart of its CI, answered since.
  await w.pr(7, { head: head(7), ci: "pending" });
  await run("UPDATE pr_checks SET overall = 'none', checks = '[]' WHERE repo = 'app' AND number = 7");
  await state(7);
  await run("INSERT INTO effects (repo, number, kind, payload, state, next_at, created_at, done_at, result) VALUES ('app', 7, 'restart-ci', ?, 'done', ?, ?, ?, ?)",
    JSON.stringify({ kind: "restart-ci", item: { repo: "app", number: 7 }, head: head(7) }), T0, T0, T0, JSON.stringify({ runs: 0, rerun: [] }));
  await run(`INSERT INTO questions (repo, number, kind, text, recommendation, cause, asked_at, inbox, state, answered_by, answered_at, answered_via, answer_text, answer_commands)
    VALUES ('app', 7, 'decision', 'CI is silent.', '[]', ?, ?, '[]', 'answered', 'op', ?, 'github', 'wait', '[]')`, JSON.stringify({ kind: "cannot", rule: "ci-silent", head: head(7) }), T0, T1);
  // PR 8: a merge call the train runs in a job that is running.
  await w.pr(8, { head: head(8) });
  const job = Number(((await w.db.prepare("INSERT INTO jobs (step, params, requested_by, requested_at, state, started_at) VALUES ('merge', '{}', 'pipeline', ?, 'running', ?) RETURNING id").get(T0, T0)) as { id: number | string }).id);
  await run(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, approved_via, merge_started_head, merge_started_at, merge_started_call, updated_at)
    VALUES ('app', 8, 'pr', 'working', 'merge', 'op', ?, 'github', ?, ?, ?, ?)`, T0, head(8), T0, JSON.stringify({ by: "job", job: { id: job, resumes: 0 } }), T0);
  // PR 9: red on a test the default branch's red head also failed, with the head's logs read; PR 10 pins PR 9 in its manifest.
  await w.pr(9, { head: head(9), ci: "failure" });
  await state(9);
  await run("INSERT INTO pr_head_failures (repo, head_sha, state, keys, reason, read_at) VALUES ('app', ?, 'read', ?, NULL, ?)", head(9), keys, T0);
  await w.pr(10, { head: head(10) });
  await run("INSERT INTO item_state (repo, number, kind, state, updated_at) VALUES ('app', 10, 'pr', 'idle', ?)", T0);
  await run("INSERT INTO item_links (repo, number, on_repo, on_number, source, head, pin, at) VALUES ('app', 10, 'app', 9, 'manifest', ?, 'p9', ?)", head(10), T0);
  await run("UPDATE items SET changed_files = 1 WHERE repo = 'app' AND number = 10");
  await run("INSERT INTO pr_files (repo, number, head, path, additions, deletions, change_type) VALUES ('app', 10, ?, 'Cargo.toml', 1, 1, 'MODIFIED')", head(10));
  const diffs = recordDiffs();
  const facts = await loadFactsMany(w.db, [4, 5, 6, 7, 8, 9, 10].map((number) => ({ repo: "app", number })), T1);
  assert.equal(facts.size, 7, "every item has facts");
  const pr = (n: number): PrFacts => {
    const f = facts.get(`app#${n}`);
    assert.ok(f?.kind === "pr", `app#${n} has the facts of a PR`);
    return f;
  };
  // Each rare path is reached, so the comparison covers its reads.
  assert.ok(pr(4).redMainChange?.targetsAt, "the red-main PR has targets");
  assert.ok(pr(5).merge.changesRequested, "the writer's review holds PR 5");
  assert.ok(pr(6).ci.ownCiUnrun, "AutoCraft CI did not run at PR 6's head");
  assert.ok(pr(7).ci.restart?.last?.answered, "the restart's question was answered");
  assert.ok(pr(8).merge.inFlight, "the merge call is live");
  assert.ok(pr(9).ci.fromDefault, "PR 9's failures came from the default branch");
  assert.deepEqual(diffs, []);
});

test("both ways load the same facts in a repo with no CI", async () => {
  const w = await (await world()).repo();
  current.push(w);
  installFactsDeps({ sensitive: async () => [], readHead: async () => ({ kind: "skip", why: "not read in this test" }), knownBuild: async () => true });
  const run = (sql: string, ...args: (string | number | null)[]) => w.db.prepare(sql).run(...args);
  for (const n of [1, 2]) {
    const head = `${n}`.padEnd(40, "e");
    await w.pr(n, { head });
    await run("UPDATE pr_checks SET overall = 'none', checks = '[]' WHERE repo = 'app' AND number = ?", n);
    await run("INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, approved_via, updated_at) VALUES ('app', ?, 'pr', 'working', 'merge', 'op', ?, 'github', ?)", n, T0, T0);
    // PR 1's build and test passed at its head; PR 2's is queued.
    await run(`INSERT INTO build_tasks (step, repo, number, head_sha, requires, plan, state, queued_at, ended_at, results)
      VALUES ('ci-build-test', 'app', ?, ?, '{}', '[]', ?, ?, ?, '[]')`, n, head, n === 1 ? "done" : "queued", T0, n === 1 ? T0 : null);
  }
  const diffs = recordDiffs();
  const facts = await loadFactsMany(w.db, [1, 2].map((number) => ({ repo: "app", number })), T1);
  assert.equal(facts.size, 2, "every item has facts");
  const build = (n: number) => { const f = facts.get(`app#${n}`); return f?.kind === "pr" ? f.ci.build : undefined; };
  assert.ok(build(1) && build(2), "AutoCraft's build is each head's check");
  assert.deepEqual(diffs, []);
});
