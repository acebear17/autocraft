// Facts (design 2.1, 2.7): everything next() reads, loaded from the mirror, checks, merges, own_pushes, tasks and
// questions. Reads only kept tables and the core's own, through the data modules: one wave of reads per kind of fact for
// many items. The pure parts (accepted heads, the CI summary, review cover, pauses, pods) are exported; runner routes are
// in src/runner/core-route.ts. T1.4.
import { currentPlan } from "../task/plan.ts";
import { MERGE_LIMIT_DEFAULTS } from "../merge/day-limit.ts";
import { isDeepStrictEqual } from "node:util";
import type { Db } from "../db/index.ts";
import {
  AUTO_RULE, askedByPerson, automatic, changedSinceApproval, startedByPerson, BUILD_CHECK_NAME, ciSettleBoundMs, forkApprovalKey, fruitlessRestart, isStuckRestartKey, itemId, noCheckReported, refs, runsAs, type AfterUpdate, type BuildCheck, type MergeStarted, type CiFacts, type CiState, type EventLine, type FailingTest, type Facts, type IssueFacts, type ItemKey, type ItemRow,
  type Ignored, type Landing, type LinkFacts, type OffDefaultPin, type WaitLink, type LiveTasks, type MergeFacts, type Pause, type PodFacts, type PrFacts, type RepinFacts, type ReviewFacts, type RunnerFacts, type CloseRefused, type PacedEffect, type Question, type UnbuildableBase, type Wait,
} from "./contract.ts";
import { DIFF_UNREAD_MAX, HARNESS_KINDS, HEALTH_LAYERS, INFRA_BACKOFF_MS, isIssueReview, TASK_KINDS, type HealthLayer, type Task, type TaskKind, type TaskSpec } from "../task/contract.ts";
import { isSourceSizeRefusal } from "../build/source-limit.ts";
import { parsePackagesMissing } from "../build/pods.ts";
import { REVIEW_READ_RETRY_MS } from "../stages/registry.ts";
import type { EffectRow } from "../effects/contract.ts";
import { retired } from "../data/effects/index.ts";
import { pacedResultOf } from "../effects/paced.ts";
import { addFactsRows, type ColumnRead, ciTimesMsOf, effectsOf, effectsOfMany, emptyFactsRows, emptyRound, factsColumns, FACTS_CHUNK, loadFactsRound, loadFactsRows, roundAsks, type FactsRows, type RoundAsks, type RoundRows, medianMs, p95Ms, eventApplied, eventLines, latestInstructions, loadItemRows, openQuestion, openQuestionsOf, questionsOf, workspaceSlotWaiters } from "../data/item/index.ts";
import { liveTasksMany, loadEnvsAndSlotUse, loadSlotUse, slotUseOf, tasksOf, tasksOfMany, triesOfMany, triesRowsMany, type TriesRows } from "../data/task/index.ts";
import { loadAuthorCommentStats, loadChecks, loadCommits, loadFiles, loadGates, loadItemReads, loadItems, loadLatestMainHeads, loadMainCi, loadPrMirror, loadRepos } from "../data/mirror/index.ts";
import type { FileRow, ItemOf, MainHeadSummary } from "../data/mirror/types.ts";
import { classifyRun, loadSettled } from "../data/triage/index.ts";
import type { Settled } from "../data/triage/types.ts";
import { isTypeLabel, sameLabel } from "../core/item-rules.ts";
import { loadMadePushes, OUTSIDE_SURGE_KEY, readConfig, REPO_SETTINGS, settingKey, SETTINGS, type Config, type LimitRow } from "../data/control/index.ts";
import { mergeBreakerKey } from "./merge-breaker.ts";
import { ejectionReleased, loadFlakes, loadBatches, loadBatchMembership, loadEjectionsAt, loadMainFailures, loadReleasedHeads, loadRequiredCheckNames, loadRunApprovals, notWaitingKey, RUNS_DENIED, runsSig, type CheckFailures, type MainFailures, type RunApproval } from "../data/merge/index.ts";
import type { CarPlace } from "../merge/train/events.ts";
import { loadPermissions, ownLoginsOf, permKey } from "../data/access/index.ts";
import { BUILD_CHECK_STEP, ciRunKey, liveBoundCalls, loadCiRunsAt, type CiRunRow, loadEnvs, loadTasks, loadStepTasks, reviewWorkspaceJob, type EnvRecord, type TaskRecord, type WorkspaceRow } from "../data/build/index.ts";
import { readBuildTest, readKnownBuild, type BuildTestRead, type KnownBuildRead } from "../task/build-check.ts";
import { buildManifestOf, repoToolchain } from "../build/toolchain-choice.ts";
import type { MadePush } from "../data/control/types.ts";
import { envSettings, sessionEnvProblem, toolchainImagesOf, workspaceSlotsOf } from "../build/envs.ts";
import { idleReady, jobKeepsWorkspace, resumePending } from "../build/workspace-idle.ts";
import { itemSessionOf, RESUME_TRIES } from "../build/workspaces.ts";
import { loadJobs } from "../data/jobs/index.ts";
import type { JobRow } from "../data/jobs/types.ts";
import { promisedSlots, sessionEnvs, unplacedRuns } from "../build/slot-promises.ts";
import { isOutsideAuthor, loadInsiders } from "../data/intake/index.ts";
import { optionalChecksFrom, optionalChecksOf } from "../optional-checks.ts";
import { optionalMatcher } from "../core/optional-checks.ts";
import { CI_CHECK_NAME, CI_RERUN_ID } from "../autoci/report.ts";
import { GATE_CHECK } from "../task/ci-logs.ts";
import { recalledRequired } from "../merge/required-checks.ts";
import { reposWithNoCi } from "../merge/no-ci.ts";
import { mainMark } from "../merge/ci-state.ts";
import { flakeConfig, knownFlakesIn, namedFailure, testsOf } from "../merge/flakes.ts";
import { exec, fixupDir, Git } from "../github/git.ts";
import { isAncestor } from "../deps/history.ts";
import { SHARED_NAME } from "../sandbox/command.ts";
import { readTested, type TestedRead } from "../task/kinds/ci-fix.ts";
import { sensitiveReader, type SensitiveRead } from "../core/sensitive-read.ts";
import { mergeCallLive, mergeCallLiveOf } from "../merge/adapter.ts";
import { heldBy, instructionsOf, instructs, readReviewIds, REVIEW_READ_FAILURES, standingReviews, takeoverClock, type WriterReview } from "../merge/changes-requested.ts";
import { takeoverAtOf, takeoverRan } from "../task/takeover-text.ts";
import { roundOwnDiffs, type OwnDiffReader } from "../task/review/own-diffs.ts";
import { headReadKey, knownHeadRead, MainView, noNewFailures, readHead, type HeadRead, type StoredReads } from "../mainci/no-new.ts";
import { infraOnly, unrelatedTests } from "../task/ci-triage.ts";
import type { Reading } from "../task/ci-logs.ts";
import { mainNowOf, redMainHead, redMainIntentKey, redMainState, type MainNow, type RedMainState } from "./red-main.ts";
import { AUTOREPIN_TRIGGER, implementedCloseKey } from "./next.ts";
import type { RepinTarget } from "../task/kinds/repin-manifest.ts";
import { repinPin, type RepinPin } from "../task/kinds/autorepin.ts";
import { findCycle, linkIgnored, loadLinks, loadPrDeps, loadRepoDeps, loadWaitGraph, type ItemLink, type WaitEdge } from "../data/deps/index.ts";
import { depsReadState, pinsInherited, readsDeps, slugsOf, touchesManifests } from "../deps/policy.ts";
import { changedFrom, pinCheck, pinCommit } from "../deps/on-default.ts";
import type { DepPin } from "../deps/reader.ts";
import { layerHealthy } from "../effects/infra.ts";
import { coreHealthOf } from "../runner/core-health.ts";
import { loadPassFaults } from "../runner/core-pass-faults.ts";
import { cachedAhead, loadRouteView, ownRunner, runnerRoute, viewFor, type AheadView, type RouteView } from "../runner/core-route.ts";
import { loadQuiet } from "../data/security/index.ts";
import { ownerOf } from "../owners.ts";
import { isFork } from "../github/pushable.ts";
import { rateLimited } from "../github/unsent.ts";
import { GITHUB_IDENTITY_KEY, identityOf, plainLogin } from "../github/identity.ts";
import { reposKey, sharedRead } from "./pass-reads.ts";
import { keptRead, loadFactsContext, POOL_STATES, type SlotUseRows } from "./facts-context.ts";
import { landingFrom, loadLanding, type LandingRefusal, type Resolution } from "../data/landing/index.ts";
import type { StoredCheck } from "../github/pr-checks.ts";

// ---- seams ------------------------------------------------------------------------------------------------------------------

/**
 * What the loader reads outside the database: git, GitHub and the layers' health checks. Absent ones are the real ones; the
 * simulator and tests pass fakes.
 */
export type FactsDeps = {
  /** A layer's health check; `harness` reads AutoCraft's own faults from the database (src/runner/core-health.ts), in every process. */
  layerHealthy: (layer: HealthLayer, db: Db) => Promise<boolean>;
  /** The PR's own diffs at two heads, for the workflow files of commits a person has not seen. */
  ownDiffs: OwnDiffReader;
  /** Reads a PR head's failed check logs (the no-new-failures rule turns failing checks into tests with it). */
  readHead: HeadRead;
  /** Which default-branch commits the tree CI tested at a PR head holds (git and GitHub; `fromDefault`). */
  tested: TestedHolds;
  /** Which of some commits a PR head holds (git; `reviewStartsUnder`). */
  startsUnder: StartsUnder;
  /**
   * Readings of autorepin pins GitHub gave outside the reducer's transaction (`readPins`), by upstream id: why it still waits,
   * or null once it can run. An autorepin with none keeps the reading its wait holds.
   */
  pins: ReadonlyMap<string, string | null>;
  /** The sensitive-content reasons of a PR head from GitHub (`prefetchSensitive` calls it, outside any transaction). */
  sensitive: SensitiveRead;
  /** Whether a PR head in a repo with no CI has the build AutoCraft runs, from GitHub (outside any transaction). */
  knownBuild: KnownBuildRead;
  /** A live read of a PR's writer reviews, stored for the planner (src/merge/changes-requested.ts readReviewIds); handed to `readLater`. */
  reviewIds: (db: Db, repo: string, number: number) => Promise<void>;
  /** The PR head logs the reducer read before this step's transaction (`prefetchReads`), by `headReadKey`. */
  headRead?: ReadonlyMap<string, Reading>;
  /**
   * The routing view, environments and workspace pool the step's load before its transaction read (`preloadFacts`), used in
   * place of reading them again; `view`: a routing view the caller read just now, used where no kept AheadView within
   * AHEAD_KEEP_MS (src/runner/core-route.ts cachedAhead) takes precedence (`ahead` unset).
   */
  kept?: Partial<KeptReads> & { view?: RouteView };
  /**
   * Set by the reducer: inside a transaction the loader reads no GitHub or git (a head's failed logs, the diffs of unseen
   * commits) it does not hold already. It answers as for a read not yet made and hands the read here, by key, to run after
   * the commit; the item is then reduced again. Unset, the loader reads in place.
   */
  readLater?: (key: string, read: () => Promise<unknown>) => void;
  /**
   * Reads the per-item rows in one statement per 500 items (src/data/item/facts-query.ts) in place of a statement per loader.
   * Off unless AUTOCRAFT_FACTS_ONE_QUERY is 1.
   */
  oneQuery?: boolean;
  /**
   * With `oneQuery`: columns the caller reads in the load's statement (`carry`, given back as Gathered.withRead), and the kept
   * reads the statement reads afresh (`fresh`) whatever is kept, given back too. A task job's claim reads its candidate, the
   * routing view and the environments with its item's facts this way.
   */
  with?: WithRead;
};

/** FactsDeps.with. */
export type WithRead = { carry: Readonly<Record<string, ColumnRead>>; fresh: readonly ("route" | "envs")[] };

/** What a WithRead read: each carried column's value as the statement gave it, and the fresh routing view and environments (null when not asked for). */
export type WithRows = { rows: Record<string, unknown>; route: RouteView | null; envs: EnvRecord[] | null };

let realSensitive: SensitiveRead | null = null;
let realTested: TestedHolds | null = null;
let installed: Partial<FactsDeps> = {};
const realLayerHealthy = (layer: HealthLayer, db: Db): Promise<boolean> => layerHealthy(layer, db);
const realDeps = (): FactsDeps => ({ layerHealthy: realLayerHealthy, ownDiffs: roundOwnDiffs, readHead, tested: (realTested ??= gitTested()), startsUnder: gitStartsUnder(), pins: new Map(), sensitive: (realSensitive ??= sensitiveReader()), knownBuild: readKnownBuild, reviewIds: readReviewIds, oneQuery: process.env.AUTOCRAFT_FACTS_ONE_QUERY === "1", ...installed });

/** Whether a layer's health check passes now, as the facts read it (FactsDeps.layerHealthy): the wait check reads it too. */
export const layerHealthyNow = (layer: HealthLayer, db: Db): Promise<boolean> => (installed.layerHealthy ?? realLayerHealthy)(layer, db);

/**
 * Replaces seams for every load in this process, also those the reducer makes for an emitted event (which passes no deps):
 * the simulator's git-free reads. `{}` restores the real ones.
 */
export function installFactsDeps(d: Partial<FactsDeps>): void {
  installed = d;
}

/** The most answers each of the loader's in-memory caches keeps; the oldest goes first. */
const CACHE_MAX = 5_000;

/** Whether the workflow files changed between two heads, by `<repo>#<n>@<from>@<to>`: both are commits, so the answer holds. */
const workflowCache = new Map<string, boolean>();

/**
 * Sensitive-content reasons by `<repo>#<n>@<head>`: a head's diff does not change, so its reasons hold. GitHub is never read
 * inside a transaction: `prefetchSensitive` fills this before the reducer's, and the loader reads only this.
 */
const sensitiveCache = new Map<string, string[]>();
const SENSITIVE_CACHE_MAX = 5_000;
const sensitiveKey = (item: ItemKey, head: string): string => `${keyOf(item)}@${head}`;
/**
 * The sensitive-content check's failed reads of a head's diff (neither GitHub nor git gave it), by the same key: how many, the
 * last reason and when it is read again (INFRA_BACKOFF_MS). In memory, as the reasons are: a restart reads the head again. A read
 * GitHub's rate limit refused is not counted.
 */
const diffUnread = new Map<string, { failures: number; error: string; at: string; retryAt: string }>();
/** A failed read counts until the item's tries are reset after it (an answer, new permissions): then the head is read afresh. */
const unreadOf = (key: string, triesSince: string | null) => {
  const failed = diffUnread.get(key);
  return failed && !(triesSince !== null && triesSince > failed.at) ? failed : undefined;
};

/**
 * Whether a head has the build AutoCraft runs, by `<repo>@<head>`: a commit's tree does not change, so the answer holds. GitHub is
 * never read inside a transaction: `prefetchReads` fills this before the reducer's, and a step that still misses it hands the read
 * to `readLater`.
 */
const knownBuildCache = new Map<string, boolean>();

/**
 * When each PR's reviews were last read live for their missing ids (`<repo>#<n>` → ms): at most one read per PR every
 * REVIEW_READ_RETRY_MS, however many steps its item takes meanwhile. In memory: a restart reads again.
 */
const reviewIdReads = new Map<string, number>();
const reviewIdsDue = (key: string): boolean => {
  const last = reviewIdReads.get(key);
  return last === undefined || Date.now() - last >= REVIEW_READ_RETRY_MS;
};
function reviewIdsRead(key: string): void {
  if (reviewIdReads.size >= CACHE_MAX) { const oldest = reviewIdReads.keys().next().value; if (oldest !== undefined) reviewIdReads.delete(oldest); }
  reviewIdReads.delete(key);
  reviewIdReads.set(key, Date.now());
}
const KNOWN_BUILD_CACHE_MAX = 5_000;

async function readKnownBuildInto(read: KnownBuildRead, repo: string, head: string, manifest: string): Promise<boolean | null> {
  const key = `${repo}@${head}:${manifest}`;
  const hit = knownBuildCache.get(key);
  if (hit !== undefined) return hit;
  const r = await read(repo, head, manifest).catch(() => null);
  if (r === null) return null;
  if (knownBuildCache.size >= KNOWN_BUILD_CACHE_MAX) { const oldest = knownBuildCache.keys().next().value; if (oldest !== undefined) knownBuildCache.delete(oldest); }
  knownBuildCache.set(key, r);
  return r;
}

/** A goal-merge PR whose only approval is the automatic rule's: the merge rule's content limits hold at every head. */
const ruleApprovedMerge = (row: ItemRow): boolean => row.kind === "pr" && row.goal === "merge" && row.approved?.login === AUTO_RULE;

/**
 * Reads the sensitive-content reasons of a PR's head into the loader's cache, before the reducer's transaction: for a
 * rule-approved merge, or `ruleMayApprove` when the step itself is the rule taking the PR up. A failed read leaves the head
 * unread, and the next step reads again.
 */
export async function prefetchSensitive(db: Db, item: ItemKey, o: { ruleMayApprove?: boolean; deps?: Partial<FactsDeps>; now?: string; pre?: Preload | null; share?: PrefetchShare } = {}): Promise<void> {
  // The item's row and PR head from the step's load before its transaction, when it found the item tracked; else read here.
  const g = o.pre?.g;
  const [rows, prs] = g ? [g.rows, g.prs] : o.share ? await prefetchRows(db, item, o.share) : await db.together(() => Promise.all([loadItemRows(db, [item]), loadPrMirror(db, [item])]));
  const row = rows.get(keyOf(item));
  if (row ? !(ruleApprovedMerge(row) || (o.ruleMayApprove && row.kind === "pr")) : !o.ruleMayApprove) return;
  const pr = prs.get(keyOf(item))?.item;
  const head = pr?.head_oid;
  const key = head ? sensitiveKey(item, head) : null;
  if (!head || !key || pr.state !== "OPEN" || sensitiveCache.has(key)) return;
  const now = o.now ?? new Date().toISOString();
  const failed = unreadOf(key, row?.triesSince ?? null);
  // A diff that failed is read again after its backoff, and no more once the item asks a person (an answer resets the count).
  if (failed && (failed.failures >= DIFF_UNREAD_MAX || now < failed.retryAt)) return;
  const reasons = await ({ ...realDeps(), ...o.deps }.sensitive)(item.repo, item.number, head).catch(() => null);
  if (!reasons) return;
  if (!Array.isArray(reasons)) {
    // GitHub's rate limit refused the read: GitHub did not answer, as with `null`, so the head stays unread and nothing counts.
    if (rateLimited(reasons.diffError)) return;
    const failures = (failed?.failures ?? 0) + 1;
    const backoff = INFRA_BACKOFF_MS[Math.min(failures, INFRA_BACKOFF_MS.length) - 1]!;
    if (!failed && diffUnread.size >= SENSITIVE_CACHE_MAX) { const oldest = diffUnread.keys().next().value; if (oldest !== undefined) diffUnread.delete(oldest); }
    diffUnread.set(key, { failures, error: reasons.diffError, at: now, retryAt: new Date(Date.parse(now) + backoff).toISOString() });
    return;
  }
  diffUnread.delete(key);
  if (sensitiveCache.size >= SENSITIVE_CACHE_MAX) { const oldest = sensitiveCache.keys().next().value; if (oldest !== undefined) sensitiveCache.delete(oldest); }
  sensitiveCache.set(key, reasons);
}

/**
 * Whether a step on these facts would read a rule-approved head's sensitive content from GitHub first (prefetchSensitive): the
 * head is unread, or its failed read is due again. Pure; the sweep sends such an item to the full step, which makes that read for
 * an open PR (prefetchSensitive reads nothing for one that is not open, so such an item takes the full step and gets no read).
 */
export function sensitiveDue(facts: Facts, now: string): boolean {
  if (facts.kind !== "pr" || facts.sensitive === undefined) return false;
  const s = facts.sensitive;
  if (s === "unread") return true;
  return !Array.isArray(s) && s.failures < DIFF_UNREAD_MAX && now >= s.retryAt;
}

/** The sensitive-content check's state of a rule-approved head: its reasons, a diff it could not read, or unread. */
function sensitiveOf(item: ItemKey, head: string, triesSince: string | null): NonNullable<PrFacts["sensitive"]> {
  const key = sensitiveKey(item, head);
  const reasons = sensitiveCache.get(key);
  if (reasons) return reasons;
  const failed = unreadOf(key, triesSince);
  return failed ? { diff: failed.error, failures: failed.failures, retryAt: failed.retryAt } : "unread";
}

/**
 * The GitHub and git reads the loader makes for an open PR, before the reducer's transaction, so none runs under its locks:
 * the failed logs of a red head (the no-new-failures reading); while fork runs wait for approval at an accepted head,
 * whether commits a person has not seen change workflow files; and for a merge's red head whose failures an earlier
 * default-branch head holds, whether CI tested that head (`fromDefault`). Failures, diffs and containment land in the
 * loader's caches; every head reading is returned, by `headReadKey`, for the step's loader (`FactsDeps.headRead`).
 */
export async function prefetchReads(db: Db, item: ItemKey, o: { deps?: Partial<FactsDeps>; pre?: Preload | null; share?: PrefetchShare } = {}): Promise<Map<string, Reading>> {
  // The step's load before its transaction made these reads itself, outside any transaction (preloadFacts).
  if (o.pre) return o.pre.headRead;
  const out = new Map<string, Reading>();
  if (db.inTransaction()) return out;
  const deps: FactsDeps = { ...realDeps(), ...o.deps };
  const key = keyOf(item);
  const [rows, prs, approvals, repos] = await prefetchRows(db, item, o.share ?? {});
  const row = rows.get(key), pr = prs.get(key)?.item, head = pr?.head_oid;
  if (row?.kind !== "pr" || !pr || !head || pr.state !== "OPEN") return out;
  const readHead: HeadRead = async (d, repo, h) => {
    const r = await deps.readHead(d, repo, h);
    out.set(headReadKey(repo, h), r);
    return r;
  };
  const ci = await ciFacts(db, item, head, null, { readHead });
  // Whether a head in a repo with no CI has the build AutoCraft runs as its check (GitHub).
  if (row.goal === "merge" && ci.total === 0 && (await shared.noCi(db, [item.repo])).has(item.repo)) await readKnownBuildInto(deps.knownBuild, item.repo, head, buildManifestOf((await repoToolchain(db, item.repo)).toolchain));
  // What the tree CI tested holds (git, GitHub), for the update of a red head whose failures the default branch brought in.
  if (row.goal === "merge" && !row.redMain && ci.state === "red" && ci.noNewFailures === false) {
    const current = (await loadLatestMainHeads(db, [item.repo])).get(item.repo)?.head_sha ?? null;
    await fromDefault(db, loadCache(db), item, head, ci.failing, current, Date.now(), { readHead, tested: deps.tested });
  }
  if (forkRuns(approvals.get(headOf(item.repo, item.number, head)), head).awaiting) {
    const [made, tasks, reads] = await db.together(() => Promise.all([loadMadePushes(db, [item]), tasksOf(db, item, { limit: 500 }), loadItemReads(db, [item])]));
    const edges = ownEdges(made.get(key) ?? [], tasks);
    if (acceptedBy(edges, row.acceptedHead, head, reads.get(key) ?? null)) {
      await workflowsSinceSeen(deps.ownDiffs, { row, head, baseRef: pr.base_ref ?? repos.get(item.repo)?.default_branch ?? "", edges, tasks });
    }
  }
  return out;
}

/**
 * What the two prefetches of one step share (prefetchSensitive, prefetchReads): the item's row, PR mirror row, run approvals and
 * repo row, read in one wave by the first of them that needs them.
 */
export type PrefetchShare = { read?: ReturnType<typeof readPrefetchRows> };

function readPrefetchRows(db: Db, item: ItemKey) {
  return db.together(() => Promise.all([loadItemRows(db, [item]), loadPrMirror(db, [item]), loadRunApprovals(db, [item]), shared.repoRows(db, [item.repo])]));
}

/** The rows the prefetches read of `item`, once per `share`; a failed read is read again by the next. */
function prefetchRows(db: Db, item: ItemKey, share: PrefetchShare): ReturnType<typeof readPrefetchRows> {
  if (!share.read) {
    const read = readPrefetchRows(db, item);
    share.read = read;
    void read.catch(() => { if (share.read === read) delete share.read; });
  }
  return share.read;
}

/** The reads of a facts load that no item's lock covers, which a step's load before its transaction hands to the loads inside it. */
export type KeptReads = { ahead: AheadView; envs: EnvRecord[]; pool: Awaited<ReturnType<typeof workspacePool>> };

/** A step's facts load before its transaction (`preloadFacts`). */
export type Preload = {
  /** What the load read; null when the item has no row or its repo is not tracked. */
  g: Gathered | null;
  /** The routing view, environments and pool it read, for the step's loads in its transaction (FactsDeps.kept). */
  kept: Partial<KeptReads> | null;
  /** The head readings it made, by `headReadKey` (FactsDeps.headRead). */
  headRead: Map<string, Reading>;
};

/**
 * With the facts statement (FactsDeps.oneQuery), one item's facts loaded before the reducer's transaction, in place of the
 * prefetches' own reads: it reads outside any transaction, so its conditional reads read GitHub and git in place (a red head's
 * failed logs, unseen workflow diffs, a no-CI head's build, what CI tested at a head) into the loader's caches, and it keeps the
 * head readings for the step's loader. Null without the facts statement, and inside a transaction.
 */
export async function preloadFacts(db: Db, item: ItemKey, now: string, o: PreloadOptions = {}): Promise<Preload | null> {
  return (await preloadFactsMany(db, [item], now, o))?.pre ?? null;
}

/**
 * `readLater`: takes the reads the load leaves for after the step (FactsDeps.readLater); the caller runs them. `page`: load also
 * without the facts statement, with a statement per loader (a page of events, src/item/reduce.ts reduceBatch: one load for all
 * its items costs less than a load per item either way).
 */
type PreloadOptions = { pins?: ReadonlyMap<string, string | null>; deps?: Partial<Omit<FactsDeps, "readLater">>; readLater?: FactsDeps["readLater"]; page?: boolean };

/**
 * preloadFacts for many items at once (the task routing's facts, a page of events): their facts, and the load as the Preload of a
 * step of any of them. Null without the facts statement unless `page`, and inside a transaction.
 */
export async function preloadFactsMany(db: Db, items: ItemKey[], now: string, o: PreloadOptions = {}): Promise<{ facts: Map<string, Facts>; pre: Preload } | null> {
  const deps: FactsDeps = { ...realDeps(), ...o.deps, ...(o.pins?.size ? { pins: o.pins } : {}), ...(o.readLater ? { readLater: o.readLater } : {}) };
  if (!items.length || !(deps.oneQuery || o.page) || db.inTransaction()) return null;
  const headRead = new Map<string, Reading>();
  const readHead: HeadRead = async (d, repo, h) => {
    const r = await deps.readHead(d, repo, h);
    headRead.set(headReadKey(repo, h), r);
    return r;
  };
  // Not through the shadow check: its read snapshot holds no GitHub read, which stores what it read. The step's own loads, which
  // read the same rows in its transaction, are checked.
  const got = await gather(db, items, now, { ...deps, readHead });
  const g = got?.g ?? null;
  return { facts: got?.facts ?? new Map(), pre: { g, kept: g ? { ahead: g.ahead, envs: g.envs, pool: g.pool } : null, headRead } };
}

// ---- pure: accepted heads ---------------------------------------------------------------------------------------------------

/** A push AutoCraft made: the head it was made on, its commit and, when known, when it was done on GitHub. */
export type OwnEdge = { from: string; to: string; landedAt?: string | null };

/**
 * Whether `head` is `base` or is reached from it through AutoCraft's own pushes alone (I8). A head whose chain passes a
 * commit nobody recorded as ours has someone else's commits under it. No accepted head: nothing is accepted.
 */
export function reachedByOwn(edges: readonly OwnEdge[], base: string | null, head: string): boolean {
  if (base === null) return false;
  const reached = new Set([head]);
  for (const h of reached) {
    if (h === base) return true;
    for (const e of edges) if (e.to === h && e.from !== h) reached.add(e.from);
  }
  return false;
}

/**
 * The mirror's head lies under the accepted head through our own pushes alone. The reducer moves the accepted head to the
 * pushed commit when the push ends, so until the mirror reads the PR again its head is the one we pushed on. A branch forced
 * back under our push that the mirror sees move moves the accepted head back to the new head (src/item/reduce.ts, droppedPushes).
 */
function underAccepted(edges: readonly OwnEdge[], accepted: string | null, head: string): accepted is string {
  return accepted !== null && accepted !== head && reachedByOwn(edges, head, accepted);
}

/** Whether the mirror's last read of the item (`readAt`, when the read started) began after our push of `accepted` was done. */
function readSincePush(edges: readonly OwnEdge[], accepted: string, readAt: string | null | undefined): boolean {
  if (!readAt) return false;
  const landed = edges.filter((e) => e.to === accepted && e.landedAt).map((e) => Date.parse(e.landedAt!));
  // A push with no recorded end was done before the accepted head moved to it, so any read proves the mirror's head.
  return !landed.length || Date.parse(readAt) > Math.min(...landed);
}

/**
 * Our push the mirror has not seen yet: the mirror's head is under the accepted head by our own pushes alone, and the
 * mirror has not read the PR since that push was done.
 */
export function aheadOfMirror(edges: readonly OwnEdge[], accepted: string | null, head: string, readAt?: string | null): boolean {
  return underAccepted(edges, accepted, head) && !readSincePush(edges, accepted, readAt);
}

/**
 * Our push someone removed: the mirror read the PR after our push of the accepted head was done and still shows a head under
 * it (an author force-pushing their older branch). That head is someone else's move: check 8 reviews it. The accepted head.
 */
export function ownPushUndone(edges: readonly OwnEdge[], accepted: string | null, head: string, readAt?: string | null): string | null {
  return underAccepted(edges, accepted, head) && readSincePush(edges, accepted, readAt) ? accepted : null;
}

/**
 * Whether `head` counts as accepted for reviewFacts and next(): reached from the accepted head by our own pushes, or under it
 * by those alone while the mirror has not read the PR since that push (`readAt`: the start of the mirror's last read of the
 * item; next() then waits for the mirror). The gate and the reducer's start check read headAccepted, which takes only the first.
 */
export function acceptedBy(edges: readonly OwnEdge[], accepted: string | null, head: string, readAt?: string | null): boolean {
  return reachedByOwn(edges, accepted, head) || aheadOfMirror(edges, accepted, head, readAt);
}

/**
 * The author AutoCraft addresses on a PR: the carried PR's author on a PR that carries one (ItemRow.carriedFrom), whose GitHub
 * author is AutoCraft itself; else GitHub's.
 */
export const prAuthor = (row: Pick<ItemRow, "carriedFrom">, github: string | null | undefined): string | null => (row.carriedFrom ? row.carriedFrom.author : github || null);

/** How much of a failed update's summary the reply on the work dropped after it quotes. */
const UPDATE_WHY_CHARS = 300;

/**
 * PrFacts.afterUpdate: for each update the row's requests or goal work wait on (TaskTrigger.afterUpdate, ItemRow.updateFirst),
 * whether `head` holds the merge of the default branch it made. The update's task carries the same key (TaskTrigger.update), and its result the default-branch head the
 * branch holds after it (`mergedDefault`), at its pushed head or, when the branch held it already, its start head. `readAt`: the
 * start of the mirror's last read of the item (aheadOfMirror). `asking`: the task the item's open question came from. Undefined when
 * nothing waits on an update.
 */
export function afterUpdateOf(row: ItemRow, tasks: readonly Task[], edges: readonly OwnEdge[], head: string, readAt: string | null, asking: number | null = null): Record<string, AfterUpdate> | undefined {
  const keys = new Set(row.requests.flatMap((s) => (s.trigger.afterUpdate ? [s.trigger.afterUpdate] : [])));
  if (row.updateFirst && row.updateFirst.why === undefined) keys.add(row.updateFirst.key);
  if (!keys.size) return undefined;
  const out: Record<string, AfterUpdate> = {};
  for (const key of keys) out[key] = updateHeld(key, row, tasks, edges, head, readAt, asking);
  return out;
}

/**
 * The update's newest task decides: an answer to the question an update's conflict asked runs it again under the same key
 * (apply.ts againTrigger), and while that question is open the update waits on it.
 */
function updateHeld(key: string, row: ItemRow, tasks: readonly Task[], edges: readonly OwnEdge[], head: string, readAt: string | null, asking: number | null): AfterUpdate {
  if (row.requests.some((s) => s.trigger.update === key)) return { state: "running" };
  const u = tasks.reduce<Task | null>((newest, t) => (t.trigger.update === key && (newest === null || t.id > newest.id) ? t : newest), null);
  if (!u) return { state: "dropped", why: "the update did not run" };
  if (u.state === "queued" || u.state === "running" || (u.outcome === "needs-decision" && u.id === asking)) return { state: "running" };
  const at = (sha: string) => sha.slice(0, 7);
  if (u.state === "cancelled") {
    return { state: "dropped", why: u.headAtStart !== null && u.headAtStart !== head ? `the head moved to ${at(head)} before the update merged anything` : "the update was cancelled" };
  }
  const r = u.result;
  if (u.outcome === "failed") {
    const said = (r?.summary ?? "").replace(/\s+/g, " ").trim();
    return { state: "dropped", why: said ? `the update failed: ${said.length > UPDATE_WHY_CHARS ? `${said.slice(0, UPDATE_WHY_CHARS)}…` : said}` : "the update failed" };
  }
  const holder = u.outcome === "pushed" ? u.pushedHead : u.headAtStart;
  if (!r?.mergedDefault || !holder) return { state: "dropped", why: r?.landing?.detail ?? "the default branch was not merged into the pull request's branch" };
  if (reachedByOwn(edges, holder, head)) return { state: "holds" };
  if (aheadOfMirror(edges, holder, head, readAt)) return { state: "unseen", head: holder };
  return { state: "dropped", why: `a push that was not AutoCraft's moved the head to ${at(head)} after the update` };
}

/** Own pushes from both records: own_pushes rows (any source; written before every push, kept for rollback) and v2 tasks that pushed. */
export function ownEdges(made: readonly { from: string; to: string; landedAt?: string | null }[], tasks: readonly Task[]): OwnEdge[] {
  const out = new Map<string, OwnEdge>();
  const add = (from: string, to: string, landedAt: string | null) => {
    const key = `${from} ${to}`, known = out.get(key)?.landedAt ?? null;
    // The earliest recorded end: the row's landing comes before the end of the task that pushed.
    out.set(key, { from, to, landedAt: known === null || (landedAt !== null && Date.parse(landedAt) < Date.parse(known)) ? landedAt ?? known : known });
  };
  for (const m of made) add(m.from, m.to, m.landedAt ?? null);
  for (const t of tasks) if (t.outcome === "pushed" && t.headAtStart && t.pushedHead) add(t.headAtStart, t.pushedHead, t.endedAt ?? null);
  return [...out.values()];
}

/**
 * The head a person last saw under `head`, when delta reviews accepted author commits since: walking back from `head`
 * through our own pushes and the delta acceptances that ended after the person's last command (`ItemRow.started`,
 * `approved`, a task they asked for), the `from` of the deepest such acceptance. `none`: no unseen acceptance lies under
 * `head`, so its commits are the person's head and our pushes. `unknown`: the chain forks or an acceptance names no `from`.
 */
export function unseenBase(row: ItemRow, head: string, edges: readonly OwnEdge[], tasks: readonly Task[]): { base: string } | "none" | "unknown" {
  const person = (b: { login: string } | null | undefined): boolean => !!b && b.login !== AUTO_RULE;
  const seenAt = maxIso(
    person(row.started) ? row.started!.at : null, person(row.approved) ? row.approved!.at : null,
    ...tasks.filter((t) => person(t.requestedBy)).map((t) => t.createdAt),
  );
  const deltas = tasks.filter((t) => t.kind === "review" && t.scope === "delta" && t.state === "done" && t.result?.accepted === true
    && coveredHead(t) !== null && (seenAt === null || (t.endedAt ?? t.createdAt) > seenAt));
  const reached = new Set([head]);
  const froms = new Set<string>();
  let unnamed = false;
  for (const h of reached) {
    for (const e of edges) if (e.to === h && e.from !== h) reached.add(e.from);
    for (const t of deltas) {
      if (coveredHead(t) !== h) continue;
      const from = t.trigger.from;
      if (!from) { unnamed = true; continue; }
      froms.add(from);
      reached.add(from);
    }
  }
  if (unnamed) return "unknown";
  if (!froms.size) return "none";
  // The deepest acceptance's `from`: no other acceptance lies under it.
  const deepest = [...froms].filter((f) => ![...froms].some((g) => g !== f && reachedByOwnOrDelta(edges, deltas, g, f)));
  return deepest.length === 1 ? { base: deepest[0]! } : "unknown";
}

/** Whether `base` lies under `head` through our own pushes and the given delta acceptances. */
function reachedByOwnOrDelta(edges: readonly OwnEdge[], deltas: readonly Task[], base: string, head: string): boolean {
  const reached = new Set([head]);
  for (const h of reached) {
    if (h === base) return true;
    for (const e of edges) if (e.to === h && e.from !== h) reached.add(e.from);
    for (const t of deltas) if (coveredHead(t) === h && t.trigger.from) reached.add(t.trigger.from);
  }
  return false;
}

/** Whether the PR's own diff of any `.github/` file differs between two own diffs (`git diff` text), index lines aside. */
export function workflowDiffChanged(before: string, after: string): boolean {
  const chunks = (text: string): Map<string, string> => {
    const out = new Map<string, string>();
    for (const part of text.split(/^(?=diff --git )/m)) {
      const m = /^diff --git a\/(\S+) b\/(\S+)/.exec(part);
      if (!m) continue;
      const body = part.replace(/^index .*$/m, "");
      for (const path of new Set([m[1]!, m[2]!])) if (path.startsWith(".github/")) out.set(path, body);
    }
    return out;
  };
  const [a, b] = [chunks(before), chunks(after)];
  for (const path of new Set([...a.keys(), ...b.keys()])) if (a.get(path) !== b.get(path)) return true;
  return false;
}

// ---- pure: review cover -----------------------------------------------------------------------------------------------------

/**
 * The head a review read up to: the newer head its calls were steered to when it was kept through someone else's push
 * (TaskResult.steeredTo), else its start head.
 */
export const coveredHead = (t: Pick<Task, "headAtStart" | "result">): string | null => t.result?.steeredTo ?? t.headAtStart;

/** A review task that ended with a reading of the code (not failed, not cancelled). */
/**
 * A review that read the code and counts for the item's decisions. One that ran on its author's restricted Task Runner never does
 * (src/remote/restricted.ts): the facts read it as no review, so a maintainer's start or approval reviews the item on a trusted runner.
 */
const readCode = (t: Task): boolean => t.kind === "review" && t.state === "done" && !t.restricted && (t.outcome === "replied" || t.outcome === "needs-decision" || t.outcome === "nothing-to-do");

/** Whether `head` is `base` or is reached from it through those of AutoCraft's own pushes that `keeps` lets through. */
function reachedThrough(edges: readonly OwnEdge[], base: string, head: string, keeps: (e: OwnEdge) => boolean): boolean {
  const reached = new Set([head]);
  for (const h of reached) {
    if (h === base) return true;
    for (const e of edges) if (e.to === h && e.from !== h && keeps(e)) reached.add(e.from);
  }
  return false;
}

/** The task whose push made own push `e`: the newest pushing task that started at its `from` and pushed its `to`, or has not ended yet. */
function pusherOf(tasks: readonly Task[], e: OwnEdge): Task | undefined {
  let found: Task | undefined;
  for (const t of tasks) {
    if (!t.pushes || t.headAtStart !== e.from) continue;
    if (t.pushedHead === e.to || (t.pushedHead === null && (t.state === "queued" || t.state === "running"))) if (!found || t.id > found.id) found = t;
  }
  return found;
}

/**
 * AutoCraft's own fix-up that a fix-check reads before the merge (the issue's change to the 11-26 rule): a fix of parts started
 * after the item's approval. Its push keeps an earlier review's cover only once a fix-check of it ended with a reading.
 * So does a push `do` that answered a review's recommendation in its place (answerDo), on goal review as on goal merge: its check
 * marks the parts it made fixed, so the next question asks from them instead of the review's words.
 */
const owesCheck = (row: ItemRow, t: Task): boolean =>
  (t.kind === "fix" && !!t.trigger.parts?.length && row.approved !== null && Date.parse(t.createdAt) >= Date.parse(row.approved.at)) || answerDo(row, t);

/** A push `do` that answered a recommendation of a review since the goal started (TaskTrigger.questionId and its parts). */
const answerDo = (row: ItemRow, t: Task): boolean =>
  t.kind === "do" && t.scope === "push" && t.trigger.questionId !== undefined && !!t.trigger.parts?.length && (row.goal === "review" || row.goal === "merge")
  && (row.started === null || Date.parse(t.createdAt) >= Date.parse(row.started.at));

/** The fix tasks a fix-check read (one that ended with a reading: its findings, if any, are parts now). */
const fixesChecked = (tasks: readonly Task[]): Set<number> =>
  new Set(tasks.flatMap((t) => (readCode(t) && t.scope === "fix-check" && t.trigger.fixTask !== undefined ? [t.trigger.fixTask] : [])));

/**
 * Whether `head` is reached from `from` through AutoCraft's own pushes, each push that owes a check (owesCheck: a fix-up after the
 * approval, or a `do` that answered a recommendation) among them checked by a fix-check; other own pushes pass as they are.
 */
export function checkedOwnPath(row: ItemRow, edges: readonly OwnEdge[], tasks: readonly Task[], from: string, head: string): boolean {
  const checked = fixesChecked(tasks);
  return reachedThrough(edges, from, head, (e) => { const t = pusherOf(tasks, e); return !t || !owesCheck(row, t) || checked.has(t.id); });
}

/**
 * ReviewFacts.preMerge: due on a PR approved for merge that is not quiet once the automatic rule approved it or AutoCraft changed its
 * code after the approval (changedSinceApproval); covered once a done pre-merge review read a head the current head is reached from
 * through AutoCraft's updates, conflict merges and checked fix-ups alone. A CI fix or a person's change after it owes a new one.
 */
function preMergeOf(row: ItemRow, head: string, tasks: readonly Task[], edges: readonly OwnEdge[], quiet: boolean): ReviewFacts["preMerge"] {
  const due = row.goal === "merge" && row.approved !== null && !quiet && changedSinceApproval(row, tasks);
  const checked = fixesChecked(tasks);
  const keeps = (e: OwnEdge): boolean => {
    const t = pusherOf(tasks, e);
    return !!t && (t.kind === "update" || t.kind === "conflict" || (owesCheck(row, t) && checked.has(t.id)));
  };
  const covered = tasks.some((t) => readCode(t) && t.scope === "pre-merge" && (() => { const h = coveredHead(t); return h !== null && reachedThrough(edges, h, head, keeps); })());
  return due || covered ? { due, covered } : undefined;
}

/**
 * ReviewFacts.fixCheck: the oldest of AutoCraft's pushes that owes a check (owesCheck) that no fix-check read yet, while its push
 * still holds. A fix-up, on a PR approved for merge: one of its parts is still fixed at the head it pushed. Someone else's push on
 * top of it leaves that so, and the check reads the fix-up's own diff; a push taken away planned its parts again (src/item/reduce.ts
 * droppedPushes). A `do` that answered a recommendation (answerDo), on goal review or merge: its push is not taken away (the
 * accepted head is not under it: the branch went back, and the accepted head with it; nor did a delta review start from a head under
 * it, which only a branch gone back leaves behind once the accepted head has moved on from there), and no full or final review that read code
 * was created after it (such a review judged the whole head since, so the `do`'s parts are judged there; a delta review reads only
 * the commits after the `do`, so it does not). `doHead` is its push.
 */
function fixCheckOf(row: ItemRow, tasks: readonly Task[], edges: readonly OwnEdge[]): ReviewFacts["fixCheck"] {
  const checked = fixesChecked(tasks);
  const merging = row.goal === "merge" && row.approved !== null;
  const holds = (t: Task): boolean => t.kind === "do"
    ? !(row.acceptedHead !== null && row.acceptedHead !== t.pushedHead && t.pushedHead !== null && reachedByOwn(edges, row.acceptedHead, t.pushedHead))
      && !tasks.some((r) => r.id > t.id && r.scope === "delta" && readCode(r) && !!r.trigger.from && r.trigger.from !== t.pushedHead && t.pushedHead !== null && reachedByOwn(edges, r.trigger.from, t.pushedHead))
      && !tasks.some((r) => r.id > t.id && readCode(r) && (r.scope === "full" || r.scope === "final"))
    : merging && row.parts.some((p) => p.state === "fixed" && p.fixedAt === t.pushedHead && !!t.trigger.parts?.includes(p.n));
  const due = tasks.filter((t) => owesCheck(row, t) && t.outcome === "pushed" && t.pushedHead !== null && !checked.has(t.id) && holds(t))
    .sort((a, b) => a.id - b.id)[0];
  if (!due) return undefined;
  return { fixTask: due.id, parts: [...(due.trigger.parts ?? [])], ...(due.kind === "do" && due.pushedHead !== null && { doHead: due.pushedHead }) };
}

/**
 * Checks 8–11 from the item's tasks. `fullCovered`: a full review done since the goal started; every later head is either
 * our own pushes or author commits a delta review accepted (else check 8 comes first). `finalCovered`: a final, full or
 * accepted delta review at a head the current head is reached from by our own pushes alone, where each of our fix-ups since
 * the approval had a fix-check that finished reading, pass or fail (fixesChecked; checkedOwnPath; `fixCheck` names the next one to check). `preMerge`: the pre-merge review
 * the merge waits for (preMergeOf; `quiet`: a quiet PR gets none). `reviewDone`: goal review, a full review done since the goal
 * started gave its recommendation; a fix-check gives no recommendation and reads no whole change, so it is left out of the newest review.
 * `recommendation` comes from the newest full review that replied or gave one, since a delta review gives none; `lastReviewTaskId`
 * is the newest review of any scope, so a newer delta review still replaces the question it asked.
 * `aheadOfMirror`: the accepted head is our push the mirror has not seen yet (next() waits for the mirror). `readAt` is the start
 * of the mirror's last read of the item: once it is after our push and the head is still under it, someone removed the push.
 * `headLeft`: a run found the live head elsewhere while the mirror shows `head` and has not read the PR since (ItemRow.headLeft).
 */
export function reviewFacts(row: ItemRow, head: string, tasks: readonly Task[], edges: readonly OwnEdge[], readAt?: string | null, quiet = false): ReviewFacts {
  const since = row.started?.at ?? null;
  const reviews = tasks.filter((t) => readCode(t) && t.scope !== "fix-check" && (since === null || t.createdAt >= since)).sort((a, b) => b.id - a.id);
  const full = reviews.filter((t) => t.scope === "full");
  const covers = (t: Task) => { const h = coveredHead(t); return h !== null && checkedOwnPath(row, edges, tasks, h, head); };
  const final = reviews.filter((t) => (t.scope === "final" || t.scope === "full" || (t.scope === "delta" && t.result?.accepted === true)) && covers(t));
  // A reply without a recommendation supersedes an older review's.
  const answered = full.find((t) => t.outcome === "replied" || t.result?.recommendation);
  const recommended = answered?.result?.recommendation ? answered : undefined;
  // A `do` that answered the recommendation counts once its fix-check judged its parts (fixCheckOf; src/item/reduce.ts fixCheckEnds).
  const doChecked = fixesChecked(tasks);
  const madeParts = (t: Task) => (t.outcome === "pushed" && t.kind === "fix") || ((t.outcome === "pushed" || t.outcome === "nothing-to-do") && !!t.result?.fixedParts?.length)
    || (t.outcome === "pushed" && answerDo(row, t) && doChecked.has(t.id));
  const preMerge = preMergeOf(row, head, tasks, edges, quiet);
  const fixCheck = fixCheckOf(row, tasks, edges);
  const personPush = personPushOf(tasks, edges, head);
  return {
    ...(preMerge && { preMerge }),
    ...(fixCheck && { fixCheck }),
    ...(personPush && { personPush }),
    headAccepted: acceptedBy(edges, row.acceptedHead, head, readAt),
    aheadOfMirror: aheadOfMirror(edges, row.acceptedHead, head, readAt),
    ownPushUndone: ownPushUndone(edges, row.acceptedHead, head, readAt),
    ...(row.headLeft && row.headLeft.from === head && (!readAt || Date.parse(readAt) <= Date.parse(row.headLeft.at)) && { headLeft: row.headLeft.to }),
    fullCovered: full.length > 0,
    fullHeads: full.flatMap((t) => { const h = coveredHead(t); return h ? [h] : []; }),
    finalCovered: final.length > 0,
    reviewDone: row.goal === "review" && full.some((t) => t.outcome === "replied"),
    lastReviewTaskId: reviews[0]?.id ?? null,
    recommendation: recommended?.result?.recommendation ?? null,
    recommendationTaskId: recommended?.id ?? null,
    ...(recommended && tasks.some((t) => t.id > recommended.id && madeParts(t)) && { fixedSince: true as const }),
    ...(recommended && reviews[0]!.scope === "delta" && reviews[0]!.id > recommended.id && { pushedSince: true as const }),
    ...(reviews[0]?.result?.uncovered?.length && { uncovered: { taskId: reviews[0].id, files: reviews[0].result.uncovered } }),
  };
}

/**
 * ReviewFacts.personPush: of the pushes of tasks a person asked for, the newest one the head is reached from through AutoCraft's
 * own pushes alone; undefined when there is none, or the mirror does not show its pushed head yet.
 */
function personPushOf(tasks: readonly Task[], edges: readonly OwnEdge[], head: string): ReviewFacts["personPush"] {
  const pushed = tasks.filter((t) => t.outcome === "pushed" && askedByPerson(t) && t.pushedHead !== null && t.headAtStart !== null && t.endedAt !== null && reachedByOwn(edges, t.pushedHead, head))
    .sort((a, b) => (a.endedAt === b.endedAt ? b.id - a.id : a.endedAt! < b.endedAt! ? 1 : -1))[0];
  return pushed ? { taskId: pushed.id, login: pushed.requestedBy!.login, kind: pushed.kind, from: pushed.headAtStart!, to: pushed.pushedHead!, at: pushed.endedAt! } : undefined;
}

/** Issue path check 3: the issue review since the goal started gave its recommendation. */
export function issueReviewDone(row: ItemRow, tasks: readonly Task[]): boolean {
  return row.goal === "review" && issueReviewEnded(row, tasks);
}

/** An issue review since the item was started gave its recommendation, whatever the goal is now. */
export function issueReviewEnded(row: ItemRow, tasks: readonly Task[]): boolean {
  const since = row.started?.at ?? null;
  return tasks.some((t) => readCode(t) && isIssueReview(t) && t.outcome === "replied" && (since === null || t.createdAt >= since));
}

/** The issue's current plan: what its implementation follows (IssueFacts.plan). */
export function issuePlan(tasks: readonly Task[]): IssueFacts["plan"] {
  const p = currentPlan(tasks);
  return p ? { taskId: p.taskId, rev: p.rev, head: p.head, size: p.plan.size } : null;
}

/** The type label that marks a bug, on GitHub and in the classification (src/classify/rules.ts). */
export const BUG_LABEL = "bugfix";

/**
 * Whether the issue's labels call for an investigation (IssueFacts.bug): a type label on the GitHub issue decides first (the bug
 * label is a bug, any other type label is not), else the settled label of the current classification run.
 */
export function issueIsBug(o: { labels: readonly string[]; settled: string | null }): boolean {
  const typed = o.labels.find(isTypeLabel);
  if (typed) return sameLabel(typed, BUG_LABEL);
  return o.settled !== null && sameLabel(o.settled, BUG_LABEL);
}

/**
 * Whether the issue's review is an investigation (IssueFacts.investigates): the labels call for one (issueIsBug), or, whatever
 * they say, an investigation a person asked for since the item was started keeps the item investigating (its retries, a failed
 * twice) while it is their latest review request. ItemRow.reviewAskedAt is set while a plain review is the latest one: it is set
 * and cleared in the order the commands are processed, so its presence alone decides, and no task's times are compared with it.
 */
export function issueInvestigates(o: { labels: readonly string[]; settled: string | null; row: ItemRow; tasks: readonly Task[] }): boolean {
  const since = o.row.started?.at ?? null;
  if (!o.row.reviewAskedAt && o.tasks.some((t) => t.kind === "review" && t.scope === "investigate" && t.requestedBy !== null && (since === null || t.createdAt >= since))) return true;
  return issueIsBug(o);
}

/** The label names of a mirrored item (its JSON `labels` column); none when it cannot be read. */
export function labelNames(labels: string | null | undefined): string[] {
  try {
    const v = JSON.parse(labels ?? "[]") as unknown;
    return Array.isArray(v) ? v.flatMap((x) => (typeof x === "string" ? [x] : x && typeof x === "object" && typeof (x as { name?: unknown }).name === "string" ? [(x as { name: string }).name] : [])) : [];
  } catch {
    return [];
  }
}

/** The newest issue review task and its recommendation. */
export function issueReview(tasks: readonly Task[]): IssueFacts["review"] {
  const t = tasks.filter((x) => readCode(x) && isIssueReview(x)).sort((a, b) => b.id - a.id)[0];
  return t ? { taskId: t.id, recommendation: t.result?.recommendation ?? null } : null;
}

// ---- pure: CI -----------------------------------------------------------------------------------------------------------------

/** Conclusions GitHub gives a run that ended without a verdict on the code: a time-out, a cancel, a runner that never started or was lost. */
export const TRANSIENT_CONCLUSIONS: ReadonlySet<string> = new Set(["timed_out", "cancelled", "startup_failure", "stale"]);

/** The stored checks of a PR, as one reading. */
export type StoredChecksRow = { head: string; overall: string; checks: StoredCheck[] };

/**
 * The CI summary at `head` (design 2.7 checks 15–18) from the stored checks, with the repo's optional checks read as if
 * they had not run. `unread`: no reading at this head (no row, or a row read at an older head). `unreported`: a reading at
 * this head where nothing ran, on a repo that has CI. `pending`: a check still runs, or runs we approved there have not
 * reported. `transient`: every failing check ended with a transient conclusion. The comparison with the default branch and
 * the fork-run facts are the caller's.
 */
export function ciSummary(o: { head: string; stored: StoredChecksRow | null; optional: readonly string[]; noCi: boolean; approvedRunsPending: boolean }): Pick<CiFacts, "head" | "state" | "total" | "running" | "failing" | "failingChecks" | "failingRunIds" | "transient"> {
  if (!o.stored || o.stored.head !== o.head) return { head: o.head, state: "unread", total: 0, running: 0, failing: [], failingChecks: [], failingRunIds: [], transient: false };
  const isOptional = optionalMatcher(o.optional);
  const checks = o.stored.checks.filter((c) => !isOptional(c.name));
  const failed = checks.filter((c) => c.state === "failure");
  const running = checks.filter((c) => c.state === "pending").length;
  // Without check names (an older reading) the stored overall decides.
  const overall = o.stored.checks.length ? null : o.stored.overall;
  let state: CiState;
  if (failed.length || overall === "failure") state = "red";
  else if (running || o.approvedRunsPending || overall === "pending") state = "pending";
  else if (checks.some((c) => c.state === "success") || overall === "success") state = "green";
  else state = o.noCi ? "green" : "unreported";
  return {
    head: o.head, state, total: checks.length, running, failingChecks: failed.map((c) => c.name),
    // The mirror names the failing checks; test ids and locations come from the logs (src/mainci/no-new.ts).
    failing: failed.map((c) => ({ id: `check:${c.name}`, check: c.name })),
    // A failed AutoCraft CI check has no workflow run: its marker makes a `rerun-failed` effect rerun it (src/autoci rerunCi).
    failingRunIds: [...new Set(failed.flatMap((c) => (c.run !== undefined ? [String(c.run)] : c.name === CI_CHECK_NAME ? [CI_RERUN_ID] : [])))],
    transient: failed.length > 0 && failed.every((c) => c.conclusion !== undefined && TRANSIENT_CONCLUSIONS.has(c.conclusion)),
  };
}

/** Conclusions of an AutoCraft CI run that ended without a verdict on the code: its build could not run, or was cancelled. */
const UNRUN_CONCLUSIONS: ReadonlySet<string> = new Set(["timed_out", "cancelled"]);

/**
 * AutoCraft CI's failing check at `head`, read against its run's row, which decides. `running`: the run went on after the check
 * GitHub shows (a rerun restarted it, or its new end is not posted yet), so the check is pending, never rerun again. `unrun`
 * (CiFacts.ownCiUnrun): the check and the run ended timed_out or cancelled, without a verdict on the code; `tries` counts the
 * reruns at the head since the item's tries were last reset (`triesSince`, an answer), `noEnv` says its build failed before
 * any step ran (no environment can take it), `packages` the packages its toolchain image lacks when that is why no step ran
 * (parsePackagesMissing), and `layer` is where it failed (the network for a failed fetch, else the pod layer),
 * with whether that layer's health check passes now. Nothing when the check is not failing, or is on the repo's optional list.
 */
function ownCiOf(item: ItemKey, head: string, sum: Pick<CiFacts, "failingChecks">, checks: readonly StoredCheck[], o: { effects: readonly EffectRow[]; triesSince: string | null }, ask: Ask): { running?: true; unrun?: NonNullable<CiFacts["ownCiUnrun"]> } {
  const shown = checks.find((c) => c.name === CI_CHECK_NAME && c.state === "failure");
  if (!sum.failingChecks.includes(CI_CHECK_NAME) || !shown) return {};
  const run = ask({ kind: "ci-run", item, head });
  if (!run) return {};
  if (run.state === "active" || (shown.conclusion !== undefined && run.conclusion !== null && run.conclusion !== shown.conclusion)) return { running: true };
  if (run.superseded || run.conclusion === null || !UNRUN_CONCLUSIONS.has(run.conclusion) || !run.endedAt) return {};
  const task = run.taskId === null ? undefined : ask({ kind: "task", id: run.taskId }) ?? undefined;
  const reason = (run.summary ?? "").split("\n")[0]!.trim().replace(/\.$/, "").slice(0, 300) || "the build could not run";
  const tries = o.effects.filter((e) => e.effect.kind === "rerun-failed" && e.effect.head === head && (o.triesSince === null || e.createdAt > o.triesSince)).length;
  const bad = task?.results.find((r) => r.exitCode !== 0 || r.timedOut || r.oomKilled);
  const layer = bad && !bad.oomKilled && task?.plan.find((p) => p.name === bad.step)?.network === "fetch" ? "network" : "pod";
  // A build whose toolchain image lacks packages the CI gate installs failed before any step too, but an environment took it.
  const packages = task && task.results.length === 0 ? parsePackagesMissing(task.summary) : null;
  const noEnv = task?.state === "failed" && task.results.length === 0 && !packages;
  return { unrun: { reason, at: run.endedAt, tries, layer, layerHealthy: ask({ kind: "healthy", layer }), ...(noEnv ? { noEnv: true as const } : {}), ...(packages && { packages }) } };
}

/** The stored check list (JSON text or parsed); none when unreadable. */
export function parseStoredChecks(checks: string | StoredCheck[] | null | undefined): StoredCheck[] {
  if (Array.isArray(checks)) return checks;
  try { const v = JSON.parse(checks ?? "[]") as unknown; return Array.isArray(v) ? (v as StoredCheck[]) : []; } catch { return []; }
}

/** The default branch's failures at a red head as test ids and locations (main_ci_failures), never check names. */
export function failuresOf(keys: Record<string, CheckFailures>): FailingTest[] {
  const out: FailingTest[] = [];
  for (const [check, f] of Object.entries(keys)) {
    for (const t of f.tests) out.push({ id: `test ${t}`, check });
    for (const s of f.steps) for (const k of s.keys) if (!k.startsWith("test ")) out.push({ id: k, location: k, check });
  }
  return out;
}

/**
 * Reruns asked at a head, whether one is in flight, and a fork-run approval GitHub refused there for good, from the outbox.
 * A rerun that failed for good counts too: it used its turn, and its key cannot be sent again. A rerun is in flight while
 * its effect is pending, or sent after the checks were last fetched: GitHub queued the jobs again and the mirror has not
 * seen it, so the failure it still shows is the one already rerun.
 */
function ciEffects(effects: readonly EffectRow[], head: string, checksFetchedAt: string | null): { reruns: number; rerunAfter: number[]; rerunInFlight: boolean; refused: { at: string; reason: string } | null } {
  let reruns = 0, rerunInFlight = false, refused: { at: string; reason: string } | null = null;
  const rerunAfter: number[] = [];
  const fetched = checksFetchedAt ? Date.parse(checksFetchedAt) : Number.NEGATIVE_INFINITY;
  for (const e of effects) {
    const x = e.effect;
    if (x.kind === "rerun-failed" && x.head === head) {
      reruns++;
      if (x.afterTask !== undefined) rerunAfter.push(x.afterTask);
      if (e.state === "pending" || (e.state === "done" && Date.parse(e.doneAt ?? e.createdAt) >= fetched)) rerunInFlight = true;
    }
    if (x.kind === "approve-runs" && x.head === head && e.state === "failed" && !retired(e)) refused = { at: e.doneAt ?? e.createdAt, reason: e.error ?? "GitHub refused the approval" };
  }
  return { reruns, rerunAfter, rerunInFlight, refused };
}

/** Effects that start CI at a head: the settle bound of a held reading counts from the latest (CiFacts.held). */
const CI_STARTS: ReadonlySet<string> = new Set(["approve-runs", "rerun-failed", "restart-ci"]);

/**
 * The latest thing that started CI at `head`: the head first seen, an approval of its fork runs, a rerun or restart AutoCraft
 * sent there, or a read of its checks that showed CI starting (`readAt`, pr_checks.ci_started_at: a rerun or an approval on
 * GitHub, a check that started to run). Null when none is known, so no bound applies.
 */
function ciStartedAt(head: string, seenAt: string | undefined, approval: RunApproval | undefined, effects: readonly EffectRow[], readAt: string | null): string | null {
  const times: string[] = [];
  if (seenAt) times.push(seenAt);
  if (readAt) times.push(readAt);
  if (approval?.head === head && approval.approvedAt) times.push(approval.approvedAt);
  for (const e of effects) if (CI_STARTS.has(e.effect.kind) && "head" in e.effect && e.effect.head === head) times.push(e.doneAt ?? e.createdAt);
  return times.length ? times.reduce((a, b) => (Date.parse(b) > Date.parse(a) ? b : a)) : null;
}

/** The `restart-ci` effects at a head (design 5.1): how many were sent, and the newest one the outbox did not skip. */
function restartAt(effects: readonly EffectRow[], head: string): NonNullable<CiFacts["restart"]> | null {
  const sent = effects.filter((e) => e.effect.kind === "restart-ci" && e.effect.head === head).sort((a, b) => a.id - b.id);
  if (!sent.length) return null;
  const skipped = (e: EffectRow): boolean => e.state === "done" && typeof (e.result as { skipped?: unknown } | null)?.skipped === "string";
  const last = [...sent].reverse().find((e) => !skipped(e));
  if (!last) return { sent: sent.length, last: null };
  const r = last.result as { runs?: unknown; rerun?: unknown; ciRun?: unknown; ours?: unknown } | null;
  // `ciRun`: the AutoCraft CI run the restart ran again, beside the workflow runs it reran.
  const ci = typeof r?.ciRun === "number" ? 1 : 0;
  const ours = r?.ours === true ? { ours: true as const } : {};
  return { sent: sent.length, last: { state: last.state, at: last.doneAt ?? last.createdAt, runs: typeof r?.runs === "number" ? r.runs : null, rerun: Array.isArray(r?.rerun) ? r.rerun.length + ci : null, error: last.error, ...ours } };
}

/** Marks a restart that reran nothing once a person answered the head's ci-silent question after it (CiFacts.restart `answered`); `questions` reads the item's questions only then. */
function answeredOf(restart: CiFacts["restart"], head: string, questions: () => Question[]): CiFacts["restart"] {
  const last = restart?.last;
  if (!restart || !last || !fruitlessRestart(last)) return restart;
  const answered = questions().some((q) => q.cause.kind === "cannot" && q.cause.rule === "ci-silent" && q.cause.head === head
    && q.answer !== undefined && Date.parse(q.answer.by.at) > Date.parse(last.at));
  return answered ? { ...restart, last: { ...last, answered: true } } : restart;
}

/** CiFacts.readError from the repo's failed CI read, when there is one. */
const readErrorOf = (readError: string | null): { readError?: string } => (readError !== null ? { readError } : {});

/**
 * When a PR head was first seen: the mirror's first sight of its commit, else AutoCraft's own push that made it, else the start
 * of the item's ci wait on it. Undefined when none says.
 */
function headSeenAt(head: string, commits: readonly { oid: string; first_seen_at: string | null }[], made: readonly MadePush[], row: ItemRow): string | undefined {
  const w = row.wait;
  return commits.find((c) => c.oid === head)?.first_seen_at ?? made.find((m) => m.to === head)?.at
    ?? (w && w.kind === "ci" && w.ref === refs.head(head) ? w.since : undefined);
}

/**
 * The gate's build and test of AutoCraft's own push that made `head` (design Q5): the newest one the push's task ran on the push's
 * base, ended before the push. The gate pushes only after it passed, so a push it ran for reads as passed.
 */
function gatedBuild(head: string, builds: readonly TaskRecord[], made: readonly MadePush[], tasks: readonly Task[]): TaskRecord | null {
  const push = made.find((m) => m.to === head);
  if (!push) return null;
  const by = tasks.find((t) => t.pushes && t.createdAt <= push.at && (t.endedAt === null || t.endedAt >= push.at));
  if (!by) return null;
  return builds.find((b) => b.hasPatch && b.headSha === push.from && b.state === "done" && b.queuedAt >= by.createdAt && (b.endedAt ?? "") <= push.at) ?? null;
}

/**
 * AutoCraft's build and test of a head in a repo with no CI (design Q5), from its requests (`build-check` effects) and the build
 * tasks of the item (`builds`, newest first): a request in flight or a task queued or running is `running`; the newest task at
 * the head decides once it ended; a task that could not run, or a request that failed for good, is a loss. Without a task at the
 * head, the gate's build of the push that made it counts.
 */
export async function buildCheckOf(db: Db, o: { head: string; builds: readonly TaskRecord[]; effects: readonly EffectRow[]; made: readonly MadePush[]; tasks: readonly Task[] }): Promise<BuildCheck> {
  const reqs = o.effects.filter((e) => e.effect.kind === "build-check" && e.effect.head === o.head);
  const own = o.builds.filter((b) => b.headSha === o.head && !b.hasPatch);
  const reads = new Map<number, BuildTestRead>();
  for (const b of own) reads.set(b.id, await readBuildTest(db, b));
  let lost = 0, lostAt: string | null = null, error: string | null = null;
  const loss = (at: string, why: string | null): void => {
    lost++;
    if (lostAt === null || at > lostAt) { lostAt = at; error = why; }
  };
  for (const b of own) { const r = reads.get(b.id)!; if (r.kind === "lost") loss(b.endedAt ?? b.queuedAt, r.reason); }
  for (const e of reqs) if (e.state === "failed") loss(e.doneAt ?? e.createdAt, e.error);
  const newest = own[0];
  const base = { tries: reqs.length, lost, lostAt, error, taskId: newest?.id ?? null };
  if (reqs.some((e) => e.state === "pending")) return { ...base, state: "running" };
  const r = newest ? reads.get(newest.id)! : null;
  if (r?.kind === "pending") return { ...base, state: "running" };
  if (r?.kind === "passed") return { ...base, state: "passed" };
  if (r?.kind === "failed") return { ...base, state: "failed", step: r.step };
  if (!newest) {
    const gated = gatedBuild(o.head, o.builds, o.made, o.tasks);
    if (gated) return { ...base, taskId: gated.id, state: "passed" };
  }
  return { ...base, state: "none" };
}

/** The build check of a head whose build is not read yet (next() waits for the read). */
const UNREAD_BUILD: BuildCheck = { state: "unread", taskId: null, tries: 0, lost: 0, lostAt: null, error: null };

/** The CI summary a build check gives: one check, AutoCraft's build and test, read in place of GitHub's (design Q5). */
export function buildSummary(head: string, b: BuildCheck): Pick<CiFacts, "head" | "state" | "total" | "running" | "failing" | "failingChecks" | "failingRunIds" | "transient"> {
  const none = { head, total: 1, failingRunIds: [], transient: false };
  if (b.state === "passed") return { ...none, state: "green", running: 0, failing: [], failingChecks: [] };
  if (b.state === "failed") return { ...none, state: "red", running: 0, failing: [{ id: `check:${BUILD_CHECK_NAME}`, check: BUILD_CHECK_NAME }], failingChecks: [BUILD_CHECK_NAME] };
  return { ...none, state: "pending", running: b.state === "running" ? 1 : 0, failing: [], failingChecks: [] };
}

/** CI with a rerun in flight reads as pending: the red the mirror still shows is the run already rerun (design 2.6). */
function withRerun<T extends { state: CiFacts["state"] }>(sum: T, rerunInFlight: boolean): T {
  return sum.state === "red" && rerunInFlight ? { ...sum, state: "pending" } : sum;
}

/** The pending effects GitHub's limit held back (src/effects/outbox.ts pacedResult). */
function pacedOf(effects: readonly EffectRow[]): PacedEffect[] {
  const out: PacedEffect[] = [];
  for (const e of effects) {
    const p = e.state === "pending" && e.effect.key ? pacedResultOf(e.result) : null;
    if (p && e.effect.key) out.push({ key: e.effect.key, ref: p.ref, until: e.nextAt });
  }
  return out;
}

/** The final failure of the close effect sent after the issue's implementation PR merged. */
function closeRefused(effects: readonly EffectRow[], item: ItemKey, pr: number | null): CloseRefused | null {
  if (pr === null) return null;
  const key = implementedCloseKey(item, pr);
  const e = effects.find((x) => x.effect.key === key && x.state === "failed");
  return e ? { at: e.doneAt ?? e.createdAt, reason: e.error ?? "GitHub refused to close the issue" } : null;
}

/**
 * Where the merge train last placed the PR at `head`, as its `ci` wait keeps it (a `car-place` event's place, written there by
 * the reducer through next.ts mergeHold, or directly by place.ts applyPlaces where only the wait's detail moves): the close rule's
 * wait while it waits in the queue, or its car's place while it is still in that car (`car`: MergeFacts.batch). Null when the wait
 * holds none.
 */
export function placeOf(row: ItemRow, head: string, car: number | null): CarPlace | null {
  const w = row.wait;
  if (w?.kind !== "ci" || w.detail.head !== head) return null;
  if (car === null && w.ref.startsWith("queue:") && w.detail.close) return { in: "queue", wait: w.detail.close };
  const c = w.detail.car;
  if (car !== null && w.ref === refs.batch(car) && c) return { in: "car", car, index: c.index, of: c.of, minutesLeft: c.minutesLeft };
  return null;
}

/** What MergeFacts.batch reads from a car's row and `checks`, which holds the stored checks of the car's PR: its PR, rerun and CI. */
export function carReading(
  row: { repo: string; pr_number: number | null; pr_url: string | null; ci_reruns?: number | null; commit_sha: string } | undefined,
  checks: ReadonlyMap<string, Parameters<typeof batchCi>[0]>, optional: readonly string[],
): Pick<NonNullable<MergeFacts["batch"]>, "pr" | "rerun" | "ci"> {
  return {
    ...(row?.pr_number != null && row.pr_url ? { pr: { number: Number(row.pr_number), url: row.pr_url } } : {}), ...(Number(row?.ci_reruns ?? 0) > 0 ? { rerun: true } : {}),
    ...batchCi(row?.pr_number != null ? checks.get(keyOf({ repo: row.repo, number: row.pr_number })) : undefined, row?.commit_sha, optional),
  };
}

/** The batch PR's running and total checks at the batch commit (MergeFacts.batch.ci); none while no checks are stored there. */
function batchCi(stored: { head_oid: string; overall: string; checks: string | StoredCheck[] | null } | undefined, commit: string | undefined, optional: readonly string[]): { ci?: { running: number; total: number } } {
  if (!stored || !commit) return {};
  const sum = ciSummary({ head: commit, optional, noCi: false, approvedRunsPending: false, stored: { head: stored.head_oid, overall: stored.overall, checks: parseStoredChecks(stored.checks) } });
  return sum.total > 0 ? { ci: { running: sum.running, total: sum.total } } : {};
}

/**
 * The fork-run facts at a head from ci_run_approvals: the runs waiting, and the identity's approval refused (RUNS_DENIED). A run GitHub
 * answered 'not waiting for approval' for at this head (notWaitingKey) waits for nothing, though its check suite may still read
 * `action_required`.
 */
function forkRuns(a: RunApproval | undefined, head: string): { awaiting: boolean; runs: RunApproval["runs"]; denied: { at: string; reason: string } | null } {
  if (!a || a.head !== head) return { awaiting: false, runs: [], denied: null };
  const runs = a.runs.filter((r) => !(notWaitingKey(r.id) in a.failed));
  return { awaiting: runs.length > 0, runs, denied: RUNS_DENIED in a.failed ? { at: a.checkedAt, reason: "GitHub refused the approval of the workflow runs" } : null };
}

/**
 * The repo-wide reads that the events of one merge pass share (src/item/pass-reads.ts, for SHARED_MAX_AGE_MS): for the facts,
 * the repo pins and the no-CI signal while it names no repo (a repo's first stored checks end it, and the pass stores checks
 * itself); the repo rows for prefetchReads and the optional checks for ciFacts. The facts take their repo rows, optional
 * checks, switches, trips and limits, the core's health, the own logins and the GitHub identity from the facts context
 * (src/item/facts-context.ts), which checks them for writes at every event, as outside a pass.
 */
const shared = {
  repoRows: (db: Db, repos: string[]) => sharedRead(db, `repos|${reposKey(repos)}`, () => loadRepos(db, { names: repos })),
  optionalChecks: (db: Db) => sharedRead(db, "optional-checks", () => optionalChecksOf(db)),
  noCi: (db: Db, repos: string[]) => sharedRead(db, `no-ci|${reposKey(repos)}`, () => reposWithNoCi(db, repos), (none) => none.size === 0),
  repoDeps: (db: Db, repos: string[]) => sharedRead(db, `repo-deps|${reposKey(repos)}`, () => loadRepoDeps(db, { repos })),
};

/** The most earlier red default-branch heads `fromDefault` compares a PR's failures with, newest first. */
const FROM_DEFAULT_HEADS = 10;
const settledOf = (h: MainHeadSummary): string | null => (["red", "green", "optional"].includes(h.state) ? h.state : h.settled_state);

/**
 * Whether the failures of a PR's red head, which are new by the merge's reading, are the default branch's (design 4.3). A
 * failing check whose log names nothing to compare counts as the default branch's where that check failed there by name
 * (noNewFailures `byName`): it can be neither excused nor fixed by a CI fix.
 * - `onDefault`: the newest default head whose CI ended (the current one, or the newest settled one while the current one runs)
 *   is red and its failures there hold every failure of the PR: the item waits for the default branch to turn green. `newer`
 *   names the current head while its CI runs, when the tested tree is known not to hold it: the failures are an older head's.
 * - `fromDefault`: that newest ended head does not hold them (green, or red for other reasons), and an older red head's
 *   failures hold every failure of the PR, a head the tree CI tested at the PR head holds (`tested`): they came in with the
 *   default branch, which has fixed them since, whatever its newest head's state. None when the tested tree holds that newest
 *   ended head or the current one too: the failures are the PR's.
 * Neither when a log is unread. `heads` caches the repo's stored default-branch heads for one load. A containment that cannot
 * be read, or that `later` defers past the transaction, counts as holding an earlier red head (a car tests the PR, while a ci-fix
 * cannot fix the default branch's failure) and not as holding the current one, except for `newer`, which needs it read.
 */
/** What fromDefault reads once per repo in one load: the stored default-branch heads and the red-main state. */
/** `round`: the rows a round read (gather with `oneQuery`), which answer `heads` for the repos it asked. */
/**
 * `view`: a repo's default-branch heads with their stored failures, which every comparison with the default branch of the load
 * reads (noNewFailures); `views` reads those of several repos at once, before the comparisons that need them.
 */
type RepoReads = {
  heads: (repo: string) => Promise<MainHeadSummary[]>; red: (repo: string) => Promise<RedMainState>; round: RoundRows | null;
  view: (repo: string) => Promise<MainView>; views: (repos: readonly string[]) => Promise<void>;
  /** A repo's known flakes (loadFlakes), read once per load: the first read's `since` serves its other items. */
  flakes: typeof loadFlakes;
};

function loadCache(db: Db): RepoReads {
  const heads = new Map<string, Promise<MainHeadSummary[]>>(), red = new Map<string, Promise<RedMainState>>();
  const views = new Map<string, Promise<MainView>>(), flakes = new Map<string, ReturnType<typeof loadFlakes>>();
  const reads: RepoReads = {
    flakes: (db, repo, since) => flakes.get(repo) ?? flakes.set(repo, loadFlakes(db, repo, since)).get(repo)!,
    heads: (repo) => (reads.round?.asked.has(`mainCi:${repo}`) ? Promise.resolve(reads.round.mainCi.get(repo) ?? [])
      : heads.get(repo) ?? heads.set(repo, loadMainCi(db, { repos: [repo] }).then((m) => m.get(repo) ?? [])).get(repo)!),
    red: (repo) => red.get(repo) ?? red.set(repo, redMainState(db, repo)).get(repo)!,
    round: null,
    view: (repo) => views.get(repo) ?? views.set(repo, MainView.load(db, repo)).get(repo)!,
    views: async (repos) => {
      const todo = [...new Set(repos)].filter((r) => !views.has(r));
      if (!todo.length) return;
      const many = MainView.loadMany(db, todo);
      for (const r of todo) views.set(r, many.then((m) => m.get(r)!));
      await Promise.all(todo.map((r) => views.get(r)));
    },
  };
  return reads;
}

async function fromDefault(db: Db, reads: RepoReads, item: ItemKey, head: string, failing: FailingTest[], current: string | null, nowMs: number, deps: Pick<FactsDeps, "readHead" | "tested">, later?: (read: () => Promise<unknown>) => void, stored?: StoredReads): Promise<Pick<CiFacts, "fromDefault" | "onDefault">> {
  const repo = item.repo;
  if (!current || !failing.length) return {};
  const rows = await reads.heads(repo);
  const now = rows.find((h) => h.head_sha === current);
  if (!now) return {};
  const compare = (base: string): Promise<boolean | "unknown"> => noNewFailures(db, repo, { head, base }, failing, null, nowMs, deps.readHead, { byName: true, ...(stored ? { stored } : {}) });
  const newestFirst = (a: MainHeadSummary, b: MainHeadSummary): number => (b.committed_at ?? b.first_seen_at).localeCompare(a.committed_at ?? a.first_seen_at);
  // The newest head whose CI ended: the current one, or the newest settled one while the current one's CI runs.
  const latest = settledOf(now) ? now : rows.filter((h) => h.head_sha !== current && settledOf(h) !== null).sort(newestFirst)[0];
  if (!latest) return {};
  if (settledOf(latest) === "red") {
    const there = await compare(latest.head_sha);
    if (there === "unknown") return {};
    if (there) {
      const red = await reads.red(repo);
      // Failures read from a log with no check named are the default branch's failing checks there.
      const named = [...new Set(failing.flatMap((f) => (f.check ? [f.check] : [])))];
      const checks = named.length ? named : checkNamesOf(latest.failing);
      // A wait for the default branch names the checks it waits on; with none to name the failure is the PR's to fix.
      if (!checks.length) return {};
      // The branch moved past the red head and its CI runs: a PR CI did not test on the current head failed only the older one's.
      const moved = latest.head_sha !== current ? await testedHolds(deps.tested, item, head, [current], later) : null;
      const newer = moved !== null && !moved.has(current);
      return { onDefault: { sha: latest.head_sha, checks, ...(newer ? { newer: current } : {}), ...(red.pr || red.opening ? { redMainPr: true as const } : {}) } };
    }
  }
  // The newest ended run does not fail them (green, or red for other reasons): an older red head that failed them all had
  // them, and the default branch has fixed them since.
  const red = rows.filter((h) => h.head_sha !== current && h.head_sha !== latest.head_sha && settledOf(h) === "red" && newestFirst(latest, h) < 0)
    .sort(newestFirst).slice(0, FROM_DEFAULT_HEADS);
  const matched: string[] = [];
  for (const r of red) if ((await compare(r.head_sha)) === true) matched.push(r.head_sha);
  if (!matched.length) return {};
  // A tested tree that holds the fixed head or the current one failed them there: they are the PR's.
  const held = await testedHolds(deps.tested, item, head, [...new Set([...matched, latest.head_sha, current])], later);
  if (held?.has(current) || held?.has(latest.head_sha)) return {};
  const sha = matched.find((s) => held === null || held.has(s));
  return sha ? { fromDefault: sha } : {};
}

/**
 * Which of `shas` (default-branch commits) the tree CI tested at a PR head holds: ancestors of the head (the branch took
 * them in), or of the base commit a failing pull_request run at the head names (CI merged the head with it). Null when it
 * cannot be read.
 */
export type TestedHolds = (repo: string, number: number, head: string, shas: readonly string[]) => Promise<Set<string> | null>;

/** Containment answers by `<repo>#<n>@<head>@<sha>`: git ancestry holds for good, and a rerun of a failing run keeps its base. */
const testedCache = new Map<string, boolean>();
const testedKey = (item: ItemKey, head: string, sha: string): string => `${keyOf(item)}@${head}@${sha}`;

/** Tests and the simulator, which run several worlds in one process: forgets every answer the loader's caches keep. */
export function forgetFactsCaches(): void {
  for (const m of [workflowCache, sensitiveCache, diffUnread, knownBuildCache, reviewIdReads, testedCache]) m.clear();
}

/** `TestedHolds` through the cache; `later` (inside a transaction) defers an uncached read and answers null. */
async function testedHolds(read: TestedHolds, item: ItemKey, head: string, shas: readonly string[], later?: (read: () => Promise<unknown>) => void): Promise<Set<string> | null> {
  const known = shas.map((sha) => testedCache.get(testedKey(item, head, sha)));
  if (known.every((x) => x !== undefined)) return new Set(shas.filter((_, i) => known[i]));
  if (later) {
    later(() => testedHolds(read, item, head, shas));
    return null;
  }
  const r = await read(item.repo, item.number, head, shas).catch(() => null);
  if (!r) return null;
  for (const sha of shas) {
    if (testedCache.size >= CACHE_MAX) { const oldest = testedCache.keys().next().value; if (oldest !== undefined) testedCache.delete(oldest); }
    testedCache.set(testedKey(item, head, sha), r.has(sha));
  }
  return r;
}

const SHA40 = /^[0-9a-f]{40}$/;

/** The real `TestedHolds`: AutoCraft's clone for ancestry, GitHub for the failing pull_request run's base (`readTested`). */
function gitTested(root = fixupDir(), tested: TestedRead = readTested): TestedHolds {
  return async (repo, number, head, shas) => {
    if (!SHARED_NAME.test(repo) || !SHA40.test(head) || !shas.every((s) => SHA40.test(s))) return null;
    const git = new Git(exec, root, repo), org = ownerOf(repo);
    try {
      if (!await git.fetchCommit(org, repo, head)) {
        await git.fetchPr(org, repo, number).catch(() => null);
        if (!await git.fetchCommit(org, repo, head)) return null;
      }
      const base = (await tested(repo, number, head)).base;
      const tips = [head, ...(base && await git.fetchCommit(org, repo, base) ? [base] : [])];
      const out = new Set<string>();
      for (const sha of shas) {
        if (!await git.fetchCommit(org, repo, sha)) continue;
        for (const tip of tips) if ((await git.git(["merge-base", "--is-ancestor", sha, tip])).code === 0) { out.add(sha); break; }
      }
      return out;
    } catch {
      return null;
    }
  };
}

/**
 * Which of `shas` PR head `head` holds (each is `head` or one of its ancestors). A commit that is not a full id, cannot be fetched
 * or git cannot place is left out; so is every one when the head cannot be read.
 */
export type StartsUnder = (repo: string, number: number, head: string, shas: readonly string[]) => Promise<Set<string>>;

/**
 * The real `StartsUnder`: AutoCraft's clone of the repo under `root` (fetching a commit it lacks, then the PR's head ref, as
 * `gitTested` does). `gitOf` gives the clone, so a test can pass one of its own.
 */
export function gitStartsUnder(root = fixupDir(), gitOf: (repo: string) => Git = (repo) => new Git(exec, root, repo)): StartsUnder {
  return async (repo, number, head, shas) => {
    const out = new Set<string>();
    if (!SHARED_NAME.test(repo) || !SHA40.test(head)) return out;
    const git = gitOf(repo), org = ownerOf(repo);
    try {
      if (!await git.fetchCommit(org, repo, head)) {
        await git.fetchPr(org, repo, number).catch(() => null);
        if (!await git.fetchCommit(org, repo, head)) return out;
      }
      for (const sha of new Set(shas)) {
        if (!SHA40.test(sha)) continue;
        try {
          if (await git.fetchCommit(org, repo, sha) && await isAncestor(git, sha, head)) out.add(sha);
        } catch {
          // Not read: not an ancestor.
        }
      }
    } catch {
      // The head could not be read: none is an ancestor.
    }
    return out;
  };
}

/** The no-new-failures reading of a red head (design 4.3). A red-main PR's targets count as red: a failing target check, or targets not yet read, is no pass. */
async function noNew(db: Db, repo: string, head: string, failing: FailingTest[], failingChecks: string[], redMain: FailingTest[] | null, read: HeadRead, inTx: NonNullable<Parameters<typeof noNewFailures>[7]> = {}): Promise<boolean | "unknown"> {
  if (redMain) {
    if (!redMain.length) return false;
    const targetChecks = new Set(redMain.flatMap((t) => (t.check ? [t.check] : [])));
    if (failingChecks.some((c) => targetChecks.has(c))) return false;
  }
  return await noNewFailures(db, repo, { head, base: null }, failing, null, Date.now(), read, inTx);
}

/**
 * The log triage of a red head whose checks all ended (src/task/ci-triage.ts), from the head's read the no-new-failures reading
 * made: a network or runner error with no error in the code makes it transient, and failed tests nothing ties to the PR's changed
 * files (`prFiles`) are flaky. Nothing while no read of the head exists yet: the reading after it comes back here.
 */
async function triageAt(db: Db, repo: string, sum: Pick<CiFacts, "head" | "state" | "running" | "failingChecks" | "transient">, prFiles: string[], held: { stored?: StoredReads; config?: Pick<Config, "flakeReruns" | "flakeForgetDays">; flakes?: RepoReads["flakes"] } = {}): Promise<Partial<Pick<CiFacts, "transient" | "flakyTests" | "knownFlakes" | "tests">>> {
  if (sum.state !== "red" || sum.running > 0 || sum.transient) return {};
  const read = await knownHeadRead(db, repo, sum.head, held.stored);
  if (!read) return {};
  if (infraOnly(read, sum.failingChecks)) return { transient: true };
  const flaky = unrelatedTests(read, sum.failingChecks, prFiles);
  // flakeConfig of the settings the caller read.
  const cfg = held.config ? { reruns: held.config.flakeReruns, since: new Date(Date.now() - held.config.flakeForgetDays * 86_400_000).toISOString() } : await flakeConfig(db, Date.now());
  const raw = testsOf(read, sum.failingChecks);
  const known = cfg.reruns > 0 ? await knownFlakesIn(db, repo, raw, cfg, held.flakes) : null;
  // testsOf returns `{ id: check, check }` when a check's log names nothing; mark those as check names so callers tell them apart from tests.
  const tests = raw.map((t): FailingTest => (namedFailure(t) ? t : { id: `check:${t.check ?? t.id}`, check: t.check ?? t.id }));
  return { ...(tests.length ? { tests } : {}), ...(flaky.length ? { flakyTests: flaky } : {}), ...(known ? { knownFlakes: { entries: known.map((t) => t.id), reruns: cfg.reruns } } : {}) };
}

// ---- pure: live tasks ---------------------------------------------------------------------------------------------------------

export function liveOf(tasks: readonly Task[]): LiveTasks {
  const live = tasks.filter((t) => t.state === "queued" || t.state === "running").sort((a, b) => a.id - b.id);
  const pushing = live.find((t) => t.pushes);
  return {
    pushing: pushing ? { task: pushing, claimed: pushing.state === "running" } : null,
    readOnly: live.filter((t) => !t.pushes).map((t) => ({ task: t, claimed: t.state === "running" })),
  };
}

// ---- resources: pauses, pods -----------------------------------------------------------------------------------------------

const MODEL_KINDS = TASK_KINDS.filter((k) => !HARNESS_KINDS.includes(k));
const WRITE = new Set(["write", "maintain", "admin"]);

export { automatic };

/**
 * The pause covering each step (design 5.1 paused). The global pipeline switch and the repo's switch pause only automatic
 * work, and the outside-surge breaker only automatic work on an outside author's item; the repo's merge breaker and the
 * merge's daily limit pause any merge, the breaker not the red-main PR (`endsBreaker`).
 * A task a person asked for passes the switch and surge pauses of its kind (queuedHold). The global switch's ref is `switch:*`.
 */
export function pausesOf(o: { row: ItemRow; repo: string; repoOn: boolean; pipelineOn: boolean; outside: boolean; trips: ReadonlySet<string>; mergeLimit: { until: string } | null; endsBreaker?: boolean }): Partial<Record<TaskKind | "merge", Pause>> {
  const out: Partial<Record<TaskKind | "merge", Pause>> = {};
  const auto = automatic(o.row);
  for (const step of [...TASK_KINDS, "merge"] as const) {
    if (auto && !o.pipelineOn) out[step] = { ref: refs.switch("*"), by: "switch", step };
    else if (auto && !o.repoOn) out[step] = { ref: refs.switch(o.repo), by: "switch", step };
    else if (auto && o.outside && o.trips.has(OUTSIDE_SURGE_KEY)) out[step] = { ref: "surge", by: "surge", step };
    // The repo's merge breaker (nothing trips it now; src/item/merge-breaker.ts) pauses every merge of the repo but the red-main PR's.
    else if (step === "merge" && !o.endsBreaker && o.trips.has(mergeBreakerKey(o.repo))) out[step] = { ref: refs.breaker("merge", o.repo), by: "breaker", step };
    else if (step === "merge" && o.mergeLimit) out[step] = { ref: refs.limit("merge"), by: "limit", step, until: o.mergeLimit.until };
  }
  return out;
}

/**
 * Why an autorepin still waits on its upstream pull request (design 7.1), with what ends the wait. The mirror decides while it
 * has the pull request open (an `item` wait its merge or close ends), closed, or merged with no `via`. GitHub decides when the
 * mirror does not have it, or it merged and the commit must reach a `via` branch first: no event marks either, so it waits
 * `github` and the registered poll reads the pin outside the reducer's transaction (`readPins`). Until a reading exists, the
 * wait's own last reading stands. No GitHub read happens here.
 */
function repinWaits(deps: FactsDeps, r: RepinOf, mirrored: string | null | undefined, wait: Wait | null): Omit<RepinFacts, "item"> {
  if (mirrored === "OPEN") return { waits: "the upstream pull request is open" };
  if (mirrored !== undefined && (mirrored !== "MERGED" || r.via === null)) return { waits: null };
  const via = r.via === null ? {} : { via: r.via };
  const key = itemId(r.upstream);
  if (deps.pins.has(key)) {
    const why = deps.pins.get(key) ?? null;
    return why === null ? { waits: null } : { waits: why, on: "github", ...via };
  }
  const last = wait?.kind === "github" && wait.detail.what === "upstream" && wait.detail.item && itemId(wait.detail.item) === key ? wait.detail.reason : undefined;
  return { waits: last ?? "not read from GitHub yet", on: "github", ...via };
}

/**
 * Reads the pins of the items' live autorepins from GitHub while each waits `github` on an upstream (the registered poll), outside
 * any transaction: the items' rows in one read, and the live tasks of those that wait so in another. The reducer passes them in as
 * FactsDeps.pins, by upstream id; an item in any other wait has none. A failed read gives no reading, so the wait's last one stands
 * and the next poll reads again. By item id, only items with a reading.
 */
export async function readPins(db: Db, items: readonly ItemKey[], o?: { read?: (db: Db, target: RepinTarget) => Promise<RepinPin> }): Promise<Map<string, Map<string, string | null>>> {
  const out = new Map<string, Map<string, string | null>>();
  if (!items.length) return out;
  const rows = await loadItemRows(db, [...items]);
  const upstream = items.filter((item) => { const w = rows.get(keyOf(item))?.wait; return w?.kind === "github" && w.detail.what === "upstream"; });
  if (!upstream.length) return out;
  const read = o?.read ?? ((d: Db, t: RepinTarget) => repinPin(d, t));
  const live = await liveTasksMany(db, upstream);
  for (const item of upstream) {
    const pins = new Map<string, string | null>();
    for (const r of repinsOf([...(live.get(keyOf(item)) ?? []), ...rows.get(keyOf(item))!.requests])) {
      const key = itemId(r.upstream);
      if (pins.has(key)) continue;
      const pin = await read(db, { ref: { owner: null, name: r.upstream.repo, number: r.upstream.number }, via: r.via }).catch(() => null);
      if (pin) pins.set(key, pin.state === "wait" ? pin.why : null);
    }
    if (pins.size) out.set(itemId(item), pins);
  }
  return out;
}

/** How far back the item's history is read for an ejected event's tests. */
const EJECTED_LINES = 200;

/**
 * The tests the `ejected` merge event of car `car` names, newest event first; none when the history no longer holds it.
 */
function failingOf(lines: readonly EventLine[], car: number): FailingTest[] {
  for (const l of [...lines].reverse()) {
    const d = l.data as { kind?: string; event?: { kind?: string; car?: number; failing?: FailingTest[] } } | null;
    if (d?.kind !== "merge-event") continue;
    if (d.event?.kind === "ejected" && d.event.car === car) return d.event.failing ?? [];
  }
  return [];
}

/**
 * Whether pods can start. Every repo's workspace runs in the one session environment: a workspace can start while it is the
 * only one, its health check does not fail, and it has a free workspace slot (`pool.active`, the workspaces requested, starting,
 * seeding or ready and running or about to run something, and the parked ones the launcher is about to resume (resumingParked),
 * below its pool size: workspaceSlotsOf, under cluster capacity what fits now),
 * or the item's live pushing session already holds a ready workspace that is counted (`pool.holds`), which its next task reuses. A read-only
 * task always takes a new workspace, and only while a slot stays free after it for
 * pushing tasks (with one slot, while it is free). A build pod (lint) runs on any enabled environment that takes PR code.
 * `readyAt`: when a workspace of the item's repo got ready.
 */
export function podsOf(envs: readonly EnvRecord[], pool: { active: number; holds?: boolean; readyAt?: string } = { active: 0 }): PodFacts {
  const ok = (e: EnvRecord): boolean => e.enabled && e.health?.state !== "fail";
  const session = sessionEnvs(envs);
  // Not exactly one session environment is a misconfiguration no pod event ends: an infra wait on layer workspace.
  const misconfigured = sessionEnvProblem(session.length);
  const build = envs.some((e) => !e.confidential && ok(e));
  if (misconfigured) return { workspace: false, build, misconfigured };
  const env = session[0]!;
  const slots = workspaceSlotsOf(env);
  return {
    workspace: ok(env) && (pool.active < slots || !!pool.holds), readOnly: ok(env) && pool.active < (slots > 1 ? slots - 1 : slots), build,
    ...(env.enabled && env.health?.state === "fail" ? { unhealthy: env.label || env.id, ...(env.health.volumes && { volumes: env.health.volumes.provisioner }) } : {}),
    ...(pool.readyAt !== undefined && { readyAt: pool.readyAt }),
  };
}

/**
 * The parked workspaces among `parked` that the launcher brings back by itself (src/build/workspace-idle.ts resumePending): a bound
 * call queued or leased and resumes left, less an item session's whose call is only queued while workspace_wait_park holds it
 * (the setting on, and the pool has requests waiting: a requested row among `requested`, or items waiting for a slot). Such a
 * row takes a slot at the launcher's next pass, so the claim counts it. A row the launcher ends before it gets that far is left
 * out: an item session's whose session is not among `sessionIds` (the live ones), and a review's whose job no longer keeps it
 * (jobKeepsWorkspace). Nothing is read when no parked row has resumes left; the bound calls (2 statements and the calls' states,
 * for every row with resumes left), the review jobs (one), the setting and the waiters only for a held candidate.
 */
async function resumingParked(db: Db, parked: readonly WorkspaceRow[], requested: boolean, sessionIds: ReadonlySet<number>): Promise<WorkspaceRow[]> {
  const left = parked.filter((w) => {
    if (w.resume_tries >= RESUME_TRIES) return false;
    const session = itemSessionOf(w);
    return session === null || sessionIds.has(session);
  });
  const jobs = new Map(left.flatMap((w) => {
    const job = reviewWorkspaceJob(w);
    return typeof job === "number" ? [[w.id, job] as const] : [];
  }));
  const loaded = jobs.size ? await loadJobs(db, [...new Set(jobs.values())]) : new Map<number, JobRow>();
  const kept = left.filter((w) => !jobs.has(w.id) || jobKeepsWorkspace(loaded.get(jobs.get(w.id)!)));
  if (!kept.length) return [];
  const live = await liveBoundCalls(db, kept);
  const bound = (w: WorkspaceRow): "queued" | "leased" | null => {
    const calls = live.get(w.id);
    return !calls ? null : calls.some((c) => c.state === "leased") ? "leased" : "queued";
  };
  const held = kept.some((w) => resumePending(w, bound(w), false) && !resumePending(w, bound(w), true));
  const waitPark = held && (await readConfig(db, [SETTINGS.workspaceWaitPark.name])).workspaceWaitPark && (requested || await workspaceSlotWaiters(db) > 0);
  return kept.filter((w) => resumePending(w, bound(w), waitPark));
}

/**
 * The session environment's slot use for podsOf at `nowMs`: the workspaces that hold a slot (SLOT_STATES, less the idle ready
 * ones, and the parked ones the launcher is about to resume: resumingParked), plus the claimed model runs that have none yet (a run's workspace is recorded only once it is ready) and whose session
 * holds no workspace counted already (src/build/slot-promises.ts promisedSlots); and the items whose live pushing session holds a
 * counted (not idle) ready one (by `<repo>#<n>`), whose next pushing task takes no further slot (podsOf reads them only when no
 * slot is free) and none of a routing pass's slot budget (src/runner/core-steps.ts routedTasks). Availability is a read: a
 * claim checks it again inside its write transaction (workspaceSlotFree), so task jobs claiming at once cannot over-claim. The
 * workspace launcher keeps the slots promised to those runs free from workspaces that are not an item session's.
 * `readyAt`: per repo, when its newest ready workspace got ready.
 */
export async function workspacePool(db: Db, envs: readonly EnvRecord[], nowMs: number, read?: SlotUseRows): Promise<{ active: number; holders: Set<string>; readyAt: Map<string, string> }> {
  const session = sessionEnvs(envs);
  if (session.length !== 1) return { active: 0, holders: new Set(), readyAt: new Map() };
  const env = session[0]!;
  const slots = workspaceSlotsOf(env);
  // One statement (or the rows `read` in another), the parked rows too: a claim reads it under the workspace slots' domain, which every
  // other claim waits for.
  const { workspaces, runs, sessions, runTasks } = read ? slotUseOf(read, env.id) : await loadSlotUse(db, env.id, POOL_STATES);
  const all = [...workspaces.values()].filter((w) => w.state !== "parked");
  const resuming = await resumingParked(db, [...workspaces.values()].filter((w) => w.state === "parked"), all.some((w) => w.state === "requested"), new Set(sessions.map((s) => s.id)));
  const readyAt = new Map<string, string>();
  for (const w of all) if (w.state === "ready" && w.state_at && w.state_at > (readyAt.get(w.repo) ?? "")) readyAt.set(w.repo, w.state_at);
  const unplaced = unplacedRuns(runs);
  // Leaving idle ready workspaces out matters only once the count could reach the slots: below that, skip the idle check.
  const idle = all.some((w) => w.state === "ready") && all.length + resuming.length + unplaced.length >= slots ? await idleReady(db, env.id, nowMs) : new Set<number>();
  const rows = [...all.filter((w) => !idle.has(w.id)), ...resuming];
  // The items whose live pushing session holds a ready workspace among the counted rows: their next task reuses it. An idle one
  // is not counted, so it gave its slot up: its item claims only while a slot is free, like any other.
  const holders = (): Set<string> => {
    const ready = new Set(rows.filter((w) => w.state === "ready").map((w) => String(w.id)));
    return new Set(sessions.filter((s) => s.form === "push" && s.workspaceId !== null && ready.has(s.workspaceId)).map((s) => keyOf(s.item)));
  };
  const active = rows.length;
  const held = { holders: holders(), readyAt };
  if (active >= slots) return { active, ...held };
  if (active + unplaced.length < slots) return { active: active + unplaced.length, ...held };
  return { active: active + promisedSlots(rows, unplaced, sessions, runTasks), ...held };
}

/**
 * Whether a model task of `item` may take a workspace now (podsOf's workspace fact for a pushing task, its readOnly fact for
 * any other, read afresh). A claim calls it inside its write transaction under the workspace slots' domain (WORKSPACE_SLOTS),
 * which every claim of a slot takes, so it sees every claim before it. Its reads run there in a few waves, not one: the workspaces,
 * runs and sessions together; then, each only when needed, the idle check, the review jobs and bound calls of the parked rows with
 * resumes left, and the setting and the waiters. `envs`: the enabled environments (sessionEnvironments), read before that
 * transaction, since no claim changes them.
 */
export async function workspaceSlotFree(db: Db, item: ItemKey, nowMs: number, pushes = true, envs?: readonly EnvRecord[]): Promise<boolean> {
  envs ??= await sessionEnvironments(db, nowMs);
  return poolTakes(envs, await workspacePool(db, envs, nowMs))({ item, pushes });
}

/**
 * Whether the session environment's pool (`envs`, and `pool` as workspacePool read it) takes a model task now: podsOf's workspace
 * fact for a pushing task, which an item among `pool.holders` reuses its ready workspace for, its readOnly fact for any other
 * (the pod check of src/item/next.ts queuedHold). A misconfigured pool takes none. Pure.
 */
export function poolTakes(envs: readonly EnvRecord[], pool: { active: number; holders: ReadonlySet<string> }): (task: { item: ItemKey; pushes: boolean }) => boolean {
  const free = podsOf(envs, { active: pool.active }), held = podsOf(envs, { active: pool.active, holds: true });
  return ({ item, pushes }) => (pushes ? (pool.holders.has(keyOf(item)) ? held : free).workspace : free.readOnly ?? free.workspace);
}

/**
 * The enabled environments and the session environment's pool (workspacePool) at `nowMs`: the environments and the slot use in one
 * statement, then what workspacePool reads only when needed (the parked rows' bound calls, the idle check).
 */
export async function loadPool(db: Db, nowMs: number): Promise<{ envs: EnvRecord[]; pool: Awaited<ReturnType<typeof workspacePool>> }> {
  const { envs, use } = await loadEnvsAndSlotUse(db, POOL_STATES, nowMs);
  return { envs, pool: await workspacePool(db, envs, nowMs, use) };
}

/** The enabled environments workspaceSlotFree reads the slots of. */
export const sessionEnvironments = (db: Db, nowMs: number): Promise<EnvRecord[]> => loadEnvs(db, { enabled: true, nowMs });

/** The items among `keys` whose author is outside (src/data/intake isOutsideAuthor), by `<repo>#<n>`. */
async function outsideItems(db: Db, keys: ItemKey[]): Promise<Set<string>> {
  if (!keys.length) return new Set();
  const [items, insiders] = await db.together(() => Promise.all([loadItems(db, keys, "text"), loadInsiders(db)]));
  return new Set([...items].filter(([, r]) => isOutsideAuthor(r, insiders)).map(([key]) => key));
}

// ---- loading ------------------------------------------------------------------------------------------------------------------

const keyOf = (k: ItemKey): string => itemId(k);
/** The key of ci_run_approvals readings (src/data/merge/read.ts headOf). */
const headOf = (repo: string, number: number, head: string): string => `${repo}#${number}@${head}`;
const maxIso = (...xs: (string | null | undefined)[]): string | null => xs.reduce<string | null>((a, x) => (x && (a === null || x > a) ? x : a), null);
const dayStartOf = (now: string): string => `${now.slice(0, 10)}T00:00:00.000Z`;
/** The entries of `m` under `keys`. */
const only = <V>(m: ReadonlyMap<string, V>, keys: readonly string[]): Map<string, V> => new Map(keys.flatMap((k) => (m.has(k) ? [[k, m.get(k)!] as const] : [])));
/** The settings the facts of items in `repos` read: the only ones their facts context holds. */
const factSettings = (repos: readonly string[]): string[] => [
  SETTINGS.pipelineEnabled.name, SETTINGS.pipelineLogin.name, SETTINGS.appSlugs.name, SETTINGS.sourceMaxMib.name, SETTINGS.coreHealth.name, GITHUB_IDENTITY_KEY,
  // The flake rules of the triage of `oneQuery` loads (triageAt).
  SETTINGS.flakeReruns.name, SETTINGS.flakeForgetDays.name,
  // REPO_SETTINGS.ci: the no-CI signal of `oneQuery` loads.
  ...repos.flatMap((r) => [REPO_SETTINGS.mergeDryRun, REPO_SETTINGS.reviewTakeoverHours, REPO_SETTINGS.sourceMaxMib, REPO_SETTINGS.optionalChecks, REPO_SETTINGS.ci].map((d) => settingKey(d.name, r))),
];
const nextDayOf = (now: string): string => new Date(Date.parse(dayStartOf(now)) + 86_400_000).toISOString();
/**
 * The pins read at `head` whose commit is not known to be on its tracked repo's default branch (OnDefault), one per repo and
 * commit: only those the head changes compared with the default branch's own pins (`base`, changedFrom), so a pin the default
 * branch has too holds nothing, and without those a person ignored: a pin `ignore` at this head, or the ignored manifest link
 * (of this head) that names the same commit or branch. The caller passes none for a head whose complete file list touches no
 * manifest: its pins are inherited from its base, which the base update brings up to the default branch (pinsInherited).
 */
export function offDefaultPins(pins: readonly DepPin[], head: string, ignored: readonly Ignored[], found: readonly ItemLink[], base: readonly DepPin[] = []): OffDefaultPin[] {
  const out = new Map<string, OffDefaultPin>();
  const rank = { checking: 0, failed: 1, off: 2 } as const;
  for (const p of pins) {
    const d = p.onDefault;
    const commit = pinCommit(p);
    if (!d || !commit) continue;
    const check = pinCheck(d);
    if (check === "on" || !changedFrom(base, p)) continue;
    if (ignored.some((x) => x.pin?.repo === d.upstream && x.pin?.commit === commit && x.head === head)) continue;
    const linkIgnoredHere = found.some((l) => l.source === "manifest" && l.head === head && l.on.repo === d.upstream
      && (l.pin === commit || (p.how === "branch" && l.pin === p.ref)) && linkIgnored(ignored, l));
    if (linkIgnoredHere) continue;
    const k = `${d.upstream}@${commit}`;
    const refs = p.ref && p.how !== "rev" ? [p.ref] : [];
    const had = out.get(k);
    if (had) {
      had.crates = [...new Set([...had.crates, ...p.crates])].sort();
      had.refs = [...new Set([...had.refs, ...refs])].sort();
      if (rank[check] > rank[had.check]) had.check = check;
      had.moves = Math.max(had.moves, d.moves ?? 0);
      if (d.branches?.length) had.branches = [...new Set([...(had.branches ?? []), ...d.branches])];
      had.merged ??= d.merged;
    } else out.set(k, { upstream: d.upstream, commit, crates: [...p.crates], head, refs, check, moves: d.moves ?? 0, ...(d.branches?.length ? { branches: [...d.branches] } : {}), ...(d.merged ? { merged: d.merged } : {}) });
  }
  return [...out.values()];
}

/**
 * The runner routes of an item's work (Facts.runner, Facts.ownRunners): the runners' room once the queued tasks ahead are bound,
 * less the item's own (core-route.ts viewFor); for each person who asked for its live or requested work, their own runner; for
 * each model kind, the item's route. `quiet`: the item is a quiet pull request; `redMain`: it is a red-main PR. Pure.
 */
export function itemRoutes(ahead: AheadView, row: ItemRow, live: LiveTasks, o: { quiet: boolean; redMain: boolean }): Pick<Facts, "runner" | "ownRunners"> {
  const repo = row.item.repo;
  const snapshot = viewFor(ahead, keyOf(row.item), row);
  const ownRunners: Record<string, RunnerFacts> = {};
  // Who asked for the item's work of each kind: their work goes past background calls on the shared runners too.
  const askers: Partial<Record<TaskKind, string>> = {};
  for (const s of [live.pushing?.task, ...live.readOnly.map((x) => x.task), ...row.requests])
    if (s?.requestedBy && s.requestedBy.login !== AUTO_RULE) {
      ownRunners[s.requestedBy.login] ??= ownRunner(snapshot, s.requestedBy.login, repo, s.kind, s.scope, { quiet: o.quiet, row });
      askers[s.kind] ??= s.requestedBy.login;
    }
  const runner: Partial<Record<TaskKind, RunnerFacts>> = {};
  // A `do` next() starts is the automatic autorepin of a found link or a review takeover, both routed as fix-ups (a person's own
  // `do` reads ownRunners).
  for (const kind of MODEL_KINDS) runner[kind] = runnerRoute(snapshot, { row, repo, kind, redMain: o.redMain, asker: askers[kind] ?? null, ...(kind === "do" && AUTOREPIN_TRIGGER.routeAs ? { routeAs: AUTOREPIN_TRIGGER.routeAs } : {}) });
  return { runner, ownRunners };
}

/** A live or requested autorepin's upstream pull request and the branch its merge must reach, as its task names them. */
type RepinOf = { upstream: ItemKey; via: string | null };
/** The upstreams of the autorepins among these tasks and specs (TaskTrigger.upstream). */
const repinsOf = (specs: readonly (Task | TaskSpec)[]): RepinOf[] =>
  specs.flatMap((s) => (s.kind === "do" && s.trigger.preset === "autorepin" && s.trigger.upstream && (!("state" in s) || s.state === "queued" || s.state === "running")
    ? [{ upstream: s.trigger.upstream, via: s.trigger.via ?? null }] : []));
const prState = (s: string | null | undefined): "open" | "merged" | "closed" => (s === "OPEN" ? "open" : s === "MERGED" ? "merged" : "closed");

/**
 * Whether an item a link names has landed, as the mirror has it (WaitLink.state): a PR merged, or an issue closed as completed;
 * an issue closed as not planned, as a duplicate or with no reason is `closed`. `unknown`: the mirror does not have it.
 */
const linkState = (it: { kind: string; state: string; state_reason?: string | null } | undefined): WaitLink["state"] =>
  it === undefined ? "unknown" : it.kind === "issue" && it.state === "CLOSED" ? (it.state_reason === "COMPLETED" ? "merged" : "closed") : prState(it.state);

/**
 * The red-main PRs among `prs`, by `<repo>#<n>`, with the default-branch head each was cut from. A PR is one only when AutoCraft
 * opened it, its branch is a red-main branch, and its head lives in the repo itself or in the pipeline account's fork: anyone can
 * open a fork PR from a branch with that name. AutoCraft opened it when the repo's done open-red-main-pr effect names it
 * (`opened`, from redMainState) or the PR carries the red-main intent (`intent`): the open effect's writer applies the intent
 * while the effect is still pending, so the facts of the PR's first step know it only from the intent.
 */
export function redMainPrs(prs: { item: ItemKey; headRef: string | null; headRepo: string | null; intent?: boolean }[], opened: ReadonlyMap<string, ItemKey | null>, pipelineLogin: string | null): Map<string, string> {
  const out = new Map<string, string>();
  for (const p of prs) {
    if (opened.get(p.item.repo)?.number !== p.item.number && !p.intent) continue;
    const head = p.headRef ? redMainHead(p.headRef) : null;
    if (!head || !p.headRepo) continue;
    const headOwner = p.headRepo.split("/")[0]!.toLowerCase();
    const own = !isFork({ repo: p.item.repo, head_repo: p.headRepo }) || (!!pipelineLogin && headOwner === pipelineLogin.toLowerCase());
    if (own) out.set(keyOf(p.item), head);
  }
  return out;
}

/** The names in a stored default-branch head's `failing` list; none when it is malformed. */
function checkNamesOf(failing: string | null | undefined): string[] {
  try { return [...new Set((JSON.parse(failing ?? "[]") as { name?: string }[]).map((f) => f.name ?? "").filter(Boolean))]; } catch { return []; }
}

/** Whether a PR's head differs from its base, by GitHub's counts of the head; `unread` while the mirror has none. */
function changeOf(it: { changed_files: number | null; additions: number | null; deletions: number | null }): "none" | "some" | "unread" {
  const counts = [it.changed_files, it.additions, it.deletions];
  if (counts.some((n) => n !== null && Number(n) > 0)) return "some";
  return counts.every((n) => n !== null) ? "none" : "unread";
}

/**
 * A red-main PR's RedMainChange. `targetsAt`: the default-branch head whose stored failures are the targets. `checks`: while the
 * default branch is red, its failing checks that are not optional: the targets' checks, else the names failing at its red head.
 */
function redMainChangeOf(it: { head_ref: string | null; changed_files: number | null; additions: number | null; deletions: number | null }, now: MainNow | null, fails: MainFailures | null, optional: string[]): NonNullable<PrFacts["redMainChange"]> {
  const targetChecks = fails ? [...new Set(failuresOf(fails.keys).flatMap((t) => (t.check ? [t.check] : [])))] : [];
  const isOptional = optionalMatcher(optional);
  const main = !now ? null : !now.red || !now.at ? { sha: now.sha, red: now.red }
    : { sha: now.sha, red: true, at: now.at, checks: targetChecks.length && fails?.headSha === now.at ? targetChecks : (now.failing ?? []).filter((c) => !isOptional(c)) };
  return { branch: it.head_ref ?? "", change: changeOf(it), main, ...(fails ? { targetsAt: fails.headSha } : {}) };
}

/** The row carries the red-main intent: only src/item/red-main.ts gives a command with via `red-main`, and the reducer keeps the targets it found. */
const redIntentOf = (row: ItemRow): boolean => row.redMain !== null || row.approved?.via === "red-main" || row.started?.via === "red-main";

/** The facts of one item; null when the item is not in the mirror, its repo is not tracked, or it has no item_state row. */
export async function loadFacts(db: Db, item: ItemKey, now: string, deps?: Partial<FactsDeps>): Promise<Facts | null> {
  return (await loadFactsMany(db, [item], now, deps)).get(keyOf(item)) ?? null;
}

/**
 * The facts of many items (re-checks, the sweep), by `<repo>#<n>`. Items loadFacts gives null for are left out. `gather` makes
 * every read and builds the facts from what it read (`assembleItems`, pure and synchronous).
 */
export async function loadFactsMany(db: Db, items: ItemKey[], now: string, depsIn?: Partial<FactsDeps>): Promise<Map<string, Facts>> {
  if (!items.length) return new Map();
  const deps: FactsDeps = { ...realDeps(), ...depsIn };
  if (shadow) return shadowLoad(db, items, now, deps, shadow);
  return (await gather(db, items, now, deps))?.facts ?? new Map();
}

/**
 * One way of loading facts, for the shadow check: what gather read, the facts its rounds assembled and the keys of the reads it
 * handed to `readLater`, sorted.
 */
export type FactsLoad = { gathered: Gathered | null; facts: Map<string, Facts>; later: string[] };
type ShadowCheck = (statements: FactsLoad, oneQuery: FactsLoad) => void;

/** A part of Gathered without its functions (the context's `optionalOf`, `cfg.repo`), which each load makes afresh. */
const dataOf = (v: unknown): unknown => (typeof v === "function" ? "function"
  : v !== null && typeof v === "object" && !(v instanceof Map) && !(v instanceof Set) && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).filter(([, x]) => typeof x !== "function")) : v);

/** Throws on the parts of Gathered, and the items' facts, that the two ways load differently. */
export const assertSameLoads: ShadowCheck = (a, b) => {
  // `round` and `triesRows` hold each way's rows themselves.
  const parts = a.gathered && b.gathered ? Object.keys(a.gathered).filter((k) => k !== "round" && k !== "triesRows" && !isDeepStrictEqual(dataOf(a.gathered![k as keyof Gathered]), dataOf(b.gathered![k as keyof Gathered]))) : [];
  const facts = [...new Set([...a.facts.keys(), ...b.facts.keys()])].filter((k) => !isDeepStrictEqual(a.facts.get(k), b.facts.get(k)));
  const later = isDeepStrictEqual(a.later, b.later) ? "-" : `${a.later.join(", ") || "none"} vs ${b.later.join(", ") || "none"}`;
  if ((a.gathered === null) !== (b.gathered === null) || parts.length || facts.length || later !== "-") {
    throw new Error(`facts differ between the loads: gathered ${parts.join(", ") || (a.gathered === null ? "null" : "-")}; facts of ${facts.join(", ") || "-"}; later reads ${later}`);
  }
};

/**
 * The shadow check (tests only): each load reads both ways in one snapshot, hands both to `check` and returns the statements'
 * facts. AUTOCRAFT_FACTS_SHADOW=1 installs the check that throws on any difference; `shadowFacts(null)` removes it.
 */
let shadow: ShadowCheck | null = process.env.AUTOCRAFT_FACTS_SHADOW === "1" ? assertSameLoads : null;
export function shadowFacts(check: ShadowCheck | "throw" | null): void {
  shadow = check === "throw" ? assertSameLoads : check;
}

async function shadowLoad(db: Db, items: ItemKey[], now: string, deps: FactsDeps, check: ShadowCheck): Promise<Map<string, Facts>> {
  return db.read(async () => {
    // The second load routes over the first one's runner snapshot: a step running beside this one may keep a newer snapshot
    // between the two loads (core-route.ts cachedAhead), which is the same code both ways.
    // Each load records the reads it hands to `readLater`, and only the first load's are handed on: the caller gets each read once,
    // as from one load. The check compares the two loads' keys; it cannot compare the reads themselves, which are closures.
    const sink = deps.readLater;
    const load = async (oneQuery: boolean, ahead?: AheadView) => {
      const reads = new Map<string, () => Promise<unknown>>();
      const d = { ...deps, oneQuery, ...(sink ? { readLater: (k: string, read: () => Promise<unknown>) => { if (!reads.has(k)) reads.set(k, read); } } : {}) };
      const got = await gather(db, items, now, d, ahead);
      const loaded: FactsLoad = { gathered: got?.g ?? null, facts: got?.facts ?? new Map(), later: [...reads.keys()].sort() };
      return { loaded, reads };
    };
    const off = await load(false), on = await load(true, off.loaded.gathered?.ahead);
    check(off.loaded, on.loaded);
    if (sink) for (const [k, read] of off.reads) sink(k, read);
    return off.loaded.facts;
  });
}

// ---- gather: every read the facts make ---------------------------------------------------------------------------------------

/**
 * What loadFactsMany reads for `assembleItems`: the rows every item reads (gatherFirst's waves) and, by need key, the reads only some
 * items need (`later`, gather's second stage).
 */
export type Gathered = NonNullable<Awaited<ReturnType<typeof gatherFirst>>>;

/**
 * A read that only some items need, which what was read before decides: the assembly asks for it (`Ask`), gather makes it,
 * and the assembly finds it in Gathered.later by `needKey`.
 */
type Need =
  | { kind: "healthy"; layer: HealthLayer }
  | { kind: "known-build"; repo: string; head: string }
  | { kind: "build-check"; item: ItemKey; head: string }
  | { kind: "ci-run"; item: ItemKey; head: string }
  | { kind: "task"; id: number }
  | { kind: "workflows"; item: ItemKey; head: string; baseRef: string }
  | { kind: "ci-times"; repo: string }
  | { kind: "required"; repo: string }
  | { kind: "no-new"; item: ItemKey; head: string; failing: FailingTest[]; failingChecks: string[]; redMain: FailingTest[] | null }
  | { kind: "triage"; item: ItemKey; sum: Pick<CiFacts, "head" | "state" | "running" | "failingChecks" | "transient">; prFiles: string[] }
  | { kind: "read-error"; repo: string }
  | { kind: "questions"; item: ItemKey }
  | { kind: "from-default"; item: ItemKey; head: string; failing: FailingTest[]; current: string }
  | { kind: "merge-call"; item: ItemKey; started: MergeStarted }
  | { kind: "history"; item: ItemKey };

/** What each kind of need reads. */
type NeedValue = {
  healthy: boolean;
  "known-build": boolean | "unread";
  "build-check": BuildCheck;
  "ci-run": CiRunRow | null;
  task: TaskRecord | null;
  workflows: boolean;
  "ci-times": number[];
  required: (name: string) => boolean;
  "no-new": boolean | "unknown";
  triage: Partial<Pick<CiFacts, "transient" | "flakyTests" | "knownFlakes" | "tests">>;
  "read-error": string | null;
  questions: Question[];
  "from-default": Pick<CiFacts, "fromDefault" | "onDefault">;
  "merge-call": boolean;
  history: Task[];
};

/** The assembly's view of the conditional reads: the value of a need. */
type Ask = <N extends Need>(n: N) => NeedValue[N["kind"]];

/** A need's key: one read per key and load. Per item, the key names the item and its head only, as the rest follows from what was read before. */
function needKey(n: Need): string {
  switch (n.kind) {
    case "healthy": return `healthy:${n.layer}`;
    case "known-build": return `known-build:${n.repo}@${n.head}`;
    case "ci-times": case "required": case "read-error": return `${n.kind}:${n.repo}`;
    case "task": return `task:${n.id}`;
    case "questions": case "merge-call": case "history": return `${n.kind}:${keyOf(n.item)}`;
    case "triage": return `triage:${keyOf(n.item)}@${n.sum.head}`;
    default: return `${n.kind}:${keyOf(n.item)}@${n.head}`;
  }
}

/** Thrown by a recording Ask for a need not read yet: the item's assembly stops there until gather has read it. */
class Missing extends Error {}
const MISSING = new Missing("a conditional read is not gathered yet");

/** An Ask that answers from `got` and records in `needs` the first need it does not hold, then stops the assembly (MISSING). */
const recording = (got: ReadonlyMap<string, unknown>, needs: Map<string, Need>): Ask => (n) => {
  const key = needKey(n);
  if (got.has(key)) return got.get(key) as never;
  needs.set(key, n);
  throw MISSING;
};

/**
 * Reads the facts' rows (gatherFirst), then the conditional reads in rounds: each round assembles the items still missing one
 * (recording which need each stops at) and reads those needs together, batched where a loader takes a set. Gives what it read
 * and the facts the rounds assembled (an item's facts are final in the round it asks for nothing more); null when no item is present.
 */
export async function gather(db: Db, items: ItemKey[], now: string, deps: FactsDeps, ahead?: AheadView): Promise<{ g: Gathered; facts: Map<string, Facts> } | null> {
  const repoReads = loadCache(db);
  const g = await gatherFirst(db, items, now, repoReads, deps.oneQuery === true, { ...deps.kept, ...(ahead ? { ahead } : {}) }, deps.oneQuery ? deps.with : undefined);
  if (!g) return null;
  // A stored reading of a holding review without its id or submission time (one stored before they were kept) gets a live read
  // after the step, which reduces the item again: otherwise nothing reads a PR nobody touches, and its takeover never comes due.
  if (deps.readLater) {
    for (const k of g.present) {
      const row = g.rows.get(keyOf(k))!;
      const c = row.kind === "pr" && g.prs.get(keyOf(k))?.item.head_oid ? takeoverBase(g, k, row) : null;
      if (c?.inWorkflow && c.hours > 0 && c.reviews.length < c.by.length && reviewIdsDue(keyOf(k))) {
        deps.readLater(`review-ids:${keyOf(k)}`, () => { reviewIdsRead(keyOf(k)); return deps.reviewIds(db, k.repo, k.number); });
      }
    }
  }
  const facts = await assembleRounds(g, deps, needReader(db, g, deps, repoReads));
  // Each item's facts can be assembled again in memory after a step's own writes (src/item/apply-plan.ts): of a load of many
  // items (a page of events, src/item/batch.ts) each item's, on the shared reads of the whole load.
  for (const k of g.present) {
    const f = facts.get(keyOf(k));
    if (f) loads.set(f, { g, deps, repoReads, k });
  }
  return { g, facts };
}

/** The facts of `g`'s items, in rounds of conditional reads made with `read`, in present order. */
async function assembleRounds(g: Gathered, deps: FactsDeps, read: (needs: Need[]) => Promise<void>): Promise<Map<string, Facts>> {
  // An item whose assembly asks for nothing it does not hold is complete: its facts stay, and later rounds assemble the rest.
  const done = new Map<string, Facts>();
  for (let pending = g.present; pending.length;) {
    const needs = new Map<string, Need>();
    const missed: ItemKey[] = [];
    for (const [key, f] of assembleItems(g, deps, pending, recording(g.later, needs), (k) => missed.push(k))) done.set(key, f);
    if (!needs.size) break;
    await read([...needs.values()]);
    pending = missed;
  }
  return new Map(g.present.flatMap((k) => (done.has(keyOf(k)) ? [[keyOf(k), done.get(keyOf(k))!] as const] : [])));
}

/** The entries of `m` at `keys`, as a loader given those keys gives them. */
function pickBy<K, V>(m: ReadonlyMap<K, V>, keys: readonly K[]): Map<K, V> {
  const out = new Map<K, V>();
  for (const k of keys) { const v = m.get(k); if (v !== undefined) out.set(k, v); }
  return out;
}
const pick = <V>(m: ReadonlyMap<string, V>, keys: readonly ItemKey[]): Map<string, V> => pickBy(m, keys.map(keyOf));
/** The entries of `m`, keyed `<repo>#<n>@<head>`, of the items `keys`. */
function pickHeads<V>(m: ReadonlyMap<string, V>, keys: readonly ItemKey[]): Map<string, V> {
  const want = new Set(keys.map(keyOf));
  return new Map([...m].filter(([k]) => want.has(k.slice(0, k.lastIndexOf("@")))));
}

/**
 * The conditional rows the round reads for gatherFirst with `oneQuery`, from the per-item rows: the rows of the upstreams and
 * dependants, a red-main branch's default-branch heads and intents, an ejected car and its lines, changes-requested
 * instructions, a car's checks, a no-CI repo's builds; and, for the needs (gather's later stage), where the per-item rows tell
 * an item will ask: an own CI run at a head with checks, a red head's stored failures (and the default branch's heads under the
 * merge rule), the questions behind a restart or a conflict, a full task window's history, the CI times and required checks of
 * a repo with a pending check, the own faults after a try failed on one. A need it does not foresee is read in a round of its own.
 */
function roundAsksOf(o: {
  one: FactsRows; present: ItemKey[]; prKeys: ItemKey[]; upKeys: ItemKey[]; dependentKeys: ItemKey[]; manifestDependentKeys: ItemKey[]; noCi: ReadonlySet<string>;
  releasedAt: string | null; rowOf: (k: ItemKey) => ItemRow; tries: ReadonlyMap<string, Partial<Record<string, { lastFault?: unknown } | undefined>>>;
}): RoundAsks {
  const { one, prKeys, rowOf } = o;
  const headOfPr = (k: ItemKey): string | null => one.prs.get(keyOf(k))?.item.head_oid ?? null;
  const onRed = prKeys.filter((k) => redMainHead(one.prs.get(keyOf(k))?.item.head_ref ?? ""));
  const mainCi = new Set(onRed.map((k) => k.repo));
  const alone: ItemKey[] = [], cars = new Set<number>(), batchPrs: ItemKey[] = [];
  const prHeadFailures: [string, string][] = [], ciRuns: { repo: string; number: number; head: string }[] = [], questions: ItemKey[] = [], history: ItemKey[] = [];
  const ciTimes = new Set<string>(), required = new Set<string>(), jobs: number[] = [];
  for (const k of prKeys) {
    const key = keyOf(k), row = rowOf(k), head = headOfPr(k);
    const m = one.membership.get(key), b = m ? one.batches.get(m.batchId) : undefined;
    if (b?.pr_number != null) batchPrs.push({ repo: b.repo, number: Number(b.pr_number) });
    if (!head) continue;
    const ref = headOf(k.repo, k.number, head), e = one.ejections.get(ref);
    if (e && !ejectionReleased(one.released, ref, e)) { alone.push(k); cars.add(e.car); }
    const stored = one.checks.get(key), atHead = stored?.head_oid === head ? stored : undefined;
    const checks = atHead ? parseStoredChecks(atHead.checks) : [];
    // ownCiOf reads the run only while AutoCraft CI's check fails at the head.
    if (checks.some((c) => c.name === CI_CHECK_NAME && c.state === "failure")) ciRuns.push({ repo: k.repo, number: k.number, head });
    const call = row.mergeStarted?.head === head ? row.mergeStarted.call : null;
    if (call?.by === "job") jobs.push(call.job.id);
    else if (call) cars.add(call.batch);
    if (checks.some((c) => c.state === "failure")) {
      prHeadFailures.push([k.repo, head]);
      if (row.goal === "merge") mainCi.add(k.repo);
    }
    if (!checks.length || checks.some((c) => c.state === "pending")) ciTimes.add(k.repo);
    if (checks.some((c) => c.state === "pending" && (c.status === "running" || c.status === "waiting" || (c.status === "queued" && c.run === undefined)))) required.add(k.repo);
    const conflict = row.mergeRefused?.head === head && row.mergeRefused.conflict?.main !== undefined;
    if (conflict || restartAt(one.effects.get(key) ?? [], head)) questions.push(k);
    if (conflict && (one.tasks.get(key)?.length ?? 0) >= TASK_WINDOW) history.push(k);
  }
  const faulted = [...o.tries.values()].some((t) => Object.values(t).some((x) => x?.lastFault));
  return {
    cards: o.upKeys, itemRows: o.dependentKeys, files: o.manifestDependentKeys, prs: o.manifestDependentKeys,
    mainCi: [...mainCi], applied: onRed.filter((k) => !redIntentOf(rowOf(k))).map((k) => ({ item: k, key: redMainIntentKey(k) })),
    batches: [...cars], eventLines: { items: alone, limit: EJECTED_LINES },
    instructions: { items: prKeys.filter((k) => reviewsOfGate(one.gates.get(keyOf(k))).some((r) => r.state === "CHANGES_REQUESTED")), counts: instructs },
    checks: batchPrs,
    stepTasks: { step: BUILD_CHECK_STEP, items: prKeys.filter((k) => o.noCi.has(k.repo) && rowOf(k).goal === "merge"), perItem: 20 },
    prHeadFailures, ciRuns, questions, history, ciTimes: [...ciTimes], required: [...required], jobs,
    ...(faulted ? { ownFault: { after: o.releasedAt } } : {}),
  };
}

/** The facts rows of `keys` (one chunk) the context statement carried (FactsContext.carried). */
function carriedRows(keys: readonly ItemKey[], carried: Readonly<Record<string, unknown>>): FactsRows {
  const out = emptyFactsRows();
  addFactsRows(out, keys, (name) => carried[name]);
  return out;
}

/**
 * The waves of reads every item makes, by kind of fact for all items at once; null when none of `items` is present. `givenAhead`:
 * the runner snapshot to route over instead of reading one (the shadow check's second load). `withRead`: FactsDeps.with.
 */
async function gatherFirst(db: Db, items: ItemKey[], now: string, repoReads: RepoReads, oneQuery = false, given: NonNullable<FactsDeps["kept"]> = {}, withRead?: WithRead) {
  const nowMs = Date.parse(now);
  const uniq = [...new Map(items.map((k) => [keyOf(k), k])).values()];
  const repoNames = [...new Set(uniq.map((k) => k.repo))];

  // Wave 1: the rows and what every item reads. The repo-wide rows come from the facts context (src/item/facts-context.ts); the
  // repo-wide reads `shared` names are read once per merge pass (src/item/pass-reads.ts).
  const mergedSince = (l: Map<string, LimitRow>): string | null => ((l.get("merge")?.perDay ?? null) === null ? null : maxIso(dayStartOf(now), l.get("merge")?.resetAt) ?? dayStartOf(now));
  // With `oneQuery` the per-item rows come as one set of columns (factsColumns), each map narrowed to the keys its loader takes.
  const unless = <T>(read: () => Promise<T>): Promise<T | null> => (oneQuery ? Promise.resolve(null) : read());
  // The runner routing view, the environments and the workspace slot use, where waves 2 and 3 read them as kept reads, come in
  // the context statement.
  const fresh = new Set(withRead?.fresh ?? []);
  const fold = { nowMs, route: fresh.has("route") || (!given.ahead && !given.view && !cachedAhead(db, nowMs)), envs: fresh.has("envs") || !given.envs, pool: !given.pool, fresh: [...fresh] };
  const withCarry = Object.fromEntries(Object.entries(withRead?.carry ?? {}).map(([name, col]) => [`with_${name}`, col]));
  // Up to FACTS_CHUNK items, the context statement carries those columns; more are read by loadFactsRows, a statement per chunk.
  // The conditional rows the items ask for come in further statements (loadFactsRound).
  const carried = oneQuery && uniq.length <= FACTS_CHUNK;
  const [many, rows0, ctx, latestMain0, live0, noCi0, links0, repoDeps0] = await db.together(() => Promise.all([
    oneQuery && !carried ? loadFactsRows(db, uniq, { taskWindow: TASK_WINDOW }) : Promise.resolve(null),
    unless(() => loadItemRows(db, uniq)),
    loadFactsContext(db, { limitDefaults: MERGE_LIMIT_DEFAULTS, mergedSince, named: { repos: repoNames, settings: factSettings(repoNames) }, fold, carry: { ...(carried ? factsColumns(db, uniq, { taskWindow: TASK_WINDOW }) : {}), ...withCarry } }),
    unless(() => loadLatestMainHeads(db, repoNames)), unless(() => liveTasksMany(db, uniq)), unless(() => shared.noCi(db, repoNames)), unless(() => loadLinks(db, uniq)), unless(() => shared.repoDeps(db, repoNames)),
  ]));
  const one = many ?? (carried ? carriedRows(uniq, ctx.carried) : null);
  // What the caller read in the statement (FactsDeps.with): its columns, and the kept reads read afresh.
  const withOut: WithRows | null = !withRead ? null : {
    rows: Object.fromEntries(Object.keys(withRead.carry).map((name) => [name, ctx.carried[`with_${name}`]])),
    route: fresh.has("route") ? (await ctx.folded.route?.value as RouteView | undefined) ?? null : null,
    envs: fresh.has("envs") ? (await ctx.folded.envs?.value as EnvRecord[] | undefined) ?? null : null,
  };
  const rows = one?.rows ?? rows0!, latestMain = one?.latestMain ?? latestMain0!, live = one?.live ?? live0!, links = one?.links ?? links0!;
  // reposWithNoCi of the statement's signals: a repo whose CI is AutoCraft's own has CI.
  const noCi = noCi0 ?? new Set([...one!.ciSignals].filter(([r, s]) => s.noCi && ctx.config.repo(r).ci !== "autocraft").map(([r]) => r));
  const repoDeps = repoDeps0 ?? one!.repoDeps;
  const tracked = only(ctx.tracked, repoNames), repoRows = only(ctx.repos, repoNames.filter((r) => tracked.has(r)));
  const optionalOf = optionalChecksFrom(ctx.settings), trips = ctx.trips, limits = ctx.limits, cfg = ctx.config;
  // Inside a write the context holds the items' repos only: a link or pin that names another one reads it.
  const reposNamed = (names: string[]): Promise<ReadonlyMap<string, { visibility: string | null }>> =>
    ctx.inWrite && names.some((n) => !repoNames.includes(n)) ? loadRepos(db, { names, all: true }) : Promise.resolve(only(ctx.repos, names));
  const depRepos = new Set(repoDeps.map((d) => d.repo));
  const basePins = new Map<string, DepPin[]>();
  for (const d of repoDeps) basePins.set(d.repo, [...(basePins.get(d.repo) ?? []), ...d.pins]);
  const depSlugs = await slugsOf(uniq.map((k) => k.repo));
  const present = uniq.filter((k) => rows.has(keyOf(k)) && tracked.has(k.repo));
  if (!present.length) return null;
  const rowOf = (k: ItemKey): ItemRow => rows.get(keyOf(k))!;
  const prKeys = present.filter((k) => rowOf(k).kind === "pr");
  const issueKeys = present.filter((k) => rowOf(k).kind === "issue");
  const implKeys = issueKeys.flatMap((k) => { const n = rowOf(k).prNumber; return n === null ? [] : [{ repo: k.repo, number: n }]; });
  const permPairs = present.flatMap((k) => { const as = runsAs(rowOf(k)); return as ? [{ login: as, repo: k.repo }] : []; });
  // The upstream pull requests of live and requested autorepins (design 7.1), as their tasks name them.
  const repinOf = new Map(present.map((k) => [keyOf(k), repinsOf([...(live.get(keyOf(k)) ?? []), ...rowOf(k).requests])]));
  // What the items wait on (found links, less what a person ignored) and the items that wait on them.
  const foundOf = (k: ItemKey): ItemLink[] => foundLinks(links, k, rowOf(k));
  const dependentKeys = [...new Map(present.flatMap((k) => (links.to.get(keyOf(k)) ?? []).filter((l) => l.source !== "command").map((l) => [keyOf(l.item), l.item] as const))).values()];
  // The dependants that reach an item through a manifest link: one whose head only inherits its pins waits on nothing there.
  const manifestDependentKeys = [...new Map(present.flatMap((k) => (links.to.get(keyOf(k)) ?? []).filter((l) => l.source === "manifest").map((l) => [keyOf(l.item), l.item] as const))).values()];
  // The other repos the links name: an item of one that is not public is shown without its name.
  const linkRepos = [...new Set(present.flatMap((k) => [...(links.from.get(keyOf(k)) ?? []).map((l) => l.on.repo), ...(links.to.get(keyOf(k)) ?? []).map((l) => l.item.repo), ...afterOf(rowOf(k)).map((on) => on.repo)]))];
  const upKeys = [...new Map([
    ...[...repinOf.values()].flat().map((r) => [keyOf(r.upstream), r.upstream] as const),
    ...present.flatMap((k) => foundOf(k).map((l) => [keyOf(l.on), l.on] as const)),
    ...present.flatMap((k) => afterOf(rowOf(k)).map((on) => [keyOf(on), on] as const)),
  ]).values()];
  // What holds an item's work: its text's `Depends on` links and a person's `after` (WaitLink.hold).
  const holdsWork = (k: ItemKey): boolean => afterOf(rowOf(k)).length > 0 || foundOf(k).some((l) => l.hold);
  // A cycle of waits is followed only for a PR with goal merge that waits on a link, or a started item whose work a dependency
  // holds; the wait graph is read once for all of them.
  const cycleCandidates = present.some((k) => (rowOf(k).kind === "pr" && rowOf(k).goal === "merge" && foundOf(k).length > 0) || (rowOf(k).goal !== null && holdsWork(k)));
  const mergeLimit = limits.get("merge")?.perDay ?? null;
  // Failed tries of AutoCraft's own fault count only under the code they failed on: new code's release of own faults ends them.
  // The layers' stored health checks: a pass after a task's last infra failure ends its infra wait (next.ts queuedHold).
  const coreHealth = coreHealthOf(cfg.coreHealth);
  const releasedAt = coreHealth.releasedAt ?? null;
  const layerChecks = coreHealth.layers;
  // With `oneQuery` the conditional rows the items need, as far as the per-item rows tell, come in one more statement (the round).
  const tries1 = one ? triesOfMany(one.tries, present.map((k) => ({ item: k, head: rowOf(k).kind === "pr" ? one.prs.get(keyOf(k))?.item.head_oid ?? null : null, since: rowOf(k).triesSince })), releasedAt) : null;
  const asks = one ? roundAsksOf({ one, present, prKeys, upKeys, dependentKeys, manifestDependentKeys, noCi, releasedAt, rowOf, tries: tries1! }) : null;

  // Wave 2: the mirror, the item's own records, merge state and resources. The runner routing reads no started work: it
  // routes by the row's approver and starter.
  const [prs, issues, impls, upstreams0, checks, commits, files, made, approvals, batches, perms, ahead, envs, merged, openQuestions, ownTasks, ownEffects, reads, quiet, dependents0, dependentFiles0, dependentPrs0, prDeps, waitGraph, linkRepoRows, gates, settled, round] = await db.together(() => Promise.all([
    one ? pick(one.prs, prKeys) : loadPrMirror(db, prKeys), one ? pick(one.cards, issueKeys) : loadItems(db, issueKeys, "card"), one ? pick(one.impls, implKeys) : loadItems(db, implKeys, "ref"),
    asks ? Promise.resolve(null) : loadItems(db, upKeys, "card"), one ? pick(one.checks, prKeys) : loadChecks(db, prKeys), one ? pick(one.commits, prKeys) : loadCommits(db, prKeys), one ? pick(one.files, prKeys) : loadFiles(db, prKeys),
    one ? pick(one.made, prKeys) : loadMadePushes(db, prKeys), one ? pickHeads(one.approvals, prKeys) : loadRunApprovals(db, prKeys), one ? pick(one.membership, prKeys) : loadBatchMembership(db, prKeys),
    one ? pickBy(one.perms, permPairs.map((p) => permKey(p.login, p.repo))) : loadPermissions(db, permPairs),
    given.ahead ?? cachedAhead(db, nowMs) ?? (given.view ? Promise.resolve(given.view) : keptRead(db, ctx, "route", nowMs, () => loadRouteView(db, nowMs))).then((view): AheadView => ({ view, order: [] })),
    given.envs ?? keptRead(db, ctx, "envs", nowMs, () => loadEnvs(db, { enabled: true, nowMs })),
    Promise.resolve(ctx.merged),
    one ? pick(one.questions, present) : openQuestionsOf(db, present), one ? pick(one.tasks, present) : tasksOfMany(db, present, { limit: TASK_WINDOW }), one ? pick(one.effects, present) : effectsOfMany(db, present),
    one ? pick(one.reads, prKeys) : loadItemReads(db, prKeys),
    one ? new Set(prKeys.map(keyOf).filter((r) => one.quiet.has(r))) : prKeys.length ? loadQuiet(db, prKeys.map(keyOf)) : Promise.resolve(new Set<string>()),
    dependentKeys.length && !asks ? loadItemRows(db, dependentKeys) : Promise.resolve(new Map<string, ItemRow>()),
    manifestDependentKeys.length && !asks ? loadFiles(db, manifestDependentKeys) : Promise.resolve(new Map<string, FileRow[]>()),
    manifestDependentKeys.length && !asks ? loadItems(db, manifestDependentKeys, "pr") : Promise.resolve(new Map<string, ItemOf<"pr">>()),
    one ? pick(one.prDeps, prKeys) : loadPrDeps(db, prKeys),
    cycleCandidates ? loadWaitGraph(db) : Promise.resolve([] as WaitEdge[]),
    reposNamed(linkRepos),
    one ? pick(one.gates, prKeys) : loadGates(db, prKeys),
    // An issue classified as a bug is investigated (IssueFacts.investigates): the current run's settled labels, as the auto rule reads them.
    !issueKeys.length ? Promise.resolve(new Map<string, Settled>()) : one ? pick(one.settled, issueKeys) : classifyRun(db).then((run) => loadSettled(db, issueKeys, run)),
    asks && roundAsks(asks) ? loadFactsRound(db, asks) : Promise.resolve(null),
  ]));
  const upstreams = upstreams0 ?? pick(round?.cards ?? new Map(), upKeys);
  const dependents = round ? pick(round.itemRows, dependentKeys) : dependents0, dependentFiles = round ? pick(round.files, manifestDependentKeys) : dependentFiles0;
  const dependentPrs = round ? pick(round.prs, manifestDependentKeys) : dependentPrs0;
  repoReads.round = round;
  // The repos of the head pins not known to be on their default branch are named too (LinkFacts.offDefault); their rows can
  // only be read once the pins are.
  const pinRepos = [...new Set([...prDeps.values()].flatMap((d) => d.pins.flatMap((p) => (p.onDefault && p.onDefault.on !== true && !linkRepoRows.has(p.onDefault.upstream) ? [p.onDefault.upstream] : []))))];
  const namedRepoRows = pinRepos.length ? new Map([...linkRepoRows, ...(await reposNamed(pinRepos))]) : linkRepoRows;

  // Wave 3: comments by each item's own author, the batches and the car below, a red-main PR's targets, tries.
  const authorOf = new Map<string, string>();
  for (const k of prKeys) { const a = prAuthor(rowOf(k), prs.get(keyOf(k))?.item.author); if (a) authorOf.set(keyOf(k), a); }
  for (const k of issueKeys) { const a = issues.get(keyOf(k))?.author; if (a) authorOf.set(keyOf(k), a); }
  const authored = present.flatMap((k) => { const author = authorOf.get(keyOf(k)); return author ? [{ repo: k.repo, number: k.number, author }] : []; });
  // Only repos with a PR on a red-main branch name read their red-main state; the branch name alone proves nothing.
  const onRedBranch = prKeys.filter((k) => redMainHead(prs.get(keyOf(k))?.item.head_ref ?? ""));
  const redRepos = [...new Set(onRedBranch.map((k) => k.repo))];
  const redStates = new Map(await db.together(() => Promise.all(redRepos.map(async (r) => [r, (await repoReads.red(r)).pr] as const))));
  const applied = (k: ItemKey): Promise<boolean> => (round?.asked.has(`applied:${keyOf(k)}:${redMainIntentKey(k)}`) ? Promise.resolve(round.applied.has(`${keyOf(k)}:${redMainIntentKey(k)}`)) : eventApplied(db, k, redMainIntentKey(k)));
  const intents = new Set(await db.together(() => Promise.all(onRedBranch.map(async (k) => (redIntentOf(rowOf(k)) || (await applied(k)) ? [keyOf(k)] : []))).then((xs) => xs.flat())));
  const redHeads = redMainPrs(prKeys.flatMap((k) => { const it = prs.get(keyOf(k))?.item; return it ? [{ item: k, headRef: it.head_ref, headRepo: it.head_repo, intent: intents.has(keyOf(k)) }] : []; }),
    redStates, cfg.pipelineLogin);
  const headOfItem = (k: ItemKey): string | null => (rowOf(k).kind === "pr" ? prs.get(keyOf(k))?.item.head_oid ?? null : null);
  // The surge breaker pauses automatic work on outside authors' items only: who is outside is read only while it is tripped.
  const surgeOn = trips.has(OUTSIDE_SURGE_KEY);
  // A red-main PR's targets follow the default branch: while it is red, the failures stored for its settled red head; else
  // (or while that head's are unread) those of the head the branch was cut from.
  const mainNows = new Map(await db.together(() => Promise.all(redRepos.map(async (r) => [r, mainNowOf(await repoReads.heads(r), nowMs)] as const))));
  const targetHeads = new Map<string, string[]>([...redHeads].map(([key, cut]) => {
    const now = mainNows.get(key.slice(0, key.lastIndexOf("#")));
    return [key, now?.red && now.at && now.at !== cut ? [now.at, cut] : [cut]];
  }));
  const prHeads = prKeys.flatMap((k) => { const head = headOfItem(k); return head ? [{ ...k, head }] : []; });
  // The targets' stored failures follow from the red-main state: with `oneQuery`, one more statement while a PR has targets.
  const targetShas = [...targetHeads].flatMap(([key, shas]) => shas.map((sha) => [key.slice(0, key.lastIndexOf("#")), sha] as const));
  if (round && targetShas.length) await loadFactsRound(db, { mainFailures: targetShas }, round);
  const mainFailuresOf = (repo: string, sha: string): Promise<MainFailures | null> =>
    (round?.asked.has(`mainFailures:${repo}@${sha}`) ? Promise.resolve(round.mainFailures.get(`${repo}@${sha}`) ?? null) : loadMainFailures(db, repo, sha));
  const [commentStats, batchRows, mainFails, triesRows, outside, pool, landings, identity, ejections, released, selfLogins] = await db.together(() => Promise.all([
    one ? pickBy(new Map(authored.flatMap((a) => { const st = one.comments.get(keyOf(a))?.get(a.author); return st ? [[keyOf(a), st] as const] : []; })), authored.map(keyOf))
      : loadAuthorCommentStats(db, authored),
    one ? pickBy(one.batches, [...new Set([...batches.values()].map((b) => b.batchId))]) : loadBatches(db, [...new Set([...batches.values()].map((b) => b.batchId))]),
    Promise.all([...targetHeads].map(async ([key, shas]) => {
      for (const sha of shas) {
        const f = await mainFailuresOf(key.slice(0, key.lastIndexOf("#")), sha);
        if (f?.state === "read") return [key, f] as const;
      }
      return [key, null] as const;
    })).then((xs) => new Map(xs)),
    one ? Promise.resolve(one.tries) : triesRowsMany(db, present.map((k) => ({ item: k, head: headOfItem(k), since: rowOf(k).triesSince }))),
    surgeOn ? outsideItems(db, present.filter((k) => automatic(rowOf(k)))) : Promise.resolve(new Set<string>()),
    given.pool ?? keptRead(db, ctx, "pool", nowMs, () => workspacePool(db, envs, nowMs, ctx.slotUse ?? undefined)),
    one ? landingFrom(one.landing.refusals, one.landing.resolutions, prHeads) : loadLanding(db, prHeads),
    Promise.resolve(prKeys.length ? identityOf(ctx.settings.get(GITHUB_IDENTITY_KEY)) : null),
    one ? pickBy(one.ejections, prHeads.map((h) => headOf(h.repo, h.number, h.head))) : loadEjectionsAt(db, prHeads),
    one ? pickHeads(one.released, prKeys) : loadReleasedHeads(db, prKeys),
    Promise.resolve(prKeys.length ? ownLoginsOf(cfg, ctx.appSlug) : new Set<string>()),
  ]));
  const tries = tries1 ?? triesOfMany(triesRows, present.map((k) => ({ item: k, head: headOfItem(k), since: rowOf(k).triesSince })), releasedAt);
  // The car the train ejected this PR from at its head as a culprit, unless set aside (`batch-again`) at or after that ejection: a
  // set-aside covers only the ejections made before it, so a second ejection at the same head holds the PR again.
  const aloneOf = new Map<string, { item: ItemKey; car: number; reason: string | null }>();
  for (const k of prKeys) {
    const head = headOfItem(k);
    if (!head) continue;
    const ref = headOf(k.repo, k.number, head), e = ejections.get(ref);
    if (e && !ejectionReleased(released, ref, e)) aloneOf.set(keyOf(k), { item: k, car: e.car, reason: e.reason });
  }
  const cars = [...new Set([...aloneOf.values()].map((a) => a.car))];
  const aloneBatches = !aloneOf.size ? new Map<number, never>() : round && cars.every((c) => round.asked.has(`batches:${c}`)) ? pickBy(round.batches, cars) : await loadBatches(db, cars);
  // The tests the ejected event names, from the item's newest history lines.
  const ejectedLines = new Map(await db.together(() => Promise.all([...aloneOf].map(async ([key, a]) => [key, round?.asked.has(`eventLines:${key}`) ? round.eventLines.get(key) ?? [] : await eventLines(db, a.item, { limit: EJECTED_LINES })] as const))));
  // A writer's changes-requested review (src/merge/changes-requested.ts): where one requests changes, each person's instructions
  // on the item are read too.
  const crKeys = prKeys.filter((k) => reviewsOfGate(gates.get(keyOf(k))).some((r) => r.state === "CHANGES_REQUESTED"));
  const instructions = !crKeys.length ? new Map<string, never>() : round && crKeys.every((k) => round.asked.has(`instructions:${keyOf(k)}`)) ? pick(round.instructions, crKeys) : await latestInstructions(db, crKeys, instructs);
  const batchPrs = [...batchRows.values()].flatMap((b) => (b.pr_number == null ? [] : [{ repo: b.repo, number: b.pr_number }]));
  const batchChecks = !batchPrs.length ? new Map<string, never>() : round && batchPrs.every((k) => round.asked.has(`checks:${keyOf(k)}`)) ? pick(round.checks, batchPrs) : await loadChecks(db, batchPrs);

  // A repo with no CI: AutoCraft's build and test is the check of a merge-goal PR head that has no GitHub check (design Q5).
  const noCiKeys = prKeys.filter((k) => noCi.has(k.repo) && rowOf(k).goal === "merge");
  const builds = !noCiKeys.length ? new Map<string, TaskRecord[]>() : round && noCiKeys.every((k) => round.asked.has(`stepTasks:${keyOf(k)}`)) ? pick(round.stepTasks, noCiKeys) : await loadStepTasks(db, BUILD_CHECK_STEP, noCiKeys);
  const mergeLimitHit = mergeLimit !== null && merged !== null && merged >= mergeLimit ? { until: nextDayOf(now) } : null;

  return {
    now, nowMs, present, rows, tracked, repoRows, latestMain, live, optionalOf, noCi, trips, cfg, links, depRepos, basePins, depSlugs, repinOf,
    prs, issues, impls, upstreams, checks, commits, files, made, approvals, batches, perms, ahead, envs, mergeLimitHit, openQuestions, ownTasks, ownEffects,
    reads, quiet, dependents, dependentFiles, dependentPrs, prDeps, waitGraph, namedRepoRows, gates, settled,
    redHeads, mainNows, releasedAt, layerChecks, commentStats, batchRows, mainFails, tries, triesRows, outside, pool, landings, identity, selfLogins,
    aloneOf, aloneBatches, ejectedLines, instructions, batchChecks, builds,
    /** With `oneQuery`: the rows the rounds read, which answer the conditional reads (not compared by the shadow check). */
    round,
    /** What the caller read in the load's statement (FactsDeps.with); null without it. */
    withRead: withOut,
    /** The conditional reads, by needKey. */
    later: new Map<string, unknown>(),
  };
}

/**
 * Makes gather's conditional reads into `g.later`: the CI runs and their tasks in one statement each, the database reads together,
 * the ones that call git or GitHub one at a time after them.
 */
function needReader(db: Db, g: Gathered, deps: FactsDeps, repoReads: RepoReads): (needs: Need[]) => Promise<void> {
  const deferred = deps.readLater !== undefined && db.inTransaction();
  const manifests = new Map<string, Promise<string>>();
  const manifestOf = (repo: string): Promise<string> => manifests.get(repo) ?? manifests.set(repo, repoToolchain(db, repo).then((c) => buildManifestOf(c.toolchain))).get(repo)!;
  // The repos' failed CI reads (core pass faults), read once and only when a head is unread.
  let ciFaults: Promise<Map<string, string>> | undefined;
  // With `oneQuery` the needs' database reads come from the round's rows (gather's statement, and one more per round of needs for
  // what it did not foresee); the layers' health comes from the context's core health, as storedLayerHealthy reads it.
  const oneQuery = deps.oneQuery === true, ownHealth = oneQuery && deps.layerHealthy === realLayerHealthy;
  const asked = (set: string, key: string): boolean => g.round?.asked.has(`${set}:${key}`) === true;
  const stored: StoredReads = {
    ...(oneQuery ? {
      prHead: (repo: string, head: string) => (asked("prHeadFailures", `${repo}@${head}`) ? g.round!.prHeadFailures.get(`${repo}@${head}`) ?? null : undefined),
      latestMain: (repo: string) => g.latestMain.get(repo) ?? null,
    } : {}),
    mainView: (repo) => repoReads.view(repo),
  };
  /** What a round reads for `needs` that the rows read so far do not answer. */
  const missing = (needs: readonly Need[]): RoundAsks => {
    const a = { ciRuns: [] as { repo: string; number: number; head: string }[], tasks: [] as number[], questions: [] as ItemKey[], history: [] as ItemKey[], ciTimes: [] as string[], required: [] as string[], prHeadFailures: [] as [string, string][], mainCi: [] as string[], jobs: [] as number[], batches: [] as number[] };
    let fault = false;
    for (const n of needs) {
      if (n.kind === "healthy" && n.layer === "harness" && ownHealth && g.round?.ownFault == null) fault = true;
      else if (n.kind === "ci-run" && !asked("ciRuns", `${keyOf(n.item)}@${n.head}`)) a.ciRuns.push({ repo: n.item.repo, number: n.item.number, head: n.head });
      else if (n.kind === "task" && !asked("tasks", String(n.id))) a.tasks.push(n.id);
      else if ((n.kind === "questions" || n.kind === "history") && !asked(n.kind, keyOf(n.item))) a[n.kind].push(n.item);
      else if (n.kind === "ci-times" && !asked("ciTimes", n.repo)) a.ciTimes.push(n.repo);
      else if (n.kind === "merge-call" && n.started.call.by === "job" && !asked("jobs", String(n.started.call.job.id))) a.jobs.push(n.started.call.job.id);
      else if (n.kind === "merge-call" && n.started.call.by !== "job" && !asked("batches", String(n.started.call.batch))) a.batches.push(n.started.call.batch);
      else if (n.kind === "required" && !recalledRequired(n.repo) && !asked("required", n.repo)) a.required.push(n.repo);
      else if (n.kind === "no-new" || n.kind === "triage" || n.kind === "from-default") {
        const head = n.kind === "triage" ? n.sum.head : n.head;
        if (!asked("prHeadFailures", `${n.item.repo}@${head}`)) a.prHeadFailures.push([n.item.repo, head]);
        if (n.kind === "from-default" && !asked("mainCi", n.item.repo)) a.mainCi.push(n.item.repo);
      }
    }
    return { ...a, ...(fault ? { ownFault: { after: g.releasedAt } } : {}) };
  };
  const one = async (n: Need): Promise<unknown> => {
    switch (n.kind) {
      case "healthy":
        if (ownHealth && n.layer !== "harness") return g.layerChecks[n.layer]?.healthy ?? true;
        if (ownHealth && g.round?.ownFault != null) return !g.round.ownFault;
        return await deps.layerHealthy(n.layer, db);
      case "known-build": {
        const manifest = await manifestOf(n.repo);
        const hit = knownBuildCache.get(`${n.repo}@${n.head}:${manifest}`);
        if (hit !== undefined) return hit;
        if (deferred) { deps.readLater!(`known-build:${n.repo}@${n.head}:${manifest}`, () => readKnownBuildInto(deps.knownBuild, n.repo, n.head, manifest)); return "unread"; }
        return (await readKnownBuildInto(deps.knownBuild, n.repo, n.head, manifest)) ?? "unread";
      }
      case "build-check": {
        const key = keyOf(n.item);
        return await buildCheckOf(db, { head: n.head, builds: g.builds.get(key) ?? [], effects: g.ownEffects.get(key) ?? [], made: g.made.get(key) ?? [], tasks: g.ownTasks.get(key) ?? [] });
      }
      case "workflows": {
        const key = keyOf(n.item), tasks = g.ownTasks.get(key) ?? [];
        return await workflowsSinceSeen(deps.ownDiffs, { row: g.rows.get(key)!, head: n.head, baseRef: n.baseRef, edges: ownEdges(g.made.get(key) ?? [], tasks), tasks },
          deferred ? (read) => deps.readLater!(`workflows:${key}@${n.head}`, read) : undefined);
      }
      case "ci-times": return asked("ciTimes", n.repo) ? g.round!.ciTimes.get(n.repo) ?? [] : await ciTimesMsOf(db, n.repo);
      case "required": {
        // The checks the default branch requires: the merge train's reading of its rules, else what its recent cars stored, else the gate checks.
        const rules = recalledRequired(n.repo)?.names;
        if (rules) return (name: string) => rules.has(name);
        const cars = asked("required", n.repo) ? g.round!.required.get(n.repo) ?? new Set<string>() : await loadRequiredCheckNames(db, n.repo);
        return cars.size ? (name: string) => cars.has(name) : (name: string) => GATE_CHECK.test(name);
      }
      case "no-new": {
        const { item: { repo }, head, failing, failingChecks, redMain } = n;
        return await noNew(db, repo, head, failing, failingChecks, redMain, deps.readHead, {
          ...(deferred ? { given: deps.headRead, missed: () => deps.readLater!(`logs:${headReadKey(repo, head)}`, () => noNew(db, repo, head, failing, failingChecks, redMain, deps.readHead)) } : {}),
          stored,
        });
      }
      case "triage": return await triageAt(db, n.item.repo, n.sum, n.prFiles, { ...(oneQuery ? { stored, config: g.cfg } : {}), flakes: repoReads.flakes });
      case "read-error":
        return (await (ciFaults ??= loadPassFaults(db).then((fs) => new Map(fs.filter((p) => p.pass === "ci").map((p) => [p.repo, p.error]))))).get(n.repo) ?? null;
      case "questions": return asked("questions", keyOf(n.item)) ? g.round!.questions.get(keyOf(n.item)) ?? [] : await questionsOf(db, n.item);
      case "from-default":
        return await fromDefault(db, repoReads, n.item, n.head, n.failing, n.current, g.nowMs, deps,
          deferred ? (read) => deps.readLater!(`tested:${keyOf(n.item)}@${n.head}`, read) : undefined, stored);
      case "merge-call": {
        const call = n.started.call;
        if (call.by === "job" && asked("jobs", String(call.job.id))) return mergeCallLiveOf(n.started, g.round!.jobs.get(call.job.id), undefined);
        if (call.by !== "job" && asked("batches", String(call.batch))) return mergeCallLiveOf(n.started, undefined, g.round!.batches.get(call.batch));
        return await mergeCallLive(db, n.started);
      }
      case "history": return asked("history", keyOf(n.item)) ? g.round!.history.get(keyOf(n.item)) ?? [] : await tasksOf(db, n.item);
      case "ci-run": case "task": return await ciNeed(db, n, (l) => deps.layerHealthy(l, db));
    }
  };
  return async (needs) => {
    if (oneQuery) {
      const more = missing(needs);
      if (roundAsks(more)) repoReads.round = g.round = await loadFactsRound(db, more, g.round ?? emptyRound());
      for (const n of needs) {
        if (n.kind === "ci-run") g.later.set(needKey(n), g.round!.ciRuns.get(`${keyOf(n.item)}@${n.head}`) ?? null);
        if (n.kind === "task") g.later.set(needKey(n), g.round!.tasks.get(n.id) ?? null);
      }
    }
    const runs = oneQuery ? [] : needs.flatMap((n) => (n.kind === "ci-run" ? [{ n, at: { repo: n.item.repo, number: n.item.number, head: n.head } }] : []));
    const ids = oneQuery ? [] : needs.flatMap((n) => (n.kind === "task" ? [n.id] : []));
    // Reads that call git or GitHub (unless deferred to after the commit) run one at a time after the wave, as the per-item loop
    // did: an outside call inside a wave is a fault, and a failed read stops the ones not started.
    const live = (n: Need): boolean => !deferred && (n.kind === "workflows" || n.kind === "from-default" || n.kind === "no-new" || n.kind === "known-build");
    const rest = needs.filter((n) => n.kind !== "ci-run" && n.kind !== "task" && !live(n));
    await db.together(() => Promise.all([
      runs.length ? loadCiRunsAt(db, runs.map((r) => r.at)).then((m) => { for (const r of runs) g.later.set(needKey(r.n), m.get(ciRunKey(r.at)) ?? null); }) : null,
      ids.length ? loadTasks(db, ids).then((m) => { for (const id of ids) g.later.set(needKey({ kind: "task", id }), m.get(id) ?? null); }) : null,
      ...rest.map(async (n) => { g.later.set(needKey(n), await one(n)); }),
    ]));
    // The comparisons with the default branch read each repo's view once, for every repo in one round trip.
    const compared = needs.flatMap((n) => (live(n) && (n.kind === "no-new" || n.kind === "from-default") ? [n.item.repo] : []));
    if (compared.length) await repoReads.views(compared);
    for (const n of needs) if (live(n)) g.later.set(needKey(n), await one(n));
  };
}

/** The reads AutoCraft CI's facts at a head need (ownCiOf), one at a time. */
async function ciNeed(db: Db, n: Need, healthy: (l: HealthLayer) => Promise<boolean>): Promise<unknown> {
  if (n.kind === "healthy") return await healthy(n.layer);
  if (n.kind === "ci-run") { const at = { repo: n.item.repo, number: n.item.number, head: n.head }; return (await loadCiRunsAt(db, [at])).get(ciRunKey(at)) ?? null; }
  if (n.kind === "task") return (await loadTasks(db, [n.id])).get(n.id) ?? null;
  throw new Error(`facts: ${n.kind} is not a CI read`);
}

/** Runs `fn` until it asks for nothing it does not hold, reading each need it stops at with `read`: one item's reads outside gather. */
async function resolving<T>(fn: (ask: Ask) => T, read: (n: Need) => Promise<unknown>): Promise<T> {
  const got = new Map<string, unknown>();
  for (;;) {
    const needs = new Map<string, Need>();
    try { return fn(recording(got, needs)); } catch (e) { if (e !== MISSING) throw e; }
    for (const [key, n] of needs) got.set(key, await read(n));
  }
}

// ---- assemble: the facts from what gather read --------------------------------------------------------------------------------

/** What waits on an item: its found links, less what a person ignored. */
const foundLinks = (links: { from: ReadonlyMap<string, ItemLink[]> }, k: ItemKey, row: ItemRow): ItemLink[] =>
  (links.from.get(keyOf(k)) ?? []).filter((l) => l.source !== "command" && !linkIgnored(row.ignored, l));
/** The items a person's `after` holds the item behind, less those they ignored. */
const afterOf = (row: ItemRow): ItemKey[] => (row.after ?? []).filter((on) => !row.ignored.some((x) => x.item && keyOf(x.item) === keyOf(on)));
/** The PR's writer reviews in the newest stored reading (src/merge/changes-requested.ts). */
const reviewsOfGate = (gate: { reviews: string | null } | undefined): WriterReview[] => {
  try { return JSON.parse(gate?.reviews ?? "[]") as WriterReview[]; } catch { return []; }
};

/**
 * A writer's changes-requested review (src/merge/changes-requested.ts) from the newest stored reading of the PR's writer reviews
 * and each person's instructions on the item: who holds it, the standing reviews, whether the item is in the workflow (a person
 * started or approved it, or the automatic rule took it up in a repo whose switch is on) and the repo's takeover hours. Null
 * when no review holds the PR.
 */
function takeoverBase(g: Gathered, k: ItemKey, row: ItemRow): { by: ReturnType<typeof heldBy>; reviews: ReturnType<typeof standingReviews>; inWorkflow: boolean; hours: number } | null {
  const instructed = instructionsOf(g.instructions.get(keyOf(k)), row);
  const all = reviewsOfGate(g.gates.get(keyOf(k)));
  const by = heldBy(all, instructed);
  if (!by.length) return null;
  return { by, reviews: standingReviews(all, instructed), inWorkflow: startedByPerson(row) || (automatic(row) && (g.tracked.get(k.repo)?.on ?? false)), hours: g.cfg.repo(k.repo).reviewTakeoverHours };
}

/**
 * The facts of `keys` (present items of `g`), with the conditional reads from `ask`. With `missed`, an item whose assembly
 * stops at a need not read yet (MISSING) is left out and handed to it.
 */
function assembleItems(g: Gathered, deps: FactsDeps, keys: readonly ItemKey[], ask: Ask, missed?: (k: ItemKey) => void): Map<string, Facts> {
  const {
    now, nowMs, rows, tracked, repoRows, latestMain, live, optionalOf, noCi, trips, cfg, links, depRepos, basePins, depSlugs, repinOf, prs, issues, impls, upstreams,
    checks, commits, files, made, approvals, batches, perms, ahead, envs, mergeLimitHit, openQuestions, ownTasks, ownEffects, reads, quiet, dependents, dependentFiles,
    dependentPrs, prDeps, waitGraph, namedRepoRows, gates, settled, redHeads, mainNows, releasedAt, layerChecks, commentStats, batchRows, mainFails, tries, outside, pool,
    landings, identity, selfLogins, aloneOf, aloneBatches, ejectedLines, instructions, batchChecks,
  } = g;
  const out = new Map<string, Facts>();
  // Each toolchain's image now, which a hold on packages a toolchain image lacked compares with (next.ts packagesHeld).
  const toolchainImages = toolchainImagesOf(envs);
  const rowOf = (k: ItemKey): ItemRow => rows.get(keyOf(k))!;
  const foundOf = (k: ItemKey): ItemLink[] => foundLinks(links, k, rowOf(k));
  const headOfItem = (k: ItemKey): string | null => (rowOf(k).kind === "pr" ? prs.get(keyOf(k))?.item.head_oid ?? null : null);
  const ours = new Set([...selfLogins].map(plainLogin));
  // The ejected head joins no car again: it stays out until a new head, a set-aside or a carry. Once a ci-fix of this car ended at
  // the head without clearing it and the default branch moved past the car's base, the failure may be gone on the new default
  // branch, or still there: the next ci-fix merges the head with that branch's head (MergeFacts.ejected.onMain), where a failure
  // that is gone sets the ejection aside and one that stays is fixed.
  const onMainOf = (key: string, a: { item: ItemKey; car: number }): string | null => {
    const b = aloneBatches.get(a.car), main = latestMain.get(key.slice(0, key.lastIndexOf("#")))?.head_sha ?? null;
    const head = headOfItem(a.item);
    const fixEnded = (ownTasks.get(key) ?? []).some((t) => t.kind === "ci-fix" && t.trigger.failedBatch?.id === a.car && t.state === "done" && t.headAtStart === head);
    return b && main && main !== (b.root_sha ?? b.base_sha) && fixEnded ? main : null;
  };
  const ejectedOf = new Map([...aloneOf].map(([key, a]) => {
    const failing = failingOf(ejectedLines.get(key) ?? [], a.car);
    return [key, { car: a.car, commit: aloneBatches.get(a.car)?.commit_sha ?? null, reason: a.reason, failing, onMain: onMainOf(key, a) }] as const;
  }));
  // The review takeover (src/task/takeover.ts) of the standing reviews: due review_takeover_hours after the latest of them and the
  // author's last activity, for an item in the workflow (takeoverBase).
  const changesRequestedOf = (k: ItemKey, row: ItemRow, authorActiveAt: string | null, tasks: readonly Task[]): MergeFacts["changesRequested"] => {
    const c = takeoverBase(g, k, row);
    if (!c) return null;
    const clock = takeoverClock(c.reviews, authorActiveAt);
    const takeoverAt = c.inWorkflow && c.reviews.length === c.by.length ? takeoverAtOf(clock, c.hours) : null;
    return { by: c.by, reviews: c.reviews, clock, takeoverAt, takeover: takeoverRan(tasks, c.reviews, clock) };
  };
  const reviewsUnreadOf = (k: ItemKey): MergeFacts["reviewsUnread"] => {
    const g = gates.get(keyOf(k));
    return g && Number(g.failures) >= REVIEW_READ_FAILURES && g.failed_at ? { failures: Number(g.failures), at: g.failed_at } : null;
  };
  const tripSet = new Set(trips.keys());

  /**
   * An item's relations (LinkFacts). What waits on it: the open dependants with goal merge, not parked, whose link to it they
   * did not ignore; a manifest link of a dependant head that only inherits its pins (pinsInherited) does not count. A cycle is
   * followed in the wait graph for a PR with goal merge, and the first PR of the chain by repo and number asks; the others wait
   * on their links.
   */
  const linkFactsOf = (k: ItemKey, row: ItemRow, tasks: readonly Task[], itemHead: string | null): LinkFacts => {
    const key = keyOf(k);
    const neededBy = new Map<string, ItemKey>();
    const people = new Map<string, string>();
    for (const l of links.to.get(key) ?? []) {
      // A dependency within one repo (a `Depends on #N` line) asks nobody to start this item: only another repo's PRs do.
      if (l.source === "command" || (l.hold && l.item.repo === k.repo)) continue;
      const r = dependents.get(keyOf(l.item));
      if (!r || r.goal !== "merge" || r.parked || r.state === "merged" || r.state === "closed" || linkIgnored(r.ignored, l)) continue;
      // A dependant head that only inherits its pins does not wait on what its manifests pin (pinsInherited), as its own side says.
      if (l.source === "manifest" && pinsInherited((dependentFiles.get(keyOf(l.item)) ?? []).map((f) => f.path), dependentPrs.get(keyOf(l.item))?.changed_files)) continue;
      neededBy.set(keyOf(l.item), l.item);
      for (const login of [r.started?.login, r.approved?.login]) if (login && login !== AUTO_RULE) people.set(login.toLowerCase(), login);
    }
    // Once per item and upstream: a repin that left the pin as it was is not tried again; the PR goes on with the pin it has.
    const repinRan = (on: ItemKey): boolean => tasks.some((x) => x.kind === "do" && x.trigger.preset === "autorepin" && x.requestedBy === null && x.trigger.upstream && keyOf(x.trigger.upstream) === keyOf(on) && x.state === "done");
    // A head whose whole file list touches no manifest only inherits its pins from its base: the base update brings the default
    // branch's pins, so none of them is the PR's to repin (pinsInherited). Its manifest links wait on nothing and start no repin.
    const paths = (files.get(key) ?? []).map((f) => f.path);
    const inherited = pinsInherited(paths, prs.get(key)?.item.changed_files);
    const waitsOn = foundOf(k).filter((l) => !(inherited && l.source === "manifest")).map((l): WaitLink => {
      const ran = repinRan(l.on);
      return {
        item: l.on, source: l.source === "manifest" ? "manifest" : "body", state: linkState(upstreams.get(keyOf(l.on))), pin: l.pin, head: l.source === "manifest" ? l.head : null,
        atHead: l.source !== "manifest" || l.head === itemHead, repinRan: ran, ...(l.hold ? { hold: true as const } : {}),
      };
    });
    for (const on of afterOf(row)) {
      if (waitsOn.some((l) => l.hold && keyOf(l.item) === keyOf(on))) continue;
      waitsOn.push({ item: on, source: "after", state: linkState(upstreams.get(keyOf(on))), pin: null, head: null, atHead: true, repinRan: false, hold: true });
    }
    // The same rule as the reader's (src/deps/links.ts): a goal-merge PR that changes a manifest is read in any repo.
    const changes = !depRepos.has(k.repo) && row.goal === "merge" && touchesManifests(paths);
    const reads = itemHead !== null && row.kind === "pr" && readsDeps(k.repo, depRepos.has(k.repo), depSlugs, changes);
    const stored = prDeps.get(key);
    const readState = reads ? depsReadState(stored, itemHead!, nowMs) : "read";
    const offDefault = (itemHead !== null && stored?.head === itemHead && !inherited ? offDefaultPins(stored.pins, itemHead, row.ignored, links.from.get(key) ?? [], basePins.get(k.repo) ?? []) : [])
      .map((p) => (p.merged ? { ...p, repinRan: repinRan({ repo: p.upstream, number: p.merged.number }) } : p));
    const chain = (row.kind === "pr" && row.goal === "merge" && waitsOn.length) || (row.goal !== null && waitsOn.some((l) => l.hold)) ? findCycle(waitGraph, k) : null;
    const cycle = chain ? { chain, asks: chain.every((x) => x.repo > k.repo || (x.repo === k.repo && x.number >= k.number)) } : null;
    const named = [...waitsOn.map((l) => l.item), ...neededBy.values(), ...(chain ?? []), ...offDefault.map((p) => ({ repo: p.upstream, number: 0 }))];
    const hidden = [...new Set(named.map((x) => x.repo).filter((r) => r !== k.repo && namedRepoRows.get(r)?.visibility?.toLowerCase() !== "public"))];
    return {
      waitsOn, neededBy: [...neededBy.values()], neededByPeople: [...people.values()],
      depsUnread: readState === "due" || readState === "backoff",
      ...(readState === "gave-up" && stored?.fail ? { depsGaveUp: { head: itemHead!, fails: stored.fail.count } } : {}),
      ...(cycle ? { cycle } : {}), ...(hidden.length ? { hidden } : {}), ...(offDefault.length ? { offDefault } : {}),
    };
  };

  /** One item's facts; null for an issue or PR the mirror does not have. */
  const itemFacts = (k: ItemKey): Facts | null => {
    const key = keyOf(k), row = rowOf(k);
    const question = openQuestions.get(key) ?? null, tasks = ownTasks.get(key) ?? [], effects = ownEffects.get(key) ?? [];
    const t = tries.get(key) ?? {}, liveList = live.get(key) ?? [], repinList = repinOf.get(key) ?? [];
    // The layers this item's tries last failed on, while their health check still fails.
    const infra: Partial<Record<HealthLayer, string>> = {};
    for (const x of Object.values(t)) {
      if (!x) continue;
      const l: HealthLayer | undefined = x.lastFault ? "harness" : x.lastLayer;
      if (!l || !HEALTH_LAYERS.includes(l) || infra[l] !== undefined) continue;
      if (!ask({ kind: "healthy", layer: l })) infra[l] = x.lastEndedAt ?? now;
    }
    const liveTasks = liveOf(liveList);
    const isRedMain = redHeads.has(key);
    const { runner, ownRunners } = itemRoutes(ahead, row, liveTasks, { quiet: quiet.has(key), redMain: isRedMain });
    const paused = pausesOf({ row, repo: k.repo, repoOn: tracked.get(k.repo)?.on ?? false, pipelineOn: cfg.pipelineEnabled, outside: outside.has(key), trips: tripSet, mergeLimit: mergeLimitHit, endsBreaker: isRedMain });
    const defaultBranch = repoRows.get(k.repo)?.default_branch ?? "";
    const commented = commentStats.get(key)?.newest ?? null;
    const repins: Record<string, RepinFacts> = {};
    for (const r of repinList) repins[itemId(r.upstream)] ??= { item: r.upstream, ...repinWaits(deps, r, upstreams.get(keyOf(r.upstream))?.state, row.wait) };
    const itemHead = headOfItem(k);
    const linkFacts = linkFactsOf(k, row, tasks, itemHead);
    const pods = podsOf(envs, { active: pool.active, holds: pool.holders.has(key), readyAt: pool.readyAt.get(k.repo) });
    const asker = question?.taskId != null ? tasks.find((x) => x.id === question.taskId) ?? null : null;
    // The repo's source size limit: its own, else the instance's (src/build/source-limit.ts sourceLimit).
    const ownSourceMax = cfg.repo(k.repo).sourceMaxMib;
    const sourceMaxBytes = (ownSourceMax ?? cfg.sourceMaxMib) * 1024 ** 2;
    const sourceSetting = ownSourceMax !== null ? settingKey(REPO_SETTINGS.sourceMaxMib.name, k.repo) : SETTINGS.sourceMaxMib.name;
    const base = { item: k, row, now, question, asker, live: liveTasks, tries: t, runner, ownRunners, pods, paused, sourceMaxBytes, sourceSetting, toolchainImages, infra, ...(releasedAt !== null && { released: releasedAt }), layerChecks, repins, links: linkFacts, paced: pacedOf(effects) };

    if (row.kind === "issue") {
      const it = issues.get(key);
      if (!it) return null;
      const impl = row.prNumber === null ? undefined : impls.get(keyOf({ repo: k.repo, number: row.prNumber }));
      const facts: IssueFacts = {
        ...base, kind: "issue",
        github: { state: it.state === "OPEN" ? "open" : "closed", author: it.author ?? "", authorActiveAt: commented, defaultBranch, defaultHead: latestMain.get(k.repo)?.head_sha ?? null },
        reviewDone: issueReviewDone(row, tasks),
        reviewEnded: issueReviewEnded(row, tasks),
        review: issueReview(tasks),
        investigates: issueInvestigates({ labels: labelNames(it.labels), settled: settled.get(key)?.label ?? null, row, tasks }),
        bug: issueIsBug({ labels: labelNames(it.labels), settled: settled.get(key)?.label ?? null }),
        plan: issuePlan(tasks),
        implementationPr: row.prNumber === null || !impl ? null : { number: row.prNumber, state: prState(impl.state) },
        closeRefused: closeRefused(effects, k, row.prNumber),
      };
      return facts;
    }

    const pr = prs.get(key);
    if (!pr?.item.head_oid) return null;
    const it = pr.item, head = pr.item.head_oid, author = prAuthor(row, it.author) ?? "";
    const edges = ownEdges(made.get(key) ?? [], tasks);
    const stored = checks.get(key);
    const atHead = stored?.head_oid === head ? stored : undefined;
    const approval = approvals.get(headOf(k.repo, k.number, head));
    const { reruns, rerunAfter, rerunInFlight, refused: refusedRun } = ciEffects(effects, head, atHead?.fetched_at ?? null);
    const madeHere = made.get(key) ?? [];
    // A head without the build AutoCraft runs has no check at all in a repo with no CI; while that is unread, the build waits.
    const known = noCi.has(k.repo) && row.goal === "merge" && !parseStoredChecks(atHead?.checks).length ? ask({ kind: "known-build", repo: k.repo, head }) : false;
    const build = known === "unread" ? UNREAD_BUILD
      : known ? ask({ kind: "build-check", item: k, head }) : undefined;
    const raw = build ? null : ciSummary({
      head, optional: optionalOf(k.repo), noCi: noCi.has(k.repo), approvedRunsPending: !!approval?.approved.length,
      stored: stored ? { head: stored.head_oid, overall: stored.overall, checks: parseStoredChecks(stored.checks) } : null,
    });
    const own = raw && atHead ? ownCiOf(k, head, raw, parseStoredChecks(atHead.checks), { effects, triesSince: row.triesSince }, ask) : {};
    const sum = raw ? withRerun(raw, rerunInFlight || own.running === true) : buildSummary(head, build!);
    const fails = mainFails.get(key);
    const redMain = isRedMain ? (fails ? failuresOf(fails.keys) : []) : null;
    const redMainChange = isRedMain ? redMainChangeOf(it, mainNows.get(k.repo) ?? null, fails ?? null, optionalOf(k.repo)) : undefined;
    const fork = forkRuns(approval, head);
    const readAt = reads.get(key) ?? null;
    const accepted = acceptedBy(edges, row.acceptedHead, head, readAt);
    // Check 14 reads it only for fork runs awaiting approval at an accepted head; elsewhere it is not read from git.
    const touchesWorkflows = !accepted || !fork.awaiting ? !accepted && (files.get(key) ?? []).some((f) => f.path.startsWith(".github/"))
      : ask({ kind: "workflows", item: k, head, baseRef: it.base_ref ?? defaultBranch });
    const seenAt = headSeenAt(head, commits.get(key) ?? [], madeHere, row);
    // Runs a person must approve (a refused approval, workflow changes) are a question, never settled by time. A rerun in flight
    // is not held: its effect ends it, and the facts read from a red head (noNewFailures) are read only once it ended.
    const personApproves = !!(refusedRun ?? fork.denied) || (fork.awaiting && touchesWorkflows);
    const forkRunsSig = fork.awaiting ? runsSig(fork.runs) : undefined;
    const approvalSent = forkRunsSig !== undefined && effects.some((e) => e.effect.kind === "approve-runs" && e.effect.key === forkApprovalKey(k, head, forkRunsSig));
    const storedAt = atHead ? parseStoredChecks(atHead.checks) : [];
    // A check that started, waits for an environment's approval, or is an app's check run queued with no workflow run behind it
    // can get stuck. An Actions job still queued waits for a runner however long that takes (GitHub cancels it after a day), and
    // a wait whose pending checks are all such jobs has no settle bound.
    const isOptional = optionalMatcher(optionalOf(k.repo));
    const started = storedAt.filter((c) => c.state === "pending" && !isOptional(c.name)
      && (c.status === "running" || c.status === "waiting" || (c.status === "queued" && c.run === undefined)));
    const since = raw && sum === raw && !personApproves && (sum.running > 0 ? started.length > 0 : fork.awaiting || sum.state === "pending")
      ? ciStartedAt(head, seenAt, approval, effects, atHead?.ci_started_at ?? null) : null;
    const boundMs = since ? ciSettleBoundMs(p95Ms(ask({ kind: "ci-times", repo: k.repo }))) : 0;
    // Such a check still pending past the settle bound is stuck and no longer counts as running: a required one means CI did
    // not report at the head, one in a workflow run where a job failed holds that run, and any other (a third-party app's
    // status) is left out.
    let stuck: CiFacts["stuck"];
    if (since && started.length && nowMs >= Date.parse(since) + boundMs) {
      const failedRuns = new Set(storedAt.flatMap((c) => (c.state === "failure" && c.run !== undefined ? [c.run] : [])));
      const names = [...new Set(started.map((c) => c.name))];
      const inFailedRun = [...new Set(started.filter((c) => c.run !== undefined && failedRuns.has(c.run)).map((c) => c.name))];
      const isRequired = ask({ kind: "required", repo: k.repo });
      stuck = {
        names, required: names.filter((n) => !inFailedRun.includes(n) && isRequired(n)), ...(inFailedRun.length ? { inFailedRun } : {}),
        restart: restartAt(effects.filter((e) => isStuckRestartKey(e.effect.key ?? "")), head),
      };
    }
    // With a required check stuck the head counts as not reported once no queued check is left to wait for.
    const settledSum = (approvedRunsPending: boolean): typeof sum => {
      if (!atHead) return ciSummary({ head, optional: optionalOf(k.repo), noCi: noCi.has(k.repo), approvedRunsPending, stored: null });
      const left = stuck ? storedAt.filter((c) => !started.includes(c)) : storedAt;
      const s = ciSummary({ head, optional: optionalOf(k.repo), noCi: noCi.has(k.repo), approvedRunsPending, stored: { head, overall: stuck ? "none" : atHead.overall, checks: left } });
      return stuck?.required.length && s.state !== "red" && s.running === 0 ? { ...s, state: "unreported" } : s;
    };
    const ciSum = stuck ? settledSum(!!approval?.approved.length) : sum;
    const held = since ? { held: { state: settledSum(false).state, since, boundMs } } : {};
    const ci: CiFacts = {
      ...ciSum,
      ...held,
      ...(stuck ? { stuck } : {}),
      rerunsAtHead: reruns,
      ...(rerunAfter.length ? { rerunAfter } : {}),
      ...(own.unrun ? { ownCiUnrun: own.unrun } : {}),
      // Logs are read only once every check at the head ended (check 15 waits until then): GitHub serves no log of a run in progress.
      // A repo with no CI has no default-branch failures to compare with: a failed build and test is new.
      noNewFailures: ciSum.state !== "red" ? true : build ? false : ciSum.running > 0 || stuck?.inFailedRun ? "unknown"
        : ask({ kind: "no-new", item: k, head, failing: ciSum.failing, failingChecks: ciSum.failingChecks, redMain }),
      // triageAt reads only a red head whose checks all ended and whose failure is not known transient.
      ...(build || ciSum.state !== "red" || ciSum.running > 0 || ciSum.transient ? {} : ask({ kind: "triage", item: k, sum: ciSum, prFiles: (files.get(key) ?? []).map((f) => f.path) })),
      forkRunsAwaiting: fork.awaiting,
      ...(forkRunsSig !== undefined ? { forkRunsSig } : {}),
      ...(approvalSent ? { forkRunsApprovalSent: true as const } : {}),
      forkApprovalRefused: refusedRun ?? fork.denied,
      touchesWorkflows,
      seenAt,
      medianMs: noCheckReported(ciSum) || ciSum.state === "unread" ? medianMs(ask({ kind: "ci-times", repo: k.repo })) : null,
      ...(ciSum.state === "unread" ? readErrorOf(ask({ kind: "read-error", repo: k.repo })) : {}),
      restart: answeredOf(restartAt(effects, head), head, () => ask({ kind: "questions", item: k })),
      ...(build ? { build } : {}),
    };
    // A red head with new failures may have taken them in with the default branch, or the default branch may fail them now:
    // only where the merge rule can use it.
    if (row.goal === "merge" && !redMain && !build && ci.state === "red" && ci.noNewFailures === false) {
      // fromDefault reads nothing without the default branch's head or a failure to compare.
      const current = latestMain.get(k.repo)?.head_sha ?? null;
      if (current && sum.failing.length) Object.assign(ci, ask({ kind: "from-default", item: k, head, failing: sum.failing, current }));
    }
    const membership = batches.get(key);
    const as = runsAs(row);
    const perm = as === null ? undefined : perms.get(permKey(as, k.repo));
    const inFlight = row.mergeStarted && row.mergeStarted.head === head && ask({ kind: "merge-call", item: k, started: row.mergeStarted }) ? { head, since: row.mergeStarted.at } : null;
    // A CI refusal stops counting once the default branch's head or state moved from the one it was judged against.
    const r = row.mergeRefused && row.mergeRefused.head === head
      && (row.mergeRefused.main === undefined || row.mergeRefused.main === mainMark(latestMain.get(k.repo)))
      // A refusal of a car's landing holds only while the PR is in that car.
      && (row.mergeRefused.batch === undefined || row.mergeRefused.batch === membership?.batchId) ? row.mergeRefused : null;
    const mergeable = atHead?.mergeable ?? it.mergeable;
    const pushedAt = maxIso(...(commits.get(key) ?? []).filter((c) => c.author === author).map((c) => c.first_seen_at ?? c.committed_at));
    const batchRow = membership ? batchRows.get(membership.batchId) : undefined;
    const merge: MergeFacts = {
      batch: membership ? {
        id: membership.batchId, ref: membership.branch, ...carReading(batchRow, batchChecks, optionalOf(k.repo)),
      } : null,
      place: placeOf(row, head, membership?.batchId ?? null),
      mergeable: mergeable === "MERGEABLE" ? "mergeable" : mergeable === "CONFLICTING" ? "conflicting" : "unknown",
      inFlight,
      refused: r ? { reason: r.reason, canClear: r.canClear, at: r.at, ...(r.retryAt ? { retryAt: r.retryAt } : {}), ...(r.main !== undefined ? { main: r.main } : {}), ...(r.conflict ? { conflict: r.conflict } : {}), ...(r.batch !== undefined ? { batch: r.batch } : {}), ...(r.repin ? { repin: true as const } : {}) } : null,
      // A permission not yet read counts as kept: the merge's own check refuses it if it is gone.
      approverCanWrite: as === null || !perm || WRITE.has(perm.permission),
      humanRule: defaultBranch && it.base_ref && it.base_ref !== defaultBranch ? "base-not-default" : r && !r.canClear ? (r.repin ? "repin-failed" : "human-review") : null,
      ejected: ejectedOf.get(key) ?? null,
      carFix: r?.carFix && !tasks.some((t) => t.kind === "ci-fix" && t.trigger.carFix?.car === r.carFix!.car) ? r.carFix : null,
      ...(cfg.repo(k.repo).mergeDryRun ? { dryRun: true } : {}),
      changesRequested: changesRequestedOf(k, row, maxIso(pushedAt, commented), tasks),
      reviewsUnread: reviewsUnreadOf(k),
    };
    // A car base an earlier conflict task found takes no resolution at this head: the questions are read only then. The newest 500
    // tasks are the facts' window; when it is full and holds no finding, the whole history is read, as runConflict reads it.
    const onto = r?.conflict?.main;
    if (onto !== undefined) {
      const defaultHead = latestMain.get(k.repo)?.head_sha ?? null;
      const all = unbuildableTask(tasks, onto, head) || tasks.length < TASK_WINDOW ? tasks : ask({ kind: "history", item: k });
      if (unbuildableTask(all, onto, head)) merge.unbuildable = unbuildableBase(all, ask({ kind: "questions", item: k }), onto, head, defaultHead);
    }
    const afterUpdate = afterUpdateOf(row, tasks, edges, head, readAt, question?.state === "open" ? question.taskId ?? null : null);
    const facts: PrFacts = {
      ...base, kind: "pr",
      github: {
        state: prState(it.state), draft: !!(atHead ? atHead.is_draft : it.is_draft), head, base: it.base_ref ?? "", defaultBranch, defaultHead: latestMain.get(k.repo)?.head_sha ?? null, author,
        authorActiveAt: maxIso(pushedAt, commented), fork: isFork({ repo: k.repo, head_repo: it.head_repo }),
        maintainerCanModify: !!(atHead ? atHead.maintainer_can_modify : it.maintainer_can_modify), ownHead: ownHeadRepo(k.repo, it.head_repo, cfg.pipelineLogin),
        // The mirror's author, who opened the PR on GitHub (`author` names the carried PR's author).
        ...(it.author && ours.has(plainLogin(it.author)) ? { ownPr: true } : {}),
      },
      app: identity === "app",
      ...(afterUpdate ? { afterUpdate } : {}),
      landing: landingOf(landings.get(key), {
        fork: isFork({ repo: k.repo, head_repo: it.head_repo }), editsOff: !(atHead ? atHead.maintainer_can_modify : it.maintainer_can_modify), app: identity === "app", triesSince: row.triesSince,
      }),
      redMain,
      ...(redMainChange ? { redMainChange } : {}),
      ...(ruleApprovedMerge(row) ? { sensitive: sensitiveOf(k, head, row.triesSince) } : {}),
      ci,
      review: reviewFacts(row, head, tasks, edges, readAt, quiet.has(key)),
      merge,
    };
    return facts;
  };

  for (const k of keys) {
    try {
      const facts = itemFacts(k);
      if (facts) out.set(keyOf(k), facts);
    } catch (e) {
      if (e !== MISSING || !missed) throw e;
      missed(k);
    }
  }
  return out;
}

/** The load each facts object was assembled from (itemInputs, reassemble). */
const loads = new WeakMap<Facts, { g: Gathered; deps: FactsDeps; repoReads: RepoReads; k: ItemKey }>();

/**
 * The fields of an item's row that loadFactsMany's shared reads depend on: which mirror rows, links, autorepin upstreams, author
 * comments, permissions, red-main state, build tasks and wait graph it reads. The rest only feeds the item's own assembly.
 */
function sameShared(a: ItemRow, b: ItemRow): boolean {
  const pick = (r: ItemRow) => JSON.stringify([r.kind, r.goal, r.prNumber, r.after ?? [], r.ignored, r.approved, r.started, r.redMain, r.parked, r.carriedFrom ?? null]);
  return pick(a) === pick(b);
}

/**
 * An item's own rows as its facts load read them: what a step's writes change before next() reads the facts again. `questions`
 * and `history` (every question, every task of the item) only where the load read them.
 */
export type ItemInputs = {
  row: ItemRow;
  /** Its live tasks, oldest first. */
  live: readonly Task[];
  question: Question | null;
  /** Its newest TASK_WINDOW tasks, oldest first. */
  tasks: readonly Task[];
  /** The rows its tries are counted from (triesRowsMany), at `head`. */
  triesRows: TriesRows;
  /** A pull request's mirror head; null for an issue. */
  head: string | null;
  questions?: readonly Question[];
  history?: readonly Task[];
};

/** The item's own rows `prior` was assembled from; null when `prior` came from no load (a test's facts). */
export function itemInputs(prior: Facts): ItemInputs | null {
  const load = loads.get(prior);
  if (!load) return null;
  const { g, k } = load, key = keyOf(k);
  const asked = (set: string): boolean => g.round?.asked.has(`${set}:${key}`) === true;
  const questions = (g.later.get(`questions:${key}`) as Question[] | undefined) ?? (asked("questions") ? g.round!.questions.get(key) ?? [] : undefined);
  const history = (g.later.get(`history:${key}`) as Task[] | undefined) ?? (asked("history") ? g.round!.history.get(key) ?? [] : undefined);
  const row = g.rows.get(key)!;
  return {
    row, live: g.live.get(key) ?? [], question: g.openQuestions.get(key) ?? null, tasks: g.ownTasks.get(key) ?? [], triesRows: g.triesRows,
    head: row.kind === "pr" ? g.prs.get(key)?.item.head_oid ?? null : null,
    ...(questions ? { questions } : {}), ...(history ? { history } : {}),
  };
}

/**
 * The facts of the item `prior` (from a load of this step, or one item of a many-item load) assembled again over the reads `prior`
 * was built from, with the item's own rows `own` in place of those the load read (itemInputs after the step's writes): no
 * statement, but a conditional read the new rows ask for that the load did not make. `readLater` takes the reads it leaves for
 * after the step (FactsDeps.readLater), in place of the load's own. Null when the shared reads depend on what changed (a row
 * field sameShared compares, other autorepins, an ejection, facts that were not loaded so): the caller loads the facts in full.
 */
export async function reassemble(db: Db, prior: Facts, own: ItemInputs, readLater?: FactsDeps["readLater"]): Promise<Facts | null> {
  const load = loads.get(prior);
  if (!load) return null;
  const { g, repoReads, k } = load, key = keyOf(k), row = own.row;
  // The reads it defers go to the caller's, not to the load's: a page's load has the page's, which no step runs.
  const deps: FactsDeps = readLater ? { ...load.deps, readLater } : load.deps;
  if (keyOf(row.item) !== key || !sameShared(g.rows.get(key)!, row) || g.aloneOf.has(key)) return null;
  // The autorepins' upstreams were read for the tasks before the writes: others need the shared reads again.
  if (JSON.stringify(repinsOf([...own.live, ...row.requests])) !== JSON.stringify(g.repinOf.get(key) ?? [])) return null;
  const openQuestions = new Map(g.openQuestions);
  if (own.question) openQuestions.set(key, own.question);
  else openQuestions.delete(key);
  const tries = triesOfMany(own.triesRows, [{ item: k, head: own.head, since: row.triesSince }], g.releasedAt).get(key) ?? {};
  // The conditional reads of the item's own rows: its questions and task history follow the writes; what is assembled from its
  // tasks and row (workflow changes since a seen head; a build check without builds of its own at the head) is assembled again.
  const later = new Map(g.later);
  for (const k2 of later.keys()) {
    if (k2.startsWith(`workflows:${key}@`)) later.delete(k2);
    else if (k2.startsWith(`build-check:${key}@`)) {
      const head = k2.slice(`build-check:${key}@`.length);
      if (!(g.builds.get(key) ?? []).some((b) => b.headSha === head && !b.hasPatch)) later.delete(k2);
    }
  }
  if (own.questions && later.has(`questions:${key}`)) later.set(`questions:${key}`, own.questions);
  if (own.history && later.has(`history:${key}`)) later.set(`history:${key}`, own.history);
  let round = g.round;
  if (round && (own.questions || own.history)) {
    round = { ...round, questions: new Map(round.questions), history: new Map(round.history) };
    if (own.questions && round.asked.has(`questions:${key}`)) round.questions.set(key, [...own.questions]);
    if (own.history && round.asked.has(`history:${key}`)) round.history.set(key, [...own.history]);
  }
  // The item alone is assembled again; the other items of a many-item load keep what the load read of them.
  const again: Gathered = {
    ...g, present: [k], rows: new Map([...g.rows, [key, row]]), live: new Map([...g.live, [key, [...own.live]]]), openQuestions,
    ownTasks: new Map([...g.ownTasks, [key, [...own.tasks]]]), tries: new Map([...g.tries, [key, tries]]), triesRows: own.triesRows, later,
    ...(round ? { round } : {}),
  };
  return (await assembleRounds(again, deps, needReader(db, again, deps, repoReads))).get(key) ?? null;
}

/** How many of an item's newest tasks the facts read of a pull request. */
export const TASK_WINDOW = 500;

/**
 * The newest done conflict task of the item that started at `head` and found car base `base` cannot be built (TaskResult.carBase
 * `unbuildable`; a `gone` end is read again live, and a size refusal clears once the source size limit covers it).
 */
function unbuildableTask(tasks: readonly Task[], base: string, head: string): Task | null {
  let found: Task | null = null;
  for (const t of tasks) {
    const c = t.result?.carBase;
    if (t.kind === "conflict" && t.state === "done" && t.headAtStart === head && c?.base === base && c.why === "unbuildable" && !isSourceSizeRefusal(c.detail) && (!found || t.id > found.id)) found = t;
  }
  return found;
}

/**
 * MergeFacts.unbuildable for car base `base` at `head`: the newest done conflict task of the item that started at that head and
 * whose end found the base takes no resolution, and whether a `cannot` question with rule `base-unbuildable` was already asked
 * for it (any state) at that head and default branch head `defaultHead` (as causeHolds reads them). Null when no task found it.
 * Pure.
 */
export function unbuildableBase(tasks: readonly Task[], questions: readonly Question[], base: string, head: string, defaultHead: string | null): UnbuildableBase | null {
  const t = unbuildableTask(tasks, base, head);
  const found = t?.result?.carBase;
  if (!t || !found) return null;
  const asked = questions.some((q) => q.cause.kind === "cannot" && q.cause.rule === "base-unbuildable" && q.cause.base === base && q.cause.head === head
    && (q.cause.defaultHead === undefined || q.cause.defaultHead === defaultHead));
  return { base, why: "unbuildable", detail: found.detail, taskId: t.id, asked };
}

/** The PR's head repository is the pipeline account's fork of the repo: a PR AutoCraft opened on the legacy identity. */
const ownHeadRepo = (repo: string, headRepo: string | null, pipelineLogin: string | null): boolean =>
  !!pipelineLogin && !!headRepo && isFork({ repo, head_repo: headRepo }) && headRepo.split("/")[0]!.toLowerCase() === pipelineLogin.toLowerCase();

/**
 * Where AutoCraft's merge of the default branch lands for a PR (PrFacts.landing): on AutoCraft's side while a refusal of that merge
 * recorded at the head still holds, or once a conflict resolution was made there for a batch. A workflow refusal holds on a fork
 * while AutoCraft writes as the GitHub App, which GitHub lets push no workflow change to a fork. A refused push holds on a fork
 * that allows no edits by maintainers (`edits-off`), until the mirror says it allows them or the tries were reset after it.
 */
export function landingOf(stored: { refusal: LandingRefusal | null; resolution: Resolution | null } | undefined, b: { fork: boolean; editsOff: boolean; app: boolean; triesSince: string | null }): Landing {
  const r = stored?.refusal ?? null;
  const why = !r || !b.fork ? null
    : r.why === "fork-workflows" ? (b.app ? "fork-workflows" : null)
    : b.editsOff && !(b.triesSince !== null && b.triesSince > r.at) ? "edits-off" : null;
  const resolution = stored?.resolution ?? null;
  if (!why && !resolution) return { to: "branch", why: null, resolution: null };
  return { to: "own-side", why, resolution };
}

/**
 * Whether commits a person has not seen change `.github/`: those between the head they saw and `head`, when delta reviews
 * accepted author commits since (the owner approved fork runs only at the head a person saw). Diffs that cannot be read count
 * as touching.
 */
export async function workflowsSinceSeen(read: OwnDiffReader, o: { row: ItemRow; head: string; baseRef: string; edges: readonly OwnEdge[]; tasks: readonly Task[] }, later?: (read: () => Promise<unknown>) => void): Promise<boolean> {
  const { head, baseRef } = o, k = o.row.item;
  const seen = unseenBase(o.row, head, o.edges, o.tasks);
  if (seen === "none") return false;
  if (seen === "unknown" || !baseRef) return true;
  const key = `${keyOf(k)}@${seen.base}@${head}`;
  const known = workflowCache.get(key);
  if (known !== undefined) return known;
  // `later`: not read here (inside a transaction); unread diffs count as touching until the read after the commit lands.
  if (later) {
    later(() => workflowsSinceSeen(read, o));
    return true;
  }
  const r = await read(k.repo, k.number, baseRef, seen.base, head).catch(() => null);
  if (!r?.ok) return true;
  const changed = workflowDiffChanged(r.before, r.after);
  if (workflowCache.size >= CACHE_MAX) { const oldest = workflowCache.keys().next().value; if (oldest !== undefined) workflowCache.delete(oldest); }
  workflowCache.set(key, changed);
  return changed;
}

/**
 * Whether `head` is the accepted head or reached from it by AutoCraft's own pushes (I8), for the gate's lease and the
 * reducer's start check. A head under the accepted head does not count: a push from it would drop our own pushes.
 */
export async function headAccepted(db: Db, row: ItemRow, head: string): Promise<boolean> {
  if (row.acceptedHead === null) return false;
  if (row.acceptedHead === head) return true;
  return reachedByOwn(await itemEdges(db, row), row.acceptedHead, head);
}

async function itemEdges(db: Db, row: ItemRow): Promise<OwnEdge[]> {
  const [made, tasks] = await db.together(() => Promise.all([loadMadePushes(db, [row.item]), tasksOf(db, row.item, { limit: 500 })]));
  return ownEdges(made.get(keyOf(row.item)) ?? [], tasks);
}

/**
 * The branch went back under the accepted head: `head` lies under it by our own pushes alone, and the mirror saw `head` move
 * there as someone else's push (a force-push of a stale branch). Returns the heads of the dropped pushes (the accepted head
 * among them), or null when `head` is not under the accepted head.
 */
export async function droppedPushes(db: Db, row: ItemRow, head: string): Promise<string[] | null> {
  if (row.acceptedHead === null || row.acceptedHead === head) return null;
  return pushesBetween(await itemEdges(db, row), head, row.acceptedHead);
}

/**
 * For someone else's push to `head`: which start heads of the PR's running reviews (not post-merge) the new head holds, so those
 * reviews go on and a delta review covers the commits after them (src/item/reduce.ts). Git and GitHub are read, so the reducer
 * calls this before its transaction. A start the read cannot place, and every one when git fails, is left out: its review is
 * cancelled as at a force-push.
 */
export async function reviewStartsUnder(db: Db, item: ItemKey, head: string): Promise<Set<string>> {
  const none = new Set<string>();
  if (db.inTransaction()) return none;
  const [rows, live] = await db.together(() => Promise.all([loadItemRows(db, [item]), liveTasksMany(db, [item])]));
  if (rows.get(keyOf(item))?.kind !== "pr") return none;
  const starts = [...new Set((live.get(keyOf(item)) ?? []).flatMap((t) => (
    t.state === "running" && !t.pushes && t.kind === "review" && t.scope !== "post-merge" && t.headAtStart !== null && t.headAtStart !== head ? [t.headAtStart] : []
  )))];
  if (!starts.length) return none;
  return await realDeps().startsUnder(item.repo, item.number, head, starts).catch(() => new Set<string>());
}

/** The heads of our own pushes on the way from `base` up to `top` (`top` included, `base` not), or null when `top` is not reached from `base` by them alone. */
export function pushesBetween(edges: readonly OwnEdge[], base: string, top: string): string[] | null {
  if (base === top || !reachedByOwn(edges, base, top)) return null;
  const out = new Set([top]);
  for (const h of out) for (const e of edges) if (e.to === h && e.from !== base && !out.has(e.from) && reachedByOwn(edges, base, e.from)) out.add(e.from);
  return [...out];
}

/**
 * The CI summary at a head, with transient signatures and the no-new-failures reading. `touchesWorkflows` needs the item's
 * row and git, so loadFacts fills it; here it reads false.
 */
export async function ciFacts(db: Db, item: ItemKey, head: string, redMain: FailingTest[] | null, depsIn?: Partial<FactsDeps>): Promise<CiFacts> {
  const read = depsIn?.readHead ?? readHead;
  const [checks, approvals, optionalOf, noCi, effects] = await db.together(() => Promise.all([
    loadChecks(db, [item]), loadRunApprovals(db, [item]), shared.optionalChecks(db), shared.noCi(db, [item.repo]), effectsOf(db, item),
  ]));
  const stored = checks.get(keyOf(item));
  const approval = approvals.get(headOf(item.repo, item.number, head));
  const { reruns, rerunInFlight, refused } = ciEffects(effects, head, stored?.head_oid === head ? stored.fetched_at : null);
  const raw = ciSummary({
    head, optional: optionalOf(item.repo), noCi: noCi.has(item.repo), approvedRunsPending: !!approval?.approved.length,
    stored: stored ? { head: stored.head_oid, overall: stored.overall, checks: parseStoredChecks(stored.checks) } : null,
  });
  const healthy = (l: HealthLayer): Promise<boolean> => (depsIn?.layerHealthy ?? realLayerHealthy)(l, db);
  const own = stored?.head_oid === head ? await resolving((ask) => ownCiOf(item, head, raw, parseStoredChecks(stored.checks), { effects, triesSince: null }, ask), (n) => ciNeed(db, n, healthy)) : {};
  const sum = withRerun(raw, rerunInFlight || own.running === true);
  const fork = forkRuns(approval, head);
  return {
    ...sum, rerunsAtHead: reruns,
    ...(own.unrun ? { ownCiUnrun: own.unrun } : {}),
    noNewFailures: sum.state !== "red" ? true : sum.running > 0 ? "unknown" : await noNew(db, item.repo, head, sum.failing, sum.failingChecks, redMain, read),
    forkRunsAwaiting: fork.awaiting, forkApprovalRefused: refused ?? fork.denied, touchesWorkflows: false,
  };
}
