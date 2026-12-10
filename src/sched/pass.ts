// The scheduler's leader pass (the resource-aware scheduler, step 3): every CORE_EVERY_MS, and soon after a job or build task ends
// or the model queue moves (src/runner/runner.ts schedTick), it scores every live task once (src/sched/score.ts), hands the scores
// to the runner's task-job order, and stores build_tasks.priority of each queued gate build, train build and AutoCraft CI run, in
// bands above pr-build, warm and nightly; a gate build its item waits on alone in the upper part of its people/tier group in its band. Only the values that changed are written, as row writes (no writer lock). Budget:
// PASS_CPU_MS of CPU and PASS_ROUND_TRIPS round trips; a pass over it says so in the runner's log, beside the stalls.
import type { Db } from "../db/index.ts";
import { loadSchedRequests, saveSchedScores, type SchedRequests, type SchedTask, type SchedWrites } from "../data/sched/index.ts";
import { AUTOCRAFT_CI_STEP } from "../data/build/index.ts";
import { BUILD_STAGES } from "./estimates.ts";
import { loadScoreContext } from "./score-read.ts";
import { bandOfScore, ciPriorityOf, priorityOf, score, taskInput, topPriorityOf, TRAIN_PRIORITY, type ScoreCtx, type ScoreInput } from "./score.ts";
import type { Task, TaskKind } from "../task/contract.ts";
import type { ItemRow } from "../item/contract.ts";

/** The CPU a pass may take, in ms, and the round trips it may make. */
export const PASS_CPU_MS = 50;
export const PASS_ROUND_TRIPS = 3;
/** The merge train's own build steps: a car's tip (src/merge/train/ci.ts) and a repin (src/merge/train/repin.ts REPIN_STEP). */
export const TRAIN_STEPS: readonly string[] = ["merge-batch", "merge-repin"];

export type PassResult = {
  /** Each live task's score at its first stage, by task id: the runner's task-job order reads it. */
  scores: Map<number, number>;
  /** Whether the pass's people-first split was on (sched_strict_people_first): the runner's order of unscored tasks follows it. */
  strict: boolean;
  /** Rows changed. */
  written: number;
  /** CPU of the scoring, ms, and the pass's round trips and statements. */
  cpuMs: number;
  roundTrips: number;
  statements: number;
};

const byLogin = (login: string | null) => (login === null ? null : { login, at: "", via: "github" as const });

/** A SchedTask as the score reads it, at stage `from`. */
function inputOf(t: SchedTask, from?: string): ScoreInput {
  const task = { item: { repo: t.repo, number: t.number }, kind: t.kind as TaskKind, scope: t.scope as Task["scope"], pushes: t.pushes, trigger: t.trigger, requestedBy: byLogin(t.requestedBy), createdAt: t.createdAt, notBefore: t.notBefore };
  const row = {
    kind: t.item.kind as ItemRow["kind"], goal: t.item.goal as ItemRow["goal"], weight: t.item.weight, redMain: t.item.redMain ? [] : null,
    approved: byLogin(t.item.approvedBy), started: byLogin(t.item.startedBy),
  };
  return taskInput(task, row, { rank: t.rank, kept: t.kept }, from);
}

/**
 * The scores of one pass and the build priorities that changed, from the rows read. Pure. A build task is banded only when it is a
 * gate build of a live task (BUILD_STAGES), one of the merge train's (TRAIN_STEPS) or an AutoCraft CI run (ciPriorityOf, by the
 * highest band of its PR's live tasks), and never when its priority is below 0 (pr-build, warm, nightly). A fully ready gate build
 * (the only queued build of its task, whose item has no other live task: the item waits only on it) goes in the upper part of its
 * people/tier group in its band (topPriorityOf), so it is served before that group's other gate builds; people's work (with
 * strict people-first on) and higher tiers still go first, whether ready or not.
 */
export function planScores(rows: SchedRequests, ctx: ScoreCtx, nowMs: number): { scores: Map<number, number>; writes: SchedWrites } {
  const tasks = new Map(rows.tasks.map((t) => [t.id, t]));
  const scores = new Map(rows.tasks.map((t) => [t.id, score(inputOf(t), ctx, nowMs)]));
  const itemBand = new Map<string, number>();
  for (const t of rows.tasks) {
    const key = `${t.repo}#${t.number}`, band = bandOfScore(scores.get(t.id)!);
    if (band > (itemBand.get(key) ?? -1)) itemBand.set(key, band);
  }
  // Fully ready: a gate build that is the only queued build of its task, whose item has no other live task.
  const buildsOf = new Map<number, number>(), tasksOf = new Map<string, number>();
  for (const b of rows.builds) if (b.task !== null) buildsOf.set(b.task, (buildsOf.get(b.task) ?? 0) + 1);
  for (const t of rows.tasks) tasksOf.set(`${t.repo}#${t.number}`, (tasksOf.get(`${t.repo}#${t.number}`) ?? 0) + 1);
  const writes: SchedWrites = { builds: [] };
  for (const b of rows.builds) {
    if (b.priority < 0) continue;
    let p: number | null = null;
    if (TRAIN_STEPS.includes(b.step)) p = TRAIN_PRIORITY;
    else if (b.step === AUTOCRAFT_CI_STEP) p = ciPriorityOf(b.number === null, b.number === null ? null : itemBand.get(`${b.repo}#${b.number}`) ?? null);
    else if (BUILD_STAGES.includes(b.step) && b.task !== null && tasks.has(b.task)) {
      const t = tasks.get(b.task)!, s = score(inputOf(t, b.step), ctx, nowMs);
      p = buildsOf.get(b.task) === 1 && tasksOf.get(`${t.repo}#${t.number}`) === 1 ? topPriorityOf(s, ctx.strict) : priorityOf(s, ctx.strict);
    }
    if (p !== null && p !== b.priority) writes.builds.push({ id: b.id, priority: p });
  }
  return { scores, writes };
}

const cpuNow = (): number => {
  const u = process.threadCpuUsage?.() ?? process.cpuUsage();
  return (u.user + u.system) / 1000;
};

/** One pass at `nowMs`: one read wave (the context's cached reads join it), the scoring, and one batch of the changed rows. */
export async function schedPass(db: Db, nowMs: number, o: { log?: (line: string) => void } = {}): Promise<PassResult> {
  let cpuMs = 0;
  const { value, stats } = await db.meter(async () => {
    const [rows, ctx] = await db.together(() => Promise.all([loadSchedRequests(db), loadScoreContext(db, nowMs)]));
    const cpu = cpuNow();
    const plan = planScores(rows, ctx, nowMs);
    cpuMs = cpuNow() - cpu;
    const written = plan.writes.builds.length ? await saveSchedScores(db, plan.writes) : 0;
    return { scores: plan.scores, strict: ctx.strict, written, requests: rows.builds.length };
  });
  const out: PassResult = { scores: value.scores, strict: value.strict, written: value.written, cpuMs, roundTrips: stats.roundTrips, statements: stats.statements };
  if (cpuMs > PASS_CPU_MS || stats.roundTrips > PASS_ROUND_TRIPS) {
    o.log?.(`scheduler pass over budget: ${cpuMs.toFixed(1)} ms CPU (budget ${PASS_CPU_MS}), ${stats.roundTrips} round trips (budget ${PASS_ROUND_TRIPS}), `
      + `${value.scores.size} tasks, ${value.requests} requests, ${value.written} rows written`);
  }
  return out;
}
