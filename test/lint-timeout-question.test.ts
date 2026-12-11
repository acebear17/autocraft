// The lint-timeout question: a gate whose lint stopped twice at its time limit asks a person once, in text that names what a
// person can do; it holds at the head (a pull request) or until an answer or a release ends it (an issue too).
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyIntent } from "../src/item/reduce.ts";
import { causeHolds } from "../src/item/next.ts";
import type { IssueFacts, ItemEvent, ItemRow, PrFacts, Question } from "../src/item/contract.ts";
import type { RunEnd, Task } from "../src/task/contract.ts";

const NOW = "2026-12-05T10:00:00.000Z";
const ASKED = "2026-12-05T10:00:00.000Z", LATER = "2026-12-05T11:00:00.000Z", BEFORE = "2026-12-05T09:00:00.000Z";
const REPO = "acme/widget";
const HEAD = "aaa1111aaa1111aaa1111aaa1111aaa1111aaa11", MOVED = "bbb2222bbb2222bbb2222bbb2222bbb2222bbb22";
const item = { repo: REPO, number: 7 };

const row = (kind: "pr" | "issue" = "pr", patch: Partial<ItemRow> = {}): ItemRow => ({
  item, kind, state: "working", goal: "merge", fullReview: false, started: null, approved: null,
  acceptedHead: HEAD, seenHead: null, weight: 5, parts: [], authorAsk: null, requests: [], mergeQueued: null, mergeStarted: null,
  mergeRefused: null, triesSince: null, wait: null, parked: null, prNumber: null, redMain: null, ignored: [], carry: null, afterReview: null, version: 1, updatedAt: NOW, ...patch,
});

const ready = { first: "mira", ready: true };
const pr = (patch: Partial<ItemRow> = {}, github: Partial<PrFacts["github"]> = {}): PrFacts => ({
  kind: "pr", item, row: row("pr", patch), now: LATER, question: null, live: { pushing: null, readOnly: [] },
  tries: {}, runner: { review: ready, fix: ready, "ci-fix": ready, conflict: ready, implement: ready }, ownRunners: {}, repins: {},
  pods: { workspace: true, build: true }, paused: {}, infra: {},
  github: { state: "open", draft: false, head: HEAD, base: "main", defaultBranch: "main", defaultHead: null, author: "lee", authorActiveAt: null, fork: false, maintainerCanModify: true, ...github },
  landing: { to: "branch", why: null, resolution: null },
  redMain: null,
  ci: { head: HEAD, state: "green", total: 4, running: 0, failing: [], failingChecks: [], failingRunIds: [], transient: false, rerunsAtHead: 0, noNewFailures: true, forkRunsAwaiting: false, forkApprovalRefused: null, touchesWorkflows: false },
  review: { headAccepted: true, fullCovered: true, finalCovered: true, reviewDone: true, lastReviewTaskId: 12, recommendation: null, recommendationTaskId: null },
  merge: { batch: null, place: null, mergeable: "mergeable", inFlight: null, refused: null, approverCanWrite: true, humanRule: null, ejected: null },
});

const issue = (patch: Partial<ItemRow> = {}, defaultHead = HEAD): IssueFacts => ({
  kind: "issue", item, row: row("issue", patch), now: LATER, question: null, live: { pushing: null, readOnly: [] }, tries: {},
  runner: { review: ready, implement: ready, plan: ready }, ownRunners: {}, repins: {}, pods: { workspace: true, build: true }, paused: {}, infra: {},
  github: { state: "open", author: "lee", authorActiveAt: null, defaultBranch: "main", defaultHead },
  reviewDone: false, reviewEnded: false, review: null, investigates: false, implementationPr: null, plan: null, closeRefused: null,
});

const question = (head: string = HEAD): Question => ({
  id: 1, item, kind: "cannot", state: "open", text: "", recommendation: [], options: [], taskId: 5, askedAt: ASKED, inbox: [],
  cause: { kind: "cannot", head, rule: "lint-timeout", detail: "the clippy step of lint task 9 hit its 60-minute cap (3600 s)", taskId: 5 },
} as unknown as Question);

test("a lint-timeout question on a pull request holds at its head, until an answer or a release after it was asked, and not past a default-branch move", () => {
  const q = question();
  assert.ok(causeHolds(q, pr()), "it holds with nothing changed");
  assert.ok(causeHolds(q, pr({}, { defaultHead: MOVED })), "a default-branch move alone does not end it");
  assert.ok(!causeHolds(q, pr({}, { head: MOVED })), "a new head ends it");
  assert.ok(causeHolds(q, pr({ triesSince: BEFORE })), "an answer from before it was asked does not end it");
  assert.ok(!causeHolds(q, pr({ triesSince: LATER })), "an answer after it was asked ends it");
  assert.ok(causeHolds(q, { ...pr(), released: BEFORE }), "code released before it was asked does not end it");
  assert.ok(!causeHolds(q, { ...pr(), released: LATER }), "code released after it was asked ends it");
});

test("a lint-timeout question on an issue holds with no head check, until an answer or a release after it was asked", () => {
  const q = question();
  assert.ok(causeHolds(q, issue()), "it holds with nothing changed");
  assert.ok(causeHolds(q, issue({}, MOVED)), "a default-branch move alone does not end it");
  assert.ok(causeHolds(q, issue({ triesSince: BEFORE })), "an answer from before it was asked does not end it");
  assert.ok(!causeHolds(q, issue({ triesSince: LATER })), "an answer after it was asked ends it");
  assert.ok(causeHolds(q, { ...issue(), released: BEFORE }), "code released before it was asked does not end it");
  assert.ok(!causeHolds(q, { ...issue(), released: LATER }), "code released after it was asked ends it");
});

test("the lint-timeout question names the step, says the cap is AutoCraft's, and does not ask a person to raise it or to answer yes", () => {
  const task: Task = {
    id: 5, item, kind: "fix", scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD,
    state: "running", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: null, createdAt: NOW, endedAt: null,
  };
  const detail = "the clippy step of lint task 9 hit its 60-minute cap (3600 s) at aaa1111a, as lint task 8 did before";
  const end: RunEnd = { end: "outcome", outcome: "failed", why: "the gate refused", cannot: { rule: "lint-timeout", detail } };
  const ended: ItemEvent = { item, at: NOW, kind: "run-ended", taskId: 5, runId: 1 };
  const out = applyIntent(row(), ended, { facts: null, task, end });
  const ask = out.asks[0];
  assert.ok(ask?.kind === "cannot" && ask.cause.kind === "cannot" && ask.cause.rule === "lint-timeout", `a person is asked: ${JSON.stringify(out.asks)}`);
  assert.ok(ask.text.includes(detail), "the detail is in the question");
  assert.ok(/answer with instructions/i.test(ask.text) && /new code is released/.test(ask.text), "it names what a person can do");
  assert.ok(!/raise the step|split the lint|answer yes/i.test(ask.text), "it does not ask for what nobody can do from the item");
});

test("a lint-timeout whose PR head moved during the lint ends the task without asking, while the same head or an issue still asks", () => {
  const task: Task = {
    id: 5, item, kind: "fix", scope: null, pushes: true, instruction: null, trigger: { parts: [1] }, requestedBy: null, headAtStart: HEAD,
    state: "running", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: null, createdAt: NOW, endedAt: null,
  };
  const detail = "the clippy step of lint task 9 hit its 60-minute cap (3600 s) at aaa1111a, as lint task 8 did before";
  const end: RunEnd = { end: "outcome", outcome: "failed", why: "the gate refused", cannot: { rule: "lint-timeout", detail } };
  const ended: ItemEvent = { item, at: NOW, kind: "run-ended", taskId: 5, runId: 1 };

  const moved = applyIntent(row("pr", { parts: [{ n: 1, title: "p", source: "review", blocking: false, state: "planned", recommended: true }] }), ended, { facts: pr({}, { head: MOVED }), task, end });
  const move = moved.moves.find((m) => m.id === 5);
  assert.equal(move?.patch.state, "done", "the task still ends failed");
  assert.equal(move?.patch.outcome, "failed");
  assert.equal(move?.patch.result?.cannot?.rule, "lint-timeout");
  assert.deepEqual(moved.asks, [], "no stale lint-timeout question is asked once the PR head moved");
  assert.equal(moved.row.parts[0]?.state, "planned", "recommended parts are not un-planned for a stale head");

  const sameHead = applyIntent(row("pr"), ended, { facts: pr({}, { head: HEAD }), task, end });
  const sameAsk = sameHead.asks[0];
  assert.ok(sameAsk?.kind === "cannot" && sameAsk.cause.kind === "cannot" && sameAsk.cause.rule === "lint-timeout", "at the same PR head, the lint-timeout question is still asked");

  const onIssue = applyIntent(row("issue"), ended, { facts: issue({}, MOVED), task, end });
  const issueAsk = onIssue.asks[0];
  assert.ok(issueAsk?.kind === "cannot" && issueAsk.cause.kind === "cannot" && issueAsk.cause.rule === "lint-timeout", "on an issue, a default-branch move does not suppress the lint-timeout question");
});
