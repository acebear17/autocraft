// Writer-lock domains on Postgres (src/db/domains.ts): with `writer_lock_domains` unset a declared write takes the writer
// lock exclusive as before; with a class enabled, declared writes of different domains run at once and wait for the same
// domain and for undeclared writes; a deadlock is retried, a nested write under other domains throws, and code that reaches
// state outside its domains runs again under the writer lock. Random histories on 4 connections run the item core's write
// paths under `item` domains and check the item invariants after each round (CONCURRENT_SEED picks another history). The
// job queue's writes under `jobs` keep one running job per clash and one queued copy of a job; the `calls`, `merge`,
// `workspace`, `gh-pace` and `stream` classes keep their own compare-and-sets and orders; with every class enabled, writes
// of one class nested in another's join it or run again under the writer lock. Runs only against a server
// (AUTOCRAFT_TEST_PG_URL).
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Db } from "./helpers/raw-db.ts";
import { isLockTimeout } from "../src/db/errors.ts";
import { domainLocks, envDomain, forgetDomainSetting, itemDomain, JOBS_DOMAIN, mergeDomain, paceDomain, streamDomain, WORKSPACE_SLOTS } from "../src/db/domains.ts";
import { openBurst, recordCarLanded, releaseEjection } from "../src/data/merge/train.ts";
import { writeItemNode } from "../src/mirror.ts";
import { claimCliJob, claimJob, enqueueJobs, loadJobs, type NewJob } from "../src/data/jobs/index.ts";
import { takeWriteLockTimes } from "../src/db/lock-stats.ts";
import { defaultWriteMode } from "../src/db/write-mode.ts";
import { tripStage, resumeTrips } from "../src/data/control/trips.ts";
import { reduceItem, recheckItem, type ReduceDeps } from "../src/item/reduce.ts";
import { reviewFacts, ownEdges, workspaceSlotFree } from "../src/item/facts.ts";
import { loadItemRow, openQuestion, writeItemRow } from "../src/data/item/index.ts";
import { isFenced, setFence } from "../src/db/fence.ts";
import { takeLease } from "../src/db/leader.ts";
import { endRun, insertRun, insertTask, moveTask, tasksOf, triesAt, runsOf } from "../src/data/task/index.ts";
import { claim as claimTask } from "../src/runner/core-steps.ts";
import { createEnv } from "../src/build/envs.ts";
import { claimRun, claimTasks, createTasks } from "../src/data/build/tasks-write.ts";
import { beginWrite, paceRoom } from "../src/data/control/audit.ts";
import { loadCoreHealth } from "../src/runner/core-health.ts";
import type { Facts, ItemEvent, ItemKey } from "../src/item/contract.ts";
import type { Command } from "../src/commands/contract.ts";
import type { RunEnd, Task } from "../src/task/contract.ts";
import { enqueue, runOutbox, type EffectSender } from "../src/effects/outbox.ts";
import type { Effect } from "../src/effects/contract.ts";
import { rowViolations } from "./sim/property.ts";
import { rng } from "./sim/generate.ts";
import { needsPg, testDatabase } from "./test-db.ts";
import { queryDb } from "../src/db/query-db.ts";
import { savePick } from "../src/data/runners/picks.ts";
import { submitLease } from "../src/data/runners/calls-submit.ts";
import { withdrawCalls, withdrawItemCalls, withdrawWorkCalls } from "../src/data/runners/calls-queue.ts";
import { endJob } from "../src/runner/lifecycle.ts";
import { request } from "../src/commands/request.ts";
import { sha256hex } from "../src/data/runners/calls-shared.ts";
import type { LiveLease } from "../src/data/runners/types.ts";
import { seedCall, seedRunners } from "./data/runners-helpers.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/**
 * Serializable writes (AUTOCRAFT_PG_WRITE_MODE=serializable, src/db/write-mode.ts) take no writer or domain lock: the
 * assertions on those locks and on the waits they cause run in lock mode only; the outcomes are checked in both modes.
 */
const SERIALIZABLE = defaultWriteMode() === "serializable";
const LOCK_ONLY = SERIALIZABLE && "about the writer and domain locks, which serializable writes do not take";
/** Stores the setting and drops this process's cached reading of it, which would otherwise last up to DOMAINS_TTL_MS. */
async function setDomains(db: Db, v: string | null): Promise<void> {
  await (v === null
    ? db.prepare("DELETE FROM settings WHERE key = 'writer_lock_domains'").run()
    : db.prepare("INSERT INTO settings (key, value) VALUES ('writer_lock_domains', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(v));
  forgetDomainSetting();
}

/** Holds a write on `db` (under `locks`, or the writer lock) until `release` is called. */
function hold(db: Db, locks?: string[]): { release: () => void; done: Promise<unknown> } {
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; setTimeout(r, 30_000).unref(); });
  const done = db.write(async () => {
    await db.prepare("INSERT INTO t (v) VALUES ('held')").run();
    await held;
  }, locks ? { locks } : {});
  return { release, done };
}

/** The mode of the writer lock that sessions of this database hold now: ExclusiveLock or ShareLock, one entry per holder. */
async function writerModes(db: Db): Promise<string[]> {
  const rows = await db.prepare(`SELECT mode FROM pg_locks WHERE locktype = 'advisory' AND granted AND objsubid = 1
    AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
    AND classid = ${Math.floor(0x61637772 / 2 ** 32)} AND objid = ${0x61637772 % 2 ** 32}`).all();
  return rows.map((r: { mode?: unknown }) => String(r.mode));
}

const SCHEMA = "CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE t (v TEXT); CREATE TABLE r (id INTEGER PRIMARY KEY, v INTEGER)";
const A = "item:org/app#1", B = "item:org/app#2";

test("writer_lock_domains unset keeps every write under the writer lock exclusive; `item` lets other items' writes run at once and `none` takes it back", { skip: needsPg || LOCK_ONLY }, async () => {
  const t = await testDatabase(SCHEMA);
  try {
    const [a, b] = [await t.open(), await t.open()];
    const quick = (locks?: string[]) => b.write(() => b.prepare("INSERT INTO t (v) VALUES ('b')").run(), { lockTimeoutMs: 300, ...(locks && { locks }) });

    let h = hold(a, [A]);
    await sleep(100);
    assert.deepEqual(await writerModes(b), ["ExclusiveLock"], "unset: the declared write holds the writer lock exclusive");
    await assert.rejects(quick([B]), isLockTimeout, "unset: another item's write waits");
    h.release();
    await h.done;
    await a.write(() => a.write(async () => undefined, { locks: [B] }), { locks: [A] });

    await setDomains(b, "item");
    h = hold(a, [A]);
    await sleep(100);
    assert.deepEqual(await writerModes(b), ["ShareLock"]);
    await quick([B]);
    await assert.rejects(quick([A]), isLockTimeout, "the same item's write waits");
    await assert.rejects(quick(), isLockTimeout, "an undeclared write waits for a declared one");
    await assert.rejects(quick([A, "merge:org/app"]), isLockTimeout, "a write naming a class not enabled takes the writer lock exclusive and waits");
    h.release();
    await h.done;

    h = hold(a);
    await sleep(100);
    await assert.rejects(quick([B]), isLockTimeout, "a declared write waits for an undeclared one");
    h.release();
    await h.done;

    await setDomains(b, "none");
    h = hold(a, [A]);
    await sleep(100);
    await assert.rejects(quick([B]), isLockTimeout, "none: back to one writer at a time");
    h.release();
    await h.done;
  } finally {
    await t.close();
  }
});

test("a declared write runs again after a deadlock; a nested write under other domains throws; one that reaches state outside its domains runs again under the writer lock", { skip: needsPg }, async () => {
  const t = await testDatabase(SCHEMA);
  try {
    const [a, b] = [await t.open(), await t.open()];
    await setDomains(a, "item");
    await a.prepare("INSERT INTO r (id, v) VALUES (1, 0), (2, 0)").run();
    takeWriteLockTimes();

    // Two items' writes lock two rows in opposite orders: the server ends one as a deadlock, which runs again after the other.
    let arrived = 0;
    let both!: () => void;
    const met = new Promise<void>((r) => { both = r; });
    const tries = { a: 0, b: 0 };
    // One of the two runs again, once, READ COMMITTED under its domain in both modes.
    const ranAgain = (n: number) => assert.ok(n === 3 && takeWriteLockTimes().domainRetries === 1, `one of the two ran again, once (${n} tries)`);
    const crosswise = (db: Db, name: "a" | "b", first: number, second: number, locks: string[]) => db.write(async () => {
      tries[name]++;
      await db.prepare("UPDATE r SET v = v + 1 WHERE id = ?").run(first);
      if (tries[name] === 1) {
        if (++arrived === 2) both();
        await met;
      }
      await db.prepare("UPDATE r SET v = v + 1 WHERE id = ?").run(second);
    }, { locks });
    await Promise.all([crosswise(a, "a", 1, 2, [A]), crosswise(b, "b", 2, 1, [B])]);
    ranAgain(tries.a + tries.b);
    assert.deepEqual((await a.prepare("SELECT v FROM r ORDER BY id").all()).map((r) => Number(r.v)), [2, 2], "both committed once");

    // The same, with the deadlock caught where it happens: the aborted transaction still runs again.
    arrived = 0;
    const met2 = new Promise<void>((r) => { both = r; });
    const tries2 = { a: 0, b: 0 };
    const caught = (db: Db, name: "a" | "b", first: number, second: number, locks: string[]) => db.write(async () => {
      tries2[name]++;
      await db.prepare("UPDATE r SET v = v + 1 WHERE id = ?").run(first);
      if (tries2[name] === 1) {
        if (++arrived === 2) both();
        await met2;
      }
      try { await db.prepare("UPDATE r SET v = v + 1 WHERE id = ?").run(second); } catch { /* caught */ }
      await db.prepare("INSERT INTO t (v) VALUES ('after')").run().catch(() => undefined);
    }, { locks });
    await Promise.all([caught(a, "a", 1, 2, [A]), caught(b, "b", 2, 1, [B])]);
    ranAgain(tries2.a + tries2.b);
    assert.deepEqual((await a.prepare("SELECT v FROM r ORDER BY id").all()).map((r) => Number(r.v)), [4, 4], "both committed once, the caught deadlock's run again");

    await assert.rejects(a.write(() => a.write(async () => undefined, { locks: [B] }), { locks: [A] }), /inside a transaction under the domains/);
    await a.write(async () => {
      await a.write(() => a.prepare("INSERT INTO t (v) VALUES ('same')").run(), { locks: [A] });
      await a.write(() => a.prepare("INSERT INTO t (v) VALUES ('undeclared')").run());
    }, { locks: [A] });

    // In serializable mode the second run is a serializable write, which holds no writer lock.
    const modes: string[][] = [];
    await a.write(async () => {
      if (!SERIALIZABLE) modes.push(await writerModes(b));
      await a.prepare("INSERT INTO t (v) VALUES ('restarted')").run();
      // Caught on the way, it still restarts the transaction.
      try { a.requireWriter("a test's shared state"); } catch { /* caught */ }
    }, { locks: [A] });
    if (!SERIALIZABLE) assert.deepEqual(modes, [["ShareLock"], ["ExclusiveLock"]], "the second run holds the writer lock exclusive");
    assert.equal(Number((await a.prepare("SELECT count(*) AS n FROM t WHERE v = 'restarted'").get())!.n), 1, "the first run rolled back");
    assert.equal(takeWriteLockTimes().domainRestarts, 1);
  } finally {
    await t.close();
  }
});

test("a serializable write that joins a declared write runs again with its domain taken first, so it reads that write's commit; its site's later writes take a site-wide domain up front, never one item's", { skip: needsPg || (!SERIALIZABLE && "serializable mode only") }, async () => {
  const t = await testDatabase(SCHEMA);
  try {
    const [a, b] = [await t.open(), await t.open()];
    await setDomains(a, "item,jobs");
    await a.prepare("INSERT INTO r (id, v) VALUES (1, 0)").run();
    let release!: () => void;
    let begun!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const began = new Promise<void>((r) => (begun = r));
    // The declared write adds 10 under the item's domain and holds it.
    const declared = a.write(async () => {
      await a.prepare("UPDATE r SET v = v + 10 WHERE id = 1").run();
      begun();
      await held;
    }, { locks: [A] });
    await began;
    let tries = 0;
    // Reads v, then joins a write under `key` that records what it read in another table: nothing it writes conflicts with
    // the declared write, so only the domain taken before its snapshot makes it read the commit.
    const copy = (key: string) => b.write(async () => {
      tries++;
      const v = Number((await b.prepare("SELECT v FROM r WHERE id = 1").get())!.v);
      release();
      await b.write(() => b.prepare("INSERT INTO t (v) VALUES (?)").run(String(v)), { locks: [key] });
    });
    const run = async (key: string): Promise<number> => {
      tries = 0;
      await copy(key);
      return tries;
    };
    await Promise.all([declared, copy(A)]);
    assert.equal(tries, 2, "it ran again once");
    assert.equal(await run(A), 2, "one item's domain is not taken up front by the site's next write");
    assert.equal(await run(JOBS_DOMAIN), 2);
    assert.equal(await run(JOBS_DOMAIN), 1, "the site's next write took the job queue's domain up front");
    assert.deepEqual((await a.prepare("SELECT v FROM t ORDER BY v").all()).map((r) => r.v), ["10", "10", "10", "10"], "each read the declared write's commit");
  } finally {
    await t.close();
  }
});

test("a serializable write runs again once per join it did not take first: a declared one of a class left out, and one joining two keys of one lock", { skip: needsPg || (!SERIALIZABLE && "serializable mode only") }, async () => {
  const t = await testDatabase(SCHEMA);
  try {
    const a = await t.open();
    await a.prepare("INSERT INTO r (id, v) VALUES (1, 0)").run();
    let tries = 0;
    const once = async (write: () => Promise<unknown>): Promise<number> => {
      tries = 0;
      await write();
      return tries;
    };
    const step = async () => {
      if (++tries > 4) throw new Error("the write keeps running again");
      await a.prepare("UPDATE r SET v = v + 1 WHERE id = 1").run();
    };
    // `item` is not enabled, so the declared write runs SERIALIZABLE and takes the job queue's domain first once it joined it.
    await setDomains(a, "jobs");
    assert.equal(await once(() => a.write(async () => {
      await step();
      await a.write(() => a.prepare("INSERT INTO t (v) VALUES ('jobs')").run(), { locks: [JOBS_DOMAIN] });
    }, { locks: [A] })), 2);
    // Two item keys whose hashes collide take one lock: holding it covers a join of either.
    const [c1, c2] = ["item:org/app#21748", "item:org/app#312006"];
    assert.equal(domainLocks([c1, c2]).length, 1, "the keys share a lock");
    await setDomains(a, "item");
    assert.equal(await once(() => a.write(async () => {
      await step();
      await a.write(() => a.prepare("INSERT INTO t (v) VALUES ('c1')").run(), { locks: [c1] });
      await a.write(() => a.prepare("INSERT INTO t (v) VALUES ('c2')").run(), { locks: [c2] });
    })), 2);
  } finally {
    await t.close();
  }
});

test("a serializable write that took a domain first and committed by a batch releases it: a declared write of that domain runs next", { skip: needsPg || (!SERIALIZABLE && "serializable mode only") }, async () => {
  const t = await testDatabase(SCHEMA);
  try {
    const [a, b] = [await t.open(), await t.open()];
    await setDomains(a, "item");
    const qa = queryDb(a);
    let tries = 0;
    // Joins a batch under the item's domain, which commits the transaction: the second try holds the domain from before BEGIN.
    await a.write(async () => {
      tries++;
      await a.prepare("UPDATE r SET v = 1 WHERE id = 0").run();
      await qa.batch([(qa.k as any).insertInto("r").values({ id: tries, v: 1 })], { locks: [A], commit: true });
    });
    assert.equal(tries, 2, "it ran again with the domain taken first");
    await b.write(() => b.prepare("INSERT INTO r (id, v) VALUES (50, 1)").run(), { locks: [A], lockTimeoutMs: 1_000 });
  } finally {
    await t.close();
  }
});

test("a declared write that reaches state outside its domains runs again holding them: a declared write of the same domain waits for it", { skip: needsPg || (!SERIALIZABLE && "serializable mode only") }, async () => {
  const t = await testDatabase(SCHEMA);
  try {
    const [a, b] = [await t.open(), await t.open()];
    await setDomains(a, "workspace");
    let tries = 0;
    let other = "";
    await a.write(async () => {
      tries++;
      if (tries === 1) a.requireWriter("a test's shared state");
      try {
        await b.write(() => b.prepare("INSERT INTO r (id, v) VALUES (7, 7)").run(), { locks: [WORKSPACE_SLOTS], lockTimeoutMs: 300 });
        other = "ran beside it";
      } catch (e) {
        other = isLockTimeout(e) ? "waited" : String(e);
      }
    }, { locks: [WORKSPACE_SLOTS] });
    assert.deepEqual([tries, other], [2, "waited"]);
  } finally {
    await t.close();
  }
});

// ---- random histories on the item core ----------------------------------------------------------------------------------

test("a declared write waiting for its domain holds no writer lock: an exclusive writer and another domain's write run meanwhile", { skip: needsPg || LOCK_ONLY }, async () => {
  const t = await testDatabase(SCHEMA);
  try {
    const [a, b, c] = [await t.open(), await t.open(), await t.open()];
    await setDomains(a, "item");
    // Domain A held on its own, as a declared write holds it while it waits for the writer lock: the waiter below then waits
    // for the domain alone, with only the writer lock left to take after it.
    const [lock] = domainLocks([A]);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; setTimeout(r, 30_000).unref(); });
    const domainHeld = a.write(async () => { await a.prepare(`SELECT pg_advisory_xact_lock(${lock!.k1}, ${lock!.k2})`).get(); await gate; }, { rows: true });
    await sleep(100);
    const waiter = b.write(() => b.prepare("INSERT INTO t (v) VALUES ('waiter')").run(), { locks: [A] });
    assert.equal(await Promise.race([waiter.then(() => true, () => true), sleep(200).then(() => false)]), false, "the declared write waits for its domain");
    assert.deepEqual(await writerModes(c), [], "while it waits it holds no writer lock");
    await c.write(() => c.prepare("INSERT INTO t (v) VALUES ('exclusive')").run(), { lockTimeoutMs: 1_000 });
    await c.write(() => c.prepare("INSERT INTO t (v) VALUES ('other item')").run(), { locks: [B], lockTimeoutMs: 1_000 });
    release();
    await Promise.all([domainHeld, waiter]);
    assert.deepEqual((await c.prepare("SELECT v FROM t ORDER BY v").all()).map((r) => String(r.v)), ["exclusive", "other item", "waiter"]);
  } finally {
    await t.close();
  }
});

const REPO = "org/app";
const T0 = "2026-12-01T10:00:00.000Z";
const key = (n: number): ItemKey => ({ repo: REPO, number: n });
const ITEMS = 4;
const WORKERS = 4;
const ROUNDS = 8;
const MOVES = 6;

/**
 * Facts from the real item, task and question tables, with GitHub, CI and resources fixed (an open PR at h1, green CI, a ready
 * runner, free pods), so the real next() and the real writes run with no mirror.
 */
const deps: Partial<ReduceDeps> = {
  itemKindOf: async () => "pr",
  emit: async () => {},
  loadFacts: async (db, item, now) => {
    const row = await loadItemRow(db, item);
    if (!row) return null;
    const head = "h1";
    const tasks = await tasksOf(db, item);
    const live = tasks.filter((x) => x.state === "queued" || x.state === "running");
    const pushing = live.find((x) => x.pushes);
    const released = (await loadCoreHealth(db)).releasedAt;
    const route = { first: null, ready: true };
    return {
      kind: "pr", item, row, now, question: await openQuestion(db, item), ...(released !== undefined && { released }),
      live: { pushing: pushing ? { task: pushing, claimed: pushing.state === "running" } : null, readOnly: live.filter((x) => !x.pushes).map((x) => ({ task: x, claimed: x.state === "running" })) },
      tries: await triesAt(db, item, head, row.triesSince, released ?? null),
      runner: { review: route, fix: route, "ci-fix": route, conflict: route, implement: route, do: route }, ownRunners: {}, repins: {},
      pods: { workspace: true, build: true }, paused: {}, infra: {},
      github: { state: "open", draft: false, head, base: "main", defaultBranch: "main", defaultHead: null, author: "alice", authorActiveAt: null, fork: false, maintainerCanModify: true },
      landing: { to: "branch", why: null, resolution: null },
      redMain: null,
      ci: { head, state: "green", total: 1, running: 0, failing: [], failingChecks: [], failingRunIds: [], transient: false, rerunsAtHead: 0, noNewFailures: true, forkRunsAwaiting: false, forkApprovalRefused: null, touchesWorkflows: false },
      review: reviewFacts(row, head, tasks, ownEdges([], tasks)),
      merge: { batch: null, place: null, mergeable: "mergeable", inFlight: null, refused: null, approverCanWrite: true, humanRule: null, ejected: null },
    } satisfies Facts;
  },
};

/** A task step's claim (src/runner/core-steps.ts claim), undeclared as there: the task running, its run, and the item working. */
async function claim(db: Db, task: Task, at: string): Promise<boolean> {
  return await db.write(async () => {
    if (!(await moveTask(db, task.id, ["queued"], { state: "running", at }))) return false;
    const r = await insertRun(db, { taskId: task.id, try: task.tries + 1, runner: { login: "mira", helper: null }, callId: null, workspaceId: null, claimedAt: at });
    await reduceItem(db, { item: task.item, at, kind: "run-claimed", taskId: task.id, runId: r.id, runner: "mira" }, deps);
    return true;
  });
}

/** A run's end applied with it (core-steps finish), under the item's domain. */
async function finish(db: Db, task: Task, runId: number, end: RunEnd, at: string): Promise<boolean> {
  const event: ItemEvent = end.end === "infra"
    ? { item: task.item, at, kind: "run-lost", taskId: task.id, runId, layer: end.layer, error: end.error }
    : { item: task.item, at, kind: "run-ended", taskId: task.id, runId };
  return await db.write(async () => {
    // A pause before the writes, so transactions of different items overlap.
    await sleep(Math.random() * 4);
    if (!(await endRun(db, runId, end, { at }))) return false;
    await reduceItem(db, event, deps);
    return true;
  }, { locks: [itemDomain(task.item)] });
}

const COMMANDS: { text: string; commands: Command[] }[] = [
  { text: "review", commands: [{ word: "review" }] },
  { text: "merge", commands: [{ word: "merge", fullReview: false }] },
  { text: "hold", commands: [{ word: "hold" }] },
  { text: "resume", commands: [{ word: "resume" }] },
  { text: "ask why", commands: [{ word: "do", form: "read-only", instructions: "why?" }] },
  { text: "weight 8", commands: [{ word: "weight", weight: 8 }] },
];

type Row = Parameters<typeof rowViolations>[0];

/** The item invariants (test/sim/property.ts): the row's own, and I2, I4, I5, I10 and one open run per running task across tables. */
async function violations(db: Db): Promise<string[]> {
  const out: string[] = [];
  const rows = await db.prepare("SELECT repo, number, kind, state, goal, wait_kind, wait_ref, wait_since, wait_until, wait_detail, parked_kind, parked_by, parked_at, merge_started_head, red_main, updated_at FROM item_state").all() as Row[];
  const live = await db.prepare("SELECT id, repo, number, pushes, state FROM tasks WHERE state IN ('queued', 'running')").all() as { id: number; repo: string; number: number; pushes: number; state: string }[];
  const open = await db.prepare("SELECT task_id, count(*) AS n FROM task_runs WHERE ended_at IS NULL GROUP BY task_id").all() as { task_id: number; n: number }[];
  const openRuns = new Map(open.map((r) => [Number(r.task_id), Number(r.n)]));
  const questions = (await db.prepare("SELECT repo, number, cause FROM questions WHERE state = 'open'").all() as { repo: string; number: number; cause: string }[])
    .filter((x) => !(JSON.parse(x.cause) as { proposal?: unknown }).proposal);
  for (const r of rows) {
    const id = `${r.repo}#${r.number}`;
    for (const v of rowViolations(r)) out.push(`${id} ${v.invariant}: ${v.detail}`);
    const mine = live.filter((x) => x.repo === r.repo && Number(x.number) === Number(r.number));
    const claimed = mine.filter((x) => (openRuns.get(Number(x.id)) ?? 0) > 0).length;
    const qs = questions.filter((x) => x.repo === r.repo && Number(x.number) === Number(r.number)).length;
    if (r.state === "merged" || r.state === "closed") continue;
    if ((r.state === "working") !== (claimed > 0 || r.merge_started_head !== null)) out.push(`${id} I2: ${r.state} with ${claimed} claimed runs`);
    if ((r.state === "asking") !== (qs === 1)) out.push(`${id} I4: ${r.state} with ${qs} open questions`);
    if (r.state === "idle" && (mine.length > 0 || qs > 0)) out.push(`${id} I5: idle with ${mine.length} live tasks and ${qs} open questions`);
    if (mine.filter((x) => Number(x.pushes) === 1).length > 1) out.push(`${id} I10: more than one live pushing task`);
  }
  for (const x of live) {
    const n = openRuns.get(Number(x.id)) ?? 0;
    if (x.state === "queued" ? n > 0 : n > 1) out.push(`task ${x.id} ${x.state} with ${n} open runs`);
  }
  return out;
}

/** What a random history adds to its moves: the claim it uses, a further move, and work run alongside each round. */
type HistoryOptions = {
  domains: string;
  claim?: (db: Db, task: Task, at: string) => Promise<boolean>;
  /** A further move on `item`, chosen with the probability `extraShare`. */
  extra?: (db: Db, item: ItemKey, at: string, id: number) => Promise<void>;
  extraShare?: number;
  /** Runs on its own connection beside each round's moves; a throw fails the round. */
  alongside?: (db: Db, round: number) => Promise<void>;
};

/**
 * Random histories on 4 connections under `o.domains`: commands, claims, run ends, rechecks, undeclared writes and writes
 * that reach breaker trips, checking the item invariants after each round; then two claims of one task make one run.
 */
async function randomHistory(t: Awaited<ReturnType<typeof testDatabase>>, o: HistoryOptions): Promise<void> {
  const claimIt = o.claim ?? claim;
  const check = await t.open({ app: true });
  const workers: Db[] = [];
  for (let i = 0; i < WORKERS; i++) workers.push(await t.open({ app: true }));
  const side = o.alongside ? await t.open({ app: true }) : null;
  await check.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1') ON CONFLICT (key) DO UPDATE SET value = excluded.value").run();
  await setDomains(check, o.domains);
  takeWriteLockTimes();
  const g = rng(Number(process.env.CONCURRENT_SEED ?? 7));
  const random = () => g.float();
  const pick = <T>(xs: readonly T[]): T => g.pick(xs);
  let clock = Date.parse(T0);
  const now = () => new Date((clock += 1000)).toISOString();
  let moveId = 0;
  const errors: string[] = [];
  const by = (at: string) => ({ login: "mira", at, via: "github" as const });

  const move = async (db: Db): Promise<void> => {
    const item = key(1 + Math.floor(random() * ITEMS));
    const at = now();
    const r = random();
    const id = ++moveId;
    try {
      if (o.extra && random() < (o.extraShare ?? 0.15)) {
        await o.extra(db, item, at, id);
      } else if (r < 0.3) {
        const c = pick(COMMANDS);
        await reduceItem(db, { item, at, key: `comment:${id}`, kind: "command", by: by(at), commands: c.commands, text: c.text }, deps);
      } else if (r < 0.5) {
        // As the task step's routing reads it, before the claim: a queued task of an item whose hold is the runner wait.
        const row = await loadItemRow(db, item);
        const queued = (await tasksOf(db, item)).filter((x) => x.state === "queued");
        if (row?.state === "waiting" && row.wait?.kind === "runner" && queued.length) await claimIt(db, pick(queued), at);
      } else if (r < 0.75) {
        const running = (await tasksOf(db, item)).filter((x) => x.state === "running");
        if (!running.length) return;
        const task = pick(running);
        const run = (await runsOf(db, task.id)).find((x) => x.endedAt === null);
        if (!run) return;
        const end: RunEnd = random() < 0.4 ? { end: "infra", layer: "runner", error: "the job that ran it ended" }
          : task.pushes ? { end: "outcome", outcome: "failed", why: "the gate refused" }
          : { end: "outcome", outcome: "replied", result: { summary: "fine" } };
        await finish(db, task, run.id, end, at);
      } else if (r < 0.85) {
        await recheckItem(db, item, at, random() < 0.5 ? "sweep" : "recheck", { deps });
      } else if (r < 0.92) {
        // Undeclared, as most writes are: it waits for the declared ones and they wait for it.
        await db.write(() => recheckItem(db, item, at, "recheck", { deps }));
      } else {
        // State outside the item's domain: the write runs again under the writer lock exclusive.
        await db.write(async () => {
          await recheckItem(db, item, at, "recheck", { deps });
          if (random() < 0.5) await tripStage(db, [{ key: `merge:${REPO}`, reason: `test ${id}`, evidence: [], at }], { append: true });
          else await resumeTrips(db, [`merge:${REPO}`], "test");
        }, { locks: [itemDomain(item)] });
      }
    } catch (e) {
      errors.push(`move ${id} on ${item.number}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  for (let n = 1; n <= ITEMS; n++) await reduceItem(check, { item: key(n), at: now(), key: `comment:start-${n}`, kind: "command", by: by(T0), commands: [{ word: "review" }], text: "review" }, deps);
  // The most sessions holding the writer lock shared at once, sampled while the moves run.
  let peakShared = 0;
  for (let round = 1; round <= ROUNDS; round++) {
    let running = true;
    const sampler = (async () => {
      while (running) peakShared = Math.max(peakShared, (await writerModes(check)).filter((m) => m === "ShareLock").length);
    })();
    await Promise.all([...workers.map(async (db) => { for (let i = 0; i < MOVES; i++) await move(db); }), ...(side ? [o.alongside!(side, round)] : [])]);
    running = false;
    await sampler;
    assert.deepEqual(errors, [], `round ${round}: moves failed`);
    assert.deepEqual(await violations(check), [], `round ${round}: invariants`);
  }
  if (!SERIALIZABLE) assert.ok(peakShared >= 2, `transactions of different items ran at once (at most ${peakShared} held the writer lock shared together)`);

  // Two task steps claim the same queued task at once: one run, the item working.
  const item = key(ITEMS + 1);
  await reduceItem(check, { item, at: now(), key: "comment:twice", kind: "command", by: by(T0), commands: [{ word: "review" }], text: "review" }, deps);
  const task = (await tasksOf(check, item)).find((x) => x.state === "queued");
  assert.ok(task, "the review is queued");
  const at = now();
  const won = await Promise.all([claimIt(workers[0]!, task, at), claimIt(workers[1]!, task, at)]);
  assert.deepEqual(won.filter(Boolean).length, 1, "one claim wins");
  assert.equal((await runsOf(check, task.id)).length, 1);
  assert.equal((await loadItemRow(check, item))?.state, "working");
  assert.deepEqual(await violations(check), []);

  const times = takeWriteLockTimes();
  if (SERIALIZABLE) return;
  assert.ok((times.shared?.writes ?? 0) > 0, "declared writes held the writer lock shared");
  assert.ok((times.domainRestarts ?? 0) > 0, "writes that reached breaker trips ran again under the writer lock");
}

test("random histories on 4 connections keep the item invariants under item domains; two claims of one task make one run", { skip: needsPg, timeout: 120_000 }, async () => {
  const t = await testDatabase();
  try {
    await randomHistory(t, { domains: "item" });
  } finally {
    await t.close();
  }
});

test("pipelined item steps: one event sent on two connections at once applies once; a deferred write that predicted wrong runs again without the pipeline; a lost fence writes nothing", { skip: needsPg, timeout: 60_000 }, async () => {
  const t = await testDatabase();
  try {
    const [a, b] = [await t.open({ app: true }), await t.open({ app: true })];
    await a.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1') ON CONFLICT (key) DO UPDATE SET value = excluded.value").run();
    await setDomains(a, "item");
    const item: ItemKey = { repo: "app", number: 1 };
    const by = { login: "mira", at: T0, via: "github" as const };
    const command = (key: string, text: string, words: Command[]): ItemEvent => ({ item, at: T0, key, kind: "command", by, commands: words, text });
    await reduceItem(a, command("comment:start", "review", [{ word: "review" }]), deps);
    const lines = async (key: string) => Number(((await a.prepare("SELECT count(*) AS n FROM item_events WHERE repo = ? AND number = ? AND event_key = ?").get(item.repo, item.number, key)) as { n: unknown }).n);

    // Both steps run pipelined under the item's domain: the second reads the first's line under the lock and changes nothing.
    const twice = command("comment:twice", "hold", [{ word: "hold" }]);
    const [x, y] = await Promise.all([reduceItem(a, twice, deps), reduceItem(b, twice, deps)]);
    assert.equal(await lines("comment:twice"), 1, "one history line for the event");
    assert.equal([x, y].filter((r) => r.changed).length, 1, "one of the two steps applied it");
    assert.equal((await loadItemRow(a, item))?.state, (await loadItemRow(b, item))?.state);

    // A version that moved: the deferred compare-and-set fails the message, and the write runs again to give its own answer.
    const row = (await loadItemRow(a, item))!;
    assert.equal(await a.write(() => writeItemRow(a, { ...row, updatedAt: T0 }, row.version - 1), { locks: [itemDomain(item)], pipeline: true }), false);
    assert.equal((await loadItemRow(a, item))?.version, row.version, "the row as it was");
    // The same failure on a later read whose caller swallows its error: the transaction still fails and runs again, and what the
    // failed try queued for after its commit never runs.
    let tries = 0, hooks = 0;
    const answer = await a.write(async () => {
      tries++;
      a.afterCommit(() => { hooks++; });
      const wrote = await writeItemRow(a, { ...row, updatedAt: T0 }, row.version - 1);
      await loadItemRow(a, item).catch(() => null);
      return wrote;
    }, { locks: [itemDomain(item)], pipeline: true });
    assert.deepEqual({ answer, tries, hooks }, { answer: false, tries: 2, hooks: 1 });
    // A unique violation inside an attempt is rolled back to its savepoint, and the pipelined write goes on and commits.
    const line = (key: string) => a.prepare("INSERT INTO item_events (repo, number, at, kind, event_key, state_after, line) VALUES (?, ?, ?, 'command', ?, 'idle', 'x')").run(item.repo, item.number, T0, key);
    await a.write(async () => {
      const dup = await a.attempt(() => line("comment:start")).then(() => null, (e: unknown) => e);
      assert.deepEqual({ code: (dup as { code?: string } | null)?.code, index: (dup as { constraint?: string } | null)?.constraint }, { code: "23505", index: "item_events_key" });
      await line("comment:after-attempt");
    }, { locks: [itemDomain(item)], pipeline: true });
    assert.equal(await lines("comment:after-attempt"), 1, "the write committed after the failed attempt");
    // A batch inside the pipelined write keeps one result per statement.
    const q = queryDb(a);
    const batched = await a.write(async () => {
      await loadItemRow(a, item);
      return await q.batch([q.k.selectNoFrom((eb) => eb.lit(1).as("n")), q.k.selectNoFrom((eb) => eb.lit(2).as("n"))]);
    }, { locks: [itemDomain(item)], pipeline: true });
    assert.deepEqual(batched.map((r) => Number(r.rows[0]?.n)), [1, 2]);

    // Another copy took the runner's lease: the step's one message carries the fence check, and nothing of it commits.
    setFence({ role: "runner", epoch: Number((await takeLease(a, "runner", "me", 60_000))!.epoch) });
    await a.prepare("UPDATE leader_leases SET epoch = epoch + 1").run();
    await assert.rejects(reduceItem(a, command("comment:fenced", "resume", [{ word: "resume" }]), deps), (e) => isFenced(e));
    assert.equal(await lines("comment:fenced"), 0, "no line of the fenced step");
  } finally {
    setFence(null);
    await t.close();
  }
});

// A person's command (request(), src/commands/request.ts) sent while the pipeline writes the same item: its write declares the
// item's domain, so it waits for the item's other writers instead of failing on conflicts with them, and is recorded.
test("serializable mode, item domain: commands sent while 3 connections write the same item are all recorded", { skip: needsPg, timeout: 120_000 }, async () => {
  const t = await testDatabase();
  try {
    const sender = await t.open({ app: true });
    const writers: Db[] = [];
    for (let i = 0; i < 3; i++) writers.push(await t.open({ app: true }));
    await sender.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1') ON CONFLICT (key) DO UPDATE SET value = excluded.value").run();
    await sender.prepare("INSERT INTO settings (key, value) VALUES ('pg_write_mode', 'serializable') ON CONFLICT (key) DO UPDATE SET value = excluded.value").run();
    await setDomains(sender, "item");
    // Items are keyed by the repo's short name, which is what request() finds among the tracked repos.
    const item: ItemKey = { repo: "app", number: 1 };
    let clock = Date.parse(T0);
    const now = () => new Date((clock += 1000)).toISOString();
    const by = (at: string) => ({ login: "mira", at, via: "github" as const });
    await reduceItem(sender, { item, at: now(), key: "comment:start", kind: "command", by: by(T0), commands: [{ word: "review" }], text: "review" }, deps);

    let running = true;
    const pressure = COMMANDS.filter((c) => ["hold", "resume", "weight 8", "review"].includes(c.text));
    // The pipeline's writes of the item: declared steps, undeclared rechecks, and undeclared writes that reduce inside, as the claim does.
    const write = async (db: Db, w: number): Promise<void> => {
      for (let i = 0; running; i++) {
        const at = now();
        const c = pressure[(w + i) % pressure.length]!;
        const event: ItemEvent = { item, at, key: `comment:p${w}-${i}`, kind: "command", by: by(at), commands: c.commands, text: c.text };
        try {
          if (i % 3 === 0) await reduceItem(db, event, deps);
          else if (i % 3 === 1) await db.write(() => recheckItem(db, item, at, "recheck", { deps }));
          else await db.write(async () => { await sleep(Math.random() * 4); await reduceItem(db, event, deps); });
        } catch (e) {
          // The pressure's own writes may give up; the commands may not.
          if (!isLockTimeout(e)) throw e;
        }
      }
    };
    const sent: { said: string; kind: string }[] = [];
    const send = async (): Promise<void> => {
      try {
        for (let i = 0; i < 16; i++) {
          const r = await request(sender, { actor: { login: "mira", githubId: 1 }, on: item, items: [], text: `weight ${1 + (i % 9)}`, via: "github", replyTo: `comment:sent-${i}` }, {
            readers: false, now,
            store: {
              tracked: async () => new Set([item.repo]),
              refusal: async () => null,
              facts: deps.loadFacts!,
              reduce: (db, e) => reduceItem(db, e, deps, { afterCommit: "background" }),
            },
          });
          sent.push({ said: r.kind === "applied" ? r.said : "", kind: r.kind === "applied" && r.items.every((x) => x.ok) ? "applied" : r.kind });
        }
      } finally {
        running = false;
      }
    };
    // All of them end before the database closes, also when one fails.
    const ends = await Promise.allSettled([send(), ...writers.map((db, w) => write(db, w))]);
    for (const end of ends) if (end.status === "rejected") throw end.reason;
    await sender.settled();

    assert.deepEqual(sent.map((x) => x.kind), sent.map(() => "applied"), "every command applied");
    const recorded = new Set((await sender.prepare("SELECT event_key FROM item_events WHERE repo = ? AND number = ?").all(item.repo, item.number)).map((r) => String(r.event_key)));
    assert.deepEqual(sent.filter((x) => !recorded.has(x.said)).map((x) => x.said), [], "every command's event is recorded");
    assert.ok([...recorded].some((k) => k.startsWith("comment:p")), "the pipeline wrote the item meanwhile");
  } finally {
    await t.close();
  }
});

// ---- the job queue ------------------------------------------------------------------------------------------------------

test("under `jobs` the job queue's writes wait for each other, so clashing claims and repeated enqueues interleave safely, and run beside another domain's writes", { skip: needsPg }, async () => {
  const t = await testDatabase();
  try {
    const [a, b] = [await t.open({ app: true }), await t.open({ app: true })];
    await setDomains(a, "item,jobs");
    const job = (step: string, params: Record<string, unknown>, repo: string | null): NewJob => ({ step, params, repo, by: "test" });
    // Keeps the job queue's transaction open after `fn`, while the other connection's write starts.
    const held = <T>(db: Db, fn: () => Promise<T>) => db.write(async () => { const v = await fn(); await sleep(300); return v; }, { locks: [JOBS_DOMAIN] });
    const claim = async (db: Db, id: number, step: string, repo: string | null) => (await claimJob(db, { id, holder: "test:1", step, repo, number: null, lane: null, cap: null, mutexSteps: [], logPath: `/tmp/job-${id}.log` })) !== null;
    const running = async (ids: number[]) => [...(await loadJobs(a, ids)).values()].filter((r) => r.state === "running").length;

    // Two claims of the same step in one repo: the second reads the first's job as running, not as still queued.
    const two = await enqueueJobs(a, [job("review", { repo: REPO, n: 1 }, REPO), job("review", { repo: REPO, n: 2 }, REPO)]);
    const [j1, j2] = [two.queued.get(0)!, two.queued.get(1)!];
    const first = held(a, () => claim(a, j1, "review", REPO));
    await sleep(100);
    const won = await Promise.all([first, claim(b, j2, "review", REPO)]);
    // Under the domain the held claim wins; serializable, the first to commit does.
    if (SERIALIZABLE) assert.equal(won.filter(Boolean).length, 1, "one of two clashing claims wins");
    else assert.deepEqual(won, [true, false], "the held claim wins");
    assert.equal(await running([j1, j2]), 1);

    // A command-line run of a step and the runner's claim of a queued job of the same step and repo.
    const [j3] = [...(await enqueueJobs(a, [job("sync", { repo: REPO }, REPO)])).queued.values()];
    const cli = held(a, () => claimCliJob(a, { step: "sync", params: { repo: REPO }, repo: REPO, logDir: "/tmp" }));
    await sleep(100);
    const [cliJob, claimed] = await Promise.all([cli, claim(b, j3!, "sync", REPO)]);
    if (!SERIALIZABLE) assert.equal(claimed, false, "the claim sees the command-line run");
    assert.equal(await running([cliJob.id, j3!]), 1);

    // The same job queued from two connections at once: one copy.
    const e1 = held(a, () => enqueueJobs(a, [job("effects", {}, null)]));
    await sleep(100);
    const [r1, r2] = await Promise.all([e1, enqueueJobs(b, [job("effects", {}, null)])]);
    assert.equal(r1.queued.size + r2.queued.size, 1, "one of the two enqueues is refused as a duplicate");

    // Beside a transaction of an item's domain, the job queue's writes go through; with only `item` enabled they take the
    // writer lock exclusive and wait.
    const quick = () => b.write(() => enqueueJobs(b, [job("sweep", { at: Math.random() }, null)]), { locks: [JOBS_DOMAIN], lockTimeoutMs: 300 });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; setTimeout(r, 30_000).unref(); });
    let item = a.write(async () => { await a.prepare("SELECT 1").get(); await gate; }, { locks: [itemDomain(key(1))] });
    await sleep(100);
    await quick();
    release();
    await item;
    await setDomains(a, "item");
    const gate2 = new Promise<void>((r) => { release = r; setTimeout(r, 30_000).unref(); });
    item = a.write(async () => { await a.prepare("SELECT 1").get(); await gate2; }, { locks: [itemDomain(key(1))] });
    await sleep(100);
    if (!SERIALIZABLE) await assert.rejects(quick(), isLockTimeout, "jobs not enabled: the job queue's write waits for the item's");
    release();
    await item;
  } finally {
    await t.close();
  }
});

// The `calls` class (src/data/runners/calls-shared.ts): picks of one login, a lease's end and withdrawals under call domains.
const CALL_NOW = Date.parse("2026-06-01T12:00:00.000Z");

/** Holds a write under `locks` (or the writer lock) on `db` until `release`; its one statement touches no table. */
function holdBare(db: Db, locks?: string[]): { release: () => void; done: Promise<unknown> } {
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; setTimeout(r, 30_000).unref(); });
  const done = db.write(async () => {
    await db.prepare("SELECT 1 AS one").get();
    await held;
  }, locks ? { locks } : {});
  return { release, done };
}

const within = async <T>(p: Promise<T>, ms: number): Promise<T | "waiting"> => await Promise.race([p, sleep(ms).then(() => "waiting" as const)]);

test("calls domains: concurrent picks of one login never pass its most picks; a pick runs beside another item's held write and waits for an undeclared one", { skip: needsPg, timeout: 60_000 }, async () => {
  const t = await testDatabase();
  try {
    const check = await t.open({ app: true });
    const workers: Db[] = [];
    for (let i = 0; i < WORKERS; i++) workers.push(await t.open({ app: true }));
    await setDomains(check, "item,calls");
    const ids: number[] = [];
    for (let i = 0; i < 12; i++) ids.push(await seedCall(check));
    const MAX = 3;
    for (let round = 0; round < 6; round++) {
      await check.prepare("UPDATE remote_calls SET picked_by = NULL, picked_at = NULL, pick_until = NULL").run();
      const results = await Promise.all(ids.map((id, i) => savePick(workers[i % WORKERS]!, { callId: id, login: "mira", cap: null, max: MAX, now: CALL_NOW })));
      const live = Number(((await check.prepare("SELECT count(*) AS n FROM remote_calls WHERE picked_by = 'mira'").get()) as { n: number }).n);
      assert.equal(live, MAX, `round ${round}: the login holds its most picks and no more`);
      assert.equal(results.filter((r) => r === "picked").length, MAX, `round ${round}: one "picked" per pick held`);
    }

    await check.prepare("UPDATE remote_calls SET picked_by = NULL, picked_at = NULL, pick_until = NULL").run();
    let h = holdBare(check, [itemDomain(key(9))]);
    await sleep(100);
    assert.equal(await within(savePick(workers[0]!, { callId: ids[0]!, login: "mira", cap: null, max: MAX, now: CALL_NOW }), 3_000), "picked", "a pick runs while another item's write holds the writer lock shared");
    h.release();
    await h.done;
    h = holdBare(check);
    await sleep(100);
    const waiting = savePick(workers[1]!, { callId: ids[1]!, login: "mira", cap: null, max: MAX, now: CALL_NOW });
    if (!SERIALIZABLE) assert.equal(await within(waiting, 500), "waiting", "a pick waits for an undeclared write");
    h.release();
    await h.done;
    assert.equal(await waiting, "picked");
  } finally {
    await t.close();
  }
});

test("calls domains: a submit and a withdrawal of one leased call end it once, and the end matches what each was told", { skip: needsPg, timeout: 60_000 }, async () => {
  const t = await testDatabase();
  try {
    const check = await t.open({ app: true });
    const workers: Db[] = [];
    for (let i = 0; i < WORKERS; i++) workers.push(await t.open({ app: true }));
    await setDomains(check, "item,calls");
    const [tokenId] = await seedRunners(check, 1);
    for (let round = 0; round < 20; round++) {
      const secret = `aclease_round${round}`;
      const id = await seedCall(check, { state: "leased", tokenId: tokenId!, userLogin: "u0" });
      await check.prepare("UPDATE remote_calls SET lease_secret_hash = ? WHERE id = ?").run(sha256hex(secret), id);
      const lease: LiveLease = {
        id, jobId: null, runId: null, login: "u0", promptId: "classify.item", items: [], repo: null, repos: [], root: null, secretHash: sha256hex(secret), tokenId: tokenId!, tier: "small",
        model: "m", askedModel: "haiku", step: "classify", attempt: 1, maxAttempts: 3, leasedAt: CALL_NOW - 5000, parentId: null, forLogin: null, refusals: 0, setupRetries: 0, leaseTimeoutMs: null, startedAt: null, timeoutMs: 60_000, workspace: false,
      };
      const [a, b] = [workers[round % WORKERS]!, workers[(round + 1) % WORKERS]!];
      const submit = submitLease(a, lease, { reply: "ok", model: "m", usage: null, turns: 1, sessionId: null, tools: [], durationMs: 10 }, CALL_NOW);
      const withdraw = round % 2 ? withdrawCalls(b, [{ id, reason: "withdrawn: test" }]) : withdrawWorkCalls(b, { ids: [id], reason: "withdrawn: test" });
      const [s, w] = await Promise.all([submit, withdraw]);
      const state = String(((await check.prepare("SELECT state FROM remote_calls WHERE id = ?").get(id)) as { state: string }).state);
      assert.ok(s.accepted !== w.includes(id), `round ${round}: exactly one of the two ended the call`);
      assert.equal(state, s.accepted ? "done" : "failed", `round ${round}: the stored end is the one its writer was told`);
    }
  } finally {
    await t.close();
  }
});

// ---- the merge domain: one repo's train writes ----------------------------------------------------------------------------

const TRAIN_A = "org/a", TRAIN_B = "org/b";
const TRAIN_AT = "2026-12-01T12:00:00.000Z";
const carOf = (repo: string, numbers: number[]) => ({ repo, base: "m0", tip: "t0", below: null, root: "m0", members: numbers.map((n) => ({ number: n, head: `h${n}`, resolved: false })) });

/** A write under `locks` that stays open until `release`: a merge pass's transaction still running. */
function holdOpenWrite(db: Db, locks: string[], fn: () => Promise<unknown> = async () => undefined): { release: () => void; done: Promise<unknown> } {
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; setTimeout(r, 30_000).unref(); });
  return { release, done: db.write(async () => { await fn(); await held; }, { locks }) };
}

/** Whether `p` settled within `ms`. */
const settlesWithin = async (p: Promise<unknown>, ms: number): Promise<boolean> =>
  await Promise.race([p.then(() => true, () => true), sleep(ms).then(() => false)]);

/** Asserts that `p` still waits after `ms`, in lock mode: a serializable write waits for no writer or domain lock. */
const waits = async (p: Promise<unknown>, ms: number, message: string): Promise<void> => {
  if (!SERIALIZABLE) assert.equal(await settlesWithin(p, ms), false, message);
};

test("merge domain: one repo's car openings and landings run one at a time (distinct branches, one landing); other repos and other items run alongside", { skip: needsPg, timeout: 60_000 }, async () => {
  const t = await testDatabase();
  const holds: { release: () => void }[] = [];
  const holdOpen = (db: Db, locks: string[], fn?: () => Promise<unknown>) => { const h = holdOpenWrite(db, locks, fn); holds.push(h); return h; };
  try {
    const [a, b] = [await t.open({ app: true }), await t.open({ app: true })];
    await setDomains(a, "item,merge");

    // A car opening whose transaction is still open: another opening of the repo counts its branches only after it commits.
    const first = holdOpen(a, [mergeDomain(TRAIN_A)], () => openBurst(a, [carOf(TRAIN_A, [1])], TRAIN_AT, "r1"));
    await sleep(100);
    const second = openBurst(b, [carOf(TRAIN_A, [2])], TRAIN_AT, "r2");
    const other = openBurst(b, [carOf(TRAIN_B, [3])], TRAIN_AT, "r3");
    assert.ok(await settlesWithin(other, 2_000), "another repo's opening runs while the repo's is open");
    await waits(second, 200, "the same repo's opening waits");
    first.release();
    await Promise.all([first.done, second]);
    const branches = (await a.prepare("SELECT branch FROM merge_batches WHERE repo = ?").all(TRAIN_A) as { branch: string }[]).map((r) => r.branch);
    assert.equal(new Set(branches).size, 2, `each car of the repo has its own branch: ${branches.join(", ")}`);

    // Two landings of one car: the second sees the first's record and writes none.
    const car = Number((await a.prepare("SELECT id FROM merge_batches WHERE repo = ? ORDER BY id LIMIT 1").get(TRAIN_A))!.id);
    const landing = { repo: TRAIN_A, car, at: TRAIN_AT, mainSha: "m1", runId: "r4", by: "pipeline", members: [{ number: 1, head: "h1", path: "maintainer" as const }] };
    const locks = [itemDomain({ repo: TRAIN_A, number: 1 }), mergeDomain(TRAIN_A)];
    const land1 = holdOpen(a, locks, () => recordCarLanded(a, landing));
    await sleep(100);
    const land2 = recordCarLanded(b, landing);
    await waits(land2, 200, "the second landing waits for the first");
    land1.release();
    await land1.done;
    const landed = await land2;
    if (!SERIALIZABLE) assert.equal(landed.was, "merged", "the second landing found the car landed");
    const merges = Number((await a.prepare("SELECT count(*) AS n FROM merges WHERE repo = ? AND number = 1").get(TRAIN_A))!.n);
    assert.equal(merges, 1, "one merges row for the one landing");

    // A landing names its members' item domains: it waits for a member's item write and not for another item's.
    const [car2] = await openBurst(a, [carOf(TRAIN_A, [5])], TRAIN_AT, "r5");
    const otherItem = holdOpen(a, [itemDomain({ repo: TRAIN_A, number: 99 })]);
    await sleep(100);
    assert.ok(await settlesWithin(recordCarLanded(b, { ...landing, car: car2!.id, members: [{ number: 5, head: "h5", path: "rule" }] }), 2_000), "another item's write does not hold the landing");
    otherItem.release();
    await otherItem.done;
    const [car3] = await openBurst(a, [carOf(TRAIN_A, [6])], TRAIN_AT, "r6");
    const member = holdOpen(a, [itemDomain({ repo: TRAIN_A, number: 6 })]);
    await sleep(100);
    const land3 = recordCarLanded(b, { ...landing, car: car3!.id, members: [{ number: 6, head: "h6", path: "rule" }] });
    await waits(land3, 200, "a member's item write holds the landing");
    member.release();
    await Promise.all([member.done, land3]);
  } finally {
    for (const h of holds) h.release();
    await t.close();
  }
});

test("merge domain: an item step that releases an ejection runs again under the writer lock exclusive, after the repo's open train write", { skip: needsPg, timeout: 60_000 }, async () => {
  const t = await testDatabase();
  let pass: { release: () => void; done: Promise<unknown> } | undefined;
  try {
    const [a, b, c] = [await t.open({ app: true }), await t.open({ app: true }), await t.open({ app: true })];
    await setDomains(a, "item,merge");
    takeWriteLockTimes();
    pass = holdOpenWrite(a, [mergeDomain(TRAIN_A)]);
    await sleep(100);
    const modes: string[][] = [];
    const item = { repo: TRAIN_A, number: 1 };
    const step = b.write(async () => {
      modes.push(await writerModes(c));
      await releaseEjection(b, "mira", { ...item, head: "h1" }, 7, "a test");
    }, { locks: [itemDomain(item)] });
    await waits(step, 300, "under the writer lock exclusive it waits for the open train write");
    pass.release();
    await Promise.all([pass.done, step]);
    if (!SERIALIZABLE) {
      assert.deepEqual(modes, [["ShareLock", "ShareLock"], ["ExclusiveLock"]], "first beside the train write, then alone");
      assert.equal(takeWriteLockTimes().domainRestarts, 1);
    }
    assert.equal(Number((await a.prepare("SELECT count(*) AS n FROM audit WHERE action = 'batch-again'").get())!.n), 1, "one release recorded");
  } finally {
    pass?.release();
    await t.close();
  }
});

// ---- workspace and gh-pace domains ----------------------------------------------------------------------------------------

// ---- the item domain: the mirror's sync writes ---------------------------------------------------------------------------

const issueNode = (repo: string, number: number, title: string) => ({
  __typename: "Issue", repository: { name: repo }, number, title, body: "", url: `u${number}`, author: { login: "x" },
  authorAssociation: "NONE", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-12-01T10:00:00Z", closedAt: null, state: "OPEN",
  labels: { nodes: [] }, assignees: { nodes: [] }, commentCount: { totalCount: 0 }, stateReason: null, comments: { nodes: [] },
});

test("item domain: a sync write of an item runs beside another item's held write and waits for its own item's", { skip: needsPg, timeout: 60_000 }, async () => {
  const t = await testDatabase();
  const holds: { release: () => void }[] = [];
  try {
    const [a, b] = [await t.open({ app: true }), await t.open({ app: true })];
    await setDomains(a, "item");
    const held = holdOpenWrite(a, [itemDomain({ repo: "app", number: 1 })]);
    holds.push(held);
    await sleep(100);
    assert.ok(await settlesWithin(writeItemNode(b, "app", issueNode("app", 2, "two")), 5_000), "another item's sync write does not wait");
    const own = writeItemNode(b, "app", issueNode("app", 1, "one"));
    await waits(own, 300, "the item's own sync write waits for its held write");
    held.release();
    await Promise.all([held.done, own]);
    const titles = (await a.prepare("SELECT number, title FROM items WHERE repo = 'app' ORDER BY number").all() as { number: number; title: string }[]).map((r) => `${r.number}:${r.title}`);
    assert.deepEqual(titles, ["1:one", "2:two"]);
  } finally {
    for (const h of holds) h.release();
    await t.close();
  }
});

test("item domain: a sync write binds a new author id in a write of its own under the writer lock exclusive, after another item's held write", { skip: needsPg, timeout: 60_000 }, async () => {
  const t = await testDatabase();
  const holds: { release: () => void }[] = [];
  try {
    const [a, b] = [await t.open({ app: true }), await t.open({ app: true })];
    await setDomains(a, "item");
    const held = holdOpenWrite(a, [itemDomain({ repo: "app", number: 99 })]);
    holds.push(held);
    await sleep(100);
    const write = writeItemNode(b, "app", { ...issueNode("app", 3, "three"), author: { login: "newcomer", __typename: "User", databaseId: 42 } });
    await waits(write, 300, "the binding waits for the held write");
    held.release();
    await Promise.all([held.done, write]);
    const bound = await a.prepare("SELECT id FROM author_ids WHERE login = 'newcomer'").get() as { id: number } | undefined;
    assert.equal(Number(bound?.id), 42);
  } finally {
    for (const h of holds) h.release();
    await t.close();
  }
});

test("claims of many items over the workspace slots take only the free slots, beside other items' writes; build claims of one environment take a task once", { skip: needsPg, timeout: 60_000 }, async () => {
  const t = await testDatabase();
  try {
    const check = await t.open({ app: true });
    const workers: Db[] = [];
    for (let i = 0; i < 4; i++) workers.push(await t.open({ app: true }));
    await setDomains(check, "item,workspace");
    const SLOTS = 3;
    await createEnv(check, { id: "pods", label: "Pods", kind: "kubernetes", slots: 2, settings: { workspaceSlots: SLOTS } }, "op");
    const at = T0;
    const tasks: Task[] = [];
    for (let n = 1; n <= 12; n++) tasks.push(await insertTask(check, { item: key(n), kind: "fix", scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: "h1" }, at));

    // An item-domain write of another item holds the writer lock shared all along: the claims run beside it.
    const other = holdBare(check, [itemDomain(key(99))]);
    await sleep(50);
    const won = await Promise.all(tasks.map((task, i) => claimTask(workers[i % workers.length]!, task, "mira", at)));
    other.release();
    await other.done;
    const open = Number((await check.prepare("SELECT count(*) AS n FROM task_runs WHERE ended_at IS NULL").get())!.n);
    assert.equal(won.filter(Boolean).length, SLOTS, "as many claims won as there were slots");
    assert.equal(open, SLOTS, "no more runs than slots");

    // A claim waits for another claim's slot check, not for writes of other items.
    const late = await insertTask(check, { item: key(20), kind: "review", scope: null, pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: "h1" }, at);
    const slots = holdBare(check, [WORKSPACE_SLOTS]);
    await sleep(50);
    const waiting = claimTask(workers[0]!, late, "mira", at);
    await waits(waiting, 300, "a claim waits for the workspace slots");
    slots.release();
    await slots.done;
    assert.equal(await waiting, null, "no slot is free for it");

    // Build claims: the same queued task claimed at once for one environment, and across two worker environments.
    const ids = await createTasks(check, [1, 2, 3].map(() => ({ step: "lint", repo: REPO, headSha: "a".repeat(40), plan: {} })) as never);
    const runs = await Promise.all(workers.map((db, i) => claimRun(db, { envId: "pods", taskId: ids[0]!, keyHash: "h", pvc: `pvc-${i}`, stage: 0, at })));
    assert.equal(runs.filter(Boolean).length, 1, "one pod claim wins");
    assert.equal(Number((await check.prepare("SELECT count(*) AS n FROM build_pod_runs WHERE task_id = ?").get(ids[0]!))!.n), 1);
    const envB = holdBare(check, [envDomain("w2")]);
    await sleep(50);
    const [a, b] = await Promise.all([claimTasks(workers[0]!, "w1", [{ id: ids[1]! }, { id: ids[2]! }], at), claimTasks(workers[1]!, "w1", [{ id: ids[2]! }, { id: ids[1]! }], at)]);
    envB.release();
    await envB.done;
    assert.deepEqual([...a, ...b].sort(), [ids[1]!, ids[2]!].sort(), "each task went to one claim, while another environment's claims were held");
  } finally {
    await t.close();
  }
});

test("20 writers on one GitHub pace key book exactly its budget; another key's writes run beside them", { skip: needsPg, timeout: 60_000 }, async () => {
  const t = await testDatabase();
  try {
    const check = await t.open({ app: true });
    const workers: Db[] = [];
    for (let i = 0; i < 4; i++) workers.push(await t.open({ app: true }));
    await setDomains(check, "gh-pace");
    const at = new Date().toISOString();
    const pace = { identity: "app", owner: "org", bulk: false };
    const write = (db: Db, p = pace) => beginWrite(db, { at, login: "autocraft", action: "comment", target: `${p.owner}/app#1`, details: { identity: p.identity }, pace: p });
    // Writes up to 8 short of the key's minute budget, as the budget is now, leave room for 8.
    const budget = paceRoom([], false, Date.parse(at)).room;
    for (let i = 0; i < budget - 8; i++) assert.ok("id" in await write(check));
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => write(workers[i % workers.length]!)));
    assert.equal(results.filter((r) => "id" in r).length, 8, "the writers booked the room left and no more");
    assert.ok(results.filter((r) => "wait" in r).every((r) => "wait" in r && r.wait > 0));

    // While a write holds one key's lock, the other key's write goes ahead and the same key's waits.
    const held = holdBare(check, [paceDomain(pace)]);
    await sleep(50);
    const other = { identity: "app", owner: "other", bulk: false };
    assert.equal(await settlesWithin(write(workers[0]!, other), 2000), true, "another key's write runs beside it");
    const same = write(workers[1]!);
    await waits(same, 300, "the same key's write waits");
    held.release();
    await held.done;
    assert.ok("wait" in await same, "the full key refuses it");
  } finally {
    await t.close();
  }
});

// `pg_write_mode` serializable (src/db/write-mode.ts): read-then-write increments of one row from 4 connections conflict,
// run again and all land, each queued effect running once; a global write waits for a serializable write under way, and a
// serializable write that waited for a global one reads what it committed (the write gate).
test("serializable writes of one row run again on a conflict and all land, with each afterCommit effect once; the write gate keeps global writes apart", { skip: needsPg, timeout: 60_000 }, async () => {
  const t = await testDatabase(`${SCHEMA}; CREATE TABLE write_gate (id INTEGER PRIMARY KEY)`);
  try {
    const dbs: Db[] = [];
    for (let i = 0; i < 4; i++) dbs.push(await t.open());
    const [a, b] = dbs as [Db, Db];
    await a.prepare("INSERT INTO settings (key, value) VALUES ('pg_write_mode', 'serializable')").run();
    await a.prepare("INSERT INTO r (id, v) VALUES (1, 0)").run();
    forgetDomainSetting();
    takeWriteLockTimes();
    let effects = 0;
    const bump = (db: Db) => db.write(async () => {
      const { v } = await db.prepare("SELECT v FROM r WHERE id = 1").get() as { v: number };
      await sleep(5);
      await db.prepare("UPDATE r SET v = ? WHERE id = 1").run(v + 1);
      db.afterCommit(() => { effects++; });
    });
    await Promise.all(dbs.map(async (db) => { for (let i = 0; i < 5; i++) await bump(db); }));
    assert.equal((await a.prepare("SELECT v FROM r WHERE id = 1").get() as { v: number }).v, 20, "every increment landed once");
    assert.equal(effects, 20, "each write's effect ran once, after its commit");
    assert.ok((takeWriteLockTimes().serialRetries ?? 0) > 0, "the clashing writes ran again");

    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; setTimeout(r, 30_000).unref(); });
    const open = a.write(async () => { await a.prepare("SELECT v FROM r WHERE id = 1").get(); await held; });
    await sleep(100);
    await assert.rejects(b.write(() => b.prepare("UPDATE r SET v = 0 WHERE id = 2").run(), { global: true, lockTimeoutMs: 300 }), isLockTimeout, "a global write waits for a serializable one");
    release();
    await open;

    let go!: () => void;
    const hold = new Promise<void>((r) => { go = r; setTimeout(r, 30_000).unref(); });
    const global = a.write(async () => { await a.prepare("UPDATE r SET v = 100 WHERE id = 1").run(); await hold; }, { global: true });
    await sleep(100);
    const read = b.write(async () => (await b.prepare("SELECT v FROM r WHERE id = 1").get() as { v: number }).v);
    await sleep(100);
    go();
    await global;
    assert.equal(await read, 100, "the serializable write waited for the global one and read its commit");
  } finally {
    await t.close();
  }
});

// Streams (`stream:<table>:<key>`, Db.lockStreams): inserts that a reader pages by `id > cursor` commit in id order, so the
// reader skips none while 4 connections insert. Each insert's transaction stays open a moment after its insert, as a caller's
// transaction that it joins would: without the stream's lock a later id commits first and the cursor passes the earlier one.
test("stream inserts commit in id order: a reader paging one workspace's calls, or one run's live events, by cursor misses none while 4 connections insert; other streams and item writes do not wait", { skip: needsPg }, async () => {
  const { addWorkspaceCalls } = await import("../src/data/build/workspace-calls.ts");
  const { loadWorkspaceCalls } = await import("../src/data/build/workspace-views.ts");
  const { appendLiveChunk, loadLiveChunks } = await import("../src/data/inference/transcripts.ts");
  const { streamDomain } = await import("../src/db/domains.ts");
  const t = await testDatabase();
  try {
    const reader = await t.open({ app: true });
    const workers: Db[] = [];
    for (let i = 0; i < 4; i++) workers.push(await t.open({ app: true, rowWrites: true }));
    const call = (w: number) => ({ workspace_id: w, n: null, tool: "test", args: "{}", state: "queued", result: null, created_at: "2026-12-01T00:00:00Z", started_at: null, deadline_at: null, finished_at: null, run_id: null });
    const random = rng(7);

    /** Runs `insert` 60 times on each worker while `read(cursor)` pages the stream; every id `insert` returned is read. */
    async function follow(insert: (db: Db) => Promise<number>, read: (after: number) => Promise<number[]>): Promise<void> {
      const inserted: number[] = [];
      const seen = new Set<number>();
      let cursor = 0, running = true;
      const page = async () => { for (const id of await read(cursor)) { seen.add(id); cursor = Math.max(cursor, id); } };
      const paging = (async () => { while (running) await page(); })();
      await Promise.all(workers.map(async (db) => {
        for (let i = 0; i < 60; i++) inserted.push(await db.write(async () => {
          const id = await insert(db);
          await sleep(random.int(0, 2));
          return id;
        }, { rows: true }));
      }));
      running = false;
      await paging;
      await page();
      const missed = inserted.filter((id) => !seen.has(id));
      assert.deepEqual(missed, [], `the reader's cursor passed ${missed.length} of ${inserted.length} rows before they committed`);
    }

    const W = 11;
    await follow(async (db) => (await addWorkspaceCalls(db, [call(W)]))[0]!,
      async (after) => (await loadWorkspaceCalls(reader, W, { after, limit: 200, ownTools: [] })).rows.map((r) => r.id));

    const run = await reader.prepare(`INSERT INTO agent_runs (step, stage, prompt_id, prompt_version, provider, model, state, started_at)
      VALUES ('task', 1, 'p', '1', 'claude', 'm', 'running', '2026-12-01T00:00:00Z') RETURNING id`).get() as { id: number };
    const runId = Number(run.id);
    await follow(async (db) => {
      await appendLiveChunk(db, { runId, callId: 7, lines: ["{}"], omitted: 0, atMs: Date.now() }, 1 << 30);
      return Number((await db.prepare("SELECT currval(pg_get_serial_sequence('live_transcript_chunks', 'id')) AS id").get() as { id: number }).id);
    }, async (after) => (await loadLiveChunks(reader, runId, after)).map((c) => c.id));

    // One stream's insert waits for an open insert into it; another workspace's insert and another item's write do not, and a
    // declared write that names the stream takes its lock at BEGIN, after its item's.
    await setDomains(reader, "item,stream");
    const [a, b] = [workers[0]!, workers[1]!];
    const quick = (w: number) => b.write(() => addWorkspaceCalls(b, [call(w)]), { rows: true, lockTimeoutMs: 300 });
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; setTimeout(r, 30_000).unref(); });
    const done = a.write(async () => { await addWorkspaceCalls(a, [call(W)]); await held; }, { locks: [A, streamDomain("workspace_calls", W)] });
    await sleep(100);
    await assert.rejects(quick(W), isLockTimeout, "an insert into the same stream waits");
    await quick(W + 1);
    await b.write(async () => undefined, { locks: [B], lockTimeoutMs: 300 });
    release();
    await done;
    await quick(W);
    await setDomains(reader, null);
  } finally {
    await t.close();
  }
});

// ---- effects outbox ---------------------------------------------------------------------------------------------------

/** One outbox send as the fake sender saw it. */
type Sent = { id: number; item: string; start: number; end: number };

/** A sender that records each send and takes a few milliseconds over it, as a GitHub call takes its time. */
function recorder(sent: Sent[], ms: () => number = () => 2 + Math.floor(Math.random() * 8)): EffectSender {
  return async (_db, row) => {
    const start = performance.now();
    await sleep(ms());
    sent.push({ id: row.id, item: `${row.effect.item.repo}#${row.effect.item.number}`, start, end: performance.now() });
    return { ok: true, result: null };
  };
}

/** Problems with the sends: an effect sent other than once, or an item's effects sent out of id order or two at a time. */
function sendProblems(sent: readonly Sent[], ids: readonly number[]): string[] {
  const out: string[] = [];
  const times = new Map<number, number>();
  for (const s of sent) times.set(s.id, (times.get(s.id) ?? 0) + 1);
  for (const id of ids) if (times.get(id) !== 1) out.push(`effect ${id} sent ${times.get(id) ?? 0} times`);
  const byItem = new Map<string, Sent[]>();
  for (const s of sent) (byItem.get(s.item) ?? byItem.set(s.item, []).get(s.item)!).push(s);
  for (const [item, list] of byItem) {
    list.sort((a, b) => a.start - b.start);
    for (let i = 1; i < list.length; i++) {
      if (list[i]!.id < list[i - 1]!.id) out.push(`${item}: effect ${list[i]!.id} sent after ${list[i - 1]!.id}`);
      if (list[i]!.start < list[i - 1]!.end) out.push(`${item}: effects ${list[i - 1]!.id} and ${list[i]!.id} sent at the same time`);
    }
  }
  return out;
}

const outboxEffects = (round: string, items: number, perItem: number): Effect[] =>
  Array.from({ length: items * perItem }, (_, i) => {
    const item = { repo: REPO, number: 1 + (i % items) };
    // An ordered kind among plain comments: the outbox checks an ordered kind against older ones of its kind.
    return i % 3 === 2 ? { item, as: null, key: `${round}:${i}`, kind: "comment-edit", commentId: String(i), body: "b" } : { item, as: null, key: `${round}:${i}`, kind: "comment", body: "b" };
  });

test("concurrent outbox runs send each effect once and an item's effects in order, one at a time, while another write holds the writer lock", { skip: needsPg, timeout: 60_000 }, async () => {
  const t = await testDatabase();
  try {
    const db = await t.open({ app: true });
    const runners = [await t.open(), await t.open(), await t.open()];
    await db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1') ON CONFLICT (key) DO UPDATE SET value = excluded.value").run();
    const now = () => new Date().toISOString();

    // The outbox's own writes (claims, settles, give-backs) take only their row locks: the runs end while an undeclared
    // write holds the writer lock exclusive.
    const first = await enqueue(db, outboxEffects("a", 6, 5), now());
    // The runs start once the held write's INSERT is in: the write took the writer lock at its BEGIN. The hold ends after 20 s
    // at the latest, so runs that wait for the lock end only then and fail the check below.
    let release!: () => void;
    let locked!: () => void;
    const writing = new Promise<void>((r) => { locked = r; });
    let holding = true;
    const held = db.write(async () => {
      await db.prepare("INSERT INTO settings (key, value) VALUES ('outbox_test_hold', '1') ON CONFLICT (key) DO UPDATE SET value = excluded.value").run();
      locked();
      await new Promise<void>((r) => { release = r; setTimeout(r, 20_000).unref(); });
      holding = false;
    });
    await Promise.race([writing, held]);
    const sent: Sent[] = [];
    await Promise.all(runners.map((r) => runOutbox(r, now(), { send: recorder(sent), limit: 7 })));
    // A row one run gave back after the others had passed over it waits for the next run.
    await runOutbox(runners[0]!, now(), { send: recorder(sent) });
    assert.ok(holding, "the runs ended only after the writer lock was free");
    release();
    await held;
    assert.deepEqual(sendProblems(sent, first), []);

    // Effects added while the runs go: an item's newer effect waits while another run holds its older one.
    sent.length = 0;
    const second = await enqueue(db, outboxEffects("b", 4, 4), now());
    const added: number[] = [];
    await Promise.all([
      ...runners.map((r) => runOutbox(r, now(), { send: recorder(sent), limit: 5 })),
      (async () => { for (let i = 0; i < 4; i++) { await sleep(15); added.push(...await enqueue(db, outboxEffects(`c${i}`, 4, 2), now())); } })(),
    ]);
    await runOutbox(runners[0]!, now(), { send: recorder(sent) });
    assert.deepEqual(sendProblems(sent, [...second, ...added]), []);

    // A run past its time gives back what it did not send; the next run sends the rest, nothing twice. The first send takes
    // the whole budget from its own start, and the run started before it, so the run's time is over once that send is done,
    // however long its reads and claim took.
    const budgetMs = 2_000;
    sent.length = 0;
    const third = await enqueue(db, outboxEffects("d", 3, 4), now());
    const quick = recorder(sent, () => 1);
    let firstSend = true;
    const slowFirst: EffectSender = async (d, row, batch) => {
      if (firstSend) {
        firstSend = false;
        // The outbox counts its time with Date.now(), and a timer may fire a little early.
        const start = Date.now();
        while (Date.now() - start < budgetMs) await sleep(budgetMs - (Date.now() - start));
      }
      return await quick(d, row, batch);
    };
    await runOutbox(runners[1]!, now(), { send: slowFirst, budgetMs, atOnce: 1 });
    assert.ok(sent.length > 0 && sent.length < third.length, `sent ${sent.length} of ${third.length} before the time was over`);
    await runOutbox(runners[2]!, now(), { send: recorder(sent, () => 1) });
    assert.deepEqual(sendProblems(sent, third), []);

    // A plain comment's statements: a claim per item, a settle per effect and a read per page, nothing per effect beyond.
    const fourth = await enqueue(db, outboxEffects("e", 5, 6), now());
    const { stats } = await runners[0]!.meter(() => runOutbox(runners[0]!, now(), { send: recorder([], () => 0) }));
    assert.ok(stats.statements < 2 * fourth.length, `${stats.statements} statements for ${fourth.length} effects`);

    // A final failure writes its history line under its item's domain, beside a write of another item.
    await setDomains(db, "item");
    const [failing] = await enqueue(db, [{ item: key(1), as: null, key: "f", kind: "comment", body: "b" }], now());
    let releaseOther!: () => void;
    const other = db.write(async () => {
      await db.prepare("SELECT 1").get();
      await new Promise<void>((r) => { releaseOther = r; setTimeout(r, 30_000).unref(); });
    }, { locks: [itemDomain(key(2))] });
    await sleep(100);
    const r = await runOutbox(runners[1]!, now(), { send: async () => ({ ok: false, error: "refused", retry: false }) });
    releaseOther();
    await other;
    assert.equal(r.failed, 1);
    assert.ok(await db.prepare("SELECT id FROM item_events WHERE event_key = ?").get(`effect-failed:${failing}`));
  } finally {
    await t.close();
  }
});

// ---- every class at once ------------------------------------------------------------------------------------------------

test("with every class enabled, writes of one class nested in another's join or run again under the writer lock: the item history, slot claims, job ends that withdraw calls, outbox runs", { skip: needsPg, timeout: 180_000 }, async () => {
  const t = await testDatabase();
  try {
    const setup = await t.open({ app: true });
    await createEnv(setup, { id: "pods", label: "Pods", kind: "kubernetes", slots: 2, settings: { workspaceSlots: 50 } }, "op");
    const outboxes = [await t.open(), await t.open(), await t.open()];
    const job = (n: number): NewJob => ({ step: "review", params: { repo: REPO, n }, repo: REPO, by: "test" });
    let jobs = 0;
    await randomHistory(t, {
      domains: "item,jobs,merge,calls,workspace,gh-pace,stream",
      // As core-steps claim: the slot check and the claim under the item's domain and the workspace slots.
      claim: async (db, task, at) => await db.write(async () => {
        if (!(await workspaceSlotFree(db, task.item, Date.parse(at), task.pushes))) return false;
        if (!(await moveTask(db, task.id, ["queued"], { state: "running", at }))) return false;
        const r = await insertRun(db, { taskId: task.id, try: task.tries + 1, runner: { login: "mira", helper: null }, callId: null, workspaceId: null, claimedAt: at });
        await reduceItem(db, { item: task.item, at, kind: "run-claimed", taskId: task.id, runId: r.id, runner: "mira" }, deps);
        return true;
      }, { locks: [itemDomain(task.item), WORKSPACE_SLOTS] }),
      // An item step that reaches another class: a merge train ejection, a GitHub write's booking, a call withdrawal, a stream
      // insert lock, a queued job.
      extra: async (db, item, at, id) => await db.write(async () => {
        await recheckItem(db, item, at, "recheck", { deps });
        const k = id % 5;
        if (k === 0) await releaseEjection(db, "mira", { ...item, head: "h1" }, id, "a test");
        else if (k === 1) await beginWrite(db, { at, login: "autocraft", action: "comment", target: `${REPO}#${item.number}`, details: { identity: "app" }, pace: { identity: "app", owner: "org", bulk: false } });
        else if (k === 2) await withdrawItemCalls(db, `${REPO}#${item.number}`, "withdrawn: test");
        else if (k === 3) await db.lockStreams([streamDomain("workspace_calls", item.number)]);
        else await enqueueJobs(db, [job(10_000 + id)]);
      }, { locks: [itemDomain(item)] }),
      extraShare: 0.2,
      // A job of the queue claimed and ended while it has an open call: the end withdraws the call. Three outbox runs at once
      // send these effects and those the history's steps added.
      alongside: async (db, round) => {
        const sent: Sent[] = [];
        const ids = await enqueue(db, outboxEffects(`all-${round}`, ITEMS, 3), new Date().toISOString());
        const outbox = Promise.all(outboxes.map((r) => runOutbox(r, new Date().toISOString(), { send: recorder(sent) })));
        for (let i = 0; i < 3; i++) {
          const id = (await enqueueJobs(db, [job(++jobs)])).queued.get(0)!;
          assert.ok(await claimJob(db, { id, holder: "test:1", step: "review", repo: REPO, number: null, lane: null, cap: null, mutexSteps: [], logPath: `/tmp/job-${id}.log` }), `round ${round}: job ${id} claimed`);
          const call = await seedCall(db, { state: "queued" });
          await db.prepare("UPDATE remote_calls SET job_id = ? WHERE id = ?").run(id, call);
          assert.equal((await endJob(db, id, 0, null, null))?.state, "done", `round ${round}: job ${id} ended`);
          const state = String(((await db.prepare("SELECT state FROM remote_calls WHERE id = ?").get(call)) as { state: string }).state);
          assert.equal(state, "failed", `round ${round}: the job's end withdrew its call`);
        }
        await outbox;
        // Rows a run gave back or that came due late go in one more run.
        await runOutbox(outboxes[0]!, new Date(Date.now() + 60_000).toISOString(), { send: recorder(sent) });
        assert.deepEqual(sendProblems(sent, ids), [], `round ${round}: outbox sends`);
      },
    });

    // The task step's own claim, under the item's domain and the workspace slots, with the real reducer.
    const task = await insertTask(setup, { item: key(40), kind: "fix", scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: "h1" }, T0);
    assert.ok(await claimTask(setup, task, "mira", T0), "the claim took a slot");
  } finally {
    await t.close();
  }
});
