// Which queued PRs ride in a car of their own (src/merge/train/risk.ts): a head that failed in a car until a new head runs green in
// one, red CI at the head, a fork AutoCraft cannot update, a review that left files unread, and CI whose base the default branch
// changed under the PR's files.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadTrainMarks, openBurst, recordCarRuns, recordEjections, saveMainFailures, savePrHeadFailures, saveTrainMarks, settleEjections, updateCars, type CheckFailures, type TrainMarks } from "../src/data/merge/index.ts";
import { recordRefusal } from "../src/data/landing/index.ts";
import { insertTask, moveTask } from "../src/data/task/index.ts";
import { queryDb } from "../src/db/query-db.ts";
import { exec } from "../src/github/git.ts";
import { BatchGit } from "../src/merge/batch-git.ts";
import { failedInCar, queueRisk, staleRisk } from "../src/merge/train/risk.ts";
import type { Waiting } from "../src/merge/train/types.ts";
import { reloadRepoOwners } from "../src/repos.ts";
import { both } from "./data/app-db.ts";
import { TEST_OWNER } from "./helpers/repos.ts";
import { SCRATCH } from "./scratch.ts";

const T0 = Date.parse("2026-12-05T10:00:00.000Z");
const at = (min: number): string => new Date(T0 + min * 60_000).toISOString();
const sha = (c: string): string => c.repeat(40);

const waiting = (number: number, head: string): Waiting => ({
  item: { repo: "app", number }, head, approver: "mira", queuedAt: at(0), rank: { redMain: false, weight: 5, startedAt: at(0) }, redMain: null, resolution: null,
});

test("a head that failed in a car stays risky, a new head too until a car holding it runs green, and an ejection found wrong does not count", () => {
  const ejection = { head: "old", car: 7, at: at(0) };
  assert.equal(failedInCar(undefined, "old"), null);
  assert.equal(failedInCar({ ejection: null, cars: [] }, "old"), null);
  assert.equal(failedInCar({ ejection, cars: [] }, "old")?.kind, "failed-in-car", "the ejected head itself");
  assert.equal(failedInCar({ ejection, cars: [] }, "new")?.kind, "failed-in-car", "a new head with no car run since");
  assert.equal(failedInCar({ ejection, cars: [{ car: 8, head: "new", createdAt: at(5), green: false }] }, "new")?.kind, "failed-in-car", "a red or running car clears nothing");
  assert.equal(failedInCar({ ejection, cars: [{ car: 8, head: "old", createdAt: at(5), green: true }] }, "new")?.kind, "failed-in-car", "a green car of the old head clears nothing");
  assert.equal(failedInCar({ ejection, cars: [{ car: 8, head: "new", createdAt: at(5), green: true }] }, "new"), null, "one green car run of a new head clears it");
  assert.equal(failedInCar({ ejection, cars: [{ car: 8, head: "new", createdAt: at(5), green: true }] }, "old")?.kind, "failed-in-car", "the ejected head stays risky");
});

both("stored signals: a car failure, red CI at the head, a fork that refuses updates and a review that left files unread each make a PR ride alone", async ({ db }) => {
  const q = queryDb(db);
  await q.run(q.k.insertInto("main.repos").values({ name: "app", owner: TEST_OWNER, default_branch: "main" }).onConflict((oc) => oc.column("name").doUpdateSet({ owner: TEST_OWNER, default_branch: "main" })));
  await reloadRepoOwners(db);
  const own = `${TEST_OWNER}/app`;
  const pr = async (number: number, o: { headRepo?: string; canModify?: boolean; ci?: string } = {}) => {
    const head = sha(String(number % 10));
    await q.run(q.k.insertInto("main.items").values({ repo: "app", number, kind: "pr", state: "OPEN", title: `PR ${number}`, author: "dev", head_oid: head, head_repo: o.headRepo ?? own, maintainer_can_modify: o.canModify === false ? 0 : 1, created_at: at(0), updated_at: at(0) }));
    await q.run(q.k.insertInto("main.pr_checks").values({ repo: "app", number, head_oid: head, state: "OPEN", is_draft: 0, overall: o.ci ?? "success", checks: "[]", mergeable: "MERGEABLE", maintainer_can_modify: o.canModify === false ? 0 : 1, fetched_at: at(0) }));
    return waiting(number, head);
  };
  const clean = await pr(1);
  const ejected = await pr(2);
  const red = await pr(3, { ci: "failure" });
  const fork = await pr(4, { headRepo: "someone/app", canModify: false });
  const refused = await pr(5, { headRepo: "someone/app" });
  const reviewed = await pr(6);
  const wrong = await pr(7);
  const forkOpen = await pr(8, { headRepo: "someone/app" });

  const [car] = await openBurst(db, [{ repo: "app", base: sha("a"), tip: sha("b"), below: null, root: sha("a"), members: [{ number: 2, head: ejected.head, resolved: false }, { number: 7, head: wrong.head, resolved: false }] }], at(1), "test");
  await recordEjections(db, [{ repo: "app", number: 2, head: ejected.head, car: car!.id, at: at(2), source: "trace", reason: "test" }]);
  const [w] = await recordEjections(db, [{ repo: "app", number: 7, head: wrong.head, car: car!.id, at: at(2), source: "trace", reason: "test" }]);
  await settleEjections(db, "app", [w!], "wrong");
  await recordRefusal(db, { repo: "app", number: 5, head: refused.head }, { why: "fork-workflows", detail: "workflows", taskId: null, at: at(0) });
  const t = await insertTask(db, { item: reviewed.item, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: reviewed.head }, at(0));
  await moveTask(db, t.id, ["queued"], { state: "done", at: at(1), outcome: "replied", result: { summary: "s", uncovered: ["src/big.rs", "src/huge.rs"] } });

  const out = await queueRisk(db, "app", [clean, ejected, red, fork, refused, reviewed, wrong, forkOpen]);
  const kinds = new Map(out.map((x) => [x.item.number, (x.alone ?? []).map((a) => a.kind)]));
  assert.deepEqual(out.map((x) => x.item.number), [1, 2, 3, 4, 5, 6, 7, 8], "the rank order is kept");
  assert.deepEqual(kinds.get(1), [], "a clean PR gets no reason");
  assert.deepEqual(kinds.get(2), ["failed-in-car"]);
  assert.deepEqual(kinds.get(3), ["ci-red"]);
  assert.deepEqual(kinds.get(4), ["fork"], "a fork with maintainer edits off");
  assert.deepEqual(kinds.get(5), ["fork"], "a fork whose branch refused the update at its head");
  assert.deepEqual(kinds.get(6), ["review"]);
  assert.deepEqual(kinds.get(7), [], "an ejection the train found wrong does not count");
  assert.deepEqual(kinds.get(8), [], "a fork that allows updates and refused none");

  // A new head of the ejected PR rides alone until a car holding it runs green.
  const next = { ...ejected, head: sha("9") };
  await q.run(q.k.updateTable("main.pr_checks").set({ head_oid: next.head }).where("repo", "=", "app").where("number", "=", 2));
  const alone = async () => ((await queueRisk(db, "app", [next]))[0]!.alone ?? []).map((a) => a.kind);
  assert.deepEqual(await alone(), ["failed-in-car"]);
  const [again] = await openBurst(db, [{ repo: "app", base: sha("a"), tip: sha("c"), below: null, root: sha("a"), members: [{ number: 2, head: next.head, resolved: false }] }], at(10), "test");
  await recordCarRuns(db, "app", again!.id, [{ runId: 1, workflow: "ci", createdAt: at(11), startedAt: at(11), completedAt: null, conclusion: null, cancelled: false }]);
  assert.deepEqual(await alone(), ["failed-in-car"], "a car still running clears nothing");
  await recordCarRuns(db, "app", again!.id, [{ runId: 1, workflow: "ci", createdAt: at(11), startedAt: at(11), completedAt: at(30), conclusion: "success", cancelled: false }]);
  await updateCars(db, "app", [{ id: again!.id, at: at(30), set: { state: "superseded" } }]);
  assert.deepEqual(await alone(), [], "one green car run of the new head clears the flag");
});

both("with the default branch red, a PR failing only the branch's tests rides with the others; a new failure, or one that cannot be compared, keeps ci-red", async ({ db }) => {
  const q = queryDb(db);
  await q.run(q.k.insertInto("main.repos").values({ name: "app", owner: TEST_OWNER, default_branch: "main" }).onConflict((oc) => oc.column("name").doUpdateSet({ owner: TEST_OWNER, default_branch: "main" })));
  await reloadRepoOwners(db);
  const main = sha("m"), older = sha("n");
  // The older head is green and was polled before; the latest poll saw the red one.
  await q.run(q.k.insertInto("main.main_ci").values({ repo: "app", head_sha: older, branch: "main", state: "success", failing: "[]", checks: "[]", first_seen_at: at(0), state_changed_at: at(0), updated_at: at(1) }));
  // The red head turned red just now, so its unread set is within its bound (see the late case below).
  const redSince = new Date().toISOString();
  await q.run(q.k.insertInto("main.main_ci").values({ repo: "app", head_sha: main, branch: "main", state: "red", failing: '[{"name":"gate / test"}]', checks: "[]", first_seen_at: at(2), state_changed_at: redSince, updated_at: at(4) }));
  const failures = (tests: string[], bad: string | null = null): CheckFailures => ({ steps: [{ step: "test", keys: tests.map((t) => `test ${t}`), targets: [], crash: false }], tests, summary: null, bad, runId: null });
  await saveMainFailures(db, { repo: "app", headSha: main, state: "read", keys: { "gate / test": failures(["a::t1"]) }, reason: null, readAt: at(4) });
  // `red`: the checks red at the head now (stored on its checks row); by default the checks its stored read names.
  const pr = async (number: number, head: string, keys?: Record<string, CheckFailures>, red: string[] = Object.keys(keys ?? {})) => {
    await q.run(q.k.insertInto("main.items").values({ repo: "app", number, kind: "pr", state: "OPEN", title: `PR ${number}`, author: "dev", head_oid: head, head_repo: `${TEST_OWNER}/app`, maintainer_can_modify: 1, created_at: at(0), updated_at: at(0) }));
    await q.run(q.k.insertInto("main.pr_checks").values({ repo: "app", number, head_oid: head, state: "OPEN", is_draft: 0, overall: "failure", checks: JSON.stringify(red.map((name) => ({ name, state: "failure" }))), mergeable: "MERGEABLE", maintainer_can_modify: 1, fetched_at: at(0) }));
    if (keys) await savePrHeadFailures(db, { repo: "app", headSha: head, state: "read", keys, reason: null, readAt: at(5) });
    return waiting(number, head);
  };
  const branchOnly = await pr(21, sha("p"), { "gate / test 1/2 (ubuntu)": failures(["a::t1"]) });
  const extra = await pr(22, sha("q"), { "gate / test": failures(["a::t1", "a::t2"]) });
  const unread = await pr(23, sha("r"));
  const byName = await pr(24, sha("s"), { "gate / test": failures([], "its log is over the comparison's limit") });

  const kinds = async (queue: Waiting[]) => new Map((await queueRisk(db, "app", queue)).map((x) => [x.item.number, (x.alone ?? []).map((a) => a.kind)]));
  // The read was taken when only "gate / test" had failed; "gate / lint" turned red after it.
  const later = await pr(25, sha("t"), { "gate / test": failures(["a::t1"]) }, ["gate / test", "gate / lint"]);
  // A stored read that names no failure explains none of the red.
  const empty = await pr(26, sha("u"), {}, ["gate / test"]);
  const out = await kinds([branchOnly, extra, unread, byName, later, empty]);
  assert.deepEqual(out.get(21), [], "a PR failing only what the default branch fails is not flagged");
  assert.deepEqual(out.get(22), ["ci-red"], "a failure the default branch does not have keeps the flag");
  assert.deepEqual(out.get(23), ["ci-red"], "a PR whose failures are unread keeps the flag");
  assert.deepEqual(out.get(24), ["ci-red"], "a failure known only by its check's name keeps the flag");
  assert.deepEqual(out.get(25), ["ci-red"], "a check that turned red after the stored read keeps the flag");
  assert.deepEqual(out.get(26), ["ci-red"], "a stored read that names no failure keeps the flag");

  // While the default branch's failures are unread, nothing can be compared: every red PR keeps the flag.
  await saveMainFailures(db, { repo: "app", headSha: main, state: "unread", keys: {}, reason: "no log yet", readAt: at(4) });
  assert.deepEqual((await kinds([branchOnly])).get(21), ["ci-red"], "an unread default-branch set keeps the flag");

  // Unread past its bound, the default branch's head fails nothing: every failure of the PR is new, so the flag stays too.
  await q.run(q.k.updateTable("main.main_ci").set({ state_changed_at: at(-48 * 60) }).where("repo", "=", "app").where("head_sha", "=", main));
  assert.deepEqual((await kinds([branchOnly])).get(21), ["ci-red"], "a default-branch set unread past its bound fails nothing");
});

/** A git cache with no remote, and a way to commit `files` on `parent` in it. */
async function staleRepo(): Promise<{ git: BatchGit; commit: (parent: string | null, files: Record<string, string>) => Promise<string> }> {
  const git = new BatchGit(exec, mkdtempSync(join(SCRATCH, "train-risk-")), "app");
  await git.init();
  const ENV = { GIT_AUTHOR_NAME: "dev", GIT_AUTHOR_EMAIL: "dev@invalid", GIT_COMMITTER_NAME: "dev", GIT_COMMITTER_EMAIL: "dev@invalid" };
  let n = 0;
  const commit = async (parent: string | null, files: Record<string, string>): Promise<string> => {
    const from = parent ? await git.treeOf(parent) : "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
    const tree = await git.withFiles(from, Object.entries(files).map(([path, content]) => ({ path, mode: "100644", content })), join(git.dir, `index-${++n}`));
    const date = `${1_700_000_000 + n} +0000`;
    return (await git.must(["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", `c${n}`], { env: { ...ENV, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } })).trim();
  };
  return { git, commit };
}

test("the stale CI check flags a PR whose file the default branch changed after its base, and leaves alone one whose files it did not touch", async () => {
  const { git, commit } = await staleRepo();
  const base = await commit(null, { "a.txt": "a\n", "b.txt": "b\n" });
  const touchesA = await commit(base, { "a.txt": "a2\n" });
  const touchesB = await commit(base, { "b.txt": "b2\n" });
  const main = await commit(base, { "a.txt": "a-main\n" });
  const lines: string[] = [];
  const out = await staleRisk(git, "app", "main", main, [waiting(1, touchesA), waiting(2, touchesB), { ...waiting(3, touchesA), redMain: [] }], {}, (l) => lines.push(l));
  assert.equal(lines.join("\n"), "", "nothing was skipped");
  assert.deepEqual(out.queue.map((w) => (w.alone ?? []).map((a): string => a.kind)), [["ci-stale"], [], []], "a red-main PR is not checked");
  const fresh = await staleRisk(git, "app", "main", main, [waiting(4, await commit(main, { "a.txt": "a3\n" }))], {}, (l) => lines.push(l));
  assert.deepEqual((fresh.queue[0]!.alone ?? []).map((a): string => a.kind), [], "a PR branched from the current default branch is not stale");
});

const staleOfQueue = (out: { queue: Waiting[] }): boolean[] => out.queue.map((w) => (w.alone ?? []).some((a) => a.kind === "ci-stale"));

test("the stale CI read stops at its share of the pass or at the job's time, in queue order, and re-reads only answers that can change", async () => {
  const { git, commit } = await staleRepo();
  const base = await commit(null, { "a.txt": "a\n", "b.txt": "b\n" });
  const front = waiting(11, await commit(base, { "b.txt": "b2\n" }));
  const stale = waiting(12, await commit(base, { "a.txt": "a2\n" }));
  const middle = waiting(13, await commit(base, { "b.txt": "b3\n" }));
  const main = await commit(base, { "a.txt": "a-main\n" });
  const held: TrainMarks["stale"] = {};
  const lines: string[] = [];
  const log = (l: string) => lines.push(l);

  // A share used up after one read: one PR per pass, in queue order.
  assert.deepEqual(staleOfQueue(await staleRisk(git, "app", "main", main, [front, stale, middle], held, log, { budgetMs: 0 })), [false, false, false]);
  assert.deepEqual(Object.keys(held), ["11"], "the front PR is read first");
  assert.match(lines.join("\n"), /read 1 of 3 PRs/, "the pass says what it left");
  await staleRisk(git, "app", "main", main, [front, stale, middle], held, log, { budgetMs: 0 });
  await staleRisk(git, "app", "main", main, [front, stale, middle], held, log, { budgetMs: 0 });
  assert.deepEqual(staleOfQueue(await staleRisk(git, "app", "main", main, [front, stale, middle], held, log, { budgetMs: 0 })), [false, true, false], "the next passes read the PRs left");
  const same = await staleRisk(git, "app", "main", main, [front, stale, middle], held, log, { timeUp: async () => true });
  assert.equal(same.changed, false, "nothing is read again at the same default-branch head");

  // The default branch moved and changed b.txt, and a PR never read joined at the back. The not-stale answers are read again front
  // first, before the new PR; the stale answer stands without a read; the middle PR's older not-stale answer stands until it is read.
  const moved = await commit(main, { "b.txt": "b-main\n" });
  const back = waiting(14, await commit(moved, { "a.txt": "a4\n" }));
  const queue = [front, stale, middle, back];
  const first = await staleRisk(git, "app", "main", moved, queue, held, log, { timeUp: async () => true });
  assert.deepEqual(staleOfQueue(first), [true, true, false, false], "the job's time stops the read after the front PR");
  assert.match(lines.at(-1) ?? "", /read 1 of 3 PRs/, "the stale answer is not read again");
  assert.equal(held[12]!.main, main, "the stale answer keeps the head it was read at");
  assert.equal(held[13]!.main, main, "the middle PR's older answer stands");
  assert.ok(!("14" in held), "the PR at the back waits behind the front of the queue");
  assert.deepEqual(staleOfQueue(await staleRisk(git, "app", "main", moved, queue, held, log, { budgetMs: 0 })), [true, true, true, false], "the next pass reads the middle PR");
  assert.deepEqual(staleOfQueue(await staleRisk(git, "app", "main", moved, queue, held, log, { budgetMs: 0 })), [true, true, true, false]);
  assert.equal(held[14]!.main, moved, "then the PR at the back");

  // A PR that left the queue, or has a new head, loses its answer.
  const left = await staleRisk(git, "app", "main", moved, [front, { ...stale, head: back.head }], held, log, { timeUp: async () => true });
  assert.equal(left.changed, true);
  assert.deepEqual(Object.keys(held).sort(), ["11", "12"]);
  assert.equal(held[12]!.head, back.head, "the new head is read");
});

both("stale CI answers are stored with the train's marks: a pass in a new process reads none of them again", async ({ db }) => {
  const { git, commit } = await staleRepo();
  const base = await commit(null, { "a.txt": "a\n", "b.txt": "b\n" });
  const queue = [waiting(21, await commit(base, { "a.txt": "a2\n" })), waiting(22, await commit(base, { "b.txt": "b2\n" }))];
  const main = await commit(base, { "a.txt": "a-main\n" });
  const marks = await loadTrainMarks(db, "app");
  const read = await staleRisk(git, "app", "main", main, queue, marks.stale, () => {});
  assert.equal(read.changed, true);
  await saveTrainMarks(db, "app", marks, at(1));

  // A cache that holds none of the commits: any read would fail and say so.
  const cold = new BatchGit(exec, mkdtempSync(join(SCRATCH, "train-risk-")), "app");
  const lines: string[] = [];
  const again = await staleRisk(cold, "app", "main", main, queue, (await loadTrainMarks(db, "app")).stale, (l) => lines.push(l));
  assert.equal(lines.join("\n"), "", "no PR is read again");
  assert.equal(again.changed, false);
  assert.deepEqual(staleOfQueue(again), staleOfQueue(read));
  assert.deepEqual(staleOfQueue(again), [true, false]);
});
