// A repo's merge train settings (REPO_SETTINGS merge_quiet_minutes, merge_hold_minutes, merge_runs, merge_beta) and its review takeover
// (review_takeover_hours: the hours a writer's changes-requested review stands untouched before AutoCraft makes its changes), read and set by
// the server CLI (`merge settings`), the dashboard API (POST /api/repos/merge-settings) and MCP set_merge_settings. The train reads them
// each pass (src/merge/train/params.ts), so a change counts from the repo's next pass; the item facts read the takeover's hours at each item
// step, and a change of them re-plans the repo's items held by a changes-requested review at once.
import { freshConfig, REPO_SETTINGS, saveSettings, settingKey, type SettingPatch } from "../data/control/index.ts";
import type { Db } from "../db/index.ts";
import type { TrainSettings } from "./train/types.ts";

const DEFS = [REPO_SETTINGS.mergeQuietMinutes, REPO_SETTINGS.mergeHoldMinutes, REPO_SETTINGS.mergeRuns, REPO_SETTINGS.mergeBeta, REPO_SETTINGS.mergeDryRun, REPO_SETTINGS.mergeCheck, REPO_SETTINGS.reviewTakeoverHours];

/** The values each setting accepts; the readers in src/data/control/settings.ts fall back to the default outside them. */
export const MERGE_SETTING_RANGES = {
  quietMinutes: { min: 0, max: 30, whole: true },
  holdMinutes: { min: 1, max: 120, whole: true },
  runs: { min: 1, max: 8, whole: true },
  beta: { min: 0, max: 10, whole: false },
  takeoverHours: { min: 0, max: 2160, whole: true },
} as const;

/**
 * A change of some of the settings; `holdMinutes: "auto"` goes back to the repo's CI time / 6, clamped to 5–15 minutes. `takeoverHours`:
 * the review takeover's hours (0: off).
 */
export type MergeSettingsPatch = { quietMinutes?: number; holdMinutes?: number | "auto"; runs?: number; beta?: number; takeoverHours?: number };

/** Why `p` cannot be saved, or null. */
export function mergeSettingsProblem(p: MergeSettingsPatch): string | null {
  if (p.quietMinutes === undefined && p.holdMinutes === undefined && p.runs === undefined && p.beta === undefined && p.takeoverHours === undefined) return "no setting given";
  for (const [k, r] of Object.entries(MERGE_SETTING_RANGES) as [keyof typeof MERGE_SETTING_RANGES, (typeof MERGE_SETTING_RANGES)[keyof typeof MERGE_SETTING_RANGES]][]) {
    const v = p[k];
    if (v === undefined || (k === "holdMinutes" && v === "auto")) continue;
    if (typeof v !== "number" || !Number.isFinite(v) || v < r.min || v > r.max || (r.whole && !Number.isInteger(v))) {
      return `${k} must be ${r.whole ? "a whole number" : "a number"} from ${r.min} to ${r.max}${k === "holdMinutes" ? `, or "auto"` : ""}`;
    }
  }
  return null;
}

/**
 * A repo's train settings with its merge switches: the queue's dry run (src/merge/dry-run.ts) and the merge check (src/merge/check.ts),
 * and the review takeover's hours (0: off).
 */
export type MergeRepoSettings = TrainSettings & { dryRun: boolean; check: boolean; takeoverHours: number };

/** The merge settings of each of `repos`, read past any snapshot. */
export async function mergeSettingsOf(db: Db, repos: readonly string[]): Promise<Map<string, MergeRepoSettings>> {
  const cfg = await freshConfig(db, repos.flatMap((repo) => DEFS.map((d) => settingKey(d.name, repo))));
  return new Map(repos.map((repo) => {
    const c = cfg.repo(repo);
    return [repo, { quietMinutes: c.mergeQuietMinutes, holdMinutes: c.mergeHoldMinutes, runs: c.mergeRuns, beta: c.mergeBeta, dryRun: c.mergeDryRun, check: c.mergeCheck, takeoverHours: c.reviewTakeoverHours }] as const;
  }));
}

/** Saves `p` for `repo` (audited as `merge-settings`) and returns the settings before and after. Throws the problem when `p` is invalid. */
export async function saveMergeSettings(db: Db, repo: string, p: MergeSettingsPatch, by: string): Promise<{ was: MergeRepoSettings; now: MergeRepoSettings }> {
  const problem = mergeSettingsProblem(p);
  if (problem) throw new Error(problem);
  const was = (await mergeSettingsOf(db, [repo])).get(repo)!;
  const rows: SettingPatch[] = [];
  if (p.quietMinutes !== undefined) rows.push({ key: REPO_SETTINGS.mergeQuietMinutes.name, repo, value: String(p.quietMinutes) });
  if (p.holdMinutes !== undefined) rows.push({ key: REPO_SETTINGS.mergeHoldMinutes.name, repo, value: p.holdMinutes === "auto" ? null : String(p.holdMinutes) });
  if (p.runs !== undefined) rows.push({ key: REPO_SETTINGS.mergeRuns.name, repo, value: String(p.runs) });
  if (p.beta !== undefined) rows.push({ key: REPO_SETTINGS.mergeBeta.name, repo, value: String(p.beta) });
  if (p.takeoverHours !== undefined) rows.push({ key: REPO_SETTINGS.reviewTakeoverHours.name, repo, value: String(p.takeoverHours) });
  await saveSettings(db, rows, by, { action: "merge-settings", target: repo, details: p });
  const now = (await mergeSettingsOf(db, [repo])).get(repo)!;
  if (now.takeoverHours !== was.takeoverHours) void replanHeld(db, repo).catch((e: unknown) => console.error(`merge settings: ${repo}: held items not re-planned: ${e instanceof Error ? e.message : String(e)}`));
  return { was, now };
}

/**
 * Re-plans the repo's items held by a writer's changes-requested review after its takeover hours changed: their wait's takeover
 * time (and whether there is one) follows the setting, and one already past starts the takeover. A failed re-plan is logged; the
 * sweep re-runs every such item.
 */
async function replanHeld(db: Db, repo: string): Promise<void> {
  // Loaded here: the item core sits above this module.
  const [{ recheckItem }, { changesRequestedWaits }, { itemId }] = await Promise.all([import("../item/reduce.ts"), import("../data/item/index.ts"), import("../item/contract.ts")]);
  const at = new Date().toISOString();
  for (const item of await changesRequestedWaits(db, repo)) {
    await recheckItem(db, item, at, "recheck", { event: "time-due" })
      .catch((e: unknown) => console.error(`merge settings: ${itemId(item)} not re-planned after the review takeover changed: ${e instanceof Error ? e.message : String(e)}`));
  }
}

/** One line: `quiet 2 min, hold auto (C / 6, 5–15 min), 4 runs, beta 1, review takeover after 24 hours`. */
export function mergeSettingsText(s: TrainSettings & { takeoverHours?: number }): string {
  const takeover = s.takeoverHours === undefined ? "" : `, review takeover ${takeoverHoursText(s.takeoverHours)}`;
  return `quiet ${s.quietMinutes} min, hold ${s.holdMinutes === null ? "auto (C / 6, 5–15 min)" : `${s.holdMinutes} min`}, ${s.runs} run${s.runs === 1 ? "" : "s"} at most, beta ${s.beta}${takeover}`;
}

/** The review takeover's hours in words: `after 24 hours`, or `off`. */
export const takeoverHoursText = (hours: number): string => (hours === 0 ? "off" : `after ${hours} hour${hours === 1 ? "" : "s"}`);
