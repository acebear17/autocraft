import type { RefKey } from "../mirror/types.ts";
import type { Blocking, Doubt, ReviewDecision } from "./stored.ts";

export type { RefKey };

/** `repo#number@head`: the key of a loader result for one review row. */
export type HeadRef = string;
export type HeadKey = { repo: string; number: number; head: string };

/** One plan part of a review. */
export type ReviewFinding = { file: string; change: string; title?: string; major?: boolean; /** Absent: blocking. */ blocking?: Blocking };
/**
 * What the review recommends: one sentence, and what a yes runs (the fixes it makes, by number from 1; whether it then merges or closes;
 * `backlog`: it keeps the item open with no work planned, for a hold that waits for other items; `author`: the PR is incomplete or wrong
 * and its author finishes it, asked at once; with `scope`, the hold is a question of scope a maintainer answers first, and their yes asks
 * the author).
 */
export type ReviewRecommendation = { text: string; fix: number[]; merge: boolean; close: boolean; backlog?: true; author?: true; scope?: true };
export type ReviewWorkflow = {
  /** `checked`: the note passed the reply checks at parse; a note without it is never filed. */
  outside_purpose: { lines: number; note: string; checked?: true } | null; recommendation: ReviewRecommendation | null;
  /** Whether the author's commits since the approved head stay within the approval. */
  author_commits?: { in_scope: boolean; note: string } | null;
  /** A hold's blocking class; absent: blocking. */
  hold?: Blocking | null;
};
export type Verdict = "take" | "take-fix" | "hold" | "close";

/** An `opus_reviews` row with a verdict, JSON parsed once. */
export type ReviewRow = {
  repo: string; number: number; head: string; at: string; run_id: string | null; model: string | null;
  mode: "full" | "delta" | "carried"; base_head: string | null; base_ref: string | null;
  verdict: Verdict; sure: boolean; reason: string;
  fixes: ReviewFinding[]; risks: string[]; conflicts: { id: number; reason: string }[];
  blocked_by: RefKey[]; seen_at: string | null; disc_hash: string | null;
  public_summary: string | null;
  workflow: ReviewWorkflow | null;
  /** The one question the review leaves to a person; null: none (and `sure`). */
  decision: ReviewDecision | null;
  /** What it could not settle about the code: risks, filed as follow-ups on a PR approved for merge. */
  doubts: Doubt[];
};
