// The scheduler's score (the resource-aware scheduler, step 3): one function every dispatcher orders its waiting requests by, so
// the next free unit of any resource goes to the work that brings merges soonest per unit of what it still needs (the c-μ rule,
// with aging). Pure: src/sched/score-read.ts reads the context, src/sched/pass.ts scores the waiting requests and stores the
// result, and the Task Runner routing (src/runner/core-route.ts claimOrder) sorts by it in memory.
//
//   score = band × BAND_SPAN + tier × TIER_SPAN + W × A / C
//
//   band  2: a red-main PR's task or a red merge car's fix; 1: the merge path (onMergePath); 0: the rest. A band always beats the
//         ones below it: the in-band part is kept under BAND_SPAN.
//   tier  the item's weight tier (weightTierOf): 2 urgent, 1 high, 0 the rest. In a band an urgent item's task always goes before a
//         high one's, and that before the rest, however long the lighter one waited (the model-call queue's rule, agents/call.ts
//         sortQueue): W × A / C is kept under TIER_SPAN.
//   W     item weight × p_merge(merge stage) × U, where p_merge is how likely work at that stage ends in a merge (the fixed P_MERGE
//         table, replaced per stage by the last days' history once it has MIN_ODDS_SAMPLES samples) and U the item's urgency from
//         its priority rating (P2 or unrated: 1).
//   A     1 + waited ÷ τ, τ from the `sched_tau_minutes` setting, waited from when the task became runnable (its creation, or
//         the end of its retry backoff `not_before` when later): in a tier, a weight-2 task
//         passes a fresh weight-6 one of the same stage and cost after (6/2 − 1)·τ.
//   C     the remaining cost to merge as a dominant share: for each resource, the p50 time of the task's remaining stages
//         (resource_estimates, src/data/sched estimateOf) over the units it has now, in minutes; the largest share, at least C_FLOOR.
//         A kept workspace volume drops the seeding stage; the item's size rating scales its session and model calls.
//
// With `sched_strict_people_first` on (the default), a person's task adds STRICT_SPLIT inside its band, above the tiers, and the
// claim order (claimRankOf) puts people's work before automatic work in bands 0 and 1: a person's band-0 task goes before an
// automatic band-1 one. A score orders only the next free unit:
// nothing running is pre-empted.
import { estimateOf, type EstimateTable } from "../data/sched/index.ts";
import { AUTO_RULE, onMergePath, WEIGHT_WORDS, type ItemRow } from "../item/contract.ts";
import { DEFAULT_BAND } from "../rank/level.ts";
import { SIZES, type Size } from "../rank/score.ts";
import { KIND_STAGES, type KindStage, type StageResource, type Task, type TaskKind } from "../task/contract.ts";

/** What one band spans: the in-band part stays below it. */
export const BAND_SPAN = 1e6;
/** With strict people-first on, a person's task adds this inside its band, above every tier. */
export const STRICT_SPLIT = BAND_SPAN / 2;
/** What one weight tier spans inside a band (tiers 0 to 2 stay below STRICT_SPLIT, which is a multiple of it). */
export const TIER_SPAN = BAND_SPAN / 10;
/** The weight tier of an item weight: 2 urgent, 1 high, 0 the rest (remote/level.ts weightTier, by weight). */
export const weightTierOf = (weight: number): number => (weight >= WEIGHT_WORDS.urgent ? 2 : weight >= WEIGHT_WORDS.high ? 1 : 0);
/** τ when the setting is not read: one hour. */
export const TAU_MS = 3600_000;
/** The smallest cost (minutes of the scarcest resource's share), so a task whose stages are all unmeasured or tiny cannot win alone. */
export const C_FLOOR = 0.1;
/** A stage's merge history replaces its P_MERGE entry only with this many samples. */
export const MIN_ODDS_SAMPLES = 20;

/** The resources the cost counts: the ones whose units the scheduler reads live. GitHub's write budget and external CI have none. */
export const COST_RESOURCES = ["workspace", "inference", "build"] as const satisfies readonly StageResource[];
export type CostResource = (typeof COST_RESOURCES)[number];
/** Units when none were read: the workspace pool's and build pods' default slots, one runner's Max calls at once. */
export const DEFAULT_UNITS: Readonly<Record<CostResource, number>> = { workspace: 130, inference: 4, build: 80 };

export type SchedBand = 0 | 1 | 2;

/** Where the task's item stands on its way to a merge, for p_merge. */
export const MERGE_STAGES = ["approved-push", "approved-review", "started-pr", "unstarted-pr", "issue"] as const;
export type MergeStage = (typeof MERGE_STAGES)[number];
/**
 * p_merge before history: a pushing task on a PR approved for merge, a review of one, work on a started PR, on an unstarted PR, on
 * an issue (which has a PR to open first).
 */
export const P_MERGE: Readonly<Record<MergeStage, number>> = { "approved-push": 0.9, "approved-review": 0.8, "started-pr": 0.5, "unstarted-pr": 0.3, issue: 0.2 };

/** How much a size rating scales a task's session and model calls. */
export const SIZE_FACTOR: Readonly<Record<Size, number>> = { S: 0.5, M: 1, L: 2, XL: 4 };

/** What the score reads beside the task: τ, the strict setting, the estimates, the learned merge odds and the live units. */
export type ScoreCtx = {
  tauMs: number;
  strict: boolean;
  estimates: EstimateTable;
  /** Learned p_merge per stage (only stages with MIN_ODDS_SAMPLES samples); the rest take P_MERGE. */
  odds: ReadonlyMap<MergeStage, number>;
  units: Readonly<Record<CostResource, number>>;
};

export const DEFAULT_SCORE_CTX: ScoreCtx = { tauMs: TAU_MS, strict: true, estimates: new Map(), odds: new Map(), units: DEFAULT_UNITS };

/** One task as the score reads it. */
export type ScoreInput = {
  repo: string;
  kind: TaskKind;
  band: SchedBand;
  stage: MergeStage;
  /** Item weight, 1 to 10. */
  weight: number;
  /** The item's urgency band from its rating (src/rank/level.ts bandOf: 4 for P0 down to 0 for P4); null: unrated. */
  level: number | null;
  /** The item's size rating; null: none. */
  size: Size | null;
  /** A person asked for, started or approved it. */
  person: boolean;
  /** Its session holds a workspace volume: no seeding. */
  kept: boolean;
  /** When it became runnable (taskInput: its creation, or its retry backoff's end when later), ms since the epoch. */
  since: number;
  /** The stage it waits at (its remaining stages start there); absent: its first. */
  from?: string;
};

const person = (login: string | null | undefined): boolean => !!login && login !== AUTO_RULE;

/** The band of a task: 2 for a red-main PR's task or a red merge car's fix, 1 on the merge path, else 0. */
export function schedBand(task: Pick<Task, "kind" | "scope" | "pushes" | "trigger">, row: Pick<ItemRow, "kind" | "goal" | "redMain"> & { approved: object | null }): SchedBand {
  if (row.redMain !== null || task.trigger?.carFix) return 2;
  return onMergePath(task, row) ? 1 : 0;
}

/** The merge stage of a task (p_merge): on a PR approved for merge a pushing task or a review, else a started or unstarted PR, or an issue. */
export function mergeStageOf(task: Pick<Task, "pushes">, row: Pick<ItemRow, "kind" | "goal"> & { approved: object | null; started: object | null }): MergeStage {
  if (row.kind !== "pr") return "issue";
  if (row.goal === "merge" && row.approved !== null) return task.pushes ? "approved-push" : "approved-review";
  return row.started !== null || row.approved !== null ? "started-pr" : "unstarted-pr";
}

/** Whether a person asked for, started or approved the task's work (the claim classes' people's work). */
export const personsWork = (requestedBy: string | null | undefined, row: { approved: { login: string } | null; started: { login: string } | null }): boolean =>
  person(requestedBy) || person(row.approved?.login) || person(row.started?.login);

/** The urgency band and size an item_rank score holds (src/rank/score.ts keeps the level in the ten-thousands, the size in the hundreds). */
export function ratingsOf(rank: number | null): { level: number | null; size: Size | null } {
  if (rank === null || !Number.isFinite(rank)) return { level: null, size: null };
  const sizeRank = Math.floor(rank / 100) % 10;
  return { level: Math.floor(rank / 10000), size: SIZES[SIZES.length - 1 - sizeRank] ?? null };
}

/** The task kind's stages from `from` on (all of them when it names none of its stages). */
export function remainingStages(kind: TaskKind, from?: string): readonly KindStage[] {
  const all = KIND_STAGES[kind] ?? [];
  const at = from === undefined ? -1 : all.findIndex((s) => s.stage === from);
  return at < 0 ? all : all.slice(at);
}

/** p_merge of a stage: its learned value, else P_MERGE. */
export const pMerge = (stage: MergeStage, ctx: Pick<ScoreCtx, "odds">): number => ctx.odds.get(stage) ?? P_MERGE[stage];

/** U: 1 for P2 or unrated, a quarter more per level above and less per level below (P0 1.5, P4 0.5). */
export const urgencyOf = (level: number | null): number => (level === null ? 1 : Math.max(0.25, 1 + 0.25 * (level - DEFAULT_BAND)));

/** C: the largest share of any counted resource the remaining stages need, in minutes per unit, at least C_FLOOR. */
export function costOf(i: Pick<ScoreInput, "repo" | "kind" | "size" | "kept" | "from">, ctx: Pick<ScoreCtx, "estimates" | "units">): number {
  const need: Record<CostResource, number> = { workspace: 0, inference: 0, build: 0 };
  const scale = i.size ? SIZE_FACTOR[i.size] : 1;
  for (const s of remainingStages(i.kind, i.from)) {
    if (!(COST_RESOURCES as readonly string[]).includes(s.resource)) continue;
    if (i.kept && s.resource === "workspace" && s.stage === "seed") continue;
    const ms = estimateOf(ctx.estimates, { resource: s.resource, repo: i.repo, kind: i.kind, stage: s.stage }).p50;
    const scaled = s.resource === "inference" || (s.resource === "workspace" && s.stage === "session") ? ms * scale : ms;
    need[s.resource as CostResource] += scaled;
  }
  let share = 0;
  for (const r of COST_RESOURCES) share = Math.max(share, need[r] / 60_000 / Math.max(1, ctx.units[r]));
  return Math.max(C_FLOOR, share);
}

/** The score of a task at `nowMs` (higher first). */
export function score(i: ScoreInput, ctx: ScoreCtx, nowMs: number): number {
  const w = Math.max(1, i.weight) * pMerge(i.stage, ctx) * urgencyOf(i.level);
  const waited = Number.isFinite(i.since) ? Math.max(0, nowMs - i.since) : 0;
  const a = 1 + waited / Math.max(1, ctx.tauMs);
  const part = (w * a) / costOf(i, ctx);
  return baseOf(i.band, i.weight, i.person, ctx.strict) + Math.min(part, TIER_SPAN - 1);
}

/** The part of a score that its band, people-first split and weight tier give; the rest stays under TIER_SPAN. */
export const baseOf = (band: number, weight: number, person: boolean, strict: boolean): number =>
  band * BAND_SPAN + (strict && person ? STRICT_SPLIT : 0) + weightTierOf(weight) * TIER_SPAN;

/** The item row fields a task's score reads. */
export type ScoreRow = Pick<ItemRow, "kind" | "goal" | "weight" | "redMain" | "approved" | "started">;

/**
 * The ScoreInput of a task of `row`, waiting since its creation: `sched` the item's rank score and whether its session keeps a
 * workspace (unknown: unrated, not kept), `from` the stage it waits at.
 */
export function taskInput(task: Pick<Task, "item" | "kind" | "scope" | "pushes" | "trigger" | "requestedBy" | "createdAt"> & { notBefore?: string | null }, row: ScoreRow, sched?: { rank: number | null; kept: boolean } | null, from?: string): ScoreInput {
  const { level, size } = ratingsOf(sched?.rank ?? null);
  return {
    repo: task.item.repo, kind: task.kind, band: schedBand(task, row), stage: mergeStageOf(task, row), weight: row.weight, level, size,
    person: personsWork(task.requestedBy?.login, row), kept: sched?.kept ?? false, since: runnableSince(task), ...(from !== undefined && { from }),
  };
}

/** When a task became runnable: its creation, or the end of its retry backoff when that is later. */
function runnableSince(task: { createdAt: string; notBefore?: string | null }): number {
  const created = Date.parse(task.createdAt), backoff = task.notBefore ? Date.parse(task.notBefore) : NaN;
  return Number.isFinite(backoff) && backoff > created ? backoff : created;
}

/** The band of a score. */
export const bandOfScore = (s: number): number => Math.floor(s / BAND_SPAN);

/**
 * The claim rank of a score, higher first: band 2 (a red main's work) above all; below it, with strict people-first on (a person's
 * score carries STRICT_SPLIT), people's work before automatic work, so an automatic merge path never holds back what a person asked
 * for, and the merge path first inside each. Without people-first, the band.
 */
export function claimRankOf(s: number): number {
  const band = bandOfScore(s);
  if (band >= 2) return 4;
  return (s - band * BAND_SPAN >= STRICT_SPLIT ? 2 : 0) + Math.max(0, band);
}

/** Claim order of two scores (for sort): claim rank, then score, both highest first. */
export const byClaim = (a: number, b: number): number => claimRankOf(b) - claimRankOf(a) || b - a;

/**
 * A score as stored: its band, people-first split and tier, and 3 significant digits of the rest, so aging rewrites a row only now
 * and then.
 */
export function quantize(s: number): number {
  const base = Math.floor(s / TIER_SPAN) * TIER_SPAN, part = s - base;
  if (part <= 0) return base;
  const step = 10 ** (Math.floor(Math.log10(part)) - 2);
  return base + Math.min(TIER_SPAN - 1, Math.round(part / step) * step);
}

/** Build priorities per band: a gate build's priority is BUILD_BAND_SPAN × band plus 0 to BUILD_BAND_SPAN − 1 from its in-band part. */
export const BUILD_BAND_SPAN = 30;
/**
 * The merge train's own builds (a car's tip, a repin), AutoCraft CI on the default branch and on a PR on the merge path: the top of
 * band 1, which band-1 gate builds stay below.
 */
export const TRAIN_PRIORITY = 2 * BUILD_BAND_SPAN - 1;

const gateBand = (s: number): number => Math.max(0, Math.min(2, bandOfScore(s)));
/** The most a gate build's in-band part adds to its band's floor (gatePriority stays at or below it). */
const gateTop = (band: number): number => (band === 1 ? TRAIN_PRIORITY - BUILD_BAND_SPAN - 1 : BUILD_BAND_SPAN - 1);

/** The rest of a score (W × A / C) from which a gate build has the top slot of its part. */
const GATE_REST_TOP = 1000;

/**
 * A gate build's priority in its band. The band's gateTop + 1 slots are split, in order, by the score's people-first split (only
 * with `strict` on), its weight tier and the build's readiness: a group per people/tier pair (6 with strict on, else 3), equal
 * slots each (where they do not divide, as in band 1, the highest groups get one fewer), a group's lower half (rounded down) for
 * builds that are not fully ready and the rest for fully ready ones. That part's slots are spread evenly over the log of the rest of
 * the score (W × A / C) up to GATE_REST_TOP; a part has only 2 or 3 of them with strict on and 4 or 5 off, so builds with close
 * scores tie and the claim takes the older (byClaimOrder). So people's work goes before automatic work and urgent before lighter
 * whether a build is ready or not, and a fully ready build only before the builds of its own group. Never above the band's floor +
 * gateTop (in band 1 below TRAIN_PRIORITY) and never below 0.
 */
function gatePriority(s: number, ready: boolean, strict: boolean): number {
  const band = gateBand(s), part = Math.max(0, s - band * BAND_SPAN);
  const person = strict && part >= STRICT_SPLIT;
  const tier = Math.max(0, Math.min(2, Math.floor((part - (person ? STRICT_SPLIT : 0)) / TIER_SPAN)));
  const rest = part % TIER_SPAN;
  const groups = strict ? 6 : 3, group = (person ? 3 : 0) + tier;
  const startOf = (g: number): number => Math.ceil((g * (gateTop(band) + 1)) / groups);
  const start = startOf(group), size = startOf(group + 1) - start, notReady = Math.floor(size / 2);
  const len = ready ? size - notReady : notReady;
  const slot = Math.min(len - 1, Math.floor((len * Math.log2(1 + rest)) / Math.log2(1 + GATE_REST_TOP)));
  return band * BUILD_BAND_SPAN + start + (ready ? notReady : 0) + slot;
}

/**
 * build_tasks.priority of a gate build of a task with score `s` (`strict`: the sched_strict_people_first setting): in its band, by
 * people-first, then weight tier, below the fully ready builds of its people/tier group (gatePriority); in band 1 below
 * TRAIN_PRIORITY. At least 0, so above pr-build, warm and nightly.
 */
export const priorityOf = (s: number, strict: boolean): number => gatePriority(s, false, strict);

/**
 * build_tasks.priority of a fully ready gate build (its item waits only on it) of a task with score `s`: in the upper part of its
 * people/tier group in its band, above every build of that group that is not fully ready (priorityOf), but below the groups of
 * people's work (with `strict` on) and of a higher tier; in band 1 still below TRAIN_PRIORITY.
 */
export const topPriorityOf = (s: number, strict: boolean): number => gatePriority(s, true, strict);

/**
 * build_tasks.priority of an AutoCraft CI run (`autocraft-ci`): on the default branch (it tells whether main is red) and on a PR
 * whose live work is on the merge path, TRAIN_PRIORITY; on a red-main PR the top of band 2; else band 1's floor, so CI never waits
 * behind gate builds of work nobody approved. `band`: the highest band of the PR's live tasks (null: none, or the default branch).
 */
export function ciPriorityOf(onMain: boolean, band: number | null): number {
  if (onMain || band === 1) return TRAIN_PRIORITY;
  if (band === 2) return 3 * BUILD_BAND_SPAN - 1;
  return BUILD_BAND_SPAN;
}
