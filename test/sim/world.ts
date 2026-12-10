// One simulated world (design 10.2): a fake GitHub over the mirror tables, fake Task Runners and pods, and the clock, over
// one database. The fakes are the seams of CoreDeps plus the outside world the core reads. Every write the core makes
// reaches GitHub only through them, so `writes()` is the complete record of what AutoCraft did.
import { createHash } from "node:crypto";
import type { Db } from "../../src/db/index.ts";
import { queryDb, type QueryDb } from "../../src/db/query-db.ts";
import type { Event, FailingTest, ItemId, ItemKey } from "../../src/item/contract.ts";
import type { Request, RequestResult } from "../../src/commands/contract.ts";
import { emit } from "../../src/item/events.ts";
import { request } from "../../src/commands/request.ts";
import { emitChecks } from "../../src/mirror-events.ts";
import { simClock, type Clock } from "./clock.ts";
import type { SimWorld } from "./contract.ts";
import { fakeGithub, type SimGithub } from "./github.ts";
import { fakeRunners, type SimRunners } from "./runners.ts";
import { fakePods, type SimPods } from "./pods.ts";
import { forgetProcessForTests } from "../../src/runner/core-steps.ts";
import { forgetFactsCaches } from "../../src/item/facts.ts";
import { forgetTold } from "../../src/merge/train/pass.ts";

/** The app's GitHub login, the author of its comments and the mention that addresses it. */
export const SIM_APP = "autocraft-sim[bot]";
export const SIM_MENTION = "@autocraft-sim";
/** The one required check of every simulated repo. */
export const SIM_CHECK = "ci / test";
/** The workflow run of the simulated check at a head. */
export const simRunId = (head: string): number => Number.parseInt(head.slice(0, 8), 16);
export const DEFAULT_CI_MS = 10 * 60_000;

/** A CI reading as the checks store hands it to the core (src/mirror-events.ts `emitChecks`). */
export type ChecksRow = { repo: string; number: number; head_oid: string; overall: string; checks: string; read_at: string };

/**
 * The core's entry points the fakes call: events (the mirror's, the runners', the pods'), a person's request, and the CI
 * readings of the checks store, which the store keys itself.
 */
export type SimCore = {
  emit(db: Db, ...events: Event[]): Promise<void>;
  request(db: Db, req: Request): Promise<RequestResult>;
  checks(db: Db, rows: ChecksRow[]): Promise<void>;
};

/** The real entry points. */
/** A request's facts are read and its events stamped at the time the sim sent it (`at`), not the wall clock. */
export const realCore: SimCore = { emit, request: (db, req) => request(db, req, req.at ? { now: () => req.at! } : {}), checks: emitChecks };

/** Entry points that only record what reached them, for running a scenario before the core is built. */
export function recordingCore(): SimCore & { events: Event[]; requests: Request[] } {
  const events: Event[] = [];
  const requests: Request[] = [];
  return {
    events,
    requests,
    emit: async (_db, ...e) => { events.push(...e); },
    request: async (_db, req) => {
      requests.push(req);
      return { kind: "refused", code: "core-off", line: "The core is not running." };
    },
    checks: async (_db, rows) => { events.push(...rows.map((r): Event => ({ item: { repo: r.repo, number: r.number }, at: "", key: `checks:${r.head_oid}:${r.overall}`, kind: "checks-changed", head: r.head_oid }))); },
  };
}

/** One write that reached GitHub, or a notice to a person. `head` is the head it was made at, where it names one. */
/** `askedBy`: on a push, the person who asked for its task (a person's work pushes beside an open question). */
export type Write = { at: string; item: ItemKey | null; kind: string; as: string | null; head?: string; detail?: string; askedBy?: string };

export type RepoSim = {
  name: string;
  defaultBranch: string;
  /** How long CI takes at a head when the scenario does not say. */
  ciMs: number;
  mainHead: string;
  mainRed: boolean;
  /** What fails at the default branch head: the failing set the train lands against when main is red. */
  mainFailing: FailingTest[];
  next: number;
  /** The PRs merged into the default branch, with when: what its CI runs on. */
  landed: Map<ItemId, number>;
  /** Every commit the default branch reaches (its head and all its ancestors). */
  onMain: Set<string>;
};

export type ItemSim = {
  key: ItemKey;
  kind: "pr" | "issue";
  author: string;
  state: "open" | "merged" | "closed";
  head: string | null;
  /** Every head in order, with who made it (null: AutoCraft). */
  heads: { sha: string; by: string | null; at: string }[];
  branch: string | null;
  fork: boolean;
  draft: boolean;
  mergeable: "mergeable" | "conflicting" | "unknown";
  /** The issue its merge closes (an implementation PR). */
  closes: ItemKey | null;
  /** Heads whose CI result the scenario gave, so no default result is written for them. */
  scripted: Set<string>;
  /** Heads whose fork runs wait for approval. */
  awaitingApproval: Set<string>;
  /** The last CI result at the head, for a rerun: transient failures pass on the rerun. */
  ci: Map<string, { state: "green" | "red" | "pending"; failing: FailingTest[]; transient: boolean }>;
  /** A red-main PR AutoCraft opened (open-red-main-pr). */
  redMain: boolean;
  /**
   * The PR fails only merged with the current default branch (G12): its pull_request runs test the merge commit and are red,
   * its head alone passes. A push that fixes it (a session seeded where the failure reproduces) clears it.
   */
  mergeOnly: FailingTest[] | null;
  /** The batch this PR is the batch PR of, when the merge mechanics opened it. */
  batchOf: number | null;
  /** When the default branch last moved in what the PR touches: CI started before it is stale. */
  touchedAt: number | null;
};

/**
 * What the simulator saw happen that a failure class (staging run 2, G1-G12) is about; check.ts `classFindings` reads it.
 * `mergeable`: a CI read that changed only the PR's mergeable state, with the item's last history line id then.
 * `seed`: a ci-fix try's workspace seed on a PR whose failure shows only merged with the default branch.
 * `idle`: a Task Runner that took no call while one waited for it, with its free slots.
 * `landing`: a merge AutoCraft made that left the default branch red.
 */
export type ClassEvent =
  | { kind: "mergeable"; at: string; item: ItemKey; lastLine: number }
  | { kind: "seed"; at: string; item: ItemKey; seed: string; reproduces: boolean }
  | { kind: "idle"; at: string; item: ItemKey; login: string; ms: number; why: string }
  | { kind: "landing"; at: string; item: ItemKey; why: string };

export type SimState = {
  db: Db;
  q: QueryDb;
  clock: Clock;
  core: SimCore;
  repos: Map<string, RepoSim>;
  items: Map<ItemId, ItemSim>;
  writes: Write[];
  /** Pushes and merges outside invariant I8 (design 2.5), found when they were made. */
  outsideI8: (Write & { why: string })[];
  /** When each item first got a command: it is expected to have a row from then on. */
  commanded: Map<ItemId, number>;
  seq: number;
  emitted: number;
  /** Pairs of PRs (`a|b`, item ids in order) whose combination fails CI though each passes alone (G9). */
  semantic: Set<string>;
  /** Pairs of PRs that touch the same lines: once one lands the other turns conflicting (G1). */
  textual: Set<string>;
  /**
   * Conflict resolutions AutoCraft keeps on its own side for a batch, by commit: the PR they resolve, and what the default branch
   * held then, whose conflicts with the PR they settle.
   */
  resolutions: Map<string, { item: ItemId; against: Set<ItemId> }>;
  classEvents: ClassEvent[];
  /** Every commit the fakes know, with its parents: what reaches what (git's ancestry, GitHub's merged-by-reachability). */
  graph: Map<string, SimCommit>;
  /** The workflow runs on each commit (a car's tip), oldest first: job-level results, reruns and cancels. */
  runs: Map<string, SimRun[]>;
  /** The merge train's invariants broken where the fakes saw it: (a) in the default branch's push, (b) at every move of it. */
  trainFindings: TrainFinding[];
  /**
   * The runner process the core steps run in: a restart moves it. What a stopped process awaited at a seam never returns to it,
   * as its job's process exited; the Task Runners finish its calls all the same.
   */
  process: number;
};

/**
 * A commit: its parents, and the PRs it adds on top of them (a PR head adds its PR, a car's merge commit nothing of its own). A
 * default-branch head is `whole`: its `holds` is everything landed, so what it holds is read without its ancestors.
 */
export type SimCommit = { parents: string[]; holds: ReadonlySet<ItemId>; at: number; whole: boolean };

/**
 * One job of a run. `failing`: the tests it fails (none: it passes), known at `doneAt`; `flaky`: it fails only on the first
 * attempt and passes when rerun.
 */
export type SimJob = { name: string; failing: FailingTest[]; flaky: boolean; doneAt: number; attempt: number };
/** A workflow run on a commit: its jobs settle one by one, so the first failed job shows while the others still run. */
export type SimRun = { id: number; repo: string; sha: string; workflow: string; createdAt: number; jobs: SimJob[]; cancelledAt: number | null };

/**
 * A merge-train invariant broken. `a`: the default branch moved by something other than a fast-forward, or to a commit with no green
 * run on that exact commit and new failures against the failing set main had; `b`: an ejected culprit's head became reachable from
 * the default branch.
 */
export type TrainFinding = { check: "a" | "b"; at: string; repo: string; sha: string; detail: string };

/** The job names of every simulated run: `test` fails what the commit's PRs break; `lint` is where a flaky failure shows, sooner. */
export const SIM_JOBS = { test: "test", lint: "lint" } as const;

/** Records a commit in the graph. */
export function addCommit(state: SimState, sha: string, parents: readonly string[], holds: Iterable<ItemId>, whole = false): void {
  if (!state.graph.has(sha)) state.graph.set(sha, { parents: [...parents], holds: new Set(holds), at: state.clock.ms(), whole });
}

/**
 * Whether `target` is `from` or one of its ancestors. With `repo` and `target` its default branch head, a commit the branch already
 * reaches is not followed: none but the head itself leads to the head.
 */
export function reaches(state: SimState, from: string, target: string, repo?: RepoSim): boolean {
  const prune = repo && target === repo.mainHead ? repo.onMain : null;
  const seen = new Set<string>();
  const todo = [from];
  for (let c = todo.pop(); c !== undefined; c = todo.pop()) {
    if (c === target) return true;
    if (seen.has(c) || prune?.has(c)) continue;
    seen.add(c);
    todo.push(...(state.graph.get(c)?.parents ?? []));
  }
  return false;
}

/** Moves the repo's default branch to `head`, adding what it newly reaches to `onMain`; returns those commits. */
export function advanceMain(state: SimState, r: RepoSim, head: string): Set<string> {
  const added = new Set<string>();
  const todo = [head];
  for (let c = todo.pop(); c !== undefined; c = todo.pop()) {
    if (added.has(c) || r.onMain.has(c)) continue;
    added.add(c);
    todo.push(...(state.graph.get(c)?.parents ?? []));
  }
  for (const c of added) r.onMain.add(c);
  r.mainHead = head;
  return added;
}

/** The PRs a commit holds: its own and every ancestor's. */
export function holdsOf(state: SimState, sha: string): Set<ItemId> {
  const out = new Set<ItemId>();
  const seen = new Set<string>();
  const todo = [sha];
  for (let c = todo.pop(); c !== undefined; c = todo.pop()) {
    if (seen.has(c)) continue;
    seen.add(c);
    const g = state.graph.get(c);
    if (!g) continue;
    for (const h of g.holds) out.add(h);
    if (!g.whole) todo.push(...g.parents);
  }
  return out;
}

/** The key of an unordered pair of items. */
export const pairKey = (a: ItemId, b: ItemId): string => (a < b ? `${a}|${b}` : `${b}|${a}`);

/** The world with the simulator's own controls beside the contract's fakes. */
export type Sim = SimWorld & {
  github: SimGithub; runners: SimRunners; pods: SimPods; clock: Clock; state: SimState;
  /** The runner restarts (a deploy): the task step in flight stops where it waits, and the next one goes on from what it left. */
  restart(): void;
};

/** `fns` whose calls made by a process that a restart stopped meanwhile never return (SimState.process). */
function ofProcess<T extends object>(state: SimState, fns: T): T {
  const never = (): Promise<never> => new Promise<never>(() => {});
  return Object.fromEntries(Object.entries(fns).map(([k, f]) => [k, typeof f !== "function" ? f : async (...a: unknown[]) => {
    const process = state.process;
    try {
      const r: unknown = await f(...a);
      return process === state.process ? r : await never();
    } catch (e) {
      if (process !== state.process) return await never();
      throw e;
    }
  }])) as T;
}

const sims = new WeakMap<SimWorld, Sim>();

/** The full simulator of a world simWorld built. */
export function sim(world: SimWorld): Sim {
  const s = sims.get(world);
  if (!s) throw new Error("sim: this world was not built by simWorld");
  return s;
}

/** A fresh 40-hex commit id. */
export function sha(state: SimState, label: string): string {
  return createHash("sha1").update(`${label}:${state.seq++}`).digest("hex");
}

/** Hands events to the core and counts them. */
export async function send(state: SimState, ...events: Event[]): Promise<void> {
  if (!events.length) return;
  state.emitted += events.length;
  await state.core.emit(state.db, ...events);
}

export type SimOptions = {
  /** The core's entry points; the real ones by default. */
  core?: SimCore;
  /** Default CI time of every repo. */
  ciMs?: number;
};

/** Builds the fakes over `db`, starting the clock at `start`. */
export function simWorld(db: Db, start: string, o: SimOptions = {}): Sim {
  // Each world is a process of its own: nothing an earlier world's core kept in memory (the merge train's car-of-one tries and
  // places told, the facts loader's answers, the task step's runs and runnable answers) carries over into it.
  forgetTold();
  forgetFactsCaches();
  forgetProcessForTests();
  const state: SimState = {
    db, q: queryDb(db), clock: simClock(start), core: o.core ?? realCore,
    repos: new Map(), items: new Map(), writes: [], outsideI8: [], commanded: new Map(), seq: 0, emitted: 0,
    semantic: new Set(), textual: new Set(), resolutions: new Map(), classEvents: [], graph: new Map(), runs: new Map(), trainFindings: [], process: 0,
  };
  const pods = fakePods(state);
  const runners = fakeRunners(state, pods);
  const github = fakeGithub(state, o.ciMs ?? DEFAULT_CI_MS);
  const world: Sim = {
    db, clock: state.clock, github, runners, pods, state,
    deps: {
      session: { turn: runners.turn, earlierCall: runners.earlierCall, workspace: ofProcess(state, pods.workspace) },
      gate: ofProcess(state, { ...pods.gate, push: github.gatePush }), send: github.sendEffect, merge: github.mergeAdapter,
    },
    restart() {
      state.process++;
      forgetProcessForTests();
    },
  };
  sims.set(world, world);
  return world;
}
