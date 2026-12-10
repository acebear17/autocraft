// Which queued PRs are risky, so they ride in a car of their own on top of the train (order.ts): a failure of a risky PR then fails
// only its own car, and no clean PR is rebuilt for it. A PR is risky when any of these holds:
// - `failed-in-car`: its head already failed in a car (its newest ejection the train did not find wrong); a PR at a new head stays
//   risky until one car holding it at a head other than the ejected one runs green;
// - `ci-red`: its own CI is red at the queued head with a failure the default branch's current head does not have, or one that
//   cannot be compared (either failing set unread, a stored read that names no failure or lacks a check that is red now, or a
//   failure known only by its check's name); a PR whose red CI carries only the default branch's own failures rides with the others;
// - `ci-stale`: the default branch changed files the PR touches after its CI's base (the PR's merge-base with the default branch);
//   a git read, done by the pass (`staleRisk`), not by the views;
// - `fork`: a fork branch AutoCraft cannot update (maintainer edits off, or a landing refusal recorded at the head);
// - `review`: the newest code review at the head left files unread (a large change), or the newest stored review at the head named
//   doubts it could not settle.
// Nothing else changes: a risky car lands like any car when green, and fails like any car of one when red (failure.ts: an untraced
// failure or a known flake is rerun first, a second failure ejects the PR).
import { loadQueueRiskRows, type CarHistory, type TrainMarks } from "../../data/merge/index.ts";
import { loadLanding } from "../../data/landing/index.ts";
import { loadLatestReviews } from "../../data/review/index.ts";
import { loadLatestMainHeads } from "../../data/mirror/index.ts";
import { latestReviewsAt } from "../../data/task/index.ts";
import type { Db } from "../../db/index.ts";
import { isFork } from "../../github/pushable.ts";
import { checksOfAll } from "../../github/pr-checks.ts";
import { headFailingAtAll, mainFailingAt, newAgainst } from "../../mainci/no-new.ts";
import { optionalMatcher } from "../../core/optional-checks.ts";
import { optionalChecks } from "../../optional-checks.ts";
import { ownerOf } from "../../owners.ts";
import type { BatchGit } from "../batch-git.ts";
import { ridesAlone } from "./order.ts";
import { runsGreen } from "./status.ts";
import type { AloneWhy, Waiting } from "./types.ts";

const short = (sha: string): string => sha.slice(0, 7);
const refOf = (repo: string, n: number): string => `${repo}#${n}`;

/**
 * Whether the PR at `head` is risky for a failure in a car, from its car history (data/merge loadQueueRiskRows): its newest ejection
 * is at `head`, or no car holding it at another head ran green since. Null: not so. Pure.
 */
export function failedInCar(history: CarHistory | undefined, head: string): AloneWhy | null {
  const e = history?.ejection;
  if (!e) return null;
  if (e.head === head) return { kind: "failed-in-car", text: `its head ${short(head)} failed in car ${e.car}` };
  if (history!.cars.some((c) => c.head !== e.head && c.createdAt >= e.at && c.green)) return null;
  return { kind: "failed-in-car", text: `it failed in car ${e.car} at ${short(e.head)}, and no car has run green with a new head since` };
}

/**
 * The queue `entries` (rank order kept) with each PR's reasons to ride alone read from stored rows: car failures, its CI at the head,
 * its fork and the reviews at its head, and for red CI the stored failing sets of the PR heads and of the default branch's head. A
 * red-main PR gets none (it rides alone at the bottom anyway). 8 statements or so, a few more (batched) when some PR is red.
 */
export async function queueRisk(db: Db, repo: string, entries: readonly Waiting[]): Promise<Waiting[]> {
  const open = entries.filter((e) => e.redMain === null);
  if (!open.length) return [...entries];
  const numbers = open.map((e) => e.item.number);
  const heads = open.map((e) => ({ repo, number: e.item.number, head: e.head }));
  const [rows, checks, landing, tasks, reviews] = await Promise.all([
    loadQueueRiskRows(db, repo, numbers, runsGreen),
    checksOfAll(db, open.map((e) => e.item)),
    loadLanding(db, heads),
    latestReviewsAt(db, heads),
    loadLatestReviews(db, open.map((e) => e.item)),
  ]);
  const redAtHead = (e: Waiting): boolean => {
    const c = checks.get(refOf(repo, e.item.number));
    return !!c && c.head_oid === e.head && c.overall === "failure";
  };
  const newRed = await newRedFailures(db, repo, open.filter(redAtHead).map((e) => ({ head: e.head, failing: checks.get(refOf(repo, e.item.number))!.failing })));
  return entries.map((e) => {
    if (e.redMain !== null) return e;
    const ref = refOf(repo, e.item.number);
    const why: AloneWhy[] = [];
    const failed = failedInCar(rows.history.get(e.item.number), e.head);
    if (failed) why.push(failed);
    const c = checks.get(ref);
    if (redAtHead(e) && newRed(e.head)) why.push({ kind: "ci-red", text: `its CI is red at ${short(e.head)}` });
    const item = rows.heads.get(e.item.number);
    const refusal = landing.get(ref)?.refusal ?? null;
    // Maintainer edits as the item core reads them (facts.ts): the checks row when it is at this head, else the items row; unknown is off.
    const mayModify = c && c.head_oid === e.head ? !!c.maintainer_can_modify : !!item?.maintainerCanModify;
    if (isFork({ repo, head_repo: item?.headRepo ?? null }) && (!mayModify || refusal)) {
      why.push({ kind: "fork", text: refusal ? `its fork branch refused AutoCraft's update at ${short(e.head)}` : "its fork branch does not allow AutoCraft's updates" });
    }
    const task = tasks.get(ref);
    const review = reviews.get(ref);
    if (task?.result?.uncovered?.length) why.push({ kind: "review", text: `its review left ${task.result.uncovered.length} changed file${task.result.uncovered.length === 1 ? "" : "s"} unread (a large change)` });
    else if (review && review.head === e.head && review.doubts.length) why.push({ kind: "review", text: `its review left ${review.doubts.length} doubt${review.doubts.length === 1 ? "" : "s"} unsettled` });
    return why.length ? { ...e, alone: [...(e.alone ?? []).filter((w) => !why.some((x) => x.kind === w.kind)), ...why] } : e;
  });
}

/**
 * For PR heads whose CI is red, whether each one fails something new against the default branch's current head (data/mirror
 * loadLatestMainHeads): true when the head's stored failing set or the default branch's is unread, when the head's read does not
 * hold every check that is red now (one that failed after the read; the repo's optional checks apart) or names no failure (its red
 * is not explained by what was read), when a failure is known only by its check's name, or when a test or location fails that the
 * default branch does not fail (no-new.ts newAgainst). A default branch with no known head, or a green one, fails nothing, so
 * every red head counts. Stored rows only, no GitHub read; no heads, no statement. `failing`: the names of the checks stored red at
 * the head.
 */
async function newRedFailures(db: Db, repo: string, reds: readonly { head: string; failing: readonly string[] }[]): Promise<(head: string) => boolean> {
  if (!reds.length) return () => true;
  const [mains, prs, optional] = await Promise.all([loadLatestMainHeads(db, [repo]), headFailingAtAll(db, repo, reds.map((r) => r.head)), optionalChecks(db, repo)]);
  const main = mains.get(repo);
  const mainFailing = main ? await mainFailingAt(db, repo, main.head_sha) : [];
  const isOptional = optionalMatcher(optional);
  const redNow = new Map(reds.map((r) => [r.head, r.failing.filter((n) => !isOptional(n))]));
  return (head) => {
    const read = prs.get(head) ?? "unread";
    if (read === "unread" || !read.failing.length || mainFailing === "unread") return true;
    if ((redNow.get(head) ?? []).some((n) => !read.checks.includes(n))) return true;
    return newAgainst(read.failing, mainFailing).length > 0;
  };
}

/**
 * How long one pass reads the stale CI check before it goes on: each PR costs a few git commands on the shared clone, and a pass must
 * not wait on a read of every queued PR. The PRs left are read by the next passes.
 */
export const STALE_READ_MS = 60_000;
/** The shortest time a PR head fetch of the stale CI read is given, when the pass's share is nearly used up. */
const STALE_FETCH_MIN_MS = 5_000;

/** Bounds of a stale CI read: `timeUp`, true once the job's time is up; `budgetMs` (STALE_READ_MS) its share of the pass; `clock` in ms. */
export type StaleReadOptions = { timeUp?: () => Promise<boolean>; budgetMs?: number; clock?: () => number };

/**
 * The queue with `ci-stale` added to each PR whose files the default branch (at `mainHead`) changed after the PR's merge-base with it:
 * its CI ran without those changes. Reads the git cache, fetching the default branch and the PR heads it lacks.
 * `held` holds the answers by PR number (TrainMarks `stale`, stored with the train's marks, so they outlive the process and the
 * release): the PR head and default-branch head each was read at, and why the PR is stale, or null (not stale, or the read failed,
 * logged). It is changed in place: answers of PRs that left the queue or have a new head are dropped, and the answers read are set;
 * `changed` says whether to store it.
 * A stale answer stands for its PR head: the default branch only moves forward, so its change after the PR's base stays there. A null
 * answer is read again once the default branch moved. The PRs to read go in queue order, so the front of the queue, the next car's
 * candidates, is read first; reading stops once the job's time is up or the pass has read for `budgetMs` (at least one PR is read), and
 * a PR head fetch gets what is left of it. A PR left unread keeps its earlier answer, or none: the check only chooses which PRs ride
 * alone, and a car still lands only on green CI at its own commit. When the git setup fails, no new read is made, and the answers held
 * still apply. A red-main PR is skipped.
 */
export async function staleRisk(git: BatchGit, repo: string, branch: string, mainHead: string, queue: readonly Waiting[], held: TrainMarks["stale"], log: (line: string) => void, o: StaleReadOptions = {}): Promise<{ queue: Waiting[]; changed: boolean }> {
  const open = queue.filter((w) => w.redMain === null);
  const heads = new Map(open.map((w) => [String(w.item.number), w.head]));
  let changed = false;
  for (const [n, a] of Object.entries(held)) {
    if (heads.get(n) === a.head) continue;
    delete held[n];
    changed = true;
  }
  const todo = open.filter((w) => {
    const a = held[w.item.number];
    return !a || (a.text === null && a.main !== mainHead);
  });
  if (todo.length) {
    let ready = true;
    try {
      await git.init();
      if (!await git.hasCommit(mainHead)) await git.fetchMain(ownerOf(repo), repo, branch);
      if (!await git.hasCommit(mainHead)) throw new Error(`the default branch head ${short(mainHead)} is not in the cache`);
    } catch (e) {
      log(`merge ${repo}: the stale CI check is skipped in this pass: ${String((e as Error).message ?? e).replace(/\s+/g, " ").slice(0, 160)}`);
      ready = false;
    }
    if (ready) {
      const clock = o.clock ?? Date.now;
      const budget = o.budgetMs ?? STALE_READ_MS;
      const start = clock();
      let read = 0;
      for (const w of todo) {
        if (read > 0 && (clock() - start >= budget || (o.timeUp && await o.timeUp()))) break;
        read++;
        let text: string | null = null;
        try {
          text = await staleOf(git, repo, w.head, mainHead, Math.max(budget - (clock() - start), STALE_FETCH_MIN_MS));
        } catch (e) {
          // Held as no answer for this head and default-branch head: a read that cannot work is not retried (and logged) every pass.
          log(`  ${repo}#${w.item.number}: its stale CI check failed: ${String((e as Error).message ?? e).replace(/\s+/g, " ").slice(0, 160)}`);
        }
        held[w.item.number] = { head: w.head, main: mainHead, text };
        changed = true;
      }
      if (read < todo.length) {
        log(`merge ${repo}: the stale CI check read ${read} of ${todo.length} PRs in ${Math.round((clock() - start) / 1000)} s; the others keep their earlier answer until a later pass reads them`);
      }
    }
  }
  const out = queue.map((w) => {
    if (w.redMain !== null) return w;
    const text = held[w.item.number]?.text;
    if (!text) return w;
    return { ...w, alone: [...(w.alone ?? []).filter((x) => x.kind !== "ci-stale"), { kind: "ci-stale" as const, text }] };
  });
  return { queue: out, changed };
}

/** Why the PR's CI at `head` is stale against `mainHead`, or null when the default branch changed none of its files since its base. */
async function staleOf(git: BatchGit, repo: string, head: string, mainHead: string, fetchMs: number): Promise<string | null> {
  if (!await git.hasCommit(head) && !await git.fetchCommit(ownerOf(repo), repo, head, { timeoutMs: fetchMs })) throw new Error(`its head ${short(head)} could not be fetched`);
  const base = (await git.must(["merge-base", head, mainHead])).trim();
  if (!base || base === mainHead) return null;
  // NUL-separated, so git does not quote names with non-ASCII bytes, quotes or backslashes; the names are literal paths, not globs.
  const files = (await git.must(["diff", "--name-only", "-z", "--no-renames", base, head, "--"])).split("\0").filter(Boolean);
  if (!files.length) return null;
  const hit = (await git.must(["rev-list", "-1", `${base}..${mainHead}`, "--", ...files], { env: { GIT_LITERAL_PATHSPECS: "1" } })).trim();
  return hit ? `the default branch changed files it touches after its CI's base ${short(base)} (in ${short(hit)})` : null;
}

/** The reasons as one line, for cars and views: `its CI is red at abc1234; its fork branch …`. */
export function aloneText(reasons: readonly AloneWhy[]): string {
  return reasons.map((r) => r.text).join("; ").slice(0, 400);
}

/** Why a car of `merged` rides alone: its one member is risky in `queue` at the same head; null for any other car. */
export function aloneOf(queue: readonly Waiting[], merged: readonly { number: number; head: string }[]): string | null {
  if (merged.length !== 1) return null;
  const w = queue.find((x) => x.item.number === merged[0]!.number && x.head === merged[0]!.head);
  return w && ridesAlone(w) ? aloneText(w.alone!) : null;
}
