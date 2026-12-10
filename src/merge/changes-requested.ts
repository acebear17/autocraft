// A formal "changes requested" review by someone with write access holds the PR: no fix-up, CI fix or merge while it stands
// (src/item/next.ts), and every landing reads it live first (src/merge/train/land.ts). Conflict merges go on. GitHub's rule: a
// reviewer's CHANGES_REQUESTED stands, across pushes, until that reviewer approves or the review is dismissed. Comments and
// COMMENTED reviews neither block nor clear it, and neither does GitHub's `reviewDecision` alone: with no writer's review that
// names who asked, nobody could clear it from AutoCraft. A reviewer's own later instruction on the item that starts or approves
// work (instructionsOf) overrules their review; another writer's still holds.
//
// One source, one decision. GitHub's `latestOpinionatedReviews(writersOnly: true)` is each writer's current opinion, decided on
// write access (an association is relative to the viewer). The mirror's sync stores it per PR and the landing's live read stores
// it again (review_gates; the fresher read wins); `heldBy` decides on it for the planner and for the landing alike.
import type { Querier } from "../mirror.ts";
import { ownerOf } from "../owners.ts";
import { isRateLimited } from "../github/unsent.ts";
import { markGateFailures, saveGates } from "../data/mirror/index.ts";
import type { Db } from "../db/index.ts";
import { AUTO_RULE, type ItemRow, type StandingReview } from "../item/contract.ts";
import type { Command } from "../commands/contract.ts";
import { FORMAL_REVIEWS, gateRow, writerReviews, type FormalNode, type WriterReview } from "./writer-reviews.ts";

export { FORMAL_REVIEWS, formalReviews, REVIEW_READ_FAILURES, writerReviews, type WriterReview } from "./writer-reviews.ts";

/** Each person's latest instruction on the item that starts or approves work, by lower-case login. */
export type Instructions = ReadonlyMap<string, string>;

const lower = (s: string): string => s.toLowerCase();
const ms = (iso: string | null | undefined): number => (iso ? Date.parse(iso) : NaN);

/** The command words that start or approve work; `do` only as a change (`ask` is a question). */
function startsWork(c: Command): boolean {
  switch (c.word) {
    case "yes": case "review": case "merge": case "implement": case "plan": case "fix": case "answer": return true;
    case "do": return c.form === "push";
    default: return false;
  }
}

/** A command or answer event (item_events data) as an instruction that starts or approves work, or not. */
export function instructs(kind: string, data: Record<string, unknown> | null): boolean {
  if (!data) return false;
  if (kind === "answer" && data.yes === true) return true;
  const commands = Array.isArray(data.commands) ? (data.commands as Command[]) : [];
  return (kind === "command" || kind === "answer") && commands.some((c) => !!c && typeof c === "object" && startsWork(c));
}

/** A person's latest instructions on the item: those events (`events`, by lower-case login), and the approval and start the row keeps. */
export function instructionsOf(events: Instructions | undefined, row: Pick<ItemRow, "approved" | "started">): Map<string, string> {
  const out = new Map(events ?? []);
  for (const by of [row.approved, row.started]) {
    if (!by || by.login === AUTO_RULE) continue;
    const was = out.get(lower(by.login));
    if (was === undefined || ms(by.at) > ms(was)) out.set(lower(by.login), by.at);
  }
  return out;
}

/**
 * The writers whose changes-requested review holds the PR, sorted; empty when none does. A reviewer whose own instruction came
 * after their review is left out. The planner and the landing both decide with this.
 */
export function heldBy(reviews: readonly WriterReview[], instructed: Instructions): string[] {
  const out = new Set<string>();
  for (const r of reviews) {
    if (r.state !== "CHANGES_REQUESTED") continue;
    const i = instructed.get(lower(r.login));
    if (i !== undefined && ms(i) > ms(r.at)) continue;
    out.add(r.login);
  }
  return [...out].sort();
}

/**
 * The changes-requested reviews that hold the PR (heldBy's rule) with their node ids, by reviewer; a review of a stored reading
 * with no id or no submission time is left out, so the takeover (src/task/takeover.ts) waits for a reading that has them.
 */
export function standingReviews(reviews: readonly WriterReview[], instructed: Instructions): StandingReview[] {
  const by = new Set(heldBy(reviews, instructed));
  return reviews.flatMap((r) => (r.state === "CHANGES_REQUESTED" && by.has(r.login) && r.id && r.at ? [{ id: r.id, login: r.login, at: r.at }] : []))
    .sort((a, b) => (a.login < b.login ? -1 : a.login > b.login ? 1 : 0));
}

/**
 * The review takeover's clock: the latest of the standing reviews and the author's last activity (a push, a comment, a review or
 * a reply on a review thread), from which review_takeover_hours count. Null with no standing review.
 */
export function takeoverClock(reviews: readonly StandingReview[], authorActiveAt: string | null): string | null {
  if (!reviews.length) return null;
  const at = Math.max(...reviews.map((r) => Date.parse(r.at)), authorActiveAt ? Date.parse(authorActiveAt) : -Infinity);
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
}

/** Why the review of `by` holds the PR. */
export const heldReason = (by: readonly string[]): string => `changes requested by a maintainer (${by.join(", ")})`;


const SMALL_QUERY = `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { ${FORMAL_REVIEWS} } } }`;

/** A small live read of one PR's writer reviews; undefined when it fails. With `limits`, an error that reads as a rate limit is thrown instead. */
async function readReviews(q: Querier, repo: string, number: number, log: (line: string) => void, limits = false): Promise<WriterReview[] | undefined> {
  try {
    const res = await q.query(SMALL_QUERY, { owner: ownerOf(repo), name: repo, number });
    const pr = res?.repository?.pullRequest;
    if (!pr) throw new Error("no such PR");
    return writerReviews((pr.latestOpinionatedReviews?.nodes ?? []) as FormalNode[]);
  } catch (e) {
    if (limits && isRateLimited(e)) throw e;
    log(`  ${repo}#${number}: could not read its reviews (${String((e as Error).message ?? e).replace(/\s+/g, " ").slice(0, 200)})`);
    return undefined;
  }
}

/**
 * A live read of the PR's writer reviews, stored for the planner: a success resets the failure count and returns the reviews, a
 * failure adds one and returns the failed reads in a row so far. A read GitHub's rate limit held back is no failed read: its error
 * is thrown and nothing is counted.
 */
export async function readGate(db: Db, q: Querier, repo: string, number: number, log: (line: string) => void, at: string): Promise<{ reviews: WriterReview[] } | { failures: number }> {
  const reviews = await readReviews(q, repo, number, log, true);
  if (!reviews) return { failures: await markGateFailures(db, repo, number, at) };
  await saveGates(db, [gateRow(repo, number, reviews, at)]);
  return { reviews };
}

let reviewIdsClient: Querier | undefined;

/**
 * A live read of a PR's writer reviews for a stored reading that lacks a holding review's id or submission time (item facts, after
 * the step that found it): a success is stored like any reading, so the takeover's time follows from it; a failure counts no failed
 * read, since nothing waits on this one. The client does not wait out a rate limit inside the reducer's late reads.
 */
export async function readReviewIds(db: Db, repo: string, number: number): Promise<void> {
  // Loaded here: the mirror module sits above the item core, which calls this.
  const { Client } = await import("../mirror.ts");
  const reviews = await readReviews(reviewIdsClient ??= new Client(1000, undefined, { waits: false }), repo, number, (line) => console.warn(line));
  if (reviews) await saveGates(db, [gateRow(repo, number, reviews, new Date().toISOString())]);
}

/**
 * Just before a merge lands: a live read of the PR's writer reviews (readGate). `blocked`: why a writer's review holds the PR
 * (heldBy with `instructed`); the caller must not land it. `failures`: on a failed read, the failed reads in a row so far; the
 * caller skips the PR instead of merging blind.
 */
export async function liveGateChecked(db: Db, q: Querier, repo: string, number: number, log: (line: string) => void, o: { instructed?: Instructions; at?: string } = {}): Promise<{ blocked: string | null } | { failures: number }> {
  const r = await readGate(db, q, repo, number, log, o.at ?? new Date().toISOString());
  if ("failures" in r) return r;
  const by = heldBy(r.reviews, o.instructed ?? new Map());
  return { blocked: by.length ? heldReason(by) : null };
}

/**
 * A standing review as a review takeover reads it live (src/task/takeover.ts): its state now, its body, the commit it was made at,
 * and the reviewer's own review threads that are still unresolved, each with where it sits and its latest comments.
 */
export type ReviewText = {
  id: string; login: string; state: string; body: string; commit: string | null; at: string | null;
  threads: { path: string; line: number | null; outdated: boolean; comments: { author: string; body: string }[] }[];
};

/** The reviews by node id, and the PR's review threads (the first comment's review tells whose thread it is). */
export const REVIEW_TEXTS_QUERY = `query($owner: String!, $name: String!, $number: Int!, $ids: [ID!]!) {
  nodes(ids: $ids) { ... on PullRequestReview { id state body submittedAt author { login } commit { oid } } }
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    reviewThreads(first: 100) { nodes { isResolved isOutdated path line comments(last: 20) { nodes { author { login } body pullRequestReview { id } } } } }
  } }
}`;

type ReviewTextsJson = {
  nodes?: ({ id?: string; state?: string; body?: string | null; submittedAt?: string | null; author?: { login?: string } | null; commit?: { oid?: string } | null } | null)[];
  repository?: { pullRequest?: { reviewThreads?: { nodes?: ({ isResolved?: boolean; isOutdated?: boolean; path?: string; line?: number | null; comments?: { nodes?: ({ author?: { login?: string } | null; body?: string | null; pullRequestReview?: { id?: string } | null } | null)[] } } | null)[] } } | null } | null;
};

/**
 * Reads the reviews `ids` of a PR live, with the reviewer's unresolved review threads: those the reviewer wrote in, in this review
 * or another. A review GitHub no longer returns is left out. Throws what the querier throws.
 */
export async function readReviewTexts(q: Querier, repo: string, number: number, ids: readonly string[]): Promise<ReviewText[]> {
  if (!ids.length) return [];
  const res = (await q.query(REVIEW_TEXTS_QUERY, { owner: ownerOf(repo), name: repo, number, ids: [...ids] })) as ReviewTextsJson | null;
  const threads = res?.repository?.pullRequest?.reviewThreads?.nodes ?? [];
  return (res?.nodes ?? []).flatMap((n): ReviewText[] => {
    if (!n?.id || !n.author?.login || !n.state) return [];
    const login = n.author.login.toLowerCase();
    const mine = threads.filter((t) => t && !t.isResolved && (t.comments?.nodes ?? []).some((c) => c?.pullRequestReview?.id === n.id || c?.author?.login?.toLowerCase() === login));
    return [{
      id: n.id, login: n.author.login, state: n.state, body: n.body ?? "", commit: n.commit?.oid ?? null, at: n.submittedAt ?? null,
      threads: mine.map((t) => ({
        path: t!.path ?? "", line: t!.line ?? null, outdated: t!.isOutdated === true,
        comments: (t!.comments?.nodes ?? []).flatMap((c) => (c?.author?.login ? [{ author: c.author.login, body: c.body ?? "" }] : [])),
      })),
    }];
  });
}
