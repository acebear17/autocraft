// The fix and ci-fix kinds on the item session (design 3.3, 3.4): a pushed report that passes the gate ends pushed with the
// kind's scope sentence and data; a nothing-to-do while the trigger still holds counts as a try in the reducer, so the second
// asks failed-twice instead of the same task starting forever (a ci-fix "not the PR's" ends so too). A fix's part on code that
// is no longer in the PR's own diff (a stacked PR's base PR merged) is listed as a follow-up, as no try and with no question.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Facts, type ItemEvent, type ItemRow, type Next, type Part, type PrFacts, type Question } from "../src/item/contract.ts";
import { next as realNext } from "../src/item/next.ts";
import { notInPrNote, reduceItem, type ReduceDeps } from "../src/item/reduce.ts";
import { ensureItemRow, writeItemRow } from "../src/data/item/index.ts";
import { followUpEffects } from "../src/effects/followups.ts";
import { GATE_REFUSALS_MAX, type GateInput, type KindModule, type RunEnd, type SessionReport, type Task, type TaskRun, type TaskSpec, type TaskTrigger } from "../src/task/contract.ts";
import { ciFixKind, mergedSeed, runCiFix } from "../src/task/kinds/ci-fix.ts";
import { openBatch } from "../src/data/merge/index.ts";
import { endsWithoutProgress, insertRun, insertSession, insertTask, loadRun, pinNoLogChecks, sessionsOf } from "../src/data/task/index.ts";
import type { Git } from "../src/github/git.ts";
import { fixKind } from "../src/task/kinds/fix.ts";
import { runTask, type SessionDeps } from "../src/task/session.ts";
import type { Effect } from "../src/effects/contract.ts";
import { viewOf } from "../src/item/view.ts";
import { statusText } from "../src/prstatus/status.ts";
import { testDatabase } from "./test-db.ts";

const item = { repo: "org/app", number: 7 };
const HEAD = "1".repeat(40), PUSHED = "2".repeat(40);
const T0 = "2026-11-29T10:00:00.000Z";
const at = (min: number) => new Date(Date.parse(T0) + min * 60_000).toISOString();
const PARTS: Part[] = [
  { n: 1, title: "Rename the helper", source: "review", blocking: false, state: "listed" },
  { n: 2, title: "Bounds check on empty rows", detail: "decode_rows indexes row 0 of an empty image", source: "review", blocking: true, file: "src/png.rs", line: 3, state: "planned" },
];

/**
 * The reducer over an in-memory item: next() starts `kind` with `trigger` at HEAD for as long as the test says the trigger holds.
 * `parts`: more parts beside PARTS; `ownPr`: the PR's GitHub author is AutoCraft. The effects it queues are kept.
 */
function world(kind: Task["kind"], trigger: TaskTrigger, o: { parts?: Part[]; ownPr?: boolean } = {}) {
  const row: ItemRow = {
    item, kind: "pr", state: "working", goal: "merge", fullReview: false, started: null, approved: null, acceptedHead: HEAD, seenHead: null, weight: 5,
    parts: structuredClone([...PARTS, ...(o.parts ?? [])]), authorAsk: null, requests: [], mergeQueued: null, mergeStarted: null, mergeRefused: null, triesSince: null,
    wait: null, parked: null, prNumber: null, redMain: null, ignored: [], carry: null, afterReview: null, version: 0, updatedAt: T0,
  };
  const s = { row, tasks: new Map<number, Task>(), runs: new Map<number, TaskRun>(), lines: [] as string[], asked: [] as Question[], effects: [] as Effect[] };
  let ids = 0;
  const live = () => [...s.tasks.values()].filter((t) => t.state === "queued" || t.state === "running");
  const add = (spec: TaskSpec, createdAt: string): Task => {
    const t: Task = { ...spec, id: ++ids, state: "queued", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: null, createdAt, endedAt: null };
    s.tasks.set(t.id, t);
    return t;
  };
  const spec = (): TaskSpec => ({ item, kind, scope: null, pushes: true, instruction: null, trigger, requestedBy: null, headAtStart: HEAD });
  const next = (f: Facts): Next => {
    const q = live().find((t) => t.kind === kind);
    if (q?.state === "running") return { type: "done", state: "working", why: "runs" };
    if (kind === "fix" && !f.row.parts.some((p) => p.state === "planned")) return { type: "done", state: "working", why: "nothing planned" };
    return { type: "start-task", task: { ...spec(), ...(q && { taskId: q.id }) }, hold: { kind: "runner", ref: "login:mira", since: f.now, detail: { task: kind } }, why: "the trigger holds" };
  };
  const deps: Partial<ReduceDeps> = {
    lockItemRow: async () => structuredClone(s.row),
    lockItemRowApplied: async () => ({ row: structuredClone(s.row), applied: new Set<string>() }),
    writeItemRow: async (_db, r, version) => {
      if (s.row.version !== version) return false;
      s.row = structuredClone({ ...r, version: version + 1 });
      return true;
    },
    eventApplied: async () => false,
    insertEventLine: async (_db, line) => s.lines.push(line.line),
    insertTask: async (_db, sp, createdAt) => structuredClone(add(sp, createdAt)),
    loadTask: async (_db, id) => structuredClone(s.tasks.get(id) ?? null),
    loadTaskRuns: async (_db, taskId) => ({ task: structuredClone(s.tasks.get(taskId) ?? null), runs: structuredClone([...s.runs.values()].filter((r) => r.taskId === taskId).sort((a, b) => a.id - b.id)) }),
    moveTask: async (_db, id, from, patch) => {
      const t = s.tasks.get(id);
      if (!t || !from.includes(t.state)) return false;
      const { at: when, ...rest } = patch;
      Object.assign(t, rest, patch.state === "done" ? { endedAt: when } : {});
      return true;
    },
    loadFacts: async (_db, _item, now) => {
      const counted = [...s.tasks.values()].filter((t) => t.kind === kind && t.headAtStart === HEAD && t.state === "done" && (t.outcome === "failed" || t.outcome === "nothing-to-do"));
      const pushing = live().find((t) => t.pushes);
      return {
        kind: "pr", item, row: structuredClone(s.row), now, question: null,
        live: { pushing: pushing ? { task: pushing, claimed: pushing.state === "running" } : null, readOnly: [] },
        tries: { [kind]: { head: HEAD, since: null, work: counted.length, infra: 0 } }, runner: {}, ownRunners: {}, pods: { workspace: true, build: true }, paused: {}, infra: {},
        github: { state: "open", draft: false, head: HEAD, base: "main", defaultBranch: "main", defaultHead: null, author: "alice", authorActiveAt: null, fork: false, maintainerCanModify: true, ...(o.ownPr && { ownPr: true }) },
        landing: { to: "branch", why: null, resolution: null },
        redMain: null,
        merge: { batch: null, place: null, mergeable: "mergeable", inFlight: null, refused: null, approverCanWrite: true, humanRule: null, ejected: null },
      } as unknown as Facts;
    },
    next,
    ask: async (_db, it, a, when) => {
      const q = { id: s.asked.length + 1, item: it, kind: a.kind, text: a.text, recommendation: a.recommendation, options: [], cause: a.cause, taskId: null, askedAt: when, inbox: [], state: "open" } as Question;
      s.asked.push(q);
      return q;
    },
    withdraw: async () => true,
    enqueue: async (_db, effects) => (s.effects.push(...structuredClone(effects)), effects.map(() => 0)),
    followUpEffects: async () => [],
    postMergeReviewDue: async () => null,
    onMainCi: async () => null,
    emit: async () => {},
  };
  return { s, deps, add, spec };
}

/** The session seams: each turn takes the next report; the gate passes and records what it was given. */
function sessionDeps(replies: SessionReport[], prompts: string[], gates: GateInput[], parts: Part[] = PARTS): SessionDeps {
  let call = 0;
  return {
    async turn(o) { prompts.push(o.prompt); return { callId: String(++call), report: replies.shift()!, cost: 0 }; },
    taskState: async () => "running",
    workspace: {
      workspaceFor: async (_db, s, seed) => ({ id: String(s.id), repo: s.item.repo, head: seed.ref! }),
      placeInputs: async () => {},
      readChange: async () => ({ commit: PUSHED, diff: [{ path: "src/png.rs", status: "modified", patch: "diff --git a/src/png.rs b/src/png.rs\n" }] }),
      releaseWorkspace: async () => {},
    },
    gate: async (_db, input) => (gates.push(input), { pass: true, head: PUSHED, steps: [] }),
    recordGate: async () => {},
    inputs: {
      item: async () => ({ title: "Decode 16-bit PNGs", body: "", comments: [] }),
      parts: async () => structuredClone(parts),
      question: async () => null,
      prDiff: async () => ({ ok: true, text: "diff --git a/src/png.rs b/src/png.rs\n" }),
      ciLogs: async () => [{ check: "gate / test", text: "thread 'decode_empty' panicked at src/png.rs:3" }],
      ownerStatements: async () => [],
    },
  };
}

const runOf = (task: Task, id: number): TaskRun => ({
  id, taskId: task.id, try: 1, runner: { login: "mira", helper: null }, callId: null, workspaceId: null, claimedAt: at(id), endedAt: null, end: null, gate: [], turns: 0, cost: 0, transcript: null,
});

/** Runs the task through the session, stores its end on the run and applies the run-ended event. */
async function runAndReduce(db: Parameters<typeof runTask>[0], w: ReturnType<typeof world>, kind: KindModule, task: Task, runId: number, deps: SessionDeps): Promise<RunEnd> {
  task.state = "running";
  const end = await runTask(db, structuredClone(task), runOf(task, runId), kind, deps);
  w.s.runs.set(runId, { ...runOf(task, runId), endedAt: at(runId), end });
  const ev: ItemEvent = { item, at: at(runId), kind: "run-ended", taskId: task.id, runId };
  await reduceItem(db, ev, w.deps);
  return end;
}

async function nothingTwice(db: Parameters<typeof runTask>[0], kind: KindModule, trigger: TaskTrigger, report: SessionReport): Promise<{ ends: RunEnd[]; w: ReturnType<typeof world> }> {
  const w = world(kind.kind, trigger);
  const deps = sessionDeps([structuredClone(report), structuredClone(report)], [], []);
  const first = w.add(w.spec(), T0);
  const ends = [await runAndReduce(db, w, kind, first, 1, deps)];
  const again = [...w.s.tasks.values()].find((t) => t.state === "queued");
  assert.ok(again && again.id !== first.id, "the first nothing-to-do while the trigger holds starts the task again");
  assert.equal(w.s.asked.length, 0);
  ends.push(await runAndReduce(db, w, kind, again, 2, deps));
  return { ends, w };
}

test("fix: a push marks the trigger's parts; a fix that finds them already made marks them at this head and asks nothing", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  try {
    const prompts: string[] = [], gates: GateInput[] = [];
    const w = world("fix", { parts: [2] });
    const deps = sessionDeps([{ outcome: "pushed", summary: "Check for empty rows before indexing" }], prompts, gates);
    const end = await runAndReduce(db, w, fixKind, w.add(w.spec(), T0), 1, deps);
    assert.equal(end.end === "outcome" && end.outcome, "pushed");
    assert.equal(end.end === "outcome" && end.outcome === "pushed" && end.pushedHead, PUSHED);
    assert.deepEqual(end.end === "outcome" && end.result?.fixedParts, [2]);
    assert.match(gates[0]!.scopeSentence, /\b2\b/, "the push check is held to the planned part");
    assert.doesNotMatch(gates[0]!.scopeSentence, /\b1\b/);
    assert.ok(prompts[0]!.includes("Bounds check on empty rows") && !prompts[0]!.includes("Rename the helper"), "the prompt gives the planned part, not the listed one");
    assert.equal(w.s.row.parts.find((p) => p.n === 2)!.state, "fixed");
    assert.equal(w.s.row.parts.find((p) => p.n === 1)!.state, "listed");

    const w2 = world("fix", { parts: [2] });
    const quiet = sessionDeps([{ outcome: "nothing-to-do", summary: "decode_rows already returns early on an empty image" }], [], []);
    const nothing = await runAndReduce(db, w2, fixKind, w2.add(w2.spec(), T0), 1, quiet);
    assert.equal(nothing.end === "outcome" && nothing.outcome, "nothing-to-do");
    const part = w2.s.row.parts.find((p) => p.n === 2)!;
    assert.equal(part.state, "fixed");
    assert.equal(part.fixedAt, HEAD, "marked at the head the session read");
    assert.equal(w2.s.row.parts.find((p) => p.n === 1)!.state, "listed");
    assert.equal(w2.s.asked.length, 0);
    assert.equal([...w2.s.tasks.values()].filter((x) => x.state === "queued").length, 0, "no second fix starts");

    // A reply in words did not do the work: the part stays planned, and the second such run asks.
    const { w: w3 } = await nothingTwice(db, fixKind, { parts: [2] }, { outcome: "replied", summary: "Which rows?", reply: "Which rows?" });
    assert.equal(w3.s.row.parts.find((p) => p.n === 2)!.state, "planned");
    assert.equal(w3.s.asked[0]?.kind, "failed-twice");
  } finally {
    await t.close();
  }
});

test("fix: a part that changes only the description pushes the file parts, asks nothing, and edits AutoCraft's own PR or suggests the wording", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  try {
    const WORDING: Part = { n: 3, title: "The description says the fix covers 8-bit images too", source: "review", blocking: false, state: "planned" };
    const all = [...PARTS, WORDING];
    const description = { parts: [3], title: "Decode 16-bit PNGs only", edits: [{ old: "Also fixes 8-bit images.", new: "Only 16-bit images change; see @lee's note in #12." }] };
    const pushed: SessionReport = { outcome: "pushed", summary: "Check for empty rows; the description should say only 16-bit images change", description };

    // AutoCraft's own PR: both parts are fixed and the description change goes out once, as an effect.
    const own = world("fix", { parts: [2, 3] }, { parts: [WORDING], ownPr: true });
    const prompts: string[] = [];
    const end = await runAndReduce(db, own, fixKind, own.add(own.spec(), T0), 1, sessionDeps([structuredClone(pushed)], prompts, [], all));
    assert.ok(prompts[0]!.includes(WORDING.title), "the description-only part is given to the session");
    assert.ok(end.end === "outcome" && end.outcome === "pushed");
    assert.deepEqual(own.s.row.parts.filter((p) => p.n > 1).map((p) => p.state), ["fixed", "fixed"]);
    assert.equal(own.s.asked.length, 0);
    const edits = own.s.effects.filter((e): e is Extract<Effect, { kind: "pr-description" }> => e.kind === "pr-description");
    assert.equal(edits.length, 1);
    assert.deepEqual(edits[0]!.parts, [3]);
    assert.equal(edits[0]!.edits[0]!.old, description.edits[0]!.old, "the replaced text is kept as written, so it matches the body");
    assert.ok(!/@lee|#12/.test(edits[0]!.edits[0]!.new), "the new wording mentions and links nobody");
    assert.ok(!own.s.row.parts.some((p) => p.suggested), "an own PR is edited, not given a suggestion");

    // A contributor's PR: no edit; the wording is kept on the part for the status comment.
    const theirs = world("fix", { parts: [2, 3] }, { parts: [WORDING] });
    await runAndReduce(db, theirs, fixKind, theirs.add(theirs.spec(), T0), 1, sessionDeps([structuredClone(pushed)], [], [], all));
    assert.equal(theirs.s.effects.filter((e) => e.kind === "pr-description").length, 0);
    assert.equal(theirs.s.asked.length, 0);
    const part3 = theirs.s.row.parts.find((p) => p.n === 3)!;
    assert.equal(part3.state, "fixed");
    assert.equal(part3.suggested?.title, description.title);
    assert.equal(part3.suggested?.edits.length, 1);
    assert.equal(theirs.s.row.parts.find((p) => p.n === 2)!.suggested, undefined);

    // The status comment shows the suggestion until the PR's title and body say it, and never on a merged or closed PR.
    const BODY = "Decodes 16-bit PNGs.\r\n\r\nAlso fixes 8-bit images.\r\n";
    const shows = (d: { title: string | null; body: string | null } | null, state: ItemRow["state"] = "waiting"): boolean =>
      /Suggested description change \(part 3\)/.test(statusText(viewOf({
        row: { ...structuredClone(theirs.s.row), state }, question: null, task: null, runner: null, queue: null, link: null, history: [], now: T0, ciMedianMs: null, description: d,
      }), { slug: null, base: null }).line);
    const applied = BODY.replace("Also fixes 8-bit images.", part3.suggested!.edits[0]!.new);
    assert.ok(shows({ title: "Decode 16-bit PNGs", body: BODY }), "an unapplied suggestion still shows");
    assert.ok(shows(null), "with no mirrored description the suggestion shows");
    assert.ok(shows({ title: "Decode 16-bit PNGs", body: applied }), "the body says it but the title does not yet");
    assert.ok(!shows({ title: description.title, body: applied }), "an applied suggestion leaves the comment");
    assert.ok(!shows({ title: description.title, body: applied.replace(/\r\n/g, "\n") }), "line ends do not matter");
    for (const state of ["merged", "closed"] as const) assert.ok(!shows({ title: "Decode 16-bit PNGs", body: BODY }, state), `a ${state} PR shows no suggestion`);
    assert.ok(theirs.s.row.parts.find((p) => p.n === 3)!.suggested, "the row keeps the suggestion");

    // Only a description-only part: nothing to push, so a nothing-to-do marks it fixed, asks nothing and starts no second fix.
    const only = world("fix", { parts: [3] }, { parts: [WORDING] });
    only.s.row.parts = only.s.row.parts.map((p) => (p.n === 2 ? { ...p, state: "fixed" } : p));
    const quiet = await runAndReduce(db, only, fixKind, only.add(only.spec(), T0), 1,
      sessionDeps([{ outcome: "nothing-to-do", summary: "Only the description changes", description }], [], [], all));
    assert.ok(quiet.end === "outcome" && quiet.outcome === "nothing-to-do" && quiet.result.description);
    assert.equal(only.s.row.parts.find((p) => p.n === 3)!.state, "fixed");
    assert.ok(only.s.row.parts.find((p) => p.n === 3)!.suggested);
    assert.equal(only.s.asked.length, 0);
    assert.equal([...only.s.tasks.values()].filter((x) => x.state === "queued").length, 0, "no second fix starts");

    // A description that names no part of the task is dropped.
    const other = world("fix", { parts: [2] }, { parts: [WORDING], ownPr: true });
    const wrong = await runAndReduce(db, other, fixKind, other.add(other.spec(), T0), 1, sessionDeps([{ ...structuredClone(pushed), description: { ...description, parts: [3] } }], [], [], all));
    assert.ok(wrong.end === "outcome" && wrong.outcome === "pushed" && !wrong.result.description);
    assert.equal(other.s.effects.filter((e) => e.kind === "pr-description").length, 0);

    // A part a maintainer dropped while the run went gets no edit, on AutoCraft's own PR or on another.
    for (const ownPr of [true, false]) {
      const w = world("fix", { parts: [2, 3] }, { parts: [WORDING], ownPr });
      w.s.row.parts = w.s.row.parts.map((p) => (p.n === 3 ? { ...p, state: "dropped" } : p));
      await runAndReduce(db, w, fixKind, w.add(w.spec(), T0), 1, sessionDeps([structuredClone(pushed)], [], [], all));
      assert.equal(w.s.effects.filter((e) => e.kind === "pr-description").length, 0);
      assert.ok(!w.s.row.parts.some((p) => p.suggested));
    }
  } finally {
    await t.close();
  }
});

// A PR stacked on another: its review found a defect in src/base.rs, which the base PR brought. The base PR merged, and a
// conflict merge of the default branch moved the stacked PR's head to HEAD, where its own diff (head against its merge base)
// holds only src/stack.rs. The push check refuses a change to src/base.rs.
const MIRA = { login: "mira", at: T0, via: "github" as const };
const OWN_DIFF = [
  "diff --git a/src/stack.rs b/src/stack.rs", "index 1111111..2222222 100644", "--- a/src/stack.rs", "+++ b/src/stack.rs",
  "@@ -1,3 +1,8 @@", " fn a() {}", "+fn b() {}", "+fn c() {}", " fn d() {}", "+fn e() {}", "+fn f() {}", "+fn g() {}", " fn h() {}", "",
].join("\n");
const BASE_PART: Part = { n: 10, title: "Offset overflows on large images", detail: "offset_of multiplies before the bounds check", source: "review", blocking: true, class: "regression", file: "src/base.rs", line: 12, taskId: 40, state: "planned" };
const OWN_PART: Part = { n: 11, title: "Loop skips the last row", detail: "the range in stack_rows ends one short", source: "review", blocking: true, class: "regression", file: "src/stack.rs", line: 5, state: "planned" };
// The PR's diff at the head review task 40 covered: it held the base PR's src/base.rs beside src/stack.rs.
const REVIEWED_DIFF = `${OWN_DIFF}diff --git a/src/base.rs b/src/base.rs\n--- a/src/base.rs\n+++ b/src/base.rs\n@@ -10,3 +10,4 @@\n fn x() {}\n+fn y() {}\n`;
const READY = { first: "mira", ready: true };

/** The real next()'s facts for the world's approved PR at `head`: green CI, the final check covering it. */
function prFacts(w: ReturnType<typeof world>, now: string, head = HEAD): PrFacts {
  const tasks = [...w.s.tasks.values()];
  const live = tasks.filter((t) => t.state === "queued" || t.state === "running");
  const pushing = live.find((t) => t.pushes);
  // As triesAt counts them: every failed run, and one for each end that left the trigger in place.
  const work = tasks.filter((t) => t.kind === "fix" && t.headAtStart === head)
    .reduce((n, t) => n + t.tries + (t.state === "done" && endsWithoutProgress(t, t.outcome, t.result) ? 1 : 0), 0);
  return {
    kind: "pr", item, row: structuredClone(w.s.row), now, question: null,
    live: { pushing: pushing ? { task: pushing, claimed: pushing.state === "running" } : null, readOnly: [] },
    tries: { fix: { head, since: null, work, infra: 0 } }, runner: { review: READY, fix: READY, "ci-fix": READY, conflict: READY, implement: READY }, ownRunners: {}, repins: {},
    pods: { workspace: true, build: true }, paused: {}, infra: {},
    github: { state: "open", draft: false, head, base: "main", defaultBranch: "main", defaultHead: null, author: "alice", authorActiveAt: null, fork: false, maintainerCanModify: true },
    landing: { to: "branch", why: null, resolution: null },
    redMain: null,
    ci: { head, state: "green", total: 4, running: 0, failing: [], failingChecks: [], failingRunIds: [], transient: false, rerunsAtHead: 0, noNewFailures: true, forkRunsAwaiting: false, forkApprovalRefused: null, touchesWorkflows: false },
    review: { headAccepted: true, fullCovered: false, finalCovered: true, reviewDone: false, lastReviewTaskId: 40, recommendation: null, recommendationTaskId: null },
    merge: { batch: null, place: null, mergeable: "mergeable", inFlight: null, refused: null, approverCanWrite: true, humanRule: null, ejected: null },
  } as PrFacts;
}

/** The stacked PR, approved for merge, with only `parts`; the reducer runs the real next(). */
function stacked(parts: Part[]) {
  const w = world("fix", { parts: parts.map((p) => p.n) });
  w.s.row = { ...w.s.row, approved: MIRA, started: MIRA, parts: structuredClone(parts) };
  w.deps.next = realNext;
  w.deps.loadFacts = async (_db, _item, now) => prFacts(w, now);
  return w;
}

/** Session seams for the stacked PR: its own diff at HEAD, the row's parts and a gate; `turns` counts the session's turns. */
function stackedDeps(w: ReturnType<typeof world>, replies: SessionReport[], counter: { turns: number }, gate?: SessionDeps["gate"]): SessionDeps {
  const d = sessionDeps(replies, [], []);
  const turn = d.turn!;
  return {
    ...d,
    turn: async (o) => { counter.turns++; return await turn(o); },
    ...(gate && { gate }),
    inputs: { ...d.inputs, isPr: async () => true, reviewedDiff: async (_db, id) => (id === 40 ? REVIEWED_DIFF : null), prDiff: async () => ({ ok: true, text: OWN_DIFF }), parts: async () => structuredClone(w.s.row.parts) },
  };
}

const refusing = (path: string): SessionDeps["gate"] => async () => ({ pass: false, step: "push-check", problems: [{ step: "push-check", code: "out-of-scope", path, detail: `${path} is outside the scope` }] });
const pushes = (): SessionReport[] => Array.from({ length: 2 * (GATE_REFUSALS_MAX + 1) }, () => ({ outcome: "pushed" as const, summary: "Clamp the offset" }));

test("fix: the push check's refusals of a file outside the PR's own diff list the part placed there as a follow-up with no try and no question, and the stacked PR merges on green CI", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  try {
    const counter = { turns: 0 };
    const w = stacked([BASE_PART]);
    const first = w.add(w.spec(), T0);
    const end = await runAndReduce(db, w, fixKind, first, 1, stackedDeps(w, pushes(), counter, refusing("src/base.rs")));
    assert.equal(counter.turns, GATE_REFUSALS_MAX + 1, "the session ran until the last refusal");
    assert.ok(end.end === "outcome" && end.outcome === "nothing-to-do", JSON.stringify(end));
    assert.deepEqual(end.result.notInPr, [10]);
    assert.equal(end.result.fixedParts, undefined, "nothing is marked fixed");

    const part = w.s.row.parts.find((p) => p.n === 10)!;
    assert.equal(part.state, "listed");
    assert.equal(part.blocking, false);
    assert.deepEqual([part.title, part.file, part.line], [BASE_PART.title, BASE_PART.file, BASE_PART.line]);
    assert.ok(part.detail!.startsWith(BASE_PART.detail!) && part.detail!.includes(notInPrNote()), String(part.detail));
    assert.equal(w.s.asked.length, 0, "nothing asks");
    assert.equal(w.s.tasks.get(first.id)!.tries, 0, "the end counts as no try");
    assert.equal([...w.s.tasks.values()].filter((x) => x.state === "queued").length, 0, "no fix starts again");

    // The real next() over the PR at that head with green CI and the final check covering it merges, asking nothing.
    const n = realNext(prFacts(w, at(5)));
    assert.equal(n.type, "merge", JSON.stringify(n));

    // After the merge exactly one follow-up issue is filed, for the part, with its file and line.
    const r = await ensureItemRow(db, item, "pr", T0);
    assert.ok(await writeItemRow(db, { ...r, state: "merged", goal: "merge", approved: MIRA, started: MIRA, parts: w.s.row.parts }, r.version));
    const issues = (await followUpEffects(db, item, at(10))).filter((e): e is Extract<Effect, { kind: "open-issue" }> => e.kind === "open-issue");
    assert.equal(issues.length, 1, JSON.stringify(issues));
    assert.equal(issues[0]!.part, 10);
    assert.equal(issues[0]!.file, "src/base.rs");
    assert.equal(issues[0]!.line, 12);

    // Beside a part on the PR's own lines: only the part outside the diff is listed, and next() starts a fix of the own part alone.
    const both = stacked([BASE_PART, OWN_PART]);
    const mixed = await runAndReduce(db, both, fixKind, both.add(both.spec(), T0), 1, stackedDeps(both, pushes(), { turns: 0 }, refusing("src/base.rs")));
    assert.ok(mixed.end === "outcome" && mixed.outcome === "nothing-to-do");
    assert.deepEqual(mixed.result.notInPr, [10]);
    assert.equal(both.s.row.parts.find((p) => p.n === 10)!.state, "listed");
    assert.equal(both.s.row.parts.find((p) => p.n === 11)!.state, "planned");
    assert.equal(both.s.asked.length, 0);
    const queued = [...both.s.tasks.values()].filter((x) => x.state === "queued");
    assert.equal(queued.length, 1, "a fresh fix starts at once");
    assert.equal(queued[0]!.kind, "fix");
    assert.deepEqual(queued[0]!.trigger.parts, [11]);
  } finally {
    await t.close();
  }
});

test("fix: a part in a file that was never in the PR's diff, or whose review's diff cannot be read, is not listed when the push check refuses it: it fails twice", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  try {
    // A caller the PR breaks without touching it: the review's diff never held it.
    const CALLER: Part = { ...BASE_PART, n: 13, title: "Caller passes the old arguments", file: "src/caller.rs", line: 9 };
    const NO_REVIEW: Part = { ...BASE_PART, n: 14, title: "Offset is read twice", taskId: 41 };
    for (const part of [CALLER, NO_REVIEW, { ...BASE_PART, n: 15, title: "Offset wraps", taskId: undefined }]) {
      const w = stacked([part]);
      const deps = stackedDeps(w, pushes(), { turns: 0 }, refusing(part.file!));
      const failed = await runAndReduce(db, w, fixKind, w.add(w.spec(), T0), 1, deps);
      assert.ok(failed.end === "outcome" && failed.outcome === "failed", JSON.stringify(failed));
      const again = [...w.s.tasks.values()].find((x) => x.state === "queued");
      assert.ok(again, "the first failure is tried again");
      await runAndReduce(db, w, fixKind, again, 2, deps);
      assert.equal(w.s.asked[0]?.kind, "failed-twice");
      const kept = w.s.row.parts.find((p) => p.n === part.n)!;
      assert.equal(kept.state, "planned");
      assert.equal(kept.blocking, true);
    }
  } finally {
    await t.close();
  }
});

test("fix: a blocking part in a file the PR changes stays planned when the push check refuses a file its text names, and a refusal of a file in the diff fails twice", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  try {
    // A part on the PR's own file whose detail names src/base.rs: its place is in the diff, so it is the fix's own failure.
    const NAMES_BASE: Part = { n: 12, title: "Rows read past the offset", detail: "stack_rows trusts the offset computed in src/base.rs", source: "review", blocking: true, file: "src/stack.rs", line: 5, state: "planned" };
    for (const refused of ["src/base.rs", "src/stack.rs"]) {
      const own = stacked([NAMES_BASE]);
      const deps = stackedDeps(own, pushes(), { turns: 0 }, refusing(refused));
      const task = own.add(own.spec(), T0);
      const failed = await runAndReduce(db, own, fixKind, task, 1, deps);
      assert.ok(failed.end === "outcome" && failed.outcome === "failed", JSON.stringify(failed));
      assert.equal(own.s.asked.length, 0);
      const again = [...own.s.tasks.values()].find((x) => x.state === "queued");
      assert.ok(again, "the first failure is tried again");
      await runAndReduce(db, own, fixKind, again, 2, deps);
      assert.equal(own.s.asked[0]?.kind, "failed-twice");
      const part = own.s.row.parts.find((p) => p.n === 12)!;
      assert.equal(part.state, "planned");
      assert.equal(part.blocking, true);
    }
  } finally {
    await t.close();
  }
});

test("ci-fix: a push ends pushed; a failure that is not the PR's is no failed try, so its ends ask nobody", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  try {
    const prompts: string[] = [], gates: GateInput[] = [];
    const trigger: TaskTrigger = { failingChecks: ["gate / test"], failingTests: ["decode_empty"] };
    const w = world("ci-fix", trigger);
    const deps = sessionDeps([{ outcome: "pushed", summary: "Guard the empty image" }], prompts, gates);
    const end = await runAndReduce(db, w, ciFixKind, w.add(w.spec(), T0), 1, deps);
    assert.equal(end.end === "outcome" && end.outcome === "pushed" && end.pushedHead, PUSHED);
    assert.equal(w.s.row.acceptedHead, PUSHED, "the push moves the accepted head");
    assert.match(prompts[0]!, /\/work\/inputs\/ci\/1-gate/, "the prompt names the failing check's log file");
    assert.match(prompts[0]!, /decode_empty/);
    assert.ok(gates[0]!.scopeSentence.length > 0);

    const { ends, w: w2 } = await nothingTwice(db, ciFixKind, trigger, { outcome: "nothing-to-do", summary: "The default branch fails the same test", notThePrs: true });
    assert.ok(ends.every((e) => e.end === "outcome" && e.outcome === "nothing-to-do" && e.result.notThePrs === true));
    // next() goes on from such ends (an update, a rerun) and asks only after both (test/item-next.test.ts).
    assert.equal(w2.s.asked.length, 0, "no failed-twice question");
  } finally {
    await t.close();
  }
});

test("ci-fix: an end with no readable log of any failing check says so, with whether the default branch fails them too", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  try {
    const trigger: TaskTrigger = { failingChecks: ["Workers Builds"], failingTests: ["check:Workers Builds"] };
    const report: SessionReport = { outcome: "nothing-to-do", summary: "Not caused by this PR", notThePrs: true };
    const unread = async () => [{ check: "Workers Builds", text: "(no failed step's log could be read)\n", unread: true as const }];
    const pinned: (string[] | null)[] = [];
    // `inWorkspace`: a resumed run whose call is still open goes on in the workspace that holds its first inputs (no inputs placed).
    const run = async (o: { logs?: () => Promise<{ check: string; text: string; unread?: true }[]>; redOnDefault?: () => Promise<boolean>; run?: Partial<TaskRun>; inWorkspace?: true } = {}) => {
      const w = world("ci-fix", trigger);
      const task = w.add(w.spec(), T0);
      task.state = "running";
      const deps = sessionDeps([structuredClone(report)], [], []);
      if (o.logs) deps.inputs = { ...deps.inputs, ciLogs: o.logs };
      let r: TaskRun = { ...runOf(task, 1), ...o.run };
      if (o.inWorkspace) {
        const live = (await sessionsOf(db, item)).find((s) => s.form === "push" && s.state === "live");
        task.sessionId = (live ?? await insertSession(db, { item, form: "push", workspaceId: null, head: null, lastCallId: null, startedAt: T0 })).id;
        r = { ...r, workspaceId: "w1" };
        deps.earlierCall = async () => "open";
        deps.workspace = { ...deps.workspace!, workspaceAsIs: async (_d, _s, id) => ({ id, repo: item.repo, head: HEAD }), placeInputs: async () => assert.fail("a run that goes on in its workspace places no inputs") };
      }
      return await runCiFix(db, task, r, {
        session: deps, tested: async () => ({ merge: false, base: null }), pinNoLog: async (_db, _id, checks) => { pinned.push(checks); }, ...(o.redOnDefault && { redOnDefault: o.redOnDefault }),
      });
    };
    // No log, and an empty default branch fails nothing: the end names the checks, with no evidence that they are not the PR's.
    const none = await run({ logs: unread });
    assert.ok(none.end === "outcome" && none.outcome === "nothing-to-do", JSON.stringify(none));
    assert.deepEqual(none.result.noLog, { checks: ["Workers Builds"] });
    // The default branch fails them too: that is the evidence.
    const onMain = await run({ logs: unread, redOnDefault: async () => true });
    assert.ok(onMain.end === "outcome" && onMain.result?.noLog?.onDefault === true, JSON.stringify(onMain));
    // A read that found no log of the check (an empty list) is no evidence either: the trigger's checks are named.
    const empty = await run({ logs: async () => [] });
    assert.ok(empty.end === "outcome" && empty.outcome === "nothing-to-do", JSON.stringify(empty));
    assert.deepEqual(empty.result.noLog, { checks: ["Workers Builds"] });
    // A readable log: no mark.
    const read = await run();
    assert.ok(read.end === "outcome" && read.outcome === "nothing-to-do" && read.result.noLog === undefined, JSON.stringify(read));
    // The first execution records what its read found, for a run resumed later.
    assert.deepEqual(pinned, [["Workers Builds"], ["Workers Builds"], ["Workers Builds"], null]);

    // A resumed run (its call set) that goes on in its workspace takes what the logs its session was given showed, not the logs as
    // a later read finds them.
    pinned.length = 0;
    const keptRead = await run({ inWorkspace: true, run: { callId: "c1", noLogChecks: null }, logs: unread });
    assert.ok(keptRead.end === "outcome" && keptRead.outcome === "nothing-to-do" && keptRead.result.noLog === undefined, JSON.stringify(keptRead));
    const keptNone = await run({ inWorkspace: true, run: { callId: "c1", noLogChecks: ["Workers Builds"] } });
    assert.ok(keptNone.end === "outcome" && keptNone.outcome === "nothing-to-do", JSON.stringify(keptNone));
    assert.deepEqual(keptNone.result.noLog, { checks: ["Workers Builds"] }, "a session given no log keeps the mark, though the logs are readable now");
    assert.deepEqual(pinned, [], "a run that goes on in its workspace records nothing again");
    // A resumed run whose session starts again (its call ended, its workspace lost) is given the logs as they are now: they decide,
    // and are recorded for a later restart.
    const againNone = await run({ run: { callId: "c1", noLogChecks: null }, logs: unread });
    assert.ok(againNone.end === "outcome" && againNone.outcome === "nothing-to-do", JSON.stringify(againNone));
    assert.deepEqual(againNone.result.noLog, { checks: ["Workers Builds"] }, "a log read first and gone since is no log for the new session");
    const againRead = await run({ run: { callId: "c1", noLogChecks: ["Workers Builds"] } });
    assert.ok(againRead.end === "outcome" && againRead.outcome === "nothing-to-do" && againRead.result.noLog === undefined, JSON.stringify(againRead));
    assert.deepEqual(pinned, [["Workers Builds"], null]);
    // A resumed run in its workspace that recorded nothing (it started before the record) reads again: a failed read gives no
    // mark; an empty read names the trigger's checks, as a first read's does.
    pinned.length = 0;
    let calls = 0;
    const throwsFirst = async () => {
      if (calls++ === 0) throw new Error("the logs expired");
      return await unread();
    };
    const thrown = await run({ inWorkspace: true, run: { callId: "c1" }, logs: throwsFirst });
    assert.ok(thrown.end === "outcome" && thrown.outcome === "nothing-to-do" && thrown.result.noLog === undefined, JSON.stringify(thrown));
    const emptyAgain = await run({ inWorkspace: true, run: { callId: "c1" }, logs: async () => [] });
    assert.ok(emptyAgain.end === "outcome" && emptyAgain.outcome === "nothing-to-do", JSON.stringify(emptyAgain));
    assert.deepEqual(emptyAgain.result.noLog, { checks: ["Workers Builds"] });
    const unreadAgain = await run({ inWorkspace: true, run: { callId: "c1" }, logs: unread });
    assert.ok(unreadAgain.end === "outcome" && unreadAgain.result?.noLog?.checks.includes("Workers Builds"), JSON.stringify(unreadAgain));
    assert.deepEqual(pinned, []);

    // On the database: a recorded list and a recorded read log stay apart from a run that recorded nothing.
    const stored = await insertTask(db, { item, kind: "ci-fix", scope: null, pushes: true, instruction: null, trigger, requestedBy: null, headAtStart: HEAD }, T0);
    const runs = await Promise.all([1, 2, 3].map((n) => insertRun(db, { taskId: stored.id, try: n, runner: null, callId: null, workspaceId: null, claimedAt: at(n) })));
    await pinNoLogChecks(db, runs[0]!.id, ["Workers Builds"]);
    await pinNoLogChecks(db, runs[1]!.id, null);
    const back = await Promise.all(runs.map(async (r) => (await loadRun(db, r.id))!));
    assert.deepEqual(back[0]!.noLogChecks, ["Workers Builds"]);
    assert.equal(back[1]!.noLogChecks, null);
    assert.ok(!("noLogChecks" in back[2]!), "a run that recorded nothing has no record");
  } finally {
    await t.close();
  }
});

test("ci-fix: a PR that failed alone in a merge batch is seeded at its head merged with the default-branch commit the batch was built on", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  try {
    const BASE = "3".repeat(40), MAIN = "4".repeat(40), BATCH = "5".repeat(40), MERGED = "6".repeat(40), MOVED = "8".repeat(40);
    const { id: batch } = await openBatch(db, { repo: item.repo, baseSha: BASE, commitSha: BATCH, parentId: null, taskId: null, members: [{ number: item.number, head_oid: HEAD }], at: T0, build: null, runId: "1", prs: [item.number] });
    const parents: string[][] = [];
    // AutoCraft's clone: the default branch is at MAIN, which holds BASE; the PR head holds neither.
    const git = {
      git: async (args: string[]) => ({ code: args[1] === "--is-ancestor" && (args[2] === BASE || args[2] === MOVED) && args[3] === MAIN ? 0 : 1, stdout: "", stderr: "" }),
      must: async () => "",
      mergeTreeOf: async () => ({ clean: true, tree: "7".repeat(40), conflicted: [] }),
      commitMerge: async (_tree: string, p: string[]) => (parents.push(p), MERGED),
    } as unknown as Git;
    const task: Task = {
      item, kind: "ci-fix", scope: null, pushes: true, instruction: null, requestedBy: null, headAtStart: HEAD,
      trigger: { failingChecks: ["gate / test"], failingTests: ["decode_empty"], failedBatch: { id: batch, summary: null }, ciAt: BATCH },
      id: 1, state: "running", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: null, createdAt: T0, endedAt: null,
    };
    const seed = await mergedSeed(db, task, {
      source: async () => ({ git, head: HEAD, defaultBranch: "main", defaultHead: MAIN }),
      tested: async () => { throw new Error("a batch's failure reads no pull_request run"); },
      identity: async () => ({ name: "AutoCraft", email: "autocraft@example.invalid" }),
    });
    assert.equal(seed?.commit, MERGED, "the batch's failure is reproduced on a merge, not at the bare head");
    assert.deepEqual(parents, [[HEAD, BASE]], "the head is merged with the commit the batch was built on");

    // After a CI fix of the batch ended and the default branch moved past its base: merged with the default-branch commit the
    // trigger names, not the batch's base.
    parents.length = 0;
    const onMain: Task = { ...task, trigger: { ...task.trigger, onMain: MOVED } };
    const moved = await mergedSeed(db, onMain, {
      source: async () => ({ git, head: HEAD, defaultBranch: "main", defaultHead: MAIN }),
      tested: async () => { throw new Error("a batch's failure reads no pull_request run"); },
      identity: async () => ({ name: "AutoCraft", email: "autocraft@example.invalid" }),
    });
    assert.deepEqual(parents, [[HEAD, MOVED]], "the head is merged with the moved default branch");
    assert.equal(moved?.batch, batch, "the prompt still names the batch");

    // A red-main PR whose own CI does not show the failures: seeded at its head merged with the red default-branch head they were read at.
    parents.length = 0;
    const redMain: Task = { ...task, trigger: { failingChecks: ["gate / test"], failingTests: ["decode_empty"], ciAt: BASE, redMain: true } };
    await mergedSeed(db, redMain, {
      source: async () => ({ git, head: HEAD, defaultBranch: "main", defaultHead: MAIN }),
      tested: async () => { throw new Error("a default-branch failure reads no pull_request run"); },
      identity: async () => ({ name: "AutoCraft", email: "autocraft@example.invalid" }),
    });
    assert.deepEqual(parents, [[HEAD, BASE]], "the head is merged with the red default-branch head");
  } finally {
    await t.close();
  }
});
