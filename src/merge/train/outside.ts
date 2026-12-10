// A default branch head the train did not put there invalidates every car built on the old one: once the branch settles
// (`outsideSettle`), cancel the runs, close the integration PRs and rebuild the whole train on the new head as one layered batch,
// started at once. `rebuildFrom` is that rebuild
// from any car of the stack upward (pass.ts uses it when a member left the queue, and for the ejections of a red car);
// `rebuildUnder` is that rebuild for a car below a moved car waiting for its triage, which it rebuilds with its triage kept.
import { ACTIVE_BATCH, type RebuildReason } from "../../data/merge/types.ts";
import { loadCars, openBurst, saveMainMark, updateCars } from "../../data/merge/index.ts";
import { liveOwnSideResolutions, loadTask } from "../../data/task/index.ts";
import { mergePausedRows } from "../../data/item/index.ts";
import { branchOf } from "../../github/fork.ts";
import { pipelineActor } from "../../github/pipeline-account.ts";
import { ownerOf } from "../../owners.ts";
import { OUTSIDE_SETTLE_MAX_MS, OUTSIDE_SETTLE_MS } from "../../stages/registry.ts";
import { queueAuthors } from "./authors.ts";
import { buildCar, fixesOf, REPIN_BELOW } from "./build.ts";
import { CAR_FIX_NOTE, NOT_GRANTED } from "./ci.ts";
import { orderLayers } from "./order.ts";
import { repinEnvFor, repinHook } from "./repin.ts";
import { aloneOf } from "./risk.ts";
import { carFixLookup, resolutionAsks, resolutionLookup } from "./resolve.ts";
import type { Task } from "../../task/contract.ts";
import type { OutsideSeen } from "../../data/merge/index.ts";
import type { Car, CarMember, MainMark, NewCar, PassCtx, Train } from "./types.ts";

const short = (sha: string): string => sha.slice(0, 7);

/** The cars the train built, bottom first. Cars from before the train (no burst) are left to the pass, which supersedes them. */
export const stackOf = (train: Train): Car[] => train.cars.filter((c) => c.burstId !== null);

/**
 * Whether `mainHead` is an outside push: not the head the train accepted, and not the tip of one of its own cars (a landing whose
 * mark was not written yet; land.ts `landedAlready` records it). On first sight of the repo the head is recorded as accepted and is
 * no outside push.
 */
export async function isOutsidePush(ctx: PassCtx, train: Train, mainHead: string): Promise<boolean> {
  if (!train.main) {
    if (!ctx.dryRun) await saveMainMark(ctx.db, ctx.repo, { sha: mainHead, by: "outside", at: ctx.now.toISOString() });
    return false;
  }
  if (mainHead === train.main.sha) return false;
  return !stackOf(train).some((c) => c.tip === mainHead);
}

/**
 * Whether the train rebuilds on the outside push `head` now (`until` null), or waits for the default branch to settle (`until`: the
 * time it rebuilds at the latest), from the series stored so far (`seen`, merge_repo_state): a burst of pushes outside the queue,
 * such as PRs merged on GitHub in a row, is rebuilt on once, on its last head, instead of once per push. The train rebuilds once the
 * head has not moved for OUTSIDE_SETTLE_MS, or OUTSIDE_SETTLE_MAX_MS after the first push of the series. `seen` is the series to
 * store: the pass keeps it until the rebuild recorded the head or the branch is back at the accepted head, so a rebuild that could
 * not run is tried again with no new wait, and the series' bound holds across failed rebuilds and new heads.
 */
export function outsideSettle(seen: OutsideSeen | null, head: string, now: Date): { until: string | null; seen: OutsideSeen } {
  const t = now.getTime();
  // A new head starts its quiet time; the series keeps its first push until the pass ends it.
  const cur: OutsideSeen = seen && seen.head === head ? seen : { head, at: now.toISOString(), first: seen?.first ?? now.toISOString() };
  const until = Math.min(Date.parse(cur.at) + OUTSIDE_SETTLE_MS, Date.parse(cur.first) + OUTSIDE_SETTLE_MAX_MS);
  return { until: t < until ? new Date(until).toISOString() : null, seen: cur };
}

/**
 * Whether the train's cars stand on a head that is not the default branch's: the bottom car is not built on `mainHead`, and
 * `mainHead` is no car tip (a landing not recorded yet). The pass handles it as an outside push, whatever the mark says: a pass that
 * stopped between the mark and the rebuild, or a mark written by first sight, leaves such a train.
 */
export function stranded(train: Train, mainHead: string): boolean {
  const stack = stackOf(train);
  return stack.length > 0 && stack[0]!.base !== mainHead && !stack.some((c) => c.tip === mainHead);
}

/**
 * Invalidates and rebuilds the train on `mainHead`, then records the head as accepted (by `outside`): a stop or failure before the
 * rebuild leaves the old mark, so the next pass sees the outside push again. Returns the train after (unchanged when the head could
 * not be fetched).
 */
export async function handleOutside(ctx: PassCtx, train: Train, mainHead: string, o: RebuildOptions = {}): Promise<Train> {
  const reason = `the default branch moved to ${short(mainHead)} outside the merge queue; rebuilt on it`;
  ctx.log(`merge ${ctx.repo}: ${reason}`);
  if (ctx.dryRun) {
    for (const c of stackOf(train)) {
      for (const m of c.members) await ctx.emit({ kind: "dry-run", item: { repo: ctx.repo, number: m.number }, head: m.head, would: `leave car ${c.id} and be rebuilt on ${short(mainHead)}` });
    }
    return train;
  }
  const mark: MainMark = { sha: mainHead, by: "outside", at: ctx.now.toISOString() };
  if (stackOf(train).length) {
    // The new head must be in the cache before cars are built on it.
    try {
      if (!o.build) await ctx.git.fetchMain(ownerOf(ctx.repo), ctx.repo, await branchOf(ctx.db, ctx.repo));
    } catch (e) {
      ctx.log(`merge ${ctx.repo}: the default branch could not be fetched: ${String((e as Error).message ?? e).replace(/\s+/g, " ").slice(0, 160)}; the next pass rebuilds`);
      return train;
    }
    train = await rebuildFrom(ctx, { ...train, main: mark }, 0, mainHead, { text: reason, cause: "outside" }, o);
  }
  await saveMainMark(ctx.db, ctx.repo, mark);
  return { ...train, main: mark };
}

export type RebuildOptions = {
  /** PRs that leave the train instead of being rebuilt. */
  drop?: ReadonlySet<number>;
  /** Replaces the car builder (tests, the simulator). */
  build?: typeof buildCar;
  /** The author and committer of the merge commits; the pipeline's actor when absent. */
  who?: { name: string; email: string };
  /** The rebuild is the one rebuild of a car no check reported on (ci.ts silentCar): the rebuilt cars carry `silentRebuilt`. */
  silent?: boolean;
  /**
   * The rebuild after a red car, or after a member left a car (pass.ts leftQueue, whether its CI started or not): the old cars'
   * boundaries are not kept. Their PRs left in the queue and every other queued PR in no car (none with `keepWaiting`) are packed
   * as waiting PRs (order.ts orderLayers as on a quiet close: layers of the car size within the runs left),
   * and every rebuilt car but the one on top (`onTop`, whose parent is the old car its PRs come from) names the first old car as its
   * parent, so the ejections made from it are settled by the rebuilt cars.
   */
  pack?: boolean;
  /**
   * With `pack`: only the old cars' PRs are packed; the queued PRs in no car stay waiting, for the pass's close rule. A rebuild above
   * a red car that keeps new cars off it (failure.ts holdsNewCarsOff) stacks no waiting PR on it.
   */
  keepWaiting?: boolean;
  /**
   * The PRs of one old car (`source`, a stack index: car `from` when absent) that go as one car of their own with that car as its
   * parent, with the fields `car` carries over: the red car moved to the top (failure.ts moveRed), or a moved car rebuilt again when
   * a car below it is rebuilt (rebuildUnder). With `pack` it is built last in the same layered batch, on top of the rebuilt cars;
   * without, in the place of that car among the cars rebuilt one per old car. They are no PRs of the rebuilt cars, need not be
   * queued, and send no `left-car` or `car-fix-ended` (either ends the car's triage), unless a repin below holds them out.
   */
  onTop?: { members: CarMember[]; car: CarCarry; source?: number };
};

/** What a car built on top by a rebuild carries over from the red car it moved (RebuildOptions.onTop). */
export type CarCarry = Pick<NewCar, "moved" | "fixAt" | "fixTask" | "culpritCall" | "ciReruns" | "ciRerunAt" | "summary">;

/**
 * What a moved car carries over from `row` (the red car it moves, or the moved car rebuilt on top again): the triage, the culprit
 * call, the reruns and the wait note, so the verdict is read and carried out on it. Not its first failed job: the moved car runs
 * fresh CI, and a car with a first failed job reads as failed; the hold counts from the red car's (failure.ts redSince).
 */
export const carryOf = (row: Car): CarCarry => ({ moved: true, fixAt: row.fixAt, fixTask: row.fixTask, culpritCall: row.culpritCall, ciReruns: row.ciReruns, ciRerunAt: row.ciRerunAt, summary: row.summary });

/**
 * The PRs and carry of car `car` built on top by a rebuild (RebuildOptions.onTop), read from its stored row: its PRs still queued at
 * their car heads and the one its running triage took out of the queue, in their order.
 */
export async function movedOnTop(ctx: PassCtx, car: Car): Promise<{ members: CarMember[]; car: CarCarry }> {
  const row = (await loadCars(ctx.db, [car.id])).get(car.id) ?? car;
  const task = row.fixTask !== null ? await loadTask(ctx.db, row.fixTask) : null;
  const live = !!task && (task.state === "queued" || task.state === "running");
  const triaged = (m: CarMember): boolean => live && task!.item.number === m.number && task!.headAtStart === m.head;
  const queuedAt = (m: CarMember): boolean => ctx.queue.some((w) => w.item.number === m.number && w.head === m.head);
  return { members: row.members.filter((m) => queuedAt(m) || triaged(m)), car: carryOf(row) };
}

/**
 * The triage moved car `c` (failure.ts moveRed) waits for: its CI has not started, and the triage it carries, asked for the red car it
 * moved from, still runs, with its triaged PR out of the queue meanwhile. Null when it waits for none: a car that is not moved, whose
 * CI started, whose triage ended (failure.ts waitsForTriage and rebuildWithTriageFix handle it), or whose triage was asked for the car
 * itself (a moved car that ran and failed: failure.ts askCarFix pauses the cars above it).
 */
async function movedTriage(ctx: PassCtx, c: Car): Promise<Task | null> {
  if (!c.moved || c.fixAt === null || c.fixTask === null || c.state !== "checking" || c.pr) return null;
  const task = await loadTask(ctx.db, c.fixTask);
  const asked = task?.trigger.carFix?.car;
  return task && (task.state === "queued" || task.state === "running") && asked !== undefined && asked !== c.id ? task : null;
}

/** Whether `c` is a moved car that waits for its model triage (movedTriage). */
export const triageMoved = async (ctx: PassCtx, c: Car): Promise<boolean> => (await movedTriage(ctx, c)) !== null;

/**
 * The red car moved car `car` came from (failure.ts moveRed): its moved parents walked back to the first car that is not moved. Each
 * rebuild of a moved car waiting for its triage (rebuildUnder) adds one moved car to the walk. `car` itself when it is not moved; the
 * last car reached when a parent could not be loaded.
 */
export async function movedFrom(db: PassCtx["db"], car: Car): Promise<Car> {
  let from = car;
  const seen = new Set([car.id]);
  while (from.moved && from.parentId !== null && !seen.has(from.parentId)) {
    const up = (await loadCars(db, [from.parentId])).get(from.parentId);
    if (!up) break;
    seen.add(up.id);
    from = up;
  }
  return from;
}

/**
 * rebuildFrom for a car below a moved car that waits for its triage (movedTriage; the lowest such car from `from` up): the cars from
 * `from` up are rebuilt, repacked when `pack` is set, and the moved car is rebuilt with its PRs and carry (movedOnTop), on top of
 * the packed cars or, rebuilt one per old car, in its place, so its triage goes on. Its triaged PR dropped leaves with its
 * `left-car` and `car-fix-ended`, which ends the triage, and the rebuilt car no longer carries the wait note. With no such car,
 * rebuildFrom with `o` as it is. `pack`: o.pack when absent.
 */
export async function rebuildUnder(ctx: PassCtx, train: Train, from: number, base: string, why: { text: string; cause: RebuildReason }, o: RebuildOptions = {}, pack = !!o.pack): Promise<Train> {
  const stack = stackOf(train);
  for (let source = from; source < stack.length; source++) {
    const task = await movedTriage(ctx, stack[source]!);
    if (!task) continue;
    ctx.log(`  ${stack[source]!.branch}: rebuilt with the cars under it; its triage goes on`);
    const top = await movedOnTop(ctx, stack[source]!);
    // A PR the rebuild drops leaves the moved car too, with its `left-car`.
    const members = top.members.filter((m) => !o.drop?.has(m.number));
    const triaged = members.some((m) => m.number === task.item.number && m.head === task.headAtStart);
    const car = triaged ? top.car : { ...top.car, summary: null };
    return await rebuildFrom(ctx, train, from, base, why, { ...o, pack, onTop: { members, car, source } });
  }
  return await rebuildFrom(ctx, train, from, base, why, o);
}

/**
 * The members held out of the queue only by a merge pause or unread pins at their car heads, in the pass's snapshot (PassCtx.paused)
 * or as read now: a pause may start during the pass.
 */
export async function pausedMembers(ctx: PassCtx, members: readonly CarMember[]): Promise<CarMember[]> {
  const now = await mergePausedRows(ctx.db, ctx.repo);
  return members.filter((m) => ctx.paused?.get(m.number) === m.head || now.get(m.number) === m.head);
}

/** Whether a refused car start (`NOT_GRANTED`) is due to a merge pause that started during the pass; logs the wait if so. */
export async function pausedOnStart(ctx: PassCtx, car: Pick<Car, "branch" | "members">, error: string): Promise<boolean> {
  if (error !== NOT_GRANTED || !(await pausedMembers(ctx, car.members)).length) return false;
  ctx.log(`  ${car.branch}: its CI starts once its PRs are back in the merge queue after the merge pause`);
  return true;
}

/**
 * Ends the stack's cars from index `from` up (their integration PRs closed with `why.text`, which cancels their runs, and the rows
 * superseded) and rebuilds their PRs that are still queued at the same head on `base`, one layer per old car, as one layered batch
 * whose CI starts at once. A PR in `o.drop`, or no longer queued at its car head, leaves (`left-car`); a PR that conflicts onto its
 * new base with no resolution there asks for one (`needs-resolution`). `why.cause` is stored on the superseded cars (the Overview
 * page counts rebuilds by it). Returns the train after.
 */
export async function rebuildFrom(ctx: PassCtx, train: Train, from: number, base: string, why: { text: string; cause: RebuildReason }, o: RebuildOptions = {}): Promise<Train> {
  const reason = why.text;
  const stack = stackOf(train);
  const old = stack.slice(from);
  const kept = stack.slice(0, from);
  const others = train.cars.filter((c) => c.burstId === null);
  if (!old.length) return train;
  const repo = ctx.repo;
  const at = ctx.now.toISOString();
  for (const c of old) {
    try {
      if (c.pr) await ctx.ci.close(c, reason);
      else await ctx.ci.cancel(c);
    } catch (e) {
      ctx.log(`  ${c.branch}: could not close its PR: ${String((e as Error).message ?? e).slice(0, 160)}; the sweep closes it`);
    }
  }
  await updateCars(ctx.db, ctx.repo, old.map((c) => ({ id: c.id, at, set: { state: "superseded", summary: reason.slice(0, 400), rebuildReason: why.cause }, onlyIf: ACTIVE_BATCH })));

  const queued = new Map(ctx.queue.map((w) => [w.item.number, w]));
  const layers: { parent: Car; members: CarMember[]; carry?: CarCarry }[] = [];
  const onTop = new Set(o.onTop?.members.map((m) => m.number) ?? []);
  // The old car the PRs on top come from: its parent, whose lineage (moved, red) the car on top keeps.
  const source = o.onTop ? old[(o.onTop.source ?? from) - from] ?? old[0]! : undefined;
  // A PR leaves its car. A moved car's running triage was asked for the red car it moved from, which `left-car` of this car does not
  // name: the triage ends with that car, so no session runs on for a car that is gone.
  const leave = async (m: CarMember, c: Car, why: string): Promise<void> => {
    await ctx.emit({ kind: "left-car", item: { repo, number: m.number }, car: c.id, reason: why });
    const task = c.moved && c.fixTask !== null ? await loadTask(ctx.db, c.fixTask) : null;
    const asked = task?.trigger.carFix?.car;
    if (task && (task.state === "queued" || task.state === "running") && task.item.number === m.number && task.headAtStart === m.head && asked !== undefined && asked !== c.id) {
      await ctx.emit({ kind: "car-fix-ended", item: { repo, number: m.number }, head: m.head, car: asked, reason: `its car left the landing queue: ${why}` });
    }
  };
  const top = o.onTop?.members.length ? { parent: source!, members: o.onTop.members, carry: o.onTop.car } : null;
  for (const c of old) {
    const members: CarMember[] = [];
    for (const m of c.members) {
      if (c.id === source?.id && onTop.has(m.number)) continue;
      if (!o.drop?.has(m.number) && queued.get(m.number)?.head === m.head) { members.push(m); continue; }
      await leave(m, c, o.drop?.has(m.number) ? reason : "it left the merge queue");
    }
    if (members.length) layers.push({ parent: c, members });
    // Rebuilt one per old car, the car of `onTop` keeps its place.
    if (top && !o.pack && c.id === source!.id) layers.push(top);
  }
  if (o.pack) {
    const inCar = new Set(kept.flatMap((c) => c.members.map((m) => m.number)));
    const rest = new Set(layers.flatMap((l) => l.members.map((m) => m.number)));
    const oldNumbers = new Set(old.flatMap((c) => c.members.map((m) => m.number)));
    const fresh = ctx.queue.filter((w) => !ctx.gone?.has(`${w.item.number}@${w.head}`)
      && (rest.has(w.item.number) || (!o.keepWaiting && !inCar.has(w.item.number) && !oldNumbers.has(w.item.number) && !o.drop?.has(w.item.number))));
    const running = kept.filter((c) => c.prAt !== null).length;
    // The car on top (onTop) runs too: it takes one of the free slots, so the cars started never exceed the runs allowed.
    const free = ctx.params.runs - running - (o.onTop?.members.length ? 1 : 0);
    const packed = fresh.length && (free >= 1 || !o.onTop?.members.length) ? orderLayers(fresh, { on: "quiet", layer: ctx.params.layer, freeSlots: free }) : [];
    const inPack = new Set(packed.flat().map((w) => w.item.number));
    for (const l of layers) {
      for (const m of l.members) if (!inPack.has(m.number)) await leave(m, l.parent, "the rebuild's cars had no room for it; it waits for the next car");
    }
    layers.length = 0;
    for (const l of packed) layers.push({ parent: old[0]!, members: l.map((w) => ({ number: w.item.number, head: w.head, resolved: false })) });
  }
  if (top && o.pack) layers.push(top);
  if (!layers.length) return { ...train, cars: [...kept, ...others] };

  const build = o.build ?? buildCar;
  const who = o.who ?? await pipelineActor(ctx.db, repo, ctx.deps.exec, ctx.deps.bot);
  const resolution = resolutionLookup(ctx.db, repo, ctx.git);
  const fix = carFixLookup(ctx.db, repo, ctx.git);
  const authors = await queueAuthors(ctx.db, ctx.queue);
  const asks = resolutionAsks(repo, ctx.git, () => liveOwnSideResolutions(ctx.db, repo), ctx.queue);
  const below = kept.length ? kept[kept.length - 1]! : null;
  const root = kept.length ? kept[0]!.root : base;
  const repin = o.build ? undefined : repinHook(await repinEnvFor(ctx, root, who));
  const cars: NewCar[] = [];
  const heldTips = new Set<string>();
  let tip = base;
  for (const [i, l] of layers.entries()) {
    const built = await build(ctx.git, { repo, base: tip, prs: l.members.map((m) => ({ number: m.number, head: m.head })), who, authors, resolution, fix, ...(repin ? { repin } : {}) });
    const { asks: ask, waits } = await asks.of(built);
    for (const e of ask) await ctx.emit(e);
    // A PR the builder put off (it conflicts with a resolved PR ahead of it, or its head is not in the cache), or one whose
    // resolution waits for another's, leaves the car and waits in the queue for the next one.
    for (const x of [...built.later, ...waits]) await ctx.emit({ kind: "left-car", item: { repo, number: x.number }, car: l.parent.id, reason: x.why });
    if (!built.merged.length) continue;
    // A risky PR packed alone names why; a one-for-one rebuild of a car of one keeps its parent's reason.
    const same = !o.pack && built.merged.length === 1 && l.parent.members.length === 1 && l.parent.members[0]!.number === built.merged[0]!.number;
    // (the parent's reason stands only when the PR is not in the queue to ask: one in the queue and no longer risky has none)
    const inQueue = same && ctx.queue.some((x) => x.item.number === built.merged[0]!.number && x.head === built.merged[0]!.head);
    const alone = aloneOf(ctx.queue, built.merged) ?? (same && !inQueue ? l.parent.alone : null);
    cars.push({
      repo, base: tip, tip: built.tip, below: below?.id ?? null, root, parentId: l.parent.id, state: "checking", ...(o.silent && !l.carry ? { silentRebuilt: true } : {}), ...l.carry,
      // A repin's hold does not replace the wait note of a car that waits for its triage (ci.ts heldForTriage reads it); its
      // start step (pass.ts startPending) reads the repin from its tip.
      ...(built.held && !l.carry?.summary?.startsWith(CAR_FIX_NOTE) ? { summary: built.held } : {}),
      members: built.merged.map((m) => ({ number: m.number, head: m.head, resolved: m.resolved })), carFixes: fixesOf(built.merged), alone,
    });
    tip = built.tip;
    if (built.held) {
      heldTips.add(built.tip);
      // The layers above would be built on a tip the repin replaces: their PRs wait for the next car.
      for (const up of layers.slice(i + 1)) for (const m of up.members) await ctx.emit({ kind: "left-car", item: { repo, number: m.number }, car: up.parent.id, reason: REPIN_BELOW });
      break;
    }
  }
  const opened = await openBurst(ctx.db, cars, at, `train:${repo}:${at}`);
  const live = [...kept, ...opened].map((c) => c.id);
  for (const c of opened) await ctx.git.keepCar(c.id, c.tip, live);
  // A car with a member out of the merge queue cannot start (a car's start needs every member queued at its head): the moved car
  // whose running triage took its last PR out (failure.ts moveRed). It stays `checking`, with the summary it carries, and the
  // pass's start step (startPending) starts it once the PR is back.
  const notQueued = (c: Car): boolean => c.members.some((m) => queued.get(m.number)?.head !== m.head);
  const waits = (c: Car): boolean => heldTips.has(c.tip) || notQueued(c);
  const all = [...kept, ...await startCars(ctx, opened.filter((c) => !waits(c))), ...opened.filter(waits)];
  for (const [i, c] of all.entries()) {
    if (i < kept.length) continue;
    for (const m of c.members) {
      await ctx.emit({ kind: "joined-car", item: { repo, number: m.number }, head: m.head, car: c.id, place: { in: "car", car: c.id, index: i + 1, of: all.length, minutesLeft: null } });
    }
  }
  ctx.log(`merge ${repo}: rebuilt ${opened.length} car${opened.length === 1 ? "" : "s"} on ${short(base)}`);
  return { ...train, cars: [...all, ...others] };
}

/**
 * Starts each car's CI (its branch and integration PR); a car whose start failed stays `checking` with the error as its summary,
 * unless a merge pause started during the pass (`pausedOnStart`), which leaves its summary intact for `startPending`. The summary a
 * car carries (RebuildOptions.onTop) stays when it starts.
 */
async function startCars(ctx: PassCtx, cars: readonly Car[]): Promise<Car[]> {
  const out: Car[] = [];
  for (const c of cars) {
    const at = ctx.now.toISOString();
    const r = await ctx.ci.start(c);
    if (r.ok) {
      await updateCars(ctx.db, ctx.repo, [{ id: c.id, at, set: { state: "open", pr: r.pr, fork: r.fork, prAt: r.at, summary: c.summary }, onlyIf: ACTIVE_BATCH }]);
      out.push({ ...c, state: "open", pr: r.pr, fork: r.fork, prAt: r.at });
    } else if (await pausedOnStart(ctx, c, r.error)) {
      out.push(c);
    } else {
      const summary = `CI not started: ${r.error}`.slice(0, 400);
      ctx.log(`  ${c.branch}: ${summary}`);
      await updateCars(ctx.db, ctx.repo, [{ id: c.id, at, set: { summary }, onlyIf: ACTIVE_BATCH }]);
      out.push({ ...c, summary });
    }
  }
  return out;
}
