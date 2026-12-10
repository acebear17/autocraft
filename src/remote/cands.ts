// The queued calls in claim order, from the runners module's queue reading: follow-ups by age, then the rest in the model
// queue's order (sortQueue: class with gating and long-waiting small calls raised, weight tier, running calls of the repo, aged level,
// running calls of the step, age). Pure; computed once per queue reading.
import type { QueuedCall, QueueSnapshot } from "../data/runners/index.ts";
import { sortQueue } from "../agents/call.ts";
import { claimClass } from "./claim-class.ts";
import { scaled } from "./time-scale.ts";

/** A call a Task Runner released or failed is not offered to it again for this long (it could not run it). */
export const RELEASE_SKIP_MS = scaled(10 * 60_000);

/**
 * The give-back whose wait is running: the runner token it keeps the call from (`tokenId`; null on rows of before the token was
 * stored, which keep it from every runner of `login`), its user (lowercase) and until when; null when no wait is running.
 */
export type ReleaseSkip = { login: string; tokenId: number | null; until: number };
export function releaseSkip(r: Pick<QueuedCall, "releasedBy" | "releasedToken" | "releasedAt" | "releaseWaitMs">, nowMs: number): ReleaseSkip | null {
  if (r.releasedBy === null || r.releasedAt === null) return null;
  const until = r.releasedAt + (r.releaseWaitMs ?? RELEASE_SKIP_MS);
  return until >= nowMs ? { login: r.releasedBy, tokenId: r.releasedToken, until } : null;
}

/** Whether a give-back's wait keeps the call from runner `r`. */
export const skipsRunner = (s: Pick<ReleaseSkip, "login" | "tokenId"> | null | undefined, r: { login: string; tokenId: number }): boolean =>
  !!s && (s.tokenId !== null ? s.tokenId === r.tokenId : s.login === r.login.toLowerCase());

/** A queued call with the column-named fields the shared rules read. */
export type Cand = QueuedCall & { prompt_id: string; parent_id: number | null; sticky_login: string | null; seen_at: number };

export const candOf = (q: QueuedCall): Cand => ({ ...q, prompt_id: q.promptId, parent_id: q.parentId, sticky_login: q.stickyLogin, seen_at: q.seenAt });

export type Ordered = { followUps: Cand[]; ordered: Cand[]; all: Cand[] };
const orders = new WeakMap<QueueSnapshot, Ordered>();

/** The queue in claim order; the order (small-tier aging included) is taken when the reading is first ordered, so it is at most as old as the reading. */
export function orderedOf(queue: QueueSnapshot, nowMs: number): Ordered {
  let o = orders.get(queue);
  if (!o) {
    const cands = queue.calls.map(candOf);
    const followUps = cands.filter((r) => r.parent_id !== null).sort((a, b) => a.since - b.since || a.id - b.id);
    const ordered = sortQueue(cands.filter((r) => r.parent_id === null), queue.running, nowMs, (r) => claimClass(r, nowMs));
    orders.set(queue, (o = { followUps, ordered, all: [...followUps, ...ordered] }));
  }
  return o;
}
