// The typed settings registry and the snapshot (M05 control-a). `settings` holds configuration only; each key is declared
// once in `SETTINGS`/`REPO_SETTINGS` with its type, default and the rule that reads a stored value, so feature code reads
// typed properties of `config(db)` and never key strings. The functions after the registry are the string-keyed reads.
import { AsyncLocalStorage } from "node:async_hooks";
import type { Db } from "../../db/index.ts";
import { onControlWrite } from "../../db/handle.ts";
import { parseDomainClasses } from "../../db/domains.ts";
import { parseWriteMode, type WriteMode } from "../../db/write-mode.ts";
import { parsePoolSteps, poolStepsText } from "../../runner/pool-steps.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { addAudit } from "./audit.ts";
import { loadStageLimits } from "./limits.ts";
import { loadTrackedRepos } from "./repos.ts";
import { dropHeld, holdSettings, processSettings, readingMark, type Held } from "./held.ts";
import { loadTrips } from "./trips.ts";
import { DEFAULT_OPTIONAL_CHECKS } from "../../core/rules.ts";
import { SESSION_LIMIT_DEFAULTS } from "../../task/contract.ts";
import { parseExtCheckouts, parseGateWorkflow, type ExtCheckout } from "../../worker/ext-checkouts.ts";
import { parseExtraScripts, type ExtraScript } from "../../worker/node.ts";
import { SOURCE_MAX_MIB_DEFAULT } from "../../worker/tarball.ts";
import type { Config, ControlSnapshot, LiveConfig, RepoConfig, SettingDef, SettingKey, SettingPatch, SettingRow, SettingType } from "./types.ts";
import { outsideJob } from "../../runner/job-scope.ts";

// ---- the registry ------------------------------------------------------------------------------------------------------

/** A registry entry: the declaration plus the rule that turns the stored value (undefined: no row) into the typed value. */
export type Reg<T> = SettingDef & { read(raw: string | undefined): T };

const reg = <T>(name: string, type: SettingType, dflt: T, o: { live?: boolean; owner: string; shown?: boolean; scope?: "instance" | "repo" }, read: (raw: string | undefined) => T): Reg<T> =>
  ({ name, type, default: dflt, scope: o.scope ?? "instance", live: o.live ?? false, owner: o.owner, shown: o.shown ?? true, read });

/** The stored value when it is a whole number in `[min, max]`, else `dflt`. */
const intIn = (raw: string | undefined, min: number, max: number, dflt: number): number => {
  const n = Number(raw);
  return Number.isInteger(n) && n >= min && n <= max ? n : dflt;
};
const jsonOf = (raw: string | undefined): unknown => {
  if (raw === undefined) return undefined;
  try { return JSON.parse(raw) as unknown; } catch { return undefined; }
};
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** The highest source size limit a setting takes, in MiB (`source_max_mib`). */
export const SOURCE_MAX_MIB_MAX = 16_384;

/** GitHub's login rules: letters, digits and single hyphens, not starting or ending with one, at most 39 characters. */
const MENTION = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9]))*$/;
const REPO_LIST_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const stepParallelText = (raw: string | undefined): string => {
  if (raw === "none") return raw;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 1000 ? String(n) : "none";
};

/** Instance-scope keys by the property of `config(db)` that reads them. A key read two ways (the pipeline switch) has an entry per way. */
export const SETTINGS = {
  // The pipeline switch: "1" on, "drain" off after the running jobs finish, anything else off.
  pipelineEnabled: reg("pipeline_enabled", "bool", false, { live: true, owner: "jobs" }, (r) => r === "1"),
  pipelineDraining: reg("pipeline_enabled", "bool", false, { live: true, owner: "jobs" }, (r) => r === "drain"),
  /** Whether a job's GitHub writes pass the switch: on, or draining. */
  pipelineWrites: reg("pipeline_enabled", "bool", false, { live: true, owner: "jobs" }, (r) => r === "1" || r === "drain"),
  pipelineChangedBy: reg<string | null>("pipeline_changed_by", "text", null, { live: true, owner: "jobs" }, (r) => r ?? null),
  pipelineChangedAt: reg<string | null>("pipeline_changed_at", "text", null, { live: true, owner: "jobs" }, (r) => r ?? null),
  /** Repos at once per step: a whole number from 1 to 1000, or "none" (the default), as stored and shown. */
  stepParallelSetting: reg("step_parallel", "text", "none", { live: true, owner: "jobs" }, stepParallelText),
  /** The same as a number (Infinity for "none"). */
  stepParallel: reg("step_parallel", "int", Infinity, { live: true, owner: "jobs" }, (r) => { const s = stepParallelText(r); return s === "none" ? Infinity : Number(s); }),
  jevParallel: reg("jev_parallel", "int", 4, { live: true, owner: "inference" }, (r) => intIn(r, 1, 100, 4)),
  /**
   * Whether core v2 (src/item, src/task, src/effects) acts: its reducer, tasks, effects and request() run only while "1" is
   * stored. Not on the settings page: the cut-over runbook sets it by CLI.
   */
  coreV2: reg("core_v2", "bool", false, { live: true, owner: "core", shown: false }, (r) => r === "1"),
  /**
   * Whether writes that take only their row locks (WriteOptions.rows) skip the writer lock: "off" makes them take it again,
   * read at each such transaction's BEGIN (src/db/postgres.ts), so a change applies to the next write of every process. It
   * does not reach lone statements on the dashboard's rowWrites handle (the Task Runner routes), which take no writer lock either way.
   */
  rowWrites: reg("row_writes", "bool", true, { live: true, owner: "control", shown: false }, (r) => r !== "off"),
  /**
   * The writer-lock domain classes in effect (src/db/domains.ts), as a comma list such as `item`, or `none`. Each process reads
   * it at a declared write's BEGIN, at most DOMAINS_TTL_MS old (src/db/postgres.ts), so `none` takes every write back to the
   * writer lock exclusive within seconds.
   */
  /**
   * The steps whose jobs run in the runner's worker pool (src/runner/pool-steps.ts): `none`, `core`, `task`, `all` or step names.
   * Read by the runner at each job start, so `none` sends the next jobs back to processes of their own; running jobs finish where they are.
   */
  runnerPoolSteps: reg("runner_pool_steps", "text", "none", { live: true, owner: "jobs", shown: false }, (r) => poolStepsText(parsePoolSteps(r))),
  /**
   * Who serves a leased model call's workspace tool calls (src/build/workspace-host.ts): `job`, the job waiting for the call, or
   * `pool`, the process that holds the workspace's serve lease (a worker of the pool, else the runner). Read when a call's wait
   * starts and by the hosts every few seconds.
   */
  workspaceToolHost: reg<"job" | "pool">("workspace_tool_host", "text", "job", { live: true, owner: "jobs", shown: false }, (r) => (r === "pool" ? "pool" : "job")),
  /**
   * Where jobs run: `runner`, the runner's own job host, or `workers`, the job worker processes (`autocraft-server jobworker
   * serve`, src/jobworker/main.ts), which claim jobs only while it is `workers`. Under `workers` the runner starts nothing and
   * dispatches the jobs it would start (src/data/jobs/queue.ts dispatchJobs); the workers claim only dispatched jobs. Read by the
   * runner and the workers at every pass.
   */
  jobHost: reg<"runner" | "workers">("job_host", "text", "runner", { live: true, owner: "jobs", shown: false }, (r) => (r === "workers" ? "workers" : "runner")),
  writerLockDomains: reg("writer_lock_domains", "text", "none", { live: true, owner: "control", shown: false }, (r) => [...parseDomainClasses(r)].join(",") || "none"),
  /**
   * How Postgres write transactions keep apart (src/db/write-mode.ts): `lock`, the writer lock, or `serializable`,
   * SERIALIZABLE transactions run again on a conflict. Each process reads it at a write's BEGIN, at most DOMAINS_TTL_MS old.
   */
  pgWriteMode: reg<WriteMode>("pg_write_mode", "text", "lock", { live: true, owner: "control", shown: false }, parseWriteMode),
  /**
   * Whether a task run that only waits (a model call no Task Runner took yet, a workspace pod starting) parks its job: the job
   * gives up its process as `waiting` and an event or the runner tick wakes it (src/runner/park.ts). Read when a job starts;
   * "1" parks, anything else keeps every wait in the job's process. `autocraft-server runner unpark` wakes the parked jobs.
   */
  runnerPark: reg("runner_park", "bool", false, { live: true, owner: "jobs", shown: false }, (r) => r === "1"),
  /**
   * Whether a Claude Task Runner that can steer gets its calls in steering mode (stream-json input kept open for steer messages,
   * src/remote/steer.ts). "1" turns it on; anything else runs every call with its prompt on stdin and nothing written later.
   */
  callSteering: reg("call_steering", "bool", false, { live: true, owner: "jobs" }, (r) => r === "1"),
  /**
   * What admits a queued task job (src/runner/admission.ts): `jobs`, the job capacity's processes less the other-work share and,
   * for a new task job, a Task Runner's room for its calls (a resumed one, woken after a park or a restart, starts without room);
   * `inflight`, the number of task runs in flight (task_admission_limit) and a cap on active processes, with no room check. Read at
   * every start pass.
   */
  taskAdmission: reg<"jobs" | "inflight">("task_admission", "text", "jobs", { live: true, owner: "jobs", shown: false }, (r) => (r === "inflight" ? "inflight" : "jobs")),
  /** With task_admission `inflight`: the most task runs in flight at once (running, parked, or woken to resume). */
  taskAdmissionLimit: reg("task_admission_limit", "int", 300, { live: true, owner: "jobs", shown: false }, (r) => intIn(r, 1, 100_000, 300)),
  /**
   * Whether an item session's workspace parks while its task run waits on something that does not use it: a gate build task on a
   * build pod, or a model call no Task Runner has taken (src/build/workspace-launch.ts waitParks). "1" parks; anything else keeps
   * the pod until its idle time. Read at every launcher pass.
   */
  workspaceWaitPark: reg("workspace_wait_park", "bool", false, { live: true, owner: "build", shown: false }, (r) => r === "1"),
  /**
   * Whether a session's heavy shell commands run in build pods of their own on the workspace's volume (src/build/workspace-build.ts).
   * "off" runs them in the workspace pod, raised in place to the build size (src/build/workspace-cpu.ts). Read at each command.
   */
  workspaceBuildPods: reg("workspace_build_pods", "bool", true, { live: true, owner: "build", shown: false }, (r) => r !== "off"),
  /**
   * Agent build pods (heavy commands of workspaces opened through the MCP Connector) that run at once over all users
   * (src/build/agent-build-slots.ts); further ones wait in line. Not reserved: AutoCraft's own builds use the room agents leave.
   */
  agentBuildSlots: reg("agent_build_slots", "int", 8, { live: true, owner: "build" }, (r) => intIn(r, 1, 1000, 8)),
  /**
   * Agent build pods one login runs at once, at most agent_build_slots. The default for every login: an operator's limit for
   * one login replaces it (access.agent_build_slots_max), still never above agent_build_slots (capOf in src/build/agent-build-slots.ts).
   */
  agentBuildSlotsPerLogin: reg("agent_build_slots_per_login", "int", 8, { live: true, owner: "build" }, (r) => intIn(r, 1, 1000, 8)),
  /**
   * Live agent workspaces (opened through the MCP Connector) one login may hold, parked and requested ones counted
   * (src/build/agent-workspaces.ts). Read at each workspace_open. The default for every login: an operator's limit for one
   * login replaces it (access.agent_workspaces_max).
   */
  agentWorkspacesPerLogin: reg("agent_workspaces_per_login", "int", 8, { live: true, owner: "build" }, (r) => intIn(r, 1, 1000, 8)),
  /**
   * Whether a build pod that cannot start on its workspace's node (Unschedulable for a minute, or the node cordoned or not ready)
   * runs a cargo check, clippy, test or `fmt --check` on another node, from a snapshot of the working tree over that node's warm
   * cache (src/build/workspace-move.ts, which also says what comes back of the files it writes into the tree). "off" keeps every such command waiting for the workspace's node. Read at each look.
   */
  workspaceBuildElsewhere: reg("workspace_build_elsewhere", "bool", true, { live: true, owner: "build", shown: false }, (r) => r !== "off"),
  /**
   * How long, in minutes, the head of the build queue (the first queued task that does not fit) waits before the pod launcher holds
   * room for it: until then smaller tasks behind it take any room that is free; after it, only those that fit beside the held room.
   * When no schedulable node could take the head even when empty, no room is held and smaller tasks still take any free room.
   * 0 holds the room at once. Read at every launcher pass.
   */
  buildHeadReserveMinutes: reg("build_head_reserve_minutes", "int", 15, { live: true, owner: "build", shown: false }, (r) => intIn(r, 0, 24 * 60, 15)),
  /** With workspace_wait_park: how long the workspace has been idle and its wait has lasted before it parks, in seconds. */
  workspaceWaitParkGraceSec: reg("workspace_wait_park_grace_sec", "int", 60, { live: true, owner: "build", shown: false }, (r) => intIn(r, 0, 3600, 60)),
  /**
   * With workspace_wait_park: when such a wait parks. `pool`: only while the workspace pool has requests waiting; `pool-or-long`:
   * also when the wait is known to be long (a gate build task still queued).
   */
  workspaceWaitParkWhen: reg<"pool" | "pool-or-long">("workspace_wait_park_when", "text", "pool-or-long", { live: true, owner: "build", shown: false }, (r) => (r === "pool" ? "pool" : "pool-or-long")),
  /**
   * The scheduler's aging time τ in minutes (src/sched/score.ts): a task's score grows by its weight's worth every τ it waits, so a
   * weight-2 task passes a fresh weight-10 one after 4 τ. Read at every scheduler pass and routing pass.
   */
  schedTauMinutes: reg("sched_tau_minutes", "int", 60, { live: true, owner: "core", shown: false }, (r) => intIn(r, 1, 24 * 60, 60)),
  /**
   * On (the default): the scheduler puts people's work (asked for, started or approved by a person) before automatic work in each
   * band, as the claim classes did before the score; "off" lets weight and waiting time order them together. Read with τ.
   */
  schedStrictPeopleFirst: reg("sched_strict_people_first", "bool", true, { live: true, owner: "core", shown: false }, (r) => r !== "off"),
  /** The `now` of the core's last time-due re-check (src/runner/core-steps.ts itemStep): the next one re-checks the waits due after it. */
  coreDueAt: reg<string | null>("core_due_at", "text", null, { live: true, owner: "core", shown: false }, (r) => r ?? null),
  /**
   * A time-due re-check that stopped at its job's deadline (src/runner/core-steps.ts itemStep): `<now> <item>`, its `now` and the id
   * of the last item it tried; the next item step goes on from there before it moves core_due_at. Empty or absent: none.
   */
  coreDuePart: reg<string | null>("core_due_part", "text", null, { live: true, owner: "core", shown: false }, (r) => r || null),
  /** AutoCraft's own faults in item core tasks (src/runner/core-health.ts). */
  coreHealth: reg<string | null>("core_health", "text", null, { live: true, owner: "core", shown: false }, (r) => r ?? null),

  /** When status comments on unstarted items began (written at the first pass; items opened after it get one). */
  statusUnstartedSince: reg<string | null>("status_unstarted_since", "text", null, { owner: "github", shown: false }, (r) => r ?? null),
  /** The unstarted items (as `repo#number` pairs, JSON) that were the most recently updated at that time and get a comment too. */
  statusBackfillItems: reg<string | null>("status_backfill_items", "text", null, { owner: "github", shown: false }, (r) => r ?? null),
  /** How many of each repo's most recently updated unstarted items get a status comment at the first pass only; a later change does not add items. */
  statusBackfill: reg("status_backfill", "int", 20, { owner: "github" }, (r) => intIn(r, 0, 1000, 20)),

  pipelineLogin: reg<string | null>("pipeline_login", "text", null, { owner: "github" }, (r) => r ?? null),
  githubIdentity: reg<"app" | "box">("github_identity", "text", "box", { owner: "github" }, (r) => (r === "app" ? "app" : "box")),
  /** The name people type to address the app (no `@`); null when unset or not a valid login. */
  /** The instance's own org (src/owners.ts homeOwner): set with `repos home-owner`. */
  homeOwner: reg<string | null>("home_owner", "text", null, { owner: "github", shown: false }, (r) => r ?? null),
  githubMentionName: reg<string | null>("github_mention_name", "text", null, { owner: "github" }, (r) => { const v = r?.trim(); return v && v.length <= 39 && MENTION.test(v) ? v : null; }),
  appSlugs: reg<string[]>("app_slugs", "json", [], { owner: "github" }, (r) => strings(jsonOf(r))),

  whitelistMinMerged: reg("whitelist_min_merged", "int", 5, { owner: "intake" }, (r) => Number(r ?? 5)),
  whitelistMinMergeRate: reg("whitelist_min_merge_rate", "float", 0.6, { owner: "intake" }, (r) => Number(r ?? 0.6)),
  outsidePrsPerDay: reg("outside_prs_per_day", "int", 5, { owner: "intake" }, (r) => intIn(r, 0, Infinity, 5)),
  outsideIssuesPerDay: reg("outside_issues_per_day", "int", 5, { owner: "intake" }, (r) => intIn(r, 0, Infinity, 5)),
  outsideSurgePerHour: reg("outside_surge_per_hour", "int", 30, { owner: "intake" }, (r) => intIn(r, 0, Infinity, 30)),
  warmMinIntervalMinutes: reg("warm_min_interval_minutes", "int", 15, { owner: "build" }, (r) => intIn(r, 0, 24 * 60, 15)),
  warmRepos: reg<string[]>("warm_repos", "json", [], { owner: "build" }, (r) => strings(jsonOf(r ?? "[]")).sort()),
  warmReposExcluded: reg<string[]>("warm_repos_excluded", "json", [], { owner: "build" }, (r) => strings(jsonOf(r ?? "[]")).sort()),
  workspaceExclude: reg<string[]>("workspace_exclude", "json", [], { owner: "sandbox" }, (r) => {
    const v = jsonOf(r);
    return Array.isArray(v) && v.every((x) => typeof x === "string" && REPO_LIST_NAME.test(x)) ? [...new Set((v as string[]).map((n) => n.trim()))].sort() : [];
  }),
  /** The reusable workflow a repo's CI calls for its build environment (`owner/repo/.github/workflows/<file>.yml`); null: no repo has a gate. */
  buildGateWorkflow: reg<string | null>("build_gate_workflow", "text", null, { owner: "build" }, (r) => { const v = r?.trim(); return v && parseGateWorkflow(v) ? v : null; }),
  /** The gate's extra read-only checkouts (src/worker/ext-checkouts.ts); a stored value that does not check counts as none. */
  buildExtCheckouts: reg<ExtCheckout[]>("build_ext_checkouts", "json", [], { owner: "build" }, (r) => { try { return parseExtCheckouts(jsonOf(r ?? "[]")); } catch { return []; } }),
  prBuildsPerDay: reg("pr_builds_per_day", "int", 10, { owner: "build", shown: false }, (r) => intIn(r, 0, Infinity, 10)),
  /**
   * The largest source tree, in MiB, that a workspace is seeded with and a build pod unpacks, for repos without their own
   * `source_max_mib:<repo>`. It measures the uncompressed tree as the workspace seed's archive counts it (src/build/workspace-launch.ts
   * sourceBytes: a 512-byte header per entry and each file padded to 512 bytes). A source over it stops its task on a named
   * wait (src/build/source-limit.ts); write it with `envs source-max`, which re-checks those waits.
   */
  sourceMaxMib: reg("source_max_mib", "int", SOURCE_MAX_MIB_DEFAULT, { owner: "build" }, (r) => intIn(r, 1, SOURCE_MAX_MIB_MAX, SOURCE_MAX_MIB_DEFAULT)),
  /** Whether AutoCraft starts implementing the follow-up issues of classed blocking post-merge findings (regression, off-purpose, security, data loss; src/effects/followups.ts): anything but "off" is on. */
  postmergeFollowupImplement: reg("postmerge_followup_implement", "bool", true, { owner: "review" }, (r) => r !== "off"),
  /** The most automatic follow-up fixes, of any class, one merged item starts (src/effects/followups.ts onPostMergeFinding); 0 starts none. */
  postmergeFollowupImplementMax: reg("postmerge_followup_implement_max", "int", 3, { owner: "review" }, (r) => intIn(r, 0, 50, 3)),
  /**
   * The most follow-up issues AutoCraft files in each repo per UTC day (src/effects/followups.ts followUpCapHold), higher severity
   * first; the rest wait in the outbox for the next day. Classed blocking post-merge findings, which are fixed at once, are not counted.
   */
  followupDailyMax: reg("followup_daily_max", "int", 15, { owner: "review" }, (r) => intIn(r, 0, 1000, 15)),
  /** Reruns at one commit a red car or PR gets when its failure is only the repo's known flakes (src/merge/flakes.ts); 0: none. */
  flakeReruns: reg("flake_reruns", "int", 2, { owner: "merge" }, (r) => intIn(r, 0, 5, 2)),
  /** Days a known flake counts after it last flaked; then it is forgotten and a failure of it counts as real again. */
  flakeForgetDays: reg("flake_forget_days", "int", 14, { owner: "merge" }, (r) => intIn(r, 1, 365, 14)),
  discordIssueDailyUsd: reg("discord_issue_daily_usd", "float", 2, { owner: "discord" }, (r) => { const v = Number(r); return Number.isFinite(v) && v >= 0 ? v : 2; }),
  discordSignalDailyUsd: reg("discord_signal_daily_usd", "float", 1, { owner: "discord" }, (r) => { const v = Number(r); return Number.isFinite(v) && v >= 0 ? v : 1; }),
  /** The raw reaction emoji; the Discord module checks it and applies its default. */
  discordReactEmoji: reg<string | null>("discord_react_emoji", "text", null, { owner: "discord" }, (r) => (r ? r : null)),
  discordReact: reg("discord_react", "bool", true, { owner: "discord" }, (r) => r !== "off"),
  discordContact: reg("discord_contact", "text", "", { owner: "discord" }, (r) => r ?? ""),
  /** The reviews one person may start from Discord review channels in 24 hours (src/discord/review-channel.ts); 0 starts none. */
  discordReviewsPerDay: reg("discord_reviews_per_day", "int", 20, { owner: "discord" }, (r) => intIn(r, 0, 1000, 20)),
  /** The raw `remote_models` object (model families per tier and effort floors); the runners module checks and applies it. */
  remoteModels: reg<Record<string, unknown>>("remote_models", "json", {}, { owner: "runners" }, (r) => { const v = jsonOf(r); return v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {}; }),
  remotePickMinutes: reg("remote_pick_minutes", "int", 15, { owner: "runners" }, (r) => intIn(r, 0, 24 * 60, 15)),
  /** The most calls one restricted Task Runner (src/remote/restricted.ts) holds at once, whatever Max calls at once it reports. */
  restrictedRunnerMaxCalls: reg("restricted_runner_max_calls", "int", 4, { owner: "runners" }, (r) => intIn(r, 1, 20, 4)),
  /** An item session's turn is stopped after this long without progress (src/task/contract.ts SESSION_LIMIT_DEFAULTS). */
  sessionIdleMinutes: reg("session_idle_minutes", "int", SESSION_LIMIT_DEFAULTS.idleMinutes, { owner: "core" }, (r) => intIn(r, 1, 24 * 60, SESSION_LIMIT_DEFAULTS.idleMinutes)),
  /** The hard cap of an item session's turn, however it progresses. */
  sessionCapMinutes: reg("session_cap_minutes", "int", SESSION_LIMIT_DEFAULTS.capMinutes, { owner: "core" }, (r) => intIn(r, 5, 12 * 60, SESSION_LIMIT_DEFAULTS.capMinutes)),
  /**
   * The full review's variant (src/task/review/variant.ts): `auto` (a plan by the diff's size, src/task/review/plan.ts), `baseline`
   * (one review with task.review.full), a preset's name, or a JSON configuration, for the review eval. A value that names no
   * variant (a typo, bad JSON) is logged and the full review runs `auto`.
   */
  reviewVariant: reg("review_variant", "text", "auto", { owner: "core" }, (r) => r?.trim() || "auto"),
  jevEnabled: reg("jev_enabled", "bool", true, { owner: "inference" }, (r) => r !== "no"),
  /** Where model-call transcripts are stored (src/transcripts): JSON with the bucket's secret sealed; read through src/transcripts only. */
  transcriptStore: reg<string | null>("transcript_store", "json", null, { owner: "inference", shown: false }, (r) => r ?? null),
  /** The tracked repo the hourly self-evaluation reads and files its issues on (src/eval); null: the evaluation is off. */
  evalRepo: reg<string | null>("eval_repo", "text", null, { owner: "eval" }, (r) => { const v = r?.trim(); return v && REPO_LIST_NAME.test(v) ? v : null; }),
  /** Issues the self-evaluation's grooming closes in one run, as fixed or as duplicates together (src/eval/groom.ts); 0: it closes none. */
  evalGroomCloses: reg("eval_groom_closes", "int", 5, { owner: "eval" }, (r) => intIn(r, 0, 100, 5)),
  /** The instance-wide build feature switch (`build_feature:scan-tests`). */
  scanTestsEnabled: reg("build_feature:scan-tests", "bool", false, { owner: "build", shown: false }, (r) => r === "on"),
};

/** Repo-scope keys: the stored key is `<name>:<repo>` (`build_feature:<feature>:<repo>`). */
export const REPO_SETTINGS = {
  optionalChecks: reg<string[]>("optional_checks", "json", [...DEFAULT_OPTIONAL_CHECKS], { owner: "review", scope: "repo" }, (r) => strings(jsonOf(r)).filter((x) => x !== "")),
  prBuildsScope: reg<"all" | "outside">("pr_builds_scope", "text", "outside", { owner: "build", scope: "repo", shown: false }, (r) => (r === "all" ? "all" : "outside")),
  /** Merge train quiet time: a burst of approvals closes once none arrived for this many minutes (src/merge/train/close.ts). */
  mergeQuietMinutes: reg("merge_quiet_minutes", "int", 2, { owner: "merge", scope: "repo" }, (r) => intIn(r, 0, 30, 2)),
  /** Merge train hold limit in minutes: the oldest waiting PR waits at most this long; null (`auto`): the repo's CI time / 6, 5 to 15. */
  mergeHoldMinutes: reg<number | null>("merge_hold_minutes", "int", null, { owner: "merge", scope: "repo" }, (r) => (r === undefined || r === "auto" ? null : intIn(r, 1, 120, 0) || null)),
  /** Merge train K: the most car CI runs in flight for the repo. */
  mergeRuns: reg("merge_runs", "int", 4, { owner: "merge", scope: "repo" }, (r) => intIn(r, 1, 8, 4)),
  /** Merge train value-test threshold beta: a car stacks on a running one when `n × L ≥ beta × C × P`. */
  mergeBeta: reg("merge_beta", "float", 1, { owner: "merge", scope: "repo" }, (r) => { const v = Number(r); return r !== undefined && r.trim() !== "" && Number.isFinite(v) && v >= 0 && v <= 10 ? v : 1; }),
  /** The repo's whole merge queue runs dry: direct merges and the train say what they would do and push, open and merge nothing. */
  mergeDryRun: reg("merge_dry_run", "bool", false, { owner: "merge", scope: "repo" }, (r) => r === "on"),
  /** Whether AutoCraft posts its "AutoCraft merge" check run on the repo's PRs (src/merge/check.ts): "on" is on. */
  mergeCheck: reg("merge_check", "bool", false, { owner: "merge", scope: "repo" }, (r) => r === "on"),
  /**
   * Hours after which AutoCraft takes over a writer's standing changes-requested review on a PR in the workflow: it makes the
   * requested changes, proves them and dismisses the review (src/task/takeover.ts). Counted from the latest of the review and the
   * author's last activity; 0 turns the takeover off.
   */
  reviewTakeoverHours: reg("review_takeover_hours", "int", 24, { owner: "merge", scope: "repo" }, (r) => intIn(r, 0, 2160, 24)),
  testRepo: reg("test_repo", "bool", false, { owner: "control", scope: "repo" }, (r) => r !== undefined),
  buildFeature: reg("build_feature", "bool", false, { owner: "build", scope: "repo", shown: false }, (r) => r === "on"),
  /** The toolchain image the repo's builds and workspaces use, overriding the one detected at the default branch (src/build/toolchain-choice.ts). */
  toolchain: reg<string | null>("toolchain", "text", null, { owner: "build", scope: "repo" }, (r) => (r !== undefined && /^[A-Za-z0-9][A-Za-z0-9._+-]{0,39}$/.test(r) ? r : null)),
  /** Who runs the repo's CI: "autocraft" runs it in AutoCraft's build pods and reports the "AutoCraft CI" check (src/autoci); null: the repo's own CI. */
  ci: reg<"autocraft" | null>("ci", "text", null, { owner: "build", scope: "repo" }, (r) => (r === "autocraft" ? "autocraft" : null)),
  /** Extra package.json scripts AutoCraft CI runs after a Node repo's gate steps, as `name` or `name@postgres` in a comma list (src/autoci/scripts.ts). */
  ciScripts: reg<ExtraScript[]>("ci_scripts", "text", [], { owner: "build", scope: "repo" }, (r) => { const v = parseExtraScripts(r ?? ""); return Array.isArray(v) ? v : []; }),
  /** The repo's own source size limit in MiB, measured as the instance's `source_max_mib`; null (unset): the instance value applies. */
  sourceMaxMib: reg<number | null>("source_max_mib", "int", null, { owner: "build", scope: "repo" }, (r) => (r === undefined ? null : intIn(r, 1, SOURCE_MAX_MIB_MAX, 0) || null)),
};

/** Every declared key: instance keys by property, repo keys by property. */
export const REGISTRY: readonly Reg<unknown>[] = [...Object.values(SETTINGS), ...Object.values(REPO_SETTINGS)];

/** Keys the code still reads or writes in `settings` that the registry does not carry. They end with the build: state keys move to their module's tables (conventions 4.3), retired keys are deleted. */
export const RETIRED_SETTINGS = ["usage_pause", "inference", "judgement_model", "maintainer_writes", "pilot_items", "flow_summary_marks", "outside_admitted_backfill", "fixissue_not_rust", "batch_size"] as const;
export const STATE_SETTINGS = [
  "limit_reset_at", "merge_approved", "push_approved", "comment_approved", "fixissue_approved", "labels_approved", "mainfix_approved", "prstatus_approved", "ci_approved",
  "warm_report", "warm_bytes", "warm_gc_at", "warm_trimmed_publish", "warm_rebuild", "worker_update_pending", "worker_update_failures", "worker_update_attempts", "org_high_water", "full_sync_cursor", "classify_run",
  "liveness_at", "liveness_open", "runner_heartbeat", "main_ci_polled_at", "releases_polled_at", "releases_offset", "search_catchup_at", "repos_refreshed_at", "pipeline_planned_at",
  "pipeline_seqs_seen", "pipeline_wake_at", "pipeline_status", "pipeline_review_cursor", "pipeline_verify_cursor", "review_stale", "review_rerun", "review_fail", "mergeable_unknown",
  "author_ids_error", "author_ids_backfilled", "jev_unavailable", "jev_rate_limit", "security_poll_at", "diff_facts_built", "leader:runner:endpoint", "app_install_sweep_at", "tracking_started_at",
  "sync_rate_remaining", "sync_rate_reset_at", "choices_converted", "discord_role_channel", "discord_role_id", "discord_role_panel",
] as const;

/** The typed instance properties of `config(db)`. */
export type InstanceConfig = { readonly [K in keyof typeof SETTINGS]: ReturnType<(typeof SETTINGS)[K]["read"]> };

const BY_KEY = new Map<string, Reg<unknown>>(Object.values(SETTINGS).map((d) => [d.name, d]));
const REPO_BY_NAME = new Map<string, Reg<unknown>>(Object.values(REPO_SETTINGS).map((d) => [d.name, d]));

/** The `settings.key` of a registry key for a repo (or the key itself for an instance key). */
export const settingKey = (key: SettingKey, repo?: string): string => (repo === undefined ? key : `${key}:${repo}`);

/** The registry entry and repo of a stored key, or null for a key the registry does not carry. */
export function defOf(key: string): { def: Reg<unknown>; repo: string | null } | null {
  const exact = BY_KEY.get(key);
  if (exact) return { def: exact, repo: null };
  const colon = key.indexOf(":");
  const base = key.slice(0, colon);
  const def = colon < 0 ? undefined : REPO_BY_NAME.get(base);
  if (!def) return null;
  const rest = key.slice(base.length + 1);
  return { def, repo: base === "build_feature" ? rest.slice(rest.indexOf(":") + 1) : rest };
}

type Get = (key: string) => string | undefined;

function repoConfig(get: Get, repo: string): RepoConfig {
  const at = (d: Reg<unknown>, extra = "") => d.read(get(`${d.name}:${extra}${repo}`));
  return {
    get optionalChecks() { return at(REPO_SETTINGS.optionalChecks) as string[]; },
    get prBuildsScope() { return at(REPO_SETTINGS.prBuildsScope) as "all" | "outside"; },
    get mergeQuietMinutes() { return at(REPO_SETTINGS.mergeQuietMinutes) as number; },
    get mergeHoldMinutes() { return at(REPO_SETTINGS.mergeHoldMinutes) as number | null; },
    get mergeRuns() { return at(REPO_SETTINGS.mergeRuns) as number; },
    get mergeBeta() { return at(REPO_SETTINGS.mergeBeta) as number; },
    get mergeDryRun() { return at(REPO_SETTINGS.mergeDryRun) as boolean; },
    get mergeCheck() { return at(REPO_SETTINGS.mergeCheck) as boolean; },
    get reviewTakeoverHours() { return at(REPO_SETTINGS.reviewTakeoverHours) as number; },
    get testRepo() { return at(REPO_SETTINGS.testRepo) as boolean; },
    get toolchain() { return at(REPO_SETTINGS.toolchain) as string | null; },
    get ci() { return at(REPO_SETTINGS.ci) as "autocraft" | null; },
    get ciScripts() { return at(REPO_SETTINGS.ciScripts) as ExtraScript[]; },
    get sourceMaxMib() { return at(REPO_SETTINGS.sourceMaxMib) as number | null; },
    buildFeature: (feature: string) => at(REPO_SETTINGS.buildFeature, `${feature}:`) as boolean,
  };
}

/** The `Config` over any reader of stored values; properties read on access. */
function makeConfig(get: Get): Config {
  const c: Record<string, unknown> = { repo: (repo: string) => repoConfig(get, repo) };
  for (const [prop, d] of Object.entries(SETTINGS)) Object.defineProperty(c, prop, { enumerable: true, get: () => d.read(get(d.name)) });
  return c as unknown as Config;
}

// ---- the snapshot ------------------------------------------------------------------------------------------------------

type Store = {
  db: Db; map: Map<string, string | null>; live: ReadonlySet<string>; watch: boolean; maxAgeMs: number; dirty: boolean; reread?: Promise<void>; at: number;
  /** The process's held reading (src/data/control/held.ts) `map` is a copy of, when it is one. */
  from?: Held<ReadonlyMap<string, string | null>>;
  /** Writes of the table seen on the handle. */
  writes: number;
  /** The reading of each open transaction that found the snapshot due, for that transaction alone; `writes` as of that reading. */
  tx: WeakMap<object, { read: Promise<SettingsSnapshot>; map?: SettingsSnapshot; writes: number }>;
};

/** The snapshot of the pass running in the current async context, for the handle it was read on. */
const pass = new AsyncLocalStorage<Store>();

// A write of the settings or the tracked repos on a handle, whoever issues it, drops the process's held readings on it (held.ts).
// A watching snapshot (a job's) reads the settings again after any write to them on its handle, so a step reads back what it
// wrote. A planner pass writes its cursors through writeSetting, which keeps its map current.
onControlWrite((db, table) => {
  dropHeld(db);
  if (table !== "settings") return;
  const s = pass.getStore();
  if (s?.watch && s.db === db) {
    s.dirty = true;
    s.writes++;
  }
});

/** A watching snapshot older than this is read again, so settings other processes change reach a long job. */
const MAX_AGE_MS = 5000;

/**
 * The snapshot's map, read again first when it is watching and due; undefined outside a snapshot on `db` and for `live` keys.
 * A read due is shared by the contexts that wait for it, except inside a transaction: a transaction that waited for a read
 * queued behind its own connection would never end. It reads on its own connection, once unless the table is written, keeps
 * that reading to itself (it may be older than the shared one, or never be committed) and leaves the shared read due.
 */
const snapshotOf = async (db: Db, ...keys: string[]): Promise<Map<string, string | null> | undefined> => {
  const s = pass.getStore();
  if (s?.db !== db || keys.some((k) => s.live.has(k))) return undefined;
  if (s.watch && !s.dirty && Date.now() - s.at > s.maxAgeMs) {
    // The process's reading stands in for a read of the table while no notification or write changed it since.
    const held = processSettings(db, keys);
    if (!held) s.dirty = true;
    else if (held !== s.from) {
      s.map = new Map(held.value);
      s.from = held;
      s.at = held.at;
    }
  }
  const read = (): Promise<SettingsSnapshot> => db.fresh(() => readSettingsSnapshot(db));
  const tx = db.transaction();
  if (tx) {
    const had = s.tx.get(tx);
    if (had?.writes === s.writes) return await had.read;
    if (!had && !s.dirty) return s.map;
    const own: NonNullable<typeof had> = { read: read(), writes: s.writes };
    s.tx.set(tx, own);
    // A read that failed is made again by the next caller.
    void own.read.then((m) => { own.map = m; }, () => { if (s.tx.get(tx) === own) s.tx.delete(tx); });
    return await own.read;
  }
  while (s.dirty || s.reread) {
    if (!s.reread) {
      s.dirty = false;
      s.reread = read().then((m) => { s.map = m; s.at = Date.now(); s.from = undefined; }, (e) => { s.dirty = true; throw e; }).finally(() => { s.reread = undefined; });
    }
    await s.reread;
  }
  return s.map;
};

/** The stored values as this context's last reading has them: its transaction's, else the shared ones. */
const mapOf = (s: Store): Map<string, string | null> => {
  const tx = s.db.transaction();
  return (tx && s.tx.get(tx)?.map) || s.map;
};

/** Keeps the snapshot on `db` current after a write; null deletes. */
function noteWritten(db: Db, rows: Iterable<readonly [string, string | null]>): void {
  const s = pass.getStore();
  if (s?.db !== db) return;
  for (const map of new Set([s.map, mapOf(s)])) for (const [key, value] of rows) {
    if (value === null) map.delete(key);
    else map.set(key, value);
  }
}

export interface SnapshotOptions {
  /** Keys every read takes from the table: settings a running step polls (the pipeline switch, limits). */
  live?: readonly string[];
  /** Read the table again after a write to it on this handle, from any code path. */
  watchWrites?: boolean;
  /** How old a watching snapshot may get before it is read again (default MAX_AGE_MS). A test that counts statements passes Infinity, so its count does not depend on how long the run takes. */
  maxAgeMs?: number;
}

/**
 * Runs `fn` with the settings reads on `db` served from one reading of the table. The snapshot belongs to the async context
 * of `fn`: work that runs meanwhile outside it (other requests, timers) reads the table. Inside, writeSetting/deleteSetting
 * keep it current; a snapshot already open on `db` serves it, read again first when due. Other contexts and connections (the runner thread, the dashboard) keep writing: the pass sees settings as
 * they were at its start (except the `live` keys), and applyProposals re-checks limits and blocks with fresh reads.
 */
export async function withSettingsSnapshot<T>(db: Db, fn: () => Promise<T>, read?: Promise<SettingsSnapshot>, opts: SnapshotOptions = {}): Promise<T> {
  if (pass.getStore()?.db === db) {
    await snapshotOf(db);
    return await fn();
  }
  const map = await (read ?? settingsReading(db));
  // A copy of the process's held reading is as old as that reading.
  const from = copies.get(map);
  return await pass.run({ db, map, live: new Set(opts.live), watch: !!opts.watchWrites, maxAgeMs: opts.maxAgeMs ?? MAX_AGE_MS, dirty: false, at: from?.at ?? Date.now(), from, writes: 0, tx: new WeakMap() }, fn);
}

export type SettingsSnapshot = Map<string, string | null>;

/** One reading of the table for withSettingsSnapshot, so a caller can start it alongside its other reads; the process holds it (held.ts). */
export async function readSettingsSnapshot(db: Db): Promise<SettingsSnapshot> {
  const q = queryDb(db);
  const mark = readingMark(db);
  const map = new Map((await q.all(q.k.selectFrom("main.settings").select(["key", "value"]))).map((r) => [r.key, r.value]));
  holdSettings(db, mark, map);
  return map;
}

/** The held reading each copy settingsReading handed out was made from. */
const copies = new WeakMap<SettingsSnapshot, Held<ReadonlyMap<string, string | null>>>();

/** The settings rows: a copy of the process's held reading while it is current (no statement), else readSettingsSnapshot. */
export async function settingsReading(db: Db): Promise<SettingsSnapshot> {
  const held = processSettings(db);
  if (!held) return await readSettingsSnapshot(db);
  const copy = new Map(held.value);
  copies.set(copy, held);
  return copy;
}

/**
 * The snapshot's map, else the process's held reading when it is current for `keys` (a live key too: a held reading is as fresh as a
 * read of the table); undefined when neither serves them.
 */
const servedOf = async (db: Db, keys: readonly string[]): Promise<ReadonlyMap<string, string | null> | undefined> =>
  (await snapshotOf(db, ...keys)) ?? processSettings(db, keys)?.value;

/** The stored value, undefined when the key has no row. */
export async function setting(db: Db, key: string): Promise<string | undefined> {
  const snap = await servedOf(db, [key]);
  if (snap) return snap.get(key) ?? undefined;
  const q = queryDb(db);
  return (await q.get(q.k.selectFrom("main.settings").select("value").where("key", "=", key)))?.value ?? undefined;
}

/**
 * The stored value read from the table itself, never from a snapshot: for a read-modify-write inside a write transaction, which a
 * snapshot taken earlier (or by another connection's write) would make stale.
 */
export async function settingFresh(db: Db, key: string): Promise<string | undefined> {
  const q = queryDb(db);
  return (await q.get(q.k.selectFrom("main.settings").select("value").where("key", "=", key)))?.value ?? undefined;
}

/** The stored values of `keys` in one read; keys without a row are left out. */
export async function settings(db: Db, keys: string[]): Promise<Map<string, string>> {
  const snap = await servedOf(db, keys);
  if (snap) return new Map(keys.flatMap((k) => { const v = snap.get(k); return v == null ? [] : [[k, v] as const]; }));
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.settings").select(["key", "value"]).where(kx.inList(db, "key", keys)));
  return new Map(rows.flatMap((r) => r.value == null ? [] : [[r.key, r.value] as const]));
}

/** The rows of `keys` in one read, NULL values kept; keys without a row are left out. */
export async function settingRows(db: Db, keys: string[]): Promise<Map<string, string | null>> {
  const snap = await servedOf(db, keys);
  if (snap) return new Map(keys.flatMap((k) => snap.has(k) ? [[k, snap.get(k)!] as const] : []));
  const q = queryDb(db);
  return new Map((await q.all(q.k.selectFrom("main.settings").select(["key", "value"]).where(kx.inList(db, "key", keys)))).map((r) => [r.key, r.value] as const));
}

/** True when the key has a row. */
export async function hasSetting(db: Db, key: string): Promise<boolean> {
  const snap = await servedOf(db, [key]);
  if (snap) return snap.has(key);
  const q = queryDb(db);
  return !!await q.get(q.k.selectFrom("main.settings").select("key").where("key", "=", key));
}

export async function writeSetting(db: Db, key: string, value: string): Promise<void> {
  const q = queryDb(db);
  await q.run(q.k.insertInto("main.settings").values({ key, value }).onConflict((oc) => oc.column("key").doUpdateSet(kx.excluded(["value"]))));
  noteWritten(db, [[key, value]]);
}

export async function deleteSetting(db: Db, key: string): Promise<void> {
  const q = queryDb(db);
  await q.run(q.k.deleteFrom("main.settings").where("key", "=", key));
  noteWritten(db, [[key, null]]);
}

// ---- configuration ----------------------------------------------------------------------------------------------------

/** Runs `fn` with one settings snapshot in its async context (replaces `withSettingsSnapshot`); no statement when `preload` is given, else one. */
export async function withConfig<T>(db: Db, fn: () => Promise<T>, o?: { live?: readonly string[]; watchWrites?: boolean; preload?: ControlSnapshot }): Promise<T> {
  const read = o?.preload ? Promise.resolve(new Map(o.preload.settings)) : undefined;
  return await withSettingsSnapshot(db, fn, read, { live: o?.live, watchWrites: o?.watchWrites });
}

/**
 * Sync accessor on the async-context snapshot: typed instance properties and `.repo(repo)` for repo-scope keys. Values are
 * those of the snapshot's last reading: current at the start of a `withConfig` block, not after a long wait inside one, where
 * a job takes `readConfig`. Live keys are read through `loadLiveConfig`. Throws outside a snapshot.
 */
export function config(db: Db): Config {
  const s = pass.getStore();
  if (s?.db !== db) throw new Error("config: no settings snapshot on this handle (wrap the unit of work in withConfig)");
  return makeConfig((k) => mapOf(s).get(k) ?? undefined);
}

/**
 * `keys` from the unit of work's snapshot, read again first when it is due, so a switch changed by another process reaches a
 * running job within MAX_AGE_MS; outside a snapshot, from the table in one read. `keys` are stored keys (repo keys as `<name>:<repo>`).
 */
export async function readConfig(db: Db, keys: readonly string[]): Promise<Config> {
  const map = await snapshotOf(db, ...keys);
  return map ? makeConfig((k) => map.get(k) ?? undefined) : await freshConfig(db, keys);
}

/** All settings rows, tracked repos with their switches, active trips and limits. */
export async function loadControl(db: Db): Promise<ControlSnapshot> {
  const [settings, tracked, trips, limits] = await db.together(() => Promise.all([settingsReading(db), loadTrackedRepos(db), loadTrips(db, { active: true }), loadStageLimits(db)]));
  return { settings, tracked, trips, limits };
}

/** The Config of stored settings rows, by stored key (repo keys as `<name>:<repo>`). */
export const configOf = (rows: ReadonlyMap<string, string | null>): Config => makeConfig((k) => rows.get(k) ?? undefined);

/**
 * The settings snapshot's whole map of stored values (withSettingsSnapshot), as `setting` and `readConfig` read them inside one:
 * the caller takes the `keys` it needs from it. Undefined outside a snapshot, where they read the table (settingsQuery), and when a
 * key of `keys` is live (read from the table on every use, never from the snapshot).
 */
export const heldSettings = (db: Db, ...keys: string[]): Promise<Map<string, string | null> | undefined> => snapshotOf(db, ...keys);

/** The rows of `keys`, for a statement that reads them beside its own; configOf reads them. */
export const settingsQuery = (db: Db, keys: readonly string[]) => queryDb(db).k.selectFrom("main.settings").select(["key", "value"]).where(kx.inList(db, "key", [...keys]));

/**
 * Bypasses the snapshot, for the checks that guard a GitHub write; `keys` are stored keys (repo keys as `<name>:<repo>`). The process's
 * held reading serves them while no notification or write changed it since it was read (held.ts): that is as fresh as a read.
 */
export async function freshConfig(db: Db, keys: readonly SettingKey[]): Promise<Config> {
  const held = processSettings(db, keys)?.value;
  if (held) return makeConfig((k) => held.get(k) ?? undefined);
  const q = queryDb(db);
  const rows = new Map((await q.all(q.k.selectFrom("main.settings").select(["key", "value"]).where(kx.inList(db, "key", [...keys])))).map((r) => [r.key, r.value] as const));
  return makeConfig((k) => rows.get(k) ?? undefined);
}

const LIVE_KEYS = [...new Set(Object.values(SETTINGS).filter((d) => d.live).map((d) => d.name))];
const LIVE_TTL_MS = 2000;
const liveCache = new WeakMap<Db, { at: number; value: Promise<LiveConfig> }>();

const liveOf = (get: Get): LiveConfig => {
  const c = makeConfig(get);
  return { pipelineEnabled: c.pipelineEnabled, drain: c.pipelineDraining, changedBy: c.pipelineChangedBy, changedAt: c.pipelineChangedAt, jevParallel: c.jevParallel, stepParallel: c.stepParallel };
};

/** The live keys only: from the process's held reading while it is current (held.ts), else read and cached 2 s per process. */
export function loadLiveConfig(db: Db): Promise<LiveConfig> {
  const held = processSettings(db, LIVE_KEYS)?.value;
  if (held) return Promise.resolve(liveOf((k) => held.get(k) ?? undefined));
  const hit = liveCache.get(db);
  if (hit && Date.now() - hit.at < LIVE_TTL_MS) return hit.value;
  const q = queryDb(db);
  // Shared by every job of the process for 2 s: read as no job's (src/runner/job-scope.ts).
  const value = outsideJob(() => q.all(q.k.selectFrom("main.settings").select(["key", "value"]).where(kx.inList(db, "key", LIVE_KEYS)))).then((rows) => {
    const m = new Map(rows.map((r) => [r.key, r.value] as const));
    return liveOf((k) => m.get(k) ?? undefined);
  });
  liveCache.set(db, { at: Date.now(), value });
  void value.catch(() => { if (liveCache.get(db)?.value === value) liveCache.delete(db); });
  return value;
}

/** Batched upsert and delete (`value: null` deletes); keeps the snapshot current and writes one audit row for the batch; joins the caller's transaction, else opens one. */
export async function saveSettings(db: Db, rows: SettingPatch[], by: string, audit?: { action: string; target?: string; details?: unknown }): Promise<number> {
  if (!rows.length) return 0;
  const keyed = new Map<string, string | null>();
  for (const r of rows) {
    if (!defOf(settingKey(r.key, r.repo))) throw new Error(`unknown setting ${settingKey(r.key, r.repo)}`);
    keyed.set(settingKey(r.key, r.repo), r.value);
  }
  const sets = [...keyed].flatMap(([key, value]) => value === null ? [] : [{ key, value }]);
  const dels = [...keyed].flatMap(([key, value]) => value === null ? [key] : []);
  const q = queryDb(db);
  await db.write(async () => {
    for (const part of kx.batches(sets)) await q.run(q.k.insertInto("main.settings").values(part).onConflict((oc) => oc.column("key").doUpdateSet(kx.excluded(["value"]))));
    for (const part of kx.batches(dels)) await q.run(q.k.deleteFrom("main.settings").where(kx.inList(db, "key", part)));
    await addAudit(db, [{ login: by, action: audit?.action ?? "settings-save", target: audit?.target ?? "settings", details: audit?.details ?? { set: sets.map((s) => s.key), deleted: dels } }]);
  });
  noteWritten(db, [...keyed]);
  return keyed.size;
}

/** Stores the rows that do not exist yet, all in one write (an existing row keeps its value, whoever wrote it first wins). */
export async function saveSettingsIfAbsent(db: Db, rows: { key: string; value: string }[], by: string): Promise<void> {
  if (!rows.length) return;
  for (const r of rows) if (!defOf(r.key)) throw new Error(`unknown setting ${r.key}`);
  const q = queryDb(db);
  await db.write(async () => {
    await q.run(q.k.insertInto("main.settings").values(rows).onConflict((oc) => oc.column("key").doNothing()));
    await addAudit(db, [{ login: by, action: "settings-save", target: "settings", details: { setIfAbsent: rows.map((r) => r.key) } }]);
  });
  // The stored value may be an earlier writer's: drop any cached read so the next one goes to the table.
  noteWritten(db, rows.map((r) => [r.key, null] as [string, string | null]));
}

/** Read model for the admin settings page: every stored row with its registry entry (null for a key the registry does not carry). `shown` keeps the rows the page lists. */
export async function listSettings(db: Db, f?: { scope?: "instance" | "repo"; shown?: boolean }): Promise<SettingRow[]> {
  const q = queryDb(db);
  const held = processSettings(db, "all")?.value;
  const stored = held ? [...held].map(([key, value]) => ({ key, value })).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)) : await q.all(q.k.selectFrom("main.settings").select(["key", "value"]).orderBy("key"));
  const rows = stored.map((r): SettingRow => {
    const d = defOf(r.key);
    return { key: r.key, repo: d?.repo ?? null, value: r.value, def: d?.def ?? null };
  });
  return rows.filter((r) => (!f?.scope || r.def?.scope === f.scope) && (!f?.shown || (r.def !== null && r.def.shown !== false)));
}

// ---- test repos ---------------------------------------------------------------------------------------------------------

/** The `test_repo:<repo>` flag. */
export async function isTestRepo(db: Db, repo: string): Promise<boolean> {
  return await hasSetting(db, settingKey("test_repo", repo));
}

/** Repos flagged as test repos, by name. */
export async function testRepos(db: Db): Promise<string[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.settings").select("key").where((eb) => kx.like(db, "key", eb.val(`${kx.likeEscape("test_repo:")}%`), "\\")).orderBy("key"));
  return rows.map((r) => r.key.slice("test_repo:".length));
}

/** Sets the flag; throws for an untracked repo and does nothing when the flag already matches. */
export async function setTestRepo(db: Db, repo: string, on: boolean, by: string): Promise<void> {
  const q = queryDb(db);
  await db.write(async () => {
    const [tracked, flagged] = await db.together(() => Promise.all([
      q.get(q.k.selectFrom("main.tracked_repos").select("name").where("name", "=", repo)),
      q.get(q.k.selectFrom("main.settings").select("key").where("key", "=", settingKey("test_repo", repo))),
    ]));
    if (!tracked) throw new Error(`${repo} is not tracked`);
    if ((flagged !== undefined) === on) return;
    await saveSettings(db, [{ key: "test_repo", repo, value: on ? "1" : null }], by, { action: "test-repo", target: repo, details: { on } });
  });
}
