// A review that ran on its author's own restricted Task Runner (src/remote/restricted.ts) decides nothing: it ends the poster's review
// goal with no recommendation, question or acceptance, the readers behind decisions do not count it (reviewAtHead does, so the same
// review is not started twice), and once a maintainer approves the item for merge a new review is queued and routed to a trusted
// runner, never to the restricted one.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type ItemEvent, type ItemRow, type PrFacts } from "../src/item/contract.ts";
import { reviewFacts } from "../src/item/facts.ts";
import { next } from "../src/item/next.ts";
import { applyIntent } from "../src/item/reduce.ts";
import { routeTasks, type RouteView } from "../src/runner/core-route.ts";
import type { RunnerRow, UserSettings } from "../src/data/runners/types.ts";
import type { RunEnd, Task } from "../src/task/contract.ts";

const NOW = "2026-12-09T10:00:00.000Z";
const NOW_MS = Date.parse(NOW);
const STARTED = "2026-12-09T09:00:00.000Z";
const REPO = "app";
const HEAD = "aaa1111aaa1111aaa1111aaa1111aaa1111aaa11";
const item = { repo: REPO, number: 7 };
const LEE = { login: "lee", at: STARTED, via: "discord" as const };
const MIRA = { login: "mira", at: "2026-12-09T09:30:00.000Z", via: "github" as const };

function row(over: Partial<ItemRow> = {}): ItemRow {
  return {
    item, kind: "pr", state: "working", goal: "review", fullReview: false, started: LEE, approved: null,
    acceptedHead: null, seenHead: null, weight: 5, parts: [], authorAsk: null, requests: [], mergeQueued: null, mergeStarted: null,
    mergeRefused: null, triesSince: null, wait: null, parked: null, prNumber: null, redMain: null, ignored: [], carry: null, afterReview: null, version: 1, updatedAt: NOW, ...over,
  };
}
const ready = { first: "mira", ready: true };
function pr(r: ItemRow, over: Partial<PrFacts> = {}): PrFacts {
  return {
    kind: "pr", item, row: r, now: NOW, question: null, live: { pushing: null, readOnly: [] },
    tries: {}, runner: { review: ready, fix: ready, "ci-fix": ready, conflict: ready, implement: ready }, ownRunners: {}, repins: {},
    pods: { workspace: true, build: true }, paused: {}, infra: {},
    github: { state: "open", draft: false, head: HEAD, base: "main", defaultBranch: "main", defaultHead: null, author: "lee", authorActiveAt: null, fork: false, maintainerCanModify: true },
    landing: { to: "branch", why: null, resolution: null },
    redMain: null,
    ci: { head: HEAD, state: "green", total: 4, running: 0, failing: [], failingChecks: [], failingRunIds: [], transient: false, rerunsAtHead: 0, noNewFailures: true, forkRunsAwaiting: false, forkApprovalRefused: null, touchesWorkflows: false },
    review: { headAccepted: false, fullCovered: false, finalCovered: false, reviewDone: false, lastReviewTaskId: null, recommendation: null, recommendationTaskId: null },
    merge: { batch: null, place: null, mergeable: "mergeable", inFlight: null, refused: null, approverCanWrite: true, humanRule: null, ejected: null },
    ...over,
  };
}
function task(over: Partial<Task> = {}): Task {
  return {
    id: 41, item, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: LEE,
    headAtStart: HEAD, state: "running", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null,
    sessionId: null, createdAt: "2026-12-09T09:01:00.000Z", endedAt: null, ...over,
  };
}

const replied: RunEnd = {
  end: "outcome", outcome: "replied",
  result: { summary: "Looks good.", reply: "The change is sound.", recommendation: { text: "merge it", commands: [{ word: "merge", fullReview: false }] }, accepted: true },
};

test("a restricted review ends the poster's goal, posts as its author, and keeps nothing a decision reads", () => {
  const r = row();
  const restricted = task({ restricted: true });
  const ended = applyIntent(r, { item, at: NOW, kind: "run-ended", taskId: 41, runId: 9 } as ItemEvent, { facts: pr(r), task: restricted, end: replied });
  const move = ended.moves.find((m) => m.id === 41)?.patch;
  assert.equal(move?.state, "done");
  assert.ok(move && "result" in move && move.result, "the review is kept");
  const kept = (move as { result: Task["result"] }).result!;
  assert.equal(kept.recommendation, undefined, "no recommendation");
  assert.equal(kept.accepted, undefined, "no acceptance");
  assert.equal(kept.question, undefined, "no question");
  assert.deepEqual(ended.asks, [], "nobody is asked");
  assert.equal(ended.row.goal, null, "the poster's review goal ends");
  const post = ended.effects.find((e) => e.kind === "comment");
  assert.ok(post && post.kind === "comment" && post.own && post.as === "lee", "posted as its author, never as AutoCraft");

  // The same reply from a trusted runner keeps its recommendation: the restricted end is what drops it.
  const trusted = applyIntent(r, { item, at: NOW, kind: "run-ended", taskId: 41, runId: 9 } as ItemEvent, { facts: pr(r), task: task(), end: replied });
  const trustedResult = (trusted.moves.find((m) => m.id === 41)?.patch as { result?: Task["result"] }).result;
  assert.ok(trustedResult?.recommendation, "a trusted review keeps its recommendation");
});

test("with no facts of the item's author, a restricted review still ends the poster's goal and posts nothing", () => {
  const r = row();
  const ended = applyIntent(r, { item, at: NOW, kind: "run-ended", taskId: 41, runId: 9 } as ItemEvent, { facts: null, task: task({ restricted: true }), end: replied });
  assert.equal(ended.row.goal, null, "the poster's review goal ends");
  assert.equal(ended.row.started, null);
  assert.ok(!ended.effects.some((e) => e.kind === "comment"), "nothing is posted without an author to post as");
});

test("after a maintainer approves the item for merge, the restricted review does not count and a new review goes to a trusted runner", () => {
  const done = task({ restricted: true, state: "done", outcome: "replied", result: { summary: "Looks good.", reply: "The change is sound." }, endedAt: NOW });
  const approved = row({ goal: "merge", started: MIRA, approved: MIRA, state: "idle" });

  // No reader counts the restricted review; the same review from a trusted runner covers the head.
  const facts = reviewFacts(approved, HEAD, [done], []);
  assert.equal(facts.reviewDone, false);
  assert.equal(facts.fullCovered, false);
  const { restricted: _r, ...plain } = done;
  assert.equal(reviewFacts(approved, HEAD, [{ ...plain, createdAt: NOW }], []).fullCovered, true, "a trusted review at the head counts");

  const step = next(pr(approved, { review: facts }));
  assert.equal(step.type, "start-task", `a new review is queued: ${step.type}`);
  if (step.type !== "start-task") return;
  assert.equal(step.task.kind, "review");

  // Routing: lee's restricted runner is ready with room, and mira's trusted runner too. While lee's own review-channel start holds, the
  // review goes to lee's restricted runner; once mira approved, it goes to her trusted runner.
  const queued: Task = { ...task({ id: 42, state: "queued" }), kind: step.task.kind, scope: step.task.scope ?? "full" };
  const own = routeTasks(view(), [{ task: queued, row: row() }]).get(42);
  assert.deepEqual([own?.login, own?.restricted], ["lee", true], "the poster's own review goes to their restricted runner");
  const after = routeTasks(view(), [{ task: queued, row: approved }]).get(42);
  assert.equal(after?.login, "mira");
  assert.ok(!after?.restricted, "never the restricted runner");
});

test("a maintainer's review start while the author's restricted review runs cancels it, and its end neither posts nor erases the start", () => {
  const running = task({ restricted: true });
  const facts = (r: ItemRow) => pr(r, { live: { pushing: null, readOnly: [{ task: running, claimed: true }] } });
  // Mira sends `review` on lee's pull request while lee's own review runs on lee's restricted runner.
  const own = row();
  const sent = applyIntent(own, { item, at: MIRA.at, key: "comment:1", kind: "command", by: MIRA, commands: [{ word: "review" }], text: "review" } as ItemEvent, { facts: facts(own) });
  assert.equal(sent.row.started?.login, "mira");
  assert.ok(sent.cancel === "all" || sent.cancel.includes(41), "the restricted review is cancelled");

  // Its end, arriving after that start, keeps mira's start and posts nothing.
  const theirs = row({ started: MIRA });
  const ended = applyIntent(theirs, { item, at: NOW, kind: "run-ended", taskId: 41, runId: 9 } as ItemEvent, { facts: facts(theirs), task: running, end: replied });
  assert.equal(ended.row.goal, "review", "mira's review goal stays");
  assert.equal(ended.row.started?.login, "mira");
  assert.ok(!ended.effects.some((e) => e.kind === "comment"), "nothing is posted");
});

test("a review-channel review the restricted runner cannot take runs on a shared runner only within its poster's daily limit, and counts", () => {
  const queued: Task = task({ id: 43, state: "queued" });
  // Lee's restricted runner is not ready, and lee's start does not count toward the limit yet.
  const notReady = (used: number): RouteView => {
    const v = view();
    return { ...v, reviewLimit: 20, snapshot: { ...v.snapshot, restricted: v.snapshot.restricted!.map((r) => ({ ...r, readiness: "paused" as const })),
      reviewMarks: new Map([[`${REPO}#7`, { login: "lee", at: STARTED, counted: false, used }]]) } };
  };
  const within = routeTasks(notReady(19), [{ task: queued, row: row() }]).get(43);
  assert.equal(within?.login, "mira", "a shared runner takes it within the limit");
  assert.deepEqual(within?.counts, { at: STARTED, limit: 20 }, "and its claim counts the start");
  assert.equal(routeTasks(notReady(20), [{ task: queued, row: row() }]).get(43), undefined, "at the limit it waits instead of running on a shared runner");
});

const runnerRow = (login: string, o: Partial<RunnerRow> = {}): RunnerRow => ({
  tokenId: login.length * 100, login, role: "maintainer", label: null, machine: null, helperVersion: null, createdAt: NOW, expiresAt: "2027-01-01T00:00:00Z",
  canAgent: true, canAnswer: true, readiness: "ready", until: null, reason: null, harness: "claude", models: { top: "claude-opus-4", mid: "claude-sonnet-4", small: "claude-haiku-4" },
  reserve: null, usage: null, reportedAt: NOW_MS - 10_000, slots: 4, busy: 0, lastError: null, idleClaimAt: NOW_MS - 5_000, idleTiers: null, loginRenewsAt: null,
  interactiveLane: true, maxCalls: 64, leased: 0, yielding: 0, ownLaneLeased: 0, beatAt: null, ...o,
});
const settings = (): UserSettings => ({ reserve: { fiveHour: 20, weekly: 20 }, repos: [], interactiveSlots: null, manualOnly: false, skipTasks: [], taskItems: "all", runnerPrivate: false, fixRedMain: false, fixRedMainRepos: [] });
function view(): RouteView {
  const trusted = runnerRow("mira");
  const own = runnerRow("lee", { tokenId: 900, role: null, canAgent: false, canAnswer: false, maxCalls: 4 });
  return {
    snapshot: {
      at: NOW_MS, runners: [trusted], settings: new Map([["mira", settings()]]), cooled: new Map(), denied: new Set(),
      leasedByLogin: new Map([["mira", { leased: 0, interactive: 0, bound: 0, asks: 0 }]]), started: { live: [], prs: [] },
      restricted: [own], reviewMarks: new Map([[`${REPO}#7`, { login: "lee", at: STARTED }]]),
    },
    accepted: { top: ["opus"], mid: ["sonnet"], small: ["haiku"] }, pending: new Map(), interactivePending: new Map(), now: NOW_MS,
  };
}
