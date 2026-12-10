import type { RefKey } from "../mirror/types.ts";
import type { HiddenRepos } from "../control/types.ts";
import type { TaskStep } from "../../../web/src/api/types.ts";
import type { Warm } from "../build/types.ts";

export type { RefKey };
/** `repo#number@head`. */
// `repo#number@head`; mirror/types.ts has no HeadRef.
export type HeadRef = string;

export const BATCH_STATES = ["checking", "open", "merged", "failed", "split", "superseded"] as const;
export type BatchState = (typeof BATCH_STATES)[number];
/** States of a batch that is still being worked on. */
export const ACTIVE_BATCH: BatchState[] = ["checking", "open"];

/**
 * Why a train rebuild superseded a car: the default branch moved outside the queue (`outside`), a PR left the train or the queue
 * (`left`), a PR was ejected from a red car (`ejected`), no check reported on the car (`silent`) or the car below it ended (`below`).
 */
export const REBUILD_REASONS = ["outside", "left", "ejected", "silent", "below"] as const;
export type RebuildReason = (typeof REBUILD_REASONS)[number];
/** Why a car was superseded without a rebuild: it did not land (`unlanded`) or the train's cut-over ended it (`cutover`). The Overview leaves these out of its rebuild count. */
export const CLOSE_REASONS = ["unlanded", "cutover"] as const;
export type CloseReason = (typeof CLOSE_REASONS)[number];
/** Summary of a batch whose PR a person closed. */
export const CLOSED_BY_PERSON = "the batch PR was closed by a person";
/** Summary of a batch that failed because a maintainer requested changes on its PR. */
export const BLOCKED_BY_REVIEW = "a maintainer requested changes on the batch PR";
/** Summary prefix of a batch whose branch could not be pushed or PR opened: its PRs go back to the queue. */
export const PUBLISH_FAILED = "could not open the batch PR";
export type BatchMember = { number: number; head_oid: string };
export type BatchRow = {
  id: number; repo: string; branch: string; state: BatchState; base_sha: string; commit_sha: string; parent_id: number | null;
  task_id: number | null; retries: number; pr_number: number | null; pr_url: string | null; summary: string | null; created_at: string; updated_at: string;
  /** `<owner>/<repo>` the branch was pushed to; null before the push. */
  fork: string | null;
  build_state?: "pending" | "passed" | "failed" | "skipped" | null;
  build_tries?: number;
  merge_sha?: string | null;
  ci_reruns?: number;
  ci_rerun_at?: string | null;
  /** When the first batch PR of its lineage opened: upstream CI started then. A rebuild carries its parent's. */
  opened_at?: string | null;
  /** 1: built by a top-up or a rebuild of one; a lineage is topped up at most once. */
  topped_up?: number;
  /** Merge train: the car this batch is built on (base_sha is its tip); null: built on the default branch. */
  below_id?: number | null;
  /** The default branch head under the train's bottom car; null: base_sha. */
  root_sha?: string | null;
  /** 1: a split half or a traced PR's test, built beside the train on the failed car's base; nothing is built on it. */
  side?: number;
};
export type BatchView = BatchRow & { members: BatchMember[] };
export type BatchPatch = Partial<Pick<BatchRow, "state" | "commit_sha" | "task_id" | "retries" | "pr_number" | "pr_url" | "summary" | "fork" | "merge_sha" | "build_state" | "build_tries" | "ci_reruns" | "ci_rerun_at" | "base_sha" | "opened_at">>;
export type NewBatch = {
  repo: string; baseSha: string; commitSha: string; parentId: number | null; taskId: number | null; members: BatchMember[]; at: string;
  build: "pending" | "skipped" | null; runId: string; prs: number[];
  /** The batch is a top-up, or a rebuild of one. */
  toppedUp?: boolean;
  /** When the first batch PR of its lineage opened (a rebuild carries its parent's). */
  openedAt?: string;
  /** Merge train: the car it is built on, the default branch head under the train (when not `baseSha`), and whether it is built beside the train. */
  belowId?: number | null;
  rootSha?: string | null;
  side?: boolean;
};
export type StageRow = { repo: string; number: number; stage: string; at: string; actor: string | null; note: string | null };
/** An audit row a caller hands a writer: `target` is `repo#number`, `repo:branch` or null. */
export type AuditRow = { at: string; actor: string; action: string; target: string | null; details?: unknown };

export type MergedInfo = { firstAt: string; lastAt: string; lastHead: string; method: string | null; viaBatch: boolean; last: { outcome: string; reason: string | null } };
export type MergeRow = { rowid: number; repo: string; number: number; head: string; runId: string; at: string; path: string; method: string | null; outcome: string; reason: string | null; ci: string | null; mergeable: string | null };
export type AttemptInput = {
  repo: string; number: number; head: string; runId: string; at: string; path: "rule" | "maintainer"; method: string | null;
  outcome: "merged" | "refused"; reason: string | null; ci: string | null; mergeable: string | null; note?: string; markReread?: boolean; batch?: string;
};
export type WaitingRun = { id: number; name: string; event: string };
export type RunApproval = { head: string; runs: WaitingRun[]; approved: number[]; reread: boolean; failed: Record<string, number>; crossRepo: boolean; checkedAt: string; approvedAt: string | null };
export type BatchMembership = { batchId: number; state: string; branch: string; prNumber: number | null };
export type BatchPageView = { batch: BatchView; parent: BatchState | null; children: { id: number; createdAt: string }[] };
export type BatchListRow = BatchView & { areas: string[] };
export type { HiddenRepos };
export type BatchByTask = { id: number; repo: string; branch: string; commitSha: string; baseSha: string; fork: string | null; members: number[] };
export type BatchDue = { repo: string; id: number; memberRefs: RefKey[] };
export type BatchEnd = { id: number; state: "superseded" | "merged" | "failed"; summary: string | null; stage?: StageRow[]; audit?: AuditRow[] };
export type BatchUpdate = { id: number; at: string; set: BatchPatch; onlyIf?: BatchState[] };

export type PrBuildView = {
  repo: string; number: number; headSha: string; baseSha: string | null; scope: string; taskId: number | null; retried: number; state: string;
  summary: string | null; ciOverall: string | null; disagree: boolean; createdAt: string; finishedAt: string | null; taskState: string | null;
};
export type PendingBuild = PrBuildView & { itemState: "OPEN" | "CLOSED"; currentHead: string | null };
export type NewPrBuild = { repo: string; number: number; head: string; base: string | null; scope: "outside" | "all"; plan: TaskStep[]; /** The repo's toolchain (src/build/toolchain-choice.ts). */ toolchain: string; warm: Warm | null; /** The job that queues the build. */ jobId: number | null };
export type PrBuildSettle = { key: HeadRef; from?: "queued" | "failed"; set: { state: string; summary?: string | null; ciOverall?: string | null; disagree?: boolean; finishedAt?: string } };
export type LateDisagreement = { repo: string; number: number; head: string; summary: string | null };

export type Suite = { id: number; name: string; event: string; status: string; conclusion: string | null };
export type RunsInput = { repo: string; number: number; head_oid: string; state: string; cross_repo?: boolean; suites?: Suite[] };
export type RunResult = { key: HeadRef; runs: WaitingRun[]; approved: number[]; failed: Record<string, number>; approvedNow: boolean };
