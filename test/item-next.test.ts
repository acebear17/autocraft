// next(): the PR path and the issue path of design 2.7 and 2.8, the red-main PR rules of 4.4, and totality (I6): every
// result is one of the five variants, and a wait always names its kind, ref and start.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { AUTO_RULE, INFRA_RECHECK_MS, itemId, OWN_CI_BACKOFF_MS, OWN_CI_RERUNS, WAIT_KINDS, type Facts, type IssueFacts, type ItemRow, type Next, type PrFacts, type Question } from "../src/item/contract.ts";
import { causeHolds, keptBeside, next, queuedHold } from "../src/item/next.ts";
import { sameQuestion } from "../src/item/questions.ts";
import { CI_CHECK_NAME } from "../src/autoci/report.ts";
import { pausesOf, podsOf, poolTakes, pushesBetween, reviewFacts, unseenBase } from "../src/item/facts.ts";
import type { EnvRecord } from "../src/data/build/index.ts";
import { applyIntent } from "../src/item/reduce.ts";
import { applyCommands } from "../src/commands/apply.ts";
import { parse } from "../src/commands/parse.ts";
import { commandsOf } from "../src/commands/request.ts";
import { endsWithoutProgress } from "../src/data/task/index.ts";
import type { Task, TaskKind, TaskResult } from "../src/task/contract.ts";
import { reviewKind } from "../src/task/kinds/review.ts";
import type { Command } from "../src/commands/contract.ts";

const NOW = "2026-11-29T10:00:00.000Z";
const REPO = "acme/widget";
const MIRA = { login: "mira", at: "2026-11-29T09:00:00.000Z", via: "github" as const };

function row(over: Partial<ItemRow> = {}): ItemRow {
  return {
    item: { repo: REPO, number: 7 }, kind: "pr", state: "idle", goal: null, fullReview: false, started: null, approved: null,
    acceptedHead: "aaa1111", seenHead: null, weight: 5, parts: [], authorAsk: null, requests: [], mergeQueued: null, mergeStarted: null,
    mergeRefused: null, triesSince: null, wait: null, parked: null, prNumber: null, redMain: null, ignored: [], carry: null, afterReview: null, version: 1, updatedAt: NOW, ...over,
  };
}

const ready = { first: "mira", ready: true };

function pr(over: Partial<PrFacts> = {}): PrFacts {
  const base: PrFacts = {
    kind: "pr", item: { repo: REPO, number: 7 }, row: row(), now: NOW, question: null, live: { pushing: null, readOnly: [] },
    tries: {}, runner: { review: ready, fix: ready, "ci-fix": ready, conflict: ready, implement: ready }, ownRunners: {}, repins: {},
    pods: { workspace: true, build: true }, paused: {}, infra: {},
    github: { state: "open", draft: false, head: "aaa1111", base: "main", defaultBranch: "main", defaultHead: null, author: "lee", authorActiveAt: null, fork: false, maintainerCanModify: true },
    landing: { to: "branch", why: null, resolution: null },
    redMain: null,
    ci: { head: "aaa1111", state: "green", total: 4, running: 0, failing: [], failingChecks: [], failingRunIds: [], transient: false, rerunsAtHead: 0, noNewFailures: true, forkRunsAwaiting: false, forkApprovalRefused: null, touchesWorkflows: false },
    review: { headAccepted: true, fullCovered: false, finalCovered: false, reviewDone: false, lastReviewTaskId: null, recommendation: null, recommendationTaskId: null },
    merge: { batch: null, place: null, mergeable: "mergeable", inFlight: null, refused: null, approverCanWrite: true, humanRule: null, ejected: null },
  };
  return { ...base, ...over };
}

function issue(over: Partial<IssueFacts> = {}): IssueFacts {
  const base: IssueFacts = {
    kind: "issue", item: { repo: REPO, number: 9 }, row: row({ item: { repo: REPO, number: 9 }, kind: "issue", acceptedHead: null }), now: NOW,
    question: null, live: { pushing: null, readOnly: [] }, tries: {}, runner: { review: ready, implement: ready, plan: ready }, ownRunners: {}, repins: {},
    pods: { workspace: true, build: true }, paused: {}, infra: {},
    github: { state: "open", author: "lee", authorActiveAt: null, defaultBranch: "main", defaultHead: "fff0000" },
    reviewDone: false, reviewEnded: false, review: null, investigates: false, implementationPr: null, plan: null, closeRefused: null,
  };
  return { ...base, ...over };
}

function task(kind: TaskKind, over: Partial<Task> = {}): Task {
  return {
    id: 41, item: { repo: REPO, number: 7 }, kind, scope: null, pushes: kind !== "review", instruction: null, trigger: {}, requestedBy: null,
    headAtStart: "aaa1111", state: "queued", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null,
    sessionId: null, createdAt: NOW, endedAt: null, ...over,
  };
}

/** I6 and I3: one of the five variants, and a wait names its kind, ref and start. */
function wellFormed(n: Next): Next {
  assert.ok(["start-task", "merge", "wait", "ask", "done"].includes(n.type), `unknown variant ${n.type}`);
  const waits = n.type === "wait" ? [n.wait] : n.type === "merge" ? [n.hold] : n.type === "start-task" && n.hold !== "harness" ? [n.hold] : [];
  for (const w of waits) {
    assert.ok((WAIT_KINDS as readonly string[]).includes(w.kind));
    assert.ok(w.ref.length > 0 && w.since.length > 0);
  }
  return n;
}

function decide(f: Facts): Next {
  return wellFormed(next(f));
}

const approved = (over: Partial<ItemRow> = {}) => row({ goal: "merge", approved: MIRA, started: MIRA, ...over });

describe("next() on a pull request", () => {
  test("walks an approved PR from the command to the merge", () => {
    const idle = decide(pr());
    assert.ok(idle.type === "done" && idle.state === "idle");

    // `merge`: no full review, so the final check starts first, on the approver's runner.
    const final = decide(pr({ row: approved() }));
    assert.ok(final.type === "start-task" && final.task.kind === "review" && final.task.scope === "final");
    assert.ok(final.hold !== "harness" && final.hold.kind === "runner" && final.hold.ref === "login:mira");

    // While the review runs the item is working.
    const running = decide(pr({ row: approved(), live: { pushing: null, readOnly: [{ task: task("review"), claimed: true }] } }));
    assert.ok(running.type === "done" && running.state === "working");

    // A blocking finding planned as part 1 starts a fix of exactly that part.
    const parts = [{ n: 1, title: "Null check", source: "review" as const, blocking: true, state: "planned" as const }];
    const covered = { headAccepted: true, fullCovered: false, finalCovered: true, reviewDone: false, lastReviewTaskId: 40, recommendation: null, recommendationTaskId: null };
    const fix = decide(pr({ row: approved({ parts }), review: covered }));
    assert.ok(fix.type === "start-task" && fix.task.kind === "fix" && fix.task.pushes);
    assert.deepEqual(fix.task.trigger.parts, [1]);

    // A queued fix in backoff waits backoff, until its time.
    const backoff = decide(pr({ row: approved({ parts }), review: covered, live: { pushing: { task: task("fix", { notBefore: "2026-11-29T10:05:00.000Z", infraFailures: 1 }), claimed: false }, readOnly: [] } }));
    assert.ok(backoff.type === "wait" && backoff.wait.kind === "backoff" && backoff.wait.until > NOW);

    // A claimed read-only task beside a queued push keeps the item working (I2), whether the push waits on a backoff or a
    // runner; a push the harness can start now still starts.
    const beside = (push: Task) => decide(pr({ row: approved({ parts }), review: covered, live: { pushing: { task: push, claimed: false }, readOnly: [{ task: task("review", { id: 42 }), claimed: true }] } }));
    for (const push of [task("fix", { notBefore: "2026-11-29T10:05:00.000Z", infraFailures: 1 }), task("fix")]) {
      const n = beside(push);
      assert.ok(n.type === "done" && n.state === "working", JSON.stringify(n));
    }
    const update = beside(task("update"));
    assert.ok(update.type === "start-task" && update.hold === "harness" && update.task.kind === "update");

    // Pushed: the part is fixed and CI runs at the new head.
    const fixed = [{ ...parts[0], state: "fixed" as const }];
    const at = (ci: Partial<PrFacts["ci"]>, merge: Partial<PrFacts["merge"]> = {}) =>
      pr({ row: approved({ parts: fixed }), review: covered, github: { ...pr().github, head: "bbb2222" }, ci: { ...pr().ci, head: "bbb2222", ...ci }, merge: { ...pr().merge, ...merge } });
    const pending = decide(at({ state: "pending", running: 3 }));
    assert.ok(pending.type === "wait" && pending.wait.kind === "ci" && pending.wait.ref === "head:bbb2222");

    // A transient red reruns the failed jobs, once per call, then a real red starts ci-fix.
    const flaky = decide(at({ state: "red", transient: true, failingRunIds: ["r1"], failingChecks: ["test"], noNewFailures: false }));
    assert.ok(flaky.type === "wait" && flaky.wait.kind === "ci" && flaky.effects.some((e) => e.kind === "rerun-failed"));
    const red = decide(at({ state: "red", transient: true, rerunsAtHead: 2, failingRunIds: ["r1"], failingChecks: ["test"], failing: [{ id: "t9" }], noNewFailures: false }));
    assert.ok(red.type === "start-task" && red.task.kind === "ci-fix");
    assert.deepEqual(red.task.trigger.failingTests, ["t9"]);

    // AutoCraft CI that could not run (timed_out) is rerun twice at the head, then waits the backoff after its last end and runs
    // again; it never starts a CI fix.
    const ended = "2026-11-29T09:59:30.000Z";
    const ownFailing = { state: "red" as const, transient: true, failingRunIds: ["autocraft-ci"], failingChecks: ["AutoCraft CI"], failing: [{ id: "check:AutoCraft CI", check: "AutoCraft CI" }], noNewFailures: false };
    const unrun = (reruns: number, now = NOW, extra: Partial<PrFacts["ci"]> = {}) => decide({ ...at({
      ...ownFailing, rerunsAtHead: reruns, ownCiUnrun: { reason: "The build could not run", at: ended, tries: reruns, layer: "pod", layerHealthy: true }, ...extra,
    }), now });
    const reruns = (n: Next) => (n.type === "wait" ? n.effects.filter((e) => e.kind === "rerun-failed").length : 0);
    for (const n of [unrun(0), unrun(1)]) assert.ok(n.type === "wait" && n.wait.kind === "ci" && reruns(n) === 1, JSON.stringify(n));
    const waits = unrun(2);
    assert.ok(waits.type === "wait" && waits.wait.kind === "backoff" && waits.wait.until > NOW && reruns(waits) === 0, JSON.stringify(waits));
    const again = unrun(2, waits.wait.until);
    assert.ok(again.type === "wait" && reruns(again) === 1, JSON.stringify(again));
    const later = unrun(3, waits.wait.until);
    assert.ok(later.type === "wait" && later.wait.kind === "backoff" && later.wait.until > waits.wait.until);
    // The series ends. While the layer it failed on is unhealthy it waits `infra` there, and runs once more when the health check
    // passes; with the layer healthy a person is asked, and a yes (the tries count from it) starts the series again.
    const late = "2026-11-29T13:00:00.000Z";
    const own = (tries: number, layerHealthy = true) => ({ reason: "The build could not run", at: ended, tries, layer: "network" as const, layerHealthy });
    const runs = (n: number, layerHealthy = true, wait: ItemRow["wait"] = null) => decide({ ...at({ ...ownFailing, rerunsAtHead: n, ownCiUnrun: own(n, layerHealthy) }), now: late, row: { ...at({}).row, wait } });
    let n = 2;
    while (runs(n).type === "wait") n++;
    const unhealthy = runs(n, false);
    assert.ok(unhealthy.type === "wait" && unhealthy.wait.kind === "infra" && unhealthy.wait.ref === "network" && reruns(unhealthy) === 0, JSON.stringify(unhealthy));
    const passes = runs(n, true, unhealthy.wait);
    assert.ok(passes.type === "wait" && reruns(passes) === 1, JSON.stringify(passes));
    const stuck = runs(n);
    assert.ok(n > 2 && n < 10 && stuck.type === "ask" && stuck.ask.cause.kind === "cannot" && stuck.ask.cause.rule === "ci-unrun", JSON.stringify(stuck));
    const yes = decide({ ...at({ ...ownFailing, rerunsAtHead: n, ownCiUnrun: own(0) }), now: late });
    assert.ok(yes.type === "wait" && reruns(yes) === 1);
    // A build no environment can take waits on the pod layer, and runs again an hour after its end.
    const noEnv = (now: string) => decide({ ...at({ ...ownFailing, ownCiUnrun: { reason: "The build could not run", at: ended, tries: 0, noEnv: true, layer: "pod", layerHealthy: true } }), now });
    const infra = noEnv(NOW);
    assert.ok(infra.type === "wait" && infra.wait.kind === "infra" && reruns(infra) === 0, JSON.stringify(infra));
    assert.ok(infra.wait.detail.until !== undefined && infra.wait.detail.until > NOW && infra.wait.detail.until <= late, "the wait names the end of the hour");
    assert.ok(reruns(noEnv(late)) === 1);
    // A build whose toolchain image lacks packages the CI gate installs waits on the packages wait while that image stands, past
    // its reruns too, and runs exactly once more when the image changes.
    const packages = { toolchain: "rust-stable", image: "rust:1", packages: ["ffmpeg"] };
    const lacking = (tries: number, image: string) => decide({ ...at({ ...ownFailing, rerunsAtHead: tries, ownCiUnrun: { reason: "The build could not run", at: ended, tries, layer: "pod", layerHealthy: true, packages } }), now: late, toolchainImages: { "rust-stable": [image] } });
    for (const tries of [0, OWN_CI_RERUNS + OWN_CI_BACKOFF_MS.length + 1]) {
      const held = lacking(tries, "rust:1");
      assert.ok(held.type === "wait" && held.wait.kind === "paused" && held.wait.ref === `packages:${REPO}` && reruns(held) === 0, JSON.stringify(held));
    }
    const changed = lacking(OWN_CI_RERUNS + OWN_CI_BACKOFF_MS.length + 1, "rust:2");
    assert.ok(changed.type === "wait" && changed.wait.kind === "ci" && reruns(changed) === 1, JSON.stringify(changed));
    // Another check's real failure beside it gets its CI fix, which leaves AutoCraft CI out.
    const withReal = unrun(0, NOW, {
      transient: false, failingRunIds: ["r1", "autocraft-ci"], failingChecks: ["AutoCraft CI", "test"], failing: [{ id: "check:AutoCraft CI", check: "AutoCraft CI" }, { id: "check:test", check: "test" }],
    });
    assert.ok(withReal.type === "start-task" && withReal.task.kind === "ci-fix", JSON.stringify(withReal));
    assert.deepEqual(withReal.task.trigger.failingChecks, ["test"]);

    // Red with only the default branch's failures counts as green: the PR goes into the merge queue, whatever GitHub says of its
    // mergeable state (its car is built with git), and waits there on the close rule the train last told.
    const excused = decide(at({ state: "red", failing: [{ id: "t3" }], failingChecks: ["test"], noNewFailures: true }));
    assert.ok(excused.type === "merge" && excused.head === "bbb2222" && excused.hold.kind === "ci" && excused.hold.ref === `queue:${REPO}`);
    const unknown = decide(at({}, { mergeable: "unknown" }));
    assert.ok(unknown.type === "merge");
    const quiet = { kind: "quiet" as const, until: "2026-11-29T10:02:00.000Z" };
    const queued = decide(at({}, { place: { in: "queue", wait: quiet } }));
    assert.ok(queued.type === "merge" && queued.hold.kind === "ci" && queued.hold.ref === `queue:${REPO}`);
    assert.deepEqual(queued.hold.detail.close, quiet, "the queue wait names the close rule's wait");
    // In a car: it waits on that car's CI, as car n of m.
    const inCar = decide(at({}, { batch: { id: 3, ref: "batch-3" }, place: { in: "car", car: 3, index: 2, of: 3, minutesLeft: 20 } }));
    assert.ok(inCar.type === "merge" && inCar.hold.kind === "ci" && inCar.hold.ref === "batch:3" && inCar.hold.detail.car?.index === 2 && inCar.hold.detail.car.of === 3);

    const flying = decide(at({}, { inFlight: { head: "bbb2222", since: NOW } }));
    assert.ok(flying.type === "done" && flying.state === "working");
    const merged = decide(pr({ row: approved(), github: { ...pr().github, state: "merged" } }));
    assert.ok(merged.type === "done" && merged.state === "merged");
  });

  test("a fork's branch that cannot take the default branch's workflow changes merges through a car; a conflict is resolved for it, and only a failed resolution asks the author", () => {
    const covered = { ...pr().review, finalCovered: true };
    const fork = { ...pr().github, fork: true };
    const skipped = { to: "own-side" as const, why: "fork-workflows" as const, resolution: null };
    // CI red with failures the default branch brought in and fixed since: a car tests the PR on the current head.
    const red = { ...pr().ci, state: "red" as const, failing: [{ id: "t1" }], failingChecks: ["test"], noNewFailures: false, fromDefault: "ccc3333" };
    const batched = decide(pr({ row: approved(), review: covered, github: fork, ci: red, landing: skipped }));
    assert.ok(batched.type === "merge", "no update and no CI fix of the default branch's failures");

    // Conflicting: the conflict is resolved on AutoCraft's side for a batch, and nobody is asked.
    const conflicting = { ...pr().merge, mergeable: "conflicting" as const };
    const resolve = decide(pr({ row: approved(), review: covered, github: fork, merge: conflicting, landing: skipped }));
    assert.ok(resolve.type === "start-task" && resolve.task.kind === "conflict" && resolve.task.trigger.batchResolve === true);
    // The same for a branch GitHub refused AutoCraft's push on for good (a fork with edits by maintainers off).
    const denied = { to: "own-side" as const, why: "edits-off" as const, resolution: null };
    const viaDenied = decide(pr({ row: approved(), review: covered, github: fork, merge: conflicting, landing: denied }));
    assert.ok(viaDenied.type === "start-task" && viaDenied.task.kind === "conflict" && viaDenied.task.trigger.batchResolve === true);
    const cleanDenied = decide(pr({ row: approved(), review: covered, github: fork, ci: { ...pr().ci }, landing: denied }));
    assert.ok(cleanDenied.type === "merge", "a clean merge the branch refused goes to a car");
    // Resolved: a fork's head with no CI of its own (GitHub runs none on a conflicting PR) goes into a car, whose own run tests it.
    const resolution = { ...skipped, resolution: { commit: "eee5555", base: "ccc3333", at: "2026-11-29T09:30:00.000Z" } };
    const none = { ...pr().ci, state: "unreported" as const, total: 0 };
    const queued = decide(pr({ row: approved(), review: covered, github: fork, merge: conflicting, ci: none, landing: resolution }));
    assert.ok(queued.type === "merge");
    // A resolved head of the repo's own branch still needs its own green CI.
    const ownBranch = decide(pr({ row: approved(), review: covered, merge: conflicting, ci: none, landing: { ...resolution, why: "edits-off" } }));
    assert.ok(ownBranch.type === "wait" && ownBranch.wait.kind === "ci", ownBranch.why);
    // The train found the resolution not merging onto a car's base: it is made again onto that base.
    const stale = { ...conflicting, refused: { reason: "does not merge onto fff6666", canClear: true, at: "2026-11-29T09:40:00.000Z", conflict: { main: "fff6666", commit: "eee5555" } } };
    const again = decide(pr({ row: approved(), review: covered, github: fork, merge: stale, ci: none, landing: resolution }));
    assert.ok(again.type === "start-task" && again.task.kind === "conflict" && again.task.trigger.batchResolve === true && again.task.trigger.base === "fff6666");
    // So is a head with no resolution that merges cleanly with the default branch but not onto the car below's tip.
    const onto = { ...pr().merge, refused: { ...stale.refused, conflict: { main: "fff6666", commit: null } } };
    const first = decide(pr({ row: approved(), review: covered, merge: onto }));
    assert.ok(first.type === "start-task" && first.task.kind === "conflict" && first.task.trigger.base === "fff6666");
    // A refusal of an older resolution, whenever it arrives, leaves the newer one to the car.
    const older = { ...stale, refused: { ...stale.refused, conflict: { main: "fff6666", commit: "ddd4444" } } };
    const kept = decide(pr({ row: approved(), review: covered, github: fork, merge: older, ci: none, landing: resolution }));
    assert.ok(kept.type === "merge");

    // Two failed resolutions at the head: the author is asked once per head and the item waits for their push.
    const failed = { head: "aaa1111", since: null, work: 2, infra: 0 };
    const asked = decide(pr({ row: approved(), review: covered, github: fork, merge: conflicting, landing: skipped, tries: { conflict: failed } }));
    assert.ok(asked.type === "wait" && asked.wait.kind === "author");
    assert.ok(asked.effects.some((e) => e.kind === "ask-author" && /fork/.test(e.body)));
    // A branch in the repo itself is the maintainers' to settle, not the author's.
    const own = decide(pr({ row: approved(), review: covered, github: { ...fork, fork: false }, merge: conflicting, landing: { ...denied, why: null }, tries: { conflict: failed } }));
    assert.ok(own.type === "ask" && own.ask.kind === "cannot" && !/fork/.test(own.ask.text));
    const later = { github: { ...fork, authorActiveAt: "2026-11-29T10:05:00.000Z" }, now: "2026-11-29T10:10:00.000Z" };
    const replied = decide(pr({ row: approved({ wait: asked.wait }), review: covered, ...later, merge: conflicting, landing: skipped, tries: { conflict: failed } }));
    assert.ok(replied.type === "ask" && replied.ask.kind === "cannot", "an author who replied without pushing leaves it to the maintainers");
    // An earlier author wait the author answered (a review's ask) does not stand for this one: the author is asked.
    assert.ok(asked.type === "wait" && asked.wait.kind === "author");
    const review = { ...asked.wait, detail: { what: "push" as const, asked: "Please add the missing tests." } };
    const fresh = decide(pr({ row: approved({ wait: review }), review: covered, ...later, merge: conflicting, landing: skipped, tries: { conflict: failed } }));
    assert.ok(fresh.type === "wait" && fresh.effects.some((e) => e.kind === "ask-author"));
  });

  test("a car base an earlier conflict task found takes no resolution starts no conflict task: the maintainers are asked once, then the PR waits in the queue", () => {
    const covered = { ...pr().review, finalCovered: true };
    const refused = { reason: "does not merge onto fff6666", canClear: true, at: "2026-11-29T09:40:00.000Z", conflict: { main: "fff6666", commit: null } };
    const found = { base: "fff6666", why: "unbuildable" as const, detail: "symlink to an absolute path: /srv/app/node_modules", taskId: 61, asked: false };
    const at = (unbuildable: typeof found | null, o: { refusedOnto?: string; head?: string; defaultHead?: string } = {}) => pr({
      row: approved(), review: covered,
      github: { ...pr().github, ...(o.head ? { head: o.head } : {}), defaultHead: o.defaultHead ?? "m1" },
      merge: { ...pr().merge, refused: { ...refused, conflict: { main: o.refusedOnto ?? "fff6666", commit: null } }, unbuildable },
    });
    const ask = decide(at(found));
    assert.ok(ask.type === "ask" && ask.ask.kind === "cannot" && ask.ask.cause.kind === "cannot" && ask.ask.cause.rule === "base-unbuildable", ask.why);
    assert.equal(ask.ask.cause.base, "fff6666");
    assert.match(ask.ask.text, /symlink to an absolute path/);
    const held = decide(at({ ...found, asked: true }));
    assert.ok(held.type === "merge" && /fff6666/.test(held.why), `asked once: the PR waits in the queue (${held.type}: ${held.why})`);
    const other = decide(at({ ...found, base: "ddd4444" }));
    assert.ok(other.type === "start-task" && other.task.kind === "conflict" && other.task.trigger.base === "fff6666", "another base's finding holds nothing");

    const q = { id: 1, item: { repo: REPO, number: 7 }, state: "open", askedAt: NOW, kind: ask.ask.kind, text: ask.ask.text, recommendation: [], cause: ask.ask.cause } as unknown as Question;
    assert.equal(causeHolds(q, at(found)), true, "it holds while the head, that base and the default branch's head stay");
    assert.equal(causeHolds(q, at(found, { refusedOnto: "ddd4444" })), false, "the queue's base moved");
    assert.equal(causeHolds(q, at(found, { head: "bbb2222" })), false, "the head moved");
    assert.equal(causeHolds(q, at(found, { defaultHead: "m2" })), false, "the default branch moved");
  });

  for (const cannot of [
    { rule: "package-sources" as const, detail: "the default branch already names package sources AutoCraft does not fetch with" },
    { rule: "stale-lock" as const, detail: "Cargo.lock at aaaaaaaa does not match its manifests under --locked" },
  ]) test(`a PR's ${cannot.rule} question, which the default branch may hold, ends when the head or the default branch's head moves`, () => {
    const at = (defaultHead: string, head = pr().github.head) => pr({ row: approved(), github: { ...pr().github, defaultHead, head } });
    const ended = { item: { repo: REPO, number: 7 }, at: NOW, kind: "run-ended" as const, taskId: 41, runId: 1 };
    const end = { end: "outcome" as const, outcome: "failed" as const, why: cannot.detail, cannot };
    const it = applyIntent(approved(), ended, { facts: at("m1"), task: task("ci-fix", { state: "running", headAtStart: pr().github.head }), end, startAccepted: true });
    assert.equal(it.asks.length, 1, JSON.stringify(it.asks));
    const ask = it.asks[0];
    assert.ok(ask?.cause.kind === "cannot" && ask.cause.rule === cannot.rule && ask.cause.defaultHead === "m1", JSON.stringify(it.asks));
    const q = { id: 1, item: { repo: REPO, number: 7 }, state: "open", askedAt: NOW, ...ask } as unknown as Question;
    assert.equal(causeHolds(q, at("m1")), true, "it holds while both heads stay");
    assert.equal(causeHolds(q, at("m2")), false, "a new default-branch head ends it");
    assert.equal(causeHolds(q, at("m1", "f".repeat(40))), false, "a new head ends it");
  });

  test("a stale-lock question records the default head its lint ran on, not the one at the run's end", () => {
    const ended = { item: { repo: REPO, number: 7 }, at: NOW, kind: "run-ended" as const, taskId: 41, runId: 1 };
    const cannot = { rule: "stale-lock" as const, detail: "Cargo.lock at aaaaaaaa is missing or does not match its manifests under --locked", defaultHead: "m0" };
    const end = { end: "outcome" as const, outcome: "failed" as const, why: cannot.detail, cannot };
    const facts = pr({ row: approved(), github: { ...pr().github, defaultHead: "m1" } });
    const it = applyIntent(approved(), ended, { facts, task: task("update", { state: "running", headAtStart: pr().github.head }), end, startAccepted: true });
    const ask = it.asks[0];
    assert.ok(ask?.cause.kind === "cannot" && ask.cause.defaultHead === "m0", JSON.stringify(it.asks));
    const q = { id: 1, item: { repo: REPO, number: 7 }, state: "open", askedAt: NOW, ...ask } as unknown as Question;
    assert.equal(causeHolds(q, facts), false, "the default branch already moved past the base the lint ran on");
  });

  test("a fork's branch that cannot take the default branch leaves its own red CI to a car, whose failure gets the CI fix", () => {
    const covered = { ...pr().review, finalCovered: true };
    const fork = { ...pr().github, fork: true };
    // A diff-mode check fails on the stale default branch the fork's own CI tested; the default branch shows no such failure.
    const red = { ...pr().ci, state: "red" as const, failing: [{ id: "lint", check: "lint" }], failingChecks: ["lint"], noNewFailures: false };
    const plain = decide(pr({ row: approved(), review: covered, github: fork, ci: red }));
    assert.ok(plain.type === "start-task" && plain.task.kind === "ci-fix", "no sign of the fork route yet: the own CI gets its fix");
    // Its update or a fix of its own CI recorded that the branch cannot take the default branch: no car tested the head yet.
    const viaFix = { to: "own-side" as const, why: "fork-workflows" as const, resolution: null };
    const n = decide(pr({ row: approved(), review: covered, github: fork, ci: red, landing: viaFix }));
    assert.ok(n.type === "merge", "the car on the current default branch decides");
    assert.equal(endsWithoutProgress({ kind: "ci-fix", scope: null, pushes: true }, "nothing-to-do", { summary: "", landing: { why: "fork-workflows", detail: ".github/workflows/ci.yml" } }), false, "that fix is no failed try");
    // The train ejected the head from a car as the culprit of its failure: that failure is the PR's own, and gets the CI fix.
    const alone = { ...pr().merge, ejected: { car: 8, commit: "ddd4444", reason: null, failing: [{ id: "lint", check: "lint" }], onMain: null } };
    const fixed = decide(pr({ row: approved(), review: covered, github: fork, ci: { ...red }, merge: alone, landing: viaFix }));
    assert.ok(fixed.type === "start-task" && fixed.task.kind === "ci-fix" && fixed.task.trigger.failedBatch?.id === 8);
  });

  test("author commits, conflicts, fork runs, person-only rules and repeated failures", () => {
    const covered = { ...pr().review, finalCovered: true };
    const delta = decide(pr({ row: approved(), review: { ...covered, headAccepted: false } }));
    assert.ok(delta.type === "start-task" && delta.task.scope === "delta" && delta.task.trigger.from === "aaa1111");

    // A conflict tries a clean merge by the harness first; once that failed at this head, the conflict task.
    const update = decide(pr({ row: approved(), review: covered, merge: { ...pr().merge, mergeable: "conflicting" } }));
    assert.ok(update.type === "start-task" && update.task.kind === "update" && update.hold === "harness");
    const conflict = decide(pr({ row: approved(), review: covered, merge: { ...pr().merge, mergeable: "conflicting" }, tries: { update: { head: "aaa1111", since: null, work: 1, infra: 0 } } }));
    assert.ok(conflict.type === "start-task" && conflict.task.kind === "conflict");

    const fork = decide(pr({ row: approved(), review: covered, ci: { ...pr().ci, state: "unreported", forkRunsAwaiting: true } }));
    assert.ok(fork.type === "wait" && fork.effects.some((e) => e.kind === "approve-runs" && e.as === "mira"));
    const refused = decide(pr({ row: approved(), review: covered, ci: { ...pr().ci, state: "unreported", forkRunsAwaiting: true, forkApprovalRefused: { at: NOW, reason: "forbidden" } } }));
    assert.ok(refused.type === "wait" && refused.wait.kind === "github" && refused.effects.length === 0);

    const human = decide(pr({ row: approved(), review: covered, merge: { ...pr().merge, humanRule: "human-review" } }));
    assert.ok(human.type === "ask" && human.ask.kind === "cannot");
    // A repin-failed refusal stored before the rename to "landing queue" still asks, in the new name.
    const oldRepin = { reason: "the merge train could not repin dep to 12345678 for its car: lockfile", canClear: false, at: NOW };
    const repin = decide(pr({ row: approved(), review: covered, merge: { ...pr().merge, refused: oldRepin, humanRule: "repin-failed" } }));
    assert.ok(repin.type === "ask" && repin.ask.kind === "cannot" && repin.ask.text.includes("landing queue could not repin dep") && !repin.ask.text.includes("merge train"));

    // Two failed tries of ci-fix at this head: a question, never a third try.
    const red = { ...pr().ci, state: "red" as const, failing: [{ id: "t1" }], noNewFailures: false as const };
    const twice = decide(pr({ row: approved(), review: covered, ci: red, tries: { "ci-fix": { head: "aaa1111", since: null, work: 2, infra: 0 } } }));
    assert.ok(twice.type === "ask" && twice.ask.kind === "failed-twice");

    // An open question decides while its cause holds, and stops deciding once someone else pushed past it.
    const q: Question = { id: 5, item: { repo: REPO, number: 7 }, kind: "decision", text: "Keep it?", recommendation: [], options: [], cause: { kind: "decision", head: "aaa1111", taskId: 40 }, taskId: 40, askedAt: NOW, inbox: ["mira"], state: "open" };
    const asking = decide(pr({ row: approved(), review: covered, question: q }));
    assert.ok(asking.type === "done" && asking.state === "asking");
    const gone = decide(pr({ row: approved(), review: { ...covered, headAccepted: false }, question: q, github: { ...pr().github, head: "ccc3333" } }));
    assert.ok(gone.type === "start-task" && gone.task.scope === "delta");

    // Goal review comes back with one recommendation and never reaches the merge checks.
    const recommend = decide(pr({ row: row({ goal: "review", started: MIRA }), review: { ...covered, fullCovered: true, reviewDone: true, lastReviewTaskId: 40, recommendation: null, recommendationTaskId: null } }));
    assert.ok(recommend.type === "ask" && recommend.ask.kind === "recommendation");

    const parked = decide(pr({ row: approved({ parked: { kind: "hold", by: "mira", at: NOW } }) }));
    assert.ok(parked.type === "done" && parked.state === "parked");
  });

  test("a person's answers and requests on a reviewed PR", () => {
    const done = { ...pr().review, fullCovered: true, reviewDone: true, lastReviewTaskId: 40, recommendation: { text: "Fix part 1, then merge.", commands: [] } };
    const part = { n: 1, title: "Null check", source: "review" as const, blocking: true };
    // `fix 1` on goal review: the part is made before the recommendation comes back.
    const fix = decide(pr({ row: row({ goal: "review", started: MIRA, parts: [{ ...part, state: "planned" }] }), review: done }));
    assert.ok(fix.type === "start-task" && fix.task.kind === "fix");
    // Then the question is asked from the parts, not from the review's text about the code before the fix.
    const after = decide(pr({ row: row({ goal: "review", started: MIRA, parts: [{ ...part, state: "fixed", fixedAt: "bbb2222" }] }), review: done, github: { ...pr().github, head: "bbb2222" } }));
    assert.ok(after.type === "ask" && after.ask.kind === "recommendation");
    assert.notEqual(after.ask.text, done.recommendation.text);
    assert.ok(after.ask.recommendation.some((c) => c.word === "merge"));

    // A request that waited behind a pushing task starts at the head that task pushed.
    const asked = { item: { repo: REPO, number: 7 }, kind: "do" as const, scope: null, pushes: true, instruction: "rename it", trigger: {}, requestedBy: MIRA, headAtStart: "aaa1111" };
    const request = decide(pr({ row: approved({ requests: [asked] }), github: { ...pr().github, head: "bbb2222" }, ownRunners: { mira: ready } }));
    assert.ok(request.type === "start-task" && request.task.kind === "do" && request.task.headAtStart === "bbb2222");

    // A queued chat waiting on its asker's offline runner does not hold an approved, green PR out of the merge queue.
    const chat = { task: task("do", { pushes: false, requestedBy: MIRA, instruction: "why this change?" }), claimed: false };
    const offline = { first: "mira", ready: false, why: "offline" as const };
    const merging = decide(pr({ row: approved(), review: { ...pr().review, finalCovered: true }, live: { pushing: null, readOnly: [chat] }, ownRunners: { mira: offline } }));
    assert.ok(merging.type === "merge");
    // With no goal the chat is all there is: the item waits for that runner.
    const quiet = decide(pr({ live: { pushing: null, readOnly: [chat] }, ownRunners: { mira: offline } }));
    assert.ok(quiet.type === "wait" && quiet.wait.kind === "runner" && quiet.wait.ref === "login:mira");
  });

  test("a review's recommendation that leaves out its blocking findings asks to fix them too", () => {
    const part = (n: number, blocking: boolean, over: object = {}) => ({ n, title: `Finding ${n}`, source: "review" as const, blocking, taskId: 40, state: "listed" as const, ...over });
    const parts = [part(1, false), part(2, false), part(3, true), part(4, true), part(5, true, { placement: { upstream: "craft-libs", issueIn: "upstream" as const } })];
    const ask = (commands: Command[], ps = parts) => {
      const text = "Fix part 1 and 2, then merge.";
      const review = { ...pr().review, fullCovered: true, finalCovered: true, reviewDone: true, lastReviewTaskId: 40, recommendation: { text, commands }, recommendationTaskId: 40 };
      const n = decide(pr({ row: row({ goal: "review", started: MIRA, parts: ps }), review }));
      assert.ok(n.type === "ask" && n.ask.kind === "recommendation");
      return n.ask;
    };
    const fixed = (a: ReturnType<typeof ask>) => a.recommendation.flatMap((c) => (c.word === "fix" ? c.parts ?? [] : []));
    // The fix the review gave leaves out parts 3 and 4: they are added, and the question names them after the review's own words.
    const left = ask([{ word: "fix", parts: [1, 2] }, { word: "merge", fullReview: false }]);
    assert.ok([1, 2, 3, 4].every((n) => fixed(left).includes(n)));
    assert.ok(!fixed(left).includes(5), "a placement finding is filed upstream, not fixed here");
    assert.ok(left.recommendation.some((c) => c.word === "merge"));
    assert.ok(left.text.startsWith("Fix part 1 and 2, then merge.") && /3, 4/.test(left.text));
    // A bare merge past a blocking finding becomes a fix of it.
    const merge = ask([{ word: "merge", fullReview: false }], [part(3, true)]);
    assert.deepEqual(merge.recommendation, [{ word: "fix", parts: [3] }]);
    assert.match(merge.text, /part 3/);
    // A fix that names every blocking finding, and blocking parts of an older review, are asked as the review gave them.
    const whole: Command[] = [{ word: "fix", parts: [3, 4] }, { word: "merge", fullReview: false }];
    const kept = ask(whole);
    assert.deepEqual(kept.recommendation, whole);
    assert.equal(kept.text, "Fix part 1 and 2, then merge.");
    assert.deepEqual(ask(whole, [...parts, part(6, true, { taskId: 30 })]).recommendation, whole);
    // A drop beside the merge, by number or by title words, and a written-out fix: the blocking findings are fixed before the merge.
    const only = [part(2, false), part(3, true), part(4, true)];
    const mergeLast = (a: ReturnType<typeof ask>) => a.recommendation.at(-1)?.word === "merge";
    const dropNumber = ask([{ word: "drop", part: 3 }, { word: "merge", fullReview: false }], only);
    assert.deepEqual(fixed(dropNumber), [4]);
    assert.ok(mergeLast(dropNumber));
    const dropWords = ask([{ word: "drop", part: "Finding 3" }, { word: "merge", fullReview: false }], only);
    assert.deepEqual(fixed(dropWords), [4], "a part dropped by its title words is not added to the fix");
    const written = ask([{ word: "do", instructions: "fix the nil check", form: "push" }, { word: "merge", fullReview: false }], only);
    assert.deepEqual(fixed(written), [3, 4]);
    assert.ok(written.recommendation.findIndex((c) => c.word === "fix") < written.recommendation.findIndex((c) => c.word === "merge"));
    // A merge that asks for a full review keeps it; a fix-up beside a numbered fix covers the parts already.
    const reviewed = ask([{ word: "merge", fullReview: true }], only);
    assert.deepEqual(reviewed.recommendation, [{ word: "fix", parts: [3, 4] }, { word: "merge", fullReview: true }]);
    const fixUp: Command[] = [{ word: "fix", parts: null }, { word: "fix", parts: [3] }, { word: "merge", fullReview: false }];
    const fixUpAsk = ask(fixUp, only);
    assert.deepEqual(fixUpAsk.recommendation, fixUp);
    assert.equal(fixUpAsk.text, "Fix part 1 and 2, then merge.");
  });

  test("a red-main PR's target failures count as red until fixed", () => {
    const redMain = [{ id: "suite::flaky" }];
    const rowRm = approved({ approved: { ...MIRA, via: "red-main" } });
    // No final review: its first task is ci-fix.
    const targets = decide(pr({ row: rowRm, redMain, ci: { ...pr().ci, state: "red", failing: [{ id: "suite::flaky" }], failingChecks: ["test"], noNewFailures: true } }));
    assert.ok(targets.type === "start-task" && targets.task.kind === "ci-fix");
    // Targets fixed; only failures the default branch also has, and not among its targets: it merges.
    const redMainChange = { branch: `autocraft/red-main-${"a".repeat(40)}`, change: "some" as const, main: { sha: "ccc3333", red: true } };
    const fixed = decide(pr({ row: rowRm, redMain, redMainChange, ci: { ...pr().ci, state: "red", failing: [{ id: "other::test" }], failingChecks: ["test"], noNewFailures: true } }));
    assert.ok(fixed.type === "merge");
  });

  test("an approved red-main PR with green CI merges only a change; with none it is closed once the default branch is green", () => {
    const redMain = [{ id: "suite::flaky" }];
    const rowRm = approved({ approved: { ...MIRA, via: "red-main" } });
    const branch = `autocraft/red-main-${"a".repeat(40)}`;
    const green = { sha: "bbb2222", red: false };
    const changed = decide(pr({ row: rowRm, redMain, redMainChange: { branch, change: "some", main: green } }));
    assert.ok(changed.type === "merge");
    const empty = decide(pr({ row: rowRm, redMain, redMainChange: { branch, change: "none", main: green } }));
    assert.ok(empty.type === "wait" && empty.effects.some((e) => e.kind === "close-red-main-pr" && e.branch === branch));
    assert.ok(empty.type === "wait" && !empty.wait.ref.startsWith("main:"), "the close waits for GitHub, not for the default branch's failures");
  });

  test("a red-main PR with no change whose CI does not fail its targets starts its CI fix from the default branch's failures", () => {
    // A CI that picks its jobs by changed paths runs none for the empty commit: only an optional check fails, while the default
    // branch is red at its settled head in the targets' check.
    const redMain = [{ id: "test suite::flaky", check: "test 1/3" }];
    const rowRm = approved({ approved: { ...MIRA, via: "red-main" } });
    const branch = `autocraft/red-main-${"a".repeat(40)}`;
    const main = { sha: "ddd4444", red: true, at: "ccc3333", checks: ["test 1/3"] };
    const optionalOnly = { ...pr().ci, state: "red" as const, failing: [{ id: "check:sonar", check: "sonar" }], failingChecks: ["sonar"], noNewFailures: true as const };
    for (const ci of [pr().ci, optionalOnly]) {
      const next = decide(pr({ row: rowRm, redMain, ci, redMainChange: { branch, change: "none", main, targetsAt: "ccc3333" } }));
      assert.ok(next.type === "start-task" && next.task.kind === "ci-fix", `a CI fix, not a wait for the default branch it is there to fix (${next.type})`);
      assert.equal(next.task.trigger.ciAt, "ccc3333");
      assert.equal(next.task.trigger.redMain, true);
      assert.deepEqual(next.task.trigger.failingChecks, ["test 1/3"]);
      assert.deepEqual(next.task.trigger.failingTests, ["test suite::flaky"]);
    }
    // With the targets unread it still starts, from the default branch's failing checks by name.
    const unread = decide(pr({ row: rowRm, redMain: [], redMainChange: { branch, change: "none", main } }));
    assert.ok(unread.type === "start-task" && unread.task.trigger.ciAt === "ccc3333" && unread.task.trigger.failingChecks?.[0] === "test 1/3");
  });

  test("a PR the train ejected from a car goes to its CI fix, and a re-approval keeps the full review", () => {
    const covered = { ...pr().review, finalCovered: true };
    const failing = [{ id: "test suite::adds", check: "test" }, { id: "test suite::subs", check: "test" }];
    const alone = { ...pr().merge, ejected: { car: 8, commit: "ddd4444", reason: "named by the failure's trace", failing, onMain: null as string | null } };
    // Its own CI is green: without the ejection it would go into the next car.
    const stale = pr().ci;
    const fix = decide(pr({ row: approved(), review: covered, ci: stale, merge: alone }));
    assert.ok(fix.type === "start-task" && fix.task.kind === "ci-fix", "a CI fix, never another car");
    assert.equal(fix.task.trigger.ciAt, "ddd4444", "the failures are read at the car's tip");
    assert.deepEqual(fix.task.trigger.failingTests, ["test suite::adds", "test suite::subs"]);
    assert.deepEqual(fix.task.trigger.failingChecks, ["test"]);
    // Two tries failed at this head: one question, which stays while the ejection holds.
    const tries = { "ci-fix": { head: "aaa1111", since: null, work: 2, infra: 0 } };
    const twice = decide(pr({ row: approved(), review: covered, ci: stale, merge: alone, tries }));
    assert.ok(twice.type === "ask" && twice.ask.kind === "failed-twice");
    const q: Question = { id: 6, item: { repo: REPO, number: 7 }, ...twice.ask, options: twice.ask.options ?? [], taskId: null, askedAt: NOW, inbox: ["mira"], state: "open" };
    const held = decide(pr({ row: approved(), review: covered, ci: stale, merge: alone, tries, question: q }));
    assert.ok(held.type === "done" && held.state === "asking");

    // The ci-fix finds the failure is not the PR's: the first such end at the head sets the ejection aside (the queue takes it
    // again); one after a counted try does not, and the failed-twice question it leads to queues it again on a yes.
    const facts = pr({ row: approved(), review: covered, ci: stale, merge: alone });
    const fixTask = task("ci-fix", { id: 50, state: "running", trigger: fix.type === "start-task" ? fix.task.trigger : {} });
    const notMine = { end: "outcome" as const, outcome: "nothing-to-do" as const, result: { summary: "flaky", notThePrs: true } };
    const ended = (f: PrFacts) => applyIntent(f.row, { item: f.item, at: NOW, kind: "run-ended", taskId: 50, runId: 1 }, { facts: f, task: fixTask, end: notMine });
    assert.equal(ended(facts).release?.batch, 8);
    assert.equal(ended({ ...facts, tries: { "ci-fix": { head: "aaa1111", since: null, work: 1, infra: 0 } } }).release, null);
    const yes = (commands: Question["recommendation"]) => applyIntent(facts.row, { item: facts.item, at: NOW, kind: "answer", by: MIRA, questionId: 6, text: "yes", commands },
      { facts: { ...facts, question: q }, causeTask: { ...fixTask, id: q.cause.kind === "failed-twice" ? q.cause.taskId : 0 } });
    assert.equal(yes([]).release?.batch, 8);
    assert.equal(yes([{ word: "hold" }]).release, null);

    // A CI fix of the car ended at this head and the default branch moved past the car's base: the next CI fix merges the head with
    // the new default branch, with tries of its own. The two failed tries on the car's base ask nothing, and their question gives way.
    const moved = { ...alone, ejected: { ...alone.ejected, onMain: "eee5555" } };
    const onMainFacts = (o: Partial<PrFacts> = {}) => pr({ row: approved(), review: covered, ci: stale, merge: moved, tries, ...o });
    for (const question of [null, q]) {
      const again = decide(onMainFacts({ question }));
      assert.ok(again.type === "start-task" && again.task.kind === "ci-fix", `a CI fix on the new default branch, not a car or a question (${JSON.stringify(again)})`);
      assert.equal(again.task.trigger.onMain, "eee5555");
      assert.equal(again.task.trigger.failedBatch?.id, 8);
      assert.equal(again.task.trigger.ciAt, "ddd4444", "the failures are still read at the car's tip");
    }
    assert.equal(causeHolds(q, onMainFacts({ question: q })), false);
    // A question of the PR's own red CI (no failed batch in its cause, the checks it names still failing) is not the ejection's:
    // it holds as before.
    const red = { ...pr().ci, state: "red" as const, failing: [{ id: "check:test", check: "test" }], failingChecks: ["test"], noNewFailures: false as const };
    const own: Question = { ...q, id: 9, cause: { kind: "failed-twice", head: "aaa1111", task: "ci-fix", taskId: 0, trigger: "test" } };
    assert.equal(causeHolds(own, onMainFacts({ ci: red, question: own })), causeHolds(own, pr({ row: approved(), review: covered, ci: red, merge: alone, tries, question: own })));
    assert.equal(causeHolds(own, onMainFacts({ ci: red, question: own })), true);
    // A question of the ejection stored before its cause named the failed batch: with the PR's own CI green it is the ejection's,
    // and gives way to the CI fix on the moved default branch.
    const old: Question = { ...q, id: 10, cause: { kind: "failed-twice", head: "aaa1111", task: "ci-fix", taskId: q.cause.kind === "failed-twice" ? q.cause.taskId : 0, trigger: "test" } };
    assert.equal(causeHolds(old, onMainFacts({ question: old })), false);
    const oldGone = decide(onMainFacts({ question: old }));
    assert.ok(oldGone.type === "start-task" && oldGone.task.kind === "ci-fix", `a CI fix on the new default branch, not the old question (${JSON.stringify(oldGone)})`);
    assert.equal(oldGone.task.trigger.onMain, "eee5555");
    assert.equal(oldGone.task.trigger.failedBatch?.id, 8);
    // So it does when the PR's own CI is red only without failures of its own: optional checks, or the default branch's failures.
    const optionalOnly = { ...pr().ci, state: "red" as const, failing: [{ id: "check:sonar", check: "sonar" }], failingChecks: ["sonar"], noNewFailures: true as const };
    const fromDefault = { ...red, fromDefault: "ccc3333" };
    const onDefault = { ...red, onDefault: { sha: "ccc3333", checks: ["test"] } };
    for (const ci of [optionalOnly, fromDefault, onDefault]) assert.equal(causeHolds(old, onMainFacts({ ci, question: old })), false, JSON.stringify(ci));
    // Two failed tries of that CI fix ask, in their own question, which holds.
    const mainTries = { ...tries, "ci-fix:main": { head: "aaa1111", since: null, work: 2, infra: 0 } };
    const twiceMain = decide(onMainFacts({ tries: mainTries }));
    assert.ok(twiceMain.type === "ask" && twiceMain.ask.kind === "failed-twice" && twiceMain.ask.cause.kind === "failed-twice" && twiceMain.ask.cause.onMain === true);
    const qMain: Question = { ...q, id: 7, ...twiceMain.ask, options: twiceMain.ask.options ?? [] };
    assert.ok(causeHolds(qMain, onMainFacts({ tries: mainTries, question: qMain })));
    const heldMain = decide(onMainFacts({ tries: mainTries, question: qMain }));
    assert.ok(heldMain.type === "done" && heldMain.state === "asking");
    // It finds the failure is not the PR's on the new default branch: the ejection is set aside, though the CI fix on the car's
    // base failed twice.
    const mainFix = task("ci-fix", { id: 51, state: "running", trigger: { failedBatch: { id: 8, summary: null }, ciAt: "ddd4444", onMain: "eee5555" } });
    const mainEnded = applyIntent(onMainFacts().row, { item: onMainFacts().item, at: NOW, kind: "run-ended", taskId: 51, runId: 1 }, { facts: onMainFacts(), task: mainFix, end: notMine });
    assert.equal(mainEnded.release?.batch, 8);

    // The approver lost write access: a yes approves again as `review and merge` when that was what they sent.
    const lost = decide(pr({ row: approved({ fullReview: true }), review: { ...covered, fullCovered: true }, merge: { ...pr().merge, approverCanWrite: false } }));
    assert.ok(lost.type === "ask" && lost.ask.kind === "cannot");
    assert.deepEqual(lost.ask.recommendation, [{ word: "merge", fullReview: true }]);
  });

  test("an ejected head stays out of cars after its CI fix ended; once the default branch moved past the car's base, the facts name it for the next CI fix", async () => {
    const { connectDb } = await import("./helpers/raw-db.ts");
    const { loadFacts } = await import("../src/item/facts.ts");
    const { ensureItemRow, loadItemRow, writeItemRow } = await import("../src/data/item/index.ts");
    const { insertTask, moveTask } = await import("../src/data/task/index.ts");
    const { openBatch, recordEjections } = await import("../src/data/merge/index.ts");
    const db = await connectDb(":memory:");
    const H = "a".repeat(40), OLD = "9".repeat(40), BASE = "b".repeat(40), TIP = "d".repeat(40), MOVED = "e".repeat(40);
    await db.script(`INSERT INTO tracked_repos (name, pipeline) VALUES ('app', 1);
      INSERT INTO repos (name, owner, visibility, default_branch) VALUES ('app', 'acme', 'public', 'main');
      INSERT INTO items (repo, number, kind, state, head_oid, head_ref, head_repo, body) VALUES ('app', 5, 'pr', 'OPEN', '${H}', 'five', 'lee/app', '');`);
    const item = { repo: "app", number: 5 };
    await ensureItemRow(db, item, "pr", NOW);
    const r = (await loadItemRow(db, item))!;
    await writeItemRow(db, { ...r, state: "working", goal: "merge", approved: MIRA, started: MIRA }, r.version);
    const { id: car } = await openBatch(db, { repo: "app", baseSha: BASE, commitSha: TIP, parentId: null, taskId: null, members: [{ number: 5, head_oid: H }], at: NOW, build: null, runId: "1", prs: [5] });
    await recordEjections(db, [{ repo: "app", number: 5, head: H, car, at: NOW, source: "trace", reason: "its change breaks a test" }]);
    const mainAt = (sha: string, at: string) => db.script(`INSERT INTO main_ci (repo, head_sha, branch, state, failing, checks, committed_at, first_seen_at, state_changed_at, updated_at) VALUES ('app', '${sha}', 'main', 'green', '[]', '[]', '${at}', '${at}', '${at}', '${at}');`);
    const ejected = async () => { const f = await loadFacts(db, item, NOW); assert.ok(f?.kind === "pr"); return f.merge.ejected; };
    const fixEnded = async (head: string) => {
      const t = await insertTask(db, { item, kind: "ci-fix", scope: null, pushes: true, instruction: null, trigger: { failedBatch: { id: car, summary: null }, ciAt: TIP }, requestedBy: null, headAtStart: head }, NOW);
      await moveTask(db, t.id, ["queued"], { state: "done", at: NOW, outcome: "failed", result: { summary: "no luck" } });
    };

    // The default branch is still at the car's base: no CI fix ended, then one did; the ejection holds and names no new base.
    await mainAt(BASE, "2026-11-29T08:00:00.000Z");
    assert.equal((await ejected())?.onMain, null);
    await fixEnded(H);
    assert.equal((await ejected())?.onMain, null, "the default branch has not moved");
    // The default branch moves on: the ejection still holds, and the next CI fix is to run on the moved branch.
    await mainAt(MOVED, "2026-11-29T09:00:00.000Z");
    const held = await ejected();
    assert.equal(held?.car, car, "the ejected head joins no car again");
    assert.equal(held?.onMain, MOVED);

    // A CI fix that ended at an older head does not count for this one.
    await db.script(`DELETE FROM tasks;`);
    assert.equal((await ejected())?.onMain, null);
    await fixEnded(OLD);
    assert.equal((await ejected())?.onMain, null, "a CI fix at another head");
  });

  test("a head ejected again after its CI fix on the moved default branch set the first ejection aside is held again, in the facts and the merge guard", async () => {
    const { connectDb } = await import("./helpers/raw-db.ts");
    const { loadFacts } = await import("../src/item/facts.ts");
    const { ensureItemRow, loadItemRow, writeItemRow } = await import("../src/data/item/index.ts");
    const { openBatch, recordEjections } = await import("../src/data/merge/index.ts");
    const { endRun, insertRun, insertTask, moveTask } = await import("../src/data/task/index.ts");
    const { reduceItem } = await import("../src/item/reduce.ts");
    const { saveSettings, SETTINGS } = await import("../src/data/control/index.ts");
    const { guardQueuedMerge } = await import("../src/github/guard.ts");
    const db = await connectDb(":memory:");
    const H = "a".repeat(40), BASE = "b".repeat(40), TIP = "d".repeat(40), TIP2 = "f".repeat(40), MOVED = "e".repeat(40);
    const T2 = "2026-11-29T11:00:00.000Z", T3 = "2026-11-29T12:00:00.000Z";
    await db.script(`INSERT INTO tracked_repos (name, pipeline) VALUES ('app', 1);
      INSERT INTO repos (name, owner, visibility, default_branch) VALUES ('app', 'acme', 'public', 'main');
      INSERT INTO items (repo, number, kind, state, head_oid, head_ref, head_repo, body) VALUES ('app', 5, 'pr', 'OPEN', '${H}', 'five', 'lee/app', '');`);
    await saveSettings(db, [{ key: SETTINGS.coreV2.name, value: "1" }], "test");
    const item = { repo: "app", number: 5 };
    await ensureItemRow(db, item, "pr", NOW);
    const r = (await loadItemRow(db, item))!;
    await writeItemRow(db, { ...r, state: "working", goal: "merge", approved: MIRA, started: MIRA }, r.version);
    const members = [{ number: 5, head_oid: H }];
    const { id: car7 } = await openBatch(db, { repo: "app", baseSha: BASE, commitSha: TIP, parentId: null, taskId: null, members, at: NOW, build: null, runId: "1", prs: [5] });
    await recordEjections(db, [{ repo: "app", number: 5, head: H, car: car7, at: NOW, source: "trace", reason: "its change breaks a test" }]);
    const facts = async () => { const f = await loadFacts(db, item, T3); assert.ok(f?.kind === "pr"); return f; };
    const ejected = async () => (await facts()).merge.ejected;
    const live = async () => ({ state: "OPEN" as const, head: H, draft: false, mergeable: "MERGEABLE" });
    // The guard reads the ejection only of a queued head, so the head is put in the queue before each ask.
    const refused = async () => {
      const cur = (await loadItemRow(db, item))!;
      await writeItemRow(db, { ...cur, state: "working", mergeQueued: { head: H, at: NOW } }, cur.version);
      const g = await guardQueuedMerge(db, item, H, live);
      return "refused" in g ? g.refused : null;
    };
    const ciFix = (onMain?: string) => insertTask(db, { item, kind: "ci-fix", scope: null, pushes: true, instruction: null, trigger: { failedBatch: { id: car7, summary: null }, ciAt: TIP, ...(onMain ? { onMain } : {}) }, requestedBy: null, headAtStart: H }, NOW);
    assert.equal((await ejected())?.car, car7);
    assert.match((await refused()) ?? "", /ejected from a merge car/);

    // Both tries of the CI fix on the car's base failed. The one on the moved default branch (`ci-fix:main`) ends nothing-to-do,
    // and the core's step on that end sets the ejection aside at the step's time.
    const onBase = await ciFix();
    await moveTask(db, onBase.id, ["queued"], { state: "done", at: NOW, outcome: "failed", result: { summary: "no luck" }, tries: 2 });
    const onMain = await ciFix(MOVED);
    await moveTask(db, onMain.id, ["queued"], { state: "running", at: NOW });
    const run = await insertRun(db, { taskId: onMain.id, try: 1, runner: { login: "mira", helper: null }, callId: null, workspaceId: null, claimedAt: NOW });
    await endRun(db, run.id, { end: "outcome", outcome: "nothing-to-do", result: { summary: "flaky", notThePrs: true } }, { at: T2 });
    await reduceItem(db, { item, at: T2, kind: "run-ended", taskId: onMain.id, runId: run.id }, { prefetchSensitive: async () => {}, prefetchReads: async () => new Map() });
    assert.equal(await ejected(), null, "the set-aside clears the ejection");
    assert.equal(await refused(), null, "the guard lets the set-aside head through");

    // The head goes into a new car and is ejected again from it: the earlier set-aside does not cover the new ejection.
    const { id: car9 } = await openBatch(db, { repo: "app", baseSha: BASE, commitSha: TIP2, parentId: null, taskId: null, members, at: T2, build: null, runId: "2", prs: [5] });
    await recordEjections(db, [{ repo: "app", number: 5, head: H, car: car9, at: T3, source: "trace", reason: "its change breaks a test again" }]);
    assert.equal((await ejected())?.car, car9, "the new ejection holds the head");
    assert.match((await refused()) ?? "", /ejected from a merge car/);
    // The failed tries on the car's base count at the head, whatever the car: the new ejection gets no further CI fix but a question.
    const { merge, tries } = await facts();
    const held = decide(pr({ row: approved(), review: { ...pr().review, finalCovered: true }, merge: { ...pr().merge, ejected: merge.ejected }, tries }));
    assert.ok(held.type === "ask" && held.ask.cause.kind === "failed-twice", JSON.stringify(held));
    assert.equal(held.ask.cause.batch, car9);
  });

  test("a CI fix that finds the failure not the PR's is no failed try: the branch takes the default branch, the failed jobs rerun, and only then a person is asked", async () => {
    // Counting: two not-ours ends at one head are no work tries (triesAt), and the update next() started is recorded per main head.
    const { connectDb } = await import("./helpers/raw-db.ts");
    const { insertTask, moveTask, triesAt } = await import("../src/data/task/index.ts");
    const db = await connectDb(":memory:");
    const item = { repo: REPO, number: 7 };
    const trigger = { failingChecks: ["test"], failingTests: ["suite::slow"] };
    const ended: number[] = [];
    for (const min of [1, 2]) {
      const t = await insertTask(db, { item, kind: "ci-fix", scope: null, pushes: true, instruction: null, trigger, requestedBy: null, headAtStart: "aaa1111" }, NOW);
      await moveTask(db, t.id, ["queued"], { state: "done", at: `2026-11-29T10:0${min}:00.000Z`, outcome: "nothing-to-do", result: { summary: "flaky", notThePrs: true } });
      ended.push(t.id);
    }
    await insertTask(db, { item, kind: "update", scope: null, pushes: true, instruction: null, trigger: { notOurs: { main: "fff0000" } }, requestedBy: null, headAtStart: "aaa1111" }, NOW);
    const counted = await triesAt(db, item, "aaa1111", null);
    assert.equal(counted["ci-fix"]?.work, 0, "not-ours ends are no failed tries");
    assert.deepEqual(counted["ci-fix"]?.notOurs?.map((e) => e.taskId), ended);
    assert.deepEqual(counted.update?.updatedFor, ["fff0000"]);

    // Planning: an approved PR, red with new failures, at a head behind the default branch.
    const covered = { ...pr().review, finalCovered: true };
    const red = { ...pr().ci, state: "red" as const, failing: [{ id: "suite::slow", check: "test" }], failingChecks: ["test"], failingRunIds: ["r1"], noNewFailures: false as const };
    const github = { ...pr().github, defaultHead: "fff0000" };
    const end = (taskId: number) => ({ taskId, tests: ["suite::slow"] });
    const at = (o: { ends: number[]; updatedFor?: string[]; rerunAfter?: number[]; batch?: boolean; main?: string }) => pr({
      row: approved(), review: covered, github: { ...github, defaultHead: o.main ?? "fff0000" },
      ci: { ...red, rerunsAtHead: o.rerunAfter?.length ?? 0, ...(o.rerunAfter ? { rerunAfter: o.rerunAfter } : {}) },
      tries: { "ci-fix": { head: "aaa1111", since: null, work: 0, infra: 0, notOurs: o.ends.map(end) }, ...(o.updatedFor ? { update: { head: "aaa1111", since: null, work: 0, infra: 0, updatedFor: o.updatedFor } } : {}) },
      ...(o.batch ? { merge: { ...pr().merge, batch: { id: 4, ref: "autocraft/car-4" } } } : {}),
    });
    const first = decide(pr({ row: approved(), review: covered, github, ci: red }));
    assert.ok(first.type === "start-task" && first.task.kind === "ci-fix");

    // 1. After the first not-ours end: an update for the current default-branch head, never a question; the approval stays.
    const update = decide(at({ ends: [50] }));
    assert.ok(update.type === "start-task" && update.task.kind === "update", JSON.stringify(update));
    assert.deepEqual(update.task.trigger.notOurs, { main: "fff0000" });
    // A PR in a merge car is not updated.
    const inCar = decide(at({ ends: [50], batch: true }));
    assert.ok(!(inCar.type === "start-task" && inCar.task.kind === "update"));

    // 2. The branch holds the default branch (the update ended with nothing to do): the failed jobs rerun once.
    const rerun = decide(at({ ends: [50], updatedFor: ["fff0000"] }));
    assert.ok(rerun.type === "wait" && rerun.wait.kind === "ci" && rerun.effects.some((e) => e.kind === "rerun-failed" && e.afterTask === 50), JSON.stringify(rerun));
    // Still red after the rerun: the CI fix runs again.
    const again = decide(at({ ends: [50], updatedFor: ["fff0000"], rerunAfter: [50] }));
    assert.ok(again.type === "start-task" && again.task.kind === "ci-fix", JSON.stringify(again));

    // 3. That CI fix too finds the same tests not the PR's: a person is asked, naming the tests.
    const asked = decide(at({ ends: [50, 51], updatedFor: ["fff0000"], rerunAfter: [50] }));
    assert.ok(asked.type === "ask" && asked.ask.kind === "failed-twice", JSON.stringify(asked));
    assert.match(asked.ask.text, /suite::slow/);
    assert.match(asked.ask.text, /not the PR's/);
    const q: Question = { id: 9, item: { repo: REPO, number: 7 }, ...asked.ask, options: asked.ask.options ?? [], taskId: null, askedAt: NOW, inbox: ["mira"], state: "open" };
    assert.ok(causeHolds(q, at({ ends: [50, 51], updatedFor: ["fff0000"], rerunAfter: [50] })));
    // The default branch moves on while the same checks fail: the question stays open and no update starts (#102 used to update
    // here, which withdrew the question and started the loop again). Rebuilt, it is the same question: its text names no
    // default-branch head.
    const moved = at({ ends: [50, 51], updatedFor: ["fff0000"], rerunAfter: [50], main: "eee9999" });
    assert.ok(causeHolds(q, moved));
    const next2 = decide({ ...moved, question: q });
    assert.ok(next2.type === "done" && next2.state === "asking", JSON.stringify(next2));
    const rebuilt = decide(moved);
    assert.ok(rebuilt.type === "ask" && sameQuestion(q, rebuilt.ask), JSON.stringify(rebuilt));
    // A rerun makes CI pending at the head: the question stays. Green CI ends it.
    assert.ok(causeHolds(q, { ...moved, ci: { ...moved.ci, state: "pending" } }));
    assert.ok(!causeHolds(q, { ...moved, ci: { ...pr().ci } }));
  });

  const redWithTests = () => ({
    ...pr().ci,
    state: "red" as const,
    failing: [{ id: "check:AutoCraft CI", check: "AutoCraft CI" }],
    tests: [{ id: "suite::alpha", check: "AutoCraft CI" }],
    failingChecks: ["AutoCraft CI"],
    failingRunIds: ["autocraft-ci"],
    noNewFailures: false as const,
  });

  test("ci-fix trigger carries log-parsed test ids from ci.tests instead of check names", () => {
    const n = decide(pr({ row: approved(), review: { ...pr().review, finalCovered: true }, github: { ...pr().github, defaultHead: "fff0000" }, ci: redWithTests() }));
    assert.ok(n.type === "start-task" && n.task.kind === "ci-fix", JSON.stringify(n));
    assert.deepEqual(n.task.trigger.failingTests, ["suite::alpha"]);
  });

  test("ci-fix trigger excludes an unrun AutoCraft CI check when populated from ci.tests", () => {
    const n = decide(pr({
      row: approved(), review: { ...pr().review, finalCovered: true }, github: { ...pr().github, defaultHead: "fff0000" },
      ci: {
        ...redWithTests(),
        failing: [{ id: "check:AutoCraft CI", check: "AutoCraft CI" }, { id: "check:unit", check: "unit" }],
        tests: [{ id: "suite::alpha", check: "AutoCraft CI" }, { id: "unit::boom", check: "unit" }],
        failingChecks: ["AutoCraft CI", "unit"],
        ownCiUnrun: { reason: "build cancelled", at: NOW, tries: 1, layer: "pod" as const, layerHealthy: true },
      },
    }));
    assert.ok(n.type === "start-task" && n.task.kind === "ci-fix", JSON.stringify(n));
    assert.deepEqual(n.task.trigger.failingTests, ["unit::boom"]);
  });

  test("not-the-PR's CI fixes with only check-name entries wait for a third end and name the failing checks", () => {
    const at = (ends: { taskId: number; tests: string[] }[], rerunAfter: number[] = []) => pr({
      row: approved(), review: { ...pr().review, finalCovered: true }, github: { ...pr().github, defaultHead: "fff0000" },
      ci: { ...redWithTests(), rerunsAtHead: rerunAfter.length, ...(rerunAfter.length ? { rerunAfter } : {}) },
      tries: {
        "ci-fix": { head: "aaa1111", since: null, work: 0, infra: 0, notOurs: ends },
        update: { head: "aaa1111", since: null, work: 0, infra: 0, updatedFor: ["fff0000"] },
      },
    });
    const two = [{ taskId: 60, tests: ["check:AutoCraft CI"] }, { taskId: 61, tests: ["check:AutoCraft CI"] }];
    const rerun = decide(at(two, [60]));
    assert.ok(rerun.type === "wait" && rerun.effects.some((e) => e.kind === "rerun-failed" && e.afterTask === 61), JSON.stringify(rerun));
    const third = decide(at(two, [60, 61]));
    assert.ok(third.type === "start-task" && third.task.kind === "ci-fix", JSON.stringify(third));
    const asked = decide(at([...two, { taskId: 62, tests: ["check:AutoCraft CI"] }], [60, 61]));
    assert.ok(asked.type === "ask" && asked.ask.kind === "failed-twice", JSON.stringify(asked));
    assert.match(asked.ask.text, /the failing checks \(AutoCraft CI\)/);
  });

  test("a CI fix end counts as not the PR's only with evidence, and carries across AutoCraft's own update", async () => {
    const { connectDb } = await import("./helpers/raw-db.ts");
    const { insertTask, moveTask, triesAt } = await import("../src/data/task/index.ts");
    const H0 = "a".repeat(40), H1 = "b".repeat(40), H2 = "c".repeat(40);
    const item = { repo: REPO, number: 7 };
    const trigger = { failingChecks: ["Workers Builds"], failingTests: ["check:Workers Builds"] };
    const ciFix = async (db: Awaited<ReturnType<typeof connectDb>>, head: string, result: TaskResult, at = "2026-11-29T10:01:00.000Z") => {
      const t = await insertTask(db, { item, kind: "ci-fix", scope: null, pushes: true, instruction: null, trigger, requestedBy: null, headAtStart: head }, at);
      await moveTask(db, t.id, ["queued"], { state: "done", at, outcome: "nothing-to-do", result });
      return t.id;
    };
    const update = async (db: Awaited<ReturnType<typeof connectDb>>, from: string, to: string, o: { by?: typeof MIRA; main?: string } = {}) => {
      const t = await insertTask(db, { item, kind: "update", scope: null, pushes: true, instruction: null, trigger: o.by ? {} : { notOurs: { main: o.main ?? "fff0000" } }, requestedBy: o.by ?? null, headAtStart: from }, "2026-11-29T10:02:00.000Z");
      await moveTask(db, t.id, ["queued"], { state: "done", at: "2026-11-29T10:03:00.000Z", outcome: "pushed", result: { summary: "merged" }, pushedHead: to });
    };
    const noLog = { checks: ["Workers Builds"] };

    // No readable log and the default branch does not fail the check: not the PR's in the report, yet no evidence, so it is the
    // PR's own undiagnosed failure (a failed try). With the default branch failing it too, it counts as not the PR's.
    let db = await connectDb(":memory:");
    const undiagnosed = await ciFix(db, H0, { summary: "not mine", notThePrs: true, noLog });
    let t = await triesAt(db, item, H0, null);
    assert.equal(t["ci-fix"]?.notOurs, undefined);
    assert.equal(t["ci-fix"]?.undiagnosed?.taskId, undiagnosed);
    assert.deepEqual(t["ci-fix"]?.undiagnosed?.checks, ["Workers Builds"]);
    assert.ok((t["ci-fix"]?.work ?? 0) > 0);
    db = await connectDb(":memory:");
    await ciFix(db, H0, { summary: "main fails it too", notThePrs: true, noLog: { ...noLog, onDefault: true } });
    t = await triesAt(db, item, H0, null);
    assert.equal(t["ci-fix"]?.notOurs?.length, 1);
    assert.equal(t["ci-fix"]?.undiagnosed, undefined);
    // A plain nothing-to-do (no notThePrs) is a failed try.
    db = await connectDb(":memory:");
    await ciFix(db, H0, { summary: "nothing to change" });
    t = await triesAt(db, item, H0, null);
    assert.equal(t["ci-fix"]?.notOurs, undefined);
    assert.ok((t["ci-fix"]?.work ?? 0) > 0);

    // An end at H0 and AutoCraft's update H0 -> H1: at H1 the end counts, tagged with H0, with the update's default-branch head.
    db = await connectDb(":memory:");
    const first = await ciFix(db, H0, { summary: "flaky", notThePrs: true });
    await update(db, H0, H1);
    t = await triesAt(db, item, H1, null);
    assert.deepEqual(t["ci-fix"]?.notOurs, [{ taskId: first, tests: ["check:Workers Builds"], head: H0 }]);
    assert.deepEqual(t.update?.updatedFor, ["fff0000"]);
    assert.deepEqual(t.update?.ownFrom, [H0]);
    // Not past an answer (the tries window starts after the end) ...
    t = await triesAt(db, item, H1, "2026-11-29T11:00:00.000Z");
    assert.equal(t["ci-fix"]?.notOurs, undefined);
    // ... nor past an update a person asked for.
    await update(db, H1, H2, { by: MIRA });
    t = await triesAt(db, item, H2, null);
    assert.equal(t["ci-fix"]?.notOurs, undefined);
    assert.equal(t.update?.ownFrom, undefined);

    // An undiagnosed end at H0 is still the newest CI fix end at H1 after AutoCraft's update; after an answer it is marked so.
    db = await connectDb(":memory:");
    const end = await ciFix(db, H0, { summary: "no log", noLog });
    await update(db, H0, H1);
    assert.equal((await triesAt(db, item, H1, null))["ci-fix"]?.undiagnosed?.taskId, end);
    assert.equal((await triesAt(db, item, H1, null))["ci-fix"]?.undiagnosed?.answered, undefined);
    assert.equal((await triesAt(db, item, H1, "2026-11-29T11:00:00.000Z"))["ci-fix"]?.undiagnosed?.answered, true);
  });

  test("a not-the-PR's question of a PR in a merge batch is the same question after the default branch moves (#947)", () => {
    const red = { ...pr().ci, state: "red" as const, failing: [{ id: "suite::slow", check: "test" }], failingChecks: ["test"], failingRunIds: ["r1"], noNewFailures: false as const };
    const facts = (main: string, question: Question | null = null) => pr({
      row: approved(), review: { ...pr().review, finalCovered: true }, github: { ...pr().github, defaultHead: main }, question,
      merge: { ...pr().merge, batch: { id: 4, ref: "autocraft/car-4" } }, ci: red,
      tries: { "ci-fix": { head: "aaa1111", since: null, work: 0, infra: 0, notOurs: [{ taskId: 50, tests: ["suite::slow"] }, { taskId: 51, tests: ["suite::slow"] }] } },
    });
    const asked = decide(facts("fff0000"));
    assert.ok(asked.type === "ask" && asked.ask.kind === "failed-twice", JSON.stringify(asked));
    const q: Question = JSON.parse(JSON.stringify({ id: 9, item: { repo: REPO, number: 7 }, ...asked.ask, options: asked.ask.options ?? [], taskId: null, askedAt: NOW, inbox: ["mira"], state: "open" }));
    const again = decide(facts("eee9999"));
    assert.ok(again.type === "ask" && sameQuestion(q, again.ask), JSON.stringify(again));
    assert.ok(causeHolds(q, facts("eee9999", q)));
  });

  test("a red check that passes on the default branch with no readable log asks once and starts no update or CI fix", () => {
    const red = { ...pr().ci, state: "red" as const, failing: [{ id: "check:Workers Builds", check: "Workers Builds" }], failingChecks: ["Workers Builds"], failingRunIds: [] as string[], noNewFailures: false as const };
    const at = (o: { ci?: Partial<PrFacts["ci"]>; main?: string; head?: string; ownFrom?: string[]; answered?: boolean; rerunAfter?: number[]; question?: Question | null } = {}) => pr({
      row: approved(), review: { ...pr().review, finalCovered: true }, question: o.question ?? null,
      github: { ...pr().github, head: o.head ?? "aaa1111", defaultHead: o.main ?? "fff0000" },
      ci: { ...red, head: o.head ?? "aaa1111", ...(o.rerunAfter ? { rerunAfter: o.rerunAfter } : {}), ...o.ci },
      tries: {
        "ci-fix": { head: o.head ?? "aaa1111", since: null, work: 1, infra: 0, nothingToDo: true, lastTaskId: 50, undiagnosed: { taskId: 50, checks: ["Workers Builds"], ...(o.answered && { answered: true as const }) } },
        ...(o.ownFrom ? { update: { head: o.head ?? "aaa1111", since: null, work: 0, infra: 0, ownFrom: o.ownFrom } } : {}),
      },
    });
    const asked = decide(at());
    assert.ok(asked.type === "ask" && asked.ask.kind === "cannot" && asked.ask.cause.kind === "cannot" && asked.ask.cause.rule === "ci-undiagnosed", JSON.stringify(asked));
    assert.match(asked.ask.text, /Workers Builds/);
    // The check cannot be rerun from here: Hold is the only option.
    assert.deepEqual(asked.ask.options?.map((o) => o.label), ["Hold"]);
    const q: Question = JSON.parse(JSON.stringify({ id: 9, item: { repo: REPO, number: 7 }, ...asked.ask, options: asked.ask.options ?? [], taskId: null, askedAt: NOW, inbox: ["mira"], state: "open" }));
    // Open: a default-branch move, AutoCraft's own update (CI pending, then red with the same check) keep the same question.
    const kept = [at({ main: "eee9999" }), at({ head: "bbb2222", ownFrom: ["aaa1111"], ci: { state: "pending" } }), at({ head: "bbb2222", ownFrom: ["aaa1111"] }), at({ ci: { running: 1, total: 4 } })];
    for (const f of kept) {
      assert.ok(causeHolds(q, { ...f, question: q }), JSON.stringify(f.ci));
      const n = decide({ ...f, question: q });
      assert.ok(n.type === "done" && n.state === "asking", JSON.stringify(n));
      // Where CI has settled red, the question next() would ask again is the open one.
      if (f.ci.state !== "red" || f.ci.running > 0) continue;
      const rebuilt = decide(f);
      assert.ok(rebuilt.type === "ask" && sameQuestion(q, rebuilt.ask), JSON.stringify(rebuilt));
    }
    // Green, another failing set, the default branch failing it too, or someone else's push end it.
    for (const f of [at({ ci: { ...pr().ci } }), at({ ci: { failing: [{ id: "lint", check: "lint" }], failingChecks: ["lint"] } }), at({ ci: { onDefault: { sha: "fff0000", checks: ["Workers Builds"] } } })]) {
      assert.ok(!causeHolds(q, { ...f, question: q }), JSON.stringify(f.ci));
    }
    assert.ok(!causeHolds(q, { ...at({ head: "ccc3333" }), review: { ...pr().review, headAccepted: false } }));
    // A check whose name holds ", " (a matrix job) and AutoCraft CI that ended without a verdict beside it are the same question.
    for (const checks of [["test (ubuntu-latest, 20)"], ["Workers Builds", CI_CHECK_NAME]]) {
      const f = at({ ci: { failing: checks.map((c) => ({ id: `check:${c}`, check: c })), failingChecks: checks, ...(checks.length > 1 && { ownCiUnrun: { reason: "no verdict", at: NOW, tries: 1, layer: "pod" as const, layerHealthy: true } }) } });
      const shown = decide({ ...f, tries: { ...f.tries, "ci-fix": { ...f.tries["ci-fix"]!, undiagnosed: { taskId: 50, checks: checks.filter((c) => c !== CI_CHECK_NAME) } } } });
      assert.ok(shown.type === "ask" && shown.ask.cause.kind === "cannot", JSON.stringify(shown));
      const held: Question = JSON.parse(JSON.stringify({ id: 9, item: { repo: REPO, number: 7 }, ...shown.ask, options: shown.ask.options ?? [], taskId: null, askedAt: NOW, inbox: ["mira"], state: "open" }));
      assert.ok(causeHolds(held, { ...f, question: held }), checks.join(" | "));
    }
    // A different failing set is no longer the undiagnosed one: the CI fix runs.
    const other = decide(at({ ci: { failing: [{ id: "lint", check: "lint" }], failingChecks: ["lint"] } }));
    assert.ok(other.type === "start-task" && other.task.kind === "ci-fix", JSON.stringify(other));
    // A check that can be rerun gets the rerun option.
    const rerunnable = decide(at({ ci: { failingRunIds: ["r1"] } }));
    assert.ok(rerunnable.type === "ask" && rerunnable.ask.options?.[0]?.label === "Rerun the failing checks" && rerunnable.ask.options[0].commands[0]?.word === "yes", JSON.stringify(rerunnable));
    // Answered: the failed jobs rerun once, then the CI fix runs again.
    const rerun = decide(at({ answered: true, ci: { failingRunIds: ["r1"] } }));
    assert.ok(rerun.type === "wait" && rerun.effects.some((e) => e.kind === "rerun-failed" && e.afterTask === 50), JSON.stringify(rerun));
    const fix = decide(at({ answered: true, ci: { failingRunIds: ["r1"] }, rerunAfter: [50] }));
    assert.ok(fix.type === "start-task" && fix.task.kind === "ci-fix", JSON.stringify(fix));
  });

  test("a second not-the-PR's CI fix end on the same checks, across AutoCraft's own update, asks instead of another CI fix", () => {
    const red = { ...pr().ci, head: "bbb2222", state: "red" as const, failing: [{ id: "suite::slow", check: "test" }], failingChecks: ["test"], failingRunIds: ["r1"], noNewFailures: false as const };
    // The first end was at aaa1111; AutoCraft's update for fff0000 made bbb2222.
    const at = (ends: { taskId: number; tests: string[]; head?: string }[], main = "fff0000", question: Question | null = null) => pr({
      row: approved({ acceptedHead: "bbb2222" }), review: { ...pr().review, finalCovered: true }, question,
      github: { ...pr().github, head: "bbb2222", defaultHead: main }, ci: red,
      tries: {
        "ci-fix": { head: "bbb2222", since: null, work: 0, infra: 0, notOurs: ends },
        update: { head: "bbb2222", since: null, work: 0, infra: 0, updatedFor: ["fff0000"], ownFrom: ["aaa1111"] },
      },
    });
    // Only the end at the earlier head: that update's CI ran the checks again, so neither another update (even after a
    // default-branch move) nor a rerun follows; the CI fix runs at the new head.
    for (const main of ["fff0000", "eee9999"]) {
      const n = decide(at([{ taskId: 50, tests: ["suite::slow"], head: "aaa1111" }], main));
      assert.ok(n.type === "start-task" && n.task.kind === "ci-fix", JSON.stringify(n));
    }
    // It found the same: a person is asked.
    const asked = decide(at([{ taskId: 50, tests: ["suite::slow"], head: "aaa1111" }, { taskId: 51, tests: ["suite::slow"] }]));
    assert.ok(asked.type === "ask" && asked.ask.kind === "failed-twice", JSON.stringify(asked));
    // A failed-twice question asked at the earlier head holds at the head AutoCraft's update made while the same checks fail.
    const q: Question = { id: 9, item: { repo: REPO, number: 7 }, kind: "failed-twice", text: "x", recommendation: [], options: [], taskId: null, askedAt: NOW, inbox: ["mira"], state: "open",
      cause: { kind: "failed-twice", head: "aaa1111", task: "ci-fix", taskId: 50, trigger: "test" } };
    assert.ok(causeHolds(q, at([], "eee9999", q)));
    const n = decide(at([], "eee9999", q));
    assert.ok(n.type === "done" && n.state === "asking", JSON.stringify(n));
    // At a head someone else pushed it does not.
    const away = at([], "eee9999", q);
    assert.ok(!causeHolds(q, { ...away, tries: { ...away.tries, update: { ...away.tries.update!, ownFrom: [] } } }));
    // New code that released AutoCraft's own faults after it was asked withdraws it, as it did before this rule.
    assert.ok(!causeHolds(q, { ...at([], "eee9999", q), released: "2026-12-06T00:00:00.000Z" }));
    // The default branch failing the same checks ends a not-the-PR's question too: the default-branch wait comes first.
    const twice = at([{ taskId: 50, tests: ["suite::slow"], head: "aaa1111" }, { taskId: 51, tests: ["suite::slow"] }]);
    const notOursQ: Question = { ...q, cause: { kind: "failed-twice", head: "bbb2222", task: "ci-fix", taskId: 51, trigger: "test" } };
    assert.ok(causeHolds(notOursQ, { ...twice, question: notOursQ }));
    assert.ok(!causeHolds(notOursQ, { ...twice, question: notOursQ, ci: { ...twice.ci, onDefault: { sha: "fff0000", checks: ["test"] } } }));
  });

  test("an unclean merge of the default branch counts as a conflict only while the default branch stays at that head", () => {
    // An update found main at fff0000 not merging cleanly while GitHub calls the PR mergeable, and two conflict fixes failed.
    const facts = (defaultHead: string, question: Question | null = null) => pr({
      row: approved(), review: { ...pr().review, finalCovered: true }, github: { ...pr().github, defaultHead }, question,
      tries: {
        update: { head: "aaa1111", since: null, work: 0, infra: 0, unclean: { taskId: 60, base: "fff0000" } },
        conflict: { head: "aaa1111", since: null, work: 2, infra: 0, lastTaskId: 62 },
      },
    });
    const asked = decide(facts("fff0000"));
    assert.ok(asked.type === "ask" && asked.ask.cause.kind === "failed-twice" && asked.ask.cause.task === "conflict", JSON.stringify(asked));
    const q: Question = { id: 9, item: { repo: REPO, number: 7 }, ...asked.ask, options: asked.ask.options ?? [], taskId: 62, askedAt: NOW, inbox: ["mira"], state: "open" };
    assert.ok(causeHolds(q, facts("fff0000", q)), "the question holds while main is where the merge failed");
    // Main moved on and GitHub calls the PR mergeable: the question is gone and the PR goes on to its merge.
    assert.ok(!causeHolds(q, facts("eee9999", q)));
    const moved = decide(facts("eee9999", q));
    assert.ok(moved.type !== "ask" && !(moved.type === "start-task" && moved.task.kind === "conflict"), JSON.stringify(moved));
  });

  test("an update whose clean merge the lint checks refused starts a conflict with the lint problems while the default branch stays at that head", () => {
    const problem = "test/mcp-command-busy.test.ts:13: TS2741: Property 'commandItems' is missing";
    const facts = (defaultHead: string, conflictWork = 0) => pr({
      row: approved(), review: { ...pr().review, finalCovered: true }, github: { ...pr().github, defaultHead },
      tries: {
        update: { head: "aaa1111", since: null, work: 0, infra: 0, unclean: { taskId: 60, base: "fff0000", problems: [problem] } },
        ...(conflictWork ? { conflict: { head: "aaa1111", since: null, work: conflictWork, infra: 0, lastTaskId: 62 } } : {}),
      },
    });
    const n = decide(facts("fff0000"));
    assert.ok(n.type === "start-task" && n.task.kind === "conflict", JSON.stringify(n));
    assert.deepEqual(n.task.trigger.lintRefused, { base: "fff0000", problems: [problem] }, "the conflict task gets the lint problems");
    assert.equal(n.task.instruction, null, "never as a person's instruction");
    const moved = decide(facts("eee9999"));
    assert.ok(!(moved.type === "start-task" && moved.task.kind === "conflict"), JSON.stringify(moved));
    // GitHub calls the PR conflicting: git no longer merges it cleanly, so the conflict is one of files, not the old lint refusal.
    const conflicting = facts("eee9999");
    const textual = decide({ ...conflicting, merge: { ...conflicting.merge, mergeable: "conflicting" } });
    assert.ok(textual.type === "start-task" && textual.task.kind === "conflict" && !textual.task.trigger.lintRefused && !/lint/.test(textual.why), JSON.stringify(textual));
    const twice = decide(facts("fff0000", 2));
    assert.ok(twice.type === "ask" && twice.ask.cause.kind === "failed-twice" && twice.ask.cause.task === "conflict", JSON.stringify(twice));
  });

  test("an unclean update a not-ours CI fix started counts as a conflict while the stored default head lags the one it fetched", () => {
    // next() updated the branch for main at m1 after a CI fix found the failure not the PR's; the update fetched main at m2 and
    // could not merge it cleanly, while GitHub does not call the PR conflicting and the poll still stores m1.
    const red = { ...pr().ci, state: "red" as const, failing: [{ id: "suite::slow", check: "test" }], failingChecks: ["test"], failingRunIds: ["r1"], noNewFailures: false as const };
    const facts = (defaultHead: string) => pr({
      row: approved(), review: { ...pr().review, finalCovered: true }, github: { ...pr().github, defaultHead }, ci: red,
      tries: {
        "ci-fix": { head: "aaa1111", since: null, work: 0, infra: 0, notOurs: [{ taskId: 50, tests: ["suite::slow"] }] },
        update: { head: "aaa1111", since: null, work: 0, infra: 0, updatedFor: ["m1"], unclean: { taskId: 60, base: "m2", from: "m1" } },
      },
    });
    const conflict = (n: Next) => n.type === "start-task" && n.task.kind === "conflict";
    const rerun = (n: Next) => n.type === "wait" && n.effects.some((e) => e.kind === "rerun-failed");
    for (const head of ["m1", "m2"]) {
      const n = decide(facts(head));
      assert.ok(conflict(n) && !rerun(n), `${head}: ${JSON.stringify(n)}`);
    }
    // The stored head moved past both: the unclean end no longer counts.
    const moved = decide(facts("m3"));
    assert.ok(!conflict(moved), JSON.stringify(moved));
  });

  test("the failed-twice question on the update a not-ours CI fix asked for is asked unchanged while it holds, and ends once next() moves on", () => {
    // A CI fix found the failure not the PR's; both updates to the default branch failed (the second could not merge it
    // cleanly) while GitHub does not call the PR conflicting. next() asks failed-twice on every pass, so the ask must stay the
    // same question (the reducer keeps the open one, reduce.ts sameQuestion); once next() goes elsewhere it is withdrawn.
    const red = { ...pr().ci, state: "red" as const, failing: [{ id: "suite::slow", check: "test" }], failingChecks: ["test"], failingRunIds: ["r1"], noNewFailures: false as const };
    const facts = (over: Partial<PrFacts> = {}) => pr({
      row: approved(), review: { ...pr().review, finalCovered: true }, github: { ...pr().github, defaultHead: "fff0000" }, ci: red,
      tries: {
        "ci-fix": { head: "aaa1111", since: null, work: 0, infra: 0, notOurs: [{ taskId: 50, tests: ["suite::slow"] }] },
        update: { head: "aaa1111", since: null, work: 2, infra: 0, lastTaskId: 61, updatedFor: [] },
      },
      ...over,
    });
    const asked = decide(facts());
    assert.ok(asked.type === "ask" && asked.ask.cause.kind === "failed-twice" && asked.ask.cause.task === "update", JSON.stringify(asked));
    const q: Question = JSON.parse(JSON.stringify({ id: 9, item: { repo: REPO, number: 7 }, ...asked.ask, options: asked.ask.options ?? [], taskId: 61, askedAt: NOW, inbox: ["mira"], state: "open" }));
    const again = decide(facts({ question: q }));
    assert.ok(again.type === "ask" && sameQuestion(q, again.ask), JSON.stringify(again));
    // CI stays red, but next() no longer wants the update: the default branch's own failures, fixed there since or still red there,
    // or no new failures at all.
    for (const ci of [{ ...red, fromDefault: "eee9999" }, { ...red, noNewFailures: true as const }, { ...red, onDefault: { sha: "fff0000", checks: ["test"] } }]) {
      const moved = decide(facts({ question: q, ci }));
      assert.notEqual(moved.type, "ask", JSON.stringify(moved));
    }
  });

  test("a PR that depends on another PR, through the stored links: waits, is repinned once, asks on a cycle, and goes on past failed reads", async () => {
    const { connectDb } = await import("./helpers/raw-db.ts");
    const { computeLinks } = await import("../src/deps/links.ts");
    const { failPrDeps, savePrDeps } = await import("../src/data/deps/index.ts");
    const { DEPS_GIVE_UP_FAILS } = await import("../src/deps/policy.ts");
    const { readDeps } = await import("../src/deps/reader.ts");
    const { loadFacts } = await import("../src/item/facts.ts");
    const { ensureItemRow, loadItemRow, writeItemRow } = await import("../src/data/item/index.ts");
    const { insertTask, moveTask } = await import("../src/data/task/index.ts");
    const db = await connectDb(":memory:");
    const H = "a".repeat(40), UP = "b".repeat(40), MAIN = "c".repeat(40), H2 = "d".repeat(40);
    await db.script(`INSERT INTO tracked_repos (name, pipeline) VALUES ('app', 1), ('lib', 1);
      INSERT INTO repos (name, owner, visibility, default_branch) VALUES ('app', 'acme', 'public', 'main'), ('lib', 'acme', 'public', 'main');
      INSERT INTO repo_deps (repo, upstream, sha, pins, read_at) VALUES ('app', 'lib', 'm1', '[]', '${NOW}'), ('lib', 'app', 'm2', '[]', '${NOW}');
      INSERT INTO main_ci (repo, head_sha, branch, state, failing, checks, committed_at, first_seen_at, state_changed_at, updated_at) VALUES ('lib', '${MAIN}', 'main', 'green', '[]', '[]', '${NOW}', '${NOW}', '${NOW}', '${NOW}');
      INSERT INTO items (repo, number, kind, state, head_oid, head_ref, head_repo, body) VALUES
        ('app', 5, 'pr', 'OPEN', '${H}', 'use-lib', 'acme/app', 'Bumps the lib.'),
        ('lib', 12, 'pr', 'OPEN', '${UP}', 'feature', 'acme/lib', ''),
        ('app', 8, 'pr', 'OPEN', '${"e".repeat(40)}', 'eight', 'acme/app', 'Depends on lib#30.'),
        ('lib', 30, 'pr', 'OPEN', '${"f".repeat(40)}', 'thirty', 'acme/lib', 'Needs app#8'),
        ('app', 9, 'pr', 'OPEN', '${"9".repeat(40)}', 'nine', 'acme/app', '');`);
    const start = async (repo: string, number: number) => {
      const item = { repo, number };
      await ensureItemRow(db, item, "pr", NOW);
      const r = (await loadItemRow(db, item))!;
      await writeItemRow(db, { ...r, state: "working", goal: "merge", approved: MIRA, started: MIRA }, r.version);
      return item;
    };
    const app5 = await start("app", 5), app8 = await start("app", 8), lib30 = await start("lib", 30), app9 = await start("app", 9);
    // What the mirror stores for a read of the head, and the links it finds from it (src/deps/links.ts).
    const readAt = async (item: { repo: string; number: number }, rev: string) => {
      const { loadItems } = await import("../src/data/mirror/index.ts");
      const head = (await loadItems(db, [item], "pr")).get(`${item.repo}#${item.number}`)!.head_oid!;
      const r = readDeps(new Map([["Cargo.toml", `[dependencies]\nlib-core = { git = "https://github.com/acme/lib", rev = "${rev}" }\n`]]));
      await savePrDeps(db, item, { head, ecosystems: r.ecosystems, pins: r.pins, readAt: NOW });
      await computeLinks(db, item, NOW);
    };
    const checked = { review: { headAccepted: true, fullCovered: false, finalCovered: true, reviewDone: false, lastReviewTaskId: null, recommendation: null, recommendationTaskId: null } };
    // The rest of the facts are this file's; the relations come from the stored links.
    const linksOf = async (item: { repo: string; number: number }, at = NOW) => (await loadFacts(db, item, at))!.links;
    const decideAt = async (item: { repo: string; number: number }, head = "aaa1111") => decide(pr({ item, row: approved({ item }), ...checked, github: { ...pr().github, head }, links: await linksOf(item) }));

    await readAt(app5, UP);
    const open = await decideAt(app5);
    assert.ok(open.type === "wait" && open.wait.kind === "item" && open.wait.ref === "lib#12" && open.wait.detail.why === "upstream-pr", "it waits on the open upstream PR");
    assert.equal(decide(pr({ row: row({ goal: "review", started: MIRA }), links: await linksOf(app5) })).type, "start-task", "a review goal gets its review now");
    // The upstream PR nobody started is recommended to the people of the PR that waits on it.
    const lib12 = { repo: "lib", number: 12 };
    await ensureItemRow(db, lib12, "pr", NOW);
    const upstreamAsk = async () => decide(pr({ item: lib12, row: row({ item: lib12 }), links: await linksOf(lib12) }));
    assert.deepEqual((await linksOf(lib12))?.neededBy, [app5], "the dependant whose files are unread waits on the upstream PR");
    const asks = await upstreamAsk();
    assert.ok(asks.type === "ask" && asks.ask.cause.kind === "recommendation" && !!asks.ask.cause.neededBy, JSON.stringify(asks));

    // The same pin on a head whose complete file list touches no manifest is inherited from its base: no wait, no autorepin.
    await db.script(`INSERT INTO pr_files (repo, number, head, path, additions, deletions, change_type) VALUES ('app', 5, '${H}', 'src/lib.rs', 1, 0, 'MODIFIED');
      UPDATE items SET changed_files = 1 WHERE repo = 'app' AND number = 5`);
    assert.deepEqual((await linksOf(app5))?.waitsOn, [], "an inherited pin on an open upstream PR waits on nothing");
    assert.equal((await decideAt(app5)).type, "merge", "the PR does not wait on the upstream PR");
    assert.deepEqual((await linksOf(lib12))?.neededBy, [], "nothing waits on the upstream PR through an inherited pin");
    assert.notEqual((await upstreamAsk()).type, "ask", "the upstream PR is not recommended for an inherited pin");
    // Once the head changes its manifest, the pin is its own again: it waits on the upstream PR, which is recommended again.
    await db.script(`INSERT INTO pr_files (repo, number, head, path, additions, deletions, change_type) VALUES ('app', 5, '${H}', 'Cargo.toml', 1, 1, 'MODIFIED');
      UPDATE items SET changed_files = 2 WHERE repo = 'app' AND number = 5`);
    assert.deepEqual((await linksOf(lib12))?.neededBy, [app5], "a head that changes its manifest waits on the upstream PR again");
    assert.equal((await upstreamAsk()).type, "ask", "the upstream PR is recommended again");
    await db.script(`DELETE FROM pr_files WHERE repo = 'app' AND number = 5 AND path = 'Cargo.toml';
      UPDATE items SET changed_files = 1 WHERE repo = 'app' AND number = 5`);
    await db.script(`UPDATE items SET state = 'MERGED' WHERE repo = 'lib' AND number = 12`);
    assert.equal((await decideAt(app5)).type, "merge", "a merged upstream starts no autorepin for an inherited pin");
    await db.script(`UPDATE items SET state = 'OPEN' WHERE repo = 'lib' AND number = 12;
      DELETE FROM pr_files WHERE repo = 'app' AND number = 5;
      UPDATE items SET changed_files = NULL WHERE repo = 'app' AND number = 5`);

    // The upstream merges: the link stays while the head pins it, and one autorepin starts.
    await db.script(`UPDATE items SET state = 'MERGED' WHERE repo = 'lib' AND number = 12`);
    const merged = await decideAt(app5);
    assert.ok(merged.type === "start-task" && merged.task.kind === "do" && merged.task.trigger.preset === "autorepin" && merged.task.requestedBy === null, "the merge starts an autorepin");
    const repin = await insertTask(db, { ...merged.task, item: app5 }, NOW);
    await moveTask(db, repin.id, ["queued"], { state: "done", outcome: "pushed", at: NOW });
    // A repin that left the pin as it was is not tried again; one that moved it to the merge commit drops the link.
    await db.script(`UPDATE items SET head_oid = '${H2}' WHERE repo = 'app' AND number = 5`);
    await readAt(app5, UP);
    assert.equal((await decideAt(app5, H2.slice(0, 7))).type, "merge", "no second repin at the new head");
    await db.script(`UPDATE items SET head_oid = '${"1".repeat(40)}' WHERE repo = 'app' AND number = 5`);
    await readAt(app5, MAIN);
    assert.deepEqual((await linksOf(app5))?.waitsOn, [], "a pin on the default branch head names no PR");

    // Two PRs whose texts depend on each other: the first by repo and number asks, the other waits, and an ignore ends it.
    await computeLinks(db, app8, NOW);
    await computeLinks(db, lib30, NOW);
    const cycle = await decideAt(app8);
    assert.ok(cycle.type === "ask" && cycle.ask.kind === "decision" && cycle.ask.cause.kind === "decision" && cycle.ask.cause.rule === "dependency-cycle", "a cycle asks for a decision");
    assert.deepEqual(cycle.ask.options?.[0]?.commands, [{ word: "ignore", target: "lib#30" }]);
    const other = await decideAt(lib30);
    assert.ok(other.type === "wait" && other.wait.ref === "app#8", "the other PR of the cycle waits on its link");
    const r8 = (await loadItemRow(db, app8))!;
    await writeItemRow(db, { ...r8, ignored: [{ item: lib30, head: "e".repeat(40) }] }, r8.version);
    assert.deepEqual((await linksOf(app8))?.waitsOn, [], "an ignored text link stays out");
    const after = await linksOf(lib30);
    assert.ok(after?.cycle === undefined && (await decideAt(lib30)).type === "wait", "the other side waits on an open PR without a cycle");

    // Failed manifest reads hold the merge, then let it go once the retry series ran out.
    for (let n = 1; n <= DEPS_GIVE_UP_FAILS; n++) {
      assert.equal((await linksOf(app9))?.depsUnread, true, `an unread head holds the merge after ${n - 1} failed reads`);
      await failPrDeps(db, app9, "9".repeat(40), "GitHub did not answer", NOW);
    }
    const gaveUp = await linksOf(app9);
    assert.ok(!gaveUp?.depsUnread && gaveUp?.depsGaveUp?.fails === DEPS_GIVE_UP_FAILS, "past the retry series it goes on");
  });

  test("a PR goes to the merge queue only with each pin on its upstream's default branch: it waits for that, asks when a repin left it off, and an ignore of the pin lets it go", async () => {
    const { connectDb } = await import("./helpers/raw-db.ts");
    const { computeLinks } = await import("../src/deps/links.ts");
    const { savePrDeps } = await import("../src/data/deps/index.ts");
    const { readDeps } = await import("../src/deps/reader.ts");
    const { loadFacts } = await import("../src/item/facts.ts");
    const { applyCommands } = await import("../src/commands/apply.ts");
    const { ensureItemRow, loadItemRow, writeItemRow } = await import("../src/data/item/index.ts");
    const { insertTask, moveTask } = await import("../src/data/task/index.ts");
    const { DEPS_GIVE_UP_FAILS } = await import("../src/deps/policy.ts");
    const { OFF_DEFAULT_MOVES } = await import("../src/item/contract.ts");
    const db = await connectDb(":memory:");
    const H = "a".repeat(40), UP = "b".repeat(40), X = "3".repeat(40), MAIN = "c".repeat(40);
    await db.script(`INSERT INTO tracked_repos (name, pipeline) VALUES ('app', 1), ('lib', 1);
      INSERT INTO repos (name, owner, visibility, default_branch) VALUES ('app', 'acme', 'public', 'main'), ('lib', 'acme', 'public', 'main');
      INSERT INTO repo_deps (repo, upstream, sha, pins, read_at) VALUES ('app', 'lib', 'm1', '[]', '${NOW}');
      INSERT INTO main_ci (repo, head_sha, branch, state, failing, checks, committed_at, first_seen_at, state_changed_at, updated_at) VALUES ('lib', '${MAIN}', 'main', 'green', '[]', '[]', '${NOW}', '${NOW}', '${NOW}', '${NOW}');
      INSERT INTO items (repo, number, kind, state, head_oid, head_ref, head_repo, body) VALUES
        ('app', 5, 'pr', 'OPEN', '${H}', 'use-lib', 'acme/app', ''), ('app', 9, 'pr', 'OPEN', '${H}', 'nine', 'acme/app', ''),
        ('app', 11, 'pr', 'OPEN', '${H}', 'eleven', 'acme/app', ''), ('app', 13, 'pr', 'OPEN', '${H}', 'thirteen', 'acme/app', ''),
        ('lib', 12, 'pr', 'OPEN', '${UP}', 'feature', 'acme/lib', '');`);
    const start = async (number: number) => {
      const item = { repo: "app", number };
      await ensureItemRow(db, item, "pr", NOW);
      const r = (await loadItemRow(db, item))!;
      await writeItemRow(db, { ...r, state: "working", goal: "merge", approved: MIRA, started: MIRA }, r.version);
      return item;
    };
    const app5 = await start(5), app9 = await start(9), app11 = await start(11), app13 = await start(13);
    // A read of the head as the sync stores it: the pin, and whether lib's default branch holds its commit (null: GitHub gave
    // no answer through the retry series).
    const toml = (rev: string) => `[dependencies]\nlib-core = { git = "https://github.com/acme/lib", rev = "${rev}" }\n`;
    const readAt = async (item: { repo: string; number: number }, rev: string, on: boolean | null, moves?: number, merged?: { number: number; commit: string }) => {
      const pins = readDeps(new Map([["Cargo.toml", toml(rev)]])).pins
        .map((p) => ({ ...p, onDefault: { upstream: "lib", main: on === null ? "" : MAIN, on, ...(on === null ? { fails: DEPS_GIVE_UP_FAILS, at: NOW } : {}), ...(moves ? { moves } : {}), ...(merged ? { merged } : {}) } }));
      await savePrDeps(db, item, { head: H, ecosystems: ["cargo"], pins, readAt: NOW });
      await computeLinks(db, item, NOW);
    };
    const checked = { review: { headAccepted: true, fullCovered: false, finalCovered: true, reviewDone: false, lastReviewTaskId: null, recommendation: null, recommendationTaskId: null } };
    const factsOf = async (item: { repo: string; number: number }) => (await loadFacts(db, item, NOW))!;
    const decideAt = async (item: { repo: string; number: number }) => decide(pr({ item, row: (await loadItemRow(db, item))!, ...checked, github: { ...pr().github, head: H }, links: (await factsOf(item)).links }));

    // A pin on a commit no open PR holds and the default branch does not: it waits for the default branch, then goes on.
    await readAt(app9, X, false);
    const waits = await decideAt(app9);
    assert.ok(waits.type === "wait" && waits.wait.kind === "github" && waits.wait.detail.what === "dep-default" && waits.wait.detail.pin?.commit === X, JSON.stringify(waits));
    await readAt(app9, X, true);
    assert.equal((await decideAt(app9)).type, "merge", "the commit reached the default branch");

    // The same pin on the default branch itself: the PR does not change it, so it holds nothing.
    await db.script(`UPDATE repo_deps SET pins = '${JSON.stringify(readDeps(new Map([["Cargo.toml", toml(X)]])).pins)}' WHERE repo = 'app'`);
    await readAt(app9, X, false);
    assert.equal((await decideAt(app9)).type, "merge", "a pin the default branch has too does not hold the merge");
    await db.script(`UPDATE repo_deps SET pins = '[]' WHERE repo = 'app'`);
    // Still off after the default branch moved OFF_DEFAULT_MOVES times: the maintainers are asked.
    await readAt(app9, X, false, 3);
    const stale = await decideAt(app9);
    assert.ok(stale.type === "ask" && stale.ask.cause.kind === "decision" && stale.ask.cause.rule === "pin-off-default", JSON.stringify(stale));

    // A commit GitHub never compared: it waits, unchecked, until the default branch moved OFF_DEFAULT_MOVES times, then asks.
    const GONE = "7".repeat(40);
    await readAt(app13, GONE, null, OFF_DEFAULT_MOVES - 1);
    const unchecked = await decideAt(app13);
    assert.ok(unchecked.type === "wait" && unchecked.wait.kind === "github" && unchecked.wait.detail.what === "dep-default" && unchecked.wait.detail.unchecked === true, JSON.stringify(unchecked));
    await readAt(app13, GONE, null, OFF_DEFAULT_MOVES);
    const never = await decideAt(app13);
    assert.ok(never.type === "ask" && never.ask.cause.kind === "decision" && never.ask.cause.rule === "pin-off-default", JSON.stringify(never));
    assert.ok(never.ask.text.includes("could not compare"), never.ask.text);
    assert.ok(never.ask.options?.some((o) => o.commands.some((c) => c.word === "ignore" && c.target === `lib@${GONE}`)), JSON.stringify(never.ask.options));

    // A pin on an open upstream PR waits on that PR; once it merged and the autorepin left the pin as it was, it asks.
    await readAt(app5, UP, false);
    const open = await decideAt(app5);
    assert.ok(open.type === "wait" && open.wait.kind === "item" && open.wait.ref === "lib#12", "the open upstream PR comes first");
    await db.script(`UPDATE items SET state = 'MERGED' WHERE repo = 'lib' AND number = 12`);
    const merged = await decideAt(app5);
    assert.ok(merged.type === "start-task" && merged.task.trigger.preset === "autorepin", "the merge starts the autorepin");
    const repin = await insertTask(db, { ...merged.task, item: app5 }, NOW);
    await moveTask(db, repin.id, ["queued"], { state: "done", outcome: "pushed", at: NOW });
    const asked = await decideAt(app5);
    assert.ok(asked.type === "ask" && asked.ask.cause.kind === "decision" && asked.ask.cause.rule === "pin-off-default", JSON.stringify(asked));

    // A pin left behind by a squash merge of the upstream PR holding it: repinned to that merge commit, then asked if still off.
    const SQ = "5".repeat(40), MERGE = "6".repeat(40);
    await readAt(app11, SQ, false, 0, { number: 7, commit: MERGE });
    const squashed = await decideAt(app11);
    assert.ok(squashed.type === "start-task" && squashed.task.trigger.preset === "autorepin" && squashed.task.trigger.upstream?.repo === "lib" && squashed.task.trigger.upstream.number === 7, JSON.stringify(squashed));
    const sqRepin = await insertTask(db, { ...squashed.task, item: app11 }, NOW);
    await moveTask(db, sqRepin.id, ["queued"], { state: "done", outcome: "pushed", at: NOW });
    const sqAsked = await decideAt(app11);
    assert.ok(sqAsked.type === "ask" && sqAsked.ask.cause.kind === "decision" && sqAsked.ask.cause.rule === "pin-off-default", JSON.stringify(sqAsked));

    // "Go on with the pin as it is": an ignore of the pin at this head lets it go to the merge queue.
    const f5 = await factsOf(app5);
    const elsewhere = applyCommands(f5.row, [{ word: "ignore", target: `someone-else/lib@${UP.slice(0, 7)}` }], MIRA, { question: null, head: H, live: { pushing: null, readOnly: [] }, offDefault: f5.links?.offDefault ?? [] });
    assert.deepEqual(elsewhere.row.ignored, f5.row.ignored, "a pin of another owner's lib is not this one");
    const said = applyCommands(f5.row, [{ word: "ignore", target: `acme/lib@${UP.slice(0, 7)}` }], MIRA, { question: null, head: H, live: { pushing: null, readOnly: [] }, offDefault: f5.links?.offDefault ?? [] });
    const r5 = (await loadItemRow(db, app5))!;
    await writeItemRow(db, { ...r5, ignored: said.row.ignored }, r5.version);
    assert.equal((await decideAt(app5)).type, "merge", "the ignored pin no longer holds the merge");

    // The same stale pin on a PR whose own diff touches no manifest: the pin comes from its old base, so the open question is
    // withdrawn and the PR goes on to its base update and merge.
    const staleQ: Question = { id: 9, item: app9, ...stale.ask, options: stale.ask.options ?? [], taskId: null, askedAt: NOW, inbox: ["mira"], state: "open" };
    const withQ = async () => pr({ item: app9, row: (await loadItemRow(db, app9))!, ...checked, question: staleQ, github: { ...pr().github, head: H }, links: (await factsOf(app9)).links });
    assert.equal(causeHolds(staleQ, await withQ()), true, "the question holds while the PR's own files are unread");
    await db.script(`INSERT INTO pr_files (repo, number, head, path, additions, deletions, change_type) VALUES ('app', 9, '${H}', 'src/lib.rs', 1, 0, 'MODIFIED');
      UPDATE items SET changed_files = 1 WHERE repo = 'app' AND number = 9`);
    assert.equal(causeHolds(staleQ, await withQ()), false, "an inherited pin withdraws the question");
    assert.equal((await decideAt(app9)).type, "merge", "the PR goes on to its merge");
    const behind = decide(pr({ item: app9, row: (await loadItemRow(db, app9))!, ...checked, github: { ...pr().github, head: H }, links: (await factsOf(app9)).links, merge: { ...pr().merge, mergeable: "conflicting" } }));
    assert.ok(behind.type === "start-task" && behind.task.kind === "update", JSON.stringify(behind));
  });

  test("a maintainer's changes-requested review holds fix-ups, CI fixes and the merge until it is approved, and only the reviewer's own later instruction to work overrules it", async () => {
    const { connectDb } = await import("./helpers/raw-db.ts");
    const { loadFacts } = await import("../src/item/facts.ts");
    const { ensureItemRow, insertEventLine, loadItemRow, writeItemRow } = await import("../src/data/item/index.ts");
    const { saveGates } = await import("../src/data/mirror/index.ts");
    const { gateRow, writerReviews } = await import("../src/merge/writer-reviews.ts");
    const db = await connectDb(":memory:");
    const t = (h: number) => `2026-11-29T0${h}:00:00.000Z`;
    await db.script(`INSERT INTO tracked_repos (name, pipeline) VALUES ('app', 1);
      INSERT INTO repos (name, owner, visibility, default_branch) VALUES ('app', 'acme', 'public', 'main');
      INSERT INTO items (repo, number, kind, state, head_oid, head_ref, head_repo, body, review_decision) VALUES
        ('app', 5, 'pr', 'OPEN', '${"a".repeat(40)}', 'five', 'acme/app', '', NULL), ('app', 6, 'pr', 'OPEN', '${"b".repeat(40)}', 'six', 'acme/app', '', NULL),
        ('app', 8, 'pr', 'OPEN', '${"c".repeat(40)}', 'eight', 'acme/app', '', 'CHANGES_REQUESTED');`);
    // What the mirror's sync stores: GitHub's latest opinion of each writer (latestOpinionatedReviews, writersOnly).
    type Node = { login: string; state: string; createdAt: string; submittedAt?: string };
    let read = 0;
    const opinions = (number: number, nodes: Node[]) =>
      saveGates(db, [gateRow("app", number, writerReviews(nodes.map((n) => ({ author: { login: n.login }, state: n.state, createdAt: n.createdAt, submittedAt: n.submittedAt ?? n.createdAt }))), `2026-11-29T09:00:${String(++read).padStart(2, "0")}.000Z`)]);
    const said = (item: { repo: string; number: number }, login: string, at: string, commands: unknown[]) =>
      insertEventLine(db, { item, at, kind: "command", actor: login, via: "github", data: { kind: "command", by: { login, at, via: "github" }, commands }, before: "working", after: "working", line: `${login}: …` }, `c-${login}-${at}`);
    const start = async (number: number, by: typeof MIRA) => {
      const item = { repo: "app", number };
      await ensureItemRow(db, item, "pr", NOW);
      const r = (await loadItemRow(db, item))!;
      await writeItemRow(db, { ...r, state: "working", goal: "merge", approved: by, started: by }, r.version);
      return item;
    };
    const covered = { headAccepted: true, fullCovered: false, finalCovered: true, reviewDone: false, lastReviewTaskId: null, recommendation: null, recommendationTaskId: null };
    const decideAt = async (item: { repo: string; number: number }, over: Partial<PrFacts> = {}) => {
      const facts = await loadFacts(db, item, NOW);
      assert.ok(facts?.kind === "pr");
      return decide(pr({ item, row: approved({ item }), review: covered, ...over, merge: { ...pr().merge, ...over.merge, changesRequested: facts.merge.changesRequested } }));
    };
    const heldBy = (n: Next): string | null => (n.type === "wait" && n.wait.kind === "github" && n.wait.detail.what === "changes-requested" ? n.wait.detail.reviewer ?? "" : null);

    // dana approved the merge, then requested changes.
    const app5 = await start(5, { login: "dana", at: t(1), via: "github" });
    await opinions(5, [{ login: "dana", state: "CHANGES_REQUESTED", createdAt: t(2) }]);
    assert.ok(heldBy(await decideAt(app5))?.includes("dana"), "held on the maintainer's review, named");
    const parts = [{ n: 1, title: "Null check", source: "review" as const, blocking: true, state: "planned" as const }];
    assert.ok(heldBy(await decideAt(app5, { row: approved({ item: app5, parts }) })) !== null, "no fix-up");
    const red = { ...pr().ci, state: "red" as const, failing: [{ id: "t1", check: "test" }], failingChecks: ["test"], failingRunIds: ["9"], noNewFailures: false as const };
    assert.ok(heldBy(await decideAt(app5, { ci: red })) !== null, "no CI fix");
    const conflict = await decideAt(app5, { merge: { ...pr().merge, mergeable: "conflicting" } });
    assert.ok(conflict.type === "start-task" && conflict.task.kind === "update", "the branch is still kept mergeable");
    // A question, a weight or a hold from dana is no instruction to work: her review still holds.
    await said(app5, "dana", t(3), [{ word: "do", instructions: "why?", form: "read-only" }, { word: "weight", weight: 8 }, { word: "hold" }]);
    assert.ok(heldBy(await decideAt(app5)) !== null, "only an instruction to work overrules the review");

    // dana approves on GitHub: the PR goes on to the merge by itself.
    await opinions(5, [{ login: "dana", state: "APPROVED", createdAt: t(4) }]);
    assert.equal((await decideAt(app5)).type, "merge");

    // sam and dana requested changes after mira's approval; dana then sent `merge`: only sam's review still holds.
    const app6 = await start(6, MIRA);
    await opinions(6, [{ login: "dana", state: "CHANGES_REQUESTED", createdAt: t(2) }, { login: "sam", state: "CHANGES_REQUESTED", createdAt: t(2) }]);
    await said(app6, "dana", t(4), [{ word: "merge", fullReview: false }]);
    const sam = heldBy(await decideAt(app6));
    assert.ok(sam?.includes("sam") && !sam.includes("dana"), "the other maintainer's review still holds");
    // dana started a new review before her `merge` and submitted it after: it is her newer opinion, and holds again.
    await opinions(6, [{ login: "dana", state: "CHANGES_REQUESTED", createdAt: t(3), submittedAt: t(5) }, { login: "sam", state: "CHANGES_REQUESTED", createdAt: t(2) }]);
    assert.ok(heldBy(await decideAt(app6))?.includes("dana"), "a review submitted after the instruction holds");
    // sam's review is dismissed, and dana's: GitHub lists no opinion of theirs any more.
    await opinions(6, []);
    assert.equal((await decideAt(app6)).type, "merge", "a dismissed review no longer holds");

    // GitHub's review decision alone, with no writer's review naming anyone, holds nothing.
    const app8 = await start(8, MIRA);
    await opinions(8, []);
    assert.equal((await decideAt(app8)).type, "merge");
    await db.close();
  });

  test("a review nobody acts on is taken over at its time, the branch updated first and the takeover run once; author activity moves the time, and a repo set to 0 or an automatic item in a repo that is off keep the plain hold", async () => {
    const { connectDb } = await import("./helpers/raw-db.ts");
    const { loadFacts } = await import("../src/item/facts.ts");
    const { ensureItemRow, loadItemRow, writeItemRow } = await import("../src/data/item/index.ts");
    const { insertTask, moveTask } = await import("../src/data/task/index.ts");
    const { saveGates } = await import("../src/data/mirror/index.ts");
    const { gateRow, writerReviews } = await import("../src/merge/writer-reviews.ts");
    const db = await connectDb(":memory:");
    const HEAD = "a".repeat(40);
    const REVIEWED = "2026-11-20T09:00:00.000Z", BEFORE = "2026-11-20T21:00:00.000Z", AFTER = "2026-11-21T10:00:00.000Z";
    await db.script(`INSERT INTO tracked_repos (name, pipeline) VALUES ('app', 1), ('off', 0);
      INSERT INTO repos (name, owner, visibility, default_branch) VALUES ('app', 'acme', 'public', 'main'), ('off', 'acme', 'public', 'main');
      INSERT INTO items (repo, number, kind, state, head_oid, head_ref, head_repo, body, author) VALUES
        ('app', 5, 'pr', 'OPEN', '${HEAD}', 'five', 'acme/app', '', 'lee'), ('app', 6, 'pr', 'OPEN', '${HEAD}', 'six', 'acme/app', '', 'lee'),
        ('off', 7, 'pr', 'OPEN', '${HEAD}', 'seven', 'acme/off', '', 'lee');`);
    const review = (item: { repo: string; number: number }, id: string) =>
      saveGates(db, [gateRow(item.repo, item.number, writerReviews([{ id, author: { login: "dana" }, state: "CHANGES_REQUESTED", createdAt: REVIEWED, submittedAt: REVIEWED }]), REVIEWED)]);
    const start = async (item: { repo: string; number: number }, by: typeof MIRA) => {
      await ensureItemRow(db, item, "pr", REVIEWED);
      const r = (await loadItemRow(db, item))!;
      await writeItemRow(db, { ...r, state: "working", goal: "merge", approved: by, started: by }, r.version);
    };
    const covered = { headAccepted: true, fullCovered: false, finalCovered: true, reviewDone: false, lastReviewTaskId: null, recommendation: null, recommendationTaskId: null };
    const decideAt = async (item: { repo: string; number: number }, now: string) => {
      const facts = await loadFacts(db, item, now);
      assert.ok(facts?.kind === "pr");
      return { n: decide(pr({ item, now, row: approved({ item }), github: { ...pr().github, head: HEAD }, ci: { ...pr().ci, head: HEAD }, review: covered, merge: { ...pr().merge, changesRequested: facts.merge.changesRequested } })), cr: facts.merge.changesRequested };
    };
    const held = (n: Next) => (n.type === "wait" && n.wait.kind === "github" && n.wait.detail.what === "changes-requested" ? n.wait.detail : null);

    const app5 = { repo: "app", number: 5 };
    await start(app5, MIRA);
    await review(app5, "PRR_5");
    // Before its time the hold names when AutoCraft takes over.
    const before = held((await decideAt(app5, BEFORE)).n);
    assert.ok(before?.takeoverAt && before.takeoverAt > BEFORE && before.takeoverAt < AFTER && before.takeoverAt > REVIEWED, JSON.stringify(before));
    // At its time the branch takes the default branch first, when it is far behind.
    const due = (await decideAt(app5, AFTER)).n;
    assert.ok(due.type === "start-task" && due.task.kind === "update" && due.task.trigger.takeover?.reviews[0]?.id === "PRR_5", JSON.stringify(due));
    const ran = async (spec: NonNullable<typeof due & { type: "start-task" }>["task"]) => {
      const t = await insertTask(db, { ...spec, headAtStart: HEAD }, AFTER);
      await moveTask(db, t.id, ["queued"], { state: "done", at: AFTER, outcome: "nothing-to-do", result: { summary: "done" } });
    };
    await ran(due.task);
    // Then the takeover itself: AutoCraft's own `do`, routed as a fix-up.
    const take = (await decideAt(app5, AFTER)).n;
    assert.ok(take.type === "start-task" && take.task.kind === "do" && take.task.trigger.preset === "takeover" && take.task.trigger.routeAs === "fix" && take.task.pushes && take.task.requestedBy === null, JSON.stringify(take));
    // A takeover whose proof a busy runner stopped after its push has not run: the proof alone runs again at that commit after
    // the infra backoff, with no new reading or session.
    const stopped = await insertTask(db, { ...take.task, headAtStart: HEAD }, AFTER);
    const infraResult = { summary: "pushed", takeover: { reviews: [{ id: "PRR_5", login: "dana", at: REVIEWED }], classification: "changes" as const, points: [{ text: "Guard the row.", proven: false, evidence: [] }], commit: HEAD, infra: { layer: "runner" as const, error: "no room: busy" } } };
    await moveTask(db, stopped.id, ["queued"], { state: "done", at: AFTER, outcome: "pushed", result: infraResult });
    const waiting = held((await decideAt(app5, AFTER)).n);
    assert.ok(waiting?.proof && waiting.takeoverAt && waiting.takeoverAt > AFTER, JSON.stringify(waiting));
    const reprove = (await decideAt(app5, waiting.takeoverAt)).n;
    assert.ok(reprove.type === "start-task" && reprove.task.kind === "do" && reprove.task.trigger.preset === "takeover" && reprove.task.headAtStart === HEAD, JSON.stringify(reprove));
    assert.deepEqual(reprove.task.trigger.takeover?.proof, { taskId: stopped.id, commit: HEAD, points: ["Guard the row."] });
    // AutoCraft's merge or another's push may move the head first, and the repo's hours may be 0 by then: the proof still runs,
    // at the live head.
    const MOVED = "b".repeat(40);
    const cr = (await decideAt(app5, waiting.takeoverAt)).cr!;
    const later = decide(pr({ item: app5, now: waiting.takeoverAt, row: approved({ item: app5 }), github: { ...pr().github, head: MOVED }, ci: { ...pr().ci, head: MOVED }, review: covered, merge: { ...pr().merge, changesRequested: { ...cr, takeoverAt: null } } }));
    assert.ok(later.type === "start-task" && later.task.headAtStart === MOVED && later.task.trigger.takeover?.proof?.commit === MOVED, JSON.stringify(later));
    // A retry that ended at the infra bound leaves the proof to run once its question ends.
    const gaveUp = await insertTask(db, { ...reprove.task, headAtStart: HEAD }, waiting.takeoverAt);
    await moveTask(db, gaveUp.id, ["queued"], { state: "done", at: waiting.takeoverAt, outcome: "failed", result: { summary: "gave up", cannot: { rule: "infra-repeats", detail: "gave up", layer: "runner" } } });
    const retried = (await decideAt(app5, "2026-11-21T12:00:00.000Z")).n;
    assert.ok(retried.type === "start-task" && retried.task.trigger.takeover?.proof?.taskId === stopped.id, JSON.stringify(retried));
    // Once it ran for these reviews and this clock, the hold stays as it was until the review no longer stands.
    const proofOnly = await insertTask(db, { ...reprove.task, headAtStart: HEAD }, waiting.takeoverAt);
    await moveTask(db, proofOnly.id, ["queued"], { state: "done", at: waiting.takeoverAt, outcome: "nothing-to-do", result: { summary: "proved", takeover: { ...infraResult.takeover, infra: undefined } } });
    const after = held((await decideAt(app5, waiting.takeoverAt)).n);
    assert.ok(after && !after.takeoverAt, "it runs once");

    // The author replied on a review thread after the review: the clock starts again from the reply, and nothing starts yet.
    const app6 = { repo: "app", number: 6 };
    await start(app6, MIRA);
    await review(app6, "PRR_6");
    await db.script(`INSERT INTO comments (repo, number, id, kind, author, created_at, body, review_state) VALUES ('app', 6, 'C_1', 'review', 'lee', '2026-11-20T18:00:00.000Z', 'Will do.', 'COMMENTED');`);
    const moved = held((await decideAt(app6, AFTER)).n);
    assert.ok(moved?.takeoverAt && moved.takeoverAt > AFTER && before.takeoverAt && moved.takeoverAt > before.takeoverAt, JSON.stringify(moved));

    // The automatic rule's item in a repo whose switch is off is not in the workflow: no takeover.
    const off7 = { repo: "off", number: 7 };
    await start(off7, { login: AUTO_RULE, at: REVIEWED, via: "github" });
    await review(off7, "PRR_7");
    const offCr = (await decideAt(off7, AFTER)).cr;
    assert.ok(offCr && offCr.by.includes("dana") && offCr.takeoverAt === null);

    // A repo with review_takeover_hours 0 takes nothing over.
    await db.script(`INSERT INTO settings (key, value) VALUES ('review_takeover_hours:app', '0');`);
    const zero = await decideAt(app6, "2026-12-30T10:00:00.000Z");
    assert.ok(zero.cr?.takeoverAt === null && held(zero.n) && !held(zero.n)!.takeoverAt);

    // A question the takeover asked holds while one of its reviews still holds the PR.
    const q: Question = {
      id: 3, item: app5, kind: "decision", text: "x", recommendation: [], options: [], taskId: 9, askedAt: AFTER, inbox: ["mira"], state: "open",
      cause: { kind: "decision", head: null, taskId: 9, rule: "review-objection", detail: "PRR_5" },
    };
    const cr5 = (await decideAt(app5, AFTER)).cr;
    assert.equal(causeHolds(q, pr({ item: app5, row: approved({ item: app5 }), merge: { ...pr().merge, changesRequested: cr5 } })), true);
    assert.equal(causeHolds(q, pr({ item: app5, row: approved({ item: app5 }), merge: { ...pr().merge, changesRequested: null } })), false, "dismissed or approved: the question ends");
    await db.close();
  });

  test("a held PR whose stored review reading has no review id gets a live read after its step, and then its takeover time", async () => {
    const { connectDb } = await import("./helpers/raw-db.ts");
    const { loadFacts } = await import("../src/item/facts.ts");
    const { ensureItemRow, loadItemRow, writeItemRow } = await import("../src/data/item/index.ts");
    const { saveGates } = await import("../src/data/mirror/index.ts");
    const { gateRow, writerReviews } = await import("../src/merge/writer-reviews.ts");
    const db = await connectDb(":memory:");
    const REVIEWED = "2026-11-20T09:00:00.000Z", NOW = "2026-11-20T12:00:00.000Z";
    await db.script(`INSERT INTO tracked_repos (name, pipeline) VALUES ('app', 1);
      INSERT INTO repos (name, owner, visibility, default_branch) VALUES ('app', 'acme', 'public', 'main');
      INSERT INTO items (repo, number, kind, state, head_oid, head_ref, head_repo, body, author) VALUES ('app', 5, 'pr', 'OPEN', '${"a".repeat(40)}', 'five', 'acme/app', '', 'lee');`);
    const app5 = { repo: "app", number: 5 };
    await ensureItemRow(db, app5, "pr", REVIEWED);
    const r = (await loadItemRow(db, app5))!;
    await writeItemRow(db, { ...r, state: "working", goal: "merge", approved: MIRA, started: MIRA }, r.version);
    // A reading stored before review ids were kept.
    const node = { author: { login: "dana" }, state: "CHANGES_REQUESTED", createdAt: REVIEWED, submittedAt: REVIEWED };
    await saveGates(db, [gateRow("app", 5, writerReviews([node]), REVIEWED)]);
    const reads: (() => Promise<unknown>)[] = [];
    const deps = {
      readLater: (_k: string, read: () => Promise<unknown>) => void reads.push(read),
      reviewIds: (_d: unknown, repo: string, number: number) => saveGates(db, [gateRow(repo, number, writerReviews([{ ...node, id: "PRR_5" }]), NOW)]),
    };
    const crAt = async () => {
      const f = await loadFacts(db, app5, NOW, deps);
      assert.ok(f?.kind === "pr");
      return f.merge.changesRequested;
    };
    const stale = await crAt();
    assert.ok(stale?.by.includes("dana") && stale.takeoverAt === null && reads.length === 1, "the hold has no time yet, and a live read is handed on");
    await reads.shift()!();
    const read = await crAt();
    assert.ok(read?.takeoverAt && read.takeoverAt > NOW, "the reading with the id gives the takeover its time");
    assert.equal(reads.length, 0, "a complete reading asks for no read");
    await db.close();
  });

  test("a PR whose reviews the landing could not read stays held on the backoff until a read succeeds, however many periods pass", () => {
    const covered = { ...pr().review, finalCovered: true };
    const at = "2026-11-29T09:00:00.000Z";
    const unread = (now: string) => decide(pr({ now, row: approved(), review: covered, merge: { ...pr().merge, reviewsUnread: { failures: 3, at } } }));
    for (const now of ["2026-11-29T09:05:00.000Z", "2026-11-29T09:15:00.000Z", "2026-11-29T11:00:00.000Z"]) {
      const held = unread(now);
      assert.ok(held.type === "wait" && held.wait.kind === "backoff" && held.wait.until > now, `held at ${now}: ${JSON.stringify(held)}`);
    }
    assert.equal(decide(pr({ row: approved(), review: covered })).type, "merge", "a successful read resets the failures and the PR goes on");
  });

  test("a dependency in the text counts only right after its words, outside comments, code and quotes", async () => {
    const { bodyRefs } = await import("../src/deps/links.ts");
    // The owner names in the text are checked against the repos' owners, which the test sets rather than taking from another test's database.
    const { loadOwners } = await import("../src/owners.ts");
    loadOwners(() => ({ rows: [{ name: "app", owner: "acme" }, { name: "lib", owner: "acme" }], home: null }));
    const refs = (body: string) => bodyRefs(body, "app", ["app", "lib"]).map((k) => k.number);
    assert.deepEqual(refs("Needs acme/lib#13 and lib#14 first."), [13, 14]);
    assert.deepEqual(refs("<!-- depends on lib#1 -->\n> depends on lib#2\n```\ndepends on lib#3\n```\n`needs lib#4`\nThis depends heavily on lib#5.\nFixes #3"), []);
  });

  test("the upstream PR nobody started recommends review and merge to the dependants' people, not as a draft, and hides a private dependant's name", () => {
    const up = { repo: "acme/lib", number: 12 };
    const dependant = { repo: REPO, number: 7 };
    const links = { waitsOn: [], neededBy: [dependant], neededByPeople: ["mira"], depsUnread: false };
    const upstream = (r: ItemRow, o: Partial<PrFacts> = {}) => decide(pr({ item: up, row: row({ ...r, item: up }), links, ...o }));
    const asked = upstream(row());
    assert.ok(asked.type === "ask" && asked.ask.kind === "recommendation" && asked.ask.cause.kind === "recommendation" && !!asked.ask.cause.neededBy && asked.ask.text.includes("acme/widget#7"));
    assert.deepEqual(asked.ask.inbox, ["mira"], "the question reaches the dependants' starters and approvers");
    assert.notEqual(upstream(approved()).type, "ask");
    assert.notEqual(upstream(row(), { github: { ...pr().github, draft: true } }).type, "ask", "a draft is not asked");
    const hidden = decide(pr({ item: up, row: row({ item: up }), links: { ...links, hidden: [REPO] } }));
    assert.ok(hidden.type === "ask" && !hidden.ask.text.includes("widget"), "a private repo's PR is not named");
  });

  test("the needed-by question on an unstarted upstream PR stays open when someone else pushes a new head", () => {
    const up = { repo: "acme/lib", number: 12 };
    const links = { waitsOn: [], neededBy: [{ repo: REPO, number: 7 }], neededByPeople: ["mira"], depsUnread: false };
    const at = (o: Partial<PrFacts> = {}) => pr({ item: up, row: row({ item: up }), links, ...o });
    const asked = decide(at());
    assert.ok(asked.type === "ask" && asked.ask.cause.kind === "recommendation" && !!asked.ask.cause.neededBy, JSON.stringify(asked));
    const q: Question = JSON.parse(JSON.stringify({ id: 9, item: up, ...asked.ask, options: asked.ask.options ?? [], taskId: null, askedAt: NOW, inbox: ["mira"], state: "open" }));
    const moved = at({ github: { ...pr().github, head: "bbb2222" }, review: { ...pr().review, headAccepted: false } });
    assert.ok(causeHolds(q, { ...moved, question: q }), "a new head does not end it");
    const held = decide({ ...moved, question: q });
    assert.ok(held.type === "done" && held.state === "asking", JSON.stringify(held));
    const rebuilt = decide(moved);
    assert.ok(rebuilt.type === "ask" && sameQuestion(q, rebuilt.ask), "built again at the new head it is the same question");
    assert.ok(!causeHolds(q, { ...moved, row: approved({ item: up }), question: q }), "a start ends it");
    assert.ok(!causeHolds(q, { ...moved, links: { ...links, neededBy: [{ repo: REPO, number: 8 }] }, question: q }), "another set of waiting PRs ends it");
  });

  test("an autorepin waits while its pin is not ready, and the surge breaker pauses only outside authors' automatic work", () => {
    const upstream = { repo: "acme/craft-libs", number: 12 };
    const text = "acme/craft-libs#12";
    const repin = task("do", { requestedBy: MIRA, instruction: "craft-libs#12 via next", trigger: { preset: "autorepin", upstream, via: "next" }, scope: "push" });
    const live = { pushing: { task: repin, claimed: false }, readOnly: [] };
    const open = decide(pr({ live, ownRunners: { mira: ready }, repins: { [text]: { item: upstream, waits: "the upstream pull request is open" } } }));
    assert.ok(open.type === "wait" && open.wait.kind === "item" && open.wait.ref === "acme/craft-libs#12");
    // Merged but not on its via branch: only GitHub can say when that ends, so the wait names the branch for the poll.
    const via = decide(pr({ live, ownRunners: { mira: ready }, repins: { [text]: { item: upstream, waits: "merged but not on next yet", on: "github", via: "next" } } }));
    assert.ok(via.type === "wait" && via.wait.kind === "github" && via.wait.detail.what === "upstream" && via.wait.detail.branch === "next");
    const runs = decide(pr({ live, ownRunners: { mira: ready }, repins: { [text]: { item: upstream, waits: null } } }));
    assert.ok(runs.type === "wait" && runs.wait.kind === "runner", "once the pin is ready only a runner holds it");

    const AUTO = { login: "automatic merge rule", at: NOW, via: "auto" as const };
    const surge = (r: ItemRow, outside: boolean) => pausesOf({ row: r, repo: REPO, repoOn: true, pipelineOn: true, outside, trips: new Set(["outside-surge"]), mergeLimit: null });
    assert.equal(surge(row({ goal: "merge", started: AUTO, approved: AUTO }), true).review?.by, "surge");
    assert.equal(surge(row({ goal: "merge", started: AUTO, approved: AUTO }), false).review, undefined, "a member's item goes on");
    assert.equal(surge(row({ goal: "merge", started: MIRA, approved: AUTO }), true).review, undefined, "work a person started is theirs");
  });

  test("no session environment is an infra wait on the workspace layer, not a pod wait", () => {
    const pods = podsOf([]);
    const n = decide(pr({ row: approved(), pods }));
    assert.ok(n.type === "start-task" && n.hold !== "harness" && n.hold.kind === "infra" && n.hold.ref === "workspace");
  });

  test("our push the mirror has not seen yet waits for the mirror, then goes on to CI and the merge without a delta review", () => {
    const [c0, c1] = ["c000000", "c111111"];
    const final = task("review", { id: 50, scope: "final", state: "done", outcome: "replied", headAtStart: c0, endedAt: NOW });
    const fix = task("fix", { id: 51, state: "done", outcome: "pushed", headAtStart: c0, pushedHead: c1, endedAt: NOW });
    const r = approved({ acceptedHead: c1 });
    const at = (head: string, ci: Partial<PrFacts["ci"]> = {}) => pr({
      row: r, review: reviewFacts(r, head, [final, fix], [{ from: c0, to: c1 }]),
      github: { ...pr().github, head }, ci: { ...pr().ci, head, ...ci },
    });

    const lagging = decide(at(c0));
    assert.ok(lagging.type === "wait" && lagging.wait.kind === "github" && lagging.wait.detail.what === "mirror", "no delta review of our own push");
    const requested = decide({ ...at(c0), row: { ...r, requests: [{ item: r.item, kind: "fix", scope: null, pushes: true, instruction: "tidy", trigger: {}, requestedBy: MIRA, headAtStart: c0 }] } });
    assert.ok(requested.type === "wait" && requested.wait.kind === "github", "a person's request does not start at the head under our push");

    const queued = task("fix", { id: 52, headAtStart: c0, requestedBy: MIRA });
    const seededUnder = decide({ ...at(c0), live: { pushing: { task: queued, claimed: false }, readOnly: [] } });
    assert.ok(seededUnder.type === "wait" && seededUnder.wait.kind === "github", "a queued task does not start at the head under our push");
    const running = decide({ ...at(c0), live: { pushing: { task: queued, claimed: true }, readOnly: [] } });
    assert.ok(running.type === "done" && running.state === "working", "running work goes on");
    const command = (commands: Command[]) => applyIntent(r, { item: r.item, at: NOW, kind: "command", by: MIRA, commands, text: "", head: c0 }, { facts: at(c0) });
    assert.equal(command([{ word: "merge", fullReview: false }]).row.acceptedHead, c1, "a command keeps our push as the accepted head");
    const asked = command([{ word: "do", instructions: "tidy", form: "push" }]).tasks;
    assert.ok(asked.length === 1 && asked[0]!.headAtStart === c1, "a command's task is seeded with our push");

    // AutoCraft changed the code after the approval: the pre-merge review starts while CI runs, and the merge waits for it.
    const reviewing = decide(at(c1, { state: "pending" }));
    assert.ok(reviewing.type === "start-task" && reviewing.task.kind === "review" && reviewing.task.scope === "pre-merge", JSON.stringify(reviewing));
    const pre = task("review", { id: 53, scope: "pre-merge", state: "done", outcome: "replied", headAtStart: c1, endedAt: NOW });
    const reviewed = (ci: Partial<PrFacts["ci"]> = {}) => ({ ...at(c1, ci), review: reviewFacts(r, c1, [final, fix, pre], [{ from: c0, to: c1 }]) });
    const pending = decide(reviewed({ state: "pending" }));
    assert.ok(pending.type === "wait" && pending.wait.kind === "ci");
    assert.equal(decide(reviewed()).type, "merge");
  });

  test("a branch forced back under our push is accepted at the old head and plans again what the push fixed", () => {
    const [c0, c1, c2] = ["c000000", "c111111", "c222222"];
    const edges = [{ from: c0, to: c1 }, { from: c1, to: c2 }];
    assert.deepEqual(pushesBetween(edges, c0, c2)?.sort(), [c1, c2]);
    assert.equal(pushesBetween(edges, c2, c0), null);
    const final = task("review", { id: 50, scope: "final", state: "done", outcome: "replied", headAtStart: c0, endedAt: NOW });
    const parts = [
      { n: 1, title: "a", source: "review" as const, blocking: false, state: "fixed" as const, fixedAt: c2 },
      { n: 2, title: "b", source: "review" as const, blocking: false, state: "fixed" as const, fixedAt: "c999999" },
    ];
    const r = approved({ acceptedHead: c2, parts });
    const back = pr({ row: r, review: reviewFacts(r, c0, [final], edges), github: { ...pr().github, head: c0 }, ci: { ...pr().ci, head: c0 } });
    assert.ok(decide(back).type === "wait", "before the event the mirror lag reads as a wait");

    const moved = applyIntent(r, { item: r.item, at: NOW, kind: "head-moved", head: c0, own: false, pusher: "lee" }, { facts: back, dropped: pushesBetween(edges, c0, c2) });
    assert.equal(moved.row.acceptedHead, c0);
    assert.deepEqual(moved.row.parts.map((p) => p.state), ["planned", "fixed"], "only the dropped push's part is planned again");
    const after = pr({ ...back, row: moved.row, review: reviewFacts(moved.row, c0, [final], edges) });
    const n = decide(after);
    assert.ok(!(n.type === "wait" && n.wait.kind === "github"), "no mirror wait once the branch went back");
    assert.ok(n.type === "start-task" && n.task.kind === "fix", "the dropped fix is made again");
  });

  test("a push on top of a running review keeps it, and one delta review covers the commits after it; a force-push still cancels it", () => {
    const [a, b, c, d] = ["a000000", "b111111", "c222222", "d333333"];
    const r = row({ goal: "review", started: MIRA, acceptedHead: a });
    const running = task("review", { id: 60, scope: "full", state: "running", headAtStart: a });
    const queued = task("review", { id: 61, scope: "full", state: "queued", headAtStart: a });
    const at = (rw: ItemRow, head: string, live: PrFacts["live"], tasks: Task[]) =>
      pr({ row: rw, live, review: reviewFacts(rw, head, tasks, []), github: { ...pr().github, head }, ci: { ...pr().ci, head } });
    const onA = at(r, a, { pushing: null, readOnly: [{ task: running, claimed: true }] }, []);
    const push = (head: string, kept?: ReadonlySet<string>, f: PrFacts = onA) =>
      applyIntent(f.row, { item: r.item, at: NOW, kind: "head-moved", head, own: false, pusher: "lee" }, { facts: f, ...(kept ? { kept } : {}) });
    const cancels = (it: ReturnType<typeof applyIntent>, id: number) => it.moves.some((m) => m.id === id && m.patch.state === "cancelled");

    const pushed = push(b, new Set([a]));
    assert.ok(!cancels(pushed, running.id), "a push on top of the review's head keeps it");
    assert.match(pushed.line ?? "", /review task 60 goes on/);
    const working = decide(at(pushed.row, b, onA.live, []));
    assert.ok(working.type === "done" && working.state === "working", "the review runs on at its own head");

    // It ends: its reply is used, and one delta review from its head covers the new commits.
    const result = { summary: "One finding", recommendation: { text: "Merge it", commands: [] } };
    const ended = applyIntent(pushed.row, { item: r.item, at: NOW, kind: "run-ended", taskId: running.id, runId: 1 },
      { facts: at(pushed.row, b, onA.live, []), task: running, end: { end: "outcome", outcome: "replied", result } });
    assert.ok(ended.moves.some((m) => m.id === running.id && m.patch.state === "done"), "the late reply is not dropped");
    const reviewed = { ...running, state: "done" as const, outcome: "replied" as const, result, endedAt: NOW };
    const none = { pushing: null, readOnly: [] };
    const delta = decide(at(ended.row, b, none, [reviewed]));
    assert.ok(delta.type === "start-task" && delta.task.kind === "review" && delta.task.scope === "delta", JSON.stringify(delta));
    assert.equal(delta.task.trigger.from, a);
    assert.equal(delta.task.headAtStart, b);

    // A push during the delta keeps it too; once it accepts its head, the head it covers is the accepted one, and the next delta starts there.
    const deltaTask = task("review", { id: 62, scope: "delta", state: "running", headAtStart: b, trigger: { from: a }, createdAt: NOW });
    const onB = at(ended.row, b, { pushing: null, readOnly: [{ task: deltaTask, claimed: true }] }, [reviewed]);
    assert.ok(!cancels(push(d, new Set([b]), onB), deltaTask.id));
    const accepted = { summary: "The new commits are a fix", accepted: true };
    const deltaEnd = applyIntent(ended.row, { item: r.item, at: NOW, kind: "run-ended", taskId: deltaTask.id, runId: 2 },
      { facts: onB, task: deltaTask, end: { end: "outcome", outcome: "replied", result: accepted } });
    assert.equal(deltaEnd.row.acceptedHead, b);
    const deltaDone = { ...deltaTask, state: "done" as const, outcome: "replied" as const, result: accepted, endedAt: NOW };
    assert.equal(reviewFacts(deltaEnd.row, b, [reviewed, deltaDone], []).headAccepted, true);
    const after = decide(at(deltaEnd.row, b, none, [reviewed, deltaDone]));
    assert.ok(!(after.type === "start-task" && after.task.kind === "review"), "no further review once the delta covers the head");
    const next = decide(at(deltaEnd.row, d, none, [reviewed, deltaDone]));
    assert.ok(next.type === "start-task" && next.task.scope === "delta" && next.task.trigger.from === b, "a later push gets one more delta from the covered head");

    // A rewrite (the review's head is not under the new one), a failed read, or a review that is not running yet: cancelled as before.
    assert.ok(cancels(push(c, new Set()), running.id), "a force-push cancels the review");
    assert.ok(cancels(push(c), running.id), "no read: cancelled");
    const onlyQueued = at(r, a, { pushing: null, readOnly: [{ task: queued, claimed: false }] }, []);
    assert.ok(cancels(push(b, new Set([a]), onlyQueued), queued.id), "a queued review starts again at the new head");
  });

  test("a kept review whose calls took the new commits covers the new head: no delta review follows it", () => {
    const [a, b, c] = ["a000000", "b111111", "c222222"];
    const r = row({ goal: "review", started: MIRA, acceptedHead: a });
    const running = task("review", { id: 90, scope: "full", state: "running", headAtStart: a });
    const at = (rw: ItemRow, head: string, live: PrFacts["live"], tasks: Task[]) =>
      pr({ row: rw, live, review: reviewFacts(rw, head, tasks, []), github: { ...pr().github, head }, ci: { ...pr().ci, head } });
    const onB = at(r, b, { pushing: null, readOnly: [{ task: running, claimed: true }] }, []);
    const pushed = applyIntent(r, { item: r.item, at: NOW, kind: "head-moved", head: b, own: false, pusher: "lee" }, { facts: at(r, a, onB.live, []), kept: new Set([a]) });
    assert.deepEqual(pushed.steer, { taskIds: [running.id], head: b }, "the kept review is steered to the new head");
    assert.equal(applyIntent(r, { item: r.item, at: NOW, kind: "head-moved", head: c, own: false, pusher: "lee" }, { facts: at(r, a, onB.live, []), kept: new Set() }).steer, undefined, "a rewrite steers nothing");

    const none = { pushing: null, readOnly: [] };
    const result = { summary: "Nothing to fix", recommendation: { text: "Merge it", commands: [] }, steeredTo: b };
    const ended = applyIntent(r, { item: r.item, at: NOW, kind: "run-ended", taskId: running.id, runId: 1 }, { facts: onB, task: running, end: { end: "outcome", outcome: "replied", result } });
    assert.equal(ended.row.acceptedHead, b, "the commits it read are accepted");
    const reviewed = { ...running, state: "done" as const, outcome: "replied" as const, result, endedAt: NOW };
    const after = decide(at(ended.row, b, none, [reviewed]));
    assert.ok(!(after.type === "start-task" && after.task.kind === "review"), JSON.stringify(after));
    assert.deepEqual(reviewFacts(ended.row, b, [reviewed], []).fullHeads, [b], "a full review read the new head");
    const later = decide(at(ended.row, c, none, [reviewed]));
    assert.ok(later.type === "start-task" && later.task.scope === "delta" && later.task.trigger.from === b, "a push after it gets a delta from the steered head");

    // A steered full review that flags something, or ends with a question, has no accept verdict on the new commits: the accepted head stays.
    const flagged = { summary: "One finding", findings: [{ title: "A bug", detail: "It breaks", blocking: true }], steeredTo: b };
    const flaggedEnd = applyIntent(r, { item: r.item, at: NOW, kind: "run-ended", taskId: running.id, runId: 1 }, { facts: onB, task: running, end: { end: "outcome", outcome: "replied", result: flagged } });
    assert.equal(flaggedEnd.row.acceptedHead, a, "a finding leaves the accepted head");
    const asked = { summary: "Unclear", question: { kind: "decision" as const, text: "Is this wanted?", recommendation: [], options: [] }, steeredTo: b };
    const askedEnd = applyIntent(r, { item: r.item, at: NOW, kind: "run-ended", taskId: running.id, runId: 1 }, { facts: onB, task: running, end: { end: "outcome", outcome: "needs-decision", result: asked } });
    assert.equal(askedEnd.row.acceptedHead, a, "a question leaves the accepted head");

    // A review that started at a head nobody accepted leaves the accepted head: the delta from it still runs.
    const elsewhere = applyIntent(row({ ...r, acceptedHead: "a999999" }), { item: r.item, at: NOW, kind: "run-ended", taskId: running.id, runId: 1 }, { facts: onB, task: running, end: { end: "outcome", outcome: "replied", result } });
    assert.equal(elsewhere.row.acceptedHead, "a999999");

    // A kept delta review that accepts with its calls steered accepts up to the steered head.
    const delta = task("review", { id: 91, scope: "delta", state: "running", headAtStart: a, trigger: { from: "a999999" }, createdAt: NOW });
    const accepted = { summary: "A fix", accepted: true, steeredTo: b };
    const deltaEnd = applyIntent(row({ ...r, acceptedHead: "a999999" }), { item: r.item, at: NOW, kind: "run-ended", taskId: delta.id, runId: 2 },
      { facts: at(r, b, { pushing: null, readOnly: [{ task: delta, claimed: true }] }, []), task: delta, end: { end: "outcome", outcome: "replied", result: accepted } });
    assert.equal(deltaEnd.row.acceptedHead, b);
    const deltaDone = { ...delta, state: "done" as const, outcome: "replied" as const, result: accepted, endedAt: NOW };
    assert.deepEqual(unseenBase(deltaEnd.row, b, [], [deltaDone]), { base: "a999999" }, "the acceptance is read at the steered head");
  });

  test("a question or rejection from a kept review is asked at the head the PR has now, so it is not withdrawn at once", () => {
    const [a, b] = ["a000000", "b111111"];
    const r = row({ goal: "review", started: MIRA, acceptedHead: a });
    const full = task("review", { id: 70, scope: "full", state: "running", headAtStart: a });
    const delta = task("review", { id: 71, scope: "delta", state: "running", headAtStart: a, trigger: { from: "a999999" } });
    const at = (t: Task) => pr({ row: r, live: { pushing: null, readOnly: [{ task: t, claimed: true }] }, review: { ...pr().review, headAccepted: false }, github: { ...pr().github, head: b }, ci: { ...pr().ci, head: b } });
    const ends = (t: Task, result: TaskResult, outcome: "needs-decision" | "replied") =>
      applyIntent(r, { item: r.item, at: NOW, kind: "run-ended", taskId: t.id, runId: 1 }, { facts: at(t), task: t, end: { end: "outcome", outcome, result } });
    for (const [t, it] of [
      [full, ends(full, { summary: "Is this in scope?", question: { kind: "decision", text: "Is this in scope?", recommendation: [], options: [] } }, "needs-decision")],
      [delta, ends(delta, { summary: "Unrelated work", accepted: false }, "replied")],
    ] as const) {
      const ask = it.asks[0];
      assert.ok(ask, `review ${t.id} asks`);
      const q = { id: 4, item: r.item, kind: ask.kind, text: ask.text, recommendation: ask.recommendation, options: [], cause: ask.cause, taskId: t.id, askedAt: NOW, inbox: [], state: "open" } as Question;
      assert.ok(causeHolds(q, at(t)), `the question of review ${t.id} holds at the head the PR is at`);
    }
  });

  test("the history line of a kept review is added to the line of a branch that went back", () => {
    const [a, h, p] = ["a000000", "b111111", "c222222"];
    const r = row({ goal: "review", started: MIRA, acceptedHead: p });
    const running = task("review", { id: 80, scope: "full", state: "running", headAtStart: a });
    const f = pr({ row: r, live: { pushing: null, readOnly: [{ task: running, claimed: true }] }, github: { ...pr().github, head: h }, ci: { ...pr().ci, head: h } });
    const moved = applyIntent(r, { item: r.item, at: NOW, kind: "head-moved", head: h, own: false, pusher: "lee" }, { facts: f, dropped: [p], kept: new Set([a]) });
    assert.match(moved.line ?? "", /the branch went back/);
    assert.match(moved.line ?? "", /review task 80 goes on/);
  });

  test("a mirror read after our push that still shows the head under it is the author's move: a delta review, and commands run", () => {
    const [h, a] = ["c000000", "c111111"];
    const fix = task("fix", { id: 51, state: "done", outcome: "pushed", headAtStart: h, pushedHead: a, endedAt: "2026-11-29T09:30:00.000Z" });
    const r = approved({ acceptedHead: a });
    const edges = [{ from: h, to: a, landedAt: "2026-11-29T09:29:00.000Z" }];
    const at = (readAt: string, over: Partial<ItemRow> = {}) => pr({ row: { ...r, ...over }, review: reviewFacts({ ...r, ...over }, h, [fix], edges, readAt), github: { ...pr().github, head: h } });

    const before = decide(at("2026-11-29T09:28:00.000Z"));
    assert.ok(before.type === "wait" && before.wait.kind === "github" && before.wait.detail.what === "mirror", "a read from before the push proves nothing");
    const undone = decide(at("2026-11-29T09:31:00.000Z"));
    assert.ok(undone.type === "start-task" && undone.task.kind === "review" && undone.task.scope === "delta" && undone.task.trigger.from === a);
    assert.match(undone.why, /removed AutoCraft's push/);
    const asked = decide(at("2026-11-29T09:31:00.000Z", { requests: [{ item: r.item, kind: "fix", scope: null, pushes: true, instruction: "tidy", trigger: {}, requestedBy: MIRA, headAtStart: h }] }));
    assert.ok(asked.type === "start-task" && asked.task.kind === "fix", "a person's command is no longer held by the mirror wait");
  });

  test("goal merge asks for the base before any model call, and a full pod pool is a pod wait", () => {
    const base = decide(pr({ row: approved(), github: { ...pr().github, base: "staging-base" } }));
    assert.ok(base.type === "ask" && base.ask.kind === "cannot" && base.ask.cause.kind === "cannot" && base.ask.cause.rule === "base-not-default");
    const later = decide(pr({ row: approved(), review: { ...pr().review, headAccepted: false }, github: { ...pr().github, base: "staging-base" } }));
    assert.ok(later.type === "ask" && later.ask.kind === "cannot", "no delta review of later commits first");

    const env = { id: "k", kind: "kubernetes", enabled: true, confidential: false, health: null, settings: { workspaceSlots: 2 } } as unknown as EnvRecord;
    const full = decide(pr({ row: approved(), pods: podsOf([env], { active: 2 }) }));
    assert.ok(full.type === "start-task" && full.hold !== "harness" && full.hold.kind === "pod");
    const held = podsOf([env], { active: 2, holds: true });
    const review = decide(pr({ row: approved(), pods: held }));
    assert.ok(review.type === "start-task" && review.task.kind === "review" && review.hold !== "harness" && review.hold.kind === "pod", "a review never takes the pushing session's workspace");
    const fix = { item: pr().item, kind: "fix" as const, scope: null, pushes: true, instruction: "tidy", trigger: {}, requestedBy: MIRA, headAtStart: "aaa1111" };
    const holds = decide(pr({ row: approved({ requests: [fix] }), pods: held }));
    assert.ok(holds.type === "start-task" && holds.task.pushes && holds.hold !== "harness" && holds.hold.kind === "runner", "its own ready workspace is reused");
    // Routing's pre-filter reads the same pod rule: a full pool takes a pushing task only of a holder and no read-only task.
    const item = pr().item, other = { ...item, number: item.number + 1 };
    const fullPool = poolTakes([env], { active: 2, holders: new Set([itemId(item)]) });
    assert.equal(fullPool({ item, pushes: true }), true, "a holder's pushing task reuses its workspace");
    assert.equal(fullPool({ item: other, pushes: true }), false, "another item's pushing task waits for a slot");
    assert.equal(fullPool({ item, pushes: false }), false, "a read-only task never takes the held workspace");
    const oneFree = poolTakes([env], { active: 1, holders: new Set() });
    assert.equal(oneFree({ item, pushes: true }), true, "a pushing task takes the last free slot");
    assert.equal(oneFree({ item, pushes: false }), false, "a read-only task leaves the last slot to pushing tasks");

    // Under cluster capacity the pool is what the launcher last found fits, below the setting.
    assert.equal(podsOf([{ ...env, reportedWorkspaceSlots: 1 }], { active: 1 }).workspace, false, "a pool sized to the cluster's room is full sooner");
    assert.equal(podsOf([{ ...env, reportedWorkspaceSlots: null }], { active: 1 }).workspace, true, "without a stored size the setting applies");
    // A stored size of 0 (nothing fits): no workspace, and no read-only task claims one either.
    const none = podsOf([{ ...env, reportedWorkspaceSlots: 0 }], { active: 0 });
    assert.equal(none.workspace, false, "a pool of 0 holds no workspace");
    assert.equal(none.readOnly, false, "a pool of 0 takes no read-only task");
    assert.equal(podsOf([{ ...env, reportedWorkspaceSlots: 1 }], { active: 0 }).readOnly, true, "a pool of 1 takes a read-only task while it is free");
  });

  test("a rule-approved PR whose later head is sensitive goes to a write-maintainer before any model call or merge", () => {
    const rule = { login: AUTO_RULE, at: NOW, via: "auto" as const };
    const ruled = (over: Partial<PrFacts> = {}) => pr({ row: approved({ approved: rule, started: rule }), review: { ...pr().review, finalCovered: true }, ...over });
    // The head the rule took up merges.
    const clean = decide(ruled({ sensitive: [] }));
    assert.ok(clean.type === "merge");

    // The author pushed a README change: a decision question names it, and nothing reviews or merges meanwhile.
    const later = { github: { ...pr().github, head: "ccc3333" }, ci: { ...pr().ci, head: "ccc3333" }, review: { ...pr().review, headAccepted: false } };
    const asks = decide(ruled({ ...later, sensitive: ["changes the README"] }));
    assert.ok(asks.type === "ask" && asks.ask.kind === "decision" && asks.ask.cause.head === "ccc3333");
    assert.match(asks.ask.text, /changes the README/);
    assert.deepEqual(asks.ask.recommendation, [{ word: "merge", fullReview: false }]);
    assert.ok(asks.ask.options?.some((o) => o.commands.some((c) => c.word === "release")));
    const question = { id: 3, item: pr().item, kind: "decision", text: asks.ask.text, recommendation: asks.ask.recommendation, options: [], cause: asks.ask.cause, taskId: null, askedAt: NOW, inbox: [], state: "open" } as Question;
    const asking = decide(ruled({ ...later, sensitive: ["changes the README"], question }));
    assert.ok(asking.type === "done" && asking.state === "asking");

    // A head GitHub could not be read for waits on GitHub; it never merges unread.
    const unread = decide(ruled({ ...later, sensitive: "unread" }));
    assert.ok(unread.type === "wait" && unread.wait.kind === "github");
  });

  test("re-running next() on its own wait changes nothing", () => {
    const f = pr({ row: approved(), review: { ...pr().review, finalCovered: true }, ci: { ...pr().ci, state: "pending" } });
    const first = decide(f);
    assert.ok(first.type === "wait");
    const later = decide({ ...f, now: "2026-11-29T11:00:00.000Z", row: { ...f.row, state: "waiting", wait: first.wait } });
    assert.deepEqual(later, first);
  });
});

describe("next() on an issue", () => {
  test("walks review, implement, the implementation PR and its end", () => {
    const idle = decide(issue());
    assert.ok(idle.type === "done" && idle.state === "idle");
    const review = decide(issue({ row: { ...issue().row, goal: "review", started: MIRA } }));
    assert.ok(review.type === "start-task" && review.task.kind === "review" && review.task.scope === "issue");
    const recommend = decide(issue({ row: { ...issue().row, goal: "review", started: MIRA }, reviewDone: true }));
    assert.ok(recommend.type === "ask" && recommend.ask.kind === "recommendation");

    const goal = { ...issue().row, goal: "implement" as const, started: MIRA, approved: MIRA };
    // With no current plan the issue is planned first; with one, the implementation follows it and nothing plans again.
    const planFirst = decide(issue({ row: goal }));
    assert.ok(planFirst.type === "start-task" && planFirst.task.kind === "plan" && !planFirst.task.pushes);
    const implement = decide(issue({ row: goal, plan: { taskId: 30, rev: 2, head: "fff0000", size: "S" } }));
    assert.ok(implement.type === "start-task" && implement.task.kind === "implement" && implement.task.pushes && implement.task.trigger.plan === 30);
    const open = decide(issue({ row: goal, implementationPr: { number: 12, state: "open" } }));
    assert.ok(open.type === "wait" && open.wait.kind === "item" && open.wait.ref === `${REPO}#12`);
    const closedPr = decide(issue({ row: goal, implementationPr: { number: 12, state: "closed" } }));
    assert.ok(closedPr.type === "ask" && closedPr.ask.recommendation.some((c) => c.word === "implement"));
    const mergedPr = decide(issue({ row: goal, implementationPr: { number: 12, state: "merged" } }));
    assert.ok(mergedPr.type === "wait" && mergedPr.effects.some((e) => e.kind === "close"));
    // A close GitHub refused for good is not sent again: the issue waits on GitHub with the reason.
    const refused = decide({ ...issue({ row: goal, implementationPr: { number: 12, state: "merged" } }), closeRefused: { at: NOW, reason: "forbidden" } } as IssueFacts);
    assert.ok(refused.type === "wait" && refused.wait.kind === "github" && refused.effects.length === 0);
    const closed = decide(issue({ row: goal, github: { ...issue().github, state: "closed" } }));
    assert.ok(closed.type === "done" && closed.state === "closed");
  });
});

describe("review and plan on an issue", () => {
  test("runs the review, then the plan, and comes back with the plan and implement as what a yes runs", () => {
    const live = { pushing: null, readOnly: [] };
    const started = applyCommands(issue().row, [{ word: "plan", reviewFirst: true }], MIRA, { question: null, head: null, live }).row;
    const review = decide(issue({ row: started }));
    assert.ok(review.type === "start-task" && review.task.kind === "review" && review.task.scope === "issue");
    const reviewTask: Task = { ...task("review", { item: started.item, scope: "issue", state: "running", headAtStart: "fff0000" }) };
    const ended = (commands: Command[]) => applyIntent({ ...started, state: "working" }, { item: started.item, at: NOW, kind: "run-ended", taskId: reviewTask.id, runId: 1 },
      { facts: null, task: reviewTask, end: { end: "outcome", outcome: "replied", result: { summary: "real", recommendation: { text: "Implement it.", commands } } } }).row;
    const reviewed = ended([{ word: "implement", thenMerge: false }]);
    const plan = decide(issue({ row: reviewed, reviewDone: true, review: { taskId: reviewTask.id, recommendation: null } }));
    assert.ok(plan.type === "start-task" && plan.task.kind === "plan");
    const back = decide(issue({ row: reviewed, reviewDone: true, review: { taskId: reviewTask.id, recommendation: null }, plan: { taskId: 50, rev: 1, head: "fff0000", size: "M" } }));
    assert.ok(back.type === "ask" && back.ask.kind === "recommendation" && back.ask.cause.kind === "recommendation" && back.ask.cause.plan === 50);
    assert.deepEqual(back.ask.recommendation.map((c) => c.word), ["implement"]);
    // Any other recommendation comes back as it is, with no plan.
    const other = decide(issue({ row: ended([{ word: "backlog" }]), reviewDone: true }));
    assert.ok(other.type === "ask" && other.ask.cause.kind === "recommendation" && other.ask.cause.plan === undefined);
  });

  test("with merge beside it still runs the review first, and the plan's yes implements and merges", () => {
    const live = { pushing: null, readOnly: [] };
    const parsed = parse("review and plan and merge");
    assert.ok(parsed.kind === "commands");
    const started = applyCommands(issue().row, commandsOf(parsed, { repo: REPO, parts: null }), MIRA, { question: null, head: null, live }).row;
    assert.deepEqual([started.goal, started.afterReview, started.approved?.login], ["review", "plan", MIRA.login]);
    const review = decide(issue({ row: started }));
    assert.ok(review.type === "start-task" && review.task.kind === "review" && review.task.scope === "issue");
    const back = decide(issue({ row: started, reviewDone: true, review: { taskId: 40, recommendation: null }, plan: { taskId: 50, rev: 1, head: "fff0000", size: "M" } }));
    assert.ok(back.type === "ask" && back.ask.recommendation.length === 1);
    assert.deepEqual(back.ask.recommendation[0], { word: "implement", thenMerge: true });
  });
});

describe("review, implement and merge on an issue", () => {
  const live = { pushing: null, readOnly: [] };
  const startedRow = (): ItemRow => {
    const parsed = parse("review, implement and merge");
    assert.ok(parsed.kind === "commands");
    return applyCommands(issue().row, commandsOf(parsed, { repo: REPO, parts: null }), MIRA, { question: null, head: null, live }).row;
  };

  test("a review that recommends implementing starts the work with the merge approval kept, asking nothing", () => {
    const started = startedRow();
    assert.deepEqual([started.goal, started.afterReview, started.approved?.login], ["review", "implement", MIRA.login]);
    const review = decide(issue({ row: started }));
    assert.ok(review.type === "start-task" && review.task.kind === "review" && review.task.scope === "issue");
    const reviewTask = task("review", { item: started.item, scope: "issue", state: "running", headAtStart: null });
    // The session's report as written, read by the review kind as in production.
    const report = JSON.parse(JSON.stringify({ outcome: "replied", summary: "Real and open.", recommendation: { text: "Implement it: store it per document.", commands: "implement: store it per document" } }));
    const end = reviewKind.end(reviewTask, report);
    assert.ok(end.end === "outcome" && end.outcome === "replied");
    const reviewed = applyIntent({ ...started, state: "working" }, { item: started.item, at: NOW, kind: "run-ended", taskId: reviewTask.id, runId: 1 }, { facts: null, task: reviewTask, end });
    assert.equal(reviewed.asks.length, 0);
    assert.deepEqual([reviewed.row.goal, reviewed.row.approved], ["implement", started.approved]);
    const after = decide(issue({ row: reviewed.row, reviewDone: true, review: { taskId: reviewTask.id, recommendation: end.result?.recommendation ?? null } }));
    assert.ok(after.type === "start-task" && after.task.kind === "plan", JSON.stringify(after));
  });

  test("a recommendation that comes back offers implementing and merging as the approval asked", () => {
    const approvedRow = { ...startedRow(), afterReview: null };
    const asked = decide(issue({ row: approvedRow, reviewDone: true, review: { taskId: 40, recommendation: { text: "Ask the reporter which documents.", commands: [{ word: "ask-author" }] } } }));
    assert.ok(asked.type === "ask" && asked.ask.kind === "recommendation");
    assert.deepEqual(asked.ask.recommendation.map((c) => c.word), ["ask-author"]);
    assert.deepEqual(asked.ask.options?.[0]?.commands, [{ word: "implement", thenMerge: true }], "implementing and merging comes first");
    const unread = decide(issue({ row: approvedRow, reviewDone: true, review: { taskId: 40, recommendation: null } }));
    assert.ok(unread.type === "ask");
    assert.deepEqual(unread.ask.recommendation, [{ word: "implement", thenMerge: true }], "a yes keeps the merge approval");
    const implement = decide(issue({ row: approvedRow, reviewDone: true, review: { taskId: 40, recommendation: { text: "Implement it.", commands: [{ word: "implement", thenMerge: false, instructions: "x" }] } } }));
    assert.ok(implement.type === "ask");
    assert.deepEqual(implement.ask.recommendation, [{ word: "implement", thenMerge: true, instructions: "x" }]);
    // Without a merge approval a yes implements only, as before.
    const plain = decide(issue({ row: { ...issue().row, goal: "review", started: MIRA }, reviewDone: true }));
    assert.ok(plain.type === "ask");
    assert.deepEqual(plain.ask.recommendation, [{ word: "implement", thenMerge: false }]);
    assert.ok(!plain.ask.options?.some((o) => o.commands.some((c) => c.word === "implement" && c.thenMerge)));
    // A review that recommends implementing and merging, or merging, an issue nobody approved for merging asks to implement only.
    const unapprovedRow = { ...issue().row, goal: "review" as const, started: MIRA, approved: null };
    for (const commands of [[{ word: "implement" as const, thenMerge: true }], [{ word: "merge" as const, fullReview: false }]]) {
      const asked = decide(issue({ row: unapprovedRow, reviewDone: true, review: { taskId: 40, recommendation: { text: "Implement it and merge it.", commands } } }));
      assert.ok(asked.type === "ask" && asked.ask.kind === "recommendation");
      assert.deepEqual(asked.ask.recommendation, [{ word: "implement", thenMerge: false }], JSON.stringify(commands));
      assert.match(asked.ask.text, /merge is not approved/, "the text does not leave the review's merge standing");
      assert.ok(!asked.ask.recommendation.some((c) => c.word === "merge"));
      assert.ok(!asked.ask.options?.some((o) => o.commands.some((c) => c.word === "implement" && c.thenMerge)));
    }
  });
});

describe("next() is total", () => {
  test("every combination of the deciding facts gives one of the five variants", () => {
    const goals = [null, "review", "merge"] as const;
    const ciStates = ["pending", "unread", "unreported", "green", "red"] as const;
    let n = 0;
    for (const goal of goals) for (const ci of ciStates) for (let bits = 0; bits < 1 << 9; bits++) {
      const on = (i: number) => (bits & (1 << i)) !== 0;
      const f = pr({
        row: row({ goal, approved: goal === "merge" ? MIRA : null, fullReview: on(0), parts: on(1) ? [{ n: 1, title: "x", source: "review", blocking: true, state: "planned" }] : [] }),
        review: { headAccepted: !on(2), fullCovered: on(3), finalCovered: on(3), reviewDone: on(4), lastReviewTaskId: 1, recommendation: null, recommendationTaskId: null },
        ci: { ...pr().ci, state: ci, transient: on(5), failingRunIds: ["r"], noNewFailures: on(6) ? "unknown" : on(7) },
        merge: { ...pr().merge, mergeable: on(5) ? "conflicting" : "mergeable", ...(on(8) ? { batch: { id: 3, ref: "batch-3" }, place: { in: "car" as const, car: 3, index: 1, of: 1, minutesLeft: null } } : {}) },
        pods: { workspace: !on(6), build: true },
        redMain: on(4) && on(1) ? [{ id: "t" }] : null,
      });
      decide(f);
      decide(issue({
        row: { ...issue().row, goal: goal === "merge" ? "implement" : goal, afterReview: on(6) ? "plan" : null }, reviewDone: on(4),
        implementationPr: on(1) ? { number: 3, state: on(2) ? "closed" : on(3) ? "merged" : "open" } : null, plan: on(5) ? { taskId: 3, rev: 1, head: null, size: "M" } : null,
      }));
      n++;
    }
    assert.ok(n > 1000);
  });
});

describe("a task past its infra retries", () => {
  const FAILED = "2026-11-29T09:00:00.000Z";
  const at = (ms: number) => new Date(Date.parse(FAILED) + ms).toISOString();
  const tries = (infra: number, lastLayer: "cluster" | "runner" = "cluster") => ({ review: { head: "aaa1111", since: null, work: 0, infra, lastLayer, lastEndedAt: FAILED } });
  const hold = (o: { failures?: number; layer?: "cluster" | "runner"; now: string; check?: { healthy: boolean; at: string }; failing?: boolean }) => {
    const failures = o.failures ?? 4;
    const h = queuedHold(task("review", { infraFailures: failures }), pr({
      now: o.now, tries: tries(failures, o.layer), ...(o.check && { layerChecks: { [o.layer ?? "cluster"]: o.check } }), ...(o.failing && { infra: { cluster: FAILED } }),
    }));
    return h === "harness" ? null : h;
  };
  const infraUntil = (h: ReturnType<typeof hold>): number => {
    assert.ok(h?.kind === "infra" && h.detail.until !== undefined, JSON.stringify(h));
    return Date.parse(h.detail.until);
  };

  test("runs again once its layer's check passed after the last failure and its backoff ended, without a deploy", () => {
    const late = at(INFRA_RECHECK_MS - 60_000);
    const before = hold({ now: late, check: { healthy: true, at: at(-60_000) } });
    assert.ok(before?.kind === "infra" && before.ref === "cluster" && before.detail.ends === "check", "a pass from before the failure proves nothing");
    const after = hold({ now: late, check: { healthy: true, at: at(INFRA_RECHECK_MS - 120_000) } });
    assert.notEqual(after?.kind, "infra", JSON.stringify(after));
    const soon = hold({ now: at(60_000), check: { healthy: true, at: at(30_000) } });
    assert.ok(infraUntil(soon) > Date.parse(at(60_000)), "a pass inside the backoff waits for its end");
  });

  test("backs off longer on repeats, up to the hourly re-check", () => {
    const now = at(30_000), check = { healthy: true, at: now };
    const [fourth, fifth, sixth, seventh] = [4, 5, 6, 7].map((failures) => infraUntil(hold({ failures, now, check })));
    assert.ok(fifth! > fourth!);
    assert.equal(sixth, seventh);
    assert.ok(seventh! <= Date.parse(FAILED) + INFRA_RECHECK_MS);
  });

  test("a layer with no check waits the same backoff, and a failing check holds whatever the time", () => {
    const runner = hold({ layer: "runner", now: at(60_000) });
    assert.ok(runner?.kind === "infra" && runner.ref === "runner" && runner.detail.ends === "time", JSON.stringify(runner));
    const checked = infraUntil(hold({ now: at(60_000), check: { healthy: true, at: at(30_000) } }));
    assert.ok(infraUntil(runner) <= checked, "no shorter for a layer with a check");
    assert.ok(infraUntil(runner) < Date.parse(FAILED) + INFRA_RECHECK_MS, "the fourth failure waits less than the hourly re-check");
    assert.notEqual(hold({ layer: "runner", now: at(INFRA_RECHECK_MS + 60_000) })?.kind, "infra");
    const failing = hold({ now: at(24 * INFRA_RECHECK_MS), check: { healthy: false, at: at(24 * INFRA_RECHECK_MS) }, failing: true });
    assert.ok(failing?.kind === "infra" && failing.ref === "cluster", JSON.stringify(failing));
  });

  test("a stop or an outcome after the last failure is not held", () => {
    // The newest end was no infra failure: triesAt leaves no lastLayer.
    const { lastLayer: _, ...ended } = tries(6).review;
    const h = queuedHold(task("review", { infraFailures: 6 }), pr({ now: at(60_000), tries: { review: ended } }));
    assert.ok(h === "harness" || h.kind !== "infra", JSON.stringify(h));
  });
});

describe("a task whose source was over the repo's size limit", () => {
  const MIB = 1024 ** 2;
  const source = (head: string, on: "pr" | "default") => ({ head: "aaa1111", since: null, work: 0, infra: 0, lastSource: { head, on, bytes: 991 * MIB, setting: `source_max_mib:${REPO}` } });

  test("holds on the source-size wait at the same head while the limit is below its size, naming the setting and the limit now", () => {
    const h = queuedHold(task("review"), pr({ tries: { review: source("aaa1111", "pr") }, sourceMaxBytes: 512 * MIB }));
    assert.ok(h !== "harness" && h.kind === "paused" && h.ref === `source-size:${REPO}`, JSON.stringify(h));
    assert.ok(h.detail.by === "source-size" && h.detail.setting === `source_max_mib:${REPO}` && h.detail.limitBytes === 512 * MIB && h.detail.bytes > h.detail.limitBytes, JSON.stringify(h.detail));
    assert.equal(h.until, undefined, "no time ends it");
  });

  test("goes on once the head moved or the limit covers the source", () => {
    const moved = queuedHold(task("review"), pr({ tries: { review: source("bbb2222", "pr") }, sourceMaxBytes: 512 * MIB }));
    assert.ok(moved === "harness" || moved.ref !== `source-size:${REPO}`, JSON.stringify(moved));
    const raised = queuedHold(task("review"), pr({ tries: { review: source("aaa1111", "pr") }, sourceMaxBytes: 2048 * MIB }));
    assert.ok(raised === "harness" || raised.ref !== `source-size:${REPO}`, JSON.stringify(raised));
  });

  test("an issue's task keys on the default branch's head", () => {
    const held = queuedHold(task("implement"), issue({ tries: { implement: source("fff0000", "default") }, sourceMaxBytes: 512 * MIB }));
    assert.ok(held !== "harness" && held.ref === `source-size:${REPO}`, JSON.stringify(held));
    const moved = queuedHold(task("implement"), issue({ tries: { implement: source("fff0000", "default") }, sourceMaxBytes: 512 * MIB, github: { ...issue().github, defaultHead: "eee1111" } }));
    assert.ok(moved === "harness" || moved.ref !== `source-size:${REPO}`, JSON.stringify(moved));
  });

  test("a task that seeds at a head other than the item's is held at its own head, and released when it seeds elsewhere", () => {
    const merged = queuedHold(task("review", { headAtStart: "ccc3333" }), pr({ tries: { review: source("ccc3333", "pr") }, sourceMaxBytes: 512 * MIB }));
    assert.ok(merged !== "harness" && merged.ref === `source-size:${REPO}`, JSON.stringify(merged));
    const other = queuedHold(task("review", { headAtStart: "ddd4444" }), pr({ tries: { review: source("ccc3333", "pr") }, sourceMaxBytes: 512 * MIB }));
    assert.ok(other === "harness" || other.ref !== `source-size:${REPO}`, JSON.stringify(other));
  });

  test("a seed at the default head holds while the mirror has no head or has not moved since the task was queued, and ends when it shows another", () => {
    const at = (defaultHead: string | null) => issue({ tries: { implement: source("fff0000", "default") }, sourceMaxBytes: 512 * MIB, github: { ...issue().github, defaultHead } });
    const held = (defaultHead: string | null) => { const h = queuedHold(task("implement"), at(defaultHead)); return h !== "harness" && h.ref === `source-size:${REPO}`; };
    assert.ok(held(null), "no head read yet");
    assert.ok(held("aaa1111"), "the mirror still shows the head the task was queued at");
    assert.ok(!held("eee1111"), "the mirror moved to another head");
  });

  test("a merge build's default-branch parent holds while the mirror still shows the head the build was queued at", () => {
    const tries = source("ddd0000", "default");
    const held = (defaultHead: string) => {
      const h = queuedHold(task("update"), pr({ tries: { update: { ...tries, lastSource: { ...tries.lastSource, seen: "ccc9999" } } }, sourceMaxBytes: 512 * MIB, github: { ...pr().github, defaultHead } }));
      return h !== "harness" && h.ref === `source-size:${REPO}`;
    };
    assert.ok(held("ccc9999"), "the mirror lags behind the commit the run merged");
    assert.ok(held("ddd0000"), "the mirror shows the refused commit");
    assert.ok(!held("eee1111"), "the default branch moved on");
  });

  test("names the setting in force now, not the one the run ended under", () => {
    const h = queuedHold(task("review"), pr({ tries: { review: source("aaa1111", "pr") }, sourceMaxBytes: 512 * MIB, sourceSetting: "source_max_mib" }));
    assert.ok(h !== "harness" && h.kind === "paused" && h.detail.by === "source-size" && h.detail.setting === "source_max_mib", JSON.stringify(h));
  });
});

describe("a task whose seed AutoCraft's clone could not complete", () => {
  const missing = ["b".repeat(40), "c".repeat(40)];
  const clone = (head: string, on: "pr" | "default") => ({ head: "aaa1111", since: null, work: 0, infra: 0, lastClone: { head, on, missing, lacks: missing.length } });

  test("holds on the clone wait at the refused head, naming the missing objects, with no time", () => {
    const h = queuedHold(task("review"), pr({ tries: { review: clone("aaa1111", "pr") } }));
    assert.ok(h !== "harness" && h.kind === "paused" && h.ref === `clone:${REPO}`, JSON.stringify(h));
    assert.ok(h.detail.by === "clone-incomplete" && h.detail.head === "aaa1111" && h.detail.missing.length === missing.length, JSON.stringify(h.detail));
    assert.equal(h.until, undefined, "no time ends it");
  });

  test("goes on once the task seeds at another commit", () => {
    const moved = queuedHold(task("review"), pr({ tries: { review: clone("bbb2222", "pr") } }));
    assert.ok(moved === "harness" || moved.ref !== `clone:${REPO}`, JSON.stringify(moved));
    const issueMoved = queuedHold(task("implement"), issue({ tries: { implement: clone("fff0000", "default") }, github: { ...issue().github, defaultHead: "eee1111" } }));
    assert.ok(issueMoved === "harness" || issueMoved.ref !== `clone:${REPO}`, JSON.stringify(issueMoved));
  });
});

describe("a task whose toolchain image lacked packages the CI gate installs", () => {
  const lacked = { head: "aaa1111", since: null, work: 0, infra: 0, lastPackages: { toolchain: "rust-stable", image: "rust:1", packages: ["ffmpeg"] } };
  const held = (images?: Record<string, string[]>) => queuedHold(task("review"), pr({ tries: { review: lacked }, ...(images && { toolchainImages: images }) }));

  test("holds on the packages wait while the toolchain's image is the one the run saw, naming the packages, with no time", () => {
    const h = held({ "rust-stable": ["rust:1"] });
    assert.ok(h !== "harness" && h.kind === "paused" && h.ref === `packages:${REPO}`, JSON.stringify(h));
    assert.ok(h.detail.by === "packages" && h.detail.image === "rust:1" && h.detail.packages.includes("ffmpeg"), JSON.stringify(h.detail));
    assert.equal(h.until, undefined, "no time ends it");
  });

  test("keeps holding while any environment still gives the toolchain the image the run saw", () => {
    const h = held({ "rust-stable": ["rust:1", "rust:2"] });
    assert.ok(h !== "harness" && h.kind === "paused" && h.ref === `packages:${REPO}`, JSON.stringify(h));
  });

  test("goes on once no environment gives the toolchain that image, or when no image of the toolchain is known", () => {
    const cases: (Record<string, string[]> | undefined)[] = [{ "rust-stable": ["rust:2"] }, { "rust-stable": ["rust:2", "rust:3"] }, { "node-24": ["node:24"] }, undefined];
    for (const images of cases) {
      const h = held(images);
      assert.ok(h === "harness" || h.ref !== `packages:${REPO}`, JSON.stringify({ images, h }));
    }
  });
});

describe("next(): the pre-merge review and the check of AutoCraft's fix-up", () => {
  const covered = { ...pr().review, finalCovered: true };
  const due = { ...covered, preMerge: { due: true, covered: false } };

  test("the merge waits for the pre-merge review, which starts while CI runs", () => {
    // CI still runs at the head: the review starts now instead of a CI wait.
    const pending = decide(pr({ row: approved(), review: due, ci: { ...pr().ci, state: "pending", running: 2 } }));
    assert.ok(pending.type === "start-task" && pending.task.kind === "review" && pending.task.scope === "pre-merge", JSON.stringify(pending));
    // CI turned green while the review is queued or runs: no merge yet.
    for (const claimed of [true, false]) {
      const live = { pushing: null, readOnly: [{ task: task("review", { scope: "pre-merge" }), claimed }] };
      const n = decide(pr({ row: approved(), review: due, live }));
      assert.notEqual(n.type, "merge", JSON.stringify(n));
      assert.ok(n.type === "done" ? n.state === "working" : n.type === "start-task" || n.type === "wait", JSON.stringify(n));
    }
    // A done pre-merge review covers the head: the merge goes on, and so it does where none is due.
    assert.equal(decide(pr({ row: approved(), review: { ...covered, preMerge: { due: true, covered: true } } })).type, "merge");
    assert.equal(decide(pr({ row: approved(), review: covered })).type, "merge");
  });

  test("AutoCraft's fix-up is checked before the final check and the pre-merge review", () => {
    const fixCheck = { fixTask: 50, parts: [1, 2] };
    const n = decide(pr({ row: approved(), review: { ...pr().review, fixCheck, preMerge: { due: true, covered: false } } }));
    assert.ok(n.type === "start-task" && n.task.kind === "review" && n.task.scope === "fix-check" && !n.task.pushes, JSON.stringify(n));
    assert.deepEqual(n.task.trigger, fixCheck);
  });

  test("a failed-twice question after a fix-up check found a part not made twice holds while the part is planned", () => {
    const parts = [{ n: 1, title: "Null check", source: "review" as const, blocking: true, state: "planned" as const, checkFailed: 2 }];
    const question: Question = {
      id: 3, item: { repo: REPO, number: 7 }, kind: "failed-twice", text: "Fix failed twice", recommendation: [], options: [], state: "open", askedAt: NOW,
      cause: { kind: "failed-twice", head: "aaa1111", task: "fix", taskId: 50, checked: true }, taskId: 50, inbox: [],
    };
    assert.equal(causeHolds(question, pr({ row: approved({ parts }), review: covered, question })), true);
    // A question about the fix's own failed tries goes by its tries, whatever the parts' check count.
    const tries = { ...question, cause: { kind: "failed-twice" as const, head: "aaa1111", task: "fix" as const, taskId: 50 } };
    assert.equal(causeHolds(tries, pr({ row: approved({ parts }), review: covered, question: tries })), false);
    assert.equal(causeHolds(question, pr({ row: approved({ parts: [{ ...parts[0]!, state: "fixed" as const }] }), review: covered, question })), false);
  });
});

describe("next() beside an open question", () => {
  const ASKED = "2026-11-29T09:30:00.000Z";
  const parts = [{ n: 1, title: "Null check", source: "review" as const, blocking: true, state: "planned" as const }];
  const covered = { ...pr().review, finalCovered: true };
  const question = (over: Partial<Question> = {}): Question => ({
    id: 3, item: { repo: REPO, number: 7 }, kind: "decision", text: "Keep the second change?", recommendation: [], options: [],
    cause: { kind: "decision", head: "aaa1111", taskId: 40 }, taskId: 40, askedAt: ASKED, inbox: ["mira"], state: "open", ...over,
  });
  const update = (over: Partial<Task> = {}): Task => task("conflict", { id: 60, requestedBy: MIRA, trigger: { update: "github:mira:1" }, ...over });
  const asking = (n: Next) => n.type === "done" && n.state === "asking";

  test("AutoCraft's own work waits for the answer; a person's pushing work goes on", () => {
    const q = question();
    const at = (over: Partial<PrFacts> = {}) => pr({ row: approved({ parts }), review: covered, question: q, ...over });
    assert.ok(causeHolds(q, at()));
    // Goal work (the planned part's fix) and AutoCraft's own queued pushing task wait.
    assert.ok(asking(decide(at())));
    assert.ok(asking(decide(at({ live: { pushing: { task: update({ requestedBy: null, trigger: {} }), claimed: false }, readOnly: [] } }))));
    // A person's request starts now, and the reducer keeps the question beside it.
    const { id: _id, state: _s, outcome: _o, result: _r, pushedHead: _p, tries: _t, infraFailures: _i, notBefore: _n, sessionId: _se, createdAt: _c, endedAt: _e, ...spec } = update();
    const asked = at({ row: approved({ parts, requests: [spec] }) });
    const started = decide(asked);
    assert.ok(started.type === "start-task" && started.task.kind === "conflict" && started.task.requestedBy?.login === "mira", JSON.stringify(started));
    assert.ok(keptBeside(asked, started));
    // The automatic rule's request waits.
    assert.ok(asking(decide(at({ row: approved({ parts, requests: [{ ...spec, requestedBy: { ...MIRA, login: AUTO_RULE } }] }) }))));
    // A person's read-only request does not start beside the question, and neither does a pushing one while a read-only task
    // of the item is claimed or queued.
    assert.ok(asking(decide(at({ row: approved({ parts, requests: [{ ...spec, kind: "plan", pushes: false }] }) }))));
    for (const claimed of [true, false]) {
      const live = { pushing: null, readOnly: [{ task: task("review", { id: 50 }), claimed }] };
      assert.ok(asking(decide(at({ row: approved({ parts, requests: [spec] }), live }))), `read-only task claimed ${claimed}`);
    }
    // A person's live task goes on as any live task: queued, it waits for its runner; claimed, the item works.
    const queued = at({ live: { pushing: { task: update(), claimed: false }, readOnly: [] } });
    const waits = decide(queued);
    assert.ok(waits.type === "wait" && waits.wait.kind === "runner", JSON.stringify(waits));
    assert.ok(keptBeside(queued, waits));
    const claimed = at({ live: { pushing: { task: update({ state: "running" }), claimed: true }, readOnly: [] } });
    const works = decide(claimed);
    assert.ok(works.type === "done" && works.state === "working");
    assert.ok(keptBeside(claimed, works));
    // A person's request held by the update it was asked after still waits for the answer.
    const after = at({ row: approved({ parts, requests: [{ ...spec, kind: "do", trigger: { afterUpdate: "github:mira:1" } }] }), afterUpdate: { "github:mira:1": { state: "running" } } });
    assert.ok(asking(decide(after)));
  });

  test("a person's push since the question withdraws one asked at the old head and asks the others again at the new head", () => {
    const moved = { ...pr().github, head: "bbb2222" };
    const pushed = (at: string) => ({ ...covered, personPush: { taskId: 60, login: "mira", kind: "conflict" as const, from: "aaa1111", to: "bbb2222", at } });
    // Asked at the old head: AutoCraft's own push keeps it, a person's push after it was asked ends it.
    const q = question();
    assert.ok(causeHolds(q, pr({ row: approved(), github: moved, review: covered, question: q })));
    assert.ok(causeHolds(q, pr({ row: approved(), github: moved, review: pushed("2026-11-29T09:00:00.000Z"), question: q })));
    assert.equal(causeHolds(q, pr({ row: approved(), github: moved, review: pushed("2026-11-29T09:45:00.000Z"), question: q })), false);
    // A cause with no head that still holds is asked again, its text naming the push and the new head.
    const free = question({ cause: { kind: "decision", head: null, taskId: 40 } });
    const facts = (q: Question, at: string) => pr({ row: approved(), github: moved, review: pushed(at), question: q });
    assert.ok(asking(decide(facts(free, "2026-11-29T09:00:00.000Z"))));
    const again = decide(facts(free, "2026-11-29T09:45:00.000Z"));
    assert.ok(again.type === "ask", JSON.stringify(again));
    assert.match(again.ask.text, /mira's conflict task pushed bbb2222.*the head is now bbb2222/);
    assert.ok(again.ask.text.endsWith(free.text));
    assert.deepEqual(again.ask.cause, free.cause);
    // Asked again after a later push, the earlier sentence is replaced, not stacked.
    const second = question({ ...free, text: again.ask.text, askedAt: "2026-11-29T09:46:00.000Z" });
    const third = decide(facts(second, "2026-11-29T09:55:00.000Z"));
    assert.ok(third.type === "ask");
    assert.equal(third.ask.text.match(/Since this was asked/g)?.length, 1);
    assert.ok(third.ask.text.endsWith(free.text));
    // The question asked again after the push is not asked a third time for it.
    assert.ok(asking(decide(facts(question({ ...second, askedAt: "2026-11-29T09:56:00.000Z" }), "2026-11-29T09:55:00.000Z"))));
  });
});

describe("next(): AutoCraft's change for a person's answer to the review's recommendation", () => {
  // A full review (task 10) at aaa1111 listed parts 1, 3 (blocking) and 4 and recommended fixing them, then merging. MIRA answered
  // that question with her own instruction: push `do` task 11 made it at bbb2222.
  const head = "bbb2222";
  const listed = (): ItemRow["parts"] => [
    { n: 1, title: "The flag is misnamed", source: "review", blocking: false, taskId: 10, state: "listed" },
    { n: 3, title: "Drops the last row", source: "review", blocking: true, class: "regression", taskId: 10, state: "listed" },
    { n: 4, title: "No test for the empty table", source: "review", blocking: false, taskId: 10, state: "listed" },
  ];
  const rec = { text: "Recommends fix 1, 3, 4, then merge.", commands: [{ word: "fix" as const, parts: [1, 3, 4] }, { word: "merge" as const, fullReview: false }] };
  const full = task("review", { id: 10, scope: "full", state: "done", outcome: "replied", result: { summary: "Three findings.", recommendation: rec }, createdAt: "2026-11-29T09:10:00.000Z", endedAt: "2026-11-29T09:20:00.000Z" });
  const answered = task("do", {
    id: 11, scope: "push", state: "done", outcome: "pushed", pushedHead: head, requestedBy: MIRA, instruction: "Rename the flag, keep the last row and add the test.",
    trigger: { questionId: 5, parts: [1, 3, 4] }, createdAt: "2026-11-29T09:40:00.000Z", endedAt: "2026-11-29T09:45:00.000Z",
  });
  const edges = [{ from: "aaa1111", to: head }];
  const at = (r: ItemRow, tasks: Task[], live: PrFacts["live"] = { pushing: null, readOnly: [] }) =>
    pr({ row: r, live, review: reviewFacts(r, head, tasks, edges), github: { ...pr().github, head }, ci: { ...pr().ci, head } });
  /** The fix-check next() starts for the `do`, ended with these findings: the row after it and the done check. */
  const checked = (r: ItemRow, findings: NonNullable<TaskResult["findings"]>): { row: ItemRow; check: Task } => {
    const n = decide(at(r, [full, answered]));
    assert.ok(n.type === "start-task" && n.task.kind === "review" && n.task.scope === "fix-check", JSON.stringify(n));
    const check = task("review", { id: 12, scope: "fix-check", state: "running", headAtStart: head, trigger: n.task.trigger, createdAt: "2026-11-29T09:50:00.000Z" });
    const result: TaskResult = { summary: "Checked.", ...(findings.length && { findings }) };
    const it = applyIntent(r, { item: r.item, at: NOW, kind: "run-ended", taskId: check.id, runId: 1 },
      { facts: at(r, [full, answered], { pushing: null, readOnly: [{ task: check, claimed: true }] }), task: check, end: { end: "outcome", outcome: "replied", result } });
    return { row: it.row, check: { ...check, state: "done", outcome: "replied", result, endedAt: NOW } };
  };

  test("on goal review, the change is checked and the question asks only what is still open, not the review's words again", () => {
    const r = row({ goal: "review", started: MIRA, acceptedHead: head, parts: listed() });
    const first = decide(at(r, [full, answered]));
    assert.ok(!(first.type === "ask" && first.ask.text === rec.text), "the review's recommendation is not asked again after the change it answered");
    assert.ok(first.type === "start-task" && first.task.kind === "review" && first.task.scope === "fix-check" && !first.task.pushes, JSON.stringify(first));
    assert.deepEqual(first.task.trigger, { fixTask: 11, parts: [1, 3, 4], doHead: head });

    // The check finds part 3 not made: 1 and 4 are fixed at the push, 3 stays as it was, and the question asks to fix only 3.
    const missed = checked(r, [{ title: "Still drops the last row", detail: "the guard is not there", blocking: true, part: 3 }]);
    const state = (n: number) => missed.row.parts.find((p) => p.n === n);
    assert.deepEqual([state(1)?.state, state(1)?.fixedAt, state(4)?.state, state(4)?.fixedAt], ["fixed", head, "fixed", head]);
    assert.equal(state(3)?.state, "listed", "a part the person's change left out is not planned again on its own");
    assert.equal(state(3)?.checkFailed, undefined);
    assert.match(state(3)?.notMade ?? "", /guard/);
    const asked = decide(at(missed.row, [full, answered, missed.check]));
    assert.ok(asked.type === "ask" && asked.ask.kind === "recommendation", JSON.stringify(asked));
    assert.notEqual(asked.ask.text, rec.text);
    assert.match(asked.ask.text, /Fixed: part 1, 4/);
    assert.deepEqual(asked.ask.recommendation, [{ word: "fix", parts: [3] }]);

    // A check that finds every part made asks to merge.
    const clean = checked(r, []);
    assert.ok(clean.row.parts.every((p) => p.state === "fixed" && p.fixedAt === head));
    const merge = decide(at(clean.row, [full, answered, clean.check]));
    assert.ok(merge.type === "ask" && merge.ask.kind === "recommendation", JSON.stringify(merge));
    assert.deepEqual(merge.ask.recommendation.map((c) => c.word), ["merge"]);
  });

  test("on an approved merge, the change is checked and the merge steps go on with no question", () => {
    const r = row({ goal: "merge", started: MIRA, approved: { ...MIRA, at: "2026-11-29T09:30:00.000Z" }, acceptedHead: head, parts: listed() });
    const first = decide(at(r, [full, answered]));
    assert.ok(first.type === "start-task" && first.task.scope === "fix-check", JSON.stringify(first));
    const clean = checked(r, []);
    const after = decide(at(clean.row, [full, answered, clean.check]));
    assert.notEqual(after.type, "ask", JSON.stringify(after));
    assert.ok(after.type === "start-task" && after.task.kind === "review" && after.task.scope === "pre-merge", JSON.stringify(after));
  });
});
