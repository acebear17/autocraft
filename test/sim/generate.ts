// Generators for the switch gate (design 10.2): random item histories for the property test of next() and the reducer,
// and the simulated 1,000-item day. Both are seeded, so a failing seed replays exactly.
import type { ItemKey, WaitKind } from "../../src/item/contract.ts";
import type { InfraLayer, SessionReport, TaskKind } from "../../src/task/contract.ts";
import type { Command } from "../../src/commands/contract.ts";
import type { Scenario, SimEnd, SimWorld } from "./contract.ts";
import { sim, SIM_CHECK, SIM_MENTION } from "./world.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;

/** mulberry32: a small seeded generator of floats in [0, 1). */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export type Rng = { float(): number; int(lo: number, hi: number): number; pick<T>(xs: readonly T[]): T; chance(p: number): boolean };
export function rng(seed: number): Rng {
  const f = prng(seed);
  return {
    float: f,
    int: (lo, hi) => lo + Math.floor(f() * (hi - lo + 1)),
    pick: (xs) => xs[Math.floor(f() * xs.length)]!,
    chance: (p) => f() < p,
  };
}

// ---- random histories (property test)

/** One thing that happens in a random history. `item` indexes the history's items (0: the PR, 1: an issue when there is one). */
export type Move =
  | { kind: "push"; item: number }
  | { kind: "ci"; item: number; state: "green" | "red"; transient: boolean }
  | { kind: "mergeable"; item: number; state: "mergeable" | "conflicting" }
  | { kind: "command"; item: number; by: string; text: string }
  | { kind: "author-comment"; item: number }
  | { kind: "draft"; item: number; draft: boolean }
  | { kind: "outcome"; item: number; task: TaskKind; end: SimEnd }
  | { kind: "runner"; login: string; online: boolean }
  | { kind: "pod"; pool: "workspace" | "build"; ready: boolean }
  | { kind: "pod-fail"; pool: "workspace" | "build"; layer: InfraLayer }
  | { kind: "main-ci"; red: boolean }
  | { kind: "switch"; on: boolean }
  | { kind: "sign-in"; login: string }
  | { kind: "sign-out"; login: string }
  | { kind: "breaker"; stage: "fixup" | "merge"; on: boolean }
  | { kind: "close"; item: number }
  | { kind: "merge-by-hand"; item: number }
  /** A commit lands on the default branch on lines the PR touches: only the CI read sees the PR turn conflicting (G1). */
  | { kind: "land-over"; item: number }
  /** The default branch moves in what the PR touches: the PR now fails merged with it, its head alone passes (G11, G12). */
  | { kind: "fails-with-main"; item: number }
  /** The maintainer's Task Runner's Claude login ends in `inMin` minutes and lasts 8 hours after a refresh (G10). */
  | { kind: "login"; login: string; inMin: number }
  /** A maintainer approves Fix red main for the repo: a red default branch gets a red-main PR (G4). */
  | { kind: "fix-red-main"; by: string }
  /** Someone pushes to the default branch outside the merge queue: the train's cars built on the old head are rebuilt. */
  | { kind: "outside-push" }
  /** The next run on a car's tip has a flaky job: it fails once and passes when rerun. */
  | { kind: "flaky" }
  /**
   * A second PR opens and a maintainer approves it for merge: it passes alone but breaks a test merged with the history's PR, so
   * a car holding both fails and one of them is its culprit.
   */
  | { kind: "culprit"; by: string }
  /** The runner restarts (a deploy): the task step in flight stops where it waits, and the next one goes on from the calls it left. */
  | { kind: "restart" }
  | { kind: "wait"; ms: number };
export type MoveKind = Move["kind"];

/**
 * The generator's moves that can end each wait kind (WAIT_TABLE ends-on). The property test checks that every waiting state a
 * history reaches has at least one: a wait no move of the generator can end is a state with no exit.
 */
export const ENDS: Record<WaitKind, readonly MoveKind[]> = {
  ci: ["ci", "push"],
  runner: ["runner"],
  pod: ["pod"],
  github: ["mergeable", "push", "ci", "author-comment"],
  author: ["push", "author-comment", "draft"],
  item: ["close", "merge-by-hand", "push", "ci", "command"],
  access: ["sign-in"],
  paused: ["switch", "breaker", "wait"],
  backoff: ["wait"],
  infra: ["pod", "wait"],
};

const ITEM_MOVE_KINDS: readonly MoveKind[] = ["push", "ci", "mergeable", "command", "author-comment", "draft", "outcome", "runner", "pod", "pod-fail", "main-ci", "switch", "sign-in", "sign-out", "breaker", "close", "merge-by-hand", "land-over", "fails-with-main", "login", "fix-red-main", "wait"];
/** The move kinds `randomHistory` can produce. */
export const MOVE_KINDS: readonly MoveKind[] = [...ITEM_MOVE_KINDS, "restart"];
/**
 * The move kinds of a history run on the merge train: the train's own moves beside the item moves. The list stays as it is, so the
 * seeds core-property.test.ts keeps (TRAIN_SEEDS) draw the same histories.
 */
export const TRAIN_MOVE_KINDS: readonly MoveKind[] = [...ITEM_MOVE_KINDS, "outside-push", "flaky", "culprit"];

export const HISTORY_REPO = "app";
export const HISTORY_MAINTAINERS = ["mira", "tomas"] as const;
const AUTHOR = "contributor";

const COMMANDS = [
  "merge", "review and merge", "review", "fix-up", "fix 1", "drop 1", "hold", "resume", "backlog", "yes", "close", "release", "take",
  "urgent", "weight 3", "autorepin", "ask author please rebase on main", "do rename the helper to parse_all", "ask why is this needed?",
];
const ISSUE_COMMANDS = ["implement", "implement and merge", "review", "hold", "resume", "yes", "close"];
const TASKS: readonly TaskKind[] = ["review", "fix", "ci-fix", "conflict", "implement", "do"];
const LAYERS: readonly InfraLayer[] = ["workspace", "pod", "runner", "call", "github", "network", "lint"];

function randomEnd(r: Rng, task: TaskKind): SimEnd {
  if (r.chance(0.15)) return r.pick(LAYERS);
  const x = r.float();
  if (task === "review") {
    if (x < 0.45) return { outcome: "replied", summary: "Looks right.", findings: [], accepted: true, recommendation: { text: "Merge it.", commands: [{ word: "merge", fullReview: false }] } };
    // A delta review that does not accept the author's new commits asks the maintainer (question kind author-work).
    if (x < 0.55) return { outcome: "replied", summary: "The new commits add work nobody asked for.", findings: [], accepted: false };
    if (x < 0.7) return { outcome: "replied", summary: "Findings.", findings: [{ title: "A finding", detail: "Detail.", blocking: r.chance(0.5), file: "src/lib.rs", line: 3 }], accepted: r.chance(0.8) };
    // A small finding the recommendation fixes before the merge, written as the model writes it: on an approved item it is
    // planned as a recommended part, and its failed fix lists it again.
    if (x < 0.8) return { outcome: "replied", summary: "A small fix.", findings: [{ title: "A misplaced doc comment", detail: "Detail.", blocking: false, file: "src/lib.rs", line: 5 }], accepted: true, recommendation: { text: "Fix 1, then merge.", commands: "fix 1, then merge" as unknown as Command[] } };
    if (x < 0.9) return { outcome: "needs-decision", summary: "Scope.", question: { kind: "decision", text: "Keep the second change?", recommendation: [{ word: "drop", part: 2 }], options: [] } };
    return { outcome: "failed", summary: "The review failed." };
  }
  if (x < 0.55) return { outcome: "pushed", summary: "Pushed." };
  if (x < 0.7) return { outcome: "nothing-to-do", summary: "Nothing to change.", ...(task === "ci-fix" && r.chance(0.5) ? { notThePrs: true } : {}) };
  if (x < 0.8) return { outcome: "needs-decision", summary: "Asks.", question: { kind: r.chance(0.5) ? "decision" : "author-work", text: "Which way?", recommendation: [{ word: "yes" }], options: [] } };
  if (x < 0.85) return { outcome: "failed", summary: "Needs a protected file.", cannot: { rule: "protected-file", detail: ".github/workflows/ci.yml" } };
  // Long session work, read from the same draw: one cap stop and the rest done from the workspace; two cap stops at the head
  // (a failed try); a stall and then the work.
  if (x >= 0.94) return x < 0.96 ? { minutes: 200 } : x < 0.98 ? { minutes: 420 } : { minutes: 30, stalls: 1 };
  return { outcome: "failed", summary: "The change did not build." };
}

function randomMove(r: Rng, items: number, kinds: readonly MoveKind[]): Move {
  const item = items > 1 && r.chance(0.3) ? 1 : 0;
  const isIssue = item === 1;
  const k = r.pick(kinds);
  switch (k) {
    case "push": return isIssue ? { kind: "author-comment", item } : { kind: "push", item };
    case "ci": return { kind: "ci", item: 0, state: r.chance(0.7) ? "green" : "red", transient: r.chance(0.3) };
    case "mergeable": return { kind: "mergeable", item: 0, state: r.chance(0.6) ? "mergeable" : "conflicting" };
    case "command": return { kind: "command", item, by: r.pick(HISTORY_MAINTAINERS), text: r.pick(isIssue ? ISSUE_COMMANDS : COMMANDS) };
    case "author-comment": return { kind: "author-comment", item };
    case "draft": return { kind: "draft", item: 0, draft: r.chance(0.3) };
    case "outcome": { const task = r.pick(TASKS); return { kind: "outcome", item: task === "implement" && items > 1 ? 1 : 0, task, end: randomEnd(r, task) }; }
    case "runner": return { kind: "runner", login: r.pick(HISTORY_MAINTAINERS), online: r.chance(0.6) };
    case "pod": return { kind: "pod", pool: r.chance(0.5) ? "workspace" : "build", ready: r.chance(0.7) };
    case "pod-fail": return { kind: "pod-fail", pool: r.chance(0.5) ? "workspace" : "build", layer: r.pick(LAYERS) };
    case "main-ci": return { kind: "main-ci", red: r.chance(0.4) };
    case "switch": return { kind: "switch", on: r.chance(0.7) };
    case "sign-in": return { kind: "sign-in", login: r.pick(HISTORY_MAINTAINERS) };
    // A maintainer's user token stops refreshing: a merge that runs as them waits on access until they sign in again.
    case "sign-out": return r.chance(0.3) ? { kind: "sign-out", login: r.pick(HISTORY_MAINTAINERS) } : { kind: "wait", ms: 5 * MIN };
    // The repo's fix-up or merge breaker trips or a maintainer resumes it.
    case "breaker": return r.chance(0.5) ? { kind: "breaker", stage: r.chance(0.5) ? "fixup" : "merge", on: r.chance(0.5) } : { kind: "wait", ms: 5 * MIN };
    case "close": return r.chance(0.2) ? { kind: "close", item } : { kind: "wait", ms: 5 * MIN };
    case "merge-by-hand": return r.chance(0.1) ? { kind: "merge-by-hand", item: 0 } : { kind: "wait", ms: 5 * MIN };
    case "land-over": return { kind: "land-over", item: 0 };
    case "fails-with-main": return { kind: "fails-with-main", item: 0 };
    case "login": return { kind: "login", login: r.pick(HISTORY_MAINTAINERS), inMin: r.int(10, 90) };
    case "fix-red-main": return { kind: "fix-red-main", by: r.pick(HISTORY_MAINTAINERS) };
    case "outside-push": return { kind: "outside-push" };
    case "flaky": return { kind: "flaky" };
    // At most one culprit partner per history most of the time: the rest of the draws wait.
    case "culprit": return r.chance(0.5) ? { kind: "culprit", by: r.pick(HISTORY_MAINTAINERS) } : { kind: "wait", ms: 5 * MIN };
    case "restart": return { kind: "restart" };
    case "wait": return { kind: "wait", ms: r.pick([MIN, 5 * MIN, 20 * MIN, HOUR, 3 * HOUR]) };
  }
}

/** Applies one move to the history's items. */
export async function applyMove(w: SimWorld, items: ItemKey[], m: Move): Promise<void> {
  const s = sim(w);
  const open = (i: number) => s.github.item(items[i]!).state === "open";
  switch (m.kind) {
    case "push": if (open(m.item)) await w.github.push(items[m.item]!, AUTHOR); return;
    case "ci": if (open(m.item)) await w.github.checks(items[m.item]!, { state: m.state, transient: m.transient, ...(m.state === "red" ? { failing: [{ id: "test app::case", check: SIM_CHECK }] } : {}) }); return;
    case "mergeable": if (open(m.item)) await w.github.mergeable(items[m.item]!, m.state); return;
    case "command": if (open(m.item)) await w.github.comment(items[m.item]!, m.by, `${SIM_MENTION} ${m.text}`); return;
    case "author-comment": if (open(m.item)) await w.github.comment(items[m.item]!, AUTHOR, "Updated, thanks."); return;
    case "draft": if (open(m.item)) await s.github.draft(items[m.item]!, m.draft); return;
    case "outcome": w.runners.script(items[m.item]!, m.task, [m.end]); return;
    case "runner": if (m.online) await w.runners.connect(m.login); else await w.runners.disconnect(m.login); return;
    case "pod": await w.pods.ready(m.pool, HISTORY_REPO, m.ready); return;
    case "pod-fail": w.pods.fail(m.pool, m.layer, 1); return;
    case "main-ci": await w.github.mainCi(HISTORY_REPO, { red: m.red, ...(m.red ? { failing: [{ id: "test app::flaky", check: SIM_CHECK }] } : {}) }); return;
    case "switch": await s.github.switchRepo(HISTORY_REPO, m.on, HISTORY_MAINTAINERS[0]); return;
    case "sign-in": await s.github.signIn(m.login); return;
    case "sign-out": await s.github.signOut(m.login); return;
    case "breaker": await s.github.breaker(`${m.stage}:${HISTORY_REPO}`, m.on); return;
    case "close": if (open(m.item)) await s.github.close(items[m.item]!, HISTORY_MAINTAINERS[1]); return;
    case "merge-by-hand": if (open(m.item)) await s.github.mergeByHand(items[m.item]!, HISTORY_MAINTAINERS[1]); return;
    case "land-over": if (open(m.item)) await s.github.landOver(items[m.item]!); return;
    case "fails-with-main":
      if (!open(m.item)) return;
      s.github.failsWithMain(items[m.item]!, [{ id: "test app::with_main", check: SIM_CHECK }]);
      await s.github.mainMoves(HISTORY_REPO);
      return;
    case "login": s.runners.claudeLogin(m.login, m.inMin * MIN, 8 * HOUR); return;
    case "fix-red-main": await s.github.approveMainFix(HISTORY_REPO, m.by); return;
    case "outside-push": await s.github.mainMoves(HISTORY_REPO); return;
    case "flaky": s.github.flakyNext(HISTORY_REPO); return;
    case "culprit": {
      if (!open(0) || s.github.item(items[0]!).kind !== "pr") return;
      const partner = await w.github.openPr({ repo: HISTORY_REPO, author: AUTHOR });
      items.push(partner);
      s.github.pair(items[0]!, partner, "semantic");
      await w.github.comment(partner, m.by, `${SIM_MENTION} merge`);
      return;
    }
    case "restart": s.restart(); return;
    case "wait": return;
  }
}

export type History = { seed: number; withIssue: boolean; moves: Move[]; scenario: Scenario };

/**
 * A random history of one PR (and, a third of the time, an issue beside it): `moves` moves a minute apart, `wait` moves
 * spacing them further. `fork`: the PR's branch is on a fork (otherwise a fifth of the time); `conflicting`: it conflicts with the default branch from the
 * start; `approved`: a maintainer approves it for merge as it opens; `train`: the train's moves (outside push, flaky job, culprit PR)
 * join the draws. The property test runs each through the core and checks every state it passes through.
 */
export function randomHistory(seed: number, o: { moves?: number; fork?: boolean; conflicting?: boolean; approved?: boolean; train?: boolean } = {}): History {
  const r = rng(seed);
  const withIssue = r.chance(1 / 3);
  const n = o.moves ?? r.int(5, 40);
  const moves: Move[] = [];
  for (let i = 0; i < n; i++) moves.push(randomMove(r, withIssue ? 2 : 1, o.train ? TRAIN_MOVE_KINDS : MOVE_KINDS));
  const items: ItemKey[] = [];
  const steps: Scenario["steps"] = [{ atMs: 0, act: async (w) => {
    await w.runners.connect(HISTORY_MAINTAINERS[0], { slots: 2 });
    items.push(await w.github.openPr({ repo: HISTORY_REPO, author: AUTHOR, fork: o.fork ?? r.chance(0.2) }));
    if (o.conflicting) await w.github.mergeable(items[0]!, "conflicting");
    if (o.approved) await applyMove(w, items, { kind: "command", item: 0, by: HISTORY_MAINTAINERS[0], text: "merge" });
    // A fifth of the other histories start with a review whose session works past the cap: it is stopped there and goes on
    // from its workspace (design 3.5). Chosen by the seed, so the random moves stay the same.
    else if (seed % 5 === 1) {
      w.runners.script(items[0]!, "review", [{ minutes: 200 }]);
      await applyMove(w, items, { kind: "command", item: 0, by: HISTORY_MAINTAINERS[0], text: "review and merge" });
    }
    if (withIssue) items.push(await w.github.openIssue({ repo: HISTORY_REPO, author: AUTHOR }));
  } }];
  let at = MIN;
  for (const m of moves) {
    steps.push({ atMs: at, act: (w) => applyMove(w, items, m) });
    at += m.kind === "wait" ? m.ms : MIN;
  }
  return { seed, withIssue, moves, scenario: { name: `history ${seed}`, repos: [HISTORY_REPO], maintainers: [...HISTORY_MAINTAINERS], steps, settleMs: 4 * HOUR } };
}

// ---- the simulated day

export type DayOptions = {
  seed?: number;
  items?: number;
  repos?: number;
  maintainers?: number;
  /** The CI time of the first repo; the others take `ciMs`. */
  slowCiMs?: number;
  ciMs?: number;
  /** Shares of PRs with red CI at their first head, a conflict, and an infra failure on their first workspace start. */
  red?: number;
  conflict?: number;
  infra?: number;
  /** Runner outages over the day, each 30 to 120 minutes. */
  outages?: number;
  /** How long a Task Runner turn takes. */
  turnMs?: number;
  /**
   * Shares of PRs opened with a partner PR whose combination with them fails CI though each passes alone (G9), or that touches
   * the same lines (G1), and of PRs whose default branch moves in what they touch after their CI started, so they fail only merged
   * with it (G11, G12).
   */
  semantic?: number;
  textual?: number;
  withMain?: number;
  /** How long each Task Runner's Claude login lasts between refreshes (G10); 0: logins that never expire. */
  loginMs?: number;
  /** The merge train's moves: the share of approvals after which the repo's next car run has a flaky job, and pushes to a default branch outside the queue over the day. */
  flaky?: number;
  outsidePushes?: number;
};

/**
 * The simulated 1,000-item day (design 10.2): `maintainers` people with Task Runners opted in for every repo approve `items`
 * PRs over 24 hours across `repos` repos, one with slow CI; a share of PRs have red CI, conflicts or infra failures, and
 * runners go offline. Each approval is a `merge` or `review and merge` comment a few minutes after the PR opens.
 */
export function dayScenario(o: DayOptions = {}): Scenario {
  const r = rng(o.seed ?? 1);
  const nItems = o.items ?? 1000, nRepos = o.repos ?? 20, nPeople = o.maintainers ?? 20;
  const repos = Array.from({ length: nRepos }, (_, i) => `repo-${String(i + 1).padStart(2, "0")}`);
  const people = Array.from({ length: nPeople }, (_, i) => `maintainer-${String(i + 1).padStart(2, "0")}`);
  const loginMs = o.loginMs ?? 8 * HOUR;
  const steps: Scenario["steps"] = [{ atMs: 0, act: async (w) => {
    const s = sim(w);
    s.state.repos.get(repos[0]!)!.ciMs = o.slowCiMs ?? 45 * MIN;
    for (const repo of repos.slice(1)) s.state.repos.get(repo)!.ciMs = o.ciMs ?? 10 * MIN;
    w.runners.latency(o.turnMs ?? 4 * MIN);
    for (const p of people) await w.runners.connect(p, { slots: 4, optIn: { repos: "all" } });
    // Each runner's Claude login started at another time of its lifetime.
    for (const [i, p] of people.entries()) if (loginMs) s.runners.claudeLogin(p, Math.round(((i + 1) / people.length) * loginMs), loginMs);
    for (const repo of repos) await s.github.approveMainFix(repo, people[0]!);
  } }];
  for (let i = 0; i < nItems; i++) {
    const at = Math.floor(r.float() * 24 * HOUR);
    const repo = r.pick(repos), by = r.pick(people);
    const red = r.chance(o.red ?? 0.1), conflict = r.chance(o.conflict ?? 0.05), infra = r.chance(o.infra ?? 0.02);
    const text = r.chance(0.3) ? "review and merge" : "merge";
    const delay = r.int(1, 20) * MIN;
    // A partner PR opens beside this one in the same repo: their combination fails CI though each passes alone (G9), or they
    // touch the same lines (G1). The default branch then moves in what both touch, so their CI is stale and they share a batch.
    const pairing: "semantic" | "textual" | null = !red && r.chance(o.semantic ?? 0.06) ? "semantic" : !red && r.chance(o.textual ?? 0.04) ? "textual" : null;
    const withMain = !red && !pairing && r.chance(o.withMain ?? 0.03);
    let key: ItemKey | null = null;
    let partner: ItemKey | null = null;
    steps.push({ atMs: at, act: async (w) => {
      key = await w.github.openPr({ repo, author: `author-${i % 97}` });
      if (red) await w.github.checks(key, { state: "red", failing: [{ id: `test ${repo}::case_${i}`, check: SIM_CHECK }], durationMs: sim(w).state.repos.get(repo)!.ciMs });
      if (conflict) await w.github.mergeable(key, "conflicting");
      if (infra) w.pods.fail("workspace", "workspace", 1);
      if (pairing) {
        partner = await w.github.openPr({ repo, author: `author-${(i + 50) % 97}` });
        sim(w).github.pair(key, partner, pairing);
      }
    } });
    // Once their CI started: the default branch moves in what they touch (stale CI), or so that this PR now fails merged with it (G11, G12).
    if (pairing || withMain) steps.push({ atMs: at + 1, act: async (w) => {
      const s = sim(w);
      if (!key || s.github.item(key).state !== "open") return;
      if (withMain) s.github.failsWithMain(key, [{ id: `test ${repo}::with_main_${i}`, check: SIM_CHECK }]);
      else for (const k of [key, partner]) if (k) s.github.touch(k);
      await s.github.mainMoves(repo);
    } });
    if (pairing) steps.push({ atMs: at + delay, act: async (w) => { if (partner) await w.github.comment(partner, by, `${SIM_MENTION} merge`); } });
    steps.push({ atMs: at + delay, act: async (w) => { if (key) await w.github.comment(key, by, `${SIM_MENTION} ${text}`); } });
    if (o.flaky && r.chance(o.flaky)) steps.push({ atMs: at + delay + 1, act: async (w) => sim(w).github.flakyNext(repo) });
  }
  for (let i = 0; i < (o.outsidePushes ?? 0); i++) {
    const at = Math.floor(r.float() * 24 * HOUR), repo = r.pick(repos);
    steps.push({ atMs: at, act: (w) => sim(w).github.mainMoves(repo) });
  }
  for (let i = 0; i < (o.outages ?? 10); i++) {
    const at = Math.floor(r.float() * 23 * HOUR), who = r.pick(people), back = r.int(30, 120) * MIN;
    steps.push({ atMs: at, act: (w) => w.runners.disconnect(who) });
    steps.push({ atMs: at + back, act: (w) => w.runners.connect(who) });
  }
  return { name: `day ${o.seed ?? 1}`, repos, maintainers: people, steps, settleMs: 6 * HOUR };
}
