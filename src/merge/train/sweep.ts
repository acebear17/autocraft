// Ended cars leave nothing behind: integration PRs still open are closed, and branches of merged, superseded and failed cars are
// deleted through the write wrapper (branch_gone records it). Cars from before the train are swept the same way.
import { loadCars, loadEndedCarBranches, markCarBranchesGone } from "../../data/merge/index.ts";
import { guardRepo } from "../../github/guard.ts";
import { refreshChecks } from "../../github/pr-checks.ts";
import { ghDeleteOwnBranch, refusedForGood, WritePacedError, type Writer } from "../../github/write.ts";
import { movedFrom } from "./outside.ts";
import type { PassCtx, Train } from "./types.ts";

/** Most integration branches one pass deletes; the rest go in the next passes. */
export const BRANCH_SWEEP = 10;

/**
 * Closes the PR of each ended car that is still open (a close that failed when the car ended is tried again here; a merged car's PR
 * GitHub marks merged once its tip is on the default branch, so it is left to that), then deletes the integration branches of ended
 * cars whose PR is merged or closed, or that never opened one, but the red car a moved car came from (failure.ts moveRed). A delete GitHub refuses for good (a branch on a fork the app cannot write to, 403/404/422) ends the attempt: the branch is left in place and
 * recorded as gone. A transient failure (5xx, network, rate limit, paced) is tried again in the next pass. Cleanup of
 * AutoCraft's own branches passes whatever the switches say (close-own).
 */
export async function sweep(ctx: PassCtx, train: Train): Promise<void> {
  if (ctx.dryRun) return;
  const repo = ctx.repo;
  const active = new Set(train.cars.map((c) => c.id));
  // The branch of the red car a moved car came from stays while the moved car does: its triage reads the red car's tip. A moved car
  // rebuilt while it waits for its triage (outside.ts rebuildUnder) names the old moved car as its parent: the walk goes back to it.
  const kept = new Set<number>();
  for (const c of train.cars) {
    if (!c.moved) continue;
    const red = await movedFrom(ctx.db, c);
    if (red.id !== c.id) kept.add(red.id);
  }
  const early = ctx.early && [...ctx.early.cars].every((id) => active.has(id)) ? ctx.early.ended : null;
  const ended = (early ?? await loadEndedCarBranches(ctx.db, repo, BRANCH_SWEEP * 5)).filter((b) => !active.has(b.id));
  if (!ended.length) return;
  const prs = [...new Set(ended.flatMap((b) => (b.prNumber === null ? [] : [b.prNumber])))];
  const live = new Map((prs.length ? await refreshChecks(ctx.db, ctx.deps.querier, repo, prs) : []).map((c) => [c.number, c.state]));
  const stillOpen = ended.filter((b) => b.prNumber !== null && b.state !== "merged" && (live.get(b.prNumber) ?? "OPEN") === "OPEN");
  if (stillOpen.length) {
    const cars = await loadCars(ctx.db, stillOpen.map((b) => b.id));
    for (const b of stillOpen) {
      const car = cars.get(b.id);
      if (!car) continue;
      try {
        await ctx.ci.close(car, `this car ended (${b.state}); its pull requests went back to the queue`);
      } catch (e) {
        ctx.log(`  ${b.branch}: could not close its PR: ${String((e as Error).message ?? e).slice(0, 160)}; tried again next pass`);
      }
    }
  }
  const due = ended.filter((b) => !kept.has(b.id)).filter((b) => b.prNumber === null || (live.get(b.prNumber) ?? "OPEN") !== "OPEN").slice(0, BRANCH_SWEEP);
  if (!due.length) return;
  const g = await guardRepo(ctx.db, repo, "close-own", "pipeline");
  if ("refused" in g) { ctx.log(`  ${g.refused}`); return; }
  const w: Writer = { db: ctx.db, login: "merge", ...ctx.deps.writer };
  const gone: number[] = [];
  const left: string[] = [];
  for (const b of due) {
    let r;
    try {
      // Its own action name: cleanup is bulk for pacing, so it never uses the budget the writes that move PRs need.
      r = await ghDeleteOwnBranch(w, g, ctx.deps.exec, { repo, remote: b.fork, branch: b.branch }, { car: b.id }, "car-branch-delete");
    } catch (e) {
      if (e instanceof WritePacedError) { ctx.log(`  branch cleanup paced; tried again next pass`); break; }
      throw e;
    }
    if (r.code === 0) gone.push(b.id);
    else if (refusedForGood(r)) { gone.push(b.id); left.push(b.branch); }
    else ctx.log(`  ${b.branch}: could not delete the branch: ${(r.stderr || r.stdout).replace(/\s+/g, " ").slice(0, 120)}; tried again next pass`);
  }
  await markCarBranchesGone(ctx.db, ctx.repo, gone);
  if (left.length) ctx.log(`  left ${left.length} integration branch${left.length === 1 ? "" : "es"} in place, AutoCraft cannot delete ${left.length === 1 ? "it" : "them"}: ${left.join(", ")}`);
  if (gone.length > left.length) ctx.log(`  deleted ${gone.length - left.length} integration branch${gone.length - left.length === 1 ? "" : "es"} of ended cars`);
}
