// Builds cars in the bare cache: one merge commit per PR with the PR head as second parent, so contributors' commits reach the
// default branch unchanged. Fixed commit dates make a rebuild of the same base and heads the same commit, so its CI run is reused.
//
// A layered batch is built bottom up, each layer a car on the tip of the one below. A PR that does not merge cleanly where its layer
// puts it moves to the end of the last car, after every clean PR: there it merges with AutoCraft's conflict resolution onto the tip
// of the clean layers (`resolved`), or, with none, it is left out and needs one made onto that tip (`unresolved`).
//
// With a repin (src/merge/train/repin.ts), a PR whose only conflicts are in dependency pin lines or the lockfile's git-source blocks
// merges with the car's side of them, and each car's members are followed by one repin commit that moves every upstream they pin
// at more than one commit to the commit that holds them all. A car whose repin waits for its lockfile is the last car built: the
// layers above it wait for the next car. A PR whose pins the repin cannot move now is left out of the car and waits in the queue.
// A PR with a car CI fix where it lands (src/merge/train/resolve.ts carFixLookup) merges with that fix: a red car whose triage made a
// clear fix (failure.ts case 5), rebuilt, carries the commit that made it pass in the merge of its last PR.
//
// A PR whose head AutoCraft's clone cannot read (a fetch cut off partway can leave the commit without objects under it, and a ref on
// the commit keeps later fetches from bringing them) has the clone repaired for that head (src/build/clone-repair.ts); one that stays
// unreadable waits for the next car (LaterPr `unreadable`), and the car is built from the others.
import { cloneIncompleteText, GIT_READ_ERROR, repairClone, type RepairFetch } from "../../build/clone-repair.ts";
import { ownerOf } from "../../owners.ts";
import type { BatchGit } from "../batch-git.ts";
import type { BuiltCar, CarFixLookup, ResolutionLookup } from "./types.ts";

export type BuildPr = { number: number; head: string; title?: string };

export type BuildInput = {
  repo: string;
  /** The commit the car is built on: the tip of the car below, or the default branch. */
  base: string;
  /** In build order; a PR that conflicts onto the commits before it and has no resolution at that base is left out (`unresolved`). */
  prs: readonly BuildPr[];
  /** The committer of the merge commits, and the author of those of PRs with no entry in `authors`. */
  who: { name: string; email: string };
  /**
   * By PR number: who put it in the merge queue at `head` (queueAuthors), the author of its merge commit, with `who` as its co-author.
   * A PR built at another head was not queued by them there, and its merge commit is `who`'s alone.
   */
  authors?: ReadonlyMap<number, { head: string; name: string; email: string }>;
  resolution: ResolutionLookup;
  /** The car repin; absent: pins merge as plain git. */
  repin?: CarRepinHook;
  /** A car CI fix of the PR at its head onto the commit it merges onto (carFixLookup); absent: none is looked up. */
  fix?: CarFixLookup;
  /** How a repair of the clone fetches a PR head it cannot read (src/build/clone-repair.ts); absent: from GitHub. */
  repairFetch?: RepairFetch;
};

/**
 * The car repin as the builder calls it. `pinOnly`: the tree of merging `head` onto `onto` with the car's side of every conflict, when
 * every conflict is in pin lines or the lockfile's git-source blocks; null otherwise. `after`: the repin of a car whose members
 * (`carSide`: those merged by `pinOnly`) are merged into `tip`.
 */
export type CarRepinHook = {
  pinOnly(onto: string, head: string): Promise<string | null>;
  after(car: { base: string; tip: string; members: readonly BuildPr[]; carSide: ReadonlySet<number> }): Promise<RepinStep>;
};

/**
 * `none`: nothing to move; `done`: the repin commit on the tip; `pending`: the repin waits (its lockfile is rebuilt), `note` says for
 * what; `uncovered`: these car-side members pin an upstream the repin cannot move, so they merge through the conflict path instead;
 * `out`: these members cannot be repinned now and wait in the queue (`why`), so the car is built without them.
 */
export type RepinStep = { kind: "none" } | { kind: "done"; tip: string } | { kind: "pending"; note: string } | { kind: "uncovered"; numbers: number[] } | { kind: "out"; numbers: number[]; why: string };

/**
 * A PR left out of this build that needs no new resolution: it (or its resolution) merges onto the tip of the clean layers but
 * conflicts with a resolved PR ahead of it, or its head is not in the cache. It stays in the queue for the next car.
 */
export type LaterPr = { number: number; head: string; why: string; /** Its head could not be read, even after a repair of the clone. */ unreadable?: true };

/**
 * One car of a layered batch: `base` is the tip of the car below it, or the batch's base for the bottom car. `held`: its repin waits
 * (RepinStep `pending`); its CI starts once the repin is written.
 */
export type BurstCar = Omit<BuiltCar, "unresolved"> & { base: string; held?: string };

export type BuiltBurst = {
  /** Bottom first, each with at least one PR; a layer none of whose PRs merged builds no car. */
  cars: BurstCar[];
  /** PRs that conflict onto the tip of the clean layers (`base`) with no resolution there. */
  unresolved: BuiltCar["unresolved"];
  later: LaterPr[];
};

export type BurstInput = Omit<BuildInput, "prs"> & {
  /** Bottom first, each in build order (src/merge/train/order.ts). */
  layers: readonly (readonly BuildPr[])[];
};

/** The car CI fixes (car_fixes ids) a built car merged: its Car.carFixes. */
export const fixesOf = (merged: BuiltCar["merged"]): number[] => merged.flatMap((m) => (m.fix !== undefined ? [m.fix] : []));

/** One car on `input.base`: a layered batch of one layer. */
export async function buildCar(git: BatchGit, input: BuildInput): Promise<BuiltCar & { later: LaterPr[]; held?: string }> {
  const b = await buildBurst(git, { ...input, layers: [input.prs] });
  const car = b.cars[0];
  return { tip: car?.tip ?? input.base, merged: car?.merged ?? [], unresolved: b.unresolved, later: b.later, ...(car?.held ? { held: car.held } : {}) };
}

/** Why a PR waits when the car below it waits for its repin. */
export const REPIN_BELOW = "waits for the repin of the car below it";

/** Builds the cars of a layered batch on `input.base`. Writes nothing but the cache. */
export async function buildBurst(git: BatchGit, input: BurstInput): Promise<BuiltBurst> {
  if (!await git.hasCommit(input.base)) throw new Error(`the car base ${short(input.base)} is not in the cache`);
  const cars: BurstCar[] = [];
  const later: LaterPr[] = [];
  const unresolved: BuiltCar["unresolved"] = [];
  /** PRs that did not merge cleanly where their layer put them. */
  const deferred: BuildPr[] = [];
  const repin = input.repin;
  let cur = input.base;

  const take = async (into: BurstCar["merged"], pr: BuildPr, merged: string, via: string | null, carSide = false): Promise<void> => {
    const queued = input.authors?.get(pr.number);
    const author = queued?.head === pr.head ? { name: queued.name, email: queued.email } : undefined;
    const coAuthor = author && author.email !== input.who.email ? `\nCo-authored-by: ${input.who.name} <${input.who.email}>\n` : "";
    // The car fix carries the PR's merge (and its resolution) in its tree; one that does not merge here leaves the PR as it was.
    const fix = input.fix ? await input.fix(pr.number, pr.head, cur) : null;
    const fixed = fix ? await git.mergeTree(cur, fix.commit) : null;
    const tree = fixed ?? merged;
    const note = via ? `\nWith AutoCraft's conflict resolution ${short(via)}.\n` : carSide ? "\nIts dependency pins take the car's side; the car's repin moves them.\n" : "";
    const message = `Merge pull request #${pr.number}\n${note}${fixed ? `\nWith AutoCraft's CI fix ${short(fix!.commit)} for the pull requests merged with it.\n` : ""}${coAuthor}`;
    const parents = [cur, pr.head];
    cur = await git.mergeCommit(tree, parents, message, input.who, await git.fixedDate(parents), author);
    into.push({ number: pr.number, head: pr.head, commit: cur, resolved: via !== null, ...(fixed ? { fix: fix!.id } : {}) });
  };

  /**
   * Builds one PR with `step`, which changes the car only once its git work succeeded, so it can run again. Its head missing or
   * unreadable: the PR's LaterPr. A git error reading objects during the step has the clone repaired for the PR head and the step run
   * once more; an error that is not the head's (the repair finds nothing missing) is thrown, as any other.
   */
  const readable = async (pr: BuildPr, step: () => Promise<void>): Promise<LaterPr | null> => {
    const aside = (why: string, unreadable: boolean): LaterPr => ({ number: pr.number, head: pr.head, why, ...(unreadable ? { unreadable: true as const } : {}) });
    const missing = await headMissing(git, input.repo, pr.head, input.repairFetch);
    if (missing) return aside(missing.why, missing.unreadable);
    try {
      await step();
      return null;
    } catch (e) {
      if (!readError(errorText(e))) throw e;
      const r = await repairHead(git, input.repo, pr.head, input.repairFetch);
      if (r === "whole") throw e;
      if (r !== "restored") return aside(r.why, true);
    }
    try {
      await step();
      return null;
    } catch (e) {
      if (!readError(errorText(e))) throw e;
      return aside(`${unreadableText(pr.head)}: ${firstLine(e)}`, true);
    }
  };

  /** One layer onto `cur`: its clean PRs (and its pin-only conflicts, merged with the car's side), the rest deferred. */
  const layerOnto = async (layer: readonly BuildPr[], noPinOnly: ReadonlySet<number>, skip: Set<number>) => {
    const merged: BurstCar["merged"] = [];
    const carSide = new Set<number>();
    const put: BuildPr[] = [];
    for (const pr of layer) {
      if (skip.has(pr.number)) continue;
      const unread = await readable(pr, async () => {
        const tree = await git.mergeTree(cur, pr.head);
        if (tree) return await take(merged, pr, tree, null);
        const pinned = repin && !noPinOnly.has(pr.number) ? await repin.pinOnly(cur, pr.head) : null;
        if (pinned) { await take(merged, pr, pinned, null, true); carSide.add(pr.number); return; }
        put.push(pr);
      });
      if (unread) { later.push(unread); skip.add(pr.number); }
    }
    return { merged, carSide, put };
  };

  for (const [i, layer] of input.layers.entries()) {
    const base = cur;
    const skip = new Set<number>();
    let noPinOnly = new Set<number>();
    let built = await layerOnto(layer, noPinOnly, skip);
    let step: RepinStep = { kind: "none" };
    if (repin && built.merged.length) {
      step = await repin.after({ base, tip: cur, members: built.merged, carSide: built.carSide });
      // Car-side pins the repin cannot move would be lost: those PRs merge as any conflicting PR does. A rebuild merges another set
      // of PRs, so one put aside before may now go car-side and be uncovered in turn: the layer is rebuilt until none is. This ends:
      // `uncovered` names only car-side PRs, and a PR in `noPinOnly` never goes car-side, so the set grows on every pass. PRs the
      // repin leaves `out` wait for the next car, and the layer is rebuilt without them: `skip` grows on every such pass.
      while (step.kind === "uncovered" || step.kind === "out") {
        if (step.kind === "out") {
          const out = new Set(step.numbers);
          const fresh = layer.filter((pr) => out.has(pr.number) && !skip.has(pr.number));
          // As below: a hook naming only PRs already left out would rebuild the same layer forever.
          if (!fresh.length) throw new Error(`cannot leave out ${step.numbers.map((n) => `issue ${n}`).join(", ")}`);
          for (const pr of fresh) { later.push({ number: pr.number, head: pr.head, why: step.why }); skip.add(pr.number); }
        } else {
          // A broken invariant (a hook naming a PR already kept off the pin-only path) would rebuild the same layer forever: fail loudly.
          const fresh = step.numbers.filter((n) => !noPinOnly.has(n));
          if (!fresh.length) throw new Error(`cannot cover the pins of ${step.numbers.map((n) => `issue ${n}`).join(", ")}`);
          noPinOnly = new Set([...noPinOnly, ...fresh]);
        }
        cur = base;
        built = await layerOnto(layer, noPinOnly, skip);
        step = built.merged.length ? await repin.after({ base, tip: cur, members: built.merged, carSide: built.carSide }) : { kind: "none" };
      }
    }
    const { merged } = built;
    deferred.push(...built.put);
    if (step.kind === "done") cur = step.tip;
    const held = step.kind === "pending" ? step.note : null;
    if (held) {
      // Every PR not in this car waits for its repin: a car built on its tip now would be built on a commit the repin replaces.
      if (merged.length) cars.push({ base, tip: cur, merged, held });
      const rest = [...deferred, ...input.layers.slice(i + 1).flat()];
      for (const pr of rest) later.push({ number: pr.number, head: pr.head, why: REPIN_BELOW });
      return { cars, unresolved, later };
    }
    if (i === input.layers.length - 1) {
      const clean = cur;
      for (const pr of deferred) {
        const unread = await readable(pr, async () => {
          const tree = await git.mergeTree(cur, pr.head);
          if (tree) return await take(merged, pr, tree, null);
          const via = await input.resolution(pr.number, pr.head, cur);
          const resolved = via ? await git.mergeTree(cur, via) : null;
          if (via && resolved) return await take(merged, pr, resolved, via);
          // Only a conflict with the tip of the clean layers itself needs a new resolution. A PR, or a resolution, that merges onto it
          // conflicts only with the resolved PRs ahead of it here, and goes into the next car, built on them.
          const ontoClean = cur !== clean && (!!await git.mergeTree(clean, pr.head) || (!!via && !!await git.mergeTree(clean, via)));
          if (ontoClean) later.push({ number: pr.number, head: pr.head, why: "conflicts with the resolved pull requests ahead of it in the car" });
          else unresolved.push({ number: pr.number, head: pr.head, base: clean });
        });
        if (unread) later.push(unread);
      }
      // The resolved PRs join the car after its repin: their resolutions were made onto that tip.
    }
    if (merged.length) cars.push({ base, tip: cur, merged });
  }
  return { cars, unresolved, later };
}

/**
 * Why `head` cannot be built, or null when the clone holds it: not on GitHub, its fetch failed, or its commit is here without its
 * tree and the clone's repair did not bring it (`unreadable`).
 */
async function headMissing(git: BatchGit, repo: string, head: string, fetch?: RepairFetch): Promise<{ why: string; unreadable: boolean } | null> {
  if (!await git.hasCommit(head)) {
    try {
      if (!await git.fetchCommit(ownerOf(repo), repo, head)) return { why: `its head ${short(head)} is not on GitHub any more`, unreadable: false };
    } catch (e) {
      return { why: `its head ${short(head)} could not be fetched: ${firstLine(e)}`, unreadable: false };
    }
  }
  if (await git.hasTree(head)) return null;
  const r = await repairHead(git, repo, head, fetch);
  return typeof r === "string" ? null : { why: r.why, unreadable: true };
}

/**
 * Repairs the clone for `head` (src/build/clone-repair.ts): `restored` when it copied missing objects in and none are left, `whole`
 * when the head lacked nothing, else why the head stays unreadable.
 */
async function repairHead(git: BatchGit, repo: string, head: string, fetch?: RepairFetch): Promise<"restored" | "whole" | { why: string }> {
  try {
    const r = await repairClone(git, repo, head, { history: true, ...(fetch ? { fetch } : {}) });
    if (r.missing.length) return { why: `${unreadableText(head)}: ${cloneIncompleteText(repo, head, r.missing)}` };
    return r.restored ? "restored" : "whole";
  } catch (e) {
    return { why: `${unreadableText(head)}, and fetching it again failed: ${firstLine(e)}` };
  }
}

/** git's words for an object it cannot read (a missing or broken object, GIT_READ_ERROR) or a merge that could not read one, as BatchGit's errors carry them. */
const readError = (text: string): boolean => GIT_READ_ERROR.test(text) || /collecting merge info failed|failure to merge/i.test(text);
const unreadableText = (head: string): string => `its head ${short(head)} could not be read`;
const errorText = (e: unknown): string => String((e as Error)?.message ?? e);
const firstLine = (e: unknown): string => errorText(e).split("\n")[0]!;
const short = (sha: string): string => sha.slice(0, 8);
