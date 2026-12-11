// Wire types for the dashboard API. They mirror the server's tables
// (docs/dashboard-spec.md, Data) in camelCase.

import type { UserSettings, UserSettingsReply } from "../../../src/remote/protocol.ts";
import type { DiffLine } from "../../../src/prompts/diff.ts";
export type RepoName = string;

export interface ItemRef {
  repo: RepoName;
  number: number;
}

export type ItemKind = "pr" | "issue";

/** What an item reference shows next to `repo#number`; null when the item is not in the mirror. */
export interface ItemShown {
  kind: ItemKind | null;
  state: ItemState | null;
  title: string | null;
}

export type Relation = "duplicate-of" | "duplicated-by" | "links" | "overlaps" | "fixes";

export type Classifier = "haiku" | "jev" | "sonnet" | "owner";
export type TypeLabel = "bugfix" | "performance" | "missing feature" | "small extra" | "plugin candidate" | "infra";
export type Want = "yes" | "no" | "unclear";

export interface Classification {
  classifier: Classifier;
  at: string;
  typeLabel: TypeLabel;
  want: Want;
  reference: string | null;
  reason: string;
  dupOf: number | null;
}

export type ItemState = "open" | "merged" | "closed";
export type Tier = "whitelisted" | "not" | "override-allow" | "override-deny";

/** Priority level, P0 (critical) to P4 (backlog). */
export type PriorityLevel = "P0" | "P1" | "P2" | "P3" | "P4";

export interface SearchHit extends ItemRef {
  kind: ItemKind;
  title: string;
  author: string;
  state: ItemState;
}

export interface Done {
  mergedByPipeline: number;
  closedByPipeline: number;
  closedByOthers: number;
}

/** Open items by the label the item page shows. */
export interface Funnel {
  open: number;
  notStarted: number;
  working: number;
  waitingForAuthor: number;
  waiting: number;
  needsAnswer: number;
  onHold: number;
  backlog: number;
}

export interface RepoProgress {
  repo: RepoName;
  funnel: Funnel;
  done: Done;
  /** open items at the end of each day since tracking began */
  openTrend: number[];
}

export interface Progress {
  /** When tracking began; done counts and trends start here. */
  trackingSince: string;
  now: string;
  funnel: Funnel;
  done: Done;
  /** items closed or merged per hour by anyone, oldest first, last 24 h */
  perHour: number[];
  /** the same, by the pipeline only */
  perHourPipeline: number[];
  repos: RepoProgress[];
  /** Repos per CI state of the default branch; the top bar shows it. */
  mainCi: MainCiSummary;
}

/**
 * CI on a repo's default branch: red = a gate check failed; optional = only optional checks failed; superseded = the run ended
 * untested because a newer commit became the tip; none = no checks.
 */
export type MainCiState = "green" | "red" | "optional" | "running" | "superseded" | "none";
export type MainCiSummary = Record<MainCiState, number>;
export interface MainCiRepo {
  repo: RepoName;
  /** What the branch counts as: red also while the newest head's checks run, or its run was superseded, after a red head. */
  state: MainCiState;
  /** The newest head's own state. */
  headState: MainCiState;
  branch: string;
  headSha: string;
  headline: string | null;
  committedAt: string | null;
  /** The checks that failed at the head `state` comes from; url is the run's page. */
  failing: { name: string; url: string | null }[];
  /** When the culprit head turned red; null unless the branch is red. */
  redSince: string | null;
  lastGreenSha: string | null;
  /** The first red head after the last green one, with the PR its message names. */
  culprit: { sha: string; headline: string | null; pr: number | null } | null;
  updatedAt: string;
  /** What AutoCraft is doing about the red head ("rerunning failed jobs", "asked an operator", "needs a fix", ...); null when nothing. */
  autocraft: string | null;
}
/** GET /api/main-ci: red first, then optional, running, superseded, none, green; each group by name. */
export interface MainCi {
  summary: MainCiSummary;
  repos: MainCiRepo[];
}

export type Role = "operator" | "maintainer" | "viewer";

export interface User {
  login: string;
  role: Role;
  /** repos where GitHub grants write, maintain or admin */
  writeRepos: RepoName[];
  /** repos the user runs: an operator on every repo, a maintainer where GitHub grants write; per-repo and per-item actions (commands, hold, releases, areas) show for these */
  runRepos: RepoName[];
}
export type InferenceTier = "top" | "mid" | "small";
export type InferenceEffort = "low" | "medium" | "high" | "xhigh" | "max";
export type InferenceSettings = { /** Accepted model families per tier. */ models: Record<InferenceTier, string[]>; /** The lowest effort a helper may declare per tier; a tier without one takes any. */ minEffort: Partial<Record<InferenceTier, InferenceEffort>> };

// ---- Contributors, Repos and Access (docs/dashboard-spec.md, Pages) ----

export type OverrideStatus = "allow" | "deny";

export interface WhitelistRule {
  minMerged: number;
  /** 0 to 1 */
  minRate: number;
}

export interface Contributor {
  login: string;
  /** Effective status: an override wins over the automatic tier. */
  tier: Tier;
  /** From merge history under the current rule, ignoring any override. */
  autoTier: "whitelisted" | "not";
  override: OverrideStatus | null;
  /** False for an allow given to another GitHub account than the one the login is bound to now (or to no recorded account). */
  overrideInEffect: boolean;
  /** Operators only; absent for everyone else. */
  overrideNote?: string | null;
  overrideBy: string | null;
  overrideAt: string | null;
  /** Merged PRs a person was behind: merged on GitHub by a person, or by AutoCraft on a person's approval or command. */
  merged: number;
  /** Merged PRs AutoCraft merged on the automatic merge rule's approval alone: left out of `merged` and the rate. */
  ruleMerged: number;
  closedUnmerged: number;
  open: number;
  /** merged / (merged + closed unmerged); null with no finished PRs */
  mergeRate: number | null;
  lastMerge: string | null;
  repos: RepoName[];
}

export type ContributorSort = "login" | "tier" | "merged" | "closed" | "open" | "rate" | "last" | "repos";

export interface ContributorFilter {
  /** part of the login */
  q?: string;
  tier?: Tier;
  repo?: RepoName;
  sort?: ContributorSort;
  desc?: boolean;
  /** page size (server default 50, at most 500) and offset */
  limit?: number;
  offset?: number;
}

export interface ContributorList {
  rule: WhitelistRule;
  /** rows matching every filter */
  total: number;
  /** authors matching `q` and `repo`, per effective tier (before the tier filter) */
  byTier: Record<Tier, number>;
  contributors: Contributor[];
}

/** What a whitelist rule would do, before it is saved. Counts are of every author. */
export interface RulePreview {
  rule: WhitelistRule;
  authors: number;
  /** allowed under the current rule: whitelisted by the rule or by an allow override */
  allowedNow: number;
  allowedAfter: number;
  /** status changes; overrides never change; at most 20 logins each, most merged first */
  gained: { count: number; logins: string[] };
  lost: { count: number; logins: string[] };
}

export interface OverrideInput {
  /** null clears the override */
  status: OverrideStatus | null;
  /** private note, at most 300 characters */
  note?: string;
}

/** A per-repo approval: Fix red main (TrackedRepo.mainFixing). */
export interface RepoApproval {
  approved: boolean;
  approvedBy: string | null;
  approvedAt: string | null;
}

/** What the Label stage's plan holds for one repo. */
export interface RepoLabels {
  /** open items that would get labels */
  toAdd: number;
  /** open items with nothing to add: already labelled or not settled */
  skipped: number;
  /** open items with a different type label set by a person */
  conflicts: number;
}

/**
 * A repo's switch for automatic work (GET /api/repos/:repo/switch; POST with `{ on }` answers the same). On: AutoCraft also works the
 * items nobody started there (triage, reviews, fixes, the automatic merge rule); off: only what people start, approve or command runs.
 */
export interface RepoSwitch {
  repo: RepoName;
  on: boolean;
  /** who last flipped it; null when nobody has */
  by: string | null;
  at: string | null;
  /** the viewer may flip it: an operator, or a maintainer with write access to the repo */
  mayFlip: boolean;
}

export interface TrackedRepo {
  name: RepoName;
  /** GitHub org or user that owns the repo; null for a tracked repo without a repos row, which is not synced until it has one */
  owner: string | null;
  tracked: boolean;
  openPrs: number | null;
  openIssues: number | null;
  /** issue and PR rows in the mirror */
  mirrored: number;
  syncedAt: string | null;
  /** null for repos that are not tracked */
  labels: RepoLabels | null;
  /** Fix red main: reruns flaky failed jobs on a red default branch, pushes a fix PR and opens an issue for an infrastructure failure, whether or not automatic work is on; null for repos that are not tracked. */
  mainFixing: RepoApproval | null;
  /** Checks whose failure does not stop a merge or turn main red: exact names, or prefixes ending in `*`; set by operators. Empty for repos that are not tracked. */
  optionalChecks: string[];
  /** Check names seen on the repo's recent PRs and default-branch heads, with each workflow's `<workflow> / *` prefix. */
  seenChecks: string[];
  /** The repo's switch for automatic work (RepoSwitch). False for repos that are not tracked. */
  on: boolean;
  /** Whether the viewer may flip this repo's switch: an operator, or a maintainer with write access to the repo. */
  canSwitch: boolean;
  /** The caller may change the repo's optional checks and build features (the same rule as canSwitch). */
  canManage: boolean;
  /** The build features shown for the repo, each with its switch; empty for repos that are not tracked. */
  buildFeatures: RepoBuildFeature[];
}

export type RepoBuildFeature = { feature: BuildFeatureName; on: boolean };

export interface AccessEntry {
  login: string;
  role: Role;
  addedBy: string | null;
  addedAt: string | null;
  note: string | null;
  /** active sessions */
  sessions: number;
  /** An operator's limit for the login's live agent workspaces; null: the instance setting. */
  agentWorkspaces: number | null;
  /** An operator's limit for the login's agent build pods at once; null: the instance setting. */
  agentBuilds: number | null;
}

export interface SessionInfo {
  id: number;
  login: string;
  createdAt: string;
  lastSeen: string;
  expiresAt: string;
  userAgent: string | null;
  /** the session making this request */
  current: boolean;
}

/** Messages that name the item. Links need the server's key file; the count does not. */
export interface DiscordInfo {
  count: number;
  links: { url: string; at: string }[];
  /** Messages that asked for attention on the item; the links are the same messages, newest first. */
  signals?: number;
  signalLinks?: { url: string; at: string }[];
}

export interface DiscordChannel {
  channelId: string;
  guildId: string;
  guildName: string | null;
  name: string | null;
  watched: boolean;
  /** A review channel: people without write access post their own pull requests and issues there to have them reviewed (threads count under it). */
  review: boolean;
  /** `/autocraft runner setup` and `connect` are allowed here: members with an allowed role connect their own restricted Task Runner (threads count under it). */
  runner: boolean;
  /** Tracked repo whose new-issue page the bot's "File a new issue" button opens; null uses the top search result's repo. */
  defaultRepo: string | null;
  /** Name of the category the channel sits in; null when it has none. The list arrives in Discord's sidebar order. */
  category: string | null;
}

/** The answer to adding a filing-only repo: the setup, and how the bot files into the repo just added. */
export type DiscordFilingAdded = DiscordSetup & { added: { owner: string; name: string; mode: "submit" | "link"; why: string | null } };

export interface DiscordSetup {
  /** `off` while the runner has not started the gateway client (no token file). */
  state: "off" | "connecting" | "connected" | "reconnecting" | "failed";
  detail: string | null;
  at: string | null;
  channels: DiscordChannel[];
  /** Tracked repos a channel's default can be. */
  repos: string[];
  /** Public repos of any owner the bot offers without tracking them. `mode`: "submit" when the GitHub App covers the repo (Submit for me), else "link" (only the GitHub link), with `why`. */
  filingRepos: { owner: string; name: string; addedBy: string; addedAt: string; mode: "submit" | "link"; why: string | null }[];
  /** Every public tracked repo with whether the bot offers it in its repo select; `used` of `max` places are filled (offered repos plus filing-only ones). */
  offer: { repos: { name: string; label: string; offered: boolean }[]; used: number; max: number };
  contact: string;
  /** Whether the bot adds a reaction to messages it recorded against items. */
  reactOn: boolean;
  /** A custom emoji name (resolved per server) or one Unicode emoji. */
  reactEmoji: string;
  /** The public privacy page. */
  privacyPath: string;
  /** Linked Discord accounts: the opaque row id, the dashboard login and when. */
  links: { id: string; login: string; linkedAt: string }[];
  usage: DiscordUsage;
  rolePanel: DiscordRolePanel;
  /**
   * Restricted Task Runners: each guild's roles by name (highest first, as Discord orders them), and the roles that allow connecting one
   * (`allowed`). With no runner channel or no allowed role, nobody can connect one.
   */
  runnerRoles: { guildId: string; roles: { id: string; name: string }[]; allowed: string[] }[];
}

/** The contributor role panel: the channel its Verify button is posted in and the role it gives (null when off). `posted` is what the runner last did there. */
export interface DiscordRolePanel {
  channelId: string | null;
  roleId: string | null;
  guildId: string | null;
  posted: { messageId: string | null; error: string | null; at: string } | null;
}

/** What the public issue bot did, for the Discord page. */
export interface DiscordUsage {
  /** Events over the last 24 hours and 7 days: reports started, refused as junk, filed by the bot, sent to GitHub after the bot refused, offered only the link by the filing limits. */
  counts: Record<"started" | "junk" | "filed" | "link" | "limits", { day: number; week: number }>;
  /** Model calls and cost of each discord.* prompt. */
  prompts: { prompt: string; day: { calls: number; usd: number }; week: { calls: number; usd: number } }[];
  /** Issues filed from Discord in the last 24 hours, newest first. `githubUrl`: the issue on GitHub for a filing-only repo (no item page); null for a tracked repo. */
  filed: { repo: string; number: number; login: string; at: string; githubUrl: string | null }[];
  /** Whether a Task Runner takes Discord calls now, and why not; null when Discord calls do not use Task Runners. */
  capacity: { ready: boolean; why: string | null } | null;
}

/** A single-use code to type into the bot in Discord, and when it stops working. */
export interface DiscordLinkCode {
  code: string;
  expiresAt: string;
}

/** Whether the signed-in user has linked a Discord account. */
export interface DiscordAccount {
  linked: boolean;
  at: string | null;
  /** False when the server cannot make link codes, so the menu hides "Link Discord". */
  configured: boolean;
}

/** A live agent token of any login (operators see all of them). */
export type AccessToken = McpToken & { login: string };
export interface GithubAppStatus {
  /** The app's keys are stored and readable. */
  configured: boolean;
  /** The instance-wide GitHub identity: the box account, or the GitHub App (writes and dashboard sign-in). */
  identity: "box" | "app";
  /** False when the server has nowhere to keep the keys. */
  canRegister: boolean;
  /** Stored keys exist that this process cannot open (sealed with another session_key); registering needs the replace confirmation. */
  keysUnreadable: boolean;
  defaultName: string;
  /** The session's CSRF token, for the registration form. */
  csrf: string;
  /** The signed-in operator has let the app act as them; null when no app is registered. */
  authorized: boolean | null;
  app: { id: string; slug: string; mention: string | null; name: string | null; installUrl: string; transferUrl: string } | null;
  /** Each account the app is installed on, with the repos it covers; `allowed`: the account is on the allowed owners list; `protected`: it owns a tracked or filing-only repo or the app, so its installation is never removed. */
  installations: { id: number; owner: string; type: "User" | "Organization" | null; selection: "all" | "selected"; repos: string[]; createdAt: string | null; allowed: boolean; protected: boolean }[];
  /** Accounts the app may be installed on; empty: any account, nothing is removed. `kept`: why the account cannot be taken off the list. */
  allowedOwners: { login: string; addedBy: string; addedAt: string; kept: string | null }[];
  /** Org setup links that can still be used. */
  links: GithubSetupLink[];
  /** Set when GitHub could not be read. */
  error: string | null;
}

/** A one-time link for an organization's owner to set the app up; the link's URL is shown once, when it is created. */
export interface GithubSetupLink {
  id: string;
  org: string;
  createdBy: string;
  createdAt: string;
  expiresAt: string;
}

export interface AccessOverview {
  entries: AccessEntry[];
  sessions: SessionInfo[];
  tokens: AccessToken[];
  /** The instance settings a login without an operator's limit gets: agent_workspaces_per_login and agent_build_slots_per_login. */
  agentDefaults: { workspaces: number; builds: number };
}

export interface AuditEntry {
  at: string;
  login: string;
  action: string;
  target: string | null;
  details: Record<string, unknown> | null;
}

export interface AuditFilter {
  /** the actor or the target */
  login?: string;
  action?: string;
  limit?: number;
  offset?: number;
}

// ---- classifiers ----------------------------------------------------------

/** One run in which at least two classifiers judged the same items. */
export interface ClassifierRun {
  id: string;
  at: string;
  /** Pairs with items in both, `a` being the one with probabilities when only one has them. */
  pairs: { a: string; b: string; items: number }[];
}

export interface Agreement {
  n: number;
  agree: number;
}

export interface ConfidenceBand {
  /** Label such as "≥0.99" or "0.95–0.99". */
  band: string;
  n: number;
  agree: number;
  /** Items at or above this band's lower bound, and those that agree. */
  cumN: number;
  cumAgree: number;
}

export interface FlagAgreement {
  flag: string;
  n: number;
  agree: number;
  both: number;
  onlyA: number;
  onlyB: number;
}

export interface ClassifierReport {
  runs: ClassifierRun[];
  run: string;
  a: string;
  b: string;
  labels: string[];
  items: number;
  overall: Agreement;
  byKind: { pr: Agreement; issue: Agreement };
  /** Grouped by classifier `a`'s label. */
  byLabel: ({ label: string } & Agreement)[];
  byRepo: ({ repo: string } & Agreement)[];
  /** `confusion[i][j]`: `a` said labels[i], `b` said labels[j]. */
  confusion: number[][];
  /** Bands of classifier `a`'s top-label probability; empty when `a` recorded none. */
  bands: ConfidenceBand[];
  flags: FlagAgreement[];
}

export interface Disagreement {
  repo: string;
  number: number;
  kind: ItemKind;
  state: ItemState | null;
  title: string;
  a: { label: string | null; prob: number | null };
  b: { label: string | null; prob: number | null };
}

export interface DisagreementList {
  total: number;
  rows: Disagreement[];
}

export interface AuditPage {
  entries: AuditEntry[];
  total: number;
  /** every action the log knows, for the filter */
  actions: string[];
}

// ---- run and cost ---------------------------------------------------------

export interface UsageTotals {
  calls: number;
  items: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** Sum of the costs agents reported; null when none did. */
  usd: number | null;
  /** First start to last end, in seconds. */
  wallSeconds: number;
}

export interface CostReport {
  runs: { id: string; from: string; to: string }[];
  /** A run id, or "" for all runs. */
  run: string;
  total: UsageTotals;
  /** Distinct items with a classification in the run (or all runs); `total.items` counts an item once per model. */
  itemsClassified: number;
  stages: ({ stage: string; model: string } & UsageTotals)[];
  repos: ({ repo: string } & UsageTotals)[];
  /** Calls run by users' helpers, per user (user-local mode); `login` is null for calls on server accounts. */
  users: ({ login: string | null } & UsageTotals)[];
  /** Spend per time bucket; `bucket` is an ISO hour or day. */
  series: { bucket: string; tokens: number; usd: number | null }[];
  bucketSize: "hour" | "day";
}

// ---- pipeline (runner jobs, steps, the on/off switch and stage limits) ------------------------------

/** `waiting`: parked, holding no process until the event it waits for (a model call taken, a workspace ready) wakes it. */
export type JobState = "queued" | "running" | "waiting" | "done" | "failed" | "cancelled";

/** A step parameter. Only enums, tracked repos, bounded whole numbers and run ids: never free text. */
export type StepParam =
  | { name: string; label: string; help?: string; required: boolean; kind: "enum"; options: string[]; default?: string }
  | { name: string; label: string; help?: string; required: boolean; kind: "repo"; options: string[] }
  | { name: string; label: string; help?: string; required: boolean; kind: "int"; min: number; max: number; default?: number }
  | { name: string; label: string; help?: string; required: boolean; kind: "run-id"; default?: string };

export type JobParams = Record<string, string | number>;

export interface JobUsage {
  /** Model calls (token_usage rows) made by the job. */
  calls: number;
  input: number;
  output: number;
  /** Sum of reported costs; null when no call reported one. */
  costUsd: number | null;
}

/** A job's statements at one call site (its loader's label, or the code that sent the statement), over all its runs. */
export interface JobDbSite {
  /** The site; "other" sums the sites past the top ones. */
  site: string;
  statements: number;
  /** Postgres round trips, a write's BEGIN and COMMIT included; 0 on SQLite. */
  roundTrips: number;
  rows: number;
  ms: number;
}

/** What a job cost the database over all its runs (staff only). */
export interface JobDb {
  statements: number;
  roundTrips: number;
  ms: number;
  /** The top sites by round trips, then statements, and "other" last; they add up to `statements` and `roundTrips`. Empty for a job that recorded none. */
  sites: JobDbSite[];
}

export interface Job {
  id: number;
  step: string;
  params: JobParams;
  /** A login, `pipeline` (the autopilot) or `cli`. */
  requestedBy: string;
  requestedAt: string;
  state: JobState;
  startedAt: string | null;
  endedAt: string | null;
  progress: string | null;
  summary: string | null;
  error: string | null;
  cancelRequested: boolean;
  usage: JobUsage | null;
  /** Models the job's step uses, e.g. ["jev", "haiku"]; known before any call is made. */
  models: string[];
  /** Why the queued job does not start, e.g. "No Task Runner takes photocraft"; null otherwise. */
  waiting: string | null;
  /** What the job cost the database, by call site: in a staff reader's job list asked with `db=1` and in a job's detail (null there for viewers); absent otherwise. */
  db?: JobDb | null;
}

/** An item a job handled and what happened to it. */
export interface JobItem extends ItemRef, ItemShown {
  outcome: string | null;
}

export interface JobDetail extends Job {
  /** The caller may cancel the job: an operator, or a maintainer with write access to its repo. The server sets it per request. */
  canCancel: boolean;
  /** The items the job handled, in the order it handled them; hidden repos left out. */
  items: JobItem[];
  /** The end of the job's log, with anything token-like replaced; null for viewers. */
  log: string | null;
  logTruncated: boolean;
  /** What the job cost the database, by call site; null for viewers. */
  db: JobDb | null;
}

export interface JobList {
  jobs: Job[];
  total: number;
}

export interface JobFilter {
  step?: string;
  state?: JobState;
  limit?: number;
  offset?: number;
}

export type StageLimit = { step: string; title: string; perDay: number | null; usedToday: number; pausedReason: string | null;
  /** What the stage is doing when nothing pauses it: "running", "queued", or why it is not starting ("nothing to do", "waiting for CI on 3 PRs in x"). */
  status?: string | null };
export type PipelineState = { enabled: boolean; /** Switched to drain: no new jobs, jobs already running keep their writes; shown as "Draining". Never true with enabled. */ draining: boolean; changedBy: string | null; changedAt: string | null; heartbeat: string | null; limits: StageLimit[]; outside: OutsideState };

export interface PipelineStep {
  name: string;
  title: string;
  description: string;
  stage: number;
  requires: "operator";
  params: StepParam[];
  /** null when the step can run; otherwise why not. */
  unavailable: string | null;
  lastJob: Job | null;
}

export interface PipelineStage {
  n: number;
  name: string;
  /** How the stage runs today. */
  mode: "automatic" | "steps" | "planned";
  steps: string[];
  state: "running" | "queued" | "ok" | "failed" | "idle" | "planned";
}

export interface SyncRun {
  startedAt: string;
  endedAt: string | null;
  mode: string | null;
  items: number | null;
  error: string | null;
}

export interface PipelineOverview {
  stages: PipelineStage[];
  steps: PipelineStep[];
  runner: { lastSeen: string | null; alive: boolean };
  sync: { lastFinishedAt: string | null; runs: SyncRun[] };
  /** `waiting`: parked jobs, which hold no process. */
  counts: { queued: number; running: number; waiting: number };
}

// ---- prompts ----------------------------------------------------------------

/** One registered model prompt (src/prompts), as the Prompts page shows it. */
export interface PromptInfo {
  id: string;
  stage: string;
  purpose: string;
  /** The first is the default. */
  models: string[];
  runner: "claude" | "jev";
  /** The command line, as a shell would show it; the prompt or request goes on stdin. */
  command: string;
  settings: { label: string; value: string }[];
  /** Items per call, attempts per item and the time limit per call. */
  limits: { perCall: number; attempts: number; timeoutSeconds: number };
  /** The text that runs, with its `{{name}}` placeholders; for Jev, the request body. */
  template: string;
  /** Claude without tools: the fixed text sent as `--system-prompt`; null when the call keeps the CLI's own system prompt (sandboxed) or is a Jev request. */
  system: string | null;
  placeholders: { name: string; meaning: string }[];
  /** Jev only: each question as it runs; `lead` is the opening of its instructions (the untrusted-data sentence), which an edit keeps. */
  questions: { id: string; type: string; lead: string; instructions: string; criteria: Record<string, string> | null }[];
  output: string;
  validation: string;
  /** Exactly what would be sent on stdin for `exampleItems` (made-up items). */
  example: string;
  exampleItems: string[];
  /** Who may change the prompt and how it stands against the release. */
  edit: PromptEditState;
  /** Claude: the text that runs, in its editable and locked parts (what an edit starts from); Jev: [] (edited with the Jev form). */
  segments: PromptSegment[];
}

/** A part of a Claude prompt's text form: editable text, or a locked block (`name`) that an edit keeps as it is. */
export interface PromptSegment {
  locked: boolean;
  /** The locked block's name; null for editable text. */
  name: string | null;
  text: string;
}

export type PromptRevisionKind = "release" | "edit" | "rollback" | "use-release";

/** One stored revision of a prompt or of a repository's guidance. */
export interface PromptRevisionInfo {
  rev: number;
  /** release: the release default; edit: a saved edit; rollback: an earlier revision's text again; use-release: the switch back to the release default. */
  kind: PromptRevisionKind;
  /** What a call of this revision records as its prompt version. */
  version: string;
  /** "release" for a release default. */
  author: string;
  at: string;
  note: string;
  /** The revision it was made from (an edit's starting revision, the revision a rollback copies). */
  fromRev: number | null;
  active: boolean;
}

export interface PromptEditState {
  /** The active revision; null while no revision is stored (the release default runs as revision 1). */
  rev: number | null;
  /** Who made the active revision ("release" for a release default); null while no revision is stored. */
  author: string | null;
  /** The release default runs (no edit is active). */
  following: boolean;
  /** The active edit was made against an older release default than the running release's. */
  newerDefault: boolean;
  /** With a newer default: the revision that ran the release default the active edit was made against; null otherwise, or when that default is not stored. */
  baseRev: number | null;
  /** The active edit no longer fits the release's locked blocks or placeholders (Jev: its question keys or criteria labels), so the release's text runs. */
  structureChanged: boolean;
  /** The signed-in user may save, roll back and switch this prompt to the release default. */
  mayEdit: boolean;
  /** The prompt receives each repository's guidance. */
  guidanceSlot: boolean;
  /** An interactive prompt that runs another prompt's text: its edits are made on that one. */
  sameAs: string | null;
}

export interface PromptProblem {
  /** Where the problem is: "body", "note", "rev", "locked block output (2)", "editable text 3", "guidance", ... */
  where: string;
  message: string;
}

/** A dry run of a save (POST .../check): the problems that would refuse it, the change against the text that runs now and the version it would record. */
export interface PromptCheckReply {
  ok: boolean;
  problems: PromptProblem[];
  diff: PromptDiffLine[];
  /** The version the text would record; null when it is refused. */
  version: string | null;
}

/** POST /api/prompts/:id, its check, and the same for a repository's guidance. `baseRev`: the active revision the edit started from (null while none is stored). */
export interface PromptSaveBody {
  body: string;
  note: string;
  baseRev: number | null;
}

/** The reply of a save, a rollback or a switch to the release default: the new revision, or the problems that refused it (nothing stored). */
export interface PromptSaveReply {
  ok: boolean;
  problems: PromptProblem[];
  rev: number | null;
  version: string | null;
}

export type PromptDiffLine = DiffLine;

/** GET /api/prompts/:id/diff?from=&to= (a revision number, "release" for the running release default, "active" for the text that runs). */
export interface PromptDiffReply {
  id: string;
  scope: string;
  from: string;
  to: string;
  diff: PromptDiffLine[];
}

/** GET /api/prompts/:id/history (with ?repo= for repo.guidance), newest first; [] while no revision is stored. */
export interface PromptHistory {
  id: string;
  scope: string;
  revisions: PromptRevisionInfo[];
}

/** A repository's guidance for its review and fix-writing prompts (one per repository). */
export interface RepoGuidance {
  repo: RepoName;
  /** "" for none. */
  text: string;
  rev: number | null;
  author: string | null;
  at: string | null;
  note: string | null;
  /** The prompts that receive it. */
  prompts: string[];
  /** The signed-in user may change it (an operator, or a maintainer with write access on the repo). */
  mayEdit: boolean;
  /** Newest first. */
  history: PromptRevisionInfo[];
}

/** GET /api/prompt-guidance: the repositories with guidance that the user can see. */
export interface PromptGuidanceList {
  prompts: string[];
  repos: RepoGuidance[];
}

export interface PromptsReport {
  /** Git commit the server runs, or null when unknown. */
  commit: string | null;
  prompts: PromptInfo[];
  /** Comments the pipeline posts on GitHub; fixed text, no model. */
  comments: CommentTemplate[];
}

export interface CommentTemplate {
  id: string;
  stage: string;
  purpose: string;
  /** The text with `{{name}}` placeholders. */
  text: string;
  placeholders: { name: string; meaning: string }[];
  /** The text for made-up values. */
  example: string;
}

/** A search hit ranked by embedding similarity (`/api/similar`, `/api/search?mode=semantic`). */
export interface SimilarHit extends SearchHit {
  /** Cosine similarity of the two embeddings; near-duplicates score about 0.9 and up. */
  score: number;
  /** How a closed issue was closed. */
  stateReason: "completed" | "not-planned" | "duplicate" | null;
  /** The item's settled type label (see src/classify/settled.ts); null while unsettled. */
  label: string | null;
  labelBy: string | null;
}

// ---- Jev, agent runs and rates -------------------------------------------------------------

/** Whether Jev is in use; `unavailable` says why not (Haiku then does its work) and since when. */
export type JevStatus = { enabled: boolean; unavailable: { reason: string; since: string } | null };

export type AgentRunState = "running" | "done" | "failed";
export type AgentRun = {
  id: number;
  jobId: number | null;
  step: string;              // runner step name
  stage: number;             // stage number from docs/pipeline.md
  promptId: string;          // prompt registry id
  promptVersion: string;     // registry version or content hash
  provider: "claude" | "jev";
  model: string;             // e.g. "sonnet", "haiku", "jev"
  items: (ItemRef & ItemShown)[];   // at most 50
  itemCount: number;         // all items in the call
  state: AgentRunState;
  startedAt: string;
  endedAt: string | null;
  inputTokens: number | null; outputTokens: number | null;
  cacheReadTokens: number | null; cacheWriteTokens: number | null;
  costUsd: number | null;    // USD; Jev is input tokens at the flat price; null for runs from before costs were stored
  summary: string | null;    // one line: verdict counts, error class
  progress?: string;         // running calls with tools: the latest thing the model is doing
  via?: RemoteVia;           // user-local mode: who ran the call and with what
  refusal?: AgentRunRefusal; // operators and maintainers: the model's safety filter declined this run
};
/**
 * A run the model's safety filter declined. `outcome`: the call was `retried` on another Task Runner or tier, or `failed` because
 * nothing else could take it. `retry`: the call's last later run, null while none ran or for refusals recorded before runs kept their call.
 */
export type AgentRunRefusal = { outcome: "retried" | "failed"; retry: { id: number; state: AgentRunState } | null };
/**
 * A model call run by a user's helper: their login, the harness (claude, codex) and the model it reported. `runner`: the Task Runner's
 * label, absent when the reader may not see it (another person's private runner, a label that is the machine's hostname).
 */
export type RemoteVia = { login: string; harness: string; model: string; runner?: string };
export type AgentRunDetail = AgentRun & {
  prompt: string | null;     // rendered prompt; null once past retention (ten years)
  output: string | null;     // raw model output, same retention
  error: string | null;
  tools: AgentRunTool[];     // tool uses in order
  textsHidden?: boolean;     // prompt, output and tool arguments are withheld from this user (viewers)
  transcripts?: AgentRunTranscript[]; // full transcripts, one per Task Runner attempt; absent for viewers
  transcriptsOff?: boolean;  // this instance has no transcript store (operators and maintainers only)
};
/** A stored full transcript of one attempt of a call: its summary; the events are read with `agents.transcript`. */
export type AgentRunTranscript = {
  id: number;
  attempt: number;
  outcome: "done" | "failed" | "refused";
  bytes: number;             // stored (gzip) size
  rawBytes: number;
  lines: number;             // events
  toolCount: number;
  lastTool: string | null;
  createdAt: string;
};
/** One readable piece of a transcript: a model message, thinking, a tool call and its result, or another harness event. */
export type TranscriptEntry = {
  at: string | null;         // arrival of the event on the Task Runner
  kind: "system" | "user" | "text" | "thinking" | "tool" | "result" | "final" | "event";
  name?: string;             // tool: the tool's name; user: the sender of a message steered into the running call
  text: string;              // capped; `truncated` counts the characters left out
  truncated?: number;
  isError?: boolean;
  sub?: boolean;             // from a subagent (the explorer)
  parent?: string;           // sub: the id of the tool call that started the subagent
  id?: string;               // tool and result: the tool call's id, which pairs a call with its result
};
export type TranscriptView = { runId: number; transcript: AgentRunTranscript; entries: TranscriptEntry[]; omitted: number };
/**
 * A run's transcript page: the newest stored transcript (its entries read with `agents.transcript`), or, until one is stored,
 * the live events the Task Runner sent while the call ran. Read from batch `from` (0: the start, the latest entries with
 * `earlier` counting those before them; else only what came after it); `cursor` is the next read's `after`, and `more` says
 * that read has more at once.
 */
export type RunTranscriptView = {
  runId: number;
  running: boolean;
  progress: string | null;   // running: the Task Runner's latest progress line
  sendsLive: boolean | null; // whether the run's Task Runner sends live events; null when unknown
  storeOn: boolean;          // the instance stores transcripts: an ended run's stored transcript may still come; without a store the live events are the transcript
  transcript: AgentRunTranscript | null;
  live: { from: number; cursor: number; more: boolean; entries: TranscriptEntry[]; events: number; earlier: number } | null;
};
/** Where transcripts are stored; `active` null: transcripts are off. `source`: the admin setting or the environment. */
export type TranscriptStoreStatus = {
  active: { kind: "local" | "s3"; source: "settings" | "environment"; dir: string | null; endpoint: string | null; bucket: string | null; prefix: string; accessKeyId: string | null } | null;
  saved: { kind: "local" | "s3"; endpoint: string; bucket: string; prefix: string; accessKeyId: string; secretSet: boolean } | null;
  environment: boolean;      // a bucket is configured in the environment
  problem: string | null;
};
export type TranscriptStoreInput = { kind: "local" } | { kind: "s3"; endpoint: string; bucket: string; prefix: string; accessKeyId: string; secretAccessKey?: string };
export type AgentRunTool = {
  seq: number;
  tool: string;              // e.g. "Read", "mcp__build__check"
  args: string | null;       // scrubbed JSON, capped; null for viewers without text access; results are never stored
  resultBytes: number | null;
  isError: boolean;
  startedAt: string | null;  // null when the call's output was not streamed
  endedAt: string | null;
  check: { id: number; command: string; crate: string | null; testName: string | null; outcome: string | null } | null;
};
export type AgentRunPage = { runs: AgentRun[]; nextCursor: string | null };
/**
 * `finished`: done or failed; `recent`: every state. `person` (the login whose Task Runner ran the call), `runner` (a Task Runner's label),
 * `refused` and `window` (runs started in the last 24 hours, 7 days or 30 days) are for operators and maintainers.
 */
export type AgentRunFilter = { state?: AgentRunState | "finished" | "recent"; step?: string; repo?: string; person?: string; runner?: string; cursor?: string; limit?: number; refused?: boolean; window?: RefusalWindow };
export type RefusalWindow = "24h" | "7d" | "30d";
/** Refused runs in a time range per prompt, repo (a run's first item), model and Task Runner user; `failed`: those nothing else could take. `key` null: none (no item, no user). */
export type RefusalGroup = { key: string | null; n: number; failed: number };
/** `capped`: more refused runs than the server counts; the counts cover the newest ones. */
export type RefusalBreakdown = { window: RefusalWindow; total: number; failed: number; capped: boolean; byPrompt: RefusalGroup[]; byRepo: RefusalGroup[]; byModel: RefusalGroup[]; byLogin: RefusalGroup[] };

/** One step's model calls in one bucket: `runs` calls, the `items` they covered, `failed` of them failed. */
export type RateBucket = { t: string; items: number; runs: number; failed: number };
export type Rates = {
  window: "24h" | "7d"; bucket: "hour" | "day";
  stages: { step: string; title: string; buckets: RateBucket[] }[];
};

// ---- Build environments and tasks -----------------------------------------------------------------------

export type Capabilities = {
  os: "linux" | "macos" | "windows";
  arch: "x86_64" | "aarch64";
  cpus: number; memGb: number; diskGb: number;
  display: boolean;          // can render UI (Xvfb or real) for screenshots
  gpu: boolean;
  toolchains: string[];      // e.g. ["rust-stable", "node-24"]
  warmSigner?: boolean;      // holds the warm-snapshot signing key; takes no PR-code tasks
  warm?: WarmLine[];         // kubernetes: warm keys the cluster's nodes hold (src/build/warm-status.ts)
  warmErrors?: string[];     // kubernetes: nodes whose warm-sync agent cannot work, as "node: why"
  services?: string[];       // kubernetes: services a step may run beside it ("postgres")
};
/** A warm key's newest version on the cluster's nodes: held by `nodes` of the `of` nodes that report. */
export type WarmLine = { key: string; commit: string; nodes: number; of: number };

/**
 * The warm caches (GET /api/envs/caches, `envs caches`): what each node's warm-sync agent reports, where the runner placed
 * each key, the warm producer's state per repository, and the crate mirror's git allowlist. Node data is the runner's last
 * read of the status ConfigMaps (src/build/caches.ts). `repo` is null for a key no tracked repository maps to.
 */
export type CacheReport = {
  /** When the runner last read the nodes' status ConfigMaps; null before it has. */
  readAt: string | null;
  nodes: CacheNode[];
  /** The placement in force; null without one (every node then keeps every key warm-assign lists). */
  placement: CachePlaced[] | null;
  /** Why the runner could not place keys; null when it could. */
  placementNote: string | null;
  /** The environment warm builds run on and their toolchain image; null without an enabled warm writer. */
  writer: { env: string; image: string | null } | null;
  repos: CacheRepo[];
  /** Null when the runner has not read the allowlist (no Kubernetes environment, or a runner without the reporter). */
  mirror: CacheMirror | null;
};
export type CacheNode = {
  node: string;
  /** When the node's agent last wrote its status, by the node's clock. */
  updated: string;
  /** Written within the last 15 minutes; a stale node counts as not warm. */
  fresh: boolean;
  fs: { sizeBytes: number; usedBytes: number; usedPct: number } | null;
  /** Bytes of the versions keys are current at, and of replaced versions still in their grace period. */
  warmBytes: { current: number; grace: number } | null;
  keys: CacheHeld[];
  pending: { key: string; repo: string | null; why: string }[];
  badBlobs: { key: string; repo: string | null; count: number }[];
  /** Why the agent cannot work at all; null when it can. */
  error: string | null;
};
export type CacheHeld = {
  key: string; repo: string | null; commit: string; bytes: number; image: string | null;
  /** When the version was published, and when this node finished syncing it. */
  stored: string; synced: string;
  /** The key's newest version: the last successful warm build's commit, else the newest any fresh node holds. */
  newest: boolean;
  /** Placed on this node; null without a placement. */
  placed: boolean | null;
};
export type CachePlaced = { key: string; repo: string | null; nodes: { node: string; fresh: boolean; holds: "newest" | "older" | "none" }[] };
/** `current`: the published version is of the current head and toolchain image; `behind`: of an older head; `image`: of another toolchain image; `never`: nothing published. */
export type CacheFreshness = "current" | "behind" | "image" | "never";
export type CacheRepo = {
  repo: string; key: string;
  /** Whether the warm producer builds the repo: as a pipeline repo, added by an operator, excluded, or not at all. */
  coverage: "pipeline" | "added" | "excluded" | "none";
  freshness: CacheFreshness;
  /** The default-branch head the latest main-CI poll saw. */
  head: string | null;
  /** The newest warm task, in any state. */
  last: { id: number; state: TaskState; summary: string | null; headSha: string; endedAt: string | null } | null;
  /** The newest successful warm task: what the store holds for the key. */
  published: { id: number; headSha: string; image: string | null; endedAt: string | null } | null;
  warmTarget: "tmpfs" | "pvc" | "none"; warmTargetSource: "operator" | "auto";
  /** Bytes of the last published version. */
  bytes: number | null;
  /** Fresh nodes that hold the published version, of the fresh nodes. */
  nodes: number; of: number;
};
export type CacheMirror = {
  /** The repositories the mirror serves over git; null when the ConfigMap could not be read. */
  allowlist: string[] | null;
  error: string | null;
  readAt: string;
  /** Environments whose pods fetch through the mirror. */
  envs: string[];
};
export type Requires = Partial<Pick<Capabilities, "os" | "arch" | "display" | "gpu">> & {
  toolchains?: string[]; minMemGb?: number; minDiskGb?: number;
  services?: string[];
};
export type EnvKind = "local-sandbox" | "remote" | "kubernetes";
export type EnvTask = {
  id: number; step: string; repo: RepoName; number: number | null;
  /**
   * The plan steps running now: the first step without a result, or the step the log is on when that comes later. When that step is in a
   * parallel run of a kubernetes environment, every step of the run without a result. Empty when every step has a result.
   */
  runningSteps: string[];
  startedAt: string;
};
export type BuildEnv = {
  id: string; label: string; kind: EnvKind;
  enabled: boolean; online: boolean; lastSeenAt: string | null;
  slots: number; running: number;
  /** The claimed and running tasks, oldest first: what the busy slots are doing. */
  tasks: EnvTask[];
  capabilities: Capabilities | null;   // as last reported by the worker
  version: string | null;              // worker software version
  pausedReason: string | null;         // e.g. "disk 12 GB free (needs 20)"
  /** Set by an operator: the only environments that take the security lane's private tasks, and they take no PR code. */
  confidential: boolean;
  /** A kubernetes environment's settings; null for the other kinds. */
  settings: KubeSettings | null;
};
/** A kubernetes environment: where and how the runner starts a task's build pods (src/build/pods.ts). */
export type KubeSettings = {
  namespace: string;
  /** The AutoCraft image for the task, source and upload pods; null: the runner's own (AUTOCRAFT_IMAGE). */
  image: string | null;
  /** Toolchain name → image the steps run in. Empty until a toolchain image is published; the environment then takes no task that names a toolchain. */
  toolchainImages: Record<string, string>;
  workerUrl: string;
  /** Each step container's CPU; the task, source and upload pods take a fixed small share. */
  cpuRequest: string; cpuLimit: string;
  /** Each step container's memory for a repository without its own size (src/build/sizing.ts). */
  memoryRequest: string; memoryLimit: string;
  ephemeralRequest: string; ephemeralLimit: string;
  /** No step pod's memory request or limit goes above this, also after OOM raises. */
  maxPodMemory: string;
  /** `cluster`: the runner takes as many tasks as the nodes have room for, up to the slots; `fixed`: exactly the slots. */
  capacity: "cluster" | "fixed";
  /** CPU and memory per node that capacity leaves free for others. */
  nodeReserveCpu: string; nodeReserveMemory: string;
  /** An operator's priority class for every build pod; null: each pod's own class (src/build/pods.ts buildPriorityClass). */
  priorityClassName: string | null;
  /**
   * Priority of workspaces and the pods their sessions start: `craft` gives workspace pods `craft-workspace-v2` and their fetch,
   * build and moved build pods `craft-session-build`; `cluster-default` names no priority class on any of them, so the cluster's
   * default priority applies and those classes need not exist (src/build/workspace-pods.ts).
   */
  workspacePriority: "craft" | "cluster-default";
  /** Size and storage class of the task's volume. */
  storage: string; storageClass: string;
  /** Longest a task may take from its first pod to its last. */
  deadlineSec: number;
  /** Longest one step may run, below its own limit. */
  maxStepSec: number;
  /** The wall time a test step's CPU request is sized for, from its measured CPU-seconds (src/build/pods.ts testStepCpu); never enforced. */
  testTargetSec: number;
  /** The most cores a test step requests (at least cpuRequest still applies). */
  testCpuMax: number;
  runtimeClassName: string | null;
  arch: "x86_64" | "aarch64";
  /** Workspace pods: how many run at once in the environment, and each one's resources and volume size. */
  workspaceSlots: number;
  workspaceCpuRequest: string; workspaceCpuLimit: string;
  workspaceMemoryRequest: string; workspaceMemoryLimit: string;
  workspaceEphemeralRequest: string; workspaceEphemeralLimit: string;
  workspaceStorage: string;
  /** Read-only WebDAV endpoint of the CI runners' compile cache (sccache) that offline Rust steps read; null: no cache. */
  sccacheUrl: string | null;
  /**
   * The warm producer: the environment builds only default-branch heads (step `warm` tasks), writes the compile cache and
   * publishes the warm store. Needs cacheWriteUrl, writerSecret, signingSecret and sccacheUrl.
   */
  warmWriter: boolean;
  /** The toolchain images carry Mesa software Vulkan (lavapipe), so the environment takes tasks that require `display`; steps get the software-render env and no display server. */
  display: boolean;
  /** Read-write WebDAV endpoint of the compile cache and warm store (warm producer only). */
  cacheWriteUrl: string | null;
  /** Secret in the namespace with `username` and `password` for cacheWriteUrl. */
  writerSecret: string | null;
  /** Secret in the namespace with the warm store's signing key, `private.pem`. */
  signingSecret: string | null;
  /** ClusterIP of the crate mirror; `mirror` steps reach crates.io and GitHub only through it. null: no mirror. */
  crateMirror: string | null;
  /** Image of the Postgres server a `postgres` step runs beside (a sidecar in its pod); null: the environment takes no such step. */
  postgresImage: string | null;
};
export type EnvInput = { label?: string; enabled?: boolean; slots?: number; confidential?: boolean; settings?: Partial<KubeSettings> };
export type EnvCreate = { id: string; label: string; kind: EnvKind; slots: number; confidential?: boolean; settings?: Partial<KubeSettings> };
export type TaskStep = {
  name: string;                         // "fetch deps", "build", "test", "screenshot"
  cmd: string[];                        // argv, run inside the container
  network: "fetch" | "none" | "mirror"; // "fetch": registry/GitHub egress allowed; "none": no network; "mirror": crates.io and GitHub through the crate mirror only
  timeoutSec: number;
  artifacts?: string[];                 // globs under /out to return
  bare?: boolean;                       // run without the /target and /cache mounts
  postgres?: boolean;                   // a Postgres server runs beside the step at localhost (DATABASE_URL, PG*); build pods only
  cpuFromRequest?: boolean;             // a test runner that sets its concurrency from the CPU request (Node test scripts): sized from its CPU-seconds (src/build/pods.ts stepCpuOf)
  parallel?: string;                    // consecutive offline steps with one key run at the same time in build pods (the next step waits for all); other runtimes run them in order
};
export type TaskState = "queued" | "claimed" | "running" | "done" | "failed" | "cancelled" | "lost";
/** `cpuMs`: the CPU time the step used (build pods only), which over `durationMs` gives its average cores. */
/** `jobs`: the cargo job count a build pod's step ran with when AutoCraft set it from the step's CPU request. */
export type TaskResult = { step: string; exitCode: number | null; durationMs: number; timedOut: boolean; peakMemBytes?: number; cpuMs?: number; jobs?: number; oomKilled?: boolean };
export type TaskArtifact = { name: string; bytes: number; contentType: string };
export type BuildTask = {
  id: number; jobId: number | null; step: string;   // pipeline step that created it
  repo: RepoName; number: number | null;            // PR
  headSha: string; baseSha: string | null;
  requires: Requires; priority: number;
  plan: TaskStep[];
  state: TaskState; envId: string | null; envLabel: string | null;
  cancelRequested: boolean;
  queuedAt: string; claimedAt: string | null; startedAt: string | null; endedAt: string | null;
  heartbeatAt: string | null;
  results: TaskResult[];
  artifacts: TaskArtifact[];
  summary: string | null;
  /** Bytes of the unified diff applied to the checkout before the plan; null when the task has none. */
  patchBytes: number | null;
  /** Shared build cache: `build` fills it, `use` reads it. */
  warm: { key: string; role: "use" | "build" } | null;
  /** The integration batch this task checks (step merge-batch); null for other tasks. */
  batch: TaskBatch | null;
  /** Kind, state and title of the PR in `number`; null with `number` null. */
  item: ItemShown | null;
  /** Set for a build of the default branch head with no PR and no patch (warm and baseline runs). */
  baseline: { branch: string | null } | null;
  /** The environment the worker ran the steps in; null until the task finishes, or when it failed before the steps. */
  sandbox: SandboxEnv | null;
};
/** `fork` is the `<owner>/<repo>` the batch branch was pushed to; null before the push. `shown` lists kind, state and title of each of `prs`, in order. `commitSha` is the integration commit, `baseSha` the default branch head it was built on. */
export type TaskBatch = { id: number; branch: string; fork: string | null; commitSha: string; baseSha: string; prs: number[]; shown: ItemShown[] };
/** Image and CI-gate inputs a task ran with. Worker-sent: shown as plain text only. */
/** `checkouts`: the CI gate's extra checkouts, in the instance's configured order, with the commit each step got (null: none). */
export type SandboxEnv = { image: string; baseImage: string; packages: string[]; checkouts: { repo: string; ref: string | null }[] };
/** Worker-sent text: shown as plain text only, never as markup. */
export type BuildTaskDetail = BuildTask & { /** null (with the patch) for viewers: staff only. */ logTail: string | null; logBytes: number; logTruncated: boolean; patch: string | null; /** The caller may cancel the task: an operator, or a maintainer with write access to its repo. The server sets it per request. */ canCancel: boolean; /** The plan steps running now, as in EnvTask; empty unless the task is claimed or running. */ runningSteps: string[] };
export type TaskFilter = { state?: TaskState | "active"; env?: string; repo?: string; cursor?: string; limit?: number };
export type TaskPage = { tasks: BuildTask[]; next: string | null };
/** Queued and running tasks and the slots left over the online, enabled environments (the flowchart's Verify node). */
export type BuildFeatureName = "screenshots" | "push-tests" | "batch-build" | "scan-tests" | "nightly" | "pr-builds" | "implement";
/**
 * `repos` lists the repos whose switch is on; `on` is scan-tests' instance-wide switch (false for the per-repo features).
 * `shown`: the dashboard shows the feature's switch (its builds run on the cluster's build pods today).
 */
export type BuildFeatureState = { feature: BuildFeatureName; on: boolean; repoScoped: boolean; shown: boolean; repos: string[] };
export type PrBuildScope = "outside" | "all";
/** `repos` is every tracked repo the viewer can see. `prBuilds`: the scope of each of those repos and the builds a repo may start a day. */
/** `manageable`: the repos whose shown feature switches the viewer may flip (operators: all; maintainers: those they can write to). */
export type BuildFeatures = { features: BuildFeatureState[]; repos: string[]; manageable: string[]; prBuilds: { scopes: Record<string, PrBuildScope>; perDay: number } };
/** `on` switches the feature for `repo` (scan-tests: instance-wide, no repo); `scope` (with `repo`, pr-builds only) and `perDay` (pr-builds only) set the build scope and the daily cap. At least one of the three. */
export type BuildFeatureInput = { feature: BuildFeatureName; on?: boolean; repo?: string; scope?: PrBuildScope; perDay?: number };

export type BuildSummary = { queued: number; running: number; slots: number; free: number; online: number };

// ---- Health (GET /api/health) ---------------------------------------------------

/** A thing that needs attention; `to` is the page where it is fixed. `info` problems do not break "all healthy". */
export type HealthProblem = { id: string; area: "pipeline" | "runner" | "workers" | "breaker" | "limit" | "account" | "jev" | "main-ci" | "jobs" | "sync" | "deadline" | "liveness" | "database"; tone: "bad" | "warn"; text: string; to: string; since: string | null; /** Set on a job stopped for running past its step's limit or ended at the crash limit: the step an operator acknowledges to clear the warning. */ ackStep?: string; /** Another warning an operator clears by acknowledging it. */ ack?: "app-foreign-install"; /** `to` is a server page (an authorization flow), opened with a full page load that returns here. */ fullPage?: true };
export type Health = {
  pipeline: { enabled: boolean; by: string | null; at: string | null };
  problems: HealthProblem[];
};
/** How long the same kind of work took before: median, the 90th percentile ("late") and how many runs that is, in milliseconds. */
export interface LiveEstimate { median: number; p90: number; samples: number }
/** What a stretch of a lane's time went to: a model call, or one step of a build task (setup, build, tests, lint, other). */
export type LiveOpKind = "model" | "setup" | "build" | "tests" | "lint" | "other";
export interface LiveOp {
  kind: LiveOpKind;
  label: string;
  /** The model and account, or the build step's command name. */
  detail: string | null;
  start: string;
  /** Null while it runs. */
  end: string | null;
  /** For a running op: how long the same work took before. */
  estimate: LiveEstimate | null;
  failed?: boolean;
}
/** One unit of the pipeline's work on the Live board: a job (with its model calls and build tasks) or a build task or call of its own. */
export interface LiveLane {
  key: string;
  title: string;
  state: "running" | "queued" | "done" | "failed";
  /** Started (or queued, while queued). */
  start: string;
  end: string | null;
  /** The latest progress line while running, or the outcome once ended. */
  line: string | null;
  item: (ItemRef & ItemShown) | null;
  itemCount: number;
  repo: string | null;
  /** The job, call or task page. */
  detail: string;
  /** How long this step took before, for a running lane. */
  estimate: LiveEstimate | null;
  ops: LiveOp[];
}
/** One model call on a worker's row of the Live board. */
export interface LiveWorkerCall {
  /** The agent run; its page is `/agents/<id>`. */
  id: number;
  /** The step's name, which picks its colour. */
  step: string;
  /** The step's title, e.g. "Review pull requests". */
  title: string;
  model: string;
  item: (ItemRef & ItemShown) | null;
  itemCount: number;
  start: string;
  /** Null while it runs. */
  end: string | null;
  failed?: boolean;
  /** Input, output and cache tokens of a finished call; null while it runs or when not recorded. */
  tokens: number | null;
  /** For a running call: how long the same step and model took before. */
  estimate: LiveEstimate | null;
}
/**
 * Who does the model calls, one row each on the Live board's worker view: a person's Task Runner (with their own tokens), the runners
 * their owners keep private (one row, no owner), or Jev. For operators and maintainers.
 */
export interface LiveWorker {
  /** "runner:<token id>", "login:<login>" (a runner no longer known), "private" or "jev". */
  key: string;
  kind: "runner" | "private" | "jev";
  /** The runner's label ("Task Runner" without one), "Private Task Runner", or "Jev". */
  name: string;
  /** A runner's owner. */
  login: string | null;
  /** A runner's harness ("claude", "codex"). */
  harness: string | null;
  /** online: takes calls; held: online but not taking any (`note` says why); offline: no fresh status. */
  status: "online" | "held" | "offline";
  note: string | null;
  /** Calls running now, against `slots` (null when not known). */
  busy: number;
  slots: number | null;
  /** The models a shared runner with a fresh status offers. */
  models: string[];
  /** The calls that ran in the board's last hour, oldest first. */
  calls: LiveWorkerCall[];
}
/** `GET /api/live-board`: running and queued work and what ended in the last minutes, for the Live timeline on Home. `workers` only for staff. */
export interface LiveBoard { lanes: LiveLane[]; workers?: LiveWorker[] }

// ---- security deep scan (operators and maintainers only; viewers get 404) ----------------------------------

/** A scan is active in `modeling` (including while it waits in the job queue), `scanning` and `verifying`. */
export type ScanState = "modeling" | "scanning" | "verifying" | "done" | "stopped" | "capped" | "failed";
export type FindingSeverity = "critical" | "high" | "medium" | "low";
export type FindingState = "new" | "dismissed" | "backlog" | "fixing" | "ready" | "landing" | "landed" | "advisory" | "awaiting-admin" | "published";

/** One of the signed-in user's agent tokens for the MCP Connector; the token itself is shown only when made. `canAnswer`: the token's agent may send commands. */
export type McpToken = { id: number; label: string | null; /** `connector`: the MCP Connector; `runner`: a Task Runner credential. */ kind: "connector" | "runner"; /** A restricted Task Runner a Discord member connected: it runs only their own review-channel reviews. */ restricted?: boolean; canAnswer: boolean; /** The token's helper may claim model calls in the user-local inference mode. */ canRun: boolean; createdAt: string; lastUsedAt: string | null; expiresAt: string };
/** The user's live tokens, the most they may hold, and the server's MCP path (on the dashboard's own origin). */
export type McpTokens = { tokens: McpToken[]; max: number; path: string; /** Whether a token that sends commands can be made. */ answering: boolean };
/** After making a token: the list, the new token's id, and its value, shown this once. */
export type McpTokenCreated = McpTokens & { id: number; token: string };

/** The signed-in user's own settings, and their user-local helpers as the server last saw them (src/remote/protocol.ts). */
export type { HelperInfo as RemoteHelper, Readiness as HelperReadiness, UsageWindow, Machine, RunnerInfo, RunnersReply, PendingRunnerLogin, LoginScopes } from "../../../src/remote/protocol.ts";
/**
 * `manualOnly`: the user's Task Runners take only the calls the user picked and follow-ups of their own sessions. `tasks`: the
 * ids of `taskChoices` the runners take from the queue; every one unless the user unticked some. A choice's `about` says what
 * the task does, `models` which Claude models its calls ask for.
 */
/**
 * `taskItems`: the items the runners take work on: every item, started items only, or items the user started.
 * `runnerPrivate`: the Live board shows the runners' calls to others under one "Private Task Runner" row, without the user's login,
 * the runners' labels, slots or models.
 */
export type TaskItems = "all" | "started" | "mine";
/**
 * `fixRedMain`: the runners take Fix red main's calls of `fixRedMainRepos` (empty: every repo), also under Manual only (src/remote/fix-red-main.ts).
 * `setupDismissed`: the person dismissed the setup banner (web/src/shell/SetupBanner.tsx).
 */
export type MySettings = UserSettingsReply & { manualOnly: boolean; tasks: string[]; taskChoices: { id: string; title: string; about: string; models: string[] }[]; taskItems: TaskItems; runnerPrivate: boolean; fixRedMain: boolean; fixRedMainRepos: string[]; setupDismissed: boolean; };
export type MySettingsChange = UserSettings & { manualOnly: boolean; tasks: string[]; taskItems: TaskItems; runnerPrivate: boolean; fixRedMain: boolean; fixRedMainRepos: string[]; setupDismissed: boolean; };

/** Why a queued model call waits, most specific first: picked by a user; waiting for the runner that holds its session; no runner ready for its tier; every ready runner is Manual only; every runner that may take it is busy; no ready runner's user can take calls on its repo; calls ahead of it. */
export type ModelQueueWhyCode = "picked" | "session" | "bound" | "bound-off" | "owner-off" | "login" | "no-runner" | "manual-only" | "busy" | "no-repo-access" | "task-off" | "items-off" | "behind";

/** One queued model call of the user-local inference mode, as GET /api/model-queue shows it to the signed-in user's role. */
export interface ModelQueueCall {
  id: number;
  items: (ItemRef & ItemShown)[];
  /** The runner step's name, and its title. */
  step: string;
  kind: string;
  tier: InferenceTier;
  model: string;
  /** Median cost of the prompt's recent finished runs; null without history. */
  estCostUsd: number | null;
  waitedMs: number;
  why: { code: ModelQueueWhyCode; text: string };
  /** Null when no live pick holds it; `login` only for maintainers and operators. */
  picked: { login?: string } | null;
  /** Whether the signed-in user may pick it now. */
  pickable: boolean;
  /** A gating call: the fast lane may take it. */
  gating: boolean;
  followUp: boolean;
  /** Maintainers and operators: the last attempt's error, when it had one. */
  lastError?: string;
}

/** GET /api/model-queue. `runners`: fresh ready runners taking calls on their own and Manual only ones (`manualLogins` for maintainers and operators). `me.picks` of `me.pickMax`: the user's live picks and the most they may hold. */
export interface ModelQueue {
  calls: ModelQueueCall[];
  runners: { autopilot: number; manual: number; manualLogins?: string[] };
  me: { canPick: boolean; manualOnly: boolean; picks: number; pickMax: number };
}

// ---- redesign: one status per item, Home, the two-sided item page, findings as items ----------------------------

export type ItemPhase = "Triage" | "Waiting for a person" | "Review" | "Fixing" | "Verifying" | "In queue" | "Merged" | "Closed" | "Held" | "Out of scope" | "Pipeline off";

/** Where an item is, what it waits for and what happens next; every page draws the same line. */
export interface ItemStatus {
  phase: ItemPhase;
  /** What it waits for, in words ("CI on a1b2c3d", "a maintainer"); null when it does not wait. */
  waiting: string | null;
  /** What happens when the wait ends. */
  next: string | null;
  /** When the item entered this state. */
  since: string;
  /** Held for model work because its author is outside the team: over the daily limit or in a surge. */
  outside?: OutsideHold;
}

/** Why an outside author's item waits for model work. `limit` is the author's daily limit for the item's kind. */
export type OutsideHold = { reason: "limit" | "surge"; author: string; kind: "pr" | "issue"; limit: number };
/** The outside-author protections: the three numbers (0 turns one off) and how many items are held now. */
export type OutsideState = { prsPerDay: number; issuesPerDay: number; surgePerHour: number; heldByLimit: number; heldBySurge: number; authors: number; /** The surge breaker while it is tripped. */ tripped: { reason: string; since: string } | null };
/** One item held for its author, in the group row of Needs you. */
/** One outside author with held items (GET /api/pipeline/outside/held); `surge`: at least one is held by the surge breaker. */
export type HeldAuthor = { author: string; prs: number; issues: number; /** When the oldest of them was opened. */ oldest: string | null; surge: boolean };

/** An author's items in the repos the reader may see (GET /api/authors/<login>). Rejected: pull requests closed without a merge. */
export interface AuthorStats {
  /** The login as GitHub spells it. */
  login: string;
  /** On the team, as Items rows mark it. */
  team: boolean;
  prs: { opened: number; merged: number; rejected: number; open: number };
  issues: { opened: number; open: number; closed: number };
}

export type DownloadsRange = "all" | "today" | "yesterday" | "7d" | "30d" | "90d" | "12m" | "1h" | "3h" | "6h" | "12h";

export interface DownloadsBar { key: string; label: string; count: number }

export interface DownloadsReport {
  range: DownloadsRange;
  from: string | null;
  to: string;
  /** First recorded poll; ranges starting earlier only count from here. Null before the first poll. */
  historyFrom: string | null;
  apps: { repo: string; name: string }[];
  /** `downloads` counts full releases; `nightlyDownloads` counts pre-releases (nightly builds), which every other figure leaves out. */
  totals: { downloads: number; nightlyDownloads: number; issuesOpened: number; issuesClosed: number; prsMerged: number; stars: number; issuesPer1k: number | null };
  /** `stars` is gained in the range, or the total for "all". */
  byApp: { repo: string; name: string; downloads: number; nightly: number; stars: number }[];
  platforms: DownloadsBar[];
  processors: DownloadsBar[];
  formats: DownloadsBar[];
  /** Top 7 releases ("<App> v<x>") and "Other versions". */
  versions: DownloadsBar[];
  /** Newest 50 full releases. */
  releases: { repo: string; app: string; tag: string; publishedAt: string; latest: boolean; downloads: number; issues: number; per1k: number | null }[];
}

// ---- Workspaces ----------------------------------------------------------------------------------------------

export type WorkspaceState = "requested" | "starting" | "seeding" | "ready" | "parked" | "ended" | "failed";
export type WorkspaceCallState = "queued" | "running" | "done" | "failed";

/** One workspace in the list (GET /api/workspaces). Without `canSee`, the error and cost are left out. */
export type WorkspaceSummary = {
  id: number;
  repo: RepoName;
  baseSha: string;
  app: string | null;
  state: WorkspaceState;
  stateAt: string;
  node: string | null;
  /** How the target started: the warm version copied, or "started cold: <why>"; null when the workspace has no warm target. */
  warm: string | null;
  createdAt: string;
  endedAt: string | null;
  /** The issue or PR of the workspace's first session; null when no session names one. */
  item: number | null;
  sessions: number;
  /** Cost of the sessions' model calls; null when none reported one or the reader may not see it. */
  costUsd: number | null;
  /** Operators and maintainers with write on the repo read errors, calls, prompts and replies. */
  canSee: boolean;
};
export type WorkspacePage = { workspaces: WorkspaceSummary[]; next: string | null };

/**
 * The agent build share (GET /api/agent-builds, operators and maintainers): build pods of agent workspaces run within `total`
 * slots over all users and `perLogin` per user; the rest wait in a line that takes users in turn. `workspace` and `call` (the
 * command's number in its workspace) are null for other users' builds unless the reader is an operator.
 */
export type AgentBuildQueue = {
  slots: { inUse: number; total: number; free: number; perLogin: number };
  logins: { login: string; workspaces: { state: string; count: number }[]; running: number; waiting: number }[];
  running: { login: string; workspace: number | null; call: number | null; since: string }[];
  line: { place: number; login: string; workspace: number | null; call: number | null; since: string }[];
  /** The reader's own caps: build pods at once and live agent workspaces, and whether each is an operator's limit for the reader. */
  limits: { builds: number; workspaces: number; buildsOverride: boolean; workspacesOverride: boolean };
};

export type WorkspaceSession = {
  id: number;
  kind: string | null;
  item: number;
  state: "queued" | "starting" | "running" | "done" | "failed";
  /** Left out for readers who may not see the workspace's content. */
  outcome: string | null;
  forLogin: string | null;
  requestedBy: string | null;
  createdAt: string;
  endedAt: string | null;
  costUsd: number | null;
  /** The model's final reply; operators and maintainers only. */
  reply: string | null;
  /** The text the session was asked to work on; operators and maintainers only. */
  prompt: string | null;
  jobId: number | null;
};

export type WorkspaceDetail = WorkspaceSummary & {
  /** The fields below are null or empty for readers who may not see the workspace's content. */
  error: string | null;
  pod: string | null;
  env: string | null;
  layout: number | null;
  sessionList: WorkspaceSession[];
};

/** A call's metadata; its output is read when the row opens (WorkspaceCallOutput), its image from the image endpoint. */
export type WorkspaceCall = {
  id: number;
  /** The `ws run` number; null for other calls. */
  n: number | null;
  tool: string;
  /** The command (shell), the path (read, write, edit, glob, grep), the app (app_start) or the binary. */
  summary: string;
  state: WorkspaceCallState;
  isError: boolean;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  /** The call has settled with a result to read. */
  hasOutput: boolean;
  images: number;
  /** The image's bytes are gone: its size, hash and why (the session's image limit, or the time after the workspace ended); null while they are kept. */
  notKept: { bytes: number; sha256: string; note: string | null } | null;
};
/** Calls oldest first; `older` is the cursor of the earlier page (the id to pass as `before`). */
export type WorkspaceCalls = { calls: WorkspaceCall[]; older: string | null };
/** Untrusted text, shown as text: the first 4000 and the last 20000 characters of a longer output; `chars` is the full length. */
export type WorkspaceCallOutput = { output: string | null; chars: number };

/**
 * Home. `needs` holds items waiting for an answer on repos the reader may act on (operators: every repo; maintainers:
 * repos with GitHub write; viewers: none). Viewers get `waiting` (every waiting item) and `running`; others get `mine` (items
 * they started, approved or stopped). `runner` is null for viewers and when model calls run on the server's own accounts.
 */
/** One tracked repo on the Repos page: its counts, whether automatic work is on, and the breakers that paused a step. */
export interface MaintainRepo {
  name: RepoName;
  /** The repo's switch (RepoSwitch). */
  on: boolean;
  /** The reader runs the repo: an operator, or a maintainer with write access. */
  canRun: boolean;
  /** The repo's paused merge breaker, if any: its reason, and whether the reader may resume it (operators, maintainers with write access). */
  trips: { key: string; text: string; canResume: boolean }[];
  open: number;
  started: number;
  waiting: number;
  mergedWeek: number;
}

/** A browser error a dashboard page reports (POST /api/web-errors); the server adds the time and the login. */
export interface WebErrorReport {
  message: string;
  /** At most 4 KB; the server trims a longer one. */
  stack?: string;
  /** The page's path, without query or fragment. */
  path?: string;
  /** The hash of the build's entry chunk. */
  build?: string;
  userAgent?: string;
}
