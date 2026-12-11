import { isBotCommand, isBotLogin } from "./github/bots.ts";
import { HOME_OWNER_KEY, loadOwners, type OwnerRow, type OwnerTable } from "./owners.ts";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fillHashesSync, fillTextRefs, bulkWritesSync } from "./db/sqlite-backfill.ts";
import "./trigger-sources.ts";
import { BOOKKEEPING_COLUMNS, liveSql } from "./db/live.ts";
import { planChangesSql } from "./db/plan-triggers.ts";
import { JEV_USD_PER_INPUT_TOKEN } from "./prompts/index.ts";
import { JEV_NEEDS_DECISION_YES, JEV_SECURITY_YES } from "./classify/parse.ts";
import { envVar } from "./env.ts";
import { isLockTimeout } from "./db/errors.ts";
import { newDbSeed } from "./db/role.ts";
import { MENTION_KEY, SLUGS_KEY, namesOf, parseSlugs } from "./github/slugs.ts";
import { SIM_THRESHOLD } from "./dupes/scan.ts";
import { featuresRepoOnlySqlite } from "./db/feature-repo-only.ts";
import { sonarOptionalSqlite } from "./db/sonar-optional.ts";
import { sonarPrefixSqlite } from "./db/sonar-prefix.ts";
import { runnerMaxCallsSqlite } from "./db/runner-max-calls.ts";
import { takeoverHoursSqlite } from "./db/takeover-hours.ts";
import { buildClassAutoSqlite } from "./db/build-class-auto.ts";
import { repoSwitchSqlite } from "./db/repo-switch.ts";
import { switchOffUnapprovedSqlite } from "./db/switch-off-unapproved.ts";
import { runsRecheckSqlite } from "./db/runs-recheck.ts";
import { ownersExplicitSqlite } from "./db/owners-explicit.ts";
import { linksOnRowsSqlite } from "./db/links-on-rows.ts";
import { weightAutoSqlite } from "./db/weight-auto.ts";
import { workspacesOffSqlite } from "./db/workspaces-off.ts";
import { passRecordsEndedSqlite } from "./db/pass-records-ended.ts";
import { inboxKeysSqlite } from "./db/inbox-keys.ts";
import { DEFAULT_OPTIONAL_CHECKS } from "./core/rules.ts";
import { widenTaskKinds } from "./db/task-kinds.ts";
import { backfillRefusalsSqlite } from "./db/refused-runs.ts";
import { backfillRunTokensSqlite } from "./db/run-tokens.ts";
import { backfillItemSessionsSqlite } from "./db/item-session-flags.ts";
import { builtAfterCopy, copyStateSqlite, FAILED_ALONE_EJECTIONS, RETIRED_BATCH_SIZE_DELETE, RETIRED_BATCH_SIZE_ROWS } from "./db/state-copy.ts";

export const DEFAULT_DB = join(homedir(), ".local/share/autocraft/mirror.db");

/** The SQLite file: `AUTOCRAFT_DB`, else mirror.db in `AUTOCRAFT_DATA_DIR`, else the default under the home. */
export function dbPath(env: NodeJS.ProcessEnv = process.env): string {
  const dir = envVar("DATA_DIR", env);
  return envVar("DB", env) ?? (dir ? join(dir, "mirror.db") : DEFAULT_DB);
}

/**
 * The instance's data directory (reference documents, artifacts, the item snapshot): `AUTOCRAFT_DATA_DIR`, else the
 * SQLite file's directory. A Postgres instance keeps its files here too.
 */
export function dataDir(env: NodeJS.ProcessEnv = process.env): string {
  return envVar("DATA_DIR", env) || dirname(dbPath(env));
}

// Columns added to existing tables before the module state (ADDED_COLUMNS joins the lists).
const BASE_COLUMNS: [table: string, column: string, type: string][] = [
  // GitHub's merge state status at the head (BEHIND: the base has commits the head lacks, where branches must be up to date), src/core/facts.ts behind.
  ["pr_checks", "merge_state", "TEXT"],
  ["opus_reviews", "base_ref", "TEXT"],
  ["fast_track", "weight", "INTEGER NOT NULL DEFAULT 5"],
  ["items", "reactions_count", "INTEGER"],
  // src/core/open-prs.ts textRefs(): the issue numbers a PR's text names, so the planner does not read every open PR's body.
  ["items", "text_refs", "TEXT"],
  ["discord_channels", "default_repo", "TEXT"],
  ["discord_channels", "position", "INTEGER"],
  ["discord_channels", "category_id", "TEXT"],
  ["discord_channels", "panel_message", "TEXT"],
  ["discord_channels", "viewable", "INTEGER NOT NULL DEFAULT 1"],
  // A review channel (src/discord/review-channel.ts); a thread counts under its parent's.
  ["discord_channels", "review", "INTEGER NOT NULL DEFAULT 0"],
  ["oauth_states", "identity", "TEXT"],
  ["discord_mentions", "signal", "INTEGER NOT NULL DEFAULT 0"],
  ["user_token_revocations", "kind", "TEXT NOT NULL DEFAULT 'grant'"],
  ["user_token_revocations", "aad", "TEXT"],
  ["user_token_revocations", "attempts", "INTEGER NOT NULL DEFAULT 0"],
  // Nullable only where it is added to a table of before owners: the owners-explicit migration fills it (src/db/owners-explicit.ts).
  ["repos", "owner", "TEXT"],
  ["security_calls", "agent_run_id", "INTEGER"],
  ["security_calls", "resumed", "INTEGER NOT NULL DEFAULT 0"],
  ["security_findings", "fix_patch", "TEXT"],
  ["security_findings", "fix_title", "TEXT"],
  ["security_findings", "fix_summary", "TEXT"],
  ["security_findings", "fix_branch", "TEXT"],
  ["security_findings", "fix_files", "TEXT"],
  ["security_findings", "fix_ref", "TEXT"],
  ["security_findings", "note", "TEXT"],
  ["decision_opinions", "via", "TEXT"],
  ["conversation_cards", "choice_id", "TEXT"],
  ["conversation_cards", "queued_at", "TEXT"],
  ["conversation_cards", "queue_args", "TEXT"],
  ["conversation_cards", "dispute_by", "TEXT"],
  ["conversation_cards", "dispute_reason", "TEXT"],
  ["conversation_cards", "dispute_at", "TEXT"],
  ["model_waits", "level", "INTEGER NOT NULL DEFAULT 2"],
  ["actions", "attempts", "INTEGER NOT NULL DEFAULT 0"],
  ["decision_comments", "via", "TEXT"],
  ["jobs", "acted", "INTEGER"],
  ["jobs", "lease_skips", "INTEGER"],
  ["jobs", "lease_skip_keys", "TEXT"],
  ["job_items", "ref", "TEXT"],
  ["pr_commits", "first_seen_at", "TEXT"],
  ["activity_sync", "error", "TEXT"],
  ["activity_sync", "retry_at", "TEXT"],
  ["item_plans", "view", "TEXT NOT NULL DEFAULT '{}'"],
  // When the discussion a review read was gathered; the review is stale for anything written after it.
  ["opus_reviews", "seen_at", "TEXT"],
  ["opus_reviews", "disc_hash", "TEXT"],
  // 1 when the comment or review counts as new discussion for the review stage.
  ["comments", "counted", "INTEGER"],
  // The Opus review (its `at`) the posted review describes.
  ["review_posts", "opus_at", "TEXT"],
  ["review_posts", "posted_as", "TEXT"],
  ["access", "github_id", "INTEGER"],
  ["decisions", "summary", "TEXT"],
  ["decisions", "summary_by", "TEXT"],
  ["decisions", "summary_at", "TEXT"],
  ["decisions", "adopted_opinion", "TEXT"],
  // Snoozed by an operator: out of the inbox until new activity on the item (snoozedExpr).
  ["decisions", "snoozed_by", "TEXT"],
  // What Opus had seen of the item when it proposed the card: JSON {head, last_comment}; null for cards stored before this.
  ["conversation_cards", "seen", "TEXT"],
  ["decisions", "snoozed_at", "TEXT"],
  // Where the GitHub write of an answer stands under the app identity (src/github/user-lane.ts): pending | waiting-token | waiting-permission | done | failed; null before any attempt.
  ["decisions", "exec_state", "TEXT"],
  ["decisions", "exec_reason", "TEXT"],
  // A dispute of an answered, unapplied decision (src/answers/hold.ts): who, why and when. exec_state is then 'disputed'.
  ["decisions", "dispute_by", "TEXT"],
  ["decisions", "dispute_reason", "TEXT"],
  ["decisions", "dispute_at", "TEXT"],
  // The answerer's role when they answered (null: an operator's or older answer): memory of operator statements reads only operators' words.
  ["decisions", "answered_role", "TEXT"],
  ["classifications", "probs", "TEXT"],
  ["token_usage", "cost_usd", "REAL"],
  ["classifications", "input_hash", "TEXT"],
  ["jobs", "items", "INTEGER"],
  ["merges", "ci", "TEXT"],
  ["merges", "mergeable", "TEXT"],
  ["items", "embed_hash", "TEXT"],
  ["items", "class_hash", "TEXT"],
  ["items", "class_scheme", "TEXT"],
  // The classifier input hash (class_hash) at which a classify.jev request gave no valid verdict while Jev was up: the Plan then stops holding the prioritize step for that request.
  ["items", "jev_failed_hash", "TEXT"],
  ["jobs", "repo", "TEXT"],
  ["build_tasks", "patch", "TEXT"],
  ["build_tasks", "warm_key", "TEXT"],
  ["build_tasks", "warm_role", "TEXT"],
  ["verifications", "note", "TEXT"],
  ["fix_attempts", "size", "TEXT"],
  // The formatter diff of the passing round, folded into the PR commit.
  ["fix_attempts", "format_diff", "TEXT"],
  ["repos", "reconciled_at", "TEXT"],
  ["opus_reviews", "public_review", "TEXT"],
  // The model's 2 or 3 sentence summary and one-sentence reason, shown as the text of decisions about the PR.
  ["opus_reviews", "summary", "TEXT"],
  ["opus_reviews", "why", "TEXT"],
  // JSON [{id, reason}]: the owner statements (owner_statements) the PR goes against, as the review named them.
  ["opus_reviews", "conflicts", "TEXT"],
  ["premerge_reviews", "conflicts", "TEXT"],
  // The base branch the pre-merge review read the diff against; the merge queue uses the row only for the base the Opus review read.
  ["premerge_reviews", "base_ref", "TEXT"],
  // JSON {number: head}: the head of each PR member the comparison read.
  ["dupe_comparisons", "heads", "TEXT"],
  // 1 when a claim of the title or body was unverified (or not listed): a person decides before the rule merges.
  ["premerge_reviews", "unsure", "INTEGER"],
  // JSON Claim[]: the claims of the title and body as the pre-merge review checked them; the Merge? question names the unknown ones.
  ["premerge_reviews", "claims", "TEXT"],
  // JSON [{claim, status, evidence}]: the behavioural claims of the title and body, each checked against the code.
  ["opus_reviews", "claims", "TEXT"],
  ["opus_review_history", "claims", "TEXT"],
  // JSON [ref]: the open items a hold review named as its reason (src/review/blockers.ts); the PR is not reviewed again while any is open.
  ["opus_reviews", "blocked_by", "TEXT"],
  ["opus_review_history", "blocked_by", "TEXT"],
  ["dupe_comparisons", "summary", "TEXT"],
  ["dupe_comparisons", "why", "TEXT"],
  ["merge_batches", "fork", "TEXT"],
  ["merge_batches", "merge_sha", "TEXT"],
  ["merge_batches", "build_state", "TEXT"],
  ["merge_batches", "build_tries", "INTEGER NOT NULL DEFAULT 0"],
  ["merge_batches", "ci_reruns", "INTEGER NOT NULL DEFAULT 0"],
  ["merge_batches", "ci_rerun_at", "TEXT"],
  // When the first batch PR of the batch's lineage opened (its upstream CI started; a rebuild carries its parent's), and 1 for a top-up and every rebuild of one.
  ["merge_batches", "opened_at", "TEXT"],
  ["merge_batches", "topped_up", "INTEGER NOT NULL DEFAULT 0"],
  // Merge train: the car a batch is built on, the default branch head under the train, and 1 for a car built beside it.
  ["merge_batches", "below_id", "INTEGER"],
  ["merge_batches", "root_sha", "TEXT"],
  ["merge_batches", "side", "INTEGER NOT NULL DEFAULT 0"],
  // Merge train depth of a repo (null: 1), and why it runs one car at a time.
  ["merge_repo_state", "train_depth", "INTEGER"],
  ["merge_repo_state", "train_note", "TEXT"],
  // Bounded merge train (src/merge/train): the car's culprit call, branch deletion, CI start and silent rebuild, its first failed job
  // and runs, the layered batch it was built in and the red car it splits; the default branch head the train last accepted.
  ["merge_batches", "culprit_call", "INTEGER"],
  ["merge_batches", "branch_gone", "INTEGER NOT NULL DEFAULT 0"],
  ["merge_batches", "pr_at", "TEXT"],
  ["merge_batches", "silent_rebuilt", "INTEGER NOT NULL DEFAULT 0"],
  ["merge_batches", "first_failed_at", "TEXT"],
  ["merge_batches", "failed_job", "TEXT"],
  ["merge_batches", "run_ids", "TEXT"],
  ["merge_batches", "burst_id", "INTEGER"],
  ["merge_batches", "split_of", "INTEGER"],
  // Why a superseded car was rebuilt (outside, left, ejected, silent, below); null for any other end.
  ["merge_batches", "rebuild_reason", "TEXT"],
  // A red car's triage (a ci-fix of the car that judges the failure and fixes it where clear): when it was asked, and its task.
  ["merge_batches", "fix_at", "TEXT"],
  ["merge_batches", "fix_task", "INTEGER"],
  // The car CI fixes a car was built with (JSON [car_fixes.id]).
  ["merge_batches", "car_fixes", "TEXT"],
  // A red car's PRs moved to the top of the train while its failure is diagnosed (src/merge/train/failure.ts moveRed).
  ["merge_batches", "moved", "INTEGER NOT NULL DEFAULT 0"],
  ["merge_repo_state", "main_sha", "TEXT"],
  ["merge_repo_state", "main_by", "TEXT"],
  ["merge_repo_state", "main_at", "TEXT"],
  // An outside push the train waits on to settle (src/merge/train/outside.ts outsideSettles): the head, since when it is the head,
  // and when the series of outside pushes began.
  ["merge_repo_state", "outside_sha", "TEXT"],
  ["merge_repo_state", "outside_at", "TEXT"],
  ["merge_repo_state", "outside_first", "TEXT"],
  // The train's per-PR marks across passes, which may run in any merge job (src/data/merge/train.ts TrainMarks): JSON.
  ["merge_repo_state", "train_marks", "TEXT"],
  ["fixups", "source", "TEXT"],
  // A model patch waiting for its lint task: the patch, the task, the lint round and the lint state (pending, requeued).
  ["fixups", "patch", "TEXT"],
  ["fixups", "lint_task", "INTEGER"],
  ["fixups", "lint_round", "INTEGER"],
  ["fixups", "lint_state", "TEXT"],
  ["fixups", "carry_decision", "TEXT"],
  // The operator_fixups request an operator-source row works (src/preapproval).
  ["fixups", "operator_fix", "INTEGER"],
  // The operator fix-up model's list of what it changed (JSON [text]), kept with its stored patch until the push comment.
  ["fixups", "changes", "TEXT"],
  // The model session that wrote the stored patch (JSON, src/prepush/resume.ts), kept for 60 minutes so the lint findings continue it.
  ["fixups", "session", "TEXT"],
  ["ci_fixes", "session", "TEXT"],
  ["conflict_merges", "session", "TEXT"],
  ["main_fixes", "session", "TEXT"],
  ["ci_fixes", "patch", "TEXT"],
  ["ci_fixes", "lint_task", "INTEGER"],
  ["ci_fixes", "lint_round", "INTEGER"],
  ["ci_fixes", "lint_state", "TEXT"],
  ["build_tasks", "sandbox_env", "TEXT"],
  // The toolchain image a warm task was queued with (src/build/warm-queue.ts): a failed task counts as attempted for that image only.
  ["build_tasks", "warm_image", "TEXT"],
  // The AutoCraft version (runner image) a warm task was queued under: a failed task blocks a retry only under the same version.
  ["build_tasks", "warm_version", "TEXT"],
  // The producer revision (WARM_PRODUCER_REV, src/build/warm-queue.ts) a warm task was queued under; NULL on older rows.
  ["build_tasks", "warm_rev", "INTEGER"],
  ["decisions", "recommended_reason", "TEXT"],
  ["decisions", "recommend_failures", "INTEGER"],
  ["decisions", "recommend_failed_at", "TEXT"],
  ["decisions", "recommended_by", "TEXT"],
  ["decisions", "prepared_at", "TEXT"],
  ["decisions", "prepared_head", "TEXT"],
  ["decisions", "prepared_discussion", "TEXT"],
  ["decisions", "prepare_failed_head", "TEXT"],
  ["decisions", "prepare_requested_at", "TEXT"],
  // The repo's switch (src/data/control/repos.ts): it gates automatic work, on items nobody started.
  ["tracked_repos", "pipeline", "INTEGER NOT NULL DEFAULT 0"],
  ["conversation_turns", "seq", "INTEGER"],
  ["conversation_turns", "claim", "TEXT"],
  ["conversation_turns", "claimed_at", "TEXT"],
  ["conversation_turns", "progress", "TEXT"],
  ["agent_runs", "progress", "TEXT"],
  ["agent_runs", "cost_usd", "REAL"],
  // A run of the user-local inference mode: who ran it, with which harness, and the model the harness reported.
  ["agent_runs", "user_login", "TEXT"],
  ["agent_runs", "harness", "TEXT"],
  ["agent_runs", "reported_model", "TEXT"],
  // The remote call a Task Runner's lease ran (one call has a run per lease), and, for a lease the model's safety filter declined,
  // what became of the call: `retried` (sent to another Task Runner or tier) or `failed` (nothing else could take it).
  ["agent_runs", "call_id", "INTEGER"],
  ["agent_runs", "refusal", "TEXT"],
  ["mcp_tokens", "can_run", "INTEGER NOT NULL DEFAULT 0"],
  ["mcp_tokens", "idle_claim_at", "INTEGER"],
  ["mcp_tokens", "idle_tiers", "TEXT"],
  ["mcp_tokens", "idle_repos", "TEXT"],
  // GitHub's type of an item's author (User, Bot, ...); Bot authors are exempt from the outside-author limits.
  ["items", "author_type", "TEXT"],
  // GitHub's numeric id of the author's account; a login string can pass to another account, the id cannot.
  ["items", "author_id", "INTEGER"],
  // The GitHub account an allow override was given to: it counts for that account only, not for a later holder of the login.
  ["whitelist_overrides", "github_id", "INTEGER"],
  // The account a cached author permission was read for: another account under the login is read again.
  ["author_permissions", "author_id", "INTEGER"],
  // The commenter's association with the repository (OWNER, MEMBER, ...).
  ["comments", "author_association", "TEXT"],
  // 1 when the body names the pipeline login (@login); set when the comment is written, backfilled by migrateValues.
  ["comments", "mentions_pipeline", "INTEGER NOT NULL DEFAULT 0"],
  ["dupe_carries", "from_head", "TEXT"],
  // The fix PR of a red default branch (src/mainfix).
  // A model-resolved conflict merge waiting for its lint task: the resolved files (JSON) and the task.
  ["conflict_merges", "patch", "TEXT"],
  ["conflict_merges", "lint_task", "INTEGER"],
  ["conflict_merges", "lint_round", "INTEGER"],
  // Whether the PR's own diff (the lines it adds and removes) is the same before and after the merge: same | changed; NULL when unknown.
  ["conflict_merges", "own_diff", "TEXT"],
  // With own_diff = changed: the PR's changed and dropped hunks, as diff text, for a delta review.
  ["conflict_merges", "own_delta", "TEXT"],
  ["main_fixes", "pr_number", "INTEGER"],
  ["main_fixes", "pr_url", "TEXT"],
  // A model patch waiting for its lint task (state linting): the patch, the files (JSON), the task, the round and `pending` | `requeued`.
  ["main_fixes", "patch", "TEXT"],
  ["main_fixes", "files", "TEXT"],
  ["main_fixes", "lint_task", "INTEGER"],
  ["main_fixes", "lint_round", "INTEGER"],
  ["main_fixes", "lint_state", "TEXT"],
  // Why the review ran (src/review/trigger.ts) and the job that ran it; null on rows from before they were recorded.
  ["opus_review_history", "trigger", "TEXT"],
  ["opus_review_history", "job_id", "INTEGER"],
  ["security_findings", "fix_attempts", "INTEGER NOT NULL DEFAULT 0"],
  ["security_findings", "last_failure", "TEXT"],
  // Permalink of the comment or review on GitHub; joins AutoCraft's audit rows to the comment they wrote.
  ["comments", "url", "TEXT"],
  // First line of the commit message.
  ["pr_commits", "message", "TEXT"],
  ["pr_commits", "co_authors", "TEXT"],
  ["remote_calls", "token_id", "INTEGER"],
  ["remote_calls", "released_by", "TEXT COLLATE NOCASE"],
  ["remote_calls", "released_at", "INTEGER"],
  ["remote_calls", "root", "TEXT"],
  ["remote_calls", "started_at", "INTEGER"],
  ["remote_calls", "claim_id", "TEXT"],
  ["remote_helpers", "slots", "INTEGER"],
  ["remote_helpers", "busy", "INTEGER"],
  ["remote_helpers", "last_error", "TEXT"],
  ["remote_lease_drops", "login", "TEXT COLLATE NOCASE"],
  ["remote_lease_drops", "call_id", "INTEGER"],
  ["remote_calls", "authors", "TEXT"],
  ["dupe_comparisons", "sizes", "TEXT"],
  ["build_envs", "confidential", "INTEGER NOT NULL DEFAULT 0"],
  ["build_envs", "confidential_since", "TEXT"],
  ["build_envs", "confidential_online_at", "TEXT"],
  ["security_findings", "env_wait_at", "TEXT"],
  ["mcp_tokens", "kind", "TEXT NOT NULL DEFAULT 'connector'"],
  ["mcp_tokens", "machine", "TEXT"],
  ["remote_helpers", "helper_version", "TEXT"],
  ["remote_calls", "picked_by", "TEXT COLLATE NOCASE"],
  ["remote_calls", "picked_at", "INTEGER"],
  ["remote_calls", "pick_until", "INTEGER"],
  ["remote_calls", "no_taker_since", "INTEGER"],
  ["mcp_tokens", "can_agent", "INTEGER NOT NULL DEFAULT 0"],
  ["mcp_tokens", "parent_id", "INTEGER"],
  ["runner_logins", "want_agent", "INTEGER NOT NULL DEFAULT 1"],
  ["runner_logins", "want_answer", "INTEGER NOT NULL DEFAULT 0"],
  ["github_commands", "ref_repo", "TEXT"],
  ["github_commands", "ref_number", "INTEGER"],
  ["github_commands", "ref_branch", "TEXT"],
  ["autorepins", "ref_branch", "TEXT"],
  ["build_envs", "settings", "TEXT"],
  ["build_envs", "health", "TEXT"],
  ["build_envs", "health_at", "TEXT"],
  // Times the job went back to the queue after a runner stop or restart (src/runner/resuming.ts).
  ["jobs", "resumes", "INTEGER NOT NULL DEFAULT 0"],
  // Of those, the resumes after an unclean stop; only these count against MAX_RESUMES.
  ["jobs", "crash_resumes", "INTEGER NOT NULL DEFAULT 0"],
  // sha256 of the stored bundle: a resumed job adopts its earlier run's call with the same bundle instead of asking again.
  ["remote_calls", "bundle_hash", "TEXT"],
  // When the caller read the done reply; a done call not yet read can still be adopted.
  ["remote_calls", "consumed_at", "INTEGER"],
  // A session's workspace tools: the call bound to the workspace, and the lease run a relayed call came from (src/build/workspace-relay.ts).
  ["workspaces", "remote_call_id", "INTEGER"],
  ["workspace_calls", "run_id", "INTEGER"],
  // Workspace resumes (src/build/workspace-launch.ts) and the prompt a lease rewrote for one (src/build/workspace-call.ts).
  ["workspaces", "volume_fresh", "INTEGER NOT NULL DEFAULT 0"],
  ["workspaces", "resume_tries", "INTEGER NOT NULL DEFAULT 0"],
  ["workspaces", "checkpoint_error", "TEXT"],
  ["workspaces", "restored", "TEXT"],
  ["workspaces", "restored_at", "TEXT"],
  // Workspace layout 2 at the CI paths, started from the node's warm version (src/build/workspace-layout.ts).
  ["workspaces", "layout", "INTEGER NOT NULL DEFAULT 1"],
  ["workspaces", "prepared", "TEXT"],
  ["workspaces", "warm", "TEXT"],
  ["workspaces", "warm_commit", "TEXT"],
  // Why a workspace failed, where it matters to a fix session's start count (src/fixsession/workspace.ts): capacity, or null.
  ["workspaces", "fail_kind", "TEXT"],
  // The toolchain image a workspace was made with (src/build/toolchain-choice.ts); rows from before held rust-stable.
  ["workspaces", "toolchain", "TEXT NOT NULL DEFAULT 'rust-stable'"],
  // The serve lease of a workspace's tool calls (src/build/workspace-host.ts): the holder process and when its lease runs out.
  ["workspaces", "served_by", "TEXT"],
  ["workspaces", "served_until", "TEXT"],
  ["remote_calls", "base_stdin", "TEXT"],
  // A call only this user's own Task Runners take: a maintainer's conversation turn runs on their own inference.
  ["remote_calls", "for_login", "TEXT COLLATE NOCASE"],
  // 1 while the lease runs on the Task Runner's own lane (Claim.ownLane), beside its slots.
  ["remote_calls", "own_lane", "INTEGER NOT NULL DEFAULT 0"],
  // 1 for a bound call that runs in one of its user's Task Runner slots, never in the own lane (NewCall.boundSlot).
  ["remote_calls", "bound_slot", "INTEGER NOT NULL DEFAULT 0"],
  // A call a model's safety filter declined: its retry elsewhere, and the runner token it is not offered to again.
  ["remote_calls", "refusals", "INTEGER NOT NULL DEFAULT 0"],
  ["remote_calls", "refused_token", "INTEGER"],
  // A give-back after a local setup failure: the short wait before the same login may take it again, and how many got it.
  ["remote_calls", "release_wait_ms", "INTEGER"],
  ["remote_calls", "setup_retries", "INTEGER NOT NULL DEFAULT 0"],
  // The runner token of the last give-back or failed try: only that Task Runner skips the call; null on rows of before it, which skip released_by's runners.
  ["remote_calls", "released_token", "INTEGER"],
  // A lease whose time limit is cut to the room its Task Runner's harness login had before its refresh (src/remote/view.ts LOGIN_CUT_MIN_MS); null: the call's own timeout_ms.
  ["remote_calls", "lease_timeout_ms", "INTEGER"],
  // A run its helper stopped at its progress limits (TaskBundle.capSeconds, idleSeconds): JSON {limit, lastText}; the call failed without a retry.
  ["remote_calls", "stop", "TEXT"],
  // The workspace whose tools a workspace session's call uses (src/build/workspace-call.ts): the session's own call, or a
  // read-only sibling beside it (a review's specialist passes), which workspaces.remote_call_id does not name.
  ["remote_calls", "workspace_id", "INTEGER"],
  // When a give-back check first found the call's bound login able to take it or not full (src/runner/core-route.ts
  // giveBackCheck), so 'stayed full' at the queue limit also counts the looks made before the caller's job parked. NULL: none yet.
  ["remote_calls", "room_seen_at", "INTEGER"],
  // The turns of a task run whose call ended because its Task Runner's harness login had to be renewed (TurnCut `login`), summed per task against LOGIN_CUTS_MAX.
  ["task_runs", "login_cuts", "INTEGER NOT NULL DEFAULT 0"],
  // The turns of a task run whose call reported no cost (a turn its helper stopped); `cost` holds only the reported costs.
  ["task_runs", "cost_unreported", "INTEGER NOT NULL DEFAULT 0"],
  // The run's first model call (task_runs.call_id holds its latest), for the self-evaluation's start-gap detector.
  ["task_runs", "first_call_id", "TEXT"],
  // JSON PassRecord: a try's passes plan and each pass's latest call (src/task/session.ts), so a resumed try or a continuation rebuilds the plan and adopts the calls.
  ["task_runs", "pass_record", "TEXT"],
  // JSON ReviewSteer: how a review run kept through someone else's push was steered to the new head (src/task/review/steer.ts).
  ["task_runs", "steer_record", "TEXT"],
  // When a Task Runner's harness login renews, while its claims name less room on that login than a longer call needs; null after a claim with room.
  ["remote_helpers", "login_renews_at", "INTEGER"],
  // The login whose conversation message the reply that wrote the choices answered.
  ["decision_choices", "asked_by", "TEXT"],
  // Build pod placement and capacity (src/build/pods.ts, src/build/sizing.ts).
  ["build_pod_runs", "node", "TEXT"],
  ["build_pod_runs", "reserved_cpu_m", "INTEGER"],
  ["build_pod_runs", "reserved_mem_bytes", "INTEGER"],
  // The run's reserved limits of CPU and memory, which a quota on limits.cpu or limits.memory counts (src/build/launcher.ts readView); null on runs of before them.
  ["build_pod_runs", "reserved_lim_cpu_m", "INTEGER"],
  ["build_pod_runs", "reserved_lim_mem_bytes", "INTEGER"],
  ["build_pod_runs", "disruptions", "INTEGER NOT NULL DEFAULT 0"],
  ["build_pod_runs", "replaces", "INTEGER NOT NULL DEFAULT 0"],
  // How far a running step container's output reached the task log (src/build/launcher.ts podLog).
  ["build_pod_runs", "log_positions", "TEXT NOT NULL DEFAULT '{}'"],
  // Where a repository's build pods put a warm target from their node (src/build/warm-mount.ts).
  ["build_sizes", "warm_target", "TEXT NOT NULL DEFAULT 'auto'"],
  // Whether a repository's memory row is an operator's size, an OOM floor, or unused (src/build/sizing.ts).
  ["build_sizes", "memory_source", "TEXT NOT NULL DEFAULT 'operator'"],
  // Who queued a workspace call through the MCP Connector's workspace tools (src/build/agent-workspaces.ts); the runner's agent server runs only these.
  ["workspace_calls", "agent_login", "TEXT"],
  // A build call on an agent workspace: each line's state as the runner moves through them (JSON BuildProgress), and on the
  // shell rows the build runs, the build's own row (src/build/agent-workspaces.ts).
  ["workspace_calls", "progress", "TEXT"],
  ["workspace_calls", "parent_id", "INTEGER"],
  // 1: an operator granted the login the workspaces permission (`access workspaces`), which the MCP Connector's workspace tools need; operators and maintainers also have it by default (see workspaces_off).
  ["access", "workspaces", "INTEGER NOT NULL DEFAULT 0"],
  // 1: an operator turned the workspaces permission off for the login, which operators and maintainers otherwise have by default.
  ["access", "workspaces_off", "INTEGER NOT NULL DEFAULT 0"],
  // An operator's per-login limits for the login's agent workspaces (`access limits`, src/build/agent-workspaces.ts) and agent
  // build pods at once (src/build/agent-build-slots.ts), 1 to 1000; NULL: the instance setting (agent_workspaces_per_login,
  // agent_build_slots_per_login) applies. Only operators write them.
  ["access", "agent_workspaces_max", "INTEGER"],
  ["access", "agent_build_slots_max", "INTEGER"],
  // The login whose own Task Runners run a try session's model call (src/build/workspace-session.ts).
  ["workspace_sessions", "for_login", "TEXT COLLATE NOCASE"],
  // Maintainer workflow (src/workflow): which model a repo runs (legacy | new, set by `workflow flip`), the parsed answer of a
  // GitHub comment, and the workflow a pre-approved merge works for.
  ["tracked_repos", "workflow", "TEXT NOT NULL DEFAULT 'legacy'"],
  ["github_commands", "parsed", "TEXT"],
  ["preapprovals", "workflow_id", "INTEGER"],
  // What a review of an item on the maintainer workflow adds (JSON {outside_purpose: {lines, note} | null, recommendation: string | null}).
  ["opus_reviews", "workflow", "TEXT"],
  // The step a maintainer workflow is at, recorded by its advance pass (src/workflow/advance.ts).
  ["item_workflows", "step", "TEXT"],
  // The PR an implement workflow works on, written by linkWorkflows (src/data/workflow/link.ts).
  ["item_workflows", "pr_number", "INTEGER"],
  // How often a workflow row was written, and the PR head a person accepted (src/core/evidence.ts acceptedHeads).
  ["item_workflows", "version", "INTEGER NOT NULL DEFAULT 0"],
  ["item_workflows", "accepted_head", "TEXT"],
  // Why a merge leg ended, as a code with what it names (src/core/codes.ts StopCode).
  // How many drop cool-offs a Task Runner credential had in a row, and when the last one started: the next one lasts twice as long within a day.
  ["remote_runner_cooloffs", "drop_cooloffs", "INTEGER NOT NULL DEFAULT 0"],
  ["remote_runner_cooloffs", "drop_cooloff_at", "INTEGER"],
  ["preapprovals", "reason_code", "TEXT"],
  ["preapprovals", "reason_params", "TEXT"],
  // A review a person asked for of a PR that merges without one, and when the question an answer is for was asked.
  ["item_workflows", "review_asked_at", "TEXT"],
  // A row the automatic merge rule started: the person whose answer last ran on it (src/workflow/asked.ts).
  ["item_workflows", "taken_by", "TEXT"],
  // The waits whose questions closed by themselves at one head (JSON {head, waits}, src/workflow/advance.ts): each closes so once there.
  ["item_workflows", "closed_waits", "TEXT"],
  // The PR head a person last started, approved, answered or commanded the workflow at: fork CI runs are approved there only.
  ["item_workflows", "person_head", "TEXT"],
  ["workflow_events", "seen_at", "TEXT"],
  // Why the token endpoint refused the login's refresh token ("<error>: <error_description>"), kept while the row is refresh-failed.
  ["user_tokens", "refresh_error", "TEXT"],
  // The workflow a held follow-up issue belonged to and its merge approval when it was held (the old core's held follow-ups).
  ["held_followups", "workflow_id", "INTEGER"],
  ["held_followups", "approved_at", "TEXT"],
  // How a person's close ends the item: completed | not-planned | duplicate <repo>#<n>; null: no reason given (src/act/index.ts).
  ["workflow_actions", "close_as", "TEXT"],
  // The chat conversation a turn belongs to: its item's main conversation (src/data/chat).
  ["conversation_turns", "conversation_id", "INTEGER"],
  // The question of a status comment whose asked people were last pinged in a reply (src/prstatus/ping.ts).
  ["pr_status_comments", "pinged", "TEXT"],
  ["pr_status_comments", "ping_failures", "INTEGER NOT NULL DEFAULT 0"],
  // Model replies at a red default-branch head that sorted none of its failed checks (src/mainfix): the third gives the head up.
  ["main_fixes", "tries", "INTEGER NOT NULL DEFAULT 0"],
  // Who last flipped the repo's switch (tracked_repos.pipeline), and when.
  ["tracked_repos", "switched_by", "TEXT"],
  ["tracked_repos", "switched_at", "TEXT"],
  // When the sync last read the commit among the PR's commits: rows older than the PR's newest are from before a force-push.
  ["pr_commits", "seen_at", "TEXT"],
  // The AutoCraft image every pod of a build pod run uses, fixed when its first pod is created (src/build/launcher.ts).
  ["build_pod_runs", "image", "TEXT"],
  // Restarts of a build pod run from its first stage on a new volume when its volume's node stayed full (src/build/launcher.ts).
  ["build_pod_runs", "restarts", "INTEGER NOT NULL DEFAULT 0"],
  // Time a build pod run's pods waited, unscheduled, for room on a node, and since when its current pod waits: its deadline counts neither (src/build/launcher.ts).
  ["build_pod_runs", "waited_ms", "INTEGER NOT NULL DEFAULT 0"],
  ["build_pod_runs", "waiting_since", "TEXT"],
];

// Indexes on added columns: they can only be created once the column exists.
// Covering indexes on the hash columns let the planner compare stored hashes without reading item rows.
// The trigger clears the hashes of an item whose hashed fields were edited without bringing its own (sync does).
const BASE_INDEXES = [
  // A repo's questions of one kind, open or answered since a time: the car repin reads both (src/data/item openQuestionsIn,
  // answeredQuestionsSince).
  "CREATE INDEX IF NOT EXISTS main.questions_kind ON questions(repo, kind, state, answered_at)",
  // The PRs that hold a commit a dependency pin names (src/data/deps prsWithCommits).
  "CREATE INDEX IF NOT EXISTS main.pr_commits_oid ON pr_commits(repo, oid)",
  // The refused runs newest first (the Agents page's Refused filter), and the later leases of a refused run's call.
  "CREATE INDEX IF NOT EXISTS main.agent_runs_refused ON agent_runs(id) WHERE refusal IS NOT NULL",
  "CREATE INDEX IF NOT EXISTS main.agent_runs_call ON agent_runs(call_id, id) WHERE call_id IS NOT NULL",
  "CREATE INDEX IF NOT EXISTS main.workspaces_call ON workspaces(remote_call_id) WHERE remote_call_id IS NOT NULL",
  "CREATE INDEX IF NOT EXISTS main.remote_calls_workspace ON remote_calls(workspace_id) WHERE workspace_id IS NOT NULL",
  // The runner's agent server polls the queued calls of agent workspaces every second (src/build/agent-workspaces.ts).
  "CREATE INDEX IF NOT EXISTS main.workspace_calls_agent_queued ON workspace_calls(id) WHERE state = 'queued' AND agent_login IS NOT NULL",
  // The workspace tool hosts look for queued tool calls, and for running ones under another holder's lease (src/build/workspace-host.ts).
  "CREATE INDEX IF NOT EXISTS main.workspace_calls_queued ON workspace_calls(workspace_id) WHERE state = 'queued'",
  "CREATE INDEX IF NOT EXISTS main.workspace_calls_running ON workspace_calls(workspace_id) WHERE state = 'running'",
  // The health check's read of the failed tool calls that hit a start deadline: the last hour's count and when the run began, walking back newest first (src/data/build/workspace-calls.ts countStartDeadlines).
  "CREATE INDEX IF NOT EXISTS main.workspace_calls_failed ON workspace_calls(finished_at) WHERE state = 'failed'",
  // Covers the claims' read of the queued remote calls (src/remote/calls.ts queuedCalls) and the room count, so neither walks the overflow pages of each row's bundle.
  // remote_calls_queued, the same index without the pick columns, stays while the previous release may still read it
  // (INDEXED BY) during a rollout: the deploy migrates the database before the old processes restart. The next release drops it.
  "CREATE INDEX IF NOT EXISTS main.remote_calls_queued ON remote_calls(class, seen_at, level, since, step, repo, prompt_id, tier, parent_id, sticky_login, released_by, released_at) WHERE state = 'queued'",
  "CREATE INDEX IF NOT EXISTS main.remote_calls_waiting ON remote_calls(class, seen_at, level, since, step, repo, prompt_id, tier, parent_id, sticky_login, released_by, released_at, picked_by, picked_at, pick_until) WHERE state = 'queued'",
  // Leased calls only: covers the reads of them that run on every claim and lease request (a login's leases, a repeated claim's
  // lease, lease expiry), so none walks the overflow pages of each row's bundle. Those reads name it (INDEXED BY): without
  // statistics the planner takes the (state, ...) indexes, which do not cover them.
  "CREATE INDEX IF NOT EXISTS main.remote_calls_leased ON remote_calls(token_id, claim_id, user_login, heartbeat_at, leased_at, started_at, timeout_ms) WHERE state = 'leased'",
  // Own-lane leases (a maintainer's own conversation turn on a Task Runner's own lane), which count toward no slot or Max calls at once: the reads above subtract them.
  "CREATE INDEX IF NOT EXISTS main.remote_calls_leased_own ON remote_calls(user_login, token_id) WHERE state = 'leased' AND own_lane = 1",
  // One live card per set of choices: a double press cannot run the same choice twice.
  "CREATE UNIQUE INDEX IF NOT EXISTS main.conversation_cards_choice_live ON conversation_cards(choice_id) WHERE choice_id IS NOT NULL AND state IN ('proposed', 'running', 'done')",
  // Records the answerer's role when an answer is written (any writer); cleared with the answerer by an undo.
  "CREATE TRIGGER IF NOT EXISTS main.decisions_answered_role AFTER UPDATE OF answered_by ON decisions BEGIN UPDATE decisions SET answered_role = (SELECT role FROM access WHERE login = NEW.answered_by) WHERE id = NEW.id; END",
  "CREATE INDEX IF NOT EXISTS main.comments_mention ON comments(created_at) WHERE mentions_pipeline = 1",
  "CREATE INDEX IF NOT EXISTS main.comments_author_item ON comments(author, repo, number)",
  // Operators' comments by login without letter case: the owner-statement candidates (src/data/memory/statements.ts).
  "CREATE INDEX IF NOT EXISTS main.comments_author_nocase ON comments(author COLLATE NOCASE)",
  // The conversations a person wrote in, by login without letter case (src/data/chat/mine.ts loadSaidRefs: the inbox's asked items).
  "CREATE INDEX IF NOT EXISTS main.chat_messages_author_nocase ON chat_messages(author COLLATE NOCASE, kind)",
  "CREATE INDEX IF NOT EXISTS main.conversation_turns_operator ON conversation_turns(login COLLATE NOCASE) WHERE kind = 'operator'",
  "CREATE INDEX IF NOT EXISTS main.dupe_carries_item ON dupe_carries(repo, number)",
  "CREATE INDEX IF NOT EXISTS main.classifications_alone ON classifications(at) WHERE classifier = 'haiku' AND input_hash IS NOT NULL",
  "CREATE INDEX IF NOT EXISTS main.jobs_step_repo ON jobs(step, repo, id)",
  "CREATE INDEX IF NOT EXISTS main.items_class ON items(state, repo, number, class_scheme, class_hash)",
  "CREATE INDEX IF NOT EXISTS main.items_embed ON items(repo, number, embed_hash)",
  "CREATE INDEX IF NOT EXISTS main.items_embed_missing ON items(repo, number) WHERE embed_hash IS NULL",
  // Covers the lookup of the PRs that close an issue: reading the list from the index avoids fetching every PR row (body and all).
  "CREATE INDEX IF NOT EXISTS main.items_closing ON items(repo, number, closing_issues) WHERE kind = 'pr' AND closing_issues IS NOT NULL AND closing_issues <> '[]'",
  `CREATE TRIGGER IF NOT EXISTS main.items_hash_stale AFTER UPDATE OF title, body, additions, deletions, changed_files, author_association, kind ON items
    WHEN new.embed_hash IS old.embed_hash AND new.class_hash IS old.class_hash AND new.class_scheme IS old.class_scheme
      AND (old.title IS NOT new.title OR old.body IS NOT new.body OR old.additions IS NOT new.additions OR old.deletions IS NOT new.deletions
        OR old.changed_files IS NOT new.changed_files OR old.author_association IS NOT new.author_association OR old.kind IS NOT new.kind)
    BEGIN
      UPDATE items SET embed_hash = NULL, class_hash = NULL, class_scheme = NULL WHERE rowid = new.rowid;
    END`,
  // Clears text_refs of a PR whose text was edited without bringing its own (sync writes it after the row).
  `CREATE TRIGGER IF NOT EXISTS main.items_text_refs_stale AFTER UPDATE OF title, body ON items
    WHEN new.text_refs IS NOT NULL AND new.text_refs IS old.text_refs AND (old.title IS NOT new.title OR old.body IS NOT new.body)
    BEGIN
      UPDATE items SET text_refs = NULL WHERE rowid = new.rowid;
    END`,
];

// Columns of the module state that moved out of settings and of the set-based loaders (src/data/<module>). Old keys stay
// next to the new ones: a re-keyed table keeps its old key columns until the code that reads them is gone.
const STATE_COLUMNS: [table: string, column: string, type: string][] = [
  // Webhook-first sync: delivery health, the backstop poll and GitHub's delivery list (src/mirror.ts pollReason).
  ["sync_state", "webhook_at", "TEXT"],
  ["sync_state", "webhook_started_at", "TEXT"],
  ["sync_state", "polled_at", "TEXT"],
  ["sync_state", "poll_missed_at", "TEXT"],
  ["sync_state", "poll_missed", "TEXT"],
  ["sync_state", "deliveries_checked_at", "TEXT"],
  ["sync_state", "deliveries_failed_at", "TEXT"],
  // When a sync request's CI wait started: the CI wait cap counts from it, NULL meaning requested_at (src/data/mirror/sync.ts loadSyncRequests).
  ["sync_requests", "first_at", "TEXT"],
  // How a Discord link was made: code (dashboard link code) or verify (the public /verify pages).
  ["discord_links", "source", "TEXT NOT NULL DEFAULT 'code'"],
  // Statements, round trips and database time of a job, and the effects (GitHub writes, model calls, builds) it made.
  ["jobs", "db_statements", "INTEGER"],
  ["jobs", "db_round_trips", "INTEGER"],
  ["jobs", "db_ms", "INTEGER"],
  ["jobs", "effects", "INTEGER"],
  // The job's statements by call site, over all its runs: a JSON array of { site, statements, roundTrips, rows, ms }, the top
  // sites by round trips and the rest as one "other" entry, adding up to db_statements (src/data/jobs/db-sites.ts).
  ["jobs", "db_sites", "TEXT"],
  // A path's minute (src/db/path-meter.ts): the units its rounds handled, the p95 and the oldest of their queue ages, and for
  // `process:<role>` rows the event-loop use (per mille) and an idle round trip; schema.sql says what each holds.
  ["db_stats", "units", "INTEGER NOT NULL DEFAULT 0"],
  ["db_stats", "queue_p95_ms", "INTEGER NOT NULL DEFAULT 0"],
  ["db_stats", "queue_oldest_ms", "INTEGER NOT NULL DEFAULT 0"],
  ["db_stats", "loop_use", "INTEGER NOT NULL DEFAULT 0"],
  ["db_stats", "idle_rtt_ms", "INTEGER NOT NULL DEFAULT 0"],
  // A step's daily-limit reset (copied from limit_reset_at:<step>); limit_set 0: the row only records a reset and the step's default limit applies.
  ["stage_limits", "reset_at", "TEXT"],
  ["stage_limits", "limit_set", "INTEGER NOT NULL DEFAULT 1"],
  // Duplicate groups keyed by their own id (`<repo>:dupegroup:<lowest member>`, the value decision_id holds), not by a decision.
  ["dupe_groups", "id", "TEXT"],
  ["dupe_group_items", "group_id", "TEXT"],
  // The repo of a batch member, from its batch.
  ["merge_batch_prs", "repo", "TEXT"],
  // 1: the member entered its merge train car through AutoCraft's conflict resolution (resolutions), not its head alone.
  ["merge_batch_prs", "resolved", "INTEGER NOT NULL DEFAULT 0"],
  // The lowest (repo, number) of a model call's items.
  ["agent_runs", "first_repo", "TEXT"],
  ["agent_runs", "first_number", "INTEGER"],
  // The Task Runner credential whose lease ran the call (user-local mode), so the Agents page filters by runner.
  ["agent_runs", "token_id", "INTEGER"],
  // A default-branch head's last result (red, green or optional), kept while a rerun of its checks runs (mainci/classify.ts derive).
  ["main_ci", "settled_state", "TEXT"],
  // A Task Runner's idle claim and machine, kept with its status row (copied from mcp_tokens).
  ["remote_helpers", "idle_claim_at", "INTEGER"],
  ["remote_helpers", "idle_tiers", "TEXT"],
  ["remote_helpers", "idle_repos", "TEXT"],
  ["remote_helpers", "machine", "TEXT"],
  // A statement that is never a memory candidate: AutoCraft's own post.
  ["owner_statements", "ignored", "INTEGER NOT NULL DEFAULT 0"],
  // A workflow alert's workflow and recommendation time (decision_id `wf:<workflow_id>:<rec_at>`).
  ["discord_alert_msgs", "workflow_id", "INTEGER"],
  ["discord_alert_msgs", "rec_at", "TEXT"],
  // The model that wrote a question's answer, named in the answer's note line.
  ["github_commands", "model", "TEXT"],
  // When a person's turn was answered or failed: a question's lost answer is swept a while after it.
  ["conversation_turns", "ended_at", "TEXT"],
  // Review calls at the fail head that ended without a reply (a lost Task Runner, an outage): counted apart from the model's failures.
  ["review_state", "lost_count", "INTEGER NOT NULL DEFAULT 0"],
  ["review_state", "lost_at", "TEXT"],
  // Pre-merge review calls in a row at the head that ended without a reply: they use no try.
  ["premerge_reviews", "lost", "INTEGER NOT NULL DEFAULT 0"],
  // Runs of the verification of the head made over an errored one: AutoCraft's own retries of an error.
  ["verifications", "errors", "INTEGER NOT NULL DEFAULT 0"],
  // The diff size cap a too-large review hold was made under: a higher cap reviews the head again.
  ["opus_reviews", "size_cap", "INTEGER"],
  // The fix session turn (fix_session_turns.id) that wrote a step's stored patch: lint findings go back to that turn's session.
  ["fixups", "session_turn", "INTEGER"],
  ["ci_fixes", "session_turn", "INTEGER"],
  ["conflict_merges", "session_turn", "INTEGER"],
  ["security_fix_rounds", "session_turn", "INTEGER"],
  ["main_fixes", "session_turn", "INTEGER"],
  // Whether a fix session turn's task was a quiet one: a turn whose quiet differs from the last one starts a fresh harness session.
  ["fix_session_turns", "quiet", "INTEGER NOT NULL DEFAULT 0"],
  // JSON {kind, question, options}: the one question a review leaves to a person (null: none, and `sure` / `unsure` says so).
  ["opus_reviews", "decision", "TEXT"],
  ["opus_review_history", "decision", "TEXT"],
  ["premerge_reviews", "decision", "TEXT"],
  // JSON [{doubt, tried}]: correctness questions a review could not settle, filed as follow-ups when a PR approved for merge merges.
  ["opus_reviews", "doubts", "TEXT"],
  ["opus_review_history", "doubts", "TEXT"],
  ["premerge_reviews", "doubts", "TEXT"],
  // When a history row's unsure no longer sticks to its head: set once for the unsure reviews of the old rules that were reviewed again.
  ["opus_review_history", "lifted_at", "TEXT"],
  // JSON Ignored[]: a person's `ignore`s, the links the PR goes on without (src/item/contract.ts ItemRow.ignored).
  ["item_state", "ignored", "TEXT NOT NULL DEFAULT '[]'"],
  // What follows the item's next review without asking: 'fix-up' or 'implement' (src/item/contract.ts ItemRow.afterReview).
  ["item_state", "after_review", "TEXT"],
  // JSON MergeHeld: a fresh PR kept from merging directly while a car lands (src/item/contract.ts ItemRow.mergeHeld).
  ["item_state", "merge_held", "TEXT"],
  // JSON UpdateFirst: the goal work a person set after their `update`, waiting for its merge or held when it will not come (src/item/contract.ts ItemRow.updateFirst).
  ["item_state", "update_first", "TEXT"],
  // JSON Carry: a fork's PR AutoCraft carries to a pull request of its own (src/item/contract.ts ItemRow.carry).
  ["item_state", "carry", "TEXT"],
  // JSON CarriedFrom: the PR a carrying PR carries, and its author (src/item/contract.ts ItemRow.carriedFrom).
  ["item_state", "carried_from", "TEXT"],
  // The head a person's start and merge approval were given at (src/item/contract.ts By.head); a carry needs it at the carried head.
  ["item_state", "started_head", "TEXT"],
  ["item_state", "approved_head", "TEXT"],
  // JSON DroppedWork[]: a person's asked work that did not run on an item approved for merge (src/item/contract.ts ItemRow.droppedWork).
  ["item_state", "dropped_work", "TEXT"],
  // 1 while the row's weight is the automatic rule's default, not a number a person gave (src/item/contract.ts ItemRow.weightAuto).
  ["item_state", "weight_auto", "INTEGER NOT NULL DEFAULT 0"],
  // 1 when a person's `weight` command set the row's weight, so the automatic rule keeps it (src/item/contract.ts ItemRow.weightGiven).
  ["item_state", "weight_given", "INTEGER NOT NULL DEFAULT 0"],
  // JSON ItemKey[]: the items a person's `after #N` holds the item's work behind until they land (src/item/contract.ts ItemRow.after).
  ["item_state", "after_items", "TEXT NOT NULL DEFAULT '[]'"],
  // 1 for a dependency the item's text states on a line of its own (`Depends on #N`, src/deps/text.ts holdRefs): its work holds
  // until the other item lands, not only its merge.
  ["item_links", "hold", "INTEGER NOT NULL DEFAULT 0"],
  // Whose fault a run's failure was: 'own' for AutoCraft's own (FaultEnd, FailedEnd.own), null otherwise.
  ["task_runs", "fault", "TEXT"],
  // The lane a call runs on: 'interactive' on its user's Interactive slots (CallLane), null in the ordinary slots.
  ["remote_calls", "lane", "TEXT"],
  // When AutoCraft last had the failed runs of the stored head rerun (src/effects/outbox.ts): the first read after it ends the rerun in flight.
  ["pr_checks", "rerun_at", "TEXT"],
  // The person whose own Task Runners take an unbound call when no shared runner has room for it (NewCall.fallbackLogin).
  ["remote_calls", "fallback_login", "TEXT COLLATE NOCASE"],
  // Whether the Task Runner runs an interactive lane, as its status reports it (HelperStatus.interactiveLane); NULL: not reported.
  ["remote_helpers", "interactive_lane", "INTEGER"],
  // The Task Runner's Max calls at once (1 to 64; NULL: DEFAULT_MAX_CALLS), set on the Connect page (src/remote/max-calls.ts).
  ["remote_helpers", "max_calls", "INTEGER"],
  // Each writer's latest review of a PR, from the mirror's sync or the landing's live read, and the last failed live read.
  ["review_gates", "reviews", "TEXT"],
  ["review_gates", "failed_at", "TEXT"],
  // The jobs of its task that ended while a run was open and left it to the task's next job (takeOverRun): past RUN_TAKEOVERS_MAX the next job loses it.
  ["task_runs", "job_ends", "INTEGER NOT NULL DEFAULT 0"],
  // When an outbox run's claim of a pending effect ends (src/effects/outbox.ts): while it holds, the item's later effects wait.
  ["effects", "leased_until", "TEXT"],
  // A parked job (state `waiting`, src/runner/park.ts): the keys whose events wake it (`|call:5|task:9|`), the time the runner
  // tick wakes it anyway, and how many times it parked (each park is also a resume: `resumes` counts it).
  ["jobs", "wake_key", "TEXT"],
  ["jobs", "wake_at", "TEXT"],
  ["jobs", "waits", "INTEGER NOT NULL DEFAULT 0"],
  // The workspace a task run requested (src/task/session.ts), noted at the request so the run's next job (after a park or a
  // restart) goes on in it while it starts; workspace_id stays the workspace the run works in once it is ready.
  ["task_runs", "requested_workspace_id", "TEXT"],
  // The process running a workspace call (src/build/holder.ts, `<machine>:<pid>`): a takeover takes only rows whose holder exited.
  ["workspace_calls", "held_by", "TEXT"],
  // A gate build task's input (src/build/tasks.ts inputKeyOf): a run that asks again for the same input gets this task back.
  ["build_tasks", "input_key", "TEXT"],
  // The task run stage that read a gate build task's result (src/task/build-check.ts, `<run id>/<stage>`): only that stage,
  // resumed, gets the ended task back.
  ["build_tasks", "read_by", "TEXT"],
  // A running job's lease (src/data/jobs/leases.ts): the process that runs it (`<machine>:<pid>`, src/build/holder.ts), the time it
  // holds it until unless renewed, and the claim number each claim raises, so a holder whose lease was taken over can tell.
  ["jobs", "held_by", "TEXT"],
  ["jobs", "held_until", "TEXT"],
  ["jobs", "hold_epoch", "INTEGER NOT NULL DEFAULT 0"],
  // A discord.* call's repos that need write permission (src/remote/calls.ts enqueueCall): the private repos its data comes from, a
  // JSON list; NULL: its items' repos and its job's repo (data/runners callRepos).
  ["remote_calls", "repos", "TEXT"],
  // The scheduler's score of a queued call's and a requested workspace's task (src/sched/pass.ts); NULL: no task.
  ["remote_calls", "sched_score", "REAL"],
  ["workspaces", "sched_score", "REAL"],
  // whether the latest lease could be steered (Claim.steer of a protocol 6 claude claim from a helper of 1.16.2 (STEER_HELPER, src/remote/calls.ts) or newer, on a call with stream-json output; lease ends leave it as it was, so read it only while state is leased): its heartbeats carry steer messages (remote_steers).
  ["remote_calls", "steer", "INTEGER NOT NULL DEFAULT 0"],
  // Why a merge train car of one rides alone (src/merge/train/risk.ts aloneText): its PR was flagged risky when it was packed; null: not so.
  ["merge_batches", "alone", "TEXT"],
  // The workspace pool size the launcher last derived from cluster capacity (src/build/workspace-launch.ts); NULL: workspaceSlots.
  ["build_envs", "reported_workspace_slots", "INTEGER"],
  // When a read of the PR's checks last showed CI starting at the stored head (src/github/pr-checks.ts ciStartedIn): the head
  // changed, a check turned pending or started to run, the set of checks changed, or waiting runs were approved. NULL: no read
  // showed it since the column was added. The settle bound of the item's CI wait counts from it (CiFacts.held).
  ["pr_checks", "ci_started_at", "TEXT"],
  // The default-branch head an update run pinned, which later executions of the open run merge again while the branch holds it (src/task/kinds/update.ts).
  ["task_runs", "merged_default", "TEXT"],
  // The saved-state version (src/runner/saved-state.ts) of the build that last parked the job or handed it over because its saved
  // state was newer than that build: a build older than it does not claim the job. NULL: written before versioning.
  ["jobs", "saved_version", "INTEGER"],
  // The saved-state version a journal stage's data and result were written in (src/data/task/stages.ts).
  ["task_run_stages", "version", "INTEGER NOT NULL DEFAULT 1"],
  // A job the runner dispatched to the job workers (src/data/jobs/queue.ts dispatchJobs, under job_host `workers`): when it became
  // claimable (its dispatch, or the wake or resume that queued it again), and its place in the runner's start order, which the
  // workers claim by. NULL: not dispatched; a job worker claims only dispatched jobs.
  ["jobs", "dispatched_at", "TEXT"],
  ["jobs", "dispatch_rank", "INTEGER"],
  // Since when a job worker's event-loop delay or memory has been at or over its limit (src/jobworker/main.ts); NULL: under both.
  ["job_workers", "over_since", "TEXT"],
  // The reference folders whose shingle rebuild keeps failing in that job worker's process, as JSON (src/reference-lint.ts referenceRebuildFailures); NULL: none.
  ["job_workers", "reference_failing", "TEXT"],
  // JSON HeadLeft: a run found the PR's live head moved while the mirror still showed the old one (src/item/contract.ts ItemRow.headLeft).
  ["item_state", "head_left", "TEXT"],
  // The pull request head in the mirror when a Discord thread's post was written (src/discord/results.ts); '' for an issue or a post before the column.
  ["discord_follow_posts", "head", "TEXT NOT NULL DEFAULT ''"],
  // 1 for a turn of an item session (its bundle's itemSession), set when the call is queued, so the queue load reads no bundle.
  ["remote_calls", "item_session", "INTEGER NOT NULL DEFAULT 0"],
  // JSON MergeQueued: the head a PR held out of the merge queue only by a merge pause or unread pins was queued at
  // (src/item/contract.ts ItemRow.mergePaused).
  ["item_state", "merge_paused", "TEXT"],
  // What the failing checks' logs a ci-fix run's session was given showed (src/task/kinds/ci-fix.ts), which a resumed run that
  // goes on in the workspace holding them takes: JSON, the checks with no readable log (unreadChecks), or JSON null when a log was
  // read. A session started again with logs read afresh records those. SQL NULL: nothing recorded (no such read, or a run started
  // before the column).
  ["task_runs", "no_log_checks", "TEXT"],
  // When a person last asked for a plain issue review, investigated before or not; `investigate` clears it (src/item/contract.ts ItemRow.reviewAskedAt).
  ["item_state", "review_asked_at", "TEXT"],
  // When a merge train car's first refused rerun of its failed jobs was taken back (src/merge/train/ci.ts rerunFailed): the
  // refusal bound counts from it. NULL: none refused, or a rerun started or counts as used since.
  ["merge_batches", "rerun_refused_at", "TEXT"],
  // An inbox event's identity (src/data/item/inbox-key.ts): one row per event, so a retry or a resend updates its row. NULL only on a
  // row an older release stored, which the migration keys (src/db/inbox-keys.ts).
  ["item_event_inbox", "event_key", "TEXT"],
  // A re-check event the inbox drain applies in parts (src/item/events.ts drainInbox): the id (`repo#number`) of the last item it
  // tried, after which the next part goes on. NULL: none tried yet.
  ["item_event_inbox", "resume_after", "TEXT"],
  // Restricted Task Runners (src/remote/restricted.ts): a runner credential a Discord member connected from an allowed channel, with
  // no agent, answering or command scope, that leases only the reviews its owner started from a review channel. `discord_user` is the
  // keyed hash of the Discord user who connected it.
  ["mcp_tokens", "restricted", "INTEGER NOT NULL DEFAULT 0"],
  ["mcp_tokens", "discord_user", "TEXT"],
  // The Discord server a restricted Task Runner was connected on and the roles its member held there then (" id id "): the runner
  // ends when the server stops allowing them (src/remote/restricted.ts removeUnqualified).
  ["mcp_tokens", "discord_guild", "TEXT"],
  ["mcp_tokens", "discord_roles", "TEXT"],
  // A restricted Task Runner's Discord user id, sealed with the Discord key: the periodic member check reads the member's roles with it.
  ["mcp_tokens", "discord_user_sealed", "TEXT"],
  // A channel where `/autocraft runner connect` and `setup` are allowed (a thread counts under its parent's).
  ["discord_channels", "runner", "INTEGER NOT NULL DEFAULT 0"],
  // A review that ran (or runs) on its starter's restricted Task Runner: its result is not used for any decision.
  ["tasks", "restricted", "INTEGER NOT NULL DEFAULT 0"],
  // A try that ran on its starter's restricted Task Runner: its error is that runner's own text, which the self-eval does not read.
  ["task_runs", "restricted", "INTEGER NOT NULL DEFAULT 0"],
  // A call of a restricted review's run: only then may a restricted Task Runner lease it.
  ["remote_calls", "restricted", "INTEGER NOT NULL DEFAULT 0"],
  // 0 for a review-channel review that went to the poster's own restricted Task Runner: not counted against the daily limit.
  ["discord_review_starts", "shared", "INTEGER NOT NULL DEFAULT 1"],
  // What a /verify flow is for: 'runner', a restricted Task Runner's posting authorization (/verify/runner); NULL: the contributor role.
  ["discord_verify_flows", "purpose", "TEXT"],
  // A job's items and acted when its current run began: a resume or a park carries the earlier runs' counts into the next run, so
  // the run's own progress is what it added (src/runner/retry-on.ts progressThisRun). NULL: its first run.
  ["jobs", "items_before", "INTEGER"],
  ["jobs", "acted_before", "INTEGER"],
];

const STATE_INDEXES = [
  "CREATE UNIQUE INDEX IF NOT EXISTS main.dupe_groups_id ON dupe_groups(id)",
  "CREATE UNIQUE INDEX IF NOT EXISTS main.dupe_group_items_group ON dupe_group_items(group_id, number)",
  "CREATE INDEX IF NOT EXISTS main.merge_batch_prs_item ON merge_batch_prs(repo, number, head_oid)",
  "CREATE UNIQUE INDEX IF NOT EXISTS main.discord_alert_msgs_workflow ON discord_alert_msgs(user_hash, workflow_id, rec_at)",
  "CREATE INDEX IF NOT EXISTS main.fixups_operator_fix ON fixups(operator_fix) WHERE operator_fix IS NOT NULL",
  "CREATE INDEX IF NOT EXISTS main.ci_fixes_lint_task ON ci_fixes(lint_task) WHERE lint_task IS NOT NULL",
  "CREATE INDEX IF NOT EXISTS main.conflict_merges_lint_task ON conflict_merges(lint_task) WHERE lint_task IS NOT NULL",
  // The calls that ended lately (the live board's workers), and a repo's newest calls (the activity feed of one repo).
  "CREATE INDEX IF NOT EXISTS main.agent_runs_ended ON agent_runs(ended_at)",
  "CREATE INDEX IF NOT EXISTS main.agent_runs_first ON agent_runs(first_repo, started_at)",
  // One Task Runner's or one person's calls, newest first (the Agents page's runner and person filters).
  "CREATE INDEX IF NOT EXISTS main.agent_runs_token ON agent_runs(token_id, id) WHERE token_id IS NOT NULL",
  "CREATE INDEX IF NOT EXISTS main.agent_runs_login ON agent_runs(user_login, id) WHERE user_login IS NOT NULL",
  // The implementation a PR belongs to.
  "CREATE INDEX IF NOT EXISTS main.implementations_pr ON implementations(repo, pr_number) WHERE pr_number IS NOT NULL",
  // The implement workflows linked to a PR.
  "CREATE INDEX IF NOT EXISTS main.item_workflows_pr ON item_workflows(repo, pr_number) WHERE pr_number IS NOT NULL",
  // One active pre-approved merge leg per PR: a second one is refused by the insert.
  "CREATE UNIQUE INDEX IF NOT EXISTS main.preapprovals_active ON preapprovals(repo, number) WHERE state IN ('fixup', 'review', 'ci', 'queued')",
  // The runs that ended on AutoCraft's own fault (the health of `harness`): fault 'own', or layer 'harness' alone from a release
  // before the fault column.
  "CREATE INDEX IF NOT EXISTS main.task_runs_fault ON task_runs(ended_at) WHERE fault IS NOT NULL",
  "CREATE INDEX IF NOT EXISTS main.task_runs_layer_harness ON task_runs(id) WHERE layer = 'harness'",
  // A gate build task's earlier tasks of the same input (createTaskOnce), and at most one open task per input.
  "CREATE INDEX IF NOT EXISTS main.build_tasks_input ON build_tasks(input_key, id) WHERE input_key IS NOT NULL",
  "CREATE UNIQUE INDEX IF NOT EXISTS main.build_tasks_input_open ON build_tasks(input_key) WHERE input_key IS NOT NULL AND state IN ('queued', 'claimed', 'running')",
  // The running jobs whose lease ran out (src/data/jobs/leases.ts expiredHolds).
  "CREATE INDEX IF NOT EXISTS main.jobs_held_until ON jobs(held_until) WHERE state = 'running'",
  // The dispatched jobs no worker has claimed yet, in the order the workers claim them (src/data/jobs/queue.ts claimReady).
  "CREATE INDEX IF NOT EXISTS main.jobs_dispatched ON jobs(dispatch_rank, id) WHERE state = 'queued' AND dispatched_at IS NOT NULL",
  // The tasks finished in the last day (the Overview count): the finished ones are a small part of the table.
  "CREATE INDEX IF NOT EXISTS main.tasks_done_ended ON tasks(ended_at) WHERE state = 'done'",
  // One inbox row per event (src/data/item/inbox.ts addInbox inserts or finds it by its key).
  "CREATE UNIQUE INDEX IF NOT EXISTS main.item_event_inbox_key ON item_event_inbox(event_key)",
  // One restricted Task Runner per login (src/data/access/tokens.ts approveRunnerLoginRestricted inserts on conflict do nothing).
  "CREATE UNIQUE INDEX IF NOT EXISTS main.mcp_tokens_restricted_runner ON mcp_tokens(login) WHERE restricted = 1 AND kind = 'runner'",
];

// Columns added to existing tables after their first release. CREATE TABLE IF NOT EXISTS leaves an older table as it was, so these are added here.
export const ADDED_COLUMNS: [table: string, column: string, type: string][] = [...BASE_COLUMNS, ...STATE_COLUMNS];
// Indexes on added columns: they can only be created once the column exists.
export const ADDED_INDEXES: string[] = [...BASE_INDEXES, ...STATE_INDEXES];

// Columns removed after their first release.
export const DROPPED_COLUMNS: [table: string, column: string][] = [
  ["classifications", "topics"], ["classifications", "area"], ["mcp_tokens", "cooloff_until"],
  // Link refresh markers: links are found by the mirror, on its events (src/deps/links.ts).
  ["pr_deps", "linked_head"], ["pr_deps", "linked_body"], ["pr_deps", "linked_at"],
  ["item_event_inbox", "linked_head"], ["item_event_inbox", "linked_body"], ["item_event_inbox", "linked_at"],
  // An autorepin's upstream is its task's trigger (TaskTrigger.upstream), not a link row.
  ["item_links", "task_id"],
  // Builds from agents run on their workspaces (src/build/agent-workspaces.ts), not as build tasks.
  ["build_tasks", "started_by"],
];

/** Appends the stored review rows that the history does not hold yet. */
export const HISTORY_COPY_SQL = `INSERT INTO main.opus_review_history (repo, number, head_oid, at, model, mode, verdict, sure, reason, risks, fixes, summary, why, public_review, claims, blocked_by, decision, doubts, trigger, job_id)
  SELECT repo, number, head_oid, at, model, mode, verdict, sure, reason, risks, fixes, summary, why, public_review, claims, blocked_by, decision, doubts, NULL, NULL FROM main.opus_reviews o
  WHERE NOT EXISTS (SELECT 1 FROM main.opus_review_history h WHERE h.repo = o.repo AND h.number = o.number AND h.head_oid = o.head_oid AND h.at = o.at)`;

// Bump when migrateValues() or backfill() change what they do.
const MIGRATION_VERSION = 38;

// Rows written before their column existed.
function backfill(db: DatabaseSync): void {
  // Commits the pipeline pushed to its own branches before own_commits existed, from their audit rows (the repo is the target's prefix).
  db.exec(`INSERT OR IGNORE INTO main.own_commits (repo, sha, action, at)
    SELECT CASE WHEN instr(target, '#') > 0 THEN substr(target, 1, instr(target, '#') - 1) ELSE substr(target, 1, instr(target, ':') - 1) END,
      json_extract(details, '$.commit'), action, at FROM main.audit
    WHERE action IN ('fixissue-push', 'main-fix-push', 'security-land-push', 'security-advisory-push', 'batch-push')
      AND json_valid(details) AND json_extract(details, '$.commit') IS NOT NULL AND json_extract(details, '$.state') = 'done'
      AND (instr(target, '#') > 0 OR instr(target, ':') > 0)`);
  // Overrides given before their account was stored belong to the account the login's history is bound to; without one an allow counts for nobody.
  db.exec(`UPDATE main.whitelist_overrides SET github_id = (SELECT a.id FROM main.author_ids a WHERE a.login = whitelist_overrides.login COLLATE NOCASE AND a.id > 0)
    WHERE github_id IS NULL`);
  // Repos whose work rows outlive their tracking: the list is maintained by a trigger from here on.
  db.exec(`INSERT OR IGNORE INTO main.ever_tracked_repos (name)
    SELECT name FROM main.tracked_repos
    UNION SELECT DISTINCT repo FROM main.jobs WHERE repo IS NOT NULL
    UNION SELECT DISTINCT repo FROM main.build_tasks
    UNION SELECT DISTINCT repo FROM main.merges
    UNION SELECT DISTINCT repo FROM main.agent_run_items
    UNION SELECT DISTINCT repo FROM main.main_ci
    UNION SELECT DISTINCT repo FROM main.merge_batches`);
  // Security scans record under `(security):<repo>`: the repo is the name after the prefix.
  db.exec(`INSERT OR IGNORE INTO main.ever_tracked_repos (name)
    SELECT substr(name, 12) FROM main.ever_tracked_repos WHERE name LIKE '(security):%' AND length(name) > 11`);
  db.exec("DELETE FROM main.ever_tracked_repos WHERE name LIKE '(security):%'");
  // The GitHub identity is one instance-wide setting; per-repo rows no longer mean anything.
  db.prepare("DELETE FROM main.settings WHERE key LIKE 'repo_identity:%'").run();
  // Reviews stored before the base branch was recorded count as read against the PR's base at the upgrade. Once only: a row
  // stored later without a base keeps meaning the default branch.
  if (!db.prepare("SELECT 1 FROM main.settings WHERE key = 'review_base_backfilled'").get()) {
    db.exec(`UPDATE main.opus_reviews SET base_ref = (SELECT i.base_ref FROM main.items i WHERE i.repo = opus_reviews.repo AND i.number = opus_reviews.number)
      WHERE base_ref IS NULL`);
    db.exec("INSERT OR IGNORE INTO main.settings (key, value) VALUES ('review_base_backfilled', '1')");
  }
  splitRunnerTokens(db);
  featuresRepoOnlySqlite(db);
  backfillRefusalsSqlite(db);
  backfillRunTokensSqlite(db);
  backfillItemSessionsSqlite(db);
  sonarOptionalSqlite(db);
  sonarPrefixSqlite(db);
  repoSwitchSqlite(db);
  switchOffUnapprovedSqlite(db);
  runsRecheckSqlite(db);
  ownersExplicitSqlite(db);
  linksOnRowsSqlite(db);
  weightAutoSqlite(db);
  workspacesOffSqlite(db);
  passRecordsEndedSqlite(db);
  inboxKeysSqlite(db);
  // Reviews made before snapshots existed count as having read everything up to now: no wave of re-reviews.
  const now = new Date().toISOString();
  db.prepare("UPDATE main.opus_reviews SET seen_at = ? WHERE seen_at IS NULL").run(now);
  // Bot comments never count as new discussion; rows stored while they did are recomputed (a bot whose login is on no list is fixed when its PR next changes, or by `sync --full`).
  const bots = (db.prepare("SELECT DISTINCT author FROM main.comments WHERE counted = 1 AND author IS NOT NULL").all() as { author: string }[]).map((r) => r.author).filter(isBotLogin);
  for (const a of bots) db.prepare("UPDATE main.comments SET counted = 0 WHERE counted = 1 AND author = ?").run(a);
  // Comments that only command another bot are no discussion either.
  for (const r of db.prepare("SELECT id, body FROM main.comments WHERE counted = 1 AND body LIKE '@%' AND body NOT LIKE '%' || char(10) || '%'").all() as { id: string; body: string }[]) {
    if (isBotCommand(r.body)) db.prepare("UPDATE main.comments SET counted = 0 WHERE id = ?").run(r.id);
  }
  // The history starts with the stored rows, so an unsure review made before it existed is not lost by a re-review.
  db.exec(HISTORY_COPY_SQL);
  db.exec("UPDATE main.jobs SET repo = json_extract(params, '$.repo') WHERE repo IS NULL AND json_valid(params) AND json_type(params, '$.repo') = 'text'");
  // Jev's stored flags follow the yes thresholds of src/classify/parse.ts; only rows whose flags differ are written.
  db.prepare(`UPDATE main.classifications SET flags = CASE
      WHEN json_extract(probs, '$.security') >= :sec AND json_extract(probs, '$.needs_decision') >= :nd THEN '["security","needs decision"]'
      WHEN json_extract(probs, '$.security') >= :sec THEN '["security"]'
      WHEN json_extract(probs, '$.needs_decision') >= :nd THEN '["needs decision"]'
      ELSE '[]' END
    WHERE classifier = 'jev' AND json_valid(probs) AND json_type(probs, '$.security') IN ('integer', 'real') AND json_type(probs, '$.needs_decision') IN ('integer', 'real')
      AND flags IS NOT CASE
      WHEN json_extract(probs, '$.security') >= :sec AND json_extract(probs, '$.needs_decision') >= :nd THEN '["security","needs decision"]'
      WHEN json_extract(probs, '$.security') >= :sec THEN '["security"]'
      WHEN json_extract(probs, '$.needs_decision') >= :nd THEN '["needs decision"]'
      ELSE '[]' END`).run({ sec: JEV_SECURITY_YES, nd: JEV_NEEDS_DECISION_YES });
}

/**
 * Tokens from before the MCP Connector / Task Runner split: a token that may run tasks and that a helper used (a status row,
 * an idle claim, or a lease) becomes a runner; the others become connectors. `can_run` then mirrors the kind. Once only.
 */
export function splitRunnerTokens(db: DatabaseSync): void {
  if (db.prepare("SELECT 1 FROM main.settings WHERE key = 'runner_tokens_split'").get()) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    if (!db.prepare("SELECT 1 FROM main.settings WHERE key = 'runner_tokens_split'").get()) {
      const used = `t.idle_claim_at IS NOT NULL OR EXISTS (SELECT 1 FROM main.remote_helpers h WHERE h.token_id = t.id)
        OR t.id IN (SELECT token_id FROM main.remote_calls WHERE token_id IS NOT NULL)`;
      const changed = db.prepare(`SELECT t.id, t.login, t.label, CASE WHEN ${used} THEN 'runner' ELSE 'connector' END AS kind
        FROM main.mcp_tokens t WHERE t.can_run = 1 AND t.kind = 'connector'`).all() as { id: number; login: string; label: string | null; kind: string }[];
      const at = new Date().toISOString();
      const set = db.prepare("UPDATE main.mcp_tokens SET kind = ?, can_run = ? WHERE id = ?");
      const log = db.prepare("INSERT INTO main.audit (at, login, action, target, details) VALUES (?, 'migration', 'runner-migrate', ?, ?)");
      for (const t of changed) {
        set.run(t.kind, t.kind === "runner" ? 1 : 0, t.id);
        log.run(at, t.login, JSON.stringify({ id: Number(t.id), ...(t.label !== null && { label: t.label }), kind: t.kind }));
      }
      db.exec("INSERT INTO main.settings (key, value) VALUES ('runner_tokens_split', '1')");
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

function addColumns(db: DatabaseSync): void {
  const have = new Map<string, Set<string>>();
  for (const [table, column, type] of ADDED_COLUMNS) {
    let cols = have.get(table);
    if (!cols) {
      cols = new Set((db.prepare(`PRAGMA main.table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
      have.set(table, cols);
    }
    if (!cols.has(column)) db.exec(`ALTER TABLE main.${table} ADD COLUMN ${column} ${type}`);
  }
}

function dropColumns(db: DatabaseSync): void {
  for (const [table, column] of DROPPED_COLUMNS) {
    const cols = (db.prepare(`PRAGMA main.table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
    if (!cols.includes(column)) continue;
    // The live-change triggers name the column, and change-log triggers on any table may read it; connect() recreates them after this.
    for (const t of db.prepare("SELECT name FROM main.sqlite_master WHERE type = 'trigger' AND ((tbl_name = ? AND name LIKE 'live\\_%' ESCAPE '\\') OR name LIKE 'plan\\_%' ESCAPE '\\')").all(table) as { name: string }[]) db.exec(`DROP TRIGGER main.${t.name}`);
    db.exec(`ALTER TABLE main.${table} DROP COLUMN ${column}`);
  }
}

// Values renamed after their first release, rewritten on every connect.
function migrateValues(db: DatabaseSync): void {
  // A bot login stored as the pipeline account (learnt through app-token reads) is wrong; the box account is learnt again.
  db.exec("DELETE FROM main.settings WHERE key = 'pipeline_login' AND value LIKE '%[bot]'");
  // An account-id error that a later successful pass superseded (passes before the error was cleared on success left it behind).
  db.exec(`DELETE FROM main.settings WHERE key = 'author_ids_error' AND substr(value, 1, instr(value || ' ', ' ') - 1)
    <= (SELECT value FROM main.settings WHERE key = 'author_ids_backfilled')`);
  // A new duplicate cut-off applies to every item, so each one is scanned again at it.
  const cut = String(SIM_THRESHOLD);
  const scannedAt = () => (db.prepare("SELECT value FROM main.settings WHERE key = 'dupes_scan_threshold'").get() as { value: string } | undefined)?.value;
  if (scannedAt() !== cut) {
    db.exec("BEGIN IMMEDIATE");
    if (scannedAt() !== cut) {
      db.exec("DELETE FROM main.duplicate_scans");
      db.prepare("INSERT INTO main.settings (key, value) VALUES ('dupes_scan_threshold', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(cut);
    }
    db.exec("COMMIT");
  }
  // The mention flag for the pipeline login and app slugs the comments were last flagged for.
  const settingOf = (key: string) => (db.prepare("SELECT value FROM main.settings WHERE key = ?").get(key) as { value: string } | undefined)?.value;
  const names = JSON.stringify(namesOf(settingOf("pipeline_login"), parseSlugs(settingOf(SLUGS_KEY)), null, settingOf(MENTION_KEY) || null));
  const built = (db.prepare("SELECT value FROM main.settings WHERE key = 'mentions_built'").get() as { value: string } | undefined)?.value ?? "";
  if (names !== built) {
    db.exec("BEGIN IMMEDIATE");
    db.prepare("UPDATE main.comments SET mentions_pipeline = body IS NOT NULL AND EXISTS (SELECT 1 FROM json_each(?) j WHERE j.value <> '' AND instr(lower(body), lower('@' || j.value)) > 0)").run(names);
    db.prepare("INSERT INTO main.settings (key, value) VALUES ('mentions_built', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(names);
    db.exec("COMMIT");
  }
  // Looked up first: an UPDATE that changes nothing still takes the write lock.
  if (db.prepare("SELECT 1 FROM main.access WHERE role = 'admin'").get())db.exec("UPDATE main.access SET role = 'operator' WHERE role = 'admin'");
  // Priority rows written with the impact names (critical, high, normal, low) become levels.
  const OLD = "('critical', 'high', 'normal', 'low')";
  if (db.prepare(`SELECT 1 FROM main.item_priority WHERE impact IN ${OLD} OR jev_impact IN ${OLD} OR haiku_impact IN ${OLD} LIMIT 1`).get()) {
    const lv = (c: string) => `CASE ${c} WHEN 'critical' THEN 'P0' WHEN 'high' THEN 'P1' WHEN 'normal' THEN 'P2' WHEN 'low' THEN 'P3' ELSE ${c} END`;
    db.exec(`UPDATE main.item_priority SET impact = ${lv("impact")}, jev_impact = ${lv("jev_impact")}, haiku_impact = ${lv("haiku_impact")}`);
  }
  // Carry-overs held because a file was over the size limit are queued again: large files are shown in part. A carry has only its own outcome.
  const OLD_CARRY_SIZE = "state = 'held' AND outcome LIKE 'too-large: % is over the 40000 character limit'";
  if (db.prepare(`SELECT 1 FROM main.dupe_carries WHERE ${OLD_CARRY_SIZE} LIMIT 1`).get()) db.exec(`UPDATE main.dupe_carries SET state = 'queued', outcome = 'retried: ' || outcome WHERE ${OLD_CARRY_SIZE}`);
  // Every tracked repo starts with SonarCloud's checks as optional, once: an operator's later removal stays.
  if (!db.prepare("SELECT 1 FROM main.settings WHERE key = 'optional_checks_seeded'").get()) {
    const put = db.prepare("INSERT OR IGNORE INTO main.settings (key, value) VALUES (?, ?)");
    for (const r of db.prepare("SELECT name FROM main.tracked_repos").all() as { name: string }[]) put.run(`optional_checks:${r.name}`, JSON.stringify(DEFAULT_OPTIONAL_CHECKS));
    put.run("optional_checks_seeded", new Date().toISOString());
  }
  // Whole-repo pilot entries became the repo's pipeline flag.
  const pilot = db.prepare("SELECT value FROM main.settings WHERE key = 'pilot_items'").get() as { value: string } | undefined;
  if (pilot) wholeRepoPilot(db, pilot.value);
  // The cross-check table, batch-size settings and review-batch stage limit of the removed first-pass review.
  if (db.prepare("SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = 'review_crosschecks'").get()) db.exec("DROP TABLE main.review_crosschecks");
  if (db.prepare("SELECT 1 FROM main.settings WHERE key LIKE 'review\\_batch\\_size:%' ESCAPE '\\' LIMIT 1").get()) db.exec("DELETE FROM main.settings WHERE key LIKE 'review\\_batch\\_size:%' ESCAPE '\\'");
  if (db.prepare("SELECT 1 FROM main.stage_limits WHERE step = 'review-batch'").get()) db.exec("DELETE FROM main.stage_limits WHERE step = 'review-batch'");
  // The retired batch_size repo setting: the merge train sizes its layers from the repo's ejection share. Rows from before the state
  // copy (src/db/state-copy.ts) are its input, so they go only once it ran.
  if (db.prepare(RETIRED_BATCH_SIZE_ROWS("main.")).get()) db.exec(RETIRED_BATCH_SIZE_DELETE("main."));
  // Failed-alone holds of the merge queue before the train become ejections, keeping their CI fixes.
  db.exec(FAILED_ALONE_EJECTIONS("main."));
  // The owner directions and their proposals, replaced by owner statements.
  db.exec("DROP TABLE IF EXISTS main.repo_directions; DROP TABLE IF EXISTS main.direction_proposals");
  db.prepare("DELETE FROM main.settings WHERE key = 'direction_proposals_since'").run();
  // A user's Max calls at once becomes each of their Task Runners' own.
  runnerMaxCallsSqlite(db);
  // The review takeover's days become hours.
  takeoverHoursSqlite(db);
  // Build environments that stored the old default priority class give each build pod its own.
  buildClassAutoSqlite(db);
  // Jev usage saved without a cost is priced from its input tokens.
  const JEV_UNPRICED = "model LIKE 'jev%' AND cost_usd IS NULL AND input_tokens IS NOT NULL";
  if (db.prepare(`SELECT 1 FROM main.token_usage WHERE ${JEV_UNPRICED} LIMIT 1`).get()) {
    db.prepare(`UPDATE main.token_usage SET cost_usd = input_tokens * ? WHERE ${JEV_UNPRICED}`).run(JEV_USD_PER_INPUT_TOKEN);
  }
}

function wholeRepoPilot(db: DatabaseSync, value: string): void {
  let items: unknown;
  try { items = JSON.parse(value); } catch { return; }
  if (!Array.isArray(items)) return;
  const whole = items.filter((x): x is string => typeof x === "string" && !x.includes("#"));
  if (!whole.length) return;
  const keep = items.filter((x) => !whole.includes(x as string));
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const r of whole) db.prepare("UPDATE main.tracked_repos SET pipeline = 1 WHERE name = ?").run(r);
    if (keep.length) db.prepare("UPDATE main.settings SET value = ? WHERE key = 'pilot_items'").run(JSON.stringify(keep));
    else db.exec("DELETE FROM main.settings WHERE key = 'pilot_items'");
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

// Fills the full-text tables once, for a database that had items before they existed.
function buildSearchIndex(db: DatabaseSync): void {
  if (db.prepare("SELECT 1 FROM main.settings WHERE key = 'fts_built'").get()) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    if (!db.prepare("SELECT 1 FROM main.settings WHERE key = 'fts_built'").get()) {
      db.exec("INSERT INTO main.items_fts (items_fts) VALUES ('rebuild')");
      db.exec("INSERT INTO main.comments_fts (comments_fts) VALUES ('rebuild')");
      // ORDER BY rank: a title match weighs ten times one in the body
      db.exec("INSERT INTO main.items_fts (items_fts, rank) VALUES ('rank', 'bm25(10.0, 1.0)')");
      db.exec("INSERT INTO main.settings (key, value) VALUES ('fts_built', '1')");
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

// Fills the stored hashes once, for a database whose items were written before they existed.
// Batched (src/itemhash.ts), so other processes can write between batches.
function buildHashes(db: DatabaseSync): void {
  if (db.prepare("SELECT 1 FROM main.settings WHERE key = 'hashes_built'").get()) return;
  fillHashesSync(db);
  db.exec("INSERT OR IGNORE INTO main.settings (key, value) VALUES ('hashes_built', '1')");
}

// Fills text_refs once for the open PRs mirrored before the column existed (the planner reads the text of a row without it).
function buildTextRefs(db: DatabaseSync): void {
  if (db.prepare("SELECT 1 FROM main.settings WHERE key = 'text_refs_built'").get()) return;
  fillTextRefs(db);
  db.exec("INSERT OR IGNORE INTO main.settings (key, value) VALUES ('text_refs_built', '1')");
}

// Fills item_stage once, for a database that had stages before the table existed.
function buildItemStage(db: DatabaseSync): void {
  if (db.prepare("SELECT 1 FROM main.settings WHERE key = 'item_stage_built'").get()) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    if (!db.prepare("SELECT 1 FROM main.settings WHERE key = 'item_stage_built'").get()) {
      bulkWritesSync(db, "item-stage", () => db.exec(`INSERT OR REPLACE INTO main.item_stage (repo, number, stage, at, reviewed)
        SELECT repo, number, stage, at, reviewed FROM (
          SELECT repo, number, stage, at, MAX(stage = 'reviewed') OVER (PARTITION BY repo, number) AS reviewed,
            ROW_NUMBER() OVER (PARTITION BY repo, number ORDER BY at DESC, rowid DESC) AS rn FROM main.stages
        ) WHERE rn = 1`));
      db.exec("INSERT INTO main.settings (key, value) VALUES ('item_stage_built', '1')");
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

/** Identifies the schema this code expects; the database stores the stamp it was last migrated with. */
function schemaStamp(sql: string): string {
  return createHash("sha256").update(sql).update(JSON.stringify([ADDED_COLUMNS, DROPPED_COLUMNS, ADDED_INDEXES, MIGRATION_VERSION, liveSql(), planChangesSql(), BOOKKEEPING_COLUMNS])).digest("hex").slice(0, 16);
}

function stampOf(db: DatabaseSync): string | null {
  try {
    return (db.prepare("SELECT value FROM main.settings WHERE key = 'schema_stamp'").get() as { value: string } | undefined)?.value ?? null;
  } catch {
    return null; // no settings table yet
  }
}

const ownerRows = (db: DatabaseSync): OwnerTable => ({
  rows: db.prepare("SELECT name, owner FROM main.repos").all() as OwnerRow[],
  home: (db.prepare("SELECT value FROM main.settings WHERE key = ?").get(HOME_OWNER_KEY) as { value: string } | undefined)?.value ?? null,
});

/**
 * Opens the database and brings its schema up to date. `busyTimeoutMs` replaces the 30-second busy timeout once the
 * schema is current: a connection that serves requests waits that long for a write lock, then throws SQLITE_BUSY.
 */
export function connect(path: string = dbPath(), opts: { busyTimeoutMs?: number } = {}): DatabaseSync {
  const db = open(path);
  if (opts.busyTimeoutMs !== undefined) db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(opts.busyTimeoutMs))}`);
  return db;
}

/** Whether `e` is a lock wait that ran out (SQLITE_BUSY or Postgres 55P03): another connection held the write lock past the timeout. */
export const isBusy = isLockTimeout;

function open(path: string): DatabaseSync {
  mkdirSync(dirname(path), { recursive: true });
  const seed = newDbSeed();
  if (seed && path !== ":memory:" && !existsSync(path)) {
    const from = seed.file();
    if (from) copyFileSync(from, path);
  }
  const db = new DatabaseSync(path, { timeout: 30_000 });
  if (seed && path === ":memory:") {
    const bytes = seed.bytes();
    if (bytes) db.deserialize(bytes);
  }
  // WAL so the dashboard can read while a sync writes
  db.exec("PRAGMA journal_mode=WAL");
  // WAL needs no fsync per commit for consistency; a power cut can lose the last commits, not corrupt the file
  db.exec("PRAGMA synchronous=NORMAL");
  // INSERT OR REPLACE then runs delete triggers, which keep the full-text index right
  db.exec("PRAGMA recursive_triggers=ON");
  const schema = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
  const stamp = schemaStamp(schema);
  // A current database takes no write lock here: opening a connection must not wait for a sync.
  if (stampOf(db) === stamp) {
    migrateValues(db);
    loadOwners(() => ownerRows(db));
    return db;
  }
  db.exec(schema);
  widenTaskKinds(db);
  addColumns(db);
  dropColumns(db);
  for (const ix of ADDED_INDEXES) if (!builtAfterCopy(ix)) db.exec(ix);
  // The triggers are dropped and created again in one transaction: no write lands between, and a second process that
  // finished migrating first leaves them as they are.
  db.exec("BEGIN IMMEDIATE");
  try {
    if (stampOf(db) !== stamp) {
      db.exec(liveSql(db));
      db.exec(planChangesSql(db));
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
  migrateValues(db);
  backfill(db);
  copyStateSqlite(db);
  for (const ix of ADDED_INDEXES) if (builtAfterCopy(ix)) db.exec(ix);
  buildSearchIndex(db);
  buildHashes(db);
  buildTextRefs(db);
  buildItemStage(db);
  // Progress counts from here: the first sync, or now for a new database.
  db.exec(`INSERT OR IGNORE INTO main.settings (key, value) SELECT 'tracking_started_at',
    COALESCE((SELECT MIN(synced_at) FROM main.repos), strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))`);
  db.prepare("INSERT INTO main.settings (key, value) VALUES ('schema_stamp', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(stamp);
  loadOwners(() => ownerRows(db));
  return db;
}
