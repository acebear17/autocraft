// The CI state merging acts on, read from a PR's stored checks. Pure.
import { optionalMatcher } from "../core/optional-checks.ts";

export type CiState = "success" | "failure" | "pending" | "none" | "unknown";
type CheckLike = { name: string; state: string };

/**
 * The CI state merging acts on: the repo's optional checks read as if they had not run, and its `excused` failing checks (no new
 * failures against the red default branch, src/mainci/no-new.ts excusedChecks) as passed: they ran, and what they fail is the
 * default branch's. Success when nothing else is pending or failing and some check passed or was excused; `none` when only
 * optional checks ran. The stored `overall` and `checks` stay as GitHub reported them.
 */
function effectiveOverall(overall: string, checks: CheckLike[], optional: readonly string[], excused: readonly string[]): string {
  if ((overall !== "failure" && overall !== "pending") || (!optional.length && !excused.length)) return overall;
  const isOptional = optionalMatcher(optional);
  const dropped = (c: CheckLike): boolean => isOptional(c.name);
  const passed = (c: CheckLike): boolean => !dropped(c) && c.state === "failure" && excused.includes(c.name);
  if (!checks.some((c) => (dropped(c) || passed(c)) && c.state === overall)) return overall;
  const rest = checks.filter((c) => !dropped(c)).map((c) => (passed(c) ? "success" : c.state));
  if (rest.includes("failure")) return "failure";
  if (rest.includes("pending")) return "pending";
  return rest.includes("success") ? "success" : overall === "pending" ? "pending" : "none";
}

/** effectiveOverall with the repo's optional list, the excused checks and the PR's stored checks (JSON text or parsed). */
function effectiveCiWith(optional: readonly string[], excused: readonly string[], overall: string, checks: string | CheckLike[] | null | undefined): string {
  if (overall !== "failure" && overall !== "pending") return overall;
  let list: CheckLike[] = [];
  try { list = typeof checks === "string" ? (JSON.parse(checks) as CheckLike[]) : checks ?? []; } catch { /* unreadable: stays as reported */ }
  return effectiveOverall(overall, list, optional, excused);
}

/**
 * CI at `head` from the stored checks of the PR: "unknown" when they describe another head or none were read, "pending" while workflow
 * runs we approved there have not finished (`approvedRuns`), else what the checks say without the repo's optional ones and with
 * the `excused` failing checks as passed.
 */
export function ciAt(
  c: { head_oid: string | null; overall: string | null; checks: string | CheckLike[] | null } | null | undefined, head: string, o: { optional: readonly string[]; excused?: readonly string[]; approvedRuns?: number },
): CiState {
  if (!c || c.head_oid !== head) return "unknown";
  if (o.approvedRuns) return "pending";
  return effectiveCiWith(o.optional, o.excused ?? [], c.overall ?? "none", c.checks) as CiState;
}

/**
 * The default branch's latest head and its state, as a CI refusal of a merge records them (MergeRefused `main`): the no-new-failures
 * excusal reads the branch, so the refusal holds only while this reads the same. `none` when the repo has no head mirrored.
 */
export const mainMark = (h: { head_sha: string; state: string } | undefined): string => (h ? `${h.head_sha}:${h.state}` : "none");
