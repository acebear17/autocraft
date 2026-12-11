// Core v2 no-new-failures rule (design 4.3): failures are keyed by test id or location, never by check name.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";
import { loadMainCiViews, saveMainFailures, savePrHeadFailures, type CheckFailures } from "../src/data/merge/index.ts";
import { noNewFailures } from "../src/mainci/no-new.ts";
import type { PrFacts } from "../src/item/contract.ts";

const at = "2026-11-29T00:00:00.000Z";
const main = "a".repeat(40);

test("a PR and main fail the same test in differently named checks: not new; another test or a red-main target is new", async () => {
  const db = await connectDb(":memory:");
  await putRepos(db, { name: "app" });
  await db.run(db.k.insertInto("main_ci").values({ repo: "app", head_sha: main, branch: "main", state: "red", failing: "[]", checks: "[]", committed_at: at, headline: null, first_seen_at: at, state_changed_at: at, updated_at: at }));
  const check: CheckFailures = { steps: [{ step: "test", keys: ["test a::t1", "src/x.rs:3"], targets: [], crash: false }], tests: ["a::t1"], summary: null, bad: null, runId: 1 };
  await saveMainFailures(db, { repo: "app", headSha: main, state: "read", keys: { "linux / test": check }, reason: null, readAt: at });
  const now = Date.parse(at) + 1000;
  const same = [{ id: "a::t1", check: "windows / unit" }];
  assert.equal(await noNewFailures(db, "app", { head: "p", base: main }, same, null, now), true);
  assert.equal(await noNewFailures(db, "app", { head: "p", base: null }, [{ id: "?", location: "src/x.rs:3" }], null, now), true);
  assert.equal(await noNewFailures(db, "app", { head: "p", base: main }, [...same, { id: "a::t2" }], null, now), false);
  assert.equal(await noNewFailures(db, "app", { head: "p", base: main }, same, same, now), false);
});

test("an unread main log is unknown, then new after the bound", async () => {
  const db = await connectDb(":memory:");
  await putRepos(db, { name: "app" });
  await db.run(db.k.insertInto("main_ci").values({ repo: "app", head_sha: main, branch: "main", state: "red", failing: "[]", checks: "[]", committed_at: at, headline: null, first_seen_at: at, state_changed_at: at, updated_at: at }));
  const t = Date.parse(at);
  assert.equal(await noNewFailures(db, "app", { head: "p", base: main }, [{ id: "a::t1" }], null, t + 1000), "unknown");
  assert.equal(await noNewFailures(db, "app", { head: "p", base: main }, [{ id: "a::t1" }], null, t + 25 * 3600_000), false);
});

test("a PR head whose log stays unread is unknown, then new a day after its first unread read, also across restarts", async () => {
  const db = await connectDb(":memory:");
  await putRepos(db, { name: "app" });
  await db.run(db.k.insertInto("main_ci").values({ repo: "app", head_sha: main, branch: "main", state: "red", failing: "[]", checks: "[]", committed_at: at, headline: null, first_seen_at: at, state_changed_at: at, updated_at: at }));
  const unread = async () => ({ kind: "unread" as const, why: "not yet", failure: { head: "p9", checks: [] }, permanent: false });
  const byCheck = [{ id: "check:win / unit", check: "win / unit" }];
  const t = Date.parse(at);
  // Each call reads the log afresh, as after a restart: the bound comes from the stored first unread read.
  assert.equal(await noNewFailures(db, "app", { head: "p9", base: null }, byCheck, null, t + 1000, unread), "unknown");
  assert.equal(await noNewFailures(db, "app", { head: "p9", base: null }, byCheck, null, t + 23 * 3600_000, unread), "unknown");
  assert.equal(await noNewFailures(db, "app", { head: "p9", base: null }, byCheck, null, t + 25 * 3600_000, unread), false);
});

test("a PR head read by an earlier process is judged from its stored read, without reading its logs again", async () => {
  const db = await connectDb(":memory:");
  await putRepos(db, { name: "app" });
  await db.run(db.k.insertInto("main_ci").values({ repo: "app", head_sha: main, branch: "main", state: "red", failing: "[]", checks: "[]", committed_at: at, headline: null, first_seen_at: at, state_changed_at: at, updated_at: at }));
  const check: CheckFailures = { steps: [{ step: "test", keys: ["test a::t1"], targets: [], crash: false }], tests: ["a::t1"], summary: null, bad: null, runId: 1 };
  await saveMainFailures(db, { repo: "app", headSha: main, state: "read", keys: { "linux / test": check }, reason: null, readAt: at });
  await savePrHeadFailures(db, { repo: "app", headSha: "p5", state: "read", keys: { "win / unit": check }, reason: null, readAt: at });
  const noRead = async (): Promise<never> => { throw new Error("read the logs again"); };
  assert.equal(await noNewFailures(db, "app", { head: "p5", base: main }, [{ id: "check:win / unit", check: "win / unit" }], null, Date.parse(at) + 1000, noRead), true);
});

test("an AutoCraft CI run that stopped at an earlier failed step than the default branch's is not excused by main's failures", async () => {
  const db = await connectDb(":memory:");
  await putRepos(db, { name: "app" });
  await db.run(db.k.insertInto("main_ci").values({ repo: "app", head_sha: main, branch: "main", state: "red", failing: "[]", checks: "[]", committed_at: at, headline: null, first_seen_at: at, state_changed_at: at, updated_at: at }));
  const failed = (step: string): CheckFailures => ({ steps: [{ step, keys: ["src/x.rs:3"], targets: [], crash: false }], tests: [], summary: null, bad: null, runId: null, stoppedAt: step });
  await saveMainFailures(db, { repo: "app", headSha: main, state: "read", keys: { "AutoCraft CI": failed("test") }, reason: null, readAt: at });
  const noRead = async (): Promise<never> => { throw new Error("read the logs again"); };
  const byCheck = [{ id: "check:AutoCraft CI", check: "AutoCraft CI" }];
  const now = Date.parse(at) + 1000;
  // The PR stopped at lint, so its tests never ran: the same location failing in main's test step does not excuse it.
  await savePrHeadFailures(db, { repo: "app", headSha: "p1", state: "read", keys: { "AutoCraft CI": failed("lint") }, reason: null, readAt: at });
  assert.equal(await noNewFailures(db, "app", { head: "p1", base: main }, byCheck, null, now, noRead), false);
  assert.equal(await noNewFailures(db, "app", { head: "p1", base: main }, byCheck, null, now, noRead, { byName: true }), false);
  // Stopped at the same step as main, with main's failures: not new.
  await savePrHeadFailures(db, { repo: "app", headSha: "p2", state: "read", keys: { "AutoCraft CI": failed("test") }, reason: null, readAt: at });
  assert.equal(await noNewFailures(db, "app", { head: "p2", base: main }, byCheck, null, now, noRead), true);
});

test("every failed step of a parallel run is compared, as one stop, also with a read stored before stops named the run", async () => {
  const { compareRead, recordMainFailures } = await import("../src/mainci/no-new.ts");
  const { readFailure } = await import("../src/task/ci-logs.ts");
  const { appendTaskLogs, claimTasks, createTasks, finishTask, insertCiRun, updateCiRun } = await import("../src/data/build/index.ts");
  const db = await connectDb(":memory:");
  await putRepos(db, { name: "app" });
  await db.run(db.k.insertInto("main_ci").values(mainRow(main, "red", at)));
  await db.run(db.k.insertInto("build_envs").values({ id: "w1", label: "w1", kind: "remote", slots: 4, key_hash: "none", created_at: at }));
  const plan = ["test-a", "test-b"].map((name) => ({ name, cmd: ["true"], network: "none" as const, timeoutSec: 60, parallel: "tests" }));
  /** An ended AutoCraft CI run at `head`: each step of the run fails the test named for it, or passes (null). */
  const build = async (number: number, head: string, tests: (string | null)[], ran = tests.length): Promise<void> => {
    const [id] = await createTasks(db, [{ step: "verify", repo: "app", number, headSha: head, plan }]);
    await claimTasks(db, "w1", [{ id: id! }], at);
    for (const [i, t] of tests.entries()) if (t) await appendTaskLogs(db, "w1", id!, plan[i]!.name, [panics(t)]);
    const results = tests.slice(0, ran).map((t, i) => ({ step: plan[i]!.name, exitCode: t ? 101 : 0, durationMs: 1, timedOut: false }));
    await finishTask(db, "w1", id!, { results, summary: null, sandbox: null, failed: true });
    const run = await insertCiRun(db, { repo: "app", number, head, taskId: id!, at });
    await updateCiRun(db, run!, { state: "ended", endedAt: at });
  };
  const gh = async (): Promise<string> => JSON.stringify({ check_runs: [{ id: 1, name: "AutoCraft CI", status: "completed", conclusion: "failure", started_at: at }] });
  const read = async (_db: unknown, repo: string, head: string) => await readFailure(gh, repo, head, [], compareRead(db, repo, head));
  const byCheck = [{ id: "check:AutoCraft CI", check: "AutoCraft CI" }];
  const compare = async (head: string) => await noNewFailures(db, "app", { head, base: main }, byCheck, null, Date.parse(at) + 1000, read);
  await build(0, main, ["a::t1", "a::t2"]);
  await recordMainFailures(db, gh, "app", main, new Date(at));
  // The first failed step fails main's test, a later one a test main does not.
  await build(1, "1".repeat(40), ["a::t1", "a::t3"]);
  assert.equal(await compare("1".repeat(40)), false);
  // Only a later step fails, with a test main fails there too.
  await build(2, "2".repeat(40), [null, "a::t2"]);
  assert.equal(await compare("2".repeat(40)), true);
  // A worker that stopped at the first failed step never ran the later one: main's run, which stopped in a later step, does not excuse it.
  await build(5, "5".repeat(40), ["a::t1", null], 1);
  assert.equal(await compare("5".repeat(40)), false);
  // A read stored before stops named the run holds its first failed step's own name: here the PR's, then main's.
  const old: CheckFailures = { steps: [{ step: "test-a", keys: ["test a::t1"], targets: [], crash: false }], tests: ["a::t1"], summary: null, bad: null, runId: null, stoppedAt: "test-a" };
  await savePrHeadFailures(db, { repo: "app", headSha: "3".repeat(40), state: "read", keys: { "AutoCraft CI": old }, reason: null, readAt: at });
  assert.equal(await compare("3".repeat(40)), true);
  await saveMainFailures(db, { repo: "app", headSha: main, state: "read", keys: { "AutoCraft CI": old }, reason: null, readAt: at });
  await build(4, "4".repeat(40), ["a::t1", null]);
  assert.equal(await compare("4".repeat(40)), true);
});

test("a red PR whose failing check is named by the mirror passes when its log's failures are main's, whatever the check names", async () => {
  const { ciFacts } = await import("../src/item/facts.ts");
  const { saveChecks } = await import("../src/github/pr-checks.ts");
  const db = await connectDb(":memory:");
  await putRepos(db, { name: "app" });
  await db.run(db.k.insertInto("main_ci").values({ repo: "app", head_sha: main, branch: "main", state: "red", failing: "[]", checks: "[]", committed_at: at, headline: null, first_seen_at: at, state_changed_at: at, updated_at: at }));
  const mainCheck: CheckFailures = { steps: [{ step: "test", keys: ["test a::t1"], targets: [], crash: false }], tests: ["a::t1"], summary: null, bad: null, runId: 1 };
  await saveMainFailures(db, { repo: "app", headSha: main, state: "read", keys: { "linux / test": mainCheck }, reason: null, readAt: at });
  const item = { repo: "app", number: 7 };
  const fail = (test: string) => async () => ({ kind: "failure" as const, failure: { head: "h", checks: [{ name: "win / unit", conclusion: "failure", runId: 2, steps: [{ job: "j", step: "test", tail: `---- ${test} stdout ----\nthread '${test}' panicked at src/x.rs:3:1:\nboom\n\nfailures:\n    ${test}\n` }] }] } });
  const save = async (head: string) => await saveChecks(db, [{ repo: "app", number: 7, head_oid: head, state: "OPEN", is_draft: false, overall: "failure", checks: [{ name: "win / unit", state: "failure", conclusion: "failure", run: 2 }], mergeable: "MERGEABLE", maintainer_can_modify: true }], at);
  await save("h1");
  assert.equal((await ciFacts(db, item, "h1", null, { readHead: fail("a::t1") })).noNewFailures, true);
  await save("h2");
  assert.equal((await ciFacts(db, item, "h2", null, { readHead: fail("a::other") })).noNewFailures, false);
  await save("h3");
  const unread = async () => ({ kind: "unread" as const, why: "not yet", failure: { head: "h3", checks: [] }, permanent: false });
  assert.equal((await ciFacts(db, item, "h3", null, { readHead: unread })).noNewFailures, "unknown");
});

// ---- the run's base (inventory ci 5), a read made while checks ran (ci 8), triage before a CI fix (ci 1, 2) ----------------

const later = "b".repeat(40);
const mainRow = (sha: string, state: string, seen: string) => ({ repo: "app", head_sha: sha, branch: "main", state, failing: "[]", checks: "[]", committed_at: seen, headline: null, first_seen_at: seen, state_changed_at: seen, updated_at: seen });
const panics = (test: string) => `---- ${test} stdout ----\nthread '${test}' panicked at src/x.rs:3:1:\nboom\n\nfailures:\n    ${test}\n`;

test("a superseded default-branch head carries the failures of the newest head before it that CI tested", async () => {
  const { mainFailingAt } = await import("../src/mainci/no-new.ts");
  const db = await connectDb(":memory:");
  await putRepos(db, { name: "app" });
  const t0 = "2026-11-29T00:00:00.000Z", t1 = "2026-11-29T01:00:00.000Z", t2 = "2026-11-29T02:00:00.000Z";
  const first = "c".repeat(40);
  // Superseded before any tested head is kept: nothing to carry.
  await db.run(db.k.insertInto("main_ci").values(mainRow(first, "superseded", t0)));
  assert.deepEqual(await mainFailingAt(db, "app", first, Date.parse(t0) + 1000), []);
  await db.run(db.k.insertInto("main_ci").values({ ...mainRow(main, "red", t1), failing: JSON.stringify([{ name: "linux / test", url: null }]) }));
  const check: CheckFailures = { steps: [{ step: "test", keys: ["test a::t1"], targets: [], crash: false }], tests: ["a::t1"], summary: null, bad: null, runId: 1 };
  await saveMainFailures(db, { repo: "app", headSha: main, state: "read", keys: { "linux / test": check }, reason: null, readAt: t1 });
  await db.run(db.k.insertInto("main_ci").values(mainRow(later, "superseded", t2)));
  const now = Date.parse(t2) + 1000;
  assert.deepEqual(await mainFailingAt(db, "app", later, now), [{ id: "a::t1" }]);
  assert.equal(await noNewFailures(db, "app", { head: "p", base: later }, [{ id: "a::t1" }], null, now), true);
  assert.equal(await noNewFailures(db, "app", { head: "p", base: later }, [{ id: "a::t2" }], null, now), false);
});

test("a stop-step check at a superseded default-branch head is judged by the tested head's stored stop", async () => {
  const db = await connectDb(":memory:");
  await putRepos(db, { name: "app" });
  const t1 = "2026-11-29T01:00:00.000Z", t2 = "2026-11-29T02:00:00.000Z";
  await db.run(db.k.insertInto("main_ci").values({ ...mainRow(main, "red", t1), failing: JSON.stringify([{ name: "AutoCraft CI", url: null }]) }));
  const failed = (step: string): CheckFailures => ({ steps: [{ step, keys: ["src/x.rs:3"], targets: [], crash: false }], tests: [], summary: null, bad: null, runId: null, stoppedAt: step });
  await saveMainFailures(db, { repo: "app", headSha: main, state: "read", keys: { "AutoCraft CI": failed("test") }, reason: null, readAt: t1 });
  await db.run(db.k.insertInto("main_ci").values(mainRow(later, "superseded", t2)));
  const noRead = async (): Promise<never> => { throw new Error("read the logs again"); };
  const byCheck = [{ id: "check:AutoCraft CI", check: "AutoCraft CI" }];
  const now = Date.parse(t2) + 1000;
  await savePrHeadFailures(db, { repo: "app", headSha: "s1", state: "read", keys: { "AutoCraft CI": failed("test") }, reason: null, readAt: t2 });
  assert.equal(await noNewFailures(db, "app", { head: "s1", base: later }, byCheck, null, now, noRead), true);
  await savePrHeadFailures(db, { repo: "app", headSha: "s2", state: "read", keys: { "AutoCraft CI": failed("lint") }, reason: null, readAt: t2 });
  assert.equal(await noNewFailures(db, "app", { head: "s2", base: later }, byCheck, null, now, noRead), false);
});

test("a PR's failures are main's only where its run's merge commit held a red default branch", async () => {
  const db = await connectDb(":memory:");
  await putRepos(db, { name: "app" });
  const t0 = "2026-11-29T00:00:00.000Z", t1 = "2026-11-29T02:00:00.000Z";
  // The default branch was green at t0 and broke a::t1 at t1.
  await db.run(db.k.insertInto("main_ci").values(mainRow(main, "green", t0)));
  await db.run(db.k.insertInto("main_ci").values(mainRow(later, "red", t1)));
  const mainCheck: CheckFailures = { steps: [{ step: "test", keys: ["test a::t1"], targets: [], crash: false }], tests: ["a::t1"], summary: null, bad: null, runId: 1 };
  await saveMainFailures(db, { repo: "app", headSha: later, state: "read", keys: { "linux / test": mainCheck }, reason: null, readAt: t1 });
  const readAt = (head: string, run: { attempt: number; createdAt: string } | null) => async () => ({ kind: "failure" as const, failure: { head, checks: [{ name: "unit", conclusion: "failure", runId: 5, run, steps: [{ job: "j", step: "test", tail: panics("a::t1") }] }] } });
  const byCheck = [{ id: "check:unit", check: "unit" }];
  const now = Date.parse(t1) + 3600_000;
  // Ran on the green branch: the PR broke a::t1 itself, though the default branch fails it now.
  assert.equal(await noNewFailures(db, "app", { head: "early", base: null }, byCheck, null, now, readAt("early", { attempt: 1, createdAt: "2026-11-29T01:00:00.000Z" })), false);
  // A rerun keeps the merge commit of its first attempt.
  assert.equal(await noNewFailures(db, "app", { head: "rerun", base: null }, byCheck, null, now, readAt("rerun", { attempt: 2, createdAt: "2026-11-29T01:00:00.000Z" })), false);
  // Ran after the default branch broke it: the failure is the default branch's.
  assert.equal(await noNewFailures(db, "app", { head: "after", base: null }, byCheck, null, now, readAt("after", { attempt: 1, createdAt: "2026-11-29T02:30:00.000Z" })), true);
  // A push run tested the branch alone.
  assert.equal(await noNewFailures(db, "app", { head: "push", base: null }, byCheck, null, now, readAt("push", null)), false);
});

test("a stored read that lacks a failing check is read again, and a check still missing then counts as new", async () => {
  const db = await connectDb(":memory:");
  await putRepos(db, { name: "app" });
  await db.run(db.k.insertInto("main_ci").values(mainRow(main, "red", at)));
  const check: CheckFailures = { steps: [{ step: "test", keys: ["test a::t1"], targets: [], crash: false }], tests: ["a::t1"], summary: null, bad: null, runId: 1 };
  await saveMainFailures(db, { repo: "app", headSha: main, state: "read", keys: { "linux / test": check }, reason: null, readAt: at });
  // Read while "win / unit" still ran: only "linux / test" is in it.
  await savePrHeadFailures(db, { repo: "app", headSha: "p6", state: "read", keys: { "linux / test": check }, reason: null, readAt: at });
  let reads = 0;
  const both = async () => { reads++; return { kind: "failure" as const, failure: { head: "p6", checks: ["linux / test", "win / unit"].map((name) => ({ name, conclusion: "failure", runId: 2, steps: [{ job: "j", step: "test", tail: panics("a::t1") }] })) } }; };
  const failing = ["linux / test", "win / unit"].map((c) => ({ id: `check:${c}`, check: c }));
  assert.equal(await noNewFailures(db, "app", { head: "p6", base: main }, failing, null, Date.parse(at) + 1000, both), true);
  assert.equal(reads, 1);
  const none = async () => { reads++; return { kind: "failure" as const, failure: { head: "p7", checks: [] } }; };
  assert.equal(await noNewFailures(db, "app", { head: "p7", base: main }, [{ id: "check:status", check: "status" }], null, Date.parse(at) + 1000, none), false);
  assert.equal(await noNewFailures(db, "app", { head: "p7", base: main }, [{ id: "check:status", check: "status" }], null, Date.parse(at) + 2000, none), false);
  assert.equal(reads, 2, "the stand-in is stored: no read at every pass");
});

// ---- node:test output (scripts/test.ts): failing tests by file and name, a killed file by its path ----------------------------

const STUCK = "a job that works in slices ends as a success before its deadline, with work left";
/** A failed `pnpm test` as scripts/test.ts prints it: its `failures by file` list, then node:test's failing-tests section. */
const nodeLog = (o: { ms: string; line: number; stack: number; extra?: string }): string => [
  "tests 812  pass 810  fail 2  skipped 0  cancelled 0  in 412 s",
  "",
  "failures by file (2 files):",
  "    1  test/runner.test.ts  -- killed: still running after 10 min",
  "    1  test/stuck-jobs.test.ts  -- The expression evaluated to a falsy value:",
  "",
  "slowest tests:",
  "  36.5 s  test/stuck-jobs.test.ts: x",
  "",
  "\u001b[31m✖ failing tests:\u001b[39m",
  "",
  `test at test/stuck-jobs.test.ts:${o.line}:1`,
  `\u001b[31m✖ ${STUCK} \u001b[90m(${o.ms}ms)\u001b[39m\u001b[39m`,
  "  AssertionError [ERR_ASSERTION]: The expression evaluated to a falsy value:",
  `      at TestContext.<anonymous> (file:///src/test/stuck-jobs.test.ts:${o.stack}:10)`,
  "",
  // A file whose process was killed fails as a test named after it.
  "test at test/runner.test.ts:1:1",
  `✖ test/runner.test.ts (${o.ms}ms)`,
  "  'test failed'",
  "",
  ...(o.extra ? [o.extra] : []),
  "",
].join("\n");

test("triage: a network error with no code error is transient; failed tests outside the PR's files are flaky, tied ones are not", async () => {
  const { headFailures } = await import("../src/mainci/no-new.ts");
  const { infraOnly, unrelatedTests } = await import("../src/task/ci-triage.ts");
  const read = (tail: string) => headFailures({ head: "h", checks: [{ name: "unit", conclusion: "failure", runId: 1, steps: [{ job: "j", step: "test", tail }] }] });
  assert.ok(infraOnly(read("warning: spurious network error (2 tries remaining): Could not resolve host: index.crates.io\n"), ["unit"]));
  assert.ok(!infraOnly(read("connection reset by peer\nerror[E0425]: cannot find value `x`\n"), ["unit"]));
  const flaky = read(`${panics("net::tests::retries")}test result: FAILED. 1 failed\n`);
  assert.deepEqual(unrelatedTests(flaky, ["unit"], ["src/ui/button.rs"]), ["net::tests::retries"]);
  assert.deepEqual(unrelatedTests(flaky, ["unit"], ["src/net.rs"]), [], "the failing test's module is a changed file");
  assert.deepEqual(unrelatedTests(flaky, ["unit"], ["src/x.rs"]), [], "the panic is in a changed file");
  assert.deepEqual(unrelatedTests(read(`error[E0308]: mismatched types\n${panics("net::tests::retries")}`), ["unit"], ["src/ui/button.rs"]), []);
  assert.ok(read(nodeLog({ ms: "12.5", line: 62, stack: 73 }))["unit"]!.tests.length > 0);
  assert.deepEqual(unrelatedTests(read(nodeLog({ ms: "12.5", line: 62, stack: 73 })), ["unit"], ["src/ui/button.rs"]), [], "a node:test failure is not rerun as flaky");
});

test("node:test output: each failing test is keyed by file and name, a killed file by its path, the same whatever lines moved", async () => {
  const { summaryTests } = await import("../src/core/failure-locations.ts");
  const { headFailures } = await import("../src/mainci/no-new.ts");
  const first = summaryTests(nodeLog({ ms: "36507.646676", line: 62, stack: 73 }));
  assert.deepEqual(new Set(first), new Set([`test/stuck-jobs.test.ts: ${STUCK}`, "test/runner.test.ts"]), "no bare-file key for a file whose test is named");
  assert.deepEqual(new Set(summaryTests(nodeLog({ ms: "120.1", line: 70, stack: 81 }))), new Set(first), "duration, test line and stack line move between runs");
  const read = headFailures({ head: "h", checks: [{ name: "unit", conclusion: "failure", runId: 1, steps: [{ job: "j", step: "test", tail: nodeLog({ ms: "1", line: 62, stack: 73 }) }] }] });
  assert.ok(!read["unit"]!.tests.some((k) => k.includes(":73")), "a stack line is never a key");
  const long = summaryTests(nodeLog({ ms: "1", line: 62, stack: 73, extra: `test at test/a.test.ts:1:1\n✖ ${"x".repeat(300)} (2ms)` }));
  assert.ok(!long!.some((k) => k.startsWith("test/a.test.ts")), "an over-long name is dropped");
  assert.equal(summaryTests("tests 3  pass 3  fail 0\nall good\n"), null);
  const twice = summaryTests(["a", "b"].map((f) => `✖ failing tests:\n\ntest at test/${f}.test.ts:1:1\n✖ ${f} fails (1ms)\n`).join("\n"));
  assert.deepEqual(new Set(twice), new Set(["test/a.test.ts: a fails", "test/b.test.ts: b fails"]), "every section is read, not only the last");
});

test("a node:test log that does not name every failure cannot be compared; a failing TODO is no failure", async () => {
  const { headFailures } = await import("../src/mainci/no-new.ts");
  const { missedTests, summaryTests } = await import("../src/core/failure-locations.ts");
  const bad = (extra: string) => headFailures({ head: "h", checks: [{ name: "unit", conclusion: "failure", runId: 1, steps: [{ job: "j", step: "test", tail: nodeLog({ ms: "1", line: 62, stack: 73, extra }) }] }] })["unit"]!.bad;
  assert.equal(bad("test at test/a.test.ts:1:1\n⚠ not done yet (2ms) # TODO"), null);
  assert.ok(bad("(cut short: the whole output is in /tmp/spec.log)"), "cut short by scripts/test.ts");
  assert.ok(bad(`test at test/a.test.ts:1:1\n✖ x${" ".repeat(100_000)}y (2ms)`), "an over-long name");
  const spaced = `failures by file (1 files):\n    1  test/a.test.ts -- x${" ".repeat(100_000)} y`;
  assert.ok(summaryTests(spaced)?.includes("test/a.test.ts"), "a list line whose comment has a long run of spaces before U+2028");
  assert.equal(missedTests(spaced), null, "such a line does not leave the log uncomparable");
  assert.ok(bad("test at test/a.test.ts:1:1\n✖ a\u0007b (2ms)"), "a control character");
  assert.ok(bad("test at test/a.test.ts:1:1\n✖ multi\nline one (2ms)"), "a name over two lines");
  assert.ok(bad("test at test/a.test.ts:1:1\n✖ first (1ms)\nsecond line (2ms)"), "a first line that ends in a duration, then another");
  assert.ok(bad("test at test/a.test.ts:1:1\n✖ multi\n  indented (2ms)"), "a name whose second line is indented");
  assert.ok(bad("test at test/a.test.ts:1:1\n✖ multi\n\nblank (2ms)"), "a name whose second line follows a blank line");
  assert.equal(bad("test at test/a.test.ts:4:3\n✖ child one\n  'test did not finish before its parent and was cancelled'\n\ntest at test/a.test.ts:4:3\n✖ child two\n  'test did not finish before its parent and was cancelled'"), null, "a test cancelled before it started has no duration");
  assert.ok(bad("test at test/a@b.test.ts:1:1\n✖ fails (2ms)"), "a path that is no plain repo path");
  assert.ok(bad("failures by file (1 files):\n    1  test/a@b.test.ts  -- boom"), "such a path in the list alone");
});

test("node:test tests of one name in one file are keyed by their suite paths: a PR failing another one's than main is new", async () => {
  const { report } = await import("../scripts/test-report.ts");
  const { missedTests, summaryTests } = await import("../src/core/failure-locations.ts");
  const { headFailures } = await import("../src/mainci/no-new.ts");
  // The reporter writes its JSON where this names; these logs are not the run's.
  delete process.env.TEST_REPORT_JSON;
  const file = "test/d.test.ts";
  /** A failed run's log as scripts/test.ts prints it: `suite > works` fails, with its parent and a failing TODO, then the spec section. */
  const log = async (suite: string, line: number): Promise<string> => {
    const counts = { tests: 2, passed: 0, failed: 1, skipped: 0, todo: 1, cancelled: 0 };
    async function* events() {
      yield { type: "test:start", data: { name: suite, file, nesting: 0 } };
      yield { type: "test:start", data: { name: "works", file, nesting: 1 } };
      yield { type: "test:fail", data: { name: "works", file, nesting: 1, details: { type: "test", error: { failureType: "testCodeFailure", message: "boom" } } } };
      yield { type: "test:fail", data: { name: suite, file, nesting: 0, details: { type: "suite", error: { failureType: "subtestsFailed", message: "1 subtest failed" } } } };
      yield { type: "test:start", data: { name: "later", file, nesting: 0 } };
      yield { type: "test:fail", data: { name: "later", file, nesting: 0, todo: true, details: { type: "test", error: { failureType: "testCodeFailure", message: "not yet" } } } };
      yield { type: "test:summary", data: { counts, duration_ms: 1000 } };
    }
    let text = "";
    for await (const s of report(0)(events())) text += s;
    return `${text}\n✖ failing tests:\n\ntest at ${file}:${line}:23\n✖ works (1.5ms)\n  Error: boom\n\ntest at ${file}:9:1\n⚠ later (1ms) # TODO\n`;
  };
  const mainLog = await log("A", 2), prLog = await log("B", 3);
  const mainKeys = summaryTests(mainLog)!, prKeys = summaryTests(prLog)!;
  assert.ok(mainKeys.length > 0 && prKeys.length > 0);
  assert.ok(prKeys.every((k) => !mainKeys.includes(k)), `${mainKeys} and ${prKeys} share a key`);
  for (const [suite, keys] of [["A", mainKeys], ["B", prKeys]] as const) {
    assert.ok(keys.some((k) => k.includes(suite) && k.includes("works")), `a key names the suite path: ${keys}`);
    assert.ok(!keys.some((k) => k.endsWith(`: ${suite}`) || k.includes("later")), `no key for the parent or the TODO test: ${keys}`);
  }
  assert.equal(missedTests(mainLog), null);
  assert.equal(missedTests(prLog), null);

  const db = await connectDb(":memory:");
  await putRepos(db, { name: "app" });
  await db.run(db.k.insertInto("main_ci").values(mainRow(main, "red", at)));
  const reading = (head: string, tail: string) => ({ kind: "failure" as const, failure: { head, checks: [{ name: "unit", conclusion: "failure", runId: 3, steps: [{ job: "j", step: "test", tail }] }] } });
  await saveMainFailures(db, { repo: "app", headSha: main, state: "read", keys: headFailures(reading(main, mainLog).failure), reason: null, readAt: at });
  const byCheck = [{ id: "check:unit", check: "unit" }];
  const now = Date.parse(at) + 1000;
  assert.equal(await noNewFailures(db, "app", { head: "s1", base: main }, byCheck, null, now, async () => reading("s1", await log("A", 4))), true);
  assert.equal(await noNewFailures(db, "app", { head: "s2", base: main }, byCheck, null, now, async () => reading("s2", prLog)), false);
});

test("a node:test log from the spec output alone that fails one name at two places in a file, or whose list is short or bad, cannot be compared", async () => {
  const { missedTests, summaryTests } = await import("../src/core/failure-locations.ts");
  const spec = (...at: string[]) => `✖ failing tests:\n\n${at.map((a) => `test at ${a}\n✖ works (1ms)\n  Error: boom\n`).join("\n")}`;
  assert.ok(missedTests(spec("test/d.test.ts:2:23", "test/d.test.ts:3:23")), "two tests named `works` in one file share a key");
  assert.equal(missedTests(spec("test/d.test.ts:2:23") + "\n" + spec("test/d.test.ts:2:23")), null, "one test in two sections");
  assert.equal(missedTests(spec("test/d.test.ts:2:23", "test/e.test.ts:3:23")), null, "one name in two files");
  const list = (n: number, ...entries: string[]) => `failing tests (${n}):\n${entries.map((e) => `  ${e}\n`).join("")}\n`;
  assert.equal(missedTests(list(2, "test/d.test.ts: A > works", "test/d.test.ts: B > works")), null);
  assert.ok(missedTests(list(3, "test/d.test.ts: A > works", "test/d.test.ts: B > works")), "a list with fewer entries than it counts");
  assert.ok(missedTests(list(1, "test/d.test.ts: A > wo\u0007rks")), "a control character");
  assert.ok(missedTests(list(1, "test/a@b.test.ts: A > works")), "a path that is no plain repo path");
  // With the list there, the spec section's leaf names are not read.
  assert.equal(missedTests(list(2, "test/d.test.ts: A > works", "test/d.test.ts: B > works") + spec("test/d.test.ts:2:23", "test/d.test.ts:3:23")), null);
  assert.ok(missedTests(list(2, "test/d.test.ts: works", "test/d.test.ts: works")), "two tests of one suite path in a file share a key");
  assert.equal(missedTests(list(1, "test/d.test.ts: works") + list(1, "test/d.test.ts: works")), null, "one test in two lists");
  const leaf = "x".repeat(199);
  assert.equal(missedTests(list(1, `test/d.test.ts: runner > ${leaf}`)), null, "a path longer than a name, with each name short enough");
  assert.ok(missedTests(list(1, `test/d.test.ts: runner > ${leaf}xx`)), "a name in the path too long");
  // The same header inside an indented error message of the spec output is no list.
  const inError = `✖ failing tests:\n\ntest at test/d.test.ts:2:23\n✖ works (1ms)\n  Error: boom\n\n  failing tests (1):\n    test/x.test.ts: A > y\n  \n  end\n`;
  assert.deepEqual(summaryTests(inError), ["test/d.test.ts: works"]);
});

test("scripts/test-report.ts leaves a file whose only failure is a failing TODO out of `failures by file`", async () => {
  const { report } = await import("../scripts/test-report.ts");
  const { summaryTests } = await import("../src/core/failure-locations.ts");
  const error = { failureType: "testCodeFailure", message: "boom", cause: { message: "boom", code: "ERR_ASSERTION" } };
  const fail = (file: string, name: string, todo?: unknown) => ({ type: "test:fail", data: { name, file: join(process.cwd(), file), nesting: 0, todo, details: { type: "test", duration_ms: 1, error } } });
  async function* events() {
    yield fail("test/zz-a.test.ts", "real failure");
    yield fail("test/zz-b.test.ts", "not done yet", true);
    yield fail("test/zz-c.test.ts", "not done either", "later");
    yield { type: "test:summary", data: { duration_ms: 5, counts: { tests: 3, passed: 0, failed: 1, skipped: 0, todo: 2, cancelled: 0 } } };
  }
  const json = process.env.TEST_REPORT_JSON;
  delete process.env.TEST_REPORT_JSON;
  let out = "";
  try {
    for await (const s of report(0)(events())) out += s;
  } finally {
    if (json !== undefined) process.env.TEST_REPORT_JSON = json;
  }
  const list = out.slice(out.indexOf("failures by file"));
  assert.ok(list.includes("test/zz-a.test.ts"), "the real failure's file is listed");
  assert.ok(!list.includes("test/zz-b.test.ts") && !list.includes("test/zz-c.test.ts"), "a file with only a failing TODO is not");
  const keys = summaryTests(out) ?? [];
  assert.deepEqual(keys, ["test/zz-a.test.ts: real failure"]);
  assert.ok(!keys.some((k) => k.startsWith("test/zz-b.test.ts") || k.startsWith("test/zz-c.test.ts")), "no bare-path key for a TODO-only file");
});

test("node:test failures are neither learned as flakes nor taken for known ones", async () => {
  const { onlyKnown, passedSince } = await import("../src/merge/flakes.ts");
  const node = ["test/a.test.ts: a fails", "test/runner.test.ts"].map((id) => ({ id, check: "unit" }));
  assert.deepEqual(passedSince(node, new Set(["unit"])), []);
  for (const t of node) assert.equal(onlyKnown([t], new Set([t.id])), null);
  const rust = [{ id: "a::t1", check: "unit" }, { id: "src/x.rs:3", check: "unit" }];
  assert.equal(passedSince(rust, new Set(["unit"])).length, rust.length);
});

test("a node:test PR failing only main's tests passes; a test failing only on the PR is new", async () => {
  const { headFailures } = await import("../src/mainci/no-new.ts");
  const db = await connectDb(":memory:");
  await putRepos(db, { name: "app" });
  await db.run(db.k.insertInto("main_ci").values(mainRow(main, "red", at)));
  const reading = (head: string, tail: string) => ({ kind: "failure" as const, failure: { head, checks: [{ name: "unit", conclusion: "failure", runId: 3, steps: [{ job: "j", step: "test", tail }] }] } });
  await saveMainFailures(db, { repo: "app", headSha: main, state: "read", keys: headFailures(reading(main, nodeLog({ ms: "36507.6", line: 62, stack: 73 })).failure), reason: null, readAt: at });
  const byCheck = [{ id: "check:unit", check: "unit" }];
  const now = Date.parse(at) + 1000;
  const same = async () => reading("n1", nodeLog({ ms: "35001.2", line: 64, stack: 77 }));
  assert.equal(await noNewFailures(db, "app", { head: "n1", base: main }, byCheck, null, now, same), true);
  const more = async () => reading("n2", nodeLog({ ms: "35001.2", line: 64, stack: 77, extra: "test at test/new.test.ts:5:1\n✖ only on the PR (3ms)" }));
  assert.equal(await noNewFailures(db, "app", { head: "n2", base: main }, byCheck, null, now, more), false);
});

test("next(): red CI with checks still running waits; flaky tests rerun once before a CI fix", async () => {
  const { next } = await import("../src/item/next.ts");
  const by = { login: "mira", at, via: "github" as const };
  const ready = { first: "mira", ready: true };
  const facts = (ci: Partial<PrFacts["ci"]>): PrFacts => ({
    kind: "pr", item: { repo: "app", number: 7 }, now: at, question: null, live: { pushing: null, readOnly: [] }, tries: {}, ownRunners: {}, repins: {},
    row: {
      item: { repo: "app", number: 7 }, kind: "pr", state: "idle", goal: "merge", fullReview: false, started: by, approved: by, acceptedHead: "h1", seenHead: null,
      weight: 5, parts: [], authorAsk: null, requests: [], mergeQueued: null, mergeStarted: null, mergeRefused: null, triesSince: null, wait: null, parked: null,
      prNumber: null, redMain: null, ignored: [], carry: null, afterReview: null, version: 1, updatedAt: at,
    },
    runner: { review: ready, fix: ready, "ci-fix": ready, conflict: ready, implement: ready }, pods: { workspace: true, build: true }, paused: {}, infra: {},
    github: { state: "open", draft: false, head: "h1", base: "main", defaultBranch: "main", defaultHead: null, author: "lee", authorActiveAt: null, fork: false, maintainerCanModify: true },
    landing: { to: "branch", why: null, resolution: null },
    redMain: null,
    ci: { head: "h1", state: "red", total: 4, running: 0, failing: [{ id: "check:unit", check: "unit" }], failingChecks: ["unit"], failingRunIds: ["r1"], transient: false, rerunsAtHead: 0, noNewFailures: false, forkRunsAwaiting: false, forkApprovalRefused: null, touchesWorkflows: false, ...ci },
    review: { headAccepted: true, fullCovered: false, finalCovered: true, reviewDone: false, lastReviewTaskId: null, recommendation: null, recommendationTaskId: null },
    merge: { batch: null, place: null, mergeable: "mergeable", inFlight: null, refused: null, approverCanWrite: true, humanRule: null, ejected: null },
  });
  const running = next(facts({ running: 2, noNewFailures: "unknown" }));
  assert.ok(running.type === "wait" && running.wait.kind === "ci" && running.effects.length === 0, running.why);
  const flaky = next(facts({ flakyTests: ["net::tests::retries"] }));
  assert.ok(flaky.type === "wait" && flaky.effects.some((e) => e.kind === "rerun-failed"), flaky.why);
  const again = next(facts({ flakyTests: ["net::tests::retries"], rerunsAtHead: 1 }));
  assert.ok(again.type === "start-task" && again.task.kind === "ci-fix", again.why);
});

// ---- a check with a push and a pull_request run (G7b); a failure that names nothing while the default branch fails it (G7a, G7c) ----

test("a check with a push and a pull_request run is read from the pull_request run, so the default branch's failure is excused", async () => {
  const { excusedChecks, COMPARE_CAP } = await import("../src/mainci/no-new.ts");
  const { readFailure } = await import("../src/task/ci-logs.ts");
  const db = await connectDb(":memory:");
  await putRepos(db, { name: "app" });
  await db.run(db.k.insertInto("main_ci").values(mainRow(main, "red", at)));
  const greeting: CheckFailures = { steps: [{ step: "test", keys: ["test greeting"], targets: [], crash: false }], tests: ["greeting"], summary: null, bad: null, runId: 1 };
  await saveMainFailures(db, { repo: "app", headSha: main, state: "read", keys: { check: greeting }, reason: null, readAt: at });
  // Both runs of `check` at a same-repo branch's head; the push run (10) tested the branch alone and failed another test.
  const fakeGh = (pr: "failure" | "success") => async (args: string[]): Promise<string> => {
    const a = args.join(" ");
    if (a.includes("/check-runs")) {
      return JSON.stringify({ check_runs: [
        { id: 1, name: "check", status: "completed", conclusion: "failure", details_url: "https://github.com/o/app/actions/runs/10/job/1", started_at: at },
        { id: 2, name: "check", status: "completed", conclusion: pr, details_url: "https://github.com/o/app/actions/runs/11/job/2", started_at: at },
      ] });
    }
    if (a.includes("actions/runs/10")) return JSON.stringify({ event: "push", created_at: at });
    if (a.includes("actions/runs/11")) return JSON.stringify({ event: "pull_request", created_at: at });
    if (a.startsWith("run view 11")) return panics("greeting").split("\n").map((l) => `check\tRun ./check.sh\t${l}`).join("\n");
    if (a.startsWith("run view 10")) return panics("other").split("\n").map((l) => `check\tRun ./check.sh\t${l}`).join("\n");
    throw new Error(`unexpected gh ${a}`);
  };
  const now = Date.parse(at) + 1000;
  const read = (pr: "failure" | "success") => async (_db: unknown, repo: string, head: string) => await readFailure(fakeGh(pr), repo, head, [], { cap: COMPARE_CAP });
  assert.deepEqual(await excusedChecks(db, "app", { head: "p1", base: null }, ["check"], null, now, read("failure")), ["check"]);
  // The pull_request run passed: the check fails nothing the comparison reads.
  assert.deepEqual(await excusedChecks(db, "app", { head: "p2", base: null }, ["check"], null, now, read("success")), ["check"]);
});

test("two workflows with a same-named check are each compared: a new failure in one is not excused by the other passing", async () => {
  const { excusedChecks, COMPARE_CAP } = await import("../src/mainci/no-new.ts");
  const { readFailure } = await import("../src/task/ci-logs.ts");
  const db = await connectDb(":memory:");
  await putRepos(db, { name: "app" });
  await db.run(db.k.insertInto("main_ci").values(mainRow(main, "red", at)));
  const greeting: CheckFailures = { steps: [{ step: "test", keys: ["test greeting"], targets: [], crash: false }], tests: ["greeting"], summary: null, bad: null, runId: 1 };
  await saveMainFailures(db, { repo: "app", headSha: main, state: "read", keys: { build: greeting }, reason: null, readAt: at });
  const later = "2026-11-29T00:05:00.000Z";
  const fakeGh = async (args: string[]): Promise<string> => {
    const a = args.join(" ");
    if (a.includes("/check-runs")) {
      return JSON.stringify({ check_runs: [
        { id: 1, name: "build", status: "completed", conclusion: "failure", details_url: "https://github.com/o/app/actions/runs/20/job/1", started_at: at },
        { id: 2, name: "build", status: "completed", conclusion: "success", details_url: "https://github.com/o/app/actions/runs/21/job/2", started_at: later },
      ] });
    }
    if (a.includes("actions/runs/20")) return JSON.stringify({ event: "pull_request", created_at: at, workflow_id: 100, path: ".github/workflows/ci.yml" });
    if (a.includes("actions/runs/21")) return JSON.stringify({ event: "pull_request", created_at: later, workflow_id: 200, path: ".github/workflows/docs.yml" });
    if (a.startsWith("run view 20")) return panics("other").split("\n").map((l) => `build\tRun ./check.sh\t${l}`).join("\n");
    throw new Error(`unexpected gh ${a}`);
  };
  const read = async (_db: unknown, repo: string, head: string) => await readFailure(fakeGh, repo, head, [], { cap: COMPARE_CAP });
  assert.deepEqual(await excusedChecks(db, "app", { head: "p3", base: null }, ["build"], null, Date.parse(later) + 1000, read), []);
});

test("a failure that names nothing waits while the default branch is red at its head (bounded with no red-main PR), goes to a car once the branch moved past that head, and a PR-only one is ci-fix", async () => {
  const { world, CHECK } = await import("./world-db.ts");
  const { loadFacts } = await import("../src/item/facts.ts");
  const { next } = await import("../src/item/next.ts");
  const { waitLine } = await import("../src/item/line.ts");
  const w = await (await world()).repo();
  const t0 = "2026-11-29T00:00:00.000Z", t1 = "2026-11-29T01:00:00.000Z", t2 = "2026-11-29T03:00:00.000Z";
  const red = "c".repeat(40), fix = "d".repeat(40);
  const head = (sha: string, state: string, seen: string, failing: string[]) =>
    w.db.run(w.db.k.insertInto("main_ci").values({ ...mainRow(sha, state, seen), failing: JSON.stringify(failing.map((name) => ({ name, url: null }))) }));
  await head(main, "green", t0, []);
  await head(red, "red", t1, [CHECK]);
  // The default branch's log names no test or location either (a plain grep in a script).
  const plain: CheckFailures = { steps: [{ step: "Run ./check.sh", keys: [], targets: [], crash: false }], tests: [], summary: null, bad: null, runId: 3 };
  await saveMainFailures(w.db, { repo: "app", headSha: red, state: "read", keys: { [CHECK]: plain }, reason: null, readAt: t1 });
  const failsIn = async (n: number, check: string) => {
    await w.pr(n, { ci: "failure" });
    await w.db.prepare("UPDATE items SET base_ref = 'main' WHERE repo = 'app' AND number = ?").run(n);
    await w.db.prepare("UPDATE pr_checks SET checks = ? WHERE repo = 'app' AND number = ?").run(JSON.stringify([{ name: check, state: "failure", conclusion: "failure", run: 20 + n }]), n);
    await w.db.prepare(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, accepted_head, wait_kind, wait_ref, wait_since, updated_at)
      VALUES ('app', ?, 'pr', 'waiting', 'merge', 'mira', ?, ?, 'ci', ?, ?, ?)`).run(n, t1, `sha${n}`, `head:sha${n}`, t1, t1);
    await w.db.prepare(`INSERT INTO tasks (repo, number, kind, scope, pushes, trigger, head_at_start, state, outcome, created_at, ended_at)
      VALUES ('app', ?, 'review', 'final', 0, '{}', ?, 'done', 'replied', ?, ?)`).run(n, `sha${n}`, t1, t1);
  };
  await failsIn(5, CHECK);
  await failsIn(6, "unit");
  const readHead = async (_db: unknown, _repo: string, h: string) => ({ kind: "failure" as const, failure: { head: h, checks: [{ name: h === "sha5" ? CHECK : "unit", conclusion: "failure", runId: 25, run: { attempt: 1, createdAt: "2026-11-29T01:30:00.000Z" }, steps: [{ job: "j", step: "Run ./check.sh", tail: "Error: Process completed with exit code 1.\n" }] }] } });
  // The PRs' CI merged them with the red head, before the fix landed.
  const deps = { readHead, tested: async (_r: string, _n: number, _h: string, shas: readonly string[]) => new Set(shas.filter((s) => s !== fix)), freshness: async () => ({ fresh: true as const }), sensitive: async () => [] };
  const plan = async (n: number, now: string) => next((await loadFacts(w.db, { repo: "app", number: n }, now, deps))!);

  const waits = await plan(5, t2);
  assert.ok(waits.type === "wait" && waits.wait.kind === "ci" && waits.wait.ref === "main:app", `the default branch's failure gets no CI fix: ${waits.why}`);
  assert.match(waitLine(waits.wait), /to pass on the default branch; ends when it is green there/);
  // No red-main PR carries the delay (the repo has no Fix red main approval): the wait keeps its Delayed bound.
  const { delayedAfter } = await import("../src/item/contract.ts");
  assert.notEqual(delayedAfter(waits.wait), null);
  const own = await plan(6, t2);
  assert.ok(own.type === "start-task" && own.task.kind === "ci-fix", `a check red only on the PR is the PR's to fix: ${own.why}`);

  // A fix lands and the default branch's CI runs on it: nothing waits for that run, the next car tests the PR on the new head.
  await head(fix, "running", "2026-11-29T04:00:00.000Z", []);
  const carNow = await plan(5, "2026-11-29T04:30:00.000Z");
  assert.ok(carNow.type === "merge", `the failures are an older head's: ${carNow.why}`);
  await w.db.prepare("UPDATE main_ci SET state = 'green' WHERE head_sha = ?").run(fix);
  const carGreen = await plan(5, "2026-11-29T05:00:00.000Z");
  assert.ok(carGreen.type === "merge", `the default branch is green again: no update and no second CI run of the PR: ${carGreen.why}`);
});

test("failures the default branch fixed since go to a car while its newest head is red for other reasons; still failing there they wait", async () => {
  const { world, CHECK } = await import("./world-db.ts");
  const { loadFacts } = await import("../src/item/facts.ts");
  const { next } = await import("../src/item/next.ts");
  const w = await (await world()).repo();
  const t1 = "2026-11-29T01:00:00.000Z", t2 = "2026-11-29T02:00:00.000Z", t3 = "2026-11-29T03:00:00.000Z";
  const broke = "c".repeat(40), fixedRedElse = "e".repeat(40);
  const head = async (sha: string, seen: string, tests: string[]) => {
    await w.db.run(w.db.k.insertInto("main_ci").values({ ...mainRow(sha, "red", seen), failing: JSON.stringify([{ name: CHECK, url: null }]) }));
    const c: CheckFailures = { steps: [{ step: "test", keys: tests.map((t) => `test ${t}`), targets: [], crash: false }], tests, summary: null, bad: null, runId: 1 };
    await saveMainFailures(w.db, { repo: "app", headSha: sha, state: "read", keys: { [CHECK]: c }, reason: null, readAt: seen });
  };
  await w.db.run(w.db.k.insertInto("main_ci").values(mainRow(main, "green", "2026-11-29T00:00:00.000Z")));
  await head(broke, t1, ["a::t1"]);
  await w.pr(8, { ci: "failure" });
  await w.db.prepare("UPDATE items SET base_ref = 'main' WHERE repo = 'app' AND number = 8").run();
  await w.db.prepare("UPDATE pr_checks SET checks = ? WHERE repo = 'app' AND number = 8").run(JSON.stringify([{ name: CHECK, state: "failure", conclusion: "failure", run: 28 }]));
  await w.db.prepare(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, accepted_head, wait_kind, wait_ref, wait_since, updated_at)
    VALUES ('app', 8, 'pr', 'waiting', 'merge', 'mira', ?, 'sha8', 'ci', 'head:sha8', ?, ?)`).run(t1, t1, t1);
  await w.db.prepare(`INSERT INTO tasks (repo, number, kind, scope, pushes, trigger, head_at_start, state, outcome, created_at, ended_at)
    VALUES ('app', 8, 'review', 'final', 0, '{}', 'sha8', 'done', 'replied', ?, ?)`).run(t1, t1);
  // The PR's push run fails the test the default branch broke at `broke`; its CI tested nothing newer.
  const readHead = async (_db: unknown, _repo: string, h: string) => ({ kind: "failure" as const, failure: { head: h, checks: [{ name: CHECK, conclusion: "failure", runId: 28, run: null, steps: [{ job: "j", step: "test", tail: panics("a::t1") }] }] } });
  const deps = { readHead, tested: async (_r: string, _n: number, _h: string, shas: readonly string[]) => new Set(shas.filter((s) => s === broke)), freshness: async () => ({ fresh: true as const }), sensitive: async () => [] };
  const plan = async (now: string) => next((await loadFacts(w.db, { repo: "app", number: 8 }, now, deps))!);

  const waits = await plan(t2);
  assert.ok(waits.type === "wait" && waits.wait.ref === "main:app", `the default branch still fails it at its head: ${waits.why}`);
  // The fix lands, and the next head is red for another test: a::t1 is fixed there, so the PR goes to a car, not to ci-fix.
  await head(fixedRedElse, t3, ["a::t9"]);
  const car = await plan("2026-11-29T03:30:00.000Z");
  assert.ok(car.type === "merge", `the default branch fixed the PR's failure: ${car.why}`);
});

test("the default-branch views of several repos, read together, give each repo its own heads and stored failures", async () => {
  const db = await connectDb(":memory:");
  await putRepos(db, [{ name: "app" }, { name: "lib" }]);
  const at = "2026-11-29T00:00:00.000Z";
  const check: CheckFailures = { steps: [], tests: ["t"], summary: null, bad: null, runId: 1 };
  for (const [repo, sha] of [["app", "a".repeat(40)], ["lib", "b".repeat(40)]] as const) {
    await db.run(db.k.insertInto("main_ci").values({ repo, head_sha: sha, branch: "main", state: "red", failing: "[]", checks: "[]", committed_at: at, headline: null, first_seen_at: at, state_changed_at: at, updated_at: at }));
    await saveMainFailures(db, { repo, headSha: sha, state: "read", keys: { [`${repo} / test`]: check }, reason: null, readAt: at });
  }
  const views = await loadMainCiViews(db, ["app", "lib", "none"]);
  assert.deepEqual(views.get("app")?.heads.map((h) => h.head_sha), ["a".repeat(40)]);
  assert.deepEqual([...views.get("app")!.failures.keys()], ["a".repeat(40)]);
  assert.deepEqual(views.get("lib")?.heads.map((h) => h.head_sha), ["b".repeat(40)]);
  assert.deepEqual(Object.keys(views.get("lib")!.failures.get("b".repeat(40))!.keys), ["lib / test"]);
  assert.deepEqual(views.get("none")?.heads, [], "a repo with no kept head has an empty view");
  await db.close();
});
