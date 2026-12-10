// Constants and pure helpers of the automatic merge rule, the merge queue and the default branch's CI. No imports, so the web
// client can use them.

/** Type labels whose PRs may merge without asking. */
const RULE_LABELS = ["bugfix", "infra"];
/** Sizes that may merge without asking. */
const RULE_SIZES = ["S", "M"];
/** Tiers that count as on the whitelist. */
type Tier = "whitelisted" | "not" | "allow" | "deny";
const RULE_TIERS: Tier[] = ["whitelisted", "allow"];

/**
 * The PRs that go through review, fix-up and merge with nobody starting them: small and
 * medium bug fixes (and infra) from whitelisted authors, the merge rule's own criteria, with a label no unsure referee settled,
 * no needs-decision flag and no duplicate among the repo's open and merged PRs.
 */
export const autoEligible = (p: { label: string | null; size: string; tier: string; labelUnsure?: boolean; needsDecisionFlag: boolean; duplicates?: unknown }): boolean =>
  !p.duplicates && !!p.label && RULE_LABELS.includes(p.label) && RULE_SIZES.includes(p.size) && (RULE_TIERS as string[]).includes(p.tier) && !p.labelUnsure && !p.needsDecisionFlag;

/**
 * CI lets a head merge only once it passed, also where a person approved the merge. A failing check excused as no new failures
 * reads as passed (src/merge/ci-state.ts ciAt). Only in a repo with no CI (`noCi`, src/merge/no-ci.ts) does a head with no check
 * merge: next() reads AutoCraft's build and test as its check there (design Q5), or the repo's checks are all optional.
 */
export const ciAllows = (ci: string | null | undefined, o: { noCi?: boolean } = {}): boolean => ci === "success" || (ci === "none" && o.noCi === true);

/**
 * How long a branch AutoCraft updated from the default branch may go with no CI reported at its new head before the repo's update line
 * moves past it: CI_REPORT_FACTOR times the median time the repo's recent default-branch heads took from first seen to settled, within
 * [CI_REPORT_MIN_MS, CI_REPORT_MAX_MS]; with fewer than CI_REPORT_HISTORY_MIN such heads, CI_REPORT_DEFAULT_MS.
 */
const CI_REPORT_DEFAULT_MS = 30 * 60_000;
const CI_REPORT_FACTOR = 2;
const CI_REPORT_MIN_MS = 10 * 60_000;
const CI_REPORT_MAX_MS = 2 * 60 * 60_000;
const CI_REPORT_HISTORY_MIN = 5;
export function ciReportBound(durations: readonly number[]): number {
  if (durations.length < CI_REPORT_HISTORY_MIN) return CI_REPORT_DEFAULT_MS;
  const sorted = [...durations].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  const median = sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  return Math.min(CI_REPORT_MAX_MS, Math.max(CI_REPORT_MIN_MS, CI_REPORT_FACTOR * median));
}

type Size = "S" | "M" | "L";

/**
 * The PR's head commit as best known: the checks table's when it was fetched after the mirror last saw the PR change, else the mirror's.
 */
export function headOf(r: { head_oid: string | null; updated_at: string | null; c_head: string | null; c_at: string | null }): string | null {
  if (r.c_head && r.c_at && (!r.updated_at || r.c_at > r.updated_at)) return r.c_head;
  return r.head_oid ?? r.c_head;
}
/** Same S and M bounds as the dashboard's size column; its L and XL are both L here. */
export function sizeOf(linesChanged: number): Size {
  return linesChanged <= 50 ? "S" : linesChanged <= 300 ? "M" : "L";
}

/** Approval attempts per CI run before the PR is left to a person. */
export const MAX_FAILURES = 2;

/**
 * The checks a repo starts with as optional: every job of the SonarCloud workflow (its scan and test shards), its check and its
 * analysis report fail no merge. An entry ending in `*` is a prefix (src/core/optional-checks.ts).
 */
export const DEFAULT_OPTIONAL_CHECKS: readonly string[] = ["sonarcloud / *", "SonarCloud", "SonarCloud Code Analysis"];

/** Pushes GitHub refuses because they touch `.github/workflows` without the workflows permission (GitHub App) or scope (OAuth token). */
export const WORKFLOWS_REFUSAL = /refusing to allow an? (GitHub App|OAuth App|Personal Access Token|integration)[^\n]*workflow/i;
/** The reason recorded when GitHub refuses a push for changing CI workflow files (src/github/push-error.ts). */
export const WORKFLOWS_REASON = "GitHub refused the push: it changes CI workflow files (.github/workflows), and AutoCraft's GitHub identity has no permission to write workflows. Grant the GitHub App the Workflows permission (read and write), or merge the base branch into the pull request on GitHub";
/**
 * The reason recorded when GitHub refuses a push to a branch on the author's fork for changing CI workflow files: no permission
 * of AutoCraft's makes GitHub take it, so only the author or a person can.
 */
export const FORK_WORKFLOWS_REASON = "GitHub refused the push to the author's fork: it changes CI workflow files (.github/workflows), which GitHub lets no app push to a fork. The author updates the branch from the default branch, or a person pushes the change";
/** Base branch names a conflict merge accepts. */
export const BASE_NAME = /^[A-Za-z0-9._/-]+$/;

/** The infrastructure layer a failure is proven to come from (src/github/push-error.ts infraOf): a workspace's pod or exec, or GitHub, the network or a model call nobody took. */
export type InfraKind = "workspace" | "service";

/** Setting that holds the pipeline account's login, recorded wherever the pipeline pushes as that account. */
export const PIPELINE_LOGIN_KEY = "pipeline_login";

/**
 * Value of the `pipeline_enabled` setting: "1" is on, "drain" is draining (no new jobs; jobs already running keep their writes),
 * anything else is off (running jobs stop writing).
 */
export const PIPELINE_DRAIN = "drain";
/** Whether a job's GitHub writes pass the pipeline switch: on, or draining. */
export const pipelineWrites = (value: string | undefined): boolean => value === "1" || value === PIPELINE_DRAIN;
