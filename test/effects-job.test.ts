// The effects job (src/runner/core-steps.ts effectsStep, src/effects/outbox.ts runOutbox): a comment, a status comment or a merge
// check costs a fixed handful of statements whatever the number sent in one run, the round's grant reads and write budget still
// refuse and pace what they did per write, a stop waits for the writes being recorded, a job sends writes only (the merge and
// status jobs run the passes), a merge pass's events cost fewer statements each than the same events applied outside a pass, and
// a job whose time is up leaves the writes, merge passes and places it did not reach to the next jobs, which send each of them
// once. The merge job (mergeStep) takes the merge wakes; the status job (statusStep) still reads the rows a merge or effects job
// running beside it commits late.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { withSettingsSnapshot } from "../src/data/control/index.ts";
import type { Exec } from "../src/github/exec.ts";
import { openBatch, updateBatches } from "../src/data/merge/index.ts";
import { emit } from "../src/item/events.ts";
import { installFactsDeps } from "../src/item/facts.ts";
import { withSharedReads } from "../src/item/pass-reads.ts";
import type { ApplyMergeEvent } from "../src/merge/adapter.ts";
import { queueMergeCheckEffects, writeMergeCheck } from "../src/merge/check.ts";
import { forgetTold } from "../src/merge/train/pass.ts";
import { queueStatusEffects, writeStatusComment } from "../src/prstatus/write.ts";
import { EFFECTS_AT_ONCE, enqueue, installEffectWriters, runOutbox } from "../src/effects/outbox.ts";
import { effectsStep, effectsWork, emitPass, MERGE_PASSES_AT_ONCE, mergeStep, mergeWork, statusDue, statusStep } from "../src/runner/core-steps.ts";
import { loadLastJobPerStep } from "../src/data/jobs/index.ts";
import { QUEUE_POLL_MS, scheduleCore } from "../src/runner/core-schedule.ts";
import { dueEffects } from "../src/data/effects/index.ts";
import { coreWriters } from "../src/effects/writers.ts";
import type { Effect, EffectRow } from "../src/effects/contract.ts";
import { resumeWritesForTests, stopWrites, writeBudget } from "../src/github/write.ts";
import { setRepoSwitches } from "../src/data/control/index.ts";
import { applyPlaces, type PlaceEvent } from "../src/item/place.ts";
import { openBurst } from "../src/data/merge/train.ts";
import { expectFlat } from "./helpers/query-count.ts";
import { queuedSetup, setup, trainMerge } from "./helpers/queue-world.ts";
import { T0, T1, type World } from "./world-db.ts";

/** T1 as the service writes times: the outbox moves its `now` on as it runs and compares times as text, milliseconds included. */
const AT = new Date(T1).toISOString();

afterEach(() => { installFactsDeps({}); installEffectWriters({}); forgetTold(); });

/** A fake GitHub for both writes, which records each write's target (`comment` or `check` and the PR number). */
function fakeGitHub(): { exec: Exec; seen: string[] } {
  const seen: string[] = [];
  let id = 0;
  const exec: Exec = async (_cmd, args, opts) => {
    // A status comment's writer reads the item's update time just before it posts: a read, not a write.
    if (args.includes(".updated_at")) return { code: 0, stdout: "2026-01-01T00:00:00Z\n", stderr: "" };
    const check = args.some((a) => a.includes("check-runs"));
    const body = (check ? JSON.parse(opts?.input ?? "{}") : {}) as { head_sha?: string };
    // `gh api -X POST repos/<owner>/<repo>/issues/<number>/comments` for a status comment, answered with the comment, `gh api ...
    // check-runs` with the head in its body for a check.
    const posted = /\/issues\/(\d+)\/comments$/.exec(args.find((a) => a.startsWith("repos/")) ?? "")?.[1];
    seen.push(check ? `check ${body.head_sha?.replace(/a+$/, "")}` : `comment ${posted ?? args[args.indexOf("comment") + 1]}`);
    if (check) return { code: 0, stdout: JSON.stringify({ id: ++id }), stderr: "" };
    const url = `https://github.com/x/app/pull/1#issuecomment-${++id}`;
    return posted
      ? { code: 0, stdout: JSON.stringify({ id, node_id: `IC_${id}`, body: opts?.input ?? "", created_at: "2026-01-01T00:00:01Z", html_url: url, user: { login: "app[bot]", type: "Bot" } }), stderr: "" }
      : { code: 0, stdout: `${url}\n`, stderr: "" };
  };
  return { exec, seen };
}

/** The real writers of both kinds, on the fake GitHub. */
function install(exec: Exec): void {
  const mint = async () => "installation-token";
  installEffectWriters({
    "status-comment": (db, e, row) => writeStatusComment(db, e, row, { exec, mint }),
    "merge-check": (db, e, row) => writeMergeCheck(db, e, row, { exec, mint }),
  });
}

/**
 * Statements each write may add: the item's claim, the identity the write is made as (read for its lane and its audit row), the
 * audit row added before the call, and its finish with the settle after it. The round reads the grant's switches and rows, and
 * books the write budget, once.
 */
const PER_WRITE = 6;

/**
 * A status comment's writer also reads the PR's status row and item row and its repo's grant (two), saves the status row, and
 * stores the comment it posted in the mirror with the item's comment count and update time (two) after reading the names a comment
 * addresses the pipeline by (three), so its webhook delivery reads nothing again.
 */
const PER_STATUS = PER_WRITE + 10;
/** A merge check's writer also reads what the check is wanted for (five) and its repo's grant (two); its check run is not paced. */
const PER_CHECK = PER_WRITE + 7;

/** `n` comment effects, one on each of PRs 1..n. */
const comments = (n: number): Effect[] => Array.from({ length: n }, (_, i) => ({ kind: "comment", item: { repo: "app", number: i + 1 }, as: null, key: `comment:${i + 1}`, body: `hello ${i + 1}` }));

test("a comment costs a fixed number of statements, however many one run sends", async () => {
  await expectFlat(async (size) => {
    const w = await setup(size);
    installEffectWriters(coreWriters({ exec: fakeGitHub().exec }));
    await enqueue(w.db, comments(size), AT);
    return { db: w.db, run: async () => assert.equal((await runOutbox(w.db, AT)).sent, size) };
  }, 3, 8, { perEffect: PER_WRITE });
});

test("a status comment costs a fixed number of statements, however many one run sends", async () => {
  await expectFlat(async (size) => {
    const w = await setup(size);
    install(fakeGitHub().exec);
    assert.equal(await queueStatusEffects(w.db, AT), size);
    return { db: w.db, run: async () => assert.equal((await runOutbox(w.db, AT)).sent, size) };
  }, 3, 8, { perEffect: PER_STATUS });
});

test("a merge check costs a fixed number of statements, however many one run sends", async () => {
  await expectFlat(async (size) => {
    const w = await setup(size);
    install(fakeGitHub().exec);
    assert.equal(await queueMergeCheckEffects(w.db, AT), size);
    return { db: w.db, run: async () => assert.equal((await runOutbox(w.db, AT)).sent, size) };
  }, 3, 8, { perEffect: PER_CHECK });
});

/**
 * Statements one write sent alone may cost: the read of what was posted, the guard, the audit around the call and the save. A
 * comment's audit also reads its earlier tries and the write pace (src/github/write.ts), and a new status comment is stored in
 * the mirror (two, after three reads of the names a comment addresses the pipeline by); neither reads the item's state or view.
 */
const ONE_WRITE = { "merge-check": 8, "status-comment": 16 } as const;

/** Item #1's pending row of `kind`, as the outbox reads it. */
async function rowOf(w: World, kind: "merge-check" | "status-comment"): Promise<EffectRow> {
  const rows = await dueEffects(w.db, new Date(Date.parse(AT) + 60_000).toISOString(), 50);
  return rows.find((r) => r.effect.kind === kind && r.effect.item.number === 1)!;
}

/** The statements of item #1's write of `kind` sent alone, with `n` PRs queued beside it. */
async function oneWrite(n: number, kind: "merge-check" | "status-comment"): Promise<number> {
  const w = await setup(n);
  const { exec, seen } = fakeGitHub();
  const mint = async () => "installation-token";
  assert.equal(kind === "merge-check" ? await queueMergeCheckEffects(w.db, AT) : await queueStatusEffects(w.db, AT), n);
  const row = await rowOf(w, kind);
  const e = row.effect;
  const { stats } = await w.db.meter(async (): Promise<unknown> => e.kind === "merge-check"
    ? await writeMergeCheck(w.db, e, row, { exec, mint })
    : e.kind === "status-comment" ? await writeStatusComment(w.db, e, row, { exec, mint }) : null);
  assert.equal(seen.length, 1, "the write went out");
  return stats.statements;
}

for (const kind of ["merge-check", "status-comment"] as const) {
  test(`a ${kind} write costs a few statements, no more with more items queued`, async () => {
    const one = await oneWrite(1, kind);
    const many = await oneWrite(8, kind);
    assert.ok(many <= one, `${many} statements with 8 items queued against ${one} with 1`);
    assert.ok(one <= ONE_WRITE[kind], `${one} statements for one write`);
  });
}

test("the status pass reads the views of queued PRs once per chunk of up to a hundred, not once per PR", async () => {
  await expectFlat(async (size) => {
    const w = await setup(size);
    return { db: w.db, run: async () => assert.equal(await queueStatusEffects(w.db, AT), size) };
  }, 2, 12);
});

test("the merge-check pass reads the views of queued PRs once per chunk of up to a hundred, not once per PR", async () => {
  await expectFlat(async (size) => {
    const w = await setup(size);
    return { db: w.db, run: async () => assert.equal(await queueMergeCheckEffects(w.db, AT), size) };
  }, 2, 12);
});

const noMerge = { run: async () => ({ events: [], batches: [] }) } as never;

test("a job whose time is up leaves the writes it did not reach pending and unclaimed, and the next job sends each once", async () => {
  const w = await setup(4);
  const gh = fakeGitHub();
  install(gh.exec);
  const at = new Date().toISOString();
  await queueStatusEffects(w.db, at);
  await queueMergeCheckEffects(w.db, at);
  const before = await w.rows("SELECT id, next_at FROM effects WHERE state = 'pending' ORDER BY id");
  assert.equal(before.length, 8);
  const done = async (): Promise<number> => Number((await w.db.prepare("SELECT COUNT(*) AS n FROM effects WHERE state = 'done'").get())!.n);
  const k = 3;
  await effectsStep(w.db, at, undefined, { timeUp: async () => (await done()) >= k });
  // Writes of other items already going when the time ran out still finish.
  const sent = await done();
  assert.ok(sent >= k && sent < k + EFFECTS_AT_ONCE && sent < before.length, `the job stops once its time is up: ${sent} of ${before.length} sent, time up after ${k}`);
  const left = await w.rows("SELECT id, next_at, leased_until FROM effects WHERE state = 'pending' ORDER BY id");
  assert.equal(left.length, before.length - sent);
  assert.deepEqual(left, left.map((r) => ({ id: r.id, next_at: before.find((b) => b.id === r.id)?.next_at, leased_until: null })), "the rows not reached keep their next_at and hold no claim");
  assert.equal(await effectsWork(w.db, at), true, "the rows left make the next job due");

  await effectsStep(w.db, at, undefined, { timeUp: async () => false });
  assert.equal(await w.rows("SELECT id FROM effects WHERE state = 'pending'").then((r) => r.length), 0);
  assert.equal(gh.seen.length, 8);
  assert.equal(new Set(gh.seen).size, gh.seen.length, `each write reached GitHub once: ${gh.seen.join(", ")}`);
});

test("the effects job sends the due writes and runs no merge pass, CI read or status pass", async () => {
  const w = await setup(2);
  await enqueue(w.db, [{ item: { repo: "app", number: 1 }, as: null, key: "comment:app#1", kind: "comment", body: "hello" }], AT);
  const passed: string[] = [];
  const merge = { run: async (_db: unknown, repo: string) => { passed.push(repo); return { events: [], batches: [] }; } } as never;
  let read = 0;
  const querier = { query: async () => { read++; throw new Error("no CI read in the effects job"); }, spent: 0, remaining: null };
  const sent: string[] = [];
  await effectsStep(w.db, AT, { querier, merge, send: async (_db, row) => { sent.push(row.effect.kind); return { ok: true, result: null }; } });
  assert.deepEqual(sent, ["comment"]);
  assert.deepEqual(passed, [], "no merge pass, though the repo has a queue");
  assert.equal(read, 0, "no CI read");
  assert.deepEqual(await w.rows("SELECT kind FROM effects WHERE kind IN ('status-comment', 'merge-check')"), [], "no status comment or merge check queued");
  assert.equal(await mergeWork(w.db, AT, { queues: true, ci: false }), true, "the queue keeps the merge job due");
});

test("a PR that left the merge queue wakes its repo's merge pass in the merge job, though the repo has no queue left, and reaches no writer", async () => {
  const w = await setup(0);
  await enqueue(w.db, [{ item: { repo: "app", number: 1 }, as: null, key: "leave-merge:app#1:h1:t", kind: "leave-merge", head: "h1" }], AT);
  assert.equal(await mergeWork(w.db, AT, { queues: false, ci: false }), true, "the leave makes the next merge job due");
  assert.equal(await effectsWork(w.db, AT), false, "it makes no effects job due");
  const sent: string[] = [];
  const send = async (_db: unknown, row: { effect: { kind: string } }) => { sent.push(row.effect.kind); return { ok: true as const, result: null }; };
  // An effects job before the merge job leaves the wake pending.
  await effectsStep(w.db, AT, { querier: null, merge: noMerge, send });
  assert.deepEqual(await w.rows("SELECT state FROM effects"), [{ state: "pending" }]);
  const passed: string[] = [];
  const merge = { run: async (_db: unknown, repo: string) => { passed.push(repo); return { events: [], batches: [] }; } } as never;
  await mergeStep(w.db, AT, { querier: null, merge, send });
  assert.deepEqual(passed, ["app"]);
  assert.deepEqual(sent, [], "no writer is called for it");
  assert.deepEqual(await w.rows("SELECT state FROM effects"), [{ state: "done" }]);
  assert.equal(await mergeWork(w.db, AT, { queues: false, ci: false }), false);
});

test("a merge job whose time is up starts no merge pass past each worker's first, and the repos left keep the next job due", async () => {
  const w = await setup(0);
  const repos = Array.from({ length: MERGE_PASSES_AT_ONCE + 4 }, (_, i) => `r${String(i).padStart(2, "0")}`);
  for (const [i, repo] of repos.entries()) {
    await w.db.prepare("INSERT INTO tracked_repos (name, added_by, added_at, pipeline) VALUES (?, 'op', ?, 1)").run(repo, T0);
    await w.db.prepare("INSERT INTO item_state (repo, number, kind, state, goal, wait_kind, wait_ref, wait_since, merge_head, merge_mode, merge_queued_at, updated_at) VALUES (?, ?, 'pr', 'waiting', 'merge', 'ci', ?, ?, 'h', 'direct', ?, ?)").run(repo, i + 1, `queue:${repo}`, T0, T0, T0);
  }
  const passOf = (late: boolean, at: string) => async (): Promise<string[]> => {
    const passed: string[] = [];
    const merge = { run: async (_db: unknown, repo: string) => { passed.push(repo); await new Promise((r) => setTimeout(r, 1)); return { events: [], batches: [] }; } } as never;
    await mergeStep(w.db, at, { querier: null, merge }, { timeUp: async () => late });
    return passed;
  };
  const late = await passOf(true, T1)();
  assert.ok(late.length <= MERGE_PASSES_AT_ONCE && late.length < repos.length, `${late.length} of ${repos.length} repos passed once time was up`);
  assert.equal(await mergeWork(w.db, T1, { queues: true, ci: false }), true);
  // A repo passed is due again once its queue's poll comes round.
  const all = await passOf(false, new Date(Date.parse(T1) + QUEUE_POLL_MS + 1000).toISOString())();
  assert.deepEqual([...all].sort(), repos, "with time left every due repo is passed");
});

test("a row a running merge job stamps before a status pass and commits after it still gets its status comment from the next pass", async () => {
  const w = await setup(2);
  const at = (min: number): string => new Date(Date.parse(T1) + min * 60_000).toISOString();
  await w.db.prepare("INSERT INTO jobs (step, params, requested_by, requested_at, state, started_at) VALUES ('merge', '{}', 'core', ?, 'running', ?)").run(at(0), at(0));
  // The first pass queues every candidate's comment.
  assert.ok((await statusStep(w.db, at(2))).did >= 2);
  await w.db.prepare("DELETE FROM effects").run();
  // The merge job's change of PR 1, stamped at minute 1, committed after the pass of minute 2; then the job ends.
  await w.db.prepare("UPDATE item_state SET updated_at = ? WHERE repo = 'app' AND number = 1").run(at(1));
  await w.db.prepare("UPDATE jobs SET state = 'done', ended_at = ? WHERE step = 'merge'").run(at(3));
  await statusStep(w.db, at(4));
  assert.deepEqual(await w.rows("SELECT number FROM effects WHERE kind = 'status-comment'"), [{ number: 1 }], "PR 1's comment is queued again, PR 2's row did not change");
});

test("the schedule queues a merge job for a merge wake, and a status job once a merge job that acted has ended", async () => {
  const w = await setup(0);
  const at = Date.parse(T1);
  await enqueue(w.db, [{ item: { repo: "app", number: 1 }, as: null, key: "leave-merge:app#1:h1:t", kind: "leave-merge", head: "h1" }], AT);
  const live = async (): Promise<string[]> => (await w.rows("SELECT step FROM jobs WHERE state IN ('queued', 'running')")).map((r) => String(r.step));
  await scheduleCore(w.db, at, "v1");
  assert.ok((await live()).includes("merge"), "the wake queues a merge job");
  assert.ok(!(await live()).includes("effects") && !(await live()).includes("status"), `no effects or status job: ${(await live()).join(", ")}`);
  await w.db.prepare("UPDATE jobs SET state = 'done', started_at = ?, ended_at = ?, acted = 1 WHERE step = 'merge'").run(AT, AT);
  await scheduleCore(w.db, at + 1000, "v1");
  assert.ok((await live()).includes("status"), "the merge job's end queues a status job");
  await w.db.prepare("UPDATE jobs SET state = 'done', started_at = ?, ended_at = ? WHERE step = 'status'").run(AT, AT);
  await scheduleCore(w.db, at + 2000, "v1");
  assert.ok(!(await live()).includes("status"), "no second status job for the same merge job");
});

test("a status job is due for an acting merge job behind a newer one, a cancelled one, a failed status job after a minute, and a row change", async () => {
  const w = await setup(1);
  const base = Date.parse(T1);
  const iso = (ms: number): string => new Date(base + ms).toISOString();
  const status = async () => (await loadLastJobPerStep(w.db, ["status"])).get("status");
  const add = async (step: string, state: string, at: number) => w.db.prepare("INSERT INTO jobs (step, params, requested_by, requested_at, state, started_at, ended_at, acted) VALUES (?, '{}', 'core', ?, ?, ?, ?, 0)").run(step, iso(at), state, iso(at), iso(at + 100));
  // A status job at 1 s; its newest merge job acted nothing, but an older one that ended after the request acted.
  await add("status", "done", 1000);
  await w.db.prepare("UPDATE item_state SET updated_at = ?").run(iso(0));
  assert.equal(await statusDue(w.db, base + 2000, await status()), false, "nothing changed since the status job");
  await add("merge", "done", 900);
  await w.db.prepare("UPDATE jobs SET acted = 2, ended_at = ? WHERE step = 'merge'").run(iso(1500));
  await add("merge", "done", 1600);
  assert.equal(await statusDue(w.db, base + 3000, await status()), true, "an acting merge job hidden behind a newer one still counts");
  await w.db.prepare("DELETE FROM jobs WHERE step = 'merge'").run();
  await add("merge", "cancelled", 1600);
  assert.equal(await statusDue(w.db, base + 3000, await status()), true, "a cancelled merge job may have changed rows");
  await w.db.prepare("DELETE FROM jobs WHERE step = 'merge'").run();
  // A row changed after the status job's request: due once a minute has passed since it.
  await w.db.prepare("UPDATE item_state SET updated_at = ?").run(iso(2000));
  assert.equal(await statusDue(w.db, base + 3000, await status()), false, "a row change alone waits for the minute");
  assert.equal(await statusDue(w.db, base + 62_000, await status()), true, "a row change queues a status job after the minute");
  // A failed status job is tried again after a minute.
  await w.db.prepare("UPDATE item_state SET updated_at = ?").run(iso(0));
  await w.db.prepare("UPDATE jobs SET state = 'failed' WHERE step = 'status'").run();
  assert.equal(await statusDue(w.db, base + 3000, await status()), false);
  assert.equal(await statusDue(w.db, base + 62_000, await status()), true);
});

test("a pass's queue places cost a fixed number of statements, and each queued PR's wait holds its new place", async () => {
  const head = (i: number) => `${i}`.padEnd(40, "a");
  const placesOf = (n: number, until: string): PlaceEvent[] => Array.from({ length: n }, (_, i) => ({ kind: "car-place", item: { repo: "app", number: i + 1 }, head: head(i + 1), place: { in: "queue", wait: { kind: "pace", until } } }));
  const { large } = await expectFlat(async (size) => {
    const w = await setup(size);
    return { db: w.db, run: async () => assert.deepEqual(await applyPlaces(w.db, placesOf(size, T1), AT), []) };
  }, 3, 8, { perEffect: 0 });
  assert.ok(large.statements <= 8, `${large.statements} statements for 8 places`);

  // Through the merge job: the pass's places reach each row's wait.
  const w = await setup(3);
  const later = new Date(Date.parse(T1) + 60_000).toISOString();
  const lines = async () => Number((await w.db.prepare("SELECT COUNT(*) AS n FROM item_events").get())!.n);
  const before = await lines();
  const merge = { run: async (_db: unknown, _repo: string, _job: unknown, apply: (e: unknown) => Promise<void>) => {
    for (const e of placesOf(3, later)) await apply(e);
    return { events: [], batches: [] };
  } } as never;
  await mergeStep(w.db, AT, { querier: null, merge, send: async () => ({ ok: true, result: null }) });
  const waits = await w.rows("SELECT number, wait_ref, wait_detail FROM item_state ORDER BY number");
  assert.deepEqual(waits.map((r) => [r.wait_ref, JSON.parse(String(r.wait_detail)).close]), [1, 2, 3].map(() => ["queue:app", { kind: "pace", until: later }]));
  assert.equal(await lines(), before, "a new queue place writes no history line");
  // A car place for a PR that waits in the queue is the reducer's.
  const car: PlaceEvent = { kind: "car-place", item: { repo: "app", number: 1 }, head: head(1), place: { in: "car", car: 7, index: 1, of: 1, minutesLeft: null } };
  assert.deepEqual(await applyPlaces(w.db, [car], AT), [car]);
});

const headOf = (n: number): string => `${n}`.padEnd(40, "a");
const carPlace = (number: number, car: number, index: number): PlaceEvent => ({ kind: "car-place", item: { repo: "app", number }, head: headOf(number), place: { in: "car", car, index, of: 2, minutesLeft: 10 } });
const queuePlace = (number: number): PlaceEvent => ({ kind: "car-place", item: { repo: "app", number }, head: headOf(number), place: { in: "queue", wait: { kind: "pace", until: T1 } } });
const detailOf = async (w: World, n: number) => JSON.parse(String((await w.rows("SELECT wait_detail FROM item_state WHERE number = ?", n))[0]!.wait_detail));

/** A car of PRs 1..n whose PR #70 has one check running and one passed, each PR waiting in it with the counts of an earlier read. */
async function inCar(n: number, held: (i: number) => { held?: string; until?: string } = () => ({})): Promise<{ w: World; car: number }> {
  const w = await setup(n);
  const numbers = Array.from({ length: n }, (_, i) => i + 1);
  const { id } = await openBatch(w.db, { repo: "app", baseSha: "main0", commitSha: "tip0", parentId: null, taskId: null, members: numbers.map((i) => ({ number: i, head_oid: headOf(i) })), at: T0, build: null, runId: "car", prs: numbers });
  await updateBatches(w.db, "app", [{ id, at: T0, set: { state: "open", pr_number: 70, pr_url: "https://github.com/o/app/pull/70" } }]);
  await w.db.prepare("INSERT INTO pr_checks (repo, number, head_oid, state, is_draft, overall, checks, mergeable, maintainer_can_modify, fetched_at) VALUES ('app', 70, 'tip0', 'OPEN', 0, 'pending', ?, 'MERGEABLE', 1, ?)")
    .run(JSON.stringify([{ name: "a", state: "pending" }, { name: "b", state: "success" }]), T1);
  for (const i of numbers) {
    const detail = { head: headOf(i), running: 2, total: 2, batch: id, ...held(i), car: { index: 2, of: 2, minutesLeft: 30 } };
    await w.db.prepare("UPDATE item_state SET wait_ref = ?, wait_detail = ? WHERE number = ?").run(`batch:${id}`, JSON.stringify(detail), i);
  }
  return { w, car: id };
}

test("a car place written directly holds the car's PR and its CI counts as stored now", async () => {
  const { w, car } = await inCar(1);
  assert.deepEqual(await applyPlaces(w.db, [carPlace(1, car, 1)], AT), []);
  const d = await detailOf(w, 1);
  assert.deepEqual([d.car.index, d.car.minutesLeft, d.car.pr?.number], [1, 10, 70]);
  assert.deepEqual([d.running, d.total], [1, 2]);
});

test("a car held for a retry keeps its hold until the retry time, then its place is the reducer's", async () => {
  const later = new Date(Date.parse(AT) + 60_000).toISOString();
  const { w, car } = await inCar(2, (i) => ({ held: "not yet", until: i === 1 ? later : AT }));
  const due = carPlace(2, car, 1);
  assert.deepEqual(await applyPlaces(w.db, [carPlace(1, car, 1), due], AT), [due]);
  const d = await detailOf(w, 1);
  assert.deepEqual([d.held, d.until, d.car.index], ["not yet", later, 1]);
  assert.equal((await detailOf(w, 2)).car.index, 2);
});

test("all of an item's places go to the reducer when a later one does not fit its row", async () => {
  const w = await setup(2);
  const events = [queuePlace(1), queuePlace(2), carPlace(1, 7, 1)];
  assert.deepEqual(await applyPlaces(w.db, events, AT), [events[0], events[2]]);
  assert.equal((await detailOf(w, 1)).close, undefined);
  assert.equal((await detailOf(w, 2)).close?.kind, "pace");
});

test("a place whose row changed between the read and the write goes to the reducer", async () => {
  const w = await setup(2);
  // Another writer moves PR 1's row on after the rows were read, right before the places' write.
  const write = w.db.write;
  let moved = false;
  w.db.write = (async (fn, o) => {
    if (!moved) {
      moved = true;
      await w.db.prepare("UPDATE item_state SET version = version + 1 WHERE number = 1").run();
    }
    return await write.call(w.db, fn, o);
  }) as typeof write;
  const left = await applyPlaces(w.db, [queuePlace(1), queuePlace(2)], AT);
  w.db.write = write;
  assert.deepEqual(left, [queuePlace(1)]);
  assert.equal((await detailOf(w, 1)).close, undefined);
});

test("when the places cannot be applied together, each goes through the reducer", async () => {
  const w = await setup(3);
  // An unreadable row fails the one read of all rows, and the reducer's step of that item alone.
  await w.db.prepare("UPDATE item_state SET wait_detail = '{' WHERE number = 1").run();
  const merge = { run: async (_db: unknown, _repo: string, _job: unknown, apply: (e: unknown) => Promise<void>) => {
    for (const n of [1, 2, 3]) await apply(queuePlace(n));
    return { events: [], batches: [] };
  } } as never;
  await mergeStep(w.db, AT, { querier: null, merge, send: async () => ({ ok: true, result: null }) });
  for (const n of [2, 3]) assert.equal((await detailOf(w, n)).close?.kind, "pace", `PR ${n}`);
});

/** The comment effects' state and error, by PR number. */
const effectStates = async (w: World): Promise<Map<number, { state: string; error: string | null }>> =>
  new Map((await w.rows("SELECT number, state, error FROM effects WHERE kind = 'comment' ORDER BY id")).map((r) => [Number(r.number), { state: String(r.state), error: r.error === null ? null : String(r.error) }]));

test("a round's grant reads refuse a comment in a repo whose switch is off and one on an item the core does not hold", async () => {
  const w = await setup(2);
  await w.db.prepare("INSERT INTO tracked_repos (name, added_by, added_at, pipeline) VALUES ('other', 'op', ?, 0)").run(T0);
  await setRepoSwitches(w.db, [{ repo: "other", on: false }], "op");
  await w.db.prepare("INSERT INTO item_state (repo, number, kind, state, updated_at) VALUES ('other', 1, 'pr', 'idle', ?)").run(T0);
  await w.db.prepare("DELETE FROM item_state WHERE repo = 'app' AND number = 2").run();
  const gh = fakeGitHub();
  installEffectWriters(coreWriters({ exec: gh.exec }));
  await enqueue(w.db, [...comments(2), { kind: "comment", item: { repo: "other", number: 1 }, as: null, key: "comment:other", body: "hello other" }], AT);
  const out = await runOutbox(w.db, AT);
  assert.equal(out.sent, 1);
  assert.deepEqual(gh.seen, ["comment 1"], "only the comment its grant lets through reaches GitHub");
  const rows = await w.rows("SELECT repo, number, state, error FROM effects WHERE kind = 'comment' ORDER BY id");
  assert.equal(rows[1]!.state, "pending");
  assert.match(String(rows[1]!.error), /not an item the item core holds/);
  assert.equal(rows[2]!.state, "pending");
  assert.match(String(rows[2]!.error), /the repo's switch is off/);
});

test("a round books the write budget once: it sends what the minute has room for and leaves the rest pending as paced", async () => {
  const w = await setup(5);
  // The box account's writes have used all but two of the minute's budget, ten seconds ago: the minute frees too late to wait for.
  const room = 2;
  const used = new Date(Date.now() - 10_000).toISOString();
  for (let i = 0; i < 80 - room; i++) {
    await w.db.prepare("INSERT INTO audit (at, login, action, target, details) VALUES (?, 'core', 'core-comment', 'app#99', ?)").run(used, JSON.stringify({ identity: "legacy", paceOwner: "", state: "done" }));
  }
  const gh = fakeGitHub();
  installEffectWriters(coreWriters({ exec: gh.exec }));
  await enqueue(w.db, comments(5), AT);
  let bookings = 0;
  const stop = w.db.observe((e) => { if (e.kind === "query" && /^insert into "write_pace"/i.test(e.sql.trim())) bookings++; });
  const out = await runOutbox(w.db, AT);
  stop();
  assert.equal(out.sent, room);
  assert.equal(gh.seen.length, room, "no write past the room reaches GitHub");
  assert.equal(out.paced, 5 - room);
  assert.equal(bookings, 1, "the round books its budget in one insert");
  const states = [...(await effectStates(w)).values()];
  assert.equal(states.filter((s) => s.state === "pending" && /write budget/.test(s.error ?? "")).length, 5 - room);
  assert.deepEqual(await w.rows("SELECT at FROM write_pace"), [], "the booking is gone once the round is over");
  const sent = await w.rows("SELECT details FROM audit WHERE action = 'core-comment' AND target <> 'app#99'");
  assert.equal(sent.length, room);
  for (const r of sent) {
    const d = JSON.parse(String(r.details)) as { state?: string; paceOwner?: string };
    assert.equal(d.state, "done");
    assert.equal(d.paceOwner, "", "a write made on the booking still counts toward its key");
  }
});

test("a booked slot is not used while another writer's secondary-limit failure pauses its key", async () => {
  const w = await setup(1);
  const pace = { identity: "legacy", owner: "" };
  const budget = writeBudget(w.db, async () => [{ target: "app#1" }]);
  const now = Date.now();
  assert.equal(await budget.pausedFor(pace, now), 0, "nothing pauses the key yet");
  // Another job's write on the key fails with the secondary limit after the booking.
  await w.db.prepare("INSERT INTO audit (at, login, action, target, details) VALUES (?, 'core', 'core-comment', 'app#99', ?)")
    .run(new Date(now + 1500).toISOString(), JSON.stringify({ identity: "legacy", paceOwner: "", state: "failed", error: "You have exceeded a secondary rate limit" }));
  assert.ok(await budget.pausedFor(pace, now + 2000) > 0, "the pause is seen by the writes on the booking");
  assert.equal(await budget.pausedFor({ identity: "legacy", owner: "other" }, now + 2000), 0, "another key is not paused");
});

test("a stop waits until a sent comment's audit row and its effect's settle are recorded", async () => {
  const w = await setup(1);
  const gh = fakeGitHub();
  const real = coreWriters({ exec: gh.exec });
  let posted = (): void => {};
  const reached = new Promise<void>((r) => { posted = r; });
  let go = (): void => {};
  const held = new Promise<void>((r) => { go = r; });
  installEffectWriters({ comment: async (db, e, row, batch) => { const r = await real.comment!(db, e, row, batch); posted(); await held; return r; } });
  await enqueue(w.db, comments(1), AT);
  try {
    const run = runOutbox(w.db, AT);
    await reached;
    let stopped = false;
    const stopping = stopWrites("the job is stopping", 10_000).then((n) => { stopped = true; return n; });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(stopped, false, "the stop waits for the write being recorded");
    go();
    assert.equal(await stopping, 0, "nothing is left in flight");
    assert.equal((await effectStates(w)).get(1)?.state, "done", "the effect settled before the stop returned");
    assert.deepEqual((await run).sent, 1);
    const audit = await w.rows("SELECT details FROM audit WHERE action = 'core-comment'");
    assert.deepEqual(audit.map((r) => (JSON.parse(String(r.details)) as { state: string }).state), ["done"], "no started row is left");
    assert.deepEqual(gh.seen, ["comment 1"]);
  } finally {
    resumeWritesForTests();
  }
});

const total = (m: ReadonlyMap<number, number>): number => [...m.values()].reduce((a, b) => a + b, 0);

const noWrites = async () => ({ ok: true as const, result: null });

/**
 * The statements each event of a merge pass adds, from runs at two sizes: the real pass over `size` queued PRs, each told its
 * place, as a job runs it (in a settings snapshot that sees the job's own writes), its events applied as mergeStep applies them,
 * inside a pass's shared reads (`inPass`) or each on its own.
 */
async function perEvent(inPass: boolean): Promise<number> {
  const statements = async (size: number): Promise<number> => {
    forgetTold();
    const w = await queuedSetup(size);
    const merge = trainMerge();
    const apply: ApplyMergeEvent = async (e) => { await emit(w.db, { item: e.item, at: AT, kind: "merge-event", event: e }); };
    const pass = () => merge.run(w.db, "app", { id: 0, resumes: 0 }, apply);
    const { stats } = await w.db.meter(() => withSettingsSnapshot(w.db, () => (inPass ? withSharedReads(w.db, pass) : pass()), undefined, { watchWrites: true }));
    assert.equal(total(merge.told), size, "every queued PR is told its place");
    return stats.statements;
  };
  const small = await statements(3), large = await statements(8);
  return (large - small) / (8 - 3);
}

test("a merge pass's events share the repo-wide reads: each costs fewer statements than the same event outside a pass", async () => {
  const inside = await perEvent(true), outside = await perEvent(false);
  assert.ok(inside < outside, `statements per event: ${inside} inside a pass, ${outside} outside one`);
});

test("a merge pass started before its time is up stops between places, and later jobs tell each PR its place once", async () => {
  const n = 6, k = 2;
  const w = await queuedSetup(n);
  const merge = trainMerge();
  await mergeStep(w.db, AT, { querier: null, merge, send: noWrites }, { timeUp: async () => total(merge.told) >= k });
  const first = total(merge.told);
  assert.ok(first >= k && first < n, `the pass stops once its time is up: ${first} of ${n} places told, time up after ${k}`);
  assert.equal(await mergeWork(w.db, AT, { queues: true, ci: false }), true, "the repo's queue keeps the next job due");

  // Jobs whose time is up before their passes start still tell a place each, until every PR has heard its place.
  for (let job = 0; job < n && total(merge.told) < n; job++) {
    const before = total(merge.told);
    await mergeStep(w.db, AT, { querier: null, merge, send: noWrites }, { timeUp: async () => true });
    assert.ok(total(merge.told) > before, "a pass that starts after the job's time is up tells a place");
  }
  await mergeStep(w.db, AT, { querier: null, merge, send: noWrites }, { timeUp: async () => false });
  assert.deepEqual([...merge.told].sort(([a], [b]) => a - b), Array.from({ length: n }, (_, i) => [i + 1, 1]), "each PR's place is told once");
});

test("a car that forms re-checks its members, not every PR waiting in the repo's queue", async () => {
  const k = 2;
  const cars: number[] = [];
  let db: World["db"] | null = null;
  await expectFlat(async (size) => {
    const w = await setup(size);
    // Each queued PR's final and pre-merge reviews are done at its head, so next() holds its merge on the queue, or on the car it joined.
    for (let n = 1; n <= size; n++) for (const scope of ["final", "pre-merge"]) {
      await w.db.prepare(`INSERT INTO tasks (repo, number, kind, scope, pushes, trigger, head_at_start, state, outcome, created_at, ended_at)
        VALUES ('app', ?, 'review', ?, 0, '{}', ?, 'done', 'replied', ?, ?)`).run(n, scope, `${n}`.padEnd(40, "a"), T0, T0);
    }
    const members = Array.from({ length: k }, (_, i) => ({ number: i + 1, head: `${i + 1}`.padEnd(40, "a"), resolved: false }));
    const [car] = await openBurst(w.db, [{ repo: "app", base: "b".repeat(40), tip: "c".repeat(40), below: null, root: "b".repeat(40), members, state: "open" }], AT, "t");
    cars.push(car!.id);
    db = w.db;
    const events = members.map((m) => ({ kind: "joined-car" as const, item: { repo: "app", number: m.number }, head: m.head, car: car!.id, place: { in: "car" as const, car: car!.id, index: 1, of: 1, minutesLeft: null } }));
    return { db: w.db, run: () => emitPass(w.db, { events, batches: [{ repo: "app", batch: car!.id, change: "formed" }] }, AT) };
  }, 4, 12);
  const waits = await db!.prepare("SELECT number, wait_ref FROM item_state WHERE repo = 'app' AND number <= ? ORDER BY number").all(k);
  assert.deepEqual(waits, Array.from({ length: k }, (_, i) => ({ number: i + 1, wait_ref: `batch:${cars[1]}` })), "the members wait on their car");
});
