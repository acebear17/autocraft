// Infra retries at one head end: the same infrastructure error again and again asks a person instead of retrying for days.
import { test } from "node:test";
import assert from "node:assert/strict";
import { beginStage, endRun, insertRun, insertTask, loadRun, loadTask, markStop, moveTask, triesAt } from "../src/data/task/index.ts";
import { addOwnPush, landOwnPush } from "../src/data/control/index.ts";
import { applyIntent } from "../src/item/reduce.ts";
import { causeHolds } from "../src/item/next.ts";
import { retryRule } from "../src/task/retry.ts";
import { runTask, type SessionDeps } from "../src/task/session.ts";
import { gateStage } from "../src/task/journal.ts";
import { fixKind } from "../src/task/kinds/fix.ts";
import { testDatabase } from "./test-db.ts";
import { loadEvalFacts } from "../src/data/eval/index.ts";
import { detect } from "../src/eval/detect.ts";
import { INFRA_GIVE_UP_MAX, INFRA_SAME_MAX, NO_ROOM, type InfraLayer, type SessionReport } from "../src/task/contract.ts";
import type { ItemEvent, ItemRow, PrFacts, Question, Tries } from "../src/item/contract.ts";
import type { RunEnd, Task } from "../src/task/contract.ts";

const NOW = "2026-12-05T10:00:00.000Z";
const REPO = "acme/widget";
const HEAD = "aaa1111aaa1111aaa1111aaa1111aaa1111aaa11";
const item = { repo: REPO, number: 7 };

function row(): ItemRow {
  return {
    item, kind: "pr", state: "working", goal: "merge", fullReview: false, started: null, approved: null,
    acceptedHead: HEAD, seenHead: null, weight: 5, parts: [], authorAsk: null, requests: [], mergeQueued: null, mergeStarted: null,
    mergeRefused: null, triesSince: null, wait: null, parked: null, prNumber: null, redMain: null, ignored: [], carry: null, afterReview: null, version: 1, updatedAt: NOW,
  };
}

const ready = { first: "mira", ready: true };
function pr(tries: Tries): PrFacts {
  return {
    kind: "pr", item, row: row(), now: NOW, question: null, live: { pushing: null, readOnly: [] },
    tries: { fix: tries }, runner: { review: ready, fix: ready, "ci-fix": ready, conflict: ready, implement: ready }, ownRunners: {}, repins: {},
    pods: { workspace: true, build: true }, paused: {}, infra: {},
    github: { state: "open", draft: false, head: HEAD, base: "main", defaultBranch: "main", defaultHead: null, author: "lee", authorActiveAt: null, fork: false, maintainerCanModify: true },
    landing: { to: "branch", why: null, resolution: null },
    redMain: null,
    ci: { head: HEAD, state: "green", total: 4, running: 0, failing: [], failingChecks: [], failingRunIds: [], transient: false, rerunsAtHead: 0, noNewFailures: true, forkRunsAwaiting: false, forkApprovalRefused: null, touchesWorkflows: false },
    review: { headAccepted: true, fullCovered: true, finalCovered: true, reviewDone: true, lastReviewTaskId: 12, recommendation: null, recommendationTaskId: null },
    merge: { batch: null, place: null, mergeable: "mergeable", inFlight: null, refused: null, approverCanWrite: true, humanRule: null, ejected: null },
  };
}

const lost = (task: Task, runId: number, error: string, tries: Tries, layer: InfraLayer = "lint") => applyIntent(row(), { item, at: NOW, kind: "run-lost", taskId: task.id, runId, layer, error } as ItemEvent,
  { facts: pr(tries), task: { ...task, state: "running" } });

test("a task whose runs keep ending on the same infrastructure error at one head stops retrying and asks, while one transient end retries", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  const fix = await insertTask(db, { item, kind: "fix", scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD }, NOW);
  // Each build task has its own id, so the errors differ only in their numbers. The path is a host's own, from the commit's tree.
  const path = "/srv/build-host/someone/checkout/node_modules";
  const error = (n: number) => `build task ${4300 + n} failed before any step ran: source failed: symlink to an absolute path: ${path}`;

  const first = lost(fix, 0, error(0), (await triesAt(db, item, HEAD, null)).fix!);
  const requeued = first.moves.find((m) => m.id === fix.id)?.patch;
  assert.ok(requeued?.state === "queued" && requeued.notBefore && requeued.notBefore > NOW && !first.asks.length, "a single infra end backs off and runs again");

  let asked: ReturnType<typeof lost> | null = null, runs = 0;
  while (!asked && runs < INFRA_GIVE_UP_MAX) {
    const run = await insertRun(db, { taskId: fix.id, try: 1, runner: null, callId: null, workspaceId: null, claimedAt: NOW });
    const it = lost(fix, run.id, error(runs), (await triesAt(db, item, HEAD, null)).fix!);
    runs++;
    if (it.asks.length) asked = it;
    else await endRun(db, run.id, { end: "infra", layer: "lint", error: error(runs) }, { at: NOW });
  }
  await t.close();
  assert.ok(asked, `the task still retried after ${runs} identical infra ends`);
  const ask = asked.asks[0];
  assert.ok(ask?.kind === "cannot" && ask.cause.kind === "cannot" && ask.cause.rule === "infra-repeats" && ask.text.includes("symlink to an absolute path"), "a person is asked, with the error named");
  assert.ok(!ask.text.includes(path) && !ask.text.includes("build-host"), "the question does not quote the absolute path");
  assert.equal(asked.moves.find((m) => m.id === fix.id)?.patch.state, "done", "the task ends");
  assert.ok(runs < INFRA_GIVE_UP_MAX, "the same error ends it before the overall cap");
});

test("ends that found no room never end the task, and the infra-repeats question gives way to new code or a recovered layer, not to a plain pass", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  const fix = await insertTask(db, { item, kind: "fix", scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD }, NOW);
  const full = `${NO_ROOM} no user-local helper took the call in time`;
  for (let i = 0; i < INFRA_GIVE_UP_MAX + 2; i++) {
    const run = await insertRun(db, { taskId: fix.id, try: 1, runner: null, callId: null, workspaceId: null, claimedAt: NOW });
    const it = lost(fix, run.id, full, (await triesAt(db, item, HEAD, null)).fix!, "runner");
    assert.ok(!it.asks.length && it.moves.find((m) => m.id === fix.id)?.patch.state === "queued", `run ${i + 1} with no room for its call ended the task`);
    await endRun(db, run.id, { end: "infra", layer: "runner", error: full }, { at: NOW });
  }
  await t.close();

  const asked = "2026-12-05T10:00:00.000Z", later = "2026-12-05T11:00:00.000Z", before = "2026-12-05T09:00:00.000Z";
  const question = { id: 1, item, kind: "cannot", state: "open", text: "", recommendation: [], options: [], taskId: fix.id, askedAt: asked, inbox: [],
    cause: { kind: "cannot", head: HEAD, rule: "infra-repeats", detail: "", taskId: fix.id, layer: "github" } } as unknown as Question;
  const facts = (extra: Partial<PrFacts>): PrFacts => ({ ...pr({ head: HEAD, since: null, work: 0, infra: 12 }), now: later, ...extra });
  assert.ok(causeHolds(question, facts({})), "the question holds with nothing changed");
  assert.ok(causeHolds(question, facts({ layerChecks: { github: { healthy: true, at: later, since: before } } })), "a check that passes again, as it did before, does not end it");
  assert.ok(!causeHolds(question, facts({ layerChecks: { github: { healthy: true, at: later, since: later } } })), "the layer's check passing again after a failure ends it");
  assert.ok(!causeHolds(question, facts({ released: later })), "new code released after the question ends it");
  // The try after it goes on with the streak of the task that asked: the same error asks again at once.
  const streak: Tries = { head: HEAD, since: null, work: 0, infra: INFRA_SAME_MAX, infraBound: INFRA_SAME_MAX, sameInfra: { key: "boom", n: INFRA_SAME_MAX, taskId: fix.id, carries: true } };
  assert.equal(retryRule(streak, { end: "infra", layer: "github", error: "boom" }, NOW, 0, fix.id + 1).type, "cannot", "the same end after the extra try asks again");
  assert.equal(retryRule({ ...streak, sameInfra: { ...streak.sameInfra!, carries: undefined } }, { end: "infra", layer: "github", error: "boom" }, NOW, 0, fix.id + 1).type, "infra", "another task starts its own streak");

  // The ask after the extra try is marked, so a layer whose check keeps flipping does not ask and withdraw it again and again.
  const again = retryRule(streak, { end: "infra", layer: "github", error: "boom" }, NOW, 0, fix.id + 1);
  assert.ok(again.type === "cannot" && again.block.retried, "the ask past the bound is marked as the one after a cleared question");
  const below: Tries = { ...streak, infra: INFRA_SAME_MAX - 1, infraBound: INFRA_SAME_MAX - 1, sameInfra: { ...streak.sameInfra!, n: INFRA_SAME_MAX - 1 } };
  const firstAsk = retryRule(below, { end: "infra", layer: "github", error: "boom" }, NOW, 0, fix.id);
  assert.ok(firstAsk.type === "cannot" && !firstAsk.block.retried, "the first ask, at the bound, is not marked");
  const retried = { ...question, cause: { ...question.cause, retried: true } } as Question;
  assert.ok(causeHolds(retried, facts({ layerChecks: { github: { healthy: true, at: later, since: later } } })), "a flip back to passing does not end the question asked after the extra try");
  assert.ok(!causeHolds(retried, facts({ released: later })), "new code released after it still ends it");
  const reduced = lost({ ...fix, id: fix.id + 1 }, 1, "boom", streak, "github");
  const ask = reduced.asks[0];
  assert.ok(ask?.kind === "cannot" && ask.cause.kind === "cannot" && ask.cause.rule === "infra-repeats" && ask.cause.retried, "the question's cause keeps the mark");
});

test("infra ends before the newest outcome do not count toward the overall cap, at a head and for an issue", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  const errors = ["the clone failed", "the pod was evicted"];
  const failRuns = async (task: Task, n: number) => {
    for (let i = 0; i < n; i++) {
      const run = await insertRun(db, { taskId: task.id, try: 1, runner: null, callId: null, workspaceId: null, claimedAt: NOW });
      await endRun(db, run.id, { end: "infra", layer: "workspace", error: errors[i % 2]! }, { at: NOW });
    }
  };
  const spec = { item, kind: "fix" as const, scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null };
  const first = await insertTask(db, { ...spec, headAtStart: HEAD }, NOW);
  await failRuns(first, INFRA_GIVE_UP_MAX - 2);
  const done = await insertRun(db, { taskId: first.id, try: 1, runner: null, callId: null, workspaceId: null, claimedAt: NOW });
  await endRun(db, done.id, { end: "outcome", outcome: "nothing-to-do", result: { summary: "Nothing left to fix" } }, { at: NOW });
  await moveTask(db, first.id, ["queued"], { state: "done", at: NOW, outcome: "nothing-to-do", result: { summary: "Nothing left to fix" } });
  // An issue's tasks start at the default branch head of their time.
  const second = await insertTask(db, { ...spec, headAtStart: "bbb2222bbb2222bbb2222bbb2222bbb2222bbb22" }, NOW);
  await failRuns(second, INFRA_GIVE_UP_MAX - 2);
  const atAll = (await triesAt(db, item, null, null)).fix!;
  await t.close();
  assert.ok(atAll.infra >= 2 * (INFRA_GIVE_UP_MAX - 2), "every infra end still counts toward the backoff series");
  const d = retryRule(atAll, { end: "infra", layer: "workspace", error: errors[0]! }, NOW, 0, second.id);
  assert.notEqual(d.type, "cannot", "the ends before the outcome do not cap the task");
});

test("a fresh run whose head moved to its own push, shown only by an open gate stage of the task and the landed push, ends pushed with the stored report, also in a new run after the sweep ended the cut one", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  const PUSHED = "ccc3333ccc3333ccc3333ccc3333ccc3333ccc33";
  const deps: SessionDeps = {
    turn: async () => { throw new Error("the session is not asked"); },
    workspace: {
      async workspaceFor(_d, s, seed) { return { id: "5", repo: s.item.repo, head: seed.ref ?? HEAD }; },
      async placeInputs() {}, async readChange() { return null; }, async releaseWorkspace() {},
    },
    gate: async () => { throw new Error("the gate does not run again"); },
    recordGate: async () => {},
    taskState: async () => "running",
    inputs: {
      item: async () => ({ title: "Crash", body: "", comments: [] }), parts: async () => [], question: async () => null, isPr: async () => true,
      prDiff: async () => ({ ok: false, tooLarge: false, error: "head moved", moved: PUSHED }), ciLogs: async () => [], ownerStatements: async () => [], quiet: async () => false,
    },
  };
  const report: SessionReport = { outcome: "pushed", summary: "Fix the crash" };
  const fixTask = await insertTask(db, { item, kind: "fix", scope: null, pushes: true, instruction: null, trigger: { parts: [1, 2] }, requestedBy: null, headAtStart: HEAD }, NOW);
  const task = { ...(await loadTask(db, fixTask.id))!, state: "running" as const };
  const run = await insertRun(db, { taskId: task.id, try: 1, runner: null, callId: null, workspaceId: null, claimedAt: NOW });
  const counts = { refusals: 0, reportAsks: 0, emptyAsks: 0, unusableAsks: 0, lintAsks: 0 };
  await beginStage(db, run.id, gateStage("11"), { call: "11", turn: 1, counts, report, model: "opus", input: { commit: PUSHED } }, NOW);

  const unproven = await runTask(db, task, run, fixKind, deps);
  assert.equal(unproven.end, "infra", "a stage whose push is not recorded as landed proves nothing: the move stays a failure");

  await addOwnPush(db, { repo: item.repo, number: item.number, from: HEAD, to: PUSHED, action: "fix", lines: 3 }, NOW);
  await landOwnPush(db, { repo: item.repo, number: item.number, to: PUSHED }, NOW);
  const end = await runTask(db, task, run, fixKind, deps);
  // The cut run ended by the sweep: the task's next run is a new row, and the open stage is in the ended run's journal.
  await endRun(db, run.id, { end: "infra", layer: "runner", error: "the task was running with no run; the sweep ended its try" }, { at: NOW });
  const next = await insertRun(db, { taskId: task.id, try: 1, runner: null, callId: null, workspaceId: null, claimedAt: NOW });
  const later = await runTask(db, task, next, fixKind, deps);
  await t.close();
  for (const [which, e] of [["the cut run", end], ["the next run", later]] as const) {
    assert.ok(e.end === "outcome" && e.outcome === "pushed", `${which} ended ${e.end}`);
    assert.equal(e.pushedHead, PUSHED);
    assert.equal(e.result.summary, "Fix the crash", `${which}: the end is the stored report's`);
    assert.deepEqual(e.result.fixedParts, [1, 2], `${which}: with the parts its push fixed`);
    assert.ok(!e.result.reportLost);
  }
});

test("runs that ended at a head the PR had left are no step failure in the self-evaluation; the same github ends without a move are", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  const LIVE = "ddd4444ddd4444ddd4444ddd4444ddd4444ddd44";
  const error = `the diff of ${REPO}#7 could not be read: the head moved to ${LIVE.slice(0, 7)} since ${HEAD.slice(0, 7)}`;
  const runs = async (n: number, end: RunEnd): Promise<void> => {
    for (let i = 0; i < n; i++) {
      const task = await insertTask(db, { item: { repo: REPO, number: 10 + i }, kind: "review", scope: null, pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD }, NOW);
      const run = await insertRun(db, { taskId: task.id, try: 1, runner: null, callId: null, workspaceId: null, claimedAt: NOW });
      await endRun(db, run.id, end, { at: NOW });
    }
  };
  const since = Date.parse(NOW) - 3_600_000;
  const failing = async (): Promise<string[]> => {
    const facts = await loadEvalFacts(db, { sinceMs: since, mergedSinceMs: since, buildsSinceMs: since });
    return detect({ facts, checks: [], nowMs: Date.parse(NOW) + 60_000, runnerFreshMs: 0 }).filter((g) => g.detector === "step-failing").map((g) => g.key);
  };
  await runs(4, { end: "infra", layer: "github", error, movedTo: LIVE });
  const moved = await failing();
  await runs(4, { end: "infra", layer: "github", error });
  const plain = await failing();
  await t.close();
  assert.deepEqual(moved, [], "ends at a head the PR had left raise no step-failing group");
  assert.equal(plain.length, 1, "the same github ends without a move do");
});

test("a fix task whose run found the PR's live head elsewhere is cancelled, not backed off, while the mirror still shows its start head, and the end counts toward no infra bound", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  const LIVE = "ddd4444ddd4444ddd4444ddd4444ddd4444ddd44";
  const fix = await insertTask(db, { item, kind: "fix", scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD }, NOW);
  const error = `the diff of ${REPO}#7 could not be read: the head moved to ${LIVE.slice(0, 7)} since ${HEAD.slice(0, 7)}`;
  const moved: RunEnd = { end: "infra", layer: "github", error, movedTo: LIVE };
  const run = await insertRun(db, { taskId: fix.id, try: 1, runner: null, callId: null, workspaceId: null, claimedAt: NOW });
  await endRun(db, run.id, moved, { at: NOW });
  const kept = (await loadRun(db, run.id))?.end;
  const tries = (await triesAt(db, item, HEAD, null)).fix!;
  await t.close();
  assert.ok(kept?.end === "infra" && kept.movedTo === LIVE, "the stored end keeps the live head");
  assert.ok(tries.infra === 0 && !tries.infraBound && !tries.sameInfra && !tries.lastLayer, "the end is no infra failure of the task's");

  // The stored head is still the start head (pr() has HEAD): no webhook or sync has shown the move yet.
  const atBound: Tries = { head: HEAD, since: null, work: 0, infra: INFRA_GIVE_UP_MAX, infraBound: INFRA_GIVE_UP_MAX, sameInfra: { key: "x", n: INFRA_SAME_MAX, taskId: fix.id } };
  for (const counts of [{ head: HEAD, since: null, work: 0, infra: 0 }, atBound]) {
    const it = applyIntent(row(), { item, at: NOW, kind: "run-lost", taskId: fix.id, runId: run.id, layer: "github", error, movedTo: LIVE } as ItemEvent,
      { facts: pr(counts), task: { ...fix, state: "running" } });
    assert.equal(it.moves.find((m) => m.id === fix.id)?.patch.state, "cancelled", `infra ${counts.infra}: the task is cancelled`);
    assert.ok(!it.asks.length, `infra ${counts.infra}: nobody is asked`);
    assert.deepEqual(it.row.headLeft, { from: HEAD, to: LIVE, at: NOW });
  }
  const plain = lost(fix, run.id, error, { head: HEAD, since: null, work: 0, infra: 0 }, "github");
  assert.equal(plain.moves.find((m) => m.id === fix.id)?.patch.state, "queued", "a github end that found no move backs off as before");
});

test("a person's read-only do whose run found the head moved is cancelled and asked again at the live head", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  const LIVE = "ddd4444ddd4444ddd4444ddd4444ddd4444ddd44";
  const by = { login: "mira", at: NOW, via: "github" as const };
  const ask = await insertTask(db, { item, kind: "do", scope: "read-only", pushes: false, instruction: "why is this slow?", trigger: {}, requestedBy: by, headAtStart: HEAD }, NOW);
  const run = await insertRun(db, { taskId: ask.id, try: 1, runner: null, callId: null, workspaceId: null, claimedAt: NOW });
  await t.close();
  const counts = { head: HEAD, since: null, work: 0, infra: 0 };
  const it = applyIntent(row(), { item, at: NOW, kind: "run-lost", taskId: ask.id, runId: run.id, layer: "github", error: "head moved", movedTo: LIVE } as ItemEvent,
    { facts: pr(counts), task: { ...ask, state: "running" } });
  assert.equal(it.moves.find((m) => m.id === ask.id)?.patch.state, "cancelled");
  assert.ok(!it.asks.length, "nobody is asked");
  assert.equal(it.row.requests.length, 1, "the question is put back");
  assert.ok(it.row.requests[0]!.kind === "do" && it.row.requests[0]!.instruction === "why is this slow?" && it.row.requests[0]!.headAtStart === null, "for the live head");
});

// Minutes after NOW, so each end has a later time than the one before it.
const minute = (n: number) => new Date(Date.parse(NOW) + n * 60_000).toISOString();

test("a live task's infra bound is not reset by a moved `since` or by a stop its next run did not go on from", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  const fix = await insertTask(db, { item, kind: "fix", scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD }, NOW);
  // Two errors in turn: the same-error streak never decides, so the overall bound must.
  const errors = ["GitHub answered 502 Bad Gateway", "GitHub API timed out"];
  let since: string | null = null, at = 0, ends = 0, asked: ReturnType<typeof lost> | null = null;
  let afterMove: Tries | null = null;
  while (!asked && ends < INFRA_GIVE_UP_MAX + 2) {
    if (ends === 3) {
      // A progress stop whose next run started over at the kind's seed: it was no progress the bound can start from.
      const stop = await insertRun(db, { taskId: fix.id, try: 1, runner: null, callId: null, workspaceId: null, claimedAt: minute(at) });
      await endRun(db, stop.id, { end: "stopped", limit: "idle", error: "no progress", note: "" }, { at: minute(++at) });
      await markStop(db, stop.id, false);
    }
    // A push or a command moved the item's `triesSince` past every end so far; the task stays queued.
    if (ends === 6) since = minute(++at);
    const run = await insertRun(db, { taskId: fix.id, try: 1, runner: null, callId: null, workspaceId: null, claimedAt: minute(at) });
    const tries = (await triesAt(db, item, HEAD, since)).fix!;
    if (ends === 8) afterMove = tries;
    const error = errors[ends % 2]!;
    const it = lost(fix, run.id, error, tries, "github");
    ends++;
    if (it.asks.length) asked = it;
    else await endRun(db, run.id, { end: "infra", layer: "github", error }, { at: minute(++at) });
  }
  await t.close();
  assert.ok(afterMove && afterMove.infra < (afterMove.infraBound ?? 0), "the backoff series starts over at the new `since` while the bound keeps counting");
  assert.ok(asked, `the live task still retried after ${ends} infra ends`);
  const ask = asked.asks[0];
  assert.ok(ask?.kind === "cannot" && ask.cause.kind === "cannot" && ask.cause.rule === "infra-repeats", "a person is asked");
  assert.ok(ends <= INFRA_GIVE_UP_MAX, `asked only after ${ends} infra ends`);
});

test("an outcome end or a stop the next run went on from still resets a live task's infra bound", async () => {
  const errors = ["GitHub answered 502 Bad Gateway", "GitHub API timed out"];
  for (const which of ["a stop that went on", "a failed outcome", "a second stop after one that went on"]) {
    const t = await testDatabase();
    const db = await t.open({ app: true });
    const fix = await insertTask(db, { item, kind: "fix", scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD }, NOW);
    let at = 0;
    if (which === "a second stop after one that went on") {
      // The task went on from its first stop once, so its second stop is past the limit: a failed work try, left unmarked as
      // the session leaves it.
      const first = await insertRun(db, { taskId: fix.id, try: 1, runner: null, callId: null, workspaceId: null, claimedAt: minute(at) });
      await endRun(db, first.id, { end: "stopped", limit: "idle", error: "no progress", note: "" }, { at: minute(++at) });
      await markStop(db, first.id, true);
    }
    for (let i = 0; i < INFRA_GIVE_UP_MAX - 1; i++) {
      const run = await insertRun(db, { taskId: fix.id, try: 1, runner: null, callId: null, workspaceId: null, claimedAt: minute(at) });
      await endRun(db, run.id, { end: "infra", layer: "github", error: errors[i % 2]! }, { at: minute(++at) });
    }
    const before = (await triesAt(db, item, HEAD, null)).fix!;
    const progress = await insertRun(db, { taskId: fix.id, try: 1, runner: null, callId: null, workspaceId: null, claimedAt: minute(at) });
    const end: RunEnd = which === "a failed outcome" ? { end: "outcome", outcome: "failed", why: "the tests still fail" } : { end: "stopped", limit: "idle", error: "no progress", note: "" };
    await endRun(db, progress.id, end, { at: minute(++at) });
    if (which === "a stop that went on") await markStop(db, progress.id, true);
    const run = await insertRun(db, { taskId: fix.id, try: 1, runner: null, callId: null, workspaceId: null, claimedAt: minute(at) });
    await endRun(db, run.id, { end: "infra", layer: "github", error: errors[0]! }, { at: minute(++at) });
    const next = await insertRun(db, { taskId: fix.id, try: 1, runner: null, callId: null, workspaceId: null, claimedAt: minute(at) });
    const after = (await triesAt(db, item, HEAD, null)).fix!;
    const it = lost(fix, next.id, errors[1]!, after, "github");
    await t.close();
    assert.ok((after.infraBound ?? 0) < (before.infraBound ?? 0), `${which}: the bound counts only the ends after it`);
    assert.ok(!it.asks.some((a) => a.kind === "cannot"), `${which}: the end after it does not ask`);
  }
});

test("a stop that went on and is then dropped still resets the infra bound", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  const fix = await insertTask(db, { item, kind: "fix", scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD }, NOW);
  let at = 0;
  for (let i = 0; i < 8; i++) {
    const run = await insertRun(db, { taskId: fix.id, try: 1, runner: null, callId: null, workspaceId: null, claimedAt: minute(at) });
    await endRun(db, run.id, { end: "infra", layer: "github", error: ["GitHub answered 502 Bad Gateway", "GitHub API timed out"][i % 2]! }, { at: minute(++at) });
  }
  const stop = await insertRun(db, { taskId: fix.id, try: 1, runner: null, callId: null, workspaceId: null, claimedAt: minute(at) });
  await endRun(db, stop.id, { end: "stopped", limit: "idle", error: "no progress", note: "" }, { at: minute(++at) });
  await markStop(db, stop.id, true);
  const run = await insertRun(db, { taskId: fix.id, try: 1, runner: null, callId: null, workspaceId: null, claimedAt: minute(at) });
  await endRun(db, run.id, { end: "infra", layer: "github", error: "GitHub answered 502 Bad Gateway" }, { at: minute(++at) });
  // The next run looks at the same pending stop again, and its workspace is gone.
  await markStop(db, stop.id, false);
  const tries = (await triesAt(db, item, HEAD, null)).fix!;
  await t.close();
  assert.equal(tries.infraBound, 1, "the bound counts only the end after the stop that went on");
});

test("after an infra-repeats question, the next task at the head backs off on a different infra error and asks again only on the same one", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  const spec = { item, kind: "fix" as const, scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD };
  const first = await insertTask(db, spec, NOW);
  // The streak's error A ends the run of ends, B breaks it up before: the overall bound asks, not the same-error streak.
  const A = "GitHub answered 502 Bad Gateway", B = "GitHub API timed out";
  const errorAt = (i: number) => (i >= INFRA_GIVE_UP_MAX - INFRA_SAME_MAX + 1 ? A : i === INFRA_GIVE_UP_MAX - INFRA_SAME_MAX ? B : [A, B][i % 2]!);
  let at = 0, ends = 0, asked: ReturnType<typeof lost> | null = null;
  while (!asked && ends < INFRA_GIVE_UP_MAX + 2) {
    const run = await insertRun(db, { taskId: first.id, try: 1, runner: null, callId: null, workspaceId: null, claimedAt: minute(at) });
    const error = errorAt(ends);
    const it = lost(first, run.id, error, (await triesAt(db, item, HEAD, null)).fix!, "github");
    ends++;
    await endRun(db, run.id, { end: "infra", layer: "github", error }, { at: minute(++at) });
    if (it.asks.length) asked = it;
  }
  assert.ok(asked, `the first task still retried after ${ends} infra ends`);
  const ask = asked.asks[0];
  assert.ok(ask?.kind === "cannot" && ask.cause.kind === "cannot" && ask.cause.rule === "infra-repeats", "the first task asks at the bound");
  assert.ok(!ask.text.includes("with the same error"), "through the overall bound, not the same-error streak");
  const done = asked.moves.find((m) => m.id === first.id)?.patch;
  assert.ok(done?.state === "done" && done.result?.cannot?.rule === "infra-repeats", "the first task ends at the bound");
  await moveTask(db, first.id, ["queued"], done);

  // The question cleared (new code or a recovered layer): a new task at the same head gets its extra try.
  const second = await insertTask(db, spec, minute(++at));
  const run = await insertRun(db, { taskId: second.id, try: 1, runner: null, callId: null, workspaceId: null, claimedAt: minute(at) });
  const tries = (await triesAt(db, item, HEAD, null)).fix!;
  await t.close();
  const other = lost(second, run.id, B, tries, "github");
  const moved = other.moves.find((m) => m.id === second.id)?.patch;
  assert.ok(!other.asks.length, "a different infra error does not ask again");
  assert.ok(moved?.state === "queued" && (moved.notBefore ?? "") > NOW, "it backs off instead");
  const same = lost(second, run.id, A, tries, "github");
  const again = same.asks[0];
  assert.ok(again?.kind === "cannot" && again.cause.kind === "cannot" && again.cause.rule === "infra-repeats", "the streak's own error asks again at once");
});

test("a proof-only retry of a review takeover goes on with the streak of the takeover task that ended at the infra bound, and no other takeover does", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  const reviews = [{ id: "r1", login: "mira" }] as never;
  const clock = "2026-12-05T08:00:00.000Z";
  const spec = (takeover: NonNullable<Task["trigger"]["takeover"]>) => ({ item, kind: "do" as const, scope: "push" as const, pushes: true, instruction: null, trigger: { preset: "takeover" as const, takeover }, requestedBy: null, headAtStart: HEAD });
  const first = await insertTask(db, spec({ reviews, clock }), NOW);
  const error = "GitHub answered 502 Bad Gateway";
  let at = 0;
  for (let i = 0; i < INFRA_SAME_MAX; i++) {
    const run = await insertRun(db, { taskId: first.id, try: 1, runner: null, callId: null, workspaceId: null, claimedAt: minute(at) });
    await endRun(db, run.id, { end: "infra", layer: "github", error }, { at: minute(++at) });
  }
  await moveTask(db, first.id, ["queued"], { state: "done", at: minute(at), outcome: "failed", result: { summary: "asked", cannot: { rule: "infra-repeats", detail: "x", layer: "github" } } as never });
  const proof = { taskId: first.id, commit: HEAD, points: ["one"] };
  const retry = await insertTask(db, spec({ reviews, clock, proof }), minute(at));
  await moveTask(db, retry.id, ["queued"], { state: "cancelled", at: minute(at) });
  const other = await insertTask(db, spec({ reviews, clock: "2026-12-05T09:00:00.000Z", proof }), minute(at));
  const tries = await triesAt(db, item, HEAD, null);
  await t.close();
  const carried = tries[`do:${retry.id}`]!;
  assert.ok(carried.sameInfra?.n === INFRA_SAME_MAX && carried.sameInfra.carries === true && carried.infraBound === undefined, "the retry starts with the bound's streak and its own overall count");
  assert.equal(retryRule(carried, { end: "infra", layer: "github", error }, NOW, 0, retry.id).type, "cannot", "the same error ends the retry after its one more try");
  assert.equal(tries[`do:${other.id}`]!.sameInfra, undefined, "a takeover of other reviews' clock starts its own");
});
