// Conflicts inside a car: a PR that does not merge onto the tip of the clean layers asks the core for a conflict resolution onto that
// tip (`needs-resolution {base}`), and the resolved PR joins the last car of a later build, after its clean PRs (build.ts). PRs whose
// changes conflict with each other are asked one at a time (resolutionAsks).
import type { Db } from "../../db/index.ts";
import { carFixesOf, resolutionsAt, type CarFix } from "../../data/landing/index.ts";
import { liveOwnSideResolutions } from "../../data/task/index.ts";
import type { BatchGit } from "../batch-git.ts";
import type { MergeEvent } from "./events.ts";
import type { BuildPr, LaterPr } from "./build.ts";
import type { BuiltCar, CarFixLookup, CarMember, QueueWait, ResolutionLookup } from "./types.ts";

/**
 * AutoCraft's stored resolutions of the repo (resolutions, keyed by number, head and base), as the car builder reads them: the
 * newest made onto `base` itself, else the newest made onto an ancestor of `base` (a car built on more PRs than when it was
 * resolved merges the same resolution on top of them). A resolution commit the cache lost is fetched from AutoCraft's branch that
 * holds it; one that is gone from there, or could not be fetched, is passed over.
 */
export function resolutionLookup(db: Db, repo: string, git: BatchGit): ResolutionLookup {
  return async (number, head, base) => {
    const all = await resolutionsAt(db, { repo, number }, head);
    const onto = all.filter((r) => r.base === base);
    for (const r of all) if (r.base !== base && (await git.git(["merge-base", "--is-ancestor", r.base, base])).code === 0) onto.push(r);
    for (const r of onto) if (await git.keptCommit(r.commit, r.remote, r.branch) === "kept") return r.commit;
    return null;
  };
}

/**
 * The repo's car CI fixes (car_fixes, keyed by number, head and base), as the car builder reads them for every PR it merges: the
 * newest made onto `base` itself, else the newest made onto an ancestor of `base` (the PRs ahead of it in the car are the ones the
 * fix was made with, and maybe more). The repo's fixes are read once per lookup; a fix commit the cache lost is fetched from
 * AutoCraft's branch that holds it, and one that is gone from there is passed over.
 */
export function carFixLookup(db: Db, repo: string, git: BatchGit): CarFixLookup {
  let all: Promise<CarFix[]> | null = null;
  return async (number, head, base) => {
    const mine = (await (all ??= carFixesOf(db, repo))).filter((f) => f.number === number && f.head === head);
    if (!mine.length) return null;
    const onto = mine.filter((f) => f.base === base);
    for (const f of mine) if (f.base !== base && (await git.git(["merge-base", "--is-ancestor", f.base, base])).code === 0) onto.push(f);
    for (const f of onto) if (await git.keptCommit(f.commit, f.remote ?? undefined, f.branch ?? undefined) === "kept") return { id: f.id, commit: f.commit };
    return null;
  };
}

/** A PR's own changes as seen from a car base: the newest commit of that base in its head (`from`) and the paths changed since. */
type Own = { from: string; paths: ReadonlySet<string> };

/** Bound of each module-level cache below; the oldest entries go first. */
const CACHE_MAX = 4096;
const remember = <V>(m: Map<string, V>, k: string, v: V): V => {
  m.set(k, v);
  if (m.size > CACHE_MAX) m.delete(m.keys().next().value!);
  return v;
};
/** Own changes by repo, base and head; commits do not change, so an entry stays right. */
const owns = new Map<string, Own>();
/** Whether two heads that start from the same base commit conflict, by repo and the pair of heads. */
const pairs = new Map<string, boolean>();

/**
 * The PR's own changes seen from `base`: the paths it changed since the newest commit of `base` in its head. A PR already in `base`
 * changes nothing; null when git cannot tell (a head gone from the cache, no common commit).
 */
async function ownChanges(repo: string, git: BatchGit, base: string, head: string): Promise<Own | null> {
  const k = `${repo}:${base}:${head}`;
  const had = owns.get(k);
  if (had) return had;
  const mb = await git.git(["merge-base", base, head]);
  if (mb.code !== 0) return null;
  const from = mb.stdout.trim();
  const diff = await git.git(["diff-tree", "-r", "-z", "--name-only", "--no-renames", from, head]);
  if (diff.code !== 0) return null;
  return remember(owns, k, { from, paths: new Set(diff.stdout.split("\0").filter(Boolean)) });
}

/**
 * Whether `p`'s own changes conflict with `u`'s, both seen from `u`'s base. Default-branch commits between the two PRs' starting
 * points are no one's changes: only PRs that change a path in common can conflict. Two that start from the same commit are merged
 * to tell (`git merge-tree` takes their own changes then); two that start from different commits conflict on any path in common.
 */
async function conflicts(repo: string, git: BatchGit, u: { head: string; base: string }, p: { head: string }): Promise<boolean> {
  const [mu, mp] = [await ownChanges(repo, git, u.base, u.head), await ownChanges(repo, git, u.base, p.head)];
  // What git cannot tell holds nothing back: the PR is asked for its resolution.
  if (!mu || !mp || ![...mp.paths].some((x) => mu.paths.has(x))) return false;
  if (mu.from !== mp.from) return true;
  const k = u.head < p.head ? `${repo}:${u.head}:${p.head}` : `${repo}:${p.head}:${u.head}`;
  const had = pairs.get(k);
  if (had !== undefined) return had;
  let c: boolean;
  try { c = !await git.mergeTree(u.head, p.head); } catch { c = true; }
  return remember(pairs, k, c);
}

/** PRs whose resolution waits for another's (resolutionAsks), by `repo#number`: the head it waits at and the PR it waits for. */
const behindOf = new Map<string, { head: string; behind: number }>();

/**
 * The `needs-resolution` asks of one train step, over each of its builds in order (`of`). A PR the build left out for want of a
 * resolution is asked for one, unless its own changes conflict with those of a PR whose resolution comes first: one merged with its
 * resolution in a car of this step, one asked for earlier in this step, or one being made now (`resolving`, read once and only when
 * a build leaves a PR out) for a PR ranked ahead of it in `queue` or a task started before it entered the queue. Such a PR waits in
 * the queue (`waits`, and resolutionWaitsOf for its place), and its turn comes once that resolution has landed in a car or its task
 * ended. Two PRs whose own changes conflict cannot both land on the commit a resolution is made onto, so the second resolution would
 * be made again on top of the first: asking them one at a time costs one resolution per PR, not one per PR and landing ahead of it.
 * A PR already in the base a PR is asked onto changes nothing there, so it holds nothing back.
 */
export function resolutionAsks(repo: string, git: BatchGit, resolving: () => Promise<readonly LiveResolution[]>, queue: readonly QueuedPr[]) {
  let live: readonly LiveResolution[] | null = null;
  const mine: BuildPr[] = [];
  const rank = new Map(queue.map((w, i) => [w.item.number, { i, at: Date.parse(w.queuedAt) }]));
  /** Whether the resolution being made for `c` comes before one for `u`: `c` ranks ahead of `u`, or its task started before `u` queued. */
  const before = (c: LiveResolution, u: { number: number }): boolean => {
    const ru = rank.get(u.number);
    if (!ru) return false;
    const rc = rank.get(c.number);
    return (rc !== undefined && rc.i < ru.i) || Date.parse(c.at) < ru.at;
  };
  return {
    async of(built: { merged: readonly { number: number; head: string; resolved: boolean }[]; unresolved: BuiltCar["unresolved"] }): Promise<{ asks: NeedsResolution[]; waits: LaterPr[] }> {
      mine.push(...built.merged.filter((m) => m.resolved).map((m) => ({ number: m.number, head: m.head })));
      const asks: NeedsResolution[] = [];
      const waits: LaterPr[] = [];
      if (!built.unresolved.length) return { asks, waits };
      live ??= await resolving();
      for (const u of built.unresolved) {
        let first: BuildPr | null = null;
        for (const c of [...live.filter((c) => before(c, u)), ...mine]) if (c.number !== u.number && await conflicts(repo, git, u, c)) { first = c; break; }
        if (first) {
          waits.push({ number: u.number, head: u.head, why: `its changes conflict with #${first.number}'s, whose conflict resolution comes first` });
          remember(behindOf, `${repo}#${u.number}`, { head: u.head, behind: first.number });
          continue;
        }
        behindOf.delete(`${repo}#${u.number}`);
        asks.push({ kind: "needs-resolution", item: { repo, number: u.number }, head: u.head, base: u.base });
        mine.push({ number: u.number, head: u.head });
      }
      return { asks, waits };
    },
  };
}

/**
 * The queue places of the PRs in `queue` whose resolution waits for another's (resolutionAsks), while it still does: that PR's
 * conflict task is queued or running, or it is in a car with its resolution. Reads the live resolutions only when such a PR waits.
 */
export async function resolutionWaitsOf(db: Db, repo: string, queue: readonly { item: { number: number }; head: string }[], cars: readonly { members: readonly CarMember[] }[]): Promise<Map<number, QueueWait>> {
  const out = new Map<number, QueueWait>();
  const heads = new Map(queue.map((w) => [w.item.number, w.head]));
  const waiting: [number, number][] = [];
  for (const [k, b] of behindOf) {
    if (!k.startsWith(`${repo}#`)) continue;
    const n = Number(k.slice(repo.length + 1));
    if (heads.get(n) === b.head) waiting.push([n, b.behind]);
    else behindOf.delete(k);
  }
  if (!waiting.length) return out;
  const first = new Set([...(await liveOwnSideResolutions(db, repo)).map((r) => r.number), ...cars.flatMap((c) => c.members.filter((m) => m.resolved).map((m) => m.number))]);
  for (const [n, behind] of waiting) {
    if (first.has(behind)) out.set(n, { kind: "resolution", behind });
    else behindOf.delete(`${repo}#${n}`);
  }
  return out;
}

type NeedsResolution = Extract<MergeEvent, { kind: "needs-resolution" }>;
type LiveResolution = BuildPr & { /** When its conflict task was made. */ at: string };
type QueuedPr = { item: { number: number }; queuedAt: string };
