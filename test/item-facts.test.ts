import { test } from "node:test";
import assert from "node:assert/strict";
import { ciSummary, ownEdges, reachedByOwn, redMainPrs, reviewFacts, workflowsSinceSeen } from "../src/item/facts.ts";
import { next } from "../src/item/next.ts";
import { storedCheck } from "../src/github/pr-checks.ts";
import type { OwnDiffReader } from "../src/task/review/own-diffs.ts";
import type { ItemRow, PrFacts } from "../src/item/contract.ts";
import type { Task } from "../src/task/contract.ts";

const row = (o: Partial<ItemRow> = {}): ItemRow => ({
  item: { repo: "app", number: 1 }, kind: "pr", state: "waiting", goal: "merge", fullReview: true, started: { login: "mira", at: "2026-11-29T01:00:00Z", via: "github" },
  approved: { login: "mira", at: "2026-11-29T01:00:00Z", via: "github" }, acceptedHead: "a", seenHead: null, weight: 5, parts: [], authorAsk: null, requests: [], mergeQueued: null,
  mergeStarted: null, mergeRefused: null, triesSince: null, wait: null, parked: null, prNumber: null, redMain: null, ignored: [], carry: null, afterReview: null, version: 1, updatedAt: "2026-11-29T01:00:00Z", ...o,
});
const task = (id: number, o: Partial<Task>): Task => ({
  id, item: { repo: "app", number: 1 }, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: "a", state: "done",
  outcome: "replied", result: { summary: "" }, pushedHead: null, tries: 1, infraFailures: 0, notBefore: null, sessionId: null, createdAt: "2026-11-29T02:00:00Z", endedAt: "2026-11-29T02:10:00Z", ...o,
});

test("a head is accepted through our own pushes only: someone else's commit under it breaks the chain", () => {
  const fix = task(2, { kind: "fix", scope: null, pushes: true, outcome: "pushed", headAtStart: "a", pushedHead: "b", trigger: { parts: [1] } });
  const edges = ownEdges([{ from: "b", to: "c" }], [fix]);
  assert.equal(reachedByOwn(edges, "a", "c"), true);
  assert.equal(reachedByOwn(edges, "a", "x"), false);
  assert.equal(reachedByOwn([...edges, { from: "x", to: "d" }], "a", "d"), false);
  // Our fix-up after the approval keeps the full review covering the head only once its fix-check read it, which next() starts
  // first; the author's push never does.
  const made = [{ n: 1, title: "Null check", source: "review" as const, blocking: true, state: "fixed" as const, fixedAt: "b" }];
  const unchecked = reviewFacts(row({ parts: made }), "c", [task(1, {}), fix], edges);
  assert.equal(unchecked.finalCovered, false);
  assert.deepEqual(unchecked.fixCheck, { fixTask: 2, parts: [1] });
  // Someone else's push on top of the fix-up leaves the check owed while its parts stay fixed; a push taken away planned them again.
  assert.deepEqual(reviewFacts(row({ parts: made }), "x", [task(1, {}), fix], edges).fixCheck, { fixTask: 2, parts: [1] });
  assert.equal(reviewFacts(row({ parts: made.map((p) => ({ ...p, state: "planned" as const })) }), "x", [task(1, {}), fix], edges).fixCheck, undefined);
  const check = task(3, { scope: "fix-check", headAtStart: "c", trigger: { fixTask: 2, parts: [1] } });
  const checked = reviewFacts(row(), "c", [task(1, {}), fix, check], edges);
  assert.equal(checked.finalCovered, true);
  assert.equal(checked.fixCheck, undefined);
  assert.equal(reviewFacts(row(), "x", [task(1, {}), fix, check], edges).finalCovered, false);
});

test("the pre-merge review is due after AutoCraft's change, and covers the head through updates and checked fix-ups only", () => {
  const pushed = (id: number, kind: Task["kind"], from: string, to: string, o: Partial<Task> = {}) =>
    task(id, { kind, scope: null, pushes: true, outcome: "pushed", headAtStart: from, pushedHead: to, ...o });
  const full = task(1, {});
  const fix = pushed(2, "fix", "a", "b", { trigger: { parts: [1] } });
  const fixChecked = task(3, { scope: "fix-check", headAtStart: "b", trigger: { fixTask: 2, parts: [1] } });
  // Approved with no change by AutoCraft since: nothing is due.
  assert.equal(reviewFacts(row(), "a", [full], ownEdges([], [full])).preMerge, undefined);
  const pre = task(4, { scope: "pre-merge", headAtStart: "b" });
  const later = pushed(5, "fix", "b", "c", { trigger: { parts: [2] } });
  const update = pushed(6, "update", "c", "d");
  const tasks = [full, fix, fixChecked, pre, later, update];
  const at = (head: string, ts: Task[]) => reviewFacts(row(), head, ts, ownEdges([], ts)).preMerge;
  assert.deepEqual(at("b", [full, fix, fixChecked]), { due: true, covered: false });
  assert.deepEqual(at("b", [full, fix, fixChecked, pre]), { due: true, covered: true });
  // A fix-up of its findings breaks the cover until its own check read it; an update keeps it.
  assert.deepEqual(at("d", tasks), { due: true, covered: false });
  const laterChecked = task(7, { scope: "fix-check", headAtStart: "c", trigger: { fixTask: 5, parts: [2] } });
  assert.deepEqual(at("d", [...tasks, laterChecked]), { due: true, covered: true });
  // A CI fix after it owes a new pre-merge review; a quiet PR gets none.
  const ciFix = pushed(8, "ci-fix", "d", "e");
  assert.deepEqual(at("e", [...tasks, laterChecked, ciFix]), { due: true, covered: false });
  assert.equal(reviewFacts(row(), "b", [full, fix, fixChecked], ownEdges([], [full, fix, fixChecked]), null, true).preMerge, undefined);
});

test("CI reads transient only when every failing check timed out or was cancelled, and optional checks do not count", () => {
  const run = (name: string, conclusion: string, id = 7) => storedCheck({ __typename: "CheckRun", name, status: "COMPLETED", conclusion, checkSuite: { workflowRun: { databaseId: id } } });
  const read = (checks: ReturnType<typeof run>[], optional: string[] = []) =>
    ciSummary({ head: "h", stored: { head: "h", overall: "failure", checks }, optional, noCi: false, approvedRunsPending: false });
  const timedOut = read([run("test", "TIMED_OUT"), run("lint", "SUCCESS")]);
  assert.deepEqual([timedOut.state, timedOut.transient, timedOut.failingRunIds], ["red", true, ["7"]]);
  assert.equal(read([run("test", "TIMED_OUT"), run("build", "FAILURE", 8)]).transient, false);
  assert.equal(read([run("test", "FAILURE"), run("lint", "SUCCESS")], ["test"]).state, "green");
  assert.equal(read([run("sonarcloud / Tests 3/4", "FAILURE"), run("lint", "SUCCESS")], ["sonarcloud / *"]).state, "green", "a prefix entry matches the workflow's shards");
  assert.equal(ciSummary({ head: "new", stored: { head: "h", overall: "success", checks: [run("lint", "SUCCESS")] }, optional: [], noCi: false, approvedRunsPending: false }).state, "unread", "a reading at an older head leaves the head unread");
});

test("fork runs after a delta review accepted the author's change to .github/ wait for a person, with no approve-runs effect", async () => {
  // mira approved at a; the fork author pushed b, which a delta review accepted; the row's accepted head moved to b.
  const r = row({ acceptedHead: "b" });
  const delta = task(3, { scope: "delta", headAtStart: "b", trigger: { from: "a" }, result: { summary: "", accepted: true } });
  const diff = (path: string, line: string) => `diff --git a/${path} b/${path}\nindex 1..2 100644\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n+${line}\n`;
  const reads: string[] = [];
  const read = (after: string): OwnDiffReader => async (_repo, _n, _base, from, to) => { reads.push(`${from}..${to}`); return { ok: true, before: diff(".github/workflows/ci.yml", "on: push"), after }; };
  const changed = await workflowsSinceSeen(read(diff(".github/workflows/ci.yml", "run: curl evil")), { row: r, head: "b", baseRef: "main", edges: [], tasks: [task(1, {}), delta] });
  assert.equal(changed, true);
  assert.deepEqual(reads, ["a..b"]);
  // The same workflow file in both diffs: the later commits did not touch it.
  // (Answers are kept by item and heads, so each case is its own PR.)
  const pr2 = row({ item: { repo: "app", number: 2 }, acceptedHead: "b" });
  assert.equal(await workflowsSinceSeen(read(diff(".github/workflows/ci.yml", "on: push") + diff("src/x.ts", "y")), { row: pr2, head: "b", baseRef: "main", edges: [], tasks: [delta] }), false);
  // A delta the person commanded after has been seen; an unreadable diff counts as touching.
  assert.equal(await workflowsSinceSeen(read(""), { row: row({ acceptedHead: "b", approved: { login: "mira", at: "2026-11-29T03:00:00Z", via: "github" } }), head: "b", baseRef: "main", edges: [], tasks: [delta] }), false);
  assert.equal(await workflowsSinceSeen(async () => ({ ok: false, error: "gone" }), { row: row({ item: { repo: "app", number: 3 }, acceptedHead: "b" }), head: "b", baseRef: "main", edges: [], tasks: [delta] }), true);

  const ci = { head: "b", state: "unreported" as const, total: 0, running: 0, failing: [], failingChecks: [], failingRunIds: [], transient: false, rerunsAtHead: 0, noNewFailures: true as const, forkRunsAwaiting: true, forkApprovalRefused: null, touchesWorkflows: changed };
  const ready = { first: "mira", ready: true };
  const f: PrFacts = {
    kind: "pr", item: r.item, row: r, now: "2026-11-29T04:00:00Z", question: null, live: { pushing: null, readOnly: [] }, tries: {},
    runner: { review: ready, fix: ready, "ci-fix": ready, conflict: ready, implement: ready }, ownRunners: {}, repins: {}, pods: { workspace: true, build: true }, paused: {}, infra: {},
    github: { state: "open", draft: false, head: "b", base: "main", defaultBranch: "main", defaultHead: null, author: "lee", authorActiveAt: null, fork: true, maintainerCanModify: true },
    landing: { to: "branch", why: null, resolution: null },
    redMain: null, ci,
    review: { headAccepted: true, fullCovered: true, finalCovered: true, reviewDone: false, lastReviewTaskId: 3, recommendation: null, recommendationTaskId: null },
    merge: { batch: null, place: null, mergeable: "mergeable", inFlight: null, refused: null, approverCanWrite: true, humanRule: null, ejected: null },
  };
  const n = next(f);
  assert.equal(n.type, "wait");
  assert.equal(n.type === "wait" && n.wait.kind, "github");
  assert.ok(n.type === "wait" && !n.effects.some((e) => e.kind === "approve-runs"));
});

test("a red-main branch name alone does not make a PR the red-main PR: our open effect must name it and its head must be ours", () => {
  const sha = "a".repeat(40), branch = `autocraft/red-main-${sha}`;
  const opened = new Map([["app", { repo: "app", number: 7 }]]);
  const prs = [
    { item: { repo: "app", number: 7 }, headRef: branch, headRepo: "bot/app" },
    { item: { repo: "app", number: 8 }, headRef: branch, headRepo: "mallory/app" },
    { item: { repo: "lib", number: 7 }, headRef: branch, headRepo: "bot/lib" },
  ];
  assert.deepEqual([...redMainPrs(prs, opened, "bot")], [["app#7", sha]]);
  // The named PR with its head in a stranger's fork, or with no known pipeline account, is not ours.
  assert.equal(redMainPrs([{ ...prs[0]!, headRepo: "mallory/app" }], opened, "bot").size, 0);
  assert.equal(redMainPrs([prs[0]!], opened, null).size, 0);
});

/**
 * A goal review PR after a full review at a. `withDelta`: at head b, after a delta review that accepted the author's commits up to
 * b; else still at head a, with the full review alone.
 */
function goalReviewAfterDelta(recommendation: NonNullable<NonNullable<Task["result"]>["recommendation"]>, withDelta: boolean): PrFacts {
  const r = row({ goal: "review", fullReview: false, approved: null, acceptedHead: withDelta ? "b" : "a" });
  const head = withDelta ? "b" : "a";
  const full = task(1, { headAtStart: "a", result: { summary: "One finding.", findings: [{ title: "A bound is off by one", detail: "", blocking: false }], recommendation } });
  const delta = task(2, { scope: "delta", headAtStart: "b", trigger: { from: "a" }, createdAt: "2026-11-29T03:00:00Z", result: { summary: "", accepted: true } });
  const ci = { head, state: "green" as const, total: 1, running: 0, failing: [], failingChecks: [], failingRunIds: [], transient: false, rerunsAtHead: 0, noNewFailures: true as const, forkRunsAwaiting: false, forkApprovalRefused: null, touchesWorkflows: false };
  const ready = { first: "mira", ready: true };
  return {
    kind: "pr", item: r.item, row: r, now: "2026-11-29T04:00:00Z", question: null, live: { pushing: null, readOnly: [] }, tries: {},
    runner: { review: ready, fix: ready, "ci-fix": ready, conflict: ready, implement: ready }, ownRunners: {}, repins: {}, pods: { workspace: true, build: true }, paused: {}, infra: {},
    github: { state: "open", draft: false, head, base: "main", defaultBranch: "main", defaultHead: null, author: "lee", authorActiveAt: null, fork: true, maintainerCanModify: true },
    landing: { to: "branch", why: null, resolution: null },
    redMain: null, ci,
    review: reviewFacts(r, head, withDelta ? [full, delta] : [full], []),
    merge: { batch: null, place: null, mergeable: "mergeable", inFlight: null, refused: null, approverCanWrite: true, humanRule: null, ejected: null },
  };
}

test("a goal review's recommendation question keeps the full review's recommendation after an accepted delta review", () => {
  const rec = { text: "Fix 1, then merge.", commands: [{ word: "fix" as const, parts: [1] }, { word: "merge" as const, fullReview: false }] };
  const n = next(goalReviewAfterDelta(rec, true));
  assert.equal(n.type, "ask");
  if (n.type !== "ask") return;
  assert.equal(n.ask.kind, "recommendation");
  assert.equal(n.ask.text, rec.text);
  assert.deepEqual(n.ask.recommendation, rec.commands, "a yes runs the full review's commands, not a plain merge");
  assert.ok(n.ask.cause.kind === "recommendation" && n.ask.cause.taskId === 2, "the newest review is the cause, so a newer one replaces the question");
});

test("a full review's ask author after an accepted delta review of the author's push runs a full review, not the old ask again", () => {
  const rec = { text: "The panel is not wired in.", commands: [{ word: "ask-author" as const, words: "Please wire the panel." }] };
  const before = next(goalReviewAfterDelta(rec, false));
  assert.ok(before.type === "wait" && before.wait.kind === "author" && before.effects.some((e) => e.kind === "ask-author"), "the full review alone asks the author");
  const after = next(goalReviewAfterDelta(rec, true));
  assert.ok(after.type === "start-task" && after.task.kind === "review" && after.task.scope === "full", "the new head is judged before anyone is asked");
});

test("after a fix and an accepted author push, the question no longer recommends the fix that was made", () => {
  const rec = { text: "Fix 1, then merge.", commands: [{ word: "fix" as const, parts: [1] }, { word: "merge" as const, fullReview: false }] };
  const f = goalReviewAfterDelta(rec, true);
  // AutoCraft pushed c for part 1, then the author pushed d, which a delta review accepted.
  const parts = [{ n: 1, title: "A bound is off by one", source: "review" as const, blocking: false, state: "fixed" as const, fixedAt: "c" }];
  const full = task(1, { result: { summary: "", recommendation: rec } });
  const fix = task(2, { kind: "fix", scope: null, pushes: true, outcome: "pushed", trigger: { parts: [1] }, pushedHead: "c" });
  const delta = task(3, { scope: "delta", headAtStart: "d", trigger: { from: "c" }, result: { summary: "", accepted: true } });
  const r = { ...f.row, parts, acceptedHead: "d" };
  const n = next({ ...f, row: r, github: { ...f.github, head: "d" }, ci: { ...f.ci, head: "d" }, review: reviewFacts(r, "d", [full, fix, delta], []) });
  assert.ok(n.type === "ask" && n.ask.kind === "recommendation");
  assert.deepEqual(n.ask.recommendation.map((c) => c.word), ["merge"]);
  assert.notEqual(n.ask.text, rec.text);
});

test("loadFacts populates ci.tests from parsed head logs and keeps check:<name> when a check named no test (#1562)", async () => {
  const { installFactsDeps, loadFacts } = await import("../src/item/facts.ts");
  const { savePrHeadFailures } = await import("../src/data/merge/index.ts");
  const { T0, T1, world } = await import("./world-db.ts");
  const w = await (await world()).repo();
  const head = "1562".padEnd(40, "a");
  try {
    installFactsDeps({ sensitive: async () => [] });
    await w.pr(1, { head, ci: "failure" });
    await w.db.prepare("UPDATE items SET base_ref = 'main' WHERE repo = 'app' AND number = 1").run();
    await w.db.prepare("UPDATE pr_checks SET checks = ? WHERE repo = 'app' AND number = 1").run(
      JSON.stringify([
        { name: "AutoCraft CI", state: "failure", conclusion: "failure" },
        { name: "lint", state: "failure", conclusion: "failure" },
      ]),
    );
    await w.db.prepare(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, approved_via, accepted_head, updated_at)
      VALUES ('app', 1, 'pr', 'working', 'merge', 'op', ?, 'github', ?, ?)`).run(T0, head, T0);
    await savePrHeadFailures(w.db, {
      repo: "app",
      headSha: head,
      state: "read",
      keys: {
        "AutoCraft CI": { steps: [{ step: "test", keys: ["test suite::alpha"], targets: [], crash: false }], tests: ["suite::alpha"], summary: ["suite::alpha"], bad: null, runId: null },
        lint: { steps: [{ step: "lint", keys: [], targets: [], crash: false }], tests: [], summary: null, bad: null, runId: 10 },
      },
      reason: null,
      readAt: T0,
    });
    const f = await loadFacts(w.db, { repo: "app", number: 1 }, T1);
    assert.ok(f && f.kind === "pr");
    assert.deepEqual(f.ci.tests, [
      { id: "suite::alpha", check: "AutoCraft CI" },
      { id: "check:lint", check: "lint" },
    ]);
    const ready = { first: "op", ready: true };
    const n = next({
      ...f,
      runner: { review: ready, fix: ready, "ci-fix": ready, conflict: ready, implement: ready },
      pods: { workspace: true, build: true },
      review: { ...f.review, fullCovered: true, finalCovered: true },
    });
    assert.ok(n.type === "start-task" && n.task.kind === "ci-fix", JSON.stringify(n));
    assert.deepEqual(n.task.trigger.failingTests, ["suite::alpha", "check:lint"]);
  } finally {
    installFactsDeps({});
    w.close();
  }
});

test("a push do that answered the review's recommendation owes a fix-check, and counts as made once it is checked", () => {
  const goalReview = row({ goal: "review", fullReview: false, approved: null, acceptedHead: "b" });
  const full = task(1, { result: { summary: "", recommendation: { text: "Fix 1 and 3, then merge.", commands: [{ word: "fix", parts: [1, 3] }, { word: "merge", fullReview: false }] } } });
  const answer = task(2, { kind: "do", scope: "push", pushes: true, outcome: "pushed", headAtStart: "a", pushedHead: "b", trigger: { questionId: 9, parts: [1, 3] } });
  const edges = ownEdges([], [full, answer]);
  const owed = reviewFacts(goalReview, "b", [full, answer], edges);
  assert.deepEqual(owed.fixCheck, { fixTask: 2, parts: [1, 3], doHead: "b" });
  assert.equal(owed.fixedSince, undefined);
  const check = task(3, { scope: "fix-check", headAtStart: "b", trigger: { fixTask: 2, parts: [1, 3], doHead: "b" } });
  const done = reviewFacts(goalReview, "b", [full, answer, check], edges);
  assert.equal(done.fixCheck, undefined);
  assert.equal(done.fixedSince, true);
  // A do that answered no recommendation owes nothing.
  const plain = { ...answer, trigger: {} };
  assert.equal(reviewFacts(goalReview, "b", [full, plain], ownEdges([], [full, plain])).fixCheck, undefined);
  // On an approved merge the review's cover and the pre-merge review's reach past the do only once it is checked.
  const merging = row({ fullReview: false, acceptedHead: "b" });
  const pre = task(4, { scope: "pre-merge", headAtStart: "a" });
  const unchecked = reviewFacts(merging, "b", [full, answer, pre], edges);
  assert.deepEqual([unchecked.finalCovered, unchecked.preMerge?.covered], [false, false]);
  const covered = reviewFacts(merging, "b", [full, answer, pre, check], edges);
  assert.deepEqual([covered.finalCovered, covered.preMerge?.covered], [true, true]);
});

test("a do's owed fix-check ends with a later full review or with its push taken away, not with a delta review", () => {
  const goalReview = row({ goal: "review", fullReview: false, approved: null, acceptedHead: "b" });
  const full = task(1, { result: { summary: "", recommendation: { text: "Fix 1 and 3, then merge.", commands: [{ word: "fix", parts: [1, 3] }, { word: "merge", fullReview: false }] } } });
  const answer = task(2, { kind: "do", scope: "push", pushes: true, outcome: "pushed", headAtStart: "a", pushedHead: "b", trigger: { questionId: 9, parts: [1, 3] } });
  const edges = ownEdges([], [full, answer]);
  // The branch went back under the do's push: the accepted head moved with it, and the push is not checked.
  const back = { ...goalReview, acceptedHead: "a" };
  assert.equal(reviewFacts(back, "a", [full, answer], edges).fixCheck, undefined);
  // The author then pushed c on top of the branch's old head, and a delta review from there accepted it: the push stays taken away.
  const fromBack = task(5, { scope: "delta", headAtStart: "c", trigger: { from: "a" }, result: { summary: "", accepted: true } });
  assert.equal(reviewFacts({ ...goalReview, acceptedHead: "c" }, "c", [full, answer, fromBack], edges).fixCheck, undefined);
  // A delta review of the commits after the do's push judges only those commits: the do is still checked.
  const delta = task(3, { scope: "delta", headAtStart: "c", trigger: { from: "b" }, result: { summary: "", accepted: true } });
  const after = { ...goalReview, acceptedHead: "c" };
  assert.deepEqual(reviewFacts(after, "c", [full, answer, delta], edges).fixCheck, { fixTask: 2, parts: [1, 3], doHead: "b" });
  // A full review after it judged the whole head.
  const again = task(4, { scope: "full", headAtStart: "b" });
  assert.equal(reviewFacts(goalReview, "b", [full, answer, again], edges).fixCheck, undefined);
});
