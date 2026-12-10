// The Actions runs that GitHub holds for approval (`action_required`) on pull requests from outside contributors: the checks
// sync records the waiting runs per PR head from the check suites in its query (recordRuns); a merge refused for
// `action_required` marks the head for a read of its runs (markReread). The item core approves them with its `approve-runs`
// effect, made as the person who started or approved the item.
import { ciAt } from "./ci-state.ts";
import { optionalChecks } from "../optional-checks.ts";
import { loadChecks } from "../data/mirror/index.ts";
import { loadRunApprovals, markRereads, notWaitingKey, recordRuns as saveRuns, RUNS_DENIED, runsSig, saveRunResults } from "../data/merge/index.ts";
import type { RunApproval, RunsInput, Suite, WaitingRun } from "../data/merge/types.ts";
import type { Db } from "../db/index.ts";
import { guardBatchRuns, type Live } from "../github/guard.ts";
import { ghApproveRun, NOT_WAITING, type Writer } from "../github/write.ts";
import type { Exec } from "../github/git.ts";
import { slugOf } from "../owners.ts";

/** GitHub's answer when the identity may not approve runs: asking again changes nothing until the permission is granted. */
export const NO_PERMISSION = /Resource not accessible by integration|Must have admin rights/i;
/** Refusals of one run before AutoCraft leaves it to a person. */
const MAX_RUN_FAILURES = 3;
/**
 * approveBatchRuns' answer when the only runs still at `action_required` were already approved at this head (`approved`, within its TTL),
 * or answered 'not waiting' (their notWaitingKey mark in `failed`, until the head moves).
 */
export const STALE_RUNS_NOTE = "GitHub no longer accepts approval for the runs waiting on the car's PR: a person reruns or approves them on GitHub";

export type { Suite, WaitingRun };

const headOf = (repo: string, number: number, head: string): string => `${repo}#${number}@${head}`;

/**
 * Records the workflow runs waiting for approval at each open PR's head, from the check suites the sync read. `recheckDenied`: a mark of
 * refused permission (RUNS_DENIED) is cleared once the waiting runs differ from those it was set for, as under the box identity, where
 * no event says the permission changed.
 */
export async function recordRuns(db: Db, rows: readonly RunsInput[], at = new Date().toISOString(), o: { recheckDenied?: boolean } = {}): Promise<void> {
  await saveRuns(db, [...rows], at, o);
}

/** A merge was refused because of `action_required` runs the sync does not list: the step reads that head's runs. */
export async function markReread(db: Db, repo: string, number: number, head: string, at = new Date().toISOString()): Promise<void> {
  await markRereads(db, [{ repo, number, head }], at);
}

/** `overall` as CI reads for the PR's head (ciAt), and "pending" while runs wait for approval there, since the check rollup does not list them. */
export async function overallAt(db: Db, repo: string, number: number, head: string, overall: string): Promise<string> {
  return (await overallsAt(db, [{ repo, number, head, overall }])).get(`${repo}#${number}`)!;
}

/** overallAt for many PRs, by `repo#number`, in one wave whatever their number. */
export async function overallsAt(db: Db, prs: readonly { repo: string; number: number; head: string; overall: string }[]): Promise<Map<string, string>> {
  if (!prs.length) return new Map();
  const failed = prs.filter((p) => p.overall === "failure" || p.overall === "pending");
  const repos = [...new Set(failed.map((p) => p.repo))];
  const [checks, optional, runs] = await db.together(() => Promise.all([
    failed.length ? loadChecks(db, failed.map((p) => ({ repo: p.repo, number: p.number }))) : null,
    Promise.all(repos.map(async (repo) => [repo, await optionalChecks(db, repo)] as const)),
    loadRunApprovals(db, prs.map((p) => ({ repo: p.repo, number: p.number }))),
  ]));
  return overallsFrom(prs, { checks, optional: new Map(optional), runs });
}

/** overallsAt over what it reads: the PRs' stored checks rows, each repo's optional checks and the runs waiting for approval. */
export function overallsFrom(prs: readonly { repo: string; number: number; head: string; overall: string }[], read: { checks: ReadonlyMap<string, { head_oid: string; checks: string | null }> | null; optional: ReadonlyMap<string, readonly string[]>; runs: ReadonlyMap<string, RunApproval> }): Map<string, string> {
  return new Map(prs.map((p) => {
    const key = `${p.repo}#${p.number}`;
    const r = read.runs.get(headOf(p.repo, p.number, p.head));
    if (r && (r.reread || r.runs.length)) return [key, "pending"];
    // The check names matter only to a failed or pending head (ciAt): of others, the overall stands.
    const row = p.overall === "failure" || p.overall === "pending" ? read.checks?.get(key) : undefined;
    return [key, ciAt({ head_oid: p.head, overall: p.overall, checks: row?.head_oid === p.head ? row.checks : null }, p.head, { optional: read.optional.get(p.repo) ?? [], approvedRuns: r?.approved.length ?? 0 })];
  }));
}

/**
 * Approves the runs GitHub holds for approval on a batch PR (it comes from the pipeline account's fork): its code is its members'
 * code, each reviewed at the head it was batched at (guardBatchRuns). Runs of other events are left alone. A refusal of the
 * identity's permission is stored (RUNS_DENIED), so the batch's note says a person approves them, until the installation's
 * permissions change (clearRunDenials) or other runs wait; a run GitHub refused MAX_RUN_FAILURES times is left to a person too.
 * A run GitHub accepted is approved at most once per TTL window, and one it answered 'not waiting for approval' for at most once per head.
 * Both go into `approved`, which a checks sync empties once `approved_at` is older than its TTL; one answered 'not waiting' for also
 * carries its notWaitingKey mark in the head's `failed` map, which stays until the head moves. When only runs so held still show
 * `action_required` it returns STALE_RUNS_NOTE, which leaves them to a person.
 * The batch pass calls it each time it finds runs waiting at the tip. Returns what it did, for the pass's log.
 */
export async function approveBatchRuns(db: Db, d: { w: Writer; exec: Exec; live: Live }, batch: { repo: string; number: number; head: string }, members: { number: number; head: string }[]): Promise<string> {
  const key = headOf(batch.repo, batch.number, batch.head);
  const stored = (await loadRunApprovals(db, [{ repo: batch.repo, number: batch.number }])).get(key);
  if (!stored || RUNS_DENIED in stored.failed) return stored ? "the identity may not approve its runs" : "no runs wait";
  let runs = stored.runs;
  if (stored.reread) {
    const r = await d.exec("gh", ["api", `repos/${slugOf(batch.repo)}/actions/runs?head_sha=${batch.head}&status=action_required&per_page=100`]);
    if (r.code !== 0) return "the runs waiting for approval could not be read";
    type Reply = { workflow_runs?: { id: number; name?: string | null; event?: string; head_sha?: string; head_repository?: { full_name?: string } | null; repository?: { full_name?: string } | null }[] };
    runs = ((JSON.parse(r.stdout) as Reply).workflow_runs ?? []).filter((x) => x.head_sha === batch.head && x.head_repository?.full_name !== x.repository?.full_name)
      .map((x) => ({ id: x.id, name: x.name ?? "", event: x.event ?? "" }));
  }
  const answered = (id: number): boolean => stored.approved.includes(id) || notWaitingKey(id) in stored.failed;
  const todo = runs.filter((r) => r.event === "pull_request" && !answered(r.id) && (stored.failed[String(r.id)] ?? 0) < MAX_RUN_FAILURES);
  if (!todo.length) {
    if (stored.reread) await saveRunResults(db, [{ key, runs, approved: [], failed: stored.failed, approvedNow: false }]);
    if (runs.some((r) => r.event === "pull_request" && answered(r.id))) return STALE_RUNS_NOTE;
    return runs.length ? "no run AutoCraft may approve" : "no runs wait";
  }
  const g = await guardBatchRuns(db, batch, members, d.live);
  if ("refused" in g) return `not approved: ${g.refused}`;
  const done: number[] = [];
  const failed: Record<string, number> = { ...stored.failed };
  let denied = false, stopped: string | null = null;
  for (const run of todo) {
    let r;
    // A paced write budget or a write that could not go out ends this pass's approvals; the next batch pass tries again.
    try { r = await ghApproveRun(d.w, d.exec, g, run.id, { head: batch.head, workflow: run.name }); }
    catch (e) { stopped = String((e as Error).message ?? e).replace(/\s+/g, " ").slice(0, 200); break; }
    const text = `${r.stderr} ${r.stdout}`;
    if (r.code === 0) done.push(run.id);
    else if (NOT_WAITING.test(text)) { done.push(run.id); failed[notWaitingKey(run.id)] = 1; }
    else if (NO_PERMISSION.test(text)) { denied = true; break; }
    else failed[String(run.id)] = (failed[String(run.id)] ?? 0) + 1;
  }
  const left = runs.filter((r) => !done.includes(r.id));
  if (denied) failed[RUNS_DENIED] = runsSig(left);
  await saveRunResults(db, [{ key, runs: left, approved: done, failed, approvedNow: done.length > 0 }]);
  if (denied) return "GitHub refused the identity the approval of runs";
  return `approved ${done.length} of ${todo.length} runs${stopped ? `; stopped: ${stopped}` : ""}`;
}
