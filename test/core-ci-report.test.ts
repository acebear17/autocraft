// CI that never reports, and a repo with no CI (design 5.1, Q5). A head with no check waits `ci` until its report bound, then
// restarts its workflow runs once, and after the next bound (or with no run to restart) asks the approver `cannot`, since only
// a person can start CI; a yes sends one more restart, but after a restart that reran nothing an answer only waits for a check
// or a new head. The report timer brings the item back at the bound. In a repo with no CI, AutoCraft's build and test of the head is its check:
// nothing is green before it passed, a failure starts a ci-fix on its log, and the gate's build of AutoCraft's own push counts.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { causeHolds, next } from "../src/item/next.ts";
import { waitLine } from "../src/item/line.ts";
import { buildCheckOf, buildSummary } from "../src/item/facts.ts";
import { BUILD_CHECK_NAME, type CiFacts, type ItemRow, type Next, type PrFacts, type Question } from "../src/item/contract.ts";
import { BUILD_CHECK_STEP, loadStepTasks } from "../src/data/build/index.ts";
import { createTask } from "../src/build/tasks.ts";
import { waitsDue } from "../src/data/item/index.ts";
import type { EffectRow } from "../src/effects/contract.ts";
import type { MadePush } from "../src/data/control/types.ts";
import type { Task } from "../src/task/contract.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { SCRATCH } from "./scratch.ts";

const REPO = "widget";
const HEAD = "a".repeat(40);
const T0 = Date.parse("2026-11-29T10:00:00.000Z");
const at = (min: number): string => new Date(T0 + min * 60_000).toISOString();
const MIRA = { login: "mira", at: at(-60), via: "github" as const };

function row(over: Partial<ItemRow> = {}): ItemRow {
  return {
    item: { repo: REPO, number: 7 }, kind: "pr", state: "waiting", goal: "merge", fullReview: false, started: MIRA, approved: MIRA,
    acceptedHead: HEAD, seenHead: HEAD, weight: 5, parts: [], authorAsk: null, requests: [], mergeQueued: null, mergeStarted: null,
    mergeRefused: null, triesSince: null, wait: null, parked: null, prNumber: null, redMain: null, ignored: [], carry: null, afterReview: null, version: 1, updatedAt: at(0), ...over,
  };
}

const ready = { first: "mira", ready: true };
const silentCi: CiFacts = {
  head: HEAD, state: "unreported", total: 0, running: 0, failing: [], failingChecks: [], failingRunIds: [], transient: false, rerunsAtHead: 0,
  noNewFailures: true, forkRunsAwaiting: false, forkApprovalRefused: null, touchesWorkflows: false, seenAt: at(0), medianMs: null, restart: null,
};

function pr(now: string, ci: Partial<CiFacts>, r: Partial<ItemRow> = {}): PrFacts {
  return {
    kind: "pr", item: { repo: REPO, number: 7 }, row: row(r), now, question: null, live: { pushing: null, readOnly: [] },
    tries: {}, runner: { review: ready, fix: ready, "ci-fix": ready, conflict: ready, implement: ready }, ownRunners: {}, repins: {},
    pods: { workspace: true, build: true }, paused: {}, infra: {},
    github: { state: "open", draft: false, head: HEAD, base: "main", defaultBranch: "main", defaultHead: null, author: "lee", authorActiveAt: null, fork: false, maintainerCanModify: true },
    landing: { to: "branch", why: null, resolution: null },
    redMain: null, ci: { ...silentCi, ...ci },
    review: { headAccepted: true, fullCovered: false, finalCovered: true, reviewDone: false, lastReviewTaskId: null, recommendation: null, recommendationTaskId: null },
    merge: { batch: null, place: null, mergeable: "mergeable", inFlight: null, refused: null, approverCanWrite: true, humanRule: null, ejected: null },
  };
}

const waitOf = (n: Next) => {
  assert.equal(n.type, "wait", `expected a wait, got ${n.type}: ${n.why}`);
  return n as Extract<Next, { type: "wait" }>;
};
const askOf = (n: Next) => {
  assert.equal(n.type, "ask", `expected a question, got ${n.type}: ${n.why}`);
  return (n as Extract<Next, { type: "ask" }>).ask;
};
const reportBy = (n: Next): number => Date.parse((waitOf(n).wait.detail as { reportBy?: string }).reportBy ?? "");
const restart = (state: "pending" | "done" | "failed", when: string, runs: number | null) => ({ sent: 1, last: { state, at: when, runs, rerun: runs, error: state === "failed" ? "403" : null } });

test("CI that never reports: the ci wait until the bound, one restart, then a question to the approver", () => {
  // Before the bound: a ci wait whose report timer comes due at the bound, and no write.
  const early = waitOf(next(pr(at(10), {})));
  assert.equal(early.wait.kind, "ci");
  assert.equal(early.effects.length, 0);
  assert.ok(reportBy(early) > Date.parse(at(10)));

  // A slower repo's bound is later: what passes the bound in a fast repo still waits there.
  const bound = reportBy(early);
  const slow = waitOf(next(pr(new Date(bound + 60_000).toISOString(), { medianMs: 60 * 60_000 })));
  assert.equal(slow.effects.length, 0);
  assert.ok(reportBy(slow) > bound);

  // At the bound: one restart of the head's runs, and the item keeps waiting on CI.
  const past = new Date(bound + 60_000).toISOString();
  const restarted = waitOf(next(pr(past, {})));
  assert.equal(restarted.wait.kind, "ci");
  assert.deepEqual(restarted.effects.map((e) => e.kind), ["restart-ci"]);
  // While it is being sent, nothing is sent again.
  assert.equal(waitOf(next(pr(past, { restart: restart("pending", past, null) }))).effects.length, 0);

  // Runs restarted: the bound counts again from the restart; past it the approver is asked, since only a person can start CI.
  const again = waitOf(next(pr(past, { restart: restart("done", past, 2) })));
  assert.equal(again.wait.kind, "ci");
  assert.ok(reportBy(again) > Date.parse(past));
  const later = new Date(reportBy(again) + 60_000).toISOString();
  const silent = askOf(next(pr(later, { restart: restart("done", past, 2) })));
  assert.equal(silent.kind, "cannot");
  assert.equal(silent.cause.kind === "cannot" && silent.cause.rule, "ci-silent");

  // No workflow run at the head, or a restart GitHub refused: asked at once.
  for (const r of [restart("done", past, 0), restart("failed", past, null)]) {
    const q = askOf(next(pr(past, { restart: r })));
    assert.equal(q.cause.kind === "cannot" && q.cause.rule, "ci-silent");
  }

  // The question holds while nothing reports at the head, and is gone once a check reports.
  const open = { id: 1, item: { repo: REPO, number: 7 }, state: "open", ...silent } as unknown as Question;
  assert.equal(causeHolds(open, pr(later, { restart: restart("done", past, 2) })), true);
  assert.equal(causeHolds(open, pr(later, { state: "pending", total: 1, running: 1, restart: restart("done", past, 2) })), false);

  // A person's answer after the restart: the runs are restarted once more, under a new key, and the item waits on CI again.
  const yes = waitOf(next(pr(later, { restart: restart("done", past, 2) }, { triesSince: later })));
  assert.equal(yes.wait.kind, "ci");
  assert.deepEqual(yes.effects.map((e) => e.kind), ["restart-ci"]);
  assert.notEqual(yes.effects[0]?.key, restarted.effects[0]?.key);

  // A check that reports ends it: a running check is an ordinary ci wait with no bound.
  const reported = waitOf(next(pr(new Date(reportBy(again) + 60_000).toISOString(), { state: "pending", total: 1, running: 1, restart: restart("done", past, 2) })));
  assert.equal(reported.wait.kind, "ci");
  assert.equal((reported.wait.detail as { reportBy?: string }).reportBy, undefined);
});

test("after a restart that reran nothing, the ci-silent question offers no yes, and an answer to it sends no second restart at the head", () => {
  const past = at(40), later = at(50);
  const fruitless = (runs: number, ours = false) => ({ sent: 1, last: { state: "done" as const, at: past, runs, rerun: 0, error: null, ...(ours ? { ours: true as const } : {}) } });
  for (const runs of [2, 0]) {
    // Asked at once, naming what ends it instead of a restart that would find the same ended runs.
    const q = askOf(next(pr(past, { restart: fruitless(runs) })));
    assert.equal(q.cause.kind === "cannot" && q.cause.rule, "ci-silent");
    assert.doesNotMatch(q.text, /reply yes/);
    assert.match(q.text, /new head/);
    // With no run at the head there is none to rerun on GitHub.
    assert.equal(/rerun it/.test(q.text), runs > 0);
    // An answer to it: the item waits on CI, with no restart-ci at HEAD and no question again.
    const spent = { sent: 1, last: { ...fruitless(runs).last, answered: true as const } };
    const w = waitOf(next(pr(later, { restart: spent }, { triesSince: later })));
    assert.equal(w.wait.kind, "ci");
    assert.deepEqual(w.effects, []);
    // Still nothing later on: no bound passes it.
    const much = waitOf(next(pr(at(600), { restart: spent }, { triesSince: later })));
    assert.deepEqual(much.effects, []);
    // The state line claims no restart of the runs and no running check, with every check skipped too.
    for (const total of [0, 3]) {
      const line = waitLine(waitOf(next(pr(later, { total, restart: spent }, { triesSince: later }))).wait);
      assert.doesNotMatch(line, /restarted its runs|checks running/);
    }
    // The tries reset with no answer (another head and back, a reopen): restarted once more, as any restart before the reset.
    const reset = waitOf(next(pr(later, { restart: fruitless(runs) }, { triesSince: later })));
    assert.deepEqual(reset.effects.map((e) => e.kind), ["restart-ci"]);
  }

  // In a repo whose CI AutoCraft runs, a later restart can rerun its run: the yes is offered and restarts once more, under a new key.
  const ours = askOf(next(pr(past, { restart: fruitless(0, true) })));
  assert.match(ours.text, /reply yes/);
  const again = waitOf(next(pr(later, { restart: fruitless(0, true) }, { triesSince: later })));
  assert.deepEqual(again.effects.map((e) => [e.kind, e.key]), [["restart-ci", `restart-ci:${REPO}#7:${HEAD}:2`]]);

  // A failed restart still offers the yes, and a yes restarts once more.
  const failed = { sent: 1, last: { state: "failed" as const, at: past, runs: null, rerun: null, error: "403" } };
  assert.match(askOf(next(pr(past, { restart: failed }))).text, /reply yes/);
  assert.deepEqual(waitOf(next(pr(later, { restart: failed }, { triesSince: later }))).effects.map((e) => e.kind), ["restart-ci"]);
});

test("the facts mark a restart that reran nothing as answered only by an answer to the head's ci-silent question after it", async () => {
  const { answerQuestion, insertEffects, insertQuestion, withdrawQuestion } = await import("../src/data/item/index.ts");
  const { settleEffect } = await import("../src/data/effects/index.ts");
  const w = await ciWorld([7]);
  const item = { repo: REPO, number: 7 };
  await w.read(7, at(0), []);
  const [id] = await insertEffects(w.db, [{ item, as: null, key: "restart-ci:1", kind: "restart-ci", head: HEAD }], at(30));
  await settleEffect(w.db, id!, { state: "done", tries: 1, doneAt: at(31), result: { runs: 0, cancelled: [], rerun: [] } });
  const ask = (when: string) => insertQuestion(w.db, { item, kind: "cannot", text: "CI never started", recommendation: [], options: [], cause: { kind: "cannot", head: HEAD, rule: "ci-silent" }, taskId: null, askedAt: when, inbox: ["mira"] });

  // Withdrawn, as by a head move, or still open: nobody answered.
  await withdrawQuestion(w.db, (await ask(at(32))).id, "the head moved", at(33));
  const open = await ask(at(34));
  assert.equal((await w.ci(7, at(35))).restart?.last?.answered, undefined);

  await answerQuestion(w.db, open.id, { ...MIRA, at: at(36) }, "yes", [{ word: "yes" }]);
  assert.equal((await w.ci(7, at(40))).restart?.last?.answered, true);
});

test("a repo with no CI: AutoCraft's build and test is the head's check, and the gate's build of our push counts", async () => {
  mkdirSync(SCRATCH, { recursive: true });
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "ci-report-")), "t.db"));
  const item = { repo: REPO, number: 7 };
  const effect = (id: number, state: EffectRow["state"]): EffectRow => ({
    id, effect: { item, as: null, key: `build-check:${id}`, kind: "build-check", head: HEAD }, state, tries: 0, nextAt: at(0), createdAt: at(0), doneAt: state === "pending" ? null : at(1), error: null, result: null,
  });
  const check = async (o: { effects?: EffectRow[]; made?: MadePush[]; tasks?: Task[]; head?: string } = {}) =>
    await buildCheckOf(db, { head: o.head ?? HEAD, builds: (await loadStepTasks(db, BUILD_CHECK_STEP, [item])).get(`${REPO}#7`) ?? [], effects: o.effects ?? [], made: o.made ?? [], tasks: o.tasks ?? [] });
  const decide = (b: Awaited<ReturnType<typeof check>>) => next(pr(at(5), { ...buildSummary(HEAD, b), noNewFailures: b.state !== "failed", build: b }));
  const plan = [{ name: "test", cmd: ["true"], network: "none" as const, timeoutSec: 10 }];
  const end = async (id: number, state: string, results: unknown[]) =>
    await db.run(db.k.updateTable("build_tasks").set({ state, queued_at: at(2), ended_at: at(3), results: JSON.stringify(results) }).where("id", "=", id));

  // Nothing built yet: not green; next() asks for the build and waits on it.
  const none = await check();
  assert.equal(none.state, "none");
  const asked = waitOf(decide(none));
  assert.equal(asked.wait.kind, "ci");
  assert.deepEqual(asked.effects.map((e) => e.kind), ["build-check"]);
  assert.equal(waitOf(decide(await check({ effects: [effect(1, "pending")] }))).effects.length, 0);

  // Queued: still not green. Its tests failing: red, and the ci-fix reads that build's log.
  const id = await createTask(db, { step: BUILD_CHECK_STEP, repo: REPO, number: 7, headSha: HEAD, plan });
  assert.equal(buildSummary(HEAD, await check({ effects: [effect(1, "done")] })).state, "pending");
  await end(id, "failed", [{ step: "test", exitCode: 101, durationMs: 5, timedOut: false }]);
  const failed = await check({ effects: [effect(1, "done")] });
  assert.equal(buildSummary(HEAD, failed).state, "red");
  assert.deepEqual(buildSummary(HEAD, failed).failingChecks, [BUILD_CHECK_NAME]);
  const fix = decide(failed);
  assert.ok(fix.type === "start-task" && fix.task.kind === "ci-fix", fix.why);
  assert.equal(fix.task.trigger.buildTask, id);

  // A task that never ran a step is a loss: asked again, under a new key.
  await end(id, "lost", []);
  const lost = await check({ effects: [effect(1, "done")] });
  assert.equal(lost.state, "none");
  assert.equal(lost.lost, 1);
  const retry = waitOf(decide(lost));
  assert.notEqual(retry.effects[0]?.key, asked.effects[0]?.key);

  // AutoCraft's own push to a new head: the gate built and tested the change on the push's base, so that head is green.
  const pushed = "b".repeat(40);
  const gateTask = await createTask(db, { step: BUILD_CHECK_STEP, repo: REPO, number: 7, headSha: HEAD, plan, patch: "diff --git a/x b/x\n" });
  await end(gateTask, "done", [{ step: "test", exitCode: 0, durationMs: 5, timedOut: false }]);
  const fixTask = { pushes: true, createdAt: at(-1), endedAt: null } as unknown as Task;
  const push: MadePush = { from: HEAD, to: pushed, action: "cifix-push", at: at(4), lines: 3, landed: true, landedAt: at(4) };
  const gated = await check({ head: pushed, made: [push], tasks: [fixTask] });
  assert.equal(gated.state, "passed");
  assert.equal(buildSummary(pushed, gated).state, "green");

  // The report timer: a ci wait comes due at its bound, and not before.
  await db.run(db.k.insertInto("item_state").values({
    repo: REPO, number: 7, kind: "pr", state: "waiting", goal: "merge", wait_kind: "ci", wait_ref: `head:${HEAD}`, wait_since: at(0),
    wait_detail: JSON.stringify({ head: HEAD, running: 0, total: 0, reportBy: at(30) }), updated_at: at(0),
  }));
  assert.equal((await waitsDue(db, at(20), { after: at(10) })).length, 0);
  assert.deepEqual(await waitsDue(db, at(31), { after: at(20) }), [item]);
});

/** A database with one tracked repo and open PRs at HEAD, each waiting on CI with a person's merge approval. */
async function ciWorld(numbers: number[]) {
  const { loadFacts } = await import("../src/item/facts.ts");
  const { ensureItemRow, loadItemRow, writeItemRow } = await import("../src/data/item/index.ts");
  const { saveChecks } = await import("../src/github/pr-checks.ts");
  const db = await connectDb(":memory:");
  await db.script(`INSERT INTO tracked_repos (name, pipeline) VALUES ('${REPO}', 1);
    INSERT INTO repos (name, owner, visibility, default_branch) VALUES ('${REPO}', 'acme', 'public', 'main');
    INSERT INTO merge_car_checks (repo, batch_id, name, role, status) VALUES ('${REPO}', 1, 'unit tests', 'required', 'completed');
    ${numbers.map((n) => `INSERT INTO items (repo, number, kind, state, head_oid, head_ref, head_repo, body) VALUES ('${REPO}', ${n}, 'pr', 'OPEN', '${HEAD}', 'b${n}', 'acme/${REPO}', '');`).join("\n")}`);
  for (const number of numbers) {
    const item = { repo: REPO, number };
    await ensureItemRow(db, item, "pr", at(0));
    const r = (await loadItemRow(db, item))!;
    const wait = { kind: "ci" as const, ref: `head:${HEAD}` as const, since: at(0), detail: { head: HEAD, running: 1, total: 2 } };
    await writeItemRow(db, { ...r, state: "waiting", goal: "merge", approved: MIRA, started: MIRA, wait }, r.version);
  }
  type Read = Parameters<typeof saveChecks>[1][number];
  const read = (number: number, when: string, checks: Read["checks"], extra: Partial<Read> = {}) =>
    saveChecks(db, [{ repo: REPO, number, head_oid: HEAD, state: "OPEN", is_draft: false, overall: "pending", checks, mergeable: "MERGEABLE", maintainer_can_modify: true, ...extra }], when);
  const ci = async (number: number, now: string): Promise<CiFacts> => { const f = await loadFacts(db, { repo: REPO, number }, now); assert.ok(f?.kind === "pr"); return f.ci; };
  return { db, read, ci };
}

test("a CI wait with no check running settles on the stored checks once fork runs waiting were approved, and a resolved fork whose checks all skipped", async () => {
  const { insertEffects } = await import("../src/data/item/index.ts");
  const w = await ciWorld([7]);
  const fork = { github: { ...pr(at(0), {}).github, fork: true } };
  // A fork's head whose checks all passed, while a run that appeared after an earlier approval waits for one of its own.
  await w.read(7, at(0), [{ name: "build", state: "success" }], { overall: "success", cross_repo: true, suites: [{ id: 9, name: "CI", event: "pull_request", status: "COMPLETED", conclusion: "ACTION_REQUIRED" }] });
  const early = await w.ci(7, at(30));
  assert.ok(early.forkRunsAwaiting && early.forkRunsSig !== undefined && !early.forkRunsApprovalSent);
  const approve = waitOf(next({ ...pr(at(30), early), ...fork })).effects.find((e) => e.kind === "approve-runs")!;
  assert.ok(approve?.key?.endsWith(`:${early.forkRunsSig}`));
  // Past the bound with that approval never sent, the approval goes first: CI is not settled by time before it.
  const late = await w.ci(7, at(300));
  const first = next({ ...pr(at(300), late), ...fork });
  assert.equal(first.type, "wait", first.why);
  assert.ok(waitOf(first).effects.some((e) => e.key === approve.key));

  // Once sent, the bound counts from the approval: the wait names when it settles, and the item goes on only past it.
  await insertEffects(w.db, [approve], at(300));
  const sent = await w.ci(7, at(310));
  assert.equal(sent.forkRunsApprovalSent, true);
  const settleBy = (waitOf(next({ ...pr(at(310), sent), ...fork })).wait.detail as { settleBy?: string }).settleBy;
  assert.ok(settleBy && Date.parse(settleBy) > Date.parse(at(300)) + 60 * 60_000);
  const before = await w.ci(7, new Date(Date.parse(settleBy) - 60_000).toISOString());
  assert.equal(next({ ...pr(new Date(Date.parse(settleBy) - 60_000).toISOString(), before), ...fork }).type, "wait");
  const pastAt = new Date(Date.parse(settleBy) + 60_000).toISOString();
  const after = next({ ...pr(pastAt, await w.ci(7, pastAt)), ...fork });
  assert.equal(after.type, "merge", after.why);
  assert.match(after.why, /stored checks/);

  // Red stored checks go to the CI fix, as when CI settles; a check still running keeps the wait.
  const green = { state: "pending" as const, total: 10, running: 0, forkRunsAwaiting: true, forkRunsSig: 41, forkRunsApprovalSent: true as const, held: { state: "green" as const, since: at(0), boundMs: 2 * 3_600_000 } };
  const red = next({ ...pr(at(200), { ...green, held: { ...green.held, state: "red" }, failing: [{ id: "check:test", check: "test" }], failingChecks: ["test"], noNewFailures: false }), ...fork });
  assert.ok(red.type === "start-task" && red.task.kind === "ci-fix", red.why);
  assert.equal(next({ ...pr(at(200), { ...green, running: 1 }), ...fork }).type, "wait");

  // A conflicting fork whose conflict AutoCraft resolved on its side: GitHub runs no workflow there and shows its one check skipped.
  const resolved: Partial<PrFacts> = {
    github: { ...fork.github, maintainerCanModify: false },
    landing: { to: "own-side", why: "edits-off", resolution: { commit: "c".repeat(40), base: "d".repeat(40), at: at(5) } },
    merge: { ...pr(at(0), {}).merge, mergeable: "conflicting" },
  };
  const car = next({ ...pr(at(10), { state: "unreported", total: 1 }), ...resolved });
  assert.equal(car.type, "merge", car.why);

  // The timer re-plans a wait at its settle bound with no checks event.
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "ci-settle-")), "t.db"));
  await db.run(db.k.insertInto("item_state").values({
    repo: REPO, number: 7, kind: "pr", state: "waiting", goal: "merge", wait_kind: "ci", wait_ref: `head:${HEAD}`, wait_since: at(0),
    wait_detail: JSON.stringify({ head: HEAD, running: 0, total: 10, settleBy: at(120) }), updated_at: at(0),
  }));
  assert.equal((await waitsDue(db, at(100), { after: at(90) })).length, 0);
  assert.deepEqual(await waitsDue(db, at(121), { after: at(100) }), [{ repo: REPO, number: 7 }]);
});

test("a check that started and stays pending past the settle bound stops counting as running: left out, or not reported when required", async () => {
  const w = await ciWorld([5, 6, 8, 9, 10, 11]);
  const running = (name: string) => ({ name, state: "pending" as const, status: "running" as const });

  // A third-party app's status left pending: the wait names when it settles, and past the bound the other checks decide.
  await w.read(5, at(0), [{ name: "build", state: "success" }, running("CodeRabbit")]);
  const appBefore = await w.ci(5, at(60));
  assert.equal(appBefore.running, 1);
  assert.equal(appBefore.stuck, undefined);
  assert.ok((waitOf(next(pr(at(60), appBefore))).wait.detail as { settleBy?: string }).settleBy);
  const app = await w.ci(5, at(180));
  assert.deepEqual([app.stuck?.names, app.stuck?.required], [["CodeRabbit"], []]);
  assert.equal(app.running, 0);
  const merged = next(pr(at(180), app));
  assert.equal(merged.type, "merge", merged.why);
  assert.match(merged.why, /CodeRabbit/);

  // A check the default branch's rules require: the head counts as not reported, its runs are restarted once, and the wait names it.
  await w.read(6, at(0), [{ name: "build", state: "success" }, running("unit tests")]);
  const req = await w.ci(6, at(180));
  assert.deepEqual([req.stuck?.names, req.stuck?.required], [["unit tests"], ["unit tests"]]);
  assert.equal(req.state, "unreported");
  const restarted = waitOf(next(pr(at(180), req)));
  assert.ok(restarted.effects.some((e) => e.kind === "restart-ci"));
  assert.deepEqual((restarted.wait.detail as { stuck?: string[] }).stuck, ["unit tests"]);
  // The report bound's restart, sent before any check reported, does not use up the stuck check's own.
  assert.ok(waitOf(next(pr(at(180), { ...req, restart: restart("done", at(20), 1) }))).effects.some((e) => e.kind === "restart-ci"));
  // Still stuck past the next bound after its restart: only a person can tell why.
  const asked = askOf(next(pr(at(400), { ...req, stuck: { ...req.stuck!, restart: restart("done", at(190), 1) } })));
  assert.equal(asked.kind, "cannot");
  assert.match(asked.text, /unit tests/);

  // A gate job still queued for a runner past the bound is not stuck: no settle bound, no restart.
  await w.read(8, at(0), [{ name: "build", state: "success" }, { name: "gate", state: "pending", status: "queued", run: 4 }]);
  const queued = await w.ci(8, at(300));
  assert.equal(queued.stuck, undefined);
  assert.equal(queued.held, undefined);
  const waiting = waitOf(next(pr(at(300), queued)));
  assert.equal(waiting.effects.length, 0);
  assert.equal((waiting.wait.detail as { settleBy?: string }).settleBy, undefined);

  // A rerun on GitHub (a check turned pending again) restarts the bound from the read that showed it.
  await w.read(9, at(0), [{ name: "build", state: "success" }, running("unit tests")]);
  await w.read(9, at(100), [running("build"), running("unit tests")]);
  assert.equal((await w.ci(9, at(180))).stuck, undefined);
  assert.ok((await w.ci(9, at(240))).stuck);

  // An app's check run queued with no workflow run behind it, and a job waiting for an environment's approval, do get stuck.
  await w.read(11, at(0), [{ name: "build", state: "success" }, { name: "scanner", state: "pending", status: "queued" }, { name: "deploy", state: "pending", status: "waiting", run: 5 }]);
  assert.deepEqual((await w.ci(11, at(180))).stuck?.names, ["scanner", "deploy"]);

  // A job stuck in a workflow run where another job failed: GitHub refuses to rerun the run, so it is restarted instead, and still
  // stuck after that the approver is asked. The question stays open across re-plans and goes once the job ends or the head moves.
  await w.read(10, at(0), [{ name: "lint", state: "failure", conclusion: "failure", run: 3 }, { name: "test", state: "pending", status: "running", run: 3 }]);
  const red = await w.ci(10, at(180));
  assert.deepEqual(red.stuck?.inFailedRun, ["test"]);
  assert.deepEqual(waitOf(next(pr(at(180), red))).effects.map((e) => e.kind), ["restart-ci"]);
  const stillRed = { ...red, stuck: { ...red.stuck!, restart: restart("done", at(190), 1) } };
  const stuckQ = askOf(next(pr(at(400), stillRed)));
  assert.equal(stuckQ.cause.kind === "cannot" && stuckQ.cause.rule, "ci-stuck");
  assert.match(stuckQ.text, /test/);
  const openQ = { id: 2, item: { repo: REPO, number: 10 }, state: "open", askedAt: at(400), ...stuckQ } as unknown as Question;
  assert.equal(causeHolds(openQ, pr(at(460), stillRed)), true);
  assert.equal(causeHolds(openQ, { ...pr(at(460), stillRed), github: { ...pr(at(460), stillRed).github, head: "e".repeat(40) } }), false);
  await w.read(10, at(470), [{ name: "lint", state: "failure", conclusion: "failure", run: 3 }, { name: "test", state: "failure", conclusion: "cancelled", run: 3 }]);
  assert.equal(causeHolds(openQ, pr(at(480), await w.ci(10, at(480)))), false);
});

test("a reading of every context it can hold does not restart the settle bound by the set of names it shows", async () => {
  const { ciStartedIn } = await import("../src/github/pr-checks.ts");
  const many = (prefix: string) => Array.from({ length: 100 }, (_, i) => ({ name: `${prefix}${i}`, state: "success" as const }));
  assert.equal(ciStartedIn(many("a"), many("b")), false);
  assert.equal(ciStartedIn([{ name: "a", state: "success" }], [{ name: "b", state: "success" }]), true);
});
