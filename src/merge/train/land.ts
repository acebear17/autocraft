// Landing: the default branch moves only by fast-forward to a car tip whose own run is green (or has no new failures against its
// base), with a compare-and-swap on the expected head; every car below lands with it, so none of them may have failed. A lone PR
// whose green head already descends from main's tip, with the train empty, lands with no new run. A PR a writer's changes-requested review holds, read live right
// before the push, does not land.
import { ACTIVE_BATCH } from "../../data/merge/types.ts";
import { keepMergeLane, MERGE_LANE_LEASE_MS, MergeLaneLost, openBurst, openSuccessMergeChecks, recordCarLanded, saveMainMark, updateCars, type MergeCheckRow } from "../../data/merge/index.ts";
import { branchOf } from "../../github/fork.ts";
import { guardLand, guardRepo, liveOf } from "../../github/guard.ts";
import { ghFastForward, type Writer } from "../../github/write.ts";
import { ownerOf } from "../../owners.ts";
import { leaseItem } from "../../runner/leases.ts";
import { liveGateChecked, REVIEW_READ_FAILURES } from "../changes-requested.ts";
import { MERGE_CHECK_NAME, mergeCheckOn, noteTakenBack, postMergeSuccess, reopenMergeCheck } from "../check.ts";
import { freeMergeRoom, holdMergeRoom } from "../day-limit.ts";
import { t } from "../../i18n/index.ts";
import { heldForTriage } from "./ci.ts";
import { pausedMembers, rebuildUnder, stackOf, triageMoved } from "./outside.ts";
import type { Car, CarMember, LandPlan, MainMark, PassCtx, Train } from "./types.ts";

const ACTOR = "merge";
const short = (sha: string): string => sha.slice(0, 7);

/**
 * A refusal only a person can clear: a required human or code-owner review, a ruleset or branch rule, merges only through GitHub's own
 * merge queue, a required check that never reports, or a push the ruleset does not let the app or the pipeline account bypass. The
 * landing's PRs ask a person (`canClear: false`).
 */
export const PERSON_REFUSAL = /\breviews? (is |are )?required|approving reviews?|code ?owners?|review from|rule violations?|rulesets?\b|repository rules?|base branch policy|protected branch|must be made through|merge queue|required status checks? .*(is|are) expected|signed commits?|linear history|refusing to allow .* to (create or update|update) workflow/i;

/** The summary of a car of one: no integration branch, the PR's head lands as it is. */
export const SINGLE_NOTE = "car of one: the PR's own CI is green on its head, which descends from the default branch";

/**
 * The cars that can land, bottom first: the stack from the car built on `mainHead` upward, each built on the tip of the one before.
 * Stops at the first car that does not follow on.
 */
function landable(train: Train, mainHead: string): Car[] {
  const out: Car[] = [];
  for (const c of stackOf(train)) {
    const prev = out[out.length - 1];
    if (!ACTIVE_BATCH.includes(c.state)) break;
    if (prev ? c.below !== prev.id || c.base !== prev.tip : c.base !== mainHead) break;
    out.push(c);
  }
  return out;
}

/**
 * The next landing: the highest car in `green` (ids whose run counts green) with no car in `failed` (ids whose own latest reading
 * failed and does not count green) below it and no car in `paused` (ids with a member held by a merge pause or unread pins) at or
 * below it, or none. A failed car is ejected or rebuilt, never carried in under a green car; a paused car stays in the train while
 * green cars below it still land. Pure.
 */
export function planLanding(
  train: Train,
  green: ReadonlySet<number>,
  mainHead: string,
  failed: ReadonlySet<number> = new Set(),
  paused: ReadonlySet<number> = new Set(),
): LandPlan {
  const stack = landable(train, mainHead);
  let top = -1;
  for (const [i, c] of stack.entries()) {
    if (paused.has(c.id)) break;
    if (failed.has(c.id) && !green.has(c.id)) break;
    if (c.state === "open" && green.has(c.id) && c.tip !== c.base) top = i;
  }
  if (top < 0) return { kind: "none" };
  return { kind: "car", car: stack[top]!.id, tip: stack[top]!.tip, expected: mainHead, carried: stack.slice(0, top).map((c) => c.id) };
}

/**
 * The highest open green car strictly below index `from` in `cars`, or -1 when none can land.
 * Does not check `failed` because `cars` is the landing prefix already vetted by `planLanding`, which never includes a failed car.
 */
function lowerGreen(cars: readonly Car[], from: number, green: ReadonlySet<number>): number {
  for (let i = from - 1; i >= 0; i--) {
    const c = cars[i]!;
    if (c.state === "open" && green.has(c.id) && c.tip !== c.base) return i;
  }
  return -1;
}

/**
 * A car of one: the queue's first PR not in `gone` (`<n>@<head>`: ejected or landed in this pass), when the train is empty, its head
 * descends from `mainHead` and its CI there is green.
 */
export async function singleLanding(ctx: PassCtx, train: Train, mainHead: string, gone: ReadonlySet<string> = new Set()): Promise<LandPlan> {
  const first = ctx.queue.find((w) => !gone.has(`${w.item.number}@${w.head}`));
  if (train.cars.length || !first || first.resolution) return { kind: "none" };
  let head: string;
  try {
    head = await ctx.git.fetchPr(ownerOf(ctx.repo), ctx.repo, first.item.number);
  } catch (e) {
    ctx.log(`  ${ctx.repo}#${first.item.number}: its head could not be fetched: ${String((e as Error).message ?? e).slice(0, 160)}`);
    return { kind: "none" };
  }
  if (head !== first.head) return { kind: "none" };
  if ((await ctx.git.git(["merge-base", "--is-ancestor", mainHead, head])).code !== 0) return { kind: "none" };
  if (!(await ctx.ci.tipGreen(ctx.repo, head)).green) return { kind: "none" };
  return { kind: "single", item: first.item, head, expected: mainHead };
}

/**
 * A landing whose push went through but whose records were not written (the pass stopped in between): `mainHead` is the tip of a car
 * of the stack. That car and every car below are recorded landed with no push. A car of one left from a landing that never pushed
 * is superseded, so its PR goes back to the queue. Then a merge check left as success on a commit that is not on the default branch,
 * of a PR that is not merged (a stop between the post and the push, or a reopen that failed), goes back in progress
 * (reopenUnlanded). Returns the train after.
 */
export async function landedAlready(ctx: PassCtx, train: Train, mainHead: string): Promise<Train> {
  if (ctx.dryRun) return train;
  const stack = stackOf(train);
  const top = stack.findIndex((c) => c.tip === mainHead && c.tip !== c.base);
  let after = train;
  if (top >= 0) {
    ctx.log(`merge ${ctx.repo}: ${stack[top]!.branch} is on the default branch; recorded as landed`);
    after = await record(ctx, train, stack.slice(0, top + 1), mainHead);
  } else {
    const stale = stack.filter((c) => c.summary === SINGLE_NOTE && !c.pr);
    if (stale.length) {
      const at = ctx.now.toISOString();
      await updateCars(ctx.db, ctx.repo, stale.map((c) => ({ id: c.id, at, set: { state: "superseded", summary: "the car of one did not land", rebuildReason: "unlanded" }, onlyIf: ACTIVE_BATCH })));
      for (const c of stale) for (const m of c.members) await ctx.emit({ kind: "left-car", item: { repo: ctx.repo, number: m.number }, car: c.id, reason: "the car of one did not land" });
      after = { ...train, cars: train.cars.filter((c) => !stale.includes(c)) };
    }
  }
  // Cleanup only: a failure here never ends the pass.
  try {
    await reopenUnlanded(ctx, mainHead, top < 0 ? ctx.early?.openChecks : undefined);
  } catch (e) {
    ctx.log(`merge ${ctx.repo}: the "${MERGE_CHECK_NAME}" checks left as success were not all put back in progress: ${String((e as Error).message ?? e).slice(0, 160)}; tried again next pass`);
  }
  return after;
}

/**
 * Puts back in progress each of the repo's merge checks left as success (src/data/merge/checks.ts openSuccessMergeChecks) whose
 * commit is not on the default branch: no landing in a pass runs now, so none of them is about to be pushed. A commit already on
 * the default branch landed (its PR may only wait for the mirror to show it merged) and is left alone. A write that fails is logged
 * and left for the next pass. `read`: the checks as the pass read them, when nothing it did since changed them.
 */
async function reopenUnlanded(ctx: PassCtx, mainHead: string, read?: MergeCheckRow[]): Promise<void> {
  const open = read ?? await openSuccessMergeChecks(ctx.db, ctx.repo);
  if (!open.length) return;
  const repo = ctx.repo;
  const left: typeof open = [];
  await ctx.git.init();
  for (const c of open) {
    if (c.head === mainHead) continue;
    // A check that cannot tell (a commit missing from the cache) reopens: an in-progress check on a landed commit is only cosmetic.
    if ((await ctx.git.git(["merge-base", "--is-ancestor", c.head, mainHead])).code === 0) continue;
    left.push(c);
  }
  if (!left.length) return;
  // Taking back AutoCraft's own success is cleanup: no switch holds it.
  const g = await guardRepo(ctx.db, repo, "close-own", "pipeline");
  if ("refused" in g) throw new Error(g.refused);
  const w: Writer = { db: ctx.db, login: ACTOR, ...ctx.deps.writer };
  for (const c of left) {
    if (!(await reopenMergeCheck(ctx.db, w, g, ctx.deps.exec, { repo, number: c.number, head: c.head, details: { unlanded: true } }, ctx.log))) continue;
    ctx.log(`  ${repo}#${c.number}: the "${MERGE_CHECK_NAME}" check was success on ${short(c.head)}, which did not land; put back in progress`);
    await noteTakenBack(ctx.db, ctx.now.toISOString(), { repo, number: c.number });
  }
}

/** Carries out the plan: the fast-forward, the cars below cancelled and recorded merged, the member events. Returns the train after. */
export async function land(ctx: PassCtx, train: Train, plan: LandPlan, green?: ReadonlySet<number>): Promise<Train> {
  if (plan.kind === "none") return train;
  const repo = ctx.repo;
  const stack = stackOf(train);
  const top = plan.kind === "car" ? stack.findIndex((c) => c.id === plan.car) : -1;
  if (plan.kind === "car" && top < 0) return train;
  const cars = plan.kind === "car" ? stack.slice(0, top + 1) : [];
  const members: CarMember[] = plan.kind === "car" ? cars.flatMap((c) => c.members) : [{ number: plan.item.number, head: plan.head, resolved: false }];
  const tip = plan.kind === "car" ? plan.tip : plan.head;
  // The lowest car above the landing that waits for its triage, or is paused for one. A car below it whose member the landing refuses
  // is left in its car until the triage ends, as pass.ts leftQueue leaves it: rebuilding it would close the triage car. Not under an
  // unstarted moved car whose triage still runs (outside.ts triageMoved), which rebuildUnder rebuilds on top with its triage kept.
  // A car the landing would carry does not count: it is green, or under a green car, so it waits for no verdict any more, and a green
  // car keeps its wait note (only a red car's triage ends it, failure.ts carFixed). `from` indexes `cars`, the bottom of the stack.
  const held = stack.findIndex((c, i) => i > top && heldForTriage(c));
  const keptForTriage = async (from: number, text: string): Promise<boolean> => {
    if (held < 0 || (await triageMoved(ctx, stack[held]!))) return false;
    ctx.log(`  ${cars[from]!.branch}: ${text}; left in its car until the triage of ${stack[held]!.branch} ends`);
    return true;
  };
  if (ctx.dryRun) {
    for (const m of members) await ctx.emit({ kind: "dry-run", item: { repo, number: m.number }, head: m.head, would: `land: the default branch fast-forwards from ${short(plan.expected)} to ${short(tip)}` });
    return train;
  }

  const g = await guardLand(ctx.db, repo, members, liveOf(ctx.db, ctx.deps.querier));
  if ("refused" in g) {
    ctx.log(`  ${repo}: not landed: ${g.refused}`);
    // A member that is no longer queued or open at its car head leaves, and the cars from its own are rebuilt without it; under a
    // moved car waiting for its triage they are repacked and the moved car is rebuilt on top, its triage going on (rebuildUnder),
    // as when the next pass finds the member gone (pass.ts leftQueue). Under any other car above the landing that waits for its
    // triage, or is paused for one, its car is left as it is until the triage ends (keptForTriage).
    // One held out of the queue only by a merge pause or unread pins at its car head (pausedMembers) stays: its car waits for it,
    // and any green car below it lands instead (when `green` is given).
    // `cars` is the bottom of the stack: `from` indexes both.
    const from = g.number === undefined ? -1 : cars.findIndex((c) => c.members.some((m) => m.number === g.number));
    if (from < 0) return train;
    if ((await pausedMembers(ctx, cars[from]!.members)).some((m) => m.number === g.number)) {
      const lower = green ? lowerGreen(cars, from, green) : -1;
      if (lower >= 0) {
        const c = cars[lower]!;
        ctx.log(`  ${cars[from]!.branch}: #${g.number} is held by a merge pause; landing ${c.branch} below it while it waits`);
        return await land(ctx, train, { kind: "car", car: c.id, tip: c.tip, expected: plan.expected, carried: cars.slice(0, lower).map((x) => x.id) }, green);
      }
      ctx.log(`  ${cars[from]!.branch}: #${g.number} is held by a merge pause; the landing waits until it is back in the merge queue`);
      return train;
    }
    if (await keptForTriage(from, `${repo}#${g.number} cannot land`)) return train;
    return await rebuildUnder(ctx, train, from, cars[from]!.base, { text: `${repo}#${g.number} left the landing queue: ${g.refused}`, cause: "left" }, { drop: new Set([g.number!]) }, true);
  }

  // A fix-up or CI fix pushing to a member would move its head under the landing: the members' leases are held until it ended.
  const leases: (() => Promise<void>)[] = [];
  const release = async () => { for (const f of leases.splice(0)) await f(); };
  for (const m of members) {
    const l = await leaseItem(ctx.db, `pr:${repo}#${m.number}`, ctx.log);
    if (!l) { await release(); ctx.log(`  ${repo}: a PR in the landing is being worked; not landed this pass`); return train; }
    leases.push(l);
  }
  try {
    if (!(await holdMergeRoom(ctx.db, members.length, ctx.now))) { ctx.log(`  ${repo}: the daily merge limit has no room for ${members.length} PRs; waits`); return train; }
    leases.push(async () => freeMergeRoom(members.length));
    const at = ctx.now.toISOString();
    let landing = cars;
    if (plan.kind === "single") {
      landing = await openBurst(ctx.db, [{ repo, base: plan.expected, tip, below: null, root: plan.expected, members, state: "checking", summary: SINGLE_NOTE }], at, `train:${repo}:${at}`);
    } else if (!(await ctx.git.haveCar({ id: plan.car, commit_sha: tip, branch: cars[top]!.branch, fork: cars[top]!.fork }))) {
      ctx.log(`  ${cars[top]!.branch}: its tip ${short(tip)} is not in the cache and could not be fetched; waits`);
      return train;
    }
    const topCar = landing[landing.length - 1]!;
    // A writer's changes-requested review keeps a PR out, read live as late as possible. A read that fails leaves the landing for
    // the next pass, until it failed REVIEW_READ_FAILURES times in a row; then that PR leaves, so the rest lands. A PR that leaves
    // does so as an ejected one does: the cars from its own are rebuilt without it, and a car of one ends. Not under a car held for
    // its triage (keptForTriage): the PR stays in its car and nothing lands until the triage ends.
    const reviews = await reviewBlocks(ctx, members);
    if (reviews.unread.length || reviews.out.size) {
      const out = [...reviews.out];
      ctx.log(`  ${repo}: not landed: ${[...out.map(([n, why]) => `#${n} ${why}`), ...reviews.unread.map((n) => `#${n} its reviews could not be read`)].join("; ")}`);
      if (plan.kind === "single") {
        // A read that failed fewer than REVIEW_READ_FAILURES times skips the pass and leaves the car as it is.
        if (!out.length) return train;
        const why = out[0]![1];
        await updateCars(ctx.db, ctx.repo, [{ id: topCar.id, at, set: { state: "superseded", summary: `not landed: ${why}`.slice(0, 400), rebuildReason: "unlanded" }, onlyIf: ACTIVE_BATCH }]);
        await ctx.emit({ kind: "left-car", item: { repo, number: plan.item.number }, car: topCar.id, reason: why });
        return train;
      }
      if (reviews.unread.length) return train;
      const from = Math.min(...out.map(([n]) => cars.findIndex((c) => c.members.some((m) => m.number === n))));
      // As for the guard above: under a moved car waiting for its triage, its triage goes on (rebuildUnder); under any other car
      // above the landing that waits for its triage, the car is left as it is until the triage ends.
      if (await keptForTriage(from, `${out.map(([n]) => `${repo}#${n}`).join(", ")} cannot land`)) return train;
      return await rebuildUnder(ctx, train, from, cars[from]!.base, { text: out.map(([n, why]) => `${repo}#${n} left the landing queue: ${why}`).join("; "), cause: "left" }, { drop: new Set(reviews.out.keys()) }, true);
    }
    const w: Writer = { db: ctx.db, login: ACTOR, ...ctx.deps.writer };
    // The check a ruleset may require, as success on exactly the tip that lands now (src/merge/check.ts). Without it the landing
    // waits: a refusal of the app's permissions asks a person, any other failure is tried again by the next pass.
    const checked = (await mergeCheckOn(ctx.db, repo)) ? { number: plan.kind === "single" ? plan.item.number : topCar.pr?.number ?? topCar.members[topCar.members.length - 1]!.number } : null;
    // A success left on a tip that did not land would let anyone's merge of that commit through the ruleset: every way out of this
    // call before a push that went through tries to put the check back in progress. A reopen that fails, or a stop between the post
    // and the push, leaves the success to the status pass (src/merge/check.ts wantedCheck) and to the next pass's landedAlready.
    const reopen = async () => { if (checked) await reopenMergeCheck(ctx.db, w, g, ctx.deps.exec, { repo, number: checked.number, head: tip, details: { car: topCar.branch } }, ctx.log); };
    if (checked) {
      const posted = await postMergeSuccess(ctx.db, w, g, ctx.deps.exec, { repo, number: checked.number, head: tip, text: t("AutoCraft's landing queue lands this commit"), details: { car: topCar.branch } });
      if (!posted.ok) {
        const why = `the "${MERGE_CHECK_NAME}" check could not be posted: ${posted.reason}`;
        ctx.log(`  ${topCar.branch}: not landed: ${why}`);
        // GitHub may have taken the success before the failure (its row not saved): it is put back in progress too.
        await reopen();
        // A car of one ends as it does on any other way out of its landing; a car's summary only says why it waits.
        if (plan.kind === "single") await updateCars(ctx.db, ctx.repo, [{ id: topCar.id, at, set: { state: "superseded", summary: `not landed: ${why}`.slice(0, 400), rebuildReason: "unlanded" }, onlyIf: ACTIVE_BATCH }]);
        else await updateCars(ctx.db, ctx.repo, [{ id: topCar.id, at, set: { summary: `not landed: ${why}`.slice(0, 400) }, onlyIf: ACTIVE_BATCH }]);
        for (const m of members) await ctx.emit({ kind: "refused", item: { repo, number: m.number }, head: m.head, reason: why, canClear: !posted.denied, main: plan.expected, batch: topCar.id });
        return train;
      }
    }
    let r: Awaited<ReturnType<typeof ghFastForward>>;
    try {
      // The repo's lane is still this pass's job's, or another job's pass of the repo may run beside it: no push then.
      if (ctx.lane !== undefined && !(await keepMergeLane(ctx.db, repo, ctx.lane, new Date(ctx.deps.now().getTime() + MERGE_LANE_LEASE_MS).toISOString()))) {
        throw new MergeLaneLost(repo, ctx.lane, topCar.branch);
      }
      for (const m of members) await ctx.emit({ kind: "merge-started", item: { repo, number: m.number }, head: m.head, call: { by: "batch", batch: topCar.id } });
      r = await ghFastForward(w, g, ctx.git, { repo, branch: await branchOf(ctx.db, repo), expected: plan.expected, tip }, { car: topCar.branch, carried: landing.slice(0, -1).map((c) => c.branch) });
    } catch (e) {
      await reopen();
      throw e;
    }
    if (r.code !== 0) {
      const why = (r.stderr || r.stdout).replace(/\s+/g, " ").trim().slice(0, 300) || `exit code ${r.code}`;
      ctx.log(`  ${topCar.branch}: not landed: ${why}`);
      await reopen();
      if (plan.kind === "single") await updateCars(ctx.db, ctx.repo, [{ id: topCar.id, at, set: { state: "superseded", summary: `not landed: ${why}`.slice(0, 400), rebuildReason: "unlanded" }, onlyIf: ACTIVE_BATCH }]);
      else await updateCars(ctx.db, ctx.repo, [{ id: topCar.id, at, set: { summary: `not landed: ${why}`.slice(0, 400) }, onlyIf: ACTIVE_BATCH }]);
      // A push the rules refuse waits for a person; any other refusal (the default branch moved, GitHub or the network) is read
      // again by the next pass, which sees the new head as an outside push if it moved.
      const person = PERSON_REFUSAL.test(why);
      for (const m of members) await ctx.emit({ kind: "refused", item: { repo, number: m.number }, head: m.head, reason: why, canClear: !person, main: plan.expected, batch: topCar.id });
      return train;
    }
    ctx.log(`merge ${repo}: the default branch fast-forwarded to ${short(tip)} (${landing.map((c) => c.branch).join(", ")})`);
    return await record(ctx, train, landing, tip, await movedOff(ctx, members));
  } finally {
    await release();
  }
}

/**
 * Each member's live review read (src/merge/changes-requested.ts liveGateChecked), with the reviewer's own later instructions on
 * the item from the queue. `out`: the members that leave and why: a writer's review holds them, or their reads failed
 * REVIEW_READ_FAILURES times in a row. `unread`: members whose read failed fewer times; the landing waits for the next pass.
 */
async function reviewBlocks(ctx: PassCtx, members: readonly CarMember[]): Promise<{ out: Map<number, string>; unread: number[] }> {
  const instructed = new Map(ctx.queue.map((w) => [w.item.number, w.instructed]));
  const out = new Map<number, string>(), unread: number[] = [];
  for (const m of members) {
    const r = await liveGateChecked(ctx.db, ctx.deps.querier, ctx.repo, m.number, ctx.log, { instructed: instructed.get(m.number), at: ctx.now.toISOString() });
    if ("failures" in r) {
      if (r.failures >= REVIEW_READ_FAILURES) out.set(m.number, `its reviews could not be read from GitHub ${r.failures} times in a row`);
      else unread.push(m.number);
    } else if (r.blocked) out.set(m.number, r.blocked);
  }
  return { out, unread };
}

/**
 * The members GitHub shows at another head after the push (a push to the PR between guardLand and the fast-forward): their commits
 * up to the landed head are on the default branch, the newer ones are not. A PR GitHub shows merged, or still at the landed head (it
 * marks it merged shortly), landed; so does one whose read failed, which the sweep and the mirror revive if GitHub keeps it open.
 * The reads go through the client for reads after a push (`afterLanding`), which the pass's reserve does not hold back: only
 * GitHub's own limit fails them.
 */
async function movedOff(ctx: PassCtx, members: readonly CarMember[]): Promise<Map<number, string>> {
  const live = liveOf(ctx.db, ctx.deps.afterLanding ?? ctx.deps.querier);
  const out = new Map<number, string>();
  for (const m of members) {
    let r: Awaited<ReturnType<typeof live>>;
    try { r = await live(ctx.repo, m.number); } catch { continue; }
    if (r && r.state !== "MERGED" && r.head !== m.head) out.set(m.number, r.head);
  }
  return out;
}

/**
 * Records `landing` (bottom first) as landed at `sha`: the train's mark (written first, so a stop after it leaves the cars for
 * `landedAlready`), the cars below the top cancelled, each car merged with its members, and a `merged` event per member. A member in
 * `moved` (its PR moved to a newer head while it landed) is not recorded merged: it leaves the car and the item core takes up its
 * new head.
 */
async function record(ctx: PassCtx, train: Train, landing: readonly Car[], sha: string, moved: ReadonlyMap<number, string> = new Map()): Promise<Train> {
  const repo = ctx.repo;
  const at = ctx.now.toISOString();
  const mark: MainMark = { sha, by: "train", at };
  await saveMainMark(ctx.db, repo, mark);
  for (const c of landing.slice(0, -1)) {
    try { await ctx.ci.cancel(c); } catch (e) { ctx.log(`  ${c.branch}: runs not cancelled: ${String((e as Error).message ?? e).slice(0, 160)}`); }
  }
  const approver = new Map(ctx.queue.map((w) => [w.item.number, w.approver]));
  const runId = `train:${repo}:${at}`;
  for (const c of landing) {
    await recordCarLanded(ctx.db, {
      repo, car: c.id, at, mainSha: sha, runId, by: ACTOR,
      members: c.members.filter((m) => !moved.has(m.number)).map((m) => ({ number: m.number, head: m.head, path: approver.get(m.number) === null ? "rule" : "maintainer" })),
    });
  }
  for (const c of landing) {
    for (const m of c.members) {
      const now = moved.get(m.number);
      if (now === undefined) await ctx.emit({ kind: "merged", item: { repo, number: m.number }, head: m.head, sha, by: null });
      else {
        ctx.log(`  ${repo}#${m.number}: pushed to while it landed; ${short(m.head)} is on the default branch, ${short(now)} is not`);
        await ctx.emit({ kind: "left-car", item: { repo, number: m.number }, car: c.id, reason: `its head moved to ${short(now)} while the car landed: the commits up to ${short(m.head)} are on the default branch, the newer ones are not` });
      }
    }
  }
  const gone = new Set(landing.map((c) => c.id));
  return { ...train, main: mark, cars: train.cars.filter((c) => !gone.has(c.id)) };
}
