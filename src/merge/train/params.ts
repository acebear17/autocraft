// A repo's train parameters for one pass: its merge settings joined with what its recent cars measure (metrics.ts).
import { readConfig, REPO_SETTINGS, settingKey } from "../../data/control/index.ts";
import type { Db } from "../../db/index.ts";
import { TRAIN_HOLD_AUTO_MS } from "../../stages/registry.ts";
import { loadMetrics } from "./metrics.ts";
import type { Params, TrainMetrics, TrainSettings } from "./types.ts";

/** The layer target n = LAYER_PASS / ejection share: a layer of n PRs passes its first run about half the time. */
export const LAYER_PASS = 0.7;
export const LAYER_BOUNDS: readonly [min: number, max: number] = [8, 60];
/** The ejection share assumed while a repo has too few ended cars to measure it (a busy repo's share of PRs that fail when integrated). */
export const EJECTION_SHARE_DEFAULT = 0.05;

const clamp = (v: number, [lo, hi]: readonly [number, number]): number => Math.min(hi, Math.max(lo, v));

/** The repo's merge settings. */
export async function trainSettings(db: Db, repo: string): Promise<TrainSettings> {
  const defs = [REPO_SETTINGS.mergeQuietMinutes, REPO_SETTINGS.mergeHoldMinutes, REPO_SETTINGS.mergeRuns, REPO_SETTINGS.mergeBeta];
  const c = (await readConfig(db, defs.map((d) => settingKey(d.name, repo)))).repo(repo);
  return { quietMinutes: c.mergeQuietMinutes, holdMinutes: c.mergeHoldMinutes, runs: c.mergeRuns, beta: c.mergeBeta };
}

/** Params from settings and metrics: hold C / 6 clamped 5–15 minutes unless set, pace C / K, layer target 0.7 / ejection share clamped 8–60. */
export function paramsOf(repo: string, s: TrainSettings, m: TrainMetrics): Params {
  const ciMs = m.ciMs;
  const runs = Math.max(1, s.runs);
  const share = m.ejectionShare ?? EJECTION_SHARE_DEFAULT;
  return {
    repo,
    ciMs,
    quietMs: s.quietMinutes * 60_000,
    holdMs: s.holdMinutes !== null ? s.holdMinutes * 60_000 : clamp(ciMs / 6, TRAIN_HOLD_AUTO_MS),
    runs,
    paceMs: ciMs / runs,
    beta: s.beta,
    layer: share > 0 ? Math.round(clamp(LAYER_PASS / share, LAYER_BOUNDS)) : LAYER_BOUNDS[1],
    rate: m.approvalsPerMin,
  };
}

/** The repo's Params now. */
export async function loadParams(db: Db, repo: string, now: Date): Promise<Params> {
  const [s, m] = await Promise.all([trainSettings(db, repo), loadMetrics(db, repo, now)]);
  return paramsOf(repo, s, m);
}
