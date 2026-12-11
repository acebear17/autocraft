// What reaches the item core from the mirror and GitHub's limits: an event stored with its write is applied after the
// commit and survives a lost application; the sweep applies an end or reopening the mirror shows for a row in any state;
// a write GitHub's budget holds back counts no try; the pipeline's account follows whether AutoCraft works the item.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { testDatabase } from "./test-db.ts";
import type { Db } from "../src/db/index.ts";
import type { ItemEvent, ItemKey, ItemRow } from "../src/item/contract.ts";
import { saveSettings, SETTINGS } from "../src/data/control/index.ts";
import { effectsOf, ensureItemRow, loadItemRow, writeItemRow } from "../src/data/item/index.ts";
import { addInbox } from "../src/data/item/inbox.ts";
import { reloadRepoOwners } from "../src/repos.ts";
import { TEST_OWNER } from "./helpers/repos.ts";
import { drainInbox, emit } from "../src/item/events.ts";
import { invariants, STRANDED_GRACE_MS, sweep, type SweepCursor, type SweepDeps } from "../src/item/sweep.ts";
import { sweepStep } from "../src/runner/core-steps.ts";
import { loadSweepMark } from "../src/data/jobs/index.ts";
import { enqueue, runOutbox } from "../src/effects/outbox.ts";
import { WritePacedError } from "../src/github/write.ts";
import { Client, Transient } from "../src/mirror.ts";
import { claimForWork } from "../src/github/claim.ts";
import { pacedResultOf } from "../src/effects/paced.ts";
import { assignmentEffect } from "../src/effects/assignment.ts";
import { onPermissionsChanged } from "../src/item/permissions.ts";
import { insertQuestion, loadQuestion } from "../src/data/item/index.ts";
import { addGateRecord, endRun, insertRun, insertTask, loadTask, moveTask } from "../src/data/task/index.ts";
import { REPORT_LOST } from "../src/task/contract.ts";
import { WORKFLOWS_REASON } from "../src/github/push-error.ts";
import { JobEndedError } from "../src/runner/job-scope.ts";

const START = "2026-12-01T08:00:00.000Z";
const at = (min: number) => new Date(Date.parse(START) + min * 60_000).toISOString();

/** The core on, one tracked repo, and PRs (or issues, `kind`) 1..n in the mirror, each with a core row patched by `rows`. */
async function world(t: Awaited<ReturnType<typeof testDatabase>>, rows: Record<number, { github: "OPEN" | "CLOSED" | "MERGED"; row: Partial<ItemRow>; kind?: "issue"; body?: string }>): Promise<Db> {
  const db = await t.open({ app: true });
  const { queryDb } = await import("../src/db/query-db.ts");
  const q = queryDb(db);
  await saveSettings(db, [{ key: SETTINGS.coreV2.name, value: "1" }], "test");
  await q.run(q.k.insertInto("main.tracked_repos").values({ name: "app", added_by: "op", added_at: START, pipeline: 1 }));
  await q.run(q.k.insertInto("main.repos").values({ name: "app", owner: TEST_OWNER, default_branch: "main" }).onConflict((oc) => oc.column("name").doUpdateSet({ owner: TEST_OWNER, default_branch: "main" })));
  await reloadRepoOwners(db);
  for (const [n, r] of Object.entries(rows)) {
    const number = Number(n);
    if (r.kind === "issue") {
      await q.run(q.k.insertInto("main.items").values({ repo: "app", number, kind: "issue", state: r.github, title: `Issue ${n}`, author: "someone", body: r.body ?? null, created_at: START, updated_at: START }));
      const row = await ensureItemRow(db, { repo: "app", number }, "issue", START);
      if (Object.keys(r.row).length) assert.ok(await writeItemRow(db, { ...row, ...r.row }, row.version));
      continue;
    }
    await q.run(q.k.insertInto("main.items").values({ repo: "app", number, kind: "pr", state: r.github, title: `PR ${n}`, author: "someone", additions: 5, deletions: 0, head_oid: "a".repeat(40), head_ref: `b${n}`, head_repo: "someone/app", base_ref: "main", created_at: START, updated_at: START, ...(r.github === "MERGED" ? { merged_by: "maint" } : {}) }));
    const row = await ensureItemRow(db, { repo: "app", number }, "pr", START);
    if (Object.keys(r.row).length) assert.ok(await writeItemRow(db, { ...row, ...r.row }, row.version));
  }
  return db;
}

const key = (number: number): ItemKey => ({ repo: "app", number });
const by = { login: "maint", at: START, via: "github" as const };

test("an event stored with its write is applied after the commit, and one whose application was lost is applied by the item step", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const db = await world(t, { 1: { github: "CLOSED", row: {} }, 2: { github: "CLOSED", row: {} } });
    const { queryDb } = await import("../src/db/query-db.ts");
    const q = queryDb(db);
    const stored = async () => (await q.all(q.k.selectFrom("main.item_event_inbox").select("id"))).length;

    let inside = -1;
    await db.write(async () => {
      await emit(db, { item: key(1), at: at(1), kind: "closed", by: null });
      inside = await stored();
    });
    assert.equal(inside, 1, "the event is stored in the emitter's transaction");
    assert.equal((await loadItemRow(db, key(1)))?.state, "closed", "applied once the write committed");
    assert.equal(await stored(), 0, "an applied event leaves no row");

    // A commit whose process ended before it applied its event: the item step applies it once the lease ran out.
    await db.write(() => addInbox(db, [{ item: key(2), at: at(2), kind: "closed", by: null }], at(2), at(7)));
    assert.equal(await drainInbox(db, at(3)), 0, "left to its own commit while the lease runs");
    assert.equal((await loadItemRow(db, key(2)))?.state, "idle");
    assert.equal(await drainInbox(db, at(8)), 1);
    assert.equal((await loadItemRow(db, key(2)))?.state, "closed");
    assert.equal(await stored(), 0);
  } finally {
    await t.close();
  }
});

test("a page's events are applied once: a stop before its inbox rows are deleted leaves them to the item step, which applies none again, and an item that fails keeps its rows for a retry while the others apply", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const db = await world(t, { 1: { github: "OPEN", row: {} }, 2: { github: "OPEN", row: {} }, 3: { github: "OPEN", row: {} } });
    const { queryDb } = await import("../src/db/query-db.ts");
    const { reduceBatch } = await import("../src/item/reduce.ts");
    const q = queryDb(db);
    const inbox = async () => (await q.all(q.k.selectFrom("main.item_event_inbox").select(["id", "tries", "event"]).orderBy("id"))).map((r) => ({ tries: Number(r.tries), item: (JSON.parse(r.event) as { item: ItemKey }).item.number }));
    const lines = async (n: number) => (await q.all(q.k.selectFrom("main.item_events").select(["event_key", "line"]).where("repo", "=", "app").where("number", "=", n).orderBy("id"))).map((r) => `${r.event_key}: ${r.line}`);
    const page = (n: number, round: string): ItemEvent[] => [
      { item: key(n), at: at(1), kind: "comment", author: "someone", commentId: `${round}-${n}` },
      { item: key(n), at: at(1), kind: "head-moved", head: `${round}${n}`.padEnd(40, "c"), own: true, pusher: null },
    ];

    // The page was stored with its write, and its process stopped after the steps committed, before the rows were deleted.
    const events = [...page(1, "a"), ...page(2, "a")];
    await db.write(() => addInbox(db, events, at(1), at(6)));
    const applied = await reduceBatch(db, [{ item: key(1), events: page(1, "a") }, { item: key(2), events: page(2, "a") }]);
    assert.deepEqual([...applied.values()], [null, null], "both items applied");
    const recorded = { 1: await lines(1), 2: await lines(2) };
    assert.ok(recorded[1].some((l) => l.startsWith("head:")) && recorded[2].some((l) => l.startsWith("head:")), `each push is recorded: ${recorded[1].join(", ")}`);
    assert.equal((await inbox()).length, 4, "the rows are left");
    assert.equal(await drainInbox(db, at(7)), 4, "the item step takes them once their lease ran out");
    assert.deepEqual({ 1: await lines(1), 2: await lines(2) }, recorded, "and applies none of them again");
    assert.deepEqual(await inbox(), [], "and deletes them");

    // A page where one item's step fails: its rows wait on the retry series, the other items' are applied and deleted.
    const raw = new DatabaseSync(t.file!, { timeout: 5000 });
    raw.exec("CREATE TRIGGER fail_3 BEFORE INSERT ON item_events WHEN NEW.number = 3 BEGIN SELECT RAISE(ABORT, 'item 3 refuses its lines'); END");
    await db.write(() => emit(db, ...page(1, "b"), ...page(3, "b")));
    assert.deepEqual(await inbox(), [{ tries: 1, item: 3 }, { tries: 1, item: 3 }], "the failed item's rows are kept, each with its try counted");
    assert.ok((await lines(1)).length > recorded[1].length, "the other item's events were applied");
    assert.deepEqual(await lines(3), [], "the failed item's none");
    raw.exec("DROP TRIGGER fail_3");
    raw.close();
    // Retries are timed from the clock.
    assert.equal(await drainInbox(db, new Date(Date.now() + 86_400_000).toISOString()), 2, "the retry applies them");
    assert.ok((await lines(3)).some((l) => l.startsWith("head:")));
    assert.deepEqual(await inbox(), []);
  } finally {
    await t.close();
  }
});

test("a page that fails for a new item leaves no row of it, so its retry still tells it as new", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const db = await world(t, { 1: { github: "OPEN", row: {} } });
    const { queryDb } = await import("../src/db/query-db.ts");
    const { reduceBatch } = await import("../src/item/reduce.ts");
    const q = queryDb(db);
    const rowCount = async () => (await q.all(q.k.selectFrom("main.item_state").select("number").where("number", "=", 1))).length;
    const raw = new DatabaseSync(t.file!, { timeout: 5000 });
    raw.exec("DELETE FROM item_state WHERE number = 1");
    const opened: ItemEvent[] = [{ item: key(1), at: at(1), kind: "opened", itemKind: "pr" }];

    // The step fails: the row the page made is taken back with it.
    raw.exec("CREATE TRIGGER fail_1 BEFORE INSERT ON item_events WHEN NEW.number = 1 BEGIN SELECT RAISE(ABORT, 'item 1 refuses its lines'); END");
    const failed = await reduceBatch(db, [{ item: key(1), events: opened }]);
    assert.ok(failed.get("app#1") instanceof Error, "the item failed");
    assert.equal(await rowCount(), 0, "its row was taken back");

    // The retry makes the row itself, and its first line starts from no state.
    raw.exec("DROP TRIGGER fail_1");
    raw.close();
    const retried = await reduceBatch(db, [{ item: key(1), events: opened }]);
    assert.equal(retried.get("app#1"), null);
    const first = await q.get(q.k.selectFrom("main.item_events").select(["state_before", "kind"]).where("number", "=", 1).orderBy("id").limit(1));
    assert.equal(first?.state_before, null, "the first line starts from no state");
    assert.equal(first?.kind, "opened");
  } finally {
    await t.close();
  }
});

test("the sweep applies the end or reopening the mirror shows, whatever the row's state", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const db = await world(t, {
      1: { github: "CLOSED", row: {} },
      2: { github: "MERGED", row: { state: "parked", parked: { kind: "hold", by: "maint", at: START } } },
      3: { github: "OPEN", row: { state: "closed" } },
      4: { github: "OPEN", row: {} },
    });
    const r = await sweep(db, at(10));
    assert.equal((await loadItemRow(db, key(1)))?.state, "closed", "an idle row whose item closed");
    assert.equal((await loadItemRow(db, key(2)))?.state, "merged", "a parked row whose item merged");
    assert.equal((await loadItemRow(db, key(3)))?.state, "idle", "a closed row whose item is open again");
    assert.equal((await loadItemRow(db, key(4)))?.state, "idle", "a row the mirror agrees with is left");
    assert.deepEqual(r.corrected.map((c) => c.item.number).sort(), [1, 2, 3], "each counts as a missed event");
  } finally {
    await t.close();
  }
});

test("the sweep finds the broken invariants of resting rows from their live work, and gives an open item with no row one", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const head = "a".repeat(40);
    const db = await world(t, {
      1: { github: "OPEN", row: {} },
      2: { github: "OPEN", row: { state: "parked", parked: { kind: "backlog", by: "maint", at: START } } },
      3: { github: "OPEN", row: {} },
    });
    await insertTask(db, { item: key(1), kind: "fix", scope: null, pushes: true, instruction: null, trigger: { parts: [1] }, requestedBy: null, headAtStart: head }, at(1));
    await db.write(() => insertQuestion(db, { item: key(2), kind: "cannot", text: "AutoCraft cannot push", recommendation: [], options: [], cause: { kind: "cannot", head, rule: "cannot-push", detail: "no", taskId: 0 }, taskId: null, askedAt: at(1), inbox: ["maint"] }));
    const { queryDb } = await import("../src/db/query-db.ts");
    const q = queryDb(db);
    await q.run(q.k.insertInto("main.items").values({ repo: "app", number: 5, kind: "issue", state: "OPEN", title: "Issue 5", author: "someone", created_at: START, updated_at: START }));

    const r = await sweep(db, at(10));
    const found = r.violations.map((v) => `${v.item.number} ${v.invariant}`).sort();
    assert.deepEqual(found, ["1 I5", "2 I4", "5 I1"], "an idle row's live task, a parked row's open question, a missing row; the plain idle row is fine");
    assert.equal((await loadItemRow(db, key(5)))?.state, "idle", "the missing row is created idle");
    assert.deepEqual((await sweep(db, at(20))).violations.filter((v) => v.invariant === "I1"), [], "once created, it is not reported again");
  } finally {
    await t.close();
  }
});

test("a sweep stops at its time slice after the item it is on, and the next one re-runs the items after it", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const waiting = { github: "OPEN" as const, row: { state: "working" as const, goal: "review" as const, started: by } };
    const db = await world(t, { 1: waiting, 2: waiting, 3: waiting, 4: waiting, 5: waiting });
    const run = async (after: ItemKey | null, slice: number) => {
      const rechecked: number[] = [];
      const r = await sweep(db, at(10), {
        recheckItem: async (_db, item) => {
          rechecked.push(item.number);
          return { item, before: "working", after: "working", next: { type: "done", state: "working", why: "test" }, changed: false, line: null };
        },
      }, { after, timeUp: async () => rechecked.length >= slice });
      return { r, rechecked };
    };

    const first = await run(null, 2);
    assert.deepEqual(first.rechecked, [1, 2], "stops once its slice is used");
    assert.deepEqual(first.r.resumeAfter, key(2), "and says where it stopped");
    assert.equal(first.r.start, null, "its part began at the first item");
    const faulty = (r: { violations: { invariant: string; item: ItemKey }[] }) => [...new Set(r.violations.filter((v) => v.invariant === "I2").map((v) => v.item.number))].sort();
    assert.deepEqual(faulty(first.r), [1, 2], "the invariants are checked on the rows it re-ran, not reported on the ones it did not reach");

    const next = await run(first.r.resumeAfter, 99);
    assert.deepEqual(next.rechecked, [3, 4, 5], "the next sweep goes on after it");
    assert.deepEqual(next.r.start, first.r.resumeAfter, "and its part begins where the first one stopped");
    assert.deepEqual(faulty(next.r), [3, 4, 5], "and checks the rows it re-ran");
    assert.equal(next.r.resumeAfter, null, "and the one after starts at the first item again");

    const past = await run(key(5), 99);
    assert.deepEqual(past.rechecked, [1, 2, 3, 4, 5], "a resume point with no item after it starts again at the first item");
    assert.equal(past.r.start, null, "and says its part began there");

    const late = await run(null, 0);
    assert.deepEqual(late.rechecked, [1], "a slice used from the start still re-runs one item");
  } finally {
    await t.close();
  }
});

test("the sweep step saves where its re-runs stopped and runs its later passes; the next sweep step goes on from there", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const db = await world(t, {
      1: { github: "OPEN", row: { state: "working", goal: "review", started: by } },
      2: { github: "OPEN", row: { state: "working", goal: "review", started: by } },
      3: { github: "OPEN", row: { state: "working", goal: "review", started: by } },
    });
    let calls = 0;
    const lines: string[] = [];
    const stopped = await sweepStep(db, at(10), undefined, { log: (l) => lines.push(l), timeUp: async () => ++calls > 0 });
    const mark = await loadSweepMark(db);
    assert.equal(mark?.at, at(10), "the mark is saved though the re-runs stopped early");
    assert.ok(mark && mark.checked < 3, "only part of the items were re-run");
    assert.ok(mark?.resumeAfter, "with where they stopped");
    assert.match(stopped.note ?? "", /next sweep/);
    assert.ok(stopped.note?.includes("lost readings answered"), "the passes after the re-runs ran");

    const rest = await sweepStep(db, at(20));
    const after = await loadSweepMark(db);
    assert.equal(after?.resumeAfter, null, "the next sweep reached the last item");
    assert.equal((mark?.checked ?? 0) + (after?.checked ?? 0), 3, "and re-ran only the items the first one left");
    assert.doesNotMatch(rest.note ?? "", /next sweep/);
  } finally {
    await t.close();
  }
});

test("the sweep record keeps the faults an earlier part found until the part covering their item checks it again, or the item leaves the swept states", async () => {
  const t = await testDatabase("", "sqlite");
  const t2 = await testDatabase("", "sqlite");
  try {
    const working = { github: "OPEN" as const, row: { state: "working" as const, goal: "review" as const, started: by } };
    /**
     * Items 1–3 working; item 1's review runs with no open run, its run ended past the grace, and the database refuses the sweep's
     * correction: it stays working with no claimed run (I2). Item 4 is closed on GitHub with an idle row, which the first sweep
     * corrects.
     */
    const setup = async (tdb: typeof t) => {
      const db = await world(tdb, { 1: working, 2: working, 3: working, 4: { github: "CLOSED", row: {} } });
      const task = await insertTask(db, { item: key(1), kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: "a".repeat(40) }, at(-60));
      assert.ok(await moveTask(db, task.id, ["queued"], { state: "running", at: at(-60) }));
      const run = await insertRun(db, { taskId: task.id, try: 1, runner: { login: "maint", helper: null }, callId: null, workspaceId: null, claimedAt: at(-60) });
      assert.ok(await endRun(db, run.id, { end: "infra", layer: "runner", error: "lost" }, { at: at(-STRANDED_GRACE_MS / 60_000) }));
      const raw = new DatabaseSync(tdb.file!, { timeout: 5000 });
      raw.exec("CREATE TRIGGER refuse_stranded BEFORE INSERT ON item_events WHEN NEW.kind = 'task-stranded' BEGIN SELECT RAISE(ABORT, 'refused'); END");
      raw.close();
      return { db, task };
    };
    const faultOn1 = async (db: Db) => ((await loadSweepMark(db))?.violations ?? []).some((v) => v.ref === "app#1" && v.invariant === "I2");
    const firstPartOnly = { timeUp: async () => true };

    {
      const { db, task } = await setup(t);
      await sweepStep(db, at(10), undefined, firstPartOnly);
      const first = await loadSweepMark(db);
      assert.deepEqual(first?.resumeAfter, key(1), "the first part re-runs item 1 alone");
      assert.ok(await faultOn1(db), "and finds its fault");
      assert.ok(first?.corrected.some((c) => c.ref === "app#4"), "and corrects item 4");

      await sweepStep(db, at(20));
      const second = await loadSweepMark(db);
      assert.equal(second?.resumeAfter, null, "the second part reaches the last item");
      assert.ok(await faultOn1(db), "the fault the first part found stays in the record");
      assert.ok(!second?.corrected.some((c) => c.ref === "app#4"), "corrections are the last sweep's own");

      // A run claimed for the task: the part covering item 1 finds it fixed.
      await insertRun(db, { taskId: task.id, try: 2, runner: { login: "maint", helper: null }, callId: null, workspaceId: null, claimedAt: at(25) });
      await sweepStep(db, at(30), undefined, firstPartOnly);
      assert.deepEqual((await loadSweepMark(db))?.resumeAfter, key(1));
      assert.ok(!(await faultOn1(db)), "the fault is gone once its item was checked again");
    }

    {
      const { db } = await setup(t2);
      await sweepStep(db, at(10), undefined, firstPartOnly);
      assert.ok(await faultOn1(db));
      const { queryDb } = await import("../src/db/query-db.ts");
      const q = queryDb(db);
      await q.run(q.k.updateTable("main.items").set({ state: "CLOSED", closed_at: at(15), updated_at: at(15) }).where("repo", "=", "app").where("number", "=", 1));
      await sweepStep(db, at(20));
      assert.equal((await loadItemRow(db, key(1)))?.state, "closed", "the sweep applies the close the mirror shows");
      assert.ok(!(await faultOn1(db)), "a fault on an item that left the swept states is not kept");
    }
  } finally {
    await t.close();
    await t2.close();
  }
});

test("the sweep queues the next try of a task left running after its report was lost, with no work try counted, and leaves a run ending now to its own end", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const db = await world(t, { 1: { github: "OPEN", row: { state: "working", goal: "review", started: by } }, 2: { github: "OPEN", row: { state: "working", goal: "review", started: by } } });
    // Each item's review ran and its run ended with a report lost to a restart; the end's event never reached the reducer.
    const stranded = async (number: number, ended: string) => {
      const task = await insertTask(db, { item: key(number), kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: "a".repeat(40) }, at(0));
      assert.ok(await moveTask(db, task.id, ["queued"], { state: "running", at: at(0) }));
      const run = await insertRun(db, { taskId: task.id, try: 1, runner: { login: "maint", helper: null }, callId: null, workspaceId: null, claimedAt: at(0) });
      assert.ok(await endRun(db, run.id, { end: "infra", layer: "runner", error: `${REPORT_LOST} the session of call 7 cannot be resumed` }, { at: ended }));
      return task;
    };
    const lost = await stranded(1, at(1));
    const ending = await stranded(2, at(60));
    const now = at(1 + STRANDED_GRACE_MS / 60_000 + 30);

    const r = await sweep(db, now);
    const task = await loadTask(db, lost.id);
    assert.equal(task?.state, "queued", "its next try is queued");
    assert.equal(task?.tries, lost.tries, "the lost report counts as no work try");
    const row = await loadItemRow(db, key(1));
    assert.notEqual(row?.state, "working", `the item shows what it waits for: ${JSON.stringify(row?.wait)}`);
    assert.ok(r.corrected.some((c) => c.item.number === 1), "a correction");
    assert.deepEqual(r.violations.filter((v) => v.item.number === 1), [], "and no violation");
    assert.equal((await loadTask(db, ending.id))?.state, "running", "a run that ended within the grace is left to its own end");
    const pending = await loadItemRow(db, key(2));
    assert.equal(pending?.state, "working", "its item still works for it");
    assert.deepEqual(r.violations.filter((v) => v.item.number === 2), [], "and is no violation while its end may still apply");

    await sweep(db, at(1 + STRANDED_GRACE_MS / 60_000 + 31));
    const { queryDb } = await import("../src/db/query-db.ts");
    const q = queryDb(db);
    const corrections = await q.all(q.k.selectFrom("main.item_events").select("line").where("number", "=", 1).where("kind", "=", "task-stranded"));
    assert.equal(corrections.length, 1, "a second sweep corrects nothing again");
    assert.equal((await loadTask(db, lost.id))?.tries, lost.tries);

    // Past the grace, the run's end never applied: the sweep corrects it like the other.
    const late = await sweep(db, at(60 + STRANDED_GRACE_MS / 60_000 + 1));
    assert.notEqual((await loadTask(db, ending.id))?.state, "running", "a run ending past the grace is corrected");
    const ended = await q.all(q.k.selectFrom("main.item_events").select("line").where("number", "=", 2).where("kind", "=", "task-stranded"));
    assert.equal(ended.length, 1, "by one task-stranded event");
    assert.notEqual((await loadItemRow(db, key(2)))?.state, "working");
    assert.deepEqual(late.violations.filter((v) => v.item.number === 2), [], "and no violation");

    // The skip needs a live running task, all of whose runs ended within the grace.
    assert.ok(pending);
    const running = { ...(await loadTask(db, ending.id))!, state: "running" as const };
    const i2 = (live: Parameters<typeof invariants>[1]) => invariants(pending, live).filter((v) => v.invariant === "I2");
    const none = { claimedRuns: 0, mergeInFlight: false, questions: [] };
    assert.equal(i2({ ...none, tasks: [running], pendingEnd: new Set([ending.id]) }).length, 0);
    assert.equal(i2({ ...none, tasks: [], pendingEnd: new Set([ending.id]) }).length, 1, "a working row with no live task and no run");
    assert.equal(i2({ ...none, tasks: [running], pendingEnd: new Set() }).length, 1, "a running task outside the grace");
  } finally {
    await t.close();
  }
});

test("a write GitHub's budget holds back stays pending with no try counted, and goes out once the budget frees", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const db = await world(t, { 1: { github: "OPEN", row: { state: "working", goal: "review", started: by } } });
    await enqueue(db, [{ item: key(1), as: null, key: "comment:app#1:x", kind: "comment", body: "hello" }], at(0));
    const paced = await runOutbox(db, at(1), { send: async () => { throw new WritePacedError("app on org", 120_000); } });
    assert.equal(paced.paced, 1);
    const [held] = await effectsOf(db, key(1));
    assert.equal(held?.state, "pending");
    assert.equal(held?.tries, 0, "a held write is no failed try");
    assert.ok(held && held.nextAt > at(2), "sent again once the budget frees");

    // Held over and over: still no try, never failed for good.
    for (let i = 0; i < 6; i++) await runOutbox(db, at(5 + i * 5), { send: async () => { throw new WritePacedError("app on org", 120_000); } });
    assert.deepEqual((await effectsOf(db, key(1))).map((e) => [e.state, e.tries]), [["pending", 0]]);

    const sent = await runOutbox(db, at(60), { send: async () => ({ ok: true, result: { commentId: "1" } }) });
    assert.equal(sent.sent, 1);
    assert.equal((await effectsOf(db, key(1)))[0]?.state, "done");
  } finally {
    await t.close();
  }
});

test("a write whose client is below its reserve stays pending as rate-limited with no try counted", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const db = await world(t, { 1: { github: "OPEN", row: { state: "working", goal: "review", started: by } } });
    await enqueue(db, [{ item: key(1), as: null, key: "comment:app#1:x", kind: "comment", body: "hello" }], at(0));
    // The effects job's client: it fails at the reserve instead of sleeping until the reset.
    const client = new Client(1000, {}, { waits: false });
    client.remaining = 10;
    let requests = 0;
    (client as unknown as { run: unknown }).run = () => { requests++; throw new Error("no request goes out below the reserve"); };
    const paced = await runOutbox(db, at(1), { send: async () => ({ ok: true, result: await client.query("mutation { x }", {}) }) });
    assert.equal(paced.paced, 1);
    assert.equal(paced.failed + paced.retried, 0, "no failed try");
    assert.equal(requests, 0);
    const [held] = await effectsOf(db, key(1));
    assert.equal(held?.state, "pending");
    assert.equal(held?.tries, 0, "a write held at the reserve is no failed try");
    assert.ok(held && held.nextAt > at(1), "sent again later");
    assert.equal(pacedResultOf(held?.result)?.ref, "rate-limit");
  } finally {
    await t.close();
  }
});

test("an assignment GitHub's rate limit holds back is an error the outbox keeps pending, where other stages still log it and go on", async () => {
  const q = { query: async () => { throw new Transient("rate limit reserve: 10 points left, reserve 1000"); }, spent: 0, remaining: null };
  const w = { db: null as never, login: "core" };
  const me = { login: "bot", id: "U1" } as never;
  assert.equal(await claimForWork(w, {} as never, q, "app", 1, "pr", me), false, "a stage's claim never stops it");
  await assert.rejects(claimForWork(w, {} as never, q, "app", 1, "pr", me, {}, () => {}, true), /rate limit reserve/);
});

test("the pipeline's account is assigned when AutoCraft takes up work and unassigned when the item stops for a person", () => {
  const item = key(1);
  const working = { state: "working" as const, wait: null, goal: "merge" as const };
  const ci = { state: "waiting" as const, wait: { kind: "ci" as const, ref: "head:h" as const, since: START, detail: { head: "h", running: 1, total: 2 } }, goal: "merge" as const };
  const author = { state: "waiting" as const, wait: { kind: "author" as const, ref: "login:someone" as const, since: START, detail: { what: "push" as const } }, goal: "merge" as const };
  const asking = { state: "asking" as const, wait: null, goal: "merge" as const };
  const parked = { state: "parked" as const, wait: null, goal: "merge" as const };
  const idle = { state: "idle" as const, wait: null, goal: null };
  const kind = (before: Parameters<typeof assignmentEffect>[1], after: Parameters<typeof assignmentEffect>[2]) => {
    const e = assignmentEffect(item, before, after, at(1));
    return e?.kind === "assignment" ? (e.assign ? "assign" : "unassign") : null;
  };
  assert.equal(kind(idle, working), "assign");
  assert.equal(kind(asking, ci), "assign", "an answer that sends it on");
  assert.equal(kind(working, ci), null, "still worked");
  for (const stop of [asking, parked, author]) assert.equal(kind(working, stop), "unassign", `stopped: ${stop.state}`);
  assert.equal(kind(idle, asking), null, "never worked: nothing of ours to take back");
});

test("a permissions change on the owner's repos withdraws a cannot-push question GitHub's permissions refusal asked, and resets the tries; nothing while the core is off", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const head = "a".repeat(40);
    const db = await world(t, { 1: { github: "OPEN", row: { state: "asking", goal: "merge", started: by, approved: by, acceptedHead: head } } });
    const task = await insertTask(db, { item: key(1), kind: "fix", scope: null, pushes: true, instruction: null, trigger: { parts: [1] }, requestedBy: null, headAtStart: head }, at(1));
    await moveTask(db, task.id, ["queued"], { state: "running", at: at(1) });
    const run = await insertRun(db, { taskId: task.id, try: 1, runner: { login: "maint", helper: null }, callId: null, workspaceId: null, claimedAt: at(1) });
    await addGateRecord(db, run.id, { at: at(2), turn: 1, result: { pass: false, step: "push", problems: [{ step: "push", code: "push-denied", detail: WORKFLOWS_REASON }] } });
    const cannot = { rule: "cannot-push" as const, detail: WORKFLOWS_REASON };
    await endRun(db, run.id, { end: "outcome", outcome: "failed", why: "Nothing was pushed", cannot }, { at: at(2) });
    await moveTask(db, task.id, ["running"], { state: "done", at: at(2), outcome: "failed", tries: 1 });
    const q = await db.write(() => insertQuestion(db, { item: key(1), kind: "cannot", text: "AutoCraft cannot push", recommendation: [], options: [], cause: { kind: "cannot", head, ...cannot, taskId: task.id }, taskId: task.id, askedAt: at(2), inbox: ["maint"] }));

    await saveSettings(db, [{ key: SETTINGS.coreV2.name, value: "0" }], "test");
    assert.equal(await onPermissionsChanged(db, TEST_OWNER, ["app"], at(5)), 0, "the core off: nothing is sent");
    assert.equal((await loadQuestion(db, q.id))?.state, "open");

    await saveSettings(db, [{ key: SETTINGS.coreV2.name, value: "1" }], "test");
    assert.equal(await onPermissionsChanged(db, TEST_OWNER, ["app"], at(10)), 1);
    assert.equal((await loadQuestion(db, q.id))?.state, "withdrawn", "the refusal's cause is gone");
    const row = await loadItemRow(db, key(1));
    assert.notEqual(row?.state, "asking");
    assert.ok(row?.triesSince && row.triesSince > at(2), "the tries start again after the question");
  } finally {
    await t.close();
  }
});

test("a PR text the mirror sees saying it depends on another tracked repo's PR links them, and the other PR, which nobody started, asks the dependant's people", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const db = await world(t, { 1: { github: "OPEN", row: { state: "working", goal: "merge", started: by, approved: by, acceptedHead: "a".repeat(40) } } });
    const { queryDb } = await import("../src/db/query-db.ts");
    const q = queryDb(db);
    await q.run(q.k.insertInto("main.tracked_repos").values({ name: "lib", added_by: "op", added_at: START, pipeline: 1 }));
    await q.run(q.k.insertInto("main.repos").values({ name: "lib", owner: TEST_OWNER, default_branch: "main", visibility: "public" }).onConflict((oc) => oc.column("name").doUpdateSet({ owner: TEST_OWNER })));
    await reloadRepoOwners(db);
    await q.run(q.k.insertInto("main.items").values({ repo: "lib", number: 7, kind: "pr", state: "OPEN", title: "PR 7", author: "someone", head_oid: "c".repeat(40), head_ref: "b7", head_repo: `${TEST_OWNER}/lib`, base_ref: "main", created_at: START, updated_at: START }));
    await ensureItemRow(db, { repo: "lib", number: 7 }, "pr", START);
    // The dependant's starter has write access to the upstream repo, so the question reaches their inbox.
    await q.run(q.k.insertInto("main.access").values({ login: "maint", role: "maintainer" }).onConflict((oc) => oc.column("login").doNothing()));
    await q.run(q.k.insertInto("main.repo_permissions").values({ login: "maint", repo: "lib", permission: "write", checked_at: START }));

    const { emitMirrorChanges, mirrorBefore } = await import("../src/mirror-events.ts");
    await db.write(async () => {
      const before = await mirrorBefore(db, [key(1)]);
      await q.run(q.k.updateTable("main.items").set({ body: "Depends on lib#7.", updated_at: at(1) }).where("repo", "=", "app").where("number", "=", 1));
      await emitMirrorChanges(db, [key(1)], before);
    });
    const { loadLinks } = await import("../src/data/deps/index.ts");
    assert.deepEqual((await loadLinks(db, [key(1)])).from.get("app#1")?.map((l) => `${l.on.repo}#${l.on.number}:${l.source}`), ["lib#7:body"]);
    const lib7 = await loadItemRow(db, { repo: "lib", number: 7 });
    assert.equal(lib7?.state, "asking", "the links-changed event reached the PR it depends on");
    const asked = (await q.all(q.k.selectFrom("main.questions").select(["kind", "inbox"]).where("repo", "=", "lib").where("number", "=", 7)))[0];
    assert.equal(asked?.kind, "recommendation");
    assert.deepEqual(JSON.parse(asked!.inbox), ["maint"], "in the inbox of the dependant's starter, who may answer it");
  } finally {
    await t.close();
  }
});

test("a sweep a restart interrupted goes on after the last item it saved, and its report counts the earlier run", async () => {
  const items = Array.from({ length: 60 }, (_, i) => key(i + 1));
  const row = (item: ItemKey) => ({ item, state: "asking", wait: null }) as unknown as ItemRow;
  const rerun: number[] = [];
  let stopAt = 40;
  const deps: Partial<SweepDeps> = {
    liftPostMergeTrips: async () => [], rowsOffMirror: async () => [], strandedTasks: async () => ({ stranded: [], pendingEnd: new Set() }), liveRuns: async () => [], restingRowsWithWork: async () => [],
    openItemsWithoutRow: async () => [], ensureItemRows: async () => [] as never, mergeCallsLive: async (_db, s) => s.map(() => false),
    itemsInStates: async (_db, _states, o) => items.filter((k) => !o?.after || k.number > o.after.number).slice(0, o?.limit ?? 200),
    loadItemRows: async (_db, page) => new Map(page.map((k) => [`${k.repo}#${k.number}`, row(k)])),
    liveTasksMany: async () => new Map(), openQuestionsOf: async () => new Map(),
    recheckItem: async (_db, item) => {
      if (item.number === stopAt) throw new JobEndedError(1);
      rerun.push(item.number);
      const missed = item.number === 3;
      return { after: missed ? "idle" : "asking", next: missed ? { type: "done", state: "idle" } : { type: "ask" } } as never;
    },
  };
  const db = { together: <T>(f: () => Promise<T>) => f() } as unknown as Db;
  let saved: SweepCursor | null = null;
  await assert.rejects(sweep(db, at(10), deps, { save: async (c) => { saved = structuredClone(c); } }));
  assert.ok(saved, "the interrupted run saved how far it got");
  const from = saved as SweepCursor;
  stopAt = 0;
  rerun.length = 0;
  const r = await sweep(db, at(12), deps, { from, save: async () => {} });
  assert.ok(rerun.every((n) => n > from.after.number), "nothing before the cursor runs again");
  assert.deepEqual([...new Set([...Array.from({ length: from.after.number }, (_, i) => i + 1), ...rerun])].length, items.length, "every item is re-run");
  assert.equal(r.checked, items.length, "the report counts the earlier run's re-runs");
  assert.deepEqual(r.corrected.map((c) => c.item.number), [3], "and keeps its corrections");
});

test("the job's time slice ends a page's round: the items it gave no step are neither faults nor re-run, and the next sweep starts at the first of them", async () => {
  const items = Array.from({ length: 6 }, (_, i) => key(i + 1));
  const row = (item: ItemKey) => ({ item, state: "asking", wait: null, version: 1 }) as unknown as ItemRow;
  let late = false;
  const deps: Partial<SweepDeps> = {
    liftPostMergeTrips: async () => [], rowsOffMirror: async () => [], strandedTasks: async () => ({ stranded: [], pendingEnd: new Set() }), liveRuns: async () => [], restingRowsWithWork: async () => [],
    openItemsWithoutRow: async () => [], ensureItemRows: async () => [] as never, mergeCallsLive: async (_db, s) => s.map(() => false),
    itemsInStates: async (_db, _states, o) => items.filter((k) => !o?.after || k.number > o.after.number).slice(0, o?.limit ?? 200),
    loadItemRows: async (_db, page) => new Map(page.map((k) => [`${k.repo}#${k.number}`, row(k)])),
    liveTasksMany: async () => new Map(), openQuestionsOf: async () => new Map(),
    preloadFactsMany: async () => ({ facts: new Map(), pre: {} }) as never,
    // Items 2, 4 and 6 would write; the slice ends after the round stepped 2.
    dryRecheck: async (_db, item) => (item.number % 2 ? ({ after: "asking", before: "asking", next: { type: "ask" }, changed: false }) as never : null),
    recheckRound: async (_db, todo, _at, stop) => {
      const out = new Map();
      for (const item of todo) {
        if (item.number > 2 && stop && (await stop())) break;
        out.set(`${item.repo}#${item.number}`, { ok: true, reduced: { item, before: "asking", after: "asking", next: { type: "ask" }, changed: false } });
        late = true;
      }
      return out;
    },
  };
  const db = { together: <T>(f: () => Promise<T>) => f() } as unknown as Db;
  const r = await sweep(db, at(10), deps, { timeUp: async () => late });
  assert.deepEqual(r.violations.filter((v) => v.invariant === "reduce"), [], "an item the round gave no step is no fault");
  assert.equal(r.resumeAfter?.number, 3, "the next sweep starts at item 4, the first the round left");
  assert.equal(r.checked, 3, "items 1 to 3 were re-run");
});

test("an item whose step throws is reported and skipped: the sweep applies the other mirror ends and re-runs every other item", async () => {
  const items = [key(1), key(2), key(3)];
  const row = (item: ItemKey) => ({ item, state: "asking", wait: null }) as unknown as ItemRow;
  const rerun: number[] = [], ended: number[] = [];
  const deps: Partial<SweepDeps> = {
    liftPostMergeTrips: async () => [], strandedTasks: async () => ({ stranded: [], pendingEnd: new Set() }), liveRuns: async () => [], restingRowsWithWork: async () => [],
    openItemsWithoutRow: async () => [], ensureItemRows: async () => [] as never, mergeCallsLive: async (_db, s) => s.map(() => false),
    rowsOffMirror: async () => [10, 11].map((n) => ({ item: key(n), state: "idle", github: "MERGED", mergedBy: null, updatedAt: null })) as never,
    reduceItem: async (_db, event) => {
      if (event.item.number === 10) throw new TypeError("Cannot read properties of undefined (reading 'length')");
      ended.push(event.item.number);
      return { after: "merged" } as never;
    },
    itemsInStates: async (_db, _states, o) => items.filter((k) => !o?.after || k.number > o.after.number).slice(0, o?.limit ?? 200),
    loadItemRows: async (_db, page) => new Map(page.map((k) => [`${k.repo}#${k.number}`, row(k)])),
    liveTasksMany: async () => new Map(), openQuestionsOf: async () => new Map(),
    recheckItem: async (_db, item) => {
      if (item.number === 1) throw new Error("facts unreadable");
      rerun.push(item.number);
      return { after: "asking", next: { type: "ask" } } as never;
    },
  };
  const db = { together: <T>(f: () => Promise<T>) => f() } as unknown as Db;
  const r = await sweep(db, at(10), deps);
  assert.deepEqual(ended, [11], "the mirror end after the failing one is applied");
  assert.deepEqual(rerun, [2, 3], "the items after the failing one are re-run");
  assert.deepEqual(r.violations.filter((v) => v.invariant === "reduce").map((v) => v.item.number).sort((a, b) => a - b), [1, 10], "each failure is reported");
});

test("a PR the mirror sees for the first time links the open PRs whose text already named it, by number and link, and not a longer number", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const db = await world(t, { 1: { github: "OPEN", row: {} }, 2: { github: "OPEN", row: {} } });
    const { queryDb } = await import("../src/db/query-db.ts");
    const q = queryDb(db);
    await q.run(q.k.insertInto("main.tracked_repos").values({ name: "lib", added_by: "op", added_at: START, pipeline: 1 }));
    await q.run(q.k.insertInto("main.repos").values({ name: "lib", owner: TEST_OWNER, default_branch: "main", visibility: "public" }).onConflict((oc) => oc.column("name").doUpdateSet({ owner: TEST_OWNER })));
    await reloadRepoOwners(db);
    await q.run(q.k.updateTable("main.items").set({ body: `Depends on https://github.com/${TEST_OWNER}/lib/pull/7 for the renderer.` }).where("repo", "=", "app").where("number", "=", 1));
    await q.run(q.k.updateTable("main.items").set({ body: "Depends on lib#70." }).where("repo", "=", "app").where("number", "=", 2));
    await q.run(q.k.insertInto("main.items").values({ repo: "lib", number: 7, kind: "pr", state: "OPEN", title: "PR 7", author: "someone", head_oid: "c".repeat(40), head_ref: "b7", head_repo: `${TEST_OWNER}/lib`, base_ref: "main", created_at: START, updated_at: START }));
    await ensureItemRow(db, { repo: "lib", number: 7 }, "pr", START);

    const { relinkAfterMirror } = await import("../src/deps/links.ts");
    await relinkAfterMirror(db, { relinked: [], firstSeen: [{ repo: "lib", number: 7 }], heads: [], unmerged: [], moved: [] }, at(1));
    const { loadLinks } = await import("../src/data/deps/index.ts");
    const from = (await loadLinks(db, [key(1), key(2)])).from;
    assert.deepEqual(from.get("app#1")?.map((l) => `${l.on.repo}#${l.on.number}:${l.source}`), ["lib#7:body"]);
    assert.equal(from.get("app#2")?.length ?? 0, 0, "lib#70 does not name lib#7");
  } finally {
    await t.close();
  }
});

test("an issue whose text depends on an open issue waits for it: it starts once that closes as completed, asks once when it closes as not planned, and goes on when the line leaves its text", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    // 11 depends on 10, 13 on 12, 15 on 14; 16 only mentions 14 in prose.
    const issue = (body?: string) => ({ github: "OPEN" as const, row: {}, kind: "issue" as const, ...(body ? { body } : {}) });
    const db = await world(t, {
      10: issue(), 11: issue("Part of the series.\n\nDepends on #10"), 12: issue(), 13: issue("## Depends on\n\n- #12\n\n## Notes\nnone"),
      14: issue(), 15: issue("Blocked by #14, #10"), 16: issue("This is like #14, it depends on how #14 goes."),
    });
    const { queryDb } = await import("../src/db/query-db.ts");
    const q = queryDb(db);
    const { emitMirrorChanges, mirrorBefore } = await import("../src/mirror-events.ts");
    /** A mirror write of issue `n`, as the sync makes it: the events commit with it. */
    const mirror = async (n: number, set: { body?: string; state?: string; state_reason?: string | null }, when: string): Promise<void> => {
      await db.write(async () => {
        const before = await mirrorBefore(db, [key(n)]);
        await q.run(q.k.updateTable("main.items").set({ ...set, ...(set.state === "CLOSED" ? { closed_at: when } : {}), updated_at: when }).where("repo", "=", "app").where("number", "=", n));
        await emitMirrorChanges(db, [key(n)], before);
      });
    };
    const live = async (n: number) => (await q.all(q.k.selectFrom("main.tasks").select(["kind", "state"]).where("repo", "=", "app").where("number", "=", n).where("state", "in", ["queued", "running"])));
    // The texts were written before AutoCraft read them: an edit the mirror sees finds their links.
    for (const n of [11, 13, 15, 16]) await mirror(n, { body: `${(await q.get(q.k.selectFrom("main.items").select("body").where("repo", "=", "app").where("number", "=", n)))!.body}\n` }, at(1));
    const start = async (n: number, when: string) => emit(db, { item: key(n), at: when, key: `command:${n}:${when}`, kind: "command", by: { ...by, at: when }, text: "review", commands: [{ word: "review" }] });
    for (const n of [11, 13, 15, 16]) await start(n, at(2));

    for (const n of [11, 13, 15]) {
      const row = await loadItemRow(db, key(n));
      assert.equal(row?.state, "waiting", `#${n} waits for its dependency`);
      assert.equal(row?.wait?.kind, "item");
      assert.equal((row?.wait?.detail as { why?: string }).why, "blocker");
      assert.deepEqual(await live(n), [], `#${n} runs no task while it waits`);
    }
    assert.ok((await live(16)).length > 0, "a mention in prose holds nothing");

    // 10 closes as completed: 11 starts its review.
    await mirror(10, { state: "CLOSED", state_reason: "COMPLETED" }, at(3));
    assert.ok((await live(11)).length > 0, "the dependant starts once its dependency closed as completed");
    assert.equal((await loadItemRow(db, key(15)))?.state, "waiting", "one of two dependencies landing leaves the other waited on");

    // 12 closes as not planned: 13 asks its maintainers once, and starts nothing.
    await mirror(12, { state: "CLOSED", state_reason: "NOT_PLANNED" }, at(4));
    const r13 = await loadItemRow(db, key(13));
    assert.equal(r13?.state, "asking");
    const asked = await q.all(q.k.selectFrom("main.questions").select(["kind", "cause", "state"]).where("repo", "=", "app").where("number", "=", 13));
    assert.equal(asked.length, 1, "one question");
    assert.equal(JSON.parse(asked[0]!.cause).rule, "upstream-closed");
    assert.deepEqual(await live(13), []);

    // The line leaves 15's text: nothing holds it any more.
    await mirror(15, { body: "No dependency now." }, at(5));
    assert.ok((await live(15)).length > 0, "a dependency removed from the text releases the item");
  } finally {
    await t.close();
  }
});

test("a search page's reviewer verdict for an item the mirror already holds reaches the core like a full write's", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    // A refusal only a person's review clears: an approval the mirror stores ends it.
    const refused = { head: "a".repeat(40), at: START, reason: "a required review is missing", canClear: false };
    const db = await world(t, { 1: { github: "OPEN", row: { state: "working", goal: "review", started: by, mergeRefused: refused } } });
    assert.ok((await loadItemRow(db, key(1)))?.mergeRefused, "the refusal is held");
    const { syncBySearch } = await import("../src/mirror.ts");
    const { HOME_OWNER_KEY } = await import("../src/owners.ts");
    await saveSettings(db, [{ key: HOME_OWNER_KEY, value: TEST_OWNER }], "test");
    await reloadRepoOwners(db);
    const { saveGates } = await import("../src/data/mirror/checks.ts");
    const { gateRow, writerReviews } = await import("../src/merge/writer-reviews.ts");
    const opinion = (state: string) => ({ id: "R1", author: { login: "dana" }, authorAssociation: "MEMBER", createdAt: START, submittedAt: START, state });
    await saveGates(db, [gateRow("app", 1, writerReviews([opinion("CHANGES_REQUESTED")]), at(1))]);
    // The item is stored at the update time the page shows, so it is held: its row is not written, but its review reading is.
    const node = { __typename: "PullRequest", repository: { name: "app", owner: { login: TEST_OWNER } }, number: 1, title: "PR 1", updatedAt: START, state: "OPEN", mergeable: null, reviewDecision: null,
      commits: { nodes: [] }, latestOpinionatedReviews: { totalCount: 1, nodes: [opinion("APPROVED")] } };
    const c = { spent: 0, remaining: 5000 as number | null, async query() { return { search: { issueCount: 1, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [node] } }; } };
    await syncBySearch(db, c as never, ["app"], at(-60), at(60).replace(/\.\d+Z$/, "Z"), []);
    assert.equal((await loadItemRow(db, key(1)))?.mergeRefused, null, "the core heard the approval");
  } finally {
    await t.close();
  }
});
