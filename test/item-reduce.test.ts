// The reducer (design 2.6): an event applied twice changes nothing, and a re-check key re-runs exactly the items waiting on
// it, over an in-memory store passed through its seams. On the real tables: a goal set on an idle row is stored, the
// automatic rule takes up only what an opted-in runner can review, and two failures at one head ask once and stop.
import assert from "node:assert/strict";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { AUTO_RULE, infraRetryMs, itemId, triesKey } from "../src/item/contract.ts";
import type { Ask, Facts, IssueFacts, ItemEvent, ItemKey, ItemRow, Next, PodFacts, PrFacts, Question, RecheckEvent, RecheckKey, Recommendation, Wait, WaitLink } from "../src/item/contract.ts";
import { implementedParts, INFRA_FAILURES_MAX, type RunEnd, type SessionReport, type Task, type TaskRun, type TaskSpec } from "../src/task/contract.ts";
import { doKind } from "../src/task/kinds/do.ts";
import type { Effect } from "../src/effects/contract.ts";
import type { Command } from "../src/commands/contract.ts";
import { applyIntent, reduce, reduceBatch, reduceItem, recheckItem, type ReduceDeps } from "../src/item/reduce.ts";
import { applyCommands } from "../src/commands/apply.ts";
import { afterUpdateOf, itemRoutes, liveOf, loadFacts, ownEdges, pausesOf, podsOf, preloadFacts, reviewFacts } from "../src/item/facts.ts";
import { readWaitState, waitHolds, type WaitState } from "../src/item/wait-check.ts";
import type { AheadView } from "../src/runner/core-route.ts";
import type { RunnerRow } from "../src/data/runners/types.ts";
import type { EnvRecord } from "../src/data/build/index.ts";
import { OUTSIDE_SURGE_KEY } from "../src/data/control/index.ts";
import { queryDb } from "../src/db/query-db.ts";
import { putRepos } from "./helpers/repos.ts";
import { failedTwiceAsk, next } from "../src/item/next.ts";
import { ensureItemRow, itemsWaitingOn, loadItemRow, lockItemRow, openQuestion, questionsOf, writeItemRow } from "../src/data/item/index.ts";
import { endRun, insertRun, insertTask, loadTask, loadTaskRuns, moveTask, runsOf, tasksOf, triesAt } from "../src/data/task/index.ts";
import { loadCoreHealth, releaseFaults } from "../src/runner/core-health.ts";
import { ask } from "../src/item/questions.ts";
import { testDatabase, testDb } from "./test-db.ts";

/** A database with the app schema, for tests that write real task rows. */
async function migratedDb() {
  const t = await testDatabase();
  return Object.assign(await t.open({ app: true }), { close: () => t.close() });
}
import { connectDb } from "./helpers/raw-db.ts";

const T0 = "2026-11-29T10:00:00.000Z";
const at = (min: number) => new Date(Date.parse(T0) + min * 60_000).toISOString();
const REPO = "org/app";
const key = (n: number): ItemKey => ({ repo: REPO, number: n });
const runnerWait = (login: string): Wait => ({ kind: "runner", ref: `login:${login}`, since: T0, detail: { task: "fix" } });

function rowOf(n: number, patch: Partial<ItemRow> = {}): ItemRow {
  return {
    item: key(n), kind: "pr", state: "idle", goal: null, fullReview: false, started: null, approved: null, acceptedHead: null, seenHead: null, weight: 5,
    parts: [], authorAsk: null, requests: [], mergeQueued: null, mergeStarted: null, mergeRefused: null, triesSince: null, wait: null,
    parked: null, prNumber: null, redMain: null, ignored: [], carry: null, afterReview: null, version: 0, updatedAt: T0, ...patch,
  };
}

/** An in-memory store behind the reducer's seams, with a next() the test sets. */
function world(rows: ItemRow[], decide: (f: Facts) => Next) {
  const s = {
    rows: new Map(rows.map((r) => [itemId(r.item), structuredClone(r)])),
    tasks: new Map<number, Task>(),
    runs: new Map<number, TaskRun>(),
    lines: [] as { item: string; key: string | null; line: string }[],
    effects: [] as Effect[],
    nextCalls: [] as string[],
    commandCalls: 0,
    /** How often the facts were loaded. */
    factsLoads: 0,
    decide,
    /** The PR head the mirror shows. */
    head: "h1",
  };
  let ids = 0;
  const liveOf = (item: ItemKey) => [...s.tasks.values()].filter((t) => itemId(t.item) === itemId(item) && (t.state === "queued" || t.state === "running"));
  const deps: Partial<ReduceDeps> = {
    lockItemRow: async (_db, item) => structuredClone(s.rows.get(itemId(item)) ?? null),
    lockItemRowApplied: async (_db, item, keys) => ({ row: structuredClone(s.rows.get(itemId(item)) ?? null), applied: new Set(keys.filter((k) => s.lines.some((l) => l.item === itemId(item) && l.key === k))) }),
    ensureItemRow: async (_db, item, kind) => { const r = rowOf(item.number, { item, kind }); s.rows.set(itemId(item), r); return r; },
    writeItemRow: async (_db, row, version) => {
      const cur = s.rows.get(itemId(row.item));
      if (!cur || cur.version !== version) return false;
      s.rows.set(itemId(row.item), structuredClone({ ...row, version: version + 1 }));
      return true;
    },
    itemsWaitingOn: async (_db, keys) => [...s.rows.values()].flatMap((r) => {
      const on = r.state === "waiting" ? keys.find((k) => k.kind === r.wait?.kind && k.ref === r.wait?.ref) : undefined;
      return on ? [{ item: r.item, on }] : [];
    }),
    // No narrow state by default: every re-check takes the full step.
    readWaitState: async () => null,
    waitsDue: async () => [],
    eventApplied: async (_db, item, k) => s.lines.some((l) => l.item === itemId(item) && l.key === k),
    insertEventLine: async (_db, line, k) => {
      if (k && s.lines.some((l) => l.item === itemId(line.item) && l.key === k)) return null;
      s.lines.push({ item: itemId(line.item), key: k, line: line.line });
      return s.lines.length;
    },
    insertTask: async (_db, spec: TaskSpec, createdAt) => {
      const t: Task = { ...spec, id: ++ids, state: "queued", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: null, createdAt, endedAt: null };
      s.tasks.set(t.id, t);
      return structuredClone(t);
    },
    loadTask: async (_db, id) => structuredClone(s.tasks.get(id) ?? null),
    loadTaskRuns: async (_db, taskId) => ({ task: structuredClone(s.tasks.get(taskId) ?? null), runs: structuredClone([...s.runs.values()].filter((r) => r.taskId === taskId).sort((a, b) => a.id - b.id)) }),
    moveTask: async (_db, id, from, patch) => {
      const t = s.tasks.get(id);
      if (!t || !from.includes(t.state)) return false;
      const { at: when, ...rest } = patch;
      Object.assign(t, rest, patch.state === "done" || patch.state === "cancelled" ? { endedAt: when } : {});
      return true;
    },
    insertRun: async (_db, run) => { const r: TaskRun = { ...run, id: ++ids, endedAt: null, end: null, gate: [], turns: 0, cost: 0, transcript: null }; s.runs.set(r.id, r); return r; },
    itemKindOf: async () => "pr",
    loadFacts: async (_db, item, now) => {
      s.factsLoads++;
      const row = s.rows.get(itemId(item));
      if (!row) return null;
      const live = liveOf(item);
      const pushing = live.find((t) => t.pushes);
      const all = [...s.tasks.values()].filter((t) => itemId(t.item) === itemId(item));
      const afterUpdate = afterUpdateOf(row, all, ownEdges([], all), s.head, null);
      return {
        kind: "pr", item, row: structuredClone(row), now, question: null, ...(afterUpdate ? { afterUpdate } : {}),
        live: { pushing: pushing ? { task: pushing, claimed: pushing.state === "running" } : null, readOnly: live.filter((t) => !t.pushes).map((t) => ({ task: t, claimed: t.state === "running" })) },
        tries: {}, runner: {}, ownRunners: {}, pods: { workspace: true, build: true }, paused: {}, infra: {},
        github: { state: "open", draft: false, head: s.head, base: "main", defaultBranch: "main", defaultHead: null, author: "alice", authorActiveAt: null, fork: false, maintainerCanModify: true },
        landing: { to: "branch", why: null, resolution: null },
        redMain: null,
        review: reviewFacts(row, s.head, live, ownEdges([], live)),
        merge: { batch: null, place: null, mergeable: "mergeable", inFlight: null, refused: null, approverCanWrite: true, humanRule: null, ejected: null },
      } as unknown as Facts;
    },
    next: (f) => { s.nextCalls.push(itemId(f.item)); return s.decide(f); },
    applyCommands: (row, commands, by) => {
      s.commandCalls++;
      const merge = commands.some((c) => c.word === "merge");
      return { row: merge ? { ...row, goal: "merge", approved: by, started: by } : row, tasks: [], effects: [], cancel: [], queuedBehind: null, line: merge ? "approved for merge" : "nothing" };
    },
    retryRule: (tries, end) => end.end === "outcome" && tries.work + 1 >= 2 ? { type: "failed-twice", tries: tries.work + 1, why: "it failed" } : { type: "retry-now", try: tries.work + 2, note: "again" },
    ask: async (_db, item, a, when) => ({ id: 1, item, kind: a.kind, text: a.text, recommendation: a.recommendation, options: [], cause: a.cause, taskId: null, askedAt: when, inbox: [], state: "open" }) as Question,
    withdraw: async () => true,
    answer: async () => null,
    enqueue: async (_db, effects) => { s.effects.push(...effects); return effects.map(() => 0); },
    followUpEffects: async () => [],
    postMergeReviewDue: async () => null,
    onMainCi: async () => null,
    emit: async () => {},
    prefetchSensitive: async () => {},
    prefetchReads: async () => new Map(),
    preloadFacts: async () => null,
    trackedRepos: async () => [],
    endItemSessions: async () => 0,
  };
  return { s, deps };
}

/** The slice of next() these tests walk: no goal is idle; a claimed pushing task is working; else the fix waits on mira's runner. */
function decide(f: Facts): Next {
  if (!f.row.goal) return { type: "done", state: "idle", why: "no goal" };
  const p = f.live.pushing;
  if (p?.claimed) return { type: "done", state: "working", why: "fix runs" };
  const spec: TaskSpec = { item: f.item, kind: "fix", scope: null, pushes: true, instruction: null, trigger: { parts: [1] }, requestedBy: null, headAtStart: "h1", ...(p ? { taskId: p.task.id } : {}) };
  return { type: "start-task", task: spec, hold: runnerWait("mira"), why: "a part is planned" };
}

test("an event applied twice changes nothing", async () => {
  const db = await testDb();
  try {
    const { s, deps } = world([rowOf(1)], decide);
    const command: ItemEvent = { item: key(1), at: at(1), key: "comment:c1", kind: "command", by: { login: "mira", at: at(1), via: "github" }, commands: [{ word: "merge", fullReview: false }], text: "merge" };

    const first = await reduceItem(db, command, deps);
    assert.equal(first.after, "waiting");
    assert.ok(first.changed);
    const afterFirst = structuredClone({ row: s.rows.get(itemId(key(1))), tasks: [...s.tasks.values()], lines: s.lines.length });

    const again = await reduceItem(db, { ...command, at: at(2) }, deps);
    assert.equal(again.changed, false);
    assert.deepEqual({ row: s.rows.get(itemId(key(1))), tasks: [...s.tasks.values()], lines: s.lines.length }, afterFirst);
    assert.equal(s.commandCalls, 1, "the command's intent was applied once");

    // A run's end counts one try however often it arrives.
    const task = [...s.tasks.values()][0]!;
    task.state = "running";
    s.runs.set(99, { id: 99, taskId: task.id, try: 1, runner: { login: "mira", helper: null }, callId: null, workspaceId: null, claimedAt: at(3), endedAt: at(4), end: { end: "outcome", outcome: "failed", why: "the gate refused" }, gate: [], turns: 1, cost: 0, transcript: null });
    const ended: ItemEvent = { item: key(1), at: at(4), kind: "run-ended", taskId: task.id, runId: 99 };
    await reduceItem(db, ended, deps);
    const tries = s.tasks.get(task.id)!.tries;
    assert.equal(s.tasks.get(task.id)!.state, "queued", "a first work failure starts the next try");
    const version = s.rows.get(itemId(key(1)))!.version;
    const second = await reduceItem(db, { ...ended, at: at(5) }, deps);
    assert.equal(second.changed, false);
    assert.equal(s.tasks.get(task.id)!.tries, tries);
    assert.equal(s.rows.get(itemId(key(1)))!.version, version);

    // A re-check with nothing new writes nothing, and does not take the write lock.
    const lines = s.lines.length;
    let locks = 0;
    const stop = db.observe((e) => { if (e.kind === "write-lock") locks++; });
    await reduce(db, { kind: "opt-in-changed", repo: REPO, at: at(6), keys: [{ kind: "runner", ref: "login:mira" }] }, { deps });
    stop();
    assert.equal(locks, 0, "a re-check that changes nothing holds no write lock");
    assert.equal(s.lines.length, lines);
    assert.equal(s.rows.get(itemId(key(1)))!.version, version);
  } finally {
    await db.close();
  }
});

test("a re-check key re-runs exactly the items waiting on it", async () => {
  const db = await testDb();
  try {
    const waiting = (n: number, login: string) => rowOf(n, { state: "waiting", goal: "merge", wait: runnerWait(login) });
    const podWait: Wait = { kind: "pod", ref: `workspace:${REPO}`, since: at(5), detail: { pool: "workspace" } };
    const { s, deps } = world([waiting(1, "mira"), waiting(2, "mira"), waiting(3, "zoe"), rowOf(4)], (f) => ({ type: "wait", wait: podWait, effects: [], why: "a workspace pod" }));

    const out = await reduce(db, { kind: "opt-in-changed", repo: REPO, at: at(5), keys: [{ kind: "runner", ref: "login:mira" }] }, { deps });

    assert.deepEqual([...new Set(s.nextCalls)].sort(), [itemId(key(1)), itemId(key(2))]);
    assert.deepEqual(out.map((r) => itemId(r.item)).sort(), [itemId(key(1)), itemId(key(2))]);
    for (const n of [1, 2]) assert.equal(s.rows.get(itemId(key(n)))!.wait?.kind, "pod", "a re-checked item takes its new wait");
    assert.equal(s.rows.get(itemId(key(3)))!.version, 0, "an item waiting on another key is untouched");
    assert.equal(s.rows.get(itemId(key(4)))!.version, 0);
    assert.equal(s.lines.filter((l) => l.item === itemId(key(1))).length, 1, "the changed wait writes one history line");
  } finally {
    await db.close();
  }
});

test("someone else's push on top of a running review steers it once the step committed; a rewrite cancels it and steers nothing", async () => {
  const db = await testDb();
  try {
    const { s, deps } = world([rowOf(1, { state: "working", goal: "review", acceptedHead: "h1" })], () => ({ type: "done", state: "working", why: "the review runs" }));
    const review: Task = { item: key(1), kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: "h1", id: 50, state: "running", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: null, createdAt: T0, endedAt: null };
    s.tasks.set(review.id, review);
    const steered: { ids: number[]; head: string; outside: boolean }[] = [];
    const run = (head: string, starts: string[]) => {
      s.head = head;
      return reduceItem(db, { item: key(1), at: at(1), key: `head:${head}`, kind: "head-moved", head, own: false, pusher: "lee" }, {
        ...deps, droppedPushes: async () => null, reviewStartsUnder: async () => new Set(starts), stopTasks: async () => {},
        steerReviews: async (d, _item, ids, h) => { steered.push({ ids: [...ids], head: h, outside: !d.inTransaction() }); },
      });
    };
    await run("h2", ["h1"]);
    assert.equal(s.tasks.get(review.id)!.state, "running", "the review goes on");
    assert.deepEqual(steered, [{ ids: [review.id], head: "h2", outside: true }], "steered once, after the commit");
    await run("h3", []);
    assert.equal(s.tasks.get(review.id)!.state, "cancelled", "a force-push cancels it");
    assert.equal(steered.length, 1, "and steers nothing");
  } finally {
    await db.close();
  }
});

test("a page's events for one item fold into one step that ends as the events applied one by one, keeps each key once and leaves out what was applied", async () => {
  const db = await testDb();
  try {
    // An approved PR whose fix runs at h1: someone pushes h2, then a comment and a check reading arrive in the same page.
    const start = () => {
      const w = world([rowOf(1, { state: "working", goal: "merge", approved: { login: "op", at: T0, via: "github" }, acceptedHead: "h1" })], decide);
      const fix: Task = { item: key(1), kind: "fix", scope: null, pushes: true, instruction: null, trigger: { parts: [1] }, requestedBy: null, headAtStart: "h1", id: 50, state: "running", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: null, createdAt: T0, endedAt: null };
      w.s.tasks.set(fix.id, fix);
      w.s.head = "h2";
      const deps: Partial<ReduceDeps> = {
        ...w.deps, droppedPushes: async () => null, reviewStartsUnder: async () => new Set(), stopTasks: async () => {},
        eventsApplied: async (_db, keys) => new Set(keys.filter((k) => w.s.lines.some((l) => l.item === itemId(k.item) && l.key === k.key)).map((k) => `${itemId(k.item)}:${k.key}`)),
        createItemRows: async () => new Set(), preloadFactsMany: async () => null,
        insertEventLines: async (_db, lines) => {
          if (lines.some(({ line, key: k }) => k && w.s.lines.some((l) => l.item === itemId(line.item) && l.key === k))) return false;
          for (const { line, key: k } of lines) w.s.lines.push({ item: itemId(line.item), key: k, line: line.line });
          return true;
        },
      };
      return { ...w, deps };
    };
    const events: ItemEvent[] = [
      { item: key(1), at: at(1), kind: "head-moved", head: "h2", own: false, pusher: "lee" },
      { item: key(1), at: at(1), kind: "comment", author: "alice", commentId: "c1" },
      { item: key(1), at: at(1), kind: "checks-changed", head: "h2" },
    ];
    const outcome = (s: ReturnType<typeof start>["s"]) => {
      const { version: _v, updatedAt: _u, ...row } = s.rows.get(itemId(key(1)))!;
      return { row, tasks: [...s.tasks.values()].map((t) => `${t.id} ${t.kind} ${t.state} ${t.headAtStart}`).sort() };
    };

    const alone = start();
    for (const e of events) await reduceItem(db, e, alone.deps);
    const folded = start();
    const done = await reduceBatch(db, [{ item: key(1), events }], folded.deps);
    assert.equal(done.get(itemId(key(1))), null, "the fold applied");
    assert.deepEqual(outcome(folded.s), outcome(alone.s), "the same row and tasks as one by one");
    assert.equal(folded.s.nextCalls.length, 1, "one next() for the three events");
    assert.deepEqual(folded.s.lines.map((l) => l.key).filter((k) => k !== null).sort(), ["comment:c1", "head:h2"], "each keyed event of the fold that changed something is recorded once");
    assert.equal(folded.s.lines.filter((l) => /now /.test(l.line)).length, 1, `the state change is told once: ${folded.s.lines.map((l) => l.line).join(" | ")}`);
    assert.match(folded.s.lines.find((l) => l.key === "head:h2")!.line, /now /, "on the push's line, which moved the item, not the comment's after it");

    // The page delivered again with one new push: only the push is applied.
    const lines = folded.s.lines.length;
    const pushes = folded.s.tasks.size;
    folded.s.head = "h3";
    await reduceBatch(db, [{ item: key(1), events: [...events, { item: key(1), at: at(2), kind: "head-moved", head: "h3", own: false, pusher: "lee" }] }], folded.deps);
    assert.deepEqual(folded.s.lines.slice(lines).map((l) => l.key), ["head:h3"], "the events applied before are left out");
    assert.ok(folded.s.tasks.size > pushes, "the new push cancelled the fix, and a new one was queued at its head");
  } finally {
    await db.close();
  }
});

// ---- on the real tables -------------------------------------------------------------------------------------------------

/**
 * Facts read from the real item, task and question tables; GitHub, CI and resources are fixed: an open PR at h1 with green,
 * fresh CI, and a runner opted in for the repo when `optedIn`. The real next(), retry rule and questions run on them.
 */
function realDeps(o: { optedIn: boolean; runs: Map<number, TaskRun>; conflicting?: boolean }): Partial<ReduceDeps> {
  const route = { first: null, ready: o.optedIn, ...(o.optedIn ? {} : { why: "not-opted-in" as const }) };
  return {
    itemKindOf: async () => "pr",
    loadTaskRuns: async (db, taskId) => ({ task: await loadTask(db, taskId), runs: structuredClone([...o.runs.values()].filter((r) => r.taskId === taskId).sort((a, b) => a.id - b.id)) }),
    emit: async () => {},
    loadFacts: async (db, item, now) => {
      const row = await loadItemRow(db, item);
      if (!row) return null;
      const head = "h1";
      const tasks = await tasksOf(db, item);
      const live = tasks.filter((t) => t.state === "queued" || t.state === "running");
      const pushing = live.find((t) => t.pushes);
      const released = (await loadCoreHealth(db)).releasedAt;
      return {
        kind: "pr", item, row, now, question: await openQuestion(db, item), ...(released !== undefined && { released }),
        live: { pushing: pushing ? { task: pushing, claimed: pushing.state === "running" } : null, readOnly: live.filter((t) => !t.pushes).map((t) => ({ task: t, claimed: t.state === "running" })) },
        tries: await triesAt(db, item, head, row.triesSince, released ?? null),
        runner: { review: route, fix: route, "ci-fix": route, conflict: route, implement: route, do: route }, ownRunners: {}, repins: {},
        pods: { workspace: true, build: true }, paused: {}, infra: {},
        github: { state: "open", draft: false, head, base: "main", defaultBranch: "main", defaultHead: null, author: "alice", authorActiveAt: null, fork: false, maintainerCanModify: true },
        landing: { to: "branch", why: null, resolution: null },
        redMain: null,
        ci: { head, state: "green", total: 1, running: 0, failing: [], failingChecks: [], failingRunIds: [], transient: false, rerunsAtHead: 0, noNewFailures: true, forkRunsAwaiting: false, forkApprovalRefused: null, touchesWorkflows: false },
        review: reviewFacts(row, head, tasks, ownEdges([], tasks)),
        merge: { batch: null, place: null, mergeable: o.conflicting ? "conflicting" : "mergeable", inFlight: null, refused: null, approverCanWrite: true, humanRule: null, ejected: null },
      } satisfies Facts;
    },
  };
}

test("a goal set on an idle row is stored, and the automatic rule needs an opted-in runner", async () => {
  const db = await connectDb(":memory:");
  try {
    const runs = new Map<number, TaskRun>();
    const merge: ItemEvent = { item: key(1), at: at(1), key: "comment:m1", kind: "command", by: { login: "mira", at: at(1), via: "github" }, commands: [{ word: "merge", fullReview: false }], text: "merge" };
    const r = await reduceItem(db, merge, realDeps({ optedIn: true, runs }));
    assert.notEqual(r.after, "idle");
    assert.equal((await loadItemRow(db, key(1)))?.goal, "merge");

    const auto = (n: number): ItemEvent => ({ item: key(n), at: at(2), key: "auto:1", kind: "auto-eligible" });
    const none = await reduceItem(db, auto(2), realDeps({ optedIn: false, runs }));
    assert.equal(none.after, "idle", "with no opted-in runner the item stays idle");
    assert.equal((await loadItemRow(db, key(2)))?.goal, null);
    assert.deepEqual(await tasksOf(db, key(2)), []);

    const taken = await reduceItem(db, auto(3), realDeps({ optedIn: true, runs }));
    assert.notEqual(taken.after, "idle");
    const row = await loadItemRow(db, key(3));
    assert.equal(row?.goal, "merge");
    assert.equal(row?.acceptedHead, "h1", "the rule accepts the head it judged");
    assert.deepEqual((await tasksOf(db, key(3))).map((t) => `${t.kind}:${t.scope}`), ["review:final"], "the head gets the final review, not a delta review");

    // Automatic work weighs less than a person's start; a person's command without a weight lifts it, a weight they gave stays.
    assert.ok(row!.weight < (await loadItemRow(db, key(1)))!.weight, "the rule's start ranks below a person's");
    const o = { question: null, head: "h1", live: { pushing: null, readOnly: [] } };
    const person = { login: "mira", at: at(3), via: "github" as const };
    assert.equal(applyCommands(row!, [{ word: "merge", fullReview: false }], person, o).row.weight, 5, "a person's merge lifts it to the person default");
    const low = applyCommands(row!, [{ word: "weight", weight: 2 }], person, o).row;
    assert.equal(applyCommands(low, [{ word: "merge", fullReview: false }], person, o).row.weight, 2, "a weight a person gave is kept");
    assert.ok(!applyCommands(row!, [{ word: "merge", fullReview: false }], person, o).row.weightGiven, "the person default a command without a weight leaves is not a given weight");

    // The person default a command without a weight word leaves is still lowered when the rule starts the item again.
    const plain: ItemEvent = { item: key(3), at: at(3), key: "comment:p3", kind: "command", by: person, commands: [{ word: "merge", fullReview: false }], text: "merge" };
    await reduceItem(db, plain, realDeps({ optedIn: true, runs }));
    const lifted = await loadItemRow(db, key(3));
    assert.equal(lifted?.weight, 5, "the person's command lifted the automatic weight to the person default");
    assert.equal(lifted?.weightGiven, false);
    await reduceItem(db, { item: key(3), at: at(3), key: "reopen:3", kind: "reopened" }, realDeps({ optedIn: true, runs }));
    assert.equal((await loadItemRow(db, key(3)))?.goal, null, "the item is idle again");
    await reduceItem(db, { item: key(3), at: at(4), key: "auto:2", kind: "auto-eligible" }, realDeps({ optedIn: true, runs }));
    const again = await loadItemRow(db, key(3));
    assert.equal(again?.goal, "merge", "the rule started the item again");
    assert.ok(again!.weight < 5, "a default weight no person gave is lowered again");
    assert.equal(again?.weightAuto, true);

    // A weight a person gave that equals the person default is kept when the rule starts the item, too.
    const personDefault = (await loadItemRow(db, key(1)))!.weight;
    const given: ItemEvent = { item: key(4), at: at(1), key: "comment:w4", kind: "command", by: { login: "mira", at: at(1), via: "github" }, commands: [{ word: "weight", weight: personDefault }], text: `weight ${personDefault}` };
    await reduceItem(db, given, realDeps({ optedIn: true, runs }));
    assert.notEqual((await reduceItem(db, auto(4), realDeps({ optedIn: true, runs }))).after, "idle");
    const kept = await loadItemRow(db, key(4));
    assert.equal(kept?.goal, "merge", "the rule started the item");
    assert.equal(kept?.weight, personDefault, "the weight the person gave stays");
    assert.ok(kept!.weight > row!.weight, "it ranks above the rule's own start");
    assert.equal(kept?.weightAuto, false);
  } finally {
    await db.close();
  }
});

test("a person's push request that fails twice asks, even when the review's recommendation is due next", async () => {
  const db = await connectDb(":memory:");
  try {
    const runs = new Map<number, TaskRun>();
    const deps = realDeps({ optedIn: true, runs });
    const by = { login: "mira", at: T0, via: "github" as const };
    await reduceItem(db, { item: key(1), at: T0, key: "comment:r1", kind: "command", by, commands: [{ word: "review" }], text: "review" }, deps);
    const review = (await tasksOf(db, key(1))).find((t) => t.kind === "review")!;
    const request = await insertTask(db, { item: key(1), kind: "do", scope: "push", pushes: true, instruction: "rename the flag", trigger: {}, requestedBy: by, headAtStart: "h1" }, at(1));
    await moveTask(db, review.id, ["queued", "running"], { state: "done", at: at(1), outcome: "replied", result: { summary: "fine", recommendation: { text: "Merge it.", commands: [{ word: "merge", fullReview: false }] } } });
    const fail = async (runId: number, min: number) => {
      assert.ok(await moveTask(db, request.id, ["queued"], { state: "running", at: at(min) }), "a Task Runner claims the request");
      runs.set(runId, { id: runId, taskId: request.id, try: 1, runner: { login: "mira", helper: null }, callId: null, workspaceId: null, claimedAt: at(min), endedAt: at(min), end: { end: "outcome", outcome: "failed", why: "the gate refused" }, gate: [], turns: 1, cost: 0, transcript: null });
      return await reduceItem(db, { item: key(1), at: at(min), kind: "run-ended", taskId: request.id, runId }, deps);
    };
    await fail(911, 2);
    assert.equal((await fail(912, 3)).after, "asking");
    assert.equal((await openQuestion(db, key(1)))?.kind, "failed-twice", "the request's failure is asked, not dropped for the recommendation");
  } finally {
    await db.close();
  }
});

test("two failed tries at one head ask once, and nothing more starts", async () => {
  const db = await connectDb(":memory:");
  try {
    const runs = new Map<number, TaskRun>();
    const deps = realDeps({ optedIn: true, runs });
    const by = { login: "mira", at: T0, via: "github" as const };
    // Approved for merge at h1, a final review covers it, and part 1 is planned: next() starts a fix.
    await reduceItem(db, { item: key(1), at: T0, key: "comment:m1", kind: "command", by, commands: [{ word: "merge", fullReview: false }], text: "merge" }, deps);
    const review = await insertTask(db, { item: key(1), kind: "review", scope: "final", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: "h1" }, at(1));
    for (const t of await tasksOf(db, key(1))) if (t.id !== review.id) await moveTask(db, t.id, ["queued", "running"], { state: "cancelled", at: at(1) });
    await moveTask(db, review.id, ["queued"], { state: "done", at: at(1), outcome: "replied", result: { summary: "fine" } });
    const row = (await loadItemRow(db, key(1)))!;
    const part = { n: 1, title: "Handle the empty list", source: "review" as const, blocking: true, state: "planned" as const };
    await writeItemRow(db, { ...row, parts: [part], updatedAt: at(1) }, row.version);
    await recheckItem(db, key(1), at(2), "recheck", { deps });
    const fix = (await tasksOf(db, key(1))).find((t) => t.kind === "fix");
    assert.ok(fix, "a fix starts for the planned part");

    const fail = async (runId: number, min: number) => {
      assert.ok(await moveTask(db, fix.id, ["queued"], { state: "running", at: at(min) }), "a Task Runner claims the fix");
      runs.set(runId, { id: runId, taskId: fix.id, try: 1, runner: { login: "mira", helper: null }, callId: null, workspaceId: null, claimedAt: at(min), endedAt: at(min), end: { end: "outcome", outcome: "failed", why: "the gate refused" }, gate: [], turns: 1, cost: 0, transcript: null });
      return await reduceItem(db, { item: key(1), at: at(min), kind: "run-ended", taskId: fix.id, runId }, deps);
    };
    assert.notEqual((await fail(901, 3)).after, "asking", "the first failure tries again");
    assert.equal((await fail(902, 4)).after, "asking");
    const q = await openQuestion(db, key(1));
    assert.equal(q?.kind, "failed-twice");

    for (const min of [5, 6]) assert.equal((await recheckItem(db, key(1), at(min), "sweep", { deps })).after, "asking");
    assert.equal((await tasksOf(db, key(1))).filter((t) => t.kind === "fix").length, 1, "no new fix task starts");
    assert.equal((await questionsOf(db, key(1))).length, 1, "the question is not withdrawn and asked again");

    // An ask is a question about the item, not an answer: it runs beside the open question, which stays open with its tries.
    const window = (await loadItemRow(db, key(1)))?.triesSince;
    const asked = await reduceItem(db, { item: key(1), at: at(7), key: "comment:m2", kind: "command", by: { ...by, at: at(7) }, commands: [{ word: "do", form: "read-only", instructions: "why does the fix keep failing?" }], text: "ask why does the fix keep failing?" }, deps);
    assert.equal(asked.after, "asking");
    assert.equal((await loadItemRow(db, key(1)))?.triesSince, window, "the ask keeps the tries window");
    assert.equal((await openQuestion(db, key(1)))?.id, q.id, "the failed-twice question stays open");
    assert.equal((await questionsOf(db, key(1))).length, 1);
    const tasks = await tasksOf(db, key(1));
    assert.ok(tasks.some((t) => t.kind === "do" && t.scope === "read-only" && t.state === "queued"), "the ask runs");
    assert.equal(tasks.filter((t) => t.kind === "fix").length, 1, "the failed fix does not start again");
  } finally {
    await db.close();
  }
});

test("a weight keeps the tries window, and a task queued before a reset still reaches failed-twice", async () => {
  const db = await connectDb(":memory:");
  try {
    const deps = { ...realDeps({ optedIn: true, runs: new Map() }), loadTaskRuns };
    const by = (min: number) => ({ login: "mira", at: at(min), via: "github" as const });
    const command = (min: number, commands: Command[], text: string) =>
      reduceItem(db, { item: key(1), at: at(min), key: `comment:c${min}`, kind: "command", by: by(min), commands, text }, deps);
    const ask = { word: "do" as const, form: "read-only" as const };
    await command(0, [{ ...ask, instructions: "list two ways to change the greeting and ask me which one" }], "ask");
    const first = (await tasksOf(db, key(1))).find((t) => t.kind === "do");
    assert.ok(first, "the do task is queued");
    const fail = async (taskId: number, min: number) => {
      await moveTask(db, taskId, ["queued"], { state: "running", at: at(min) });
      const run = await insertRun(db, { taskId, try: 1, runner: { login: "mira", helper: null }, callId: null, workspaceId: null, claimedAt: at(min) });
      await endRun(db, run.id, { end: "outcome", outcome: "failed", why: "no readable question" }, { at: at(min) });
      return await reduceItem(db, { item: key(1), at: at(min), kind: "run-ended", taskId, runId: run.id }, deps);
    };
    assert.notEqual((await fail(first.id, 1)).after, "asking", "the first failure tries again");

    const window = (await loadItemRow(db, key(1)))?.triesSince;
    await command(2, [{ word: "weight", weight: 6 }], "weight 6");
    assert.equal((await loadItemRow(db, key(1)))?.triesSince, window, "a weight does not reset the tries window");
    await command(3, [{ word: "do", form: "push", instructions: "use the shorter one" }], "do use the shorter one");
    assert.notEqual((await loadItemRow(db, key(1)))?.triesSince, window, "a new do that changes the work resets it");
    const second = (await tasksOf(db, key(1))).find((t) => t.kind === "do" && t.id !== first.id)!;
    assert.equal((await triesAt(db, key(1), "h1", at(3)))[`do:${second.id}`]?.work ?? 0, 0, "the new do starts with no tries");

    // The first do was queued before the reset: its second failure still asks.
    // The question is asked at the run end, and mira's queued pushing do goes on beside it: the item is stored as waiting at once.
    assert.equal((await fail(first.id, 4)).after, "waiting");
    const q = await openQuestion(db, key(1));
    assert.equal(q?.kind, "failed-twice");
    // The question's cause still holds after the task ended: it stays open, while mira's pushing do runs beside it.
    assert.equal((await recheckItem(db, key(1), at(5), "sweep", { deps })).after, "waiting", "the person's do waits for its runner beside the question");
    assert.equal((await openQuestion(db, key(1)))?.id, q?.id, "the question's cause still holds after the task ended");
  } finally {
    await db.close();
  }
});

test("new code tries again what failed for AutoCraft's own fault and what waits on an infra layer; the work's failures keep asking", async () => {
  const db = await connectDb(":memory:");
  try {
    const deps = { ...realDeps({ optedIn: true, runs: new Map(), conflicting: true }), loadTaskRuns };
    // Approved for merge at h1 with a final review covering it, while the branch conflicts with the default branch.
    const approve = async (n: number) => {
      await reduceItem(db, { item: key(n), at: T0, key: `comment:m${n}`, kind: "command", by: { login: "mira", at: T0, via: "github" }, commands: [{ word: "merge", fullReview: false }], text: "merge" }, deps);
      const review = await insertTask(db, { item: key(n), kind: "review", scope: "final", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: "h1" }, at(0));
      for (const t of await tasksOf(db, key(n))) if (t.id !== review.id) await moveTask(db, t.id, ["queued", "running"], { state: "cancelled", at: at(0) });
      await moveTask(db, review.id, ["queued"], { state: "done", at: at(0), outcome: "replied", result: { summary: "fine" } });
      return await recheckItem(db, key(n), at(0), "recheck", { deps });
    };
    // Ends the item's live task's run (claiming it first when queued) as a failed try, or as an infra failure on `layer`.
    const fail = async (n: number, min: number, own: boolean, layer?: "lint") => {
      const task = (await tasksOf(db, key(n))).find((t) => t.state === "queued" || t.state === "running")!;
      if (task.state === "queued") {
        await moveTask(db, task.id, ["queued"], { state: "running", at: at(min) });
        await insertRun(db, { taskId: task.id, try: task.tries + 1, runner: { login: "mira", helper: null }, callId: null, workspaceId: null, claimedAt: at(min) });
      }
      const run = (await runsOf(db, task.id)).at(-1)!;
      if (layer) {
        await endRun(db, run.id, { end: "infra", layer, error: "owner unknown" }, { at: at(min) });
        return await reduceItem(db, { item: key(n), at: at(min), kind: "run-lost", taskId: task.id, runId: run.id, layer, error: "owner unknown" }, deps);
      }
      await endRun(db, run.id, { end: "outcome", outcome: "failed", why: "the gate refused the merge", ...(own && { own: true as const }) }, { at: at(min) });
      return await reduceItem(db, { item: key(n), at: at(min), kind: "run-ended", taskId: task.id, runId: run.id }, deps);
    };
    // Item 1 fails for AutoCraft's own fault, item 2 in its work, item 4 first for its own fault and last in its work.
    for (const [n, owns] of [[1, [true, true, true]], [2, [false, false, false]], [4, [true, true, false]]] as const) {
      assert.equal((await approve(n)).after, "working", "the harness merges the default branch");
      assert.notEqual((await fail(n, 1, owns[0])).after, "asking", "a failed update goes on to the conflict fix");
      assert.notEqual((await fail(n, 2, owns[1])).after, "asking", "the first failure tries again");
      assert.equal((await fail(n, 3, owns[2])).after, "asking");
      assert.equal((await openQuestion(db, key(n)))?.kind, "failed-twice");
    }
    assert.match((await openQuestion(db, key(1)))!.text, /AutoCraft's own/);
    assert.doesNotMatch((await openQuestion(db, key(2)))!.text, /AutoCraft's own/);
    assert.equal((await recheckItem(db, key(1), at(4), "sweep", { deps })).after, "asking", "the same code does not try again");
    // A third item's step fails on an infra layer past its retries: it waits on that layer.
    await approve(3);
    for (const min of [1, 2, 3, 4]) await fail(3, min / 2, false, "lint");
    assert.equal((await loadItemRow(db, key(3)))?.wait?.kind, "infra");

    // New code releases the own faults: the item whose tries failed for AutoCraft's own fault tries again, the other still asks.
    assert.ok(await releaseFaults(db, "v2", at(5)));
    await reduce(db, { kind: "health-changed", layer: "harness", healthy: true, at: at(5), keys: [{ kind: "infra", ref: "harness" }] }, { deps });
    assert.notEqual((await loadItemRow(db, key(1)))?.state, "asking");
    assert.equal(await openQuestion(db, key(1)), null, "the question is withdrawn");
    assert.ok((await tasksOf(db, key(1))).some((t) => t.state === "queued" || t.state === "running"), "the step runs again");
    assert.equal((await loadItemRow(db, key(2)))?.state, "asking");
    assert.equal((await openQuestion(db, key(2)))?.kind, "failed-twice");
    assert.notEqual((await loadItemRow(db, key(3)))?.wait?.kind, "infra", "the infra wait ends at once under new code");
    assert.equal((await openQuestion(db, key(4)))?.kind, "failed-twice", "a question whose last failure was the work's stays");
    // A version releases once: its second start, or a return to it after a newer one, releases nothing.
    assert.equal(await releaseFaults(db, "v2", at(6)), false);
    assert.ok(await releaseFaults(db, "v3", at(7)));
    assert.equal(await releaseFaults(db, "v2", at(8)), false);
  } finally {
    await db.close();
  }
});

test("a question next() asks again unchanged stays open instead of being withdrawn and asked again", async () => {
  const db = await testDb();
  try {
    const by = { login: "mira", at: T0, via: "github" as const };
    const a: Ask = { kind: "failed-twice", text: "Update from the default branch failed twice at h1. Try again, or answer with instructions?", recommendation: [], options: [], cause: { kind: "failed-twice", head: "h1", task: "update", taskId: 7 } };
    const { s, deps } = world([rowOf(1, { goal: "merge", approved: by, started: by })], () => ({ type: "ask", ask: a, why: "the update failed twice" }));
    let open: Question | null = null;
    let asks = 0, withdrawals = 0;
    const load = deps.loadFacts!;
    deps.loadFacts = async (...args) => {
      const f = await load(...args);
      return f && ({ ...f, question: open && structuredClone(open) } as Facts);
    };
    // The stored copy comes back from JSON, as the questions table returns it.
    deps.ask = async (_db, item, q, when) => { asks++; open = JSON.parse(JSON.stringify({ id: asks, item, ...q, options: q.options ?? [], taskId: 7, askedAt: when, inbox: [], state: "open" })) as Question; return open; };
    deps.withdraw = async () => { withdrawals++; open = null; return true; };
    for (const min of [1, 2, 3]) await recheckItem(db, key(1), at(min), "sweep", { deps });
    assert.equal(asks, 1, "asked once");
    assert.equal(withdrawals, 0, "never withdrawn to be asked again");
    assert.equal(s.rows.get(itemId(key(1)))!.state, "asking");
  } finally {
    await db.close();
  }
});

test("an after item that merged leaves the row; one closed without landing stays, since it still holds", async () => {
  const db = await testDb();
  try {
    const { s, deps } = world([rowOf(1, { goal: "merge", after: [key(30), key(31), key(32)] })], () => ({ type: "done", state: "idle", why: "it waits" }));
    const states = new Map<number, WaitLink["state"]>([[30, "merged"], [31, "open"], [32, "closed"]]);
    const load = deps.loadFacts!;
    deps.loadFacts = async (...args) => {
      const f = await load(...args);
      const waitsOn = [...states].map(([n, state]): WaitLink => ({ item: key(n), source: "after", state, pin: null, head: null, atHead: true, repinRan: false, hold: true }));
      return f && ({ ...f, links: { waitsOn } } as unknown as Facts);
    };
    const after = () => s.rows.get(itemId(key(1)))!.after?.map(itemId);
    await recheckItem(db, key(1), at(1), "recheck", { deps });
    assert.deepEqual(after(), [itemId(key(31)), itemId(key(32))], "the merged item leaves; the open and the closed one stay");
    states.set(31, "merged");
    await recheckItem(db, key(1), at(2), "recheck", { deps });
    assert.deepEqual(after(), [itemId(key(32))], "a closed item still holds the work, so it stays on the row");
    states.set(32, "merged");
    await recheckItem(db, key(1), at(3), "recheck", { deps });
    assert.equal(s.rows.get(itemId(key(1)))!.after, undefined, "once every item landed, the field goes");
  } finally {
    await db.close();
  }
});

test("an after item that the text also names in a Depends on line leaves the row once it merged", async () => {
  const db = await testDb();
  try {
    const { s, deps } = world([rowOf(1, { goal: "merge", after: [key(30)] })], () => ({ type: "done", state: "idle", why: "it waits" }));
    const load = deps.loadFacts!;
    deps.loadFacts = async (...args) => {
      const f = await load(...args);
      // The facts keep the `Depends on` line's link and skip the `after` one for the same item.
      const waitsOn: WaitLink[] = [{ item: key(30), source: "body", state: "merged", pin: null, head: null, atHead: true, repinRan: false, hold: true }];
      return f && ({ ...f, links: { waitsOn } } as unknown as Facts);
    };
    await recheckItem(db, key(1), at(1), "recheck", { deps });
    assert.equal(s.rows.get(itemId(key(1)))!.after, undefined, "the merged item leaves and the field goes");
  } finally {
    await db.close();
  }
});

test("a review stopped on a question that the change is too large to review runs once new code is deployed", async () => {
  const db = await connectDb(":memory:");
  try {
    const runs = new Map<number, TaskRun>();
    const deps = realDeps({ optedIn: true, runs });
    const by = { login: "mira", at: T0, via: "github" as const };
    await reduceItem(db, { item: key(1), at: T0, key: "comment:m1", kind: "command", by, commands: [{ word: "merge", fullReview: true }], text: "review and merge" }, deps);
    const review = (await tasksOf(db, key(1))).find((t) => t.kind === "review" && t.scope === "full")!;
    assert.ok(review, "the full review is queued");
    // What code before every change was reviewed stored for a large diff: the review failed and a cannot question is open.
    const detail = "org/app#1 is too large to review automatically";
    await moveTask(db, review.id, ["queued"], { state: "done", at: at(1), outcome: "failed", result: { summary: detail } });
    const cause = { kind: "cannot", head: "h1", rule: "too-large", detail, taskId: review.id } as unknown as Extract<Question["cause"], { kind: "cannot" }>;
    await ask(db, key(1), { kind: "cannot", text: detail, recommendation: [], cause }, at(1));
    const row = (await loadItemRow(db, key(1)))!;
    await writeItemRow(db, { ...row, state: "asking", wait: null, updatedAt: at(1) }, row.version);
    assert.equal((await openQuestion(db, key(1)))?.kind, "cannot");

    assert.ok(await releaseFaults(db, "v2", at(2)));
    await reduce(db, { kind: "health-changed", layer: "harness", healthy: true, at: at(2), keys: [{ kind: "infra", ref: "harness" }] }, { deps });
    assert.equal(await openQuestion(db, key(1)), null, "the question is withdrawn");
    assert.ok((await tasksOf(db, key(1))).some((t) => t.id !== review.id && t.kind === "review" && t.scope === "full" && t.state === "queued"), "the review is planned again");
  } finally {
    await db.close();
  }
});

test("a do decision asked in plain text is a question, and structured options are kept", () => {
  const task = { id: 9, item: key(1), kind: "do", scope: "push", pushes: true, instruction: "ask me which wording", trigger: {}, requestedBy: null, headAtStart: "h1",
    state: "running", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: null, createdAt: T0, endedAt: null } satisfies Task;
  const text = "Which wording do you want? Option A: hello, world. Option B: hi, world. Reply with A or B.";
  const plain = doKind.end(task, { outcome: "needs-decision", summary: "two wordings", question: text as unknown as SessionReport["question"] });
  assert.ok(plain.end === "outcome" && plain.outcome === "needs-decision", "a plain-text question asks, it does not fail the try");
  assert.equal(plain.result?.question?.text, text);
  const options = [{ label: "A", commands: [{ word: "do", form: "push", instructions: "use hello, world" }] }];
  const structured = doKind.end(task, { outcome: "needs-decision", summary: "two wordings", question: { text, options } as unknown as SessionReport["question"] });
  assert.ok(structured.end === "outcome" && structured.outcome === "needs-decision");
  assert.deepEqual(structured.result?.question?.options.map((o) => o.label), ["A"]);

  // Every option question carries its recommended option as the yes: the marked one, else the first; an option whose commands
  // do not read is the label as the do's instruction.
  const unread = [{ label: "Rework on the old head", commands: ["rework it"] }, { label: "Recommended: merge main first", commands: ["merge main first"] }];
  const marked = doKind.end(task, { outcome: "needs-decision", summary: "merge first?", question: { text, options: unread } as unknown as SessionReport["question"] });
  assert.ok(marked.end === "outcome" && marked.outcome === "needs-decision");
  assert.deepEqual(marked.result?.question?.recommendation, [{ word: "do", instructions: "merge main first", form: "push" }]);
  assert.deepEqual(marked.result?.question?.options.map((o) => o.label), ["Rework on the old head", "merge main first"]);
  const update = [{ label: "Update first", commands: ["update: rework it"] }, { label: "Old head", commands: [{ word: "do", form: "push", instructions: "rework it" }] }];
  const first = doKind.end(task, { outcome: "needs-decision", summary: "merge first?", question: { text, options: update } as unknown as SessionReport["question"] });
  assert.ok(first.end === "outcome" && first.outcome === "needs-decision");
  assert.deepEqual(first.result?.question?.recommendation, [{ word: "update" }, { word: "do", instructions: "rework it", form: "push" }]);
});

test("work asked after an update starts only on a head that holds its merge, and is dropped with a reply when it will not", async () => {
  const db = await migratedDb();
  try {
    const by = { login: "mira", at: at(1), via: "github" as const };
    const fresh = (n: number) => {
      const applied = applyCommands(rowOf(n), [{ word: "update" }, { word: "do", instructions: "rework it", form: "push" }], by, { question: null, head: "h1", live: { pushing: null, readOnly: [] } });
      assert.deepEqual(applied.tasks.map((t) => t.kind), ["conflict"], "the merge starts at once");
      assert.deepEqual(applied.row.requests.map((t) => [t.kind, t.trigger.afterUpdate]), [["do", applied.tasks[0]!.trigger.update]], "the work waits for that update");
      return applied;
    };
    const endWith = async (s: ReturnType<typeof world>["s"], deps: Partial<ReduceDeps>, n: number, taskId: number, runId: number, end: RunEnd) => {
      s.runs.set(runId, { id: runId, taskId, try: 1, runner: { login: "mira", helper: null }, callId: null, workspaceId: null, claimedAt: at(2), endedAt: at(3), end, gate: [], turns: 0, cost: 0, transcript: null });
      await reduceItem(db, { item: key(n), at: at(3), kind: "run-ended", taskId, runId }, deps);
    };
    const doTasks = (s: ReturnType<typeof world>["s"]) => [...s.tasks.values()].filter((t) => t.kind === "do");

    // A branch that cannot take the merge from AutoCraft: the work is dropped, and the reply says why.
    {
      const applied = fresh(1);
      const { s, deps } = world([applied.row], next);
      const merge = await deps.insertTask!(db, applied.tasks[0]!, at(1));
      s.tasks.get(merge.id)!.state = "running";
      const landing = { why: "fork-workflows" as const, detail: "merging main brings in CI workflow changes (.github/workflows/ci.yml), which GitHub lets no app push to a fork" };
      await endWith(s, deps, 1, merge.id, 50, { end: "outcome", outcome: "nothing-to-do", result: { summary: "Nothing was pushed", landing } });
      assert.deepEqual(s.rows.get(itemId(key(1)))!.requests, [], "the work asked after the update is dropped");
      assert.equal(doTasks(s).length, 0, "it never runs on the unmerged head");
      const reply = s.effects.find((e) => e.kind === "comment");
      assert.ok(reply && "body" in reply && /did not run/.test(reply.body) && /workflow/.test(reply.body), "the reply says what did not run and why");
    }

    // A merge that fails for good drops its own work with a reply; another message's work queued behind it stays.
    {
      const applied = fresh(2);
      const other = { ...applied.row.requests[0]!, instruction: "rename the flag", trigger: { replyTo: { via: "github" as const } }, requestedBy: { login: "ola", at: at(2), via: "github" as const } };
      const { s, deps } = world([{ ...applied.row, requests: [...applied.row.requests, other] }], next);
      deps.retryRule = () => ({ type: "failed-twice", tries: 2, why: "it failed twice" });
      const merge = await deps.insertTask!(db, applied.tasks[0]!, at(1));
      s.tasks.get(merge.id)!.state = "running";
      await endWith(s, deps, 2, merge.id, 60, { end: "outcome", outcome: "failed", why: "the gate refused the merge at lint", result: { summary: "the gate refused the merge at lint" } });
      assert.equal(doTasks(s).length, 0, "nothing runs on the unmerged head");
      assert.deepEqual(s.rows.get(itemId(key(2)))!.requests.map((r) => r.instruction), ["rename the flag"], "only the update's own work is dropped");
      const reply = s.effects.find((e) => e.kind === "comment" && e.key?.startsWith("after-update-dropped"));
      assert.ok(reply && "body" in reply && /dropped/.test(reply.body) && /lint/.test(reply.body), "the reply says it was dropped and why");
    }

    // A pushed merge: the work waits while the mirror shows the old head, and starts on the head that holds the merge.
    {
      const applied = fresh(3);
      const { s, deps } = world([applied.row], next);
      const merge = await deps.insertTask!(db, applied.tasks[0]!, at(1));
      s.tasks.get(merge.id)!.state = "running";
      await endWith(s, deps, 3, merge.id, 70, { end: "outcome", outcome: "pushed", pushedHead: "h2", result: { summary: "Merge main", mergedDefault: "m1" } });
      assert.equal(doTasks(s).length, 0, "nothing starts on the head the mirror still shows");
      assert.equal(s.rows.get(itemId(key(3)))!.requests.length, 1, "the work still waits");
      s.head = "h2";
      await reduceItem(db, { item: key(3), at: at(4), kind: "head-moved", head: "h2", own: true, pusher: null }, deps);
      assert.deepEqual(doTasks(s).map((t) => t.headAtStart), ["h2"], "the work starts on the merged head");
      assert.equal(s.rows.get(itemId(key(3)))!.triesSince, null, "AutoCraft's own push does not reset the tries window: the ends carried from the head before it stay in it");
      await reduceItem(db, { item: key(3), at: at(5), kind: "head-moved", head: "h3", own: false, pusher: "lee" }, deps);
      assert.equal(s.rows.get(itemId(key(3)))!.triesSince, at(5), "someone else's push does");
    }

    // Goal work set after the update (a fix-up) holds, with the reason, when the merge does not reach the branch; a person's next
    // command lifts the hold.
    {
      const applied = applyCommands(rowOf(4), [{ word: "update" }, { word: "fix", parts: null }], by, { question: null, head: "h1", live: { pushing: null, readOnly: [] } });
      assert.equal(applied.row.updateFirst?.key, applied.tasks[0]!.trigger.update, "the fix-up waits for that update");
      const { s, deps } = world([applied.row], next);
      deps.applyCommands = applyCommands;
      const merge = await deps.insertTask!(db, applied.tasks[0]!, at(1));
      s.tasks.get(merge.id)!.state = "running";
      const landing = { why: "push-denied" as const, detail: "the fork allows no edits by maintainers" };
      await endWith(s, deps, 4, merge.id, 80, { end: "outcome", outcome: "nothing-to-do", result: { summary: "Nothing was pushed", landing } });
      const row = s.rows.get(itemId(key(4)))!;
      assert.equal(row.state, "parked", "the fix-up holds instead of running on the unmerged head");
      assert.match(row.updateFirst?.why ?? "", /no edits by maintainers/, "the hold names why");
      assert.equal([...s.tasks.values()].filter((t) => t.kind !== "conflict").length, 0, "nothing else runs");
      assert.ok(s.effects.some((e) => e.kind === "comment" && "body" in e && /on hold/.test(e.body)), "the reply says the work is held");
      await reduceItem(db, { item: key(4), at: at(5), key: "comment:w4", kind: "command", by: { ...by, at: at(5) }, commands: [{ word: "weight", weight: 8 }], text: "high" }, deps);
      const after = s.rows.get(itemId(key(4)))!;
      assert.ok(after.parked === null && !after.updateFirst, "a new command lifts the hold");
    }
  } finally {
    await db.close();
  }
});

test("an approved PR does not merge without the work a person asked for: it asks, and a merge or the work sent again ends the hold", async () => {
  const db = await migratedDb();
  try {
    const by = { login: "mira", at: at(1), via: "github" as const };
    const applied = applyCommands(rowOf(1), [{ word: "merge", fullReview: false }, { word: "update" }, { word: "do", instructions: "rework the parser", form: "push" }], by, { question: null, head: "h1", live: { pushing: null, readOnly: [] } });
    const { s, deps } = world([applied.row], next);
    deps.applyCommands = applyCommands;
    const asked: Ask[] = [];
    const ask0 = deps.ask!;
    deps.ask = async (d, item, a, when) => { asked.push(a); return ask0(d, item, a, when); };
    const merge = await deps.insertTask!(db, applied.tasks[0]!, at(1));
    s.tasks.get(merge.id)!.state = "running";
    s.runs.set(50, { id: 50, taskId: merge.id, try: 1, runner: { login: "mira", helper: null }, callId: null, workspaceId: null, claimedAt: at(2), endedAt: at(3), gate: [], turns: 0, cost: 0, transcript: null,
      end: { end: "outcome", outcome: "nothing-to-do", result: { summary: "Nothing was pushed", landing: { why: "push-denied", detail: "the fork allows no edits by maintainers" } } } });
    await reduceItem(db, { item: key(1), at: at(3), kind: "run-ended", taskId: merge.id, runId: 50 }, deps);

    const held = s.rows.get(itemId(key(1)))!;
    assert.equal(held.state, "asking", "the merge waits for a person");
    assert.ok(asked.length === 1 && /mira asked for did not run/.test(asked[0]!.text) && /rework the parser/.test(asked[0]!.text) && /no edits by maintainers/.test(asked[0]!.text), "the question names the work and why it did not run");
    assert.deepEqual(asked[0]!.inbox, ["mira"], "it goes to the person who asked");

    // A yes sends the work again as it was asked: after an update, and the hold ends.
    const question = { id: 1, item: key(1), kind: asked[0]!.kind, text: asked[0]!.text, recommendation: asked[0]!.recommendation, options: [], cause: asked[0]!.cause, taskId: null, askedAt: at(3), inbox: ["mira"], state: "open" } as Question;
    const again = applyCommands(held, [{ word: "yes" }], { ...by, at: at(4) }, { question, head: "h1", live: { pushing: null, readOnly: [] } });
    assert.deepEqual(again.tasks.map((t) => t.kind), ["conflict"], "the update runs again first");
    assert.ok(again.row.requests.some((r) => r.kind === "do" && r.trigger.afterUpdate === again.tasks[0]!.trigger.update), "the work waits for it");
    assert.ok(!again.row.droppedWork, "the hold ends");

    // A person's merge merges without it: the merge path goes on.
    await reduceItem(db, { item: key(1), at: at(5), key: "comment:m1", kind: "command", by: { ...by, at: at(5) }, commands: [{ word: "merge", fullReview: false }], text: "merge" }, deps);
    const after = s.rows.get(itemId(key(1)))!;
    assert.ok(!after.droppedWork && after.state !== "asking", "the merge no longer waits for the work");
    assert.equal(asked.length, 1, "nothing more is asked");
  } finally {
    await db.close();
  }
});

test("work asked after an update waits on the question the update's conflict asked, and runs once the answer's merge lands", () => {
  const by = { login: "mira", at: at(1), via: "github" as const };
  const applied = applyCommands(rowOf(5), [{ word: "update" }, { word: "do", instructions: "rework it", form: "push" }], by, { question: null, head: "h1", live: { pushing: null, readOnly: [] } });
  const k = applied.tasks[0]!.trigger.update!;
  const row = { ...applied.row, state: "asking" as const };
  const taskOf = (id: number, spec: TaskSpec, end: Partial<Task>): Task => ({
    ...spec, id, state: "done", outcome: null, result: null, pushedHead: null, tries: 1, infraFailures: 0, notBefore: null, sessionId: null, createdAt: at(2), endedAt: at(3), ...end,
  });
  const asker = taskOf(10, applied.tasks[0]!, { outcome: "needs-decision", result: { summary: "main renamed the file this PR changes" } });
  const question: Question = { id: 3, item: key(5), kind: "decision", text: "Keep the rename?", recommendation: [], options: [], cause: { kind: "decision", head: "h1", taskId: 10 }, taskId: 10, askedAt: at(3), inbox: ["mira"], state: "open" };
  assert.equal(afterUpdateOf(row, [asker], [], "h1", null, 10)?.[k]?.state, "running", "an open question of the update holds its work, not drops it");
  assert.equal(afterUpdateOf(row, [asker], [], "h1", null, null)?.[k]?.state, "dropped", "once nobody answers with a merge, the work is dropped");

  const answered = applyCommands(row, [{ word: "answer", instructions: "keep main's rename and apply the change there" }], by, { question, head: "h1", live: { pushing: null, readOnly: [] }, asker });
  const again = [...answered.tasks, ...answered.row.requests].find((t) => t.kind === "conflict")!;
  assert.equal(again.trigger.update, k, "the answer runs the same update again");
  assert.equal(afterUpdateOf(answered.row, [asker], [], "h1", null, null)?.[k]?.state, "running", "queued behind other work, it is running");
  const merged = taskOf(11, again, { outcome: "pushed", headAtStart: "h1", pushedHead: "h2", result: { summary: "merged main", mergedDefault: "m1" } });
  const tasks = [asker, merged];
  const started = { ...answered.row, requests: answered.row.requests.filter((r) => r.kind !== "conflict") };
  assert.equal(afterUpdateOf(started, tasks, ownEdges([], tasks), "h2", null, null)?.[k]?.state, "holds", "the newest run of the update decides: its merge holds");
});

test("a run's end and a review move only what they prove", () => {
  const head = "h3";
  const task = (kind: Task["kind"], trigger: Task["trigger"]): Task => ({
    id: 7, item: key(1), kind, scope: null, pushes: true, instruction: kind === "do" ? "rename it" : null, trigger, requestedBy: null, headAtStart: "h2",
    state: "running", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: null, createdAt: T0, endedAt: null,
  });
  const pushed = { end: "outcome" as const, outcome: "pushed" as const, result: { summary: "done" }, pushedHead: head };
  const ended: ItemEvent = { item: key(1), at: at(1), kind: "run-ended", taskId: 7, runId: 1 };
  const part = { n: 1, title: "Handle the empty list", source: "review" as const, blocking: true, state: "planned" as const };
  const base = rowOf(1, { state: "working", goal: "merge", acceptedHead: "h1", parts: [part] });

  // A person's do from a head the author pushed after the accepted one leaves the author's commits to check 8.
  assert.equal(applyIntent(base, ended, { facts: null, task: task("do", {}), end: pushed, startAccepted: false }).row.acceptedHead, "h1");
  assert.equal(applyIntent(base, ended, { facts: null, task: task("do", {}), end: pushed, startAccepted: true }).row.acceptedHead, head);
  // A fix's push fixes its parts even when its report lists none.
  assert.equal(applyIntent(base, ended, { facts: null, task: task("fix", { parts: [1] }), end: pushed, startAccepted: true }).row.parts[0]?.state, "fixed");

  // Every end with words for the maintainer posts them, named with the model; a do that changed nothing posts its summary.
  const posted = (t: Task, end: RunEnd) => applyIntent(base, ended, { facts: null, task: t, end, startAccepted: true }).effects.filter((e) => e.kind === "comment");
  const replied = (outcome: "pushed" | "needs-decision" | "nothing-to-do", reply?: string): RunEnd =>
    ({ end: "outcome", outcome, result: { summary: "the summary", model: "m1", ...(reply && { reply }) }, ...(outcome === "pushed" && { pushedHead: head }) });
  const [push] = posted(task("do", {}), replied("pushed", "renamed, and a note"));
  assert.deepEqual(push && push.kind === "comment" && [push.body, push.note?.model], ["renamed, and a note", "m1"]);
  assert.equal(posted({ ...task("review", {}), scope: "full", pushes: false }, replied("needs-decision", "the review")).length, 1);
  assert.equal(posted(task("do", {}), replied("nothing-to-do"))[0]?.body, "the summary");
  assert.equal(posted(task("fix", { parts: [1] }), replied("nothing-to-do")).length, 0);

  // A refusal only a person can clear goes with their approval, not with a comment review.
  const refused = rowOf(1, { state: "asking", goal: "merge", mergeRefused: { head: "h1", at: T0, reason: "review required", canClear: false } });
  const review = (state: string): ItemEvent => ({ item: key(1), at: at(1), key: `review:${state}`, kind: "review-submitted", reviewer: "zoe", state });
  assert.equal(applyIntent(refused, review("COMMENTED"), { facts: null }).row.mergeRefused?.reason, "review required");
  assert.equal(applyIntent(refused, review("APPROVED"), { facts: null }).row.mergeRefused, null);
});

test("an approved item's full review plans the findings its recommendation fixes, and a fix of those that cannot go on lists them again", () => {
  const by = { login: "mira", at: T0, via: "github" as const };
  const task = (kind: Task["kind"], scope: Task["scope"], trigger: Task["trigger"]): Task => ({
    id: 7, item: key(1), kind, scope, pushes: kind !== "review", instruction: null, trigger, requestedBy: null, headAtStart: "h1",
    state: "running", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: null, createdAt: T0, endedAt: null,
  });
  const ended: ItemEvent = { item: key(1), at: at(1), kind: "run-ended", taskId: 7, runId: 1 };
  // The review's third finding had no title and was dropped: the others keep the numbers the review gave them.
  const finding = (n: number, title: string, blocking: boolean) => ({ n, title, detail: "", blocking, file: "src/lib.rs", line: n });
  const review: RunEnd = { end: "outcome", outcome: "replied", result: {
    summary: "one regression and two small things",
    findings: [finding(1, "Breaks the empty list", true), finding(2, "Rework the parser", false), finding(4, "Doc comment on the wrong item", false)],
    recommendation: { text: "Fix 1 and 4, then merge.", commands: [{ word: "fix", parts: [1, 4] }, { word: "merge", fullReview: false }] },
  } };
  const states = (row: ItemRow) => row.parts.map((p) => `${p.n}:${p.state}`);
  const approved = rowOf(1, { state: "working", goal: "merge", fullReview: true, started: by, approved: by, acceptedHead: "h1" });
  const reviewed = applyIntent(approved, ended, { facts: null, task: task("review", "full", {}), end: review }).row;
  assert.deepEqual(states(reviewed), ["1:planned", "2:listed", "4:planned"], "the recommended fix is planned with the blocker; the rest is a follow-up");
  const asked = applyIntent({ ...approved, goal: "review", approved: null }, ended, { facts: null, task: task("review", "full", {}), end: review }).row;
  assert.deepEqual(states(asked), ["1:listed", "2:listed", "4:listed"], "goal review asks the recommendation instead");

  const twice = { applyCommands, retryRule: () => ({ type: "failed-twice" as const, tries: 2, why: "it failed" }) };
  const failed: RunEnd = { end: "outcome", outcome: "failed", why: "the gate refused" };
  const cannot: RunEnd = { ...failed, cannot: { rule: "protected-file", detail: ".github/workflows/ci.yml" } };
  const fix = (scope: number[], end: RunEnd) => applyIntent(reviewed, ended, { facts: null, task: task("fix", null, { parts: scope }), end, fns: twice });
  for (const [why, end] of [["failed twice", failed], ["needs a protected file", cannot], ["made no progress twice", { end: "outcome", outcome: "nothing-to-do", result: { summary: "nothing" } }]] as const) {
    const alone = fix([4], end);
    assert.equal(alone.row.parts[2]?.state, "listed", `a recommended part whose fix ${why} is listed again`);
    assert.ok(!alone.asks.length && !alone.failedTwice, `and its fix ${why} asks nobody: the merge goes on`);
  }
  const own = fix([4], { ...failed, own: true });
  assert.equal(own.row.parts[2]?.state, "planned", "AutoCraft's own failure keeps it planned for new code");
  const mixed = fix([1, 4], failed);
  assert.deepEqual(states(mixed.row), ["1:planned", "2:listed", "4:listed"]);
  assert.equal(mixed.failedTwice?.ask.kind, "failed-twice", "a blocker that failed twice still asks");
  assert.equal(fix([1, 4], cannot).asks.length, 0, "a blocker beside it is tried alone first before the protected file is asked about");
});

test("a pre-merge review plans its blocking and in-file findings, and a failed fix-up check sends one more fix before it asks", () => {
  const by = { login: "mira", at: T0, via: "github" as const };
  const task = (scope: Task["scope"], trigger: Task["trigger"] = {}): Task => ({
    id: 9, item: key(1), kind: "review", scope, pushes: false, instruction: null, trigger, requestedBy: null, headAtStart: "h2",
    state: "running", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: null, createdAt: T0, endedAt: null,
  });
  const ended: ItemEvent = { item: key(1), at: at(1), kind: "run-ended", taskId: 9, runId: 1 };
  const states = (row: ItemRow) => row.parts.map((p) => `${p.n}:${p.state}${p.recommended ? ":recommended" : ""}`);
  const approved = rowOf(1, { state: "working", goal: "merge", started: by, approved: by, acceptedHead: "h2" });

  // Blocking: planned; small and in a file the PR changes: planned as recommended (one fix-up before the merge); elsewhere: listed.
  const pre: RunEnd = { end: "outcome", outcome: "replied", result: { summary: "s", findings: [
    { n: 1, title: "Drops the last row", detail: "", blocking: true, class: "regression", file: "src/table.rs", line: 3 },
    { n: 2, title: "Unclear name", detail: "", blocking: false, file: "src/table.rs", line: 9, inPr: true },
    { n: 3, title: "Old helper elsewhere", detail: "", blocking: false, file: "src/other.rs", line: 1 },
  ] } };
  const reviewed = applyIntent(approved, ended, { facts: null, task: task("pre-merge"), end: pre }).row;
  assert.deepEqual(states(reviewed), ["1:planned", "2:planned:recommended", "3:listed"]);

  // The fix-up made them; its check found part 1 not made: planned again, once, for one more fix.
  const made = { ...reviewed, parts: reviewed.parts.map((p) => (p.n !== 3 ? { ...p, state: "fixed" as const } : p)) };
  const check = task("fix-check", { fixTask: 12, parts: [1, 2] });
  const failing = (part: number): RunEnd => ({ end: "outcome", outcome: "replied", result: { summary: "s", findings: [{ n: 4, title: "Still drops the row", detail: "", blocking: true, file: "src/table.rs", line: 3, part }] } });
  const once = applyIntent(made, ended, { facts: null, task: check, end: failing(1) });
  assert.deepEqual(states(once.row), ["1:planned", "2:fixed:recommended", "3:listed"]);
  assert.ok(!once.failedTwice && !once.asks.length, "a first failure sends one more fix and asks nobody");
  // A clean check changes nothing.
  assert.deepEqual(states(applyIntent(made, ended, { facts: null, task: check, end: { end: "outcome", outcome: "replied", result: { summary: "fine" } } }).row), states(made));
  // A defect of the fix-up's own diff that names no part becomes a new blocking part, planned.
  const loose: RunEnd = { end: "outcome", outcome: "replied", result: { summary: "s", findings: [{ n: 4, title: "Breaks the build", detail: "", blocking: true, file: "src/table.rs", line: 5 }] } };
  assert.deepEqual(states(applyIntent(made, ended, { facts: null, task: check, end: loose }).row), ["1:fixed", "2:fixed:recommended", "3:listed", "4:planned"]);

  // The second failure of the same part: a blocking part asks failed-twice about the fix; a recommended one is listed again.
  const again = { ...once.row, parts: once.row.parts.map((p) => (p.n === 1 ? { ...p, state: "fixed" as const } : p)) };
  const twice = applyIntent(again, ended, { facts: null, task: check, end: failing(1) });
  assert.equal(twice.failedTwice?.ask.kind, "failed-twice");
  assert.equal(twice.failedTwice?.ask.cause.kind === "failed-twice" && twice.failedTwice.ask.cause.task, "fix");
  const smallTwice = { ...made, parts: made.parts.map((p) => (p.n === 2 ? { ...p, checkFailed: 1 } : p)) };
  const listed = applyIntent(smallTwice, ended, { facts: null, task: check, end: failing(2) });
  assert.deepEqual(states(listed.row), ["1:fixed", "2:listed", "3:listed"]);
  assert.ok(!listed.failedTwice, "a recommended part that fails twice goes to the follow-ups, and the merge goes on");

  // A finding that restates a targeted part in its own words, with no `part`, still plans that part again, and what the check found
  // missing stays with the part.
  const restated: RunEnd = { end: "outcome", outcome: "replied", result: { summary: "s", findings: [{ title: "Drops the last row", detail: "the row is still dropped", blocking: true, file: "src/table.rs", line: 3 }] } };
  const replanned = applyIntent(made, ended, { facts: null, task: check, end: restated }).row;
  assert.deepEqual([replanned.parts[0]?.state, replanned.parts.length, replanned.parts[0]?.checkFailed], ["planned", made.parts.length, 1]);
  assert.match(replanned.parts[0]?.notMade ?? "", /still dropped/);
  // A non-blocking finding that names a part is kept as well (a recommended part not made does not block).
  const soft: RunEnd = { end: "outcome", outcome: "replied", result: { summary: "s", findings: [{ title: "Unclear name", detail: "", blocking: false, file: "src/table.rs", line: 9, part: 2 }] } };
  assert.equal(applyIntent(made, ended, { facts: null, task: check, end: soft }).row.parts[1]?.state, "planned");

  // A chain of check findings that name no part is bounded: the part the first one added is checked once it is made, and a finding
  // of that check stops the fix as a part found not made twice does.
  const first = applyIntent(made, ended, { facts: null, task: check, end: loose });
  assert.ok(!first.failedTwice);
  const madeAgain = { ...first.row, parts: first.row.parts.map((p) => (p.n === 4 ? { ...p, state: "fixed" as const } : p)) };
  const next: RunEnd = { end: "outcome", outcome: "replied", result: { summary: "s", findings: [{ title: "Breaks the tests", detail: "", blocking: true, file: "src/table.rs", line: 6 }] } };
  assert.equal(applyIntent(madeAgain, ended, { facts: null, task: task("fix-check", { fixTask: 13, parts: [4] }), end: next }).failedTwice?.ask.kind, "failed-twice");

  // A retry that answers "already made" with no push for a part its check found not made is no cover: the part stays planned.
  const claim: RunEnd = { end: "outcome", outcome: "nothing-to-do", result: { summary: "made", fixedParts: [1] } };
  const retry = applyIntent(once.row, ended, { facts: null, task: { ...task(null, { parts: [1] }), kind: "fix", pushes: true }, end: claim });
  assert.equal(retry.row.parts[0]?.state, "planned");
  assert.equal(retry.failedTwice?.ask.kind, "failed-twice");
});

test("a fix-up and a review and implement sent before the review carry on from its end without asking, and never approve the merge", () => {
  const by = { login: "mira", at: T0, via: "github" as const };
  const ended: ItemEvent = { item: key(1), at: at(1), kind: "run-ended", taskId: 7, runId: 1 };
  const reviewTask = (scope: Task["scope"]): Task => ({
    id: 7, item: key(1), kind: "review", scope, pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: "h1",
    state: "running", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: null, createdAt: T0, endedAt: null,
  });
  const live = { pushing: null, readOnly: [] };

  // A fix-up on a PR nobody started: the full review's findings are planned for fixing, apart from code that belongs upstream.
  const pr = applyCommands(rowOf(1), [{ word: "fix", parts: null }], by, { question: null, head: "h1", live }).row;
  assert.deepEqual([pr.goal, pr.approved], ["review", null]);
  const finding = (n: number, title: string, upstream?: string) => ({ n, title, detail: "", blocking: false, file: "src/lib.rs", line: n, ...(upstream && { placement: { upstream, issueIn: "upstream" as const } }) });
  const review: RunEnd = { end: "outcome", outcome: "replied", result: {
    summary: "two small things", findings: [finding(1, "Rename the helper"), finding(2, "Move the parser upstream", "lib"), finding(3, "Doc comment")],
    recommendation: { text: "Merge.", commands: [{ word: "merge", fullReview: false }] },
  } };
  const fixed = applyIntent({ ...pr, state: "working" }, ended, { facts: null, task: reviewTask("full"), end: review }).row;
  assert.deepEqual(fixed.parts.filter((p) => p.state === "planned").map((p) => p.n), [1, 3]);
  assert.ok(fixed.parts.every((p) => !p.recommended), "the fixes are the person's: a failure asks them");
  assert.deepEqual([fixed.goal, fixed.approved, fixed.afterReview], ["review", null, null]);
  // With a merge approval only what blocks or what the recommendation fixes is planned; the rest are follow-ups.
  const merging = applyCommands(rowOf(1), [{ word: "fix", parts: null }, { word: "merge", fullReview: false }], by, { question: null, head: "h1", live }).row;
  const recFix: RunEnd = { ...review, result: { ...review.result!, recommendation: { text: "Fix 1, then merge.", commands: [{ word: "fix", parts: [1] }, { word: "merge", fullReview: false }] } } };
  const approvedFix = applyIntent({ ...merging, state: "working" }, ended, { facts: null, task: reviewTask("full"), end: recFix }).row;
  assert.deepEqual(approvedFix.parts.filter((p) => p.state === "planned").map((p) => p.n), [1]);
  const plain = applyCommands(rowOf(1), [{ word: "review" }], by, { question: null, head: "h1", live }).row;
  assert.ok(applyIntent({ ...plain, state: "working" }, ended, { facts: null, task: reviewTask("full"), end: review }).row.parts.every((p) => p.state === "listed"), "a review alone plans nothing");

  // Review and implement on an issue: the issue review runs first; its recommendation to implement starts the implementation.
  const issue = applyCommands(rowOf(1, { kind: "issue" }), [{ word: "implement", thenMerge: false, reviewFirst: true }], by, { question: null, head: null, live }).row;
  assert.equal(issue.goal, "review");
  const issueReview = (commands: Command[]): RunEnd => ({ end: "outcome", outcome: "replied", result: { summary: "reviewed", recommendation: { text: "Implement it.", commands } } });
  const after = (commands: Command[]) => applyIntent({ ...issue, state: "working" }, ended, { facts: null, task: reviewTask("issue"), end: issueReview(commands) }).row;
  assert.equal(after([{ word: "implement", thenMerge: false }]).goal, "implement");
  assert.equal(after([{ word: "close", reason: { as: "not-planned" } }]).goal, "review", "any other recommendation comes back to the person");
  assert.equal(after([{ word: "implement", thenMerge: false }, { word: "close", reason: { as: "completed" } }]).goal, "implement", "a close beside the implementation does not stop it");
});

test("a yes on an issue review that recommends implementing starts the implementation and does not close the issue", () => {
  const by = { login: "mira", at: T0, via: "github" as const };
  const live = { pushing: null, readOnly: [] };
  const row = rowOf(1, { kind: "issue", state: "asking", goal: "review", started: by });
  // The shape a review stored before its recommendation was read as one decision: the implementation, then a close.
  const question: Question = {
    id: 4, item: key(1), kind: "recommendation", text: "Implement a smaller fix.", options: [], cause: { kind: "recommendation", head: null, taskId: 7 }, taskId: 7,
    recommendation: [{ word: "implement", thenMerge: false, instructions: "(1) read the lease, (2) store the cut" }, { word: "close", reason: { as: "completed" } }],
    askedAt: T0, inbox: ["mira"], state: "open",
  };
  const yes = applyCommands(row, [{ word: "yes" }], { ...by, at: at(2) }, { question, head: null, live });
  assert.equal(yes.row.goal, "implement");
  assert.ok(!yes.effects.some((e) => e.kind === "close"), "the issue stays open for the pull request");
  assert.notEqual(yes.cancel, "all", "nothing started is cancelled");
  assert.match(yes.line, /Implementation started/);
  assert.doesNotMatch(yes.line, /Closing/);
});

test("a push do that answers a review's recommendation records the question and the open parts it names", () => {
  const by = { login: "mira", at: at(2), via: "github" as const };
  const live = { pushing: null, readOnly: [] };
  const parts: ItemRow["parts"] = [
    { n: 1, title: "Misnamed flag", source: "review", blocking: false, state: "listed" },
    { n: 2, title: "Old helper", source: "review", blocking: false, state: "fixed" },
    { n: 3, title: "Drops the last row", source: "review", blocking: true, state: "listed" },
    { n: 4, title: "No test", source: "review", blocking: false, state: "planned" },
  ];
  const r = rowOf(1, { state: "asking", goal: "review", started: { ...by, at: T0 }, acceptedHead: "h1", parts });
  const question = (recommendation: Command[], proposal = false): Question => ({
    id: 6, item: key(1), kind: "recommendation", text: "Fix them, then merge.", options: [], recommendation, askedAt: T0, inbox: ["mira"], state: "open", taskId: 5,
    cause: { kind: "recommendation", head: "h1", taskId: 5, ...(proposal && { proposal: { from: "lee" } }) },
  });
  const answer = (commands: Command[], q: Question) => applyCommands(r, commands, by, { question: q, head: "h1", live }).tasks.find((t) => t.kind === "do")?.trigger;
  const named = question([{ word: "fix", parts: [1, 2, 3] }, { word: "merge", fullReview: false }]);
  const doIt: Command[] = [{ word: "do", instructions: "rename it and keep the row", form: "push" }];
  assert.deepEqual([answer(doIt, named)?.questionId, answer(doIt, named)?.parts], [6, [1, 3]], "the part fixed already is left out");
  const words = answer([{ word: "answer", instructions: "rename it and keep the row" }], named);
  assert.deepEqual([words?.questionId, words?.parts], [6, [1, 3]], "free words that become a do record the same");
  const fixUp = answer(doIt, question([{ word: "fix", parts: null }]));
  assert.deepEqual(fixUp?.parts, [1, 3, 4], "a fix-up's recommendation names every listed and planned part");
  // An answer that runs a fix of its own, or a proposal of a person's own words, records none.
  const withFix = answer([...doIt, { word: "fix", parts: [3] }], named);
  assert.deepEqual([withFix?.questionId, withFix?.parts], [undefined, undefined]);
  const proposal = answer(doIt, question([{ word: "fix", parts: [1] }], true));
  assert.deepEqual([proposal?.questionId, proposal?.parts], [undefined, undefined]);
});

test("a fix-up or a review and implement on an item whose review has ended acts on it at once, with no new review", () => {
  const mira = { login: "mira", at: T0, via: "github" as const };
  const by = { ...mira, at: at(5) };
  const live = { pushing: null, readOnly: [] };
  const ended = (recommendation: Recommendation | null = null) => ({ question: null, head: "h1", live, reviewed: { ended: true, recommendation } });

  // The full review since the start left nothing open: no review is promised and nothing waits on one.
  const pr = rowOf(1, { state: "asking", goal: "review", started: mira, acceptedHead: "h1" });
  const fixUp = applyCommands(pr, [{ word: "fix", parts: null }], by, ended());
  assert.deepEqual([fixUp.row.goal, fixUp.row.afterReview, fixUp.row.approved], ["review", null, null]);
  assert.notEqual(fixUp.line, applyCommands(pr, [{ word: "fix", parts: null }], by, { question: null, head: "h1", live }).line);

  // An ended issue review's recommendation decides at once.
  const issue = rowOf(2, { kind: "issue", state: "asking", goal: "review", started: mira });
  const reviewFirst: Command[] = [{ word: "implement", thenMerge: false, reviewFirst: true }];
  const implement = applyCommands(issue, reviewFirst, by, ended({ text: "Implement it.", commands: [{ word: "implement", thenMerge: false, instructions: "store it per document" }] })).row;
  assert.deepEqual([implement.goal, implement.afterReview], ["implement", null]);
  assert.ok(implement.parts.some((p) => p.source === "person" && p.state === "planned"), "the recommendation's instructions go with it");
  const other = applyCommands(issue, reviewFirst, by, ended({ text: "Ask the reporter.", commands: [{ word: "ask-author" }] })).row;
  assert.deepEqual([other.goal, other.afterReview], ["review", null], "any other recommendation comes back to the person");
});

test("a hold sent as a command answers once the hold is stored, before the work its commit started ends", async () => {
  const db = await connectDb(":memory:");
  try {
    const runs = new Map<number, TaskRun>();
    const by = { login: "mira", at: T0, via: "github" as const };
    // Each stop queues after-commit work that waits until the test lets it go, as the re-checks of a freed workspace may.
    const gates: (() => void)[] = [];
    const started: number[][] = [];
    const finished: number[][] = [];
    const deps: Partial<ReduceDeps> = {
      ...realDeps({ optedIn: true, runs }),
      stopTasks: async (d, ids) => {
        const gate = new Promise<void>((r) => gates.push(r));
        d.afterCommit(async () => {
          started.push([...ids]);
          await gate;
          finished.push([...ids]);
        });
      },
    };
    const hold = (n: number, o?: { afterCommit: "background" }) =>
      reduceItem(db, { item: key(n), at: at(1), key: `comment:h${n}`, kind: "command", by: { ...by, at: at(1) }, commands: [{ word: "hold" }], text: "hold" }, deps, o);
    for (const n of [1, 2]) await reduceItem(db, { item: key(n), at: T0, key: `comment:r${n}`, kind: "command", by, commands: [{ word: "review" }], text: "review" }, deps);
    const live = async (n: number) => (await tasksOf(db, key(n))).filter((t) => t.state === "queued" || t.state === "running");
    const [review] = await live(1);
    assert.ok(review, "the review is queued");

    const turn = () => new Promise((r) => setImmediate(r));
    let held: Awaited<ReturnType<typeof hold>> | undefined;
    void hold(1, { afterCommit: "background" }).then((r) => (held = r));
    while (started.length < 1) await turn();
    await turn();
    assert.equal(held?.after, "parked", "the step answered while its after-commit work waits");
    assert.equal((await loadItemRow(db, key(1)))?.parked?.kind, "hold", "the hold is stored");
    assert.deepEqual(await live(1), [], "and its task cancelled");
    assert.deepEqual(finished, [], "while the work its commit started still runs");
    gates.shift()!();
    await db.settled();
    assert.deepEqual(finished, [[review.id]]);

    // Without the option the step waits for that work.
    let answered = false;
    const awaited = hold(2).then(() => (answered = true));
    while (started.length < 2) await turn();
    await turn();
    assert.equal(answered, false, "an awaited step answers only after its after-commit work");
    gates.shift()!();
    await awaited;
    assert.equal(finished.length, 2);
  } finally {
    await db.close();
  }
});

test("a hold of a queued PR wakes the merge pass, which takes it out of its car; a step that keeps it queued or lands it does not", async () => {
  const db = await testDb();
  try {
    const mira = { login: "mira", at: T0, via: "github" as const };
    const queuedRow = (n: number) => rowOf(n, { state: "waiting", goal: "merge", approved: mira, started: mira, acceptedHead: "h1", wait: runnerWait("mira"), mergeQueued: { head: "h1", at: T0 } });
    const { s, deps } = world([queuedRow(1), queuedRow(2)], (f) => (f.row.parked ? { type: "done", state: "parked", why: "held" } : { type: "merge", head: "h1", hold: runnerWait("mira"), why: "every merge rule holds" }));
    deps.applyCommands = (row, commands, by) => {
      const hold = commands.some((c) => c.word === "hold");
      return { row: hold ? { ...row, parked: { kind: "hold", by: by.login, at: at(1) } } : row, tasks: [], effects: [], cancel: [], queuedBehind: null, line: hold ? "held" : "nothing" };
    };
    // The landed PR had no conflict resolutions and no car fixes.
    deps.resolutionBranches = async () => [];
    deps.carFixesEnded = async () => [];
    const leaves = () => s.effects.filter((e) => e.kind === "leave-merge");

    await reduceItem(db, { item: key(1), at: at(1), key: "comment:h1", kind: "command", by: { login: "mira", at: at(1), via: "github" }, commands: [{ word: "hold" }], text: "hold" }, deps);
    assert.equal(s.rows.get(itemId(key(1)))!.mergeQueued, null, "the held PR left the queue");
    assert.deepEqual(leaves().map((e) => [itemId(e.item), e.kind === "leave-merge" ? e.head : null]), [[itemId(key(1)), "h1"]], "its leave wakes the pass, naming the head it was queued at");

    await recheckItem(db, key(2), at(2), "recheck", { deps });
    await reduceItem(db, { item: key(2), at: at(3), kind: "merge-event", event: { kind: "merged", item: key(2), head: "h1", sha: "m1", by: null } }, deps);
    assert.equal(s.rows.get(itemId(key(2)))!.mergeQueued, null, "the landed PR left the queue");
    assert.equal(leaves().length, 1, "neither a PR that stays queued nor one the train landed wakes the pass again");
  } finally {
    await db.close();
  }
});

test("a merge pause keeps a queued PR's car: no leave-merge, a mark at its queued head, cleared when it is queued again or held", async () => {
  const db = await testDb();
  try {
    const mira = { login: "mira", at: T0, via: "github" as const };
    const row = rowOf(1, { state: "waiting", goal: "merge", approved: mira, started: mira, acceptedHead: "h1", wait: runnerWait("mira"), mergeQueued: { head: "h1", at: T0 } });
    const pausedWait = { kind: "paused", ref: `switch:${REPO}`, since: T0, detail: { by: "switch", step: "merge" } } as Wait;
    let mode: "paused" | "merge" = "paused";
    const { s, deps } = world([row], (f) => (f.row.parked ? { type: "done", state: "parked", why: "held" }
      : mode === "paused" ? { type: "wait", wait: pausedWait, effects: [], why: "merging is paused" }
      : { type: "merge", head: "h1", hold: runnerWait("mira"), why: "every merge rule holds" }));
    deps.applyCommands = (r, commands, by) => {
      const hold = commands.some((c) => c.word === "hold");
      return { row: hold ? { ...r, parked: { kind: "hold", by: by.login, at: at(5) } } : r, tasks: [], effects: [], cancel: [], queuedBehind: null, line: hold ? "held" : "nothing" };
    };
    const stored = () => s.rows.get(itemId(key(1)))!;
    const effects = (kind: Effect["kind"]) => s.effects.filter((e) => e.kind === kind);

    await recheckItem(db, key(1), at(1), "recheck", { deps });
    assert.equal(stored().mergeQueued, null, "the paused PR is out of the queue");
    assert.deepEqual(stored().mergePaused, { head: "h1", at: T0 }, "marked paused at the head it was queued at");
    assert.equal(effects("leave-merge").length, 0, "the pause does not wake the pass to take it out of its car");

    mode = "merge";
    await recheckItem(db, key(1), at(2), "recheck", { deps });
    assert.equal(stored().mergeQueued?.head, "h1", "queued again once the pause lifts");
    assert.equal(stored().mergePaused ?? null, null, "and the mark is gone");
    assert.equal(effects("request-merge").length, 1, "the pass is woken for it");

    mode = "paused";
    await recheckItem(db, key(1), at(3), "recheck", { deps });
    assert.deepEqual(stored().mergePaused?.head, "h1");
    await reduceItem(db, { item: key(1), at: at(5), key: "comment:h1", kind: "command", by: { login: "mira", at: at(5), via: "github" }, commands: [{ word: "hold" }], text: "hold" }, deps);
    assert.equal(stored().mergePaused ?? null, null, "a hold clears the mark");
    assert.deepEqual(effects("leave-merge").map((e) => e.kind === "leave-merge" ? e.head : null), ["h1"], "and wakes the pass once to take the PR out of its car");
  } finally {
    await db.close();
  }
});

test("a merge car's CI fix that cannot go on ends failed and asks nobody: the car goes on with no fix", () => {
  const trigger: Task["trigger"] = { failingChecks: ["docs"], carFix: { car: 3, tip: "t1", base: "b1" } };
  const task: Task = {
    id: 7, item: key(1), kind: "ci-fix", scope: null, pushes: true, instruction: null, trigger, requestedBy: null, headAtStart: "h1",
    state: "running", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: null, createdAt: T0, endedAt: null,
  };
  const ended: ItemEvent = { item: key(1), at: at(1), kind: "run-ended", taskId: 7, runId: 1 };
  const row = rowOf(1, { state: "working", goal: "merge", acceptedHead: "h1" });
  const block = { rule: "protected-file" as const, detail: ".github/workflows/ci.yml" };
  const refused: RunEnd = { end: "outcome", outcome: "failed", why: "the gate refused", cannot: block };
  const fromRetry = { applyCommands, retryRule: () => ({ type: "cannot" as const, block }) };
  for (const it of [
    applyIntent(row, ended, { facts: null, task, end: refused }),
    applyIntent(row, ended, { facts: null, task, end: { end: "outcome", outcome: "failed", why: "lint" }, fns: fromRetry }),
  ]) {
    assert.equal(it.asks.length, 0, "nobody is asked");
    assert.ok(it.moves.some((m) => m.id === 7 && m.patch.state === "done" && m.patch.outcome === "failed"), "the fix ends failed");
  }
});

test("Try again on a failed-twice review of an issue started with review, implement and merge reruns the review with its goal, approval and weight", () => {
  const by = { login: "mira", at: T0, via: "github" as const };
  const started = applyCommands(rowOf(9, { kind: "issue" }), [{ word: "implement", reviewFirst: true, thenMerge: true }], by, { question: null, head: null, live: { pushing: null, readOnly: [] } }).row;
  const row = { ...started, state: "asking" as const, weight: 8 };
  const ready = { first: "mira", ready: true };
  const issueFacts = (r: ItemRow, question: Question | null): IssueFacts => ({
    kind: "issue", item: key(9), row: r, now: at(5), question, live: { pushing: null, readOnly: [] }, tries: {},
    runner: { review: ready, implement: ready, plan: ready }, ownRunners: {}, repins: {}, pods: { workspace: true, build: true }, paused: {}, infra: {},
    github: { state: "open", author: "lee", authorActiveAt: null, defaultBranch: "main", defaultHead: "fff0000" },
    reviewDone: false, reviewEnded: false, review: null, investigates: false, implementationPr: null, plan: null, closeRefused: null,
  });
  const asked = failedTwiceAsk({ kind: "review", scope: "issue", instruction: null, trigger: {}, headAtStart: "fff0000" }, 7);
  const q: Question = { ...asked, options: asked.options ?? [], id: 30, item: key(9), taskId: 7, askedAt: T0, inbox: ["mira"], state: "open" };
  const tryAgain = q.options[0]!;
  const answer: ItemEvent = { item: key(9), at: at(5), kind: "answer", by: { ...by, at: at(5) }, questionId: 30, text: tryAgain.label, commands: tryAgain.commands };
  const out = applyIntent(row, answer, { facts: issueFacts(row, q) });
  assert.ok(!out.refused, "the answer is taken");
  assert.deepEqual([out.row.goal, out.row.afterReview, out.row.approved?.login, out.row.weight], [row.goal, row.afterReview, row.approved?.login, row.weight]);
  assert.equal(out.row.triesSince, at(5), "the answer resets the tries");
  const n = next(issueFacts(out.row, null));
  assert.ok(n.type === "start-task" && n.task.kind === "review" && n.task.scope === "issue", `the review runs again: ${JSON.stringify(n)}`);
});

test("Try again on a failed-twice do or plan task carries the instruction it reruns with, and a task with none carries a yes", () => {
  const base = { scope: "push" as const, trigger: {}, headAtStart: "fff0000" };
  const doAsk = failedTwiceAsk({ ...base, kind: "do", instruction: "rename foo to bar" }, 7);
  assert.deepEqual(doAsk.options?.[0]?.commands, doAsk.recommendation, "a do's Try again is its own command");
  assert.ok(doAsk.recommendation.some((c) => c.word === "do" && c.instructions === "rename foo to bar"));
  const planAsk = failedTwiceAsk({ ...base, kind: "plan", instruction: "split it in two" }, 8);
  assert.deepEqual(planAsk.options?.[0]?.commands, planAsk.recommendation, "a plan's Try again is its own command");
  assert.deepEqual(failedTwiceAsk({ ...base, kind: "review", instruction: null }, 9).options?.[0]?.commands, [{ word: "yes" }]);
});

test("instructions sent while the implementation runs hold its PR's merge until a fix makes them, and a fix that cannot asks", () => {
  const mira = { login: "mira", at: T0, via: "github" as const };
  const ola = { login: "ola", at: at(5), via: "discord" as const };
  const ready = { first: "mira", ready: true };
  const late = "Keep the alpha channel";
  const implement: Task = {
    id: 5790, item: key(9), kind: "implement", scope: null, pushes: true, instruction: null, trigger: { plan: 3 }, requestedBy: null, headAtStart: "fff0000",
    state: "running", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: null, createdAt: T0, endedAt: null,
  };
  const live = { pushing: { task: implement, claimed: true }, readOnly: [] };
  const issueFacts = (r: ItemRow, o: Partial<IssueFacts> = {}): IssueFacts => ({
    kind: "issue", item: key(9), row: r, now: at(5), question: null, live, tries: {},
    runner: { review: ready, implement: ready, plan: ready }, ownRunners: {}, repins: {}, pods: { workspace: true, build: true }, paused: {}, infra: {},
    github: { state: "open", author: "lee", authorActiveAt: null, defaultBranch: "main", defaultHead: "fff0000" },
    reviewDone: false, reviewEnded: false, review: null, investigates: false, implementationPr: null, plan: null, closeRefused: null, ...o,
  });

  // 1. The issue is approved for merge with instructions the running implementation was given (part 1); more come while it runs.
  const issue = rowOf(9, { kind: "issue", state: "working", goal: "merge", started: mira, approved: mira,
    parts: [{ n: 1, title: "Export at 2x scale", source: "person", blocking: false, state: "planned" }] });
  const sent: ItemEvent = { item: key(9), at: at(5), kind: "command", by: ola, commands: [{ word: "implement", thenMerge: true, instructions: late }], text: `implement and merge: ${late}` };
  const told = applyIntent(issue, sent, { facts: issueFacts(issue) });
  const part = told.row.parts.find((p) => p.title === late);
  assert.equal(part?.state, "planned");
  assert.match(told.line ?? "", /pull request/);
  assert.doesNotMatch(told.line ?? "", /part of the implementation/, "the reply does not promise the running implementation makes them");

  // 2. The run pushes and opens #10: the part it was given is fixed, the one it never saw is handed to the PR.
  const ended: ItemEvent = { item: key(9), at: at(30), kind: "run-ended", taskId: implement.id, runId: 1 };
  const pushed: RunEnd = { end: "outcome", outcome: "pushed", pushedHead: "abc0001", result: { summary: "Add PNG export", ...implementedParts(10, [1], [part!.n]) } };
  const after = applyIntent({ ...told.row }, ended, { facts: null, task: implement, end: pushed }).row;
  assert.equal(after.prNumber, 10);
  assert.equal(after.parts.find((p) => p.n === 1)?.state, "fixed");
  assert.deepEqual([after.parts.find((p) => p.n === part!.n)?.state, after.parts.find((p) => p.n === part!.n)?.handedTo], ["planned", 10]);

  // 3. The PR takes the issue's intent and the handed instructions in one event: with its full review done it fixes them, not merges.
  const handover: ItemEvent = { item: key(10), at: at(30), kind: "command", by: mira, commands: [{ word: "merge", fullReview: true }], text: "The implementation of org/app#9 takes its intent", handed: [late] };
  const pr = applyIntent(rowOf(10, { acceptedHead: "abc0001" }), handover, { facts: null }).row;
  const prPart = pr.parts.find((p) => p.title === late);
  assert.deepEqual([pr.goal, prPart?.state, prPart?.source], ["merge", "planned", "person"]);
  const prFacts = (r: ItemRow): PrFacts => ({
    kind: "pr", item: key(10), row: r, now: at(40), question: null, live: { pushing: null, readOnly: [] }, tries: {},
    runner: { review: ready, fix: ready, "ci-fix": ready, conflict: ready, implement: ready }, ownRunners: {}, repins: {}, pods: { workspace: true, build: true }, paused: {}, infra: {},
    github: { state: "open", draft: false, head: "abc0001", base: "main", defaultBranch: "main", defaultHead: null, author: "autocraft", authorActiveAt: null, fork: false, maintainerCanModify: true },
    landing: { to: "branch", why: null, resolution: null }, redMain: null,
    ci: { head: "abc0001", state: "green", total: 4, running: 0, failing: [], failingChecks: [], failingRunIds: [], transient: false, rerunsAtHead: 0, noNewFailures: true, forkRunsAwaiting: false, forkApprovalRefused: null, touchesWorkflows: false },
    review: { headAccepted: true, fullCovered: true, finalCovered: true, reviewDone: true, lastReviewTaskId: 40, recommendation: null, recommendationTaskId: null },
    merge: { batch: null, place: null, mergeable: "mergeable", inFlight: null, refused: null, approverCanWrite: true, humanRule: null, ejected: null },
  });
  const fixing = next(prFacts(pr));
  assert.ok(fixing.type === "start-task" && fixing.task.kind === "fix", `a fix starts first: ${JSON.stringify(fixing)}`);
  assert.deepEqual(fixing.task.trigger.parts, [prPart!.n]);
  const withoutPart = next(prFacts({ ...pr, parts: [] }));
  assert.equal(withoutPart.type, "merge", "the same PR without the part goes to the merge");

  // 4. The fix pushes: the part is fixed and the PR goes on to the merge.
  const fix: Task = { ...implement, id: 5800, item: key(10), kind: "fix", trigger: { parts: [prPart!.n] }, headAtStart: "abc0001" };
  const fixEnded: ItemEvent = { item: key(10), at: at(50), kind: "run-ended", taskId: fix.id, runId: 2 };
  const fixed = applyIntent(pr, fixEnded, { facts: null, task: fix, end: { end: "outcome", outcome: "pushed", pushedHead: "abc0002", result: { summary: "Keep alpha" } }, startAccepted: true }).row;
  assert.equal(fixed.parts.find((p) => p.n === prPart!.n)?.state, "fixed");
  const merging = next({ ...prFacts(fixed), github: { ...prFacts(fixed).github, head: "abc0002" }, ci: { ...prFacts(fixed).ci, head: "abc0002" } });
  assert.equal(merging.type, "merge", `nothing is left to fix: ${JSON.stringify(merging)}`);

  // 5. A fix that cannot make them asks, and the PR does not merge.
  const cannot: RunEnd = { end: "outcome", outcome: "failed", why: "the gate refused", cannot: { rule: "protected-file", detail: ".github/workflows/ci.yml" } };
  const stopped = applyIntent(pr, fixEnded, { facts: null, task: fix, end: cannot });
  assert.deepEqual(stopped.asks.map((a) => a.kind), ["cannot"], "a person is asked");
  assert.equal(stopped.row.parts.find((p) => p.n === prPart!.n)?.state, "planned", "the part stays planned");
  assert.notEqual(next(prFacts(stopped.row)).type, "merge");

  // An open implementation PR takes the instructions directly: the issue's part is handed to it and the reply names it.
  const open = applyCommands(issue, [{ word: "implement", thenMerge: true, instructions: late }], ola, { question: null, head: null, live: { pushing: null, readOnly: [] }, implementationPr: 10 });
  assert.equal(open.row.parts.find((p) => p.title === late)?.handedTo, 10);
  assert.match(open.line, /#10/);
});

// ---- re-checks woken by their wait's own key -----------------------------------------------------------------------------

test("a re-check whose wait holds reads only what its key names: no prefetch, no facts, no next(), no write", async () => {
  const db = await testDb();
  try {
    const prRef = itemId(key(2)) as `${string}#${number}`;
    const implementationWait: Wait = { kind: "item", ref: prRef, since: T0, detail: { item: key(2), why: "implementation-pr" } };
    const { s, deps } = world([rowOf(1, { kind: "issue", state: "waiting", goal: "merge", prNumber: 2, wait: implementationWait })], decide);
    let mirror = "OPEN";
    const read: string[] = [];
    let prefetches = 0;
    const woke = { ...deps,
      readWaitState: async (_db: unknown, item: ItemKey, on: RecheckKey) => { read.push(`${itemId(item)} ${on.kind} ${on.ref}`); return { kind: "item" as const, state: mirror }; },
      prefetchSensitive: async () => { prefetches++; },
      prefetchReads: async () => { prefetches++; return new Map(); },
    };
    const moved = (min: number): RecheckEvent => ({ kind: "item-moved", other: key(2), state: "working", at: at(min), keys: [{ kind: "item", ref: prRef }] });

    const [held] = await reduce(db, moved(1), { deps: woke });
    assert.deepEqual(read, [`${itemId(key(1))} item ${prRef}`], "the state of what the key names is read");
    assert.deepEqual([s.factsLoads, s.nextCalls.length, prefetches], [0, 0, 0], "no facts, no next(), no prefetch");
    assert.deepEqual([held!.changed, held!.after, held!.line], [false, "waiting", null]);
    assert.ok(held!.next.type === "wait" && held!.next.wait.ref === prRef, "the answer is the row's own wait");
    assert.deepEqual([s.rows.get(itemId(key(1)))!.version, s.lines.length], [0, 0], "nothing is written");

    // Once the PR has merged in the mirror the woken step runs in full, and the row moves.
    mirror = "MERGED";
    await reduce(db, moved(2), { deps: woke });
    assert.ok(s.factsLoads > 0, "an ended wait loads the facts");
    const loads = s.factsLoads;
    assert.notDeepEqual(s.rows.get(itemId(key(1)))!.wait, implementationWait, "the row leaves the wait");

    // The sweep carries no key: it takes the full step even while the wait holds.
    mirror = "OPEN";
    s.rows.set(itemId(key(1)), rowOf(1, { kind: "issue", state: "waiting", goal: "merge", prNumber: 2, wait: implementationWait }));
    await recheckItem(db, key(1), at(3), "sweep", { deps: woke });
    assert.ok(s.factsLoads > loads, "the sweep loads the facts");
  } finally {
    await db.close();
  }
});

/** The wait a next() result leaves a row on (a wait, or the hold of a start or a merge); null for none. */
const waitOfNext = (n: Next): Wait | null => (n.type === "wait" ? n.wait : n.type === "merge" ? n.hold : n.type === "start-task" && n.hold !== "harness" ? n.hold : null);
const waitBody = (w: Wait | null) => (w ? JSON.parse(JSON.stringify({ ...w, since: null })) : null);

/**
 * Leaves a row on the wait next() gives over `before`, then asks waitHolds over `state` (read for that wait's key) and next() over
 * `after`, which `state` was built from the same inputs as: waitHolds must be true exactly when next() gives the same wait again.
 * Returns whether the wait held.
 */
function agrees(before: Facts, after: Facts, state: WaitState): boolean {
  const n = next(before);
  const w = waitOfNext(n);
  assert.ok(w, `next() waits: ${JSON.stringify(n)}`);
  const row: ItemRow = { ...before.row, state: "waiting", wait: w };
  const again = waitOfNext(next({ ...after, row } as Facts));
  const same = isDeepStrictEqual(waitBody(again), waitBody(w));
  const holds = waitHolds(row, { kind: w.kind, ref: w.ref } as RecheckKey, state, after.now);
  assert.equal(holds, same, `waitHolds says ${holds} on ${JSON.stringify(w)}; next() gives ${JSON.stringify(again)}`);
  return holds;
}

const MIRA = { login: "mira", at: T0, via: "github" as const };
const RULE = { login: AUTO_RULE, at: T0, via: "auto" as const };
const READY = { first: "mira", ready: true };

function prFactsOf(over: Partial<PrFacts> = {}): PrFacts {
  return {
    kind: "pr", item: key(7), row: rowOf(7, { goal: "merge", approved: MIRA, started: MIRA, acceptedHead: "h1" }), now: at(10), question: null, live: { pushing: null, readOnly: [] },
    tries: {}, runner: { review: READY, fix: READY, "ci-fix": READY, conflict: READY, implement: READY }, ownRunners: {}, repins: {},
    pods: { workspace: true, build: true }, paused: {}, infra: {},
    github: { state: "open", draft: false, head: "h1", base: "main", defaultBranch: "main", defaultHead: null, author: "lee", authorActiveAt: null, fork: false, maintainerCanModify: true },
    landing: { to: "branch", why: null, resolution: null }, redMain: null,
    ci: { head: "h1", state: "green", total: 4, running: 0, failing: [], failingChecks: [], failingRunIds: [], transient: false, rerunsAtHead: 0, noNewFailures: true, forkRunsAwaiting: false, forkApprovalRefused: null, touchesWorkflows: false },
    review: { headAccepted: true, fullCovered: false, finalCovered: false, reviewDone: false, lastReviewTaskId: null, recommendation: null, recommendationTaskId: null },
    merge: { batch: null, place: null, mergeable: "mergeable", inFlight: null, refused: null, approverCanWrite: true, humanRule: null, ejected: null },
    ...over,
  };
}

function issueFactsOf(over: Partial<IssueFacts> = {}): IssueFacts {
  return {
    kind: "issue", item: key(9), row: rowOf(9, { kind: "issue", goal: "implement", approved: MIRA, started: MIRA }), now: at(10), question: null, live: { pushing: null, readOnly: [] },
    tries: {}, runner: { review: READY, implement: READY, plan: READY }, ownRunners: {}, repins: {}, pods: { workspace: true, build: true }, paused: {}, infra: {},
    github: { state: "open", author: "lee", authorActiveAt: null, defaultBranch: "main", defaultHead: "f0" },
    reviewDone: false, reviewEnded: false, review: null, investigates: false, implementationPr: null, plan: null, closeRefused: null,
    ...over,
  };
}

/** A queued fix of PR 7, not asked for by a person. */
const queuedFix = (o: Partial<Task> = {}): Task => ({
  id: 41, item: key(7), kind: "fix", scope: null, pushes: true, instruction: null, trigger: { parts: [1] }, requestedBy: null, headAtStart: "h1", state: "queued",
  outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: null, createdAt: T0, endedAt: null, ...o,
});

test("a woken wait's narrow check agrees with next() over the full facts while it holds and once it ends", () => {
  // item: an issue's open implementation PR, then merged; a blocker that is open, then landed.
  const impl = (state: "open" | "merged") => issueFactsOf({ implementationPr: { number: 2, state } });
  assert.equal(agrees(impl("open"), impl("open"), { kind: "item", state: "OPEN" }), true);
  assert.equal(agrees(impl("open"), impl("merged"), { kind: "item", state: "MERGED" }), false);
  const blocked = (state: "open" | "merged") => issueFactsOf({
    links: { waitsOn: [{ item: key(3), source: "after", state, pin: null, head: null, atHead: true, repinRan: false, hold: true }], neededBy: [], neededByPeople: [], depsUnread: false },
  });
  assert.equal(agrees(blocked("open"), blocked("open"), { kind: "item", state: "OPEN" }), true);
  assert.equal(agrees(blocked("open"), blocked("merged"), { kind: "item", state: "CLOSED" }), false);

  // pod: the pool is full, then a slot frees, then the environment fails its health check.
  const env = { id: "k", kind: "kubernetes", enabled: true, confidential: false, health: null, settings: { workspaceSlots: 2 } } as unknown as EnvRecord;
  const sick = { ...env, health: { state: "fail", text: "down", since: T0 } } as EnvRecord;
  const queued = queuedFix();
  const pooled = (pods: PodFacts) => prFactsOf({ pods, live: liveOf([queued]) });
  const holdsOf = { live: [queued], pipelineOn: true, repoOn: true, trips: new Set<string>(), tries: {} };
  const full = podsOf([env], { active: 2 });
  assert.equal(agrees(pooled(full), pooled(full), { kind: "pod", pods: full, ...holdsOf }), true);
  const free = podsOf([env], { active: 0 });
  assert.equal(agrees(pooled(full), pooled(free), { kind: "pod", pods: free, ...holdsOf }), false);
  const failing = podsOf([sick], { active: 2 });
  assert.equal(agrees(pooled(full), pooled(failing), { kind: "pod", pods: failing, ...holdsOf }), false);
  // What next() checks before the pod ends the pod wait too: the pipeline switch off for an automatic item, an infra failure in the tries.
  const autoPod = rowOf(7, { goal: "merge", approved: RULE, started: RULE, acceptedHead: "h1" });
  const podOf = (o: Partial<PrFacts>) => prFactsOf({ row: autoPod, pods: full, live: liveOf([queued]), ...o });
  assert.equal(agrees(podOf({}), podOf({}), { kind: "pod", pods: full, ...holdsOf }), true);
  const podOff = podOf({ paused: pausesOf({ row: autoPod, repo: REPO, repoOn: true, pipelineOn: false, outside: false, trips: new Set(), mergeLimit: null }) });
  assert.equal(agrees(podOf({}), podOff, { kind: "pod", pods: full, ...holdsOf, pipelineOn: false }), false);
  const layerFailed = { [triesKey(queued)!]: { head: "h1", since: null, work: 0, infra: INFRA_FAILURES_MAX, lastLayer: "runner" as const, lastEndedAt: at(9) } };
  assert.equal(agrees(podOf({}), podOf({ tries: layerFailed, infra: { runner: T0 } }), { kind: "pod", pods: full, ...holdsOf, tries: layerFailed }), false);
  // A pod wait with no task queued takes the full step.
  assert.equal(waitHolds({ ...autoPod, state: "waiting", wait: waitOfNext(next(podOf({}))) }, { kind: "pod", ref: `workspace:${REPO}` }, { kind: "pod", pods: full, ...holdsOf, live: [] }, at(10)), false);

  // runner: the approver's runner is busy, then free; offline, then online. The routes come from the same view as the facts'.
  const NOW_MS = Date.parse(at(10));
  const runnerRow = (o: Partial<RunnerRow> = {}): RunnerRow => ({
    tokenId: 1, login: "mira", role: "maintainer", label: null, machine: null, helperVersion: null, createdAt: T0, expiresAt: "2027-01-01T00:00:00Z",
    canAgent: true, canAnswer: true, readiness: "ready", until: null, reason: null, harness: "claude", models: { top: "claude-opus-4", mid: "claude-sonnet-4", small: "claude-haiku-4" },
    reserve: null, usage: null, reportedAt: NOW_MS - 10_000, slots: 4, busy: 0, lastError: null, idleClaimAt: NOW_MS - 5_000, idleTiers: null, loginRenewsAt: null,
    interactiveLane: true, maxCalls: 64, leased: 0, yielding: 0, ownLaneLeased: 0, beatAt: null, ...o,
  });
  const aheadOf = (r: RunnerRow): AheadView => ({
    view: {
      snapshot: { at: NOW_MS, runners: [r], settings: new Map(), cooled: new Map(), denied: new Set(), leasedByLogin: new Map([[r.login, { leased: r.leased, interactive: 0, bound: 0, asks: 0 }]]), started: { live: [], prs: [] } },
      accepted: { top: ["opus"], mid: ["sonnet"], small: ["haiku"] }, pending: new Map(), interactivePending: new Map(), now: NOW_MS,
    },
    order: [],
  });
  const fix = queuedFix();
  const routed = (r: RunnerRow) => {
    const base = prFactsOf({ live: liveOf([fix]) });
    const f = { ...base, ...itemRoutes(aheadOf(r), base.row, base.live, { quiet: false, redMain: false }) };
    return { f, state: { kind: "runner" as const, live: [fix], ahead: aheadOf(r), quiet: false, redBranch: false, pods: base.pods, pipelineOn: true, repoOn: true, trips: new Set<string>(), tries: {} } };
  };
  const busy = routed(runnerRow({ slots: 2, leased: 1 })), idle = routed(runnerRow());
  assert.equal(agrees(busy.f, busy.f, busy.state), true);
  assert.equal(agrees(busy.f, idle.f, idle.state), false);
  const offline = routed(runnerRow({ reportedAt: NOW_MS - 60 * 60_000 }));
  assert.equal(agrees(offline.f, offline.f, offline.state), true);
  assert.equal(agrees(offline.f, idle.f, idle.state), false);
  // A wait whose task a runner claimed meanwhile does not hold, whatever the route says.
  assert.equal(waitHolds({ ...busy.f.row, state: "waiting", wait: waitOfNext(next(busy.f)) }, { kind: "runner", ref: "login:mira" }, { ...busy.state, live: [{ ...fix, state: "running" }] }, at(10)), false);

  // What next() checks before the runner ends the runner wait too, whichever key woke it: a full pool, a misconfigured one, the
  // pipeline switch off for an automatic task, an infra failure in the task's tries.
  const noSlot: PodFacts = { workspace: false, readOnly: false, build: true };
  const noEnvironment: PodFacts = { workspace: false, build: false, misconfigured: "no kubernetes environment is enabled" };
  for (const pods of [noSlot, noEnvironment]) assert.equal(agrees(busy.f, { ...busy.f, pods }, { ...busy.state, pods }), false);
  const autoRow = rowOf(7, { goal: "merge", approved: RULE, started: RULE, acceptedHead: "h1" });
  const autoBusy = { ...busy.f, row: autoRow, ...itemRoutes(aheadOf(runnerRow({ slots: 2, leased: 1 })), autoRow, busy.f.live, { quiet: false, redMain: false }) };
  const switchedOff = { ...autoBusy, paused: pausesOf({ row: autoRow, repo: REPO, repoOn: true, pipelineOn: false, outside: false, trips: new Set(), mergeLimit: null }) };
  assert.equal(agrees(autoBusy, autoBusy, busy.state), true);
  assert.equal(agrees(autoBusy, switchedOff, { ...busy.state, pipelineOn: false }), false);
  const failedLayer = { [triesKey(fix)!]: { head: "h1", since: null, work: 0, infra: INFRA_FAILURES_MAX, lastLayer: "runner" as const, lastEndedAt: at(9) } };
  assert.equal(agrees(busy.f, { ...busy.f, tries: failedLayer, infra: { runner: T0 } }, { ...busy.state, tries: failedLayer }), false);

  // infra: the layer's check fails, then passes; a backoff with no stored check before its time, then after it.
  const holds = { live: [fix], pipelineOn: true, repoOn: true, trips: new Set<string>(), tries: {} };
  const failed = (o: Partial<PrFacts>) => prFactsOf({ live: liveOf([fix]), ...o });
  assert.equal(agrees(failed({ infra: { runner: T0 } }), failed({ infra: { runner: T0 } }), { kind: "infra", healthy: false, checked: false, releasedAt: null, ...holds }), true);
  assert.equal(agrees(failed({ infra: { runner: T0 } }), failed({}), { kind: "infra", healthy: true, checked: false, releasedAt: null, ...holds }), false);
  const tries = { [triesKey(fix)!]: { head: "h1", since: null, work: 0, infra: INFRA_FAILURES_MAX, lastLayer: "runner" as const, lastEndedAt: at(9) } };
  const backoff = (now: string) => failed({ tries, now });
  const ahead = at(10), past = new Date(Date.parse(at(9)) + infraRetryMs(INFRA_FAILURES_MAX) + 60_000).toISOString();
  assert.equal(agrees(backoff(ahead), backoff(ahead), { kind: "infra", healthy: true, checked: false, releasedAt: null, ...holds }), true);
  assert.equal(agrees(backoff(ahead), backoff(past), { kind: "infra", healthy: true, checked: false, releasedAt: null, ...holds }), false);

  // A misconfigured session pool's wait ends once the environments are fixed, though the layer's stored check still fails.
  const misconfigured = failed({ pods: noEnvironment }), fixedPool = failed({ pods: { workspace: true, build: true } });
  const checkFails = { kind: "infra" as const, healthy: false, checked: true, releasedAt: null, ...holds };
  assert.equal(agrees(misconfigured, misconfigured, { ...checkFails, misconfigured: noEnvironment.misconfigured }), true);
  assert.equal(agrees(misconfigured, fixedPool, checkFails), false);
  // A pause that comes on while the layer still fails ends the infra wait of an automatic task.
  const infraOf = (o: Partial<PrFacts>) => prFactsOf({ row: autoPod, live: liveOf([fix]), infra: { runner: T0 }, ...o });
  const pausedOff = infraOf({ paused: pausesOf({ row: autoPod, repo: REPO, repoOn: true, pipelineOn: false, outside: false, trips: new Set(), mergeLimit: null }) });
  assert.equal(agrees(infraOf({}), infraOf({}), { kind: "infra", healthy: false, checked: false, releasedAt: null, ...holds }), true);
  assert.equal(agrees(infraOf({}), pausedOff, { kind: "infra", healthy: false, checked: false, releasedAt: null, ...holds, pipelineOn: false }), false);
  // A pod wait that names the hour's end holds before it, and not after it.
  const hourly: Wait = { kind: "infra", ref: "pod", since: T0, detail: { layer: "pod", error: "the build could not run", until: at(20) } };
  const hourlyRow: ItemRow = { ...busy.f.row, state: "waiting", wait: hourly };
  assert.equal(waitHolds(hourlyRow, { kind: "infra", ref: "pod" }, checkFails, at(10)), true);
  assert.equal(waitHolds(hourlyRow, { kind: "infra", ref: "pod" }, checkFails, at(30)), false);

  // paused: the repo's switch is off, then on; the outside surge is tripped, then cleared.
  const auto = rowOf(7, { goal: "merge", approved: RULE, started: RULE, acceptedHead: "h1" });
  const pausedBy = (o: { repoOn: boolean; outside: boolean; trips: string[] }) => {
    const trips = new Set(o.trips);
    const f = prFactsOf({ row: auto, live: liveOf([fix]), paused: pausesOf({ row: auto, repo: REPO, repoOn: o.repoOn, pipelineOn: true, outside: o.outside, trips, mergeLimit: null }) });
    return { f, state: { kind: "paused" as const, pipelineOn: true, repoOn: o.repoOn, trips, outside: o.outside, redBranch: false } };
  };
  const off = pausedBy({ repoOn: false, outside: false, trips: [] }), on = pausedBy({ repoOn: true, outside: false, trips: [] });
  assert.equal(agrees(off.f, off.f, off.state), true);
  assert.equal(agrees(off.f, on.f, on.state), false);
  const surge = pausedBy({ repoOn: true, outside: true, trips: [OUTSIDE_SURGE_KEY] }), cleared = pausedBy({ repoOn: true, outside: true, trips: [] });
  assert.equal(agrees(surge.f, surge.f, surge.state), true);
  assert.equal(agrees(surge.f, cleared.f, cleared.state), false);

  // access: no step makes an access wait any more, so one always ends.
  const access: Wait = { kind: "access", ref: "login:mira", since: T0, detail: { login: "mira", write: "merge" } };
  assert.equal(waitHolds({ ...auto, state: "waiting", wait: access }, { kind: "access", ref: "login:mira" }, { kind: "access" }, at(10)), false);
});

test("on the real tables a dry re-check reads a few statements, and a writing step loads the facts once", async () => {
  const db = await connectDb(":memory:");
  try {
    const q = queryDb(db);
    await q.run(q.k.insertInto("main.tracked_repos").values({ name: REPO, added_by: "op", added_at: T0, pipeline: 1 }));
    await putRepos(db, { name: REPO, default_branch: "main" });
    const mirror = (n: number, kind: "issue" | "pr", state: string) => q.run(q.k.insertInto("main.items").values({
      repo: REPO, number: n, kind, state, title: `#${n}`, body: "", author: "lee", labels: "[]", assignees: "[]",
      ...(kind === "pr" ? { head_ref: `lee/change-${n}`, head_oid: `h${n}`, head_repo: REPO, base_ref: "main", maintainer_can_modify: 1 } : {}),
    }));
    await mirror(1, "issue", "OPEN");
    await mirror(2, "pr", "OPEN");
    await mirror(5, "pr", "OPEN");
    // The issue waits on its open implementation PR.
    const prRef = itemId(key(2)) as `${string}#${number}`;
    const issueRow = await ensureItemRow(db, key(1), "issue", T0);
    const waiting: ItemRow = { ...issueRow, state: "waiting", goal: "implement", started: MIRA, prNumber: 2, wait: { kind: "item", ref: prRef, since: T0, detail: { item: key(2), why: "implementation-pr" } } };
    assert.ok(await writeItemRow(db, waiting, issueRow.version));
    const stored = await loadItemRow(db, key(1));

    const moved: RecheckEvent = { kind: "item-moved", other: key(2), state: "working", at: at(1), keys: [{ kind: "item", ref: prRef }] };
    // The facts loads each step makes, before its transaction (preloadFacts, which loads nothing with the facts statement off) and in it (loadFacts).
    let factsLoads = 0;
    const counting: Partial<ReduceDeps> = {
      preloadFacts: async (...args) => { const pre = await preloadFacts(...args); if (pre) factsLoads++; return pre; },
      loadFacts: (...args) => { factsLoads++; return loadFacts(...args); },
    };
    const dry = await db.meter(() => reduce(db, moved, { deps: counting }));
    assert.equal(dry.value[0]?.changed, false);
    assert.equal(factsLoads, 0, "a dry re-check loads no facts");
    assert.deepEqual(await loadItemRow(db, key(1)), stored, "the row is untouched");
    const full = await db.meter(() => recheckItem(db, key(1), at(1), "recheck", { deps: counting }));
    assert.equal(full.value.after, "waiting", "the full step finds the same wait");
    assert.ok(factsLoads > 0, "the full step loads the facts");
    // The dry step reads the items the key wakes and what the quick check reads (the row and the state of what the key names), nothing more.
    const woken = await db.meter(() => itemsWaitingOn(db, moved.keys));
    const quick = await db.meter(() => db.read(() => db.together(() => Promise.all([lockItemRow(db, key(1)), readWaitState(db, key(1), { kind: "item", ref: prRef }, at(1))]))));
    assert.ok(dry.stats.statements <= woken.stats.statements + quick.stats.statements, `a dry re-check reads no more than the key lookup and the quick check (${dry.stats.statements} against ${woken.stats.statements} and ${quick.stats.statements})`);
    // No ratio to the full step: its loads got cheaper, so a bound relative to it says little. The dry step is held to the key lookup and the quick check above, and to no facts loaded.

    // A command that queues a task writes, and the step reads its writes back without loading the facts again.
    let loads = 0;
    const counted: Partial<ReduceDeps> = { loadFacts: (...args) => { loads++; return loadFacts(...args); } };
    const command: ItemEvent = { item: key(5), at: at(2), key: "comment:do5", kind: "command", by: MIRA, commands: [{ word: "do", instructions: "rename it", form: "push" }], text: "do rename it" };
    const done = await reduceItem(db, command, counted);
    const tasks = await tasksOf(db, key(5));
    assert.equal(loads, 1, "the facts load once");
    assert.equal(tasks.length, 1, "the queued task is not queued twice");
    assert.notEqual(done.after, "idle", "next() sees the queued task");
    assert.ok(done.next.type === "wait" && "taskId" in done.next.wait.detail && done.next.wait.detail.taskId === tasks[0]!.id, `the wait names the task: ${JSON.stringify(done.next)}`);
  } finally {
    await db.close();
  }
});

test("a person's update beside an open question is queued plainly and starts with the question kept; the automatic rule's waits for the answer", async () => {
  const mira = { login: "mira", at: T0, via: "github" as const };
  const question: Question = { id: 3, item: key(1), kind: "decision", text: "Keep the second change?", recommendation: [], options: [], cause: { kind: "decision", head: null, taskId: 40 }, taskId: 40, askedAt: T0, inbox: ["mira"], state: "open" };
  const asking = rowOf(1, { state: "asking", goal: "merge", approved: mira, started: mira, acceptedHead: "h1" });
  const o = { question, head: "h1", live: { pushing: null, readOnly: [] } };
  const person = applyCommands(asking, [{ word: "update" }], mira, o);
  assert.equal(person.tasks[0]?.kind, "conflict");
  assert.match(person.line, /Queued: /);
  assert.doesNotMatch(person.line, /until question/);
  const rule = applyCommands(asking, [{ word: "update" }], { ...mira, login: AUTO_RULE }, o);
  assert.match(rule.line, /Queued until question 3 is answered/);

  // The reducer starts the person's request beside the question, which stays open.
  const db = await testDb();
  try {
    const spec = person.tasks[0]!;
    const { s, deps } = world([{ ...asking, requests: [spec] }], next);
    let open: Question | null = question;
    let withdrawals = 0;
    const load = deps.loadFacts!;
    deps.loadFacts = async (...args) => {
      const f = await load(...args);
      return f && ({ ...f, question: open && structuredClone(open) } as Facts);
    };
    deps.withdraw = async () => { withdrawals++; open = null; return true; };
    await recheckItem(db, key(1), at(1), "sweep", { deps });
    const started = [...s.tasks.values()];
    assert.equal(started.length, 1);
    assert.equal(started[0]!.requestedBy?.login, "mira");
    assert.equal(withdrawals, 0, "the question stays open beside the person's work");
    const r = s.rows.get(itemId(key(1)))!;
    assert.notEqual(r.state, "asking");
    assert.deepEqual(r.requests, []);
  } finally {
    await db.close();
  }
});
