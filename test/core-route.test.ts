import { test } from "node:test";
import assert from "node:assert/strict";
import { aheadOf, queuedCandsOf, claimClass, claimOrder, ownRunner, type AheadView, passRouter, placeIn, slotBudgetOf, type SlotBudget, pendingOf, reasonText, routeOn, routeRunnable, runnerReasons, viewFor, routeTasks, runnerRoute, talkOf, readerRoom, nearQuota, type LiveRunLane, type RouteCand, type RouteView } from "../src/runner/core-route.ts";
import { waitLine } from "../src/item/line.ts";
import { takesEverything } from "../src/remote/interactive-slots.ts";
import { rng, type Rng } from "./sim/generate.ts";
import { AUTO_RULE, itemId, type ItemRow } from "../src/item/contract.ts";
import { taskRoute } from "../src/item/next.ts";
import type { Task, TaskKind } from "../src/task/contract.ts";
import type { RunnerRow, UserSettings } from "../src/data/runners/types.ts";
import { DEFAULT_SCORE_CTX, schedBand } from "../src/sched/score.ts";
import { poolTakes } from "../src/item/facts.ts";
import type { EnvRecord } from "../src/data/build/index.ts";

const NOW = Date.parse("2026-11-29T18:00:00Z");
const T = new Date(NOW).toISOString();
const by = (login: string) => ({ login, at: T, via: "github" as const });

const runner = (login: string, o: Partial<RunnerRow> = {}): RunnerRow => ({
  tokenId: login.length * 100 + (o.tokenId ?? 0), login, role: "maintainer", label: null, machine: null, helperVersion: null, createdAt: T, expiresAt: "2027-01-01T00:00:00Z",
  canAgent: true, canAnswer: true, readiness: "ready", until: null, reason: null, harness: "claude", models: { top: "claude-opus-4", mid: "claude-sonnet-4", small: "claude-haiku-4" },
  reserve: null, usage: null, reportedAt: NOW - 10_000, slots: 4, busy: 0, lastError: null, idleClaimAt: NOW - 5_000, idleTiers: null, loginRenewsAt: null,
  interactiveLane: true, maxCalls: 64, leased: 0, yielding: 0, ownLaneLeased: 0, beatAt: null, ...o,
});
const settings = (o: Partial<UserSettings> = {}): UserSettings => ({
  reserve: { fiveHour: 20, weekly: 20 }, repos: [], interactiveSlots: null, manualOnly: false, skipTasks: [], taskItems: "all", runnerPrivate: false,
  fixRedMain: false, fixRedMainRepos: [], ...o,
});
const view = (runners: RunnerRow[], set: Record<string, Partial<UserSettings>> = {}, pending: Record<string, number> = {}): RouteView => ({
  snapshot: {
    at: NOW, runners, settings: new Map(Object.entries(set).map(([l, s]) => [l, settings(s)])), cooled: new Map(), denied: new Set(),
    leasedByLogin: new Map(runners.map((r) => [r.login, { leased: r.leased, interactive: 0, bound: 0, asks: 0 }])), started: { live: [], prs: [] },
  },
  accepted: { top: ["opus"], mid: ["sonnet"], small: ["haiku"] }, pending: new Map(Object.entries(pending)), interactivePending: new Map(), now: NOW,
});
const row = (n: number, o: Partial<ItemRow> = {}): ItemRow => ({
  item: { repo: "app", number: n }, kind: "pr", state: "waiting", goal: "merge", fullReview: false, started: by("mira"), approved: by("mira"),
  acceptedHead: "h", seenHead: "h", weight: 5, parts: [], authorAsk: null, requests: [], mergeQueued: null, mergeStarted: null, mergeRefused: null,
  triesSince: null, wait: null, parked: null, prNumber: null, redMain: null, ignored: [], carry: null, afterReview: null, version: 1, updatedAt: T, ...o,
});
const auto = { started: by(AUTO_RULE), approved: by(AUTO_RULE) };
const task = (id: number, kind: TaskKind, o: Partial<Task> = {}): Task => ({
  id, item: { repo: "app", number: id }, kind, scope: kind === "review" ? "full" : null, pushes: kind !== "review", instruction: null, trigger: {} as Task["trigger"],
  requestedBy: null, headAtStart: "h", state: "queued", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: null,
  createdAt: T, endedAt: null, ...o,
});
const routed = (v: RouteView, ...xs: { task: Task; row: ItemRow }[]) => Object.fromEntries([...routeTasks(v, xs)].map(([id, r]) => [id, r.login]));

test("a runner takes a task only while it can run it: a maintainer's, claiming, with the task's models and a free slot", () => {
  const review = { task: task(1, "review"), row: row(1) };
  assert.deepEqual(routed(view([runner("mira")]), review), { 1: "mira" });
  // Each of these leaves the approver's runner out, and the wait names why.
  const cases: [Partial<RunnerRow>, string][] = [
    [{ models: { mid: "claude-sonnet-4" } }, "no-model"],
    [{ idleClaimAt: NOW - 10 * 60_000, beatAt: null }, "not-ready"],
    [{ readiness: "quota-held" }, "quota-held"],
    [{ loginRenewsAt: NOW + 10 * 60_000 }, "login-refresh"],
    [{ slots: 2, leased: 1 }, "busy"],
    [{ reportedAt: NOW - 60 * 60_000 }, "offline"],
  ];
  for (const [o, why] of cases) {
    const v = view([runner("mira", o)]);
    assert.deepEqual(routed(v, review), {}, why);
    assert.deepEqual([runnerRoute(v, { row: review.row, repo: "app", kind: "review" }).ready, runnerRoute(v, { row: review.row, repo: "app", kind: "review" }).why], [false, why]);
  }
  // A viewer's runner takes nothing, even work it opted in for.
  assert.deepEqual(routed(view([runner("lee", { role: "viewer" })]), { task: task(2, "review"), row: row(2, auto) }), {});
  // A pushing task also needs the push check's model on the same login.
  assert.deepEqual(routed(view([runner("lee", { models: { mid: "claude-sonnet-4" } })]), { task: task(3, "fix"), row: row(3, auto) }), {});
});

test("the reviews that hold an approved PR's merge, before it and of AutoCraft's fix-ups, take the approved lane; the post-merge review does not", () => {
  const post = task(1, "review", { scope: "post-merge" });
  const notApproved = row(1, { approved: null, goal: "review" });
  for (const scope of ["pre-merge", "fix-check"] as const) {
    const t = task(1, "review", { scope });
    assert.ok(claimClass(t, row(1)) < claimClass(post, row(1)), `${scope} is claimed before the post-merge review`);
    assert.ok(schedBand(t, row(1)) > schedBand(post, row(1)), `${scope} ranks above the post-merge review`);
    assert.ok(schedBand(t, row(1)) > schedBand(t, notApproved), `${scope} of a PR not approved for merge`);
  }
});

test("slots count every lease and every task bound to the login that has no lease yet", () => {
  // Four slots less the fast lane: three. One leased call (any call, a Discord one too) and one bound run leave one.
  const v = view([runner("mira", { leased: 1 })], {}, { mira: 1 });
  assert.deepEqual(routed(v, { task: task(1, "review"), row: row(1) }, { task: task(2, "review"), row: row(2) }), { 1: "mira" });
  // Max calls at once caps it too.
  const capped = view([runner("mira", { maxCalls: 1 })], {}, { mira: 1 });
  assert.deepEqual(routed(capped, { task: task(1, "review"), row: row(1) }), {});
});

test("a person's task goes past background calls on a runner's slots; automatic work waits for a free slot", () => {
  // One slot beside the fast lane, held by a background call (a self-eval, a duplicate check), and a small call in the fast lane.
  const v = () => view([runner("mira", { slots: 2, leased: 2, yielding: 2 })]);
  const theirs = { task: task(1, "review"), row: row(1) };
  const automatic = { task: task(2, "review"), row: row(2, auto) };
  assert.deepEqual(routed(v(), theirs, automatic), { 1: "mira" });
  assert.equal(runnerRoute(v(), { row: theirs.row, repo: "app", kind: "review" }).ready, true);
  assert.deepEqual(routed(v(), automatic), {});
  // Only the background calls give way: a slot held by a task's bound call does not.
  assert.deepEqual(routed(view([runner("mira", { slots: 2, leased: 2, yielding: 1 })]), theirs), {});
});

test("with strict people-first on, approved work takes a shared runner before heavier automatic work", () => {
  const v = { ...view([runner("mira", { slots: 2 })]), score: { ...DEFAULT_SCORE_CTX, strict: true } };
  const theirs = { task: task(1, "review"), row: row(1, { weight: 2 }) };
  const automatic = { task: task(2, "review"), row: row(2, { ...auto, weight: 10 }) };
  assert.deepEqual(routed(v, automatic, theirs), { 1: "mira" });
});

test("with strict people-first off the score orders people's and automatic work together: the heavier first, a lighter task that waited past its aging bound before it, and never past an urgent one", () => {
  const v = () => ({ ...view([runner("mira", { slots: 2 })]), score: { ...DEFAULT_SCORE_CTX, strict: false } });
  const theirs = { task: task(1, "review"), row: row(1, { weight: 2 }) };
  const automatic = { task: task(2, "review"), row: row(2, { ...auto, weight: 6 }) };
  assert.deepEqual(routed(v(), theirs, automatic), { 2: "mira" });
  // In a weight tier a weight-2 task passes a fresh weight-6 one after (6/2 - 1) τ (one hour by default) of waiting.
  const waited = { task: task(1, "review", { createdAt: new Date(NOW - 2 * 3600_000 - 60_000).toISOString() }), row: row(1, { ...auto, weight: 2 }) };
  assert.deepEqual(routed(v(), automatic, waited), { 1: "mira" });
  const notYet = { ...waited, task: task(1, "review", { createdAt: new Date(NOW - 2 * 3600_000 + 60_000).toISOString() }) };
  assert.deepEqual(routed(v(), automatic, notYet), { 2: "mira" });
  const urgent = { task: task(2, "review"), row: row(2, { ...auto, weight: 10 }) };
  const longWaited = { ...waited, task: task(1, "review", { createdAt: new Date(NOW - 48 * 3600_000).toISOString() }) };
  assert.deepEqual(routed(v(), urgent, longWaited), { 2: "mira" });
});

test("the merge path claims first in people's work, and people's work before the automatic merge rule's", () => {
  const waits = { state: "waiting" as const, wait: { kind: "runner" as const, ref: "repo:app" as const, since: T, detail: { task: "review" as const } } };
  const review = { task: task(1, "review"), row: row(1, { goal: "review", approved: null, weight: 10, ...waits }) };
  const conflict = { task: task(2, "conflict"), row: row(2, { weight: 2, ...waits }) };
  const ruleConflict = { task: task(3, "conflict"), row: row(3, { ...auto, weight: 2, ...waits }) };
  const one = () => view([runner("lee", { slots: 2 })]);
  assert.deepEqual(routed(one(), review, conflict), { 2: "lee" });
  assert.deepEqual(routed(one(), review, ruleConflict), { 1: "lee" });
  assert.deepEqual(routed(view([runner("lee", { slots: 3 })]), review, ruleConflict, conflict), { 1: "lee", 2: "lee" });
  // The state lines agree: the review reads the hold the conflict leaves it, and so does a new review of an item as heavy.
  const a = aheadOf(one(), [review, conflict]);
  const routeOf = (id: number, r: ItemRow, kind: TaskKind) => runnerRoute(viewFor(a, `app#${id}`, r), { row: r, repo: "app", kind }).ready;
  assert.deepEqual([routeOf(2, conflict.row, "conflict"), routeOf(1, review.row, "review"), routeOf(9, row(9, { goal: "review", approved: null, weight: 10 }), "review")], [true, false, false]);
});

test("approved work binds to a shared runner first and to the approver's runner only when no shared runner has room", () => {
  const review = { task: task(1, "review"), row: row(1) };
  const set = { mira: { manualOnly: true } };
  const v = (lee: Partial<RunnerRow> = {}, mira: Partial<RunnerRow> = {}) => view([runner("mira", mira), runner("lee", lee)], set);
  assert.deepEqual(routed(v(), review), { 1: "lee" });
  assert.deepEqual(runnerRoute(v(), { row: review.row, repo: "app", kind: "review" }), { first: null, ready: true });
  // Lee's slots are all taken: the approver's runner takes it at once.
  assert.deepEqual(routed(v({ slots: 2, leased: 1 }), review), { 1: "mira" });
  // Both busy: the wait names the approver's runner and says the shared ones are busy too.
  const both = runnerRoute(v({ slots: 2, leased: 1 }, { slots: 2, leased: 1 }), { row: review.row, repo: "app", kind: "review" });
  assert.deepEqual([both.ready, both.first, both.shared], [false, "mira", true]);
  // A shared runner takes a review of its own user's PR first, like any other review.
  assert.deepEqual(routed(v(), review), { 1: "lee" });
  // A self-approved PR whose only runner is its author's takes the review there; when its slots are taken the wait names that runner as busy.
  const solo = (o: Partial<RunnerRow> = {}) => view([runner("mira", o)], set);
  assert.deepEqual(routed(solo(), review), { 1: "mira" });
  const waits = runnerRoute(solo({ slots: 2, leased: 1 }), { row: review.row, repo: "app", kind: "review" });
  assert.deepEqual([waits.ready, waits.first, waits.why], [false, "mira", "busy"]);
  // A task a person asked for goes to the shared runner first as well.
  assert.deepEqual(routed(v(), { task: task(2, "fix", { requestedBy: by("mira") }), row: row(2, auto) }), { 2: "lee" });
});

test("opted-in runners go by My tasks per kind, the item choice and Manual only; Fix red main covers every task of the red-main PR", () => {
  const auto3 = (kind: TaskKind) => ({ task: task(3, kind), row: row(3, auto) });
  const lee = [runner("lee")];
  assert.deepEqual(routed(view(lee, { lee: { skipTasks: ["fixup"] } }), auto3("review")), { 3: "lee" });
  assert.deepEqual(routed(view(lee, { lee: { skipTasks: ["fixup"] } }), auto3("ci-fix")), {});
  // Started items only: the automatic rule's work is nobody's started work; a person's is.
  assert.deepEqual(routed(view(lee, { lee: { taskItems: "started" } }), auto3("review")), {});
  assert.deepEqual(routed(view([runner("lee")], { lee: { taskItems: "started" } }), { task: task(4, "review"), row: row(4, { started: by("mira"), approved: by("mira") }) }), { 4: "lee" });
  // Only mine: an item someone else approved is not theirs.
  assert.deepEqual(routed(view([runner("lee")], { lee: { taskItems: "mine" } }), { task: task(4, "review"), row: row(4) }), {});
  assert.equal(runnerRoute(view(lee, { lee: { manualOnly: true } }), { row: row(3, auto), repo: "app", kind: "review" }).why, "manual-only");
  const red = (kind: TaskKind) => ({ task: task(5, kind), row: row(5, { ...auto, redMain: [{ id: "t", check: "test" }] }) });
  const fixer = { lee: { manualOnly: true, skipTasks: ["review", "fixup"], fixRedMain: true } };
  for (const kind of ["review", "ci-fix", "conflict"] as const) assert.deepEqual(routed(view(lee, fixer), red(kind)), { 5: "lee" }, kind);
  assert.deepEqual(routed(view(lee, fixer), auto3("review")), {});
});

test("a person's do goes to shared runners first: a question to another user's free Interactive slot, a change to a runner that takes fix-ups, in one of its slots", () => {
  const ask = (scope: "read-only" | "push", quiet = false) => ({ task: task(1, "do", { scope, pushes: scope === "push", requestedBy: by("mira") }), row: row(1), quiet });
  const offline = runner("mira", { reportedAt: NOW - 60 * 60_000 });
  const v = () => view([offline, runner("lee"), runner("ola")], { lee: { interactiveSlots: 1 } });
  const r = routeTasks(v(), [ask("read-only")]).get(1);
  assert.deepEqual([r?.login, r?.interactive], ["lee", true]);
  assert.deepEqual(routeTasks(v(), [ask("push")]).get(1), { login: "lee", ownLane: false });
  // Two changes do not both go to one shared runner with one free slot: the second waits for room.
  const two = [1, 2].map((n) => ({ task: task(n, "do", { scope: "push", pushes: true, requestedBy: by("mira") }), row: row(n) }));
  assert.deepEqual(routed(view([offline, runner("lee", { slots: 2 })]), ...two), { 1: "lee" });
  // A runner that cannot lease the turns, or does not run the lane, is no room for a question; nor one whose settings leave the item out.
  for (const [o, set] of [[{ harness: "codex" }, {}], [{ interactiveLane: false }, {}], [{}, { manualOnly: true }], [{}, { repos: ["other"] }]] as [Partial<RunnerRow>, Partial<UserSettings>][])
    assert.equal(routeTasks(view([offline, runner("lee", o)], { lee: { interactiveSlots: 1, ...set } }), [ask("read-only")]).get(1), undefined, JSON.stringify([o, set]));
  // A change needs Fix-up work among the runner's tasks; the Fix red main opt-in does not bring it.
  assert.equal(routeTasks(view([offline, runner("lee")], { lee: { skipTasks: ["fixup"] } }), [ask("push")]).get(1), undefined);
  const red = { ...ask("push"), row: row(1, { redMain: [] }) };
  assert.equal(routeTasks(view([offline, runner("lee")], { lee: { manualOnly: true, fixRedMain: true } }), [red]).get(1), undefined);
  // Ready or not, the sender's own runner comes second.
  const ready = routeTasks(view([runner("mira"), runner("lee")], { lee: { interactiveSlots: 1 } }), [ask("read-only")]).get(1);
  assert.deepEqual([ready?.login, ready?.interactive], ["lee", true]);
  assert.deepEqual(routeTasks(view([runner("mira"), runner("lee")], { lee: { manualOnly: true } }), [ask("push")]).get(1), { login: "mira", ownLane: true });
  assert.equal(routeTasks(v(), [ask("read-only", true)]).get(1), undefined);
  // Unset Interactive slots take questions on a shared runner (its settings take everything), not on one that takes only some repos.
  const shared = routeTasks(view([offline, runner("ola")]), [ask("read-only")]).get(1);
  assert.deepEqual([shared?.login, shared?.interactive], ["ola", true]);
  assert.equal(routeTasks(view([offline, runner("ola")], { ola: { repos: ["app"] } }), [ask("read-only")]).get(1), undefined);
  assert.equal(routeTasks(view([offline, runner("ola", { role: "operator" })], { ola: { repos: ["app"] } }), [ask("read-only")]).get(1), undefined, "an operator's default slot serves Discord calls only");
  // The composer's state says the same, and a full Interactive lane reads busy.
  assert.equal(talkOf(v(), "mira", "app", { quiet: false, ahead: 0 }).state, "opted-in");
  assert.equal(talkOf(view([offline, runner("ola")]), "mira", "app", { quiet: false, ahead: 0 }).state, "opted-in");
  assert.equal(talkOf(view([offline, runner("ola")], { ola: { repos: ["app"] } }), "mira", "app", { quiet: false, ahead: 0 }).state, "none");
  const full = v();
  full.interactivePending.set("lee", 1);
  full.interactivePending.set("ola", 1);
  assert.deepEqual(talkOf(full, "mira", "app", { quiet: false, ahead: 2 }), { state: "busy", ahead: 2, changes: true });
  assert.equal(routeTasks(full, [ask("read-only")]).get(1), undefined);
});

test("a task job's login takes its task only with room and settings that fit, and a fallback runner gives way to a shared one with room", () => {
  // Mira approved the review and her runner is Manual only (a fallback); Lee's takes every repo and task; Ola's takes only lib.
  const review = { task: task(1, "review"), row: row(1) };
  const v = (lee: Partial<RunnerRow> = {}) => view([runner("mira"), runner("lee", lee), runner("ola")], { mira: { manualOnly: true }, ola: { repos: ["lib"] } });
  assert.equal(routeOn(v(), review, "lee")?.login, "lee");
  assert.equal(routeOn(v(), review, "mira"), null, "the approver's runner gives way while a shared runner has room");
  assert.equal(routeOn(v(), review, "ola"), null, "its settings leave the repo out");
  assert.equal(routeOn(v(), review, "nobody"), null, "a login with no runner");
  // Lee's slots are all taken: the job bound to Lee does not claim, and the approver's runner takes it.
  assert.equal(routeOn(v({ slots: 2, leased: 1 }), review, "lee"), null, "no room");
  assert.equal(routeOn(v({ slots: 2, leased: 1 }), review, "mira")?.login, "mira");
  // Automatic work never falls back: Mira's Manual only runner does not take it, room or not.
  assert.equal(routeOn(v({ slots: 2, leased: 1 }), { task: task(2, "review"), row: row(2, auto) }, "mira"), null);
});

test("one review's passes spread over the opted-in runners with room, and fall back to the review's runner on a tier it offers", () => {
  const review = task(1, "review");
  const route = passRouter(view([runner("ana"), runner("ben")]), review, row(1, auto), "ana");
  const logins = Array.from({ length: 6 }, () => route("small")?.login);
  assert.deepEqual(new Set(logins), new Set(["ana", "ben"]), "each pass counts against the room of the next");

  // No opted-in runner has room: the pass queues for the review's own runner, on the smallest tier above its own it offers.
  const busy = passRouter(view([runner("ana", { models: { top: "claude-opus-4", mid: "claude-sonnet-4" }, slots: 1, leased: 1 }), runner("cy")], { cy: { manualOnly: true } }), review, row(1, auto), "ana");
  assert.deepEqual(busy("small"), { login: "ana", tier: "mid" });

  // The review's own runner that cannot take calls gets no pass: none is queued for a runner that would give it back.
  const cy = runner("cy");
  const cannot: [Partial<RunnerRow>, string][] = [
    [{ loginRenewsAt: NOW + 10 * 60_000 }, "its login renews"],
    [{ readiness: "login-refresh", until: new Date(NOW + 10 * 60_000).toISOString() }, "login-refresh"],
    [{ readiness: "quota-held", until: new Date(NOW + 10 * 60_000).toISOString() }, "quota-held"],
    [{ reportedAt: NOW - 60 * 60_000 }, "offline"],
  ];
  for (const [o, why] of cannot) {
    const route = passRouter(view([runner("ana", o), cy], { cy: { manualOnly: true } }), review, row(1, auto), "ana");
    assert.equal(route("top"), null, why);
  }
  // A full own runner still takes it: a slot frees in time.
  const full = passRouter(view([runner("ana", { slots: 2, leased: 1 }), cy], { cy: { manualOnly: true } }), review, row(1, auto), "ana");
  assert.deepEqual(full("top"), { login: "ana", tier: "top" });
});

// ---- the routing invariant over generated worlds -----------------------------------------------------------------------------

/** A copy of a view whose claims can be counted without touching the original. */
const copyView = (v: RouteView): RouteView => ({ ...v, pending: new Map(v.pending), interactivePending: new Map(v.interactivePending) });

/**
 * One pass's invariant: no task held by anything but the runner wait is bound, and no task that waits for a runner stays unbound
 * while a runner that may take it has room once the pass's claims of claimable tasks are counted (routing it alone would bind it).
 */
function routingBreaks(v0: RouteView, cands: RouteCand[], runnable: ReadonlySet<number>, routes: ReadonlyMap<number, { login: string; ownLane: boolean; interactive?: true }>): string[] {
  const out: string[] = [];
  const after = copyView(v0);
  for (const [id, r] of routes) {
    const key = r.login.toLowerCase();
    if (!runnable.has(id)) out.push(`task ${id} is bound to ${r.login} though its hold is not the runner wait`);
    else if (r.interactive) after.interactivePending.set(key, (after.interactivePending.get(key) ?? 0) + 1);
    else if (!r.ownLane) after.pending.set(key, (after.pending.get(key) ?? 0) + 1);
  }
  for (const c of cands) {
    if (!runnable.has(c.task.id) || routes.has(c.task.id)) continue;
    const alone = routeTasks(explicitSlots(copyView(after)), [c]);
    if (alone.size) out.push(`task ${c.task.id} (${c.task.kind}/${c.task.scope ?? "-"}, ${c.task.requestedBy?.login ?? c.row.approved?.login ?? "nobody"}'s) stays unbound while ${alone.get(c.task.id)!.login}'s runner has room`);
  }
  return out;
}

/**
 * The view with every user's Interactive slots for questions written out as the spec reads them (docs/dashboard-spec.md: set above
 * 0, or unset on a runner whose settings take everything), so an unset number the routing reads otherwise shows as a break.
 */
function explicitSlots(v: RouteView): RouteView {
  const set = new Map(v.snapshot.settings);
  for (const login of new Set(v.snapshot.runners.map((r) => r.login.toLowerCase()))) {
    const st = set.get(login) ?? settings();
    set.set(login, { ...st, interactiveSlots: st.interactiveSlots ?? (takesEverything(st) ? 1 : 0) });
  }
  return { ...v, snapshot: { ...v.snapshot, settings: set } };
}

/**
 * Each login's answer (runnerReasons) against what routing does: routing a task alone over a view binds it exactly when some login
 * takes it there, and to one of those; checked before the pass and, for the tasks it left out, after its claims.
 */
function reasonBreaks(v0: RouteView, cands: RouteCand[], runnable: ReadonlySet<number>, routes: ReadonlyMap<number, { login: string; ownLane: boolean; interactive?: true }>): string[] {
  const out: string[] = [];
  const after = copyView(v0);
  for (const [, r] of routes) {
    const key = r.login.toLowerCase();
    if (r.interactive) after.interactivePending.set(key, (after.interactivePending.get(key) ?? 0) + 1);
    else if (!r.ownLane) after.pending.set(key, (after.pending.get(key) ?? 0) + 1);
  }
  const check = (v: RouteView, c: RouteCand, when: string) => {
    const takers = new Set(runnerReasons(v, c).filter((x) => x.takes).map((x) => x.login.toLowerCase()));
    const alone = routeTasks(copyView(v), [c]).get(c.task.id);
    if (!alone && takers.size) out.push(`${when}: task ${c.task.id} (${c.task.kind}/${c.task.scope ?? "-"}) stays unbound while ${[...takers].join(", ")} take it`);
    if (alone && !takers.has(alone.login.toLowerCase())) out.push(`${when}: task ${c.task.id} (${c.task.kind}/${c.task.scope ?? "-"}) binds to ${alone.login}, whose answer does not take it`);
  };
  for (const c of cands) {
    if (!runnable.has(c.task.id)) continue;
    check(v0, c, "before the pass");
    if (!routes.has(c.task.id)) check(after, c, "after the pass");
  }
  return out;
}

/** The composer's state for each asker of a question: never "none" while a shared runner's Interactive slot or their own runner could take it. */
function talkBreaks(v: RouteView, cands: RouteCand[]): string[] {
  const out: string[] = [];
  for (const { task, row, quiet } of cands) {
    if (task.kind !== "do" || !task.requestedBy) continue;
    const o = { quiet: quiet ?? false, ahead: 0, row };
    const shown = talkOf(v, task.requestedBy.login, task.item.repo, o).state, spec = talkOf(explicitSlots(v), task.requestedBy.login, task.item.repo, o).state;
    if (shown !== spec) out.push(`${task.requestedBy.login} on ${task.item.repo}#${task.item.number} reads "${shown}" while a runner reads "${spec}"`);
  }
  return out;
}

const LOGINS = ["mira", "lee", "dylan", "ben"] as const;
const REPOS = ["app", "lib"] as const;
const KINDS: { kind: TaskKind; scope: Task["scope"] }[] = [
  { kind: "review", scope: "full" }, { kind: "review", scope: "final" }, { kind: "review", scope: "delta" }, { kind: "review", scope: "issue" },
  { kind: "review", scope: "post-merge" }, { kind: "review", scope: "pre-merge" }, { kind: "review", scope: "fix-check" }, { kind: "fix", scope: null }, { kind: "ci-fix", scope: null }, { kind: "conflict", scope: null },
  { kind: "implement", scope: null }, { kind: "plan", scope: null },
];
const some = <T,>(r: Rng, xs: readonly T[], p: number): T[] => xs.filter(() => r.chance(p));
/** Askers of a `do`: the runners' users, and one with no Task Runner. */
const ASKERS = [...LOGINS, "jem"] as const;

/**
 * A random world: runners with their own Max calls at once and their users' settings (Manual only, My repos, My tasks, the item choice,
 * Interactive slots set or not), roles, readiness, models, leases, cached write permissions and bound runs; queued tasks of every
 * kind, approved, started, asked for or automatic, and people's `do` tasks (changes and questions, some on quiet pull requests,
 * some by a person with no Task Runner), with weights, of which some wait for something other than a runner.
 */
function randomWorld(seed: number): { v: RouteView; callless: RouteView; cands: RouteCand[]; runnable: Set<number> } {
  const r = rng(seed);
  const runners: RunnerRow[] = [];
  const set: Record<string, Partial<UserSettings>> = {}, runs: LiveRunLane[] = [];
  for (const login of some(r, LOGINS, 0.7)) {
    const n = r.int(1, 2);
    for (let i = 0; i < n; i++) {
      const slots = r.pick([1, 2, 4, 21]), leased = r.int(0, slots), yielding = r.int(0, leased);
      runners.push(runner(login, {
        tokenId: i, slots, leased, yielding, maxCalls: r.pick([1, 4, 16, 20, 64]), role: r.chance(0.9) ? r.pick(["maintainer", "operator"] as const) : "viewer",
        readiness: r.chance(0.85) ? "ready" : r.pick(["quota-held", "paused"] as const), idleClaimAt: r.chance(0.9) ? NOW - 5_000 : NOW - 10 * 60_000,
        models: r.chance(0.85) ? { top: "claude-opus-4", mid: "claude-sonnet-4", small: "claude-haiku-4" } : { mid: "claude-sonnet-4", small: "claude-haiku-4" },
        loginRenewsAt: r.chance(0.1) ? NOW + 60_000 : null, helperVersion: r.chance(0.1) ? "1.3.2" : r.pick([null, "1.12.0"]),
      }));
    }
    set[login] = {
      manualOnly: r.chance(0.25), repos: r.chance(0.3) ? some(r, REPOS, 0.5) : [],
      skipTasks: r.chance(0.3) ? some(r, ["review", "fixup", "fix", "postmerge"], 0.4) : [], taskItems: r.pick(["all", "all", "started", "mine"] as const),
      interactiveSlots: r.chance(0.6) ? null : r.int(0, 2),
    };
    // Runs about to make a call, and many that wait for a pod or work between calls (a build, a push).
    const run = (calling: boolean): LiveRunLane => ({ login, kind: r.pick(KINDS).kind, pushes: r.chance(0.5), requestedBy: null, calling });
    for (let n = r.int(0, 3); n > 0; n--) runs.push(run(true));
    for (let n = r.int(0, 30); n > 0; n--) runs.push(run(false));
  }
  const asking = Object.keys(set).filter(() => r.chance(0.2));
  const base = view(runners, set);
  const viewOf = (counted: readonly LiveRunLane[]): RouteView => {
    const v = { ...base, ...pendingOf(counted) };
    for (const login of asking) v.interactivePending.set(login, 1);
    return v;
  };
  const v = viewOf(runs), callless = viewOf(runs.filter((x) => x.calling));
  for (const login of new Set(runners.map((x) => x.login))) {
    v.snapshot.leasedByLogin.set(login, { leased: runners.filter((x) => x.login === login).reduce((n, x) => n + x.leased, 0), interactive: 0, bound: 0, asks: 0 });
    if (r.chance(0.1)) (v.snapshot.denied as Set<string>).add(`${login}\n${r.pick(REPOS)}`);
  }
  const cands: RouteCand[] = [], runnable = new Set<number>();
  const count = r.int(1, 40);
  for (let id = 1; id <= count; id++) {
    if (r.chance(0.25)) {
      const asker = r.pick(ASKERS), repo = r.pick(REPOS), pushes = r.chance(0.5), who = r.pick([asker, ...LOGINS, AUTO_RULE, null]);
      const t = task(id, "do", { scope: pushes ? "push" : "read-only", pushes, item: { repo, number: id }, requestedBy: by(asker) });
      cands.push({ task: t, row: row(id, { item: { repo, number: id }, weight: r.int(1, 10), started: who ? by(who) : null, approved: who && r.chance(0.5) ? by(who) : null }), quiet: !pushes && r.chance(0.2) });
      if (r.chance(0.8)) runnable.add(id);
      continue;
    }
    const { kind, scope } = r.pick(KINDS);
    const who = r.pick([...LOGINS, AUTO_RULE, null]);
    const asker = r.chance(0.2) ? r.pick(LOGINS) : null;
    const repo = r.pick(REPOS);
    const t = task(id, kind, { scope, pushes: kind !== "review", item: { repo, number: id }, requestedBy: asker ? by(asker) : null });
    const isIssue = scope === "issue" || kind === "implement" || kind === "plan";
    cands.push({ task: t, row: row(id, { item: { repo, number: id }, kind: isIssue ? "issue" : "pr", weight: r.int(1, 10), started: who ? by(who) : null, approved: who && r.chance(0.7) ? by(who) : null }) });
    if (r.chance(0.7)) runnable.add(id);
  }
  cands.sort((a, b) => b.row.weight - a.row.weight || a.task.id - b.task.id);
  return { v, callless, cands, runnable };
}

/**
 * The wait each queued task's facts give (src/item/facts.ts: the view after the pass binds the tasks ahead, less the item's own;
 * src/item/next.ts taskRoute): a task the pass binds reads ready, and one it leaves out reads the hold, never ready.
 */
function lineBreaks(v0: RouteView, cands: RouteCand[], runnable: ReadonlySet<number>): string[] {
  const ahead = cands.filter(({ task }) => runnable.has(task.id)).map((c) => ({ ...c, row: { ...c.row, wait: { kind: "runner" as const } } }));
  return linesOf(aheadOf(v0, ahead), ahead, routeTasks(copyView(v0), ahead));
}

/** Each task's line over an AheadView against whether the pass bound it. */
function linesOf(a: AheadView, cands: readonly RouteCand[], bound: ReadonlyMap<number, unknown>): string[] {
  const out: string[] = [];
  for (const { task, row, quiet } of cands) {
    const vf = viewFor(a, itemId(task.item), row), repo = task.item.repo;
    const asker = task.requestedBy?.login;
    const ownRunners = asker ? { [asker]: ownRunner(vf, asker, repo, task.kind, task.scope, { quiet: quiet ?? false, row }) } : {};
    const route = taskRoute(task, { ownRunners, runner: { [task.kind]: runnerRoute(vf, { row, repo, kind: task.kind, scope: task.scope, asker }) } }).route;
    if (bound.has(task.id) !== (route?.ready === true)) out.push(`task ${task.id} (${task.kind}/${task.scope ?? "-"}) is ${bound.has(task.id) ? "bound" : "left out"} but its line reads ${route?.ready ? "ready" : route?.why}`);
  }
  return out;
}

const passOf = (v: RouteView, cands: RouteCand[], runnable: ReadonlySet<number>) =>
  routeRunnable(v, cands, async (batch) => new Set(batch.flatMap(({ task }) => (runnable.has(task.id) ? [task.id] : []))));

test("after one routing pass no task waits for a runner while one that may take it has room, and no held task takes room", async () => {
  const breaks: string[] = [];
  for (let seed = 1; seed <= 400; seed++) {
    const { v, callless, cands, runnable } = randomWorld(seed);
    const v0 = copyView(v);
    let kept: AheadView | null = null;
    const routes = await routeRunnable(v, cands, async (batch) => new Set(batch.flatMap(({ task }) => (runnable.has(task.id) ? [task.id] : []))), (a) => { kept = a; });
    // The routing pass's own AheadView, which the facts reuse, gives each runnable task the same line.
    for (const b of linesOf(kept!, cands.filter(({ task }) => runnable.has(task.id)), routes)) breaks.push(`seed ${seed} (kept): ${b}`);
    // Runs that wait for a pod or work between calls take no room: the pass binds as if they were not there.
    const without = await passOf(callless, cands, runnable);
    if (JSON.stringify([...routes]) !== JSON.stringify([...without])) breaks.push(`seed ${seed}: runs without a call change the routes`);
    for (const b of [...routingBreaks(v0, cands, runnable, routes), ...reasonBreaks(v0, cands, runnable, routes), ...talkBreaks(v0, cands), ...lineBreaks(v0, cands, runnable)]) breaks.push(`seed ${seed}: ${b}`);
  }
  assert.deepEqual(breaks.slice(0, 5), []);
});

/** A slot budget as routedTasks reads it (src/item/facts.ts podsOf): `slots` and those in use, and the items holding a workspace. */
const budgetOf = slotBudgetOf;

/** Workspace slots a pass's bound tasks take, in claim order; breaks where one is over the budget. */
function slotUse(v: RouteView, cands: RouteCand[], routes: ReadonlyMap<number, unknown>, b: SlotBudget): { used: number; breaks: string[] } {
  let used = 0;
  const breaks: string[] = [];
  for (const c of claimOrder(cands, v.score, v.now)) {
    if (!routes.has(c.task.id) || (c.task.pushes && b.holds(c))) continue;
    used++;
    if (used > b.free) breaks.push(`task ${c.task.id} takes slot ${used} of ${b.free} free`);
    else if (!c.task.pushes && used > b.readOnly) breaks.push(`read-only task ${c.task.id} takes slot ${used} of the ${b.readOnly} read-only tasks may take`);
  }
  return { used, breaks };
}

test("a pass under a workspace slot budget never binds past it, and no task the slots left would fit waits while a runner has room", async () => {
  const breaks: string[] = [];
  for (let seed = 1; seed <= 400; seed++) {
    const { v, cands, runnable } = randomWorld(seed);
    const r = rng(seed + 100_000);
    const slots = r.int(1, 4), active = r.int(0, slots);
    const holders = new Set(cands.filter(({ task }) => task.pushes && r.chance(0.2)).map(({ task }) => itemId(task.item)));
    const b = budgetOf(slots, active, holders);
    const v0 = copyView(v);
    const routes = await routeRunnable(v, cands, async (batch) => new Set(batch.flatMap(({ task }) => (runnable.has(task.id) ? [task.id] : []))), undefined, b);
    const { used, breaks: over } = slotUse(v0, cands, routes, b);
    for (const x of over) breaks.push(`seed ${seed}: ${x}`);
    // The tasks the slots left after the pass would still take; the others may wait for a slot, not for a runner.
    const fits = (c: RouteCand): boolean => (c.task.pushes && b.holds(c)) || (used + 1 <= b.free && (c.task.pushes || used + 1 <= b.readOnly));
    const eligible = new Set(cands.filter((c) => runnable.has(c.task.id) && (routes.has(c.task.id) || fits(c))).map(({ task }) => task.id));
    // routingBreaks also names a bound task that does not wait for a runner (none is eligible).
    for (const x of routingBreaks(v0, cands, eligible, routes)) breaks.push(`seed ${seed}: ${x}`);
  }
  assert.deepEqual(breaks.slice(0, 5), []);
});

test("with one free workspace slot the pass binds the first task in claim order and a task whose item holds a workspace, and gives the runner room the others leave to it", async () => {
  // A runner with room for two tasks; three pushing tasks on different items, the lightest of whose item holds a ready workspace.
  const v = () => view([runner("mira", { slots: 3 })]);
  const cands = [9, 5, 3].map((weight, i): RouteCand => ({ task: task(i + 1, "fix"), row: row(i + 1, { weight }) }));
  const all = async () => new Set(cands.map(({ task }) => task.id));
  assert.deepEqual([...(await routeRunnable(v(), cands, all)).keys()].sort(), [1, 2], "without a budget the runner's room decides");
  let kept: AheadView | null = null;
  const routes = await routeRunnable(v(), cands, all, (a) => { kept = a; }, budgetOf(2, 1, new Set(["app#3"])));
  assert.deepEqual([...routes.keys()].sort(), [1, 3]);
  const cutEntry = kept!.order.find((e) => e.item === "app#2");
  assert.ok(cutEntry && cutEntry.route === null, "the task past the slots keeps its place in the pass the facts read, with no route");
  assert.ok(placeIn(kept!, "app#2"), "its item reads a place");
  // Every task takes a slot when no item holds a workspace: one task only.
  assert.deepEqual([...(await routeRunnable(v(), cands, all, undefined, budgetOf(2, 1, new Set()))).keys()], [1]);
});

test("with the slots used up, the pass asks about only a few of the queued tasks, not the whole queue", async () => {
  // A runner with room for two, one free slot, no holder, and 40 pushing tasks: the first task takes the slot, so no other task can fit.
  const cands = Array.from({ length: 40 }, (_, i): RouteCand => ({ task: task(i + 1, "fix"), row: row(i + 1, { weight: 40 - i }) }));
  let asked = 0;
  const routes = await routeRunnable(view([runner("mira", { slots: 3 })]), cands, async (batch) => { asked += batch.length; return new Set(batch.map(({ task }) => task.id)); }, undefined, budgetOf(2, 1, new Set()));
  assert.deepEqual([...routes.keys()], [1]);
  assert.ok(asked <= 6, `asked about ${asked} of 40 tasks`);
});

/**
 * A task job's check of its login (routeOn) against routing the task alone (routeTasks) and each login's answer (runnerReasons):
 * the login routing binds it to takes it; a login that takes it is one routing could bind it to (routing binds it, and the login's
 * answer takes it); and a login that takes it only as a fallback does so only while no runner takes it as shared work.
 */
function routeOnBreaks(v: RouteView, cands: RouteCand[], runnable: ReadonlySet<number>): string[] {
  const out: string[] = [];
  const logins = [...new Set([...v.snapshot.runners.map((r) => r.login), ...ASKERS])];
  for (const c of cands) {
    if (!runnable.has(c.task.id)) continue;
    const what = `task ${c.task.id} (${c.task.kind}/${c.task.scope ?? "-"})`;
    const alone = routeTasks(copyView(v), [c]).get(c.task.id);
    if (alone && routeOn(v, c, alone.login)?.login.toLowerCase() !== alone.login.toLowerCase()) out.push(`${what} binds to ${alone.login}, which its job's check refuses`);
    const reasons = runnerReasons(v, c);
    const sharedRoom = reasons.some((r) => r.takes && (r.place === "shared" || r.place === "interactive"));
    for (const login of logins) {
      const r = routeOn(v, c, login);
      if (!r) continue;
      if (r.login.toLowerCase() !== login.toLowerCase()) out.push(`${what}: the check of ${login} routes it to ${r.login}`);
      if (!alone) out.push(`${what}: ${login} takes it, which routing it alone does not bind`);
      const mine = reasons.filter((x) => x.takes && x.login.toLowerCase() === login.toLowerCase());
      if (!mine.length) out.push(`${what}: ${login} takes it, whose answer does not`);
      else if (c.task.kind !== "do" && sharedRoom && mine.every((x) => x.place !== "shared")) out.push(`${what}: ${login} takes it as a fallback while a shared runner has room`);
    }
  }
  return out;
}

test("a task job's check of its login agrees with routing its task alone: refuses a login without room or that does not fit, and a fallback while a shared runner has room", () => {
  const breaks: string[] = [];
  for (let seed = 1; seed <= 400; seed++) {
    const { v, cands, runnable } = randomWorld(seed);
    for (const b of routeOnBreaks(v, cands, runnable)) breaks.push(`seed ${seed}: ${b}`);
  }
  assert.deepEqual(breaks.slice(0, 5), []);
});

test("tasks the workspace pool holds are left out before any facts load, and the routes stay those of a pass that asks about them", async () => {
  const breaks: string[] = [];
  for (let seed = 1; seed <= 400; seed++) {
    const { v, cands, runnable } = randomWorld(seed);
    const r = rng(seed + 100_000);
    const slots = r.int(1, 4);
    const env = { id: "k", kind: "kubernetes", enabled: true, confidential: false, health: null, settings: { workspaceSlots: slots } } as unknown as EnvRecord;
    const items = cands.map(({ task }) => itemId(task.item));
    const pools = [{ active: r.int(0, slots + 1), holders: new Set(some(r, items, 0.3)) }, { active: slots, holders: new Set<string>() }];
    for (const [i, pool] of pools.entries()) {
      const at = `seed ${seed} pool ${i} (${pool.active} of ${slots})`;
      const takes = poolTakes([env], pool);
      // queuedHold: a task the pool does not take waits `pod`, never for a runner.
      const ready = new Set(cands.flatMap(({ task }) => (runnable.has(task.id) && takes(task) ? [task.id] : [])));
      const all = await passOf(copyView(v), cands, ready);
      const asked: RouteCand[] = [];
      const kept = cands.filter(({ task }) => takes(task));
      const filtered = await routeRunnable(copyView(v), kept, async (batch) => {
        asked.push(...batch);
        return new Set(batch.flatMap(({ task }) => (ready.has(task.id) ? [task.id] : [])));
      });
      for (const { task } of asked) if (!takes(task)) breaks.push(`${at}: facts asked for task ${task.id}, which the pool holds`);
      if (i === 1 && asked.length) breaks.push(`${at}: a full pool with no holders asked about ${asked.length} tasks`);
      if (JSON.stringify([...filtered].sort(([a], [b]) => a - b)) !== JSON.stringify([...all].sort(([a], [b]) => a - b))) breaks.push(`${at}: the pre-filter changes the routes`);
    }
  }
  assert.deepEqual(breaks.slice(0, 5), []);
});

test("a question in an item's chat goes to a shared runner's default Interactive slot, and the composer says a runner reads it", () => {
  // A maintainer whose runner is offline asks on an item; one user's runners take everything (Interactive slots never set), the
  // operator's is Manual only on other repos, and the private one takes only its user's repos.
  const runners = [runner("dylan", { tokenId: 8, slots: 21, leased: 1, maxCalls: 10 }), runner("dylan", { tokenId: 9, slots: 21, maxCalls: 10 }), runner("aiden", { role: "operator", slots: 17 }),
    runner("ben", { slots: 17 }), runner("dave", { slots: 2, reportedAt: NOW - 10 * 60_000 })];
  const set = { aiden: { manualOnly: true, repos: ["deck"] }, ben: { repos: ["words"] }, dave: { manualOnly: true, repos: ["photo"] } };
  const item = { repo: "photo", number: 7 };
  const question = { task: task(1, "do", { scope: "read-only", pushes: false, item, requestedBy: by("dave") }), row: row(7, { item, started: by("dave"), approved: null }) };
  const r = routeTasks(view(runners, set, { dylan: 12 }), [question]).get(1);
  assert.deepEqual([r?.login, r?.interactive], ["dylan", true]);
  assert.deepEqual(talkOf(view(runners, set, { dylan: 12 }), "dave", "photo", { quiet: false, ahead: 0, row: question.row }), { state: "opted-in", changes: true });
});

test("automatic reviews behind people's work read the shared runner's Max calls at once, not a ready queue", () => {
  // One shared runner with free slots and Max calls at once 3: three people's reviews take it; the automatic ones wait.
  const v = view([runner("dylan", { slots: 21, maxCalls: 3 })]);
  const waits = { state: "waiting" as const, wait: { kind: "runner" as const, ref: "repo:words" as const, since: T, detail: { task: "review" as const } } };
  const cand = (id: number, o: Partial<ItemRow>): RouteCand => ({ task: task(id, "review", { scope: "final", item: { repo: "words", number: id } }), row: row(id, { item: { repo: "words", number: id }, ...waits, ...o }) });
  const people = [1, 2, 3].map((id) => cand(id, { weight: 5 })), automatic = [4, 5].map((id) => cand(id, { ...auto, weight: 2 }));
  const a = aheadOf(v, [...people, ...automatic]);
  const routeOf = (c: RouteCand) => runnerRoute(viewFor(a, itemId(c.task.item), c.row), { row: c.row, repo: "words", kind: "review", scope: "final" });
  assert.equal(routeOf(people[2]!).ready, true);
  const held = routeOf(automatic[0]!);
  assert.deepEqual([held.ready, held.why], [false, "at-limit"]);
  assert.match(waitLine({ kind: "runner", ref: "repo:words", since: T, detail: { task: "review", why: held.why } }), /Max calls at once/);
  // A new automatic item that is not in the pass yet reads the same hold.
  assert.equal(runnerRoute(viewFor(a, "words#9", row(9, { ...auto, weight: 2 })), { row: row(9, auto), repo: "words", kind: "review", scope: "final" }).why, "at-limit");
});

test("issue reviews a maintainer approved go to a shared runner with room past held work ahead; the wait names the real limit", async () => {
  // One user's two runners take every repo and task, 21 slots and Max calls at once 10 each, 3 leased on one and 12 runs bound
  // without a call; the approver's runner is Manual only. Heavier tasks ahead wait for a pod or a pause.
  const runners = [runner("dylan", { tokenId: 8, slots: 21, maxCalls: 10 }), runner("dylan", { tokenId: 9, slots: 21, leased: 3, maxCalls: 10 }), runner("aiden", { slots: 17, leased: 1, maxCalls: 16 })];
  const set = { aiden: { manualOnly: true, repos: ["deckcraft"] } };
  const view0 = (pending: Record<string, number>) => {
    const v = view(runners, set, pending);
    v.snapshot.leasedByLogin.set("dylan", { leased: 3, interactive: 0, bound: 3, asks: 0 });
    return v;
  };
  const approved = { started: by("aiden"), approved: by("aiden") };
  const issue = (id: number, weight: number): RouteCand => ({
    task: task(id, "review", { scope: "issue", item: { repo: "autocraft", number: id } }),
    row: row(id, { ...approved, item: { repo: "autocraft", number: id }, kind: "issue", weight }),
  });
  const cands = [1, 2, 3, 4, 5, 6].map((id) => issue(id, 10)).concat([issue(7, 5), issue(8, 5), issue(9, 2)]);
  const runnable = new Set([7, 8, 9]);
  const routes = await passOf(view0({ dylan: 12, aiden: 1 }), cands, runnable);
  assert.deepEqual(routingBreaks(view0({ dylan: 12, aiden: 1 }), cands, runnable, routes), []);
  assert.deepEqual([...routes.values()].map((r) => r.login), ["dylan", "dylan", "dylan"]);

  // Max calls at once used up while the runners have free slots: the wait says so, not "all slots busy". The approver's runner has
  // free slots too, which the runs bound to it without a call will take.
  const route = runnerRoute(view0({ dylan: 17, aiden: 16 }), { row: issue(7, 5).row, repo: "autocraft", kind: "review", scope: "issue" });
  assert.deepEqual([route.ready, route.first, route.shared, route.sharedAtLimit, route.why], [false, "aiden", true, true, "reserved"]);
  const line = waitLine({ kind: "runner", ref: "login:aiden", since: T, detail: { task: "review", login: "aiden", why: route.why, shared: true, sharedAtLimit: true } });
  assert.match(line, /Max calls at once/);
  assert.doesNotMatch(line, /all slots busy/);
  // The approver's runner has room: the task is queued for it, and the line does not say it waits on that person.
  const ready = runnerRoute(view0({ dylan: 17, aiden: 1 }), { row: issue(7, 5).row, repo: "autocraft", kind: "review", scope: "issue" });
  assert.deepEqual([ready.ready, ready.first, ready.shared, ready.sharedAtLimit], [true, "aiden", true, true]);
  const queued = waitLine({ kind: "runner", ref: "login:aiden", since: T, detail: { task: "review", login: "aiden", shared: true, sharedAtLimit: true } });
  assert.doesNotMatch(queued, /^Waiting for/);
});


test("one shared runner with free slots takes approved fix tasks up to its room; each task left out reads what holds it, never all slots busy", async () => {
  // One user's runner takes every repo and task: 21 slots, 7 leased, 3 runs bound without a call, Max calls at once 20. The
  // approver has no Task Runner.
  const v0 = () => {
    const v = view([runner("dylan", { slots: 21, leased: 7, busy: 7, maxCalls: 20 })], {}, { dylan: 3 });
    v.snapshot.leasedByLogin.set("dylan", { leased: 7, interactive: 0, bound: 7, asks: 0 });
    return v;
  };
  const approved = { started: by("ana"), approved: by("ana"), state: "waiting" as const, wait: { kind: "runner" as const, ref: "login:ana" as const, since: T, detail: { task: "fix" as const } } };
  const cands: RouteCand[] = Array.from({ length: 16 }, (_, i) => ({ task: task(i + 1, "fix"), row: row(i + 1, { ...approved, weight: 5 }) }));
  const [first] = runnerReasons(v0(), cands[0]!);
  assert.deepEqual([first?.login, first?.place, first?.takes], ["dylan", "shared", true]);
  const n = first!.numbers!;
  let kept: AheadView | null = null;
  const routes = await routeRunnable(v0(), cands, async (batch) => new Set(batch.map(({ task }) => task.id)), (a) => { kept = a; });
  assert.equal(routes.size, n.free - n.pending, "every slot the runner has room for takes a task");
  const left = cands.filter(({ task }) => !routes.has(task.id));
  assert.ok(left.length > 0);
  for (const c of left) {
    const vf = viewFor(kept!, itemId(c.task.item), c.row);
    const [r] = runnerReasons(vf, c);
    assert.deepEqual([r?.takes, r?.why], [false, "reserved"], "its free slots go to the tasks bound ahead");
    assert.match(reasonText(r!), /runs bound without a call/);
    const route = runnerRoute(vf, { row: c.row, repo: "app", kind: "fix" });
    const line = waitLine({ kind: "runner", ref: "login:ana", since: T, detail: { task: "fix", login: "ana", why: route.why, ...(route.shared && { shared: true as const }), ...(route.sharedAtLimit && { sharedAtLimit: true as const }), ...(route.sharedHeld && { sharedHeld: true as const }) } });
    assert.doesNotMatch(line, /all slots busy/);
    assert.match(line, /held for tasks starting on it/);
  }
});

test("each login's answer for a queued approved fix task names the setting, permission, runner or room that holds it", () => {
  // One approved fix task on app; ana approved it and her runner is offline. Every other login's one runner differs in one way.
  const cases: [string, Partial<RunnerRow>, Partial<UserSettings>, string | null][] = [
    ["ready", {}, {}, null],
    ["repos", {}, { repos: ["lib"] }, "repos"],
    ["kinds", {}, { skipTasks: ["fixup"] }, "task-kind"],
    ["items", {}, { taskItems: "mine" }, "items"],
    ["manual", {}, { manualOnly: true }, "manual-only"],
    ["denied", {}, {}, "no-write"],
    ["tier", { models: {} }, {}, "no-model"],
    ["old", { helperVersion: "1.3.2" }, {}, "version"],
    ["quota", { readiness: "quota-held" }, {}, "quota-held"],
    ["busy", { slots: 2, leased: 1 }, {}, "busy"],
    ["limit", { maxCalls: 1 }, {}, "at-limit"],
    ["held", { slots: 2 }, {}, "reserved"],
  ];
  const v = view([runner("ana", { reportedAt: NOW - 60 * 60_000 }), ...cases.map(([login, o]) => runner(login, o))], Object.fromEntries(cases.map(([login, , st]) => [login, st])), { limit: 1, held: 1 });
  (v.snapshot.denied as Set<string>).add("denied\napp");
  const fix = { task: task(1, "fix"), row: row(1, { started: by("ana"), approved: by("ana") }) };
  const reasons = runnerReasons(v, fix);
  const shared = Object.fromEntries(reasons.filter((r) => r.place === "shared").map((r) => [r.login, r.takes ? null : r.why]));
  assert.deepEqual(shared, { ana: "offline", ...Object.fromEntries(cases.map(([login, , , why]) => [login, why])) });
  assert.deepEqual(reasons.filter((r) => r.place !== "shared").map((r) => [r.login, r.place, r.why]), [["ana", "approver", "offline"]]);
  // The routing binds the task to the one login whose answer takes it.
  assert.deepEqual(routed(v, fix), { 1: "ready" });
  const text = (login: string) => reasonText(reasons.find((r) => r.login === login && r.place === "shared")!);
  assert.match(text("old"), /1\.3\.2/);
  assert.match(text("limit"), /Max calls at once 1/);
  assert.match(text("held"), /1 runs bound without a call/);
  assert.doesNotMatch(text("held"), /no free slot/);
});

test("full shared runners: one at Max calls at once makes the wait say so, slots held for bound runs say that, and only no free slot says all slots busy", () => {
  const review = { task: task(1, "review"), row: row(1) };
  const mira = runner("mira", { reportedAt: NOW - 60 * 60_000 });
  const lineOf = (v: RouteView) => {
    const r = runnerRoute(v, { row: review.row, repo: "app", kind: "review" });
    assert.deepEqual([r.ready, r.first, r.shared], [false, "mira", true]);
    return { r, line: waitLine({ kind: "runner", ref: "login:mira", since: T, detail: { task: "review", login: "mira", why: r.why, shared: true, ...(r.sharedAtLimit && { sharedAtLimit: true as const }), ...(r.sharedHeld && { sharedHeld: true as const }) } }) };
  };
  const busy = runner("ana", { slots: 2, leased: 1 });
  const limited = lineOf(view([busy, runner("ben", { maxCalls: 1 }), mira], {}, { ben: 1 }));
  assert.equal(limited.r.sharedAtLimit, true);
  assert.match(limited.line, /Max calls at once/);
  const held = lineOf(view([busy, runner("cy", { slots: 2 }), mira], {}, { cy: 1 }));
  assert.deepEqual([held.r.sharedAtLimit, held.r.sharedHeld], [undefined, true]);
  assert.doesNotMatch(held.line, /all slots busy/);
  assert.match(lineOf(view([busy, mira])).line, /all slots busy/);
});

test("the reader's room counts only the runners the routing's own gates let take the work, and measures the reader's own over every repo they see", () => {
  const room = (rs: RunnerRow[], repos: string[], denied: string[] = []) => {
    const v = view(rs);
    for (const d of denied) (v.snapshot.denied as Set<string>).add(d);
    return readerRoom(v, "mae", repos);
  };
  // Another user's runner that is connected and ready but has no model of the tier, or no write permission, is no shared room.
  assert.equal(room([runner("rowan")], ["app"]).shared[0]?.runners, 1);
  assert.deepEqual(room([runner("rowan", { models: { mid: "claude-sonnet-4" } })], ["app"]).shared, []);
  assert.deepEqual(room([runner("rowan")], ["app"], ["rowan\napp"]).shared, []);
  // A full shared runner counts, with no free slot: the line says so rather than that the work runs there.
  const full = room([runner("rowan", { slots: 2, leased: 2 })], ["app"]).shared[0]!;
  assert.deepEqual([full.runners, full.free], [1, 0]);
  // The reader's own runner is read where its gates pass, not on the first repo alone.
  const own = room([runner("mae")], ["priv", "app"], ["mae\npriv"]).own;
  assert.equal(own.connected, 1);
  assert.ok(own.runners === 1 && own.slots > 0, "the repo the reader may write to measures it");
  assert.equal(room([runner("mae")], ["priv"], ["mae\npriv"]).own.runners, 0, "no repo where it may run: no ready runner counted");
  assert.equal(room([runner("mae")], []).own.slots, 0);
});

test("a runner is near its plan limit when a window is within a margin of the reserve its user keeps, and not when none is", () => {
  const keep = { fiveHour: 20, weekly: 20 };
  const used = (fiveHour: number, weekly = 0) => ({ usage: { fiveHour: { usedPercent: fiveHour }, weekly: { usedPercent: weekly } } as unknown as RunnerRow["usage"], reserve: null });
  assert.equal(nearQuota(used(10), keep), false);
  assert.equal(nearQuota(used(95), keep), true);
  assert.equal(nearQuota(used(10, 95), keep), true, "either window");
  assert.equal(nearQuota({ usage: null, reserve: null }, keep), false, "no usage reported");
  assert.equal(nearQuota({ ...used(75), reserve: { fiveHour: 0, weekly: 0 } }, keep), false, "the runner's own reserve counts, not the user's default");
  assert.equal(nearQuota({ ...used(75), reserve: { fiveHour: 40, weekly: 40 } }, keep), true);
});

test("on an item that asks, a person's pushing task routes and AutoCraft's own waits for the answer", () => {
  const asking = { state: "asking" as const };
  const person = { task: task(1, "conflict", { requestedBy: by("mira"), trigger: { update: "github:mira:1" } as Task["trigger"] }), row: row(1, asking), sched: { rank: null, kept: false } };
  const own = { task: task(2, "conflict"), row: row(2, asking), sched: { rank: null, kept: false } };
  const rule = { task: task(3, "conflict", { requestedBy: by(AUTO_RULE) }), row: row(3, asking), sched: { rank: null, kept: false } };
  const cands = queuedCandsOf([person, own, rule], T, new Map([["app", { on: true }]]), true, new Set());
  assert.deepEqual(cands.map((c) => c.task.id), [1]);
  const a = aheadOf(view([runner("mira")]), [person, own, rule]);
  assert.deepEqual(a.order.map((e) => e.item), ["app#1"]);
  assert.ok(a.order[0]!.route, "the person's task is bound to a runner");
});
