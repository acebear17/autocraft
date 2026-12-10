import { keepPreviousData, useInfiniteQuery, useQuery as useTanstackQuery } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useRef } from "react";
import { topicsFor, type Topic } from "./topics";
import { usePageProject, withProject } from "./scope";
import type { AgentsResponse, HomeResponse, ItemEventsResponse, ItemGithubResponse, ItemResponse, ItemsQuery, ItemsResponse, QueueResponse, RequestBody, RequestReply, WithdrawReply, StatsResponse, V2Enabled, CostResponse, HeadlineResponse, RatesResponse, OverviewResponse } from "./v2";
import type { AgentBuildQueue, WorkspaceCallOutput, WorkspaceCalls, WorkspaceDetail, WorkspacePage, TranscriptStoreInput, TranscriptStoreStatus, TranscriptView, RunTranscriptView, WebErrorReport } from "./types";
import type {
  DownloadsReport,
  DownloadsRange,
  CacheReport,
  DiscordAccount,
  InferenceEffort,
  InferenceSettings,
  InferenceTier,
  MySettings,
  MySettingsChange,
  LoginScopes,
  PendingRunnerLogin,
  RunnersReply,
  DiscordLinkCode,
  DiscordFilingAdded,
  DiscordSetup,
  Health,
  MaintainRepo,
  AccessOverview,
  McpTokenCreated,
  McpTokens,
  GithubAppStatus,
  GithubSetupLink,
  JevStatus,
  AuditFilter,
  AuditPage,
  HeldAuthor,
  OutsideState,
  Contributor,
  ContributorFilter,
  ContributorList,
  OverrideInput,
  MainCi,
  Progress,
  PromptsReport,
  PromptInfo,
  PromptHistory,
  PromptCheckReply,
  PromptDiffReply,
  PromptGuidanceList,
  PromptSaveBody,
  PromptSaveReply,
  RepoGuidance,
  RepoName,
  Role,
  RulePreview,
  SearchHit,
  SimilarHit,
  TrackedRepo,
  RepoSwitch,
  User,
  WhitelistRule,
  Job,
  JobDetail,
  JobFilter,
  JobList,
  PipelineOverview,
  PipelineState,
  StageLimit,
  BuildEnv,
  BuildFeatureInput,
  BuildFeatureName,
  BuildFeatures,
  BuildTask,
  BuildTaskDetail,
  EnvCreate,
  EnvInput,
  TaskFilter,
  TaskPage,
} from "./types";

/** The dashboard API as the frontend sees it. The mock and the HTTP client both implement it. */
export interface Api {
  /** The signed-in user; `settings` holds their own settings (maintainers and operators). */
  me: {
    (): Promise<User>;
    settings: {
      get(): Promise<MySettings>;
      put(body: Partial<MySettingsChange>): Promise<MySettings>;
    };
  };
  repos(): Promise<RepoName[]>;
  /** Owners of the visible repos that are not storytold's, by repo name. */
  repoOwners(): Promise<Record<string, string>>;
  /** Sends a browser error report; never throws, and sends nothing before the session's token is known. */
  reportError(report: WebErrorReport): Promise<void>;
  /** What needs attention on the instance. */
  health(): Promise<Health>;
  /** Top bar: jumps by number, logins, words in titles and bodies. */
  search(q: string): Promise<SearchHit[]>;
  progress(): Promise<Progress>;
  /** The new core's reads and its one request call (src/dash/api/v2). */
  v2: {
    enabled(): Promise<V2Enabled>;
    items(query: ItemsQuery & { q?: string }): Promise<ItemsResponse>;
    item(repo: RepoName, number: number): Promise<ItemResponse>;
    home(): Promise<HomeResponse>;
    queue(repo?: RepoName): Promise<QueueResponse>;
    agents(): Promise<AgentsResponse>;
    /** The item's text and conversation from the mirror: the GitHub tab. */
    github(repo: RepoName, number: number): Promise<ItemGithubResponse>;
    /** The item's log, oldest first: the latest page, or the page before `before` (a response's `older`). */
    events(repo: RepoName, number: number, before?: string | null): Promise<ItemEventsResponse>;
    /** The viewer has seen the notes written to them on the item: they leave the viewer's inbox. */
    notesRead(repo: RepoName, number: number): Promise<{ read: number }>;
    /** The sender, or an operator, withdraws a message (its entry's `key`) whose work waits for a Task Runner. */
    withdraw(repo: RepoName, number: number, key: string): Promise<WithdrawReply>;
    /** The work of the last 7 days: the task half of the Stats page. */
    stats(): Promise<StatsResponse>;
    /** Merges per day and the period's reviews, implementations and backlog change, for the last 7 or 30 days. */
    statsHeadline(days: 7 | 30): Promise<HeadlineResponse>;
    /** Operators and maintainers: the spend of the model calls of the last `days` days. */
    statsCost(days: number): Promise<CostResponse>;
    /** Model calls per step per hour (24h) or day (7d). */
    statsRates(window: "24h" | "7d"): Promise<RatesResponse>;
    /** Whether AutoCraft is healthy or stuck: capacity, flow of work, throughput, landing queues, other queues and service. */
    overview(): Promise<OverviewResponse>;
    /** The text a person typed for one or more items; the reply is what ran or what was understood, and the item's view. */
    request(body: RequestBody): Promise<RequestReply>;
  };
  /** CI on the default branch of every synced repo the viewer may see. */
  mainCi(): Promise<MainCi>;
  /** Anyone signed in reads; writes and the preview are for operators. Override notes come only to operators. */
  contributors: {
    list(filter: ContributorFilter): Promise<ContributorList>;
    previewRule(rule: WhitelistRule): Promise<RulePreview>;
    setRule(rule: WhitelistRule): Promise<WhitelistRule>;
    override(login: string, input: OverrideInput): Promise<Contributor>;
  };
  /** The Repos page's list and the count of open questions addressed to the reader. */
  maintain: {
    /** Repos: every tracked repo the reader may see with its counts, switch and paused steps. */
    repos(): Promise<MaintainRepo[]>;
    /** Open questions addressed to the reader. */
    asked(): Promise<{ count: number; questions: number; notes: number }>;
  };
  repoSwitch: {
    get(repo: RepoName): Promise<RepoSwitch>;
    set(repo: RepoName, on: boolean): Promise<RepoSwitch>;
  };
  /** Operator only: every org repo and whether it is tracked. */
  repoAdmin: {
    list(): Promise<TrackedRepo[]>;
    track(name: RepoName): Promise<TrackedRepo[]>;
    untrack(name: RepoName): Promise<TrackedRepo[]>;
    setOptionalCheck(name: RepoName, check: string, on: boolean): Promise<TrackedRepo>;
    /** Approves Fix red main for the repo, or revokes it (TrackedRepo.mainFixing). */
    approveMainFixing(name: RepoName, approved: boolean): Promise<TrackedRepo>;
    /** Switches one build feature for this repo. */
    setBuildFeature(name: RepoName, feature: BuildFeatureName, on: boolean): Promise<TrackedRepo>;
  };
  /** Operator only: the model families each tier accepts, and the Jev switch. */
  inference: {
    get(): Promise<InferenceSettings>;
    put(body: { models?: Record<InferenceTier, string[]>; /** A tier to its lowest effort, or null for none. */ minEffort?: Partial<Record<InferenceTier, InferenceEffort | null>> }): Promise<InferenceSettings>;
    jev(): Promise<JevStatus>;
    setJev(enabled: boolean): Promise<JevStatus>;
  };
  /** The signed-in user's own MCP Connector tokens: maintainers and operators make them; anyone lists and revokes their own. */
  mcp: {
    tokens(): Promise<McpTokens>;
    /** `answer`: the token's agent may also send commands, and it lasts 7 days. */
    create(label: string, answer?: boolean): Promise<McpTokenCreated>;
    revoke(id: number): Promise<McpTokens>;
  };
  /** The signed-in user's Task Runners in the user-local inference mode, and the device logins they approve. */
  runners: {
    list(): Promise<RunnersReply>;
    /** A login waiting for approval under this user code, or null when none is (404). */
    pending(code: string): Promise<PendingRunnerLogin | null>;
    /**
     * `label`: the name the runner is listed under, when the user changed it; `scopes`: the ticks the user approved.
     * `otherMachine`: the user says they started the login on another machine; required when it came from another address
     * (409 otherwise).
     */
    approve(code: string, label: string | undefined, scopes: LoginScopes, otherMachine?: boolean): Promise<unknown>;
    deny(code: string): Promise<unknown>;
    revoke(id: number): Promise<unknown>;
    /** Sets one of the user's runners' agent access and answering. */
    setScopes(id: number, scopes: LoginScopes): Promise<unknown>;
    /** Renames one of the user's runners (operators: anyone's); 1 to 64 characters. */
    rename(id: number, label: string): Promise<unknown>;
    /** Sets one of the user's runners' Max calls at once (1 to 64). */
    setMaxCalls(id: number, maxCalls: number): Promise<unknown>;
  };
  /** Operator only. */
  access: {
    overview(): Promise<AccessOverview>;
    add(input: { login: string; role: Role; note?: string }): Promise<AccessOverview>;
    remove(login: string): Promise<AccessOverview>;
    setRole(login: string, role: Role): Promise<AccessOverview>;
    revokeSession(id: number): Promise<AccessOverview>;
    revokeToken(id: number): Promise<AccessOverview>;
    /** Sets an operator's limits for one login's agents; null clears one (the instance setting applies), a field left out stays. */
    setLimits(login: string, limits: { workspaces?: number | null; builds?: number | null }): Promise<AccessOverview>;
    audit(filter: AuditFilter): Promise<AuditPage>;
  };
  /** Operator only. */
  githubApp: {
    status(): Promise<GithubAppStatus>;
    /** The link's URL is in this answer only; it is a path when the server has no base URL. */
    createLink(org: string): Promise<{ link: GithubSetupLink; url: string }>;
    revokeLink(id: string): Promise<{ links: GithubSetupLink[] }>;
    /** Clears the app's keys; `settingsUrl` is where to delete the app on GitHub. */
    remove(): Promise<{ settingsUrl: string }>;
    /** Sets the instance-wide GitHub identity. `app` is refused (with the uncovered repos in the message) unless the app is registered and covers every tracked repo. Every session ends; `signIn` is where to go next. */
    setIdentity(identity: "box" | "app"): Promise<{ identity: "box" | "app"; signIn: string }>;
    /** Puts an account on the allowed owners list; the first one also lists the accounts that must stay allowed. */
    allowOwner(login: string): Promise<{ ok: true }>;
    /** Takes an account off the list; refused, with the reason, for an account that owns a tracked or filing-only repo or the app. */
    removeOwner(login: string): Promise<{ ok: true }>;
    /** Clears the warning about installations removed from accounts that are not allowed owners. */
    ackForeignInstalls(): Promise<{ ok: true }>;
  };
  /** Optional Discord mention counting. Operators change it; everyone signed in may read it. */
  discord: {
    setup(): Promise<DiscordSetup>;
    setChannel(channelId: string, watched: boolean): Promise<DiscordSetup>;
    setChannelReview(channelId: string, review: boolean): Promise<DiscordSetup>;
    /** Allows or stops `/autocraft runner` (connecting restricted Task Runners) in a channel. */
    setChannelRunner(channelId: string, runner: boolean): Promise<DiscordSetup>;
    /** Sets the roles of a server that allow connecting a restricted Task Runner (none: nobody can). */
    setRunnerRoles(guildId: string, roleIds: string[]): Promise<DiscordSetup>;
    setChannelRepo(channelId: string, repo: string | null): Promise<DiscordSetup>;
    setContact(contact: string): Promise<DiscordSetup>;
    setReact(on: boolean): Promise<DiscordSetup>;
    setReactEmoji(emoji: string): Promise<DiscordSetup>;
    /** Sets the contributor role panel's channel and role, or turns it off (null). */
    setRolePanel(panel: { channelId: string; roleId: string } | null): Promise<DiscordSetup>;
    removeLink(id: string): Promise<DiscordSetup>;
    /** `added` says whether the repo is link-only, and why. */
    addFilingRepo(repo: string): Promise<DiscordFilingAdded>;
    removeFilingRepo(repo: string): Promise<DiscordSetup>;
    setOffer(repo: string, on: boolean): Promise<DiscordSetup>;
    account(): Promise<DiscordAccount>;
    unlinkOwn(): Promise<DiscordAccount>;
    linkCode(): Promise<DiscordLinkCode>;
  };
  /** Release downloads, issues, PRs and stars over a range; `app` is a repo name or "all". */
  downloads(range: DownloadsRange, app: string): Promise<DownloadsReport>;
  /** The name to type to address the app in a GitHub comment; null when no app is registered. */
  mention(): Promise<{ mention: string | null }>;
  /** Steps, jobs, the on/off switch and the stage limits: everyone reads; cancel, switch and limits are for operators. */
  pipeline: {
    overview(): Promise<PipelineOverview>;
    jobs(filter: JobFilter): Promise<JobList>;
    job(id: number): Promise<JobDetail>;
    cancel(id: number): Promise<Job>;
    state(): Promise<PipelineState>;
    setEnabled(enabled: boolean): Promise<PipelineState>;
    setLimit(step: string, limit: { perDay: number | null }): Promise<StageLimit>;
    /** Counts the stage's items today from zero again; `all` resets every stage. */
    resetLimit(step: string): Promise<PipelineState>;
    /** Clears a stage the circuit breaker paused. */
    resumeTrip(stage: string): Promise<PipelineState>;
    /** Operator only: outside authors with held items. */
    heldAuthors(): Promise<HeldAuthor[]>;
    /** Operator only: lets every item now held for the author through. */
    releaseAuthor(author: string): Promise<{ released: number }>;
    setOutsideLimits(input: Partial<Pick<OutsideState, "prsPerDay" | "issuesPerDay" | "surgePerHour">>): Promise<Pick<OutsideState, "prsPerDay" | "issuesPerDay" | "surgePerHour">>;
    /** Operator only: clears the warning about jobs of a step the runner stopped for running past their limit, or that ended at the crash limit. */
    ackDeadline(step: string): Promise<{ ok: true }>;
  };

  /** Agent runs (one model call each). */
  agents: {
    /** One full transcript of a run; operators and maintainers only. */
    transcript(runId: number, id: number): Promise<TranscriptView>;
    /** A run's newest stored transcript, or its live events after batch `after` while none is stored; operators and maintainers only. */
    runTranscript(runId: number, after?: number): Promise<RunTranscriptView>;
  };
  /** Operator only: where model-call transcripts are stored. `test` without input checks the active store. */
  transcriptStore: {
    status(): Promise<TranscriptStoreStatus>;
    save(input: TranscriptStoreInput): Promise<TranscriptStoreStatus>;
    clear(): Promise<TranscriptStoreStatus>;
    test(input?: TranscriptStoreInput): Promise<{ ok: boolean; detail: string }>;
  };
  /** Build environments (workers that run untrusted code) and their tasks. Everyone reads; operators write. A worker key is returned once. */
  envs: {
    list(): Promise<BuildEnv[]>;
    create(input: EnvCreate): Promise<{ env: BuildEnv; key: string }>;
    update(id: string, input: EnvInput): Promise<BuildEnv>;
    rotateKey(id: string): Promise<{ key: string }>;
    /** Warm versions per node, placement, warm state per repo and the crate mirror's allowlist. Everyone reads. */
    caches(): Promise<CacheReport>;
  };
  /** The build feature switches. Anyone who sees internals reads; operators write. */
  buildFeatures: {
    list(): Promise<BuildFeatures>;
    set(input: BuildFeatureInput): Promise<BuildFeatures>;
  };
  tasks: {
    list(filter: TaskFilter): Promise<TaskPage>;
    get(id: number): Promise<BuildTaskDetail>;
    cancel(id: number): Promise<BuildTask>;
  };
  /** Workspace pods, their sessions and call logs. Operators and maintainers of the repo read calls and screenshots. */
  workspaces: {
    list(f: { state: "live" | "all"; cursor?: string }): Promise<WorkspacePage>;
    get(id: number): Promise<WorkspaceDetail>;
    /** The newest calls (oldest first), the page `before` a call id, or the calls after `after` plus the `running` ones again. */
    calls(id: number, q?: { before?: string; after?: number; running?: number[] }): Promise<WorkspaceCalls>;
    /** One settled call's output. */
    output(id: number, call: number): Promise<WorkspaceCallOutput>;
    /** Where the first image of a call is served. */
    imageUrl(id: number, call: number): string;
    /** The agent build share: who has agent workspaces and builds, the slots in use and the line. Operators and maintainers only. */
    agentBuilds(): Promise<AgentBuildQueue>;
  };
  /** Every registered model prompt, with the server's commit. */
  prompts(): Promise<PromptsReport>;
  /** One base prompt's revisions. Reading is for everyone; writes are for operators and maintainers who write a tracked repo. A save on a revision other than `baseRev`'s fails with status 409; a refused text replies ok false with its problems and stores nothing. */
  prompt: {
    get(id: string): Promise<PromptInfo>;
    /** Newest first. */
    history(id: string): Promise<PromptHistory>;
    /** The line diff between two revisions; "release" is the running release's default, "active" the text that runs. */
    diff(id: string, from: number | "release" | "active", to: number | "release" | "active"): Promise<PromptDiffReply>;
    check(id: string, body: PromptSaveBody): Promise<PromptCheckReply>;
    save(id: string, body: PromptSaveBody): Promise<PromptSaveReply>;
    rollback(id: string, body: { rev: number; note: string }): Promise<PromptSaveReply>;
    useRelease(id: string, body: { note: string }): Promise<PromptSaveReply>;
  };
  /** Each repository's guidance. Writes are for whoever runs the repo (operator, or maintainer with write on it). */
  guidance: {
    /** The visible repos that have guidance, and the prompts that receive it. */
    list(): Promise<PromptGuidanceList>;
    get(repo: RepoName): Promise<RepoGuidance>;
    check(repo: RepoName, body: PromptSaveBody): Promise<PromptCheckReply>;
    save(repo: RepoName, body: PromptSaveBody): Promise<PromptSaveReply>;
    rollback(repo: RepoName, body: { rev: number; note: string }): Promise<PromptSaveReply>;
  };
  signOut(): Promise<void>;
  /** Called after any write so open views can refetch. Returns an unsubscribe function. */
  subscribe(fn: () => void): () => void;
  /** Search by meaning: the query's embedding against every item's. */
  semanticSearch(q: string): Promise<SimilarHit[]>;
}

export const ApiContext = createContext<Api | null>(null);

export function useApi(): Api {
  const api = useContext(ApiContext);
  if (!api) throw new Error("ApiContext missing");
  return api;
}

export interface Query<T> {
  data?: T;
  error?: Error;
  loading: boolean;
  refetch: () => void;
}

/**
 * A server view in the shared cache. `key` identifies the view (it must contain every input of `fn`);
 * the topics it reads come from api/topics.ts, and the server's change events refetch it. The
 * previous data stays while a refetch is in flight so lists don't flash. `pollMs` is for views that
 * change without a database write (a log file being written); it runs only while the tab is visible.
 */
export function useQuery<T>(key: string, fn: (api: Api) => Promise<T>, opts: { pollMs?: number | false | ((data: T | undefined) => number | false); enabled?: boolean; project?: string | null; gcTime?: number; staleTime?: number } = {}): Query<T> {
  const api = useApi();
  // The project (the page's unless `project` is given) is part of the key: the same view of another project is another entry.
  const page = usePageProject();
  const project = opts.project === undefined ? page : opts.project;
  const q = useTanstackQuery<T, Error>({
    queryKey: [key, project],
    queryFn: () => withProject(project, () => fn(api)),
    meta: { topics: topicsFor(key) },
    placeholderData: keepPreviousData,
    enabled: opts.enabled ?? true,
    ...(opts.gcTime !== undefined ? { gcTime: opts.gcTime } : {}),
    // A topic change still refetches it (live.tsx invalidates), whatever its staleTime.
    ...(opts.staleTime !== undefined ? { staleTime: opts.staleTime } : {}),
    refetchInterval: typeof opts.pollMs === "function" ? (query) => (opts.pollMs as (d: T | undefined) => number | false)(query.state.data) : opts.pollMs || false,
  });
  const { refetch } = q;
  const again = useCallback(() => void refetch(), [refetch]);
  // A pushed refetch replaces the data in place; only a first load or a new key (data shown is the old key's) counts as loading.
  return { data: q.data, error: q.error ?? undefined, loading: q.isPending || q.isPlaceholderData, refetch: again };
}

/** A key's topics with `more` added; a key that follows every change keeps doing so. */
const withTopics = (base: Topic[] | null, more: Topic[] | undefined): Topic[] | null => (base && more?.length ? [...base, ...more] : base);

export interface PagedQuery<P> {
  /** Every loaded page, first to last; undefined until the first one arrives. */
  pages?: P[];
  error?: Error;
  /** True while the first page loads, or while a new key's pages load over the old key's; pushed refetches don't count. */
  loading: boolean;
  hasMore: boolean;
  loadingMore: boolean;
  loadMore: () => void;
  refetch: () => void;
}

/**
 * A cursor-paged list in the shared cache. A change event refetches every loaded page in order, so
 * "Show more" keeps its place. `next` gives the cursor of the page after `page`, or null on the last one.
 */
export function usePagedQuery<P>(key: string, fn: (api: Api, cursor: string | undefined) => Promise<P>, next: (page: P) => string | null | undefined, opts: { keepPageMs?: number; /** Topics followed besides the key's, for as long as they are passed. */ moreTopics?: Topic[] } = {}): PagedQuery<P> {
  const api = useApi();
  // With `keepPageMs`, a change event refetches the first page only; a later page is read again when its cursor changed or its copy is older than that.
  const kept = useRef(new Map<string, { page: P; at: number }>());
  const project = usePageProject();
  const q = useInfiniteQuery<P, Error, { pages: P[] }, (string | null)[], string | undefined>({
    queryKey: [key, project],
    queryFn: async ({ pageParam }) => {
      const keep = opts.keepPageMs;
      const read = () => withProject(project, () => fn(api, pageParam));
      if (!keep || pageParam === undefined) return read();
      const at = `${project ?? ""} ${pageParam}`;
      const hit = kept.current.get(at);
      if (hit && Date.now() - hit.at < keep) return hit.page;
      const page = await read();
      for (const [k, v] of kept.current) if (Date.now() - v.at >= keep) kept.current.delete(k);
      kept.current.set(at, { page, at: Date.now() });
      return page;
    },
    initialPageParam: undefined,
    getNextPageParam: (last) => next(last) ?? undefined,
    // The observer hands its latest options to the query on every render, so a change of `moreTopics` applies at once.
    meta: { topics: withTopics(topicsFor(key), opts.moreTopics) },
    placeholderData: keepPreviousData,
  });
  const { refetch, fetchNextPage } = q;
  return {
    pages: q.data?.pages,
    error: q.error ?? undefined,
    loading: q.isPending || q.isPlaceholderData,
    hasMore: !!q.hasNextPage,
    loadingMore: q.isFetchingNextPage,
    loadMore: useCallback(() => void fetchNextPage(), [fetchNextPage]),
    refetch: useCallback(() => void refetch(), [refetch]),
  };
}
