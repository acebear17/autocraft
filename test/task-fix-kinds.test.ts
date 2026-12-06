// The fix and ci-fix kinds on the item session (design 3.3, 3.4): a pushed report that passes the gate ends pushed with the
// kind's scope sentence and data; a nothing-to-do while the trigger still holds counts as a try in the reducer, so the second
// asks failed-twice instead of the same task starting forever (a ci-fix "not the PR's" ends so too).
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Facts, type ItemEvent, type ItemRow, type Next, type Part, type Question } from "../src/item/contract.ts";
import { pruneSuggested, reduceItem, type ReduceDeps } from "../src/item/reduce.ts";
import { stopsOfRuns } from "../src/data/task/stops.ts";
import type { GateInput, KindModule, RunEnd, SessionReport, Task, TaskRun, TaskSpec, TaskTrigger } from "../src/task/contract.ts";
import { ciFixKind, mergedSeed } from "../src/task/kinds/ci-fix.ts";
import { openBatch } from "../src/data/merge/index.ts";
import type { Git } from "../src/github/git.ts";
import { fixKind } from "../src/task/kinds/fix.ts";
import { runTask, type SessionDeps } from "../src/task/session.ts";
import type { Effect } from "../src/effects/contract.ts";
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
    writeItemRow: async (_db, r, version) => {
      if (s.row.version !== version) return false;
      s.row = structuredClone({ ...r, version: version + 1 });
      return true;
    },
    eventApplied: async () => false,
    insertEventLine: async (_db, line) => s.lines.push(line.line),
    insertTask: async (_db, sp, createdAt) => structuredClone(add(sp, createdAt)),
    loadTask: async (_db, id) => structuredClone(s.tasks.get(id) ?? null),
    loadRun: async (_db, id) => structuredClone(s.runs.get(id) ?? null),
    newestRunOf: async (_db, taskId) => { const r = [...s.runs.values()].filter((x) => x.taskId === taskId).sort((a, b) => b.id - a.id)[0]; return r ? { id: r.id, open: r.endedAt === null } : null; },
    taskStops: async (_db, taskId, ex) => stopsOfRuns([...s.runs.values()].filter((r) => r.taskId === taskId), ex),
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
    withdraw: async () => {},
    enqueue: async (_db, effects) => (s.effects.push(...structuredClone(effects)), effects.map(() => 0)),
    followUpEffects: async () => [],
    postMergeReviewDue: async () => false,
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

test("Part.suggested is trimmed and cleared when the author applies the description change or the PR ends", () => {
  const suggested = {
    title: "Decode 16-bit PNGs only",
    edits: [
      { old: "Also fixes 8-bit images.", new: "Only 16-bit images change." },
      { old: "Fixes PNG decoder", new: "Fixes PNG decoder (16-bit only)" },
    ],
  };
  const part: Part = { n: 3, title: "Correct the description", source: "review", blocking: false, state: "fixed", suggested };
  const parts = [part];

  // Unchanged PR title and body: keeps the whole suggestion unchanged.
  assert.equal(pruneSuggested(parts, { title: "Fix PNG", body: "Fixes PNG decoder\nAlso fixes 8-bit images." }, false, parts), parts);

  // Freshly added in this step (prevParts had no suggestion on part 3): kept as written.
  assert.equal(pruneSuggested(parts, { title: "Decode 16-bit PNGs only", body: "" }, false, [{ ...part, suggested: undefined }]), parts);

  // Author applies the first edit in their own words and extends the second (where new contains old): both edits clear, title remains.
  const onlyTitle = pruneSuggested(parts, { title: "Fix PNG", body: "Fixes PNG decoder (16-bit only)\nOnly 16-bit paths touched." }, false, parts);
  assert.deepEqual(onlyTitle[0]!.suggested, { title: "Decode 16-bit PNGs only", edits: [] });

  // Author updates the title too: Part.suggested is cleared completely.
  const cleared = pruneSuggested(onlyTitle, { title: "Decode 16-bit PNGs only", body: "Fixes PNG decoder (16-bit only)\nOnly 16-bit paths touched." }, false, onlyTitle);
  assert.equal(cleared[0]!.suggested, undefined);

  // Merging or closing the PR, or dropping the part, clears Part.suggested regardless of the body.
  assert.equal(pruneSuggested(parts, null, true, parts)[0]!.suggested, undefined);
  assert.equal(pruneSuggested([{ ...part, state: "dropped" }], null, false, parts)[0]!.suggested, undefined);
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
