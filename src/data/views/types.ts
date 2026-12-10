// Types of the read models in src/data/views. Each view issues its loaders in one `together` wave; the row shapes below are what the handlers receive.
import type { FindingAttention } from "../security/types.ts";
import type { TrackedRepo, TripRow, WriteLogRow } from "../control/types.ts";
import type { RepoRow, RefKey } from "../mirror/types.ts";
import type { HeldAuthorRow } from "../intake/types.ts";
import type { HealthFacts } from "./health.ts";

export type { HealthFacts, WriteLogRow };

export type Ref = RefKey;
export type Role = "operator" | "maintainer" | "viewer";
export type HiddenRepos = string[] & { visible?: string[] };
export type Permission = "read" | "write" | "admin";
export type InferenceMode = string;

/** Built once per request by the handler and passed to every view. */
export type Scope = {
  login: string | null; role: Role; staff: boolean; operator: boolean;
  /** Visible tracked repos, narrowed to the picked project. */
  repos: string[];
  /** Visible tracked repos, ignoring the project. */
  allRepos: string[];
  /** Repos the viewer may not see: tracked or not, plus repos ever tracked. */
  hidden: HiddenRepos;
  /** Quiet security PRs; empty for staff. */
  quiet: Set<Ref>;
  /** Logins AutoCraft posts as. */
  own: Set<string>;
  perms: Map<string, Permission>;
};

export type VisibilityInputs = { tracked: Map<string, TrackedRepo>; everTracked: Set<string>; repos: Map<string, RepoRow> };

/** `updatedAt` is empty when the limit was never written. */
export type StoppedFacts = { trips: TripRow[]; zeroLimits: { step: string; updatedAt: string }[]; heldAuthors: HeldAuthorRow[] };
export type GaveUpFinding = FindingAttention["gaveUp"][number];
export type FailedClose = { repo: string; number: number; by: string; state: string; reason: string | null };
export type AttentionFacts = {
  stops: StoppedFacts; health: HealthFacts; gaveUp: GaveUpFinding[]; ciFixFailed: { repo: string; number: number; title: string }[];
  /** Open items whose latest workflow was closed while the close could not be made (src/act), newest first. */
  closesFailed: FailedClose[];
  /** Jobs that failed in the last hour, per step and repo (null repo: not about a repo). */
  failedJobs: { step: string; repo: string | null; n: number }[];
};
export type PublicStatusRow = {
  repo: string; number: number; kind: "pr" | "issue"; title: string; state: string; url: string | null; hidden: boolean;
  /** The item core's state; null when the core has no row. */
  core: string | null; waitKind: string | null; /** The core has a merge queued for the item. */ queued: boolean;
};
/** A PR in the item core's merge queue, with its rank there (src/merge/rank.ts orders by it). */
export type QueueMember = { repo: string; number: number; rank: { redMain: boolean; weight: number; startedAt: string } };
export type PublicStatsFacts = {
  open: { repo: string; kind: "pr" | "issue"; n: number }[]; merged: { repo: string; number: number; ours: boolean; mergedAt: string; openedAt: string | null }[];
  reviews: { repo: string; n: number }[]; queues: { repo: string; n: number }[];
};
