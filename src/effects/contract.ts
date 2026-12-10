// Core v2 contract: effects (design 3.6). Writes that are not pushes go to an outbox in the reducer's transaction; a worker
// sends them through src/github/write.ts, idempotently. A failed effect is retried by the infra rule and never changes the
// item's state. The two exceptions of design 3.6, a refused merge and a missing token, come from the merge mechanics as
// MergeEvents (src/merge/adapter.ts), never from an effect's outcome.
import type { ItemKey, ReplyFollow, ReplyLine } from "../item/contract.ts";
import { INFRA_BACKOFF_MS, type DescriptionEdit, type FindingClass, type Severity } from "../task/contract.ts";

export const EFFECT_KINDS = [
  "comment", "comment-edit", "status-comment", "merge-check", "reply", "approve-runs", "rerun-failed", "restart-ci", "build-check", "close", "delete-branch",
  "open-issue", "open-red-main-pr", "close-red-main-pr", "carry-pr", "ask-author", "notify", "request-merge", "assignment",
  "dismiss-review", "pr-description", "leave-merge",
] as const;
export type EffectKind = (typeof EFFECT_KINDS)[number];

/**
 * One write. `as` is the login it runs as (a close, a merge-related write made as the person), null for the app. A write
 * made as the approver takes `runsAs(row)` (src/item/contract.ts): null for an item the automatic merge rule approved.
 * `key` makes it the same write: a second effect with the key is not added (effects.effect_key).
 */
export type Effect = { item: ItemKey; as: string | null; key: string | null } & (
  /**
   * `note`: a task reply's kind and model, which the writer passes to src/github/write.ts as the model note line. `own`: a review that
   * ran on its author's own restricted Task Runner (src/remote/restricted.ts), posted as that author (`as`) with their GitHub App user
   * authorization and never as AutoCraft; without one nothing is posted and the poster is told how to authorize where they asked
   * (`replyRef`, a Discord reply; null: nowhere).
   */
  | { kind: "comment"; body: string; note?: { kind: string; model: string | null }; own?: { replyRef: string | null }; more?: string[] }
  | { kind: "comment-edit"; commentId: string; body: string }
  /**
   * The one status comment per started item, edited when the state line changes. Set by the queue pass (absent on rows queued
   * before they were added): `person`, a person started or approved the item; `final`, it is merged or closed; `issue`, it is an issue.
   */
  | { kind: "status-comment"; line: string; body: string; final?: boolean; person?: boolean; issue?: boolean }
  /**
   * The item's "AutoCraft merge" check run (src/merge/check.ts): in progress while it is queued, neutral once it left. Its writer
   * sends the payload as queued, or skips it when the posted check shows it is stale. Set by the queue pass (absent on rows
   * queued before they were added): `final`, the check is complete and stays so while the item and the repo's check are as they are
   * (the queue pass writes again once the item is queued again or the repo's check is turned back on); `person`, a person started or
   * approved the item; `seen`, the `updatedAt` of the posted check the pass saw (null: none), by which a check written since is told.
   */
  | { kind: "merge-check"; head: string; status: "in_progress" | "success" | "neutral"; text: string; final?: boolean; person?: boolean; seen?: string | null }
  /**
   * A reply on the surface that asked (a Discord interaction, an agent call), besides the item's conversation. A message's reply
   * (ReplyEvent) also carries every item's line and what a follow records: on Discord its thread follows the items that ran.
   */
  | { kind: "reply"; via: "github" | "discord" | "agent" | "dashboard"; ref: string | null; body: string; items?: ReplyLine[]; follow?: ReplyFollow }
  | { kind: "approve-runs"; head: string }
  | { kind: "rerun-failed"; head: string; runIds: string[]; /** The CI fix task that found the failure not the PR's, or whose undiagnosed end a person answered, whose rerun this is (next.ts check 18). */ afterTask?: number }
  /**
   * CI at the head never reported a check within its bound (design 5.1): cancels the head's workflow runs still queued or in
   * progress and reruns each once. Its result (`RestartResult`) tells next() whether the head had any run at all.
   */
  | { kind: "restart-ci"; head: string }
  /**
   * The repo has no CI (design Q5): queues AutoCraft's build and test of the head on a build pod (src/task/build-check.ts
   * `queueBuildCheck`), whose result the facts read in place of GitHub's checks. Not a GitHub write.
   */
  | { kind: "build-check"; head: string }
  | { kind: "close"; reason: "completed" | "not-planned" | "duplicate"; duplicateOf?: ItemKey; comment?: string }
  /** One of AutoCraft's own branches; `remote`: its repository (owner/name), else the PR's head repository. */
  | { kind: "delete-branch"; branch: string; remote?: string }
  /**
   * A follow-up issue for a non-blocking finding, or a blocking finding found after the merge. `regression`: the follow-up of a
   * classed blocking post-merge finding (any class; the name stays for stored rows), implemented at once once filed
   * (src/effects/followups.ts onPostMergeFinding); `class`: that finding's class. `repo`: the tracked repo it is filed in when
   * that is not the item's (a placement finding's upstream). `file` and `line`: where the finding points (the body's Location),
   * by which a follow-up of the same place is told apart and an open issue of the same file is compared; `severity`: how much it
   * matters (none: medium; a blocking finding counts as high), which orders the filings under the daily cap.
   */
  | { kind: "open-issue"; title: string; body: string; part?: number; regression?: boolean; class?: FindingClass; repo?: string; file?: string; line?: number; severity?: Severity; blocking?: boolean }
  | { kind: "open-red-main-pr"; branch: string; base: string; title: string; body: string }
  | { kind: "close-red-main-pr"; branch: string }
  /**
   * Carries a fork's PR (ItemRow.carry, src/item/carry.ts): pushes its `head` to AutoCraft's `branch`, opens a pull request from
   * it that credits the author, moves the item's work there and closes this one with a comment linking it. `at`: the carry's
   * start (Carry.at), which tells one carry of the head from a later one.
   */
  | { kind: "carry-pr"; head: string; at: string; branch: string }
  | { kind: "ask-author"; author: string; body: string; more?: string[] }
  /** A notice to a person (an overdue wait's holder, at most daily). */
  | { kind: "notify"; login: string; text: string }
  /**
   * Runs a pass of the repo's merge queue now (src/merge/adapter.ts). The queue itself is the rows `queueOf` reads
   * (`ItemRow.mergeQueued`); this effect only wakes the pass, and its outcome never reports a refusal.
   */
  | { kind: "request-merge"; head: string }
  /**
   * The item left the repo's merge queue, where it was queued at `head` (held, released, closed, or any other end of its `merge`).
   * Like `request-merge` it only wakes the repo's pass, which rebuilds a car holding it without it (src/merge/train/pass.ts
   * leftQueue). A kind of its own: queue entries count `request-merge` rows, and no `request-merge` is sent while a question is open.
   */
  | { kind: "leave-merge"; head: string }
  /**
   * The pipeline's account assigned while AutoCraft works the item, unassigned once it stops for a person, so someone else
   * may pick it up (src/effects/assignment.ts). The writer acts only while the item is still that way.
   */
  | { kind: "assignment"; assign: boolean }
  /**
   * Dismisses a writer's changes-requested review after a review takeover proved every change it asked for (src/task/takeover.ts):
   * `reviewId` is its node id, `head` the head the proof read, `body` the dismissal message. The writer reads the reviews live first
   * and skips a review that no longer requests changes; the write refuses at any other head (src/github/write.ts ghDismissReview).
   */
  | { kind: "dismiss-review"; reviewId: string; reviewer: string; head: string; body: string }
  /**
   * The change to the title or description of one of AutoCraft's own PRs that a fix gave for its description-only `parts`
   * (TaskResult.description): `edits` replace text of the body. The writer reads the PR live first and edits only a PR whose
   * author is AutoCraft's; an edit already made counts as made (src/github/write.ts ghEditOwnPr).
   */
  | { kind: "pr-description"; parts: number[]; title?: string; edits: DescriptionEdit[] }
);

export type EffectState = "pending" | "done" | "failed";

/**
 * What a `restart-ci` send did: the workflow runs it found at the head, those it cancelled and those it reran; `ciRun`: the
 * AutoCraft CI run it ran again (counted in `runs`); `ours`: the repo's CI is run by AutoCraft, so a later restart can rerun its
 * run even where this one reran nothing.
 */
export type RestartResult = { runs: number; cancelled: number[]; rerun: number[]; ciRun?: number; ours?: true };

/** One outbox row. */
export type EffectRow = {
  id: number;
  effect: Effect;
  state: EffectState;
  tries: number;
  nextAt: string;
  createdAt: string;
  doneAt: string | null;
  error: string | null;
  result: unknown;
};

/** How one send ended: done with what the write returned, or failed, and whether a retry can help. */
export type EffectOutcome =
  | { ok: true; result: unknown }
  | { ok: false; error: string; retry: boolean };

/** Effect retries follow the infra rule's series (design 3.6); the failure after the last is final: the row is failed and health lists it. */
export const EFFECT_BACKOFF_MS: readonly number[] = INFRA_BACKOFF_MS;

/** When a write GitHub's rate limit refused is tried again (src/effects/paced.ts): GitHub's answer names no reset time. */
export const RATE_LIMIT_RETRY_MS = 60_000;
