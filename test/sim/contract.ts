// Core v2 contract: the simulator (design 10.2). T1.13 builds the fakes and the scenarios; T2.7's smoke run drives the
// real core steps through them. The fakes implement the seams of CoreDeps (src/runner/core-steps.ts) plus the outside
// world the core reads: GitHub through the mirror tables, Task Runners, pods and the clock.
import type { Db } from "../../src/db/index.ts";
import type { CoreDeps, StepReport } from "../../src/runner/core-steps.ts";
import type { FailingTest, ItemKey, State, Wait } from "../../src/item/contract.ts";
import type { InfraLayer, SessionReport, TaskKind } from "../../src/task/contract.ts";
import type { Violation } from "../../src/item/sweep.ts";

/** Simulated time. Every step and fake reads `now()`; nothing in a scenario reads the wall clock. */
export interface SimClock {
  now(): string;
  /** Moves time forward; due fake work (CI finishing, a runner coming back) happens on the way. */
  advance(ms: number): Promise<void>;
}

/** GitHub as the core sees it: writes go into the mirror tables and send the events a webhook or poll would. */
export interface FakeGithub {
  openPr(o: { repo: string; author: string; draft?: boolean; fork?: boolean }): Promise<ItemKey>;
  openIssue(o: { repo: string; author: string }): Promise<ItemKey>;
  /** A push by someone other than AutoCraft; returns the new head. */
  push(item: ItemKey, by: string): Promise<string>;
  /** Check results at a head; `durationMs` delays them on the clock. */
  checks(item: ItemKey, o: { state: "green" | "red"; failing?: FailingTest[]; transient?: boolean; durationMs?: number }): Promise<void>;
  mergeable(item: ItemKey, state: "mergeable" | "conflicting"): Promise<void>;
  mainCi(repo: string, o: { red: boolean; failing?: FailingTest[] }): Promise<void>;
  /** A comment, read by the command reader as on GitHub. */
  comment(item: ItemKey, author: string, body: string): Promise<void>;
  /** The writes the core made, in order: pushes, comments, merges, closes, approvals. */
  writes(): { at: string; item: ItemKey | null; kind: string; as: string | null }[];
}

/**
 * Session work with a duration: the task needs `minutes` of session time in its workspace, counted across the runs that go
 * on in that workspace. A turn runs at most the session cap (SESSION_LIMIT_DEFAULTS.capMinutes) and is then stopped at the
 * cap; the rest is done by the run that goes on from the same workspace. `stalls`: that many turns first show no progress and
 * are stopped at the idle limit. When the work is done the turn reports `pushed`.
 */
export type SessionWork = { minutes: number; stalls?: number };
/** How a scripted turn ends: a report, an InfraLayer (that layer's InfraError), or session work with a duration. */
export type SimEnd = SessionReport | InfraLayer | SessionWork;

/** Task Runners: who is connected, and how each task kind's turns end. */
export interface FakeRunners {
  /** `optIn` null switches the runner to Manual only. */
  connect(login: string, o?: { slots?: number; optIn?: { repos: string[] | "all"; kinds?: TaskKind[] } | null }): Promise<void>;
  disconnect(login: string): Promise<void>;
  /** The reports the next turns of `kind` on `item` return, in order; an InfraLayer instead throws that layer's InfraError. */
  script(item: ItemKey, kind: TaskKind, ends: SimEnd[]): void;
  /** How long a turn takes on the clock. */
  latency(ms: number): void;
}

/** Workspace and build pods. */
export interface FakePods {
  ready(pool: "workspace" | "build", repo: string, ready: boolean): Promise<void>;
  /** The next `n` pod starts of the pool fail as infra at that layer. */
  fail(pool: "workspace" | "build", layer: InfraLayer, n: number): void;
}

/** One simulated world over one database. `deps` are the fakes as the core steps' seams. */
export type SimWorld = { db: Db; clock: SimClock; github: FakeGithub; runners: FakeRunners; pods: FakePods; deps: CoreDeps };

/** The core steps a scenario drives: the real ones of src/runner/core-steps.ts, or stubs before T2.7 merges. */
export type CoreSteps = {
  item(db: Db, now: string, deps?: Partial<CoreDeps>): Promise<StepReport>;
  task(db: Db, now: string, deps?: Partial<CoreDeps>): Promise<StepReport>;
  merge(db: Db, now: string, deps?: Partial<CoreDeps>): Promise<StepReport>;
  effects(db: Db, now: string, deps?: Partial<CoreDeps>): Promise<StepReport>;
  status(db: Db, now: string, deps?: Partial<CoreDeps>): Promise<StepReport>;
  sweep(db: Db, now: string): Promise<StepReport>;
};

/** A scenario: what people and the world do, at times from the start. */
export type Scenario = {
  name: string;
  repos: string[];
  maintainers: string[];
  steps: { atMs: number; act(world: SimWorld): Promise<void> }[];
  /** How long to run after the last step. */
  settleMs: number;
};

/** Where every item ended, and what the design's tests check (10.2). */
export type SimReport = {
  items: { item: ItemKey; state: State; wait: Wait | null; line: string }[];
  merged: number;
  /** Items in neither a terminal state nor a named wait or question at the end. */
  stuck: ItemKey[];
  violations: Violation[];
  sweepCorrections: number;
  /** The slowest single reducer step, in milliseconds of real time. */
  maxStepMs: number;
};

// The built entry points live beside this file: world.ts (`simWorld`, Sim = SimWorld plus the simulator's controls), run.ts
// (`runScenario`, SimReportFull = SimReport plus `outsideI8`, `writes`, `events`, `unapplied`, `mergeMs`) and smoke.ts (the
// 10-item smoke scenario: T1.13 runs it against stubs, T2.7 on real wiring). They import only types from here.
export { simWorld } from "./world.ts";
export { runScenario } from "./run.ts";
export { smokeScenario } from "./smoke.ts";
