// The investigation of a bug (review scope `investigate`): a bug-classified issue's review investigates and any other issue's
// is the issue review; a confirmed investigation implements and hands its root cause and failing test to the plan; one that could
// not reproduce the bug comes back as `ask author` with the steps tried; a report without its evidence fails the try.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { IssueFacts, ItemEvent, ItemRow } from "../src/item/contract.ts";
import { next } from "../src/item/next.ts";
import { issueInvestigates } from "../src/item/facts.ts";
import { applyIntent } from "../src/item/reduce.ts";
import { applyCommands } from "../src/commands/apply.ts";
import { parse } from "../src/commands/parse.ts";
import { commandsOf } from "../src/commands/request.ts";
import { reviewEnd } from "../src/task/kinds/review.ts";
import { investigationSection } from "../src/prstatus/status.ts";
import { GITHUB_COMMENT_MAX } from "../src/github/note.ts";
import { investigationContext, planPrompt } from "../src/task/kinds/plan.ts";
import type { OutcomeEnd, RunEnd, SessionInput, SessionReport, Task, TaskResult } from "../src/task/contract.ts";

const NOW = "2026-12-03T10:00:00.000Z";
const REPO = "acme/widget";
const ISSUE = { repo: REPO, number: 9 };
const MIRA = { login: "mira", at: "2026-12-03T09:00:00.000Z", via: "github" as const };
const ready = { first: "mira", ready: true };

function row(over: Partial<ItemRow> = {}): ItemRow {
  return {
    item: ISSUE, kind: "issue", state: "idle", goal: null, fullReview: false, started: null, approved: null,
    acceptedHead: null, seenHead: null, weight: 5, parts: [], authorAsk: null, requests: [], mergeQueued: null, mergeStarted: null,
    mergeRefused: null, triesSince: null, wait: null, parked: null, prNumber: null, redMain: null, ignored: [], carry: null, afterReview: null, version: 1, updatedAt: NOW, ...over,
  };
}

function facts(r: ItemRow, over: Partial<IssueFacts> = {}): IssueFacts {
  return {
    kind: "issue", item: ISSUE, row: r, now: NOW, question: null, live: { pushing: null, readOnly: [] }, tries: {},
    runner: { review: ready, implement: ready, plan: ready }, ownRunners: {}, repins: {}, pods: { workspace: true, build: true }, paused: {}, infra: {},
    github: { state: "open", author: "lee", authorActiveAt: null, defaultBranch: "main", defaultHead: "fff0000" },
    reviewDone: false, reviewEnded: false, review: null, investigates: false, implementationPr: null, plan: null, closeRefused: null, ...over,
  };
}

function investigateTask(over: Partial<Task> = {}): Task {
  return {
    id: 31, item: ISSUE, kind: "review", scope: "investigate", pushes: false, instruction: null, trigger: {}, requestedBy: null,
    headAtStart: "fff0000", state: "running", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null,
    sessionId: null, createdAt: NOW, endedAt: null, ...over,
  };
}

const CONFIRMED = {
  verdict: "confirmed",
  reproduction: [{ command: "cargo test -p export csv_header", output: "test csv_header ... FAILED" }],
  rootCause: { text: "The CSV writer starts at the first row and never writes the column names.", locations: [{ file: "/work/src/src/export/csv.rs", line: 42, evidence: "write_rows iterates rows only" }] },
  test: { path: "tests/it/export.rs", content: "#[test]\nfn csv_header() {\n    assert_eq!(first_line(), \"a,b\");\n}", command: "cargo test -p export csv_header", output: "assertion failed" },
  fix: "Write the header from the column names before the first row.",
};
const CANNOT = {
  verdict: "cannot reproduce",
  reproduction: [{ command: "cargo test -p export", output: "test result: ok" }],
  tried: ["Exported a two-column table from the dialog", "Exported the same table with --csv on the command line"],
  question: "Which file and which export path drop the header?",
};

const report = (investigation: unknown): SessionReport => ({ outcome: "replied", summary: "Investigated.", ...({ investigation } as object) });
const ended: ItemEvent = { item: ISSUE, at: NOW, kind: "run-ended", taskId: 31, runId: 1 };

/** The row after `task`'s run ended with `end`, from a row whose goal work is `r`. */
function afterEnd(r: ItemRow, task: Task, end: RunEnd): ItemRow {
  return applyIntent(r, ended, { facts: facts(r, { live: { pushing: null, readOnly: [{ task, claimed: true }] } }), task, end }).row;
}

describe("investigation routing", () => {
  test("a bug-classified issue's review investigates; any other issue gets the issue review", () => {
    const r = row({ goal: "review", started: MIRA });
    const bug = issueInvestigates({ labels: [], settled: "bugfix", row: r, tasks: [] });
    const feature = issueInvestigates({ labels: [], settled: "missing feature", row: r, tasks: [] });
    // A type label on GitHub decides before the classification.
    assert.equal(issueInvestigates({ labels: ["Bugfix"], settled: "small extra", row: r, tasks: [] }), true);
    assert.equal(issueInvestigates({ labels: ["infra"], settled: "bugfix", row: r, tasks: [] }), false);
    const scopeOf = (investigates: boolean): unknown => {
      const n = next(facts(r, { investigates }));
      assert.equal(n.type, "start-task");
      return n.type === "start-task" ? [n.task.kind, n.task.scope] : null;
    };
    assert.deepEqual(scopeOf(bug), ["review", "investigate"]);
    assert.deepEqual(scopeOf(feature), ["review", "issue"]);
  });

  test("investigate and implement queues the investigation on any issue and goes on to implement after it", () => {
    const p = parse("investigate and implement");
    assert.notEqual(p.kind, "ambiguous");
    const commands = commandsOf(p as Exclude<typeof p, { kind: "ambiguous" }>, { repo: REPO, parts: [] });
    const a = applyCommands(row(), commands, MIRA, { question: null, head: "fff0000", live: { pushing: null, readOnly: [] } });
    assert.deepEqual(a.tasks.map((t) => [t.kind, t.scope]), [["review", "investigate"]]);
    assert.deepEqual([a.row.goal, a.row.afterReview], ["review", "implement"]);
    // The person's investigation keeps the item investigating, whatever its labels say.
    const queued = investigateTask({ requestedBy: MIRA, createdAt: NOW });
    assert.equal(issueInvestigates({ labels: ["missing feature"], settled: null, row: a.row, tasks: [queued] }), true);
  });

  // A person's `investigate` on an issue that is not a bug, whose investigation failed and is queued again.
  const LATER = { login: "mira", at: "2026-12-03T10:30:00.000Z", via: "github" as const };
  const commandsFor = (text: string) => {
    const p = parse(text);
    assert.notEqual(p.kind, "ambiguous");
    return commandsOf(p as Exclude<typeof p, { kind: "ambiguous" }>, { repo: REPO, parts: [] });
  };
  // A person's task as stored: requestedBy.at is its creation time, when the command was processed, which for a command read late
  // is after a review written later (LATER).
  const stored = (at: string, over: Partial<Task> = {}): Task => investigateTask({ requestedBy: { ...MIRA, at }, createdAt: at, ...over });
  const PROCESSED = "2026-12-03T10:45:00.000Z";
  const failedInvestigation = () => {
    const a = applyCommands(row(), commandsFor("investigate"), MIRA, { question: null, head: "fff0000", live: { pushing: null, readOnly: [] } });
    const failed = stored(PROCESSED, { state: "done", outcome: "failed", endedAt: PROCESSED });
    const retry = investigateTask({ id: 32, state: "queued" });
    return { row: a.row, failed, retry, live: { pushing: null, readOnly: [{ task: retry, claimed: false }] } };
  };
  const startedScope = (r: ItemRow, tasks: Task[]): unknown => {
    const investigates = issueInvestigates({ labels: ["missing feature"], settled: "missing feature", row: r, tasks });
    const n = next(facts(r, { investigates }));
    assert.equal(n.type, "start-task");
    return n.type === "start-task" ? [n.task.kind, n.task.scope] : null;
  };

  for (const [text, afterReview] of [["review", null], ["review and implement", "implement"], ["review and plan", "plan"]] as const) {
    test(`a ${text} after a failed investigation of a feature request reviews the issue`, () => {
      const f = failedInvestigation();
      const b = applyCommands(f.row, commandsFor(text), LATER, { question: null, head: "fff0000", live: f.live });
      assert.deepEqual([b.row.goal, b.row.afterReview], ["review", afterReview]);
      assert.ok(Array.isArray(b.cancel) && b.cancel.includes(f.retry.id), "the queued investigation gives way to the review");
      assert.deepEqual(startedScope(b.row, [f.failed]), ["review", "issue"]);
    });
  }

  test("without a later review a failed investigation is retried as one, and a later investigate investigates again", () => {
    const f = failedInvestigation();
    assert.deepEqual(startedScope(f.row, [f.failed]), ["review", "investigate"]);
    const reviewed = applyCommands(f.row, commandsFor("review"), LATER, { question: null, head: "fff0000", live: f.live });
    const AGAIN = { login: "mira", at: "2026-12-03T11:00:00.000Z", via: "github" as const };
    const again = applyCommands(reviewed.row, commandsFor("investigate"), AGAIN, { question: null, head: "fff0000", live: { pushing: null, readOnly: [] } });
    assert.deepEqual(again.tasks.map((t) => [t.kind, t.scope]), [["review", "investigate"]]);
    const asked = stored("2026-12-03T11:00:01.000Z", { id: 33, state: "queued" });
    assert.deepEqual(startedScope(again.row, [f.failed, asked]), ["review", "investigate"]);
  });

  test("an investigate after a review in one message investigates", () => {
    const f = failedInvestigation();
    const b = applyCommands(f.row, [...commandsFor("review"), ...commandsFor("investigate")], LATER, { question: null, head: "fff0000", live: f.live });
    assert.deepEqual(startedScope(b.row, [f.failed]), ["review", "investigate"]);
  });

  test("a review after an issue review has replied leaves a live investigation running", () => {
    const f = failedInvestigation();
    const live = { pushing: null, readOnly: [{ task: stored(PROCESSED, { id: 33 }), claimed: true }] };
    const b = applyCommands(f.row, commandsFor("review"), LATER, { question: null, head: "fff0000", live, reviewed: { ended: true, recommendation: null } });
    assert.deepEqual(b.cancel, []);
  });

  test("a review of a bug leaves its live investigation running and keeps the failed tries", () => {
    const f = failedInvestigation();
    const event: ItemEvent = { item: ISSUE, at: LATER.at, kind: "command", by: LATER, text: "review", commands: commandsFor("review") };
    const it = applyIntent(f.row, event, { facts: facts(f.row, { bug: true, investigates: true, live: f.live }) });
    assert.deepEqual(it.cancel, []);
    assert.equal(it.row.triesSince, f.row.triesSince);
  });

  test("confirmed implements, and the plan gets the root cause and the failing test", () => {
    const task = investigateTask();
    const end = reviewEnd(task, report(CONFIRMED));
    assert.equal(end.end === "outcome" && end.outcome, "replied");
    const result = (end as OutcomeEnd).result;
    assert.deepEqual(result.recommendation?.commands.map((c) => c.word), ["implement"]);
    const r = afterEnd(row({ goal: "review", started: MIRA, afterReview: "implement" }), task, end);
    assert.equal(r.goal, "implement");

    const done: Task = { ...task, state: "done", outcome: "replied", result, endedAt: NOW };
    const investigation = investigationContext([done]);
    assert.ok(investigation);
    const input: SessionInput = {
      task: { ...task, id: 32, kind: "plan", scope: null, state: "running" }, item: { title: "Export drops the header", body: "The CSV has no header row.", comments: [] },
      diff: null, ciLogs: [], instruction: "", parts: [], ownerStatements: [], earlier: null, context: { text: null, files: [], investigation },
    };
    const prompt = planPrompt(input);
    for (const want of ["src/export/csv.rs:42", "tests/it/export.rs", "fn csv_header()", CONFIRMED.rootCause.text]) assert.ok(prompt.includes(want), `the plan prompt names ${want}`);
  });

  test("steps and a question of 20,000 characters each are posted whole to the reporter in several comments, and the status comment stays short", () => {
    const long = (tag: string): string => Array.from({ length: 1600 }, (_, i) => `${tag}w${i}`).join(" ");
    const tried = Array.from({ length: 15 }, (_, i) => long(`s${i}`)), question = long("q");
    const task = investigateTask();
    const end = reviewEnd(task, report({ ...CANNOT, tried, question }));
    const result: TaskResult = (end as OutcomeEnd).result;
    const ask = result.recommendation?.commands[0];
    const words = ask?.word === "ask-author" ? ask.words ?? "" : "";
    assert.ok(words.length > GITHUB_COMMENT_MAX * 2);
    const a = applyCommands(row(), [{ word: "ask-author", words }], MIRA, { question: null, head: "fff0000", live: { pushing: null, readOnly: [] }, author: "lee" });
    const effect = a.effects.find((e) => e.kind === "ask-author");
    assert.ok(effect?.kind === "ask-author" && effect.more?.length, "the words are split");
    const pieces = effect?.kind === "ask-author" ? [effect.body, ...(effect.more ?? [])] : [];
    assert.ok(pieces.every((p) => p.length < GITHUB_COMMENT_MAX - 1000), "each comment fits");
    assert.equal(pieces.join("\n"), words, "the pieces hold the words whole, in order");
    const shown = investigationSection({ taskId: 1, head: null, investigation: { verdict: "cannot-reproduce", reproduction: [], tried, question } });
    assert.ok(shown.length < 20_000, "the status comment holds a bounded part of the prose");
  });

  test("cannot-reproduce asks the author with the steps tried and comes back", () => {
    const task = investigateTask();
    const end = reviewEnd(task, report(CANNOT));
    const result: TaskResult = (end as OutcomeEnd).result;
    const ask = result.recommendation?.commands[0];
    assert.equal(ask?.word, "ask-author");
    const words = ask?.word === "ask-author" ? ask.words ?? "" : "";
    for (const step of [...CANNOT.tried, CANNOT.question]) assert.ok(words.includes(step), `the words for the reporter hold "${step}"`);
    const r = afterEnd(row({ goal: "review", started: MIRA, afterReview: "implement" }), task, end);
    assert.deepEqual([r.goal, r.afterReview], ["review", null]);
    // Back at the maintainers: the review is done, and next() asks its recommendation.
    const n = next(facts(r, { reviewDone: true, investigates: true, review: { taskId: task.id, recommendation: result.recommendation! } }));
    assert.equal(n.type, "ask");
    assert.deepEqual(n.type === "ask" ? n.ask.recommendation.map((c) => c.word) : [], ["ask-author"]);
  });

  test("an investigation without the evidence its verdict needs fails the try", () => {
    const { test: _test, ...untested } = CONFIRMED;
    for (const bad of [undefined, { verdict: "maybe" }, untested, { ...CANNOT, tried: [] }]) {
      const end = reviewEnd(investigateTask(), report(bad));
      assert.equal(end.end === "outcome" && end.outcome, "failed");
    }
  });
});
