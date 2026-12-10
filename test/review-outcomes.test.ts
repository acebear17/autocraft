// What a review's outcome leads to: finding classes, no pause of merges after the merge, a change of any size, and the PR only
// its author can finish.
import { test } from "node:test";
import assert from "node:assert/strict";
import { reviewBeforeRun, type ReviewContextDeps } from "../src/task/review/context.ts";
import { cachedOrGit } from "../src/task/review/own-diffs.ts";
import { reviewPrompt } from "../src/task/review/prompts.ts";
import { PR_DIFF_PATH } from "../src/task/workspace.ts";
import { liftPostMergeTrips } from "../src/item/merge-breaker.ts";
import { classifyPostMerge, type BlockingJudge, type Reading } from "../src/task/review/classify.ts";
import type { BlockingRead } from "../src/task/review/blocking-ask.ts";
import { loadFacts, reviewFacts, type FactsDeps } from "../src/item/facts.ts";
import { postMergeEffects } from "../src/effects/followups.ts";
import { ensureItemRow, insertEventLine } from "../src/data/item/index.ts";
import { loadTrips, tripStage } from "../src/data/control/index.ts";
import { redMainBranch, redMainIntentKey } from "../src/item/red-main.ts";
import { endRun, insertRun, insertTask, moveTask, triesAt } from "../src/data/task/index.ts";
import { runTask, TaskStoppedError, type SessionDeps } from "../src/task/session.ts";
import { findingsOf, reviewKind } from "../src/task/kinds/review.ts";
import { loadOwners } from "../src/owners.ts";
import { testDatabase } from "./test-db.ts";
import { causeHolds, next, queuedHold, UNCOVERED_REASON } from "../src/item/next.ts";
import { applyIntent } from "../src/item/reduce.ts";
import { waitLine } from "../src/item/line.ts";
import { AUTO_RULE, type ItemEvent, type ItemRow, type PrFacts, type Question } from "../src/item/contract.ts";
import { HeadMovedError, type FindingClass, type RunEnd, type SessionInput, type Task, type TaskResult } from "../src/task/contract.ts";
import type { Db } from "../src/db/index.ts";
import { InfraError } from "../src/effects/infra.ts";

const NOW = "2026-11-29T10:00:00.000Z";
const REPO = "acme/widget";
const MIRA = { login: "mira", at: "2026-11-29T09:00:00.000Z", via: "github" as const };
const HEAD = "aaa1111aaa1111aaa1111aaa1111aaa1111aaa11";
const LATER = "bbb2222bbb2222bbb2222bbb2222bbb2222bbb22";

function row(over: Partial<ItemRow> = {}): ItemRow {
  return {
    item: { repo: REPO, number: 7 }, kind: "pr", state: "idle", goal: null, fullReview: false, started: null, approved: null,
    acceptedHead: HEAD, seenHead: null, weight: 5, parts: [], authorAsk: null, requests: [], mergeQueued: null, mergeStarted: null,
    mergeRefused: null, triesSince: null, wait: null, parked: null, prNumber: null, redMain: null, ignored: [], carry: null, afterReview: null, version: 1, updatedAt: NOW, ...over,
  };
}

const ready = { first: "mira", ready: true };
function pr(over: Partial<PrFacts> = {}): PrFacts {
  return {
    kind: "pr", item: { repo: REPO, number: 7 }, row: row(), now: NOW, question: null, live: { pushing: null, readOnly: [] },
    tries: {}, runner: { review: ready, fix: ready, "ci-fix": ready, conflict: ready, implement: ready }, ownRunners: {}, repins: {},
    pods: { workspace: true, build: true }, paused: {}, infra: {},
    github: { state: "open", draft: false, head: HEAD, base: "main", defaultBranch: "main", defaultHead: null, author: "lee", authorActiveAt: null, fork: false, maintainerCanModify: true },
    landing: { to: "branch", why: null, resolution: null },
    redMain: null,
    ci: { head: HEAD, state: "green", total: 4, running: 0, failing: [], failingChecks: [], failingRunIds: [], transient: false, rerunsAtHead: 0, noNewFailures: true, forkRunsAwaiting: false, forkApprovalRefused: null, touchesWorkflows: false },
    review: { headAccepted: true, fullCovered: true, finalCovered: true, reviewDone: true, lastReviewTaskId: 12, recommendation: null, recommendationTaskId: null },
    merge: { batch: null, place: null, mergeable: "mergeable", inFlight: null, refused: null, approverCanWrite: true, humanRule: null, ejected: null },
    ...over,
  };
}

function task(over: Partial<Task> = {}): Task {
  return {
    id: 41, item: { repo: REPO, number: 7 }, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null,
    headAtStart: LATER, state: "running", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null,
    sessionId: null, createdAt: NOW, endedAt: null, ...over,
  };
}

const fileDiff = (path: string, body: string) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-x\n+${body}\n`;
const small = fileDiff("src/lib.rs", "fn fixed() {}");
const huge = fileDiff("src/lib.rs", "x".repeat(200_000));
const deps = (o: Partial<ReviewContextDeps>): ReviewContextDeps => ({
  baseRef: async () => "main",
  merged: async () => ({ ok: true, sha: null, text: small }),
  prDiff: async () => ({ ok: true, text: small }),
  ownDiffs: async () => ({ ok: true, before: small, after: small + fileDiff("src/more.rs", "fn more() {}") }),
  upstreams: async () => [],
  ...o,
});

test("a finding's class says whether it blocks", () => {
  const f = findingsOf([
    { title: "Token logged", detail: "d", class: "security", why: "the token is printed" },
    { title: "Drops rows", detail: "d", class: "data-loss" },
    { title: "Old menu breaks", detail: "d", class: "regression" },
    { title: "Rename later", detail: "d", class: null, blocking: true },
    { title: "Unclassed", detail: "d", blocking: true },
    { title: "Loose words", detail: "d", class: "Data Loss" },
    { title: "Post words", detail: "d", class: "not what the PR says" },
    { title: "Unknown class", detail: "d", class: "style", blocking: false },
  ]);
  assert.deepEqual(f.map((x) => x.blocking), [true, true, true, false, true, true, true, true]);
  assert.equal(f[0]!.class, "security");
  assert.equal(f[4]!.class, undefined, "a blocking finding without a valid class stays unclassed");
  assert.deepEqual([f[5]!.class, f[6]!.class, f[7]!.class], ["data-loss", "off-purpose", undefined], "class words are read loosely; an unknown one blocks unclassed");
});

test("a blocking finding neither reader could class stays blocking with no class; one a reader classes gets the class", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  const end: RunEnd = { end: "outcome", outcome: "replied", result: { summary: "s", findings: [{ title: "Odd", detail: "d", blocking: true }] } };
  const pm = task({ scope: "post-merge" });
  const judge = (jev: Reading<FindingClass | null>, haiku: Reading<BlockingRead>): BlockingJudge => ({ jev: async () => jev, haiku: async () => haiku });
  const findings = async (j: BlockingJudge) => { const r = await classifyPostMerge(db, pm, end, j); return r.end === "outcome" ? r.result?.findings ?? [] : []; };
  const unclassed = (fs: Awaited<ReturnType<typeof findings>>) => fs.length === 1 && fs[0]!.blocking && fs[0]!.class === undefined;
  assert.ok(unclassed(await findings(judge("unread", "unread"))), "an outage files a plain follow-up");
  assert.ok(unclassed(await findings(judge("unsure", "unread"))), "no runner took the call");
  assert.ok(unclassed(await findings({ jev: async () => "unsure", haiku: async () => { throw new Error("runner lost"); } })));
  assert.ok(unclassed(await findings(judge("unsure", "unsure"))), "both read it and could not class it");
  assert.equal((await findings(judge("security", "unread")))[0]!.class, "security");
  await t.close();
});

test("a post-merge security finding pauses no merge; a merge breaker of other evidence spares the red-main PR, and post-merge trips are lifted", async () => {
  loadOwners(() => ({ rows: [{ name: "demo", owner: "acme" }], home: "acme" }));
  const t = await testDatabase();
  const db = await t.open({ app: true });
  const at = "2026-11-29T08:00:00.000Z";
  await db.prepare("INSERT INTO tracked_repos (name, added_by, added_at, pipeline) VALUES ('demo', 'op', ?, 1)").run(at);
  await db.prepare("INSERT INTO repos (name, owner, default_branch) VALUES ('demo', 'acme', 'main')").run();
  const items = [[7, "MERGED", "Use the new API", null], [31, "OPEN", "Add a menu", null], [33, "OPEN", "Fix red main", redMainBranch("demo", HEAD)]] as const;
  for (const [n, state, title, branch] of items) {
    await db.prepare("INSERT INTO items (repo, number, kind, state, head_oid, head_ref, head_repo, author, title, body, closing_issues) VALUES ('demo', ?, 'pr', ?, ?, ?, 'acme/demo', 'lee', ?, '', '[]')")
      .run(n, state, HEAD, branch ?? "feature", title);
    await ensureItemRow(db, { repo: "demo", number: n }, "pr", at);
  }
  // PR 33 is the repo's red-main PR: its branch names a default-branch head and AutoCraft recorded the intent to open it.
  const red = { repo: "demo", number: 33 };
  await insertEventLine(db, { item: red, at, kind: "command", actor: null, via: null, data: null, before: null, after: "idle", line: "red main" }, redMainIntentKey(red));
  const merged = { repo: "demo", number: 7 };
  const result: TaskResult = { summary: "s", findings: [{ title: "Token printed in the log", detail: "d", blocking: true, class: "security" }] };
  const review = await insertTask(db, { item: merged, kind: "review", scope: "post-merge", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD }, at);
  await moveTask(db, review.id, ["queued"], { state: "done", at, outcome: "replied", result });
  assert.ok((await postMergeEffects(db, merged, review.id, result)).length > 0, "the finding is filed");
  const deps: Partial<FactsDeps> = {
    layerHealthy: async () => true,
    ownDiffs: async () => ({ ok: false, error: "no git in this test" }), readHead: async () => { throw new Error("no CI logs in this test"); },
  };
  const pausedMerge = async (n: number) => (await loadFacts(db, { repo: "demo", number: n }, NOW, deps))!.paused.merge?.ref ?? null;
  assert.equal((await loadTrips(db, { active: true })).has("merge:demo"), false, "the security finding trips no merge breaker");
  assert.equal(await pausedMerge(31), null, "another PR of the repo merges");

  // An operator's pause holds every merge of the repo but the red-main PR's, and the post-merge lift leaves it.
  await tripStage(db, [{ key: "merge:demo", reason: "merges paused by an operator", evidence: ["operator:op"], at }]);
  assert.ok(await pausedMerge(31), "a plain PR waits on the pause");
  assert.equal(await pausedMerge(33), null, "the red-main PR still merges");
  assert.deepEqual(await liftPostMergeTrips(db), []);
  assert.ok((await loadTrips(db, { active: true })).has("merge:demo"));

  // A trip left by a post-merge review before findings stopped pausing merges is lifted.
  await tripStage(db, [{ key: "merge:other", reason: "merges paused: a security finding in other#7", evidence: [`postmerge:other#7@${review.id}`], at }]);
  assert.deepEqual(await liftPostMergeTrips(db), ["merge:other"]);
  const active = await loadTrips(db, { active: true });
  assert.ok(!active.has("merge:other") && active.has("merge:demo"), "only the post-merge trip is lifted");
  await t.close();
});

test("a change of any size is reviewed: a diff over one read runs the review and its prompt indexes every changed file", async () => {
  const db = {} as Db;
  for (const scope of ["full", "final", "post-merge"] as const) assert.ok("task" in await reviewBeforeRun(db, task({ scope }), deps({})), `the ${scope} review runs`);
  const delta = task({ scope: "delta", trigger: { from: HEAD } });
  assert.ok("task" in await reviewBeforeRun(db, delta, deps({ ownDiffs: async () => ({ ok: true, before: small, after: small + huge }) })), "a large delta runs");
  assert.ok("task" in await reviewBeforeRun(db, delta, deps({ ownDiffs: async () => ({ ok: false, error: "commit gone" }) })), "commits that cannot be separated are judged in the whole diff");

  const lines = (n: number) => Array.from({ length: n }, (_, i) => `let value_${i} = compute(${i}); // ${"y".repeat(30)}`).join("\n+");
  const big = fileDiff("src/small.rs", "fn tiny() {}") + fileDiff("src/engine.rs", lines(3000)) + fileDiff("tests/engine_test.rs", lines(20)) + fileDiff("Cargo.lock", lines(5));
  const input = (diff: string): SessionInput => ({
    task: task(), item: { title: "Rewrite the engine", body: "", comments: [] }, diff, ciLogs: [], instruction: "", parts: [], ownerStatements: [], earlier: null, context: null,
  });
  const prompt = reviewPrompt("full", input(big), null);
  const at = (s: string) => prompt.indexOf(s);
  assert.ok(at("## A large change") > 0 && at(PR_DIFF_PATH) > 0);
  assert.ok(at("- src/engine.rs (+3000 -1)") > 0, "each file with its lines added and removed");
  assert.ok(at("- src/engine.rs") < at("- tests/engine_test.rs (+20 -1; test)") && at("- tests/engine_test.rs") < at("- Cargo.lock (+5 -1; skim)")
    && at("- Cargo.lock") < at("- src/small.rs (+1 -1)"), "most changed first, tests and files to skim marked");
  assert.equal(reviewPrompt("full", input(small), null).indexOf("## A large change"), -1, "a diff one read holds gets no index");
  const bigTests = fileDiff("src/small.rs", "fn tiny() {}") + fileDiff("tests/engine_test.rs", lines(3000));
  assert.ok(reviewPrompt("full", input(bigTests), null).indexOf("## A large change") > 0, "large tests beside small code count toward the read");
  // A fix-up's check judges only the fix-up's own diff: with none it gets no note to review all of the pull request's diff.
  const check = { ...input(big), task: task({ scope: "fix-check", trigger: { fixTask: 2, parts: [1] } }), parts: [{ n: 1, title: "Null check", detail: "Guard the empty row.", source: "review" as const, blocking: true, state: "fixed" as const }] };
  const checkPrompt = reviewPrompt("fix-check", check, null);
  assert.equal(checkPrompt.indexOf("## A large change"), -1);
  assert.ok(checkPrompt.includes("Guard the empty row."), "the check reads each part's detail");
  // A pre-merge review is told once what becomes of its non-blocking findings.
  const approved = { ...input(small), task: task({ scope: "pre-merge" }), standing: { approved: { login: "mira", at: "2026-11-29T01:00:00Z", via: "github" as const }, started: null, goal: "merge" as const } };
  assert.equal(reviewPrompt("pre-merge", approved, null).includes("everything else becomes a follow-up issue"), false);
});

test("a review that finds the PR incomplete asks its author at once and waits for their push", () => {
  const rec = { text: "Wire the new panel into the settings page.", commands: [{ word: "ask-author" as const, words: "Please wire the panel into settings." }] };
  const started = row({ goal: "review", started: MIRA });
  const f = pr({ row: started, review: { ...pr().review, recommendation: rec, recommendationTaskId: 12 } });
  const n = next(f);
  assert.equal(n.type, "wait");
  if (n.type !== "wait") return;
  assert.equal(n.wait.kind, "author");
  const ask = n.effects.find((e) => e.kind === "ask-author");
  assert.ok(ask && ask.kind === "ask-author" && ask.author === "lee" && ask.body.includes("wire the panel"));
  // The same facts send the same effect key: asking again adds nothing.
  const again = next({ ...f, row: { ...started, wait: n.wait, state: "waiting" } });
  assert.ok(again.type === "wait" && again.effects[0]?.key === ask.key);

  // A reply from the author after the ask brings the recommendation to the maintainers.
  const replied = next({ ...f, row: { ...started, wait: n.wait, state: "waiting" }, github: { ...f.github, authorActiveAt: "2026-11-29T11:00:00.000Z" } });
  assert.equal(replied.type, "ask");
  // A review the automatic rule started, a bot's PR, or a recommendation with more than the ask comes to the maintainers.
  assert.equal(next({ ...f, row: row({ goal: "review", started: { ...MIRA, login: AUTO_RULE } }) }).type, "ask");
  assert.equal(next({ ...f, github: { ...f.github, author: "dependabot[bot]" } }).type, "ask");
  assert.equal(next({ ...f, review: { ...f.review, recommendation: { ...rec, commands: [...rec.commands, { word: "close" as const }] } } }).type, "ask");
});

test("a diff neither GitHub nor git gives backs off with its reason named, and the third failure at one head asks a person", async () => {
  const error = "GitHub does not serve the diff (the diff is over GitHub's size limit); git: commit 1a2b3c4 could not be fetched";
  const before = await reviewBeforeRun({} as Db, task(), deps({ prDiff: async () => ({ ok: false, tooLarge: false, error }) }));
  assert.ok("end" in before && before.end.end === "unread", "the review ends before its seed, with no pod");
  // An issue's review has no pull request diff: GitHub's 404 for one does not end it.
  assert.ok("task" in await reviewBeforeRun({} as Db, task({ scope: "issue" }), deps({ prDiff: async () => ({ ok: false, tooLarge: false, error: "gh: Not Found (HTTP 404)" }) })), "an issue review runs");
  if (!("end" in before) || before.end.end !== "unread") return;
  const end = before.end;

  // The end is kept as no work try and no layer's failure, with its reason.
  const t = await testDatabase();
  const db = await t.open({ app: true });
  const item = { repo: REPO, number: 7 };
  const review = await insertTask(db, { item, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: LATER }, NOW);
  const run = await insertRun(db, { taskId: review.id, try: 1, runner: null, callId: null, workspaceId: null, claimedAt: NOW });
  await endRun(db, run.id, end, { at: NOW });
  const tries = (await triesAt(db, item, LATER, null)).review!;
  assert.ok((tries.unread ?? 0) > 0 && tries.infra === 0 && tries.work === 0 && tries.lastUnread === error);
  await t.close();

  const ended = (unread: number) => applyIntent(row(), { item, at: NOW, kind: "run-ended", taskId: review.id, runId: run.id } as ItemEvent,
    { facts: { ...pr(), tries: { review: { ...tries, unread } } }, task: { ...review, state: "running" }, end });
  const first = ended(0);
  const requeued = first.moves.find((m) => m.id === review.id)?.patch;
  assert.ok(requeued?.state === "queued" && requeued.notBefore && requeued.notBefore > NOW && !first.asks.length, "the review is tried again after a backoff");
  const hold = queuedHold({ ...review, notBefore: requeued.notBefore }, { ...pr(), tries: { review: tries } });
  assert.ok(hold !== "harness" && hold.kind === "backoff" && waitLine(hold).includes("could not be read") && waitLine(hold).includes("1a2b3c4"), "the wait names the diff and why");

  const third = ended(2);
  const ask = third.asks[0];
  assert.ok(ask?.kind === "cannot" && ask.cause.kind === "cannot" && ask.cause.rule === "diff-unread" && ask.text.includes(error), "the third failure asks a person, naming the reason");
  assert.equal(third.moves.find((m) => m.id === review.id)?.patch.state, "done");
});

test("a diff read GitHub's rate limit refused is a github infra failure, not an unread diff that counts toward a diff-unread question", async () => {
  const error = "the pull request: gh: API rate limit exceeded for installation ID 123. (HTTP 403)";
  const limited = async () => ({ ok: false as const, tooLarge: false, error });
  const github = (e: unknown) => e instanceof InfraError && e.layer === "github" && e.message.includes(error);
  // No unread end comes back, so nothing adds to tries.unread and no `cannot` diff-unread question is asked, whatever the number of reads.
  for (let i = 0; i < 3; i++) await assert.rejects(reviewBeforeRun({} as Db, task(), deps({ prDiff: limited })), github);
  await assert.rejects(reviewBeforeRun({} as Db, task({ scope: "post-merge" }), deps({ merged: limited })), github);
  // A diff GitHub serves but git cannot read still ends as unread.
  const unread = await reviewBeforeRun({} as Db, task(), deps({ prDiff: async () => ({ ok: false, tooLarge: false, error: "GitHub does not serve the diff (too large); git: fetch failed" }) }));
  assert.ok("end" in unread && unread.end.end === "unread");
});

test("a PR diff read whose head moved since the task started throws HeadMovedError instead of ending as unread", async () => {
  // GitHub's read at a head the PR has left, through the cached git fallback the review reads with: no git read, and the move stays marked.
  const ghMoved = async () => ({ ok: false as const, tooLarge: false, error: `head moved to ${HEAD.slice(0, 7)} since ${LATER.slice(0, 7)}`, moved: HEAD });
  const prDiff = async () => await cachedOrGit(REPO, 7, LATER, ghMoved, async () => { throw new Error("git is not read for a moved head"); });
  // No RunEnd comes back, so nothing adds to tries.unread and no `cannot` question is asked.
  await assert.rejects(reviewBeforeRun({} as Db, task(), deps({ prDiff })), (e: unknown) => e instanceof HeadMovedError && e.from === LATER && e.head === HEAD);
});

test("a review whose head moved is stopped with no try when its task was cancelled, and otherwise ends as a github infra failure that cancels it instead of retrying at the stale head", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  const item = { repo: REPO, number: 7 };
  const review = await insertTask(db, { item, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: LATER }, NOW);
  const run = await insertRun(db, { taskId: review.id, try: 1, runner: null, callId: null, workspaceId: null, claimedAt: NOW });
  const running = { ...review, state: "running" as const };
  const inputs = {
    item: async () => ({ title: "T", body: "", comments: [] }), parts: async () => [], question: async () => null, isPr: async () => true,
    prDiff: async () => ({ ok: false as const, tooLarge: false, error: "head moved", moved: HEAD }), ciLogs: async () => [], ownerStatements: async () => [], quiet: async () => false,
  };
  const sessionDeps = (state: "running" | "cancelled"): SessionDeps => ({
    turn: async () => { throw new Error("the session is not asked"); },
    workspace: { async workspaceFor() { throw new Error("no workspace"); }, async placeInputs() {}, async readChange() { return null; }, async releaseWorkspace() {} },
    gate: async () => { throw new Error("no gate"); }, recordGate: async () => {}, taskState: async () => state, inputs,
  });
  await assert.rejects(runTask(db, running, run, reviewKind, sessionDeps("cancelled")), (e: unknown) => e instanceof TaskStoppedError, "a cancelled review stops");
  const end = await runTask(db, running, run, reviewKind, sessionDeps("running"));
  await t.close();
  assert.ok(end.end === "infra" && end.layer === "github" && end.error.includes("head moved"), `ended ${end.end}`);
  assert.equal(end.movedTo, HEAD, "the end names the live head the read found");

  // The reducer does not retry it at the head the PR has left, whether or not the mirror has seen the move yet: the task is
  // cancelled, with no infra failure counted and no question. An infra end reaches it as `run-lost`.
  const lost = (live: string, e: RunEnd) => applyIntent(row(), {
    item, at: NOW, kind: "run-lost", taskId: review.id, runId: run.id, layer: "github", error: e.end === "infra" ? e.error : "", ...(e.end === "infra" && e.movedTo && { movedTo: e.movedTo }),
  } as ItemEvent, { facts: pr({ github: { ...pr().github, head: live } }), task: running });
  for (const live of [HEAD, LATER]) {
    const moved = lost(live, end);
    assert.equal(moved.moves.find((m) => m.id === review.id)?.patch.state, "cancelled", `cancelled with the stored head at ${live.slice(0, 3)}`);
    assert.ok(!moved.asks.length);
  }
  assert.deepEqual(lost(LATER, end).row.headLeft, { from: LATER, to: HEAD, at: NOW }, "a mirror still at the start head is marked as behind the live head");
  assert.ok(!lost(HEAD, end).row.headLeft, "a mirror that has the move needs no mark");
  const plain: RunEnd = { end: "infra", layer: "github", error: "GitHub answered 502" };
  const retried = lost(LATER, plain).moves.find((m) => m.id === review.id)?.patch;
  assert.ok(retried?.state === "queued" && retried.notBefore && retried.notBefore > NOW, "at the head it started at, a github failure that found no move is retried as before");
  const ended = applyIntent(row(), { item, at: NOW, kind: "run-ended", taskId: review.id, runId: run.id } as ItemEvent, { facts: pr({ github: { ...pr().github, head: HEAD } }), task: running, end: plain });
  assert.equal(ended.moves.find((m) => m.id === review.id)?.patch.state, "cancelled", "a review whose stored head moved on is cancelled on any github end");
});

test("while a run's live head is not in the mirror, no new work starts at the stale head; the mirror's read or head move ends the wait", () => {
  const left = { from: HEAD, to: LATER, at: NOW };
  const marked = row({ goal: "review", started: MIRA, headLeft: left });
  const idle = pr({ row: row({ goal: "review", started: MIRA }), review: { ...pr().review, fullCovered: false, finalCovered: false, reviewDone: false, lastReviewTaskId: null } });
  const starts = next(idle);
  assert.equal(starts.type, "start-task", "without the mark the review starts");
  if (starts.type !== "start-task") return;
  assert.equal(starts.task.headAtStart, HEAD);

  const facts = reviewFacts(marked, HEAD, [], [], null);
  assert.equal(facts.headLeft, LATER, "no read since the run found the move");
  assert.equal(reviewFacts(marked, HEAD, [], [], "2026-11-29T09:59:00Z").headLeft, LATER, "a read that started before the run found it proves nothing");
  assert.equal(reviewFacts(marked, HEAD, [], [], "2026-11-29T10:01:00Z").headLeft, undefined, "a read since then shows the head GitHub has");
  assert.equal(reviewFacts(marked, LATER, [], [], null).headLeft, undefined, "a mirror at another head is past the mark");

  const waiting = next({ ...idle, row: marked, review: { ...idle.review, headLeft: facts.headLeft } });
  assert.ok(waiting.type === "wait" && waiting.wait.kind === "github" && waiting.wait.detail.what === "mirror", `no review starts at the stale head: ${waiting.type}`);

  // The head-moved event of the live head clears the mark, and the review starts there.
  const moved = applyIntent(marked, { item: marked.item, at: NOW, kind: "head-moved", head: LATER, own: false, pusher: "lee" } as ItemEvent, { facts: { ...idle, row: marked } });
  assert.ok(!moved.row.headLeft, "the head move clears the mark");
  assert.equal(reviewFacts(moved.row, LATER, [], [], null).headLeft, undefined);
  const after = next({ ...idle, row: moved.row, github: { ...idle.github, head: LATER } });
  assert.ok(after.type === "start-task" && after.task.headAtStart === LATER, `the review starts at the live head: ${after.type}`);
});

test("changed files a review did not read keep a head off the automatic rule until a later review reads them all; a person's approval merges", () => {
  const ruled = row({ goal: "merge", started: { ...MIRA, login: AUTO_RULE, via: "auto" as const }, approved: { ...MIRA, login: AUTO_RULE, via: "auto" as const } });
  const uncovered = { taskId: 12, files: ["src/engine/huge.rs", "src/engine/other.rs"] };
  const f = pr({ row: ruled, sensitive: [], review: { ...pr().review, uncovered } });
  const n = next(f);
  assert.ok(n.type === "ask" && n.ask.text.includes(UNCOVERED_REASON) && n.ask.text.includes("src/engine/huge.rs"), "the rule does not take the head");
  if (n.type !== "ask") return;
  const question = { id: 1, item: f.item, kind: n.ask.kind, text: n.ask.text, recommendation: n.ask.recommendation, options: n.ask.options ?? [], cause: n.ask.cause, state: "open", askedAt: NOW } as Question;
  assert.ok(causeHolds(question, f), "the question stands while that review is the newest");
  assert.ok(!causeHolds(question, { ...f, review: { ...f.review, lastReviewTaskId: 13, uncovered: undefined } }), "a later review that read every file ends it");
  assert.notEqual(next({ ...f, review: { ...f.review, uncovered: undefined } }).type, "ask", "with every file read the rule goes on");

  const approved = row({ goal: "merge", started: MIRA, approved: MIRA });
  assert.deepEqual(next(pr({ row: approved, review: { ...pr().review, uncovered } })), next(pr({ row: approved })), "a person's approval merges as if every file was read");
});

test("a post-merge review of a head the pre-merge review covered reads only what the merge landed beyond it, and runs no model when that is nothing", async () => {
  const db = {} as Db;
  const pm = (trigger: Task["trigger"]) => task({ scope: "post-merge", headAtStart: LATER, trigger });
  const resolved = small + fileDiff("src/merge.rs", "fn resolved() {}");
  // The merge landed exactly the diff the pre-merge review read: the run ends with no model call.
  const same = await reviewBeforeRun(db, pm({ reviewed: HEAD }), deps({ prDiffAt: async () => ({ ok: true, text: small }) }));
  assert.ok("end" in same && same.end.end === "outcome" && same.end.outcome === "nothing-to-do", JSON.stringify(same));
  // It landed a conflict resolution beyond it: the review runs on that difference alone.
  const differs = deps({ merged: async () => ({ ok: true, sha: null, text: resolved }), prDiffAt: async () => ({ ok: true, text: small }) });
  assert.ok("task" in await reviewBeforeRun(db, pm({ reviewed: HEAD }), differs));
  const ctx = await reviewKind.context(db, pm({ reviewed: HEAD }), differs);
  assert.ok(ctx.diff?.includes("src/merge.rs") && !ctx.diff.includes("src/lib.rs"), ctx.diff ?? "");
  // A car fix landed with it: the review runs even when the PR's own diff landed as read.
  assert.ok("task" in await reviewBeforeRun(db, pm({ reviewed: HEAD, carFixes: [{ car: 3, tip: HEAD, commit: LATER }] }), deps({ prDiffAt: async () => ({ ok: true, text: small }) })));
  // The reviewed head's diff cannot be read: all of what landed is reviewed.
  const unread = await reviewKind.context(db, pm({ reviewed: HEAD }), deps({ merged: async () => ({ ok: true, sha: null, text: resolved }), prDiffAt: async () => ({ ok: false, tooLarge: false, error: "gone" }) }));
  assert.equal(unread.diff, resolved);
});

test("a pre-merge review marks its non-blocking findings in the PR's files and posts only with findings; a fix-up check keeps only blocking ones", () => {
  const input = (t: Task): SessionInput => ({
    task: t, item: { title: "Guard empty rows", body: "", comments: [] }, diff: small, ciLogs: [], instruction: "", parts: [], ownerStatements: [], earlier: null, context: null,
  });
  const pre = task({ scope: "pre-merge" });
  // The session's reports as written, read by the review kind as in production.
  const report = JSON.parse(JSON.stringify({ outcome: "replied", summary: "two small things", findings: [
    { title: "Unclear name", detail: "d", class: null, file: "src/lib.rs", line: 1 },
    { title: "Old helper", detail: "d", class: null, file: "src/other.rs", line: 1 },
    { title: "Drops rows", detail: "d", class: "regression", file: "src/lib.rs", line: 1 },
  ] }));
  const end = reviewKind.end(pre, report, input(pre));
  assert.ok(end.end === "outcome" && end.outcome === "replied");
  assert.deepEqual(end.result?.findings?.map((f) => [f.title, f.inPr === true]), [["Unclear name", true], ["Old helper", false], ["Drops rows", false]]);
  assert.ok(end.result?.reply, "a pre-merge review with findings is posted");
  const clean = reviewKind.end(pre, { outcome: "replied", summary: "nothing" }, input(pre));
  assert.ok(clean.end === "outcome" && !clean.result?.reply, "one with none says nothing on the item");
  const asked = reviewKind.end(pre, { outcome: "needs-decision", summary: "?" }, input(pre));
  assert.ok(asked.end === "outcome" && asked.outcome === "failed", "the pre-merge review asks no decision");

  const check = task({ scope: "fix-check", trigger: { fixTask: 12, parts: [2] } });
  const checked = reviewKind.end(check, JSON.parse(JSON.stringify({ outcome: "replied", summary: "s", findings: [
    { title: "Part 2 is still open", detail: "d", class: "regression", file: "src/lib.rs", line: 1, part: 2 },
    { title: "Names part 5", detail: "d", class: "regression", file: "src/lib.rs", line: 2, part: 5 },
    { title: "Style", detail: "d", class: null, file: "src/lib.rs", line: 3 },
    { title: "Name still unclear", detail: "d", class: null, file: "src/lib.rs", line: 4, part: 2 },
  ] })), input(check));
  assert.ok(checked.end === "outcome" && checked.outcome === "replied" && !checked.result?.reply);
  assert.deepEqual(checked.result?.findings?.map((f) => [f.title, f.part ?? null]), [["Part 2 is still open", 2], ["Names part 5", null], ["Name still unclear", 2]], "a finding that names a targeted part is kept whatever its class");
  assert.ok(!(end.result?.reply ?? "").includes("merge after CI passes"), "a pre-merge review whose findings AutoCraft fixes first does not tell the maintainer to merge");
});
