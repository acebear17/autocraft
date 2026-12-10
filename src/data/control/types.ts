import type { InstanceConfig } from "./settings.ts";
import type { ExtraScript } from "../../worker/node.ts";

/** A push of ours that moved a PR's head: the head it was made on and its commit. */
export type OwnPush = { from: string; to: string };
/** A row of `push_outcomes` that names the head it was made on. */
export type OutcomePush = OwnPush & { action: string; at: string };
/** A row of `own_pushes`: a push recorded right before it was made; `landedAt` is when it was done, null until then. */
export type MadePush = OwnPush & { action: string; at: string; lines: number | null; landed: boolean; landedAt: string | null };

/** The repos a viewer may not see; a list from the dashboard carries the visible repos in `visible`. */
export type HiddenRepos = string[] & { visible?: string[] };

/** Who switched a repo on, and when. */
export type SwitchedOn = { by: string; at: string };
/** A tracked repo's switch (src/data/control/switch.ts); `by` and `at`: its last flip, null when nobody flipped it. */
export type RepoSwitchRow = { repo: string; on: boolean; by: string | null; at: string | null };
/** What a GitHub write in a repo is gated on: the repo's switch and the global switch. */
export type RepoGuard = { on: boolean; pipelineOn: boolean; /** The repo has the Fix red main approval (src/data/control/mainfix-approval.ts). */ mainFix: boolean };
/** `on`: the repo's switch, with who flipped it last and when. */
export type TrackedRepo = { name: string; on: boolean; switchedBy: string | null; switchedAt: string | null; addedBy: string | null; addedAt: string | null };

export type TripRow = { stage: string; active: boolean; reason: string; evidence: string[]; trippedAt: string; clearedAt: string | null; clearedBy: string | null };
export type LimitRow = { step: string; perDay: number | null; updatedBy: string | null; updatedAt: string | null; resetAt: string | null };
export type AuditRow = { rowid: number; at: string; login: string; action: string; target: string | null; details: Record<string, unknown> | null };
export type NewAudit = { login: string; action: string; target?: string | null; details?: unknown; at?: string };
export type Details = Record<string, unknown>;

export type AuditWhere = { state?: string; source?: string; card?: number; held?: number; commit?: string };
export type AuditFilter = { targets?: string[]; actions?: string[]; since?: string; until?: string; where?: AuditWhere; order?: "asc" | "desc"; limit?: number };
/** `visible` or `actions` set: a viewer who is not an operator (only `actions` listed; security rows of the `visible` repos). */
export type AuditPageFilter = { login?: string; action?: string; q?: string; before?: number; limit: number; offset: number; visible?: string[]; hidden?: string[]; actions?: string[] };
export type WriteLogRow = { rowid: number; at: string; action: string; target: string | null; state: string | null; identity: string | null; commit: string | null; url: string | null; review: string | null; head: string | null; labels: string[]; jobId: number | null; error: string | null };
export type WritePace = { identity: string; owner: string; bulk: boolean };
export type PaceKey = { action: string; identity: string; owner: string };

/** A push about to be made to a pull request. `lines`: how many of its lines it changes. */
export type NewOwnPush = { repo: string; number: number; from: string; to: string; action: string; lines: number | null };
export type TripStageKey = "outside-surge" | string;

export type SettingType = "bool" | "int" | "float" | "text" | "json";
export type SettingScope = "instance" | "repo";
/** One key of the registry: declared once with its type, default, scope and whether it is live (read from a short cache, not the snapshot). */
export type SettingDef = { name: string; type: SettingType; default: unknown; scope: SettingScope; live: boolean; owner: string; shown?: boolean };
export type SettingKey = string;
export type SettingRow = { key: SettingKey; repo: string | null; value: string | null; def: SettingDef | null };
export type SettingPatch = { key: SettingKey; repo?: string; value: string | null };

/** Everything the pass and every job needs: all settings rows, tracked repos with their switches, active trips and limits. */
export type ControlSnapshot = {
  settings: Map<string, string | null>;
  tracked: Map<string, TrackedRepo>;
  trips: Map<string, TripRow>;
  limits: Map<string, LimitRow>;
};
export type RepoConfig = { readonly optionalChecks: string[]; readonly prBuildsScope: "all" | "outside"; readonly mergeQuietMinutes: number; readonly mergeHoldMinutes: number | null; readonly mergeRuns: number; readonly mergeBeta: number; readonly mergeDryRun: boolean; readonly mergeCheck: boolean; readonly reviewTakeoverHours: number; readonly testRepo: boolean; readonly toolchain: string | null; readonly ci: "autocraft" | null; readonly ciScripts: ExtraScript[]; readonly sourceMaxMib: number | null; buildFeature(feature: string): boolean };
/** Typed instance properties of the registry (`SETTINGS` in settings.ts) plus the per-repo accessor. */
export type Config = InstanceConfig & { repo(repo: string): RepoConfig };
/** The live keys with their defaults applied (`stepParallel` is Infinity for "none"). */
export type LiveConfig = { pipelineEnabled: boolean; drain: boolean; changedBy: string | null; changedAt: string | null; jevParallel: number; stepParallel: number };
export type StageDefaults = Record<string, number | null>;
